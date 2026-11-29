/**
 * Fixed cases for the Deadline primitive (issue #1339): the orderings the
 * timers used to decide, the refusal of a clock that calls back
 * synchronously, re-entry from inside the callbacks the deadline invokes,
 * and the hazards of the structure itself (a throw inside an entry, timer
 * callbacks that are stale or duplicated). The model-based test
 * (deadline-model.test.ts) covers the same contract at random; these pin
 * the cases by name.
 *
 * Every case but one runs on a hand clock the test owns: time moves only
 * when the test moves it, and a timer runs only when the test runs it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getEventListeners } from 'node:events';
import { deadline, DeadlineExpired, type Deadline, type DeadlineSend, type MonotonicClock } from '@debugmcp/shared';

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

interface HandTimer {
  readonly id: number;
  readonly at: number;
  readonly cb: () => void;
}

/** A clock whose time and timers only the test moves. */
function handClock(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map<number, HandTimer>();
  /** Callbacks of timers the deadline cleared, kept so a test can run them anyway. */
  const cleared: Array<() => void> = [];
  let reads = 0;
  const clock: MonotonicClock = {
    now: () => {
      reads += 1;
      return now;
    },
    setTimeout: (cb: () => void, ms: number) => {
      const id = ++seq;
      timers.set(id, { id, at: now + ms, cb });
      return id;
    },
    clearTimeout: (handle: unknown) => {
      const timer = timers.get(handle as number);
      if (timer) {
        cleared.push(timer.cb);
        timers.delete(timer.id);
      }
    }
  };
  const armed = (): HandTimer[] => [...timers.values()].sort((a, b) => a.at - b.at || a.id - b.id);
  return {
    clock,
    cleared,
    armed,
    dueTimes: (): number[] => armed().map((t) => t.at),
    now: (): number => now,
    reads: (): number => reads,
    set: (t: number): void => {
      now = t;
    },
    /** Run one armed timer at time t (its due time by default); it is consumed. */
    fire: (timer: HandTimer, t = Math.max(now, timer.at)): void => {
      timers.delete(timer.id);
      now = t;
      timer.cb();
    },
    /** Run the earliest armed timer at time t (its due time by default). */
    fireNext: (t?: number): void => {
      const [first] = armed();
      if (!first) throw new Error('no timer is armed');
      timers.delete(first.id);
      now = t ?? Math.max(now, first.at);
      first.cb();
    }
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** How a promise settled, without consuming it twice. */
function watch<T>(promise: Promise<T>): { state: 'pending' | 'resolved' | 'rejected'; value?: T; why?: string; error?: unknown } {
  const outcome: { state: 'pending' | 'resolved' | 'rejected'; value?: T; why?: string; error?: unknown } = { state: 'pending' };
  promise.then(
    (value) => {
      outcome.state = 'resolved';
      outcome.value = value;
    },
    (error: unknown) => {
      outcome.state = 'rejected';
      outcome.error = error;
      if (error instanceof DeadlineExpired) outcome.why = error.why;
    }
  );
  return outcome;
}

const never = (): Promise<never> => new Promise<never>(() => {});

describe('orderings the timers no longer decide', () => {
  it('admission is one reading; the reading after send applies what send ran past', async () => {
    const h = handClock();
    let armedReads = false;
    let reads = 0;
    // Before send the clock reads 99 (1 ms left); every reading after it reads 351 (past the backstop).
    const clock: MonotonicClock = {
      ...h.clock,
      now: () => {
        if (!armedReads) return 0;
        reads += 1;
        return reads === 1 ? 99 : 351;
      }
    };
    const d = deadline(100, { clock });
    armedReads = true;
    let readsBeforeSend = -1;
    const r = watch(d.request(() => {
      readsBeforeSend = reads;
      return never();
    }));
    expect(readsBeforeSend).toBe(1);
    await flush();
    expect(r).toMatchObject({ state: 'rejected', why: 'backstop' });
    d.dispose();
    expect(h.armed()).toEqual([]);
  });

  it('a sleep is not answered by a timer that runs before its wake time', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const s = watch(d.sleep(50));
    const [wake] = h.armed();
    expect(wake.at).toBe(50);
    h.fire(wake, 40);
    await flush();
    expect(s.state).toBe('pending');
    h.fireNext();
    await flush();
    expect(s).toMatchObject({ state: 'resolved', value: 'slept' });
    d.dispose();
  });

  it('an abort listener that runs past the backstop does not postpone it', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    d.signal.addEventListener('abort', () => h.set(400));
    const r = watch(d.request(never));
    h.fireNext(100);
    await flush();
    expect({ state: r.state, why: r.why, armed: h.dueTimes() }).toEqual({ state: 'rejected', why: 'backstop', armed: [] });
    d.dispose();
  });

  it('on real time, a listener that blocks past the backstop adds no fresh grace after it', async () => {
    const d = deadline(20);
    let listenerEnded = 0;
    d.signal.addEventListener('abort', () => {
      const until = performance.now() + 300;
      while (performance.now() < until) { /* blocks the event loop past the backstop */ }
      listenerEnded = performance.now();
    });
    const r = d.request(never).catch((error: unknown) => error);
    const error = await r;
    const extra = performance.now() - listenerEnded;
    d.dispose();
    expect(error).toBeInstanceOf(DeadlineExpired);
    expect((error as DeadlineExpired).why).toBe('backstop');
    expect(extra).toBeLessThan(100);
  });

  it.each(['cancelled', 'disposed'] as const)('a request %s after the backstop by the clock is abandoned as backstop, whichever timers ran', async (why) => {
    async function outcome(stage: number): Promise<string | undefined> {
      const h = handClock();
      const outside = new AbortController();
      const d = deadline(100, { clock: h.clock, parent: outside.signal });
      const r = watch(d.request(never));
      if (stage > 0) h.fireNext(100);
      if (stage > 1) h.fireNext(350);
      h.set(400);
      if (why === 'cancelled') outside.abort();
      else d.dispose();
      await flush();
      return r.why;
    }
    expect({ none: await outcome(0), nominal: await outcome(1), onTime: await outcome(2) })
      .toEqual({ none: 'backstop', nominal: 'backstop', onTime: 'backstop' });
  });

  it('a backstop wake-up that runs early by the clock is armed again, and abandons at the backstop', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const r = watch(d.request(never));
    h.fireNext(100);
    h.fireNext(349.6);
    const armed = h.dueTimes();
    if (armed.length > 0) h.fireNext(350);
    await flush();
    expect({ armed, state: r.state, why: r.why }).toEqual({ armed: [350], state: 'rejected', why: 'backstop' });
    d.dispose();
  });

  it('at the nominal deadline, sleeps and races end and the deadline keeps nothing of them', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const signal = d.signal;
    const kept = d as unknown as { sleeps: Set<unknown>; races: Set<unknown> };
    const s = d.sleep(1000);
    const r = d.race(never()).catch((error: unknown) => error);
    expect({ sleeps: kept.sleeps.size, races: kept.races.size }).toEqual({ sleeps: 1, races: 1 });
    h.fireNext(100);
    expect(await s).toBe('expired');
    expect(await r).toBeInstanceOf(DeadlineExpired);
    expect({ sleeps: kept.sleeps.size, races: kept.races.size }).toEqual({ sleeps: 0, races: 0 });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

});

