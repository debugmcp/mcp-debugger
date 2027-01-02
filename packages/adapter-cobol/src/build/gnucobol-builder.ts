/**
 * GnuCobolBuilder — runs `cobc` and turns its generated C into the COBOL symbol
 * manifest the DAP shim serves variables from.
 *
 * Three modes share one invocation shape:
 * - `executable`: `cobc -x … -o <dir>/<name>[.exe] <sources>` — source launch.
 * - `module`: `cobc -m … -o <dir>/<name>.<dll|so|dylib> <source>` — dynamically CALLed programs.
 * - `manifest-only`: `cobc [-x] -C … <sources>` — translate only; regenerates the
 *   manifest for a prebuilt executable without touching it.
 *
 * Measured constraints (issue #759 spike):
 * - `--save-temps` must be the bare form with cwd = the artifact directory; the
 *   `--save-temps=<dir>` form silently fails to move the intermediates on Windows.
 * - `-A "-O0 -gdwarf-4"` is mandatory on MinGW (DWARF-5 line tables are unreadable
 *   by LLDB in PE-COFF) and harmless elsewhere; `-fdump=ALL` makes the compiler emit
 *   the dump routine the parser reads, and `COBC_GEN_DUMP_COMMENTS=1` adds the
 *   REDEFINES / 88-level comment lines.
 * - A fresh key directory per (compiler, flags, sources) change: no in-place
 *   replacement of a possibly running executable.
 */
import { spawnCobc } from './cobc-spawn.js';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ensureOwnDirectoryChain, isWindowsDeviceName, privateStatePath, sanitizeStderrTail, stemForDerivedName, whyNotOwnDirectory, whyNotOwnFile, type OwnDirectoryChain } from '@debugmcp/shared';
import { parseGeneratedC } from '../manifest/index.js';
import type { CobolManifest } from '../manifest/schema.js';
import { computeBuildKey, hashFileContents } from './build-key.js';
import { cobcEnvironment, type CobcLocation } from './cobc-locator.js';

export type CobolBuildMode = 'executable' | 'module' | 'manifest-only';

export interface CobolBuildRequest {
  /** Absolute path: the main COBOL source (executable/module) or the prebuilt binary (manifest-only). */
  program: string;
  /** Additional sources compiled in the same invocation (static link), or the sources of a prebuilt binary. */
  sources?: string[];
  mode: CobolBuildMode;
  /** Translate a module loaded by cobcrun without an executable wrapper. */
  runner?: 'cobcrun';
  /** PID attach also needs the line map for a plain debug build. */
  attach?: boolean;
  /** Basename of the output (defaults to the program's basename without extension). */
  outputName?: string;
  /** `-std=<dialect>` (ibm, mf, cobol85, default, …). */
  dialect?: string;
  /** `-fixed` / `-free`; omitted → cobc's own default (fixed for .cob). */
  format?: 'fixed' | 'free';
  /** `-I <dir>` copybook search directories. */
  copybookDirs?: string[];
  /** Verbatim extra cobc flags (after ours, so they can override). */
  cobcFlags?: string[];
  /** `--debug`: all runtime checks (changes behaviour: subscript/ODO/numeric checks abort). */
  runtimeChecks?: boolean;
  forceRebuild?: boolean;
  /** Root for artifact directories; default `<dirname(program)>/.debug-mcp/cobol`. */
  artifactRoot?: string;
}

export interface CobolBuildResult {
  success: boolean;
  error?: string;
  /** The executable/module to launch (or the prebuilt binary in manifest-only mode). */
  binaryPath?: string;
  artifactDir?: string;
  /** One manifest per translation unit, written as `<src>.cobol-symbols.json` in the artifact dir. */
  manifestPaths: string[];
  manifests: CobolManifest[];
  buildKey: string;
  /** True when cobc ran in this call; false when a fresh artifact was reused. */
  compiled: boolean;
  /** Compiler warnings (sanitized) and manifest diagnostics. */
  diagnostics: string[];
  /** cobc argv used (without the executable), for logs and `build.json`. */
  argv: string[];
}

export interface GnuCobolBuilderLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  debug?: (message: string) => void;
}

export interface SpawnLike {
  (command: string, args: string[], options: { cwd: string; env: Record<string, string>; windowsHide: boolean; stdio: ['ignore', 'pipe', 'pipe'] }): {
    stdout: NodeJS.ReadableStream | null;
    stderr: NodeJS.ReadableStream | null;
    on: (event: 'error' | 'close', listener: (arg: unknown) => void) => unknown;
    kill: () => unknown;
  };
}

export interface GnuCobolBuilderDeps {
  cobc: CobcLocation;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  /** Also where `MCP_CONTAINER` is read: a container build keeps an environment root of its own (issue #1035). */
  env?: NodeJS.ProcessEnv;
  logger?: GnuCobolBuilderLogger;
  spawnFn?: SpawnLike;
  /** Compile timeout; cobc + gcc on a big program can take a while. */
  timeoutMs?: number;
  now?: () => Date;
  /** Test seam: a directory inside this account's private state directory, created. */
  statePath?: (...segments: string[]) => string;
}

/** Launchable COBOL source extensions (copybooks are `.cpy`/`.copy` and are never a `program`). */
export const COBOL_SOURCE_EXTENSIONS = ['.cob', '.cbl', '.cobol'] as const;
export const COBOL_COPYBOOK_EXTENSIONS = ['.cpy', '.copy'] as const;

