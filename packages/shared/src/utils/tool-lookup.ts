/**
 * Where a tool is looked for when nobody gave its path.
 *
 * What the server runs comes from a place the user named (the launch configuration, the
 * adapter's variable, a directory on PATH), from the installation, or from a fixed install
 * location that ordinary accounts cannot write by default. Two kinds of place are neither:
 *
 * - The working directory. The `which` package and `where.exe` answer with a file there before
 *   they read PATH on Windows, and an empty or relative PATH entry means the same thing. A
 *   server started in a directory someone else filled would run what is in it. So PATH is read
 *   here, and only its absolute entries.
 * - A folder at the root of a Windows drive (`C:\msys64`, `C:\Python312`). Any account may
 *   create a folder there, and one an installer made inherits the root's permissions, which let
 *   every account change it, unless the installer closed it; `fs` cannot tell which. Such a
 *   folder is used when it is on PATH or named in the adapter's variable, and not otherwise.
 *   `unusedInstallHint` says so when the tool is missing and one of them holds it.
 *
 * A fixed location under the home directory or LOCALAPPDATA goes through `knownDir`: with the
 * variable unset, `path.join('', 'go', 'bin')` is a relative path, which is the working
 * directory again.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface PathLookupOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Whether `candidate` is a file that can be run; the file system by default. */
  isFile?: (candidate: string) => boolean;
}

const pathFor = (platform: NodeJS.Platform): typeof path.win32 => (platform === 'win32' ? path.win32 : path.posix);

/** A path that names one place whatever the working directory and the current drive are. */
function isFullyQualified(candidate: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return candidate.startsWith('/');
  return /^[A-Za-z]:[\\/]/.test(candidate) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(candidate);
}

/** An environment variable by name; whatever its case on Windows, as a copied environment has it. */
function readEnv(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (env[name] !== undefined || platform !== 'win32') return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name && env[candidate] !== undefined);
  return key === undefined ? undefined : env[key];
}

/** The directories PATH names: its absolute entries, in order. Empty and relative entries are the working directory and are left out. */
export function pathDirectories(options: PathLookupOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const value = readEnv(options.env ?? process.env, 'PATH', platform) ?? '';
  return value
    .split(platform === 'win32' ? ';' : ':')
    .map((entry) => (platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry))
    .filter((entry) => isFullyQualified(entry, platform));
}

