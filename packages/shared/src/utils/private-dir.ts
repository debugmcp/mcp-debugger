/**
 * Which directories belong to this account alone, and where the server keeps what it writes
 * outside the user's project.
 *
 * Per-user state does not belong in a namespace that is shared. The system temp directory is
 * shared between accounts on most Linux machines, and so is any world-writable directory a
 * source file may sit in: whoever creates a name there first owns it. So:
 *
 * - The state directory (logs, session files, caches) is `<tmp>/debug-mcp-server` only where
 *   the temp directory itself is this account's own: macOS's per-user temp, a private TMPDIR,
 *   and Windows, where it is per user. Where the temp directory is shared it is under the home
 *   directory (`$XDG_STATE_HOME/mcp-debugger`, by default `~/.local/state/mcp-debugger`). A
 *   fresh random directory in the temp directory is the last resort.
 * - A directory whose content is used (the state directory, a build cache next to a source)
 *   is this account's own when it is a real directory (not a link), this account owns it, and
 *   nobody else can write into it: not everyone, and not its group. Whether a group is the
 *   account's alone cannot be verified from here, so a group-writable directory is refused,
 *   also the one a umask of 002 leaves; `chmod g-w` makes it usable.
 * - A directory that is only on the way to one (the home directory, `~/.local`) is commonly
 *   group-writable under a umask of 002. It is accepted when that group is the account's own
 *   by its id (the user-private-group convention: gid equals uid) or the directory is sticky.
 *   That is a convention, not a verification, which is why it is not used for the directories
 *   above: here it only bounds who could swap what lies beyond, between a check and a use,
 *   and what protects the content is the check of the directory that holds it, made again at
 *   each use. With any other group-writable directory on the way, a fresh directory is used.
 * - A directory this code creates is made with mode 0700, whatever the umask, and a file that
 *   is run or read back has to be this account's own and out of others' reach (`whyNotOwnFile`).
 *
 * Everything the server and the adapters keep outside the project goes through
 * `privateStatePath()`; no other code names a temp path, and nothing gets the bare directory
 * to join names onto by hand. The choice is checked again at each use.
 *
 * On Windows `fs` reports neither owner nor mode, so only the link check applies there.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface OwnershipOptions {
  /** The account to compare owners with; this process's by default. */
  uid?: number;
  platform?: NodeJS.Platform;
  /** The directory is only on the way to one whose content is used: see the head of this file. */
  onTheWay?: boolean;
  /** The account's own group, for a directory on the way; by default the group whose id is `uid`. */
  ownGroup?: number;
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
  if (stat.mode & 0o002) return 'other accounts can write into it';
  if (stat.mode & 0o020) {
    if (!options.onTheWay) {
      return 'its group can write into it (chmod g-w makes it usable)';
    }
    if (stat.gid !== (options.ownGroup ?? uid) && !(stat.mode & 0o1000)) {
      return `a group other than this account's own can write into it (gid ${stat.gid})`;
    }
  }
  return undefined;
}

/** A name Windows reserves for a device, with or without an extension (`NUL`, `com1.x`, `CONOUT$`). */
export function isWindowsDeviceName(name: string): boolean {
  return /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]|CONIN\$|CONOUT\$|CLOCK\$)(?:\.|$)/i.test(name);
}

/**
 * The stem of a file name, for naming what is built from that file. `path.basename('...cpp',
 * '.cpp')` is `..`, a name that ends in a dot or a space is another name to most Windows
 * programs, and a device name is no file at all there: such a stem is replaced by `program`,
 * so the result is always one usable name.
 */
export function stemForDerivedName(filePath: string): string {
  const stem = path.basename(filePath, path.extname(filePath));
  return stem === '' || /[. ]$/.test(stem) || isWindowsDeviceName(stem) ? 'program' : stem;
}

/**
 * Why `file` cannot be taken for this account's own file, to be run or read back; undefined
 * when it can. A real file (not a link), owned by this account, that nobody else can change:
 * either its own mode says so, or its directory lets nobody else in.
 */
export function whyNotOwnFile(file: string, options: OwnershipOptions = {}): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return 'it does not exist';
  }
  if (stat.isSymbolicLink()) return 'it is a link';
  if (!stat.isFile()) return 'it is not a file';
  if (options.ownerUnknown || (options.platform ?? process.platform) === 'win32') return undefined;
  const uid = options.uid ?? process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) return `it belongs to another account (uid ${stat.uid})`;
  if (stat.mode & 0o022) {
    let directoryMode = 0o777;
    try {
      directoryMode = fs.lstatSync(path.dirname(file)).mode;
    } catch {
      // judged as open
    }
    if (directoryMode & 0o077) return 'other accounts can write into it';
  }
  return undefined;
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
      fs.mkdirSync(dir, { mode: options.mode ?? 0o700 });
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
  /** The temp directory; `os.tmpdir()` by default. */
  tmp?: string;
  /** The home directory; `os.homedir()` by default. */
  home?: string;
  /** `XDG_STATE_HOME`; the environment's by default. Used only when it is an absolute path. */
  xdgStateHome?: string;
  uid?: number;
  platform?: NodeJS.Platform;
}

const STATE_DIR_NAME = 'debug-mcp-server';
const HOME_STATE_DIR_NAME = 'mcp-debugger';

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
 * The home directory as a place to build on: resolved first, since a home directory may
 * itself be a link (to another disk, say), and then judged like any other directory.
 */
