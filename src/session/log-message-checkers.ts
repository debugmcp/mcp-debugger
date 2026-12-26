/**
 * The processes that check logpoint messages on a run's own runtime (issues
 * #1334, #1349).
 *
 * A policy describes its checker (`LogMessageCheckerSpec`: the arguments that
 * follow the run's adapter executable) and asks it questions through the
 * `LogMessageChecker` handle the core passes to `logpoints.validate`. This
 * service owns the processes: it knows nothing of the language, the questions
 * or the answers beyond "one JSON object per line".
 *
 * - One process per run (a root session's launch, restart or attach) and spec
 *   key, started on the first question and never before (a dry run, a run with
 *   no logpoint and an attach start none). Concurrent questions share it: the
 *   first one spawns, the rest queue, one question in flight at a time.
 * - Spoken to in ASCII-only JSON, one line each way: non-ASCII characters and
 *   lone surrogates travel as `\uXXXX` escapes, so no platform code page can
 *   touch them.
 * - Bounded from the question, not from the process: a check (one handle, one
 *   validation: a live `set_breakpoint`'s message, a child's two questions, a
 *   launch's or an adoption's whole batch) has one budget, starting at its
 *   first question and covering every question it asks, queue time included:
 *   `startMs` when the run's checker has not answered yet (its start is in
 *   it), else `requestMs`. A question whose budget ends while it waits its
 *   turn is answered "not checked" and never sent; one whose budget ends while
 *   the process works on it is answered "not checked", and the process's late
 *   answer settles that question only (answers come in order, one question in
 *   flight), so it never reaches another. So the check delays a live
 *   `set_breakpoint` by at most `requestMs` (2 s), or `startMs` (5 s) when it
 *   asks the run's first question, however many calls are waiting. The
 *   process itself is bounded too: an answer within `startMs` of sending the
 *   first question and `requestMs` of every later one, or it is killed; an
 *   answer line within `maxAnswerBytes` (counted on the raw bytes before any
 *   newline is looked for or any JSON parsed), a question within
 *   `maxRequestBytes`. Every bound goes through `bounded()`, the one place
 *   that owns a timer.
 * - Settled on whichever of the child's `error`, `exit` and `close`, a stream
 *   `error`, a bound or a stop comes first, once: a spawn that fails emits
 *   `error` and `close` and no `exit`. Every waiter gets an answer — `ok:
 *   false` with the cause when the process cannot give one.
 * - A process that never answered (it could not start, or took longer than
 *   `startMs`) leaves its run unchecked from then on. One that answered and
 *   then failed (a crash, a bound) is replaced once per run; after that, the
 *   run is unchecked.
 * - Torn down when the run ends (the root session and every descendant are
 *   terminal, or the root is removed: a child still being debugged keeps its
 *   tree's checker), when the next run of the session begins, when a failed
 *   process is replaced, when the session closes and at server exit: its stdin
 *   is closed — the checker exits when its input closes, which is also what
 *   happens when this server is killed outright — and it is killed if it has
 *   not exited within `stopGraceMs`. A session's close awaits every stop that
 *   belongs to it (a previous run's, a replaced process's, its current run's),
 *   so no checker of it outlives `close_debug_session`; server exit awaits
 *   them all.
 * - Every callback is tied to the process object it came from, and every
 *   question to the run generation it was asked in: an old process's late
 *   events reach only itself, and a handle from an ended run answers that the
 *   run ended.
 *
 * Not here yet: an idle reap of a run's checker, and a startup reaper for a
 * checker whose server died while it was wedged in a request (the checker
 * reads EOF and exits by itself once its request returns).
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { resolveCommand, type ILogger, type LogMessageChecker, type LogMessageCheckerReply, type LogMessageCheckerSpec } from '@debugmcp/shared';
import { describeEngineHost } from '../utils/engine-host.js';

/** Where a run's checkers run: the executable, environment and working directory of its adapter. */
export interface CheckerRuntime {
  command: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/** What a run says about where its logpoint messages are evaluated. */
export interface CheckerRunBinding {
  /** The runtime this server started for the run; absent when it started none (an attach). */
  runtime?: CheckerRuntime;
  /** Why no runtime can be asked, when `runtime` is absent. */
  noRuntimeCause?: string;
  /** The launch configuration the adapter receives (launch only), handed to the policy. */
  launchConfig?: Readonly<Record<string, unknown>>;
  /** The transformed launch or attach configuration of the run (issue #1358). */
  runConfig?: Readonly<Record<string, unknown>>;
  /** Resolved version of the run's debug engine binary when reported by its factory (issue #1358). */
  backendVersion?: string | null;
}

export interface LogMessageCheckerBounds {
  /** The first answer of a process, its start included. */
  startMs: number;
  /** Every later answer. */
  requestMs: number;
  /** One answer line, in bytes, before a newline is looked for. */
  maxAnswerBytes: number;
  /** One question line, in bytes. */
  maxRequestBytes: number;
  /** After stdin closes, how long a stopping process has before it is killed (and then to exit). */
  stopGraceMs: number;
  /** Replacements of a process that answered and then failed, per run and spec. */
  restartsPerRun: number;
}

export const DEFAULT_CHECKER_BOUNDS: Readonly<LogMessageCheckerBounds> = Object.freeze({
  startMs: 5000,
  requestMs: 2000,
  maxAnswerBytes: 64 * 1024,
  maxRequestBytes: 64 * 1024,
  stopGraceMs: 1000,
  restartsPerRun: 1
});

/** Starts a checker process (injectable for tests; the default is node's spawn with piped stdio, hidden). */
export type CheckerSpawn = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv }
) => ChildProcess;

