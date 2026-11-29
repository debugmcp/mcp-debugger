/**
 * The Deadline primitive against a model of its contract (issue #1339).
 *
 * The driver owns time. It holds the clock and the timer table, moves time
 * between steps and inside the callbacks the primitive invokes (an abort
 * listener on a deadline's signal, a `send`, a listener on a request's
 * abandonment signal), and fires timers early, on time, late, twice, after
 * they were cleared, or not at all until a later step. It never moves time
 * because the primitive read the clock.
 *
 * The oracle is a specification written from the contract's twelve
 * properties, not from the implementation: it replays, in program order,
 * the calls the driver made and the readings the primitive took, and says
 * what every operation's outcome must be at the end of each step. It reads
 * the properties this way:
 *
 * - Every reading the primitive takes is an observation, and it observes
 *   every deadline made from the same root (they share one clock and one
 *   end): whatever is due at that reading is applied, in a fixed order (the
 *   nominal end before a sleep's wake, the backstop before a later
 *   cancellation), and an outcome once decided is never rewritten.
 * - Every call into the primitive is an entry, and an entry observes the
 *   clock before it acts. A settlement is an entry whether or not the
 *   operation it settles is still pending: a late answer observes the whole
 *   tree too.
 * - A sleep is answered by an observation after the one that started it.
 * - A value is delivered to the caller as JavaScript delivers it: an object
 *   whose `then` accessor throws rejects the caller's promise with what it
 *   threw. The driver's values may carry such an accessor (driver code that
 *   moves time, or throws), and the driver's sleeps may ask for NaN ms.
 *
 * The properties, as checked (P1 to P12 below):
 *
 *  1. send is called exactly when the request's reading is before the end
 *     and no cancellation was recorded before it; a clean admission takes
 *     one reading before send.
 *  2. At or past the end: pending sleeps answer 'expired', pending races
 *     reject with the budget's expiry, and the getters agree.
 *  3. At or past the end plus the grace: no request promise is pending.
 *  4. A result is delivered only if its operation was still pending and the
 *     reading when the deadline learned of it was before the boundary;
 *     held() answers that question.
 *  5. dispose and an outside abort abandon what is held: as backstop at or
 *     past it, as disposed or cancelled before it; twice is once.
 *  6. A sleep answers 'slept' at the first observation at or past its wake
 *     time and before the end, 'expired' at the end or a cancellation.
 *  7. A child never ends after its parent; the parent's expiry is the
 *     child's expiry, its cancellation the child's cancellation. A child of
 *     a live parent is given min(cap, what its parent has left) as its
 *     budgetMs, and every ended deadline's signal carries the reason it
 *     ended for.
 *  8. At the end of a step that entered it, the deadline agrees with the
 *     driver's time, not merely with the last reading it took.
 *  9. At most one armed timer, and while a boundary is outstanding exactly
 *     one, due at the earliest of them.
 * 10. Once everything has ended and settled: no timer, no listener on the
 *     outside signal or on a deadline's own signal (the test's excepted), no
 *     hold; and a child disposed while its root lives holds nothing at once.
 * 11. No unhandled rejection, late errors of discarded work included.
 * 12. Outcomes are a function of the ordered trace of readings and calls: a
 *     timer firing is one more observation at its reading. Checked without
 *     the specification: every seed's script is replayed three more times,
 *     with observations that find nothing due inserted, repeated and
 *     removed (a getter read, an early, duplicate or obsolete timer
 *     callback, a held()), and the outcomes after every step must be the
 *     same as the first run's. An observation finds nothing due when the
 *     primitive's last reading equals the driver's time and no sleep has
 *     started since that reading.
 *
 * A clock that calls back synchronously is outside the contract, so the
 * driver's clock never does; the fixed cases cover its refusal.
 *
 * DEADLINE_MODEL_SEEDS, DEADLINE_MODEL_FIRST_SEED and DEADLINE_MODEL_IGNORE
 * (a comma-separated list of property tags, `P9` or `P9:count`) widen or
 * narrow a run by hand, and DEADLINE_MODEL_DUMP names a file to write every
 * failing run to; the defaults are what CI runs.
 */
import { describe, it, expect } from 'vitest';
import { getEventListeners } from 'node:events';
import { writeFileSync } from 'node:fs';
import {
  deadline,
  DeadlineExpired,
  PARENT_GRACE_MS,
  type Deadline,
  type DeadlineEnd,
  type MonotonicClock
} from '@debugmcp/shared';

const GRACE = PARENT_GRACE_MS;
const SEEDS = Number(process.env.DEADLINE_MODEL_SEEDS ?? 3000);
const FIRST_SEED = Number(process.env.DEADLINE_MODEL_FIRST_SEED ?? 1);
const IGNORE = new Set((process.env.DEADLINE_MODEL_IGNORE ?? '').split(',').map((tag) => tag.trim()).filter(Boolean));
const DUMP = process.env.DEADLINE_MODEL_DUMP;
const EPSILON = 1e-6;

// ------------------------------------------------------------------ randomness

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Random {
  constructor(private readonly next: () => number) {}
  chance(p: number): boolean {
    return this.next() < p;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)];
  }
  weighted<T extends string>(table: ReadonlyArray<readonly [T, number]>): T {
    const total = table.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = this.next() * total;
    for (const [value, weight] of table) {
      roll -= weight;
      if (roll < 0) return value;
    }
    return table[table.length - 1][0];
  }
}

// ------------------------------------------------------------------ outcomes

type Kind = 'sleep' | 'race' | 'request';
type EndWhy = Exclude<DeadlineEnd, 'backstop'>;

