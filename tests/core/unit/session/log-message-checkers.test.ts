/**
 * The logpoint checker service's lifecycle (issues #1334, #1349), with fake
 * checkers: node processes that answer, sleep, spew, print garbage, exit or
 * ignore their closed input. Every process a test starts is gone when it ends.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { LogMessageCheckerSpec } from '@debugmcp/shared';
import {
  asciiJson,
  bounded,
  DEFAULT_CHECKER_BOUNDS,
  LogMessageCheckers,
  unavailableChecker,
  type CheckerRuntime,
  type CheckerSpawn,
  type LogMessageCheckerBounds
} from '../../../../src/session/log-message-checkers.js';
import { createMockLogger } from '../../../test-utils/helpers/test-utils.js';

/** A fake checker: node with a script; each answers one JSON line per question unless it misbehaves. */
const SCRIPTS = {
  echo: `require('readline').createInterface({ input: process.stdin }).on('line', (l) => process.stdout.write(JSON.stringify({ echo: JSON.parse(l) }) + '\\n'));`,
  neverAnswers: `process.stdin.on('data', () => {}); setInterval(() => {}, 1000);`,
  slowSecond: `let n = 0; require('readline').createInterface({ input: process.stdin }).on('line', (l) => { if (n++ === 0) process.stdout.write(JSON.stringify({ ok: 1 }) + '\\n'); }); setInterval(() => {}, 1000);`,
  spew: `require('readline').createInterface({ input: process.stdin }).on('line', () => process.stdout.write('x'.repeat(70000))); setInterval(() => {}, 1000);`,
  spewLine: `require('readline').createInterface({ input: process.stdin }).on('line', () => process.stdout.write('x'.repeat(70000) + '\\n')); setInterval(() => {}, 1000);`,
  garbage: `require('readline').createInterface({ input: process.stdin }).on('line', () => process.stdout.write('not json\\n')); setInterval(() => {}, 1000);`,
  exitOnSecond: `let n = 0; require('readline').createInterface({ input: process.stdin }).on('line', () => { if (n++ === 0) process.stdout.write('{"ok":1}\\n'); else process.exit(3); });`,
  ignoresEof: `require('readline').createInterface({ input: process.stdin }).on('line', () => process.stdout.write('{"ok":1}\\n')); process.stdin.on('end', () => {}); setInterval(() => {}, 1000);`,
  unsolicited: `require('readline').createInterface({ input: process.stdin }).on('line', () => process.stdout.write('{"ok":1}\\n{"extra":1}\\n')); setInterval(() => {}, 1000);`,
  /** An interpreter that cannot run the checker: a traceback on stderr, exit 1, before any answer. */
  brokenStart: `process.stderr.write('Traceback (most recent call last):\\n  File "<string>", line 1, in <module>\\nSyntaxError: invalid syntax\\n'); process.exit(1);`,
  /** Where it runs: its working directory, one variable of its environment, its pid. */
  whereAmI: `require('readline').createInterface({ input: process.stdin }).on('line', () => process.stdout.write(JSON.stringify({ cwd: process.cwd(), probe: process.env.CHECKER_PROBE ?? null, pid: process.pid }) + '\\n'));`,
} as const;

type ScriptName = keyof typeof SCRIPTS;
const spec = (name: ScriptName): LogMessageCheckerSpec => ({ key: name, args: ['-e', SCRIPTS[name]] });
const NODE: CheckerRuntime = { command: process.execPath };

const FAST: Partial<LogMessageCheckerBounds> = { startMs: 4000, requestMs: 400, stopGraceMs: 400, maxAnswerBytes: 64 * 1024 };

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectExited(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }
  expect(alive(child.pid)).toBe(false);
}

async function afterDeadline<T>(reply: Promise<T>, ms: number): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  return reply;
}

interface Harness {
  checkers: LogMessageCheckers;
  spawned: ChildProcess[];
  /** Simulate the watched session's state change: ended or not. */
  notify: (sessionId: string, ended: boolean) => void;
  /** Whether the service subscribed to the session. */
  watching: (sessionId: string) => boolean;
  /** Mark the session ended (or not) without telling the service: what beginRun then reads. */
  markEnded: (sessionId: string, ended: boolean) => void;
}

const harnesses: Harness[] = [];

// Real child I/O runs independently of the parent's checker deadlines.
function useCheckerClock(): void {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
}

