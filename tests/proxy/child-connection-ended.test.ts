/**
 * Dead, closing, and dying child/root connections (issue #1474).
 *
 * One rule: a request that could not be delivered or was not answered is never
 * answered as success, and never silently falls through to a js-debug launcher
 * connection once the program target has died or ended.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import type net from 'node:net';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { JsDebugAdapterPolicy, MockAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { MinimalDapClient } from '../../src/proxy/minimal-dap.js';
import type { ChildSessionManager } from '../../src/proxy/child-session-manager.js';
import { DapProxyWorker } from '../../src/proxy/dap-proxy-worker.js';
import { ChildConnections } from '../../src/proxy/child-connections.js';
import { createProductionDependencies } from '../../src/proxy/dap-proxy-dependencies.js';
import type { DapResponseMessage, IDapClient, ProxyMessage } from '../../src/proxy/dap-proxy-interfaces.js';
import { ScriptedDapAdapter, event, response } from '../test-utils/helpers/scripted-dap-adapter.js';
import { createMockLogger } from '../test-utils/helpers/test-dependencies.js';

vi.mock('../../src/utils/logger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/utils/logger.js')>(),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}));

const ENDING_COMMANDS = ['disconnect', 'terminate'] as const;

const NON_ENDING_CHILD_ROUTED_COMMANDS = Array.from(
  JsDebugAdapterPolicy.getDapClientBehavior().childRoutedCommands ?? []
).filter((cmd) => cmd !== 'disconnect' && cmd !== 'terminate');

const RESUME_AND_CONTROL_COMMANDS = [
  'continue',
  'next',
  'stepIn',
  'stepOut',
  'pause',
  'stepBack',
  'reverseContinue',
  'goto',
  'restartFrame'
] as const;

const REPRESENTATIVE_NON_ENDING_COMMANDS = [
  'continue',
  'next',
  'stepIn',
  'stepOut',
  'pause',
  'goto',
  'restartFrame',
  'restart',
  'stackTrace',
  'evaluate',
  'scopes',
  'variables',
  'threads'
] as const;

const immediateTimers = {
  setTimeout: ((cb: () => void) => {
    queueMicrotask(cb);
    return 0 as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout,
  clearTimeout: (() => undefined) as unknown as typeof clearTimeout
};

function commandArgs(command: string): Record<string, unknown> {
  switch (command) {
    case 'continue':
    case 'next':
    case 'stepIn':
    case 'stepOut':
    case 'pause':
    case 'stepBack':
    case 'reverseContinue':
    case 'stackTrace':
    case 'exceptionInfo':
      return { threadId: 1 };
    case 'goto':
      return { threadId: 1, targetId: 1 };
    case 'restartFrame':
    case 'scopes':
      return { frameId: 1 };
    case 'variables':
      return { variablesReference: 1 };
    case 'evaluate':
      return { expression: '1 + 1', frameId: 1 };
    case 'setVariable':
      return { variablesReference: 1, name: 'x', value: '2' };
    case 'setExpression':
      return { expression: 'x', value: '2', frameId: 1 };
    case 'source':
      return { sourceReference: 1 };
    case 'disconnect':
      return { terminateDebuggee: false };
    case 'setFunctionBreakpoints':
      return { breakpoints: [{ name: 'fn' }] };
    default:
      return {};
  }
}

function socketOf(client: MinimalDapClient): net.Socket {
  return (client as unknown as { socket: net.Socket }).socket;
}

function attachInSessionChild(
  parent: MinimalDapClient,
  child: MinimalDapClient
): ChildSessionManager {
  const manager = (parent as unknown as { childSessionManager: ChildSessionManager }).childSessionManager;
  const internals = manager as unknown as {
    wireChildEvents(c: MinimalDapClient): void;
    childSessions: Map<string, MinimalDapClient>;
    activeChild: MinimalDapClient | null;
  };
  internals.wireChildEvents(child);
  internals.childSessions.set('target-1', child);
  internals.activeChild = child;
  (parent as unknown as { activeChild: MinimalDapClient | null }).activeChild = child;
  return manager;
}

describe('Child and root connection failure semantics (#1474)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function openParentAndChild(policy: AdapterPolicy = JsDebugAdapterPolicy) {
    const adapter = new ScriptedDapAdapter();
    const port = await adapter.listen();
    cleanups.push(() => adapter.close());

    const parent = new MinimalDapClient('127.0.0.1', port, policy);
    await parent.connect();
    cleanups.push(() => parent.shutdown('test cleanup'));

    const childPeer = (adapter.child = new ScriptedDapAdapter());
    const child = new MinimalDapClient('127.0.0.1', port, MockAdapterPolicy);
    await child.connect();
    cleanups.push(() => child.shutdown('test cleanup'));

    const manager = attachInSessionChild(parent, child);
    return { adapter, childPeer, parent, child, manager };
  }

  describe('In-session child connection (JsDebugAdapterPolicy)', () => {
    it.each(NON_ENDING_CHILD_ROUTED_COMMANDS)(
      'rejects %s without writing to parent when child socket is destroyed after terminated',
      async (command) => {
        const { adapter, childPeer, parent, child } = await openParentAndChild();
        const terminated = once(child, 'terminated');
        childPeer.send(event('terminated', {}));
        await terminated;
        // Destroy child socket synchronously (before close clears activeChild).
        socketOf(child).destroy();

        const parentBefore = adapter.requests.length;
        await expect(parent.sendRequest(command, commandArgs(command))).rejects.toThrow(
          /ended|disconnected|not connected|destroyed/i
        );
        expect(adapter.requests.slice(parentBefore)).toEqual([]);
      }
    );

    it.each([...NON_ENDING_CHILD_ROUTED_COMMANDS, 'setFunctionBreakpoints'])(
      'rejects %s immediately without parent fallback once child connection has closed (state=ended)',
      async (command) => {
        const { adapter, childPeer, parent, child, manager } = await openParentAndChild();
        // Keep stackTrace's pre-fix polling window short so red-first completes quickly.
        (parent as unknown as { dapBehavior: { childInitTimeout?: number } }).dapBehavior.childInitTimeout = 100;
        const terminated = once(child, 'terminated');
        childPeer.send(event('terminated', {}));
        await terminated;

        const closed = once(child, 'close');
        socketOf(child).destroy();
        await closed;
        expect(manager.getChildTargetState()).toBe('ended');

        const parentBefore = adapter.requests.length;
        await expect(parent.sendRequest(command, commandArgs(command))).rejects.toThrow(
          /ended|disconnected|no debug target/i
        );
        expect(adapter.requests.slice(parentBefore)).toEqual([]);
      }
    );

    it.each(REPRESENTATIVE_NON_ENDING_COMMANDS)(
      'rejects %s without synthetic success or parent fallback when child is closing (shutdown called)',
      async (command) => {
        const { adapter, parent, child } = await openParentAndChild();
        child.shutdown('closing');

        const parentBefore = adapter.requests.length;
        await expect(parent.sendRequest(command, commandArgs(command))).rejects.toThrow(
          /ended|disconnected|not connected|destroyed/i
        );
        expect(adapter.requests.slice(parentBefore)).toEqual([]);
      }
    );

    it.each(REPRESENTATIVE_NON_ENDING_COMMANDS)(
      'rejects %s when child closes (shutdown) while request is in flight',
      async (command) => {
        const { adapter, childPeer, parent, child } = await openParentAndChild();
        const held = childPeer.hold(command);
        const pending = parent.sendRequest(command, commandArgs(command));
        await held;
        child.shutdown('closing in flight');

        const parentBefore = adapter.requests.length;
        await expect(pending).rejects.toThrow(/ended|disconnected/i);
        expect(adapter.requests.slice(parentBefore)).toEqual([]);
      }
    );

    it.each([...REPRESENTATIVE_NON_ENDING_COMMANDS, ...ENDING_COMMANDS])(
      'rejects %s and reports transport loss when child write fails with ERR_STREAM_WRITE_AFTER_END',
      async (command) => {
        const { adapter, parent, child } = await openParentAndChild();
        const lost = vi.fn();
        parent.on('transportLost', lost);

        const childSocket = socketOf(child);
        vi.spyOn(childSocket, 'write').mockImplementationOnce(((_data: unknown, cb?: unknown) => {
          const err: NodeJS.ErrnoException = new Error('write after end');
          err.code = 'ERR_STREAM_WRITE_AFTER_END';
          if (typeof cb === 'function') (cb as (e: Error) => void)(err);
          return false;
        }) as typeof childSocket.write);

        const parentBefore = adapter.requests.length;
        await expect(parent.sendRequest(command, commandArgs(command))).rejects.toThrow(
          /write after end|ended|disconnected/i
        );
        expect(lost).toHaveBeenCalledTimes(1);
        expect(adapter.requests.slice(parentBefore)).toEqual([]);
      }
    );

    it.each(REPRESENTATIVE_NON_ENDING_COMMANDS)(
      'rejects %s cleanly when child closes while beforeChildRequest awaits',
      async (command) => {
        const { adapter, parent, child, manager } = await openParentAndChild();
        vi.spyOn(manager, 'beforeChildRequest').mockImplementationOnce(async () => {
          const closed = once(child, 'close');
          socketOf(child).destroy();
          await closed;
        });

        const parentBefore = adapter.requests.length;
        await expect(parent.sendRequest(command, commandArgs(command))).rejects.toThrow(
          /ended|disconnected|no debug target/i
        );
        expect(adapter.requests.slice(parentBefore)).toEqual([]);
      }
    );

    it.each(ENDING_COMMANDS)(
      'preserves synthetic ending record for %s when child is closing or dies in flight without transportLost',
      async (command) => {
        // Case 1: child shutdown before dispatch
        {
          const { adapter, parent, child } = await openParentAndChild();
          child.shutdown('closing');
          const parentBefore = adapter.requests.length;
          const res = await parent.sendRequest(command, commandArgs(command));
          expect(res).toMatchObject({ command, request_seq: -1, synthetic: true, success: true });
          expect(adapter.requests.slice(parentBefore)).toEqual([]);
        }
        // Case 2: child shutdown while ending request is in flight
        {
          const { adapter, childPeer, parent, child } = await openParentAndChild();
          const held = childPeer.hold(command);
          const pending = parent.sendRequest(command, commandArgs(command));
          await held;
          child.shutdown('closing in flight');
          const parentBefore = adapter.requests.length;
          const res = await pending;
          expect(res).toMatchObject({ command, request_seq: -1, synthetic: true, success: true });
          expect(adapter.requests.slice(parentBefore)).toEqual([]);
        }
      }
    );

    it.each(RESUME_AND_CONTROL_COMMANDS)(
      'rejects child-required %s when no child was ever adopted (state=none)',
      async (command) => {
        const adapter = new ScriptedDapAdapter();
        const port = await adapter.listen();
        cleanups.push(() => adapter.close());

        const parent = new MinimalDapClient('127.0.0.1', port, JsDebugAdapterPolicy, {
          timers: immediateTimers
        });
        await parent.connect();
        cleanups.push(() => parent.shutdown('test cleanup'));

        const parentBefore = adapter.requests.length;
        await expect(parent.sendRequest(command, commandArgs(command))).rejects.toThrow(/no debug target/i);
        expect(adapter.requests.slice(parentBefore)).toEqual([]);
      }
    );

    it('treats a child that dies during adoption as ended for every routed command except threads (M-3)', async () => {
      const { adapter, childPeer, parent, child, manager } = await openParentAndChild();
      // Keep timeouts short so pre-fix red-first doesn't wait 12s.
      (parent as unknown as { dapBehavior: { childInitTimeout?: number } }).dapBehavior.childInitTimeout = 100;
      // Child closes during adoption (without transportLost, e.g. peer terminated/shutdown mid-adoption as in #762).
      const terminated = once(child, 'terminated');
      childPeer.send(event('terminated', {}));
      await terminated;
      (manager as unknown as { adoptionInProgress: boolean }).adoptionInProgress = true;
      const closed = once(child, 'close');
      socketOf(child).destroy();
      await closed;
      (manager as unknown as { adoptionInProgress: boolean }).adoptionInProgress = false;

      // Attach verification ('threads') ignores mid-adoption death (#762).
      expect(manager.shouldRouteToChild('threads')).toBe(false);

      // Every other routed command honours it as ended immediately (no 2s grace, no 12s poll, no launcher fallback).
      const sleepSpy = vi.spyOn(parent as unknown as { sleep(ms: number): Promise<void> }, 'sleep');
      const parentBefore = adapter.requests.length;
      for (const command of ['continue', 'next', 'pause', 'stackTrace', 'evaluate', 'scopes', 'variables', 'source', 'restart', 'setFunctionBreakpoints']) {
        await expect(parent.sendRequest(command, commandArgs(command))).rejects.toThrow(
          /has ended or disconnected \(no debug target available\)/i
        );
      }
      expect(sleepSpy).not.toHaveBeenCalled();
      expect(adapter.requests.slice(parentBefore)).toEqual([]);
    });

    it('breaks out of stackTrace startup poll immediately when child ends mid-wait (M-4 M9)', async () => {
      const adapter = new ScriptedDapAdapter();
      const port = await adapter.listen();
      cleanups.push(() => adapter.close());

      const parent = new MinimalDapClient('127.0.0.1', port, JsDebugAdapterPolicy);
      await parent.connect();
      cleanups.push(() => parent.shutdown('test cleanup'));

      const manager = (parent as unknown as { childSessionManager: ChildSessionManager }).childSessionManager;
      // Start in 'adopting' with no activeChild yet so stackTrace enters its poll loop.
      (manager as unknown as { adoptionInProgress: boolean }).adoptionInProgress = true;
      const sleepSpy = vi.spyOn(parent as unknown as { sleep(ms: number): Promise<void> }, 'sleep')
        .mockImplementation(async () => {
          // On the first poll tick, adoption ends with the child already dead.
          (manager as unknown as { adoptionInProgress: boolean }).adoptionInProgress = false;
          (manager as unknown as { childEnded: boolean }).childEnded = true;
        });

      await expect(parent.sendRequest('stackTrace', { threadId: 1 })).rejects.toThrow(
        /has ended or disconnected \(no debug target available\)/i
      );
      expect(sleepSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects a stepper-handled step when activeChild socket is destroyed before close fires (M-4 M11)', async () => {
      const { adapter, parent, child, manager } = await openParentAndChild();
      const stepper = (manager as unknown as {
        stepper: { handles(cmd: string, args?: unknown): boolean; request(cmd: string, args?: unknown): Promise<DebugProtocol.Response> };
      }).stepper;
      vi.spyOn(stepper, 'handles').mockReturnValue(true);
      const stepperRequest = vi.spyOn(stepper, 'request').mockResolvedValue({
        type: 'response',
        seq: 1,
        request_seq: 1,
        command: 'next',
        success: true
      });

      // Destroy child socket synchronously (before 'close' detaches services/stepper).
      socketOf(child).destroy();

      const parentBefore = adapter.requests.length;
      await expect(parent.sendRequest('next', { threadId: 1 })).rejects.toThrow(
        /Socket not connected or destroyed|ended or disconnected/i
      );
      expect(stepperRequest).not.toHaveBeenCalled();
      expect(adapter.requests.slice(parentBefore)).toEqual([]);
    });
  });

  describe('Root connection comparison (direct MinimalDapClient)', () => {
    it.each(['already-gone', 'closing', 'in-flight-close', 'write-after-end'] as const)(
      'root connection never answers continue/next/disconnect as success (%s)',
      async (mode) => {
        for (const command of ['continue', 'next', 'stepIn', 'stepOut', 'pause', 'evaluate', 'disconnect', 'terminate']) {
          const adapter = new ScriptedDapAdapter();
          const port = await adapter.listen();
          cleanups.push(() => adapter.close());

          const client = new MinimalDapClient('127.0.0.1', port, MockAdapterPolicy);
          await client.connect();
          cleanups.push(() => client.shutdown('test cleanup'));

          const lost = vi.fn();
          client.on('transportLost', lost);

          if (mode === 'already-gone') {
            socketOf(client).destroy();
            await expect(client.sendRequest(command, commandArgs(command))).rejects.toThrow(
              /Socket not connected or destroyed/i
            );
            expect(lost).toHaveBeenCalledTimes(1);
          } else if (mode === 'closing') {
            client.shutdown('closing');
            await expect(client.sendRequest(command, commandArgs(command))).rejects.toThrow(
              /Socket not connected or destroyed|Client is disconnecting or disconnected/i
            );
          } else if (mode === 'in-flight-close') {
            const held = adapter.hold(command);
            const pending = client.sendRequest(command, commandArgs(command));
            await held;
            socketOf(client).destroy();
            await expect(pending).rejects.toThrow(/DAP client disconnected/i);
          } else {
            const sock = socketOf(client);
            vi.spyOn(sock, 'write').mockImplementationOnce(((_data: unknown, cb?: unknown) => {
              const err: NodeJS.ErrnoException = new Error('write after end');
              err.code = 'ERR_STREAM_WRITE_AFTER_END';
              if (typeof cb === 'function') (cb as (e: Error) => void)(err);
              return false;
            }) as typeof sock.write);
            await expect(client.sendRequest(command, commandArgs(command))).rejects.toThrow(/write after end/i);
            expect(lost).toHaveBeenCalledTimes(1);
          }
        }
      }
    );
  });

  describe('Session-tree child connection (DapProxyWorker + ChildConnections)', () => {
    it.each(['continue', 'next', 'stepIn', 'stepOut', 'pause', 'evaluate', 'setFunctionBreakpoints', 'disconnect'])(
      'rejects %s on a dead tree child socket before close event fires',
      async (command) => {
        const adapter = new ScriptedDapAdapter();
        const port = await adapter.listen();
        cleanups.push(() => adapter.close());

        const childClient = new MinimalDapClient('127.0.0.1', port, MockAdapterPolicy);
        await childClient.connect();
        cleanups.push(() => childClient.shutdown('test cleanup'));

        const sent: ProxyMessage[] = [];
        const logger = createMockLogger();
        const worker = new DapProxyWorker({
          ...createProductionDependencies(),
          loggerFactory: async () => logger,
          messageSender: { send: (msg) => sent.push(msg as ProxyMessage) }
        });

        const connections = new ChildConnections({
          messageSender: { send: (msg) => sent.push(msg as ProxyMessage) },
          logger,
          adoption: {
            dapClientFactory: { create: () => childClient },
            connectionManager: {} as never,
            policy: JsDebugAdapterPolicy,
            host: '127.0.0.1',
            port,
            adapterId: 'pwa-node'
          }
        });

        // Register child directly in ChildConnections.clients as an adopted live child.
        const map = (connections as unknown as { clients: Map<string, unknown> }).clients;
        map.set('child-1', {
          end: { pending: undefined },
          stopSeq: 0,
          sessionId: 'child-1',
          client: childClient as IDapClient,
          terminatedSeen: false,
          closed: false,
          ancestors: ['root-1'],
          cut: () => {},
          cutSignal: new Promise<void>(() => {})
        });
        Object.assign(worker, {
          currentSessionId: 'root-1',
          childConnections: connections,
          logger
        });

        // Destroy the child socket synchronously (before 'close' removes it from clients).
        socketOf(childClient).destroy();

        await worker.handleCommand({
          cmd: 'dap',
          sessionId: 'child-1',
          requestId: `req-${command}`,
          dapCommand: command,
          dapArgs: commandArgs(command)
        });

        const reply = sent.find(
          (m): m is DapResponseMessage => m.type === 'dapResponse' && m.requestId === `req-${command}`
        );
        expect(reply).toBeDefined();
        expect(reply!.success).toBe(false);
        expect(reply!.error).toMatch(/not connected|destroyed|disconnected|closed/i);
      }
    );

    it('rejects requests for an already-closed or closing tree child without touching root', async () => {
      const sent: ProxyMessage[] = [];
      const logger = createMockLogger();
      const rootSend = vi.fn<IDapClient['sendRequest']>();
      const worker = new DapProxyWorker({
        ...createProductionDependencies(),
        loggerFactory: async () => logger,
        messageSender: { send: (msg) => sent.push(msg as ProxyMessage) }
      });

      const connections = new ChildConnections({
        messageSender: { send: (msg) => sent.push(msg as ProxyMessage) },
        logger
      });

      const closingClient = Object.assign(new EventEmitter(), {
        sendRequest: vi.fn()
      }) as unknown as IDapClient;
      const map = (connections as unknown as { clients: Map<string, unknown> }).clients;
      map.set('child-closing', {
        end: { pending: new Promise(() => {}) },
        stopSeq: 0,
        sessionId: 'child-closing',
        client: closingClient,
        terminatedSeen: false,
        closed: true,
        ancestors: ['root-1'],
        cut: () => {},
        cutSignal: new Promise<void>(() => {})
      });

      Object.assign(worker, {
        currentSessionId: 'root-1',
        dapClient: { sendRequest: rootSend },
        childConnections: connections,
        logger
      });

      for (const sessionId of ['child-gone', 'child-closing']) {
        await worker.handleCommand({
          cmd: 'dap',
          sessionId,
          requestId: `req-${sessionId}`,
          dapCommand: 'continue',
          dapArgs: { threadId: 1 }
        });
        const reply = sent.find(
          (m): m is DapResponseMessage => m.type === 'dapResponse' && m.requestId === `req-${sessionId}`
        );
        expect(reply).toBeDefined();
        expect(reply!.success).toBe(false);
        expect(reply!.error).toContain(`No child connection for session ${sessionId}`);
      }
      expect(rootSend).not.toHaveBeenCalled();
    });
  });

  // Unused import guard: verify response helper works on a live child so the suite proves positive control.
  it('positive control: live child receives and answers continue without parent writes', async () => {
    const { adapter, childPeer, parent } = await openParentAndChild();
    const held = childPeer.hold('continue');
    const pending = parent.sendRequest<DebugProtocol.ContinueResponse>('continue', { threadId: 1 });
    const req = await held;
    childPeer.send(response(req, { allThreadsContinued: true }));
    const res = await pending;
    expect(res.success).toBe(true);
    expect(adapter.requests).toEqual([]);
  });
});
