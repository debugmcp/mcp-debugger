/**
 * Unit tests for GnuCobolBuilder (issue #759).
 *
 * cobc never runs: a fake `spawnFn` writes the files a real compile would leave
 * in the artifact directory (`<base>.c`, the listing, the output) and emits
 * `close` with the exit code the test chooses. The manifest parser is mocked to
 * return a canned manifest so the copybook-recording and diagnostics paths are
 * exercised without real generated C. Everything lands in a per-test temp dir.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../src/manifest/index.js', () => ({
  parseGeneratedC: vi.fn()
}));

import { helloManifest } from '../shim/fixtures.js';
import { parseGeneratedC } from '../../../src/manifest/index.js';
import type { CobolManifest, CobolManifestDiagnostic } from '../../../src/manifest/schema.js';
import type { CobcLocation } from '../../../src/build/cobc-locator.js';
import {
  GnuCobolBuilder,
  cobcArguments,
  copybooksFromPreprocessed,
  scanProgramId,
  isCobolSourceFile,
  isCobolTextFile,
  moduleExtension,
  executableExtension,
  ARTIFACT_ROOT_DIRNAME,
  MANIFEST_SUFFIX,
  MANIFEST_INDEX_NAME,
  BUILD_INFO_NAME,
  LATEST_POINTER_NAME,
  KEEP_ARTIFACT_DIRS,
  C_COMPILE_FLAGS,
  buildEnvironmentSegment,
  type CobolBuildRequest,
  type ManifestIndex,
  type SpawnLike
} from '../../../src/build/gnucobol-builder.js';

const BANNER = 'cobc (GnuCOBOL) 3.2.0';
const NOW = new Date('2026-09-19T12:00:00.000Z');
/** The environment segment a linux/x64 host builder puts between the cache root and the program root (issue #1035). */
const ENV = 'linux-x64';

interface SpawnPlan {
  /** Exit code emitted on `close` (default 0). */
  code?: number;
  /** Never emit `close` (timeout tests). */
  never?: boolean;
  /** Make `spawnFn` itself throw. */
  throwOnSpawn?: Error;
  /** Emit `error` on the child instead of `close`. */
  emitError?: Error;
  stdout?: string;
  stderr?: string;
  /** Write the `-o` output (default true). */
  writeOutput?: boolean;
  /** Write `<base>.c` for every source (default true). */
  writeC?: boolean;
  /** Write the `-t` listing (default true). */
  writeListing?: boolean;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: Parameters<SpawnLike>[2];
}

interface FakeSpawn {
  spawnFn: SpawnLike;
  calls: SpawnCall[];
  kill: Mock<() => void>;
}

/** A cobc stand-in that leaves behind what the builder expects to find in the cwd it was given. */
function fakeSpawn(plan: SpawnPlan = {}): FakeSpawn {
  const calls: SpawnCall[] = [];
  const kill = vi.fn<() => void>();
  const spawnFn: SpawnLike = (command, args, options) => {
    calls.push({ command, args, options });
    if (plan.throwOnSpawn) {
      throw plan.throwOnSpawn;
    }
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const child = new EventEmitter();
    setImmediate(() => {
      if (plan.emitError) {
        child.emit('error', plan.emitError);
        return;
      }
      if (plan.stdout) {
        stdout.emit('data', Buffer.from(plan.stdout));
      }
      if (plan.stderr) {
        stderr.emit('data', Buffer.from(plan.stderr));
      }
      if (plan.never) {
        return;
      }
      const outputIndex = args.indexOf('-o');
      const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : undefined;
      const listingPath = args[args.indexOf('-t') + 1];
      if (plan.writeC !== false) {
        for (const source of args.filter((a) => isCobolSourceFile(a))) {
          fs.writeFileSync(path.join(options.cwd, `${path.basename(source, path.extname(source))}.c`), `/* generated from ${source} */`);
        }
      }
      if (plan.writeListing !== false) {
        fs.writeFileSync(listingPath, 'LISTING');
      }
      if (plan.writeOutput !== false && outputPath) {
        fs.writeFileSync(outputPath, 'BINARY');
      }
      child.emit('close', plan.code ?? 0);
    });
    return {
      stdout: stdout as unknown as NodeJS.ReadableStream,
      stderr: stderr as unknown as NodeJS.ReadableStream,
      on: (event, listener) => child.on(event, listener),
      kill
    };
  };
  return { spawnFn, calls, kill };
}

function cannedManifest(sourcePath: string, copybookPath: string | undefined, diagnostics: CobolManifestDiagnostic[] = []): CobolManifest {
  return {
    schemaVersion: 1,
    generator: { cobcVersion: BANNER, argv: [], dumpComments: true, generatedAt: NOW.toISOString(), platform: 'linux', arch: 'x64' },
    sources: [
      { id: 0, path: sourcePath, kind: 'program' },
      ...(copybookPath ? [{ id: 1, path: copybookPath, kind: 'copybook' as const }] : [])
    ],
    programs: [],
    diagnostics
  };
}

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;

describe('pure helpers', () => {
  describe('scanProgramId', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobol-pid-'));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const write = (text: string): string => {
      const file = path.join(dir, 'p.cob');
      fs.writeFileSync(file, text);
      return file;
    };

    it('reads the PROGRAM-ID as written, skipping a commented-out header in fixed format', () => {
      expect(scanProgramId(write('       IDENTIFICATION DIVISION.\n      * PROGRAM-ID. OLDNAME.\n       PROGRAM-ID. MyProg IS INITIAL.\n'))).toBe('MyProg');
    });

    it('accepts a quoted name, a period-less form and a name on the next line', () => {
      expect(scanProgramId(write('       PROGRAM-ID. "pay-roll".\n'))).toBe('pay-roll');
      expect(scanProgramId(write("       PROGRAM-ID 'X1'.\n"))).toBe('X1');
      expect(scanProgramId(write('       PROGRAM-ID.\n           NEXTLINE.\n'))).toBe('NEXTLINE');
    });

    it('ignores the sequence area and columns past 72 in fixed format', () => {
      expect(scanProgramId(write('000100 IDENTIFICATION DIVISION.\n000200 PROGRAM-ID. SEQ.                                                    PROGRAM-ID. TAIL.\n'))).toBe('SEQ');
    });

    it('treats a free-format source (flag or directive) as free: no columns, *> comments dropped', () => {
      expect(scanProgramId(write('PROGRAM-ID. FREEONE. *> PROGRAM-ID. NOTME.\n'), 'free')).toBe('FREEONE');
      expect(scanProgramId(write('>>SOURCE FORMAT IS FREE\n*> PROGRAM-ID. NOTME.\nPROGRAM-ID. DIRECTIVE.\n'))).toBe('DIRECTIVE');
    });

    it('drops a *> comment before applying fixed columns, skips a BOM and honours -free in cobcFlags', () => {
      expect(scanProgramId(write('*>       PROGRAM-ID. NOTME.\n       PROGRAM-ID. REAL.\n'))).toBe('REAL');
      expect(scanProgramId(write('\ufeff       PROGRAM-ID. BOMMED.\n'))).toBe('BOMMED');
      expect(scanProgramId(write('PROGRAM-ID. FLAGGED. *> PROGRAM-ID. NOTME.\n'), undefined, ['-free'])).toBe('FLAGGED');
    });

    it('finds a column-1 PROGRAM-ID (cobc 3.2 detects free format itself) unless fixed was requested', () => {
      expect(scanProgramId(write('IDENTIFICATION DIVISION.\nPROGRAM-ID. MOD1.\n'))).toBe('MOD1');
      expect(scanProgramId(write('IDENTIFICATION DIVISION.\nPROGRAM-ID. MOD1.\n'), 'fixed')).toBeUndefined();
      // The free retry still drops column-7 comment lines: a commented-out header is never picked.
      expect(scanProgramId(write('       IDENTIFICATION DIVISION.\n      *    PROGRAM-ID. OLDNAME.\n       COPY HEADER.\n'))).toBeUndefined();
    });

    it('returns undefined for a missing file or a source without a PROGRAM-ID', () => {
      expect(scanProgramId(path.join(dir, 'missing.cob'))).toBeUndefined();
      expect(scanProgramId(write('       IDENTIFICATION DIVISION.\n       FUNCTION-ID. F1.\n'))).toBeUndefined();
    });
  });

  it('recognises launchable COBOL sources by extension, case-insensitively', () => {
    expect(isCobolSourceFile('/x/hello.cob')).toBe(true);
    expect(isCobolSourceFile('C:\\x\\HELLO.CBL')).toBe(true);
    expect(isCobolSourceFile('/x/hello.cobol')).toBe(true);
    expect(isCobolSourceFile('/x/copy.cpy')).toBe(false);
    expect(isCobolSourceFile('/x/copy.copy')).toBe(false);
    expect(isCobolSourceFile('/x/hello.c')).toBe(false);
    expect(isCobolSourceFile('/x/hello.exe')).toBe(false);
    expect(isCobolSourceFile('/x/hello')).toBe(false);
  });

  it('counts copybooks as COBOL text but not as sources', () => {
    expect(isCobolTextFile('/x/copy.cpy')).toBe(true);
    expect(isCobolTextFile('/x/copy.COPY')).toBe(true);
    expect(isCobolTextFile('/x/hello.cob')).toBe(true);
    expect(isCobolTextFile('/x/hello.c')).toBe(false);
  });

  it('picks the platform extensions for modules and executables', () => {
    expect(moduleExtension('win32')).toBe('.dll');
    expect(moduleExtension('darwin')).toBe('.dylib');
    expect(moduleExtension('linux')).toBe('.so');
    expect(executableExtension('win32')).toBe('.exe');
    expect(executableExtension('linux')).toBe('');
    expect(executableExtension('darwin')).toBe('');
  });

  it('names the environment segment <platform>-<arch>, -container inside the image (issue #1035)', () => {
    expect(buildEnvironmentSegment({ platform: 'linux', arch: 'x64', container: false })).toBe('linux-x64');
    expect(buildEnvironmentSegment({ platform: 'linux', arch: 'x64', container: true })).toBe('linux-x64-container');
    expect(buildEnvironmentSegment({ platform: 'win32', arch: 'x64', container: false })).toBe('win32-x64');
    expect(buildEnvironmentSegment({ platform: 'darwin', arch: 'arm64', container: false })).toBe('darwin-arm64');
  });

  it('keeps the artifact naming constants where the shim and docs expect them', () => {
    expect(ARTIFACT_ROOT_DIRNAME).toBe(path.join('.debug-mcp', 'cobol'));
    expect(MANIFEST_SUFFIX).toBe('.cobol-symbols.json');
    expect(MANIFEST_INDEX_NAME).toBe('manifest-index.json');
    expect(BUILD_INFO_NAME).toBe('build.json');
    expect(LATEST_POINTER_NAME).toBe('latest.json');
    expect(KEEP_ARTIFACT_DIRS).toBe(3);
    expect(C_COMPILE_FLAGS).toBe('-O0 -gdwarf-4');
  });
});