type Outcome =
  | { k: 'pending' }
  | { k: 'slept' }
  | { k: 'expired' }
  | { k: 'value'; v: unknown }
  | { k: 'error'; e: unknown }
  | { k: 'deadline'; why: DeadlineEnd };

function short(outcome: Outcome): string {
  switch (outcome.k) {
    case 'value':
      return 'value';
    case 'error':
      return 'error';
    case 'deadline':
      return `deadline(${outcome.why})`;
    default:
      return outcome.k;
  }
}

function describeOutcome(outcome: Outcome): string {
  switch (outcome.k) {
    case 'value':
      return `value ${String(outcome.v)}`;
    case 'error':
      return `error "${outcome.e instanceof Error ? outcome.e.message : String(outcome.e)}"`;
    default:
      return short(outcome);
  }
}

/** An outcome as text, the same across replays (values and errors by what they say, not by identity). */
function normalOutcome(outcome: Outcome): string {
  switch (outcome.k) {
    case 'value':
      return `value(${typeof outcome.v === 'string' ? outcome.v : 'object'})`;
    case 'error':
      return `error(${outcome.e instanceof Error ? outcome.e.message : String(outcome.e)})`;
    case 'deadline':
      return `deadline(${outcome.why})`;
    default:
      return outcome.k;
  }
}

function sameOutcome(a: Outcome, b: Outcome): boolean {
  if (a.k !== b.k) return false;
  if (a.k === 'value' && b.k === 'value') return Object.is(a.v, b.v);
  if (a.k === 'error' && b.k === 'error') return a.e === b.e;
  if (a.k === 'deadline' && b.k === 'deadline') return a.why === b.why;
  return true;
}

// ------------------------------------------------------------------ actions

type Action =
  | { a: 'advance'; by: number }
  | { a: 'sleep'; node: number; ms: number }
  | { a: 'race'; node: number }
  | { a: 'request'; node: number; inside: Action[]; onAbandoned: Action[]; ending: 'pending' | 'throw' }
  | { a: 'child'; node: number; cap?: number }
  | { a: 'dispose'; node: number }
  | { a: 'abortOutside' }
  | { a: 'settle'; pick: number; ok: boolean; value: SettleValue; by: number }
  | { a: 'settleLate'; by: number; pick: number; ok: boolean; value: SettleValue; moves: number }
  | { a: 'fire'; which: 'armed' | 'stale'; pick: number; when: 'early' | 'onTime' | 'late'; frac: number; inserted?: true }
  | { a: 'read'; node: number; what: 'expired' | 'remaining' | 'signal' }
  | { a: 'held'; pick: number }
  | { a: 'listen'; node: number; then: Action[] };

type ActionName = Action['a'];

/**
 * What a fulfilled work's value is: a string, or an object whose `then`
 * accessor (defined after the work is fulfilled, as a caller's object can
 * be) moves the driver's time or throws when it is read.
 */
type SettleValue = 'plain' | 'movesTime' | 'throws';

// Mostly small steps, so a run spends its time near the boundaries rather than after them.
const SMALL_ADVANCES = [0, 0.4, 1, 3, 7, 12, 20, 30];
const LARGE_ADVANCES = [49.6, 50, 99.6, 100, 250, 260, 400];
const NESTED_ADVANCES = [0.5, 10, 60, 120, 260, 300, 400];
const SLEEPS = [-3, 0, 5, 30, 49.6, 80, 400, Number.NaN];
const CAPS: ReadonlyArray<number | undefined> = [undefined, -5, 0, 20, 60, 150, 10_000];

function generate(r: Random, kind: ActionName, depth: number): Action {
  switch (kind) {
    case 'advance':
      return { a: 'advance', by: r.pick(depth > 0 ? NESTED_ADVANCES : r.chance(0.8) ? SMALL_ADVANCES : LARGE_ADVANCES) };
    case 'sleep':
      return { a: 'sleep', node: r.int(1000), ms: r.pick(SLEEPS) };
    case 'race':
      return { a: 'race', node: r.int(1000) };
    case 'request':
      return {
        a: 'request',
        node: r.int(1000),
        inside: depth < 2 && r.chance(0.45) ? generateNested(r, depth + 1) : [],
        onAbandoned: depth < 2 && r.chance(0.25) ? generateNested(r, depth + 1) : [],
        ending: r.chance(0.15) ? 'throw' : 'pending'
      };
    case 'child': {
      const cap = r.pick(CAPS);
      return cap === undefined ? { a: 'child', node: r.int(1000) } : { a: 'child', node: r.int(1000), cap };
    }
    case 'dispose':
      return { a: 'dispose', node: r.int(1000) };
    case 'abortOutside':
      return { a: 'abortOutside' };
    case 'settle':
      return { a: 'settle', pick: r.int(1000), ok: r.chance(0.6), value: settleValue(r), by: r.pick(NESTED_ADVANCES) };
    case 'settleLate':
      // Time passes with nobody entering, then work whose operation has already ended answers.
      return {
        a: 'settleLate',
        by: r.pick(LARGE_ADVANCES),
        pick: r.int(1000),
        ok: r.chance(0.6),
        value: settleValue(r),
        moves: r.pick(NESTED_ADVANCES)
      };
    case 'fire':
      return {
        a: 'fire',
        which: r.chance(0.75) ? 'armed' : 'stale',
        pick: r.int(1000),
        when: r.weighted([['early', 4], ['onTime', 3], ['late', 2]] as const),
        frac: r.pick([0, 0.4, 0.9, 0.996])
      };
    case 'read':
      return { a: 'read', node: r.int(1000), what: r.pick(['expired', 'remaining', 'signal'] as const) };
    case 'held':
      return { a: 'held', pick: r.int(1000) };
    case 'listen':
      return { a: 'listen', node: r.int(1000), then: generateNested(r, depth + 1) };
  }
}

