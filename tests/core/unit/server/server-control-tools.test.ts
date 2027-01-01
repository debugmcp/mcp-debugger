/**
 * Server debugging control tools tests
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Server } from '@modelcontextprotocol/server';
import { DebugMcpServer } from '../../../../src/server.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { Breakpoint, SessionLifecycleState } from '@debugmcp/shared';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';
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

// Mock dependencies
vi.mock('@modelcontextprotocol/server', async () =>
  (await import('../../../test-utils/mocks/sdk-server-module.js')).sdkServerModuleMock());
vi.mock('@modelcontextprotocol/server/stdio');
vi.mock('../../../../src/session/session-manager.js');
vi.mock('../../../../src/container/dependencies.js');

describe('Server Control Tools Tests', () => {
  let mockServer: MockServer;
  let mockSessionManager: MockSessionManager;
  let mockDependencies: Dependencies;
  let callToolHandler: CallToolHandler;

  beforeEach(() => {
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

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('set_breakpoint', () => {
    it.each([
      [true, 'adapter-default', true, 'Unbound breakpoint'],
      [true, 'adapter-default', false, 'Invalid condition'],
      [true, 'autoAttachChildProcesses: false', true],
      [true, undefined, false],
      [false, 'autoAttachChildProcesses: false', false]
    ] as const)('scopes the unbound hint to attach=%s, child opt-out=%s (#1522)', async (attachMode, childDebuggingOptedOut, hint, message = 'Unbound breakpoint') => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session', language: 'javascript', state: 'running', sessionLifecycle: 'ACTIVE',
        run: { attachMode, childDebuggingOptedOut }
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: { id: 'bp', file: '/worker.js', line: 3, verified: false, message }
      });
      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'set_breakpoint', arguments: { sessionId: 'test-session', file: '/worker.js', line: 3 } }
      });
      const answer = JSON.parse(result.content[0].text);
      expect(answer.message).toBe(message);
      expect(answer.warning.includes("If a breakpoint's code runs only in a process the target starts")).toBe(hint);
    });

    it('stores a breakpoint on a TERMINATED session for the next launch (issue #806)', async () => {
      // The program has exited (or only dry-ran); the breakpoint is queued
      // verified:false and the next launch carries it. Remove/list/clear already
      // accepted this state; set must too.
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        state: 'stopped',
        sessionLifecycle: SessionLifecycleState.TERMINATED
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: { id: 'bp-1', file: '/path/to/test.py', line: 10, verified: false }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'set_breakpoint', arguments: { sessionId: 'test-session', file: '/path/to/test.py', line: 10 } }
      });

      expect(mockSessionManager.setBreakpoint).toHaveBeenCalled();
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.verified).toBe(false);
    });

    it('appends why an unverified breakpoint cannot bind while the launch runs with the debugger off (issue #749)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        state: 'running',
        sessionLifecycle: 'ACTIVE',
        run: { launchDebuggerOff: true }
      });
      // The request still went to the adapter; its own answer is kept.
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: { id: 'bp-1', file: '/path/to/test.py', line: 10, verified: false, message: 'Unbound breakpoint' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'set_breakpoint', arguments: { sessionId: 'test-session', file: '/path/to/test.py', line: 10 } }
      });

      expect(mockSessionManager.setBreakpoint).toHaveBeenCalled();
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.verified).toBe(false);
      expect(content.warning).toContain('Unbound breakpoint');
      expect(content.warning).toContain(ErrorMessages.debuggerOffForLaunch);
    });

    it('keeps the adapter message of a verified line breakpoint in message, out of warning (issue #1144)', async () => {
      // CodeLLDB says "Resolved locations: 1" on a bind that worked.
      mockSessionManager.getSession.mockReturnValue({ run: {}, id: 'test-session', state: 'running', sessionLifecycle: 'ACTIVE' });
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: { id: 'bp-1', file: '/path/to/main.cpp', line: 10, verified: true, message: 'Resolved locations: 1' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'set_breakpoint', arguments: { sessionId: 'test-session', file: '/path/to/main.cpp', line: 10 } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.verified).toBe(true);
      expect(content.message).toBe('Resolved locations: 1');
      expect(content).not.toHaveProperty('warning');
    });

    it('says only that breakpoints cannot bind on a session that is paused — a stop did land (issue #749)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        state: 'paused',
        sessionLifecycle: 'ACTIVE',
        run: { launchDebuggerOff: true }
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: { id: 'bp-1', file: '/path/to/test.py', line: 10, verified: false, message: 'Unbound breakpoint' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'set_breakpoint', arguments: { sessionId: 'test-session', file: '/path/to/test.py', line: 10 } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.warning).toContain(ErrorMessages.debuggerOffForLaunchPaused);
      expect(content.warning).not.toMatch(/no stop is expected/);
    });

    it('adds no debugger-off note once the launch is over — a queued breakpoint is an ordinary one (issue #749)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        state: 'stopped',
        sessionLifecycle: 'ACTIVE',
        run: { launchDebuggerOff: true }
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: { id: 'bp-1', file: '/path/to/test.py', line: 10, verified: false }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'set_breakpoint', arguments: { sessionId: 'test-session', file: '/path/to/test.py', line: 10 } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.warning).toBeUndefined();
    });

    it('adds no debugger-off note to a breakpoint the adapter verified anyway (issue #749)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        state: 'running',
        sessionLifecycle: 'ACTIVE',
        run: { launchDebuggerOff: true }
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: { id: 'bp-1', file: '/path/to/test.py', line: 10, verified: true }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'set_breakpoint', arguments: { sessionId: 'test-session', file: '/path/to/test.py', line: 10 } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.verified).toBe(true);
      expect(content.warning).toBeUndefined();
    });

    it('should set breakpoint successfully', async () => {
      const mockBreakpoint: Breakpoint = {
        id: 'bp-1',
        file: '/path/to/test.py',
        line: 10,
        verified: true
      };
      
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({ breakpoint: mockBreakpoint });
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'set_breakpoint',
          arguments: {
            sessionId: 'test-session',
            file: '/path/to/test.py',
            line: 10
          }
        }
      });
      
      expect(mockSessionManager.setBreakpoint).toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({
          file: expect.stringContaining('/path/to/test.py'),
          line: 10
        })
      );
      
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.breakpointId).toBe('bp-1');
      expect(content.message).toContain('Breakpoint set at /path/to/test.py:10');
    });

    it('should handle conditional breakpoints', async () => {
      const mockBreakpoint: Breakpoint = {
        id: 'bp-2',
        file: '/path/to/test.py',
        line: 20,
        condition: 'x > 10',
        verified: true
      };
      
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({ breakpoint: mockBreakpoint });
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'set_breakpoint',
          arguments: {
            sessionId: 'test-session',
            file: '/path/to/test.py',
            line: 20,
            condition: 'x > 10'
          }
        }
      });
      
      expect(mockSessionManager.setBreakpoint).toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({
          file: expect.stringContaining('/path/to/test.py'),
          line: 20,
          condition: 'x > 10'
        })
      );
    });

    it('should pass suspendPolicy to SessionManager', async () => {
      const mockBreakpoint = {
        id: 'bp-3',
        file: '/path/to/test.py',
        line: 30,
        suspendPolicy: 'thread' as const,
        verified: true
      };

      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.setBreakpoint.mockResolvedValue({ breakpoint: mockBreakpoint });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'set_breakpoint',
          arguments: {
            sessionId: 'test-session',
            file: '/path/to/test.py',
            line: 30,
            suspendPolicy: 'thread'
          }
        }
      });

      expect(mockSessionManager.setBreakpoint).toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({
          file: expect.stringContaining('/path/to/test.py'),
          line: 30,
          suspendPolicy: 'thread'
        })
      );
    });

    it('should handle SessionManager errors', async () => {
      // Mock getSession to return null - session not found
      mockSessionManager.getSession.mockReturnValue(null);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'set_breakpoint',
          arguments: {
            sessionId: 'test-session',
            file: '/path/to/test.py',
            line: 10
          }
        }
      });
      
      // The server now returns a success response with error message instead of throwing
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: test-session');
    });
  });

  describe('start_debugging', () => {
    it('relaunches a TERMINATED session, after a dry run or a finished program (issue #793)', async () => {
      // A dry run and a run to completion both end lifecycle-TERMINATED with the
      // session still present: the between-launches state, not a closed session.
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        state: 'stopped',
        sessionLifecycle: SessionLifecycleState.TERMINATED
      });
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { reason: 'breakpoint' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: { sessionId: 'test-session', scriptPath: '/path/to/test.py' }
        }
      });

      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined
      );
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.state).toBe('paused');
    });

    it('hoists pending to the top level when the launch answers while the program still runs (issue #815)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      const message =
        'Debugging started for /path/to/server.py. Current state: running. The program is running and nothing is armed to stop it';
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message, pending: true }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: { sessionId: 'test-session', scriptPath: '/path/to/server.py' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.state).toBe('running');
      expect(content.pending).toBe(true);
      expect(content.message).toBe(message);
      expect(content.data.pending).toBe(true);
    });

    it('should start debugging successfully', async () => {
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Debugging started' }
      });
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            args: ['--debug'],
            dapLaunchArgs: {
              stopOnEntry: true,
              justMyCode: false
            }
          }
        }
      });
      
      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        ['--debug'],
        { stopOnEntry: true, justMyCode: false },
        undefined,
        undefined,
        undefined
      );

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.state).toBe('running');
    });

    it('should pass breakOnExceptions through to the session manager', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Debugging started' }
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            breakOnExceptions: 'uncaught'
          }
        }
      });

      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        undefined,
        undefined,
        undefined,
        undefined,
        'uncaught'
      );
    });

    it('should reject a non-object adapterLaunchConfig', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });

      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            adapterLaunchConfig: [1, 2]
          }
        }
      })).rejects.toThrow(/adapterLaunchConfig must be an object/);

      expect(mockSessionManager.startDebugging).not.toHaveBeenCalled();
    });

    it('should reject an invalid breakOnExceptions value', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });

      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            breakOnExceptions: 'sometimes'
          }
        }
      })).rejects.toThrow(/breakOnExceptions must be one of/);

      expect(mockSessionManager.startDebugging).not.toHaveBeenCalled();
    });

    it('does not turn user text containing "closed" into a session failure payload', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });

      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            breakOnExceptions: 'closed'
          }
        }
      })).rejects.toThrow(/breakOnExceptions must be one of/);

      expect(mockSessionManager.startDebugging).not.toHaveBeenCalled();
    });

    it('honors breakOnExceptions nested inside dapLaunchArgs with a warning (#305)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Debugging started' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            dapLaunchArgs: { stopOnEntry: false, breakOnExceptions: 'none' }
          }
        }
      });

      // The nested value is honored and stripped from the forwarded launch args.
      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        undefined,
        { stopOnEntry: false },
        undefined,
        undefined,
        'none'
      );
      const content = JSON.parse(result.content[0].text);
      expect(content.warning).toMatch(/breakOnExceptions is a top-level start_debugging parameter/);
      expect(content.warning).toContain("'none'");
    });

    it('prefers the top-level breakOnExceptions when both placements are given', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Debugging started' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            breakOnExceptions: 'all',
            dapLaunchArgs: { breakOnExceptions: 'none' }
          }
        }
      });

      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        undefined,
        {},
        undefined,
        undefined,
        'all'
      );
      const content = JSON.parse(result.content[0].text);
      expect(content.warning).toMatch(/top-level value wins/);
      expect(content.warning).toContain("'all'");
      expect(content.warning).toContain("'none'");
    });

    it('rejects an invalid nested breakOnExceptions like an invalid top-level one', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });

      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            dapLaunchArgs: { breakOnExceptions: 'sometimes' }
          }
        }
      })).rejects.toThrow(/breakOnExceptions must be one of/);

      expect(mockSessionManager.startDebugging).not.toHaveBeenCalled();
    });

    it('strips other misplaced top-level keys from dapLaunchArgs with a warning', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Debugging started' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            dapLaunchArgs: { stopOnEntry: true, dryRunSpawn: true, scriptPath: '/elsewhere.py' }
          }
        }
      });

      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        undefined,
        { stopOnEntry: true },
        undefined,
        undefined,
        undefined
      );
      const content = JSON.parse(result.content[0].text);
      expect(content.warning).toMatch(/'dryRunSpawn' is a top-level start_debugging parameter/);
      expect(content.warning).toMatch(/'scriptPath' is a top-level start_debugging parameter/);
    });

    it.each([
      ['stopOnEntry', true, 'true'],
      ['stopOnEntry', false, 'false'],
      ['justMyCode', false, 'false'],
      ['justMyCode', true, 'true'],
      ['noDebug', true, 'true'],
      ['noDebug', false, 'false']
    ] as const)('reads top-level %s=%s on start_debugging with factual wording, including string coercion (#1524)', async (key, expectedBool, coercedString) => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockImplementation(
        async (_id: string, _script: string, _args: unknown, dapLaunchArgs?: Record<string, unknown>) =>
          dapLaunchArgs?.[key] === expectedBool
            ? { success: true, state: 'running', data: { message: `Received ${key}=${String(expectedBool)}` } }
            : { success: true, state: 'running', data: { message: `Dropped ${key}` } }
      );

      for (const rawValue of [expectedBool, coercedString]) {
        const result = await callToolHandler({
          method: 'tools/call',
          params: {
            name: 'start_debugging',
            arguments: {
              sessionId: 'test-session',
              scriptPath: '/path/to/app',
              [key]: rawValue
            }
          }
        });

        const content = JSON.parse(result.content[0].text);
        expect(content.success).toBe(true);
        expect(content.message).toBe(`Received ${key}=${String(expectedBool)}`);
        expect(content.warning).toBe(`Read top-level ${key} as dapLaunchArgs.${key}=${String(expectedBool)}. Pass it inside dapLaunchArgs.`);
      }
    });

    it.each([
      ['stopOnEntry', false, true],
      ['justMyCode', true, false],
      ['noDebug', false, true]
    ] as const)('keeps dapLaunchArgs.%s and ignores top-level when both placements are given (#1524)', async (key, nested, topLevel) => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockImplementation(
        async (_id: string, _script: string, _args: unknown, dapLaunchArgs?: Record<string, unknown>) => ({
          success: true,
          state: 'running',
          data: { message: `Effective ${key}=${String(dapLaunchArgs?.[key])}` }
        })
      );

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/app',
            [key]: topLevel,
            dapLaunchArgs: { [key]: nested }
          }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.message).toBe(`Effective ${key}=${String(nested)}`);
      expect(content.warning).toBe(
        `${key} was passed in both dapLaunchArgs (${String(nested)}) and at the top level (${String(topLevel)}); kept dapLaunchArgs.${key} and ignored the top-level value. Pass it inside dapLaunchArgs.`
      );
    });

    it('treats dapLaunchArgs: null as absent and still copies a valid top-level alias (#1524)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockImplementation(
        async (_id: string, _script: string, _args: unknown, dapLaunchArgs?: Record<string, unknown>) => ({
          success: true,
          state: 'running',
          data: { message: `Received noDebug=${String(dapLaunchArgs?.noDebug)}` }
        })
      );

      const withAlias = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/app',
            noDebug: true,
            dapLaunchArgs: null
          }
        }
      });

      const content = JSON.parse(withAlias.content[0].text);
      expect(content.success).toBe(true);
      expect(content.message).toBe('Received noDebug=true');
      expect(content.warning).toBe('Read top-level noDebug as dapLaunchArgs.noDebug=true. Pass it inside dapLaunchArgs.');

      const withoutAlias = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/app',
            dapLaunchArgs: null
          }
        }
      });

      const bareContent = JSON.parse(withoutAlias.content[0].text);
      expect(bareContent.success).toBe(true);
      expect(bareContent.message).toBe('Received noDebug=undefined');
      expect(bareContent.warning).toBeUndefined();
    });

    it.each([
      ['array', []],
      ['string', 'nope'],
      ['number', 7]
    ] as const)('refuses malformed dapLaunchArgs (%s) with InvalidParams alongside a valid top-level alias (#1524)', async (_label, badBag) => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });

      let thrown: unknown;
      try {
        await callToolHandler({
          method: 'tools/call',
          params: {
            name: 'start_debugging',
            arguments: {
              sessionId: 'test-session',
              scriptPath: '/path/to/app',
              noDebug: true,
              dapLaunchArgs: badBag
            }
          }
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toMatchObject({
        code: -32602,
        message: expect.stringContaining('dapLaunchArgs must be an object when provided')
      });
      expect(mockSessionManager.startDebugging).not.toHaveBeenCalled();
    });

    it.each([
      ['stopOnEntry', 'sometimes'],
      ['justMyCode', 'sometimes'],
      ['noDebug', 'sometimes'],
      ['noDebug', null]
    ] as const)(
      'refuses a non-boolean top-level %s (%j) on start_debugging with InvalidParams (#1524)',
      async (key, badValue) => {
        mockSessionManager.getSession.mockReturnValue({
          run: {},
          id: 'test-session',
          sessionLifecycle: 'ACTIVE'
        });

        let thrown: unknown;
        try {
          await callToolHandler({
            method: 'tools/call',
            params: {
              name: 'start_debugging',
              arguments: {
                sessionId: 'test-session',
                scriptPath: '/path/to/app',
                [key]: badValue
              }
            }
          });
        } catch (error) {
          thrown = error;
        }

        expect(thrown).toMatchObject({
          code: -32602,
          message: expect.stringContaining(`${key} must be a boolean when provided`)
        });
        expect(mockSessionManager.startDebugging).not.toHaveBeenCalled();
      }
    );

    it('passes legitimate DAP launch keys through untouched with no warning', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Debugging started' }
      });

      const dapLaunchArgs = {
        stopOnEntry: true,
        justMyCode: false,
        program: '/target/debug/app',
        cwd: '/work',
        args: ['--flag'],
        env: { RUST_LOG: 'debug' }
      };
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            dapLaunchArgs
          }
        }
      });

      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        undefined,
        dapLaunchArgs,
        undefined,
        undefined,
        undefined
      );
      const content = JSON.parse(result.content[0].text);
      expect(content.warning).toBeUndefined();
    });

    it('should handle dry run mode', async () => {
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      // A dry run answers with the session's own state (issue #812); the
      // handler passes it and the data through.
      mockSessionManager.startDebugging.mockResolvedValue({
        success: true,
        state: 'created',
        data: { dryRun: true, command: 'python /path/to/test.py' }
      });
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py',
            dryRunSpawn: true
          }
        }
      });
      
      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        undefined,
        undefined,
        true,
        undefined,
        undefined
      );
      
      const content = JSON.parse(result.content[0].text);
      expect(content.data.dryRun).toBe(true);
      expect(content.state).toBe('created');
    });

    it('should handle SessionManager errors', async () => {
      // Mock getSession to return null - session not found
      mockSessionManager.getSession.mockReturnValue(null);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'test-session',
            scriptPath: '/path/to/test.py'
          }
        }
      });
      
      // The server now returns a success response with error message instead of throwing
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: test-session');
      expect(content.state).toBe('stopped');
    });
  });

  describe('step operations', () => {
    // The it.each tables below index the session-manager mock by method name;
    // a plain string column would widen to `string` and lose the key check.
    type StepMethod = 'stepOver' | 'stepInto' | 'stepOut';

    it.each<[string, StepMethod, string]>([
      ['step_over', 'stepOver', 'Stepped over'],
      ['step_into', 'stepInto', 'Stepped into'],
      ['step_out', 'stepOut', 'Stepped out']
    ])('should handle %s successfully', async (toolName, methodName, expectedMessage) => {
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      const stepResult = { success: true, state: 'stopped' };
      mockSessionManager[methodName].mockResolvedValue(stepResult);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { sessionId: 'test-session' }
        }
      });
      
      expect(mockSessionManager[methodName]).toHaveBeenCalledWith('test-session');
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.message).toBe(expectedMessage);
    });

    it.each<[string, StepMethod, string]>([
      ['step_over', 'stepOver', 'Stepped over'],
      ['step_into', 'stepInto', 'Stepped into'],
      ['step_out', 'stepOut', 'Stepped out']
    ])('keeps the %s wording for an ordinary stop that carries a message (issue #574)', async (toolName, methodName, expectedMessage) => {
      // The other direction of the state gate. The controller owns the step
      // wording (issue #678 review): its own message for an ordinary stop is
      // the user-facing 'Stepped over', and the handler passes data.message
      // through whenever the controller set one.
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager[methodName].mockResolvedValue({
        success: true,
        state: 'paused',
        data: {
          message: expectedMessage,
          location: { file: '/app/main.py', line: 12, column: 1 }
        }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.message).toBe(expectedMessage);
      expect(content.location).toEqual({ file: '/app/main.py', line: 12, column: 1 });
      expect(content.pending).toBeUndefined();
    });

    it.each<{ toolName: string; methodName: StepMethod; state: string }>([
      { toolName: 'step_over', methodName: 'stepOver', state: 'stopped' },
      { toolName: 'step_into', methodName: 'stepInto', state: 'stopped' },
      { toolName: 'step_out', methodName: 'stepOut', state: 'stopped' },
      // ERROR, not STOPPED, is where the core puts an unexpected adapter exit
      // (non-zero code, or none at all) — so a step that died with the proxy
      // lands here, and the gate has to cover it too.
      { toolName: 'step_over', methodName: 'stepOver', state: 'error' },
      { toolName: 'step_into', methodName: 'stepInto', state: 'error' },
      { toolName: 'step_out', methodName: 'stepOut', state: 'error' }
    ])('surfaces the controller message when $toolName ended the session in $state (issue #574)', async ({ toolName, methodName, state }) => {
      // A step the debuggee did not survive settles with 'Step completed as
      // session terminated.' and no `pending` marker. The hard-coded
      // "Stepped over" used to overwrite it, leaving `state` the only clue.
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager[methodName].mockResolvedValue({
        success: true,
        state,
        data: { message: 'Step completed as session terminated.' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.message).toBe('Step completed as session terminated.');
      expect(content.pending).toBeUndefined();
    });

    it('hoists exitCode onto terminal step responses (issue #1177) and preserves paused state on refused steps (issue #1179)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.stepOver.mockResolvedValueOnce({
        success: true,
        state: 'stopped',
        data: {
          message: 'The step did not pause. The program ran to completion (exit code 0).',
          exitCode: 0
        }
      });

      const ended = await callToolHandler({
        method: 'tools/call',
        params: { name: 'step_over', arguments: { sessionId: 'test-session' } }
      });
      const endedJson = JSON.parse(ended.content[0].text);
      expect(endedJson).toMatchObject({
        success: true,
        state: 'stopped',
        exitCode: 0,
        message: 'The step did not pause. The program ran to completion (exit code 0).'
      });

      mockSessionManager.stepOut.mockResolvedValueOnce({
        success: false,
        state: 'paused',
        error: "The debug adapter refused the step: Failed command 'stepOut' : 0x80004005. Nothing ran; the program is still paused."
      });
      const refused = await callToolHandler({
        method: 'tools/call',
        params: { name: 'step_out', arguments: { sessionId: 'test-session' } }
      });
      const refusedJson = JSON.parse(refused.content[0].text);
      expect(refusedJson).toMatchObject({
        success: false,
        state: 'paused'
      });
      expect(refusedJson.error).toContain('Nothing ran; the program is still paused');
    });

    it.each<[string, StepMethod]>([
      ['step_over', 'stepOver'],
      ['step_into', 'stepInto'],
      ['step_out', 'stepOut']
    ])('should handle %s errors', async (toolName, methodName) => {
      // Mock getSession to return null - session not found
      mockSessionManager.getSession.mockReturnValue(null);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { sessionId: 'test-session' }
        }
      });
      
      // The server now returns a success response with error message instead of throwing
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: test-session');
    });

    it.each<[string, StepMethod]>([
      ['step_over', 'stepOver'],
      ['step_into', 'stepInto'],
      ['step_out', 'stepOut']
    ])('should surface a pending %s truthfully while the program is still running', async (toolName, methodName) => {
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      // A step that outlives the grace window resolves with a pending marker
      const stepResult = {
        success: true,
        state: 'running',
        data: { message: ErrorMessages.stepStillRunning(5), pending: true }
      };
      mockSessionManager[methodName].mockResolvedValue(stepResult);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.state).toBe('running');
      expect(content.pending).toBe(true);
      // The truthful still-running message must replace the default "Stepped X"
      expect(content.message).toBe(ErrorMessages.stepStillRunning(5));
      // No stop yet, so there is no location to report
      expect(content.location).toBeUndefined();
    });

    it.each<[string, StepMethod]>([
      ['step_over', 'stepOver'],
      ['step_into', 'stepInto'],
      ['step_out', 'stepOut']
    ])('should handle %s failure responses', async (toolName, methodName) => {
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      const stepResult = { success: false, state: 'error', error: 'Not paused' };
      mockSessionManager[methodName].mockResolvedValue(stepResult);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { sessionId: 'test-session' }
        }
      });
      
      // The failure envelope carries the reason AND the state the controller
      // observed (issue #638).
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toBe('Not paused');
      expect(content.state).toBe('error');
      expect(content.message).toBeUndefined();
    });
  });

  describe('continue_execution', () => {
    it('should continue execution successfully', async () => {
      // Mock session validation
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE' // Not terminated
      });
      mockSessionManager.continue.mockResolvedValue({
        success: true,
        state: 'running'
      });
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'continue_execution',
          arguments: { sessionId: 'test-session' }
        }
      });
      
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.message).toBe('Continued execution');
      expect(content.state).toBe('running');
    });

    it('reports the reason and state when continue fails (issue #638)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.continue.mockResolvedValue({
        success: false,
        error: 'Not paused',
        state: 'running'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'continue_execution',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content).toEqual({ success: false, error: 'Not paused', state: 'running' });
    });

    it('should handle continue errors', async () => {
      // Mock getSession to return null - session not found
      mockSessionManager.getSession.mockReturnValue(null);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'continue_execution',
          arguments: { sessionId: 'test-session' }
        }
      });
      
      // The server now returns a success response with error message instead of throwing
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: test-session');
    });
  });

  describe('wait_for_stop (issue #849)', () => {
    it('reaches the session manager with the coerced timeout and the request signal', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        state: 'running',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.waitForStop.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Paused (breakpoint)', lastStop: { reason: 'breakpoint', threadId: 1, timestamp: 1 } }
      });
      const controller = new AbortController();

      const result = await callToolHandler({
        method: 'tools/call',
        // A string: the double-stringify quirk (anthropics/claude-code#11359) the schema-driven coercion exists for.
        params: { name: 'wait_for_stop', arguments: { sessionId: 'test-session', timeout: '45000' } }
      }, { mcpReq: { signal: controller.signal } });

      expect(mockSessionManager.waitForStop).toHaveBeenCalledWith('test-session', 45000, controller.signal);
      const content = JSON.parse(result.content[0].text);
      expect(content).toMatchObject({ success: true, state: 'paused', lastStop: { reason: 'breakpoint' } });
    });

    it('requires only sessionId', async () => {
      await expect(callToolHandler({
        method: 'tools/call',
        params: { name: 'wait_for_stop', arguments: {} }
      })).rejects.toThrow(/sessionId/);
    });
  });

  describe('pause_execution', () => {
    it('should pause execution successfully', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        state: 'running',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.pause.mockResolvedValue({
        success: true,
        state: 'paused'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'pause_execution',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.pause).toHaveBeenCalledWith('test-session', undefined);
    });

    it('should pause a specific thread when threadId is provided', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        state: 'running',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.pause.mockResolvedValue({
        success: true,
        state: 'paused'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'pause_execution',
          arguments: { sessionId: 'test-session', threadId: 42 }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.pause).toHaveBeenCalledWith('test-session', 42);
    });

    it('should handle pause on non-existent session', async () => {
      mockSessionManager.getSession.mockReturnValue(null);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'pause_execution',
          arguments: { sessionId: 'non-existent' }
        }
      });

      // Session-lifecycle failures surface as structured results, not protocol errors
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: non-existent');
    });

    it('should handle pause on terminated session', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.TERMINATED
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'pause_execution',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session is terminated: test-session');
    });
  });

  describe('list_threads', () => {
    it('should list threads successfully', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        state: 'paused',
        sessionLifecycle: 'ACTIVE'
      });
      mockSessionManager.listThreads.mockResolvedValue({ threads: [
        { id: 1, name: 'main' },
        { id: 2, name: 'AWT-EventQueue-0' },
      ] });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_threads',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.threads).toHaveLength(2);
      expect(content.threads[0]).toEqual({ id: 1, name: 'main' });
      expect(content.threads[1]).toEqual({ id: 2, name: 'AWT-EventQueue-0' });
      expect(mockSessionManager.listThreads).toHaveBeenCalledWith('test-session');
    });

    it('should handle list_threads on non-existent session', async () => {
      mockSessionManager.getSession.mockReturnValue(null);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_threads',
          arguments: { sessionId: 'test-session' }
        }
      });

      // Session-lifecycle failures surface as structured results, not protocol errors
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session not found: test-session');
    });

    it('should handle list_threads on terminated session', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.TERMINATED
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_threads',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session is terminated: test-session');
    });

    it('should reject list_threads with missing sessionId', async () => {
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_threads',
          arguments: {}
        }
      })).rejects.toThrow('Missing required parameter: sessionId');
    });
  });
  describe('tools that need a live debuggee still refuse a TERMINATED session (issue #793)', () => {
    it.each(['continue_execution', 'step_over', 'step_into', 'step_out'])('%s answers Session is terminated', async (name) => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: SessionLifecycleState.TERMINATED
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name, arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('Session is terminated: test-session');
    });
  });
});
