/**
 * restart_debugging (issue #238) — SessionManager layer.
 *
 * Also pins the fix for a latent bug: startDebugging on a session with a
 * LIVE proxy used to call closeSession (which removes the session from the
 * store) and then update state on the removed session — destroying the
 * session and surfacing "Session not found".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { DebugLanguage, MockAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { createMockDependencies } from './session-manager-test-utils.js';
import { internals } from '../../../test-utils/helpers/operations-internals.js';
import { setSessionStateForTest } from '../../../test-utils/helpers/session-state.js';

describe('SessionManager - restart and relaunch', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;
  let config: SessionManagerConfig;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    config = {
      logDirBase: '/tmp/test-sessions',
      defaultDapLaunchArgs: {
        stopOnEntry: true,
        justMyCode: true
      }
    };
    sessionManager = new SessionManager(config, dependencies);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    dependencies.mockProxyManager.reset();
  });

  async function createLaunchedSession(script = 'test.py') {
    const session = await sessionManager.createSession({
      language: DebugLanguage.MOCK,
      executablePath: 'python'
    });
    await sessionManager.startDebugging(session.id, script);
    await vi.runAllTimersAsync();
    return session;
  }

  describe('output buffer isolation across restarts (issue #358)', () => {
    it('a stale output handler from the previous launch cannot write into the new buffer', async () => {
      const session = await createLaunchedSession();

      // Capture the launch-1 output handler exactly as the proxy holds it.
      const oldHandlers = dependencies.mockProxyManager.listeners('output');
      expect(oldHandlers.length).toBeGreaterThan(0);
      const oldHandler = oldHandlers[0] as (body: unknown) => void;

      dependencies.mockProxyManager.emit('output', { category: 'stdout', output: 'from run 1\n' });
      const bufferBefore = sessionManager.getSession(session.id)?.outputBuffer;
      expect(bufferBefore?.read(0, 100).entries.some(e => e.output.includes('from run 1'))).toBe(true);

      // Relaunch: installs a fresh buffer and fresh handlers.
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      const bufferAfter = sessionManager.getSession(session.id)?.outputBuffer;
      expect(bufferAfter).not.toBe(bufferBefore);

      // The race (issue #358): an event still in flight from run 1 fires the
      // OLD handler after the swap. It must land in the OLD buffer, never in
      // the new one where it would take an early seq.
      oldHandler({ category: 'stdout', output: 'stale logpoint from run 1\n' });

      // The new buffer must be untouched — before the fix the stale event
      // landed here with seq 1, reordering the fresh run's output.
      expect(bufferAfter!.read(0, 100).entries).toEqual([]);

      // The stale event stayed with its own launch's buffer.
      expect(bufferBefore!.read(0, 100).entries.some(e => e.output.includes('stale logpoint'))).toBe(true);
    });
  });

  describe('start_debugging on a live-proxy session (landmine regression)', () => {
    it('relaunches instead of destroying the session', async () => {
      const session = await createLaunchedSession();
      expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.PAUSED);

      const result = await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      expect(result.success).toBe(true);
      expect(sessionManager.getSession(session.id)).toBeDefined();
      expect(dependencies.mockProxyManager.stopCalls).toBeGreaterThanOrEqual(1);
      expect(dependencies.mockProxyManager.startCalls).toHaveLength(2);
    });
  });

  describe('per-launch breakpoint state reset', () => {
    it('clears stale verified state when a new launch begins', async () => {
      const session = await createLaunchedSession();
      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      expect(bp.verified).toBe(true); // mock default verifies live sets

      dependencies.mockProxyManager.simulateEvent('terminated');
      await vi.runAllTimersAsync();

      // Relaunch that dies during startup: the per-launch reset must already
      // have cleared verified/message — nothing else will overwrite them.
      dependencies.mockProxyManager.shouldFailStart = true;
      await sessionManager.startDebugging(session.id, 'test.py').catch(() => {});
      await vi.runAllTimersAsync();

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(false);
      expect(stored.message).toBeUndefined();
      expect(stored.adapterId).toBeUndefined();
    });
  });

  describe('breakpoints set between launches (issues #793/#806)', () => {
    it('accepts a breakpoint after the program exited and carries it into the next startDebugging', async () => {
      const session = await createLaunchedSession();
      dependencies.mockProxyManager.simulateEvent('terminated');
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.sessionLifecycle).toBe('terminated');

      // Refused with SessionTerminatedError before #806: remove/list/clear were
      // accepted in this state, set was not.
      const { breakpoint, warning } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });
      expect(breakpoint.verified).toBe(false);
      expect(warning).toBeUndefined();

      const result = await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      expect(result.success).toBe(true);
      const startCalls = dependencies.mockProxyManager.startCalls;
      expect(startCalls).toHaveLength(2);
      expect(startCalls[1].initialBreakpoints).toEqual([
        expect.objectContaining({ file: 'test.py', line: 20 })
      ]);
    });
  });

  describe('restartDebugging', () => {
    it('replays the last launch with identical config and re-applies breakpoints', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      await sessionManager.startDebugging(
        session.id, 'test.py', ['--flag'], { stopOnEntry: true }, undefined, { custom: 'cfg' }
      );
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.simulateEvent('terminated');
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.sessionLifecycle).toBe('terminated');

      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
      const startCalls = dependencies.mockProxyManager.startCalls;
      expect(startCalls).toHaveLength(2);
      expect(startCalls[1].scriptPath).toBe(startCalls[0].scriptPath);
      expect(startCalls[1].scriptArgs).toEqual(['--flag']);
      expect(startCalls[1].initialBreakpoints).toEqual([
        expect.objectContaining({ file: 'test.py', line: 10 })
      ]);
      const data = result.data as { breakpointsReapplied?: number; outputReset?: boolean };
      expect(data.breakpointsReapplied).toBe(1);
      expect(data.outputReset).toBe(true);
    });

    it('carries a startDebugging warning through the restart data merge (#308 join fix)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      // A function breakpoint the mock never verifies -> startDebugging emits
      // a data.warning that the restart merge must preserve, not clobber.
      await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'main' });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.simulateEvent('terminated');
      await vi.runAllTimersAsync();

      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
      const data = result.data as { warning?: string; breakpointsReapplied?: number };
      expect(data.warning).toMatch(/not bound at launch/);
      expect(data.breakpointsReapplied).toBe(0);
    });

    it('refuses when the session has never been launched', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      const result = await sessionManager.restartDebugging(session.id);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Nothing to restart');
    });

    it('refuses when only a dry run has been performed', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py', undefined, undefined, true);
      await vi.runAllTimersAsync();

      const result = await sessionManager.restartDebugging(session.id);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Nothing to restart');
    });

    it('a launch supersedes an earlier attach: the session is a launch again, and restart replays it (#238)', async () => {
      const session = await createLaunchedSession();
      const run = sessionManager.getSession(session.id)!.run;
      // As attach_to_process leaves it.
      run.attachMode = true;
      run.attachLocality = 'remote';

      await sessionManager.startDebugging(session.id, 'again.py');
      await vi.runAllTimersAsync();

      expect(run.attachMode).toBe(false);
      expect(run.attachLocality).toBeUndefined();
      const result = await sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();
      expect(result.error ?? '').not.toMatch(/attach/i);
      expect(result.success).toBe(true);
    });

    it('refuses attach sessions with an attach-specific error', async () => {
      const session = await createLaunchedSession();
      sessionManager.getSession(session.id)!.run.attachMode = true;

      const result = await sessionManager.restartDebugging(session.id);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/attach/i);
    });

    // A second restart while the first is replaying is refused; that lives in
    // session-manager-in-flight-guard.test.ts, which parks the proxy start on
    // an explicit gate rather than relying on timer interleaving, and covers
    // the other five pairings besides.

    it('allows restart from ERROR state (crash recovery)', async () => {
      const session = await createLaunchedSession();
      dependencies.mockProxyManager.simulateExit(1, undefined);
      await vi.runAllTimersAsync();

      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
    });

    it('restarts a session left INITIALIZING by a start that already returned (issue #711)', async () => {
      // A readiness wait that hits its ceiling returns with the session still
      // INITIALIZING. The old state-based check then refused every restart of
      // it forever ("wait for the current start to complete" — it had). What
      // matters is whether a start is in flight, and none is; the in-flight
      // refusal itself is pinned in session-manager-in-flight-guard.test.ts.
      const session = await createLaunchedSession();
      setSessionStateForTest(sessionManager.getSession(session.id)!, SessionState.INITIALIZING);

      const result = await sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();

      expect(result.success).toBe(true);
    });
  });

  // The per-attempt reset exists so a new attempt is never judged on the
  // previous run's evidence. lastStop is part of that evidence: a start that
  // dies before a proxy exists (a cpp compile error, executable resolution,
  // the adapter lease) emits no stop of its own, so anything still on the
  // session is the PREVIOUS run's — and the terminal projection would list it
  // as this attempt's (issues #720/#731).
  describe('per-attempt terminal evidence reset (issue #720)', () => {
    /** Fail the launch before any proxy exists, the way a pre-spawn error does. */
    function failBeforeProxy(): void {
      vi.spyOn(internals(sessionManager).proxyLauncher, 'start').mockRejectedValue(
        new Error('compile failed before the proxy was spawned')
      );
    }

    it('drops the previous run\'s lastStop when a relaunch fails before the proxy starts', async () => {
      const session = await createLaunchedSession();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.lastStop?.reason).toBe('breakpoint');

      failBeforeProxy();
      const result = await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      expect(result.success).toBe(false);
      expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.ERROR);
      const listed = sessionManager.getAllSessions().find((s) => s.id === session.id);
      expect(listed).not.toHaveProperty('lastStop');
    });

    it('drops the previous run\'s lastStop when an attach fails before the proxy starts', async () => {
      const session = await createLaunchedSession();
      dependencies.mockProxyManager.simulateStopped(1, 'exception');
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.lastStop?.reason).toBe('exception');

      failBeforeProxy();
      const result = await sessionManager.attachToProcess(session.id, { host: 'localhost', port: 5678 });
      await vi.runAllTimersAsync();

      expect(result.success).toBe(false);
      expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.ERROR);
      const listed = sessionManager.getAllSessions().find((s) => s.id === session.id);
      expect(listed).not.toHaveProperty('lastStop');
    });
  });

  describe('hot restart through DAP restart (issue #876)', () => {
    /** The facade's policy lookup, which the launcher reads: the mock policy pinned for the native restart. */
    function pinNativeRestart() {
      vi.spyOn(sessionManager as unknown as { selectPolicy: (l: string) => AdapterPolicy }, 'selectPolicy')
        .mockReturnValue({ ...MockAdapterPolicy, restartViaDapRequest: true } as AdapterPolicy);
    }

    async function pausedLaunchedSession(options: { pinned?: boolean } = {}) {
      if (options.pinned !== false) pinNativeRestart();
      const session = await createLaunchedSession();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.dapRequestCalls = [];
      return session;
    }

    function restartRequests() {
      return dependencies.mockProxyManager.dapRequestCalls.filter((c) => c.command === 'restart');
    }

    it('sends DAP restart instead of relaunching when the adapter advertises supportsRestartRequest, and answers the stop that follows', async () => {
      const session = await pausedLaunchedSession();
      dependencies.mockProxyManager.emit('adapter-capabilities', { supportsRestartRequest: true });

      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.advanceTimersByTimeAsync(20);
      expect(restartRequests()).toHaveLength(1);
      // The re-run program reaches its breakpoint on a new thread, as a hot restart does.
      dependencies.mockProxyManager.simulateStopped(2, 'breakpoint');
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
      expect(dependencies.mockProxyManager.startCalls, 'no relaunch').toHaveLength(1);
      expect(result.state).toBe(SessionState.PAUSED);
      const data = result.data as { hotRestart?: boolean; outputReset?: boolean; reason?: string; breakpointsReapplied?: number };
      expect(data.hotRestart).toBe(true);
      expect(data.outputReset, 'the output buffer is kept: same process').toBeUndefined();
      expect(data.reason).toBe('breakpoint');
    });

    it('answers pending when the re-run program has not stopped within the hold', async () => {
      const session = await pausedLaunchedSession();
      dependencies.mockProxyManager.emit('adapter-capabilities', { supportsRestartRequest: true });

      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
      expect(restartRequests()).toHaveLength(1);
      expect(result.state).toBe(SessionState.RUNNING);
      const data = result.data as { hotRestart?: boolean; pending?: boolean };
      expect(data.hotRestart).toBe(true);
      expect(data.pending).toBe(true);
    });

    it('keeps terminate-and-relaunch for an adapter that advertises restart but is not pinned for it (js-debug relaunches through a child session this proxy does not follow)', async () => {
      const session = await pausedLaunchedSession({ pinned: false });
      dependencies.mockProxyManager.emit('adapter-capabilities', { supportsRestartRequest: true });

      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
      expect(restartRequests()).toHaveLength(0);
      expect(dependencies.mockProxyManager.startCalls).toHaveLength(2);
      expect((result.data as { hotRestart?: boolean; outputReset?: boolean }).hotRestart).toBeUndefined();
      expect((result.data as { outputReset?: boolean }).outputReset).toBe(true);
    });

    it('keeps terminate-and-relaunch for a pinned adapter that does not advertise restart', async () => {
      const session = await pausedLaunchedSession();

      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
      expect(restartRequests()).toHaveLength(0);
      expect(dependencies.mockProxyManager.startCalls).toHaveLength(2);
      expect((result.data as { hotRestart?: boolean }).hotRestart).toBeUndefined();
    });

    it('restarts an attach session when the adapter advertises restart, and says why when it does not', async () => {
      const session = await pausedLaunchedSession();
      sessionManager.getSession(session.id)!.run.attachMode = true;

      const refused = await sessionManager.restartDebugging(session.id);
      expect(refused.success).toBe(false);
      expect(refused.error).toMatch(/restart request/);

      dependencies.mockProxyManager.emit('adapter-capabilities', { supportsRestartRequest: true });
      const restartPromise = sessionManager.restartDebugging(session.id);
      await vi.advanceTimersByTimeAsync(20);
      dependencies.mockProxyManager.simulateStopped(2, 'breakpoint');
      await vi.runAllTimersAsync();
      const result = await restartPromise;

      expect(result.success).toBe(true);
      expect(restartRequests()).toHaveLength(1);
      expect((result.data as { hotRestart?: boolean }).hotRestart).toBe(true);
    });
  });

});