export function isCobolSourceFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return (COBOL_SOURCE_EXTENSIONS as readonly string[]).includes(ext);
}

/** A compiled GnuCOBOL module for this platform (`cobc -m` output): what `runner: 'cobcrun'` runs prebuilt. */
export function isCobolModuleFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  return filePath.toLowerCase().endsWith(moduleExtension(platform));
}

export function isCobolTextFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return isCobolSourceFile(filePath) || (COBOL_COPYBOOK_EXTENSIONS as readonly string[]).includes(ext);
}

export function moduleExtension(platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return '.dll';
  }
  return platform === 'darwin' ? '.dylib' : '.so';
}

export function executableExtension(platform: NodeJS.Platform): string {
  return platform === 'win32' ? '.exe' : '';
}

/** Artifact directory naming, kept in one place so the shim/docs can describe it. */
export const ARTIFACT_ROOT_DIRNAME = path.join('.debug-mcp', 'cobol');
export const MANIFEST_SUFFIX = '.cobol-symbols.json';
export const MANIFEST_INDEX_NAME = 'manifest-index.json';
export const BUILD_INFO_NAME = 'build.json';
export const LATEST_POINTER_NAME = 'latest.json';
/** Older key directories kept per program (best effort; a locked directory is skipped). */
export const KEEP_ARTIFACT_DIRS = 3;

/**
 * The environment segment between the cache root and a program's root:
 * `<platform>-<arch>` (`linux-x64`, `win32-x64`), `-container` appended inside the Docker
 * image (`MCP_CONTAINER=true`). A host and a container sharing one bind-mounted workspace
 * each keep their own pointer, prune pool and key directories, so neither repoints,
 * prunes or reuses the other's (issue #1035); the segment is part of the build key too.
 */
export function buildEnvironmentSegment(env: { platform: NodeJS.Platform; arch: string; container: boolean }): string {
  return `${env.platform}-${env.arch}${env.container ? '-container' : ''}`;
}

const DEFAULT_TIMEOUT_MS = 180_000;
/** C compiler flags forwarded through `-A` (see the module doc for why DWARF-4). */
export const C_COMPILE_FLAGS = '-O0 -gdwarf-4';

export interface ManifestIndex {
  /** Name of the artifact directory (the probe key computed before cobc ran). */
  buildKey: string;
  /**
   * Content key over the sources AND the copybooks the build discovered. A later
   * launch reuses this artifact when its probe key (sources + these copybooks)
   * equals it — the first build cannot know its copybooks up front, so the
   * directory name and the content key legitimately differ.
   */
  contentKey?: string;
  outputName: string;
  mode: CobolBuildMode;
  binary?: string;
  manifests: string[];
  /** Every copybook any manifest referenced — hashed into the next build key. */
  copybooks: string[];
  cobcVersion: string | null;
  generatedAt: string;
}

/**
 * The cobc argv (pure, unit-testable). Output paths are absolute; sources are
 * passed absolute so the DWARF `#line` paths equal the breakpoint paths mcp-debugger sends.
 */
export function cobcArguments(
  request: CobolBuildRequest,
  outputPath: string | undefined,
  listingPath: string,
  sources: string[],
  unit: 'all' | 'main' | 'subprograms' = 'all'
): string[] {
  const args: string[] = [];
  // -C stops before compilation. Keep -x for an executable's main wrapper:
  // omitting it moves every generated statement in the body (#1294).
  const translate = request.mode === 'manifest-only';
  if (request.mode === 'executable' || (translate && unit !== 'subprograms' && !translatesModule(request))) {
    args.push('-x');
  }
  if (request.mode === 'module') {
    // `-m` takes one input per module; several statically linked sources go into one
    // module with `-b` (measured: `-m -o X a.cob b.cob` is "-o option invalid in this
    // combination" on cobc 3.2, `-b` builds a single DYNMAIN.dll that cobcrun runs).
    args.push(sources.length > 1 ? '-b' : '-m');
  } else if (translate) {
    args.push('-C');
  }
  args.push('-g', '-fdump=ALL', '--save-temps', '-t', listingPath, '-ftsymbols', '-A', C_COMPILE_FLAGS);
  if (request.dialect) {
    args.push(`-std=${request.dialect}`);
  }
  if (request.format === 'fixed') {
    args.push('-fixed');
  } else if (request.format === 'free') {
    args.push('-free');
  }
  for (const dir of request.copybookDirs ?? []) {
    args.push('-I', dir);
  }
  // cobc runs in the artifact directory, so copybooks beside the program are only found
  // when its own directory is searched too (after the caller's dirs).
  const sourceDir = sources.length > 0 ? path.dirname(sources[0]) : undefined;
  if (sourceDir !== undefined && !(request.copybookDirs ?? []).includes(sourceDir)) {
    args.push('-I', sourceDir);
  }
  if (request.runtimeChecks) {
    args.push('--debug');
  }
  args.push(...(request.cobcFlags ?? []));
  if (outputPath && !translate) {
    args.push('-o', outputPath);
  }
  args.push(...(unit === 'main' ? sources.slice(0, 1) : unit === 'subprograms' ? sources.slice(1) : sources));
  return args;
}

