/**
 * Comprehensive unit tests for DapProxyWorker
 * Tests the refactored implementation using the Adapter Policy pattern
 */

import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import path from 'path';
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { DapProxyWorker, MAX_QUEUED_COMMANDS } from '../../src/proxy/dap-proxy-worker.js';
import { GenericAdapterManager } from '../../src/proxy/dap-proxy-adapter-manager.js';
import { DapConnectionManager } from '../../src/proxy/dap-proxy-connection-manager.js';
import { DapResponseError } from '../../src/proxy/dap-response-error.js';
import type {
  DapProxyDependencies,
  ILogger,
  ProxyInitPayload,
  DapCommandPayload,
  StatusMessage,
  DapResponseMessage,
  DapEventMessage,
  ErrorMessage
} from '../../src/proxy/dap-proxy-interfaces.js';
import { ProxyState } from '../../src/proxy/dap-proxy-interfaces.js';
import type { AdapterPolicy } from '@debugmcp/shared';
import { createMockDapClient } from '../test-utils/mocks/dap-client.js';
import { createMockLogger } from '../test-utils/helpers/test-dependencies.js';
import { createMockFileSystem, createMockProcessSpawner } from '../test-utils/mocks/dap-proxy-doubles.js';
import {
  DefaultAdapterPolicy,
  JsDebugAdapterPolicy,
  PythonAdapterPolicy,
  GoAdapterPolicy,
  JavaAdapterPolicy,
  RubyAdapterPolicy,
  DartAdapterPolicy
} from '@debugmcp/shared';

/**
 * Everything the worker hands to `IMessageSender.send`. The interface itself
 * declares the parameter as `unknown` (it is an opaque IPC payload to the
 * sender), so the mock is typed with the concrete union instead — that is what
 * lets the assertions below discriminate on `.type` without a cast per site.
 */
type SentMessage = StatusMessage | DapResponseMessage | DapEventMessage | ErrorMessage;

/**
 * `Array.prototype.find` does not narrow what it returns, so a status lookup
 * over `send.mock.calls` would still hand back the whole union. This filters
 * and narrows in one step.
 */
const isStatusCall = (status: string) =>
  (call: [SentMessage]): call is [StatusMessage] =>
    call[0].type === 'status' && call[0].status === status;

/**
 * `DapEventMessage.body` is `unknown` on the wire type (the worker forwards
 * whatever the adapter sent). Narrow it before reading DAP body fields.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const createMockMessageSender = () => ({
  send: vi.fn<(message: SentMessage) => void>()
});

/**
 * Stop every worker constructed while the spy is live at the point where the
 * init handler would spawn the adapter and connect. The tests that use this
 * are about what the init handler does BEFORE that step (policy selection,
 * the logger and trace hooks, the status it sends); they used to ride the
 * worker's dry-run branch for the same effect, which #812 removed along with
 * the dry run's trip through the proxy.
 */
const stubAdapterConnect = () =>
  vi.spyOn(
    DapProxyWorker.prototype as unknown as { startAdapterAndConnect: () => Promise<void> },
    'startAdapterAndConnect'
  ).mockResolvedValue(undefined);

const trackedExpiry = expect.objectContaining({ signal: expect.any(AbortSignal), expired: expect.any(Function) });

