/**
 * Every way the JavaScript attach's ownership check can end, under the
 * inspector wait's deadline (issue #1339). The inspector answers after the
 * signal; whose it is decides the verdict, and the window decides whether
 * that question was answered in time. A check the window cut off is never
 * "ours": it is a failure that says the owner could not be verified. An
 * inspector first seen in the grace starts no check at all.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { activateInspector, type InspectorProbe } from '../../src/utils/inspector-activation.js';

type Ending =
  | 'ours' | 'foreign' | 'unknown'
  | 'late-ours' | 'late-foreign' | 'late-unknown'
  | 'never' | 'reject' | 'probe-grace' | 'probe-never';

const ENDINGS: Ending[] = ['ours', 'foreign', 'unknown', 'late-ours', 'late-foreign', 'late-unknown', 'never', 'reject', 'probe-grace', 'probe-never'];

describe('every ending of the inspector wait\'s ownership check (issue #1339)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(ENDINGS)('%s', async (ending) => {
    vi.useFakeTimers();
    let first = true;
    const pidOf = vi.fn((): Promise<number | undefined> => {
      if (ending === 'never') return new Promise<number | undefined>(() => {});
      if (ending === 'reject') return Promise.reject(new Error('ownership refused'));
      const delay = ending.startsWith('late-') ? 1100 : 100;
      const owner = ending.endsWith('ours') ? 4242 : ending.endsWith('foreign') ? 9999 : undefined;
      return new Promise<number | undefined>((resolve) => setTimeout(() => resolve(owner), delay));
    });
    const listTargets = async (): Promise<InspectorProbe> => {
      if (first) {
        first = false;
        return { status: 'closed' };
      }
      if (ending === 'probe-never') return new Promise<InspectorProbe>(() => {});
      if (ending === 'probe-grace') await new Promise((resolve) => setTimeout(resolve, 1100));
      return { status: 'inspector', targets: [{ title: 'app.js', type: 'node' }] };
    };
    let outcome: { value?: unknown; error?: Error } | undefined;
    void activateInspector({
      pid: 4242,
      selfPid: 1,
      platform: 'win32',
      processExists: () => true,
      signal: () => {},
      deadlineMs: 1000,
      listTargets,
      pidOf
    }).then((value) => { outcome = { value }; }, (error: Error) => { outcome = { error }; });
    await vi.advanceTimersByTimeAsync(1500);

    if (ending === 'ours' || ending === 'unknown') {
      // In time: the target's own PID, or a check that completed and could not tell (the verdict kept from before).
      expect(outcome?.value).toMatchObject({ alreadyActive: false });
    } else {
      expect(outcome?.value).toBeUndefined();
      const message = outcome?.error?.message ?? '';
      if (ending === 'foreign') expect(message).toContain('different process');
      else if (ending === 'reject') expect(message).toContain('ownership refused');
      else if (ending === 'probe-never') expect(message).toContain('none appeared');
      else expect(message).toContain('could not be verified');
    }
    if (ending === 'probe-grace' || ending === 'probe-never') expect(pidOf).not.toHaveBeenCalled();
  });
});
