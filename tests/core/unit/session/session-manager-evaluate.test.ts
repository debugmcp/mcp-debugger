/**
 * evaluateExpression default-frame resolution (coverage sprint).
 *
 * When no frameId is given, the session manager anchors evaluation to the
 * top frame of the current thread's stack — this suite pins the guard rails
 * around that resolution (not paused, no thread, no frames, stack errors).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { CppAdapterPolicy, DebugLanguage, ENGINE_GUARD_REFUSED_FIELD, JsDebugAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { DapResponseError } from '../../../../src/proxy/dap-response-error.js';
import { createMockDependencies } from './session-manager-test-utils.js';

function makeManager(launchArgs: { stopOnEntry: boolean } = { stopOnEntry: true }) {
  const dependencies = createMockDependencies();
  const config: SessionManagerConfig = {
    logDirBase: '/tmp/test-sessions',
    defaultDapLaunchArgs: { stopOnEntry: launchArgs.stopOnEntry, justMyCode: true }
  };
  return { sessionManager: new SessionManager(config, dependencies), dependencies };
}

async function createRunningSession(
  sessionManager: SessionManager,
  dependencies: ReturnType<typeof createMockDependencies>,
  opts: { paused?: boolean } = {}
) {
  const session = await sessionManager.createSession({
    language: DebugLanguage.MOCK,
    executablePath: 'python'
  });
  await sessionManager.startDebugging(session.id, 'test.py');
  await vi.runAllTimersAsync();
  if (opts.paused !== false) {
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
  }
  return session;
}

describe('SessionManager.evaluateExpression default-frame resolution', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('refuses to evaluate while the session is not paused', async () => {
    const { sessionManager, dependencies } = makeManager({ stopOnEntry: false });
    const session = await createRunningSession(sessionManager, dependencies, { paused: false });

    const result = await sessionManager.evaluateExpression(session.id, '1 + 1');

    expect(result.success).toBe(false);
    expect(result.error).toContain('not paused');
  });

  it('fails cleanly when no current thread id is known', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    (dependencies.mockProxyManager as unknown as { _currentThreadId: number | null })._currentThreadId = null;

    const result = await sessionManager.evaluateExpression(session.id, 'x');

    expect(result.success).toBe(false);
    expect(result.error).toContain('Unable to find thread');
  });

  it('anchors evaluation to the top stack frame when frameId is omitted', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);

    const evaluateArgs: unknown[] = [];
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: unknown) => {
      if (command === 'stackTrace') {
        return { body: { stackFrames: [{ id: 99, name: 'top', line: 1, column: 1 }] } };
      }
      if (command === 'evaluate') {
        evaluateArgs.push(args);
        return { body: { result: '2', type: 'int', variablesReference: 0 } };
      }
      return { success: true };
    });

    const result = await sessionManager.evaluateExpression(session.id, '1 + 1');

    expect(result.success).toBe(true);
    expect(evaluateArgs[0]).toMatchObject({ frameId: 99 });
  });

  it('treats an explicit frameId as authoritative without resolving a stack', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    const commands: string[] = [];
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: unknown) => {
      commands.push(command);
      if (command === 'evaluate') {
        expect(args).toMatchObject({ expression: 'value', frameId: 314 });
        return { body: { result: 'ok', type: 'string', variablesReference: 0 } };
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'value', 314);

    expect(result.success).toBe(true);
    expect(commands).toEqual(['evaluate']);
  });

  it('uses and discloses the user-frame thread adopted by the shared resolver (#600)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    (sessionManager as unknown as {
      pausedStackReadyTimeoutMs: number;
      pausedStackReadyIntervalMs: number;
      selectPolicy: () => unknown;
    }).pausedStackReadyTimeoutMs = 100;
    (sessionManager as unknown as { pausedStackReadyIntervalMs: number })
      .pausedStackReadyIntervalMs = 10;
    (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => ({
      filterStackFrames: (frames: Array<{ file?: string }>, includeInternals: boolean) =>
        includeInternals ? frames : frames.filter((frame) => !frame.file?.includes('/runtime/'))
    });
    let evaluatedFrame: number | undefined;
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number; frameId?: number }) => {
      if (command === 'stackTrace') {
        if (args?.threadId === 2) {
          return { body: { stackFrames: [{ id: 20, name: 'runtime.wait', source: { path: '/runtime/wait.js' }, line: 1, column: 1 }] } };
        }
        if (args?.threadId === 3) {
          return { body: { stackFrames: [{ id: 30, name: 'handler', source: { path: '/work/app.js' }, line: 8, column: 1 }] } };
        }
        return { body: { stackFrames: [] } };
      }
      if (command === 'threads') {
        return { body: { threads: [{ id: 1, name: 'stopped' }, { id: 2, name: 'runtime' }, { id: 3, name: 'main' }] } };
      }
      if (command === 'evaluate') {
        evaluatedFrame = args?.frameId;
        return { body: { result: '42', type: 'number', variablesReference: 0 } };
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'answer');

    expect(result.success).toBe(true);
    expect(evaluatedFrame).toBe(30);
    expect(result.anchorNote).toMatch(/switched to thread 3/);
    expect(dependencies.mockProxyManager.getCurrentThreadId()).toBe(3);
  });

  it('anchors evaluation on the hidden paused frame at a breakpoint inside a dependency (#672)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;
    let evaluatedFrame: number | undefined;
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { frameId?: number }) => {
      if (command === 'stackTrace') {
        return {
          body: {
            stackFrames: [
              { id: 30, name: 'handle', line: 160, source: { path: '/app/node_modules/router/index.js', sourceReference: 0 } },
              { id: 53, name: 'handleHttpCommand', line: 353, source: { path: '/app/dist/cli/http-command.js', sourceReference: 0 } }
            ]
          }
        };
      }
      if (command === 'evaluate') {
        evaluatedFrame = args?.frameId;
        return { body: { result: 'GET /health', type: 'string', variablesReference: 0 } };
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'req.method');

    expect(result.success).toBe(true);
    expect(evaluatedFrame).toBe(30);
    expect(result.frame).toEqual({ name: 'handle', file: '/app/node_modules/router/index.js', line: 160 });
    expect(result.anchorNote).toMatch(/kept as frame 0/);
  });

  it('after a pause inside a dependency, evaluation stays on the visible frame and discloses the hidden one (#672)', async () => {
    const { sessionManager, dependencies } = makeManager({ stopOnEntry: false });
    const session = await createRunningSession(sessionManager, dependencies, { paused: false });
    dependencies.mockProxyManager.simulateStopped(1, 'pause');
    (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;
    let evaluatedFrame: number | undefined;
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { frameId?: number }) => {
      if (command === 'stackTrace') {
        return {
          body: {
            stackFrames: [
              { id: 30, name: 'handle', line: 160, source: { path: '/app/node_modules/router/index.js', sourceReference: 0 } },
              { id: 53, name: 'handleHttpCommand', line: 353, source: { path: '/app/dist/cli/http-command.js', sourceReference: 0 } }
            ]
          }
        };
      }
      if (command === 'evaluate') {
        evaluatedFrame = args?.frameId;
        return { body: { result: '3111', type: 'number', variablesReference: 0 } };
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'port');

    expect(result.success).toBe(true);
    expect(evaluatedFrame).toBe(53);
    expect(result.frame).toEqual({ name: 'handleHttpCommand', file: '/app/dist/cli/http-command.js', line: 353 });
    expect(result.anchorNote).toMatch(/hidden by default/);
    expect(result.anchorNote).toMatch(/frameId: 30/);
  });

  describe('default evaluation on a stack with no program frame (issue #1135)', () => {
    const TIMERS = { id: 7, name: 'process.processTimers', line: 527, column: 5, source: { path: '<node_internals>/internal/timers', sourceReference: 7 } };
    const NEXT_TICK = { id: 8, name: 'processTicksAndRejections', line: 103, column: 5, source: { path: '<node_internals>/internal/process/task_queues', sourceReference: 9 } };

    async function pausedOutsideTheProgram(frames: unknown[], policy: AdapterPolicy = JsDebugAdapterPolicy) {
      const { sessionManager, dependencies } = makeManager({ stopOnEntry: false });
      const session = await createRunningSession(sessionManager, dependencies, { paused: false });
      dependencies.mockProxyManager.simulateStopped(1, 'pause');
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => policy;
      const evaluated: Array<number | undefined> = [];
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { frameId?: number }) => {
        if (command === 'stackTrace') {
          return { body: { stackFrames: frames } };
        }
        if (command === 'evaluate') {
          evaluated.push(args?.frameId);
          return { body: { result: "'number'", type: 'string', variablesReference: 0 } };
        }
        return { success: true, body: {} };
      });
      return { sessionManager, session, evaluated };
    }

    it.each([
      { kind: 'function', supportsLogPoints: true, pauses: true },
      { kind: 'logpoint', supportsLogPoints: true, pauses: false },
      { kind: 'logpoint', supportsLogPoints: false, pauses: true }
    ])('uses pausing-breakpoint advice for evaluation: %j (#1288)', async ({ kind, supportsLogPoints, pauses }) => {
      const { sessionManager, session } = await pausedOutsideTheProgram([TIMERS]);
      const managed = sessionManager.getSession(session.id)!;
      managed.adapterCapabilities = { supportsLogPoints };
      if (kind === 'function') {
        managed.functionBreakpoints!.set('fn', { id: 'fn', functionName: 'work', verified: true });
      } else {
        managed.breakpoints.set('log', { id: 'log', file: '/test.js', line: 1, verified: true, logMessage: 'log' });
      }
      const result = await sessionManager.evaluateExpression(session.id, 'typeof now');
      expect(result.noProgramFrame).toBe(true);
      expect(result.anchorNote?.includes('or set a breakpoint')).toBe(!pauses);
    });

    it('evaluates in the runtime frame and says that is what it is', async () => {
      const { sessionManager, session, evaluated } = await pausedOutsideTheProgram([TIMERS]);

      const result = await sessionManager.evaluateExpression(session.id, 'typeof now');

      expect(result.success).toBe(true);
      expect(evaluated).toEqual([7]);
      expect(result.frame).toEqual({ name: 'process.processTimers', file: '<node_internals>/internal/timers', line: 527 });
      expect(result.noProgramFrame).toBe(true);
      // One frame, already named: nothing more for get_stack_trace to list (issue #1141).
      expect(result.anchorNote).toBe(
        "No program frame is active on thread 1: the only frame is internal/runtime (top: 'process.processTimers' <node_internals>/internal/timers:527). " +
        'The stop landed outside your code: continue_execution and trigger activity, or set a breakpoint. ' +
        'The expression was evaluated in that frame.'
      );
    });

    it('says the frames have no source, not that they are runtime, when that is why none is program code (issue #1131)', async () => {
      // Rust's start-up shim after a step out of main: CodeLLDB names it by symbol.
      const callOnce = { id: 7, name: 'core::ops::function::FnOnce::call_once', line: 6, column: 0, source: { name: '@core::ops::function::FnOnce::call_once', sourceReference: 1007 } };
      const langStart = { id: 8, name: 'std::rt::lang_start', line: 14, column: 0, source: { name: '@.text', sourceReference: 1008 } };
      const { sessionManager, session, evaluated } = await pausedOutsideTheProgram([callOnce, langStart], CppAdapterPolicy);

      const result = await sessionManager.evaluateExpression(session.id, '1 + 1');

      expect(evaluated).toEqual([7]);
      expect(result.noProgramFrame).toBe(true);
      expect(result.frame).toMatchObject({ name: 'core::ops::function::FnOnce::call_once', unresolvedSource: true });
      expect(result.anchorNote).toBe(
        "No program frame is active on thread 1: all 2 frames are internal/runtime or have no source " +
        "(top: 'core::ops::function::FnOnce::call_once' @core::ops::function::FnOnce::call_once:6). " +
        "Code without source is a runtime's or a library's, or your own built without debug information. " +
        'continue_execution and trigger activity, or set a breakpoint in a source file; ' +
        'get_stack_trace with includeInternals: true lists the frames. The expression was evaluated in that frame.'
      );
    });

    it('points at the full stack when the thread has more runtime frames', async () => {
      const { sessionManager, session } = await pausedOutsideTheProgram([TIMERS, NEXT_TICK]);

      const result = await sessionManager.evaluateExpression(session.id, 'typeof now');

      expect(result.noProgramFrame).toBe(true);
      expect(result.anchorNote).toContain('all 2 frames are internal/runtime');
      expect(result.anchorNote).toContain('get_stack_trace with includeInternals: true lists the frames.');
    });

    it('says nothing for an explicit frameId: the caller chose the frame', async () => {
      const { sessionManager, session, evaluated } = await pausedOutsideTheProgram([TIMERS]);

      const result = await sessionManager.evaluateExpression(session.id, 'typeof now', 7);

      expect(evaluated).toEqual([7]);
      expect(result).not.toHaveProperty('noProgramFrame');
      expect(result).not.toHaveProperty('anchorNote');
    });

    it('says nothing of the kind when the stack reaches the program, runtime frames below it or not', async () => {
      const PROGRAM = { id: 3, name: 'tick', line: 12, column: 3, source: { path: '/work/app/server.js' } };
      const { sessionManager, session, evaluated } = await pausedOutsideTheProgram([PROGRAM, TIMERS, NEXT_TICK]);

      const result = await sessionManager.evaluateExpression(session.id, 'typeof now');

      expect(result.success).toBe(true);
      expect(evaluated).toEqual([3]);
      expect(result.frame).toEqual({ name: 'tick', file: '/work/app/server.js', line: 12 });
      expect(result).not.toHaveProperty('noProgramFrame');
      expect(result).not.toHaveProperty('anchorNote');
    });
  });

  it('names the anchor frame when the evaluation itself fails (#672)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
      if (command === 'stackTrace') {
        return {
          body: {
            stackFrames: [
              { id: 30, name: 'handle', line: 160, source: { path: '/app/node_modules/router/index.js', sourceReference: 0 } },
              { id: 53, name: 'handleHttpCommand', line: 353, source: { path: '/app/dist/cli/http-command.js', sourceReference: 0 } }
            ]
          }
        };
      }
      if (command === 'evaluate') {
        throw new Error('Unable to evaluate on async stack frame');
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'req.url');

    expect(result.success).toBe(false);
    expect(result.error).toContain('Invalid frame context');
    expect(result.frame).toEqual({ name: 'handle', file: '/app/node_modules/router/index.js', line: 160 });
    expect(result.anchorNote).toMatch(/kept as frame 0/);
  });

  it('names the anchor frame when the adapter answers without a body', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
      if (command === 'stackTrace') {
        return { body: { stackFrames: [{ id: 9, name: 'top', line: 4, source: { path: '/work/app.js' } }] } };
      }
      if (command === 'evaluate') {
        return { success: true };
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'x');

    expect(result.success).toBe(false);
    expect(result.error).toContain('No response body');
    expect(result.frame).toEqual({ name: 'top', file: '/work/app.js', line: 4 });
  });

  it('fails cleanly when the paused thread reports no stack frames', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);

    dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
      if (command === 'stackTrace') {
        return { body: { stackFrames: [] } };
      }
      return { success: true };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'x');

    expect(result.success).toBe(false);
    expect(result.error).toContain('No active stack frame');
    // The resolver's explanation (readiness wait, thread scan) travels with the failure.
    expect(result.anchorNote).toMatch(/no stack frames/i);
  });

  it('wraps stack-trace failures in an evaluation error', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);

    dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
      if (command === 'stackTrace') {
        throw new Error('stack machine jammed');
      }
      return { success: true };
    });

    const result = await sessionManager.evaluateExpression(session.id, 'x');

    expect(result.success).toBe(false);
    expect(result.error).toContain('Unable to determine current frame');
    expect(result.error).toContain('stack machine jammed');
  });

  it('answers an expression the engine-wire funnel refused with its reason as written, and stays paused (issue #1487)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    // The worker's answer for a request the funnel never wrote: a failed response carrying the refusal.
    const refusal =
      'Refused (not sent to CodeLLDB 1.12.3): evaluate expression "frame.4294967296": tuple index \'4294967296\' exceeds ' +
      'u32::MAX (4294967295) and aborts CodeLLDB 1.12.3 when evaluated; use a tuple field index <= 4294967295 ' +
      '(for example frame.0). Nothing was sent to the debugger; the session is unchanged.';
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: unknown) => {
      if (command === 'stackTrace') {
        return { body: { stackFrames: [{ id: 99, name: 'top', line: 1, column: 1 }] } };
      }
      if (command === 'evaluate') {
        if ((args as { expression: string }).expression === 'frame.4294967296') {
          throw new DapResponseError({
            type: 'response', seq: -1, request_seq: 0, success: false, command, message: refusal,
            body: { [ENGINE_GUARD_REFUSED_FIELD]: true }
          });
        }
        return { body: { result: '7', type: 'int', variablesReference: 0 } };
      }
      return { success: true };
    });

    const refused = await sessionManager.evaluateExpression(session.id, 'frame.4294967296');
    expect(refused.success).toBe(false);
    // Not relabelled "Invalid frame context: ..." although the caller's expression names a frame.
    expect(refused.error).toBe(refusal);
    expect(sessionManager.getSession(session.id)!.state).toBe(SessionState.PAUSED);

    const next = await sessionManager.evaluateExpression(session.id, 'frame.0');
    expect(next).toMatchObject({ success: true, result: '7' });
    expect(sessionManager.getSession(session.id)!.state).toBe(SessionState.PAUSED);
  });

  it('says when the funnel sent the expression unchecked because its guard failed (issue #1487 follow-up)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
      if (command === 'stackTrace') {
        return { body: { stackFrames: [{ id: 99, name: 'top', line: 1, column: 1 }] } };
      }
      if (command === 'evaluate') {
        return { body: { result: '7', variablesReference: 0, __mcpDebuggerUnchecked: 'Not checked (the check failed: boom); sent as written.' } };
      }
      return { success: true };
    });
    const result = await sessionManager.evaluateExpression(session.id, 'x');
    expect(result).toMatchObject({ success: true, result: '7', unchecked: 'Not checked (the check failed: boom); sent as written.' });
  });

  it('says the expression was sent unchecked on an error answer too (issue #1487 follow-up)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
      if (command === 'stackTrace') {
        return { body: { stackFrames: [{ id: 99, name: 'top', line: 1, column: 1 }] } };
      }
      if (command === 'evaluate') {
        throw new DapResponseError({
          type: 'response', seq: 1, request_seq: 1, success: false, command, message: 'Syntax error: x',
          body: { __mcpDebuggerUnchecked: 'Not checked (the check failed: boom); sent as written.' }
        });
      }
      return { success: true };
    });
    const result = await sessionManager.evaluateExpression(session.id, 'x');
    expect(result).toMatchObject({ success: false, error: 'Syntax error: x', unchecked: 'Not checked (the check failed: boom); sent as written.' });
  });

  it('recognises the funnel\'s refusal by its typed marker, whatever the words (review pass 3)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createRunningSession(sessionManager, dependencies);
    dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: unknown) => {
      if (command === 'stackTrace') {
        return { body: { stackFrames: [{ id: 99, name: 'top', line: 1, column: 1 }] } };
      }
      if (command === 'evaluate') {
        const reworded = (args as { expression: string }).expression === 'marked';
        throw new DapResponseError({
          type: 'response', seq: -1, request_seq: 0, success: false, command,
          // Reworded, and naming a frame: still the refusal, passed on as written, with no frame claimed.
          message: reworded ? 'The guard declined this frame expression.' : 'Refused (not sent to CodeLLDB 1.12.3): words only, frame',
          ...(reworded ? { body: { [ENGINE_GUARD_REFUSED_FIELD]: true } } : {})
        });
      }
      return { success: true };
    });
    const marked = await sessionManager.evaluateExpression(session.id, 'marked');
    expect(marked).toEqual({ success: false, error: 'The guard declined this frame expression.' });
    // The prefix alone, without the marker, is an ordinary adapter error.
    const unmarked = await sessionManager.evaluateExpression(session.id, 'unmarked');
    expect(unmarked.error).toMatch(/^Invalid frame context: Refused/);
    expect(unmarked.frame).toBeDefined();
  });
});
