/**
 * Unit tests for single-file C/C++ compilation utilities.
 *
 * child_process.spawn is mocked for compiler invocations; staleness tests use
 * real temp files so mtime comparison is honest.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { EventEmitter } from 'events';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';

const spawnMock: Mock = vi.fn();

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: (...args: unknown[]) => spawnMock(...args)
}));

import {
  isCppSourceFile,
  dialectForSource,
  findCompiler,
  findAnyCompiler,
  getCompilerInfo,
  chooseOutputPath,
  getDefaultOutputPath,
  getManagedOutputPath,
  needsRecompile,
  compileSourceFile,
  prepareSourceBinary
} from '../src/utils/compile-utils.js';
import { CppDebugAdapter } from '../src/cpp-debug-adapter.js';
import type { AdapterDependencies } from '@debugmcp/shared';
import { commandNamed } from '../../../tests/test-utils/helpers/command-name.js';

function fakeProcess(exitCode: number, stderr = '', stdout = ''): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter } {
  const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  setImmediate(() => {
    if (stderr) {
      proc.stderr.emit('data', Buffer.from(stderr));
    }
    if (stdout) {
      proc.stdout.emit('data', Buffer.from(stdout));
    }
    proc.emit('exit', exitCode);
    // Real children emit 'close' after 'exit' once stdio drains
    proc.emit('close', exitCode);
  });
  return proc;
}

function erroringProcess(): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter } {
  const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  setImmediate(() => proc.emit('error', new Error('ENOENT')));
  return proc;
}

describe('compile-utils', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  describe('isCppSourceFile', () => {
    it.each(['main.c', 'main.cpp', 'main.cc', 'main.cxx'])('accepts %s', (name) => {
      expect(isCppSourceFile(name)).toBe(true);
    });

    it.each(['main.h', 'main.hpp', 'a.out', 'main.exe', 'main.rs', 'binary'])('rejects %s', (name) => {
      expect(isCppSourceFile(name)).toBe(false);
    });
  });

  describe('dialectForSource', () => {
    it('treats .c as C and everything else as C++', () => {
      expect(dialectForSource('foo.c')).toBe('c');
      expect(dialectForSource('foo.cpp')).toBe('cpp');
      expect(dialectForSource('foo.cc')).toBe('cpp');
      expect(dialectForSource('foo.cxx')).toBe('cpp');
    });
  });

  describe('findCompiler', () => {
    it('probes C++ candidates in order and returns the first that answers --version', async () => {
      spawnMock
        .mockImplementationOnce(() => fakeProcess(1))   // g++ missing
        .mockImplementationOnce(() => fakeProcess(0));  // clang++ works

      const result = await findCompiler('cpp');

      expect(result).toBe('clang++');
      expect(spawnMock.mock.calls[0][0]).toEqual(commandNamed('g++'));
      expect(spawnMock.mock.calls[1][0]).toEqual(commandNamed('clang++'));
      expect(spawnMock.mock.calls[0][1]).toEqual(['--version']);
    });

    it('probes C candidates for the c dialect', async () => {
      spawnMock.mockImplementationOnce(() => fakeProcess(0)); // gcc works

      const result = await findCompiler('c');

      expect(result).toBe('gcc');
      expect(spawnMock.mock.calls[0][0]).toEqual(commandNamed('gcc'));
    });

    it('returns null when no candidate answers', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1));

      await expect(findCompiler('cpp')).resolves.toBeNull();
    });

    it('treats a synchronously-throwing spawn as a missing candidate', async () => {
      spawnMock.mockImplementationOnce(() => {
        throw new Error('spawn EPERM');
      });
      spawnMock.mockImplementationOnce(() => fakeProcess(0));

      await expect(findCompiler('cpp')).resolves.toBe('clang++');
    });

    it('treats spawn errors (ENOENT) as a missing candidate', async () => {
      spawnMock.mockImplementationOnce(() => {
        // A real ENOENT spawn emits 'error' and never 'exit'
        const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit('error', new Error('ENOENT')));
        return proc;
      });
      spawnMock.mockImplementationOnce(() => fakeProcess(0));

      const result = await findCompiler('cpp');
      expect(result).toBe('clang++');
    });
  });

  describe('findAnyCompiler', () => {
    it('prefers C++ compilers over C compilers', async () => {
      // g++, clang++, c++ all missing; gcc present
      spawnMock
        .mockImplementationOnce(() => fakeProcess(1))
        .mockImplementationOnce(() => fakeProcess(1))
        .mockImplementationOnce(() => fakeProcess(1))
        .mockImplementationOnce(() => fakeProcess(0));

      await expect(findAnyCompiler()).resolves.toBe('gcc');
    });
  });

  describe('getCompilerInfo (issue #423)', () => {
    it('returns the discovered command and the first line of its --version output', async () => {
      spawnMock
        .mockImplementationOnce(() => fakeProcess(0))  // findAnyCompiler probe: g++ answers
        .mockImplementationOnce(() =>
          fakeProcess(0, '', 'g++ (MinGW-w64 x86_64-posix-seh) 13.2.0\nCopyright (C) 2023 Free Software Foundation\n')
        );

      await expect(getCompilerInfo()).resolves.toEqual({
        command: 'g++',
        version: 'g++ (MinGW-w64 x86_64-posix-seh) 13.2.0'
      });
    });

    it('returns null when no compiler is installed', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1)); // every candidate probe fails

      await expect(getCompilerInfo()).resolves.toBeNull();
    });

    it('returns a null version when the --version re-run fails after discovery', async () => {
      spawnMock
        .mockImplementationOnce(() => fakeProcess(0))    // probe succeeds
        .mockImplementationOnce(() => erroringProcess()); // version capture fails

      await expect(getCompilerInfo()).resolves.toEqual({ command: 'g++', version: null });
    });

    it('skips candidate discovery when the command is already known', async () => {
      spawnMock.mockImplementationOnce(() =>
        fakeProcess(0, '', 'clang++ version 17.0.1\n')
      );

      await expect(getCompilerInfo('clang++')).resolves.toEqual({
        command: 'clang++',
        version: 'clang++ version 17.0.1'
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls[0][0]).toEqual(commandNamed('clang++'));
    });

    it("still sees stdout that arrives between 'exit' and 'close' (stdio drain race)", async () => {
      spawnMock.mockImplementationOnce(() => {
        const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = vi.fn();
        setImmediate(() => {
          proc.emit('exit', 0);
          proc.stdout.emit('data', Buffer.from('g++ 13.2.0\n'));
          proc.emit('close', 0);
        });
        return proc;
      });

      await expect(getCompilerInfo('g++')).resolves.toEqual({ command: 'g++', version: 'g++ 13.2.0' });
    });

    it('kills a hung version capture after the guard timeout', async () => {
      vi.useFakeTimers();
      const kill = vi.fn();
      let proc!: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: typeof kill };
      spawnMock.mockImplementationOnce(() => {
        proc = new EventEmitter() as typeof proc;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = kill;
        return proc;
      });

      const pending = getCompilerInfo('g++');
      await vi.advanceTimersByTimeAsync(10_100);
      expect(kill).toHaveBeenCalled();
      proc.emit('close', null);
      await expect(pending).resolves.toEqual({ command: 'g++', version: null });
      vi.useRealTimers();
    });
  });

  // The cache next to the source is a shared place when the source sits in a directory everyone
  // can write to (a scratch file in /tmp): whoever creates `.debug-mcp` there first owns it.
  describe('chooseOutputPath', () => {
    let dir: string;
    const stateDir = (): string => path.join(dir, 'state');
    const choose = (source: string, extra: Partial<Parameters<typeof chooseOutputPath>[2]> = {}): string =>
      chooseOutputPath(source, process.platform, { statePath: (...segments) => path.join(stateDir(), ...segments), ...extra });

    beforeEach(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-output-'))); });
    afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

    it('uses .debug-mcp next to the source, creating it', async () => {
      const source = path.join(dir, 'hello.cpp');
      expect(choose(source)).toBe(getDefaultOutputPath(source, process.platform));
      expect((await fs.stat(path.join(dir, '.debug-mcp'))).isDirectory()).toBe(true);
    });

    it('builds in the private state directory when .debug-mcp is a link, and says why', async () => {
      const elsewhere = path.join(dir, 'elsewhere');
      await fs.mkdir(elsewhere);
      await fs.symlink(elsewhere, path.join(dir, '.debug-mcp'), 'junction');
      const warn = vi.fn();
      const source = path.join(dir, 'hello.cpp');

      const chosen = choose(source, { logger: { warn } });

      expect(path.dirname(path.dirname(chosen))).toBe(path.join(stateDir(), 'cpp'));
      expect(path.basename(path.dirname(chosen))).toMatch(/^[0-9a-f]{12}$/);
      expect(path.basename(chosen)).toBe(path.basename(getDefaultOutputPath(source, process.platform)));
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/\.debug-mcp.*link/);
      expect(await fs.readdir(elsewhere)).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')("builds in the private state directory when .debug-mcp belongs to another account", async () => {
      await fs.mkdir(path.join(dir, '.debug-mcp'));
      const source = path.join(dir, 'hello.cpp');
      const chosen = choose(source, { ownership: { uid: (process.getuid?.() ?? 0) + 1 } });
      expect(chosen.startsWith(path.join(stateDir(), 'cpp'))).toBe(true);
    });

    it.skipIf(process.platform === 'win32')('builds in the private state directory when everyone can write into .debug-mcp', async () => {
      await fs.mkdir(path.join(dir, '.debug-mcp'));
      await fs.chmod(path.join(dir, '.debug-mcp'), 0o777);
      expect(choose(path.join(dir, 'hello.cpp')).startsWith(path.join(stateDir(), 'cpp'))).toBe(true);
    });

    it('builds in the private state directory when the source directory cannot take a cache', () => {
      const source = path.join(dir, 'missing', 'hello.cpp');
      expect(choose(source).startsWith(path.join(stateDir(), 'cpp'))).toBe(true);
    });

    it('gives two source directories two places, and the same directory the same place', async () => {
      const a = choose(path.join(dir, 'missing-a', 'x.c'));
      const b = choose(path.join(dir, 'missing-b', 'x.c'));
      expect(a).not.toBe(b);
      expect(choose(path.join(dir, 'missing-a', 'x.c'))).toBe(a);
    });
  });

  describe('getDefaultOutputPath', () => {
    it('places the binary under .debug-mcp next to the source, with .exe on win32', () => {
      const src = path.join('C:', 'work', 'demo', 'hello.cpp');
      expect(getDefaultOutputPath(src, 'win32')).toBe(
        path.join('C:', 'work', 'demo', '.debug-mcp', 'hello.exe')
      );
      expect(getDefaultOutputPath(path.join('/tmp', 'x.c'), 'linux')).toBe(
        path.join('/tmp', '.debug-mcp', 'x')
      );
    });

    // `path.basename('...cpp', '.cpp')` is `..`: the output would be the source directory itself.
    it.each(['..cpp', '...cpp', '....c', 'name..cpp', 'name .cpp'])('never names the output outside .debug-mcp: %s', (file) => {
      for (const platform of ['linux', 'win32'] as const) {
        const out = getDefaultOutputPath(path.join('/work', file), platform);
        expect(path.dirname(out)).toBe(path.join('/work', '.debug-mcp'));
        expect(path.basename(out)).toBe(platform === 'win32' ? 'program.exe' : 'program');
      }
    });
  });

  describe('needsRecompile (real files)', () => {
    let tmpDir: string;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'compile-utils-test-'));
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('is true when the binary is missing', async () => {
      const src = path.join(tmpDir, 'a.cpp');
      await fs.writeFile(src, 'int main(){}');

      await expect(needsRecompile(src, path.join(tmpDir, 'missing'))).resolves.toBe(true);
    });

    it('is true when the source is newer than the binary', async () => {
      const src = path.join(tmpDir, 'a.cpp');
      const bin = path.join(tmpDir, 'a.bin');
      await fs.writeFile(bin, 'old');
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(bin, past, past);
      await fs.writeFile(src, 'int main(){}');

      await expect(needsRecompile(src, bin)).resolves.toBe(true);
    });

    it('is false when the binary is fresh', async () => {
      const src = path.join(tmpDir, 'a.cpp');
      const bin = path.join(tmpDir, 'a.bin');
      await fs.writeFile(src, 'int main(){}');
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(src, past, past);
      await fs.writeFile(bin, 'fresh');

      await expect(needsRecompile(src, bin)).resolves.toBe(false);
    });
  });

  describe('compileSourceFile', () => {
    let tmpDir: string;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'compile-utils-test-'));
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('invokes the compiler with -gdwarf-4 -O0 and returns the binary path', async () => {
      spawnMock
        .mockImplementationOnce(() => fakeProcess(0))  // g++ --version probe
        .mockImplementationOnce(() => fakeProcess(0)); // compile

      const src = path.join(tmpDir, 'hello.cpp');
      const out = path.join(tmpDir, '.debug-mcp', 'hello');
      await fs.writeFile(src, 'int main(){}');

      const result = await compileSourceFile({ sourcePath: src, outputPath: out });

      expect(result.success).toBe(true);
      expect(result.binaryPath).toBe(out);
      const compileCall = spawnMock.mock.calls[1];
      expect(compileCall[0]).toEqual(commandNamed('g++'));
      // -gdwarf-4, not -g: MinGW gcc 11+ defaults to DWARF-5, whose line
      // tables LLDB cannot read from PE-COFF — breakpoints report
      // "Resolved locations: 0". DWARF-4 works on every platform.
      expect(compileCall[1]).toEqual(['-gdwarf-4', '-O0', '-o', out, src]);
    });

    it('fails with the sanitized stderr tail when compilation errors', async () => {
      const lines = Array.from({ length: 80 }, (_, i) => `error line ${i}`).join('\n');
      spawnMock
        .mockImplementationOnce(() => fakeProcess(0))          // probe
        .mockImplementationOnce(() => fakeProcess(1, lines));  // compile fails

      const src = path.join(tmpDir, 'bad.cpp');
      await fs.writeFile(src, 'int main(){');

      const result = await compileSourceFile({
        sourcePath: src,
        outputPath: path.join(tmpDir, '.debug-mcp', 'bad')
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('error line 79'); // tail survives
      expect(result.error).not.toContain('error line 0'); // head capped
    });

    it('fails when the compiler process itself errors (ENOENT mid-compile)', async () => {
      spawnMock.mockImplementationOnce(() => fakeProcess(0)); // probe
      spawnMock.mockImplementationOnce(() => {
        // Compile spawn emits 'error' and never 'exit'
        const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit('error', new Error('ENOENT')));
        return proc;
      });

      const src = path.join(tmpDir, 'y.cpp');
      await fs.writeFile(src, 'int main(){}');

      const result = await compileSourceFile({
        sourcePath: src,
        outputPath: path.join(tmpDir, '.debug-mcp', 'y')
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Failed to run g\+\+/);
    });

    it('fails cleanly when no compiler is available', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1));

      const src = path.join(tmpDir, 'x.c');
      await fs.writeFile(src, 'int main(){}');

      const result = await compileSourceFile({
        sourcePath: src,
        outputPath: path.join(tmpDir, '.debug-mcp', 'x')
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no c compiler found/i);
    });
  });

  describe('prepareSourceBinary', () => {
    let tmpDir: string;
    let sourcePath: string;
    let outputPath: string;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-artifact-test-'));
      sourcePath = path.join(tmpDir, 'hello.cpp');
      outputPath = getDefaultOutputPath(sourcePath, 'win32');
      // Closed to other accounts, as chooseOutputPath creates it: what is in it is reused and run.
      await fs.mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      await fs.writeFile(sourcePath, 'int main(){}');
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('does not reuse something at the output path that is not a plain file', async () => {
      // A directory (or a link to one) where the binary would be, with a record that matches.
      await fs.mkdir(outputPath);
      await fs.writeFile(`${outputPath}.build.json`, JSON.stringify({ version: 1, platform: 'win32', arch: process.arch, container: false, sourcePath }));
      const compile = vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
        await fs.writeFile(stagedPath, 'new binary');
        return { success: true, binaryPath: stagedPath };
      });

      const result = await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile });

      expect(compile).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ success: true, compiled: true });
      expect(result.binaryPath).not.toBe(outputPath);
      expect((await fs.lstat(result.binaryPath ?? '')).isFile()).toBe(true);
    });

    it.skipIf(process.platform === 'win32')('replaces a link at the build record instead of writing through it', async () => {
      const victim = path.join(tmpDir, 'victim.txt');
      await fs.writeFile(victim, 'untouched');
      await fs.symlink(victim, `${outputPath}.build.json`);
      const compile = vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
        await fs.writeFile(stagedPath, 'binary');
        return { success: true, binaryPath: stagedPath };
      });

      await prepareSourceBinary({ sourcePath, outputPath, platform: 'linux', container: false, compile });

      expect(await fs.readFile(victim, 'utf8')).toBe('untouched');
      expect((await fs.lstat(`${outputPath}.build.json`)).isFile()).toBe(true);
    });

    it('compiles to staging before replacing the deterministic output', async () => {
      await fs.writeFile(outputPath, 'old binary');
      const compile = vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
        expect(stagedPath).not.toBe(outputPath);
        expect(stagedPath).toMatch(/\.exe\.tmp$/);
        await fs.writeFile(stagedPath, 'new binary');
        return { success: true, binaryPath: stagedPath };
      });

      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'win32',
        compile
      });

      expect(result).toMatchObject({ success: true, binaryPath: outputPath, compiled: true });
      expect(result.binaryPath).not.toMatch(/\.tmp$/);
      await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe('new binary');
    });

    it('retains and launches a managed version when the Windows output is locked', async () => {
      await fs.writeFile(outputPath, 'running binary');
      const compile = vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
        await fs.writeFile(stagedPath, 'rebuilt binary');
        return { success: true, binaryPath: stagedPath };
      });
      // A running debuggee makes MoveFileEx over the canonical exe fail; the
      // canonical must never be unlinked as a workaround, or a rename failure
      // after that would lose the last good build.
      const unlinked: string[] = [];
      const logger = { warn: vi.fn() };
      const lockedFileSystem = {
        mkdir: fs.mkdir.bind(fs),
        readdir: fs.readdir.bind(fs),
        rename: async (from: string, to: string) => {
          if (to === outputPath) {
            throw Object.assign(new Error('locked'), { code: 'EPERM' });
          }
          return fs.rename(from, to);
        },
        stat: fs.stat.bind(fs),
        unlink: async (filePath: string) => {
          unlinked.push(filePath);
          return fs.unlink(filePath);
        }
      };

      const rebuilt = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'win32',
        logger,
        compile,
        fileSystem: lockedFileSystem
      });

      expect(rebuilt.success).toBe(true);
      expect(rebuilt.binaryPath).toMatch(/hello\.debug-mcp-.+\.exe$/);
      expect(unlinked).not.toContain(outputPath);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('EPERM'));
      await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe('running binary');
      await expect(fs.readFile(rebuilt.binaryPath!, 'utf8')).resolves.toBe('rebuilt binary');

      const reuseCompile = vi.fn();
      const reused = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: false,
        platform: 'win32',
        compile: reuseCompile,
        fileSystem: lockedFileSystem
      });
      expect(reuseCompile).not.toHaveBeenCalled();
      expect(reused).toMatchObject({
        success: true,
        binaryPath: rebuilt.binaryPath,
        compiled: false
      });
    });

    // Issue #1035: a host-built binary under .debug-mcp was reused by the Docker
    // server over the same bind mount (same path, same name on Linux/macOS), and
    // every breakpoint stayed unbound — the DWARF names the host's paths. Reuse
    // was decided by file times alone; a build record beside the output now says
    // which environment produced it.
    describe('the build record (issue #1035)', () => {
      const compileWith = (identity: { compiler?: string; compilerVersion?: string }) =>
        vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
          await fs.writeFile(stagedPath, 'binary');
          return { success: true, binaryPath: stagedPath, ...identity, args: ['-gdwarf-4', '-O0'] };
        });
      const recordPath = () => `${outputPath}.build.json`;

      it('writes the record after a compile and reuses the binary while the environment matches', async () => {
        const compile = compileWith({ compiler: 'g++', compilerVersion: 'g++ (GCC) 13.2.0' });
        const first = await prepareSourceBinary({
          sourcePath, outputPath, platform: 'win32', container: false, compile
        });
        expect(first).toMatchObject({ success: true, compiled: true });
        const record = JSON.parse(await fs.readFile(recordPath(), 'utf8'));
        expect(record).toMatchObject({
          version: 1, compiler: 'g++', compilerVersion: 'g++ (GCC) 13.2.0', args: ['-gdwarf-4', '-O0'],
          platform: 'win32', container: false, sourcePath
        });
        expect(typeof record.arch).toBe('string');

        const describeCompiler = vi.fn(async () => ({ command: 'g++', version: 'g++ (GCC) 13.2.0' }));
        const reused = await prepareSourceBinary({
          sourcePath, outputPath, platform: 'win32', container: false, compile, describeCompiler
        });
        expect(reused).toMatchObject({ success: true, compiled: false, binaryPath: outputPath });
        expect(compile).toHaveBeenCalledTimes(1);
        expect(describeCompiler).toHaveBeenCalledTimes(1);
      });

      it('recompiles when the record names another environment: the container flag, the compiler, the source path', async () => {
        const compile = compileWith({ compiler: 'g++', compilerVersion: 'g++ (GCC) 13.2.0' });
        await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile });

        // The same folder seen from the container (issue #1035's case).
        const inContainer = await prepareSourceBinary({
          sourcePath, outputPath, platform: 'win32', container: true, compile,
          describeCompiler: async () => ({ command: 'g++', version: 'g++ (GCC) 13.2.0' })
        });
        expect(inContainer).toMatchObject({ success: true, compiled: true });
        expect(JSON.parse(await fs.readFile(recordPath(), 'utf8')).container).toBe(true);

        // Another compiler on the same host.
        const otherCompiler = await prepareSourceBinary({
          sourcePath, outputPath, platform: 'win32', container: true, compile,
          describeCompiler: async () => ({ command: 'clang++', version: 'clang version 18.1.0' })
        });
        expect(otherCompiler).toMatchObject({ success: true, compiled: true });

        // The record names the source as compiled; a different path is another build.
        const record = JSON.parse(await fs.readFile(recordPath(), 'utf8'));
        await fs.writeFile(recordPath(), JSON.stringify({ ...record, sourcePath: '/home/ubuntu/proj/hello.cpp' }));
        const otherSource = await prepareSourceBinary({
          sourcePath, outputPath, platform: 'win32', container: true, compile,
          describeCompiler: async () => ({ command: 'clang++', version: 'clang version 18.1.0' })
        });
        expect(otherSource).toMatchObject({ success: true, compiled: true });
        expect(compile).toHaveBeenCalledTimes(4);
      });

      it('recompiles a binary that carries no record (built before records existed), once', async () => {
        await fs.writeFile(outputPath, 'old binary');
        const compile = compileWith({ compiler: 'g++', compilerVersion: 'g++ (GCC) 13.2.0' });
        const describeCompiler = vi.fn(async () => ({ command: 'g++', version: 'g++ (GCC) 13.2.0' }));

        const rebuilt = await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile, describeCompiler });
        expect(rebuilt).toMatchObject({ success: true, compiled: true });
        const reused = await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile, describeCompiler });
        expect(reused).toMatchObject({ success: true, compiled: false });
        expect(compile).toHaveBeenCalledTimes(1);
      });

      it('compares the compiler only when the record names one, and never probes otherwise', async () => {
        const compile = compileWith({});
        await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile });
        const describeCompiler = vi.fn(async () => ({ command: 'g++', version: 'g++ (GCC) 13.2.0' }));

        const reused = await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile, describeCompiler });
        expect(reused).toMatchObject({ success: true, compiled: false });
        expect(describeCompiler).not.toHaveBeenCalled();
      });

      // Issue #1041: on Linux/macOS the main binary has no extension, so the
      // managed-sibling check accepted any `<name>.debug-mcp-*` file — a
      // compiler's half-written `.tmp` staging file, or a Windows host's `.exe`
      // copy over a bind mount — and the newest of those won the reuse.
      it('never picks a .tmp or .exe sibling as the POSIX output (issue #1041)', async () => {
        const posixOutput = getDefaultOutputPath(sourcePath, 'linux');
        const environment = { version: 1, platform: 'linux', arch: process.arch, container: false, sourcePath };
        await fs.writeFile(posixOutput, 'binary');
        await fs.writeFile(`${posixOutput}.build.json`, JSON.stringify(environment));
        const future = new Date(Date.now() + 10_000);
        for (const sibling of [`${getManagedOutputPath(posixOutput, 'crashed')}.tmp`, `${getManagedOutputPath(posixOutput, 'host')}.exe`]) {
          await fs.writeFile(sibling, 'not a build');
          await fs.utimes(sibling, future, future);
        }
        const old = new Date(Date.now() - 10_000);
        await fs.utimes(sourcePath, old, old);

        const compile = vi.fn();
        const result = await prepareSourceBinary({ sourcePath, outputPath: posixOutput, platform: 'linux', container: false, compile });

        expect(compile).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: true, compiled: false, binaryPath: posixOutput });
      });

      it('still rebuilds on a newer source, and forceRebuild still rebuilds a matching record', async () => {
        const compile = compileWith({ compiler: 'g++', compilerVersion: 'g++ (GCC) 13.2.0' });
        const describeCompiler = async () => ({ command: 'g++', version: 'g++ (GCC) 13.2.0' });
        await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile, describeCompiler });

        const future = new Date(Date.now() + 60_000);
        await fs.utimes(sourcePath, future, future);
        const newer = await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile, describeCompiler });
        expect(newer).toMatchObject({ success: true, compiled: true });

        const forced = await prepareSourceBinary({ sourcePath, outputPath, platform: 'win32', container: false, compile, describeCompiler, forceRebuild: true });
        expect(forced).toMatchObject({ success: true, compiled: true });
        expect(compile).toHaveBeenCalledTimes(3);
      });
    });

    it('reports a failed output-directory creation instead of throwing', async () => {
      const compile = vi.fn();
      const readOnlyFileSystem = {
        mkdir: vi.fn(async () => Promise.reject(Object.assign(new Error('read-only'), { code: 'EACCES' }))),
        readdir: fs.readdir.bind(fs),
        rename: fs.rename.bind(fs),
        stat: fs.stat.bind(fs),
        unlink: fs.unlink.bind(fs)
      };

      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'linux',
        compile,
        fileSystem: readOnlyFileSystem
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Could not create output directory .*read-only/);
      expect(compile).not.toHaveBeenCalled();
    });

    it('leaves the previous artifact intact when compilation fails', async () => {
      await fs.writeFile(outputPath, 'last good binary');
      const failed = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'win32',
        compile: vi.fn(async () => ({ success: false, error: 'redacted compiler error' }))
      });

      expect(failed).toEqual({ success: false, error: 'redacted compiler error' });
      await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe('last good binary');
    });

    it('removes older managed artifacts after a successful deterministic rebuild', async () => {
      const olderManagedPath = getManagedOutputPath(outputPath, 'older');
      await fs.writeFile(olderManagedPath, 'obsolete');
      const old = new Date(Date.now() - 120_000);
      await fs.utimes(olderManagedPath, old, old);
      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'win32',
        compile: vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
          await fs.writeFile(stagedPath, 'new binary');
          return { success: true, binaryPath: stagedPath };
        })
      });

      expect(result.binaryPath).toBe(outputPath);
      await expect(fs.stat(olderManagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does not invalidate a successful build when stale-artifact cleanup fails', async () => {
      await fs.writeFile(outputPath, 'running binary');
      const olderManagedPath = getManagedOutputPath(outputPath, 'older');
      await fs.writeFile(olderManagedPath, 'obsolete but locked');
      const old = new Date(Date.now() - 120_000);
      await fs.utimes(olderManagedPath, old, old);
      const cleanupFailures = new Set([outputPath, olderManagedPath]);
      const logger = { debug: vi.fn() };
      const lockedFileSystem = {
        mkdir: fs.mkdir.bind(fs),
        readdir: fs.readdir.bind(fs),
        rename: fs.rename.bind(fs),
        stat: fs.stat.bind(fs),
        unlink: async (filePath: string) => {
          if (cleanupFailures.has(filePath)) {
            return Promise.reject('locked');
          }
          return fs.unlink(filePath);
        }
      };

      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'win32',
        logger,
        compile: vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
          await fs.writeFile(stagedPath, 'new binary');
          return { success: true, binaryPath: stagedPath };
        }),
        fileSystem: lockedFileSystem
      });

      expect(result.success).toBe(true);
      await expect(fs.stat(result.binaryPath!)).resolves.toBeDefined();
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('locked'));
    });

    it('tolerates artifact enumeration failures before and after a successful build', async () => {
      const unavailableFileSystem = {
        mkdir: fs.mkdir.bind(fs),
        readdir: vi.fn(async () => Promise.reject(new Error('enumeration unavailable'))),
        rename: fs.rename.bind(fs),
        stat: fs.stat.bind(fs),
        unlink: fs.unlink.bind(fs)
      };

      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'linux',
        compile: vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
          await fs.writeFile(stagedPath, 'new binary');
          return { success: true, binaryPath: stagedPath };
        }),
        fileSystem: unavailableFileSystem
      });

      expect(result).toMatchObject({ success: true, binaryPath: outputPath, compiled: true });
      expect(unavailableFileSystem.readdir).toHaveBeenCalledTimes(2);
    });

    it('never launches the temporary artifact when both final renames fail', async () => {
      const logger = { warn: vi.fn() };
      const renameFailureFileSystem = {
        mkdir: fs.mkdir.bind(fs),
        readdir: fs.readdir.bind(fs),
        rename: vi.fn(async () => Promise.reject('rename denied')),
        stat: fs.stat.bind(fs),
        unlink: fs.unlink.bind(fs)
      };

      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'linux',
        logger,
        compile: vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
          await fs.writeFile(stagedPath, 'new binary');
          return { success: true, binaryPath: stagedPath };
        }),
        fileSystem: renameFailureFileSystem
      });

      expect(result.success).toBe(false);
      expect(result.binaryPath).toBeUndefined();
      expect(result.error).toContain('Could not finalize compiled artifact');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('rename denied'));
      const names = await fs.readdir(path.dirname(outputPath));
      expect(names.some((name) => name.endsWith('.tmp'))).toBe(false);
    });

    it('ignores a newer partial temporary artifact left by a crashed compiler', async () => {
      const partialPath = `${getManagedOutputPath(outputPath, 'crashed')}.tmp`;
      await fs.writeFile(partialPath, 'partial executable');
      const old = new Date(Date.now() - 120_000);
      await fs.utimes(sourcePath, old, old);
      const compile = vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
        await fs.writeFile(stagedPath, 'complete executable');
        return { success: true, binaryPath: stagedPath };
      });

      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: false,
        platform: 'win32',
        compile
      });

      expect(compile).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ success: true, binaryPath: outputPath, compiled: true });
      await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe('complete executable');
    });

    it('does not delete a recent managed artifact from a concurrent rebuild', async () => {
      const concurrentPath = getManagedOutputPath(outputPath, 'concurrent');
      await fs.writeFile(concurrentPath, 'other completed rebuild');

      const result = await prepareSourceBinary({
        sourcePath,
        outputPath,
        forceRebuild: true,
        platform: 'win32',
        compile: vi.fn(async ({ outputPath: stagedPath }: { outputPath: string }) => {
          await fs.writeFile(stagedPath, 'this rebuild');
          return { success: true, binaryPath: stagedPath };
        })
      });

      expect(result.success).toBe(true);
      await expect(fs.readFile(concurrentPath, 'utf8')).resolves.toBe('other completed rebuild');
    });

    it('uses the default selection options when the canonical artifact is fresh', async () => {
      await fs.writeFile(outputPath, 'fresh binary');
      const future = new Date(Date.now() + 10_000);
      await fs.utimes(outputPath, future, future);
      // A record from this environment (issue #1035), naming no compiler, so
      // the defaults are what decide the reuse and nothing is probed.
      await fs.writeFile(`${outputPath}.build.json`, JSON.stringify({
        version: 1, platform: process.platform, arch: process.arch,
        container: process.env.MCP_CONTAINER === 'true', sourcePath
      }));

      const result = await prepareSourceBinary({ sourcePath, outputPath });

      expect(result).toEqual({
        success: true,
        binaryPath: outputPath,
        compiled: false
      });
    });

    it('does not leave an empty .debug-mcp directory when prepareSourceBinary fails with no compiler (#1524)', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1));
      const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-no-compiler-'));
      try {
        const freshSource = path.join(freshDir, 'hello.cpp');
        const freshOutput = getDefaultOutputPath(freshSource, 'linux');
        await fs.writeFile(freshSource, 'int main(){}');

        const result = await prepareSourceBinary({
          sourcePath: freshSource,
          outputPath: freshOutput,
          platform: 'linux'
        });

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/no c\+\+ compiler found/i);
        await expect(fs.lstat(path.join(freshDir, '.debug-mcp'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await fs.rm(freshDir, { recursive: true, force: true });
      }
    });

    it('does not leave an empty .debug-mcp directory on a refused source launch with no compiler (#1524)', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1));
      const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-launch-no-compiler-'));
      try {
        const freshSource = path.join(freshDir, 'hello.cpp');
        await fs.writeFile(freshSource, 'int main(){}');

        const adapter = new CppDebugAdapter({
          fileSystem: {} as AdapterDependencies['fileSystem'],
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as AdapterDependencies['logger'],
          environment: {
            get: () => undefined,
            getAll: () => ({}),
            getCurrentWorkingDirectory: () => freshDir
          } as unknown as AdapterDependencies['environment']
        });

        await expect(adapter.transformLaunchConfig({ program: freshSource } as never))
          .rejects.toThrow(/no c\+\+ compiler found/i);
        await expect(fs.lstat(path.join(freshDir, '.debug-mcp'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await fs.rm(freshDir, { recursive: true, force: true });
      }
    });

    it('preserves a pre-existing .debug-mcp directory when a source launch fails (#1524)', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1));
      const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-launch-existing-dir-'));
      try {
        const freshSource = path.join(freshDir, 'hello.cpp');
        const existingCacheDir = path.join(freshDir, '.debug-mcp');
        await fs.writeFile(freshSource, 'int main(){}');
        await fs.mkdir(existingCacheDir, { mode: 0o700 });

        const adapter = new CppDebugAdapter({
          fileSystem: {} as AdapterDependencies['fileSystem'],
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as AdapterDependencies['logger'],
          environment: {
            get: () => undefined,
            getAll: () => ({}),
            getCurrentWorkingDirectory: () => freshDir
          } as unknown as AdapterDependencies['environment']
        });

        await expect(adapter.transformLaunchConfig({ program: freshSource } as never))
          .rejects.toThrow(/no c\+\+ compiler found/i);
        expect((await fs.lstat(existingCacheDir)).isDirectory()).toBe(true);
      } finally {
        await fs.rm(freshDir, { recursive: true, force: true });
      }
    });

    it('preserves a pre-existing populated .debug-mcp directory when a source launch fails (#1524)', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1));
      const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-launch-populated-dir-'));
      try {
        const freshSource = path.join(freshDir, 'hello.cpp');
        const existingCacheDir = path.join(freshDir, '.debug-mcp');
        const sentinel = path.join(existingCacheDir, 'keep.txt');
        await fs.writeFile(freshSource, 'int main(){}');
        await fs.mkdir(existingCacheDir, { mode: 0o700 });
        await fs.writeFile(sentinel, 'existing');

        const adapter = new CppDebugAdapter({
          fileSystem: {} as AdapterDependencies['fileSystem'],
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as AdapterDependencies['logger'],
          environment: {
            get: () => undefined,
            getAll: () => ({}),
            getCurrentWorkingDirectory: () => freshDir
          } as unknown as AdapterDependencies['environment']
        });

        await expect(adapter.transformLaunchConfig({ program: freshSource } as never))
          .rejects.toThrow(/no c\+\+ compiler found/i);
        await expect(fs.readFile(sentinel, 'utf8')).resolves.toBe('existing');
      } finally {
        await fs.rm(freshDir, { recursive: true, force: true });
      }
    });

    it('reuses a cached binary through CppDebugAdapter without a compiler (#1524)', async () => {
      spawnMock.mockImplementation(() => fakeProcess(1));
      const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-launch-cache-reuse-'));
      try {
        const freshSource = path.join(freshDir, 'hello.cpp');
        const freshOutput = getDefaultOutputPath(freshSource, process.platform);
        const cacheDir = path.dirname(freshOutput);
        await fs.writeFile(freshSource, 'int main(){}');
        await fs.mkdir(cacheDir, { mode: 0o700 });
        await fs.writeFile(freshOutput, 'cached binary');
        const future = new Date(Date.now() + 10_000);
        await fs.utimes(freshOutput, future, future);
        await fs.writeFile(`${freshOutput}.build.json`, JSON.stringify({
          version: 1,
          platform: process.platform,
          arch: process.arch,
          container: process.env.MCP_CONTAINER === 'true',
          sourcePath: freshSource
        }));

        const adapter = new CppDebugAdapter({
          fileSystem: {} as AdapterDependencies['fileSystem'],
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as AdapterDependencies['logger'],
          environment: {
            get: () => undefined,
            getAll: () => ({}),
            getCurrentWorkingDirectory: () => freshDir
          } as unknown as AdapterDependencies['environment']
        });

        const launched = await adapter.transformLaunchConfig({ program: freshSource } as never);
        expect(launched.program).toBe(freshOutput);
      } finally {
        await fs.rm(freshDir, { recursive: true, force: true });
      }
    });

    it('does not break a sibling compile when another source in the same directory fails (#1524)', async () => {
      const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-concurrent-'));
      try {
        const sourceA = path.join(sharedDir, 'a.cpp');
        const sourceB = path.join(sharedDir, 'b.cpp');
        const outputA = getDefaultOutputPath(sourceA, 'linux');
        const outputB = getDefaultOutputPath(sourceB, 'linux');
        await fs.writeFile(sourceA, 'int main(){');
        await fs.writeFile(sourceB, 'int main(){}');

        // Deterministic barrier: A enters compile first (after creating .debug-mcp),
        // B enters compile (after its mkdir) and waits before writing its staged file,
        // A returns a compile failure, then B resumes and writes its staged binary.
        let aEntered!: () => void;
        let bEntered!: () => void;
        let releaseB!: () => void;
        const waitAEntered = new Promise<void>((r) => { aEntered = r; });
        const waitBEntered = new Promise<void>((r) => { bEntered = r; });
        const waitReleaseB = new Promise<void>((r) => { releaseB = r; });

        const runA = prepareSourceBinary({
          sourcePath: sourceA,
          outputPath: outputA,
          platform: 'linux',
          compile: async () => {
            aEntered();
            await waitBEntered;
            return { success: false, error: 'syntax error in a.cpp' };
          }
        });

        await waitAEntered;

        const runB = prepareSourceBinary({
          sourcePath: sourceB,
          outputPath: outputB,
          platform: 'linux',
          compile: async ({ outputPath: stagedPath }) => {
            bEntered();
            await waitReleaseB;
            await fs.writeFile(stagedPath, 'compiled b');
            return { success: true, binaryPath: stagedPath };
          }
        });

        const resultA = await runA;
        expect(resultA).toEqual({ success: false, error: 'syntax error in a.cpp' });

        releaseB();
        const resultB = await runB;
        expect(resultB).toMatchObject({ success: true, binaryPath: outputB, compiled: true });
        await expect(fs.readFile(outputB, 'utf8')).resolves.toBe('compiled b');
      } finally {
        await fs.rm(sharedDir, { recursive: true, force: true });
      }
    });
  });
});
