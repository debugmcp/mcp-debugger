/**
 * ChildConnections (the session tree, issue #1081): the worker-side holder of
 * the children an adapter reports. A report is held unanswered while the parent
 * process decides; releasing answers it `success: false` (debugpy then unblocks
 * the child itself); a report nobody answers is released by a safety timer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { ChildConnections, type ChildAdoptionDeps } from '../../src/proxy/child-connections.js';
import type { CdpProxyClient } from '../../src/proxy/cdp-proxy-client.js';
import type { IDapClientFactory, StatusMessage } from '../../src/proxy/dap-proxy-interfaces.js';
import { createMockDapClient } from '../test-utils/mocks/dap-client.js';
import { JS_LOGPOINT_BINDING, JsDebugAdapterPolicy, PythonAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { ErrorMessages } from '../../src/utils/error-messages.js';
import { DapResponseError } from '../../src/proxy/dap-response-error.js';
import { EndingLatch } from '../../src/proxy/ending-latch.js';
import { TreeEndScheduler } from '../../src/proxy/tree-end-scheduler.js';

const configuration = { type: 'python', name: 'Subprocess 37012', subProcessId: 37012, connect: { host: '127.0.0.1', port: 5678 } };
const report = { targetId: '37012', name: 'Subprocess 37012', configuration };

function startDebugging(seq: number): DebugProtocol.Request {
  return { seq, type: 'request', command: 'startDebugging', arguments: { request: 'attach', configuration } };
}

describe('ChildConnections: holding and releasing a reported child', () => {
  const sent: StatusMessage[] = [];
  const logger = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  let connections: ChildConnections;
  let root: ReturnType<typeof createMockDapClient>;

  beforeEach(() => {
    vi.useFakeTimers();
    sent.length = 0;
    root = createMockDapClient();
    connections = new ChildConnections({
      messageSender: { send: (message: unknown) => { sent.push(message as StatusMessage); } },
      logger
    });
    connections.attach(root, 'py-root');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports a held child to the parent process, stamped with the reporting connection', () => {
    root.emit('child-report', { request: startDebugging(7), report });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'status',
      status: 'child_reported',
      sessionId: 'py-root',
      targetId: '37012',
      name: 'Subprocess 37012',
      configuration
    });
    expect(typeof sent[0].reportId).toBe('string');
    expect(root.respondToReverseRequest).not.toHaveBeenCalled();
  });

  it('does not confirm a debugpy release when the rejection write returns no result', async () => {
    root.respondToReverseRequest.mockReturnValueOnce(undefined);
    root.emit('child-report', { request: startDebugging(7), report });

    expect(await connections.releaseWithConfirmation(sent[0].reportId as string, 'cap')).toEqual({ held: true, released: false });
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(startDebugging(7), {}, false, 'cap');
  });

  it('release answers the held request success:false once', () => {
    root.emit('child-report', { request: startDebugging(7), report });
    const reportId = sent[0].reportId as string;

    expect(connections.release(reportId, 'over the child cap')).toBe(true);
    expect(connections.release(reportId, 'again')).toBe(false);

    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(1);
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(
      expect.objectContaining({ seq: 7, command: 'startDebugging' }),
      {},
      false,
      'over the child cap'
    );
  });

  it('releases a report nobody answered when the safety timer fires', () => {
    root.emit('child-report', { request: startDebugging(7), report });

    vi.advanceTimersByTime(29_999);
    expect(root.respondToReverseRequest).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(
      expect.objectContaining({ seq: 7 }),
      {},
      false,
      expect.stringContaining('no answer')
    );
  });

  it('releaseAllHeld releases every held report', () => {
    root.emit('child-report', { request: startDebugging(7), report });
    root.emit('child-report', { request: startDebugging(8), report: { ...report, targetId: '37013', name: 'Subprocess 37013' } });

    connections.releaseAllHeld('worker shutdown');

    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(2);
    expect(root.respondToReverseRequest).toHaveBeenNthCalledWith(1, expect.objectContaining({ seq: 7 }), {}, false, 'worker shutdown');
    expect(root.respondToReverseRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({ seq: 8 }), {}, false, 'worker shutdown');
    expect(connections.release(sent[0].reportId as string, 'again')).toBe(false);
  });

  it('knows no child connection before any adoption', () => {
    expect(connections.has('py-root')).toBe(false);
    expect(connections.has('child-1')).toBe(false);
    expect(connections.liveCount()).toBe(0);
  });
});

describe('ChildConnections: adopting a reported child', () => {
  const sent: Array<Record<string, unknown>> = [];
  const logger = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  let root: ReturnType<typeof createMockDapClient>;
  let childClient: ReturnType<typeof createMockDapClient>;
  let calls: string[];
  let resolveAttach: () => void;
  let rejectAttach: (error: Error) => void;
  let connectionManager: {
    initializeSession: ReturnType<typeof vi.fn>;
    sendAttachRequest: ReturnType<typeof vi.fn>;
    setExceptionBreakpoints: ReturnType<typeof vi.fn>;
    setBreakpoints: ReturnType<typeof vi.fn>;
    sendConfigurationDone: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  };
  let dapClientFactory: { create: ReturnType<typeof vi.fn> };
  let connections: ChildConnections;
  let adoptionDeps: ChildAdoptionDeps;

  const sentOf = (type: string, extra: (m: Record<string, unknown>) => boolean = () => true) =>
    sent.filter((m) => m.type === type && extra(m));

  beforeEach(() => {
    sent.length = 0;
    calls = [];
    root = createMockDapClient();
    childClient = createMockDapClient();
    dapClientFactory = { create: vi.fn().mockReturnValue(childClient) };
    connectionManager = {
      initializeSession: vi.fn(async () => {
        calls.push('initialize');
        return { supportsConfigurationDoneRequest: true };
      }),
      sendAttachRequest: vi.fn(() => {
        calls.push('attach');
        return new Promise<void>((resolve, reject) => {
          resolveAttach = resolve;
          rejectAttach = reject;
        });
      }),
      setExceptionBreakpoints: vi.fn(async () => {
        calls.push('setExceptionBreakpoints');
        return { body: {} };
      }),
      setBreakpoints: vi.fn(async (_client: unknown, file: string) => {
        calls.push(`setBreakpoints:${file.split(/[\\/]/).pop()}`);
        return { body: { breakpoints: [{ verified: true, id: 3, line: 7 }] } };
      }),
      sendConfigurationDone: vi.fn(async () => {
        calls.push('configurationDone');
        // debugpy answers the attach only after configurationDone.
        resolveAttach();
      }),
      disconnect: vi.fn(async () => {
        calls.push('disconnect');
      })
    };
    adoptionDeps = {
        dapClientFactory: dapClientFactory as unknown as IDapClientFactory,
        connectionManager: connectionManager as unknown as ChildAdoptionDeps['connectionManager'],
        policy: PythonAdapterPolicy,
        host: '127.0.0.1',
        port: 5678,
        adapterId: 'python',
        breakOnExceptions: 'uncaught'
      };
    connections = new ChildConnections({
      messageSender: { send: (message: unknown) => { sent.push(message as Record<string, unknown>); } },
      logger,
      adoption: adoptionDeps
    });
    connections.attach(root, 'py-root');
  });

  function reportAChild(seq = 7): string {
    root.emit('child-report', { request: startDebugging(seq), report });
    const status = sentOf('status', (m) => m.status === 'child_reported').at(-1)!;
    return status.reportId as string;
  }

  /** Start an adoption and let its initialize and attach go out. */
  async function startAdoption(childId = 'child-1') {
    const reportId = reportAChild();
    const adopting = connections.adopt(childId, { reportId, breakpoints: [{ file: '/w/child.py', line: 7 }] });
    await new Promise((resolve) => setImmediate(resolve));
    return { reportId, adopting };
  }

  async function adopted(childId = 'child-1') {
    const started = await startAdoption(childId);
    childClient.emit('initialized');
    const result = await started.adopting;
    return { ...started, result };
  }

  it("opens a labelled connection and runs debugpy's order: initialize, attach, initialized, breakpoints, configurationDone", async () => {
    const { adopting } = await startAdoption();

    expect(dapClientFactory.create).toHaveBeenCalledWith('127.0.0.1', 5678, PythonAdapterPolicy, { traceLabel: 'child:child-1' });
    expect(childClient.connect).toHaveBeenCalledTimes(1);
    expect(connectionManager.initializeSession).toHaveBeenCalledWith(childClient, 'child-1', 'python');
    expect(connectionManager.sendAttachRequest).toHaveBeenCalledWith(childClient, { ...configuration, redirectOutput: true });
    // The attach is out and the handshake waits for initialized: nothing else yet.
    expect(calls).toEqual(['initialize', 'attach']);

    childClient.emit('initialized');
    const result = await adopting;

    expect(calls).toEqual(['initialize', 'attach', 'setExceptionBreakpoints', 'setBreakpoints:child.py', 'configurationDone']);
    expect(connectionManager.setExceptionBreakpoints).toHaveBeenCalledWith(childClient, ['uncaught']);
    expect(result).toEqual({ sessionId: 'child-1', capabilities: { supportsConfigurationDoneRequest: true } });
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 7 }), {}, true, undefined);
    expect(connections.has('child-1')).toBe(true);
    expect(connections.liveCount()).toBe(1);
  });

  it("echoes the child's breakpoint answers as breakpoints_synced on the child's session", async () => {
    await adopted();

    const synced = sentOf('status', (m) => m.status === 'breakpoints_synced');
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({
      sessionId: 'child-1',
      breakpoints: [{ file: '/w/child.py', line: 7, verified: true, adapterId: 3, boundLine: 7 }]
    });
  });

  it("forwards the child connection's events tagged with the child's session", async () => {
    await adopted();

    childClient.emit('stopped', { threadId: 1, reason: 'breakpoint' });
    childClient.emit('output', { category: 'stdout', output: 'child start\n' });

    expect(sentOf('dapEvent')).toEqual([
      expect.objectContaining({ sessionId: 'child-1', event: 'stopped', body: { threadId: 1, reason: 'breakpoint' } }),
      expect.objectContaining({ sessionId: 'child-1', event: 'output', body: { category: 'stdout', output: 'child start\n' } })
    ]);
  });

  it('a child connection that closes after terminated reports an expected close and leaves the map', async () => {
    const onEmpty = vi.fn();
    connections.on('empty', onEmpty);
    await adopted();

    childClient.emit('terminated', {});
    childClient.emit('close');

    expect(sentOf('dapEvent', (m) => m.event === 'terminated')).toHaveLength(1);
    expect(sentOf('status', (m) => m.status === 'dap_connection_closed')).toEqual([
      expect.objectContaining({ sessionId: 'child-1', expected: true })
    ]);
    expect(connections.has('child-1')).toBe(false);
    expect(connections.liveCount()).toBe(0);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it('a child that reports exited alone has an expected socket close', async () => {
    await adopted();
    childClient.emit('exited', { exitCode: 0 });
    childClient.emit('close');
    expect(sentOf('status', m => m.status === 'dap_connection_closed')).toEqual([
      expect.objectContaining({ sessionId: 'child-1', expected: true })
    ]);
  });

  it('a child connection that drops before terminated reports an unexpected close', async () => {
    await adopted();

    childClient.emit('close');

    expect(sentOf('status', (m) => m.status === 'dap_connection_closed')).toEqual([
      expect.objectContaining({ sessionId: 'child-1', expected: false })
    ]);
  });

  it('a refused attach releases the held request, shuts the connection and rejects the adoption', async () => {
    const { adopting } = await startAdoption();

    rejectAttach(new Error('attach refused'));
    await expect(adopting).rejects.toThrow('attach refused');

    expect(root.respondToReverseRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 7 }), {}, false, expect.stringContaining('attach refused'));
    expect(childClient.shutdown).toHaveBeenCalled();
    expect(connections.has('child-1')).toBe(false);
  });

  it('close disconnects the child with the requested terminateDebuggee and forgets it', async () => {
    const onEmpty = vi.fn();
    connections.on('empty', onEmpty);
    await adopted();

    await expect(connections.close('child-1', { terminateDebuggee: true })).resolves.toMatchObject({ closed: true });

    expect(connectionManager.disconnect).toHaveBeenCalledWith(childClient, true);
    expect(childClient.shutdown).toHaveBeenCalled();
    expect(connections.has('child-1')).toBe(false);
    expect(onEmpty).toHaveBeenCalledTimes(1);
    await expect(connections.close('child-1', { terminateDebuggee: true })).resolves.toEqual({ closed: false });
  });

  it('a reentrant close joins the pending detach and preserves its failure', async () => {
    await adopted();
    let joined: ReturnType<ChildConnections['close']> | undefined;
    connectionManager.disconnect.mockImplementationOnce(() => {
      joined = connections.close('child-1', { terminateDebuggee: true });
      throw new Error('socket unavailable');
    });
    const closing = connections.close('child-1', { terminateDebuggee: false });
    expect(connections.clientOf('child-1')).toBeUndefined();
    expect(await closing).toMatchObject({
      closed: true, disconnect: {
        connection: 'child', kind: 'detach', written: false, outcome: 'not-sent', message: 'socket unavailable'
      }
    });
    expect(joined).toBe(closing);
    expect(connectionManager.disconnect).toHaveBeenCalledTimes(1);
  });

  it('closeAll disconnects every child connection without terminating them', async () => {
    await adopted('child-1');
    const second = createMockDapClient();
    dapClientFactory.create.mockReturnValueOnce(second);
    const reportId = reportAChild(8);
    const adopting = connections.adopt('child-2', { reportId, breakpoints: [] });
    await new Promise((resolve) => setImmediate(resolve));
    second.emit('initialized');
    await adopting;
    expect(connections.liveCount()).toBe(2);

    await connections.closeAll('worker shutdown');

    expect(connectionManager.disconnect).toHaveBeenCalledTimes(2);
    expect(connectionManager.disconnect).toHaveBeenCalledWith(childClient, false);
    expect(connectionManager.disconnect).toHaveBeenCalledWith(second, false);
    expect(connections.liveCount()).toBe(0);
  });

  it("a grandchild reported on the child's connection is stamped with the child's session", async () => {
    await adopted();

    childClient.emit('child-report', { request: startDebugging(9), report: { ...report, targetId: '37013', name: 'Subprocess 37013' } });

    expect(sentOf('status', (m) => m.status === 'child_reported').at(-1)).toMatchObject({
      sessionId: 'child-1',
      targetId: '37013',
      name: 'Subprocess 37013'
    });
  });

  it('reserves a connecting child and cancels it when close races with connect', async () => {
    let connected!: () => void;
    childClient.connect.mockImplementation(() => new Promise<void>((resolve) => { connected = resolve; }));
    const adopting = connections.adopt('child-1', { reportId: reportAChild() });
    const rejected = expect(adopting).rejects.toThrow('closed during adoption');
    expect(connections.liveCount()).toBe(1);
    expect(connections.clientOf('child-1')).toBe(childClient);

    await connections.close('child-1', { terminateDebuggee: true });
    await rejected;
    connected();
    await new Promise((resolve) => setImmediate(resolve));

    expect(connectionManager.initializeSession).not.toHaveBeenCalled();
    expect(connections.liveCount()).toBe(0);
    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(1);
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(startDebugging(7), {}, false, expect.any(String));
  });

  it('cancels a handshake waiting for initialized without waiting for its timeout', async () => {
    const { adopting } = await startAdoption();
    const rejected = expect(adopting).rejects.toThrow('closed during adoption');
    await connections.closeAll('shutdown');
    await rejected;
    childClient.emit('initialized');
    expect(connectionManager.sendConfigurationDone).not.toHaveBeenCalled();
    expect(childClient.listenerCount('initialized')).toBe(0);
    expect(connections.liveCount()).toBe(0);
  });

  it('rejects a duplicate session while its first connection is still opening', async () => {
    childClient.connect.mockImplementation(() => new Promise<void>(() => {}));
    const adopting = connections.adopt('child-1', { reportId: reportAChild() });
    const rejected = expect(adopting).rejects.toThrow('closed during adoption');
    const secondReport = reportAChild(8);
    await expect(connections.adopt('child-1', { reportId: secondReport })).rejects.toThrow('already has a connection');
    expect(connections.release(secondReport, 'duplicate')).toBe(true);
    await connections.closeAll('shutdown');
    await rejected;
  });

  it('releases the report if the client factory throws', async () => {
    dapClientFactory.create.mockImplementation(() => { throw new Error('factory failed'); });
    await expect(connections.adopt('child-1', { reportId: reportAChild() })).rejects.toThrow('factory failed');
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(startDebugging(7), {}, false, expect.stringContaining('factory failed'));
    expect(connections.liveCount()).toBe(0);
  });

  it('signals empty after the last pending adoption fails, allowing deferred worker shutdown', async () => {
    const empty = vi.fn();
    connections.on('empty', empty);
    const { adopting } = await startAdoption();
    rejectAttach(new Error('attach failed'));
    await expect(adopting).rejects.toThrow('attach failed');
    expect(empty).toHaveBeenCalledTimes(1);
    expect(connections.liveCount()).toBe(0);
  });

  it('cancels adoption when its socket closes and reports an unexpected close', async () => {
    const { adopting } = await startAdoption();
    const rejected = expect(adopting).rejects.toThrow('connection closed during adoption');
    childClient.emit('close');
    await rejected;
    expect(sentOf('status', (m) => m.status === 'dap_connection_closed')).toEqual([
      expect.objectContaining({ sessionId: 'child-1', expected: false })
    ]);
    expect(connections.liveCount()).toBe(0);
  });

  it('releases a timed-out handshake and removes its initialized listener', async () => {
    adoptionDeps.initializedTimeoutMs = 1;
    await expect(connections.adopt('child-1', { reportId: reportAChild() })).rejects.toThrow('Timeout waiting for initialized');
    expect(childClient.listenerCount('initialized')).toBe(0);
    expect(childClient.shutdown).toHaveBeenCalled();
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(startDebugging(7), {}, false, expect.stringContaining('Timeout'));
  });

  it('rejects unknown reports and adapters without an adoption contract', async () => {
    await expect(connections.adopt('child-1', { reportId: 'missing' })).rejects.toThrow('unknown or already answered');
    const unsupported = new ChildConnections({ messageSender: { send: vi.fn() }, logger });
    await expect(unsupported.adopt('child-1', { reportId: 'missing' })).rejects.toThrow('reports no child processes');
  });

  it('rejects new reports and adoptions after shutdown and releases held reports', async () => {
    reportAChild();
    await connections.closeAll('shutdown');
    root.emit('child-report', { request: startDebugging(8), report });
    await expect(connections.adopt('child-1', { reportId: 'missing' })).rejects.toThrow('shutting down');
    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(2);
    expect(sentOf('status', (m) => m.status === 'child_reported')).toHaveLength(1);
  });

  it('forwards errors as child errors, preserving both Error and non-Error messages', async () => {
    await adopted();
    childClient.emit('error', new Error('socket failed'));
    childClient.emit('error', 'adapter failed');
    expect(sentOf('error')).toEqual([
      { type: 'error', sessionId: 'child-1', message: 'socket failed' },
      { type: 'error', sessionId: 'child-1', message: 'adapter failed' }
    ]);
  });

  it.each(['none', undefined] as const)('does not install exception filters when mode is %s', async (mode) => {
    adoptionDeps.breakOnExceptions = mode;
    await adopted();
    expect(connectionManager.setExceptionBreakpoints).not.toHaveBeenCalled();
  });

  it('continues the handshake when exception breakpoint installation fails', async () => {
    connectionManager.setExceptionBreakpoints.mockRejectedValueOnce('unsupported filters');
    await adopted();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unsupported filters'));
    expect(connectionManager.sendConfigurationDone).toHaveBeenCalled();
  });

  it('echoes function breakpoint answers and incomplete line breakpoint answers', async () => {
    const functionBreakpoints = [{ name: 'worker', condition: 'x > 0' }, { name: 'missing' }];
    childClient.sendRequest.mockResolvedValueOnce({ body: { breakpoints: [
      { verified: true, id: 12, line: 9, source: { path: '/w/child.py' }, message: 'bound' }
    ] } });
    connectionManager.setBreakpoints.mockResolvedValueOnce({ body: { breakpoints: [{ verified: false, message: 'not executable' }] } });
    const adopting = connections.adopt('child-1', {
      reportId: reportAChild(),
      breakpoints: [{ id: 'bp-1', file: '/w/child.py', line: 7 }, { file: '/w/child.py', line: 8 }],
      functionBreakpoints
    });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;
    expect(childClient.sendRequest).toHaveBeenCalledWith('setFunctionBreakpoints', { breakpoints: functionBreakpoints });
    expect(sentOf('status', (m) => m.status === 'function_breakpoints_synced')).toEqual([
      expect.objectContaining({ sessionId: 'child-1', functionBreakpoints: [
        { name: 'worker', verified: true, id: 12, line: 9, source: '/w/child.py', message: 'bound' },
        { name: 'missing', verified: false }
      ] })
    ]);
    expect(sentOf('status', (m) => m.status === 'breakpoints_synced')).toEqual([
      expect.objectContaining({ breakpoints: [
        { id: 'bp-1', file: '/w/child.py', line: 7, verified: false, message: 'not executable' },
        { file: '/w/child.py', line: 8, verified: false }
      ] })
    ]);
  });

  it('holds back duplicate same-line breakpoints during child adoption when the policy declares oneSourceBreakpointPerLine (issue #1593)', async () => {
    adoptionDeps.policy = { ...adoptionDeps.policy, oneSourceBreakpointPerLine: true };
    connectionManager.setBreakpoints.mockResolvedValueOnce({
      body: { breakpoints: [{ verified: true, id: 10, line: 7 }] }
    });
    const adopting = connections.adopt('child-1', {
      reportId: reportAChild(),
      breakpoints: [
        { id: 'bp-1', file: '/w/child.py', line: 7 },
        { id: 'bp-2', file: '/w/child.py', line: 7 },
        { file: '/w/child.py', line: 7 }
      ]
    });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;

    expect(connectionManager.setBreakpoints).toHaveBeenCalledTimes(1);
    expect(connectionManager.setBreakpoints.mock.calls[0][2]).toEqual([
      { id: 'bp-1', file: '/w/child.py', line: 7 }
    ]);
    expect(sentOf('status', (m) => m.status === 'breakpoints_synced')).toEqual([
      expect.objectContaining({
        sessionId: 'child-1',
        breakpoints: [
          { id: 'bp-1', file: '/w/child.py', line: 7, verified: true, adapterId: 10, boundLine: 7 },
          expect.objectContaining({ id: 'bp-2', file: '/w/child.py', line: 7, verified: false, message: expect.stringContaining('bp-1') }),
          expect.objectContaining({ file: '/w/child.py', line: 7, verified: false, message: expect.stringContaining('bp-1') })
        ]
      })
    ]);
  });

  it('groups two Windows spellings into one setBreakpoints request during child adoption when the policy declares breakpointFileKey (issue #1619)', async () => {
    adoptionDeps.policy = {
      ...adoptionDeps.policy,
      breakpointFileKey: (file: string) => JsDebugAdapterPolicy.breakpointFileKey!(file, 'win32')
    };
    connectionManager.setBreakpoints.mockResolvedValueOnce({
      body: {
        breakpoints: [
          { verified: true, id: 10, line: 2 },
          { verified: true, id: 11, line: 3 }
        ]
      }
    });
    const adopting = connections.adopt('child-1', {
      reportId: reportAChild(),
      breakpoints: [
        { id: 'bp-1', file: 'C:\\proj\\tmp\\x\\child.cjs', line: 2 },
        { id: 'bp-2', file: 'C:\\proj\\TMP\\X\\child.cjs', line: 3 }
      ]
    });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;

    expect(connectionManager.setBreakpoints).toHaveBeenCalledTimes(1);
    expect(connectionManager.setBreakpoints.mock.calls[0][1]).toBe('C:\\proj\\tmp\\x\\child.cjs');
    expect(connectionManager.setBreakpoints.mock.calls[0][2]).toEqual([
      { id: 'bp-1', file: 'C:\\proj\\tmp\\x\\child.cjs', line: 2 },
      { id: 'bp-2', file: 'C:\\proj\\TMP\\X\\child.cjs', line: 3 }
    ]);
    expect(sentOf('status', (m) => m.status === 'breakpoints_synced')).toEqual([
      expect.objectContaining({
        sessionId: 'child-1',
        breakpoints: [
          { id: 'bp-1', file: 'C:\\proj\\tmp\\x\\child.cjs', line: 2, verified: true, adapterId: 10, boundLine: 2 },
          { id: 'bp-2', file: 'C:\\proj\\TMP\\X\\child.cjs', line: 3, verified: true, adapterId: 11, boundLine: 3 }
        ]
      })
    ]);
  });

  it('a debugpy attach refused after configurationDone still refuses the held request: that is what unblocks the child (issue #1219)', async () => {
    // debugpy answers the attach only after configurationDone, so every
    // attach failure it reports arrives with configurationDone already
    // out. The disconnect lever is js-debug's; refusing the request is
    // debugpy's, and it must stay so.
    connectionManager.sendConfigurationDone.mockImplementation(async () => {
      calls.push('configurationDone');
      rejectAttach(new Error('attach refused'));
    });
    const { adopting } = await startAdoption();
    const failed = expect(adopting).rejects.toThrow('attach refused');
    childClient.emit('initialized');
    await failed;

    expect(calls).toContain('configurationDone');
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 7 }), {}, false, expect.stringContaining('attach refused'));
    expect(connectionManager.disconnect).not.toHaveBeenCalled();
    expect(childClient.shutdown).toHaveBeenCalled();
  });

  it('sends a debugpy child its function breakpoints as a request: only an adapter without one is answered here (issue #1219)', async () => {
    const reportId = reportAChild();
    const adopting = connections.adopt('child-1', { reportId, functionBreakpoints: [{ name: 'main' }] });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;

    expect(childClient.sendRequest).toHaveBeenCalledWith('setFunctionBreakpoints', { breakpoints: [{ name: 'main' }] });
    expect(connections.unarmedFunctionBreakpoints('child-1', 'setFunctionBreakpoints', { breakpoints: [{ name: 'main' }] })).toBeNull();
  });

  it('close() during a reject-request handshake does not shut the socket down or announce empty before its disconnect finishes (issue #1219)', async () => {
    let finishDisconnect!: () => void;
    connectionManager.disconnect.mockImplementation(() => new Promise((resolve) => {
      finishDisconnect = () => resolve({ answered: true });
    }));
    const empty = vi.fn();
    connections.on('empty', empty);
    const { adopting } = await startAdoption();

    const closing = connections.close('child-1', { terminateDebuggee: true });
    await expect(adopting).rejects.toThrow('child session closed during adoption');
    expect(childClient.shutdown).not.toHaveBeenCalled();
    expect(empty).not.toHaveBeenCalled();

    finishDisconnect();
    await closing;
    expect(childClient.shutdown).toHaveBeenCalledWith('child session closed');
    expect(empty).toHaveBeenCalledTimes(1);
  });

  it('continues adoption if function breakpoints are unsupported', async () => {
    childClient.sendRequest.mockRejectedValueOnce(new Error('unsupported functions'));
    const adopting = connections.adopt('child-1', { reportId: reportAChild(), functionBreakpoints: [{ name: 'worker' }] });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unsupported functions'));
    expect(connectionManager.sendConfigurationDone).toHaveBeenCalled();
  });

  it('forgets a closed child even when disconnect and shutdown throw', async () => {
    await adopted();
    connectionManager.disconnect.mockRejectedValueOnce('disconnect failed');
    childClient.shutdown.mockImplementation(() => { throw new Error('shutdown failed'); });
    await expect(connections.close('child-1', { terminateDebuggee: false })).resolves.toMatchObject({ closed: true });
    childClient.emit('close');
    expect(sentOf('status', (m) => m.status === 'dap_connection_closed')).toHaveLength(0);
    expect(connections.liveCount()).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('disconnect failed'));
  });

  it('skips exception filters when the policy has none for this launch', async () => {
    adoptionDeps.policy = { ...PythonAdapterPolicy, exceptionFiltersForLaunch: () => [] };
    await adopted();
    expect(connectionManager.setExceptionBreakpoints).not.toHaveBeenCalled();
  });

  it('marks every requested breakpoint unverified when the adapter omits breakpoint answers', async () => {
    connectionManager.setBreakpoints.mockResolvedValueOnce({});
    childClient.sendRequest.mockResolvedValueOnce({});
    const adopting = connections.adopt('child-1', {
      reportId: reportAChild(), breakpoints: [{ file: '/w/child.py', line: 7 }], functionBreakpoints: [{ name: 'worker' }]
    });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;
    expect(sentOf('status', (m) => m.status === 'breakpoints_synced')).toEqual([
      expect.objectContaining({ breakpoints: [{ file: '/w/child.py', line: 7, verified: false }] })
    ]);
    expect(sentOf('status', (m) => m.status === 'function_breakpoints_synced')).toEqual([
      expect.objectContaining({ functionBreakpoints: [{ name: 'worker', verified: false }] })
    ]);
  });

  it('releases the report after a non-Error connection failure even if shutdown throws', async () => {
    childClient.connect.mockRejectedValueOnce('connection refused');
    childClient.shutdown.mockImplementationOnce(() => { throw new Error('cleanup failed'); });
    await expect(connections.adopt('child-1', { reportId: reportAChild() })).rejects.toBe('connection refused');
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(startDebugging(7), {}, false, 'adoption failed: connection refused');
    expect(connections.liveCount()).toBe(0);
  });

  it('preserves Error messages when exception setup and disconnect fail', async () => {
    connectionManager.setExceptionBreakpoints.mockRejectedValueOnce(new Error('exception setup failed'));
    await adopted();
    connectionManager.disconnect.mockRejectedValueOnce(new Error('disconnect unavailable'));
    await connections.close('child-1', { terminateDebuggee: false });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('exception setup failed'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('disconnect unavailable'));
  });

  it('releases held grandchildren before closing their reporting socket, leaving other reports held', async () => {
    await adopted();
    childClient.emit('child-report', { request: startDebugging(9), report: { ...report, targetId: '37013' } });
    const grandchildReportId = sentOf('status', (m) => m.status === 'child_reported').at(-1)!.reportId as string;
    const siblingReportId = reportAChild(10);
    root.respondToReverseRequest.mockClear();

    await connections.close('child-1', { terminateDebuggee: true });

    expect(childClient.respondToReverseRequest).toHaveBeenCalledWith(startDebugging(9), {}, false, 'reporting child session closed');
    expect(childClient.respondToReverseRequest.mock.invocationCallOrder[0]).toBeLessThan(connectionManager.disconnect.mock.invocationCallOrder[0]);
    expect(root.respondToReverseRequest).not.toHaveBeenCalled();
    expect(connections.release(grandchildReportId, 'already released')).toBe(false);
    expect(connections.release(siblingReportId, 'sibling remains available')).toBe(true);
  });
});

