/**
 * Resolve the compiled JDI bridge class path.
 *
 * JdiDapServer.java compiles to java/out/JdiDapServer.class.
 * This module resolves that output directory for use by the adapter.
 */
import { existsSync, mkdirSync, statSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { findProgramOnPath, insidePackage, resolveCommand } from '@debugmcp/shared';
import { JDI_BRIDGE_RELEASE, formatJdiBridgeFailure, formatJdiBridgePendingCompile, type JdiBridgeFailure } from './jdi-bridge-failure.js';

export { JDI_BRIDGE_RELEASE, formatJdiBridgeFailure, formatJdiBridgePendingCompile, formatJdiBridgeStaleWarning, type JdiBridgeFailure, type JdiBridgeFailureKind } from './jdi-bridge-failure.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * The build record the compile step leaves beside JdiDapServer.class (issue #1054):
 * `{ sourceSha256, release }`. Staleness is decided by content when it exists —
 * npm writes a package's files in tarball order, so on a fresh install the shipped
 * `.java` lands a few milliseconds after the shipped `.class` and an mtime comparison
 * calls every fresh install stale (doctor warns, the first launch recompiles into the
 * install dir). The same name and shape are written by
 * `packages/adapter-java/scripts/compile-jdi-bridge.js`, which cannot import this
 * module at postinstall time.
 */
export const JDI_BRIDGE_RECORD = 'jdi-bridge-build.json';

interface JdiBridgeBuildRecord {
  sourceSha256: string;
  release: number;
}

/** Last compile failure observed in this process; cleared on successful compile or fresh class. */
let lastCompileFailure: JdiBridgeFailure | undefined;
export function resetLastJdiBridgeFailure(): void {
  lastCompileFailure = undefined;
}

/**
 * Resolve the JDI bridge class output directory (containing JdiDapServer.class).
 *
 * @returns Absolute path to the output directory, or null if not found
 */
export function resolveJdiBridgeClassDir(): string | null {
  // Inside the package this code runs from, never above it (four directories up from an
  // installed package is the project it was installed into; two up from the bundled CLI's dist
  // is a sibling package): the bridge is run, and those places may not be ours. Never the
  // working directory either.
  const candidatePaths = insidePackage(__dirname, [
    // When running from TypeScript source (ts-node, vitest)
    path.resolve(__dirname, '..', '..', 'java', 'out'),
    // When running from compiled dist/
    path.resolve(__dirname, '..', 'java', 'out'),
    // Bundled npx CLI: every module shares dist/ as __dirname, and the bridge
    // is copied to dist/packages/adapter-java/java by bundle-cli.js (#354)
    path.resolve(__dirname, 'packages', 'adapter-java', 'java', 'out'),
  ]);

  // Check environment variable override
  if (process.env.JDI_BRIDGE_DIR) {
    if (existsSync(path.join(process.env.JDI_BRIDGE_DIR, 'JdiDapServer.class'))) {
      return process.env.JDI_BRIDGE_DIR;
    }
  }

  for (const candidate of candidatePaths) {
    try {
      if (existsSync(path.join(candidate, 'JdiDapServer.class'))) {
        return candidate;
      }
    } catch {
      // Try next
    }
  }

  return null;
}

function candidateSourceDirs(): string[] {
  return insidePackage(__dirname, [
    path.resolve(__dirname, '..', '..', 'java'),
    path.resolve(__dirname, '..', 'java'),
    // Bundled npx CLI layout (see resolveJdiBridgeClassDir)
    path.resolve(__dirname, 'packages', 'adapter-java', 'java'),
  ]);
}

/**
 * Resolve the JDI bridge Java source directory.
 */
function resolveJdiBridgeSourceDir(): string | null {
  for (const candidate of candidateSourceDirs()) {
    try {
      if (existsSync(path.join(candidate, 'JdiDapServer.java'))) {
        return candidate;
      }
    } catch {
      // Try next
    }
  }

  return null;
}

/**
 * What the launch path learned about the bridge (issue #646, #1540).
 */
export interface JdiBridgeStatus {
  /** Class directory to put on the JVM classpath, or null when nothing usable exists. */
  dir: string | null;
  /** Resolved JdiDapServer.java, or null when no source ships with this install. */
  sourceFile: string | null;
  outDir?: string;
  /** True when `dir` holds a class not compiled from `sourceFile` (a recompile was needed and did not happen). */
  stale: boolean;
  /** True when this call ran javac successfully. */
  recompiled: boolean;
  failure?: JdiBridgeFailure;
  /** Formatted failure message from `formatJdiBridgeFailure`. */
  error?: string;
}

/**
 * Compare the shipped source against a compiled class directory without
 * compiling anything. `JDI_BRIDGE_DIR` is an explicit override and is never
 * reported stale — comparing it against an unrelated in-tree source would be
 * spurious.
 */
export function isJdiBridgeStale(): boolean {
  const classDir = resolveJdiBridgeClassDir();
  if (!classDir || isEnvOverride(classDir)) return false;
  const sourceDir = resolveJdiBridgeSourceDir();
  return sourceDir ? isClassStale(path.join(sourceDir, 'JdiDapServer.java'), classDir) : false;
}

/** Describe an uncompiled bridge without speculative probes (shared by doctor and validateEnvironment). */
export function describeUncompiledJdiBridge(): { outDir?: string; failure?: JdiBridgeFailure; message: string } {
  if (lastCompileFailure) {
    return { outDir: lastCompileFailure.outDir, failure: lastCompileFailure, message: formatJdiBridgeFailure(lastCompileFailure) };
  }
  const sourceDir = resolveJdiBridgeSourceDir();
  if (!sourceDir) {
    const searchedDirs = candidateSourceDirs();
    const outDir = searchedDirs[0] ? path.join(searchedDirs[0], 'out') : undefined;
    const failure: JdiBridgeFailure = { kind: 'source_missing', outDir, searchedDirs };
    return { outDir, failure, message: formatJdiBridgeFailure(failure) };
  }
  const sourceFile = path.join(sourceDir, 'JdiDapServer.java');
  const outDir = path.join(sourceDir, 'out');
  const javac = findJavac();
  if (!javac) {
    const failure: JdiBridgeFailure = { kind: 'no_javac', outDir, sourceFile };
    return { outDir, failure, message: formatJdiBridgeFailure(failure) };
  }
  return { outDir, message: formatJdiBridgePendingCompile({ outDir, sourceFile, javacPath: javac }) };
}

/**
 * Ensure the JDI bridge is compiled. Compiles on-demand if needed, and also
 * recompiles when the .java source no longer matches the cached .class — this
 * prevents stale bridge classes from silently dropping CLI args added in
 * newer versions (e.g. --owner-pid for the orphan-reap markers). Every
 * launch goes through here (issue #646): a fresh class costs one record read
 * and one hash of the 155 KB source (or two stats where no record exists).
 */
export function ensureJdiBridge(): JdiBridgeStatus {
  // Find source first so we can compare against any cached .class
  const sourceDir = resolveJdiBridgeSourceDir();
  const sourceFile = sourceDir ? path.join(sourceDir, 'JdiDapServer.java') : null;

  const existing = resolveJdiBridgeClassDir();
  const fresh = (dir: string): JdiBridgeStatus => {
    lastCompileFailure = undefined;
    return { dir, sourceFile, stale: false, recompiled: false };
  };

  // An explicit JDI_BRIDGE_DIR is the user's business: never rebuilt, never stale.
  if (existing && isEnvOverride(existing)) return fresh(existing);

  // Already compiled and not stale?
  if (existing && (!sourceFile || !isClassStale(sourceFile, existing))) return fresh(existing);

  if (!sourceDir || !sourceFile) {
    const searchedDirs = candidateSourceDirs();
    const outDir = searchedDirs[0] ? path.join(searchedDirs[0], 'out') : undefined;
    const failure: JdiBridgeFailure = { kind: 'source_missing', outDir, searchedDirs };
    lastCompileFailure = failure;
    return { dir: null, sourceFile: null, outDir, stale: false, recompiled: false, failure, error: formatJdiBridgeFailure(failure) };
  }

  const outDir = path.join(sourceDir, 'out');
  // Whatever we return short of a successful compile is the stale class (if any).
  const fallback = (failure: JdiBridgeFailure): JdiBridgeStatus => {
    lastCompileFailure = failure;
    return { dir: existing, sourceFile, outDir, stale: existing !== null, recompiled: false, failure, error: formatJdiBridgeFailure(failure) };
  };

  // Find javac
  const javac = findJavac();
  // No compiler, or compilation fails: a cached (possibly stale) class beats
  // nothing — e.g. a read-only global npm install dir where javac can't write.
  if (!javac) return fallback({ kind: 'no_javac', outDir, sourceFile });

  // Compile. Capture the compiler's output instead of inheriting the proxy
  // worker's stdio, so a failure can say why.
  let stage: 'mkdir' | 'javac' = 'mkdir';
  try {
    mkdirSync(outDir, { recursive: true });
    stage = 'javac';
    execFileSync(resolveCommand(javac), ['--release', String(JDI_BRIDGE_RELEASE), sourceFile, '-d', outDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: sourceDir,
      windowsHide: true
    });
  } catch (err) {
    return fallback(classifyCompileError(err, { stage, javacPath: javac, outDir, sourceFile }));
  }
  // Record what was compiled, or a record left by an older build would call this
  // fresh class stale on every launch. Best effort: a directory that refused the
  // write would have refused javac first; the one corner left — a record file
  // that is itself read-only while the class is not — keeps the old record and
  // recompiles on the next launch too, which is wrong permissions, not a verdict
  // this code can improve on.
  try {
    writeBuildRecord(outDir, sourceFile);
  } catch {
    // best effort
  }
  lastCompileFailure = undefined;
  return { dir: outDir, sourceFile, outDir, stale: false, recompiled: true };
}

/**
 * Ensure the JDI bridge is compiled; the class directory or null.
 * Thin wrapper over ensureJdiBridge() for callers that only need the path.
 */
export function ensureJdiBridgeCompiled(): string | null {
  return ensureJdiBridge().dir;
}

function isEnvOverride(classDir: string): boolean {
  return !!process.env.JDI_BRIDGE_DIR && classDir === process.env.JDI_BRIDGE_DIR;
}

function findJavac(): string | null {
  if (process.env.JAVA_HOME) {
    /* istanbul ignore next -- platform-specific executable name */
    const javacExe = process.platform === 'win32' ? 'javac.exe' : 'javac';
    const candidate = path.resolve(process.env.JAVA_HOME, 'bin', javacExe);
    if (existsSync(candidate)) return candidate;
  }
  // PATH's own directories only: `where` answers with a file in the working directory first.
  return findProgramOnPath('javac') ?? null;
}

function readOutput(err: unknown): string {
  const e = err as { stderr?: unknown; stdout?: unknown } | null;
  const text = (v: unknown) => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf-8') : '').trim();
  return [text(e?.stderr), text(e?.stdout)].filter(Boolean).join('\n');
}

function probeJavacVersion(javac: string): { version: string; major: number } | null {
  const parse = (text: string) => {
    const m = /javac\s+(\d+(?:\.\d+)*(?:[._-][A-Za-z0-9]+)?)/i.exec(text);
    if (!m) return null;
    const [a, b] = m[1]!.split('.');
    const first = parseInt(a!, 10);
    const major = first === 1 && b ? parseInt(b, 10) : first;
    return Number.isNaN(major) ? null : { version: m[1]!, major };
  };
  try {
    const out = execFileSync(resolveCommand(javac), ['-version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    return parse(typeof out === 'string' ? out : Buffer.isBuffer(out) ? out.toString('utf-8') : '');
  } catch (err) {
    return parse(readOutput(err));
  }
}

function classifyCompileError(
  err: unknown,
  ctx: { stage: 'mkdir' | 'javac'; javacPath: string; outDir: string; sourceFile: string }
): JdiBridgeFailure {
  const e = (err ?? {}) as { code?: unknown; status?: unknown; signal?: unknown; killed?: unknown; syscall?: unknown };
  const errnoCode = typeof e.code === 'string' && e.code.length > 0 ? e.code : undefined;
  const exitCode = typeof e.status === 'number' ? e.status : null;
  const signal = typeof e.signal === 'string' ? e.signal : null;
  const rawOutput = readOutput(err);
  const message = err instanceof Error ? err.message : String(err);
  const diagnostics = rawOutput || message;
  const base = { outDir: ctx.outDir, sourceFile: ctx.sourceFile, javacPath: ctx.javacPath, errnoCode, exitCode, signal };

  if (ctx.stage === 'mkdir') return { ...base, kind: 'output_dir_not_writable', diagnostics };
  if (errnoCode === 'ETIMEDOUT' || (e.killed === true && exitCode === null && signal === 'SIGTERM') || /\bETIMEDOUT\b/i.test(message)) {
    return { ...base, kind: 'compile_timeout', diagnostics: rawOutput || undefined };
  }
  if (/release version\s+\d+\s+not supported|(?:invalid flag|unrecognized option):\s*--release/i.test(rawOutput)) {
    return { ...base, kind: 'javac_too_old', javacVersion: probeJavacVersion(ctx.javacPath)?.version, diagnostics: rawOutput };
  }
  const spawnErr = typeof e.syscall === 'string' && e.syscall.startsWith('spawn');
  const writePermErr = /AccessDeniedException|Read-only file system|(?:error while writing|cannot create directory)[\s\S]*?(?:Permission denied|Access is denied|Read-only|Operation not permitted)/i.test(rawOutput);
  if (!spawnErr && (errnoCode === 'EACCES' || errnoCode === 'EPERM' || errnoCode === 'EROFS' || errnoCode === 'ENOTDIR' || writePermErr)) {
    return { ...base, kind: 'output_dir_not_writable', diagnostics };
  }
  if (exitCode !== null && exitCode !== 0) {
    const v = probeJavacVersion(ctx.javacPath);
    if (v && v.major < JDI_BRIDGE_RELEASE) {
      return { ...base, kind: 'javac_too_old', javacVersion: v.version, diagnostics: rawOutput || undefined };
    }
  }
  return { ...base, kind: 'javac_failed', diagnostics };
}

/**
 * Returns true when the cached .class was not compiled from the .java source
 * beside it.
 *
 * With a build record beside the class the verdict is by content: the source's
 * sha256 against the one recorded when the class was compiled; mtimes play no
 * part (issue #1054). Without a record — a `JDI_BRIDGE_DIR` tree, the Docker
 * image's raw `javac` step, a build from before the record existed — the
 * source's mtime is compared with the class's as before. Read and stat failures
 * are treated as "not stale": a missing source shouldn't trigger a rebuild
 * attempt against a known-good cached class.
 */
function isClassStale(sourceFile: string, classDir: string): boolean {
  const record = readBuildRecord(classDir);
  if (record) {
    try {
      return hashSource(sourceFile) !== record.sourceSha256;
    } catch {
      return false;
    }
  }
  const classFile = path.join(classDir, 'JdiDapServer.class');
  try {
    const sourceMtime = statSync(sourceFile).mtimeMs;
    const classMtime = statSync(classFile).mtimeMs;
    return sourceMtime > classMtime;
  } catch {
    return false;
  }
}

function hashSource(sourceFile: string): string {
  return createHash('sha256').update(readFileSync(sourceFile)).digest('hex');
}

/** The build record beside the class, or null when there is none or it is unreadable. */
function readBuildRecord(classDir: string): JdiBridgeBuildRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(classDir, JDI_BRIDGE_RECORD), 'utf-8'));
    const sha = (parsed as { sourceSha256?: unknown } | null)?.sourceSha256;
    if (typeof sha !== 'string' || sha.length === 0) return null;
    return { sourceSha256: sha, release: Number((parsed as { release?: unknown }).release) || JDI_BRIDGE_RELEASE };
  } catch {
    return null;
  }
}

function writeBuildRecord(classDir: string, sourceFile: string): void {
  const record: JdiBridgeBuildRecord = { sourceSha256: hashSource(sourceFile), release: JDI_BRIDGE_RELEASE };
  writeFileSync(path.join(classDir, JDI_BRIDGE_RECORD), JSON.stringify(record, null, 2) + '\n');
}
