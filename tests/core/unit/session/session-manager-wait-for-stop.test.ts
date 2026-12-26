/**
 * SessionManager.waitForStop (issue #849): block until the session next pauses
 * or ends, bounded by the caller's timeout, and answer from the session as it
 * is when the wait settles.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { DebugLanguage, SessionState, JsDebugAdapterPolicy } from '@debugmcp/shared';
import { createMockDependencies, overridePolicy } from './session-manager-test-utils.js';
import { stopOrder } from '../../../../src/proxy/stop-order.js';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';
import { SessionNotFoundError } from '../../../../src/errors/debug-errors.js';
import type { DebugResult, WaitForStopResultData } from '../../../../src/session/session-manager-core.js';
import { internals } from '../../../test-utils/helpers/operations-internals.js';
import { setSessionStateForTest } from '../../../test-utils/helpers/session-state.js';

describe('SessionManager - waitForStop (issue #849)', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;

  beforeEach(() => {
    // shouldAdvanceTime keeps the cases that await a wait directly moving (the
    // 10 ms settle before a stop is read), but it also lets real time leak into
    // the fake clock: a case that asserts "not yet" 1 ms before its deadline
    // fails on a loaded runner (issue #890). The timeout cases therefore assert
    // well inside their window and then advance well past it.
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

  /** A launched session whose program is running: nothing has stopped it. */
  async function runningSession(): Promise<string> {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    const started = sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect((await started).state).toBe(SessionState.RUNNING);
    return session.id;
  }

  /**
   * Past the short settle a stop is given before its stack is read (the same
   * 10 ms a step or a pause allows), so the answer has been assembled.
   */
  const afterStop = () => vi.advanceTimersByTimeAsync(20);

  /** Start a wait and expose whether it has answered yet. */
  function track(pending: Promise<DebugResult<WaitForStopResultData>>) {
    let result: DebugResult<WaitForStopResultData> | undefined;
    void pending.then((settled) => { result = settled; });
    return { result: () => result };
  }

  it('refuses a session that was never started', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });

    const result = await sessionManager.waitForStop(session.id);

    expect(result.success).toBe(false);
    expect(result.state).toBe(SessionState.CREATED);
    expect(result.error).toMatch(/has not been started/);
    expect(result.error).toMatch(/start_debugging/);
  });

  it('answers at once with the current stop when the session is already paused', async () => {
    const sessionId = await runningSession();
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

    const result = await sessionManager.waitForStop(sessionId);

    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 1 });
    expect(result.data?.location).toMatchObject({ file: 'test.py', line: 10 });
    expect(result.data?.pending).toBeUndefined();
    expect(result.data?.message).toMatch(/breakpoint/);
  });

  it('resolves with the stop that arrives while it waits', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));
    await vi.advanceTimersByTimeAsync(50);
    expect(wait.result()).toBeUndefined();

    dependencies.mockProxyManager.simulateStopped(1, 'exception', { reason: 'exception', description: 'ValueError: boom', threadId: 1 });
    await afterStop();

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(wait.result()?.data?.lastStop).toMatchObject({ reason: 'exception', description: 'ValueError: boom' });
  });

  it('does not report an entry stop the core auto-continues', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    // stopOnEntry is false: the core resumes an 'entry' stop itself.
    dependencies.mockProxyManager.simulateStopped(1, 'entry');
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.RUNNING);
    expect(wait.result()).toBeUndefined();

    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();
    expect(wait.result()?.data?.lastStop).toMatchObject({ reason: 'breakpoint' });
  });

  it('does not report an auto-continued entry stop while held breakpoint requests are still going out (issue #1146)', async () => {
    // A caller's resume waits for breakpoint requests that were held for a
    // pause. The core's own resume of a stop nobody was shown does not: it
    // must happen inside the stop's own call stack, or this wait sees the stop.
    const sessionId = await runningSession();
    vi.spyOn(internals(sessionManager).breakpoints, 'heldInFlight').mockReturnValue(new Promise<void>(() => undefined));
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    dependencies.mockProxyManager.simulateStopped(1, 'entry');
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.RUNNING);
    expect(wait.result()).toBeUndefined();
  });

  it('answers pending when its timeout passes with the program still running', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 2_000));

    await vi.advanceTimersByTimeAsync(1_000);
    expect(wait.result()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.RUNNING });
    expect(wait.result()?.data?.pending).toBe(true);
    expect(wait.result()?.data?.message).toMatch(/still running after 2s/);
    expect(wait.result()?.data?.message).toMatch(/wait_for_stop/);
    // Nothing is armed here, so no pause is promised.
    expect(wait.result()?.data?.message).toMatch(/no breakpoint or caught-exception filter is armed/);
    expect(wait.result()?.data?.message).not.toMatch(/stays? armed/);
    expect(wait.result()?.data?.lastStop).toBeUndefined();
  });

  it('puts the child-only attach explanation in the pending message (#1288)', async () => {
    const sessionId = await runningSession();
    await sessionManager.setBreakpoint(sessionId, { file: 'test.py', line: 5 });
    const session = sessionManager.getSession(sessionId)!;
    // The transformed run fact is enough; core never selects a language.
    session.run.attachMode = true;
    session.run.childDebuggingOptedOut = 'adapter-default';
    dependencies.mockProxyManager.simulateStopped(1, 'pause');
    await afterStop();
    await sessionManager.continue(sessionId);
    expect(session.run.breakpointStopOccurred).toBeUndefined();
    const wait = track(sessionManager.waitForStop(sessionId, 2_000));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wait.result()?.data?.pending).toBe(true);
    expect(wait.result()?.data?.message).toContain("If a breakpoint's code runs only in a process the target starts");
    expect(wait.result()?.data?.note).toBeUndefined();
    expect(wait.result()?.data?.message).toContain('attach_to_process description');
  });

  it('withholds the clause while initialization is pending (#1288)', async () => {
    const sessionId = await runningSession();
    await sessionManager.setBreakpoint(sessionId, { file: 'test.py', line: 5 });
    const session = sessionManager.getSession(sessionId)!;
    session.run.attachMode = true;
    session.run.childDebuggingOptedOut = 'adapter-default';
    setSessionStateForTest(session, SessionState.INITIALIZING);
    const spy = vi.spyOn(ErrorMessages, 'waitForStopPending');
    try {
      const wait = track(sessionManager.waitForStop(sessionId, 2_000));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(wait.result()?.data?.pending).toBe(true);
      expect(wait.result()?.data?.message).not.toContain("If a breakpoint's code");
      expect(spy.mock.calls.at(-1)?.[2]?.attachBreakpointClause).toBeUndefined();
    } finally { spy.mockRestore(); }
  });

  it('records a breakpoint-family stop from the normalized reason, not raw pause (#1288)', async () => {
    const sessionId = await runningSession();
    await sessionManager.setBreakpoint(sessionId, { file: 'test.py', line: 5 });
    const session = sessionManager.getSession(sessionId)!;
    session.run.attachMode = true;
    session.run.childDebuggingOptedOut = 'adapter-default';
    overridePolicy(sessionManager, { normalizeStopReason: JsDebugAdapterPolicy.normalizeStopReason });
    dependencies.mockProxyManager.simulateStopped(1, 'pause', {
      reason: 'pause', threadId: 1, description: 'debugger statement'
    });
    await afterStop();
    expect(session.lastStop).toMatchObject({ reason: 'breakpoint', rawReason: 'pause' });
    expect(session.run.breakpointStopOccurred).toBe(true);
    await sessionManager.continue(sessionId);
    const wait = track(sessionManager.waitForStop(sessionId, 2_000));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wait.result()?.data?.pending).toBe(true);
    expect(wait.result()?.data?.message).not.toContain("If a breakpoint's code");
  });

  it.each(['breakpoint', 'function breakpoint', 'data breakpoint', 'instruction breakpoint'])('remembers a %s hit after a step and resume (#1288)', async reason => {
    const sessionId = await runningSession();
    await sessionManager.setBreakpoint(sessionId, { file: 'test.py', line: 5 });
    const session = sessionManager.getSession(sessionId)!;
    session.run.attachMode = true;
    session.run.childDebuggingOptedOut = 'adapter-default';
    // Already verified breakpoints do not acquire verifiedBy: hit.
    for (const bp of session.breakpoints.values()) { bp.verified = true; bp.verifiedBy = 'adapter'; }
    dependencies.mockProxyManager.simulateStopped(1, reason);
    await afterStop();
    const step = sessionManager.stepOver(sessionId);
    await afterStop();
    dependencies.mockProxyManager.simulateStopped(1, 'step');
    await afterStop();
    await step;
    expect(session.lastStop?.reason).toBe('step');
    expect(session.run.breakpointStopOccurred).toBe(true);
    await sessionManager.continue(sessionId);
    const wait = track(sessionManager.waitForStop(sessionId, 2_000));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wait.result()?.data?.pending).toBe(true);
    expect(wait.result()?.data?.message).not.toContain("If a breakpoint's code");
    // A new run resets hit history.
    const restarted = sessionManager.startDebugging(sessionId, 'test.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    await restarted;
    expect(session.run.breakpointStopOccurred).toBeUndefined();
  });

  it('names what is armed when its timeout passes with a breakpoint not yet reached', async () => {
    const sessionId = await runningSession();
    await sessionManager.setBreakpoint(sessionId, { file: 'test.py', line: 5 });
    const wait = track(sessionManager.waitForStop(sessionId, 2_000));

    await vi.advanceTimersByTimeAsync(2_000);

    expect(wait.result()?.data?.pending).toBe(true);
    expect(wait.result()?.data?.message).toMatch(/without reaching 1 breakpoint\(s\)/);
    expect(wait.result()?.data?.message).toMatch(/Nothing was cancelled/);
    expect(wait.result()?.data?.message).toMatch(/stays armed/);
  });

  it('names an in-flight step and its age when wait_for_stop times out with a breakpoint armed, and clears it once a stop lands (issue #1178)', async () => {
    const sessionId = await runningSession();
    await sessionManager.setBreakpoint(sessionId, { file: 'test.py', line: 9 });
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();

    // Dispatch a step_out whose engine never sends `stopped`.
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockResolvedValue({ success: true });
    const stepPromise = sessionManager.stepOut(sessionId);
    await vi.advanceTimersByTimeAsync(5_000);
    const pendingStep = await stepPromise;
    expect(pendingStep.data?.pending).toBe(true);

    // Wait 15s more: total elapsed since step_out is ~20s.
    const wait = track(sessionManager.waitForStop(sessionId, 15_000));
    await vi.advanceTimersByTimeAsync(15_000);

    expect(wait.result()?.data?.pending).toBe(true);
    expect(wait.result()?.data?.message).toContain('without reaching 1 breakpoint(s); a step_out sent 20s ago has not paused');
    expect(wait.result()?.data?.message).toContain('docs/KNOWN_ISSUES.md');

    // Once a stop arrives, `inFlightStep` is cleared and the provenance of the delayed step is preserved (#1180).
    dependencies.mockProxyManager.simulateStopped(1, 'step');
    await afterStop();
    expect(sessionManager.getSession(sessionId)?.inFlightStep).toBeUndefined();
  });

  it.each(['exited', 'terminated', 'adapter exit'] as const)(
    'clears a pending step when %s ends the session after the grace window',
    async (ending) => {
      const sessionId = await runningSession();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
      await afterStop();
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockResolvedValue({ success: true });
      const step = sessionManager.stepInto(sessionId);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await step).data?.pending).toBe(true);
      expect(sessionManager.getSession(sessionId)?.inFlightStep?.kind).toBe('step_into');

      // The step's temporary listeners are gone: the core must clear its record.
      if (ending === 'exited') {
        dependencies.mockProxyManager.simulateExited(0);
      } else if (ending === 'terminated') {
        dependencies.mockProxyManager.emit('terminated');
      } else {
        dependencies.mockProxyManager.simulateExit(1);
      }

      const result = await sessionManager.waitForStop(sessionId);
      expect(result.state).toBe(ending === 'adapter exit' ? SessionState.ERROR : SessionState.STOPPED);
      expect(result.data?.pending).toBeUndefined();
      expect(result.data?.message).not.toContain('has not paused');
      expect(sessionManager.getSession(sessionId)?.inFlightStep).toBeUndefined();
    }
  );

  it.each([false, true])('uses the saved origin to explain a delayed step_out landing in the same function, continued=%s', async continued => {
    const sessionId = await runningSession();
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();
    const originalRequest = dependencies.mockProxyManager.sendDapRequest.bind(dependencies.mockProxyManager);
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation((command, args) => {
      if (command === 'stepOut') return Promise.resolve({ success: true });
      if (command === 'stackTrace') {
        return Promise.resolve({
          success: true,
          body: {
            stackFrames: [
              { id: 1, name: 'callback', source: { path: '/app/callback.py' }, line: 3, column: 1 },
              { id: 2, name: 'main', source: { path: '/app/callback.py' }, line: 9, column: 1 }
            ],
            totalFrames: 2
          }
        });
      }
      return originalRequest(command, args);
    });
    const step = sessionManager.stepOut(sessionId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await step).data?.pending).toBe(true);
    if (continued) stopOrder(dependencies.mockProxyManager).observe('continued', { threadId: 1, allThreadsContinued: true });

    const wait = track(sessionManager.waitForStop(sessionId, 10_000));
    dependencies.mockProxyManager.simulateStopped(1, 'step');
    await afterStop();

    expect(wait.result()?.state).toBe(SessionState.PAUSED);
    expect(wait.result()?.data?.note).toContain(
      "The stop is in 'callback' at the same visible call-stack depth as before step_out (the same call, or another call of 'callback')."
    );
    expect(wait.result()?.data?.location).toMatchObject({ file: '/app/callback.py', line: 3 });
    expect(sessionManager.getSession(sessionId)?.inFlightStep).toBeUndefined();
  });

  it('delivers the step_into filter hint once when wait_for_stop collects a delayed step_into, and not when it entered a callee (#1328)', async () => {
    const sessionId = await runningSession();
    const policyOwner = sessionManager as unknown as { selectPolicy: (language: string) => Record<string, unknown> };
    const baseSelect = policyOwner.selectPolicy.bind(sessionManager);
    vi.spyOn(policyOwner, 'selectPolicy').mockImplementation((language: string) => ({
      ...baseSelect(language),
      isInternalFrame: (frame: { file?: string }) => (frame.file ?? '').startsWith('/internal/'),
      filterStackFrames: (frames: Array<{ file?: string }>, includeInternals: boolean) =>
        includeInternals ? frames : frames.filter((f) => !(f.file ?? '').startsWith('/internal/')),
      describeStepInFilter: () => 'Delayed step filter hint.'
    }));

    let landingFrames = [
      { id: 1, name: 'callee', source: { path: '/app/work.py' }, line: 2, column: 1 },
      { id: 2, name: 'work', source: { path: '/app/work.py' }, line: 10, column: 1 }
    ];
    let originFrames = [
      { id: 2, name: 'work', source: { path: '/app/work.py' }, line: 10, column: 1 }
    ];
    let useLanding = false;
    const originalRequest = dependencies.mockProxyManager.sendDapRequest.bind(dependencies.mockProxyManager);
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation((command: string, args?: unknown) => {
      if (command === 'stepIn') return new Promise<never>(() => {});
      if (command === 'stackTrace') {
        const frames = useLanding ? landingFrames : originFrames;
        return Promise.resolve({ success: true, body: { stackFrames: frames, totalFrames: frames.length } });
      }
      return originalRequest(command, args);
    });

    // 1. Delayed step_into that enters a callee: provenanceNote is undefined and the hint is NOT consumed.
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();
    const stepIntoCallee = sessionManager.stepInto(sessionId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await stepIntoCallee).data?.pending).toBe(true);
    expect(sessionManager.getSession(sessionId)?.run.deliveredStepFilterHints).toBeUndefined();

    useLanding = true;
    const waitCallee = track(sessionManager.waitForStop(sessionId, 10_000));
    dependencies.mockProxyManager.simulateStopped(1, 'step');
    await afterStop();
    expect(waitCallee.result()?.data?.note).toBeUndefined();
    expect(sessionManager.getSession(sessionId)?.run.deliveredStepFilterHints).toBeUndefined();

    // 2. Delayed step_into that stops at the same visible depth (with an internal top frame kept by #672 so landing.note is also present):
    //    first wait_for_stop appends the hint; a second wait_for_stop on the same stop gets only the positional sentence.
    originFrames = [
      { id: 0, name: '_internal', source: { path: '/internal/lib.py' }, line: 1, column: 1 },
      { id: 2, name: 'work', source: { path: '/app/work.py' }, line: 11, column: 1 }
    ];
    landingFrames = [
      { id: 0, name: '_internal', source: { path: '/internal/lib.py' }, line: 2, column: 1 },
      { id: 2, name: 'work', source: { path: '/app/work.py' }, line: 11, column: 1 }
    ];
    useLanding = false;
    const stepSameDepth = sessionManager.stepInto(sessionId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await stepSameDepth).data?.pending).toBe(true);
    expect(sessionManager.getSession(sessionId)?.run.deliveredStepFilterHints).toBeUndefined();

    useLanding = true;
    const firstWait = track(sessionManager.waitForStop(sessionId, 10_000));
    dependencies.mockProxyManager.simulateStopped(1, 'step');
    await afterStop();
    expect(firstWait.result()?.data?.note).toContain('Paused inside an internal frame');
    expect(firstWait.result()?.data?.note).toContain(
      "The stop is in '_internal' at the same visible call-stack depth as before step_into. Delayed step filter hint."
    );

    const secondWait = await sessionManager.waitForStop(sessionId, 10_000);
    expect(secondWait.data?.note).toContain("The stop is in '_internal' at the same visible call-stack depth as before step_into.");
    expect(secondWait.data?.note).not.toContain('Delayed step filter hint.');
  });

  it('waits 30 s by default', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId));

    await vi.advanceTimersByTimeAsync(15_000);
    expect(wait.result()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(wait.result()?.data?.pending).toBe(true);
  });

  it('reports the program ending, with its exit code', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    dependencies.mockProxyManager.simulateExited(3);
    await vi.advanceTimersByTimeAsync(0);

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(wait.result()?.data?.exitCode).toBe(3);
    expect(wait.result()?.data?.message).toMatch(/exited with code 3/);
    expect(wait.result()?.data?.pending).toBeUndefined();
  });

  it('keeps a stop that landed during the wait when the program ended before it could be read', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    // An uncaught exception stop and the exit in one tick: the session is
    // over by the time the wait reads it, but the stop is what happened.
    dependencies.mockProxyManager.simulateStopped(1, 'exception', { reason: 'exception', description: 'ValueError: boom', threadId: 1 });
    dependencies.mockProxyManager.simulateExited(1);
    await afterStop();

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(wait.result()?.data?.exitCode).toBe(1);
    expect(wait.result()?.data?.lastStop).toMatchObject({ reason: 'exception', description: 'ValueError: boom' });
    expect(wait.result()?.data?.location).toBeUndefined();
  });

  it('does not repeat an earlier stop for a program that was resumed and ran to its end', async () => {
    const sessionId = await runningSession();
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await sessionManager.continue(sessionId);
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    dependencies.mockProxyManager.simulateExited(0);
    await afterStop();

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.STOPPED });
    // The breakpoint was left behind by the continue: it is not this wait's stop.
    expect(wait.result()?.data?.lastStop).toBeUndefined();
    // Resumed past a stop: the breakpoints were not all missed, so no list (issue #1033).
    expect(wait.result()?.data).toMatchObject({ processEnded: true, exitCode: 0 });
    expect(wait.result()?.data?.message).toBe('The program ran to completion (exit code 0).');
    expect(wait.result()?.data?.unhitBreakpoints).toBeUndefined();
  });

  // Issue #1033: the #701 "verified but never hit" summary was only on the launch
  // answer. A program that outlives the launch hold gets a pending launch answer,
  // so the wait that reports its exit must carry the same summary — the
  // breakpoints it ran past are the case #701 exists for.
  it('reports the verified breakpoints a program ran past when it ends during the wait (issue #1033)', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    const { breakpoint } = await sessionManager.setBreakpoint(session.id, { file: '/work/src/app.py', line: 3 });
    const started = sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect((await started).state).toBe(SessionState.RUNNING);
    dependencies.mockProxyManager.emit('breakpoints-synced', [{ id: breakpoint.id, file: '/work/src/app.py', line: 3, verified: true }]);
    const wait = track(sessionManager.waitForStop(session.id, 10_000));

    dependencies.mockProxyManager.simulateExited(0);
    await afterStop();

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(wait.result()?.data?.exitCode).toBe(0);
    expect(wait.result()?.data?.message).toBe(
      'The program ran to completion (exit code 0) without hitting any breakpoint. Verified but never hit: app.py:3.'
    );
    expect(wait.result()?.data?.unhitBreakpoints).toEqual([{ file: '/work/src/app.py', line: 3, verified: true }]);
  });

  it('answers a finished session at once', async () => {
    const sessionId = await runningSession();
    dependencies.mockProxyManager.simulateExited(0);

    const result = await sessionManager.waitForStop(sessionId, 10_000);

    expect(result).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(result.data?.exitCode).toBe(0);
    expect(result.data?.message).toMatch(/ran to completion \(exit code 0\)/);
    expect(result.data?.lastStop).toBeUndefined();
  });

  it('reports a session whose proxy died as ended in error', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    dependencies.mockProxyManager.simulateExit(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.ERROR });
    expect(wait.result()?.data?.message).toMatch(/error/i);
  });

  it.each([0, -5, Number.NaN])('rejects the invalid timeout %s', async (timeout) => {
    const sessionId = await runningSession();

    const result = await sessionManager.waitForStop(sessionId, timeout);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid 'timeout'/);
    expect(result.state).toBe(SessionState.RUNNING);
  });

  it('releases the wait when the caller aborts', async () => {
    const sessionId = await runningSession();
    const controller = new AbortController();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000, controller.signal));
    await vi.advanceTimersByTimeAsync(10);

    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(wait.result()).toMatchObject({ success: true, state: SessionState.RUNNING });
    expect(wait.result()?.data?.pending).toBe(true);
  });

  it('reports a session that is closed while it waits', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));
    await vi.advanceTimersByTimeAsync(10);

    await sessionManager.closeSession(sessionId);
    await vi.advanceTimersByTimeAsync(0);

    expect(wait.result()?.success).toBe(false);
    expect(wait.result()?.error).toMatch(/closed while waiting/);
  });

  it('throws SessionNotFoundError for an unknown session', async () => {
    await expect(sessionManager.waitForStop('no-such-session')).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it('carries outputTail when a launch prints "No module named pytest" on stderr and ends with code 1 during wait_for_stop (issues #1136, #1254)', async () => {
    const sessionId = await runningSession();
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    dependencies.mockProxyManager.emit('output', {
      category: 'stderr',
      output: '/usr/bin/python: No module named pytest\n'
    });
    dependencies.mockProxyManager.simulateExited(1);
    await vi.advanceTimersByTimeAsync(0);

    const settled = wait.result();
    expect(settled).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(settled?.data?.exitCode).toBe(1);
    expect(settled?.data?.outputTail).toEqual(['/usr/bin/python: No module named pytest']);
    expect(settled?.data?.message).toContain('The program exited with code 1.');
    expect(settled?.data?.message).toContain('get_output');
    expect(settled?.data?.message).not.toContain('No module named pytest');
  });

  it('carries outputTail on wait_for_stop when a program resumed past a stop exits non-zero (issue #1254)', async () => {
    const sessionId = await runningSession();
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await sessionManager.continue(sessionId);
    const wait = track(sessionManager.waitForStop(sessionId, 10_000));

    dependencies.mockProxyManager.emit('output', {
      category: 'stderr',
      output: 'assertion failed after continue\n'
    });
    dependencies.mockProxyManager.simulateExited(1);
    await afterStop();

    const settled = wait.result();
    expect(settled).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(settled?.data?.exitCode).toBe(1);
    expect(settled?.data?.outputTail).toEqual(['assertion failed after continue']);
    expect(settled?.data?.message).toContain('get_output');
    expect(settled?.data?.message).not.toContain('assertion failed after continue');
  });

  it('reads only the named child session buffer for outputTail, never walking up to the root buffer (issue #1254)', async () => {
    const rootId = await runningSession();
    dependencies.mockProxyManager.emit('output', { category: 'stderr', output: 'root stderr line\n' });

    const rootSession = sessionManager.getSession(rootId)!;
    const childSession = await sessionManager.createSession({ language: DebugLanguage.MOCK, name: 'Subprocess 99' });
    const childManaged = sessionManager.getSession(childSession.id)!;
    childManaged.parentSessionId = rootId;
    childManaged.run = rootSession.run;
    setSessionStateForTest(childManaged, SessionState.STOPPED);
    childManaged.exitCode = 2;

    // Child's own buffer is empty even though root's buffer has output: do not walk the tree.
    const emptyChild = await sessionManager.waitForStop(childSession.id, 1_000);
    expect(emptyChild.state).toBe(SessionState.STOPPED);
    expect(emptyChild.data?.exitCode).toBe(2);
    expect(emptyChild.data?.outputTail).toBeUndefined();

    // When the child's own buffer holds output, outputTail reads that and nothing from root.
    const { OutputRingBuffer } = await import('../../../../src/session/output-buffer.js');
    childManaged.outputBuffer = new OutputRingBuffer();
    childManaged.outputBuffer.push('stderr', 'child stderr line\n');
    const withChildOutput = await sessionManager.waitForStop(childSession.id, 1_000);
    expect(withChildOutput.data?.outputTail).toEqual(['child stderr line']);
  });

  it('serves several waiters on one session', async () => {
    const sessionId = await runningSession();
    const first = track(sessionManager.waitForStop(sessionId, 10_000));
    const second = track(sessionManager.waitForStop(sessionId, 10_000));

    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();

    expect(first.result()?.state).toBe(SessionState.PAUSED);
    expect(second.result()?.state).toBe(SessionState.PAUSED);
  });
});
