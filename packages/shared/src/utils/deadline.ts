/**
 * Deadline: the one primitive every bounded wait takes.
 *
 * The class of defect it removes: a loop that states a bound ("within N ms")
 * and checks it only between awaited steps, so a sleep, a probe or a request
 * in flight when the time runs out keeps the caller waiting past the bound.
 * A loop built on a Deadline cannot do that: its sleeps end at the deadline,
 * its requests are given the time that remains, and what is still in flight
 * is abandoned at a fixed boundary. The plumbing is written, and tested, once.
 *
 * Two boundaries:
 *
 * - The nominal deadline, `budgetMs` after creation. From here no new work
 *   starts (`request` refuses, `sleep` answers `'expired'` at once), every
 *   outstanding `sleep` answers `'expired'`, every outstanding `race`
 *   rejects, and `signal` aborts. This is the "within N ms" an answer states.
 * - The backstop, the nominal deadline plus `PARENT_GRACE_MS` (250 ms, the
 *   grace #1213 measured for a worker's answer to cross IPC). Work started
 *   through `request` before the nominal deadline (a DAP request already
 *   sent, a probe already open) may still answer until here, so its own
 *   timeout diagnostics win; at the backstop it is abandoned: its promise
 *   rejects, its `abandoned` signal aborts (the sender removes its pending
 *   entry there) and a later answer is dropped.
 *
 * The clock is the only authority. Every decision reads the clock once and
 * acts on that one reading: admitting a request, accepting a result (a
 * `race` result at or past the nominal deadline, or a `request` result at or
 * past the backstop, is dropped and the caller gets the expiry, exactly as if
 * the timer had run on time), and ending or abandoning. The timers only make
 * the deadline look at the clock when nobody else does: one that runs early
 * by the clock arms itself again for what is left.
 *
 * Cancellation from outside (the parent deadline is cancelled or disposed,
 * or an `AbortSignal` passed as the parent aborts) and `dispose()` end both
 * boundaries at once: every request still held is abandoned, whatever ended
 * the deadline first. The parent's own expiry is not a cancellation: it
 * reaches a child as the child's own expiry (a child never outlives its
 * parent's nominal deadline), so a request sent under a child keeps its
 * grace.
 *
 * What is released when:
 *
 * - at the nominal deadline: the expiry timer; each outstanding `sleep`'s
 *   timer and abort listener; each outstanding `race`'s listener; and, when
 *   no request is held, the deadline's own timers and holds altogether;
 * - at the backstop, or when the last held request settles inside the grace:
 *   the backstop timer and every hold;
 * - on `dispose()` or a cancellation from outside: all of that at once, for
 *   this deadline and every child under it;
 * - the listener on an outside parent signal, and the link to a parent
 *   deadline, go once this deadline has let go of its own and every child
 *   under it has let go of its, so a child still inside its grace hears a
 *   cancellation from above. `dispose()` on early completion is what leaves
 *   no timer behind.
 *
 * Promised: an answer within `budgetMs` plus the grace; no timer, listener or
 * hold of the deadline's own left after the backstop (or after `dispose`);
 * a late result never applied; `signal` aborted at the nominal deadline or
 * with its parent. Not promised: that the work under it stops. A callee that
 * ignores its timeout and its `abandoned` signal is still abandoned (the
 * caller is answered), but what it opened is its own to release.
 *
 * Details the contract settles:
 *
 * - One rule for every budget, a root's or a child's cap, through
 *   `deadline(n)`, `deadline(n, { parent })` and `child(n)` alike: a number
 *   that is not finite, or that exceeds the largest timer delay (2^31 - 1
 *   ms), is a RangeError; zero or less makes a deadline that is born
 *   expired. Only an omitted cap, `child()`, means no cap of its own.
 *   `invalidDeadlineBudget()` states the rule, so a caller can refuse a bad
 *   bound before it does anything the deadline would have had to cover.
 * - Every member observes the clock, `signal` included: reading any of them
 *   at or past the deadline expires it on the spot, so `expired`,
 *   `signal.aborted` and `remaining() === 0` agree when read. A signal a
 *   caller has kept is a platform object: it learns of an expiry only when
 *   the deadline next observes the clock (any member, or its timer).
 * - `dispose()` aborts `signal` too (with the reason `disposed`) and ends the
 *   deadline: an outstanding `sleep` answers `'expired'`, an outstanding
 *   `race` rejects, an outstanding `request` is abandoned. Everything
 *   started under a deadline ends with it.
 * - A child runs on its parent's clock, and its end is clamped to its
 *   parent's from one reading. A child whose cap reaches its parent's
 *   deadline arms no timer of its own: the parent's expiry is its expiry.
 * - `request` gives `send` the time that remains rounded up to a whole
 *   millisecond (at least 1), which is what a DAP or socket timeout takes,
 *   and a `held()` it can call to ask, on the deadline's clock, whether its
 *   answer would still be accepted, for a sender that acts on an answer
 *   before handing it back.
 */

