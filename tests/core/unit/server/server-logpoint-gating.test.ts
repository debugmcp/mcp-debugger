/**
 * set_breakpoint logMessage (logpoint) and condition gating tests (issues #235, #853, #1358).
 *
 * Hybrid static-first gating: a known-unsupported adapter (policy
 * logpoints.supported === false, or live capabilities false) is a hard error;
 * known-supported passes; unknown support (policy undefined, e.g. ruby)
 * passes with a warning and is validated again at launch via the
 * capability drift warning.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Server } from '@modelcontextprotocol/server';
import {
  CppAdapterPolicy,
  RustAdapterPolicy,
  SessionState,
  codelldbVersionUncheckedNote,
  formatCppPrelaunchDeferredNote,
  validateCodeLldbLogpoint,
  type FactoryValidationResult
} from '@debugmcp/shared';
import { clearEngineVersionMemo } from '../../../../src/utils/language-availability.js';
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

describe('set_breakpoint logMessage and condition gating', () => {
  let mockServer: MockServer;
  let mockSessionManager: MockSessionManager;
  let mockDependencies: Dependencies;
  let callToolHandler: CallToolHandler;

  let resolveEngineVersionSpy: Mock<() => Promise<string | null | undefined>>;
  let validateTrapSpy: Mock<() => Promise<FactoryValidationResult>>;

  function stubCodeLldbFactoryVersion(codelldbVersion: string | null | undefined): void {
    clearEngineVersionMemo(mockDependencies.adapterRegistry);
    resolveEngineVersionSpy = vi.fn(async () => codelldbVersion);
    validateTrapSpy = vi.fn(async () => {
      throw new Error('factory.validate() must NOT be called during set_breakpoint (P2-3: zero process spawns)');
    });
    vi.mocked(mockDependencies.adapterRegistry.getFactory).mockResolvedValue({
      createAdapter: vi.fn(),
      getMetadata: () => ({
        language: 'rust' as any,
        displayName: 'CodeLLDB',
        version: '0.1.0',
        author: 'test',
        description: 'test'
      }),
      resolveEngineVersion: resolveEngineVersionSpy,
      validate: validateTrapSpy
    });
  }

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
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('applies no logpoint gating when logMessage is absent on a logpoint-unsupported policy', async () => {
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

  it('refuses aborting CodeLLDB 1.12.3 logpoints on Rust pre-launch and mode-independent C++ panics pre-launch (issue #1358)', async () => {
    stubCodeLldbFactoryVersion('1.12.3');

    for (const [language, policy, bad, suggested] of [
      ['rust', RustAdapterPolicy, 'result={result:?}', '{result}'],
      ['cpp', CppAdapterPolicy, 'bad={x,z}', '{x,x}']
    ] as const) {
      mockSessionManager.getSessionPolicy.mockReturnValue(policy);
      mockSessionManager.getSession.mockReturnValue({
        run: {},
        id: 'test-session',
        language,
        state: SessionState.CREATED,
        sessionLifecycle: 'active'
      });

      const attempt = callSetBreakpoint({ logMessage: bad });
      await expect(attempt).rejects.toThrow('Invalid logpoint:');
      await expect(attempt).rejects.toThrow(suggested);
      expect(mockSessionManager.setBreakpoint).not.toHaveBeenCalled();

      mockSessionManager.setBreakpoint.mockResolvedValueOnce({
        breakpoint: { id: 'bp-ok', file: '/path/to/test.py', line: 10, logMessage: suggested, verified: false }
      });
      const accepted = await callSetBreakpoint({ logMessage: suggested });
      expect(JSON.parse(accepted.content[0].text).success).toBe(true);
      mockSessionManager.setBreakpoint.mockClear();
    }
  });

  it('gives truthful pre-launch C++ withholding warning, accepts under live expressions: native/python, refuses under live simple, and never calls factory.validate (M1, P2-2, P2-3)', async () => {
    stubCodeLldbFactoryVersion('1.12.3');
    mockSessionManager.getSessionPolicy.mockReturnValue(CppAdapterPolicy);

    // 1. Pre-launch C++ (`state: 'created'`): `{result:?}` is accepted with a truthful warning
    // stating that under default `'simple'` mode it aborts CodeLLDB 1.12.3 and will be withheld
    // at launch or attach unless `'expressions'` is set to `'native'` or `'python'` (P2-2).
    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      language: 'cpp',
      state: SessionState.CREATED,
      sessionLifecycle: 'active'
    });
    mockSessionManager.activeRunGate.mockReturnValue(undefined);
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: { id: 'bp-cpp-pre', file: '/path/to/app.cpp', line: 10, logMessage: 'r={result:?}', verified: false }
    });
    const preLaunch = await callSetBreakpoint({ file: '/path/to/app.cpp', logMessage: 'r={result:?}' });
    const preLaunchBody = JSON.parse(preLaunch.content[0].text);
    expect(preLaunchBody.success).toBe(true);
    expect(preLaunchBody.warning).toBe(
      formatCppPrelaunchDeferredNote(
        validateCodeLldbLogpoint('r={result:?}', { defaultType: 'simple', supportsNativeExpressions: true })!,
        'logpoint'
      )
    );
    expect(preLaunchBody.warning).toContain('{result}');
    expect(preLaunchBody.warning).toContain(
      "will be withheld at launch or attach unless 'expressions' is set to 'native' or 'python'"
    );

    // P2-3: `factory.validate()` (which spawns `cargo -vV` / compiler probes) was NEVER called,
    // and repeated pre-launch `set_breakpoint` calls reuse the memoized `resolveEngineVersion` result!
    expect(validateTrapSpy).not.toHaveBeenCalled();
    expect(resolveEngineVersionSpy).toHaveBeenCalledTimes(1);

    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: { id: 'bp-cpp-pre-2', file: '/path/to/app.cpp', line: 11, logMessage: 'r={result}', verified: false }
    });
    await callSetBreakpoint({ file: '/path/to/app.cpp', line: 11, logMessage: 'r={result}' });
    expect(validateTrapSpy).not.toHaveBeenCalled();
    expect(resolveEngineVersionSpy).toHaveBeenCalledTimes(1);

    // 2. Live paused C++ session with `expressions: 'native'` accepts `{values:?}`:
    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      language: 'cpp',
      state: SessionState.PAUSED,
      adapterCapabilities: { supportsLogPoints: true },
      sessionLifecycle: 'active'
    });
    mockSessionManager.activeRunGate.mockReturnValue({
      backendVersion: '1.12.3',
      runConfig: { expressions: 'native' }
    });
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: { id: 'bp-cpp-nat', file: '/path/to/app.cpp', line: 18, logMessage: 'v={values:?}', verified: true }
    });
    const liveNative = await callSetBreakpoint({ file: '/path/to/app.cpp', logMessage: 'v={values:?}' });
    expect(JSON.parse(liveNative.content[0].text).success).toBe(true);

    // 3. Live paused C++ session with default `Simple` (`runConfig: {}`) refuses `{values:?}` immediately:
    mockSessionManager.activeRunGate.mockReturnValue({
      backendVersion: '1.12.3',
      runConfig: {}
    });
    await expect(callSetBreakpoint({ file: '/path/to/app.cpp', logMessage: 'v={values:?}' })).rejects.toThrow(
      /Invalid logpoint:.*\{values\}/
    );
    expect(validateTrapSpy).not.toHaveBeenCalled();
  });

  it('refuses u32-overflowing .N conditions on plain line breakpoints, logpoints, and function breakpoints while accepting ordinary conditions (M2)', async () => {
    stubCodeLldbFactoryVersion('1.12.3');
    mockSessionManager.getSessionPolicy.mockReturnValue(RustAdapterPolicy);
    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      language: 'rust',
      state: SessionState.CREATED,
      sessionLifecycle: 'active'
    });

    // 1. Plain line breakpoint with `.4294967296` condition -> refused
    await expect(
      callToolHandler({
        method: 'tools/call',
        params: {
          name: 'set_breakpoint',
          arguments: {
            sessionId: 'test-session',
            file: '/path/to/main.rs',
            line: 19,
            condition: 'result.4294967296 == 1'
          }
        }
      })
    ).rejects.toThrow(/Invalid breakpoint condition:.*4294967296/);
    expect(mockSessionManager.setBreakpoint).not.toHaveBeenCalled();

    // 2. Logpoint with valid logMessage and `.4294967296` condition -> refused
    await expect(
      callSetBreakpoint({
        file: '/path/to/main.rs',
        logMessage: 'r={result}',
        condition: 'result.4294967296 == 1'
      })
    ).rejects.toThrow(/Invalid logpoint:.*4294967296/);
    expect(mockSessionManager.setBreakpoint).not.toHaveBeenCalled();

    // 3. Function breakpoint with `.4294967296` condition -> refused
    await expect(
      callToolHandler({
        method: 'tools/call',
        params: {
          name: 'set_breakpoint',
          arguments: {
            sessionId: 'test-session',
            function: 'calculate_sum',
            condition: 'a.4294967296 == 1'
          }
        }
      })
    ).rejects.toThrow(/Invalid breakpoint condition:.*4294967296/);
    expect(mockSessionManager.setFunctionBreakpoint).not.toHaveBeenCalled();

    // 4. Plain syntax-error condition (`result:?`) survives in CodeLLDB -> accepted!
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: { id: 'bp-cond-ok', file: '/path/to/main.rs', line: 19, condition: 'result:?', verified: false }
    });
    const okCond = await callToolHandler({
      method: 'tools/call',
      params: {
        name: 'set_breakpoint',
        arguments: {
          sessionId: 'test-session',
          file: '/path/to/main.rs',
          line: 19,
          condition: 'result:?'
        }
      }
    });
    expect(JSON.parse(okCond.content[0].text).success).toBe(true);
    expect(validateTrapSpy).not.toHaveBeenCalled();
  });

  it('passes through with an accurate version note when resolved CodeLLDB is a different version or unversioned, without duplicating live logMessageCheck (C1, m8)', async () => {
    stubCodeLldbFactoryVersion('1.13.0');
    mockSessionManager.getSessionPolicy.mockReturnValue(RustAdapterPolicy);
    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      language: 'rust',
      state: SessionState.CREATED,
      sessionLifecycle: 'active'
    });

    const expectedNote113 = codelldbVersionUncheckedNote('1.13.0');
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: {
        id: 'bp-113',
        file: '/path/to/main.rs',
        line: 10,
        logMessage: 'result={result:?}',
        verified: false
      }
    });

    const preLaunch = await callSetBreakpoint({ file: '/path/to/main.rs', logMessage: 'result={result:?}' });
    const preLaunchBody = JSON.parse(preLaunch.content[0].text);
    expect(preLaunchBody.success).toBe(true);
    expect(preLaunchBody.warning).toBe(expectedNote113);

    // Structural deduplication (m8): even if the session layer's `logMessageCheck`
    // wording differs from `logPointGate.policyNote`, `warning` suppresses
    // `policyNote` whenever `logMessageCheck` is populated on the breakpoint.
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: {
        id: 'bp-live-dedupe',
        file: '/path/to/main.rs',
        line: 10,
        logMessage: 'result={result:?}',
        verified: true,
        logMessageVerdict: { status: 'unchecked', note: 'Session-layer authoritative note.' }
      }
    });
    const live = await callSetBreakpoint({ file: '/path/to/main.rs', logMessage: 'result={result:?}' });
    const liveBody = JSON.parse(live.content[0].text);
    expect(liveBody.success).toBe(true);
    expect(liveBody.logMessageCheck).toBe('Session-layer authoritative note.');
    expect(liveBody.warning).toBeUndefined();

    // Unversioned binary (`resolveEngineVersion` resolves to `null`) -> reports 'unknown'.
    stubCodeLldbFactoryVersion(null);
    mockSessionManager.setBreakpoint.mockResolvedValueOnce({
      breakpoint: {
        id: 'bp-unknown',
        file: '/path/to/main.rs',
        line: 10,
        logMessage: 'result={result:?}',
        verified: false
      }
    });
    mockSessionManager.getSession.mockReturnValue({
      run: {},
      id: 'test-session',
      language: 'cpp',
      state: SessionState.CREATED,
      sessionLifecycle: 'active'
    });
    mockSessionManager.getSessionPolicy.mockReturnValue(CppAdapterPolicy);
    const unknownRes = await callSetBreakpoint({ file: '/path/to/app.cpp', logMessage: 'result={result:?}' });
    const unknownBody = JSON.parse(unknownRes.content[0].text);
    expect(unknownBody.success).toBe(true);
    expect(unknownBody.warning).toBe(codelldbVersionUncheckedNote(null));
    expect(validateTrapSpy).not.toHaveBeenCalled();
  });

  it('a check that throws sends the breakpoint unchecked and says so, never fails set_breakpoint (issue #1487 follow-up)', async () => {
    stubCodeLldbFactoryVersion('1.12.3');
    mockSessionManager.getSessionPolicy.mockReturnValue({
      name: 'cpp',
      logpoints: {
        supported: true,
        validate: () => {
          throw new RangeError('logpoint guard bug');
        },
        validateCondition: () => {
          throw new RangeError('condition guard bug');
        }
      }
    });
    const logpoint = JSON.parse((await callSetBreakpoint({ logMessage: 'r={result.4294967296}' })).content[0].text);
    expect(logpoint.success).toBe(true);
    expect(logpoint.warning).toContain('Not checked (the check failed: logpoint guard bug); sent as written.');
    const conditioned = JSON.parse(
      (await callSetBreakpoint({ logMessage: undefined, condition: 'result.4294967296 == 1' })).content[0].text
    );
    expect(conditioned.success).toBe(true);
    expect(JSON.stringify(conditioned)).toContain('Not checked (the check failed: condition guard bug); sent as written.');
    expect(mockSessionManager.setBreakpoint).toHaveBeenCalledTimes(2);
  });
});
