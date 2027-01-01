import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { ErrorMessages } from '../../../src/utils/error-messages.js';
import { EventEmitter } from 'events';
import path from 'path';
import { pathToFileURL } from 'url';
import {
  DEFAULT_PROXY_INITIALIZATION_TIMEOUT_MS,
  ProxyManager
} from '../../../src/proxy/proxy-manager.js';
import { createInitialState } from '../../../src/dap-core/index.js';
import type { ProxyConfig } from '../../../src/proxy/proxy-config.js';
import { DebugLanguage, type IProxyProcess, type IProxyProcessLauncher, type IFileSystem, type ILogger, type AdapterLaunchBarrier } from '@debugmcp/shared';
import { FakeDebugAdapter } from '../../test-utils/fakes/fake-debug-adapter.js';

class FakeProxyProcess extends EventEmitter implements IProxyProcess {
  sessionId = 'session-123';
  pid = 4242;
  killed = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdin: NodeJS.WritableStream | null = null;
  stdout: NodeJS.ReadableStream | null = null;
  stderr: NodeJS.ReadableStream | null = new EventEmitter() as unknown as NodeJS.ReadableStream;

  send = vi.fn().mockReturnValue(true);
  sendCommand = vi.fn();
  kill = vi.fn().mockReturnValue(true);
  waitForInitialization = vi.fn().mockResolvedValue(undefined);
}

/**
 * Await a promise that is expected to reject and hand back the Error.
 * `promise.catch(e => e)` cannot be used here: `start()` returns
 * `Promise<void>`, so the fulfilled arm widens the result to `void | Error`
 * and every `err.message` read stops type-checking. Taking the rejection
 * branch explicitly keeps the type — and turns a promise that unexpectedly
 * resolves into a named failure instead of a `TypeError` on `undefined`.
 */
const rejectionOf = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error('Expected the promise to reject, but it resolved');
    },
    (reason: unknown) => {
      if (reason instanceof Error) return reason;
      throw new Error(`Expected an Error rejection, got: ${String(reason)}`);
    }
  );