describe('a clock that calls back from inside setTimeout is refused at creation', () => {
  /** A clock whose setTimeout calls back before it returns on the registrations listed. */
  function inlineClock(inlineOn: (registration: number) => boolean, onInline?: () => void) {
    let now = 0;
    let registrations = 0;
    let reads = 0;
    const live = new Set<number>();
    const clearedHandles: unknown[] = [];
    const clock: MonotonicClock = {
      now: () => {
        reads += 1;
        return now;
      },
      setTimeout: (cb: () => void) => {
        registrations += 1;
        if (registrations > 32) throw new Error('synchronous re-arm loop');
        const id = registrations;
        live.add(id);
        if (inlineOn(id)) {
          onInline?.();
          now = 150;
          cb();
        }
        return id;
      },
      clearTimeout: (handle: unknown) => {
        clearedHandles.push(handle);
        live.delete(handle as number);
      }
    };
    return { clock, live, clearedHandles, registrations: () => registrations, reads: () => reads };
  }

  it('refused with a TypeError, its registration cleared, and no transition run', () => {
    const c = inlineClock((n) => n === 1);
    expect(() => deadline(100, { clock: c.clock })).toThrow(TypeError);
    // One reading, the creation's: the callback that ran inline read nothing and decided nothing.
    expect({ live: [...c.live], cleared: c.clearedHandles, reads: c.reads() }).toEqual({ live: [], cleared: [1], reads: 1 });
  });

  it('a clock that always calls back inline is refused on its first registration, with no re-arming', () => {
    const c = inlineClock(() => true);
    expect(() => deadline(100, { clock: c.clock })).toThrow(TypeError);
    expect(c.registrations()).toBe(1);
  });

  it('the refusal leaves nothing behind: no listener on the outside signal, no timer', () => {
    const outside = new AbortController();
    const c = inlineClock((n) => n === 1);
    expect(() => deadline(100, { clock: c.clock, parent: outside.signal })).toThrow(TypeError);
    expect(getEventListeners(outside.signal, 'abort')).toHaveLength(0);
    expect([...c.live]).toEqual([]);
    // The outside signal's abort afterwards reaches nothing.
    outside.abort();
  });

  it.each([0, -5])('a root of %d ms arms nothing, so its clock is not checked', (budget) => {
    const c = inlineClock(() => true);
    const d = deadline(budget, { clock: c.clock });
    expect(d.expired).toBe(true);
    expect(c.registrations()).toBe(0);
  });

  it('a root whose outside signal has already aborted arms nothing, so its clock is not checked', () => {
    const outside = new AbortController();
    outside.abort();
    const c = inlineClock(() => true);
    const d = deadline(100, { clock: c.clock, parent: outside.signal });
    expect(d.expired).toBe(true);
    expect(d.signal.reason).toBeInstanceOf(DeadlineExpired);
    expect((d.signal.reason as DeadlineExpired).why).toBe('cancelled');
    expect(c.registrations()).toBe(0);
    expect(getEventListeners(outside.signal, 'abort')).toHaveLength(0);
  });
});