/**
 * js-debug's shapes (issue #1082): the report is acked the moment it is held
 * (its answer decides nothing), release is a throwaway attach-then-detach
 * on a fresh connection, and every connection opened here runs the
 * child-safe policy.
 */
describe('ChildConnections under the throwaway-attach lever (js-debug, issue #1082)', () => {
  const sent: Array<Record<string, unknown>> = [];
  const logger = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  const jsConfiguration = { type: 'pwa-node', name: 'child.js [4242]', __pendingTargetId: 'a1b2c3d4e5f60718293a4b5c' };
  const jsReport = { targetId: 'a1b2c3d4e5f60718293a4b5c', name: 'child.js [4242]', configuration: jsConfiguration };
  const jsStartDebugging = (seq: number): DebugProtocol.Request =>
    ({ seq, type: 'request', command: 'startDebugging', arguments: { request: 'launch', configuration: jsConfiguration } });
  let root: ReturnType<typeof createMockDapClient>;
  let childClient: ReturnType<typeof createMockDapClient>;
  let releaseClient: ReturnType<typeof createMockDapClient>;
  let resolveAttach: () => void;
  let rejectAttach: (error: Error) => void;
  let dapClientFactory: { create: ReturnType<typeof vi.fn> };
  let connectionManager: Record<
    'initializeSession' | 'sendAttachRequest' | 'setExceptionBreakpoints' | 'setBreakpoints' | 'sendConfigurationDone' | 'disconnect',
    ReturnType<typeof vi.fn>
  >;
  let connections: ChildConnections;

  const sentOf = (type: string, extra: (m: Record<string, unknown>) => boolean = () => true) =>
    sent.filter((m) => m.type === type && extra(m));
  const reported = () => sentOf('status', (m) => m.status === 'child_reported');

  function build(options: { releaseTimeoutMs?: number; launchConfig?: Record<string, unknown>; breakOnExceptions?: 'none' | 'all' } = {}): void {
    sent.length = 0;
    vi.clearAllMocks();
    root = createMockDapClient();
    childClient = createMockDapClient();
    releaseClient = createMockDapClient();
    releaseClient.sendRequest.mockResolvedValue({ success: true, body: {} });
    dapClientFactory = {
      create: vi.fn((_host: string, _port: number, _policy: unknown, opts?: { traceLabel?: string }) =>
        opts?.traceLabel?.startsWith('release:') ? releaseClient : childClient)
    };
    connectionManager = {
      initializeSession: vi.fn(async () => ({ supportsConfigurationDoneRequest: true })),
      sendAttachRequest: vi.fn(() => new Promise<void>((resolve, reject) => { resolveAttach = resolve; rejectAttach = reject; })),
      setExceptionBreakpoints: vi.fn(async () => ({ body: {} })),
      setBreakpoints: vi.fn(async () => ({ body: { breakpoints: [{ verified: false }] } })),
      sendConfigurationDone: vi.fn(async () => { resolveAttach(); }),
      disconnect: vi.fn(async () => ({ answered: true, response: { success: true } }))
    };
    connections = new ChildConnections({
      messageSender: { send: (message: unknown) => { sent.push(message as Record<string, unknown>); } },
      logger,
      ...(options.releaseTimeoutMs !== undefined ? { releaseTimeoutMs: options.releaseTimeoutMs } : {}),
      adoption: {
        dapClientFactory: dapClientFactory as unknown as IDapClientFactory,
        connectionManager: connectionManager as unknown as ChildAdoptionDeps['connectionManager'],
        policy: JsDebugAdapterPolicy,
        host: '127.0.0.1',
        port: 9229,
        adapterId: 'pwa-node',
        breakOnExceptions: options.breakOnExceptions ?? 'none',
        ...(options.launchConfig ? { launchConfig: options.launchConfig as never } : {})
      }
    });
    connections.attach(root, 'js-root');
  }

  beforeEach(() => build());

  /** The release client's sequence, driven to its end (the ready signal posted after the attach). */
  async function throwawayRan(client: ReturnType<typeof createMockDapClient>): Promise<void> {
    await vi.waitFor(() => expect(client.sendRequest).toHaveBeenCalledWith('attach', expect.anything(), expect.anything()));
    client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } });
    await vi.waitFor(() => expect(client.shutdown).toHaveBeenCalledWith('release complete'));
  }

  it('answers the report success once when it is held, and the adoption never answers it again', async () => {
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    expect(reported()).toHaveLength(1);
    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(1);
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 7 }), {}, true, undefined);

    const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [{ file: '/w/child.js', line: 14 }] });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;

    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(1);
    expect(connections.has('child-1')).toBe(true);
  });

  it('opens the child connection with the child-safe policy and the measured attach body', async () => {
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;

    const [, , policy, options] = dapClientFactory.create.mock.calls[0];
    expect(options).toEqual({ traceLabel: 'child:child-1' });
    expect(policy).not.toBe(JsDebugAdapterPolicy);
    expect((policy as AdapterPolicy).supportsReverseStartDebugging).toBe(false);
    expect((policy as AdapterPolicy).childAdoption).toBe(JsDebugAdapterPolicy.childAdoption);
    const deps = (connections as unknown as { options: { adoption: ChildAdoptionDeps } }).options.adoption;
    expect(deps.connectionManager.sendAttachRequest).toHaveBeenCalledWith(childClient, {
      type: 'pwa-node',
      request: 'attach',
      __pendingTargetId: 'a1b2c3d4e5f60718293a4b5c',
      continueOnAttach: true
    });
  });

  it("forwards an attach root's extras into the child attach (issue #466)", async () => {
    build({ launchConfig: { request: 'attach', port: 9229, localRoot: '/l', remoteRoot: '/r' } });
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;

    const deps = (connections as unknown as { options: { adoption: ChildAdoptionDeps } }).options.adoption;
    expect(deps.connectionManager.sendAttachRequest).toHaveBeenCalledWith(childClient, expect.objectContaining({ localRoot: '/l', remoteRoot: '/r', __pendingTargetId: 'a1b2c3d4e5f60718293a4b5c' }));
    expect(deps.connectionManager.sendAttachRequest).toHaveBeenCalledWith(childClient, expect.not.objectContaining({ port: 9229 }));
  });

  it('release runs the throwaway attach on a fresh child-safe connection and never refuses the request', async () => {
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    const reportId = reported()[0].reportId as string;

    expect(connections.release(reportId, 'over the child cap')).toBe(true);
    expect(connections.release(reportId, 'again')).toBe(false);
    await throwawayRan(releaseClient);

    expect(dapClientFactory.create).toHaveBeenCalledWith('127.0.0.1', 9229, expect.objectContaining({ supportsReverseStartDebugging: false }), { traceLabel: 'release:a1b2c3d4' });
    expect(releaseClient.sendRequest.mock.calls.map(([command]) => command)).toEqual(['initialize', 'configurationDone', 'attach', 'disconnect']);
    expect(releaseClient.sendRequest).toHaveBeenCalledWith('attach', expect.objectContaining({ __pendingTargetId: 'a1b2c3d4e5f60718293a4b5c', continueOnAttach: true }), 15000);
    expect(releaseClient.sendRequest).toHaveBeenCalledWith('disconnect', { terminateDebuggee: false }, 3000);
    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(1);
    expect(root.respondToReverseRequest).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), false, expect.anything());
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('released to run UNDEBUGGED'));
    expect(connections.liveCount()).toBe(0);
  });

  it('the safety timer releases by throwaway too', async () => {
    build({ releaseTimeoutMs: 20 });
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });

    await throwawayRan(releaseClient);

    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('no answer from the server within 20 ms'));
    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(1);
  });

  it('a process reported on the throwaway connection in the release window is held on the session the released child was reported on', async () => {
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    connections.release(reported()[0].reportId as string, 'over the child cap');
    await vi.waitFor(() => expect(releaseClient.sendRequest).toHaveBeenCalledWith('attach', expect.anything(), expect.anything()));

    const grandchild = { targetId: 'ffff0000', name: 'grandchild.js [9]', configuration: { type: 'pwa-node', name: 'grandchild.js [9]', __pendingTargetId: 'ffff0000' } };
    releaseClient.emit('child-report', { request: jsStartDebugging(9), report: grandchild });

    expect(reported().at(-1)).toMatchObject({ sessionId: 'js-root', targetId: 'ffff0000', name: 'grandchild.js [9]' });
    expect(releaseClient.respondToReverseRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 9 }), {}, true, undefined);
    releaseClient.emit('event', { event: 'thread', body: {} });
    await vi.waitFor(() => expect(releaseClient.shutdown).toHaveBeenCalled());
  });

  it("a report relayed from the program target's connection is answered on that connection", () => {
    const programTarget = createMockDapClient();
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport, client: programTarget });

    expect(reported()[0]).toMatchObject({ sessionId: 'js-root', targetId: 'a1b2c3d4e5f60718293a4b5c' });
    expect(programTarget.respondToReverseRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 7 }), {}, true, undefined);
    expect(root.respondToReverseRequest).not.toHaveBeenCalled();
  });

  it('an adoption that fails releases the child by the throwaway attach (the acked report cannot be refused), and tears its connection down', async () => {
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
    await new Promise((resolve) => setImmediate(resolve));
    rejectAttach(new Error('attach refused'));
    await expect(adopting).rejects.toThrow('attach refused');

    expect(root.respondToReverseRequest).toHaveBeenCalledTimes(1);
    expect(root.respondToReverseRequest).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), false, expect.anything());
    expect(childClient.shutdown).toHaveBeenCalled();
    expect(connections.has('child-1')).toBe(false);
    // The server's release command that follows finds nothing held: the
    // child is let go here, or it stays parked forever.
    await throwawayRan(releaseClient);
    expect(releaseClient.sendRequest).toHaveBeenCalledWith('attach', expect.objectContaining({ __pendingTargetId: 'a1b2c3d4e5f60718293a4b5c' }), 15000);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('adoption failed: attach refused'));
  });

  describe('function breakpoints and a failing attach (issue #1219)', () => {
    const notArmed = ErrorMessages.functionBreakpointsNotArmedInChildSession();

    async function adoptWith(functionBreakpoints: Array<{ name: string; condition?: string }>): Promise<void> {
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [], functionBreakpoints });
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await adopting;
    }

    it('sends a js-debug child no setFunctionBreakpoints at adoption, and reports each one as not armed there', async () => {
      // js-debug has no such request and never answers one it does not
      // know: the handshake would wait out the client deadline.
      await adoptWith([{ name: 'handle' }, { name: 'boot', condition: 'ready' }]);

      expect(childClient.sendRequest.mock.calls.map(([command]) => command)).not.toContain('setFunctionBreakpoints');
      const synced = sentOf('status', (m) => m.status === 'function_breakpoints_synced');
      expect(synced).toHaveLength(1);
      expect(synced[0]).toMatchObject({
        sessionId: 'child-1',
        functionBreakpoints: [
          { name: 'handle', verified: false, message: notArmed },
          { name: 'boot', verified: false, message: notArmed }
        ]
      });
      expect(connections.has('child-1')).toBe(true);
    });

    it('answers a later setFunctionBreakpoints for that child itself, and leaves every other request to the adapter', async () => {
      await adoptWith([]);

      const answer = connections.unarmedFunctionBreakpoints('child-1', 'setFunctionBreakpoints', { breakpoints: [{ name: 'handle' }, { name: 'boot' }] });
      expect(answer).toMatchObject({
        type: 'response',
        command: 'setFunctionBreakpoints',
        success: true,
        body: { breakpoints: [{ verified: false, message: notArmed }, { verified: false, message: notArmed }] }
      });
      // Clearing them is answered the same way: there is nothing to send.
      expect(connections.unarmedFunctionBreakpoints('child-1', 'setFunctionBreakpoints', { breakpoints: [] })).toMatchObject({ body: { breakpoints: [] } });
      expect(connections.unarmedFunctionBreakpoints('child-1', 'setBreakpoints', { breakpoints: [] })).toBeNull();
      expect(connections.unarmedFunctionBreakpoints('nobody', 'setFunctionBreakpoints', { breakpoints: [] })).toBeNull();
    });

    it('an attach that fails while the handshake is still setting breakpoints ends it there: configurationDone is never sent', async () => {
      // Going on to configurationDone would bind the target to a
      // connection this adoption is about to abandon.
      let releaseBreakpoints!: () => void;
      connectionManager.setBreakpoints.mockImplementation(() => new Promise((resolve) => {
        releaseBreakpoints = () => resolve({ body: { breakpoints: [{ verified: false }] } });
      }));
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [{ file: '/w/child.js', line: 14 }] });
      const failed = expect(adopting).rejects.toThrow('attach timed out');
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await vi.waitFor(() => expect(connectionManager.setBreakpoints).toHaveBeenCalled());

      rejectAttach(new Error('attach timed out'));
      await new Promise((resolve) => setImmediate(resolve));
      releaseBreakpoints();
      await failed;
      await new Promise((resolve) => setImmediate(resolve));

      expect(connectionManager.sendConfigurationDone).not.toHaveBeenCalled();
      // The target is still pending, so the throwaway attach is what lets it go.
      await throwawayRan(releaseClient);
      expect(connectionManager.disconnect).not.toHaveBeenCalled();
    });

    it('an adoption that fails after configurationDone went out lets the child go on its own connection, not by a throwaway attach', async () => {
      // After configurationDone the adapter binds the target to this
      // connection: a second attach to it is never answered.
      connectionManager.sendConfigurationDone.mockImplementation(async () => {});
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('attach failed late');
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await vi.waitFor(() => expect(connectionManager.sendConfigurationDone).toHaveBeenCalled());

      rejectAttach(new Error('attach failed late'));
      await failed;

      await vi.waitFor(() => expect(connectionManager.disconnect).toHaveBeenCalledWith(childClient, false));
      await vi.waitFor(() => expect(childClient.shutdown).toHaveBeenCalled());
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
      expect(dapClientFactory.create).toHaveBeenCalledTimes(1);
      expect(connections.has('child-1')).toBe(false);
    });

    /** An adoption whose attach is still open when configurationDone has gone out. */
    async function adoptionPastConfigurationDone(): Promise<{ adopting: Promise<unknown> }> {
      connectionManager.sendConfigurationDone.mockImplementation(async () => {});
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      adopting.catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await vi.waitFor(() => expect(connectionManager.sendConfigurationDone).toHaveBeenCalled());
      return { adopting };
    }

    it('counts that disconnect as a release in flight: the worker is not empty until it has settled', async () => {
      let acknowledge!: () => void;
      connectionManager.disconnect.mockImplementation(() => new Promise((resolve) => { acknowledge = () => resolve({ answered: true, response: { success: true } }); }));
      const empty = vi.fn();
      connections.on('empty', empty);
      const { adopting } = await adoptionPastConfigurationDone();

      rejectAttach(new Error('attach failed late'));
      await expect(adopting).rejects.toThrow('attach failed late');
      await vi.waitFor(() => expect(connectionManager.disconnect).toHaveBeenCalled());
      expect(connections.liveCount()).toBe(1);
      expect(empty).not.toHaveBeenCalled();

      acknowledge();
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
      expect(empty).toHaveBeenCalledTimes(1);
    });

    it('falls back to the throwaway attach when nothing acknowledges that disconnect: the target may still be pending', async () => {
      // The socket died, or the adapter never read configurationDone.
      connectionManager.disconnect.mockResolvedValue({ answered: false, error: 'socket closed' });
      const { adopting } = await adoptionPastConfigurationDone();

      rejectAttach(new Error('attach failed late'));
      await expect(adopting).rejects.toThrow('attach failed late');

      await throwawayRan(releaseClient);
      expect(connectionManager.disconnect).toHaveBeenCalledWith(childClient, false);
      expect(childClient.shutdown).toHaveBeenCalled();
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
    });

    it('keeps the worker live while that fallback throwaway is still attached, and announces empty once', async () => {
      connectionManager.disconnect.mockResolvedValue({ answered: false, error: 'socket closed' });
      const empty = vi.fn();
      connections.on('empty', empty);
      const { adopting } = await adoptionPastConfigurationDone();

      rejectAttach(new Error('attach failed late'));
      await expect(adopting).rejects.toThrow('attach failed late');
      await vi.waitFor(() => expect(releaseClient.sendRequest).toHaveBeenCalledWith('attach', expect.anything(), expect.anything()));
      await new Promise((resolve) => setImmediate(resolve));
      // The throwaway has attached and not yet detached: the adapter must not be stopped under it.
      expect(connections.liveCount()).toBe(1);
      expect(empty).not.toHaveBeenCalled();

      releaseClient.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } });
      await vi.waitFor(() => expect(releaseClient.shutdown).toHaveBeenCalledWith('release complete'));
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
      expect(empty).toHaveBeenCalledTimes(1);
    });

    it('an attach that fails inside the last step before configurationDone stops there: the check sits right before the send', async () => {
      // The function-breakpoint step of a js-debug child settles in the
      // same turn (it sends a status and nothing else), so a failure that
      // lands inside it loses the race and only the check can stop it.
      const push = sent.push.bind(sent);
      sent.push = (...messages: Array<Record<string, unknown>>) => {
        if (messages.some((message) => message.status === 'function_breakpoints_synced')) {
          rejectAttach(new Error('attach refused'));
        }
        return push(...messages);
      };
      try {
        root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
        const adopting = connections.adopt('child-1', {
          reportId: reported()[0].reportId as string, breakpoints: [], functionBreakpoints: [{ name: 'handle' }]
        });
        const failed = expect(adopting).rejects.toThrow('attach refused');
        await new Promise((resolve) => setImmediate(resolve));
        childClient.emit('initialized');
        await failed;

        expect(connectionManager.sendConfigurationDone).not.toHaveBeenCalled();
        await throwawayRan(releaseClient);
      } finally {
        sent.push = push;
      }
    });

    it('a configurationDone that fails is a failure after it went out: the child is let go on its own connection', async () => {
      connectionManager.sendConfigurationDone.mockImplementation(async () => { throw new Error('configurationDone refused'); });
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('configurationDone refused');
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await failed;

      await vi.waitFor(() => expect(connectionManager.disconnect).toHaveBeenCalledWith(childClient, false));
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
      expect(dapClientFactory.create).toHaveBeenCalledTimes(1);
    });

    it('an attach that fails while configurationDone is still unanswered ends the adoption at once', async () => {
      connectionManager.sendConfigurationDone.mockImplementation(() => new Promise(() => {}));
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('attach failed late');
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await vi.waitFor(() => expect(connectionManager.sendConfigurationDone).toHaveBeenCalled());

      rejectAttach(new Error('attach failed late'));
      await failed;
      await vi.waitFor(() => expect(connectionManager.disconnect).toHaveBeenCalledWith(childClient, false));
    });

    it('close() during such a handshake keeps its own path: it sends the disconnect without adopt() shutting the socket down underneath it, and no throwaway races it', async () => {
      let finishDisconnect!: () => void;
      connectionManager.disconnect.mockImplementation(() => new Promise((resolve) => {
        finishDisconnect = () => resolve({ answered: true });
      }));
      const { adopting } = await adoptionPastConfigurationDone();

      const closing = connections.close('child-1', { terminateDebuggee: false });
      await expect(adopting).rejects.toThrow('child session closed during adoption');
      // close() is still awaiting its disconnect on childClient: adopt()'s
      // catch must not have destroyed childClient underneath it.
      expect(connectionManager.disconnect).toHaveBeenCalledTimes(1);
      expect(childClient.shutdown).not.toHaveBeenCalled();

      finishDisconnect();
      await closing;
      expect(childClient.shutdown).toHaveBeenCalledWith('child session closed');
      expect(releaseClient.connect).not.toHaveBeenCalled();
      expect(connectionManager.disconnect).toHaveBeenCalledTimes(1);
    });

    /** Attach a real EndingLatch to a mock release client so disconnectResult sees its physical writes. */
    function wireReleaseEnding(
      client: ReturnType<typeof createMockDapClient>,
      onDisconnect?: () => Promise<DebugProtocol.Response>
    ): EndingLatch {
      const ending = new EndingLatch();
      (client as unknown as { ending: EndingLatch }).ending = ending;
      client.on('close', () => ending.closing('adapter'));
      let seq = 0;
      client.sendRequest.mockImplementation(async (command: string, args?: unknown) => {
        const requestSeq = ++seq;
        ending.submitted({ seq: requestSeq, type: 'request', command, arguments: args });
        if (command === 'disconnect') {
          if (onDisconnect) return await onDisconnect();
          const reply: DebugProtocol.Response = { seq: requestSeq, type: 'response', request_seq: requestSeq, command, success: true, body: {} };
          ending.response(reply);
          return reply;
        }
        return { seq: requestSeq, type: 'response', request_seq: requestSeq, command, success: true, body: {} };
      });
      return ending;
    }

    it('confirms a throwaway release acknowledged only by terminated after the disconnect write', async () => {
      const ending = wireReleaseEnding(releaseClient, async () => {
        ending.event('terminated', {});
        throw new Error('socket closed');
      });
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const result = connections.releaseWithConfirmation(reported()[0].reportId as string, 'cap');
      await throwawayRan(releaseClient);
      expect((await result).released).toBe(true);
    });

    it('close() before configurationDone releases via throwaway instead of sending disconnect on the unbound adoption socket (issue #1543)', async () => {
      // Before configurationDone, js-debug has not bound the target or
      // registered a disconnect handler on the adoption socket.
      wireReleaseEnding(releaseClient);
      connectionManager.disconnect.mockResolvedValue({
        answered: false,
        failure: new DapResponseError({
          seq: 2,
          type: 'response',
          request_seq: 2,
          command: 'disconnect',
          success: false,
          message: 'Unknown request: disconnect'
        })
      });
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('child session closed during adoption');
      await new Promise((resolve) => setImmediate(resolve));

      const closing = connections.close('child-1', { terminateDebuggee: false });
      await throwawayRan(releaseClient);
      await failed;
      const result = await closing;

      expect(connectionManager.disconnect).not.toHaveBeenCalled();
      expect(dapClientFactory.create).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({
        closed: true,
        disconnect: { kind: 'detach', connection: 'child', written: true, outcome: 'answered', by: 'response' }
      });
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
    });

    it('close() before configurationDone records not-sent (written: false) when the throwaway connect fails (issue #1543)', async () => {
      wireReleaseEnding(releaseClient);
      releaseClient.connect.mockRejectedValueOnce(new Error('adapter gone'));
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('child session closed during adoption');
      await new Promise((resolve) => setImmediate(resolve));

      const result = await connections.close('child-1', { terminateDebuggee: false });
      await failed;

      expect(connectionManager.disconnect).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        closed: true,
        disconnect: { kind: 'detach', connection: 'child', written: false, outcome: 'not-sent', message: 'adapter gone' }
      });
      expect(result.disconnect?.by).toBeUndefined();
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
    });

    it('close() before configurationDone records no-answer (not answered) when the throwaway attaches but its disconnect gets no reply (issue #1543)', async () => {
      wireReleaseEnding(releaseClient, () => {
        setImmediate(() => releaseClient.emit('close'));
        return new Promise(() => {});
      });
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('child session closed during adoption');
      await new Promise((resolve) => setImmediate(resolve));

      const closing = connections.close('child-1', { terminateDebuggee: false });
      await throwawayRan(releaseClient);
      await failed;
      const result = await closing;

      expect(connectionManager.disconnect).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        closed: true,
        disconnect: { kind: 'detach', connection: 'child', written: true, outcome: 'no-answer', closedBy: 'adapter' }
      });
      expect(result.disconnect?.by).toBeUndefined();
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
    });

    it('shuts the adoption socket before the throwaway runs so an already-resolved step cannot write configurationDone afterwards (issue #1543)', async () => {
      wireReleaseEnding(releaseClient);
      const order: string[] = [];
      let childShutDown = false;
      childClient.shutdown.mockImplementation(() => {
        childShutDown = true;
        order.push('child.shutdown');
      });
      let finishReleaseConnect!: () => void;
      releaseClient.connect.mockImplementation(() => {
        order.push(`release.connect(childShutDown=${childShutDown})`);
        return new Promise<void>((resolve) => { finishReleaseConnect = resolve; });
      });
      let resolveBreakpoints!: () => void;
      connectionManager.setBreakpoints.mockImplementation(() => new Promise((resolve) => {
        resolveBreakpoints = () => resolve({ body: { breakpoints: [{ verified: false }] } });
      }));
      const configurationDoneWrites: string[] = [];
      connectionManager.sendConfigurationDone.mockImplementation(async () => {
        // Mirrors MinimalDapClient.sendRequest: a shut-down socket rejects instead of writing.
        if (childShutDown) throw new Error('Client is disconnecting or disconnected');
        configurationDoneWrites.push('written');
      });

      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [{ file: '/w/child.js', line: 14 }] });
      adopting.catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await vi.waitFor(() => expect(connectionManager.setBreakpoints).toHaveBeenCalled());

      // Resolve the final pre-configurationDone step in the same turn as close():
      // endConnection must shut the adoption socket before the throwaway connects,
      // and even if adopt()'s continuation wakes after the race it cannot write configurationDone.
      const closing = connections.close('child-1', { terminateDebuggee: false });
      resolveBreakpoints();
      await vi.waitFor(() => expect(releaseClient.connect).toHaveBeenCalledTimes(1));

      expect(childShutDown).toBe(true);
      expect(order.slice(0, 2)).toEqual(['child.shutdown', 'release.connect(childShutDown=true)']);
      expect(configurationDoneWrites).toEqual([]);

      finishReleaseConnect();
      await throwawayRan(releaseClient);
      await closing;
      expect(configurationDoneWrites).toEqual([]);
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
    });

    it('close() with terminateDebuggee: true before configurationDone stays on the existing path (issue #1543)', async () => {
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('child session closed during adoption');
      await new Promise((resolve) => setImmediate(resolve));

      const closing = connections.close('child-1', { terminateDebuggee: true });
      await throwawayRan(releaseClient);
      await failed;
      await closing;

      expect(connectionManager.disconnect).toHaveBeenCalledWith(childClient, true);
      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
    });

    it('contains an unexpected disconnect rejection in letGoOnItsConnection and still settles releases', async () => {
      connectionManager.disconnect.mockRejectedValueOnce(new Error('disconnect transport exploded'));
      const { adopting } = await adoptionPastConfigurationDone();

      rejectAttach(new Error('attach failed late'));
      await expect(adopting).rejects.toThrow('attach failed late');

      await vi.waitFor(() => expect(connections.liveCount()).toBe(0));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('disconnect transport exploded'));
    });

    it('an attach that failed together with the last step before configurationDone still stops there', async () => {
      // Every step resolves at once, so a race alone would let the
      // settled step win over the failure queued beside it.
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('attach refused');
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      rejectAttach(new Error('attach refused'));
      await failed;

      expect(connectionManager.sendConfigurationDone).not.toHaveBeenCalled();
      await throwawayRan(releaseClient);
    });

    it('an attach that fails while the exception filters are still being set never reaches configurationDone', async () => {
      build({ breakOnExceptions: 'all' });
      let releaseFilters!: () => void;
      connectionManager.setExceptionBreakpoints.mockImplementation(() => new Promise((resolve) => { releaseFilters = () => resolve({ body: {} }); }));
      root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
      const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('attach timed out');
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await vi.waitFor(() => expect(connectionManager.setExceptionBreakpoints).toHaveBeenCalled());

      rejectAttach(new Error('attach timed out'));
      await failed;
      releaseFilters();
      await new Promise((resolve) => setImmediate(resolve));

      expect(connectionManager.sendConfigurationDone).not.toHaveBeenCalled();
    });
  });

  it('a report during worker shutdown is released without announcing a new session', async () => {
    await connections.closeAll('worker shutdown');
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });

    expect(reported()).toHaveLength(0);
    expect(root.respondToReverseRequest).toHaveBeenCalledWith(expect.objectContaining({ seq: 7 }), {}, true, undefined);
    await throwawayRan(releaseClient);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('released to run UNDEBUGGED'));
  });

  it('keeps the worker live and waits for a release already in flight before closing', async () => {
    let connect!: () => void;
    releaseClient.connect.mockImplementationOnce(() => new Promise<void>((resolve) => { connect = resolve; }));
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    connections.release(reported()[0].reportId as string, 'over the cap');
    const empty = vi.fn();
    connections.on('empty', empty);
    let closed = false;
    const closing = connections.closeAll('worker shutdown').then(() => { closed = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(connections.liveCount()).toBe(1);
    expect(empty).not.toHaveBeenCalled();

    connect();
    await throwawayRan(releaseClient);
    await closing;
    expect(closed).toBe(true);
    expect(connections.liveCount()).toBe(0);
    expect(empty).toHaveBeenCalled();
  });

  it('does not announce an empty worker between a failed adoption and its release', async () => {
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    const adopting = connections.adopt('child-1', { reportId: reported()[0].reportId as string });
    await new Promise((resolve) => setImmediate(resolve));
    const empty = vi.fn();
    connections.on('empty', empty);
    rejectAttach(new Error('attach refused'));
    await expect(adopting).rejects.toThrow('attach refused');
    expect(empty).not.toHaveBeenCalled();
    expect(connections.liveCount()).toBe(1);

    await throwawayRan(releaseClient);
    expect(empty).toHaveBeenCalledOnce();
  });

  it('contains a release-client construction failure and lets shutdown complete', async () => {
    dapClientFactory.create.mockImplementationOnce(() => { throw new Error('client unavailable'); });
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });
    connections.release(reported()[0].reportId as string, 'over the cap');
    await connections.closeAll('worker shutdown');
    expect(connections.liveCount()).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('client unavailable'));
  });

  it('drains a grandchild reported by a release connection during shutdown', async () => {
    const grandchildClient = createMockDapClient();
    dapClientFactory.create.mockReturnValueOnce(releaseClient).mockReturnValueOnce(grandchildClient);
    releaseClient.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'attach') {
        releaseClient.emit('child-report', {
          request: jsStartDebugging(9),
          report: { targetId: 'grandchild', name: 'grandchild.js', configuration: { __pendingTargetId: 'grandchild' } }
        });
        setImmediate(() => releaseClient.emit('event', { event: 'thread', body: {} }));
      }
      return { body: {} };
    });
    grandchildClient.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'attach') {
        setImmediate(() => grandchildClient.emit('event', { event: 'thread', body: {} }));
      }
      return { body: {} };
    });
    root.emit('child-report', { request: jsStartDebugging(7), report: jsReport });

    await connections.closeAll('worker shutdown');

    expect(reported()).toHaveLength(1);
    expect(grandchildClient.sendRequest).toHaveBeenCalledWith('attach', expect.objectContaining({ __pendingTargetId: 'grandchild' }), 15000);
    expect(grandchildClient.shutdown).toHaveBeenCalledWith('release complete');
    expect(releaseClient.shutdown).toHaveBeenCalledWith('release complete');
    expect(connections.liveCount()).toBe(0);
  });
});