describe('ProxyManager.start', () => {
  let fakeProcess: FakeProxyProcess;
  let launchProxySpy: Mock<IProxyProcessLauncher['launchProxy']>;
  let proxyProcessLauncher: IProxyProcessLauncher;
  let fileSystem: IFileSystem;
  let logger: ILogger;
  let proxyManager: ProxyManager;

  beforeEach(() => {
    fakeProcess = new FakeProxyProcess();

    // Default mock implementation for sendCommand: acknowledge the init, then
    // report the adapter transport up, which is what completes start().
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        process.nextTick(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setImmediate(() => {
            fakeProcess.emit('message', {
              type: 'status',
              status: 'adapter_connected',
              sessionId: cmd.sessionId
            });
          });
        });
      }
    });

    launchProxySpy = vi.fn().mockImplementation((_scriptPath: string, _sessionId: string) => {
      setImmediate(() => {
        fakeProcess.emit('spawn');
      });
      return fakeProcess;
    });

    proxyProcessLauncher = {
      launchProxy: launchProxySpy
    };

    fileSystem = {
      pathExists: vi.fn().mockResolvedValue(true)
    } as unknown as IFileSystem;

    logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    } as unknown as ILogger;

    proxyManager = new ProxyManager(
      null,
      proxyProcessLauncher,
      fileSystem,
      logger
    );
  });

  // Under shuffled ordering (issue #420, seed 1038859894) anything this file
  // leaves behind — fake timers, live listeners between the manager and its
  // fake process, stray setImmediate emits — fires into whichever test runs
  // next and surfaces there as unhandled-rejection noise. Tear it all down.
  afterEach(async () => {
    vi.useRealTimers();
    // Detach the fake first so any straggling emit finds no manager handlers.
    fakeProcess.removeAllListeners();
    (fakeProcess.stderr as unknown as EventEmitter | null)?.removeAllListeners();
    (fakeProcess.stdout as unknown as EventEmitter | null)?.removeAllListeners();
    proxyManager.removeAllListeners();
    // Flush this test's stray macrotasks inside its own attribution window.
    await new Promise((resolve) => setImmediate(resolve));
  });

  const baseConfig: ProxyConfig = {
    sessionId: 'session-123',
    language: DebugLanguage.JAVASCRIPT,
    executablePath: 'node',
    adapterHost: '127.0.0.1',
    adapterPort: 9229,
    logDir: './.tmp/logs',
  scriptPath: './tests/fixtures/app.js',
  };

  it('start clears outstanding handshake requests from the previous run', async () => {
    Object.assign(proxyManager, { handshakeRequests: ['configurationDone'], startStatus: 'pending' });
    await proxyManager.start(baseConfig);
    expect(proxyManager).toHaveProperty('handshakeRequests', []);
    expect(proxyManager.startStatus).toBe('not-sent');
  });

  const completeStart = async (config: ProxyConfig = baseConfig): Promise<void> => {
    // Default mock in beforeEach handles init-received
    await proxyManager.start(config);
    (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
  };

  it('records the attach answer whenever it arrives, after readiness included: an attach-first adapter answers attach after configurationDone (issue #1643)', async () => {
    await completeStart();
    const stage = (stage: 'request_pending' | 'response_received', command: string) =>
      fakeProcess.emit('message', { type: 'status', status: 'dap_handshake_stage', sessionId: baseConfig.sessionId, stage, command });
    stage('request_pending', 'attach');
    expect(proxyManager.startStatus).toBe('pending');
    // CodeLLDB: readiness is reported at configurationDone, before the attach answer.
    fakeProcess.emit('message', { type: 'status', status: 'adapter_configured_and_launched', sessionId: baseConfig.sessionId });
    expect(proxyManager.startStatus).toBe('pending');
    stage('response_received', 'attach');
    // What attach verification requires before it takes a "running" thread answer as proof.
    expect(proxyManager.startStatus).toBe('succeeded');
  });

  it('launches the proxy process and sends the init command', async () => {
    // Default mock in beforeEach handles init-received
    await proxyManager.start(baseConfig);

    expect(launchProxySpy).toHaveBeenCalled();
    expect(fakeProcess.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        cmd: 'init',
        sessionId: baseConfig.sessionId,
      })
    );
  });

  it('throws immediately if start is invoked while a proxy is already running', async () => {
    (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;

    await expect(proxyManager.start(baseConfig)).rejects.toThrow('Proxy already running');
  });

  it('includes breakOnExceptions in the init command when set (issue #220)', async () => {
    await proxyManager.start({ ...baseConfig, breakOnExceptions: 'uncaught' });

    expect(fakeProcess.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        cmd: 'init',
        breakOnExceptions: 'uncaught'
      })
    );
  });

  it('includes logLevel in the init command when set (issue #403)', async () => {
    await proxyManager.start({ ...baseConfig, logLevel: 'info' });

    expect(fakeProcess.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        cmd: 'init',
        logLevel: 'info'
      })
    );
  });

  // The worker sizes its DAP connect window from this deadline (issue #963):
  // the parent's stage-aware timeout is the message a slow adapter boot gets.
  it('tells the worker the initialization deadline it is held to (issue #963)', async () => {
    await proxyManager.start(baseConfig);

    expect(fakeProcess.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ cmd: 'init', initializationTimeoutMs: DEFAULT_PROXY_INITIALIZATION_TIMEOUT_MS })
    );
  });

  it('tells the worker an injected initialization deadline (issue #963)', async () => {
    proxyManager = new ProxyManager(null, proxyProcessLauncher, fileSystem, logger, undefined, { initializationTimeoutMs: 1250 });

    await proxyManager.start(baseConfig);

    expect(fakeProcess.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ cmd: 'init', initializationTimeoutMs: 1250 })
    );
  });

  // The worker is spawned with a piped stdout that only this manager can
  // drain. Its protocol rides the IPC channel; stdout carries its console
  // transport, active outside the server CLI (which silences console output).
  // A pipe nobody reads blocks the worker solid once the OS buffer fills
  // (64 KB on Windows): deaf to IPC, its DAP socket unread. Found by a 14 s
  // connect loop that logged past the buffer (issue #963).
  it('drains the worker stdout pipe, logging its lines, so a chatty worker cannot block on it (issue #963)', async () => {
    const stdout = new EventEmitter();
    fakeProcess.stdout = stdout as unknown as NodeJS.ReadableStream;

    await proxyManager.start(baseConfig);

    expect(stdout.listenerCount('data')).toBe(1);
    stdout.emit('data', Buffer.from('{"level":"info","message":"[ConnectionManager] attempt 61"}\nGITHUB_PAT=github_pat_supersecret1234567890\npartial'));
    expect(logger.debug).toHaveBeenCalledWith('[ProxyManager STDOUT] {"level":"info","message":"[ConnectionManager] attempt 61"}');
    // Sanitized like stderr: the worker's console lines can carry a launch env.
    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('github_pat_supersecret'));
    expect(logger.debug).toHaveBeenCalledWith('[ProxyManager STDOUT] [REDACTED — line contained sensitive data]');
    // The trailing partial line is flushed when the stream ends.
    stdout.emit('end');
    expect(logger.debug).toHaveBeenCalledWith('[ProxyManager STDOUT] partial');
  });

  it('sends breakOnExceptions as undefined in the init command when not set', async () => {
    await proxyManager.start(baseConfig);

    const initCommand = fakeProcess.sendCommand.mock.calls.find(
      ([cmd]) => cmd.cmd === 'init'
    )?.[0];
    expect(initCommand).toBeDefined();
    expect(initCommand.breakOnExceptions).toBeUndefined();
  });

  it('forwards the debuggee exit code on the exited event (issue #220)', async () => {
    await completeStart();

    const exitCodes: Array<number | undefined> = [];
    proxyManager.on('exited', (exitCode?: number) => {
      exitCodes.push(exitCode);
    });

    fakeProcess.emit('message', {
      type: 'dapEvent',
      sessionId: baseConfig.sessionId,
      event: 'exited',
      body: { exitCode: 3 }
    });
    fakeProcess.emit('message', {
      type: 'dapEvent',
      sessionId: baseConfig.sessionId,
      event: 'exited',
      body: {}
    });

    expect(exitCodes).toEqual([3, undefined]);
  });

  it('fails to start when adapter environment validation fails', async () => {
    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.PYTHON,
      validateEnvironment: async () => ({
        valid: false,
        errors: [{ code: 'PYTHON_MISSING', message: 'Missing Python runtime', recoverable: false }],
        warnings: []
      })
    });

    proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger
    );

    const config: ProxyConfig = {
      ...baseConfig,
      executablePath: undefined
    };

    await expect(proxyManager.start(config)).rejects.toThrow(/Invalid environment.*Missing Python runtime/);
    expect(adapter.validateEnvironment).toHaveBeenCalled();
    expect(adapter.resolveExecutablePath).not.toHaveBeenCalled();
    expect(launchProxySpy).not.toHaveBeenCalled();
  });

  it('fails to start when executable resolution throws', async () => {
    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.PYTHON,
      resolveExecutablePath: async () => {
        throw new Error('resolution failed');
      }
    });

    proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger
    );

    const config: ProxyConfig = {
      ...baseConfig,
      executablePath: undefined
    };

    await expect(proxyManager.start(config)).rejects.toThrow('resolution failed');
    expect(adapter.validateEnvironment).toHaveBeenCalled();
    expect(adapter.resolveExecutablePath).toHaveBeenCalled();
    expect(launchProxySpy).not.toHaveBeenCalled();
  });

  it('validates the user-configured interpreter, not an auto-detected one (issue #106)', async () => {
    const adapter = new FakeDebugAdapter({ language: DebugLanguage.PYTHON });

    proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger
    );

    const config: ProxyConfig = {
      ...baseConfig,
      language: DebugLanguage.PYTHON,
      executablePath: '/project/.venv/bin/python'
    };

    await proxyManager.start(config);

    // The configured venv interpreter must be the one validated for debugpy.
    expect(adapter.validateEnvironment).toHaveBeenCalledWith('/project/.venv/bin/python');
    // A provided path is used directly — no auto-detection fallback.
    expect(adapter.resolveExecutablePath).not.toHaveBeenCalled();
  });

  it('skips environment probing for direct-connect attach sessions (issue #331)', async () => {
    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.RUBY,
      validateEnvironment: async () => {
        throw new Error('should not be called');
      },
      resolveExecutablePath: async () => {
        throw new Error('should not be called');
      },
      getDefaultExecutableName: () => 'ruby'
    }).withAttachSupport({ directConnect: true });

    proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger
    );

    const config: ProxyConfig = {
      ...baseConfig,
      language: DebugLanguage.RUBY,
      executablePath: undefined,
      attachMode: true
    };

    await proxyManager.start(config);

    expect(adapter.validateEnvironment).not.toHaveBeenCalled();
    expect(adapter.resolveExecutablePath).not.toHaveBeenCalled();
    // Nominal, unverified name fills the init payload — connect mode never spawns it
    expect(fakeProcess.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ cmd: 'init', executablePath: 'ruby' })
    );
  });

  it('still probes the environment for attach sessions on spawn-mode adapters', async () => {
    const adapter = new FakeDebugAdapter({ language: DebugLanguage.PYTHON })
      .withAttachSupport({ directConnect: false });

    proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger
    );

    const config: ProxyConfig = {
      ...baseConfig,
      language: DebugLanguage.PYTHON,
      executablePath: '/usr/bin/python3',
      attachMode: true
    };

    await proxyManager.start(config);

    expect(adapter.validateEnvironment).toHaveBeenCalledWith('/usr/bin/python3');
  });

  // A worker that reports WHY its init failed, then loses the adapter, must
  // fail start() with that reason — not with the adapter's exit, which the
  // worker forwards as `adapter_exited` while it is still tearing down.
  it("rejects with the worker's init-failure report when it precedes the adapter exit", async () => {
    const report =
      'Critical initialization error: Failed to launch: Version of Delve is too old for Go version go1.27.1 [Adapter command: dlv dap | adapter PID=7 exitCode=n/a]';
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', { type: 'status', status: 'init_received', sessionId: cmd.sessionId });
          setTimeout(() => {
            fakeProcess.emit('message', { type: 'error', sessionId: cmd.sessionId, message: report });
            fakeProcess.emit('message', {
              type: 'status',
              status: 'adapter_exited',
              sessionId: cmd.sessionId,
              code: 0,
              signal: null,
              expected: false
            });
            fakeProcess.emit('exit', 0, null);
          }, 0);
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    await expect(startPromise).rejects.toThrow(report);
    await expect(startPromise).rejects.not.toThrow(/Proxy exited during initialization/);
  });

  describe('init retry handling', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries init command after transient send failure', async () => {
      fakeProcess.sendCommand.mockReset();
      fakeProcess.sendCommand
        .mockImplementationOnce(() => {
          throw new Error('ipc send failure');
        })
        .mockImplementation((cmd: any) => {
          if (cmd.cmd === 'init') {
            setTimeout(() => {
              fakeProcess.emit('message', {
                type: 'status',
                status: 'init_received',
                sessionId: cmd.sessionId
              });
              setTimeout(() => {
                fakeProcess.emit('message', {
                  type: 'status',
                  status: 'adapter_connected',
                  sessionId: cmd.sessionId
                });
              }, 0);
            }, 0);
          }
        });

      const startPromise = proxyManager.start(baseConfig);

      await vi.runAllTimersAsync();
      await startPromise;

      expect(fakeProcess.sendCommand).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Error sending init on attempt 1'));
    });

    it('surfaces detailed error and fails fast once the worker exited without acking (issue #512)', async () => {
      fakeProcess.sendCommand.mockReset();
      fakeProcess.sendCommand
        .mockImplementationOnce(() => {
          // First init is delivered but never acked; the worker dies shortly
          // after — handleProxyExit records lastExitDetails
          setTimeout(() => fakeProcess.emit('exit', 12, 'SIGTERM'), 100);
        })
        .mockImplementation(() => {
          throw new Error('Proxy process not available');
        });

      const startPromise = proxyManager.start(baseConfig);

      // Attach the rejection expectation BEFORE driving the rejection: the
      // async fake-timer loop yields through real ticks, where an unhandled
      // rejection would otherwise be flagged (issue #420).
      // With exit details recorded, retrying is pointless (no ack can arrive
      // from an exited worker) — the failure surfaces on attempt 2's failed
      // send instead of burning ~15s of retries (issue #512), and carries
      // the exit details.
      // The message reports the attempts actually made — 2, not the full
      // retry budget of 6 the loop never spent (issue #517)
      const rejection = expect(startPromise).rejects.toThrow(/Failed to initialize proxy after 2 attempts \(proxy exited; further retries skipped\)\. Last error: Proxy process not available[\s\S]*code=12 signal=SIGTERM/);
      await vi.advanceTimersByTimeAsync(8000);

      await rejection;
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Error sending init on attempt 2'));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Error sending init on attempt 3'));
    });
  });

  it('times out when proxy never signals readiness', async () => {
    vi.useFakeTimers();
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
        }, 0);
      }
    });

    const startPromise = proxyManager.start({
      ...baseConfig,
    });

    try {
      const rejection = expect(startPromise).rejects.toThrow(/Debug proxy initialization did not complete within 30s/);
      await vi.advanceTimersByTimeAsync(30000);
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts an injected initialization deadline while production keeps 30 seconds (issue #511)', async () => {
    expect(DEFAULT_PROXY_INITIALIZATION_TIMEOUT_MS).toBe(30000);
    vi.useFakeTimers();
    proxyManager = new ProxyManager(
      null,
      proxyProcessLauncher,
      fileSystem,
      logger,
      undefined,
      { initializationTimeoutMs: 1250 }
    );
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    const rejection = expect(startPromise).rejects.toThrow(
      /Debug proxy initialization did not complete within 1\.25s/
    );
    await vi.advanceTimersByTimeAsync(1300);
    await vi.runOnlyPendingTimersAsync();
    await rejection;
  });

  it('names the stalled handshake request and adapter PID when init times out after progress (issue #493)', async () => {
    vi.useFakeTimers();
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          const emitStatus = (extra: Record<string, unknown>) =>
            fakeProcess.emit('message', { type: 'status', sessionId: cmd.sessionId, ...extra });
          emitStatus({ status: 'init_received' });
          emitStatus({ status: 'adapter_spawned', pid: 52875 });
          emitStatus({ status: 'dap_handshake_stage', stage: 'transport_connected' });
          emitStatus({ status: 'dap_handshake_stage', stage: 'request_pending', command: 'initialize' });
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);

    try {
      const rejection = expect(startPromise).rejects.toThrow(
        /Debug proxy initialization did not complete within 30s\. Connected to the debug adapter, but the "initialize" request never received a response\. The adapter process is running \(PID 52875\)\./
      );
      await vi.advanceTimersByTimeAsync(30000);
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();
      await rejection;

      // The structured facts ride on the error object for the tool result.
      const error = await startPromise.catch((e: unknown) => e);
      expect((error as { initProgress?: unknown }).initProgress).toEqual({
        adapterPid: 52875,
        transportConnected: true,
        pendingCommand: 'initialize'
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the endpoint of a direct-connect attach that never answered initialize (issue #1139)', async () => {
    vi.useFakeTimers();
    const listener = 'a debugpy listener (python -m debugpy --listen 127.0.0.1:5000 …)';
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          const emitStatus = (extra: Record<string, unknown>) =>
            fakeProcess.emit('message', { type: 'status', sessionId: cmd.sessionId, ...extra });
          emitStatus({ status: 'init_received' });
          // No adapter_spawned: nothing was spawned. The worker says what it dialed.
          emitStatus({ status: 'direct_connect', host: '127.0.0.1', port: 5000, listener });
          emitStatus({ status: 'dap_handshake_stage', stage: 'transport_connected' });
          emitStatus({ status: 'dap_handshake_stage', stage: 'request_pending', command: 'initialize' });
        }, 0);
      }
    });

    const startPromise = proxyManager.start({ ...baseConfig, launchConfig: { request: 'attach' } });

    try {
      const rejection = expect(startPromise).rejects.toThrow(
        /Debug proxy initialization did not complete within 30s\. 127\.0\.0\.1:5000 accepted the connection but never answered the DAP "initialize" request\. Nothing was started for this attach/
      );
      await vi.advanceTimersByTimeAsync(30000);
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();
      await rejection;

      const error = await startPromise.catch((e: unknown) => e);
      expect((error as Error).message).not.toContain('the adapter started');
      expect((error as Error).message).not.toContain('Retrying usually succeeds');
      // The structured facts ride on the error object for the tool result.
      expect((error as { initProgress?: unknown }).initProgress).toEqual({
        transportConnected: true,
        pendingCommand: 'initialize',
        directConnect: { host: '127.0.0.1', port: 5000, listener }
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['no host', { host: '', port: 5000 }],
    ['a host that is not text', { host: 5000, port: 5000 }],
    ['a port that is not a number', { host: '127.0.0.1', port: 'nope' }],
    ['neither', { host: '', port: 'nope' }]
  ])('ignores a direct_connect status that names no usable endpoint: %s', async (_what, endpoint) => {
    vi.useFakeTimers();
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          const emitStatus = (extra: Record<string, unknown>) =>
            fakeProcess.emit('message', { type: 'status', sessionId: cmd.sessionId, ...extra });
          emitStatus({ status: 'init_received' });
          emitStatus({ status: 'direct_connect', ...endpoint });
          emitStatus({ status: 'dap_handshake_stage', stage: 'transport_connected' });
          emitStatus({ status: 'dap_handshake_stage', stage: 'request_pending', command: 'initialize' });
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);

    try {
      const rejection = expect(startPromise).rejects.toThrow(/Connected to the debug adapter, but the "initialize" request never received a response\./);
      await vi.advanceTimersByTimeAsync(30000);
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();
      await rejection;
      const error = await startPromise.catch((e: unknown) => e);
      expect((error as { initProgress?: unknown }).initProgress).toEqual({ transportConnected: true, pendingCommand: 'initialize' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an answered handshake request no longer reads as pending when init later times out (issue #493)', async () => {
    vi.useFakeTimers();
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          const emitStatus = (extra: Record<string, unknown>) =>
            fakeProcess.emit('message', { type: 'status', sessionId: cmd.sessionId, ...extra });
          emitStatus({ status: 'init_received' });
          emitStatus({ status: 'adapter_spawned', pid: 4242 });
          emitStatus({ status: 'dap_handshake_stage', stage: 'transport_connected' });
          emitStatus({ status: 'dap_handshake_stage', stage: 'request_pending', command: 'initialize' });
          emitStatus({ status: 'dap_handshake_stage', stage: 'response_received', command: 'initialize' });
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);

    try {
      const rejection = expect(startPromise).rejects.toThrow(
        /stalled before completing\. The adapter process is running \(PID 4242\)\./
      );
      await vi.advanceTimersByTimeAsync(30000);
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  // The process wrapper (ProxyProcessAdapter) holds a raw exit until the IPC
  // channel has drained, so a status the worker wrote just before exiting
  // always lands before `exit` (issue #729). What remains here is a proxy that
  // exits cleanly without ever completing its start — still a failure (#596).
  // Issue #1152: for a direct connection there is no adapter process and no
  // worker failure to describe. What ended is the endpoint the caller named,
  // and the parent says so itself, whichever of the worker's messages comes
  // first. A spawned adapter's wording is untouched (the cases below this
  // block pin it).
  describe('a direct connection that ends during the handshake (issue #1152)', () => {
    const listener = 'a debugpy listener (python -m debugpy --listen 127.0.0.1:5000 …)';
    /** Run `script` once the worker has acknowledged init and said what it dialed. */
    const duringDirectHandshake = (script: (emit: (message: Record<string, unknown>) => void) => void) => {
      fakeProcess.sendCommand.mockImplementation((cmd: any) => {
        if (cmd.cmd !== 'init') return;
        setTimeout(() => {
          const emit = (message: Record<string, unknown>) => fakeProcess.emit('message', { sessionId: cmd.sessionId, ...message });
          emit({ type: 'status', status: 'init_received' });
          emit({ type: 'status', status: 'direct_connect', host: '127.0.0.1', port: 5000, listener });
          emit({ type: 'status', status: 'dap_handshake_stage', stage: 'transport_connected' });
          // A turn later, as the worker's next message would be: start() is
          // listening for the handshake's outcome only once the ack has landed.
          setTimeout(() => script(emit), 0);
        }, 0);
      });
    };
    const failure = async (): Promise<string> => {
      const error = await proxyManager.start({ ...baseConfig, launchConfig: { request: 'attach' } }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      return (error as Error).message;
    };

    it('timeout after X reports the program code without extending initProgress', async () => {
      vi.useFakeTimers();
      try {
        duringDirectHandshake(emit => {
          const exit = { kind: 'exited', code: 3, source: 'adapter', afterWrite: false };
          emit({ type: 'dapEvent', event: 'exited', body: { exitCode: 3 }, ending: { first: exit, start: 'pending', exit } });
        });
        const result = proxyManager.start(baseConfig).catch(error => error);
        await vi.advanceTimersByTimeAsync(31000);
        const error = await result;
        expect.soft(error.initProgress).not.toHaveProperty('earlyExitCode');
        expect(error.message).toBe('The program exited with code 3 before the launch was answered. [direct connect to 127.0.0.1:5000; no adapter process was started]');
      } finally {
        vi.useRealTimers();
      }
    });

    it('says the debug server ended the session when it sent terminated and the worker then exited', async () => {
      duringDirectHandshake((emit) => {
        (fakeProcess.stderr as unknown as EventEmitter).emit('data', Buffer.from('worker noise that is not the cause' + String.fromCharCode(10)));
        emit({ type: 'dapEvent', event: 'terminated', body: {} });
        fakeProcess.emit('exit', 0, null);
      });

      const message = await failure();

      expect(message).toBe(ErrorMessages.directConnectEndedDuringHandshake({ host: '127.0.0.1', port: 5000, listener }, true));
      expect(message).toMatch(/^127\.0\.0\.1:5000 ended the debug session during the DAP handshake/);
      expect(message).toContain('Nothing was started for this attach');
      expect(message).not.toContain('Proxy exited');
      expect(message).not.toContain('worker noise');
    });

    it('names the endpoint when the connection ends with no terminated event', async () => {
      duringDirectHandshake((emit) => {
        emit({ type: 'status', status: 'dap_connection_closed' });
      });

      const message = await failure();

      expect(message).toBe(ErrorMessages.directConnectEndedDuringHandshake({ host: '127.0.0.1', port: 5000, listener }, false));
      expect(message).toMatch(/^The connection to 127\.0\.0\.1:5000 ended during the DAP handshake/);
      expect(message).not.toContain('Proxy exited');
    });

    it('adds the endpoint to a worker error that does not name it, when the error comes before the exit', async () => {
      duringDirectHandshake((emit) => {
        emit({ type: 'error', message: 'Critical initialization error: DAP client disconnected' });
        fakeProcess.emit('exit', 1, null);
      });

      expect(await failure()).toBe(
        'Critical initialization error: DAP client disconnected [direct connect to 127.0.0.1:5000; no adapter process was started]'
      );
    });

    it('leaves a worker error that already names the endpoint as it is', async () => {
      const report = 'Critical initialization error: 127.0.0.1:5000 never answered the DAP "initialize" request (socket hang up).';
      duringDirectHandshake((emit) => {
        emit({ type: 'error', message: report });
      });

      expect(await failure()).toBe(report);
    });

    it('answers from the ending when it comes before the worker error', async () => {
      duringDirectHandshake((emit) => {
        emit({ type: 'status', status: 'dap_connection_closed' });
        emit({ type: 'error', message: 'Critical initialization error: DAP client disconnected' });
      });

      expect(await failure()).toBe(ErrorMessages.directConnectEndedDuringHandshake({ host: '127.0.0.1', port: 5000, listener }, false));
    });

    it.each([
      ['exited with an error code', 1, null, 'Code: 1, Signal: undefined'],
      ['was killed', null, 'SIGKILL', 'Code: null, Signal: SIGKILL']
    ] as const)('still describes a worker that %s as the worker, with its stderr, and says what was dialed', async (_what, code, signal, exit) => {
      // The review's case: a crash of ours is not the endpoint hanging up,
      // and its stack is the only evidence of it.
      duringDirectHandshake(() => {
        (fakeProcess.stderr as unknown as EventEmitter).emit('data', Buffer.from('TypeError: boom at worker' + String.fromCharCode(10)));
        fakeProcess.emit('exit', code, signal);
      });

      const message = await failure();

      expect(message).toContain(`Proxy exited during initialization. ${exit} [direct connect to 127.0.0.1:5000; no adapter process was started]`);
      expect(message).toContain('TypeError: boom at worker');
      expect(message).not.toContain('ended during the DAP handshake');
    });

    it('adds the endpoint when the error names only a longer port, and keeps the error it was given', async () => {
      duringDirectHandshake((emit) => {
        emit({ type: 'error', message: 'Critical initialization error: connect ECONNREFUSED 127.0.0.1:50001' });
      });

      expect(await failure()).toBe(
        'Critical initialization error: connect ECONNREFUSED 127.0.0.1:50001 [direct connect to 127.0.0.1:5000; no adapter process was started]'
      );
    });

    it('still words it by endpoint when this process stopped the worker in answer to terminated', async () => {
      // What the session does on `terminated`: it stops the proxy. The exit
      // that follows is the endpoint's ending all the same.
      duringDirectHandshake((emit) => {
        emit({ type: 'dapEvent', event: 'terminated', body: {} });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (proxyManager as any).isStopped = true;
        fakeProcess.emit('exit', 0, null);
      });

      expect(await failure()).toBe(ErrorMessages.directConnectEndedDuringHandshake({ host: '127.0.0.1', port: 5000, listener }, true));
    });

    it('describes the worker, not the endpoint, when this process stopped it with no terminated from the endpoint', async () => {
      duringDirectHandshake(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (proxyManager as any).isStopped = true;
        fakeProcess.emit('exit', 0, null);
      });

      const message = await failure();

      expect(message).toContain('Proxy exited during initialization. Code: 0');
      expect(message).toContain('[direct connect to 127.0.0.1:5000; no adapter process was started]');
    });

    it('stops listening for terminated once the start has settled', async () => {
      duringDirectHandshake((emit) => {
        emit({ type: 'status', status: 'dap_connection_closed' });
      });

      await failure();

      expect(proxyManager.listenerCount('terminated')).toBe(0);
    });
  });

  it('rejects when the proxy exits cleanly without completing initialization', async () => {
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setTimeout(() => {
            fakeProcess.emit('exit', 0, null);
          }, 0);
        }, 0);
      }
    });

    await expect(proxyManager.start(baseConfig)).rejects.toThrow(
      /Proxy exited during initialization\. Code: 0/
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('exited before initialization'),
      expect.any(Array)
    );
  });

  it('rejects when proxy exits during initialization with captured stderr', async () => {
    vi.useFakeTimers();
    try {
      const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
      fakeProcess.sendCommand.mockImplementation((cmd: any) => {
        if (cmd.cmd === 'init') {
          setTimeout(() => {
            stderrEmitter.emit('data', Buffer.from('boot failure\n'));
            fakeProcess.emit('exit', 2, 'SIGTERM');
          }, 0);
        }
      });

      const startPromise = proxyManager.start(baseConfig);
      const rejection = expect(startPromise).rejects.toThrow(
        /Proxy exit details -> code=2 signal=SIGTERM stderr:\nboot failure/
      );
      // Drive the init-retry backoff via fake timers: 35s covers the ~15.5s
      // backoff schedule plus timeout margins.
      await vi.advanceTimersByTimeAsync(35000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps worker stderr prefixes to logger levels and keeps captured lines unchanged (issue #534)', async () => {
    await completeStart();
    vi.mocked(logger.debug).mockClear();
    vi.mocked(logger.info).mockClear();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
    (proxyManager as unknown as { isInitialized: boolean }).isInitialized = false;

    const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
    stderrEmitter.emit('data', Buffer.from([
      '[DEBUG] dispatching request',
      '  cmd: dap',
      '}',
      '[INFO] worker ready',
      '[WARN] retrying request',
      '  attempt: 2',
      '[WARNING] compatibility warning',
      '[ERROR] adapter failed',
      'uncaught worker crash',
      '  at worker.js:10:2',
      '(node:1234) WARNING: Exited the environment with code 0',
      '    at exit (node:internal/process:1:1)',
      '',
    ].join('\n')));

    expect(logger.debug).toHaveBeenCalledWith('[ProxyManager STDERR] [DEBUG] dispatching request');
    expect(logger.debug).toHaveBeenCalledWith('[ProxyManager STDERR]   cmd: dap');
    expect(logger.debug).toHaveBeenCalledWith('[ProxyManager STDERR] }');
    expect(logger.info).toHaveBeenCalledWith('[ProxyManager STDERR] [INFO] worker ready');
    expect(logger.warn).toHaveBeenCalledWith('[ProxyManager STDERR] [WARN] retrying request');
    expect(logger.warn).toHaveBeenCalledWith('[ProxyManager STDERR]   attempt: 2');
    expect(logger.warn).toHaveBeenCalledWith('[ProxyManager STDERR] [WARNING] compatibility warning');
    expect(logger.error).toHaveBeenCalledWith('[ProxyManager STDERR] [ERROR] adapter failed');
    expect(logger.error).toHaveBeenCalledWith('[ProxyManager STDERR] uncaught worker crash');
    expect(logger.error).toHaveBeenCalledWith('[ProxyManager STDERR]   at worker.js:10:2');
    expect(logger.warn).toHaveBeenCalledWith(
      '[ProxyManager STDERR] (node:1234) WARNING: Exited the environment with code 0'
    );
    expect(logger.warn).toHaveBeenCalledWith(
      '[ProxyManager STDERR]     at exit (node:internal/process:1:1)'
    );

    expect((proxyManager as unknown as { stderrBuffer: string[] }).stderrBuffer).toEqual([
      '[DEBUG] dispatching request',
      '  cmd: dap',
      '}',
      '[INFO] worker ready',
      '[WARN] retrying request',
      '  attempt: 2',
      '[WARNING] compatibility warning',
      '[ERROR] adapter failed',
      'uncaught worker crash',
      '  at worker.js:10:2',
      '(node:1234) WARNING: Exited the environment with code 0',
      '    at exit (node:internal/process:1:1)',
    ]);
  });

  it('caps stderr embedded in init-exit errors and never leaks secrets (issue #146)', async () => {
    const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          // Acknowledge init so start() reaches the wait-for-initialized phase,
          // then dump 15 stderr lines (one secret-bearing) and exit.
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setTimeout(() => {
            for (let i = 1; i <= 14; i++) {
              stderrEmitter.emit('data', Buffer.from(`stderr-line-${String(i).padStart(2, '0')}\n`));
            }
            stderrEmitter.emit('data', Buffer.from('GITHUB_PAT=github_pat_supersecret1234567890\n'));
            fakeProcess.emit('exit', 1, null);
          }, 0);
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    await expect(startPromise).rejects.toThrow(/Proxy exited during initialization\. Code: 1/);
    const err = await rejectionOf(startPromise);

    // Capped to the last 10 of 15 lines, labelled as such
    expect(err.message).toContain('(last 10 of 15 lines)');
    expect(err.message).toContain('stderr-line-06');
    expect(err.message).toContain('stderr-line-14');
    expect(err.message).not.toContain('stderr-line-05');
    expect(err.message).not.toContain('stderr-line-01');
    // The secret never reaches the user-facing error
    expect(err.message).not.toContain('github_pat_supersecret');
  });

  it('truncates an oversized stderr tail embedded in the init-exit error (issue #146)', async () => {
    const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setTimeout(() => {
            // 12 lines of ~300 chars each; the last 10 joined exceed the 2000-char cap.
            for (let i = 1; i <= 12; i++) {
              const marker = `MARKER-${String(i).padStart(2, '0')}`;
              stderrEmitter.emit('data', Buffer.from(marker + 'x'.repeat(300 - marker.length) + '\n'));
            }
            fakeProcess.emit('exit', 1, null);
          }, 0);
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    await expect(startPromise).rejects.toThrow(/Proxy exited during initialization/);
    const err = await rejectionOf(startPromise);

    // Truncation marker present; the stderr tail is bounded near the 2000-char cap.
    expect(err.message).toContain('…');
    const stderrPortion = err.message.slice(err.message.indexOf('\nStderr output'));
    expect(stderrPortion.length).toBeLessThan(2200);
    // The newest line survives; the front of the last-10 block was sliced off.
    expect(err.message).toContain('MARKER-12');
    expect(err.message).not.toContain('MARKER-03');
  });

  it('bounds the stderr capture buffer to 100 lines (issue #146)', async () => {
    const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setTimeout(() => {
            // 150 lines — the buffer must retain only the most recent 100.
            for (let i = 1; i <= 150; i++) {
              stderrEmitter.emit('data', Buffer.from(`line-${String(i).padStart(3, '0')}\n`));
            }
            fakeProcess.emit('exit', 1, null);
          }, 0);
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    await expect(startPromise).rejects.toThrow(/Proxy exited during initialization/);
    const err = await rejectionOf(startPromise);

    // Buffer bounded at 100 (not 150), so the label reports 100 and the newest line survives.
    expect(err.message).toContain('(last 10 of 100 lines)');
    expect(err.message).toContain('line-150');
    expect(err.message).toContain('line-141');
    expect(err.message).not.toContain('line-140');
  });

  it('redacts a secret that straddles a stderr chunk boundary (issue #151)', async () => {
    const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setTimeout(() => {
            // One secret assignment split mid-value across two stream chunks.
            stderrEmitter.emit('data', Buffer.from('GITHUB_PAT=github_pat_supersecret'));
            stderrEmitter.emit('data', Buffer.from('tail1234567890\n'));
            fakeProcess.emit('exit', 1, null);
          }, 0);
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    await expect(startPromise).rejects.toThrow(/Proxy exited during initialization/);
    const err = await rejectionOf(startPromise);

    // Neither half of the split secret may surface anywhere.
    expect(err.message).not.toContain('supersecret');
    expect(err.message).not.toContain('tail1234567890');
    expect(err.message).toContain('[REDACTED — line contained sensitive data]');
    for (const call of vi.mocked(logger.error).mock.calls) {
      expect(String(call[0])).not.toContain('tail1234567890');
    }
  });

  it('sanitizes multi-line stderr chunks per line, not per chunk (issue #151)', async () => {
    const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setTimeout(() => {
            // A benign line and a secret-bearing line arriving in the same chunk:
            // only the secret-bearing line should be redacted.
            stderrEmitter.emit('data', Buffer.from(
              'benign-diagnostic-line\nGITHUB_PAT=github_pat_secret1234567890\n'
            ));
            fakeProcess.emit('exit', 1, null);
          }, 0);
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    await expect(startPromise).rejects.toThrow(/Proxy exited during initialization/);
    const err = await rejectionOf(startPromise);

    expect(err.message).toContain('benign-diagnostic-line');
    expect(err.message).not.toContain('github_pat_secret');
    expect(err.message).toContain('[REDACTED — line contained sensitive data]');
  });

  it('flushes a trailing partial stderr line when the stream ends (issue #151)', async () => {
    const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
    fakeProcess.sendCommand.mockImplementation((cmd: any) => {
      if (cmd.cmd === 'init') {
        setTimeout(() => {
          fakeProcess.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: cmd.sessionId
          });
          setTimeout(() => {
            // A crashing process's final write often lacks a trailing newline.
            stderrEmitter.emit('data', Buffer.from('fatal: adapter exploded'));
            stderrEmitter.emit('end');
            fakeProcess.emit('exit', 1, null);
          }, 0);
        }, 0);
      }
    });

    const startPromise = proxyManager.start(baseConfig);
    await expect(startPromise).rejects.toThrow(/Proxy exited during initialization/);
    const err = await rejectionOf(startPromise);

    expect(err.message).toContain('fatal: adapter exploded');
  });

  it('includes a partial stderr line flushed after exit in captured exit details (issue #151)', async () => {
    vi.useFakeTimers();
    try {
      const stderrEmitter = fakeProcess.stderr as unknown as EventEmitter;
      fakeProcess.sendCommand.mockImplementation((cmd: any) => {
        if (cmd.cmd === 'init') {
          setTimeout(() => {
            // The pipe can drain after the process 'exit' event: the trailing
            // partial line arrives via stream 'end' only after exit fired.
            stderrEmitter.emit('data', Buffer.from('late boot failure'));
            fakeProcess.emit('exit', 2, 'SIGTERM');
            stderrEmitter.emit('end');
          }, 0);
        }
      });

      const startPromise = proxyManager.start(baseConfig);
      const rejection = expect(startPromise).rejects.toThrow(
        /Proxy exit details -> code=2 signal=SIGTERM stderr:\nlate boot failure/
      );
      // Drive the init-retry backoff via fake timers: 35s covers the ~15.5s
      // backoff schedule plus timeout margins.
      await vi.advanceTimersByTimeAsync(35000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails to start when bootstrap worker script is missing', async () => {
    vi.mocked(fileSystem.pathExists).mockResolvedValue(false);

    await expect(proxyManager.start(baseConfig)).rejects.toThrow(/Bootstrap worker script not found/);
    expect(fileSystem.pathExists).toHaveBeenCalled();
    expect(launchProxySpy).not.toHaveBeenCalled();
  });

  it('throws when proxy launcher does not provide a pid', async () => {
    launchProxySpy.mockReturnValueOnce({
      sendCommand: vi.fn(),
      killed: false
    } as unknown as IProxyProcess);

    await expect(proxyManager.start(baseConfig)).rejects.toThrow('Proxy process is invalid or PID is missing');
  });

  describe('findProxyScript resolution', () => {
    const createManagerWithModuleUrl = (moduleUrl: string, pathExists = true) => {
      const fsMock = {
        pathExists: vi.fn().mockResolvedValue(pathExists)
      } as unknown as IFileSystem;

      return {
        manager: new ProxyManager(
          null,
          proxyProcessLauncher,
          fsMock,
          logger,
          {
            moduleUrl,
            cwd: () => '/runtime/cwd'
          }
        ),
        fsMock
      };
    };

    it('resolves proxy script when module lives under dist/', async () => {
      const moduleUrl = pathToFileURL(path.join(process.cwd(), 'fake', 'dist', 'proxy-manager.mjs')).href;
      const { manager, fsMock } = createManagerWithModuleUrl(moduleUrl);

      const scriptPath = await (manager as unknown as { findProxyScript: () => Promise<string> }).findProxyScript();

      const expectedPath = path.join(process.cwd(), 'fake', 'dist', 'proxy', 'proxy-bootstrap.js');
      expect(fsMock.pathExists).toHaveBeenCalledWith(expectedPath);
      expect(scriptPath).toBe(expectedPath);
    });

    it('resolves proxy script when module lives under dist/proxy/', async () => {
      const moduleUrl = pathToFileURL(path.join(process.cwd(), 'fake', 'dist', 'proxy', 'proxy-manager.mjs')).href;
      const { manager, fsMock } = createManagerWithModuleUrl(moduleUrl);

      const scriptPath = await (manager as unknown as { findProxyScript: () => Promise<string> }).findProxyScript();

      const expectedPath = path.join(process.cwd(), 'fake', 'dist', 'proxy', 'proxy-bootstrap.js');
      expect(fsMock.pathExists).toHaveBeenCalledWith(expectedPath);
      expect(scriptPath).toBe(expectedPath);
    });

    it('falls back to development layout when outside dist', async () => {
      const moduleUrl = pathToFileURL(path.join(process.cwd(), 'fake', 'src', 'proxy', 'proxy-manager.ts')).href;
      const { manager, fsMock } = createManagerWithModuleUrl(moduleUrl);

      const scriptPath = await (manager as unknown as { findProxyScript: () => Promise<string> }).findProxyScript();

      const expectedPath = path.join(process.cwd(), 'fake', 'dist', 'proxy', 'proxy-bootstrap.js');
      expect(fsMock.pathExists).toHaveBeenCalledWith(expectedPath);
      expect(scriptPath).toBe(expectedPath);
    });

    it('throws meaningful error when proxy script is missing', async () => {
      const moduleUrl = pathToFileURL(path.join(process.cwd(), 'fake', 'src', 'proxy', 'proxy-manager.ts')).href;
      const { manager } = createManagerWithModuleUrl(moduleUrl, false);

      await expect(
        (manager as unknown as { findProxyScript: () => Promise<string> }).findProxyScript()
      ).rejects.toThrow(/Bootstrap worker script not found/);
    });
  });

  describe('stop and cleanup behavior', () => {
    it.each([
      { platform: 'linux', language: DebugLanguage.JAVASCRIPT, spawned: true, timeoutMs: 25000 },
      { platform: 'linux', language: DebugLanguage.PYTHON, spawned: true, timeoutMs: 5000 },
      { platform: 'win32', language: DebugLanguage.PYTHON, spawned: false, timeoutMs: 5000 },
      { platform: 'win32', language: DebugLanguage.PYTHON, spawned: true, timeoutMs: 8000 },
      { platform: 'win32', language: DebugLanguage.JAVASCRIPT, spawned: true, timeoutMs: 28000 }
    ])('allows $language cleanup on $platform (spawned=$spawned) until $timeoutMs ms', async ({ platform, language, spawned, timeoutMs }) => {
      const original = process.platform;
      try {
        Object.defineProperty(process, 'platform', { value: platform });
        await completeStart({ ...baseConfig, language });
        fakeProcess.emit('message', {
          type: 'status', sessionId: baseConfig.sessionId,
          ...(spawned ? { status: 'adapter_spawned', pid: 123 } : { status: 'direct_connect', host: 'localhost', port: 5678 })
        });
        vi.useFakeTimers();
        let stopped = false;
        const stopping = proxyManager.stop().then(() => { stopped = true; });

        await vi.advanceTimersByTimeAsync(timeoutMs - 1);
        expect(fakeProcess.send).toHaveBeenCalledWith({ cmd: 'terminate', sessionId: baseConfig.sessionId });
        expect(fakeProcess.kill).not.toHaveBeenCalled();
        expect(stopped).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await stopping;
        expect(fakeProcess.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
        vi.useRealTimers();
      }
    });

    it('sends terminate and force kills when proxy does not exit in time', async () => {
      vi.useFakeTimers();
      try {
        (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
        (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;

        fakeProcess.killed = false;
        fakeProcess.exitCode = null;
        fakeProcess.send.mockClear();
        fakeProcess.kill.mockClear();

        const stopPromise = proxyManager.stop();

        await vi.advanceTimersByTimeAsync(5000);
        await vi.runOnlyPendingTimersAsync();
        await stopPromise;

        expect(fakeProcess.send).toHaveBeenCalledWith({ cmd: 'terminate', sessionId: baseConfig.sessionId });
        expect(fakeProcess.kill).toHaveBeenCalledWith('SIGKILL');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Timeout waiting for proxy exit'));
      } finally {
        // Without the finally, a failed assertion above would leak fake
        // timers into the next shuffled test (issue #420).
        vi.useRealTimers();
      }
    });

    it('resolves immediately when proxy already exited', async () => {
      (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
      (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;
      // Actual death evidence: exitCode set. (killed alone no longer counts —
      // Node latches it on any delivered signal, issue #502.)
      fakeProcess.killed = true;
      fakeProcess.exitCode = 0;

      const stopPromise = proxyManager.stop();
      await stopPromise;

      expect(fakeProcess.send).not.toHaveBeenCalled();
      expect(fakeProcess.kill).not.toHaveBeenCalled();
    });

    it('still terminates and escalates when killed is latched but the process never exited (issue #502)', async () => {
      // ChildProcess.killed flips on any *delivered* signal, not on death: a
      // prior kill() must not neuter the terminate send, the SIGKILL, or turn
      // stop() into an instant no-op against a live worker.
      vi.useFakeTimers();
      try {
        (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
        (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;

        fakeProcess.killed = true;
        fakeProcess.exitCode = null;
        fakeProcess.signalCode = null;
        fakeProcess.send.mockClear();
        fakeProcess.kill.mockClear();

        const stopPromise = proxyManager.stop();

        await vi.advanceTimersByTimeAsync(5000);
        await vi.runOnlyPendingTimersAsync();
        await stopPromise;

        expect(fakeProcess.send).toHaveBeenCalledWith({ cmd: 'terminate', sessionId: baseConfig.sessionId });
        expect(fakeProcess.kill).toHaveBeenCalledWith('SIGKILL');
      } finally {
        vi.useRealTimers();
      }
    });

    it('isRunning() reflects actual exit evidence, not delivered signals (issue #502)', async () => {
      await completeStart();
      expect(proxyManager.isRunning()).toBe(true);

      // A delivered signal alone (killed latched) is NOT death.
      fakeProcess.killed = true;
      expect(proxyManager.isRunning()).toBe(true);

      // Actual exit evidence is.
      fakeProcess.exitCode = 0;
      expect(proxyManager.isRunning()).toBe(false);
    });

    it('getProxyPid() reports the worker pid and survives stop()/cleanup (issue #502)', async () => {
      await completeStart();
      expect(proxyManager.getProxyPid()).toBe(4242);

      const stopPromise = proxyManager.stop();
      fakeProcess.exitCode = 0;
      fakeProcess.emit('exit', 0, null);
      await stopPromise;

      // cleanup() nulls the process handle, but the pid must remain readable
      // so callers can verify the worker actually died after teardown.
      expect(proxyManager.getProxyPid()).toBe(4242);
    });

    it('does not log "exited before initialization" for the exit that follows a clean stop (issue #530)', async () => {
      await proxyManager.start(baseConfig);
      // Initialize through the real message path so the everInitialized
      // latch is exercised, not poked
      fakeProcess.emit('message', {
        type: 'status',
        status: 'adapter_connected',
        sessionId: baseConfig.sessionId
      });

      fakeProcess.killed = false;
      fakeProcess.send.mockClear();

      const stopPromise = proxyManager.stop();
      // Let stop() pass its drain and run cleanup() (which resets
      // isInitialized) before the process exit lands — the real ordering
      await new Promise((resolve) => setImmediate(resolve));
      expect(fakeProcess.send).toHaveBeenCalledWith({ cmd: 'terminate', sessionId: baseConfig.sessionId });

      fakeProcess.emit('exit', 0, null);
      await stopPromise;

      const preInitErrors = vi.mocked(logger.error).mock.calls
        .filter((call: unknown[]) => String(call[0]).includes('exited before initialization'));
      expect(preInitErrors).toEqual([]);
    });

    it('still logs "exited before initialization" when the proxy dies uninitialized (issue #530)', async () => {
      // An init that is acknowledged but never completes: the proxy dies first.
      fakeProcess.sendCommand.mockImplementation((cmd: any) => {
        if (cmd.cmd === 'init') {
          process.nextTick(() => {
            fakeProcess.emit('message', { type: 'status', status: 'init_received', sessionId: cmd.sessionId });
            setImmediate(() => fakeProcess.emit('exit', 1, null));
          });
        }
      });

      await expect(proxyManager.start(baseConfig)).rejects.toThrow(/Proxy exited during initialization/);

      const preInitErrors = vi.mocked(logger.error).mock.calls
        .filter((call: unknown[]) => String(call[0]).includes('exited before initialization'));
      expect(preInitErrors.length).toBe(1);
    });

    it('cleanup rejects all pending requests and clears launch barrier', () => {
      const pendingReject = vi.fn();
      (proxyManager as unknown as { pendingDapRequests: Map<string, any> }).pendingDapRequests.set('req-1', {
        reject: pendingReject,
        resolve: vi.fn(),
        command: 'threads'
      });

      const barrier = {
        dispose: vi.fn()
      } as unknown as AdapterLaunchBarrier;
      (proxyManager as unknown as { setActiveLaunchBarrier: (b: AdapterLaunchBarrier, id: string) => void }).setActiveLaunchBarrier.call(
        proxyManager,
        barrier,
        'req-1'
      );

      (proxyManager as unknown as { cleanup: () => void }).cleanup();

      expect(pendingReject).toHaveBeenCalledWith(expect.any(Error));
      expect(barrier.dispose).toHaveBeenCalled();
      expect((proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests.size).toBe(0);
    });
  });

  describe('sendCommand diagnostics', () => {
    it('throws when proxy process is unavailable', () => {
      (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = null;
      expect(() => (proxyManager as unknown as { sendCommand: (cmd: object) => void }).sendCommand({ cmd: 'init' })).toThrow(
        'Proxy process not available'
      );
    });

    it('logs pre/post IPC details and handles transport errors', async () => {
      await completeStart();

      const childProcess = { connected: false, pid: 2222, killed: false };
      (fakeProcess as unknown as { childProcess: typeof childProcess }).childProcess = childProcess;

      fakeProcess.sendCommand.mockImplementationOnce(() => {
        childProcess.connected = true;
      });

      (proxyManager as unknown as { sendCommand: (cmd: object) => void }).sendCommand({ cmd: 'ping' });
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Command dispatched via proxy process'));

      fakeProcess.sendCommand.mockImplementation(() => {
        throw new Error('ipc failure');
      });

      expect(() => (proxyManager as unknown as { sendCommand: (cmd: object) => void }).sendCommand({ cmd: 'ping' })).toThrow(
        'ipc failure'
      );
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to send command (pid=2222'), expect.any(Error));
    });

    it('logs exit details when sending commands after proxy has exited', () => {
      (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = {
        killed: true,
        sendCommand: vi.fn()
      } as unknown as IProxyProcess;
      (proxyManager as unknown as { lastExitDetails: any }).lastExitDetails = {
        code: 5,
        signal: 'SIGTERM',
        timestamp: Date.now(),
        capturedStderr: ['fatal error']
      };

      expect(() => (proxyManager as unknown as { sendCommand: (cmd: object) => void }).sendCommand({ cmd: 'dap' })).toThrow(
        'Proxy process not available'
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Attempted to send command after proxy unavailable. Last exit'),
        ['fatal error']
      );
    });

    it('logs generic availability error when exit details are missing', () => {
      (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = {
        killed: true,
        sendCommand: vi.fn()
      } as unknown as IProxyProcess;
      (proxyManager as unknown as { lastExitDetails: any }).lastExitDetails = undefined;

      expect(() => (proxyManager as unknown as { sendCommand: (cmd: object) => void }).sendCommand({ cmd: 'dap' })).toThrow(
        'Proxy process not available'
      );
      expect(logger.error).toHaveBeenCalledWith(
        '[ProxyManager] Attempted to send command but proxy process is not available (no exit details recorded).'
      );
    });
  });

  it('logs IPC telemetry and heartbeat events from setupEventHandlers', () => {
    const proxy = new EventEmitter() as unknown as IProxyProcess;
    (proxy as unknown as { sendCommand: (cmd: unknown) => void }).sendCommand = vi.fn();
    (proxy as unknown as { killed: boolean }).killed = false;
    (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = proxy;

    (proxyManager as unknown as { setupEventHandlers: () => void }).setupEventHandlers();

    proxy.emit('ipc-send-start', { pid: 1, connectedBefore: false, summary: 'init' });
    proxy.emit('ipc-send-complete', { pid: 1, connectedAfter: true, summary: 'init', queueSizeBefore: 0, queueSizeAfter: 0 });
    proxy.emit('ipc-send-failed', { pid: 1, killed: false, childProcessKilled: false, summary: 'init' });
    proxy.emit('ipc-send-error', { pid: 1, error: 'boom', summary: 'init' });
    (proxyManager as unknown as { handleProxyMessage: (msg: unknown) => void }).handleProxyMessage({
      type: 'ipc-heartbeat',
      counter: 1,
      timestamp: 123
    });
    (proxyManager as unknown as { handleProxyMessage: (msg: unknown) => void }).handleProxyMessage({
      type: 'ipc-heartbeat-tick',
      timestamp: 456
    });

    const debugMessages = vi.mocked(logger.debug).mock.calls.map((call) => call[0]);
    expect(debugMessages).toContain(`[ProxyManager] IPC send start pid=1 connected=false summary=init`);
    expect(debugMessages).toContain(
      `[ProxyManager] IPC send complete pid=1 connected=true summary=init queueBefore=0 queueAfter=0`
    );
    expect(logger.warn).toHaveBeenCalledWith(
      `[ProxyManager] IPC send returned false pid=1 killed=false childKilled=false summary=init`
    );
    expect(logger.error).toHaveBeenCalledWith(
      `[ProxyManager] IPC send error pid=1 error=boom summary=init`
    );
    expect(debugMessages).toContain(`[ProxyManager] Received worker heartbeat counter=1 timestamp=123`);
    expect(debugMessages).toContain(`[ProxyManager] Received worker heartbeat tick timestamp=456`);
  });

  describe('handleProxyExit', () => {
    it('rejects pending requests and emits the exit event', () => {
      const exitListener = vi.fn();
      proxyManager.on('exit', exitListener);

      (proxyManager as unknown as { pendingDapRequests: Map<string, any> }).pendingDapRequests.set('req', {
        reject: vi.fn(),
        resolve: vi.fn(),
        command: 'evaluate'
      });
      (proxyManager as unknown as { activeLaunchBarrier: AdapterLaunchBarrier | null }).activeLaunchBarrier = {
        awaitResponse: true,
        onRequestSent: vi.fn(),
        onProxyStatus: vi.fn(),
        onDapEvent: vi.fn(),
        onProxyExit: vi.fn(),
        waitUntilReady: vi.fn(),
        dispose: vi.fn()
      };
      (proxyManager as unknown as { activeLaunchBarrierRequestId: string | null }).activeLaunchBarrierRequestId = 'req';

      (proxyManager as unknown as { handleProxyExit: (code: number | null, signal: string | null) => void }).handleProxyExit(9, 'SIGTERM');

      expect(exitListener).toHaveBeenCalledWith(9, 'SIGTERM');
      expect((proxyManager as unknown as { pendingDapRequests: Map<string, any> }).pendingDapRequests.size).toBe(0);
      expect(
        (proxyManager as unknown as { activeLaunchBarrier: AdapterLaunchBarrier | null }).activeLaunchBarrier
      ).toBeNull();
    });
  });

  describe('launch barrier integration', () => {
    it('handles fire-and-forget barriers in sendDapRequest', async () => {
      const barrier = {
        awaitResponse: false,
        onRequestSent: vi.fn(),
        onProxyStatus: vi.fn(),
        onDapEvent: vi.fn(),
        onProxyExit: vi.fn(),
        waitUntilReady: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn()
      };
      const adapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVASCRIPT
      }).withLaunchBarrier(barrier);

      const manager = new ProxyManager(adapter, proxyProcessLauncher, fileSystem, logger);
      (manager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
      (manager as unknown as { isInitialized: boolean }).isInitialized = true;
      (manager as unknown as { sessionId: string | null }).sessionId = 'barrier-session';

      fakeProcess.sendCommand.mockImplementation(() => undefined);

      const response = await manager.sendDapRequest('launch');

      expect(response).toEqual({});
      expect(barrier.onRequestSent).toHaveBeenCalled();
      expect(barrier.waitUntilReady).toHaveBeenCalled();
      expect(barrier.dispose).toHaveBeenCalled();
    });
  });

  it('attaches listeners for proxy messages and forwards status events', async () => {
    const listener = vi.fn();
    proxyManager.on('adapter-capabilities', listener);
    const capabilities = { supportsConfigurationDoneRequest: true };

    // Default mock in beforeEach completes the start.
    await proxyManager.start(baseConfig);

    listener.mockClear();

    fakeProcess.emit('message', {
      type: 'status' as const,
      sessionId: baseConfig.sessionId,
      status: 'adapter_capabilities' as const,
      capabilities
    });

    expect(listener).toHaveBeenCalledWith(capabilities);
  });

  it('emits lifecycle events when adapter-driven statuses arrive', async () => {
    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.PYTHON,
      resolveExecutablePath: async () => 'python-auto'
    });

    proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger
    );

    const config: ProxyConfig = {
      ...baseConfig,
      executablePath: undefined
    };

    const context = await (proxyManager as unknown as {
      prepareSpawnContext(cfg: ProxyConfig): Promise<{ executablePath: string }>;
    }).prepareSpawnContext(config);

    expect(adapter.validateEnvironment).toHaveBeenCalled();
    expect(adapter.resolveExecutablePath).toHaveBeenCalled();
    expect(context.executablePath).toBe('python-auto');

    const initialized = vi.fn();
    const adapterConfigured = vi.fn();
    const exit = vi.fn();
    proxyManager.on('initialized', initialized);
    proxyManager.on('adapter-configured', adapterConfigured);
    proxyManager.on('exit', exit);

    (proxyManager as unknown as { sessionId: string | null }).sessionId = config.sessionId;

    (proxyManager as unknown as {
      handleStatusMessage: (msg: object) => void;
    }).handleStatusMessage({
      type: 'status',
      sessionId: config.sessionId,
      status: 'adapter_configured_and_launched'
    });

    expect(initialized).toHaveBeenCalled();
    expect(adapterConfigured).toHaveBeenCalled();

    (proxyManager as unknown as {
      handleStatusMessage: (msg: object) => void;
    }).handleStatusMessage({
      type: 'status',
      sessionId: config.sessionId,
      status: 'adapter_exited',
      code: 9,
      signal: 'SIGTERM'
    });

    expect(exit).toHaveBeenCalledWith(9, 'SIGTERM', undefined);
  });

  it('resolves DAP responses and captures thread ids', async () => {
    (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
    (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
    (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;
    (proxyManager as unknown as { dapState: ReturnType<typeof createInitialState> | null }).dapState =
      createInitialState(baseConfig.sessionId);

    fakeProcess.sendCommand.mockImplementation((payload) => {
      if (payload.cmd === 'dap') {
        (proxyManager as unknown as {
          handleProxyMessage: (message: object) => void;
        }).handleProxyMessage({
          type: 'dapResponse',
          sessionId: baseConfig.sessionId,
          requestId: payload.requestId,
          success: true,
          response: {
            type: 'response',
            seq: 10,
            request_seq: 5,
            command: payload.dapCommand,
            success: true,
            body: {
              threads: [{ id: 77, name: 'main' }]
            }
          }
        });
      }
    });

    const response = await proxyManager.sendDapRequest<any>('threads');

    expect(response.command).toBe('threads');
    expect(proxyManager.getCurrentThreadId()).toBe(77);
    expect(fakeProcess.sendCommand).toHaveBeenCalledWith(expect.objectContaining({ dapCommand: 'threads' }));
    const pending = (proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests;
    expect(pending.size).toBe(0);
  });

  it('does not clobber a stopped-event thread id with threads[0] from a threads response', async () => {
    (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
    (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
    (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;
    (proxyManager as unknown as { dapState: ReturnType<typeof createInitialState> | null }).dapState =
      createInitialState(baseConfig.sessionId);

    // Breakpoint hits on worker thread 12
    (proxyManager as unknown as {
      handleProxyMessage: (message: object) => void;
    }).handleProxyMessage({
      type: 'dapEvent',
      sessionId: baseConfig.sessionId,
      event: 'stopped',
      body: { threadId: 12, reason: 'breakpoint' }
    });
    expect(proxyManager.getCurrentThreadId()).toBe(12);
    // handleProxyMessage syncs isInitialized from the functional-core state,
    // which this test primes as uninitialized — restore the flag.
    (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;

    fakeProcess.sendCommand.mockImplementation((payload) => {
      if (payload.cmd === 'dap') {
        (proxyManager as unknown as {
          handleProxyMessage: (message: object) => void;
        }).handleProxyMessage({
          type: 'dapResponse',
          sessionId: baseConfig.sessionId,
          requestId: payload.requestId,
          success: true,
          response: {
            type: 'response',
            seq: 11,
            request_seq: 6,
            command: payload.dapCommand,
            success: true,
            body: {
              threads: [{ id: 1, name: 'main' }, { id: 12, name: 'worker' }]
            }
          }
        });
      }
    });

    // A list_threads-style lookup must not retarget the anchored thread
    await proxyManager.sendDapRequest<any>('threads');

    expect(proxyManager.getCurrentThreadId()).toBe(12);
  });

  // Issue #496: an anchor adopted via setCurrentThreadId() (the frameless-thread
  // fallback and the get_stack_trace {threadId} path) must survive subsequent
  // proxy messages — the functional-core state echo used to restore the stale
  // stopped-event thread over it on every response and event.
  describe('adopted thread anchor persistence (issue #496)', () => {
    const primeStoppedOnThread1 = () => {
      (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;
      (proxyManager as unknown as { dapState: ReturnType<typeof createInitialState> | null }).dapState =
        createInitialState(baseConfig.sessionId);

      // The DAP-stopped thread reports no frames in the #496 scenario; the
      // session layer then adopts a frame-bearing thread via setCurrentThreadId.
      (proxyManager as unknown as {
        handleProxyMessage: (message: object) => void;
      }).handleProxyMessage({
        type: 'dapEvent',
        sessionId: baseConfig.sessionId,
        event: 'stopped',
        body: { threadId: 1, reason: 'pause' }
      });
      expect(proxyManager.getCurrentThreadId()).toBe(1);
      // handleProxyMessage syncs isInitialized from the functional-core state,
      // which this test primes as uninitialized — restore the flag.
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;

      proxyManager.setCurrentThreadId(2);
      expect(proxyManager.getCurrentThreadId()).toBe(2);
    };

    const respondToDapWith = (body: object) => {
      fakeProcess.sendCommand.mockImplementation((payload) => {
        if (payload.cmd === 'dap') {
          (proxyManager as unknown as {
            handleProxyMessage: (message: object) => void;
          }).handleProxyMessage({
            type: 'dapResponse',
            sessionId: baseConfig.sessionId,
            requestId: payload.requestId,
            success: true,
            response: {
              type: 'response',
              seq: 21,
              request_seq: 7,
              command: payload.dapCommand,
              success: true,
              body
            }
          });
        }
      });
    };

    it('survives a threads response (list_threads)', async () => {
      primeStoppedOnThread1();
      respondToDapWith({ threads: [{ id: 1, name: 'main' }, { id: 2, name: 'worker' }] });

      await proxyManager.sendDapRequest<any>('threads');

      expect(proxyManager.getCurrentThreadId()).toBe(2);
    });

    it('survives an unrelated output event', () => {
      primeStoppedOnThread1();

      (proxyManager as unknown as {
        handleProxyMessage: (message: object) => void;
      }).handleProxyMessage({
        type: 'dapEvent',
        sessionId: baseConfig.sessionId,
        event: 'output',
        body: { category: 'stdout', output: 'hello\n' }
      });

      expect(proxyManager.getCurrentThreadId()).toBe(2);
    });

    it('survives a stackTrace response (anchor is not single-use)', async () => {
      primeStoppedOnThread1();
      respondToDapWith({
        stackFrames: [{ id: 1000, name: 'main', line: 7, column: 1 }],
        totalFrames: 1
      });

      await proxyManager.sendDapRequest<any>('stackTrace', { threadId: 2 });

      expect(proxyManager.getCurrentThreadId()).toBe(2);
    });

    it('still re-anchors on a genuine stopped event', () => {
      primeStoppedOnThread1();

      (proxyManager as unknown as {
        handleProxyMessage: (message: object) => void;
      }).handleProxyMessage({
        type: 'dapEvent',
        sessionId: baseConfig.sessionId,
        event: 'stopped',
        body: { threadId: 7, reason: 'breakpoint' }
      });

      expect(proxyManager.getCurrentThreadId()).toBe(7);
    });
  });

  it('rejects DAP requests on proxy error', async () => {
    (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
    (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
    (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;
    (proxyManager as unknown as { dapState: ReturnType<typeof createInitialState> | null }).dapState =
      createInitialState(baseConfig.sessionId);

    fakeProcess.sendCommand.mockImplementation((payload) => {
      if (payload.cmd === 'dap') {
        (proxyManager as unknown as {
          handleProxyMessage: (message: object) => void;
        }).handleProxyMessage({
          type: 'dapResponse',
          sessionId: baseConfig.sessionId,
          requestId: payload.requestId,
          success: false,
          error: 'Request failed'
        });
      }
    });

    await expect(proxyManager.sendDapRequest('launch')).rejects.toThrow(/Request failed/);
    const pending = (proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests;
    expect(pending.size).toBe(0);
  });

  it('rejects DAP requests when timeout elapses', async () => {
    (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
    (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
    (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;

    vi.useFakeTimers();
    try {
      fakeProcess.sendCommand.mockImplementation(() => {
        // Do not emit any response to force timeout
      });

      const request = proxyManager.sendDapRequest('continue');
      const rejection = expect(request).rejects.toThrow(/Debug adapter did not respond to 'continue'/);

      await vi.advanceTimersByTimeAsync(35000);

      await rejection;
      const pending = (proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests;
      expect(pending.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates sendCommand transport errors and clears pending requests', async () => {
    await completeStart();

    fakeProcess.sendCommand.mockClear();
    fakeProcess.sendCommand.mockImplementation(() => {
      throw new Error('transport failure');
    });

    await expect(proxyManager.sendDapRequest('threads')).rejects.toThrow('transport failure');
    expect((proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests.size).toBe(0);
  });

  it('rejects pending DAP requests when proxy exits', async () => {
    await completeStart();

    fakeProcess.sendCommand.mockClear();
    let requestId: string | null = null;
    fakeProcess.sendCommand.mockImplementation((payload) => {
      requestId = payload.requestId;
    });

    const pendingPromise = proxyManager.sendDapRequest('evaluate');

    expect(requestId).not.toBeNull();
    setImmediate(() => {
      fakeProcess.emit('exit', 1, null);
    });

    await expect(pendingPromise).rejects.toThrow('Proxy exited');
    expect((proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests.size).toBe(0);
  });

  it('rejects initialization when proxy exits with non-zero status before readiness', async () => {
    vi.useFakeTimers();
    try {
      const config: ProxyConfig = {
        ...baseConfig,
      };

      fakeProcess.sendCommand.mockImplementation(() => {
        // Simulate proxy exit on first attempt
        setImmediate(() => {
          fakeProcess.emit('exit', 7, null);
        });
      });

      const startPromise = proxyManager.start(config);
      // With retry logic, error message is different
      const rejection = expect(startPromise).rejects.toThrow(/Failed to initialize proxy after \d+ attempts/);

      // Drive the init-retry backoff via fake timers: 35s covers the ~15.5s
      // backoff schedule plus timeout margins.
      await vi.advanceTimersByTimeAsync(35000);

      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects initialization when proxy exits via signal before readiness', async () => {
    vi.useFakeTimers();
    try {
      const config: ProxyConfig = {
        ...baseConfig,
      };

      fakeProcess.sendCommand.mockImplementation(() => {
        // Simulate proxy exit on first attempt
        setImmediate(() => {
          fakeProcess.emit('exit', null, 'SIGTERM');
        });
      });

      const startPromise = proxyManager.start(config);
      // With retry logic, error message is different
      const rejection = expect(startPromise).rejects.toThrow(/Failed to initialize proxy after \d+ attempts/);

      // Drive the init-retry backoff via fake timers: 35s covers the ~15.5s
      // backoff schedule plus timeout margins.
      await vi.advanceTimersByTimeAsync(35000);

      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows multiple concurrent stop calls without errors', async () => {
    await completeStart();

    const stopOne = proxyManager.stop();
    const stopTwo = proxyManager.stop();
    setImmediate(() => {
      fakeProcess.emit('exit', 0, null);
    });

    const results = await Promise.all([stopOne, stopTwo]);
    expect(results).toEqual([{ exitObserved: true }, { exitObserved: true }]);
    expect(fakeProcess.kill).not.toHaveBeenCalled();
  });

  it('prevents new DAP requests after stop is initiated', async () => {
    await completeStart();

    const stopPromise = proxyManager.stop();
    setImmediate(() => {
      fakeProcess.emit('exit', 0, null);
    });
    await stopPromise;

    await expect(proxyManager.sendDapRequest('threads')).rejects.toThrow('Proxy not initialized');
  });

  it('rejects an interrupted start before spawning or waiting for init', async () => {
    const start = proxyManager.start(baseConfig);
    const stop = proxyManager.stop();
    await expect(start).rejects.toThrow('The session was closed while starting.');
    await expect(stop).resolves.toEqual({ exitObserved: false });
    expect(fakeProcess.sendCommand).not.toHaveBeenCalled();
  });

  it('resolves stop immediately if proxy already exited', async () => {
    await completeStart();

    setImmediate(() => {
      fakeProcess.emit('exit', 0, null);
    });

    await expect(proxyManager.stop()).resolves.toEqual({ exitObserved: true });
  });

  // Leaked timers and listeners from settled operations were the enablers of
  // the seed-1038859894 shuffle flake: rejections fired into later tests
  // after this file's tests had finished (issue #420).
  describe('listener and timer hygiene (issue #420)', () => {
    it('clears the DAP parent backstop timer when the response arrives', async () => {
      (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;
      (proxyManager as unknown as { dapState: ReturnType<typeof createInitialState> | null }).dapState =
        createInitialState(baseConfig.sessionId);

      vi.useFakeTimers();
      try {
        fakeProcess.sendCommand.mockImplementation((payload) => {
          if (payload.cmd === 'dap') {
            (proxyManager as unknown as {
              handleProxyMessage: (message: object) => void;
            }).handleProxyMessage({
              type: 'dapResponse',
              sessionId: baseConfig.sessionId,
              requestId: payload.requestId,
              success: true,
              response: { type: 'response', seq: 1, request_seq: 1, command: payload.dapCommand, success: true }
            });
          }
        });

        const before = vi.getTimerCount();
        await proxyManager.sendDapRequest('threads');

        // The ~35s backstop must not survive a settled request.
        expect(vi.getTimerCount()).toBe(before);
      } finally {
        vi.useRealTimers();
      }
    });

    it('removes the init-received listener after a successful start', async () => {
      await proxyManager.start(baseConfig);

      expect(proxyManager.listenerCount('init-received')).toBe(0);
    });

    it('detaches proxy process listeners when start fails via init exhaustion', async () => {
      vi.useFakeTimers();
      try {
        fakeProcess.sendCommand.mockReset();
        fakeProcess.sendCommand.mockImplementation(() => {
          throw new Error('ipc failure');
        });

        const startPromise = proxyManager.start(baseConfig);
        const rejection = expect(startPromise).rejects.toThrow(/Failed to initialize proxy/);
        await vi.advanceTimersByTimeAsync(16500);
        await rejection;

        // A stale process emitting after the failed start must not reach the
        // manager (it would fire handleProxyExit into a later test).
        const exitSpy = vi.fn();
        proxyManager.on('exit', exitSpy);
        fakeProcess.emit('exit', 1, null);
        fakeProcess.emit('message', { type: 'status', status: 'terminated', sessionId: baseConfig.sessionId });
        expect(exitSpy).not.toHaveBeenCalled();

        expect(fakeProcess.listenerCount('exit')).toBe(0);
        expect(fakeProcess.listenerCount('message')).toBe(0);
        expect((fakeProcess.stderr as unknown as EventEmitter).listenerCount('data')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('detaches proxy process listeners when start times out awaiting readiness', async () => {
      vi.useFakeTimers();
      try {
        // The stdout drain's listeners are tracked like every other (issue #963).
        const stdout = new EventEmitter();
        fakeProcess.stdout = stdout as unknown as NodeJS.ReadableStream;
        fakeProcess.sendCommand.mockImplementation((cmd: { cmd?: string; sessionId?: string }) => {
          if (cmd.cmd === 'init') {
            setTimeout(() => {
              fakeProcess.emit('message', {
                type: 'status',
                status: 'init_received',
                sessionId: cmd.sessionId
              });
            }, 0);
          }
        });

        const startPromise = proxyManager.start(baseConfig);
        const rejection = expect(startPromise).rejects.toThrow(/did not complete within 30s/);
        await vi.advanceTimersByTimeAsync(30100);
        await rejection;

        expect(fakeProcess.listenerCount('exit')).toBe(0);
        expect(fakeProcess.listenerCount('message')).toBe(0);
        expect(stdout.listenerCount('data')).toBe(0);
        expect(stdout.listenerCount('end')).toBe(0);
        expect(stdout.listenerCount('close')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('removes the stop() exit listener when the force-kill timeout wins', async () => {
      vi.useFakeTimers();
      try {
        (proxyManager as unknown as { proxyProcess: IProxyProcess | null }).proxyProcess = fakeProcess;
        (proxyManager as unknown as { sessionId: string | null }).sessionId = baseConfig.sessionId;
        fakeProcess.killed = false;
        fakeProcess.exitCode = null;

        const baseline = fakeProcess.listenerCount('exit');
        const stopPromise = proxyManager.stop();
        await vi.advanceTimersByTimeAsync(5000);
        await stopPromise;

        expect(fakeProcess.kill).toHaveBeenCalledWith('SIGKILL');
        expect(fakeProcess.listenerCount('exit')).toBe(baseline);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('ProxyManager helpers', () => {
  let fileSystem: IFileSystem;
  let logger: ILogger;
  let proxyProcessLauncher: IProxyProcessLauncher;

  beforeEach(() => {
    fileSystem = {
      pathExists: vi.fn().mockResolvedValue(true)
    } as unknown as IFileSystem;

    logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    } as unknown as ILogger;

    proxyProcessLauncher = {
      launchProxy: vi.fn()
    } as unknown as IProxyProcessLauncher;
  });

  it('resolves proxy script relative to module path in development mode', async () => {
    const moduleFsPath = path.join(process.cwd(), 'fake', 'src', 'proxy', 'proxy-manager.ts');
    const moduleUrl = pathToFileURL(moduleFsPath).href;
    const runtimeEnv = {
      moduleUrl,
      cwd: () => path.join(process.cwd(), 'fake')
    };

    const proxyManager = new ProxyManager(
      null,
      proxyProcessLauncher,
      fileSystem,
      logger,
      runtimeEnv
    );

    const scriptPath = await (proxyManager as unknown as { findProxyScript(): Promise<string> }).findProxyScript();

    const expectedPath = path.resolve(path.dirname(moduleFsPath), '../../dist/proxy/proxy-bootstrap.js');

    expect(fileSystem.pathExists).toHaveBeenCalledWith(expectedPath);
    expect(scriptPath).toBe(expectedPath);
  });

  it('resolves proxy script relative to cwd when running bundled', async () => {
    const cwdDir = path.join(process.cwd(), 'fake-bundle');
    const bundledModulePath = path.join(cwdDir, 'dist', 'bundle.cjs');
    const bundledRuntimeEnv = {
      moduleUrl: pathToFileURL(bundledModulePath).href,
      cwd: () => cwdDir
    };

    const proxyManager = new ProxyManager(
      null,
      proxyProcessLauncher,
      fileSystem,
      logger,
      bundledRuntimeEnv
    );

    const scriptPath = await (proxyManager as unknown as { findProxyScript(): Promise<string> }).findProxyScript();
    const expectedPath = path.resolve(cwdDir, 'dist/proxy/proxy-bootstrap.js');

    expect(fileSystem.pathExists).toHaveBeenCalledWith(expectedPath);
    expect(scriptPath).toBe(expectedPath);
  });

  it('prepares spawn context using adapter resolution and cloned environment', async () => {
    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.JAVASCRIPT,
      resolveExecutablePath: async () => '/usr/bin/node'
    });

    const runtimeEnv = {
      moduleUrl: pathToFileURL(path.join(process.cwd(), 'fake', 'src', 'proxy', 'proxy-manager.ts')).href,
      cwd: () => path.join(process.cwd(), 'fake')
    };

    const proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger,
      runtimeEnv
    );

    const config: ProxyConfig = {
      sessionId: 'ctx-test',
      language: DebugLanguage.JAVASCRIPT,
      adapterHost: '127.0.0.1',
      adapterPort: 9229,
      logDir: '/tmp/logs',
      scriptPath: '/tmp/app.js',
    };

    const context = await (proxyManager as unknown as { prepareSpawnContext(cfg: ProxyConfig): Promise<{ executablePath: string; proxyScriptPath: string; env: Record<string, string> }> }).prepareSpawnContext(config);

    expect(adapter.validateEnvironment).toHaveBeenCalled();
    expect(adapter.resolveExecutablePath).toHaveBeenCalled();
    expect(context.executablePath).toBe('/usr/bin/node');
    expect(context.env).not.toBe(process.env);
    expect(context.env.PATH).toBe(process.env.PATH);
  });

  it('throws when adapter validation fails during spawn context preparation', async () => {
    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.PYTHON,
      validateEnvironment: async () => ({
        valid: false,
        errors: [{ code: 'PYTHON_MISSING', message: 'Python missing', recoverable: false }],
        warnings: []
      })
    });

    const runtimeEnv = {
      moduleUrl: pathToFileURL(path.join(process.cwd(), 'fake', 'src', 'proxy', 'proxy-manager.ts')).href,
      cwd: () => path.join(process.cwd(), 'fake')
    };

    const proxyManager = new ProxyManager(
      adapter,
      proxyProcessLauncher,
      fileSystem,
      logger,
      runtimeEnv
    );

    const config: ProxyConfig = {
      sessionId: 'ctx-error',
      language: DebugLanguage.PYTHON,
      adapterHost: '127.0.0.1',
      adapterPort: 5678,
      logDir: '/tmp/logs',
      scriptPath: '/tmp/app.py',
    };

    await expect(
      (proxyManager as unknown as { prepareSpawnContext(cfg: ProxyConfig): Promise<unknown> }).prepareSpawnContext(config)
    ).rejects.toThrow(/Invalid environment/);
  });
});
