/**
 * Server breakpoint-management tools tests (issue #236):
 * list_breakpoints / remove_breakpoint / clear_breakpoints
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Server } from '@modelcontextprotocol/server';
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
  type ListToolsHandler,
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

describe('Server Breakpoint Management Tools', () => {
  let mockServer: MockServer;
  let mockSessionManager: MockSessionManager;
  let mockDependencies: Dependencies;
  let callToolHandler: CallToolHandler;
  let listToolsHandler: ListToolsHandler;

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
    const handlers = getToolHandlers(mockServer);
    callToolHandler = handlers.callToolHandler;
    listToolsHandler = handlers.listToolsHandler;

    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      sessionLifecycle: 'active'
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('describes the socket access requirement alongside child startup costs (#1522)', async () => {
    const result = await listToolsHandler({ method: 'tools/list', params: {} });
    const attach = result.tools.find((tool: { name: string }) => tool.name === 'attach_to_process');
    expect(attach?.inputSchema.properties?.adapterConfig).toMatchObject({
      description: expect.stringMatching(/autoAttachChildProcesses.*socket.*umask.*same user.*root.*removes group and other write.*forwarder.*option.*children.*wait.*macOS.*Windows.*NODE_OPTIONS/)
    });
  });

  it('advertises the three breakpoint-management tools', async () => {
    const result = await listToolsHandler({ method: 'tools/list', params: {} });
    const names = result.tools.map((t: { name: string }) => t.name);

    expect(names).toContain('list_breakpoints');
    expect(names).toContain('remove_breakpoint');
    expect(names).toContain('clear_breakpoints');
  });

  describe('list_breakpoints', () => {
    it.each([
      { attachMode: true, off: true, state: 'running', listed: 'line', file: undefined, warns: true },
      { attachMode: true, off: true, state: 'paused', listed: 'function', file: undefined, warns: true },
      { attachMode: true, off: false, state: 'running', listed: 'line', file: undefined, warns: false },
      { attachMode: false, off: true, state: 'running', listed: 'line', file: undefined, warns: false },
      { attachMode: true, off: true, state: 'running', listed: 'none', file: undefined, warns: false },
      { attachMode: true, off: true, state: 'running', listed: 'function', file: '/missing.js', warns: false },
      { attachMode: true, off: true, state: 'stopped', listed: 'line', file: undefined, warns: false },
      { attachMode: true, off: true, state: 'error', listed: 'line', file: undefined, warns: false }
    ])('explains verification scope only for a nonempty live attach listing: %j (#1288)', async ({ warns, attachMode, off, state, listed, file }) => {
      mockSessionManager.getSession.mockReturnValue({ id: 'test-session', state,
        run: { attachMode, childDebuggingOptedOut: off ? 'adapter-default' : undefined } });
      mockSessionManager.listBreakpoints.mockReturnValue(listed === 'line' ? [{ id: 'bp', file: '/parent.js', line: 21, verified: true }] : []);
      mockSessionManager.listFunctionBreakpoints.mockReturnValue(listed === 'function' ? [{ id: 'fn', functionName: 'work', verified: true }] : []);
      const result = await callToolHandler({ method: 'tools/call', params: {
        name: 'list_breakpoints', arguments: { sessionId: 'test-session', ...(file ? { file } : {}) }
      } });
      const payload = JSON.parse(result.content[0].text);
      if (warns) expect(payload.warning).toBe('Verified says the breakpoint is bound in the attached process, not that a process the target starts will stop on it; see adapterConfig.autoAttachChildProcesses in the attach_to_process description.');
      else expect(payload.warning).toBeUndefined();
    });
    it('returns the session breakpoints with a count', async () => {
      mockSessionManager.listBreakpoints.mockReturnValue([
        { id: 'bp-1', file: '/a.py', line: 10, verified: true, adapterId: 3 },
        { id: 'bp-2', file: '/b.py', line: 20, verified: false }
      ]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_breakpoints',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.count).toBe(2);
      expect(content.breakpoints).toHaveLength(2);
      expect(content.breakpoints[0]).toMatchObject({ id: 'bp-1', adapterId: 3, verified: true });
      expect(mockSessionManager.listBreakpoints).toHaveBeenCalledWith('test-session', undefined);
    });

    it('says why none of the breakpoints can bind while the launch runs with the debugger off (issue #749)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        state: 'running',
        sessionLifecycle: 'ACTIVE',
        run: { launchDebuggerOff: true }
      });
      mockSessionManager.listBreakpoints.mockReturnValue([
        { id: 'bp-1', file: '/a.py', line: 10, verified: false, message: 'Unbound breakpoint' }
      ]);
      mockSessionManager.listFunctionBreakpoints.mockReturnValue([]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_breakpoints', arguments: { sessionId: 'test-session' } }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      // The adapter's own per-breakpoint answer is untouched.
      expect(content.breakpoints[0].message).toBe('Unbound breakpoint');
      expect(content.warning).toMatch(/debugger is off for this launch/);
      expect(content.warning).toBe(ErrorMessages.debuggerOffForLaunch);
    });

    it('adds no debugger-off warning when every breakpoint is verified anyway, or once the launch is over (issue #749)', async () => {
      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        state: 'running',
        sessionLifecycle: 'ACTIVE',
        run: { launchDebuggerOff: true }
      });
      mockSessionManager.listBreakpoints.mockReturnValue([
        { id: 'bp-1', file: '/a.py', line: 10, verified: true }
      ]);
      mockSessionManager.listFunctionBreakpoints.mockReturnValue([]);

      let result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_breakpoints', arguments: { sessionId: 'test-session' } }
      });
      expect(JSON.parse(result.content[0].text).warning).toBeUndefined();

      mockSessionManager.getSession.mockReturnValue({
        id: 'test-session',
        state: 'stopped',
        sessionLifecycle: 'ACTIVE',
        run: { launchDebuggerOff: true }
      });
      mockSessionManager.listBreakpoints.mockReturnValue([
        { id: 'bp-1', file: '/a.py', line: 10, verified: false }
      ]);
      result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_breakpoints', arguments: { sessionId: 'test-session' } }
      });
      expect(JSON.parse(result.content[0].text).warning).toBeUndefined();
    });

    it('always includes empty function-breakpoint fields in the unfiltered response (#306)', async () => {
      mockSessionManager.listBreakpoints.mockReturnValue([]);
      mockSessionManager.listFunctionBreakpoints.mockReturnValue([]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_breakpoints',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.functionBreakpoints).toEqual([]);
      expect(content.functionCount).toBe(0);
    });

    it('includes function breakpoints in the unfiltered response', async () => {
      mockSessionManager.listBreakpoints.mockReturnValue([]);
      mockSessionManager.listFunctionBreakpoints.mockReturnValue([
        { id: 'fn-1', functionName: 'main', verified: false }
      ]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_breakpoints',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.functionBreakpoints).toHaveLength(1);
      expect(content.functionBreakpoints[0]).toMatchObject({ functionName: 'main', verified: false });
      expect(content.functionCount).toBe(1);
    });

    it('omits function-breakpoint fields when filtering by file', async () => {
      mockSessionManager.listBreakpoints.mockReturnValue([
        { id: 'bp-1', file: '/a.py', line: 10, verified: true }
      ]);
      mockSessionManager.listFunctionBreakpoints.mockReturnValue([
        { id: 'fn-1', functionName: 'main', verified: true }
      ]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_breakpoints',
          arguments: { sessionId: 'test-session', file: '/a.py' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      // Function breakpoints are session-global; a file filter deliberately
      // excludes them (issue #271 phase 3), so the keys stay absent.
      expect(content.functionBreakpoints).toBeUndefined();
      expect(content.functionCount).toBeUndefined();
      expect(mockSessionManager.listFunctionBreakpoints).not.toHaveBeenCalled();
    });

    it('works for a terminated session', async () => {
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        sessionLifecycle: 'terminated'
      });
      mockSessionManager.listBreakpoints.mockReturnValue([]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_breakpoints',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.count).toBe(0);
    });

    it('rejects a missing sessionId', async () => {
      await expect(callToolHandler({
        method: 'tools/call',
        params: { name: 'list_breakpoints', arguments: {} }
      })).rejects.toThrow('Missing required parameter');
    });
  });

  describe('remove_breakpoint', () => {
    it('removes by breakpointId', async () => {
      mockSessionManager.removeBreakpoint.mockResolvedValue({
        removed: { id: 'bp-1', file: '/a.py', line: 10, verified: true }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', breakpointId: 'bp-1' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.removed).toHaveLength(1);
      expect(mockSessionManager.removeBreakpoint).toHaveBeenCalledWith('test-session', 'bp-1');
    });

    it('reports failure for an unknown breakpointId', async () => {
      mockSessionManager.removeBreakpoint.mockResolvedValue({ removed: undefined });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', breakpointId: 'nope' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('No breakpoint found');
    });

    it('removes by file and line when no breakpointId is given', async () => {
      mockSessionManager.removeBreakpointsByLocation.mockResolvedValue({
        removed: [{ id: 'bp-1', file: '/path/to/test.py', line: 10, verified: true }]
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', file: '/path/to/test.py', line: 10 }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.removeBreakpointsByLocation).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py'),
        10
      );
    });

    it('rejects a call with neither breakpointId nor file+line', async () => {
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session' }
        }
      })).rejects.toThrow(/breakpointId|file/);
    });

    it('discloses the name the session layer removed under, in one call (issues #550/#559)', async () => {
      mockSessionManager.removeFunctionBreakpointsByName.mockResolvedValue({
        removed: [
          { id: 'fn-1', functionName: 'main.main', verified: true },
          { id: 'fn-2', functionName: 'main.main', verified: false }
        ],
        functionName: 'main.main',
        requestedName: 'main',
        normalized: { name: 'main.main', note: 'Auto-qualified to main.main' },
        warning: 'adapter resync pending'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', function: 'main' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.removed).toHaveLength(2);
      expect(content.requestedName).toBe('main');
      expect(content.functionName).toBe('main.main');
      // The set-time "auto-qualified … never binds" note is create-path
      // text; a removal only carries the removal's own warnings — and one
      // warning, not one per match (issue #559).
      expect(content.warning).toBe('adapter resync pending');
      // Two matches, ONE session-layer call — which is what makes it one
      // setFunctionBreakpoints round-trip (issue #559).
      expect(mockSessionManager.removeFunctionBreakpointsByName).toHaveBeenCalledTimes(1);
      expect(mockSessionManager.removeFunctionBreakpointsByName).toHaveBeenCalledWith(
        'test-session', 'main'
      );
      expect(mockSessionManager.removeBreakpoint).not.toHaveBeenCalled();
    });

    it("remove forwards the caller's name even when the policy would rewrite it (issues #550/#559)", async () => {
      // The name is the session layer's business: the handler hands over what
      // the caller typed, never the resolved name — that is what makes a
      // rewritten record removable under the name it was created with. (The
      // set half of the same contract is pinned in
      // server-function-breakpoint-gating.test.ts.)
      mockSessionManager.removeFunctionBreakpointsByName.mockResolvedValue({
        removed: [{ id: 'fn-rt', functionName: 'main.main', verified: false }],
        functionName: 'main.main',
        requestedName: 'main',
        normalized: { name: 'main.main', note: 'Auto-qualified to main.main' }
      });

      const removeResult = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', function: 'main' }
        }
      });
      const removeContent = JSON.parse(removeResult.content[0].text);
      expect(removeContent.success).toBe(true);
      expect(removeContent.removed).toHaveLength(1);
      expect(removeContent.functionName).toBe('main.main');
      expect(removeContent.requestedName).toBe('main');
      expect(mockSessionManager.removeFunctionBreakpointsByName).toHaveBeenCalledWith(
        'test-session', 'main'
      );
    });

    it('continues to remove a directly qualified function name', async () => {
      mockSessionManager.removeFunctionBreakpointsByName.mockResolvedValue({
        removed: [{ id: 'fn-1', functionName: 'main.main', verified: true }],
        functionName: 'main.main',
        requestedName: 'main.main'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', function: 'main.main' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.requestedName).toBeUndefined();
      expect(content.functionName).toBe('main.main');
      expect(mockSessionManager.removeFunctionBreakpointsByName).toHaveBeenCalledWith(
        'test-session', 'main.main'
      );
    });

    it('names the requested and normalized function when no breakpoint matches', async () => {
      mockSessionManager.removeFunctionBreakpointsByName.mockResolvedValue({
        removed: [],
        functionName: 'main.main',
        requestedName: 'main',
        normalized: { name: 'main.main', note: 'Auto-qualified to main.main' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', function: 'main' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('main');
      expect(content.error).toContain('main.main');
      expect(content.requestedName).toBe('main');
      expect(content.functionName).toBe('main.main');
      expect(content.warning).toBeUndefined();
    });

    it('offers the package-qualification hint when a bare name with no rewrite matches nothing', async () => {
      mockSessionManager.removeFunctionBreakpointsByName.mockResolvedValue({
        removed: [],
        functionName: 'compute',
        requestedName: 'compute',
        warning: "for func compute in package main use 'main.compute'"
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', function: 'compute' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toBe('No function breakpoint found for compute');
      expect(content.functionName).toBe('compute');
      expect(content.requestedName).toBeUndefined();
      expect(content.warning).toContain("use 'main.compute'");
      expect(mockSessionManager.removeBreakpoint).not.toHaveBeenCalled();
    });

    it('preserves a directly qualified name in no-match diagnostics', async () => {
      mockSessionManager.removeFunctionBreakpointsByName.mockResolvedValue({
        removed: [],
        functionName: 'main.main',
        requestedName: 'main.main'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'remove_breakpoint',
          arguments: { sessionId: 'test-session', function: 'main.main' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toBe('No function breakpoint found for main.main');
      expect(content.requestedName).toBeUndefined();
      expect(content.functionName).toBe('main.main');
      expect(content.warning).toBeUndefined();
    });
  });

  describe('clear_breakpoints', () => {
    it('clears all breakpoints in the session', async () => {
      mockSessionManager.clearBreakpoints.mockResolvedValue({
        cleared: 3,
        files: ['/a.py', '/b.py']
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'clear_breakpoints',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.cleared).toBe(3);
      expect(content.files).toEqual(['/a.py', '/b.py']);
      expect(mockSessionManager.clearBreakpoints).toHaveBeenCalledWith('test-session', undefined);
    });

    it('scopes clearing to one file when given', async () => {
      mockSessionManager.clearBreakpoints.mockResolvedValue({
        cleared: 1,
        files: ['/path/to/test.py']
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'clear_breakpoints',
          arguments: { sessionId: 'test-session', file: '/path/to/test.py' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.clearBreakpoints).toHaveBeenCalledWith(
        'test-session',
        expect.stringContaining('/path/to/test.py')
      );
    });

    it('treats clearing zero breakpoints as success', async () => {
      mockSessionManager.clearBreakpoints.mockResolvedValue({ cleared: 0, files: [] });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'clear_breakpoints',
          arguments: { sessionId: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(content.cleared).toBe(0);
    });
  });
});
