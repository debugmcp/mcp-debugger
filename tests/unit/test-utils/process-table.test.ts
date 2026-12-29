/**
 * The process-table helper the close e2e assertions stand on (issue #885):
 * driven against a real child process, because its whole point is what the
 * OS says. The image check is what makes a "survivor" safe to kill — a pid
 * is reused within seconds, so without it the kill-on-failure path could hit
 * a stranger.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import {
  isProcessAlive,
  listPidsByImage,
  listProcessesByImage,
  waitForProcessesToExit
} from '../../test-utils/helpers/process-table.js';

describe('process-table helper (issue #885)', () => {
  let child: ChildProcess | undefined;

  afterEach(async () => {
    if (child && child.exitCode === null && !child.killed) {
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
        : `the scanner never listed even this worker (${process.pid}): PowerShell/CIM not answering on this runner`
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
    // be reported (and later killed) as the caller's process.
    expect(await waitForProcessesToExit([proc.pid!], { timeoutMs: 300, image: 'no-such-image-885' })).toEqual([]);

    proc.kill('SIGKILL');
    expect(await waitForProcessesToExit([proc.pid!], { timeoutMs: 5000, image: 'node' })).toEqual([]);
  }, CASE_TIMEOUT_MS);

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

      let procCalls = 0;
      const procResult = await settleWithTimers(
        listProcessesByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => {
            procCalls++;
            if (procCalls <= 2) throw new Error(`Call cancelled ${procCalls}`);
            return { stdout: JSON.stringify({ ProcessId: 77, CommandLine: 'flutter_probe.exe' }) };
          },
        })
      );
      expect(procResult).toEqual({ ok: true, value: [{ pid: 77, args: ['flutter_probe.exe'] }] });
      expect(procCalls).toBe(3);
    });

    it('throws after four calls with the attempt count in the message and the last error as cause', async () => {
      const errors = [
        new Error('fail 1'),
        new Error('fail 2'),
        new Error('fail 3'),
        Object.assign(new Error('fail 4'), { code: 1, stderr: 'Get-CimInstance : Call cancelled' }),
      ];
      let calls = 0;
      const outcome = await settleWithTimers(
        listProcessesByImage('flutter_probe', {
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
        expect(err.message).toMatch(/code=1.*fail 4.*Get-CimInstance : Call cancelled.*after 4 attempts/s);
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

      let procCalls = 0;
      expect(
        await listProcessesByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => {
            procCalls++;
            return { stdout: '' };
          },
        })
      ).toEqual([]);
      expect(procCalls).toBe(1);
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

    it('win32 listProcessesByImage: throws on malformed JSON and parses single, array, and null CommandLine', async () => {
      const malformedOutcome = await settleWithTimers(
        listProcessesByImage('flutter_probe', {
          platform: 'win32',
          execFile: async () => ({ stdout: '{"ProcessId": 123' }),
        })
      );
      expect(malformedOutcome.ok).toBe(false);
      if (!malformedOutcome.ok) {
        expect((malformedOutcome.error as Error).message).toMatch(/invalid JSON.*after 4 attempts/);
      }

      const single = await listProcessesByImage('flutter_probe', {
        platform: 'win32',
        execFile: async () => ({
          stdout: JSON.stringify({ ProcessId: 42, CommandLine: null }),
        }),
      });
      expect(single).toEqual([{ pid: 42, args: [] }]);

      const multi = await listProcessesByImage('flutter_probe', {
        platform: 'win32',
        execFile: async () => ({
          stdout: JSON.stringify([
            { ProcessId: 100, CommandLine: 'C:\\app\\flutter_probe.exe --flag' },
            { ProcessId: 200, CommandLine: null },
          ]),
        }),
      });
      expect(multi).toEqual([
        { pid: 100, args: ['C:\\app\\flutter_probe.exe', '--flag'] },
        { pid: 200, args: [] },
      ]);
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
});