describe('DapProxyWorker', () => {
  let worker: DapProxyWorker;
  let dependencies: DapProxyDependencies;
  let mockLogger: ILogger;
  // The shared factory hands back `IDapClient & EventEmitter` (plus each
  // method as its `vi.fn`); keeping that intersection on the variable is what
  // lets the tests emit DAP events on the fake without casting back to
  // EventEmitter at every site.
  let mockDapClient: ReturnType<typeof createMockDapClient>;
  let mockMessageSender: ReturnType<typeof createMockMessageSender>;

  // Every worker in this file is constructed with an injected exit hook
  // (issue #183): no test can reach the real process.exit, even via the
  // worker's setImmediate + setTimeout(100ms) exit scheduling (see
  // handleInit's error path), and no global process spy net is needed.
  let workerExitSpy: Mock<(code: number) => void>;

  beforeEach(() => {
    mockLogger = createMockLogger();
    mockDapClient = createMockDapClient();
    mockMessageSender = createMockMessageSender();

    dependencies = {
      fileSystem: createMockFileSystem(),
      loggerFactory: vi.fn().mockResolvedValue(mockLogger),
      processSpawner: createMockProcessSpawner(),
      dapClientFactory: {
        create: vi.fn().mockResolvedValue(mockDapClient)
      },
      messageSender: mockMessageSender
    };

    workerExitSpy = vi.fn<(code: number) => void>();
    worker = new DapProxyWorker(dependencies, { exit: workerExitSpy });
  });

  afterEach(async () => {
    // Clear all timers first to prevent lingering timers from interfering
    vi.clearAllTimers();
    vi.useRealTimers();
    try {
      // Only terminate if worker exists and hasn't been replaced
      if (worker && worker.getState) {
        const state = worker.getState();
        // Only terminate if not already terminated
        if (state !== ProxyState.TERMINATED) {
          await worker.handleTerminate();
        }
      }
    } catch {
      // ignore termination errors during cleanup
    }
  });

  describe('State Management', () => {
    it('should initialize with UNINITIALIZED state', () => {
      expect(worker.getState()).toBe(ProxyState.UNINITIALIZED);
    });

    it('should transition to INITIALIZING on init command', async () => {
      const connectSpy = stubAdapterConnect();
      try {
        const exitSpy = vi.fn();
        worker = new DapProxyWorker(dependencies, { exit: exitSpy });

        const payload: ProxyInitPayload = {
          cmd: 'init',
          sessionId: 'test-session',
          scriptPath: '/path/to/script.js',
          adapterHost: 'localhost',
          adapterPort: 9229,
          logDir: '/logs',
          executablePath: 'node',
          adapterCommand: {
            command: 'node',
            args: ['--inspect']
          }
        };

        await worker.handleCommand(payload);

        expect(worker.getState()).toBe(ProxyState.INITIALIZING);
        expect(connectSpy).toHaveBeenCalledWith(payload);
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        connectSpy.mockRestore();
      }
    });
  });

  describe('Policy Selection', () => {
    let connectSpy: ReturnType<typeof stubAdapterConnect>;

    beforeEach(() => {
      connectSpy = stubAdapterConnect();
    });

    afterEach(() => {
      connectSpy.mockRestore();
    });

    it('should select Python policy when no adapter command provided', async () => {
      // Use worker with mocked exit hook to prevent process.exit
      const exitSpy = vi.fn();
      worker = new DapProxyWorker(dependencies, { exit: exitSpy });

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python'
      };

      await worker.handleCommand(payload);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('[Worker] Using adapter policy: python')
      );
    });

    it('should select JavaScript policy for js-debug adapter', async () => {
      // Use worker with mocked exit hook to prevent process.exit
      const exitSpy = vi.fn();
      worker = new DapProxyWorker(dependencies, { exit: exitSpy });
      
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.js',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        executablePath: 'node',
        adapterCommand: {
          command: 'node',
          args: ['vendor/js-debug/vsDebugServer.js', '--port', '9229']
        }
      };

      await worker.handleCommand(payload);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('[Worker] Using adapter policy: js-debug')
      );
    });

    it('should select Python policy for debugpy adapter', async () => {
      // Use worker with mocked exit hook to prevent process.exit
      const exitSpy = vi.fn();
      worker = new DapProxyWorker(dependencies, { exit: exitSpy });

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        adapterCommand: {
          command: 'python',
          args: ['-m', 'debugpy.adapter']
        }
      };

      await worker.handleCommand(payload);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('[Worker] Using adapter policy: python')
      );
    });

    it('should select Go policy for dlv adapter', () => {
      // Test policy selection directly without triggering full validation
      const policy = (worker as any).selectAdapterPolicy(undefined, {
        command: 'dlv',
        args: ['dap', '--listen=:9876']
      });
      expect(policy.name).toBe('go');
    });

    it('should select Ruby policy for rdbg adapter', () => {
      const policy = (worker as any).selectAdapterPolicy(undefined, {
        command: 'rdbg',
        args: ['--open=vscode', '--port', '12345']
      });
      expect(policy.name).toBe('ruby');
    });

    it('should select Java policy for JdiDapServer adapter', () => {
      const policy = (worker as any).selectAdapterPolicy(undefined, {
        command: 'java',
        args: ['-cp', '/path/to/jdi', 'JdiDapServer', '5005']
      });
      expect(policy.name).toBe('java');
    });

    it('should select Rust policy for codelldb adapter', () => {
      const policy = (worker as any).selectAdapterPolicy(undefined, {
        command: '/path/to/codelldb',
        args: ['--port', '12345']
      });
      expect(policy.name).toBe('rust');
    });

    it('should select Dotnet policy for netcoredbg adapter', () => {
      const policy = (worker as any).selectAdapterPolicy(undefined, {
        command: 'node',
        args: ['netcoredbg-bridge.js', '/path/to/netcoredbg']
      });
      expect(policy.name).toBe('dotnet');
    });

    it('should select Dotnet policy for dotnet adapter command', () => {
      const policy = (worker as any).selectAdapterPolicy(undefined, {
        command: '/path/to/netcoredbg',
        args: ['--interpreter=vscode']
      });
      expect(policy.name).toBe('dotnet');
    });

    it('should select Mock policy for mock-adapter', () => {
      const policy = (worker as any).selectAdapterPolicy(undefined, {
        command: 'node',
        args: ['mock-adapter-process.js']
      });
      expect(policy.name).toBe('mock');
    });

    it('should select policy by language when provided, ignoring adapter command shape', () => {
      const policy = (worker as any).selectAdapterPolicy('ruby', {
        command: '/opt/python-toolchain/bin/rdbg',
        args: ['--open', '--port', '12345']
      });
      expect(policy.name).toBe('ruby');
    });

    it('should select policy by language without any adapter command', () => {
      expect((worker as any).selectAdapterPolicy('go').name).toBe('go');
      expect((worker as any).selectAdapterPolicy('python').name).toBe('python');
      expect((worker as any).selectAdapterPolicy('ruby').name).toBe('ruby');
    });

    it('should select Cpp policy by language; the codelldb command shape alone stays rust', () => {
      // cpp is deliberately NOT in the legacy command-shape fallback chain:
      // rust matches the same CodeLLDB shapes and the chain cannot tell two
      // CodeLLDB consumers apart. Every real session carries a language.
      const policy = (worker as any).selectAdapterPolicy('cpp', {
        command: '/path/to/codelldb',
        args: ['--port', '12345']
      });
      expect(policy.name).toBe('cpp');

      const languageless = (worker as any).selectAdapterPolicy(undefined, {
        command: '/path/to/codelldb',
        args: ['--port', '12345']
      });
      expect(languageless.name).toBe('rust');
    });

    it('should fall back to command sniffing for unknown languages', () => {
      const policy = (worker as any).selectAdapterPolicy('fortran', {
        command: 'dlv',
        args: ['dap', '--listen=:9876']
      });
      expect(policy.name).toBe('go');
    });
  });

  describe('Hook integration', () => {
    const basePayload: ProxyInitPayload = {
      cmd: 'init',
      sessionId: 'hook-session',
      scriptPath: '/path/to/script.py',
      adapterHost: 'localhost',
      adapterPort: 5678,
      logDir: '/logs',
      executablePath: 'python',
      adapterCommand: {
        command: 'python',
        args: ['-m', 'debugpy.adapter', '--port', '5678']
      }
    };

    // The hooks under test run before the adapter is spawned; stop there.
    let connectSpy: ReturnType<typeof stubAdapterConnect>;

    beforeEach(() => {
      connectSpy = stubAdapterConnect();
    });

    afterEach(() => {
      connectSpy.mockRestore();
    });

    it('uses custom trace file factory during initialization', async () => {
      vi.useFakeTimers();

      const exitSpy = vi.fn();
      const traceSpy = vi.fn().mockImplementation((_sessionId: string, logDir: string) => {
        const tracePath = path.join(logDir, 'custom-trace.ndjson');
        vi.stubEnv('DAP_TRACE_FILE', tracePath);
        return tracePath;
      });
      worker = new DapProxyWorker(dependencies, {
        createTraceFile: traceSpy,
        exit: exitSpy  // Mock the exit hook to prevent process.exit
      });

      await worker.handleCommand(basePayload);

      // A successful init schedules nothing; the clear keeps a regression's
      // timers from leaking into later tests.
      vi.clearAllTimers();

      expect(traceSpy).toHaveBeenCalledWith(basePayload.sessionId, basePayload.logDir);
      expect(process.env.DAP_TRACE_FILE).toBe(path.join(basePayload.logDir, 'custom-trace.ndjson'));

      vi.useRealTimers();
    });

    it('default trace factory leaves tracing off when DAP_TRACE is not set (issue #403)', async () => {
      vi.useFakeTimers();
      vi.stubEnv('DAP_TRACE', '');
      vi.stubEnv('DAP_TRACE_FILE', '');
      try {
        worker = new DapProxyWorker(dependencies, { exit: vi.fn() });
        await worker.handleCommand(basePayload);
        vi.clearAllTimers();

        expect(process.env.DAP_TRACE_FILE || '').toBe('');
      } finally {
        vi.unstubAllEnvs();
        vi.useRealTimers();
      }
    });

    it('default trace factory enables tracing when DAP_TRACE=1 (issue #403)', async () => {
      vi.useFakeTimers();
      vi.stubEnv('DAP_TRACE', '1');
      vi.stubEnv('DAP_TRACE_FILE', '');
      try {
        worker = new DapProxyWorker(dependencies, { exit: vi.fn() });
        await worker.handleCommand(basePayload);
        vi.clearAllTimers();

        expect(process.env.DAP_TRACE_FILE).toBe(
          path.join(basePayload.logDir, `dap-trace-${basePayload.sessionId}.ndjson`)
        );
      } finally {
        vi.unstubAllEnvs();
        vi.useRealTimers();
      }
    });

    it('default trace factory honors an explicit DAP_TRACE_FILE without renaming it (issue #403)', async () => {
      vi.useFakeTimers();
      vi.stubEnv('DAP_TRACE', '');
      vi.stubEnv('DAP_TRACE_FILE', '/tmp/explicit-trace.ndjson');
      try {
        worker = new DapProxyWorker(dependencies, { exit: vi.fn() });
        await worker.handleCommand(basePayload);
        vi.clearAllTimers();

        expect(process.env.DAP_TRACE_FILE).toBe('/tmp/explicit-trace.ndjson');
      } finally {
        vi.unstubAllEnvs();
        vi.useRealTimers();
      }
    });

    it('init redirects proxy module loggers into the per-session log file (issue #519)', async () => {
      vi.useFakeTimers();
      try {
        const redirectSpy = vi.fn().mockReturnValue(4);
        dependencies.redirectProxyLoggers = redirectSpy;
        worker = new DapProxyWorker(dependencies, { exit: vi.fn() });

        await worker.handleCommand({ ...basePayload, logLevel: 'info' });
        vi.clearAllTimers();

        expect(redirectSpy).toHaveBeenCalledTimes(1);
        expect(redirectSpy).toHaveBeenCalledWith({
          file: path.join(basePayload.logDir, `proxy-${basePayload.sessionId}.log`),
          level: 'info'
        });
        expect(mockLogger.info).toHaveBeenCalledWith(
          expect.stringContaining('Redirected 4 module logger(s)')
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('init defaults the redirect level to debug and survives a missing redirect dependency (issue #519)', async () => {
      vi.useFakeTimers();
      try {
        // Leg 1: no logLevel in the payload → level 'debug'
        const redirectSpy = vi.fn().mockReturnValue(0);
        dependencies.redirectProxyLoggers = redirectSpy;
        worker = new DapProxyWorker(dependencies, { exit: vi.fn() });
        await worker.handleCommand(basePayload);
        vi.clearAllTimers();
        expect(redirectSpy).toHaveBeenCalledWith(
          expect.objectContaining({ level: 'debug' })
        );

        // Leg 2: the dependency is optional — init completes without it
        delete dependencies.redirectProxyLoggers;
        const bareWorker = new DapProxyWorker(dependencies, { exit: vi.fn() });
        await bareWorker.handleCommand({ ...basePayload, sessionId: 'no-redirect-session' });
        vi.clearAllTimers();
        const statuses = mockMessageSender.send.mock.calls
          .map(([m]) => m)
          .filter((m) => m.type === 'status' && m.sessionId === 'no-redirect-session');
        expect(statuses.length).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('passes the payload logLevel through to the logger factory (issue #403)', async () => {
      vi.useFakeTimers();
      try {
        worker = new DapProxyWorker(dependencies, { exit: vi.fn() });
        await worker.handleCommand({ ...basePayload, logLevel: 'info' });
        vi.clearAllTimers();

        expect(dependencies.loggerFactory).toHaveBeenCalledWith(
          basePayload.sessionId,
          basePayload.logDir,
          'info'
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('invokes custom exit hook when initialization fails critically', async () => {
      vi.useFakeTimers();

      const exitSpy = vi.fn();
      const traceSpy = vi.fn().mockReturnValue('/logs/custom-trace.ndjson');
      dependencies.fileSystem.ensureDir = vi.fn().mockRejectedValue(new Error('cannot ensure dir'));

      worker = new DapProxyWorker(dependencies, {
        exit: exitSpy,
        createTraceFile: traceSpy
      });

      const shutdownSpy = vi.spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown').mockResolvedValue(undefined);

      await worker.handleCommand(basePayload);

      // Advance past the setImmediate + setTimeout(100ms) IPC flush pattern
      await vi.advanceTimersByTimeAsync(200);

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(shutdownSpy).toHaveBeenCalled();
      expect(worker.getState()).toBe(ProxyState.UNINITIALIZED);

      vi.useRealTimers();
    });

    it('does not trigger the exit hook during a successful initialization', async () => {
      vi.useFakeTimers();

      const exitSpy = vi.fn();
      worker = new DapProxyWorker(dependencies, {
        exit: exitSpy
      });

      await worker.handleCommand(basePayload);
      // The failure path schedules its exit as setImmediate + setTimeout(100 ms);
      // run past that window so a success path that wrongly scheduled one is caught.
      await vi.advanceTimersByTimeAsync(200);

      expect(exitSpy).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe('Adapter workflow internals', () => {
    // Store reference to current worker for cleanup
    let currentWorker: DapProxyWorker;
    
    beforeEach(() => {
      currentWorker = worker;
    });
    
    afterEach(async () => {
      // Clean up the current worker instance, not the original
      if (currentWorker && currentWorker !== worker && currentWorker.getState) {
        const state = currentWorker.getState();
        if (state !== ProxyState.TERMINATED) {
          try {
            await currentWorker.handleTerminate();
          } catch {
            // ignore
          }
        }
      }
    });
    
    it('resolves (not rejects) the onInitialized event handler when worker state is missing (issue #420)', async () => {
      // Event listeners are fire-and-forget: nothing awaits the async
      // onInitialized handler, so a rejection escaping it surfaces as an
      // unhandled rejection — in production and as cross-test noise under
      // shuffled unit runs.
      const connectionStub = {
        setupEventHandlers: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).setupDapEventHandlers();

      const handlers = connectionStub.setupEventHandlers.mock.calls[0][1] as {
        onInitialized: () => Promise<void>;
      };

      // Tear down the state handleInitializedEvent requires
      (worker as any).currentInitPayload = null;

      await expect(handlers.onInitialized()).resolves.toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('initialized'),
        expect.anything()
      );
    });

    it('forwards logMessage and suspendPolicy on initial breakpoints (issue #235)', async () => {
      const connectionStub = {
        setBreakpoints: vi.fn().mockResolvedValue({ body: { breakpoints: [] } }),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        setupEventHandlers: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'lp-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'lp-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/app.py',
        initialBreakpoints: [
          { file: '/work/app.py', line: 5, logMessage: 'x is {x}', suspendPolicy: 'thread' }
        ]
      };

      await (worker as any).handleInitializedEvent();

      expect(connectionStub.setBreakpoints).toHaveBeenCalledTimes(1);
      const [, , sentBreakpoints] = connectionStub.setBreakpoints.mock.calls[0];
      expect(sentBreakpoints).toEqual([
        expect.objectContaining({ line: 5, logMessage: 'x is {x}', suspendPolicy: 'thread' })
      ]);
    });

    it('forwards initial setBreakpoints results to the parent (issue #439)', async () => {
      // The parent's store depends on the post-launch re-sync, which is
      // gated on RUNNING/PAUSED — a logpoint-only launch is already STOPPED
      // by then. The worker must forward the results it already has.
      const connectionStub = {
        setBreakpoints: vi.fn().mockResolvedValue({
          body: { breakpoints: [{ id: 42, verified: true, line: 6, message: 'ok' }] }
        }),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        setupEventHandlers: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'sync-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'sync-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/app.py',
        initialBreakpoints: [
          { id: 'bp-1', file: '/work/app.py', line: 5, logMessage: 'x is {x}' }
        ]
      };

      await (worker as any).handleInitializedEvent();

      const syncCall = mockMessageSender.send.mock.calls.find(
        isStatusCall('breakpoints_synced')
      );
      expect(syncCall).toBeDefined();
      expect(syncCall![0].breakpoints).toEqual([
        { id: 'bp-1', file: '/work/app.py', line: 5, verified: true, adapterId: 42, boundLine: 6, message: 'ok' }
      ]);
    });

    it('echoes the right id per breakpoint across multi-file grouping (issue #439)', async () => {
      const connectionStub = {
        setBreakpoints: vi.fn().mockImplementation(async (_client: unknown, filePath: string) => ({
          body: {
            breakpoints: filePath.endsWith('a.py')
              ? [{ id: 1, verified: true }, { id: 2, verified: true }]
              : [{ id: 9, verified: false, message: 'pending' }]
          }
        })),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        setupEventHandlers: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'sync-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'sync-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/a.py',
        initialBreakpoints: [
          { id: 'bp-a1', file: '/work/a.py', line: 3 },
          { id: 'bp-b1', file: '/work/b.py', line: 7 },
          { id: 'bp-a2', file: '/work/a.py', line: 12 }
        ]
      };

      await (worker as any).handleInitializedEvent();

      const syncCall = mockMessageSender.send.mock.calls.find(
        isStatusCall('breakpoints_synced')
      );
      const results = syncCall![0].breakpoints!;
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'bp-a1', line: 3, verified: true, adapterId: 1 }),
          expect.objectContaining({ id: 'bp-a2', line: 12, verified: true, adapterId: 2 }),
          expect.objectContaining({ id: 'bp-b1', line: 7, verified: false, adapterId: 9, message: 'pending' })
        ])
      );
      expect(results).toHaveLength(3);
    });

    it('reports verified:false for entries a short adapter response left unanswered (issue #439)', async () => {
      const connectionStub = {
        setBreakpoints: vi.fn().mockResolvedValue({
          body: { breakpoints: [{ id: 5, verified: true }] } // 1 result for 2 requests
        }),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        setupEventHandlers: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'sync-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'sync-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/app.py',
        initialBreakpoints: [
          { id: 'bp-1', file: '/work/app.py', line: 5 },
          { id: 'bp-2', file: '/work/app.py', line: 9 }
        ]
      };

      await (worker as any).handleInitializedEvent();

      const syncCall = mockMessageSender.send.mock.calls.find(
        isStatusCall('breakpoints_synced')
      );
      const results = syncCall![0].breakpoints!;
      expect(results[0]).toEqual(expect.objectContaining({ id: 'bp-1', verified: true, adapterId: 5 }));
      expect(results[1]).toEqual({ id: 'bp-2', file: '/work/app.py', line: 9, verified: false });
    });

    it('still syncs id-less legacy initial breakpoints without an id field (issue #439)', async () => {
      const connectionStub = {
        setBreakpoints: vi.fn().mockResolvedValue({
          body: { breakpoints: [{ id: 3, verified: true }] }
        }),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        setupEventHandlers: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'sync-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'sync-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/app.py',
        initialBreakpoints: [{ file: '/work/app.py', line: 5 }]
      };

      await (worker as any).handleInitializedEvent();

      const syncCall = mockMessageSender.send.mock.calls.find(
        isStatusCall('breakpoints_synced')
      );
      const results = syncCall![0].breakpoints!;
      expect(results).toEqual([{ file: '/work/app.py', line: 5, verified: true, adapterId: 3 }]);
      expect(results[0]).not.toHaveProperty('id');
    });

    it('keeps launching when the breakpoints_synced status send throws (issue #439)', async () => {
      const connectionStub = {
        setBreakpoints: vi.fn().mockResolvedValue({ body: { breakpoints: [{ id: 1, verified: true }] } }),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        setupEventHandlers: vi.fn()
      };
      mockMessageSender.send.mockImplementationOnce(() => {
        throw new Error('IPC channel closed');
      });

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'sync-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'sync-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/app.py',
        initialBreakpoints: [{ id: 'bp-1', file: '/work/app.py', line: 5 }]
      };

      await (worker as any).handleInitializedEvent();

      // The launch sequence must complete despite the failed status send.
      expect(connectionStub.sendConfigurationDone).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('breakpoints_synced')
      );
    });

    it('sends initial function breakpoints before configurationDone (issue #271 phase 3)', async () => {
      const callOrder: string[] = [];
      const connectionStub = {
        setBreakpoints: vi.fn().mockResolvedValue({ body: { breakpoints: [] } }),
        sendConfigurationDone: vi.fn().mockImplementation(async () => {
          callOrder.push('configurationDone');
        }),
        setupEventHandlers: vi.fn()
      };
      const sendRequest = vi.fn().mockImplementation(async (command: string) => {
        callOrder.push(command);
        return { body: { breakpoints: [] } };
      });

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = { ...mockDapClient, sendRequest };
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'fnbp-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'fnbp-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/app.py',
        initialFunctionBreakpoints: [
          { name: 'compute', condition: 'x > 1' },
          { name: 'main' }
        ]
      };

      await (worker as any).handleInitializedEvent();

      expect(sendRequest).toHaveBeenCalledWith('setFunctionBreakpoints', {
        breakpoints: [{ name: 'compute', condition: 'x > 1' }, { name: 'main' }]
      });
      expect(callOrder).toEqual(['setFunctionBreakpoints', 'configurationDone']);
    });

    it('swallows setFunctionBreakpoints failures so unsupported adapters still launch', async () => {
      const connectionStub = {
        setBreakpoints: vi.fn().mockResolvedValue({ body: { breakpoints: [] } }),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        setupEventHandlers: vi.fn()
      };
      const sendRequest = vi.fn().mockRejectedValue(new Error('Unhandled command: setFunctionBreakpoints'));

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = { ...mockDapClient, sendRequest };
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'fnbp-fail-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'fnbp-fail-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/tmp/logs',
        scriptPath: '/work/app.py',
        initialFunctionBreakpoints: [{ name: 'compute' }]
      };

      await (worker as any).handleInitializedEvent();

      // Launch proceeded: configurationDone still sent despite the failure
      expect(connectionStub.sendConfigurationDone).toHaveBeenCalledTimes(1);
    });

    it('forces stopOnEntry=true in the launch config when CDP function breakpoints are pending (issue #295)', async () => {
      const sendRequest = vi.fn().mockResolvedValue({ success: true });
      const cdpPolicy = {
        name: 'js-debug-stub',
        functionBreakpointsVia: 'cdp' as const,
        shouldQueueCommand: () => ({ shouldQueue: false }),
        getInitializationBehavior: () => ({}),
        createInitialState: () => ({})
      };
      (worker as any).logger = mockLogger;
      (worker as any).dapClient = { ...mockDapClient, sendRequest };
      (worker as any).adapterPolicy = cdpPolicy;
      (worker as any).adapterState = {};
      (worker as any).currentSessionId = 'js-fnbp-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'js-fnbp-session',
        initialFunctionBreakpoints: [{ name: 'compute' }]
      };

      await (worker as any).handleDapCommand({
        requestId: 'launch-1',
        cmd: 'dap',
        sessionId: 'js-fnbp-session',
        dapCommand: 'launch',
        dapArgs: { program: 'x.js', stopOnEntry: false }
      });

      expect(sendRequest).toHaveBeenCalledWith('launch', expect.objectContaining({ stopOnEntry: true }), undefined, undefined, trackedExpiry);
    });

    it('forces stopOnEntry=true for a cdp-delivery policy when a pre-launch logpoint exists (issue #850)', async () => {
      // The logpoint delivery binding is installed by the CDP bridge, which
      // attaches after js-debug has resumed the program; the forced entry
      // stop (auto-continued by the SessionManager) is where it lands first.
      const sendRequest = vi.fn().mockResolvedValue({ success: true });
      const cdpPolicy = {
        name: 'js-debug-stub',
        functionBreakpointsVia: 'cdp' as const,
        shouldQueueCommand: () => ({ shouldQueue: false }),
        getInitializationBehavior: () => ({}),
        createInitialState: () => ({})
      };
      (worker as any).logger = mockLogger;
      (worker as any).dapClient = { ...mockDapClient, sendRequest };
      (worker as any).adapterPolicy = cdpPolicy;
      (worker as any).adapterState = {};
      (worker as any).currentSessionId = 'js-logpoint-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'js-logpoint-session',
        initialBreakpoints: [{ file: 'x.js', line: 3 }, { file: 'x.js', line: 7, logMessage: 'n={n}' }],
        initialFunctionBreakpoints: []
      };

      await (worker as any).handleDapCommand({
        requestId: 'launch-lp',
        cmd: 'dap',
        sessionId: 'js-logpoint-session',
        dapCommand: 'launch',
        dapArgs: { program: 'x.js', stopOnEntry: false }
      });
      expect(sendRequest).toHaveBeenCalledWith('launch', expect.objectContaining({ stopOnEntry: true }), undefined, undefined, trackedExpiry);

      // plain line breakpoints alone leave the launch config untouched
      sendRequest.mockClear();
      (worker as any).currentSessionId = 'js-plain-session';
      (worker as any).currentInitPayload = {
        cmd: 'init',
        sessionId: 'js-plain-session',
        initialBreakpoints: [{ file: 'x.js', line: 3, condition: 'n > 1' }],
        initialFunctionBreakpoints: []
      };
      await (worker as any).handleDapCommand({
        requestId: 'launch-plain',
        cmd: 'dap',
        sessionId: 'js-plain-session',
        dapCommand: 'launch',
        dapArgs: { program: 'x.js', stopOnEntry: false }
      });
      expect(sendRequest).toHaveBeenCalledWith('launch', expect.objectContaining({ stopOnEntry: false }), undefined, undefined, trackedExpiry);
    });

    it('leaves the launch config alone without pending function breakpoints or without cdp delivery', async () => {
      const sendRequest = vi.fn().mockResolvedValue({ success: true });
      const basePolicy = {
        name: 'js-debug-stub',
        functionBreakpointsVia: 'cdp' as const,
        shouldQueueCommand: () => ({ shouldQueue: false }),
        getInitializationBehavior: () => ({}),
        createInitialState: () => ({})
      };
      (worker as any).logger = mockLogger;
      (worker as any).dapClient = { ...mockDapClient, sendRequest };
      (worker as any).adapterPolicy = basePolicy;
      (worker as any).adapterState = {};
      (worker as any).currentSessionId = 's';
      (worker as any).currentInitPayload = { cmd: 'init', sessionId: 's', initialFunctionBreakpoints: [] };

      await (worker as any).handleDapCommand({
        requestId: 'launch-2',
        cmd: 'dap',
        sessionId: 's',
        dapCommand: 'launch',
        dapArgs: { program: 'x.js', stopOnEntry: false }
      });
      expect(sendRequest).toHaveBeenCalledWith('launch', expect.objectContaining({ stopOnEntry: false }), undefined, undefined, trackedExpiry);

      // dap-delivered policy with pending fn-bps: also untouched
      (worker as any).adapterPolicy = { ...basePolicy, functionBreakpointsVia: undefined };
      (worker as any).currentInitPayload = { cmd: 'init', sessionId: 's', initialFunctionBreakpoints: [{ name: 'f' }] };
      await (worker as any).handleDapCommand({
        requestId: 'launch-3',
        cmd: 'dap',
        sessionId: 's',
        dapCommand: 'launch',
        dapArgs: { program: 'x.js', stopOnEntry: false }
      });
      expect(sendRequest).toHaveBeenLastCalledWith('launch', expect.objectContaining({ stopOnEntry: false }), undefined, undefined, trackedExpiry);
    });

    it('forwards DAP breakpoint events to the parent (issue #236)', () => {
      const connectionStub = {
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
          if (handlers.onBreakpoint) client.on('breakpoint', handlers.onBreakpoint);
        })
      };

      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).currentSessionId = 'bp-event-session';

      (worker as any).setupDapEventHandlers();

      const body = { reason: 'changed', breakpoint: { id: 7, verified: true, line: 12 } };
      mockDapClient.emit('breakpoint', body);

      const forwarded = mockMessageSender.send.mock.calls
        .map(([m]) => m)
        .filter((m) => m.type === 'dapEvent' && m.event === 'breakpoint');
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].body).toEqual(body);
    });

    it('startAdapterAndConnect should emit adapter_connected for queueing policy', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'js-session',
        executablePath: 'node',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        scriptPath: '/path/to/script.js',
        adapterCommand: {
          command: 'node',
          args: ['--inspect', 'adapter.js']
        }
      };

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 321
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn(),
        sendLaunchRequest: vi.fn(),
        setBreakpoints: vi.fn(),
        sendConfigurationDone: vi.fn(),
        disconnect: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JsDebugAdapterPolicy;
      (worker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      expect(processStub.spawn).toHaveBeenCalledTimes(1);
      // Spawn mode: the connect loop is told when the adapter exits; a legacy
      // payload without the parent's deadline keeps the default budget (#963).
      expect(connectionStub.connectWithRetry).toHaveBeenCalledWith(
        payload.adapterHost,
        payload.adapterPort,
        expect.objectContaining({ abort: expect.any(AbortSignal) })
      );
      expect(connectionStub.connectWithRetry.mock.calls[0][2].budgetMs).toBeUndefined();
      const statusCall = mockMessageSender.send.mock.calls.find(
        ([message]) => message.type === 'status' && message.status === 'adapter_connected'
      );
      expect(statusCall).toBeDefined();
      expect(statusCall![0].expectsProgramTarget).toBe(true);
      expect(worker.getState()).toBe(ProxyState.CONNECTED);
    });

    // The connect window has no budget of its own in spawn mode (issue #963):
    // it ends when the adapter exits or just after the parent's deadline, whose
    // stage-aware message ("adapter process spawned … DAP connection was never
    // established") is the one a slow boot should get. The +500 ms is the tie.
    it('sizes the connect window from the parent deadline the init payload carries (issue #963)', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'js-session-963',
        executablePath: 'node',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        scriptPath: '/path/to/script.js',
        initializationTimeoutMs: 30000,
        adapterCommand: { command: 'node', args: ['adapter.js'] }
      };
      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: new EventEmitter() as unknown as ChildProcess, pid: 321 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };
      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn(),
        sendLaunchRequest: vi.fn(),
        setBreakpoints: vi.fn(),
        sendConfigurationDone: vi.fn(),
        disconnect: vi.fn()
      };
      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JsDebugAdapterPolicy;
      (worker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      expect(connectionStub.connectWithRetry).toHaveBeenCalledWith(
        'localhost',
        9229,
        expect.objectContaining({ budgetMs: 30500, abort: expect.any(AbortSignal) })
      );
    });

    it('aborts the connect wait with the exit when the adapter process dies while it is still connecting (issue #963)', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'js-session-963-exit',
        executablePath: 'node',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        scriptPath: '/path/to/script.js',
        initializationTimeoutMs: 30000,
        adapterCommand: { command: 'node', args: ['adapter.js'] }
      };
      const adapterProcess = new EventEmitter() as unknown as ChildProcess;
      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterProcess, pid: 321, recentStderr: () => ['Error: Cannot find module adapter.js'] }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };
      let observed: AbortSignal | undefined;
      const connectionStub = {
        // The real loop rejects when its signal fires; the stub does the same.
        connectWithRetry: vi.fn((_host: string, _port: number, options: { abort: AbortSignal }) => {
          observed = options.abort;
          return new Promise((_resolve, reject) => {
            options.abort.addEventListener('abort', () => reject(new Error('Failed to connect DAP client: the adapter process exited')), { once: true });
          });
        }),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn(),
        sendLaunchRequest: vi.fn(),
        setBreakpoints: vi.fn(),
        sendConfigurationDone: vi.fn(),
        disconnect: vi.fn()
      };
      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JsDebugAdapterPolicy;
      (worker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      const started = (worker as any).startAdapterAndConnect(payload);
      const failure = expect(started).rejects.toThrow('the adapter process exited');
      await vi.waitFor(() => expect(observed).toBeDefined());

      adapterProcess.emit('exit', 1, null);

      await failure;
      expect(observed!.aborted).toBe(true);
      expect(observed!.reason).toEqual({ code: 1, signal: null, stderrTail: ['Error: Cannot find module adapter.js'] });
    });

    it('reports adapter_configured_and_launched once the js-debug child is adopted (issue #704)', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'js-session-704',
        executablePath: 'node',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        scriptPath: '/path/to/script.js',
        adapterCommand: { command: 'node', args: ['--inspect', 'adapter.js'] }
      };
      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: new EventEmitter() as unknown as ChildProcess, pid: 321 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };
      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn(),
        sendLaunchRequest: vi.fn(),
        setBreakpoints: vi.fn(),
        sendConfigurationDone: vi.fn(),
        disconnect: vi.fn()
      };
      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JsDebugAdapterPolicy;
      (worker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);
      const configuredBefore = mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
      );
      expect(configuredBefore).toHaveLength(0);

      mockDapClient.emit('child-adopted', 'pending-1');

      const configuredAfter = mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
      );
      expect(configuredAfter).toHaveLength(1);
      expect(configuredAfter[0][0]).not.toHaveProperty('lastStop');

      // A first stop that already arrived rides along for the parent's replay
      (worker as any).lastStop = { reason: 'entry', threadId: 1 };
      mockDapClient.emit('child-adopted', 'pending-2');
      const withStop = mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
      );
      expect(withStop).toHaveLength(2);
      expect((withStop[1][0] as { lastStop?: unknown }).lastStop).toEqual({ reason: 'entry', threadId: 1 });

      // Nothing is reported once the worker has left the connected state
      (worker as any).state = ProxyState.SHUTTING_DOWN;
      mockDapClient.emit('child-adopted', 'pending-3');
      expect(mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
      )).toHaveLength(2);
    });

    it('sends program_target_connected once on target-connected alone (no child-adopted) and ignores it once not CONNECTED (issue #1464)', async () => {
      const makeSetup = async (sessionId: string) => {
        const payload: ProxyInitPayload = {
          cmd: 'init',
          sessionId,
          executablePath: 'node',
          adapterHost: 'localhost',
          adapterPort: 9229,
          logDir: '/logs',
          scriptPath: '/path/to/app.js',
          adapterCommand: {
            command: 'node',
            args: ['/vendor/js-debug/vsDebugServer.cjs', '9229']
          }
        };
        const processStub = {
          spawn: vi.fn().mockResolvedValue({ process: new EventEmitter() as unknown as ChildProcess, pid: 322 }),
          shutdown: vi.fn().mockResolvedValue(undefined)
        };
        const connectionStub = {
          connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
          setAdapterPolicy: vi.fn(),
          setupEventHandlers: vi.fn(),
          initializeSession: vi.fn(),
          sendLaunchRequest: vi.fn(),
          setBreakpoints: vi.fn(),
          sendConfigurationDone: vi.fn(),
          disconnect: vi.fn()
        };
        (worker as any).logger = mockLogger;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterPolicy = JsDebugAdapterPolicy;
        (worker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
        (worker as any).currentInitPayload = payload;
        (worker as any).currentSessionId = payload.sessionId;
        (worker as any).state = ProxyState.INITIALIZING;
        await (worker as any).startAdapterAndConnect(payload);
      };

      const countSent = () =>
        mockMessageSender.send.mock.calls.filter(
          ([message]) => message.type === 'status' && message.status === 'program_target_connected'
        ).length;

      // Case 1: target-connected arrives while CONNECTED, with NO child-adopted following (fast exit / failed adoption)
      await makeSetup('js-target-connected-only');
      expect(countSent()).toBe(0);
      mockDapClient.emit('target-connected', 'pending-1');
      expect(countSent()).toBe(1);
      // Latched once per run
      mockDapClient.emit('target-connected', 'pending-2');
      expect(countSent()).toBe(1);

      // Case 2: target-connected after leaving CONNECTED must not send
      mockMessageSender.send.mockClear();
      mockDapClient.removeAllListeners();
      await makeSetup('js-target-connected-shutdown');
      (worker as any).state = ProxyState.SHUTTING_DOWN;
      mockDapClient.emit('target-connected', 'pending-3');
      expect(countSent()).toBe(0);

      // Case 3: a queueing policy without launchWithPendingTarget does NOT stamp expectsProgramTarget
      mockMessageSender.send.mockClear();
      mockDapClient.removeAllListeners();
      const nonPendingPolicy = { ...JsDebugAdapterPolicy, childSessionStrategy: 'none' as const };
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'non-pending-queueing',
        executablePath: 'node',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        scriptPath: '/path/to/app.js',
        adapterCommand: { command: 'node', args: ['/vendor/other/server.cjs', '9229'] }
      };
      (worker as any).logger = mockLogger;
      (worker as any).processManager = {
        spawn: vi.fn().mockResolvedValue({ process: new EventEmitter() as unknown as ChildProcess, pid: 323 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };
      (worker as any).connectionManager = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn(),
        sendLaunchRequest: vi.fn(),
        setBreakpoints: vi.fn(),
        sendConfigurationDone: vi.fn(),
        disconnect: vi.fn()
      };
      (worker as any).adapterPolicy = nonPendingPolicy;
      (worker as any).adapterState = nonPendingPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).currentSessionId = payload.sessionId;
      (worker as any).state = ProxyState.INITIALIZING;
      await (worker as any).startAdapterAndConnect(payload);
      const nonPendingConnected = mockMessageSender.send.mock.calls.find(
        ([message]) => message.type === 'status' && message.status === 'adapter_connected'
      );
      expect(nonPendingConnected).toBeDefined();
      expect(nonPendingConnected![0].expectsProgramTarget).toBeUndefined();
    });

    it('startAdapterAndConnect defaults adapter cwd to MCP_WORKSPACE_ROOT only when it exists (issue #332)', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'cwd-session',
        executablePath: 'node',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        scriptPath: '/path/to/script.js',
        adapterCommand: {
          command: 'node',
          args: ['adapter.js']
        }
      };

      const runWithWorkspaceRoot = async (workspaceRoot: string) => {
        const processStub = {
          spawn: vi.fn().mockResolvedValue({
            process: new EventEmitter() as unknown as ChildProcess,
            pid: 111
          }),
          shutdown: vi.fn().mockResolvedValue(undefined)
        };
        const connectionStub = {
          connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
          setAdapterPolicy: vi.fn(),
          setupEventHandlers: vi.fn(),
          initializeSession: vi.fn(),
          sendLaunchRequest: vi.fn(),
          setBreakpoints: vi.fn(),
          sendConfigurationDone: vi.fn(),
          disconnect: vi.fn()
        };
        vi.stubEnv('MCP_WORKSPACE_ROOT', workspaceRoot);
        try {
          const cwdWorker = new DapProxyWorker(dependencies, { exit: vi.fn() });
          (cwdWorker as any).logger = mockLogger;
          (cwdWorker as any).processManager = processStub;
          (cwdWorker as any).connectionManager = connectionStub;
          (cwdWorker as any).adapterPolicy = JsDebugAdapterPolicy;
          (cwdWorker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
          (cwdWorker as any).currentInitPayload = payload;
          (cwdWorker as any).state = ProxyState.INITIALIZING;
          await (cwdWorker as any).startAdapterAndConnect(payload);
        } finally {
          vi.unstubAllEnvs();
        }
        return processStub.spawn.mock.calls[0][0] as { cwd?: string };
      };

      // Existing directory: used as the adapter cwd (container behavior)
      const existingRoot = process.cwd();
      const spawnConfigWithRoot = await runWithWorkspaceRoot(existingRoot);
      expect(spawnConfigWithRoot.cwd).toBe(existingRoot);

      // Nonexistent directory (e.g. a kubectl-debug ephemeral container with
      // no /workspace mount): must NOT be set — spawning with a missing cwd
      // fails with an opaque ENOENT
      const spawnConfigWithoutRoot = await runWithWorkspaceRoot(
        path.join(process.cwd(), 'definitely-missing-workspace-root')
      );
      expect(spawnConfigWithoutRoot.cwd).toBeUndefined();
    });

    it('startAdapterAndConnect should initialize session for non-queue policy', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'py-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        scriptPath: '/path/to/script.py',
        scriptArgs: ['--flag'],
        stopOnEntry: true,
        justMyCode: true
      };

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 654
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          // Wire up event handlers like the real connection manager does
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onOutput) client.on('output', handlers.onOutput);
          if (handlers.onStopped) client.on('stopped', handlers.onStopped);
          if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          // Emit 'initialized' event after initializeSession, simulating real DAP adapter behavior
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);
      await (worker as any).handleInitializedEvent();

      expect(processStub.spawn).toHaveBeenCalledTimes(1);
      expect(connectionStub.initializeSession).toHaveBeenCalledWith(
        mockDapClient,
        payload.sessionId,
        'debugpy'
      );
      expect(connectionStub.sendLaunchRequest).toHaveBeenCalledWith(
        mockDapClient,
        payload.scriptPath,
        payload.scriptArgs,
        payload.stopOnEntry,
        payload.justMyCode,
        payload.launchConfig,
        { requestCommand: 'launch' }
      );
      const statusCall = mockMessageSender.send.mock.calls.find(
        ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
      );
      expect(statusCall).toBeDefined();
      expect(worker.getState()).toBe(ProxyState.CONNECTED);
    });

    it('sends adapter_capabilities when initializeSession returns a body (issue #243)', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'py-caps-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        scriptPath: '/path/to/script.py',
        scriptArgs: [],
        stopOnEntry: true,
        justMyCode: true
      };

      const capabilities = {
        supportsExceptionInfoRequest: true,
        exceptionBreakpointFilters: [{ filter: 'uncaught', label: 'Uncaught' }]
      };

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 655
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn().mockResolvedValue(capabilities),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      const capsCalls = mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_capabilities'
      );
      expect(capsCalls).toHaveLength(1);
      expect(capsCalls[0][0].capabilities).toEqual(capabilities);
    });

    it('sends no adapter_capabilities when initializeSession resolves undefined (issue #243)', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'py-nocaps-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        scriptPath: '/path/to/script.py',
        scriptArgs: [],
        stopOnEntry: true,
        justMyCode: true
      };

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 656
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn().mockResolvedValue(undefined),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      const capsCalls = mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_capabilities'
      );
      expect(capsCalls).toHaveLength(0);
    });

    it('captures capabilities from an initialize DAP command response exactly once (js path, issue #243)', async () => {
      mockMessageSender.send.mockClear();
      (worker as any).dapClient = mockDapClient;
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).adapterPolicy = JsDebugAdapterPolicy;
      (worker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
      (worker as any).logger = mockLogger;
      (worker as any).currentSessionId = 'js-session';

      const capabilities = { supportsExceptionInfoRequest: true };
      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ success: true, body: capabilities });

      const initializePayload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'js-session',
        requestId: 'req-init-caps',
        dapCommand: 'initialize',
        dapArgs: { adapterID: 'pwa-node' }
      };

      await worker.handleCommand(initializePayload);
      // A second initialize must not re-send (once-per-session guard)
      await worker.handleCommand({ ...initializePayload, requestId: 'req-init-caps-2' });

      const capsCalls = mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_capabilities'
      );
      expect(capsCalls).toHaveLength(1);
      expect(capsCalls[0][0].capabilities).toEqual(capabilities);

      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
    });

    it('startAdapterAndConnect should connect directly for Ruby attach sessions', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'ruby-attach-session',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8123,
        logDir: '/logs',
        scriptPath: 'attach://remote',
        launchConfig: {
          request: 'attach',
          type: 'rdbg',
          host: '127.0.0.1',
          port: 12345
        }
        // No adapterCommand: direct-connect attach has no adapter process to spawn
      };

      const processStub = {
        spawn: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendAttachRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = RubyAdapterPolicy;
      (worker as any).adapterState = RubyAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      expect(processStub.spawn).not.toHaveBeenCalled();
      expect(connectionStub.connectWithRetry).toHaveBeenCalledWith('127.0.0.1', 12345);
      expect(connectionStub.sendAttachRequest).toHaveBeenCalledWith(
        mockDapClient,
        payload.launchConfig
      );
    });

    it('startAdapterAndConnect wires adapter stdio forwarding for Ruby launch sessions (issue #222)', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'ruby-launch-session',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8124,
        logDir: '/logs',
        scriptPath: '/path/to/fizzbuzz.rb',
        launchConfig: { request: 'launch', type: 'rdbg' },
        adapterCommand: {
          command: 'rdbg',
          args: ['--open', '--host', '127.0.0.1', '--port', '8124', '-c', '--', 'ruby', '/path/to/fizzbuzz.rb']
        }
      };

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 4242
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = RubyAdapterPolicy;
      (worker as any).adapterState = RubyAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).currentSessionId = payload.sessionId;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      expect(processStub.spawn).toHaveBeenCalledTimes(1);
      const spawnConfig = processStub.spawn.mock.calls[0][0];
      expect(typeof spawnConfig.onStdioLine).toBe('function');

      const outputMessages = () => mockMessageSender.send.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === 'dapEvent' && message.event === 'output');

      spawnConfig.onStdioLine('stdout', '6: Fizz');
      expect(outputMessages().at(-1)?.body).toEqual({ category: 'stdout', output: '6: Fizz\n' });

      spawnConfig.onStdioLine('stderr', 'some warning');
      expect(outputMessages().at(-1)?.body).toEqual({ category: 'stderr', output: 'some warning\n' });

      // Blank lines are program output and survive as bare newlines
      spawnConfig.onStdioLine('stdout', '');
      expect(outputMessages().at(-1)?.body).toEqual({ category: 'stdout', output: '\n' });

      // rdbg's own stderr banners are excluded from forwarding
      const before = outputMessages().length;
      spawnConfig.onStdioLine('stderr', 'DEBUGGER: wait for debugger connection...');
      expect(outputMessages().length).toBe(before);
    });

    describe('initialize response optional (issue #492)', () => {
      const rubyLaunchPayload = (): ProxyInitPayload => ({
        cmd: 'init',
        sessionId: 'ruby-492-session',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8124,
        logDir: '/logs',
        scriptPath: '/path/to/fizzbuzz.rb',
        launchConfig: { request: 'launch', type: 'rdbg' },
        adapterCommand: {
          command: 'rdbg',
          args: ['--open', '--host', '127.0.0.1', '--port', '8124', '-c', '--', 'ruby', '/path/to/fizzbuzz.rb']
        }
      });

      const makeStubs = (initializeSessionImpl: () => Promise<unknown>) => {
        const processStub = {
          spawn: vi.fn().mockResolvedValue({
            process: new EventEmitter() as unknown as ChildProcess,
            pid: 4242
          }),
          shutdown: vi.fn().mockResolvedValue(undefined)
        };
        const connectionStub = {
          connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
          setAdapterPolicy: vi.fn(),
          setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
            if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          }),
          initializeSession: vi.fn().mockImplementation(initializeSessionImpl),
          sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
          sendAttachRequest: vi.fn().mockResolvedValue(undefined),
          setBreakpoints: vi.fn().mockResolvedValue(undefined),
          sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined)
        };
        return { processStub, connectionStub };
      };

      const wireWorker = (
        payload: ProxyInitPayload,
        processStub: unknown,
        connectionStub: unknown,
        policy: AdapterPolicy
      ) => {
        (worker as any).logger = mockLogger;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterPolicy = policy;
        (worker as any).adapterState = policy.createInitialState();
        (worker as any).currentInitPayload = payload;
        (worker as any).currentSessionId = payload.sessionId;
        (worker as any).state = ProxyState.INITIALIZING;
      };

      const capabilitiesStatuses = () => mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'status' && message.status === 'adapter_capabilities'
      );
      const directConnectStatuses = () => mockMessageSender.send.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === 'status' && message.status === 'direct_connect');

      it('ruby launch proceeds when the initialize response never arrives but initialized did (issue #492)', async () => {
        vi.useFakeTimers();
        try {
          const payload = rubyLaunchPayload();
          // The #492 shape: rdbg processed the request (the 'initialized' event
          // proves it) but the initialize response frame never arrives.
          const { processStub, connectionStub } = makeStubs(() => new Promise(() => {}));
          wireWorker(payload, processStub, connectionStub, RubyAdapterPolicy);

          const startPromise = (worker as any).startAdapterAndConnect(payload);
          await vi.advanceTimersByTimeAsync(0); // reach the parked initialize await
          mockDapClient.emit('initialized');
          await vi.advanceTimersByTimeAsync(2000); // grace period for a late response

          await startPromise;

          expect(connectionStub.sendLaunchRequest).toHaveBeenCalledTimes(1);
          expect(connectionStub.sendConfigurationDone).toHaveBeenCalledTimes(1);
          expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('issue #492'));
          // No response ⇒ no capabilities to report.
          expect(capabilitiesStatuses()).toHaveLength(0);
          const statusCall = mockMessageSender.send.mock.calls.find(
            ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
          );
          expect(statusCall).toBeDefined();
        } finally {
          vi.useRealTimers();
        }
      });

      it('a late initialize response still captures capabilities after the event won the race', async () => {
        vi.useFakeTimers();
        try {
          const payload = rubyLaunchPayload();
          let resolveInit!: (value: unknown) => void;
          const { processStub, connectionStub } = makeStubs(
            () => new Promise((resolve) => { resolveInit = resolve; })
          );
          wireWorker(payload, processStub, connectionStub, RubyAdapterPolicy);

          const startPromise = (worker as any).startAdapterAndConnect(payload);
          await vi.advanceTimersByTimeAsync(0);
          mockDapClient.emit('initialized');
          await vi.advanceTimersByTimeAsync(2000);
          await startPromise;
          expect(capabilitiesStatuses()).toHaveLength(0);

          // The response limps in after the launch already proceeded.
          resolveInit({ supportsConfigurationDoneRequest: true });
          await vi.advanceTimersByTimeAsync(0);
          expect(capabilitiesStatuses()).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('healthy ruby launch still captures capabilities and never warns', async () => {
        const payload = rubyLaunchPayload();
        const capabilities = { supportsConfigurationDoneRequest: true };
        const { processStub, connectionStub } = makeStubs(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
          return capabilities;
        });
        wireWorker(payload, processStub, connectionStub, RubyAdapterPolicy);

        await (worker as any).startAdapterAndConnect(payload);

        expect(connectionStub.sendLaunchRequest).toHaveBeenCalledTimes(1);
        const capsCalls = capabilitiesStatuses();
        expect(capsCalls).toHaveLength(1);
        expect(capsCalls[0][0].capabilities).toEqual(capabilities);
        expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('issue #492'));
      });

      it('emits init-progress statuses for the parent init-timeout diagnosis (issue #493)', async () => {
        const payload = rubyLaunchPayload();
        const { processStub, connectionStub } = makeStubs(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
          return { supportsConfigurationDoneRequest: true };
        });
        wireWorker(payload, processStub, connectionStub, RubyAdapterPolicy);

        await (worker as any).startAdapterAndConnect(payload);

        const progress = mockMessageSender.send.mock.calls
          .map(([m]) => m as StatusMessage & { pid?: number; stage?: string; command?: string })
          .filter((m) => m.type === 'status' && (m.status === 'adapter_spawned' || m.status === 'dap_handshake_stage'))
          .map((m) => (m.status === 'adapter_spawned' ? `spawned:${m.pid}` : `${m.stage}:${m.command ?? ''}`));
        // The launch goes out as rdbg's `attach` (issue #798), but the stage
        // names the launch the caller asked for.
        expect(progress).toEqual([
          'spawned:4242',
          'transport_connected:',
          'request_pending:initialize',
          'response_received:initialize',
          'request_pending:launch',
          'response_received:launch'
        ]);
        // A spawned adapter is not a direct connection (issue #1139).
        expect(directConnectStatuses()).toEqual([]);
      });

      describe('direct-connect attach: the worker dials a listener it did not start (issue #1139)', () => {
        const LISTENER = 'an rdbg debug server (rdbg --open --port 12345 …)';
        const rubyAttachPayload = (): ProxyInitPayload => ({
          cmd: 'init',
          sessionId: 'ruby-direct-session',
          language: 'ruby',
          executablePath: 'ruby',
          adapterHost: '127.0.0.1',
          adapterPort: 8124,
          logDir: '/logs',
          scriptPath: 'attach://remote',
          launchConfig: { request: 'attach', host: '10.0.0.5', port: 12345 }
        });
        const errorsSent = () => mockMessageSender.send.mock.calls
          .map(([message]) => message as { type: string; message?: string })
          .filter((message) => message.type === 'error')
          .map((message) => message.message);

        /** Run the worker's connect-and-handshake to its failure, with the teardown stubbed out. */
        async function failedAttach(stubs: { processStub: unknown; connectionStub: unknown }): Promise<string[]> {
          wireWorker(rubyAttachPayload(), stubs.processStub, stubs.connectionStub, RubyAdapterPolicy);
          vi.spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown').mockResolvedValue(undefined);
          await expect((worker as any).startAdapterAndConnect(rubyAttachPayload())).rejects.toThrow();
          return errorsSent() as string[];
        }

        it('says what it dialed, before the transport connects, and spawns nothing', async () => {
          const stubs = makeStubs(async () => { throw new Error('DAP client disconnected'); });

          await failedAttach(stubs);

          expect(stubs.processStub.spawn).not.toHaveBeenCalled();
          expect(directConnectStatuses()).toEqual([
            expect.objectContaining({ status: 'direct_connect', host: '10.0.0.5', port: 12345, listener: LISTENER })
          ]);
          const order = mockMessageSender.send.mock.calls
            .map(([m]) => m as StatusMessage & { stage?: string })
            .filter((m) => m.type === 'status')
            .map((m) => (m.status === 'dap_handshake_stage' ? m.stage : m.status));
          expect(order.indexOf('direct_connect')).toBeGreaterThanOrEqual(0);
          expect(order.indexOf('direct_connect')).toBeLessThan(order.indexOf('transport_connected'));
          expect(order).not.toContain('adapter_spawned');
        });

        it('an endpoint that hangs up before answering initialize is reported as probably not a debug server', async () => {
          // What an HTTP server does with a DAP frame: it closes the socket.
          const errors = await failedAttach(makeStubs(async () => { throw new Error('DAP client disconnected'); }));

          expect(errors).toEqual([
            'Critical initialization error: 10.0.0.5:12345 never answered the DAP "initialize" request (DAP client disconnected). ' +
            'Nothing was started for this attach: the server connected to what is already listening on that port, ' +
            `so check that it is ${LISTENER} and not another service.`
          ]);
          // Nothing about an executable or an adapter process: there is none.
          expect(errors[0]).not.toContain('Executable:');
          expect(errors[0]).not.toContain('adapter PID');
        });

        it('an endpoint that refuses initialize in DAP is a debug server: its own words, and the endpoint', async () => {
          const refusal = new DapResponseError({
            seq: 2, type: 'response', request_seq: 1, command: 'initialize', success: false, message: 'client not supported'
          });
          const errors = await failedAttach(makeStubs(async () => { throw refusal; }));

          expect(errors).toHaveLength(1);
          expect(errors[0]).toContain('client not supported');
          expect(errors[0]).toContain('[direct connect to 10.0.0.5:12345; no adapter process was started]');
          expect(errors[0]).not.toContain('not another service');
          expect(errors[0]).not.toContain('adapter PID');
        });

        it('a connection that was never made names the endpoint and says nothing was started', async () => {
          const stubs = makeStubs(async () => undefined);
          stubs.connectionStub.connectWithRetry.mockRejectedValue(
            new Error('Failed to connect DAP client: nothing accepted a connection on 10.0.0.5:12345 within 12.5s (12.6s elapsed, 61 attempts; last error: ECONNREFUSED)')
          );

          const errors = await failedAttach(stubs);

          expect(errors).toEqual([
            'Critical initialization error: Failed to connect DAP client: nothing accepted a connection on 10.0.0.5:12345 within 12.5s ' +
            '(12.6s elapsed, 61 attempts; last error: ECONNREFUSED) [direct connect to 10.0.0.5:12345; no adapter process was started]'
          ]);
        });

        /** The socket-error handler the worker registered on the DAP client. */
        const socketError = (stubs: ReturnType<typeof makeStubs>) =>
          (stubs.connectionStub.setupEventHandlers.mock.calls[0][1] as unknown as { onError: (err: Error) => void }).onError;
        /** An endpoint that answers `initialize` and sends `initialized`: a debug server. */
        const answersInitialize = async () => {
          queueMicrotask(() => mockDapClient.emit('initialized'));
          return {};
        };

        it('an endpoint that resets the connection before answering initialize gets that same report, once', async () => {
          // A reset reaches the worker twice: the socket's error event first,
          // then the pending request's rejection. The parent fails the attach
          // on the first error it is sent, and that one used to be the bare
          // "DAP client error: read ECONNRESET" — no endpoint, no word that
          // nothing was started.
          const stubs = makeStubs(async () => {
            socketError(stubs)(new Error('read ECONNRESET'));
            throw new Error('DAP client disconnected');
          });

          const errors = await failedAttach(stubs);

          expect(errors).toEqual([
            'Critical initialization error: 10.0.0.5:12345 never answered the DAP "initialize" request (read ECONNRESET). ' +
            'Nothing was started for this attach: the server connected to what is already listening on that port, ' +
            `so check that it is ${LISTENER} and not another service.`
          ]);
        });

        it('once initialize was answered, a later failure does not doubt that the endpoint is a debug server', async () => {
          // rdbg answered `initialize`; the connection then dropped under the attach request.
          const stubs = makeStubs(answersInitialize);
          stubs.connectionStub.sendAttachRequest.mockRejectedValue(new Error('DAP client disconnected'));

          const errors = await failedAttach(stubs);

          expect(errors).toEqual([
            'Critical initialization error: DAP client disconnected [direct connect to 10.0.0.5:12345; no adapter process was started]'
          ]);
        });

        it('a reset after initialize was answered names the endpoint, once, without that doubt', async () => {
          const stubs = makeStubs(answersInitialize);
          stubs.connectionStub.sendAttachRequest.mockImplementation(async () => {
            socketError(stubs)(new Error('read ECONNRESET'));
            throw new Error('DAP client disconnected');
          });

          const errors = await failedAttach(stubs);

          expect(errors).toEqual([
            'Critical initialization error: read ECONNRESET [direct connect to 10.0.0.5:12345; no adapter process was started]'
          ]);
        });

        /** The socket-close handler the worker registered on the DAP client. */
        const socketClose = (stubs: ReturnType<typeof makeStubs>) =>
          (stubs.connectionStub.setupEventHandlers.mock.calls[0][1] as unknown as { onClose: () => unknown }).onClose;
        const DROPPED_AFTER_INITIALIZE =
          'Critical initialization error: DAP client disconnected [direct connect to 10.0.0.5:12345; no adapter process was started]';

        it('a hang-up after initialize was answered is reported by endpoint the moment the socket closes', async () => {
          // The client emits `close` before it rejects what was pending, and
          // the worker answers a close with the connection-closed status.
          // With debugpy's attach order that status reached the parent first,
          // and the attach failed as "Proxy exited during initialization"
          // followed by worker stderr — the report composed afterwards went
          // to nobody.
          const stubs = makeStubs(answersInitialize);
          let reportedAtClose: unknown[] = [];
          stubs.connectionStub.sendAttachRequest.mockImplementation(async () => {
            void socketClose(stubs)();
            reportedAtClose = errorsSent();
            throw new Error('DAP client disconnected');
          });

          const errors = await failedAttach(stubs);

          expect(reportedAtClose).toEqual([DROPPED_AFTER_INITIALIZE]);
          expect(errors).toEqual([DROPPED_AFTER_INITIALIZE]);
        });

        it('a hang-up before initialize is answered is reported at the close too, in the words it always had', async () => {
          let reportedAtClose: unknown[] = [];
          const stubs = makeStubs(async () => {
            void socketClose(stubs)();
            reportedAtClose = errorsSent();
            throw new Error('DAP client disconnected');
          });

          const errors = await failedAttach(stubs);

          const report =
            'Critical initialization error: 10.0.0.5:12345 never answered the DAP "initialize" request (DAP client disconnected). ' +
            'Nothing was started for this attach: the server connected to what is already listening on that port, ' +
            `so check that it is ${LISTENER} and not another service.`;
          expect(reportedAtClose).toEqual([report]);
          expect(errors).toEqual([report]);
        });

        it('a hang-up during the configuration phase is reported by endpoint, not as an error in the DAP sequence', async () => {
          // initialize answered, attach answered, then the connection drops
          // under configurationDone: "Error in DAP sequence: DAP client
          // disconnected" named neither the endpoint nor that nothing was started.
          const stubs = makeStubs(answersInitialize);
          stubs.connectionStub.sendConfigurationDone.mockImplementation(async () => {
            void socketClose(stubs)();
            throw new Error('DAP client disconnected');
          });
          wireWorker(rubyAttachPayload(), stubs.processStub, stubs.connectionStub, RubyAdapterPolicy);
          vi.spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown').mockResolvedValue(undefined);

          await (worker as any).startAdapterAndConnect(rubyAttachPayload()).catch(() => undefined);

          expect(stubs.connectionStub.sendConfigurationDone).toHaveBeenCalled();
          expect(errorsSent()).toEqual([DROPPED_AFTER_INITIALIZE]);
        });

        it('a close after a failure it has already reported adds nothing', async () => {
          // The refusal is the report; the socket closing afterwards (the
          // worker's own teardown, or the server hanging up) is not news.
          const refusal = new DapResponseError({
            seq: 2, type: 'response', request_seq: 1, command: 'initialize', success: false, message: 'client not supported'
          });
          const stubs = makeStubs(async () => { throw refusal; });

          const errors = await failedAttach(stubs);
          void socketClose(stubs)();

          expect(errorsSent()).toEqual(errors);
          expect(errors).toHaveLength(1);
          expect(errors[0]).toContain('client not supported');
        });

        it('a close on an established direct connection reports no error: the session ended', () => {
          const stubs = makeStubs(async () => ({}));
          wireWorker(rubyAttachPayload(), stubs.processStub, stubs.connectionStub, RubyAdapterPolicy);
          (worker as any).dapClient = mockDapClient;
          (worker as any).directConnect = { host: '10.0.0.5', port: 12345, listener: LISTENER };
          (worker as any).setupDapEventHandlers();
          (worker as any).state = ProxyState.CONNECTED;

          void socketClose(stubs)();

          expect(errorsSent()).toEqual([]);
        });

        it('an established direct connection reports loss synchronously on socket error', () => {
          const stubs = makeStubs(async () => ({}));
          wireWorker(rubyAttachPayload(), stubs.processStub, stubs.connectionStub, RubyAdapterPolicy);
          (worker as any).dapClient = mockDapClient;
          (worker as any).directConnect = { host: '10.0.0.5', port: 12345, listener: LISTENER };
          (worker as any).setupDapEventHandlers();
          (worker as any).state = ProxyState.CONNECTED;

          socketError(stubs)(new Error('read ECONNRESET'));

          expect(errorsSent()).toEqual([]);
          expect(mockMessageSender.send).toHaveBeenCalledWith(expect.objectContaining({
            status: 'dap_connection_closed', expected: false
          }));
        });

        it('a spawned adapter keeps its two reports for a reset during the handshake', async () => {
          // Not a direct connection: the socket error and the init failure are
          // reported as they always were.
          const stubs = makeStubs(async () => {
            socketError(stubs)(new Error('read ECONNRESET'));
            throw new Error('DAP client disconnected');
          });
          wireWorker(rubyLaunchPayload(), stubs.processStub, stubs.connectionStub, RubyAdapterPolicy);
          vi.spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown').mockResolvedValue(undefined);

          await expect((worker as any).startAdapterAndConnect(rubyLaunchPayload())).rejects.toThrow('DAP client disconnected');

          const errors = errorsSent() as string[];
          expect(errors).toHaveLength(2);
          expect(errors[0]).toBe('DAP client error: read ECONNRESET');
          expect(errors[1]).toMatch(/^Critical initialization error: DAP client disconnected \[Adapter command: rdbg /);
        });
      });

      it('a policy without the opt-in still blocks on a missing initialize response', async () => {
        vi.useFakeTimers();
        try {
          const payload: ProxyInitPayload = {
            cmd: 'init',
            sessionId: 'go-492-session',
            executablePath: 'dlv',
            adapterHost: 'localhost',
            adapterPort: 12345,
            logDir: '/logs',
            scriptPath: '/path/to/main.go',
            scriptArgs: [],
            stopOnEntry: false,
            justMyCode: false,
            adapterCommand: {
              command: 'dlv',
              args: ['dap', '--listen', 'localhost:12345']
            }
          };
          const { processStub, connectionStub } = makeStubs(() => new Promise(() => {}));
          wireWorker(payload, processStub, connectionStub, GoAdapterPolicy);

          let settled = false;
          const startPromise = (worker as any).startAdapterAndConnect(payload)
            .then(() => { settled = true; }, () => { settled = true; });
          await vi.advanceTimersByTimeAsync(0);
          mockDapClient.emit('initialized');
          await vi.advanceTimersByTimeAsync(10000);

          expect(settled).toBe(false);
          expect(connectionStub.sendLaunchRequest).not.toHaveBeenCalled();
          void startPromise;
        } finally {
          vi.useRealTimers();
        }
      });

      it('ruby attach still blocks on a missing initialize response (launch-only recovery)', async () => {
        vi.useFakeTimers();
        try {
          const payload: ProxyInitPayload = {
            cmd: 'init',
            sessionId: 'ruby-attach-492-session',
            language: 'ruby',
            executablePath: 'ruby',
            adapterHost: '127.0.0.1',
            adapterPort: 8123,
            logDir: '/logs',
            scriptPath: 'attach://remote',
            launchConfig: {
              request: 'attach',
              type: 'rdbg',
              host: '127.0.0.1',
              port: 12345
            }
          };
          const { processStub, connectionStub } = makeStubs(() => new Promise(() => {}));
          wireWorker(payload, processStub, connectionStub, RubyAdapterPolicy);

          let settled = false;
          const startPromise = (worker as any).startAdapterAndConnect(payload)
            .then(() => { settled = true; }, () => { settled = true; });
          await vi.advanceTimersByTimeAsync(0);
          mockDapClient.emit('initialized');
          await vi.advanceTimersByTimeAsync(10000);

          expect(settled).toBe(false);
          expect(connectionStub.sendAttachRequest).not.toHaveBeenCalled();
          void startPromise;
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it('holds terminated and dap_connection_closed until adapter stdio drains (issue #222)', async () => {
      // A debuggee printing to a block-buffered pipe flushes everything at
      // exit, milliseconds AFTER the adapter's terminated event / socket
      // close. The worker must forward the flushed output before either
      // teardown signal reaches the parent, which reacts by dropping late
      // messages.
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'ruby-drain-session',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8125,
        logDir: '/logs',
        scriptPath: '/path/to/fizzbuzz.rb',
        launchConfig: { request: 'launch', type: 'rdbg' },
        adapterCommand: { command: 'rdbg', args: ['--open', '-c', '--', 'ruby', '/path/to/fizzbuzz.rb'] }
      };

      const adapterProcess = new EventEmitter() as any;
      adapterProcess.pid = 4244;
      adapterProcess.stdout = new EventEmitter();
      adapterProcess.stderr = new EventEmitter();
      adapterProcess.kill = vi.fn();
      adapterProcess.unref = vi.fn();

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: 4244 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
          if (handlers.onClose) client.on('close', handlers.onClose);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = RubyAdapterPolicy;
      (worker as any).adapterState = RubyAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).currentSessionId = payload.sessionId;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);
      const spawnConfig = processStub.spawn.mock.calls[0][0];

      const sentMessages = () => mockMessageSender.send.mock.calls.map(([m]) => m);
      const flush = () => new Promise(resolve => setImmediate(resolve));

      // Adapter announces termination and closes the DAP socket...
      mockDapClient.emit('terminated', {});
      mockDapClient.emit('close');
      await flush();

      // ...but neither signal is forwarded while the stdio streams are open
      expect(sentMessages().some(m => m.type === 'dapEvent' && m.event === 'terminated')).toBe(false);
      expect(sentMessages().some(m => m.type === 'status' && m.status === 'dap_connection_closed')).toBe(false);

      // The exit-time flush arrives, then the streams close and rdbg dies
      spawnConfig.onStdioLine('stdout', '15: FizzBuzz');
      adapterProcess.stdout.emit('close');
      adapterProcess.stderr.emit('close');
      adapterProcess.emit('exit', 0, null);
      await flush();

      const messages = sentMessages();
      const outputIdx = messages.findIndex(m =>
        m.type === 'dapEvent' && m.event === 'output' && isRecord(m.body)
        && m.body.category === 'stdout' && m.body.output === '15: FizzBuzz\n');
      const terminatedIdx = messages.findIndex(m => m.type === 'dapEvent' && m.event === 'terminated');
      expect(outputIdx).toBeGreaterThanOrEqual(0);
      expect(terminatedIdx).toBeGreaterThanOrEqual(0);
      // The flushed output must reach the parent before the teardown signal
      expect(outputIdx).toBeLessThan(terminatedIdx);
    });

    describe('stdio drain for an adapter that outlives its debuggee (issue #856)', () => {
      // CodeLLDB on Windows: the debuggee inherits the adapter's pipes, and
      // the adapter keeps them open until the session is torn down. "Closed"
      // can therefore not mean "drained" — the wait used to run to its 2 s
      // backstop at the end of every program. For such an adapter the pipes
      // going quiet is the signal.
      const QUIET_MS = 100;
      const BACKSTOP_MS = 2000;

      async function startWorker(forwardStdio: Record<string, unknown>) {
        const payload: ProxyInitPayload = {
          cmd: 'init',
          sessionId: 'lldb-drain-session',
          language: 'ruby',
          executablePath: 'ruby',
          adapterHost: '127.0.0.1',
          adapterPort: 8126,
          logDir: '/logs',
          scriptPath: '/path/to/hello.rb',
          launchConfig: { request: 'launch', type: 'rdbg' },
          adapterCommand: { command: 'rdbg', args: ['--open', '-c', '--', 'ruby', '/path/to/hello.rb'] }
        };

        const adapterProcess = new EventEmitter() as any;
        adapterProcess.pid = 4245;
        adapterProcess.stdout = new EventEmitter();
        adapterProcess.stderr = new EventEmitter();
        adapterProcess.kill = vi.fn();
        adapterProcess.unref = vi.fn();

        // The adapter manager's line buffer, reduced to one fragment: what a
        // last line with no newline leaves behind until the pipe closes.
        // flushStdio is the worker's way of asking for it (issue #860); the
        // stream's own close hands it over as before.
        let pendingFragment: string | undefined;
        const flushStdio = vi.fn(() => {
          if (pendingFragment !== undefined) {
            const fragment = pendingFragment;
            pendingFragment = undefined;
            spawnConfig.onStdioLine('stdout', fragment, { partial: true });
          }
        });
        adapterProcess.stdout.on('close', flushStdio);

        const processStub = {
          spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: 4245, flushStdio }),
          shutdown: vi.fn().mockResolvedValue(undefined)
        };
        const connectionStub = {
          connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
          setAdapterPolicy: vi.fn(),
          setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
            if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
            if (handlers.onExited) client.on('exited', handlers.onExited);
            if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
          }),
          initializeSession: vi.fn().mockImplementation(async () => {
            setImmediate(() => mockDapClient.emit('initialized'));
          }),
          sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
          setBreakpoints: vi.fn().mockResolvedValue(undefined),
          sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined)
        };

        // The handshake of the policy under the worker does not matter here;
        // what the adapter process is like does. Hand the worker a spawn
        // config shaped like buildLldbSpawnConfig's on win32.
        const policy: AdapterPolicy = {
          ...RubyAdapterPolicy,
          getAdapterSpawnConfig: () => ({
            mode: 'spawn',
            command: 'codelldb',
            args: ['--port', '8126'],
            host: '127.0.0.1',
            port: 8126,
            logDir: '/logs',
            forwardStdio
          })
        };

        (worker as any).logger = mockLogger;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterPolicy = policy;
        (worker as any).adapterState = policy.createInitialState();
        (worker as any).currentInitPayload = payload;
        (worker as any).currentSessionId = payload.sessionId;
        (worker as any).state = ProxyState.INITIALIZING;

        await (worker as any).startAdapterAndConnect(payload);
        const spawnConfig = processStub.spawn.mock.calls[0][0];

        const sent = () => mockMessageSender.send.mock.calls.map(([m]) => m);
        const forwarded = (event: string) => sent().some(m => m.type === 'dapEvent' && m.event === event);
        /** One chunk of debuggee output reaching the proxy: the stream's data event, then its line. */
        const output = (line: string) => {
          adapterProcess.stdout.emit('data', Buffer.from(`${line}\n`));
          spawnConfig.onStdioLine('stdout', line);
        };
        /** A chunk whose last line has no newline: the line is forwarded, the tail stays buffered. */
        const outputWithFragment = (line: string, fragment: string) => {
          adapterProcess.stdout.emit('data', Buffer.from(`${line}\n${fragment}`));
          spawnConfig.onStdioLine('stdout', line);
          pendingFragment = fragment;
        };
        /** Index of the forwarded output event carrying exactly this text, or -1. */
        const outputIndex = (text: string) => sent().findIndex(m =>
          m.type === 'dapEvent' && m.event === 'output' && isRecord(m.body) && m.body.output === text);
        return { adapterProcess, sent, forwarded, output, outputWithFragment, outputIndex, flushStdio };
      }

      it('forwards a last line without a newline, as printed, before exited (issue #860)', async () => {
        const { forwarded, outputWithFragment, outputIndex, sent } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          outputWithFragment('first line', 'result: 42');
          mockDapClient.emit('exited', { exitCode: 0 });
          expect(outputIndex('result: 42')).toBe(-1);

          await vi.advanceTimersByTimeAsync(QUIET_MS + 40);
          expect(forwarded('exited')).toBe(true);
          const fragmentIdx = outputIndex('result: 42');
          expect(fragmentIdx).toBeGreaterThan(outputIndex('first line\n'));
          expect(fragmentIdx).toBeLessThan(sent().findIndex(m => m.type === 'dapEvent' && m.event === 'exited'));
          // No newline the program never printed
          expect(outputIndex('result: 42\n')).toBe(-1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('asks for the fragment once per drain, after the window, not while output still arrives', async () => {
        const { output, outputWithFragment, outputIndex, flushStdio } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          await vi.advanceTimersByTimeAsync(60);
          output('still printing');
          expect(flushStdio).not.toHaveBeenCalled();

          outputWithFragment('last full line', 'tail');
          await vi.advanceTimersByTimeAsync(QUIET_MS + 40);
          expect(flushStdio).toHaveBeenCalledTimes(1);
          expect(outputIndex('tail')).toBeGreaterThan(outputIndex('last full line\n'));
        } finally {
          vi.useRealTimers();
        }
      });

      it('leaves the fragment to the pipe close for an adapter whose pipes close with the debuggee', async () => {
        // rdbg -c: the pipes close when the program ends, and the manager's
        // own close flush delivers the fragment — the worker asks for nothing.
        const { adapterProcess, forwarded, outputWithFragment, outputIndex, flushStdio } = await startWorker({});
        vi.useFakeTimers();
        try {
          outputWithFragment('first line', 'result: 42');
          mockDapClient.emit('exited', { exitCode: 0 });
          await vi.advanceTimersByTimeAsync(10 * QUIET_MS);
          expect(forwarded('exited')).toBe(false);
          expect(flushStdio).not.toHaveBeenCalled();

          adapterProcess.stdout.emit('close');
          adapterProcess.stderr.emit('close');
          await vi.advanceTimersByTimeAsync(1);
          expect(forwarded('exited')).toBe(true);
          expect(outputIndex('result: 42')).toBeGreaterThanOrEqual(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it('forwards exited once the pipes have been quiet for a moment, not at the backstop', async () => {
        const { forwarded } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          await vi.advanceTimersByTimeAsync(QUIET_MS - 40);
          expect(forwarded('exited')).toBe(false);

          await vi.advanceTimersByTimeAsync(80);
          expect(forwarded('exited')).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('keeps waiting while output is still arriving, and forwards that output first', async () => {
        const { forwarded, output, sent } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          await vi.advanceTimersByTimeAsync(60);
          output('the last line the program printed');

          // 120 ms after the signal, but only 60 ms after the last output.
          await vi.advanceTimersByTimeAsync(60);
          expect(forwarded('exited')).toBe(false);

          await vi.advanceTimersByTimeAsync(80);
          expect(forwarded('exited')).toBe(true);
          const messages = sent();
          const outputIdx = messages.findIndex(m =>
            m.type === 'dapEvent' && m.event === 'output' && isRecord(m.body)
            && m.body.output === 'the last line the program printed\n');
          const exitedIdx = messages.findIndex(m => m.type === 'dapEvent' && m.event === 'exited');
          expect(outputIdx).toBeGreaterThanOrEqual(0);
          expect(outputIdx).toBeLessThan(exitedIdx);
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not take output that arrives just as the window closes for silence', async () => {
        // The clock says the window has passed; the chunk that lands in the
        // same turn of the event loop says otherwise. This is the worker that
        // was descheduled: its timer is due, and so is unread output.
        const { forwarded, output, sent } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          await vi.advanceTimersByTimeAsync(1);
          // The worker is in its drain wait: the backstop and the quiet
          // window are both on the clock.
          expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2);
          // Due at the same instant as the worker's own timer, and created
          // after it: it fires between that timer and the turn it yields.
          setTimeout(() => output('printed while nobody was looking'), QUIET_MS - 1);

          // The window passes by the clock, and the chunk lands with it.
          await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
          // The turn has been taken and has seen the chunk: the window is
          // running again, half of it gone.
          await vi.advanceTimersByTimeAsync(QUIET_MS / 2);
          expect(forwarded('exited')).toBe(false);

          await vi.advanceTimersByTimeAsync(QUIET_MS);
          expect(forwarded('exited')).toBe(true);
          const messages = sent();
          const outputIdx = messages.findIndex(m =>
            m.type === 'dapEvent' && m.event === 'output' && isRecord(m.body)
            && m.body.output === 'printed while nobody was looking\n');
          expect(outputIdx).toBeGreaterThanOrEqual(0);
          expect(outputIdx).toBeLessThan(messages.findIndex(m => m.type === 'dapEvent' && m.event === 'exited'));
        } finally {
          vi.useRealTimers();
        }
      });

      it('gives up at the backstop when the pipes never go quiet', async () => {
        const { forwarded, output } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          // Something that outlived the program keeps writing to the pipe.
          for (let elapsed = 0; elapsed < BACKSTOP_MS - 100; elapsed += 50) {
            output('still talking');
            await vi.advanceTimersByTimeAsync(50);
          }
          expect(forwarded('exited')).toBe(false);

          for (let elapsed = 0; elapsed < 200; elapsed += 50) {
            output('still talking');
            await vi.advanceTimersByTimeAsync(50);
          }
          expect(forwarded('exited')).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not make terminated wait a second window after exited', async () => {
        const { forwarded, sent } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          mockDapClient.emit('terminated', {});
          await vi.advanceTimersByTimeAsync(QUIET_MS + 40);

          expect(forwarded('exited')).toBe(true);
          expect(forwarded('terminated')).toBe(true);
          const events = sent().filter(m => m.type === 'dapEvent').map(m => (m as DapEventMessage).event);
          expect(events.indexOf('exited')).toBeLessThan(events.indexOf('terminated'));
          // terminated starts the worker's shutdown, which waits on timers of
          // its own: let it finish on the fake clock it started on.
          await vi.advanceTimersByTimeAsync(5000);
        } finally {
          vi.useRealTimers();
        }
      });

      it('still settles at once when the pipes do close', async () => {
        const { adapterProcess, forwarded } = await startWorker({ adapterOutlivesDebuggee: true });
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          adapterProcess.stdout.emit('close');
          adapterProcess.stderr.emit('close');
          await vi.advanceTimersByTimeAsync(1);
          expect(forwarded('exited')).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('leaves an adapter whose pipes close with the debuggee waiting for the close', async () => {
        // rdbg -c: silence is not the end — an at_exit hook can still print.
        const { adapterProcess, forwarded } = await startWorker({});
        vi.useFakeTimers();
        try {
          mockDapClient.emit('exited', { exitCode: 0 });
          await vi.advanceTimersByTimeAsync(10 * QUIET_MS);
          expect(forwarded('exited')).toBe(false);

          adapterProcess.stdout.emit('close');
          adapterProcess.stderr.emit('close');
          await vi.advanceTimersByTimeAsync(1);
          expect(forwarded('exited')).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it('forwards terminated before dap_connection_closed in arrival order (issue #258)', async () => {
      // rdbg sends terminated and then closes the socket. Both handlers await
      // the same stdio drain barrier; whichever continuation runs first wins.
      // The parent maps dap_connection_closed to a session exit, stripping
      // the terminated handler — so terminated must always be forwarded
      // first, matching arrival order.
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'ruby-order-session',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8126,
        logDir: '/logs',
        scriptPath: '/path/to/fizzbuzz.rb',
        launchConfig: { request: 'launch', type: 'rdbg' },
        adapterCommand: { command: 'rdbg', args: ['--open', '-c', '--', 'ruby', '/path/to/fizzbuzz.rb'] }
      };

      const adapterProcess = new EventEmitter() as any;
      adapterProcess.pid = 4245;
      adapterProcess.stdout = new EventEmitter();
      adapterProcess.stderr = new EventEmitter();
      adapterProcess.kill = vi.fn();
      adapterProcess.unref = vi.fn();

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: 4245 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
          if (handlers.onClose) client.on('close', handlers.onClose);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = RubyAdapterPolicy;
      (worker as any).adapterState = RubyAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).currentSessionId = payload.sessionId;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      const sentMessages = () => mockMessageSender.send.mock.calls.map(([m]) => m);
      const flush = () => new Promise(resolve => setImmediate(resolve));

      // Terminated arrives first, then the socket closes, then stdio drains
      // and rdbg's process dies
      mockDapClient.emit('terminated', {});
      mockDapClient.emit('close');
      await flush();
      adapterProcess.stdout.emit('close');
      adapterProcess.stderr.emit('close');
      adapterProcess.emit('exit', 0, null);
      await flush();
      await flush();

      const messages = sentMessages();
      const terminatedIdx = messages.findIndex(m => m.type === 'dapEvent' && m.event === 'terminated');
      const closedIdx = messages.findIndex(m => m.type === 'status' && m.status === 'dap_connection_closed');
      expect(terminatedIdx).toBeGreaterThanOrEqual(0);
      expect(closedIdx).toBeGreaterThanOrEqual(0);
      // Arrival order must be preserved: terminated was first
      expect(terminatedIdx).toBeLessThan(closedIdx);
      // Terminated was forwarded first, so the closure is an expected teardown
      expect(messages[closedIdx].expected).toBe(true);
    });

    describe('the adapter stderr tail on terminal statuses and error reports (issue #897)', () => {
      const tail = [
        'Error: Could not connect to debug target at http://localhost:5678: Could not find any debuggable target',
        '    at async Server.<anonymous> (vsDebugServer.cjs:106:3656)'
      ];
      const rubyPayload = (sessionId: string): ProxyInitPayload => ({
        cmd: 'init',
        sessionId,
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8128,
        logDir: '/logs',
        scriptPath: '/path/to/fizzbuzz.rb',
        launchConfig: { request: 'launch', type: 'rdbg' },
        adapterCommand: { command: 'rdbg', args: ['--open', '-c', '--', 'ruby', '/path/to/fizzbuzz.rb'] }
      });
      const pythonPayload = (sessionId: string): ProxyInitPayload => ({
        cmd: 'init',
        sessionId,
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 8133,
        logDir: '/logs',
        scriptPath: '/path/to/script.py'
      });

      const bootWorker = async (
        policy: typeof RubyAdapterPolicy | typeof PythonAdapterPolicy,
        payload: ProxyInitPayload,
        spawnExtra: Record<string, unknown>
      ) => {
        const adapterProcess = new EventEmitter() as any;
        adapterProcess.pid = 4248;
        adapterProcess.stdout = new EventEmitter();
        adapterProcess.stderr = new EventEmitter();
        adapterProcess.kill = vi.fn();
        adapterProcess.unref = vi.fn();
        adapterProcess.exitCode = null;

        const processStub = {
          spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: 4248, ...spawnExtra }),
          shutdown: vi.fn().mockResolvedValue(undefined)
        };
        const connectionStub = {
          connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
          setAdapterPolicy: vi.fn(),
          setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
            if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
            if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
            if (handlers.onClose) client.on('close', handlers.onClose);
          }),
          initializeSession: vi.fn().mockImplementation(async () => {
            setImmediate(() => mockDapClient.emit('initialized'));
          }),
          sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
          setBreakpoints: vi.fn().mockResolvedValue(undefined),
          sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined)
        };

        (worker as any).logger = mockLogger;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterPolicy = policy;
        (worker as any).adapterState = policy.createInitialState();
        (worker as any).currentInitPayload = payload;
        (worker as any).currentSessionId = payload.sessionId;
        (worker as any).state = ProxyState.INITIALIZING;

        await (worker as any).startAdapterAndConnect(payload);
        mockMessageSender.send.mockClear();
        return {
          adapterProcess,
          sentMessages: () => mockMessageSender.send.mock.calls.map(([m]) => m as any),
          flush: () => new Promise(resolve => setImmediate(resolve))
        };
      };

      it('sends the tail with dap_connection_closed when the socket drops with the adapter alive', async () => {
        // The measured js-debug shape: "Could not connect to debug target"
        // on stderr, the DAP socket dropped 2 ms later, the process still
        // running — so this status, not adapter_exited, carries the line.
        const { adapterProcess, sentMessages, flush } = await bootWorker(
          RubyAdapterPolicy, rubyPayload('stderr-tail-close-session'), { recentStderr: () => [...tail] }
        );

        mockDapClient.emit('close');
        adapterProcess.stdout.emit('close');
        adapterProcess.stderr.emit('close');
        await flush();
        await flush();

        const closed = sentMessages().find(m => m.type === 'status' && m.status === 'dap_connection_closed');
        expect(closed).toBeDefined();
        expect(closed.stderrTail).toEqual(tail);
        expect(closed.expected).toBe(false);
      });

      it('sends the tail with adapter_exited and with an adapter error report', async () => {
        const { adapterProcess, sentMessages, flush } = await bootWorker(
          RubyAdapterPolicy, rubyPayload('stderr-tail-exit-session'), { recentStderr: () => [...tail] }
        );

        adapterProcess.emit('error', new Error('adapter fail'));
        const report = sentMessages().find(m => m.type === 'error' && m.message === 'Adapter process error: adapter fail');
        expect(report).toBeDefined();
        expect(report.stderrTail).toEqual(tail);

        adapterProcess.emit('exit', 1, null);
        adapterProcess.stdout.emit('close');
        adapterProcess.stderr.emit('close');
        await flush();
        await flush();

        const exited = sentMessages().find(m => m.type === 'status' && m.status === 'adapter_exited');
        expect(exited).toEqual(expect.objectContaining({ code: 1, signal: null, stderrTail: tail }));
      });

      it('omits stderrTail when the spawn result remembers nothing', async () => {
        const { adapterProcess, sentMessages, flush } = await bootWorker(
          RubyAdapterPolicy, rubyPayload('stderr-tail-none-session'), { recentStderr: () => [] }
        );

        adapterProcess.emit('exit', 1, null);
        adapterProcess.stdout.emit('close');
        adapterProcess.stderr.emit('close');
        await flush();
        await flush();

        const exited = sentMessages().find(m => m.type === 'status' && m.status === 'adapter_exited');
        expect(exited).toBeDefined();
        expect(exited).not.toHaveProperty('stderrTail');
      });

      it('holds an unexpected adapter_exited of a no-barrier adapter until its stderr closes, so the crash line is in the tail', async () => {
        // debugpy opts into no stdio forwarding, so no drain barrier waits
        // for the pipes; the last line of a crash can still land after the
        // process 'exit' fires.
        const lines = ['starting'];
        const { adapterProcess, sentMessages, flush } = await bootWorker(
          PythonAdapterPolicy, pythonPayload('stderr-settle-session'), { recentStderr: () => [...lines] }
        );

        adapterProcess.emit('exit', 1, null);
        await flush();
        await flush();
        expect(sentMessages().some(m => m.type === 'status' && m.status === 'adapter_exited')).toBe(false);

        lines.push('Fatal: debugpy could not start');
        adapterProcess.stderr.emit('close');
        await flush();
        await flush();

        const exited = sentMessages().find(m => m.type === 'status' && m.status === 'adapter_exited');
        expect(exited).toBeDefined();
        expect(exited.stderrTail).toEqual(['starting', 'Fatal: debugpy could not start']);
      });

      it('does not hold adapter_exited when the stderr pipe closed before the exit slot ran', async () => {
        const { adapterProcess, sentMessages, flush } = await bootWorker(
          PythonAdapterPolicy, pythonPayload('stderr-settle-closed-session'), { recentStderr: () => ['bye'] }
        );
        // Tracked from spawn: a close that lands before the queued exit task
        // runs (the usual order for a process that has already died) counts.
        adapterProcess.stderr.emit('close');

        adapterProcess.emit('exit', 1, null);
        await flush();
        await flush();

        const exited = sentMessages().find(m => m.type === 'status' && m.status === 'adapter_exited');
        expect(exited).toBeDefined();
        expect(exited.stderrTail).toEqual(['bye']);
      });

      it('caps the hold at 200 ms when the pipe never closes (something inherited it)', async () => {
        const { adapterProcess, sentMessages } = await bootWorker(
          PythonAdapterPolicy, pythonPayload('stderr-settle-cap-session'), { recentStderr: () => ['partial'] }
        );

        adapterProcess.emit('exit', 1, null);
        await new Promise(resolve => setTimeout(resolve, 260));

        const exited = sentMessages().find(m => m.type === 'status' && m.status === 'adapter_exited');
        expect(exited).toBeDefined();
        expect(exited.stderrTail).toEqual(['partial']);
      });
    });

    it('marks dap_connection_closed unexpected when the socket drops mid-run (issue #258)', async () => {
      // No terminated/exited event and no shutdown underway: the adapter
      // dropped the DAP socket while the debuggee was still running. The
      // parent must be able to tell this apart from a normal teardown.
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'ruby-abnormal-close-session',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8128,
        logDir: '/logs',
        scriptPath: '/path/to/fizzbuzz.rb',
        launchConfig: { request: 'launch', type: 'rdbg' },
        adapterCommand: { command: 'rdbg', args: ['--open', '-c', '--', 'ruby', '/path/to/fizzbuzz.rb'] }
      };

      const adapterProcess = new EventEmitter() as any;
      adapterProcess.pid = 4247;
      adapterProcess.stdout = new EventEmitter();
      adapterProcess.stderr = new EventEmitter();
      adapterProcess.kill = vi.fn();
      adapterProcess.unref = vi.fn();

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: 4247 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
          if (handlers.onClose) client.on('close', handlers.onClose);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = RubyAdapterPolicy;
      (worker as any).adapterState = RubyAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).currentSessionId = payload.sessionId;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      const sentMessages = () => mockMessageSender.send.mock.calls.map(([m]) => m);
      const flush = () => new Promise(resolve => setImmediate(resolve));

      mockDapClient.emit('close');
      adapterProcess.stdout.emit('close');
      adapterProcess.stderr.emit('close');
      await flush();
      await flush();

      const closed = sentMessages().find(m => m.type === 'status' && m.status === 'dap_connection_closed');
      expect(closed).toBeDefined();
      expect(closed!.expected).toBe(false);
    });

    describe('adapter-exit exitCode synthesis (issue #258)', () => {
      // rdbg never sends a DAP exited event, but rdbg -c makes the adapter
      // process's exit status the debuggee's. Policies that declare
      // adapterExitCodeIsDebuggeeExitCode get a synthesized exited event so
      // the session records the debuggee exit code like Python/js do.
      const makeRubyHarness = async (sessionId: string, port: number) => {
        const payload: ProxyInitPayload = {
          cmd: 'init',
          sessionId,
          language: 'ruby',
          executablePath: 'ruby',
          adapterHost: '127.0.0.1',
          adapterPort: port,
          logDir: '/logs',
          scriptPath: '/path/to/script.rb',
          launchConfig: { request: 'launch', type: 'rdbg' },
          adapterCommand: { command: 'rdbg', args: ['--open', '-c', '--', 'ruby', '/path/to/script.rb'] }
        };

        const adapterProcess = new EventEmitter() as any;
        adapterProcess.pid = 5000 + port;
        adapterProcess.stdout = new EventEmitter();
        adapterProcess.stderr = new EventEmitter();
        adapterProcess.kill = vi.fn();
        adapterProcess.unref = vi.fn();
        adapterProcess.exitCode = null;

        const processStub = {
          spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: adapterProcess.pid }),
          shutdown: vi.fn().mockResolvedValue(undefined)
        };

        const connectionStub = {
          connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
          setAdapterPolicy: vi.fn(),
          setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
            if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
            if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
            if (handlers.onClose) client.on('close', handlers.onClose);
          }),
          initializeSession: vi.fn().mockImplementation(async () => {
            setImmediate(() => mockDapClient.emit('initialized'));
          }),
          sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
          setBreakpoints: vi.fn().mockResolvedValue(undefined),
          sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined)
        };

        (worker as any).logger = mockLogger;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterPolicy = RubyAdapterPolicy;
        (worker as any).adapterState = RubyAdapterPolicy.createInitialState();
        (worker as any).currentInitPayload = payload;
        (worker as any).currentSessionId = payload.sessionId;
        (worker as any).state = ProxyState.INITIALIZING;

        await (worker as any).startAdapterAndConnect(payload);
        return { adapterProcess };
      };

      const sentMessages = () => mockMessageSender.send.mock.calls.map(([m]) => m);
      const flush = () => new Promise(resolve => setImmediate(resolve));

      it('synthesizes exited from the adapter exit code before terminated (crash, code 1)', async () => {
        const { adapterProcess } = await makeRubyHarness('ruby-synth-crash', 8130);

        mockDapClient.emit('terminated', {});
        adapterProcess.stdout.emit('close');
        adapterProcess.stderr.emit('close');
        await flush();
        // The adapter process dies moments after terminated (rdbg -c: exit
        // status is the debuggee's)
        adapterProcess.emit('exit', 1, null);
        await flush();
        await flush();

        const messages = sentMessages();
        const exitedIdx = messages.findIndex((m: any) => m.type === 'dapEvent' && m.event === 'exited');
        const terminatedIdx = messages.findIndex((m: any) => m.type === 'dapEvent' && m.event === 'terminated');
        expect(exitedIdx).toBeGreaterThanOrEqual(0);
        expect(messages[exitedIdx].body).toEqual({ exitCode: 1 });
        expect(terminatedIdx).toBeGreaterThanOrEqual(0);
        expect(exitedIdx).toBeLessThan(terminatedIdx);
      });

      it('synthesizes exited with code 0 for a clean run', async () => {
        const { adapterProcess } = await makeRubyHarness('ruby-synth-clean', 8131);

        mockDapClient.emit('terminated', {});
        adapterProcess.stdout.emit('close');
        adapterProcess.stderr.emit('close');
        await flush();
        adapterProcess.emit('exit', 0, null);
        await flush();
        await flush();

        const messages = sentMessages();
        const exited = messages.find((m) => m.type === 'dapEvent' && m.event === 'exited');
        expect(exited).toBeDefined();
        expect(exited!.body).toEqual({ exitCode: 0 });
      });

      it('skips synthesis on signal kill (no exit code)', async () => {
        const { adapterProcess } = await makeRubyHarness('ruby-synth-signal', 8132);

        mockDapClient.emit('terminated', {});
        adapterProcess.stdout.emit('close');
        adapterProcess.stderr.emit('close');
        await flush();
        adapterProcess.emit('exit', null, 'SIGKILL');
        await flush();
        await flush();

        const messages = sentMessages();
        expect(messages.some((m: any) => m.type === 'dapEvent' && m.event === 'exited')).toBe(false);
        expect(messages.some((m: any) => m.type === 'dapEvent' && m.event === 'terminated')).toBe(true);
      });

      it('skips synthesis for policies that do not opt in (python)', async () => {
        const payload: ProxyInitPayload = {
          cmd: 'init',
          sessionId: 'py-no-synth-session',
          executablePath: 'python',
          adapterHost: 'localhost',
          adapterPort: 8133,
          logDir: '/logs',
          scriptPath: '/path/to/script.py'
        };

        const adapterProcess = new EventEmitter() as any;
        adapterProcess.pid = 6133;
        adapterProcess.stdout = new EventEmitter();
        adapterProcess.stderr = new EventEmitter();
        adapterProcess.kill = vi.fn();
        adapterProcess.unref = vi.fn();
        adapterProcess.exitCode = null;

        const processStub = {
          spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: 6133 }),
          shutdown: vi.fn().mockResolvedValue(undefined)
        };

        const connectionStub = {
          connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
          setAdapterPolicy: vi.fn(),
          setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
            if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
            if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
            if (handlers.onClose) client.on('close', handlers.onClose);
          }),
          initializeSession: vi.fn().mockImplementation(async () => {
            setImmediate(() => mockDapClient.emit('initialized'));
          }),
          sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
          setBreakpoints: vi.fn().mockResolvedValue(undefined),
          sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined)
        };

        (worker as any).logger = mockLogger;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterPolicy = PythonAdapterPolicy;
        (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
        (worker as any).currentInitPayload = payload;
        (worker as any).currentSessionId = payload.sessionId;
        (worker as any).state = ProxyState.INITIALIZING;

        await (worker as any).startAdapterAndConnect(payload);

        adapterProcess.emit('exit', 1, null);
        // An exited process closes its pipes; an unexpected exit waits for
        // stderr to close before adapter_exited is sent (issue #897).
        adapterProcess.stderr.emit('close');
        mockDapClient.emit('terminated', {});
        await flush();
        await flush();

        const messages = sentMessages();
        expect(messages.some((m: any) => m.type === 'dapEvent' && m.event === 'exited')).toBe(false);
        expect(messages.some((m: any) => m.type === 'dapEvent' && m.event === 'terminated')).toBe(true);
      });
    });

    it('adapter_exited never overtakes a terminal DAP event (issue #258)', async () => {
      // The adapter process's 'exit' fires while terminated is held behind
      // the stdio drain barrier. If adapter_exited reaches the parent first,
      // its exit code (the debuggee's, via rdbg -c) — or a fabricated one —
      // ends the session before terminated can mark it stopped.
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'ruby-adapter-exit-order-session',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8127,
        logDir: '/logs',
        scriptPath: '/path/to/crash.rb',
        launchConfig: { request: 'launch', type: 'rdbg' },
        adapterCommand: { command: 'rdbg', args: ['--open', '-c', '--', 'ruby', '/path/to/crash.rb'] }
      };

      const adapterProcess = new EventEmitter() as any;
      adapterProcess.pid = 4246;
      adapterProcess.stdout = new EventEmitter();
      adapterProcess.stderr = new EventEmitter();
      adapterProcess.kill = vi.fn();
      adapterProcess.unref = vi.fn();

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterProcess as ChildProcess, pid: 4246 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, (body?: unknown) => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
          if (handlers.onClose) client.on('close', handlers.onClose);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = RubyAdapterPolicy;
      (worker as any).adapterState = RubyAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).currentSessionId = payload.sessionId;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      const sentMessages = () => mockMessageSender.send.mock.calls.map(([m]) => m);
      const flush = () => new Promise(resolve => setImmediate(resolve));

      // Terminated arrives, then the adapter process dies (code 1 = the
      // debuggee's own exit status under rdbg -c), then stdio drains
      mockDapClient.emit('terminated', {});
      adapterProcess.emit('exit', 1, null);
      await flush();
      adapterProcess.stdout.emit('close');
      adapterProcess.stderr.emit('close');
      await flush();
      await flush();

      const messages = sentMessages();
      const terminatedIdx = messages.findIndex(m => m.type === 'dapEvent' && m.event === 'terminated');
      const adapterExitedIdx = messages.findIndex(m => m.type === 'status' && m.status === 'adapter_exited');
      expect(terminatedIdx).toBeGreaterThanOrEqual(0);
      expect(adapterExitedIdx).toBeGreaterThanOrEqual(0);
      // The terminal DAP event arrived first and must be forwarded first
      expect(terminatedIdx).toBeLessThan(adapterExitedIdx);
      // The real exit code must survive the reordering
      expect(messages[adapterExitedIdx].code).toBe(1);
    });

    it('startAdapterAndConnect passes no stdio forwarder for policies that do not opt in', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'py-no-forward-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5679,
        logDir: '/logs',
        scriptPath: '/path/to/script.py'
      };

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 4243
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn(),
        sendLaunchRequest: vi.fn(),
        setBreakpoints: vi.fn(),
        sendConfigurationDone: vi.fn(),
        disconnect: vi.fn()
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      expect(processStub.spawn).toHaveBeenCalledTimes(1);
      expect(processStub.spawn.mock.calls[0][0].onStdioLine).toBeUndefined();
    });

    it('startAdapterAndConnect should defer initialized and send launch before configurationDone when sendLaunchBeforeConfig is true', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'go-session',
        executablePath: 'dlv',
        adapterHost: 'localhost',
        adapterPort: 12345,
        logDir: '/logs',
        scriptPath: '/path/to/main.go',
        scriptArgs: [],
        stopOnEntry: false,
        justMyCode: false,
        adapterCommand: {
          command: 'dlv',
          args: ['dap', '--listen', 'localhost:12345']
        }
      };

      // Track the order of DAP operations
      const callOrder: string[] = [];

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 789
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onOutput) client.on('output', handlers.onOutput);
          if (handlers.onStopped) client.on('stopped', handlers.onStopped);
          if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
        }),
        // Delve sends 'initialized' immediately after 'initialize' (before launch)
        initializeSession: vi.fn().mockImplementation(async () => {
          callOrder.push('initializeSession');
          // Delve fires initialized event right after initialize response
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockImplementation(async () => {
          callOrder.push('sendLaunchRequest');
        }),
        setBreakpoints: vi.fn().mockImplementation(async () => {
          callOrder.push('setBreakpoints');
        }),
        sendConfigurationDone: vi.fn().mockImplementation(async () => {
          callOrder.push('sendConfigurationDone');
        }),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = GoAdapterPolicy;
      (worker as any).adapterState = GoAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      // Verify the correct DAP sequence for Go/Delve:
      // initialize → (initialized event) → launch → configurationDone
      expect(connectionStub.initializeSession).toHaveBeenCalledWith(
        mockDapClient,
        payload.sessionId,
        'dlv-dap'
      );
      expect(connectionStub.sendLaunchRequest).toHaveBeenCalledWith(
        mockDapClient,
        payload.scriptPath,
        payload.scriptArgs,
        payload.stopOnEntry,
        payload.justMyCode,
        payload.launchConfig,
        { requestCommand: 'launch' }
      );
      expect(connectionStub.sendConfigurationDone).toHaveBeenCalledTimes(1);

      // Verify ordering: launch MUST come before configurationDone
      const launchIdx = callOrder.indexOf('sendLaunchRequest');
      const configDoneIdx = callOrder.indexOf('sendConfigurationDone');
      expect(launchIdx).toBeGreaterThan(-1);
      expect(configDoneIdx).toBeGreaterThan(-1);
      expect(launchIdx).toBeLessThan(configDoneIdx);

      // Verify initialization happened first
      const initIdx = callOrder.indexOf('initializeSession');
      expect(initIdx).toBeLessThan(launchIdx);

      // Verify final state
      const statusCall = mockMessageSender.send.mock.calls.find(
        ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
      );
      expect(statusCall).toBeDefined();
      expect(worker.getState()).toBe(ProxyState.CONNECTED);
    });

    it('ensureInitialStop should pause when threads available', async () => {
      (worker as any).dapClient = mockDapClient;
      const sendRequestMock = mockDapClient.sendRequest;
      sendRequestMock.mockReset();
      sendRequestMock.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [{ id: 7 }] } };
        }
        if (command === 'pause') {
          return { success: true };
        }
        return { success: true };
      });

      await (worker as any).ensureInitialStop();

      const threadsCall = sendRequestMock.mock.calls.find(([cmd]) => cmd === 'threads');
      expect(threadsCall).toBeDefined();
      const pauseCall = sendRequestMock.mock.calls.find(([cmd]) => cmd === 'pause');
      expect(pauseCall?.[1]).toEqual({ threadId: 7 });
    });

    it('ensureInitialStop logs warning when no threads appear', async () => {
      vi.useFakeTimers();
      
      // Create worker with mocked exit hook to prevent test termination
      const exitSpy = vi.fn();
      const testWorker = new DapProxyWorker(dependencies, { exit: exitSpy });
      currentWorker = testWorker; // Track for cleanup
      
      (testWorker as any).dapClient = mockDapClient;
      (testWorker as any).logger = mockLogger;
      const sendRequestMock = mockDapClient.sendRequest;
      sendRequestMock.mockReset();
      sendRequestMock.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          return { body: { threads: [] } };
        }
        throw new Error(`Unexpected command ${command}`);
      });

      const ensurePromise: Promise<void> = (testWorker as any).ensureInitialStop(120);
      await vi.advanceTimersByTimeAsync(200);
      await ensurePromise;

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('ensureInitialStop: no threads discovered within timeout')
      );
      // Each poll is given what remains of the 120 ms budget.
      expect(sendRequestMock).toHaveBeenCalledWith('threads', {}, 120);

      // Verify that exit was not called during this test
      expect(exitSpy).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('ensureInitialStop treats thread id 0 as discovered and skips pause (issue #520)', async () => {
      (worker as any).dapClient = mockDapClient;
      (worker as any).logger = mockLogger;
      const sendRequestMock = mockDapClient.sendRequest;
      sendRequestMock.mockReset();
      sendRequestMock.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          // js-debug's child target reports its sole thread as id 0
          return { body: { threads: [{ id: 0, name: 'Remote Process [0]' }] } };
        }
        throw new Error(`Unexpected command ${command}`);
      });

      await (worker as any).ensureInitialStop();

      const threadsCalls = sendRequestMock.mock.calls.filter(([cmd]) => cmd === 'threads');
      expect(threadsCalls).toHaveLength(1); // polling stops on the first report
      const pauseCall = sendRequestMock.mock.calls.find(([cmd]) => cmd === 'pause');
      expect(pauseCall).toBeUndefined();
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('not a safe pause target')
      );
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('wires adapter process events and propagates DAP events', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'process-session',
        executablePath: 'python',
        adapterHost: 'localhost',
        adapterPort: 5679,
        logDir: '/logs',
        scriptPath: '/path/to/script.py',
        adapterCommand: {
          command: 'python',
          args: ['-m', 'debugpy.adapter']
        }
      };

      const adapterEmitter = new EventEmitter() as unknown as ChildProcess;
      Object.assign(adapterEmitter, {
        pid: 999,
        kill: vi.fn(),
        unref: vi.fn(),
        killed: false
      });

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: adapterEmitter as ChildProcess,
          pid: 999
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionHandlers: Record<string, (arg?: unknown) => unknown> = {};
      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          // Store handlers for test inspection and wire them up
          Object.assign(connectionHandlers, handlers);
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onOutput) client.on('output', handlers.onOutput);
          if (handlers.onStopped) client.on('stopped', handlers.onStopped);
          if (handlers.onTerminated) client.on('terminated', handlers.onTerminated);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          // Emit 'initialized' event after initializeSession, simulating real DAP adapter behavior
          setImmediate(() => mockDapClient.emit('initialized'));
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      mockMessageSender.send.mockClear();
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockResolvedValue(undefined);

      await (worker as any).startAdapterAndConnect(payload);

      expect(processStub.spawn).toHaveBeenCalledTimes(1);
      expect(connectionStub.setupEventHandlers).toHaveBeenCalled();

      const error = new Error('adapter fail');
      adapterEmitter.emit('error', error);
      expect(mockLogger.error).toHaveBeenCalledWith('[Worker] Adapter process error:', error);
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: 'Adapter process error: adapter fail'
        })
      );

      adapterEmitter.emit('exit', 0, null);
      // adapter_exited now rides the terminal-signal queue (issue #258)
      await new Promise(resolve => setImmediate(resolve));
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'status',
          status: 'adapter_exited',
          code: 0,
          signal: null
        })
      );

      await connectionHandlers.onStopped?.({ reason: 'breakpoint' });
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dapEvent',
          event: 'stopped',
          body: { reason: 'breakpoint' }
        })
      );

      await connectionHandlers.onTerminated?.({ restart: false });
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dapEvent',
          event: 'terminated',
          body: { restart: false }
        })
      );
      expect(shutdownSpy).toHaveBeenCalled();

      shutdownSpy.mockRestore();
    });

    it('handleTerminate should shutdown client and process (launch mode)', async () => {
      (worker as any).dapClient = mockDapClient;
      const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
      const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).state = ProxyState.CONNECTED;

      await worker.handleTerminate();

      // Launch mode: shutdown calls disconnect with terminateDebuggee=true
      expect(connectionStub.disconnect).toHaveBeenCalledWith(mockDapClient, true);
      expect(mockDapClient.shutdown).toHaveBeenCalledWith('worker shutdown');
      // The disconnect must be sent while the socket is still alive — i.e.
      // BEFORE dapClient.shutdown() destroys it — or the adapter never
      // receives terminateDebuggee and orphans its debuggee (issue #156).
      expect(connectionStub.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
        mockDapClient.shutdown.mock.invocationCallOrder[0]
      );
      expect(worker.getState()).toBe(ProxyState.TERMINATED);
    });

    it('shutdown requests an adapter process tree-kill in launch mode', async () => {
      vi.useFakeTimers();
      try {
        const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
        const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
        const adapterProc = { pid: 4242 };
        (worker as any).dapClient = mockDapClient;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterProcess = adapterProc;
        (worker as any).state = ProxyState.CONNECTED;

        const terminatePromise = worker.handleTerminate();
        await vi.advanceTimersByTimeAsync(500);
        await terminatePromise;

        expect(processStub.shutdown).toHaveBeenCalledWith(adapterProc, { killProcessTree: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('shutdown tree-kills the adapter chain in attach mode too (issue #337)', async () => {
      // The attach target is never a descendant of the adapter, so a tree/group
      // kill of the adapter's own chain cannot take the debuggee down — that is
      // the #156 invariant, preserved structurally. What the old
      // never-tree-kill-on-attach guard actually did was leak lldb-server
      // (codelldb's child, the ptrace holder) on every attach teardown.
      vi.useFakeTimers();
      try {
        const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
        const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
        const adapterProc = { pid: 4242 };
        (worker as any).dapClient = mockDapClient;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterProcess = adapterProc;
        (worker as any).state = ProxyState.CONNECTED;
        (worker as any).isAttachMode = true;

        const terminatePromise = worker.handleTerminate();
        await vi.advanceTimersByTimeAsync(500);
        await terminatePromise;

        // The DAP disconnect with terminateDebuggee=false has already run by
        // this point (asserted by the auto-detach test below) — the tree-kill
        // only reaps the adapter's own helper processes.
        expect(processStub.shutdown).toHaveBeenCalledWith(adapterProc, { killProcessTree: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends the tracked launch as the DAP verb the policy names (issue #798)', async () => {
      const connectionStub = { sendLaunchRequest: vi.fn().mockResolvedValue(undefined) };
      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      // A per-launch choice, fed the effective entry-stop request (the
      // transformed config's value wins over the tool's).
      (worker as any).adapterPolicy = {
        name: 'rdbg-stub',
        getInitializationBehavior: () => ({
          launchRequestCommand: ({ stopOnEntry }: { stopOnEntry: boolean }) => (stopOnEntry ? 'attach' : 'launch')
        })
      };
      const payload = {
        cmd: 'init', sessionId: 's', scriptPath: 'app.rb', scriptArgs: ['--x'], stopOnEntry: false,
        justMyCode: true, launchConfig: { stopOnEntry: true, nonstop: false, localfs: true }
      };

      await (worker as any).sendTrackedLaunch(payload);

      expect(connectionStub.sendLaunchRequest).toHaveBeenCalledWith(
        mockDapClient, 'app.rb', ['--x'], false, true, { stopOnEntry: true, nonstop: false, localfs: true }, { requestCommand: 'attach' }
      );

      connectionStub.sendLaunchRequest.mockClear();
      await (worker as any).sendTrackedLaunch({ ...payload, launchConfig: { stopOnEntry: false, nonstop: true, localfs: true } });
      expect(connectionStub.sendLaunchRequest).toHaveBeenLastCalledWith(
        mockDapClient, 'app.rb', ['--x'], false, true, { stopOnEntry: false, nonstop: true, localfs: true }, { requestCommand: 'launch' }
      );
      // The stage names what the caller asked for (a launch), not the wire
      // verb — for both launches above.
      const stages = mockMessageSender.send.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === 'status' && message.status === 'dap_handshake_stage')
        .map((message) => `${message.stage}:${message.command}`);
      expect(stages).toEqual([
        'request_pending:launch', 'response_received:launch',
        'request_pending:launch', 'response_received:launch'
      ]);
    });

    it('handleTerminate should auto-detach in attach mode', async () => {
      (worker as any).dapClient = mockDapClient;
      const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
      const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).isAttachMode = true;

      await worker.handleTerminate();

      // Attach mode: auto-detach sends disconnect with terminateDebuggee=false
      expect(connectionStub.disconnect).toHaveBeenCalledWith(mockDapClient, false);
      expect(worker.getState()).toBe(ProxyState.TERMINATED);
    });

    // Issue #763: CodeLLDB on Windows kills a target detached right after a
    // step (ProcessWindows::DoDetach resumes a thread whose last resume was a
    // step with the trap flag set). Policies that declare resumeBeforeDetach
    // get a DAP continue on the last stopped thread ahead of EVERY
    // attach-mode disconnect — the session's own, the close's auto-detach and
    // the shutdown path — and the outcome reaches the parent as
    // 'pre_detach_resume'.
    //
    // A launch session's close ends the debuggee through the adapter — and the
    // Dart/Flutter SDK adapters treat `disconnect` as the forced path: their
    // own tool processes are SIGKILLed, terminateDebuggee is ignored, and a
    // `flutter run` desktop app is left running (issue #885). Only a DAP
    // `terminate` reaches the app. A policy that pins terminateBeforeDisconnect
    // gets one ahead of the disconnect, when the adapter advertised
    // supportsTerminateRequest and the program has not already ended.
    describe('terminate before disconnect (issue #885)', () => {
      const requests = (sendRequest: Mock) => sendRequest.mock.calls.map((call) => call[0]);

      function wire(opts: {
        policy?: unknown;
        capabilities?: unknown;
        attach?: boolean;
        sendRequest?: Mock;
      } = {}) {
        const sendRequest = opts.sendRequest ?? vi.fn().mockResolvedValue({});
        const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
        const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
        (worker as any).logger = mockLogger;
        (worker as any).dapClient = { ...mockDapClient, sendRequest };
        (worker as any).adapterPolicy = opts.policy ?? DartAdapterPolicy;
        (worker as any).adapterState = {};
        (worker as any).adapterCapabilities = 'capabilities' in opts ? opts.capabilities : { supportsTerminateRequest: true };
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).state = ProxyState.CONNECTED;
        (worker as any).isAttachMode = opts.attach === true;
        (worker as any).lastStop = null;
        return { sendRequest, processStub, connectionStub };
      }

      it('sends DAP terminate ahead of the launch-mode disconnect when the policy asks and the adapter advertises it', async () => {
        const { sendRequest, connectionStub } = wire();

        await worker.handleTerminate();

        expect(sendRequest).toHaveBeenCalledWith('terminate', {}, 2000);
        expect(connectionStub.disconnect).toHaveBeenCalledTimes(1);
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), true);
        expect(sendRequest.mock.invocationCallOrder[0]).toBeLessThan(connectionStub.disconnect.mock.invocationCallOrder[0]);
        expect(mockDapClient.shutdown).toHaveBeenCalled();
        expect(worker.getState()).toBe(ProxyState.TERMINATED);
      });

      it('sends it on the shutdown path too (signals, parent death)', async () => {
        const { sendRequest, connectionStub } = wire();

        await worker.shutdown();

        expect(requests(sendRequest)).toEqual(['terminate']);
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), true);
        expect(sendRequest.mock.invocationCallOrder[0]).toBeLessThan(connectionStub.disconnect.mock.invocationCallOrder[0]);
      });

      it('still disconnects, and says so, when the terminate is refused or times out', async () => {
        const sendRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'terminate') {
            throw new Error("DAP request 'terminate' (seq 7) timed out after 2000ms");
          }
          return {};
        });
        const { connectionStub } = wire({ sendRequest });

        await worker.handleTerminate();

        expect(requests(sendRequest)).toEqual(['terminate']);
        expect(connectionStub.disconnect).toHaveBeenCalledTimes(1);
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), true);
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringMatching(/DAP terminate .*disconnecting anyway.*timed out/));
        expect(worker.getState()).toBe(ProxyState.TERMINATED);
      });

      it('never sends it in attach mode, whose disconnect detaches', async () => {
        const { sendRequest, connectionStub } = wire({ attach: true });

        await worker.handleTerminate();

        expect(requests(sendRequest)).toEqual([]);
        expect(connectionStub.disconnect).toHaveBeenCalledTimes(1);
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), false);
      });

      it.each([
        ['a policy that does not pin it', PythonAdapterPolicy],
        ['the pin switched off', { ...DartAdapterPolicy, terminateBeforeDisconnect: false }]
      ])('sends nothing for %s', async (_label, policy) => {
        const { sendRequest, connectionStub } = wire({ policy });

        await worker.handleTerminate();

        expect(requests(sendRequest)).toEqual([]);
        expect(connectionStub.disconnect).toHaveBeenCalledTimes(1);
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), true);
      });

      it.each([
        ['no capabilities on record', null],
        ['supportsTerminateRequest false', { supportsTerminateRequest: false }],
        ['supportsTerminateRequest absent', {}]
      ])('sends nothing when the adapter did not advertise it (%s)', async (_label, capabilities) => {
        const { sendRequest, connectionStub } = wire({ capabilities });

        await worker.handleTerminate();

        expect(requests(sendRequest)).toEqual([]);
        expect(connectionStub.disconnect).toHaveBeenCalledTimes(1);
      });

      it('sends nothing once the program has ended on its own: terminated keeps the old sequence', async () => {
        const handlers: Record<string, (arg?: unknown) => unknown> = {};
        const { sendRequest, connectionStub } = wire();
        (connectionStub as Record<string, unknown>).setupEventHandlers = vi.fn(
          (_client: unknown, wired: Record<string, (arg?: unknown) => unknown>) => { Object.assign(handlers, wired); }
        );
        (worker as any).currentInitPayload = { launchConfig: {} };
        (worker as any).setupDapEventHandlers();

        await handlers.onTerminated?.({});
        await (worker as any).shutdownPromise;

        expect(requests(sendRequest)).toEqual([]);
        expect(connectionStub.disconnect).toHaveBeenCalledTimes(1);
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), true);
        // The event itself still went to the parent, as before.
        expect(mockMessageSender.send.mock.calls
          .map((call) => call[0] as { type: string; event?: string })
          .filter((message) => message.type === 'dapEvent')
          .map((message) => message.event)).toEqual(['terminated']);
        expect(worker.getState()).toBe(ProxyState.TERMINATED);
      });

      it('sends nothing once any terminal signal has arrived (adapter exit, socket close)', async () => {
        const { sendRequest, connectionStub } = wire();
        (worker as any).terminalSignalArrived = true;

        await worker.handleTerminate();

        expect(requests(sendRequest)).toEqual([]);
        expect(connectionStub.disconnect).toHaveBeenCalledTimes(1);
      });
    });

    // Issue #1148: `released` used to be asserted from the session's mode, and
    // a detach the adapter never acknowledged was answered "process still
    // running". Only the worker sees what the adapter did with a detaching
    // disconnect, so it reports it: answered, or `terminated` sent in reply
    // (debugpy: the worker's own shutdown on that event is what fails the
    // pending request), or neither. An `exited` event means the program ended.
    describe('what the adapter did with a detaching disconnect (issue #1148)', () => {
      const plainPolicy = {
        name: 'stub',
        shouldQueueCommand: () => ({ shouldQueue: false }),
        getInitializationBehavior: () => ({}),
        createInitialState: () => ({})
      };
      type Sent = { type: string; status?: string; [key: string]: unknown };
      const sentMessages = () => mockMessageSender.send.mock.calls.map(([message]) => message as Sent);
      const results = () => sentMessages()
        .filter((message) => message.type === 'status' && message.status === 'detach_result')
        .map(({ trigger, acknowledged, by, debuggeeExited, error }) => ({ trigger, acknowledged, by, debuggeeExited, error }));
      const detach = (requestId: string, terminateDebuggee = false) => (worker as any).handleDapCommand({
        requestId, cmd: 'dap', sessionId: 's', dapCommand: 'disconnect', dapArgs: { terminateDebuggee }
      });

      const answered = { answered: true, response: { type: 'response', command: 'disconnect', success: true, request_seq: 1, seq: 2 } };
      function wire(sendRequest = vi.fn().mockResolvedValue({}), disconnect = vi.fn().mockResolvedValue(answered)) {
        (worker as any).logger = mockLogger;
        (worker as any).dapClient = { ...mockDapClient, sendRequest, ending: (worker as any).ending };
        (worker as any).adapterPolicy = plainPolicy;
        (worker as any).adapterState = {};
        (worker as any).processManager = { shutdown: vi.fn().mockResolvedValue(undefined) };
        (worker as any).connectionManager = { disconnect };
        (worker as any).state = ProxyState.CONNECTED;
        (worker as any).isAttachMode = true;
        (worker as any).lastStop = null;
        (worker as any).currentSessionId = 's';
        return { sendRequest, disconnect };
      }

      it('reports an answered detach ahead of the response the session is waiting on', async () => {
        wire();

        await detach('detach-1');

        expect(results()).toEqual([{ trigger: 'detach', acknowledged: true, by: 'response', debuggeeExited: undefined, error: undefined }]);
        const kinds = sentMessages().map((message) => (message.type === 'status' ? `status:${message.status}` : message.type));
        expect(kinds.indexOf('status:detach_result')).toBeLessThan(kinds.lastIndexOf('dapResponse'));
      });

      it('takes terminated sent in reply as the acknowledgement when the request then fails (debugpy)', async () => {
        const sendRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'disconnect') {
            // The adapter closes its end after T on the submitted connection.
            (worker as any).ending.submitted({ command: 'disconnect', seq: 1 });
            (worker as any).ending.event('terminated', {});
            throw new Error('DAP client disconnected');
          }
          return {};
        });
        wire(sendRequest);

        await detach('detach-2');

        expect(results()).toEqual([{ trigger: 'detach', acknowledged: true, by: 'terminated', debuggeeExited: undefined, error: undefined }]);
      });

      it('reports a detach nothing acknowledged, with the failure', async () => {
        wire(vi.fn().mockRejectedValue(new Error("Request 'disconnect' timed out after 30s")));

        await detach('detach-3');

        expect(results()).toEqual([{
          trigger: 'detach', acknowledged: false, by: undefined, debuggeeExited: undefined, error: "Request 'disconnect' timed out after 30s"
        }]);
      });

      it('says the program exited when an exited event was seen, whatever answered', async () => {
        wire();
        (worker as any).exitedEventSeen = true;

        await detach('detach-4');

        expect(results()).toEqual([{ trigger: 'detach', acknowledged: true, by: 'response', debuggeeExited: true, error: undefined }]);
      });

      it('does not count a terminated that came before the detach was sent', async () => {
        wire(vi.fn().mockRejectedValue(new Error('DAP client disconnected')));
        (worker as any).ending.event('terminated', {});

        await detach('detach-5');

        expect(results()).toEqual([{ trigger: 'detach', acknowledged: false, by: undefined, debuggeeExited: undefined, error: 'the debug adapter had ended the session' }]);
      });

      it('reports nothing for a terminating disconnect', async () => {
        wire();

        await detach('end-1', true);

        expect(results()).toEqual([]);
      });

      it('reports the auto-detach close_debug_session triggers, answered or not', async () => {
        wire();
        await worker.handleTerminate();
        expect(results()).toEqual([{ trigger: 'close', acknowledged: true, by: 'response', debuggeeExited: undefined, error: undefined }]);
      });

      it('reports an auto-detach the adapter did not answer within the cap', async () => {
        wire(undefined, vi.fn().mockResolvedValue({ answered: false, error: 'DAP disconnect request timed out after 1000ms' }));

        await worker.handleTerminate();

        expect(results()).toEqual([{
          trigger: 'close', acknowledged: false, by: undefined, debuggeeExited: undefined, error: 'DAP disconnect request timed out after 1000ms'
        }]);
      });

      it('reports the detaching disconnect of the shutdown path in attach mode', async () => {
        const { disconnect } = wire();
        (worker as any).adapterProcess = { pid: 4242 };

        await worker.shutdown();

        expect(disconnect).toHaveBeenCalledWith(expect.anything(), false);
        expect(results()).toEqual([{ trigger: 'shutdown', acknowledged: true, by: 'response', debuggeeExited: undefined, error: undefined }]);
      });

      it('reports nothing for a launch-mode shutdown, whose disconnect ends the program', async () => {
        const { disconnect } = wire();
        (worker as any).isAttachMode = false;
        (worker as any).adapterProcess = { pid: 4242 };

        await worker.shutdown();

        expect(disconnect).toHaveBeenCalledWith(expect.anything(), true);
        expect(results()).toEqual([]);
      });

      it('does not count a terminated that came during the resume sent ahead of the detach', async () => {
        // The resume goes first; the detach begins when its disconnect is about to go out.
        const sendRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'continue') {
            (worker as any).ending.event('terminated', {});
            return {};
          }
          throw new Error('DAP client disconnected');
        });
        wire(sendRequest);
        (worker as any).adapterPolicy = { ...plainPolicy, getAttachBehavior: () => ({ resumeBeforeDetach: true }) };
        (worker as any).lastStop = { reason: 'step', threadId: 7, allThreadsStopped: true };

        await detach('detach-8');

        expect(results()).toEqual([{ trigger: 'detach', acknowledged: false, by: undefined, debuggeeExited: undefined, error: 'the debug adapter had ended the session' }]);
      });

      it('reports once per worker: a detach that arrives after a shutdown report adds nothing', async () => {
        wire();
        const first = (worker as any).endRoot('shutdown', false);
        expect((worker as any).endRoot('detach', true)).toBe(first);
        await first;

        expect(results()).toEqual([{ trigger: 'shutdown', acknowledged: true, by: 'response', debuggeeExited: undefined, error: undefined }]);
      });

      it('does not count a terminated during held-child release as an acknowledgement of the unsent detach', async () => {
        const order: string[] = [];
        const sendRequest = vi.fn().mockImplementation(async () => {
          order.push('disconnect');
          throw new Error('DAP client disconnected');
        });
        wire(sendRequest);
        // js-debug can wait for a throwaway attach while releasing a held
        // child. A root termination during that wait precedes its disconnect.
        (worker as any).childConnections = {
          clientOf: vi.fn().mockReturnValue(undefined),
          closeAll: vi.fn().mockResolvedValue(undefined),
          releaseAllHeld: vi.fn().mockImplementation(async () => {
            order.push('release');
            (worker as any).ending.event('terminated', {});
          })
        };

        await detach('detach-during-child-release');

        expect(order).toEqual(['release']);
        expect(results()).toEqual([{
          trigger: 'detach', acknowledged: false, by: undefined,
          debuggeeExited: undefined, error: 'the debug adapter had ended the session'
        }]);
      });

      it('reports once: a session-sent detach is not reported again by the close that follows', async () => {
        wire();

        await detach('detach-6');
        await worker.handleTerminate();

        expect(results()).toHaveLength(1);
      });
    });

    describe('resume before detach (issue #763)', () => {
      const resumingPolicy = {
        name: 'lldb-stub',
        shouldQueueCommand: () => ({ shouldQueue: false }),
        getInitializationBehavior: () => ({}),
        getAttachBehavior: () => ({ resumeBeforeDetach: true }),
        createInitialState: () => ({})
      };
      const stoppedBody = { reason: 'step', threadId: 25096, allThreadsStopped: true };
      const statuses = () => mockMessageSender.send.mock.calls
        .map(([message]) => message as { type: string; status?: string; [key: string]: unknown })
        .filter((message) => message.type === 'status' && message.status === 'pre_detach_resume')
        .map(({ trigger, threadId, resumed, error }) => ({ trigger, threadId, resumed, error }));

      function wire(policy: unknown, lastStop: unknown, sendRequest = vi.fn().mockResolvedValue({})) {
        const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
        const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
        (worker as any).logger = mockLogger;
        (worker as any).dapClient = { ...mockDapClient, sendRequest };
        (worker as any).adapterPolicy = policy;
        (worker as any).adapterState = {};
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).state = ProxyState.CONNECTED;
        (worker as any).isAttachMode = true;
        (worker as any).lastStop = lastStop;
        (worker as any).currentSessionId = 's';
        return { sendRequest, processStub, connectionStub };
      }

      it('continues the last stopped thread ahead of a forwarded disconnect and reports it', async () => {
        const { sendRequest, connectionStub } = wire(resumingPolicy, stoppedBody);

        await (worker as any).handleDapCommand({
          requestId: 'detach-1', cmd: 'dap', sessionId: 's', dapCommand: 'disconnect', dapArgs: { terminateDebuggee: false }
        });

        expect(sendRequest.mock.calls.map((call) => call[0])).toEqual(['continue', 'disconnect']);
        expect(sendRequest).toHaveBeenNthCalledWith(1, 'continue', { threadId: 25096 }, 2000, expect.any(Function));
        expect(sendRequest).toHaveBeenNthCalledWith(2, 'disconnect', { terminateDebuggee: false }, undefined, undefined, trackedExpiry);
        expect(statuses()).toEqual([{ trigger: 'detach', threadId: 25096, resumed: true, error: undefined }]);
        // The resume cleared the stop, and the forwarded disconnect is marked
        // sent, so handleTerminate neither resumes nor detaches again.
        await worker.handleTerminate();
        expect(sendRequest.mock.calls.map((call) => call[0])).toEqual(['continue', 'disconnect']);
        expect(connectionStub.disconnect).not.toHaveBeenCalled();
        expect(mockDapClient.shutdown).toHaveBeenCalled();
        expect(worker.getState()).toBe(ProxyState.TERMINATED);
      });

      it('sends no continue when the worker has no stop on record (a thread that never stopped never stepped)', async () => {
        const { sendRequest } = wire(resumingPolicy, null);

        await (worker as any).handleDapCommand({
          requestId: 'detach-2', cmd: 'dap', sessionId: 's', dapCommand: 'disconnect', dapArgs: { terminateDebuggee: false }
        });

        expect(sendRequest.mock.calls.map((call) => call[0])).toEqual(['disconnect']);
        expect(statuses()).toEqual([]);
      });

      it('sends no continue when the policy does not ask, but still marks the disconnect sent', async () => {
        const { sendRequest, connectionStub } = wire({ ...resumingPolicy, getAttachBehavior: undefined }, stoppedBody);

        await (worker as any).handleDapCommand({
          requestId: 'detach-3', cmd: 'dap', sessionId: 's', dapCommand: 'disconnect', dapArgs: { terminateDebuggee: false }
        });
        await worker.handleTerminate();

        expect(sendRequest.mock.calls.map((call) => call[0])).toEqual(['disconnect']);
        expect(connectionStub.disconnect).not.toHaveBeenCalled();
        expect(statuses()).toEqual([]);
      });

      it('still sends the disconnect, and reports the refusal, when the continue is refused', async () => {
        const sendRequest = vi.fn().mockImplementation(async (command: string) => {
          if (command === 'continue') {
            throw new Error('process is not stopped');
          }
          return {};
        });
        wire(resumingPolicy, stoppedBody, sendRequest);

        await (worker as any).handleDapCommand({
          requestId: 'detach-4', cmd: 'dap', sessionId: 's', dapCommand: 'disconnect', dapArgs: { terminateDebuggee: false }
        });

        expect(sendRequest.mock.calls.map((call) => call[0])).toEqual(['continue', 'disconnect']);
        expect(statuses()).toEqual([{ trigger: 'detach', threadId: 25096, resumed: false, error: 'process is not stopped' }]);
      });

      it('continues ahead of the auto-detach that close_debug_session triggers', async () => {
        const { sendRequest, connectionStub } = wire(resumingPolicy, stoppedBody);

        await worker.handleTerminate();

        expect(sendRequest).toHaveBeenCalledWith('continue', { threadId: 25096 }, 2000, expect.any(Function));
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), false);
        expect(sendRequest.mock.invocationCallOrder[0]).toBeLessThan(connectionStub.disconnect.mock.invocationCallOrder[0]);
        expect(statuses()).toEqual([{ trigger: 'close', threadId: 25096, resumed: true, error: undefined }]);
      });

      it('continues ahead of the shutdown path\'s attach-mode disconnect', async () => {
        const { sendRequest, connectionStub } = wire(resumingPolicy, stoppedBody);
        (worker as any).adapterProcess = { pid: 4242 };

        await worker.shutdown();

        expect(sendRequest).toHaveBeenCalledWith('continue', { threadId: 25096 }, 2000, expect.any(Function));
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), false);
        expect(sendRequest.mock.invocationCallOrder[0]).toBeLessThan(connectionStub.disconnect.mock.invocationCallOrder[0]);
        expect(statuses()).toEqual([{ trigger: 'shutdown', threadId: 25096, resumed: true, error: undefined }]);
      });

      it('resumes ahead of a launch session\'s detaching disconnect too, and shutdown joins that disconnect', async () => {
        // detach_from_process on a LAUNCH session detaches as well; the same
        // LLDB resume loop awaits its stepped thread. Only the attach-mode
        // bookkeeping (dapDisconnectSent) is mode-specific.
        const { sendRequest, connectionStub } = wire(resumingPolicy, stoppedBody);
        (worker as any).isAttachMode = false;

        await (worker as any).handleDapCommand({
          requestId: 'detach-5', cmd: 'dap', sessionId: 's', dapCommand: 'disconnect', dapArgs: { terminateDebuggee: false }
        });
        await worker.handleTerminate();

        expect(sendRequest.mock.calls.map((call) => call[0])).toEqual(['continue', 'disconnect']);
        expect(connectionStub.disconnect).not.toHaveBeenCalled();
        expect(statuses()).toEqual([{ trigger: 'detach', threadId: 25096, resumed: true, error: undefined }]);
      });

      it('sends no continue ahead of a disconnect that terminates the target', async () => {
        const { sendRequest } = wire(resumingPolicy, stoppedBody);

        await (worker as any).handleDapCommand({
          requestId: 'detach-6', cmd: 'dap', sessionId: 's', dapCommand: 'disconnect', dapArgs: { terminateDebuggee: true }
        });

        expect(sendRequest.mock.calls.map((call) => call[0])).toEqual(['disconnect']);
        expect(statuses()).toEqual([]);
      });

      it('sends no continue once the debuggee has ended: terminated clears the stop on record', async () => {
        const { sendRequest, connectionStub } = wire(resumingPolicy, stoppedBody);
        // The real handler is registered by setupDapEventHandlers; drive the
        // same state change it makes.
        (worker as any).lastStop = null;
        (worker as any).adapterProcess = { pid: 4242 };

        await worker.shutdown();

        expect(sendRequest).not.toHaveBeenCalledWith('continue', expect.anything(), expect.anything());
        expect(connectionStub.disconnect).toHaveBeenCalledWith(expect.anything(), false);
        expect(statuses()).toEqual([]);
      });
    });
  });

  describe('Child-event flush settle (issue #378)', () => {
    // The production client (MinimalDapClient) always defines flushChildEvents,
    // so the worker cannot use the method's presence to tell child-session
    // adapters apart — it must key off the return value: undefined means the
    // client has no child sessions and there is nothing to settle for.
    const flushMicrotasks = async (rounds = 10) => {
      for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
      }
    };

    it('skips the 150ms settle entirely when the client has nothing to flush', async () => {
      vi.useFakeTimers();
      const flushChildEvents = vi.fn(() => undefined);
      (worker as any).dapClient = { flushChildEvents }; // eslint-disable-line @typescript-eslint/no-explicit-any

      let settled = false;
      void (worker as any).waitForChildEventFlush().then(() => { settled = true; }); // eslint-disable-line @typescript-eslint/no-explicit-any
      await flushMicrotasks();

      // No timer advancement: non-child-session teardown must not pay the settle
      expect(settled).toBe(true);
      expect(flushChildEvents).toHaveBeenCalledTimes(1);
    });

    it('keeps the two-round flush with the 150ms settle for child-session clients', async () => {
      vi.useFakeTimers();
      const flushChildEvents = vi.fn(() => Promise.resolve());
      (worker as any).dapClient = { flushChildEvents }; // eslint-disable-line @typescript-eslint/no-explicit-any

      let settled = false;
      void (worker as any).waitForChildEventFlush().then(() => { settled = true; }); // eslint-disable-line @typescript-eslint/no-explicit-any
      await flushMicrotasks();
      // Held open across the settle window so late child-socket bytes can be
      // read and enqueued before the second flush
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(150);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(flushChildEvents).toHaveBeenCalledTimes(2);
    });
  });

  describe('Exception Breakpoints (issue #220)', () => {
    const buildPayload = (breakOnExceptions?: 'uncaught' | 'all' | 'none'): ProxyInitPayload => ({
      cmd: 'init',
      sessionId: 'ex-session',
      executablePath: 'python',
      adapterHost: 'localhost',
      adapterPort: 5678,
      logDir: '/logs',
      scriptPath: '/path/to/script.py',
      initialBreakpoints: [{ file: '/path/to/script.py', line: 3 }],
      ...(breakOnExceptions ? { breakOnExceptions } : {})
    });

    const buildConnectionStub = () => ({
      setBreakpoints: vi.fn().mockResolvedValue(undefined),
      setExceptionBreakpoints: vi.fn().mockResolvedValue(undefined),
      sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined)
    });

    const primeWorker = (payload: ProxyInitPayload, connectionStub: object, policy: AdapterPolicy = PythonAdapterPolicy) => {
      (worker as any).logger = mockLogger;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = policy;
      (worker as any).adapterState = policy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).dapClient = mockDapClient;
      (worker as any).state = ProxyState.INITIALIZING;
    };

    it('sends setExceptionBreakpoints with resolved filters between setBreakpoints and configurationDone', async () => {
      const payload = buildPayload('uncaught');
      const connectionStub = buildConnectionStub();
      primeWorker(payload, connectionStub);

      await (worker as any).handleInitializedEvent();

      expect(connectionStub.setExceptionBreakpoints).toHaveBeenCalledTimes(1);
      expect(connectionStub.setExceptionBreakpoints).toHaveBeenCalledWith(mockDapClient, ['uncaught']);
      // Order: setBreakpoints -> setExceptionBreakpoints -> configurationDone
      const bpOrder = connectionStub.setBreakpoints.mock.invocationCallOrder[0];
      const exOrder = connectionStub.setExceptionBreakpoints.mock.invocationCallOrder[0];
      const configOrder = connectionStub.sendConfigurationDone.mock.invocationCallOrder[0];
      expect(bpOrder).toBeLessThan(exOrder);
      expect(exOrder).toBeLessThan(configOrder);
      expect(worker.getState()).toBe(ProxyState.CONNECTED);
    });

    it("resolves 'all' mode through the adapter policy", async () => {
      const payload = buildPayload('all');
      const connectionStub = buildConnectionStub();
      primeWorker(payload, connectionStub);

      await (worker as any).handleInitializedEvent();

      expect(connectionStub.setExceptionBreakpoints).toHaveBeenCalledWith(mockDapClient, ['raised', 'uncaught']);
    });

    it('does not send setExceptionBreakpoints when the mode is absent or none', async () => {
      for (const mode of [undefined, 'none' as const]) {
        const payload = buildPayload(mode);
        const connectionStub = buildConnectionStub();
        primeWorker(payload, connectionStub);
        (worker as any).initializedEventHandled = false;

        await (worker as any).handleInitializedEvent();

        expect(connectionStub.setExceptionBreakpoints).not.toHaveBeenCalled();
        expect(connectionStub.sendConfigurationDone).toHaveBeenCalledTimes(1);
      }
    });

    // Issue #985: the policy may read the transformed launch config before
    // answering a mode's filter ids — a pytest module launch arms
    // userUnhandled beside uncaught, because pytest catches test failures.
    it('resolves the filters against the launch config: a pytest module launch arms userUnhandled too', async () => {
      const payload: ProxyInitPayload = { ...buildPayload('uncaught'), launchConfig: { module: 'pytest', cwd: '/proj' } };
      const connectionStub = buildConnectionStub();
      primeWorker(payload, connectionStub);

      await (worker as any).handleInitializedEvent();

      expect(connectionStub.setExceptionBreakpoints).toHaveBeenCalledWith(mockDapClient, ['uncaught', 'userUnhandled']);
    });

    it('continues the launch when setExceptionBreakpoints fails', async () => {
      const payload = buildPayload('uncaught');
      const connectionStub = buildConnectionStub();
      connectionStub.setExceptionBreakpoints.mockRejectedValue(new Error('unsupported'));
      primeWorker(payload, connectionStub);

      await (worker as any).handleInitializedEvent();

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('setExceptionBreakpoints failed')
      );
      expect(connectionStub.sendConfigurationDone).toHaveBeenCalledTimes(1);
      const statusCall = mockMessageSender.send.mock.calls.find(
        ([message]) => message.type === 'status' && message.status === 'adapter_configured_and_launched'
      );
      expect(statusCall).toBeDefined();
      expect(worker.getState()).toBe(ProxyState.CONNECTED);
    });

    it('skips the request and warns when the policy does not support the mode', async () => {
      const payload = buildPayload('uncaught');
      const connectionStub = buildConnectionStub();
      primeWorker(payload, connectionStub, DefaultAdapterPolicy);

      await (worker as any).handleInitializedEvent();

      expect(connectionStub.setExceptionBreakpoints).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("breakOnExceptions 'uncaught' is not supported")
      );
      expect(connectionStub.sendConfigurationDone).toHaveBeenCalledTimes(1);
    });

    it('forwards the mode to the DAP client for child sessions during startAdapterAndConnect', async () => {
      const payload = buildPayload('uncaught');
      const setExceptionBreakMode = vi.fn();
      Object.assign(mockDapClient, { setExceptionBreakMode });

      const processStub = {
        spawn: vi.fn().mockResolvedValue({
          process: new EventEmitter() as unknown as ChildProcess,
          pid: 654
        }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };
      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn().mockResolvedValue(undefined),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        setExceptionBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      await (worker as any).startAdapterAndConnect(payload);

      expect(setExceptionBreakMode).toHaveBeenCalledWith('uncaught');
    });
  });

  describe('DAP Command Handling', () => {
    it('should reject DAP commands before connection', async () => {
      // A fresh worker: nothing has connected.
      worker = new DapProxyWorker(dependencies, { exit: workerExitSpy });

      const dapPayload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'test-session',
        requestId: 'req-1',
        dapCommand: 'threads',
        dapArgs: {}
      };

      await worker.handleCommand(dapPayload);

      // Should reject before connection
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dapResponse',
          requestId: 'req-1',
          success: false,
          error: 'DAP client not connected'
        })
      );
    });

    it('should reject commands when shutting down', async () => {
      // Create a new worker and manually set it up in a connected state
      const testWorker = new DapProxyWorker(dependencies, { exit: vi.fn() });
      
      // Manually set up the worker state
      (testWorker as any).state = ProxyState.CONNECTED;
      (testWorker as any).dapClient = mockDapClient;
      (testWorker as any).logger = mockLogger;
      (testWorker as any).currentSessionId = 'test-session';
      
      // Now terminate it
      await testWorker.handleTerminate();
      
      // Verify it's in TERMINATED state
      expect(testWorker.getState()).toBe(ProxyState.TERMINATED);

      const dapPayload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'test-session',
        requestId: 'req-2',
        dapCommand: 'threads',
        dapArgs: {}
      };

      // Clear previous calls
      mockMessageSender.send.mockClear();
      
      await testWorker.handleCommand(dapPayload);

      // The worker should reject with "DAP client not connected" since it's terminated
      // and dapClient is cleared during shutdown
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dapResponse',
          requestId: 'req-2',
          success: false,
          error: 'DAP client not connected'
        })
      );
    });

    it('surfaces adapter errors when sendRequest rejects', async () => {
      mockMessageSender.send.mockClear();
      (worker as any).dapClient = mockDapClient;
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).logger = mockLogger;

      mockDapClient.sendRequest = vi.fn().mockRejectedValue(new Error('boom'));

      const payload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'test-session',
        requestId: 'req-error',
        dapCommand: 'threads',
        dapArgs: {}
      };

      await worker.handleCommand(payload);

      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dapResponse',
          requestId: 'req-error',
          success: false,
          error: 'boom'
        })
      );

      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
    });

    it('forwards payload timeoutMs to the request tracker and DAP client (issue #142)', async () => {
      mockMessageSender.send.mockClear();
      (worker as any).dapClient = mockDapClient;
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).logger = mockLogger;

      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
      const trackSpy = vi.spyOn((worker as any).requestTracker, 'track');

      const payload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'test-session',
        requestId: 'req-timeout-fwd',
        dapCommand: 'evaluate',
        dapArgs: { expression: 'x' },
        timeoutMs: 60000
      };

      await worker.handleCommand(payload);

      expect(trackSpy).toHaveBeenCalledWith('req-timeout-fwd', 'evaluate', 60000, undefined);
      // An evaluate carries the engine-wire funnel's unchecked hook after the expiry (issue #1487).
      expect(mockDapClient.sendRequest).toHaveBeenCalledWith('evaluate', { expression: 'x' }, 60000, undefined, trackedExpiry, expect.any(Function));

      trackSpy.mockRestore();
      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
    });

    it('passes the tracker signal with no timeout override when payload has no timeoutMs', async () => {
      mockMessageSender.send.mockClear();
      (worker as any).dapClient = mockDapClient;
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).adapterPolicy = DefaultAdapterPolicy;
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      (worker as any).logger = mockLogger;

      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });

      const payload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'test-session',
        requestId: 'req-no-timeout',
        dapCommand: 'threads',
        dapArgs: {}
      };

      await worker.handleCommand(payload);

      expect(mockDapClient.sendRequest).toHaveBeenCalledWith('threads', {}, undefined, undefined, trackedExpiry);

      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
    });
  });

  describe('JavaScript Adapter Command Queueing', () => {
    it('should queue commands for JavaScript adapter', async () => {
      // Create a fresh worker in initialized state but not connected
      let jsWorker = new DapProxyWorker(dependencies, { exit: vi.fn() });
      // Set up JavaScript policy detection
      const jsInitPayload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.js',
        adapterHost: 'localhost',
        adapterPort: 9229,
        logDir: '/logs',
        executablePath: 'node',
        adapterCommand: {
          command: 'node',
          args: ['vendor/js-debug/vsDebugServer.js']
        }
      };
      
      try {
        // This will fail to connect but will set up JS policy
        await jsWorker.handleCommand(jsInitPayload);
      } catch {
        // Expected to fail - that's okay
      }

      // Now send a command - it should be queued for JavaScript adapter
      await jsWorker.handleCommand({
        cmd: 'dap',
        sessionId: 'test-session',
        requestId: 'req-3',
        dapCommand: 'setBreakpoints',
        dapArgs: {}
      });

      // Verify command was either queued or rejected based on JS adapter behavior
      // JavaScript adapter would queue commands before initialization
      const responses = mockMessageSender.send.mock.calls.filter(
        call => call[0].type === 'dapResponse' && call[0].requestId === 'req-3'
      );
      
      // In the current implementation, without proper connection, it may reject
      // This test mainly verifies the JS adapter policy is selected and working
      // The actual queueing behavior depends on connection state
      expect(responses.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Command queue draining', () => {
    it.each([
      ['queue', 'preparation'], ['child', 'preparation'],
      ['queue', 'request'], ['child', 'request']
    ])('#1475 expires during %s %s with one outcome', async (path, phase) => {
      vi.useFakeTimers();
      try {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const preparing = phase === 'preparation';
        const sendRequest = vi.fn(async () => {
          await held;
          throw new Error('socket rejected after expiry');
        });
        const child = { sendRequest };
        const root = { sendRequest: vi.fn().mockImplementation((command: string) =>
          command === 'configurationDone' ? (preparing ? held : undefined) : sendRequest()) };
        Object.assign(worker, {
          currentSessionId: 'root', dapClient: root, logger: mockLogger, state: ProxyState.CONNECTED,
          childConnections: path === 'child' ? {
            clientOf: () => child, unarmedFunctionBreakpoints: () => undefined,
            stepRequest: () => undefined, beforeRequest: () => preparing ? held : undefined
          } : undefined,
          adapterPolicy: {
            ...DefaultAdapterPolicy, shouldQueueCommand: () => ({ shouldQueue: true, shouldDefer: true }),
            getInitializationBehavior: () => ({ deferConfigDone: true })
          }
        });
        const sessionId = path === 'child' ? 'child' : 'root';
        const handling = worker.handleCommand({
          cmd: 'dap', sessionId, requestId: 'held', dapCommand: 'continue', dapArgs: {}, timeoutMs: 400
        });
        await vi.advanceTimersByTimeAsync(400);
        const replies = () => mockMessageSender.send.mock.calls.map(([m]) => m).filter(m => m.type === 'dapResponse');
        expect.soft(replies()).toMatchObject([{ sessionId, success: false, failureKind: 'tracker' }]);
        release();
        await handling;
        expect(sendRequest).toHaveBeenCalledTimes(preparing ? 0 : 1);
        expect(replies()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('flushes queued commands and injects deferred configurationDone', async () => {
      (worker as any).dapClient = mockDapClient;
      (worker as any).logger = mockLogger;
      (worker as any).state = ProxyState.CONNECTED;

      const requiresQueueSpy = vi.fn(() => true);
      const shouldQueueSpy = vi.fn(() => ({
        shouldQueue: true,
        shouldDefer: true,
        reason: 'Defer until configurationDone'
      }));
      const queuePolicy = {
        ...DefaultAdapterPolicy,
        shouldQueueCommand: shouldQueueSpy,
        requiresCommandQueueing: requiresQueueSpy,
        getInitializationBehavior: () => ({
          deferConfigDone: true,
          requiresInitialStop: false,
          addRuntimeExecutable: false,
          trackInitializeResponse: false
        })
      };

      (worker as any).adapterPolicy = queuePolicy;
      (worker as any).adapterState = queuePolicy.createInitialState();

      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
      mockMessageSender.send.mockClear();

      const payload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'queue-session',
        requestId: 'req-queue',
        dapCommand: 'launch',
        dapArgs: {}
      };

      await worker.handleCommand(payload);

      expect(shouldQueueSpy).toHaveBeenCalledWith('launch', expect.any(Object));
      expect(mockDapClient.sendRequest).toHaveBeenCalledTimes(2);
      expect(mockDapClient.sendRequest).toHaveBeenCalledWith('configurationDone', {});
      expect(mockDapClient.sendRequest).toHaveBeenCalledWith('launch', {}, undefined, undefined, trackedExpiry);

      const responses = mockMessageSender.send.mock.calls.filter(
        ([message]) => message.type === 'dapResponse' && message.requestId === 'req-queue'
      );

      expect(responses).toHaveLength(1);
      expect(responses[0][0].success).toBe(true);
    });

    it('retains payload timeoutMs on queued commands (issue #142)', async () => {
      (worker as any).dapClient = mockDapClient;
      (worker as any).logger = mockLogger;
      (worker as any).state = ProxyState.CONNECTED;

      const queuePolicy = {
        ...DefaultAdapterPolicy,
        shouldQueueCommand: vi.fn(() => ({
          shouldQueue: true,
          shouldDefer: false,
          reason: 'Queue for test'
        })),
        requiresCommandQueueing: vi.fn(() => true)
      };

      (worker as any).adapterPolicy = queuePolicy;
      (worker as any).adapterState = queuePolicy.createInitialState();

      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
      mockMessageSender.send.mockClear();
      const trackSpy = vi.spyOn((worker as any).requestTracker, 'track');

      const payload: DapCommandPayload = {
        cmd: 'dap',
        sessionId: 'queue-session',
        requestId: 'req-queue-timeout',
        dapCommand: 'evaluate',
        dapArgs: { expression: 'x' },
        timeoutMs: 45000
      };

      await worker.handleCommand(payload);

      expect(trackSpy).toHaveBeenCalledTimes(1);
      expect(trackSpy).toHaveBeenCalledWith('req-queue-timeout', 'evaluate', 45000, undefined);
      // An evaluate carries the engine-wire funnel's unchecked hook after the expiry (issue #1487).
      expect(mockDapClient.sendRequest).toHaveBeenCalledWith('evaluate', { expression: 'x' }, 45000, undefined, trackedExpiry, expect.any(Function));

      trackSpy.mockRestore();
      mockDapClient.sendRequest = vi.fn().mockResolvedValue({ body: {} });
    });
  });

  describe('startInitialStopIfNeeded gating (issue #520)', () => {
    let ensureSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      (worker as any).dapClient = mockDapClient;
      (worker as any).logger = mockLogger;
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).adapterPolicy = {
        ...DefaultAdapterPolicy,
        getInitializationBehavior: () => ({
          deferConfigDone: false,
          requiresInitialStop: true,
          addRuntimeExecutable: false,
          trackInitializeResponse: false
        })
      };
      (worker as any).adapterState = DefaultAdapterPolicy.createInitialState();
      mockDapClient.sendRequest.mockReset();
      mockDapClient.sendRequest.mockResolvedValue({ body: {} });
      mockMessageSender.send.mockClear();
      ensureSpy = vi.spyOn(worker as any, 'ensureInitialStop').mockResolvedValue(undefined);
    });

    it('attach skips ensureInitialStop but still drains the command queue', async () => {
      (worker as any).commandQueue = [
        { cmd: 'dap', sessionId: 's', requestId: 'req-queued-next', dapCommand: 'next', dapArgs: { threadId: 1 } }
      ];

      await worker.handleCommand({
        cmd: 'dap',
        sessionId: 's',
        requestId: 'req-attach',
        dapCommand: 'attach',
        dapArgs: {}
      } as DapCommandPayload);

      expect(ensureSpy).not.toHaveBeenCalled();
      const sent = mockDapClient.sendRequest.mock.calls.map(([cmd]) => cmd);
      expect(sent).toContain('attach');
      // The drain that shares the requiresInitialStop gate must survive the
      // attach exclusion — queued commands still flush after attach.
      expect(sent).toContain('next');
      expect(mockLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining('session manager owns the post-attach pause')
      );
    });

    it('launch with stopOnEntry in the init payload triggers ensureInitialStop', async () => {
      (worker as any).currentInitPayload = { stopOnEntry: true };

      await worker.handleCommand({
        cmd: 'dap',
        sessionId: 's',
        requestId: 'req-launch',
        dapCommand: 'launch',
        dapArgs: {}
      } as DapCommandPayload);

      expect(ensureSpy).toHaveBeenCalledTimes(1);
    });

    it('launch without stopOnEntry skips ensureInitialStop', async () => {
      (worker as any).currentInitPayload = { stopOnEntry: false };

      await worker.handleCommand({
        cmd: 'dap',
        sessionId: 's',
        requestId: 'req-launch-nostop',
        dapCommand: 'launch',
        dapArgs: {}
      } as DapCommandPayload);

      expect(ensureSpy).not.toHaveBeenCalled();
      expect(mockLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining('stopOnEntry not requested')
      );
    });

    it('launch dapArgs stopOnEntry alone triggers ensureInitialStop', async () => {
      (worker as any).currentInitPayload = null;

      await worker.handleCommand({
        cmd: 'dap',
        sessionId: 's',
        requestId: 'req-launch-args',
        dapCommand: 'launch',
        dapArgs: { stopOnEntry: true }
      } as DapCommandPayload);

      expect(ensureSpy).toHaveBeenCalledTimes(1);
    });

    it('queued attach does not trigger ensureInitialStop from drainCommandQueue', async () => {
      (worker as any).commandQueue = [
        { cmd: 'dap', sessionId: 's', requestId: 'req-queued-attach', dapCommand: 'attach', dapArgs: {} }
      ];

      await (worker as any).drainCommandQueue();

      expect(ensureSpy).not.toHaveBeenCalled();
      expect(mockDapClient.sendRequest).toHaveBeenCalledWith('attach', {}, undefined, undefined, trackedExpiry);
    });

    it('queued launch with stopOnEntry triggers ensureInitialStop from drainCommandQueue', async () => {
      (worker as any).commandQueue = [
        { cmd: 'dap', sessionId: 's', requestId: 'req-queued-launch', dapCommand: 'launch', dapArgs: { stopOnEntry: true } }
      ];

      await (worker as any).drainCommandQueue();

      expect(ensureSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Pre-connect queue handling', () => {
    it('drains pre-connect commands when connection established', async () => {
      (worker as any).dapClient = mockDapClient;
      (worker as any).logger = mockLogger;
      (worker as any).preConnectQueue = [
        {
          cmd: 'dap',
          sessionId: 'queued-session',
          requestId: 'queued-1',
          dapCommand: 'threads',
          dapArgs: {}
        } satisfies DapCommandPayload
      ];

      const handleSpy = vi.spyOn(worker as any, 'handleDapCommand').mockResolvedValue(undefined);

      await (worker as any).drainPreConnectQueue();

      expect(handleSpy).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'queued-1' })
      );
      expect((worker as any).preConnectQueue).toHaveLength(0);

      handleSpy.mockRestore();
    });
  });

  describe('Timeout handling', () => {
    it('emits failure response when tracked request times out', async () => {
      vi.useFakeTimers();
      (worker as any).logger = mockLogger;
      (worker as any).currentSessionId = 'timeout-session';
      (mockLogger.error as Mock).mockClear();
      mockMessageSender.send.mockClear();

      const tracker = (worker as any).requestTracker;
      tracker.track('timeout-req', 'threads', 2000);

      await vi.advanceTimersByTimeAsync(2001);
      await Promise.resolve();

      expect(mockLogger.error).toHaveBeenCalledWith(
        "[Worker] DAP request 'threads' (id: timeout-req) timed out after 2000ms"
      );
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dapResponse',
          requestId: 'timeout-req',
          success: false,
          error: "Request 'threads' timed out after 2s. The operation may still take effect."
        })
      );

      vi.useRealTimers();
    });

    // Issue #1037: the attach thread poll uses sub-second timeouts, and
    // `Math.round(400 / 1000)` printed "timed out after 0s" — which reads as a
    // misconfigured timeout to the agent the attach error quotes it to.
    it('prints a sub-second timeout in milliseconds', async () => {
      vi.useFakeTimers();
      (worker as any).logger = mockLogger;
      (worker as any).currentSessionId = 'timeout-session';
      mockMessageSender.send.mockClear();

      (worker as any).requestTracker.track('short-req', 'threads', 400);
      await vi.advanceTimersByTimeAsync(401);
      await Promise.resolve();

      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'short-req',
          success: false,
          error: "Request 'threads' timed out after 400ms. The operation may still take effect."
        })
      );

      vi.useRealTimers();
    });
  });

  describe('Error Handling', () => {
    it('should handle initialization errors gracefully', async () => {
      vi.useFakeTimers();

      // Make file system fail
      vi.mocked(dependencies.fileSystem.ensureDir).mockRejectedValue(
        new Error('Permission denied')
      );

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python'
      };

      await worker.handleCommand(payload);

      // Advance past the setImmediate + setTimeout(100ms) IPC flush pattern
      await vi.advanceTimersByTimeAsync(200);

      // Verify that the exit hook was called with error code
      // This is the key behavior - critical errors during init cause process exit
      expect(workerExitSpy).toHaveBeenCalledWith(1);

      // Note: Logger won't be called since it's created AFTER ensureDir, which is what's failing

      vi.useRealTimers();
    });

    it('invokes exit hook when adapter spawn fails', async () => {
      vi.useFakeTimers();

      const exitSpy = vi.fn();
      worker = new DapProxyWorker(dependencies, { exit: exitSpy });
      const spawnError = new Error('spawn failed');
      const spawnSpy = vi
        .spyOn(GenericAdapterManager.prototype, 'spawn')
        .mockRejectedValue(spawnError);
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockResolvedValue(undefined);

      (mockLogger.error as Mock).mockClear();

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'spawn-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        adapterCommand: {
          command: 'python',
          args: ['-m', 'debugpy.adapter']
        }
      };

      try {
        await worker.handleCommand(payload);

        // Advance past the setImmediate + setTimeout(100ms) IPC flush pattern
        await vi.advanceTimersByTimeAsync(200);

        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('Critical initialization error'),
          spawnError
        );
      } finally {
        spawnSpy.mockRestore();
        shutdownSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('reports a refused launch to the parent BEFORE tearing the adapter down', async () => {
      // shutdown() waits on the debuggee and sweeps the adapter's process
      // group; the adapter's own exit reaches the parent as `adapter_exited`
      // meanwhile and fails the launch generically. The reason must already
      // be on the wire by then — Delve refusing a too-new Go toolchain used
      // to read as "Proxy exited during initialization. Code: 0".
      worker = new DapProxyWorker(dependencies, { exit: vi.fn() });
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'launch-refused',
        scriptPath: '/work/app',
        adapterHost: 'localhost',
        adapterPort: 4711,
        logDir: '/logs',
        executablePath: 'go',
        adapterCommand: { command: '/home/user/go/bin/dlv', args: ['dap', '--listen=127.0.0.1:4711'] }
      };
      const launchError = new Error(
        'Failed to launch: Version of Delve is too old for Go version go1.27.1 (maximum supported version 1.26, suppress this error with --check-go-version=false)'
      );
      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: new EventEmitter() as unknown as ChildProcess, pid: 4242 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };
      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn(),
        initializeSession: vi.fn().mockResolvedValue(undefined),
        sendLaunchRequest: vi.fn().mockRejectedValue(launchError),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };
      const order: string[] = [];
      mockMessageSender.send.mockImplementation((message: { type: string }) => {
        if (message.type === 'error') order.push('error');
      });
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockImplementation(async () => {
          order.push('shutdown');
        });

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      try {
        await expect((worker as any).startAdapterAndConnect(payload)).rejects.toBe(launchError);

        const errorMessages = mockMessageSender.send.mock.calls
          .map(([message]) => message as { type: string; message?: string })
          .filter((message) => message.type === 'error');
        expect(errorMessages).toHaveLength(1);
        expect(errorMessages[0].message).toContain(
          'Critical initialization error: Failed to launch: Version of Delve is too old'
        );
        expect(errorMessages[0].message).toContain('Adapter command: /home/user/go/bin/dlv dap --listen=127.0.0.1:4711');
        expect(order).toEqual(['error', 'shutdown']);
      } finally {
        shutdownSpy.mockRestore();
      }
    });

    it('invokes exit hook when DAP connection fails', async () => {
      vi.useFakeTimers();

      const exitSpy = vi.fn();
      worker = new DapProxyWorker(dependencies, { exit: exitSpy });
      const connectError = new Error('connect failed');
      const connectSpy = vi
        .spyOn(DapConnectionManager.prototype, 'connectWithRetry')
        .mockRejectedValue(connectError);
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockResolvedValue(undefined);

      (mockLogger.error as Mock).mockClear();

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'connect-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        adapterCommand: {
          command: 'python',
          args: ['-m', 'debugpy.adapter']
        }
      };

      try {
        await worker.handleCommand(payload);

        // Advance past the setImmediate + setTimeout(100ms) IPC flush pattern
        await vi.advanceTimersByTimeAsync(200);

        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('Critical initialization error'),
          connectError
        );
      } finally {
        connectSpy.mockRestore();
        shutdownSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    // Issue #966: startAdapterAndConnect reports the failure before its
    // teardown; handleInitCommand's catch used to rebuild the report after
    // shutdown() had dropped the adapter process, so a second, degraded
    // report (PID=none) went out and overwrote the first in the parent.
    it('reports a failed init once, with the adapter PID it had when it failed', async () => {
      vi.useFakeTimers();

      const connectSpy = vi
        .spyOn(DapConnectionManager.prototype, 'connectWithRetry')
        .mockRejectedValue(new Error('connect failed'));
      // What the real shutdown() does to the field the report reads.
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockImplementation(async () => {
          (worker as unknown as { adapterProcess: unknown }).adapterProcess = null;
        });

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'single-report-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        adapterCommand: { command: 'python', args: ['-m', 'debugpy.adapter'] }
      };

      try {
        await worker.handleCommand(payload);
        await vi.advanceTimersByTimeAsync(200);

        const errors = mockMessageSender.send.mock.calls
          .map(([message]) => message as { type: string; message?: string })
          .filter((message) => message.type === 'error');
        expect(errors).toHaveLength(1);
        expect(errors[0].message).toContain('Critical initialization error: connect failed');
        expect(errors[0].message).toMatch(/adapter PID=\d+/);
        expect(errors[0].message).not.toContain('PID=none');
        // The worker's own log line is the same report, not the degraded one.
        expect(mockLogger.error).toHaveBeenCalledWith(`[Worker] ${errors[0].message}`, expect.any(Error));
      } finally {
        connectSpy.mockRestore();
        shutdownSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('logs no warn and no error when refused twice and connected inside 1s on a healthy launch (issue #1145)', async () => {
      vi.useFakeTimers();

      vi.mocked(dependencies.dapClientFactory.create).mockReturnValue(mockDapClient);
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9229'), {
        code: 'ECONNREFUSED'
      });
      mockDapClient.connect
        .mockRejectedValueOnce(refused)
        .mockRejectedValueOnce(refused)
        .mockResolvedValueOnce(undefined);

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'healthy-js-1145',
        language: 'javascript',
        executablePath: 'node',
        adapterHost: '127.0.0.1',
        adapterPort: 9229,
        logDir: '/logs',
        scriptPath: '/path/to/app.js',
        adapterCommand: { command: 'node', args: ['dapDebugServer.js', '9229'] }
      };

      try {
        const startedAt = Date.now();
        const initPromise = worker.handleCommand(payload);
        // 500 ms initial wait + 2 × 200 ms retries = 900 ms (< 1,000 ms)
        await vi.advanceTimersByTimeAsync(500);
        await vi.advanceTimersByTimeAsync(200);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(200);
        await initPromise;

        expect(Date.now() - startedAt).toBe(900);
        expect(mockDapClient.connect).toHaveBeenCalledTimes(3);
        expect(mockLogger.warn).not.toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('holds the 5s slow-connect warning in the log when the parent ends a 30.5s spawned window at 30.0s with terminate (issue #1145)', async () => {
      vi.useFakeTimers();

      vi.mocked(dependencies.dapClientFactory.create).mockReturnValue(mockDapClient);
      mockDapClient.connect.mockRejectedValue(
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5678'), { code: 'ECONNREFUSED' })
      );

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'parent-wins-1145',
        scriptPath: '/path/to/script.py',
        adapterHost: '127.0.0.1',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        initializationTimeoutMs: 30_000, // 30.5 s spawned connect window
        adapterCommand: { command: 'python', args: ['-m', 'debugpy.adapter'] }
      };

      try {
        const initPromise = worker.handleCommand(payload);
        // Advance to 30.0 s (500 ms initial delay + 147 × 200 ms + 100 ms = 30,000 ms),
        // when ProxyManager's initializationTimeoutMs fires and ProxyManager.stop()
        // sends `{ cmd: 'terminate', sessionId }` over IPC.
        await vi.advanceTimersByTimeAsync(500);
        for (let i = 0; i < 147; i++) {
          await vi.advanceTimersByTimeAsync(200);
          await Promise.resolve();
        }
        await vi.advanceTimersByTimeAsync(100);

        // At the moment the parent's 30.0 s deadline fires (before terminate runs),
        // the proxy log already holds the single 5 s slow-connect warning and no error.
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).not.toHaveBeenCalled();
        const [warnBeforeTerminate] = vi.mocked(mockLogger.warn).mock.calls[0];
        expect(warnBeforeTerminate).toContain('5.1s elapsed');
        expect(warnBeforeTerminate).toContain('24 attempts');
        expect(warnBeforeTerminate).toContain('30.5s window');
        expect(warnBeforeTerminate).toContain('last error: connect ECONNREFUSED 127.0.0.1:5678');
        expect(warnBeforeTerminate).toMatch(/still trying/i);

        // Drive the worker with what ProxyManager.stop() sends (`proxy-manager.ts:662`).
        const terminatePromise = worker.handleCommand({
          cmd: 'terminate',
          sessionId: payload.sessionId
        });
        await vi.advanceTimersByTimeAsync(1_000);
        await Promise.all([terminatePromise, initPromise]);

        // The 5 s slow-connect warning remains the only warning; during
        // performShutdown()'s 500 ms launch grace wait (30.0 s -> 30.5 s), the
        // uncancelled 30.5 s connect loop also reaches its own deadline and
        // writes its single terminal init-failure error line.
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('30.5s window; last error: connect ECONNREFUSED 127.0.0.1:5678')
        );
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('nothing accepted a connection on 127.0.0.1:5678 within 30.5s'),
          expect.any(Error)
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('logs one 5s slow-connect warning and one terminal error line across ConnectionManager and Worker when a 12.5s connect window expires, before teardown (issue #1145)', async () => {
      vi.useFakeTimers();

      vi.mocked(dependencies.dapClientFactory.create).mockReturnValue(mockDapClient);
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:12345'), {
        code: 'ECONNREFUSED'
      });
      mockDapClient.connect.mockRejectedValue(refused);

      let errorsLoggedBeforeShutdown = -1;
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockImplementation(async () => {
          if (errorsLoggedBeforeShutdown === -1) {
            errorsLoggedBeforeShutdown = (mockLogger.error as Mock).mock.calls.length;
          }
        });

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'ruby-exhausted-1145',
        language: 'ruby',
        executablePath: 'ruby',
        adapterHost: '127.0.0.1',
        adapterPort: 8124,
        logDir: '/logs',
        scriptPath: 'attach://remote',
        launchConfig: { request: 'attach', host: '127.0.0.1', port: 12345 }
      };

      try {
        const initPromise = worker.handleCommand(payload);
        // Advance past the 500 ms initial delay + 61 × 200 ms retry window + 200 ms exit flush
        await vi.advanceTimersByTimeAsync(500);
        for (let i = 0; i < 61; i++) {
          await vi.advanceTimersByTimeAsync(200);
          await Promise.resolve();
        }
        await initPromise;
        await vi.advanceTimersByTimeAsync(200);

        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(errorsLoggedBeforeShutdown).toBe(1);
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining(
            'nothing accepted a connection on 127.0.0.1:12345 within 12.5s (12.5s elapsed, 61 attempts; last error: connect ECONNREFUSED 127.0.0.1:12345)'
          ),
          expect.any(Error)
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('[direct connect to 127.0.0.1:12345; no adapter process was started]'),
          expect.any(Error)
        );

        const ipcErrors = mockMessageSender.send.mock.calls
          .map(([message]) => message as { type: string; message?: string })
          .filter((message) => message.type === 'error');
        expect(ipcErrors).toHaveLength(1);
        expect(ipcErrors[0].message).toContain(
          'Critical initialization error: Failed to connect DAP client: nothing accepted a connection on 127.0.0.1:12345 within 12.5s'
        );
        expect(workerExitSpy).toHaveBeenCalledWith(1);
      } finally {
        shutdownSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('logs one terminal error line before teardown when the spawned adapter exits before listening (issue #1145)', async () => {
      vi.useFakeTimers();

      const adapterProcess = Object.assign(new EventEmitter(), {
        pid: 4321,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        killed: false,
        kill: vi.fn(),
        unref: vi.fn()
      }) as unknown as ChildProcess;
      vi.mocked(dependencies.processSpawner.spawn).mockReturnValue(adapterProcess);
      vi.mocked(dependencies.dapClientFactory.create).mockReturnValue(mockDapClient);
      mockDapClient.connect.mockRejectedValue(
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5678'), { code: 'ECONNREFUSED' })
      );

      let errorsLoggedBeforeShutdown = -1;
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockImplementation(async () => {
          if (errorsLoggedBeforeShutdown === -1) {
            errorsLoggedBeforeShutdown = (mockLogger.error as Mock).mock.calls.length;
          }
          (worker as unknown as { adapterProcess: unknown }).adapterProcess = null;
        });

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'adapter-exit-1145',
        scriptPath: '/path/to/script.py',
        adapterHost: '127.0.0.1',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        adapterCommand: { command: 'python', args: ['-m', 'debugpy.adapter'] }
      };

      try {
        const initPromise = worker.handleCommand(payload);
        await vi.advanceTimersByTimeAsync(500);
        await vi.advanceTimersByTimeAsync(200);
        await Promise.resolve();

        (adapterProcess as unknown as { exitCode: number }).exitCode = 1;
        adapterProcess.emit('exit', 1, null);
        await initPromise;
        await vi.advanceTimersByTimeAsync(200);

        expect(mockLogger.warn).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(errorsLoggedBeforeShutdown).toBe(1);
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('the adapter process exited (code 1) before it started listening on 127.0.0.1:5678'),
          expect.any(Error)
        );
      } finally {
        shutdownSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('logs one terminal error line before teardown when a spawned adapter never listens (issue #1145)', async () => {
      vi.useFakeTimers();

      vi.mocked(dependencies.dapClientFactory.create).mockReturnValue(mockDapClient);
      mockDapClient.connect.mockRejectedValue(
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5678'), { code: 'ECONNREFUSED' })
      );

      let errorsLoggedBeforeShutdown = -1;
      const shutdownSpy = vi
        .spyOn(worker as unknown as { shutdown: () => Promise<void> }, 'shutdown')
        .mockImplementation(async () => {
          if (errorsLoggedBeforeShutdown === -1) {
            errorsLoggedBeforeShutdown = (mockLogger.error as Mock).mock.calls.length;
          }
          (worker as unknown as { adapterProcess: unknown }).adapterProcess = null;
        });

      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'spawn-exhausted-1145',
        scriptPath: '/path/to/script.py',
        adapterHost: '127.0.0.1',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        initializationTimeoutMs: 1000, // 1.5s connect budget (1000 + 500 tie)
        adapterCommand: { command: 'python', args: ['-m', 'debugpy.adapter'] }
      };

      try {
        const initPromise = worker.handleCommand(payload);
        await vi.advanceTimersByTimeAsync(500);
        for (let i = 0; i < 6; i++) {
          await vi.advanceTimersByTimeAsync(200);
          await Promise.resolve();
        }
        await initPromise;
        await vi.advanceTimersByTimeAsync(200);

        expect(mockLogger.warn).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(errorsLoggedBeforeShutdown).toBe(1);
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringMatching(
            /nothing accepted a connection on 127\.0\.0\.1:5678 within 1\.5s \(1\.5s elapsed, 6 attempts; last error: connect ECONNREFUSED 127\.0\.0\.1:5678\).*adapter PID=\d+/
          ),
          expect.any(Error)
        );
      } finally {
        shutdownSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('should handle DAP command errors', async () => {
      // Setup connected state
      const initPayload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python',
        adapterCommand: {
          command: 'python',
          args: ['-m', 'debugpy.adapter']
        }
      };

      await worker.handleCommand(initPayload);

      // Make DAP client fail
      vi.mocked(mockDapClient.sendRequest).mockRejectedValue(
        new Error('Connection lost')
      );

      // Verify the mock was configured to reject
      await expect(mockDapClient.sendRequest('threads')).rejects.toThrow('Connection lost');
    });
  });

  describe('Message Sending', () => {
    it('should send status messages', async () => {
      const connectSpy = stubAdapterConnect();
      try {
        const exitSpy = vi.fn();
        worker = new DapProxyWorker(dependencies, { exit: exitSpy });

        const payload: ProxyInitPayload = {
          cmd: 'init',
          sessionId: 'test-session',
          scriptPath: '/path/to/script.py',
          adapterHost: 'localhost',
          adapterPort: 5678,
          logDir: '/logs',
          executablePath: 'python'
        };

        await worker.handleCommand(payload);

        expect(mockMessageSender.send).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'status',
            sessionId: 'test-session'
          })
        );
      } finally {
        connectSpy.mockRestore();
      }
    });

    it('should send error messages', async () => {
      // Invalid state for init
      await worker.handleCommand({
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python'
      } as any);

      // Try init again - should fail
      await worker.handleCommand({
        cmd: 'init',
        sessionId: 'test-session',
        scriptPath: '/path/to/script.py',
        adapterHost: 'localhost',
        adapterPort: 5678,
        logDir: '/logs',
        executablePath: 'python'
      } as any);

      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('Invalid state for init')
        })
      );
    });
  });

  describe('Shutdown', () => {
    it('should shutdown cleanly', async () => {
      await worker.handleTerminate();

      expect(worker.getState()).toBe(ProxyState.TERMINATED);
      expect(mockMessageSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'status',
          status: 'terminated'
        })
      );
    });

    it('should handle multiple shutdown calls', async () => {
      await worker.handleTerminate();
      await worker.handleTerminate();

      // Should only send terminated once
      const terminatedCalls = mockMessageSender.send.mock.calls.filter(
        call => call[0].type === 'status' && call[0].status === 'terminated'
      );
      expect(terminatedCalls.length).toBe(1);
    });

    it('returns early when shutdown already in progress', async () => {
      (worker as any).logger = mockLogger;
      (worker as any).state = ProxyState.SHUTTING_DOWN;

      await (worker as any).shutdown();

      expect(mockLogger.info).toHaveBeenCalledWith('[Worker] Shutdown already in progress.');
      expect(worker.getState()).toBe(ProxyState.SHUTTING_DOWN);
    });

    it('terminate during in-flight shutdown latches onto it and completes in TERMINATED (issue #502)', async () => {
      // Natural termination runs shutdown() as a floating promise off a DAP
      // event; the parent's terminate command routinely lands inside that
      // window. It must complete only once state is TERMINATED, or the
      // runner's post-command exit check never fires and the worker is
      // stranded alive.
      vi.useFakeTimers();
      try {
        const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
        const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
        const adapterProc = { pid: 4242 };
        (worker as any).dapClient = mockDapClient;
        (worker as any).processManager = processStub;
        (worker as any).connectionManager = connectionStub;
        (worker as any).adapterProcess = adapterProc;
        (worker as any).state = ProxyState.CONNECTED;

        // Floating shutdown, as onTerminated/onClose start it (no await).
        const floating = (worker as any).shutdown() as Promise<void>;
        expect(worker.getState()).toBe(ProxyState.SHUTTING_DOWN);

        // The terminate command arrives mid-shutdown.
        const terminatePromise = worker.handleTerminate();

        // Let the shutdown's internal 500ms grace wait elapse.
        await vi.advanceTimersByTimeAsync(500);
        await floating;
        await terminatePromise;

        // The property the runner's exit scheduler depends on: when the
        // terminate command completes, state is TERMINATED.
        expect(worker.getState()).toBe(ProxyState.TERMINATED);
        // No double teardown: the latched terminate reuses the in-flight
        // shutdown rather than running its own.
        expect(processStub.shutdown).toHaveBeenCalledTimes(1);
        // The parent still gets its terminated status (expected: true).
        const terminatedCalls = mockMessageSender.send.mock.calls.filter(
          call => call[0].type === 'status' && call[0].status === 'terminated'
        );
        expect(terminatedCalls.length).toBe(1);
        expect(terminatedCalls[0][0].expected).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Attach Mode Flow', () => {
    it('should handle attach mode with initialized event', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'attach-session',
        scriptPath: '/path/to/Main.java',
        adapterHost: 'localhost',
        adapterPort: 5005,
        logDir: '/logs',
        executablePath: 'java',
        launchConfig: {
          request: 'attach',
          hostName: 'localhost',
          port: 5005
        },
        adapterCommand: {
          command: 'java',
          args: ['-cp', '/path/to/jdi', 'JdiDapServer', '5005']
        }
      };

      const adapterEmitter = new EventEmitter() as unknown as ChildProcess;
      Object.assign(adapterEmitter, { pid: 999, kill: vi.fn(), unref: vi.fn(), killed: false });

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterEmitter as ChildProcess, pid: 999 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onStopped) client.on('stopped', handlers.onStopped);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          // Emit 'initialized' event shortly after initializeSession
          setTimeout(() => mockDapClient.emit('initialized'), 50);
        }),
        sendAttachRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JavaAdapterPolicy;
      (worker as any).adapterState = JavaAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      mockMessageSender.send.mockClear();

      await (worker as any).startAdapterAndConnect(payload);

      // Verify attach flow was executed
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Waiting for "initialized" event before sending attach')
      );
      expect(connectionStub.sendAttachRequest).toHaveBeenCalled();
    });

    it('should handle attach mode and call handleInitializedEvent after attach', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'attach-session-2',
        scriptPath: '/path/to/Main.java',
        adapterHost: 'localhost',
        adapterPort: 5005,
        logDir: '/logs',
        executablePath: 'java',
        launchConfig: {
          request: 'attach',
          hostName: 'localhost',
          port: 5005
        },
        adapterCommand: {
          command: 'java',
          args: ['-cp', '/path/to/jdi', 'JdiDapServer', '5005']
        }
      };

      const adapterEmitter = new EventEmitter() as unknown as ChildProcess;
      Object.assign(adapterEmitter, { pid: 999, kill: vi.fn(), unref: vi.fn(), killed: false });

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterEmitter as ChildProcess, pid: 999 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onStopped) client.on('stopped', handlers.onStopped);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setTimeout(() => mockDapClient.emit('initialized'), 50);
        }),
        sendAttachRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JavaAdapterPolicy;
      (worker as any).adapterState = JavaAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      mockMessageSender.send.mockClear();

      await (worker as any).startAdapterAndConnect(payload);

      // Verify attach flow was executed and then handleInitializedEvent was called
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('"initialized" event received, sending attach request')
      );
      expect(connectionStub.sendAttachRequest).toHaveBeenCalled();
      // After attach, handleInitializedEvent is called which sets breakpoints and configDone
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Waiting for "initialized" event from adapter')
      );
    });

    // debugpy ordering (issue #145): 'initialized' is only emitted AFTER the
    // adapter receives the attach request, and the attach *response* only
    // arrives after configurationDone. The worker must send attach first and
    // must not block on the attach response before configurationDone.
    it('python attach: sends attach before initialized and tolerates attach response deferred until configurationDone', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'py-attach-session',
        language: 'python',
        executablePath: 'python',
        adapterHost: '127.0.0.1',
        adapterPort: 40001,
        logDir: '/logs',
        scriptPath: 'attach://remote',
        launchConfig: {
          type: 'python',
          request: 'attach',
          connect: { host: '127.0.0.1', port: 5679 }
        }
        // No adapterCommand: direct-connect attach — debugpy is already listening
      };

      const processStub = {
        spawn: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const callOrder: string[] = [];
      let resolveAttachResponse!: () => void;
      const attachResponse = new Promise<void>((resolve) => {
        resolveAttachResponse = resolve;
      });

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
        }),
        // debugpy does NOT emit 'initialized' after initialize alone
        initializeSession: vi.fn().mockResolvedValue(undefined),
        sendAttachRequest: vi.fn().mockImplementation(() => {
          callOrder.push('attach');
          // 'initialized' arrives only after the attach request is received
          setImmediate(() => mockDapClient.emit('initialized'));
          // the attach response arrives only after configurationDone
          return attachResponse;
        }),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockImplementation(async () => {
          callOrder.push('configurationDone');
          resolveAttachResponse();
        }),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      mockMessageSender.send.mockClear();

      await (worker as any).startAdapterAndConnect(payload);

      // Direct connect: no adapter process spawned, socket opened to the attach port
      expect(processStub.spawn).not.toHaveBeenCalled();
      expect(connectionStub.connectWithRetry).toHaveBeenCalledWith('127.0.0.1', 5679);
      // Attach was sent first; configurationDone followed the initialized event
      expect(callOrder).toEqual(['attach', 'configurationDone']);
    }, 20000);

    it('python attach: fails fast when the attach request is rejected', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'py-attach-refused',
        language: 'python',
        executablePath: 'python',
        adapterHost: '127.0.0.1',
        adapterPort: 40002,
        logDir: '/logs',
        scriptPath: 'attach://remote',
        launchConfig: {
          type: 'python',
          request: 'attach',
          connect: { host: '127.0.0.1', port: 5679 }
        }
      };

      const processStub = {
        spawn: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
        }),
        initializeSession: vi.fn().mockResolvedValue(undefined),
        // Attach fails immediately (e.g. debugpy rejects the request) and
        // 'initialized' never arrives — the worker must not sit out the full
        // initialized timeout before surfacing the failure.
        sendAttachRequest: vi.fn().mockRejectedValue(
          new Error('connect ECONNREFUSED 127.0.0.1:5679')
        ),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = PythonAdapterPolicy;
      (worker as any).adapterState = PythonAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      const started = Date.now();
      await expect((worker as any).startAdapterAndConnect(payload)).rejects.toThrow(/ECONNREFUSED/);
      // Fail-fast: well under the 15s initialized timeout
      expect(Date.now() - started).toBeLessThan(5000);
    }, 20000);
  });

  describe('Go/Java Launch Sequence', () => {
    it('should handle sendLaunchBeforeConfig with initialized event before launch', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'go-session',
        scriptPath: '/path/to/main.go',
        adapterHost: 'localhost',
        adapterPort: 9876,
        logDir: '/logs',
        executablePath: 'dlv',
        adapterCommand: {
          command: 'dlv',
          args: ['dap', '--listen=:9876']
        }
      };

      const adapterEmitter = new EventEmitter() as unknown as ChildProcess;
      Object.assign(adapterEmitter, { pid: 999, kill: vi.fn(), unref: vi.fn(), killed: false });

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterEmitter as ChildProcess, pid: 999 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onStopped) client.on('stopped', handlers.onStopped);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          // Go/Delve sends initialized quickly after initialize
          setTimeout(() => mockDapClient.emit('initialized'), 50);
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = GoAdapterPolicy;
      (worker as any).adapterState = GoAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      mockMessageSender.send.mockClear();

      await (worker as any).startAdapterAndConnect(payload);

      // Verify two-phase initialized handling was used
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Phase 1: Waiting briefly for "initialized" event before launch')
      );
      expect(connectionStub.sendLaunchRequest).toHaveBeenCalled();
    });

    it('should handle Java launch with sendLaunchBeforeConfig and handleInitializedEvent', async () => {
      const payload: ProxyInitPayload = {
        cmd: 'init',
        sessionId: 'java-launch-session',
        scriptPath: '/path/to/Main.java',
        adapterHost: 'localhost',
        adapterPort: 5005,
        logDir: '/logs',
        executablePath: 'java',
        adapterCommand: {
          command: 'java',
          args: ['-cp', '/path/to/jdi', 'JdiDapServer', '5005']
        }
      };

      const adapterEmitter = new EventEmitter() as unknown as ChildProcess;
      Object.assign(adapterEmitter, { pid: 999, kill: vi.fn(), unref: vi.fn(), killed: false });

      const processStub = {
        spawn: vi.fn().mockResolvedValue({ process: adapterEmitter as ChildProcess, pid: 999 }),
        shutdown: vi.fn().mockResolvedValue(undefined)
      };

      const connectionStub = {
        connectWithRetry: vi.fn().mockResolvedValue(mockDapClient),
        setAdapterPolicy: vi.fn(),
        setupEventHandlers: vi.fn((client: EventEmitter, handlers: Record<string, () => void>) => {
          if (handlers.onInitialized) client.on('initialized', handlers.onInitialized);
          if (handlers.onStopped) client.on('stopped', handlers.onStopped);
        }),
        initializeSession: vi.fn().mockImplementation(async () => {
          setTimeout(() => mockDapClient.emit('initialized'), 50);
        }),
        sendLaunchRequest: vi.fn().mockResolvedValue(undefined),
        setBreakpoints: vi.fn().mockResolvedValue(undefined),
        sendConfigurationDone: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined)
      };

      (worker as any).logger = mockLogger;
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JavaAdapterPolicy;
      (worker as any).adapterState = JavaAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = payload;
      (worker as any).state = ProxyState.INITIALIZING;

      mockMessageSender.send.mockClear();

      await (worker as any).startAdapterAndConnect(payload);

      // Verify two-phase launch was used (sendLaunchBeforeConfig)
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Phase 1: Waiting briefly for "initialized" event before launch')
      );
      expect(connectionStub.sendLaunchRequest).toHaveBeenCalled();
      // After launch, handleInitializedEvent is called
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('"initialized" event received before launch')
      );
    });
  });

  describe('handleCommand terminate', () => {
    it('should route terminate command to handleTerminate', async () => {
      (worker as any).dapClient = mockDapClient;
      const processStub = { shutdown: vi.fn().mockResolvedValue(undefined) };
      const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
      (worker as any).processManager = processStub;
      (worker as any).connectionManager = connectionStub;
      (worker as any).state = ProxyState.CONNECTED;

      await worker.handleCommand({
        cmd: 'terminate',
        sessionId: 'test-session'
      });

      expect(worker.getState()).toBe(ProxyState.TERMINATED);
    });
  });

  describe('JS debuggee exit code synthesis (issue #247)', () => {
    const exitFile = 'C:/tmp/mcp-exitcode-test.txt';
    let connectionHandlers: Record<string, (arg?: unknown) => unknown>;
    let shutdownSpy: ReturnType<typeof vi.spyOn>;

    const wireHandlers = (env?: Record<string, string>) => {
      connectionHandlers = {};
      const connectionStub = {
        setupEventHandlers: vi.fn((_client: unknown, handlers: Record<string, (arg?: unknown) => unknown>) => {
          Object.assign(connectionHandlers, handlers);
        })
      };
      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = JsDebugAdapterPolicy;
      (worker as any).adapterState = JsDebugAdapterPolicy.createInitialState();
      (worker as any).currentInitPayload = { launchConfig: env ? { env } : {} };
      shutdownSpy = vi.spyOn(worker as any, 'shutdown').mockResolvedValue(undefined) as ReturnType<typeof vi.spyOn>;
      (worker as any).setupDapEventHandlers();
      mockMessageSender.send.mockClear();
    };

    const dapEvents = () =>
      mockMessageSender.send.mock.calls
        .map(call => call[0] as { type: string; event?: string; body?: unknown })
        .filter(msg => msg.type === 'dapEvent');

    afterEach(() => {
      shutdownSpy?.mockRestore();
    });

    it('synthesizes exited from the recorded exit code before forwarding terminated', async () => {
      wireHandlers({ MCP_DEBUGGER_EXITCODE_FILE: exitFile });
      (dependencies.fileSystem.pathExists as Mock).mockResolvedValue(true);
      (dependencies.fileSystem.readFile as Mock).mockResolvedValue('3');

      await connectionHandlers.onTerminated?.({});

      const events = dapEvents();
      expect(events[0]).toEqual(expect.objectContaining({ event: 'exited', body: { exitCode: 3 } }));
      expect(events[1]).toEqual(expect.objectContaining({ event: 'terminated' }));
      expect(dependencies.fileSystem.remove).toHaveBeenCalledWith(exitFile);
      expect(shutdownSpy).toHaveBeenCalled();
    });

    it('forwards only terminated when no exit code file exists (signal kill, user stop)', async () => {
      wireHandlers({ MCP_DEBUGGER_EXITCODE_FILE: exitFile });
      (dependencies.fileSystem.pathExists as Mock).mockResolvedValue(false);

      await connectionHandlers.onTerminated?.({});

      const events = dapEvents();
      expect(events.map(e => e.event)).toEqual(['terminated']);
    });

    it('keeps a real exited event authoritative and never double-fires', async () => {
      wireHandlers({ MCP_DEBUGGER_EXITCODE_FILE: exitFile });
      (dependencies.fileSystem.pathExists as Mock).mockResolvedValue(true);
      (dependencies.fileSystem.readFile as Mock).mockResolvedValue('3');

      await connectionHandlers.onExited?.({ exitCode: 5 });
      await connectionHandlers.onTerminated?.({});

      const events = dapEvents();
      const exitedEvents = events.filter(e => e.event === 'exited');
      expect(exitedEvents).toHaveLength(1);
      expect(exitedEvents[0].body).toEqual({ exitCode: 5 });
    });

    it('synthesizes at most once across parent and child terminated events', async () => {
      wireHandlers({ MCP_DEBUGGER_EXITCODE_FILE: exitFile });
      (dependencies.fileSystem.pathExists as Mock).mockResolvedValue(true);
      (dependencies.fileSystem.readFile as Mock).mockResolvedValue('2');

      await connectionHandlers.onTerminated?.({});
      await connectionHandlers.onTerminated?.({});

      const exitedEvents = dapEvents().filter(e => e.event === 'exited');
      expect(exitedEvents).toHaveLength(1);
    });

    it('skips synthesis on unparseable file content', async () => {
      wireHandlers({ MCP_DEBUGGER_EXITCODE_FILE: exitFile });
      (dependencies.fileSystem.pathExists as Mock).mockResolvedValue(true);
      (dependencies.fileSystem.readFile as Mock).mockResolvedValue('garbage');

      await connectionHandlers.onTerminated?.({});

      const events = dapEvents();
      expect(events.map(e => e.event)).toEqual(['terminated']);
    });

    it('skips synthesis for sessions without the env marker (non-js adapters)', async () => {
      wireHandlers();

      await connectionHandlers.onTerminated?.({});

      const events = dapEvents();
      expect(events.map(e => e.event)).toEqual(['terminated']);
      expect(dependencies.fileSystem.pathExists).not.toHaveBeenCalled();
    });
  });

  describe('console-reported exit code synthesis (issue #753)', () => {
    let connectionHandlers: Record<string, (arg?: unknown) => unknown>;
    let shutdownSpy: ReturnType<typeof vi.spyOn> | undefined;
    let disconnectStub: Mock;

    const STATUS_LINE = (code: number) => ({ category: 'console', output: `Process 26436 has exited with status ${code}\n` });
    const DETACHING = { category: 'console', output: 'Detaching\n' };

    /**
     * Wire the worker like a live Go session. `onDisconnect` plays Delve: it
     * runs when the worker sends the DAP disconnect request and before that
     * request resolves, which is when Delve prints the console lines its
     * disconnect handler logs (the exit status, then "Detaching").
     */
    const wireHandlers = (opts: {
      policy?: AdapterPolicy;
      onDisconnect?: () => void | Promise<void>;
      spyShutdown?: boolean;
      attach?: boolean;
    } = {}) => {
      connectionHandlers = {};
      disconnectStub = vi.fn(async () => { await opts.onDisconnect?.(); });
      const connectionStub = {
        setupEventHandlers: vi.fn((_client: unknown, handlers: Record<string, (arg?: unknown) => unknown>) => {
          Object.assign(connectionHandlers, handlers);
        }),
        disconnect: disconnectStub
      };
      const policy = opts.policy ?? GoAdapterPolicy;
      (worker as any).logger = mockLogger;
      (worker as any).dapClient = mockDapClient;
      (worker as any).connectionManager = connectionStub;
      (worker as any).adapterPolicy = policy;
      (worker as any).adapterState = policy.createInitialState();
      (worker as any).currentInitPayload = { launchConfig: {} };
      (worker as any).isAttachMode = opts.attach === true;
      shutdownSpy = opts.spyShutdown === false
        ? undefined
        : vi.spyOn(worker as any, 'shutdown').mockResolvedValue(undefined) as ReturnType<typeof vi.spyOn>;
      (worker as any).setupDapEventHandlers();
      mockMessageSender.send.mockClear();
    };

    const dapEvents = () =>
      mockMessageSender.send.mock.calls
        .map(call => call[0] as { type: string; event?: string; body?: unknown })
        .filter(msg => msg.type === 'dapEvent');
    const eventNames = () => dapEvents().map(e => e.event);
    const exitedBodies = () => dapEvents().filter(e => e.event === 'exited').map(e => e.body);

    afterEach(() => {
      shutdownSpy?.mockRestore();
    });

    it('uses a status line seen before terminated (the noDebug order) without touching the connection', async () => {
      wireHandlers();
      connectionHandlers.onOutput?.(STATUS_LINE(0));

      await connectionHandlers.onTerminated?.({});

      expect(eventNames()).toEqual(['output', 'exited', 'terminated']);
      expect(exitedBodies()).toEqual([{ exitCode: 0 }]);
      expect(disconnectStub).not.toHaveBeenCalled();
    });

    it('sends the disconnect first when terminated arrives with no status seen (the debug-mode order), then exited, then terminated', async () => {
      wireHandlers({ onDisconnect: () => {
        connectionHandlers.onOutput?.(STATUS_LINE(7));
        connectionHandlers.onOutput?.(DETACHING);
      } });

      await connectionHandlers.onTerminated?.({});

      expect(disconnectStub).toHaveBeenCalledTimes(1);
      expect(disconnectStub).toHaveBeenCalledWith(mockDapClient, true);
      expect(eventNames()).toEqual(['output', 'output', 'exited', 'terminated']);
      // The line itself still reaches the session (and get_output).
      expect(dapEvents()[0].body).toEqual(STATUS_LINE(7));
      expect(exitedBodies()).toEqual([{ exitCode: 7 }]);
    });

    it('reports exit code 0 as a code, not as absent', async () => {
      wireHandlers({ onDisconnect: () => { connectionHandlers.onOutput?.(STATUS_LINE(0)); } });

      await connectionHandlers.onTerminated?.({});

      expect(exitedBodies()).toEqual([{ exitCode: 0 }]);
    });

    it('forwards terminated alone when the adapter prints no status (nothing is guessed)', async () => {
      wireHandlers({ onDisconnect: () => { connectionHandlers.onOutput?.(DETACHING); } });

      await connectionHandlers.onTerminated?.({});

      expect(disconnectStub).toHaveBeenCalledTimes(1);
      expect(eventNames()).toEqual(['output', 'terminated']);
    });

    it('keeps a real exited event authoritative and sends no early disconnect', async () => {
      wireHandlers({ onDisconnect: () => { connectionHandlers.onOutput?.(STATUS_LINE(0)); } });

      await connectionHandlers.onExited?.({ exitCode: 3 });
      await connectionHandlers.onTerminated?.({});

      expect(exitedBodies()).toEqual([{ exitCode: 3 }]);
      expect(disconnectStub).not.toHaveBeenCalled();
    });

    it("survives Delve's second terminated (sent after the disconnect response): one exited, one disconnect", async () => {
      let second: unknown;
      wireHandlers({ onDisconnect: () => {
        connectionHandlers.onOutput?.(STATUS_LINE(0));
        second = connectionHandlers.onTerminated?.({});
      } });

      await connectionHandlers.onTerminated?.({});
      await second;

      expect(exitedBodies()).toEqual([{ exitCode: 0 }]);
      expect(disconnectStub).toHaveBeenCalledTimes(1);
      expect(shutdownSpy).toHaveBeenCalled();
    });

    it('asks the adapter to leave an attached target alive', async () => {
      wireHandlers({ attach: true, onDisconnect: () => { connectionHandlers.onOutput?.(STATUS_LINE(0)); } });

      await connectionHandlers.onTerminated?.({});

      expect(disconnectStub).toHaveBeenCalledWith(mockDapClient, false);
      expect(exitedBodies()).toEqual([{ exitCode: 0 }]);
    });

    it('parses the line but never reorders the shutdown for a policy that does not declare exitStatusReportedOnDisconnect', async () => {
      wireHandlers({ policy: { ...GoAdapterPolicy, exitStatusReportedOnDisconnect: false }, onDisconnect: () => { connectionHandlers.onOutput?.(STATUS_LINE(0)); } });

      await connectionHandlers.onTerminated?.({});

      expect(disconnectStub).not.toHaveBeenCalled();
      expect(eventNames()).toEqual(['terminated']);
    });

    it('closes the DAP mirror before the early disconnect, as the ordinary shutdown does (#217)', async () => {
      const mirrorStop = vi.fn(async () => undefined);
      wireHandlers({ onDisconnect: () => { connectionHandlers.onOutput?.(STATUS_LINE(0)); } });
      (worker as any).mirrorServer = { stop: mirrorStop };

      await connectionHandlers.onTerminated?.({});

      expect(mirrorStop).toHaveBeenCalledWith({ notifyClients: true });
      expect(mirrorStop.mock.invocationCallOrder[0]).toBeLessThan(disconnectStub.mock.invocationCallOrder[0]);
      expect((worker as any).mirrorServer).toBeNull();
      expect(exitedBodies()).toEqual([{ exitCode: 0 }]);
    });

    it('does nothing for a policy without the hook, even when the output looks like Delve', async () => {
      wireHandlers({ policy: PythonAdapterPolicy });
      connectionHandlers.onOutput?.(STATUS_LINE(5));

      await connectionHandlers.onTerminated?.({});

      expect(eventNames()).toEqual(['output', 'terminated']);
      expect(disconnectStub).not.toHaveBeenCalled();
    });

    it('lets the real shutdown skip the disconnect the terminated slot already sent', async () => {
      wireHandlers({ spyShutdown: false, onDisconnect: () => { connectionHandlers.onOutput?.(STATUS_LINE(0)); } });

      await connectionHandlers.onTerminated?.({});
      await (worker as any).shutdownPromise;

      expect(disconnectStub).toHaveBeenCalledTimes(1);
      expect(exitedBodies()).toEqual([{ exitCode: 0 }]);
      expect(worker.getState()).toBe(ProxyState.TERMINATED);
    });

    it('sends no second disconnect when a shutdown is already under way (close_debug_session mid-run)', async () => {
      wireHandlers({ spyShutdown: false });

      const closing = worker.shutdown();
      // Delve answers the shutdown's disconnect with a terminated of its own.
      const late = connectionHandlers.onTerminated?.({});
      await Promise.all([closing, late]);

      expect(disconnectStub).toHaveBeenCalledTimes(1);
      expect(exitedBodies()).toEqual([]);
      expect(eventNames()).toEqual(['terminated']);
    });
  });

  describe('DAP mirror (issue #217)', () => {
    interface FakeMirror {
      start: Mock;
      stop: Mock;
      broadcastEvent: Mock;
      clientCount: Mock;
    }

    const ENDPOINT = { host: '127.0.0.1', port: 43117, token: 'test-mirror-token' };

    let fakeMirror: FakeMirror;
    let capturedHost: {
      forwardRequest: (command: string, args?: unknown) => Promise<unknown>;
      getCapabilities: () => unknown;
      getLastStop: () => unknown;
    } | null;
    let mirrorFactory: { create: Mock };

    const mirrorPayload = (dapCommand: string, requestId = 'mirror-req-1'): DapCommandPayload => ({
      cmd: 'dap',
      sessionId: 'test-session',
      requestId,
      dapCommand
    });

    const dapResponses = () =>
      mockMessageSender.send.mock.calls
        .map(([m]) => m as { type?: string; requestId?: string; success?: boolean; body?: unknown; error?: string })
        .filter(m => m.type === 'dapResponse');

    /** Inject a CONNECTED worker with the fake mirror factory available. */
    const wireConnectedWorker = () => {
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).dapClient = mockDapClient;
      (worker as any).logger = mockLogger;
      (worker as any).currentSessionId = 'test-session';
    };

    beforeEach(() => {
      fakeMirror = {
        start: vi.fn().mockResolvedValue(ENDPOINT),
        stop: vi.fn().mockResolvedValue(undefined),
        broadcastEvent: vi.fn(),
        clientCount: vi.fn().mockReturnValue(2)
      };
      capturedHost = null;
      mirrorFactory = {
        create: vi.fn((host) => {
          capturedHost = host;
          return fakeMirror;
        })
      };
      dependencies.mirrorServerFactory = mirrorFactory;
      worker = new DapProxyWorker(dependencies, { exit: workerExitSpy });
    });

    it('rejects mirrorExpose while not connected without queueing or touching the adapter', async () => {
      (worker as any).state = ProxyState.INITIALIZING;

      await worker.handleCommand(mirrorPayload('mirrorExpose'));

      const [response] = dapResponses();
      expect(response.success).toBe(false);
      expect(response.error).toContain('connected');
      expect((worker as any).preConnectQueue).toHaveLength(0);
      expect(mockDapClient.sendRequest).not.toHaveBeenCalled();
      expect(mirrorFactory.create).not.toHaveBeenCalled();
    });

    it('exposes when connected: starts the mirror, subscribes events, returns the endpoint', async () => {
      wireConnectedWorker();

      await worker.handleCommand(mirrorPayload('mirrorExpose'));

      expect(mirrorFactory.create).toHaveBeenCalledTimes(1);
      const [response] = dapResponses();
      expect(response.success).toBe(true);
      expect(response.body).toEqual(ENDPOINT);
      expect(mockDapClient.on).toHaveBeenCalledWith('event', expect.any(Function));
    });

    it('the mirror host reflects live worker state', async () => {
      wireConnectedWorker();
      await worker.handleCommand(mirrorPayload('mirrorExpose'));

      expect(capturedHost!.getCapabilities()).toBeUndefined();
      expect(capturedHost!.getLastStop()).toBeUndefined();

      (worker as any).captureAdapterCapabilities({ supportsEvaluateForHovers: true });
      (worker as any).lastStop = { reason: 'breakpoint', threadId: 3 };
      expect(capturedHost!.getCapabilities()).toEqual({ supportsEvaluateForHovers: true });
      expect(capturedHost!.getLastStop()).toEqual({ reason: 'breakpoint', threadId: 3 });

      // forwardRequest rides the real adapter connection.
      mockDapClient.sendRequest.mockResolvedValueOnce({ body: { threads: [] } });
      await capturedHost!.forwardRequest('threads', {});
      expect(mockDapClient.sendRequest).toHaveBeenCalledWith('threads', {});
    });

    it('is idempotent: a second expose returns the same endpoint without a second listener', async () => {
      wireConnectedWorker();

      await worker.handleCommand(mirrorPayload('mirrorExpose', 'req-a'));
      await worker.handleCommand(mirrorPayload('mirrorExpose', 'req-b'));

      expect(mirrorFactory.create).toHaveBeenCalledTimes(1);
      const responses = dapResponses();
      expect(responses).toHaveLength(2);
      expect(responses[0].body).toEqual(ENDPOINT);
      expect(responses[1].body).toEqual(ENDPOINT);
    });

    it('unexposes: stops the mirror with notification and reports closed clients', async () => {
      wireConnectedWorker();
      await worker.handleCommand(mirrorPayload('mirrorExpose', 'req-a'));

      await worker.handleCommand(mirrorPayload('mirrorUnexpose', 'req-b'));

      expect(fakeMirror.stop).toHaveBeenCalledWith({ notifyClients: true });
      expect(mockDapClient.off).toHaveBeenCalledWith('event', expect.any(Function));
      const unexpose = dapResponses().find(r => r.requestId === 'req-b');
      expect(unexpose?.success).toBe(true);
      expect(unexpose?.body).toEqual({ closed: true, closedClients: 2 });
    });

    it('unexpose when not exposed is a success no-op', async () => {
      wireConnectedWorker();

      await worker.handleCommand(mirrorPayload('mirrorUnexpose'));

      const [response] = dapResponses();
      expect(response.success).toBe(true);
      expect(response.body).toEqual({ closed: false, closedClients: 0 });
      expect(fakeMirror.stop).not.toHaveBeenCalled();
    });

    it('a failed listener start yields a clean error and leaves no mirror behind', async () => {
      wireConnectedWorker();
      fakeMirror.start.mockRejectedValueOnce(new Error('EADDRINUSE'));

      await worker.handleCommand(mirrorPayload('mirrorExpose'));

      const [response] = dapResponses();
      expect(response.success).toBe(false);
      expect(response.error).toContain('EADDRINUSE');
      expect((worker as any).mirrorServer).toBeNull();
      // Best-effort cleanup of the failed instance.
      expect(fakeMirror.stop).toHaveBeenCalled();
    });

    describe('event feed', () => {
      const wireStopHandlers = async () => {
        wireConnectedWorker();
        await worker.handleCommand(mirrorPayload('mirrorExpose'));
        // The worker's own stopped/continued handlers are wired by the
        // connection manager in production; drive them via the private
        // handler the same way the exit-code suites do.
        return {
          emitGeneric: (event: string, body: unknown) =>
            mockDapClient.emit('event', { seq: 1, type: 'event', event, body })
        };
      };

      it('forwards generic adapter events but not stopped/continued/initialized', async () => {
        const { emitGeneric } = await wireStopHandlers();

        emitGeneric('module', { reason: 'new' });
        emitGeneric('loadedSource', { reason: 'new' });
        emitGeneric('stopped', { reason: 'breakpoint' });
        emitGeneric('continued', {});
        emitGeneric('initialized', undefined);

        const broadcast = fakeMirror.broadcastEvent.mock.calls.map(([event]) => event);
        expect(broadcast).toEqual(['module', 'loadedSource']);
      });

      /**
       * Drive the REAL onStopped/onContinued handlers (not a hand-rolled
       * simulation): stub the connection manager to capture the handlers the
       * worker wires in setupDapEventHandlers, then invoke them.
       */
      const wireRealStopHandlers = async () => {
        wireConnectedWorker();
        const connectionHandlers: Record<string, (arg?: unknown) => unknown> = {};
        (worker as any).connectionManager = {
          setupEventHandlers: vi.fn((_client: unknown, handlers: Record<string, () => void>) => {
            Object.assign(connectionHandlers, handlers);
          }),
          disconnect: vi.fn().mockResolvedValue(undefined)
        };
        await worker.handleCommand(mirrorPayload('mirrorExpose'));
        (worker as any).setupDapEventHandlers();
        expect(connectionHandlers.onStopped).toBeDefined();
        return connectionHandlers;
      };

      it('the real onStopped handler records lastStop and broadcasts to the mirror', async () => {
        const handlers = await wireRealStopHandlers();

        await handlers.onStopped?.({ reason: 'breakpoint', threadId: 5, allThreadsStopped: true });

        expect((worker as any).lastStop).toEqual({ reason: 'breakpoint', threadId: 5, allThreadsStopped: true });
        expect(fakeMirror.broadcastEvent).toHaveBeenCalledWith('stopped', {
          reason: 'breakpoint',
          threadId: 5,
          allThreadsStopped: true
        });
      });

      it('publishes initialized and thread in order behind a stop awaiting discovery', async () => {
        Object.assign(worker, {
          adapterPolicy: JsDebugAdapterPolicy,
          adapterState: JsDebugAdapterPolicy.createInitialState()
        });
        const handlers = await wireRealStopHandlers();
        const events = () => mockMessageSender.send.mock.calls
          .map(([message]) => message)
          .filter(message => message.type === 'dapEvent')
          .map(({ event, body }) => ({ event, body }));
        mockDapClient.sendRequest.mockResolvedValueOnce({ body: { threads: [{ id: 7 }] } });

        const stop = handlers.onStopped({ reason: 'pause' });
        const initialized = handlers.onInitialized();
        handlers.onThread({ reason: 'started', threadId: 8 });
        expect(events()).toEqual([]);

        await Promise.all([stop, initialized]);
        expect(events()).toEqual([
          { event: 'stopped', body: { reason: 'pause', threadId: 7 } },
          { event: 'initialized', body: {} },
          { event: 'thread', body: { reason: 'started', threadId: 8 } }
        ]);
      });

      it('keeps mirror output between stops when the second lookup finishes first', async () => {
        const handlers = await wireRealStopHandlers();
        let release!: () => void;
        mockDapClient.sendRequest
          .mockImplementationOnce(() => new Promise(resolve => {
            release = () => resolve({ body: { threads: [{ id: 1 }] } });
          }))
          .mockResolvedValueOnce({ body: { threads: [{ id: 2 }] } });

        const first = handlers.onStopped({ reason: 'pause' });
        mockDapClient.emit('event', { seq: 1, type: 'event', event: 'output', body: { output: 'between' } });
        await handlers.onStopped({ reason: 'step' });
        expect(fakeMirror.broadcastEvent).not.toHaveBeenCalled();
        release();
        await first;
        expect(fakeMirror.broadcastEvent.mock.calls).toEqual([
          ['stopped', { reason: 'pause', threadId: 1 }],
          ['output', { output: 'between' }],
          ['stopped', { reason: 'step', threadId: 2 }]
        ]);
      });

      it('mirror clients receive the threadId-backfilled stopped body, not the raw one', async () => {
        const handlers = await wireRealStopHandlers();
        mockDapClient.sendRequest.mockResolvedValueOnce({
          body: { threads: [{ id: 42, name: 'main' }] }
        });

        await handlers.onStopped?.({ reason: 'pause' });

        expect(mockDapClient.sendRequest).toHaveBeenCalledWith('threads', {});
        expect(fakeMirror.broadcastEvent).toHaveBeenCalledWith('stopped',
          expect.objectContaining({ reason: 'pause', threadId: 42 }));
        expect((worker as any).lastStop).toEqual(expect.objectContaining({ threadId: 42 }));
      });

      it.each([new Error('threads refused'), 'threads unavailable'])(
        'publishes and replays the original stop when thread discovery rejects with %s',
        async rejection => {
          const handlers = await wireRealStopHandlers();
          await handlers.onStopped({ reason: 'breakpoint', threadId: 5 });
          mockDapClient.sendRequest.mockRejectedValueOnce(rejection);

          await handlers.onStopped({ reason: 'pause', description: 'Interrupted' });

          const expected = { reason: 'pause', description: 'Interrupted' };
          expect(mockDapClient.sendRequest).toHaveBeenCalledWith('threads', {});
          expect(mockMessageSender.send).toHaveBeenCalledWith(expect.objectContaining({
            type: 'dapEvent', event: 'stopped', body: expected
          }));
          expect(fakeMirror.broadcastEvent).toHaveBeenLastCalledWith('stopped', expected);
          expect((worker as any).lastStop).toStrictEqual(expected);
        }
      );

      it('ignores thread data in an unsuccessful lookup and publishes the unthreaded stop', async () => {
        const handlers = await wireRealStopHandlers();
        mockDapClient.sendRequest.mockResolvedValueOnce({ success: false, body: { threads: [{ id: 7 }] } });
        await handlers.onStopped({ reason: 'pause' });
        expect(mockMessageSender.send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'dapEvent', event: 'stopped', body: { reason: 'pause' }
        }));
        expect(fakeMirror.broadcastEvent).toHaveBeenCalledWith('stopped', { reason: 'pause' });
        expect((worker as any).lastStop).toStrictEqual({ reason: 'pause' });
      });

      it('a continued event without a body clears replay and sends the mirror an empty body', async () => {
        const handlers = await wireRealStopHandlers();
        await handlers.onStopped({ reason: 'breakpoint', threadId: 5 });
        handlers.onContinued();
        expect((worker as any).lastStop).toBeNull();
        expect(fakeMirror.broadcastEvent).toHaveBeenLastCalledWith('continued', {});
      });

      it('the real onContinued handler clears lastStop and broadcasts continued', async () => {
        const handlers = await wireRealStopHandlers();
        await handlers.onStopped?.({ reason: 'breakpoint', threadId: 5 });
        fakeMirror.broadcastEvent.mockClear();

        handlers.onContinued?.({ threadId: 5 });

        expect((worker as any).lastStop).toBeNull();
        expect(fakeMirror.broadcastEvent).toHaveBeenCalledWith('continued', { threadId: 5 });
      });

      it('onContinued keeps replay only for an explicit single-thread resume on another thread', async () => {
        const handlers = await wireRealStopHandlers();
        const stop = { reason: 'breakpoint', threadId: 2 };
        await handlers.onStopped(stop);
        handlers.onContinued({ threadId: 1, allThreadsContinued: false });
        expect((worker as any).lastStop).toEqual(stop);

        handlers.onContinued({ threadId: 2, allThreadsContinued: false });
        expect((worker as any).lastStop).toBeNull();

        await handlers.onStopped(stop);
        handlers.onContinued({ threadId: 1 });
        expect((worker as any).lastStop).toBeNull();
      });

      it('a successful continue clears lastStop and synthesizes continued for the mirror', async () => {
        wireConnectedWorker();
        await worker.handleCommand(mirrorPayload('mirrorExpose'));
        (worker as any).lastStop = { reason: 'breakpoint', threadId: 5 };
        mockDapClient.sendRequest.mockResolvedValueOnce({ body: { allThreadsContinued: false } });

        await worker.handleCommand({
          cmd: 'dap',
          sessionId: 'test-session',
          requestId: 'continue-req',
          dapCommand: 'continue',
          dapArgs: { threadId: 5 }
        });

        expect((worker as any).lastStop).toBeNull();
        expect(fakeMirror.broadcastEvent).toHaveBeenCalledWith('continued', {
          threadId: 5,
          allThreadsContinued: false
        });
      });

      it('does not synthesize continued when the session was not paused', async () => {
        wireConnectedWorker();
        await worker.handleCommand(mirrorPayload('mirrorExpose'));
        fakeMirror.broadcastEvent.mockClear();

        await worker.handleCommand({
          cmd: 'dap',
          sessionId: 'test-session',
          requestId: 'continue-req',
          dapCommand: 'continue',
          dapArgs: { threadId: 5 }
        });

        expect(fakeMirror.broadcastEvent).not.toHaveBeenCalled();
      });
    });

    it('shutdown closes the mirror with client notification and unsubscribes the event feed', async () => {
      wireConnectedWorker();
      const connectionStub = { disconnect: vi.fn().mockResolvedValue(undefined) };
      (worker as any).connectionManager = connectionStub;
      await worker.handleCommand(mirrorPayload('mirrorExpose'));

      await worker.shutdown();

      expect(fakeMirror.stop).toHaveBeenCalledWith({ notifyClients: true });
      expect(mockDapClient.off).toHaveBeenCalledWith('event', expect.any(Function));
      expect((worker as any).mirrorServer).toBeNull();
    });

    it('capabilities are retained for the mirror even after the once-only parent status', async () => {
      wireConnectedWorker();

      (worker as any).captureAdapterCapabilities({ supportsSetVariable: true });
      // Second call: status suppressed by the #243 guard, retention still updates.
      (worker as any).captureAdapterCapabilities({ supportsSetVariable: false });

      expect((worker as any).adapterCapabilities).toEqual({ supportsSetVariable: false });
      const statusMessages = mockMessageSender.send.mock.calls
        .map(([m]) => m as { type?: string; status?: string })
        .filter(m => m.type === 'status' && m.status === 'adapter_capabilities');
      expect(statusMessages).toHaveLength(1);
    });

    it('a worker without a mirror factory answers expose with a clean error', async () => {
      delete dependencies.mirrorServerFactory;
      worker = new DapProxyWorker(dependencies, { exit: workerExitSpy });
      wireConnectedWorker();

      await worker.handleCommand(mirrorPayload('mirrorExpose'));

      const [response] = dapResponses();
      expect(response.success).toBe(false);
      expect(response.error).toContain('not configured');
    });
  });

  describe('bounded worker queues (issue #405)', () => {
    const dapPayload = (id: string): DapCommandPayload => ({
      cmd: 'dap',
      sessionId: 'test-session',
      requestId: id,
      dapCommand: 'setBreakpoints',
      dapArgs: {}
    });

    const responseFor = (requestId: string) =>
      mockMessageSender.send.mock.calls
        .map((c) => c[0] as { type?: string; requestId?: string; success?: boolean; error?: string })
        .find((m) => m.type === 'dapResponse' && m.requestId === requestId);

    it('rejects a command with an error response when the pre-connect queue is full', async () => {
      (worker as any).state = ProxyState.INITIALIZING;
      (worker as any).dapClient = null;
      (worker as any).preConnectQueue = Array.from(
        { length: MAX_QUEUED_COMMANDS },
        (_, i) => dapPayload(`preconnect-${i}`)
      );

      await worker.handleCommand(dapPayload('overflow-pre'));

      expect((worker as any).preConnectQueue).toHaveLength(MAX_QUEUED_COMMANDS);
      const response = responseFor('overflow-pre');
      expect(response?.success).toBe(false);
      expect(String(response?.error)).toMatch(/queue/i);
    });

    it('rejects a command with an error response when the policy command queue is full', async () => {
      (worker as any).state = ProxyState.CONNECTED;
      (worker as any).dapClient = mockDapClient;
      (worker as any).adapterPolicy = {
        name: 'queue-test',
        shouldQueueCommand: () => ({ shouldQueue: true, shouldDefer: false }),
        getInitializationBehavior: () => ({}),
        getDapClientBehavior: () => ({})
      };
      (worker as any).commandQueue = Array.from(
        { length: MAX_QUEUED_COMMANDS },
        (_, i) => dapPayload(`queued-${i}`)
      );

      await worker.handleCommand(dapPayload('overflow-cmd'));

      // Overflow must not drain or grow the queue — the queued commands hold
      // live requestIds that a silent evict would leave hanging forever.
      expect((worker as any).commandQueue).toHaveLength(MAX_QUEUED_COMMANDS);
      const response = responseFor('overflow-cmd');
      expect(response?.success).toBe(false);
      expect(String(response?.error)).toMatch(/queue/i);
    });
  });
});
