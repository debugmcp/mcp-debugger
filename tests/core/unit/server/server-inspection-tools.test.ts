import { scriptedStops } from '../../../test-utils/helpers/numbered-stop.js';
/**
 * Server variable and stack inspection tools tests
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Server, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { DebugMcpServer } from '../../../../src/server.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import {
  createMockDependencies,
  createMockServer,
  createMockSessionManager,
  createMockStdioTransport,
  getToolHandlers,
  type CallToolHandler,
  type MockServer,
  type MockSessionManager,
  createDebugServerWithFacade
} from './server-test-helpers.js';
import { OutputRingBuffer } from '../../../../src/session/output-buffer.js';
import { CppAdapterPolicy, JavaAdapterPolicy, JsDebugAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';

// Mock dependencies
vi.mock('@modelcontextprotocol/server', async () =>
  (await import('../../../test-utils/mocks/sdk-server-module.js')).sdkServerModuleMock());
vi.mock('@modelcontextprotocol/server/stdio');
vi.mock('../../../../src/session/session-manager.js');
vi.mock('../../../../src/container/dependencies.js');

describe('Server Inspection Tools Tests', () => {
  let mockServer: MockServer;
  let mockSessionManager: MockSessionManager;
  let mockDependencies: Dependencies;
  let callToolHandler: CallToolHandler;

  beforeEach(() => {
    // Use fake timers to prevent real timeouts
    vi.useFakeTimers();

    mockDependencies = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(mockDependencies);

    mockServer = createMockServer();
    vi.mocked(Server).mockImplementation(function() { return mockServer as any; });

    const mockStdioTransport = createMockStdioTransport();
    vi.mocked(StdioServerTransport).mockImplementation(function() { return mockStdioTransport as any; });

    mockSessionManager = createMockSessionManager(mockDependencies.adapterRegistry);
    vi.mocked(SessionManager).mockImplementation(function() { return mockSessionManager as any; });

    createDebugServerWithFacade();
    callToolHandler = getToolHandlers(mockServer).callToolHandler;
  });

  afterEach(async () => {
    // Clean up any pending timers to prevent unhandled promise rejections
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();

    // If there's a session manager with active sessions, clean them up
    if (mockSessionManager && mockSessionManager.closeAllSessions) {
      try {
        await mockSessionManager.closeAllSessions();
      } catch (error) {
        // Ignore cleanup errors in tests
      }
    }
  });

  describe('get_variables', () => {
    it('should get variables successfully', async () => {
      const mockVariables = [
        { name: 'x', value: '10', type: 'int', variablesReference: 0, expandable: false },
        { name: 'y', value: '20', type: 'int', variablesReference: 0, expandable: false }
      ];
      
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      mockSessionManager.getVariables.mockResolvedValue(mockVariables);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_variables',
          arguments: {
            sessionId: 'test-session',
            scope: 100
          }
        }
      });
      
      expect(mockSessionManager.getVariables).toHaveBeenCalledWith('test-session', 100, undefined);
      
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.variables).toHaveLength(2);
      expect(content.count).toBe(2);
      expect(content.variablesReference).toBe(100);
    });

    it('should validate required scope parameter', async () => {
      // Test for proper MCP parameter validation
      // The server now validates parameters upfront and returns clear MCP errors
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_variables',
          arguments: {
            sessionId: 'test-session'
            // Missing scope parameter
          }
        }
      })).rejects.toSatisfy((error) => {
        expect(error).toBeInstanceOf(ProtocolError);
        expect(error.code).toBe(ProtocolErrorCode.InvalidParams);
        // The server returns a generic "Missing required parameters" message
        // This is proper parameter validation behavior, preventing undefined values
        // from propagating to the session manager
        expect(error.message).toMatch(/missing.*required.*parameter/i);
        return true;
      });
    });

    it('should validate scope parameter type', async () => {
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      // When scope is invalid string, it's passed as NaN which causes the same error
      mockSessionManager.getVariables.mockRejectedValue(new Error("Cannot read properties of undefined (reading 'length')"));
      
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_variables',
          arguments: {
            sessionId: 'test-session',
            scope: 'invalid' // Wrong type
          }
        }
      })).rejects.toThrow(/Cannot read properties of undefined/);
    });

    it('should handle SessionManager errors', async () => {
      // Mock getSession to return null - session not found
      mockSessionManager.getSession.mockReturnValue(null);

      // Session-lifecycle failures must surface as structured results, not thrown protocol errors
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_variables',
          arguments: {
            sessionId: 'test-session',
            scope: 100
          }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: test-session');
    });
  });

  describe('get_stack_trace', () => {
    it('should get stack trace successfully', async () => {
      const mockStackFrames = [
        { id: 1, name: 'main', file: 'test.py', line: 10 }
      ];
      
      const mockSession = {
        proxyManager: {
          getCurrentThreadId: vi.fn().mockReturnValue(1)
        }
      };
      
      mockSessionManager.getSession.mockReturnValue(mockSession);
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: mockStackFrames, totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_stack_trace',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.stackFrames).toHaveLength(1);
      // No frames hidden -> no annotation noise (issue #346)
      expect(content.hiddenFrames).toBeUndefined();
      expect(content.note).toBeUndefined();
    });

    it('omits stopReason and lastStop for a session that is no longer paused (issue #720)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        state: 'running',
        lastStop: { reason: 'step', threadId: 0, description: 'Paused' },
        proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(0), setCurrentThreadId: vi.fn() }
      });
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [],
        totalFrameCount: 0,
        hiddenFrameCount: 0,
        allFramesInternal: false,
        note: 'Session is not paused'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content).not.toHaveProperty('lastStop');
      expect(content).not.toHaveProperty('stopReason');
    });

    // continue_execution sets RUNNING *before* its DAP send, so a continue
    // that lands while the stack fetch is in flight flips the state under the
    // handler. Reading the state after the await then dropped stopReason and
    // lastStop from a payload whose frames were fetched from a genuinely
    // paused session — the answer describes the pause it was taken at, so it
    // must be judged on the state at that moment, not on the state now (#720).
    it('keeps the stop it was paused at when a continue lands mid-fetch', async () => {
      const session: { state: string; lastStop: unknown; proxyManager: unknown } = {
        state: 'paused',
        lastStop: { reason: 'breakpoint', threadId: 1, timestamp: 1 },
        proxyManager: { sendDapRequest: vi.fn().mockResolvedValue({}), getCurrentThreadId: vi.fn().mockReturnValue(1), setCurrentThreadId: vi.fn() }
      };
      scriptedStops(session);
      mockSessionManager.getSession.mockReturnValue(session);
      mockSessionManager.getStackTraceDetailed.mockImplementation(async (_id: string, _thread: number, _include: boolean, opts: any) => {
        await opts.reader.sendDapRequest('stackTrace');
        session.state = 'running';
        return {
          frames: [{ id: 1, name: 'main', file: 'test.py', line: 10 }],
          totalFrameCount: 1,
          hiddenFrameCount: 0,
          allFramesInternal: false
        };
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.stackFrames).toHaveLength(1);
      expect(content.stopReason).toBe('breakpoint');
      expect(content.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 1 });
    });

    it('echoes the inspected thread and frameless-thread note (issue #553)', async () => {
      const mockSession = {
        state: 'paused',
        lastStop: { reason: 'pause', threadId: 1 },
        failureDiagnostics: { proxyLogPath: '/logs/proxy-test-session.log' },
        proxyManager: {
          getCurrentThreadId: vi.fn().mockReturnValue(1),
          setCurrentThreadId: vi.fn()
        }
      };
      Object.assign(mockSession.proxyManager, { sendDapRequest: vi.fn().mockResolvedValue({ success: true }) });
      scriptedStops(mockSession);
      mockSessionManager.getSession.mockReturnValue(mockSession);
      mockSessionManager.getStackTraceDetailed.mockImplementation(async (_id, _thread, _internal, { reader }) => {
        await reader.sendDapRequest('stackTrace', { threadId: 4 });
        return {
          frames: [],
          totalFrameCount: 0,
          hiddenFrameCount: 0,
          allFramesInternal: false,
          threadId: 4,
          note: 'Thread 4 (Signal Dispatcher) reported no stack frames; thread 2 (Finalizer) has frames.'
        };
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_stack_trace',
          arguments: { sessionId: 'test-session', threadId: 4 }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.threadId).toBe(4);
      expect(content.lastStop.threadId).toBe(1);
      expect(content.note).toMatch(/Signal Dispatcher/);
      expect(content.diagnostics).toEqual({ proxyLogPath: '/logs/proxy-test-session.log' });
      expect(mockSessionManager.getStackTraceDetailed).toHaveBeenCalledWith(
        'test-session', 4, false, { ensureStackReady: false, reader: expect.anything() }
      );
      expect(mockSession.proxyManager.setCurrentThreadId).not.toHaveBeenCalled();
    });

    it('annotates hidden internal frames with a count and how to reveal them (issue #346)', async () => {
      const mockSession = {
        proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(1) }
      };
      mockSessionManager.getSession.mockReturnValue(mockSession);
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [{ id: 7, name: 'handler', file: 'app.go', line: 12 }],
        totalFrameCount: 4, hiddenFrameCount: 3, allFramesInternal: false
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.hiddenFrames).toBe(3);
      expect(content.note).toContain('includeInternals: true');
    });

    it('surfaces the paused frame and its note when the display filter would have hidden it (issue #672)', async () => {
      const mockSession = {
        proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(1) }
      };
      mockSessionManager.getSession.mockReturnValue(mockSession);
      const pausedFrame = { id: 30, name: 'handle', file: '/app/node_modules/router/index.js', line: 160 };
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [pausedFrame, { id: 53, name: 'handleHttpCommand', file: '/app/dist/cli/http-command.js', line: 353 }],
        totalFrameCount: 6, hiddenFrameCount: 4, allFramesInternal: false,
        pausedFrame: { frame: pausedFrame, kept: true },
        pausedFrameNote: "Paused inside an internal frame 'handle' (/app/node_modules/router/index.js:160); kept as frame 0 so locals and evaluate anchor on the actual stop location."
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.pausedFrame).toEqual({ ...pausedFrame, kept: true });
      expect(content.hiddenFrames).toBe(4);
      expect(content.note).toContain('kept as frame 0');
      // The handler owns the includeInternals sentence; it must appear once.
      expect(content.note.match(/includeInternals: true/g)).toHaveLength(1);
    });

    // The unresolvedSource note (issue #655) is adapter-neutral, and the
    // session's policy adds what such a frame IS under its debugger (issue
    // #816): the js-debug remedy used to be appended to every adapter's stack.
    describe('unresolvedSource note (issues #655/#816)', () => {
      const jsFrames = [
        { id: 1, name: 'jsonResult', file: '/app/dist/tool-result.js', line: 13 },
        { id: 2, name: 'handler', file: '../src/handlers/tools.ts', line: 89, unresolvedSource: true }
      ];
      // Measured on a Windows cpp attach (CodeLLDB 1.11.8): native frames come
      // as `@symbol` labels with a non-zero sourceReference and no path.
      const cppFrames = [
        { id: 1005, name: 'NtWaitForSingleObject', file: '@NtWaitForSingleObject', line: 8, unresolvedSource: true },
        { id: 1006, name: 'WaitForSingleObjectEx', file: '@WaitForSingleObjectEx', line: 48, unresolvedSource: true },
        { id: 1012, name: 'main', file: 'C:\\work\\examples\\cpp\\pause_test.cpp', line: 20 },
        { id: 1015, name: 'BaseThreadInitThunk', file: '@BaseThreadInitThunk', line: 11, unresolvedSource: true }
      ];

      async function stackTraceOf(session: Record<string, unknown>, frames: unknown[], policy: Partial<AdapterPolicy>) {
        mockSessionManager.getSession.mockReturnValue({
          run: {},
          proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(1) },
          ...session
        });
        mockSessionManager.getSessionPolicy.mockReturnValue(policy);
        mockSessionManager.getStackTraceDetailed.mockResolvedValue({
          frames, totalFrameCount: frames.length, hiddenFrameCount: 0, allFramesInternal: false
        });
        const result = await callToolHandler({
          method: 'tools/call',
          params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
        });
        const content = JSON.parse(result.content[0].text);
        expect(content.success).toBe(true);
        expect(content.hiddenFrames).toBeUndefined();
        return content as { note: string; stackFrames: Array<{ unresolvedSource?: boolean }> };
      }
      const stackNote = async (session: Record<string, unknown>, frames: unknown[], policy: Partial<AdapterPolicy>) =>
        (await stackTraceOf(session, frames, policy)).note;

      it('notes source-map labels on a js-debug attach with the attach-side sourceMaps switch (issue #655)', async () => {
        const content = await stackTraceOf({ language: 'javascript', run: { attachMode: true } }, jsFrames, JsDebugAdapterPolicy);
        // The flag itself reaches the payload, not only the note.
        expect(content.stackFrames.map((frame) => frame.unresolvedSource)).toEqual([undefined, true]);
        expect(content.note).toContain('1 frame(s) have no openable source path on this host (unresolvedSource: true)');
        expect(content.note).toContain('a label, not a path');
        expect(content.note).toMatch(/source-mapped/);
        expect(content.note).toContain('adapterConfig.sourceMaps: false');
      });

      it('names the launch-side sourceMaps switch on a js-debug launch', async () => {
        const note = await stackNote({ language: 'javascript' }, jsFrames, JsDebugAdapterPolicy);
        expect(note).toContain('adapterLaunchConfig.sourceMaps: false');
        expect(note).not.toContain('adapterConfig.sourceMaps');
      });

      it("explains CodeLLDB's native frames as such and never offers the js-debug remedy (issue #816)", async () => {
        const note = await stackNote({ language: 'cpp', run: { attachMode: true } }, cppFrames, CppAdapterPolicy);
        expect(note).toContain('3 frame(s) have no openable source path on this host (unresolvedSource: true)');
        expect(note).toMatch(/native frames without debug info/);
        expect(note).toMatch(/program's own frames/);
        expect(note).not.toMatch(/sourceMaps|source-mapped|\.js paths/);
      });

      it('explains a Java class the JDI bridge names by package path (issue #672 flag, #816 wording)', async () => {
        const javaFrames = [
          { id: 1, name: 'java.io.PrintStream.println', file: 'java/io/PrintStream.java', line: 1028, unresolvedSource: true },
          { id: 2, name: 'com.example.App.main', file: 'C:\\work\\src\\com\\example\\App.java', line: 12 }
        ];
        const note = await stackNote({ language: 'java' }, javaFrames, JavaAdapterPolicy);
        expect(note).toContain('1 frame(s) have no openable source path on this host (unresolvedSource: true)');
        expect(note).toMatch(/names by package path \(java\/io\/PrintStream\.java\)/);
        expect(note).not.toMatch(/sourceMaps|native frames/);
      });

      it('keeps the adapter-neutral sentence alone for a policy with nothing to add', async () => {
        const note = await stackNote({ language: 'python' }, jsFrames, {});
        expect(note).toContain('1 frame(s) have no openable source path on this host (unresolvedSource: true)');
        expect(note).toContain('do not pass it to get_source_context');
        expect(note).not.toMatch(/sourceMaps|native frames|package path/);
      });

      it('costs only the sentence when the policy hook throws', async () => {
        const note = await stackNote({ language: 'cpp' }, cppFrames, {
          describeUnresolvedSource: () => { throw new Error('boom'); }
        });
        expect(note).toContain('3 frame(s) have no openable source path on this host (unresolvedSource: true)');
        expect(note).not.toMatch(/boom|native frames/);
      });
    });

    it('explains the kept-first-frame fallback when every frame is internal (issue #346)', async () => {
      const mockSession = {
        proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(1) }
      };
      mockSessionManager.getSession.mockReturnValue(mockSession);
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [{ id: 1, name: 'runtime.gopark', file: '/usr/local/go/src/runtime/proc.go', line: 402 }],
        totalFrameCount: 5, hiddenFrameCount: 4, allFramesInternal: true
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.stackFrames).toHaveLength(1);
      expect(content.hiddenFrames).toBe(4);
      expect(content.note).toContain('internal/runtime frames');
      expect(content.note).toContain('includeInternals: true');
    });

    it.each(['none', 'line', 'function', 'logpoint', 'downgraded'])('forwards noProgramFrame with %s (#1288)', async kind => {
      const hasBreakpoints = kind === 'line' || kind === 'function' || kind === 'downgraded';
      mockSessionManager.getSession.mockReturnValue({ run: {}, breakpoints: new Map(kind === 'line' ? [['bp', {}]] : kind === 'logpoint' || kind === 'downgraded' ? [['log', { logMessage: 'log' }]] : []), functionBreakpoints: new Map(kind === 'function' ? [['fn', {}]] : []), adapterCapabilities: { supportsLogPoints: kind !== 'downgraded' }, proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(1) } });
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [{ id: 0, name: '<anonymous>', file: '<unknown_source>', line: 1, column: 1 }],
        totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false, noProgramFrame: true
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.noProgramFrame).toBe(true);
      expect(content.note.includes('or set a breakpoint')).toBe(!hasBreakpoints);
      expect(content.note).toContain("No program frame is active: the only frame is internal/runtime (top: '<anonymous>' <unknown_source>:1)");
      // This answer IS the stack: pointing at get_stack_trace from it goes round in a circle (issue #1141).
      expect(content.note).not.toContain('lists the frames');

      // Absent, not false, on an ordinary stack.
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [{ id: 1, name: 'main', file: '/app/main.py', line: 3 }],
        totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false
      });
      const plain = JSON.parse((await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      })).content[0].text);
      expect(plain).not.toHaveProperty('noProgramFrame');
    });

    it('says no program frame is active when the frames it lists have no source, beside the hidden-frames note (issue #1131)', async () => {
      mockSessionManager.getSession.mockReturnValue({ run: {}, proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(1) } });
      // The Rust start-up landing: six frames listed, four hidden as runtime,
      // none with a path. The filter did not hide everything, so the
      // "all frames are internal" sentence does not fire; this one must.
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [
          { id: 1, name: 'core::ops::function::FnOnce::call_once', file: '@core::ops::function::FnOnce::call_once', line: 6, unresolvedSource: true },
          { id: 2, name: 'std::rt::lang_start_internal', file: '@std::rt::lang_start_internal', line: 33, unresolvedSource: true }
        ],
        threadId: 4264, totalFrameCount: 6, hiddenFrameCount: 4, allFramesInternal: false, noProgramFrame: true, sourcelessFrames: true
      });

      const content = JSON.parse((await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session' } }
      })).content[0].text);

      expect(content.noProgramFrame).toBe(true);
      expect(content.note).toContain('4 internal frame(s) hidden — pass includeInternals: true to see them.');
      expect(content.note).toContain(
        "No program frame is active on thread 4264: all 6 frames are internal/runtime or have no source " +
        "(top: 'core::ops::function::FnOnce::call_once' @core::ops::function::FnOnce::call_once:6)."
      );
      // The hidden-frames note already says how to list the rest: no second pointer at this tool.
      expect(content.note).not.toContain('lists the frames');
    });

    it('never tells a caller who passed includeInternals: true to pass it (issue #1141)', async () => {
      mockSessionManager.getSession.mockReturnValue({ run: {}, proxyManager: { getCurrentThreadId: vi.fn().mockReturnValue(1) } });
      const frames = [
        { id: 1, name: '__tmainCRTStartup', file: '@__tmainCRTStartup', line: 51 },
        { id: 2, name: 'mainCRTStartup', file: '@mainCRTStartup', line: 9 }
      ];
      // With the flag the whole stack is shown: nothing hidden, no program frame.
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames, threadId: 7, totalFrameCount: 2, hiddenFrameCount: 0, allFramesInternal: false, noProgramFrame: true
      });

      const content = JSON.parse((await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_stack_trace', arguments: { sessionId: 'test-session', includeInternals: true } }
      })).content[0].text);

      expect(content.includeInternals).toBe(true);
      expect(content.stackFrames).toHaveLength(2);
      expect(content.note).toContain('No program frame is active on thread 7: all 2 frames are internal/runtime');
      expect(content.note).toContain('continue_execution and trigger activity, or set a breakpoint.');
      expect(content.note).not.toContain('includeInternals');
    });

    it('should handle missing session', async () => {
      mockSessionManager.getSession.mockReturnValue(null);

      // Session-lifecycle failures must surface as structured results, not thrown protocol errors
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_stack_trace',
          arguments: { sessionId: 'non-existent' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: non-existent');
    });

    it('should handle missing proxy manager', async () => {
      const mockSession = {
        proxyManager: null,
        failureDiagnostics: { proxyLogPath: '/logs/proxy-test-session.log' }
      };
      mockSessionManager.getSession.mockReturnValue(mockSession);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_stack_trace',
          arguments: { sessionId: 'test-session' }
        }
      });
      
      // The server returns a structured failure result (success: false) with an error message
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('no active proxy for session test-session');
      expect(content.diagnostics).toEqual({ proxyLogPath: '/logs/proxy-test-session.log' });
    });

    it('answers a paused session with no thread to name with the session layer\'s note, not "no active proxy"', async () => {
      const mockSession = {
        lastStop: { reason: 'pause', timestamp: 1 },
        state: SessionState.PAUSED,
        failureDiagnostics: { proxyLogPath: '/logs/proxy-test-session.log' },
        proxyManager: {
          getCurrentThreadId: vi.fn().mockReturnValue(null),
          sendDapRequest: vi.fn().mockResolvedValue({ body: { threads: [] } })
        }
      };
      scriptedStops(mockSession);
      mockSessionManager.getSession.mockReturnValue(mockSession);
      mockSessionManager.getStackTraceDetailed.mockResolvedValue({
        frames: [], totalFrameCount: 0, hiddenFrameCount: 0, allFramesInternal: false,
        note: 'No stopped thread is known for this session.'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_stack_trace',
          arguments: { sessionId: 'test-session' }
        }
      });

      // The proxy is alive; the resolver's answer is the truthful one.
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.stackFrames).toEqual([]);
      expect(content.note).toContain('No stopped thread is known for this session.');
    });

    it('should surface SessionManager errors as a truthful tool-level failure', async () => {
      const mockSession = {
        failureDiagnostics: { proxyLogPath: '/logs/proxy-test-session.log' },
        proxyManager: {
          getCurrentThreadId: vi.fn().mockReturnValue(1)
        }
      };

      mockSessionManager.getSession.mockReturnValue(mockSession);
      mockSessionManager.getStackTraceDetailed.mockRejectedValue(new Error('Stack trace failed'));

      // DAP-level failures must produce success:false with the real error,
      // never an empty-but-successful stack trace (issue #124).
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_stack_trace',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Stack trace failed');
      expect(content.diagnostics).toEqual({ proxyLogPath: '/logs/proxy-test-session.log' });
    });
  });

  describe('get_scopes', () => {
    it('should get scopes successfully', async () => {
      const mockScopes = [
        { name: 'Locals', variablesReference: 100, expensive: false }
      ];
      
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      mockSessionManager.getScopes.mockResolvedValue(mockScopes);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'get_scopes',
          arguments: {
            sessionId: 'test-session',
            frameId: 1
          }
        }
      });
      
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.scopes).toHaveLength(1);
    });

    it('should handle SessionManager errors', async () => {
      // Mock getSession to return null - session not found
      mockSessionManager.getSession.mockReturnValue(null);

      let result;
      try {
        result = await callToolHandler({
          method: 'tools/call',
          params: {
            name: 'get_scopes',
            arguments: {
              sessionId: 'test-session',
              frameId: 1
            }
          }
        });
      } catch (error) {
        // If error is thrown, convert it to the expected format
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: false,
              error: error instanceof Error ? error.message : String(error)
            })
          }]
        };
      }

      // The server returns a structured failure result (success: false) with an error message;
      // the catch above normalizes a thrown error into the same shape.
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: test-session');
    });
  });

  describe('get_output', () => {
    function makeBuffer(lines: string[]): OutputRingBuffer {
      const buffer = new OutputRingBuffer();
      for (const line of lines) {
        buffer.push('stdout', line);
      }
      return buffer;
    }

    async function callGetOutput(args: Record<string, unknown>) {
      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'get_output', arguments: args }
      });
      return JSON.parse(result.content[0].text);
    }

    it('collapses child logpoints locally and returns the original page on opt-out', async () => {
      const sessionId = 'child-session';
      const outputBuffer = new OutputRingBuffer();
      const entries = [1, 2, 3].map(t => outputBuffer.push('console', 'hit\n', t, { breakpointId: 'bp' }));
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer });
      mockSessionManager.outputOnFor.mockReturnValue('root-session');
      const page = await callGetOutput({ sessionId });
      expect(page).toMatchObject({
        outputOn: 'root-session', entries: [{ ...entries[0], repeat: 3, lastTimestamp: 3 }],
        nextSince: 3, collapsedRuns: 1
      });
      expect(await callGetOutput({ sessionId, tail: 3, collapseRepeats: false })).toEqual({
        success: true, sessionId, outputOn: 'root-session', note: page.note, entries,
        oldestSeq: 1, newestSeq: 3, nextSince: 3, hasMore: false, dropped: 0
      });
    });

    it.each(['false', 'true', 'null'])('coerces collapseRepeats sent as "%s"', async value => {
      const sessionId = 'test-session';
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer: makeBuffer(['x', 'x', 'x']) });
      const expected = value === 'false' ? { sessionId, collapseRepeats: false } : { sessionId };
      expect(await callGetOutput({ sessionId, collapseRepeats: value })).toEqual(await callGetOutput(expected));
    });

    it('counts only raw masked events covered by this page, including partially masked runs', async () => {
      const sessionId = 'test-session';
      const outputBuffer = new OutputRingBuffer();
      for (let i = 0; i < 300; i++) outputBuffer.push('stdout', '***', i, { redacted: true });
      for (const redacted of [false, true, true]) outputBuffer.push('stderr', '***', 300, { redacted });
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer });
      expect(await callGetOutput({ sessionId, limit: 1 })).toMatchObject({ nextSince: 300, redaction: { masked: 300 } });
      expect(await callGetOutput({ sessionId, since: 300 })).toMatchObject({ redaction: { masked: 2 } });
      expect(await callGetOutput({ sessionId, collapseRepeats: false })).toMatchObject({ redaction: { masked: 100 } });
    });

    it('keeps the original raw page limit on opt-out and rejects non-booleans', async () => {
      const sessionId = 'test-session';
      const outputBuffer = makeBuffer(['a\n', 'a\n', 'a\n']);
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer });
      expect(await callGetOutput({ sessionId, limit: 1, collapseRepeats: false })).toEqual({
        success: true, sessionId, entries: [outputBuffer.readBuffered()[0]],
        oldestSeq: 1, newestSeq: 3, nextSince: 1, hasMore: true, dropped: 0
      });
      expect(await callGetOutput({ sessionId, collapseRepeats: 'no' }))
        .toMatchObject({ success: false, error: 'collapseRepeats must be a boolean' });
    });

    it('recovers a stale cursor after restart and stays quiet at the newest entry', async () => {
      const sessionId = 'test-session';
      const session = { id: sessionId, state: SessionState.RUNNING, run: {}, outputBuffer: makeBuffer(['a', 'b', 'c']) };
      mockSessionManager.getSession.mockReturnValue(session);
      const previous = await callGetOutput({ sessionId });
      session.outputBuffer = makeBuffer(['restart']);
      const stale = await callGetOutput({ sessionId, since: previous.nextSince });
      expect(stale.note).toMatch(/since=3.*past.*seq 1.*since=1.*tail=N/);
      expect(stale.note).toMatch(/since=0.*all retained/);
      expect(stale).toMatchObject({ entries: [], oldestSeq: 1, newestSeq: 1, nextSince: 1, hasMore: false });
      const drained = await callGetOutput({ sessionId, since: stale.nextSince });
      expect(drained.note).toBeUndefined();
      expect(drained).toMatchObject({ entries: [], oldestSeq: 1, newestSeq: 1, nextSince: 1 });
      session.outputBuffer.push('stdout', 'next');
      expect((await callGetOutput({ sessionId, since: drained.nextSince })).entries).toMatchObject([{ seq: 2 }]);
    });

    it('tails in order, explains ignored since and continues after the tail', async () => {
      const sessionId = 'test-session';
      const outputBuffer = makeBuffer(['a', 'b', 'c']);
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer });
      const page = await callGetOutput({ sessionId, tail: '2', since: 99, limit: 1 });
      expect(page).toMatchObject({
        entries: [{ seq: 2 }, { seq: 3 }], oldestSeq: 1, newestSeq: 3, nextSince: 3, hasMore: false, dropped: 0
      });
      expect(page.note).toMatch(/since.*ignored/i);
      expect(page.note).not.toContain('past');
      const zero = await callGetOutput({ sessionId, since: 0, tail: 1 });
      expect(zero.note).toMatch(/since.*ignored/i);
      outputBuffer.push('stdout', 'd');
      expect((await callGetOutput({ sessionId, since: page.nextSince })).entries).toMatchObject([{ seq: 4 }]);
    });

    it.each(['since', 'limit', 'tail'])('rejects invalid %s by name', async name => {
      const sessionId = 'test-session';
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer: makeBuffer(['a']) });
      for (const value of ['many', '', NaN, Infinity, 'Infinity', -Infinity]) {
        const result = await callGetOutput({ sessionId, [name]: value });
        expect(result).toMatchObject({ success: false, error: `${name} must be a finite number` });
      }
    });

    it.each([0, -5, 0.5, '0'])('refuses tail %s below one', async tail => {
      mockSessionManager.getSession.mockReturnValue({ run: {} });
      const result = await callGetOutput({ sessionId: 'test-session', tail });
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('tail') });
    });

    it.each([null, 'null'])('treats %s as omitted for all three arguments', async value => {
      const sessionId = 'test-session';
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer: makeBuffer(['a', 'b']) });
      expect(await callGetOutput({ sessionId, since: value, limit: value, tail: value }))
        .toEqual(await callGetOutput({ sessionId }));
      expect(await callGetOutput({ sessionId, tail: 1, since: value }))
        .toEqual(await callGetOutput({ sessionId, tail: 1 }));
    });

    it('tails after evictions without exposing internal read fields', async () => {
      const outputBuffer = new OutputRingBuffer(3);
      for (const line of ['a', 'b', 'c', 'd', 'e']) outputBuffer.push('stdout', line);
      const read = outputBuffer.read.bind(outputBuffer);
      vi.spyOn(outputBuffer, 'read').mockImplementation((since, limit) => ({ ...read(since, limit), internal: true }));
      mockSessionManager.getSession.mockReturnValue({ run: {}, outputBuffer });
      const page = await callGetOutput({ sessionId: 'test-session', tail: 2 });
      expect(page).toMatchObject({
        entries: [{ seq: 4 }, { seq: 5 }], oldestSeq: 3, newestSeq: 5, nextSince: 5, dropped: 2, hasMore: false
      });
      expect(page).not.toHaveProperty('internal');
    });

    it('explains since=1 on a live empty buffer without suggesting tail', async () => {
      mockSessionManager.getSession.mockReturnValue({ run: {}, state: SessionState.RUNNING, outputBuffer: makeBuffer([]) });
      const page = await callGetOutput({ sessionId: 'test-session', since: 1 });
      expect(page.note).toMatch(/since=1.*empty.*since=0/);
      expect(page.note).not.toContain('tail');
    });

    it('keeps the missing target explanation beside the ended run cursor advice', async () => {
      mockSessionManager.getSession.mockReturnValue({
        state: SessionState.STOPPED, run: { expectsProgramTarget: true }, outputBuffer: makeBuffer(['diagnostic'])
      });
      const page = await callGetOutput({ sessionId: 'test-session', since: 2 });
      expect(page.note).toContain('No program target ever connected');
      expect(page.note).toMatch(/since=2.*seq 1.*run has ended.*since=0.*tail=N/);
      expect(page.note).not.toContain('new output');
    });

    it('reports an empty terminated run without promising output', async () => {
      mockSessionManager.getSession.mockReturnValue({ sessionLifecycle: 'terminated', run: {}, outputBuffer: makeBuffer([]) });
      const page = await callGetOutput({ sessionId: 'test-session', since: 1 });
      expect(page.note).toMatch(/since=1.*empty.*run has ended/);
      expect(page.note).not.toMatch(/tail|new output/);
    });

    it('bounds tail like limit even with a larger buffer', async () => {
      const sessionId = 'test-session';
      const outputBuffer = new OutputRingBuffer(1001);
      for (let i = 0; i < 1001; i++) outputBuffer.push('stdout', 'x');
      mockSessionManager.getSession.mockReturnValue({ id: sessionId, run: {}, outputBuffer });
      expect((await callGetOutput({ sessionId, tail: 1.5 })).entries).toMatchObject([{ seq: 1001 }]);
      expect((await callGetOutput({ sessionId, tail: 2000 })).entries).toMatchObject([{ seq: 2, repeat: 1000 }]);
      expect((await callGetOutput({ sessionId, tail: 2000, collapseRepeats: false })).entries).toHaveLength(1000);
      expect((await callGetOutput({ sessionId, limit: 2000, collapseRepeats: false })).entries).toHaveLength(1000);
    });

    it('returns buffered entries with cursor metadata', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE',
        outputBuffer: makeBuffer(['one\n', 'two\n'])
      });

      const content = await callGetOutput({ sessionId: 'test-session' });
      expect(content.success).toBe(true);
      expect(content.entries.map((e: { output: string }) => e.output)).toEqual(['one\n', 'two\n']);
      expect(content.nextSince).toBe(2);
      expect(content.hasMore).toBe(false);
      expect(content.dropped).toBe(0);
    });

    it('works on TERMINATED sessions (post-exit output is the primary use case)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'TERMINATED',
        outputBuffer: makeBuffer(['final result\n'])
      });

      const content = await callGetOutput({ sessionId: 'test-session' });
      expect(content.success).toBe(true);
      expect(content.entries).toHaveLength(1);
    });

    it("says where a child's output is read when its adapter delivers it on the launch session only (js-debug, issue #1082)", async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'child-session',
        parentSessionId: 'root-session',
        sessionLifecycle: 'ACTIVE',
        outputBuffer: makeBuffer([])
      });
      mockSessionManager.outputOnFor.mockReturnValue('root-session');

      const content = await callGetOutput({ sessionId: 'child-session' });
      expect(content.success).toBe(true);
      expect(content.entries).toEqual([]);
      expect(content.outputOn).toBe('root-session');
      expect(content.note).toContain('root-session');
      const past = await callGetOutput({ sessionId: 'child-session', since: 9 });
      expect(past.note).toContain('root-session');
      expect(past.note).toMatch(/since=9.*empty.*since=0/);
      expect(mockSessionManager.outputOnFor).toHaveBeenCalledWith('child-session');
    });

    it("answers a child's own lines beside the pointer, and says which is which (issue #1212)", async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'child-session',
        parentSessionId: 'root-session',
        sessionLifecycle: 'ACTIVE',
        outputBuffer: makeBuffer(['worker n=3\n'])
      });
      mockSessionManager.outputOnFor.mockReturnValue('root-session');

      const content = await callGetOutput({ sessionId: 'child-session' });

      expect(content.entries).toHaveLength(1);
      expect(content.entries[0].output).toBe('worker n=3\n');
      expect(content.outputOn).toBe('root-session');
      // Where what it writes can be read (a pipe is its parent's alone), and what these entries are.
      expect(content.note).toMatch(/writes to inherited stdio is on its launch session's buffer \(session root-session\)/);
      expect(content.note).toMatch(/what it writes to a pipe is read by its parent process only/);
      expect(content.note).toMatch(/The entries here are the debugger's own for this process: the lines of the logpoints it hit/);
    });

    it('lists the session tree the way every tree answer does, so a caller reading one buffer learns of the others (issue #1212)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'root-session',
        sessionLifecycle: 'ACTIVE',
        outputBuffer: makeBuffer(['parent start\n'])
      });
      const children = [
        { sessionId: 'child-session', name: 'child.js [4242]', state: 'running', parentSessionId: 'root-session' },
        { sessionId: 'grandchild-session', name: 'leaf.js [4243]', state: 'stopped', parentSessionId: 'child-session' }
      ];
      mockSessionManager.treeChildrenOf.mockReturnValue(children);

      const content = await callGetOutput({ sessionId: 'root-session' });

      expect(content.children).toEqual(children);
      const tail = await callGetOutput({ sessionId: 'root-session', tail: 10 });
      expect(tail).toMatchObject({ children, oldestSeq: 1, newestSeq: 1, entries: [{ seq: 1 }] });
      expect(tail.note).toBeUndefined();
      expect(mockSessionManager.treeChildrenOf).toHaveBeenCalledWith('root-session');
      // A root reads its own buffer: no pointer.
      expect(content.outputOn).toBeUndefined();
    });

    it('carries no output pointer for a session that reads its own buffer', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE',
        outputBuffer: makeBuffer(['one\n'])
      });

      const content = await callGetOutput({ sessionId: 'test-session' });
      expect(content.outputOn).toBeUndefined();
      expect(content.note).toBeUndefined();
      // And no tree fields for a session with no tree: the answer it always had.
      expect('children' in content).toBe(false);
    });

    it('returns success:false for an unknown session', async () => {
      mockSessionManager.getSession.mockReturnValue(undefined);

      const content = await callGetOutput({ sessionId: 'nope' });
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: nope');
    });

    it('honours the since cursor and clamps limit', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE',
        outputBuffer: makeBuffer(['a\n', 'b\n', 'c\n'])
      });

      const incremental = await callGetOutput({ sessionId: 'test-session', since: 2 });
      expect(incremental.entries.map((e: { output: string }) => e.output)).toEqual(['c\n']);
      expect(incremental.nextSince).toBe(3);

      // limit below 1 clamps to 1; negative since clamps to 0
      const clamped = await callGetOutput({ sessionId: 'test-session', since: -5, limit: 0 });
      expect(clamped.entries).toHaveLength(1);
      expect(clamped.entries[0].output).toBe('a\n');
      expect(clamped.hasMore).toBe(true);
    });

    it('returns an empty success for sessions that never launched (no buffer)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'CREATED'
      });

      const content = await callGetOutput({ sessionId: 'test-session', since: 7 });
      expect(content.success).toBe(true);
      expect(content.entries).toEqual([]);
      expect(content.nextSince).toBe(0);
      expect(content.note).toMatch(/since=7.*empty.*since=0/);
      expect(content.note).toContain('after launch');
      expect(content.note).not.toContain('tail');
      expect(content).not.toHaveProperty('oldestSeq');
      expect(content).not.toHaveProperty('newestSeq');
      const tail = await callGetOutput({ sessionId: 'test-session', tail: 10 });
      expect(tail).toMatchObject({ entries: [], nextSince: 0, hasMore: false, dropped: 0 });
      expect(tail.note).toBeUndefined();
      expect(content.hasMore).toBe(false);
      expect(content.dropped).toBe(0);
    });
  });
});