describe('re-entry from inside the callbacks the deadline invokes', () => {
  it('past both boundaries inside an abort listener: a request is refused, held() is false, a child is born ended, a dispose changes nothing', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    let held: (() => boolean) | undefined;
    const first = watch(d.request((_ms, _abandoned, isHeld) => {
      held = isHeld;
      return never();
    }));
    const seen: { refused?: ReturnType<typeof watch>; sends?: number; held?: boolean; child?: boolean } = {};
    d.signal.addEventListener('abort', () => {
      h.set(400);
      const send = vi.fn(never);
      seen.refused = watch(d.request(send));
      seen.sends = send.mock.calls.length;
      seen.held = held?.();
      seen.child = d.child(10).expired;
      d.dispose();
    });
    h.fireNext(100);
    await flush();
    expect({ first: first.why, refused: seen.refused?.why, sends: seen.sends, held: seen.held, child: seen.child, armed: h.dueTimes() })
      .toEqual({ first: 'backstop', refused: 'budget', sends: 0, held: false, child: true, armed: [] });
  });

  it('a dispose then a request from inside a send: the request is refused, the first abandoned as disposed', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    let inner: ReturnType<typeof watch> | undefined;
    const innerSend = vi.fn(never);
    const first = watch(d.request(() => {
      d.dispose();
      inner = watch(d.request(innerSend));
      return never();
    }));
    await flush();
    expect({ first: first.why, inner: inner?.why, innerSends: innerSend.mock.calls.length, armed: h.dueTimes() })
      .toEqual({ first: 'disposed', inner: 'disposed', innerSends: 0, armed: [] });
  });

  it('a request then a dispose from inside a send: the second is admitted, then both are abandoned as disposed', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    let inner: ReturnType<typeof watch> | undefined;
    const innerSend = vi.fn(never);
    let heldInsideSend: boolean | undefined;
    const first = watch(d.request((_ms, _abandoned, held) => {
      inner = watch(d.request(innerSend));
      d.dispose();
      // Inside send the state is current (the abandonment signal may not be delivered yet): held() is the question to ask.
      heldInsideSend = held();
      return never();
    }));
    await flush();
    expect({ first: first.why, inner: inner?.why, innerSends: innerSend.mock.calls.length, heldInsideSend })
      .toEqual({ first: 'disposed', inner: 'disposed', innerSends: 1, heldInsideSend: false });
  });

  it('a parent disposed: a request on its child from the parent\'s own abort listener is refused, the child already cancelled', async () => {
    const h = handClock();
    const parent = deadline(1000, { clock: h.clock });
    const child = parent.child(500);
    let refused: ReturnType<typeof watch> | undefined;
    let childExpired: boolean | undefined;
    const send = vi.fn(never);
    parent.signal.addEventListener('abort', () => {
      childExpired = child.expired;
      refused = watch(child.request(send));
    });
    parent.dispose();
    await flush();
    expect({ childExpired, refused: refused?.why, sends: send.mock.calls.length }).toEqual({ childExpired: true, refused: 'cancelled', sends: 0 });
  });

  it('a result accepted on a reading before the backstop stays accepted, whatever an abort listener run by that entry then does', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    let answer!: (value: string) => void;
    const r = watch(d.request(() => new Promise<string>((resolve) => { answer = resolve; })));
    d.signal.addEventListener('abort', () => {
      h.set(400);
      d.dispose();
    });
    // The answer arrives at 150, inside the grace; the same entry first observes the nominal end.
    h.set(150);
    answer('in time');
    await flush();
    expect(r).toMatchObject({ state: 'resolved', value: 'in time' });
    expect(h.armed()).toEqual([]);
  });
});

