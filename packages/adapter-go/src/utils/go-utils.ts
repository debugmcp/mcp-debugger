/**
 * Go/Delve utility functions for executable discovery and version checking
 * 
 * @since 0.1.0
 */

import * as path from 'path';
import * as fs from 'fs';
import { knownDir, pathDirectories, runVersionProbe, sanitizeStderrTail, unusedInstallHint } from '@debugmcp/shared';

interface Logger {
  debug?(message: string): void;
  info?(message: string): void;
  error?(message: string): void;
}

/**
 * Find the Go executable
 */
export async function findGoExecutable(
  preferredPath?: string,
  logger?: Logger
): Promise<string> {
  // If preferred path is specified and exists, use it
  if (preferredPath) {
    if (await fileExists(preferredPath)) {
      logger?.debug?.(`[GoUtils] Using preferred Go path: ${preferredPath}`);
      return preferredPath;
    }
    logger?.debug?.(`[GoUtils] Preferred path not found: ${preferredPath}`);
  }

  // Try common Go executable names
  const candidates = process.platform === 'win32'
    ? ['go.exe']
    : ['go'];

  for (const candidate of candidates) {
    const found = await findInPath(candidate);
    if (found) {
      logger?.debug?.(`[GoUtils] Found Go at: ${found}`);
      return found;
    }
  }

  // Try common installation paths
  const searchPaths = getGoSearchPaths();
  for (const searchPath of searchPaths) {
    const executable = process.platform === 'win32' ? 'go.exe' : 'go';
    const fullPath = path.join(searchPath, executable);
    if (await fileExists(fullPath)) {
      logger?.debug?.(`[GoUtils] Found Go at: ${fullPath}`);
      return fullPath;
    }
  }

  const unused = unusedInstallHint('go');
  throw new Error('Go executable not found. Please install Go from https://go.dev/dl/' + (unused ? `. ${unused}` : ''));
}

/**
 * Find the Delve (dlv) debugger executable
 */
export async function findDelveExecutable(
  preferredPath?: string,
  logger?: Logger
): Promise<string> {
  // If preferred path is specified and exists, use it
  if (preferredPath) {
    if (await fileExists(preferredPath)) {
      logger?.debug?.(`[GoUtils] Using preferred Delve path: ${preferredPath}`);
      return preferredPath;
    }
    logger?.debug?.(`[GoUtils] Preferred Delve path not found: ${preferredPath}`);
  }

  // DLV_PATH: a debug session reaches this function with the env var already
  // folded into preferredPath by the Go policy's resolveExecutablePath, so
  // reading it here keeps bare callers (doctor's validate probe) in agreement
  // with what a session would actually use (#639). Same tier semantics as
  // preferredPath: use it when it exists, otherwise log and fall through.
  const envPath = process.env.DLV_PATH;
  if (envPath && envPath !== preferredPath) {
    if (await fileExists(envPath)) {
      logger?.debug?.(`[GoUtils] Using Delve from DLV_PATH: ${envPath}`);
      return envPath;
    }
    logger?.debug?.(`[GoUtils] DLV_PATH is set but not found: ${envPath}`);
  }

  // Try common Delve executable names
  const candidates = process.platform === 'win32'
    ? ['dlv.exe', 'dlv-dap.exe']
    : ['dlv', 'dlv-dap'];

  for (const candidate of candidates) {
    const found = await findInPath(candidate);
    if (found) {
      logger?.debug?.(`[GoUtils] Found Delve at: ${found}`);
      return found;
    }
  }

  // Try GOPATH/bin and GOBIN
  const gopathBin = await getGopathBin();
  if (gopathBin) {
    const executable = process.platform === 'win32' ? 'dlv.exe' : 'dlv';
    const fullPath = path.join(gopathBin, executable);
    if (await fileExists(fullPath)) {
      logger?.debug?.(`[GoUtils] Found Delve at: ${fullPath}`);
      return fullPath;
    }
  }

  throw new Error(
    'Delve (dlv) not found. Install it with: go install github.com/go-delve/delve/cmd/dlv@latest'
  );
}

