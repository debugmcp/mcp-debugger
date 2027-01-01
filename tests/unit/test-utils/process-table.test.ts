/**
 * The process-table helper the close e2e assertions stand on (issue #885):
 * driven against a real child process, because its whole point is what the
 * OS says. A matching image alone never establishes ownership.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createInterface } from 'node:readline';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFile as realExecFile, spawn, type ChildProcess } from 'child_process';
import {
  SLOW_STEP_NOTICE_MS,
  captureProcesses,
  execFileBounded,
  isProcessAlive,
  listPidsByImage,
  listProcessesByImage,
  waitForProcessesToExit
} from '../../test-utils/helpers/process-table.js';

describe('process-table helper (issue #885)', () => {
  let child: ChildProcess | undefined;

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) {
      child.kill('SIGKILL');
      await new Promise((resolve) => child!.once('exit', resolve));
    }
    child = undefined;
  });

  function spawnIdleNode(): ChildProcess {
    const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    child = proc;
    return proc;
  }

  /**
   * A just-spawned process takes a moment to appear in the OS process table
   * (seconds on a cold CI runner). Failed or timed-out queries now throw
   * directly; if queries succeed without listing the child within the bound,
   * the message says whether this worker's own pid — a node process that is
   * certainly running — was ever listed.
   */
  async function waitUntilListed(pid: number, image: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let sawSelf = false;
    let listed = await listPidsByImage(image);
    while (!listed.includes(pid) && Date.now() < deadline) {
      sawSelf ||= listed.includes(process.pid);
      await new Promise((resolve) => setTimeout(resolve, 250));
      listed = await listPidsByImage(image);
    }
    sawSelf ||= listed.includes(process.pid);
    expect(
      listed,
      sawSelf
        ? `the scanner lists this worker but never the child ${pid}`
        : `the scanner never listed even this worker (${process.pid}): process listing unavailable on this runner`
    ).toContain(pid);
  }

  const LISTING_WAIT_MS = 45_000;
  const CASE_TIMEOUT_MS = 60_000;

  it('lists a live node child under its image and sees it alive', async () => {
    const proc = spawnIdleNode();
    expect(isProcessAlive(proc.pid!)).toBe(true);
    // Not asserted on the first scan: on windows-latest the child was alive
    // but not yet in the table when queried right after spawn (main CI on
    // 42651425), while a scan 300 ms later listed it.
    await waitUntilListed(proc.pid!, 'node', LISTING_WAIT_MS);
  }, CASE_TIMEOUT_MS);

  it('answers the pid as a survivor only while it is still a process of the named image', async () => {
    const proc = spawnIdleNode();
    // Same race as the case above (Flake Hunt 39027849623 on windows-latest,
    // seed 516586464): the pid is alive, so it survives the poll, and the
    // image filter then drops it because the table has not listed it yet.
    await waitUntilListed(proc.pid!, 'node', LISTING_WAIT_MS);

    expect(await waitForProcessesToExit([proc.pid!], { timeoutMs: 300, image: 'node' })).toEqual([proc.pid]);
    // Alive, but not what the caller is looking for: a reused pid must not
    // be reported as the caller's process.
    expect(await waitForProcessesToExit([proc.pid!], { timeoutMs: 300, image: 'no-such-image-885' })).toEqual([]);

    const captured = await captureProcesses([proc.pid!]);
    expect(await captured.waitForExit(undefined, 0)).toEqual([proc.pid]);
    proc.kill('SIGKILL');
    expect(await captured.waitForExit()).toEqual([]);
    expect(await waitForProcessesToExit([proc.pid!], { timeoutMs: 5000, image: 'node' })).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('checks creation times only for the requested Windows PIDs and rejects same-image reuse', async () => {
    const pid = process.pid;
    const execFile = vi.fn()
      .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:134500000000000001`]) })
      .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:134500000000000001`]) })
      .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:134500000000000002`]) });
    const snapshot = await captureProcesses([pid], { platform: 'win32', execFile });
    expect(await snapshot.waitForExit('node', 0)).toEqual([pid]);
    expect(await snapshot.waitForExit('node', 0)).toEqual([]);
    expect(execFile).toHaveBeenCalledTimes(3);
    for (const [, args] of execFile.mock.calls) {
      expect(args.at(-1)).toContain('GetProcessById');
      expect(args.at(-1)).not.toMatch(/CimInstance|GetProcessesByName/i);
    }
  });

  it('validates input before probing on every platform', async () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      for (const pids of [[], [0], [-1], [1.5]]) {
        await expect(captureProcesses(pids, { platform })).rejects.toThrow('positive integer process IDs');
      }
    }
  });

  it('checks POSIX liveness at capture and forwards the injected image lookup', async () => {
    const proc = spawnIdleNode();
    const pid = proc.pid!;
    const execFile = vi.fn().mockResolvedValue({ stdout: '' });
    const app = await captureProcesses([pid], { platform: 'darwin', execFile });
    expect(await app.waitForExit('Runner', 0)).toEqual([]);
    await app.endSurvivors('Runner');
    expect(execFile).toHaveBeenCalledTimes(2);
    const simulator = vi.fn().mockResolvedValue([]);
    await app.endSurvivors('Runner', simulator);
    expect(simulator).toHaveBeenCalledOnce();
    expect(isProcessAlive(pid)).toBe(true);
    const exited = once(proc, 'exit');
    proc.kill();
    await exited;
    await expect(captureProcesses([pid], { platform: 'linux' })).rejects.toThrow(`Process exited before capture: ${pid}`);
  });

  it.skipIf(process.platform !== 'win32')('reads a live PID then sees it absent through real PowerShell', async () => {
    const proc = spawnIdleNode();
    const pid = proc.pid!;
    await captureProcesses([pid]);
    const exited = once(proc, 'exit');
    proc.kill();
    await exited;
    // A fresh capture forces GetProcessById even when signal zero would fail.
    await expect(captureProcesses([pid])).rejects.toThrow(`Process exited before capture: ${pid}`);
  }, CASE_TIMEOUT_MS);

  it.skipIf(process.platform !== 'win32')('reports exit while another process still holds the child handle', async () => {
    const proc = spawnIdleNode();
    const pid = proc.pid!;
    const app = await captureProcesses([pid]);
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $p = [Diagnostics.Process]::GetProcessById(${pid})
      try {
        $null = $p.Handle
        'ready'
        if ($p.WaitForExit(30000) -and $p.HasExited) { 'exited' }
        $null = [Console]::ReadLine()
      } finally { $p.Dispose() }
    `], { windowsHide: true });
    const closed = once(holder, 'close');
    const lines = createInterface({ input: holder.stdout })[Symbol.asyncIterator]();
    try {
      expect((await lines.next()).value).toBe('ready');
      const exited = once(proc, 'exit');
      proc.kill();
      await exited;
      expect((await lines.next()).value).toBe('exited');
      expect(await app.waitForExit()).toEqual([]);
      await expect(captureProcesses([pid])).rejects.toThrow(`Process exited before capture: ${pid}`);
      expect(holder.exitCode).toBeNull();
    } finally {
      holder.stdin.end();
      await closed;
    }
  }, CASE_TIMEOUT_MS);

  it('checks Windows exit before exhausting a live signal-zero probe', async () => {
    const execFile = vi.fn().mockResolvedValue({ stdout: '[]' });
    const waiting = waitForProcessesToExit([process.pid], { platform: 'win32', execFile, timeoutMs: 5000 });
    expect(await waiting).toEqual([]);
    expect(execFile).toHaveBeenCalledOnce();
    const script = execFile.mock.calls[0][1].at(-1);
    expect(script).toContain('get_HasExited');
    expect(script).toContain('WaitForExit');
  });

  it('refuses a changed creation time and ends only the matching live child', async () => {
    const proc = spawnIdleNode();
    const pid = proc.pid!;
    const execFile = vi.fn()
      .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:100`]) })
      .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:101`]) });
    const stale = await captureProcesses([pid], { platform: 'win32', execFile });
    await stale.endSurvivors('node');
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(isProcessAlive(pid)).toBe(true);

    const app = await captureProcesses([pid]);
    const exited = once(proc, 'exit');
    await app.endSurvivors('node');
    await exited;
    expect(isProcessAlive(pid)).toBe(false);
  }, CASE_TIMEOUT_MS);

  it('distinguishes missing and denied PIDs at capture and excludes both at exit', async () => {
    const pid = process.pid;
    for (const [stdout, message] of [
      ['[]', `Process exited before capture: ${pid}`],
      [JSON.stringify([`${pid}:denied`]), `Access denied capturing PID ${pid}`],
    ]) {
      const execFile = vi.fn()
        .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:123`]) })
        .mockResolvedValue({ stdout });
      const options = { platform: 'win32' as const, execFile };
      const app = await captureProcesses([pid], options);
      expect(await app.waitForExit('node', 0)).toEqual([]);
      await expect(captureProcesses([pid], options)).rejects.toThrow(message);
      expect(execFile).toHaveBeenCalledTimes(3);
    }
  });

  describe('distinguishing query failures from empty results and retrying transient errors (issue #1602)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function settleWithTimers<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
      const settled = promise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      await vi.runAllTimersAsync();
      return settled;
    }

    it.each([
      ['null', 'non-array JSON'],
      ['["123:"]', 'Invalid process identity'],
      ['["999:1"]', 'Invalid process identity'],
      ['', 'empty output'],
      ['broken JSON', 'output: broken JSON'],
    ])('diagnoses invalid identity output %j', async (stdout, message) => {
      const execFile = vi.fn().mockResolvedValue({ stdout });
      const result = await settleWithTimers(captureProcesses([123], { platform: 'win32', execFile }));
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(message) } });
      expect(execFile).toHaveBeenCalledTimes(4);
    });

    it('retries identity command failures and reports the last command error', async () => {
      const cause = Object.assign(new Error('spawn failed'), { code: 1, stderr: 'command detail' });
      const execFile = vi.fn().mockRejectedValue(cause);
      const result = await settleWithTimers(captureProcesses([123], { platform: 'win32', execFile }));
      expect(execFile).toHaveBeenCalledTimes(4);
      expect(result).toMatchObject({
        ok: false,
        error: { cause, message: expect.stringMatching(/GetProcessById.*123.*code=1.*spawn failed.*command detail.*after 4 attempts/) },
      });
    });

    it('retries a failing query twice then returns the result on the third call', async () => {
      let calls = 0;
      const result = await settleWithTimers(
        listPidsByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => {
            calls++;
            if (calls <= 2) throw new Error(`transient failure ${calls}`);
            return { stdout: '[100,200]\r\n' };
          },
        })
      );
      expect(result).toEqual({ ok: true, value: [100, 200] });
      expect(calls).toBe(3);
    });

    it('throws after four calls with the attempt count in the message and the last error as cause', async () => {
      const errors = [
        new Error('fail 1'),
        new Error('fail 2'),
        new Error('fail 3'),
        Object.assign(new Error('fail 4'), { code: 1, stderr: 'listing failed' }),
      ];
      let calls = 0;
      const outcome = await settleWithTimers(
        listPidsByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => {
            throw errors[calls++];
          },
        })
      );
      expect(calls).toBe(4);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        const err = outcome.error as Error;
        expect(err.message).toMatch(/code=1.*fail 4.*listing failed.*after 4 attempts/s);
        expect(err.cause).toBe(errors[3]);
      }
    });

    it('does not retry a successful empty result (one call, [])', async () => {
      let pidCalls = 0;
      expect(
        await listPidsByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => {
            pidCalls++;
            return { stdout: '[]\r\n' };
          },
        })
      ).toEqual([]);
      expect(pidCalls).toBe(1);
    });

    it('stops retrying once the per-query time cap is exhausted', async () => {
      let calls = 0;
      const timeoutErr = Object.assign(new Error('Command failed: powershell.exe'), {
        killed: true,
        signal: 'SIGTERM',
      });
      const outcome = await settleWithTimers(
        listPidsByImage('flutter_probe', {
          platform: 'win32',
          execFile: async (_file, _args, opts) => {
            calls++;
            await new Promise((resolve) => setTimeout(resolve, opts.timeout));
            throw timeoutErr;
          },
        })
      );
      expect(calls).toBe(1);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        const err = outcome.error as Error;
        expect(err.message).toMatch(/timed out or killed \(SIGTERM\).*after 1 attempt\)/);
        expect(err.cause).toBe(timeoutErr);
      }
    });

    it('win32 listPidsByImage: throws on empty, invalid, or non-array JSON output', async () => {
      const emptyOutcome = await settleWithTimers(
        listPidsByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => ({ stdout: '' }),
        })
      );
      expect(emptyOutcome.ok).toBe(false);
      if (!emptyOutcome.ok) {
        expect((emptyOutcome.error as Error).message).toMatch(/GetProcessesByName.*empty output.*after 4 attempts/);
      }

      const invalidOutcome = await settleWithTimers(
        listPidsByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => ({ stdout: 'not json' }),
        })
      );
      expect(invalidOutcome.ok).toBe(false);
      if (!invalidOutcome.ok) {
        expect((invalidOutcome.error as Error).message).toMatch(/GetProcessesByName.*invalid JSON.*after 4 attempts/);
      }

      const nonArrayOutcome = await settleWithTimers(
        listPidsByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => ({ stdout: '{}' }),
        })
      );
      expect(nonArrayOutcome.ok).toBe(false);
      if (!nonArrayOutcome.ok) {
        expect((nonArrayOutcome.error as Error).message).toMatch(/GetProcessesByName.*non-array JSON.*after 4 attempts/);
      }
    });

    it('rejects Windows argv searches without invoking a shell', async () => {
      const execFile = vi.fn();
      await expect(listProcessesByImage('node', { platform: 'win32', execFile }))
        .rejects.toThrow(/command lines are unsupported/);
      expect(execFile).not.toHaveBeenCalled();
    });

    it('darwin: returns [] on empty match (one call) and throws after retries on ps error', async () => {
      let emptyCalls = 0;
      expect(
        await listPidsByImage('Runner', {
          platform: 'darwin',
          execFile: async () => {
            emptyCalls++;
            return { stdout: '  12 /usr/bin/other\n' };
          },
        })
      ).toEqual([]);
      expect(emptyCalls).toBe(1);

      let failCalls = 0;
      const psErr = new Error('ps failed');
      const outcome = await settleWithTimers(
        listPidsByImage('Runner', {
          platform: 'darwin',
          execFile: async () => {
            failCalls++;
            throw psErr;
          },
        })
      );
      expect(failCalls).toBe(4);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        const err = outcome.error as Error;
        expect(err.message).toMatch(/ps.*ps failed.*after 4 attempts/);
        expect(err.cause).toBe(psErr);
      }
    });

    it('linux: returns [] on empty match (one call) and throws after retries when /proc cannot be read', async () => {
      let emptyCalls = 0;
      expect(
        await listPidsByImage('flutter_probe', {
          platform: 'linux',
          readdir: async () => {
            emptyCalls++;
            return ['1', 'self'];
          },
          readFile: async () => '/usr/bin/init\0',
        })
      ).toEqual([]);
      expect(emptyCalls).toBe(1);

      let failCalls = 0;
      const procErr = new Error('EACCES: permission denied');
      const outcome = await settleWithTimers(
        listPidsByImage('flutter_probe', {
          platform: 'linux',
          readdir: async () => {
            failCalls++;
            throw procErr;
          },
        })
      );
      expect(failCalls).toBe(4);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        const err = outcome.error as Error;
        expect(err.message).toMatch(/readdir \/proc.*EACCES: permission denied.*after 4 attempts/);
        expect(err.cause).toBe(procErr);
      }
    });
  });

  describe('bounding steps that never return (issue #1647)', () => {
    const QUERY_CAP_MS = 20_000;

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    type Outcome<T> =
      | { settled: false }
      | { settled: true; ok: true; value: T }
      | { settled: true; ok: false; error: unknown };

    function track<T>(promise: Promise<T>): () => Outcome<T> {
      let state: Outcome<T> = { settled: false };
      promise.then(
        (value) => { state = { settled: true, ok: true, value }; },
        (error: unknown) => { state = { settled: true, ok: false, error }; }
      );
      return () => state;
    }

    function createControlledChild(opts: {
      exitCode?: number | null;
      signalCode?: NodeJS.Signals | null;
      killImpl?: (signal?: NodeJS.Signals | number) => boolean;
    } = {}) {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: opts.exitCode ?? null,
        signalCode: opts.signalCode ?? null,
        kill: vi.fn(opts.killImpl ?? (() => true)),
        unref: vi.fn(),
      });
      let callback: ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
      const runExecFile = ((
        _file: string,
        _args: readonly string[],
        _options: unknown,
        cb: (error: Error | null, stdout: string, stderr: string) => void
      ) => {
        callback = cb;
        return child as unknown as ChildProcess;
      }) as unknown as typeof realExecFile;
      return { child, runExecFile, getCallback: () => callback };
    }

    it('rejects captureProcesses with its step name at the exact deadline when execFile never returns', async () => {
      const execFile = vi.fn(() => new Promise<{ stdout: string }>(() => {}));
      const writeNotice = vi.fn();
      const state = track(captureProcesses([process.pid], { platform: 'win32', execFile, writeNotice }));

      await vi.advanceTimersByTimeAsync(QUERY_CAP_MS - 1);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/captureProcesses.*timed out/i) },
      });
    });

    it('rejects waitForExit with its step name at the exact deadline when execFile never returns', async () => {
      const pid = process.pid;
      const waitMs = 8_000;
      const execFile = vi.fn()
        .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:100`]) })
        .mockImplementationOnce(() => new Promise<{ stdout: string }>(() => {}));
      const writeNotice = vi.fn();
      const captured = await captureProcesses([pid], { platform: 'win32', execFile, writeNotice });
      const state = track(captured.waitForExit(undefined, waitMs));

      await vi.advanceTimersByTimeAsync(QUERY_CAP_MS + waitMs - 1);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/waitForExit.*timed out/i) },
      });
    });

    it('rejects endSurvivors with its step name at the exact deadline when Windows execFile never returns', async () => {
      const pid = process.pid;
      const execFile = vi.fn()
        .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:100`]) })
        .mockImplementationOnce(() => new Promise<{ stdout: string }>(() => {}));
      const writeNotice = vi.fn();
      const captured = await captureProcesses([pid], { platform: 'win32', execFile, writeNotice });
      const state = track(captured.endSurvivors('node'));

      await vi.advanceTimersByTimeAsync(QUERY_CAP_MS - 1);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(execFile).toHaveBeenCalledTimes(2);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/endSurvivors.*timed out/i) },
      });
    });

    it('bounds each live PID in endSurvivors on Windows with its own cap and sends no signal on timeout', async () => {
      const extra = spawnIdleNode();
      const pid1 = process.pid;
      const pid2 = extra.pid!;
      const realKill = process.kill.bind(process);
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => (sig === 0 ? realKill(pid, 0) : true));
      const writeNotice = vi.fn();

      const firstLookupMs = QUERY_CAP_MS - 5_000;
      const execFile = vi.fn()
        .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid1}:100`, `${pid2}:200`]) })
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, firstLookupMs));
          return { stdout: '[]' };
        })
        .mockImplementationOnce(() => new Promise<{ stdout: string }>(() => {}));

      const captured = await captureProcesses([pid1, pid2], { platform: 'win32', execFile, writeNotice });
      const state = track(captured.endSurvivors('node'));

      await vi.advanceTimersByTimeAsync(firstLookupMs + QUERY_CAP_MS - 1);
      expect(execFile).toHaveBeenCalledTimes(3);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/endSurvivors.*timed out/i) },
      });
      expect(killSpy.mock.calls.filter(([, sig]) => sig !== 0)).toEqual([]);
      expect(writeNotice).toHaveBeenCalledTimes(1);
      expect(isProcessAlive(pid2)).toBe(true);
    });

    it('bounds each live PID in endSurvivors on POSIX, forwards remaining budget to listMatching, and sends no signal on timeout', async () => {
      const extra = spawnIdleNode();
      const pid1 = process.pid;
      const pid2 = extra.pid!;
      const realKill = process.kill.bind(process);
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => (sig === 0 ? realKill(pid, 0) : true));
      const writeNotice = vi.fn();

      const captured = await captureProcesses([pid1, pid2], { platform: 'darwin', writeNotice });
      const budgets: number[] = [];
      const firstLookupMs = QUERY_CAP_MS - 5_000;
      const listMatching = vi.fn((remainingMs: number) => {
        budgets.push(remainingMs);
        if (budgets.length === 1) {
          return new Promise<number[]>((resolve) => setTimeout(() => resolve([]), firstLookupMs));
        }
        return new Promise<number[]>(() => {});
      });

      const state = track(captured.endSurvivors('node', listMatching));

      await vi.advanceTimersByTimeAsync(firstLookupMs + QUERY_CAP_MS - 1);
      expect(budgets).toEqual([QUERY_CAP_MS - 1, QUERY_CAP_MS - 1]);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/endSurvivors.*timed out/i) },
      });
      expect(killSpy.mock.calls.filter(([, sig]) => sig !== 0)).toEqual([]);
      expect(writeNotice).toHaveBeenCalledTimes(1);
      expect(isProcessAlive(pid2)).toBe(true);
    });

    it('rejects listProcessesByImage on Linux at the exact deadline and stops scheduling /proc reads after expiry', async () => {
      let resolveDir!: (entries: string[]) => void;
      const readdir = vi.fn(() => new Promise<string[]>((resolve) => { resolveDir = resolve; }));
      const readFile = vi.fn(() => Promise.resolve('/usr/bin/node\0'));
      const writeNotice = vi.fn();
      const state = track(listProcessesByImage('node', { platform: 'linux', readdir, readFile, writeNotice }));

      await vi.advanceTimersByTimeAsync(QUERY_CAP_MS - 1);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(readdir).toHaveBeenCalledTimes(1);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/listProcessesByImage.*timed out/i) },
      });

      // Late readdir completion must not schedule any /proc/<pid>/cmdline reads.
      resolveDir(['100', '200']);
      await Promise.resolve();
      await Promise.resolve();
      expect(readFile).not.toHaveBeenCalled();
    });

    it('rejects listPidsByImage on Windows with its step name at the exact deadline when execFile never returns', async () => {
      const execFile = vi.fn(() => new Promise<{ stdout: string }>(() => {}));
      const writeNotice = vi.fn();
      const state = track(listPidsByImage('flutter_probe', { platform: 'win32', execFile, writeNotice }));

      await vi.advanceTimersByTimeAsync(QUERY_CAP_MS - 1);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/listPidsByImage.*timed out/i) },
      });
    });

    it('rejects waitForProcessesToExit on Windows at the exact deadline when execFile never returns', async () => {
      const waitMs = 2_000;
      const execFile = vi.fn(() => new Promise<{ stdout: string }>(() => {}));
      const writeNotice = vi.fn();
      const state = track(waitForProcessesToExit([process.pid], { platform: 'win32', execFile, timeoutMs: waitMs, writeNotice }));

      await vi.advanceTimersByTimeAsync(QUERY_CAP_MS + waitMs - 1);
      expect(state()).toEqual({ settled: false });

      await vi.advanceTimersByTimeAsync(1);
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: { message: expect.stringMatching(/waitForProcessesToExit.*timed out/i) },
      });
    });

    describe('slow-step notice (issue #1647)', () => {
      it('writes the notice through console.error by default, which survives a closed stderr pipe', async () => {
        // process.stderr.write on a pipe whose reader has gone raises an asynchronous EPIPE
        // 'error' that would end the worker; console.error swallows stream errors.
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const stderrWrite = vi.spyOn(process.stderr, 'write');
        try {
          const pid = process.pid;
          const pending = captureProcesses([pid], {
            platform: 'win32',
            execFile: vi.fn(
              () =>
                new Promise<{ stdout: string }>((resolve) =>
                  setTimeout(() => resolve({ stdout: JSON.stringify([`${pid}:100`]) }), SLOW_STEP_NOTICE_MS + 100)
                )
            ),
          });
          await vi.advanceTimersByTimeAsync(SLOW_STEP_NOTICE_MS + 100);
          await pending;

          expect(consoleError.mock.calls).toEqual([
            [`[process-table] captureProcesses still running after 5s (pids: ${pid})`],
          ]);
          expect(stderrWrite).not.toHaveBeenCalled();
        } finally {
          consoleError.mockRestore();
          stderrWrite.mockRestore();
        }
      });

      it('writes nothing when a step settles before 5s and clears its timer on settle', async () => {
        const notices: string[] = [];
        const pid = process.pid;
        const execFile = vi.fn(
          () =>
            new Promise<{ stdout: string }>((resolve) =>
              setTimeout(() => resolve({ stdout: JSON.stringify([`${pid}:100`]) }), SLOW_STEP_NOTICE_MS - 100)
            )
        );

        const pending = captureProcesses([pid], {
          platform: 'win32',
          execFile,
          writeNotice: (line) => notices.push(line),
        });
        // Must not write immediately when armed.
        expect(notices).toEqual([]);

        await vi.advanceTimersByTimeAsync(SLOW_STEP_NOTICE_MS - 100);
        await pending;
        expect(notices).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);

        // Advancing past 5s after settlement must still write nothing.
        await vi.advanceTimersByTimeAsync(SLOW_STEP_NOTICE_MS * 2);
        expect(notices).toEqual([]);
      });

      it('writes nothing and leaves no pending timer when a step settles fast or rejects fast', async () => {
        const notices: string[] = [];
        const pid = process.pid;
        await captureProcesses([pid], {
          platform: 'win32',
          execFile: vi.fn().mockResolvedValue({ stdout: JSON.stringify([`${pid}:100`]) }),
          writeNotice: (line) => notices.push(line),
        });
        expect(notices).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);

        await expect(
          listProcessesByImage('node', {
            platform: 'win32',
            writeNotice: (line) => notices.push(line),
          })
        ).rejects.toThrow(/unsupported/i);
        expect(notices).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);

        await vi.advanceTimersByTimeAsync(SLOW_STEP_NOTICE_MS * 2);
        expect(notices).toEqual([]);
      });

      it('writes exactly one line at 5s naming each public step (with pids only where present) and never repeats', async () => {
        const pid = process.pid;

        async function expectOneSlowNotice(
          start: (writeNotice: (line: string) => void) => Promise<unknown>,
          expectedLine: string
        ) {
          const notices: string[] = [];
          const state = track(start((line) => notices.push(line)));

          // Must not write at arm time or before 5s.
          expect(notices).toEqual([]);
          await vi.advanceTimersByTimeAsync(SLOW_STEP_NOTICE_MS - 1);
          expect(notices).toEqual([]);
          expect(state()).toEqual({ settled: false });

          // Writes exactly one line at 5s.
          await vi.advanceTimersByTimeAsync(1);
          expect(notices).toEqual([expectedLine]);

          // Does not repeat later while still running or when it finally times out.
          await vi.advanceTimersByTimeAsync(QUERY_CAP_MS + 10_000);
          expect(notices).toEqual([expectedLine]);
          expect(state().settled).toBe(true);
          expect(vi.getTimerCount()).toBe(0);
        }

        await expectOneSlowNotice(
          (writeNotice) =>
            captureProcesses([pid], {
              platform: 'win32',
              execFile: vi.fn(() => new Promise<{ stdout: string }>(() => {})),
              writeNotice,
            }),
          `[process-table] captureProcesses still running after 5s (pids: ${pid})\n`
        );

        await expectOneSlowNotice(
          (writeNotice) => {
            const execFile = vi.fn()
              .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:100`]) })
              .mockImplementationOnce(() => new Promise<{ stdout: string }>(() => {}));
            return captureProcesses([pid], { platform: 'win32', execFile, writeNotice }).then((cap) =>
              cap.waitForExit(undefined, 8_000)
            );
          },
          `[process-table] waitForExit still running after 5s (pids: ${pid})\n`
        );

        await expectOneSlowNotice(
          (writeNotice) => {
            const execFile = vi.fn()
              .mockResolvedValueOnce({ stdout: JSON.stringify([`${pid}:100`]) })
              .mockImplementationOnce(() => new Promise<{ stdout: string }>(() => {}));
            return captureProcesses([pid], { platform: 'win32', execFile, writeNotice }).then((cap) =>
              cap.endSurvivors('node')
            );
          },
          `[process-table] endSurvivors still running after 5s (pids: ${pid})\n`
        );

        await expectOneSlowNotice(
          (writeNotice) =>
            listProcessesByImage('node', {
              platform: 'linux',
              readdir: vi.fn(() => new Promise<string[]>(() => {})),
              writeNotice,
            }),
          '[process-table] listProcessesByImage still running after 5s\n'
        );

        await expectOneSlowNotice(
          (writeNotice) =>
            listPidsByImage('node', {
              platform: 'win32',
              execFile: vi.fn(() => new Promise<{ stdout: string }>(() => {})),
              writeNotice,
            }),
          '[process-table] listPidsByImage still running after 5s\n'
        );

        await expectOneSlowNotice(
          (writeNotice) =>
            waitForProcessesToExit([pid], {
              platform: 'win32',
              timeoutMs: 2_000,
              execFile: vi.fn(() => new Promise<{ stdout: string }>(() => {})),
              writeNotice,
            }),
          `[process-table] waitForProcessesToExit still running after 5s (pids: ${pid})\n`
        );
      });
    });

    it('rejects execFileBounded at the deadline without waiting for close, destroying stdio pipes', async () => {
      const { child, runExecFile, getCallback } = createControlledChild();
      const state = track(
        execFileBounded('powershell.exe', ['-Command', 'hang'], {
          timeout: 500,
          maxBuffer: 1024,
          windowsHide: true,
        }, runExecFile)
      );

      await vi.advanceTimersByTimeAsync(499);
      expect(state()).toEqual({ settled: false });
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.stdin.destroyed).toBe(false);
      expect(child.stdout.destroyed).toBe(false);
      expect(child.stderr.destroyed).toBe(false);

      // Child withholds 'close' until well after the deadline.
      await vi.advanceTimersByTimeAsync(1);
      expect(state()).toMatchObject({
        settled: true,
        ok: false,
        error: {
          code: 'ETIMEDOUT',
          killed: true,
          signal: 'SIGKILL',
          message: expect.stringContaining('Command timed out after 500ms: powershell.exe'),
        },
      });
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(child.stdin.destroyed).toBe(true);
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
      expect(child.unref).toHaveBeenCalledOnce();

      // Late close / callback after rejection must be ignored cleanly.
      child.emit('close', 1, 'SIGKILL');
      getCallback()?.(new Error('late'), '', '');
    });

    it('reports kill failure or prior exit in execFileBounded timeout errors without waiting for close', async () => {
      const falseKill = createControlledChild({ killImpl: () => false });
      const falseState = track(
        execFileBounded('cmd-false', [], { timeout: 200, maxBuffer: 1024, windowsHide: true }, falseKill.runExecFile)
      );
      await vi.advanceTimersByTimeAsync(200);
      expect(falseState()).toMatchObject({
        settled: true,
        ok: false,
        error: {
          code: 'ETIMEDOUT',
          killed: false,
          signal: null,
          message: expect.stringMatching(/returned false/),
        },
      });
      expect(falseKill.child.stdout.destroyed).toBe(true);

      const throwKill = createControlledChild({
        killImpl: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      });
      const throwState = track(
        execFileBounded('cmd-throw', [], { timeout: 200, maxBuffer: 1024, windowsHide: true }, throwKill.runExecFile)
      );
      await vi.advanceTimersByTimeAsync(200);
      expect(throwState()).toMatchObject({
        settled: true,
        ok: false,
        error: {
          code: 'ETIMEDOUT',
          killed: false,
          signal: null,
          message: expect.stringMatching(/threw:.*EPERM/),
        },
      });
      expect(throwKill.child.stderr.destroyed).toBe(true);

      const alreadyExited = createControlledChild({ exitCode: 0 });
      const exitedState = track(
        execFileBounded('cmd-exited', [], { timeout: 200, maxBuffer: 1024, windowsHide: true }, alreadyExited.runExecFile)
      );
      await vi.advanceTimersByTimeAsync(200);
      expect(alreadyExited.child.kill).not.toHaveBeenCalled();
      expect(exitedState()).toMatchObject({
        settled: true,
        ok: false,
        error: {
          code: 'ETIMEDOUT',
          killed: false,
          signal: null,
          message: expect.stringMatching(/already exited/),
        },
      });
      expect(alreadyExited.child.stdin.destroyed).toBe(true);
    });
  });

  it('ends a real spawned command when execFileBounded times out after child readiness (issue #1647)', async () => {
    // Fake only timeout timers so real process spawning and stdout readiness
    // run in wall time regardless of machine load before the timed window starts.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let spawnedChild: ChildProcess | undefined;
    const spyExecFile = ((
      file: string,
      args: readonly string[],
      options: Parameters<typeof realExecFile>[2],
      cb: Parameters<typeof realExecFile>[3]
    ) => {
      spawnedChild = realExecFile(file, args, options, cb);
      // Register with the suite's afterEach cleanup so a missed readiness can never strand it.
      child = spawnedChild;
      return spawnedChild;
    }) as unknown as typeof realExecFile;

    let spawnedPid: number | undefined;
    try {
      const running = execFileBounded(
        process.execPath,
        ['-e', "process.stdout.write(process.pid + '\\n'); setInterval(() => {}, 1000);"],
        { timeout: 500, maxBuffer: 1024 * 1024, windowsHide: true },
        spyExecFile
      );
      let settled = false;
      let caught: unknown;
      running.catch((err) => { settled = true; caught = err; });

      // Wait for child readiness in real time before advancing the timeout clock.
      const chunk = await new Promise<string>((resolve, reject) => {
        spawnedChild!.once('error', reject);
        spawnedChild!.stdout!.once('data', (data: Buffer | string) => resolve(String(data)));
      });
      spawnedPid = Number(chunk.trim());
      expect(Number.isInteger(spawnedPid) && spawnedPid > 0).toBe(true);
      expect(isProcessAlive(spawnedPid)).toBe(true);

      await vi.advanceTimersByTimeAsync(499);
      expect(settled).toBe(false);
      expect(isProcessAlive(spawnedPid)).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(caught).toMatchObject({
        code: 'ETIMEDOUT',
        killed: true,
        signal: 'SIGKILL',
        message: expect.stringContaining('timed out'),
      });
    } finally {
      vi.useRealTimers();
      if (spawnedChild && spawnedChild.exitCode === null && spawnedChild.signalCode === null && !spawnedChild.killed) {
        try { spawnedChild.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    expect(await waitForProcessesToExit([spawnedPid!], { timeoutMs: 3_000 })).toEqual([]);
  }, CASE_TIMEOUT_MS);
});