describe('cobcArguments', () => {
  const sources = ['/src/hello.cob', '/src/sub.cob'];

  it('builds the full executable argv in the documented order', () => {
    const request: CobolBuildRequest = {
      program: '/src/hello.cob',
      mode: 'executable',
      dialect: 'ibm',
      format: 'free',
      copybookDirs: ['/cpy', '/cpy2'],
      runtimeChecks: true,
      cobcFlags: ['-Wall', '-O2']
    };

    expect(cobcArguments(request, '/out/hello', '/out/hello.lst', sources)).toEqual([
      '-x',
      '-g', '-fdump=ALL', '--save-temps', '-t', '/out/hello.lst', '-ftsymbols', '-A', '-O0 -gdwarf-4',
      '-std=ibm',
      '-free',
      '-I', '/cpy', '-I', '/cpy2',
      '-I', '/src',
      '--debug',
      '-Wall', '-O2',
      '-o', '/out/hello',
      '/src/hello.cob', '/src/sub.cob'
    ]);
  });

  it('uses -m for modules and -C (no -o) for manifest-only translation', () => {
    expect(cobcArguments({ program: '/src/mod.cob', mode: 'module' }, '/out/mod.so', '/out/mod.lst', ['/src/mod.cob'])).toEqual([
      '-m', '-g', '-fdump=ALL', '--save-temps', '-t', '/out/mod.lst', '-ftsymbols', '-A', '-O0 -gdwarf-4', '-I', '/src', '-o', '/out/mod.so', '/src/mod.cob'
    ]);
    // Several sources into one module: -b (cobc refuses `-m -o` with more than one input).
    expect(cobcArguments({ program: '/src/main.cob', mode: 'module', sources: ['/src/sub.cob'] }, '/out/MAIN.so', '/out/MAIN.lst', ['/src/main.cob', '/src/sub.cob'])[0]).toBe('-b');
    expect(cobcArguments({ program: '/bin/cobcrun', mode: 'manifest-only', runner: 'cobcrun' }, undefined, '/out/mod.lst', sources)[0]).toBe('-C');
  });

  it('translates with the executable main wrapper and all build options, without linking', () => {
    const options = { dialect: 'ibm', runtimeChecks: true, copybookDirs: ['/cpy'], cobcFlags: ['-Wall'] };
    const build = cobcArguments({ ...options, program: sources[0], mode: 'executable' }, undefined, '/out/app.lst', sources);
    for (const program of ['/bin/app', sources[0]]) {
      const regen = cobcArguments({ ...options, program, mode: 'manifest-only' }, undefined, '/out/app.lst', sources);
      expect(regen).toContain('-C');
      expect(regen.filter(arg => arg !== '-C')).toEqual(build);
    }
  });

  it('emits -fixed for fixed format and nothing when the format is left to cobc', () => {
    expect(cobcArguments({ program: '/src/a.cob', mode: 'executable', format: 'fixed' }, '/o/a', '/o/a.lst', ['/src/a.cob'])).toContain('-fixed');
    const noFormat = cobcArguments({ program: '/src/a.cob', mode: 'executable' }, '/o/a', '/o/a.lst', ['/src/a.cob']);
    expect(noFormat).not.toContain('-fixed');
    expect(noFormat).not.toContain('-free');
    expect(noFormat.some((a) => a.startsWith('-std='))).toBe(false);
    expect(noFormat).not.toContain('--debug');
  });

  it('places the user\'s cobcFlags after ours so they can override', () => {
    const args = cobcArguments({ program: '/src/a.cob', mode: 'executable', runtimeChecks: true, cobcFlags: ['-A', '-O1'] }, '/o/a', '/o/a.lst', ['/src/a.cob']);
    expect(args.lastIndexOf('-A')).toBeGreaterThan(args.indexOf('--debug'));
    expect(args.indexOf('-o')).toBeGreaterThan(args.lastIndexOf('-O1'));
  });
});