/** The grace a request already sent has to answer after the nominal deadline (#1213's figure). */
export const PARENT_GRACE_MS = 250;

/** The largest delay a Node timer honours; a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Why `budgetMs` cannot be the budget of a deadline (a root's, or a child's
 * cap), or undefined when it can (zero and negative can: such a deadline is
 * born expired). The one rule the constructor applies, exported so a caller
 * can refuse a bad bound before it does anything the deadline would then have
 * to cover.
 */
export function invalidDeadlineBudget(budgetMs: unknown): string | undefined {
  if (typeof budgetMs !== 'number' || Number.isNaN(budgetMs)) {
    return `the budget must be a number of milliseconds (got ${String(budgetMs)})`;
  }
  if (!Number.isFinite(budgetMs) || budgetMs > MAX_TIMER_DELAY_MS) {
    return `the budget must be finite and at most ${MAX_TIMER_DELAY_MS} ms (got ${budgetMs})`;
  }
  return undefined;
}

/**
 * Time and timers from one source. The default reads `performance.now()`
 * (monotonic within one process, unlike `Date.now()`) and uses the global
 * timers, both looked up at call time so a fake-timer test fakes them
 * together. Across IPC no time point travels: only `remaining()` does.
 */
export interface MonotonicClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: MonotonicClock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/**
 * Why a deadline ended, or abandoned a request: `budget` at the nominal
 * deadline, `backstop` for a request still unanswered at the backstop,
 * `cancelled` from outside, `disposed` by its owner.
 */
export type DeadlineEnd = 'budget' | 'backstop' | 'cancelled' | 'disposed';

/** The rejection of `race` and `request`, and the reason `signal` aborts with. */
export class DeadlineExpired extends Error {
  constructor(
    readonly why: DeadlineEnd,
    readonly budgetMs: number,
    readonly label?: string
  ) {
    super(describeEnd(why, budgetMs, label));
    this.name = 'DeadlineExpired';
  }
}

function describeEnd(why: DeadlineEnd, budgetMs: number, label: string | undefined): string {
  const what = label ?? 'deadline';
  switch (why) {
    case 'budget':
      return `${what}: the ${budgetMs} ms deadline passed`;
    case 'backstop':
      return `${what}: no answer within the ${budgetMs} ms deadline and its ${PARENT_GRACE_MS} ms grace`;
    case 'cancelled':
      return `${what}: cancelled`;
    case 'disposed':
      return `${what}: abandoned (its deadline was disposed)`;
  }
}

/**
 * What `request` hands the work it starts: the time that remains (whole ms,
 * at least 1), a signal that aborts if the work is abandoned, and `held()`,
 * which reads the deadline's clock and answers whether a result delivered
 * now would still be accepted (false once the request is abandoned; asking
 * past the backstop abandons it then and there).
 */
export type DeadlineSend<T> = (timeoutMs: number, abandoned: AbortSignal, held: () => boolean) => Promise<T>;

