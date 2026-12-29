/**
 * Single-file C/C++ compilation utilities (issue #325).
 *
 * Supports the convenience launch path where `program` is a lone .c/.cpp
 * source: pick a compiler by dialect, compile with `-g -O0` into a
 * deterministic `.debug-mcp/` sibling directory, and rebuild only when the
 * source is newer than the binary. Multi-file projects are out of scope —
 * users prebuild those and pass the executable.
 */
import { spawn } from 'child_process';
import { resolveCommand } from '@debugmcp/shared';
import { promises as fs } from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { ensureOwnDirectoryChain, privateStatePath, runVersionProbe, sanitizeStderrTail, stemForDerivedName, whyNotOwnDirectory, whyNotOwnFile, type OwnershipOptions } from '@debugmcp/shared';

export type SourceDialect = 'c' | 'cpp';

export const CPP_SOURCE_EXTENSIONS = ['.c', '.cpp', '.cc', '.cxx'] as const;

/** C++ before C: a C++ compiler handles both dialects, the reverse fails to link. */
export const CPP_COMPILER_CANDIDATES = ['g++', 'clang++', 'c++'] as const;
export const C_COMPILER_CANDIDATES = ['gcc', 'clang', 'cc'] as const;

export interface CompileLogger {
  info?(message: string, ...meta: unknown[]): void;
  warn?(message: string, ...meta: unknown[]): void;
  error?(message: string, ...meta: unknown[]): void;
  debug?(message: string, ...meta: unknown[]): void;
}

export interface CompileResult {
  success: boolean;
  binaryPath?: string;
  error?: string;
  /** The compiler that produced `binaryPath`, its version banner and its arguments — recorded beside the output (issue #1035). */
  compiler?: string;
  compilerVersion?: string;
  args?: string[];
}

export interface PreparedSourceBinaryResult extends CompileResult {
  compiled?: boolean;
}

interface ArtifactFileSystem {
  mkdir(directoryPath: string, options?: { recursive?: boolean }): Promise<unknown>;
  readdir(directoryPath: string): Promise<string[]>;
  rename(oldPath: string, newPath: string): Promise<unknown>;
  stat(filePath: string): Promise<{ mtimeMs: number }>;
  /** Optional in a test double; the real one says whether a file is this account's own plain file that nobody else can change. */
  isOwnFile?(filePath: string): boolean;
  unlink(filePath: string): Promise<unknown>;
}

const artifactFileSystem: ArtifactFileSystem = {
  mkdir: (directoryPath, options) => fs.mkdir(directoryPath, options),
  readdir: (directoryPath) => fs.readdir(directoryPath),
  rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
  stat: (filePath) => fs.stat(filePath),
  isOwnFile: (filePath) => whyNotOwnFile(filePath) === undefined,
  unlink: (filePath) => fs.unlink(filePath)
};

let managedArtifactSequence = 0;
const MANAGED_OUTPUT_CLEANUP_GRACE_MS = 60_000;

export function isCppSourceFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return (CPP_SOURCE_EXTENSIONS as readonly string[]).includes(ext);
}

export function dialectForSource(filePath: string): SourceDialect {
  return path.extname(filePath).toLowerCase() === '.c' ? 'c' : 'cpp';
}

/**
 * Whether `<command> --version` runs and exits 0 (the shared probe, issue #969:
 * bounded, read on close), with the banner's first line when it does — kept
 * from the discovery probe so the build record (issue #1035) costs no second
 * spawn.
 */
