import { describe, expect, it } from 'vitest';
import { startJvm, StartupExitError } from '../../../e2e/java-startup.js';

function fakeJvm(script: string, timeoutMs = 5_000) {
  return startJvm(['-e', script], /ready (\d+)/, { executable: process.execPath, timeoutMs });
}

describe('JVM startup announcement', () => {
  it('waits for the complete delayed line across chunks', async () => {
    const { child, ready } = fakeJvm("process.stdout.write('ready 1'); setTimeout(() => console.log('23'), 150)");
    try {
      expect((await ready)[1]).toBe('123');
    } finally {
      child.kill();
    }
  });

  it('reports both tails and kills a live child at the deadline', async () => {
    const start = Date.now();
    const { child, ready } = fakeJvm("console.log('booting'); console.error('warning'); setInterval(() => {}, 1000)", 1_500);
    try {
      await expect(ready).rejects.toThrow(/1500 ms.*ready.*alive.*stdout.*booting.*stderr.*warning/s);
      expect(Date.now() - start).toBeGreaterThanOrEqual(1_450);
      expect(Date.now() - start).toBeLessThan(4_000);
      expect(child.killed).toBe(true);
      await expect.poll(() => child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      child.kill();
    }
  });

  it('distinguishes early exit from a timeout', async () => {
    const { ready } = fakeJvm('process.exit(17)');
    await expect(ready).rejects.toBeInstanceOf(StartupExitError);
    await expect(ready).rejects.toThrow(/exited.*code 17/);
  });

  it('accepts the announcement on stderr', async () => {
    const { ready } = fakeJvm("console.error('ready 42')");
    expect((await ready)[1]).toBe('42');
  });
});
