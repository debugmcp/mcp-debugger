/**
 * Unit tests for every server-layer answer surface when a JavaScript launch
 * ends without a program target connecting (issue #1464):
 * - list_breakpoints
 * - set_breakpoint (line and function branches)
 * - get_output
 * - continue_execution
 * - list_debug_sessions
 * - output resource (debug://sessions/{id}/output)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionLifecycleState, SessionState } from '@debugmcp/shared';
import { listBreakpointsTool, setBreakpointTool } from '../../../../src/server/handlers/breakpoint-tools.js';
import { handleGetOutput } from '../../../../src/server/handlers/output-tools.js';
import { continueExecutionTool } from '../../../../src/server/handlers/execution-tools.js';
import { handleListDebugSessions } from '../../../../src/server/handlers/session-tools.js';
import { registerResourceHandlers } from '../../../../src/server/output-resources.js';
import { OutputRingBuffer } from '../../../../src/session/output-buffer.js';
import { SessionTerminatedError } from '../../../../src/errors/debug-errors.js';
import { createMockToolContext, createMockServer, getResourceHandlers } from './server-test-helpers.js';

vi.mock('../../../../src/container/dependencies.js');
vi.mock('../../../../src/session/session-manager.js');

const NO_TARGET_PATTERN =
  /No program target ever connected to the debug adapter, so no breakpoint, entry stop or logpoint could take effect in this run\./;

function makeEndedSession(runOverrides: Record<string, unknown> = {}, state: SessionState = SessionState.STOPPED) {
  const buffer = new OutputRingBuffer();
  buffer.push('stdout', 'app ran: 3\n');
  return {
    id: 'sess-1',
    name: 'js-session',
    language: 'javascript',
    logDir: '/logs/sess-1/run-1',
    state,
    sessionLifecycle: state === SessionState.STOPPED ? SessionLifecycleState.TERMINATED : SessionLifecycleState.ACTIVE,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:01Z'),
    outputBuffer: buffer,
    breakpoints: new Map(),
    functionBreakpoints: new Map(),
    run: {
      attachMode: false,
      expectsProgramTarget: true,
      ...runOverrides
    }
  };
}

describe('Server surfaces when a launch ends without a program target connecting (issue #1464)', () => {
  let ctx: any;

  beforeEach(() => {
    ctx = createMockToolContext();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('list_breakpoints', () => {
    it('warns why unverified breakpoints could not bind when the run ended without a target', async () => {
      const session = makeEndedSession();
      ctx.sessionManager.getSession.mockReturnValue(session);
      ctx.listBreakpoints = vi.fn().mockReturnValue([
        { id: 'bp-1', file: '/work/app.js', line: 2, verified: false },
        { id: 'lp-1', file: '/work/app.js', line: 3, verified: false, logMessage: 'y={y}' }
      ]);
      ctx.sessionManager.listFunctionBreakpoints = vi.fn().mockReturnValue([]);

      const res = await listBreakpointsTool(ctx, { sessionId: 'sess-1' }, 'list_breakpoints');
      const payload = JSON.parse(res.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.warning).toMatch(NO_TARGET_PATTERN);
      expect(payload.warning).not.toContain("The adapter's log for this run:");
    });

    it('omits the warning when a target connected, for attach, for noDebug, or with no unverified breakpoints', async () => {
      for (const runOverrides of [
        { programTargetConnected: true },
        { attachMode: true },
        { launchDebuggerOff: true }
      ]) {
        ctx.sessionManager.getSession.mockReturnValue(makeEndedSession(runOverrides));
        ctx.listBreakpoints = vi.fn().mockReturnValue([
          { id: 'bp-1', file: '/work/app.js', line: 2, verified: false }
        ]);
        ctx.sessionManager.listFunctionBreakpoints = vi.fn().mockReturnValue([]);

        const res = await listBreakpointsTool(ctx, { sessionId: 'sess-1' }, 'list_breakpoints');
        const payload = JSON.parse(res.content[0].text);
        expect(payload.warning ?? '').not.toMatch(/no program target/i);
      }

      // 0 breakpoints: nothing unexplained
      ctx.sessionManager.getSession.mockReturnValue(makeEndedSession());
      ctx.listBreakpoints = vi.fn().mockReturnValue([]);
      ctx.sessionManager.listFunctionBreakpoints = vi.fn().mockReturnValue([]);
      const emptyRes = await listBreakpointsTool(ctx, { sessionId: 'sess-1' }, 'list_breakpoints');
      expect(JSON.parse(emptyRes.content[0].text).warning ?? '').not.toMatch(/no program target/i);
    });
  });

  describe('set_breakpoint after the end', () => {
    it('adds a warning on line set_breakpoint while keeping success:true and verified:false', async () => {
      ctx.sessionManager.getSession.mockReturnValue(makeEndedSession());
      ctx.setBreakpoint = vi.fn().mockResolvedValue({
        breakpoint: { id: 'bp-new', file: '/work/app.js', line: 1, verified: false },
        contentAddressable: false
      });

      const res = await setBreakpointTool(ctx, { sessionId: 'sess-1', file: '/work/app.js', line: 1 }, 'set_breakpoint');
      const payload = JSON.parse(res.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.verified).toBe(false);
      expect(payload.warning).toMatch(NO_TARGET_PATTERN);
      expect(payload.warning).toMatch(/next launch/i);
      expect(payload.warning).not.toContain("The adapter's log for this run:");
    });

    it('adds a warning on function set_breakpoint when the run ended without a target', async () => {
      ctx.sessionManager.getSession.mockReturnValue(makeEndedSession());
      ctx.validateFunctionBreakpointSupport = vi.fn().mockReturnValue({});
      ctx.sessionManager.resolveFunctionBreakpointName = vi.fn().mockReturnValue({
        requestedName: 'foo',
        effectiveName: 'foo'
      });
      ctx.setFunctionBreakpoint = vi.fn().mockResolvedValue({
        breakpoint: { id: 'fbp-1', functionName: 'foo', verified: false }
      });

      const res = await setBreakpointTool(ctx, { sessionId: 'sess-1', function: 'foo' }, 'set_breakpoint');
      const payload = JSON.parse(res.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.verified).toBe(false);
      expect(payload.warning).toMatch(NO_TARGET_PATTERN);
      expect(payload.warning).toMatch(/next launch/i);
      expect(payload.warning).not.toContain("The adapter's log for this run:");
    });

    it('omits the warning when the previous run had a connected target', async () => {
      ctx.sessionManager.getSession.mockReturnValue(makeEndedSession({ programTargetConnected: true }));
      ctx.setBreakpoint = vi.fn().mockResolvedValue({
        breakpoint: { id: 'bp-new', file: '/work/app.js', line: 1, verified: false },
        contentAddressable: false
      });

      const res = await setBreakpointTool(ctx, { sessionId: 'sess-1', file: '/work/app.js', line: 1 }, 'set_breakpoint');
      const payload = JSON.parse(res.content[0].text);
      expect(payload.warning ?? '').not.toMatch(/no program target/i);
    });
  });

  describe('get_output', () => {
    it('returns stdout and adds a note explaining that no program target connected', async () => {
      ctx.sessionManager.getSession.mockReturnValue(makeEndedSession());
      ctx.sessionManager.outputOnFor = vi.fn().mockReturnValue(undefined);
      ctx.sessionManager.treeChildrenOf = vi.fn().mockReturnValue(undefined);

      const res = await handleGetOutput(ctx, { sessionId: 'sess-1' });
      const payload = JSON.parse(res.content[0].text);

      expect(payload.success).toBe(true);
      expect(payload.entries.map((e: { output: string }) => e.output).join('')).toContain('app ran: 3');
      expect(payload.note).toMatch(NO_TARGET_PATTERN);
      expect(payload.note).not.toContain("The adapter's log for this run:");
    });

    it('omits the note when a target connected, for attach, for noDebug, or while running', async () => {
      ctx.sessionManager.outputOnFor = vi.fn().mockReturnValue(undefined);
      ctx.sessionManager.treeChildrenOf = vi.fn().mockReturnValue(undefined);

      for (const session of [
        makeEndedSession({ programTargetConnected: true }),
        makeEndedSession({ attachMode: true }),
        makeEndedSession({ launchDebuggerOff: true }),
        makeEndedSession({}, SessionState.INITIALIZING)
      ]) {
        ctx.sessionManager.getSession.mockReturnValue(session);
        const res = await handleGetOutput(ctx, { sessionId: 'sess-1' });
        const payload = JSON.parse(res.content[0].text);
        expect(payload.note ?? '').not.toMatch(/no program target/i);
      }
    });
  });

  describe('continue_execution on an ended session', () => {
    it('adds message beside SessionTerminatedError when the run ended without a target', async () => {
      ctx.sessionManager.getSession.mockReturnValue(makeEndedSession());
      ctx.continueExecution = vi.fn().mockRejectedValue(new SessionTerminatedError('sess-1'));

      const res = await continueExecutionTool(ctx, { sessionId: 'sess-1' }, 'continue_execution');
      const payload = JSON.parse(res.content[0].text);

      expect(payload.success).toBe(false);
      expect(payload.error).toBe('Session is terminated: sess-1');
      expect(payload.message).toMatch(NO_TARGET_PATTERN);
      expect(payload.message).not.toContain("The adapter's log for this run:");
    });

    it('keeps the plain error without message when a target had connected', async () => {
      ctx.sessionManager.getSession.mockReturnValue(makeEndedSession({ programTargetConnected: true }));
      ctx.continueExecution = vi.fn().mockRejectedValue(new SessionTerminatedError('sess-1'));

      const res = await continueExecutionTool(ctx, { sessionId: 'sess-1' }, 'continue_execution');
      const payload = JSON.parse(res.content[0].text);

      // The state comes from the dead-target work (#1474); no sentence is added.
      expect(payload).toEqual({
        success: false,
        error: 'Session is terminated: sess-1',
        state: 'stopped'
      });
    });
  });

  describe('list_debug_sessions', () => {
    it('surfaces endNote when programEnd.note carries the no-target explanation', async () => {
      ctx.sessionManager.getSessionsVisibleTo = vi.fn().mockReturnValue([{
        id: 'sess-1',
        name: 'js-session',
        language: 'javascript',
        state: SessionState.STOPPED,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:01Z'),
        exitCode: 0,
        programEnd: {
          note: 'No program target ever connected to the debug adapter, so no breakpoint, entry stop or logpoint could take effect in this run.'
        }
      }]);
      ctx.sessionManager.idleMsOf = vi.fn().mockReturnValue(10);

      const res = await handleListDebugSessions(ctx);
      const payload = JSON.parse(res.content[0].text);
      expect(payload.sessions[0].endNote).toMatch(NO_TARGET_PATTERN);
    });
  });

  describe('output resource (debug://sessions/{id}/output)', () => {
    it('prepends the no-target sentence ahead of the transcript when the run ended without a target', async () => {
      const mockServer = createMockServer();
      const session = makeEndedSession();
      const mockSm = {
        getSessionsVisibleTo: vi.fn().mockReturnValue([]),
        isSessionVisibleTo: vi.fn().mockReturnValue(true),
        getSession: vi.fn().mockReturnValue(session),
        outputOnFor: vi.fn().mockReturnValue(undefined)
      };
      registerResourceHandlers(
        mockServer as any,
        mockSm as any,
        { subscribe: vi.fn(), unsubscribe: vi.fn() },
        { readTail: vi.fn() } as any
      );
      const { readResourceHandler } = getResourceHandlers(mockServer);

      const res = await readResourceHandler({
        method: 'resources/read',
        params: { uri: 'debug://sessions/sess-1/output' }
      });
      const text = (res.contents[0] as { text: string }).text;
      expect(text).toMatch(NO_TARGET_PATTERN);
      expect(text).not.toContain("The adapter's log for this run:");
      expect(text).toContain('app ran: 3\n');

      // When target connected, transcript is verbatim with no header
      (session.run as Record<string, unknown>).programTargetConnected = true;
      const connectedRes = await readResourceHandler({
        method: 'resources/read',
        params: { uri: 'debug://sessions/sess-1/output' }
      });
      expect((connectedRes.contents[0] as { text: string }).text).toBe('app ran: 3\n');

      // Child session resource walks parentSessionId via getSession to inspect the shared run
      const childSession = {
        ...makeEndedSession({ programTargetConnected: true }),
        id: 'child-1',
        parentSessionId: 'sess-1'
      };
      mockSm.getSession.mockImplementation((id: string) => (id === 'child-1' ? childSession : session));
      mockSm.outputOnFor.mockReturnValue('sess-1');
      const childRes = await readResourceHandler({
        method: 'resources/read',
        params: { uri: 'debug://sessions/child-1/output' }
      });
      const childText = (childRes.contents[0] as { text: string }).text;
      expect(childText).toContain('debug://sessions/sess-1/output');
      expect(childText).not.toMatch(/no program target/i);
    });
  });
});
