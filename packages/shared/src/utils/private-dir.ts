/**
 * Which directories belong to this account alone, and where the server keeps what it writes
 * outside the user's project.
 *
 * The system temp directory is shared between accounts on most Linux machines, and so is any
 * world-writable directory a source file may sit in. Whoever creates a name there first owns it.
 * A directory in such a place is therefore used only when it is a real directory (not a link),
 * this account owns it, and not everyone can write into it. The state directory is held to
 * more (`exclusive`): the group may not write into it either, because it is adopted with
 * whatever is already in it. A build cache next to a source may be group-writable: whoever
 * shares that group can already edit the source that is built and run.
 *
 * Everything the server and the adapters keep under the temp directory goes through
 * `privateStateDir()` and `privateStatePath()`; no other code names a temp path. The choice is
 * checked again at each use, because a server runs for days and a temp cleaner may remove a
 * directory it has not seen used, after which the name is anyone's to take.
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
  /**
   * Owners and modes mean nothing here (a host folder mounted into a container reports every
   * directory as someone else's and open to all): check only that it is a real directory.
   */
  ownerUnknown?: boolean;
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
  if (options.ownerUnknown || (options.platform ?? process.platform) === 'win32') return undefined;
  const uid = options.uid ?? process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) return `it belongs to another account (uid ${stat.uid})`;
  if (stat.mode & (options.exclusive ? 0o022 : 0o002)) return 'other accounts can write into it';
  return undefined;
}

/**
 * The stem of a file name, for naming what is built from that file. `path.basename('...cpp',
 * '.cpp')` is `..`, and a name that ends in a dot or a space is another name to most Windows
 * programs: such a stem is replaced by `program`, so the result is always one usable name.
 */
export function stemForDerivedName(filePath: string): string {
  const stem = path.basename(filePath, path.extname(filePath));
  return stem === '' || /[. ]$/.test(stem) ? 'program' : stem;
}

export type OwnDirectoryChain = { dir: string } | { refused: string };

/**
 * A segment is one directory name: nothing that could step out of, or deeper into, where it is
 * joined. On Windows that also excludes a name ending in a dot or a space, which most programs
 * there open as the name without it, so it would be one directory to this process and another
 * to a compiler it starts.
 */
function assertSingleName(segment: string, platform: NodeJS.Platform): void {
  const windows = platform === 'win32';
  if (segment === '' || segment === '.' || segment === '..' || segment.includes('/') || (windows && (segment.includes('\\') || /[. ]$/.test(segment)))) {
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
    assertSingleName(segment, options.platform ?? process.platform);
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

interface ChosenStateDir {
  dir: string;
  /**
   * Whether owner and mode can be checked here. False only for a fresh directory that the
   * file system reports as someone else's or as open to others right after this process
   * made it (a host folder mounted into a container does that).
   */
  verified: boolean;
  /**
   * Set for a fresh directory: the device and inode it had when this process made it. Its
   * random name is no claim to it, so at each use the directory under that name has to be
   * this very one.
   */
  identity?: { dev: number; ino: number };
  /** Why the usual directory is not the one in use. */
  notice?: string;
}

/**
 * The directory for this account's logs, session files and caches under `tmp`.
 *
 * `debug-mcp-server` when this account owns it, which is the documented location; otherwise
 * `debug-mcp-server-<uid>`, so two people on one machine each keep a stable directory; otherwise
 * a fresh one with a random name. A directory that the group or anyone else could write into is
 * never adopted, even if this account owns it: what is already in it may not be ours. That
 * includes one an earlier version made under a umask of 002.
 */
function chooseStateDir(options: PrivateStateDirOptions): ChosenStateDir {
  const tmp = options.tmp ?? os.tmpdir();
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? process.getuid?.();
  try {
    // TMPDIR may name a directory nobody has made yet; earlier versions made it on the way.
    fs.mkdirSync(tmp, { recursive: true });
  } catch {
    // The attempts below report what is wrong with it.
  }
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
    return { dir: chain.dir, verified: true, notice: refusals.length ? `${refusals.join('; ')}. Using ${chain.dir}.` : undefined };
  }
  const fresh = fs.mkdtempSync(path.join(tmp, `${STATE_DIR_NAME}-tmp-`));
  const made = fs.lstatSync(fresh);
  const notice = `${refusals.join('; ')}. Using ${fresh} for this process only.`;
  options.warn?.(notice);
  return {
    dir: fresh,
    // Just made by this process, so ours and closed. A file system that says otherwise does not
    // report owners; only then are owner and mode left out of the later checks, for this
    // directory and what is created inside it, and the identity below is what holds.
    verified: whyNotOwnDirectory(fresh, { uid, platform, exclusive: true }) === undefined,
    identity: { dev: made.dev, ino: made.ino },
    notice
  };
}

/** `chooseStateDir`, for one call. `createPrivateState` is what keeps the choice and checks it again. */
export function resolvePrivateStateDir(options: PrivateStateDirOptions = {}): string {
  return chooseStateDir(options).dir;
}

export interface PrivateState {
  /** The state directory, chosen on first use and checked again at each call. */
  dir(): string;
  /** A directory inside it, created one checked directory at a time. Throws when one is not this account's own. */
  path(...segments: string[]): string;
  /** Why the usual directory (`<tmp>/debug-mcp-server`) is not the one in use; undefined when it is. */
  notice(): string | undefined;
}

export function createPrivateState(options: PrivateStateDirOptions = {}): PrivateState {
  let chosen: ChosenStateDir | undefined;
  const ownership = (state: ChosenStateDir): OwnershipOptions => ({ uid: options.uid, platform: options.platform, ownerUnknown: !state.verified });
  const stillOurs = (state: ChosenStateDir): boolean => {
    if (whyNotOwnDirectory(state.dir, { ...ownership(state), exclusive: true }) !== undefined) {
      return false;
    }
    if (state.identity === undefined) {
      return true;
    }
    const now = fs.lstatSync(state.dir);
    return now.dev === state.identity.dev && now.ino === state.identity.ino;
  };
  const current = (): ChosenStateDir => {
    if (!chosen || !stillOurs(chosen)) {
      chosen = chooseStateDir(options);
    }
    return chosen;
  };
  return {
    dir: () => current().dir,
    path: (...segments) => {
      const state = current();
      const chain = ensureOwnDirectoryChain(state.dir, segments, { ...ownership(state), mode: 0o700 });
      if ('refused' in chain) {
        throw new Error(chain.refused);
      }
      return chain.dir;
    },
    notice: () => current().notice
  };
}

const shared = createPrivateState();

/** This process's state directory: see `createPrivateState`. */
export function privateStateDir(): string {
  return shared.dir();
}

/** A directory inside `privateStateDir()`, created. */
export function privateStatePath(...segments: string[]): string {
  return shared.path(...segments);
}

/** Why `<tmp>/debug-mcp-server` is not the directory in use, for the log; undefined when it is. */
export function privateStateNotice(): string | undefined {
  return shared.notice();
}