function makeHarness(bounds: Partial<LogMessageCheckerBounds> = FAST): Harness {
  useCheckerClock();
  const spawned: ChildProcess[] = [];
  const listeners = new Map<string, () => void>();
  const ended = new Map<string, boolean>();
  const spawnFn: CheckerSpawn = (command, args, options) => {
    const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    spawned.push(child);
    return child;
  };
  const checkers = new LogMessageCheckers({
    logger: createMockLogger(),
    watch: (id, listener) => {
      listeners.set(id, listener);
      return () => listeners.delete(id);
    },
    runEnded: (id) => ended.get(id) === true,
    spawn: spawnFn,
    bounds
  });
  const harness: Harness = {
    checkers,
    spawned,
    notify: (id, isEnded) => {
      ended.set(id, isEnded);
      listeners.get(id)?.();
    },
    watching: (id) => listeners.has(id),
    markEnded: (id, isEnded) => {
      ended.set(id, isEnded);
    }
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const harness of harnesses.splice(0)) {
    await harness.checkers.closeAll();
    for (const child of harness.spawned) {
      if (alive(child.pid)) child.kill('SIGKILL');
    }
  }
});

/**
 * A checker with no process behind it, for tests on the clock (fake timers):
 * it answers each question with how many it has received and the question,
 * `delayMs` after it arrives, the first `answers` of them only; it exits when
 * its input closes.
 */
function fakeChild(options: { delayMs?: number; answers?: number }): ChildProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: 424242, exitCode: null, signalCode: null, stdin, stdout, stderr: new PassThrough(),
    kill: () => {
      child.emit('exit', null, 'SIGKILL');
      return true;
    }
  });
  let seen = 0;
  stdin.on('data', (chunk: Buffer) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const n = ++seen;
      if (options.answers !== undefined && n > options.answers) continue;
      const answer = JSON.stringify({ seen: n, q: JSON.parse(line) }) + '\n';
      if (options.delayMs) setTimeout(() => stdout.write(answer), options.delayMs);
      else stdout.write(answer);
    }
  });
  stdin.on('finish', () => child.emit('exit', 0, null));
  return child as unknown as ChildProcess;
}

function fakeCheckers(child: { delayMs?: number; answers?: number }, bounds?: Partial<LogMessageCheckerBounds>): LogMessageCheckers {
  return new LogMessageCheckers({
    logger: createMockLogger(), watch: () => () => undefined, runEnded: () => false,
    spawn: () => fakeChild(child), ...(bounds ? { bounds: { ...FAST, ...bounds } } : {})
  });
}

