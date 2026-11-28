/**
 * The default `/json/list` probe of the JavaScript attach's inspector wait
 * (issue #1339): after the signal it is given what remains of the wait. The
 * transport is a double, so there is no port at all: the probe before the
 * signal is refused (ECONNREFUSED, the port is closed) and every probe after
 * it is a request that never answers, which ends only by the probe's own
 * timeout. That timeout is the time the wait handed it, or the probe's own
 * 1,000 ms if the default probe dropped what it was given.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

interface FakeRequest extends EventEmitter {
  destroyed: boolean;
  destroyedAt?: number;
  destroy(): void;
}

const requests: FakeRequest[] = [];

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  const get = vi.fn(() => {
    const request = new EventEmitter() as FakeRequest;
    request.destroyed = false;
    request.destroy = () => {
      request.destroyed = true;
      request.destroyedAt = Date.now();
    };
    requests.push(request);
    if (requests.length === 1) {
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9229'), { code: 'ECONNREFUSED' });
      queueMicrotask(() => request.emit('error', refused));
    }
    return request;
  });
  return { ...actual, get, default: { ...actual, get } };
});

const { activateInspector, SignalledActivationError } = await import('../../src/utils/inspector-activation.js');

describe('the default probe of the inspector wait (issue #1339)', () => {
  afterEach(() => {
    vi.useRealTimers();
    requests.length = 0;
  });

  it('is given what remains of the wait, so the wait ends at its window and the probe\'s request is destroyed there', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const outcome: { at?: number; error?: Error } = {};
    void activateInspector({
      pid: 4242,
      platform: 'win32',
      processExists: () => true,
      selfPid: 1,
      signal: vi.fn(),
      pidOf: async () => undefined,
      deadlineMs: 400,
      pollMs: 100
    }).then(
      () => { outcome.at = Date.now() - started; },
      (error: Error) => { outcome.at = Date.now() - started; outcome.error = error; }
    );
    for (let elapsed = 0; elapsed < 5000 && outcome.at === undefined; elapsed += 10) {
      await vi.advanceTimersByTimeAsync(10);
    }

    expect(outcome.error).toBeInstanceOf(SignalledActivationError);
    expect(outcome.error!.message).toMatch(/none appeared on 127\.0\.0\.1:9229 within 400 ms/);
    // At the window, not at the backstop: the probe's own timeout was the window's.
    expect(outcome.at).toBe(400);
    expect(requests.length).toBeGreaterThan(1);
    const probe = requests[1];
    expect(probe.destroyedAt! - started).toBe(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is given the wait\'s abandonment signal too, so a probe cut off at the backstop is destroyed even when its own timeout never runs', async () => {
    // The probe's own timeout is a global timer, faked and never advanced here;
    // the wait runs on a clock of its own that the test moves.
    vi.useFakeTimers();
    let now = 0;
    let seq = 0;
    const timers = new Map<number, { at: number; cb: () => void }>();
    const clock = {
      now: () => now,
      setTimeout: (cb: () => void, ms: number) => {
        timers.set(++seq, { at: now + ms, cb });
        return seq;
      },
      clearTimeout: (handle: unknown) => {
        timers.delete(handle as number);
      }
    };
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 50; i++) await Promise.resolve();
    };
    let error: Error | undefined;
    let done = false;
    void activateInspector({
      pid: 4242,
      platform: 'win32',
      processExists: () => true,
      selfPid: 1,
      signal: vi.fn(),
      pidOf: async () => undefined,
      deadlineMs: 400,
      pollMs: 100,
      clock
    }).then(
      () => { done = true; },
      (failure: Error) => { done = true; error = failure; }
    );
    await flush();
    for (let i = 0; i < 20 && !done; i++) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].cb();
      await flush();
    }

    expect(error).toBeInstanceOf(SignalledActivationError);
    expect(error!.message).toMatch(/none appeared on 127\.0\.0\.1:9229 within 400 ms/);
    expect(requests.length).toBe(2);
    // Its own timeout never ran: only the abandonment signal could have destroyed it.
    expect(requests[1].destroyed).toBe(true);
  });
});
