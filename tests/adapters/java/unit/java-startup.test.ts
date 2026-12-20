import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startJvm, StartupExitError, stopJvm, useJvmStartup } from '../../../test-utils/helpers/java-startup.js';

describe('JVM startup announcement', () => {
  const guardedStart = useJvmStartup();

  beforeEach(() => {
    // Only the parent deadline is virtual. Child startup never races the clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => { vi.useRealTimers(); });

  function fakeJvm(script: string) {
    const { child, ready } = startJvm(['-e', script], /ready (\d+)/, {
      executable: process.execPath, timeoutMs: 100
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    return {
      child, ready,
      async dispose() {
        await stopJvm(child);
        await closed;
      }
    };
  }

  it('waits for a complete line across chunks', async () => {
    const jvm = fakeJvm("process.stdout.write('ready 1'); setImmediate(() => console.log('23')); setInterval(() => {}, 1000)");
    try {
      expect((await jvm.ready)[1]).toBe('123');
    } finally {
      await jvm.dispose();
    }
  });

  it('reports both tails and waits for exit before rejecting at the deadline', async () => {
    const jvm = fakeJvm("console.log('booting'); console.error('warning'); setInterval(() => {}, 1000)");
    try {
      await Promise.all([once(jvm.child.stdout, 'data'), once(jvm.child.stderr, 'data')]);
      const failure = expect(jvm.ready).rejects.toThrow(/100 ms.*ready.*alive.*stdout.*booting.*stderr.*warning/s);
      vi.advanceTimersByTime(100);
      await failure;
      expect(jvm.child.killed).toBe(true);
      expect(jvm.child.exitCode ?? jvm.child.signalCode).not.toBeNull();
    } finally {
      await jvm.dispose();
    }
  });

  it('distinguishes early exit from a timeout', async () => {
    const jvm = fakeJvm('process.exit(17)');
    try {
      await expect(jvm.ready).rejects.toBeInstanceOf(StartupExitError);
      await expect(jvm.ready).rejects.toThrow(/exited with code 17 after \d+ ms/);
    } finally {
      await jvm.dispose();
    }
  });

  it('accepts the announcement on stderr', async () => {
    const jvm = fakeJvm("console.error('ready 42'); setInterval(() => {}, 1000)");
    try {
      expect((await jvm.ready)[1]).toBe('42');
    } finally {
      await jvm.dispose();
    }
  });

  it('refuses to start when the test budget cannot fit the wait', () => {
    expect(() => guardedStart([], /ready/)).toThrow(/0 ms.*insufficient test time/);
  }, 30_000);

  it('reports time spent on a spawn failure', async () => {
    const { child, ready } = startJvm([], /ready/, { executable: 'nonexistent-jvm-for-startup-test' });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    await expect(ready).rejects.toThrow(/failed after \d+ ms.*ready.*ENOENT/);
    await closed;
  });
});