export interface Deadline extends Disposable {
  /** The "within N ms" an answer may state. A child's is what it was given: min(cap, its parent's remaining time). */
  readonly budgetMs: number;
  readonly label: string | undefined;
  /** Aborts at the nominal deadline, with the parent, or on dispose; its reason is a DeadlineExpired. Reading it observes the clock. */
  readonly signal: AbortSignal;
  /** True once the deadline has ended, for any reason. */
  readonly expired: boolean;
  /** Milliseconds to the nominal deadline; 0 once it has ended. */
  remaining(): number;
  /** A deadline of min(capMs, remaining()); the one way to sub-budget. An omitted cap is no cap of its own. */
  child(capMs?: number, label?: string): Deadline;
  /** Never throws; ends at `ms` or at the deadline, whichever comes first, and leaves no timer either way. */
  sleep(ms: number): Promise<'slept' | 'expired'>;
  /**
   * For a wait on something this deadline did not start: settles with `work`,
   * or rejects with a DeadlineExpired at the nominal deadline. A late result
   * is swallowed, a late rejection included.
   */
  race<T>(work: Promise<T>): Promise<T>;
  /**
   * For work this deadline starts: `send` is called only if time remains
   * (see DeadlineSend). Settles with the work, or rejects with a
   * DeadlineExpired at the backstop or on cancellation; a late result is
   * swallowed. Refuses (rejects at once, `send` not called) once expired.
   */
  request<T>(send: DeadlineSend<T>): Promise<T>;
  /** Idempotent; ends the deadline and releases everything it holds, children included. */
  dispose(): void;
}

export interface DeadlineOptions {
  /** A parent Deadline (this becomes its child) or an AbortSignal whose abort cancels this one. */
  parent?: Deadline | AbortSignal;
  clock?: MonotonicClock;
  /** Names the deadline in its DeadlineExpired messages. */
  label?: string;
}

interface Hold {
  abandon(reason: DeadlineExpired): void;
}

class DeadlineImpl implements Deadline {
  readonly budgetMs: number;
  readonly label: string | undefined;
  private readonly clock: MonotonicClock;
  private readonly controller = new AbortController();
  private readonly end: number;
  private readonly parentDeadline: DeadlineImpl | undefined;
  private parentSignal: AbortSignal | undefined;
  /** Children not yet let go; a child unlinks itself once it and its own children have. */
  private readonly children = new Set<DeadlineImpl>();
  /** Requests started through `request` and neither settled nor abandoned. */
  private readonly holds = new Set<Hold>();
  /** Why the nominal deadline ended; undefined while it runs. */
  private ended: Exclude<DeadlineEnd, 'backstop'> | undefined;
  /** This deadline's own timers and holds are let go. */
  private released = false;
  private expiryTimer: unknown;
  private backstopTimer: unknown;

  /** `capMs` undefined: a child with no cap of its own. */
  constructor(
    capMs: number | undefined,
    clock: MonotonicClock,
    label: string | undefined,
    parentDeadline?: DeadlineImpl,
    parentSignal?: AbortSignal
  ) {
    if (capMs !== undefined || !parentDeadline) {
      const invalid = invalidDeadlineBudget(capMs);
      if (invalid) {
        throw new RangeError(`deadline: ${invalid}`);
      }
    }
    this.clock = clock;
    this.label = label;
    this.parentDeadline = parentDeadline;
    // One reading: the parent is observed, and this end set, on the same now.
    const now = clock.now();
    const own = capMs === undefined ? Number.POSITIVE_INFINITY : now + capMs;
    if (parentDeadline && own >= parentDeadline.end) {
      // Clamped to the parent's end itself, not to a sum that rounding can push past it.
      parentDeadline.leftAt(now);
      this.end = parentDeadline.end;
      this.budgetMs = Math.max(0, parentDeadline.end - now);
    } else {
      parentDeadline?.leftAt(now);
      this.end = own;
      this.budgetMs = Math.max(0, capMs as number);
    }

    if (parentDeadline) {
      if (parentDeadline.ended !== undefined) {
        // Born under an ended parent: its expiry is this one's, its cancellation too.
        this.finish(parentDeadline.ended === 'budget' ? 'budget' : 'cancelled', now);
        return;
      }
      parentDeadline.children.add(this);
    }
    if (parentSignal) {
      if (parentSignal.aborted) {
        this.finish('cancelled', now);
        return;
      }
      this.parentSignal = parentSignal;
      parentSignal.addEventListener('abort', this.onParentSignal, { once: true });
    }
    if (this.budgetMs <= 0) {
      this.finish('budget', now);
      return;
    }
    // A child that ends with its parent needs no timer: the parent's expiry reaches it.
    if (!parentDeadline || this.end < parentDeadline.end) {
      this.armExpiry(this.budgetMs);
    }
  }

  get signal(): AbortSignal {
    this.remaining();
    return this.controller.signal;
  }

  get expired(): boolean {
    return this.remaining() === 0;
  }

