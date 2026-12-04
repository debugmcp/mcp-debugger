/**
 * The routes by which one answer could mix two stops, beyond the landing's
 * stack read (tracking issue #1362, stage "stop record"; issue #1348). The
 * stop changes because the engine reports it from inside a read the answer
 * makes, never by timing:
 *
 * - other reads of the same answer: the snapshot's locals read (`variables`),
 *   the resolver's sibling scan for a pause (`threads`), the launch's
 *   breakpoint re-send (`setBreakpoints`), and the exceptionInfo enrichment
 *   that merges into a stop record after the stop is shown;
 * - other handles on the same stop: a child's stop read through its root's
 *   launch answer (`pausedChild`), the tree-aware wait's choice of a
 *   descendant, and a hidden stop (the entry stop the core resumes unseen)
 *   that lands during a read and is gone when it ends.
 *
 * Mock proxy, fake timers. Stop A is a breakpoint on thread 1 at main:11;
 * stop B an exception on thread 2 at callee:50.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { DartAdapterPolicy, DebugLanguage, MockAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { createMockDependencies, overridePolicy } from './session-manager-test-utils.js';
import type { MockProxyManager } from '../../../test-utils/mocks/mock-proxy-manager.js';

const FRAME_A = { id: 1, name: 'main', source: { path: '/w/app.py' }, line: 11, column: 0 };
const FRAME_B = { id: 2, name: 'callee', source: { path: '/w/app.py' }, line: 50, column: 0 };
/** A frame the debugger has no source for: no program code. */
const FRAME_IDLE = { id: 3, name: 'idle', line: 0, column: 0 };
const FRAME_WORKER = { id: 4, name: 'worker', source: { path: '/w/app.py' }, line: 30, column: 0 };

const report = (reportId: string, pid = 4242) => ({
  reportId,
  targetId: String(pid),
  name: `Subprocess ${pid}`,
  configuration: { type: 'python', subProcessId: pid }
});

