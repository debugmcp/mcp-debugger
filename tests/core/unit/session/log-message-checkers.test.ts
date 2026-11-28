/**
 * The logpoint checker service's lifecycle (issues #1334, #1349), with fake
 * checkers: node processes that answer, sleep, spew, print garbage, exit or
 * ignore their closed input. Every process a test starts is gone when it ends.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import type { LogMessageCheckerSpec } from '@debugmcp/shared';
import {
  asciiJson,
  bounded,
  LogMessageCheckers,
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
  unsolicited: `require('readline').createInterface({ input: process.stdin }).on('line', () => process.stdout.write('{"ok":1}\\n{"extra":1}\\n')); setInterval(() => {}, 1000);`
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

async function until(predicate: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

interface Harness {
  checkers: LogMessageCheckers;
  spawned: ChildProcess[];
  /** Simulate the watched session's state change: ended or not. */
  notify: (sessionId: string, ended: boolean) => void;
  /** Whether the service subscribed to the session. */
  watching: (sessionId: string) => boolean;
}

const harnesses: Harness[] = [];

function makeHarness(bounds: Partial<LogMessageCheckerBounds> = FAST): Harness {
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
    watching: (id) => listeners.has(id)
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.checkers.closeAll();
    for (const child of harness.spawned) {
      if (alive(child.pid)) child.kill('SIGKILL');
    }
  }
});

describe('LogMessageCheckers', () => {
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
    expect(Date.now() - started).toBeLessThan(FAST.startMs!);
    await checkers.closeAll();
  });

  it('bounds the first answer, start included: a checker that never answers is killed and the run stays unchecked', async () => {
    const { checkers, spawned } = makeHarness({ ...FAST, startMs: 600 });
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    const reply = await checker.ask(spec('neverAnswers'), {});
    expect(reply).toEqual({ ok: false, cause: 'the checker did not start and answer within 600 ms' });
    expect(await until(() => !alive(spawned[0].pid))).toBe(true);
    const again = await checker.ask(spec('neverAnswers'), {});
    expect(again.ok).toBe(false);
    expect(spawned).toHaveLength(1);
  });

  it('bounds every later answer: the checker is killed, replaced once in the run, then the run is unchecked', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const checker = checkers.checkerFor('s1')!;
    expect(await checker.ask(spec('slowSecond'), {})).toEqual({ ok: true, value: { ok: 1 } });
    expect(await checker.ask(spec('slowSecond'), {})).toEqual({ ok: false, cause: 'the checker did not answer within 400 ms' });
    expect(await until(() => !alive(spawned[0].pid))).toBe(true);
    // One replacement: it answers its first question, then times out again.
    expect(await checker.ask(spec('slowSecond'), {})).toEqual({ ok: true, value: { ok: 1 } });
    expect(spawned).toHaveLength(2);
    expect((await checker.ask(spec('slowSecond'), {})).ok).toBe(false);
    const after = await checker.ask(spec('slowSecond'), {});
    expect(after.ok === false && after.cause).toMatch(/failed again in this run/);
    expect(spawned).toHaveLength(2);
  });

  it('bounds an answer by its raw bytes before any newline is looked for', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const reply = await checkers.checkerFor('s1')!.ask(spec('spew'), {});
    expect(reply).toEqual({ ok: false, cause: "the checker's answer was longer than 65536 bytes" });
    expect(await until(() => !alive(spawned[0].pid))).toBe(true);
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
    expect(await until(() => !alive(spawned[0].pid))).toBe(true);
    // A second line nobody asked for: the answer it follows stands, and the checker is killed.
    checkers.beginRun('s2', { runtime: NODE });
    expect(await checkers.checkerFor('s2')!.ask(spec('unsolicited'), {})).toEqual({ ok: true, value: { ok: 1 } });
    expect(await until(() => !alive(spawned[1].pid))).toBe(true);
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
    await checkers.closeSession('s1');
    expect(await pending).toEqual({ ok: false, cause: 'the run ended' });
    expect(alive(spawned[0].pid)).toBe(false);
  });

  it('settles a question asked during the start when the session closes before the first answer', async () => {
    const { checkers, spawned } = makeHarness();
    checkers.beginRun('s1', { runtime: NODE });
    const pending = checkers.checkerFor('s1')!.ask(spec('neverAnswers'), {});
    await checkers.closeSession('s1');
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
    expect(await until(() => !alive(spawned[0].pid))).toBe(true);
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
    const started = Date.now();
    await checkers.closeSession('s1');
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(alive(spawned[0].pid)).toBe(false);
  });

  it('closes every run and waits for every stop at server exit', async () => {
    const { checkers, spawned } = makeHarness();
    for (const id of ['a', 'b', 'c']) {
      checkers.beginRun(id, { runtime: NODE });
      expect((await checkers.checkerFor(id)!.ask(spec('ignoresEof'), {})).ok).toBe(true);
    }
    await checkers.closeAll();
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
