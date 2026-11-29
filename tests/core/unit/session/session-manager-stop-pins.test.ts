/**
 * One answer, one stop (issue #1348 and its three siblings; tracking issue
 * #1362, stage "stop record"). An answer that describes a stop pins that
 * stop's identity before its first await and checks every read it makes
 * against it. These cases make the stop change while the answer's landing
 * read is in flight, by the engine reporting a second stop from inside that
 * read, never by timing:
 *
 * - changed once: the answer's reads are made again for the stop now
 *   current, and every field of the answer describes that one stop;
 * - changed twice: the answer gives the current stop's reason and state, no
 *   landing, and says that the stop changed while it was being read.
 *
 * Mock proxy, fake timers. Stop A is a breakpoint on thread 1 at main:11;
 * stop B an exception on thread 2 at callee:50; stop C a breakpoint on
 * thread 3 at other:70, so that each field of an answer names one of them.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { DebugLanguage, SessionState } from '@debugmcp/shared';
import { createMockDependencies } from './session-manager-test-utils.js';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';

type StopName = 'A' | 'B' | 'C';

const FRAMES: Record<StopName, { id: number; name: string; source: { path: string }; line: number; column: number }> = {
  A: { id: 1, name: 'main', source: { path: '/w/app.py' }, line: 11, column: 0 },
  B: { id: 2, name: 'callee', source: { path: '/w/app.py' }, line: 50, column: 0 },
  C: { id: 3, name: 'other', source: { path: '/w/app.py' }, line: 70, column: 0 }
};

/** What the engine reports for each stop after A. */
const NEXT_STOP: Record<'B' | 'C', { threadId: number; reason: string; description: string }> = {
  B: { threadId: 2, reason: 'exception', description: 'B: ValueError' },
  C: { threadId: 3, reason: 'breakpoint', description: 'C: hit' }
};

