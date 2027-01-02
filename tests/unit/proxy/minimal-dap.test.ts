import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import net from 'net';
import fs from 'fs';
import { EventEmitter } from 'events';
import { ERR_DAP_SELF_CONNECT, MinimalDapClient } from '../../../src/proxy/minimal-dap.js';
import { createChildSafePolicy } from '../../../src/proxy/child-safe-policy.js';
import { releaseByThrowawayAttachWithOutcome } from '../../../src/proxy/throwaway-release.js';
import {
  ChildSessionManager,
  type ChildSessionOptions
} from '../../../src/proxy/child-session-manager.js';
import type { CdpProxyClient } from '../../../src/proxy/cdp-proxy-client.js';
import { DebugProtocol } from '@vscode/debugprotocol';
import { JsDebugAdapterPolicy } from '@debugmcp/shared';
import type { AdapterPolicy, ChildSessionConfig, DapClientBehavior, ReverseRequestResult } from '@debugmcp/shared';
import { createMockDapClient } from '../../test-utils/mocks/dap-client.js';

// Mock the net module
vi.mock('net');

// Track logger instances for assertions using hoisted storage so mocks can access it safely
type MockLoggerInstance = {
  info: Mock;
  error: Mock;
  debug: Mock;
  warn: Mock;
};

const loggerInstances = vi.hoisted(() => [] as MockLoggerInstance[]);

// Mock the logger
vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: vi.fn(() => {
    const logger = {
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn()
    };
    loggerInstances.push(logger);
    return logger;
  })
}));