describe('timer callbacks that are stale, duplicated or early', () => {
  it('a cleared, duplicated or obsolete callback, or one run after dispose, changes nothing', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const s = watch(d.sleep(50));
    // The sleep is earlier than the end: the one timer was armed again, for 50.
    expect(h.dueTimes()).toEqual([50]);
    expect(h.cleared).toHaveLength(1);
    h.set(20);
    h.cleared[0]();
    await flush();
    expect({ sleep: s.state, armed: h.dueTimes() }).toEqual({ sleep: 'pending', armed: [50] });
    const [wake] = h.armed();
    h.fire(wake);
    wake.cb();
    await flush();
    expect({ sleep: s.value, armed: h.dueTimes() }).toEqual({ sleep: 'slept', armed: [100] });
    d.dispose();
    wake.cb();
    for (const cb of h.cleared) cb();
    await flush();
    expect({ armed: h.dueTimes(), expired: d.expired }).toEqual({ armed: [], expired: true });
  });

  it('an earlier sleep started after a wake-up was armed moves the one timer to it', async () => {
    const h = handClock();
    const d = deadline(1000, { clock: h.clock });
    const later = watch(d.sleep(300));
    expect(h.dueTimes()).toEqual([300]);
    const earlier = watch(d.sleep(100));
    expect(h.dueTimes()).toEqual([100]);
    h.fireNext();
    await flush();
    expect({ earlier: earlier.value, later: later.state, armed: h.dueTimes() }).toEqual({ earlier: 'slept', later: 'pending', armed: [300] });
    d.dispose();
    await flush();
    expect(later.value).toBe('expired');
  });
});

