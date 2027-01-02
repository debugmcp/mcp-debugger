/**
 * Tests for hot_reload tool and attach stopOnEntry behavior
 */
import { classifyAttachAddressing } from '../../../../src/session/attach/attach-addressing.js';
import { RubyAdapterFactory } from '@debugmcp/adapter-ruby';
import { CppAdapterFactory } from '@debugmcp/adapter-cpp';
import { CobolAdapterFactory } from '@debugmcp/adapter-cobol';
import { JavaAdapterFactory } from '@debugmcp/adapter-java';
import { JavascriptAdapterFactory } from '@debugmcp/adapter-javascript';
import { DartAdapterFactory } from '@debugmcp/adapter-dart';
import { PythonAdapterFactory } from '@debugmcp/adapter-python';
import { GoAdapterFactory } from '@debugmcp/adapter-go';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ProtocolError, Server, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { DebugMcpServer } from '../../../../src/server.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { DebugSessionInfo, DebugLanguage, SessionState } from '@debugmcp/shared';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { SessionNotFoundError } from '../../../../src/errors/debug-errors.js';
import {
  createMockDependencies,
  createMockServer,
  createMockSessionManager,
  createMockStdioTransport,
  findTool,
  findToolIn,
  getToolHandlers,
  type CallToolHandler,
  type ListToolsHandler,
  type MockServer,
  type MockSessionManager,
  createDebugServerWithFacade
} from './server-test-helpers.js';

vi.mock('@modelcontextprotocol/server', async () =>
  (await import('../../../test-utils/mocks/sdk-server-module.js')).sdkServerModuleMock());
vi.mock('@modelcontextprotocol/server/stdio');
vi.mock('../../../../src/session/session-manager.js');
vi.mock('../../../../src/container/dependencies.js');

