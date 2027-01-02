import { endingMessages } from '../../src/session/endings/composer.js';
import { scriptedStops } from '../test-utils/helpers/numbered-stop.js';
import type { ResolveFrameAnchorOptions } from '../../src/session/inspection/frame-anchor-resolver.js';
/**
 * Targeted tests to improve coverage for session-manager-operations.ts
 * Focus on error paths and edge cases (aligned with new APIs)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ErrorMessages } from '../../src/utils/error-messages.js';
import { DapResponseError } from '../../src/proxy/dap-response-error.js';
import { markChildMirrorUnanswered } from '../../src/utils/child-origin-events.js';
import { TEST_SETUP_WRITE } from '../../src/session/machine/transition-table.js';
import { StateShadowError, takeStrictFailures } from '../../src/session/machine/shadow.js';
import path from 'path';
import { SessionManagerOperations } from '../../src/session/session-manager-operations';
import type { SessionManagerDependencies } from '../../src/session/session-manager-core';
import { SessionStore, type ManagedSession } from '../../src/session/session-store';
import type { IProxyManagerFactory } from '../../src/factories/proxy-manager-factory';
import type { IProxyManager } from '../../src/proxy/proxy-manager';
import {
  DebugLanguage,
  JavaAdapterPolicy,
  SessionLifecycleState,
  SessionState,
  type Breakpoint,
  type CustomLaunchRequestArguments,
  type FunctionBreakpoint,
  type ILogger, NO_DEBUG_TARGET_MARKER, ENGINE_THREADS_UNLISTED_FIELD } from '@debugmcp/shared';

/** Concrete subclass for testing the abstract SessionManagerOperations */
class TestableSessionManagerOperations extends SessionManagerOperations {
  protected async handleAutoContinue(_sessionId: string): Promise<void> {
    // no-op for tests
  }
}
import {
  SessionNotFoundError,
  SessionTerminatedError,
  ProxyNotRunningError,
  PythonNotFoundError,
  DebugSessionCreationError
} from '../../src/errors/debug-errors';
import {
  createMockEnvironment,
  createMockLogger,
  createMockNetworkManager
} from '../test-utils/helpers/test-dependencies';
import { createMockFileSystem } from '../test-utils/helpers/test-utils';
import { createMockAdapterRegistry } from '../test-utils/mocks/mock-adapter-registry';
import {
  createPartialSessionStore,
  type PartialSessionStoreMock,
  type ProxyManagerDouble
} from '../test-utils/mocks/session-doubles';
import { FakeDebugAdapter } from '../test-utils/fakes/fake-debug-adapter';
import { internals } from '../test-utils/helpers/operations-internals';
import { setSessionStateForTest } from '../test-utils/helpers/session-state.js';

/**
 * The landing read is the resolver's detailed result (issue #904); these
 * tests only ever cared about the frames, so wrap a frame list (or a promise
 * of one) the way the resolver would answer it.
 */
const detailedFrom = async (opts: Partial<ResolveFrameAnchorOptions> | undefined, frames: unknown[] | Promise<unknown[]>) => {
  await opts?.reader?.sendDapRequest('stackTrace', {});
  return Promise.resolve(frames).then((list) => ({
    frames: list, totalFrameCount: list.length, hiddenFrameCount: 0, allFramesInternal: false
  }));
};

/**
 * Launch args as callers actually send them.
 *
 * `CustomLaunchRequestArguments` does not declare the out-of-band keys the
 * session layer reads back off the merged config: `request`/`__attachMode`
 * select the DAP sequence and shutdown semantics (src/session/launch/
 * proxy-launcher.ts, debug-launcher.ts), `host`/`port` name the attach target,
 * and adapter-specific keys such as the C/C++ adapter's `forceRebuild` ride
 * through verbatim via `genericLaunchConfig = { ...effectiveLaunchArgs }`.
 */
type LaunchArgsWithReservedKeys = Partial<CustomLaunchRequestArguments> & {
  request?: string;
  __attachMode?: boolean;
  host?: string;
  port?: number;
  forceRebuild?: boolean;
};

/**
 * Pass a launch-args literal that carries the reserved keys above. Naming the
 * wider type here (rather than at each literal) is what keeps the excess
 * property check from firing -- no assertion involved.
 */
function launchArgs(args: LaunchArgsWithReservedKeys): Partial<CustomLaunchRequestArguments> {
  return args;
}

/**
 * `removeBreakpoint` answers with either breakpoint kind; the tests below only
 * ever set line breakpoints, so narrow before asserting on `line`.
 */
function asLineBreakpoint(bp: Breakpoint | FunctionBreakpoint | undefined): Breakpoint | undefined {
  return bp && 'line' in bp ? bp : undefined;
}