describe('late answers after a cancellation, with a child still in its grace', () => {
  it('outcomes are kept, held() answers false, no listener is kept, and no late rejection goes unhandled', async () => {
    const h = handClock();
    const outside = new AbortController();
    const root = deadline(100, { clock: h.clock, parent: outside.signal });
    const child = root.child();
    const answers: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
    const helds: Array<() => boolean> = [];
    const send = (_ms: number, _abandoned: AbortSignal, held: () => boolean): Promise<string> => {
      helds.push(held);
      return new Promise<string>((resolve, reject) => answers.push({ resolve, reject }));
    };
    const onRoot = watch(root.request(send));
    const onChild = watch(child.request(send));
    h.fireNext(100);
    await flush();
    // Both are in their grace; the root holds one, the child one.
    expect({ root: onRoot.state, child: onChild.state }).toEqual({ root: 'pending', child: 'pending' });
    h.set(200);
    outside.abort();
    await flush();
    expect({ root: onRoot.why, child: onChild.why }).toEqual({ root: 'cancelled', child: 'cancelled' });
    answers[0].resolve('late');
    answers[1].reject(new Error('late failure'));
    await flush();
    expect({ root: onRoot.why, child: onChild.why, held: helds.map((held) => held()) })
      .toEqual({ root: 'cancelled', child: 'cancelled', held: [false, false] });
    expect(getEventListeners(outside.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(root.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(child.signal, 'abort')).toHaveLength(0);
    expect(h.armed()).toEqual([]);
  });
});

describe('hazards of the structure itself', () => {
  it('a clock reading that throws inside an entry leaves the deadline delivering and arming as before', async () => {
    const h = handClock();
    let failNext = false;
    const clock: MonotonicClock = {
      ...h.clock,
      now: () => {
        if (failNext) {
          failNext = false;
          throw new Error('the clock failed');
        }
        return h.clock.now();
      }
    };
    const d: Deadline = deadline(100, { clock });
    failNext = true;
    expect(() => d.remaining()).toThrow('the clock failed');
    const s = watch(d.sleep(10));
    expect(h.dueTimes()).toContain(10);
    h.fireNext();
    await flush();
    expect(s.value).toBe('slept');
    d.dispose();
    expect(h.armed()).toEqual([]);
  });

  it('a child refused for its cap inside a send leaves the request held and the deadline working', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    let refusal: unknown;
    let answer!: (value: string) => void;
    const r = watch(d.request(() => {
      try {
        d.child(Number.NaN);
      } catch (error) {
        refusal = error;
      }
      return new Promise<string>((resolve) => { answer = resolve; });
    }));
    expect(refusal).toBeInstanceOf(RangeError);
    expect(h.dueTimes()).toEqual([100]);
    answer('fine');
    await flush();
    expect(r).toMatchObject({ state: 'resolved', value: 'fine' });
    d.dispose();
    expect(h.armed()).toEqual([]);
  });
});

describe('what the state records, and the order it is delivered in', () => {
  it('deliveries arrive in the order the state recorded them: a deadline\'s signal, its requests\' abandonment, then its children\'s', async () => {
    const h = handClock();
    const parent = deadline(1000, { clock: h.clock });
    const child = parent.child(500);
    const order: string[] = [];
    parent.signal.addEventListener('abort', () => order.push('parent signal'));
    child.signal.addEventListener('abort', () => order.push('child signal'));
    const onParent = parent.request((_ms, abandoned) => {
      abandoned.addEventListener('abort', () => order.push('parent request'));
      return never();
    }).catch(() => {});
    const onChild = child.request((_ms, abandoned) => {
      abandoned.addEventListener('abort', () => order.push('child request'));
      return never();
    }).catch(() => {});
    parent.dispose();
    await onParent;
    await onChild;
    expect(order).toEqual(['parent signal', 'parent request', 'child signal', 'child request']);
  });

  it('a delivery\'s listener runs to its end before the next delivery: an entry made inside it delivers nothing', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const order: string[] = [];
    d.signal.addEventListener('abort', () => {
      order.push('signal: start');
      void d.expired;
      d.dispose();
      order.push('signal: end');
    });
    const r = d.request((_ms, abandoned) => {
      abandoned.addEventListener('abort', () => order.push('abandoned'));
      return never();
    }).catch(() => {});
    d.dispose();
    await r;
    expect(order).toEqual(['signal: start', 'signal: end', 'abandoned']);
  });

  it('an outside abort is seen on the next reading, even by a listener on that signal that runs before the deadline\'s own', async () => {
    const h = handClock();
    const outside = new AbortController();
    const send = vi.fn(never);
    let refused: ReturnType<typeof watch> | undefined;
    let d: Deadline | undefined;
    // Registered before the deadline exists, so it runs before the deadline's own listener.
    outside.signal.addEventListener('abort', () => {
      if (d) refused = watch(d.request(send));
    }, { once: true });
    d = deadline(100, { clock: h.clock, parent: outside.signal });
    outside.abort();
    await flush();
    expect({ refused: refused?.why, sends: send.mock.calls.length, expired: d.expired }).toEqual({ refused: 'cancelled', sends: 0, expired: true });
    expect(getEventListeners(outside.signal, 'abort')).toHaveLength(0);
  });
});