function settleValue(r: Random): SettleValue {
  return r.weighted<SettleValue>([['plain', 6], ['movesTime', 3], ['throws', 2]]);
}

function generateNested(r: Random, depth: number): Action[] {
  const actions: Action[] = [];
  const count = 1 + r.int(3);
  for (let i = 0; i < count; i++) {
    const kind = r.weighted<ActionName>([
      ['advance', 6], ['request', 5], ['dispose', 2], ['held', 4], ['child', 3],
      ['read', 4], ['sleep', 2], ['race', 2], ['abortOutside', 1], ['fire', 2]
    ]);
    actions.push(generate(r, kind, depth));
  }
  return actions;
}

function generateStep(r: Random, hasOutside: boolean): Action {
  const kind = r.weighted<ActionName>([
    ['advance', 14], ['sleep', 8], ['race', 6], ['request', 14], ['child', 6], ['dispose', 3],
    ['abortOutside', hasOutside ? 2 : 0], ['settle', 12], ['settleLate', 5], ['fire', 10], ['read', 8], ['held', 6], ['listen', 6]
  ]);
  return generate(r, kind, 0);
}

// ------------------------------------------------------------------ the specification

interface SNode {
  readonly id: number;
  readonly end: number;
  /** What the contract says it is given: a root its budget, a child min(cap, what a live parent has left). */
  readonly budgetMs: number;
  ended?: EndWhy;
  readonly children: SNode[];
}

interface SOp {
  readonly id: number;
  readonly kind: Kind;
  readonly node: SNode;
  outcome: Outcome;
  readonly wake: number;
  readonly sent: boolean;
  /** A sleep not yet past the reading that started it: that reading does not wake it. */
  fresh: boolean;
  decidedBy?: string;
}

/** What the contract says, replayed over the ordered trace of calls and readings. */
class Spec {
  readonly nodes: SNode[] = [];
  readonly ops: SOp[] = [];
  lastRead = Number.NEGATIVE_INFINITY;
  context = '';

  private pendingOf(node: SNode): SOp[] {
    return this.ops.filter((op) => op.node === node && op.outcome.k === 'pending');
  }

  private decide(op: SOp, outcome: Outcome, by: string): void {
    op.outcome = outcome;
    op.decidedBy = by;
  }

  /** One observation at reading v. Returns whether anything was due. */
  observe(v: number, by: string): boolean {
    let changed = false;
    for (const node of this.nodes) {
      if (node.ended === undefined && v >= node.end) {
        this.finish(node, 'budget', by);
        changed = true;
      }
      for (const op of this.pendingOf(node)) {
        if (op.kind === 'sleep' && !op.fresh && node.ended === undefined && v >= op.wake) {
          this.decide(op, { k: 'slept' }, by);
          changed = true;
        } else if (op.kind === 'request' && node.ended === 'budget' && v >= node.end + GRACE) {
          this.decide(op, { k: 'deadline', why: 'backstop' }, by);
          changed = true;
        }
      }
    }
    return changed;
  }

  wouldChange(v: number): boolean {
    for (const node of this.nodes) {
      if (node.ended === undefined && v >= node.end) return true;
      for (const op of this.pendingOf(node)) {
        if (op.kind === 'sleep' && !op.fresh && node.ended === undefined && v >= op.wake) return true;
        if (op.kind === 'request' && node.ended === 'budget' && v >= node.end + GRACE) return true;
      }
    }
    return false;
  }

  read(v: number): void {
    this.lastRead = v;
    this.observe(v, `a reading during ${this.context}`);
    for (const op of this.ops) op.fresh = false;
  }

  private finish(node: SNode, why: EndWhy, by: string): void {
    node.ended = why;
    for (const op of this.pendingOf(node)) {
      if (op.kind === 'sleep') this.decide(op, { k: 'expired' }, by);
      else if (op.kind === 'race') this.decide(op, { k: 'deadline', why }, by);
    }
  }

  private cancel(node: SNode, why: 'cancelled' | 'disposed', by: string): void {
    if (node.ended === undefined) this.finish(node, why, by);
    for (const op of this.pendingOf(node)) {
      if (op.kind === 'request') this.decide(op, { k: 'deadline', why }, by);
    }
    for (const child of node.children) this.cancel(child, 'cancelled', by);
  }

  createRoot(budget: number, now: number): SNode {
    const end = now + budget;
    const node: SNode = { id: this.nodes.length, end, budgetMs: Math.max(0, budget), children: [] };
    if (now >= end) node.ended = 'budget';
    this.nodes.push(node);
    return node;
  }

  child(parent: SNode, cap: number | undefined, now: number): SNode {
    this.observe(now, `child() on node#${parent.id}`);
    const own = cap === undefined ? Number.POSITIVE_INFINITY : now + cap;
    const end = own >= parent.end ? parent.end : own;
    const left = parent.end - now;
    const budgetMs = Math.max(0, cap === undefined ? left : Math.min(cap, left));
    const node: SNode = { id: this.nodes.length, end, budgetMs, children: [] };
    if (parent.ended !== undefined) node.ended = parent.ended === 'budget' ? 'budget' : 'cancelled';
    else if (now >= end) node.ended = 'budget';
    parent.children.push(node);
    this.nodes.push(node);
    return node;
  }

  private op(kind: Kind, node: SNode, outcome: Outcome, wake: number, sent: boolean): SOp {
    const op: SOp = { id: this.ops.length, kind, node, outcome, wake, sent, fresh: kind === 'sleep' && outcome.k === 'pending' };
    this.ops.push(op);
    return op;
  }