async function probeCompiler(command: string): Promise<{ ok: boolean; version: string | null }> {
  const result = await runVersionProbe(command, ['--version']);
  const firstLine = (result.stdout + result.stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return { ok: result.code === 0, version: result.code === 0 && firstLine ? firstLine : null };
}

/** Find the first working compiler for the given dialect, with its version banner, or null. */
export async function findCompilerWithVersion(dialect: SourceDialect): Promise<CompilerInfo | null> {
  const candidates = dialect === 'c' ? C_COMPILER_CANDIDATES : CPP_COMPILER_CANDIDATES;
  for (const candidate of candidates) {
    const probe = await probeCompiler(candidate);
    if (probe.ok) {
      return { command: candidate, version: probe.version };
    }
  }
  return null;
}

/** Find the first working compiler for the given dialect, or null. */
export async function findCompiler(dialect: SourceDialect): Promise<string | null> {
  return (await findCompilerWithVersion(dialect))?.command ?? null;
}

/** Find any C/C++ compiler, preferring C++ ones (they handle both dialects). */
export async function findAnyCompiler(): Promise<string | null> {
  return (await findCompiler('cpp')) ?? (await findCompiler('c'));
}

export interface CompilerInfo {
  command: string;
  version: string | null;
}

/**
 * The available compiler and its version banner (the first line of
 * `--version` output, e.g. "g++ (MinGW-w64 ...) 13.2.0"). Pass an already
 * discovered `command` (e.g. validate()'s details.compiler) to skip the
 * candidate scan. Doctor-only probe (issue #423) — validate() keeps its
 * cheaper presence-only findAnyCompiler.
 */
export async function getCompilerInfo(command?: string): Promise<CompilerInfo | null> {
  const resolved = command ?? (await findAnyCompiler());
  if (!resolved) {
    return null;
  }
  return { command: resolved, version: await captureVersionLine(resolved) };
}

async function captureVersionLine(command: string): Promise<string | null> {
  return (await probeCompiler(command)).version;
}

/**
 * Deterministic output location for a compiled single-file program:
 * `<sourceDir>/.debug-mcp/<basename>[.exe]`. Git-ignorable and stable, so
 * staleness checks work across sessions.
 */
export function getDefaultOutputPath(sourcePath: string, platform: NodeJS.Platform = process.platform): string {
  const dir = path.dirname(sourcePath);
  const base = stemForDerivedName(sourcePath);
  const ext = platform === 'win32' ? '.exe' : '';
  return path.join(dir, '.debug-mcp', `${base}${ext}`);
}

export interface ChooseOutputOptions {
  logger?: CompileLogger;
  /** Test seams: whose directories count as this account's, and where the state directory is. */
  ownership?: OwnershipOptions;
  statePath?: (...segments: string[]) => string;
}

/**
 * Where a single-source build goes, with its directory created.
 *
 * `getDefaultOutputPath` when `.debug-mcp` next to the source is this account's own
 * directory. A compiled program is reused and run from there, and the source may sit in
 * a directory every account can write to (a scratch file in /tmp), where whoever creates
 * `.debug-mcp` first owns it. So a `.debug-mcp` that is a link, that another account
 * owns or that everyone can write into is not used, and neither is one that cannot be
 * created (a read-only source directory): the build then goes to this account's state
 * directory, one folder per source directory.
 */
export function chooseOutputPath(sourcePath: string, platform: NodeJS.Platform = process.platform, options: ChooseOutputOptions = {}): string {
  const sourceDir = path.dirname(sourcePath);
  const beside = getDefaultOutputPath(sourcePath, platform);
  const chain = ensureOwnDirectoryChain(sourceDir, ['.debug-mcp'], options.ownership);
  if ('dir' in chain) {
    return beside;
  }
  const digest = createHash('sha256').update(path.resolve(sourceDir)).digest('hex').slice(0, 12);
  const fallback = path.join((options.statePath ?? privateStatePath)('cpp', digest), path.basename(beside));
  options.logger?.warn?.(`[compile-utils] ${chain.refused}; building ${sourcePath} into ${path.dirname(fallback)} instead`);
  return fallback;
}

/**
 * A unique, debugger-managed sibling of the deterministic output. Successful
 * Windows rebuilds stay here when the running canonical executable is locked.
 */
export function getManagedOutputPath(outputPath: string, token?: string): string {
  const parsed = path.parse(outputPath);
  const uniqueToken = token ?? `${Date.now()}-${process.pid}-${++managedArtifactSequence}`;
  return path.join(parsed.dir, `${parsed.name}.debug-mcp-${uniqueToken}${parsed.ext}`);
}

function isManagedOutputName(fileName: string, outputPath: string): boolean {
  const parsed = path.parse(outputPath);
  const prefix = `${parsed.name}.debug-mcp-`;
  if (!fileName.startsWith(prefix) || !fileName.endsWith(parsed.ext)) {
    return false;
  }
  const token = fileName.slice(prefix.length, fileName.length - parsed.ext.length);
  // The token is `<time>-<pid>-<n>`, never dotted. An extension-free output
  // (POSIX) would otherwise accept a compiler's half-written `.tmp` staging
  // file or a Windows host's `.exe` copy over a bind mount as its newest
  // build (issue #1041).
  return token.length > 0 && !token.includes('.');
}

async function findNewestCompiledOutput(
  outputPath: string,
  fileSystem: ArtifactFileSystem
): Promise<string | undefined> {
  const directory = path.dirname(outputPath);
  let names: string[];
  try {
    names = await fileSystem.readdir(directory);
  } catch {
    return undefined;
  }

  const candidates = names
    .filter((name) => name === path.basename(outputPath) || isManagedOutputName(name, outputPath))
    .map((name) => path.join(directory, name));
  const existing: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const filePath of candidates) {
    try {
      // Only this account's own plain file is a build of ours: a link, a directory, or a
      // file someone else owns or could change in place is not run.
      if (fileSystem.isOwnFile && !fileSystem.isOwnFile(filePath)) {
        continue;
      }
      existing.push({ filePath, mtimeMs: (await fileSystem.stat(filePath)).mtimeMs });
    } catch {
      // The candidate disappeared between readdir and stat.
    }
  }
  existing.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return existing[0]?.filePath;
}

