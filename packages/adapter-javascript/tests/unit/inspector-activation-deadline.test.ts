/**
 * The JavaScript attach's wait for an inspector after the signal keeps its
 * stated bound (issue #1339): the adapter packages' first loop on the shared
 * Deadline.
 *
 * The wait is 5,000 ms by default. Each probe and each ownership query in it
 * is given the time that remains, and one that ignores what it is given is
 * abandoned 250 ms after the window (the grace a request already sent may
 * take to answer). The cases below stall one dependency at a time, each
 * honouring a different one of the three mechanisms (its own timeout, its
 * abort signal, nothing), so no mechanism can mask the absence of another.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { AdapterError, AdapterErrorCode } from '@debugmcp/shared';
import {
  activateInspector,
  pidViaInspector,
  probeInspector,
  SignalledActivationError,
  type InspectorActivationOptions,
  type InspectorProbe,
  type InspectorTarget
} from '../../src/utils/inspector-activation.js';

const WINDOW_MS = 5000;
const GRACE_MS = 250;

const closed: InspectorProbe = { status: 'closed' };
const inspector = (title: string): InspectorProbe => ({ status: 'inspector', targets: [{ id: '0', title, type: 'node' }] });

type ListTargets = (host: string, port: number, timeoutMs?: number, signal?: AbortSignal) => Promise<InspectorProbe>;
type PidOf = (target: InspectorTarget, timeoutMs?: number, signal?: AbortSignal) => Promise<number | undefined>;

/** The options of a Linux attach by PID 4242 whose port is closed before the signal; `after` answers every probe after it. */
function options(after: ListTargets, extra: Partial<InspectorActivationOptions> = {}): InspectorActivationOptions {
  let first = true;
  const listTargets: ListTargets = (host, port, timeoutMs, signal) => {
    if (first) {
      first = false;
      return Promise.resolve(closed);
    }
    return after(host, port, timeoutMs, signal);
  };
  return {
    pid: 4242,
    platform: 'linux',
    container: false,
    processExists: () => true,
    isNodeProcess: async () => true,
    inspectorSignalDisabled: async () => false,
    selfPid: 1,
    signal: vi.fn(),
    listTargets: listTargets as InspectorActivationOptions['listTargets'],
    pidOf: (async () => undefined) as InspectorActivationOptions['pidOf'],
    ...extra
  };
}

/** Run an activation on the fake clock; when it settled (virtual ms) and how. */
async function settle(opts: InspectorActivationOptions, limitMs = 20_000): Promise<{ at?: number; value?: unknown; error?: Error }> {
  const started = Date.now();
  const outcome: { at?: number; value?: unknown; error?: Error } = {};
  void activateInspector(opts).then(
    (value) => { outcome.at = Date.now() - started; outcome.value = value; },
    (error: Error) => { outcome.at = Date.now() - started; outcome.error = error; }
  );
  for (let elapsed = 0; elapsed < limitMs && outcome.at === undefined; elapsed += 10) {
    await vi.advanceTimersByTimeAsync(10);
  }
  return outcome;
}

const noneAppeared = /^JavaScript attach: PID 4242 was signalled to open its inspector, but none appeared on 127\.0\.0\.1:9229 within 5000 ms/;
const notVerified = /^JavaScript attach: PID 4242 was signalled to open its inspector, and an inspector answered on 127\.0\.0\.1:9229 \(.*\), but whose it is could not be verified within 5000 ms, so this attach did not take it/;