// Source IDs are local to a parse. Preserve the dump manifest's IDs even
// when a copybook was discovered in a different order in the second pass.
function addPlainMaps(manifest: CobolManifest, plain: CobolManifest): void {
  const ids = new Map(plain.sources.map(source =>
    [source.id, manifest.sources.find(candidate => candidate.path === source.path)?.id]));
  for (const program of manifest.programs) {
    const match = plain.programs.find(other => other.cFunction === program.cFunction);
    if (!match?.lineMap.length) throw new Error('no generated rows for ' + program.programId);
    program.plainLineMap = match.lineMap.map(row => {
      const sourceFileId = ids.get(row.sourceFileId);
      if (sourceFileId === undefined) throw new Error('unmatched source for ' + program.programId);
      return { ...row, sourceFileId };
    });
    program.plainControlFlow = match.controlFlow;
  }
}

function translatesModule(request: CobolBuildRequest): boolean {
  return request.runner === 'cobcrun' || /\.(?:dll|so|dylib)$/i.test(request.program);
}

// With -x -C cobc treats *every* source as a main program, rejecting
// PROCEDURE DIVISION USING. Keep the same search path for both passes.
function compilerRuns(request: CobolBuildRequest, output: string | undefined, listing: string, sources: string[]) {
  if (request.mode !== 'manifest-only' || translatesModule(request) || sources.length === 1) {
    return [{ argv: cobcArguments(request, output, listing, sources), listing }];
  }
  const subListing = listing + '.sub.lst';
  return [
    { argv: cobcArguments(request, output, listing, sources, 'main'), listing },
    { argv: cobcArguments(request, output, subListing, sources, 'subprograms'), listing: subListing }
  ];
}

/** The argv with output/listing paths removed — the part of the command that belongs in the build key. */
function keyArgv(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-o' || args[i] === '-t') {
      i++;
      continue;
    }
    if (args[i] === '-I') {
      // A copybook search dir changes what every COPY resolves to.
      out.push(args[i], args[i + 1] ?? '');
      i++;
      continue;
    }
    if (path.isAbsolute(args[i])) {
      // sources are hashed by content, not by path
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

/**
 * Whether a name read from file content may name a directory or a file. A PROGRAM-ID comes
 * from the source text and its quoted form accepts any character, so before it names
 * anything it has to be one plain, portable name: COBOL words plus what cobc tolerates in
 * quoted ids, at most 64 characters, no leading `-` (it would read as an option to
 * `cobcrun`) or `.`, no trailing `.`, and not a Windows device name (`NUL`, `COM1.x`,
 * `CONOUT$`).
 */
export function isSafeContentName(name: unknown): name is string {
  return typeof name === 'string'
    && /^[A-Za-z0-9_$@][A-Za-z0-9_$.@-]{0,63}$/.test(name)
    && !name.endsWith('.')
    && !isWindowsDeviceName(name);
}

/** The 12-hex build key (see build-key.ts). */
function isBuildKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{12}$/.test(value);
}

/** A regular file, following links: what a copybook has to be to be hashed. */
function isReadableFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A build directory's name: the 12-hex build key, or the key with `-2` … `-999` (see claimArtifactDir). */
function isBuildDirName(name: string): boolean {
  const match = /^[a-f0-9]{12}(?:-([1-9][0-9]{0,2}))?$/.exec(name);
  return match !== null && (match[1] === undefined || Number(match[1]) >= 2);
}

/**
 * Write a file by renaming a finished temporary file into place: a link at the target is
 * replaced instead of followed, and a reader never sees half a file.
 */