  remaining(): number {
    if (this.ended !== undefined) {
      return 0;
    }
    return this.leftAt(this.clock.now());
  }

  child(capMs?: number, label?: string): Deadline {
    return new DeadlineImpl(capMs, this.clock, label ?? this.label, this);
  }

  sleep(ms: number): Promise<'slept' | 'expired'> {
    const left = this.remaining();
    if (left === 0) {
      return Promise.resolve('expired');
    }
    const delay = Number.isNaN(ms) ? 0 : Math.max(0, ms);
    const signal = this.controller.signal;
    return new Promise((resolve) => {
      let timer: unknown;
      const onEnd = (): void => {
        if (timer !== undefined) {
          this.clock.clearTimeout(timer);
          timer = undefined;
        }
        resolve('expired');
      };
      // A sleep that would reach the deadline is the deadline's: no timer of its own.
      if (delay < left) {
        timer = this.clock.setTimeout(() => {
          timer = undefined;
          signal.removeEventListener('abort', onEnd);
          resolve(this.remaining() === 0 ? 'expired' : 'slept');
        }, delay);
      }
      signal.addEventListener('abort', onEnd, { once: true });
    });
  }

  race<T>(work: Promise<T>): Promise<T> {
    const signal = this.controller.signal;
    if (this.remaining() === 0) {
      Promise.resolve(work).then(undefined, () => {});
      return Promise.reject(signal.reason as DeadlineExpired);
    }
    return new Promise<T>((resolve, reject) => {
      const onEnd = (): void => reject(signal.reason as DeadlineExpired);
      signal.addEventListener('abort', onEnd, { once: true });
      // Settlement reads the clock: at or past the deadline, the expiry is the answer.
      const settle = (accept: () => void): void => {
        signal.removeEventListener('abort', onEnd);
        if (this.remaining() === 0) {
          reject(signal.reason as DeadlineExpired);
          return;
        }
        accept();
      };
      Promise.resolve(work).then(
        (value) => settle(() => resolve(value)),
        (error: unknown) => settle(() => reject(error))
      );
    });
  }

  request<T>(send: DeadlineSend<T>): Promise<T> {
    // Admission is one reading of the clock.
    const left = this.remaining();
    if (left === 0) {
      return Promise.reject(this.controller.signal.reason as DeadlineExpired);
    }
    const timeoutMs = Math.max(1, Math.ceil(left));
    const abandoned = new AbortController();
    let resolveOuter!: (value: T) => void;
    let rejectOuter!: (reason: unknown) => void;
    const outer = new Promise<T>((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });
    const hold: Hold = {
      abandon: (reason) => {
        abandoned.abort(reason);
        rejectOuter(reason);
      }
    };
    // Held before it is sent, so an expiry that `send` itself observes still arms the backstop.
    this.holds.add(hold);
    const held = (): boolean => {
      if (this.holds.has(hold)) {
        this.observeBackstop();
      }
      return this.holds.has(hold);
    };
    // Settlement reads the clock: past the backstop the result is dropped for the backstop.
    const settled = (): boolean => {
      if (!held()) {
        return false; // abandoned: the late result is swallowed
      }
      this.holds.delete(hold);
      if (this.ended !== undefined && this.holds.size === 0) {
        this.release();
      }
      return true;
    };
    let work: Promise<T>;
    try {
      work = Promise.resolve(send(timeoutMs, abandoned.signal, held));
    } catch (error) {
      if (settled()) rejectOuter(error);
      return outer;
    }
    work.then(
      (value) => {
        if (settled()) resolveOuter(value);
      },
      (error: unknown) => {
        if (settled()) rejectOuter(error);
      }
    );
    return outer;
  }

