/**
 * Unit tests for ProxyManager message handling and cleanup
 *
 * Tests message parsing, event propagation, cleanup scenarios,
 * and edge cases in proxy communication.
 *
 * SIMPLIFIED: Uses TestProxyManager to avoid complex async initialization
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { EventEmitter } from 'events';
import path from 'path';
import { pathToFileURL } from 'url';
import { TestProxyManager } from '../test-utils/test-proxy-manager.js';
import { DapResponseError } from '../../../src/proxy/dap-response-error.js';
import { ProxyConfig } from '../../../src/proxy/proxy-config.js';
import { DebugLanguage, type IProxyProcess } from '@debugmcp/shared';
import { FakeDebugAdapter } from '../../test-utils/fakes/fake-debug-adapter.js';
import { createMockLogger, createMockFileSystem } from '../../test-utils/helpers/test-dependencies.js';
import { ProxyManager } from '../../../src/proxy/proxy-manager.js';
import { createInitialState } from '../../../src/dap-core/index.js';

describe('ProxyManager Message Handling', () => {
  let proxyManager: TestProxyManager;
  let mockLogger: ReturnType<typeof createMockLogger>;
  let mockConfig: ProxyConfig;

  beforeEach(async () => {
    // Create mock logger
    mockLogger = createMockLogger();

    // Create mock config
    mockConfig = {
      sessionId: 'test-session',
      language: DebugLanguage.PYTHON,
      executablePath: '/usr/bin/python3',
      adapterHost: 'localhost',
      adapterPort: 5678,
      logDir: '/tmp/logs',
      scriptPath: '/path/to/script.py',
      scriptArgs: ['arg1'],
      initialBreakpoints: [],
      stopOnEntry: true
    };

    // Create TestProxyManager instance
    proxyManager = new TestProxyManager(mockLogger);

    // Start the proxy manager (now synchronous and simple)
    await proxyManager.start(mockConfig);
  });

  afterEach(async () => {
    if (proxyManager.isRunning()) {
      await proxyManager.stop();
    }
    vi.clearAllMocks();
  });

  describe('message handling', () => {
    it('should handle valid status messages', () => {
      const statusMessage = {
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_configured_and_launched'
      };

      let adapterConfiguredEmitted = false;
      proxyManager.on('adapter-configured', () => {
        adapterConfiguredEmitted = true;
      });

      // Simulate message from proxy process
      proxyManager.simulateMessage(statusMessage);

      expect(adapterConfiguredEmitted).toBe(true);
    });

    it('replays an initialization stop snapshot exactly once (issue #598)', () => {
      const stopped = vi.fn();
      proxyManager.on('stopped', stopped);

      const statusMessage = {
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_configured_and_launched',
        lastStop: { reason: 'pause', threadId: 7, allThreadsStopped: true }
      };
      proxyManager.simulateMessage(statusMessage);
      proxyManager.simulateMessage(statusMessage);

      expect(stopped).toHaveBeenCalledTimes(1);
      expect(stopped).toHaveBeenCalledWith(
        7,
        'pause',
        expect.objectContaining({ reason: 'pause', threadId: 7 })
      );
    });

    it('emits adapter-capabilities exactly once per status message (issue #243)', () => {
      // The imperative handler is the sole emitter of status-derived events
      // (the functional core issues no commands for a status, issue #713);
      // a second, empty-args re-emit would clobber this payload.
      const capabilities = {
        supportsExceptionInfoRequest: true,
        exceptionBreakpointFilters: [{ filter: 'uncaught', label: 'Uncaught' }]
      };

      const received: unknown[] = [];
      proxyManager.on('adapter-capabilities', (caps) => {
        received.push(caps);
      });

      proxyManager.simulateMessage({
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_capabilities',
        capabilities
      });

      expect(received).toHaveLength(1);
      expect(received[0]).toEqual(capabilities);
    });

    it('emits each status-derived event exactly once (issue #713)', () => {
      // Every status message reaches both the imperative handler and the
      // functional core, but only the imperative handler emits: the core
      // returns state transitions and no commands. Before #713 it pushed
      // emitEvent commands too, re-firing adapter-configured, init-received
      // and initialized on every listener, so a non-idempotent listener ran
      // twice per launch.
      const counts: Record<string, number> = {};
      const events = ['init-received', 'initialized', 'adapter-configured', 'exit'] as const;
      for (const event of events) {
        proxyManager.on(event, () => {
          counts[event] = (counts[event] ?? 0) + 1;
        });
      }
      const send = (status: string, extra: Record<string, unknown> = {}) =>
        proxyManager.simulateMessage({ type: 'status', sessionId: 'test-session', status, ...extra });

      send('init_received');
      send('adapter_connected');
      send('adapter_configured_and_launched');
      send('adapter_exited', { code: 0 });

      expect(counts).toEqual({
        'init-received': 1,
        initialized: 1,
        'adapter-configured': 1,
        exit: 1
      });
    });

    it('emits expects-program-target before initialized only when adapter_connected sets expectsProgramTarget (issue #1464)', () => {
      const order: string[] = [];
      proxyManager.on('expects-program-target', () => order.push('expects-program-target'));
      proxyManager.on('initialized', () => order.push('initialized'));

      // Plain adapter_connected (no flag) does not emit expects-program-target
      proxyManager.simulateMessage({ type: 'status', sessionId: 'test-session', status: 'adapter_connected' });
      expect(order).toEqual(['initialized']);

      // Reset initialized latch to verify ordering when flag is true
      (proxyManager as any).isInitialized = false;
      order.length = 0;
      proxyManager.simulateMessage({
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_connected',
        expectsProgramTarget: true
      });
      expect(order).toEqual(['expects-program-target', 'initialized']);

      // program_target_connected relays as program-target-connected once
      let targetConnectedCount = 0;
      proxyManager.on('program-target-connected', () => {
        targetConnectedCount += 1;
      });
      proxyManager.simulateMessage({
        type: 'status',
        sessionId: 'test-session',
        status: 'program_target_connected'
      });
      expect(targetConnectedCount).toBe(1);
    });

    it('emits breakpoints-synced exactly once per status message (issue #439)', () => {
      // Same single-emission rule as adapter_capabilities: the imperative
      // handler is the only emitter of status-derived events.
      const breakpoints = [
        { id: 'bp-1', file: '/work/app.py', line: 5, verified: true, adapterId: 42 }
      ];

      const received: unknown[] = [];
      proxyManager.on('breakpoints-synced', (results) => {
        received.push(results);
      });

      proxyManager.simulateMessage({
        type: 'status',
        sessionId: 'test-session',
        status: 'breakpoints_synced',
        breakpoints
      });

      expect(received).toHaveLength(1);
      expect(received[0]).toEqual(breakpoints);
    });

    it('forwards an adapter_notice status as an adapter-notice event, dropping an empty note (issue #746)', () => {
      const received: string[] = [];
      proxyManager.on('adapter-notice', (note) => {
        received.push(note);
      });

      proxyManager.simulateMessage({
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_notice',
        note: 'setBreakpoints refused under noDebug: Not supported in noDebug mode.'
      });
      proxyManager.simulateMessage({
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_notice',
        note: ''
      });

      expect(received).toEqual(['setBreakpoints refused under noDebug: Not supported in noDebug mode.']);
    });

    it('should handle DAP event messages', () => {
      let stoppedEmitted = false;
      let capturedThreadId: number | undefined;

      proxyManager.on('stopped', (threadId: number) => {
        stoppedEmitted = true;
        capturedThreadId = threadId;
      });

      proxyManager.simulateStoppedEvent(1, 'breakpoint');

      expect(stoppedEmitted).toBe(true);
      expect(capturedThreadId).toBe(1);
    });

    it('sanitizes received messages before debug-logging them (issue #217)', () => {
      // The raw received-message dump previously logged dapResponse payloads
      // verbatim — the mirrorExpose response carries the mirror attach token.
      const token = 'super-secret-mirror-token-value';
      proxyManager.simulateMessage({
        type: 'dapResponse',
        sessionId: 'test-session',
        requestId: 'no-such-request',
        success: true,
        body: { host: '127.0.0.1', port: 51234, token },
        response: { command: 'mirrorExpose', body: { host: '127.0.0.1', port: 51234, token } }
      });

      const allLogged = JSON.stringify([
        ...vi.mocked(mockLogger.debug).mock.calls,
        ...vi.mocked(mockLogger.info).mock.calls,
        ...vi.mocked(mockLogger.warn).mock.calls,
        ...vi.mocked(mockLogger.error).mock.calls
      ]);
      expect(allLogged).not.toContain(token);
      expect(JSON.stringify(vi.mocked(mockLogger.debug).mock.calls)).toContain('[REDACTED]');
    });

    it('does not copy debuggee output into the log at the default level (issue #852)', () => {
      const token = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
      const received: unknown[] = [];
      proxyManager.on('output', (body: unknown) => received.push(body));

      proxyManager.simulateMessage({
        type: 'dapEvent',
        sessionId: 'test-session',
        event: 'output',
        body: { category: 'stdout', output: `the program printed token=${token}\n` }
      });

      // The event reaches the session with its text intact...
      expect(JSON.stringify(received)).toContain(token);
      // ...but no info/warn/error log line carries it, raw or masked: the
      // default-level record is the output's category and length only.
      const defaultLevel = JSON.stringify([
        ...vi.mocked(mockLogger.info).mock.calls,
        ...vi.mocked(mockLogger.warn).mock.calls,
        ...vi.mocked(mockLogger.error).mock.calls
      ]);
      expect(defaultLevel).not.toContain('the program printed');
      expect(defaultLevel).not.toContain(token);
      expect(defaultLevel).toContain('"outputLength"');
      // The debug-level dump of the raw message is sanitized (issue #217 path)
      const debugLevel = JSON.stringify(vi.mocked(mockLogger.debug).mock.calls);
      expect(debugLevel).not.toContain(token);
    });

    it('should update currentThreadId when stopped event includes threadId', () => {
      // Initially null
      expect(proxyManager.getCurrentThreadId()).toBeNull();

      // Stopped event with valid threadId
      proxyManager.simulateStoppedEvent(42, 'pause');

      expect(proxyManager.getCurrentThreadId()).toBe(42);
    });

    it('clears the previous anchor when a stop arrives without a threadId', () => {
      // TestProxyManager's getter reads a separate simulated ID.
      const anchor = ProxyManager.prototype.getCurrentThreadId.bind(proxyManager);
      proxyManager.setCurrentThreadId(10);
      expect(anchor()).toBe(10);
      proxyManager.simulateMessage({
        type: 'dapEvent',
        sessionId: 'test-session',
        event: 'stopped',
        body: { reason: 'pause', allThreadsStopped: true }
      });
      expect(anchor()).toBeNull();
    });

    it('should handle continued DAP events', () => {
      let continuedEmitted = false;

      proxyManager.on('continued', () => {
        continuedEmitted = true;
      });

      proxyManager.simulateContinuedEvent();

      expect(continuedEmitted).toBe(true);
    });

    it('should handle terminated DAP events', () => {
      const terminatedMessage = {
        type: 'dapEvent',
        sessionId: 'test-session',
        event: 'terminated'
      };

      let terminatedEmitted = false;
      proxyManager.on('terminated', () => {
        terminatedEmitted = true;
      });

      proxyManager.simulateMessage(terminatedMessage);

      expect(terminatedEmitted).toBe(true);
    });

    it('should handle exited DAP events', () => {
      const exitedMessage = {
        type: 'dapEvent',
        sessionId: 'test-session',
        event: 'exited',
        body: {
          exitCode: 0
        }
      };

      let exitedEmitted = false;
      let capturedCode: number | undefined;

      // ProxyManager forwards the DAP body's exitCode as the event arg
      // (proxy-manager.ts 'exited' handling) -- assert the real plumbing.
      proxyManager.on('exited', (code?: number) => {
        exitedEmitted = true;
        capturedCode = code;
      });

      proxyManager.simulateMessage(exitedMessage);

      expect(exitedEmitted).toBe(true);
      expect(capturedCode).toBe(0);
    });

    it('emits a typed breakpoint event for breakpoint DAP events (issue #236)', () => {
      const breakpointBody = {
        reason: 'changed',
        breakpoint: { id: 12, verified: true, line: 30 }
      };

      const received: unknown[] = [];
      proxyManager.on('breakpoint', (body) => {
        received.push(body);
      });

      proxyManager.simulateMessage({
        type: 'dapEvent',
        sessionId: 'test-session',
        event: 'breakpoint',
        body: breakpointBody
      });

      expect(received).toHaveLength(1);
      expect(received[0]).toEqual(breakpointBody);
    });

    it('should handle DAP response messages', async () => {
      const mockResponse = {
        success: true,
        request_seq: 1,
        seq: 2,
        command: 'setBreakpoints',
        type: 'response',
        body: {
          breakpoints: [{ id: 1, verified: true }]
        }
      };

      // Set up mock response
      proxyManager.setMockResponse('setBreakpoints', mockResponse);

      // Send request
      const response = await proxyManager.sendDapRequest('setBreakpoints', {
        source: { path: '/test.py' },
        breakpoints: [{ line: 10 }]
      });

      expect(response.success).toBe(true);
      expect(response.body).toEqual({
        breakpoints: [{ id: 1, verified: true }]
      });
    });

    it('should handle error messages', () => {
      const errorMessage = {
        type: 'error',
        sessionId: 'test-session',
        message: 'Test error'
      };

      let errorEmitted = false;
      let capturedError: Error | undefined;

      proxyManager.on('error', (error: Error) => {
        errorEmitted = true;
        capturedError = error;
      });

      proxyManager.simulateMessage(errorMessage);

      expect(errorEmitted).toBe(true);
      expect(capturedError?.message).toBe('Test error');
    });

    it('should handle invalid message format gracefully', () => {
      const invalidMessage = {
        invalid: 'format'
      };

      // Should not throw
      expect(() => {
        proxyManager.simulateMessage(invalidMessage);
      }).not.toThrow();
    });

    it('should handle malformed JSON messages', () => {
      // Test with non-object message
      expect(() => {
        proxyManager.simulateMessage('not json');
      }).not.toThrow();

      expect(() => {
        proxyManager.simulateMessage(null);
      }).not.toThrow();
    });

    it('should handle empty messages', () => {
      expect(() => {
        proxyManager.simulateMessage({});
      }).not.toThrow();
    });

    it('should handle messages with wrong session ID', () => {
      const wrongSessionMessage = {
        type: 'status',
        sessionId: 'wrong-session',
        status: 'some_status'
      };

      // Should not emit events for wrong session
      let eventEmitted = false;
      proxyManager.on('some_status', () => {
        eventEmitted = true;
      });

      proxyManager.simulateMessage(wrongSessionMessage);

      expect(eventEmitted).toBe(false);
    });
  });

  describe('proxy process exit handling', () => {
    it('should handle clean proxy exit', async () => {
      let exitEmitted = false;
      proxyManager.on('exit', () => {
        exitEmitted = true;
      });

      await proxyManager.stop();

      expect(exitEmitted).toBe(true);
      expect(proxyManager.isRunning()).toBe(false);
    });

    it('should handle proxy exit with error code', async () => {
      const exitMessage = {
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_exited',
        code: 1,
        signal: null
      };

      proxyManager.simulateMessage(exitMessage);

      // ProxyManager should handle the exit gracefully
      expect(mockLogger.info).toHaveBeenCalled();
    });

    it('should handle proxy exit with signal', () => {
      const exitMessage = {
        type: 'status',
        sessionId: 'test-session',
        status: 'adapter_exited',
        code: null,
        signal: 'SIGTERM'
      };

      proxyManager.simulateMessage(exitMessage);

      // ProxyManager should handle the signal gracefully
      expect(mockLogger.info).toHaveBeenCalled();
    });

    it('should handle proxy error events', () => {
      const errorMessage = {
        type: 'error',
        sessionId: 'test-session',
        message: 'Proxy error occurred'
      };

      let errorEmitted = false;
      proxyManager.on('error', () => {
        errorEmitted = true;
      });

      proxyManager.simulateMessage(errorMessage);

      expect(errorEmitted).toBe(true);
    });
  });

  describe('cleanup scenarios', () => {
    it('should cleanup pending requests on proxy exit', async () => {
      // With TestProxyManager, requests complete immediately
      // This test verifies that stop() works even with completed requests
      const response = await proxyManager.sendDapRequest('threads');
      expect(response.success).toBe(true);

      // Stop the proxy
      await proxyManager.stop();

      // After stop, new requests should fail
      await expect(proxyManager.sendDapRequest('threads')).rejects.toThrow('Proxy not running');
    });

    it('should handle multiple concurrent requests', async () => {
      // Send multiple requests - they resolve immediately with TestProxyManager
      const [result1, result2, result3] = await Promise.all([
        proxyManager.sendDapRequest('threads'),
        proxyManager.sendDapRequest('stackTrace'),
        proxyManager.sendDapRequest('variables')
      ]);

      expect(result1.success).toBe(true);
      expect(result2.success).toBe(true);
      expect(result3.success).toBe(true);

      // After stop, new requests should fail
      await proxyManager.stop();
      await expect(proxyManager.sendDapRequest('threads')).rejects.toThrow('Proxy not running');
    });

    it('should handle cleanup when no pending requests exist', async () => {
      // Just stop without pending requests
      await expect(proxyManager.stop()).resolves.not.toThrow();
    });

    it('should clear timeouts during cleanup', async () => {
      // This is now handled internally by TestProxyManager
      // Just verify clean stop works
      await proxyManager.stop();
      expect(proxyManager.isRunning()).toBe(false);
    });

    it('should handle stop() after proxy has already exited', async () => {
      // Stop once
      await proxyManager.stop();
      expect(proxyManager.isRunning()).toBe(false);

      // Stop again - should not throw
      await expect(proxyManager.stop()).resolves.not.toThrow();
    });
  });

  describe('stop() drains in-flight DAP requests (issue #122 regression)', () => {
    // Regression for the js-debug container e2e failure: on natural
    // termination, the DAP 'terminated' event can arrive BEFORE the final
    // continue/step response. SessionManagerCore.handleTerminated now calls
    // stop(); without a drain, stop() would set isStopped (dropping the
    // response already in the IPC pipe) and cancel the pending request,
    // turning a successful continue into
    // "Request cancelled during proxy shutdown: continue".
    function makeStoppableProxyManager() {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();
      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const fakeProcess = new EventEmitter() as unknown as IProxyProcess & {
        sendCommand: Mock<IProxyProcess['sendCommand']>;
        send: Mock<IProxyProcess['send']>;
        killed: boolean;
        exitCode: number | null;
        kill: Mock<IProxyProcess['kill']>;
      };
      fakeProcess.sendCommand = vi.fn();
      fakeProcess.killed = false;
      fakeProcess.exitCode = null;
      fakeProcess.kill = vi.fn();
      // stop() sends { cmd: 'terminate' }; the worker then exits
      fakeProcess.send = vi.fn(() => {
        setImmediate(() => (fakeProcess as unknown as EventEmitter).emit('exit', 0, null));
        return true;
      });

      /* eslint-disable @typescript-eslint/no-explicit-any */
      (proxyManager as any).proxyProcess = fakeProcess;
      (proxyManager as any).isInitialized = true;
      (proxyManager as any).sessionId = 'drain-session';
      (proxyManager as any).dapState = createInitialState('drain-session');
      /* eslint-enable @typescript-eslint/no-explicit-any */

      return { proxyManager, fakeProcess, logger };
    }

    it.each(['readMemory', 'writeMemory'])('logs memory byte counts across IPC for %s', async command => {
      const { proxyManager, fakeProcess, logger } = makeStoppableProxyManager();
      const data = Buffer.from('PASSWORD=hunter2').toString('base64');
      const reading = command === 'readMemory';
      const args = { memoryReference: '0x10', ...(reading ? { count: 16 } : { data }) };
      const result = proxyManager.sendDapRequest(command, args);
      const sent = fakeProcess.sendCommand.mock.calls[0][0] as { requestId: string; dapArgs: unknown };
      const body = reading ? { address: '0x10', data } : { bytesWritten: 16 };
      (proxyManager as any).handleProxyMessage({
        type: 'dapResponse', sessionId: 'drain-session', requestId: sent.requestId, success: true, body,
        response: { type: 'response', command, seq: 2, request_seq: 1, success: true, body }
      });
      expect(await result).toMatchObject({ body });
      expect(reading ? body.data : (sent.dapArgs as { data: string }).data).toBe(data);
      const logs = JSON.stringify([logger.info, logger.debug, logger.warn, logger.error].map(fn => vi.mocked(fn).mock.calls));
      expect(logs).not.toContain(data);
      expect(logs.match(/<16 bytes>/g)).toHaveLength(reading ? 2 : 1);
    });

    it("resolves an in-flight continue whose response races the 'terminated' event, and still stops", async () => {
      const { proxyManager, fakeProcess } = makeStoppableProxyManager();

      const continuePromise = proxyManager.sendDapRequest('continue', { threadId: 1 });
      // sendCommand(command: object) is deliberately loose; narrow to the DAP-shaped payload at the read site.
      const payload = fakeProcess.sendCommand.mock.calls[0][0] as {
        dapCommand: string;
        requestId: string;
      };
      expect(payload.dapCommand).toBe('continue');

      // Natural termination: handleTerminated fires stop() while the continue
      // response is still in the IPC pipe...
      const stopPromise = proxyManager.stop();

      // ...and the response arrives a tick later, inside the drain window.
      setImmediate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (proxyManager as any).handleProxyMessage({
          type: 'dapResponse',
          sessionId: 'drain-session',
          requestId: payload.requestId,
          success: true,
          response: {
            type: 'response',
            seq: 2,
            request_seq: 1,
            command: 'continue',
            success: true
          }
        });
      });

      // The continue must resolve successfully, not reject with
      // "Request cancelled during proxy shutdown"
      const response = await continuePromise;
      expect(response.success).toBe(true);

      // And the proxy still gets reaped
      await stopPromise;
      expect(fakeProcess.send).toHaveBeenCalledWith(
        expect.objectContaining({ cmd: 'terminate' })
      );
    });

    it('still cancels requests that never settle, after the bounded drain', async () => {
      const { proxyManager } = makeStoppableProxyManager();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).stopDrainTimeoutMs = 50; // keep the test fast

      const hungPromise = proxyManager.sendDapRequest('continue', { threadId: 1 });
      const stopPromise = proxyManager.stop();

      await expect(hungPromise).rejects.toThrow(/cancelled during proxy shutdown/i);
      await stopPromise;
    });

    // Issue #754: the adapter's own error response travels with the failed
    // dapResponse, so callers can tell "the adapter said no" (typed) from a
    // transport failure, a timeout or a shutdown (plain Error).
    it('rejects with DapResponseError when the failed response carries the adapter\'s answer, plainly otherwise', async () => {
      const { proxyManager, fakeProcess } = makeStoppableProxyManager();

      const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));
      const refused = proxyManager.sendDapRequest('continue', { threadId: 1 });
      await nextTick();
      const refusedId = (fakeProcess.sendCommand.mock.calls[0][0] as { requestId: string }).requestId;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).handleProxyMessage({
        type: 'dapResponse',
        sessionId: 'drain-session',
        requestId: refusedId,
        success: false,
        error: 'Server is not available',
        response: { type: 'response', seq: 2, request_seq: 1, command: 'continue', success: false, message: 'Server is not available' }
      });
      const refusal = await refused.then(() => undefined, (error: unknown) => error);
      expect(refusal).toBeInstanceOf(DapResponseError);
      expect((refusal as Error).message).toBe('Server is not available');

      // Handling a message syncs isInitialized from the functional core's
      // state, which this harness never initialized; re-arm for the second request.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).isInitialized = true;
      const failed = proxyManager.sendDapRequest('continue', { threadId: 1 });
      await nextTick();
      const failedId = (fakeProcess.sendCommand.mock.calls[1][0] as { requestId: string }).requestId;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).handleProxyMessage({
        type: 'dapResponse',
        sessionId: 'drain-session',
        requestId: failedId,
        success: false,
        error: 'DAP client not connected'
      });
      const failure = await failed.then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(DapResponseError);
      expect((failure as Error).message).toBe('DAP client not connected');

      await proxyManager.stop();
    });

    it('records what the adapter did with a detaching disconnect, whether it arrives before or after stop() (issue #1148)', async () => {
      // detach_from_process: the report comes ahead of the response, while
      // the manager is live. close_debug_session: stop() sets isStopped
      // before the worker's auto-detach runs, so the report is a late message.
      for (const stopped of [false, true]) {
        const { proxyManager } = makeStoppableProxyManager();
        expect(proxyManager.getDetachResult()).toBeUndefined();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (proxyManager as any).isStopped = stopped;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (proxyManager as any).handleProxyMessage({
          type: 'status', sessionId: 'drain-session', status: 'detach_result',
          trigger: stopped ? 'close' : 'detach', acknowledged: true, by: 'terminated'
        });

        expect(proxyManager.getDetachResult()).toEqual({ trigger: stopped ? 'close' : 'detach', acknowledged: true, by: 'terminated' });
      }
    });

    it('keeps the failure of a detach nothing acknowledged, and that the program exited (issue #1148)', async () => {
      const { proxyManager } = makeStoppableProxyManager();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).handleProxyMessage({
        type: 'status', sessionId: 'drain-session', status: 'detach_result',
        trigger: 'detach', acknowledged: false, debuggeeExited: true, error: "Request 'disconnect' timed out after 5s"
      });

      expect(proxyManager.getDetachResult()).toEqual({
        trigger: 'detach', acknowledged: false, debuggeeExited: true, error: "Request 'disconnect' timed out after 5s"
      });
    });

    it('records a pre-detach resume outcome that arrives after stop() (issue #763)', async () => {
      // close_debug_session: stop() sets isStopped before the worker's
      // auto-detach runs, so the outcome of its resume is a late message —
      // the one late message kept, or a refused resume on close leaves no trace.
      const { proxyManager } = makeStoppableProxyManager();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).isStopped = true;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).handleProxyMessage({
        type: 'status', sessionId: 'drain-session', status: 'pre_detach_resume',
        trigger: 'close', threadId: 5, resumed: false, error: 'process is running'
      });

      expect(proxyManager.getPreDetachResume()).toEqual({ trigger: 'close', threadId: 5, resumed: false, error: 'process is running' });
      // Any other late message is still dropped.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (proxyManager as any).handleProxyMessage({ type: 'status', sessionId: 'drain-session', status: 'adapter_connected' });
      expect(proxyManager.getPreDetachResume()).toEqual({ trigger: 'close', threadId: 5, resumed: false, error: 'process is running' });
    });
  });

  describe('DAP request handling edge cases', () => {
    it('should handle request when proxy is not running', async () => {
      // Stop the proxy first
      await proxyManager.stop();

      // Try to send request - should throw specific error
      await expect(
        proxyManager.sendDapRequest('threads')
      ).rejects.toThrow('Proxy not running');
    });

    it('should handle concurrent requests with same command', async () => {
      // Set up response
      proxyManager.setMockResponse('threads', {
        success: true,
        threads: [{ id: 1, name: 'Main' }]
      });

      // Send concurrent requests
      const [result1, result2] = await Promise.all([
        proxyManager.sendDapRequest('threads'),
        proxyManager.sendDapRequest('threads')
      ]);

      expect(result1.success).toBe(true);
      expect(result2.success).toBe(true);
    });

    it('should handle normal request completion', async () => {
      // For TestProxyManager, timeouts are not simulated
      // Just verify normal operation
      const response = await proxyManager.sendDapRequest('threads');
      expect(response.success).toBe(true);
    });

    it('should handle failed DAP response', async () => {
      // Set up failed response
      proxyManager.setMockResponse('evaluate', {
        success: false,
        message: 'Evaluation failed',
        request_seq: 1,
        seq: 1,
        command: 'evaluate',
        type: 'response'
      });

      const response = await proxyManager.sendDapRequest('evaluate', {
        expression: 'invalid'
      });

      expect(response.success).toBe(false);
      expect(response.message).toBe('Evaluation failed');
    });
  });

  describe('state management during message handling', () => {
    it('should update current thread ID from stopped events', () => {
      proxyManager.simulateStoppedEvent(42, 'breakpoint');
      expect(proxyManager.getCurrentThreadId()).toBe(42);
    });

    it('should clear thread ID on continued events', () => {
      // First set a thread ID
      proxyManager.simulateStoppedEvent(42, 'breakpoint');
      expect(proxyManager.getCurrentThreadId()).toBe(42);

      // Then continue
      proxyManager.simulateContinuedEvent();
      expect(proxyManager.getCurrentThreadId()).toBeNull();
    });
  });

  describe('resilience scenarios', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('logs and ignores invalid proxy messages', () => {
      const logger = createMockLogger();
      const warnSpy = logger.warn;
      const manager = new TestProxyManager(logger);

      manager.simulateMessage({ type: 'unknown' });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid message format'),
        expect.objectContaining({ type: 'unknown' })
      );
    });

    it('rejects pending DAP requests that time out', async () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();
      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      (proxyManager as unknown as { sessionId: string }).sessionId = 'timeout-session';
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { proxyProcess: unknown }).proxyProcess = {
        sendCommand: vi.fn(),
        killed: false
      };

      vi.useFakeTimers();

      const request = proxyManager.sendDapRequest('threads');
      // Attach the rejection expectation BEFORE the timer advance — the async
      // fake-timer loop yields through real ticks, where a handler-less
      // rejection surfaces as unhandled (issue #420).
      const rejection = expect(request).rejects.toThrow(/Debug adapter did not respond/i);

      await vi.advanceTimersByTimeAsync(35_000);

      await rejection;

      const pending = (proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests;
      expect(pending.size).toBe(0);
    });

    function makeInitializedProxyManager() {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();
      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );
      const sendCommand = vi.fn();

      (proxyManager as unknown as { sessionId: string }).sessionId = 'timeout-session';
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { proxyProcess: unknown }).proxyProcess = {
        sendCommand,
        killed: false
      };

      return { proxyManager, sendCommand };
    }

    it('honors a per-request timeoutMs override, rejecting after override + parent margin (issue #142)', async () => {
      const { proxyManager } = makeInitializedProxyManager();

      vi.useFakeTimers();

      const request = proxyManager.sendDapRequest('evaluate', { expression: 'slow()' }, { timeoutMs: 60000 });
      let settled = false;
      request.catch(() => { settled = true; });

      // The old hardcoded 35s deadline must NOT fire...
      await vi.advanceTimersByTimeAsync(35_000);
      expect(settled).toBe(false);

      // ...but 60s override + 5s parent margin = 65s does, reporting the actual deadline.
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(request).rejects.toThrow(/within 65s/);
    });

    it('applies the parent margin to short timeoutMs overrides', async () => {
      const { proxyManager } = makeInitializedProxyManager();

      vi.useFakeTimers();

      const request = proxyManager.sendDapRequest('evaluate', { expression: 'x' }, { timeoutMs: 1000 });
      let settled = false;
      request.catch(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(5_999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(request).rejects.toThrow(/within 6s/);
    });

    it('includes timeoutMs in the IPC payload when set and omits it otherwise', async () => {
      const { proxyManager, sendCommand } = makeInitializedProxyManager();

      vi.useFakeTimers();

      const withOverride = proxyManager.sendDapRequest('evaluate', { expression: 'x' }, { timeoutMs: 60000 });
      const withoutOverride = proxyManager.sendDapRequest('threads');
      withOverride.catch(() => {});
      withoutOverride.catch(() => {});

      const firstPayload = sendCommand.mock.calls[0][0] as Record<string, unknown>;
      const secondPayload = sendCommand.mock.calls[1][0] as Record<string, unknown>;
      expect(firstPayload).toMatchObject({ dapCommand: 'evaluate', timeoutMs: 60000 });
      // Assert the key is absent, not merely undefined: IPC serialization drops
      // undefined, so presence here would still leak into JSON payloads.
      expect('timeoutMs' in secondPayload).toBe(false);

      // Flush both pending timers so nothing dangles across tests.
      await vi.advanceTimersByTimeAsync(65_000);
    });

    it('throws helpful error when proxy bootstrap is missing', async () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();
      vi.mocked(fileSystem.pathExists).mockResolvedValue(false);

      const runtimeEnv = {
        moduleUrl: pathToFileURL(path.join(process.cwd(), 'fake', 'src', 'proxy', 'proxy-manager.ts')).href,
        cwd: () => path.join(process.cwd(), 'fake')
      };

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger,
        runtimeEnv
      );

      await expect(
        (proxyManager as unknown as {
          prepareSpawnContext: (config: ProxyConfig) => Promise<unknown>;
        }).prepareSpawnContext({
          sessionId: 'missing-bootstrap',
          language: DebugLanguage.JAVASCRIPT,
          executablePath: 'node',
          adapterHost: '127.0.0.1',
          adapterPort: 9229,
          logDir: '/tmp/logs',
          scriptPath: '/app/index.js'
        } as ProxyConfig)
      ).rejects.toThrow('Bootstrap worker script not found');
    });

    it('propagates transport errors when sending commands', async () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();
      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const sendCommand = vi.fn().mockImplementation(() => {
        throw new Error('send failed');
      });

      (proxyManager as unknown as { sessionId: string }).sessionId = 'transport-session';
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { proxyProcess: unknown }).proxyProcess = {
        sendCommand,
        killed: false
      };

      vi.useFakeTimers();

      const request = proxyManager.sendDapRequest('initialize');

      await expect(request).rejects.toThrow('send failed');

      const pending = (proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests;
      expect(pending.size).toBe(0);
    });

    it('throws when adapter validation fails during spawn preparation', async () => {
      const adapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVASCRIPT,
        validateEnvironment: async () => ({
          valid: false,
          errors: [{ code: 'ENV_INVALID', message: 'bad env', recoverable: false }],
          warnings: []
        })
      });

      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        adapter,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      await expect(
        (proxyManager as unknown as {
          prepareSpawnContext: (config: ProxyConfig) => Promise<unknown>;
        }).prepareSpawnContext({
          sessionId: 'spawn-session',
          language: DebugLanguage.JAVASCRIPT,
          executablePath: '',
          adapterHost: '127.0.0.1',
          adapterPort: 9229,
          logDir: '/tmp/logs',
          scriptPath: '/app/index.js'
        })
      ).rejects.toThrow(/Invalid environment/);
    });

    it('sends launch fire-and-forget for js-debug adapters', async () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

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
        language: DebugLanguage.JAVASCRIPT,
        resolveExecutablePath: async () => '/usr/bin/node',
        getAdapterModuleName: () => 'js-debug'
      }).withLaunchBarrier(barrier);

      const proxyManager = new ProxyManager(
        adapter,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const sendCommand = vi.fn();
      (proxyManager as unknown as { proxyProcess: unknown }).proxyProcess = {
        sendCommand,
        killed: false
      };
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { sessionId: string }).sessionId = 'js-session';

      const response = await proxyManager.sendDapRequest('launch', { foo: 'bar' });

      expect(adapter.createLaunchBarrier).toHaveBeenCalledWith('launch', { foo: 'bar' });
      expect(barrier.onRequestSent).toHaveBeenCalled();
      expect(barrier.waitUntilReady).toHaveBeenCalled();
      expect(sendCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          dapCommand: 'launch',
          sessionId: 'js-session'
        })
      );
      expect(barrier.dispose).toHaveBeenCalled();
      expect(response).toEqual({});
    });

    it('clears adapter launch barrier when proxy exits early', async () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const barrier = {
        awaitResponse: true,
        onRequestSent: vi.fn(),
        onProxyStatus: vi.fn(),
        onDapEvent: vi.fn(),
        onProxyExit: vi.fn(),
        waitUntilReady: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn()
      };

      const adapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVASCRIPT,
        resolveExecutablePath: async () => '/usr/bin/node'
      }).withLaunchBarrier(barrier);

      const proxyManager = new ProxyManager(
        adapter,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const sendCommand = vi.fn();
      const fakeProcess = new EventEmitter() as unknown as IProxyProcess;
      (fakeProcess as unknown as { sendCommand: (cmd: unknown) => void }).sendCommand = sendCommand;
      (fakeProcess as unknown as { killed: boolean }).killed = false;
      (fakeProcess as unknown as { kill: (_signal?: string) => void }).kill = vi.fn();

      (proxyManager as unknown as { proxyProcess: unknown }).proxyProcess = fakeProcess;
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { sessionId: string }).sessionId = 'early-exit-session';
      (proxyManager as unknown as { setupEventHandlers: () => void }).setupEventHandlers();

      const requestPromise = proxyManager.sendDapRequest('launch', {});

      expect(adapter.createLaunchBarrier).toHaveBeenCalledWith('launch', {});
      expect(barrier.onRequestSent).toHaveBeenCalled();

      fakeProcess.emit('exit', 1, 'SIGKILL');

      await expect(requestPromise).rejects.toThrow(/Proxy exited/);
      expect(barrier.onProxyExit).toHaveBeenCalledWith(1, 'SIGKILL');
    expect(barrier.dispose).toHaveBeenCalled();
  });

    it('disposes adapter launch barrier after DAP response when awaiting reply', async () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const barrier = {
        awaitResponse: true,
        onRequestSent: vi.fn(),
        onProxyStatus: vi.fn(),
        onDapEvent: vi.fn(),
        onProxyExit: vi.fn(),
        waitUntilReady: vi.fn(),
        dispose: vi.fn()
      };

      const adapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVASCRIPT,
        resolveExecutablePath: async () => '/usr/bin/node'
      }).withLaunchBarrier(barrier);

      const proxyManager = new ProxyManager(
        adapter,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      (proxyManager as unknown as { proxyProcess: unknown }).proxyProcess = {
        killed: false,
        sendCommand: vi.fn((payload: any) => {
          if (payload.cmd === 'dap') {
            (proxyManager as unknown as { handleProxyMessage: (message: object) => void }).handleProxyMessage({
              type: 'dapResponse',
              sessionId: 'response-session',
              requestId: payload.requestId,
              success: true,
              response: {
                type: 'response',
                seq: 3,
                request_seq: 1,
                command: payload.dapCommand,
                success: true
              }
            });
          }
        })
      };
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { sessionId: string }).sessionId = 'response-session';
      (proxyManager as unknown as { dapState: ReturnType<typeof createInitialState> | null }).dapState =
        createInitialState('response-session');

      const response = await proxyManager.sendDapRequest('launch', {});

      expect(response.command).toBe('launch');
      expect(barrier.onRequestSent).toHaveBeenCalled();
      expect(barrier.waitUntilReady).not.toHaveBeenCalled();
      expect(barrier.dispose).toHaveBeenCalled();
    });

    it('disposes adapter launch barrier on request timeout', async () => {
      vi.useFakeTimers();
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const barrier = {
        awaitResponse: true,
        onRequestSent: vi.fn(),
        onProxyStatus: vi.fn(),
        onDapEvent: vi.fn(),
        onProxyExit: vi.fn(),
        waitUntilReady: vi.fn(),
        dispose: vi.fn()
      };

      const adapter = new FakeDebugAdapter({
        language: DebugLanguage.JAVASCRIPT,
        resolveExecutablePath: async () => '/usr/bin/node'
      }).withLaunchBarrier(barrier);

      const proxyManager = new ProxyManager(
        adapter,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      (proxyManager as unknown as { proxyProcess: unknown }).proxyProcess = {
        killed: false,
        sendCommand: vi.fn()
      };
      (proxyManager as unknown as { isInitialized: boolean }).isInitialized = true;
      (proxyManager as unknown as { sessionId: string }).sessionId = 'timeout-session';
      (proxyManager as unknown as { dapState: ReturnType<typeof createInitialState> | null }).dapState =
        createInitialState('timeout-session');

      const requestPromise = proxyManager.sendDapRequest('launch', {});
      // Attach before advancing so the rejection is never handler-less at a
      // real tick boundary (issue #420).
      const rejection = expect(requestPromise).rejects.toThrow(/Debug adapter did not respond to 'launch'/);

      await vi.advanceTimersByTimeAsync(35000);

      try {
        await rejection;
        expect(barrier.dispose).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('status and lifecycle handling', () => {
    it('emits initialized when adapter transport connects', () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const initialized = vi.fn();
      proxyManager.on('initialized', initialized);

      (proxyManager as unknown as {
        handleStatusMessage: (status: any) => void;
      }).handleStatusMessage({
        type: 'status',
        sessionId: 'status-session',
        status: 'adapter_connected'
      });

      expect(initialized).toHaveBeenCalled();
    });

    it('emits exit when adapter exits', () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const exitSpy = vi.fn();
      proxyManager.on('exit', exitSpy);

      (proxyManager as unknown as {
        handleStatusMessage: (status: any) => void;
      }).handleStatusMessage({
        type: 'status',
        sessionId: 'status-session',
        status: 'adapter_exited',
        code: 7,
        signal: 'SIGTERM'
      });

      expect(exitSpy).toHaveBeenCalledWith(7, 'SIGTERM', undefined);
    });

    it('does not fabricate exit code 1 for a codeless dap_connection_closed (issue #258)', () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const exitSpy = vi.fn();
      proxyManager.on('exit', exitSpy);

      (proxyManager as unknown as {
        handleStatusMessage: (status: any) => void;
      }).handleStatusMessage({
        type: 'status',
        sessionId: 'status-session',
        status: 'dap_connection_closed'
      });

      expect(exitSpy).toHaveBeenCalledWith(null, undefined, undefined);
    });

    it('passes the expected flag through to exit listeners (issue #258)', () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const exitSpy = vi.fn();
      proxyManager.on('exit', exitSpy);

      (proxyManager as unknown as {
        handleStatusMessage: (status: any) => void;
      }).handleStatusMessage({
        type: 'status',
        sessionId: 'status-session',
        status: 'dap_connection_closed',
        expected: true
      });

      expect(exitSpy).toHaveBeenCalledWith(null, undefined, true);
    });

    it('emits exit exactly once when a terminal status flows through the full message path (issue #258)', () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );
      // Arm the functional core so the message reaches the dap-core executor
      // as well as the imperative handler — the historical duplicate-emit path.
      (proxyManager as unknown as { dapState: unknown }).dapState =
        createInitialState('status-session');

      const exitSpy = vi.fn();
      proxyManager.on('exit', exitSpy);

      (proxyManager as unknown as {
        handleProxyMessage: (message: any) => void;
      }).handleProxyMessage({
        type: 'status',
        sessionId: 'status-session',
        status: 'dap_connection_closed'
      });

      expect(exitSpy).toHaveBeenCalledTimes(1);
    });

    it('records the adapter stderr tail a terminal status carries, and keeps it after cleanup (issue #897)', () => {
      const proxyManager = new ProxyManager(null, { launchProxy: vi.fn() } as never, createMockFileSystem(), createMockLogger());
      const exitSpy = vi.fn();
      proxyManager.on('exit', exitSpy);
      const tail = [
        'Error: Could not connect to debug target at http://localhost:5678: Could not find any debuggable target',
        '    at boot (vsDebugServer.cjs:91:49334)'
      ];
      expect(proxyManager.getAdapterStderrTail()).toEqual([]);

      (proxyManager as unknown as { handleProxyMessage: (message: any) => void }).handleProxyMessage({
        type: 'status',
        sessionId: 'status-session',
        status: 'dap_connection_closed',
        expected: false,
        stderrTail: tail
      });

      // Recorded before the emit: the session layer stops the manager from
      // inside its exit handler, and no later message is processed.
      expect(exitSpy).toHaveBeenCalledWith(null, undefined, false);
      expect(proxyManager.getAdapterStderrTail()).toEqual(tail);

      (proxyManager as unknown as { cleanup: () => void }).cleanup();
      expect(proxyManager.getAdapterStderrTail()).toEqual(tail);
    });

    it('records the tail an error report carries (issue #897)', () => {
      const proxyManager = new ProxyManager(null, { launchProxy: vi.fn() } as never, createMockFileSystem(), createMockLogger());

      (proxyManager as unknown as { handleProxyMessage: (message: any) => void }).handleProxyMessage({
        type: 'error',
        sessionId: 'status-session',
        message: 'DAP client error: read ECONNRESET',
        stderrTail: ['Error: boom']
      });

      expect(proxyManager.getAdapterStderrTail()).toEqual(['Error: boom']);
    });

    it('ignores a malformed or empty stderrTail and keeps the one it has (issue #897)', () => {
      const proxyManager = new ProxyManager(null, { launchProxy: vi.fn() } as never, createMockFileSystem(), createMockLogger());
      const handle = (proxyManager as unknown as { handleProxyMessage: (message: any) => void }).handleProxyMessage.bind(proxyManager);

      handle({ type: 'status', sessionId: 'status-session', status: 'adapter_spawned', pid: 1, stderrTail: 'not-an-array' });
      expect(proxyManager.getAdapterStderrTail()).toEqual([]);

      handle({ type: 'status', sessionId: 'status-session', status: 'adapter_exited', code: 1, stderrTail: ['Error: boom', 7] });
      expect(proxyManager.getAdapterStderrTail()).toEqual(['Error: boom']);

      handle({ type: 'status', sessionId: 'status-session', status: 'terminated', expected: true, stderrTail: [] });
      expect(proxyManager.getAdapterStderrTail()).toEqual(['Error: boom']);
    });

    it('rejects pending requests when proxy exits', () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const rejectSpy = vi.fn();
      (proxyManager as unknown as {
        pendingDapRequests: Map<string, { resolve: () => void; reject: (error: Error) => void }>;
      }).pendingDapRequests.set('req-1', {
        resolve: vi.fn(),
        reject: rejectSpy
      });

      (proxyManager as unknown as {
        handleProxyExit: (code: number | null, signal: string | null) => void;
      }).handleProxyExit(0, null);

      expect(rejectSpy).toHaveBeenCalledWith(new Error('Proxy exited'));
      const pending = (proxyManager as unknown as { pendingDapRequests: Map<string, unknown> }).pendingDapRequests;
      expect(pending.size).toBe(0);
    });
  });

  describe('IPC smoke test status', () => {
    it('kills proxy process when minimal proxy test status arrives', () => {
      const logger = createMockLogger();
      const fileSystem = createMockFileSystem();

      const proxyManager = new ProxyManager(
        null,
        { launchProxy: vi.fn() } as never,
        fileSystem,
        logger
      );

      const kill = vi.fn();
      (proxyManager as unknown as { proxyProcess: { kill: () => void } }).proxyProcess = { kill } as never;

      (proxyManager as unknown as { handleStatusMessage: (message: any) => void }).handleStatusMessage({
        type: 'status',
        sessionId: 'ipc-session',
        status: 'proxy_minimal_ran_ipc_test'
      });

      expect(kill).toHaveBeenCalled();
    });
  });
});
