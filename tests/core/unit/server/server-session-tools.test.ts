/**
 * Server session management tools tests
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Server, ProtocolError } from '@modelcontextprotocol/server';
import { DebugMcpServer } from '../../../../src/server.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { DebugSessionInfo, DebugLanguage, SessionState } from '@debugmcp/shared';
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

describe('Server Session Tools Tests', () => {
  let mockServer: MockServer;
  let mockSessionManager: MockSessionManager;
  let mockDependencies: Dependencies;
  let callToolHandler: CallToolHandler;
  let server: DebugMcpServer;
  let sessionRemovedListener: (sessionId: string) => void;

  beforeEach(() => {
    mockDependencies = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(mockDependencies);
    
    mockServer = createMockServer();
    vi.mocked(Server).mockImplementation(function() { return mockServer as any; });

    const mockStdioTransport = createMockStdioTransport();
    vi.mocked(StdioServerTransport).mockImplementation(function() { return mockStdioTransport as any; });

    mockSessionManager = createMockSessionManager(mockDependencies.adapterRegistry);
    mockSessionManager.on.mockImplementation((event: string, listener: (...args: any[]) => void) => {
      if (event === 'session-removed') {
        sessionRemovedListener = listener;
      }
    });
    vi.mocked(SessionManager).mockImplementation(function() { return mockSessionManager as any; });
    
    server = createDebugServerWithFacade();
    callToolHandler = getToolHandlers(mockServer).callToolHandler;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('create_debug_session', () => {
    it('should create session with valid config', async () => {
      const mockSessionInfo: DebugSessionInfo = {
        id: 'test-session-123',
        name: 'Test Session',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      
      mockSessionManager.createSession.mockResolvedValue(mockSessionInfo);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            name: 'Test Session',
            executablePath: '/usr/bin/python3'
          }
        }
      });
      
      expect(mockSessionManager.createSession).toHaveBeenCalledWith({
        language: 'python',
        name: 'Test Session',
        executablePath: '/usr/bin/python3'
      });
      
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.sessionId).toBe('test-session-123');
      expect(content.message).toContain('Created python debug session');
    });

    it('should handle invalid language parameter', async () => {
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'java' // Invalid language
          }
        }
      })).rejects.toThrow(ProtocolError);
      
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'java'
          }
        }
      })).rejects.toThrow("Language 'java' is not supported");
    });

    it('should handle SessionManager creation errors', async () => {
      mockSessionManager.createSession.mockRejectedValue(new Error('Session creation failed'));
      
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python'
          }
        }
      })).rejects.toThrow(/Session creation failed/);
      
      expect(mockDependencies.logger.error).toHaveBeenCalledWith(
        'Failed to create debug session',
        expect.objectContaining({ error: 'Session creation failed' })
      );
    });

    it('should generate default session name if not provided', async () => {
      const mockSessionInfo: DebugSessionInfo = {
        id: 'test-session-123',
        name: 'Debug-1234567890',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date()
      };
      
      mockSessionManager.createSession.mockResolvedValue(mockSessionInfo);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python'
            // name not provided
          }
        }
      });
      
      const createCall = mockSessionManager.createSession.mock.calls[0][0];
      expect(createCall.name).toMatch(/^python-debug-\d+$/);
    });
  });

  describe('list_debug_sessions', () => {
    it('should list all sessions successfully', async () => {
      const mockSessions: DebugSessionInfo[] = [
        {
          id: 'session-1',
          name: 'Session 1',
          language: 'python' as DebugLanguage,
          state: 'running' as SessionState,
          createdAt: new Date(),
          updatedAt: new Date()
        },
        {
          id: 'session-2',
          name: 'Session 2',
          language: 'python' as DebugLanguage,
          state: 'stopped' as SessionState,
          createdAt: new Date()
        }
      ];
      
      mockSessionManager.getAllSessions.mockReturnValue(mockSessions);
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_debug_sessions',
          arguments: {}
        }
      });
      
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.sessions).toHaveLength(2);
      expect(content.count).toBe(2);
    });

    it('carries parentSessionId on a child row only (session tree, issue #1081)', async () => {
      const mockSessions: DebugSessionInfo[] = [
        {
          id: 'root-1',
          name: 'python-debug-1',
          language: 'python' as DebugLanguage,
          state: 'paused' as SessionState,
          createdAt: new Date()
        },
        {
          id: 'child-1',
          name: 'Subprocess 4242',
          language: 'python' as DebugLanguage,
          state: 'running' as SessionState,
          createdAt: new Date(),
          parentSessionId: 'root-1'
        }
      ];
      mockSessionManager.getAllSessions.mockReturnValue(mockSessions);

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_debug_sessions', arguments: {} }
      });

      const content = JSON.parse(result.content[0].text);
      const [rootRow, childRow] = content.sessions;
      expect(childRow.parentSessionId).toBe('root-1');
      expect(rootRow).not.toHaveProperty('parentSessionId');
    });

    it('should handle SessionManager errors', async () => {
      mockSessionManager.getAllSessions.mockImplementation(() => {
        throw new Error('Failed to get sessions');
      });
      
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_debug_sessions',
          arguments: {}
        }
      })).rejects.toThrow(/Failed to get sessions/);
    });
  });

  describe('close_debug_session', () => {

    it('should close session successfully', async () => {
      mockSessionManager.closeDebugSession.mockResolvedValue({ closed: true, closedSessionIds: ['test-session'] });
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'close_debug_session',
          arguments: { sessionId: 'test-session' }
        }
      });
      
      const content = JSON.parse(result.content[0].text);
      expect(content).toEqual({ success: true, message: 'Closed debug session: test-session' });
    });

    it('answers the tree fields of a close and forgets every closed output resource (issue #1081)', async () => {
      mockSessionManager.closeDebugSession.mockImplementation(async () => {
        const closedSessionIds = ['grandchild', 'child', 'test-session'];
        closedSessionIds.forEach(sessionRemovedListener);
        return { closed: true, closedSessionIds, childrenClosed: 2, released: true };
      });
      const forget = vi.spyOn(server.notifications, 'forgetUri');
      const announce = vi.spyOn(server.notifications, 'resourcesChanged');

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content).toEqual({ success: true, message: 'Closed debug session: test-session', childrenClosed: 2, released: true });
      expect(forget.mock.calls.map(([uri]) => uri)).toEqual([
        'debug://sessions/grandchild/output',
        'debug://sessions/child/output',
        'debug://sessions/test-session/output'
      ]);
      // Once per removal, with no duplicate notification from the handler.
      expect(announce).toHaveBeenCalledTimes(3);
    });

    it('says what is seen of what the closed root\'s attach left in its target, the field detach carries (issue #1261)', async () => {
      const atEnd = vi.fn(async () => 'not listening: 127.0.0.1:9229 no longer accepts connections');
      mockSessionManager.closeDebugSession.mockResolvedValue({
        closed: true,
        closedSessionIds: ['test-session'],
        released: true,
        attachFootprint: { field: 'inspector', atAttach: 'signalled: an inspector answers on 127.0.0.1:9229 now', atEnd }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'test-session' } }
      });

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true,
        message: 'Closed debug session: test-session',
        released: true,
        inspector: 'not listening: 127.0.0.1:9229 no longer accepts connections'
      });
      expect(atEnd).toHaveBeenCalledTimes(1);
    });

    it('says the release was not confirmed, why, and what closing the connection can have done (issues #1148, #1325)', async () => {
      mockSessionManager.closeDebugSession.mockResolvedValue({
        closed: true, closedSessionIds: ['test-session'], releaseUnconfirmed: 'no answer within 10000 ms'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'test-session' } }
      });

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: true,
        message: 'Closed debug session: test-session',
        warning: 'The debug adapter did not confirm that it released the process (no answer within 10000 ms). ' +
          'The connection to the adapter was closed: if the adapter belongs to the target (it was listening before this ' +
          "session attached), the target's debug port may have closed with it. Whether the process is still running is not known"
      });
    });

    it("does not say the connection was closed when stopping the worker failed: it says that, and why (issue #1325)", async () => {
      mockSessionManager.closeDebugSession.mockResolvedValue({
        closed: true, closedSessionIds: ['test-session'], releaseUnconfirmed: 'no answer within 10000 ms', stopFailed: 'kill EPERM'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'test-session' } }
      });

      const warning = JSON.parse(result.content[0].text).warning as string;
      expect(warning).toBe(
        'The debug adapter did not confirm that it released the process (no answer within 10000 ms). Stopping the debugger ' +
        'failed, so whether its connection to the adapter was closed, and with it a debug port that belongs ' +
        'to the target, is not known. Whether the process is still running is not known'
      );
      expect(warning).not.toContain('The connection to the adapter was closed');
    });

    it.each([
      ['a confirmed release', { releasedSessionIds: ['test-session'], released: true as const }, { released: true }],
      ["the program's reported exit", { processEnded: true as const }, { processEnded: true }]
    ])('says stopping the worker failed beside %s too (issue #1325)', async (_fate, fate, fields) => {
      // A close that joined a detach whose stop failed, and whose own stop then failed as well.
      mockSessionManager.closeDebugSession.mockResolvedValue({
        closed: true, closedSessionIds: ['test-session'], ...fate, stopFailed: 'kill EPERM'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'test-session' } }
      });

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: false,
        message: 'Closed debug session: test-session',
        ...fields,
        detail: 'kill EPERM',
        warning: 'Stopping the debugger failed: the session was removed all the same, and whether its ' +
          'connection to the adapter was closed is not known'
      });
    });

    it('says stopping the worker failed when that is all the close can say, as for a child whose stop failed (issue #1325)', async () => {
      // A child's close whose stop failed claims neither processEnded nor released.
      mockSessionManager.closeDebugSession.mockResolvedValue({
        closed: true, closedSessionIds: ['test-session'], stopFailed: 'child close failed before forwarding'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'test-session' } }
      });

      expect(JSON.parse(result.content[0].text)).toEqual({
        success: false,
        message: 'Closed debug session: test-session',
        detail: 'child close failed before forwarding',
        warning: 'Stopping the debugger failed: the session was removed all the ' +
          'same, and whether its connection to the adapter was closed is not known'
      });
    });

    it("closes through the session manager's close_debug_session ending, which an overlapping close or detach joins (issue #1325)", async () => {
      mockSessionManager.closeDebugSession.mockResolvedValue({ closed: true, closedSessionIds: ['test-session'] });

      await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'test-session' } }
      });

      expect(mockSessionManager.closeDebugSession).toHaveBeenCalledWith('test-session');
      expect(mockSessionManager.closeSessionReporting).not.toHaveBeenCalled();
    });

    it('says processEnded when the close ended a child process', async () => {
      mockSessionManager.closeDebugSession.mockResolvedValue({ closed: true, closedSessionIds: ['child'], processEnded: true });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'close_debug_session', arguments: { sessionId: 'child' } }
      });

      expect(JSON.parse(result.content[0].text)).toEqual({ success: true, message: 'Closed debug session: child', processEnded: true });
    });

    it('should handle session not found', async () => {
      mockSessionManager.closeDebugSession.mockResolvedValue({ closed: false, closedSessionIds: [] });
      
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'close_debug_session',
          arguments: { sessionId: 'non-existent' }
        }
      });
      
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.message).toContain('Failed to close debug session');
    });

    it('should handle SessionManager errors', async () => {
      mockSessionManager.closeDebugSession.mockRejectedValue(new Error('Close failed'));
      
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'close_debug_session',
          arguments: { sessionId: 'test-session' }
        }
      })).rejects.toThrow(/Close failed/);
    });
  });
});
