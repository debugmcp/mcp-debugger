/**
 * Which directories belong to this account alone, and where the server keeps what it writes
 * outside the user's project.
 *
 * The system temp directory is shared between accounts on most Linux machines, and so is any
 * world-writable directory a source file may sit in. Whoever creates a name there first owns it.
 * A directory in such a place is therefore used only when it is a real directory (not a link),
 * this account owns it, and nobody else can write into it. Everything the server and the adapters
 * keep under the temp directory goes through `privateStateDir()`; no other code names a temp path.
 *
 * On Windows `fs` reports neither owner nor mode, so only the link check applies there. The
 * default temp directory on Windows is per user.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface OwnershipOptions {
  /** The account to compare owners with; this process's by default. */
  uid?: number;
  platform?: NodeJS.Platform;
  /** Also refuse a directory the group can write into. */
  exclusive?: boolean;
}

/** Why `dir` cannot be taken for this account's own directory; undefined when it can. */
export function whyNotOwnDirectory(dir: string, options: OwnershipOptions = {}): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return 'it does not exist';
  }
  if (stat.isSymbolicLink()) return 'it is a link';
  if (!stat.isDirectory()) return 'it is not a directory';
  if ((options.platform ?? process.platform) === 'win32') return undefined;
  const uid = options.uid ?? process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) return `it belongs to another account (uid ${stat.uid})`;
  if (stat.mode & (options.exclusive ? 0o022 : 0o002)) return 'other accounts can write into it';
  return undefined;
}

export type OwnDirectoryChain = { dir: string } | { refused: string };

/** A segment is one directory name: nothing that could step out of, or deeper into, where it is joined. */
function assertSingleName(segment: string): void {
  if (segment === '' || segment === '.' || segment === '..' || /[\\/]/.test(segment)) {
    throw new Error(`not a single directory name: segment ${JSON.stringify(segment)}`);
  }
}

/**
 * Create `segments` below `base`, one directory at a time, and return the last one. Refused,
 * with the reason, as soon as one of them is not this account's own or cannot be created:
 * nothing is created behind a link or inside another account's directory. `base` itself is
 * not judged; it may be a shared directory.
 */
export function ensureOwnDirectoryChain(base: string, segments: readonly string[], options: OwnershipOptions & { mode?: number } = {}): OwnDirectoryChain {
  let dir = base;
  for (const segment of segments) {
    assertSingleName(segment);
    dir = path.join(dir, segment);
    try {
      fs.mkdirSync(dir, options.mode === undefined ? undefined : { mode: options.mode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { refused: `${dir} cannot be created (${error instanceof Error ? error.message : String(error)})` };
      }
    }
    const reason = whyNotOwnDirectory(dir, options);
    if (reason) return { refused: `${dir} is not used: ${reason}` };
  }
  return { dir };
}

export interface PrivateStateDirOptions {
  /** The temp directory to look in; `os.tmpdir()` by default. */
  tmp?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  warn?: (message: string) => void;
}

const STATE_DIR_NAME = 'debug-mcp-server';

/**
 * The directory for this account's logs, session files and caches under `tmp`.
 *
 * `debug-mcp-server` when this account owns it, which is the documented location; otherwise
 * `debug-mcp-server-<uid>`, so two people on one machine each keep a stable directory; otherwise
 * a fresh one with a random name, which lasts for this process only. A directory that another
 * account could write into is never adopted, even if this account owns it now: what is already in
 * it may not be ours.
 */
export function resolvePrivateStateDir(options: PrivateStateDirOptions = {}): string {
  const tmp = options.tmp ?? os.tmpdir();
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? process.getuid?.();
  const names = platform === 'win32' || uid === undefined ? [STATE_DIR_NAME] : [STATE_DIR_NAME, `${STATE_DIR_NAME}-${uid}`];
  const refusals: string[] = [];
  for (const name of names) {
    const chain = ensureOwnDirectoryChain(tmp, [name], { uid, platform, exclusive: true, mode: 0o700 });
    if ('refused' in chain) {
      refusals.push(chain.refused);
      continue;
    }
    if (platform !== 'win32' && fs.statSync(chain.dir).mode & 0o077) {
      // Ours, and never writable by others: an older version made it readable. Close it.
      fs.chmodSync(chain.dir, 0o700);
    }
    return chain.dir;
  }
  const fresh = fs.mkdtempSync(path.join(tmp, `${STATE_DIR_NAME}-tmp-`));
  options.warn?.(`${refusals.join('; ')}. Using ${fresh} for this process only.`);
  return fresh;
}

let cached: string | undefined;

/** `resolvePrivateStateDir()` for this process, decided once. */
export function privateStateDir(warn?: (message: string) => void): string {
  cached ??= resolvePrivateStateDir({ warn });
  return cached;
}

/** A directory inside `privateStateDir()`, created. */
export function privateStatePath(...segments: string[]): string {
  segments.forEach(assertSingleName);
  const dir = path.join(privateStateDir(), ...segments);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