async function removeOlderManagedOutputs(
  outputPath: string,
  keepPath: string,
  fileSystem: ArtifactFileSystem,
  logger?: CompileLogger
): Promise<void> {
  let names: string[];
  try {
    names = await fileSystem.readdir(path.dirname(outputPath));
  } catch {
    return;
  }

  for (const name of names) {
    if (!isManagedOutputName(name, outputPath)) {
      continue;
    }
    const candidate = path.join(path.dirname(outputPath), name);
    if (candidate === keepPath) {
      continue;
    }
    try {
      const ageMs = Date.now() - (await fileSystem.stat(candidate)).mtimeMs;
      if (ageMs < MANAGED_OUTPUT_CLEANUP_GRACE_MS) {
        logger?.debug?.(
          `[compile-utils] Keeping recent managed artifact ${candidate} during the concurrent-build grace window`
        );
        continue;
      }
      await fileSystem.unlink(candidate);
    } catch (error) {
      logger?.debug?.(
        `[compile-utils] Could not remove older managed artifact ${candidate}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}

async function promoteStagedOutput(
  stagedPath: string,
  managedPath: string,
  outputPath: string,
  platform: NodeJS.Platform,
  fileSystem: ArtifactFileSystem,
  logger?: CompileLogger
): Promise<{ binaryPath?: string; error?: string }> {
  // Rename straight over the canonical path: on POSIX that is an atomic
  // replace, and on Windows fs.rename maps to MoveFileEx(REPLACE_EXISTING),
  // which replaces an unlocked target and fails on one a running debuggee
  // still holds. Never unlink the canonical executable first — a rename
  // failure after that would destroy the last good build, the exact loss
  // this staging scheme exists to prevent.
  try {
    await fileSystem.rename(stagedPath, outputPath);
    return { binaryPath: outputPath };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const reason = error instanceof Error ? error.message : String(error);
    const lockHint = platform === 'win32' ? ' (still locked by a running debuggee?)' : '';
    logger?.warn?.(
      `[compile-utils] Could not replace ${outputPath}${lockHint}; retaining managed rebuild ${managedPath}: ${
        code ? `${code}: ` : ''
      }${reason}`
    );
    try {
      await fileSystem.rename(stagedPath, managedPath);
      return { binaryPath: managedPath };
    } catch (managedError) {
      return {
        error: `Could not finalize compiled artifact ${managedPath}: ${
          managedError instanceof Error ? managedError.message : String(managedError)
        }`
      };
    }
  }
}

/**
 * What a `.debug-mcp` build was produced with, written beside the output
 * (issue #1035). The host and a Docker container share the folder over a
 * bind mount; a host-built binary launched in-container has the host's
 * paths in its DWARF and binds no breakpoint, and file times alone could
 * not tell the two apart.
 */
export interface BuildRecord {
  version: 1;
  compiler?: string;
  compilerVersion?: string;
  args?: string[];
  platform: string;
  arch: string;
  /** Built inside the container (MCP_CONTAINER=true). */
  container: boolean;
  /** The source path as compiled. */
  sourcePath: string;
}

export const BUILD_RECORD_SUFFIX = '.build.json';

/** `<output>.build.json`, beside the deterministic output. */
export function buildRecordPath(outputPath: string): string {
  return `${outputPath}${BUILD_RECORD_SUFFIX}`;
}

export async function readBuildRecord(outputPath: string): Promise<BuildRecord | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(buildRecordPath(outputPath), 'utf8')) as Partial<BuildRecord> | null;
    return parsed && parsed.version === 1 && typeof parsed.sourcePath === 'string' ? (parsed as BuildRecord) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the recorded build was produced in this environment (issue #1035):
 * the same platform, architecture and container side, from the same source
 * path, and — when the record names a compiler — by the compiler this
 * environment offers now (probed only then, so a reuse costs no spawn when
 * the record has nothing to compare). A missing record is a build from before
 * records existed, or by another tool: rebuilt once. The reason is logged.
 */
async function buildRecordMatches(
  outputPath: string,
  expected: Pick<BuildRecord, 'platform' | 'arch' | 'container' | 'sourcePath'>,
  describeCompiler: () => Promise<CompilerInfo | null>,
  logger?: CompileLogger
): Promise<boolean> {
  const record = await readBuildRecord(outputPath);
  const mismatch = (what: string): false => {
    logger?.info?.(`[compile-utils] Rebuilding ${outputPath}: ${what}`);
    return false;
  };
  if (!record) {
    return mismatch('no build record beside it (built before records existed, or by another tool)');
  }
  for (const key of ['platform', 'arch', 'container', 'sourcePath'] as const) {
    if (record[key] !== expected[key]) {
      return mismatch(`its build record names ${key} ${JSON.stringify(record[key])}, this environment is ${JSON.stringify(expected[key])}`);
    }
  }
  if (record.compiler !== undefined) {
    const current = await describeCompiler();
    const sameCompiler =
      current !== null &&
      current.command === record.compiler &&
      (record.compilerVersion === undefined || current.version === record.compilerVersion);
    if (!sameCompiler) {
      return mismatch(
        `its build record names compiler ${record.compiler} ${record.compilerVersion ?? ''}, ` +
        `this environment offers ${current ? `${current.command} ${current.version ?? ''}` : 'none'}`
      );
    }
  }
  return true;
}

async function writeBuildRecord(outputPath: string, record: BuildRecord, logger?: CompileLogger): Promise<void> {
  const target = buildRecordPath(outputPath);
  // A short name of its own: the record's name plus a suffix can be too long for the file system.
  const temporary = path.join(path.dirname(target), `.${process.pid}-${++managedArtifactSequence}.record.tmp`);
  try {
    // Renamed into place, so a link at the record's name is replaced and not written through.
    await fs.writeFile(temporary, JSON.stringify(record, null, 2), { flag: 'wx' });
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    // A record that cannot be written costs one rebuild next time, nothing more.
    logger?.warn?.(
      `[compile-utils] Could not write the build record for ${outputPath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export interface PrepareSourceBinaryOptions {
  sourcePath: string;
  outputPath: string;
  /**
   * Optional lazy output-path chooser (e.g. `chooseOutputPath`). Called only
   * once a compile is actually needed and a compiler is known to exist, so a
   * refused no-compiler launch never creates a missing `.debug-mcp/` directory
   * while an existing cache is still checked and reused without a compiler.
   */
  resolveOutputPath?: () => string;
  forceRebuild?: boolean;
  platform?: NodeJS.Platform;
  /** The build environment recorded beside the output (issue #1035); this process's by default. */
  arch?: string;
  container?: boolean;
  logger?: CompileLogger;
  /** Internal test seam. */
  compile?: (options: CompileOptions) => Promise<CompileResult>;
  /** Internal test seam: the compiler this environment offers now, for the record comparison. */
  describeCompiler?: () => Promise<CompilerInfo | null>;
  /** Internal test seam. */
  fileSystem?: ArtifactFileSystem;
}

function missingCompilerError(dialect: SourceDialect): string {
  const label = dialect === 'c' ? 'C' : 'C++';
  return `No ${label} compiler found (tried: ${(dialect === 'c' ? C_COMPILER_CANDIDATES : CPP_COMPILER_CANDIDATES).join(', ')}). Install one (e.g. MSYS2/MinGW-w64 on Windows, build-essential on Debian/Ubuntu, Xcode CLT on macOS) or pass a prebuilt binary as "program".`;
}

/**
 * Select or safely rebuild a single-source executable. Compilation always
 * targets a unique managed path, so a compiler failure cannot truncate the
 * previous artifact. On Windows, a locked canonical executable leaves the
 * successful managed build in place and that newest artifact is reused by
 * later launches.
 *
 * Cache reuse is checked first without creating directories or probing for a
 * compiler. When a compile is needed, compiler availability is checked before
 * creating any missing output directory so a refused no-compiler launch leaves
 * no empty `.debug-mcp/` behind (issue #1524); the directory is never removed
 * on later failures so concurrent builds in the same folder cannot race.
 */
export async function prepareSourceBinary(
  options: PrepareSourceBinaryOptions
): Promise<PreparedSourceBinaryResult> {
  const {
    sourcePath,
    outputPath,
    resolveOutputPath,
    forceRebuild = false,
    platform = process.platform,
    arch = process.arch,
    container = process.env.MCP_CONTAINER === 'true',
    logger,
    compile = compileSourceFile,
    describeCompiler = () => findCompilerWithVersion(dialectForSource(sourcePath)),
    fileSystem = artifactFileSystem
  } = options;
  const environment = { platform, arch, container, sourcePath };

  let probedCompiler: CompilerInfo | null | undefined;
  const probeCompilerOnce = async (): Promise<CompilerInfo | null> => {
    if (probedCompiler === undefined) {
      probedCompiler = await describeCompiler();
    }
    return probedCompiler;
  };

  // When a lazy path chooser is supplied, only read a pre-existing cache beside
  // the source if that directory is already this account's own (never follow a
  // link or read another account's cache before chooseOutputPath rejects it).
  const canReadExistingCache = !resolveOutputPath || whyNotOwnDirectory(path.dirname(outputPath)) === undefined;
  const currentOutput = canReadExistingCache
    ? await findNewestCompiledOutput(outputPath, fileSystem)
    : undefined;
  if (
    !forceRebuild &&
    currentOutput &&
    !(await needsRecompile(sourcePath, currentOutput)) &&
    (await buildRecordMatches(outputPath, environment, probeCompilerOnce, logger))
  ) {
    await removeOlderManagedOutputs(outputPath, currentOutput, fileSystem, logger);
    return { success: true, binaryPath: currentOutput, compiled: false };
  }

  // Decide compiler availability before creating a missing output directory so
  // a refused no-compiler launch leaves no empty `.debug-mcp/` behind (#1524).
  let resolvedCompiler: CompilerInfo | undefined;
  if (compile === compileSourceFile) {
    const found = await probeCompilerOnce();
    if (!found) {
      return {
        success: false,
        error: missingCompilerError(dialectForSource(sourcePath))
      };
    }
    resolvedCompiler = found;
  }

  const targetOutputPath = resolveOutputPath ? resolveOutputPath() : outputPath;
  const outputDir = path.dirname(targetOutputPath);
  try {
    await fileSystem.mkdir(outputDir, { recursive: true });
  } catch (error) {
    // Keep the { success, error } contract so the caller reports this as a
    // compile failure rather than escaping a raw errno from the transform.
    return {
      success: false,
      error: `Could not create output directory ${outputDir}: ${
        error instanceof Error ? error.message : String(error)
      }`
    };
  }

  // The compiler writes a suffix the selector cannot recognize. Only a
  // successful rename below publishes a reusable managed artifact, so a
  // server/compiler crash can leave at worst an ignored *.tmp file (#560).
  const managedPath = getManagedOutputPath(targetOutputPath);
  const stagedPath = `${managedPath}.tmp`;
  const result = await compile({ sourcePath, outputPath: stagedPath, compiler: resolvedCompiler, logger });
  if (!result.success) {
    try {
      await fileSystem.unlink(stagedPath);
    } catch {
      // A compiler may not have emitted a file; partial cleanup is best effort.
    }
    return { success: false, error: result.error };
  }

  const compiledPath = result.binaryPath ?? stagedPath;
  const promoted = await promoteStagedOutput(
    compiledPath,
    managedPath,
    targetOutputPath,
    platform,
    fileSystem,
    logger
  );
  if (!promoted.binaryPath) {
    try {
      await fileSystem.unlink(compiledPath);
    } catch {
      // Best effort: the unselectable temporary file is safe to leave behind.
    }
    return { success: false, error: promoted.error ?? 'Could not finalize compiled artifact' };
  }
  const launchPath = promoted.binaryPath;
  // Keyed on the deterministic output: a managed sibling (a locked Windows
  // exe) is the same environment's build.
  await writeBuildRecord(targetOutputPath, {
    version: 1,
    ...(result.compiler !== undefined ? { compiler: result.compiler } : {}),
    ...(result.compilerVersion !== undefined ? { compilerVersion: result.compilerVersion } : {}),
    ...(result.args !== undefined ? { args: result.args } : {}),
    ...environment
  }, logger);
  await removeOlderManagedOutputs(targetOutputPath, launchPath, fileSystem, logger);
  return { success: true, binaryPath: launchPath, compiled: true };
}

/**
 * Rebuild when the binary is missing or the source is newer. Only the single
 * source file is tracked — #include'd headers are not (documented limitation;
 * `forceRebuild: true` in the launch config is the escape hatch).
 */
export async function needsRecompile(sourcePath: string, binaryPath: string): Promise<boolean> {
  let binaryStat;
  try {
    binaryStat = await fs.stat(binaryPath);
  } catch {
    return true;
  }
  const sourceStat = await fs.stat(sourcePath);
  return sourceStat.mtimeMs > binaryStat.mtimeMs;
}

export interface CompileOptions {
  sourcePath: string;
  outputPath: string;
  /** Defaults to the dialect implied by the source extension. */
  dialect?: SourceDialect;
  /** Pre-probed compiler info so callers avoid probing twice. */
  compiler?: CompilerInfo;
  logger?: CompileLogger;
}

/**
 * Compile a single source file with `-gdwarf-4 -O0` (full debug info, no
 * optimization — the right shape for stepping). DWARF-4 explicitly, not `-g`:
 * MinGW gcc 11+ defaults to DWARF-5, whose line tables LLDB cannot read from
 * PE-COFF binaries — line breakpoints come back "Resolved locations: 0" while
 * symbols still work (verified live with MSYS2 g++ 15.2 + CodeLLDB 1.11.8).
 * DWARF-4 is fully supported by LLDB on every platform. Failure output is
 * capped and secret-redacted via the shared stderr sanitizer.
 */
export async function compileSourceFile(options: CompileOptions): Promise<CompileResult> {
  const { sourcePath, outputPath, logger } = options;
  const dialect = options.dialect ?? dialectForSource(sourcePath);

  const found = options.compiler ?? await findCompilerWithVersion(dialect);
  const compiler = found?.command;
  if (!compiler) {
    return {
      success: false,
      error: missingCompilerError(dialect)
    };
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  const args = ['-gdwarf-4', '-O0', '-o', outputPath, sourcePath];
  logger?.info?.(`[compile-utils] ${compiler} ${args.join(' ')}`);
  // For the build record (issue #1035): the banner the reuse check compares.
  const compilerVersion = found?.version ?? undefined;

  return new Promise((resolve) => {
    const child = spawn(resolveCommand(compiler), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    let stderr = '';
    child.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('error', (error) => {
      resolve({ success: false, error: `Failed to run ${compiler}: ${error.message}` });
    });

    child.on('exit', (code) => {
      if (code === 0) {
        resolve({ success: true, binaryPath: outputPath, compiler, compilerVersion, args: args.slice(0, 2) });
      } else {
        resolve({
          success: false,
          error: sanitizeStderrTail(stderr, { maxLines: 50, maxChars: 4000 })
        });
      }
    });
  });
}