function writeFileAtomic(file: string, text: string): void {
  // A short name of its own: the target's name plus a suffix can be too long for the file system.
  const temporary = path.join(path.dirname(file), `.${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Whether a file holds a symbol manifest this version reads. */
function isManifestFile(file: string): boolean {
  const manifest = readJson<Partial<CobolManifest> | null>(file);
  return typeof manifest === 'object' && manifest !== null && manifest.schemaVersion === 1 && Array.isArray(manifest.programs) && Array.isArray(manifest.sources);
}

function lstatOrUndefined(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch {
    return undefined;
  }
}

const FREE_FORMAT_DIRECTIVE = /^\s*(?:>>\s*SOURCE(?:\s+FORMAT)?(?:\s+IS)?\s+FREE|\$\s*SET\s+SOURCEFORMAT\s*"FREE")/im;
const PROGRAM_ID_RE = /\bPROGRAM-ID\s*\.?\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9][A-Za-z0-9_-]*))/i;

/**
 * The PROGRAM-ID a COBOL source declares, as written, or undefined when none is found.
 *
 * libcob resolves a dynamic `CALL "NAME"` to `<NAME>.<so|dll|dylib>` on COB_LIBRARY_PATH
 * by file name, case-sensitively on Linux (measured on 3.1.2 and 3.2: `mod1.so` does not
 * satisfy `CALL "MOD1"`), so a `-m` module is written under this name rather than the
 * source file's basename. Comment lines go first — a commented-out old header is common:
 * fixed format drops lines with `*` or `/` in column 7 and reads columns 8-72 only; free
 * format (`-free`, or a `>>SOURCE FORMAT FREE` directive) drops `*>` to end of line.
 */
export function scanProgramId(sourcePath: string, format?: 'fixed' | 'free', cobcFlags: readonly string[] = []): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(sourcePath, 'latin1');
  } catch {
    return undefined;
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  // `*>` opens a comment in both formats; drop it before any column rule looks at the line.
  const lines = text.split(/\r?\n/).map((line) => {
    const comment = line.indexOf('*>');
    return comment >= 0 ? line.slice(0, comment) : line;
  });
  const flagFormat = cobcFlags.includes('-free') ? 'free' : cobcFlags.includes('-fixed') ? 'fixed' : undefined;
  const requested = flagFormat ?? format;
  const free = requested === 'free' || (requested !== 'fixed' && FREE_FORMAT_DIRECTIVE.test(text));
  const scan = (asFree: boolean, dropColumnSevenComments = !asFree): string | undefined => {
    const code = lines.map((line) => {
      if (dropColumnSevenComments && line.length > 6 && (line[6] === '*' || line[6] === '/')) {
        return '';
      }
      return asFree ? line : line.slice(7, 72);
    });
    const match = PROGRAM_ID_RE.exec(code.join(' '));
    return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
  };
  if (free) {
    return scan(true);
  }
  // Fixed first (its comment rule protects against a commented-out old header), then free —
  // cobc 3.2 detects free format itself, so a `PROGRAM-ID` in column 1 is a live one — with
  // the column-7 comment lines still dropped, so the retry cannot pick the old header either.
  return scan(false) ?? (requested === 'fixed' ? undefined : scan(true, true));
}

/**
 * Copybook paths from the `#line N "path"` markers of the preprocessed `.i` cobc keeps
 * under --save-temps: every copybook the compilation read, including ones only the
 * LINKAGE SECTION, a REDEFINES or an OCCURS subordinate uses — those get no `#line` row in
 * the generated C. Paths are taken as written (cobc does not escape them here).
 */
export function copybooksFromPreprocessed(iPath: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(iPath, 'latin1');
  } catch {
    return [];
  }
  const found = new Set<string>();
  for (const match of text.matchAll(/^#line\s+\d+\s+"([^"]*)"/gm)) {
    const p = match[1];
    if (p.length > 0 && fs.existsSync(p)) {
      found.add(path.resolve(p));
    }
  }
  return [...found];
}

function readJson<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export class GnuCobolBuilder {
  private readonly platform: NodeJS.Platform;
  private readonly arch: NodeJS.Architecture;
  private readonly env: NodeJS.ProcessEnv;
  /** `buildEnvironmentSegment` for this builder: the cache segment and the key's environment tag. */
  private readonly environment: string;
  private readonly spawnFn: SpawnLike;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly statePath: (...segments: string[]) => string;

  constructor(private readonly deps: GnuCobolBuilderDeps) {
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.env = deps.env ?? process.env;
    this.environment = buildEnvironmentSegment({ platform: this.platform, arch: this.arch, container: this.env.MCP_CONTAINER === 'true' });
    this.spawnFn = deps.spawnFn ?? (spawnCobc as unknown as SpawnLike);
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = deps.now ?? (() => new Date());
    this.statePath = deps.statePath ?? privateStatePath;
  }

  /** Environment for spawning cobc and for launching what it built. */
  buildEnvironment(): Record<string, string> {
    return { ...cobcEnvironment(this.deps.cobc, this.env, this.platform), COBC_GEN_DUMP_COMMENTS: '1' };
  }

  /**
   * Where `program`'s artifacts live: `<artifactRoot>/<environment>/<name>` for an
   * executable, `<PROGRAM-ID>-module` for a module and `<name>-manifest` for a
   * translate-only regeneration. One root per environment and mode, each with its own
   * `latest.json` and prune pool: a module build, a prebuilt launch or an attach never
   * repoints or prunes the directory a source launch of the same file is paused on (a
   * module named SUB and a source launch of sub.cob would otherwise share a directory on
   * a case-insensitive filesystem), and the host and the container sharing a bind mount
   * never repoint, prune or reuse each other's builds (issue #1035).
   */
  programArtifactRoot(request: CobolBuildRequest, name = this.outputName(request)): string {
    const root = request.artifactRoot ?? path.join(path.dirname(request.program), ARTIFACT_ROOT_DIRNAME);
    const suffix = request.mode === 'manifest-only' ? '-manifest' : request.mode === 'module' ? '-module' : '';
    return path.join(root, this.environment, `${name}${suffix}`);
  }

  /** The output basename: `outputName`, else the PROGRAM-ID for a module (see scanProgramId), else the source file's stem. */
  outputName(request: CobolBuildRequest): string {
    return this.namesFor(request).name;
  }

  /**
   * The name this build's directory and files carry. `outputName` and the PROGRAM-ID a
   * module's pre-scan reads are used only when `isSafeContentName` passes them: a bad
   * `outputName` is the caller's mistake and throws, a PROGRAM-ID that cannot be a file
   * name is set aside (`refused`) and the source file's stem names the output, as in the
   * other modes. A file called `..cob` or `-x.cob` leaves no usable stem: `program`.
   */
  private namesFor(request: CobolBuildRequest): { name: string; scanned?: string; refused?: string } {
    if (request.outputName !== undefined) {
      if (!isSafeContentName(request.outputName)) {
        throw new Error(`outputName ${JSON.stringify(request.outputName)} cannot be a file name: use letters, digits and _ $ @ . -, at most 64 characters`);
      }
      return { name: request.outputName };
    }
    const scanned = request.mode === 'module' ? scanProgramId(request.program, request.format, request.cobcFlags) : undefined;
    if (scanned !== undefined && isSafeContentName(scanned)) {
      return { name: scanned, scanned };
    }
    // The stem already is a file name here. One that starts with `-` would read as an option
    // where the name is an argument (`cobcrun <name>`), so it is not used either.
    const stem = stemForDerivedName(request.program);
    return { name: stem.startsWith('-') ? 'program' : stem, refused: scanned };
  }

  /**
   * The build a previous launch left under `programRoot`, if what it recorded can be
   * believed: the pointer and the index are files in the cache, and the cache next to a
   * source may have been written by whoever wrote the source tree. As little as possible
   * is taken from them, and only names, never paths: the build directory is this program
   * root joined with the recorded directory's name, which has to be a build directory's;
   * the binary is that directory joined with the recorded file's name; the symbol files
   * follow from the request's sources, not from the index. Each has to be a plain file or
   * directory, none a link. So no spelling of a recorded path (another directory, `..`,
   * letter case, a link on the way) leads anywhere else. Anything that does not hold is
   * not reused (the launch rebuilds), with the reason logged. `copybooks` are only hashed.
   */
  private previousBuild(programRoot: string, request: CobolBuildRequest, sources: readonly string[]): { artifactDir: string; index: ManifestIndex } | undefined {
    const pointer = readJson<{ artifactDir?: unknown }>(path.join(programRoot, LATEST_POINTER_NAME));
    if (typeof pointer?.artifactDir !== 'string') {
      return undefined;
    }
    const recorded = pointer.artifactDir;
    const refuse = (why: string): undefined => {
      this.deps.logger?.info?.(`[GnuCobolBuilder] Not reusing ${recorded}: ${why}`);
      return undefined;
    };
    // A cache is written and read on one platform (the environment is part of its path).
    const nameOf = (recordedPath: string): string => path.basename(recordedPath);
    if (!isBuildDirName(nameOf(recorded))) {
      return refuse(`it does not name a build directory`);
    }
    const artifactDir = path.join(programRoot, nameOf(recorded));
    const notOurs = whyNotOwnDirectory(artifactDir);
    if (notOurs !== undefined) {
      return refuse(notOurs);
    }
    const index = readJson<Partial<ManifestIndex>>(path.join(artifactDir, MANIFEST_INDEX_NAME));
    if (!index || !isBuildKey(index.buildKey) || !path.basename(artifactDir).startsWith(index.buildKey) || typeof index.contentKey !== 'string'
      || index.mode !== request.mode) {
      return refuse('its index is missing, incomplete or of another build');
    }
    const fileInIt = (file: unknown): string | undefined => {
      if (typeof file !== 'string' || nameOf(file) === '' || nameOf(file) === '.' || nameOf(file) === '..') {
        return undefined;
      }
      const own = path.join(artifactDir, nameOf(file));
      return whyNotOwnFile(own) === undefined ? own : undefined;
    };
    const binary = request.mode === 'manifest-only' ? request.program : fileInIt(index.binary);
    if (binary === undefined) {
      return refuse('its binary is not a file in it');
    }
    // One symbol file per source that produced generated C, named as the build names them.
    // The index only says which of those the build wrote, so that one gone missing is noticed.
    const expected = sources.map((source) => path.join(artifactDir, `${path.basename(source, path.extname(source))}${MANIFEST_SUFFIX}`));
    const written = new Set(Array.isArray(index.manifests) ? index.manifests.filter((file): file is string => typeof file === 'string').map(nameOf) : []);
    const manifests = expected.filter((file) => written.has(path.basename(file)) || lstatOrUndefined(file) !== undefined);
    if (!manifests.every((file) => whyNotOwnFile(file) === undefined && isManifestFile(file))) {
      return refuse('a symbol file in it is missing or not a readable symbol file');
    }
    const copybooks = Array.isArray(index.copybooks) ? index.copybooks.filter((file): file is string => typeof file === 'string' && isReadableFile(file)) : [];
    return { artifactDir, index: { ...(index as ManifestIndex), binary, manifests, copybooks } };
  }

  private refusedNameDiagnostic(refused: string, name: string): string {
    return `The source declares PROGRAM-ID ${refused}, which cannot be a file name; the module stays ${name}${moduleExtension(this.platform)} and a dynamic CALL "${refused}" will not find it.`;
  }

  async build(request: CobolBuildRequest): Promise<CobolBuildResult> {
    const sources = this.resolveSources(request);
    const { name, scanned, refused } = this.namesFor(request);
    const programRoot = this.ensureProgramRoot(request, name);
    // Probing the cache never fails a build: anything that goes wrong while reading it,
    // hashing a copybook it lists included, means there is no previous build.
    let previous: { artifactDir: string; index: ManifestIndex } | undefined;
    let probeKey: string | undefined;

    const includePlain = request.mode === 'manifest-only' && request.attach;
    const provisionalArgs = cobcArguments(request, undefined, '<lst>', sources);
    // The environment (platform, arch, container) is part of the key as well as of the
    // path: a Windows .exe must never be "reused" by a Linux launch, and a host build
    // and a container build of one workspace must differ even at the same mount path.
    const keyFor = (files: string[]): string => computeBuildKey({
      cobcVersion: `${this.deps.cobc.versionLine ?? 'unknown'} [${this.environment}]`,
      argv: includePlain ? [...keyArgv(provisionalArgs), 'attach-plain-map-v1'] : keyArgv(provisionalArgs),
      files: files
        .filter((file, index, all) => all.indexOf(file) === index && isReadableFile(file))
        .map((file) => ({ path: file, contentHash: hashFileContents(file) }))
    });
    // Probe key: the sources plus whatever copybooks the previous build recorded.
    try {
      previous = this.previousBuild(programRoot, request, sources);
      probeKey = keyFor([...sources, ...(previous?.index.copybooks ?? [])]);
    } catch (error) {
      this.deps.logger?.info?.(`[GnuCobolBuilder] Not reusing a previous build: ${error instanceof Error ? error.message : String(error)}`);
      previous = undefined;
    }
    const previousIndex = previous?.index;
    const buildKey = probeKey ?? keyFor(sources);

    // Reuse the previous artifact when nothing it depended on changed — its
    // content key was computed after the build over the same file set.
    if (previous && previousIndex && previousIndex.contentKey === buildKey && !request.forceRebuild) {
      const reusedArgs = compilerRuns(request, previousIndex.binary, path.join(previous.artifactDir, `${name}.lst`), sources)[0].argv;
      this.deps.logger?.info?.(`[GnuCobolBuilder] Reusing artifacts ${previous.artifactDir} (build key ${previousIndex.buildKey}, unchanged inputs)`);
      const manifests = previousIndex.manifests.map((file) => readJson<CobolManifest>(file)).filter((m): m is CobolManifest => m !== undefined);
      return {
        success: true,
        binaryPath: request.mode === 'manifest-only' ? request.program : previousIndex.binary,
        artifactDir: previous.artifactDir,
        manifestPaths: previousIndex.manifests,
        manifests,
        buildKey: previousIndex.buildKey,
        compiled: false,
        // What the caller has to know about the name holds for a reused build too.
        diagnostics: refused !== undefined ? [this.refusedNameDiagnostic(refused, name)] : [],
        argv: reusedArgs
      };
    }

    const artifactDir = this.claimArtifactDir(programRoot, buildKey);
    const outputPath = this.outputPathFor(request, artifactDir, name);
    const listingPath = path.join(artifactDir, `${name}.lst`);
    const runs = compilerRuns(request, outputPath, listingPath, sources);
    const args = runs[0].argv;
    const diagnostics: string[] = [];
    const deadline = Date.now() + this.timeoutMs;
    for (const { argv } of runs) {
      this.deps.logger?.info?.(`[GnuCobolBuilder] ${this.deps.cobc.path} ${argv.join(' ')} (cwd ${artifactDir})`);
      const run = await this.runCobc(argv, artifactDir, Math.max(1, deadline - Date.now()));
      if (run.stderr.trim().length > 0) {
        diagnostics.push(sanitizeStderrTail(run.stderr, { maxLines: 20, maxChars: 2000 }));
      }
      if (!run.ok) {
        const detail = sanitizeStderrTail(run.stderr || run.stdout, { maxLines: 50, maxChars: 4000 });
        return {
          success: false,
          error: run.error ?? `cobc exited with code ${run.code}${detail ? `: ${detail}` : ''}`,
          artifactDir,
          manifestPaths: [],
          manifests: [],
          buildKey,
          compiled: true,
          diagnostics,
          argv
        };
      }
    }
    if (request.mode !== 'manifest-only' && outputPath && !fs.existsSync(outputPath)) {
      return {
        success: false,
        error: `cobc reported success but produced no output at ${outputPath}`,
        artifactDir,
        manifestPaths: [],
        manifests: [],
        buildKey,
        compiled: true,
        diagnostics,
        argv: args
      };
    }

    // Keep generated files separate. A failed optional translation must never
    // overwrite the symbol inputs or consume a fresh compile timeout.
    const plainDir = path.join(artifactDir, 'plain');
    const plainRuns = includePlain ? compilerRuns(request, undefined, path.join(plainDir, path.basename(listingPath)), sources) : [];
    let plainReady = false;
    let plainFailure: string | undefined;
    if (includePlain) {
      try {
        fs.mkdirSync(plainDir);
        for (const unit of plainRuns) {
          unit.argv = unit.argv.filter(arg => arg !== '-fdump=ALL');
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error('translation budget exhausted');
          const run = await this.runCobc(unit.argv, plainDir, remaining);
          if (!run.ok) throw new Error(run.error ?? 'cobc failed with code ' + run.code);
        }
        plainReady = true;
      } catch (error) {
        plainFailure ??= 'Plain-build line map unavailable: ' + String(error);
      }
    }

    const manifests: CobolManifest[] = [];
    const manifestPaths: string[] = [];
    const copybooks = new Set<string>();
    const generatedAt = this.now().toISOString();
    for (const source of sources) {
      const base = path.basename(source, path.extname(source));
      const cPath = path.join(artifactDir, `${base}.c`);
      if (!fs.existsSync(cPath)) {
        diagnostics.push(`No generated C for ${source} at ${cPath}; COBOL variables for that program will be unavailable.`);
        continue;
      }
      try {
        const unit = source === sources[0] ? runs[0] : runs[1] ?? runs[0];
        const manifest = parseGeneratedC({
          cPath,
          lstPath: fs.existsSync(unit.listing) ? unit.listing : undefined,
          generator: {
            cobcVersion: this.deps.cobc.versionLine ?? 'unknown',
            cobcPath: this.deps.cobc.path,
            argv: unit.argv,
            dialect: request.dialect,
            format: request.format ?? 'auto',
            buildKey,
            generatedAt,
            platform: this.platform,
            arch: this.arch,
            dumpComments: true
          }
        });
        if (plainReady) {
          try {
            const plainUnit = source === sources[0] ? plainRuns[0] : plainRuns[1] ?? plainRuns[0];
            const plain = parseGeneratedC({
              cPath: path.join(plainDir, path.basename(cPath)),
              generator: { ...manifest.generator, argv: plainUnit.argv, dumpComments: false }
            });
            addPlainMaps(manifest, plain);
          } catch (error) {
            plainFailure ??= 'Plain-build line map unavailable: ' + String(error);
          }
        }
        const manifestPath = path.join(artifactDir, `${base}${MANIFEST_SUFFIX}`);
        writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2));
        manifests.push(manifest);
        manifestPaths.push(manifestPath);
        for (const src of manifest.sources) {
          if (src.kind === 'copybook') {
            copybooks.add(src.path);
          }
        }
        for (const diagnostic of manifest.diagnostics) {
          diagnostics.push(`${diagnostic.level}: ${diagnostic.message}`);
        }
      } catch (error) {
        diagnostics.push(`Manifest parse failed for ${cPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let binaryPath = outputPath;
    if (request.mode === 'module' && outputPath) {
      // The compiler's own program id, as written, is the authority (libcob resolves a
      // CALL by that exact name); the pre-scan chose `-o` before cobc ran. A mismatch (a
      // header the scan could not read) is repaired by renaming — unless the caller
      // named the output, which is then their choice, flagged.
      const declared = manifests[0]?.programs[0];
      const declaredName = declared?.programIdAsWritten ?? declared?.programId;
      if (request.outputName) {
        if (declaredName !== undefined && declaredName !== request.outputName) {
          diagnostics.push(`Module written as ${request.outputName} (outputName) although the source declares PROGRAM-ID ${declaredName}; a dynamic CALL "${declaredName}" will not find it under that name.`);
        }
      } else if (declaredName !== undefined && declaredName !== name) {
        // A quoted PROGRAM-ID literal can carry characters no file name can (cobc accepts
        // `"a*b"`): then the file keeps its name and the caller is told.
        if (!isSafeContentName(declaredName)) {
          diagnostics.push(`The source declares PROGRAM-ID ${declaredName}, which cannot be a file name; the module stays ${name}${moduleExtension(this.platform)} and a dynamic CALL "${declaredName}" will not find it.`);
        } else {
          const renamed = path.join(artifactDir, `${declaredName}${moduleExtension(this.platform)}`);
          try {
            fs.renameSync(outputPath, renamed);
            diagnostics.push(`Module renamed to ${path.basename(renamed)}: the source declares PROGRAM-ID ${declaredName}, which is the name a dynamic CALL resolves to.`);
            binaryPath = renamed;
          } catch (error) {
            diagnostics.push(`Module could not be renamed to ${path.basename(renamed)} (${error instanceof Error ? error.message : String(error)}); it stays ${name}${moduleExtension(this.platform)}.`);
          }
        }
      } else if (scanned === undefined && declaredName === undefined) {
        diagnostics.push(refused !== undefined
          ? this.refusedNameDiagnostic(refused, name)
          : `No PROGRAM-ID found in ${request.program}; the module is named ${name} after the file, and a dynamic CALL must use that exact name.`);
      }
    }

    for (const source of sources) {
      const preprocessed = path.join(artifactDir, `${path.basename(source, path.extname(source))}.i`);
      for (const copybook of copybooksFromPreprocessed(preprocessed)) {
        if (!sources.includes(copybook)) {
          copybooks.add(copybook);
        }
      }
    }

    // Retry a failed optional translation on the next attach.
    if (plainFailure) diagnostics.push(plainFailure);
    const index: ManifestIndex = {
      buildKey,
      contentKey: plainFailure ? undefined : keyFor([...sources, ...copybooks]),
      outputName: name,
      mode: request.mode,
      binary: request.mode === 'manifest-only' ? request.program : binaryPath,
      manifests: manifestPaths,
      copybooks: [...copybooks],
      cobcVersion: this.deps.cobc.versionLine,
      generatedAt
    };
    writeFileAtomic(path.join(artifactDir, MANIFEST_INDEX_NAME), JSON.stringify(index, null, 2));
    writeFileAtomic(
      path.join(artifactDir, BUILD_INFO_NAME),
      JSON.stringify({ buildKey, argv: args, cobc: this.deps.cobc.path, cobcVersion: this.deps.cobc.versionLine, sources, generatedAt }, null, 2)
    );
    const pointer = path.join(programRoot, LATEST_POINTER_NAME);
    try {
      writeFileAtomic(pointer, JSON.stringify({ key: buildKey, artifactDir, binaryPath: index.binary, updatedAt: generatedAt }, null, 2));
    } catch (error) {
      // The build is good; only its reuse is lost (a pointer another user owns, say).
      this.deps.logger?.warn?.(
        `[GnuCobolBuilder] Cannot write ${pointer} (${error instanceof Error ? error.message : String(error)}); the next launch rebuilds instead of reusing ${artifactDir}`
      );
    }
    this.pruneOldArtifacts(programRoot, path.basename(artifactDir));

    return {
      success: true,
      binaryPath: index.binary,
      artifactDir,
      manifestPaths,
      manifests,
      buildKey,
      compiled: true,
      diagnostics,
      argv: args
    };
  }

  /**
   * The program's artifact root, created: the cache next to the source when every
   * directory from `.debug-mcp` down is this account's own. The source may sit where
   * every account can write (a scratch file in /tmp), and there whoever creates
   * `.debug-mcp` first owns it; binaries are run and symbol files read back from here.
   * So a directory on the way that is a link, that another account owns or that everyone
   * can write into is not used, and neither is one that cannot be created (a prebuilt
   * binary in a read-only directory): the artifacts then go to this account's private
   * state directory, keyed by the program path, with a warning that says why.
   */
  private ensureProgramRoot(request: CobolBuildRequest, name: string): string {
    const primary = this.programArtifactRoot(request, name);
    const below = [this.environment, path.basename(primary)];
    let chain: OwnDirectoryChain;
    if (request.artifactRoot === undefined) {
      chain = ensureOwnDirectoryChain(path.dirname(request.program), [...ARTIFACT_ROOT_DIRNAME.split(path.sep), ...below]);
    } else {
      // The caller chose this root: it is created as asked (closed to other accounts, like
      // every directory made here), and judged like the rest.
      let reason: string | undefined;
      try {
        fs.mkdirSync(request.artifactRoot, { recursive: true, mode: 0o700 });
        reason = whyNotOwnDirectory(request.artifactRoot);
      } catch (error) {
        reason = `it cannot be created (${error instanceof Error ? error.message : String(error)})`;
      }
      chain = reason === undefined ? ensureOwnDirectoryChain(request.artifactRoot, below) : { refused: `${request.artifactRoot} is not used: ${reason}` };
    }
    if ('dir' in chain) {
      return chain.dir;
    }
    const digest = createHash('sha256').update(path.resolve(request.program)).digest('hex').slice(0, 12);
    const fallback = this.statePath('cobol', digest, path.basename(primary));
    this.deps.logger?.warn?.(`[GnuCobolBuilder] ${chain.refused}; artifacts go to ${fallback}`);
    return fallback;
  }

  /**
   * A directory of its own for this build: `<key>`, else `<key>-2`, `-3`, … Never build
   * in place — a paused session may still hold the previous executable, and two sessions
   * may build the same source at once (`mkdir` without `recursive` is the claim).
   */
  private claimArtifactDir(programRoot: string, buildKey: string): string {
    for (let n = 1; n < 1000; n++) {
      const candidate = path.join(programRoot, n === 1 ? buildKey : `${buildKey}-${n}`);
      try {
        // Closed to other accounts whatever the umask: what is built here is run.
        fs.mkdirSync(candidate, { mode: 0o700 });
        return candidate;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
    }
    throw new Error(`cannot claim an artifact directory under ${programRoot}`);
  }

  private resolveSources(request: CobolBuildRequest): string[] {
    const list = request.mode === 'manifest-only' ? [...(request.sources ?? [])] : [request.program, ...(request.sources ?? [])];
    if (list.length === 0) {
      throw new Error('manifest-only builds need at least one COBOL source in `sources`.');
    }
    return list.map((p) => path.resolve(p)).filter((p, i, all) => all.indexOf(p) === i);
  }

  private outputPathFor(request: CobolBuildRequest, artifactDir: string, name: string): string | undefined {
    if (request.mode === 'manifest-only') {
      return undefined;
    }
    const ext = request.mode === 'module' ? moduleExtension(this.platform) : executableExtension(this.platform);
    return path.join(artifactDir, `${name}${ext}`);
  }

  /**
   * Keep the newest few build directories of this program root. Only directories named
   * like a build (see isBuildDirName) are counted or removed: anything else under the
   * root is not ours to delete.
   */
  private pruneOldArtifacts(programRoot: string, currentKey: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(programRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const dirs = entries
      .filter((e) => e.isDirectory() && isBuildDirName(e.name) && e.name !== currentKey)
      .map((e) => {
        const full = path.join(programRoot, e.name);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch { /* ignore */ }
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const dir of dirs.slice(KEEP_ARTIFACT_DIRS - 1)) {
      try {
        fs.rmSync(dir.full, { recursive: true, force: true });
      } catch {
        // A running debuggee may hold the executable (Windows); leave it for next time.
      }
    }
  }

  private runCobc(args: string[], cwd: string, timeoutMs: number): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; error?: string }> {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result: { ok: boolean; code: number | null; error?: string }): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ...result, stdout, stderr });
        }
      };
      let child: ReturnType<SpawnLike>;
      try {
        child = this.spawnFn(this.deps.cobc.path, args, { cwd, env: this.buildEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        resolve({ ok: false, code: null, stdout, stderr, error: `Failed to start cobc: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish({ ok: false, code: null, error: `cobc timed out after ${this.timeoutMs} ms` });
      }, timeoutMs);
      child.stdout?.on('data', (data: Buffer | string) => { stdout += data.toString(); });
      child.stderr?.on('data', (data: Buffer | string) => { stderr += data.toString(); });
      child.on('error', (err: unknown) => finish({ ok: false, code: null, error: `Failed to start cobc: ${err instanceof Error ? err.message : String(err)}` }));
      child.on('close', (code: unknown) => {
        const exitCode = typeof code === 'number' ? code : null;
        finish({ ok: exitCode === 0, code: exitCode });
      });
    });
  }
}