  dispose(): void {
    this.cancel('disposed');
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** What is left at `now`; at or past the end, the deadline ends on this reading. */
  private leftAt(now: number): number {
    if (this.ended !== undefined) {
      return 0;
    }
    const left = this.end - now;
    if (left <= 0) {
      this.finish('budget', now);
      return 0;
    }
    return left;
  }

  /** One reading: end the deadline if it is due, and abandon what is held if the backstop has passed. */
  private observeBackstop(): void {
    if (this.released) {
      return;
    }
    const now = this.clock.now();
    this.leftAt(now);
    if (this.ended === 'budget' && !this.released && now >= this.end + PARENT_GRACE_MS) {
      this.runBackstop();
    }
  }

  private armExpiry(delay: number): void {
    this.expiryTimer = this.clock.setTimeout(() => {
      this.expiryTimer = undefined;
      // The clock decides: a timer that runs early by it arms itself again for what is left.
      const left = this.leftAt(this.clock.now());
      if (left > 0) {
        this.armExpiry(left);
      }
    }, delay);
  }

  private armBackstop(delay: number): void {
    this.backstopTimer = this.clock.setTimeout(() => {
      this.backstopTimer = undefined;
      const left = this.end + PARENT_GRACE_MS - this.clock.now();
      if (left > 0) {
        this.armBackstop(left);
        return;
      }
      this.runBackstop();
    }, delay);
  }

  private runBackstop(): void {
    this.abandonAll(new DeadlineExpired('backstop', this.budgetMs, this.label));
    this.release();
  }

  private readonly onParentSignal = (): void => {
    this.parentSignal = undefined;
    this.cancel('cancelled');
  };

  /** The nominal end, on the reading `now`: abort the signal, end the children the same way, and hold only what was sent. */
  private finish(why: Exclude<DeadlineEnd, 'backstop'>, now: number): void {
    if (this.ended !== undefined) {
      return;
    }
    this.ended = why;
    if (this.expiryTimer !== undefined) {
      this.clock.clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
    const reason = new DeadlineExpired(why, this.budgetMs, this.label);
    this.controller.abort(reason);
    if (why !== 'budget') {
      for (const child of [...this.children]) {
        child.cancel('cancelled');
      }
      this.abandonAll(reason);
      this.release();
      return;
    }
    // The parent's expiry is the child's own expiry, grace included.
    for (const child of [...this.children]) {
      child.finish('budget', now);
    }
    if (this.holds.size === 0) {
      this.release();
      return;
    }
    const untilBackstop = this.end + PARENT_GRACE_MS - now;
    if (untilBackstop <= 0) {
      this.runBackstop();
      return;
    }
    this.armBackstop(untilBackstop);
  }

  /** Cancellation from outside, or dispose: both boundaries end now, for this deadline and its children. */
  private cancel(why: 'cancelled' | 'disposed'): void {
    if (this.ended === undefined) {
      this.finish(why, this.clock.now());
      return;
    }
    for (const child of [...this.children]) {
      child.cancel('cancelled');
    }
    // Every hold that exists is abandoned, whatever ended the deadline first.
    this.abandonAll(new DeadlineExpired(why, this.budgetMs, this.label));
    this.release();
  }

  private abandonAll(reason: DeadlineExpired): void {
    const holds = [...this.holds];
    this.holds.clear();
    for (const hold of holds) {
      hold.abandon(reason);
    }
  }

  /** Let go of this deadline's own timers; its links go once its children have let go of theirs. */
  private release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    if (this.expiryTimer !== undefined) {
      this.clock.clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
    if (this.backstopTimer !== undefined) {
      this.clock.clearTimeout(this.backstopTimer);
      this.backstopTimer = undefined;
    }
    this.unlinkIfIdle();
  }

  /**
   * Drop the listener on an outside parent signal and the link to a parent
   * deadline once nothing under this deadline can still be cancelled: a
   * child inside its grace must still hear a cancellation from above.
   */
  private unlinkIfIdle(): void {
    if (!this.released || this.children.size > 0) {
      return;
    }
    if (this.parentSignal) {
      this.parentSignal.removeEventListener('abort', this.onParentSignal);
      this.parentSignal = undefined;
    }
    const parent = this.parentDeadline;
    if (parent && parent.children.delete(this)) {
      parent.unlinkIfIdle();
    }
  }
}

/**
 * A deadline `budgetMs` from now. With a Deadline as `parent` it is
 * `parent.child(budgetMs)`: the smaller of the two, on the parent's clock.
 * With an AbortSignal, that signal's abort cancels it.
 */
export function deadline(budgetMs: number, opts: DeadlineOptions = {}): Deadline {
  const { parent, clock, label } = opts;
  if (parent !== undefined && typeof (parent as Deadline).child === 'function') {
    return (parent as Deadline).child(budgetMs, label);
  }
  return new DeadlineImpl(budgetMs, clock ?? systemClock, label, undefined, parent as AbortSignal | undefined);
}