  sleep(node: SNode, ms: number, now: number): SOp {
    this.observe(now, `sleep() on node#${node.id}`);
    const wake = now + (Number.isNaN(ms) ? 0 : Math.max(0, ms));
    return this.op('sleep', node, node.ended === undefined ? { k: 'pending' } : { k: 'expired' }, wake, false);
  }

  race(node: SNode, now: number): SOp {
    this.observe(now, `race() on node#${node.id}`);
    return this.op('race', node, node.ended === undefined ? { k: 'pending' } : { k: 'deadline', why: node.ended }, 0, false);
  }

  request(node: SNode, now: number): SOp {
    this.observe(now, `request() on node#${node.id}`);
    const sent = node.ended === undefined;
    return this.op('request', node, sent ? { k: 'pending' } : { k: 'deadline', why: node.ended as EndWhy }, 0, sent);
  }

  sendThrew(op: SOp, now: number, error: Error): void {
    this.observe(now, `the settlement of request#${op.id}'s throw`);
    if (op.outcome.k === 'pending') this.decide(op, { k: 'error', e: error }, 'a synchronous throw from send');
  }

  /**
   * A settlement the deadline learns of: an entry, whether or not its
   * operation is still pending. `thrownOnResolve` is what a fulfilled
   * value's `then` accessor throws when the caller's promise is resolved
   * with it, which rejects that promise with it.
   */
  settle(op: SOp, ok: boolean, payload: unknown, now: number, thrownOnResolve?: Error): void {
    this.observe(now, `the settlement of ${op.kind}#${op.id}`);
    if (op.outcome.k === 'pending') {
      const outcome: Outcome = !ok
        ? { k: 'error', e: payload }
        : thrownOnResolve
          ? { k: 'error', e: thrownOnResolve }
          : { k: 'value', v: payload };
      this.decide(op, outcome, `the settlement of ${op.kind}#${op.id}`);
    }
  }

  dispose(node: SNode, now: number): void {
    this.observe(now, `dispose() on node#${node.id}`);
    this.cancel(node, 'disposed', `dispose() on node#${node.id}`);
  }

  abortOutside(root: SNode, now: number): void {
    this.observe(now, 'the outside abort');
    this.cancel(root, 'cancelled', 'the outside abort');
  }

  entry(now: number, by: string): void {
    this.observe(now, by);
  }

  earliest(): number | undefined {
    let at = Number.POSITIVE_INFINITY;
    for (const node of this.nodes) {
      if (node.ended === undefined) at = Math.min(at, node.end);
      for (const op of this.pendingOf(node)) {
        if (op.kind === 'sleep') at = Math.min(at, op.wake);
        if (op.kind === 'request' && node.ended === 'budget') at = Math.min(at, node.end + GRACE);
      }
    }
    return at === Number.POSITIVE_INFINITY ? undefined : at;
  }

  /** The node and every node made under it. */
  subtree(node: SNode): SNode[] {
    return [node, ...node.children.flatMap((child) => this.subtree(child))];
  }

  quiescent(): boolean {
    return this.nodes.every((node) => node.ended !== undefined) && this.ops.every((op) => op.kind !== 'request' || op.outcome.k !== 'pending');
  }
}

// ------------------------------------------------------------------ the driver

interface DNode {
  readonly id: number;
  readonly d: Deadline;
  readonly signal: AbortSignal;
  testListeners: number;
  readonly spec: SNode;
}

interface DOp {
  readonly id: number;
  readonly kind: Kind;
  readonly node: DNode;
  observed: Outcome;
  readonly spec: SOp;
  settleWork?: (ok: boolean, payload: unknown) => void;
  workSettled: boolean;
  held?: () => boolean;
  sendCalls: number;
}

interface Timer {
  readonly id: number;
  readonly at: number;
  readonly cb: () => void;
  state: 'armed' | 'cleared' | 'fired';
  /** Fired by an observation a replay inserted: not one of the stale callbacks the script's own steps may run. */
  byInsertion?: true;
}