describe('a caller\'s values and late answers', () => {
  /** An object a promise already holds, given a `then` accessor afterwards, as a caller's object can be. */
  function heldWithAccessor(get: () => unknown): { value: Record<string, unknown>; fulfilled: Promise<Record<string, unknown>> } {
    const value: Record<string, unknown> = {};
    const fulfilled = Promise.resolve(value);
    Object.defineProperty(value, 'then', { get });
    return { value, fulfilled };
  }

  it.each(['race', 'request'] as const)('a %s answered with a value whose then accessor moves time keeps the answer, and the rest of the tree catches up', async (kind) => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const signal = d.signal;
    const other = watch(d.request(never));
    const { value, fulfilled } = heldWithAccessor(() => {
      h.set(400);
      return undefined;
    });
    const accepted = watch(kind === 'race' ? d.race(fulfilled) : d.request(() => fulfilled));
    await flush();
    const seen = { other: other.why, signal: signal.aborted, armed: h.dueTimes() };
    d.dispose();
    await flush();
    expect(accepted).toMatchObject({ state: 'resolved', value });
    expect(seen).toEqual({ other: 'backstop', signal: true, armed: [] });
  });

  it('a late answer for work whose request has ended is an entry: it takes an unrelated branch past its backstop', async () => {
    const h = handClock();
    const root = deadline(100, { clock: h.clock });
    const child = root.child(20);
    let answer!: (value: string) => void;
    const onChild = watch(child.request(() => new Promise<string>((resolve) => { answer = resolve; })));
    child.dispose();
    await flush();
    const onRoot = watch(root.request(never));
    h.set(400);
    answer('late');
    await flush();
    const state = { root: onRoot.why, child: onChild.why };
    root.dispose();
    expect(state).toEqual({ root: 'backstop', child: 'disposed' });
  });

  it('a late answer for a race refused at once is an entry too', async () => {
    const h = handClock();
    const root = deadline(100, { clock: h.clock });
    const child = root.child(20);
    child.dispose();
    let answer!: (value: string) => void;
    const refused = watch(child.race(new Promise<string>((resolve) => { answer = resolve; })));
    const onRoot = watch(root.request(never));
    h.set(400);
    answer('late');
    await flush();
    const state = { refused: refused.why, root: onRoot.why };
    root.dispose();
    expect(state).toEqual({ refused: 'disposed', root: 'backstop' });
  });

  it('a sleep of NaN ms counts as zero: the next reading answers it', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const s = watch(d.sleep(Number.NaN));
    void d.remaining();
    await flush();
    const value = s.value;
    d.dispose();
    expect(value).toBe('slept');
  });

  it('a refused race whose work holds a value with a throwing then accessor leaves no unhandled rejection', async () => {
    const reported: unknown[] = [];
    const onReported = (reason: unknown): void => {
      reported.push(reason);
    };
    process.on('unhandledRejection', onReported);
    try {
      const { fulfilled } = heldWithAccessor(() => {
        throw new Error('the then accessor of a value nobody receives ran');
      });
      const d = deadline(0);
      const refusal = await d.race(fulfilled).then(() => undefined, (error: unknown) => error);
      expect(refusal).toBeInstanceOf(DeadlineExpired);
      // Let a rejection nobody handles be reported before the check.
      await new Promise((resolve) => setImmediate(resolve));
      d.dispose();
    } finally {
      process.off('unhandledRejection', onReported);
    }
    expect(reported).toEqual([]);
  });
});

describe('what deadline() refuses before it makes anything', () => {
  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY])('a budget of %s under a Deadline parent is the RangeError deadline(n) gives, not an uncapped child', (budget) => {
    const h = handClock();
    const parent = deadline(100, { clock: h.clock });
    const kept = parent as unknown as { children: Set<unknown> };
    expect(() => deadline(budget as unknown as number, { parent })).toThrow(RangeError);
    expect(() => deadline(budget as unknown as number)).toThrow(RangeError);
    expect(kept.children.size).toBe(0);
    parent.dispose();
  });

  it('a child() with an explicit undefined cap is a child with no cap of its own, as child() is', () => {
    const h = handClock();
    const parent = deadline(100, { clock: h.clock });
    h.set(30);
    expect([parent.child(undefined).budgetMs, parent.child().budgetMs]).toEqual([70, 70]);
    parent.dispose();
  });

  it('a parent that is neither a Deadline nor an AbortSignal is a TypeError, before any timer is armed', () => {
    const h = handClock();
    expect(() => deadline(100, { clock: h.clock, parent: {} as unknown as AbortSignal })).toThrow(TypeError);
    expect(() => deadline(100, { clock: h.clock, parent: { addEventListener: () => {} } as unknown as AbortSignal })).toThrow(TypeError);
    expect(h.armed()).toEqual([]);
  });

  it('the type a send has is exported where Deadline is', async () => {
    const h = handClock();
    const d = deadline(100, { clock: h.clock });
    const send: DeadlineSend<string> = (timeoutMs) => Promise.resolve(`given ${timeoutMs} ms`);
    expect(await d.request(send)).toBe('given 100 ms');
    d.dispose();
  });
});