const defaultSpawn: CheckerSpawn = (command, args, options) =>
  nodeSpawn(resolveCommand(command, { env: options.env }), [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

export interface LogMessageCheckersOptions {
  logger: ILogger;
  /** Subscribe to the state changes and removals of a root session and its descendants; returns the unsubscribe. */
  watch: (sessionId: string, listener: () => void) => () => void;
  /** Whether the root's run is over: the root and every descendant are terminal, or the root is gone. */
  runEnded: (sessionId: string) => boolean;
  spawn?: CheckerSpawn;
  bounds?: Partial<LogMessageCheckerBounds>;
}

/** A check's budget: when its time is up, from its first question. */
interface CheckBudget {
  at: number;
  ms: number;
  /** It began before the run's checker had answered: its start is in it. */
  cold: boolean;
}

/**
 * A handle with no checker behind it: every question is answered with
 * `cause`, so a policy says "not checked" and why — never nothing.
 */
export function unavailableChecker(cause: string): LogMessageChecker {
  return { ask: () => Promise.resolve({ ok: false, cause }) };
}

/**
 * The one place a checker's timer lives (each question, a stop's grace): the
 * work's outcome, or `onExpiry()`'s when `ms` pass first. The timer is cleared
 * on every path. A shared deadline primitive would replace this function only.
 */
export function bounded<T>(ms: number, work: Promise<T>, onExpiry: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onExpiry()), ms);
    timer.unref?.();
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

/** JSON with every non-ASCII code unit escaped: what reaches the pipe is ASCII on every platform. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const STDERR_TAIL_BYTES = 2048;

/** One checker process and its questions. Its listeners touch nothing but this object. */
class CheckerProcess {
  private child: ChildProcess | undefined;
  /** Why it can answer nothing more; set once. */
  private gone: string | undefined;
  /** It answered at least once: it started. */
  private answeredOnce = false;
  private pending: ((reply: LogMessageCheckerReply) => void) | undefined;
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private stderrTail = '';
  private turn: Promise<unknown> = Promise.resolve();
  private readonly exited: Promise<void>;
  private markExited!: () => void;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly label: string,
    private readonly bounds: LogMessageCheckerBounds,
    private readonly logger: ILogger
  ) {
    this.exited = new Promise<void>((resolve) => {
      this.markExited = resolve;
    });
  }

  /** Why it is no longer usable, if it is not. */
  get failure(): string | undefined {
    return this.gone;
  }

  get started(): boolean {
    return this.answeredOnce;
  }

  start(spawn: CheckerSpawn, runtime: CheckerRuntime, spec: LogMessageCheckerSpec): void {
    let child: ChildProcess;
    try {
      child = spawn(runtime.command, spec.args, { cwd: runtime.cwd, env: runtime.env });
    } catch (error) {
      this.fail(`the checker could not be started: ${error instanceof Error ? error.message : String(error)}`, false);
      this.markExited();
      return;
    }
    this.child = child;
    child.on('error', (error) => {
      this.fail(`the checker could not be started or stopped: ${error.message}`, false);
      // A spawn that failed has no process: nothing will exit.
      if (child.pid === undefined) {
        this.markExited();
      }
    });
    child.on('exit', (code, signal) => {
      this.fail(this.describeExit(code, signal), false);
      this.markExited();
    });
    child.on('close', (code, signal) => {
      this.fail(this.describeExit(code, signal), false);
      this.markExited();
    });
    // EPIPE on a write to a dead process, or a read error, must not escape.
    child.stdin?.on('error', (error) => this.fail(`the checker's input failed: ${error.message}`, true));
    child.stdout?.on('error', (error) => this.fail(`the checker's output failed: ${error.message}`, true));
    child.stderr?.on('error', () => {});
    child.stdout?.on('data', (chunk: Buffer) => this.onOutput(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
    });
    this.logger.info(`[LogMessageCheckers] Started checker ${this.label} (pid ${child.pid ?? 'none'})`);
  }

  /**
   * Ask one question within its check's budget, queue time included.
   * Questions run one at a time, in order; one whose budget is up when its
   * turn comes is never sent — decided on the clock when the turn comes, not
   * on whether the budget's timer has run yet (an answer read in the poll
   * phase lets the next question's turn come before the timers phase) — and
   * one that is answered after its budget is up settles only itself (the turn
   * moves on when the process answers or fails). Never rejects.
   */
  ask(line: string, budget: CheckBudget): Promise<LogMessageCheckerReply> {
    const late = (): LogMessageCheckerReply => ({
      ok: false,
      cause: budget.cold
        ? `the checker did not start and answer within ${budget.ms} ms of the check`
        : `the checker did not answer within ${budget.ms} ms of the check`
    });
    let expired = false;
    const reply = this.turn.then(() => (expired || Date.now() >= budget.at ? late() : this.send(line)));
    this.turn = reply;
    const left = budget.at - Date.now();
    const expire = (): LogMessageCheckerReply => {
      expired = true;
      return late();
    };
    return left > 0 ? bounded(left, reply, expire) : Promise.resolve(expire());
  }

  private send(line: string): Promise<LogMessageCheckerReply> {
    if (this.gone !== undefined || !this.child?.stdin) {
      return Promise.resolve({ ok: false, cause: this.gone ?? 'the checker has no input' });
    }
    const first = !this.answeredOnce;
    const ms = first ? this.bounds.startMs : this.bounds.requestMs;
    const answer = new Promise<LogMessageCheckerReply>((resolve) => {
      this.pending = resolve;
    });
    try {
      this.child.stdin.write(`${line}\n`);
    } catch (error) {
      this.fail(`the checker's input failed: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    return bounded(ms, answer, () => {
      const cause = first
        ? `the checker did not start and answer within ${ms} ms`
        : `the checker did not answer within ${ms} ms`;
      this.fail(cause, true);
      return { ok: false, cause };
    });
  }

  private onOutput(chunk: Buffer): void {
    if (this.gone !== undefined) {
      return;
    }
    // The bound is on raw bytes, before any newline is looked for.
    let start = 0;
    let newline = chunk.indexOf(0x0a);
    while (newline !== -1) {
      if (this.bufferedBytes + (newline - start) > this.bounds.maxAnswerBytes) {
        this.fail(`the checker's answer was longer than ${this.bounds.maxAnswerBytes} bytes`, true);
        return;
      }
      this.chunks.push(chunk.subarray(start, newline));
      const line = Buffer.concat(this.chunks).toString('utf8').replace(/\r$/, '');
      this.chunks = [];
      this.bufferedBytes = 0;
      this.onLine(line);
      if (this.gone !== undefined) {
        return;
      }
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    const rest = chunk.length - start;
    if (this.bufferedBytes + rest > this.bounds.maxAnswerBytes) {
      this.fail(`the checker's answer was longer than ${this.bounds.maxAnswerBytes} bytes`, true);
      return;
    }
    if (rest > 0) {
      this.chunks.push(chunk.subarray(start));
      this.bufferedBytes += rest;
    }
  }

  private onLine(line: string): void {
    const resolve = this.pending;
    if (!resolve) {
      this.fail('the checker wrote output nobody asked for', true);
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.fail("the checker's answer was not JSON", true);
      return;
    }
    this.pending = undefined;
    this.answeredOnce = true;
    resolve({ ok: true, value });
  }

  private describeExit(code: number | null, signal: NodeJS.Signals | null): string {
    const how = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
    const tail = this.stderrTail.trim().split(/\r?\n/).pop()?.slice(0, 300);
    return `the checker exited (${how})${tail ? `: ${tail}` : ''}`;
  }

  /** It can answer nothing more: settle the question in flight and, when asked, kill it. Idempotent. */
  private fail(cause: string, kill: boolean): void {
    if (this.gone === undefined) {
      this.gone = cause;
      this.logger.warn(`[LogMessageCheckers] Checker ${this.label}: ${cause}`);
    }
    const resolve = this.pending;
    this.pending = undefined;
    resolve?.({ ok: false, cause: this.gone });
    if (kill) {
      this.kill();
    }
  }

  private kill(): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // The 'error' listener reports a failed kill.
    }
  }

  /**
   * Close its input, give it `stopGraceMs` to exit, then kill it and give it
   * as long again. Idempotent; resolves when it exited or the waits ran out.
   */
  stop(cause: string): Promise<void> {
    if (this.stopping) {
      return this.stopping;
    }
    this.fail(cause, false);
    const child = this.child;
    this.stopping = (async () => {
      if (!child) {
        return;
      }
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      const grace = this.bounds.stopGraceMs;
      const exitedInTime = await bounded(grace, this.exited.then(() => true), () => false);
      if (exitedInTime) {
        return;
      }
      this.kill();
      const killed = await bounded(grace, this.exited.then(() => true), () => false);
      if (!killed) {
        this.logger.error(`[LogMessageCheckers] Checker ${this.label} (pid ${child.pid ?? 'none'}) did not exit after it was killed`);
      }
    })();
    return this.stopping;
  }
}