describe('activateInspector keeps its wait after the signal (issue #1339)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a probe that never answers, whatever it is given, is abandoned at the window plus the grace', async () => {
    vi.useFakeTimers();
    const { at, error } = await settle(options(() => new Promise(() => {})));

    expect(at).toBeDefined();
    expect(at!).toBeGreaterThanOrEqual(WINDOW_MS);
    expect(at!).toBeLessThanOrEqual(WINDOW_MS + GRACE_MS);
    expect(error).toBeInstanceOf(SignalledActivationError);
    expect(error!.message).toMatch(noneAppeared);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a probe that keeps only its own timeout is given what remains, so the wait ends at the window', async () => {
    vi.useFakeTimers();
    const given: number[] = [];
    const ownTimeoutOnly: ListTargets = (_h, _p, timeoutMs = 1000) => {
      given.push(timeoutMs);
      return new Promise((resolve) => {
        setTimeout(() => resolve({ status: 'other', detail: `no answer from /json/list within ${timeoutMs} ms` }), timeoutMs);
      });
    };

    const { at, error } = await settle(options(ownTimeoutOnly));

    expect(at).toBe(WINDOW_MS);
    expect(error!.message).toMatch(noneAppeared);
    // The last probe got what was left of the window, not its own 1000 ms.
    expect(given.at(-1)!).toBeLessThan(1000);
    expect(Math.max(...given)).toBeLessThanOrEqual(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a probe that keeps only its abort signal is abandoned at the backstop, told so by its signal, and the wait answers there', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    // It answers only when abandoned, and then with an inspector. The wait
    // has answered by then (its backstop's rejection reaches the caller
    // before the probe's answer does), so no ownership query can start; the
    // attempt's own check of a late answer is pinned by the case where the
    // answer comes before any timer has run, below.
    const signalOnly: ListTargets = (_h, _p, _timeoutMs, signal) => {
      if (signal) signals.push(signal);
      return new Promise((resolve) => {
        signal?.addEventListener('abort', () => resolve(inspector('C:_app_server.js')), { once: true });
      });
    };
    const pidOf = vi.fn(async () => undefined);

    const { at, error } = await settle(options(signalOnly, { pidOf: pidOf as InspectorActivationOptions['pidOf'] }));
    await vi.advanceTimersByTimeAsync(10);

    expect(at).toBeDefined();
    expect(at!).toBeLessThanOrEqual(WINDOW_MS + GRACE_MS);
    expect(error!.message).toMatch(noneAppeared);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.at(-1)!.aborted).toBe(true);
    expect(pidOf).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  /** A clock the test moves by hand; its timers run only when the test runs them. */
  function handClock() {
    let now = 0;
    let seq = 0;
    const timers = new Map<number, { at: number; cb: () => void }>();
    return {
      clock: {
        now: () => now,
        setTimeout: (cb: () => void, ms: number) => {
          timers.set(++seq, { at: now + ms, cb });
          return seq;
        },
        clearTimeout: (handle: unknown) => {
          timers.delete(handle as number);
        }
      },
      set: (t: number): void => {
        now = t;
      },
      fireNext: (): void => {
        const [next] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at);
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].cb();
      }
    };
  }

  const microtasks = async (): Promise<void> => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };

  it.each(['other', 'inspector'] as const)('a probe that answers (%s) past the backstop before any timer has run is not acted on: none appeared, and the last probe named is the last in time', async (status) => {
    const h = handClock();
    let probes = 0;
    let answerLate!: (probe: InspectorProbe) => void;
    const after: ListTargets = () => {
      probes += 1;
      if (probes === 1) return Promise.resolve({ status: 'other', detail: 'the probe in time' });
      return new Promise<InspectorProbe>((resolve) => { answerLate = resolve; });
    };
    const pidOf = vi.fn(async () => undefined);
    const outcome: { done?: boolean; error?: Error } = {};
    void activateInspector(options(after, { clock: h.clock, deadlineMs: 400, pollMs: 100, pidOf: pidOf as InspectorActivationOptions['pidOf'] })).then(
      () => { outcome.done = true; },
      (error: Error) => { outcome.done = true; outcome.error = error; }
    );
    await microtasks();
    // The poll interval ends: the second probe goes out and stays out.
    h.fireNext();
    await microtasks();
    expect(probes).toBe(2);
    // Past the window and its grace, with no timer run, the probe answers.
    h.set(400 + GRACE_MS + 50);
    answerLate(status === 'other' ? { status: 'other', detail: 'the probe too late' } : inspector('late.js'));
    await microtasks();

    expect(outcome.done).toBe(true);
    expect(outcome.error).toBeInstanceOf(SignalledActivationError);
    expect(outcome.error!.message).toMatch(/none appeared on 127\.0\.0\.1:9229 within 400 ms \(last probe: the probe in time\)/);
    expect(pidOf).not.toHaveBeenCalled();
  });

  it('a wait that cannot be made after the signal is a failure that says the signal was sent', async () => {
    // A clock that calls back from inside setTimeout is refused at creation.
    const inline = { now: () => 0, setTimeout: (cb: () => void) => { cb(); return 1; }, clearTimeout: () => {} };
    const signal = vi.fn();
    const error = await activateInspector(options(() => Promise.resolve(closed), { clock: inline, signal })).then(() => undefined, (e: unknown) => e);

    expect(signal).toHaveBeenCalledWith(4242);
    expect(error).toBeInstanceOf(SignalledActivationError);
    expect((error as Error).message).toMatch(/^JavaScript attach: PID 4242 was signalled to open its inspector, but deadline: the clock called back from inside setTimeout/);
  });

  it('an ownership query the window cuts off is a failure that says the owner could not be verified, never "ours"', async () => {
    vi.useFakeTimers();
    const given: number[] = [];
    const started = Date.now();
    // The port stays closed until 4,800 ms; then an inspector answers whose
    // owner takes 500 ms to tell, and is another process.
    const late: ListTargets = async () => (Date.now() - started >= 4800 ? inspector('foreign.js') : closed);
    const aborted: boolean[] = [];
    const pidOf: PidOf = (_target, timeoutMs = 1500, signal) => {
      given.push(timeoutMs);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(timeoutMs < 500 ? undefined : 9999), Math.min(timeoutMs, 500));
        signal?.addEventListener('abort', () => { aborted.push(true); clearTimeout(timer); resolve(undefined); }, { once: true });
      });
    };

    const { at, value, error } = await settle(options(late, { pidOf: pidOf as InspectorActivationOptions['pidOf'] }));

    expect(value).toBeUndefined();
    expect(error).toBeInstanceOf(SignalledActivationError);
    expect(error!.message).toMatch(notVerified);
    expect(at!).toBeLessThanOrEqual(WINDOW_MS);
    // The query keeps its own time; the window, not a shortened timeout, is what cut it off,
    // and it was told so at the window.
    expect(given).toEqual([1500]);
    expect(aborted).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an ownership query that completes and cannot tell keeps the old verdict: the inspector the signal opened is taken', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const soon: ListTargets = async () => (Date.now() - started >= 100 ? inspector('C:_app_server.js') : closed);
    const pidOf: PidOf = () => new Promise((resolve) => setTimeout(() => resolve(undefined), 50));

    const { value, error } = await settle(options(soon, { pidOf: pidOf as InspectorActivationOptions['pidOf'] }));

    expect(error).toBeUndefined();
    expect(value).toEqual({ host: '127.0.0.1', port: 9229, alreadyActive: false, title: 'C:_app_server.js' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an ownership query that names another process inside the window refuses it, as before', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const soon: ListTargets = async () => (Date.now() - started >= 100 ? inspector('foreign.js') : closed);
    const pidOf: PidOf = () => new Promise((resolve) => setTimeout(() => resolve(9999), 500));

    const { error } = await settle(options(soon, { pidOf: pidOf as InspectorActivationOptions['pidOf'] }));

    expect(error).toBeInstanceOf(SignalledActivationError);
    expect(error!.message).toMatch(/already held by a Node inspector for a different process \(PID 9999: foreign\.js\)/);
  });

  it('an inspector that first answers inside the grace is not verified, and no ownership query is started for it', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    // The probe sent last inside the window answers 100 ms after it, with an inspector.
    const late: ListTargets = (_h, _p, _t) => {
      const now = Date.now() - started;
      if (now < 4900) return Promise.resolve(closed);
      return new Promise((resolve) => setTimeout(() => resolve(inspector('C:_app_server.js')), WINDOW_MS + 100 - now));
    };
    const pidOf = vi.fn(async () => 4242);

    const { at, error } = await settle(options(late, { pidOf: pidOf as InspectorActivationOptions['pidOf'] }));

    expect(at!).toBeLessThanOrEqual(WINDOW_MS + GRACE_MS);
    expect(error).toBeInstanceOf(SignalledActivationError);
    expect(error!.message).toMatch(notVerified);
    expect(pidOf).not.toHaveBeenCalled();
  });

  it('looks at least once, even when the window is no longer than one poll interval', async () => {
    vi.useFakeTimers();
    const after = vi.fn(async () => closed);

    const { at, error } = await settle(options(after, { deadlineMs: 100, pollMs: 100 }));

    expect(after).toHaveBeenCalled();
    expect(at).toBe(100);
    expect(error!.message).toMatch(/none appeared on 127\.0\.0\.1:9229 within 100 ms/);
  });

  it('an ownership query that keeps only its abort signal is cut off at the window plus the grace', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const late: ListTargets = async () => (Date.now() - started >= 4800 ? inspector('C:_app_server.js') : closed);
    const signals: AbortSignal[] = [];
    const pidOf: PidOf = (_target, _timeoutMs, signal) => {
      if (signal) signals.push(signal);
      return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(undefined), { once: true }));
    };

    const { at, error } = await settle(options(late, { pidOf: pidOf as InspectorActivationOptions['pidOf'] }));

    expect(at).toBeDefined();
    expect(at!).toBeLessThanOrEqual(WINDOW_MS + GRACE_MS);
    expect(error).toBeInstanceOf(SignalledActivationError);
    expect(error!.message).toMatch(notVerified);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer when the inspector appears early', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const early: ListTargets = async () => (Date.now() - started >= 300 ? inspector('node[4242]') : closed);

    const { at, value } = await settle(options(early, { pidOf: (async () => 4242) as InspectorActivationOptions['pidOf'] }));

    expect(at!).toBeLessThan(1000);
    expect(value).toMatchObject({ alreadyActive: false, title: 'node[4242]' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, 0, -5])('refuses a wait of %d ms before it probes or signals anything', async (deadlineMs) => {
    const listTargets = vi.fn(async () => closed);
    const signal = vi.fn();
    let caught: unknown;
    try {
      await activateInspector({ ...options(listTargets), listTargets, signal, deadlineMs });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AdapterError);
    expect(caught).not.toBeInstanceOf(SignalledActivationError);
    expect((caught as AdapterError).code).toBe(AdapterErrorCode.ENVIRONMENT_INVALID);
    expect((caught as Error).message).toMatch(/^JavaScript attach: deadlineMs: /);
    expect(signal).not.toHaveBeenCalled();
    expect(listTargets).not.toHaveBeenCalled();
  });

  it('names the window it kept when one is given', async () => {
    vi.useFakeTimers();
    const { at, error } = await settle(options(async () => closed, { deadlineMs: 350, pollMs: 100 }));

    expect(at).toBe(350);
    expect(error!.message).toMatch(/none appeared on 127\.0\.0\.1:9229 within 350 ms/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** A server that accepts connections and never answers; it records when each one closes. */
async function silentServer(): Promise<{ server: http.Server; closedConnections: () => number; opened: () => number }> {
  let opened = 0;
  let closedCount = 0;
  const server = http.createServer(() => { /* never answers */ });
  server.on('connection', (socket: Socket) => {
    opened++;
    socket.on('close', () => { closedCount++; });
  });
  return { server, closedConnections: () => closedCount, opened: () => opened };
}

/**
 * The probes a real activation makes, for a listener that owns its port from
 * the start. The probe before the signal is answered "closed" (the port
 * refused it); every probe after the signal goes to the real probeInspector
 * with the time and the abort signal the wait hands it, and is recorded.
 *
 * Why the first answer is scripted: "refused, then listening" on one real
 * port needs the port free before the signal and bound after it, and a port
 * that is free can be taken by any other process in between (the race the
 * attach suites removed in #1243). A listener on port 0, read back, has no
 * such window. What this gives up is only the default `listTargets`, which
 * forwards the same two arguments to the same probe.
 */
function refusedThenReal(): {
  listTargets: InspectorActivationOptions['listTargets'];
  given: Array<{ timeoutMs?: number; abandoned?: AbortSignal }>;
} {
  let first = true;
  const given: Array<{ timeoutMs?: number; abandoned?: AbortSignal }> = [];
  const listTargets: ListTargets = (host, port, timeoutMs, abandoned) => {
    if (first) {
      first = false;
      return Promise.resolve(closed);
    }
    given.push({ timeoutMs, abandoned });
    return probeInspector(host, port, timeoutMs, abandoned);
  };
  return { listTargets: listTargets as InspectorActivationOptions['listTargets'], given };
}

async function listenOnAnyPort(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe('activateInspector against a real silent listener (issue #1339)', () => {
  it('cuts the real /json/list probe in flight at the window and closes its connection', async () => {
    const silent = await silentServer();
    const port = await listenOnAnyPort(silent.server);
    const { listTargets, given } = refusedThenReal();
    const signal = vi.fn();
    try {
      const started = Date.now();
      let caught: unknown;
      try {
        await activateInspector({
          pid: 4242,
          port,
          platform: 'win32',
          processExists: () => true,
          selfPid: 1,
          signal,
          listTargets,
          pidOf: (async () => undefined) as InspectorActivationOptions['pidOf'],
          deadlineMs: 400,
          pollMs: 100
        });
      } catch (err) {
        caught = err;
      }
      const elapsed = Date.now() - started;
      expect(signal).toHaveBeenCalledOnce();
      expect(caught).toBeInstanceOf(SignalledActivationError);
      expect((caught as Error).message).toMatch(new RegExp(`none appeared on 127\.0\.0\.1:${port} within 400 ms`));
      // 400 ms and the grace, with room for a loaded machine; the old probe ran on for its own 1,000 ms.
      expect(elapsed).toBeLessThan(400 + GRACE_MS + 200);
      // Each real probe was given what remained of the wait, and its abort signal.
      expect(given.length).toBeGreaterThan(0);
      for (const probe of given) {
        expect(probe.timeoutMs!).toBeLessThanOrEqual(400);
        expect(probe.abandoned).toBeInstanceOf(AbortSignal);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(silent.opened()).toBeGreaterThan(0);
      expect(silent.closedConnections()).toBe(silent.opened());
    } finally {
      silent.server.closeAllConnections?.();
      await new Promise<void>((resolve) => silent.server.close(() => resolve()));
    }
  }, 10_000);
});

describe('the probes honour an abort signal (issue #1339)', () => {
  it('probeInspector ends at the abort, destroying its connection', async () => {
    const silent = await silentServer();
    await new Promise<void>((resolve) => silent.server.listen(0, '127.0.0.1', resolve));
    const { port } = silent.server.address() as AddressInfo;
    try {
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 50);
      const probe = await probeInspector('127.0.0.1', port, 10_000, controller.signal);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(probe.status).toBe('other');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(silent.closedConnections()).toBe(silent.opened());
    } finally {
      silent.server.closeAllConnections?.();
      await new Promise<void>((resolve) => silent.server.close(() => resolve()));
    }
  }, 15_000);

  it('probeInspector answers at once for a signal already aborted, and opens nothing', async () => {
    const silent = await silentServer();
    await new Promise<void>((resolve) => silent.server.listen(0, '127.0.0.1', resolve));
    const { port } = silent.server.address() as AddressInfo;
    try {
      const probe = await probeInspector('127.0.0.1', port, 10_000, AbortSignal.abort());
      expect(probe.status).toBe('other');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(silent.opened()).toBe(0);
    } finally {
      await new Promise<void>((resolve) => silent.server.close(() => resolve()));
    }
  });

  it('pidViaInspector ends at the abort on a WebSocket that is accepted and never answered', async () => {
    const server = http.createServer();
    const upgraded = new Set<{ destroy(): void }>();
    server.on('upgrade', (req, socket) => {
      upgraded.add(socket);
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      // and then silence: no CDP answer, no close frame
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 100);
      const pid = await pidViaInspector(`ws://127.0.0.1:${port}/t1`, 10_000, controller.signal);
      expect(pid).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      for (const socket of upgraded) socket.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});

describe('activateInspector\'s default ownership query (issue #1339)', () => {
  it('is cut off at the window, and an inspector whose owner it could not tell in time is not taken', async () => {
    let port = 0;
    const upgraded = new Set<{ destroy(): void }>();
    // A Node-shaped inspector whose title names no pid and whose WebSocket is
    // accepted and never answered: the ownership query can only time out.
    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ id: 't1', title: 'server.js', type: 'node', url: 'file://', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/t1` }]));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    server.on('upgrade', (req, socket) => {
      upgraded.add(socket);
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    port = await listenOnAnyPort(server);
    const { listTargets } = refusedThenReal();
    const signal = vi.fn();
    try {
      const started = Date.now();
      let caught: unknown;
      try {
        await activateInspector({
          pid: 4242,
          port,
          platform: 'win32',
          processExists: () => true,
          selfPid: 1,
          signal,
          // The real probe after the signal; the ownership query is the default one.
          listTargets,
          deadlineMs: 400,
          pollMs: 100
        });
      } catch (err) {
        caught = err;
      }
      const elapsed = Date.now() - started;
      expect(signal).toHaveBeenCalledOnce();
      // The owner could not be told before the window closed: never taken as ours.
      expect(caught).toBeInstanceOf(SignalledActivationError);
      expect((caught as Error).message).toMatch(new RegExp(
        `^JavaScript attach: PID 4242 was signalled to open its inspector, and an inspector answered on 127\\.0\\.0\\.1:${port} \\(server\\.js\\), but whose it is could not be verified within 400 ms`
      ));
      // At the window: its own 1,500 ms would have outlasted the wait and its grace.
      expect(elapsed).toBeLessThan(400 + GRACE_MS + 200);
    } finally {
      for (const socket of upgraded) socket.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);
});