describe('Stop pins: the routes beyond the landing read', () => {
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

  const stopB = (proxy: MockProxyManager) =>
    proxy.simulateStopped(2, 'exception', { reason: 'exception', threadId: 2, description: 'B: ValueError' });

  /**
   * An engine whose stacks, scopes and locals are those of the stop current
   * when each request arrives; stop B is reported from inside the first
   * request of `command` made while `armed()` says so. `extra` answers the
   * other commands a case needs.
   */
  function engineChangingIn(
    proxy: MockProxyManager,
    command: string,
    armed: () => boolean = () => true,
    extra?: (name: string) => unknown
  ) {
    let current: 'A' | 'B' = 'A';
    let fired = false;
    proxy.setDapRequestHandler(async (name: string) => {
      const answered = extra?.(name);
      if (answered !== undefined) return answered;
      const at = current;
      if (name === command && !fired && armed()) {
        fired = true;
        current = 'B';
        stopB(proxy);
      }
      switch (name) {
        case 'stackTrace':
          return { success: true, body: { stackFrames: [at === 'A' ? FRAME_A : FRAME_B] } };
        case 'scopes':
          return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: at === 'A' ? 100 : 200, expensive: false }] } };
        case 'variables':
          return { success: true, body: { variables: [{ name: 'who', value: `'${at}'`, type: 'str', variablesReference: 0 }] } };
        case 'threads':
          return { success: true, body: { threads: [{ id: 1, name: 'main' }, { id: 2, name: 'worker' }] } };
        case 'setBreakpoints':
          return { success: true, body: { breakpoints: [{ id: 1, verified: true, line: 11 }] } };
        default:
          return { success: true };
      }
    });
    return { fired: () => fired };
  }

  it('wait_for_stop: a stop that lands during the snapshot\'s locals read is read again whole, its locals included', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    const probe = engineChangingIn(proxy, 'variables');

    const answer = await sessionManager.waitForStop(sessionId, 2000);

    expect(probe.fired()).toBe(true);
    expect(answer.data?.lastStop).toMatchObject({ reason: 'exception', threadId: 2 });
    expect(answer.data?.location).toMatchObject({ line: 50 });
    expect(answer.data?.snapshot?.frames?.[0]).toMatchObject({ line: 50 });
    expect(answer.data?.snapshot?.locals).toEqual({ who: "'B'" });
  });

  it('wait_for_stop: a stop that lands during the landing\'s short settle, before its stack request, is the one described', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    await vi.advanceTimersByTimeAsync(20);
    let current: 'A' | 'B' = 'A';
    proxy.setDapRequestHandler(async (name: string) => {
      switch (name) {
        case 'stackTrace':
          return { success: true, body: { stackFrames: [current === 'A' ? FRAME_A : FRAME_B] } };
        case 'scopes':
          return { success: true, body: { scopes: [] } };
        default:
          return { success: true };
      }
    });

    const owner = sessionManager as unknown as { getStackTraceDetailed: (...args: unknown[]) => Promise<unknown> };
    const stackRead = vi.spyOn(owner, 'getStackTraceDetailed');
    const schedule = globalThis.setTimeout;
    let changed = false;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
      const atSettle = !changed && (new Error().stack ?? '').includes('describeStopLocation');
      if (atSettle) changed = true;
      return schedule(atSettle ? (() => { current = 'B'; stopB(proxy); (callback as () => void)(); }) : callback, ms, ...args);
    });
    const pending = sessionManager.waitForStop(sessionId, 2000);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    timer.mockRestore();
    expect(changed).toBe(true);
    expect(stackRead).toHaveBeenCalledTimes(1);

    expect(answer.data?.lastStop).toMatchObject({ reason: 'exception', threadId: 2 });
    expect(answer.data?.location).toMatchObject({ line: 50 });
    expect(answer.data?.snapshot?.frames?.[0]).toMatchObject({ line: 50 });
  });

  it('wait_for_stop: a stop that lands while the wait settles in-flight child releases is read again whole', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    await vi.advanceTimersByTimeAsync(20);
    let current: 'A' | 'B' = 'A';
    proxy.setDapRequestHandler(async (name: string) => {
      switch (name) {
        case 'stackTrace':
          return { success: true, body: { stackFrames: [current === 'A' ? FRAME_A : FRAME_B] } };
        case 'scopes':
          return { success: true, body: { scopes: [] } };
        default:
          return { success: true };
      }
    });
    // A child release still in flight (issue #1221): the wait settles it after
    // its reads, and B lands while it does.
    const session = sessionManager.getSession(sessionId)!;
    let releaseStarted = false;
    const release = new Promise<void>((resolve) => {
      setTimeout(() => {
        releaseStarted = true;
        current = 'B';
        stopB(proxy);
        resolve();
      }, 30);
    });
    session.run.inFlightChildReleases = new Set([release]);

    const pending = sessionManager.waitForStop(sessionId, 2000);
    await vi.advanceTimersByTimeAsync(200);
    const answer = await pending;

    expect(releaseStarted).toBe(true);
    expect(answer.data?.lastStop).toMatchObject({ reason: 'exception', threadId: 2 });
    expect(answer.data?.location).toMatchObject({ line: 50 });
  });

  it('step_over: a stop that lands during the step snapshot\'s locals read is read again whole, the step answer\'s fields included', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    await vi.advanceTimersByTimeAsync(20);
    let stepSent = false;
    const probe = engineChangingIn(proxy, 'variables', () => stepSent, (name) => {
      if (name !== 'next') return undefined;
      stepSent = true;
      process.nextTick(() => proxy.simulateStopped(1, 'step', { reason: 'step', threadId: 1 }));
      return { success: true };
    });

    const pending = sessionManager.stepOver(sessionId);
    await vi.advanceTimersByTimeAsync(200);
    const answer = await pending;

    expect(probe.fired()).toBe(true);
    expect(answer.success).toBe(true);
    expect(answer.data?.stopReason).toBe('exception');
    expect(answer.data?.location).toMatchObject({ line: 50 });
    expect(answer.data?.snapshot?.frames?.[0]).toMatchObject({ line: 50 });
    expect(answer.data?.snapshot?.locals).toEqual({ who: "'B'" });
  });

  it('pause_execution: a stop that lands during the resolver\'s sibling scan is not adopted, and the answer is read again for it', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    let pauseSent = false;
    let current: 'A' | 'B' = 'A';
    proxy.setDapRequestHandler(async (name: string, args?: { threadId?: number }) => {
      switch (name) {
        case 'pause':
          pauseSent = true;
          process.nextTick(() => proxy.simulateStopped(1, 'pause', { reason: 'pause', threadId: 1 }));
          return { success: true };
        case 'threads':
          if (pauseSent && current === 'A') {
            current = 'B';
            stopB(proxy);
          }
          return { success: true, body: { threads: [{ id: 1, name: 'main' }, { id: 2, name: 'worker' }] } };
        case 'stackTrace':
          if (args?.threadId === 1) return { success: true, body: { stackFrames: [FRAME_IDLE] } };
          return { success: true, body: { stackFrames: [current === 'A' ? FRAME_WORKER : FRAME_B] } };
        case 'scopes':
          return { success: true, body: { scopes: [] } };
        default:
          return { success: true };
      }
    });

    const pending = sessionManager.pause(sessionId, 1);
    await vi.advanceTimersByTimeAsync(200);
    const answer = await pending;

    expect(current).toBe('B');
    expect(answer.state).toBe(SessionState.PAUSED);
    // The pause's own stop (A) was never adopted onto thread 2's worker frame
    // under B: the answer is B's, landing and reason both.
    expect(answer.data?.stopReason).toBe('exception');
    expect(answer.data?.location).toMatchObject({ line: 50 });
    expect(JSON.stringify(answer.data)).not.toContain('worker');
  });

  it('start_debugging: a stop during breakpoint re-send leaves the retry available for a replacement during landing', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    await sessionManager.setBreakpoint(session.id, { file: '/w/app.py', line: 11 });
    const proxy = dependencies.mockProxyManager;
    let stopShown = false;
    let third = false, landingReads = 0;
    const probe = engineChangingIn(proxy, 'setBreakpoints', () => stopShown, (command) => {
      if (command === 'scopes' && third) return { success: true, body: { scopes: [] } };
      if (command !== 'stackTrace' || !probe.fired()) return undefined;
      landingReads++;
      if (!third) { third = true; proxy.simulateStopped(3, 'breakpoint', { reason: 'breakpoint', threadId: 3 }); return { success: true, body: { stackFrames: [FRAME_B] } }; }
      return { success: true, body: { stackFrames: [FRAME_WORKER] } };
    });
    const started = sessionManager.startDebugging(session.id, 'app.py', [], { stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(50);
    stopShown = true;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    const answer = await started;

    expect(probe.fired()).toBe(true);
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.reason).toBe('breakpoint');
    expect(landingReads).toBe(2);
    expect(answer.data?.location).toMatchObject({ line: 30 });
  });

  it('the exceptionInfo of one stop is never merged into the next stop\'s record, nor carried by its answer', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    proxy.simulateEvent('adapter-capabilities', { supportsExceptionInfoRequest: true });
    let answerA: ((value: unknown) => void) | undefined;
    let current: 'A' | 'B' = 'A';
    proxy.setDapRequestHandler(async (name: string, args?: { threadId?: number }) => {
      switch (name) {
        case 'exceptionInfo':
          if (args?.threadId === 1) {
            // A's enrichment is held until stop B is current.
            return new Promise((resolve) => { answerA = resolve; });
          }
          return { success: true, body: { exceptionId: 'ValueError', breakMode: 'always', description: 'B details' } };
        case 'stackTrace':
          return { success: true, body: { stackFrames: [current === 'A' ? FRAME_A : FRAME_B] } };
        case 'scopes':
          return { success: true, body: { scopes: [] } };
        default:
          return { success: true };
      }
    });

    proxy.simulateStopped(1, 'exception', { reason: 'exception', threadId: 1, description: 'A: KeyError' });
    await vi.advanceTimersByTimeAsync(5);
    expect(answerA).toBeDefined();
    current = 'B';
    stopB(proxy);
    await vi.advanceTimersByTimeAsync(5);
    answerA!({ success: true, body: { exceptionId: 'KeyError', breakMode: 'always', description: 'A details' } });
    await vi.advanceTimersByTimeAsync(5);

    const answer = await sessionManager.waitForStop(sessionId, 2000);
    expect(answer.data?.lastStop).toMatchObject({ reason: 'exception', threadId: 2, description: 'B: ValueError' });
    expect(answer.data?.lastStop?.exceptionInfo).toMatchObject({ exceptionId: 'ValueError', description: 'B details' });
    expect(JSON.stringify(answer.data)).not.toContain('A details');
  });

  it('a hidden stop that lands during a read, after a resume, is never shown, and the pinned stop is not mixed with it', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    await vi.advanceTimersByTimeAsync(20);
    let fired = false;
    let stackReads = 0;
    const commandReadFrame = () => ++stackReads === 1 ? FRAME_A : FRAME_B;
    proxy.setDapRequestHandler(async (name: string) => {
      if (name === 'stackTrace' && !fired) {
        fired = true;
        // Another caller resumes the program, and the engine then reports an
        // entry stop, which the core resumes without showing it.
        void sessionManager.continue(sessionId);
        proxy.simulateStopped(1, 'entry', { reason: 'entry', threadId: 1 });
        stopB(proxy);
      }
      switch (name) {
        case 'stackTrace':
          return { success: true, body: { stackFrames: [commandReadFrame()] } };
        case 'scopes':
          return { success: true, body: { scopes: [] } };
        default:
          return { success: true };
      }
    });

    const answer = await sessionManager.waitForStop(sessionId, 200);

    expect(fired).toBe(true);
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.lastStop).toMatchObject({ reason: 'exception', threadId: 2 });
    expect(answer.data?.location).toMatchObject({ line: 50 });
    expect(answer.data?.snapshot?.frames?.[0]).toMatchObject({ line: 50 });
    expect(JSON.stringify(answer.data)).not.toContain('entry');
  });

  it('step_into: an origin read during which the program stopped somewhere else is not the step\'s origin', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    await vi.advanceTimersByTimeAsync(20);
    const FRAME_MAIN_12 = { ...FRAME_A, line: 12 };
    let originReads = 0;
    let stepSent = false;
    proxy.setDapRequestHandler(async (name: string) => {
      switch (name) {
        case 'stackTrace':
          if (stepSent) return { success: true, body: { stackFrames: [FRAME_MAIN_12] } };
          originReads += 1;
          if (originReads === 1) {
            // The program stops in callee (thread 1) while A's stack is read.
            proxy.simulateStopped(1, 'exception', { reason: 'exception', threadId: 1, description: 'B: ValueError' });
            return { success: true, body: { stackFrames: [FRAME_A] } };
          }
          return { success: true, body: { stackFrames: [{ ...FRAME_B }, FRAME_A] } };
        case 'stepIn':
          stepSent = true;
          process.nextTick(() => proxy.simulateStopped(1, 'step', { reason: 'step', threadId: 1 }));
          return { success: true };
        case 'scopes':
          return { success: true, body: { scopes: [] } };
        default:
          return { success: true };
      }
    });

    const pending = sessionManager.stepInto(sessionId);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;

    expect(originReads).toBe(1);
    expect(answer.success).toBe(true);
    expect(answer.data?.location).toMatchObject({ line: 12 });
    // A's frames, read before the step was sent from B, are not compared with
    // the landing: no claim about the depth the step started from.
    expect(answer.data?.note ?? '').not.toContain('same visible call-stack depth');
  });

  describe('the answers of a restart and a reload in place', () => {
    /** Both policy lookups: the facade's (the launcher and the live-update controller read it) and the store's (the core's). */
    function usePolicy(overrides: Partial<AdapterPolicy>) {
      overridePolicy(sessionManager, overrides);
      vi.spyOn(sessionManager as unknown as { selectPolicy: (l: string) => AdapterPolicy }, 'selectPolicy')
        .mockReturnValue({ ...MockAdapterPolicy, ...overrides } as AdapterPolicy);
    }

    it('restart_debugging as a hot restart: the stop the re-run lands on is described whole when it changes under the read', async () => {
      usePolicy({ restartViaDapRequest: true });
      const sessionId = await runningSession();
      const proxy = dependencies.mockProxyManager;
      proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      await vi.advanceTimersByTimeAsync(20);
      proxy.emit('adapter-capabilities', { supportsRestartRequest: true });
      let restarted = false;
      const probe = engineChangingIn(proxy, 'stackTrace', () => restarted, (name) => {
        if (name !== 'restart') return undefined;
        restarted = true;
        return { success: true };
      });

      const pending = sessionManager.restartDebugging(sessionId);
      await vi.advanceTimersByTimeAsync(20);
      expect(restarted).toBe(true);
      // The re-run program reaches its breakpoint (A), and B lands during A's read.
      proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      await vi.advanceTimersByTimeAsync(2000);
      const answer = await pending;

      expect(probe.fired()).toBe(true);
      expect(answer.state).toBe(SessionState.PAUSED);
      const data = answer.data as Record<string, any>;
      expect(data.hotRestart).toBe(true);
      expect(data.reason).toBe('exception');
      expect(data.location).toMatchObject({ line: 50 });
      expect(data.snapshot?.frames?.[0]).toMatchObject({ line: 50 });
    });

    it('hot_reload: the stop the reassemble lands on is described whole when it changes under the read', async () => {
      usePolicy({ liveUpdate: DartAdapterPolicy.liveUpdate });
      const sessionId = await runningSession();
      const proxy = dependencies.mockProxyManager;
      proxy.emit('dap-event', 'flutter.appStart', { launchMode: 'run', supportsRestart: true });
      proxy.emit('dap-event', 'flutter.appStarted', {});
      let reloading = false;
      const probe = engineChangingIn(proxy, 'stackTrace', () => reloading, (name) => {
        if (name !== 'hotReload') return undefined;
        reloading = true;
        // Measured on web: the response waits for the paused isolate to resume.
        return new Promise((resolve) => setTimeout(() => resolve({ success: true, body: {} }), 60_000));
      });

      const pending = sessionManager.hotReload(sessionId, {});
      await vi.advanceTimersByTimeAsync(50);
      proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      await vi.advanceTimersByTimeAsync(200);
      const answer = await pending;

      expect(probe.fired()).toBe(true);
      expect(answer.success).toBe(true);
      expect(answer.state).toBe(SessionState.PAUSED);
      const data = answer as unknown as Record<string, any>;
      expect(data.reason).toBe('exception');
      expect(data.location).toMatchObject({ line: 50 });
      await vi.runAllTimersAsync();
    });
  });

  describe('a child\'s stop', () => {
    function childEngine(view: MockProxyManager, armed: () => boolean) {
      let current: 'A' | 'B' = 'A';
      let fired = false;
      view.setDapRequestHandler(async (name: string) => {
        const at = current;
        if (name === 'stackTrace' && !fired && armed()) {
          fired = true;
          current = 'B';
          stopB(view);
        }
        switch (name) {
          case 'stackTrace':
            return { success: true, body: { stackFrames: [at === 'A' ? FRAME_A : FRAME_B] } };
          case 'scopes':
            return { success: true, body: { scopes: [] } };
          default:
            return { success: true, body: {} };
        }
      });
      return { fired: () => fired };
    }

    it('read through its root\'s launch answer (pausedChild) describes one stop', async () => {
      const root = await sessionManager.createSession({ language: DebugLanguage.MOCK });
      const starting = sessionManager.startDebugging(root.id, '/w/parent.py');
      await vi.advanceTimersByTimeAsync(20);
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-paused', 5151));
      await vi.advanceTimersByTimeAsync(10);
      const child = sessionManager.getAllSessions().find((s) => s.parentSessionId === root.id)!;
      const view = dependencies.mockProxyManager.childViews.get(child.id)!;
      let stopped = false;
      const probe = childEngine(view, () => stopped);
      stopped = true;
      view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
      await vi.runAllTimersAsync();
      const started = await starting;

      expect(probe.fired()).toBe(true);
      expect(started.state).toBe(SessionState.RUNNING);
      expect(started.data?.pausedChild).toMatchObject({ sessionId: child.id, reason: 'exception', location: { line: 50 } });
      expect(started.data?.message).toContain('is already paused (exception) at /w/app.py:50');
    });

    it('chosen by the tree-aware wait describes one stop', async () => {
      const root = await sessionManager.createSession({ language: DebugLanguage.MOCK });
      const started = sessionManager.startDebugging(root.id, 'test.py');
      await vi.runAllTimersAsync();
      await started;
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r1', 4242));
      await vi.runAllTimersAsync();
      const child = sessionManager.getAllSessions().find((s) => s.parentSessionId === root.id)!;
      const view = dependencies.mockProxyManager.childViews.get(child.id)!;
      const probe = childEngine(view, () => true);
      view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });

      const answer = await sessionManager.waitForStop(root.id, 2000);

      expect(probe.fired()).toBe(true);
      expect(answer.data?.sessionId).toBe(child.id);
      expect(answer.data?.lastStop).toMatchObject({ reason: 'exception', threadId: 2 });
      expect(answer.data?.location).toMatchObject({ line: 50 });
    });
  });
});
