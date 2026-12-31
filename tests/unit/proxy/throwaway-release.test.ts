/**
 * The throwaway release (issues #501, #1082): the sequence that lets a
 * js-debug pending target run undebugged — attach with its id, let the
 * resume land, detach with the target kept — on a client it always shuts
 * down, never throwing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { JsDebugAdapterPolicy } from '@debugmcp/shared';
import { releaseByThrowawayAttach, releaseByThrowawayAttachWithOutcome } from '../../../src/proxy/throwaway-release.js';
import { DapResponseError } from '../../../src/proxy/dap-response-error.js';
import { EndingLatch } from '../../../src/proxy/ending-latch.js';
import { createMockDapClient } from '../../test-utils/mocks/dap-client.js';

const logger = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
const attachArguments = { type: 'pwa-node', request: 'attach', __pendingTargetId: 'fork-1', continueOnAttach: true };

describe('releaseByThrowawayAttach', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('connects, initializes, configures, attaches, waits for the ready signal, detaches with the target kept, and shuts down', async () => {
    const client = createMockDapClient();
    client.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'attach') {
        // js-debug posts `thread` once the target runs: the ready signal.
        setImmediate(() => client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } }));
      }
      return { success: true, body: {} };
    });

    const released = await releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });

    expect(released).toBe(true);
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.sendRequest.mock.calls.map(([command]) => command)).toEqual(['initialize', 'configurationDone', 'attach', 'disconnect']);
    expect(client.sendRequest).toHaveBeenCalledWith('initialize', expect.objectContaining({ adapterID: 'pwa-node', clientID: 'mcp-release-fork-1' }), 5000);
    expect(client.sendRequest).toHaveBeenCalledWith('attach', attachArguments, 15000);
    expect(client.sendRequest).toHaveBeenCalledWith('disconnect', { terminateDebuggee: false }, 3000);
    expect(client.shutdown).toHaveBeenCalledWith('release complete');
  });

  it('detaches after the ready-signal window when the adapter posts nothing, and tolerates a refused configurationDone', async () => {
    vi.useFakeTimers();
    const client = createMockDapClient();
    client.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'configurationDone') {
        throw new Error('not required');
      }
      return { success: true, body: {} };
    });

    const releasing = releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });
    await vi.advanceTimersByTimeAsync(1_600);
    const released = await releasing;

    expect(released).toBe(true);
    expect(client.sendRequest).toHaveBeenCalledWith('disconnect', { terminateDebuggee: false }, 3000);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('configurationDone failed'));
  });

  it('reports failure without throwing when the attach is refused, and still shuts the client down', async () => {
    const client = createMockDapClient();
    client.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'attach') {
        throw new Error('no such pending target');
      }
      return { body: {} };
    });

    const released = await releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });

    expect(released).toBe(false);
    expect(client.sendRequest).not.toHaveBeenCalledWith('disconnect', expect.anything(), expect.anything());
    expect(client.shutdown).toHaveBeenCalledWith('release complete');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no such pending target'));
  });

  it('gives up on the whole sequence after its deadline', async () => {
    vi.useFakeTimers();
    const client = createMockDapClient();
    client.sendRequest.mockImplementation((command: string) =>
      command === 'attach' ? new Promise(() => {}) : Promise.resolve({ body: {} })
    );

    const releasing = releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger, timeoutMs: 2_000 });
    await vi.advanceTimersByTimeAsync(2_100);
    const released = await releasing;

    expect(released).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    expect(client.shutdown).toHaveBeenCalledWith('release complete');
  });

  it('contains a socket error while attach is pending and stops the release', async () => {
    vi.useFakeTimers();
    const client = createMockDapClient();
    client.sendRequest.mockImplementation((command: string) =>
      command === 'attach' ? new Promise(() => {}) : Promise.resolve({ body: {} })
    );
    const releasing = releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.sendRequest).toHaveBeenCalledWith('attach', attachArguments, 15000);

    // A connected MinimalDapClient emits socket failures on its EventEmitter.
    // Catch the old uncaught-error behavior so this regression cannot kill Vitest.
    let uncaught: unknown;
    try {
      client.emit('error', new Error('connection reset'));
    } catch (error) {
      uncaught = error;
    }
    await vi.advanceTimersByTimeAsync(0);
    const stoppedImmediately = client.shutdown.mock.calls.length > 0;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await releasing).toBe(false);
    expect(uncaught).toBeUndefined();
    expect(stoppedImmediately).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
    expect(client.sendRequest).not.toHaveBeenCalledWith('disconnect', expect.anything(), expect.anything());
    expect(client.listenerCount('error')).toBe(0);
    expect(client.listenerCount('close')).toBe(0);
  });

  it('does not continue the sequence when connect finishes after the deadline', async () => {
    vi.useFakeTimers();
    const client = createMockDapClient();
    let finishConnect!: () => void;
    client.connect.mockImplementation(() => new Promise<void>((resolve) => { finishConnect = resolve; }));
    const releasing = releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger, timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await releasing).toBe(false);

    finishConnect();
    await vi.advanceTimersByTimeAsync(0);
    const requestsAfterShutdown = client.sendRequest.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(requestsAfterShutdown).toBe(0);
    expect(client.sendRequest).not.toHaveBeenCalled();
    expect(client.shutdown).toHaveBeenCalledTimes(1);
  });

  it('observes a ready event delivered before the attach response', async () => {
    vi.useFakeTimers();
    const client = createMockDapClient();
    client.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'attach') {
        client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } });
      }
      return { success: true, body: {} };
    });
    const releasing = releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });
    await vi.advanceTimersByTimeAsync(0);
    const detachedImmediately = client.sendRequest.mock.calls.some(([command]) => command === 'disconnect');
    await vi.advanceTimersByTimeAsync(1_500);

    expect(await releasing).toBe(true);
    expect(detachedImmediately).toBe(true);
    expect(client.listenerCount('event')).toBe(0);
  });

  it('stops on connection close during configuration instead of attempting attach', async () => {
    vi.useFakeTimers();
    const client = createMockDapClient();
    client.sendRequest.mockImplementation((command: string) =>
      command === 'configurationDone' ? new Promise(() => {}) : Promise.resolve({ body: {} })
    );
    const releasing = releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });
    await vi.advanceTimersByTimeAsync(0);
    client.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(await releasing).toBe(false);
    expect(client.sendRequest.mock.calls.map(([command]) => command)).toEqual(['initialize', 'configurationDone']);
    expect(client.shutdown).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['error', 'close'])('contains a socket %s during the best-effort disconnect', async (event) => {
    const client = createMockDapClient();
    client.sendRequest.mockImplementation(async (command: string) => {
      if (command === 'attach') {
        client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } });
      } else if (command === 'disconnect') {
        setImmediate(() => client.emit(event, new Error('disconnected')));
        return new Promise(() => {});
      }
      return { body: {} };
    });

    expect(await releaseByThrowawayAttach({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger })).toBe(false);
    expect(client.shutdown).toHaveBeenCalledTimes(1);
    expect(client.listenerCount('error')).toBe(0);
    expect(client.listenerCount('close')).toBe(0);
  });

  describe('releaseByThrowawayAttachWithOutcome (issue #1543)', () => {
    it.each([{ body: {} }, { success: false, body: {} }])('does not confirm a resolved disconnect with %j', async reply => {
      const client = createMockDapClient();
      client.sendRequest.mockImplementation(async command => {
        if (command === 'attach') client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } });
        return command === 'disconnect' ? reply : { success: true };
      });
      const outcome = await releaseByThrowawayAttachWithOutcome({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });
      expect(outcome).toMatchObject({ attached: true, released: false, disconnect: { status: 'answered', response: reply } });
    });

    it('reports attached and disconnect answered on a normal throwaway release', async () => {
      const client = createMockDapClient();
      const disconnectReply = { seq: 4, type: 'response', request_seq: 4, command: 'disconnect', success: true, body: {} };
      client.sendRequest.mockImplementation(async (command: string) => {
        if (command === 'attach') {
          setImmediate(() => client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } }));
        }
        return command === 'disconnect' ? disconnectReply : { body: {} };
      });

      const outcome = await releaseByThrowawayAttachWithOutcome({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });

      expect(outcome).toEqual({
        act: expect.objectContaining({ outcome: 'answered', by: 'response' }),
        attached: true,
        released: true,
        disconnect: { status: 'answered', response: disconnectReply }
      });
    });

    it('keeps a decoded disconnect reply when the outer deadline interrupts the pending request', async () => {
      vi.useFakeTimers();
      const ending = new EndingLatch();
      const client = Object.assign(createMockDapClient(), { ending });
      client.sendRequest.mockImplementation(async command => {
        if (command !== 'disconnect') return { success: true };
        ending.submitted({ type: 'request', command, seq: 4 });
        ending.response({ type: 'response', command, seq: 5, request_seq: 4, success: true });
        return new Promise(() => {});
      });
      const releasing = releaseByThrowawayAttachWithOutcome({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger, timeoutMs: 2_000 });
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await releasing).released).toBe(true);
    });

    it('does not confirm a disconnect that times out inside the outer deadline', async () => {
      vi.useFakeTimers();
      const client = createMockDapClient();
      client.sendRequest.mockImplementation(async (command, _args, timeoutMs) => {
        if (command === 'disconnect') {
          await new Promise((_, reject) => setTimeout(() => reject(new Error('disconnect timed out')), timeoutMs));
        }
        return { success: true };
      });

      const releasing = releaseByThrowawayAttachWithOutcome({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });
      await vi.advanceTimersByTimeAsync(1_500 + 3_000);

      expect(await releasing).toMatchObject({ attached: true, released: false, disconnect: { status: 'no-answer' } });
      expect(client.shutdown).toHaveBeenCalledTimes(1);
    });

    it('reports not attached and disconnect not-sent when connect fails', async () => {
      const client = createMockDapClient();
      const connectError = new Error('adapter gone');
      client.connect.mockRejectedValueOnce(connectError);

      const outcome = await releaseByThrowawayAttachWithOutcome({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });

      expect(outcome).toEqual({
        act: expect.objectContaining({ outcome: 'not-sent' }),
        attached: false,
        released: false,
        disconnect: { status: 'not-sent', error: connectError }
      });
      expect(client.sendRequest).not.toHaveBeenCalled();
    });

    it('reports attached and disconnect no-answer when the socket closes during disconnect', async () => {
      const client = createMockDapClient();
      client.sendRequest.mockImplementation(async (command: string) => {
        if (command === 'attach') {
          client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } });
        } else if (command === 'disconnect') {
          setImmediate(() => client.emit('close'));
          return new Promise(() => {});
        }
        return { body: {} };
      });

      const outcome = await releaseByThrowawayAttachWithOutcome({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });

      expect(outcome).toMatchObject({
        attached: true,
        released: false,
        disconnect: { status: 'no-answer', error: expect.any(Error) }
      });
    });

    it('reports attached and disconnect refused when the adapter refuses disconnect', async () => {
      const client = createMockDapClient();
      const refusal = new DapResponseError({
        seq: 4, type: 'response', request_seq: 4, command: 'disconnect', success: false, message: 'busy'
      });
      client.sendRequest.mockImplementation(async (command: string) => {
        if (command === 'attach') {
          client.emit('event', { event: 'thread', body: { reason: 'started', threadId: 1 } });
        } else if (command === 'disconnect') {
          throw refusal;
        }
        return { body: {} };
      });

      const outcome = await releaseByThrowawayAttachWithOutcome({ client, policy: JsDebugAdapterPolicy, attachArguments, label: 'fork-1', logger });

      expect(outcome).toEqual({
        act: expect.objectContaining({ outcome: 'refused' }),
        attached: true,
        released: false,
        disconnect: { status: 'refused', error: refusal }
      });
    });
  });
});
