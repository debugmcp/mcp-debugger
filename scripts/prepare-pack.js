#!/usr/bin/env node
/**
 * Prepare package for packing by resolving workspace: protocol dependencies
 * This mimics what pnpm publish does automatically
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isMain } from './lib/is-main.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PACKAGES_DIR = path.resolve(__dirname, '../packages');
const DEFAULT_PACKAGE_DIR = path.join(DEFAULT_PACKAGES_DIR, 'mcp-debugger');

const WORKSPACES = [
  'shared', 'codelldb-common', 'adapter-cobol', 'adapter-cpp', 'adapter-dart', 'adapter-dotnet', 'adapter-go', 'adapter-java',
  'adapter-javascript', 'adapter-python', 'adapter-mock', 'adapter-ruby', 'adapter-rust',
  'codelldb-win32-x64', 'codelldb-darwin-x64', 'codelldb-darwin-arm64', 'codelldb-linux-x64', 'codelldb-linux-arm64'
];

function log(message) {
  console.log(`[prepare-pack] ${message}`);
}

function warn(message) {
  console.warn(`[prepare-pack] ${message}`);
}

// Read workspace package versions
export function getWorkspaceVersions(packagesDir = DEFAULT_PACKAGES_DIR) {
  const versions = {};

  for (const ws of WORKSPACES) {
    const pkgPath = path.join(packagesDir, ws, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      versions[pkg.name] = pkg.version;
    }
  }

  return versions;
}

// Resolve workspace: protocol dependencies to concrete versions
export function resolveWorkspaceDeps(pkg, versions) {
  const resolved = { ...pkg };

  // Helper to resolve a dependency object
  const resolveDeps = (deps) => {
    if (!deps) return deps;

    const result = {};
    for (const [name, version] of Object.entries(deps)) {
      if (typeof version === 'string' && version.startsWith('workspace:')) {
        // any workspace: prefix -> use exact version
        const concreteVersion = versions[name];
        if (!concreteVersion) {
          throw new Error(`Cannot resolve workspace dependency ${name}`);
        }
        result[name] = concreteVersion;
        console.log(`  ${name}: ${version} -> ${concreteVersion}`);
      } else {
        result[name] = version;
      }
    }
    return result;
  };

  log('Resolving workspace dependencies:');

  if (resolved.dependencies) {
    resolved.dependencies = resolveDeps(resolved.dependencies);
  }

  if (resolved.devDependencies) {
    resolved.devDependencies = resolveDeps(resolved.devDependencies);
  }

  if (resolved.peerDependencies) {
    resolved.peerDependencies = resolveDeps(resolved.peerDependencies);
  }

  if (resolved.optionalDependencies) {
    resolved.optionalDependencies = resolveDeps(resolved.optionalDependencies);
  }

  return resolved;
}

export function preparePack({ packageDir = DEFAULT_PACKAGE_DIR, packagesDir = DEFAULT_PACKAGES_DIR } = {}) {
  const packageJson = path.join(packageDir, 'package.json');
  const backupJson = path.join(packageDir, 'package.json.backup');

  log('Preparing package.json for packing...');

  if (fs.existsSync(backupJson)) {
    warn('Found existing package.json.backup. Restoring original file before continuing.');
    fs.copyFileSync(backupJson, packageJson);
    fs.unlinkSync(backupJson);
    log('Restored original package.json.');
  }

  // Back up the exact bytes read from disk rather than a re-serialised object,
  // preserving trailing newline (or none), line endings, and indentation (#1270).
  const originalBytes = fs.readFileSync(packageJson);
  const pkg = JSON.parse(originalBytes.toString('utf8'));

  fs.writeFileSync(backupJson, originalBytes);
  log('Backed up original package.json.');

  // Get workspace versions
  const versions = getWorkspaceVersions(packagesDir);
  log('Found workspace versions:');
  for (const [name, version] of Object.entries(versions)) {
    console.log(`  ${name}@${version}`);
  }

  // Resolve workspace dependencies
  const resolved = resolveWorkspaceDeps(pkg, versions);

  // Write resolved package.json
  fs.writeFileSync(packageJson, JSON.stringify(resolved, null, 2) + '\n');
  log('Updated package.json with resolved versions.');
}

export function restorePack({ packageDir = DEFAULT_PACKAGE_DIR } = {}) {
  const packageJson = path.join(packageDir, 'package.json');
  const backupJson = path.join(packageDir, 'package.json.backup');

  log('Restoring original package.json...');

  if (fs.existsSync(backupJson)) {
    fs.copyFileSync(backupJson, packageJson);
    fs.unlinkSync(backupJson);
    log('Restored original package.json.');
  } else {
    warn('No backup found.');
  }
}

async function main() {
  const command = process.argv[2];

  if (command === 'prepare') {
    preparePack();
  } else if (command === 'restore') {
    restorePack();
  } else {
    console.error('Usage: node scripts/prepare-pack.js [prepare|restore]');
    process.exit(1);
  }
}

if (isMain(import.meta.url)) {
  main().catch(error => {
    console.error('Error:', error);
    process.exit(1);
  });
}
