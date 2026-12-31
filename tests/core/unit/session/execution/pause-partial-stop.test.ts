/**
 * Issue #1599: pause_execution at a partial stop (allThreadsStopped: false)
 * must not short-circuit with "Already paused". The server sends the pause to
 * the engine and reports what happened; "Already paused" stays only when every
 * thread is known to be stopped (or the caller named the already-stopped thread).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DartAdapterPolicy,
  DebugLanguage,
  JavaAdapterPolicy,
  JsDebugAdapterPolicy,
  SessionState,
  type AdapterPolicy
} from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { SessionManager } from '../../../../../src/session/session-manager.js';
import { createMockDependencies, overridePolicy } from '../session-manager-test-utils.js';

function makeManager() {
  const dependencies = createMockDependencies();
  const sessionManager = new SessionManager(
    { logDirBase: '/tmp/test-pause-partial-stop' },
    dependencies
  );
  return { sessionManager, dependencies };
}

async function createStoppedSession(
  sessionManager: SessionManager,
  dependencies: ReturnType<typeof createMockDependencies>,
  stopBody: DebugProtocol.StoppedEvent['body'],
  policyOverrides?: Partial<AdapterPolicy>
) {
  if (policyOverrides) {
    overridePolicy(sessionManager, policyOverrides);
    const base = (sessionManager as unknown as { selectPolicy: (lang: DebugLanguage) => AdapterPolicy }).selectPolicy.bind(sessionManager);
    vi.spyOn(sessionManager as unknown as { selectPolicy: (lang: DebugLanguage) => AdapterPolicy }, 'selectPolicy')
      .mockImplementation((language: DebugLanguage) => ({ ...base(language), ...policyOverrides }));
  }
  const session = await sessionManager.createSession({
    language: DebugLanguage.MOCK,
    executablePath: 'java'
  });
  await sessionManager.startDebugging(session.id, 'Main.java', [], { stopOnEntry: true });
  await vi.runAllTimersAsync();
  dependencies.mockProxyManager.simulateStopped(stopBody.threadId ?? 1, stopBody.reason, stopBody);
  await vi.runAllTimersAsync();
  return session;
}

describe('pause_execution at a partial stop (issue #1599)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('records allThreadsStopped on session.lastStop when the adapter reports it', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(sessionManager, dependencies, {
      reason: 'breakpoint',
      threadId: 7,
      allThreadsStopped: false
    });

    expect(sessionManager.getSession(session.id)?.lastStop).toMatchObject({
      reason: 'breakpoint',
      threadId: 7,
      allThreadsStopped: false
    });
  });

  it('sends pause (threadId 0 under pauseAllThreads) when paused at an allThreadsStopped: false stop with no threadId', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const sent: Array<{ command: string; args: unknown }> = [];
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: unknown) => {
      sent.push({ command, args });
      if (command === 'pause') {
        process.nextTick(() => {
          dependencies.mockProxyManager.simulateStopped(1, 'pause', {
            reason: 'pause',
            threadId: 1,
            allThreadsStopped: true
          });
        });
        return { success: true };
      }
      if (command === 'stackTrace') {
        return {
          success: true,
          body: {
            stackFrames: [{ id: 10, name: 'Main.hit', source: { path: '/app/Main.java' }, line: 13, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') {
        return { success: true, body: { scopes: [] } };
      }
      return { success: true };
    });

    const result = await sessionManager.pause(session.id);

    expect(sent[0]).toEqual({ command: 'pause', args: { threadId: 0 } });
    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.message).toBe('Paused');
    expect(result.data?.stopReason).toBe('pause');
    expect(result.data?.location).toEqual({ file: '/app/Main.java', line: 13, column: 0 });
    expect(sessionManager.getSession(session.id)?.lastStop).toMatchObject({
      reason: 'pause',
      threadId: 1,
      allThreadsStopped: true
    });

    // A subsequent pause with no threadId now sees allThreadsStopped: true and answers Already paused without sending.
    sent.length = 0;
    const second = await sessionManager.pause(session.id);
    expect(sent).toEqual([]);
    expect(second.success).toBe(true);
    expect(second.state).toBe(SessionState.PAUSED);
    expect(second.data?.message).toBe('Already paused');
    expect(second.data?.stopReason).toBe('pause');
  });

  it('still answers Already paused and sends nothing at an allThreadsStopped: true stop', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 1, allThreadsStopped: true },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const spy = vi.fn();
    dependencies.mockProxyManager.sendDapRequest = spy;

    const result = await sessionManager.pause(session.id);

    expect(spy).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.message).toBe('Already paused');
    expect(result.data?.stopReason).toBe('breakpoint');
  });

  it('still answers Already paused and sends nothing when allThreadsStopped was omitted', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(sessionManager, dependencies, {
      reason: 'breakpoint',
      threadId: 1
    });

    const spy = vi.fn();
    dependencies.mockProxyManager.sendDapRequest = spy;

    const result = await sessionManager.pause(session.id);

    expect(spy).not.toHaveBeenCalled();
    expect(result.data?.message).toBe('Already paused');
    expect(result.data?.stopReason).toBe('breakpoint');
  });

  it('answers Already paused when naming the thread already held at a partial stop, and sends pause for another thread', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const spy = vi.fn().mockImplementation(async (command: string) => {
      if (command === 'pause') {
        process.nextTick(() => {
          dependencies.mockProxyManager.simulateStopped(9, 'pause', {
            reason: 'pause',
            threadId: 9,
            allThreadsStopped: false
          });
        });
      }
      if (command === 'stackTrace') {
        return {
          success: true,
          body: {
            stackFrames: [{ id: 11, name: 'Main.spin', source: { path: '/app/Main.java' }, line: 22, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });
    dependencies.mockProxyManager.sendDapRequest = spy;

    const sameThread = await sessionManager.pause(session.id, 7);
    expect(spy).not.toHaveBeenCalled();
    expect(sameThread.data?.message).toBe('Already paused');
    expect(sameThread.data?.stopReason).toBe('breakpoint');

    const otherThread = await sessionManager.pause(session.id, 9);
    expect(spy).toHaveBeenCalledWith('pause', { threadId: 9 });
    expect(otherThread.success).toBe(true);
    expect(otherThread.data?.message).toBe('Paused');
    expect(otherThread.data?.stopReason).toBe('pause');
    expect(otherThread.data?.location).toEqual({ file: '/app/Main.java', line: 22, column: 0 });
  });

  it('keeps Already paused and sends zero DAP requests on a js-debug-shaped session (allThreadsStopped: false, no pauseAllThreads)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 0, allThreadsStopped: false },
      { getAttachBehavior: JsDebugAdapterPolicy.getAttachBehavior }
    );

    const spy = vi.fn();
    dependencies.mockProxyManager.sendDapRequest = spy;

    const result = await sessionManager.pause(session.id);

    expect(spy).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.message).toBe('Already paused');
    expect(result.data?.stopReason).toBe('breakpoint');
    expect(result.data?.pending).toBeUndefined();
    expect(sessionManager.getSession(session.id)?.pauseIntent).toBeUndefined();
  });

  it('keeps Already paused and sends zero DAP requests on a Dart-shaped session (allThreadsStopped: false, no pauseAllThreads)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 1, allThreadsStopped: false },
      { getAttachBehavior: DartAdapterPolicy.getAttachBehavior }
    );

    const spy = vi.fn();
    dependencies.mockProxyManager.sendDapRequest = spy;

    const result = await sessionManager.pause(session.id);

    expect(spy).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.message).toBe('Already paused');
    expect(result.data?.stopReason).toBe('breakpoint');
    expect(result.data?.pending).toBeUndefined();
  });

  it('propagates rejection instead of falsely observing the old partial stop', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockRejectedValue(new Error('pause refused'));

    await expect(sessionManager.pause(session.id)).rejects.toThrow('pause refused');
    expect(sessionManager.getSession(session.id)?.lastStop).toMatchObject({
      reason: 'breakpoint',
      threadId: 7,
      allThreadsStopped: false
    });
  });

  it('answers pending rather than falsely observing the old partial stop when no new stopped event arrives', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockResolvedValue({ success: true });

    const promise = sessionManager.pause(session.id);
    await vi.advanceTimersByTimeAsync(6000);
    const result = await promise;

    expect(result.success).toBe(true);
    expect(result.data?.pending).toBe(true);
    expect(result.data?.stopReason).toBeUndefined();
  });
});
