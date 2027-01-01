import { scriptedStops } from '../../../../test-utils/helpers/numbered-stop.js';
/**
 * Execution-control tool handlers (pause_execution, list_threads), driven
 * directly against a ToolContext. (Moved out of
 * tests/unit/server-coverage.test.ts, which reached them through private
 * DebugMcpServer delegates that no longer exist.)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { JsDebugAdapterPolicy, SessionLifecycleState } from '@debugmcp/shared';
import {
  handlePause,
  handleListThreads,
  stepTool,
  continueExecutionTool,
  waitForStopTool
} from '../../../../../src/server/handlers/execution-tools.js';
import {
  SessionNotFoundError,
  SessionTerminatedError,
  ProxyNotRunningError
} from '../../../../../src/errors/debug-errors.js';
import { createMockToolContext } from '../server-test-helpers.js';

// DebugMcpServer builds its dependencies in the constructor; mock the container
// so createMockToolContext() never opens a real logger transport or session dir.
vi.mock('../../../../../src/container/dependencies.js');
vi.mock('../../../../../src/session/session-manager.js');

describe('execution tool handlers', () => {
  let ctx: any;

  beforeEach(() => {
    ctx = createMockToolContext();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('handleListThreads', () => {
    it('should return threads on success', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.listThreads = vi.fn().mockResolvedValue({ threads: [
        { id: 1, name: 'main' },
        { id: 2, name: 'worker-1' },
      ] });

      const result = await handleListThreads(ctx, { sessionId: 'test-session' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.threads).toHaveLength(2);
      expect(payload.threads[0]).toEqual({ id: 1, name: 'main' });
      // A listed answer says nothing more (issue #1643).
      expect(payload).not.toHaveProperty('note');
    });

    it.each([
      ['running', /^The debugger reported the program running and listed no threads\. To inspect threads, pause_execution, then call list_threads again\.$/],
      ['unavailable', /^The debugger listed no threads just now: it answered with a placeholder, not a thread\./]
    ] as const)('says what the debugger returned instead of threads: %s (issue #1643)', async (unlisted, wording) => {
      ctx.sessionManager.getSession.mockReturnValue({ run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE });
      ctx.sessionManager.listThreads = vi.fn().mockResolvedValue({ threads: [], unlisted });

      const result = await handleListThreads(ctx, { sessionId: 'test-session' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toEqual({ success: true, threads: [], note: expect.stringMatching(wording) });
      expect(result.content[0].text).not.toContain('__mcpDebugger');
    });

    it('an empty list the engine gave no reason for carries no note (the #124 shape: not yet)', async () => {
      ctx.sessionManager.getSession.mockReturnValue({ run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE });
      ctx.sessionManager.listThreads = vi.fn().mockResolvedValue({ threads: [] });

      const payload = JSON.parse((await handleListThreads(ctx, { sessionId: 'test-session' })).content[0].text);

      expect(payload).toEqual({ success: true, threads: [] });
    });

    it('converts typed session errors (SessionTerminatedError etc.) into success:false results', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.listThreads = vi.fn().mockRejectedValue(new SessionTerminatedError('test-session'));

      const result = await handleListThreads(ctx, { sessionId: 'test-session' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.error).toContain('Session is terminated: test-session');
    });

    it('should throw McpError for unknown errors', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.listThreads = vi.fn().mockRejectedValue(new Error('unexpected'));

      await expect(handleListThreads(ctx, { sessionId: 'test-session' }))
        .rejects.toThrow('Failed to list threads: unexpected');
    });
  });

  describe('waitForStopTool (issue #849)', () => {
    const liveSession = { run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE };

    // The idle hold a wait takes is the dispatch's, as for every tool that names
    // a session (issue #1127): tool-dispatch-owner-key.test.ts and
    // idle-expiry-answer.test.ts pin it; the handler takes none of its own.
    it('takes no idle hold of its own: the dispatch holds the tree for every call', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Paused', lastStop: { reason: 'pause', threadId: 1, timestamp: 1 } }
      });

      await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(ctx.sessionManager.holdIdle).not.toHaveBeenCalled();
      expect(ctx.sessionManager.holdForCall).not.toHaveBeenCalled();
      expect(ctx.sessionManager.touchActivity).not.toHaveBeenCalled();
    });

    it('hands the timeout and the request signal to the session manager and reports the stop', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      const lastStop = { reason: 'breakpoint', threadId: 1, timestamp: 1_700_000_000_000 };
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'paused',
        data: {
          message: 'Paused (breakpoint) at /app/main.py:12',
          lastStop,
          location: { file: '/app/main.py', line: 12, column: 1 }
        }
      });
      const signal = new AbortController().signal;

      const result = await waitForStopTool(ctx, { sessionId: 'test-session', timeout: 45_000 }, 'wait_for_stop', { signal });
      const payload = JSON.parse(result.content[0].text);

      expect(ctx.sessionManager.waitForStop).toHaveBeenCalledWith('test-session', 45_000, signal);
      expect(payload).toEqual({
        success: true,
        state: 'paused',
        message: 'Paused (breakpoint) at /app/main.py:12',
        lastStop,
        location: { file: '/app/main.py', line: 12, column: 1 }
      });
    });

    it('hoists pending to the top level when the wait ran out', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'The program is still running after 30s with no stop.', pending: true }
      });

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');
      const payload = JSON.parse(result.content[0].text);

      expect(ctx.sessionManager.waitForStop).toHaveBeenCalledWith('test-session', undefined, undefined);
      expect(payload).toEqual({
        success: true,
        state: 'running',
        pending: true,
        message: 'The program is still running after 30s with no stop.'
      });
    });

    it('reports a program that ended, with its exit code and outputTail when present (issue #1254)', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: {
          message: 'The program exited with code 3. See outputTail (get_output has the full output).',
          exitCode: 3,
          outputTail: ['No module named pytest']
        }
      });

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true,
        state: 'stopped',
        message: 'The program exited with code 3. See outputTail (get_output has the full output).',
        exitCode: 3,
        outputTail: ['No module named pytest']
      });
    });

    it('reports a program that ended with no captured output, carrying exitCode without outputTail', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: { message: 'The program exited with code 3.', exitCode: 3 }
      });

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true,
        state: 'stopped',
        message: 'The program exited with code 3.',
        exitCode: 3
      });
    });

    it('copies the breakpoints the program ran past when the session layer lists them, and omits an empty list (issue #1033)', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      const unhitBreakpoints = [{ file: '/work/src/app.py', line: 3, verified: true }];
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: {
          message: 'The program ran to completion (exit code 0) without hitting any breakpoint. Verified but never hit: app.py:3.',
          exitCode: 0,
          unhitBreakpoints
        }
      });

      const listed = JSON.parse((await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop')).content[0].text);
      expect(listed.unhitBreakpoints).toEqual(unhitBreakpoints);

      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: { message: 'The program ran to completion (exit code 0).', exitCode: 0, unhitBreakpoints: [] }
      });
      const bare = JSON.parse((await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop')).content[0].text);
      expect(bare).not.toHaveProperty('unhitBreakpoints');
    });

    it('hoists what the adapter read into the program\'s end beside the message (issue #877)', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      const availableDevices = [{ id: 'windows', name: 'Windows', kind: 'desktop' }];
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: {
          message: "The program ended without reporting an exit code. deviceId 'bogus' matched no device.",
          note: 'the landing note',
          // The policy's whole explanation, nested by the session layer so the handler can hoist
          // its data without knowing the keys; a key the answer already has — the landing's
          // included — stays as it is, and the note is already in the message.
          programEnd: {
            note: "deviceId 'bogus' matched no device.",
            data: { requestedDeviceId: 'bogus', availableDevices, message: 'not this one', state: 'not this one', note: 'not this one' }
          }
        }
      });

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true,
        state: 'stopped',
        message: "The program ended without reporting an exit code. deviceId 'bogus' matched no device.",
        note: 'the landing note',
        requestedDeviceId: 'bogus',
        availableDevices
      });
    });

    it('keeps exit code 0: a clean finish is still an answer', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: { message: 'The program ran to completion (exit code 0).', exitCode: 0 }
      });

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(JSON.parse(result.content[0].text).exitCode).toBe(0);
    });

    it('answers for a session whose program has finished instead of refusing it as terminated', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.TERMINATED
      });
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: { message: 'The program ran to completion (exit code 0).', exitCode: 0 }
      });

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(JSON.parse(result.content[0].text).success).toBe(true);
      expect(ctx.sessionManager.waitForStop).toHaveBeenCalled();
    });

    it('reports the controller refusal with the state it observed', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: false,
        state: 'created',
        error: 'Nothing to wait for: this session has not been started.'
      });

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: false,
        error: 'Nothing to wait for: this session has not been started.',
        state: 'created'
      });
    });

    it('converts an unknown session into a success:false result', async () => {
      ctx.sessionManager.getSession.mockReturnValue(undefined);

      const result = await waitForStopTool(ctx, { sessionId: 'no-such-session' }, 'wait_for_stop');
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.error).toContain('no-such-session');
      expect(ctx.sessionManager.waitForStop).not.toHaveBeenCalled();
    });

    it('converts a session that vanished inside the session layer the same way', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.waitForStop.mockRejectedValue(new SessionNotFoundError('test-session'));

      const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');

      expect(JSON.parse(result.content[0].text).success).toBe(false);
    });
  });

  describe('build-staleness note on the stop answers (issue #938)', () => {
    const location = { file: '/app/src/a.ts', line: 3 };
    const evidence = {
      sourceFile: '/app/src/a.ts',
      sourceMtimeMs: 20_000,
      generatedFile: '/app/dist/a.js',
      generatedMtimeMs: 10_000,
      mapFile: '/app/dist/a.js.map'
    };
    /** What the adapter's transform handed the engine for the current launch (issue #950). */
    const launched = { program: '/app/dist/main.js', launchConfig: { program: '/app/dist/main.js' } };
    const answers: Array<[string, (data: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>]> = [
      ['step_over', (data) => {
        ctx.sessionManager.stepOver.mockResolvedValue({ success: true, state: 'paused', data });
        return stepTool(ctx, { sessionId: 'test-session' }, 'step_over');
      }],
      ['wait_for_stop', (data) => {
        ctx.sessionManager.waitForStop.mockResolvedValue({ success: true, state: 'paused', data });
        return waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');
      }],
      ['pause_execution', (data) => {
        ctx.sessionManager.pause = vi.fn().mockResolvedValue({ success: true, state: 'paused', data });
        return handlePause(ctx, { sessionId: 'test-session' });
      }]
    ];

    beforeEach(() => {
      ctx.sessionManager.getSession.mockReturnValue({
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE,
        run: { transformedLaunch: launched }
      });
      ctx.sessionManager.getSessionPolicy.mockReturnValue(JsDebugAdapterPolicy);
      ctx.lineReader = { getLineContext: vi.fn().mockResolvedValue(null) };
    });

    for (const [tool, answer] of answers) {
      it(`${tool} appends the stale-build sentence to its note when the compiled file is older than the source`, async () => {
        ctx.buildStaleness = { check: vi.fn().mockResolvedValue(evidence) };

        const payload = JSON.parse((await answer({ message: 'Paused', location, note: 'existing' })).content[0].text);

        expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', JsDebugAdapterPolicy, launched);
        expect(payload.note).toMatch(/^existing The compiled file .* may be stale/);
      });

      it(`${tool} leaves its note exactly as it was when the build is current`, async () => {
        ctx.buildStaleness = { check: vi.fn().mockResolvedValue(undefined) };

        const payload = JSON.parse((await answer({ message: 'Paused', location, note: 'existing' })).content[0].text);

        expect(payload.note).toBe('existing');
      });

      // A frame whose file is a `<…>` label or an adapter's relative spelling
      // of a source it could not locate (a JDI package path) names no file on
      // this host (issue #951): the location is still reported, but neither
      // the line nor the build is read for it — a relative path would be
      // resolved against the server's cwd.
      for (const file of ['<unknown_source>', 'java/io/PrintStream.java']) {
        it(`${tool} reads neither the line nor the build for a location whose file is not an openable path (${file})`, async () => {
          ctx.buildStaleness = { check: vi.fn().mockResolvedValue(evidence) };

          const payload = JSON.parse((await answer({ message: 'Paused', location: { file, line: 1 } })).content[0].text);

          expect(payload.location).toEqual({ file, line: 1 });
          expect(payload).not.toHaveProperty('context');
          expect(payload).not.toHaveProperty('note');
          expect(ctx.lineReader.getLineContext).not.toHaveBeenCalled();
          expect(ctx.buildStaleness.check).not.toHaveBeenCalled();
        });
      }

      // A path-shaped label is still a label (issue #1131): a source-mapped
      // original the adapter could not find on this host looks like a file
      // and is flagged, as get_stack_trace flags it and skips the same reads.
      it(`${tool} reads neither for a location flagged unresolvedSource, although it looks like a path`, async () => {
        ctx.buildStaleness = { check: vi.fn().mockResolvedValue(evidence) };
        const flagged = { file: '/app/src/gone.ts', line: 7, unresolvedSource: true };

        const payload = JSON.parse((await answer({ message: 'Paused', location: flagged })).content[0].text);

        expect(payload.location).toEqual(flagged);
        expect(payload).not.toHaveProperty('context');
        expect(ctx.lineReader.getLineContext).not.toHaveBeenCalled();
        expect(ctx.buildStaleness.check).not.toHaveBeenCalled();
      });
    }
  });

  describe('landing fields on the step and wait_for_stop answers (issue #904)', () => {
    const liveSession = { run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE };
    const note = "The stop was reported on thread 20256, whose 4 frames are all internal/runtime (top: 'DbgBreakPoint'); showing thread 15896, which is in 'main'.";
    const location = { file: '/app/main.cpp', line: 21, column: 3 };

    it('step_over hoists threadId and note next to location', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.sessionManager.stepOver.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Stepped over', location, threadId: 15896, note }
      });

      const payload = JSON.parse((await stepTool(ctx, { sessionId: 'test-session' }, 'step_over')).content[0].text);

      expect(payload).toMatchObject({ success: true, state: 'paused', message: 'Stepped over', location, threadId: 15896, note });
    });

    it('wait_for_stop hoists threadId and note next to location', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      const lastStop = { reason: 'pause', rawReason: 'exception', threadId: 20256, timestamp: 1_700_000_000_000 };
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Paused (pause) at /app/main.cpp:21', lastStop, location, threadId: 15896, note }
      });

      const payload = JSON.parse((await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop')).content[0].text);

      expect(payload).toMatchObject({ success: true, state: 'paused', lastStop, location, threadId: 15896, note });
    });
  });

  describe('the tree fields on the wait_for_stop answer (issue #1081)', () => {
    const liveSession = { run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE };
    const children = [{ sessionId: 'child-1', name: 'Subprocess 4242', state: 'paused', parentSessionId: 'test-session' }];

    it('names the selected session, lists the children, and reads the landing on the selected session', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      ctx.buildStaleness = { check: vi.fn().mockResolvedValue(undefined) };
      const lastStop = { reason: 'breakpoint', threadId: 1, timestamp: 1_700_000_000_000 };
      const location = { file: '/app/child.py', line: 7, column: 1 };
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { sessionId: 'child-1', message: 'Paused (breakpoint) at /app/child.py:7', lastStop, location, children, childrenReleased: 1 }
      });

      const payload = JSON.parse((await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop')).content[0].text);

      expect(payload).toMatchObject({ success: true, state: 'paused', sessionId: 'child-1', lastStop, location, children, childrenReleased: 1 });
      // The stale-build read (and the line context) are keyed by the selected session, not the one asked for.
      expect(ctx.sessionManager.getSessionPolicy).toHaveBeenCalledWith('child-1');
    });

    it('carries sessionId and the children on the pending answer too', async () => {
      ctx.sessionManager.getSession.mockReturnValue(liveSession);
      const running = [{ ...children[0], state: 'running' }];
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'running',
        data: { sessionId: 'test-session', message: 'still running', pending: true, children: running }
      });

      const payload = JSON.parse((await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop')).content[0].text);

      expect(payload).toEqual({ success: true, state: 'running', pending: true, message: 'still running', sessionId: 'test-session', children: running });
    });
  });

  describe('stepTool failure envelopes (issue #638)', () => {
    it.each([
      ['step_over', 'stepOver'],
      ['step_into', 'stepInto'],
      ['step_out', 'stepOut']
    ] as const)('%s reports the reason and state without a fabricated "Stepped" message', async (toolName, method) => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager[method].mockResolvedValue({
        success: false,
        error: 'Not paused',
        state: 'running'
      });

      const result = await stepTool(ctx, { sessionId: 'test-session' }, toolName);
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toEqual({ success: false, error: 'Not paused', state: 'running' });
    });

    it('keeps the success wording and state on a successful step', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.stepOver.mockResolvedValue({ success: true, state: 'paused' });

      const result = await stepTool(ctx, { sessionId: 'test-session' }, 'step_over');
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.message).toBe('Stepped over');
      expect(payload.state).toBe('paused');
    });

    it('surfaces the controller wording and stopReason when a breakpoint, not the step, ended the step (issue #678)', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.stepOver.mockResolvedValue({
        success: true,
        state: 'paused',
        data: {
          message: "Stepped over; stopped on 'breakpoint' rather than on the step itself (see stopReason).",
          stopReason: 'breakpoint',
          location: { file: '/app/node_modules/router/index.js', line: 160, column: 16 }
        }
      });

      const result = await stepTool(ctx, { sessionId: 'test-session' }, 'step_over');
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.message).toBe("Stepped over; stopped on 'breakpoint' rather than on the step itself (see stopReason).");
      expect(payload.stopReason).toBe('breakpoint');
      expect(payload.location).toEqual({ file: '/app/node_modules/router/index.js', line: 160, column: 16 });
      expect(payload.pending).toBeUndefined();
    });

    it.each([
      [
        'breakpoint',
        {
          reason: 'breakpoint',
          threadId: 1,
          timestamp: 1_700_000_000_000,
          description:
            'Condition x == 2 was not evaluated: evaluating it in this frame failed (x). Stopped here instead of passing the breakpoint.'
        }
      ],
      [
        'exception',
        {
          reason: 'exception',
          threadId: 1,
          timestamp: 1_700_000_000_000,
          description: 'java.lang.IllegalStateException: boom',
          text: 'java.lang.IllegalStateException'
        }
      ]
    ] as const)(
      'hoists lastStop on a step ending in %s under the same field as wait_for_stop (issue #1614)',
      async (reason, lastStop) => {
        ctx.sessionManager.getSession.mockReturnValue({
          run: {},
          id: 'test-session',
          sessionLifecycle: SessionLifecycleState.ACTIVE
        });
        const location = { file: '/app/Lambdas.java', line: 7, column: 1 };
        const message = `Stepped over; stopped on '${reason}' rather than on the step itself (see stopReason).`;
        ctx.sessionManager.stepOver.mockResolvedValue({
          success: true,
          state: 'paused',
          data: { message, stopReason: reason, lastStop, location }
        });
        ctx.sessionManager.waitForStop.mockResolvedValue({
          success: true,
          state: 'paused',
          data: { sessionId: 'test-session', message: `Paused (${reason}) at /app/Lambdas.java:7`, lastStop, location }
        });

        const stepPayload = JSON.parse((await stepTool(ctx, { sessionId: 'test-session' }, 'step_over')).content[0].text);
        const waitPayload = JSON.parse((await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop')).content[0].text);

        expect(stepPayload.message).toBe(message);
        expect(stepPayload.stopReason).toBe(reason);
        expect(stepPayload.lastStop).toEqual(lastStop);
        expect(stepPayload.lastStop).toEqual(waitPayload.lastStop);
        expect(stepPayload.message).not.toContain(lastStop.description);
      }
    );

    it('passes the controller wording through alongside a non-interrupting stopReason (issue #678)', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.stepOver.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Stepped over', stopReason: 'pause' }
      });

      const result = await stepTool(ctx, { sessionId: 'test-session' }, 'step_over');
      const payload = JSON.parse(result.content[0].text);

      expect(payload.message).toBe('Stepped over');
      expect(payload.stopReason).toBe('pause');
    });

    it('passes any controller message through: the controller owns the step wording (issue #678 review)', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.stepInto.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Stepped into', location: { file: '/app/main.py', line: 3, column: 1 } }
      });

      const result = await stepTool(ctx, { sessionId: 'test-session' }, 'step_into');
      const payload = JSON.parse(result.content[0].text);

      expect(payload.message).toBe('Stepped into');
      expect(payload.location).toEqual({ file: '/app/main.py', line: 3, column: 1 });
    });

    it('hoists exitCode and outputTail when a step ends with a non-zero exit (issue #1254)', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.stepOver.mockResolvedValue({
        success: true,
        state: 'stopped',
        data: {
          message: 'The step did not pause. The program exited with code 2. See outputTail (get_output has the full output).',
          exitCode: 2,
          outputTail: ['fatal error on step']
        }
      });

      const result = await stepTool(ctx, { sessionId: 'test-session' }, 'step_over');
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toEqual({
        success: true,
        state: 'stopped',
        message: 'The step did not pause. The program exited with code 2. See outputTail (get_output has the full output).',
        exitCode: 2,
        outputTail: ['fatal error on step']
      });
    });
  });

  describe('continueExecutionTool envelopes (issue #638)', () => {
    it('reports the reason and state when continue fails', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.continue.mockResolvedValue({
        success: false,
        error: 'No current thread ID',
        state: 'running'
      });

      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toEqual({ success: false, error: 'No current thread ID', state: 'running' });
    });

    function pausedContinue() {
      const lastStop = { reason: 'breakpoint', threadId: 2, timestamp: 10 };
      const session = { run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE, state: 'paused', lastStop, proxyManager: {} };
      scriptedStops(session);
      ctx.sessionManager.getSession.mockReturnValue(session);
      ctx.sessionManager.continue.mockResolvedValue({ success: true, state: 'paused' });
      return session;
    }

    it('reports the recorded landing when paused at acknowledgement', async () => {
      const { lastStop } = pausedContinue();
      const location = { file: 'app.mock', line: 22 };
      const snapshot = { locals: { n: 2 } };
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true, state: 'paused', data: { lastStop, location, snapshot, message: 'Paused (breakpoint) at app.mock:22' }
      });
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true, state: 'paused', message: 'Continued execution and paused again (breakpoint) at app.mock:22',
        sessionId: 'test-session', lastStop, location, snapshot
      });
    });

    it.each(['running', 'stopped'])('answers %s without waiting if the pause ended before inspection', async state => {
      const session = pausedContinue();
      ctx.sessionManager.continue.mockImplementationOnce(async () => {
        const acknowledgement = { success: true, state: session.state };
        session.state = state;
        return acknowledgement;
      });

      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');

      expect(JSON.parse(result.content[0].text)).toEqual({ success: true, message: 'Continued execution', state });
      expect(ctx.sessionManager.waitForStop).not.toHaveBeenCalled();
    });

    it.each(['running', 'stopped'])('reports %s if the session moves during the landing read', async state => {
      const session = pausedContinue();
      ctx.sessionManager.waitForStop.mockImplementation(async () => {
        session.state = state;
        if (state === 'stopped') throw new Error('adapter exited');
        return { success: true, state: 'paused', data: { location: { file: 'old', line: 1 } } };
      });
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text)).toEqual({ success: true, message: 'Continued execution', state });
    });

    it('discards the landing if a different stop replaces it during the read', async () => {
      const session = pausedContinue();
      ctx.sessionManager.waitForStop.mockImplementation(async () => {
        const lastStop = session.lastStop;
        session.lastStop = { ...lastStop, threadId: 3 };
        return { success: true, state: 'paused', data: { lastStop, location: { file: 'old', line: 1 }, snapshot: { locals: { old: true } } } };
      });
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true, state: 'paused', sessionId: 'test-session', lastStop: session.lastStop,
        message: 'Continued execution and paused again. A newer stop arrived and wait_for_stop describes it.'
      });
    });

    it('reports a missing session if it disappears while reading the stop', async () => {
      pausedContinue();
      ctx.sessionManager.waitForStop.mockImplementation(async () => {
        ctx.sessionManager.getSession.mockReturnValue(undefined);
        throw new Error('session closed');
      });
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text)).toEqual({ success: false, error: 'Session not found: test-session' });
    });

    it.each(['running', 'paused'])('keeps the discovery note when %s without a landing readout', async state => {
      const { lastStop } = pausedContinue();
      const note = 'Used thread 7, the first thread returned because the stop reported no thread ID.';
      ctx.sessionManager.continue.mockResolvedValue({ success: true, state, data: { message: note } });
      ctx.sessionManager.waitForStop.mockRejectedValue(new Error('inspection failed'));
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text)).toEqual(state === 'running'
        ? { success: true, state, message: 'Continued execution', note }
        : { success: true, state, message: 'Continued execution and paused again', note, sessionId: 'test-session', lastStop });
    });

    it('keeps the recorded stop if inspection throws while still paused', async () => {
      const { lastStop } = pausedContinue();
      ctx.sessionManager.waitForStop.mockRejectedValue(new Error('inspection failed'));
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true, state: 'paused', sessionId: 'test-session', lastStop,
        message: 'Continued execution and paused again'
      });
    });

    it('still names the resume if wait changes its paused wording', async () => {
      const { lastStop } = pausedContinue();
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true, state: 'paused', data: { lastStop, message: 'Breakpoint reached.' }
      });
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text).message).toBe('Continued execution and paused again. Breakpoint reached.');
    });

    it('keeps the available stop and tree fields without a location', async () => {
      const { lastStop } = pausedContinue();
      const fields = { sessionId: 'test-session', lastStop, childrenReleased: 1, note: 'No frame', threadId: 2 };
      ctx.sessionManager.waitForStop.mockResolvedValue({
        success: true, state: 'paused', data: { ...fields, message: 'Paused (breakpoint). One child was released.' }
      });
      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true, state: 'paused', ...fields,
        message: 'Continued execution and paused again (breakpoint). One child was released.'
      });
    });

    it('still converts typed session errors into success:false results', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.continue.mockRejectedValue(new ProxyNotRunningError('test-session', 'continue'));

      const result = await continueExecutionTool(ctx, { sessionId: 'test-session' }, 'continue_execution');
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.error).toContain('no active proxy');
    });
  });

  describe('handlePause with threadId', () => {
    it('should pass threadId to session manager pause', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.pause = vi.fn().mockResolvedValue({ success: true, state: 'paused' });

      const result = await handlePause(ctx, { sessionId: 'test-session', threadId: 7 });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(true);
      expect(ctx.sessionManager.pause).toHaveBeenCalledWith('test-session', 7);
    });

    it('should pass undefined threadId when not provided', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.pause = vi.fn().mockResolvedValue({ success: true, state: 'paused' });

      await handlePause(ctx, { sessionId: 'test-session' });

      expect(ctx.sessionManager.pause).toHaveBeenCalledWith('test-session', undefined);
    });
  });

  describe('handlePause', () => {
    it('returns result on success', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.pause = vi.fn().mockResolvedValue({ success: true, state: 'paused' });

      const result = await handlePause(ctx, { sessionId: 'test-session' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.state).toBe('paused');
    });

    it('hoists pending to the top level and keeps data whole (issue #906)', async () => {
      ctx.sessionManager.getSession.mockReturnValue({ run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE });
      ctx.sessionManager.pause = vi.fn().mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Pause requested; no stopped event within 5s.', pending: true }
      });

      const payload = JSON.parse((await handlePause(ctx, { sessionId: 'test-session' })).content[0].text);

      expect(payload.pending).toBe(true);
      expect(payload.message).toBe('Pause requested; no stopped event within 5s.');
      expect(payload.data).toEqual({ message: 'Pause requested; no stopped event within 5s.', pending: true });
      expect(payload).not.toHaveProperty('location');
    });

    it('hoists the stop reason, location, threadId and note, and reads the line context (issue #906)', async () => {
      ctx.sessionManager.getSession.mockReturnValue({ run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE });
      ctx.sessionManager.pause = vi.fn().mockResolvedValue({
        success: true,
        state: 'paused',
        data: {
          message: 'Paused',
          stopReason: 'pause',
          rawStopReason: 'exception',
          location: { file: '/app/main.cpp', line: 20, column: 3 },
          threadId: 45324,
          note: 'The stop was reported on thread 31208; showing thread 45324.'
        }
      });
      ctx.lineReader = { getLineContext: vi.fn().mockResolvedValue({ lineContent: 'sleep(1);', surrounding: [] }) };

      const payload = JSON.parse((await handlePause(ctx, { sessionId: 'test-session' })).content[0].text);

      expect(payload).toMatchObject({
        success: true,
        state: 'paused',
        message: 'Paused',
        stopReason: 'pause',
        rawStopReason: 'exception',
        location: { file: '/app/main.cpp', line: 20, column: 3 },
        threadId: 45324,
        note: 'The stop was reported on thread 31208; showing thread 45324.',
        context: { lineContent: 'sleep(1);', surrounding: [] }
      });
      expect(payload).not.toHaveProperty('pending');
      expect(ctx.lineReader.getLineContext).toHaveBeenCalledWith('/app/main.cpp', 20, { contextLines: 2 });
      expect(payload.data.location).toEqual({ file: '/app/main.cpp', line: 20, column: 3 });
    });

    it('returns a failed pause as the controller reported it', async () => {
      ctx.sessionManager.getSession.mockReturnValue({ run: {}, id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE });
      ctx.sessionManager.pause = vi.fn().mockResolvedValue({ success: false, state: 'running', error: 'Cannot pause in state: running' });

      const payload = JSON.parse((await handlePause(ctx, { sessionId: 'test-session' })).content[0].text);

      expect(payload).toEqual({ success: false, state: 'running', error: 'Cannot pause in state: running' });
    });

    it('returns success:false when session validation fails', async () => {
      ctx.sessionManager.pause = vi.fn().mockRejectedValue(new Error('some pause error'));
      ctx.sessionManager.getSession.mockReturnValue(null);

      const result = await handlePause(ctx, { sessionId: 'test-session' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.error).toContain('Session not found: test-session');
    });

    it('converts SessionTerminatedError into a success:false result', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.pause = vi.fn().mockRejectedValue(new SessionTerminatedError('test-session'));

      const result = await handlePause(ctx, { sessionId: 'test-session' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.error).toContain('Session is terminated: test-session');
    });

    it('converts ProxyNotRunningError into a success:false result', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.pause = vi.fn().mockRejectedValue(new ProxyNotRunningError('test-session', 'pause execution'));

      const result = await handlePause(ctx, { sessionId: 'test-session' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.error).toContain('test-session');
    });

    it('wraps generic errors as McpError', async () => {
      ctx.sessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.ACTIVE
      });
      ctx.sessionManager.pause = vi.fn().mockRejectedValue(new Error('unexpected'));

      await expect(handlePause(ctx, { sessionId: 'test-session' }))
        .rejects.toThrow('Failed to pause execution');
    });
  });
});

