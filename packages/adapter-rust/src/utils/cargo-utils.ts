/**
 * Cargo project utilities
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn } from 'child_process';
import { discoveryDirectories, resolveCommand, sanitizeStderr, sanitizeStderrTail } from '@debugmcp/shared';

/**
 * Redact secret-looking lines from accumulated cargo output while keeping
 * ordinary compiler diagnostics verbatim. Cargo output is returned to
 * callers (and from there can reach MCP tool errors), so it must never
 * carry env-var dumps or token-shaped values.
 */
function sanitizeCargoOutput(output: string): string {
  return sanitizeStderr(output.split(/\r?\n/)).join('\n');
}

/**
 * Cargo target information
 */
export interface CargoTarget {
  name: string;
  kind: string[];
  src_path: string;
}

/**
 * Resolve Cargo project information
 */
export async function resolveCargoProject(projectPath: string): Promise<{
  name: string;
  version: string;
  targets: CargoTarget[];
} | null> {
  try {
    const cargoTomlPath = path.join(projectPath, 'Cargo.toml');
    const cargoTomlContent = await fs.readFile(cargoTomlPath, 'utf-8');
    
    // Parse basic info from Cargo.toml (simplified parsing)
    // Note: This regex matches the first name/version in the file, not necessarily
    // within [package]. This is a known limitation for multi-table TOML files.
    const nameMatch = cargoTomlContent.match(/name\s*=\s*"([^"]+)"/);
    const versionMatch = cargoTomlContent.match(/version\s*=\s*"([^"]+)"/);
    
    if (!nameMatch) {
      return null;
    }
    
    // Get targets using cargo metadata
    const targets = await getCargoTargets(projectPath);
    
    return {
      name: nameMatch[1],
      version: versionMatch ? versionMatch[1] : '0.1.0',
      targets
    };
  } catch {
    return null;
  }
}

/**
 * Get Cargo targets (binaries, libraries, tests, etc.)
 */
export async function getCargoTargets(projectPath: string): Promise<CargoTarget[]> {
  return new Promise((resolve) => {
    let settled = false;
    const metadataProcess = spawn(resolveCommand('cargo'), ['metadata', '--format-version', '1'], {
      cwd: projectPath,
      windowsHide: true
    });

    let output = '';

    metadataProcess.stdout?.on('data', (data) => {
      output += data.toString();
    });

    metadataProcess.on('error', () => {
      if (settled) return;
      settled = true;
      resolve([]);
    });
    metadataProcess.on('exit', (code) => {
      if (settled) return;
      settled = true;
      if (code === 0 && output) {
        try {
          const metadata = JSON.parse(output);
          const targets: CargoTarget[] = [];

          // Extract targets from packages
          for (const pkg of metadata.packages) {
            const normalizedManifest = path.normalize(pkg.manifest_path);
            const normalizedProject = path.normalize(projectPath);
            if (normalizedManifest === path.join(normalizedProject, 'Cargo.toml') || normalizedManifest.startsWith(normalizedProject + path.sep)) {
              for (const target of pkg.targets) {
                targets.push({
                  name: target.name,
                  kind: target.kind,
                  src_path: target.src_path
                });
              }
            }
          }

          resolve(targets);
        } catch {
          resolve([]);
        }
      } else {
        resolve([]);
      }
    });
  });
}

/**
 * Find binary targets in a Cargo project
 */
export async function findBinaryTargets(projectPath: string): Promise<string[]> {
  const targets = await getCargoTargets(projectPath);
  return targets
    .filter(t => t.kind.includes('bin'))
    .map(t => t.name);
}

/**
 * Run Cargo test
 */
export async function runCargoTest(
  projectPath: string,
  testName?: string
): Promise<{ success: boolean; output: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const args = ['test'];
    if (testName) {
      args.push(testName);
    }

    const testProcess = spawn(resolveCommand('cargo'), args, {
      cwd: projectPath,
      windowsHide: true
    });

    let output = '';
    let errorOutput = '';

    testProcess.stdout?.on('data', (data) => {
      output += data.toString();
    });

    testProcess.stderr?.on('data', (data) => {
      errorOutput += data.toString();
    });

    testProcess.on('error', (error) => {
      if (settled) return;
      settled = true;
      resolve({
        success: false,
        output: `Test failed: ${error.message}`
      });
    });

    testProcess.on('exit', (code) => {
      if (settled) return;
      settled = true;
      resolve({
        success: code === 0,
        output: sanitizeCargoOutput(output + errorOutput)
      });
    });
  });
}

/**
 * Check if a Cargo project needs rebuilding
 */
export async function needsRebuild(
  projectPath: string,
  binaryName: string,
  release: boolean = false
): Promise<boolean> {
  const targetDir = path.join(
    projectPath,
    'target',
    release ? 'release' : 'debug'
  );
  
  const extension = process.platform === 'win32' ? '.exe' : '';
  const binaryPath = path.join(targetDir, `${binaryName}${extension}`);
  
  try {
    // Check if binary exists
    const binaryStats = await fs.stat(binaryPath);
    
    // Check source file modification times
    const srcDir = path.join(projectPath, 'src');
    const srcFiles = await getAllRustFiles(srcDir);
    
    for (const srcFile of srcFiles) {
      const srcStats = await fs.stat(srcFile);
      if (srcStats.mtime > binaryStats.mtime) {
        return true;
      }
    }
    
    // Check Cargo.toml modification time
    const cargoTomlPath = path.join(projectPath, 'Cargo.toml');
    const cargoStats = await fs.stat(cargoTomlPath);
    if (cargoStats.mtime > binaryStats.mtime) {
      return true;
    }
    
    return false;
  } catch {
    // Binary doesn't exist or error accessing files
    return true;
  }
}

