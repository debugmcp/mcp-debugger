/**
 * SessionManager DAP operations tests
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DebugProtocol } from '@vscode/debugprotocol';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { markChildOrigin } from '../../../../src/utils/child-origin-events.js';
import { TEST_SETUP_WRITE } from '../../../../src/session/machine/transition-table.js';
import {
  type AdapterPolicy,
  CppAdapterPolicy,
  DebugLanguage,
  JavaAdapterPolicy,
  JsDebugAdapterPolicy,
  PythonAdapterPolicy,
  RubyAdapterPolicy,
  RustAdapterPolicy,
  SessionState
} from '@debugmcp/shared';
import {
  createMockDependencies,
  createPausedSession,
  overridePolicy
} from './session-manager-test-utils.js';
import { threadStacksHandler } from '../../../test-utils/mocks/thread-stacks.js';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';
import { ProxyNotRunningError } from '../../../../src/errors/debug-errors.js';
import { DapRequestFailure, DapResponseError } from '../../../../src/proxy/dap-response-error.js';
import {
  PROXY_STEP_LEFT_STACK_EVENT,
  PROXY_STEP_WALK_ENDED_EVENT,
  PROXY_STEP_WALK_STARTED_EVENT
} from '../../../../src/proxy/dap-proxy-interfaces.js';
import { setSessionStateForTest } from '../../../test-utils/helpers/session-state.js';

/**
 * A `breakpoint` event body as the proxy delivers it for a CHILD session event.
 *
 * `__mcpChildOrigin` is a private, transient marker (`src/utils/child-origin-events.ts`,
 * issues #500/#495) that is stamped as a child event re-enters the parent stream and
 * stripped where the SessionManager consumes it -- deliberately not part of the public
 * `BreakpointEvent` body. Stamping it here with production's own helper rather than
 * writing the literal key means this test cannot drift from the key
 * `consumeChildOrigin` actually reads.
 */
function childBreakpointEvent(
  reason: string,
  breakpoint: DebugProtocol.Breakpoint
): DebugProtocol.BreakpointEvent['body'] {
  const body: DebugProtocol.BreakpointEvent['body'] = { reason, breakpoint };
  markChildOrigin(body);
  return body;
}