describe('MinimalDapClient', () => {
  let client: MinimalDapClient;
  let mockSocket: any;

  type ChildSessionManagerStub = ChildSessionManager & EventEmitter & {
    createChildSession: Mock<ChildSessionManager['createChildSession']>;
    getActiveChild: Mock<ChildSessionManager['getActiveChild']>;
    hasActiveChildren: Mock<ChildSessionManager['hasActiveChildren']>;
    shouldRouteToChild: Mock<ChildSessionManager['shouldRouteToChild']>;
    storeBreakpoints: Mock;
    isAdoptionInProgress: Mock<ChildSessionManager['isAdoptionInProgress']>;
    getChildTargetState: Mock<ChildSessionManager['getChildTargetState']>;
    shutdown: Mock<ChildSessionManager['shutdown']>;
    flushEvents: Mock<ChildSessionManager['flushEvents']>;
    stepRequest: Mock<ChildSessionManager['stepRequest']>;
    beforeChildRequest: Mock<ChildSessionManager['beforeChildRequest']>;
    setStepThroughSkippedCode: Mock<ChildSessionManager['setStepThroughSkippedCode']>;
    beforeRelease: Mock<ChildSessionManager['beforeRelease']>;
  };

  const createChildSessionManagerStub = (): ChildSessionManagerStub => {
    const emitter = new EventEmitter() as unknown as ChildSessionManagerStub;
    // 'adopted' is the neutral default: the client does not branch on the outcome.
    emitter.createChildSession = vi.fn<ChildSessionManager['createChildSession']>().mockResolvedValue('adopted');
    emitter.getActiveChild = vi.fn().mockReturnValue(null);
    emitter.hasActiveChildren = vi.fn().mockReturnValue(false);
    emitter.shouldRouteToChild = vi.fn().mockReturnValue(false);
    emitter.storeBreakpoints = vi.fn<ChildSessionManager['storeBreakpoints']>();
    emitter.isAdoptionInProgress = vi.fn().mockReturnValue(false);
    emitter.getChildTargetState = vi.fn().mockReturnValue('none');
    emitter.shutdown = vi.fn().mockResolvedValue(undefined);
    emitter.flushEvents = vi.fn().mockReturnValue(Promise.resolve());
    // The proxy stepper (issue #1130): off unless a case turns it on, so a
    // step goes to the child as it is.
    emitter.stepRequest = vi.fn<ChildSessionManager['stepRequest']>().mockReturnValue(null);
    emitter.beforeChildRequest = vi.fn<ChildSessionManager['beforeChildRequest']>().mockResolvedValue(undefined);
    emitter.setStepThroughSkippedCode = vi.fn<ChildSessionManager['setStepThroughSkippedCode']>();
    emitter.beforeRelease = vi.fn<ChildSessionManager['beforeRelease']>().mockResolvedValue(undefined);
    return emitter;
  };

  // Immediate-fire timers: sleeps in the child-await polling loops resolve on
  // the next microtask so wait windows collapse without fake-timer plumbing
  const immediateTimers = {
    setTimeout: ((cb: () => void) => {
      queueMicrotask(cb);
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout,
    clearTimeout: (() => undefined) as unknown as typeof clearTimeout
  };

  // Helper function to create a mock socket
  const createMockSocket = () => {
    const socket = new EventEmitter() as any;
    socket.write = vi.fn((_: string, cb?: (err?: Error | null) => void) => {
      cb?.(null);
      return true;
    });
    socket.end = vi.fn((callback?: () => void) => {
      if (callback) callback();
    });
    socket.destroy = vi.fn();
    socket.resetAndDestroy = vi.fn();
    socket.destroyed = false;
    return socket;
  };

  // Helper function to create DAP protocol messages
  function createDapMessage(content: any): Buffer {
    const json = JSON.stringify(content);
    const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`;
    return Buffer.concat([Buffer.from(header), Buffer.from(json)]);
  }

  // Helper to simulate data chunks
  function splitBuffer(buffer: Buffer, chunkSizes: number[]): Buffer[] {
    const chunks: Buffer[] = [];
    let offset = 0;
    for (const size of chunkSizes) {
      chunks.push(buffer.slice(offset, offset + size));
      offset += size;
    }
    if (offset < buffer.length) {
      chunks.push(buffer.slice(offset));
    }
    return chunks;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSocket = createMockSocket();
    vi.mocked(net.createConnection).mockImplementation((options: any, callback?: () => void) => {
      // Simulate async connection
      if (callback) {
        setImmediate(callback);
      }
      return mockSocket;
    });
    client = new MinimalDapClient('localhost', 5678);
  });

  afterEach(() => {
    // Shut down the client to clear any pending timers
    if (client) {
      client.shutdown();
    }
    vi.restoreAllMocks();
  });

  it.each([
    ['same tick', true, 'answered'],
    ['nextTick', true, 'answered'],
    ['microtask', true, 'answered'],
    ['terminated only', true, 'no-answer'],
    ['close only', false, 'no-answer'],
    ['refusal then terminated', false, 'refused']
  ] as const)('throwaway disconnect followed by close: %s', async (scenario, released, status) => {
    const policy = createChildSafePolicy(JsDebugAdapterPolicy);
    client = new MinimalDapClient('localhost', 5678, policy);
    const emit = (message: object) => mockSocket.emit('data', createDapMessage(message));
    const close = () => mockSocket.emit('close');
    mockSocket.write.mockImplementation((frame: Buffer) => {
      const { command, seq } = JSON.parse(frame.toString().split('\r\n\r\n')[1]);
      setImmediate(() => {
        const reply = { type: 'response', seq: seq + 10, request_seq: seq, command, success: true };
        if (command !== 'disconnect') {
          emit(reply);
          if (command === 'attach') emit({ type: 'event', seq: 20, event: 'thread', body: { reason: 'started', threadId: 1 } });
          return;
        }
        if (scenario === 'refusal then terminated') emit({ ...reply, success: false, message: 'busy' });
        if (status === 'answered') emit(reply);
        if (scenario.includes('terminated')) emit({ type: 'event', seq: 21, event: 'terminated', body: {} });
        if (scenario === 'nextTick') process.nextTick(close);
        else if (scenario === 'microtask') queueMicrotask(close);
        else close();
      });
      return true;
    });

    const outcome = await releaseByThrowawayAttachWithOutcome({
      client, policy, attachArguments: { __pendingTargetId: 'fork' }, label: 'fork',
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    });
    expect(client.ending.disconnect?.seq).toBeDefined();
    expect(outcome.attached).toBe(true);
    expect(outcome.released).toBe(released);
    expect(outcome.disconnect.status).toBe(status);
    expect(outcome.act).toMatchObject({
      written: true, outcome: status,
      by: status !== 'no-answer' ? 'response' : released ? 'terminated' : undefined
    });
  });

  describe('Connection Management', () => {
    it('should connect successfully', async () => {
      const connectPromise = client.connect();
      await connectPromise;

      expect(net.createConnection).toHaveBeenCalledWith(
        { host: 'localhost', port: 5678 },
        expect.any(Function)
      );
    });

    it.each(['127.0.0.1', '::1'])('rejects a TCP connection to itself on %s with its own error code and allows a retry', async address => {
      expect(ERR_DAP_SELF_CONNECT).not.toBe('ECONNREFUSED');

      const first = mockSocket;
      Object.assign(first, { localAddress: address, remoteAddress: address, localPort: 5678, remotePort: 5678 });
      await expect(client.connect()).rejects.toMatchObject({
        message: 'DAP client connected to itself at localhost:5678',
        code: ERR_DAP_SELF_CONNECT
      });
      expect(first.resetAndDestroy).toHaveBeenCalledOnce();
      expect(first.destroy).not.toHaveBeenCalled();
      await expect(client.sendRequest('initialize')).rejects.toThrow('Socket not connected');
      expect(first.write).not.toHaveBeenCalled();

      mockSocket = createMockSocket();
      Object.assign(mockSocket, { localAddress: address, remoteAddress: address, localPort: 5679, remotePort: 5678 });
      await client.connect();
      const response = client.sendRequest('initialize');
      first.emit('close');
      mockSocket.emit('data', createDapMessage({
        type: 'response', seq: 1, request_seq: 1, command: 'initialize', success: true, body: {}
      }));
      await expect(response).resolves.toMatchObject({ success: true });
    });

    it('accepts the same port on different addresses', async () => {
      Object.assign(mockSocket, { localAddress: '127.0.0.1', remoteAddress: '127.0.0.2', localPort: 5678, remotePort: 5678 });
      await expect(client.connect()).resolves.toBeUndefined();
      expect(mockSocket.resetAndDestroy).not.toHaveBeenCalled();
      expect(mockSocket.destroy).not.toHaveBeenCalled();
    });

    it('should handle connection errors', async () => {
      const error = new Error('Connection refused');
      
      // Add error handler - it should NOT be called during connection phase
      const errorHandler = vi.fn();
      client.on('error', errorHandler);
      
      // Setup mock to emit error instead of calling success callback
      vi.mocked(net.createConnection).mockImplementation((options: any, callback?: () => void) => {
        // Don't call the success callback
        // Instead, emit error after the socket is returned and handlers are attached
        setImmediate(() => {
          mockSocket.emit('error', error);
        });
        return mockSocket;
      });

      await expect(client.connect()).rejects.toThrow('Connection refused');
      // Error handler should NOT be called during connection phase
      // This prevents uncaught exceptions in the proxy process
      expect(errorHandler).not.toHaveBeenCalled();
      
      // Clean up
      client.off('error', errorHandler);
    });

    it('logs no warning or error before the connection is established when refused twice and connected on the third attempt (issue #1145)', async () => {
      const logger = loggerInstances.at(-1)!;
      logger.debug.mockClear();
      logger.warn.mockClear();
      logger.error.mockClear();

      const sockets = [mockSocket, createMockSocket(), createMockSocket()];
      let attempt = 0;
      vi.mocked(net.createConnection).mockImplementation((_options: any, callback?: () => void) => {
        const socket = sockets[attempt++];
        if (attempt <= 2) {
          setImmediate(() => {
            socket.emit(
              'error',
              Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5678'), { code: 'ECONNREFUSED' })
            );
          });
          return socket;
        }
        if (callback) {
          setImmediate(callback);
        }
        return socket;
      });

      await expect(client.connect()).rejects.toThrow('ECONNREFUSED');
      await expect(client.connect()).rejects.toThrow('ECONNREFUSED');
      await expect(client.connect()).resolves.toBeUndefined();

      expect(logger.debug).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should emit close event when socket closes', async () => {
      await client.connect();
      const closeHandler = vi.fn();
      client.on('close', closeHandler);

      mockSocket.emit('close');

      expect(closeHandler).toHaveBeenCalled();
    });

    it('should emit error event on socket error after connection', async () => {
      await client.connect();
      const errorHandler = vi.fn();
      client.on('error', errorHandler);
      const logger = loggerInstances.at(-1)!;
      logger.error.mockClear();

      const error = new Error('Socket error');
      mockSocket.emit('error', error);

      expect(errorHandler).toHaveBeenCalledWith(error);
      expect(logger.error).toHaveBeenCalledWith('[MinimalDapClient] Socket error:', error);
    });

    it('cleans up when socket closes after connecting', async () => {
      await client.connect();
      const cleanupSpy = vi.spyOn(client as any, 'cleanup');
      const logger = loggerInstances.at(-1)!;
      logger.info.mockClear();

      mockSocket.emit('close');

      expect(logger.info).toHaveBeenCalledWith('[MinimalDapClient] Socket closed');
      expect(cleanupSpy).toHaveBeenCalled();
    });
  });

  describe('Message Parsing', () => {
    it('should parse a complete DAP message', async () => {
      await client.connect();

      const response: DebugProtocol.Response = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'initialize',
        success: true,
        body: { supportsConfigurationDoneRequest: true }
      };

      const message = createDapMessage(response);
      mockSocket.emit('data', message);

      // Message should be processed without errors
      expect(mockSocket.write).not.toHaveBeenCalled(); // No response expected for incoming data
    });

    it('should handle partial messages across multiple data events', async () => {
      await client.connect();

      const response: DebugProtocol.Response = {
        seq: 2,
        type: 'response',
        request_seq: 1,
        command: 'setBreakpoints',
        success: true,
        body: { breakpoints: [] }
      };

      const message = createDapMessage(response);
      const chunks = splitBuffer(message, [20, 30, 40]); // Split into 3 chunks

      // Send chunks
      for (const chunk of chunks) {
        mockSocket.emit('data', chunk);
      }

      // Message should be processed correctly despite being split
    });

    it('should handle multiple messages in one data event', async () => {
      await client.connect();

      const response1: DebugProtocol.Response = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'initialize',
        success: true
      };

      const response2: DebugProtocol.Response = {
        seq: 2,
        type: 'response',
        request_seq: 2,
        command: 'launch',
        success: true
      };

      const message1 = createDapMessage(response1);
      const message2 = createDapMessage(response2);
      const combined = Buffer.concat([message1, message2]);

      mockSocket.emit('data', combined);

      // Both messages should be processed
    });

    it('should handle malformed headers gracefully', async () => {
      await client.connect();

      // Send data with invalid header
      const invalidData = Buffer.from('Invalid-Header: test\r\n\r\n{"type":"event"}');
      mockSocket.emit('data', invalidData);

      // Should skip the malformed header and continue
    });

    it('should handle invalid JSON gracefully', async () => {
      await client.connect();
      const logger = loggerInstances.at(-1)!;
      logger.error.mockClear();

      const invalidJson = 'Content-Length: 20\r\n\r\n{invalid json content';
      mockSocket.emit('data', Buffer.from(invalidJson));

      expect(logger.error).toHaveBeenCalledWith('[MinimalDapClient] Error parsing message:', expect.any(Error));
    });

    it('logs a warning and drops payload when Content-Length header is non-numeric', async () => {
      await client.connect();
      const logger = loggerInstances.at(-1)!;
      logger.warn.mockClear();
      const protocolSpy = vi.spyOn(client as any, 'handleProtocolMessage');

      const payload = Buffer.from('Content-Length: abc\r\n\r\n{"type":"event","seq":1,"event":"output"}');
      (client as unknown as { handleData(data: Buffer): void }).handleData(payload);

      expect(logger.warn).toHaveBeenCalledWith(
        '[MinimalDapClient] Invalid Content-Length header encountered; discarding payload'
      );
      expect(protocolSpy).not.toHaveBeenCalled();
      const decoder = (client as unknown as { decoder: { headerData: Buffer; bodyBytes: number } }).decoder;
      expect(decoder.headerData.length).toBe(0);
      expect(decoder.bodyBytes).toBe(0);
      protocolSpy.mockRestore();
    });

    it('logs a warning and drops payload for zero or negative Content-Length values', async () => {
      await client.connect();
      const logger = loggerInstances.at(-1)!;
      logger.warn.mockClear();

      const zeroHeader = Buffer.from('Content-Length: 0\r\n\r\n{}');
      const negativeHeader = Buffer.from('Content-Length: -5\r\n\r\n{}');

      (client as unknown as { handleData(data: Buffer): void }).handleData(zeroHeader);
      (client as unknown as { handleData(data: Buffer): void }).handleData(negativeHeader);

      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenNthCalledWith(
        1,
        '[MinimalDapClient] Invalid Content-Length header encountered; discarding payload'
      );
      expect(logger.warn).toHaveBeenNthCalledWith(
        2,
        '[MinimalDapClient] Invalid Content-Length header encountered; discarding payload'
      );
      const decoder = (client as unknown as { decoder: { headerData: Buffer; bodyBytes: number } }).decoder;
      expect(decoder.headerData.length).toBe(0);
      expect(decoder.bodyBytes).toBe(0);
    });

    it('should handle incomplete message body', async () => {
      await client.connect();

      // Send header but incomplete body
      const incompleteStart = '{"type":"response"';
      const incompleteMessage = `Content-Length: 100\r\n\r\n${incompleteStart}`;
      mockSocket.emit('data', Buffer.from(incompleteMessage));

      // Should wait for more data
      // Send the rest
      const restOfMessage = ',"seq":1,"request_seq":1,"command":"test","success":true}';
      const fullJson = incompleteStart + restOfMessage;
      const padding = ' '.repeat(100 - fullJson.length); // Pad to match Content-Length
      mockSocket.emit('data', Buffer.from(restOfMessage + padding));
    });
  });

  describe('Request/Response Handling', () => {
    it('should send requests with correct format', async () => {
      await client.connect();

      const args = { source: { path: 'test.py' }, breakpoints: [] };
      // Don't await - we're testing the request format, not the response
      // But we need to handle the promise to avoid unhandled rejection
      const requestPromise = client.sendRequest('setBreakpoints', args);
      
      // Handle the promise but don't await it yet
      requestPromise.catch(() => {}); // Prevent unhandled rejection

      expect(mockSocket.write).toHaveBeenCalled();
      const writeCall = mockSocket.write.mock.calls[0][0].toString('utf8');

      // Verify header format
      expect(writeCall).toMatch(/^Content-Length: \d+\r\n\r\n/);
      
      // Extract and verify JSON
      const jsonStart = writeCall.indexOf('\r\n\r\n') + 4;
      const json = JSON.parse(writeCall.substring(jsonStart));
      expect(json).toMatchObject({
        seq: 1,
        type: 'request',
        command: 'setBreakpoints',
        arguments: args
      });
    });

    it('should correlate responses with requests', async () => {
      await client.connect();

      // Send request
      const requestPromise = client.sendRequest('initialize', { clientID: 'test' });

      // Simulate response
      const response: DebugProtocol.Response = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'initialize',
        success: true,
        body: { supportsConfigurationDoneRequest: true }
      };

      mockSocket.emit('data', createDapMessage(response));

      const result = await requestPromise;
      expect(result).toEqual(response);
    });

    it("stamps js-debug's in-flight syntax-error line onto the setBreakpoints answer (issue #853)", async () => {
      // The js-debug policy declares the behaviour; a bare policy keeps the
      // test free of child-session plumbing.
      client = new MinimalDapClient('localhost', 5678, {
        ...JsDebugAdapterPolicy,
        supportsReverseStartDebugging: false,
        getDapClientBehavior: () => ({ ...JsDebugAdapterPolicy.getDapClientBehavior(), childRoutedCommands: new Set<string>() })
      } as unknown as import('@debugmcp/shared').AdapterPolicy);
      await client.connect();

      const requestPromise = client.sendRequest<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
        source: { path: 'test.js' },
        breakpoints: [{ line: 6, condition: 'n >=' }, { line: 9 }]
      });

      // js-debug writes the line before it answers the request
      const line = `Syntax error setting breakpoint with condition "n >=" on line 6: Unexpected token ';'`;
      const outputs: unknown[] = [];
      client.on('output', (body) => outputs.push(body));
      mockSocket.emit('data', createDapMessage({
        seq: 1, type: 'event', event: 'output', body: { category: 'stderr', output: line }
      } as DebugProtocol.Event));
      mockSocket.emit('data', createDapMessage({
        seq: 2, type: 'response', request_seq: 1, command: 'setBreakpoints', success: true,
        body: { breakpoints: [{ verified: false, line: 6, message: 'Unbound breakpoint' }, { verified: false, line: 9 }] }
      } as DebugProtocol.SetBreakpointsResponse));

      const result = await requestPromise;
      expect(result.body.breakpoints[0].message).toBe(line);
      expect(result.body.breakpoints[1].message).toBeUndefined();
      // the line itself is still delivered as output
      expect(outputs).toHaveLength(1);
      expect(client.listenerCount('output')).toBe(1);
    });

    it('does not watch output during setBreakpoints for a policy that does not report syntax errors on stderr', async () => {
      await client.connect();
      const requestPromise = client.sendRequest<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
        source: { path: 'test.py' },
        breakpoints: [{ line: 6, condition: 'n >=' }]
      });
      // the default policy declares no such behaviour: no listener was added
      expect(client.listenerCount('output')).toBe(0);
      mockSocket.emit('data', createDapMessage({
        seq: 1, type: 'event', event: 'output', body: { category: 'stderr', output: `Syntax error setting breakpoint with condition "n >=" on line 6: Unexpected token ';'` }
      } as DebugProtocol.Event));
      mockSocket.emit('data', createDapMessage({
        seq: 2, type: 'response', request_seq: 1, command: 'setBreakpoints', success: true,
        body: { breakpoints: [{ verified: false, line: 6 }] }
      } as DebugProtocol.SetBreakpointsResponse));
      const result = await requestPromise;
      expect(result.body.breakpoints[0].message).toBeUndefined();
    });

    it('should handle request failure', async () => {
      await client.connect();

      const requestPromise = client.sendRequest('launch', { program: 'test.py' });

      const errorResponse: DebugProtocol.Response = {
        seq: 2,
        type: 'response',
        request_seq: 1,
        command: 'launch',
        success: false,
        message: 'Failed to launch'
      };

      mockSocket.emit('data', createDapMessage(errorResponse));

      await expect(requestPromise).rejects.toThrow('Failed to launch');
    });

    it('rejects with body.error.format when the adapter sets no message (js-debug ProtocolError, issue #663)', async () => {
      await client.connect();

      const requestPromise = client.sendRequest('evaluate', { expression: 'httpSessions.size', frameId: 3 });

      // js-debug: this._send({...response, success: false, body: { error: cause }}) — no `message`.
      const errorResponse: DebugProtocol.Response = {
        seq: 2,
        type: 'response',
        request_seq: 1,
        command: 'evaluate',
        success: false,
        body: { error: { id: 2013, format: 'Uncaught ReferenceError: httpSessions is not defined', showUser: true } }
      };

      mockSocket.emit('data', createDapMessage(errorResponse));

      await expect(requestPromise).rejects.toThrow('Uncaught ReferenceError: httpSessions is not defined');
    });

    it('fills {placeholders} in body.error.format from its variables (issue #663)', async () => {
      await client.connect();

      const requestPromise = client.sendRequest('setVariable', { name: 'x', value: '?' });
      const errorResponse: DebugProtocol.Response = {
        seq: 2,
        type: 'response',
        request_seq: 1,
        command: 'setVariable',
        success: false,
        body: { error: { id: 1, format: 'Cannot set {name}: {reason}', variables: { name: 'x', reason: 'read-only' } } }
      };

      mockSocket.emit('data', createDapMessage(errorResponse));

      await expect(requestPromise).rejects.toThrow('Cannot set x: read-only');
    });

    it('should handle concurrent requests', async () => {
      await client.connect();

      // Send multiple requests
      const request1 = client.sendRequest('threads');
      const request2 = client.sendRequest('stackTrace', { threadId: 1 });
      const request3 = client.sendRequest('scopes', { frameId: 1 });

      // Respond out of order
      const response2: DebugProtocol.Response = {
        seq: 2,
        type: 'response',
        request_seq: 2,
        command: 'stackTrace',
        success: true,
        body: { stackFrames: [] }
      };

      const response3: DebugProtocol.Response = {
        seq: 3,
        type: 'response',
        request_seq: 3,
        command: 'scopes',
        success: true,
        body: { scopes: [] }
      };

      const response1: DebugProtocol.Response = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'threads',
        success: true,
        body: { threads: [] }
      };

      mockSocket.emit('data', createDapMessage(response2));
      mockSocket.emit('data', createDapMessage(response3));
      mockSocket.emit('data', createDapMessage(response1));

      const [result1, result2, result3] = await Promise.all([request1, request2, request3]);
      expect(result1.command).toBe('threads');
      expect(result2.command).toBe('stackTrace');
      expect(result3.command).toBe('scopes');
    });

    it('should timeout requests after 30 seconds', async () => {
      // Recreate client with deterministic timers so the 30s timeout fires immediately
      client.shutdown();
      const fakeTimers = {
        setTimeout: ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
          if (delay === 30000) {
            return setTimeout(() => callback(...args), 0);
          }
          return setTimeout(callback, delay, ...args);
        }) as typeof setTimeout,
        clearTimeout: ((timer: NodeJS.Timeout) => {
          clearTimeout(timer);
        }) as typeof clearTimeout
      };
      client = new MinimalDapClient('localhost', 5678, undefined, { timers: fakeTimers });

      await client.connect();

      await expect(
        client.sendRequest('evaluate', { expression: 'test' })
      ).rejects.toThrow("DAP request 'evaluate' (seq 1) timed out");

      const lateResponse: DebugProtocol.Response = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'evaluate',
        success: true,
        body: { result: 'too late' }
      };

      mockSocket.emit('data', createDapMessage(lateResponse));
    });

    it('should honor an explicit per-request timeoutMs (issue #142)', async () => {
      // Recreate client with deterministic timers: only a 60s timer (the
      // override) fires immediately; the 30s default would never fire here.
      client.shutdown();
      const scheduledDelays: number[] = [];
      const fakeTimers = {
        setTimeout: ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
          scheduledDelays.push(delay ?? 0);
          if (delay === 60000) {
            return setTimeout(() => callback(...args), 0);
          }
          return setTimeout(callback, delay, ...args);
        }) as typeof setTimeout,
        clearTimeout: ((timer: NodeJS.Timeout) => {
          clearTimeout(timer);
        }) as typeof clearTimeout
      };
      client = new MinimalDapClient('localhost', 5678, undefined, { timers: fakeTimers });

      await client.connect();

      await expect(
        client.sendRequest('evaluate', { expression: 'test' }, 60000)
      ).rejects.toThrow("DAP request 'evaluate' (seq 1) timed out");

      expect(scheduledDelays).toContain(60000);
    });

    it('should handle unknown response sequences', async () => {
      await client.connect();

      const response: DebugProtocol.Response = {
        seq: 99,
        type: 'response',
        request_seq: 999, // Unknown request_seq
        command: 'unknown',
        success: true
      };

      // Should not throw, just warn
      mockSocket.emit('data', createDapMessage(response));
    });

    it('should reject request if socket is destroyed', async () => {
      await client.connect();
      mockSocket.destroyed = true;

      await expect(client.sendRequest('test')).rejects.toThrow('Socket not connected or destroyed');
    });
  });

  describe('Payload sanitization in logs and trace (issue #146 family)', () => {
    const allLoggedText = () =>
      loggerInstances
        .flatMap(l => [l.info, l.debug, l.warn, l.error].flatMap(fn => fn.mock.calls))
        .map(call => JSON.stringify(call))
        .join('\n');

    const data = Buffer.from('PASSWORD=hunter2').toString('base64');
    const read = { type: 'response', command: 'readMemory', seq: 2, request_seq: 1,
      success: true, body: { address: '0x10', data } };

    it('logs only the memory byte count for a read response and returns the original data', async () => {
      await client.connect();
      const result = client.sendRequest('readMemory', { memoryReference: '0x10', count: 16 });
      mockSocket.emit('data', createDapMessage(read));
      expect(await result).toMatchObject({ body: { data } });
      expect(allLoggedText()).not.toContain(data);
      expect(allLoggedText()).toContain('<16 bytes>');
    });

    it('logs only the memory byte count for an outgoing write and sends the original data', async () => {
      await client.connect();
      client.sendRequest('writeMemory', { memoryReference: '0x10', data }).catch(() => {});
      expect(String(mockSocket.write.mock.calls[0][0])).toContain(data);
      expect(allLoggedText()).not.toContain(data);
      expect(allLoggedText()).toContain('<16 bytes>');
    });

    it('logs only the memory byte count for a reverse write request', async () => {
      await client.connect();
      mockSocket.emit('data', createDapMessage({ type: 'request', seq: 3, command: 'writeMemory', arguments: { data } }));
      await new Promise(resolve => setImmediate(resolve));
      expect(allLoggedText()).not.toContain(data);
      expect(allLoggedText()).toContain('<16 bytes>');
    });

    it('records memory byte counts for both directions in the worker DAP trace', async () => {
      const file = `${process.env.TEMP || '/tmp'}/dap-memory-${process.pid}.ndjson`;
      vi.stubEnv('DAP_TRACE_FILE', file);
      const traced = new MinimalDapClient('localhost', 5678);
      try {
        await traced.connect();
        const result = traced.sendRequest('readMemory', { memoryReference: '0x10', count: 16 });
        mockSocket.emit('data', createDapMessage(read));
        await result;
        traced.sendRequest('writeMemory', { memoryReference: '0x10', data }).catch(() => {});
        const trace = fs.readFileSync(file, 'utf8');
        expect(trace).not.toContain(data);
        expect(trace.trim().split('\n').map(line => JSON.parse(line).payload)).toMatchObject([
          { arguments: { count: 16 } },
          { body: { data: '<16 bytes>' } },
          { arguments: { data: '<16 bytes>' } }
        ]);
      } finally {
        traced.shutdown();
        vi.unstubAllEnvs();
        fs.rmSync(file, { force: true });
      }
    });

    it('redacts env objects from the outgoing request log but not from the wire', async () => {
      await client.connect();

      const requestPromise = client.sendRequest('launch', {
        program: 'app.js',
        env: { SECRET_TOKEN: 'wire-not-log-123' }
      });
      requestPromise.catch(() => {}); // resolved on shutdown in afterEach

      // The adapter must receive the real environment over the socket
      const written = mockSocket.write.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(written).toContain('wire-not-log-123');

      // No logger output may contain it
      expect(allLoggedText()).not.toContain('wire-not-log-123');
      expect(allLoggedText()).toContain('env vars redacted');
    });

    it('redacts env objects from the reverse-request log', async () => {
      await client.connect();

      mockSocket.emit('data', createDapMessage({
        seq: 99,
        type: 'request',
        command: 'someAdapterRequest',
        arguments: { env: { SECRET_TOKEN: 'reverse-secret-456' } }
      }));
      await new Promise(resolve => setImmediate(resolve));

      expect(allLoggedText()).not.toContain('reverse-secret-456');
    });

    it('logs an output event as category and length, never the debuggee text (issue #852)', async () => {
      await client.connect();
      const token = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
      const delivered = vi.fn();
      client.on('output', delivered);

      mockSocket.emit('data', createDapMessage({
        seq: 7,
        type: 'event',
        event: 'output',
        body: { category: 'stdout', output: `the program printed token=${token}\n` }
      }));
      await new Promise(resolve => setImmediate(resolve));

      // Delivered intact to the worker (which forwards it to the session)...
      expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ output: `the program printed token=${token}\n` }));
      // ...but the persisted log has only its shape, at every level
      expect(allLoggedText()).not.toContain('the program printed');
      expect(allLoggedText()).not.toContain(token);
      expect(allLoggedText()).toContain('"outputLength"');
    });

    it('still logs other event bodies at info, sanitized (issue #852)', async () => {
      await client.connect();

      mockSocket.emit('data', createDapMessage({
        seq: 8,
        type: 'event',
        event: 'process',
        body: { name: 'app', systemProcessId: 42, env: { SECRET_ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0: 'process-secret-321' } }
      }));
      await new Promise(resolve => setImmediate(resolve));

      const infoText = loggerInstances.flatMap(l => l.info.mock.calls).map(c => JSON.stringify(c)).join('\n');
      expect(infoText).toContain('"systemProcessId":42');
      expect(allLoggedText()).not.toContain('process-secret-321');
    });

    it('redacts env objects in the DAP trace file', async () => {
      const tracePath = `${process.env.TEMP || '/tmp'}/dap-trace-sanitize-test-${process.pid}.ndjson`;
      process.env.DAP_TRACE_FILE = tracePath;
      let traceClient: MinimalDapClient | undefined;
      try {
        traceClient = new MinimalDapClient('localhost', 5678);
        await traceClient.connect();

        const requestPromise = traceClient.sendRequest('launch', {
          program: 'app.js',
          env: { SECRET_TOKEN: 'trace-secret-789' }
        });
        requestPromise.catch(() => {});

        const trace = fs.readFileSync(tracePath, 'utf8');
        expect(trace).not.toContain('trace-secret-789');
        expect(trace).toContain('env vars redacted');
      } finally {
        delete process.env.DAP_TRACE_FILE;
        traceClient?.shutdown();
        fs.rmSync(tracePath, { force: true });
      }
    });
  });

  describe('Event Handling', () => {
    it('should emit DAP events', async () => {
      await client.connect();

      const outputHandler = vi.fn();
      const genericHandler = vi.fn();
      client.on('output', outputHandler);
      client.on('event', genericHandler);

      const outputEvent: DebugProtocol.OutputEvent = {
        seq: 1,
        type: 'event',
        event: 'output',
        body: {
          category: 'console',
          output: 'Hello, world!\n'
        }
      };

      mockSocket.emit('data', createDapMessage(outputEvent));

      expect(outputHandler).toHaveBeenCalledWith(outputEvent.body);
      expect(genericHandler).toHaveBeenCalledWith(outputEvent);
    });

    it('should emit multiple event types', async () => {
      await client.connect();

      const stoppedHandler = vi.fn();
      const threadHandler = vi.fn();
      client.on('stopped', stoppedHandler);
      client.on('thread', threadHandler);

      const stoppedEvent: DebugProtocol.StoppedEvent = {
        seq: 1,
        type: 'event',
        event: 'stopped',
        body: {
          reason: 'breakpoint',
          threadId: 1,
          preserveFocusHint: false,
          allThreadsStopped: true
        }
      };

      const threadEvent: DebugProtocol.ThreadEvent = {
        seq: 2,
        type: 'event',
        event: 'thread',
        body: {
          reason: 'started',
          threadId: 1
        }
      };

      mockSocket.emit('data', createDapMessage(stoppedEvent));
      mockSocket.emit('data', createDapMessage(threadEvent));

      expect(stoppedHandler).toHaveBeenCalledWith(stoppedEvent.body);
      expect(threadHandler).toHaveBeenCalledWith(threadEvent.body);
    });
  });

  describe('Disconnection', () => {
    it('should disconnect gracefully', async () => {
      await client.connect();

      client.disconnect();

      expect(mockSocket.end).toHaveBeenCalled();
      expect(mockSocket.destroy).toHaveBeenCalled();
    });

    it('should reject pending requests on disconnect', async () => {
      await client.connect();

      const request1 = client.sendRequest('threads');
      const request2 = client.sendRequest('evaluate', { expression: 'test' });

      client.disconnect();

      await expect(request1).rejects.toThrow('DAP client disconnected');
      await expect(request2).rejects.toThrow('DAP client disconnected');
    });

    it('should handle multiple disconnect calls', async () => {
      await client.connect();

      client.disconnect();
      client.disconnect(); // Second call should be idempotent

      expect(mockSocket.end).toHaveBeenCalledTimes(1);
      expect(mockSocket.destroy).toHaveBeenCalledTimes(1);
    });

    it('should remove all event listeners on disconnect', async () => {
      await client.connect();

      const handler = vi.fn();
      client.on('output', handler);
      client.on('stopped', handler);
      
      client.disconnect();

      // Verify no listeners remain
      expect(client.listenerCount('output')).toBe(0);
      expect(client.listenerCount('stopped')).toBe(0);
    });

    it('should handle disconnect when socket already destroyed', async () => {
      await client.connect();
      mockSocket.destroyed = true;

      client.disconnect();

      // Should not throw
      expect(mockSocket.end).not.toHaveBeenCalled();
    });
  });

  describe('Socket Backpressure', () => {
    it('should handle socket write returning false', async () => {
      await client.connect();
      
      // Simulate backpressure
      mockSocket.write.mockReturnValue(false);

      // Should still accept the request (current implementation doesn't handle backpressure)
      const promise = client.sendRequest('test');
      
      expect(mockSocket.write).toHaveBeenCalled();
      
      // Simulate response
      const response: DebugProtocol.Response = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'test',
        success: true
      };
      
      mockSocket.emit('data', createDapMessage(response));
      await expect(promise).resolves.toEqual(response);
    });
  });

  describe('Large Message Handling', () => {
    it('should handle large messages split across chunks', async () => {
      await client.connect();

      // Create a large body
      const largeBody = {
        data: 'x'.repeat(10000),
        items: Array(100).fill({ id: 1, name: 'test' })
      };

      const response: DebugProtocol.Response = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'variables',
        success: true,
        body: largeBody
      };

      const message = createDapMessage(response);
      
      // Split into many small chunks
      const chunkSize = 100;
      const chunks: Buffer[] = [];
      for (let i = 0; i < message.length; i += chunkSize) {
        chunks.push(message.slice(i, Math.min(i + chunkSize, message.length)));
      }

      // Send all chunks
      for (const chunk of chunks) {
        mockSocket.emit('data', chunk);
      }

      // Message should be processed correctly
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty data events', async () => {
      await client.connect();

      mockSocket.emit('data', Buffer.from(''));

      // Should not crash
    });

    it('should handle messages with no command in response', async () => {
      await client.connect();

      const malformedResponse = {
        seq: 1,
        type: 'response',
        request_seq: 1,
        success: true
        // Missing command field
      };

      mockSocket.emit('data', createDapMessage(malformedResponse));

      // Should handle gracefully
    });

    it('should handle unknown message types', async () => {
      await client.connect();

      const unknownMessage = {
        seq: 1,
        type: 'unknown',
        data: 'test'
      };

      mockSocket.emit('data', createDapMessage(unknownMessage));

      // Should log warning but not crash
    });
  });


  describe('Shutdown behaviour', () => {
    it('clears pending requests when socket write callback reports an error', async () => {
      await client.connect();
      const originalWrite = mockSocket.write;
      mockSocket.write = vi.fn((_message: string, cb?: (err?: Error | null) => void) => {
        cb?.(new Error('write failed'));
        return false;
      });

      await expect(client.sendRequest('threads')).rejects.toThrow('write failed');
      expect((client as unknown as { pendingRequests: Map<number, unknown> }).pendingRequests.size).toBe(0);
      mockSocket.write = originalWrite;
    });

    it('logs an error when writeMessage executes without an active socket', () => {
      const orphanClient = new MinimalDapClient('localhost', 4500);
      const logger = loggerInstances.at(-1)!;
      const errorSpy = vi.spyOn(logger, 'error');

      (orphanClient as unknown as { socket: net.Socket | null }).socket = {
        destroyed: true,
        write: vi.fn()
      } as unknown as net.Socket;

      (orphanClient as unknown as { writeMessage(message: DebugProtocol.ProtocolMessage): void }).writeMessage({
        type: 'request',
        seq: 1,
        command: 'evaluate',
        arguments: {}
      } as DebugProtocol.Request);

      expect(errorSpy).toHaveBeenCalledWith('[MinimalDapClient] Cannot write message, socket not connected/destroyed');
      orphanClient.shutdown();
      errorSpy.mockRestore();
    });

    it('logs a warning when child shutdown throws during parent shutdown', () => {
      const child = {
        shutdown: vi.fn().mockImplementation(() => {
          throw new Error('child boom');
        })
      } as unknown as MinimalDapClient;

      (client as unknown as { childSessions: Map<string, MinimalDapClient> }).childSessions.set('child', child);
      (client as unknown as { activeChild: MinimalDapClient | null }).activeChild = child;

      const logger = loggerInstances.at(-1)!;
      logger.warn.mockClear();

      client.shutdown('test');

      expect(logger.warn).toHaveBeenCalledWith(
        '[MinimalDapClient] Error shutting down child sessions:',
        'child boom'
      );
      expect((client as unknown as { childSessions: Map<string, MinimalDapClient> }).childSessions.size).toBe(0);
      expect((client as unknown as { activeChild: MinimalDapClient | null }).activeChild).toBeNull();
    });

    it('shuts down the ChildSessionManager so mid-adoption children are not orphaned (issue #248)', () => {
      const childSessionManager = createChildSessionManagerStub();
      const managed = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => childSessionManager
      });

      managed.shutdown('test');

      expect(childSessionManager.shutdown).toHaveBeenCalled();
    });

    it('logs debug when shutdown is invoked after disconnect has begun', () => {
      const logger = loggerInstances.at(-1)!;
      client.shutdown('initial');
      logger.debug.mockClear();

      client.shutdown('duplicate');

      expect(logger.debug).toHaveBeenCalledWith('[MinimalDapClient] Already disconnecting or disconnected');
    });
  });

  describe('Child session integration', () => {
    it('tracks child lifecycle events reported by ChildSessionManager', () => {
      const stubManager = createChildSessionManagerStub();
      const client = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );

      const fakeChild = {} as unknown as MinimalDapClient;
      stubManager.emit('childCreated', 'child-1', fakeChild);

      expect((client as any).childSessions.get('child-1')).toBe(fakeChild);
      expect((client as any).activeChild).toBe(fakeChild);

      const specificHandler = vi.fn();
      const genericHandler = vi.fn();
      client.on('initialized', specificHandler);
      client.on('event', genericHandler);

      const evt: DebugProtocol.Event = { seq: 1, type: 'event', event: 'initialized', body: { ready: true } };
      stubManager.emit('childEvent', evt);

      expect(specificHandler).toHaveBeenCalledWith({ ready: true });
      expect(genericHandler).toHaveBeenCalledWith(evt);

      stubManager.emit('childClosed');
      expect((client as any).childSessions.size).toBe(0);
      expect((client as any).activeChild).toBeNull();
    });

    it('flushChildEvents returns undefined when the policy has no child sessions (issue #378)', () => {
      const plain = new MinimalDapClient('localhost', 5678);
      expect(plain.flushChildEvents()).toBeUndefined();
      plain.shutdown();
    });

    it('flushChildEvents returns the manager flush promise when child sessions are supported', () => {
      const stubManager = createChildSessionManagerStub();
      const chain = Promise.resolve();
      stubManager.flushEvents.mockReturnValue(chain);
      const managed = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
      });
      expect(managed.flushChildEvents()).toBe(chain);
      managed.shutdown();
    });

    it('releases the program before a disconnect that leaves it running, and not before one that ends it (issue #1212)', async () => {
      // The adapter's disconnect closes the target's CDP socket: what the proxy
      // put into the process has to come out first.
      const order: string[] = [];
      const stubManager = createChildSessionManagerStub();
      let finishRelease!: () => void;
      stubManager.beforeRelease.mockImplementation(() => {
        order.push('release asked');
        return new Promise<void>((resolve) => {
          finishRelease = () => { order.push('release done'); resolve(); };
        });
      });
      const managed = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
      });
      const fakeSocket = {
        destroyed: false,
        write: vi.fn((raw: Buffer | string, cb?: (err?: Error | null) => void) => {
          cb?.(null);
          const [, body] = raw.toString('utf8').split('\r\n\r\n');
          const request = JSON.parse(body) as DebugProtocol.Request;
          order.push(`${request.command} written`);
          setImmediate(() => {
            void (managed as any).handleProtocolMessage({
              seq: request.seq, type: 'response', request_seq: request.seq, command: request.command, success: true
            } satisfies DebugProtocol.Response);
          });
          return true;
        }),
        end: vi.fn(),
        destroy: vi.fn()
      } as unknown as net.Socket;
      (managed as any).socket = fakeSocket;

      const detaching = managed.sendRequest('disconnect', { terminateDebuggee: false });
      await vi.waitFor(() => expect(finishRelease).toBeDefined());
      await new Promise((resolve) => setImmediate(resolve));
      // Awaited: nothing is on the wire while the release is out.
      expect(order).toEqual(['release asked']);
      finishRelease();
      await detaching;
      expect(order).toEqual(['release asked', 'release done', 'disconnect written']);

      // A disconnect that ends the program has nothing to leave clean.
      order.length = 0;
      stubManager.beforeRelease.mockClear();
      await managed.sendRequest('disconnect', { terminateDebuggee: true });
      await managed.sendRequest('disconnect');
      expect(stubManager.beforeRelease).not.toHaveBeenCalled();
      expect(order).toEqual(['disconnect written', 'disconnect written']);
      managed.shutdown();
    });

    it('appends trace output when DAP_TRACE_FILE is set', async () => {
      vi.stubEnv('DAP_TRACE_FILE', 'trace.ndjson');
      const appendSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => undefined);

      const client = new MinimalDapClient('localhost', 5678);
      const fakeSocket = {
        destroyed: false,
        write: vi.fn((raw: Buffer | string, cb?: (err?: Error | null) => void) => {
          cb?.(null);
          setImmediate(() => {
            const [, body] = raw.toString('utf8').split('\r\n\r\n');
            const request = JSON.parse(body) as DebugProtocol.Request;
            void (client as any).handleProtocolMessage({
              seq: request.seq,
              type: 'response',
              request_seq: request.seq,
              command: request.command,
              success: true
            } satisfies DebugProtocol.Response);
          });
          return true;
        }),
        end: vi.fn(),
        destroy: vi.fn()
      } as unknown as net.Socket;

      (client as any).socket = fakeSocket;

      await client.sendRequest('threads');

      expect(appendSpy).toHaveBeenCalled();

      appendSpy.mockRestore();
      client.shutdown();
    });

    it('should delegate startDebugging adoption to ChildSessionManager when policy requests it', async () => {
      const stubManager = createChildSessionManagerStub();
      const client = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );

      const request: DebugProtocol.Request = {
        seq: 1,
        type: 'request',
        command: 'startDebugging',
        arguments: {
          configuration: {
            __pendingTargetId: 'pending-target-1'
          }
        }
      };

      await (client as any).handleProtocolMessage(request);

      expect(stubManager.createChildSession).toHaveBeenCalledWith(
        expect.objectContaining({ pendingId: 'pending-target-1' })
      );
    });

    it('marks child breakpoint events with the child-origin key (issues #500/#495)', () => {
      const stubManager = createChildSessionManagerStub();
      const client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
      });

      const bpHandler = vi.fn();
      const stoppedHandler = vi.fn();
      client.on('breakpoint', bpHandler);
      client.on('stopped', stoppedHandler);

      stubManager.emit('childEvent', {
        seq: 1, type: 'event', event: 'breakpoint',
        body: { reason: 'changed', breakpoint: { id: 0, verified: true } }
      });
      stubManager.emit('childEvent', {
        seq: 2, type: 'event', event: 'stopped',
        body: { reason: 'breakpoint', threadId: 1 }
      });

      expect(bpHandler).toHaveBeenCalledWith(
        expect.objectContaining({ __mcpChildOrigin: true })
      );
      // Only breakpoint events carry the marker
      expect(stoppedHandler).toHaveBeenCalledWith({ reason: 'breakpoint', threadId: 1 });
      expect(stoppedHandler.mock.calls[0][0]).not.toHaveProperty('__mcpChildOrigin');
      client.shutdown();
    });

    function createMirrorMergeClient(stubManager: ChildSessionManagerStub) {
      const client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
      });
      const fakeSocket = {
        write: vi.fn((_: string, cb?: (err?: Error | null) => void) => {
          if (cb) cb(null);
          return true;
        }),
        end: vi.fn(),
        destroy: vi.fn(),
        destroyed: false
      } as unknown as net.Socket;
      (client as any).socket = fakeSocket;
      const respondToParent = async () => {
        await (client as any).handleProtocolMessage({
          seq: 99, type: 'response', request_seq: 1, command: 'setBreakpoints',
          success: true,
          body: { breakpoints: [{ id: 7, verified: false, message: 'breakpoint.provisionalBreakpoint' }] }
        });
      };
      return { client, fakeSocket, respondToParent };
    }

    it('returns the child response, marked child-sourced, when a live child echoes the full set (issue #500)', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.hasActiveChildren.mockReturnValue(true);
      const childBody = { breakpoints: [{ id: 0, verified: true, line: 10 }] };
      stubManager.storeBreakpoints.mockResolvedValue({ success: true, body: childBody });
      const { client, respondToParent } = createMirrorMergeClient(stubManager);

      const sendPromise = client.sendRequest('setBreakpoints', {
        source: { path: './foo.js' },
        breakpoints: [{ line: 10 }]
      });
      await respondToParent();
      const resp = await sendPromise;

      expect(resp.body).toEqual(childBody);
      expect(resp).toHaveProperty('__mcpChildSourced', true);
      client.shutdown();
    });

    it('keeps the parent response when the child echo is short, absent, or the child is adopting', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.hasActiveChildren.mockReturnValue(true);

      // Short echo (js-debug's no-change [] answer)
      stubManager.storeBreakpoints.mockResolvedValue({ success: true, body: { breakpoints: [] } });
      const first = createMirrorMergeClient(stubManager);
      const p1 = first.client.sendRequest('setBreakpoints', {
        source: { path: './foo.js' }, breakpoints: [{ line: 10 }]
      });
      await first.respondToParent();
      const r1 = await p1;
      expect(r1.body?.breakpoints?.[0]).toMatchObject({ id: 7, verified: false });
      expect(r1).not.toHaveProperty('__mcpChildSourced');
      first.client.shutdown();

      // No child answer at all (mirror resolved null)
      stubManager.storeBreakpoints.mockResolvedValue(null);
      const second = createMirrorMergeClient(stubManager);
      const p2 = second.client.sendRequest('setBreakpoints', {
        source: { path: './foo.js' }, breakpoints: [{ line: 10 }]
      });
      await second.respondToParent();
      expect((await p2).body?.breakpoints?.[0]).toMatchObject({ id: 7 });
      second.client.shutdown();

      // Adoption in progress: child answer not trusted (its stub answered)
      stubManager.storeBreakpoints.mockResolvedValue({
        success: true, body: { breakpoints: [{ id: 1, verified: false }] }
      });
      stubManager.isAdoptionInProgress.mockReturnValue(true);
      const third = createMirrorMergeClient(stubManager);
      const p3 = third.client.sendRequest('setBreakpoints', {
        source: { path: './foo.js' }, breakpoints: [{ line: 10 }]
      });
      await third.respondToParent();
      const r3 = await p3;
      expect(r3.body?.breakpoints?.[0]).toMatchObject({ id: 7 });
      expect(r3).not.toHaveProperty('__mcpChildSourced');
      third.client.shutdown();
    });

    it('falls back to the parent response when the child mirror never answers (bounded wait)', async () => {
      vi.useFakeTimers();
      try {
        const stubManager = createChildSessionManagerStub();
        stubManager.hasActiveChildren.mockReturnValue(true);
        stubManager.storeBreakpoints.mockReturnValue(new Promise(() => {})); // hangs
        const { client, respondToParent } = createMirrorMergeClient(stubManager);

        const sendPromise = client.sendRequest('setBreakpoints', {
          source: { path: './foo.js' }, breakpoints: [{ line: 10 }]
        });
        await respondToParent();
        await vi.advanceTimersByTimeAsync(3000);
        const resp = await sendPromise;
        expect(resp.body?.breakpoints?.[0]).toMatchObject({ id: 7, verified: false });
        expect(resp).not.toHaveProperty('__mcpChildSourced');
        // The caller is told the runtime-owning session has not answered
        // (issue #1146): the parent's body is not the target's verdict.
        expect(resp).toHaveProperty('__mcpChildMirrorUnanswered', true);
        client.shutdown();
      } finally {
        vi.useRealTimers();
      }
    });

    it('marks nothing unanswered when the mirror resolved without a child response (no child, or a failed mirror)', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.hasActiveChildren.mockReturnValue(true);
      stubManager.storeBreakpoints.mockResolvedValue(null);
      const { client, respondToParent } = createMirrorMergeClient(stubManager);

      const sendPromise = client.sendRequest('setBreakpoints', {
        source: { path: './foo.js' }, breakpoints: [{ line: 10 }]
      });
      await respondToParent();
      const resp = await sendPromise;

      expect(resp.body?.breakpoints?.[0]).toMatchObject({ id: 7, verified: false });
      expect(resp).not.toHaveProperty('__mcpChildMirrorUnanswered');
      client.shutdown();
    });

    it('strips the reserved __mcpForceFreshEcho key and forwards the intent to the mirror', async () => {
      const stubManager = createChildSessionManagerStub();
      const { client, fakeSocket, respondToParent } = createMirrorMergeClient(stubManager);

      const sendPromise = client.sendRequest('setBreakpoints', {
        source: { path: './foo.js' },
        breakpoints: [{ line: 10 }],
        __mcpForceFreshEcho: true
      });
      await respondToParent();
      await sendPromise;

      expect(stubManager.storeBreakpoints).toHaveBeenCalledWith(
        expect.stringContaining('foo.js'),
        expect.any(Array),
        { forceFreshEcho: true }
      );
      const written = vi.mocked(fakeSocket.write).mock.calls
        .map(c => String(c[0]))
        .join('');
      expect(written).toContain('setBreakpoints');
      expect(written).not.toContain('__mcpForceFreshEcho');
      client.shutdown();
    });

    it('should mirror breakpoints to ChildSessionManager during sendRequest', async () => {
      const stubManager = createChildSessionManagerStub();
      const client = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );

      const fakeSocket = {
        write: vi.fn((_: string, cb?: (err?: Error | null) => void) => {
          if (cb) cb(null);
          return true;
        }),
        destroyed: false
      } as unknown as net.Socket;

      (client as any).socket = fakeSocket;

      const breakpointArgs = {
        source: { path: './foo.js' },
        breakpoints: [{ line: 10 }]
      };

      const sendPromise = client.sendRequest('setBreakpoints', breakpointArgs);

      await (client as any).handleProtocolMessage({
        seq: 1,
        type: 'response',
        request_seq: 1,
        command: 'setBreakpoints',
        success: true
      });

      await expect(sendPromise).resolves.toEqual(
        expect.objectContaining({ command: 'setBreakpoints', success: true })
      );

      expect(stubManager.storeBreakpoints).toHaveBeenCalledWith(
        expect.stringContaining('foo.js'),
        expect.arrayContaining([expect.objectContaining({ line: 10 })]),
        { forceFreshEcho: false }
      );
    });

    it('should route child-scoped commands to the active child session', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);

      const childResponse: DebugProtocol.Response = {
        seq: 42,
        type: 'response',
        request_seq: 1,
        command: 'threads',
        success: true
      };

      const childClient = {
        sendRequest: vi.fn().mockResolvedValue(childResponse)
      } as unknown as MinimalDapClient;

      const routedClient = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );

      (routedClient as any).socket = {
        destroyed: false,
        write: vi.fn()
      } as unknown as net.Socket;
      (routedClient as any).activeChild = childClient;

      const result = await routedClient.sendRequest<DebugProtocol.Response>('threads');

      expect(stubManager.shouldRouteToChild).toHaveBeenCalledWith('threads');
      expect(childClient.sendRequest).toHaveBeenCalledWith('threads', undefined, 30000);
      expect(result).toEqual(childResponse);
    });

    it('waits for child session before sending stackTrace when policy requires child', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      let pollCount = 0;
      const childClient = {
        sendRequest: vi.fn().mockResolvedValue({
          seq: 7,
          type: 'response',
          request_seq: 1,
          command: 'stackTrace',
          success: true,
          body: { stackFrames: [{ id: 1 }] }
        } as DebugProtocol.Response)
      } as unknown as MinimalDapClient;

      stubManager.getActiveChild.mockImplementation(() => {
        pollCount += 1;
        return pollCount >= 3 ? childClient : null;
      });
      stubManager.isAdoptionInProgress.mockImplementation(() => pollCount < 3);

      const routedClient = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );

      (routedClient as any).socket = {
        destroyed: false,
        write: vi.fn().mockReturnValue(true)
      } as unknown as net.Socket;
      (routedClient as any).sleep = vi.fn().mockImplementation(async () => {});

      const result = await routedClient.sendRequest<DebugProtocol.Response>('stackTrace', { threadId: 1 });

      expect(stubManager.shouldRouteToChild).toHaveBeenCalledWith('stackTrace');
      expect((routedClient as any).sleep).toHaveBeenCalled();
      expect(childClient.sendRequest).toHaveBeenCalledWith('stackTrace', { threadId: 1 }, 30000);
      expect(result.success).toBe(true);
      expect((routedClient as any).socket.write).not.toHaveBeenCalled();
    });

    it('returns a synthetic error when stackTrace child session never becomes ready', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.isAdoptionInProgress.mockReturnValue(true);
      stubManager.getActiveChild.mockReturnValue(null);

      const routedClient = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );

      (routedClient as any).dapBehavior.childInitTimeout = 100;
      (routedClient as any).socket = {
        destroyed: false,
        write: vi.fn().mockReturnValue(true)
      } as unknown as net.Socket;
      (routedClient as any).sleep = vi.fn().mockImplementation(async () => {});

      const response = await routedClient.sendRequest<DebugProtocol.Response>('stackTrace');

      expect(response.success).toBe(false);
      expect(response.command).toBe('stackTrace');
      expect(response.message).toContain('Child session not ready');
      expect((routedClient as any).socket.write).not.toHaveBeenCalled();
    });
  });

  describe('Reverse request handling', () => {
    it('acknowledges runInTerminal requests when no policy handler is registered', async () => {
      const client = new MinimalDapClient('localhost', 5678);

      (client as any).dapBehavior = {} as DapClientBehavior;
      (client as any).socket = { destroyed: false, write: vi.fn().mockReturnValue(true) } as unknown as net.Socket;
      const responseSpy = vi.spyOn(client as any, 'sendResponse');

      const request = {
        seq: 1,
        type: 'request',
        command: 'runInTerminal'
      } as DebugProtocol.Request;

      await (client as any).handleProtocolMessage(request);

      expect(responseSpy).toHaveBeenCalledWith(request, {});
    });

    it('responds to unknown reverse requests with success when unhandled', async () => {
      const client = new MinimalDapClient('localhost', 5678);

      (client as any).dapBehavior = { handleReverseRequest: undefined } as DapClientBehavior;
      (client as any).socket = { destroyed: false, write: vi.fn().mockReturnValue(true) } as unknown as net.Socket;
      const responseSpy = vi.spyOn(client as any, 'sendResponse');

      const request = {
        seq: 2,
        type: 'request',
        command: 'customAdapterCommand'
      } as DebugProtocol.Request;

      await (client as any).handleProtocolMessage(request);

      expect(responseSpy).toHaveBeenCalledWith(request, {});
    });

    describe('a child report (the session tree, issue #1081)', () => {
      const childReport = { targetId: '4242', name: 'Subprocess 4242', configuration: { subProcessId: 4242 } };
      const request = {
        seq: 9,
        type: 'request',
        command: 'startDebugging',
        arguments: { request: 'attach', configuration: { subProcessId: 4242 } }
      } as DebugProtocol.Request;

      function reportingClient(): { client: MinimalDapClient; responseSpy: Mock } {
        const client = new MinimalDapClient('localhost', 5678);
        (client as any).dapBehavior = {
          handleReverseRequest: vi.fn().mockResolvedValue({ handled: true, childReport })
        } as DapClientBehavior;
        (client as any).socket = { destroyed: false, write: vi.fn().mockReturnValue(true) } as unknown as net.Socket;
        const responseSpy = vi.spyOn(client as any, 'sendResponse') as unknown as Mock;
        return { client, responseSpy };
      }

      it('is handed to the child-report listener and left unanswered', async () => {
        const { client, responseSpy } = reportingClient();
        const listener = vi.fn();
        client.on('child-report', listener);

        await (client as any).handleProtocolMessage(request);

        // The report names the connection it arrived on (this one): the answer goes there.
        expect(listener).toHaveBeenCalledWith({ request, report: childReport, client });
        expect(responseSpy).not.toHaveBeenCalled();
      });

      it("relays a report the program target's connection received, naming that connection, unanswered (js-debug, issue #1082)", () => {
        const manager = createChildSessionManagerStub();
        const client = new MinimalDapClient('localhost', 9229, JsDebugAdapterPolicy, { childSessionManagerFactory: () => manager });
        const programTarget = createMockDapClient();
        const listener = vi.fn();
        client.on('child-report', listener);

        manager.emit('childReport', { request, report: childReport, client: programTarget });

        expect(listener).toHaveBeenCalledWith({ request, report: childReport, client: programTarget });
        expect(programTarget.respondToReverseRequest).not.toHaveBeenCalled();
      });

      it("acks a relayed js-debug report nobody listens for on the connection it came from, and says it stays parked", () => {
        const manager = createChildSessionManagerStub();
        const client = new MinimalDapClient('localhost', 9229, JsDebugAdapterPolicy, { childSessionManagerFactory: () => manager });
        const programTarget = createMockDapClient();

        manager.emit('childReport', { request, report: childReport, client: programTarget });

        // Refusing would park the child just the same (measured); an ack is honest about it.
        expect(programTarget.respondToReverseRequest).toHaveBeenCalledWith(request, {}, true, undefined);
      });

      it('is released at once when nobody listens, so a child is never parked by default', async () => {
        const { client, responseSpy } = reportingClient();

        await (client as any).handleProtocolMessage(request);

        expect(responseSpy).toHaveBeenCalledWith(request, {}, false, expect.stringContaining('no'));
      });

      it('respondToReverseRequest answers the held request on the wire', () => {
        const { client } = reportingClient();
        const written: DebugProtocol.ProtocolMessage[] = [];
        (client as any).writeMessage = (message: DebugProtocol.ProtocolMessage) => { written.push(message); };

        client.respondToReverseRequest(request, {}, false, 'released: over the child cap');

        expect(written).toHaveLength(1);
        expect(written[0]).toMatchObject({
          type: 'response',
          request_seq: 9,
          command: 'startDebugging',
          success: false,
          message: 'released: over the child cap'
        });
      });
    });

    it('delegates to policy handler and respects handled responses', async () => {
      const childSessionManager = createChildSessionManagerStub();

      expect(typeof (childSessionManager as any).on).toBe('function');

      const handledBehavior: DapClientBehavior = {
        handleReverseRequest: vi.fn().mockResolvedValue({ handled: true })
      };

      const client = new MinimalDapClient('localhost', 5678);

      (client as any).childSessionManager = childSessionManager;

      (client as any).dapBehavior = handledBehavior;
      (client as any).sendResponse = vi.fn();
      (client as any).socket = { destroyed: false, write: vi.fn() } as unknown as net.Socket;

      const request = {
        seq: 1,
        type: 'request',
        command: 'startDebugging'
      } as DebugProtocol.Request;

      await (client as any).handleProtocolMessage(request);

      expect(handledBehavior.handleReverseRequest).toHaveBeenCalled();
      expect(childSessionManager.createChildSession).not.toHaveBeenCalled();
      expect((client as any).sendResponse).not.toHaveBeenCalled();
    });

    it('invokes child creation when policy demands', async () => {
      const child = Object.assign(new EventEmitter(), {
        sendRequest: vi.fn().mockResolvedValue({})
      }) as unknown as MinimalDapClient;

      const childSessionManager = createChildSessionManagerStub();
      childSessionManager.getActiveChild.mockReturnValue(child);

      const adoptionBehavior: DapClientBehavior = {
        // Deliberately partial ChildSessionConfig: host/port are never read
        // here (createChildSession is a stub) and the assertion below pins the
        // config object exactly, so filling them in would break the test.
        handleReverseRequest: vi.fn().mockResolvedValue({
          handled: true,
          createChildSession: true,
          childConfig: { pendingId: 'child-1', parentConfig: { __pendingTargetId: 'child-1' } }
        } as unknown as ReverseRequestResult)
      };

      const client = new MinimalDapClient('localhost', 5678);

      (client as any).dapBehavior = adoptionBehavior;
      (client as any).socket = { destroyed: false, write: vi.fn() } as unknown as net.Socket;
      (client as any).childSessionManager = childSessionManager;

      const request = {
        seq: 1,
        type: 'request',
        command: 'startDebugging',
        arguments: { configuration: { __pendingTargetId: 'child-1' } }
      } as DebugProtocol.Request;

      await (client as any).handleProtocolMessage(request);

      expect(childSessionManager.createChildSession).toHaveBeenCalledWith({
        pendingId: 'child-1',
        parentConfig: { __pendingTargetId: 'child-1' }
      });
      expect((client as any).activeChild).toBe(child);
    });

    it('awaits policy-context child adoption before acknowledging and routes requests to the adopted child', async () => {
      const manager = createChildSessionManagerStub();
      const config: ChildSessionConfig = {
        host: 'localhost', port: 5679, pendingId: 'context-child',
        parentConfig: { __pendingTargetId: 'context-child', type: 'pwa-node' }
      };
      let finishAdoption!: () => void;
      manager.createChildSession.mockImplementationOnce(() => new Promise((resolve) => {
        finishAdoption = () => resolve('adopted');
      }));
      const childResponse: DebugProtocol.ThreadsResponse = {
        seq: 3, type: 'response', request_seq: 2, command: 'threads', success: true,
        body: { threads: [{ id: 7, name: 'adopted worker' }] }
      };
      const child = new MinimalDapClient('localhost', 5679);
      const sendToChild = vi.spyOn(child, 'sendRequest').mockResolvedValue(childResponse);
      manager.getActiveChild.mockReturnValue(child);
      manager.shouldRouteToChild.mockReturnValue(true);
      const behavior: DapClientBehavior = {
        handleReverseRequest: async (request, context) => {
          await context.createChildSession(config);
          context.sendResponse(request, { adopted: config.pendingId });
          return { handled: true };
        }
      };
      client = new MinimalDapClient('localhost', 5678, {
        ...JsDebugAdapterPolicy,
        getDapClientBehavior: () => behavior
      }, { childSessionManagerFactory: () => manager });
      await client.connect();

      mockSocket.emit('data', createDapMessage({
        seq: 41, type: 'request', command: 'startDebugging',
        arguments: { configuration: config.parentConfig }
      }));
      await new Promise(resolve => setImmediate(resolve));

      expect(manager.createChildSession).toHaveBeenCalledExactlyOnceWith(config);
      expect(manager.getActiveChild).not.toHaveBeenCalled();
      expect(mockSocket.write).not.toHaveBeenCalled();

      finishAdoption();
      await new Promise(resolve => setImmediate(resolve));

      expect(manager.getActiveChild).toHaveBeenCalledTimes(1);
      expect(mockSocket.write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(mockSocket.write.mock.calls[0][0]).split('\r\n\r\n')[1])).toMatchObject({
        type: 'response', request_seq: 41, command: 'startDebugging', success: true,
        body: { adopted: 'context-child' }
      });
      mockSocket.write.mockClear();
      expect(await client.sendRequest('threads')).toBe(childResponse);
      expect(sendToChild).toHaveBeenCalledExactlyOnceWith('threads', undefined, 30000);
      expect(mockSocket.write).not.toHaveBeenCalled();
    });

    it('lets the policy report a context-adoption failure without promoting a child or adding a fallback ack', async () => {
      const manager = createChildSessionManagerStub();
      const config: ChildSessionConfig = {
        host: 'localhost', port: 5679, pendingId: 'context-failure', parentConfig: {}
      };
      const failure = new Error('child adoption rejected');
      manager.createChildSession.mockRejectedValueOnce(failure);
      const reportedFailure = vi.fn();
      const behavior: DapClientBehavior = {
        handleReverseRequest: async (request, context) => {
          try {
            await context.createChildSession(config);
            context.sendResponse(request, {});
          } catch (error) {
            reportedFailure(error);
            context.sendResponse(request, {}, false, failure.message);
          }
          return { handled: true };
        }
      };
      client = new MinimalDapClient('localhost', 5678, {
        ...JsDebugAdapterPolicy,
        getDapClientBehavior: () => behavior
      }, { childSessionManagerFactory: () => manager });
      await client.connect();

      mockSocket.emit('data', createDapMessage({ seq: 42, type: 'request', command: 'startDebugging' }));
      await new Promise(resolve => setImmediate(resolve));

      expect(manager.createChildSession).toHaveBeenCalledExactlyOnceWith(config);
      expect(reportedFailure).toHaveBeenCalledExactlyOnceWith(failure);
      expect(manager.getActiveChild).not.toHaveBeenCalled();
      expect(mockSocket.write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(mockSocket.write.mock.calls[0][0]).split('\r\n\r\n')[1])).toMatchObject({
        type: 'response', request_seq: 42, command: 'startDebugging', success: false,
        message: failure.message
      });
    });

    it('falls back to default response when policy throws', async () => {
      const childSessionManager = createChildSessionManagerStub();
      const failingBehavior: DapClientBehavior = {
        handleReverseRequest: vi.fn().mockRejectedValue(new Error('boom'))
      };

      const client = new MinimalDapClient('localhost', 5678);

      const responseSpy = vi.spyOn(client as any, 'sendResponse');
      (client as any).dapBehavior = failingBehavior;
      (client as any).socket = { destroyed: false, write: vi.fn().mockReturnValue(true) } as unknown as net.Socket;
      (client as any).childSessionManager = childSessionManager;

      const request = {
        seq: 1,
        type: 'request',
        command: 'runInTerminal'
      } as DebugProtocol.Request;

      await (client as any).handleProtocolMessage(request);

      expect(failingBehavior.handleReverseRequest).toHaveBeenCalled();
      expect(responseSpy).toHaveBeenCalledWith(request, {});
    });

    it('responds with default ack when policy reports unhandled request', async () => {
      const childSessionManager = createChildSessionManagerStub();
      const behavior: DapClientBehavior = {
        handleReverseRequest: vi.fn().mockResolvedValue({ handled: false })
      };

      const client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => childSessionManager
      });

      const responseSpy = vi.spyOn(client as any, 'sendResponse');
      (client as any).dapBehavior = behavior;
      (client as any).socket = { destroyed: false, write: vi.fn().mockReturnValue(true) } as unknown as net.Socket;

      const request = {
        seq: 1,
        type: 'request',
        command: 'runInTerminal'
      } as DebugProtocol.Request;

      await (client as any).handleProtocolMessage(request);

      expect(behavior.handleReverseRequest).toHaveBeenCalled();
      expect(responseSpy).toHaveBeenCalledWith(request, {});
    });

    it('allows a re-sent startDebugging to retry adoption after a failed child creation (issue #249)', async () => {
      const childSessionManager = createChildSessionManagerStub();
      childSessionManager.createChildSession.mockRejectedValueOnce(new Error('adoption failed'));

      const client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => childSessionManager
      });
      (client as any).socket = {
        destroyed: false,
        write: vi.fn().mockReturnValue(true),
        end: vi.fn(),
        destroy: vi.fn()
      } as unknown as net.Socket;

      const startDebugging = (seq: number) => ({
        seq,
        type: 'request',
        command: 'startDebugging',
        arguments: { configuration: { __pendingTargetId: 'retry-me', type: 'pwa-node' } }
      } as DebugProtocol.Request);

      await (client as any).handleProtocolMessage(startDebugging(1));
      expect(childSessionManager.createChildSession).toHaveBeenCalledTimes(1);

      // js-debug re-sends startDebugging for the same pending target; the
      // failed adoption must not leave the target permanently deduped
      await (client as any).handleProtocolMessage(startDebugging(2));
      expect(childSessionManager.createChildSession).toHaveBeenCalledTimes(2);

      client.shutdown();
    });

    it('clears adoptedTargets on shutdown (issue #249 hygiene)', async () => {
      const childSessionManager = createChildSessionManagerStub();
      const client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => childSessionManager
      });
      (client as any).socket = {
        destroyed: false,
        write: vi.fn().mockReturnValue(true),
        end: vi.fn(),
        destroy: vi.fn()
      } as unknown as net.Socket;

      await (client as any).handleProtocolMessage({
        seq: 1,
        type: 'request',
        command: 'startDebugging',
        arguments: { configuration: { __pendingTargetId: 'stale-target', type: 'pwa-node' } }
      } as DebugProtocol.Request);
      expect((client as any).adoptedTargets.size).toBeGreaterThan(0);

      client.shutdown();

      expect((client as any).adoptedTargets.size).toBe(0);
    });

    it('logs child session creation errors without throwing', async () => {
      const childSessionManager = createChildSessionManagerStub();
      childSessionManager.createChildSession.mockRejectedValue(new Error('no child'));
      const behavior: DapClientBehavior = {
        handleReverseRequest: vi.fn().mockResolvedValue({
          handled: true,
          createChildSession: true,
          childConfig: { pendingId: 'child-err', parentConfig: {} }
        } as ReverseRequestResult)
      };

      const client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => childSessionManager
      });

      (client as any).dapBehavior = behavior;
      (client as any).socket = { destroyed: false, write: vi.fn().mockReturnValue(true) } as unknown as net.Socket;

      const request = {
        seq: 1,
        type: 'request',
        command: 'startDebugging',
        arguments: { configuration: { __pendingTargetId: 'child-err' } }
      } as DebugProtocol.Request;

      await expect((client as any).handleProtocolMessage(request)).resolves.toBeUndefined();

      expect(childSessionManager.createChildSession).toHaveBeenCalledWith({
        pendingId: 'child-err',
        parentConfig: {}
      });
      expect(behavior.handleReverseRequest).toHaveBeenCalled();
    });
  });

  describe('Request error handling and resilience', () => {
    it('rejects sendRequest when socket write fails and clears pending entry', async () => {
      const failingClient = new MinimalDapClient('localhost', 8787);
      const socket = {
        destroyed: false,
        end: vi.fn(),
        destroy: vi.fn(),
        write: vi.fn((_payload: string, cb?: (err?: Error | null) => void) => {
          cb?.(new Error('write failed'));
        })
      } as unknown as net.Socket;
      (failingClient as any).socket = socket;

      await expect(failingClient.sendRequest('threads', undefined, 50)).rejects.toThrow('write failed');
      expect(socket.write).toHaveBeenCalled();
      expect((failingClient as any).pendingRequests.size).toBe(0);

      failingClient.shutdown();
    });

    it('rejects sendRequest when socket is missing', async () => {
      const missingSocketClient = new MinimalDapClient('localhost', 8788);

      await expect(missingSocketClient.sendRequest('initialize')).rejects.toThrow('Socket not connected or destroyed');
      expect((missingSocketClient as any).pendingRequests.size).toBe(0);

      missingSocketClient.shutdown();
    });

    it('logs when writeMessage is invoked without an active socket', () => {
      const loggingClient = new MinimalDapClient('localhost', 8789);
      (loggingClient as any).socket = { destroyed: true } as net.Socket;

      const logger = loggerInstances.at(-1);
      expect(logger).toBeDefined();
      const errorSpy = vi.spyOn(logger as MockLoggerInstance, 'error');

      (loggingClient as any).writeMessage({
        type: 'event',
        seq: 1,
        event: 'terminated'
      } as DebugProtocol.Event);

      expect(errorSpy).toHaveBeenCalledWith(
        '[MinimalDapClient] Cannot write message, socket not connected/destroyed'
      );

      loggingClient.shutdown();
    });
  });

  // Helper: a socket that auto-responds with a success response for every
  // outgoing request, so `sendRequest` resolves without needing the test to
  // synthesize responses by hand.
  const echoSocket = (capturedRequests?: DebugProtocol.Request[]) => {
    const sock = {
      destroyed: false,
      end: vi.fn(),
      destroy: vi.fn(),
      write: vi.fn((raw: Buffer | string, cb?: (err?: Error | null) => void) => {
        cb?.(null);
        const [, body] = raw.toString('utf8').split('\r\n\r\n');
        const request = JSON.parse(body) as DebugProtocol.Request;
        capturedRequests?.push(request);
        setImmediate(() => {
          void (client as any).handleProtocolMessage({
            seq: request.seq,
            type: 'response',
            request_seq: request.seq,
            command: request.command,
            success: true
          } satisfies DebugProtocol.Response);
        });
        return true;
      })
    } as unknown as net.Socket;
    return sock;
  };

  describe('Adapter ID normalization on initialize', () => {
    it('mutates adapterID when policy provides a normalizer that changes it', async () => {
      const captured: DebugProtocol.Request[] = [];
      (client as any).socket = echoSocket(captured);
      (client as any).dapBehavior = {
        normalizeAdapterId: vi.fn((id: string) => `${id}-normalized`)
      };

      await client.sendRequest('initialize', { adapterID: 'python' });

      expect((client as any).dapBehavior.normalizeAdapterId).toHaveBeenCalledWith('python');
      expect(captured).toHaveLength(1);
      expect((captured[0].arguments as { adapterID: string }).adapterID).toBe('python-normalized');
    });

    it('passes original args through when normalizer throws', async () => {
      const captured: DebugProtocol.Request[] = [];
      (client as any).socket = echoSocket(captured);
      (client as any).dapBehavior = {
        normalizeAdapterId: vi.fn(() => {
          throw new Error('boom');
        })
      };

      await expect(
        client.sendRequest('initialize', { adapterID: 'python' })
      ).resolves.toBeDefined();

      expect(captured).toHaveLength(1);
      expect((captured[0].arguments as { adapterID: string }).adapterID).toBe('python');
    });

    it('does not invoke normalizer when adapterID is missing from args', async () => {
      const captured: DebugProtocol.Request[] = [];
      (client as any).socket = echoSocket(captured);
      const normalizer = vi.fn((id: string) => id);
      (client as any).dapBehavior = { normalizeAdapterId: normalizer };

      await client.sendRequest('initialize', { clientID: 'test' });

      expect(normalizer).not.toHaveBeenCalled();
      expect(captured).toHaveLength(1);
    });

    it('leaves args untouched when normalizer returns the same value', async () => {
      const captured: DebugProtocol.Request[] = [];
      (client as any).socket = echoSocket(captured);
      const normalizer = vi.fn((id: string) => id);
      (client as any).dapBehavior = { normalizeAdapterId: normalizer };

      await client.sendRequest('initialize', { adapterID: 'python' });

      expect(normalizer).toHaveBeenCalledWith('python');
      expect((captured[0].arguments as { adapterID: string }).adapterID).toBe('python');
    });
  });

  describe('Non-stackTrace child wait loop', () => {
    it('polls for an active child before dispatching a child-scoped non-stackTrace command', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.hasActiveChildren.mockReturnValue(true);

      const childResponse: DebugProtocol.Response = {
        seq: 99,
        type: 'response',
        request_seq: 1,
        command: 'evaluate',
        success: true
      };
      const childClient = {
        sendRequest: vi.fn().mockResolvedValue(childResponse)
      } as unknown as MinimalDapClient;

      let polls = 0;
      stubManager.getActiveChild.mockImplementation(() => {
        polls += 1;
        return polls >= 4 ? childClient : null;
      });

      const routedClient = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );
      (routedClient as any).socket = {
        destroyed: false,
        end: vi.fn(),
        destroy: vi.fn(),
        write: vi.fn()
      } as unknown as net.Socket;
      (routedClient as any).sleep = vi.fn().mockResolvedValue(undefined);

      const result = await routedClient.sendRequest<DebugProtocol.Response>('evaluate', { expression: '1' });

      expect((routedClient as any).sleep).toHaveBeenCalled();
      expect(childClient.sendRequest).toHaveBeenCalledWith('evaluate', { expression: '1' }, 30000);
      expect(result).toEqual(childResponse);
      // Parent socket must not have been written to: the routed call took over.
      expect((routedClient as any).socket.write).not.toHaveBeenCalled();

      routedClient.shutdown();
    });
  });

  describe('Child fallback behavior', () => {
    it('rejects continue instead of synthesizing success when child disconnects (#1474)', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.getChildTargetState.mockReturnValue('active');

      const childClient = {
        sendRequest: vi.fn().mockRejectedValue(new Error('DAP client disconnected'))
      } as unknown as MinimalDapClient;

      const routedClient = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );
      (routedClient as any).socket = {
        destroyed: false,
        end: vi.fn(),
        destroy: vi.fn(),
        write: vi.fn()
      } as unknown as net.Socket;
      (routedClient as any).activeChild = childClient;

      await expect(
        routedClient.sendRequest<DebugProtocol.Response>('continue', { threadId: 1 })
      ).rejects.toThrow(/ended or disconnected|no debug target/i);
      // Must not have fallen back to the parent socket either.
      expect((routedClient as any).socket.write).not.toHaveBeenCalled();

      routedClient.shutdown();
    });

    it('rejects next instead of falling through to parent socket when child disconnects (#1474)', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.getChildTargetState.mockReturnValue('active');

      const childClient = {
        sendRequest: vi.fn().mockRejectedValue(new Error('Socket not connected'))
      } as unknown as MinimalDapClient;

      const captured: DebugProtocol.Request[] = [];
      const routedClient = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );
      (routedClient as any).socket = {
        destroyed: false,
        end: vi.fn(),
        destroy: vi.fn(),
        write: vi.fn((raw: Buffer | string, cb?: (err?: Error | null) => void) => {
          cb?.(null);
          const [, body] = raw.toString('utf8').split('\r\n\r\n');
          const request = JSON.parse(body) as DebugProtocol.Request;
          captured.push(request);
          return true;
        })
      } as unknown as net.Socket;
      (routedClient as any).activeChild = childClient;

      await expect(
        routedClient.sendRequest<DebugProtocol.Response>('next', { threadId: 1 })
      ).rejects.toThrow(/ended or disconnected|no debug target/i);

      expect(childClient.sendRequest).toHaveBeenCalled();
      expect(captured).toHaveLength(0);

      routedClient.shutdown();
    });

    it('rethrows when the child rejects with an unrelated error', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.getChildTargetState.mockReturnValue('active');

      const childClient = {
        sendRequest: vi.fn().mockRejectedValue(new Error('adapter blew up'))
      } as unknown as MinimalDapClient;

      const routedClient = new MinimalDapClient(
        'localhost',
        5678,
        JsDebugAdapterPolicy,
        {
          childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
        }
      );
      (routedClient as any).socket = {
        destroyed: false,
        end: vi.fn(),
        destroy: vi.fn(),
        write: vi.fn()
      } as unknown as net.Socket;
      (routedClient as any).activeChild = childClient;

      await expect(
        routedClient.sendRequest('next', { threadId: 1 })
      ).rejects.toThrow('adapter blew up');

      routedClient.shutdown();
    });
  });

  describe('Trace file byte cap (issue #403)', () => {
    it('stops writing after the cap and records a single truncation marker', () => {
      vi.stubEnv('DAP_TRACE_FILE', 'trace.ndjson');
      const appended: string[] = [];
      const appendSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation((_path, data) => {
        appended.push(String(data));
      });
      try {
        const client = new MinimalDapClient('localhost', 5678, undefined, { traceMaxBytes: 150 });

        (client as any).appendTrace('out', { small: 'first' });   // fits under the cap
        (client as any).appendTrace('out', { small: 'second' });  // would exceed → marker
        (client as any).appendTrace('out', { small: 'third' });   // silently dropped

        expect(appended).toHaveLength(2);
        expect(appended[0]).toContain('"small":"first"');
        expect(appended[1]).toContain('truncated');
        expect(appended[1]).not.toContain('third');
      } finally {
        appendSpy.mockRestore();
        vi.unstubAllEnvs();
      }
    });
  });

  describe('Response logging carries the success flag (issue #519)', () => {
    it('logs success and request_seq on responses, errorMessage only on failures', async () => {
      const c = new MinimalDapClient('localhost', 5678);
      loggerInstances.forEach((l) => l.info.mockClear());

      await (c as any).handleProtocolMessage({
        seq: 10,
        type: 'response',
        request_seq: 7,
        command: 'pause',
        success: true
      } satisfies DebugProtocol.Response);
      await (c as any).handleProtocolMessage({
        seq: 11,
        type: 'response',
        request_seq: 8,
        command: 'evaluate',
        success: false,
        message: 'Request failed'
      } satisfies DebugProtocol.Response);

      const responseLogs = loggerInstances
        .flatMap((l) => l.info.mock.calls)
        .filter(([msg]) => typeof msg === 'string' && msg.includes('DAP message: response'));

      expect(responseLogs).toHaveLength(2);
      expect(responseLogs[0][1]).toMatchObject({ command: 'pause', success: true, request_seq: 7 });
      expect(responseLogs[0][1]).not.toHaveProperty('errorMessage');
      expect(responseLogs[1][1]).toMatchObject({
        command: 'evaluate',
        success: false,
        request_seq: 8,
        errorMessage: 'Request failed'
      });

      c.shutdown('test done');
    });

    it('logs body.error.format as errorMessage when the adapter sets no message (issue #663)', async () => {
      const c = new MinimalDapClient('localhost', 5678);
      loggerInstances.forEach((l) => l.info.mockClear());

      await (c as any).handleProtocolMessage({
        seq: 12,
        type: 'response',
        request_seq: 9,
        command: 'evaluate',
        success: false,
        body: { error: { id: 2013, format: 'Uncaught ReferenceError: httpSessions is not defined' } }
      } satisfies DebugProtocol.Response);

      const responseLog = loggerInstances
        .flatMap((l) => l.info.mock.calls)
        .find(([msg]) => typeof msg === 'string' && msg.includes('DAP message: response'));
      expect(responseLog?.[1]).toMatchObject({
        command: 'evaluate',
        success: false,
        request_seq: 9,
        errorMessage: 'Uncaught ReferenceError: httpSessions is not defined'
      });

      c.shutdown('test done');
    });
  });

  describe('Trace connection labels (issue #518)', () => {
    let appended: string[];
    let appendSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.stubEnv('DAP_TRACE_FILE', 'trace.ndjson');
      appended = [];
      appendSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation((_path, data) => {
        appended.push(String(data));
      });
    });

    afterEach(() => {
      appendSpy.mockRestore();
      vi.unstubAllEnvs();
    });

    it('stamps conn: parent by default and pins the record shape', () => {
      const client = new MinimalDapClient('localhost', 5678);

      (client as any).appendTrace('out', { x: 1 });

      expect(appended).toHaveLength(1);
      const record = JSON.parse(appended[0]);
      expect(record.conn).toBe('parent');
      expect(record.direction).toBe('out');
      expect(record.payload).toEqual({ x: 1 });
      expect(Object.keys(record).sort()).toEqual(['conn', 'direction', 'payload', 'ts']);
    });

    it('stamps a custom traceLabel on data records', () => {
      const client = new MinimalDapClient('localhost', 5678, undefined, {
        traceLabel: 'child:abc12345'
      });

      (client as any).appendTrace('in', { y: 2 });

      expect(appended).toHaveLength(1);
      expect(JSON.parse(appended[0]).conn).toBe('child:abc12345');
    });

    it('the truncation marker carries conn too', () => {
      const client = new MinimalDapClient('localhost', 5678, undefined, {
        traceMaxBytes: 170,
        traceLabel: 'release:abc12345'
      });

      (client as any).appendTrace('out', { small: 'first' });
      (client as any).appendTrace('out', { small: 'second' });

      expect(appended).toHaveLength(2);
      const marker = JSON.parse(appended[1]);
      expect(marker.truncated).toBe(true);
      expect(marker.conn).toBe('release:abc12345');
    });
  });

  describe('Trace file error handling', () => {
    it('swallows fs.appendFileSync errors so requests still complete', async () => {
      vi.stubEnv('DAP_TRACE_FILE', 'trace.ndjson');
      const appendSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
        throw new Error('disk full');
      });

      const traceClient = new MinimalDapClient('localhost', 5678);
      const captured: DebugProtocol.Request[] = [];
      const sock = {
        destroyed: false,
        end: vi.fn(),
        destroy: vi.fn(),
        write: vi.fn((raw: Buffer | string, cb?: (err?: Error | null) => void) => {
          cb?.(null);
          const [, body] = raw.toString('utf8').split('\r\n\r\n');
          const request = JSON.parse(body) as DebugProtocol.Request;
          captured.push(request);
          setImmediate(() => {
            void (traceClient as any).handleProtocolMessage({
              seq: request.seq,
              type: 'response',
              request_seq: request.seq,
              command: request.command,
              success: true
            } satisfies DebugProtocol.Response);
          });
          return true;
        })
      } as unknown as net.Socket;
      (traceClient as any).socket = sock;

      await expect(traceClient.sendRequest('threads')).resolves.toBeDefined();

      expect(appendSpy).toHaveBeenCalled();
      expect(captured).toHaveLength(1);

      appendSpy.mockRestore();
      traceClient.shutdown();
    });
  });

  describe('parent start intent (issues #124/#704/#730)', () => {
    let options: ChildSessionOptions;

    beforeEach(async () => {
      const manager = createChildSessionManagerStub();
      client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: opts => {
          options = opts;
          return manager;
        }
      });
      await client.connect();
      mockSocket.write.mockImplementation((frame: Buffer) => {
        const request = JSON.parse(frame.toString().split('\r\n\r\n')[1]) as DebugProtocol.Request;
        queueMicrotask(() => mockSocket.emit('data', createDapMessage({
          type: 'response', seq: 1, request_seq: request.seq,
          command: request.command, success: true
        })));
        return true;
      });
    });

    it('does not invent parent intent before a start request', () => {
      expect(options.getParentStart).toBeTypeOf('function');
      expect(options.getParentStart!()).toBeUndefined();
    });

    it('records launch intent without forwarding launch arguments', async () => {
      await client.sendRequest('launch', {
        stopOnEntry: false, program: '/app.js', cwd: '/app', env: { A: '1' }
      });
      expect(options.getParentStart!()).toEqual({ request: 'launch', stopOnEntry: false });
    });

    it('separates attach arguments from intent without mutating the sent configuration', async () => {
      const args = Object.freeze({
        request: 'attach', stopOnEntry: false, localRoot: '/app', sourceMaps: false,
        port: 9229, customAdapterOption: 'preserved'
      });
      await client.sendRequest('attach', args);
      // The snapshot is what the child session sends again, so it carries the
      // one key the proxy owns as the adapter was sent it (issue #1130).
      expect(options.getParentStart!()).toEqual({
        request: 'attach', stopOnEntry: false,
        attachArguments: { localRoot: '/app', sourceMaps: false, port: 9229, customAdapterOption: 'preserved', smartStep: false }
      });
      const sent = JSON.parse(mockSocket.write.mock.calls.at(-1)[0].toString().split('\r\n\r\n')[1]);
      // Everything the caller sent, plus the one key the proxy owns: the
      // adapter's own stepper is always off (issue #1130).
      expect(sent.arguments).toEqual({ ...args, smartStep: false });
    });

    it.each([
      ['asked for smartStep', { smartStep: true }],
      ['refused smartStep', { smartStep: false }],
      ['said nothing of smartStep', {}]
    ])("keeps the adapter's stepper off in what an attach's child session sends again, when the caller %s (issue #1130)", async (_case, asked) => {
      await client.sendRequest('attach', { request: 'attach', port: 9229, localRoot: '/app', ...asked });

      // The override is applied before the snapshot: the child's attach is
      // built from these arguments, and must not turn js-debug's stepper on.
      const start = options.getParentStart!();
      expect(start).toEqual({ request: 'attach', attachArguments: { port: 9229, localRoot: '/app', smartStep: false } });
      // What the policy makes of them for the target's own connection.
      const childStart = JsDebugAdapterPolicy.buildChildStartArgs(
        'target-1',
        { type: 'pwa-node', name: 'target', __pendingTargetId: 'target-1' },
        start?.request === 'attach' ? start.attachArguments : undefined
      );
      expect(childStart.command).toBe('attach');
      expect(childStart.args).toMatchObject({ __pendingTargetId: 'target-1', localRoot: '/app', smartStep: false });
    });

    it.each([
      ['launch', { request: 'launch', program: '/app/main.js', smartStep: true }, true],
      ['launch', { request: 'launch', program: '/app/main.js', smartStep: false }, false],
      ['attach', { request: 'attach', port: 9229, smartStep: true }, true],
      ['attach', { request: 'attach', port: 9229 }, false]
    ] as const)('reads the %s request\'s smartStep as the session\'s choice and keeps the adapter\'s stepper off (issue #1130)', async (command, start, chose) => {
      const manager = (client as unknown as { childSessionManager: ChildSessionManagerStub }).childSessionManager;
      manager.setStepThroughSkippedCode = vi.fn();
      const args = Object.freeze({ ...start });
      await client.sendRequest(command, args);
      // The session's choice goes to the proxy's stepper...
      expect(manager.setStepThroughSkippedCode).toHaveBeenCalledWith(chose);
      // ...and js-debug never gets its own stepper turned on, whatever was asked.
      const sent = JSON.parse(mockSocket.write.mock.calls.at(-1)[0].toString().split('\r\n\r\n')[1]);
      expect(sent.arguments.smartStep).toBe(false);
      expect(sent.arguments).toEqual({ ...start, smartStep: false });
    });

    it.each(['attach', 'launch'] as const)('ignores nonboolean entry intent for %s', async command => {
      await client.sendRequest(command, { stopOnEntry: 'false' });
      expect(options.getParentStart!()).not.toHaveProperty('stopOnEntry');
      expect(options.getParentStart!()).not.toHaveProperty('attachArguments.stopOnEntry');
    });

    it('replaces the parent snapshot on a subsequent start', async () => {
      await client.sendRequest('attach', { stopOnEntry: false, localRoot: '/old' });
      const previous = options.getParentStart!();
      await client.sendRequest('launch', { stopOnEntry: true });
      expect(options.getParentStart!()).toEqual({ request: 'launch', stopOnEntry: true });
      expect(previous).toEqual({ request: 'attach', stopOnEntry: false, attachArguments: { localRoot: '/old', smartStep: false } });
    });

    it('re-emits childCreated as child-adopted (issue #704)', () => {
      const manager = createChildSessionManagerStub();
      const c = new MinimalDapClient('localhost', 1234, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => manager
      });
      const adopted = vi.fn();
      c.on('child-adopted', adopted);
      manager.emit('childCreated', 'p1', { shutdown: vi.fn() });
      expect(adopted).toHaveBeenCalledWith('p1');
      c.shutdown();
    });

    it('emits target-connected once on reverse startDebugging even when child adoption fails before childCreated (issue #1464)', async () => {
      const manager = createChildSessionManagerStub();
      manager.createChildSession.mockRejectedValue(new Error('attach failed'));
      const c = new MinimalDapClient('localhost', 1234, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => manager
      });
      (c as any).socket = {
        destroyed: false,
        write: vi.fn().mockReturnValue(true),
        end: vi.fn(),
        destroy: vi.fn()
      } as unknown as net.Socket;

      const connected = vi.fn();
      const adopted = vi.fn();
      c.on('target-connected', connected);
      c.on('child-adopted', adopted);

      const startDebugging = (seq: number) => ({
        seq,
        type: 'request',
        command: 'startDebugging',
        arguments: { configuration: { __pendingTargetId: 'p1', type: 'pwa-node' } }
      } as DebugProtocol.Request);

      await (c as any).handleProtocolMessage(startDebugging(1));
      expect(connected).toHaveBeenCalledTimes(1);
      expect(connected).toHaveBeenCalledWith('p1');
      expect(adopted).not.toHaveBeenCalled();

      // A retried startDebugging after failed adoption must not emit target-connected a second time
      await (c as any).handleProtocolMessage(startDebugging(2));
      expect(connected).toHaveBeenCalledTimes(1);
      c.shutdown();
    });
  });

  describe('setFunctionBreakpoints interception (issue #295)', () => {
    it('routes setFunctionBreakpoints to the CDP bridge and never writes to any DAP socket', async () => {
      const stubManager = createChildSessionManagerStub();
      (stubManager as any).syncFunctionBreakpoints = vi.fn().mockResolvedValue({
        breakpoints: [{ id: 1_000_000, verified: true }]
      });
      const managed = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager
      });
      await managed.connect();
      mockSocket.write.mockClear();

      const resp = await managed.sendRequest('setFunctionBreakpoints', {
        breakpoints: [{ name: 'greet' }]
      });

      expect((stubManager as any).syncFunctionBreakpoints).toHaveBeenCalledWith([{ name: 'greet' }]);
      expect(resp.success).toBe(true);
      expect(resp.body).toEqual({ breakpoints: [{ id: 1_000_000, verified: true }] });
      expect(mockSocket.write).not.toHaveBeenCalled();
      managed.shutdown();
    });

    it('sends setFunctionBreakpoints to the wire for non-cdp policies', async () => {
      await client.connect();
      mockSocket.write.mockClear();
      const p = client.sendRequest('setFunctionBreakpoints', { breakpoints: [] }, 50).catch(() => undefined);
      expect(mockSocket.write).toHaveBeenCalled();
      await p;
    });
  });

  describe('Child-required command routing (issue #513)', () => {
    // An echo socket immediately answers whatever request is written to it —
    // proves a command reached the PARENT connection and keeps the test off
    // the 30s response timer
    const attachEchoSocket = (target: MinimalDapClient) => {
      const write = vi.fn((raw: Buffer | string, cb?: (err?: Error | null) => void) => {
        cb?.(null);
        queueMicrotask(() => {
          const [, body] = raw.toString('utf8').split('\r\n\r\n');
          const request = JSON.parse(body) as DebugProtocol.Request;
          void (target as any).handleProtocolMessage({
            seq: request.seq,
            type: 'response',
            request_seq: request.seq,
            command: request.command,
            success: true
          } satisfies DebugProtocol.Response);
        });
        return true;
      });
      (target as any).socket = { destroyed: false, write, end: vi.fn(), destroy: vi.fn() } as unknown as net.Socket;
      return write;
    };

    // Immediate timers collapse the child-await polling loops; tests whose
    // request reaches the parent socket keep real timers so the echoed
    // response beats the (real, 30s) response timeout
    const buildClient = (
      stubManager: ChildSessionManagerStub,
      policy = JsDebugAdapterPolicy,
      opts: { realTimers?: boolean } = {}
    ) =>
      new MinimalDapClient('localhost', 5678, policy, {
        childSessionManagerFactory: () => stubManager as unknown as ChildSessionManager,
        ...(opts.realTimers ? {} : { timers: immediateTimers })
      });

    it('dispatches pause to the active child session', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.getChildTargetState.mockReturnValue('active');
      const childResponse = { seq: 1, type: 'response', request_seq: 1, command: 'pause', success: true };
      const childClient = { sendRequest: vi.fn().mockResolvedValue(childResponse) } as unknown as MinimalDapClient;

      const routed = buildClient(stubManager);
      const write = attachEchoSocket(routed);
      (routed as any).activeChild = childClient;

      const result = await routed.sendRequest<DebugProtocol.Response>('pause', { threadId: 0 });

      expect((childClient as any).sendRequest).toHaveBeenCalledWith('pause', { threadId: 0 }, 30000);
      expect(result).toEqual(childResponse);
      expect(write).not.toHaveBeenCalled();
      routed.shutdown();
    });

    it('waits through an in-flight adoption and dispatches once adoption completes', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      const childResponse = { seq: 1, type: 'response', request_seq: 1, command: 'pause', success: true };
      const childClient = { sendRequest: vi.fn().mockResolvedValue(childResponse) } as unknown as MinimalDapClient;
      let stateCalls = 0;
      stubManager.getChildTargetState.mockImplementation(() => (++stateCalls >= 4 ? 'active' : 'adopting'));
      stubManager.getActiveChild.mockReturnValue(childClient);

      const routed = buildClient(stubManager);
      const write = attachEchoSocket(routed);
      // The activeChild reference is already set mid-adoption — the gate must
      // still hold the dispatch until the child is bound to its target
      (routed as any).activeChild = childClient;

      const result = await routed.sendRequest<DebugProtocol.Response>('pause', { threadId: 0 });

      expect((childClient as any).sendRequest).toHaveBeenCalled();
      expect(result).toEqual(childResponse);
      // The gate waited for adoption completion before dispatching
      expect(stateCalls).toBeGreaterThanOrEqual(4);
      expect(write).not.toHaveBeenCalled();
      routed.shutdown();
    });

    it('rejects pause with the no-target error instead of forwarding to the parent when no child ever appears', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.getChildTargetState.mockReturnValue('none');

      const routed = buildClient(stubManager);
      const write = attachEchoSocket(routed);

      await expect(routed.sendRequest('pause', { threadId: 0 })).rejects.toThrow(/no debug target/);
      // The parent connection must never carry the pause — js-debug's root
      // acks it as a silent no-op
      expect(write).not.toHaveBeenCalled();
      routed.shutdown();
    });

    it('rejects pause immediately with the re-attach hint once the adopted child has ended', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.getChildTargetState.mockReturnValue('ended');

      const routed = buildClient(stubManager);
      const write = attachEchoSocket(routed);

      await expect(routed.sendRequest('pause', { threadId: 0 })).rejects.toThrow(/ended or disconnected.*Re-attach/s);
      expect(stubManager.getActiveChild).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      routed.shutdown();
    });

    it('extends the wait when adoption starts during the grace window', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      // 'none' at gate entry and through most of the grace window, then an
      // adoption starts ('adopting') and completes ('active') during the
      // extended wait
      let stateCalls = 0;
      stubManager.getChildTargetState.mockImplementation(() => {
        stateCalls++;
        if (stateCalls <= 20) return 'none';
        if (stateCalls <= 24) return 'adopting';
        return 'active';
      });
      const childResponse = { seq: 1, type: 'response', request_seq: 1, command: 'pause', success: true };
      const childClient = { sendRequest: vi.fn().mockResolvedValue(childResponse) } as unknown as MinimalDapClient;
      stubManager.getActiveChild.mockReturnValue(childClient);

      const routed = buildClient(stubManager);
      const write = attachEchoSocket(routed);

      const result = await routed.sendRequest<DebugProtocol.Response>('pause', { threadId: 0 });

      expect(result).toEqual(childResponse);
      expect(write).not.toHaveBeenCalled();
      routed.shutdown();
    });

    it('still forwards pause to the parent for a policy without childRequiredCommands', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      const legacyPolicy = {
        ...JsDebugAdapterPolicy,
        getDapClientBehavior: () => ({
          ...JsDebugAdapterPolicy.getDapClientBehavior(),
          childRequiredCommands: undefined
        })
      } as typeof JsDebugAdapterPolicy;

      const routed = buildClient(stubManager, legacyPolicy, { realTimers: true });
      const write = attachEchoSocket(routed);

      const result = await routed.sendRequest<DebugProtocol.Response>('pause', { threadId: 0 });

      expect(result.success).toBe(true);
      expect(write).toHaveBeenCalled();
      routed.shutdown();
    });

    it('still lets threads fall through to the parent with no child (attach verify depends on it)', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);

      const routed = buildClient(stubManager, JsDebugAdapterPolicy, { realTimers: true });
      const write = attachEchoSocket(routed);

      const result = await routed.sendRequest<DebugProtocol.Response>('threads');

      expect(result.success).toBe(true);
      expect(write).toHaveBeenCalled();
      routed.shutdown();
    });

    it('rejects pause with the no-target error when the child dies mid-dispatch', async () => {
      const stubManager = createChildSessionManagerStub();
      stubManager.shouldRouteToChild.mockReturnValue(true);
      stubManager.getChildTargetState.mockReturnValue('active');
      const childClient = {
        sendRequest: vi.fn().mockRejectedValue(new Error('DAP client disconnected'))
      } as unknown as MinimalDapClient;

      const routed = buildClient(stubManager);
      const write = attachEchoSocket(routed);
      (routed as any).activeChild = childClient;

      await expect(routed.sendRequest('pause', { threadId: 0 })).rejects.toThrow(/no debug target|ended or disconnected/);
      expect(write).not.toHaveBeenCalled();
      routed.shutdown();
    });
  });

  /**
   * js-debug's own stepper is off for every session, and the proxy's serves
   * the steps of a session whose start request asked for `smartStep` (issue
   * #1130). This client owns three pieces of that: the start request's
   * `smartStep` (the session's choice, never the adapter's setting), the
   * order a child-routed request passes the stepper in, and the answer a
   * forked child's stepper takes the root's choice from.
   */
  describe('the proxy stepper (issue #1130)', () => {
    /** One adapter connection: it answers every request, and records it. */
    interface AdapterSocket {
      requests: DebugProtocol.Request[];
      /** An event, or a reverse request, from the adapter. */
      push(message: Record<string, unknown>): void;
    }

    /** The target's CDP socket, handed to the real child-session manager: every command is answered. */
    class FakeCdpClient extends EventEmitter {
      readonly sent: string[] = [];
      private open = false;

      async connect(): Promise<void> {
        this.open = true;
      }

      async send(method: string): Promise<unknown> {
        this.sent.push(method);
        return {};
      }

      isConnected(): boolean {
        return this.open;
      }

      dispose(): void {
        this.open = false;
      }

      /** V8 pauses in `f`, as CDP reports it. */
      paused(): void {
        this.emit('cdp-event', 'Debugger.paused', {
          reason: 'other',
          callFrames: [{ functionName: 'f', location: { scriptId: '1', lineNumber: 1, columnNumber: 0 } }]
        });
      }
    }

    /** A policy with js-debug's child sessions whose adapter does its own stepping. */
    const ownStepperPolicy: AdapterPolicy = {
      ...JsDebugAdapterPolicy,
      getDapClientBehavior: () => ({ ...JsDebugAdapterPolicy.getDapClientBehavior(), stepsThroughSkippedCode: undefined })
    };

    /** In connection order: the root's, then the program target's. */
    let adapterSockets: AdapterSocket[];
    /** Response bodies by command; anything else is answered with an empty body. */
    let answers: Record<string, unknown>;

    beforeEach(() => {
      adapterSockets = [];
      answers = {};
      vi.mocked(net.createConnection).mockImplementation((_target: unknown, callback?: () => void) => {
        const socket = createMockSocket();
        const requests: DebugProtocol.Request[] = [];
        const push = (message: Record<string, unknown>): void => {
          socket.emit('data', createDapMessage({ seq: 0, ...message }));
        };
        socket.write.mockImplementation((frame: Buffer | string, cb?: (err?: Error | null) => void) => {
          cb?.(null);
          const message = JSON.parse(frame.toString().split('\r\n\r\n')[1]) as DebugProtocol.ProtocolMessage;
          if (message.type === 'request') {
            const request = message as DebugProtocol.Request;
            requests.push(request);
            queueMicrotask(() => {
              push({ type: 'response', request_seq: request.seq, command: request.command, success: true, body: answers[request.command] ?? {} });
              // js-debug announces `initialized` after initialize, and again after a target's attach.
              if (request.command === 'initialize' || request.command === 'attach') {
                push({ type: 'event', event: 'initialized' });
              }
            });
          }
          return true;
        });
        adapterSockets.push({ requests, push });
        if (callback) {
          setImmediate(callback);
        }
        return socket;
      });
    });

    it.each<[string, AdapterPolicy | undefined]>([
      ['has child sessions but an adapter that does its own stepping', ownStepperPolicy],
      ['has no child sessions', undefined]
    ])('leaves the start request as the caller sent it for a policy that %s', async (_case, policy) => {
      client = new MinimalDapClient('localhost', 5678, policy);
      await client.connect();

      await client.sendRequest('launch', { request: 'launch', program: '/app/main.js', smartStep: true });
      await client.sendRequest('attach', { request: 'attach', port: 9229, smartStep: true });

      // smartStep is that adapter's own setting: nothing is forced off, and
      // there is no proxy stepper whose choice could be asked for.
      expect(adapterSockets[0].requests.map((request) => request.arguments)).toEqual([
        { request: 'launch', program: '/app/main.js', smartStep: true },
        { request: 'attach', port: 9229, smartStep: true }
      ]);
      expect(client.stepsThroughSkippedCode()).toBeUndefined();
    });

    it("answers the session's choice as its start request left it, a launch's or an attach's", async () => {
      // The real child-session manager and its stepper answer.
      client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy);
      await client.connect();
      // Before any start request: a stepper, not yet asked for.
      expect(client.stepsThroughSkippedCode()).toBe(false);

      await client.sendRequest('launch', { request: 'launch', program: '/app/main.js', smartStep: true });
      expect(client.stepsThroughSkippedCode()).toBe(true);

      await client.sendRequest('attach', { request: 'attach', port: 9229 });
      expect(client.stepsThroughSkippedCode()).toBe(false);

      await client.sendRequest('attach', { request: 'attach', port: 9229, smartStep: true });
      expect(client.stepsThroughSkippedCode()).toBe(true);
      // js-debug's own stepper was never turned on.
      expect(adapterSockets[0].requests.map((request) => (request.arguments as { smartStep?: unknown }).smartStep)).toEqual([false, false, false]);
    });

    it('keeps js-debug\'s stepper off on a child-safe connection (a forked child) with no ChildSessionManager', async () => {
      // Forked child connections run createChildSafePolicy(JsDebugAdapterPolicy):
      // stepsThroughSkippedCode is true, supportsReverseStartDebugging is false
      // (no ChildSessionManager). An attach root's config still carries smartStep: true.
      client = new MinimalDapClient('localhost', 5678, createChildSafePolicy(JsDebugAdapterPolicy));
      await client.connect();
      expect(client.stepsThroughSkippedCode()).toBeUndefined();

      await client.sendRequest('attach', {
        type: 'pwa-node', request: 'attach', __pendingTargetId: 'fork-1', continueOnAttach: true, smartStep: true
      });
      await client.sendRequest('attach', {
        type: 'pwa-node', request: 'attach', __pendingTargetId: 'fork-2', continueOnAttach: true
      });

      expect(adapterSockets[0].requests.map((request) => request.arguments)).toEqual([
        { type: 'pwa-node', request: 'attach', __pendingTargetId: 'fork-1', continueOnAttach: true, smartStep: false },
        { type: 'pwa-node', request: 'attach', __pendingTargetId: 'fork-2', continueOnAttach: true, smartStep: false }
      ]);
    });

    describe('a request routed to the child session', () => {
      /** A client whose child session is `childClient`; `parentWrite` is its own (the parent's) socket. */
      const routedTo = (stubManager: ChildSessionManagerStub, childClient: MinimalDapClient): { routed: MinimalDapClient; parentWrite: Mock } => {
        const routed = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
          childSessionManagerFactory: () => stubManager
        });
        const parentWrite = vi.fn();
        const internals = routed as unknown as { socket: net.Socket; activeChild: MinimalDapClient | null };
        internals.socket = { destroyed: false, write: parentWrite, end: vi.fn(), destroy: vi.fn() } as unknown as net.Socket;
        internals.activeChild = childClient;
        return { routed, parentWrite };
      };

      it('is offered to the proxy stepper first: a step it serves never reaches the child session', async () => {
        const stubManager = createChildSessionManagerStub();
        stubManager.shouldRouteToChild.mockReturnValue(true);
        stubManager.getChildTargetState.mockReturnValue('active');
        const served: DebugProtocol.Response = { type: 'response', seq: 0, request_seq: -1, command: 'next', success: true, body: {} };
        stubManager.stepRequest.mockReturnValue(Promise.resolve(served));
        const childClient = { sendRequest: vi.fn().mockResolvedValue({ success: true }) } as unknown as MinimalDapClient;
        const { routed, parentWrite } = routedTo(stubManager, childClient);

        const result = await routed.sendRequest<DebugProtocol.Response>('next', { threadId: 1 });

        expect(stubManager.stepRequest).toHaveBeenCalledExactlyOnceWith('next', { threadId: 1 });
        expect(result).toBe(served);
        expect(childClient.sendRequest).not.toHaveBeenCalled();
        // Its own step ends nothing: no request-before hook, nothing on the parent socket.
        expect(stubManager.beforeChildRequest).not.toHaveBeenCalled();
        expect(parentWrite).not.toHaveBeenCalled();
        routed.shutdown();
      });

      it('that the stepper does not serve passes it before it goes out, and waits for it', async () => {
        const stubManager = createChildSessionManagerStub();
        stubManager.shouldRouteToChild.mockReturnValue(true);
        stubManager.getChildTargetState.mockReturnValue('active');
        let stepGivenUp!: () => void;
        stubManager.beforeChildRequest.mockImplementation(() => new Promise<void>((resolve) => { stepGivenUp = resolve; }));
        const childResponse = { seq: 1, type: 'response', request_seq: 1, command: 'continue', success: true };
        const childClient = { sendRequest: vi.fn().mockResolvedValue(childResponse) } as unknown as MinimalDapClient;
        const { routed } = routedTo(stubManager, childClient);

        const sending = routed.sendRequest<DebugProtocol.Response>('continue', { threadId: 1 });
        await new Promise((resolve) => setImmediate(resolve));

        // The stepper was asked whether it serves the request, said no, and
        // is given the request to end a step in flight: nothing is sent yet.
        expect(stubManager.stepRequest).toHaveBeenCalledExactlyOnceWith('continue', { threadId: 1 });
        expect(stubManager.beforeChildRequest).toHaveBeenCalledExactlyOnceWith('continue');
        expect(childClient.sendRequest).not.toHaveBeenCalled();

        stepGivenUp();
        await expect(sending).resolves.toBe(childResponse);
        expect(childClient.sendRequest).toHaveBeenCalledExactlyOnceWith('continue', { threadId: 1 }, 30000);
        routed.shutdown();
      });

      it('re-checks socket/shutdown state after awaiting beforeRelease on a detaching disconnect (#1212)', async () => {
        const stubManager = createChildSessionManagerStub();
        let finishRelease!: () => void;
        (stubManager as unknown as { beforeRelease: Mock }).beforeRelease = vi.fn(
          () => new Promise<void>((resolve) => { finishRelease = resolve; })
        );
        const childClient = { sendRequest: vi.fn() } as unknown as MinimalDapClient;
        const { routed, parentWrite } = routedTo(stubManager, childClient);

        const disconnecting = routed.sendRequest('disconnect', { terminateDebuggee: false });
        await new Promise((resolve) => setImmediate(resolve));
        routed.shutdown();
        finishRelease();

        await expect(disconnecting).rejects.toThrow(/Socket not connected or destroyed|Client is disconnecting or disconnected/);
        expect(parentWrite).not.toHaveBeenCalled();
      });
    });

    it('end to end with the real child-session manager and stepper: an attach that asked for smartStep', async () => {
      const cdp = new FakeCdpClient();
      answers.requestCDPProxy = { host: '127.0.0.1', port: 9333, path: '/cdp-of-the-target' };
      client = new MinimalDapClient('localhost', 5678, JsDebugAdapterPolicy, {
        childSessionManagerFactory: (opts) => new ChildSessionManager({ ...opts, cdpClientFactory: () => cdp as unknown as CdpProxyClient })
      });
      const stops: unknown[] = [];
      client.on('stopped', (body: unknown) => stops.push(body));
      const adopted = new Promise<void>((resolve) => client.once('child-adopted', () => resolve()));
      await client.connect();

      await client.sendRequest('attach', { type: 'pwa-node', request: 'attach', port: 9229, localRoot: '/app', smartStep: true });

      // The session chose to step through skipped code; js-debug's stepper stays off.
      expect(client.stepsThroughSkippedCode()).toBe(true);
      expect(adapterSockets[0].requests.at(-1)?.arguments).toEqual({ type: 'pwa-node', request: 'attach', port: 9229, localRoot: '/app', smartStep: false });

      // js-debug reports the target; the manager adopts it on a connection of its own.
      adapterSockets[0].push({
        seq: 90, type: 'request', command: 'startDebugging',
        arguments: { request: 'attach', configuration: { type: 'pwa-node', name: 'target', __pendingTargetId: 'target-1' } }
      });
      await adopted;
      await vi.waitFor(() => expect(cdp.sent).toContain('Debugger.enable'));
      const target = adapterSockets[1];

      // The target's attach repeats the root's arguments, and must not turn
      // js-debug's stepper back on.
      expect(target.requests.find((request) => request.command === 'attach')?.arguments).toMatchObject({
        request: 'attach', __pendingTargetId: 'target-1', localRoot: '/app', smartStep: false
      });

      // A step: served over the CDP socket, never sent to js-debug.
      cdp.paused();
      const stepped = await client.sendRequest<DebugProtocol.Response>('next', { threadId: 1 });
      expect(stepped).toMatchObject({ command: 'next', success: true });
      expect(cdp.sent).toContain('Debugger.stepOver');
      expect(target.requests.map((request) => request.command)).not.toContain('next');

      // V8 is still at this pause when the competing request arrives.
      cdp.emit('cdp-event', 'Debugger.resumed', {});
      cdp.paused();
      target.push({ type: 'event', event: 'stopped', body: { reason: 'pause', threadId: 1 } });
      await client.flushChildEvents();
      expect(stops).toEqual([]);

      // The worker captures the last stop number at write time.
      const atWrite: unknown[] = [];
      await client.sendRequest('continue', { threadId: 1 }, undefined, () => atWrite.push(...stops));
      expect(atWrite).toEqual([{ reason: 'pause', threadId: 1 }]);
      expect(target.requests.at(-1)).toMatchObject({ command: 'continue', arguments: { threadId: 1 } });
      target.push({ type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] } });
      await vi.waitFor(() => expect(stops).toEqual([
        { reason: 'pause', threadId: 1 },
        { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] }
      ]));
    });
  });

});
