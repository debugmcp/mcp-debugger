/**
 * TypeScript runner detector for tsx and ts-node
 * - Local-first: <cwd>/node_modules/.bin/<name>[.cmd|.exe]
 * - PATH fallback: whichInPath with Windows suffix preference (.cmd -> .exe -> bare)
 * - Returns absolute paths, or undefined when not found
 * - Caches results module-wide; export clearCache() for tests
 *
 * @since 0.1.0
 */
import * as path from 'path';
import { FileSystem, NodeFileSystem, whyNotOwnDirectory } from '@debugmcp/shared';
import { whichInPath, isWindows } from './executable-resolver.js';

export type TsRunnerDetection = { tsx?: string; tsNode?: string };

const cachedByCwd = new Map<string, TsRunnerDetection>();

// Default filesystem instance for production use
let defaultFileSystem: FileSystem = new NodeFileSystem();

/**
 * Set the default filesystem implementation (useful for testing)
 * @param fileSystem The FileSystem to use as default
 */
export function setDefaultFileSystem(fileSystem: FileSystem): void {
  defaultFileSystem = fileSystem;
}

export function clearCache(): void {
  cachedByCwd.clear();
}

function toAbs(p: string): string {
  return path.resolve(p);
}

/**
 * Detects a single TS runner binary.
 * - name: 'tsx' or 'ts-node'
 * - cwd: directory to check for local node_modules/.bin first
 * - fileSystem: optional filesystem implementation for testing
 */
export function detectBinary(
  name: 'tsx' | 'ts-node',
  cwd: string,
  fileSystem: FileSystem = defaultFileSystem,
  // The runner is run. A node_modules next to the program is used only when it is this
  // account's own: the program may sit in a directory everyone can write to, where another
  // account could have put a node_modules first. A test double's file system has no owners.
  isOwnDirectory: (dir: string) => boolean = fileSystem instanceof NodeFileSystem
    ? (dir) => whyNotOwnDirectory(dir, { onTheWay: true }) === undefined
    : () => true
): string | undefined {
  const candidates = isWindows() ? [`${name}.cmd`, `${name}.exe`, `${name}`] : [name];

  // Local-first: <cwd>/node_modules/.bin/<candidate>
  const localBinDir = path.join(cwd, 'node_modules', '.bin');
  const localIsOurs = (() => {
    try {
      return isOwnDirectory(path.join(cwd, 'node_modules')) && isOwnDirectory(localBinDir);
    } catch {
      return false;
    }
  })();
  for (const n of localIsOurs ? candidates : []) {
    const localPath = path.join(localBinDir, n);
    try {
      if (fileSystem.existsSync(localPath)) {
        return toAbs(localPath);
      }
    } catch {
      // ignore fs errors
    }
  }

  // PATH fallback
  const found = whichInPath(candidates, fileSystem);
  if (found) {
    return toAbs(found);
  }

  return undefined;
}

/**
 * Detects tsx and ts-node runners with process-level caching.
 * No throw; returns undefineds when not found.
 */
export function detectTsRunners(
  cwd: string = process.cwd(),
  fileSystem: FileSystem = defaultFileSystem
): TsRunnerDetection {
  const hit = cachedByCwd.get(cwd);
  if (hit) {
    return hit;
  }

  const tsx = detectBinary('tsx', cwd, fileSystem);
  const tsNode = detectBinary('ts-node', cwd, fileSystem);

  const result: TsRunnerDetection = { tsx, tsNode };
  cachedByCwd.set(cwd, result);
  return result;
}
