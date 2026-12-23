/**
 * The tree-aware wait_for_stop (the session tree, issue #1081): a wait on a
 * session observes it and all its descendants, answers for the session the
 * four-rule selection names (`sessionId`), and lists every descendant with
 * its state (`children`). Built on the child-session harness: a mock worker
 * reports children, each adopted as a session with a MockChildProxyView.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setTimeout as realDelay } from 'node:timers/promises';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import type { DebugResult, WaitForStopResultData } from '../../../../src/session/session-manager-core.js';
import { DebugLanguage, SessionState } from '@debugmcp/shared';
import { CHILD_RELEASE_COMMAND } from '../../../../src/proxy/dap-proxy-interfaces.js';
import { createMockDependencies, createMockEnvironment } from './session-manager-test-utils.js';
import type { MockChildProxyView } from '../../../test-utils/mocks/mock-proxy-manager.js';

const report = (reportId: string, pid = 4242) => ({
  reportId,
  targetId: String(pid),
  name: `Subprocess ${pid}`,
  configuration: { type: 'python', subProcessId: pid }
});

describe('SessionManager - the tree-aware waitForStop (issue #1081)', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;
  const config: SessionManagerConfig = {
    logDirBase: '/tmp/test-sessions',
    defaultDapLaunchArgs: { stopOnEntry: false, justMyCode: true }
  };

  beforeEach(() => {
    // These races depend on resuming/closing a child before its 10 ms landing
    // read finishes. Automatic ticks let real runner delays cross that boundary.
    vi.useFakeTimers();
    dependencies = createMockDependencies();
    sessionManager = new SessionManager(config, dependencies);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    dependencies.mockProxyManager.reset();
  });

  async function startRoot(): Promise<string> {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
    const started = sessionManager.startDebugging(session.id, 'test.py');
    await vi.runAllTimersAsync();
    await started;
    expect(sessionManager.getSession(session.id)!.state).toBe(SessionState.RUNNING);
    return session.id;
  }

  /** Report a child on `on` (the root worker, or a child's view for a grandchild) and return its session and view. */
  async function adopt(on: { simulateEvent: (event: 'child-reported', reported: ReturnType<typeof report>) => void }, parentId: string, pid: number) {
    on.simulateEvent('child-reported', report(`r-${pid}`, pid));
    await vi.runAllTimersAsync();
    const child = sessionManager.getAllSessions().find((s) => s.parentSessionId === parentId && s.name === `Subprocess ${pid}`)!;
    expect(child).toBeDefined();
    const view = dependencies.mockProxyManager.childViews.get(child.id)!;
    return { id: child.id, view };
  }

  const afterStop = () => vi.advanceTimersByTimeAsync(20);
  async function readStop(sessionId: string) {
    const pending = sessionManager.waitForStop(sessionId);
    await afterStop();
    return pending;
  }
  function track(pending: Promise<DebugResult<WaitForStopResultData>>) {
    let result: DebugResult<WaitForStopResultData> | undefined;
    void pending.then((settled) => { result = settled; });
    return { result: () => result };
  }

  it('a session with no children answers as before, plus sessionId and no children list', async () => {
    const rootId = await startRoot();
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

    const result = await readStop(rootId);

    expect(result).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(result.data?.sessionId).toBe(rootId);
    expect(result.data?.children).toBeUndefined();
    expect(result.data?.lastStop).toMatchObject({ reason: 'breakpoint' });
    expect(result.data?.location).toMatchObject({ file: 'test.py', line: 10 });
  });

  it("answers a paused child for a running parent: the child's stop, its landing read on the child, sessionId naming it (rule 2)", async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    await vi.advanceTimersByTimeAsync(50);
    expect(wait.result()).toBeUndefined();

    child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    await afterStop();

    const result = wait.result();
    expect(result).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(result?.data?.sessionId).toBe(child.id);
    expect(result?.data?.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 1 });
    expect(result?.data?.message).toMatch(/Paused \(breakpoint\)/);
    // The landing was read on the child's connection, never on the root's.
    expect(child.view.dapRequestCalls.some((c) => c.command === 'stackTrace')).toBe(true);
    expect(dependencies.mockProxyManager.dapRequestCalls.some((c) => c.command === 'stackTrace')).toBe(false);
    expect(result?.data?.children).toEqual([
      { sessionId: child.id, name: 'Subprocess 4242', state: SessionState.PAUSED, parentSessionId: rootId }
    ]);
    // The parent is untouched.
    expect(sessionManager.getSession(rootId)!.state).toBe(SessionState.RUNNING);
  });

  it('answers the paused parent before its paused child (rule 1), listing the child as paused', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();

    const result = await readStop(rootId);

    expect(result.data?.sessionId).toBe(rootId);
    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.children).toEqual([
      expect.objectContaining({ sessionId: child.id, state: SessionState.PAUSED })
    ]);
  });

  it('selects depth first in adoption order: a paused grandchild of the first child before a paused second child', async () => {
    const rootId = await startRoot();
    const first = await adopt(dependencies.mockProxyManager, rootId, 1001);
    const second = await adopt(dependencies.mockProxyManager, rootId, 1002);
    const grandchild = await adopt(first.view, first.id, 1003);
    second.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    grandchild.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    await afterStop();

    const result = await readStop(rootId);

    expect(result.data?.sessionId).toBe(grandchild.id);
    expect(result.data?.children?.map((c) => c.sessionId)).toEqual([first.id, grandchild.id, second.id]);
    expect(result.data?.children?.map((c) => c.parentSessionId)).toEqual([rootId, first.id, rootId]);
  });

  it("answers the parent's own end once every child has ended too (rule 3), the children listed as stopped", async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 10_000));

    child.view.simulateEvent('terminated');
    await afterStop();
    dependencies.mockProxyManager.simulateExited(0);
    await afterStop();

    const result = wait.result();
    expect(result).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(result?.data?.sessionId).toBe(rootId);
    expect(result?.data?.exitCode).toBe(0);
    expect(result?.data?.children).toEqual([expect.objectContaining({ sessionId: child.id, state: SessionState.STOPPED })]);
  });

  it("a child's end alone never completes the parent's wait (rule 4); the parent's end then does", async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 10_000));

    child.view.simulateEvent('terminated');
    await vi.advanceTimersByTimeAsync(500);
    expect(sessionManager.getSession(child.id)!.state).toBe(SessionState.STOPPED);
    expect(wait.result()).toBeUndefined();

    dependencies.mockProxyManager.simulateExited(0);
    await afterStop();
    expect(wait.result()).toMatchObject({ success: true, state: SessionState.STOPPED });
    expect(wait.result()?.data?.sessionId).toBe(rootId);
  });

  it('answers a paused child of a parent that has already ended (rule 2 before rule 3)', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    dependencies.mockProxyManager.simulateEvent('terminated');
    await afterStop();
    expect(sessionManager.getSession(rootId)!.state).toBe(SessionState.STOPPED);
    child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    await afterStop();

    const result = await readStop(rootId);

    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.sessionId).toBe(child.id);
  });

  it('observes a child adopted while it waits', async () => {
    const rootId = await startRoot();
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    await vi.advanceTimersByTimeAsync(50);

    // Reported and adopted under the wait (no runAllTimers: that would fire the wait's own timeout).
    dependencies.mockProxyManager.simulateEvent('child-reported', report('r-4242', 4242));
    await vi.advanceTimersByTimeAsync(50);
    const child = sessionManager.getAllSessions().find((s) => s.parentSessionId === rootId)!;
    expect(child).toBeDefined();
    expect(wait.result()).toBeUndefined();
    const view = dependencies.mockProxyManager.childViews.get(child.id)!;
    view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    await afterStop();

    expect(wait.result()?.data?.sessionId).toBe(child.id);
    expect(wait.result()?.data?.lastStop).toMatchObject({ reason: 'breakpoint' });
    expect(wait.result()?.data?.children).toEqual([expect.objectContaining({ sessionId: child.id, state: SessionState.PAUSED })]);
  });

  it('a descendant closed while it waits is one descendant fewer, not the end of the wait', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    await vi.advanceTimersByTimeAsync(50);

    await sessionManager.closeSession(child.id);
    await afterStop();
    expect(wait.result()).toBeUndefined();

    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();
    expect(wait.result()).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(wait.result()?.data?.sessionId).toBe(rootId);
    expect(wait.result()?.data?.children).toBeUndefined();
  });

  it('a wait on a child answers for that child and its own descendants only', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const grandchild = await adopt(child.view, child.id, 4343);
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    grandchild.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    await afterStop();

    const result = await readStop(child.id);

    expect(result.data?.sessionId).toBe(grandchild.id);
    expect(result.data?.children).toEqual([
      { sessionId: grandchild.id, name: 'Subprocess 4343', state: SessionState.PAUSED, parentSessionId: child.id }
    ]);
  });

  it('reselects the ended parent if the selected child resumes during its landing read', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    dependencies.mockProxyManager.simulateEvent('terminated');
    child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    await vi.advanceTimersByTimeAsync(0);

    await sessionManager.continue(child.id);
    await afterStop();

    expect(wait.result()).toMatchObject({
      success: true,
      state: SessionState.STOPPED,
      data: { sessionId: rootId }
    });
    expect(wait.result()?.data?.pending).toBeUndefined();
  });

  it('keeps waiting if the selected child is closed during its landing read', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    await vi.advanceTimersByTimeAsync(0);

    await sessionManager.closeSession(child.id);
    await afterStop();
    expect(wait.result()).toBeUndefined();

    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await afterStop();
    expect(wait.result()).toMatchObject({ success: true, state: SessionState.PAUSED, data: { sessionId: rootId } });
  });

  it('keeps the original deadline when a selected child resumes during the landing read', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    const wait = track(sessionManager.waitForStop(rootId, 100));
    const startedAt = Date.now();
    await vi.advanceTimersByTimeAsync(5);
    // Reproduce a loaded runner yielding past an automatic clock tick. Real
    // time must not finish the landing before we resume the selected child.
    await realDelay(40);
    expect(Date.now() - startedAt).toBe(5);
    expect(wait.result()).toBeUndefined();
    await sessionManager.continue(child.id);

    await vi.advanceTimersByTimeAsync(94);
    expect(wait.result()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(wait.result()).toMatchObject({
      success: true,
      state: SessionState.RUNNING,
      data: { sessionId: rootId, pending: true }
    });
  });

  it('still honors cancellation after a selected child resumes during the landing read', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    const controller = new AbortController();
    const wait = track(sessionManager.waitForStop(rootId, 10_000, controller.signal));
    await vi.advanceTimersByTimeAsync(0);
    await sessionManager.continue(child.id);
    await afterStop();
    expect(wait.result()).toBeUndefined();

    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(wait.result()).toMatchObject({
      success: true,
      state: SessionState.RUNNING,
      data: { sessionId: rootId, pending: true }
    });
  });

  it('does not select another paused child after alternating children exhaust the original deadline', async () => {
    const rootId = await startRoot();
    const first = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const second = await adopt(dependencies.mockProxyManager, rootId, 4343);
    first.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    second.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    const wait = track(sessionManager.waitForStop(rootId, 15));

    // A rebind does not pay the settle twice. Hold the second read until
    // the original deadline instead.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const send = second.view.sendDapRequest.bind(second.view);
    vi.spyOn(second.view, 'sendDapRequest').mockImplementationOnce(async (...args) => {
      await held;
      return send(...args);
    });
    await vi.advanceTimersByTimeAsync(5);
    await sessionManager.continue(first.id);
    await vi.advanceTimersByTimeAsync(10);
    // The second landing finishes at 20 ms. The first child is paused again,
    // but another selection now would restart work beyond the 15 ms budget.
    first.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
    release();
    await sessionManager.continue(second.id);
    await vi.advanceTimersByTimeAsync(5);

    expect(wait.result()).toMatchObject({
      success: true,
      state: SessionState.RUNNING,
      data: {
        sessionId: rootId,
        pending: true,
        children: [
          expect.objectContaining({ sessionId: first.id, state: SessionState.PAUSED }),
          expect.objectContaining({ sessionId: second.id, state: SessionState.RUNNING })
        ]
      }
    });
  });

  it('preserves ended-at-settle for a selected child that naturally ends during the landing read', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    child.view.simulateStopped(1, 'exception', { reason: 'exception', threadId: 1, allThreadsStopped: true });
    await vi.advanceTimersByTimeAsync(0);

    child.view.simulateEvent('terminated');
    await afterStop();

    expect(wait.result()).toMatchObject({
      success: true,
      state: SessionState.STOPPED,
      data: { sessionId: child.id, lastStop: { reason: 'exception' } }
    });
    expect(wait.result()?.data?.location).toBeUndefined();
    expect(sessionManager.getSession(child.id)).toBeDefined();
    expect(sessionManager.getSession(rootId)?.state).toBe(SessionState.RUNNING);
  });

  it('reads outputTail from the selected child rather than the waited-on root when the child ends non-zero during its landing read (T06)', async () => {
    const rootId = await startRoot();
    dependencies.mockProxyManager.emit('output', { category: 'stderr', output: 'root stderr line\n' });
    // Even if root carried a prior/nonzero exitCode field in memory, waitForStop(rootId)
    // answering for `child` must read `child`'s buffer and never `root`'s.
    sessionManager.getSession(rootId)!.exitCode = 9;

    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    child.view.simulateStopped(1, 'exception', { reason: 'exception', threadId: 1, allThreadsStopped: true });
    await vi.advanceTimersByTimeAsync(0);

    child.view.emit('output', { category: 'stderr', output: 'child fatal stderr\n' });
    child.view.simulateExited(2);
    await afterStop();

    const settled = wait.result();
    expect(settled).toMatchObject({
      success: true,
      state: SessionState.STOPPED,
      data: {
        sessionId: child.id,
        exitCode: 2,
        outputTail: ['child fatal stderr'],
        lastStop: { reason: 'exception' }
      }
    });
    expect(settled?.data?.message).toContain('The program exited with code 2.');
    expect(settled?.data?.message).toContain('See outputTail (get_output has the full output).');
    expect(settled?.data?.outputTail).not.toContain('root stderr line');
  });

  it('the pending answer carries the children and names the session asked for', async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 1_000));

    await vi.advanceTimersByTimeAsync(1_050);

    const result = wait.result();
    expect(result).toMatchObject({ success: true, state: SessionState.RUNNING });
    expect(result?.data?.pending).toBe(true);
    expect(result?.data?.sessionId).toBe(rootId);
    expect(result?.data?.children).toEqual([expect.objectContaining({ sessionId: child.id, state: SessionState.RUNNING })]);
  });

  it("an errored child is reported for the parent's wait, naming the child", async () => {
    const rootId = await startRoot();
    const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
    const wait = track(sessionManager.waitForStop(rootId, 10_000));

    child.view.simulateError(new Error('connection lost'));
    await afterStop();

    const result = wait.result();
    expect(result).toMatchObject({ success: true, state: SessionState.ERROR });
    expect(result?.data?.sessionId).toBe(child.id);
    expect(result?.data?.message).toContain(`Child session ${child.id} ended in an error state`);
    expect(result?.data?.message).not.toContain('connection lost');
    expect(result?.data?.detail).toBe('connection lost');
    expect(sessionManager.getSession(rootId)!.state).toBe(SessionState.RUNNING);
  });

  it('still refuses a wait on a session that was closed while waiting', async () => {
    const rootId = await startRoot();
    const wait = track(sessionManager.waitForStop(rootId, 10_000));
    await vi.advanceTimersByTimeAsync(50);

    await sessionManager.closeSession(rootId);
    await afterStop();

    expect(wait.result()?.success).toBe(false);
    expect(wait.result()?.error).toMatch(/closed while waiting/);
  });

  describe('in-flight child release settling (I1, issue #1221)', () => {
    function setupWithCapZero() {
      dependencies = createMockDependencies();
      dependencies.environment = createMockEnvironment({ DEBUG_MCP_MAX_CHILD_SESSIONS: '0' });
      sessionManager = new SessionManager(config, dependencies);
    }

    function deferChildRelease(): { resolveRelease: (confirmed?: boolean) => void } {
      let resolveRelease!: (confirmed?: boolean) => void;
      const origSend = dependencies.mockProxyManager.sendDapRequest.bind(dependencies.mockProxyManager);
      vi.spyOn(dependencies.mockProxyManager, 'sendDapRequest').mockImplementation((command, args, options) => {
        if (command === CHILD_RELEASE_COMMAND) {
          return new Promise((resolve) => {
            resolveRelease = (confirmed = true) =>
              resolve({ success: true, body: { held: true, released: confirmed } } as never);
          });
        }
        return origSend(command, args, options);
      });
      return { resolveRelease: (confirmed?: boolean) => resolveRelease(confirmed) };
    }

    it('waits for an in-flight child release that confirms within 1,500 ms and reports childrenReleased', async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      const release = deferChildRelease();
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-inflight', 4242));
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

      const wait = track(sessionManager.waitForStop(rootId, 10_000));
      await vi.advanceTimersByTimeAsync(100);
      expect(wait.result()).toBeUndefined();

      release.resolveRelease(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(wait.result()).toMatchObject({
        success: true,
        state: SessionState.PAUSED,
        data: { sessionId: rootId, childrenReleased: 1 }
      });
    });

    it('bounds waiting on a hung child release to 1,500 ms even when the caller timeout is longer', async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      deferChildRelease();
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-hung', 4242));
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

      const wait = track(sessionManager.waitForStop(rootId, 10_000));
      // Landing read takes ~10 ms; settle wait must not exceed 1,500 ms after that.
      await vi.advanceTimersByTimeAsync(1_499);
      expect(wait.result()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(50);
      expect(wait.result()).toMatchObject({
        success: true,
        state: SessionState.PAUSED,
        data: { sessionId: rootId }
      });
    });

    it("bounds waiting on an in-flight child release to the caller's remaining deadline", async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      deferChildRelease();
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-deadline', 4242));

      const wait = track(sessionManager.waitForStop(rootId, 200));
      await vi.advanceTimersByTimeAsync(20);
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

      await vi.advanceTimersByTimeAsync(179);
      expect(wait.result()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(wait.result()).toMatchObject({
        success: true,
        state: SessionState.PAUSED,
        data: { sessionId: rootId }
      });
    });

    it('stops waiting on an in-flight child release immediately when the caller aborts', async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      deferChildRelease();
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-abort', 4242));
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

      const controller = new AbortController();
      const wait = track(sessionManager.waitForStop(rootId, 10_000, controller.signal));
      await vi.advanceTimersByTimeAsync(50);
      expect(wait.result()).toBeUndefined();

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(wait.result()).toMatchObject({
        success: true,
        state: SessionState.PAUSED,
        data: { sessionId: rootId }
      });
    });

    it('re-checks the selected child after settling an in-flight release so a child resumed during the wait never returns a stale landing', async () => {
      dependencies = createMockDependencies();
      dependencies.environment = createMockEnvironment({ DEBUG_MCP_MAX_CHILD_SESSIONS: '1' });
      sessionManager = new SessionManager(config, dependencies);

      const rootId = await startRoot();
      const child = await adopt(dependencies.mockProxyManager, rootId, 4242);
      const release = deferChildRelease();
      // Second child exceeds cap=1 so its release is in flight.
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-cap', 4343));
      child.view.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });

      const wait = track(sessionManager.waitForStop(rootId, 10_000));
      // Let landing + snapshot finish and enter settleInFlightChildReleases.
      await vi.advanceTimersByTimeAsync(50);
      expect(wait.result()).toBeUndefined();

      // Resume the selected child while the settle wait is still blocked.
      await sessionManager.continue(child.id);
      release.resolveRelease(true);
      await vi.advanceTimersByTimeAsync(50);

      // Must NOT have returned a stale PAUSED answer for the resumed child.
      expect(wait.result()).toBeUndefined();

      // Root now stops and waitForStop answers truthfully for the root with childrenReleased: 1.
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
      await afterStop();
      expect(wait.result()).toMatchObject({
        success: true,
        state: SessionState.PAUSED,
        data: { sessionId: rootId, childrenReleased: 1 }
      });
    });

    it('startDebugging settles an in-flight child release within 1,500 ms and caps a hung release at 1,500 ms', async () => {
      setupWithCapZero();
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
      const release = deferChildRelease();
      const starting = sessionManager.startDebugging(session.id, 'test.py');
      // Let the launch become RUNNING and enter the 1,000 ms hold.
      await vi.advanceTimersByTimeAsync(50);
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-launch-ok', 5001));
      // Hold ends at ~1,000 ms; release confirms 100 ms later.
      await vi.advanceTimersByTimeAsync(1_050);
      release.resolveRelease(true);
      const started = await starting;
      expect(started.success).toBe(true);
      expect(started.data?.childrenReleased).toBe(1);

      // Now test a hung release during a second launch: must resolve by 1,500 ms after the hold.
      setupWithCapZero();
      const session2 = await sessionManager.createSession({ language: DebugLanguage.MOCK });
      deferChildRelease();
      let settled2: unknown;
      void sessionManager.startDebugging(session2.id, 'test.py').then((r) => { settled2 = r; });
      await vi.advanceTimersByTimeAsync(50);
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-launch-hung', 5002));
      // Hold is 1,000 ms, settle bound is 1,500 ms -> done by 2,600 ms (well under 5,000 ms).
      await vi.advanceTimersByTimeAsync(2_400);
      expect(settled2).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      expect(settled2).toMatchObject({ success: true, state: SessionState.RUNNING });
    });

    it('returns at once when the remaining settle budget is 0 even with a release in flight', async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      deferChildRelease();
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-zero', 5003));
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

      // 5 ms timeout is exhausted during the 10 ms landing read, so waitForStop
      // calls settleInFlightChildReleases with timeoutMs: 0 and returns at once.
      const wait = track(sessionManager.waitForStop(rootId, 5));
      await vi.advanceTimersByTimeAsync(15);
      expect(wait.result()).toMatchObject({
        success: true,
        state: SessionState.PAUSED,
        data: { sessionId: rootId }
      });
    });

    it('ignores a worker closed: true release outcome without counting released or unconfirmed (M13)', async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      const origSend = dependencies.mockProxyManager.sendDapRequest.bind(dependencies.mockProxyManager);
      vi.spyOn(dependencies.mockProxyManager, 'sendDapRequest').mockImplementation((command, args, options) => {
        if (command === CHILD_RELEASE_COMMAND) {
          return Promise.resolve({ success: true, body: { held: false, released: false, closed: true } } as never);
        }
        return origSend(command, args, options);
      });

      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-closed', 5004));
      await vi.advanceTimersByTimeAsync(0);

      const root = sessionManager.getSession(rootId)!;
      expect(root.releasedChildReports).toBeUndefined();
      expect(root.unconfirmedChildReleases).toBeUndefined();
    });

    it('does not count a release that answers after its subtree begins closing (M14)', async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      const release = deferChildRelease();
      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-closing', 5005));

      let finishStop!: () => void;
      vi.spyOn(dependencies.mockProxyManager, 'stop').mockImplementation(
        () => new Promise<void>((resolve) => { finishStop = resolve; })
      );
      const root = sessionManager.getSession(rootId)!;
      const closing = sessionManager.closeSession(rootId);
      await vi.advanceTimersByTimeAsync(0);

      // Resolve the release while closeSession holds the subtree-closing flag.
      release.resolveRelease(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(root.releasedChildReports).toBeUndefined();
      expect(root.unconfirmedChildReleases).toBeUndefined();

      finishStop();
      await closing;
    });

    it('records an unconfirmed release when the CHILD_RELEASE_COMMAND request rejects or times out (M16)', async () => {
      setupWithCapZero();
      const rootId = await startRoot();
      const origSend = dependencies.mockProxyManager.sendDapRequest.bind(dependencies.mockProxyManager);
      vi.spyOn(dependencies.mockProxyManager, 'sendDapRequest').mockImplementation((command, args, options) => {
        if (command === CHILD_RELEASE_COMMAND) {
          return Promise.reject(new Error('DAP request timed out'));
        }
        return origSend(command, args, options);
      });

      dependencies.mockProxyManager.simulateEvent('child-reported', report('r-timeout', 5006));
      await vi.advanceTimersByTimeAsync(0);

      const root = sessionManager.getSession(rootId)!;
      expect(root.releasedChildReports).toBeUndefined();
      expect(root.unconfirmedChildReleases).toBe(1);
    });
  });
});
