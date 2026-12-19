#!/usr/bin/env node
/**
 * Version synchronization script for monorepo packages
 * Dynamically discovers and syncs all workspace packages, server.json,
 * and mcp_debugger_launcher/pyproject.toml.
 */

const fs = require('fs');
const path = require('path');
const { glob } = require('glob');

const DEFAULT_ROOT = path.join(__dirname, '..');
const DEFAULT_PYPROJECT_FILE = 'mcp_debugger_launcher/pyproject.toml';

// The published PyPI wheel version comes from the git tag at release time
// (`.github/workflows/release.yml`, `pypi-publish`), so this committed value is
// informational. Keep it tidy with one rule: count every `^version\s*=` line
// (any quote style), and accept only when exactly one exists and it uses the
// double-quoted `^version = "<no quote>"` form (#1273).
const PYPROJECT_ANY_VERSION_LINE_RE = /^version\s*=/;
const PYPROJECT_VERSION_LINE_RE = /^version = "([^"\r\n]+)"(\r?)$/;

function matchSinglePyprojectVersionLine(content, filePath = DEFAULT_PYPROJECT_FILE) {
  const lines = content.split('\n');
  const candidates = [];
  for (let index = 0; index < lines.length; index++) {
    if (PYPROJECT_ANY_VERSION_LINE_RE.test(lines[index])) {
      candidates.push(index);
    }
  }
  if (candidates.length !== 1) {
    throw new Error(
      `Expected exactly one 'version = "..."' line in ${filePath}, found ${candidates.length}`
    );
  }
  const index = candidates[0];
  const match = PYPROJECT_VERSION_LINE_RE.exec(lines[index]);
  if (!match) {
    throw new Error(`Expected double-quoted 'version = "<version>"' line in ${filePath}`);
  }
  return { lines, match: { index, version: match[1], cr: match[2] } };
}

/**
 * Read the single `^version = "<no quote>"` line from `pyproject.toml`.
 *
 * @param {string} content
 * @param {string} [filePath]
 * @returns {string}
 */
function readPyprojectVersion(content, filePath = DEFAULT_PYPROJECT_FILE) {
  return matchSinglePyprojectVersionLine(content, filePath).match.version;
}

/**
 * Replace the value on the single `^version = "<no quote>"` line in `pyproject.toml`,
 * preserving line endings (`\n` or `\r\n`) and every other byte of the file.
 *
 * @param {string} content
 * @param {string} targetVersion
 * @param {string} [filePath]
 * @returns {{ content: string, oldVersion: string, changed: boolean }}
 */
function updatePyprojectVersion(content, targetVersion, filePath = DEFAULT_PYPROJECT_FILE) {
  const { lines, match } = matchSinglePyprojectVersionLine(content, filePath);
  lines[match.index] = `version = "${targetVersion}"${match.cr}`;
  const next = lines.join('\n');
  return {
    content: next,
    oldVersion: match.version,
    changed: next !== content
  };
}

async function discoverWorkspacePackages(rootDir = DEFAULT_ROOT) {
  const workspacePath = path.join(rootDir, 'pnpm-workspace.yaml');

  // Read pnpm workspace configuration
  const workspaceContent = fs.readFileSync(workspacePath, 'utf8');

  // Simple YAML parsing for pnpm-workspace.yaml
  // Extract patterns from lines like "  - 'packages/*'"
  const patterns = [];
  const lines = workspaceContent.split('\n');
  let inPackages = false;

  for (const line of lines) {
    if (line.trim() === 'packages:') {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      // Check for list item
      const match = line.match(/^\s*-\s*['"]?([^'"]+)['"]?/);
      if (match) {
        patterns.push(match[1]);
      } else if (line.trim() && !line.startsWith(' ')) {
        // End of packages section
        break;
      }
    }
  }

  // Collect all package paths from workspace patterns
  const allPackages = [];

  for (const pattern of patterns) {
    // Convert workspace pattern to glob pattern
    const globPattern = path.join(rootDir, pattern, 'package.json').replace(/\\/g, '/');
    const matches = await glob(globPattern);

    // Extract directory paths from matched package.json files
    matches.forEach(match => {
      const pkgDir = path.dirname(match);
      const relativePath = path.relative(rootDir, pkgDir);
      allPackages.push(relativePath);
    });
  }

  return allPackages;
}