describe('Stop pins: an answer read while the stop changes describes one stop', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    const config: SessionManagerConfig = {
      logDirBase: '/tmp/test-sessions',
      defaultDapLaunchArgs: { stopOnEntry: false, justMyCode: true }
    };
    sessionManager = new SessionManager(config, dependencies);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    dependencies.mockProxyManager.reset();
  });

  async function runningSession(): Promise<string> {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    const started = sessionManager.startDebugging(session.id, 'app.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect((await started).state).toBe(SessionState.RUNNING);
    return session.id;
  }

  /**
   * The engine: a stackTrace answers with the frame of the stop that was
   * current when the request arrived; while `armed()` says so, each of the
   * stops in `then` is reported from inside one stackTrace request, in order
   * (one per request). `extra` answers the other commands a case needs.
   */
  function engine(armed: () => boolean, then: Array<'B' | 'C'>, extra?: (command: string) => unknown) {
    let current: StopName = 'A';
    const queue = [...then];
    const reported: StopName[] = [];
    let stackReads = 0;
    const proxy = dependencies.mockProxyManager;
    proxy.setDapRequestHandler(async (command: string) => {
      const answered = extra?.(command);
      if (answered !== undefined) return answered;
      if (command === 'stackTrace') {
        const at = current;
        if (armed()) stackReads += 1;
        if (armed() && queue.length > 0) {
          const next = queue.shift()!;
          current = next;
          reported.push(next);
          const { threadId, reason, description } = NEXT_STOP[next];
          proxy.simulateStopped(threadId, reason, { reason, threadId, description });
        }
        return { success: true, body: { stackFrames: [FRAMES[at]] } };
      }
      if (command === 'threads') {
        return { success: true, body: { threads: [{ id: 1, name: 'main' }, { id: 2, name: 'worker' }, { id: 3, name: 'third' }] } };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });
    return { reported: () => [...reported], stackReads: () => stackReads };
  }

  /**
   * The answer describes stop B and nothing else: its location, its reason
   * (or record), and its snapshot: B's top frame and, where the answer
   * carries the exception in the snapshot, B's exception.
   */
  function expectDescribes(
    data: Record<string, any> | undefined,
    stop: 'B',
    reasonField: 'stopReason' | 'reason' | 'lastStop'
  ): void {
    expect(data?.location).toMatchObject({ line: FRAMES[stop].line });
    if (reasonField === 'lastStop') {
      expect(data?.lastStop).toMatchObject({ reason: NEXT_STOP[stop].reason, threadId: NEXT_STOP[stop].threadId, description: NEXT_STOP[stop].description });
      expect(data?.snapshot?.exception).toBeUndefined();
    } else {
      expect(data?.[reasonField]).toBe(NEXT_STOP[stop].reason);
      expect(data?.snapshot?.exception).toMatchObject({ type: NEXT_STOP[stop].description });
    }
    expect(data?.snapshot).toBeDefined();
    expect(data?.snapshot?.frames?.[0]).toMatchObject({ line: FRAMES[stop].line });
  }

  /** The current stop (C), no landing and no snapshot, and the sentence. */
  function expectChangedTwice(data: Record<string, any> | undefined): void {
    expect(data?.location).toBeUndefined();
    expect(data?.threadId).toBeUndefined();
    expect(data?.snapshot).toBeUndefined();
    expect(data?.note).toBe(ErrorMessages.stopChangedWhileRead());
  }

  describe('wait_for_stop (#1348)', () => {
    it('changed once: location, record and message all describe the stop now current', async () => {
      const sessionId = await runningSession();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      const probe = engine(() => true, ['B']);

      const answer = await sessionManager.waitForStop(sessionId, 2000);

      expect(probe.reported()).toEqual(['B']);
      expect(answer.state).toBe(SessionState.PAUSED);
      expectDescribes(answer.data as Record<string, any>, 'B', 'lastStop');
      expect(answer.data?.message).toMatch(/Paused \(exception\) at \/w\/app\.py:50/);
    });

    it('changed twice: the current stop, no landing, and the sentence', async () => {
      const sessionId = await runningSession();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      const probe = engine(() => true, ['B', 'C']);

      const answer = await sessionManager.waitForStop(sessionId, 2000);

      expect(probe.reported()).toEqual(['B', 'C']);
      expect(answer.state).toBe(SessionState.PAUSED);
      const data = answer.data as Record<string, any>;
      expectChangedTwice(data);
      expect(data.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 3, description: 'C: hit' });
      expect(data.message).toBe('Paused (breakpoint)');
    });
  });

  describe('step_over', () => {
    async function pausedAtA(): Promise<string> {
      const sessionId = await runningSession();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      await vi.advanceTimersByTimeAsync(20);
      return sessionId;
    }

    function stepEngine(then: Array<'B' | 'C'>) {
      let stepSent = false;
      const proxy = dependencies.mockProxyManager;
      const probe = engine(() => stepSent, then, (command) => {
        if (command === 'next') {
          stepSent = true;
          process.nextTick(() => proxy.simulateStopped(1, 'step', { reason: 'step', threadId: 1 }));
          return { success: true };
        }
        return undefined;
      });
      return probe;
    }

    it('changed once: the location and the reason are the same stop\'s', async () => {
      const sessionId = await pausedAtA();
      const probe = stepEngine(['B']);

      const pending = sessionManager.stepOver(sessionId);
      await vi.advanceTimersByTimeAsync(100);
      const answer = await pending;

      expect(probe.reported()).toEqual(['B']);
      expect(answer.success).toBe(true);
      expectDescribes(answer.data as Record<string, any>, 'B', 'stopReason');
      // One reader owns the answer: the landing read and its one re-read. B's
      // own stopped event starts no second reader racing the first.
      expect(probe.stackReads()).toBe(2);
      // B is not on the line the step left from: no lost-step signature.
      expect(answer.data?.message).toBe("Stepped over; stopped on 'exception' rather than on the step itself (see stopReason).");
    });

    it('changed twice: the current stop, no landing, and the sentence', async () => {
      const sessionId = await pausedAtA();
      const probe = stepEngine(['B', 'C']);

      const pending = sessionManager.stepOver(sessionId);
      await vi.advanceTimersByTimeAsync(100);
      const answer = await pending;

      expect(probe.reported()).toEqual(['B', 'C']);
      expect(probe.stackReads()).toBe(2);
      expect(answer.success).toBe(true);
      expect(answer.state).toBe(SessionState.PAUSED);
      expectChangedTwice(answer.data as Record<string, any>);
      expect(answer.data?.stopReason).toBe('breakpoint');
      expect(answer.data?.message).toBe("Stepped over; stopped on 'breakpoint' rather than on the step itself (see stopReason).");
    });

    it('omits the step landing when a third stop replaces the already retried snapshot', async () => {
      const sessionId = await pausedAtA();
      const proxy = dependencies.mockProxyManager;
      let stepped = false, landingReads = 0, snapshotReads = 0;
      let current: StopName = 'A';
      proxy.setDapRequestHandler(async command => {
        if (command === 'next') {
          stepped = true;
          process.nextTick(() => proxy.simulateStopped(1, 'step', { reason: 'step', threadId: 1 }));
          return { success: true };
        }
        if (command === 'stackTrace') {
          const at = current;
          if (stepped && ++landingReads === 1) {
            current = 'B';
            proxy.simulateStopped(2, 'exception', { ...NEXT_STOP.B });
          }
          return { success: true, body: { stackFrames: [FRAMES[at]] } };
        }
        if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
        if (command === 'variables') {
          snapshotReads++;
          if (current === 'B') {
            current = 'C';
            proxy.simulateStopped(3, 'breakpoint', { ...NEXT_STOP.C });
          }
          return { success: true, body: { variables: [{ name: 'x', value: '1', variablesReference: 0 }] } };
        }
        return { success: true };
      });
      const pending = sessionManager.stepOver(sessionId);
      await vi.advanceTimersByTimeAsync(200);
      const answer = await pending;
      expect(current).toBe('C');
      expect(landingReads).toBe(2);
      expect(snapshotReads).toBe(1);
      expect(answer.state).toBe(SessionState.PAUSED);
      expect(answer.data?.stopReason).toBe('breakpoint');
      expect(answer.data?.note).toBe(ErrorMessages.stopChangedWhileRead());
      expect(answer.data?.location).toBeUndefined();
      expect(answer.data?.snapshot).toBeUndefined();
    });
  });

  describe('pause_execution', () => {
    function pauseEngine(then: Array<'B' | 'C'>) {
      let pauseSent = false;
      const proxy = dependencies.mockProxyManager;
      return engine(() => pauseSent, then, (command) => {
        if (command === 'pause') {
          pauseSent = true;
          process.nextTick(() => proxy.simulateStopped(1, 'pause', { reason: 'pause', threadId: 1 }));
          return { success: true };
        }
        return undefined;
      });
    }

    it('changed once: the location and the reason are the same stop\'s', async () => {
      const sessionId = await runningSession();
      const probe = pauseEngine(['B']);

      const pending = sessionManager.pause(sessionId, 1);
      await vi.advanceTimersByTimeAsync(100);
      const answer = await pending;

      expect(probe.reported()).toEqual(['B']);
      expect(answer.success).toBe(true);
      expectDescribes(answer.data as Record<string, any>, 'B', 'stopReason');
    });

    it('changed twice: the current stop, no landing, and the sentence', async () => {
      const sessionId = await runningSession();
      const probe = pauseEngine(['B', 'C']);

      const pending = sessionManager.pause(sessionId, 1);
      await vi.advanceTimersByTimeAsync(100);
      const answer = await pending;

      expect(probe.reported()).toEqual(['B', 'C']);
      expect(answer.state).toBe(SessionState.PAUSED);
      expectChangedTwice(answer.data as Record<string, any>);
      expect(answer.data?.stopReason).toBe('breakpoint');
      expect(answer.data?.message).toBe('Paused');
    });
  });

  describe('start_debugging', () => {
    async function launchStoppingAtA(then: Array<'B' | 'C'>) {
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      let stopShown = false;
      const probe = engine(() => stopShown, then);
      const started = sessionManager.startDebugging(session.id, 'app.py', [], { stopOnEntry: false });
      // The program reaches a breakpoint inside the launch hold.
      await vi.advanceTimersByTimeAsync(50);
      stopShown = true;
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      await vi.advanceTimersByTimeAsync(2000);
      return { answer: await started, probe };
    }

    it('changed once: the location and the reason are the same stop\'s', async () => {
      const { answer, probe } = await launchStoppingAtA(['B']);

      expect(probe.reported()).toEqual(['B']);
      expect(answer.state).toBe(SessionState.PAUSED);
      expectDescribes(answer.data as Record<string, any>, 'B', 'reason');
    });

    it('changed twice: the current stop, no landing, and the sentence', async () => {
      const { answer, probe } = await launchStoppingAtA(['B', 'C']);

      expect(probe.reported()).toEqual(['B', 'C']);
      expect(answer.state).toBe(SessionState.PAUSED);
      expectChangedTwice(answer.data as Record<string, any>);
      expect((answer.data as Record<string, any>).reason).toBe('breakpoint');
    });
  });
});
