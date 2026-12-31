import { EventEmitter } from 'node:events';
import { SessionState } from '@debugmcp/shared';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { IProxyManager } from '../../../../src/proxy/proxy-manager.js';
import { PauseCoordinator } from '../../../../src/session/execution/pause-coordinator.js';
import { recordStopScope } from '../../../../src/session/execution/stop-scope.js';
import type { ManagedSession } from '../../../../src/session/session-store.js';
import { setSessionStateForTest } from '../../../test-utils/helpers/session-state.js';

function fixture(policy: { pauseWakeExpression?: string; holdsBreakpointsWhilePauseArmed?: boolean } = {}) {
  const proxy = new EventEmitter() as EventEmitter & {
    sendDapRequest: Mock<
      (
        command: string,
        args?: unknown,
        options?: { timeoutMs?: number }
      ) => Promise<Partial<DebugProtocol.Response>>
    >;
  };
  proxy.sendDapRequest = vi.fn();
  const session = {
    id: 'session-1',
    state: SessionState.RUNNING,
    proxyGeneration: 7
  } as ManagedSession;
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
  return {
    proxy,
    session,
    logger,
    coordinator: new PauseCoordinator({ logger, selectPolicy: () => policy as never })
  };
}

const WAKE = 'WAKE()';
/** The commands the coordinator sent, in order. */
const commands = (proxy: { sendDapRequest: Mock }) => proxy.sendDapRequest.mock.calls.map((call) => call[0]);
const request = (session: ManagedSession, proxy: unknown, timeoutMs = 50) => ({
  session,
  proxyManager: proxy as IProxyManager,
  threadId: 1,
  timeoutMs,
  source: 'user' as const
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PauseCoordinator', () => {
  it('arms intent and listeners before dispatch and observes a synchronous stop', async () => {
    const { proxy, session, coordinator } = fixture();
    proxy.sendDapRequest.mockImplementation(() => {
      expect(session.pauseIntent).toMatchObject({ generation: 7, source: 'user' });
      expect(proxy.listenerCount('stopped')).toBe(1);
      proxy.emit('stopped', { reason: 'pause', threadId: 1 });
      return Promise.resolve({ success: true });
    });

    await expect(coordinator.requestPause({
      session,
      proxyManager: proxy as unknown as IProxyManager,
      threadId: 1,
      timeoutMs: 50,
      source: 'user'
    })).resolves.toEqual({ status: 'observed' });
    expect(session.pauseIntent).toBeUndefined();
    expect(proxy.listenerCount('stopped')).toBe(0);
  });

  it('keeps current-generation intent armed when an accepted pause is pending', async () => {
    vi.useFakeTimers();
    const { proxy, session, coordinator } = fixture();
    proxy.sendDapRequest.mockResolvedValue({ success: true });

    const result = coordinator.requestPause({
      session,
      proxyManager: proxy as unknown as IProxyManager,
      threadId: 4,
      timeoutMs: 25,
      source: 'attach'
    });
    await vi.advanceTimersByTimeAsync(25);

    await expect(result).resolves.toEqual({ status: 'pending' });
    expect(session.pauseIntent).toMatchObject({ generation: 7, source: 'attach' });
    expect(proxy.listenerCount('stopped')).toBe(0);
  });

  it('clears intent and returns a rejected outcome when dispatch fails', async () => {
    const { proxy, session, coordinator } = fixture();
    const error = new Error('pause rejected');
    proxy.sendDapRequest.mockRejectedValue(error);

    await expect(coordinator.requestPause({
      session,
      proxyManager: proxy as unknown as IProxyManager,
      threadId: 2,
      timeoutMs: 50,
      source: 'user'
    })).resolves.toEqual({ status: 'rejected', error });
    expect(session.pauseIntent).toBeUndefined();
  });

  describe('a pause needs something to land on (issue #1146)', () => {
    it("evaluates the policy's wake expression before it arms and requests the pause", async () => {
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      // Recorded and asserted afterwards: an `expect` that throws inside the
      // mock would be swallowed by the wake's own catch.
      const intentAt: Record<string, unknown> = {};
      proxy.sendDapRequest.mockImplementation((command: string) => {
        intentAt[command] = session.pauseIntent === undefined ? 'none' : { ...session.pauseIntent };
        if (command === 'pause') proxy.emit('stopped', { reason: 'pause', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual(['evaluate', 'pause']);
      // Nothing is armed while the debugger's own code runs in the target.
      expect(intentAt.evaluate).toBe('none');
      expect(intentAt.pause).toMatchObject({ generation: 7, source: 'user' });
      const [, args, options] = proxy.sendDapRequest.mock.calls[0];
      expect(args).toEqual({ expression: WAKE, context: 'repl' });
      // Bounded: a target that cannot answer must not hold the pause back for 30 s.
      expect(options?.timeoutMs).toBeGreaterThan(0);
      expect(options?.timeoutMs).toBeLessThanOrEqual(2000);
    });

    it('evaluates nothing for a policy without a wake expression', async () => {
      const { proxy, session, coordinator } = fixture();
      proxy.sendDapRequest.mockImplementation(() => {
        proxy.emit('stopped', { reason: 'pause', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      await coordinator.requestPause(request(session, proxy));

      expect(commands(proxy)).toEqual(['pause']);
    });

    it('evaluates nothing while a pause of this generation is still armed', async () => {
      // The wake is itself an evaluation: under an armed pause it is the very
      // thing the pause would fire inside.
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      proxy.sendDapRequest.mockResolvedValue({ success: true });
      const first = coordinator.requestPause(request(session, proxy, 25));
      await vi.advanceTimersByTimeAsync(25);
      await expect(first).resolves.toEqual({ status: 'pending' });
      expect(commands(proxy)).toEqual(['evaluate', 'pause']);

      const second = coordinator.requestPause(request(session, proxy, 25));
      await vi.advanceTimersByTimeAsync(25);
      await expect(second).resolves.toEqual({ status: 'pending' });

      expect(commands(proxy)).toEqual(['evaluate', 'pause', 'pause']);
    });

    it('evaluates again once the armed pause belongs to an earlier proxy generation', async () => {
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      session.pauseIntent = { generation: 6, source: 'user', armedAt: 1 };
      proxy.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'pause') proxy.emit('stopped', { reason: 'pause', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      await coordinator.requestPause(request(session, proxy));

      expect(commands(proxy)).toEqual(['evaluate', 'pause']);
    });

    it('still requests the pause when the wake evaluation is refused or never answered', async () => {
      const { proxy, session, coordinator, logger } = fixture({ pauseWakeExpression: WAKE });
      proxy.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'evaluate') return Promise.reject(new Error("Request 'evaluate' timed out after 1s"));
        proxy.emit('stopped', { reason: 'pause', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual(['evaluate', 'pause']);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("Request 'evaluate' timed out after 1s"));
    });

    it('answers with a stop that lands during the wake, and requests no pause', async () => {
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      proxy.sendDapRequest.mockImplementation(() => {
        // A breakpoint hit while the wake was in flight: the core has paused the session.
        session.lastStop = { reason: 'breakpoint' } as ManagedSession['lastStop'];
        setSessionStateForTest(session, SessionState.PAUSED);
        proxy.emit('stopped', { reason: 'breakpoint', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual(['evaluate']);
      expect(session.pauseIntent).toBeUndefined();
      expect(proxy.listenerCount('stopped')).toBe(0);
    });

    it('does not take a stop that came and went during the wake for its own: the pause is still requested', async () => {
      // No intent is armed during the wake, so the core treats a stop that
      // arrives then as its own business; it auto-continues a launch's entry
      // stop. The session is running again when the wake returns.
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      proxy.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'evaluate') proxy.emit('stopped', { reason: 'entry', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      const result = coordinator.requestPause(request(session, proxy, 25));
      await vi.advanceTimersByTimeAsync(25);

      await expect(result).resolves.toEqual({ status: 'pending' });
      expect(commands(proxy)).toEqual(['evaluate', 'pause']);
      expect(session.pauseIntent).toMatchObject({ generation: 7, source: 'user' });
    });

    it('requests the pause without a wake when the policy cannot be selected', async () => {
      const { proxy, session, logger } = fixture();
      const coordinator = new PauseCoordinator({
        logger,
        selectPolicy: () => { throw new Error('no policy for this language'); }
      });
      proxy.sendDapRequest.mockImplementation(() => {
        proxy.emit('stopped', { reason: 'pause', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual(['pause']);
    });

    it('reports a session that ended during the wake, and requests no pause', async () => {
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      proxy.sendDapRequest.mockImplementation(() => {
        proxy.emit('terminated');
        return Promise.resolve({ success: true });
      });

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toMatchObject({
        status: 'rejected',
        ended: true
      });

      expect(commands(proxy)).toEqual(['evaluate']);
      expect(session.pauseIntent).toBeUndefined();
    });

    it.each([
      "Request 'pause' timed out after 30s",
      "Debug adapter did not respond to 'pause' request within 35s. This typically means the debug adapter has crashed or lost connection."
    ])('keeps the intent armed when the pause request got no answer, where breakpoints wait on it: %s', async (message) => {
      // No answer is not a refusal: the request may still be queued in a
      // target that is busy in native code, and will arm when it returns.
      const { proxy, session, coordinator } = fixture({ holdsBreakpointsWhilePauseArmed: true });
      const error = new Error(message);
      proxy.sendDapRequest.mockRejectedValue(error);

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'rejected', error });

      expect(session.pauseIntent).toMatchObject({ generation: 7, source: 'user' });
    });

    it('clears the intent after an unanswered pause request where nothing waits on it', async () => {
      // A stale intent would relabel some later, unrelated stop as this pause.
      const { proxy, session, coordinator } = fixture();
      const error = new Error("Request 'pause' timed out after 30s");
      proxy.sendDapRequest.mockRejectedValue(error);

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'rejected', error });

      expect(session.pauseIntent).toBeUndefined();
    });

    it('clears the intent after an unanswered pause request when the policy cannot be asked what waits on it', async () => {
      const { proxy, session, logger } = fixture();
      const coordinator = new PauseCoordinator({
        logger,
        selectPolicy: () => { throw new Error('no policy for this language'); }
      });
      const error = new Error("Request 'pause' timed out after 30s");
      proxy.sendDapRequest.mockRejectedValue(error);

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'rejected', error });

      expect(session.pauseIntent).toBeUndefined();
    });

    it('leaves an earlier pending pause armed when a second request is refused', async () => {
      // The refusal answers the second request. The first pause is no less
      // armed in the target, and breakpoint requests must keep waiting on it.
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE, holdsBreakpointsWhilePauseArmed: true });
      proxy.sendDapRequest.mockResolvedValue({ success: true });
      const first = coordinator.requestPause(request(session, proxy, 25));
      await vi.advanceTimersByTimeAsync(25);
      await expect(first).resolves.toEqual({ status: 'pending' });
      const armed = session.pauseIntent;
      expect(armed).toBeDefined();

      const error = new Error('Thread is not running');
      proxy.sendDapRequest.mockRejectedValue(error);
      await expect(coordinator.requestPause(request(session, proxy, 25))).resolves.toEqual({ status: 'rejected', error });

      expect(session.pauseIntent).toBe(armed);
    });

    it('takes one pause request per session at a time: two that overlap and are both refused leave nothing armed', async () => {
      // The third review's case: the second request used to arm over the
      // first while the first was still being decided, and its refusal then
      // put the first one's intent back after the first had been refused too.
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE, holdsBreakpointsWhilePauseArmed: true });
      const open: Array<{ command: string; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
      proxy.sendDapRequest.mockImplementation((command: string) =>
        new Promise((resolve, reject) => { open.push({ command, resolve, reject }); }) as never
      );
      const turn = () => new Promise((resolve) => setImmediate(resolve));
      const refusal = () => new Error('Thread is not running');

      const first = coordinator.requestPause(request(session, proxy, 25));
      const second = coordinator.requestPause(request(session, proxy, 25));
      await turn();
      // Only the first has started: one wake, nothing from the second.
      expect(open.map((r) => r.command)).toEqual(['evaluate']);
      open[0].resolve({ success: true });
      await turn();
      expect(open.map((r) => r.command)).toEqual(['evaluate', 'pause']);
      expect(session.pauseIntent).toBeDefined();

      open[1].reject(refusal());
      await expect(first).resolves.toMatchObject({ status: 'rejected' });
      await turn();
      // The second starts now, finds nothing armed, and wakes the program itself.
      expect(open.map((r) => r.command)).toEqual(['evaluate', 'pause', 'evaluate']);
      open[2].resolve({ success: true });
      await turn();
      open[3].reject(refusal());
      await expect(second).resolves.toMatchObject({ status: 'rejected' });

      expect(session.pauseIntent).toBeUndefined();
    });

    it('keeps the first pause armed when a request that arrived beside it is refused after it was accepted', async () => {
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE, holdsBreakpointsWhilePauseArmed: true });
      const commands: string[] = [];
      let pauses = 0;
      proxy.sendDapRequest.mockImplementation((command: string) => {
        commands.push(command);
        if (command === 'pause' && ++pauses === 2) return Promise.reject(new Error('Thread is not running'));
        return Promise.resolve({ success: true });
      });

      const first = coordinator.requestPause(request(session, proxy, 25));
      const second = coordinator.requestPause(request(session, proxy, 25));
      await vi.advanceTimersByTimeAsync(25);
      await expect(first).resolves.toEqual({ status: 'pending' });
      const armed = session.pauseIntent;
      expect(armed).toBeDefined();
      await vi.advanceTimersByTimeAsync(25);
      await expect(second).resolves.toMatchObject({ status: 'rejected' });

      // One wake only: the second found the first's pause armed and did not evaluate under it.
      expect(commands).toEqual(['evaluate', 'pause', 'pause']);
      expect(session.pauseIntent).toBe(armed);
    });

    it('clears everything when the session ended under a second request', async () => {
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      proxy.sendDapRequest.mockResolvedValue({ success: true });
      const first = coordinator.requestPause(request(session, proxy, 25));
      await vi.advanceTimersByTimeAsync(25);
      await first;

      proxy.sendDapRequest.mockImplementation(() => {
        proxy.emit('exit');
        return Promise.resolve({ success: true });
      });
      await expect(coordinator.requestPause(request(session, proxy, 25))).resolves.toMatchObject({ status: 'rejected', ended: true });

      expect(session.pauseIntent).toBeUndefined();
    });

    it('answers observed when the session is paused at the end of the wait, though no event came after the wake', async () => {
      // The core reads the source line of a launch's first stop before it
      // reports it: the `stopped` event arrives during the wake, and PAUSED
      // is entered later with no second event.
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      proxy.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'evaluate') proxy.emit('stopped', { reason: 'pause', threadId: 1 });
        return Promise.resolve({ success: true });
      });

      const result = coordinator.requestPause(request(session, proxy, 25));
      await vi.advanceTimersByTimeAsync(10);
      session.lastStop = { reason: 'breakpoint' } as ManagedSession['lastStop'];
      setSessionStateForTest(session, SessionState.PAUSED);
      await vi.advanceTimersByTimeAsync(15);

      await expect(result).resolves.toEqual({ status: 'observed' });
      expect(session.pauseIntent).toBeUndefined();
    });

    it('clears the intent when the adapter refused the pause, whatever waits on it', async () => {
      const { proxy, session, coordinator } = fixture({ holdsBreakpointsWhilePauseArmed: true });
      const error = new Error('Thread is not running');
      proxy.sendDapRequest.mockRejectedValue(error);

      await expect(coordinator.requestPause(request(session, proxy))).resolves.toEqual({ status: 'rejected', error });

      expect(session.pauseIntent).toBeUndefined();
    });
  });

  describe('pausing from a partial stop (previousStop, issue #1599)', () => {
    it('sends pause instead of short-circuiting on previousStop, and skips wakeBeforePause', async () => {
      const { proxy, session, coordinator } = fixture({ pauseWakeExpression: WAKE });
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      session.lastStop = previousStop;
      setSessionStateForTest(session, SessionState.PAUSED);

      proxy.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'pause') {
          const nextStop = { reason: 'pause', threadId: 1, timestamp: 2 };
          recordStopScope(nextStop, true);
          session.lastStop = nextStop;
          proxy.emit('stopped', 1, 'pause', { reason: 'pause', threadId: 1, allThreadsStopped: true });
        }
        return Promise.resolve({ success: true });
      });

      await expect(coordinator.requestPause({
        ...request(session, proxy),
        threadId: 0,
        previousStop
      })).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual(['pause']);
      expect(session.pauseIntent).toBeUndefined();
    });

    it('returns observed without sending pause when a newer all-threads stop replaced previousStop before dispatch', async () => {
      const { proxy, session, coordinator } = fixture();
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      const allStop = { reason: 'breakpoint', threadId: 2, timestamp: 2 };
      recordStopScope(allStop, true);
      session.lastStop = allStop;
      setSessionStateForTest(session, SessionState.PAUSED);

      await expect(coordinator.requestPause({
        ...request(session, proxy),
        threadId: 0,
        previousStop
      })).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual([]);
    });

    it('rebases previousStop onto a newer partial stop for an unnamed pause and sends its own pause (Major 1)', async () => {
      const { proxy, session, coordinator } = fixture();
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      const otherPartial = { reason: 'pause', threadId: 9, timestamp: 2 };
      recordStopScope(otherPartial, false);
      session.lastStop = otherPartial;
      setSessionStateForTest(session, SessionState.PAUSED);

      proxy.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'pause') {
          const allStop = { reason: 'pause', threadId: 1, timestamp: 3 };
          recordStopScope(allStop, true);
          session.lastStop = allStop;
          proxy.emit('stopped', 1, 'pause', { reason: 'pause', threadId: 1, allThreadsStopped: true });
        }
        return Promise.resolve({ success: true });
      });

      await expect(coordinator.requestPause({
        ...request(session, proxy),
        threadId: 0,
        previousStop
      })).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual(['pause']);
      expect(proxy.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 0 });
    });

    it('returns unconfirmed (not observed) when a rebased partial-stop pause gets no new stop (kills mutant 3)', async () => {
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture();
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      const otherPartial = { reason: 'pause', threadId: 9, timestamp: 2 };
      recordStopScope(otherPartial, false);
      session.lastStop = otherPartial;
      setSessionStateForTest(session, SessionState.PAUSED);
      proxy.sendDapRequest.mockResolvedValue({ success: true });

      const result = coordinator.requestPause({
        ...request(session, proxy, 25),
        threadId: 0,
        previousStop
      });
      await vi.advanceTimersByTimeAsync(25);

      await expect(result).resolves.toEqual({ status: 'unconfirmed' });
      expect(commands(proxy)).toEqual(['pause']);
      expect(proxy.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 0 });
      expect(session.pauseIntent).toBeUndefined();
    });

    it('reuses a newer partial stop without sending when threadId matches the stopped thread (Major 1)', async () => {
      const { proxy, session, coordinator } = fixture();
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      const matchingPartial = { reason: 'pause', threadId: 9, timestamp: 2 };
      recordStopScope(matchingPartial, false);
      session.lastStop = matchingPartial;
      setSessionStateForTest(session, SessionState.PAUSED);

      await expect(coordinator.requestPause({
        ...request(session, proxy),
        threadId: 9,
        previousStop
      })).resolves.toEqual({ status: 'observed' });

      expect(commands(proxy)).toEqual([]);
    });

    it('returns unconfirmed and clears intent when no new stopped event arrives after pause from previousStop', async () => {
      vi.useFakeTimers();
      const { proxy, session, coordinator } = fixture();
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      session.lastStop = previousStop;
      setSessionStateForTest(session, SessionState.PAUSED);
      proxy.sendDapRequest.mockResolvedValue({ success: true });

      const result = coordinator.requestPause({
        ...request(session, proxy, 25),
        previousStop
      });
      await vi.advanceTimersByTimeAsync(25);

      await expect(result).resolves.toEqual({ status: 'unconfirmed' });
      expect(commands(proxy)).toEqual(['pause']);
      expect(session.pauseIntent).toBeUndefined();
    });

    it('returns rejected (not observed) when pause from previousStop is rejected with no new stop', async () => {
      const { proxy, session, coordinator } = fixture();
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      session.lastStop = previousStop;
      setSessionStateForTest(session, SessionState.PAUSED);
      const error = new Error('pause refused');
      proxy.sendDapRequest.mockRejectedValue(error);

      await expect(coordinator.requestPause({
        ...request(session, proxy),
        previousStop
      })).resolves.toEqual({ status: 'rejected', error });
      expect(session.pauseIntent).toBeUndefined();
    });

    it('does not dispatch a queued pause when the session ended during the earlier pause', async () => {
      const { proxy, session, coordinator } = fixture();
      const previousStop = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
      recordStopScope(previousStop, false);
      session.lastStop = previousStop;
      setSessionStateForTest(session, SessionState.PAUSED);
      proxy.sendDapRequest.mockResolvedValue({ success: true });

      const first = coordinator.requestPause({
        ...request(session, proxy, 50),
        threadId: 0,
        previousStop
      });
      const second = coordinator.requestPause({
        ...request(session, proxy, 50),
        threadId: 0,
        previousStop
      });

      setSessionStateForTest(session, SessionState.STOPPED);
      proxy.emit('exited');

      await expect(first).resolves.toMatchObject({ status: 'rejected', ended: true });
      await expect(second).resolves.toMatchObject({ status: 'rejected', ended: true });
      expect(commands(proxy)).toEqual(['pause']);
    });
  });
});