function ownHome(home: string, ownership: OwnershipOptions): OwnDirectoryChain {
  if (!home || !path.isAbsolute(home)) {
    return { refused: 'no home directory' };
  }
  let resolved: string;
  try {
    resolved = fs.realpathSync(home);
  } catch {
    return { refused: `the home directory ${home} does not exist` };
  }
  const reason = whyNotOwnDirectory(resolved, { ...ownership, onTheWay: true });
  return reason === undefined ? { dir: resolved } : { refused: `the home directory ${resolved} is not used: ${reason}` };
}

/** Why a location was not used, joined for the notice. */
const reasons = (refusals: readonly string[]): string => refusals.join('; ');

/**
 * Choose the state directory: see the head of this file for the rule. Nothing already lying
 * in a shared temp directory is adopted, whatever its name, owner or mode: what is in it may
 * not be ours.
 */
function chooseStateDir(options: PrivateStateDirOptions): ChosenStateDir {
  const tmp = options.tmp ?? os.tmpdir();
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? process.getuid?.();
  const refusals: string[] = [];
  const settle = (chain: OwnDirectoryChain): ChosenStateDir | undefined => {
    if ('refused' in chain) {
      refusals.push(chain.refused);
      return undefined;
    }
    if (platform !== 'win32' && fs.statSync(chain.dir).mode & 0o077) {
      fs.chmodSync(chain.dir, 0o700); // ours, in a place only we can reach: close it
    }
    return { dir: chain.dir, verified: true };
  };
  try {
    // TMPDIR may name a directory nobody has made yet; earlier versions made it on the way.
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  } catch {
    // The attempts below report what is wrong with it.
  }

  const tmpIsOurs = whyNotOwnDirectory(tmp, { uid, platform }) === undefined;
  if (tmpIsOurs) {
    const inTmp = settle(ensureOwnDirectoryChain(tmp, [STATE_DIR_NAME], { uid, platform }));
    if (inTmp) {
      return inTmp;
    }
  } else if (platform !== 'win32') {
    const xdg = options.xdgStateHome ?? process.env.XDG_STATE_HOME;
    let stateHome: OwnDirectoryChain;
    if (xdg !== undefined && path.isAbsolute(xdg)) {
      // The user's own choice of place: made as asked, and judged like the rest.
      try {
        fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
      } catch {
        // judged just below
      }
      const reason = whyNotOwnDirectory(xdg, { uid, platform, onTheWay: true });
      stateHome = reason === undefined ? { dir: xdg } : { refused: `${xdg} is not used: ${reason}` };
    } else {
      stateHome = ownHome(options.home ?? os.homedir(), { uid, platform });
      if ('dir' in stateHome) {
        stateHome = ensureOwnDirectoryChain(stateHome.dir, ['.local', 'state'], { uid, platform, onTheWay: true });
      }
    }
    if ('refused' in stateHome) {
      refusals.push(stateHome.refused);
    } else {
      const inHome = settle(ensureOwnDirectoryChain(stateHome.dir, [HOME_STATE_DIR_NAME], { uid, platform }));
      if (inHome) {
        return inHome;
      }
    }
  }

  const fresh = fs.mkdtempSync(path.join(tmp, `${STATE_DIR_NAME}-tmp-`));
  const made = fs.lstatSync(fresh);
  return {
    dir: fresh,
    // Just made by this process, so ours and closed. A file system that says otherwise does not
    // report owners; only then are owner and mode left out of the later checks, for this
    // directory and what is created inside it, and the identity below is what holds.
    verified: whyNotOwnDirectory(fresh, { uid, platform }) === undefined,
    identity: { dev: made.dev, ino: made.ino },
    notice: `${reasons(refusals)}. Using ${fresh} for this process only.`
  };
}

export interface PrivateState {
  /** The state directory, chosen on first use and checked again at each call. */
  dir(): string;
  /** A directory inside it, created one checked directory at a time. Throws when one is not this account's own. */
  path(...segments: string[]): string;
  /** Why a fresh directory had to be made, when neither the temp nor the home location could be used; undefined otherwise. */
  notice(): string | undefined;
}

export function createPrivateState(options: PrivateStateDirOptions = {}): PrivateState {
  let chosen: ChosenStateDir | undefined;
  const ownership = (state: ChosenStateDir): OwnershipOptions => ({ uid: options.uid, platform: options.platform, ownerUnknown: !state.verified });
  const stillOurs = (state: ChosenStateDir): boolean => {
    if (whyNotOwnDirectory(state.dir, ownership(state)) !== undefined) {
      return false;
    }
    if (state.identity === undefined) {
      return true;
    }
    try {
      const now = fs.lstatSync(state.dir);
      return now.dev === state.identity.dev && now.ino === state.identity.ino;
    } catch {
      return false; // gone between the two looks
    }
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
      const chain = ensureOwnDirectoryChain(state.dir, segments, ownership(state));
      if ('refused' in chain) {
        throw new Error(chain.refused);
      }
      return chain.dir;
    },
    notice: () => current().notice
  };
}

const shared = createPrivateState();

/**
 * A directory inside this process's state directory, created; the state directory itself when
 * no segment is given. See `createPrivateState`.
 */
export function privateStatePath(...segments: string[]): string {
  return shared.path(...segments);
}

/** Why a fresh state directory had to be made, for the log; undefined when the usual one is in use. */
export function privateStateNotice(): string | undefined {
  return shared.notice();
}