interface RunState {
  generation: number;
  binding: CheckerRunBinding;
  processes: Map<string, CheckerProcess>;
  /** Per spec key: why the run is unchecked from now on. */
  failedForRun: Map<string, string>;
  restarts: Map<string, number>;
  ended: boolean;
}

export class LogMessageCheckers {
  private readonly runs = new Map<string, RunState>();
  private readonly watches = new Map<string, () => void>();
  /** Per root session: every stop under way of a checker that belonged to it, whichever run. */
  private readonly stops = new Map<string, Set<Promise<void>>>();
  /** Per root session: why its last run ended, while no run follows it. */
  private readonly endings = new Map<string, string>();
  private readonly bounds: LogMessageCheckerBounds;
  private readonly spawn: CheckerSpawn;
  private generations = 0;

  constructor(private readonly options: LogMessageCheckersOptions) {
    this.bounds = { ...DEFAULT_CHECKER_BOUNDS, ...(options.bounds ?? {}) };
    this.spawn = options.spawn ?? defaultSpawn;
  }

  /**
   * A new run of a root session begins (a launch, a restart, an attach): the
   * previous run's checkers are stopped, and questions asked from now on are
   * this run's. Returns the run's generation — or undefined, with no run,
   * when the session is already gone or its state terminal: a close that
   * landed while the launch was being prepared has already closed its
   * checkers, and a run begun after it would have nothing left to end it.
   */
  beginRun(rootSessionId: string, binding: CheckerRunBinding): number | undefined {
    this.endRun(rootSessionId, 'a new run of this session began');
    if (this.options.runEnded(rootSessionId)) {
      this.runs.delete(rootSessionId);
      return undefined;
    }
    this.endings.delete(rootSessionId);
    const generation = ++this.generations;
    this.runs.set(rootSessionId, {
      generation,
      binding,
      processes: new Map(),
      failedForRun: new Map(),
      restarts: new Map(),
      ended: false
    });
    if (!this.watches.has(rootSessionId)) {
      const unsubscribe = this.options.watch(rootSessionId, () => {
        if (this.options.runEnded(rootSessionId)) {
          this.endRun(rootSessionId, 'the program and every child process it started have ended');
        }
      });
      this.watches.set(rootSessionId, unsubscribe);
    }
    return generation;
  }