interface Violation {
  readonly tag: string;
  readonly message: string;
  readonly step: number;
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

async function drain(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

class Run {
  now = 0;
  private seq = 0;
  readonly timers: Timer[] = [];
  readonly spec = new Spec();
  readonly nodes: DNode[] = [];
  readonly ops: DOp[] = [];
  readonly trace: string[] = [];
  readonly violations: Violation[] = [];
  stopped = false;
  outside: AbortController | undefined;
  private depth = 0;
  private entered = false;
  private reads = 0;
  /** The primitive's last reading, as the driver's clock saw it (no specification involved). */
  private lastReading = Number.NEGATIVE_INFINITY;
  /** A sleep was started after the last reading: the next reading may answer it. */
  private freshSleep = false;
  /** The node a top-level dispose step disposed, for the hold check after it. */
  private disposedChild: DNode | undefined;
  private cleanAdmission: { op: DOp; readsAtCall: number } | undefined;
  private readonly unhandledAtStart = unhandled.length;

  readonly clock: MonotonicClock = {
    now: () => {
      this.reads += 1;
      this.lastReading = this.now;
      this.freshSleep = false;
      this.spec.read(this.now);
      return this.now;
    },
    setTimeout: (cb: () => void, ms: number) => {
      const timer: Timer = { id: ++this.seq, at: this.now + ms, cb, state: 'armed' };
      this.timers.push(timer);
      return timer.id;
    },
    clearTimeout: (handle: unknown) => {
      const timer = this.timers.find((t) => t.id === handle);
      if (timer && timer.state === 'armed') timer.state = 'cleared';
    }
  };

  violate(tag: string, message: string, stop: boolean): void {
    const property = tag.split(':')[0];
    if (IGNORE.has(tag) || IGNORE.has(property)) return;
    if (this.violations.some((v) => v.tag === tag)) {
      if (stop) this.stopped = true;
      return;
    }
    this.violations.push({ tag, message, step: this.trace.length });
    if (stop) this.stopped = true;
  }

  private node(pick: number): DNode {
    return this.nodes[pick % this.nodes.length];
  }

  addNode(d: Deadline, spec: SNode): void {
    this.nodes.push({ id: this.nodes.length, d, signal: d.signal, testListeners: 0, spec });
  }

  private addOp(kind: Kind, node: DNode, spec: SOp): DOp {
    const op: DOp = { id: this.ops.length, kind, node, observed: { k: 'pending' }, spec, workSettled: false, sendCalls: 0 };
    this.ops.push(op);
    return op;
  }

  private watch(op: DOp, promise: Promise<unknown>): void {
    promise.then(
      (value) => {
        op.observed = value === 'slept' && op.kind === 'sleep'
          ? { k: 'slept' }
          : value === 'expired' && op.kind === 'sleep'
            ? { k: 'expired' }
            : { k: 'value', v: value };
      },
      (error: unknown) => {
        op.observed = error instanceof DeadlineExpired ? { k: 'deadline', why: error.why } : { k: 'error', e: error };
      }
    );
  }

  private nested(actions: Action[], label: string): void {
    const context = this.spec.context;
    this.depth += 1;
    this.spec.context = `${context} > ${label}`;
    try {
      for (const action of actions) this.exec(action);
    } catch (error) {
      this.violate('throw', `a nested action threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}`, true);
    } finally {
      this.depth -= 1;
      this.spec.context = context;
    }
  }

  exec(action: Action): void {
    if (this.stopped) return;
    const nestedLabel = this.depth > 0 ? ' (nested)' : '';
    switch (action.a) {
      case 'advance':
        this.now += action.by;
        return;
      case 'sleep': {
        const node = this.node(action.node);
        this.entered = true;
        const spec = this.spec.sleep(node.spec, action.ms, this.now);
        const op = this.addOp('sleep', node, spec);
        this.watch(op, node.d.sleep(action.ms));
        this.freshSleep = true;
        return;
      }
      case 'race': {
        const node = this.node(action.node);
        this.entered = true;
        const spec = this.spec.race(node.spec, this.now);
        const op = this.addOp('race', node, spec);
        const work = new Promise<unknown>((resolve, reject) => {
          op.settleWork = (ok, payload) => (ok ? resolve(payload) : reject(payload));
        });
        this.watch(op, node.d.race(work));
        return;
      }
      case 'request': {
        const node = this.node(action.node);
        this.entered = true;
        const clean = this.depth === 0 && node.spec.ended === undefined && !this.spec.wouldChange(this.now);
        const spec = this.spec.request(node.spec, this.now);
        const op = this.addOp('request', node, spec);
        if (clean) this.cleanAdmission = { op, readsAtCall: this.reads };
        const send = (_timeoutMs: number, abandoned: AbortSignal, held: () => boolean): Promise<unknown> => {
          op.sendCalls += 1;
          if (this.cleanAdmission?.op === op) {
            const readings = this.reads - this.cleanAdmission.readsAtCall;
            this.cleanAdmission = undefined;
            if (readings !== 1) this.violate('P1:readings', `request#${op.id}: ${readings} readings before send in a clean admission`, true);
          }
          if (!spec.sent) this.violate('P1:sent-though-refused', `request#${op.id} on node#${node.id}: send was called, but at its reading the deadline had ended (${node.spec.ended})`, true);
          op.held = held;
          if (action.onAbandoned.length > 0) {
            abandoned.addEventListener('abort', () => this.nested(action.onAbandoned, `request#${op.id}'s abandonment`), { once: true });
          }
          this.nested(action.inside, `request#${op.id}'s send`);
          if (action.ending === 'throw') {
            const error = new Error(`send#${op.id} threw`);
            this.spec.sendThrew(spec, this.now, error);
            throw error;
          }
          return new Promise<unknown>((resolve, reject) => {
            op.settleWork = (ok, payload) => (ok ? resolve(payload) : reject(payload));
          });
        };
        this.watch(op, node.d.request(send));
        if (this.cleanAdmission?.op === op) this.cleanAdmission = undefined;
        if (spec.sent && op.sendCalls === 0) {
          this.violate('P1:refused-though-live', `request#${op.id} on node#${node.id}${nestedLabel}: refused, but at its reading ${this.now} the deadline (end ${node.spec.end}) had not ended`, true);
        } else if (op.sendCalls > 1) {
          this.violate('P1:sent-twice', `request#${op.id}: send called ${op.sendCalls} times`, true);
        }
        return;
      }
      case 'child': {
        const parent = this.node(action.node);
        this.entered = true;
        const spec = this.spec.child(parent.spec, action.cap, this.now);
        const d = parent.d.child(action.cap);
        this.addNode(d, spec);
        // A child of an ended parent is born ended: what it was given is not pinned here.
        if (parent.spec.ended === undefined && Math.abs(d.budgetMs - spec.budgetMs) > EPSILON) {
          this.violate('P7:budgetMs', `child node#${spec.id} of node#${parent.id} (cap ${String(action.cap)}) at ${this.now}: budgetMs ${d.budgetMs}, expected ${spec.budgetMs}`, true);
        }
        return;
      }
      case 'dispose': {
        const node = this.node(action.node);
        this.entered = true;
        if (this.depth === 0 && node.id !== 0 && this.nodes[0].spec.ended === undefined) this.disposedChild = node;
        this.spec.dispose(node.spec, this.now);
        node.d.dispose();
        return;
      }
      case 'abortOutside': {
        if (!this.outside || this.outside.signal.aborted) return;
        this.entered = true;
        this.spec.abortOutside(this.nodes[0].spec, this.now);
        this.outside.abort();
        return;
      }
      case 'settle': {
        const open = this.ops.filter((op) => op.settleWork && !op.workSettled);
        if (open.length === 0) return;
        this.settleOne(open[action.pick % open.length], action.ok, action.value, action.by);
        return;
      }
      case 'settleLate': {
        this.now += action.by;
        const open = this.ops.filter((op) => op.settleWork && !op.workSettled);
        if (open.length === 0) return;
        const late = open.filter((op) => op.spec.outcome.k !== 'pending');
        const pool = late.length > 0 ? late : open;
        this.settleOne(pool[action.pick % pool.length], action.ok, action.value, action.moves);
        return;
      }
      case 'fire': {
        const pool = action.which === 'armed'
          ? this.timers.filter((t) => t.state === 'armed').sort((x, y) => x.at - y.at || x.id - y.id)
          : this.timers.filter((t) => t.state !== 'armed' && !t.byInsertion);
        if (pool.length === 0) return;
        const timer = pool[action.pick % pool.length];
        if (action.which === 'armed') {
          if (action.when === 'early' && timer.at > this.now) this.now += (timer.at - this.now) * action.frac;
          else if (action.when === 'onTime') this.now = Math.max(this.now, timer.at);
          else if (action.when === 'late') this.now = Math.max(this.now, timer.at) + 1 + action.frac * 300;
          timer.state = 'fired';
          if (action.inserted) timer.byInsertion = true;
        }
        this.entered = true;
        timer.cb();
        return;
      }
      case 'read': {
        const node = this.node(action.node);
        this.entered = true;
        this.spec.entry(this.now, `${action.what} on node#${node.id}`);
        const top = this.depth === 0;
        const answer = action.what === 'expired'
          ? node.d.expired
          : action.what === 'remaining'
            ? node.d.remaining()
            : node.d.signal.aborted;
        const ended = node.spec.ended !== undefined;
        if (action.what === 'remaining') {
          const want = ended ? 0 : node.spec.end - this.now;
          if (Math.abs((answer as number) - want) > EPSILON) {
            this.violate('P2:remaining', `remaining() on node#${node.id}${nestedLabel} at ${this.now}: ${String(answer)}, expected ${want}`, true);
          }
        } else if (action.what === 'expired' || top) {
          if (answer !== ended) {
            this.violate(`P2:${action.what}`, `${action.what === 'signal' ? 'signal.aborted' : 'expired'} on node#${node.id}${nestedLabel} at ${this.now}: ${String(answer)}, expected ${ended}`, true);
          }
        }
        return;
      }
      case 'held': {
        const open = this.ops.filter((op) => op.held);
        if (open.length === 0) return;
        const op = open[action.pick % open.length];
        this.entered = true;
        this.spec.entry(this.now, `held() of request#${op.id}`);
        const answer = op.held?.();
        const want = op.spec.outcome.k === 'pending';
        if (answer !== want) {
          this.violate('P4:held', `held() of request#${op.id}${nestedLabel} at ${this.now} (end ${op.node.spec.end}): ${String(answer)}, expected ${want}`, true);
        }
        return;
      }
      case 'listen': {
        const node = this.node(action.node);
        node.testListeners += 1;
        node.signal.addEventListener('abort', () => {
          node.testListeners -= 1;
          this.nested(action.then, `a listener on node#${node.id}`);
        }, { once: true });
        return;
      }
    }
  }

  /** Fulfil or reject one work; a fulfilled object gets its `then` accessor only after the work holds it. */
  private settleOne(op: DOp, ok: boolean, value: SettleValue, by: number): void {
    op.workSettled = true;
    const thrown = new Error(`the then accessor of answer#${op.id} threw`);
    const payload: unknown = !ok ? new Error(`work#${op.id} failed`) : value === 'plain' ? `answer#${op.id}` : { answer: op.id };
    this.spec.settle(op.spec, ok, payload, this.now, ok && value === 'throws' ? thrown : undefined);
    this.entered = true;
    op.settleWork?.(ok, payload);
    if (ok && value !== 'plain') {
      Object.defineProperty(payload, 'then', {
        get: () => {
          if (value === 'throws') throw thrown;
          this.now += by;
          return undefined;
        }
      });
    }
  }

  /** Whether an observation now would find nothing due, judged from the primitive's own readings. */
  inert(): boolean {
    return this.lastReading === this.now && !this.freshSleep;
  }

  /** A step that only observes: a getter read, held(), or a stale timer callback. */
  static observes(action: Action): boolean {
    return action.a === 'read' || action.a === 'held' || (action.a === 'fire' && action.which === 'stale');
  }

  /** One observation that finds nothing due, chosen at random among those available now. */
  noOpObservation(r: Random): Action {
    const kind = r.weighted([['read', 3], ['stale', 2], ['early', 2], ['held', 1]] as const);
    if (kind === 'stale' && this.timers.some((t) => t.state !== 'armed')) {
      return { a: 'fire', which: 'stale', pick: r.int(1000), when: 'onTime', frac: 0 };
    }
    const [next] = this.timers.filter((t) => t.state === 'armed').sort((x, y) => x.at - y.at || x.id - y.id);
    if (kind === 'early' && next && next.at > this.now) {
      return { a: 'fire', which: 'armed', pick: 0, when: 'early', frac: 0, inserted: true };
    }
    if (kind === 'held' && this.ops.some((op) => op.held)) return { a: 'held', pick: r.int(1000) };
    return { a: 'read', node: r.int(1000), what: r.pick(['expired', 'remaining', 'signal'] as const) };
  }

  /** What every operation and deadline has answered, and what is armed, at this point. */
  snapshot(): string {
    const ops = this.ops.map((op) => `${op.id}:${normalOutcome(op.observed)}:${op.sendCalls}`).join(' ');
    const nodes = this.nodes.map((node) => {
      const reason: unknown = node.signal.reason;
      return `${node.id}:${node.signal.aborted ? (reason instanceof DeadlineExpired ? reason.why : 'other') : 'live'}`;
    }).join(' ');
    // Due times to the model's tolerance: a timer armed again from another reading is due at the same
    // boundary, by a sum (reading plus delay) that can differ from the first in its last digit.
    const armed = this.timers.filter((t) => t.state === 'armed').map((t) => t.at).sort((a, b) => a - b).map((at) => at.toFixed(6)).join(',');
    // The driver's time too: the final phase moves it to those due times.
    return `now ${this.now.toFixed(6)} | ops ${ops} | nodes ${nodes} | armed ${armed}`;
  }

  async step(action: Action): Promise<void> {
    if (this.stopped) return;
    this.trace.push(JSON.stringify(action, (_key, v: unknown) => (typeof v === 'number' && Number.isNaN(v) ? 'NaN' : v)));
    this.entered = false;
    this.spec.context = `step ${this.trace.length} (${action.a})`;
    try {
      this.exec(action);
    } catch (error) {
      this.violate('throw', `step threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}`, true);
    }
    await drain();
    if (this.stopped) return;
    // P8: a step that entered the deadline leaves it agreeing with the driver's time.
    if (this.entered && this.spec.lastRead < this.now && this.spec.observe(this.now, 'the driver\'s time at the end of the step')) {
      this.violate('P8:behind', `at the end of step ${this.trace.length} the deadline's last reading was ${this.spec.lastRead}, but time was ${this.now} and a boundary between them was not applied`, true);
      return;
    }
    this.check();
  }

  check(): void {
    // P10: a child disposed while its root lives holds nothing at once.
    const disposed = this.disposedChild;
    this.disposedChild = undefined;
    if (disposed) {
      const under = new Set(this.spec.subtree(disposed.spec));
      for (const op of this.ops) {
        if (op.held && under.has(op.node.spec) && op.held()) {
          this.violate('P10:hold', `request#${op.id} on node#${op.node.id} is still held after node#${disposed.id} was disposed while its root lives`, true);
          return;
        }
      }
    }
    for (const op of this.ops) {
      if (!sameOutcome(op.observed, op.spec.outcome)) {
        const why = op.spec.decidedBy ? ` (decided by ${op.spec.decidedBy})` : '';
        this.violate(
          `${op.kind}:${short(op.spec.outcome)}->${short(op.observed)}`,
          `${op.kind}#${op.id} on node#${op.node.id} (end ${op.node.spec.end}${op.kind === 'sleep' ? `, wake ${op.spec.wake}` : ''}) at ${this.now}: expected ${describeOutcome(op.spec.outcome)}${why}, got ${describeOutcome(op.observed)}`,
          true
        );
        return;
      }
    }
    if (unhandled.length > this.unhandledAtStart) {
      const reason = unhandled[this.unhandledAtStart];
      this.violate('P11', `an unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`, true);
      return;
    }
    const armed = this.timers.filter((t) => t.state === 'armed');
    const due = this.spec.earliest();
    if (due === undefined) {
      if (armed.length > 0) this.violate('P10:timer', `${armed.length} timer(s) armed (due ${armed.map((t) => t.at).join(', ')}) with nothing outstanding`, false);
    } else if (armed.length !== 1) {
      this.violate('P9:count', `${armed.length} timers armed (due ${armed.map((t) => t.at).join(', ')}); the earliest boundary is ${due}`, false);
    } else if (Math.abs(armed[0].at - due) > EPSILON) {
      this.violate('P9:due', `the timer is due at ${armed[0].at}, the earliest boundary is ${due}`, false);
    }
    if (this.spec.quiescent() && this.outside) {
      const count = getEventListeners(this.outside.signal, 'abort').length;
      if (count > 0) this.violate('P10:outside', `${count} listener(s) left on the outside signal with nothing outstanding`, false);
    }
    for (const node of this.nodes) {
      if (node.spec.ended === undefined) continue;
      // P7: an ended deadline's signal carries the reason it ended for.
      const reason: unknown = node.signal.reason;
      const why = reason instanceof DeadlineExpired ? reason.why : undefined;
      if (!node.signal.aborted || why !== node.spec.ended) {
        this.violate('P7:reason', `node#${node.id} ended (${node.spec.ended}), but its signal is ${node.signal.aborted ? `aborted with ${String(why)}` : 'not aborted'}`, false);
      }
      const count = getEventListeners(node.signal, 'abort').length;
      if (count !== node.testListeners) {
        this.violate('P10:listeners', `node#${node.id} has ended with ${count} abort listener(s) on its signal; the test owns ${node.testListeners}`, false);
      }
    }
  }
}

interface Result {
  readonly seed: number;
  readonly header: string;
  readonly trace: readonly string[];
  readonly violations: readonly Violation[];
  /** What everything had answered after each step of the script, then after the final phase. */
  readonly snapshots: readonly string[];
}

/** How a replay changes the script's observations; `base` runs it as generated. */
type Replay = 'base' | 'inserted' | 'repeated' | 'removed';

async function runSeed(seed: number, replay: Replay = 'base'): Promise<Result> {
  const r = new Random(mulberry32(seed));
  // The replays' own choices come from a stream of their own, so the script's stream stays aligned.
  const extra = new Random(mulberry32(seed ^ 0x5bd1e995));
  const run = new Run();
  run.now = r.pick([0, 89.87486441736081, 1000.25]);
  const budget = r.chance(0.04) ? r.pick([0, -5]) : r.pick([50, 100, 137.5, 300, 600]);
  run.outside = r.chance(0.4) ? new AbortController() : undefined;
  const header = `start ${run.now}, budget ${budget}${run.outside ? ', with an outside signal' : ''}`;
  run.spec.context = 'creation';
  const rootSpec = run.spec.createRoot(budget, run.now);
  const root = deadline(budget, { clock: run.clock, parent: run.outside?.signal, label: 'model' });
  run.addNode(root, rootSpec);

  const steps = 18 + r.int(18);
  const script: Action[] = [];
  for (let i = 0; i < steps; i++) script.push(generateStep(r, run.outside !== undefined));
  const snapshots: string[] = [];
  for (const action of script) {
    if (run.stopped) break;
    if (replay === 'removed' && Run.observes(action) && run.inert()) {
      snapshots.push(run.snapshot());
      continue;
    }
    await run.step(action);
    if (replay === 'repeated' && Run.observes(action)) await run.step(action);
    if (replay === 'inserted' && !run.stopped && run.inert() && extra.chance(0.5)) await run.step(run.noOpObservation(extra));
    snapshots.push(run.snapshot());
  }
  // Every boundary, on time, until nothing is armed.
  for (let i = 0; i < 40 && !run.stopped; i++) {
    if (!run.timers.some((t) => t.state === 'armed')) break;
    await run.step({ a: 'fire', which: 'armed', pick: 0, when: 'onTime', frac: 0 });
  }
  if (!run.stopped) {
    if (!run.spec.quiescent()) {
      run.violate('P9:progress', `no timer is armed, but boundaries are outstanding (the earliest at ${run.spec.earliest()})`, true);
    }
  }
  if (!run.stopped) {
    // No hold remains, a late settlement changes nothing, and a second dispose is none.
    const held = run.ops.filter((op) => op.held).length;
    for (let i = 0; i < held && !run.stopped; i++) await run.step({ a: 'held', pick: i });
    while (!run.stopped && run.ops.some((op) => op.settleWork && !op.workSettled)) {
      await run.step({ a: 'settle', pick: 0, ok: r.chance(0.5), value: settleValue(r), by: r.pick(NESTED_ADVANCES) });
    }
    await run.step({ a: 'dispose', node: 0 });
    if (!run.stopped && run.timers.some((t) => t.state === 'armed')) {
      run.violate('P10:timer', 'a timer is still armed after everything ended', false);
    }
  }
  snapshots.push(run.snapshot());
  return { seed, header: replay === 'base' ? header : `${header}; the ${replay} replay`, trace: run.trace, violations: run.violations, snapshots };
}

/** P12: the replays of a seed that passed must answer exactly as it did, step for step. */
async function replays(base: Result): Promise<Result[]> {
  const failures: Result[] = [];
  for (const replay of ['inserted', 'repeated', 'removed'] as const) {
    const result = await runSeed(base.seed, replay);
    if (result.violations.length > 0) {
      failures.push(result);
      continue;
    }
    const length = Math.max(base.snapshots.length, result.snapshots.length);
    for (let i = 0; i < length; i++) {
      if (base.snapshots[i] !== result.snapshots[i]) {
        const where = i < base.snapshots.length - 1 ? `after script step ${i + 1}` : 'after the final phase';
        failures.push({
          ...result,
          violations: [{
            tag: `P12:${replay}`,
            message: `${where} the ${replay} replay answered differently.\n    first run:  ${base.snapshots[i] ?? '(nothing)'}\n    the replay: ${result.snapshots[i] ?? '(nothing)'}`,
            step: result.trace.length
          }]
        });
        break;
      }
    }
  }
  return failures;
}

function report(failures: readonly Result[], total: number): string {
  const byTag = new Map<string, Result[]>();
  for (const failure of failures) {
    for (const violation of failure.violations) {
      const list = byTag.get(violation.tag) ?? [];
      list.push(failure);
      byTag.set(violation.tag, list);
    }
  }
  const lines = [`${failures.length} of ${total} seeded runs (from seed ${FIRST_SEED}) broke the contract.`, 'By property:'];
  const tags = [...byTag.keys()].sort();
  for (const tag of tags) {
    const list = byTag.get(tag) ?? [];
    lines.push(`  ${tag}: ${list.length} run(s), e.g. seeds ${list.slice(0, 6).map((f) => f.seed).join(', ')}`);
  }
  for (const tag of tags) {
    const list = byTag.get(tag) ?? [];
    const shortest = [...list].sort((a, b) => a.trace.length - b.trace.length)[0];
    const violation = shortest.violations.find((v) => v.tag === tag);
    lines.push('', `--- ${tag}: seed ${shortest.seed} (${shortest.header}) ---`, `  at step ${violation?.step}: ${violation?.message}`, '  steps:');
    shortest.trace.forEach((step, index) => lines.push(`    ${index + 1}. ${step}`));
  }
  return lines.join('\n');
}

describe('the Deadline against a model of its contract (issue #1339)', () => {
  it(`keeps the twelve properties on ${SEEDS} seeded runs`, async () => {
    const failures: Result[] = [];
    process.on('unhandledRejection', onUnhandled);
    try {
      for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
        const result = await runSeed(seed);
        if (result.violations.length > 0) failures.push(result);
        else failures.push(...await replays(result));
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    if (DUMP) writeFileSync(DUMP, JSON.stringify(failures, null, 1));
    if (failures.length > 0) expect.fail(report(failures, SEEDS));
  }, 120_000);
});