describe('hot_reload and attach stopOnEntry tests', () => {
  let mockServer: MockServer;
  let mockSessionManager: MockSessionManager;
  let mockDependencies: Dependencies;
  let callToolHandler: CallToolHandler;
  let listToolsHandler: ListToolsHandler;

  beforeEach(() => {
    mockDependencies = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(mockDependencies);

    mockServer = createMockServer();
    vi.mocked(Server).mockImplementation(function () { return mockServer as any; });

    const mockStdioTransport = createMockStdioTransport();
    vi.mocked(StdioServerTransport).mockImplementation(function () { return mockStdioTransport as any; });

    mockSessionManager = createMockSessionManager(mockDependencies.adapterRegistry);
    vi.mocked(SessionManager).mockImplementation(function () { return mockSessionManager as any; });

    createDebugServerWithFacade();
    const handlers = getToolHandlers(mockServer);
    callToolHandler = handlers.callToolHandler;
    listToolsHandler = handlers.listToolsHandler;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('set_breakpoint on attach sessions', () => {
    it('skips the host-side file existence check for attach-mode sessions', async () => {
      // Attach targets may run on a remote filesystem (container/pod), so a
      // breakpoint path like /app/app.rb must pass through unchecked.
      mockSessionManager.getSession.mockReturnValue({
        id: 'attach-session',
        sessionLifecycle: 'active',
        run: { attachMode: true }
      });
      mockSessionManager.getSessionPolicy.mockReturnValue({});
      mockSessionManager.setBreakpoint.mockResolvedValue({
        breakpoint: {
          id: 'bp-1',
          file: '/app/app.rb',
          line: 18,
          verified: true
        }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'set_breakpoint',
          arguments: { sessionId: 'attach-session', file: '/app/app.rb', line: 18 }
        }
      });

      const response = JSON.parse(result.content[0].text);
      expect(response.success).toBe(true);
      expect(mockSessionManager.setBreakpoint).toHaveBeenCalledWith(
        'attach-session', expect.objectContaining({ file: '/app/app.rb', line: 18 })
      );
    });
  });

  describe('hot_reload tool registration', () => {
    it('should be listed in available tools', async () => {
      const result = await listToolsHandler({ method: 'tools/list', params: {} });
      const toolNames = result.tools.map((t) => t.name);
      expect(toolNames).toContain('hot_reload');
      expect(toolNames).not.toContain('redefine_classes');
    });

    it('should have correct input schema', async () => {
      const tool = await findTool(listToolsHandler, 'hot_reload');
      expect(tool.inputSchema.required).toEqual(['sessionId']);
      expect(tool.inputSchema.properties?.classesDir).toBeDefined();
      expect(tool.inputSchema.properties?.sinceTimestamp).toBeDefined();
      expect(tool.inputSchema.properties?.timeout).toBeDefined();
    });

    it('evaluate_expression schema should expose a timeout property', async () => {
      const tool = await findTool(listToolsHandler, 'evaluate_expression');
      expect(tool.inputSchema.properties?.timeout).toBeDefined();
    });
  });

  describe('hot_reload tool dispatch', () => {
    it('should call sessionManager.hotReload with correct args', async () => {
      mockSessionManager.hotReload.mockResolvedValue({
        success: true,
        redefined: ['com.example.Foo'],
        redefinedCount: 1,
        skippedNotLoaded: 5,
        failedCount: 0,
        scannedFiles: 6,
        newestTimestamp: 1234567890,
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'hot_reload',
          arguments: {
            sessionId: 'test-session',
            classesDir: '/path/to/classes',
            sinceTimestamp: 1000000,
          },
        },
      });

      expect(mockSessionManager.hotReload).toHaveBeenCalledWith('test-session', { classesDir: '/path/to/classes', sinceTimestamp: 1000000 }, undefined);

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.redefined).toEqual(['com.example.Foo']);
      expect(content.redefinedCount).toBe(1);
      expect(content.newestTimestamp).toBe(1234567890);
    });

    it('passes only the arguments given: sinceTimestamp is the policy\'s to default', async () => {
      mockSessionManager.hotReload.mockResolvedValue({
        success: true,
        redefined: [],
        redefinedCount: 0,
        skippedNotLoaded: 0,
        failedCount: 0,
        scannedFiles: 0,
        newestTimestamp: 0,
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'hot_reload',
          arguments: {
            sessionId: 'test-session',
            classesDir: '/path/to/classes',
          },
        },
      });

      expect(mockSessionManager.hotReload).toHaveBeenCalledWith('test-session', { classesDir: '/path/to/classes' }, undefined);
    });

    it('forwards args.timeout to sessionManager.hotReload (issue #142)', async () => {
      mockSessionManager.hotReload.mockResolvedValue({
        success: true,
        redefined: [],
        redefinedCount: 0,
        skippedNotLoaded: 0,
        failedCount: 0,
        scannedFiles: 0,
        newestTimestamp: 0,
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'hot_reload',
          arguments: {
            sessionId: 'test-session',
            classesDir: '/path/to/classes',
            sinceTimestamp: 1000000,
            timeout: 90000,
          },
        },
      });

      expect(mockSessionManager.hotReload).toHaveBeenCalledWith('test-session', { classesDir: '/path/to/classes', sinceTimestamp: 1000000 }, 90000);
    });

    it('forwards args.timeout to sessionManager.evaluateExpression (issue #142)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        sessionLifecycle: 'active'
      });
      mockSessionManager.evaluateExpression.mockResolvedValue({
        success: true,
        result: '42'
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'evaluate_expression',
          arguments: {
            sessionId: 'test-session',
            expression: '6*7',
            timeout: 120000,
          },
        },
      });

      expect(mockSessionManager.evaluateExpression).toHaveBeenCalledWith(
        'test-session',
        '6*7',
        undefined,
        120000
      );
    });

    it('should propagate errors from sessionManager', async () => {
      mockSessionManager.hotReload.mockRejectedValue(new Error('Session not found'));

      await expect(
        callToolHandler({
          method: 'tools/call',
          params: {
            name: 'hot_reload',
            arguments: {
              sessionId: 'nonexistent',
              classesDir: '/path/to/classes',
            },
          },
        })
      ).rejects.toThrow(/Session not found/);
    });
  });

  describe('create_debug_session attach stopOnEntry', () => {
    const mockSessionInfo: DebugSessionInfo = {
      id: 'attach-session-1',
      name: 'Attach Test',
      language: 'python' as DebugLanguage,
      state: 'created' as SessionState,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    beforeEach(() => {
      mockSessionManager.createSession.mockResolvedValue(mockSessionInfo);
    });

    it('should default stopOnEntry to undefined for attach mode (session manager decides)', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            port: 5009,
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'attach-session-1',
        expect.objectContaining({
          stopOnEntry: undefined,
        })
      );
    });

    it('should forward stopOnEntry=true when explicitly set', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            port: 5009,
            stopOnEntry: true,
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'attach-session-1',
        expect.objectContaining({
          stopOnEntry: true,
        })
      );
    });

    it('should forward verifyTimeout to the session manager (issue #143)', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            port: 5009,
            verifyTimeout: 12000,
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'attach-session-1',
        expect.objectContaining({
          verifyTimeout: 12000,
        })
      );
    });
  });

  describe('attach_to_process stopOnEntry', () => {
    it('should default stopOnEntry to undefined (session manager decides)', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: {
            sessionId: 'test-session',
            port: 5006,
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({
          stopOnEntry: undefined,
        })
      );
    });

    it('should forward stopOnEntry=true when explicitly set', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: {
            sessionId: 'test-session',
            port: 5006,
            stopOnEntry: true,
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({
          stopOnEntry: true,
        })
      );
    });

    it('should forward verifyTimeout to the session manager (issue #143)', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: {
            sessionId: 'test-session',
            port: 5006,
            verifyTimeout: 12000,
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({
          verifyTimeout: 12000,
        })
      );
    });
  });

  describe('attach failure diagnostics (issue #551)', () => {
    const diagnosticData = {
      initProgress: { transportConnected: true, pendingCommand: 'initialize' },
      proxyLogPath: '/tmp/logs/session/proxy-session.log'
    };

    it('preserves structured diagnostics on a failed attach_to_process', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: false,
        state: 'error',
        error: 'Failed to attach: initialize stalled',
        data: diagnosticData
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: { sessionId: 'test-session', port: 45999 }
        }
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload.message).toContain('initialize stalled');
      expect(payload.data).toEqual(diagnosticData);
    });

    it.each(['lines', 'bytes'])('bounds the sanitized inline attach tail by %s', async bound => {
      const sessionInfo: DebugSessionInfo = {
        id: 'inline-attach-session',
        name: 'inline',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      mockSessionManager.createSession.mockResolvedValue(sessionInfo);
      const lines = Array.from({ length: 100 }, (_, i) => 'line ' + i);
      lines[98] = '[Worker] argv: --token=super-secret-value';
      if (bound === 'bytes') {
        // Fill the entire read so the sanitizer's line-count notice can push it over budget.
        lines.splice(0, 97, ...Array(18).fill('x'));
        const room = 4096 - Buffer.byteLength(lines.join('\n'));
        lines[18] += '\u754c'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3);
      }
      vi.mocked(mockDependencies.fileSystem.readTail).mockResolvedValue(lines.join('\n'));
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: false,
        state: 'error',
        error: 'Failed to attach: initialize stalled',
        data: { ...diagnosticData, proxyLogResource: 'debug://sessions/inline-attach-session/proxy-log' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', port: 45999 }
        }
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(false);
      expect(payload).not.toHaveProperty('sessionId');
      expect(payload.message).toContain('initialize stalled');
      expect(mockDependencies.fileSystem.readTail).toHaveBeenCalledWith(diagnosticData.proxyLogPath, 4 * 1024);
      expect(payload.data).toEqual({ ...diagnosticData, proxyLogTail: expect.stringContaining('line 99') });
      expect(payload.data.proxyLogTail).toContain('[REDACTED');
      expect(payload.data.proxyLogTail).not.toContain('super-secret-value');
      expect(Buffer.byteLength(payload.data.proxyLogTail)).toBeLessThanOrEqual(4096);
      if (bound === 'lines') {
        expect(payload.data.proxyLogTail.split('\n')).toHaveLength(20);
        expect(payload.data.proxyLogTail).toMatch(/^line 80\n/);
      }
      expect(payload.warning).toBeUndefined();
    });

    it('surfaces data.warning at the top level of a successful create_debug_session inline attach', async () => {
      const sessionInfo: DebugSessionInfo = {
        id: 'inline-attach-session',
        name: 'inline',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      mockSessionManager.createSession.mockResolvedValue(sessionInfo);
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Attached', warning: 'adapterConfig key(s) were ignored: remoteRoot' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', port: 45999 }
        }
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(payload.warning).toContain('remoteRoot');
      expect(payload.data.warning).toContain('remoteRoot');
    });

    it('names a pending post-attach pause in the top-level message of a create_debug_session inline attach (issue #654)', async () => {
      const sessionInfo: DebugSessionInfo = {
        id: 'inline-attach-session',
        name: 'inline',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      mockSessionManager.createSession.mockResolvedValue(sessionInfo);
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'running',
        data: {
          message: 'Attached to process at 127.0.0.1:9229; post-attach pause pending — the target stops when it next executes code (pass stopOnEntry: false to attach without pausing)',
          pending: true
        }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', host: '127.0.0.1', port: 5678 }
        }
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(payload.state).toBe('running');
      expect(payload.pending).toBe(true);
      expect(payload.message).toMatch(/^Created and attached python debug session: inline; post-attach pause pending/);
      expect(payload.message).toMatch(/stopOnEntry: false/);
      expect(payload.data.pending).toBe(true);
    });

    it('keeps the plain create_debug_session message when the attach pause was observed', async () => {
      const sessionInfo: DebugSessionInfo = {
        id: 'inline-attach-session',
        name: 'inline',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      mockSessionManager.createSession.mockResolvedValue(sessionInfo);
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Attached to process at 127.0.0.1:9229' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', host: '127.0.0.1', port: 5678 }
        }
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.state).toBe('paused');
      expect(payload.pending).toBeUndefined();
      expect(payload.message).toBe('Created and attached python debug session: inline');
    });
  });

  describe('create_debug_session with an inline attach (issue #1261)', () => {
    it('carries what the attach left in the target as the same top-level field attach_to_process does', async () => {
      const sessionInfo: DebugSessionInfo = {
        id: 'inline-attach-session',
        name: 'inline',
        language: 'javascript' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      mockSessionManager.createSession.mockResolvedValue(sessionInfo);
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'running',
        data: {
          message: 'Attached to process PID 4242',
          attachFootprint: { field: 'inspector', atAttach: 'signalled: an inspector answers on 127.0.0.1:9229 now', atEnd: async () => 'unused' }
        }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'create_debug_session', arguments: { language: 'python', port: 5678 } }
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.inspector).toBe('signalled: an inspector answers on 127.0.0.1:9229 now');
      expect(payload.data).toEqual({ message: 'Attached to process PID 4242' });
    });
  });

  describe('attach warning join (issue #450)', () => {
    it('surfaces a pending post-attach pause at the top level (issue #598)', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Attached; pause is pending', pending: true },
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: { sessionId: 'test-session', port: 5678 },
        },
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload).toMatchObject({
        success: true,
        state: 'running',
        pending: true,
        data: { pending: true },
      });
    });

    it('surfaces the attach note at the top level when the stop landed where no frame is program code (issues #904/#900)', async () => {
      const note = "No program frame is active on thread 0: the only frame is internal/runtime (top: '<anonymous>' <unknown_source>:1). The stop landed outside your code: continue_execution and trigger activity, or set a breakpoint.";
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Attached to process PID 4242', note },
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: { sessionId: 'test-session', processId: 4242 },
        },
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload).toMatchObject({ success: true, state: 'paused', message: 'Attached to process PID 4242', note, data: { note } });
      expect(payload).not.toHaveProperty('pending');
    });

    it('surfaces the attach note at the top level of a create_debug_session inline attach (issues #904/#900)', async () => {
      const sessionInfo: DebugSessionInfo = {
        id: 'inline-note-session',
        name: 'inline',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      mockSessionManager.createSession.mockResolvedValue(sessionInfo);
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Attached to process at 127.0.0.1:9229', note: 'No program frame is active on thread 0: the only frame is internal/runtime.' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', host: '127.0.0.1', port: 5678 }
        }
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(payload.state).toBe('paused');
      expect(payload.note).toBe('No program frame is active on thread 0: the only frame is internal/runtime.');
      expect(payload).not.toHaveProperty('pending');
    });

    it('surfaces data.warning at the top level of the attach_to_process response', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
        data: {
          message: 'Attached to process at 127.0.0.1:5678',
          warning: 'adapterConfig key(s) not supported by the python attach request were ignored: remoteRoot; adapterConfig key(s) not recognized by mcp-debugger were forwarded to the python adapter as-is: pathMapping (did you mean pathMappings?)',
        },
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: { sessionId: 'test-session', port: 5678 },
        },
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(payload.warning).toContain('were ignored: remoteRoot');
      expect(payload.warning).toContain('forwarded to the python adapter as-is: pathMapping (did you mean pathMappings?)');
    });

    it('adds no top-level warning when the attach succeeded cleanly', async () => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
        data: { message: 'Attached to process at 127.0.0.1:5678' },
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: { sessionId: 'test-session', port: 5678 },
        },
      });

      const payload = JSON.parse(result.content[0].text);
      expect(payload.success).toBe(true);
      expect(payload).not.toHaveProperty('warning');
    });
  });

  describe('adapterConfig passthrough (issue #336)', () => {
    beforeEach(() => {
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true,
        state: 'paused',
      });
    });

    it('forwards adapterConfig to the session manager', async () => {
      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: {
            sessionId: 'test-session',
            processId: 1,
            adapterConfig: {
              program: '/proc/1/root/pricer',
              initCommands: ['settings set target.exec-search-paths /proc/1/root'],
            },
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({
          adapterConfig: expect.objectContaining({ program: '/proc/1/root/pricer' }),
        })
      );
    });

    it('rejects a non-object adapterConfig', async () => {
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'attach_to_process',
          arguments: {
            sessionId: 'test-session',
            processId: 1,
            adapterConfig: [1, 2],
          },
        },
      })).rejects.toThrow(/adapterConfig must be an object/);

      expect(mockSessionManager.attachToProcess).not.toHaveBeenCalled();
    });

    it('is advertised in the attach_to_process and create_debug_session schemas', async () => {
      const result = await listToolsHandler({ method: 'tools/list', params: {} });

      const attach = findToolIn(result.tools, 'attach_to_process');
      expect(attach.inputSchema.properties?.adapterConfig).toMatchObject({ type: 'object' });

      const create = findToolIn(result.tools, 'create_debug_session');
      expect(create.inputSchema.properties?.adapterConfig).toMatchObject({ type: 'object' });
      // The attach-only parameters attach_to_process takes (issue #905).
      expect(create.inputSchema.properties?.processId).toMatchObject({ type: ['number', 'string'] });
      expect(create.inputSchema.properties?.sourcePaths).toMatchObject({ type: 'array' });
      expect(create.inputSchema.properties?.justMyCode).toMatchObject({ type: 'boolean' });
      expect(create.inputSchema.properties?.breakOnExceptions).toMatchObject({ enum: ['uncaught', 'all', 'none'] });
    });

    it('create_debug_session auto-attach forwards adapterConfig', async () => {
      mockSessionManager.createSession.mockResolvedValue({
        id: 'attach-session-1',
        name: 'Attach Test',
        language: 'python' as DebugLanguage,
        state: 'created' as SessionState,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            port: 5009,
            adapterConfig: { program: '/proc/1/root/pricer' },
          },
        },
      });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'attach-session-1',
        expect.objectContaining({
          adapterConfig: expect.objectContaining({ program: '/proc/1/root/pricer' }),
        })
      );
    });

    it('create_debug_session rejects a non-object adapterConfig before creating the session', async () => {
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            port: 5009,
            adapterConfig: 'not-an-object-and-not-json',
          },
        },
      })).rejects.toThrow(/adapterConfig must be an object/);

      expect(mockSessionManager.createSession).not.toHaveBeenCalled();
      expect(mockSessionManager.attachToProcess).not.toHaveBeenCalled();
    });
  });

  describe('create_debug_session attach shortcut parity (issue #905)', () => {
    const mockSessionInfo: DebugSessionInfo = {
      id: 'attach-session-1',
      name: 'Attach Test',
      language: 'python' as DebugLanguage,
      state: 'created' as SessionState,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const everyAttachArg = {
      port: 5009,
      host: '10.0.0.5',
      processId: 4242,
      timeout: 7000,
      verifyTimeout: 12000,
      sourcePaths: ['/src'],
      stopOnEntry: false,
      justMyCode: false,
      breakOnExceptions: 'all',
      adapterConfig: { pathMappings: [] }
    };
    const payloadOf = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text);
    const create = (args: Record<string, unknown>) =>
      callToolHandler({ method: 'tools/call', params: { name: 'create_debug_session', arguments: { language: 'python', ...args } } });

    beforeEach(() => {
      mockSessionManager.createSession.mockResolvedValue(mockSessionInfo);
      mockSessionManager.attachToProcess.mockResolvedValue({ success: true, state: 'paused' });
    });

    it('forwards the same AttachRequest attach_to_process sends for the same arguments', async () => {
      await create(everyAttachArg);
      await callToolHandler({
        method: 'tools/call',
        params: { name: 'attach_to_process', arguments: { sessionId: 'attach-session-1', ...everyAttachArg } }
      });

      const [shortcutCall, attachCall] = mockSessionManager.attachToProcess.mock.calls;
      expect(shortcutCall[1]).toEqual(attachCall[1]);
      expect(shortcutCall[1]).toEqual(everyAttachArg);
    });

    it('forwards host and timeout as given, leaving their defaults to the adapter', async () => {
      await create({ port: 5009 });

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith(
        'attach-session-1',
        expect.objectContaining({ host: undefined, timeout: undefined })
      );
    });

    it('attaches in the same call on processId alone', async () => {
      const args = { processId: 4242 };
      const result = await create(args);

      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith('attach-session-1', expect.objectContaining(args));
      expect(payloadOf(result).message).toBe('Created and attached python debug session: Attach Test');
    });

    const factories = [
      new CppAdapterFactory(), new CobolAdapterFactory(), new JavaAdapterFactory(),
      new JavascriptAdapterFactory(), new DartAdapterFactory(), new PythonAdapterFactory(), new GoAdapterFactory(), new RubyAdapterFactory()
    ];
    function selectLanguage(language: string) {
      const registry = mockDependencies.adapterRegistry;
      vi.mocked(registry.listLanguages).mockResolvedValue([language]);
      vi.mocked(registry.getFactoryMetadata).mockImplementation(async id =>
        factories.find(factory => factory.getMetadata().language === id)?.getMetadata());
    }

    it.each([
      ['go', { processId: '042' }],
      ['cpp', { pid: 42 }],
      ['cobol', { pid: '42' }],
      ['java', { hostName: 'remote', port: 5005 }],
      ['javascript', { address: 'remote', websocketAddress: 'ws://remote:9229/id' }],
      ['javascript', { websocketAddress: 'ws://localhost:9229/id' }],
      ['dart', { vmServiceUri: 'ws://localhost:8181/ws' }],
      ['dart', { vmServiceInfoFile: '/tmp/vm.json' }],
      ['dart', { deviceId: 'emulator-5554' }],
      ['python', { port: 5678 }]
    ] as const)('routes %s %j to attach (#1659)', async (language, adapterConfig) => {
      selectLanguage(language);
      const result = await create({ language, adapterConfig });
      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith('attach-session-1', expect.objectContaining({ adapterConfig }));
      expect(payloadOf(result).message).toContain('Created and attached');
    });

    it.each(['cpp', 'cobol'])('routes a %s PID with processCreateCommands through the attach controller and says what it chose (#1654)', async language => {
      selectLanguage(language);
      const adapterConfig = { processCreateCommands: ['gdb-remote 127.0.0.1:1234'] };
      const modes = factories.find(factory => factory.getMetadata().language === language)!.getMetadata().modes!;
      expect(classifyAttachAddressing(language, { processId: 42, adapterConfig }, modes))
        .toMatchObject({ ok: true, locality: 'unknown', targetChosenBy: ['processCreateCommands'] });
      const warning = 'processCreateCommands chose the attach target: process PID 42 may not be the process being debugged, ' +
        "and the target's host is not known, so set_breakpoint does not check statement or expectedContent against files on this host";
      mockSessionManager.attachToProcess.mockResolvedValue({
        success: true, state: 'paused', data: { message: 'Attached to the target chosen by processCreateCommands', warning }
      });
      const result = await create({ language, processId: 42, adapterConfig });
      expect(mockSessionManager.attachToProcess).toHaveBeenCalledWith('attach-session-1', expect.objectContaining({ processId: 42, adapterConfig }));
      expect(payloadOf(result)).toMatchObject({ success: true, warning });
    });

    it('keeps processCreateCommands alone on launch (#1654)', async () => {
      selectLanguage('cpp');
      const result = await create({ language: 'cpp', adapterConfig: { processCreateCommands: ['gdb-remote 127.0.0.1:1234'] } });
      expect(mockSessionManager.attachToProcess).not.toHaveBeenCalled();
      expect(payloadOf(result).warning).toContain('adapterConfig.processCreateCommands');
    });

    it.each([
      ['javascript', { port: 9229 }],
      ['javascript', { attachSimplePort: 9229 }],
      ['javascript', { address: 'remote' }],
      ['java', { hostName: 'remote' }],
      ['java', { host: 'a', hostName: 'b' }],
      ['python', { websocketAddress: 'ws://localhost:9229/id' }],
      ['python', { pathMappings: [], processId: 42, pid: 42, vmServiceUri: 'ws://localhost:8181/ws' }]
    ] as const)('reports all unused %s keys %j on launch (#1659)', async (language, adapterConfig) => {
      selectLanguage(language);
      const result = await create({ language, adapterConfig });
      expect(mockSessionManager.attachToProcess).not.toHaveBeenCalled();
      const keys = Object.keys(adapterConfig).map(key => `adapterConfig.${key}`).join(', ');
      expect(payloadOf(result)).toMatchObject({
        success: true,
        warning: `This launch session ignored ${keys}, so pass launch options in start_debugging.adapterLaunchConfig.`
      });
    });

    it('keeps conflicting host modifiers on launch without an endpoint (#1659)', async () => {
      selectLanguage('python');
      const result = await create({ host: 'a', adapterConfig: { host: 'b' } });
      expect(payloadOf(result)).toMatchObject({ success: true, warning: expect.stringContaining('adapterConfig.host') });
      expect(mockSessionManager.attachToProcess).not.toHaveBeenCalled();
    });

    it('omits the warning for an empty config (#1659)', async () => {
      expect(payloadOf(await create({ adapterConfig: {} })).warning).toBeUndefined();
    });

    it.each(['java', 'python', 'ruby', 'dart'])('preserves the %s PID remedy without adapterConfig (#1659)', async language => {
      selectLanguage(language);
      const modes = factories.find(factory => factory.getMetadata().language === language)!.getMetadata().modes!;
      mockSessionManager.attachToProcess.mockImplementation(async (_id, request) => {
        const verdict = classifyAttachAddressing(language, request, modes);
        if (verdict.ok) throw new Error('expected unsupported PID');
        return { success: false, state: 'created', error: verdict.error };
      });
      const forms = 'port (with host for a remote endpoint)' + (language === 'dart' ? ' or a debugger URI under adapterConfig' : '');
      for (const processId of ['abc', 42]) {
        const result = await create({ language, processId });
        expect(payloadOf(result).message).toBe(
          `'${language}' does not attach by processId \u2014 ${modes.attachHints!.processId}. Its attach_to_process takes: ${forms}. ` +
          'No session remains: a retry is a new create_debug_session call.'
        );
      }
    });

    it('refuses an invalid nested PID before creation (#1659)', async () => {
      selectLanguage('go');
      const result = await create({ language: 'go', adapterConfig: { processId: 'abc' } });
      expect(payloadOf(result).message).toContain('adapterConfig.processId must be a positive safe integer');
      expect(mockSessionManager.createSession).not.toHaveBeenCalled();
    });

    it.each([
      ['cpp', { pid: 42, processId: 43 }],
      ['javascript', { attachSimplePort: 9229, websocketAddress: 'ws://localhost:9230/id' }],
      ['java', { hostName: 'remote', host: 'localhost', port: 5005 }]
    ] as const)('refuses conflicting %s targets before creation (#1659)', async (language, adapterConfig) => {
      selectLanguage(language);
      const result = await create({ language, adapterConfig });
      expect(payloadOf(result)).toMatchObject({ success: false, message: expect.stringContaining('name different targets') });
      expect(mockSessionManager.createSession).not.toHaveBeenCalled();
    });

    it.each([
      ['host alone', { host: '127.0.0.1' }],
      ['an adapterConfig without a target key', { adapterConfig: { pathMappings: [] } }]
    ])('creates a plain session on %s', async (_label, args) => {
      const result = await create(args);

      expect(mockSessionManager.attachToProcess).not.toHaveBeenCalled();
      expect(payloadOf(result).message).toBe('Created python debug session: Attach Test');
    });

    it('refuses an invalid breakOnExceptions before creating the session (the #336 rule)', async () => {
      await expect(create({ port: 5009, breakOnExceptions: 'sometimes' })).rejects.toThrow(/breakOnExceptions/);

      expect(mockSessionManager.createSession).not.toHaveBeenCalled();
      expect(mockSessionManager.attachToProcess).not.toHaveBeenCalled();
    });
  });

  describe('detach_from_process tool dispatch (coverage sprint)', () => {
    const callDetach = (args: Record<string, unknown>) =>
      callToolHandler({
        method: 'tools/call',
        params: { name: 'detach_from_process', arguments: args }
      });

    it('returns the detach result payload on success', async () => {
      mockSessionManager.detachFromProcess.mockResolvedValue({
        success: true,
        state: 'running',
        data: { message: 'Detached; target left running' }
      });

      const result = await callDetach({ sessionId: 'sess-1', terminateProcess: false });
      const payload = JSON.parse(result.content[0].text);

      expect(mockSessionManager.detachFromProcess).toHaveBeenCalledWith('sess-1', false);
      expect(payload).toEqual({
        success: true,
        state: 'running',
        message: 'Detached; target left running',
        data: { message: 'Detached; target left running' }
      });
    });

    it('hoists a persistent attach side-effect note beside the detach message (#1288)', async () => {
      const note = 'The target retains the attach change; see attach_to_process.';
      mockSessionManager.detachFromProcess.mockResolvedValue({
        success: true, state: 'stopped', data: { message: 'Detached', released: true, note }
      });
      const result = await callDetach({ sessionId: 'sess-1' });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.note).toBe(note);
      expect(payload.data.note).toBe(note);
    });

    it('defaults terminateProcess to false and propagates failures', async () => {
      mockSessionManager.detachFromProcess.mockResolvedValue({
        success: false,
        state: 'error',
        error: 'No attach session to detach from'
      });

      const result = await callDetach({ sessionId: 'sess-1' });
      const payload = JSON.parse(result.content[0].text);

      expect(mockSessionManager.detachFromProcess).toHaveBeenCalledWith('sess-1', false);
      expect(payload.success).toBe(false);
      expect(payload.message).toBe('No attach session to detach from');
    });

    it('maps typed session errors to a stopped failure payload', async () => {
      mockSessionManager.detachFromProcess.mockRejectedValue(
        new SessionNotFoundError('sess-1')
      );

      const result = await callDetach({ sessionId: 'sess-1' });
      const payload = JSON.parse(result.content[0].text);

      expect(payload).toEqual({
        success: false,
        error: expect.stringContaining('Session not found: sess-1'),
        state: 'stopped'
      });
    });

    it('rethrows unrelated errors', async () => {
      mockSessionManager.detachFromProcess.mockRejectedValue(
        new ProtocolError(ProtocolErrorCode.InternalError, 'adapter exploded mid-flight')
      );

      await expect(callDetach({ sessionId: 'sess-1' })).rejects.toThrow(/adapter exploded/);
    });

    it('requires a sessionId', async () => {
      await expect(callDetach({})).rejects.toThrow(/sessionId/);
      expect(mockSessionManager.detachFromProcess).not.toHaveBeenCalled();
    });
  });
});
