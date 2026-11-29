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
 * The invariant. A root and every child made from it are one state machine
 * on one clock. Every way in (a method, a getter, `held()`, the settlement of
 * work it races, holds or refused, its timer, `dispose`, an abort of the
 * outside signal) first reads the clock once and applies everything due at
 * that reading to the whole tree, in a fixed order: the nominal end before a
 * sleep's wake, the backstop before a later cancellation, and an outcome
 * once decided is never decided again. A call refused for an invalid budget
 * (`child(NaN)`, or a cap past the largest timer delay) throws its
 * RangeError before it enters: it reads nothing and is not a way in. What
 * an entry decides that would run code the deadline does not own (an abort,
 * whose listeners run inside the call; resolving a caller's promise with a
 * value, which looks up that value's `then`) is queued as it is decided, and
 * the outermost entry delivers the queue in order, reading the clock again
 * after each delivery, then arms the one timer for the earliest boundary
 * still ahead and returns. So an outcome is a function of the readings and
 * the calls, and of nothing else: the timer only makes the deadline read the
 * clock when nobody else does, and one that runs early, late, twice or after
 * it was replaced changes nothing by itself.
 *
 * The calls the deadline makes into code it does not own, and where each
 * one happens:
 *
 * - the clock's `now`: the reading that starts every entry, and the ones an
 *   entry takes after `send` returns or throws and after each delivery;
 * - the clock's `setTimeout` and `clearTimeout`: when the outermost entry
 *   arms or clears the one timer, after its deliveries; and once at a root's
 *   creation, before anything is listening, to check the clock's contract;
 * - `send`: inside the entry of `request`, which reads the clock again when
 *   `send` returns or throws;
 * - the `then` of what `send` returned, looked up by `Promise.resolve`
 *   inside that entry, before that reading;
 * - the `then` (and `constructor`) of the work given to `race`, looked up by
 *   `Promise.resolve` before the entry;
 * - the work's `then` method, called to attach the deadline's handlers
 *   inside the entry, after its last reading: the platform's own for a
 *   native promise;
 * - listeners on `signal` and on a request's `abandoned`, through an abort:
 *   a queued delivery;
 * - the `then` of a value a `race` or `request` is answered with, looked up
 *   when the caller's promise is resolved with it: a queued delivery.
 *   Rejecting looks nothing up, so a rejection (with a DeadlineExpired, or
 *   with the work's own error) is made where it is decided.
 *
 * Applying the step (`observe`, at every reading) calls none of these but
 * the clock's `now`.
 *
 * Inside a callback the deadline invoked (a listener on `signal`, a `send`,
 * a listener on a request's `abandoned`, the `then` accessor of a value it
 * delivers), the state is already current: a
 * `request` there is admitted or refused on its own reading, `expired`,
 * `remaining()` and `held()` answer from it, a `dispose` is recorded at once.
 * Only the deliveries wait for that callback to return: `signal.aborted` and
 * `abandoned.aborted` can still read false there for an ending the state has
 * recorded, so code inside `send` asks `held()`.
 *
 * Cancellation from outside (the parent deadline is cancelled or disposed,
 * or an `AbortSignal` passed as the parent aborts) and `dispose()` end both
 * boundaries at once: every request still held is abandoned (as `backstop`
 * if the clock has passed it, which that same reading applied first). The
 * parent's own expiry is not a cancellation: it reaches a child as the
 * child's own expiry (a child never outlives its parent's nominal deadline),
 * so a request sent under a child keeps its grace.
 *
 * What is released when: the timer is armed only while a boundary is
 * outstanding (an end not yet reached, a sleep's wake, a held request's
 * backstop), so after the backstop, or once the last held request settles
 * inside the grace, or on `dispose()`, none is left. Sleeps and races have
 * no timer and no listener of their own. A child is let go by its parent
 * once it has ended, holds nothing and has no child of its own, so a child
 * still inside its grace hears a cancellation from above; the listener on
 * an outside parent signal goes when the root is let go in the same sense.
 * `dispose()` on early completion is what leaves nothing behind.
 *
 * Promised: an answer within `budgetMs` plus the grace; nothing of the
 * deadline's own left after the backstop (or after `dispose`); a late result
 * never applied; `signal` aborted at the nominal deadline or with its parent.
 * Not promised: that the work under it stops. A callee that ignores its
 * timeout and its `abandoned` signal is still abandoned (the caller is
 * answered), but what it opened is its own to release.
 *
 * The clock's contract: every `setTimeout` of a `MonotonicClock` calls back
 * asynchronously, never from inside the call. A root checks its clock's
 * first registration and refuses one that calls back inline, with a
 * TypeError from `deadline()` that leaves no timer armed and no listener
 * behind (a root born ended arms nothing, so it is not checked). A clock
 * that turns synchronous later is outside the contract. A clock's `now`,
 * `setTimeout` and `clearTimeout` must not call into a deadline they serve,
 * and must have no effect on what a deadline reads: an outside signal
 * aborted from inside one of them is seen at the deadline's next reading,
 * not before. What happens if a clock breaks either is not defined. These
 * rules are for test clocks: only a test supplies a clock (the inspector
 * wait passes on its `options.clock`, which its one shipped caller never
 * sets), so shipped code runs on `systemClock`.
 *
 * The callers' contract: what `race` is given and what `send` returns are
 * promises, or thenables, whose `then` neither throws nor calls into the
 * deadline. One that does is outside the contract: a `then` that throws
 * where the deadline attaches its handlers leaves the request held.
 *
 * Details the contract settles:
 *
 * - One rule for every budget, a root's or a child's cap, through
 *   `deadline(n)`, `deadline(n, { parent })` and `child(n)` alike: a number
 *   that is not finite, or that exceeds the largest timer delay (2^31 - 1
 *   ms), is a RangeError; zero or less makes a deadline that is born
 *   expired. Only an omitted cap, `child()`, means no cap of its own;
 *   `child(undefined)` is that same call (an explicit `undefined` cannot be
 *   told from an omitted argument), while `deadline(undefined, { parent })`
 *   is a RangeError, as `deadline(undefined)` is. A parent that is neither a
 *   Deadline nor an AbortSignal is a TypeError, before anything is armed.
 *   `invalidDeadlineBudget()` states the rule, so a caller can refuse a bad
 *   bound before it does anything the deadline would have had to cover.
 * - `expired`, `signal.aborted` and `remaining() === 0` agree when read from
 *   outside a callback of the deadline's, because each is an entry. A signal
 *   a caller has kept is a platform object: it learns of an expiry when the
 *   deadline next reads the clock (any entry, or its timer).
 * - `dispose()` aborts `signal` too (with the reason `disposed`, unless the
 *   deadline had already ended) and ends the deadline: an outstanding
 *   `sleep` answers `'expired'`, an outstanding `race` rejects, an
 *   outstanding `request` is abandoned. Everything started under a deadline
 *   ends with it.
 * - A child runs on its parent's clock, and its end is clamped to its
 *   parent's from one reading.
 * - `sleep(ms)` takes a negative or NaN `ms` as zero.
 * - A sleep is answered by a reading after the one that started it, so a
 *   `sleep(0)` called on its own waits for the timer like any other sleep
 *   (one started inside a `send` is answered by that request's next reading).
 * - `request` gives `send` the time that remains rounded up to a whole
 *   millisecond (at least 1), which is what a DAP or socket timeout takes,
 *   and a `held()` it can call to ask, on the deadline's clock, whether its
 *   answer would still be accepted, for a sender that acts on an answer
 *   before handing it back. `send` may take time: what it ran past is
 *   applied before `request` returns.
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
 * `setTimeout` must call back asynchronously (see the clock's contract), and
 * none of the three methods may call into a deadline it serves: what happens
 * if one does is not defined.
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
 * past the backstop abandons it then and there). Inside `send` itself, and
 * inside any callback the deadline invoked, `abandoned` is delivered only
 * once that callback has returned: ask `held()` there. And code that decides
 * whether to act on an answer asks `held()` after it awaits, too: a kept
 * `abandoned` learns of the backstop only when the deadline next reads the
 * clock. What `send` returns is a promise, or a thenable whose `then`
 * neither throws nor calls into the deadline (the callers' contract).
 */
export type DeadlineSend<T> = (timeoutMs: number, abandoned: AbortSignal, held: () => boolean) => Promise<T>;

export interface Deadline extends Disposable {
  /** The "within N ms" an answer may state. A child's is what it was given: min(cap, its parent's remaining time). */
  readonly budgetMs: number;
  readonly label: string | undefined;
  /**
   * Aborts at the nominal deadline, with the parent, or on dispose; its reason is a DeadlineExpired.
   * Reading it is an entry; inside a callback of the deadline's, its abort may still be on the way.
   */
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
   * is swallowed, a late rejection included. `work` is a promise, or a
   * thenable whose `then` neither throws nor calls into the deadline (the
   * callers' contract).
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

type Ending = Exclude<DeadlineEnd, 'backstop'>;

const noop = (): void => {};

/** The delay to a due time from a reading, as a timer takes it. */
function delayTo(at: number, from: number): number {
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, at - from));
}

/** A request started through `request`, neither settled nor abandoned. */
interface Hold {
  readonly abandoned: AbortController;
  readonly reject: (reason: DeadlineExpired) => void;
}

interface Sleep {
  readonly wake: number;
  readonly resolve: (outcome: 'slept' | 'expired') => void;
}

interface Race {
  readonly reject: (reason: DeadlineExpired) => void;
}

/** The state machine a root and its children share: one clock, one queue of deliveries, one timer. */
class Tree {
  root!: DeadlineImpl;
  /** The last reading of the clock. */
  last: number;
  private depth = 0;
  private readonly deliveries: Array<() => void> = [];
  private outside: AbortSignal | undefined;
  private outsideSeen = false;
  private timer: unknown;
  private timerAt: number | undefined;
  /** Which arming the armed timer belongs to; a callback of any other is one more entry, nothing else. */
  private arming: object | undefined;

  constructor(readonly clock: MonotonicClock) {
    this.last = clock.now();
  }

  /** The pure step: one reading, and everything due at it applied to the whole tree. Runs no caller code. */
  observe(): void {
    const now = this.clock.now();
    this.last = now;
    this.root.advance(now);
    if (!this.outsideSeen && this.outside?.aborted) {
      this.outsideSeen = true;
      this.root.cancel('cancelled');
    }
  }

  /** Every way in: observe, act, and, if outermost, deliver in order and arm the one timer. */
  enter<T>(act: () => T): T {
    const outermost = this.depth === 0;
    this.depth += 1;
    try {
      this.observe();
      return act();
    } finally {
      if (outermost) {
        try {
          this.deliver();
        } finally {
          this.depth -= 1;
        }
        this.schedule();
      } else {
        this.depth -= 1;
      }
    }
  }

  queue(delivery: () => void): void {
    this.deliveries.push(delivery);
  }

  private deliver(): void {
    for (let delivery = this.deliveries.shift(); delivery !== undefined; delivery = this.deliveries.shift()) {
      delivery();
      // Time passes inside a listener: what it ran past is applied before the next delivery.
      this.observe();
    }
  }

  private schedule(): void {
    const at = this.root.earliest();
    if (this.root.done()) {
      this.letGoOfOutside();
    }
    if (at === Number.POSITIVE_INFINITY) {
      this.disarm();
      return;
    }
    if (this.arming !== undefined && this.timerAt === at) {
      return;
    }
    this.disarm();
    const arming = {};
    this.arming = arming;
    this.timerAt = at;
    this.timer = this.clock.setTimeout(() => this.wake(arming), delayTo(at, this.last));
  }

  /** A root's first registration: a clock that calls back from inside setTimeout is refused here. */
  armAtCreation(at: number): void {
    const arming = {};
    let registering = true;
    let inline = false;
    const handle = this.clock.setTimeout(() => {
      if (registering) {
        inline = true;
        return;
      }
      this.wake(arming);
    }, delayTo(at, this.last));
    registering = false;
    if (inline) {
      this.clock.clearTimeout(handle);
      throw new TypeError(
        'deadline: the clock called back from inside setTimeout; a MonotonicClock must call back asynchronously'
      );
    }
    this.arming = arming;
    this.timerAt = at;
    this.timer = handle;
  }

  private wake(arming: object): void {
    if (this.arming === arming) {
      this.arming = undefined;
      this.timer = undefined;
      this.timerAt = undefined;
    }
    this.enter(noop);
  }

  private disarm(): void {
    if (this.arming === undefined) {
      return;
    }
    this.clock.clearTimeout(this.timer);
    this.arming = undefined;
    this.timer = undefined;
    this.timerAt = undefined;
  }

  listen(outside: AbortSignal): void {
    this.outside = outside;
    outside.addEventListener('abort', this.onOutside, { once: true });
  }

  private readonly onOutside = (): void => {
    this.enter(noop);
  };

  private letGoOfOutside(): void {
    if (this.outside) {
      this.outside.removeEventListener('abort', this.onOutside);
      this.outside = undefined;
    }
  }
}

class DeadlineImpl implements Deadline {
  readonly budgetMs: number;
  readonly label: string | undefined;
  /** The nominal end, on the tree's clock. */
  readonly end: number;
  private readonly tree: Tree;
  private readonly controller = new AbortController();
  /** Children still let in: not yet ended, holding, or with children of their own. */
  private readonly children = new Set<DeadlineImpl>();
  private readonly holds = new Set<Hold>();
  private readonly sleeps = new Set<Sleep>();
  private readonly races = new Set<Race>();
  /** Why the nominal deadline ended; undefined while it runs. */
  private ended: Ending | undefined;
  private reason: DeadlineExpired | undefined;

  /** `capMs` undefined: a child with no cap of its own. `now` is the reading it is made on. */
  constructor(tree: Tree, parent: DeadlineImpl | undefined, capMs: number | undefined, label: string | undefined, now: number) {
    this.tree = tree;
    this.label = label;
    const own = capMs === undefined ? Number.POSITIVE_INFINITY : now + capMs;
    if (parent && own >= parent.end) {
      // Clamped to the parent's end itself, not to a sum that rounding can push past it.
      this.end = parent.end;
      this.budgetMs = Math.max(0, parent.end - now);
    } else {
      this.end = own;
      this.budgetMs = Math.max(0, capMs as number);
    }
  }

  get signal(): AbortSignal {
    this.tree.enter(noop);
    return this.controller.signal;
  }

  get expired(): boolean {
    this.tree.enter(noop);
    return this.ended !== undefined;
  }

  remaining(): number {
    this.tree.enter(noop);
    return this.ended !== undefined ? 0 : this.end - this.tree.last;
  }

  child(capMs?: number, label?: string): Deadline {
    if (capMs !== undefined) {
      const invalid = invalidDeadlineBudget(capMs);
      if (invalid) {
        throw new RangeError(`deadline: ${invalid}`);
      }
    }
    return this.tree.enter(() => {
      const child = new DeadlineImpl(this.tree, this, capMs, label ?? this.label, this.tree.last);
      if (this.ended !== undefined) {
        // Born under an ended parent: its expiry is this one's, its cancellation too.
        child.finish(this.ended === 'budget' ? 'budget' : 'cancelled');
      } else if (this.tree.last >= child.end) {
        child.finish('budget');
      } else {
        this.children.add(child);
      }
      return child;
    });
  }

  sleep(ms: number): Promise<'slept' | 'expired'> {
    const delay = Number.isNaN(ms) ? 0 : Math.max(0, ms);
    return this.tree.enter(() => {
      if (this.ended !== undefined) {
        return Promise.resolve<'slept' | 'expired'>('expired');
      }
      const wake = this.tree.last + delay;
      return new Promise<'slept' | 'expired'>((resolve) => {
        this.sleeps.add({ wake, resolve });
      });
    });
  }

  race<T>(work: Promise<T>): Promise<T> {
    const settling = Promise.resolve(work);
    return this.tree.enter(() => {
      if (this.ended !== undefined) {
        // Refused: the work is consumed either way, its value handed to no
        // promise (so its `then` is not looked up), and its settlement is an
        // entry like any other.
        settling.then(() => this.tree.enter(noop), () => this.tree.enter(noop));
        return Promise.reject(this.reason);
      }
      return new Promise<T>((resolve, reject) => {
        const race: Race = { reject };
        this.races.add(race);
        // A settlement is an entry: at or past the deadline, that reading has rejected the race first.
        settling.then(
          (value) => this.tree.enter(() => {
            // Accepted on this reading. Resolving with a caller's value looks
            // up its `then`, which is the caller's code: a delivery.
            if (this.races.delete(race)) this.tree.queue(() => resolve(value));
          }),
          (error: unknown) => this.tree.enter(() => {
            // A rejection looks nothing up, so it is made here.
            if (this.races.delete(race)) reject(error);
          })
        );
      });
    });
  }

  request<T>(send: DeadlineSend<T>): Promise<T> {
    const tree = this.tree;
    // Admission is the entry's one reading.
    return tree.enter(() => {
      if (this.ended !== undefined) {
        return Promise.reject(this.reason);
      }
      let resolveOuter!: (value: T) => void;
      let rejectOuter!: (reason: unknown) => void;
      const outer = new Promise<T>((resolve, reject) => {
        resolveOuter = resolve;
        rejectOuter = reject;
      });
      // Held before it is sent, so whatever `send` itself does is covered.
      const hold: Hold = { abandoned: new AbortController(), reject: (reason) => rejectOuter(reason) };
      this.holds.add(hold);
      const held = (): boolean => {
        tree.enter(noop);
        return this.holds.has(hold);
      };
      // Inside an entry, after its reading: past the backstop that reading has abandoned the request.
      const settle = (deliver: () => void): void => {
        if (this.holds.delete(hold)) deliver();
      };
      const timeoutMs = Math.max(1, Math.ceil(this.end - tree.last));
      let work: Promise<T>;
      try {
        work = Promise.resolve(send(timeoutMs, hold.abandoned.signal, held));
      } catch (error) {
        tree.observe();
        settle(() => rejectOuter(error));
        return outer;
      }
      // `send` may have taken time: what it ran past is applied before request returns.
      tree.observe();
      work.then(
        // Accepted on the entry's reading; resolving with the caller's value
        // looks up its `then` (the caller's code), so it is a delivery.
        (value) => tree.enter(() => settle(() => tree.queue(() => resolveOuter(value)))),
        // A rejection looks nothing up, so it is made in the entry.
        (error: unknown) => tree.enter(() => settle(() => rejectOuter(error)))
      );
      return outer;
    });
  }

  dispose(): void {
    this.tree.enter(() => this.cancel('disposed'));
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** The step for this deadline and its children, at the reading `now`. */
  advance(now: number): void {
    if (this.ended === undefined && now >= this.end) {
      this.finish('budget');
    }
    if (this.ended === undefined) {
      for (const sleep of this.sleeps) {
        if (now >= sleep.wake) {
          this.sleeps.delete(sleep);
          sleep.resolve('slept');
        }
      }
    } else if (this.holds.size > 0 && now >= this.end + PARENT_GRACE_MS) {
      this.abandonAll(new DeadlineExpired('backstop', this.budgetMs, this.label));
    }
    for (const child of this.children) {
      child.advance(now);
    }
  }

  /** Ending, recorded at once: sleeps and races are answered now, the signal's abort is queued. */
  finish(why: Ending): DeadlineExpired {
    const reason = new DeadlineExpired(why, this.budgetMs, this.label);
    this.ended = why;
    this.reason = reason;
    for (const sleep of this.sleeps) {
      sleep.resolve('expired');
    }
    this.sleeps.clear();
    for (const race of this.races) {
      race.reject(reason);
    }
    this.races.clear();
    const controller = this.controller;
    this.tree.queue(() => controller.abort(reason));
    return reason;
  }

  /** Cancellation from outside, or dispose: both boundaries end now, for this deadline and its children. */
  cancel(why: 'cancelled' | 'disposed'): void {
    const reason = this.ended === undefined ? this.finish(why) : new DeadlineExpired(why, this.budgetMs, this.label);
    this.abandonAll(reason);
    for (const child of this.children) {
      child.cancel('cancelled');
    }
  }

  private abandonAll(reason: DeadlineExpired): void {
    for (const hold of this.holds) {
      hold.reject(reason);
      const abandoned = hold.abandoned;
      this.tree.queue(() => abandoned.abort(reason));
    }
    this.holds.clear();
  }

  /** The earliest boundary still outstanding at or under this deadline; lets go of the children that are done. */
  earliest(): number {
    let at = Number.POSITIVE_INFINITY;
    if (this.ended === undefined) {
      at = this.end;
      for (const sleep of this.sleeps) {
        at = Math.min(at, sleep.wake);
      }
    } else if (this.holds.size > 0) {
      at = this.end + PARENT_GRACE_MS;
    }
    for (const child of this.children) {
      at = Math.min(at, child.earliest());
      if (child.done()) {
        this.children.delete(child);
      }
    }
    return at;
  }

  /** Ended, holding nothing, no child still let in: nothing at or under it can change any more. */
  done(): boolean {
    return this.ended !== undefined && this.holds.size === 0 && this.children.size === 0;
  }
}

function createRoot(budgetMs: number, clock: MonotonicClock, label: string | undefined, outside: AbortSignal | undefined): Deadline {
  const invalid = invalidDeadlineBudget(budgetMs);
  if (invalid) {
    throw new RangeError(`deadline: ${invalid}`);
  }
  const tree = new Tree(clock);
  const root = new DeadlineImpl(tree, undefined, budgetMs, label, tree.last);
  tree.root = root;
  if (outside?.aborted) {
    root.finish('cancelled');
  } else if (tree.last >= root.end) {
    root.finish('budget');
  }
  if (root.done()) {
    // Born ended: nothing to arm and nothing to listen to. Its signal's abort
    // is delivered by the first entry, before that entry hands anyone the signal.
    return root;
  }
  // The clock's contract is checked here, before anything is listening.
  tree.armAtCreation(root.end);
  if (outside) {
    tree.listen(outside);
  }
  return root;
}

/**
 * A deadline `budgetMs` from now. With a Deadline as `parent` it is
 * `parent.child(budgetMs)`: the smaller of the two, on the parent's clock.
 * With an AbortSignal, that signal's abort cancels it.
 */
export function deadline(budgetMs: number, opts: DeadlineOptions = {}): Deadline {
  const { parent, clock, label } = opts;
  // The one rule, here too: `child()` takes an undefined cap as none of its own.
  const invalid = invalidDeadlineBudget(budgetMs);
  if (invalid) {
    throw new RangeError(`deadline: ${invalid}`);
  }
  if (parent !== undefined && typeof (parent as Deadline).child === 'function') {
    return (parent as Deadline).child(budgetMs, label);
  }
  // Refused before anything is armed: a root listens to its outside signal.
  if (parent !== undefined && (
    typeof (parent as AbortSignal).addEventListener !== 'function' ||
    typeof (parent as AbortSignal).removeEventListener !== 'function'
  )) {
    throw new TypeError('deadline: the parent must be a Deadline or an AbortSignal');
  }
  return createRoot(budgetMs, clock ?? systemClock, label, parent as AbortSignal | undefined);
}