/**
 * Get the Go version. Through the shared probe (issue #969): read on close,
 * killed after 10 s.
 */
export async function getGoVersion(goPath: string): Promise<string | null> {
  const result = await runVersionProbe(goPath, ['version']);
  if (result.code !== 0) {
    return null;
  }
  // Parse "go version go1.21.0 darwin/arm64"
  const match = result.stdout.match(/go(\d+\.\d+(\.\d+)?)/);
  return match ? match[1]! : null;
}

/**
 * Get the Delve version
 */
export async function getDelveVersion(dlvPath: string): Promise<string | null> {
  const result = await runVersionProbe(dlvPath, ['version']);
  if (result.code !== 0) {
    return null;
  }
  // Parse "Delve Debugger\nVersion: 1.21.0"
  const match = result.stdout.match(/Version:\s*(\d+\.\d+\.\d+)/);
  return match ? match[1]! : null;
}

/**
 * Check if Delve supports DAP.
 * Returns an object with `supported` flag and optional `stderr` for diagnostics.
 *
 * A second dlv run beside `dlv version` on purpose: a build that answers
 * `version` can still fail `dap`, and this run's stderr is what the error
 * quotes. The two are independent, so the factory runs them side by side.
 */
export async function checkDelveDapSupport(dlvPath: string): Promise<{ supported: boolean; stderr?: string }> {
  const result = await runVersionProbe(dlvPath, ['dap', '--help']);
  if (result.error !== undefined) {
    return { supported: false, stderr: result.error };
  }
  // If dlv dap --help exits with code 0, DAP is supported.
  // The stderr text gets embedded verbatim into validation error
  // messages that reach MCP tool responses, so redact and cap it here.
  return {
    supported: result.code === 0,
    stderr: result.stderr.trim() ? sanitizeStderrTail(result.stderr) : undefined
  };
}

/**
 * Get common Go installation search paths
 */
export function getGoSearchPaths(): string[] {
  const paths: string[] = [];

  if (process.platform === 'win32') {
    // No folder at the root of a drive (the old `C:\Go`), and a location under the home
    // directory only when that is an absolute path: see tool-lookup.ts in the shared package.
    paths.push(
      'C:\\Program Files\\Go\\bin',
      ...knownDir(process.env.USERPROFILE, 'go', 'bin'),
      ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Go', 'bin')
    );
  } else if (process.platform === 'darwin') {
    paths.push(
      '/usr/local/go/bin',
      '/opt/homebrew/bin',
      '/opt/homebrew/opt/go/bin',
      ...knownDir(process.env.HOME, 'go', 'bin'),
      ...knownDir(process.env.HOME, '.local', 'bin')
    );
  } else {
    paths.push(
      '/usr/local/go/bin',
      '/usr/bin',
      ...knownDir(process.env.HOME, 'go', 'bin'),
      ...knownDir(process.env.HOME, '.local', 'bin')
    );
  }

  // Add GOBIN if set
  if (process.env.GOBIN) {
    paths.unshift(process.env.GOBIN);
  }

  return paths.filter(p => p.length > 0);
}

/**
 * Get GOPATH/bin directory
 */
async function getGopathBin(): Promise<string | null> {
  // Check GOBIN first
  if (process.env.GOBIN) {
    return process.env.GOBIN;
  }

  // Check GOPATH
  if (process.env.GOPATH) {
    return path.join(process.env.GOPATH, 'bin');
  }

  // Default GOPATH is ~/go
  // Only from a home directory that is an absolute path: a relative one would be a place under
  // the working directory.
  const home = process.env.HOME || process.env.USERPROFILE;
  const underHome = knownDir(home, 'go', 'bin')[0];
  if (underHome) {
    return underHome;
  }

  return null;
}

/**
 * Find executable in PATH
 */
async function findInPath(name: string): Promise<string | null> {
  // PATH's absolute entries only: an empty or relative one is the working directory.
  for (const dir of pathDirectories()) {
    const fullPath = path.join(dir, name);
    if (await fileExists(fullPath)) {
      return fullPath;
    }
  }

  return null;
}

/**
 * Check if file exists
 */
async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
