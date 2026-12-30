/**
 * Unit tests for GenericAdapterManager
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import {
  GenericAdapterManager,
  RECENT_STDERR_LINES,
  RECENT_STDERR_LINE_CHARS
} from '../../../src/proxy/dap-proxy-adapter-manager.js';
import type { AdapterStdioSource } from '../../../src/proxy/dap-proxy-adapter-manager.js';
import type { IProcessSpawner, ILogger, IFileSystem } from '../../../src/proxy/dap-proxy-interfaces.js';
import type { Mock } from 'vitest';
import { createMockFileSystem } from '../../test-utils/mocks/dap-proxy-doubles.js';

function createMockLogger(): ILogger {
  return {
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn()
  };
}

function createMockProcess(pid = 12345) {
  const proc = new EventEmitter() as any;
  proc.pid = pid;
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = vi.fn();
  proc.unref = vi.fn();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  return proc;
}

describe('GenericAdapterManager', () => {
  let manager: GenericAdapterManager;
  let logger: ILogger;
  let fileSystem: IFileSystem;
  let spawner: IProcessSpawner;
  let mockProcess: any;

  beforeEach(() => {
    logger = createMockLogger();
    fileSystem = createMockFileSystem();
    mockProcess = createMockProcess();
    spawner = { spawn: vi.fn().mockReturnValue(mockProcess) };
    manager = new GenericAdapterManager(spawner, logger, fileSystem);
  });

  describe('ensureLogDirectory', () => {
    it('creates the log directory', async () => {
      await manager.ensureLogDirectory('/logs/test');
      expect(fileSystem.ensureDir).toHaveBeenCalledWith('/logs/test');
    });

    it('throws on failure with clear message', async () => {
      (fileSystem.ensureDir as any).mockRejectedValue(new Error('EACCES'));
      await expect(manager.ensureLogDirectory('/logs/test'))
        .rejects.toThrow('Failed to create adapter log directory: EACCES');
    });
  });

  describe('spawn', () => {
    it('spawns adapter process and returns pid', async () => {
      const result = await manager.spawn({
        command: 'python',
        args: ['-m', 'debugpy.adapter'],
        logDir: '/logs'
      });

      expect(result.pid).toBe(12345);
      expect(result.process).toBe(mockProcess);
      expect(spawner.spawn).toHaveBeenCalledWith(
        'python',
        ['-m', 'debugpy.adapter'],
        expect.objectContaining({ windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      );
    });

    // detached is the POSIX process group shutdown() signals (-pid). On win32
    // the same flag is DETACHED_PROCESS — no console — which costs Delve 2–3 s
    // per process it creates and turned a 1 s launch into 8–13 s (issue #889);
    // the win32 tree-kill is taskkill /T and needs no group.
    it('spawns the adapter detached (its own process group) off win32', async () => {
      const posix = new GenericAdapterManager(spawner, logger, fileSystem, 'linux');
      await posix.spawn({ command: 'dlv', args: ['dap'], logDir: '/logs' });
      expect(spawner.spawn).toHaveBeenCalledWith('dlv', ['dap'], expect.objectContaining({ detached: true, windowsHide: true }));
    });

    it('does not detach the adapter on win32 (issue #889)', async () => {
      const win32 = new GenericAdapterManager(spawner, logger, fileSystem, 'win32');
      await win32.spawn({ command: 'dlv', args: ['dap'], logDir: '/logs' });
      expect(spawner.spawn).toHaveBeenCalledWith('dlv', ['dap'], expect.objectContaining({ detached: false, windowsHide: true }));
    });

    it('sets cwd when provided', async () => {
      await manager.spawn({
        command: 'dlv',
        args: ['dap'],
        logDir: '/logs',
        cwd: '/workspace'
      });

      expect(spawner.spawn).toHaveBeenCalledWith(
        'dlv',
        ['dap'],
        expect.objectContaining({ cwd: '/workspace' })
      );
    });

    it('throws when spawn returns no pid', async () => {
      (spawner.spawn as any).mockReturnValue({ pid: undefined });

      await expect(manager.spawn({
        command: 'bad-cmd',
        args: [],
        logDir: '/logs'
      })).rejects.toThrow('Failed to spawn adapter process or get PID');
    });

    it('handles unref errors gracefully', async () => {
      mockProcess.unref.mockImplementation(() => { throw new Error('unref failed'); });

      // Should not throw
      const result = await manager.spawn({
        command: 'python',
        args: [],
        logDir: '/logs'
      });
      expect(result.pid).toBe(12345);
    });

    it('captures stderr output', async () => {
      await manager.spawn({
        command: 'python',
        args: [],
        logDir: '/logs'
      });

      mockProcess.stderr.emit('data', Buffer.from('warning: something\n'));
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('STDERR'),
        // Not exact match - just that it was called
      );
    });

    it('does not log adapter env values verbatim in the spawn configuration', async () => {
      await manager.spawn({
        command: 'node',
        args: ['adapter.js'],
        logDir: '/logs',
        env: {
          NODE_OPTIONS: '--require /tmp/hook.js ghp_0123456789abcdefghij0123456789',
          PATH: '/usr/bin'
        }
      });

      const allInfoText = (logger.info as any).mock.calls
        .map((call: unknown[]) => JSON.stringify(call))
        .join('\n');
      expect(allInfoText).not.toContain('ghp_0123456789abcdefghij0123456789');
    });
  });

  describe('stderr sanitization (issue #153)', () => {
    const REDACTED = '[REDACTED — line contained sensitive data]';

    const errorText = () => (logger.error as any).mock.calls
      .map((call: unknown[]) => call.map(String).join(' '))
      .join('\n');

    beforeEach(async () => {
      await manager.spawn({ command: 'python', args: [], logDir: '/logs' });
    });

    it('redacts a secret-bearing stderr line', () => {
      mockProcess.stderr.emit('data', Buffer.from('GITHUB_PAT=github_pat_supersecret1234567890\n'));

      expect(errorText()).toContain(REDACTED);
      expect(errorText()).not.toContain('github_pat_supersecret1234567890');
    });

    it('redacts a secret that straddles a chunk boundary', () => {
      mockProcess.stderr.emit('data', Buffer.from('GITHUB_PAT=github_pat_supersecret'));
      mockProcess.stderr.emit('data', Buffer.from('tail1234567890\n'));

      expect(errorText()).toContain(REDACTED);
      expect(errorText()).not.toContain('supersecret');
      expect(errorText()).not.toContain('tail1234567890');
    });

    it('sanitizes multi-line chunks per line, logging each line separately', () => {
      mockProcess.stderr.emit(
        'data',
        Buffer.from('starting up\nAPI_KEY=zzz-secret-value\nready\n')
      );

      expect(logger.error).toHaveBeenCalledWith('[AdapterManager STDERR] starting up');
      expect(logger.error).toHaveBeenCalledWith(`[AdapterManager STDERR] ${REDACTED}`);
      expect(logger.error).toHaveBeenCalledWith('[AdapterManager STDERR] ready');
      expect(errorText()).not.toContain('zzz-secret-value');
    });

    it('flushes a trailing partial line on stream end, not process exit', () => {
      mockProcess.stderr.emit('data', Buffer.from('no newline yet'));
      mockProcess.emit('exit', 0, null);
      expect(errorText()).not.toContain('no newline yet');

      mockProcess.stderr.emit('end');
      expect(logger.error).toHaveBeenCalledWith('[AdapterManager STDERR] no newline yet');
    });

    it('sanitizes the flushed trailing partial line', () => {
      mockProcess.stderr.emit('data', Buffer.from('SECRET_TOKEN=abcdef123456'));
      mockProcess.stderr.emit('end');

      expect(errorText()).toContain(REDACTED);
      expect(errorText()).not.toContain('abcdef123456');
    });

    it('does not double-log the flush when end is followed by close', () => {
      mockProcess.stderr.emit('data', Buffer.from('partial line'));
      mockProcess.stderr.emit('end');
      mockProcess.stderr.emit('close');

      const matches = (logger.error as any).mock.calls
        .filter((call: unknown[]) => String(call[0]).includes('partial line'));
      expect(matches).toHaveLength(1);
    });

    it('drains stdout through the same sanitized path at debug level', () => {
      mockProcess.stdout.emit('data', Buffer.from('diag line\nMY_PWD=hunter2\n'));

      expect(logger.debug).toHaveBeenCalledWith('[AdapterManager STDOUT] diag line');
      expect(logger.debug).toHaveBeenCalledWith(`[AdapterManager STDOUT] ${REDACTED}`);
      const debugText = (logger.debug as any).mock.calls
        .map((call: unknown[]) => call.map(String).join(' '))
        .join('\n');
      expect(debugText).not.toContain('hunter2');
    });
  });

  describe('stdio forwarding to onStdioLine (issue #222)', () => {
    const REDACTED = '[REDACTED — line contained sensitive data]';
    let onStdioLine: Mock<(source: AdapterStdioSource, line: string) => void>;

    beforeEach(async () => {
      onStdioLine = vi.fn<(source: AdapterStdioSource, line: string) => void>();
      await manager.spawn({ command: 'rdbg', args: ['--open'], logDir: '/logs', onStdioLine });
    });

    it('forwards stdout lines to the callback and still logs them', () => {
      mockProcess.stdout.emit('data', Buffer.from('6: Fizz\n'));

      expect(onStdioLine).toHaveBeenCalledWith('stdout', '6: Fizz');
      expect(logger.debug).toHaveBeenCalledWith('[AdapterManager STDOUT] 6: Fizz');
    });

    it('forwards stderr lines to the callback and still logs them at error level', () => {
      mockProcess.stderr.emit('data', Buffer.from('some warning\n'));

      expect(onStdioLine).toHaveBeenCalledWith('stderr', 'some warning');
      expect(logger.error).toHaveBeenCalledWith('[AdapterManager STDERR] some warning');
    });

    it('forwards blank lines (program output) without logging them', () => {
      mockProcess.stdout.emit('data', Buffer.from('\n\n'));

      expect(onStdioLine).toHaveBeenCalledTimes(2);
      expect(onStdioLine).toHaveBeenCalledWith('stdout', '');
      expect(logger.debug).not.toHaveBeenCalledWith('[AdapterManager STDOUT] ');
    });

    it('forwards secret-bearing lines raw while the log copy is redacted', () => {
      // The forwarded copy is the debuggee's own output as the debugging
      // client must see it (parity with debugpy redirectOutput); only the
      // persisted log line goes through whole-line redaction.
      mockProcess.stdout.emit('data', Buffer.from('API_KEY=zzz-secret-value\n'));

      expect(onStdioLine).toHaveBeenCalledWith('stdout', 'API_KEY=zzz-secret-value');
      expect(logger.debug).toHaveBeenCalledWith(`[AdapterManager STDOUT] ${REDACTED}`);
    });

    it('joins a line that straddles two chunks into a single callback call', () => {
      mockProcess.stdout.emit('data', Buffer.from('Hello, '));
      mockProcess.stdout.emit('data', Buffer.from('World!\n'));

      expect(onStdioLine).toHaveBeenCalledTimes(1);
      expect(onStdioLine).toHaveBeenCalledWith('stdout', 'Hello, World!');
    });

    it('flushes a trailing partial line exactly once when end is followed by close', () => {
      mockProcess.stdout.emit('data', Buffer.from('no newline yet'));
      expect(onStdioLine).not.toHaveBeenCalled();

      mockProcess.stdout.emit('end');
      mockProcess.stdout.emit('close');

      const matches = onStdioLine.mock.calls.filter(call => call[1] === 'no newline yet');
      expect(matches).toHaveLength(1);
    });

    it('changes nothing when no callback is configured', async () => {
      const plainProcess = createMockProcess(777);
      (spawner.spawn as any).mockReturnValue(plainProcess);
      await manager.spawn({ command: 'python', args: [], logDir: '/logs' });

      plainProcess.stdout.emit('data', Buffer.from('diag line\n'));

      expect(onStdioLine).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith('[AdapterManager STDOUT] diag line');
    });
  });

  describe('flushStdio: the trailing fragment of an adapter that outlives its debuggee (issue #860)', () => {
    // CodeLLDB on Windows keeps the pipes open after the program ends, so a
    // last line with no newline stayed in the line buffer until teardown —
    // after the exit had been reported. The worker asks for it when its
    // exit-time drain settles, before it forwards the exit.
    const REDACTED = '[REDACTED — line contained sensitive data]';
    let onStdioLine: Mock<(source: AdapterStdioSource, line: string, info?: { partial?: boolean }) => void>;
    let flushStdio: () => void;

    beforeEach(async () => {
      onStdioLine = vi.fn();
      const result = await manager.spawn({ command: 'codelldb', args: ['--port', '0'], logDir: '/logs', onStdioLine });
      expect(result.flushStdio).toBeTypeOf('function');
      flushStdio = result.flushStdio!;
    });

    it('forwards the pending fragment of each stream, marked partial, and logs it', () => {
      mockProcess.stdout.emit('data', Buffer.from('first line\nresult: 42'));
      mockProcess.stderr.emit('data', Buffer.from('warn: tail'));
      expect(onStdioLine).toHaveBeenCalledTimes(1);

      flushStdio();

      expect(onStdioLine).toHaveBeenCalledWith('stdout', 'first line');
      expect(onStdioLine).toHaveBeenCalledWith('stdout', 'result: 42', { partial: true });
      expect(onStdioLine).toHaveBeenCalledWith('stderr', 'warn: tail', { partial: true });
      expect(logger.debug).toHaveBeenCalledWith('[AdapterManager STDOUT] result: 42');
      expect(logger.error).toHaveBeenCalledWith('[AdapterManager STDERR] warn: tail');
    });

    it('forwards the fragment once: the later end/close flush has nothing left', () => {
      mockProcess.stdout.emit('data', Buffer.from('result: 42'));
      flushStdio();
      mockProcess.stdout.emit('end');
      mockProcess.stdout.emit('close');

      expect(onStdioLine.mock.calls.filter(call => call[1] === 'result: 42')).toHaveLength(1);
    });

    it('forwards nothing when no fragment is pending', () => {
      mockProcess.stdout.emit('data', Buffer.from('complete\n'));
      onStdioLine.mockClear();

      flushStdio();

      expect(onStdioLine).not.toHaveBeenCalled();
    });

    it('marks only the flushed fragment as partial: complete lines keep the two-argument call', () => {
      mockProcess.stdout.emit('data', Buffer.from('complete\n'));

      expect(onStdioLine).toHaveBeenCalledWith('stdout', 'complete');
      expect(onStdioLine.mock.calls[0]).toHaveLength(2);
    });

    it('redacts the flushed fragment in the log copy like any line', () => {
      mockProcess.stdout.emit('data', Buffer.from('API_KEY=zzz-secret-value'));

      flushStdio();

      expect(onStdioLine).toHaveBeenCalledWith('stdout', 'API_KEY=zzz-secret-value', { partial: true });
      expect(logger.debug).toHaveBeenCalledWith(`[AdapterManager STDOUT] ${REDACTED}`);
    });
  });

  describe('shutdown', () => {
    it('returns early for null process', async () => {
      await manager.shutdown(null);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('No active adapter process')
      );
    });

    it('returns early for process without pid', async () => {
      await manager.shutdown({ pid: undefined } as any);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('No active adapter process')
      );
    });

    it('sends SIGTERM and reports graceful exit', async () => {
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      // Simulate process exiting after SIGTERM
      proc.kill.mockImplementation(() => {
        process.nextTick(() => proc.emit('exit', 0, null));
      });

      const shutdownPromise = manager.shutdown(proc);
      await vi.advanceTimersByTimeAsync(300);
      await shutdownPromise;

      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('exited after SIGTERM')
      );

      vi.useRealTimers();
    });

    it('escalates to SIGKILL if process does not exit', async () => {
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      // Process doesn't exit after SIGTERM

      const shutdownPromise = manager.shutdown(proc);
      await vi.advanceTimersByTimeAsync(300);
      await shutdownPromise;

      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('did not exit after SIGTERM')
      );

      vi.useRealTimers();
    });

    it('skips kill for already-killed process', async () => {
      const proc = createMockProcess(999);
      proc.killed = true;

      await manager.shutdown(proc);

      expect(proc.kill).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('already marked as killed')
      );
    });

    it('handles kill errors gracefully', async () => {
      const proc = createMockProcess(999);
      proc.kill.mockImplementation(() => { throw new Error('ESRCH'); });

      // Should not throw
      await manager.shutdown(proc);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Error during adapter process termination'),
        expect.anything()
      );
    });
  });

  describe('shutdown with killProcessTree (launch mode)', () => {
    // Platform is constructor-injected (issue #183) — no global mutation.
    const makeManager = (platform: NodeJS.Platform) =>
      new GenericAdapterManager(spawner, logger, fileSystem, platform);

    afterEach(() => {
      vi.useRealTimers();
    });

    it('tree-kills via taskkill while the parent is still alive on win32', async () => {
      manager = makeManager('win32');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      const shutdownPromise = manager.shutdown(proc, { killProcessTree: true });
      proc.emit('exit', 1, null);
      mockProcess.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await shutdownPromise;
      expect(logger.warn).not.toHaveBeenCalled();

      expect(spawner.spawn).toHaveBeenCalledWith(
        'taskkill',
        ['/PID', '999', '/T', '/F'],
        expect.objectContaining({ windowsHide: true })
      );
      // A bare parent kill is TerminateProcess (near-instant) and taskkill /T
      // cannot discover children of a dead parent — the debuggee grandchild
      // would be orphaned (issue #156). The tree-kill must be the first strike.
      expect(proc.kill).not.toHaveBeenCalledWith('SIGTERM');
      expect(proc.kill).not.toHaveBeenCalledWith('SIGKILL');
    });

    it('finishes as soon as the adapter exit follows successful taskkill', async () => {
      manager = makeManager('win32');
      vi.useFakeTimers();
      const proc = createMockProcess(999);
      const shutdown = manager.shutdown(proc, { killProcessTree: true });
      mockProcess.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(100);
      expect(proc.kill).not.toHaveBeenCalled();
      proc.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await shutdown;
      expect(logger.warn).not.toHaveBeenCalled();
      expect(proc.kill).not.toHaveBeenCalled();
    });

    it('falls back 300 ms after successful taskkill if the adapter never exits', async () => {
      manager = makeManager('win32');
      vi.useFakeTimers();
      const proc = createMockProcess(999);
      const shutdown = manager.shutdown(proc, { killProcessTree: true });
      mockProcess.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(299);
      expect(proc.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(proc.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      await shutdown;
    });

    it('does not kill anything when the adapter already exited (PID may be recycled)', async () => {
      manager = makeManager('win32');

      const proc = createMockProcess(999);
      // Adapter honored the DAP disconnect and exited during the grace wait —
      // its PID may already belong to an unrelated process.
      proc.exitCode = 1;

      await manager.shutdown(proc, { killProcessTree: true });

      expect(spawner.spawn).not.toHaveBeenCalled();
      expect(proc.kill).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('already exited')
      );
    });

    it('keeps the adapter alive past 300 ms until a slow taskkill exits', async () => {
      manager = makeManager('win32');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      const shutdownPromise = manager.shutdown(proc, { killProcessTree: true });
      await vi.advanceTimersByTimeAsync(800);
      expect(proc.kill).not.toHaveBeenCalled();
      mockProcess.emit('exit', 128, null);
      await shutdownPromise;

      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('128'));
    });

    it('bounds taskkill and falls back after its timeout signal', async () => {
      manager = makeManager('win32');
      const proc = createMockProcess(999);
      const shutdown = manager.shutdown(proc, { killProcessTree: true });
      expect(spawner.spawn).toHaveBeenCalledWith('taskkill', expect.any(Array),
        expect.objectContaining({ timeout: 3000 }));
      expect(proc.kill).not.toHaveBeenCalled();
      mockProcess.emit('exit', null, 'SIGTERM');
      await shutdown;
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('SIGTERM'));
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('falls back on an asynchronous taskkill spawn error', async () => {
      manager = makeManager('win32');
      const proc = createMockProcess(999);
      const shutdown = manager.shutdown(proc, { killProcessTree: true });
      expect(proc.kill).not.toHaveBeenCalled();
      mockProcess.emit('error', new Error('ENOENT'));
      await shutdown;
      expect(logger.error).toHaveBeenCalledWith('[AdapterManager] taskkill tree-kill failed:', expect.any(Error));
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it.each(['throws', 'returns a non-emitter'])('falls back when the taskkill spawner %s', async failure => {
      manager = makeManager('win32');
      const proc = createMockProcess(999);
      (spawner.spawn as Mock).mockImplementation(() => {
        if (failure === 'throws') throw new Error('spawn failed');
        return {};
      });
      await expect(manager.shutdown(proc, { killProcessTree: true })).resolves.toBeUndefined();
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(logger.error).toHaveBeenCalledWith('[AdapterManager] taskkill tree-kill failed:', expect.any(Error));
    });

    it('keeps the SIGTERM-first path on win32 without killProcessTree', async () => {
      manager = makeManager('win32');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      proc.kill.mockImplementation(() => {
        process.nextTick(() => proc.emit('exit', 0, null));
      });

      const shutdownPromise = manager.shutdown(proc);
      await vi.advanceTimersByTimeAsync(300);
      await shutdownPromise;

      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(spawner.spawn).not.toHaveBeenCalled();
    });

  });

  describe('shutdown group-kill on POSIX (issue #337)', () => {
    // The adapter is spawned detached:true, so on POSIX its process group
    // contains exactly the adapter and its helpers (codelldb + lldb-server).
    // The attach target is never in that group, so signalling -pid can never
    // take a pre-existing debuggee down (the #156 invariant, preserved).
    let signalPid: Mock<(pid: number, signal: NodeJS.Signals) => void>;

    const makeManager = (platform: NodeJS.Platform) => {
      signalPid = vi.fn();
      return new GenericAdapterManager(spawner, logger, fileSystem, platform, signalPid);
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it('signals the process group with SIGTERM then SIGKILL when the adapter does not exit', async () => {
      manager = makeManager('linux');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      // Adapter never exits

      const shutdownPromise = manager.shutdown(proc, { killProcessTree: true });
      await vi.advanceTimersByTimeAsync(300);
      await shutdownPromise;

      expect(signalPid).toHaveBeenCalledWith(-999, 'SIGTERM');
      expect(signalPid).toHaveBeenCalledWith(-999, 'SIGKILL');
      expect(proc.kill).not.toHaveBeenCalledWith('SIGTERM');
      expect(spawner.spawn).not.toHaveBeenCalled();
    });

    it('sweeps the group with SIGKILL even when the leader exits after SIGTERM', async () => {
      manager = makeManager('linux');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      signalPid.mockImplementation((pid: number, sig: string) => {
        if (sig === 'SIGTERM') {
          process.nextTick(() => proc.emit('exit', 0, null));
        }
      });

      const shutdownPromise = manager.shutdown(proc, { killProcessTree: true });
      await vi.advanceTimersByTimeAsync(300);
      await shutdownPromise;

      // Leader exiting does not mean the group is empty — lldb-server may
      // survive codelldb. The group sweep is the point of the fix.
      expect(signalPid).toHaveBeenCalledWith(-999, 'SIGKILL');
    });

    it('sweeps the group when the leader already exited (the k8s lldb-server leak)', async () => {
      manager = makeManager('linux');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      // codelldb honored the DAP disconnect and exited during the grace wait;
      // lldb-server (its child, the ptrace holder) is still alive. A pgid
      // cannot be recycled while any member lives, so -pid is safe to signal.
      proc.exitCode = 0;

      const shutdownPromise = manager.shutdown(proc, { killProcessTree: true });
      await vi.advanceTimersByTimeAsync(300);
      await shutdownPromise;

      expect(signalPid).toHaveBeenCalledWith(-999, 'SIGTERM');
      expect(signalPid).toHaveBeenCalledWith(-999, 'SIGKILL');
      expect(proc.kill).not.toHaveBeenCalled();
    });

    it('keeps the early return for an already-exited adapter without killProcessTree', async () => {
      manager = makeManager('linux');

      const proc = createMockProcess(999);
      proc.exitCode = 0;

      await manager.shutdown(proc);

      expect(signalPid).not.toHaveBeenCalled();
      expect(proc.kill).not.toHaveBeenCalled();
    });

    it('keeps the early return for an already-exited adapter on win32 (PID reuse hazard)', async () => {
      manager = makeManager('win32');

      const proc = createMockProcess(999);
      proc.exitCode = 1;

      await manager.shutdown(proc, { killProcessTree: true });

      expect(signalPid).not.toHaveBeenCalled();
      expect(spawner.spawn).not.toHaveBeenCalled();
      expect(proc.kill).not.toHaveBeenCalled();
    });

    it('falls back to a direct SIGTERM when the group signal fails', async () => {
      manager = makeManager('linux');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      signalPid.mockImplementation((pid: number, sig: string) => {
        if (sig === 'SIGTERM') throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      });
      proc.kill.mockImplementation(() => {
        process.nextTick(() => proc.emit('exit', 0, null));
      });

      const shutdownPromise = manager.shutdown(proc, { killProcessTree: true });
      await vi.advanceTimersByTimeAsync(300);
      await shutdownPromise;

      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('swallows ESRCH from the SIGKILL sweep (group already empty)', async () => {
      manager = makeManager('linux');
      vi.useFakeTimers();

      const proc = createMockProcess(999);
      proc.exitCode = 0;
      signalPid.mockImplementation((pid: number, sig: string) => {
        if (sig === 'SIGKILL') throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      });

      const shutdownPromise = manager.shutdown(proc, { killProcessTree: true });
      await vi.advanceTimersByTimeAsync(300);
      await expect(shutdownPromise).resolves.toBeUndefined();
    });
  });

  describe('recentStderr: the adapter stderr tail reported with its terminal status (issue #897)', () => {
    // js-debug writes "Could not connect to debug target" and a stack trace
    // to stderr, then drops the DAP socket; the worker sends these lines
    // with its terminal status so the attach failure can quote them.
    const REDACTED = '[REDACTED — line contained sensitive data]';
    let recentStderr: () => string[];

    beforeEach(async () => {
      const result = await manager.spawn({ command: 'node', args: ['vsDebugServer.cjs'], logDir: '/logs' });
      expect(result.recentStderr).toBeTypeOf('function');
      recentStderr = result.recentStderr!;
    });

    it('keeps the sanitized stderr lines oldest first, blank lines and stdout excluded', () => {
      mockProcess.stderr.emit('data', Buffer.from(
        'Error: Could not connect to debug target at http://localhost:5678\n    at boot (vsDebugServer.cjs:91)\n'
      ));
      mockProcess.stderr.emit('data', Buffer.from('GITHUB_PAT=github_pat_supersecret1234567890\n\n'));
      mockProcess.stdout.emit('data', Buffer.from('stdout noise\n'));

      expect(recentStderr()).toEqual([
        'Error: Could not connect to debug target at http://localhost:5678',
        '    at boot (vsDebugServer.cjs:91)',
        REDACTED
      ]);
    });

    it('bounds the tail to RECENT_STDERR_LINES lines of RECENT_STDERR_LINE_CHARS characters', () => {
      for (let i = 0; i < RECENT_STDERR_LINES + 5; i += 1) {
        mockProcess.stderr.emit('data', Buffer.from(`line ${i}\n`));
      }
      mockProcess.stderr.emit('data', Buffer.from(`${'x'.repeat(RECENT_STDERR_LINE_CHARS + 50)}\n`));

      const tail = recentStderr();
      expect(tail).toHaveLength(RECENT_STDERR_LINES);
      expect(tail[0]).toBe('line 6');
      expect(tail[tail.length - 1]).toBe(`${'x'.repeat(RECENT_STDERR_LINE_CHARS)}…`);
    });

    it('includes the fragment flushed when the stream ends', () => {
      mockProcess.stderr.emit('data', Buffer.from('no newline yet'));
      expect(recentStderr()).toEqual([]);

      mockProcess.stderr.emit('end');
      expect(recentStderr()).toEqual(['no newline yet']);
    });

    it('returns a copy', () => {
      mockProcess.stderr.emit('data', Buffer.from('one\n'));
      const first = recentStderr();
      first.push('tampered');
      expect(recentStderr()).toEqual(['one']);
    });
  });
});
