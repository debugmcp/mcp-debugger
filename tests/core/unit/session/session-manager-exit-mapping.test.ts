/**
 * SessionManager proxy-exit → session-state mapping (issue #258)
 *
 * The proxy's terminal statuses reach SessionManager as an 'exit' event
 * carrying (code, signal, expected). `expected` distinguishes orderly
 * debuggee termination (terminated/exited DAP event seen, or shutdown
 * underway) from an adapter dying or dropping the socket mid-run. A clean
 * or crashing debuggee must land the session in STOPPED — ERROR is
 * reserved for genuine infrastructure failures.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { DebugLanguage, SessionState } from '@debugmcp/shared';
import path from 'node:path';
import { createMockDependencies } from './session-manager-test-utils.js';

describe('SessionManager - proxy exit mapping (issue #258)', () => {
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

  /** Create a session and drive it into RUNNING (stopOnEntry: false). */
  async function startRunningSession(): Promise<string> {
    const session = await sessionManager.createSession({
      language: DebugLanguage.MOCK,
      executablePath: 'python'
    });
    await sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.RUNNING);
    return session.id;
  }

  it('maps an expected codeless exit to STOPPED (rdbg closes the socket after terminating)', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('exit', null, undefined, true);

    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.STOPPED);
  });

  it('maps an expected non-zero exit to STOPPED without a debuggee exit code', async () => {
    const sessionId = await startRunningSession();

    // rdbg status is authoritative only through the worker's synthesized exited.
    dependencies.mockProxyManager.simulateEvent('exit', 1, undefined, true);

    const session = sessionManager.getSession(sessionId);
    expect(session?.state).toBe(SessionState.STOPPED);
    expect(session?.exitCode).toBeUndefined();
  });

  it('maps an unexpected clean exit (code 0) to STOPPED', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('exit', 0, undefined, false);

    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.STOPPED);
  });

  it('maps an unexpected codeless exit to ERROR (socket dropped mid-run)', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('exit', null, undefined, false);

    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.ERROR);
  });

  it('maps an unexpected non-zero exit to ERROR (adapter died mid-run)', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('exit', 134, undefined, false);

    const session = sessionManager.getSession(sessionId);
    expect(session?.state).toBe(SessionState.ERROR);
    expect(session?.lastProxyExit).toEqual({ code: 134, signal: undefined, expected: false });
    expect(session?.failureDiagnostics).toEqual({
      proxyLogPath: path.join(session!.logDir!, `proxy-${sessionId}.log`),
      proxyLogResource: `debug://sessions/${sessionId}/proxy-log`
    });
    expect(sessionManager.getAllSessions().find(({ id }) => id === sessionId)?.diagnostics).toEqual(
      session?.failureDiagnostics
    );

    await vi.waitFor(() => {
      expect(dependencies.mockLogger.error).toHaveBeenCalledWith(
        `[SessionManager] Detailed error in proxyExit for session ${sessionId}:`,
        expect.objectContaining({
          message: 'Debug proxy exited unexpectedly (code=134)',
          proxyLogPath: session?.failureDiagnostics?.proxyLogPath
        })
      );
    });
  });

  it('quotes the adapter last stderr line in the exit record and the failure message (issue #897)', async () => {
    const sessionId = await startRunningSession();
    dependencies.mockProxyManager.adapterStderrTail = ['Error: boom', '    at crash (adapter.js:1)'];

    dependencies.mockProxyManager.simulateEvent('exit', 134, undefined, false);

    const session = sessionManager.getSession(sessionId);
    expect(session?.state).toBe(SessionState.ERROR);
    expect(session?.lastProxyExit).toEqual({ code: 134, signal: undefined, expected: false, stderrLine: 'Error: boom' });
    await vi.waitFor(() => {
      expect(dependencies.mockLogger.error).toHaveBeenCalledWith(
        `[SessionManager] Detailed error in proxyExit for session ${sessionId}:`,
        expect.objectContaining({
          message: 'Debug proxy exited unexpectedly (code=134); adapter stderr: "Error: boom"'
        })
      );
    });
  });

  it('quotes the adapter last stderr line after a proxy error report that does not carry it (issue #897)', async () => {
    // The worker's error report outruns the terminal status behind it, and
    // the launcher prefers lastProxyError — so the tail has to be quoted here.
    const sessionId = await startRunningSession();
    dependencies.mockProxyManager.adapterStderrTail = ['Error: Cannot find module debugpy', '    at load (adapter.js:1)'];

    dependencies.mockProxyManager.simulateEvent('error', new Error('DAP client error: read ECONNRESET'));

    expect(sessionManager.getSession(sessionId)?.lastProxyError).toBe(
      'DAP client error: read ECONNRESET; adapter stderr: "Error: Cannot find module debugpy"'
    );
  });

  it('does not repeat a stderr line the proxy error report already quotes (issue #897)', async () => {
    const sessionId = await startRunningSession();
    dependencies.mockProxyManager.adapterStderrTail = ['[ERROR codelldb::debug_session] Could not attach: no process found with process ID 4'];

    dependencies.mockProxyManager.simulateEvent(
      'error',
      new Error('Critical initialization error: Could not attach: no process found with process ID 4')
    );

    expect(sessionManager.getSession(sessionId)?.lastProxyError).toBe(
      'Critical initialization error: Could not attach: no process found with process ID 4'
    );
  });

  it('persists the same diagnostics for a proxy error event', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('error', new Error('adapter socket closed'));

    const session = sessionManager.getSession(sessionId);
    expect(session?.state).toBe(SessionState.ERROR);
    expect(session?.failureDiagnostics?.proxyLogPath).toBe(
      path.join(session!.logDir!, `proxy-${sessionId}.log`)
    );
  });

  it('keeps the legacy mapping when expected is absent: clean proxy exit → STOPPED', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('exit', 0, undefined, undefined);

    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.STOPPED);
  });

  it('keeps the legacy mapping when expected is absent: proxy crash → ERROR', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('exit', 1, 'SIGKILL', undefined);

    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.ERROR);
  });

  it('ignores a late exit after terminated already stopped the session', async () => {
    const sessionId = await startRunningSession();

    dependencies.mockProxyManager.simulateEvent('terminated');
    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.STOPPED);

    // The trailing status-driven exit (listeners already stripped) must not
    // flip the state to ERROR
    dependencies.mockProxyManager.simulateEvent('exit', 1, undefined, false);

    expect(sessionManager.getSession(sessionId)?.state).toBe(SessionState.STOPPED);
  });
});