  /**
   * The handle `logpoints.validate` asks through, for the session's current
   * run; undefined with no run. One handle is one check: its budget starts at
   * its first question and covers every question asked through it.
   */
  checkerFor(
    rootSessionId: string,
    child?: { targetId: string; configuration: Readonly<Record<string, unknown>> }
  ): LogMessageChecker | undefined {
    const run = this.runs.get(rootSessionId);
    if (!run || run.ended) {
      return undefined;
    }
    const generation = run.generation;
    let budget: CheckBudget | undefined;
    return {
      ...(run.binding.launchConfig ? { launchConfig: run.binding.launchConfig } : {}),
      ...(run.binding.runConfig ? { runConfig: run.binding.runConfig } : {}),
      ...(run.binding.backendVersion !== undefined ? { backendVersion: run.binding.backendVersion } : {}),
      engineHost: describeEngineHost(),
      ...(child ? { child } : {}),
      ask: (spec, request) => {
        budget ??= this.budgetFor(run, spec);
        return this.ask(rootSessionId, generation, spec, request, budget);
      }
    };
  }

  /**
   * Every stop under way of a checker of the root's tree, whichever run, when
   * they are all done: what closing a descendant awaits, since that close can
   * end the tree's run (the last live child of a root that has ended).
   */
  async settled(rootSessionId: string): Promise<void> {
    await Promise.all([...(this.stops.get(rootSessionId) ?? [])]);
  }

