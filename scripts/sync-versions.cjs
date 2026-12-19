#!/usr/bin/env node
/**
 * Version synchronization script for monorepo packages
 * Dynamically discovers and syncs all workspace packages, server.json,
 * mcp_debugger_launcher/pyproject.toml, and .github/workflows/release.yml.
 */

const fs = require('fs');
const path = require('path');
const { glob } = require('glob');

const DEFAULT_ROOT = path.join(__dirname, '..');

const PYPROJECT_VERSION_RE =
  /(^\[project\][ \t]*\r?\n(?:(?![ \t]*\[)(?![ \t]*version[ \t]*=)[^\r\n]*\r?\n)*[ \t]*version[ \t]*=[ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)')/m;

const WORKFLOW_DISPATCH_REF_RE =
  /(^[ \t]*workflow_dispatch:[ \t]*\r?\n[ \t]+inputs:[ \t]*\r?\n[ \t]+ref:[ \t]*\r?\n(?:(?:[ \t]*#[^\r\n]*|[ \t]{8,}(?!default:)[^\r\n]*)\r?\n)*[ \t]{8,}default:[ \t]*)(?:'([^'\r\n]*)'|"([^"\r\n]*)"|([^\s#\r\n]+))/m;

/**
 * Read `[project].version` from `pyproject.toml` text, or `null` if not found.
 *
 * @param {string} content
 * @returns {string | null}
 */
function readPyprojectVersion(content) {
  const match = PYPROJECT_VERSION_RE.exec(content);
  if (!match) return null;
  return (match[2] ?? match[3] ?? '').trim();
}

/**
 * Update `[project].version` in `pyproject.toml` text to `targetVersion`.
 *
 * @param {string} content
 * @param {string} targetVersion
 * @returns {{ content: string, oldVersion: string, changed: boolean }}
 */
function updatePyprojectVersion(content, targetVersion) {
  const match = PYPROJECT_VERSION_RE.exec(content);
  if (!match) {
    throw new Error('Could not find [project] version in pyproject.toml');
  }
  const oldVersion = (match[2] ?? match[3] ?? '').trim();
  const next = content.replace(PYPROJECT_VERSION_RE, `$1"${targetVersion}"`);
  return {
    content: next,
    oldVersion,
    changed: next !== content
  };
}

/**
 * Read `workflow_dispatch.inputs.ref.default` from `release.yml` text, or `null` if not found.
 *
 * @param {string} content
 * @returns {string | null}
 */
function readWorkflowDispatchRef(content) {
  const match = WORKFLOW_DISPATCH_REF_RE.exec(content);
  if (!match) return null;
  return (match[2] ?? match[3] ?? match[4] ?? '').trim();
}

/**
 * Update `workflow_dispatch.inputs.ref.default` in `release.yml` text to `refs/tags/v<targetVersion>`.
 *
 * @param {string} content
 * @param {string} targetVersion
 * @returns {{ content: string, oldRef: string, expectedRef: string, changed: boolean }}
 */
function updateWorkflowDispatchRef(content, targetVersion) {
  const match = WORKFLOW_DISPATCH_REF_RE.exec(content);
  if (!match) {
    throw new Error('Could not find workflow_dispatch.inputs.ref.default in release.yml');
  }
  const oldRef = (match[2] ?? match[3] ?? match[4] ?? '').trim();
  const expectedRef = `refs/tags/v${targetVersion}`;
  const next = content.replace(WORKFLOW_DISPATCH_REF_RE, `$1'${expectedRef}'`);
  return {
    content: next,
    oldRef,
    expectedRef,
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
  // Target version - passed explicitly, via CLI argv, or read from root package.json
  const resolvedTarget =
    targetVersion ||
    JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;

  console.log(`📦 Syncing all packages to version: ${resolvedTarget}`);
  console.log();

  // Dynamically discover all workspace packages
  let packages;
  try {
    packages = await discoverWorkspacePackages(rootDir);
  } catch (err) {
    console.error(`❌ Error reading workspace configuration: ${err.message}`);
    process.exitCode = 1;
    return { updatedCount: 0, versionChanges: [] };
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
            // Update version for any package that's part of our workspace
            if (!ourPackages.has(dep)) {
              return;
            }

            const currentSpec = pkg[depType][dep];

            if (typeof currentSpec === 'string' && currentSpec.startsWith('workspace:')) {
              // Normalise workspace protocol without forcing a publishable version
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
      console.error(`  ❌ Error updating ${pkgPath}: ${err.message}`);
      process.exitCode = 1;
    }
  }

  // The MCP Registry listing (issue #835) names the published npm version and
  // the Docker tag, so server.json moves with every release cut. The registry
  // verifies both artifacts at exactly these versions when the release publishes.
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
      console.error(`  ❌ Error updating server.json: ${err.message}`);
      process.exitCode = 1;
    }
  }

  // PyPI launcher version (issue #1273): keep mcp_debugger_launcher/pyproject.toml
  // aligned with the repo version on every cut.
  const pyprojectPath = path.join(rootDir, 'mcp_debugger_launcher', 'pyproject.toml');
  if (fs.existsSync(pyprojectPath)) {
    try {
      const raw = fs.readFileSync(pyprojectPath, 'utf8');
      const updated = updatePyprojectVersion(raw, resolvedTarget);
      if (updated.changed) {
        fs.writeFileSync(pyprojectPath, updated.content);
        versionChanges.push(`  ✅ mcp_debugger_launcher/pyproject.toml: ${updated.oldVersion} → ${resolvedTarget}`);
        updatedCount++;
      } else {
        versionChanges.push(`  ⏩ mcp_debugger_launcher/pyproject.toml: already at ${resolvedTarget}`);
      }
    } catch (err) {
      console.error(`  ❌ Error updating mcp_debugger_launcher/pyproject.toml: ${err.message}`);
      process.exitCode = 1;
    }
  }

  // Release workflow dispatch default ref (issue #1273): every job checks out
  // github.event.inputs.ref when dispatched, so keep the default pointed at the
  // tag being cut (`refs/tags/v<version>`).
  const releaseYmlPath = path.join(rootDir, '.github', 'workflows', 'release.yml');
  if (fs.existsSync(releaseYmlPath)) {
    try {
      const raw = fs.readFileSync(releaseYmlPath, 'utf8');
      const updated = updateWorkflowDispatchRef(raw, resolvedTarget);
      if (updated.changed) {
        fs.writeFileSync(releaseYmlPath, updated.content);
        versionChanges.push(
          `  ✅ .github/workflows/release.yml (workflow_dispatch ref): ${updated.oldRef} → ${updated.expectedRef}`
        );
        updatedCount++;
      } else {
        versionChanges.push(
          `  ⏩ .github/workflows/release.yml (workflow_dispatch ref): already at ${updated.expectedRef}`
        );
      }
    } catch (err) {
      console.error(`  ❌ Error updating .github/workflows/release.yml: ${err.message}`);
      process.exitCode = 1;
    }
  }

  console.log('📋 Version changes:');
  versionChanges.forEach(change => console.log(change));

  if (updatedCount > 0) {
    console.log(`\n✨ Updated ${updatedCount} file(s)/package(s) to version ${resolvedTarget}`);
    console.log('\n⚠️  Remember to:');
    console.log('  1. Run "pnpm install" to update lockfile');
    console.log('  2. Run tests to ensure everything works');
    console.log('  3. Update CHANGELOG.md with version notes');
    console.log('  4. Commit changes with message like: "chore: sync package versions to ' + resolvedTarget + '"');
  } else {
    console.log('\n✅ All packages already at version ' + resolvedTarget);
  }

  return { updatedCount, versionChanges };
}

module.exports = {
  discoverWorkspacePackages,
  readPyprojectVersion,
  updatePyprojectVersion,
  readWorkflowDispatchRef,
  updateWorkflowDispatchRef,
  syncVersions
};

if (require.main === module) {
  syncVersions({ targetVersion: process.argv[2] }).catch(err => {
    console.error(`❌ Fatal error: ${err.message}`);
    process.exit(1);
  });
}