/**
 * Get all Rust source files recursively
 */
async function getAllRustFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      
      if (entry.isDirectory()) {
        const subFiles = await getAllRustFiles(fullPath);
        files.push(...subFiles);
      } else if (entry.name.endsWith('.rs')) {
        files.push(fullPath);
      }
    }
  } catch {
    // Ignore errors reading directories
  }
  
  return files;
}

/**
 * Run cargo with specified arguments and return the build result
 */
export async function runCargoBuild(
  projectPath: string,
  args: string[]
): Promise<{ success: boolean; output: string }> {
  return new Promise((resolve) => {
    const buildProcess = spawn(resolveCommand('cargo'), args, {
      cwd: projectPath,
      windowsHide: true
    });
    
    let output = '';
    let errorOutput = '';
    
    buildProcess.stdout?.on('data', (data) => {
      output += data.toString();
    });
    
    buildProcess.stderr?.on('data', (data) => {
      errorOutput += data.toString();
    });
    
    let settled = false;

    buildProcess.on('error', (error) => {
      if (settled) return;
      settled = true;
      resolve({
        success: false,
        output: `Build failed: ${error.message}`
      });
    });

    buildProcess.on('exit', (code) => {
      if (settled) return;
      settled = true;
      resolve({
        success: code === 0,
        output: sanitizeCargoOutput(output + errorOutput)
      });
    });
  });
}

/**
 * Get the default binary name from Cargo metadata targets
 */
export async function getDefaultBinary(projectPath: string): Promise<string> {
  const cargoProject = await resolveCargoProject(projectPath);
  if (cargoProject) {
    // Find the first binary target
    const binTargets = cargoProject.targets.filter(t => t.kind.includes('bin'));
    if (binTargets.length > 0) {
      return binTargets[0].name;
    }
    // Fallback to package name
    return cargoProject.name;
  }
  
  // Last resort: look for main.rs
  try {
    const mainPath = path.join(projectPath, 'src', 'main.rs');
    await fs.access(mainPath);
    return path.basename(projectPath);
  } catch {
    return 'main';
  }
}

/**
 * Find the Cargo.toml file for a given Rust source file by walking up the directory tree
 */
export async function findCargoProjectRoot(filePath: string): Promise<string> {
  // Up to the filesystem root, or as far as other accounts cannot have put a Cargo.toml
  // (discovery-walk.ts in the shared package): the project found here is built and run.
  for (const dir of discoveryDirectories(path.dirname(path.resolve(filePath)))) {
    try {
      await fs.access(path.join(dir, 'Cargo.toml'));
      return dir;
    } catch {
      // Continue searching
    }
  }

  throw new Error(`No Cargo.toml found for ${filePath}`);
}

/**
 * Build the Cargo project with progress reporting
 */
export async function buildCargoProject(
  projectRoot: string,
  logger?: { info?: (msg: string) => void; error?: (msg: string) => void },
  buildMode: 'debug' | 'release' = 'debug'
): Promise<{ success: boolean; binaryPath?: string; error?: string }> {
  logger?.info?.(`[Rust Debugger] Building project at ${projectRoot}...`);
  
  const args = ['build'];
  if (buildMode === 'release') {
    args.push('--release');
  }
  
  return new Promise((resolve) => {
    let settled = false;
    const buildProcess = spawn(resolveCommand('cargo'), args, {
      cwd: projectRoot,
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';

    buildProcess.stdout?.on('data', (data) => {
      const msg = data.toString();
      stdout += msg;
      // Show compilation progress (sanitized: the chunk can carry more
      // than the Compiling line)
      if (msg.includes('Compiling')) {
        logger?.info?.(`[Rust Build] ${sanitizeCargoOutput(msg.trim())}`);
      }
    });

    buildProcess.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    buildProcess.on('error', (error) => {
      if (settled) return;
      settled = true;
      const errorMsg = `Build process error: ${error.message}`;
      logger?.error?.(`[Rust Debugger] ${errorMsg}`);
      resolve({ success: false, error: errorMsg });
    });

    buildProcess.on('exit', async (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        try {
          const binaryName = await getDefaultBinary(projectRoot);
          const binaryPath = path.join(
            projectRoot,
            'target',
            buildMode,
            process.platform === 'win32' ? `${binaryName}.exe` : binaryName
          );

          logger?.info?.(`[Rust Debugger] Build successful: ${binaryPath}`);
          resolve({ success: true, binaryPath });
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          logger?.error?.(`[Rust Debugger] Failed to determine binary path: ${errorMsg}`);
          resolve({ success: false, error: errorMsg });
        }
      } else {
        logger?.error?.(`[Rust Debugger] Build failed with code ${code}:\n${sanitizeCargoOutput(stderr)}`);
        // This error string reaches MCP tool responses. Capped looser than
        // the usual 10/2000 (see sanitizeStderrTail defaults) because the
        // actionable part of a cargo failure is multi-line compiler
        // diagnostics — still bounded, and secret-looking lines redact.
        resolve({
          success: false,
          error: sanitizeStderrTail(stderr || stdout, { maxLines: 50, maxChars: 4000 })
        });
      }
    });
  });
}