  /** Why the root's last run ended, while no run follows it (for the "not checked" a live session then gets). */
  endedBecause(rootSessionId: string): string | undefined {
    return this.endings.get(rootSessionId);
  }

  /** The current run's generation for a root session, while it lasts. */
  currentGeneration(rootSessionId: string): number | undefined {
    const run = this.runs.get(rootSessionId);
    return run && !run.ended ? run.generation : undefined;
  }

  /** A check's budget from now: the start's when the run's process for the spec has not answered yet. */
  private budgetFor(run: RunState, spec: LogMessageCheckerSpec): CheckBudget {
    const process = run.processes.get(spec.key);
    const cold = !(process !== undefined && process.failure === undefined && process.started);
    const ms = cold ? this.bounds.startMs : this.bounds.requestMs;
    return { at: Date.now() + ms, ms, cold };
  }

  private async ask(
    rootSessionId: string,
    generation: number,
    spec: LogMessageCheckerSpec,
    request: unknown,
    budget: CheckBudget
  ): Promise<LogMessageCheckerReply> {
    const run = this.runs.get(rootSessionId);
    if (!run || run.generation !== generation || run.ended) {
      return { ok: false, cause: 'the run this check belonged to has ended' };
    }
    const runtime = run.binding.runtime;
    if (!runtime) {
      return { ok: false, cause: run.binding.noRuntimeCause ?? 'this server started no runtime for the program' };
    }
    let line: string;
    try {
      line = asciiJson(request);
    } catch (error) {
      return { ok: false, cause: `the question could not be written: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (Buffer.byteLength(line, 'utf8') > this.bounds.maxRequestBytes) {
      return { ok: false, cause: `the question is longer than ${this.bounds.maxRequestBytes} bytes` };
    }
    const process = this.processFor(run, rootSessionId, runtime, spec);
    if (typeof process === 'string') {
      return { ok: false, cause: process };
    }
    return process.ask(line, budget);
  }

  /** The run's process for a spec: the live one, a first one, or one replacement; else why there is none. */
  private processFor(
    run: RunState,
    rootSessionId: string,
    runtime: CheckerRuntime,
    spec: LogMessageCheckerSpec
  ): CheckerProcess | string {
    const failed = run.failedForRun.get(spec.key);
    if (failed !== undefined) {
      return failed;
    }
    const current = run.processes.get(spec.key);
    if (current && current.failure === undefined) {
      return current;
    }
    if (current) {
      // It failed. One that never answered could not start: not again this run.
      const restarts = run.restarts.get(spec.key) ?? 0;
      if (!current.started || restarts >= this.bounds.restartsPerRun) {
        const cause = current.started
          ? `the checker failed again in this run (${current.failure})`
          : current.failure ?? 'the checker could not be started';
        run.failedForRun.set(spec.key, cause);
        return cause;
      }
      run.restarts.set(spec.key, restarts + 1);
      this.track(rootSessionId, current.stop('replaced'));
    }
    const label = `${spec.key} for session ${rootSessionId} (run ${run.generation})`;
    const process = new CheckerProcess(label, this.bounds, this.options.logger);
    run.processes.set(spec.key, process);
    process.start(this.spawn, runtime, spec);
    return process;
  }

  /** The session's run is over (`why`, for a live session's "not checked" until the next run): stop its checkers. Idempotent. */
  endRun(rootSessionId: string, why: string): Promise<void> {
    const run = this.runs.get(rootSessionId);
    if (!run) {
      return Promise.resolve();
    }
    if (!run.ended) {
      this.endings.set(rootSessionId, why);
    }
    run.ended = true;
    const stopping = Promise.all([...run.processes.values()].map((p) => p.stop('the run ended'))).then(() => undefined);
    return this.track(rootSessionId, stopping);
  }

  /** The session closes: every checker it had is stopped and awaited, whichever run it was of, and it is forgotten. */
  async closeSession(rootSessionId: string): Promise<void> {
    this.endRun(rootSessionId, 'the session closed');
    this.runs.delete(rootSessionId);
    this.endings.delete(rootSessionId);
    this.watches.get(rootSessionId)?.();
    this.watches.delete(rootSessionId);
    await Promise.all([...(this.stops.get(rootSessionId) ?? [])]);
  }

  /** Server exit: every checker stopped, every stop already under way awaited. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.runs.keys()].map((id) => this.closeSession(id)));
    await Promise.all([...this.stops.values()].flatMap((stops) => [...stops]));
  }

  private track(rootSessionId: string, stop: Promise<void>): Promise<void> {
    let stops = this.stops.get(rootSessionId);
    if (!stops) {
      stops = new Set();
      this.stops.set(rootSessionId, stops);
    }
    const own = stops;
    own.add(stop);
    const forget = (): void => {
      own.delete(stop);
      if (own.size === 0 && this.stops.get(rootSessionId) === own) {
        this.stops.delete(rootSessionId);
      }
    };
    stop.then(forget, forget);
    return stop;
  }
}