/**
 * The proxy's own stepper for an adopted child (issue #1130): js-debug's is
 * kept off, so a child of that adapter gets a JsStepper over its own CDP
 * socket. The stepper here is the real one; the socket is the fake below,
 * handed in through `cdpClientFactory`, and the test plays V8 and js-debug.
 */
describe("ChildConnections: an adopted child's proxy stepper (issue #1130)", () => {
  /** The child's CDP socket (js-debug's `requestCDPProxy`): every command is answered, the test sends V8's events. */
  class FakeCdpClient extends EventEmitter {
    readonly sent: string[] = [];
    connectedTo: { host: string; port: number; path: string } | null = null;
    disposed = false;
    /** A method answered by the test instead of at once. */
    readonly held = new Map<string, Promise<unknown>>();

    async connect(host: string, port: number, path: string): Promise<void> {
      this.connectedTo = { host, port, path };
    }

    async send(method: string): Promise<unknown> {
      this.sent.push(method);
      return this.held.get(method) ?? {};
    }

    isConnected(): boolean {
      return this.connectedTo !== null && !this.disposed;
    }

    /** The process hit a logpoint: the compiled condition called the binding. */
    logpoint(payload: string): void {
      this.emit('cdp-event', 'Runtime.bindingCalled', { name: JS_LOGPOINT_BINDING, payload, executionContextId: 1 });
    }

    dispose(): void {
      this.disposed = true;
    }

    /** V8 pauses in `f`, as CDP reports it. */
    paused(reason: string, line: number): void {
      this.emit('cdp-event', 'Debugger.paused', {
        reason,
        callFrames: [{ functionName: 'f', location: { scriptId: '1', lineNumber: line, columnNumber: 0 } }]
      });
    }

    resumed(): void {
      this.emit('cdp-event', 'Debugger.resumed', {});
    }
  }

  interface StepperSetup {
    policy?: AdapterPolicy;
    launchConfig?: Record<string, unknown>;
    /** What the root's own start request said. Left out: nothing is wired to ask the root. */
    rootSteps?: () => boolean | undefined;
  }

  const sent: Array<Record<string, unknown>> = [];
  const logger = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  const cdpAddress = { host: '127.0.0.1', port: 9333, path: '/cdp-of-the-child' };
  const jsConfiguration = { type: 'pwa-node', name: 'child.js [4242]', __pendingTargetId: 'a1b2c3d4e5f60718293a4b5c' };
  const jsReport = { targetId: 'a1b2c3d4e5f60718293a4b5c', name: 'child.js [4242]', configuration: jsConfiguration };
  const STEP = { threadId: 1 };
  let root: ReturnType<typeof createMockDapClient>;
  let childClient: ReturnType<typeof createMockDapClient>;
  let cdpClients: FakeCdpClient[];
  let connections: ChildConnections;

  /** The child's events the parent process was sent, in order. */
  const childEvents = () =>
    sent.filter((m) => m.type === 'dapEvent' && m.sessionId === 'child-1').map((m) => ({ event: m.event, body: m.body }));

  function build(setup: StepperSetup = {}): void {
    sent.length = 0;
    cdpClients = [];
    root = createMockDapClient();
    childClient = createMockDapClient();
    childClient.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'requestCDPProxy') {
        return { body: cdpAddress };
      }
      if (command === 'stackTrace') {
        // js-debug's frame for the pause, unmarked: program code.
        return { success: true, body: { stackFrames: [{ id: 1, name: 'f', line: 3, column: 1 }] } };
      }
      return { body: {} };
    });
    let resolveAttach: () => void = () => undefined;
    const connectionManager = {
      initializeSession: vi.fn(async () => ({ supportsConfigurationDoneRequest: true })),
      sendAttachRequest: vi.fn(() => new Promise<void>((resolve) => { resolveAttach = resolve; })),
      setExceptionBreakpoints: vi.fn(async () => ({ body: {} })),
      setBreakpoints: vi.fn(async () => ({ body: { breakpoints: [] } })),
      sendConfigurationDone: vi.fn(async () => { resolveAttach(); }),
      disconnect: vi.fn(async () => {})
    };
    connections = new ChildConnections({
      messageSender: { send: (message: unknown) => { sent.push(message as Record<string, unknown>); } },
      logger,
      cdpClientFactory: () => {
        const cdp = new FakeCdpClient();
        cdpClients.push(cdp);
        return cdp as unknown as CdpProxyClient;
      },
      adoption: {
        dapClientFactory: { create: vi.fn(() => childClient) } as unknown as IDapClientFactory,
        connectionManager: connectionManager as unknown as ChildAdoptionDeps['connectionManager'],
        policy: setup.policy ?? JsDebugAdapterPolicy,
        host: '127.0.0.1',
        port: 9229,
        adapterId: 'pwa-node',
        breakOnExceptions: 'none',
        ...(setup.launchConfig ? { launchConfig: setup.launchConfig as never } : {}),
        ...(setup.rootSteps ? { stepsThroughSkippedCode: setup.rootSteps } : {})
      }
    });
    connections.attach(root, 'js-root');
  }

  /** Report a child on the root and adopt it as `child-1`. */
  async function adoptChild(reported: { request: DebugProtocol.Request; report: typeof jsReport | typeof report } = {
    request: { seq: 7, type: 'request', command: 'startDebugging', arguments: { request: 'launch', configuration: jsConfiguration } },
    report: jsReport
  }): Promise<void> {
    root.emit('child-report', reported);
    const reportId = sent.filter((m) => m.status === 'child_reported').at(-1)!.reportId as string;
    const adopting = connections.adopt('child-1', { reportId, breakpoints: [] });
    await new Promise((resolve) => setImmediate(resolve));
    childClient.emit('initialized');
    await adopting;
  }

  /** The stepper is opened after the adoption answers: wait until it is listening on the child's socket. */
  async function stepperOnItsSocket(): Promise<FakeCdpClient> {
    await vi.waitFor(() => expect(cdpClients[0]?.sent).toContain('Debugger.enable'));
    return cdpClients[0];
  }

  /** An adopted child whose stepper is on its socket and has seen V8 pause in program code. */
  async function pausedChild(setup: StepperSetup = { rootSteps: () => true }): Promise<FakeCdpClient> {
    build(setup);
    await adoptChild();
    const cdp = await stepperOnItsSocket();
    cdp.paused('other', 1);
    return cdp;
  }

  it("opens the stepper on the child's own CDP socket, and it serves the child's steps", async () => {
    build({ rootSteps: () => true });
    await adoptChild();
    const cdp = await stepperOnItsSocket();

    // The socket is the one js-debug hands out for this target, and one
    // socket carries everything the proxy runs beside it: the logpoint
    // binding and what the process kept before it (issue #1212), V8's pauses.
    expect(childClient.sendRequest).toHaveBeenCalledWith('requestCDPProxy', {}, 5000);
    expect(cdpClients).toHaveLength(1);
    expect(cdp.connectedTo).toEqual(cdpAddress);
    expect(cdp.sent).toEqual(['JsDebug.subscribe', 'Runtime.addBinding', 'Runtime.evaluate', 'Debugger.enable']);
    // Running, there is nothing to step from: the request is the adapter's.
    expect(connections.stepRequest('child-1', 'next', STEP)).toBeNull();

    cdp.paused('other', 1);
    const stepped = connections.stepRequest('child-1', 'next', STEP);

    expect(stepped).not.toBeNull();
    await expect(stepped).resolves.toMatchObject({ type: 'response', command: 'next', success: true });
    // One engine step over the CDP socket; js-debug is never sent the `next`.
    expect(cdp.sent).toContain('Debugger.stepOver');
    expect(childClient.sendRequest).not.toHaveBeenCalledWith('next', expect.anything(), expect.anything());
    // Not a step, or not a session of this worker: the adapter's as it is.
    expect(connections.stepRequest('child-1', 'evaluate', { expression: 'x' })).toBeNull();
    expect(connections.stepRequest('nobody', 'next', STEP)).toBeNull();
  });

  it('opens no stepper for a child of an adapter that does its own stepping', async () => {
    build({ policy: PythonAdapterPolicy, rootSteps: () => true });
    await adoptChild({ request: startDebugging(7), report });

    expect(connections.has('child-1')).toBe(true);
    expect(childClient.sendRequest).not.toHaveBeenCalledWith('requestCDPProxy', expect.anything(), expect.anything());
    expect(cdpClients).toHaveLength(0);
    expect(connections.stepRequest('child-1', 'next', STEP)).toBeNull();
  });

  // The child's stepper takes the root's choice over: the root's own start
  // request (a launch's or an attach's `smartStep`), and the launch
  // configuration only when the root cannot say.
  it.each<[string, StepperSetup, boolean]>([
    ['the root steps through skipped code and the configuration has no smartStep (an attach root)', { rootSteps: () => true, launchConfig: { request: 'attach', port: 9229 } }, true],
    ['the root does not, though the configuration asked for smartStep', { rootSteps: () => false, launchConfig: { smartStep: true } }, false],
    ['the root cannot say and the configuration asked for smartStep', { rootSteps: () => undefined, launchConfig: { smartStep: true } }, true],
    ['the root cannot say and the configuration did not ask', { rootSteps: () => undefined, launchConfig: { smartStep: false } }, false],
    ['nothing is wired to ask the root and the configuration asked for smartStep', { launchConfig: { smartStep: true } }, true],
    ['nothing is wired to ask the root and there is no configuration', {}, false]
  ])("takes the session's choice from the root: %s", async (_case, setup, serves) => {
    await pausedChild(setup);

    const stepped = connections.stepRequest('child-1', 'next', STEP);

    expect(stepped !== null).toBe(serves);
    await stepped;
  });

  it("withholds the child's stopped and continued events while a step is in flight, and reports one stopped for the step", async () => {
    const cdp = await pausedChild();
    await connections.stepRequest('child-1', 'next', STEP);

    // V8 resumes and lands on the next line; js-debug reports both, the
    // landing as a pause it did not ask for.
    cdp.resumed();
    childClient.emit('continued', { threadId: 1, allThreadsContinued: false });
    cdp.paused('step', 2);
    childClient.emit('stopped', { reason: 'pause', description: 'Paused on debugger statement', threadId: 1 });
    await vi.waitFor(() => expect(childEvents()).not.toHaveLength(0));

    // One `stopped`, the stepper's, under the child's session; nothing of js-debug's.
    expect(childEvents()).toEqual([
      { event: 'stopped', body: expect.objectContaining({ reason: 'step', threadId: 1 }) }
    ]);

    // With no step in flight the child's events are forwarded as they are.
    sent.length = 0;
    childClient.emit('continued', { threadId: 1, allThreadsContinued: true });
    childClient.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] });
    expect(childEvents()).toEqual([
      { event: 'continued', body: { threadId: 1, allThreadsContinued: true } },
      { event: 'stopped', body: { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] } }
    ]);
  });

  it.each(['exited', 'terminated', 'transportLost', 'close'])('discards private fork events at %s', async end => {
    await pausedChild();
    await connections.stepRequest('child-1', 'next', STEP);
    childClient.emit('continued', { threadId: 1 });
    childClient.emit('stopped', { reason: 'breakpoint', threadId: 1 });
    childClient.emit(end, {});
    const terminal = end === 'exited' || end === 'terminated';
    await vi.waitFor(() => expect(childEvents().map(e => e.event)).toEqual(
      terminal ? [end] : []
    ));
    expect(connections.stepRequest('child-1', 'next', STEP)).toBeNull();
  });

  it('a request that resumes the child ends a step in flight; any other request leaves it', async () => {
    const cdp = await pausedChild();
    await connections.stepRequest('child-1', 'next', STEP);
    cdp.resumed();
    cdp.paused('step', 2);
    await connections.beforeRequest('child-1', 'threads');
    childClient.emit('stopped', { reason: 'pause', threadId: 1 });
    // Still the step's: withheld.
    expect(childEvents()).toEqual([]);

    await connections.beforeRequest('child-1', 'continue');
    childClient.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] });
    expect(childEvents()).toEqual([
      expect.objectContaining({ event: 'proxyStepWalkEnded' }),
      { event: 'stopped', body: { reason: 'pause', threadId: 1 } },
      { event: 'stopped', body: { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] } }
    ]);
    // A session this worker does not know has nothing to end.
    await expect(connections.beforeRequest('nobody', 'continue')).resolves.toBeUndefined();
  });

  it("close() sends the clear that takes the proxy's things out of a child before the disconnect that releases it (issue #1212)", async () => {
    // js-debug cannot end a target it adopted: closing a child releases it,
    // whatever terminateDebuggee says. The adapter's disconnect takes the
    // child's CDP socket with it, so the clear is on the wire first.
    const cdp = await pausedChild();
    const manager = (connections as unknown as { options: { adoption: ChildAdoptionDeps } }).options.adoption.connectionManager as unknown as {
      disconnect: ReturnType<typeof vi.fn>;
    };
    let evaluatesAtDisconnect = -1;
    let disposedAtDisconnect: boolean | undefined;
    manager.disconnect.mockImplementation(async () => {
      evaluatesAtDisconnect = cdp.sent.filter((m) => m === 'Runtime.evaluate').length;
      disposedAtDisconnect = cdp.disposed;
    });
    const evaluatesBefore = cdp.sent.filter((m) => m === 'Runtime.evaluate').length;

    await connections.close('child-1', { terminateDebuggee: true });

    // One more evaluation than the attach's flush: the clear, sent before the disconnect.
    expect(evaluatesAtDisconnect).toBeGreaterThan(evaluatesBefore);
    expect(disposedAtDisconnect).toBe(true);
    expect(cdp.disposed).toBe(true);
  });

  it("close() takes the stepper off the child's CDP socket and closes the socket", async () => {
    const cdp = await pausedChild();
    // The stepper and the logpoint channel listen on the one socket.
    expect(cdp.listenerCount('cdp-event')).toBe(2);

    await connections.close('child-1', { terminateDebuggee: true });

    // By close() itself: this client never reports its connection closed.
    expect(cdp.listenerCount('cdp-event')).toBe(0);
    expect(cdp.disposed).toBe(true);
  });

  it("a child connection that closes by itself takes its stepper and CDP socket down with it", async () => {
    const cdp = await pausedChild();
    expect(cdp.listenerCount('cdp-event')).toBe(2);

    childClient.emit('close');

    expect(cdp.listenerCount('cdp-event')).toBe(0);
    expect(cdp.disposed).toBe(true);
    expect(connections.has('child-1')).toBe(false);
  });

  it('disposes the child\'s CDP socket when subscribe or Debugger.enable fails after connect', async () => {
    build({ rootSteps: () => true });
    const origFactory = (connections as unknown as { options: { cdpClientFactory?: () => CdpProxyClient } }).options.cdpClientFactory!;
    (connections as unknown as { options: { cdpClientFactory?: () => CdpProxyClient } }).options.cdpClientFactory = () => {
      const cdp = origFactory() as unknown as FakeCdpClient;
      cdp.send = async (method: string): Promise<unknown> => {
        cdp.sent.push(method);
        if (method === 'Debugger.enable') {
          throw new Error('Debugger.enable failed');
        }
        return {};
      };
      return cdp as unknown as CdpProxyClient;
    };

    await adoptChild();
    await vi.waitFor(() => expect(cdpClients[0]?.disposed).toBe(true));

    expect(cdpClients[0].listenerCount('cdp-event')).toBe(0);
    expect(connections.stepRequest('child-1', 'next', STEP)).toBeNull();
  });

  describe("the child's own logpoint channel (issue #1212)", () => {
    /** What the parent process was sent for the child, events and its closed status, in order. */
    const childTraffic = () =>
      sent
        .filter((m) => m.sessionId === 'child-1' && (m.type === 'dapEvent' || m.status === 'dap_connection_closed'))
        .map((m) => (m.type === 'dapEvent' ? m.event : m.status));
    const outputs = () =>
      childEvents()
        .filter((e) => e.event === 'output')
        .map((e) => (e.body as { output: string }).output);

    it('asks for the socket as soon as configurationDone is answered, before the attach is', async () => {
      // The adapter lets the child run right before it answers the attach.
      build({ rootSteps: () => true });
      const order: string[] = [];
      const manager = (connections as unknown as { options: { adoption: ChildAdoptionDeps } }).options.adoption.connectionManager as unknown as {
        sendAttachRequest: ReturnType<typeof vi.fn>;
        sendConfigurationDone: ReturnType<typeof vi.fn>;
      };
      let answerAttach!: () => void;
      manager.sendAttachRequest.mockImplementation(() => new Promise<void>((resolve) => { answerAttach = resolve; }));
      manager.sendConfigurationDone.mockImplementation(async () => { order.push('configurationDone answered'); });
      const proxy = childClient.sendRequest.getMockImplementation()!;
      childClient.sendRequest.mockImplementation(async (command: string, ...rest: unknown[]) => {
        if (command === 'requestCDPProxy') {
          order.push('requestCDPProxy');
        }
        return proxy(command, ...rest);
      });

      root.emit('child-report', {
        request: { seq: 7, type: 'request', command: 'startDebugging', arguments: { request: 'launch', configuration: jsConfiguration } },
        report: jsReport
      });
      const reportId = sent.filter((m) => m.status === 'child_reported').at(-1)!.reportId as string;
      let adopted = false;
      const adopting = connections.adopt('child-1', { reportId, breakpoints: [] }).then(() => { adopted = true; });
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');

      // The binding is in while the attach is still unanswered.
      await vi.waitFor(() => expect(cdpClients[0]?.sent).toContain('Runtime.addBinding'));
      expect(adopted).toBe(false);
      expect(order).toEqual(['configurationDone answered', 'requestCDPProxy']);

      answerAttach();
      await adopting;
      expect(cdpClients).toHaveLength(1);
    });

    it("reports a logpoint the child hit as the child's own output", async () => {
      build({ rootSteps: () => true });
      await adoptChild();
      const cdp = await stepperOnItsSocket();

      cdp.logpoint('worker n=3');
      cdp.emit('cdp-event', 'Runtime.bindingCalled', { name: 'someoneElse', payload: 'not ours', executionContextId: 1 });

      expect(childEvents().filter((e) => e.event === 'output')).toEqual([
        { event: 'output', body: { category: 'console', output: 'worker n=3\n' } }
      ]);
      // Under the child's id only: it is that process that hit it.
      expect(sent.filter((m) => m.type === 'dapEvent' && m.event === 'output' && m.sessionId !== 'child-1')).toEqual([]);
    });

    it("holds the child's end behind its last lines: they leave first, then exited, terminated and the closed status", async () => {
      build({ rootSteps: () => true });
      await adoptChild();
      const cdp = await stepperOnItsSocket();
      let answerBarrier!: () => void;
      cdp.held.set('JsDebug.mcpDebuggerBarrier', new Promise<void>((resolve) => { answerBarrier = resolve; }));
      sent.length = 0;

      // Measured: the adapter's `terminated` arrives about 1 ms before the
      // process's last line does, on the other socket.
      childClient.emit('terminated', {});
      childClient.emit('exited', { exitCode: 0 });
      childClient.emit('close');
      await vi.waitFor(() => expect(cdp.sent).toContain('JsDebug.mcpDebuggerBarrier'));
      cdp.logpoint('last line');

      // Nothing of the end has left yet, and the connection still counts as live.
      expect(childTraffic()).toEqual(['output']);
      expect(connections.has('child-1')).toBe(true);
      expect(cdp.disposed).toBe(false);

      answerBarrier();
      await vi.waitFor(() => expect(connections.has('child-1')).toBe(false));

      expect(childTraffic()).toEqual(['output', 'exited', 'terminated', 'dap_connection_closed']);
      expect(outputs()).toEqual(['last line\n']);
      expect(sent.find((m) => m.status === 'dap_connection_closed')).toMatchObject({ sessionId: 'child-1', expected: true });
      expect(cdp.disposed).toBe(true);
    });

    it('a child that ends while its socket is still opening has its end reported, not hung', async () => {
      build({ rootSteps: () => true });
      let answerProxy!: (value: unknown) => void;
      childClient.sendRequest.mockImplementation(async (command: string) => {
        if (command === 'requestCDPProxy') {
          return new Promise((resolve) => { answerProxy = resolve; });
        }
        return { body: {} };
      });
      await adoptChild();
      await vi.waitFor(() => expect(answerProxy).toBeDefined());
      sent.length = 0;

      childClient.emit('terminated', {});
      childClient.emit('close');
      // The adapter answers the request of a target that is gone with an error.
      answerProxy({ body: {} });

      await vi.waitFor(() => expect(connections.has('child-1')).toBe(false));
      // Its end, in order; it holds no logpoint, so there is nothing to tell it about its channel.
      expect(childTraffic()).toEqual(['terminated', 'dap_connection_closed']);
      expect(cdpClients).toHaveLength(0);
    });

    /** A child whose `requestCDPProxy` the adapter answers with no address: its channel never comes up. */
    async function adoptWithoutChannel(breakpoints: Array<Record<string, unknown>>): Promise<void> {
      build({ rootSteps: () => true });
      childClient.sendRequest.mockImplementation(async () => ({ body: {} }));
      root.emit('child-report', {
        request: { seq: 7, type: 'request', command: 'startDebugging', arguments: { request: 'launch', configuration: jsConfiguration } },
        report: jsReport
      });
      const reportId = sent.filter((m) => m.status === 'child_reported').at(-1)!.reportId as string;
      const adopting = connections.adopt('child-1', { reportId, breakpoints: breakpoints as never });
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      await adopting;
      await new Promise((resolve) => setImmediate(resolve));
    }

    it('a child adopted with a logpoint is told when its channel cannot be opened; one adopted without is not', async () => {
      await adoptWithoutChannel([{ file: '/abs/child.js', line: 3 }]);
      expect(outputs()).toEqual([]);

      await adoptWithoutChannel([{ file: '/abs/child.js', line: 3 }, { file: '/abs/child.js', line: 5, logMessage: 'n={n}' }]);
      expect(outputs()).toHaveLength(1);
      expect(outputs()[0]).toMatch(/^\[mcp-debugger\] Warning: logpoints that hit in this process are not delivered/);

      // An empty-string logMessage is still a logpoint (logpoints.toWire compiles it).
      await adoptWithoutChannel([{ file: '/abs/child.js', line: 5, logMessage: '' }]);
      expect(outputs()).toHaveLength(1);
    });

    it('still opens a CDP socket for the stepper when a policy enables stepping without the CDP bridge', async () => {
      build({
        policy: { ...JsDebugAdapterPolicy, functionBreakpointsVia: undefined } as AdapterPolicy,
        rootSteps: () => true
      });
      await adoptChild();
      const cdp = await stepperOnItsSocket();
      expect(cdp.sent).toEqual(['JsDebug.subscribe', 'Debugger.enable']);
      await connections.close('child-1', { terminateDebuggee: false });
      expect(cdp.disposed).toBe(true);
    });

    it('a logpoint set on a child later is noticed on its way to the adapter, in the form it travels in', async () => {
      await adoptWithoutChannel([]);
      // Other requests, and breakpoints that are not logpoints, say nothing.
      await connections.beforeRequest('child-1', 'threads', {});
      await connections.beforeRequest('child-1', 'setBreakpoints', { source: { path: '/abs/child.js' }, breakpoints: [{ line: 3, condition: 'n > 1' }] });
      expect(outputs()).toEqual([]);

      // The wire form: the logMessage is gone, the condition is the compiled logpoint.
      await connections.beforeRequest('child-1', 'setBreakpoints', {
        source: { path: '/abs/child.js' },
        breakpoints: [{ line: 5, condition: `(() => { ${JS_LOGPOINT_BINDING}('n'); return false; })()` }]
      });

      expect(outputs()).toHaveLength(1);
      expect(outputs()[0]).toMatch(/logpoints that hit in this process are not delivered/);
    });

    it("a held end whose message cannot be sent does not take the connection's removal with it", async () => {
      // The last link removes the connection, and a root's worker waits for that to exit.
      build({ rootSteps: () => true });
      await adoptChild();
      const cdp = await stepperOnItsSocket();
      let answerBarrier!: () => void;
      cdp.held.set('JsDebug.mcpDebuggerBarrier', new Promise<void>((resolve) => { answerBarrier = resolve; }));
      const sender = (connections as unknown as { options: { messageSender: { send: (message: unknown) => void } } }).options.messageSender;
      const deliver = sender.send;
      sender.send = (message: unknown) => {
        const m = message as Record<string, unknown>;
        if (m.type === 'dapEvent' && m.event === 'terminated') {
          throw new Error('channel closed');
        }
        deliver(message);
      };
      const empty = vi.fn();
      connections.on('empty', empty);
      sent.length = 0;

      childClient.emit('terminated', {});
      childClient.emit('close');
      await vi.waitFor(() => expect(cdp.sent).toContain('JsDebug.mcpDebuggerBarrier'));
      answerBarrier();

      await vi.waitFor(() => expect(connections.has('child-1')).toBe(false));
      expect(childTraffic()).toEqual(['dap_connection_closed']);
      expect(empty).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('a message held behind its end failed to send: channel closed'));
    });

    it('close() by this worker does not wait for a held end', async () => {
      build({ rootSteps: () => true });
      await adoptChild();
      const cdp = await stepperOnItsSocket();
      cdp.held.set('JsDebug.mcpDebuggerBarrier', new Promise<void>(() => undefined));
      childClient.emit('terminated', {});
      await vi.waitFor(() => expect(cdp.sent).toContain('JsDebug.mcpDebuggerBarrier'));

      await connections.close('child-1', { terminateDebuggee: false });

      expect(connections.has('child-1')).toBe(false);
      expect(cdp.disposed).toBe(true);
    });

    it('an adapter with no CDP socket per target reports the end as it comes', async () => {
      build({ policy: PythonAdapterPolicy, rootSteps: () => true });
      await adoptChild({ request: startDebugging(7), report });
      sent.length = 0;

      childClient.emit('terminated', {});
      childClient.emit('close');

      // In the same turn: nothing is held, nothing is asked.
      expect(childTraffic()).toEqual(['terminated', 'dap_connection_closed']);
      expect(cdpClients).toHaveLength(0);
    });

    it('an adoption that fails after the socket was asked for closes it', async () => {
      build({ rootSteps: () => true });
      const manager = (connections as unknown as { options: { adoption: ChildAdoptionDeps } }).options.adoption.connectionManager as unknown as {
        sendAttachRequest: ReturnType<typeof vi.fn>;
        sendConfigurationDone: ReturnType<typeof vi.fn>;
      };
      let failAttach!: (error: Error) => void;
      manager.sendAttachRequest.mockImplementation(() => new Promise<void>((_, reject) => { failAttach = reject; }));
      manager.sendConfigurationDone.mockImplementation(async () => undefined);
      root.emit('child-report', {
        request: { seq: 7, type: 'request', command: 'startDebugging', arguments: { request: 'launch', configuration: jsConfiguration } },
        report: jsReport
      });
      const reportId = sent.filter((m) => m.status === 'child_reported').at(-1)!.reportId as string;
      const adopting = connections.adopt('child-1', { reportId, breakpoints: [] });
      adopting.catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      childClient.emit('initialized');
      const cdp = await stepperOnItsSocket();

      failAttach(new Error('attach refused'));

      await expect(adopting).rejects.toThrow('attach refused');
      expect(cdp.disposed).toBe(true);
      expect(cdp.listenerCount('cdp-event')).toBe(0);
    });
  });

  it('does not open a CDP socket when the child closes while requestCDPProxy is still in flight', async () => {
    build({ rootSteps: () => true });
    let resolveProxy!: (value: unknown) => void;
    childClient.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'requestCDPProxy') {
        return new Promise((resolve) => { resolveProxy = resolve; });
      }
      return { body: {} };
    });

    await adoptChild();
    await vi.waitFor(() => expect(resolveProxy).toBeDefined());
    await connections.close('child-1', { terminateDebuggee: true });
    resolveProxy({ body: cdpAddress });
    await new Promise((resolve) => setImmediate(resolve));

    expect(cdpClients).toHaveLength(0);
  });

  /**
   * The order of a tree's ends (issue #1541), through ChildConnections and
   * the worker's shared scheduler. Several connections, each its own client;
   * a session listed in `stuck` never answers `requestCDPProxy`, so its CDP
   * attach is still in flight when it ends and its settle waits its bound.
   * The root's end is a slot on the same scheduler, as the worker enqueues it.
   */
  describe("the order of a tree's ends (issue #1541)", () => {
    let ends: TreeEndScheduler;
    let clients: Map<string, ReturnType<typeof createMockDapClient>>;
    let stuck: Set<string>;
    let onSend: ((message: Record<string, unknown>) => void) | undefined;
    let seq: number;
    let manager: { disconnect: ReturnType<typeof vi.fn> };

    const label = (id: string) => `child:${id.slice(0, 8)}`;
    const ends_ = () =>
      sent
        .filter((m) => (m.type === 'dapEvent' && (m.event === 'terminated' || m.event === 'exited' || m.event === 'stopped' || m.event === 'output')) || m.type === 'error')
        .map((m) => `${m.sessionId as string}:${m.type === 'error' ? 'error' : (m.event as string)}`);

    function tree(): void {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      logger.warn.mockClear();
      sent.length = 0;
      cdpClients = [];
      seq = 100;
      onSend = undefined;
      stuck = new Set();
      clients = new Map();
      ends = new TreeEndScheduler();
      root = createMockDapClient();
      const clientFor = (traceLabel: string) => {
        const client = createMockDapClient();
        client.sendRequest.mockImplementation(async (command: string) => {
          if (command === 'requestCDPProxy') {
            return stuck.has(traceLabel) ? new Promise(() => undefined) : { body: cdpAddress };
          }
          return { body: {} };
        });
        clients.set(traceLabel, client);
        return client;
      };
      let resolveAttach: () => void = () => undefined;
      const connectionManager = {
        initializeSession: vi.fn(async () => ({ supportsConfigurationDoneRequest: true })),
        sendAttachRequest: vi.fn(() => new Promise<void>((resolve) => { resolveAttach = resolve; })),
        setExceptionBreakpoints: vi.fn(async () => ({ body: {} })),
        setBreakpoints: vi.fn(async () => ({ body: { breakpoints: [] } })),
        sendConfigurationDone: vi.fn(async () => { resolveAttach(); }),
        disconnect: vi.fn(async () => ({ answered: true }))
      };
      manager = connectionManager;
      connections = new ChildConnections({
        messageSender: {
          send: (message: unknown) => {
            sent.push(message as Record<string, unknown>);
            onSend?.(message as Record<string, unknown>);
          }
        },
        logger,
        endScheduler: ends,
        cdpClientFactory: () => {
          const cdp = new FakeCdpClient();
          cdpClients.push(cdp);
          return cdp as unknown as CdpProxyClient;
        },
        adoption: {
          dapClientFactory: { create: vi.fn((_h: string, _p: number, _policy: unknown, options?: { traceLabel?: string }) => clientFor(options?.traceLabel ?? 'unlabelled')) } as unknown as IDapClientFactory,
          connectionManager: connectionManager as unknown as ChildAdoptionDeps['connectionManager'],
          policy: JsDebugAdapterPolicy,
          host: '127.0.0.1',
          port: 9229,
          adapterId: 'pwa-node',
          breakOnExceptions: 'none',
          stepsThroughSkippedCode: () => true
        }
      });
      connections.attach(root, 'js-root');
    }

    /** The adapter reports a process on `on` (the root by default); the parent process adopts it as `id`. */
    function report(on: ReturnType<typeof createMockDapClient>, targetId: string): string {
      const configuration = { ...jsConfiguration, __pendingTargetId: targetId };
      on.emit('child-report', {
        request: { seq: seq++, type: 'request', command: 'startDebugging', arguments: { request: 'launch', configuration } },
        report: { targetId, name: targetId, configuration }
      });
      return sent.filter((m) => m.status === 'child_reported').at(-1)!.reportId as string;
    }

    async function adopt(id: string, reportId: string): Promise<ReturnType<typeof createMockDapClient>> {
      const adopting = connections.adopt(id, { reportId, breakpoints: [] });
      await new Promise((resolve) => setImmediate(resolve));
      clients.get(label(id))!.emit('initialized');
      await adopting;
      return clients.get(label(id))!;
    }

    async function child(id: string, on = root, options: { stuck?: boolean } = {}): Promise<ReturnType<typeof createMockDapClient>> {
      if (options.stuck) stuck.add(label(id));
      return adopt(id, report(on, `target-${id}`));
    }

    /** The root's end, as the worker enqueues it on the shared scheduler. */
    function rootEnds(): void {
      ends.enqueue({
        key: 'js-root', ancestors: [], work: 'end',
        release: () => { sent.push({ type: 'dapEvent', sessionId: 'js-root', event: 'terminated' }); }
      });
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("a grandchild's stalled end read before its parent's leaves first and the parent's after it; a sibling is not held, and the root waits for both", async () => {
      tree();
      const a = await child('childA01');
      const g = await child('childG01', a, { stuck: true });
      const b = await child('childB01');
      g.emit('terminated', {});
      a.emit('terminated', {});
      b.emit('terminated', {});
      rootEnds();
      await vi.advanceTimersByTimeAsync(10);
      expect(ends_()).toEqual(['childB01:terminated']);

      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childB01:terminated', 'childG01:terminated', 'childA01:terminated', 'js-root:terminated']);
      expect(ends.pendingCount()).toBe(0);
    });

    it('hoists exited into the first open batch even after another terminated', async () => {
      tree();
      const a = await child('childA01');
      a.emit('terminated', {});
      a.emit('output', { category: 'stdout', output: 'between ends\n' });
      a.emit('terminated', {});
      a.emit('exited', { exitCode: 0 });
      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childA01:exited', 'childA01:terminated', 'childA01:output', 'childA01:terminated']);
    });

    it("a live ancestor's events are not held behind its grandchild's stalled end", async () => {
      tree();
      const a = await child('childA01');
      const g = await child('childG01', a, { stuck: true });
      g.emit('terminated', {});
      a.emit('stopped', { reason: 'breakpoint', threadId: 1 });
      a.emit('output', { category: 'stdout', output: 'still alive\n' });
      // In the same turn: the parent has not ended, nothing of it waits.
      expect(ends_()).toEqual(['childA01:stopped', 'childA01:output']);
      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childA01:stopped', 'childA01:output', 'childG01:terminated']);
    });

    it('a session whose intermediate ancestor is gone still holds the ancestors that survive (lineage through a throwaway release)', async () => {
      tree();
      const a = await child('childA01');
      const p = await child('childP01', a);
      // P reports a process, then its socket goes before the report is answered.
      const heldOnP = report(p, 'target-throwaway');
      p.emit('close');
      expect(connections.has('childP01')).toBe(false);
      // The report is released by a throwaway connection, on which the adapter
      // reports one more process: a child of P, and so of A and the root.
      expect(connections.release(heldOnP, 'over the cap')).toBe(true);
      const throwaway = [...clients.entries()].find(([name]) => name.startsWith('release:'))![1];
      stuck.add(label('childQ01'));
      await adopt('childQ01', report(throwaway, 'target-childQ01'));

      clients.get(label('childQ01'))!.emit('terminated', {});
      a.emit('terminated', {});
      await vi.advanceTimersByTimeAsync(10);
      expect(ends_()).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childQ01:terminated', 'childA01:terminated']);
    });

    it('two stalled forks ending together leave together at the settle bound, and the root right after them', async () => {
      tree();
      const a = await child('childA01', root, { stuck: true });
      const b = await child('childB01', root, { stuck: true });
      a.emit('terminated', {});
      b.emit('terminated', {});
      rootEnds();
      await vi.advanceTimersByTimeAsync(499);
      expect(ends_()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(ends_()).toEqual(['childA01:terminated', 'childB01:terminated', 'js-root:terminated']);
    });

    it("a fork's error read after its end waits for that end", async () => {
      tree();
      const a = await child('childA01', root, { stuck: true });
      a.emit('terminated', {});
      a.emit('error', new Error('read ECONNRESET'));
      expect(ends_()).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childA01:terminated', 'childA01:error']);
    });

    it('a batch whose hoisted exited fails to send still tries its terminated, once', async () => {
      tree();
      const a = await child('childA01', root, { stuck: true });
      a.emit('terminated', {});
      a.emit('exited', { exitCode: 0 });
      let exitedTries = 0;
      onSend = (m) => {
        if (m.event === 'exited') {
          exitedTries++;
          throw new Error('channel closed');
        }
      };
      await vi.advanceTimersByTimeAsync(500);
      expect(exitedTries).toBe(1);
      expect(ends_()).toEqual(['childA01:exited', 'childA01:terminated']);
      expect(sent.filter((m) => m.event === 'terminated')).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('a message held behind its end failed to send: channel closed'));
      expect(ends.pendingCount()).toBe(0);
    });

    it('an exited sent on its own is not sent again, and a terminated read after it gets a batch of its own, sent once', async () => {
      tree();
      const a = await child('childA01', root, { stuck: true });
      a.emit('exited', { exitCode: 3 });
      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childA01:exited']);
      a.emit('terminated', {});
      await vi.advanceTimersByTimeAsync(10);
      expect(ends_()).toEqual(['childA01:exited', 'childA01:terminated']);
      expect(ends.pendingCount()).toBe(0);
    });

    it('under debugpy (no CDP socket), a child whose descendant still has end work pending holds its end and closed status behind it', async () => {
      tree();
      const policy = (connections as unknown as { options: { adoption: ChildAdoptionDeps } }).options.adoption;
      policy.policy = PythonAdapterPolicy;
      const a = await child('childA01');
      let release!: () => void;
      ends.enqueue({ key: 'stalled', ancestors: ['childA01', 'js-root'], work: 'end', ready: () => new Promise<void>((r) => { release = r; }), release: () => undefined });
      a.emit('terminated', {});
      a.emit('close');
      expect(ends_()).toEqual([]);
      expect(sent.filter((m) => m.status === 'dap_connection_closed')).toEqual([]);
      release();
      await vi.advanceTimersByTimeAsync(1);
      expect(ends_()).toEqual(['childA01:terminated']);
      expect(sent.filter((m) => m.status === 'dap_connection_closed')).toEqual([expect.objectContaining({ sessionId: 'childA01', expected: true })]);
      expect(cdpClients).toHaveLength(0);
    });

    it('a send that re-enters with more of the same session leaves it behind the batch being sent', async () => {
      tree();
      const a = await child('childA01', root, { stuck: true });
      a.emit('terminated', {});
      a.emit('exited', { exitCode: 0 });
      onSend = (m) => {
        if (m.event === 'exited') a.emit('output', { category: 'stdout', output: 'late\n' });
      };
      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childA01:exited', 'childA01:terminated', 'childA01:output']);
    });

    it.each([
      ['a close', { terminateDebuggee: false }],
      ['a reap', { terminateDebuggee: false, reap: true }]
    ] as const)("%s of a parent whose end waits for its grandchild sends that end before it answers, and leaves the grandchild's wait alone", async (_case, options) => {
      tree();
      // An answered disconnect without a turn to spare: what the close sent
      // by then is what its own join made it send, not what time allowed.
      manager.disconnect.mockImplementation(() => ({ answered: true }));
      const a = await child('childA01');
      const g = await child('childG01', a, { stuck: true });
      g.emit('terminated', {});
      a.emit('terminated', {});
      await vi.advanceTimersByTimeAsync(10);
      // Held: the parent's end waits for its grandchild's.
      expect(ends_()).toEqual([]);

      // The connection's socket is shut after the close has joined its sends
      // and before it answers: what had left by then is fixed there.
      let sentWhenShut: string[] | undefined;
      a.shutdown.mockImplementation(() => { sentWhenShut = ends_(); });
      const closing = connections.close('childA01', options);
      await vi.advanceTimersByTimeAsync(10);
      await closing;
      expect(sentWhenShut).toEqual(['childA01:terminated']);
      expect(connections.has('childA01')).toBe(false);

      // The grandchild was not cut: its end still waits for its own settle.
      await vi.advanceTimersByTimeAsync(479);
      expect(ends_()).toEqual(['childA01:terminated']);
      await vi.advanceTimersByTimeAsync(10);
      expect(ends_()).toEqual(['childA01:terminated', 'childG01:terminated']);
      expect(ends.pendingCount()).toBe(0);
      expect(ends.laneCount()).toBe(0);
    });

    it('a close whose service teardown throws still removes the connection and leaves no lane behind', async () => {
      tree();
      const a = await child('childA01', root, { stuck: true });
      a.emit('terminated', {});
      const connection = (connections as unknown as { clients: Map<string, { services?: { detach(): void } }> }).clients.get('childA01')!;
      connection.services!.detach = () => { throw new Error('socket already gone'); };
      await expect(connections.close('childA01', { terminateDebuggee: false })).rejects.toThrow('socket already gone');
      expect(connections.has('childA01')).toBe(false);
      expect(connections.liveCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10);
      expect(ends.pendingCount()).toBe(0);
      expect(ends.laneCount()).toBe(0);
    });

    it("a second terminated read after other events of the session, while its first end is held, keeps the session's read order", async () => {
      tree();
      const a = await child('childA01', root, { stuck: true });
      a.emit('terminated', { restart: false });
      a.emit('output', { category: 'stdout', output: 'between\n' });
      a.emit('terminated', { restart: false });
      await vi.advanceTimersByTimeAsync(500);
      expect(ends_()).toEqual(['childA01:terminated', 'childA01:output', 'childA01:terminated']);
      expect(ends.pendingCount()).toBe(0);
    });

    it("closeAll (graceful shutdown) sends every child's accepted end before it returns and leaves no bookkeeping", async () => {
      tree();
      const a = await child('childA01');
      const g = await child('childG01', a, { stuck: true });
      g.emit('terminated', {});
      a.emit('terminated', {});
      await vi.advanceTimersByTimeAsync(10);
      expect(ends_()).toEqual([]);

      await connections.closeAll('worker shutdown');

      // In the order closeAll closes them (adoption order): each close is the
      // explicit-close exception, so the parent's end does not wait for its
      // grandchild's once its own close has begun.
      expect(ends_()).toEqual(['childA01:terminated', 'childG01:terminated']);
      expect(connections.liveCount()).toBe(0);
      expect(ends.pendingCount()).toBe(0);
      expect(ends.laneCount()).toBe(0);
    });
  });
});

