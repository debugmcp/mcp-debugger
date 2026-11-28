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
});
