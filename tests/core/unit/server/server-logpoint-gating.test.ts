/**
 * set_breakpoint logMessage (logpoint) gating tests (issue #235).
 *
 * Hybrid static-first gating: a known-unsupported adapter (policy
 * logpoints.supported === false, or live capabilities false) is a hard error;
 * known-supported passes; unknown support (policy undefined, e.g. ruby)
 * passes with a warning and is validated again at launch via the
 * capability drift warning.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Server } from '@modelcontextprotocol/server';
import { DebugMcpServer } from '../../../../src/server.js';
import { RustAdapterPolicy, CppAdapterPolicy, CODELLDB_OVERRIDE_UNCHECKED_NOTE } from '@debugmcp/shared';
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

vi.mock('@modelcontextprotocol/server', async () =>
  (await import('../../../test-utils/mocks/sdk-server-module.js')).sdkServerModuleMock());
vi.mock('@modelcontextprotocol/server/stdio');
vi.mock('../../../../src/session/session-manager.js');
vi.mock('../../../../src/container/dependencies.js');

describe('set_breakpoint logMessage gating', () => {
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

    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      sessionLifecycle: 'active'
    });
    mockSessionManager.setBreakpoint.mockResolvedValue({
      breakpoint: {
        id: 'bp-1',
        file: '/path/to/test.py',
        line: 10,
        logMessage: 'x is {x}',
        verified: false
      }
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  function callSetBreakpoint(extra: Record<string, unknown> = {}) {
    return callToolHandler({
      method: 'tools/call',
      params: {
        name: 'set_breakpoint',
        arguments: {
          sessionId: 'test-session',
          file: '/path/to/test.py',
          line: 10,
          logMessage: 'x is {x}',
          ...extra
        }
      }
    });
  }

  it('rejects logMessage when the adapter policy declares no logpoint support', async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({ name: 'java', logpoints: { supported: false } });

    await expect(callSetBreakpoint()).rejects.toThrow(/[Ll]ogpoint/);
    expect(mockSessionManager.setBreakpoint).not.toHaveBeenCalled();
  });

  it('rejects logMessage when live adapter capabilities deny logpoints', async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({ name: 'python', logpoints: { supported: true } });
    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      sessionLifecycle: 'active',
      adapterCapabilities: { supportsLogPoints: false }
    });

    await expect(callSetBreakpoint()).rejects.toThrow(/[Ll]ogpoint/);
  });

  it('accepts and forwards logMessage when the policy supports logpoints', async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({ name: 'python', logpoints: { supported: true } });

    const result = await callSetBreakpoint();

    expect(mockSessionManager.setBreakpoint).toHaveBeenCalledWith(
      'test-session',
      expect.objectContaining({
        file: expect.stringContaining('/path/to/test.py'),
        line: 10,
        logMessage: 'x is {x}'
      })
    );
    const content = JSON.parse(result.content[0].text);
    expect(content.success).toBe(true);
    expect(content.logMessage).toBe('x is {x}');
  });

  it('accepts with a warning when logpoint support is unknown', async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({ name: 'ruby' });

    const result = await callSetBreakpoint();

    expect(mockSessionManager.setBreakpoint).toHaveBeenCalled();
    const content = JSON.parse(result.content[0].text);
    expect(content.success).toBe(true);
    expect(content.warning).toMatch(/unknown|not advertise/i);
  });

  it("refuses a logMessage the policy's own compiler rejects, with the compiler's words (issue #853)", async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({
      name: 'js-debug',
      logpoints: {
        supported: true,
        validate: (logMessage: string, condition?: string) =>
          logMessage === 'x is {x +}' ? { status: 'refused', reason: `logMessage expression {x +}: Unexpected token ')'` } :
          condition === 'x >=' ? { status: 'refused', reason: 'condition "x >=": Unexpected token' } : { status: 'runs' }
      }
    });

    await expect(callSetBreakpoint({ logMessage: 'x is {x +}' })).rejects.toThrow(/Unexpected token/);
    await expect(callSetBreakpoint({ condition: 'x >=' })).rejects.toThrow(/condition "x >="/);
    expect(mockSessionManager.setBreakpoint).not.toHaveBeenCalled();

    const result = await callSetBreakpoint();
    expect(JSON.parse(result.content[0].text).success).toBe(true);
  });

  it('validates against live capabilities too: a known-supported adapter still runs the policy check', async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({
      name: 'js-debug',
      logpoints: {
        supported: true,
        validate: () => ({ status: 'refused', reason: 'bad interpolation' })
      }
    });
    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      sessionLifecycle: 'active',
      adapterCapabilities: { supportsLogPoints: true }
    });

    await expect(callSetBreakpoint()).rejects.toThrow(/bad interpolation/);
  });

  it('refuses nothing for a policy whose check needs the program (Python, issue #1334): only a synchronous refusal counts here', async () => {
    const checks: unknown[] = [];
    mockSessionManager.getSessionPolicy.mockReturnValue({
      name: 'python',
      logpoints: {
        supported: true,
        // What the Python policy does without a checker: nothing; and a check that would need one, a promise.
        validate: (logMessage: string, _condition?: string, checker?: unknown) => {
          checks.push(checker);
          return logMessage === '{x!r}' ? Promise.resolve({ status: 'fails', note: 'cannot run' }) : undefined;
        }
      }
    });

    const result = await callSetBreakpoint({ logMessage: '{x!r}' });
    expect(JSON.parse(result.content[0].text).success).toBe(true);
    const plain = await callSetBreakpoint({ logMessage: '{x:.2f}' });
    expect(JSON.parse(plain.content[0].text).success).toBe(true);
    // The gate asks without a checker: the run's check is the session layer's.
    expect(checks).toEqual([undefined, undefined]);
    expect(mockSessionManager.setBreakpoint).toHaveBeenCalledTimes(2);
  });

  it('neither waits for nor leaks a promised verdict: a promised refusal refuses nothing, a promise that rejects is not an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      mockSessionManager.getSessionPolicy.mockReturnValue({
        name: 'python',
        logpoints: {
          supported: true,
          validate: (logMessage: string) => logMessage === 'refused'
            ? Promise.resolve({ status: 'refused', reason: 'a promised refusal' })
            : Promise.reject(new Error('the check failed'))
        }
      });
      const refused = await callSetBreakpoint({ logMessage: 'refused' });
      expect(JSON.parse(refused.content[0].text).success).toBe(true);
      const rejected = await callSetBreakpoint({ logMessage: 'rejects' });
      expect(JSON.parse(rejected.content[0].text).success).toBe(true);
      // An unhandled rejection is reported after the microtasks of the turn it happened in.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('applies no gating when logMessage is absent', async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({ name: 'java', logpoints: { supported: false } });
    mockSessionManager.setBreakpoint.mockResolvedValue({
      breakpoint: { id: 'bp-2', file: '/path/to/test.py', line: 10, verified: false }
    });

    const result = await callToolHandler({
      method: 'tools/call',
      params: {
        name: 'set_breakpoint',
        arguments: { sessionId: 'test-session', file: '/path/to/test.py', line: 10 }
      }
    });

    const content = JSON.parse(result.content[0].text);
    expect(content.success).toBe(true);
  });

  it('refuses aborting CodeLLDB logpoint messages before launch on Rust and C++, leaving the session store untouched (issue #1358)', async () => {
    for (const [language, policy, bad, suggested] of [
      ['rust', RustAdapterPolicy, 'result={result:?}', '{result}'],
      ['cpp', CppAdapterPolicy, 'hex={x:#x}', '{x,x}']
    ] as const) {
      mockSessionManager.getSessionPolicy.mockReturnValue(policy);
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        language,
        state: 'created',
        sessionLifecycle: 'active'
      });

      let thrown: Error | undefined;
      try {
        await callSetBreakpoint({ logMessage: bad });
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown, language).toBeDefined();
      expect(thrown!.message).toContain('Invalid logpoint:');
      expect(thrown!.message).toContain(suggested);
      expect(mockSessionManager.setBreakpoint).not.toHaveBeenCalled();

      // And the suggested form passes through and stores cleanly.
      mockSessionManager.setBreakpoint.mockResolvedValueOnce({
        breakpoint: { id: 'bp-ok', file: '/path/to/test.py', line: 10, logMessage: suggested, verified: false }
      });
      const accepted = await callSetBreakpoint({ logMessage: suggested });
      expect(JSON.parse(accepted.content[0].text).success).toBe(true);
      mockSessionManager.setBreakpoint.mockClear();
    }
  });

  it('passes a logMessage through with a warning when a synchronous policy returns an unchecked note (CODELLDB_PATH override, issue #1358)', async () => {
    mockSessionManager.getSessionPolicy.mockReturnValue({
      name: 'rust',
      logpoints: {
        supported: true,
        validate: () => ({ status: 'unchecked', note: CODELLDB_OVERRIDE_UNCHECKED_NOTE })
      }
    });
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: {
        id: 'bp-override',
        file: '/path/to/main.rs',
        line: 10,
        logMessage: 'result={result:?}',
        verified: false
      }
    });

    const preLaunch = await callSetBreakpoint({ file: '/path/to/main.rs', logMessage: 'result={result:?}' });
    const preLaunchBody = JSON.parse(preLaunch.content[0].text);
    expect(preLaunchBody.success).toBe(true);
    expect(preLaunchBody.warning).toBe(CODELLDB_OVERRIDE_UNCHECKED_NOTE);
    expect(mockSessionManager.setBreakpoint).toHaveBeenCalledTimes(1);

    // During a live run where BreakpointController also records logMessageVerdict on the record,
    // the note appears in logMessageCheck and is not duplicated in warning.
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: {
        id: 'bp-override-live',
        file: '/path/to/main.rs',
        line: 10,
        logMessage: 'result={result:?}',
        verified: true,
        logMessageVerdict: { status: 'unchecked', note: CODELLDB_OVERRIDE_UNCHECKED_NOTE }
      }
    });
    const live = await callSetBreakpoint({ file: '/path/to/main.rs', logMessage: 'result={result:?}' });
    const liveBody = JSON.parse(live.content[0].text);
    expect(liveBody.success).toBe(true);
    expect(liveBody.logMessageCheck).toBe(CODELLDB_OVERRIDE_UNCHECKED_NOTE);
    expect(liveBody.warning).toBeUndefined();
  });
});
