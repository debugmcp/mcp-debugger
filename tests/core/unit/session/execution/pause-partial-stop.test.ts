/**
 * Issue #1599: pause_execution at a partial stop (allThreadsStopped: false)
 * under a policy that pins pauseAllThreads: true must not short-circuit with
 * "Already paused". The fact is held privately keyed by stop identity (never
 * added to published stop records), queued pauses are judged against the stop
 * current when their turn starts, partial-stop grace expiry clears intent and
 * answers truthfully, and a verified all-threads pause on a different thread
 * appends a note naming the earlier partial stop.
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
import { handleListDebugSessions } from '../../../../../src/server/handlers/session-tools.js';
import { getStackTraceTool } from '../../../../../src/server/handlers/inspection-tools.js';
import type { ToolContext } from '../../../../../src/server/tool-context.js';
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

  it('keeps allThreadsStopped out of session.lastStop, session list rows, waitForStop, and stack answers', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
      if (command === 'stackTrace') {
        return {
          success: true,
          body: {
            stackFrames: [{ id: 10, name: 'Main.hit', source: { path: '/app/Main.java' }, line: 13, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });

    const stored = sessionManager.getSession(session.id)?.lastStop;
    expect(stored).toMatchObject({ reason: 'breakpoint', threadId: 7 });
    expect(stored).not.toHaveProperty('allThreadsStopped');

    const listed = sessionManager.getAllSessions().find(s => s.id === session.id);
    expect(listed?.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 7 });
    expect(listed?.lastStop).not.toHaveProperty('allThreadsStopped');

    const waited = await sessionManager.waitForStop(session.id, 1000);
    expect(waited.data?.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 7 });
    expect(waited.data?.lastStop).not.toHaveProperty('allThreadsStopped');

    // Exercise the MCP server tool handlers directly for list_debug_sessions and get_stack_trace.
    const toolCtx = {
      sessionManager,
      logger: dependencies.logger,
      environment: dependencies.environment,
      fileSystem: dependencies.fileSystem,
      idlePolicy: { idleMs: 0 },
      getStackTrace: async (sid: string, includeInternals?: boolean, tid?: number) => {
        const result = await sessionManager.getStackTraceDetailed(sid, tid ?? 7, includeInternals);
        const stop = sessionManager.getSession(sid)?.lastStop;
        return { ...result, stopAtRead: stop ? { ...stop } : null };
      }
    } as unknown as ToolContext;

    const listResult = await handleListDebugSessions(toolCtx);
    const listPayload = JSON.parse((listResult.content[0] as { text: string }).text);
    const listRow = listPayload.sessions.find((s: { id: string }) => s.id === session.id);
    expect(listRow?.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 7 });
    expect(listRow?.lastStop).not.toHaveProperty('allThreadsStopped');
    expect(JSON.stringify(listRow)).not.toContain('allThreadsStopped');

    const stackResult = await getStackTraceTool(toolCtx, { sessionId: session.id, includeInternals: false }, 'get_stack_trace');
    const stackPayload = JSON.parse((stackResult.content[0] as { text: string }).text);
    expect(stackPayload.success).toBe(true);
    expect(stackPayload.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 7 });
    expect(stackPayload.lastStop).not.toHaveProperty('allThreadsStopped');
    expect(JSON.stringify(stackPayload)).not.toContain('allThreadsStopped');
  });

  it('sends pause (threadId 0 under pauseAllThreads) when paused at an allThreadsStopped: false stop with no threadId, and appends earlier-stop note on thread change', async () => {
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
            stackFrames: [{ id: 10, name: 'Main.main', source: { path: '/app/Main.java' }, line: 19, column: 0 }],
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
    expect(result.data?.location).toEqual({ file: '/app/Main.java', line: 19, column: 0 });
    expect(result.data?.note).toContain(
      'The earlier breakpoint stop was on thread 7. If it is still stopped, get_stack_trace with threadId 7 reads its current stack.'
    );
    expect(sessionManager.getSession(session.id)?.lastStop).toMatchObject({
      reason: 'pause',
      threadId: 1
    });
    expect(sessionManager.getSession(session.id)?.lastStop).not.toHaveProperty('allThreadsStopped');

    // A subsequent pause with no threadId now sees allThreadsStopped: true and answers Already paused without sending.
    sent.length = 0;
    const second = await sessionManager.pause(session.id);
    expect(sent).toEqual([]);
    expect(second.success).toBe(true);
    expect(second.state).toBe(SessionState.PAUSED);
    expect(second.data?.message).toBe('Already paused');
    expect(second.data?.stopReason).toBe('pause');
  });

  it('preserves an existing landing note when appending the earlier-stop sentence, and omits the sentence when the thread did not change or allThreadsStopped was not true', async () => {
    // Same thread: no earlier-stop sentence.
    {
      const { sessionManager, dependencies } = makeManager();
      const session = await createStoppedSession(
        sessionManager,
        dependencies,
        { reason: 'breakpoint', threadId: 1, allThreadsStopped: false },
        { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
      );
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'pause') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'pause', {
              reason: 'pause',
              threadId: 1,
              allThreadsStopped: true
            });
          });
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
        if (command === 'scopes') return { success: true, body: { scopes: [] } };
        return { success: true };
      });

      const result = await sessionManager.pause(session.id);
      expect(result.data?.note ?? '').not.toContain('The earlier');
    }

    // Existing landing note (internal paused frame) is preserved alongside the earlier-stop sentence.
    {
      const { sessionManager, dependencies } = makeManager();
      const session = await createStoppedSession(
        sessionManager,
        dependencies,
        { reason: 'breakpoint', threadId: 612, allThreadsStopped: false },
        {
          getAttachBehavior: JavaAdapterPolicy.getAttachBehavior,
          isInternalFrame: JavaAdapterPolicy.isInternalFrame,
          filterStackFrames: JavaAdapterPolicy.filterStackFrames
        }
      );
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'pause') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'pause', {
              reason: 'pause',
              threadId: 1,
              allThreadsStopped: true
            });
          });
        }
        if (command === 'stackTrace') {
          return {
            success: true,
            body: {
              stackFrames: [
                { id: 9, name: 'java.lang.Thread.sleep0', source: { name: 'java/lang/Thread.java' }, line: -1, column: 0 },
                { id: 10, name: 'Main.main', source: { path: '/app/Main.java' }, line: 19, column: 0 }
              ],
              totalFrames: 2
            }
          };
        }
        if (command === 'scopes') return { success: true, body: { scopes: [] } };
        return { success: true };
      });

      const result = await sessionManager.pause(session.id);
      expect(result.data?.note).toContain('java.lang.Thread.sleep0');
      expect(result.data?.note).toContain(
        'The earlier breakpoint stop was on thread 612. If it is still stopped, get_stack_trace with threadId 612 reads its current stack.'
      );
    }

    // Malformed truthy allThreadsStopped ('true' or 1) does not count as a verified all-threads pause.
    for (const malformedTrue of ['true', 1]) {
      const { sessionManager, dependencies } = makeManager();
      const session = await createStoppedSession(
        sessionManager,
        dependencies,
        { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
        { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
      );
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'pause') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'pause', {
              reason: 'pause',
              threadId: 1,
              allThreadsStopped: malformedTrue as unknown as boolean
            });
          });
        }
        if (command === 'stackTrace') {
          return {
            success: true,
            body: {
              stackFrames: [{ id: 10, name: 'Main.main', source: { path: '/app/Main.java' }, line: 19, column: 0 }],
              totalFrames: 1
            }
          };
        }
        if (command === 'scopes') return { success: true, body: { scopes: [] } };
        return { success: true };
      });

      const result = await sessionManager.pause(session.id);
      expect(result.data?.note ?? '').not.toContain('The earlier');
    }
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

  it.each([
    ['omitted', undefined],
    ['string "false"', 'false'],
    ['number 0', 0],
    ['null', null]
  ] as const)(
    'under Java pauseAllThreads pin, treats %s allThreadsStopped as Already paused with zero DAP traffic and no leaked key',
    async (_label, value) => {
      const { sessionManager, dependencies } = makeManager();
      const body: DebugProtocol.StoppedEvent['body'] = {
        reason: 'breakpoint',
        threadId: 7,
        ...(value === undefined ? {} : { allThreadsStopped: value as unknown as boolean })
      };
      const session = await createStoppedSession(
        sessionManager,
        dependencies,
        body,
        { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
      );

      expect(sessionManager.getSession(session.id)?.lastStop).not.toHaveProperty('allThreadsStopped');
      const spy = vi.fn();
      dependencies.mockProxyManager.sendDapRequest = spy;

      const result = await sessionManager.pause(session.id);

      expect(spy).not.toHaveBeenCalled();
      expect(result.data?.message).toBe('Already paused');
      expect(result.data?.stopReason).toBe('breakpoint');
    }
  );

  it('records partial scope on a hidden auto-continued entry stop whose automatic continue is refused (kills mutant 9)', async () => {
    const { sessionManager, dependencies } = makeManager();
    overridePolicy(sessionManager, { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior });
    const base = (sessionManager as unknown as { selectPolicy: (lang: DebugLanguage) => AdapterPolicy }).selectPolicy.bind(sessionManager);
    vi.spyOn(sessionManager as unknown as { selectPolicy: (lang: DebugLanguage) => AdapterPolicy }, 'selectPolicy')
      .mockImplementation((language: DebugLanguage) => ({ ...base(language), getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }));

    const session = await sessionManager.createSession({
      language: DebugLanguage.MOCK,
      executablePath: 'java'
    });
    await sessionManager.startDebugging(session.id, 'Main.java', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();

    const sent: Array<{ command: string; args: unknown }> = [];
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: unknown) => {
      sent.push({ command, args });
      if (command === 'continue') {
        throw new Error('auto-continue refused');
      }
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
            stackFrames: [{ id: 10, name: 'Main.main', source: { path: '/app/Main.java' }, line: 5, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });

    // Entry stop with stopOnEntry: false triggers handleAutoContinue; refusal leaves session PAUSED on autoContinuedStop.
    dependencies.mockProxyManager.simulateStopped(7, 'entry', {
      reason: 'entry',
      threadId: 7,
      allThreadsStopped: false
    });
    await vi.runAllTimersAsync();

    expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.PAUSED);
    expect(sessionManager.getSession(session.id)?.lastStop?.reason).toBe('entry');

    const result = await sessionManager.pause(session.id);

    expect(sent.find(c => c.command === 'pause')?.args).toEqual({ threadId: 0 });
    expect(result.data?.message).toBe('Paused');
    expect(result.data?.stopReason).toBe('pause');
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
    // Partial stop on thread 9 does not carry the verified all-threads earlier-stop note.
    expect(otherThread.data?.note ?? '').not.toContain('The earlier');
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

  it('overlapping pause(9) and pause() from partial stop on 7 put both [9] and [0] on the wire and the second rests on an all-threads stop (Major 1)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const pauses: number[] = [];
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: { threadId?: number }) => {
      if (command === 'pause') {
        const target = args?.threadId ?? -1;
        pauses.push(target);
        process.nextTick(() => {
          if (target === 9) {
            dependencies.mockProxyManager.simulateStopped(9, 'pause', {
              reason: 'pause',
              threadId: 9,
              allThreadsStopped: false
            });
          } else if (target === 0) {
            dependencies.mockProxyManager.simulateStopped(1, 'pause', {
              reason: 'pause',
              threadId: 1,
              allThreadsStopped: true
            });
          }
        });
        return { success: true };
      }
      if (command === 'stackTrace') {
        return {
          success: true,
          body: {
            stackFrames: [{ id: 10, name: 'Main.main', source: { path: '/app/Main.java' }, line: 19, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });

    const p9 = sessionManager.pause(session.id, 9);
    const pAll = sessionManager.pause(session.id);
    const [r9, rAll] = await Promise.all([p9, pAll]);

    expect(pauses).toEqual([9, 0]);
    expect(r9.data?.message).toBe('Paused');
    expect(rAll.data?.message).toBe('Paused');
    expect(rAll.data?.stopReason).toBe('pause');
    expect(sessionManager.getSession(session.id)?.lastStop?.threadId).toBe(1);

    // Confirm the session now holds an all-threads stop: a follow-up pause sends nothing.
    const third = await sessionManager.pause(session.id);
    expect(pauses).toEqual([9, 0]);
    expect(third.data?.message).toBe('Already paused');
  });

  it('two overlapping unnamed pauses from a partial stop send only one [0] (Major 1)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const pauses: number[] = [];
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: { threadId?: number }) => {
      if (command === 'pause') {
        pauses.push(args?.threadId ?? -1);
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
            stackFrames: [{ id: 10, name: 'Main.main', source: { path: '/app/Main.java' }, line: 19, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });

    const [a, b] = await Promise.all([
      sessionManager.pause(session.id),
      sessionManager.pause(session.id)
    ]);

    expect(pauses).toEqual([0]);
    expect(a.data?.message).toBe('Paused');
    expect(b.data?.message).toBe('Paused');
    expect(sessionManager.getSession(session.id)?.pauseIntent).toBeUndefined();
  });

  it('a pause queued behind one during which the program exits sends nothing and answers ended (Major 1)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const pauses: number[] = [];
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: { threadId?: number }) => {
      if (command === 'pause') {
        pauses.push(args?.threadId ?? -1);
      }
      return { success: true };
    });

    const a = sessionManager.pause(session.id);
    const b = sessionManager.pause(session.id);
    await vi.advanceTimersByTimeAsync(10);
    dependencies.mockProxyManager.simulateExited(0);
    const [rA, rB] = await Promise.all([a, b]);

    expect(pauses).toEqual([0]);
    expect(rA.data?.message).toBe('Session ended before pause took effect');
    expect(rB.data?.message).toBe('Session ended before pause took effect');
    expect(sessionManager.getSession(session.id)?.pauseIntent).toBeUndefined();
  });

  it('propagates rejection instead of falsely observing the old partial stop', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const oldStop = sessionManager.getSession(session.id)?.lastStop;
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockRejectedValue(new Error('pause refused'));

    await expect(sessionManager.pause(session.id)).rejects.toThrow('pause refused');
    expect(sessionManager.getSession(session.id)?.lastStop).toBe(oldStop);
    expect(sessionManager.getSession(session.id)?.pauseIntent).toBeUndefined();
  });

  it('on partial-stop grace expiry, clears intent, keeps the earlier stop, answers truthfully without pending, and wait_for_stop returns that earlier stop immediately (Major 2)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const oldStop = sessionManager.getSession(session.id)?.lastStop;
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
      if (command === 'stackTrace') {
        return {
          success: true,
          body: {
            stackFrames: [{ id: 10, name: 'Main.hit', source: { path: '/app/Main.java' }, line: 13, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });

    const promise = sessionManager.pause(session.id);
    await vi.advanceTimersByTimeAsync(6000);
    const result = await promise;

    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.PAUSED);
    expect(result.data?.pending).toBeUndefined();
    expect(result.data?.stopReason).toBeUndefined();
    expect(result.data?.message).toMatch(/accepted.*no new stop/i);
    expect(result.data?.message).toContain('breakpoint');
    expect(result.data?.message).toContain('thread 7');
    expect(result.data?.message).toMatch(/other threads may still be running/i);
    expect(result.data?.message).toMatch(/pause_execution.*retry/i);
    expect(result.data?.message).not.toMatch(/will report 'paused'|will become paused|block until then/i);

    // Stop identity preserved and pause intent cleared (does not leak across later continue).
    expect(sessionManager.getSession(session.id)?.lastStop).toBe(oldStop);
    expect(sessionManager.getSession(session.id)?.pauseIntent).toBeUndefined();

    // Follow-up wait_for_stop behaves as the message says: returns the earlier breakpoint stop immediately.
    const waited = await sessionManager.waitForStop(session.id, 30000);
    expect(waited.state).toBe(SessionState.PAUSED);
    expect(waited.data?.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 7 });
  });

  it('omits the earlier-stop note when a continue during the landing read rebinds both overlapping pauses to a later unrelated breakpoint', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const pendingFirstStacks: Array<() => void> = [];
    let firstWave = true;
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: { threadId?: number }) => {
      if (command === 'pause') {
        return { success: true };
      }
      if (command === 'continue') {
        return { success: true, body: { allThreadsContinued: true } };
      }
      if (command === 'stackTrace') {
        if (firstWave && args?.threadId === 1) {
          await new Promise<void>(resolve => { pendingFirstStacks.push(resolve); });
        }
        return {
          success: true,
          body: {
            stackFrames: [{ id: 20, name: 'Main.other', source: { path: '/app/Main.java' }, line: 40, column: 0 }],
            totalFrames: 1
          }
        };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });

    const a = sessionManager.pause(session.id);
    const b = sessionManager.pause(session.id);
    dependencies.mockProxyManager.simulateStopped(1, 'pause', {
      reason: 'pause',
      threadId: 1,
      allThreadsStopped: true
    });
    // Wait until both overlapping pauses have observed stop 1 and entered arrival's stack read.
    await vi.advanceTimersByTimeAsync(10);
    expect(pendingFirstStacks.length).toBe(2);

    // Continue during the landing read, then hit an unrelated all-threads breakpoint on thread 4.
    firstWave = false;
    await sessionManager.continue(session.id);
    dependencies.mockProxyManager.simulateStopped(4, 'breakpoint', {
      reason: 'breakpoint',
      threadId: 4,
      allThreadsStopped: true
    });
    for (const release of pendingFirstStacks) release();

    const [rA, rB] = await Promise.all([a, b]);
    expect(rA.data?.stopReason).toBe('breakpoint');
    expect(rB.data?.stopReason).toBe('breakpoint');
    expect(rA.data?.note ?? '').not.toContain('The earlier');
    expect(rB.data?.note ?? '').not.toContain('The earlier');
    expect(rA.data?.note ?? '').not.toContain('threadId 7');
    expect(rB.data?.note ?? '').not.toContain('threadId 7');
  });

  it('rebased queued pause that times out names the rebased stop (not the original) and clears intent (kills mutant 3)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const pauses: number[] = [];
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: { threadId?: number }) => {
      if (command === 'pause') {
        const target = args?.threadId ?? -1;
        pauses.push(target);
        if (target === 9) {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(9, 'pause', {
              reason: 'pause',
              threadId: 9,
              allThreadsStopped: false
            });
          });
        }
        // target === 0 gets no stopped event and times out.
        return { success: true };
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

    const p9 = sessionManager.pause(session.id, 9);
    const pAll = sessionManager.pause(session.id);
    await vi.advanceTimersByTimeAsync(6000);
    const [r9, rAll] = await Promise.all([p9, pAll]);

    expect(pauses).toEqual([9, 0]);
    expect(r9.data?.message).toBe('Paused');
    expect(rAll.success).toBe(true);
    expect(rAll.state).toBe(SessionState.PAUSED);
    expect(rAll.data?.pending).toBeUndefined();
    expect(rAll.data?.stopReason).toBeUndefined();
    expect(rAll.data?.message).toMatch(/accepted.*no new stop/i);
    expect(rAll.data?.message).toContain('pause stop on thread 9');
    expect(rAll.data?.message).not.toContain('thread 7');
    expect(sessionManager.getSession(session.id)?.pauseIntent).toBeUndefined();
  });

  it('two overlapping pauses naming the same thread send only one pause request', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createStoppedSession(
      sessionManager,
      dependencies,
      { reason: 'breakpoint', threadId: 7, allThreadsStopped: false },
      { getAttachBehavior: JavaAdapterPolicy.getAttachBehavior }
    );

    const pauses: number[] = [];
    dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: { threadId?: number }) => {
      if (command === 'pause') {
        pauses.push(args?.threadId ?? -1);
        process.nextTick(() => {
          dependencies.mockProxyManager.simulateStopped(9, 'pause', {
            reason: 'pause',
            threadId: 9,
            allThreadsStopped: false
          });
        });
        return { success: true };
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

    const [a, b] = await Promise.all([
      sessionManager.pause(session.id, 9),
      sessionManager.pause(session.id, 9)
    ]);

    expect(pauses).toEqual([9]);
    expect(a.data?.message).toBe('Paused');
    expect(b.data?.message).toBe('Paused');
    expect(sessionManager.getSession(session.id)?.pauseIntent).toBeUndefined();
  });
});