describe('ChildConnections: release confirmation outcomes (issue #1221)', () => {
  it('confirms a reject-request release when the reporting client acknowledges it, and marks unconfirmed when the socket cannot write', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const connections = new ChildConnections({
      messageSender: { send: (m) => sent.push(m as unknown as Record<string, unknown>) },
      logger,
      adoption: {
        dapClientFactory: { create: vi.fn() },
        connectionManager: {
          initializeSession: vi.fn(),
          sendAttachRequest: vi.fn(),
          setExceptionBreakpoints: vi.fn(),
          setBreakpoints: vi.fn(),
          sendConfigurationDone: vi.fn(),
          disconnect: vi.fn()
        },
        policy: PythonAdapterPolicy,
        host: '127.0.0.1',
        port: 5678,
        adapterId: 'python'
      }
    });
    const rootClient = new EventEmitter() as EventEmitter & {
      respondToReverseRequest: ReturnType<typeof vi.fn>;
    };
    rootClient.respondToReverseRequest = vi.fn(() => true);
    connections.attach(rootClient as never, 'root-1');

    rootClient.emit('child-report', {
      request: { seq: 1, type: 'request', command: 'startDebugging' },
      report: { targetId: '101', name: 'Subprocess 101', configuration: { subProcessId: 101 } }
    });
    const firstId = sent.find((m) => m.status === 'child_reported')!.reportId as string;
    await expect(connections.releaseWithConfirmation(firstId, 'cap')).resolves.toEqual({ held: true, released: true });

    rootClient.respondToReverseRequest.mockReturnValueOnce(false);
    rootClient.emit('child-report', {
      request: { seq: 2, type: 'request', command: 'startDebugging' },
      report: { targetId: '102', name: 'Subprocess 102', configuration: { subProcessId: 102 } }
    });
    const secondId = sent.filter((m) => m.status === 'child_reported').at(-1)!.reportId as string;
    await expect(connections.releaseWithConfirmation(secondId, 'cap')).resolves.toEqual({ held: true, released: false });
  });

  it('joins a failed throwaway-attach adoption outcome and reports unconfirmed when the throwaway attach fails', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const adoptClient = new EventEmitter() as EventEmitter & {
      connect: ReturnType<typeof vi.fn>;
      sendRequest: ReturnType<typeof vi.fn>;
      shutdown: ReturnType<typeof vi.fn>;
    };
    adoptClient.connect = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    adoptClient.sendRequest = vi.fn();
    adoptClient.shutdown = vi.fn();

    const failReleaseClient = new EventEmitter() as EventEmitter & {
      connect: ReturnType<typeof vi.fn>;
      sendRequest: ReturnType<typeof vi.fn>;
      shutdown: ReturnType<typeof vi.fn>;
    };
    failReleaseClient.connect = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    failReleaseClient.sendRequest = vi.fn();
    failReleaseClient.shutdown = vi.fn();

    const connections = new ChildConnections({
      messageSender: { send: (m) => sent.push(m as unknown as Record<string, unknown>) },
      logger,
      adoption: {
        dapClientFactory: {
          create: vi.fn().mockReturnValueOnce(adoptClient).mockReturnValueOnce(failReleaseClient)
        },
        connectionManager: {
          initializeSession: vi.fn(),
          sendAttachRequest: vi.fn(),
          setExceptionBreakpoints: vi.fn(),
          setBreakpoints: vi.fn(),
          sendConfigurationDone: vi.fn(),
          disconnect: vi.fn()
        },
        policy: JsDebugAdapterPolicy,
        host: '127.0.0.1',
        port: 9229,
        adapterId: 'pwa-node'
      }
    });
    const rootClient = new EventEmitter() as EventEmitter & {
      respondToReverseRequest: ReturnType<typeof vi.fn>;
    };
    rootClient.respondToReverseRequest = vi.fn(() => true);
    connections.attach(rootClient as never, 'root-js');

    rootClient.emit('child-report', {
      request: { seq: 7, type: 'request', command: 'startDebugging' },
      report: { targetId: 't-1', name: 'child.js [99]', configuration: { __pendingTargetId: 't-1' } }
    });
    const reportId = sent.find((m) => m.status === 'child_reported')!.reportId as string;

    await expect(connections.adopt('child-js', { reportId, breakpoints: [] })).rejects.toThrow('connect ECONNREFUSED');
    await expect(connections.releaseWithConfirmation(reportId, 'adoption failed')).resolves.toEqual({
      held: false,
      released: false
    });
  });

  it('marks the outcome closed: true when close() cancels an in-flight adoption', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const adoptClient = new EventEmitter() as EventEmitter & {
      connect: ReturnType<typeof vi.fn>;
      sendRequest: ReturnType<typeof vi.fn>;
      shutdown: ReturnType<typeof vi.fn>;
    };
    adoptClient.connect = vi.fn(() => new Promise<void>(() => {}));
    adoptClient.sendRequest = vi.fn();
    adoptClient.shutdown = vi.fn();

    const connections = new ChildConnections({
      messageSender: { send: (m) => sent.push(m as unknown as Record<string, unknown>) },
      logger,
      adoption: {
        dapClientFactory: { create: vi.fn().mockReturnValue(adoptClient) },
        connectionManager: {
          initializeSession: vi.fn(),
          sendAttachRequest: vi.fn(),
          setExceptionBreakpoints: vi.fn(),
          setBreakpoints: vi.fn(),
          sendConfigurationDone: vi.fn(),
          disconnect: vi.fn().mockResolvedValue({ answered: true })
        },
        policy: PythonAdapterPolicy,
        host: '127.0.0.1',
        port: 5678,
        adapterId: 'python'
      }
    });
    const rootClient = new EventEmitter() as EventEmitter & {
      respondToReverseRequest: ReturnType<typeof vi.fn>;
    };
    rootClient.respondToReverseRequest = vi.fn(() => true);
    connections.attach(rootClient as never, 'root-py');

    rootClient.emit('child-report', {
      request: { seq: 3, type: 'request', command: 'startDebugging' },
      report: { targetId: '103', name: 'Subprocess 103', configuration: { subProcessId: 103 } }
    });
    const reportId = sent.find((m) => m.status === 'child_reported')!.reportId as string;

    const adopting = connections.adopt('child-py', { reportId, breakpoints: [] });
    const closedAdoption = expect(adopting).rejects.toThrow('child session closed during adoption');
    await connections.close('child-py', { terminateDebuggee: true });
    await closedAdoption;

    await expect(connections.releaseWithConfirmation(reportId, 'adoption failed')).resolves.toEqual({
      held: false,
      released: false,
      closed: true
    });
  });

  it('joins a failed throwaway-attach adoption outcome and reports confirmed when the fallback throwaway attach succeeds (I4)', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const adoptClient = createMockDapClient();
    adoptClient.connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const okReleaseClient = createMockDapClient();
    okReleaseClient.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'attach') {
        setImmediate(() => okReleaseClient.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } }));
      }
      return { success: true, body: {} };
    });

    const connections = new ChildConnections({
      messageSender: { send: (m) => sent.push(m as unknown as Record<string, unknown>) },
      logger,
      adoption: {
        dapClientFactory: {
          create: vi.fn().mockReturnValueOnce(adoptClient).mockReturnValueOnce(okReleaseClient)
        },
        connectionManager: {
          initializeSession: vi.fn(),
          sendAttachRequest: vi.fn(),
          setExceptionBreakpoints: vi.fn(),
          setBreakpoints: vi.fn(),
          sendConfigurationDone: vi.fn(),
          disconnect: vi.fn()
        },
        policy: JsDebugAdapterPolicy,
        host: '127.0.0.1',
        port: 9229,
        adapterId: 'pwa-node'
      }
    });
    const rootClient = createMockDapClient();
    connections.attach(rootClient as never, 'root-js');

    rootClient.emit('child-report', {
      request: { seq: 7, type: 'request', command: 'startDebugging' },
      report: { targetId: 't-ok', name: 'child.js [101]', configuration: { __pendingTargetId: 't-ok' } }
    });
    const reportId = sent.find((m) => m.status === 'child_reported')!.reportId as string;

    await expect(connections.adopt('child-js', { reportId, breakpoints: [] })).rejects.toThrow('connect ECONNREFUSED');
    // Unlike an unknown report ({ held: false, released: false }), joining a
    // confirmed fallback release proves releaseWithConfirmation joined the outcome.
    await expect(connections.releaseWithConfirmation(reportId, 'adoption failed')).resolves.toEqual({
      held: false,
      released: true
    });
  });

  it('records and joins the letGoOnItsConnection outcome when adoption fails after configurationDone (I4)', async () => {
    const runLetGoCase = async (
      disconnectImpl: () => Promise<{ answered: boolean; error?: string }>,
      throwawaySucceeds = false
    ) => {
      const sent: Array<Record<string, unknown>> = [];
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const adoptClient = createMockDapClient();
      const fallbackClient = createMockDapClient();
      if (throwawaySucceeds) {
        fallbackClient.sendRequest.mockImplementation(async (command: string) => {
          if (command === 'attach') {
            setImmediate(() => fallbackClient.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } }));
          }
          return { success: true, body: {} };
        });
      } else {
        fallbackClient.connect.mockRejectedValue(new Error('throwaway failed'));
      }

      let rejectAttach!: (error: Error) => void;
      const sendConfigurationDone = vi.fn(async () => {});
      const connections = new ChildConnections({
        messageSender: { send: (m) => sent.push(m as unknown as Record<string, unknown>) },
        logger,
        adoption: {
          dapClientFactory: {
            create: vi.fn().mockReturnValueOnce(adoptClient).mockReturnValueOnce(fallbackClient)
          },
          connectionManager: {
            initializeSession: vi.fn().mockResolvedValue({}),
            sendAttachRequest: vi.fn(() => new Promise<void>((_, reject) => { rejectAttach = reject; })),
            setExceptionBreakpoints: vi.fn().mockResolvedValue({ body: {} }),
            setBreakpoints: vi.fn().mockResolvedValue({ body: { breakpoints: [] } }),
            sendConfigurationDone,
            disconnect: vi.fn().mockImplementation(disconnectImpl)
          },
          policy: JsDebugAdapterPolicy,
          host: '127.0.0.1',
          port: 9229,
          adapterId: 'pwa-node'
        }
      });
      const rootClient = createMockDapClient();
      connections.attach(rootClient as never, 'root-js');

      rootClient.emit('child-report', {
        request: { seq: 8, type: 'request', command: 'startDebugging' },
        report: { targetId: 't-letgo', name: 'child.js [102]', configuration: { __pendingTargetId: 't-letgo' } }
      });
      const reportId = sent.find((m) => m.status === 'child_reported')!.reportId as string;

      const adopting = connections.adopt('child-letgo', { reportId, breakpoints: [] });
      const failed = expect(adopting).rejects.toThrow('attach failed late');
      await new Promise((resolve) => setImmediate(resolve));
      adoptClient.emit('initialized');
      await vi.waitFor(() => expect(sendConfigurationDone).toHaveBeenCalled());
      rejectAttach(new Error('attach failed late'));
      await failed;

      return connections.releaseWithConfirmation(reportId, 'adoption failed');
    };

    // Disconnect acknowledged -> confirmed
    await expect(runLetGoCase(() => Promise.resolve({ answered: true, response: { success: true } }))).resolves.toEqual({
      held: false,
      released: true
    });
    // Disconnect unacknowledged and throwaway fallback fails -> unconfirmed
    await expect(runLetGoCase(() => Promise.resolve({ answered: false, error: 'socket closed' }), false)).resolves.toEqual({
      held: false,
      released: false
    });
  });

  it('answers { held: false, released: false } for a report that is neither held nor recorded', async () => {
    const connections = new ChildConnections({
      messageSender: { send: vi.fn() },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    });
    await expect(connections.releaseWithConfirmation('never-reported', 'cap')).resolves.toEqual({
      held: false,
      released: false
    });
  });

  it('evicts the oldest recorded release outcome once MAX_RECORDED_RELEASE_OUTCOMES (256) is reached', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const connections = new ChildConnections({
      messageSender: { send: (m) => sent.push(m as unknown as Record<string, unknown>) },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    });
    const rootClient = createMockDapClient();
    rootClient.respondToReverseRequest.mockReturnValue(true);
    connections.attach(rootClient as never, 'root-1');

    const reportIds: string[] = [];
    for (let i = 0; i < 257; i += 1) {
      rootClient.emit('child-report', {
        request: { seq: i + 1, type: 'request', command: 'startDebugging' },
        report: { targetId: String(i), name: `Subprocess ${i}`, configuration: { subProcessId: i } }
      });
      const id = sent.at(-1)!.reportId as string;
      reportIds.push(id);
      await expect(connections.releaseWithConfirmation(id, 'cap')).resolves.toEqual({ held: true, released: true });
    }

    // The 1st entry was evicted when the 257th was recorded; the 2nd and 257th remain.
    await expect(connections.releaseWithConfirmation(reportIds[0], 'retry')).resolves.toEqual({ held: false, released: false });
    await expect(connections.releaseWithConfirmation(reportIds[1], 'retry')).resolves.toEqual({ held: false, released: true });
    await expect(connections.releaseWithConfirmation(reportIds[256], 'retry')).resolves.toEqual({ held: false, released: true });
  });

  it('marks a reject-request release unconfirmed when the client lacks respondToReverseRequest or throws', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const connections = new ChildConnections({
      messageSender: { send: (m) => sent.push(m as unknown as Record<string, unknown>) },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    });

    // Client without respondToReverseRequest
    const bareClient = new EventEmitter();
    connections.attach(bareClient as never, 'root-bare');
    bareClient.emit('child-report', {
      request: { seq: 1, type: 'request', command: 'startDebugging' },
      report: { targetId: '201', name: 'Subprocess 201', configuration: { subProcessId: 201 } }
    });
    const bareId = sent.at(-1)!.reportId as string;
    await expect(connections.releaseWithConfirmation(bareId, 'cap')).resolves.toEqual({ held: true, released: false });

    // Client whose respondToReverseRequest throws
    const throwingClient = createMockDapClient();
    throwingClient.respondToReverseRequest.mockImplementationOnce(() => {
      throw new Error('socket destroyed');
    });
    connections.attach(throwingClient as never, 'root-throw');
    throwingClient.emit('child-report', {
      request: { seq: 2, type: 'request', command: 'startDebugging' },
      report: { targetId: '202', name: 'Subprocess 202', configuration: { subProcessId: 202 } }
    });
    const throwId = sent.at(-1)!.reportId as string;
    await expect(connections.releaseWithConfirmation(throwId, 'cap')).resolves.toEqual({ held: true, released: false });
  });

  it('returns false from releaseByThrowaway when the worker has no adoption dependencies', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const connections = new ChildConnections({
      messageSender: { send: vi.fn() },
      logger
    });
    const releaseByThrowaway = (connections as unknown as {
      releaseByThrowaway(held: unknown, reason: string): Promise<boolean>;
    }).releaseByThrowaway.bind(connections);

    await expect(
      releaseByThrowaway(
        {
          request: { seq: 1, type: 'request', command: 'startDebugging' },
          report: { targetId: 't-no-deps', name: 'child.js [1]', configuration: {} },
          client: createMockDapClient(),
          connectionSessionId: 'root-js',
          timer: setTimeout(() => {}, 0)
        },
        'cap'
      )
    ).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cannot be released: this worker opens no connections; it stays parked'));
  });
});