async function syncVersions({ rootDir = DEFAULT_ROOT, targetVersion } = {}) {
  const resolvedTarget =
    targetVersion ||
    JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;

  console.log(`📦 Syncing all packages to version: ${resolvedTarget}`);
  console.log();

  const errors = [];

  let packages;
  try {
    packages = await discoverWorkspacePackages(rootDir);
  } catch (err) {
    const msg = `Error reading workspace configuration: ${err.message}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { updatedCount: 0, versionChanges: [], errors };
  }

  console.log(`🔍 Discovered ${packages.length} workspace package(s):`);
  packages.forEach(pkg => console.log(`   - ${pkg}`));
  console.log();

  // Also include root package.json
  packages.unshift('.');

  let updatedCount = 0;
  const versionChanges = [];
  const ourPackages = new Set();

  // First pass: collect all our package names
  for (const pkgPath of packages) {
    const packageJsonPath = path.join(rootDir, pkgPath, 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      if (pkg.name) {
        ourPackages.add(pkg.name);
      }
    } catch (_err) {
      // Ignore errors in first pass
    }
  }

  // Second pass: update versions
  for (const pkgPath of packages) {
    const packageJsonPath = path.join(rootDir, pkgPath, 'package.json');

    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      const oldVersion = pkg.version;
      const packageName = path.basename(pkgPath) || 'root';

      // CodeLLDB platform payload packages (the only workspace packages with
      // os/cpu fields) are versioned by the vendored CodeLLDB release, not the
      // repo version (issue #383) — sync them to the vendor-manifest pin so a
      // pin bump is just "edit vendor-manifest.json, run sync".
      if (pkg.os && pkg.cpu) {
        const vendorManifestPath = path.join(
          rootDir,
          'packages',
          'codelldb-common',
          'vendor-manifest.json'
        );
        const pin = JSON.parse(fs.readFileSync(vendorManifestPath, 'utf8')).codelldb.version;
        if (oldVersion !== pin) {
          pkg.version = pin;
          fs.writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2) + '\n');
          versionChanges.push(`  ✅ ${packageName}: ${oldVersion} → CodeLLDB pin ${pin}`);
          updatedCount++;
        } else {
          versionChanges.push(`  ⏩ ${packageName}: at CodeLLDB pin ${pin}`);
        }
        continue;
      }

      let changed = false;

      if (oldVersion !== resolvedTarget) {
        pkg.version = resolvedTarget;
        changed = true;
      }

      // Update dependencies to workspace packages
      ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].forEach(depType => {
        if (pkg[depType]) {
          Object.keys(pkg[depType]).forEach(dep => {
            if (!ourPackages.has(dep)) {
              return;
            }

            const currentSpec = pkg[depType][dep];

            if (typeof currentSpec === 'string' && currentSpec.startsWith('workspace:')) {
              const normalized = currentSpec === 'workspace:*' ? currentSpec : 'workspace:*';
              if (pkg[depType][dep] !== normalized) {
                pkg[depType][dep] = normalized;
                changed = true;
              }
              return;
            }

            if (pkg[depType][dep] !== resolvedTarget) {
              pkg[depType][dep] = resolvedTarget;
              changed = true;
            }
          });
        }
      });

      if (changed) {
        fs.writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2) + '\n');
        versionChanges.push(`  ✅ ${packageName}: ${oldVersion} → ${resolvedTarget}`);
        updatedCount++;
      } else {
        versionChanges.push(`  ⏩ ${packageName}: already at ${resolvedTarget}`);
      }
    } catch (err) {
      const msg = `Error updating ${pkgPath}: ${err.message}`;
      console.error(`  ❌ ${msg}`);
      errors.push(msg);
    }
  }

  // The MCP Registry listing (issue #835) names the published npm version and
  // the Docker tag, so server.json moves with every release cut.
  const serverJsonPath = path.join(rootDir, 'server.json');
  if (fs.existsSync(serverJsonPath)) {
    try {
      const server = JSON.parse(fs.readFileSync(serverJsonPath, 'utf8'));
      const before = JSON.stringify(server);
      server.version = resolvedTarget;
      for (const entry of server.packages || []) {
        if (entry.registryType === 'oci') {
          entry.identifier = entry.identifier.replace(/:[^:/]+$/, `:${resolvedTarget}`);
        } else {
          entry.version = resolvedTarget;
        }
      }
      if (JSON.stringify(server) !== before) {
        fs.writeFileSync(serverJsonPath, JSON.stringify(server, null, 2) + '\n');
        versionChanges.push(`  ✅ server.json (MCP Registry): → ${resolvedTarget}`);
        updatedCount++;
      } else {
        versionChanges.push(`  ⏩ server.json (MCP Registry): already at ${resolvedTarget}`);
      }
    } catch (err) {
      const msg = `Error updating server.json: ${err.message}`;
      console.error(`  ❌ ${msg}`);
      errors.push(msg);
    }
  }

  // Keep committed mcp_debugger_launcher/pyproject.toml in sync (issue #1273);
  // the published wheel version is stamped from the tag in release.yml.
  const pyprojectPath = path.join(rootDir, 'mcp_debugger_launcher', 'pyproject.toml');
  if (!fs.existsSync(pyprojectPath)) {
    const msg = `Missing required release file ${DEFAULT_PYPROJECT_FILE}`;
    console.error(`  ❌ ${msg}`);
    errors.push(msg);
  } else {
    try {
      const raw = fs.readFileSync(pyprojectPath, 'utf8');
      const updated = updatePyprojectVersion(raw, resolvedTarget, DEFAULT_PYPROJECT_FILE);
      if (updated.changed) {
        fs.writeFileSync(pyprojectPath, updated.content);
        versionChanges.push(
          `  ✅ ${DEFAULT_PYPROJECT_FILE}: ${updated.oldVersion} → ${resolvedTarget}`
        );
        updatedCount++;
      } else {
        versionChanges.push(`  ⏩ ${DEFAULT_PYPROJECT_FILE}: already at ${resolvedTarget}`);
      }
    } catch (err) {
      const msg = `Error updating ${DEFAULT_PYPROJECT_FILE}: ${err.message}`;
      console.error(`  ❌ ${msg}`);
      errors.push(msg);
    }
  }

  console.log('📋 Version changes:');
  versionChanges.forEach(change => console.log(change));

  if (errors.length > 0) {
    console.error(`\n❌ Version sync failed with ${errors.length} error(s).`);
  } else if (updatedCount > 0) {
    console.log(`\n✨ Updated ${updatedCount} file(s)/package(s) to version ${resolvedTarget}`);
    console.log('\n⚠️  Remember to:');
    console.log('  1. Run "pnpm install" to update lockfile');
    console.log('  2. Run tests to ensure everything works');
    console.log('  3. Update CHANGELOG.md with version notes');
    console.log('  4. Commit changes with message like: "chore: sync package versions to ' + resolvedTarget + '"');
  } else {
    console.log('\n✅ All packages already at version ' + resolvedTarget);
  }

  return { updatedCount, versionChanges, errors };
}

module.exports = {
  discoverWorkspacePackages,
  readPyprojectVersion,
  updatePyprojectVersion,
  syncVersions
};

if (require.main === module) {
  syncVersions({ targetVersion: process.argv[2] })
    .then(result => {
      if (result.errors.length > 0) {
        process.exitCode = 1;
      }
    })
    .catch(err => {
      console.error(`❌ Fatal error: ${err.message}`);
      process.exit(1);
    });
}