describe('LogMessageCheckers', () => {
  it.runIf(process.platform === 'win32')('does not start a checker found only in the adapter working directory', async () => {
    useCheckerClock();
    const checkers = new LogMessageCheckers({
      logger: createMockLogger(), watch: () => () => undefined, runEnded: () => false, bounds: FAST
    });
    try {
      // Use the real Node executable as the unwanted cwd candidate.
      checkers.beginRun('s1', { runtime: {
        command: path.basename(process.execPath), cwd: path.dirname(process.execPath), env: { PATH: '.' }
      } });
      expect(await checkers.checkerFor('s1')!.ask(spec('echo'), {})).toMatchObject({
        ok: false, cause: expect.stringContaining('ENOENT')
      });
    } finally {
      await checkers.closeAll();
    }
  });

  it('starts nothing until a policy asks, and a run with no question starts no process', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    expect(checkers.checkerFor('s1')).toBeDefined();
    await checkers.closeSession('s1');
    expect(spawned).toHaveLength(0);
  });

  it('shares one process among concurrent questions and answers each in order (single flight)', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    const answers = await Promise.all([1, 2, 3].map((n) => checker.ask(spec('echo'), { n })));
    expect(answers).toEqual([1, 2, 3].map((n) => ({ ok: true, value: { echo: { n } } })));
    expect(spawned).toHaveLength(1);
  });

  it('speaks ASCII on the pipe: non-ASCII text and lone surrogates make the round trip as escapes', async () => {
    expect(asciiJson({ m: 'entrée \u{1F600} \ud800' })).toBe('{"m":"entr\\u00e9e \\ud83d\\ude00 \\ud800"}');
    const { checkers } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const reply = await checkers.checkerFor('s1')!.ask(spec('echo'), { m: 'entrée \u{1F600} \ud800' });
    expect(reply).toEqual({ ok: true, value: { echo: { m: 'entrée \u{1F600} \ud800' } } });
  });

  it('settles a spawn that fails (error and close, no exit) with the cause, and does not retry it in the run', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: { command: path.join(os.tmpdir(), 'no-such-interpreter-1334', 'python') } });
    const checker = checkers.checkerFor('s1')!;
    const first = await checker.ask(spec('echo'), {});
    expect(first.ok).toBe(false);
    expect(first.ok === false && first.cause).toMatch(/could not be started|exited/);
    const second = await checker.ask(spec('echo'), {});
    expect(second).toEqual(first);
    expect(spawned).toHaveLength(1);
  });

  it('settles on an error alone, when the child never emits exit or close', async () => {
    useCheckerClock();
    const fake = Object.assign(new EventEmitter(), {
      pid: undefined, exitCode: null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => false
    }) as unknown as ChildProcess;
    const checkers = new LogMessageCheckers({
      logger: createMockLogger(), watch: () => () => undefined, runEnded: () => false, bounds: FAST,
      spawn: () => {
        setImmediate(() => fake.emit('error', new Error('spawn python ENOENT')));
        return fake;
      }
    });
    checkers.beginRun('s1', { runtime: NODE });
    const started = Date.now();
    expect(await checkers.checkerFor('s1')!.ask(spec('echo'), {})).toEqual({
      ok: false, cause: 'the checker could not be started or stopped: spawn python ENOENT'
    });
    expect(Date.now() - started).toBe(0);
    await checkers.closeAll();
  });

  it('bounds the first answer, start included: a checker that never answers is killed and the run stays unchecked', async () => {
    const { checkers, spawned } = makeHarness({ ...FAST, startMs: 600 });
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    const reply = await afterDeadline(checker.ask(spec('neverAnswers'), {}), 600);
    expect(reply).toEqual({ ok: false, cause: 'the checker did not start and answer within 600 ms of the check' });
    await expectExited(spawned[0]);
    const again = await checker.ask(spec('neverAnswers'), {});
    expect(again.ok).toBe(false);
    expect(spawned).toHaveLength(1);
  });

  it('bounds every later answer: the checker is killed, replaced once in the run, then the run is unchecked', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    expect(await checker.ask(spec('slowSecond'), {})).toEqual({ ok: true, value: { ok: 1 } });
    expect(await afterDeadline(checker.ask(spec('slowSecond'), {}), FAST.requestMs!))
      .toEqual({ ok: false, cause: 'the checker did not answer within 400 ms' });
    await expectExited(spawned[0]);
    // One replacement: it answers its first question, then times out again.
    expect(await checker.ask(spec('slowSecond'), {})).toEqual({ ok: true, value: { ok: 1 } });
    expect(spawned).toHaveLength(2);
    expect((await afterDeadline(checker.ask(spec('slowSecond'), {}), FAST.requestMs!)).ok).toBe(false);
    const after = await checker.ask(spec('slowSecond'), {});
    expect(after).toEqual({ ok: false, cause: 'the checker failed again in this run (the checker did not answer within 400 ms)' });
    expect(spawned).toHaveLength(2);
  });

  it('bounds an answer by its raw bytes before any newline is looked for', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const reply = await checkers.checkerFor('s1')!.ask(spec('spew'), {});
    expect(reply).toEqual({ ok: false, cause: "the checker's answer was longer than 65536 bytes" });
    await expectExited(spawned[0]);
  });

  it('bounds an answer line that does end in a newline the same way', async () => {
    const { checkers } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const reply = await checkers.checkerFor('s1')!.ask(spec('spewLine'), {});
    expect(reply).toEqual({ ok: false, cause: "the checker's answer was longer than 65536 bytes" });
  });

  it('kills a checker whose answer is not JSON, or that writes unasked', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    expect(await checkers.checkerFor('s1')!.ask(spec('garbage'), {})).toEqual({ ok: false, cause: "the checker's answer was not JSON" });
    await expectExited(spawned[0]);
    // A second line nobody asked for: the answer it follows stands, and the checker is killed.
    checkers.beginRun('s2', { runtime: NODE });
    expect(await checkers.checkerFor('s2')!.ask(spec('unsolicited'), {})).toEqual({ ok: true, value: { ok: 1 } });
    await expectExited(spawned[1]);
  });

  it('settles a question in flight when the checker exits by itself', async () => {
    const { checkers } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    expect((await checker.ask(spec('exitOnSecond'), {})).ok).toBe(true);
    const reply = await checker.ask(spec('exitOnSecond'), {});
    expect(reply.ok === false && reply.cause).toMatch(/exited \(code 3\)/);
  });

  it('settles a question in flight when the session closes, and the process is gone when the close returns', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    expect((await checker.ask(spec('slowSecond'), {})).ok).toBe(true);
    const pending = checker.ask(spec('slowSecond'), {});
    await afterDeadline(checkers.closeSession('s1'), FAST.stopGraceMs!);
    expect(await pending).toEqual({ ok: false, cause: 'the run ended' });
    expect(alive(spawned[0].pid)).toBe(false);
  });

  it('settles a question asked during the start when the session closes before the first answer', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const pending = checkers.checkerFor('s1')!.ask(spec('neverAnswers'), {});
    await afterDeadline(checkers.closeSession('s1'), FAST.stopGraceMs!);
    expect(await pending).toEqual({ ok: false, cause: 'the run ended' });
    expect(alive(spawned[0].pid)).toBe(false);
  });

  it('keys every question to its run: an old handle answers that its run ended, and the old process reaches only itself', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const old = checkers.checkerFor('s1')!;
    expect((await old.ask(spec('exitOnSecond'), {})).ok).toBe(true);
    checkers.beginRun('s1', { runtime: NODE });
    const fresh = checkers.checkerFor('s1')!;
    expect(await old.ask(spec('exitOnSecond'), {})).toEqual({ ok: false, cause: 'the run this check belonged to has ended' });
    expect(await fresh.ask(spec('echo'), { n: 1 })).toEqual({ ok: true, value: { echo: { n: 1 } } });
    // The first run's process is stopped (its input closed) while the second's answers on.
    await expectExited(spawned[0]);
    expect(await fresh.ask(spec('echo'), { n: 2 })).toEqual({ ok: true, value: { echo: { n: 2 } } });
    expect(spawned).toHaveLength(2);
  });

  it('ends a run when its session ends: the checker reads its closed input and exits by itself', async () => {
    const { checkers, spawned, notify } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    expect((await checker.ask(spec('echo'), {})).ok).toBe(true);
    notify('s1', false);
    expect(alive(spawned[0].pid)).toBe(true);
    const exited = new Promise<number | null>((resolve) => spawned[0].once('exit', (code) => resolve(code)));
    notify('s1', true);
    expect(await exited).toBe(0);
    expect(checkers.checkerFor('s1')).toBeUndefined();
    expect(await checker.ask(spec('echo'), {})).toEqual({ ok: false, cause: 'the run this check belonged to has ended' });
  });

  it('kills a checker that ignores its closed input once the grace is over', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    expect((await checkers.checkerFor('s1')!.ask(spec('ignoresEof'), {})).ok).toBe(true);
    const closing = checkers.closeSession('s1');
    await vi.advanceTimersByTimeAsync(FAST.stopGraceMs! - 1);
    expect(spawned[0].killed).toBe(false);
    await afterDeadline(closing, 1);
    expect(spawned[0].killed).toBe(true);
    expect(alive(spawned[0].pid)).toBe(false);
  });

  it('closes every run and waits for every stop at server exit', async () => {
    const { checkers, spawned } = makeHarness();
    for (const id of ['a', 'b', 'c']) {
      checkers.beginRun(id, { runtime: NODE });
      expect((await checkers.checkerFor(id)!.ask(spec('ignoresEof'), {})).ok).toBe(true);
    }
    await afterDeadline(checkers.closeAll(), FAST.stopGraceMs!);
    expect(spawned.map((child) => alive(child.pid))).toEqual([false, false, false]);
  });

  it('begins no run for a session already gone or ended: nothing to ask, nothing watched, nothing started', async () => {
    const { checkers, spawned, notify, watching } = makeHarness();
    notify('gone', true);
    expect(checkers.beginRun('gone', { runtime: NODE })).toBeUndefined();
    expect(checkers.checkerFor('gone')).toBeUndefined();
    expect(checkers.currentGeneration('gone')).toBeUndefined();
    expect(watching('gone')).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  it('answers a run with no runtime of its own (an attach) without starting anything', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { noRuntimeCause: 'the program runs in a process this server did not start' });
    expect(await checkers.checkerFor('s1')!.ask(spec('echo'), {})).toEqual({
      ok: false,
      cause: 'the program runs in a process this server did not start'
    });
    expect(spawned).toHaveLength(0);
  });

  it('refuses a question larger than its bound before writing it', async () => {
    const { checkers, spawned } = makeHarness({ ...FAST, maxRequestBytes: 100 });
    checkers.beginRun('s1', { runtime: NODE });
    expect(await checkers.checkerFor('s1')!.ask(spec('echo'), { m: 'x'.repeat(200) })).toEqual({
      ok: false,
      cause: 'the question is longer than 100 bytes'
    });
    expect(spawned).toHaveLength(0);
  });

  it('answers a question it cannot write with why, and starts nothing: a policy gets a reply, never a rejection', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(await checkers.checkerFor('s1')!.ask(spec('echo'), { n: 1n })).toEqual({
      ok: false,
      cause: 'the question could not be written: Do not know how to serialize a BigInt'
    });
    const second = await checkers.checkerFor('s1')!.ask(spec('echo'), circular);
    expect(second.ok === false && second.cause).toMatch(/^the question could not be written: Converting circular structure to JSON/);
    expect(spawned).toHaveLength(0);
    // Nothing of the run is spoiled: the next question is asked and answered.
    expect(await checkers.checkerFor('s1')!.ask(spec('echo'), { n: 2 })).toEqual({ ok: true, value: { echo: { n: 2 } } });
  });

  it('starts the checker with its own spawn in the runtime\'s working directory and environment, over pipes, and leaves nothing running', async () => {
    useCheckerClock();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checker-cwd-'));
    const checkers = new LogMessageCheckers({ logger: createMockLogger(), watch: () => () => undefined, runEnded: () => false, bounds: FAST });
    try {
      checkers.beginRun('s1', { runtime: { command: process.execPath, cwd: dir, env: { ...process.env, CHECKER_PROBE: 'the adapter environment' } } });
      const reply = await checkers.checkerFor('s1')!.ask(spec('whereAmI'), {});
      expect(reply.ok).toBe(true);
      const where = (reply as { value: { cwd: string; probe: string | null; pid: number } }).value;
      // The long, real form of both (a Windows temp directory can be a short 8.3 path).
      const real = (p: string) => (process.platform === 'win32' ? fs.realpathSync.native(p).toLowerCase() : fs.realpathSync.native(p));
      expect(real(where.cwd)).toBe(real(dir));
      expect(where.probe).toBe('the adapter environment');
      await checkers.closeSession('s1');
      expect(alive(where.pid)).toBe(false);
    } finally {
      await checkers.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers a spawn that throws with why, does not try again in the run, and closes at once: there is no process to stop', async () => {
    useCheckerClock();
    const logger = createMockLogger();
    const attempts: string[] = [];
    const checkers = new LogMessageCheckers({
      logger, watch: () => () => undefined, runEnded: () => false, bounds: FAST,
      // Node's own spawn, which throws before any process exists for a command it refuses: a NUL
      // byte here, on every platform (on Windows a .bat or .cmd without a shell is another, EINVAL).
      spawn: (command, args, options) => {
        attempts.push(command);
        return spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      }
    });
    checkers.beginRun('s1', { runtime: { command: `${process.execPath}\0` } });
    const first = await checkers.checkerFor('s1')!.ask(spec('echo'), {});
    expect(first.ok === false && first.cause).toMatch(/^the checker could not be started: The argument 'file' must be a string without null bytes/);
    expect(await checkers.checkerFor('s1')!.ask(spec('echo'), {})).toEqual(first);
    expect(attempts).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Checker echo for session s1 \(run \d+\): the checker could not be started: /));
    const closing = Date.now();
    await checkers.closeSession('s1');
    expect(Date.now() - closing).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("names the last line the checker wrote to stderr when it exits before answering: what the interpreter said", async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const reply = await checkers.checkerFor('s1')!.ask(spec('brokenStart'), {});
    expect(reply).toEqual({ ok: false, cause: 'the checker exited (code 1): SyntaxError: invalid syntax' });
    // It never answered: the run's later checks give the same reason, and nothing is started again.
    expect(await checkers.checkerFor('s1')!.ask(spec('brokenStart'), {})).toEqual(reply);
    expect(spawned).toHaveLength(1);
  });

  it('leaves a run unchecked once its checker cannot be had: every later check is answered at once with the recorded cause and starts nothing; the next run starts afresh', async () => {
    const bounds = { ...FAST, startMs: 300, requestMs: 200 };
    const { checkers, spawned } = makeHarness(bounds);
    // One spec key, as a policy has: what its process does changes between runs, not the key.
    const as = (name: ScriptName): LogMessageCheckerSpec => ({ key: 'python', args: ['-e', SCRIPTS[name]] });
    const askNew = (name: ScriptName, n: number) => checkers.checkerFor('s1')!.ask(as(name), { n });
    // At once: it waits for no start and no answer (a check that did would take a bound at least).
    const answeredAtOnce = async (name: ScriptName, n: number) => {
      const asked = Date.now();
      const reply = await askNew(name, n);
      expect(Date.now() - asked, `check ${n}`).toBe(0);
      return reply;
    };

    // A process that never answers: the run is unchecked from its first failure on.
    checkers.beginRun('s1', { runtime: NODE });
    expect(await afterDeadline(askNew('neverAnswers', 1), bounds.startMs)).toEqual({ ok: false, cause: 'the checker did not start and answer within 300 ms of the check' });
    await expectExited(spawned[0]);
    const neverStarted = { ok: false, cause: 'the checker did not start and answer within 300 ms' };
    for (const n of [2, 3, 4]) {
      expect(await answeredAtOnce('neverAnswers', n)).toEqual(neverStarted);
    }
    expect(spawned).toHaveLength(1);

    // The next run asks again, and its process answers.
    checkers.beginRun('s1', { runtime: NODE });
    expect(await askNew('echo', 5)).toEqual({ ok: true, value: { echo: { n: 5 } } });
    expect(spawned).toHaveLength(2);

    // A process that answered, then failed, and whose one replacement failed too.
    checkers.beginRun('s1', { runtime: NODE });
    expect(await askNew('slowSecond', 6)).toEqual({ ok: true, value: { ok: 1 } });
    expect((await afterDeadline(askNew('slowSecond', 7), bounds.requestMs)).ok).toBe(false);
    await expectExited(spawned[2]);
    expect(await askNew('slowSecond', 8)).toEqual({ ok: true, value: { ok: 1 } });
    expect((await afterDeadline(askNew('slowSecond', 9), bounds.requestMs)).ok).toBe(false);
    await expectExited(spawned[3]);
    const failedAgain = { ok: false, cause: 'the checker failed again in this run (the checker did not answer within 200 ms)' };
    for (const n of [10, 11, 12]) {
      expect(await answeredAtOnce('slowSecond', n)).toEqual(failedAgain);
    }
    expect(spawned).toHaveLength(4);
  });

  it('bounds a close even when the checker survives its kill, and says so in the log', async () => {
    useCheckerClock();
    const logger = createMockLogger();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    // A process the system does not end on SIGKILL (one in uninterruptible sleep): no exit ever comes.
    const stuck = Object.assign(new EventEmitter(), {
      pid: 515151, exitCode: null, signalCode: null, stdin, stdout, stderr: new PassThrough(), kill: vi.fn(() => true)
    });
    stdin.on('data', () => stdout.write('{"ok":1}\n'));
    const checkers = new LogMessageCheckers({
      logger, watch: () => () => undefined, runEnded: () => false,
      bounds: { ...FAST, stopGraceMs: 100 }, spawn: () => stuck as unknown as ChildProcess
    });
    checkers.beginRun('s1', { runtime: NODE });
    expect(await checkers.checkerFor('s1')!.ask(spec('echo'), {})).toEqual({ ok: true, value: { ok: 1 } });
    let closed = false;
    const closing = checkers.closeSession('s1').then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(99);
    expect(stuck.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stuck.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(closed).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
    await afterDeadline(closing, 1);
    expect(stuck.kill).toHaveBeenCalledWith('SIGKILL');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/^\[LogMessageCheckers\] Checker echo for session s1 \(run \d+\) \(pid 515151\) did not exit after it was killed$/)
    );
  });

  it('bounds a check from its first question, queue time included: a queued question past its budget is never sent, and a late answer reaches no other question', async () => {
    vi.useFakeTimers();
    try {
      // The checker answers each question 500 ms after it arrives; a started checker's check has 800 ms.
      const checkers = fakeCheckers({ delayMs: 500 }, { requestMs: 800 });
      checkers.beginRun('s1', { runtime: NODE });
      const warm = checkers.checkerFor('s1')!.ask(spec('echo'), { q: 0 });
      await vi.advanceTimersByTimeAsync(500);
      expect(await warm).toEqual({ ok: true, value: { seen: 1, q: { q: 0 } } });
      const t0 = Date.now();
      // Four checks at once (four set_breakpoint calls): one handle each.
      const replies = [1, 2, 3, 4].map((q) => checkers.checkerFor('s1')!.ask(spec('echo'), { q }).then((reply) => ({ reply, ms: Date.now() - t0 })));
      await vi.advanceTimersByTimeAsync(800);
      const settled = await Promise.all(replies);
      expect(settled[0]).toEqual({ reply: { ok: true, value: { seen: 2, q: { q: 1 } } }, ms: 500 });
      for (const answer of settled.slice(1)) {
        expect(answer).toEqual({ reply: { ok: false, cause: 'the checker did not answer within 800 ms of the check' }, ms: 800 });
      }
      // The second was sent at 500 ms and answered at 1,000 ms, to nobody; the third and fourth were never sent.
      await vi.advanceTimersByTimeAsync(200);
      const after = checkers.checkerFor('s1')!.ask(spec('echo'), { q: 5 });
      await vi.advanceTimersByTimeAsync(500);
      expect(await after).toEqual({ ok: true, value: { seen: 4, q: { q: 5 } } });
      const closing = checkers.closeAll();
      await vi.advanceTimersByTimeAsync(2000);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no question whose budget is up by the clock when its turn comes, though the budget's timer has not run yet", async () => {
    vi.useFakeTimers();
    try {
      // A checker that answers only when told to: the answer arrives as I/O would, between timers.
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const fake = Object.assign(new EventEmitter(), {
        pid: 424243, exitCode: null, signalCode: null, stdin, stdout, stderr: new PassThrough(),
        kill: () => { fake.emit('exit', null, 'SIGKILL'); return true; }
      });
      const received: unknown[] = [];
      stdin.on('data', (chunk: Buffer) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) received.push(JSON.parse(line));
      });
      stdin.on('finish', () => fake.emit('exit', 0, null));
      const answer = (): void => { stdout.write('{"ok":1}\n'); };
      const microtasks = async (): Promise<void> => {
        for (let i = 0; i < 50; i++) await Promise.resolve();
      };
      const checkers = new LogMessageCheckers({
        logger: createMockLogger(), watch: () => () => undefined, runEnded: () => false,
        spawn: () => fake as unknown as ChildProcess, bounds: { ...FAST, requestMs: 800 }
      });
      checkers.beginRun('s1', { runtime: NODE });
      const warm = checkers.checkerFor('s1')!.ask(spec('echo'), { q: 0 });
      await microtasks();
      answer();
      expect(await warm).toEqual({ ok: true, value: { ok: 1 } });
      const first = checkers.checkerFor('s1')!.ask(spec('echo'), { q: 1 });
      await microtasks();
      const second = checkers.checkerFor('s1')!.ask(spec('echo'), { q: 2 });
      // The clock passes the second check's 800 ms; no timer has run. Then the first answer is read.
      vi.setSystemTime(Date.now() + 900);
      answer();
      expect(await first).toEqual({ ok: true, value: { ok: 1 } });
      await microtasks();
      // The second question never reached the process.
      expect(received).toEqual([{ q: 0 }, { q: 1 }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(await second).toEqual({ ok: false, cause: 'the checker did not answer within 800 ms of the check' });
      const closing = checkers.closeAll();
      await vi.advanceTimersByTimeAsync(2000);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a check one budget for all its questions (a child's two)", async () => {
    vi.useFakeTimers();
    try {
      const checkers = fakeCheckers({ delayMs: 500 }, { requestMs: 800 });
      checkers.beginRun('s1', { runtime: NODE });
      const warm = checkers.checkerFor('s1')!.ask(spec('echo'), {});
      await vi.advanceTimersByTimeAsync(500);
      expect((await warm).ok).toBe(true);
      const check = checkers.checkerFor('s1')!;
      const first = check.ask(spec('echo'), { first: true });
      await vi.advanceTimersByTimeAsync(500);
      expect((await first).ok).toBe(true);
      // 500 ms of the 800 are gone: the second question gets the 300 left, not 800 of its own.
      let settledAt: number | undefined;
      const started = Date.now();
      const second = check.ask(spec('echo'), { second: true }).then((reply) => { settledAt = Date.now() - started; return reply; });
      await vi.advanceTimersByTimeAsync(300);
      expect(await second).toEqual({ ok: false, cause: 'the checker did not answer within 800 ms of the check' });
      expect(settledAt).toBe(300);
      const closing = checkers.closeAll();
      await vi.advanceTimersByTimeAsync(2000);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs on the documented bounds: 5 s to start and answer, 2 s for every later check, 64 KiB each way, 1 s to stop, one replacement', () => {
    expect(DEFAULT_CHECKER_BOUNDS).toEqual({
      startMs: 5000, requestMs: 2000, maxAnswerBytes: 64 * 1024, maxRequestBytes: 64 * 1024, stopGraceMs: 1000, restartsPerRun: 1
    });
  });

  it('answers "not checked" at the default bounds exactly: 5 s into the first check, 2 s into a later one', async () => {
    vi.useFakeTimers();
    try {
      const settledAt = async (reply: Promise<unknown>, ms: number): Promise<unknown> => {
        let settled = false;
        void reply.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(ms - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        return reply;
      };
      // Defaults: no bounds passed.
      const cold = fakeCheckers({ answers: 0 });
      cold.beginRun('s1', { runtime: NODE });
      expect(await settledAt(cold.checkerFor('s1')!.ask(spec('echo'), {}), 5000))
        .toEqual({ ok: false, cause: 'the checker did not start and answer within 5000 ms of the check' });
      const warm = fakeCheckers({ answers: 1 });
      warm.beginRun('s1', { runtime: NODE });
      const first = warm.checkerFor('s1')!.ask(spec('echo'), {});
      await vi.advanceTimersByTimeAsync(0);
      expect(await first).toEqual({ ok: true, value: { seen: 1, q: {} } });
      expect(await settledAt(warm.checkerFor('s1')!.ask(spec('echo'), {}), 2000))
        .toEqual({ ok: false, cause: 'the checker did not answer within 2000 ms of the check' });
      const closing = Promise.all([cold.closeAll(), warm.closeAll()]);
      await vi.advanceTimersByTimeAsync(2000);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops watching a session when it closes', async () => {
    const { checkers, watching } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    expect(watching('s1')).toBe(true);
    await checkers.closeSession('s1');
    expect(watching('s1')).toBe(false);
  });

  it("waits, on close, for every checker the session had: a previous run's still stopping, and one a run begun on an ended session stopped", async () => {
    const { checkers, spawned, markEnded } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    expect((await checkers.checkerFor('s1')!.ask(spec('ignoresEof'), {})).ok).toBe(true);
    // The next run begins: the first run's checker ignores its closed input, so it is killed only after the grace.
    checkers.beginRun('s1', { runtime: NODE });
    expect(alive(spawned[0].pid)).toBe(true);
    await afterDeadline(checkers.closeSession('s1'), FAST.stopGraceMs!);
    expect(alive(spawned[0].pid)).toBe(false);

    checkers.beginRun('s2', { runtime: NODE });
    expect((await checkers.checkerFor('s2')!.ask(spec('ignoresEof'), {})).ok).toBe(true);
    markEnded('s2', true);
    expect(checkers.beginRun('s2', { runtime: NODE })).toBeUndefined();
    expect(alive(spawned[1].pid)).toBe(true);
    await afterDeadline(checkers.closeSession('s2'), FAST.stopGraceMs!);
    expect(alive(spawned[1].pid)).toBe(false);
  });

  it('says why a run ended, until the next one begins', async () => {
    const { checkers, notify } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    expect(checkers.endedBecause('s1')).toBeUndefined();
    notify('s1', true);
    expect(checkers.endedBecause('s1')).toBe('the program and every child process it started have ended');
    notify('s1', false);
    checkers.beginRun('s1', { runtime: NODE });
    expect(checkers.endedBecause('s1')).toBeUndefined();
    expect(await unavailableChecker('no run').ask(spec('echo'), {})).toEqual({ ok: false, cause: 'no run' });
  });

  it('passes the launch configuration and a child report through to the policy, untouched', () => {
    const { checkers } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE, launchConfig: { python: 'other' } });
    const checker = checkers.checkerFor('s1', { targetId: '7', configuration: { subProcessId: 7 } })!;
    expect(checker.launchConfig).toEqual({ python: 'other' });
    expect(checker.child).toEqual({ targetId: '7', configuration: { subProcessId: 7 } });
  });
});

describe('bounded (the one timer of a checker call)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears its timer when the work settles first', async () => {
    vi.useFakeTimers();
    const result = bounded(1000, Promise.resolve('done'), () => 'late');
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers with the expiry when the time runs out, and leaves no timer', async () => {
    vi.useFakeTimers();
    const result = bounded(1000, new Promise<string>(() => {}), () => 'expired');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe('expired');
    expect(vi.getTimerCount()).toBe(0);
  });
});