describe('GnuCobolBuilder', () => {
  let tmp: string;
  let srcDir: string;
  let program: string;
  let copybook: string;
  let artifactRoot: string;
  let cobc: CobcLocation;
  let logger: { info: Mock<(message: string) => void>; warn: Mock<(message: string) => void>; debug: Mock<(message: string) => void> };

  const makeBuilder = (spawn: FakeSpawn, overrides: Partial<ConstructorParameters<typeof GnuCobolBuilder>[0]> = {}): GnuCobolBuilder =>
    new GnuCobolBuilder({
      cobc,
      platform: 'linux',
      arch: 'x64',
      env: { PATH: '/usr/bin' },
      logger,
      spawnFn: spawn.spawnFn,
      now: () => NOW,
      ...overrides
    });

  const exeRequest = (overrides: Partial<CobolBuildRequest> = {}): CobolBuildRequest => ({
    program,
    mode: 'executable',
    artifactRoot,
    ...overrides
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cobol-builder-'));
    srcDir = path.join(tmp, 'src');
    fs.mkdirSync(srcDir);
    program = path.join(srcDir, 'hello.cob');
    copybook = path.join(srcDir, 'copy.cpy');
    fs.writeFileSync(program, '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. HELLO.\n');
    fs.writeFileSync(copybook, '       01 WS-REC PIC X(10).\n');
    artifactRoot = path.join(tmp, 'artifacts');
    const prefix = path.join(tmp, 'gnucobol');
    cobc = {
      path: path.join(prefix, 'bin', 'cobc'),
      binDir: path.join(prefix, 'bin'),
      prefix,
      versionLine: BANNER,
      version: '3.2.0',
      configDir: path.join(prefix, 'share', 'gnucobol', 'config')
    };
    logger = { info: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>(), debug: vi.fn<(message: string) => void>() };
    mockManifests(copybook);
  });

  /** Make the parser return the canned manifest for whichever `.c` it is handed, with or without the copybook. */
  const mockManifests = (copybookPath: string | undefined): void => {
    vi.mocked(parseGeneratedC).mockImplementation((input) => {
      const base = path.basename(input.cPath, '.c');
      return cannedManifest(path.join(srcDir, `${base}.cob`), copybookPath);
    });
  };

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('layout helpers', () => {
    it('defaults the artifact root to .debug-mcp/cobol/<platform>-<arch> next to the program (issue #1035)', () => {
      const builder = makeBuilder(fakeSpawn());
      expect(builder.programArtifactRoot({ program, mode: 'executable' })).toBe(path.join(srcDir, '.debug-mcp', 'cobol', ENV, 'hello'));
    });

    it('gives a container build, another architecture and another platform environment roots of their own', () => {
      expect(makeBuilder(fakeSpawn(), { env: { PATH: '/usr/bin', MCP_CONTAINER: 'true' } }).programArtifactRoot(exeRequest())).toBe(path.join(artifactRoot, 'linux-x64-container', 'hello'));
      expect(makeBuilder(fakeSpawn(), { env: { PATH: '/usr/bin', MCP_CONTAINER: 'false' } }).programArtifactRoot(exeRequest())).toBe(path.join(artifactRoot, ENV, 'hello'));
      expect(makeBuilder(fakeSpawn(), { arch: 'arm64' }).programArtifactRoot(exeRequest())).toBe(path.join(artifactRoot, 'linux-arm64', 'hello'));
      expect(makeBuilder(fakeSpawn(), { platform: 'win32' }).programArtifactRoot(exeRequest())).toBe(path.join(artifactRoot, 'win32-x64', 'hello'));
    });

    it('honours an explicit artifactRoot and outputName', () => {
      const builder = makeBuilder(fakeSpawn());
      expect(builder.programArtifactRoot(exeRequest())).toBe(path.join(artifactRoot, ENV, 'hello'));
      expect(builder.programArtifactRoot(exeRequest({ outputName: 'app' }))).toBe(path.join(artifactRoot, ENV, 'app'));
      expect(builder.outputName({ program: '/x/app.exe', mode: 'manifest-only' })).toBe('app');
    });

    it('builds the compile environment: cobc bin dir on PATH, config dir pinned, dump comments on', () => {
      const env = makeBuilder(fakeSpawn()).buildEnvironment();
      expect(env.PATH).toBe([cobc.binDir, '/usr/bin'].join(path.delimiter));
      expect(env.COB_CONFIG_DIR).toBe(cobc.configDir);
      expect(env.COBC_GEN_DUMP_COMMENTS).toBe('1');
    });
  });

  describe('executable build', () => {
    it('runs cobc in the key directory with the full argv and records every artifact', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);

      const result = await builder.build(exeRequest({ dialect: 'ibm', format: 'free', copybookDirs: [srcDir], runtimeChecks: true, cobcFlags: ['-Wall'] }));

      expect(result.success).toBe(true);
      expect(result.compiled).toBe(true);
      expect(result.buildKey).toMatch(/^[0-9a-f]{12}$/);
      const artifactDir = path.join(artifactRoot, ENV, 'hello', result.buildKey);
      const outputPath = path.join(artifactDir, 'hello');
      const listingPath = path.join(artifactDir, 'hello.lst');
      expect(result.artifactDir).toBe(artifactDir);
      expect(result.binaryPath).toBe(outputPath);
      expect(result.diagnostics).toEqual([]);
      expect(result.error).toBeUndefined();

      expect(spawn.calls).toHaveLength(1);
      const [call] = spawn.calls;
      expect(call.command).toBe(cobc.path);
      expect(call.args).toEqual([
        '-x', '-g', '-fdump=ALL', '--save-temps', '-t', listingPath, '-ftsymbols', '-A', '-O0 -gdwarf-4',
        '-std=ibm', '-free', '-I', srcDir, '--debug', '-Wall', '-o', outputPath, program
      ]);
      expect(result.argv).toEqual(call.args);
      expect(call.options.cwd).toBe(artifactDir);
      expect(call.options.windowsHide).toBe(true);
      expect(call.options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
      expect(call.options.env.COBC_GEN_DUMP_COMMENTS).toBe('1');
      expect(call.options.env.PATH).toBe([cobc.binDir, '/usr/bin'].join(path.delimiter));
      expect(call.options.env.COB_CONFIG_DIR).toBe(cobc.configDir);

      const manifestPath = path.join(artifactDir, `hello${MANIFEST_SUFFIX}`);
      expect(result.manifestPaths).toEqual([manifestPath]);
      expect(result.manifests).toEqual([cannedManifest(program, copybook)]);
      expect(readJson<CobolManifest>(manifestPath)).toEqual(cannedManifest(program, copybook));
      expect(parseGeneratedC).toHaveBeenCalledWith({
        cPath: path.join(artifactDir, 'hello.c'),
        lstPath: listingPath,
        generator: {
          cobcVersion: BANNER,
          cobcPath: cobc.path,
          argv: call.args,
          dialect: 'ibm',
          format: 'free',
          buildKey: result.buildKey,
          generatedAt: NOW.toISOString(),
          platform: 'linux',
          arch: 'x64',
          dumpComments: true
        }
      });

      expect(readJson<ManifestIndex>(path.join(artifactDir, MANIFEST_INDEX_NAME))).toEqual({
        buildKey: result.buildKey,
        contentKey: expect.stringMatching(/^[0-9a-f]{12}$/),
        outputName: 'hello',
        mode: 'executable',
        binary: outputPath,
        manifests: [manifestPath],
        copybooks: [copybook],
        cobcVersion: BANNER,
        generatedAt: NOW.toISOString()
      });
      expect(readJson<Record<string, unknown>>(path.join(artifactDir, BUILD_INFO_NAME))).toEqual({
        buildKey: result.buildKey,
        argv: call.args,
        cobc: cobc.path,
        cobcVersion: BANNER,
        sources: [program],
        generatedAt: NOW.toISOString()
      });
      expect(readJson<Record<string, unknown>>(path.join(artifactRoot, ENV, 'hello', LATEST_POINTER_NAME))).toEqual({
        key: result.buildKey,
        artifactDir,
        binaryPath: outputPath,
        updatedAt: NOW.toISOString()
      });
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(`${cobc.path} -x -g`));
    });

    it('records format "auto" for the parser when no format was requested', async () => {
      await makeBuilder(fakeSpawn()).build(exeRequest());
      expect(parseGeneratedC).toHaveBeenCalledWith(expect.objectContaining({
        generator: expect.objectContaining({ format: 'auto', dialect: undefined })
      }));
    });

    it('names the output with the platform extension (.exe on win32, .dll for modules)', async () => {
      const win = await makeBuilder(fakeSpawn(), { platform: 'win32' }).build(exeRequest());
      expect(path.basename(win.binaryPath ?? '')).toBe('hello.exe');
      expect(win.argv[win.argv.indexOf('-o') + 1]).toBe(win.binaryPath);

      // A module is named after its PROGRAM-ID (HELLO in hello.cob), not the file: that is
      // the name libcob resolves a dynamic CALL to, case-sensitively on Linux.
      const dll = await makeBuilder(fakeSpawn(), { platform: 'win32' }).build(exeRequest({ mode: 'module' }));
      expect(path.basename(dll.binaryPath ?? '')).toBe('HELLO.dll');
      expect(dll.argv[0]).toBe('-m');
      expect(dll.argv[dll.argv.indexOf('-o') + 1]).toBe(dll.binaryPath);
      expect(dll.artifactDir).toContain(path.join('artifacts', 'win32-x64', 'HELLO-module'));

      const so = await makeBuilder(fakeSpawn(), { platform: 'linux' }).build(exeRequest({ mode: 'module' }));
      expect(path.basename(so.binaryPath ?? '')).toBe('HELLO.so');

      const dylib = await makeBuilder(fakeSpawn(), { platform: 'darwin' }).build(exeRequest({ mode: 'module' }));
      expect(path.basename(dylib.binaryPath ?? '')).toBe('HELLO.dylib');
    });

    it('names a module after the file, with a diagnostic, when no PROGRAM-ID can be found', async () => {
      fs.writeFileSync(program, '       IDENTIFICATION DIVISION.\n      * nothing declared yet\n');
      const result = await makeBuilder(fakeSpawn(), { platform: 'linux' }).build(exeRequest({ mode: 'module' }));
      expect(path.basename(result.binaryPath ?? '')).toBe('hello.so');
      expect(result.diagnostics).toEqual([expect.stringMatching(/No PROGRAM-ID found .*named hello after the file/)]);
    });

    it('renames a module to the program id the compiler recorded when the pre-scan disagreed', async () => {
      vi.mocked(parseGeneratedC).mockImplementation(() => ({
        ...cannedManifest(program, undefined),
        programs: [{ programId: 'REALNAME' } as unknown as CobolManifest['programs'][number]]
      }));
      const result = await makeBuilder(fakeSpawn(), { platform: 'linux' }).build(exeRequest({ mode: 'module' }));
      expect(path.basename(result.binaryPath ?? '')).toBe('REALNAME.so');
      expect(fs.existsSync(result.binaryPath ?? '')).toBe(true);
      expect(fs.existsSync(path.join(result.artifactDir ?? '', 'HELLO.so'))).toBe(false);
      expect(readJson<ManifestIndex>(path.join(result.artifactDir ?? '', MANIFEST_INDEX_NAME)).binary).toBe(result.binaryPath);
      expect(result.diagnostics).toEqual([expect.stringMatching(/renamed to REALNAME\.so/)]);
    });

    it('names a module by the PROGRAM-ID as written, case kept, when the pre-scan missed it (review of #761)', async () => {
      // A header the scan cannot read (here: none at all) — the compiler still recorded `SubX`.
      fs.writeFileSync(program, '       IDENTIFICATION DIVISION.\n');
      vi.mocked(parseGeneratedC).mockImplementation(() => ({
        ...cannedManifest(program, undefined),
        programs: [{ programId: 'SUBX', programIdAsWritten: 'SubX' } as unknown as CobolManifest['programs'][number]]
      }));
      const result = await makeBuilder(fakeSpawn(), { platform: 'linux' }).build(exeRequest({ mode: 'module' }));
      expect(path.basename(result.binaryPath ?? '')).toBe('SubX.so');
      expect(result.diagnostics).toEqual([expect.stringMatching(/renamed to SubX\.so: the source declares PROGRAM-ID SubX/)]);
    });

    it('keeps the file name when the declared PROGRAM-ID cannot be a file name', async () => {
      fs.writeFileSync(program, '       IDENTIFICATION DIVISION.\n');
      vi.mocked(parseGeneratedC).mockImplementation(() => ({
        ...cannedManifest(program, undefined),
        programs: [{ programId: 'A*B', programIdAsWritten: 'a*b' } as unknown as CobolManifest['programs'][number]]
      }));
      const result = await makeBuilder(fakeSpawn(), { platform: 'linux' }).build(exeRequest({ mode: 'module' }));
      expect(result.success).toBe(true);
      expect(path.basename(result.binaryPath ?? '')).toBe('hello.so');
      expect(result.diagnostics).toEqual([expect.stringMatching(/PROGRAM-ID a\*b, which cannot be a file name/)]);
    });

    it('repairs a case-only mismatch too, and leaves an explicit outputName alone with a diagnostic', async () => {
      fs.writeFileSync(program, '       IDENTIFICATION DIVISION.\n');
      vi.mocked(parseGeneratedC).mockImplementation(() => ({
        ...cannedManifest(program, undefined),
        programs: [{ programId: 'HELLO', programIdAsWritten: 'HELLO' } as unknown as CobolManifest['programs'][number]]
      }));
      const renamed = await makeBuilder(fakeSpawn(), { platform: 'linux' }).build(exeRequest({ mode: 'module' }));
      expect(path.basename(renamed.binaryPath ?? '')).toBe('HELLO.so');
      expect(renamed.diagnostics).toEqual([expect.stringMatching(/renamed to HELLO\.so/)]);

      const named = await makeBuilder(fakeSpawn(), { platform: 'linux' }).build(exeRequest({ mode: 'module', outputName: 'custom' }));
      expect(path.basename(named.binaryPath ?? '')).toBe('custom.so');
      expect(named.diagnostics).toEqual([expect.stringMatching(/written as custom \(outputName\) although the source declares PROGRAM-ID HELLO/)]);
    });

    it('keeps translate-only artifacts in their own <name>-manifest root, apart from a source launch of the same file', () => {
      const builder = makeBuilder(fakeSpawn());
      expect(builder.programArtifactRoot({ program, mode: 'manifest-only', sources: [program] })).toBe(path.join(srcDir, '.debug-mcp', 'cobol', ENV, 'hello-manifest'));
      expect(builder.programArtifactRoot({ program: path.join(srcDir, 'hello'), mode: 'manifest-only', sources: [program] })).toBe(path.join(srcDir, '.debug-mcp', 'cobol', ENV, 'hello-manifest'));
      expect(builder.programArtifactRoot({ program, mode: 'executable' })).toBe(path.join(srcDir, '.debug-mcp', 'cobol', ENV, 'hello'));
      expect(builder.programArtifactRoot({ program, mode: 'module' })).toBe(path.join(srcDir, '.debug-mcp', 'cobol', ENV, 'HELLO-module'));
    });

    it('passes absolute, de-duplicated sources with the program first', async () => {
      const sub = path.join(srcDir, 'sub.cob');
      fs.writeFileSync(sub, '       PROGRAM-ID. SUB.\n');
      const spawn = fakeSpawn();

      const result = await makeBuilder(spawn).build(exeRequest({ sources: [sub, program] }));

      expect(spawn.calls[0].args.slice(-2)).toEqual([program, sub]);
      expect(result.manifestPaths.map((p) => path.basename(p))).toEqual([`hello${MANIFEST_SUFFIX}`, `sub${MANIFEST_SUFFIX}`]);
    });

    it('does not depend on where the artifacts land for the build key', async () => {
      const a = await makeBuilder(fakeSpawn()).build(exeRequest({ artifactRoot: path.join(tmp, 'a') }));
      const b = await makeBuilder(fakeSpawn()).build(exeRequest({ artifactRoot: path.join(tmp, 'b') }));
      expect(a.buildKey).toBe(b.buildKey);
    });

    it('derives a different key for different flags, a different compiler or a different platform', async () => {
      const base = await makeBuilder(fakeSpawn()).build(exeRequest());
      const debug = await makeBuilder(fakeSpawn()).build(exeRequest({ runtimeChecks: true }));
      const other = await makeBuilder(fakeSpawn(), { cobc: { ...cobc, versionLine: 'cobc (GnuCOBOL) 3.1.2.0' } }).build(exeRequest());
      const win = await makeBuilder(fakeSpawn(), { platform: 'win32' }).build(exeRequest());
      expect(debug.buildKey).not.toBe(base.buildKey);
      expect(other.buildKey).not.toBe(base.buildKey);
      expect(win.buildKey).not.toBe(base.buildKey);
    });
  });

  describe('reuse and staleness', () => {
    // Plain reuse is exercised on a program without copybooks, where the artifact
    // directory name (probe key) and the content key coincide. The copybook case,
    // where they legitimately differ, has its own test below.
    beforeEach(() => mockManifests(undefined));

    it('reuses a fresh artifact without running cobc, reading the manifests back from disk', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      const first = await builder.build(exeRequest());
      expect(readJson<ManifestIndex>(path.join(first.artifactDir ?? '', MANIFEST_INDEX_NAME)).contentKey).toBe(first.buildKey);

      const second = await builder.build(exeRequest());

      expect(spawn.calls).toHaveLength(1);
      expect(second).toEqual({ ...first, compiled: false, diagnostics: [] });
      expect(second.manifests).toEqual([cannedManifest(program, undefined)]);
      expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/Reusing artifacts .* \(build key [0-9a-f]{12}, unchanged inputs\)/));
    });

    it('never reuses an artifact built for another platform, even from the same workspace', async () => {
      const spawn = fakeSpawn();
      const linux = await makeBuilder(spawn).build(exeRequest());

      const win = await makeBuilder(spawn, { platform: 'win32' }).build(exeRequest());

      expect(win.compiled).toBe(true);
      expect(win.buildKey).not.toBe(linux.buildKey);
      expect(win.artifactDir).not.toBe(linux.artifactDir);
      expect(linux.artifactDir).toContain(path.join('artifacts', ENV, 'hello'));
      expect(win.artifactDir).toContain(path.join('artifacts', 'win32-x64', 'hello'));
      expect(path.basename(win.binaryPath ?? '')).toBe('hello.exe');
      expect(spawn.calls).toHaveLength(2);
    });

    it('rebuilds under the same key but into a fresh directory when forceRebuild is set', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      const first = await builder.build(exeRequest());

      const second = await builder.build(exeRequest({ forceRebuild: true }));

      expect(spawn.calls).toHaveLength(2);
      expect(second.compiled).toBe(true);
      expect(second.buildKey).toBe(first.buildKey);
      // Never in place: a paused session may still hold the first executable.
      expect(second.artifactDir).not.toBe(first.artifactDir);
      expect(path.basename(second.artifactDir ?? '')).toBe(`${first.buildKey}-2`);
      expect(fs.existsSync(first.binaryPath ?? '')).toBe(true);
      expect(readJson<{ artifactDir: string }>(path.join(artifactRoot, ENV, 'hello', LATEST_POINTER_NAME)).artifactDir).toBe(second.artifactDir);
    });

    it('changes the build key when copybookDirs change: the -I value is part of the key', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      const v1 = await builder.build(exeRequest({ copybookDirs: [path.join(tmp, 'cpy-v1')] }));
      const v2 = await builder.build(exeRequest({ copybookDirs: [path.join(tmp, 'cpy-v2')] }));

      expect(v2.compiled).toBe(true);
      expect(v2.buildKey).not.toBe(v1.buildKey);
      expect(spawn.calls).toHaveLength(2);
    });

    it('reads every existing copybook out of a preprocessed .i, paths verbatim', () => {
      const copybook = path.join(tmp, 'linkrec.cpy');
      fs.writeFileSync(copybook, '       01  LK-REC PIC X(10).\n');
      const preprocessed = path.join(tmp, 'hello.i');
      fs.writeFileSync(
        preprocessed,
        [`#line 1 "${copybook}"`, '       01  LK-REC PIC X(10).', '#line 1 "/no/such/other.cpy"', '#line 9 "not-a-directive', ''].join('\n')
      );

      expect(copybooksFromPreprocessed(preprocessed)).toEqual([path.resolve(copybook)]);
      expect(copybooksFromPreprocessed(path.join(tmp, 'missing.i'))).toEqual([]);
    });

    it('compiles into a new key directory when the source changes and keeps the old one', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      const first = await builder.build(exeRequest());
      fs.appendFileSync(program, '       PROCEDURE DIVISION.\n');

      const second = await builder.build(exeRequest());

      expect(spawn.calls).toHaveLength(2);
      expect(second.buildKey).not.toBe(first.buildKey);
      expect(fs.existsSync(first.artifactDir ?? '')).toBe(true);
      expect(readJson<{ key: string }>(path.join(artifactRoot, ENV, 'hello', LATEST_POINTER_NAME)).key).toBe(second.buildKey);
    });

    it('records the copybooks it discovered in a content key: an unchanged relaunch reuses, a copybook edit rebuilds', async () => {
      mockManifests(copybook);
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);

      const first = await builder.build(exeRequest());
      const index = readJson<ManifestIndex>(path.join(first.artifactDir ?? '', MANIFEST_INDEX_NAME));
      expect(index.copybooks).toEqual([copybook]);
      // The directory is named by the probe key (sources only: the copybook was
      // unknown before cobc ran); the content key covers sources + copybook.
      expect(index.contentKey).toMatch(/^[0-9a-f]{12}$/);
      expect(index.contentKey).not.toBe(first.buildKey);

      const unchanged = await builder.build(exeRequest());
      expect(unchanged.compiled).toBe(false);
      expect(unchanged.artifactDir).toBe(first.artifactDir);
      expect(unchanged.buildKey).toBe(first.buildKey);
      expect(unchanged.binaryPath).toBe(first.binaryPath);
      expect(unchanged.manifests).toEqual([cannedManifest(program, copybook)]);
      expect(spawn.calls).toHaveLength(1);

      fs.writeFileSync(copybook, '       01 WS-REC PIC X(20).\n');
      const edited = await builder.build(exeRequest());

      expect(edited.compiled).toBe(true);
      expect(edited.buildKey).not.toBe(first.buildKey);
      expect(edited.artifactDir).not.toBe(first.artifactDir);
      expect(spawn.calls).toHaveLength(2);
      expect(readJson<{ artifactDir: string }>(path.join(artifactRoot, ENV, 'hello', LATEST_POINTER_NAME)).artifactDir).toBe(edited.artifactDir);
    });

    it('does not reuse across a forced rebuild even when the content key matches', async () => {
      mockManifests(copybook);
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      await builder.build(exeRequest());

      const forced = await builder.build(exeRequest({ forceRebuild: true }));

      expect(forced.compiled).toBe(true);
      expect(spawn.calls).toHaveLength(2);
    });

    it('recompiles when the binary went missing from a fresh key directory', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      const first = await builder.build(exeRequest());
      fs.rmSync(first.binaryPath ?? '');

      const second = await builder.build(exeRequest());

      expect(second.compiled).toBe(true);
      expect(second.buildKey).toBe(first.buildKey);
      expect(spawn.calls).toHaveLength(2);
    });

    it('recompiles when a recorded manifest went missing', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      const first = await builder.build(exeRequest());
      fs.rmSync(first.manifestPaths[0]);

      const second = await builder.build(exeRequest());

      expect(second.compiled).toBe(true);
      expect(spawn.calls).toHaveLength(2);
    });

    it('prunes older key directories down to the newest three including the current one', async () => {
      const programRoot = path.join(artifactRoot, ENV, 'hello');
      fs.mkdirSync(programRoot, { recursive: true, mode: 0o700 });
      const stale = ['aaaaaaaaaaa1', 'aaaaaaaaaaa2', 'aaaaaaaaaaa3', 'aaaaaaaaaaa4'];
      stale.forEach((name, index) => {
        const dir = path.join(programRoot, name);
        fs.mkdirSync(dir, { mode: 0o700 });
        const when = new Date(NOW.getTime() - (stale.length - index) * 60_000);
        fs.utimesSync(dir, when, when);
      });
      fs.writeFileSync(path.join(programRoot, 'stray.txt'), 'not a dir');

      const result = await makeBuilder(fakeSpawn()).build(exeRequest());

      const remaining = fs.readdirSync(programRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
      expect(remaining).toEqual(['aaaaaaaaaaa3', 'aaaaaaaaaaa4', result.buildKey].sort());
      expect(fs.existsSync(path.join(programRoot, 'stray.txt'))).toBe(true);
    });

    it('keeps a host build and a container build of one source apart: own pointer, own prune pool, no reuse across (issue #1035)', async () => {
      const spawn = fakeSpawn();
      const host = makeBuilder(spawn);
      const container = makeBuilder(spawn, { env: { PATH: '/usr/bin', MCP_CONTAINER: 'true' } });
      const containerRoot = path.join(artifactRoot, 'linux-x64-container', 'hello');
      // Stale container-side directories (root-owned, on a bind mount): a host prune must never see them.
      const foreign = ['bbbbbbbbbbb1', 'bbbbbbbbbbb2', 'bbbbbbbbbbb3', 'bbbbbbbbbbb4'];
      fs.mkdirSync(containerRoot, { recursive: true, mode: 0o700 });
      for (const name of foreign) fs.mkdirSync(path.join(containerRoot, name), { mode: 0o700 });

      const first = await host.build(exeRequest());
      expect(first.artifactDir).toBe(path.join(artifactRoot, ENV, 'hello', first.buildKey));
      expect(fs.readdirSync(containerRoot).sort()).toEqual(foreign);

      const inContainer = await container.build(exeRequest());
      expect(inContainer.compiled).toBe(true);
      expect(inContainer.artifactDir).toBe(path.join(containerRoot, inContainer.buildKey));
      // Same inputs, different environment: a different key too, so the two can never be confused even at the same mount path.
      expect(inContainer.buildKey).not.toBe(first.buildKey);
      expect(fs.existsSync(first.artifactDir ?? '')).toBe(true);

      // The host's next build reuses its own artifact: the container's pointer never replaced the host's.
      const again = await host.build(exeRequest());
      expect(again.compiled).toBe(false);
      expect(again.artifactDir).toBe(first.artifactDir);
      expect(spawn.calls).toHaveLength(2);
      expect(readJson<{ artifactDir: string }>(path.join(artifactRoot, ENV, 'hello', LATEST_POINTER_NAME)).artifactDir).toBe(first.artifactDir);
      expect(readJson<{ artifactDir: string }>(path.join(containerRoot, LATEST_POINTER_NAME)).artifactDir).toBe(inContainer.artifactDir);
    });

    it('still answers a build whose pointer cannot be written, with a warning, and rebuilds next time (issue #1035)', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      // A directory where the pointer file goes: the write fails with EISDIR on every platform, whoever runs.
      fs.mkdirSync(path.join(artifactRoot, ENV, 'hello', LATEST_POINTER_NAME), { recursive: true, mode: 0o700 });

      const first = await builder.build(exeRequest());

      expect(first.success).toBe(true);
      expect(first.compiled).toBe(true);
      expect(fs.existsSync(first.binaryPath ?? '')).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Cannot write .*latest\.json.*next launch rebuilds/));

      const second = await builder.build(exeRequest());
      expect(second.compiled).toBe(true);
      expect(spawn.calls).toHaveLength(2);
    });
  });

  describe('manifest-only build', () => {
    let exe: string;
    beforeEach(() => {
      exe = path.join(tmp, 'bin', 'app');
      fs.mkdirSync(path.dirname(exe));
      fs.writeFileSync(exe, 'PREBUILT');
    });

    it('translates the sources with -C, leaves the prebuilt binary alone and points at it', async () => {
      const spawn = fakeSpawn();

      const result = await makeBuilder(spawn).build({ program: exe, sources: [program], mode: 'manifest-only', artifactRoot });

      expect(result.success).toBe(true);
      expect(result.binaryPath).toBe(exe);
      expect(fs.readFileSync(exe, 'utf8')).toBe('PREBUILT');
      // Translate-only artifacts live in their own root, apart from a source launch of `app` (review of #761).
      const artifactDir = path.join(artifactRoot, ENV, 'app-manifest', result.buildKey);
      expect(result.artifactDir).toBe(artifactDir);
      expect(spawn.calls[0].args).toEqual([
        '-x', '-C', '-g', '-fdump=ALL', '--save-temps', '-t', path.join(artifactDir, 'app.lst'), '-ftsymbols', '-A', '-O0 -gdwarf-4', '-I', path.dirname(program), program
      ]);
      expect(spawn.calls[0].args).not.toContain('-o');
      expect(readJson<ManifestIndex>(path.join(artifactDir, MANIFEST_INDEX_NAME))).toMatchObject({ mode: 'manifest-only', binary: exe, outputName: 'app' });
      expect(result.manifestPaths).toEqual([path.join(artifactDir, `hello${MANIFEST_SUFFIX}`)]);
    });

    it('adds the plain line map only for attach and preserves the dump symbols', async () => {
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      const request = { program: exe, sources: [program], mode: 'manifest-only' as const, artifactRoot };
      vi.mocked(parseGeneratedC).mockImplementation(input => {
        const manifest = helloManifest(srcDir);
        if (!input.generator.argv.includes('-fdump=ALL')) {
          manifest.programs[0].items = [];
          manifest.sources[0].id = 7;
          for (const row of manifest.programs[0].lineMap) row.sourceFileId = 7;
          manifest.programs[0].lineMap[0].cLine = 100;
        }
        return manifest;
      });
      const launch = await builder.build(request);
      expect(launch.manifests[0].programs[0].plainLineMap).toBeUndefined();
      const result = await builder.build({ ...request, attach: true });
      expect(result.buildKey).not.toBe(launch.buildKey);
      expect(spawn.calls).toHaveLength(3);
      expect(spawn.calls[2].args).not.toContain('-fdump=ALL');
      expect(spawn.calls[2].args.slice(0, 2)).toEqual(['-x', '-C']);
      const saved = readJson<CobolManifest>(result.manifestPaths[0]).programs[0];
      expect(saved.lineMap[0].cLine).toBe(127);
      expect(saved.plainLineMap?.[0].cLine).toBe(100);
      expect(saved.plainLineMap?.[0].sourceFileId).toBe(1);
      expect(saved.items.length).toBeGreaterThan(0);
    });

    it('reports a program missing from the plain translation and keeps its dump map', async () => {
      vi.mocked(parseGeneratedC).mockImplementation(input => {
        const manifest = helloManifest(srcDir);
        if (!input.generator.argv.includes('-fdump=ALL')) manifest.programs = [];
        return manifest;
      });
      const result = await makeBuilder(fakeSpawn()).build({ program: exe, mode: 'manifest-only', attach: true, sources: [program], artifactRoot });
      expect(result.success).toBe(true);
      expect(result.diagnostics.join(' ')).toContain('no generated rows for HELLO');
      expect(result.manifests[0].programs[0].lineMap[0].cLine).toBe(127);
    });

    it('keeps the dump manifest when plain translation fails', async () => {
      const good = fakeSpawn();
      const bad = fakeSpawn({ code: 1 });
      const builder = makeBuilder(good, { spawnFn: (...args) =>
        (args[1].includes('-fdump=ALL') ? good : bad).spawnFn(...args) });
      const result = await builder.build({ program: exe, mode: 'manifest-only', attach: true, sources: [program], artifactRoot });
      expect(result.success).toBe(true);
      expect(result.manifests).toHaveLength(1);
      expect(result.diagnostics.join(' ')).toMatch(/plain/i);
      const retry = await makeBuilder(good).build({ program: exe, mode: 'manifest-only', attach: true, sources: [program], artifactRoot });
      expect(retry.compiled).toBe(true);
    });

    it.each(['cobcrun', 'module path'])('keeps multiple module sources together in both passes for %s', async hint => {
      const spawn = fakeSpawn();
      const sub = path.join(srcDir, 'sub.cob');
      fs.writeFileSync(sub, 'SUB');
      await makeBuilder(spawn).build({ program: hint === 'cobcrun' ? exe : exe + '.dll',
        runner: hint === 'cobcrun' ? 'cobcrun' : undefined, sources: [program, sub], mode: 'manifest-only', attach: true, artifactRoot });
      expect(spawn.calls).toHaveLength(2);
      for (const { args } of spawn.calls) {
        expect(args).not.toContain('-x');
        expect(args.slice(-2)).toEqual([program, sub]);
      }
    });

    it('only gives the first translation unit an executable entry point', async () => {
      const spawn = fakeSpawn();
      const sub = path.join(srcDir, 'sub.cob');
      fs.writeFileSync(sub, 'SUB');
      const result = await makeBuilder(spawn).build({ program: exe, sources: [program, sub], mode: 'manifest-only', artifactRoot });
      expect(result.success).toBe(true);
      expect(spawn.calls).toHaveLength(2);
      const [mainArgs, subArgs] = spawn.calls.map(call => call.args);
      expect(mainArgs.slice(0, 2)).toEqual(['-x', '-C']);
      expect(mainArgs).not.toContain(sub);
      expect(subArgs[0]).toBe('-C');
      expect(subArgs).not.toContain('-x');
      expect(subArgs).not.toContain(program);
      expect(subArgs).toContain(sub);
      expect(parseGeneratedC).toHaveBeenCalledWith(expect.objectContaining({
        cPath: path.join(result.artifactDir!, 'sub.c'),
        lstPath: subArgs[subArgs.indexOf('-t') + 1],
        generator: expect.objectContaining({ argv: subArgs })
      }));
      expect(subArgs[subArgs.indexOf('-t') + 1]).not.toBe(mainArgs[mainArgs.indexOf('-t') + 1]);
    });

    it('charges the first translation against the second timeout', async () => {
      const sub = path.join(srcDir, 'sub.cob');
      fs.writeFileSync(sub, 'SUB');
      const spawn = fakeSpawn();
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      const timers = vi.spyOn(globalThis, 'setTimeout');
      try {
        const builder = makeBuilder(spawn, { timeoutMs: 500, spawnFn: (...args) => {
          now.mockReturnValue(1300);
          return spawn.spawnFn(...args);
        } });
        await builder.build({ program: exe, sources: [program, sub], mode: 'manifest-only', artifactRoot });
        expect(timers.mock.calls.map(call => call[1])).toContain(200);
      } finally {
        timers.mockRestore();
        now.mockRestore();
      }
    });

    it('reuses a fresh manifest-only artifact without needing an output binary', async () => {
      mockManifests(undefined);
      const spawn = fakeSpawn();
      const builder = makeBuilder(spawn);
      await builder.build({ program: exe, sources: [program], mode: 'manifest-only', artifactRoot });

      const again = await builder.build({ program: exe, sources: [program], mode: 'manifest-only', artifactRoot });

      expect(again.compiled).toBe(false);
      expect(again.binaryPath).toBe(exe);
      expect(spawn.calls).toHaveLength(1);
    });

    it('rejects a manifest-only request with no sources', async () => {
      await expect(makeBuilder(fakeSpawn()).build({ program: exe, mode: 'manifest-only', artifactRoot }))
        .rejects.toThrow(/at least one COBOL source in `sources`/);
    });
  });

  describe('diagnostics', () => {
    it('forwards compiler warnings on stderr as a sanitized diagnostic even when the build succeeds', async () => {
      const result = await makeBuilder(fakeSpawn({ stderr: 'hello.cob:3: warning: numeric value is expected\n' })).build(exeRequest());

      expect(result.success).toBe(true);
      expect(result.diagnostics).toEqual([expect.stringContaining('warning: numeric value is expected')]);
    });

    it('surfaces manifest diagnostics as "<level>: <message>"', async () => {
      vi.mocked(parseGeneratedC).mockImplementation(() =>
        cannedManifest(program, copybook, [{ level: 'warn', message: 'no listing symbol table' }, { level: 'error', message: 'unparsed dump call' }])
      );

      const result = await makeBuilder(fakeSpawn()).build(exeRequest());

      expect(result.success).toBe(true);
      expect(result.diagnostics).toEqual(['warn: no listing symbol table', 'error: unparsed dump call']);
    });

    it('reports a source whose generated C never appeared and still succeeds', async () => {
      const result = await makeBuilder(fakeSpawn({ writeC: false })).build(exeRequest());

      expect(result.success).toBe(true);
      expect(result.manifestPaths).toEqual([]);
      expect(result.diagnostics).toEqual([expect.stringMatching(/^No generated C for .*hello\.cob at .*hello\.c; COBOL variables for that program will be unavailable\.$/)]);
      expect(parseGeneratedC).not.toHaveBeenCalled();
      expect(readJson<ManifestIndex>(path.join(result.artifactDir ?? '', MANIFEST_INDEX_NAME)).manifests).toEqual([]);
    });

    it('turns a manifest parse failure into a diagnostic instead of failing the build', async () => {
      vi.mocked(parseGeneratedC).mockImplementation(() => {
        throw new Error('dump routine not found');
      });

      const result = await makeBuilder(fakeSpawn()).build(exeRequest());

      expect(result.success).toBe(true);
      expect(result.manifests).toEqual([]);
      expect(result.diagnostics).toEqual([expect.stringMatching(/^Manifest parse failed for .*hello\.c: dump routine not found$/)]);
    });

    it('omits the listing from the parser input when cobc produced none', async () => {
      await makeBuilder(fakeSpawn({ writeListing: false })).build(exeRequest());
      expect(parseGeneratedC).toHaveBeenCalledWith(expect.objectContaining({ lstPath: undefined }));
    });
  });

  describe('failure paths', () => {
    const expectFailure = (result: Awaited<ReturnType<GnuCobolBuilder['build']>>): void => {
      expect(result.success).toBe(false);
      expect(result.compiled).toBe(true);
      expect(result.binaryPath).toBeUndefined();
      expect(result.manifestPaths).toEqual([]);
      expect(result.manifests).toEqual([]);
      expect(result.buildKey).toMatch(/^[0-9a-f]{12}$/);
      expect(result.artifactDir).toBe(path.join(artifactRoot, ENV, 'hello', result.buildKey));
      expect(fs.existsSync(path.join(result.artifactDir ?? '', MANIFEST_INDEX_NAME))).toBe(false);
      expect(fs.existsSync(path.join(artifactRoot, ENV, 'hello', LATEST_POINTER_NAME))).toBe(false);
    };

    it('reports a compiler that could not be started', async () => {
      const result = await makeBuilder(fakeSpawn({ throwOnSpawn: new Error('spawn ENOENT') })).build(exeRequest());

      expectFailure(result);
      expect(result.error).toBe('Failed to start cobc: spawn ENOENT');
    });

    it('reports a child that errored instead of closing', async () => {
      const result = await makeBuilder(fakeSpawn({ emitError: new Error('EACCES') })).build(exeRequest());

      expectFailure(result);
      expect(result.error).toBe('Failed to start cobc: EACCES');
    });

    it('reports a non-zero exit with the sanitized stderr tail', async () => {
      const result = await makeBuilder(fakeSpawn({ code: 1, stderr: 'hello.cob:2: error: syntax error, unexpected PROGRAM-ID\n', writeOutput: false })).build(exeRequest());

      expectFailure(result);
      expect(result.error).toMatch(/^cobc exited with code 1: .*syntax error, unexpected PROGRAM-ID/);
      expect(result.diagnostics).toEqual([expect.stringContaining('syntax error')]);
    });

    it('falls back to stdout for the detail when stderr is empty', async () => {
      const result = await makeBuilder(fakeSpawn({ code: 2, stdout: 'cobc: configuration error\n', writeOutput: false })).build(exeRequest());

      expectFailure(result);
      expect(result.error).toMatch(/^cobc exited with code 2: .*configuration error/);
      expect(result.diagnostics).toEqual([]);
    });

    it('reports a zero exit that produced no output file', async () => {
      const result = await makeBuilder(fakeSpawn({ writeOutput: false })).build(exeRequest());

      expectFailure(result);
      expect(result.error).toBe(`cobc reported success but produced no output at ${path.join(result.artifactDir ?? '', 'hello')}`);
    });

    it('kills a compiler that overruns the timeout and says so', async () => {
      const spawn = fakeSpawn({ never: true });

      const result = await makeBuilder(spawn, { timeoutMs: 20 }).build(exeRequest());

      expectFailure(result);
      expect(result.error).toBe('cobc timed out after 20 ms');
      expect(spawn.kill).toHaveBeenCalledTimes(1);
    });

    it('does not reuse a failed key directory on the next build', async () => {
      const spawn = fakeSpawn({ code: 1, writeOutput: false });
      const builder = makeBuilder(spawn);
      await builder.build(exeRequest());

      await builder.build(exeRequest());

      expect(spawn.calls).toHaveLength(2);
    });
  });

  // The cache is read back and run from, a PROGRAM-ID comes from the source text, and the
  // directory next to the source is shared when the source sits where everyone can write.
  describe('what the builder does not believe', () => {
    const stateRoot = (): string => path.join(tmp, 'state');
    const statePath = (...segments: string[]): string => {
      const dir = path.join(stateRoot(), ...segments);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const moduleSource = (programId: string): void => fs.writeFileSync(program, `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. ${programId}.\n`);
    const argAfter = (spawn: FakeSpawn, flag: string): string => spawn.calls[0].args[spawn.calls[0].args.indexOf(flag) + 1];
    const copyDir = (from: string, to: string): void => fs.cpSync(from, to, { recursive: true });
    const linkOrSkip = (ctx: { skip: () => void }, target: string, link: string, type: 'junction' | 'file'): void => {
      try {
        fs.symlinkSync(target, link, type);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        ctx.skip(); // file links need a privilege on Windows
      }
    };

    describe('a PROGRAM-ID that is not one plain name', () => {
      beforeEach(() => mockManifests(undefined));

      it.each(['"a/b"', '"a\\b"', '"../../escaped/x"', '"-c"', '"NUL"', '"com1.x"', `"${'A'.repeat(65)}"`])('names nothing: %s', async (written) => {
        moduleSource(written);
        const spawn = fakeSpawn();
        const result = await makeBuilder(spawn).build(exeRequest({ mode: 'module' }));

        expect(result.success).toBe(true);
        expect(path.dirname(result.artifactDir ?? '')).toBe(path.join(artifactRoot, ENV, 'hello-module'));
        expect(path.basename(argAfter(spawn, '-o'))).toBe('hello.so');
        expect(path.basename(argAfter(spawn, '-t'))).toBe('hello.lst');
        expect(path.dirname(argAfter(spawn, '-o'))).toBe(result.artifactDir);
        expect(result.diagnostics.join('\n')).toMatch(/cannot be a file name; the module stays hello\.so/);
        expect(fs.readdirSync(tmp).sort()).toEqual(['artifacts', 'src']);
        expect(fs.readdirSync(path.join(artifactRoot, ENV))).toEqual(['hello-module']);
      });

      it('says so again when the build is reused, not only when it is made', async () => {
        moduleSource('"a/b"');
        const spawn = fakeSpawn();
        const first = await makeBuilder(spawn).build(exeRequest({ mode: 'module' }));
        const second = await makeBuilder(spawn).build(exeRequest({ mode: 'module' }));
        expect(spawn.calls).toHaveLength(1);
        expect(second.compiled).toBe(false);
        expect(second.diagnostics).toEqual(first.diagnostics);
        expect(second.diagnostics.join('\n')).toMatch(/cannot be a file name/);
      });

      it('is not used for the rename after the build either', async () => {
        fs.writeFileSync(program, '       IDENTIFICATION DIVISION.\n');
        vi.mocked(parseGeneratedC).mockImplementation(() => ({
          ...cannedManifest(program, undefined),
          programs: [{ programId: 'NUL', programIdAsWritten: 'nul' } as unknown as CobolManifest['programs'][number]]
        }));
        const result = await makeBuilder(fakeSpawn()).build(exeRequest({ mode: 'module' }));
        expect(path.basename(result.binaryPath ?? '')).toBe('hello.so');
        expect(result.diagnostics).toEqual([expect.stringMatching(/PROGRAM-ID nul, which cannot be a file name/)]);
      });

      it('still names the module when it is an ordinary name', async () => {
        moduleSource('"pay-roll"');
        const result = await makeBuilder(fakeSpawn()).build(exeRequest({ mode: 'module' }));
        expect(path.dirname(result.artifactDir ?? '')).toBe(path.join(artifactRoot, ENV, 'pay-roll-module'));
        expect(path.basename(result.binaryPath ?? '')).toBe('pay-roll.so');
      });

      it('refuses an outputName that is not one plain name', async () => {
        const builder = makeBuilder(fakeSpawn());
        await expect(builder.build(exeRequest({ outputName: '../escaped' }))).rejects.toThrow(/outputName/);
        expect(() => builder.programArtifactRoot(exeRequest({ outputName: 'a/b' }))).toThrow(/outputName/);
        expect(fs.readdirSync(tmp).sort()).toEqual(['src']);
      });

      it.each(['..cob', '...cob', '....cob', 'name..cob', 'name .cob', '--help.cob', '-c.cob'])('calls the output "program" when the file name leaves no usable stem: %s', (file) => {
        const builder = makeBuilder(fakeSpawn());
        expect(builder.outputName({ program: path.join(srcDir, file), mode: 'executable' })).toBe('program');
        expect(builder.outputName({ program: path.join(srcDir, file), mode: 'module' })).toBe('program');
      });

      it('keeps an ordinary file stem as it is, spaces and all', () => {
        expect(makeBuilder(fakeSpawn()).outputName({ program: path.join(srcDir, 'my prog.v2.cob'), mode: 'executable' })).toBe('my prog.v2');
      });
    });

    describe('a cache directory that is not its own', () => {
      const beside = (): string => path.join(srcDir, '.debug-mcp');
      const build = (spawn = fakeSpawn()) => makeBuilder(spawn, { statePath }).build({ program, mode: 'executable' });
      const expectFallback = (result: Awaited<ReturnType<typeof build>>): void => {
        expect(result.success).toBe(true);
        const programRoot = path.dirname(result.artifactDir ?? '');
        expect(path.basename(programRoot)).toBe('hello');
        expect(path.basename(path.dirname(programRoot))).toMatch(/^[0-9a-f]{12}$/);
        expect(path.dirname(path.dirname(programRoot))).toBe(path.join(stateRoot(), 'cobol'));
      };

      it('uses .debug-mcp next to the source when it can make it', async () => {
        const result = await build();
        expect(path.dirname(result.artifactDir ?? '')).toBe(path.join(beside(), 'cobol', ENV, 'hello'));
        expect(fs.existsSync(stateRoot())).toBe(false);
      });

      it('builds in the private state directory when .debug-mcp is a link, and writes nothing behind it', async () => {
        const elsewhere = path.join(tmp, 'elsewhere');
        fs.mkdirSync(elsewhere);
        fs.symlinkSync(elsewhere, beside(), 'junction');

        expectFallback(await build());

        expect(fs.readdirSync(elsewhere)).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/\.debug-mcp.*link.*artifacts go to/));
      });

      it('builds in the private state directory when a deeper directory is a link', async () => {
        const elsewhere = path.join(tmp, 'elsewhere');
        fs.mkdirSync(elsewhere);
        fs.mkdirSync(path.join(beside(), 'cobol'), { recursive: true });
        fs.symlinkSync(elsewhere, path.join(beside(), 'cobol', ENV), 'junction');

        expectFallback(await build());
        expect(fs.readdirSync(elsewhere)).toEqual([]);
      });

      it.skipIf(process.platform === 'win32')('makes a root the caller names closed to other accounts, whatever the umask', async () => {
        const before = process.umask(0o002);
        try {
          await makeBuilder(fakeSpawn(), { statePath }).build(exeRequest());
        } finally {
          process.umask(before);
        }
        expect(fs.statSync(artifactRoot).mode & 0o077).toBe(0);
        expect(fs.existsSync(stateRoot())).toBe(false);
      });

      it('judges a root the caller names like its own: a link is not used', async () => {
        const elsewhere = path.join(tmp, 'elsewhere');
        fs.mkdirSync(elsewhere);
        const named = path.join(tmp, 'named-root');
        fs.symlinkSync(elsewhere, named, 'junction');

        expectFallback(await makeBuilder(fakeSpawn(), { statePath }).build({ program, mode: 'executable', artifactRoot: named }));

        expect(fs.readdirSync(elsewhere)).toEqual([]);
      });

      it('builds in the private state directory when the cache cannot be created', async () => {
        fs.writeFileSync(beside(), 'a file where the directory would go');
        expectFallback(await build());
      });

      it.skipIf(process.platform === 'win32')('builds in the private state directory when everyone can write into .debug-mcp', async () => {
        fs.mkdirSync(beside());
        fs.chmodSync(beside(), 0o777);
        expectFallback(await build());
      });

      it('reuses its build in the private state directory on the next launch', async () => {
        fs.writeFileSync(beside(), 'a file where the directory would go');
        const spawn = fakeSpawn();
        const first = await build(spawn);
        const second = await build(spawn);
        expect(spawn.calls).toHaveLength(1);
        expect(second.artifactDir).toBe(first.artifactDir);
      });
    });

    describe('what the cache says about itself', () => {
      beforeEach(() => mockManifests(undefined));

      interface Planted { first: Awaited<ReturnType<GnuCobolBuilder['build']>>; programRoot: string; artifactDir: string; pointer: string }
      const builtOnce = async (spawn: FakeSpawn, request = exeRequest()): Promise<Planted> => {
        const first = await makeBuilder(spawn).build(request);
        const artifactDir = first.artifactDir ?? '';
        return { first, artifactDir, programRoot: path.dirname(artifactDir), pointer: path.join(path.dirname(artifactDir), LATEST_POINTER_NAME) };
      };
      const repoint = (pointer: string, artifactDir: string): void =>
        fs.writeFileSync(pointer, JSON.stringify({ ...readJson<Record<string, unknown>>(pointer), artifactDir }));
      const editIndex = (artifactDir: string, edit: (index: ManifestIndex) => void): void => {
        const file = path.join(artifactDir, MANIFEST_INDEX_NAME);
        const index = readJson<ManifestIndex>(file);
        edit(index);
        fs.writeFileSync(file, JSON.stringify(index));
      };
      const expectRebuilt = async (spawn: FakeSpawn, planted: string): Promise<void> => {
        const second = await makeBuilder(spawn).build(exeRequest());
        expect(spawn.calls).toHaveLength(2);
        expect(second.compiled).toBe(true);
        expect(second.binaryPath).not.toContain(planted);
        expect(second.manifestPaths.join('\n')).not.toContain(planted);
        expect(path.dirname(second.binaryPath ?? '')).toBe(second.artifactDir);
        expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/Not reusing/));
      };

      // Only names are taken from the cache, never paths: a recorded directory decides nothing,
      // so no spelling of a path (case folding, `..`, a link on the way) can lead elsewhere.
      it.each([
        ['another directory', (name: string) => path.join(tmp, 'planted', name)],
        ['a directory reached through `..`', (name: string) => `${path.join(tmp, 'planted', 'sub')}${path.sep}..${path.sep}${name}`],
      ])('uses its own build directory when the pointer names %s', async (_name, where) => {
        const spawn = fakeSpawn();
        const { first, artifactDir, pointer } = await builtOnce(spawn);
        const planted = where(path.basename(artifactDir));
        copyDir(artifactDir, planted);
        fs.writeFileSync(path.join(planted, 'hello'), 'NOT OURS');
        editIndex(planted, (index) => {
          index.binary = path.join(planted, 'hello');
          index.manifests = index.manifests.map((file) => path.join(planted, path.basename(file)));
        });
        repoint(pointer, planted);

        const second = await makeBuilder(spawn).build(exeRequest());

        expect(second.artifactDir).toBe(artifactDir);
        expect(second.binaryPath).toBe(first.binaryPath);
        expect(second.manifestPaths).toEqual(first.manifestPaths);
        expect(fs.readFileSync(second.binaryPath ?? '', 'utf8')).toBe('BINARY');
      });

      it('is not believed when it points at a directory that is not one of its builds', async () => {
        const spawn = fakeSpawn();
        const { artifactDir, programRoot, pointer } = await builtOnce(spawn);
        const planted = path.join(programRoot, 'notes');
        copyDir(artifactDir, planted);
        editIndex(planted, (index) => {
          index.binary = path.join(planted, 'hello');
          index.manifests = index.manifests.map((file) => path.join(planted, path.basename(file)));
        });
        repoint(pointer, planted);

        await expectRebuilt(spawn, planted);
      });

      it('is not believed when the build directory is a link', async () => {
        const spawn = fakeSpawn();
        const { artifactDir, programRoot, pointer } = await builtOnce(spawn);
        const elsewhere = path.join(tmp, 'planted');
        copyDir(artifactDir, elsewhere);
        const link = path.join(programRoot, `${path.basename(artifactDir)}-2`);
        fs.symlinkSync(elsewhere, link, 'junction');
        editIndex(elsewhere, (index) => {
          index.binary = path.join(link, 'hello');
          index.manifests = index.manifests.map((file) => path.join(link, path.basename(file)));
        });
        repoint(pointer, link);

        await expectRebuilt(spawn, link);
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      });

      it('is not believed when its binary is outside the build directory', async () => {
        const spawn = fakeSpawn();
        const { artifactDir } = await builtOnce(spawn);
        const planted = path.join(tmp, 'planted-binary');
        fs.writeFileSync(planted, 'NOT OURS');
        editIndex(artifactDir, (index) => { index.binary = planted; });

        await expectRebuilt(spawn, planted);
      });

      // Which symbol files a build has follows from its sources; the index is not asked.
      it.each([
        ['a file elsewhere', (): string[] => { const planted = path.join(tmp, `planted${MANIFEST_SUFFIX}`); fs.writeFileSync(planted, JSON.stringify(cannedManifest(program, undefined))); return [planted]; }],
        ['none', (): string[] => []],
        ['something that is not a list', (): string[] => 'x' as unknown as string[]],
      ])('takes its symbol files from the sources, whatever the index lists: %s', async (_name, recorded) => {
        const spawn = fakeSpawn();
        const { first, artifactDir } = await builtOnce(spawn);
        editIndex(artifactDir, (index) => { index.manifests = recorded(); });

        const second = await makeBuilder(spawn).build(exeRequest());

        expect(second.compiled).toBe(false);
        expect(second.manifestPaths).toEqual(first.manifestPaths);
        expect(second.manifests).toEqual([cannedManifest(program, undefined)]);
      });

      it('is not believed when its build key is another build\'s', async () => {
        const spawn = fakeSpawn();
        const { artifactDir } = await builtOnce(spawn);
        editIndex(artifactDir, (index) => { index.buildKey = '0123456789ab'; });
        const second = await makeBuilder(spawn).build(exeRequest());
        expect(second.compiled).toBe(true);
        expect(second.buildKey).not.toBe('0123456789ab');
      });

      it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('rebuilds instead of failing when a recorded copybook cannot be read', async () => {
        const spawn = fakeSpawn();
        const { artifactDir } = await builtOnce(spawn);
        const locked = path.join(tmp, 'locked.cpy');
        fs.writeFileSync(locked, '       01 X PIC X.\n');
        fs.chmodSync(locked, 0o000);
        editIndex(artifactDir, (index) => { index.copybooks = [locked]; });

        const second = await makeBuilder(spawn).build(exeRequest());
        const forced = await makeBuilder(spawn).build(exeRequest({ forceRebuild: true }));

        expect(second).toMatchObject({ success: true, compiled: true });
        expect(forced).toMatchObject({ success: true, compiled: true });
      });

      it('uses its own path for what it reuses, whatever spelling the cache recorded', async () => {
        const spawn = fakeSpawn();
        const { artifactDir } = await builtOnce(spawn);
        fs.mkdirSync(path.join(artifactDir, 'sub'));
        editIndex(artifactDir, (index) => {
          index.binary = `${artifactDir}${path.sep}sub${path.sep}..${path.sep}hello`;
          index.manifests = index.manifests.map((file) => path.relative(process.cwd(), file));
        });

        const second = await makeBuilder(spawn).build(exeRequest());

        expect(second.compiled).toBe(false);
        expect(second.binaryPath).toBe(path.join(artifactDir, 'hello'));
        expect(second.manifestPaths).toEqual([path.join(artifactDir, `hello${MANIFEST_SUFFIX}`)]);
      });

      it.each([
        ['a build key that is not one', (index: ManifestIndex) => { index.buildKey = '../../not-a-build-key'; }],
        ['another build mode', (index: ManifestIndex) => { index.mode = 'module'; }],
      ])('is not believed when it records %s', async (_name, edit) => {
        const spawn = fakeSpawn();
        const { artifactDir } = await builtOnce(spawn);
        editIndex(artifactDir, edit);
        const second = await makeBuilder(spawn).build(exeRequest());
        expect(second.compiled).toBe(true);
        expect(second.buildKey).toMatch(/^[0-9a-f]{12}$/);
      });

      it.each(['null', '{corrupt', '[]', '{"schemaVersion":2,"programs":[],"sources":[]}'])('is not believed when a symbol file holds %s', async (text) => {
        const spawn = fakeSpawn();
        const { first } = await builtOnce(spawn);
        fs.writeFileSync(first.manifestPaths[0], text);
        const second = await makeBuilder(spawn).build(exeRequest());
        expect(second.compiled).toBe(true);
        expect(second.manifests).toEqual([cannedManifest(program, undefined)]);
      });

      it('is not believed when one of several symbol files is unreadable', async () => {
        const other = path.join(srcDir, 'other.cob');
        fs.writeFileSync(other, '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. OTHER.\n');
        const spawn = fakeSpawn();
        const { first } = await builtOnce(spawn, exeRequest({ sources: [other] }));
        expect(first.manifestPaths).toHaveLength(2);
        fs.writeFileSync(first.manifestPaths[1], '{corrupt');

        const second = await makeBuilder(spawn).build(exeRequest({ sources: [other] }));

        expect(second.compiled).toBe(true);
        expect(second.manifests).toHaveLength(2);
      });

      it('keeps the symbol file of a source with a very long name', async () => {
        const long = path.join(srcDir, `${'a'.repeat(200)}.cob`);
        fs.writeFileSync(long, '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. LONGNAME.\n');
        const result = await makeBuilder(fakeSpawn()).build({ program: long, mode: 'executable', artifactRoot, outputName: 'long' });
        expect(result.success).toBe(true);
        expect(result.manifestPaths).toHaveLength(1);
      });

      it('still builds, forced or not, when the index lists a directory as a copybook', async () => {
        const spawn = fakeSpawn();
        const { artifactDir } = await builtOnce(spawn);
        editIndex(artifactDir, (index) => { index.copybooks = [tmp, path.join(tmp, 'missing.cpy')]; });
        await expect(makeBuilder(spawn).build(exeRequest())).resolves.toMatchObject({ success: true });
        await expect(makeBuilder(spawn).build(exeRequest({ forceRebuild: true }))).resolves.toMatchObject({ success: true, compiled: true });
      });

      it('is not believed when a symbol file is a link', async (ctx) => {
        const spawn = fakeSpawn();
        const { first } = await builtOnce(spawn);
        const elsewhere = path.join(tmp, `elsewhere${MANIFEST_SUFFIX}`);
        fs.writeFileSync(elsewhere, JSON.stringify(cannedManifest(program, undefined)));
        fs.rmSync(first.manifestPaths[0]);
        linkOrSkip(ctx, elsewhere, first.manifestPaths[0], 'file');

        const second = await makeBuilder(spawn).build(exeRequest());
        expect(second.compiled).toBe(true);
      });

      it('is not believed when its binary is a link', async (ctx) => {
        const spawn = fakeSpawn();
        const { artifactDir } = await builtOnce(spawn);
        const planted = path.join(tmp, 'planted-binary');
        fs.writeFileSync(planted, 'NOT OURS');
        fs.rmSync(path.join(artifactDir, 'hello'));
        linkOrSkip(ctx, planted, path.join(artifactDir, 'hello'), 'file');

        const second = await makeBuilder(spawn).build(exeRequest());
        expect(spawn.calls).toHaveLength(2);
        expect(second.artifactDir).not.toBe(artifactDir);
      });

      it.skipIf(process.platform === 'win32')('makes each build directory closed to other accounts, whatever the umask', async () => {
        const before = process.umask(0o002);
        try {
          const { artifactDir } = await builtOnce(fakeSpawn());
          expect(fs.statSync(artifactDir).mode & 0o077).toBe(0);
        } finally {
          process.umask(before);
        }
      });

      it.skipIf(process.platform === 'win32')('is not believed when others can write into the build directory or change the binary in place', async () => {
        const spawn = fakeSpawn();
        const { artifactDir, first } = await builtOnce(spawn);
        fs.chmodSync(artifactDir, 0o775);
        expect((await makeBuilder(spawn).build(exeRequest())).compiled).toBe(true);

        const again = await makeBuilder(spawn).build(exeRequest());
        expect(again.compiled).toBe(false);
        fs.chmodSync(again.artifactDir ?? '', 0o755);
        fs.chmodSync(again.binaryPath ?? '', 0o775);
        expect((await makeBuilder(spawn).build(exeRequest())).compiled).toBe(true);
        expect(first.success).toBe(true);
      });

      it('is not believed when the pointer names a directory with a build key and a suffix that is not one', async () => {
        const spawn = fakeSpawn();
        const { artifactDir, programRoot, pointer } = await builtOnce(spawn);
        const odd = path.join(programRoot, `${path.basename(artifactDir)}-1000`);
        copyDir(artifactDir, odd);
        repoint(pointer, odd);
        const second = await makeBuilder(spawn).build(exeRequest());
        expect(second.compiled).toBe(true);
        expect(second.artifactDir).not.toBe(odd);
      });

      it('is not believed when it is not an object of the expected shape', async () => {
        const spawn = fakeSpawn();
        const { artifactDir, pointer } = await builtOnce(spawn);
        fs.writeFileSync(path.join(artifactDir, MANIFEST_INDEX_NAME), JSON.stringify({ contentKey: 1, binary: {}, manifests: 'x' }));
        await makeBuilder(spawn).build(exeRequest());
        fs.writeFileSync(pointer, JSON.stringify({ artifactDir: 7 }));
        await makeBuilder(spawn).build(exeRequest({ forceRebuild: false }));
        expect(spawn.calls.length).toBeGreaterThanOrEqual(2);
      });

      it('prunes only directories named like its builds', async () => {
        const spawn = fakeSpawn();
        const { programRoot } = await builtOnce(spawn);
        const old = new Date('2020-01-01T00:00:00Z');
        const mkOld = (name: string): string => {
          const dir = path.join(programRoot, name);
          fs.mkdirSync(dir);
          fs.writeFileSync(path.join(dir, 'kept.txt'), 'x');
          fs.utimesSync(dir, old, old);
          return dir;
        };
        const foreign = ['notes', 'aaaaaaaaaaa', 'aaaaaaaaaaaaa', 'gggggggggggg', 'aaaaaaaaaaaa-1', 'aaaaaaaaaaaa-1000', 'aaaaaaaaaaaa-02'].map(mkOld);
        const ours = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb-2', 'cccccccccccc-999', 'dddddddddddd'].map(mkOld);

        fs.writeFileSync(program, '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. HELLO.\n      * changed\n');
        await makeBuilder(spawn).build(exeRequest());

        for (const dir of foreign) expect(fs.existsSync(path.join(dir, 'kept.txt')), dir).toBe(true);
        expect(ours.filter((dir) => fs.existsSync(dir))).toHaveLength(Math.max(0, KEEP_ARTIFACT_DIRS - 2));
      });

      it.skipIf(process.platform === 'win32')('replaces a link at latest.json instead of writing through it', async () => {
        const victim = path.join(tmp, 'victim.txt');
        fs.writeFileSync(victim, 'untouched');
        const programRoot = path.join(artifactRoot, ENV, 'hello');
        fs.mkdirSync(programRoot, { recursive: true, mode: 0o700 });
        fs.symlinkSync(victim, path.join(programRoot, LATEST_POINTER_NAME));

        const result = await makeBuilder(fakeSpawn()).build(exeRequest());

        expect(result.success).toBe(true);
        expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
        expect(fs.lstatSync(path.join(programRoot, LATEST_POINTER_NAME)).isFile()).toBe(true);
      });

      it('leaves no temporary files behind, also when a write cannot be finished', async () => {
        const { artifactDir, programRoot } = await builtOnce(fakeSpawn());
        expect([...fs.readdirSync(artifactDir), ...fs.readdirSync(programRoot)].filter((name) => name.endsWith('.tmp'))).toEqual([]);

        // A directory where latest.json goes: the rename fails, the build is still good.
        fs.rmSync(path.join(programRoot, LATEST_POINTER_NAME));
        fs.mkdirSync(path.join(programRoot, LATEST_POINTER_NAME));
        const again = await makeBuilder(fakeSpawn()).build(exeRequest({ forceRebuild: true }));
        expect(again.success).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Cannot write .*latest\.json/));
        expect(fs.readdirSync(programRoot).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      });
    });
  });
});