describe('Session Manager Operations Coverage - Error Paths and Edge Cases', () => {
  let operations: SessionManagerOperations;
  let mockSessionStore: PartialSessionStoreMock;
  let mockProxyManager: ProxyManagerDouble;
  let mockDependencies: SessionManagerDependencies;
  let mockLogger: ILogger;
  let mockSession: ManagedSession;

  beforeEach(() => {
    // Create mock logger
    mockLogger = createMockLogger();

    // Create mock proxy manager (aligned with new IProxyManager shape). This
    // suite installs it on ManagedSession.proxyManager, so it has to BE an
    // IProxyManager at the type level. One sanctioned cast: the proxy double
    // is deliberately partial (see ProxyManagerDouble in session-doubles.ts).
    mockProxyManager = {
      isRunning: vi.fn().mockReturnValue(true),
      getCurrentThreadId: vi.fn().mockReturnValue(1),
      getPreDetachResume: vi.fn().mockReturnValue(undefined),
      getDetachResult: vi.fn().mockReturnValue(undefined),
      sendDapRequest: vi.fn().mockResolvedValue({}),
      stop: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
      on: vi.fn(),
      start: vi.fn().mockResolvedValue(undefined)
    } as unknown as ProxyManagerDouble;
    mockProxyManager.on.mockImplementation(() => mockProxyManager);
    mockProxyManager.off.mockImplementation(() => mockProxyManager);
    mockProxyManager.once.mockImplementation(() => mockProxyManager);
    mockProxyManager.removeListener.mockImplementation(() => mockProxyManager);

    // Create mock session (aligned with new session model)
    mockSession = {
      run: {},
      id: 'test-session',
      name: 'Test Session',
      language: DebugLanguage.PYTHON,
      state: SessionState.CREATED,
      sessionLifecycle: SessionLifecycleState.ACTIVE,
      proxyManager: mockProxyManager,
      breakpoints: new Map(),
      functionBreakpoints: new Map(),
      createdAt: new Date(),
      updatedAt: new Date(),
      executablePath: 'python'
    };

    // Create mock session store (aligned with SessionStoreFactory usage).
    // Unlike the shared default, getOrThrow here throws for an unknown id —
    // the not-found paths below depend on it.
    mockSessionStore = createPartialSessionStore(mockSession);
    mockSessionStore.getOrThrow.mockImplementation((sessionId: string) => {
      const session = mockSession.id === sessionId ? mockSession : null;
      if (!session) {
        throw new SessionNotFoundError(sessionId);
      }
      return session;
    });

    // Create mock dependencies (aligned with new constructor dependencies)
    // Pre-configured helper: pathExists/ensureDir already answer true/undefined.
    const fileSystem = createMockFileSystem();
    const networkManager = createMockNetworkManager();
    vi.mocked(networkManager.findFreePort).mockResolvedValue(9000);
    const adapterRegistry = createMockAdapterRegistry();
    vi.mocked(adapterRegistry.create).mockResolvedValue(
      new FakeDebugAdapter({
        language: DebugLanguage.PYTHON,
        resolveExecutablePath: async () => 'python'
      })
    );
    // Implementation (not mockResolvedValue) so it survives mock resets;
    // a factory that declares no modes lets the attach-'none' gate fall
    // through while still being exercised (issue #435 part 4 review).
    // Not undefined: that is an unread declaration, refused (issue #1654).
    vi.mocked(adapterRegistry.getFactoryMetadata).mockImplementation(async (language: string) => ({
      language, displayName: language, version: '0.0.0', author: 'test', description: 'declares no modes'
    }));
    // A vi.fn slot rather than MockProxyManagerFactory: tests below stub
    // `create` per case (`mockReturnValueOnce`, a throwing implementation).
    const proxyManagerFactory: IProxyManagerFactory = {
      create: vi.fn<IProxyManagerFactory['create']>(() => mockProxyManager)
    };

    mockDependencies = {
      logger: mockLogger,
      fileSystem,
      networkManager,
      environment: createMockEnvironment(),
      adapterRegistry,
      proxyManagerFactory,
      // One sanctioned cast: the store double is deliberately partial (see PartialSessionStore).
      sessionStoreFactory: { create: vi.fn(() => mockSessionStore as unknown as SessionStore) }
    };

    // Create operations instance with config
    operations = new TestableSessionManagerOperations({ logDirBase: '/tmp/logs' }, mockDependencies);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  /**
   * What an adapter event does to the session, done the way the core's
   * handlers do it — through the state writer — so that the launch's waits,
   * which read the session's state rather than proxy events (issues #823,
   * #849), see it. A pause needs its stop on record first, as in the core.
   */
  function moveSessionTo(state: SessionState, lastStop?: ManagedSession['lastStop']): void {
    if (lastStop) {
      mockSession.lastStop = lastStop;
    }
    internals(operations).opsContext.updateState(mockSession, state, TEST_SETUP_WRITE);
  }

  describe('ProxyLauncher.start edge cases', () => {
    it('bubbles meaningful error when log directory creation fails', async () => {
      vi.mocked(mockDependencies.fileSystem.ensureDir).mockRejectedValueOnce(new Error('disk full'));

      await expect(
        internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'script.py' })
      ).rejects.toThrow('Failed to create session log directory: disk full');
    });

    it('raises PythonNotFoundError when adapter cannot resolve interpreter', async () => {
      const adapterStub = new FakeDebugAdapter({
        language: DebugLanguage.PYTHON,
        resolveExecutablePath: async () => {
          throw new Error('python not found');
        }
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      await expect(
        internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'script.py' })
      ).rejects.toBeInstanceOf(PythonNotFoundError);
      // The adapter never reached a ProxyManager, so its registry slot must
      // be released here (issue #552 review).
      expect(adapterStub.dispose).toHaveBeenCalledTimes(1);
    });

    it('disposes the adapter when the launch transform rejects', async () => {
      mockSession.language = DebugLanguage.CPP;
      const adapterStub = new FakeDebugAdapter({
        language: DebugLanguage.CPP,
        transformLaunchConfig: async () => {
          throw new Error('C/C++ compile failed: boom');
        }
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      await expect(
        internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'main.cpp' })
      ).rejects.toThrow('C/C++ compile failed: boom');
      expect(adapterStub.dispose).toHaveBeenCalledTimes(1);
      expect(adapterStub.resolveExecutablePath).not.toHaveBeenCalled();
    });

    it('surfaces the MSVC verdict as the structured sentinel when the transform rejects under behavior=error', async () => {
      mockSession.language = DebugLanguage.CPP;
      const validation = {
        compatible: false,
        behavior: 'error',
        toolchain: 'msvc',
        message: 'MSVC binaries are not supported by CodeLLDB'
      };
      const adapterStub = new FakeDebugAdapter({
        language: DebugLanguage.CPP,
        transformLaunchConfig: async () => {
          throw new Error(validation.message);
        }
        // The toolchain verdict is duck-typed by the launcher, not an
        // IDebugAdapter member, so it is attached as an extra rather than
        // smuggled in through a cast.
      }).withExtras({ consumeLastToolchainValidation: vi.fn(() => validation) });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      let capturedError: unknown;
      try {
        await internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'msvc.exe' });
      } catch (error) {
        capturedError = error;
      }

      expect((capturedError as Error).message).toBe('MSVC_TOOLCHAIN_DETECTED');
      expect((capturedError as { toolchainValidation?: unknown }).toolchainValidation).toBe(validation);
      expect(mockSession.run.toolchainValidation).toBe(validation);
      expect(adapterStub.dispose).toHaveBeenCalledTimes(1);
    });

    it('clears a stale toolchain verdict when the transform rejects for another reason', async () => {
      mockSession.language = DebugLanguage.CPP;
      mockSession.run.toolchainValidation = {
        compatible: false,
        behavior: 'warn',
        toolchain: 'msvc',
        message: 'stale verdict from a previous launch'
      } as any;
      const adapterStub = new FakeDebugAdapter({
        language: DebugLanguage.CPP,
        transformLaunchConfig: async () => {
          throw new Error('C/C++ compile failed: syntax error');
        }
      }).withExtras({ consumeLastToolchainValidation: vi.fn(() => undefined) });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      await expect(
        internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'main.cpp' })
      ).rejects.toThrow('C/C++ compile failed: syntax error');
      expect(mockSession.run.toolchainValidation).toBeUndefined();
    });

    it('wraps unresolved executable errors for non-python languages', async () => {
      mockSession.language = DebugLanguage.JAVASCRIPT;
      const adapterStub = new FakeDebugAdapter({
        language: DebugLanguage.JAVASCRIPT,
        resolveExecutablePath: async () => {
          throw new Error('node missing');
        }
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      await expect(
        internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'app.js' })
      ).rejects.toBeInstanceOf(DebugSessionCreationError);
    });

    it('starts proxy manager with resolved configuration', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);

      const proxyInstance: any = {
        ...mockProxyManager,
        start: vi.fn().mockResolvedValue(undefined),
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn()
      };
      proxyInstance.on.mockReturnValue(proxyInstance);
      proxyInstance.off.mockReturnValue(proxyInstance);
      proxyInstance.once.mockReturnValue(proxyInstance);
      proxyInstance.removeListener.mockReturnValue(proxyInstance);
      vi.mocked(mockDependencies.proxyManagerFactory.create).mockReturnValueOnce(proxyInstance);

      const scriptArgs = ['--flag'];
      const dapArgs = { stopOnEntry: true, justMyCode: true };
      mockSession.breakpoints.set('bp-1', {
        id: 'bp-1',
        file: 'script.py',
        line: 12,
        condition: 'x > 0',
        verified: false
      });

      await internals(operations).proxyLauncher.start(mockSession, {
        scriptPath: 'script.py',
        scriptArgs,
        dapLaunchArgs: dapArgs
      });

      expect(mockDependencies.fileSystem.ensureDir).toHaveBeenCalled();
      expect(mockDependencies.networkManager.findFreePort).toHaveBeenCalled();
      expect(mockDependencies.adapterRegistry.create).toHaveBeenCalledWith(
        mockSession.language,
        expect.objectContaining({
          sessionId: mockSession.id,
          scriptPath: 'script.py',
          scriptArgs
        })
      );
      expect(proxyInstance.start).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: mockSession.id,
          scriptPath: 'script.py',
          scriptArgs,
          stopOnEntry: true
        })
      );
      expect(mockSession.proxyManager).toBe(proxyInstance);
      expect(mockSessionStore.update).toHaveBeenCalledWith(
        mockSession.id,
        expect.objectContaining({ logDir: expect.stringContaining(`run-`) })
      );
    });

    it('captures MSVC toolchain validation and throws structured error', async () => {
      mockSession.language = DebugLanguage.RUST;
      const validation = {
        compatible: false,
        behavior: 'warn',
        toolchain: 'msvc',
        message: 'MSVC binaries have limited support'
      };

      const adapterStub = new FakeDebugAdapter({
        language: DebugLanguage.RUST,
        transformLaunchConfig: async () => ({ program: 'debug.exe' })
      }).withExtras({ consumeLastToolchainValidation: vi.fn(() => validation) });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      let capturedError: unknown;
      try {
        await internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'debug.exe' });
      } catch (error) {
        capturedError = error;
      }

      expect(adapterStub.consumeLastToolchainValidation).toHaveBeenCalled();
      expect(capturedError).toBeInstanceOf(Error);
      expect((capturedError as Error).message).toBe('MSVC_TOOLCHAIN_DETECTED');
      expect((capturedError as { toolchainValidation?: unknown }).toolchainValidation).toBe(validation);
      expect(mockSession.run.toolchainValidation).toBe(validation);
      expect(adapterStub.resolveExecutablePath).not.toHaveBeenCalled();
    });
  });

  describe('startDebugging toolchain handling', () => {
    it('returns structured response when MSVC toolchain is detected', async () => {
      mockSession.proxyManager = undefined;
      mockSession.language = DebugLanguage.RUST;
      const validation = {
        compatible: false,
        behavior: 'warn',
        toolchain: 'msvc',
        message: 'MSVC binaries provide limited debugger data'
      };
      mockSession.run.toolchainValidation = validation;

      const startProxySpy = vi
        .spyOn(internals(operations).proxyLauncher, 'start')
        .mockImplementation(async () => {
          const error = new Error('MSVC_TOOLCHAIN_DETECTED') as Error & {
            toolchainValidation?: unknown;
          };
          error.toolchainValidation = validation;
          throw error;
        });

      try {
        const result = await operations.startDebugging('test-session', 'debug.exe');

        expect(result.success).toBe(false);
        expect(result.error).toBe('MSVC_TOOLCHAIN_DETECTED');
        expect(result.canContinue).toBe(true);
        expect(result.data).toEqual(
          expect.objectContaining({
            toolchainValidation: validation,
            message: validation.message
          })
        );

        expect(mockSession.state).toBe(SessionState.CREATED);
        const lastStateCall = mockSessionStore.updateState.mock.calls.at(-1);
        expect(lastStateCall?.[0]).toBe(mockSession.id);
        expect(lastStateCall?.[1]).toBe(SessionState.CREATED);
        expect(mockSessionStore.update).toHaveBeenCalledWith(
          mockSession.id,
          expect.objectContaining({ sessionLifecycle: SessionLifecycleState.CREATED })
        );
      } finally {
        startProxySpy.mockRestore();
      }
    });

    it('does not classify an unrelated launch failure from a stale session verdict', async () => {
      mockSession.proxyManager = undefined;
      mockSession.language = DebugLanguage.CPP;
      mockSession.run.toolchainValidation = {
        compatible: false,
        behavior: 'warn',
        toolchain: 'msvc',
        message: 'stale verdict from an earlier launch'
      } as any;

      const startProxySpy = vi
        .spyOn(internals(operations).proxyLauncher, 'start')
        .mockRejectedValue(new Error('C/C++ compile failed: syntax error'));

      try {
        const result = await operations.startDebugging('test-session', 'main.cpp');

        expect(result).toEqual(expect.objectContaining({
          success: false,
          error: 'C/C++ compile failed: syntax error',
          state: SessionState.ERROR
        }));
        expect(result.error).not.toBe('MSVC_TOOLCHAIN_DETECTED');
        expect(result.canContinue).toBeUndefined();
      } finally {
        startProxySpy.mockRestore();
      }
    });
  });

  describe('Operation Failures with Error Details', () => {
    it('should handle continue failure with no proxy', async () => {
      mockSession.proxyManager = undefined;

      await expect(operations.continue('test-session'))
        .rejects.toThrow(ProxyNotRunningError);
    });

    it('should handle continue failure with proxy not running', async () => {
      mockProxyManager.isRunning.mockReturnValue(false);

      await expect(operations.continue('test-session'))
        .rejects.toThrow(ProxyNotRunningError);
    });

    it('should handle continue request failure', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockSession.lastStop = { reason: 'breakpoint', threadId: 1, timestamp: Date.now() };
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Network error'));

      await expect(operations.continue('test-session'))
        .rejects.toThrow('Network error');
    });

    it('should handle stepOver failure with DAP error response', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Not in valid state for step'));

      const result = await operations.stepOver('test-session');
      
      expect(result.success).toBe(false);
      expect(result.error).toContain('Not in valid state');
    });

    it('should handle stepInto failure with exception', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('DAP protocol error'));

      const result = await operations.stepInto('test-session');
      
      expect(result.success).toBe(false);
      expect(result.error).toContain('DAP protocol error');
    });

    it('should report a pending step when no stopped event arrives within the grace window', async () => {
      vi.useFakeTimers();

      setSessionStateForTest(mockSession, SessionState.PAUSED);
      // Simulate a long-running step by not emitting the 'stopped' event
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      // Setup once to do nothing (no stopped event will fire)
      mockProxyManager.once.mockImplementation(() => {});

      const stepOutPromise = operations.stepOut('test-session');

      // Fast-forward past the grace window (5 seconds)
      await vi.advanceTimersByTimeAsync(5100);

      const result = await stepOutPromise;

      // A slow step is not a failure: the tool reports success with a pending
      // marker and the session completes the step asynchronously.
      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.RUNNING);
      const data = result.data;
      expect(data?.pending).toBe(true);
      expect(data?.message).toContain('still executing');

      vi.useRealTimers();
    });

    it("appends the policy's explanation to a pending step when the adapter can explain a lost step (issue #678)", async () => {
      prepareInspection();
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockSession.run.attachMode = false;
        mockSession.run.lastLaunch = { scriptPath: '/app/dist/index.js', dapLaunchArgs: { justMyCode: true }, launchedAt: 1 };
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        mockProxyManager.once.mockImplementation(() => {});

        const describePendingStop = vi.fn().mockReturnValue('Explained by the policy.');
        vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({ describePendingStop } as any);
        const rawTop = { id: 7, name: 'handle', file: '/app/node_modules/router/index.js', line: 160 };
        const detailed = vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation(async (_id, _thread, _all, opts) => {
          await opts!.reader!.sendDapRequest('stackTrace', { threadId: 1 });
          return { frames: [rawTop], totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false } as never;
        });

        const promise = operations.stepOver('test-session');
        await vi.advanceTimersByTimeAsync(5100);
        const result = await promise;

        expect(result.data?.pending).toBe(true);
        expect(result.data?.message).toBe(`${ErrorMessages.stepStillRunning(5)} Explained by the policy.`);
        // The raw paused frame, not the filtered display: internals included, no readiness wait
        expect(detailed).toHaveBeenCalledWith('test-session', 1, true, { ensureStackReady: false, reader: expect.anything() });
        expect(describePendingStop).toHaveBeenCalledWith({
          operation: 'step',
          attachMode: false,
          // The launcher's merge order: defaultDapLaunchArgs under the caller's dapLaunchArgs
          launch: { dapLaunchArgs: { stopOnEntry: false, justMyCode: true }, adapterLaunchConfig: undefined },
          fromFrame: rawTop
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the pending-step message free of policy text while still reading the origin stack for provenance (issues #678, #1180)', async () => {
      prepareInspection();
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        mockProxyManager.once.mockImplementation(() => {});
        vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({} as any);
        const detailed = vi.spyOn(operations, 'getStackTraceDetailed');

        const promise = operations.stepOver('test-session');
        await vi.advanceTimersByTimeAsync(5100);
        const result = await promise;

        expect(result.data?.pending).toBe(true);
        expect(result.data?.message).toBe(ErrorMessages.stepStillRunning(5));
        expect(detailed).toHaveBeenCalledWith('test-session', 1, true, { ensureStackReady: false, reader: expect.anything() });
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses the step, sending nothing, when the session stops being paused during the origin read (issue #678 review)', async () => {
      prepareInspection();
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({ describePendingStop: () => undefined } as any);
        vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation(async () => {
          // A continue_execution landed while the stackTrace was in flight:
          // the pre-flight PAUSED check is stale by the time the step is sent.
          setSessionStateForTest(mockSession, SessionState.RUNNING);
          return { frames: [], totalFrameCount: 0, hiddenFrameCount: 0, allFramesInternal: false } as never;
        });

        const result = await operations.stepOver('test-session');

        expect(result.success).toBe(false);
        expect(result.error).toBe('Not paused');
        expect(mockProxyManager.sendDapRequest.mock.calls.map(([command]) => command)).not.toContain('next');
        expect(mockSession.state).toBe(SessionState.RUNNING);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends the step after a bounded wait when the origin read hangs (issue #678 review)', async () => {
      prepareInspection();
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        mockProxyManager.once.mockImplementation(() => {});
        vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({ describePendingStop: () => undefined } as any);
        vi.spyOn(operations, 'getStackTraceDetailed').mockReturnValue(new Promise(() => {}) as never);

        const promise = operations.stepOver('test-session');
        // A fifth of the step grace window, not the 30s DAP request timeout.
        await vi.advanceTimersByTimeAsync(1100);
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('next', { threadId: 1 }, { stepOwner: expect.anything() });
        await vi.advanceTimersByTimeAsync(5100);
        const result = await promise;
        expect(result.data?.pending).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('handles stepOut when internal execution rejects', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      const execSpy = vi.spyOn(internals(operations).execution, 'executeStep').mockRejectedValue(new Error('internal failure'));

      // Only this spy makes a step fail while paused, before any request: the
      // transition table has no row for it (paused -> failed on resume-failed),
      // so the unit project's strict mode fails the write after the gate made it.
      await expect(operations.stepOut('test-session')).rejects.toBeInstanceOf(StateShadowError);
      expect(mockSession.state).toBe(SessionState.ERROR);
      expect(takeStrictFailures()).toEqual([
        expect.objectContaining({ outcome: 'no-row', site: 'step.failed', event: 'resume-failed', from: 'paused', actual: 'failed' })
      ]);

      // Recorded, never thrown, as a server runs: today's answer.
      vi.stubEnv('MCP_STATE_SHADOW', 'record');
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      const result = await operations.stepOut('test-session');

      expect(result.success).toBe(false);
      expect(result.error).toContain('internal failure');
      expect(mockSession.state).toBe(SessionState.ERROR);
      expect(takeStrictFailures()).toEqual([]);
      execSpy.mockRestore();
    });
  });

  describe('Set Breakpoint Error Scenarios', () => {
    it('should handle setBreakpoint with no proxy', async () => {
      mockSession.proxyManager = undefined;

      const { breakpoint: result } = await operations.setBreakpoint('test-session', { file: 'test.py', line: 10 });
      
      // Without proxy, breakpoint is queued but not verified
      expect(result.verified).toBe(false);
      expect(result.file).toBe('test.py');
      expect(result.line).toBe(10);
    });

    it('should handle setBreakpoint with DAP failure', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [{
            verified: false,
            message: 'Invalid line number',
            line: 10
          }]
        }
      });

      const { breakpoint: result } = await operations.setBreakpoint('test-session', { file: 'test.py', line: 10 });
      
      expect(result.verified).toBe(false);
      expect(result.message).toContain('Invalid line number');
    });

    it('should handle setBreakpoint with empty response', async () => {
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: []
        }
      });

      const { breakpoint: result } = await operations.setBreakpoint('test-session', { file: 'test.py', line: 10 });
      
      expect(result.verified).toBe(false);
    });

    it('should handle setBreakpoint network error', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Connection lost'));

      // Error is caught and logged, breakpoint is still created but unverified
      const { breakpoint: result } = await operations.setBreakpoint('test-session', { file: 'test.py', line: 10 });

      expect(result.verified).toBe(false);
      expect(mockLogger.error).toHaveBeenCalled();
    });

    describe('ruby attach live-sync warning guidance (#357)', () => {
      const RDBG_ERROR = new Error('/host/path/app.rb is not available');
      const GUIDANCE = /attach sessions send breakpoint paths to the remote debugger verbatim/i;

      it('appends topology guidance for a ruby attach session when rdbg rejects the path', async () => {
        mockSession.language = DebugLanguage.RUBY;
        mockSession.run.attachMode = true;
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockRejectedValue(RDBG_ERROR);

        const { warning } = await operations.setBreakpoint('test-session', { file: '/host/path/app.rb', line: 5 });

        expect(warning).toContain('live sync failed');
        expect(warning).toContain('is not available');
        expect(warning).toMatch(GUIDANCE);
        expect(warning).toContain('localfsMap');
      });

      it('does not append guidance for a ruby launch session', async () => {
        mockSession.language = DebugLanguage.RUBY;
        mockSession.run.attachMode = false;
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockRejectedValue(RDBG_ERROR);

        const { warning } = await operations.setBreakpoint('test-session', { file: '/host/path/app.rb', line: 5 });

        expect(warning).toContain('live sync failed');
        expect(warning).not.toMatch(GUIDANCE);
      });

      it('does not append guidance for other languages or other errors', async () => {
        mockSession.language = DebugLanguage.PYTHON;
        mockSession.run.attachMode = true;
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockRejectedValue(RDBG_ERROR);

        const { warning: pyWarning } = await operations.setBreakpoint('test-session', { file: 'a.py', line: 5 });
        expect(pyWarning).not.toMatch(GUIDANCE);

        mockSession.language = DebugLanguage.RUBY;
        mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Connection lost'));
        const { warning: otherWarning } = await operations.setBreakpoint('test-session', { file: 'a.rb', line: 5 });
        expect(otherWarning).toContain('live sync failed');
        expect(otherWarning).not.toMatch(GUIDANCE);
      });

      it('appends the same guidance on the function-breakpoint sync path', async () => {
        mockSession.language = DebugLanguage.RUBY;
        mockSession.run.attachMode = true;
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockSession.functionBreakpoints = new Map();
        mockProxyManager.sendDapRequest.mockRejectedValue(RDBG_ERROR);

        const { warning } = await operations.setFunctionBreakpoint('test-session', { functionName: 'MyClass#run' });

        expect(warning).toContain('live sync failed');
        expect(warning).toMatch(GUIDANCE);
      });
    });
  });

  function prepareInspection() {
    mockSession.lastStop = { reason: 'breakpoint', timestamp: 1, threadId: 1 };
    scriptedStops(mockSession);
  }

  describe('Get Variables Error Scenarios', () => {
    beforeEach(prepareInspection);
    it('should handle getVariables with no proxy', async () => {
      mockSession.proxyManager = undefined;

      const result = await operations.getVariables('test-session', 100);
      
      // Returns empty array when no proxy
      expect(result).toEqual([]);
    });

    it('should handle getVariables when not paused', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);

      const result = await operations.getVariables('test-session', 100);
      
      // Returns empty array when not paused
      expect(result).toEqual([]);
    });

    it('should handle getVariables DAP error', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Invalid variables reference'));

      const result = await operations.getVariables('test-session', 999);
      
      // Returns empty array on error
      expect(result).toEqual([]);
    });
  });

  describe('Get Stack Trace Error Scenarios', () => {
    beforeEach(prepareInspection);
    it('should handle getStackTrace with no proxy', async () => {
      mockSession.proxyManager = undefined;

      const result = await operations.getStackTrace('test-session', 1);
      
      // Returns empty array when no proxy
      expect(result).toEqual([]);
    });

    it('should handle getStackTrace when not paused', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);

      const result = await operations.getStackTrace('test-session', 1);
      
      // Returns empty array when not paused
      expect(result).toEqual([]);
    });

    it('should handle getStackTrace with empty frames', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          stackFrames: []
        }
      });

      const result = await operations.getStackTrace('test-session', 1);
      
      expect(result).toEqual([]);
    });

    it('should treat a malformed getStackTrace response as an error', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          // Missing stackFrames property
        }
      });

      // Malformed responses must not be flattened into an empty-but-successful
      // stack trace (issue #124).
      await expect(operations.getStackTrace('test-session', 1))
        .rejects.toThrow('did not include stack frames');
    });

    it('should propagate getStackTrace network failures', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Proxy disconnected'));

      await expect(operations.getStackTrace('test-session', 1))
        .rejects.toThrow('Proxy disconnected');
    });
  });

  describe('Get Scopes Error Scenarios', () => {
    beforeEach(prepareInspection);
    it('should handle getScopes with no proxy', async () => {
      mockSession.proxyManager = undefined;

      const result = await operations.getScopes('test-session', 0);
      
      // Returns empty array when no proxy
      expect(result).toEqual([]);
    });

    it('should handle getScopes when not paused', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);

      const result = await operations.getScopes('test-session', 0);
      
      // Returns empty array when not paused
      expect(result).toEqual([]);
    });

    it('should handle getScopes with invalid frame ID', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          scopes: []
        }
      });

      const result = await operations.getScopes('test-session', -1);
      
      expect(result).toEqual([]);
    });

    it('should handle getScopes protocol error', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Frame not found'));

      const result = await operations.getScopes('test-session', 999);
      
      // Returns empty array on error
      expect(result).toEqual([]);
    });
  });

  describe('Evaluate Expression Error Scenarios', () => {
    beforeEach(prepareInspection);
    it('should handle evaluateExpression with no proxy', async () => {
      mockSession.proxyManager = undefined;

      const result = await operations.evaluateExpression('test-session', 'x + 1');
      
      expect(result.success).toBe(false);
      expect(result.error).toContain('No active debug session');
    });

    it('should handle evaluateExpression with evaluation error', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ // For stack trace
          body: {
            stackFrames: [{ id: 1 }]
          }
        })
        .mockResolvedValueOnce({ // For evaluate
          body: {
            result: '',
            success: false,
            message: 'NameError: name \'x\' is not defined'
          }
        });

      const result = await operations.evaluateExpression('test-session', 'x + 1');
      
      expect(result.success).toBe(true); // DAP response is successful, even if evaluation had error
      expect(result.result).toBe('');
    });

    it('should handle evaluateExpression network failure', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ // For stack trace
          body: {
            stackFrames: [{ id: 1 }]
          }
        })
        .mockRejectedValueOnce(new Error('Request failed')); // For evaluate

      const result = await operations.evaluateExpression('test-session', 'print("test")');
      
      expect(result.success).toBe(false);
      expect(result.error).toContain('Request failed');
    });

    it('maps syntax errors to friendly messages', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({
          body: {
            stackFrames: [{ id: 7 }]
          }
        })
        .mockRejectedValueOnce(new Error('SyntaxError: invalid syntax'));

      const result = await operations.evaluateExpression('test-session', 'def foo(');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Syntax error in expression');
    });

    it('should handle evaluateExpression with timeout', async () => {
      vi.useFakeTimers();
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ // For stack trace
          body: {
            stackFrames: [{ id: 1 }]
          }
        })
        .mockImplementationOnce(() => 
          new Promise((resolve) => 
            setTimeout(() => resolve({
              body: {
                result: '',
                success: false
              }
            }), 100)
          )
        );

      const promise = operations.evaluateExpression('test-session', 'while True: pass');
      await vi.advanceTimersByTimeAsync(120);
      const result = await promise;
      
      expect(result.success).toBe(true); // Response received
      expect(result.result).toBe('');
      vi.useRealTimers();
    });
  });

  describe('Evaluate Expression Success Scenarios', () => {
    beforeEach(prepareInspection);
    it('evaluates expression after resolving stack trace frame', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.isRunning.mockReturnValue(true);
      mockProxyManager.getCurrentThreadId.mockReturnValue(5);

      mockProxyManager.sendDapRequest.mockImplementation(
        async (command: string, args: unknown) => {
          if (command === 'stackTrace') {
            return {
              body: {
                stackFrames: [{ id: 123 }],
              },
            };
          }
          if (command === 'evaluate') {
            return {
              body: {
                result: '42',
                type: 'int',
                variablesReference: 0,
                namedVariables: 1,
                indexedVariables: 0,
              },
            };
          }
          return {};
        }
      );

      const result = await operations.evaluateExpression('test-session', '6*7');

      expect(result.success).toBe(true);
      expect(result.result).toBe('42');
      expect(result.type).toBe('int');
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'stackTrace',
        expect.objectContaining({ threadId: 5 }), { boundRead: expect.anything() }
      );
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'evaluate',
        expect.objectContaining({ expression: '6*7', frameId: 123 }), { boundRead: expect.anything() }
      );
    });
  });

  describe('Evaluate Expression timeout override (issue #142)', () => {
    beforeEach(prepareInspection);
    beforeEach(() => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'stackTrace') {
          return { body: { stackFrames: [{ id: 123 }] } };
        }
        if (command === 'evaluate') {
          return { body: { result: '42', variablesReference: 0 } };
        }
        return {};
      });
    });

    it('forwards the override to the evaluate request but not the stackTrace pre-request', async () => {
      const result = await operations.evaluateExpression('test-session', '6*7', undefined, 120000);

      expect(result.success).toBe(true);
      // The internal stackTrace pre-request keeps the default timeout
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'stackTrace',
        expect.objectContaining({ threadId: 1 }), { boundRead: expect.anything() }
      );
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'evaluate',
        expect.objectContaining({ expression: '6*7', frameId: 123 }),
        { timeoutMs: 120000, boundRead: expect.anything() }
      );
    });

    it('rejects a non-positive or non-finite timeout without sending any DAP request', async () => {
      for (const bad of [0, -5, NaN]) {
        const result = await operations.evaluateExpression('test-session', 'x', undefined, bad);

        expect(result.success).toBe(false);
        expect(result.error).toContain('timeout');
      }
      expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalled();
    });

    it('clamps the override to 600000ms with a warning', async () => {
      const result = await operations.evaluateExpression('test-session', 'x', 123, 900000);

      expect(result.success).toBe(true);
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'evaluate',
        expect.objectContaining({ expression: 'x', frameId: 123 }),
        { timeoutMs: 600000, boundRead: expect.anything() }
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('600000'));
    });

    it('appends a hint naming the timeout arg when the evaluate request times out', async () => {
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ body: { stackFrames: [{ id: 1 }] } })
        .mockRejectedValueOnce(new Error("Request 'evaluate' timed out after 30s"));

      const result = await operations.evaluateExpression('test-session', 'slow()');

      expect(result.success).toBe(false);
      expect(result.error).toContain('timed out');
      expect(result.error).toContain("larger 'timeout'");
    });
  });

  describe('Start Debugging Error Scenarios', () => {
    it('answers a dry run from the launch preparation without starting a proxy (issue #812)', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);
      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      mockSessionStore.getOrThrow.mockReturnValue(mockSession);
      const startSpy = vi.spyOn(internals(operations).proxyLauncher, 'start');

      const result = await operations.startDebugging('test-session', 'dry-run.py', undefined, undefined, true);

      expect(startSpy).not.toHaveBeenCalled();
      expect(result!.success).toBe(true);
      // The answer's state is the session's own, and the session is as it was.
      expect(result!.state).toBe(SessionState.CREATED);
      expect(result!.data?.dryRun).toBe(true);
      expect(typeof result!.data?.command).toBe('string');
      expect(mockSession.proxyManager).toBeUndefined();
      expect(mockSession.state).toBe(SessionState.CREATED);
    });

    it('should handle startDebugging with proxy creation failure', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);

      vi.mocked(mockDependencies.proxyManagerFactory.create).mockImplementation(() => {
        throw new Error('Port allocation failed');
      });

      const result = await operations.startDebugging('test-session', 'test.py');

      expect(result!.success).toBe(false);
      expect(result!.error).toContain('Port allocation failed');
    });

    it('should handle startDebugging with launch failure', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);

      mockProxyManager.start.mockRejectedValue(new Error('Failed to launch debuggee'));

      const result = await operations.startDebugging('test-session', 'test.py');

      expect(result!.success).toBe(false);
      expect(result!.error).toContain('Failed to launch debuggee');
    });

    it('captures proxy log tail when initialization throws', async () => {
      mockSession.logDir = '/tmp/session-logs';
      vi.mocked(mockDependencies.fileSystem.readTail).mockResolvedValueOnce('first line\nsecond line\nthird line');

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockRejectedValue(new Error('Proxy failed to initialize'));

      const result = await operations.startDebugging('test-session', 'test.py');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Proxy failed to initialize');
      // The tail is read straight through — no exists-then-read pair, which
      // raced the proxy still writing (and rotating) this very file.
      expect(mockDependencies.fileSystem.readTail).toHaveBeenCalledWith(
        path.join('/tmp/session-logs', 'proxy-test-session.log'),
        64 * 1024
      );
      expect(mockProxyManager.stop).toHaveBeenCalled();
      expect(mockSession.proxyManager).toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Detailed error in startDebugging'),
        expect.objectContaining({ proxyLogTail: expect.stringContaining('second line') })
      );
    });

    it('tears a failed launch down session-preservingly: listeners, mirror record, and a failing stop', async () => {
      mockSession.proxyManager = undefined;
      mockSession.exposure = { host: '127.0.0.1', port: 4711, token: 't', exposedAt: 0 };
      const failingProxy = {
        ...mockProxyManager,
        stop: vi.fn().mockRejectedValue(new Error('stop exploded')),
        removeListener: vi.fn()
      };
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = failingProxy;
        throw new Error('Timeout waiting for proxy initialization');
      });

      // The launch error, not the teardown's: a rejecting stop() used to
      // escape this catch and turn the reported failure into a rejection.
      const result = await operations.startDebugging('test-session', 'test.py');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Timeout waiting for proxy initialization');
      expect(result.state).toBe(SessionState.ERROR);
      expect(failingProxy.stop).toHaveBeenCalledTimes(1);
      expect(mockSession.proxyManager).toBeUndefined();
      // The mirror listener lived in the stopped worker (issue #217).
      expect(mockSession.exposure).toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Error stopping proxy for session test-session'),
        'stop exploded'
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Detailed error in startDebugging'),
        expect.objectContaining({ message: 'Timeout waiting for proxy initialization' })
      );
    });

    it('reports {success:false} instead of rejecting when the session is closed while a failed launch is torn down', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);
      mockSession.proxyManager = undefined;
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        throw new Error('Timeout waiting for proxy initialization');
      });
      // The teardown (DAP drain, force-kill, log read) is the window a
      // concurrent close_debug_session lands in: model it by removing the
      // session from the store while stopProxyPreservingSession is in flight.
      vi.spyOn(internals(operations), 'stopProxyPreservingSession')
        .mockImplementation(async (session: ManagedSession): Promise<number> => {
          session.proxyManager = undefined;
          mockSessionStore.getOrThrow.mockImplementation((sessionId: string) => {
            throw new SessionNotFoundError(sessionId);
          });
          return 0;
        });

      const result = await operations.startDebugging('test-session', 'test.py');

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          state: SessionState.STOPPED,
          error: 'Timeout waiting for proxy initialization'
        })
      );
      // No state write after the session was gone: the last one is INITIALIZING.
      expect(mockSessionStore.updateState.mock.calls.at(-1)?.[1]).toBe(SessionState.INITIALIZING);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Detailed error in startDebugging'),
        expect.anything()
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('was closed while its failed setup was being torn down')
      );
    });

    it('awaits a teardown still in flight from a terminal event before relaunching (issue #502)', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);
      // A terminal event handler nulls proxyManager and leaves its stop()
      // pending; the relaunch must wait for it even with no live handle.
      mockSession.proxyManager = undefined;
      let stopSettled = false;
      mockSession.pendingProxyStop = new Promise<void>((resolve) => {
        setImmediate(() => {
          stopSettled = true;
          resolve();
        });
      });
      let stopSettledAtStart: boolean | undefined;
      let pendingAtStart: unknown = 'unset';
      const startSpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        stopSettledAtStart = stopSettled;
        pendingAtStart = mockSession.pendingProxyStop;
        throw new Error('launch aborted');
      });

      const result = await operations.startDebugging('test-session', 'test.py');

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(stopSettledAtStart).toBe(true);
      expect(pendingAtStart).toBeUndefined();
      expect(result.success).toBe(false);
      expect(result.error).toContain('launch aborted');
    });

    it('records log read failure when tail cannot be captured', async () => {
      mockSession.logDir = '/tmp/session-logs';
      vi.mocked(mockDependencies.fileSystem.pathExists).mockResolvedValueOnce(true);
      vi.mocked(mockDependencies.fileSystem.readTail).mockRejectedValueOnce(new Error('permission denied'));

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockRejectedValue(new Error('Proxy start error'));

      const result = await operations.startDebugging('test-session', 'test.py');

      expect(result.success).toBe(false);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Detailed error in startDebugging'),
        expect.objectContaining({
          proxyLogTail: expect.stringContaining('Failed to read proxy log')
        })
      );
    });

    it('should handle startDebugging when already debugging', async () => {
      // Session already has proxy manager
      mockSession.proxyManager = mockProxyManager;

      // The old proxy is torn down with the SESSION-PRESERVING helper —
      // closeSession here used to remove the session from the store and
      // destroy it mid-relaunch (issue #238)
      const stopSpy = vi.spyOn(internals(operations), 'stopProxyPreservingSession');
      const closeSpy = vi.spyOn(operations as any, 'closeSession');

      // The relaunched program ends at once, so the launch has its answer
      // without sitting out a wait.
      mockProxyManager.start.mockImplementation(async () => {
        moveSessionTo(SessionState.STOPPED);
      });

      await operations.startDebugging('test-session', 'test.py');

      expect(stopSpy).toHaveBeenCalledWith(mockSession);
      expect(closeSpy).not.toHaveBeenCalled();
    });
  });

  describe('Start Debugging Success Scenarios', () => {
    it('returns failure with diagnostics when the proxy exits non-zero during readiness', async () => {
      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      mockSession.logDir = '/tmp/session-logs';
      vi.mocked(mockDependencies.fileSystem.readTail).mockResolvedValue('adapter crash details');

      const proxyStub: any = {
        ...mockProxyManager,
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        isRunning: vi.fn().mockReturnValue(true),
        stop: vi.fn().mockResolvedValue(undefined)
      };
      proxyStub.on.mockReturnValue(proxyStub);
      proxyStub.off.mockReturnValue(proxyStub);

      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        // The proxy died: the core's exit handler records how and moves the
        // session to ERROR.
        mockSession.lastProxyExit = { code: 134, signal: 'SIGABRT', expected: false };
        moveSessionTo(SessionState.ERROR);
        return {};
      });
      try {
        const result = await operations.startDebugging('test-session', 'main.py');

        expect(result).toEqual(expect.objectContaining({
          success: false,
          state: SessionState.ERROR,
          error: expect.stringContaining('code=134')
        }));
        expect(result.data).toEqual({
          proxyLogPath: path.join('/tmp/session-logs', 'proxy-test-session.log'),
          proxyLogResource: 'debug://sessions/test-session/proxy-log'
        });
      } finally {
        startProxySpy.mockRestore();
      }
    });

    it('quotes the adapter last stderr line when the proxy exits during readiness (issue #897)', async () => {
      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      mockSession.logDir = '/tmp/session-logs';

      const proxyStub: any = {
        ...mockProxyManager,
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        isRunning: vi.fn().mockReturnValue(true),
        stop: vi.fn().mockResolvedValue(undefined)
      };
      proxyStub.on.mockReturnValue(proxyStub);
      proxyStub.off.mockReturnValue(proxyStub);

      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        // The core's exit handler records the line the worker sent with the
        // exit; the manager itself is gone from the session by the time the
        // launch reads it.
        mockSession.lastProxyExit = { code: 1, signal: undefined, expected: false, stderrLine: 'Error: Cannot find module debugpy' };
        moveSessionTo(SessionState.ERROR);
        return {};
      });
      try {
        const result = await operations.startDebugging('test-session', 'main.py');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Debug proxy exited unexpectedly during launch (code=1); adapter stderr: "Error: Cannot find module debugpy"');
      } finally {
        startProxySpy.mockRestore();
      }
    });

    it('keeps a clean code-0 program completion as a successful stopped launch', async () => {
      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const proxyStub: any = {
        ...mockProxyManager,
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        isRunning: vi.fn().mockReturnValue(true)
      };
      proxyStub.on.mockReturnValue(proxyStub);
      proxyStub.off.mockReturnValue(proxyStub);

      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        // The program ran to completion before the launch could see it run.
        mockSession.exitCode = 0;
        moveSessionTo(SessionState.STOPPED);
        return {};
      });
      try {
        const result = await operations.startDebugging('test-session', 'main.py');
        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.STOPPED);
      } finally {
        startProxySpy.mockRestore();
      }
    });

    it('completes the handshake and answers with the entry stop a stopOnEntry launch asked for', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);

      const proxyStub: any = {
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        sendDapRequest: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn().mockReturnValue(true)
      };
      proxyStub.on.mockReturnValue(proxyStub);
      proxyStub.off.mockReturnValue(proxyStub);
      proxyStub.removeListener.mockReturnValue(proxyStub);

      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        return {};
      });

      // The entry stop arrives after the handshake: the session stays
      // INITIALIZING until then, and the launch waits for it.
      const policy = {
        performHandshake: vi.fn().mockImplementation(async () => {
          setTimeout(() => moveSessionTo(SessionState.PAUSED, { reason: 'entry', threadId: 1, timestamp: Date.now() }), 5);
        })
      };
      const selectPolicySpy = vi.spyOn(operations as any, 'selectPolicy').mockReturnValue(policy as any);

      let result: any;
      try {
        result = await operations.startDebugging('test-session', 'main.py', undefined, { stopOnEntry: true });
      } finally {
        startProxySpy.mockRestore();
        selectPolicySpy.mockRestore();
      }

      expect(policy.performHandshake).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'test-session' })
      );
      expect(result?.success).toBe(true);
      expect(result?.state).toBe(SessionState.PAUSED);
      expect(result?.data?.reason).toBe('entry');
      expect(result?.data?.stopOnEntrySuccessful).toBe(true);
    });

    it('records the transient entry stop before exposing PAUSED during auto-continue (#598)', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);

      const proxyStub: any = {
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        sendDapRequest: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn().mockReturnValue(true)
      };
      proxyStub.on.mockReturnValue(proxyStub);
      proxyStub.off.mockReturnValue(proxyStub);
      proxyStub.removeListener.mockReturnValue(proxyStub);

      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        // Mirror core ordering: lastStop is recorded before PAUSED. (This
        // suite's auto-continue is a no-op, so the session stays there.)
        scriptedStops(mockSession);
        moveSessionTo(SessionState.PAUSED, { reason: 'entry', threadId: 1, timestamp: Date.now() });
        return {};
      });

      let result: any;
      try {
        result = await operations.startDebugging('test-session', 'main.py', undefined, { stopOnEntry: false });
      } finally {
        startProxySpy.mockRestore();
      }

      expect(result?.success).toBe(true);
      expect(result?.state).toBe(SessionState.PAUSED);
      expect(result?.data?.reason).toBe('entry');
    });

    it('reports the recorded lastStop reason when paused at a real breakpoint', async () => {
      vi.stubEnv('CI', 'true');
      vi.stubEnv('GITHUB_ACTIONS', undefined);

      const proxyStub: any = {
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        sendDapRequest: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn().mockReturnValue(true)
      };
      proxyStub.on.mockReturnValue(proxyStub);
      proxyStub.off.mockReturnValue(proxyStub);
      proxyStub.removeListener.mockReturnValue(proxyStub);

      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        scriptedStops(mockSession);
        moveSessionTo(SessionState.PAUSED, { reason: 'breakpoint', threadId: 1, timestamp: Date.now() });
        return {};
      });

      let result: any;
      try {
        result = await operations.startDebugging('test-session', 'main.py', undefined, { stopOnEntry: false });
      } finally {
        startProxySpy.mockRestore();
      }

      expect(result?.success).toBe(true);
      expect(result?.data?.reason).toBe('breakpoint');
    });

    it('answers at once when the handshake left the session paused: there is nothing to hold for', async () => {
      const proxyStub: any = {
        once: vi.fn(),
        removeListener: vi.fn(),
        sendDapRequest: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn().mockReturnValue(true)
      };
      proxyStub.once.mockReturnValue(proxyStub);
      proxyStub.removeListener.mockReturnValue(proxyStub);

      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.INITIALIZING);

      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        moveSessionTo(SessionState.PAUSED, { reason: 'breakpoint', threadId: 1, timestamp: Date.now() });
        return {};
      });

      const policy = { performHandshake: vi.fn().mockResolvedValue(undefined) };
      const selectPolicySpy = vi.spyOn(operations as any, 'selectPolicy').mockReturnValue(policy as any);

      // Real timers: a launch that held for anything would not answer inside
      // this test's own budget, let alone inside the 100 ms asserted here.
      const startedAt = Date.now();
      let result: any;
      try {
        result = await operations.startDebugging('test-session', 'main.py');
      } finally {
        startProxySpy.mockRestore();
        selectPolicySpy.mockRestore();
      }

      expect(policy.performHandshake).toHaveBeenCalled();
      // The waits are on the session's state: no proxy listener is involved.
      expect(proxyStub.once).not.toHaveBeenCalled();
      expect(proxyStub.removeListener).not.toHaveBeenCalled();
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('stopped by the time the launch completed')
      );
      expect(result?.success).toBe(true);
      expect(result?.state).toBe(SessionState.PAUSED);
      expect(Date.now() - startedAt).toBeLessThan(900);
    });

    it('logs warning when handshake throws but continues', async () => {
      const proxyStub: any = {
        once: vi.fn(),
        removeListener: vi.fn(),
        sendDapRequest: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn().mockReturnValue(true)
      };
      proxyStub.once.mockReturnValue(proxyStub);
      proxyStub.removeListener.mockReturnValue(proxyStub);

      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.INITIALIZING);

      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        return {};
      });

      const policy = {
        performHandshake: vi.fn().mockRejectedValue(new Error('handshake failed'))
      };
      const selectPolicySpy = vi.spyOn(operations as any, 'selectPolicy').mockReturnValue(policy as any);

      try {
        const result = await operations.startDebugging('test-session', 'handshake.py');
        expect(result.success).toBe(true);
      } finally {
        startProxySpy.mockRestore();
        selectPolicySpy.mockRestore();
      }

      expect(policy.performHandshake).toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Language handshake returned with warning/error')
      );
    });

    it('warns when adapter readiness wait times out', async () => {
      vi.useFakeTimers();
      const proxyStub: any = {
        once: vi.fn(),
        removeListener: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        sendDapRequest: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn().mockReturnValue(true)
      };
      proxyStub.once.mockReturnValue(proxyStub);
      proxyStub.removeListener.mockReturnValue(proxyStub);
      proxyStub.on.mockReturnValue(proxyStub);
      proxyStub.off.mockReturnValue(proxyStub);

      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.INITIALIZING);

      const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = proxyStub;
        return {};
      });

      const policy = {
        performHandshake: vi.fn().mockResolvedValue(undefined)
      };
      const selectPolicySpy = vi.spyOn(operations as any, 'selectPolicy').mockReturnValue(policy as any);

      // The session never left INITIALIZING: the adapter, not the program, is
      // what did not answer. That is not the short hold for a first stop — it
      // gets the full ceiling, and no `pending`, because nothing is running.
      const startPromise = operations.startDebugging('test-session', 'timeout.py');
      let settled = false;
      void startPromise.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await startPromise;

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Timed out waiting for debug adapter to be ready')
      );
      expect(result.success).toBe(true);
      expect(result.data?.pending).toBeUndefined();

      startProxySpy.mockRestore();
      selectPolicySpy.mockRestore();
      vi.useRealTimers();
    });

    // A launch that does not stop (issues #815, #823, #826): the real proxy
    // reports adapter-configured before the launch's wait begins, so the
    // program is already running and the wait settles only on a stop, an
    // exit, or the hold elapsing. The hold is the same whatever is armed, and
    // the answer says the program is running, with pending: true.
    describe('the hold for a launch that does not stop (issues #815, #823, #826)', () => {
      function proxyThatConfiguresAndRuns(): any {
        const proxyStub: any = {
          once: vi.fn(),
          removeListener: vi.fn(),
          on: vi.fn(),
          off: vi.fn(),
          sendDapRequest: vi.fn().mockResolvedValue(undefined),
          isRunning: vi.fn().mockReturnValue(true)
        };
        proxyStub.once.mockReturnValue(proxyStub);
        proxyStub.removeListener.mockReturnValue(proxyStub);
        proxyStub.on.mockReturnValue(proxyStub);
        proxyStub.off.mockReturnValue(proxyStub);
        return proxyStub;
      }

      function arrangeRunningLaunch() {
        vi.useFakeTimers();
        mockSession.proxyManager = undefined;
        setSessionStateForTest(mockSession, SessionState.INITIALIZING);
        const proxyStub = proxyThatConfiguresAndRuns();
        const startProxySpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
          // The core projected RUNNING on adapter-configured before start() resolved.
          mockSession.proxyManager = proxyStub;
          moveSessionTo(SessionState.RUNNING);
          return {};
        });
        return {
          restore: () => { startProxySpy.mockRestore(); vi.useRealTimers(); }
        };
      }

      const holdMs = () => (operations as unknown as { launchHoldMs: number }).launchHoldMs;

      it('answers a launch with nothing armed when the hold elapses, pending and still running', async () => {
        const { restore } = arrangeRunningLaunch();
        try {
          const startPromise = operations.startDebugging('test-session', 'server.py');
          let settled = false;
          void startPromise.then(() => { settled = true; });
          await vi.advanceTimersByTimeAsync(holdMs() - 1);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          const result = await startPromise;

          expect(result.success).toBe(true);
          expect(result.state).toBe(SessionState.RUNNING);
          expect(result.data?.pending).toBe(true);
          expect(result.data?.message).toMatch(/Current state: running/);
          expect(result.data?.message).toMatch(/nothing is armed to stop it/);
          expect(result.data?.message).toContain('wait_for_stop');
          expect(mockLogger.warn).not.toHaveBeenCalledWith(
            expect.stringContaining('Timed out waiting for debug adapter to be ready')
          );
        } finally {
          restore();
        }
      });

      it('holds no longer when a breakpoint is armed, and says what has not been reached', async () => {
        const { restore } = arrangeRunningLaunch();
        mockSession.breakpoints.set('bp1', { id: 'bp1', file: '/work/server.py', line: 12, verified: false });
        try {
          const startPromise = operations.startDebugging('test-session', 'server.py');
          await vi.advanceTimersByTimeAsync(holdMs());
          const result = await startPromise;

          expect(result.state).toBe(SessionState.RUNNING);
          expect(result.data?.pending).toBe(true);
          expect(result.data?.message).toMatch(/has not reached 1 breakpoint\(s\) yet/);
          expect(result.data?.message).toMatch(/stays armed/);
          expect(result.data?.message).toContain('wait_for_stop');
        } finally {
          mockSession.breakpoints.clear();
          restore();
        }
      });

      it('answers with the stop when it lands inside the hold', async () => {
        const { restore } = arrangeRunningLaunch();
        mockSession.breakpoints.set('bp1', { id: 'bp1', file: '/work/server.py', line: 12, verified: false });
        try {
          const startPromise = operations.startDebugging('test-session', 'server.py');
          await vi.advanceTimersByTimeAsync(Math.floor(holdMs() / 2));
          scriptedStops(mockSession);
          moveSessionTo(SessionState.PAUSED, { reason: 'breakpoint', threadId: 1, timestamp: Date.now() });
          // A launch that stopped reads where (issue #951): the landing read's
          // short settle has to elapse before the answer is built.
          await vi.advanceTimersByTimeAsync(50);
          const result = await startPromise;

          expect(result.state).toBe(SessionState.PAUSED);
          expect(result.data?.reason).toBe('breakpoint');
          expect(result.data?.pending).toBeUndefined();
        } finally {
          mockSession.breakpoints.clear();
          restore();
        }
      });

      it('follows the launchHoldMs tunable', async () => {
        const { restore } = arrangeRunningLaunch();
        const original = holdMs();
        (operations as unknown as { launchHoldMs: number }).launchHoldMs = 250;
        try {
          const startPromise = operations.startDebugging('test-session', 'server.py');
          let settled = false;
          void startPromise.then(() => { settled = true; });
          await vi.advanceTimersByTimeAsync(249);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          const result = await startPromise;
          expect(result.data?.pending).toBe(true);
        } finally {
          (operations as unknown as { launchHoldMs: number }).launchHoldMs = original;
          restore();
        }
      });
    });
  });

  describe('executeStep behaviour', () => {
    it('returns failure when proxy manager unavailable', async () => {
      const session = { ...mockSession, proxyManager: undefined, state: SessionState.PAUSED } as any;

      const result = await internals(operations).execution.executeStep(session, session.id, {
        command: 'next',
        threadId: 1,
        logTag: 'stepOver',
        successMessage: 'Step completed.',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Proxy manager unavailable');
    });

    function deliverStepStop(session: ManagedSession, handlers: Record<string, Function>) {
      mockSessionStore.getOrThrow.mockReturnValue(session);
      scriptedStops(session);
      session.lastStop = { reason: 'step', threadId: 1, timestamp: Date.now() };
      vi.mocked(session.proxyManager!.sendDapRequest).mockResolvedValueOnce({ body: { stackFrames: [] } } as never);
      handlers['stopped']?.();
    }

    it('resolves success when stopped event fires', async () => {
      const handlers: Record<string, Function> = {};
      const proxyStub: any = {
        on: vi.fn((event: string, handler: Function) => {
          handlers[event] = handler;
          return proxyStub;
        }),
        off: vi.fn(() => proxyStub),
        sendDapRequest: vi.fn().mockResolvedValue(undefined),
      };
      const session = { ...mockSession, proxyManager: proxyStub, state: SessionState.PAUSED } as any;

      const promise = internals(operations).execution.executeStep(session, session.id, {
        command: 'next',
        threadId: 1,
        logTag: 'stepOver',
        successMessage: 'Step completed.',
      });

      expect(proxyStub.on).toHaveBeenCalledWith('stopped', expect.any(Function));
      vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, []) as never);
      deliverStepStop(session, handlers);

      const result = await promise;

      expect(result.success).toBe(true);
      expect(result.data?.message).toBe('Step completed.');
      expect(proxyStub.off).toHaveBeenCalledWith('stopped', expect.any(Function));
      expect(proxyStub.sendDapRequest).toHaveBeenCalledWith('next', { threadId: 1 }, { stepOwner: undefined });
      expect(mockSessionStore.updateState).toHaveBeenCalledWith(session.id, SessionState.RUNNING);
    });

    it('reports a step whose session ended during the stack read as ended (issue #574)', async () => {
      // The ending did not reach these listeners — the core tore them down,
      // or mapped an unexpected exit straight to ERROR. Ended-at-settle still
      // has to notice, or the caller is told 'Step completed.' about a
      // session that is over, with a location read from nothing.
      vi.useFakeTimers();
      try {
        const handlers: Record<string, Function> = {};
        const proxyStub: any = {
          on: vi.fn((event: string, handler: Function) => {
            handlers[event] = handler;
            return proxyStub;
          }),
          off: vi.fn(() => proxyStub),
          sendDapRequest: vi.fn().mockResolvedValue(undefined),
        };
        const session = { ...mockSession, proxyManager: proxyStub, state: SessionState.PAUSED } as any;

        let releaseStack: (frames: unknown[]) => void = () => {};
        const stackRead = new Promise<unknown[]>(resolve => { releaseStack = resolve; });
        vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, stackRead) as never);

        const promise = internals(operations).execution.executeStep(session, session.id, {
          command: 'next',
          threadId: 1,
          logTag: 'stepOver',
          successMessage: 'Step completed.',
        });

        deliverStepStop(session, handlers);
        await vi.advanceTimersByTimeAsync(10);  // into the held stack read
        setSessionStateForTest(session, SessionState.STOPPED);   // the core, with no event left to deliver
        releaseStack([{ file: '/app/main.py', line: 42, column: 5 }]);

        const result = await promise;

        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.STOPPED);
        expect(result.data?.message)
          .toBe('Step completed; the session ended before the stack could be read');
        expect(result.data?.location).toBeUndefined();
        expect(result.data?.pending).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not fail a step whose request dies with the proxy after the stop (issue #574)', async () => {
      // The step landed; the proxy died before answering the request. Failing
      // the call would deny a step that demonstrably happened.
      vi.useFakeTimers();
      try {
        const handlers: Record<string, Function> = {};
        let rejectStep: (error: Error) => void = () => {};
        const proxyStub: any = {
          on: vi.fn((event: string, handler: Function) => {
            handlers[event] = handler;
            return proxyStub;
          }),
          off: vi.fn(() => proxyStub),
          sendDapRequest: vi.fn(() => new Promise((_resolve, reject) => { rejectStep = reject; })),
        };
        const session = { ...mockSession, proxyManager: proxyStub, state: SessionState.PAUSED } as any;

        let releaseStack: (frames: unknown[]) => void = () => {};
        const stackRead = new Promise<unknown[]>(resolve => { releaseStack = resolve; });
        vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, stackRead) as never);

        const promise = internals(operations).execution.executeStep(session, session.id, {
          command: 'next',
          threadId: 1,
          logTag: 'stepOver',
          successMessage: 'Step completed.',
        });

        deliverStepStop(session, handlers);
        await vi.advanceTimersByTimeAsync(10);
        rejectStep(new Error('Proxy exited'));
        await vi.advanceTimersByTimeAsync(0);
        releaseStack([{ file: '/app/main.py', line: 42, column: 5 }]);

        const result = await promise;

        expect(result.success).toBe(true);
        expect(result.data?.message).toBe('Step completed.');
        expect(result.data?.location).toEqual({ file: '/app/main.py', line: 42, column: 5 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not report a pending step when the stop arrived and the stack read is still in flight (issue #574)', async () => {
      // The stop landed inside the grace window, but the stackTrace round
      // trip that says WHERE is still in flight when the 5s timer fires.
      // Without the stopSeen guard the timer won the race: the caller got
      // "still executing" and no location while onStopped was microtasks from
      // settling with both.
      vi.useFakeTimers();
      try {
        const handlers: Record<string, Function> = {};
        const proxyStub: any = {
          on: vi.fn((event: string, handler: Function) => {
            handlers[event] = handler;
            return proxyStub;
          }),
          off: vi.fn(() => proxyStub),
          sendDapRequest: vi.fn().mockResolvedValue(undefined),
        };
        const session = { ...mockSession, proxyManager: proxyStub, state: SessionState.PAUSED } as any;

        let releaseStack: (frames: unknown[]) => void = () => {};
        const stackRead = new Promise<unknown[]>(resolve => { releaseStack = resolve; });
        vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, stackRead) as never);

        const promise = internals(operations).execution.executeStep(session, session.id, {
          command: 'next',
          threadId: 1,
          logTag: 'stepOver',
          successMessage: 'Step completed.',
        });

        deliverStepStop(session, handlers);
        await vi.advanceTimersByTimeAsync(10);   // the post-stop settle delay
        await vi.advanceTimersByTimeAsync(5000); // the grace window elapses
        releaseStack([{ file: '/app/main.py', line: 42, column: 5 }]);

        const result = await promise;

        expect(result.success).toBe(true);
        expect(result.data?.pending).toBeUndefined();
        expect(result.data?.message).toBe('Step completed.');
        expect(result.data?.location).toEqual({ file: '/app/main.py', line: 42, column: 5 });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Operation Success Scenarios', () => {
    it('sets RUNNING state before sending DAP continue request', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.isRunning.mockReturnValue(true);
      mockProxyManager.getCurrentThreadId.mockReturnValue(7);
      mockProxyManager.sendDapRequest.mockResolvedValue(undefined);

      const result = await operations.continue('test-session');

      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('continue', { threadId: 7 });
      expect(result.success).toBe(true);
      expect(mockSessionStore.updateState).toHaveBeenCalledWith('test-session', SessionState.RUNNING);
    });
  });

  describe('Session Not Found Scenarios', () => {
    it('should handle operations on non-existent session', async () => {
      mockSessionStore.getOrThrow.mockImplementation(() => {
        throw new SessionNotFoundError('non-existent');
      });

      await expect(() => operations.continue('non-existent'))
        .rejects.toThrow(SessionNotFoundError);

      await expect(() => operations.stepOver('non-existent'))
        .rejects.toThrow(SessionNotFoundError);

      await expect(operations.getVariables('non-existent', 1))
        .rejects.toThrow(SessionNotFoundError);

      await expect(operations.getStackTrace('non-existent', 1))
        .rejects.toThrow(SessionNotFoundError);
    });
  });

  describe('Terminated Session Scenarios', () => {
    it('rejects execution on a terminated session but stores a breakpoint for the next launch (issues #793/#806)', async () => {
      // The dry-run exit window: STOPPED (lifecycle TERMINATED) while the
      // proxy double still reports running — the live sync must skip on state.
      mockSession.sessionLifecycle = SessionLifecycleState.TERMINATED;
      setSessionStateForTest(mockSession, SessionState.STOPPED);

      await expect(() => operations.continue('test-session'))
        .rejects.toThrow(SessionTerminatedError);

      // Between launches the breakpoint is queued, not sent: the session is
      // not RUNNING/PAUSED, so the live sync is skipped and no DAP request goes out.
      const { breakpoint, warning } = await operations.setBreakpoint('test-session', { file: 'test.py', line: 10 });
      expect(breakpoint).toMatchObject({ file: 'test.py', line: 10, verified: false });
      expect(warning).toBeUndefined();
      expect(mockSession.breakpoints.get(breakpoint.id)).toBe(breakpoint);
      expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalledWith('setBreakpoints', expect.anything());
    });
  });

  describe('Edge Cases', () => {
    it('should handle proxy manager that returns undefined thread ID', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.getCurrentThreadId.mockReturnValue(undefined);

      const result = await operations.continue('test-session');
      
      expect(result.success).toBe(false);
      expect(result.error).toContain('No current thread ID');
    });

    it('should handle concurrent step operations gracefully', async () => {
      vi.useFakeTimers();
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      
      // Simulate slow response and stopped events
      mockProxyManager.sendDapRequest.mockImplementation(() => 
        new Promise(resolve => setTimeout(() => resolve({ success: true }), 50))
      );
      const eventHandler = (event: string, callback: Function) => {
        if (event === 'stopped' || event === 'terminated' || event === 'exited' || event === 'exit') {
          setTimeout(() => callback(), 10);
        }
        return mockProxyManager;
      };
      mockProxyManager.once.mockImplementation(eventHandler);
      mockProxyManager.on.mockImplementation(eventHandler);
      mockProxyManager.off.mockImplementation(() => mockProxyManager);

      // Start multiple operations concurrently
      const promises = [
        operations.stepOver('test-session'),
        operations.stepInto('test-session'),
        operations.stepOut('test-session')
      ];
      await vi.advanceTimersByTimeAsync(100);
      const results = await Promise.allSettled(promises);

      // All should complete (some may fail due to state changes)
      expect(results).toHaveLength(3);
      vi.useRealTimers();
    });
  });

  describe('attachToProcess thread discovery', () => {
    let mockAdapter: any;

    beforeEach(() => {
      mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVA,
        buildAdapterCommand: () => ({ command: 'java', args: ['-jar', 'debug.jar'] }),
        resolveExecutablePath: async () => 'java'
      }).withAttachSupport({
        transform: () => ({ type: 'java', request: 'attach', host: 'localhost', port: 5005 })
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.JAVA;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      mockProxyManager.setCurrentThreadId = vi.fn();
      // Shrink the attach verification window so failure-path tests stay fast.
      (operations as unknown as { attachVerifyTimeoutMs: number }).attachVerifyTimeoutMs = 200;
      (operations as unknown as { attachVerifyIntervalMs: number }).attachVerifyIntervalMs = 10;
      (operations as unknown as { attachPauseStopTimeoutMs: number }).attachPauseStopTimeoutMs = 50;
    });

    it('reports {success:false} instead of rejecting when the session is closed while a failed attach is torn down', async () => {
      mockSession.proxyManager = undefined;
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        throw new Error('Timeout waiting for proxy initialization');
      });
      vi.spyOn(internals(operations), 'stopProxyPreservingSession')
        .mockImplementation(async (session: ManagedSession): Promise<number> => {
          session.proxyManager = undefined;
          mockSessionStore.getOrThrow.mockImplementation((sessionId: string) => {
            throw new SessionNotFoundError(sessionId);
          });
          return 0;
        });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost'
      });

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          state: SessionState.STOPPED,
          error: 'Failed to attach: Timeout waiting for proxy initialization'
        })
      );
      expect(mockSessionStore.updateState.mock.calls.at(-1)?.[1]).toBe(SessionState.INITIALIZING);
    });

    it('awaits a teardown still in flight from a terminal event before attaching (issue #502)', async () => {
      mockSession.proxyManager = undefined;
      let stopSettled = false;
      mockSession.pendingProxyStop = new Promise<void>((resolve) => {
        setImmediate(() => {
          stopSettled = true;
          resolve();
        });
      });
      let stopSettledAtStart: boolean | undefined;
      let pendingAtStart: unknown = 'unset';
      const startSpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        stopSettledAtStart = stopSettled;
        pendingAtStart = mockSession.pendingProxyStop;
        throw new Error('attach aborted');
      });

      const result = await operations.attachToProcess('test-session', { port: 5005, host: 'localhost' });

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(stopSettledAtStart).toBe(true);
      expect(pendingAtStart).toBeUndefined();
      expect(result.success).toBe(false);
      expect(result.error).toContain('attach aborted');
    });

    it('returns init progress and proxy log path when proxy initialization fails (issue #551)', async () => {
      const initProgress = {
        transportConnected: true,
        pendingCommand: 'initialize'
      };
      const initError = Object.assign(
        new Error('Debug proxy initialization did not complete within 30s'),
        { initProgress }
      );
      mockSession.proxyManager = undefined;
      mockSession.logDir = path.join('/tmp', 'logs', 'test-session', 'run-123');
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockRejectedValue(initError);
      // Teardown (which only clears the proxy handle) must still run on the
      // failure path; the diagnostics come from the error and logDir.
      const stopSpy = vi.spyOn(internals(operations), 'stopProxyPreservingSession')
        .mockImplementation(async (session: ManagedSession): Promise<number> => {
          session.proxyManager = undefined;
          return 0;
        });

      const result = await operations.attachToProcess('test-session', {
        port: 45999,
        host: '127.0.0.1'
      });

      expect(result.success).toBe(false);
      expect(result.data).toEqual({
        initProgress,
        proxyLogPath: path.join('/tmp', 'logs', 'test-session', 'run-123', 'proxy-test-session.log'),
        proxyLogResource: 'debug://sessions/test-session/proxy-log'
      });
      expect(stopSpy).toHaveBeenCalled();
    });

    it('returns an available proxy log path even when init progress is absent', async () => {
      mockSession.proxyManager = undefined;
      mockSession.logDir = path.join('/tmp', 'logs', 'test-session', 'run-456');
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockRejectedValue(new Error('adapter exited'));

      const result = await operations.attachToProcess('test-session', {
        port: 45999,
        host: '127.0.0.1'
      });

      expect(result.data).toEqual({
        proxyLogPath: path.join('/tmp', 'logs', 'test-session', 'run-456', 'proxy-test-session.log'),
        proxyLogResource: 'debug://sessions/test-session/proxy-log'
      });
    });

    it('does not invent structured diagnostics for an ordinary pre-log failure', async () => {
      mockSession.proxyManager = undefined;
      mockSession.logDir = undefined;
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockRejectedValue(new Error('bad attach config'));

      const result = await operations.attachToProcess('test-session', {
        port: 45999,
        host: '127.0.0.1'
      });

      expect(result.success).toBe(false);
      expect(result.data).toBeUndefined();
    });

    it('warns and proceeds when the registry lacks getFactoryMetadata (attach gate self-disabled)', async () => {
      Reflect.deleteProperty(mockDependencies.adapterRegistry, 'getFactoryMetadata');
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) =>
        command === 'threads' ? { body: { threads: [{ id: 1, name: 'main' }] } } : {}
      );
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost'
      });

      expect(result.success).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('getFactoryMetadata')
      );
    });

    it('should discover main thread when available', async () => {
      // Setup: threads request returns threads including "main"
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return {
            body: {
              threads: [
                { id: 1, name: 'Reference Handler' },
                { id: 2, name: 'main' },
                { id: 3, name: 'Finalizer' }
              ]
            }
          };
        }
        return {};
      });

      // Mock the proxy launch to succeed and set up the proxy
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      // The remaining verification window rides on the request itself, so an
      // abandoned poll is cancelled end-to-end rather than drained at stop().
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'threads',
        {},
        expect.objectContaining({ timeoutMs: expect.any(Number) })
      );
      expect(mockProxyManager.setCurrentThreadId).toHaveBeenCalledWith(2); // main thread id
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Discovered 3 threads')
      );
    });

    it('should use first thread when main is not available', async () => {
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return {
            body: {
              threads: [
                { id: 5, name: 'Worker-1' },
                { id: 6, name: 'Worker-2' }
              ]
            }
          };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(mockProxyManager.setCurrentThreadId).toHaveBeenCalledWith(5); // first thread
    });

    it('should fail the attach when the debugger reports zero threads for the whole verification window', async () => {
      // Previously this scenario silently fell back to threadId=1 and
      // reported success + PAUSED — the exact lie described in issue #124.
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(false);
      expect(result.state).toBe(SessionState.ERROR);
      expect(result.error).toContain('no threads reported');
      expect(result.error).toContain('zero threads');
      // The failure must tell the caller which knob raises the window (#143).
      expect(result.error).toContain('verifyTimeout');
      expect(mockProxyManager.setCurrentThreadId).not.toHaveBeenCalled();
      // The proxy must be torn down so the session is not left half-attached.
      expect(mockProxyManager.stop).toHaveBeenCalled();
      expect(mockSession.proxyManager).toBeUndefined();
    });

    it('tears down the proxy when attach fails after the proxy was spawned (issue #337)', async () => {
      // ProxyManager.start()'s init-timeout reject (and any other throw out of
      // ProxyLauncher.start after the proxy process exists) used to land in a
      // catch that only marked the session ERROR — leaving a live proxy chain
      // ptrace-attached to the target with no tool able to reach it.
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        throw new Error('Timeout waiting for proxy initialization');
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(false);
      expect(result.state).toBe(SessionState.ERROR);
      expect(result.error).toContain('Timeout waiting for proxy initialization');
      expect(mockProxyManager.stop).toHaveBeenCalled();
      expect(mockSession.proxyManager).toBeUndefined();
    });

    it('should fail the attach when the threads request keeps failing for the whole verification window', async () => {
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          throw new Error('Connection refused');
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(false);
      expect(result.state).toBe(SessionState.ERROR);
      expect(result.error).toContain('no threads reported');
      expect(result.error).toContain('Connection refused');
      expect(mockProxyManager.setCurrentThreadId).not.toHaveBeenCalled();
      expect(mockProxyManager.stop).toHaveBeenCalled();
    });

    it('should fail the attach when the adapter answers threads with a DAP failure response', async () => {
      // Shape produced by the js-debug proxy when the child session never
      // materializes ("Child session not ready for '...' after waiting ...ms").
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { success: false, message: "Child session not ready for 'threads' after waiting 12000ms" };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(false);
      expect(result.state).toBe(SessionState.ERROR);
      expect(result.error).toContain('Child session not ready');
      expect(mockProxyManager.setCurrentThreadId).not.toHaveBeenCalled();
    });

    it('surfaces the adapter error and aborts early when the proxy dies during verification', async () => {
      // CodeLLDB rejects an attach (e.g. ptrace EPERM) only after the worker
      // has reported adapter_configured_and_launched; the proxy then exits and
      // every further 'threads' poll throws "Proxy not initialized". The
      // verify loop must report the adapter's error, not the generic poll
      // failure, and must stop polling instead of running out the window.
      (operations as unknown as { attachVerifyTimeoutMs: number }).attachVerifyTimeoutMs = 5000;

      let errorHandler: ((err: Error) => void) | undefined;
      mockProxyManager.on.mockImplementation((event: string, handler: (err: Error) => void) => {
        if (event === 'error') errorHandler = handler;
        return mockProxyManager;
      });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          // The adapter rejection lands while the first poll is in flight.
          errorHandler?.(new Error('Critical initialization error: attach failed: Operation not permitted'));
          throw new Error('Proxy not initialized');
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const startedAt = Date.now();
      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(false);
      expect(result.state).toBe(SessionState.ERROR);
      expect(result.error).toContain('Operation not permitted');
      expect(result.error).not.toContain('Proxy not initialized');
      expect(result.error).not.toContain('verifyTimeout');
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(mockProxyManager.stop).toHaveBeenCalled();
      expect(mockSession.proxyManager).toBeUndefined();
    });

    describe('how the adapter ended during verification (issue #897)', () => {
      // The proxy exit reaches the verification as (code, signal, expected);
      // the adapter's last stderr line reaches it through the manager, which
      // the session layer has already stopped by the time the result is read.
      const jsDebugTail = [
        'Error: Could not connect to debug target at http://localhost:5678: Could not find any debuggable target',
        '    at async Server.<anonymous> (vsDebugServer.cjs:106:3656)'
      ];

      const attachWithExit = async (
        exitArgs: [number | null, string | undefined, boolean | undefined],
        tail: string[] | undefined
      ) => {
        (operations as unknown as { attachVerifyTimeoutMs: number }).attachVerifyTimeoutMs = 5000;
        let exitHandler: ((code: number | null, signal?: string, expected?: boolean) => void) | undefined;
        mockProxyManager.on.mockImplementation((event: string, handler: (...args: never[]) => void) => {
          if (event === 'exit') exitHandler = handler as typeof exitHandler;
          return mockProxyManager;
        });
        if (tail) {
          (mockProxyManager as unknown as { getAdapterStderrTail: () => string[] }).getAdapterStderrTail =
            vi.fn().mockReturnValue(tail);
        }
        mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
          if (command === 'threads') {
            // The socket drop / exit lands while the first poll is in flight.
            exitHandler?.(...exitArgs);
            throw new Error('Socket not connected or destroyed');
          }
          return {};
        });
        vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
          mockSession.proxyManager = mockProxyManager;
          return {};
        });
        return operations.attachToProcess('test-session', { port: 5678, host: 'localhost', stopOnEntry: true });
      };

      it('says the adapter closed its DAP connection and quotes its last stderr line, not the stack frames', async () => {
        const result = await attachWithExit([null, undefined, false], jsDebugTail);

        expect(result.success).toBe(false);
        expect(result.state).toBe(SessionState.ERROR);
        expect(result.error).toBe(
          'Failed to attach: The debug adapter ended the session during attach verification: it closed its DAP connection; ' +
          'its last stderr line: "Error: Could not connect to debug target at http://localhost:5678: Could not find any debuggable target"'
        );
        expect(mockProxyManager.stop).toHaveBeenCalled();
      });

      it('words a real exit by its code and signal, with no stderr line when the worker sent none', async () => {
        const result = await attachWithExit([null, 'SIGKILL', false], undefined);

        expect(result.error).toBe(
          'Failed to attach: The debug adapter ended the session during attach verification: it exited (code=null, signal=SIGKILL)'
        );
      });

      it('does not repeat a stderr line the adapter error already quotes, log tag aside', async () => {
        // CodeLLDB answers the attach with its own text and logs the same
        // sentence behind a "[ERROR codelldb::debug_session]" tag; the latched
        // error event is the adapter's own word, so nothing is appended.
        (operations as unknown as { attachVerifyTimeoutMs: number }).attachVerifyTimeoutMs = 5000;
        let errorHandler: ((err: Error) => void) | undefined;
        mockProxyManager.on.mockImplementation((event: string, handler: (err: Error) => void) => {
          if (event === 'error') errorHandler = handler;
          return mockProxyManager;
        });
        (mockProxyManager as unknown as { getAdapterStderrTail: () => string[] }).getAdapterStderrTail =
          vi.fn().mockReturnValue(['[ERROR codelldb::debug_session] Could not attach: no process found with process ID 4']);
        mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
          if (command === 'threads') {
            errorHandler?.(new Error('Critical initialization error: Could not attach: no process found with process ID 4'));
            throw new Error('Proxy not initialized');
          }
          return {};
        });
        vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
          mockSession.proxyManager = mockProxyManager;
          return {};
        });

        const result = await operations.attachToProcess('test-session', { processId: 4, stopOnEntry: true });

        expect(result.error).toBe(
          'Failed to attach: The debug adapter ended the session during attach verification: ' +
          'Critical initialization error: Could not attach: no process found with process ID 4'
        );
      });

      it('says the session ended when the target itself finished under the debugger', async () => {
        const result = await attachWithExit([0, undefined, true], ['bye']);

        expect(result.error).toBe(
          'Failed to attach: The debug adapter ended the session during attach verification: it reported the session as ended; its last stderr line: "bye"'
        );
      });
    });

    it('should invoke the adapter policy performHandshake for attach when the policy defines it', async () => {
      // js-debug's DAP attach sequence is driven by performHandshake; before
      // issue #124 attachToProcess never called it, so no attach request ever
      // reached the adapter. Policies without performHandshake are no-ops.
      const handshakeSpy = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({
        performHandshake: handshakeSpy,
        getAttachBehavior: () => undefined
      });

      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return { request: 'attach', port: 5005 };
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(handshakeSpy).toHaveBeenCalledTimes(1);
      expect(handshakeSpy.mock.calls[0][0]).toMatchObject({
        sessionId: 'test-session',
        scriptPath: 'attach://remote',
        dapLaunchArgs: expect.objectContaining({
          request: 'attach',
          __attachMode: true,
          port: 5005
        }),
        launchConfig: { request: 'attach', port: 5005 }
      });
    });

    it('fails the attach at once, in the adapter words, when the adapter itself rejects the attach request (issue #896)', async () => {
      // js-debug answers the DAP 'attach' with an error response naming the
      // inspector it could not reach; nothing will ever report a thread.
      const rejection = new DapResponseError({
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'attach',
        success: false,
        message: 'Could not connect to debug target at http://localhost:5678: Could not find any debuggable target'
      });
      vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({
        performHandshake: vi.fn().mockRejectedValue(rejection),
        getAttachBehavior: () => undefined
      });
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return { request: 'attach', port: 5678 };
      });

      const result = await operations.attachToProcess('test-session', { port: 5678, host: 'localhost', stopOnEntry: true });

      expect(result.success).toBe(false);
      expect(result.state).toBe(SessionState.ERROR);
      expect(result.error).toBe(
        'Failed to attach: The java debug adapter rejected the attach request: ' +
        'Could not connect to debug target at http://localhost:5678: Could not find any debuggable target'
      );
      expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalledWith('threads', expect.anything(), expect.anything());
      expect(mockProxyManager.sendDapRequest.mock.calls.some(([command]) => command === 'threads')).toBe(false);
      expect(mockProxyManager.stop).toHaveBeenCalled();
      expect(mockSession.proxyManager).toBeUndefined();
      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Language handshake for attach'));
    });

    it('keeps the tolerant path for an adapter error response to another request (issue #896)', async () => {
      const rejection = new DapResponseError({
        seq: 1, type: 'response', request_seq: 1, command: 'setBreakpoints', success: false, message: 'bad breakpoint'
      });
      vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({
        performHandshake: vi.fn().mockRejectedValue(rejection),
        getAttachBehavior: () => undefined
      });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return { request: 'attach', port: 5005 };
      });

      const result = await operations.attachToProcess('test-session', { port: 5005, host: 'localhost', stopOnEntry: true });

      expect(result.success).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Language handshake for attach returned with warning/error: bad breakpoint'));
    });

    it('clears a stale proxy error and exit before a new attach attempt (issue #896)', async () => {
      mockSession.lastProxyError = 'Debug proxy exited unexpectedly (code=1)';
      mockSession.lastProxyExit = { code: 1, expected: false };
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return { request: 'attach', port: 5005 };
      });

      const result = await operations.attachToProcess('test-session', { port: 5005, host: 'localhost', stopOnEntry: true });

      expect(result.success).toBe(true);
      expect(mockSession.lastProxyError).toBeUndefined();
      expect(mockSession.lastProxyExit).toBeUndefined();
    });

    it('should tolerate a performHandshake failure and still verify the attach', async () => {
      const handshakeSpy = vi.fn().mockRejectedValue(new Error('handshake exploded'));
      vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({
        performHandshake: handshakeSpy,
        getAttachBehavior: () => undefined
      });

      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Language handshake for attach returned with warning/error')
      );
    });

    it('should succeed when threads appear during the verification window', async () => {
      // Emulates child-session adoption finishing after the attach handshake:
      // the first polls see no threads, a later poll reports the real ones.
      let threadCalls = 0;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          threadCalls++;
          if (threadCalls < 3) {
            return { body: { threads: [] } };
          }
          return { body: { threads: [{ id: 7, name: 'main' }] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.RUNNING);
      expect(result.data?.pending).toBe(true);
      // A pending pause is named in the message, not only flagged (issue #654)
      expect(result.data?.message).toMatch(/^Attached to process at localhost:5005; post-attach pause pending/);
      expect(result.data?.message).toMatch(/stopOnEntry: false/);
      expect(threadCalls).toBeGreaterThanOrEqual(3);
      expect(mockProxyManager.setCurrentThreadId).toHaveBeenCalledWith(7);
    });

    it('should honor a caller-provided verifyTimeout over the default window', async () => {
      // Issue #143: the window must be adjustable per call. A shorter
      // override proves the caller's value is the one actually applied —
      // if the default (raised to 5s here) were used instead, the failure
      // message would name 5000ms and the test would take seconds.
      (operations as unknown as { attachVerifyTimeoutMs: number }).attachVerifyTimeoutMs = 5000;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true,
        verifyTimeout: 200
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('200ms');
    });

    it('should succeed when a larger verifyTimeout lets a slow target report threads', async () => {
      // Models the #143 rescue: a target that only becomes debuggable after
      // the default window (200ms via beforeEach) has elapsed succeeds when
      // the caller extends the window.
      (operations as unknown as { attachVerifyIntervalMs: number }).attachVerifyIntervalMs = 25;
      const attachStartedAt = Date.now();
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          if (Date.now() - attachStartedAt < 400) {
            return { body: { threads: [] } };
          }
          return { body: { threads: [{ id: 9, name: 'main' }] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true,
        verifyTimeout: 2000
      });

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.RUNNING);
      expect(result.data?.pending).toBe(true);
      expect(mockProxyManager.setCurrentThreadId).toHaveBeenCalledWith(9);
    });

    it('should reject a non-positive verifyTimeout without starting a proxy', async () => {
      const startSpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });

      for (const bad of [0, -5, Number.NaN]) {
        const result = await operations.attachToProcess('test-session', {
          port: 5005,
          host: 'localhost',
          stopOnEntry: true,
          verifyTimeout: bad
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain('verifyTimeout');
      }
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('should not leak verifyTimeout into the adapter attach arguments', async () => {
      // verifyTimeout is consumed by the session manager's verification loop;
      // it must not ride the config spread into the DAP attach arguments.
      const startSpy = vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true,
        verifyTimeout: 3000
      });

      expect(result.success).toBe(true);
      const attachLaunchArgs = startSpy.mock.calls[0][1].dapLaunchArgs as Record<string, unknown>;
      expect(attachLaunchArgs).not.toHaveProperty('verifyTimeout');
      expect(attachLaunchArgs).toMatchObject({ request: 'attach', __attachMode: true, port: 5005 });
    });

    it('verifies threads without requesting a pause when stopOnEntry is false', async () => {
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      mockProxyManager.sendDapRequest.mockResolvedValue({ body: { threads: [{ id: 0, name: 'main' }] } });
      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: false
      });

      expect(result.success).toBe(true);
      // stopOnEntry only controls the pause; thread readiness is always verified
      const threadsCalls = mockProxyManager.sendDapRequest.mock.calls.filter(
        (call: unknown[]) => call[0] === 'threads'
      );
      expect(threadsCalls).toHaveLength(1);
      expect(mockProxyManager.setCurrentThreadId).toHaveBeenCalledWith(0);
      expect(mockProxyManager.sendDapRequest.mock.calls.some(([command]) => command === 'pause')).toBe(false);
    });

    it('should send a post-attach pause when the policy requests it (ruby)', async () => {
      // Ruby's policy declares pauseAfterAttach: rdbg does not suspend a
      // running target on attach, so the PAUSED state must be made real.
      mockSession.language = DebugLanguage.RUBY;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 12345,
        host: '127.0.0.1',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 1 });
      expect(result.state).toBe(SessionState.RUNNING);
      expect(result.data?.pending).toBe(true);
      expect(result.data?.message).toMatch(/post-attach pause pending/);
      expect(mockSession.lastStop).toBeUndefined();
    });

    // Issue #1146: the breakpoint requests held for an armed pause are sent
    // when it lands, and a resume must not run the program past them.
    describe('a resume waits for held breakpoint requests (issue #1146)', () => {
      const pausedSession = () => {
        mockSession.proxyManager = mockProxyManager;
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockSession.lastStop = { reason: 'pause' } as ManagedSession['lastStop'];
        mockProxyManager.getCurrentThreadId.mockReturnValue(1);
      };

      it.each([
        ['continue', 'continue'],
        ['stepOver', 'next'],
        ['stepInto', 'stepIn'],
        ['stepOut', 'stepOut']
      ] as const)('%s sends nothing until the held requests have been answered', async (method, command) => {
        pausedSession();
        let release: (() => void) | undefined;
        const heldInFlight = vi
          .spyOn(internals(operations).breakpoints, 'heldInFlight')
          .mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));
        mockProxyManager.sendDapRequest.mockResolvedValue({});

        const resumed = operations[method]('test-session');
        await new Promise((resolve) => setImmediate(resolve));
        expect(heldInFlight).toHaveBeenCalledWith('test-session');
        expect(mockProxyManager.sendDapRequest.mock.calls.some(([sent]) => sent === command)).toBe(false);

        release!();
        await vi.waitFor(() =>
          expect(mockProxyManager.sendDapRequest.mock.calls.some(([sent]) => sent === command)).toBe(true)
        );
        // A step waits for its landing; this case is about the order only.
        setSessionStateForTest(mockSession, SessionState.STOPPED);
        void resumed.catch(() => undefined);
      });

      it('continue takes no extra turn of the event loop when nothing is held', async () => {
        // The core's auto-continue resumes inside the stop's own call stack
        // (issue #849): even `await undefined` would let a waiter see the stop.
        pausedSession();
        mockProxyManager.sendDapRequest.mockResolvedValue({});

        void operations.continue('test-session');

        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('continue', { threadId: 1 });
      });
    });

    // Issue #1146: a pause is armed in the target from the moment it is
    // requested, and a breakpoint re-send can make the adapter run its own
    // code there (js-debug evaluates a script per execution context when its
    // breakpoint count rises from zero). So the re-send goes first.
    it('re-sends the breakpoints before it requests the post-attach pause (issue #1146)', async () => {
      mockSession.language = DebugLanguage.RUBY;
      mockSession.breakpoints = new Map([
        ['bp-1', { id: 'bp-1', file: '/app/server.rb', line: 3, verified: false }]
      ]);
      const order: string[] = [];
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        order.push(command);
        if (command === 'threads') return { body: { threads: [{ id: 1, name: 'main' }] } };
        if (command === 'setBreakpoints') return { body: { breakpoints: [{ verified: true, line: 3 }] } };
        return {};
      });
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', { port: 12345, host: '127.0.0.1' });

      expect(result.success).toBe(true);
      expect(order).toContain('setBreakpoints');
      expect(order).toContain('pause');
      expect(order.indexOf('setBreakpoints')).toBeLessThan(order.indexOf('pause'));
      // The re-send did its work: the record carries the adapter's answer.
      expect(mockSession.breakpoints.get('bp-1')?.verified).toBe(true);
    });

    it('requests no pause when the target session did not answer the breakpoint re-send (issue #1146)', async () => {
      // An unanswered re-send means the adapter may still be working in the
      // target; a pause armed now could fire inside that work.
      mockSession.language = DebugLanguage.RUBY;
      mockSession.breakpoints = new Map([
        ['bp-1', { id: 'bp-1', file: '/app/server.rb', line: 3, verified: false }]
      ]);
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') return { body: { threads: [{ id: 1, name: 'main' }] } };
        if (command === 'setBreakpoints') {
          const response = { body: { breakpoints: [{ verified: false }] } };
          markChildMirrorUnanswered(response);
          return response;
        }
        return {};
      });
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', { port: 12345, host: '127.0.0.1' });

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.RUNNING);
      expect(mockProxyManager.sendDapRequest.mock.calls.some(([command]) => command === 'pause')).toBe(false);
      expect(result.data?.pending).toBeUndefined();
      expect(result.data?.message).toBe('Attached to process at 127.0.0.1:12345');
      expect(result.data?.warning).toContain('server.rb');
      expect(result.data?.warning).toMatch(/did not answer/);
      expect(result.data?.warning).toMatch(/The post-attach pause was not requested/);
    });

    // The core reads the attach's stopOnEntry from the dapLaunchArgs handed to
    // the proxy launcher (issue #817): adapterConfig wins the launcher's merge
    // on the wire, so a value given only there — or given there against the
    // top-level parameter — must be what the core sees too.
    it('hands the core the stopOnEntry the adapter receives when adapterConfig carries one (issue #817)', async () => {
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) =>
        command === 'threads' ? { body: { threads: [{ id: 1, name: 'main' }] } } : {}
      );
      const seen: Array<Record<string, unknown> | undefined> = [];
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async (_session, request) => {
        seen.push(request.dapLaunchArgs as Record<string, unknown> | undefined);
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      await operations.attachToProcess('test-session', { port: 12345, host: '127.0.0.1', adapterConfig: { stopOnEntry: false } });
      await operations.attachToProcess('test-session', { port: 12345, host: '127.0.0.1', stopOnEntry: true, adapterConfig: { stopOnEntry: false } });
      await operations.attachToProcess('test-session', { port: 12345, host: '127.0.0.1', stopOnEntry: false });
      await operations.attachToProcess('test-session', { port: 12345, host: '127.0.0.1', adapterConfig: { program: '/bin/app' } });

      expect(seen.map((args) => args?.stopOnEntry)).toEqual([false, false, false, undefined]);
      // The wrapper key never rides into the DAP attach arguments (issue #336).
      expect(seen.every((args) => args?.adapterConfig === undefined)).toBe(true);
    });

    it('reports PAUSED only after the post-attach stopped event records lastStop', async () => {
      mockSession.language = DebugLanguage.RUBY;
      let stopped: (() => void) | undefined;
      mockProxyManager.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'stopped') stopped = handler;
        return mockProxyManager;
      });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        if (command === 'pause') {
          // The core listener is registered before the coordinator listener.
          mockSession.lastStop = { reason: 'pause', threadId: 1, timestamp: Date.now() };
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          stopped?.();
        }
        return {};
      });
      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 12345,
        host: '127.0.0.1',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.PAUSED);
      expect(result.data?.pending).toBeUndefined();
      expect(result.data?.message).toBe('Attached to process at 127.0.0.1:12345');
      expect(mockSession.lastStop?.reason).toBe('pause');
    });

    it('sends a pause-all post-attach pause for java (issue #465)', async () => {
      // The JDI bridge does not suspend the VM on attach; without this pause
      // the session reports PAUSED while the JVM keeps running and every
      // thread refuses stackTrace. pauseAllThreads sends threadId 0 so the
      // bridge suspends the whole VM and re-anchors its stopped event to a
      // thread that can report frames.
      mockSession.language = DebugLanguage.JAVA;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5016,
        host: '127.0.0.1',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 0 });
    });

    it('should tolerate a rejected post-attach pause (target already stopped)', async () => {
      mockSession.language = DebugLanguage.RUBY;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 1, name: 'main' }] } };
        }
        if (command === 'pause') {
          throw new Error('already stopped');
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 12345,
        host: '127.0.0.1',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Post-attach pause not needed/accepted')
      );
    });

    it('should not send a post-attach pause for policies without the behavior (go)', async () => {
      // java moved to pauseAfterAttach in issue #465 — go's policy has no
      // getAttachBehavior (Delve suspends on attach natively), so it keeps
      // the no-pause default this test pins.
      mockSession.language = DebugLanguage.GO;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 2, name: 'main' }] } };
        }
        return {};
      });

      vi.spyOn(internals(operations).proxyLauncher, 'start').mockImplementation(async () => {
        mockSession.proxyManager = mockProxyManager;
        return {};
      });

      const result = await operations.attachToProcess('test-session', {
        port: 5005,
        host: 'localhost',
        stopOnEntry: true
      });

      expect(result.success).toBe(true);
      expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalledWith('pause', expect.anything());
    });
  });

  describe('Attach Mode Handling', () => {
    // These tests use resolveExecutablePath to throw immediately after config transformation
    // This allows us to verify the attach mode logic was exercised without waiting for proxy startup
    // Note: startDebugging returns { success: false, ... } on error, not throw

    it('should detect attach mode from request field', async () => {
      const mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVA,
        transformLaunchConfig: async () => ({}),
        // Throw after config transform to exit fast
        resolveExecutablePath: async () => {
          throw new Error('early_exit');
        }
      }).withAttachSupport({ transform: () => ({ type: 'java', request: 'attach' }) });

      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.JAVA;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const result = await operations.startDebugging(
        'test-session',
        '/dummy/path.java',
        [],
        launchArgs({ request: 'attach', host: 'localhost', port: 5005 })
      );

      expect(result.success).toBe(false);
      // Verify transformAttachConfig was called (not transformLaunchConfig)
      expect(mockAdapter.transformAttachConfig).toHaveBeenCalled();
      expect(mockAdapter.transformLaunchConfig).not.toHaveBeenCalled();
    });

    it('should detect attach mode from __attachMode flag', async () => {
      const mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVA,
        transformLaunchConfig: async () => ({}),
        resolveExecutablePath: async () => {
          throw new Error('early_exit');
        }
      }).withAttachSupport({ transform: () => ({ type: 'java', request: 'attach' }) });

      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.JAVA;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const result = await operations.startDebugging(
        'test-session',
        '/dummy/path.java',
        [],
        launchArgs({ __attachMode: true, host: 'localhost', port: 5005 })
      );

      expect(result.success).toBe(false);
      expect(mockAdapter.transformAttachConfig).toHaveBeenCalled();
      expect(mockAdapter.transformLaunchConfig).not.toHaveBeenCalled();
    });

    it('should not set program/cwd/args in attach mode', async () => {
      let capturedConfig: Record<string, unknown> | null = null;
      const mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVA,
        transformLaunchConfig: async () => ({}),
        resolveExecutablePath: async () => {
          throw new Error('early_exit');
        }
      }).withAttachSupport({
        transform: (config) => {
          capturedConfig = config;
          return { type: 'java', request: 'attach' };
        }
      });

      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.JAVA;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const result = await operations.startDebugging(
        'test-session',
        '/some/script.java',
        ['arg1', 'arg2'],
        launchArgs({ request: 'attach', host: 'localhost', port: 5005 })
      );

      expect(result.success).toBe(false);
      // Verify program, cwd, args are NOT in the config for attach mode
      expect(capturedConfig).not.toBeNull();
      expect(capturedConfig!.program).toBeUndefined();
      expect(capturedConfig!.args).toBeUndefined();
    });

    it('should fall back to transformLaunchConfig when adapter does not support attach', async () => {
      const mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.PYTHON,
        supportsAttach: () => false, // Does not support attach
        transformLaunchConfig: async () => ({ type: 'python' }),
        resolveExecutablePath: async () => {
          throw new Error('early_exit');
        }
      });

      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.PYTHON;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const result = await operations.startDebugging(
        'test-session',
        '/script.py',
        [],
        launchArgs({ request: 'attach' }) // Request attach but adapter doesn't support it
      );

      expect(result.success).toBe(false);
      // Should fall back to transformLaunchConfig
      expect(mockAdapter.transformLaunchConfig).toHaveBeenCalled();
    });

    it('should propagate transformAttachConfig errors without starting an untransformed attach', async () => {
      const mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVA,
        transformLaunchConfig: async () => ({}),
        resolveExecutablePath: async () => {
          throw new Error('early_exit');
        }
      }).withAttachSupport({
        transform: () => {
          throw new Error('Attach config transformation failed');
        }
      });

      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.JAVA;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const result = await operations.startDebugging(
        'test-session',
        '/dummy/path.java',
        [],
        launchArgs({ request: 'attach', host: 'localhost', port: 5005 })
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Attach config transformation failed');
      expect(mockAdapter.resolveExecutablePath).not.toHaveBeenCalled();
      // Should have logged the warning about transformAttachConfig failure
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('transformAttachConfig failed')
      );
    });

    it('should propagate transformLaunchConfig errors without starting an untransformed launch', async () => {
      const mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.CPP,
        transformLaunchConfig: async () => {
          throw new Error('C/C++ compile failed: denied');
        },
        resolveExecutablePath: async () => {
          throw new Error('must not run');
        }
      });

      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.CPP;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const result = await operations.startDebugging(
        'test-session',
        '/work/main.cpp',
        [],
        launchArgs({ forceRebuild: true })
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('C/C++ compile failed: denied');
      expect(mockAdapter.resolveExecutablePath).not.toHaveBeenCalled();
      expect(mockAdapter.dispose).toHaveBeenCalledTimes(1);
    });

    it('returns the structured MSVC response when the transform rejects under behavior=error', async () => {
      const validation = {
        compatible: false,
        behavior: 'error',
        toolchain: 'msvc',
        message: 'MSVC binaries are not supported by CodeLLDB'
      };
      const mockAdapter = new FakeDebugAdapter({
        language: DebugLanguage.CPP,
        transformLaunchConfig: async () => {
          throw new Error(validation.message);
        },
        resolveExecutablePath: async () => {
          throw new Error('must not run');
        }
      }).withExtras({ consumeLastToolchainValidation: vi.fn(() => validation) });

      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(mockAdapter);
      mockSession.language = DebugLanguage.CPP;
      setSessionStateForTest(mockSession, SessionState.CREATED);

      const result = await operations.startDebugging(
        'test-session', '/work/msvc.exe', [], undefined, undefined, { request: 'launch' }
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe('MSVC_TOOLCHAIN_DETECTED');
      expect(result.canContinue).toBe(false);
      // Preparation notices survive this failure too, like every other one (#709).
      expect(result.data).toEqual(expect.objectContaining({
        toolchainValidation: validation,
        message: validation.message,
        warning: 'adapterLaunchConfig.request: ignored; reserved for the launch/attach operation'
      }));
      expect(mockSession.state).toBe(SessionState.CREATED);
      expect(mockAdapter.dispose).toHaveBeenCalledTimes(1);
    });
  });

  describe('Multi-Breakpoint DAP Aggregation', () => {
    /** Helper to extract the breakpoints array from the last sendDapRequest call. */
    function getLastDapBreakpoints(): Array<{ line: number; condition?: string }> {
      const calls = mockProxyManager.sendDapRequest.mock.calls;
      const lastCall = calls[calls.length - 1];
      return lastCall[1].breakpoints;
    }

    /** Helper to extract the source path from the last sendDapRequest call. */
    function getLastDapSourcePath(): string {
      const calls = mockProxyManager.sendDapRequest.mock.calls;
      const lastCall = calls[calls.length - 1];
      return lastCall[1].source.path;
    }

    beforeEach(() => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockSession.breakpoints = new Map();
    });

    it('should send all 3 BPs for same file in a single DAP request', async () => {
      // Set 3 breakpoints on same file, each DAP response returns all BPs so far
      for (let i = 1; i <= 3; i++) {
        mockProxyManager.sendDapRequest.mockResolvedValue({
          body: {
            breakpoints: Array.from({ length: i }, (_, j) => ({
              verified: true,
              line: (j + 1) * 10,
            }))
          }
        });
        await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: i * 10 });
      }

      // The last DAP call should have all 3 BPs
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(3);
      expect(lastBps.map(bp => bp.line)).toEqual([10, 20, 30]);
      expect(getLastDapSourcePath()).toBe('com.example.Foo');
    });

    it('should remove first BP: remaining 2 BPs are sent correctly', async () => {
      // Set 3 BPs
      for (let i = 1; i <= 3; i++) {
        mockProxyManager.sendDapRequest.mockResolvedValue({
          body: {
            breakpoints: Array.from({ length: i }, (_, j) => ({
              verified: true,
              line: (j + 1) * 10,
            }))
          }
        });
        await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: i * 10 });
      }

      // Remove first BP (line 10) via the real API — removal itself re-syncs
      const firstBpId = Array.from<[string, Breakpoint]>(mockSession.breakpoints.entries())
        .find(([, bp]) => bp.line === 10)?.[0];
      expect(firstBpId).toBeDefined();
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 20 },
            { verified: true, line: 30 },
          ]
        }
      });
      const result = await operations.removeBreakpoint('test-session', firstBpId!);

      expect(asLineBreakpoint(result.removed)?.line).toBe(10);
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps.map(bp => bp.line)).toEqual([20, 30]);
    });

    it('should remove middle BP: remaining 2 BPs are sent correctly', async () => {
      // Set 3 BPs
      for (let i = 1; i <= 3; i++) {
        mockProxyManager.sendDapRequest.mockResolvedValue({
          body: {
            breakpoints: Array.from({ length: i }, (_, j) => ({
              verified: true,
              line: (j + 1) * 10,
            }))
          }
        });
        await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: i * 10 });
      }

      // Remove middle BP (line 20) via the real API
      const middleBpId = Array.from<[string, Breakpoint]>(mockSession.breakpoints.entries())
        .find(([, bp]) => bp.line === 20)?.[0];
      expect(middleBpId).toBeDefined();
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 10 },
            { verified: true, line: 30 },
          ]
        }
      });
      const result = await operations.removeBreakpoint('test-session', middleBpId!);

      expect(asLineBreakpoint(result.removed)?.line).toBe(20);
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps.map(bp => bp.line)).toEqual([10, 30]);
    });

    it('should remove last BP: remaining 2 BPs are sent correctly', async () => {
      // Set 3 BPs
      for (let i = 1; i <= 3; i++) {
        mockProxyManager.sendDapRequest.mockResolvedValue({
          body: {
            breakpoints: Array.from({ length: i }, (_, j) => ({
              verified: true,
              line: (j + 1) * 10,
            }))
          }
        });
        await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: i * 10 });
      }

      // Remove last BP (line 30) via the real API
      const lastBpId = Array.from<[string, Breakpoint]>(mockSession.breakpoints.entries())
        .find(([, bp]) => bp.line === 30)?.[0];
      expect(lastBpId).toBeDefined();
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 10 },
            { verified: true, line: 20 },
          ]
        }
      });
      const result = await operations.removeBreakpoint('test-session', lastBpId!);

      expect(asLineBreakpoint(result.removed)?.line).toBe(30);
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps.map(bp => bp.line)).toEqual([10, 20]);
    });

    it('should not include BPs from different files in the DAP request', async () => {
      // Set BP on file A
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.a.Foo', line: 10 });

      // Set BP on file B (different package, same simple name)
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 20 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.b.Foo', line: 20 });

      // Last DAP request should only contain the BP for com.b.Foo
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(1);
      expect(lastBps[0].line).toBe(20);
      expect(getLastDapSourcePath()).toBe('com.b.Foo');
    });

    it('should update verified status for all BPs from DAP response', async () => {
      // Set 2 BPs, first response: only first verified
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 10 });

      // Second BP: both returned, second unverified
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 10 },
            { verified: false, line: 20, message: 'No executable code at line 20' },
          ]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 20 });

      const bps = Array.from<Breakpoint>(mockSession.breakpoints.values());
      const bp10 = bps.find(bp => bp.line === 10);
      const bp20 = bps.find(bp => bp.line === 20);

      expect(bp10?.verified).toBe(true);
      expect(bp20?.verified).toBe(false);
      expect(bp20?.message).toBe('No executable code at line 20');
    });

    it('should update line number when DAP adjusts it', async () => {
      // DAP can adjust the line to the nearest executable line
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [{ verified: true, line: 12 }] // adjusted from 10 to 12
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 10 });

      const bps = Array.from(mockSession.breakpoints.values());
      expect(bps).toHaveLength(1);
      expect((bps[0] as any).line).toBe(12); // adjusted
    });

    it('should update message field from DAP response', async () => {
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [{
            verified: true,
            line: 10,
            message: 'Breakpoint bound to com.example.Foo:10'
          }]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 10 });

      const bp = Array.from(mockSession.breakpoints.values())[0] as any;
      expect(bp.message).toBe('Breakpoint bound to com.example.Foo:10');
    });

    it('should pass condition through to DAP request', async () => {
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 10, condition: 'x > 5' });

      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(1);
      expect(lastBps[0].condition).toBe('x > 5');
    });

    it('should preserve conditions when adding a second BP to the same file', async () => {
      // First BP with condition
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 10, condition: 'x > 5' });

      // Second BP without condition — DAP request should contain both
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 10 },
            { verified: true, line: 20 },
          ]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 20 });

      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps[0].line).toBe(10);
      expect(lastBps[0].condition).toBe('x > 5');
      expect(lastBps[1].line).toBe(20);
      expect(lastBps[1].condition).toBeUndefined();
    });

    it('should handle DAP response with fewer BPs than sent', async () => {
      // Set 2 BPs
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 10 });

      // DAP only returns 1 BP in response (e.g. adapter bug or limit)
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [{ verified: true, line: 10 }]
          // missing second BP
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.example.Foo', line: 20 });

      // First BP updated, second remains unverified (default)
      const bps = Array.from<Breakpoint>(mockSession.breakpoints.values());
      const bp10 = bps.find(bp => bp.line === 10);
      const bp20 = bps.find(bp => bp.line === 20);
      expect(bp10?.verified).toBe(true);
      expect(bp20?.verified).toBe(false);
    });

    it('should keep com.b.Foo BP intact when removing com.a.Foo BP', async () => {
      // Set BP on com.a.Foo
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.a.Foo', line: 10 });

      // Set BP on com.b.Foo
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 20 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.b.Foo', line: 20 });

      // Both BPs exist
      expect(mockSession.breakpoints.size).toBe(2);

      // Remove the com.a.Foo BP
      const aFooBpId = Array.from<[string, Breakpoint]>(mockSession.breakpoints.entries())
        .find(([, bp]) => bp.file === 'com.a.Foo')?.[0];
      expect(aFooBpId).toBeDefined();
      mockSession.breakpoints.delete(aFooBpId!);

      // Add new BP on com.b.Foo to trigger DAP re-sync for that file
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 20 },
            { verified: true, line: 30 },
          ]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.b.Foo', line: 30 });

      // DAP request should only contain com.b.Foo BPs (20, 30), not com.a.Foo
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps.map(bp => bp.line)).toEqual([20, 30]);
      expect(getLastDapSourcePath()).toBe('com.b.Foo');

      // com.a.Foo BP should be gone, com.b.Foo BPs should remain
      const remainingFiles = Array.from(mockSession.breakpoints.values())
        .map((bp: any) => bp.file);
      expect(remainingFiles).not.toContain('com.a.Foo');
      expect(remainingFiles.filter((f: string) => f === 'com.b.Foo')).toHaveLength(2);
    });

    it('should keep com.b.Foo BP intact when removing com.b.Foo BP (but not the other)', async () => {
      // Set 2 BPs on com.b.Foo
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.b.Foo', line: 10 });

      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 10 },
            { verified: true, line: 20 },
          ]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.b.Foo', line: 20 });

      // Set BP on com.a.Foo
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 50 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.a.Foo', line: 50 });

      expect(mockSession.breakpoints.size).toBe(3);

      // Remove one of the com.b.Foo BPs (line 10)
      const bFoo10Id = Array.from<[string, Breakpoint]>(mockSession.breakpoints.entries())
        .find(([, bp]) => bp.file === 'com.b.Foo' && bp.line === 10)?.[0];
      expect(bFoo10Id).toBeDefined();
      mockSession.breakpoints.delete(bFoo10Id!);

      // Trigger re-sync on com.b.Foo
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 20 },
            { verified: true, line: 30 },
          ]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.b.Foo', line: 30 });

      // DAP request for com.b.Foo should contain remaining + new (20, 30)
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps.map(bp => bp.line)).toEqual([20, 30]);
      expect(getLastDapSourcePath()).toBe('com.b.Foo');

      // com.a.Foo BP (line 50) should be untouched
      const aFooBp = Array.from(mockSession.breakpoints.values())
        .find((bp: any) => bp.file === 'com.a.Foo') as any;
      expect(aFooBp).toBeDefined();
      expect(aFooBp.line).toBe(50);
      expect(aFooBp.verified).toBe(true);
    });

    it('should treat com.A.Foo and com.A$Foo as separate sources', async () => {
      // com.A.Foo = class Foo in package com.A
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.A.Foo', line: 10 });

      // com.A$Foo = inner class Foo of class A in default package
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 20 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.A$Foo', line: 20 });

      expect(mockSession.breakpoints.size).toBe(2);

      // Remove com.A.Foo BP
      const aFooBpId = Array.from<[string, Breakpoint]>(mockSession.breakpoints.entries())
        .find(([, bp]) => bp.file === 'com.A.Foo')?.[0];
      expect(aFooBpId).toBeDefined();
      mockSession.breakpoints.delete(aFooBpId!);

      // Trigger re-sync on com.A$Foo
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 20 },
            { verified: true, line: 30 },
          ]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.A$Foo', line: 30 });

      // DAP request should only contain com.A$Foo BPs
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps.map(bp => bp.line)).toEqual([20, 30]);
      expect(getLastDapSourcePath()).toBe('com.A$Foo');

      // com.A.Foo should be gone from breakpoints map
      const remainingFiles = Array.from(mockSession.breakpoints.values())
        .map((bp: any) => bp.file);
      expect(remainingFiles).not.toContain('com.A.Foo');
      expect(remainingFiles.filter((f: string) => f === 'com.A$Foo')).toHaveLength(2);
    });

    it('should keep com.A$Foo BP when adding more BPs to com.A.Foo', async () => {
      // com.A$Foo (inner class)
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 10 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.A$Foo', line: 10 });

      // com.A.Foo (regular class)
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: { breakpoints: [{ verified: true, line: 20 }] }
      });
      await operations.setBreakpoint('test-session', { file: 'com.A.Foo', line: 20 });

      // Add second BP to com.A.Foo
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [
            { verified: true, line: 20 },
            { verified: true, line: 30 },
          ]
        }
      });
      await operations.setBreakpoint('test-session', { file: 'com.A.Foo', line: 30 });

      // DAP request should only contain com.A.Foo BPs (20, 30)
      const lastBps = getLastDapBreakpoints();
      expect(lastBps).toHaveLength(2);
      expect(lastBps.map(bp => bp.line)).toEqual([20, 30]);
      expect(getLastDapSourcePath()).toBe('com.A.Foo');

      // com.A$Foo BP (line 10) should be untouched
      const innerBp = Array.from(mockSession.breakpoints.values())
        .find((bp: any) => bp.file === 'com.A$Foo') as any;
      expect(innerBp).toBeDefined();
      expect(innerBp.line).toBe(10);
      expect(innerBp.verified).toBe(true);
    });
  });

  describe('Disconnect and Detach Safety', () => {
    it('detachFromProcess should return error when proxyManager is null', async () => {
      mockSession.proxyManager = undefined;

      const result = await operations.detachFromProcess('test-session');

      expect(result.success).toBe(false);
      expect(result.error).toContain('No active debug session to detach from');
    });

    it('detachFromProcess should send disconnect with terminateDebuggee=false', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const result = await operations.detachFromProcess('test-session', false);

      expect(result.success).toBe(true);
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('disconnect', {
        terminateDebuggee: false
      }, { timeoutMs: 10_000 });
      expect(result.data?.message).toBe(endingMessages.detachReleased());

    });

    it('detachFromProcess should survive proxyManager being nulled during disconnect (race condition)', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      // Simulate the race: sendDapRequest triggers a 'terminated' event handler
      // that sets proxyManager to undefined before we reach the .stop() call
      mockProxyManager.sendDapRequest.mockImplementation(async () => {
        mockSession.proxyManager = undefined;
        return {};
      });

      const result = await operations.detachFromProcess('test-session', false);

      expect(result.success).toBe(true);
      // stop() should NOT have been called since proxyManager was cleared
      expect(mockProxyManager.stop).not.toHaveBeenCalled();
    });

    it('detachFromProcess should call stop() when proxyManager survives disconnect', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const result = await operations.detachFromProcess('test-session', false);

      expect(result.success).toBe(true);
      expect(mockProxyManager.stop).toHaveBeenCalled();
    });

    it('detachFromProcess should continue cleanup even when disconnect request fails', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Connection lost'));

      const result = await operations.detachFromProcess('test-session', false);

      expect(result.success).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Disconnect request failed'),
        expect.any(Error)
      );
      // Should still stop the proxy
      expect(mockProxyManager.stop).toHaveBeenCalled();
    });

    it('detachFromProcess with terminateProcess=true tells the adapter to terminate, then closes the session', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      // closeSession uses sessionStore.get (not getOrThrow)
      mockSessionStore.get.mockReturnValue(mockSession);
      mockProxyManager.stop.mockResolvedValue(undefined);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const result = await operations.detachFromProcess('test-session', true);

      expect(result.success).toBe(true);
      expect(result.data?.message).toBe('The server did not record whether the adapter answered the termination request.');
      // The result says terminated, so the adapter is told to terminate (issue
      // #763 review): the close's own teardown would only detach — and resume.
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('disconnect', { terminateDebuggee: true });
      expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalledWith('disconnect', {
        terminateDebuggee: false
      }, { timeoutMs: 10_000 });
      expect(mockProxyManager.stop).toHaveBeenCalled();
    });

    it('detachFromProcess should update session state to STOPPED and lifecycle to TERMINATED', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      await operations.detachFromProcess('test-session', false);

      expect(mockSession.state).toBe(SessionState.STOPPED);
      expect(mockSessionStore.update).toHaveBeenCalledWith('test-session', {
        sessionLifecycle: SessionLifecycleState.TERMINATED
      });
    });

    it('detachFromProcess should handle stop() failure gracefully', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({});
      mockProxyManager.stop.mockRejectedValue(new Error('Process already gone'));

      const result = await operations.detachFromProcess('test-session', false);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Failed to detach.');
      expect(result.data?.detail).toBe('Process already gone');
    });

    it('detachFromProcess should throw SessionNotFoundError for unknown session', async () => {
      mockSessionStore.getOrThrow.mockImplementation(() => {
        throw new SessionNotFoundError('unknown-session');
      });

      await expect(operations.detachFromProcess('unknown-session'))
        .rejects.toThrow(SessionNotFoundError);
    });

    // Issue #763: on Windows, CodeLLDB's detach resumes every thread with the
    // resume state its last stop left behind — after a step that is
    // "stepping", so the thread single-steps with no debugger attached and the
    // process dies with STATUS_SINGLE_STEP. The WORKER sends the continue
    // ahead of every attach-mode disconnect where the policy asks and reports
    // the outcome as 'pre_detach_resume'; the session layer only sends the
    // disconnect and reads that outcome back into the detach result.
    // Issue #1151: a session owns a program it launched and borrows one it
    // attached to. Ending a session ends what it owns (the worker follows a
    // launch session's disconnect with a terminating one and a tree kill), so
    // a plain detach has nothing true to answer there: it is refused by name
    // before anything is touched.
    describe('a launched program ends with its session (issue #1151)', () => {
      it('refuses a plain detach on a session that owns its program, and touches nothing', async () => {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockSession.proxyManager = mockProxyManager;
        mockSession.run.programOwnership = 'owned';

        const result = await operations.detachFromProcess('test-session', false);

        expect(result).toEqual({
          success: false,
          state: SessionState.PAUSED,
          error: ErrorMessages.detachOwnedProgramRefused()
        });
        expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalled();
        expect(mockProxyManager.stop).not.toHaveBeenCalled();
        expect(mockSession.state).toBe(SessionState.PAUSED);
        expect(mockSession.proxyManager).toBe(mockProxyManager);
      });

      it('names what to do instead: end it, or start it outside and attach', () => {
        const message = ErrorMessages.detachOwnedProgramRefused();

        expect(message).toMatch(/launched by this session/);
        expect(message).toMatch(/close_debug_session/);
        expect(message).toMatch(/terminateProcess: true/);
        expect(message).toMatch(/attach_to_process/);
      });

      it('does not refuse a borrowed program', async () => {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockSession.proxyManager = mockProxyManager;
        mockSession.run.programOwnership = 'borrowed';
        mockProxyManager.sendDapRequest.mockResolvedValue({});

        const result = await operations.detachFromProcess('test-session', false);

        expect(result.success).toBe(true);
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('disconnect', { terminateDebuggee: false }, { timeoutMs: 10_000 });
      });

      it('answers a session with no program as before', async () => {
        mockSession.proxyManager = undefined;
        mockSession.run.programOwnership = 'owned';

        const result = await operations.detachFromProcess('test-session', false);

        expect(result).toMatchObject({ success: false, error: 'No active debug session to detach from' });
      });
    });

    describe('resume before detach (issue #763)', () => {
      const resumingPolicy = {
        getAttachBehavior: () => ({
          resumeBeforeDetach: true,
          resumeBeforeDetachReason: 'CodeLLDB on Windows single-steps a stepped thread on detach (STATUS_SINGLE_STEP)'
        })
      };

      it('reports resumedBeforeDetach when the worker continued the target ahead of the disconnect', async () => {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        mockProxyManager.getPreDetachResume.mockReturnValue({ trigger: 'detach', threadId: 25096, resumed: true });

        const result = await operations.detachFromProcess('test-session', false);

        expect(result.success).toBe(true);
        // The session layer sends only the disconnect; the continue is the worker's.
        expect(mockProxyManager.sendDapRequest.mock.calls.map((call) => call[0])).toEqual(['disconnect']);
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('disconnect', { terminateDebuggee: false }, { timeoutMs: 10_000 });
        expect(result.data?.resumedBeforeDetach).toBe(true);
        expect(result.data?.warning).toBeUndefined();
        expect(result.data?.message).toBe(endingMessages.detachReleased());

      });

      it('reports nothing about a resume when no resume was called for', async () => {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        mockProxyManager.getPreDetachResume.mockReturnValue(undefined);

        const result = await operations.detachFromProcess('test-session', false);

        expect(result.success).toBe(true);
        expect(result.data?.resumedBeforeDetach).toBeUndefined();
        expect(result.data?.warning).toBeUndefined();
      });

      it('still detaches, and frames the refusal with the policy\'s reason, when the continue was refused', async () => {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        mockProxyManager.getPreDetachResume.mockReturnValue({
          trigger: 'detach', threadId: 25096, resumed: false, error: 'process is not stopped'
        });
        const selectPolicySpy = vi.spyOn(operations as any, 'selectPolicy').mockReturnValue(resumingPolicy as any);
        try {
          const result = await operations.detachFromProcess('test-session', false);

          expect(result.success).toBe(true);
          expect(result.data?.resumedBeforeDetach).toBe(false);
          expect(result.data?.warning).toBe(
            'Could not resume the stopped target before detaching (resume failed); ' +
            'CodeLLDB on Windows single-steps a stepped thread on detach (STATUS_SINGLE_STEP)'
          );
          expect(mockProxyManager.stop).toHaveBeenCalled();
          expect(mockSession.state).toBe(SessionState.STOPPED);
        } finally {
          selectPolicySpy.mockRestore();
        }
      });

      it('frames a refusal generically when the policy gives no reason', async () => {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        mockProxyManager.getPreDetachResume.mockReturnValue({ trigger: 'detach', threadId: 7, resumed: false });
        const selectPolicySpy = vi.spyOn(operations as any, 'selectPolicy')
          .mockReturnValue({ getAttachBehavior: () => ({ resumeBeforeDetach: true }) } as any);
        try {
          const result = await operations.detachFromProcess('test-session', false);

          expect(result.data?.warning).toBe(
            'Could not resume the stopped target before detaching (no answer); the adapter asked for that resume before detaching'
          );
        } finally {
          selectPolicySpy.mockRestore();
        }
      });

      it('reads the outcome even when the disconnect itself failed', async () => {
        setSessionStateForTest(mockSession, SessionState.PAUSED);
        mockProxyManager.sendDapRequest.mockRejectedValue(new Error('Connection lost'));
        mockProxyManager.getPreDetachResume.mockReturnValue({ trigger: 'detach', threadId: 25096, resumed: true });

        const result = await operations.detachFromProcess('test-session', false);

        expect(result.success).toBe(true);
        expect(result.data?.resumedBeforeDetach).toBe(true);
      });
    });
  });

  describe('selectPolicy coverage', () => {
    it('should return DotnetAdapterPolicy for dotnet language', () => {
      const policy = (operations as any).selectPolicy('dotnet');
      expect(policy.name).toBe('dotnet');
    });

    it('should return DotnetAdapterPolicy for DebugLanguage.DOTNET', () => {
      const { DebugLanguage } = require('@debugmcp/shared');
      const policy = (operations as any).selectPolicy(DebugLanguage.DOTNET);
      expect(policy.name).toBe('dotnet');
    });

    it('should apply dotnet filtering in getStackTrace for dotnet session', async () => {
      prepareInspection();
      mockSession.language = DebugLanguage.DOTNET;
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.isRunning.mockReturnValue(true);
      mockProxyManager.getCurrentThreadId.mockReturnValue(1);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          stackFrames: [
            { id: 1, name: 'MyApp.Main', line: 10, column: 1, source: { path: '/app/Program.cs' } },
            { id: 2, name: 'System.Runtime.CompilerServices.TaskAwaiter', line: 0, column: 0 },
            { id: 3, name: 'Microsoft.AspNetCore.Hosting', line: 0, column: 0 }
          ]
        }
      });

      const frames = await operations.getStackTrace('test-session', undefined, false);

      // DotnetAdapterPolicy.filterStackFrames filters out frames with no file
      // and frames starting with System.* or Microsoft.*
      expect(frames).toHaveLength(1);
      expect(frames[0].name).toBe('MyApp.Main');
    });
  });

  describe('listThreads', () => {
    it('should return mapped threads from DAP response', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          threads: [
            { id: 1, name: 'main' },
            { id: 2, name: 'AWT-EventQueue-0' },
          ]
        }
      });

      const threads = await operations.listThreads('test-session');

      expect(threads).toEqual({ threads: [
        { id: 1, name: 'main' },
        { id: 2, name: 'AWT-EventQueue-0' },
      ] });
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('threads', {});
    });

    it('should return empty array when DAP response has no threads', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const threads = await operations.listThreads('test-session');

      expect(threads).toEqual({ threads: [] });
    });

    it('carries the engine\'s reason when its placeholder left no thread, and only then (issue #1643)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        success: true,
        body: { threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }
      });
      expect(await operations.listThreads('test-session')).toEqual({ threads: [], unlisted: 'running' });

      mockProxyManager.sendDapRequest.mockResolvedValue({
        success: true,
        body: { threads: [{ id: 3, name: 'thread #1' }], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }
      });
      expect(await operations.listThreads('test-session')).toEqual({ threads: [{ id: 3, name: 'thread #1' }] });
    });

    it('should throw SessionTerminatedError for terminated session', async () => {
      mockSession.sessionLifecycle = SessionLifecycleState.TERMINATED;

      await expect(operations.listThreads('test-session'))
        .rejects.toBeInstanceOf(SessionTerminatedError);
    });

    it('should throw ProxyNotRunningError when proxy is not running', async () => {
      mockProxyManager.isRunning.mockReturnValue(false);

      await expect(operations.listThreads('test-session'))
        .rejects.toBeInstanceOf(ProxyNotRunningError);
    });

    it('should throw ProxyNotRunningError when proxy manager is null', async () => {
      mockSession.proxyManager = undefined;

      await expect(operations.listThreads('test-session'))
        .rejects.toBeInstanceOf(ProxyNotRunningError);
    });
  });

  describe('pause with threadId', () => {
    // pause() waits for the 'stopped' event before resolving, so these tests
    // capture the registered handlers and emit 'stopped' the way the real
    // ProxyManager would (after the core handleStopped listener has already
    // flipped the session state to PAUSED).
    let handlers: Record<string, Function[]>;

    const emit = (event: string, ...args: unknown[]) => {
      (handlers[event] ?? []).forEach(fn => fn(...args));
    };

    const emitStopped = () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED); // core handleStopped runs first
      emit('stopped', 1, 'pause');
    };

    beforeEach(() => {
      scriptedStops(mockSession);
      handlers = {};
      mockProxyManager.on.mockImplementation((event: string, handler: Function) => {
        (handlers[event] ??= []).push(handler);
        return mockProxyManager;
      });
    });

    it('should pass specific threadId to DAP request', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const promise = operations.pause('test-session', 42);
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 42 });
      });
      emitStopped();
      const result = await promise;

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.PAUSED);
    });

    it('pauses the Java VM without discovery and reads the bridge-selected stop (#1597)', async () => {
      mockSession.language = DebugLanguage.JAVA;
      vi.spyOn(operations as any, 'selectPolicy').mockReturnValue(JavaAdapterPolicy);
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockImplementation(async command =>
        command === 'threads' ? { body: { threads: [{ id: 7 }] } } : {});
      const location = { file: '/app/Main.java', line: 17, column: 3 };
      const stack = vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation(
        (_id, _thread, _internal, opts) => detailedFrom(opts, [location]) as never);

      const promise = operations.pause('test-session');
      await vi.waitFor(() => expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', expect.anything()));
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockSession.lastStop = { reason: 'pause', threadId: 23, timestamp: Date.now() };
      emit('stopped', 23, 'pause', { reason: 'pause', threadId: 23, allThreadsStopped: true });
      const result = await promise;

      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 0 });
      expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalledWith('threads', {});
      expect(stack.mock.calls[0][3]?.reader?.stop.threadId).toBe(23);
      expect(result.data?.threadId).toBeUndefined(); // Only a different landing thread needs an override.
      expect(result.data?.location).toEqual(location);
    });

    it('discovers the first thread when the policy declines pause-all (#1597)', async () => {
      const getAttachBehavior = vi.fn(() => ({ pauseAfterAttach: true, pauseAllThreads: false }));
      vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({ getAttachBehavior });
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ body: { threads: [{ id: 7 }, { id: 9 }] } })
        .mockResolvedValueOnce({});

      const promise = operations.pause('test-session');
      await vi.waitFor(() => expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 7 }));
      emitStopped();
      await promise;
      expect(mockProxyManager.sendDapRequest).toHaveBeenNthCalledWith(1, 'threads', {});
      expect(getAttachBehavior).toHaveBeenCalledBefore(mockProxyManager.sendDapRequest);
    });

    it('treats an explicit threadId 0 as no thread named: discovery on a policy without pause-all (#1597)', async () => {
      vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({ getAttachBehavior: () => ({ pauseAfterAttach: true }) });
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ body: { threads: [{ id: 7 }] } })
        .mockResolvedValueOnce({});

      const promise = operations.pause('test-session', 0);
      await vi.waitFor(() => expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 7 }));
      emitStopped();
      await promise;
      expect(mockProxyManager.sendDapRequest).toHaveBeenNthCalledWith(1, 'threads', {});
    });

    it('should auto-discover threadId when not provided', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      // First call: threads request returns thread list
      // Second call: pause request
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ body: { threads: [{ id: 7, name: 'Main' }] } })
        .mockResolvedValueOnce({});

      const promise = operations.pause('test-session');
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 7 });
      });
      emitStopped();
      const result = await promise;

      expect(result.success).toBe(true);
      // Should have called threads first, then pause with discovered threadId
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('threads', {});
    });

    it('should fall back to threadId=0 when threads request fails', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      // threads request fails, pause succeeds
      mockProxyManager.sendDapRequest
        .mockRejectedValueOnce(new Error('not connected'))
        .mockResolvedValueOnce({});

      const promise = operations.pause('test-session');
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 0 });
      });
      emitStopped();
      const result = await promise;

      expect(result.success).toBe(true);
    });

    it('should fall back to threadId=0 when threads response has no threads', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      // threads returns empty list, pause succeeds
      mockProxyManager.sendDapRequest
        .mockResolvedValueOnce({ body: { threads: [] } })
        .mockResolvedValueOnce({});

      const promise = operations.pause('test-session');
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 0 });
      });
      emitStopped();
      const result = await promise;

      expect(result.success).toBe(true);
    });

    it('reports state PAUSED when stopped arrives after the pause response (the common adapter ordering)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const promise = operations.pause('test-session', 1);
      // Let the pause response resolve first — state must still be RUNNING here
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 1 });
      });
      expect(mockSession.state).toBe(SessionState.RUNNING);
      emitStopped();
      const result = await promise;

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.PAUSED);
    });

    it('surfaces the recorded stop reason (and raw reason) in the pause result', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const promise = operations.pause('test-session', 1);
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 1 });
      });
      // Emulate core handleStopped recording a normalized stop before the
      // operations-level listener observes the event.
      mockSession.lastStop = { reason: 'pause', rawReason: 'exception', threadId: 1, timestamp: Date.now() };
      emitStopped();
      const result = await promise;

      const data = result.data;
      expect(data?.stopReason).toBe('pause');
      expect(data?.rawStopReason).toBe('exception');
    });

    it('does not echo a stale stop recorded before the pause was requested', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.lastStop = { reason: 'breakpoint', threadId: 1, timestamp: Date.now() - 1000 };
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const promise = operations.pause('test-session', 1);
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 1 });
      });
      // State flips but no new lastStop is recorded for this pause
      emitStopped();
      const result = await promise;

      const data = result.data;
      expect(data?.stopReason).toBeUndefined();
    });

    it('flags the in-flight pause for stop-reason normalization', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const promise = operations.pause('test-session', 1);
      await vi.waitFor(() => {
        expect(mockSession.pauseIntent).toEqual(expect.objectContaining({ source: 'user' }));
      });
      emitStopped();
      await promise;
    });

    it('clears pause intent when the pause request fails', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'pause') {
          return Promise.reject(new Error('pause not supported'));
        }
        return Promise.resolve({ body: { threads: [{ id: 1, name: 'Main' }] } });
      });

      await expect(operations.pause('test-session', 1)).rejects.toThrow('pause not supported');
      expect(mockSession.pauseIntent).toBeUndefined();
    });

    it('returns a structured failure (not a rejection) when the pause has no debug target (issue #513)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'pause') {
          // The shape minimal-dap throws when a child-required command has no
          // child session to run against
          return Promise.reject(new Error(
            "Cannot deliver 'pause': no debug target adopted yet — the runtime session is not available."
          ));
        }
        return Promise.resolve({ body: { threads: [] } });
      });

      const result = await operations.pause('test-session', 1);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no debug target/);
      expect(result.state).toBe(SessionState.RUNNING);
      expect(mockSession.pauseIntent).toBeUndefined();
    });

    it('includes the last stop reason when already paused', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockSession.lastStop = { reason: 'breakpoint', threadId: 1, timestamp: Date.now() };

      const result = await operations.pause('test-session');

      const data = result.data;
      expect(data?.message).toBe('Already paused');
      expect(data?.stopReason).toBe('breakpoint');
    });

    it('reports state PAUSED when stopped arrives before the pause response resolves (netcoredbg ordering)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      // Emit 'stopped' from inside the pause request, before its promise resolves
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'pause') {
          emitStopped();
        }
        return Promise.resolve({});
      });

      const result = await operations.pause('test-session', 1);

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.PAUSED);
    });

    it('reports state PAUSED when the stop happened during thread discovery (no further event arrives)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      // The stop lands while awaiting the 'threads' request, before the
      // stopped listeners are registered — the post-response guard covers it.
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        return Promise.resolve({});
      });

      const result = await operations.pause('test-session');

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.PAUSED);
    });

    it('leaves pause intent clear when the stop happened during thread discovery (issue #574)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          // The stop lands and STAYS: handleStopped has already run and
          // cleared the flag by the time discovery resolves. The flag is
          // armed after discovery and only for a still-RUNNING session, so
          // nothing re-arms it here. (The mock deliberately does not clear
          // the flag itself — that would hide a regression.)
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        return Promise.resolve({});
      });

      await operations.pause('test-session');

      expect(mockSession.pauseIntent).toBeUndefined();
    });

    it('arms pause intent for a stop that auto-continued during thread discovery (issue #574)', async () => {
      // The other half of the rule. A js-debug entry stop with pre-launch
      // function breakpoints is auto-continued, so the session is RUNNING
      // again by the time discovery resolves — and handleStopped cleared the
      // flag on the way past. Arming before discovery meant THIS pause's own
      // stop was normalized without the flag, i.e. reported as 'step'.
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      let armedWhenPauseSent: boolean | undefined;
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);   // the entry stop lands
          mockSession.pauseIntent = undefined;       // handleStopped clears it
          setSessionStateForTest(mockSession, SessionState.RUNNING);  // auto-continued
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        if (command === 'pause') {
          armedWhenPauseSent = mockSession.pauseIntent !== undefined;
        }
        return Promise.resolve({});
      });

      const promise = operations.pause('test-session');
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 3 });
      });
      emitStopped();
      await promise;

      expect(armedWhenPauseSent).toBe(true);
    });

    it('reports the same stopReason and location from the race branch as from the event path (issue #574)', async () => {
      // A pause delivered during auto-discovery settles through the
      // post-response guard, which used to return a bare {message:'Paused'}.
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      const raceStop = { reason: 'pause', rawReason: 'exception', threadId: 3, timestamp: Date.now() };
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = raceStop;
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        return Promise.resolve({});
      });
      vi.spyOn(operations, 'getStackTraceDetailed')
        .mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, [{ file: '/app/server.rb', line: 17, column: 3 }]) as never);

      const result = await operations.pause('test-session');

      expect(result.data?.stopReason).toBe('pause');
      expect(result.data?.rawStopReason).toBe('exception');
      expect(result.data?.location).toEqual({ file: '/app/server.rb', line: 17, column: 3 });
    });

    it('reports the stop when the pause request is rejected after a stop during discovery (issue #574)', async () => {
      // The adapter answers the pause with a failure because the target is
      // already stopped. No 'stopped' listener will ever fire — the stop
      // preceded registration — and the .then() race branch never runs on a
      // rejection, so the catch is the only path left. Without its
      // already-PAUSED branch the grace timer answers instead, a full 5s
      // later, with `pending: true` and "no 'stopped' event within 5s": both
      // false for a session that is demonstrably paused.
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      const raceStop = { reason: 'pause', rawReason: 'exception', threadId: 3, timestamp: Date.now() };
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = raceStop;
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        if (command === 'stackTrace') return Promise.resolve({});
        return Promise.reject(new Error('Cannot pause: process is already stopped'));
      });
      vi.spyOn(operations, 'getStackTraceDetailed')
        .mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, [{ file: '/app/server.rb', line: 17, column: 3 }]) as never);

      const result = await operations.pause('test-session');

      expect(result.success).toBe(true);
      expect(result.state).toBe(SessionState.PAUSED);
      expect(result.data?.message).toBe('Paused');
      expect(result.data?.stopReason).toBe('pause');
      expect(result.data?.rawStopReason).toBe('exception');
      expect(result.data?.location).toEqual({ file: '/app/server.rb', line: 17, column: 3 });
      expect(result.data?.pending).toBeUndefined();
    });

    /**
     * The race branch reads the stack, which takes longer than the grace
     * window on a slow target. Both of these hold that read open past
     * pauseGraceMs and check that nothing else rewrites the answer.
     */
    const holdOpenRaceBranchStackRead = () => {
      const raceStop = { reason: 'pause', rawReason: 'exception', threadId: 3, timestamp: Date.now() };
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          // The stop lands during discovery: state flips and handleStopped
          // records it before the listeners below are ever registered.
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = raceStop;
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        return Promise.resolve({});
      });
      let releaseStack: (frames: unknown[]) => void = () => {};
      const stackRead = new Promise<unknown[]>(resolve => { releaseStack = resolve; });
      vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, stackRead) as never);
      return { release: () => releaseStack([{ file: '/app/server.rb', line: 17, column: 3 }]) };
    };

    const expectRaceBranchResult = (result: Awaited<ReturnType<typeof operations.pause>>) => {
      expect(result.success).toBe(true);
      expect(result.data?.pending).toBeUndefined();
      expect(result.data?.message).toBe('Paused');
      expect(result.data?.stopReason).toBe('pause');
      expect(result.data?.rawStopReason).toBe('exception');
      expect(result.data?.location).toEqual({ file: '/app/server.rb', line: 17, column: 3 });
    };

    it('does not report a pending pause when the race branch is still reading the stack (issue #574)', async () => {
      // The race branch is async, but only onStopped used to set
      // stopEventSeen — so the grace timer still saw false and settled
      // `pending: true` with "no 'stopped' event within 5s" for a session
      // this branch had just established is PAUSED.
      vi.useFakeTimers();
      try {
        const { release } = holdOpenRaceBranchStackRead();

        const promise = operations.pause('test-session');
        await vi.advanceTimersByTimeAsync(10);   // into the held stack read
        await vi.advanceTimersByTimeAsync(5000); // the grace window elapses
        release();

        expectRaceBranchResult(await promise);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports a terminate during the stack read as ended, not as a plain Paused (issue #574)', async () => {
      // Same window, different claimant. "Session ended before pause took
      // effect" is false for a pause that demonstrably took effect — but so
      // is a bare 'Paused', because by settle time the session is STOPPED and
      // there is no stack left to have read. Ended-at-settle says both.
      vi.useFakeTimers();
      try {
        const { release } = holdOpenRaceBranchStackRead();

        const promise = operations.pause('test-session');
        await vi.advanceTimersByTimeAsync(10);   // into the held stack read
        // Exactly what the core does on 'terminated': terminal state first,
        // then the handle is dropped.
        setSessionStateForTest(mockSession, SessionState.STOPPED);
        mockSession.proxyManager = undefined;
        emit('terminated');
        await vi.advanceTimersByTimeAsync(5000);
        release();

        const result = await promise;

        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.STOPPED);
        expect(result.data?.message).toBe('Paused; the session ended before the stack could be read');
        expect(result.data?.stopReason).toBe('pause');
        expect(result.data?.rawStopReason).toBe('exception');
        expect(result.data?.location).toBeUndefined();
        expect(result.data?.pending).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not reject a pause whose request dies with the proxy after the stop (issue #574)', async () => {
      // ProxyManager.handleProxyExit rejects the in-flight pause and emits
      // 'exit'. onEnded stands down for the stop path, so the rejection used
      // to be the only claimant left and surfaced as
      // "Failed to pause execution: Proxy exited" for a pause that worked.
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.RUNNING);
        let rejectPause: (error: Error) => void = () => {};
        mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
          if (command === 'pause') {
            return new Promise((_resolve, reject) => { rejectPause = reject; });
          }
          return Promise.resolve({ body: { threads: [{ id: 1, name: 'Main' }] } });
        });
        let releaseStack: (frames: unknown[]) => void = () => {};
        const stackRead = new Promise<unknown[]>(resolve => { releaseStack = resolve; });
        vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, stackRead) as never);

        const promise = operations.pause('test-session', 1);
        await vi.advanceTimersByTimeAsync(0);
        mockSession.lastStop = { reason: 'pause', threadId: 1, timestamp: Date.now() };
        emitStopped();
        await vi.advanceTimersByTimeAsync(10);   // into the held stack read

        // The proxy dies: an unexpected exit maps to ERROR, the pending
        // request rejects, and 'exit' is emitted.
        setSessionStateForTest(mockSession, SessionState.ERROR);
        rejectPause(new Error('Proxy exited'));
        emit('exit');
        await vi.advanceTimersByTimeAsync(0);
        releaseStack([{ file: '/app/main.py', line: 3, column: 1 }]);

        const result = await promise;

        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.ERROR);
        expect(result.data?.message).toBe('Paused; the session ended before the stack could be read');
        expect(result.data?.stopReason).toBe('pause');
        expect(result.data?.location).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails with SessionTerminatedError when the session terminates during thread discovery (issue #574)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      // What the core actually does on terminate/exit/close: STOPPED, which
      // mapLegacyState turns into lifecycle TERMINATED, and the handle is
      // dropped. The pre-flight check calls that SessionTerminatedError, so
      // the post-await re-check must not rename it to a proxy problem.
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.STOPPED);
          mockSession.sessionLifecycle = SessionLifecycleState.TERMINATED;
          mockSession.proxyManager = undefined;
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        return Promise.resolve({});
      });

      await expect(operations.pause('test-session'))
        .rejects.toBeInstanceOf(SessionTerminatedError);
      // Never armed: the flag is set after these checks, and normalization
      // reads it as `=== true`.
      expect(mockSession.pauseIntent).toBeUndefined();
    });

    it('fails with ProxyNotRunningError when only the proxy handle is cleared during discovery (issue #574)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      // A session-preserving proxy stop: the handle goes, the lifecycle does
      // not. Reading the stale handle from before the await used to register
      // listeners on null and throw a TypeError.
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'threads') {
          mockSession.proxyManager = undefined;
          return Promise.resolve({ body: { threads: [{ id: 3, name: 'Main' }] } });
        }
        return Promise.resolve({});
      });

      await expect(operations.pause('test-session'))
        .rejects.toBeInstanceOf(ProxyNotRunningError);
      expect(mockSession.pauseIntent).toBeUndefined();
    });

    it('reports a pending pause when no stopped event arrives within the grace window', async () => {
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.RUNNING);
        mockProxyManager.sendDapRequest.mockResolvedValue({});

        const promise = operations.pause('test-session', 1);
        await vi.advanceTimersByTimeAsync(5000);
        const result = await promise;

        // A slow pause (e.g. target blocked in native code) is not a failure:
        // the tool reports success with a pending marker; the session flips to
        // PAUSED asynchronously when the stop lands.
        expect(result.success).toBe(true);
        expect(result.state).toBe(SessionState.RUNNING);
        const data = result.data;
        expect(data?.pending).toBe(true);
        expect(data?.message).toContain("no 'stopped' event");
      } finally {
        vi.useRealTimers();
      }
    });

    it("appends the policy's explanation to a pending pause when the adapter can explain it (issue #678)", async () => {
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.RUNNING);
        mockSession.run.attachMode = false;
        mockSession.run.lastLaunch = { scriptPath: '/app/dist/index.js', adapterLaunchConfig: { skipFiles: ['**/node_modules/**'] }, launchedAt: 1 };
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        const describePendingStop = vi.fn().mockReturnValue('Explained by the policy.');
        vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({ describePendingStop } as any);

        const promise = operations.pause('test-session', 1);
        await vi.advanceTimersByTimeAsync(5000);
        const result = await promise;

        expect(result.data?.pending).toBe(true);
        expect(result.data?.message).toBe(`${ErrorMessages.pausePending(5)} Explained by the policy.`);
        expect(describePendingStop).toHaveBeenCalledWith({
          operation: 'pause',
          attachMode: false,
          launch: { dapLaunchArgs: { stopOnEntry: false, justMyCode: true }, adapterLaunchConfig: { skipFiles: ['**/node_modules/**'] } }
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the pending-pause message byte-identical when the policy has no explanation (issue #678)', async () => {
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.RUNNING);
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({} as any);

        const promise = operations.pause('test-session', 1);
        await vi.advanceTimersByTimeAsync(5000);
        const result = await promise;

        expect(result.data?.message).toBe(ErrorMessages.pausePending(5));
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not report a pending pause when the stop was seen and the stack read is still in flight (issue #574)', async () => {
      // The grace timer ignored the stopEventSeen flag the function already
      // maintained, so a stop observed but still mid-stack-read at 5s was
      // reported as pending with the false "no 'stopped' event" message and
      // without stopReason/rawStopReason/location.
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.RUNNING);
        mockProxyManager.sendDapRequest.mockResolvedValue({});

        let releaseStack: (frames: unknown[]) => void = () => {};
        const stackRead = new Promise<unknown[]>(resolve => { releaseStack = resolve; });
        vi.spyOn(operations, 'getStackTraceDetailed').mockImplementation((_id, _thread, _internal, opts) => detailedFrom(opts, stackRead) as never);

        const promise = operations.pause('test-session', 1);
        await vi.advanceTimersByTimeAsync(0);    // let the pause response resolve
        mockSession.lastStop = { reason: 'pause', threadId: 1, timestamp: Date.now() };
        emitStopped();
        await vi.advanceTimersByTimeAsync(10);   // the post-stop settle delay
        await vi.advanceTimersByTimeAsync(5000); // the grace window elapses
        releaseStack([{ file: '/app/worker.js', line: 8, column: 2 }]);

        const result = await promise;

        expect(result.state).toBe(SessionState.PAUSED);
        expect(result.data?.pending).toBeUndefined();
        expect(result.data?.message).toBe('Paused');
        expect(result.data?.stopReason).toBe('pause');
        expect(result.data?.location).toEqual({ file: '/app/worker.js', line: 8, column: 2 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves gracefully when the session terminates while waiting', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockResolvedValue({});

      const promise = operations.pause('test-session', 1);
      await vi.waitFor(() => {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', { threadId: 1 });
      });
      emit('terminated');
      const result = await promise;

      expect(result.success).toBe(true);
      expect(result.data?.message).toContain('Session ended');
    });

    it('rejects when the pause request itself fails', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockProxyManager.sendDapRequest.mockImplementation((command: string) => {
        if (command === 'pause') {
          return Promise.reject(new Error('pause not supported'));
        }
        return Promise.resolve({ body: { threads: [{ id: 1, name: 'Main' }] } });
      });

      await expect(operations.pause('test-session', 1)).rejects.toThrow('pause not supported');
    });
  });

  describe('setBreakpoint with suspendPolicy', () => {
    it('should include suspendPolicy in DAP setBreakpoints request', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [{ verified: true, line: 10, id: 1 }]
        }
      });

      await operations.setBreakpoint('test-session', { file: 'test.py', line: 10, suspendPolicy: 'thread' });

      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'setBreakpoints',
        expect.objectContaining({
          breakpoints: expect.arrayContaining([
            expect.objectContaining({ line: 10, suspendPolicy: 'thread' })
          ])
        })
      );
    });

    it('should not include suspendPolicy when not provided', async () => {
      setSessionStateForTest(mockSession, SessionState.PAUSED);
      mockProxyManager.sendDapRequest.mockResolvedValue({
        body: {
          breakpoints: [{ verified: true, line: 10, id: 1 }]
        }
      });

      await operations.setBreakpoint('test-session', { file: 'test.py', line: 10 });

      const call = mockProxyManager.sendDapRequest.mock.calls.find(
        (c: any[]) => c[0] === 'setBreakpoints'
      );
      expect(call).toBeDefined();
      const bpArg = call![1].breakpoints[0];
      expect(bpArg).not.toHaveProperty('suspendPolicy');
    });
  });

  /**
   * A session whose launch runs with the debugger off (noDebug honoured,
   * issue #710) still sends every request to the adapter and surfaces the
   * adapter's own answer; the recorded fact supplies the why beside it
   * (issue #749).
   */
  describe('a launch running with the debugger off says so on every later surface (issue #749)', () => {
    const why = ErrorMessages.debuggerOffForLaunch;

    it('has one sentence for the why, naming the fact and the remedy', () => {
      expect(why).toMatch(/debugger is off for this launch/);
      expect(why).toMatch(/noDebug/);
    });

    it('explains a pause that the adapter accepted but that never lands, instead of guessing at native code', async () => {
      vi.useFakeTimers();
      try {
        setSessionStateForTest(mockSession, SessionState.RUNNING);
        mockSession.run.launchDebuggerOff = true;
        mockProxyManager.sendDapRequest.mockResolvedValue({});
        const describePendingStop = vi.fn().mockReturnValue('Explained by the policy.');
        vi.spyOn(operations as any, 'selectPolicy').mockReturnValue({ describePendingStop } as any);

        const promise = operations.pause('test-session', 1);
        await vi.advanceTimersByTimeAsync(5000);
        const result = await promise;

        // The pause was still sent: the adapter's answer is the ground truth.
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('pause', expect.objectContaining({ threadId: 1 }));
        expect(result.success).toBe(true);
        expect(result.data?.pending).toBe(true);
        // One message that does not promise the stop the base text promises,
        // with the policy's own explanation kept: on js-debug the pause can
        // land under the flag, and #678's advice is what makes it.
        expect(result.data?.message).toBe(ErrorMessages.pausePendingDebuggerOff(5, 'Explained by the policy.'));
        expect(result.data?.message).toContain(why);
        expect(result.data?.message).toContain('Explained by the policy.');
        expect(result.data?.message).not.toMatch(/blocked in native code/);
        expect(result.data?.message).not.toMatch(/will report 'paused' once the stop lands/);
        expect(describePendingStop).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the adapter's refusal of a pause as the cause, untouched, and appends the why", async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = true;
      const refusal = Object.assign(new Error('Internal debugger error: Not supported in noDebug mode.'), { code: 'E_NODEBUG' });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'pause') {
          throw refusal;
        }
        return {};
      });

      const thrown = await operations.pause('test-session', 1).then(
        () => { throw new Error('expected a rejection'); },
        (err: unknown) => err as Error & { cause?: unknown }
      );
      expect(thrown.message).toBe(ErrorMessages.withDebuggerOffWhy('Internal debugger error: Not supported in noDebug mode.', why));
      expect(thrown.cause).toBe(refusal);
      expect(refusal.message).toBe('Internal debugger error: Not supported in noDebug mode.');
      expect((thrown.cause as { code?: string }).code).toBe('E_NODEBUG');
    });

    it('carries the why on a pause that found no debug target yet (js-debug before the child adopts)', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = true;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'pause') {
          throw new Error(`pause failed: ${NO_DEBUG_TARGET_MARKER}`);
        }
        return {};
      });

      const result = await operations.pause('test-session', 1);

      expect(result.success).toBe(false);
      expect(result.error).toContain(NO_DEBUG_TARGET_MARKER);
      expect(result.error).toContain(why);
    });

    it('carries the why while the launch is still initializing — the proxy is up and answering', async () => {
      setSessionStateForTest(mockSession, SessionState.INITIALIZING);
      mockSession.run.launchDebuggerOff = true;

      const result = await operations.getStackTraceDetailed('test-session');

      expect(result.frames).toEqual([]);
      expect(result.note).toContain(why);
    });

    it('drops the why once the launch is over — the flag describes a launch that is no longer running', async () => {
      setSessionStateForTest(mockSession, SessionState.STOPPED);
      mockSession.run.launchDebuggerOff = true;

      const result = await operations.getStackTraceDetailed('test-session');

      expect(result.frames).toEqual([]);
      expect(result.note ?? '').not.toContain(why);
    });

    it('says why stepping and continuing find nothing paused', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = true;

      const step = await operations.stepOver('test-session');
      expect(step.success).toBe(false);
      expect(step.error).toBe(ErrorMessages.notPaused(why));
      expect(step.error).toContain(why);

      const cont = await operations.continue('test-session');
      expect(cont.success).toBe(false);
      expect(cont.error).toBe(ErrorMessages.notPaused(why));
    });

    it('leaves the plain "Not paused" alone when the debugger is on', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = undefined;

      const step = await operations.stepOver('test-session');
      expect(step.error).toBe(ErrorMessages.notPaused());
      expect(step.error).toBe('Not paused');
    });

    it('drops the why once the adapter has verified a breakpoint — the build debugs after all', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = true;
      mockSession.breakpoints.set('bp-1', { id: 'bp-1', file: 'a.py', line: 3, verified: true } as never);

      const step = await operations.stepOver('test-session');
      expect(step.error).toBe('Not paused');

      const stack = await operations.getStackTraceDetailed('test-session');
      expect(stack.note ?? '').not.toContain(why);
    });

    it('says why a pause is refused while the launch is still initializing (issue #749)', async () => {
      setSessionStateForTest(mockSession, SessionState.INITIALIZING);
      mockSession.run.launchDebuggerOff = true;

      const result = await operations.pause('test-session', 1);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Cannot pause in state: initializing');
      expect(result.error).toContain(why);
      expect(mockProxyManager.sendDapRequest).not.toHaveBeenCalledWith('pause', expect.anything());
    });

    it('keeps a non-Error refusal of a pause as the cause, as it was thrown', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = true;
      const refusal = { code: 'E_NODEBUG', text: 'not an Error instance' };
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'pause') {
          throw refusal;
        }
        return {};
      });

      const thrown = await operations.pause('test-session', 1).then(
        () => { throw new Error('expected a rejection'); },
        (err: unknown) => err as Error & { cause?: unknown }
      );
      expect(thrown.message).toContain(why);
      expect(thrown.cause).toBe(refusal);
    });

    it('says why an expression cannot be evaluated', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = true;

      const result = await operations.evaluateExpression('test-session', '1 + 1');

      expect(result.success).toBe(false);
      expect(result.error).toContain('not paused');
      expect(result.error).toContain(why);
    });

    it('says why the stack trace is empty', async () => {
      setSessionStateForTest(mockSession, SessionState.RUNNING);
      mockSession.run.launchDebuggerOff = true;

      const result = await operations.getStackTraceDetailed('test-session');

      expect(result.frames).toEqual([]);
      expect(result.note).toMatch(/not paused/i);
      expect(result.note).toContain(why);
    });
  });
});