describe('SessionManager - DAP Operations', () => {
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

  describe('Breakpoint Management', () => {
    it('should queue breakpoints before session starts', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      const { breakpoint: bp1 } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      const { breakpoint: bp2 } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });
      
      expect(bp1.verified).toBe(false);
      expect(bp2.verified).toBe(false);
      
      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.breakpoints.size).toBe(2);
    });

    it('should send breakpoints to active session', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      // Start debugging first
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      
      // Clear previous calls
      dependencies.mockProxyManager.dapRequestCalls = [];
      
      // Set breakpoint on active session
      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 15 });
      
      // Should be verified immediately
      expect(bp.verified).toBe(true);
      expect(dependencies.mockProxyManager.dapRequestCalls).toHaveLength(1);
      expect(dependencies.mockProxyManager.dapRequestCalls[0]).toMatchObject({
        command: 'setBreakpoints',
        args: expect.objectContaining({
          source: { path: expect.stringContaining('test.py'), name: 'test.py' }
        })
      });
    });

    it('should handle conditional breakpoints', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      
      dependencies.mockProxyManager.dapRequestCalls = [];
      
      const { breakpoint: bp } = await sessionManager.setBreakpoint(
        session.id,
        { file: 'test.py', line: 25, condition: 'x > 10' }
      );
      
      expect(bp.condition).toBe('x > 10');
      expect(dependencies.mockProxyManager.dapRequestCalls[0].args.breakpoints[0]).toMatchObject({
        line: 25,
        condition: 'x > 10'
      });
    });

    it('captures the adapter-assigned breakpoint id from the setBreakpoints response', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'setBreakpoints') {
          return {
            success: true,
            body: {
              breakpoints: args?.breakpoints?.map((bp: { line: number }, i: number) => ({
                id: 55 + i,
                verified: true,
                line: bp.line
              })) || []
            }
          };
        }
        return { success: true };
      });

      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 15 });

      expect(bp.verified).toBe(true);
      expect(bp.adapterId).toBe(55);
    });
  });

  describe('logpoints (logMessage)', () => {
    it('stores logMessage and sends it on the live setBreakpoints path', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.dapRequestCalls = [];

      const { breakpoint: bp } = await sessionManager.setBreakpoint(
        session.id, { file: 'test.py', line: 20, logMessage: 'value is {x}' }
      );

      expect(bp.logMessage).toBe('value is {x}');
      expect(dependencies.mockProxyManager.dapRequestCalls[0].args.breakpoints[0]).toMatchObject({
        line: 20,
        logMessage: 'value is {x}'
      });
      const [listed] = sessionManager.listBreakpoints(session.id);
      expect(listed.logMessage).toBe('value is {x}');
    });

    it('carries logMessage and suspendPolicy into the launch-time initialBreakpoints snapshot', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.setBreakpoint(
        session.id,
        { file: 'test.py', line: 20, condition: 'x > 1', suspendPolicy: 'thread', logMessage: 'value is {x}' }
      );
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      const startConfig = dependencies.mockProxyManager.startCalls[0];
      expect(startConfig.initialBreakpoints).toEqual([
        expect.objectContaining({
          id: expect.any(String), // echo key for breakpoints_synced (issue #439)
          file: 'test.py',
          line: 20,
          condition: 'x > 1',
          suspendPolicy: 'thread',
          logMessage: 'value is {x}'
        })
      ]);
    });

    it('allows condition and logMessage together', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.dapRequestCalls = [];

      await sessionManager.setBreakpoint(
        session.id, { file: 'test.py', line: 21, condition: 'x > 5', logMessage: 'big x: {x}' }
      );

      expect(dependencies.mockProxyManager.dapRequestCalls[0].args.breakpoints[0]).toMatchObject({
        line: 21,
        condition: 'x > 5',
        logMessage: 'big x: {x}'
      });
    });
  });

  describe('launch-time breakpoint verification sync', () => {
    // Breakpoints queued before start_debugging are sent by the proxy worker
    // as initialBreakpoints. The worker forwards its setBreakpoints results
    // via the breakpoints_synced status (issue #439); the post-launch
    // re-sync remains as a belt-and-braces pass for live sessions.
    it('marks pre-launch breakpoints verified in the store once the launch completes', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      expect(bp.verified).toBe(false);

      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(dependencies.mockProxyManager.dapRequestCalls).toContainEqual({
        command: 'setBreakpoints',
        args: expect.objectContaining({ __mcpForceFreshEcho: true })
      });
    });

    it('stamps the store from the worker breakpoints-synced results (issue #439)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      const [queued] = sessionManager.listBreakpoints(session.id);

      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
        { id: queued.id, file: 'test.py', line: 10, verified: true, adapterId: 5, boundLine: 11, message: 'Resolved' }
      ]);

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.verifiedBy).toBe('adapter');
      expect(stored.adapterId).toBe(5);
      expect(stored.line).toBe(11);
      expect(stored.message).toBe('Resolved');
    });

    it('keeps verified state for a launch that terminates before ever pausing (issue #439)', async () => {
      // The logpoint shape: the program runs to completion without a pause,
      // so the session is already STOPPED when the post-launch re-sync gate
      // is evaluated — the worker's breakpoints_synced status must be the
      // path that stamps the store.
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 18, logMessage: 'LOGPOINT {x}' });
      const [queued] = sessionManager.listBreakpoints(session.id);
      expect(queued.verified).toBe(false);

      // Simulate the worker: results arrive during launch, then the (short)
      // program exits before the readiness wait ever sees a pause.
      dependencies.mockProxyManager.once('initialized', () => {
        dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
          { id: queued.id, file: 'test.py', line: 18, verified: true, adapterId: 3 }
        ]);
        dependencies.mockProxyManager.simulateEvent('terminated');
      });

      await sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: false });
      await vi.runAllTimersAsync();

      expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.STOPPED);
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.adapterId).toBe(3);
    });

    it('skips breakpoints-synced entries with unknown or missing ids (issue #439)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });

      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      const [before] = sessionManager.listBreakpoints(session.id);
      const verifiedBefore = before.verified;

      dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
        { id: 'no-such-id', file: 'test.py', line: 10, verified: false },
        { file: 'test.py', line: 10, verified: false } // legacy: no id
      ]);

      const [after] = sessionManager.listBreakpoints(session.id);
      expect(after.verified).toBe(verifiedBefore);
      expect(after.adapterId).toBe(before.adapterId);
    });
  });

  describe('listBreakpoints', () => {
    it('lists queued breakpoints sorted by file then line before launch', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.setBreakpoint(session.id, { file: 'b.py', line: 20 });
      await sessionManager.setBreakpoint(session.id, { file: 'a.py', line: 30 });
      await sessionManager.setBreakpoint(session.id, { file: 'a.py', line: 10 });

      const breakpoints = sessionManager.listBreakpoints(session.id);

      expect(breakpoints.map(bp => `${bp.file}:${bp.line}`)).toEqual([
        'a.py:10',
        'a.py:30',
        'b.py:20'
      ]);
      expect(breakpoints.every(bp => bp.verified === false)).toBe(true);
      expect(breakpoints.every(bp => typeof bp.id === 'string')).toBe(true);
    });

    it('filters by file when one is given', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.setBreakpoint(session.id, { file: 'a.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'b.py', line: 20 });

      const breakpoints = sessionManager.listBreakpoints(session.id, 'b.py');

      expect(breakpoints).toHaveLength(1);
      expect(breakpoints[0].file).toBe('b.py');
    });
  });

  describe('removeBreakpoint', () => {
    it('removes a queued breakpoint without any DAP traffic', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      const { breakpoint: bp1 } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });

      const result = await sessionManager.removeBreakpoint(session.id, bp1.id);

      expect(result.removed?.id).toBe(bp1.id);
      expect(sessionManager.listBreakpoints(session.id)).toHaveLength(1);
      expect(dependencies.mockProxyManager.dapRequestCalls).toHaveLength(0);
    });

    it('re-sends the remaining per-file set when removing while live', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      const { breakpoint: bp1 } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });
      dependencies.mockProxyManager.dapRequestCalls = [];

      const result = await sessionManager.removeBreakpoint(session.id, bp1.id);

      expect(result.removed?.id).toBe(bp1.id);
      expect(dependencies.mockProxyManager.dapRequestCalls).toHaveLength(1);
      expect(dependencies.mockProxyManager.dapRequestCalls[0]).toMatchObject({
        command: 'setBreakpoints',
        args: expect.objectContaining({
          breakpoints: [expect.objectContaining({ line: 20 })]
        })
      });
    });

    it('sends an empty array when the last breakpoint in a file is removed', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      dependencies.mockProxyManager.dapRequestCalls = [];

      await sessionManager.removeBreakpoint(session.id, bp.id);

      expect(dependencies.mockProxyManager.dapRequestCalls[0]).toMatchObject({
        command: 'setBreakpoints',
        args: expect.objectContaining({ breakpoints: [] })
      });
      expect(sessionManager.listBreakpoints(session.id)).toHaveLength(0);
    });

    it('returns no removed breakpoint for an unknown id', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      const result = await sessionManager.removeBreakpoint(session.id, 'no-such-id');

      expect(result.removed).toBeUndefined();
    });
  });

  describe('removeBreakpointsByLocation', () => {
    it('removes every breakpoint at the given file and line', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10, condition: 'x > 1' });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10, condition: 'x > 2' });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });

      const result = await sessionManager.removeBreakpointsByLocation(session.id, 'test.py', 10);

      expect(result.removed).toHaveLength(2);
      expect(sessionManager.listBreakpoints(session.id).map(bp => bp.line)).toEqual([20]);
    });

    it('removes nothing when no breakpoint exists at the location', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });

      const result = await sessionManager.removeBreakpointsByLocation(session.id, 'test.py', 99);

      expect(result.removed).toHaveLength(0);
      expect(sessionManager.listBreakpoints(session.id)).toHaveLength(1);
    });
  });

  describe('clearBreakpoints', () => {
    it('clears only the given file and re-sends its (now empty) set while live', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      await sessionManager.setBreakpoint(session.id, { file: 'a.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'a.py', line: 20 });
      await sessionManager.setBreakpoint(session.id, { file: 'b.py', line: 30 });
      dependencies.mockProxyManager.dapRequestCalls = [];

      const result = await sessionManager.clearBreakpoints(session.id, 'a.py');

      expect(result.cleared).toBe(2);
      expect(result.files).toEqual(['a.py']);
      expect(dependencies.mockProxyManager.dapRequestCalls).toHaveLength(1);
      expect(dependencies.mockProxyManager.dapRequestCalls[0]).toMatchObject({
        command: 'setBreakpoints',
        args: expect.objectContaining({
          source: { path: 'a.py', name: 'a.py' },
          breakpoints: []
        })
      });
      expect(sessionManager.listBreakpoints(session.id).map(bp => bp.file)).toEqual(['b.py']);
    });

    it('clears every file when no file is given', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      await sessionManager.setBreakpoint(session.id, { file: 'a.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'b.py', line: 20 });
      dependencies.mockProxyManager.dapRequestCalls = [];

      const result = await sessionManager.clearBreakpoints(session.id);

      expect(result.cleared).toBe(2);
      expect(result.files.sort()).toEqual(['a.py', 'b.py']);
      expect(dependencies.mockProxyManager.dapRequestCalls).toHaveLength(2);
      expect(
        dependencies.mockProxyManager.dapRequestCalls.every(
          call => call.command === 'setBreakpoints' && call.args.breakpoints.length === 0
        )
      ).toBe(true);
      expect(sessionManager.listBreakpoints(session.id)).toHaveLength(0);
    });

    it('reports zero cleared as success with no DAP traffic', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      const result = await sessionManager.clearBreakpoints(session.id);

      expect(result.cleared).toBe(0);
      expect(result.files).toEqual([]);
      expect(dependencies.mockProxyManager.dapRequestCalls).toHaveLength(0);
    });
  });

  describe('breakpoint management after the debuggee exits', () => {
    // set/list/remove/clear all work in TERMINATED lifecycle: a
    // terminated-but-unclosed session keeps its queued breakpoints so they can
    // be adjusted before a relaunch (restart workflow, issues #238, #806).
    it('lists, removes, and clears store-only once the session is terminated', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      const { breakpoint: bp1 } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });

      dependencies.mockProxyManager.simulateEvent('terminated');
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.sessionLifecycle).toBe('terminated');
      dependencies.mockProxyManager.dapRequestCalls = [];

      expect(sessionManager.listBreakpoints(session.id)).toHaveLength(2);

      const removeResult = await sessionManager.removeBreakpoint(session.id, bp1.id);
      expect(removeResult.removed?.id).toBe(bp1.id);

      const clearResult = await sessionManager.clearBreakpoints(session.id);
      expect(clearResult.cleared).toBe(1);

      expect(dependencies.mockProxyManager.dapRequestCalls).toHaveLength(0);
    });

    it('keeps the store mutation and reports a warning when the live sync fails', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      const { breakpoint: bp1 } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });
      dependencies.mockProxyManager.shouldFailDapRequests = true;

      const result = await sessionManager.removeBreakpoint(session.id, bp1.id);

      expect(result.removed?.id).toBe(bp1.id);
      expect(result.warning).toContain('live sync failed');
      expect(sessionManager.listBreakpoints(session.id)).toHaveLength(1);
      // The mock's failure is a plain Error — a transport failure, not the
      // adapter's answer — so the surviving record is left as it was (issue #754).
      expect(sessionManager.listBreakpoints(session.id)[0].message).toBeUndefined();
    });

    it('leaves a verified survivor standing when a remove\'s re-send is refused, and warns (issue #754)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      const { breakpoint: bp1 } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'setBreakpoints') {
          throw new DapResponseError({ seq: 1, type: 'response', request_seq: 1, success: false, command, message: 'Server is not available' });
        }
        return {};
      });

      const result = await sessionManager.removeBreakpoint(session.id, bp1.id);

      expect(result.removed?.id).toBe(bp1.id);
      expect(result.warning).toContain('live sync failed: Server is not available');
      // The refusal answers the request, not the breakpoint: the adapter had
      // verified line 20 and never said it was gone, so it stands as it was.
      const [survivor] = sessionManager.listBreakpoints(session.id);
      expect(survivor).toMatchObject({ line: 20, verified: true, verifiedBy: 'adapter' });
      expect(survivor.message).toBeUndefined();
      expect(survivor.messageOrigin).toBeUndefined();
    });

    it('joins a refused post-launch re-send into the launch result and stamps the records (issue #754)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'setBreakpoints') {
          throw new DapResponseError({ seq: 1, type: 'response', request_seq: 1, success: false, command, message: 'adapter rejected setBreakpoints' });
        }
        return {};
      });

      const launched = sessionManager.startDebugging(session.id, 'test.py', undefined, { stopOnEntry: true });
      await vi.runAllTimersAsync();
      const result = await launched;

      expect(result.success).toBe(true);
      expect(result.data?.warning).toContain('The debugger refused the re-send of the breakpoints for test.py: adapter rejected setBreakpoints');
      expect(result.data?.warning).not.toContain('Breakpoint state updated');
      expect(sessionManager.listBreakpoints(session.id)[0]).toMatchObject({
        verified: false,
        message: 'adapter rejected setBreakpoints'
      });
    });
  });

  describe('DAP breakpoint events', () => {
    async function createSessionWithUnverifiedBp(adapterId?: number) {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'setBreakpoints') {
          return {
            success: true,
            body: {
              breakpoints: args?.breakpoints?.map((bp: { line: number }) => ({
                ...(adapterId !== undefined ? { id: adapterId } : {}),
                verified: false,
                line: bp.line
              })) || []
            }
          };
        }
        return { success: true };
      });

      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
      expect(bp.verified).toBe(false);
      return { session, bp };
    }

    it('follows CodeLLDB from zero locations to a resolved event (#1514)', async () => {
      const { session, bp } = await createSessionWithUnverifiedBp();
      overridePolicy(sessionManager, CppAdapterPolicy);
      const zero = { verified: true, message: 'Resolved locations: 0' };
      dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
        { id: bp.id, file: 'test.py', line: 10, adapterId: 55, ...zero }
      ]);
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored).toMatchObject({ verified: false, adapterId: 55, line: 10, message: zero.message });
      const changed = (message: string) => dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed', breakpoint: { id: 55, line: 11, verified: true, message }
      });
      changed(zero.message);
      expect(stored.verified).toBe(false);
      changed('Resolved locations: 1');
      expect(stored).toMatchObject({ verified: true, line: 11, message: 'Resolved locations: 1' });
    });

    it('applies deferred verification to the stored breakpoint by adapter id', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);

      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 55, verified: true, line: 16 }
      });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.line).toBe(16);
    });

    // A refusal stamped by a refused live re-send (issue #754) explains an
    // unverified record; it must not outlive the verification that
    // contradicts it, whichever path verifies the record.
    it('drops a stamped refusal when a breakpoint event verifies the record without a message (issue #754)', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);
      const [stored] = sessionManager.listBreakpoints(session.id);
      stored.message = 'Server is not available';
      stored.messageOrigin = 'refusal';

      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 55, verified: true, line: 10 }
      });

      expect(stored).toMatchObject({ verified: true, verifiedBy: 'adapter' });
      expect(stored.message).toBeUndefined();
      expect(stored.messageOrigin).toBeUndefined();
    });

    it('drops a stamped refusal when a stop names the record in hitBreakpointIds (issue #754)', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);
      const [stored] = sessionManager.listBreakpoints(session.id);
      stored.message = 'Server is not available';
      stored.messageOrigin = 'refusal';

      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
        reason: 'breakpoint',
        threadId: 1,
        hitBreakpointIds: [55]
      });

      expect(stored).toMatchObject({ verified: true, verifiedBy: 'hit' });
      expect(stored.message).toBeUndefined();
      expect(stored.messageOrigin).toBeUndefined();
    });

    it('drops a stamped refusal when the pre-launch echo verifies the record without a message, keeping a curated note (issue #754)', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);
      const [stored] = sessionManager.listBreakpoints(session.id);
      stored.message = 'Server is not available';
      stored.messageOrigin = 'refusal';
      const { breakpoint: second } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 20 });
      const curated = sessionManager.listBreakpoints(session.id).find((bp) => bp.id === second.id)!;
      const drift = 'Adapter does not advertise logpoint support — this may pause instead of logging';
      curated.message = drift;
      curated.messageOrigin = 'curated';

      dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
        { id: stored.id, file: 'test.py', line: 10, verified: true, adapterId: 55 },
        { id: curated.id, file: 'test.py', line: 20, verified: true, adapterId: 56 }
      ]);

      expect(stored.verified).toBe(true);
      expect(stored.message).toBeUndefined();
      expect(stored.messageOrigin).toBeUndefined();
      expect(curated.verified).toBe(true);
      expect(curated.message).toBe(drift);
    });

    it('marks a refused pre-launch echo as a refusal, so a later verification drops it (issue #754)', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);
      const [stored] = sessionManager.listBreakpoints(session.id);

      dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
        { id: stored.id, file: 'test.py', line: 10, verified: false, message: 'Not supported in noDebug mode', refused: true }
      ]);
      expect(stored).toMatchObject({ verified: false, message: 'Not supported in noDebug mode', messageOrigin: 'refusal' });

      dependencies.mockProxyManager.simulateEvent('breakpoint', { reason: 'changed', breakpoint: { id: 55, verified: true, line: 10 } });
      expect(stored.verified).toBe(true);
      expect(stored.message).toBeUndefined();
      expect(stored.messageOrigin).toBeUndefined();
    });

    it('applies the record rules to a function breakpoint event too: hit-proven stands, an unverified event clears the binding location (issue #754)', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);
      const managed = sessionManager.getSession(session.id)!;
      managed.functionBreakpoints.set('proven', {
        id: 'proven', functionName: 'main', verified: true, verifiedBy: 'hit', adapterId: 7, boundFile: '/src/main.rs', boundLine: 3
      });
      managed.functionBreakpoints.set('gone', {
        id: 'gone', functionName: 'helper', verified: true, verifiedBy: 'adapter', adapterId: 8, boundFile: '/src/h.rs', boundLine: 2
      });

      dependencies.mockProxyManager.simulateEvent('breakpoint', { reason: 'changed', breakpoint: { id: 7, verified: false } });
      dependencies.mockProxyManager.simulateEvent('breakpoint', { reason: 'changed', breakpoint: { id: 8, verified: false } });

      expect(managed.functionBreakpoints.get('proven')).toMatchObject({
        verified: true, verifiedBy: 'hit', adapterId: 7, boundFile: '/src/main.rs', boundLine: 3
      });
      const gone = managed.functionBreakpoints.get('gone')!;
      expect(gone.verified).toBe(false);
      expect(gone.verifiedBy).toBeUndefined();
      expect(gone.boundFile).toBeUndefined();
      expect(gone.boundLine).toBeUndefined();
    });

    it('ends an event whose id two function breakpoints share: it changes neither, nor the line breakpoint at its location (#1220)', async () => {
      const { session } = await createSessionWithUnverifiedBp(undefined);
      const managed = sessionManager.getSession(session.id)!;
      managed.functionBreakpoints.set('first', { id: 'first', functionName: 'main', verified: false, adapterId: 7 });
      managed.functionBreakpoints.set('second', { id: 'second', functionName: 'helper', verified: false, adapterId: 7 });

      // Bound where the line breakpoint sits: the location fallback would take it.
      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 7, verified: true, line: 10, source: { path: 'test.py' } }
      });

      for (const fn of managed.functionBreakpoints.values()) {
        expect(fn).toMatchObject({ verified: false, adapterId: 7 });
        expect(fn.verifiedBy).toBeUndefined();
        expect(fn.boundFile).toBeUndefined();
        expect(fn.boundLine).toBeUndefined();
      }
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(false);
      expect(stored.verifiedBy).toBeUndefined();
      expect(stored.adapterId).toBeUndefined();
    });

    it('falls back to file and line matching and adopts the adapter id', async () => {
      const { session } = await createSessionWithUnverifiedBp(undefined);

      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 77, verified: true, line: 10, source: { path: 'test.py' } }
      });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.adapterId).toBe(77);
    });

    it('applies downgrades from unmarked events for non-mirroring adapters (issue #495 guard is js-scoped)', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);

      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 55, verified: true, line: 10 }
      });
      expect(sessionManager.listBreakpoints(session.id)[0].verified).toBe(true);

      // A real unbind from a single-session adapter must still land.
      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 55, verified: false, line: 10 }
      });
      expect(sessionManager.listBreakpoints(session.id)[0].verified).toBe(false);
    });

    it('matches Windows paths case-insensitively (js-debug lowercases drive letters)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'C:\\proj\\app.js');
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'setBreakpoints') {
          return {
            success: true,
            body: {
              breakpoints: args?.breakpoints?.map((bp: { line: number }) => ({
                verified: false,
                line: bp.line
              })) || []
            }
          };
        }
        return { success: true };
      });
      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'C:\\proj\\app.js', line: 9 });
      expect(bp.verified).toBe(false);

      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 1, verified: true, line: 9, source: { path: 'c:\\proj\\app.js' } }
      });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.adapterId).toBe(1);
    });

    it('ignores breakpoint events that match no stored breakpoint', async () => {
      const { session } = await createSessionWithUnverifiedBp(55);

      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 999, verified: true, line: 40, source: { path: 'other.py' } }
      });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(false);
      expect(stored.line).toBe(10);
    });
  });

  describe('child-authoritative verified state (js-debug parent/child sessions)', () => {
    // For mirroring policies (javascript), setBreakpoints responses come from
    // the parent session (pessimistic verified:false, parent-space ids) while
    // real verification arrives as breakpoint events carrying child-space ids.
    async function createJsSessionWithChildVerifiedBp() {
      const session = await sessionManager.createSession({
        language: DebugLanguage.JAVASCRIPT,
        executablePath: 'node'
      });

      // The js handshake waits (10s) for a DAP 'initialized' event; satisfy it
      // synchronously, with the (event, body) pair ProxyManager really emits.
      // setBreakpoints gets parent-style responses: never
      // verified, parent id space (7, 8, ...)
      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'initialize') {
          dependencies.mockProxyManager.simulateEvent('dap-event', 'initialized', {});
        }
        if (command === 'setBreakpoints') {
          return {
            success: true,
            body: {
              breakpoints: args?.breakpoints?.map((bp: { line: number }, i: number) => ({
                id: 7 + i,
                verified: false,
                line: bp.line
              })) || []
            }
          };
        }
        return { success: true };
      });

      await sessionManager.startDebugging(session.id, 'app.js');
      await vi.runAllTimersAsync();

      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 10 });
      expect(bp.verified).toBe(false);
      // Parent response ids must not be adopted for mirroring policies
      expect(bp.adapterId).toBeUndefined();

      // Child verifies via (synthesized or real) breakpoint event, child id
      // 100. The proxy marks child events with the child-origin key (issues
      // #500/#495) — only marked verified events may stamp adapterId.
      dependencies.mockProxyManager.simulateEvent('breakpoint', childBreakpointEvent('changed', { id: 100, verified: true, line: 10, source: { path: 'app.js' } }));
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.adapterId).toBe(100);

      return session;
    }

    it('does not let a parent setBreakpoints response downgrade child-verified state', async () => {
      const session = await createJsSessionWithChildVerifiedBp();

      // Adding a second breakpoint re-syncs the whole file; the parent
      // response reports verified:false for both positions
      await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 20 });

      const stored = sessionManager.listBreakpoints(session.id);
      const bp1 = stored.find(bp => bp.line === 10)!;
      const bp2 = stored.find(bp => bp.line === 20)!;
      expect(bp1.verified).toBe(true);
      expect(bp1.adapterId).toBe(100);
      expect(bp2.verified).toBe(false);
    });

    it('ignores a (file,line)-fallback breakpoint event downgrade from the parent', async () => {
      const session = await createJsSessionWithChildVerifiedBp();

      // Parent event: unmatched id, falls back to (file,line), downgrade
      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: { id: 7, verified: false, line: 10, source: { path: 'app.js' } }
      });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.adapterId).toBe(100);
    });

    it('still applies a child-origin id-matched downgrade (real child unbinding)', async () => {
      const session = await createJsSessionWithChildVerifiedBp();

      dependencies.mockProxyManager.simulateEvent('breakpoint', childBreakpointEvent('changed', { id: 100, verified: false, line: 10 }));

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(false);
    });

    it('ignores an id-matched downgrade from an unmarked (parent) event — issue #495 id collision', async () => {
      // Parent and child breakpoint ids share one integer space: a late
      // parent stub carrying the SAME id as the stored child id used to
      // match by id, bypass the fallback-only guard, and permanently
      // downgrade a verified record (issue #495's signature).
      const session = await createJsSessionWithChildVerifiedBp();

      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: {
          id: 100,
          verified: false,
          line: 10,
          source: { path: 'app.js' },
          message: 'breakpoint.provisionalBreakpoint'
        }
      });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.adapterId).toBe(100);
      expect(stored.message).toBeUndefined();
    });

    it('never stamps adapterId from an unmarked (parent) event; a child-origin provisional stub stamps the child id', async () => {
      const session = await createJsSessionWithChildVerifiedBp();
      await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 20 });

      // Unmarked (parent) event, (file,line) fallback match on the new bp:
      // verified state applies upward, message normalizes, but the
      // parent-space id must not enter the store.
      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed',
        breakpoint: {
          id: 8,
          verified: false,
          line: 20,
          source: { path: 'app.js' },
          message: 'breakpoint.provisionalBreakpoint'
        }
      });
      let bp2 = sessionManager.listBreakpoints(session.id).find(bp => bp.line === 20)!;
      expect(bp2.verified).toBe(false);
      expect(bp2.adapterId).toBeUndefined();
      expect(bp2.message).toBe('Unbound breakpoint');

      // Child-origin but PROVISIONAL (the child answers its own pending
      // stub while adoption is in flight, issue #500): the id is the child's
      // real id for this record and is stamped (issue #673) — the #495
      // hazard was the parent's colliding space, excluded above.
      dependencies.mockProxyManager.simulateEvent(
        'breakpoint',
        childBreakpointEvent('changed', {
          id: 1,
          verified: false,
          line: 20,
          source: { path: 'app.js' },
          message: 'breakpoint.provisionalBreakpoint'
        })
      );
      bp2 = sessionManager.listBreakpoints(session.id).find(bp => bp.line === 20)!;
      expect(bp2.verified).toBe(false);
      expect(bp2.adapterId).toBe(1);

      // Child-origin VERIFIED event: full stamp, provisional note cleared.
      dependencies.mockProxyManager.simulateEvent('breakpoint', childBreakpointEvent('changed', { id: 101, verified: true, line: 20, source: { path: 'app.js' } }));
      bp2 = sessionManager.listBreakpoints(session.id).find(bp => bp.line === 20)!;
      expect(bp2.verified).toBe(true);
      expect(bp2.adapterId).toBe(101);
      expect(bp2.message).toBeUndefined();
    });

    describe('provisional child ids and hit-implies-bound (issue #673)', () => {
      const TS_REQUEST = { file: 'src/cli/http-command.ts', line: 349 };
      const GENERATED = { path: 'dist/cli/http-command.js', line: 277 };

      const find = (sessionId: string, storeId: string) =>
        sessionManager.listBreakpoints(sessionId).find(bp => bp.id === storeId)!;

      const childEvent = (breakpoint: DebugProtocol.Breakpoint) =>
        dependencies.mockProxyManager.simulateEvent(
          'breakpoint',
          childBreakpointEvent('changed', breakpoint)
        );

      const provisionalStub = (id: number, at: { file: string; line: number }) => ({
        id,
        verified: false,
        line: at.line,
        source: { path: at.file },
        message: 'breakpoint.provisionalBreakpoint'
      });

      async function jsSessionWithProvisionalStub(id: number, at: { file: string; line: number }) {
        const session = await createJsSessionWithChildVerifiedBp();
        const { breakpoint } = await sessionManager.setBreakpoint(session.id, at);
        // The child's replay of the stored breakpoints answers with its own
        // provisional stub — child-origin, verified:false, child-space id —
        // and the requested path+line (child-session-manager synthesizes it).
        // The id is the child's real id for this record and is stamped.
        childEvent(provisionalStub(id, at));
        const stored = find(session.id, breakpoint.id);
        expect(stored.verified).toBe(false);
        expect(stored.adapterId).toBe(id);
        expect(stored.message).toBe('Unbound breakpoint');
        return { session, storeId: breakpoint.id };
      }

      const hit = (...ids: number[]) =>
        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
          reason: 'breakpoint',
          threadId: 1,
          hitBreakpointIds: ids
        });

      it('binds a source-mapped request when the child verifies it under the generated path', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(2, TS_REQUEST);

        childEvent({ id: 2, verified: true, line: GENERATED.line, source: { path: GENERATED.path } });

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.verifiedBy).toBe('adapter');
        expect(bp.adapterId).toBe(2);
        expect(bp.message).toBeUndefined();
        // The request is untouched; the generated location is reported beside it.
        expect(bp.file).toBe(TS_REQUEST.file);
        expect(bp.line).toBe(349);
        expect(bp.boundFile).toBe(GENERATED.path);
        expect(bp.boundLine).toBe(277);
      });

      it('a later child echo under the generated location leaves the request line alone', async () => {
        // The very next replace-all re-sends the file; js-debug echoes the
        // bound entry with the same id under the generated location.
        const { session, storeId } = await jsSessionWithProvisionalStub(2, TS_REQUEST);
        childEvent({ id: 2, verified: true, line: GENERATED.line, source: { path: GENERATED.path } });

        childEvent({ id: 2, verified: true, line: GENERATED.line, source: { path: GENERATED.path } });

        const bp = find(session.id, storeId);
        expect(bp.line).toBe(349);
        expect(bp.boundFile).toBe(GENERATED.path);
        expect(bp.boundLine).toBe(277);
      });

      it('a child downgrade clears the bound location', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(2, TS_REQUEST);
        childEvent({ id: 2, verified: true, line: GENERATED.line, source: { path: GENERATED.path } });

        // js-debug's unbind event carries neither source nor line.
        childEvent({ id: 2, verified: false, message: 'breakpoint.provisionalBreakpoint' });

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(false);
        expect(bp.verifiedBy).toBeUndefined();
        expect(bp.message).toBe('Unbound breakpoint');
        expect(bp.line).toBe(349);
        expect(bp.boundFile).toBeUndefined();
        expect(bp.boundLine).toBeUndefined();
      });

      it('moves the line in place when the child verifies the same file at another line (no boundFile)', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(3, { file: 'app.js', line: 20 });

        childEvent({ id: 3, verified: true, line: 21, source: { path: 'app.js' } });

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.adapterId).toBe(3);
        expect(bp.line).toBe(21);
        expect(bp.boundFile).toBeUndefined();
        expect(bp.boundLine).toBeUndefined();
      });

      it('treats a Windows path spelled with forward slashes as the same file as the adapter backslashes', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(4, { file: 'C:/proj/app.js', line: 20 });

        childEvent({ id: 4, verified: true, line: 21, source: { path: 'c:\\proj\\app.js' } });

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.line).toBe(21);
        expect(bp.boundFile).toBeUndefined();
      });

      it('a repeated provisional stub for the same id changes nothing', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(2, TS_REQUEST);

        childEvent(provisionalStub(2, TS_REQUEST));

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(false);
        expect(bp.line).toBe(349);
        expect(bp.adapterId).toBe(2);
        expect(bp.boundFile).toBeUndefined();
      });

      it('marks a breakpoint verified when a stop names its provisional id (hit implies bound)', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(5, { file: 'app.js', line: 20 });

        hit(5);

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.verifiedBy).toBe('hit');
        expect(bp.adapterId).toBe(5);
        expect(bp.message).toBeUndefined();
        expect(bp.line).toBe(20);
      });

      it('an unverified child echo does not downgrade a breakpoint a stop already proved bound', async () => {
        // js-debug answers "unbound" on every replace-all for a node_modules
        // location it cannot map to a source; the CDP breakpoint keeps firing.
        const { session, storeId } = await jsSessionWithProvisionalStub(5, { file: 'app.js', line: 20 });
        hit(5);

        childEvent(provisionalStub(5, { file: 'app.js', line: 20 }));
        let bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.verifiedBy).toBe('hit');
        expect(bp.message).toBeUndefined();

        // The same answer through a child-sourced setBreakpoints response.
        dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
          if (command === 'setBreakpoints') {
            return {
              success: true,
              __mcpChildSourced: true,
              body: {
                // Positional echo: the fixture's app.js:10 keeps its id 100,
                // the hit-proven line 20 is echoed unbound under its id 5.
                breakpoints: args?.breakpoints?.map((b: { line: number }) => ({
                  id: b.line === 10 ? 100 : b.line === 20 ? 5 : 6,
                  verified: b.line === 10,
                  line: b.line,
                  ...(b.line === 10 ? {} : { message: 'breakpoint.provisionalBreakpoint' })
                })) || []
              }
            };
          }
          return { success: true, body: {} };
        });
        await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 30 });
        bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.verifiedBy).toBe('hit');

        // A real verification from the adapter takes over the provenance.
        childEvent({ id: 5, verified: true, line: 20, source: { path: 'app.js' } });
        expect(find(session.id, storeId).verifiedBy).toBe('adapter');
      });

      it('keeps a non-provisional note through the hit but drops a provisional one', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(5, { file: 'app.js', line: 20 });
        const stale = "Anchor 'const self = this' not found at restart; breakpoint kept at last known line 20";
        const record = (sessionManager as unknown as {
          sessionStore: { get(id: string): { breakpoints: Map<string, { message?: string; messageOrigin?: 'curated' | 'refusal' }> } };
        }).sessionStore.get(session.id).breakpoints.get(storeId)!;
        record.message = stale;
        record.messageOrigin = 'curated';

        hit(5);

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.message).toBe(stale);
      });

      it('ignores hit ids it cannot correlate and never downgrades on a later stop', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(5, { file: 'app.js', line: 20 });

        hit(999);
        expect(find(session.id, storeId).verified).toBe(false);

        hit(5);
        expect(find(session.id, storeId).verified).toBe(true);

        // A stop that names nothing (a pause) leaves the upgraded record alone.
        dependencies.mockProxyManager.simulateStopped(1, 'pause', { reason: 'pause', threadId: 1 });
        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.adapterId).toBe(5);
      });

      it("drops a stamped refusal when a mirroring policy's pre-launch echo verifies the record (issue #754)", async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(5, { file: 'app.js', line: 20 });
        const record = find(session.id, storeId);
        record.message = 'Server is not available';
        record.messageOrigin = 'refusal';

        dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
          { id: storeId, file: 'app.js', line: 20, verified: true, adapterId: 5 }
        ]);

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(true);
        expect(bp.message).toBeUndefined();
        expect(bp.messageOrigin).toBeUndefined();
      });

      it('ignores non-numeric hit ids and still applies the numeric ones', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(5, { file: 'app.js', line: 20 });

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
          reason: 'breakpoint',
          threadId: 1,
          hitBreakpointIds: ['5' as unknown as number, 5]
        });

        expect(find(session.id, storeId).verified).toBe(true);
      });

      it('ignores an unmarked (parent) event carrying a colliding id — the id spaces collide (issue #495)', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(2, { file: 'app.js', line: 20 });

        dependencies.mockProxyManager.simulateEvent('breakpoint', {
          reason: 'changed',
          breakpoint: { id: 2, verified: true, line: 99, source: { path: 'other.js' } }
        });

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(false);
        expect(bp.line).toBe(20);
        expect(bp.adapterId).toBe(2);
        expect(bp.boundFile).toBeUndefined();
      });

      it('twins at one location take the replay stubs positionally', async () => {
        const session = await createJsSessionWithChildVerifiedBp();
        const { breakpoint: plain } = await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 20 });
        const { breakpoint: conditional } = await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 20, condition: 'i > 3' });

        childEvent(provisionalStub(2, { file: 'app.js', line: 20 }));
        childEvent(provisionalStub(3, { file: 'app.js', line: 20 }));

        expect(find(session.id, plain.id).adapterId).toBe(2);
        expect(find(session.id, conditional.id).adapterId).toBe(3);

        hit(3);
        expect(find(session.id, plain.id).verified).toBe(false);
        expect(find(session.id, conditional.id).verified).toBe(true);
      });

      it('stamps a child-sourced provisional id so a later hit resolves it', async () => {
        const session = await createJsSessionWithChildVerifiedBp();
        // A live sync needs a RUNNING/PAUSED session; the fixture leaves it initializing.
        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
          if (command === 'setBreakpoints') {
            return {
              success: true,
              body: {
                breakpoints: args?.breakpoints?.map((bp: { line: number }, i: number) => ({
                  id: 40 + i,
                  verified: false,
                  line: bp.line,
                  message: 'breakpoint.provisionalBreakpoint'
                })) || []
              },
              __mcpChildSourced: true
            };
          }
          return { success: true };
        });
        const { breakpoint } = await sessionManager.setBreakpoint(session.id, { file: 'lib.js', line: 7 });
        expect(breakpoint.verified).toBe(false);
        expect(breakpoint.adapterId).toBe(40);

        hit(40);

        const bp = find(session.id, breakpoint.id);
        expect(bp.verified).toBe(true);
        expect(bp.verifiedBy).toBe('hit');
        expect(bp.message).toBeUndefined();
      });

      it('reports a child-sourced answer under the generated file as boundFile, keeping the request line', async () => {
        const session = await createJsSessionWithChildVerifiedBp();
        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
          if (command === 'setBreakpoints') {
            return {
              success: true,
              __mcpChildSourced: true,
              body: {
                breakpoints: args?.breakpoints?.map(() => ({
                  id: 9, verified: true, line: GENERATED.line, source: { path: GENERATED.path }
                })) || []
              }
            };
          }
          return { success: true };
        });

        const { breakpoint } = await sessionManager.setBreakpoint(session.id, TS_REQUEST);

        expect(breakpoint.verified).toBe(true);
        expect(breakpoint.adapterId).toBe(9);
        expect(breakpoint.line).toBe(349);
        expect(breakpoint.boundFile).toBe(GENERATED.path);
        expect(breakpoint.boundLine).toBe(277);
      });

      it('forgets the child ids on relaunch — a stale id cannot bind the new adapter instance', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(2, TS_REQUEST);

        // The fixture leaves the session initializing (the js handshake never
        // completes under the mock); a stop makes it PAUSED so restart is allowed.
        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        const restart = await sessionManager.restartDebugging(session.id);
        expect(restart.success, JSON.stringify(restart)).toBe(true);
        await vi.runAllTimersAsync();

        expect(find(session.id, storeId).adapterId).toBeUndefined();
        childEvent({ id: 2, verified: true, line: GENERATED.line, source: { path: GENERATED.path } });

        const bp = find(session.id, storeId);
        expect(bp.verified).toBe(false);
        expect(bp.boundFile).toBeUndefined();
      });

      it('a stale hit id for a removed breakpoint upgrades nothing else', async () => {
        const { session, storeId } = await jsSessionWithProvisionalStub(5, { file: 'app.js', line: 20 });
        const { breakpoint: bystander } = await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 30 });
        childEvent(provisionalStub(8, { file: 'app.js', line: 30 }));
        await sessionManager.removeBreakpoint(session.id, storeId);
        vi.mocked(dependencies.logger.info).mockClear();

        hit(5);

        expect(sessionManager.listBreakpoints(session.id).find(bp => bp.id === storeId)).toBeUndefined();
        const others = sessionManager.listBreakpoints(session.id);
        expect(others.find(bp => bp.id === bystander.id)).toMatchObject({ verified: false, adapterId: 8 });
        expect(others.find(bp => bp.line === 10)).toMatchObject({ verified: true, adapterId: 100 });
        expect(dependencies.logger.info).not.toHaveBeenCalledWith(
          'debug:breakpoint',
          expect.objectContaining({ via: 'hit' })
        );
      });

      it('marks a function breakpoint verified when a stop names its adapter id', async () => {
        const session = await sessionManager.createSession({
          language: DebugLanguage.MOCK,
          executablePath: 'python'
        });
        dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
          if (command === 'setFunctionBreakpoints') {
            return {
              success: true,
              body: { breakpoints: [{ id: 77, verified: false, message: 'Unbound breakpoint' }] }
            };
          }
          return { success: true, body: {} };
        });
        await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'compute' });
        await sessionManager.startDebugging(session.id, 'test.py');
        await vi.runAllTimersAsync();
        const before = sessionManager.listFunctionBreakpoints(session.id)[0];
        expect(before.verified).toBe(false);
        expect(before.adapterId).toBe(77);

        dependencies.mockProxyManager.simulateStopped(1, 'function breakpoint', {
          reason: 'function breakpoint',
          threadId: 1,
          hitBreakpointIds: [77]
        });

        const after = sessionManager.listFunctionBreakpoints(session.id)[0];
        expect(after.verified).toBe(true);
        expect(after.verifiedBy).toBe('hit');
        expect(after.message).toBeUndefined();
      });

      it('applies hit-implies-bound to a non-mirroring adapter by adapterId', async () => {
        const session = await sessionManager.createSession({
          language: DebugLanguage.MOCK,
          executablePath: 'python'
        });
        dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
          if (command === 'setBreakpoints') {
            return {
              success: true,
              body: {
                breakpoints: args?.breakpoints?.map((bp: { line: number }) => ({
                  id: 11,
                  verified: false,
                  line: bp.line,
                  message: 'Unbound breakpoint'
                })) || []
              }
            };
          }
          return { success: true, body: {} };
        });
        await sessionManager.startDebugging(session.id, 'test.py');
        await vi.runAllTimersAsync();
        const { breakpoint } = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 10 });
        expect(breakpoint.verified).toBe(false);
        expect(breakpoint.adapterId).toBe(11);

        hit(11);

        const bp = find(session.id, breakpoint.id);
        expect(bp.verified).toBe(true);
        expect(bp.message).toBeUndefined();
      });
    });

    it('normalizes raw l10n keys in stored messages and full-stamps from a child-sourced response (issues #471/#500)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.JAVASCRIPT,
        executablePath: 'node'
      });
      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'initialize') {
          dependencies.mockProxyManager.simulateEvent('dap-event', 'initialized', {});
        }
        if (command === 'setBreakpoints') {
          return {
            success: true,
            body: {
              breakpoints: args?.breakpoints?.map((bp: { line: number }, i: number) => ({
                id: 7 + i,
                verified: false,
                line: bp.line,
                message: 'breakpoint.provisionalBreakpoint'
              })) || []
            }
          };
        }
        return { success: true };
      });
      await sessionManager.startDebugging(session.id, 'app.js');
      await vi.runAllTimersAsync();
      // Force a live (PAUSED) state so syncBreakpointsForFile's merge runs
      dependencies.mockProxyManager.simulateStopped(1, 'entry');

      const { breakpoint: bp } = await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 10 });
      expect(bp.verified).toBe(false);
      // The raw l10n key must never sit in the store (issue #471)
      expect(bp.message).toBe('Unbound breakpoint');
      expect(bp.adapterId).toBeUndefined();

      // The proxy hands back the CHILD session's answer, marked child-sourced
      // (issue #500): full stamp — verified, child ids (0 included), message.
      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'setBreakpoints') {
          return {
            success: true,
            __mcpChildSourced: true,
            body: {
              breakpoints: args?.breakpoints?.map((bp: { line: number }, i: number) => ({
                id: i,
                verified: true,
                line: bp.line
              })) || []
            }
          };
        }
        return { success: true };
      });
      await sessionManager.setBreakpoint(session.id, { file: 'app.js', line: 20 });

      const stored = sessionManager.listBreakpoints(session.id);
      const b1 = stored.find(b => b.line === 10)!;
      const b2 = stored.find(b => b.line === 20)!;
      expect(b1.verified).toBe(true);
      expect(b1.adapterId).toBe(0);
      expect(b1.message).toBeUndefined();
      expect(b2.verified).toBe(true);
      expect(b2.adapterId).toBe(1);

      // A child-sourced UNVERIFIED echo tells the truth about verified and
      // its id is the child's real id for the record (issue #673) — the
      // #495 hazard was the parent's colliding space, which is not marked
      // child-sourced.
      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'setBreakpoints') {
          return {
            success: true,
            __mcpChildSourced: true,
            body: {
              breakpoints: args?.breakpoints?.map((bp: { line: number }) => ({
                id: 9,
                verified: false,
                line: bp.line,
                message: 'breakpoint.provisionalBreakpoint'
              })) || []
            }
          };
        }
        return { success: true };
      });
      await sessionManager.setBreakpoint(session.id, { file: 'other.js', line: 30 });
      const b3 = sessionManager.listBreakpoints(session.id).find(b => b.line === 30)!;
      expect(b3.verified).toBe(false);
      expect(b3.adapterId).toBe(9);
      expect(b3.message).toBe('Unbound breakpoint');
    });

    it('never lets breakpoints-synced downgrade child-verified state (issue #439)', async () => {
      // The real js worker path never emits breakpoints_synced (queueing
      // policies skip handleInitializedEvent) — this documents the
      // defensive guard: parent results are non-authoritative for
      // mirroring policies.
      const session = await createJsSessionWithChildVerifiedBp();
      const [child] = sessionManager.listBreakpoints(session.id);

      dependencies.mockProxyManager.simulateEvent('breakpoints-synced', [
        { id: child.id, file: 'app.js', line: 10, verified: false, adapterId: 7 }
      ]);

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.verified).toBe(true);
      expect(stored.adapterId).toBe(100);
    });
  });

  describe('Step Operations', () => {
    it('should handle step over correctly', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      
      const stepPromise = sessionManager.stepOver(session.id);
      await vi.runAllTimersAsync();
      
      const result = await stepPromise;
      
      expect(result.success).toBe(true);
      expect(dependencies.mockProxyManager.dapRequestCalls).toContainEqual({
        command: 'next',
        args: { threadId: 1 },
        options: { stepOwner: expect.anything() }
      });
    });

    it('should handle step into correctly', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      
      const result = await sessionManager.stepInto(session.id);
      
      expect(result.success).toBe(true);
      expect(dependencies.mockProxyManager.dapRequestCalls).toContainEqual({
        command: 'stepIn',
        args: { threadId: 1 },
        options: { stepOwner: expect.anything() }
      });
    });

    it('should handle step out correctly', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      
      const result = await sessionManager.stepOut(session.id);
      
      expect(result.success).toBe(true);
      expect(dependencies.mockProxyManager.dapRequestCalls).toContainEqual({
        command: 'stepOut',
        args: { threadId: 1 },
        options: { stepOwner: expect.anything() }
      });
    });

    it('should reject step operations when not paused', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      // Try stepping without starting - now throws typed error
      await expect(sessionManager.stepOver(session.id)).rejects.toThrow(ProxyNotRunningError);
      
      // Start but simulate running state  
      await sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: false });
      await vi.runAllTimersAsync();
      
      let result: any;
      result = await sessionManager.stepOver(session.id);
      expect(result.success).toBe(false);
      // When running, it should say "Not paused"
      expect(result.error).toBe('Not paused');
    });

    it('should report a pending step when the grace window elapses', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      // Configure mock to not emit stopped event after step
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockResolvedValue({ success: true });

      const stepPromise = sessionManager.stepOver(session.id);

      // Fast forward past the grace window
      await vi.advanceTimersByTimeAsync(6000);

      const result = await stepPromise;
      expect(result.success).toBe(true);
      const data = result.data as { message?: string; pending?: boolean };
      expect(data.pending).toBe(true);
      expect(data.message).toBe(ErrorMessages.stepStillRunning(5));

      // The pending step completes asynchronously: when the stop finally
      // lands, the persistent core listener flips the session to PAUSED.
      expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.RUNNING);
      dependencies.mockProxyManager.simulateStopped(1, 'step');
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.PAUSED);
    });

    it('names a breakpoint that ended the step instead of the step itself (issue #678)', async () => {
      // Observed live: a js step from a blackboxed frame was resumed by js-debug
      // and the next request re-hit the breakpoint; the step reported "Stepped
      // over" at the very same line with nothing to say the stop was a
      // breakpoint hit. Also observed live: a step that lands on the next line
      // is reported as 'breakpoint' when that line carries one — so the wording
      // must not claim the step was cut short.
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'next') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
          });
        }
        return { success: true };
      });

      const stepPromise = sessionManager.stepOver(session.id);
      await vi.runAllTimersAsync();
      const result = await stepPromise;

      expect(result.success).toBe(true);
      const data = result.data as { message?: string; stopReason?: string; pending?: boolean };
      expect(data.pending).toBeUndefined();
      expect(data.stopReason).toBe('breakpoint');
      expect(data.message).toBe(ErrorMessages.stepStoppedOn('Stepped over', 'breakpoint'));
      expect(data.message).toMatch(/^Stepped over; /);
      expect(data.message).not.toMatch(/interrupted|before the step completed|where the program stopped/);
    });

    /**
     * The execution controller reads policy through the manager's own
     * selectPolicy (not the store's), so the hook is patched there. The hook
     * itself explains nothing; its presence is what makes the origin frame
     * get read before the step.
     */
    function withPendingStopHook(manager: SessionManager): void {
      const original = (manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }).selectPolicy.bind(manager);
      vi.spyOn(manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }, 'selectPolicy')
        .mockImplementation((language: string) => ({ ...original(language), describePendingStop: () => undefined }));
    }

    it('says the program is back at the origin line when a breakpoint stop lands where the step was issued (issue #678)', async () => {
      // The lost-step signature: same file, same line as the frame the step
      // left from. Only a policy with describePendingStop has the origin frame
      // read (it is what the hint needs), so the sentence is js-only.
      const session = await createPausedSession(sessionManager, dependencies);
      withPendingStopHook(sessionManager);
      const frame = { id: 1, name: 'handle', source: { path: '/app/node_modules/router/index.js' }, line: 160, column: 16 };
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'next') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
          });
        }
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: [frame], totalFrames: 1 } };
        }
        return { success: true };
      });

      const stepPromise = sessionManager.stepOver(session.id);
      await vi.runAllTimersAsync();
      const result = await stepPromise;

      const data = result.data as { message?: string; stopReason?: string; location?: { line: number } };
      expect(data.stopReason).toBe('breakpoint');
      expect(data.location?.line).toBe(160);
      expect(data.message).toBe(ErrorMessages.stepStoppedOn('Stepped over', 'breakpoint', { backAtOrigin: true }));
      expect(data.message).toMatch(/back at the line the step was issued from/);
    });

    // I3 (issue #1130): the JavaScript policy's "left the frame" sentence is
    // true only for a step the proxy's stepper ended by resuming the program,
    // which it records with an event of its own. A step still executing in
    // its own frame (a step_over of a long call) gets the generic wording.
    describe('the pending wording of a step the proxy stepper ended by leaving the stack (I3)', () => {
      const LEFT = 'Left its frame, by the stepper\'s own record.';

      function withLeftStackHook(manager: SessionManager): ReturnType<typeof vi.fn> {
        const hook = vi.fn((info: { stepLeftStack?: boolean }) => (info.stepLeftStack ? LEFT : undefined));
        const original = (manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }).selectPolicy.bind(manager);
        vi.spyOn(manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }, 'selectPolicy')
          .mockImplementation((language: string) => ({ ...original(language), describePendingStop: hook }));
        return hook;
      }

      async function pendingStepOver(sessionId: string, events: Array<[string, unknown]>) {
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'next') {
            process.nextTick(() => {
              for (const [event, body] of events) {
                dependencies.mockProxyManager.emit('dap-event', event, body);
              }
            });
          }
          if (command === 'stackTrace') {
            const frame = { id: 1, name: 'main', source: { path: '/app/main.js' }, line: 12, column: 3 };
            return { success: true, body: { stackFrames: [frame], totalFrames: 1 } };
          }
          return { success: true };
        });
        const stepPromise = sessionManager.stepOver(sessionId);
        await vi.advanceTimersByTimeAsync(6000);
        return (await stepPromise).data as { message?: string; pending?: boolean };
      }

      it('carries the sentence when the stepper recorded that the step left the stack', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        const hook = withLeftStackHook(sessionManager);
        const data = await pendingStepOver(session.id, [[PROXY_STEP_LEFT_STACK_EVENT, { threadId: 1 }]]);
        expect(data.pending).toBe(true);
        expect(data.message).toBe(`${ErrorMessages.stepNotLanded(5)} ${LEFT}`);
        expect(hook).toHaveBeenCalledWith(expect.objectContaining({ operation: 'step', stepLeftStack: true }));
      });

      /** The session is paused again (the pending step landed later), so the next step can go out. */
      async function pausedAgain(): Promise<void> {
        dependencies.mockProxyManager.simulateStopped(1, 'step');
        await vi.advanceTimersByTimeAsync(10);
      }

      it('carries the generic wording for a step with no such record, and the sentence for the next step, which has one', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withLeftStackHook(sessionManager);
        // Another custom event is not the record.
        const first = await pendingStepOver(session.id, [['flutter.appStarted', {}]]);
        expect(first.pending).toBe(true);
        expect(first.message).toBe(ErrorMessages.stepStillRunning(5));
        await pausedAgain();
        // The record itself is.
        const second = await pendingStepOver(session.id, [[PROXY_STEP_LEFT_STACK_EVENT, { threadId: 1 }]]);
        expect(second.message).toBe(`${ErrorMessages.stepNotLanded(5)} ${LEFT}`);
      });

      it('reads the record of this step only: the one a finished step left behind does not carry over', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withLeftStackHook(sessionManager);
        // This step's record is read.
        const first = await pendingStepOver(session.id, [[PROXY_STEP_LEFT_STACK_EVENT, { threadId: 1 }]]);
        expect(first.message).toBe(`${ErrorMessages.stepNotLanded(5)} ${LEFT}`);
        await pausedAgain();
        // A record that arrives while no step is waiting (the last step had already answered) is nobody's.
        dependencies.mockProxyManager.emit('dap-event', PROXY_STEP_LEFT_STACK_EVENT, { threadId: 1 });
        const second = await pendingStepOver(session.id, []);
        expect(second.message).toBe(ErrorMessages.stepStillRunning(5));
      });

      it('stops listening for the records once the step has answered, pending or landed', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withLeftStackHook(sessionManager);
        const before = dependencies.mockProxyManager.listenerCount('dap-event');
        await pendingStepOver(session.id, []);
        expect(dependencies.mockProxyManager.listenerCount('dap-event')).toBe(before);
        await pausedAgain();
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'next') {
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
          }
          return { success: true };
        });
        const landed = sessionManager.stepOver(session.id);
        await vi.advanceTimersByTimeAsync(100);
        expect((await landed).data).toMatchObject({ message: 'Stepped over' });
        expect(dependencies.mockProxyManager.listenerCount('dap-event')).toBe(before);
      });
    });

    // Round 3, decision 2 (issue #1130): a step_into the proxy's stepper is
    // walking through skipped code when the grace window ends says so. The
    // stepper records when the walk starts and when it ends without a landing;
    // the controller keeps the latest record of the step and hands the policy
    // what it says at the 5 s mark.
    describe('the pending wording of a step_into the proxy stepper is walking through skipped code', () => {
      const WALKING = 'Walking, by the stepper\'s own record.';
      const LEFT = 'Left its frame, by the stepper\'s own record.';

      function withRecordHook(manager: SessionManager): ReturnType<typeof vi.fn> {
        const hook = vi.fn((info: { stepLeftStack?: boolean; stepWalking?: { stepLimit?: number } }) =>
          (info.stepWalking ? `${WALKING} limit=${info.stepWalking.stepLimit}` : info.stepLeftStack ? LEFT : undefined));
        const original = (manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }).selectPolicy.bind(manager);
        vi.spyOn(manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }, 'selectPolicy')
          .mockImplementation((language: string) => ({ ...original(language), describePendingStop: hook }));
        return hook;
      }

      async function pendingStepIn(sessionId: string, events: Array<[string, unknown]>) {
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stepIn') {
            process.nextTick(() => {
              for (const [event, body] of events) {
                dependencies.mockProxyManager.emit('dap-event', event, body);
              }
            });
          }
          if (command === 'stackTrace') {
            const frame = { id: 1, name: 'main', source: { path: '/app/main.js' }, line: 12, column: 3 };
            return { success: true, body: { stackFrames: [frame], totalFrames: 1 } };
          }
          return { success: true };
        });
        const stepPromise = sessionManager.stepInto(sessionId);
        await vi.advanceTimersByTimeAsync(6000);
        return (await stepPromise).data as { message?: string; pending?: boolean };
      }

      it('says the step is walking when the latest record is the walk\'s start, with the limit the stepper sent', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        const hook = withRecordHook(sessionManager);
        const data = await pendingStepIn(session.id, [[PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }]]);
        expect(data.pending).toBe(true);
        expect(data.message).toBe(`${ErrorMessages.stepNotLanded(5)} ${WALKING} limit=512`);
        expect(hook).toHaveBeenCalledWith(expect.objectContaining({ operation: 'step', stepWalking: { stepLimit: 512 } }));
        expect(hook).not.toHaveBeenCalledWith(expect.objectContaining({ stepLeftStack: true }));
      });

      it('says nothing of a walk that ended at its limit and is stepping out: the latest record wins', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        const hook = withRecordHook(sessionManager);
        const data = await pendingStepIn(session.id, [
          [PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }],
          [PROXY_STEP_WALK_ENDED_EVENT, { threadId: 1 }]
        ]);
        expect(data.message).toBe(ErrorMessages.stepStillRunning(5));
        expect(hook).toHaveBeenCalledWith(expect.not.objectContaining({ stepWalking: expect.anything() }));
      });

      it('says the step left its frame when that is the latest record, after a walk', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withRecordHook(sessionManager);
        const data = await pendingStepIn(session.id, [
          [PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }],
          [PROXY_STEP_LEFT_STACK_EVENT, { threadId: 1 }]
        ]);
        expect(data.message).toBe(`${ErrorMessages.stepNotLanded(5)} ${LEFT}`);
      });

      it('reads only the stepper\'s records: another event after the walk\'s start leaves it walking', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withRecordHook(sessionManager);
        const data = await pendingStepIn(session.id, [
          [PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }],
          ['flutter.appStarted', {}]
        ]);
        expect(data.message).toBe(`${ErrorMessages.stepNotLanded(5)} ${WALKING} limit=512`);
      });

      it('says the step is walking again when the walk was withdrawn and then went on', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withRecordHook(sessionManager);
        const data = await pendingStepIn(session.id, [
          [PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }],
          [PROXY_STEP_WALK_ENDED_EVENT, { threadId: 1 }],
          [PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }]
        ]);
        expect(data.message).toBe(`${ErrorMessages.stepNotLanded(5)} ${WALKING} limit=512`);
      });

      // Issue #1130's complaint was the lead itself: a walk through skipped
      // code "still executing ... (e.g. stepping over a long-running call)",
      // promised to "become 'paused' when it completes". A step the stepper
      // has a record of is known to be neither, so the lead says only that it
      // has not landed. Without a record nothing is known, and the generic
      // lead stays (its promise is issue #1178's).
      describe('the lead of the pending answer', () => {
        /** A policy that explains every pending step, whatever was recorded. */
        function withTalkativeHook(manager: SessionManager, text: string | undefined): void {
          const original = (manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }).selectPolicy.bind(manager);
          vi.spyOn(manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }, 'selectPolicy')
            .mockImplementation((language: string) => ({ ...original(language), describePendingStop: () => text }));
        }

        it('blames no long-running call and promises no pause for a step recorded as walking, or as having left the stack', async () => {
          const session = await createPausedSession(sessionManager, dependencies);
          withRecordHook(sessionManager);
          const walking = await pendingStepIn(session.id, [[PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }]]);
          expect(walking.message).not.toMatch(/long-running call/);
          expect(walking.message).not.toMatch(/will become 'paused'/);
          expect(walking.message).toMatch(/^Step dispatched; it has not landed after 5s\./);
          dependencies.mockProxyManager.simulateStopped(1, 'step');
          await vi.advanceTimersByTimeAsync(10);
          const left = await pendingStepIn(session.id, [[PROXY_STEP_LEFT_STACK_EVENT, { threadId: 1 }]]);
          expect(left.message).not.toMatch(/long-running call/);
          expect(left.message).not.toMatch(/will become 'paused'/);
          expect(left.message).toMatch(/^Step dispatched; it has not landed after 5s\./);
        });

        it('keeps the generic lead for an explanation no record backs', async () => {
          const session = await createPausedSession(sessionManager, dependencies);
          withTalkativeHook(sessionManager, 'Explained by the policy.');
          const none = await pendingStepIn(session.id, []);
          expect(none.message).toBe(`${ErrorMessages.stepStillRunning(5)} Explained by the policy.`);
          dependencies.mockProxyManager.simulateStopped(1, 'step');
          await vi.advanceTimersByTimeAsync(10);
          // A walk that ended is no longer known to be anything.
          const ended = await pendingStepIn(session.id, [
            [PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }],
            [PROXY_STEP_WALK_ENDED_EVENT, { threadId: 1, why: 'limit' }]
          ]);
          expect(ended.message).toBe(`${ErrorMessages.stepStillRunning(5)} Explained by the policy.`);
        });

        it('keeps the generic lead for a recorded step the policy says nothing of', async () => {
          const session = await createPausedSession(sessionManager, dependencies);
          withTalkativeHook(sessionManager, undefined);
          const data = await pendingStepIn(session.id, [[PROXY_STEP_WALK_STARTED_EVENT, { threadId: 1, stepLimit: 512 }]]);
          expect(data.message).toBe(ErrorMessages.stepStillRunning(5));
        });
      });
    });

    // Issue #879: the Dart SDK adapter's `next` stops once per token position
    // (measured: app.dart:29 took three step_overs, columns 16, 26, 32).
    describe('an adapter that steps by token position (issue #879)', () => {
      function withTokenStepping(manager: SessionManager): void {
        const original = (manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }).selectPolicy.bind(manager);
        vi.spyOn(manager as unknown as { selectPolicy: (language: string) => AdapterPolicy }, 'selectPolicy')
          .mockImplementation((language: string) => ({ ...original(language), stepsByTokenPosition: true }));
      }

      /**
       * A program whose position advances on each `next`: `landings[i]` is
       * where the i-th step stops ({line, depth}); `landings[0]` is the origin.
       * `reasons[i]` is the i-th step's stop reason (default 'step').
       */
      function scriptSteps(
        landings: Array<{ line: number; depth?: number }>,
        reasons: string[] = [],
        afterStop?: () => void
      ): { nexts: () => number } {
        let position = 0;
        let nexts = 0;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'next') {
            nexts += 1;
            position = Math.min(position + 1, landings.length - 1);
            const reason = reasons[nexts - 1] ?? 'step';
            process.nextTick(() => {
              dependencies.mockProxyManager.simulateStopped(1, reason, { reason, threadId: 1 });
              afterStop?.();
            });
          }
          if (command === 'stackTrace') {
            const { line, depth = 2 } = landings[position]!;
            const frames = [
              { id: 10, name: 'main', source: { path: '/app/bin/app.dart' }, line, column: 3 },
              { id: 11, name: 'caller', source: { path: '/app/bin/app.dart' }, line: 50, column: 3 }
            ].slice(0, depth);
            return { success: true, body: { stackFrames: frames, totalFrames: frames.length } };
          }
          return { success: true };
        });
        return { nexts: () => nexts };
      }

      async function stepOver(sessionId: string) {
        const stepPromise = sessionManager.stepOver(sessionId);
        await vi.runAllTimersAsync();
        return (await stepPromise).data as { message?: string; stopReason?: string; location?: { line: number } };
      }

      it('repeats the step while it stops on the line it left, and says how many it took', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        const steps = scriptSteps([{ line: 29 }, { line: 29 }, { line: 29 }, { line: 30 }]);

        const data = await stepOver(session.id);

        expect(steps.nexts()).toBe(3);
        expect(data.location?.line).toBe(30);
        expect(data.message).toBe(ErrorMessages.stepRepeatedOnSameLine('Stepped over', 3));
      });

      it('keeps stepping the thread the caller stepped, even when another thread becomes current', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        // Another isolate stops right after each step: the proxy's current thread moves to 2.
        scriptSteps([{ line: 29 }, { line: 29 }, { line: 30 }], [], () => dependencies.mockProxyManager.setCurrentThreadId(2));

        await stepOver(session.id);

        const send = vi.mocked(dependencies.mockProxyManager.sendDapRequest);
        const nextThreads = send.mock.calls.filter(([command]) => command === 'next').map(([, args]) => (args as { threadId: number }).threadId);
        expect(nextThreads).toEqual([1, 1]);
      });

      it('does not call a same-line breakpoint after a repeat "back at the line the step was issued from"', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        scriptSteps([{ line: 29 }, { line: 29 }, { line: 29 }], ['step', 'breakpoint']);

        const data = await stepOver(session.id);

        expect(data.stopReason).toBe('breakpoint');
        expect(data.message).toBe(ErrorMessages.stepStoppedOn('Stepped over', 'breakpoint'));
      });

      it('lets a breakpoint on the same line end the step at once', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        const steps = scriptSteps([{ line: 29 }, { line: 29 }, { line: 30 }], ['breakpoint']);

        const data = await stepOver(session.id);

        expect(steps.nexts()).toBe(1);
        expect(data.stopReason).toBe('breakpoint');
      });

      it('takes a same-line landing in a shallower frame as a real landing (a recursive call returning)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        const steps = scriptSteps([{ line: 29, depth: 2 }, { line: 29, depth: 1 }, { line: 30, depth: 1 }]);

        const data = await stepOver(session.id);

        expect(steps.nexts()).toBe(1);
        expect(data.location?.line).toBe(29);
        expect(data.message).toBe('Stepped over');
      });

      it('gives up after eight steps on the same line and says so', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        const steps = scriptSteps(Array.from({ length: 20 }, () => ({ line: 29 })));

        const data = await stepOver(session.id);

        expect(steps.nexts()).toBe(8);
        expect(data.location?.line).toBe(29);
        expect(data.message).toBe(ErrorMessages.stepRepeatedOnSameLine('Stepped over', 8, { stillOnLine: true }));
      });

      it('does not claim the line changed when the repeat depth read fails', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        const steps = scriptSteps([{ line: 29 }, { line: 29 }, { line: 29 }]);
        const detailed = sessionManager.getStackTraceDetailed.bind(sessionManager);
        let originReads = 0;
        vi.spyOn(sessionManager, 'getStackTraceDetailed').mockImplementation(async (...args) => {
          if (args[2] === true && ++originReads === 3) throw new Error('Stack unavailable');
          return detailed(...args);
        });

        const data = await stepOver(session.id);

        expect(steps.nexts()).toBe(2);
        expect(data.message).toBe(ErrorMessages.stepRepeatedOnSameLine('Stepped over', 2, { locationUnknown: true }));
        expect(data.location?.line).toBe(29);
      });

      it('leaves an adapter without the pin to stop once per step, as before', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        const steps = scriptSteps([{ line: 29 }, { line: 29 }, { line: 30 }]);

        const data = await stepOver(session.id);

        expect(steps.nexts()).toBe(1);
        expect(data.location?.line).toBe(29);
        expect(data.message).toBe('Stepped over');
      });

      it('reports the program ending instead of claiming the line changed when a repeated step exits (issue #1190)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        let nexts = 0;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'next') {
            nexts += 1;
            process.nextTick(() => {
              if (nexts === 1) {
                dependencies.mockProxyManager.simulateStopped(1, 'step', { reason: 'step', threadId: 1 });
              } else {
                dependencies.mockProxyManager.simulateExited(0);
              }
            });
          }
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 10, name: 'main', source: { path: '/app/bin/a3_exit.dart' }, line: 22, column: nexts === 0 ? 9 : 11 }
                ],
                totalFrames: 1
              }
            };
          }
          return { success: true };
        });

        const stepPromise = sessionManager.stepOver(session.id);
        await vi.runAllTimersAsync();
        const result = await stepPromise;

        expect(nexts).toBe(2);
        expect(result.state).toBe(SessionState.STOPPED);
        expect(result.data?.exitCode).toBe(0);
        expect(result.data?.message).toBe(
          'The step did not pause. The program ran to completion (exit code 0). (2 steps were sent because this adapter stops once per expression on a line.)'
        );
        expect(result.data?.message).not.toContain('until the line changed');
      });

      it('names a caller return on the same line after multiple token steps without claiming the line changed (issue #1190)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        withTokenStepping(sessionManager);
        const steps = scriptSteps([{ line: 29, depth: 2 }, { line: 29, depth: 2 }, { line: 29, depth: 1 }]);

        const data = await stepOver(session.id);

        expect(steps.nexts()).toBe(2);
        expect(data.location?.line).toBe(29);
        expect(data.message).toBe(
          ErrorMessages.stepRepeatedOnSameLine('Stepped over', 2, { callerOnSameLine: true })
        );
      });
    });

    describe('step lifecycle, refusal recovery, and provenance (issues #1177, #1179, #1180, #1182, #1184)', () => {
      const stepRefusal = () => new DapResponseError({
        seq: 1, type: 'response', request_seq: 1, command: 'stepOut', success: false,
        message: 'Step refused'
      });

      it.each(['exited', 'terminated', 'exit'] as const)(
        'preserves an observed pause when %s arrives during the landing read', async (event) => {
          const session = await createPausedSession(sessionManager, dependencies);
          let reads = 0;
          let release: ((response: unknown) => void) | undefined;
          dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation((command: string) => {
            if (command === 'next') {
              process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
            }
            if (command === 'stackTrace' && ++reads > 1) {
              return new Promise((resolve) => { release = resolve; });
            }
            return Promise.resolve({ success: true, body: { stackFrames: [] } });
          });
          const pending = sessionManager.stepOver(session.id);
          await vi.advanceTimersByTimeAsync(30);
          expect(release).toBeDefined();
          if (event === 'exited') dependencies.mockProxyManager.simulateExited(7);
          else if (event === 'exit') dependencies.mockProxyManager.emit('exit', 7, undefined, true);
          else dependencies.mockProxyManager.emit('terminated');
          const result = await pending;
          expect(result.state).toBe(SessionState.STOPPED);
          expect(result.data?.message).toBe('Stepped over; the session ended before the stack could be read');
          expect(result.data?.location).toBeUndefined();
          if (event === 'exited') expect(result.data).toMatchObject({ processEnded: true, exitCode: 7 });
          else expect(result.data?.exitCode).toBeUndefined();
          release!({ success: true, body: { stackFrames: [] } });
          await vi.runAllTimersAsync();
        }
      );

      it.each([false, true])('handles a refusal after the grace window (continued=%s)', async (continued) => {
        const session = await createPausedSession(sessionManager, dependencies);
        let rejectStep: ((error: Error) => void) | undefined;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation((command: string) =>
          command === 'stepOut'
            ? new Promise((_resolve, reject) => { rejectStep = reject; })
            : Promise.resolve({ success: true, body: { stackFrames: [] } })
        );
        const pending = sessionManager.stepOut(session.id);
        await vi.advanceTimersByTimeAsync(5_100);
        expect((await pending).data?.pending).toBe(true);
        expect(sessionManager.getSession(session.id)?.inFlightStep).toBeDefined();
        if (continued) dependencies.mockProxyManager.emit('continued');
        rejectStep!(stepRefusal());
        await vi.advanceTimersByTimeAsync(0);
        expect(sessionManager.getSession(session.id)?.state).toBe(continued ? SessionState.RUNNING : SessionState.PAUSED);
        expect(sessionManager.getSession(session.id)?.inFlightStep).toBeUndefined();
      });

      it.each(['continue', 'step'] as const)('does not let a late refusal roll back a newer %s', async (resume) => {
        const session = await createPausedSession(sessionManager, dependencies);
        let rejectStep: ((error: Error) => void) | undefined;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation((command: string) =>
          command === 'stepOut'
            ? new Promise((_resolve, reject) => { rejectStep = reject; })
            : Promise.resolve({ success: true, body: { stackFrames: [] } })
        );
        const first = sessionManager.stepOut(session.id);
        await vi.advanceTimersByTimeAsync(5_100);
        expect((await first).data?.pending).toBe(true);
        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        await vi.advanceTimersByTimeAsync(30);
        const resumed = resume === 'continue'
          ? sessionManager.continue(session.id)
          : sessionManager.stepOver(session.id);
        await vi.advanceTimersByTimeAsync(5_100);
        await resumed;
        const newerStep = sessionManager.getSession(session.id)?.inFlightStep;
        rejectStep!(stepRefusal());
        await vi.advanceTimersByTimeAsync(0);
        expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.RUNNING);
        expect(sessionManager.getSession(session.id)?.inFlightStep).toBe(newerStep);
      });

      it.each([false, true])('does not attribute another thread stop to the step (after grace=%s)', async (afterGrace) => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args: { threadId?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: { stackFrames: [{
                id: args.threadId ?? 1, name: args.threadId === 2 ? 'other' : 'origin',
                source: { path: '/proj/program.py' }, line: 10, column: 1
              }], totalFrames: 1 }
            };
          }
          return { success: true };
        });
        const first = sessionManager.stepInto(session.id);
        await vi.advanceTimersByTimeAsync(afterGrace ? 5_100 : 1);
        if (afterGrace) expect((await first).data?.pending).toBe(true);
        dependencies.mockProxyManager.simulateStopped(2, 'step');
        const answer = afterGrace ? sessionManager.waitForStop(session.id) : first;
        await vi.runAllTimersAsync();
        const result = await answer;
        expect(result.state).toBe(SessionState.PAUSED);
        expect(result.data?.note ?? '').not.toContain('No starting function appears');
        expect(result.data?.note ?? '').not.toContain('at the same visible call-stack depth as before step_into');
        expect(result.data?.note ?? '').not.toContain('did not stop inside a called function');
        expect(sessionManager.getSession(session.id)?.lastStepProvenance).toBeUndefined();
      });

      it.each(['hint', 'empty', 'throws'] as const)('contains step-in filter hooks (%s)', async (outcome) => {
        const session = await createPausedSession(sessionManager, dependencies);
        const hook = vi.fn(() => {
          if (outcome === 'throws') throw new Error('Policy unavailable');
          return outcome === 'hint' ? 'Step filtering is enabled.' : undefined;
        });
        const policyOwner = sessionManager as unknown as { selectPolicy: (language: string) => AdapterPolicy };
        const selectPolicy = policyOwner.selectPolicy.bind(sessionManager);
        vi.spyOn(policyOwner, 'selectPolicy').mockImplementation((language) => ({
          ...selectPolicy(language), describeStepInFilter: hook
        }));
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stepIn') process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
          return {
            success: true,
            body: { stackFrames: [{ id: 1, name: 'main', source: { path: '/proj/main.cs' }, line: 10, column: 1 }], totalFrames: 1 }
          };
        });
        const step = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        const result = await step;
        expect(result.success).toBe(true);
        expect(hook).toHaveBeenCalledWith(expect.objectContaining({
          attachMode: false,
          launch: expect.objectContaining({ dapLaunchArgs: expect.objectContaining({ stopOnEntry: true, justMyCode: true }) })
        }));
        expect(result.data?.note).toContain("The stop is in 'main' at the same visible call-stack depth as before step_into.");
        if (outcome === 'hint') expect(result.data?.note).toContain('Step filtering is enabled.');
        else expect(result.data?.note ?? '').not.toContain('Step filtering');
      });

      it('does not infer a returned call from Python (return) <fn> entries in snapshot.changedVariables (#1328)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        let stepCompleted = false;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [{ id: 1, name: 'main', source: { path: '/proj/app.py' }, line: stepCompleted ? 11 : 10, column: 1 }],
                totalFrames: 1
              }
            };
          }
          if (command === 'scopes') {
            return {
              success: true,
              body: { scopes: [{ name: 'Locals', variablesReference: 100, expensive: false }] }
            };
          }
          if (command === 'variables') {
            return {
              success: true,
              body: {
                variables: stepCompleted
                  ? [
                      { name: 'a', value: "'x'", type: 'str', variablesReference: 0 },
                      { name: '(return) join', value: "'x/y'", type: 'str', variablesReference: 0 },
                      { name: 'out', value: "'x/y'", type: 'str', variablesReference: 0 }
                    ]
                  : [{ name: 'a', value: "'x'", type: 'str', variablesReference: 0 }]
              }
            };
          }
          if (command === 'stepIn') {
            stepCompleted = true;
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
          }
          return { success: true };
        });

        // Move off the initial `entry` stop onto a breakpoint stop so waitForStop seeds snapshotDiffBase before step_into.
        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        const initialWait = sessionManager.waitForStop(session.id);
        await vi.runAllTimersAsync();
        await initialWait;

        const step = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        const result = await step;

        expect(result.success).toBe(true);
        expect(result.data?.snapshot?.changedVariables?.['(return) join']).toEqual({ after: "'x/y'", new: true });
        expect(result.data?.note).toBe("The stop is in 'main' at the same visible call-stack depth as before step_into.");
        expect(result.data?.note).not.toContain('returned)');
        expect(result.data?.note).not.toContain('did not stop inside a called function');
        expect(result.data?.note).not.toContain('No function was entered');
      });

      it('delivers each distinct step-in filter hint once per run across plain steps, callee entries, dry runs, and restarts (#1328)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        let activeHint = 'Hint A: default filter.';
        const hook = vi.fn(() => activeHint);
        const policyOwner = sessionManager as unknown as { selectPolicy: (language: string) => AdapterPolicy };
        const selectPolicy = policyOwner.selectPolicy.bind(sessionManager);
        vi.spyOn(policyOwner, 'selectPolicy').mockImplementation((language) => ({
          ...selectPolicy(language),
          describeStepInFilter: hook
        }));

        let currentFrames = [
          { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
        ];
        let nextLandingFrames = currentFrames;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stackTrace') {
            return { success: true, body: { stackFrames: currentFrames, totalFrames: currentFrames.length } };
          }
          if (command === 'stepIn') {
            currentFrames = nextLandingFrames;
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
          }
          return { success: true };
        });

        // 1. Entering a callee calls the policy hook at step start but returns no hint, so it must NOT consume Hint A.
        nextLandingFrames = [
          { id: 2, name: 'callee', source: { path: '/proj/app.py' }, line: 2, column: 1 },
          { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
        ];
        const intoCallee = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await intoCallee).data?.note).toBeUndefined();
        expect(hook).toHaveBeenCalledTimes(1);
        expect(sessionManager.getSession(session.id)?.run.deliveredStepFilterHints).toBeUndefined();

        // 2. First step_into that stays in the same function at the same visible depth delivers Hint A.
        nextLandingFrames = [
          { id: 2, name: 'callee', source: { path: '/proj/app.py' }, line: 3, column: 1 },
          { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
        ];
        const firstSameDepth = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await firstSameDepth).data?.note).toBe(
          "The stop is in 'callee' at the same visible call-stack depth as before step_into. Hint A: default filter."
        );

        // 3. Second step_into in the same run with the same hint carries only the positional sentence.
        nextLandingFrames = [
          { id: 2, name: 'callee', source: { path: '/proj/app.py' }, line: 4, column: 1 },
          { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
        ];
        const secondSameDepth = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await secondSameDepth).data?.note).toBe(
          "The stop is in 'callee' at the same visible call-stack depth as before step_into."
        );

        // 4. Dry run leaves the run's delivered set intact.
        const dryRun = await sessionManager.startDebugging(session.id, 'test.py', [], undefined, true);
        expect(dryRun.success).toBe(true);
        nextLandingFrames = [
          { id: 2, name: 'callee', source: { path: '/proj/app.py' }, line: 5, column: 1 },
          { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
        ];
        const afterDryRun = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await afterDryRun).data?.note).toBe(
          "The stop is in 'callee' at the same visible call-stack depth as before step_into."
        );

        // 5. A different hint text in the same run is still delivered once, then withheld.
        activeHint = 'Hint B: alternate configuration.';
        nextLandingFrames = [
          { id: 2, name: 'callee', source: { path: '/proj/app.py' }, line: 6, column: 1 },
          { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
        ];
        const firstHintB = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await firstHintB).data?.note).toBe(
          "The stop is in 'callee' at the same visible call-stack depth as before step_into. Hint B: alternate configuration."
        );

        nextLandingFrames = [
          { id: 2, name: 'callee', source: { path: '/proj/app.py' }, line: 7, column: 1 },
          { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
        ];
        const secondHintB = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await secondHintB).data?.note).toBe(
          "The stop is in 'callee' at the same visible call-stack depth as before step_into."
        );

        // 6. Restarting the session starts a fresh run with an empty delivered set, so Hint B is delivered again.
        vi.spyOn(dependencies.mockProxyManager, 'stop').mockResolvedValue();
        const restarting = sessionManager.restartDebugging(session.id);
        await vi.runAllTimersAsync();
        await restarting;
        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        currentFrames = [{ id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }];
        nextLandingFrames = [{ id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 11, column: 1 }];
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stackTrace') {
            return { success: true, body: { stackFrames: currentFrames, totalFrames: currentFrames.length } };
          }
          if (command === 'stepIn') {
            currentFrames = nextLandingFrames;
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
          }
          return { success: true };
        });

        const afterRestart = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await afterRestart).data?.note).toBe(
          "The stop is in 'main' at the same visible call-stack depth as before step_into. Hint B: alternate configuration."
        );
      });

      it('shares delivered step-in filter hints across sessions of one tree and keeps them across refused and accepted hot restarts (#1328)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        const policyOwner = sessionManager as unknown as { selectPolicy: (language: string) => AdapterPolicy };
        const selectPolicy = policyOwner.selectPolicy.bind(sessionManager);
        vi.spyOn(policyOwner, 'selectPolicy').mockImplementation((language) => ({
          ...selectPolicy(language),
          restartViaDapRequest: true,
          describeStepInFilter: () => 'Shared tree hint.'
        }));

        // Adopt a child session sharing `session.run`.
        dependencies.mockProxyManager.simulateEvent('child-reported', {
          reportId: 'r-step-hint',
          targetId: '5150',
          name: 'Subprocess 5150',
          configuration: { type: 'python', subProcessId: 5150 }
        });
        await vi.advanceTimersByTimeAsync(10);
        const childInfo = sessionManager.getAllSessions().find((s) => s.parentSessionId === session.id)!;
        const childView = dependencies.mockProxyManager.childViews.get(childInfo.id)!;
        childView.simulateStopped(1, 'breakpoint');

        let rootLine = 10;
        let refuseHotRestart = false;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: { stackFrames: [{ id: 1, name: 'parent_main', source: { path: '/proj/parent.py' }, line: rootLine, column: 1 }], totalFrames: 1 }
            };
          }
          if (command === 'stepIn') {
            rootLine += 1;
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
          }
          if (command === 'restart') {
            if (refuseHotRestart) {
              throw new Error('hot restart refused');
            }
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'breakpoint'));
          }
          return { success: true };
        });

        let childLine = 20;
        childView.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: { stackFrames: [{ id: 1, name: 'child_worker', source: { path: '/proj/worker.py' }, line: childLine, column: 1 }], totalFrames: 1 }
            };
          }
          if (command === 'stepIn') {
            childLine += 1;
            process.nextTick(() => childView.simulateStopped(1, 'step'));
          }
          return { success: true };
        });

        // Root delivers the hint first.
        const rootStep = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await rootStep).data?.note).toBe(
          "The stop is in 'parent_main' at the same visible call-stack depth as before step_into. Shared tree hint."
        );

        // Child shares `session.run`, so its step_into gets only the positional sentence.
        const childStep = sessionManager.stepInto(childInfo.id);
        await vi.runAllTimersAsync();
        expect((await childStep).data?.note).toBe(
          "The stop is in 'child_worker' at the same visible call-stack depth as before step_into."
        );

        sessionManager.getSession(session.id)!.adapterCapabilities = { supportsRestartRequest: true };

        // A refused hot restart never reaches ProxyLauncher.start and keeps `deliveredStepFilterHints`.
        refuseHotRestart = true;
        const refusedRestart = await sessionManager.restartDebugging(session.id);
        expect(refusedRestart.success).toBe(false);
        expect(refusedRestart.error).toBe('The restart request failed');
        expect(refusedRestart.data?.detail).toBe('hot restart refused');
        expect([...(sessionManager.getSession(session.id)?.run.deliveredStepFilterHints ?? [])]).toEqual(['Shared tree hint.']);

        const rootAfterRefusedHotRestart = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await rootAfterRefusedHotRestart).data?.note).toBe(
          "The stop is in 'parent_main' at the same visible call-stack depth as before step_into."
        );

        // An accepted hot restart continues the same run in place and keeps `deliveredStepFilterHints`.
        refuseHotRestart = false;
        const hotRestarting = sessionManager.restartDebugging(session.id);
        await vi.runAllTimersAsync();
        expect((await hotRestarting).data?.hotRestart).toBe(true);
        expect([...(sessionManager.getSession(session.id)?.run.deliveredStepFilterHints ?? [])]).toEqual(['Shared tree hint.']);

        const rootAfterHotRestart = sessionManager.stepInto(session.id);
        await vi.runAllTimersAsync();
        expect((await rootAfterHotRestart).data?.note).toBe(
          "The stop is in 'parent_main' at the same visible call-stack depth as before step_into."
        );
      });

      it('clears deliveredStepFilterHints only in ProxyLauncher.start across launch, attach, relaunch, dry run, and pre-start refusals or failures (#1328)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        const managed = sessionManager.getSession(session.id)!;
        const policyOwner = sessionManager as unknown as { selectPolicy: (language: string) => AdapterPolicy };
        const baseSelectPolicy = policyOwner.selectPolicy.bind(sessionManager);
        let failNextSelectPolicy: string | undefined;
        vi.spyOn(policyOwner, 'selectPolicy').mockImplementation((language) => {
          if (failNextSelectPolicy) {
            const msg = failNextSelectPolicy;
            failNextSelectPolicy = undefined;
            throw new Error(msg);
          }
          return {
            ...baseSelectPolicy(language),
            describeStepInFilter: () => 'Run hint.'
          };
        });

        let line = 10;
        const installStepAndAttachHandlers = () => {
          dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
            if (command === 'stackTrace') {
              return {
                success: true,
                body: {
                  stackFrames: [{ id: 1, name: 'main', source: { path: '/proj/app.py' }, line, column: 1 }],
                  totalFrames: 1
                }
              };
            }
            if (command === 'stepIn') {
              line += 1;
              process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
            }
            if (command === 'threads') {
              return { success: true, body: { threads: [{ id: 1, name: 'main' }] } };
            }
            return { success: true };
          });
        };
        installStepAndAttachHandlers();

        const deliverHint = async () => {
          const step = sessionManager.stepInto(session.id);
          await vi.runAllTimersAsync();
          expect((await step).data?.note).toBe(
            "The stop is in 'main' at the same visible call-stack depth as before step_into. Run hint."
          );
          expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);
        };

        const proxyLauncher = (sessionManager as unknown as {
          proxyLauncher: { start: (...args: unknown[]) => Promise<unknown> };
        }).proxyLauncher;
        const startSpy = vi.spyOn(proxyLauncher, 'start');

        await deliverHint();

        // 1. Kept across a dry run (never reaches ProxyLauncher.start).
        const dryRun = await sessionManager.startDebugging(session.id, 'test.py', [], undefined, true);
        expect(dryRun.success).toBe(true);
        expect(startSpy).toHaveBeenCalledTimes(0);
        expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);

        // 2. Kept across refused launch, attach, and restart calls that never reach ProxyLauncher.start.
        vi.spyOn(dependencies.adapterRegistry, 'getFactoryMetadata').mockResolvedValueOnce({
          modes: { testRunners: [] }
        } as never);
        const refusedLaunch = await sessionManager.startDebugging(
          session.id,
          'test.py',
          [],
          undefined,
          false,
          { testRunner: 'pytest' }
        );
        expect(refusedLaunch.success).toBe(false);
        expect(startSpy).toHaveBeenCalledTimes(0);
        expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);

        const refusedAttachTimeout = await sessionManager.attachToProcess(session.id, {
          port: 9229,
          verifyTimeout: -1
        });
        expect(refusedAttachTimeout.success).toBe(false);
        expect(startSpy).toHaveBeenCalledTimes(0);
        expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);

        vi.spyOn(dependencies.adapterRegistry, 'getFactoryMetadata').mockResolvedValueOnce({
          modes: { attach: 'none' }
        } as never);
        const refusedAttachMode = await sessionManager.attachToProcess(session.id, { port: 9229 });
        expect(refusedAttachMode.success).toBe(false);
        expect(startSpy).toHaveBeenCalledTimes(0);
        expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);

        managed.run.attachMode = true;
        const refusedRestart = await sessionManager.restartDebugging(session.id);
        managed.run.attachMode = false;
        expect(refusedRestart.success).toBe(false);
        expect(startSpy).toHaveBeenCalledTimes(0);
        expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);

        // 3. Kept across failed launch and attach calls that pass pre-checks and enter
        //    DebugLauncher.launch / AttachController.attach, then fail before ProxyLauncher.start.
        vi.spyOn(dependencies.mockProxyManager, 'stop').mockResolvedValue();
        failNextSelectPolicy = 'launch failed before ProxyLauncher.start';
        await expect(sessionManager.startDebugging(session.id, 'test.py')).rejects.toThrow(
          'launch failed before ProxyLauncher.start'
        );
        expect(startSpy).toHaveBeenCalledTimes(0);
        expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);

        failNextSelectPolicy = 'attach failed before ProxyLauncher.start';
        const failedAttach = await sessionManager.attachToProcess(session.id, {
          port: 9229,
          host: '127.0.0.1',
          stopOnEntry: false
        });
        expect(failedAttach.success).toBe(false);
        expect(failedAttach.error).toContain('attach failed before ProxyLauncher.start');
        expect(startSpy).toHaveBeenCalledTimes(0);
        expect([...(managed.run.deliveredStepFilterHints ?? [])]).toEqual(['Run hint.']);

        // 4. Empty after a real launch on a session whose prior run had delivered hints.
        const launched = sessionManager.startDebugging(session.id, 'test.py');
        await vi.runAllTimersAsync();
        expect((await launched).success).toBe(true);
        expect(startSpy).toHaveBeenCalledTimes(1);
        expect(managed.run.deliveredStepFilterHints).toBeUndefined();

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        installStepAndAttachHandlers();
        await deliverHint();

        // 5. Empty after a restart_debugging that relaunches.
        const relaunched = sessionManager.restartDebugging(session.id);
        await vi.runAllTimersAsync();
        const relaunchedResult = await relaunched;
        expect(relaunchedResult.success).toBe(true);
        expect(relaunchedResult.data?.hotRestart).toBeUndefined();
        expect(startSpy).toHaveBeenCalledTimes(2);
        expect(managed.run.deliveredStepFilterHints).toBeUndefined();

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
        installStepAndAttachHandlers();
        await deliverHint();

        // 6. Empty after an attach on a session that had a launch.
        installStepAndAttachHandlers();
        const attaching = sessionManager.attachToProcess(session.id, {
          port: 9229,
          host: '127.0.0.1',
          stopOnEntry: false
        });
        await vi.runAllTimersAsync();
        expect((await attaching).success).toBe(true);
        expect(startSpy).toHaveBeenCalledTimes(3);
        expect(managed.run.deliveredStepFilterHints).toBeUndefined();
      });

      it('does not record a step-in filter hint when the step answer is superseded before it is returned (#1328)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        const policyOwner = sessionManager as unknown as { selectPolicy: (language: string) => AdapterPolicy };
        const selectPolicy = policyOwner.selectPolicy.bind(sessionManager);
        vi.spyOn(policyOwner, 'selectPolicy').mockImplementation((language) => ({
          ...selectPolicy(language),
          describeStepInFilter: () => 'Superseded hint.'
        }));

        let stackReads = 0;
        let releaseSupersededLanding: ((value: unknown) => void) | undefined;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation((command: string) => {
          if (command === 'stepIn') {
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
            return Promise.resolve({ success: true });
          }
          if (command === 'stackTrace') {
            stackReads += 1;
            if (stackReads === 1) {
              return Promise.resolve({
                success: true,
                body: {
                  stackFrames: [{ id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }],
                  totalFrames: 1
                }
              });
            }
            if (stackReads === 2) {
              return new Promise((resolve) => {
                releaseSupersededLanding = resolve;
              });
            }
            return Promise.resolve({
              success: true,
              body: {
                stackFrames: [
                  { id: 2, name: 'callee', source: { path: '/proj/app.py' }, line: 2, column: 1 },
                  { id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 10, column: 1 }
                ],
                totalFrames: 2
              }
            });
          }
          return Promise.resolve({ success: true });
        });

        const stepPromise = sessionManager.stepInto(session.id);
        await vi.advanceTimersByTimeAsync(20);
        expect(releaseSupersededLanding).toBeDefined();

        // A superseding stop completes its landing read first (entering `callee`, with no hint),
        // settling `executeStep` before the first `onStopped` finishes its same-depth landing read.
        dependencies.mockProxyManager.simulateStopped(1, 'step');
        await vi.advanceTimersByTimeAsync(20);
        const returned = await stepPromise;
        expect(returned.success).toBe(true);
        expect(returned.data?.location?.line).toBe(2);
        expect(returned.data?.note).toBeUndefined();

        releaseSupersededLanding!({
          success: true,
          body: {
            stackFrames: [{ id: 1, name: 'main', source: { path: '/proj/app.py' }, line: 11, column: 1 }],
            totalFrames: 1
          }
        });
        await vi.runAllTimersAsync();

        expect(sessionManager.getSession(session.id)?.run.deliveredStepFilterHints).toBeUndefined();
      });

      it('keeps the session PAUSED and usable when the adapter refuses a step with DapResponseError (issue #1179)', async () => {
        const { DapResponseError } = await import('../../../../src/proxy/dap-response-error.js');
        const session = await createPausedSession(sessionManager, dependencies);
        const original = (sessionManager as unknown as { selectPolicy: (language: string) => AdapterPolicy }).selectPolicy.bind(sessionManager);
        vi.spyOn(sessionManager as unknown as { selectPolicy: (language: string) => AdapterPolicy }, 'selectPolicy')
          .mockImplementation((language: string) => ({
            ...original(language),
            explainRequestFailure: (cmd: string, msg: string) =>
              cmd === 'stepOut' && msg.includes('0x80004005') ? 'Set a breakpoint in the consumer.' : undefined
          }));

        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: { stackFrames: [{ id: 1, name: 'AGen', source: { path: '/proj/AGenStepOut.cs' }, line: 10, column: 1 }], totalFrames: 1 }
            };
          }
          if (command === 'stepOut') {
            throw new DapResponseError({
              seq: 1,
              type: 'response',
              request_seq: 1,
              command: 'stepOut',
              success: false,
              message: "Failed command 'stepOut' : 0x80004005"
            });
          }
          return { success: true };
        });

        const refused = await sessionManager.stepOut(session.id);

        expect(refused.success).toBe(false);
        expect(refused.state).toBe(SessionState.PAUSED);
        expect(refused.error).toContain("The debug adapter refused the step: Failed command 'stepOut' : 0x80004005.");
        expect(refused.error).toContain('Nothing ran; the program is still paused at /proj/AGenStepOut.cs:10.');
        expect(refused.error).toContain('Set a breakpoint in the consumer.');
        expect(sessionManager.getSession(session.id)?.state).toBe(SessionState.PAUSED);

        // Subsequent inspection and continue still succeed on the paused session.
        const frames = await sessionManager.getStackTrace(session.id);
        expect(frames).toHaveLength(1);
        const cont = await sessionManager.continue(session.id);
        expect(cont.success).toBe(true);
      });

      it('keeps running when continued arrived before the rejection (issue #1179)', async () => {
        const { DapResponseError } = await import('../../../../src/proxy/dap-response-error.js');
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stepOut') {
            dependencies.mockProxyManager.emit('continued');
            throw new DapResponseError({
              seq: 1,
              type: 'response',
              request_seq: 1,
              command: 'stepOut',
              success: false,
              message: 'Target lost after resume'
            });
          }
          return { success: true, body: { stackFrames: [] } };
        });

        const failed = await sessionManager.stepOut(session.id);
        expect(failed.success).toBe(false);
        expect(failed.state).toBe(SessionState.RUNNING);
      });

      it('reports stepSessionEnded with exitCode when the debuggee exits during a step (issue #1177)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'next') {
            process.nextTick(() => dependencies.mockProxyManager.simulateExited(0));
          }
          return { success: true, body: { stackFrames: [] } };
        });

        const stepPromise = sessionManager.stepOver(session.id);
        await vi.runAllTimersAsync();
        const result = await stepPromise;

        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.STOPPED);
        expect(result.data?.exitCode).toBe(0);
        expect(result.data?.message).toBe('The step did not pause. The program ran to completion (exit code 0).');
      });

      it('carries outputTail and points at get_output when the debuggee exits non-zero during a step (issue #1254)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'next') {
            process.nextTick(() => {
              dependencies.mockProxyManager.emit('output', { category: 'stderr', output: 'panic on step\n' });
              dependencies.mockProxyManager.simulateExited(2);
            });
          }
          return { success: true, body: { stackFrames: [] } };
        });

        const stepPromise = sessionManager.stepOver(session.id);
        await vi.runAllTimersAsync();
        const result = await stepPromise;

        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.STOPPED);
        expect(result.data?.exitCode).toBe(2);
        expect(result.data?.outputTail).toEqual(['panic on step']);
        expect(result.data?.message).toContain('The step did not pause. The program exited with code 2.');
        expect(result.data?.message).toContain('get_output');
        expect(result.data?.message).not.toContain('panic on step');
      });

      it('carries outputTail and the get_output clause when a step observes stopped and the session ends non-zero during the stack read (T08)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        let reads = 0;
        let releaseStack: ((response: unknown) => void) | undefined;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation((command: string) => {
          if (command === 'next') {
            process.nextTick(() => dependencies.mockProxyManager.simulateStopped(1, 'step'));
          }
          if (command === 'stackTrace' && ++reads > 1) {
            return new Promise((resolve) => { releaseStack = resolve; });
          }
          return Promise.resolve({ success: true, body: { stackFrames: [] } });
        });

        const pending = sessionManager.stepOver(session.id);
        await vi.advanceTimersByTimeAsync(30);
        expect(releaseStack).toBeDefined();

        // Exercise onStopped's own `if (sessionEnded())` branch directly (when core
        // already transitioned the session to terminal state with no event left for
        // executeStep's exited listener).
        const managed = sessionManager.getSession(session.id)!;
        managed.outputBuffer!.push('stderr', 'died during stack read\n');
        managed.exitCode = 7;
        setSessionStateForTest(managed, SessionState.STOPPED);
        releaseStack!({ success: true, body: { stackFrames: [] } });
        await vi.runAllTimersAsync();

        const result = await pending;
        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.STOPPED);
        expect(result.data).toMatchObject({ processEnded: true, exitCode: 7 });
        expect(result.data?.outputTail).toEqual(['died during stack read']);
        expect(result.data?.message).toBe(
          'Stepped over; the session ended before the stack could be read. See outputTail (get_output has the full output).'
        );
      });

      it('surfaces meaningful adapter step descriptions (COBOL PERFORM) and origin-comparison notes on every adapter (issues #1180, #1182)', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        let stackReads = 0;
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'stackTrace') {
            stackReads += 1;
            // Both origin and landing are in global.key at depth 2 (#1196).
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: 'global.key', source: { path: '/proj/cb.cjs' }, line: 3, column: 1 },
                  { id: 2, name: 'global.viaMap', source: { path: '/proj/cb.cjs' }, line: 7, column: 1 }
                ],
                totalFrames: 2
              }
            };
          }
          if (command === 'stepOut') {
            process.nextTick(() => {
              dependencies.mockProxyManager.simulateStopped(1, 'step', {
                reason: 'step',
                threadId: 1,
                description: 'returned from BUMP-PARA to VIA-TIMES (3 times through the performed range)'
              });
            });
          }
          return { success: true };
        });

        const stepPromise = sessionManager.stepOut(session.id);
        await vi.runAllTimersAsync();
        const result = await stepPromise;

        expect(stackReads).toBeGreaterThanOrEqual(2);
        expect(result.data?.note).toContain('returned from BUMP-PARA to VIA-TIMES (3 times through the performed range)');
        expect(result.data?.note).toContain(
          "The stop is in 'global.key' at the same visible call-stack depth as before step_out (the same call, or another call of 'global.key')."
        );
      });
    });

    it('omits the back-at-origin sentence when the breakpoint stop is on another line (issue #678)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      withPendingStopHook(sessionManager);
      let stackReads = 0;
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'next') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
          });
        }
        if (command === 'stackTrace') {
          // First read: the origin (line 10). Later reads: where it stopped (line 11).
          const line = stackReads++ === 0 ? 10 : 11;
          return { success: true, body: { stackFrames: [{ id: 1, name: 'main', source: { path: '/app/simple_test.js' }, line, column: 3 }], totalFrames: 1 } };
        }
        return { success: true };
      });

      const stepPromise = sessionManager.stepOver(session.id);
      await vi.runAllTimersAsync();
      const result = await stepPromise;

      const data = result.data as { message?: string; stopReason?: string; location?: { line: number } };
      expect(data.stopReason).toBe('breakpoint');
      expect(data.location?.line).toBe(11);
      expect(data.message).toBe(ErrorMessages.stepStoppedOn('Stepped over', 'breakpoint'));
    });

    it('keeps the plain completion wording, with no stopReason, when the step itself stopped (issue #678)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'next') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'step', { reason: 'step', threadId: 1 });
          });
        }
        return { success: true };
      });

      const stepPromise = sessionManager.stepOver(session.id);
      await vi.runAllTimersAsync();
      const result = await stepPromise;

      expect(result.success).toBe(true);
      const data = result.data as { message?: string; stopReason?: string };
      expect(data.stopReason).toBeUndefined();
      expect(data.message).toBe('Stepped over');
    });

    // The JavaScript stepper reports a landing as reason `step` and puts what
    // it has to say about it (the line called only skipped code) in the
    // event's `text`. A literal here: the sentence is the stepper's, and any
    // text a `step` stop carries is appended.
    const STEP_NOTE = 'The line called only code this session skips; the step is back in the frame it started in.';

    it.each([
      ['step_over', 'next', 'Stepped over', (id: string) => sessionManager.stepOver(id)],
      ['step_into', 'stepIn', 'Stepped into', (id: string) => sessionManager.stepInto(id)],
      ['step_out', 'stepOut', 'Stepped out', (id: string) => sessionManager.stepOut(id)]
    ] as const)('%s appends what the step itself says about its landing to the completion wording (issue #1130)', async (_tool, command, stepped, step) => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (sent: string) => {
        if (sent === command) {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, 'step', { reason: 'step', threadId: 1, text: STEP_NOTE });
          });
        }
        return { success: true };
      });

      const stepPromise = step(session.id);
      await vi.runAllTimersAsync();
      const result = await stepPromise;

      expect(result.success).toBe(true);
      const data = result.data as { message?: string; stopReason?: string; pending?: boolean };
      expect(data.pending).toBeUndefined();
      // Still the step's own stop: no stopReason, the note after the wording.
      expect(data.stopReason).toBeUndefined();
      expect(data.message).toBe(`${stepped}. ${STEP_NOTE}`);
    });

    it.each([
      // A breakpoint or an exception names itself; its text is not the step's to repeat.
      ['breakpoint', ErrorMessages.stepStoppedOn('Stepped over', 'breakpoint')],
      ['exception', ErrorMessages.stepStoppedOn('Stepped over', 'exception')],
      // Any other stop keeps the plain wording.
      ['pause', 'Stepped over']
    ])("appends the text of the step's own stop only: a '%s' stop that carries one keeps its wording (issue #1130)", async (reason, wording) => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (sent: string) => {
        if (sent === 'next') {
          process.nextTick(() => {
            dependencies.mockProxyManager.simulateStopped(1, reason, { reason, threadId: 1, text: STEP_NOTE });
          });
        }
        return { success: true };
      });

      const stepPromise = sessionManager.stepOver(session.id);
      await vi.runAllTimersAsync();
      const result = await stepPromise;

      const data = result.data as { message?: string; stopReason?: string };
      expect(data.stopReason).toBe(reason);
      expect(data.message).toBe(wording);
      expect(data.message).not.toContain(STEP_NOTE);
    });

    it('should treat termination during step as a successful completion', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        if (command === 'next') {
          process.nextTick(() => {
            dependencies.mockProxyManager.emit('terminated');
          });
        }
        return { success: true };
      });
      
      const stepPromise = sessionManager.stepOver(session.id);
      await vi.runAllTimersAsync();
      
      const result = await stepPromise;
      expect(result.success).toBe(true);
    });
  });

  describe('Variable inspection', () => {
    it('should fall back to script/global scopes when no Local scope is present', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        switch (command) {
          case 'stackTrace':
            return {
              success: true,
              body: {
                stackFrames: [{
                  id: 1,
                  name: '<module>',
                  source: { path: 'test-simple.js' },
                  line: 6,
                  column: 0
                }]
              }
            };
          case 'scopes':
            return {
              success: true,
              body: {
                scopes: [{
                  name: 'Script',
                  variablesReference: 200,
                  expensive: false
                }]
              }
            };
          case 'variables':
            return {
              success: true,
              body: {
                variables: [
                  { name: 'x', value: '5', type: 'number', variablesReference: 0 },
                  { name: 'y', value: '10', type: 'number', variablesReference: 0 },
                  { name: 'sum', value: '15', type: 'number', variablesReference: 0 }
                ]
              }
            };
          default:
            return { success: true };
        }
      });
      
      const result = await sessionManager.getLocalVariables(session.id);
      expect(result.variables).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'x', value: '5' }),
          expect.objectContaining({ name: 'y', value: '10' }),
          expect.objectContaining({ name: 'sum', value: '15' })
        ])
      );
    });

    it('walks down past an empty runtime top frame to the first frame with locals (issue #468)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      // A pause inside a blocking sleep: frame 0 is a stdlib frame with an
      // empty Local scope; the user frame with the loop counter is frame 1.
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { frameId?: number; variablesReference?: number }) => {
          switch (command) {
            case 'stackTrace':
              return {
                success: true,
                body: {
                  stackFrames: [
                    { id: 1, name: 'std::this_thread::sleep_for', source: { path: '/usr/include/c++/13/bits/this_thread_sleep.h' }, line: 80, column: 0 },
                    { id: 2, name: 'main', source: { path: '/proj/examples/cpp/pause_test.cpp' }, line: 20, column: 0 },
                    { id: 3, name: 'formatter-heavy runtime frame', source: { path: '/usr/lib/runtime.cpp' }, line: 30, column: 0 }
                  ]
                }
              };
            case 'scopes':
              return {
                success: true,
                body: {
                  scopes: [{
                    name: 'Local',
                    variablesReference: args?.frameId === 2 ? 200 : args?.frameId === 3 ? 300 : 100,
                    expensive: false
                  }]
                }
              };
            case 'variables':
              if (args?.variablesReference === 300) {
                throw new Error('lower-frame formatter must not be queried after locals are found');
              }
              return {
                success: true,
                body: {
                  variables: args?.variablesReference === 200
                    ? [{ name: 'counter', value: '348', type: 'long long', variablesReference: 0 }]
                    : []
                }
              };
            default:
              return { success: true };
          }
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables).toEqual([
        expect.objectContaining({ name: 'counter', value: '348' })
      ]);
      // The response must disclose the anchor walked down from the top frame.
      expect(result.frame).toEqual(expect.objectContaining({ name: 'main', line: 20 }));
      expect(result.anchorNote).toMatch(/sleep_for/);
      expect(result.anchorNote).toMatch(/'main'/);
    });

    it('logs an expected failed scope probe at debug while walking to a usable frame (#599)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { frameId?: number; variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return { success: true, body: { stackFrames: [
              { id: 1, name: 'runtime wait', source: undefined, line: 0, column: 0 },
              { id: 2, name: 'main', source: { path: '/work/main.cpp' }, line: 12, column: 1 }
            ] } };
          }
          if (command === 'scopes') {
            if (args?.frameId === 1) throw new Error('frame has no inspectable scopes');
            return { success: true, body: { scopes: [
              { name: 'Local', variablesReference: 200, expensive: false }
            ] } };
          }
          if (command === 'variables') {
            return { success: true, body: { variables: [
              { name: 'counter', value: '3', type: 'int', variablesReference: 0 }
            ] } };
          }
          return { success: true, body: {} };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables).toEqual([expect.objectContaining({ name: 'counter' })]);
      expect(dependencies.mockLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining('Frame 1 did not provide scopes: frame has no inspectable scopes')
      );
      expect(dependencies.mockLogger.error).not.toHaveBeenCalledWith(
        expect.stringContaining('Error getting scopes'),
        expect.anything()
      );
    });

    it('uses a useful sibling JS scope before walking down frames (issue #548)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: 'interval callback', source: { path: '/workspace/pause_test.js' }, line: 4, column: 1 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            return {
              success: true,
              body: {
                scopes: [
                  { name: 'Local', variablesReference: 100, expensive: false },
                  { name: 'Module', variablesReference: 200, expensive: false },
                  { name: 'Global', variablesReference: 300, expensive: true }
                ]
              }
            };
          }
          if (command === 'variables') {
            const byReference: Record<number, Array<Record<string, unknown>>> = {
              100: [],
              200: [{ name: 'counter', value: '46', type: 'number', variablesReference: 0 }],
              300: [{ name: 'process', value: 'Process', type: 'object', variablesReference: 1 }]
            };
            return { success: true, body: { variables: byReference[args?.variablesReference ?? 0] ?? [] } };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id, false, ['counter']);

      expect(result.variables.map(variable => variable.name)).toEqual(['counter']);
      expect(result.frame).toEqual(expect.objectContaining({ name: 'interval callback' }));
      expect(result.scopeName).toBe('Module');
      expect(result.anchorNote).toMatch(/Local/);
      expect(result.anchorNote).toMatch(/Module/);
    });

    it('returns empty JS locals with guidance for a Global-only frame (#595)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string) => {
          if (command === 'stackTrace') {
            return { success: true, body: { stackFrames: [
              { id: 1, name: '<module>', source: { path: '/workspace/app.js' }, line: 1, column: 1 }
            ] } };
          }
          if (command === 'scopes') {
            return { success: true, body: { scopes: [
              { name: 'Global', variablesReference: 400, expensive: true }
            ] } };
          }
          if (command === 'variables') {
            return { success: true, body: { variables: [
              { name: 'process', value: 'Process', type: 'object', variablesReference: 2 }
            ] } };
          }
          return { success: true, body: {} };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables).toEqual([]);
      expect(result.scopeName).toBeNull();
      expect(result.anchorNote).toMatch(/get_scopes/);
      expect(result.anchorNote).toMatch(/get_variables/);
    });

    it('returns a JS for-body block binding alongside the function locals (issue #558)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: 'sum', source: { path: '/workspace/app.js' }, line: 7, column: 3 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            // js-debug's scope chain for a stop inside `for (let i ...)`:
            // the block comes first and is named exactly 'Block'.
            return {
              success: true,
              body: {
                scopes: [
                  { name: 'Block', variablesReference: 100, expensive: false },
                  { name: 'Local', variablesReference: 200, expensive: false },
                  { name: 'Closure', variablesReference: 300, expensive: false },
                  { name: 'Global', variablesReference: 400, expensive: true }
                ]
              }
            };
          }
          if (command === 'variables') {
            const byReference: Record<number, Array<Record<string, unknown>>> = {
              100: [{ name: 'i', value: '3', type: 'number', variablesReference: 0 }],
              200: [
                { name: 'total', value: '6', type: 'number', variablesReference: 0 },
                { name: 'items', value: 'Array(4)', type: 'object', variablesReference: 5 }
              ],
              300: [{ name: 'captured', value: '1', type: 'number', variablesReference: 0 }],
              400: [{ name: 'process', value: 'Process', type: 'object', variablesReference: 6 }]
            };
            return { success: true, body: { variables: byReference[args?.variablesReference ?? 0] ?? [] } };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      // Before #558 this returned only [total, items]: 'i' was invisible
      // because the policy matched block scopes as 'Block:'-prefixed.
      expect(result.variables.map(variable => variable.name)).toEqual(['i', 'total', 'items']);
      // The frame's own locals reached the caller, so the canonical scope is
      // still the honest name and there is nothing to explain.
      expect(result.scopeName).toBe('Local');
      expect(result.anchorNote).toBeUndefined();
    });

    // A block-only frame is what js-debug produces for an ESM top-level
    // `for (let i...)` or `catch (e)`: Block, but no Local at all. The block's
    // bindings merge with the module's own consts (which is what this frame
    // reported before block scopes were recognised), and the session layer
    // names the BLOCK — naming the next canonical match would emit a note
    // blaming a scope that was never the fallback (#558 review).
    it.each([
      ['Block', 'Block'],
      ['Block:loop', 'Block:loop']
    ])('merges a %s-only ESM frame with its module scope and names the block (issue #558)', async (scopeName, expectedName) => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: '<top>', source: { path: '/workspace/app.mjs' }, line: 3, column: 3 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            return {
              success: true,
              body: {
                scopes: [
                  { name: scopeName, variablesReference: 100, expensive: false },
                  { name: 'Module', variablesReference: 300, expensive: false },
                  { name: 'Global', variablesReference: 400, expensive: true }
                ]
              }
            };
          }
          if (command === 'variables') {
            const byReference: Record<number, Array<Record<string, unknown>>> = {
              100: [{ name: 'i', value: '3', type: 'number', variablesReference: 0 }],
              300: [{ name: 'moduleValue', value: '7', type: 'number', variablesReference: 0 }],
              400: [{ name: 'process', value: 'Process', type: 'object', variablesReference: 6 }]
            };
            return { success: true, body: { variables: byReference[args?.variablesReference ?? 0] ?? [] } };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables.map(variable => variable.name)).toEqual(['i', 'moduleValue']);
      expect(result.scopeName).toBe(expectedName);
      expect(result.anchorNote).toBeUndefined();
    });

    it('merges nested block scopes and the module base on an ESM frame (issue #558)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: '<top>', source: { path: '/workspace/app.mjs' }, line: 9, column: 5 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            // A `catch (e)` inside a `for (let i...)` at ESM top level.
            return {
              success: true,
              body: {
                scopes: [
                  { name: 'Catch Block', variablesReference: 100, expensive: false },
                  { name: 'Block', variablesReference: 150, expensive: false },
                  { name: 'Module', variablesReference: 300, expensive: false },
                  { name: 'Global', variablesReference: 400, expensive: true }
                ]
              }
            };
          }
          if (command === 'variables') {
            const byReference: Record<number, Array<Record<string, unknown>>> = {
              100: [{ name: 'e', value: 'Error: boom', type: 'object', variablesReference: 0 }],
              150: [{ name: 'i', value: '3', type: 'number', variablesReference: 0 }],
              300: [{ name: 'total', value: '6', type: 'number', variablesReference: 0 }],
              400: [{ name: 'process', value: 'Process', type: 'object', variablesReference: 7 }]
            };
            return { success: true, body: { variables: byReference[args?.variablesReference ?? 0] ?? [] } };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      // Every block, innermost first, then the module base. Before the
      // collecting group this returned only ['e'] plus a note blaming Block.
      expect(result.variables.map(variable => variable.name)).toEqual(['e', 'i', 'total']);
      expect(result.scopeName).toBe('Block');
      expect(result.anchorNote).toBeUndefined();
    });

    // When Local exists but supplies nothing, its ref is still reported so the
    // canonical scope stays nameable: 'Local' with no note, never a note
    // blaming Local for a fall-through that did not happen (#558 review).
    it.each([
      [
        'a names filter that matches only the block binding',
        false,
        ['i'] as string[] | undefined,
        [{ name: 'total', value: '6', type: 'number', variablesReference: 0 }],
        // The names filter is pushed down into the per-scope fetch, so Local
        // comes back empty for this call.
        true
      ],
      [
        'a Local scope holding only `this`',
        false,
        undefined,
        [{ name: 'this', value: 'Object', type: 'object', variablesReference: 9 }],
        false
      ]
    ])('reports scopeName Local with no note for %s (issue #558)', async (
      _label, includeSpecial, names, localVars, filterLocal
    ) => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: 'sum', source: { path: '/workspace/app.js' }, line: 7, column: 3 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            return {
              success: true,
              body: {
                scopes: [
                  { name: 'Block', variablesReference: 100, expensive: false },
                  { name: 'Local', variablesReference: 200, expensive: false }
                ]
              }
            };
          }
          if (command === 'variables') {
            if (args?.variablesReference === 100) {
              return {
                success: true,
                body: { variables: [{ name: 'i', value: '3', type: 'number', variablesReference: 0 }] }
              };
            }
            return { success: true, body: { variables: filterLocal ? [] : localVars } };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id, includeSpecial, names);

      expect(result.variables.map(variable => variable.name)).toEqual(['i']);
      expect(result.scopeName).toBe('Local');
      expect(result.anchorNote).toBeUndefined();
    });

    it('reports truncation from every merged scope, not just the first (issues #438/#558)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: 'sum', source: { path: '/workspace/app.js' }, line: 7, column: 3 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            return {
              success: true,
              body: {
                scopes: [
                  { name: 'Block', variablesReference: 100, expensive: false },
                  { name: 'Local', variablesReference: 200, expensive: false }
                ]
              }
            };
          }
          if (command === 'variables') {
            // One over-long value in EACH merged scope, so a single-ref
            // attribution would under-report by exactly one.
            return {
              success: true,
              body: {
                variables: [
                  {
                    name: args?.variablesReference === 100 ? 'i' : 'total',
                    value: 'z'.repeat(5000),
                    type: 'string',
                    variablesReference: 0
                  }
                ]
              }
            };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables.map(variable => variable.name)).toEqual(['i', 'total']);
      expect(result.variables.every(variable => variable.truncated === true)).toBe(true);
      expect(result.truncation).toEqual({ omittedCount: 0, valueTruncatedCount: 2 });
    });

    it('ranks the canonical scope by policy preference, not adapter scope order (issue #548 review)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: 'tick', source: { path: '/workspace/pause_test.js' }, line: 4, column: 1 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            // Closure listed ahead of Local: Local is still the canonical
            // scope, so a populated Local must produce no fallback note.
            return {
              success: true,
              body: {
                scopes: [
                  { name: 'Closure (tick)', variablesReference: 200, expensive: false },
                  { name: 'Local', variablesReference: 100, expensive: false },
                  { name: 'Module', variablesReference: 300, expensive: false }
                ]
              }
            };
          }
          if (command === 'variables') {
            const byReference: Record<number, Array<Record<string, unknown>>> = {
              100: [{ name: 'i', value: '3', type: 'number', variablesReference: 0 }],
              200: [{ name: 'captured', value: '7', type: 'number', variablesReference: 0 }],
              300: [{ name: 'counter', value: '46', type: 'number', variablesReference: 0 }]
            };
            return { success: true, body: { variables: byReference[args?.variablesReference ?? 0] ?? [] } };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables.map(variable => variable.name)).toEqual(['i']);
      expect(result.scopeName).toBe('Local');
      expect(result.anchorNote).toBeUndefined();
    });

    it('treats a Ruby %self-only native frame as empty and walks to user locals (issue #549)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => RubyAdapterPolicy;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { frameId?: number; variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: '[C] Kernel#sleep', source: { path: '/workspace/long_running.rb' }, line: 13, column: 1 },
                  { id: 2, name: 'block in <main>', source: { path: '/workspace/long_running.rb' }, line: 13, column: 1 }
                ]
              }
            };
          }
          if (command === 'scopes') {
            return {
              success: true,
              body: {
                scopes: [{
                  name: 'Local variables',
                  presentationHint: 'locals',
                  variablesReference: args?.frameId === 1 ? 100 : 200,
                  expensive: false
                }]
              }
            };
          }
          if (command === 'variables') {
            return {
              success: true,
              body: {
                variables: args?.variablesReference === 100
                  ? [{ name: '%self', value: 'main', type: 'Object', variablesReference: 1 }]
                  : [
                      { name: '%self', value: 'main', type: 'Object', variablesReference: 1 },
                      { name: 'counter', value: '37', type: 'Integer', variablesReference: 0 }
                    ]
              }
            };
          }
          return { success: true };
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);
      expect(result.variables.map(variable => variable.name)).toEqual(['counter']);
      expect(result.frame).toEqual(expect.objectContaining({ name: 'block in <main>' }));
      expect(result.anchorNote).toMatch(/Kernel#sleep/);

      const withSpecial = await sessionManager.getLocalVariables(session.id, true);
      expect(withSpecial.variables.map(variable => variable.name)).toEqual(['%self']);
      expect(withSpecial.frame).toEqual(expect.objectContaining({ name: '[C] Kernel#sleep' }));
      expect(withSpecial.anchorNote).toBeUndefined();
    });

    it('does not walk down when an explicit names filter is set (issue #468)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { frameId?: number; variablesReference?: number }) => {
          switch (command) {
            case 'stackTrace':
              return {
                success: true,
                body: {
                  stackFrames: [
                    { id: 1, name: 'std::this_thread::sleep_for', source: { path: '/usr/include/c++/13/bits/this_thread_sleep.h' }, line: 80, column: 0 },
                    { id: 2, name: 'main', source: { path: '/proj/examples/cpp/pause_test.cpp' }, line: 20, column: 0 }
                  ]
                }
              };
            case 'scopes':
              return {
                success: true,
                body: {
                  scopes: [{ name: 'Local', variablesReference: args?.frameId === 2 ? 200 : 100, expensive: false }]
                }
              };
            case 'variables':
              return {
                success: true,
                body: {
                  variables: args?.variablesReference === 200
                    ? [{ name: 'counter', value: '348', type: 'long long', variablesReference: 0 }]
                    : []
                }
              };
            default:
              return { success: true };
          }
        }
      );

      // "counter" exists one frame down, but a names request is scoped to the
      // top frame — the honest answer is that nothing matched there.
      const result = await sessionManager.getLocalVariables(session.id, false, ['counter']);

      expect(result.variables).toEqual([]);
      expect(result.frame).toEqual(expect.objectContaining({ name: 'std::this_thread::sleep_for' }));
      expect(result.anchorNote).toBeUndefined();
    });

    it('caps an enormous scope and reports truncation instead of blowing the response (issues #356/#359)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      const hugeVars = Array.from({ length: 1000 }, (_, i) => ({
        name: `v${i}`,
        value: i === 0 ? 'z'.repeat(5000) : `value-${i}`,
        type: 'object',
        variablesReference: 0
      }));

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        switch (command) {
          case 'stackTrace':
            return {
              success: true,
              body: { stackFrames: [{ id: 1, name: '<anonymous>', source: { path: '<unknown_source>' }, line: 1, column: 1 }] }
            };
          case 'scopes':
            return {
              success: true,
              body: { scopes: [{ name: 'Local', variablesReference: 500, expensive: false }] }
            };
          case 'variables':
            return { success: true, body: { variables: hugeVars } };
          default:
            return { success: true };
        }
      });

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables.length).toBeLessThanOrEqual(300);
      expect(result.truncation).toBeDefined();
      expect(result.truncation!.omittedCount).toBeGreaterThan(0);
      expect(result.truncation!.valueTruncatedCount).toBeGreaterThanOrEqual(1);
      const bigVar = result.variables.find(v => v.name === 'v0');
      expect(bigVar?.truncated).toBe(true);
      expect(bigVar?.value.length).toBe(1024);
    });

    it('stops fetching further scopes once the variable budget is spent (issue #356 fan-out)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      const bigScopeVars = Array.from({ length: 400 }, (_, i) => ({
        name: `g${i}`, value: `x${i}`, type: 'object', variablesReference: 0
      }));
      let variablesCalls = 0;

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args?: { variablesReference?: number }) => {
        switch (command) {
          case 'stackTrace':
            return {
              success: true,
              body: {
                stackFrames: [
                  { id: 1, name: 'top', source: { path: 'a.js' }, line: 1, column: 1 },
                  { id: 2, name: 'caller', source: { path: 'a.js' }, line: 9, column: 1 }
                ]
              }
            };
          case 'scopes':
            return {
              success: true,
              body: {
                scopes: [
                  { name: 'Local', variablesReference: args && (args as { frameId?: number }) ? 600 : 600, expensive: false },
                  { name: 'Global', variablesReference: 700, expensive: true }
                ]
              }
            };
          case 'variables':
            variablesCalls++;
            return { success: true, body: { variables: bigScopeVars } };
          default:
            return { success: true };
        }
      });

      const result = await sessionManager.getLocalVariables(session.id);

      // 2 frames x 2 scopes = 4 potential fetches; the first fetch (400 vars)
      // already exceeds the 300 budget, so at most one more scope round can
      // start — the rest must be skipped and reported.
      expect(variablesCalls).toBeLessThanOrEqual(1 + 1);
      expect(result.truncation).toBeDefined();
      expect(result.truncation!.scopesSkipped ?? 0).toBeGreaterThan(0);
    });

    it('reports no truncation when only discarded fan-out scopes were cut (issue #438)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      // Global's huge values get cut during the fan-out fetch, but the
      // policy narrows the payload to the Local scope — so the response
      // contains only complete values and must not claim anything was cut.
      const globalVars = Array.from({ length: 5 }, (_, i) => ({
        name: `G${i}`, value: 'z'.repeat(5000), type: 'string', variablesReference: 0
      }));

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          switch (command) {
            case 'stackTrace':
              return {
                success: true,
                body: { stackFrames: [{ id: 1, name: 'main', source: { path: 'a.js' }, line: 3, column: 1 }] }
              };
            case 'scopes':
              return {
                success: true,
                body: {
                  scopes: [
                    { name: 'Local', variablesReference: 500, expensive: false },
                    { name: 'Global', variablesReference: 600, expensive: true }
                  ]
                }
              };
            case 'variables':
              return args?.variablesReference === 600
                ? { success: true, body: { variables: globalVars } }
                : {
                    success: true,
                    body: {
                      variables: [
                        { name: 'a', value: '1', type: 'number', variablesReference: 0 },
                        { name: 'b', value: '2', type: 'number', variablesReference: 0 }
                      ]
                    }
                  };
            default:
              return { success: true };
          }
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables.map(v => v.name)).toEqual(['a', 'b']);
      expect(result.variables.every(v => v.truncated !== true)).toBe(true);
      expect(result.truncation).toBeUndefined();
    });

    it('still counts cuts in the returned scope while excluding discarded scopes (issue #438)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(
        async (command: string, args?: { variablesReference?: number }) => {
          switch (command) {
            case 'stackTrace':
              return {
                success: true,
                body: { stackFrames: [{ id: 1, name: 'main', source: { path: 'a.js' }, line: 3, column: 1 }] }
              };
            case 'scopes':
              return {
                success: true,
                body: {
                  scopes: [
                    { name: 'Local', variablesReference: 500, expensive: false },
                    { name: 'Global', variablesReference: 600, expensive: true }
                  ]
                }
              };
            case 'variables':
              return args?.variablesReference === 600
                ? {
                    success: true,
                    body: {
                      variables: Array.from({ length: 5 }, (_, i) => ({
                        name: `G${i}`, value: 'z'.repeat(5000), type: 'string', variablesReference: 0
                      }))
                    }
                  }
                : {
                    success: true,
                    body: {
                      variables: [
                        { name: 'big', value: 'y'.repeat(5000), type: 'string', variablesReference: 0 },
                        { name: 'small', value: 'ok', type: 'string', variablesReference: 0 }
                      ]
                    }
                  };
            default:
              return { success: true };
          }
        }
      );

      const result = await sessionManager.getLocalVariables(session.id);

      // The Local cut is real (the caller received a sliced value flagged
      // truncated:true); the 5 Global cuts never reached the caller.
      expect(result.variables.find(v => v.name === 'big')?.truncated).toBe(true);
      expect(result.truncation).toEqual({ omittedCount: 0, valueTruncatedCount: 1 });
    });

    it('extracts Go locals and reports the real scope name when Delve appends the optimized-function warning', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.GO,
        executablePath: 'dlv'
      });
      // Explicit stopOnEntry: Go's policy defaults it to false, which would
      // leave the mock proxy without an entry stop to emit.
      await sessionManager.startDebugging(session.id, 'main.go', undefined, { stopOnEntry: true });
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) => {
        switch (command) {
          case 'stackTrace':
            return {
              success: true,
              body: {
                stackFrames: [{
                  id: 1,
                  name: 'main.main',
                  source: { path: '/app/main.go' },
                  line: 12,
                  column: 0
                }]
              }
            };
          case 'scopes':
            return {
              success: true,
              body: {
                scopes: [{
                  name: 'Locals (warning: optimized function)',
                  variablesReference: 300,
                  expensive: false
                }]
              }
            };
          case 'variables':
            return {
              success: true,
              body: {
                variables: [
                  { name: 'counter', value: '7', type: 'int', variablesReference: 0 }
                ]
              }
            };
          default:
            return { success: true };
        }
      });

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.variables).toEqual([
        expect.objectContaining({ name: 'counter', value: '7' })
      ]);
      // The ACTUAL adapter scope name (with the warning) must surface, not the
      // policy's canonical 'Locals'.
      expect(result.scopeName).toBe('Locals (warning: optimized function)');
    });
  });

  describe('Variable and Stack Inspection', () => {
    it('should retrieve variables for a scope', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      
      // Pause the session
      dependencies.mockProxyManager.simulateStopped(1, 'entry');
      
      const variables = await sessionManager.getVariables(session.id, 100);
      
      expect(variables).toHaveLength(1);
      expect(variables[0]).toMatchObject({
        name: 'test_var',
        value: '42',
        type: 'int',
        expandable: false
      });
      
      expect(dependencies.mockProxyManager.dapRequestCalls).toContainEqual({
        command: 'variables',
        args: { variablesReference: 100 },
        options: { boundRead: expect.anything() }
      });
    });

    it('should retrieve stack trace', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      
      // Pause the session
      dependencies.mockProxyManager.simulateStopped(1, 'entry');
      
      const stackFrames = await sessionManager.getStackTrace(session.id);
      
      expect(stackFrames).toHaveLength(1);
      expect(stackFrames[0]).toMatchObject({
        id: 1,
        name: 'main',
        file: 'test.py',
        line: 10
      });
      
      expect(dependencies.mockProxyManager.dapRequestCalls).toContainEqual({
        command: 'stackTrace',
        args: { threadId: 1 },
        options: { boundRead: expect.anything() }
      });
    });

    it('should retrieve scopes for a frame', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      
      // Pause the session
      dependencies.mockProxyManager.simulateStopped(1, 'entry');
      
      const scopes = await sessionManager.getScopes(session.id, 1);
      
      expect(scopes).toHaveLength(1);
      expect(scopes[0]).toMatchObject({
        name: 'Locals',
        variablesReference: 100,
        expensive: false
      });
      
      expect(dependencies.mockProxyManager.dapRequestCalls).toContainEqual({
        command: 'scopes',
        args: { frameId: 1 },
        options: { boundRead: expect.anything() }
      });
    });

    it('keeps the adapter\'s refusal of a variables read, apart from an empty scope (issue #1295)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.simulateStopped(1, 'entry');

      const refusal = 'variablesReference 3 belongs to an earlier stop: its thread has run since. Read the stack and scopes again.';
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) =>
        command === 'variables'
          ? { success: false, command, message: refusal, body: { error: { id: 1, format: refusal } } }
          : { success: true });

      const result = await sessionManager.getVariablesDetailed(session.id, 3);

      expect(result).toEqual({ variables: [], readFailed: true, adapterError: refusal });
    });

    it('keeps the adapter\'s refusal of a scopes read, and an empty answer stays an empty answer (issue #1295)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.simulateStopped(1, 'entry');

      const refusal = 'frameId 1 belongs to an earlier stop: its thread has run since. Read the stack and scopes again.';
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args: { frameId?: number }) =>
        command === 'scopes' && args?.frameId === 1
          ? { success: false, command, message: refusal, body: { error: { id: 1, format: refusal } } }
          : command === 'scopes'
            ? { success: true, command, body: { scopes: [] } }
            : { success: true });

      expect(await sessionManager.getScopesDetailed(session.id, 1)).toEqual({ scopes: [], adapterError: refusal });
      expect(await sessionManager.getScopesDetailed(session.id, 2)).toEqual({ scopes: [] });
      expect(await sessionManager.getScopes(session.id, 1)).toEqual([]);
    });

    async function pausedMockSession(): Promise<string> {
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.simulateStopped(1, 'entry');
      return session.id;
    }

    it('answers a successful empty variables read as an empty scope, beside a refusal (issue #1295)', async () => {
      const id = await pausedMockSession();
      const refusal = 'Unknown variablesReference 9';
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string, args: { variablesReference?: number }) =>
        command === 'variables' && args?.variablesReference === 9
          ? { success: false, command, message: refusal }
          : { success: true, command, body: { variables: [] } });

      expect(await sessionManager.getVariablesDetailed(id, 3)).toEqual({ variables: [] });
      expect(await sessionManager.getVariablesDetailed(id, 9)).toEqual({ variables: [], readFailed: true, adapterError: refusal });
    });

    it('takes a refusal whose text is only in body.error.format, as js-debug sends it (issue #1295)', async () => {
      const id = await pausedMockSession();
      const format = 'Unable to find scope for reference 7';
      dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (command: string) =>
        ({ success: false, command, body: { error: { id: 2003, format } } }));

      expect(await sessionManager.getVariablesDetailed(id, 7)).toEqual({ variables: [], readFailed: true, adapterError: format });
      expect(await sessionManager.getScopesDetailed(id, 7)).toEqual({ scopes: [], adapterError: format });
    });

    it('does not report a timeout or another local failure as the adapter refusing the read (issue #1295)', async () => {
      const id = await pausedMockSession();
      for (const failure of [new Error("Request 'variables' timed out after 30s"), new DapRequestFailure('socket', 'socket closed')]) {
        dependencies.mockProxyManager.sendDapRequest = vi.fn().mockRejectedValue(failure);
        const variables = await sessionManager.getVariablesDetailed(id, 3);
        expect(variables).toEqual({ variables: [], readFailed: true });
        expect(variables).not.toHaveProperty('adapterError');
        const scopes = await sessionManager.getScopesDetailed(id, 1);
        expect(scopes).toEqual({ scopes: [] });
        expect(scopes).not.toHaveProperty('adapterError');
      }
    });

    it('should return empty arrays when not paused', async () => {
      const session = await sessionManager.createSession({ 
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      
      // Try without starting
      let variables = await sessionManager.getVariables(session.id, 100);
      expect(variables).toEqual([]);
      
      let stackFrames = await sessionManager.getStackTrace(session.id);
      expect(stackFrames).toEqual([]);
      
      let scopes = await sessionManager.getScopes(session.id, 1);
      expect(scopes).toEqual([]);
      
      // Start but in running state
      await sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: false });
      await vi.runAllTimersAsync();
      
      variables = await sessionManager.getVariables(session.id, 100);
      expect(variables).toEqual([]);

      stackFrames = await sessionManager.getStackTrace(session.id);
      expect(stackFrames).toEqual([]);

      scopes = await sessionManager.getScopes(session.id, 1);
      expect(scopes).toEqual([]);
    });
  });

  describe('Stack frame filtering fallback (issue #346)', () => {
    const RUNTIME_FRAMES = [
      { id: 1, name: 'runtime.gopark', line: 402, source: { path: '/usr/local/go/src/runtime/proc.go' } },
      { id: 2, name: 'runtime.selectgo', line: 327, source: { path: '/usr/local/go/src/runtime/select.go' } },
      { id: 3, name: 'main.worker', line: 12, source: { path: '/work/main.go' } }
    ];

    async function pausedSessionWithFrames(frames: unknown[]) {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.simulateStopped(1, 'entry');
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: frames } };
        }
        return { success: true, body: {} };
      });
      return session;
    }

    function stubFilteringPolicy(keep: (frame: { file?: string }) => boolean) {
      // Inject a filtering policy (like Go's) without needing a Go adapter in
      // the unit-test registry — the fallback under test is policy-agnostic.
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => ({
        filterStackFrames: (frames: { file?: string }[], includeInternals: boolean) =>
          includeInternals ? frames : frames.filter(keep)
      });
    }

    // Issue #1143: a policy may give the adapter's frames the shape every
    // other adapter's have. pydevd lists the frames an exception has left
    // above the live one and marks the live one in its NAME; the Python
    // policy turns that into `unwound: true` on the frames above it, and the
    // resolver says in a sentence where the exception was raised and where
    // execution is paused.
    describe('frames the exception has already left (issue #1143)', () => {
      const HELPER = { id: 1, name: 'check_positive', line: 16, source: { path: '/proj/billing/proration.py' } };
      const TEST = { id: 2, name: 'test_assert_in_helper (Current frame)', line: 20, source: { path: '/proj/tests/test_billing.py' } };
      const usePythonFrames = () => {
        (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => ({
          normalizeStackFrames: PythonAdapterPolicy.normalizeStackFrames
        });
      };

      it('flags them, takes the marker off the live frame, and says where execution is paused', async () => {
        const session = await pausedSessionWithFrames([HELPER, TEST]);
        usePythonFrames();

        const result = await sessionManager.getStackTraceDetailed(session.id);

        expect(result.frames).toEqual([
          { id: 1, name: 'check_positive', file: '/proj/billing/proration.py', line: 16, unwound: true },
          { id: 2, name: 'test_assert_in_helper', file: '/proj/tests/test_billing.py', line: 20 }
        ]);
        expect(result.note).toBe(
          "The exception was raised in 'check_positive', which has already unwound: its variables are readable. " +
          "Execution is paused in 'test_assert_in_helper' (test_billing.py:20); a step continues from there."
        );
      });

      it('says nothing more when frame 0 is the live frame', async () => {
        const session = await pausedSessionWithFrames([{ ...TEST, name: 'test_assert_fails (Current frame)' }]);
        usePythonFrames();

        const result = await sessionManager.getStackTraceDetailed(session.id);

        expect(result.frames.map((f) => f.name)).toEqual(['test_assert_fails']);
        expect(result.frames[0]).not.toHaveProperty('unwound');
        expect(result.note).toBeUndefined();
      });

      it('leaves the frames of a policy with no such hook as the adapter sent them', async () => {
        const session = await pausedSessionWithFrames([HELPER, TEST]);

        const result = await sessionManager.getStackTraceDetailed(session.id);

        expect(result.frames.map((f) => f.name)).toEqual(['check_positive', 'test_assert_in_helper (Current frame)']);
        expect(result.note).toBeUndefined();
      });
    });

    it('reports hidden-frame counts when a policy filters internals', async () => {
      const session = await pausedSessionWithFrames(RUNTIME_FRAMES);
      stubFilteringPolicy(f => !(f.file ?? '').includes('/runtime/'));

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames.map(f => f.name)).toEqual(['main.worker']);
      expect(result.totalFrameCount).toBe(3);
      expect(result.hiddenFrameCount).toBe(2);
      expect(result.allFramesInternal).toBe(false);
    });

    it('keeps the top frame when every frame is filtered, instead of returning an empty stack', async () => {
      const session = await pausedSessionWithFrames(RUNTIME_FRAMES.slice(0, 2));
      stubFilteringPolicy(f => !(f.file ?? '').includes('/runtime/'));

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames).toHaveLength(1);
      expect(result.frames[0].name).toBe('runtime.gopark'); // top unfiltered frame, usable as a frameId anchor
      expect(result.totalFrameCount).toBe(2);
      expect(result.hiddenFrameCount).toBe(1);
      expect(result.allFramesInternal).toBe(true);
    });

    it('includeInternals bypasses filtering and reports nothing hidden', async () => {
      const session = await pausedSessionWithFrames(RUNTIME_FRAMES);
      stubFilteringPolicy(f => !(f.file ?? '').includes('/runtime/'));

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, true);

      expect(result.frames).toHaveLength(3);
      expect(result.hiddenFrameCount).toBe(0);
      expect(result.allFramesInternal).toBe(false);
    });

    it('getStackTrace (array form) inherits the non-empty guarantee', async () => {
      const session = await pausedSessionWithFrames(RUNTIME_FRAMES.slice(0, 2));
      stubFilteringPolicy(() => false);

      const frames = await sessionManager.getStackTrace(session.id);

      expect(frames).toHaveLength(1);
    });

    it('js attach stack (issue #655): node_modules and async separators hidden, phantom source-mapped frames flagged', async () => {
      // The shape js-debug returned for an attached express/MCP server:
      // one user frame, pnpm dependency frames, `await` separators (no
      // source, line 0, presentationHint label), a source-mapped '.ts' the
      // package never shipped (sourceReference != 0), and node internals.
      const JS_FRAMES = [
        { id: 1, name: 'jsonResult', line: 13, source: { path: '/app/dist/server/tool-result.js', sourceReference: 0 } },
        { id: 2, name: 'handleRequest', line: 89, source: { path: '../src/server/handlers/language-tools.ts', sourceReference: 253482918 } },
        { id: 3, name: 'processTicksAndRejections', line: 103, source: { path: '<node_internals>/internal/process/task_queues', sourceReference: 1090918982 } },
        { id: 4, name: 'await', line: 0, column: 0, presentationHint: 'label' },
        { id: 5, name: 'handle', line: 435, source: { path: '/app/node_modules/.pnpm/router@2.2.0/node_modules/router/index.js', sourceReference: 0 } },
        { id: 6, name: 'HTTPINCOMINGMESSAGE', line: 0, column: 0, presentationHint: 'label' }
      ];
      const session = await pausedSessionWithFrames(JS_FRAMES);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames.map((f) => f.name)).toEqual(['jsonResult', 'handleRequest']);
      expect(result.totalFrameCount).toBe(6);
      expect(result.hiddenFrameCount).toBe(4);
      expect(result.allFramesInternal).toBe(false);
      expect(result.frames[0].unresolvedSource).toBeUndefined();
      expect(result.frames[1]).toMatchObject({ file: '../src/server/handlers/language-tools.ts', unresolvedSource: true });

      const unfiltered = await sessionManager.getStackTraceDetailed(session.id, undefined, true);
      expect(unfiltered.frames).toHaveLength(6);
      // Placeholder paths are self-describing: not flagged even with a sourceReference.
      expect(unfiltered.frames[2]).not.toHaveProperty('unresolvedSource');
      expect(unfiltered.frames[3].file).toBe('<unknown_source>');
    });

    it('all-internal js stack (issue #655): the central fallback engages now that the policy has no local one', async () => {
      const ALL_INTERNAL = [
        { id: 1, name: 'processTimers', line: 507, source: { path: '<node_internals>/internal/timers', sourceReference: 7 } },
        { id: 2, name: 'next', line: 291, source: { path: '/app/node_modules/router/index.js', sourceReference: 0 } }
      ];
      const session = await pausedSessionWithFrames(ALL_INTERNAL);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames).toHaveLength(1);
      expect(result.frames[0].name).toBe('processTimers');
      expect(result.hiddenFrameCount).toBe(1);
      expect(result.allFramesInternal).toBe(true);
    });

    it('all-internal LLDB stack (issue #369): rust policy filter engages, first-frame fallback annotates', async () => {
      // A rust program paused inside a sleep: every frame is LLDB/libc
      // internal. The real RustAdapterPolicy must classify them all as
      // internal, and the central #346 fallback must keep the top frame
      // and flag allFramesInternal instead of returning an empty stack.
      const LLDB_INTERNAL_FRAMES = [
        { id: 1, name: '__GI___clock_nanosleep', line: 78, source: { path: '../sysdeps/unix/sysv/linux/clock_nanosleep.c' } },
        { id: 2, name: '@___lldb_unnamed_symbol3688', line: 0, source: undefined },
        { id: 3, name: '__libc_start_main', line: 0, source: undefined },
        { id: 4, name: '_start', line: 0, source: undefined }
      ];
      const session = await pausedSessionWithFrames(LLDB_INTERNAL_FRAMES);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => RustAdapterPolicy;

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames).toHaveLength(1);
      expect(result.frames[0].name).toBe('__GI___clock_nanosleep'); // top unfiltered frame kept as anchor
      expect(result.totalFrameCount).toBe(4);
      expect(result.hiddenFrameCount).toBe(3);
      expect(result.allFramesInternal).toBe(true);

      // includeInternals still surfaces the full stack.
      const unfiltered = await sessionManager.getStackTraceDetailed(session.id, undefined, true);
      expect(unfiltered.frames).toHaveLength(4);
      expect(unfiltered.allFramesInternal).toBe(false);
    });

    it('mixed LLDB stack (issue #369): rust policy hides internals, keeps user frames', async () => {
      const MIXED_FRAMES = [
        { id: 1, name: 'pause_test::busy', line: 7, source: { path: '/work/src/main.rs' } },
        { id: 2, name: 'pause_test::main', line: 15, source: { path: '/work/src/main.rs' } },
        { id: 3, name: '__libc_start_main', line: 0, source: undefined },
        { id: 4, name: '_start', line: 0, source: undefined }
      ];
      const session = await pausedSessionWithFrames(MIXED_FRAMES);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => RustAdapterPolicy;

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames.map(f => f.name)).toEqual(['pause_test::busy', 'pause_test::main']);
      expect(result.hiddenFrameCount).toBe(2);
      expect(result.allFramesInternal).toBe(false);
    });

    // Measured on a Windows cpp attach (CodeLLDB 1.11.8): frames without debug
    // info come as `source: {name: '@Symbol', sourceReference: N}` and no path,
    // so the unresolvedSource rule (sourceReference != 0, not a '<…>' placeholder)
    // flags them — the flag is right, the note's explanation is the policy's
    // to give (issue #816).
    it("flags CodeLLDB's @symbol frames (sourceReference, no path) as unresolvedSource, not the program's frame", async () => {
      const CPP_ATTACH_FRAMES = [
        { id: 1005, name: 'NtWaitForSingleObject', line: 8, column: 0, source: { name: '@NtWaitForSingleObject', sourceReference: 1004 } },
        { id: 1006, name: 'WaitForSingleObjectEx', line: 48, column: 0, source: { name: '@WaitForSingleObjectEx', sourceReference: 1005 }, presentationHint: 'subtle' },
        { id: 1012, name: 'main', line: 20, column: 36, source: { name: 'pause_test.cpp', path: 'C:\\work\\examples\\cpp\\pause_test.cpp' } },
        { id: 1015, name: 'BaseThreadInitThunk', line: 11, column: 0, source: { name: '@BaseThreadInitThunk', sourceReference: 1002 }, presentationHint: 'subtle' }
      ];
      const session = await pausedSessionWithFrames(CPP_ATTACH_FRAMES);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => RustAdapterPolicy;

      // Default view (issue #824): the LLDB filter hides the native frames —
      // the stop sits in one of them, so it is disclosed as the paused frame —
      // and the program's frame is what remains.
      const result = await sessionManager.getStackTraceDetailed(session.id);
      const visible = new Map(result.frames.map(f => [f.name, f]));
      expect(visible.get('main')).toMatchObject({ file: 'C:\\work\\examples\\cpp\\pause_test.cpp' });
      expect(visible.get('main')?.unresolvedSource).toBeUndefined();
      expect(visible.has('WaitForSingleObjectEx')).toBe(false);
      expect(visible.has('BaseThreadInitThunk')).toBe(false);
      expect(result.frames.map(f => f.name)).toEqual(['main']);
      expect(result.hiddenFrameCount).toBe(3);
      // An 'entry' stop is not user-directed, so the hidden paused frame is
      // disclosed but not kept as frame 0 (the #672 rule).
      expect(result.pausedFrame).toMatchObject({ kept: false, frame: { name: 'NtWaitForSingleObject' } });

      // includeInternals: the @symbol frames are back, still flagged.
      const full = await sessionManager.getStackTraceDetailed(session.id, undefined, true);
      const byName = new Map(full.frames.map(f => [f.name, f]));
      expect(byName.get('NtWaitForSingleObject')).toMatchObject({ file: '@NtWaitForSingleObject', unresolvedSource: true });
      expect(byName.get('BaseThreadInitThunk')).toMatchObject({ file: '@BaseThreadInitThunk', unresolvedSource: true });
      expect(byName.get('main')).toMatchObject({ file: 'C:\\work\\examples\\cpp\\pause_test.cpp' });
      expect(byName.get('main')?.unresolvedSource).toBeUndefined();
    });
  });

  describe('Paused frame hidden by the display filter (issue #672)', () => {
    // The shape js-debug returns for a stop inside a dependency of a running
    // express server: the paused frame is in node_modules, every synchronous
    // ancestor is a dependency or a node internal, and the only user frames
    // sit beyond an async boundary (app.listen) V8 cannot evaluate in.
    const DEPENDENCY_PAUSE = [
      { id: 30, name: 'handle', line: 160, source: { path: '/app/node_modules/.pnpm/router@2.2.0/node_modules/router/index.js', sourceReference: 0 } },
      { id: 31, name: 'handle', line: 177, source: { path: '/app/node_modules/.pnpm/express@5.2.1/node_modules/express/lib/application.js', sourceReference: 0 } },
      { id: 33, name: 'Server.emit', line: 508, source: { path: '<node_internals>/events', sourceReference: 5 } },
      { id: 36, name: 'HTTPINCOMINGMESSAGE', line: 0, column: 0, presentationHint: 'label' },
      { id: 53, name: 'handleHttpCommand', line: 353, source: { path: '/app/dist/cli/http-command.js', sourceReference: 0 } },
      { id: 67, name: 'main', line: 123, source: { path: '/app/dist/index.js', sourceReference: 0 } }
    ];
    // A dependency frame called synchronously from user code: the visible
    // anchor right below it is a real, evaluable frame.
    const SYNC_DEPENDENCY = [
      { id: 30, name: 'handle', line: 160, source: { path: '/app/node_modules/.pnpm/router@2.2.0/node_modules/router/index.js', sourceReference: 0 } },
      { id: 40, name: 'healthHandler', line: 12, source: { path: '/app/dist/cli/http-command.js', sourceReference: 0 } },
      { id: 67, name: 'main', line: 123, source: { path: '/app/dist/index.js', sourceReference: 0 } }
    ];
    const ROUTER_FRAME = 'router/index.js:160';

    async function pausedInDependency(
      reason: string,
      framesByThread: Record<number, unknown[]> = { 1: DEPENDENCY_PAUSE },
      body?: { reason: string; description?: string; threadId?: number }
    ) {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.simulateStopped(1, reason, body);
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number }) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: framesByThread[args?.threadId ?? 1] ?? [] } };
        }
        return { success: true, body: {} };
      });
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JsDebugAdapterPolicy;
      return session;
    }

    const managed = (sessionId: string) =>
      (sessionManager as unknown as { sessionStore: { get(id: string): { lastStop?: { reason: string; rawReason?: string; threadId?: number } } } })
        .sessionStore.get(sessionId);

    it('keeps the hidden paused frame at the head of the stack on a breakpoint stop', async () => {
      const session = await pausedInDependency('breakpoint');

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames.map((f) => f.name)).toEqual(['handle', 'handleHttpCommand', 'main']);
      expect(result.frames[0].id).toBe(30);
      expect(result.totalFrameCount).toBe(6);
      expect(result.hiddenFrameCount).toBe(3);
      expect(result.allFramesInternal).toBe(false);
      expect(result.pausedFrame).toMatchObject({ kept: true, frame: { id: 30, name: 'handle' } });
      expect(result.pausedFrameNote).toMatch(/kept as frame 0/);
      expect(result.pausedFrameNote).toContain(ROUTER_FRAME);
      // The thread-related note stays separate from the paused-frame sentence.
      expect(result.note).toBeUndefined();
    });

    it('keeps the hidden paused frame after a step as well', async () => {
      const session = await pausedInDependency('step');

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames[0].id).toBe(30);
      expect(result.hiddenFrameCount).toBe(3);
      expect(result.pausedFrame?.kept).toBe(true);
    });

    // The reason does not matter when nothing below an async boundary can be
    // evaluated: hiding the frame would anchor on an async ancestor.
    it('keeps the paused frame on a pause when the visible anchor lies beyond an async boundary', async () => {
      const session = await pausedInDependency('pause');

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames[0].id).toBe(30);
      expect(result.pausedFrame?.kept).toBe(true);
      expect(result.pausedFrameNote).toMatch(/kept as frame 0/);
    });

    it('keeps the paused frame on an exception when the visible anchor lies beyond an async boundary', async () => {
      const session = await pausedInDependency('exception');

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames[0].id).toBe(30);
      expect(result.pausedFrame?.kept).toBe(true);
    });

    it('a pause inside a dependency called synchronously from user code stays hidden and is disclosed', async () => {
      const session = await pausedInDependency('pause', { 1: SYNC_DEPENDENCY });

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames.map((f) => f.name)).toEqual(['healthHandler', 'main']);
      expect(result.hiddenFrameCount).toBe(1);
      expect(result.pausedFrame).toMatchObject({ kept: false, frame: { id: 30 } });
      expect(result.pausedFrameNote).toMatch(/hidden by default/);
      expect(result.pausedFrameNote).toContain(ROUTER_FRAME);
      expect(result.pausedFrameNote).toMatch(/anchors on 'healthHandler'/);
      // The resolver states the fact; each tool appends its own advice.
      expect(result.pausedFrameNote).not.toMatch(/includeInternals|frameId/);
    });

    it('an exception inside a synchronously called dependency stays hidden too', async () => {
      const session = await pausedInDependency('exception', { 1: SYNC_DEPENDENCY });

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames[0].id).toBe(40);
      expect(result.pausedFrame?.kept).toBe(false);
    });

    it('includeInternals: true reports nothing hidden and no paused-frame note', async () => {
      const session = await pausedInDependency('breakpoint');

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, true);

      expect(result.frames).toHaveLength(6);
      expect(result.hiddenFrameCount).toBe(0);
      expect(result.pausedFrame).toBeUndefined();
      expect(result.pausedFrameNote).toBeUndefined();
      expect(result.note).toBeUndefined();
    });

    it('a js pause on an idle server lands on a lone sourceless frame: kept visible, all internal, no program frame (issue #900)', async () => {
      const IDLE = [{ id: 0, name: '<anonymous>', line: 1, column: 1 }];
      const session = await pausedInDependency('pause', { 1: IDLE });

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

      expect(result.frames.map((frame) => [frame.name, frame.file, frame.line])).toEqual([['<anonymous>', '<unknown_source>', 1]]);
      expect(result.allFramesInternal).toBe(true);
      expect(result.noProgramFrame).toBe(true);
      expect(result.hiddenFrameCount).toBe(0);
      expect(result.threadId).toBe(1);
      // Nothing to adopt: the only thread is the one that stopped.
      expect(result.note).toBeUndefined();
    });

    describe('locals read on a stack with no program frame (issue #1135)', () => {
      const TIMERS = { id: 1, name: 'process.processTimers', line: 527, column: 5, source: { path: '<node_internals>/internal/timers', sourceReference: 7 } };
      const NEXT_TICK = { id: 2, name: 'processTicksAndRejections', line: 103, column: 5, source: { path: '<node_internals>/internal/process/task_queues', sourceReference: 9 } };
      const USER = { id: 3, name: 'tick', line: 4, column: 3, source: { path: '/app/pause_test.js', sourceReference: 0 } };

      /** A paused js session whose one thread reports `frames`, with a Local scope holding `now` on frame 1. */
      async function pausedWith(frames: unknown[], reason = 'pause') {
        const session = await pausedInDependency(reason, { 1: frames });
        dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { frameId?: number; variablesReference?: number }) => {
          if (command === 'stackTrace') {
            return { success: true, body: { stackFrames: frames } };
          }
          if (command === 'scopes') {
            return {
              success: true,
              body: { scopes: args?.frameId === 1 ? [{ name: 'Local: processTimers', variablesReference: 11, expensive: false }] : [] }
            };
          }
          if (command === 'variables' && args?.variablesReference === 11) {
            return { success: true, body: { variables: [{ name: 'now', value: '4210', type: 'number', variablesReference: 0 }] } };
          }
          return { success: true, body: {} };
        });
        return session;
      }

      it('still answers the runtime frame\'s variables, and says the stack has no program frame', async () => {
        const session = await pausedWith([TIMERS]);

        const result = await sessionManager.getLocalVariables(session.id);

        // The adapter's answer is kept: it is what the frame holds.
        expect(result.variables.map((variable) => [variable.name, variable.value])).toEqual([['now', '4210']]);
        expect(result.frame).toEqual({ name: 'process.processTimers', file: '<node_internals>/internal/timers', line: 527 });
        // The resolver's verdict rides along, with what the sentence needs.
        expect(result.noProgramFrame).toEqual({
          threadId: 1,
          frameCount: 1,
          top: { name: 'process.processTimers', file: '<node_internals>/internal/timers', line: 527 }
        });
      });

      it('counts every frame of the thread, not only the one kept visible', async () => {
        const session = await pausedWith([TIMERS, NEXT_TICK]);

        const result = await sessionManager.getLocalVariables(session.id);

        expect(result.noProgramFrame).toMatchObject({ frameCount: 2, top: { name: 'process.processTimers' } });
      });

      it('says nothing of the kind when the stack reaches the program', async () => {
        const session = await pausedWith([TIMERS, USER], 'breakpoint');

        const result = await sessionManager.getLocalVariables(session.id);

        expect(result).not.toHaveProperty('noProgramFrame');
      });
    });

    it('an all-internal stack on a breakpoint still takes the issue #346 path, not both', async () => {
      const session = await pausedInDependency('breakpoint', { 1: DEPENDENCY_PAUSE.slice(0, 4) });

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames).toHaveLength(1);
      expect(result.frames[0].id).toBe(30);
      expect(result.allFramesInternal).toBe(true);
      expect(result.pausedFrame).toBeUndefined();
      expect(result.pausedFrameNote).toBeUndefined();
    });

    it('leaves a sibling thread that is not the stopped thread filtered, with no paused-frame note', async () => {
      // Thread 1 is the stopped thread; thread 2 is parked inside a dependency.
      // The "paused inside" rule is about where the debuggee stopped, so it
      // must not fire for a thread the stop event did not name.
      const session = await pausedInDependency('breakpoint', { 1: DEPENDENCY_PAUSE, 2: DEPENDENCY_PAUSE });

      const result = await sessionManager.getStackTraceDetailed(session.id, 2);

      expect(result.threadId).toBe(2);
      expect(result.frames.map((f) => f.name)).toEqual(['handleHttpCommand', 'main']);
      expect(result.pausedFrame).toBeUndefined();
      expect(result.pausedFrameNote).toBeUndefined();
    });

    it('a stop that named no thread: an explicit request for the current thread and the implicit anchor agree', async () => {
      // get_stack_trace passes the current thread id explicitly (server.ts)
      // while locals and evaluate resolve implicitly; with no thread on the
      // stop event both must still treat the current thread as the stopped one.
      const session = await pausedInDependency('breakpoint');
      managed(session.id).lastStop!.threadId = undefined;

      const explicit = await sessionManager.getStackTraceDetailed(session.id, 1);
      const implicit = await sessionManager.getStackTraceDetailed(session.id);

      expect(explicit.frames[0].id).toBe(30);
      expect(explicit.pausedFrame?.kept).toBe(true);
      expect(implicit.frames[0].id).toBe(30);
      expect(implicit.pausedFrame?.kept).toBe(true);
    });

    it('a js `debugger;` statement, which js-debug reports as a pause, counts as a user-directed stop', async () => {
      overridePolicy(sessionManager, { normalizeStopReason: JsDebugAdapterPolicy.normalizeStopReason });
      const session = await pausedInDependency(
        'pause',
        { 1: SYNC_DEPENDENCY },
        { reason: 'pause', description: 'Paused on debugger statement', threadId: 1 }
      );

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(managed(session.id).lastStop).toMatchObject({ reason: 'breakpoint', rawReason: 'pause' });
      expect(result.frames[0].id).toBe(30);
      expect(result.pausedFrame?.kept).toBe(true);
    });

    it('marks a kept frame whose source is a relative label as unresolved (a Java step into the JDK)', async () => {
      // The JDI bridge synthesizes `java/io/PrintStream.java` (no
      // sourceReference) for a class off the sourcePath; kept as frame 0 it
      // must carry unresolvedSource so nobody feeds it to get_source_context.
      const JDK_STEP = [
        { id: 1, name: 'java.io.PrintStream.println', line: 1167, source: { path: 'java/io/PrintStream.java' } },
        { id: 2, name: 'Main.main', line: 5, source: { path: '/work/Main.java' } }
      ];
      const session = await pausedInDependency('step', { 1: JDK_STEP });
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JavaAdapterPolicy;

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames.map((f) => f.id)).toEqual([1, 2]);
      expect(result.frames[0].unresolvedSource).toBe(true);
      expect(result.pausedFrame).toMatchObject({ kept: true, frame: { id: 1, unresolvedSource: true } });
    });

    it('ignores the paused-frame rule when a new stop lands while the stack is being fetched', async () => {
      const session = await pausedInDependency('breakpoint');
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'stackTrace') {
          // A fresh stop arrives mid-request: the frames about to be returned
          // belong to the previous stop, so no keep/hide decision is safe.
          dependencies.mockProxyManager.simulateStopped(1, 'pause');
          return { success: true, body: { stackFrames: DEPENDENCY_PAUSE } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames).toEqual([]);
      expect(result.note).toContain('get_stack_trace');
      expect(result.pausedFrame).toBeUndefined();
      expect(result.pausedFrameNote).toBeUndefined();
    });

    function scopesHandler(frames: unknown[], localsByFrame: Record<number, Array<{ name: string; value: string }>>) {
      return async (command: string, args?: { frameId?: number; variablesReference?: number }) => {
        switch (command) {
          case 'stackTrace':
            return { success: true, body: { stackFrames: frames } };
          case 'scopes':
            return {
              success: true,
              body: { scopes: [{ name: 'Local', variablesReference: 1000 + (args?.frameId ?? 0), expensive: false }] }
            };
          case 'variables': {
            const frameId = (args?.variablesReference ?? 0) - 1000;
            return {
              success: true,
              body: {
                variables: (localsByFrame[frameId] ?? []).map((v) => ({ ...v, type: 'string', variablesReference: 0 }))
              }
            };
          }
          default:
            return { success: true, body: {} };
        }
      };
    }

    it('anchors locals on the hidden paused frame at a breakpoint inside a dependency', async () => {
      const session = await pausedInDependency('breakpoint');
      dependencies.mockProxyManager.setDapRequestHandler(
        scopesHandler(DEPENDENCY_PAUSE, { 30: [{ name: 'req', value: 'IncomingMessage' }, { name: 'idx', value: '0' }] })
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.frame).toEqual(expect.objectContaining({ name: 'handle', line: 160 }));
      expect(result.frame?.file).toContain('router/index.js');
      expect(result.variables.map((v) => v.name)).toEqual(['req', 'idx']);
      expect(result.anchorNote).toMatch(/kept as frame 0/);

      const filtered = await sessionManager.getLocalVariables(session.id, false, ['req']);
      expect(filtered.variables.map((v) => v.name)).toEqual(['req']);
    });

    it('locals after a pause inside a synchronously called dependency come from the visible frame and point at the paused one', async () => {
      const session = await pausedInDependency('pause', { 1: SYNC_DEPENDENCY });
      dependencies.mockProxyManager.setDapRequestHandler(
        scopesHandler(SYNC_DEPENDENCY, { 40: [{ name: 'port', value: '3111' }] })
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.frame).toEqual(expect.objectContaining({ name: 'healthHandler', line: 12 }));
      expect(result.variables.map((v) => v.name)).toEqual(['port']);
      expect(result.anchorNote).toMatch(/hidden by default/);
      // Advice that fits this tool: it has no includeInternals or frameId.
      expect(result.anchorNote).toMatch(/evaluate_expression|get_scopes/);
      expect(result.anchorNote).toMatch(/frameId 30/);
      expect(result.anchorNote).not.toMatch(/includeInternals/);
    });

    it('a kept paused frame with no locals walks down and says so without contradicting itself', async () => {
      const session = await pausedInDependency('breakpoint');
      dependencies.mockProxyManager.setDapRequestHandler(
        scopesHandler(DEPENDENCY_PAUSE, { 30: [], 53: [{ name: 'port', value: '3111' }] })
      );

      const result = await sessionManager.getLocalVariables(session.id);

      expect(result.frame).toEqual(expect.objectContaining({ name: 'handleHttpCommand', line: 353 }));
      expect(result.variables.map((v) => v.name)).toEqual(['port']);
      expect(result.anchorNote).toMatch(/Paused inside an internal frame 'handle'/);
      expect(result.anchorNote).toMatch(/no local variables; showing frame #1 'handleHttpCommand'/);
      expect(result.anchorNote).toMatch(/evaluate_expression still anchors on the paused frame/);
      expect(result.anchorNote).not.toMatch(/kept as frame 0/);
    });
  });

  describe('Paused stack readiness (empty-stack hardening)', () => {
    // A PAUSED session answering stackTrace with success + zero frames is
    // (nearly always) a transient adapter race — netcoredbg does this right
    // after the post-attach pause. With ensureStackReady the agent-facing
    // path retries within a bounded window and falls back to scanning other
    // stopped threads; internal callers keep the single-shot behavior.
    const READY_FRAME = { id: 7, name: 'Program.Main', source: { path: '/work/Program.cs' }, line: 12, column: 1 };

    function setShortReadyWindow() {
      (sessionManager as unknown as { pausedStackReadyTimeoutMs: number; pausedStackReadyIntervalMs: number })
        .pausedStackReadyTimeoutMs = 400;
      (sessionManager as unknown as { pausedStackReadyIntervalMs: number })
        .pausedStackReadyIntervalMs = 25;
    }

    // Issue #1132: an empty stack on a paused thread means different things
    // under different adapters. Under Dart it is an isolate idle in an
    // `await`: no frame will appear however long the read waits, nothing is
    // in native code, and re-pausing lands idle again. The policy says what
    // it means, and whether waiting can help.
    describe('what the policy says an empty paused stack means (issue #1132)', () => {
      const IDLE = 'The isolate is idle between events.';
      const withPolicy = (framesWillNotAppear: boolean) => {
        (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => ({
          describeEmptyPausedStack: () => ({ note: IDLE, framesWillNotAppear })
        });
      };
      const emptyStack = () => {
        let stackTraceCalls = 0;
        dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
          if (command === 'stackTrace') {
            stackTraceCalls++;
            return { success: true, body: { stackFrames: [] } };
          }
          if (command === 'threads') {
            return { success: true, body: { threads: [{ id: 1, name: 'main' }] } };
          }
          return { success: true, body: {} };
        });
        return () => stackTraceCalls;
      };

      it('answers at once with the policy\'s sentence when no frame will appear', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.simulateStopped(1, 'pause');
        // A window the test would notice: 3 s is what the answer used to cost.
        (sessionManager as unknown as { pausedStackReadyTimeoutMs: number }).pausedStackReadyTimeoutMs = 3000;
        withPolicy(true);
        const calls = emptyStack();

        vi.setTimerTickMode('manual');
        const startedAt = Date.now();
        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

        expect(result.frames).toEqual([]);
        expect(result.note).toBe(IDLE);
        expect(Date.now() - startedAt).toBe(0);
        // The read that came back empty; no polling of the same thread.
        expect(calls()).toBe(1);
      });

      it('reads only a pause that way: any other stop with an empty stack waits and gets the generic sentence, as before', async () => {
        // "Idle between events" was measured on pauses. The helper's stop is
        // an entry stop, and a Dart isolate held at its start reports one
        // with no frames: it is not idle, it has not begun.
        const session = await createPausedSession(sessionManager, dependencies);
        setShortReadyWindow();
        withPolicy(true);
        const calls = emptyStack();

        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

        expect(result.frames).toEqual([]);
        expect(result.note).toMatch(/^The stopped thread reported no stack frames within 400ms/);
        expect(result.note).not.toContain(IDLE);
        expect(calls()).toBeGreaterThan(2);
      });

      it('gives a sibling one poll interval to answer, not the window: a mute one must not bring the wait back', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.simulateStopped(1, 'pause');
        (sessionManager as unknown as { pausedStackReadyTimeoutMs: number }).pausedStackReadyTimeoutMs = 3000;
        (sessionManager as unknown as { pausedStackReadyIntervalMs: number }).pausedStackReadyIntervalMs = 250;
        withPolicy(true);
        dependencies.mockProxyManager.dapRequestCalls = [];
        dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
          if (command === 'stackTrace') {
            return { success: true, body: { stackFrames: [] } };
          }
          if (command === 'threads') {
            return { success: true, body: { threads: [{ id: 1, name: 'main' }, { id: 2, name: 'worker' }] } };
          }
          return { success: true, body: {} };
        });

        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

        expect(result.note).toBe(IDLE);
        const siblingUnwinds = dependencies.mockProxyManager.dapRequestCalls
          .filter((call) => call.command === 'stackTrace' && call.args?.threadId === 2);
        expect(siblingUnwinds).toHaveLength(1);
        expect(siblingUnwinds[0].options?.timeoutMs).toBeLessThanOrEqual(250);
      });

      it('get_local_variables keeps the sentence: the reason the stack is empty is not replaced by a generic one', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.simulateStopped(1, 'pause');
        withPolicy(true);
        emptyStack();

        const result = await sessionManager.getLocalVariables(session.id);

        expect(result).toEqual({ variables: [], frame: null, scopeName: null, anchorNote: IDLE });
      });

      it('still adopts a sibling thread that has frames, without waiting', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.simulateStopped(1, 'pause');
        (sessionManager as unknown as { pausedStackReadyTimeoutMs: number }).pausedStackReadyTimeoutMs = 3000;
        withPolicy(true);
        dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number }) => {
          if (command === 'stackTrace') {
            return { success: true, body: { stackFrames: args?.threadId === 2 ? [READY_FRAME] : [] } };
          }
          if (command === 'threads') {
            return { success: true, body: { threads: [{ id: 1, name: 'main' }, { id: 2, name: 'worker' }] } };
          }
          return { success: true, body: {} };
        });

        vi.setTimerTickMode('manual');
        const startedAt = Date.now();
        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

        expect(result.frames.map((f) => f.name)).toEqual(['Program.Main']);
        expect(result.threadId).toBe(2);
        expect(Date.now() - startedAt).toBe(0);
      });

      it('waits as before when frames may still appear, and then says what the policy says', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.simulateStopped(1, 'pause');
        setShortReadyWindow();
        withPolicy(false);
        const calls = emptyStack();

        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

        expect(result.frames).toEqual([]);
        expect(result.note).toBe(IDLE);
        expect(calls()).toBeGreaterThan(2);
      });

      it('says it for a thread the caller named, too', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        dependencies.mockProxyManager.simulateStopped(1, 'pause');
        setShortReadyWindow();
        withPolicy(true);
        emptyStack();

        const result = await sessionManager.getStackTraceDetailed(session.id, 1);

        expect(result.frames).toEqual([]);
        expect(result.note).toBe(IDLE);
      });

      it('does not call an entry stop idle when the caller names its thread', async () => {
        const session = await createPausedSession(sessionManager, dependencies);
        setShortReadyWindow();
        withPolicy(true);
        emptyStack();

        const result = await sessionManager.getStackTraceDetailed(session.id, 1);

        expect(result.frames).toEqual([]);
        expect(result.note).toContain('Thread 1 (main) reported no stack frames');
        expect(result.note).not.toContain(IDLE);
      });
    });

    it('retries an empty-but-successful stack until frames appear', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      setShortReadyWindow();
      let stackTraceCalls = 0;
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'stackTrace') {
          stackTraceCalls++;
          return { success: true, body: { stackFrames: stackTraceCalls < 3 ? [] : [READY_FRAME] } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

      expect(result.frames.map(f => f.name)).toEqual(['Program.Main']);
      expect(stackTraceCalls).toBeGreaterThanOrEqual(3);
      expect(result.note).toBeUndefined();
    });

    it('falls back to another stopped thread when the current one stays frameless, and annotates', async () => {
      const session = await createPausedSession(sessionManager, dependencies); // currentThreadId = 1
      setShortReadyWindow();
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number }) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: args?.threadId === 2 ? [READY_FRAME] : [] } };
        }
        if (command === 'threads') {
          return { success: true, body: { threads: [{ id: 1, name: '' }, { id: 2, name: 'worker' }] } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

      expect(result.frames.map(f => f.name)).toEqual(['Program.Main']);
      expect(result.note).toMatch(/thread 2/);
      expect((result as unknown as { threadId?: number }).threadId).toBe(2);
      // The frame-bearing thread is adopted so scopes/evaluate anchor to it.
      expect(dependencies.mockProxyManager.getCurrentThreadId()).toBe(2);
    });

    it('prefers a policy-recognized user stack over an earlier runtime-only thread (#600)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      setShortReadyWindow();
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => ({
        filterStackFrames: (frames: Array<{ file?: string }>, includeInternals: boolean) =>
          includeInternals ? frames : frames.filter((frame) => !frame.file?.includes('/runtime/'))
      });
      const adopt = vi.spyOn(dependencies.mockProxyManager, 'setCurrentThreadId');
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number }) => {
        if (command === 'stackTrace') {
          if (args?.threadId === 2) {
            return { success: true, body: { stackFrames: [{ id: 20, name: 'runtime.wait', source: { path: '/runtime/wait.cs' }, line: 1, column: 1 }] } };
          }
          if (args?.threadId === 3) {
            return { success: true, body: { stackFrames: [{ id: 30, name: 'Program.Main', source: { path: '/work/Program.cs' }, line: 9, column: 1 }] } };
          }
          return { success: true, body: { stackFrames: [] } };
        }
        if (command === 'threads') {
          return { success: true, body: { threads: [
            { id: 1, name: 'stopped' },
            { id: 2, name: 'runtime worker' },
            // Not named main: the user-over-runtime preference, not name ordering, must pick it.
            { id: 3, name: 'program thread' }
          ] } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(
        session.id,
        undefined,
        false,
        { ensureStackReady: true }
      );

      expect(result.threadId).toBe(3);
      expect(result.frames[0].name).toBe('Program.Main');
      expect(result.note).toMatch(/switched to thread 3/);
      expect(adopt).toHaveBeenCalledTimes(1);
      expect(adopt).toHaveBeenCalledWith(3);
    });

    it('explains an explicitly requested frameless thread without adopting an alternative (issue #553)', async () => {
      const session = await createPausedSession(sessionManager, dependencies); // currentThreadId = 1
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number }) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: args?.threadId === 2 ? [READY_FRAME] : [] } };
        }
        if (command === 'threads') {
          return {
            success: true,
            body: {
              threads: [
                { id: 1, name: 'main' },
                { id: 2, name: 'Finalizer' },
                { id: 4, name: 'Signal Dispatcher' }
              ]
            }
          };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, 4);

      expect(result.frames).toEqual([]);
      expect((result as unknown as { threadId?: number }).threadId).toBe(4);
      expect(result.note).toMatch(/Thread 4 \(Signal Dispatcher\)/);
      expect(result.note).toMatch(/thread 2 \(Finalizer\)/);
      expect(dependencies.mockProxyManager.getCurrentThreadId()).toBe(1);
    });

    it('still explains an explicit frameless thread when alternatives cannot be listed', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: [] } };
        }
        if (command === 'threads') {
          throw new Error('thread enumeration unavailable');
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, 4);

      expect(result.threadId).toBe(4);
      expect(result.note).toMatch(/Thread 4 reported no stack frames/);
      expect(result.note).toMatch(/another threadId from list_threads/);
    });

    it('skips invalid thread entries and suggests an unnamed frame-bearing thread', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number }) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: args?.threadId === 2 ? [READY_FRAME] : [] } };
        }
        if (command === 'threads') {
          return {
            success: true,
            body: {
              threads: [
                { id: 4, name: 'Signal Dispatcher' },
                null,
                { id: 'invalid', name: 'invalid entry' },
                { id: 2, name: '' }
              ]
            }
          };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, 4);

      expect(result.threadId).toBe(4);
      expect(result.note).toMatch(/thread 2 has frames/);
      expect(dependencies.mockProxyManager.getCurrentThreadId()).toBe(1);
    });

    it('treats an explicit threadId of 0 as a real thread, not as "use the current one"', async () => {
      // js-debug reports its main thread as id 0; `threadId || current` used
      // to redirect that request to the current thread.
      const session = await createPausedSession(sessionManager, dependencies); // currentThreadId = 1
      const requested: number[] = [];
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: { threadId?: number }) => {
        if (command === 'stackTrace') {
          requested.push(args?.threadId as number);
          return { success: true, body: { stackFrames: args?.threadId === 0 ? [READY_FRAME] : [] } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, 0);

      expect(requested).toEqual([0]);
      expect(result.frames).toHaveLength(1);
      expect(result.threadId).toBe(0);
    });

    it('returns an honest empty result with a note when no thread reports frames', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      setShortReadyWindow();
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: [] } };
        }
        if (command === 'threads') {
          return { success: true, body: { threads: [{ id: 1, name: '' }] } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

      expect(result.frames).toEqual([]);
      expect(result.note).toMatch(/no stack frames/i);
    });

    it('does not retry or scan without ensureStackReady (internal-caller behavior unchanged)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: [] } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames).toEqual([]);
      expect(dependencies.mockProxyManager.dapRequestCalls.filter(c => c.command === 'stackTrace')).toHaveLength(1);
    });

    // Raw 'continued' events are deliberately ignored while PAUSED (the
    // stale-event guard in session-manager-core), so these tests leave the
    // paused state the way the continue/step operations do: through
    // _updateSessionState.
    function forceRunning(sessionId: string) {
      const managed = sessionManager.getSession(sessionId);
      (sessionManager as unknown as { _updateSessionState: (s: unknown, st: SessionState, w: typeof TEST_SETUP_WRITE) => void })
        ._updateSessionState(managed, SessionState.RUNNING, TEST_SETUP_WRITE);
    }

    it('rejects any PAUSED transition that has no recorded stop (#598)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      const managed = sessionManager.getSession(session.id)!;
      const updateState = () =>
        (sessionManager as unknown as {
          _updateSessionState: (s: unknown, st: SessionState, w: typeof TEST_SETUP_WRITE) => void;
        })._updateSessionState(managed, SessionState.PAUSED, TEST_SETUP_WRITE);

      expect(updateState).toThrow(/cannot enter PAUSED without lastStop/);
      expect(managed.state).not.toBe(SessionState.PAUSED);
    });

    it('stops retrying when the session leaves PAUSED mid-wait', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      setShortReadyWindow();
      let stackTraceCalls = 0;
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'stackTrace') {
          stackTraceCalls++;
          if (stackTraceCalls === 1) {
            // A continue races in between readiness polls.
            forceRunning(session.id);
          }
          return { success: true, body: { stackFrames: [] } };
        }
        return { success: true, body: {} };
      });

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, { ensureStackReady: true });

      expect(result.frames).toEqual([]);
      expect(stackTraceCalls).toBe(1);
      expect(result.note).toMatch(/paused/i);
    });

    it('annotates the not-paused empty result', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      forceRunning(session.id);

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.frames).toEqual([]);
      expect(result.note).toMatch(/not paused/i);
    });
  });

  describe('Exception Breakpoints and Stop Detail (issue #220)', () => {
    it('threads breakOnExceptions into the ProxyConfig', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.startDebugging(session.id, 'test.py', undefined, undefined, undefined, undefined, 'uncaught');
      await vi.runAllTimersAsync();

      expect(dependencies.mockProxyManager.startCalls).toHaveLength(1);
      expect(dependencies.mockProxyManager.startCalls[0].breakOnExceptions).toBe('uncaught');
    });

    it("applies the policy launch default 'uncaught' to the ProxyConfig when not requested (issue #244)", async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      expect(dependencies.mockProxyManager.startCalls[0].breakOnExceptions).toBe('uncaught');
      expect(sessionManager.getSession(session.id)?.run.effectiveBreakOnExceptions).toBe('uncaught');
    });

    it("user-provided 'none' wins over the policy launch default (issue #244)", async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.startDebugging(session.id, 'test.py', undefined, undefined, undefined, undefined, 'none');
      await vi.runAllTimersAsync();

      expect(dependencies.mockProxyManager.startCalls[0].breakOnExceptions).toBe('none');
      expect(sessionManager.getSession(session.id)?.run.effectiveBreakOnExceptions).toBe('none');
    });

    it("user-provided 'all' wins over the policy launch default (issue #244)", async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.startDebugging(session.id, 'test.py', undefined, undefined, undefined, undefined, 'all');
      await vi.runAllTimersAsync();

      expect(dependencies.mockProxyManager.startCalls[0].breakOnExceptions).toBe('all');
    });

    it('applies no default to attach-shaped launch args (issue #244)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });

      await sessionManager.startDebugging(
        session.id,
        'attach://remote',
        undefined,
        { request: 'attach', __attachMode: true } as never,
        undefined,
        undefined,
        undefined
      );
      await vi.runAllTimersAsync();

      expect(dependencies.mockProxyManager.startCalls[0].breakOnExceptions).toBeUndefined();
      expect(sessionManager.getSession(session.id)?.run.effectiveBreakOnExceptions).toBeUndefined();
    });

    it('applies no default to languages without one (ruby, issue #244)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.RUBY,
        executablePath: 'ruby'
      });

      await sessionManager.startDebugging(session.id, 'test.rb');
      await vi.runAllTimersAsync();

      expect(dependencies.mockProxyManager.startCalls[0].breakOnExceptions).toBeUndefined();
      expect(sessionManager.getSession(session.id)?.run.effectiveBreakOnExceptions).toBeUndefined();
    });

    // Issue #1032: the verdict on whether an uncaught exception will stop the
    // program is recorded beside the filter ids the mode armed, read from the
    // policy's own table — the mode name alone said "yes" for a Ruby launch
    // that arms nothing (rdbg has no uncaught-only filter).
    it('records the exception arming: a ruby launch with no mode arms nothing, and the filter is unavailable', async () => {
      const session = await sessionManager.createSession({ language: DebugLanguage.RUBY, executablePath: 'ruby' });

      await sessionManager.startDebugging(session.id, 'test.rb');
      await vi.runAllTimersAsync();

      expect(sessionManager.getSession(session.id)?.run.launchExceptionFilters).toEqual({
        ids: [], beyondMode: [], noUncaughtStop: 'unavailable'
      });
    });

    it("warns on an explicit 'uncaught' the adapter cannot arm, naming the mode it can (ruby, issue #1032)", async () => {
      const session = await sessionManager.createSession({ language: DebugLanguage.RUBY, executablePath: 'ruby' });

      const result = await sessionManager.startDebugging(session.id, 'test.rb', undefined, undefined, undefined, undefined, 'uncaught');
      await vi.runAllTimersAsync();

      expect(sessionManager.getSession(session.id)?.run.launchExceptionFilters).toEqual({
        ids: [], beyondMode: [], noUncaughtStop: 'unavailable'
      });
      expect(result.data?.warning).toMatch(/breakOnExceptions 'uncaught' arms no exception filter on the ruby adapter/);
      expect(result.data?.warning).toMatch(/'all'/);
    });

    it("records the 'uncaught' default as armed on an adapter that has the filter, with no warning (mock)", async () => {
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });

      const result = await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      expect(sessionManager.getSession(session.id)?.run.launchExceptionFilters).toEqual({
        ids: ['uncaught'], beyondMode: [], noUncaughtStop: undefined
      });
      expect(result.data?.warning ?? '').not.toMatch(/arms no exception filter/);
    });

    it("records 'none' as opted out, and an attach-shaped launch with no mode as not requested (issue #1032)", async () => {
      const optedOut = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      await sessionManager.startDebugging(optedOut.id, 'test.py', undefined, undefined, undefined, undefined, 'none');
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(optedOut.id)?.run.launchExceptionFilters?.noUncaughtStop).toBe('opted-out');

      const attachShaped = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      await sessionManager.startDebugging(
        attachShaped.id, 'attach://remote', undefined, { request: 'attach', __attachMode: true } as never
      );
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(attachShaped.id)?.run.launchExceptionFilters?.noUncaughtStop).toBe('not-requested');
    });

    it('records description and text from the stopped event body on lastStop', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'ZeroDivisionError',
        text: 'division by zero'
      });

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.lastStop).toMatchObject({
        reason: 'exception',
        threadId: 1,
        description: 'ZeroDivisionError',
        text: 'division by zero'
      });
      expect(managedSession?.state).toBe(SessionState.PAUSED);
    });

    it('handles a stopped event without a body (lastStop has no detail fields)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.lastStop?.reason).toBe('breakpoint');
      expect(managedSession?.lastStop?.description).toBeUndefined();
      expect(managedSession?.lastStop?.text).toBeUndefined();
    });

    it('records the debuggee exit code from the exited event', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateExited(1);

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.exitCode).toBe(1);
      expect(managedSession?.state).toBe(SessionState.STOPPED);

      // Projection includes the exit code
      const infos = sessionManager.getAllSessions();
      const info = infos.find(s => s.id === session.id);
      expect(info?.exitCode).toBe(1);
    });

    it('leaves exitCode undefined when the exited event has no code', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateExited(undefined);

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.exitCode).toBeUndefined();
      expect(managedSession?.state).toBe(SessionState.STOPPED);
    });
  });

  describe('Stop-reason normalization (policy hook)', () => {
    async function createPausedRustSession() {
      const session = await sessionManager.createSession({
        language: DebugLanguage.RUST,
        executablePath: 'cargo'
      });

      await sessionManager.startDebugging(session.id, 'test.rs');
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.simulateStopped(1, 'entry');
      dependencies.mockProxyManager.dapRequestCalls = [];

      return session;
    }

    it('normalizes a CodeLLDB SIGSTOP exception stop to pause and keeps the raw reason', async () => {
      const session = await createPausedRustSession();

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'signal SIGSTOP'
      });

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.lastStop?.reason).toBe('pause');
      expect(managedSession?.lastStop?.rawReason).toBe('exception');
      expect(managedSession?.state).toBe(SessionState.PAUSED);
      expect(managedSession?.pauseIntent).toBeUndefined();
    });

    it('normalizes the Windows break-in pause (0x80000003) while a pause is pending (issue #275)', async () => {
      const session = await createPausedRustSession();
      const managed = sessionManager.getSession(session.id)!;
      managed.pauseIntent = {
        generation: managed.proxyGeneration ?? 0,
        source: 'user',
        armedAt: Date.now()
      };

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'Exception 0x80000003 encountered at address 0x7ffe8b4dd7bd'
      });

      expect(managed.lastStop?.reason).toBe('pause');
      expect(managed.lastStop?.rawReason).toBe('exception');
      expect(managed.pauseIntent).toBeUndefined();
    });

    it('normalizes any CodeLLDB exception raised by a requested attach pause (#597)', async () => {
      const session = await createPausedRustSession();
      const managed = sessionManager.getSession(session.id)!;
      managed.pauseIntent = {
        generation: managed.proxyGeneration ?? 0,
        source: 'attach',
        armedAt: Date.now()
      };

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'platform-specific debugger interrupt'
      });

      expect(managed.lastStop?.reason).toBe('pause');
      expect(managed.lastStop?.rawReason).toBe('exception');
      expect(managed.pauseIntent).toBeUndefined();
    });

    // Measured (Windows 11, CodeLLDB 1.11.8, examples/cpp/pause_test.cpp): the
    // stopped event of a default cpp attach is {allThreadsStopped, description:
    // "Exception 0x80000003 encountered at address 0x7ff9…", reason:
    // "exception", threadId} and arrives before the attach response, with no
    // pause intent armed (issue #817).
    it("normalizes the break-in of a cpp attach's own initial stop to pause and keeps the raw reason (issue #817)", async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.CPP,
        executablePath: 'lldb'
      });
      // The stop lands while the attach is still in flight (the mock emits no
      // stop of its own for an attach-shaped start, and the cpp policy is ready
      // only on a pause), the way CodeLLDB's does.
      const attaching = sessionManager.startDebugging(
        session.id,
        'attach://remote',
        undefined,
        { request: 'attach', __attachMode: true, stopOnEntry: undefined } as never
      );
      await vi.advanceTimersByTimeAsync(10);
      const description = 'Exception 0x80000003 encountered at address 0x7ff958103ab0';
      dependencies.mockProxyManager.simulateStopped(20764, 'exception', {
        reason: 'exception',
        threadId: 20764,
        allThreadsStopped: true,
        description
      });
      const result = await attaching;
      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.PAUSED);

      const managed = sessionManager.getSession(session.id)!;
      expect(managed.state).toBe(SessionState.PAUSED);
      expect(managed.lastStop?.reason).toBe('pause');
      expect(managed.lastStop?.rawReason).toBe('exception');
      expect(managed.lastStop?.description).toBe(description);
      expect(managed.lastStop?.threadId).toBe(20764);
    });

    it('leaves a real rust exception stop unnormalized (no rawReason)', async () => {
      const session = await createPausedRustSession();

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'signal SIGSEGV'
      });

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.lastStop?.reason).toBe('exception');
      expect(managedSession?.lastStop?.rawReason).toBeUndefined();
    });

    it('does not request exceptionInfo for a stop normalized to pause', async () => {
      const session = await createPausedRustSession();
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', {
        supportsExceptionInfoRequest: true
      });

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'signal SIGSTOP'
      });
      await vi.runAllTimersAsync();

      const exceptionInfoCalls = dependencies.mockProxyManager.dapRequestCalls
        .filter(c => c.command === 'exceptionInfo');
      expect(exceptionInfoCalls).toHaveLength(0);
      expect(sessionManager.getSession(session.id)?.lastStop?.reason).toBe('pause');
    });

    it('does not affect adapters without a normalizer (mock)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'signal SIGSTOP'
      });

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.lastStop?.reason).toBe('exception');
      expect(managedSession?.lastStop?.rawReason).toBeUndefined();
    });

    // Issue #260: CodeLLDB delivers rust_panic filter hits as internal
    // breakpoint stops. The session manager passes the known user-breakpoint
    // adapter ids to the policy so it can tell those apart.
    describe('rust panic breakpoint stops (issue #260)', () => {
      function respondToSetBreakpointsWithIds(startId: number) {
        dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
          if (command === 'setBreakpoints') {
            const typedArgs = args as { breakpoints?: Array<{ line: number }> } | undefined;
            return {
              success: true,
              body: {
                breakpoints: typedArgs?.breakpoints?.map((bp, i) => ({
                  id: startId + i,
                  verified: true,
                  line: bp.line
                })) ?? []
              }
            };
          }
          return { success: true };
        });
      }

      it('normalizes a panic breakpoint stop (no user breakpoints) to exception', async () => {
        const session = await createPausedRustSession();

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
          reason: 'breakpoint',
          threadId: 1,
          allThreadsStopped: true,
          hitBreakpointIds: [1]
        });

        const managedSession = sessionManager.getSession(session.id);
        expect(managedSession?.lastStop?.reason).toBe('exception');
        expect(managedSession?.lastStop?.rawReason).toBe('breakpoint');
        expect(managedSession?.state).toBe(SessionState.PAUSED);
      });

      it('keeps a stop matching a user breakpoint adapter id as breakpoint', async () => {
        const session = await createPausedRustSession();
        respondToSetBreakpointsWithIds(1);
        await sessionManager.setBreakpoint(session.id, { file: 'main.rs', line: 17 });

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
          reason: 'breakpoint',
          threadId: 1,
          allThreadsStopped: true,
          hitBreakpointIds: [1]
        });

        const managedSession = sessionManager.getSession(session.id);
        expect(managedSession?.lastStop?.reason).toBe('breakpoint');
        expect(managedSession?.lastStop?.rawReason).toBeUndefined();
      });

      it('normalizes a panic stop whose id is disjoint from user breakpoints', async () => {
        const session = await createPausedRustSession();
        respondToSetBreakpointsWithIds(1);
        await sessionManager.setBreakpoint(session.id, { file: 'main.rs', line: 17 });

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
          reason: 'breakpoint',
          threadId: 1,
          allThreadsStopped: true,
          hitBreakpointIds: [2]
        });

        const managedSession = sessionManager.getSession(session.id);
        expect(managedSession?.lastStop?.reason).toBe('exception');
        expect(managedSession?.lastStop?.rawReason).toBe('breakpoint');
      });

      it('does not request exceptionInfo for a normalized panic stop', async () => {
        // CodeLLDB treats the stop as a breakpoint stop, so its exceptionInfo
        // answer is about the internal breakpoint ("Breakpoint"/"breakpoint
        // 1.1", confirmed live) — misleading, not enriching. Enrichment stays
        // gated on the adapter itself reporting reason 'exception'.
        const session = await createPausedRustSession();
        dependencies.mockProxyManager.simulateEvent('adapter-capabilities', {
          supportsExceptionInfoRequest: true
        });

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
          reason: 'breakpoint',
          threadId: 1,
          allThreadsStopped: true,
          hitBreakpointIds: [1]
        });
        await vi.runAllTimersAsync();

        const exceptionInfoCalls = dependencies.mockProxyManager.dapRequestCalls
          .filter(c => c.command === 'exceptionInfo');
        expect(exceptionInfoCalls).toHaveLength(0);
        expect(sessionManager.getSession(session.id)?.lastStop?.reason).toBe('exception');
      });

      it('does not normalize when a user breakpoint lacks an adapter id', async () => {
        const session = await createPausedRustSession();
        // Default mock setBreakpoints response carries no ids -> bookkeeping
        // incomplete -> the disjoint inference must be disabled.
        await sessionManager.setBreakpoint(session.id, { file: 'main.rs', line: 17 });

        dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
          reason: 'breakpoint',
          threadId: 1,
          allThreadsStopped: true,
          hitBreakpointIds: [2]
        });

        const managedSession = sessionManager.getSession(session.id);
        expect(managedSession?.lastStop?.reason).toBe('breakpoint');
        expect(managedSession?.lastStop?.rawReason).toBeUndefined();
      });
    });
  });

  describe('Adapter Capabilities and exceptionInfo Enrichment (issue #243)', () => {
    const capsWithExceptionInfo = {
      supportsExceptionInfoRequest: true,
      exceptionBreakpointFilters: [
        { filter: 'uncaught', label: 'Uncaught Exceptions' },
        { filter: 'all', label: 'All Exceptions' }
      ]
    };

    function exceptionInfoCalls() {
      return dependencies.mockProxyManager.dapRequestCalls.filter(c => c.command === 'exceptionInfo');
    }

    it('stores adapter capabilities from the adapter-capabilities event', async () => {
      const session = await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);

      expect(sessionManager.getSession(session.id)?.adapterCapabilities).toEqual(capsWithExceptionInfo);
    });

    it('annotates stored logpoints when live capabilities do not advertise logpoint support (issue #235)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      const { breakpoint: bp } = await sessionManager.setBreakpoint(
        session.id, { file: 'test.py', line: 20, logMessage: 'x is {x}' }
      );

      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', { supportsLogPoints: false });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.id).toBe(bp.id);
      expect(stored.message).toMatch(/logpoint/i);
    });

    it('leaves logpoints unannotated when live capabilities advertise support', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      await sessionManager.setBreakpoint(
        session.id, { file: 'test.py', line: 20, logMessage: 'x is {x}' }
      );

      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', { supportsLogPoints: true });

      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.message).toBeUndefined();
    });

    it('requests exceptionInfo on exception stops and merges the result into lastStop', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);
      dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
        if (command === 'exceptionInfo') {
          return {
            success: true,
            body: {
              exceptionId: 'MockError',
              breakMode: 'unhandled',
              description: 'Mock uncaught exception',
              details: { message: 'Mock uncaught exception', typeName: 'MockError' }
            }
          };
        }
        return { success: true };
      });

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'MockError'
      });
      await vi.runAllTimersAsync();

      expect(exceptionInfoCalls()).toHaveLength(1);
      expect(exceptionInfoCalls()[0].args).toEqual({ threadId: 1 });

      const lastStop = sessionManager.getSession(session.id)?.lastStop;
      expect(lastStop?.exceptionInfo).toEqual({
        exceptionId: 'MockError',
        breakMode: 'unhandled',
        description: 'Mock uncaught exception',
        details: { message: 'Mock uncaught exception', typeName: 'MockError' }
      });
    });

    /**
     * pydevd decorates the exception name it reports at a user-unhandled stop:
     * "AssertionError       (note: full exception trace is shown but execution is
     * paused at: test_x)" — in the stopped event's `text` and in exceptionInfo's
     * `exceptionId` and `details.typeName` alike. The snapshot composer already
     * strips it through the policy's normalizeExceptionText; the stored
     * record did not, so wait_for_stop, list_debug_sessions and get_stack_trace
     * answered with the note inside the type name (issue #1047). The stop
     * handler reads policy through the store's selectPolicy, so the hook is
     * patched there.
     */
    const PYDEVD_NOTE = '       (note: full exception trace is shown but execution is paused at: test_assert_fails)';
    function withPythonExceptionNames(manager: SessionManager): void {
      const store = (manager as unknown as { sessionStore: { selectPolicy: (language: string) => AdapterPolicy } }).sessionStore;
      const original = store.selectPolicy.bind(store);
      vi.spyOn(store, 'selectPolicy').mockImplementation((language: string) => ({
        ...original(language),
        normalizeExceptionText: PythonAdapterPolicy.normalizeExceptionText
      }));
    }

    /**
     * pydevd marks the frame execution is paused in with " (Current frame)" in
     * the traceback text too (`details.stackTrace`), not only in the frame's
     * name (issue #1143); a chained exception is one more block of the same
     * text. The stored record is the one every reader answers from
     * (list_debug_sessions, wait_for_stop, the redacted copy), so it is cleaned
     * there (issue #1296).
     */
    const MARKED_TRACE =
      '  File "/proj/tests/test_billing.py", line 7, in days_in (Current frame)\n' +
      '    return DAYS[month]\n' +
      'KeyError: 13\n' +
      '\nThe above exception was the direct cause of the following exception:\n\n' +
      '  File "/proj/tests/test_billing.py", line 16, in test_assert_fails (Current frame)\n' +
      '    assert days_in(13) == 31, "bad month (Current frame)"\n' +
      'AssertionError: bad month (Current frame)\n';
    function answerExceptionInfoWith(stackTrace: string): void {
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);
      dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
        if (command === 'exceptionInfo') {
          return {
            success: true,
            body: {
              exceptionId: 'AssertionError',
              breakMode: 'always',
              description: 'bad month (Current frame)',
              details: { message: 'bad month (Current frame)', typeName: 'AssertionError', stackTrace }
            }
          };
        }
        return { success: true };
      });
    }

    it("stores the traceback text without pydevd's (Current frame) marker, in every chained block (issue #1296)", async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      withPythonExceptionNames(sessionManager);
      answerExceptionInfoWith(MARKED_TRACE);

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'bad month (Current frame)',
        text: 'AssertionError'
      });
      await vi.runAllTimersAsync();

      const lastStop = sessionManager.getSession(session.id)?.lastStop;
      expect(lastStop?.description).toBe('bad month (Current frame)');
      expect(lastStop?.exceptionInfo).toEqual({
        exceptionId: 'AssertionError',
        breakMode: 'always',
        description: 'bad month (Current frame)',
        details: {
          message: 'bad month (Current frame)',
          typeName: 'AssertionError',
          stackTrace:
            '  File "/proj/tests/test_billing.py", line 7, in days_in\n' +
            '    return DAYS[month]\n' +
            'KeyError: 13\n' +
            '\nThe above exception was the direct cause of the following exception:\n\n' +
            '  File "/proj/tests/test_billing.py", line 16, in test_assert_fails\n' +
            '    assert days_in(13) == 31, "bad month (Current frame)"\n' +
            'AssertionError: bad month (Current frame)\n'
        }
      });
    });

    it('keeps the exception id and message when the adapter sends a traceback that is not text', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      withPythonExceptionNames(sessionManager);
      answerExceptionInfoWith(42 as unknown as string);

      dependencies.mockProxyManager.simulateStopped(1, 'exception', { reason: 'exception', threadId: 1 });
      await vi.runAllTimersAsync();

      expect(sessionManager.getSession(session.id)?.lastStop?.exceptionInfo).toEqual({
        exceptionId: 'AssertionError',
        breakMode: 'always',
        description: 'bad month (Current frame)',
        details: { message: 'bad month (Current frame)', typeName: 'AssertionError', stackTrace: 42 }
      });
    });

    it("keeps another adapter's traceback text as it reported it", async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      answerExceptionInfoWith(MARKED_TRACE);

      dependencies.mockProxyManager.simulateStopped(1, 'exception', { reason: 'exception', threadId: 1 });
      await vi.runAllTimersAsync();

      expect(sessionManager.getSession(session.id)?.lastStop?.exceptionInfo?.details?.stackTrace).toBe(MARKED_TRACE);
    });

    it("stores the exception name without pydevd's paused-at note, in the stop record and the merged exceptionInfo (issue #1047)", async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      withPythonExceptionNames(sessionManager);
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);
      dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
        if (command === 'exceptionInfo') {
          return {
            success: true,
            body: {
              exceptionId: `AssertionError${PYDEVD_NOTE}`,
              breakMode: 'always',
              description: 'assert 20.0 == 21.0',
              details: { message: 'assert 20.0 == 21.0', typeName: `AssertionError${PYDEVD_NOTE}`, stackTrace: 'File "test_x.py", line 3' }
            }
          };
        }
        return { success: true };
      });

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'assert 20.0 == 21.0',
        text: `AssertionError${PYDEVD_NOTE}`
      });
      await vi.runAllTimersAsync();

      const lastStop = sessionManager.getSession(session.id)?.lastStop;
      expect(lastStop?.text).toBe('AssertionError');
      expect(lastStop?.description).toBe('assert 20.0 == 21.0');
      expect(lastStop?.exceptionInfo).toEqual({
        exceptionId: 'AssertionError',
        breakMode: 'always',
        description: 'assert 20.0 == 21.0',
        details: { message: 'assert 20.0 == 21.0', typeName: 'AssertionError', stackTrace: 'File "test_x.py", line 3' }
      });
    });

    it('leaves a non-exception stop\'s words alone even when the policy has the hook', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      withPythonExceptionNames(sessionManager);

      dependencies.mockProxyManager.simulateStopped(1, 'pause', {
        reason: 'pause',
        threadId: 1,
        description: `paused by request${PYDEVD_NOTE}`
      });
      await vi.runAllTimersAsync();

      expect(sessionManager.getSession(session.id)?.lastStop?.description).toBe(`paused by request${PYDEVD_NOTE}`);
    });

    it('does not request exceptionInfo when the adapter lacks the capability', async () => {
      await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', {
        supportsExceptionInfoRequest: false
      });

      dependencies.mockProxyManager.simulateStopped(1, 'exception');
      await vi.runAllTimersAsync();

      expect(exceptionInfoCalls()).toHaveLength(0);
    });

    it('does not request exceptionInfo when no capabilities were captured', async () => {
      await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateStopped(1, 'exception');
      await vi.runAllTimersAsync();

      expect(exceptionInfoCalls()).toHaveLength(0);
    });

    it('does not request exceptionInfo when the stop has no threadId', async () => {
      await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);

      dependencies.mockProxyManager.simulateEvent('stopped', undefined, 'exception', undefined);
      await vi.runAllTimersAsync();

      expect(exceptionInfoCalls()).toHaveLength(0);
    });

    it('swallows exceptionInfo failures and leaves lastStop intact', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);
      dependencies.mockProxyManager.shouldFailDapRequests = true;

      dependencies.mockProxyManager.simulateStopped(1, 'exception', {
        reason: 'exception',
        threadId: 1,
        description: 'MockError'
      });
      await vi.runAllTimersAsync();

      const managedSession = sessionManager.getSession(session.id);
      expect(managedSession?.state).toBe(SessionState.PAUSED);
      expect(managedSession?.lastStop?.reason).toBe('exception');
      expect(managedSession?.lastStop?.exceptionInfo).toBeUndefined();
    });

    it('does not merge a late exceptionInfo response onto a newer stop (stale-guard)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);

      let releaseExceptionInfo: (() => void) | undefined;
      dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
        if (command === 'exceptionInfo') {
          await new Promise<void>((resolve) => {
            releaseExceptionInfo = resolve;
          });
          return {
            success: true,
            body: { exceptionId: 'StaleError', breakMode: 'unhandled' }
          };
        }
        return { success: true };
      });

      dependencies.mockProxyManager.simulateStopped(1, 'exception');
      // A newer stop replaces lastStop while exceptionInfo is still in flight
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
      releaseExceptionInfo?.();
      await vi.runAllTimersAsync();

      const lastStop = sessionManager.getSession(session.id)?.lastStop;
      expect(lastStop?.reason).toBe('breakpoint');
      expect(lastStop?.exceptionInfo).toBeUndefined();
    });

    it('warns when the policy filter table declares IDs the adapter does not advertise', async () => {
      await createPausedSession(sessionManager, dependencies);

      // Mock policy declares uncaught: ['uncaught'] and all: ['all'];
      // advertise only 'uncaught' so 'all' is drift.
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', {
        exceptionBreakpointFilters: [{ filter: 'uncaught', label: 'Uncaught Exceptions' }]
      });

      expect(dependencies.mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Exception filter drift')
      );
      expect(dependencies.mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('all')
      );
    });

    it('does not warn when the adapter advertises every declared filter', async () => {
      await createPausedSession(sessionManager, dependencies);

      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);

      const warnCalls = vi.mocked(dependencies.mockLogger.warn).mock.calls
        .filter((call: unknown[]) => typeof call[0] === 'string' && (call[0] as string).includes('filter'));
      expect(warnCalls).toHaveLength(0);
    });

    it('exposes capabilities-driven enrichment through getAllSessions lastStop projection', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      dependencies.mockProxyManager.simulateEvent('adapter-capabilities', capsWithExceptionInfo);
      dependencies.mockProxyManager.setDapRequestHandler(async (command) =>
        command === 'exceptionInfo'
          ? { success: true, body: { exceptionId: 'MockError', breakMode: 'unhandled' } }
          : { success: true }
      );

      dependencies.mockProxyManager.simulateStopped(1, 'exception');
      await vi.runAllTimersAsync();

      const info = sessionManager.getAllSessions().find(s => s.id === session.id);
      expect(info?.lastStop?.exceptionInfo?.exceptionId).toBe('MockError');
    });
  });

  describe('stop-reason normalization context (issue #302)', () => {
    // The context handed to policy.normalizeStopReason: id sets are present
    // only when the respective bookkeeping is complete; counts always are.
    function installPolicySpy() {
      const normalizeStopReason = vi.fn().mockReturnValue(undefined);
      overridePolicy(sessionManager, { normalizeStopReason });
      return normalizeStopReason;
    }

    it('passes the line+function union, fn-bp set, and counts when bookkeeping is complete', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      const managed = sessionManager.getSession(session.id)!;
      managed.breakpoints.set('b1', { id: 'b1', file: '/a.rs', line: 3, verified: true, adapterId: 1 });
      managed.functionBreakpoints.set('f1', { id: 'f1', functionName: 'main', verified: true, adapterId: 5 });

      const normalizeStopReason = installPolicySpy();
      normalizeStopReason.mockReturnValue('function breakpoint');
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
        reason: 'breakpoint',
        threadId: 1,
        hitBreakpointIds: [5]
      });

      expect(normalizeStopReason).toHaveBeenCalledWith(
        'breakpoint',
        expect.objectContaining({ hitBreakpointIds: [5] }),
        // The #798 mode facts ride along with the id sets this pins.
        expect.objectContaining({
          pausePending: false,
          sessionMode: 'launch',
          firstStop: expect.any(Boolean),
          stopOnEntry: expect.any(Boolean),
          userBreakpointIds: new Set([1, 5]),
          functionBreakpointIds: new Set([5]),
          lineBreakpointCount: 1,
          functionBreakpointCount: 1
        })
      );
      expect(managed.lastStop?.reason).toBe('function breakpoint');
      expect(managed.lastStop?.rawReason).toBe('breakpoint');
    });

    it('omits both id sets when a line breakpoint lacks an adapterId', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      const managed = sessionManager.getSession(session.id)!;
      managed.breakpoints.set('b1', { id: 'b1', file: '/a.rs', line: 3, verified: false });
      managed.functionBreakpoints.set('f1', { id: 'f1', functionName: 'main', verified: true, adapterId: 5 });

      const normalizeStopReason = installPolicySpy();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
        reason: 'breakpoint',
        threadId: 1
      });

      expect(normalizeStopReason).toHaveBeenCalledWith(
        'breakpoint',
        expect.anything(),
        // The #798 mode facts ride along with the id sets this pins.
        expect.objectContaining({
          pausePending: false,
          sessionMode: 'launch',
          firstStop: expect.any(Boolean),
          stopOnEntry: expect.any(Boolean),
          userBreakpointIds: undefined,
          functionBreakpointIds: new Set([5]),
          lineBreakpointCount: 1,
          functionBreakpointCount: 1
        })
      );
    });

    it('omits the union and the fn-bp set when a function breakpoint lacks an adapterId', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      const managed = sessionManager.getSession(session.id)!;
      managed.breakpoints.set('b1', { id: 'b1', file: '/a.rs', line: 3, verified: true, adapterId: 1 });
      managed.functionBreakpoints.set('f1', { id: 'f1', functionName: 'main', verified: false });

      const normalizeStopReason = installPolicySpy();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', {
        reason: 'breakpoint',
        threadId: 1
      });

      expect(normalizeStopReason).toHaveBeenCalledWith(
        'breakpoint',
        expect.anything(),
        // The #798 mode facts ride along with the id sets this pins.
        expect.objectContaining({
          pausePending: false,
          sessionMode: 'launch',
          firstStop: expect.any(Boolean),
          stopOnEntry: expect.any(Boolean),
          userBreakpointIds: undefined,
          functionBreakpointIds: undefined,
          lineBreakpointCount: 1,
          functionBreakpointCount: 1
        })
      );
    });

    // An attach reads stopOnEntry the way the attach controller and CodeLLDB
    // do — "stop unless told not to" (issue #817). A default attach reaches the
    // core as `stopOnEntry: undefined` (the launch default false is spread
    // first, the caller's undefined key over it), which a launch-style
    // `=== true` reading turned into false.
    it("reports an attach's stopOnEntry as true unless the caller opted out (issue #817)", async () => {
      const normalizeStopReason = installPolicySpy();
      const attachContext = async (stopOnEntry: boolean | undefined) => {
        const session = await sessionManager.createSession({
          language: DebugLanguage.MOCK,
          executablePath: 'python'
        });
        await sessionManager.startDebugging(
          session.id,
          'attach://remote',
          undefined,
          { request: 'attach', __attachMode: true, stopOnEntry } as never
        );
        await vi.runAllTimersAsync();
        dependencies.mockProxyManager.simulateStopped(1, 'exception', {
          reason: 'exception',
          threadId: 1,
          description: 'Exception 0x80000003 encountered at address 0x7ff958103ab0'
        });
        return normalizeStopReason.mock.calls.at(-1)![2];
      };

      expect(await attachContext(undefined)).toMatchObject({ sessionMode: 'attach', firstStop: true, stopOnEntry: true });
      expect(await attachContext(false)).toMatchObject({ sessionMode: 'attach', firstStop: true, stopOnEntry: false });
      // The mock proxy simulates an entry stop of its own for an explicit
      // stopOnEntry: true, so the simulated break-in is that session's second stop.
      expect(await attachContext(true)).toMatchObject({ sessionMode: 'attach', firstStop: false, stopOnEntry: true });
    });

    it("reports a launch's stopOnEntry as true only when the caller asked for one", async () => {
      const normalizeStopReason = installPolicySpy();
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.startDebugging(session.id, 'test.py', undefined, { stopOnEntry: undefined } as never);
      await vi.runAllTimersAsync();
      dependencies.mockProxyManager.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });

      expect(normalizeStopReason.mock.calls.at(-1)![2]).toMatchObject({ sessionMode: 'launch', stopOnEntry: false });
    });

    it('reports a condition read failure inside the launch hold', async () => {
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      const description = 'COBOL breakpoint condition failed: WS-NUM: invalid digit';
      const proxy = dependencies.mockProxyManager;
      const emit = proxy.emit.bind(proxy);
      vi.spyOn(proxy, 'emit').mockImplementation((event, ...args) => event === 'stopped'
        ? emit(event, 1, 'breakpoint', { reason: 'breakpoint', threadId: 1, description })
        : emit(event, ...args));
      const result = await sessionManager.startDebugging(session.id, 'test.py', undefined, { stopOnEntry: true } as never);
      expect(result.data).toMatchObject({ reason: 'breakpoint', message: expect.stringContaining(description) });
    });

    it('warns at launch about unbound function breakpoints on eager adapters (#308)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'main' });

      const result = await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      // The mock's default DAP response carries no breakpoints body, so the
      // re-sync leaves the fn bp unverified — the eager-policy warning fires.
      const warning = (result.data as { warning?: string } | undefined)?.warning;
      expect(warning).toMatch(/not bound at launch/);
      expect(warning).toContain('will bind only if code defining it is loaded later');
      expect(warning).toMatch(/if it never binds, check the symbol name/i);
      expect(warning).not.toContain('will not stop there');
      expect(warning).toContain("'main'");
    });

    it('suppresses the launch warning for bind-late policies (#308)', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'main' });

      overridePolicy(sessionManager, { functionBreakpointsBindLate: true });

      const result = await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      expect((result.data as { warning?: string } | undefined)?.warning).toBeUndefined();
    });

    it('does not warn when the adapter verifies the function breakpoint', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.MOCK,
        executablePath: 'python'
      });
      await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'main' });
      dependencies.mockProxyManager.setDapRequestHandler(async (command) =>
        command === 'setFunctionBreakpoints'
          ? { success: true, body: { breakpoints: [{ id: 3, verified: true }] } }
          : { success: true }
      );

      const result = await sessionManager.startDebugging(session.id, 'test.py');
      await vi.runAllTimersAsync();

      expect((result.data as { warning?: string } | undefined)?.warning).toBeUndefined();
    });

    it('stamps never-bound function breakpoints and writes an output warning at exit (#308)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      const managed = sessionManager.getSession(session.id)!;
      managed.functionBreakpoints.set('f1', { id: 'f1', functionName: 'main', verified: false });
      managed.functionBreakpoints.set('f2', { id: 'f2', functionName: 'main.main', verified: true });

      const captured: unknown[] = [];
      sessionManager.on('output-captured', (_sid: string, entry: unknown) => captured.push(entry));

      dependencies.mockProxyManager.simulateEvent('exited', 0);
      await vi.runAllTimersAsync();

      const stamped = managed.functionBreakpoints.get('f1')!;
      expect(stamped.message).toMatch(/Never bound during this run/);
      expect(stamped.message).toContain("'main'");
      // The verified one stays untouched.
      expect(managed.functionBreakpoints.get('f2')!.message).toBeUndefined();

      const entries = managed.outputBuffer!.read(0, 10).entries;
      const warningEntry = entries.find(e => e.output.includes('never bound during this run'));
      expect(warningEntry).toBeDefined();
      expect(warningEntry!.category).toBe('console');
      expect(captured.length).toBeGreaterThan(0);

      // Idempotent: a second terminal signal must not stamp or emit again.
      const before = managed.outputBuffer!.read(0, 20).entries.length;
      (sessionManager as unknown as { noteUnboundFunctionBreakpoints: (s: unknown) => void })
        .noteUnboundFunctionBreakpoints(managed);
      expect(managed.outputBuffer!.read(0, 20).entries.length).toBe(before);
    });

    it('keeps the CodeLLDB function id through a zero startup echo and resolves by id (#1514)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      overridePolicy(sessionManager, CppAdapterPolicy);
      const functions = sessionManager.getSession(session.id)!.functionBreakpoints;
      functions.set('f', { id: 'f', functionName: 'tick', verified: false });
      dependencies.mockProxyManager.simulateEvent('function-breakpoints-synced', [
        { name: 'tick', id: 7, verified: true, message: 'Resolved locations: 0' }
      ]);
      expect(functions.get('f')).toMatchObject({ verified: false, adapterId: 7, message: 'Resolved locations: 0' });
      dependencies.mockProxyManager.simulateEvent('breakpoint', {
        reason: 'changed', breakpoint: { id: 7, verified: true, message: 'Resolved locations: 1' }
      });
      expect(functions.get('f')).toMatchObject({ verified: true, message: 'Resolved locations: 1' });
    });

    it('stamps adapter ids from the pre-launch function-breakpoints-synced event', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      const managed = sessionManager.getSession(session.id)!;
      managed.functionBreakpoints.set('f1', { id: 'f1', functionName: 'main', verified: false });
      managed.functionBreakpoints.set('f2', { id: 'f2', functionName: 'main', verified: false });

      dependencies.mockProxyManager.simulateEvent('function-breakpoints-synced', [
        { name: 'main', verified: true, id: 7, line: 3, source: '/src/main.rs' },
        { name: 'main', verified: false, message: 'Not supported in noDebug mode', refused: true },
        { name: 'unknown_name', verified: true, id: 9 }
      ]);

      const first = managed.functionBreakpoints.get('f1')!;
      expect(first.adapterId).toBe(7);
      expect(first.verified).toBe(true);
      expect(first.boundLine).toBe(3);
      expect(first.boundFile).toBe('/src/main.rs');
      expect(first.message).toBeUndefined();
      // Duplicate names consume distinct entries in order.
      const second = managed.functionBreakpoints.get('f2')!;
      expect(second.adapterId).toBeUndefined();
      expect(second.verified).toBe(false);
      // The worker echoes a refused pre-launch set with the adapter's message
      // (#750); the store keeps it, marked as the refusal it is (issue #754).
      expect(second.message).toBe('Not supported in noDebug mode');
      expect(second.messageOrigin).toBe('refusal');
    });

    it('stamps provenance and binding facts from the function-breakpoints-synced echo like the line echo does (issue #754)', async () => {
      const session = await createPausedSession(sessionManager, dependencies);
      const managed = sessionManager.getSession(session.id)!;
      managed.functionBreakpoints.set('bound', { id: 'bound', functionName: 'main', verified: false });
      managed.functionBreakpoints.set('unbound', {
        id: 'unbound', functionName: 'helper', verified: false, boundFile: '/old.rs', boundLine: 4,
        message: 'Server is not available', messageOrigin: 'refusal'
      });
      managed.functionBreakpoints.set('proven', { id: 'proven', functionName: 'proven', verified: true, verifiedBy: 'hit', adapterId: 1 });
      managed.functionBreakpoints.set('cleared', {
        id: 'cleared', functionName: 'cleared', verified: false, message: 'Server is not available', messageOrigin: 'refusal'
      });

      dependencies.mockProxyManager.simulateEvent('function-breakpoints-synced', [
        { name: 'main', verified: true, id: 7, line: 3, source: '/src/main.rs' },
        { name: 'helper', verified: false, message: 'Not supported in noDebug mode' },
        { name: 'proven', verified: false, id: 2 },
        { name: 'cleared', verified: true, id: 8 }
      ]);

      expect(managed.functionBreakpoints.get('bound')).toMatchObject({
        verified: true, verifiedBy: 'adapter', adapterId: 7, boundLine: 3, boundFile: '/src/main.rs'
      });
      // An unverified echo: provenance cleared, no binding location claimed,
      // the adapter's words displace the stamped refusal.
      const unbound = managed.functionBreakpoints.get('unbound')!;
      expect(unbound).toMatchObject({ verified: false, message: 'Not supported in noDebug mode' });
      expect(unbound.verifiedBy).toBeUndefined();
      expect(unbound.boundFile).toBeUndefined();
      expect(unbound.boundLine).toBeUndefined();
      expect(unbound.messageOrigin).toBeUndefined();
      // The hit-proven rule (#673): an unbound echo keeps the record verified, id current.
      expect(managed.functionBreakpoints.get('proven')).toMatchObject({ verified: true, verifiedBy: 'hit', adapterId: 2 });
      // A verifying echo without words drops a stamped refusal.
      const cleared = managed.functionBreakpoints.get('cleared')!;
      expect(cleared).toMatchObject({ verified: true, verifiedBy: 'adapter', adapterId: 8 });
      expect(cleared.message).toBeUndefined();
      expect(cleared.messageOrigin).toBeUndefined();
    });
  });

  describe('Stop reported on an internal-only thread (issue #898)', () => {
    // The measured Windows pause: CodeLLDB reports the stop on the break-in
    // thread the OS injects (ntdll only), while the program's own thread sits
    // in main. A pause says nothing about where the program is, so the
    // resolver adopts the first sibling whose stack reaches the program — by
    // the verdict the attach controller shares (issue #904) — and says so.
    const BREAK_IN_THREAD = 28180;
    const PROGRAM_THREAD = 24604;
    const BREAK_IN = [
      { id: 1, name: 'DbgBreakPoint', line: 0, column: 0 },
      { id: 2, name: 'DbgUiRemoteBreakin', line: 0, column: 0, source: { name: '@DbgUiRemoteBreakin', sourceReference: 1 } },
      { id: 3, name: 'BaseThreadInitThunk', line: 0, column: 0, source: { name: '@BaseThreadInitThunk', sourceReference: 2 } },
      { id: 4, name: 'RtlUserThreadStart', line: 0, column: 0, source: { name: '@RtlUserThreadStart', sourceReference: 3 } }
    ];
    const IN_MAIN = [
      { id: 5, name: 'Sleep', line: 0, column: 0 },
      { id: 6, name: 'main', line: 20, column: 0, source: { path: '/proj/examples/cpp/pause_test.cpp' } }
    ];
    const RUNTIME_ONLY = [
      { id: 7, name: 'NtWaitForWorkViaWorkerFactory', line: 0, column: 0, source: { name: '@NtWaitForWorkViaWorkerFactory', sourceReference: 4 } }
    ];
    const THREADS = [{ id: BREAK_IN_THREAD, name: '5: tid=28180' }, { id: PROGRAM_THREAD, name: '1: tid=24604' }];
    const READY = { ensureStackReady: true } as const;

    function setShortReadyWindow() {
      (sessionManager as unknown as { pausedStackReadyTimeoutMs: number; pausedStackReadyIntervalMs: number })
        .pausedStackReadyTimeoutMs = 400;
      (sessionManager as unknown as { pausedStackReadyIntervalMs: number })
        .pausedStackReadyIntervalMs = 25;
    }

    async function pausedOnBreakIn(
      reason = 'pause',
      stacks: Record<number, unknown[]> = { [BREAK_IN_THREAD]: BREAK_IN, [PROGRAM_THREAD]: IN_MAIN },
      options?: Parameters<typeof threadStacksHandler>[2]
    ) {
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => CppAdapterPolicy;
      dependencies.mockProxyManager.simulateStopped(BREAK_IN_THREAD, reason);
      dependencies.mockProxyManager.dapRequestCalls = [];
      dependencies.mockProxyManager.setDapRequestHandler(threadStacksHandler(stacks, THREADS, options));
      return session;
    }
    const requests = (command: string) =>
      dependencies.mockProxyManager.dapRequestCalls.filter((call) => call.command === command);

    it('adopts the thread in main on a pause and discloses the switch', async () => {
      const session = await pausedOnBreakIn();
      const adopt = vi.spyOn(dependencies.mockProxyManager, 'setCurrentThreadId');

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

      expect(result.threadId).toBe(PROGRAM_THREAD);
      expect(result.frames.map((frame) => frame.name)).toContain('main');
      expect(result.allFramesInternal).toBe(false);
      expect(result.noProgramFrame).toBeUndefined();
      expect(result.note).toMatch(/reported on thread 28180 \(5: tid=28180\), whose 4 frames are all internal\/runtime \(top: 'DbgBreakPoint'\)/);
      expect(result.note).toMatch(/showing thread 24604 \(1: tid=24604\), which is in 'main' \(\/proj\/examples\/cpp\/pause_test\.cpp:20\)/);
      expect(adopt).toHaveBeenCalledWith(PROGRAM_THREAD);
      expect(dependencies.mockProxyManager.getCurrentThreadId()).toBe(PROGRAM_THREAD);
      // The reported thread's own frames were read once and never unwound again.
      expect(requests('stackTrace').map((call) => call.args.threadId)).toEqual([BREAK_IN_THREAD, PROGRAM_THREAD]);
    });

    it.each(['breakpoint', 'exception', 'entry', 'step'])('keeps the reported thread on a %s stop: it belongs to that thread', async (reason) => {
      const session = await pausedOnBreakIn(reason);

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

      expect(result.threadId).toBe(BREAK_IN_THREAD);
      expect(result.allFramesInternal).toBe(true);
      expect(result.noProgramFrame).toBe(true);
      expect(result.note).toBeUndefined();
      expect(requests('threads')).toHaveLength(0);
      expect(dependencies.mockProxyManager.getCurrentThreadId()).toBe(BREAK_IN_THREAD);
    });

    it('never moves off a thread the caller named explicitly (the facade reads an explicit threadId without the readiness option)', async () => {
      const session = await pausedOnBreakIn();

      const result = await sessionManager.getStackTraceDetailed(session.id, BREAK_IN_THREAD, false);

      expect(result.threadId).toBe(BREAK_IN_THREAD);
      expect(result.allFramesInternal).toBe(true);
      expect(result.note).toBeUndefined();
      expect(requests('threads')).toHaveLength(0);
    });

    it('does not scan without ensureStackReady (internal-caller behaviour unchanged)', async () => {
      const session = await pausedOnBreakIn();

      const result = await sessionManager.getStackTraceDetailed(session.id);

      expect(result.threadId).toBe(BREAK_IN_THREAD);
      expect(requests('threads')).toHaveLength(0);
    });

    it('keeps the reported thread and says no program frame is active when no sibling reaches the program', async () => {
      const session = await pausedOnBreakIn('pause', { [BREAK_IN_THREAD]: BREAK_IN, [PROGRAM_THREAD]: RUNTIME_ONLY });
      const adopt = vi.spyOn(dependencies.mockProxyManager, 'setCurrentThreadId');

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

      expect(result.threadId).toBe(BREAK_IN_THREAD);
      expect(result.allFramesInternal).toBe(true);
      expect(result.noProgramFrame).toBe(true);
      expect(result.note).toBeUndefined();
      expect(adopt).not.toHaveBeenCalled();
      expect(requests('threads')).toHaveLength(1);
    });

    describe('frames the debugger has no source for are not program frames (issue #1131)', () => {
      // The measured landing of a Rust `step_out` from `main` (CodeLLDB 1.12,
      // Windows): ten frames, every one a symbol label with no path. Four are
      // runtime by name (the CRT start-up, the thread thunks); six match no
      // runtime pattern, so the frame filter keeps them — and the verdict used
      // to read "kept" as "program code".
      const symbol = (id: number, name: string, label = name, line = 0) =>
        ({ id, name, line, column: 0, source: { name: `@${label}`, sourceReference: 1000 + id } });
      const RUST_STARTUP = [
        symbol(1, 'core::ops::function::FnOnce::call_once', 'core::ops::function::FnOnce::call_once', 6),
        symbol(2, 'std::sys::backtrace::__rust_begin_short_backtrace', '.text', 6),
        symbol(3, 'std::rt::lang_start::{{closure}}', 'std::rt::lang_start::{{closure}}', 7),
        symbol(4, 'std::rt::lang_start_internal', 'std::rt::lang_start_internal', 33),
        symbol(5, 'std::rt::lang_start', '.text', 14),
        symbol(6, 'main', 'main', 12),
        symbol(7, '__tmainCRTStartup', '__tmainCRTStartup', 51),
        symbol(8, 'mainCRTStartup', '.l_start', 9),
        symbol(9, 'BaseThreadInitThunk'),
        symbol(10, 'RtlUserThreadStart')
      ];
      // A program built without debug info: its own functions, named by symbol.
      const STRIPPED = [symbol(21, 'stripped_user_fn'), symbol(22, 'stripped_caller')];

      it('a step that lands where no frame has source says no program frame is active, and that the frames lack source', async () => {
        const session = await pausedOnBreakIn('step', { [BREAK_IN_THREAD]: RUST_STARTUP });

        const result = await sessionManager.getStackTraceDetailed(session.id);

        expect(result.noProgramFrame).toBe(true);
        expect(result.sourcelessFrames).toBe(true);
        // What the stack lists is unchanged: the filter hides the four it knows by name.
        expect(result.allFramesInternal).toBe(false);
        expect(result.totalFrameCount).toBe(10);
        expect(result.frames.map((frame) => frame.name)).toEqual([
          'core::ops::function::FnOnce::call_once',
          'std::sys::backtrace::__rust_begin_short_backtrace',
          'std::rt::lang_start::{{closure}}',
          'std::rt::lang_start_internal',
          'std::rt::lang_start',
          'main'
        ]);
      });

      it('a stack the policy calls internal throughout carries the verdict without the no-source flag', async () => {
        const session = await pausedOnBreakIn('step', { [BREAK_IN_THREAD]: BREAK_IN });

        const result = await sessionManager.getStackTraceDetailed(session.id);

        expect(result.noProgramFrame).toBe(true);
        expect(result).not.toHaveProperty('sourcelessFrames');
      });

      it('a program built without debug info is listed as before and flagged the same way', async () => {
        const session = await pausedOnBreakIn('breakpoint', { [BREAK_IN_THREAD]: STRIPPED });

        const result = await sessionManager.getStackTraceDetailed(session.id);

        expect(result.frames.map((frame) => frame.name)).toEqual(['stripped_user_fn', 'stripped_caller']);
        expect(result.hiddenFrameCount).toBe(0);
        expect(result.noProgramFrame).toBe(true);
        expect(result.sourcelessFrames).toBe(true);
      });

      /** The start-up stack with a Local scope per frame, keyed by frame id. */
      async function pausedInRustStartup(locals: Record<number, Array<{ name: string; value: string; type?: string }>>) {
        const session = await pausedOnBreakIn('step', { [BREAK_IN_THREAD]: RUST_STARTUP });
        const stacks = threadStacksHandler({ [BREAK_IN_THREAD]: RUST_STARTUP }, THREADS);
        dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: unknown) => {
          const { frameId, variablesReference } = (args ?? {}) as { frameId?: number; variablesReference?: number };
          if (command === 'scopes') {
            return { success: true, body: { scopes: [{ name: 'Local', variablesReference: 100 + (frameId ?? 0), expensive: false }] } };
          }
          if (command === 'variables') {
            const reported = locals[(variablesReference ?? 0) - 100] ?? [];
            return { success: true, body: { variables: reported.map((variable) => ({ variablesReference: 0, ...variable })) } };
          }
          return stacks(command, args);
        });
        return session;
      }

      it('the nameless return value is not a local: the read walks to the first frame that has one, and calls no frame runtime that the policy does not', async () => {
        // Measured: after the step out of `main`, the top frame's only "local"
        // is the unit value `main` returned, with an empty name.
        const session = await pausedInRustStartup({
          1: [{ name: '', value: '()', type: 'void' }],
          2: [{ name: 'f', value: '(hello_world::main)', type: 'void (*)()' }]
        });

        const result = await sessionManager.getLocalVariables(session.id);

        expect(result.variables.map((variable) => variable.name)).toEqual(['f']);
        expect(result.frame).toEqual({
          name: 'std::sys::backtrace::__rust_begin_short_backtrace', file: '@.text', line: 6, unresolvedSource: true
        });
        expect(result.anchorNote).toBe(
          "Top frame 'core::ops::function::FnOnce::call_once' has no local variables; " +
          "showing frame #1 'std::sys::backtrace::__rust_begin_short_backtrace' instead"
        );
        expect(result.noProgramFrame).toEqual({
          threadId: BREAK_IN_THREAD,
          frameCount: 10,
          top: { name: 'core::ops::function::FnOnce::call_once', file: '@core::ops::function::FnOnce::call_once', line: 6, unresolvedSource: true },
          sourceless: true
        });
      });

      it('with nothing but the nameless value anywhere, the answer has no variables', async () => {
        const session = await pausedInRustStartup({ 1: [{ name: '', value: '<Unable to determine byte size.>', type: 'void' }] });

        const result = await sessionManager.getLocalVariables(session.id);

        expect(result.variables).toEqual([]);
        expect(result).not.toHaveProperty('anchorNote');
        expect(result.noProgramFrame).toMatchObject({ sourceless: true });
      });

      it('one frame with a path is enough: the stack reaches the program', async () => {
        const session = await pausedOnBreakIn('step', {
          [BREAK_IN_THREAD]: [symbol(31, 'core::fmt::write'), ...IN_MAIN]
        });

        const result = await sessionManager.getStackTraceDetailed(session.id);

        expect(result).not.toHaveProperty('noProgramFrame');
        expect(result).not.toHaveProperty('sourcelessFrames');
      });

      it('a pause reported on a thread whose frames have no source moves to the sibling in main, as it does off a runtime thread', async () => {
        const session = await pausedOnBreakIn('pause', { [BREAK_IN_THREAD]: STRIPPED, [PROGRAM_THREAD]: IN_MAIN });

        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

        expect(result.threadId).toBe(PROGRAM_THREAD);
        expect(result).not.toHaveProperty('noProgramFrame');
        // The thread was left for having no source, and the note does not call it runtime.
        expect(result.note).toMatch(/reported on thread 28180 \(5: tid=28180\), whose 2 frames are all internal\/runtime or have no source \(top: 'stripped_user_fn'\)/);
        expect(result.note).toMatch(/showing thread 24604 \(1: tid=24604\), which is in 'main' \(\/proj\/examples\/cpp\/pause_test\.cpp:20\)/);
      });

      it('names the adopted thread by its first program frame, not by a frame without source above it', async () => {
        const session = await pausedOnBreakIn('pause', {
          [BREAK_IN_THREAD]: BREAK_IN,
          [PROGRAM_THREAD]: [symbol(41, 'stripped_helper'), IN_MAIN[1]]
        });

        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

        expect(result.threadId).toBe(PROGRAM_THREAD);
        expect(result.note).toMatch(/whose 4 frames are all internal\/runtime \(top: 'DbgBreakPoint'\)/);
        expect(result.note).toMatch(/which is in 'main' \(\/proj\/examples\/cpp\/pause_test\.cpp:20\)/);
      });

      it('code the adapter names by a label of its own is program code: a Python program run from a string keeps its verdict and its thread', async () => {
        // Measured on debugpy: `python -c` code reports its frames under
        // '<string>'. The Python policy classifies nothing, so the verdict
        // rests on whether the frame has a source, and it has one.
        const fromString = [
          { id: 51, name: 'work', line: 6, column: 1, source: { path: '<string>' } },
          { id: 52, name: '<module>', line: 9, column: 1, source: { path: '<string>' } }
        ];
        const session = await pausedOnBreakIn('pause', { [BREAK_IN_THREAD]: fromString, [PROGRAM_THREAD]: IN_MAIN });
        (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => PythonAdapterPolicy;

        const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

        expect(result.threadId).toBe(BREAK_IN_THREAD);
        expect(result).not.toHaveProperty('noProgramFrame');
        expect(result).not.toHaveProperty('sourcelessFrames');
        expect(result.frames.map((frame) => frame.name)).toEqual(['work', '<module>']);
        expect(requests('threads')).toHaveLength(0);
      });

      it('the walk-down note still says runtime of a top frame the policy calls internal', async () => {
        // Java's filter hands the whole stack back when every frame is the
        // JDK's, so an internal frame can be the top one and a lower one can
        // hold the locals.
        const jdkOnly = [
          { id: 61, name: 'jdk.internal.misc.Unsafe.park', line: 0, column: 0, source: { path: 'jdk/internal/misc/Unsafe.java' } },
          { id: 62, name: 'java.lang.Thread.run', line: 1583, column: 0, source: { path: 'java/lang/Thread.java' } }
        ];
        const session = await pausedOnBreakIn('step', { [BREAK_IN_THREAD]: jdkOnly });
        (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JavaAdapterPolicy;
        const stacks = threadStacksHandler({ [BREAK_IN_THREAD]: jdkOnly }, THREADS);
        dependencies.mockProxyManager.setDapRequestHandler(async (command: string, args?: unknown) => {
          const { frameId, variablesReference } = (args ?? {}) as { frameId?: number; variablesReference?: number };
          if (command === 'scopes') {
            return { success: true, body: { scopes: [{ name: 'Local', variablesReference: 100 + (frameId ?? 0), expensive: false }] } };
          }
          if (command === 'variables') {
            const reported = variablesReference === 162 ? [{ name: 'target', value: 'Worker@1f', type: 'Runnable', variablesReference: 0 }] : [];
            return { success: true, body: { variables: reported } };
          }
          return stacks(command, args);
        });

        const result = await sessionManager.getLocalVariables(session.id);

        expect(result.variables.map((variable) => variable.name)).toEqual(['target']);
        expect(result.anchorNote).toBe(
          "Top frame 'jdk.internal.misc.Unsafe.park' has no local variables (runtime/stdlib frame); showing frame #1 'java.lang.Thread.run' instead"
        );
      });
    });

    it('scans once per stop: a later read of the same stop answers from the adopted thread, and an explicit re-anchor re-adopts from memory', async () => {
      const session = await pausedOnBreakIn();
      await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);
      dependencies.mockProxyManager.dapRequestCalls = [];

      // The anchor is the program thread now; a locals or evaluate read sees no scan.
      const again = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);
      expect(again.threadId).toBe(PROGRAM_THREAD);
      expect(requests('threads')).toHaveLength(0);
      // The divergence from the reported thread is still disclosed.
      expect(again.note).toBe('The stop was reported on thread 28180; inspection is anchored on thread 24604.');

      // get_stack_trace { threadId: 28180 } re-anchors there (the explicit contract); the next
      // implicit neutral read re-adopts without listing threads or unwinding again.
      dependencies.mockProxyManager.setCurrentThreadId(BREAK_IN_THREAD);
      dependencies.mockProxyManager.dapRequestCalls = [];
      const readopted = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);
      expect(readopted.threadId).toBe(PROGRAM_THREAD);
      expect(readopted.note).toMatch(/showing thread 24604/);
      expect(requests('threads')).toHaveLength(0);
      expect(requests('stackTrace').map((call) => call.args.threadId)).toEqual([BREAK_IN_THREAD]);
    });

    it('gives every sibling unwind its own short timeout', async () => {
      const session = await pausedOnBreakIn();

      await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

      const siblingUnwinds = requests('stackTrace').filter((call) => call.args.threadId !== BREAK_IN_THREAD);
      expect(siblingUnwinds).toHaveLength(1);
      expect(siblingUnwinds.every((call) => typeof call.options?.timeoutMs === 'number' && call.options.timeoutMs <= 3000)).toBe(true);
    });

    it('does not adopt when a new stop lands during the scan', async () => {
      const session = await pausedOnBreakIn('pause', undefined, {
        onThreads: () => dependencies.mockProxyManager.simulateStopped(PROGRAM_THREAD, 'breakpoint')
      });
      const adopt = vi.spyOn(dependencies.mockProxyManager, 'setCurrentThreadId');

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

      expect(adopt).not.toHaveBeenCalled();
      expect(result.frames).toEqual([]);
      expect(result.note).toContain('get_stack_trace');
    });

    it('triggers on the per-frame verdict, so a Java stack whose filter hands everything back still moves (pause-all on a JDK thread)', async () => {
      const JDK_ONLY = [
        { id: 1, name: 'java.lang.Object.wait', line: 338, column: 1, source: { path: 'java/lang/Object.java' } },
        { id: 2, name: 'java.lang.ref.Reference$ReferenceHandler.run', line: 189, column: 1, source: { path: 'java/lang/ref/Reference.java' } }
      ];
      const APP = [{ id: 3, name: 'com.acme.App.main', line: 7, column: 1, source: { path: '/proj/src/com/acme/App.java' } }];
      const session = await createPausedSession(sessionManager, dependencies);
      (sessionManager as unknown as { selectPolicy: () => unknown }).selectPolicy = () => JavaAdapterPolicy;
      dependencies.mockProxyManager.simulateStopped(2, 'pause');
      dependencies.mockProxyManager.dapRequestCalls = [];
      dependencies.mockProxyManager.setDapRequestHandler(
        threadStacksHandler({ 2: JDK_ONLY, 1: APP }, [{ id: 2, name: 'Reference Handler' }, { id: 1, name: 'main' }])
      );
      // The display never says "all internal" for Java: its filter returns the stack whole.
      expect(JavaAdapterPolicy.filterStackFrames!(JDK_ONLY.map((f) => ({ ...f, file: f.source.path })), false)).toHaveLength(2);

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

      expect(result.threadId).toBe(1);
      expect(result.frames[0].name).toBe('com.acme.App.main');
      expect(result.note).toMatch(/reported on thread 2 \(Reference Handler\).*showing thread 1 \(main\)/);
    });

    it('the frameless readiness path also skips its adoption when the stop changed under it', async () => {
      const session = await createPausedSession(sessionManager, dependencies); // currentThreadId = 1
      setShortReadyWindow();
      const READY_FRAME = { id: 7, name: 'Program.Main', source: { path: '/work/Program.cs' }, line: 12, column: 1 };
      let scans = 0;
      dependencies.mockProxyManager.setDapRequestHandler(
        threadStacksHandler({ 1: [], 2: [READY_FRAME] }, [{ id: 1, name: '' }, { id: 2, name: 'worker' }], {
          onThreads: () => { if (scans++ === 0) dependencies.mockProxyManager.simulateStopped(2, 'breakpoint'); }
        })
      );
      const adopt = vi.spyOn(dependencies.mockProxyManager, 'setCurrentThreadId');

      const result = await sessionManager.getStackTraceDetailed(session.id, undefined, false, READY);

      expect(adopt).not.toHaveBeenCalled();
      expect(result.frames).toEqual([]);
      expect(result.note).toContain('get_stack_trace');
    });
  });
});