function defaultIsFile(platform: NodeJS.Platform): (candidate: string) => boolean {
  return (candidate) => {
    try {
      if (!fs.statSync(candidate).isFile()) return false;
      if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

/** The file names a bare tool name stands for: on Windows one per PATHEXT extension, unless it carries one already. */
function namesFor(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [name];
  // Unset or empty: the order the `which` package used, so the same file is found as before.
  const extensions = (readEnv(env, 'PATHEXT', platform) || '.EXE;.CMD;.BAT;.COM').split(';').filter((extension) => /^\.[^.\\/]+$/.test(extension));
  const own = path.win32.extname(name).toLowerCase();
  if (own && extensions.some((extension) => extension.toLowerCase() === own)) return [name];
  return extensions.map((extension) => name + extension);
}

function* onPath(name: string, options: PathLookupOptions): Generator<string, void, undefined> {
  const platform = options.platform ?? process.platform;
  if (!name || /[\\/]/.test(name) || (platform === 'win32' && name.includes(':'))) return;
  const env = options.env ?? process.env;
  const isFile = options.isFile ?? defaultIsFile(platform);
  const names = namesFor(name, env, platform);
  for (const dir of pathDirectories(options)) {
    for (const candidate of names) {
      const file = pathFor(platform).join(dir, candidate);
      if (isFile(file)) {
        yield file;
        break;
      }
    }
  }
}

/** Every place PATH has `name`, in PATH order. A name with a directory in it is not a lookup: nothing. */
export function findAllOnPath(name: string, options: PathLookupOptions = {}): string[] {
  return [...onPath(name, options)];
}

/** Where PATH has `name`; undefined when it has not. Never the working directory. */
export function findOnPath(name: string, options: PathLookupOptions = {}): string | undefined {
  for (const file of onPath(name, options)) {
    return file;
  }
  return undefined;
}

/**
 * The call shape of the `which` package, without its look into the working directory: a bare
 * name is looked up on PATH; a name with a directory in it is the caller's own path and is
 * answered as it is when that file exists. Rejects when there is nothing.
 */
export function whichOnPath(name: string, options: PathLookupOptions & { all: true }): Promise<string[]>;
export function whichOnPath(name: string, options?: PathLookupOptions & { all?: false }): Promise<string>;
export function whichOnPath(name: string, options: PathLookupOptions & { all?: boolean } = {}): Promise<string | string[]> {
  const found = whichAll(name, options);
  if (found.length === 0) {
    return Promise.reject(Object.assign(new Error(`not found: ${name}`), { code: 'ENOENT' }));
  }
  return Promise.resolve(options.all ? found : found[0]!);
}

/** `whichOnPath` without the promise: undefined when there is nothing. */
export function whichOnPathSync(name: string, options: PathLookupOptions = {}): string | undefined {
  return whichAll(name, options)[0];
}

function whichAll(name: string, options: PathLookupOptions): string[] {
  const platform = options.platform ?? process.platform;
  if (/[\\/]/.test(name)) {
    // The caller's own path: that file, or on Windows that file with an extension PATHEXT names
    // (`C:\\tools\\ruby` for `C:\\tools\\ruby.exe`).
    const isFile = options.isFile ?? defaultIsFile(platform);
    if (isFile(name)) return [name];
    if (platform !== 'win32') return [];
    const base = path.win32.basename(name);
    const completed = namesFor(base, options.env ?? process.env, platform)
      .filter((candidate) => candidate !== base)
      .map((candidate) => name.slice(0, name.length - base.length) + candidate)
      .find((candidate) => isFile(candidate));
    return completed ? [completed] : [];
  }
  return findAllOnPath(name, options);
}

/** What a program start without a shell tries for a bare name on Windows. */
const STARTABLE_EXTENSIONS = ['.com', '.exe'] as const;

/**
 * The command to hand to `spawn` or `execFile` for `command`.
 *
 * Node on Windows looks for a program given by bare name in the child's working directory
 * before PATH, unless NoDefaultCurrentDirectoryInExePath is set in this process's own
 * environment, which a server started by a desktop client does not have. So a bare name is
 * looked up here, in PATH's absolute entries, with the extensions a program start tries: the
 * answer is the file found, or a path that cannot exist, so that the start fails with ENOENT
 * as it would for a missing program and nothing in the working directory runs.
 *
 * A command with a directory in it is the caller's own path and is left alone. Off Windows
 * every command is left alone: the system looks a bare name up on PATH and nowhere else.
 */
export function resolveCommand(command: string, options: PathLookupOptions = {}): string {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || !isBareCommandName(command, platform)) return command;
  return findProgramOnPath(command, options) ?? `\\\\.\\NUL\\not-on-PATH\\${command}`;
}

/** A name with no directory in it: something to look up on PATH, never a path to test for existence. */
export function isBareCommandName(command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (command.length === 0) return false;
  // A backslash and a drive prefix are path syntax on Windows only.
  return platform === 'win32' ? !/[\\/]/.test(command) && !/^[A-Za-z]:/.test(command) : !command.includes('/');
}

/**
 * Where PATH has a program called `name` that can be STARTED; undefined when it has not. On
 * Windows a start tries `.com` and `.exe` (and the name as given when it carries an
 * extension), not PATHEXT's `.cmd` and `.bat`, which need a shell. Elsewhere it is the PATH
 * lookup. When the environment given has no PATH at all, this process's PATH is read, as Node
 * does for the start itself.
 */
export function findProgramOnPath(name: string, options: PathLookupOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform;
  if (!isBareCommandName(name, platform)) return undefined;
  const given = options.env ?? process.env;
  const env = readEnv(given, 'PATH', platform) === undefined ? { ...given, PATH: readEnv(process.env, 'PATH', platform) } : given;
  if (platform !== 'win32') return findOnPath(name, { ...options, env });
  const isFile = options.isFile ?? defaultIsFile(platform);
  const names = [...(name.includes('.') ? [name] : []), ...STARTABLE_EXTENSIONS.map((extension) => name + extension)];
  for (const dir of pathDirectories({ ...options, env })) {
    for (const candidate of names) {
      const file = path.win32.join(dir, candidate);
      if (isFile(file)) return file;
    }
  }
  return undefined;
}

export interface PackageOptions {
  exists?: (file: string) => boolean;
}

/** The package the code in `fromDir` belongs to: the nearest directory at or above it that holds a package.json. */
export function packageRootOf(fromDir: string, exists: (file: string) => boolean = fs.existsSync): string | undefined {
  let dir = path.resolve(fromDir);
  for (let level = 0; level < 6; level++) {
    if (exists(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/**
 * The candidates for a file of the installation that lie inside the package the code in
 * `fromDir` belongs to. Anything above that package is not the installation: from an installed
 * package it is the project it was installed into, a sibling package, or the root of a drive.
 * With no package.json in reach, two directories above the running code is the bound (the
 * widest our own layouts need: `dist/utils`, `src/utils`).
 */
export function insidePackage(fromDir: string, candidates: readonly string[], options: PackageOptions = {}): string[] {
  const root = packageRootOf(fromDir, options.exists) ?? path.resolve(fromDir, '..', '..');
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const fold = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
  return candidates.filter((candidate) => fold(path.resolve(candidate) + path.sep).startsWith(fold(prefix)));
}

export interface KnownDirOptions {
  platform?: NodeJS.Platform;
}

/**
 * A fixed install location below `base` (the home directory, LOCALAPPDATA): one path when the
 * base is an absolute path, nothing when it is missing or relative. Spread it into a list.
 */
export function knownDir(base: string | undefined, ...rest: string[] | [...segments: string[], options: KnownDirOptions]): string[] {
  const last = rest[rest.length - 1];
  const options: KnownDirOptions = typeof last === 'object' ? last : {};
  const segments = (rest as (string | KnownDirOptions)[]).filter((segment): segment is string => typeof segment === 'string');
  const platform = options.platform ?? process.platform;
  if (!base || !isFullyQualified(base, platform)) return [];
  return [pathFor(platform).join(base, ...segments)];
}

/**
 * A path inside the container image (`/app/...`), as a candidate for a file of the installation:
 * the path on Linux and macOS, nothing on Windows, where that spelling is a folder at the root
 * of the current drive.
 */
export function containerPath(candidate: string, options: KnownDirOptions = {}): string[] {
  return (options.platform ?? process.platform) === 'win32' ? [] : [candidate];
}

/**
 * The folders at the root of the system drive that earlier versions searched for these tools.
 * They are named here to be mentioned, never to be run from: see the head of this file.
 */
const DRIVE_ROOT_INSTALLS: Record<string, readonly string[]> = {
  cobc: ['C:\\msys64\\ucrt64\\bin', 'C:\\msys64\\mingw64\\bin', 'C:\\msys64\\clang64\\bin', 'C:\\GnuCOBOL\\bin'],
  ruby: ['C:\\Ruby34-x64\\bin', 'C:\\Ruby33-x64\\bin', 'C:\\Ruby32-x64\\bin', 'C:\\Ruby31-x64\\bin'],
  rdbg: ['C:\\Ruby34-x64\\bin', 'C:\\Ruby33-x64\\bin', 'C:\\Ruby32-x64\\bin', 'C:\\Ruby31-x64\\bin'],
  go: ['C:\\Go\\bin'],
  netcoredbg: ['C:\\netcoredbg', 'C:\\netcoredbg-x86'],
  dart: ['C:\\tools\\dart-sdk\\bin', 'C:\\dart-sdk\\bin', 'C:\\src\\dart-sdk\\bin'],
  flutter: ['C:\\src\\flutter\\bin', 'C:\\flutter\\bin', 'C:\\tools\\flutter\\bin', 'C:\\dev\\flutter\\bin'],
};

export interface UnusedInstallHintOptions {
  platform?: NodeJS.Platform;
  /** The adapter's variable that names the tool, for the message. */
  variable?: string;
  exists?: (candidate: string) => boolean;
}

/**
 * For a "not found" message on Windows: the copy of `tool` in a drive-root folder that was not
 * used, and how to use it. Undefined when there is none, and on other systems.
 */
export function unusedInstallHint(tool: string, options: UnusedInstallHintOptions = {}): string | undefined {
  if ((options.platform ?? process.platform) !== 'win32') return undefined;
  const exists = options.exists ?? ((candidate: string) => fs.existsSync(candidate));
  for (const dir of DRIVE_ROOT_INSTALLS[tool] ?? []) {
    for (const extension of ['.exe', '.bat', '.cmd']) {
      const file = path.win32.join(dir, tool + extension);
      if (exists(file)) {
        const name = options.variable ? `name it in ${options.variable} or put ${dir} on PATH` : `put ${dir} on PATH`;
        return `${file} exists and was not used: a folder at the root of a drive can be changed by any account on this computer unless it was closed, so it is searched only when you name it. To use it, ${name}.`;
      }
    }
  }
  return undefined;
}