describe('stop snapshot hoisting (issue #982)', () => {
  let ctx: any;
  const liveSession = { id: 'test-session', sessionLifecycle: SessionLifecycleState.ACTIVE };
  const snapshot = {
    frames: [{ name: 'main', file: '/app/main.py', line: 12 }],
    locals: { x: '1' }
  };

  beforeEach(() => {
    ctx = createMockToolContext();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('wait_for_stop hoists the snapshot to the top level', async () => {
    ctx.sessionManager.getSession.mockReturnValue(liveSession);
    ctx.sessionManager.waitForStop.mockResolvedValue({
      success: true,
      state: 'paused',
      data: {
        message: 'Paused (breakpoint) at /app/main.py:12',
        lastStop: { reason: 'breakpoint', threadId: 1, timestamp: 1 },
        location: { file: '/app/main.py', line: 12, column: 1 },
        snapshot
      }
    });

    const result = await waitForStopTool(ctx, { sessionId: 'test-session' }, 'wait_for_stop');
    const payload = JSON.parse(result.content[0].text);

    expect(payload.snapshot).toEqual(snapshot);
    expect(payload).not.toHaveProperty('data');
  });

  it('pause_execution hoists the snapshot and strips it from the embedded data', async () => {
    ctx.sessionManager.getSession.mockReturnValue(liveSession);
    ctx.sessionManager.pause = vi.fn().mockResolvedValue({
      success: true,
      state: 'paused',
      data: {
        message: 'Paused',
        stopReason: 'pause',
        location: { file: '/app/main.py', line: 12, column: 1 },
        snapshot
      }
    });

    const result = await handlePause(ctx, { sessionId: 'test-session' });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.snapshot).toEqual(snapshot);
    expect(payload.data).not.toHaveProperty('snapshot');
    expect(payload.data.message).toBe('Paused');
  });
});
