/**
 * TreeEndScheduler (issue #1541): the one place that orders a session tree's
 * terminal work inside the worker. A session's orderly end waits for the end
 * work its descendants had accepted before it; a session's own work keeps its
 * order; nothing else waits for anything.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { TreeEndScheduler } from '../../../src/proxy/tree-end-scheduler.js';

/** Every microtask the scheduler has queued so far has run (a whole turn, not a counted number of hops). */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('TreeEndScheduler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("holds a session's end behind its descendants' earlier ends, and only theirs", async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const grandchild = deferred();
    ends.enqueue({ key: 'g', ancestors: ['a', 'root'], work: 'end', ready: () => grandchild.promise, release: () => { log.push('g'); } });
    ends.enqueue({ key: 'a', ancestors: ['root'], work: 'end', immediate: true, release: () => { log.push('a'); } });
    ends.enqueue({ key: 'b', ancestors: ['root'], work: 'end', immediate: true, release: () => { log.push('b'); } });
    ends.enqueue({ key: 'root', ancestors: [], work: 'end', release: () => { log.push('root'); } });

    // A sibling of the stalled branch is not held, in the same turn.
    expect(log).toEqual(['b']);
    await flush();
    expect(log).toEqual(['b']);

    grandchild.resolve();
    await flush();
    expect(log).toEqual(['b', 'g', 'a', 'root']);
    expect(ends.pendingCount()).toBe(0);
  });

  it("does not hold a session's follow-up work, or a later end, behind anything but its own lane", async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const child = deferred();
    ends.enqueue({ key: 'c', ancestors: ['root'], work: 'end', ready: () => child.promise, release: () => { log.push('c:end'); } });
    // Read after the child's end, the root's own follow-up waits for nobody's descendants.
    ends.enqueue({ key: 'root', ancestors: [], work: 'follow', immediate: true, release: () => { log.push('root:follow'); } });
    // The child's own later work keeps its place behind the child's end.
    ends.enqueue({ key: 'c', ancestors: ['root'], work: 'follow', immediate: true, release: () => { log.push('c:follow'); } });
    expect(log).toEqual(['root:follow']);
    child.resolve();
    await flush();
    expect(log).toEqual(['root:follow', 'c:end', 'c:follow']);
  });

  it('publishes a slot before its release runs: work enqueued from inside a release waits for it', () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    ends.enqueue({
      key: 'c', ancestors: ['root'], work: 'end', immediate: true,
      release: () => {
        log.push('c:exited');
        // A synchronous sender re-enters: the child's output, then the root's end.
        ends.enqueue({ key: 'c', ancestors: ['root'], work: 'follow', immediate: true, release: () => { log.push('c:output'); } });
        ends.enqueue({ key: 'root', ancestors: [], work: 'end', immediate: true, release: () => { log.push('root:end'); } });
        log.push('c:terminated');
      }
    });
    expect(log.slice(0, 2)).toEqual(['c:exited', 'c:terminated']);
    return flush().then(() => {
      expect(log).toEqual(['c:exited', 'c:terminated', 'c:output', 'root:end']);
      expect(ends.pendingCount()).toBe(0);
    });
  });

  it('keeps work enqueued by readiness ahead of later work and waits for all three releases at idle', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const second = deferred();
    const third = deferred();
    const slot = { key: 'c', ancestors: [], work: 'end' as const };
    ends.enqueue({
      ...slot,
      ready: () => {
        ends.enqueue({ ...slot, ready: () => second.promise, release: () => { log.push('second'); } });
      },
      release: () => { log.push('first'); }
    });
    ends.enqueue({ ...slot, release: () => { log.push('third'); return third.promise; } });
    await flush();
    expect(log).toEqual(['first']);

    const idle = ends.idle('c').then(() => { log.push('idle'); });
    second.resolve();
    await flush();
    expect(log).toEqual(['first', 'second', 'third']);
    third.resolve();
    await idle;
    expect(log).toEqual(['first', 'second', 'third', 'idle']);
  });

  it('forget before exempt still lets a pending end stop waiting for its descendant', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const child = deferred();
    ends.enqueue({ key: 'c', ancestors: ['p'], work: 'end', ready: () => child.promise, release: () => { log.push('c'); } });
    ends.enqueue({ key: 'p', ancestors: [], work: 'end', release: () => { log.push('p'); } });
    ends.forget('p');
    await flush();
    expect(log).toEqual([]);
    ends.exempt('p');
    await flush();
    expect(log).toEqual(['p']);
    child.resolve();
    await flush();
    expect(log).toEqual(['p', 'c']);
    ends.forget('p');
  });

  it('a readiness that rejects still releases, a following slot still runs, and nothing stays pending', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const errors: unknown[] = [];
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const failing = deferred();
      const done = ends.enqueue({
        key: 'c', ancestors: ['root'], work: 'end', ready: () => failing.promise,
        release: () => { log.push('c'); }, onError: (e) => { errors.push(e); }
      });
      ends.enqueue({ key: 'root', ancestors: [], work: 'end', release: () => { log.push('root'); } });
      failing.reject(new Error('settle failed'));
      await done;
      await flush();
      await new Promise((resolve) => setImmediate(resolve));
      expect(log).toEqual(['c', 'root']);
      expect(errors).toEqual([expect.objectContaining({ message: 'settle failed' })]);
      expect(unhandled).not.toHaveBeenCalled();
      expect(ends.pendingCount()).toBe(0);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a release that throws synchronously, with a diagnostic that throws too, completes and retires its slot', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    ends.enqueue({
      key: 'c', ancestors: ['root'], work: 'end', immediate: true,
      release: () => { throw new Error('channel closed'); },
      onError: () => { throw new Error('the logger is gone too'); }
    });
    ends.enqueue({
      key: 'd', ancestors: ['root'], work: 'end', ready: () => Promise.resolve(),
      release: () => { throw new Error('channel closed'); },
      onError: () => { throw new Error('the logger is gone too'); }
    });
    ends.enqueue({ key: 'root', ancestors: [], work: 'end', release: () => { log.push('root'); } });
    await flush();
    expect(log).toEqual(['root']);
    expect(ends.pendingCount()).toBe(0);
  });

  it('runs an immediate slot with nothing ahead in the same turn, and defers every other slot by at least a microtask', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    ends.enqueue({ key: 'c', ancestors: ['root'], work: 'end', immediate: true, release: () => { log.push('child'); } });
    ends.enqueue({ key: 'root', ancestors: [], work: 'end', release: () => { log.push('root'); } });
    expect(log).toEqual(['child']);
    await Promise.resolve();
    await flush();
    expect(log).toEqual(['child', 'root']);
  });

  it('an immediate slot whose release is asynchronous starts in the same turn and stays pending until it settles, rejected or not', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const errors: unknown[] = [];
    const sending = deferred();
    const failing = deferred();
    ends.enqueue({
      key: 'c', ancestors: ['root'], work: 'end', immediate: true,
      release: () => { log.push('c:start'); return sending.promise.then(() => { log.push('c:sent'); }); }
    });
    ends.enqueue({
      key: 'd', ancestors: ['root'], work: 'end', immediate: true,
      release: () => { log.push('d:start'); return failing.promise; }, onError: (e) => { errors.push(e); }
    });
    // Both started at once; the root's end and the child's own follow-up wait for the sends.
    ends.enqueue({ key: 'c', ancestors: ['root'], work: 'follow', immediate: true, release: () => { log.push('c:follow'); } });
    ends.enqueue({ key: 'root', ancestors: [], work: 'end', release: () => { log.push('root'); } });
    expect(log).toEqual(['c:start', 'd:start']);
    await flush();
    expect(log).toEqual(['c:start', 'd:start']);
    expect(ends.pendingCount()).toBe(4);
    sending.resolve();
    await flush();
    expect(log).toEqual(['c:start', 'd:start', 'c:sent', 'c:follow']);
    failing.reject(new Error('the send failed'));
    await flush();
    expect(log).toEqual(['c:start', 'd:start', 'c:sent', 'c:follow', 'root']);
    expect(errors).toHaveLength(1);
    expect(ends.pendingCount()).toBe(0);
  });

  it("exempting a lane (an explicit close) lets its outstanding work stop waiting for descendants, keeps the lane's own order, and leaves the descendant alone", async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const grandchild = deferred();
    ends.enqueue({ key: 'g', ancestors: ['p', 'root'], work: 'end', ready: () => grandchild.promise, release: () => { log.push('g'); } });
    ends.enqueue({ key: 'p', ancestors: ['root'], work: 'end', immediate: true, release: () => { log.push('p:end'); } });
    ends.enqueue({ key: 'p', ancestors: ['root'], work: 'follow', immediate: true, release: () => { log.push('p:follow'); } });
    await flush();
    expect(log).toEqual([]);

    ends.exempt('p');
    await ends.idle('p');
    expect(log).toEqual(['p:end', 'p:follow']);
    // The grandchild is not cut.
    expect(ends.pendingCount()).toBe(1);
    grandchild.resolve();
    await flush();
    expect(log).toEqual(['p:end', 'p:follow', 'g']);
    ends.forget('p');
    expect(ends.pendingCount()).toBe(0);
    expect(ends.laneCount()).toBe(0);
  });

  it('keeps an earlier end exempt after forget while a later end waits for the same descendant', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const first = deferred();
    ends.enqueue({ key: 'p', ancestors: ['root'], work: 'end', ready: () => first.promise, release: () => { log.push('p:first'); } });
    const grandchild = deferred();
    ends.enqueue({ key: 'g', ancestors: ['p', 'root'], work: 'end', ready: () => grandchild.promise, release: () => { log.push('g'); } });
    ends.enqueue({ key: 'p', ancestors: ['root'], work: 'end', release: () => { log.push('p:queued'); } });
    ends.exempt('p');
    ends.forget('p');
    ends.enqueue({ key: 'p', ancestors: ['root'], work: 'end', release: () => { log.push('p:second'); } });
    first.resolve();
    await flush();
    expect(log).toEqual(['p:first', 'p:queued']);
    grandchild.resolve();
    await flush();
    expect(log).toEqual(['p:first', 'p:queued', 'g', 'p:second']);
    expect(ends.pendingCount()).toBe(0);
    expect(ends.laneCount()).toBe(0);
  });

  it('idle also waits for work accepted on the lane while it was waiting', async () => {
    const ends = new TreeEndScheduler();
    const first = deferred();
    const second = deferred();
    ends.enqueue({ key: 'c', ancestors: ['root'], work: 'end', ready: () => first.promise, release: () => undefined });
    let idle = false;
    void ends.idle('c').then(() => { idle = true; });
    ends.enqueue({ key: 'c', ancestors: ['root'], work: 'follow', ready: () => second.promise, release: () => undefined });
    first.resolve();
    await flush();
    expect(idle).toBe(false);
    second.resolve();
    await flush();
    expect(idle).toBe(true);
  });

  it('a readiness producer that throws synchronously still releases its slot, and the slot retires', async () => {
    const ends = new TreeEndScheduler();
    const log: string[] = [];
    const errors: unknown[] = [];
    ends.enqueue({
      key: 'c', ancestors: ['root'], work: 'end',
      ready: () => { throw new Error('no socket'); },
      release: () => { log.push('c'); }, onError: (e) => { errors.push(e); }
    });
    await flush();
    expect(log).toEqual(['c']);
    expect(errors).toEqual([expect.objectContaining({ message: 'no socket' })]);
    expect(ends.pendingCount()).toBe(0);
  });

  /**
   * The worker's root queue before #1541, verbatim in shape:
   * `tail = queue.then(() => settleDebuggerOffLaunch()).then(task).catch(log); queue = tail`.
   * A root lane with no pending descendant work must start each step in the
   * same microtask as that chain did, the first signal's and the next one's:
   * the ending schedules (E10, E42, the Delve disconnect) observe it.
   */
  it("schedules a root lane with no descendant work in exactly the microtasks the worker's old root queue did", async () => {
    const run = async (enqueue: (steps: [() => Promise<void>, () => Promise<void>]) => void): Promise<string[]> => {
      const marks: string[] = [];
      let tick = 0;
      let ticking = true;
      const clock = (): void => {
        tick++;
        if (ticking && tick < 200) queueMicrotask(clock);
      };
      const signal = (label: string): [() => Promise<void>, () => Promise<void>] => [
        async () => { marks.push(`${label}:settle@${tick}`); },
        async () => {
          marks.push(`${label}:task@${tick}`);
          await Promise.resolve();
          await new Promise<void>((resolve) => queueMicrotask(resolve));
          marks.push(`${label}:task-end@${tick}`);
        }
      ];
      queueMicrotask(clock);
      enqueue(signal('first'));
      enqueue(signal('second'));
      await new Promise((resolve) => setImmediate(resolve));
      ticking = false;
      return marks;
    };

    let queue: Promise<void> = Promise.resolve();
    const before = await run(([settle, task]) => {
      const tail = queue.then(() => settle()).then(task).catch(() => undefined);
      queue = tail;
    });
    const ends = new TreeEndScheduler();
    const after = await run((release) => {
      ends.enqueue({ key: 'root', ancestors: [], work: 'end', release });
    });
    expect(after).toEqual(before);
  });

  it('starts a readiness at enqueue, not when the slot reaches the head of its lane', () => {
    const ends = new TreeEndScheduler();
    const blocker = deferred();
    const ready = vi.fn(() => Promise.resolve());
    ends.enqueue({ key: 'g', ancestors: ['c', 'root'], work: 'end', ready: () => blocker.promise, release: () => undefined });
    ends.enqueue({ key: 'c', ancestors: ['root'], work: 'end', ready, release: () => undefined });
    expect(ready).toHaveBeenCalledTimes(1);
    blocker.resolve();
  });
});
