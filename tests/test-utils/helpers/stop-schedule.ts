import { EventEmitter, once } from 'node:events';
import { resolve } from 'node:path';
import { vi } from 'vitest';
import { DebugLanguage, MockAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../src/server.js';
import { registerToolHandlers } from '../../../src/server/tool-dispatch.js';
import { ProxyProcessLauncherImpl } from '../../../src/implementations/process-launcher-impl.js';
import { ProxyManager } from '../../../src/proxy/proxy-manager.js';
import { createProductionDependencies } from '../../../src/proxy/dap-proxy-dependencies.js';
import { DapProxyWorker } from '../../../src/proxy/dap-proxy-worker.js';
import { MinimalDapClient } from '../../../src/proxy/minimal-dap.js';
import { DapConnectionManager } from '../../../src/proxy/dap-proxy-connection-manager.js';
import type { ParentCommand } from '../../../src/proxy/dap-proxy-interfaces.js';
import { ScriptedDapAdapter, stopped } from './scripted-dap-adapter.js';
import { createMockLogger } from './test-dependencies.js';

type Handler = (request: unknown, context: unknown) => Promise<{ content: Array<{ text: string }> }>;
export const program = resolve('examples/python/fibonacci.py');

export class StopSchedule {
  readonly server = new DebugMcpServer();
  readonly manager = this.server.sessionManager;
  readonly dap = new ScriptedDapAdapter();
  private handler!: Handler;
  private port!: number;
  id!: string;
  proxy!: ProxyManager;
  worker!: DapProxyWorker;
  client!: MinimalDapClient;
  expire?: () => void;
  readonly mirror: string[] = [];

  get lastStop() {
    return (this.worker as unknown as { lastStop: object | null }).lastStop;
  }
  readonly events: string[] = [];
  ipc!: EventEmitter;
  policy: AdapterPolicy = MockAdapterPolicy;

  async open(scripted = true) {
    registerToolHandlers({ setRequestHandler: (method: string, handler: Handler) => {
      if (method === 'tools/call') this.handler = handler;
    } } as never, this.server);
    this.id = (await this.manager.createSession({ language: DebugLanguage.MOCK })).id;
    const schedule = this;
    const start = ProxyManager.prototype.start;
    vi.spyOn(ProxyManager.prototype, 'start').mockImplementation(function (this: ProxyManager, config) {
      schedule.proxy = this;
      if (!scripted && config.adapterCommand) {
        // Vitest aliases adapter-mock to src, but the runner is built JS.
        config.adapterCommand.args[0] = resolve('packages/adapter-mock/dist/mock-adapter-process.js');
      }
      this.on('stopped', (thread, reason) => schedule.events.push(reason + '/' + thread));
      for (const name of ['continued', 'terminated', 'exited', 'output'] as const) {
        this.on(name, () => schedule.events.push(name));
      }
      return start.call(this, config);
    });
    if (!scripted) return;
    const port = this.port = await this.dap.listen();
    // Already listening. Skip the spawn retry delay and expose the client's
    // timeout callback so a dropped request needs no wall-clock sleep.
    vi.spyOn(DapConnectionManager.prototype, 'connectWithRetry').mockImplementation(async (host, port) => {
      this.client = new MinimalDapClient(host, port, this.policy, {
        timers: {
          setTimeout: ((callback: () => void, ms: number) => {
            const timer = setTimeout(callback, ms);
            this.expire = () => { clearTimeout(timer); callback(); };
            return timer;
          }) as typeof setTimeout,
          clearTimeout
        }
      });
      await this.client.connect();
      return this.client;
    });
    // Replace only process creation and the adapter address. Keep the worker,
    // socket client, request correlation and both sides of the IPC protocol.
    vi.spyOn(ProxyProcessLauncherImpl.prototype, 'launchProxy').mockImplementation(() => {
      const ipc = this.ipc = new EventEmitter();
      const exit = () => ipc.emit('exit', 0, null);
      const worker = this.worker = new DapProxyWorker({
        ...createProductionDependencies(),
        redirectProxyLoggers: undefined,
        loggerFactory: async () => createMockLogger(),
        processSpawner: { spawn: () => { throw Error('Unexpected adapter spawn'); } },
        messageSender: { send: message => {
          const copy = JSON.parse(JSON.stringify(message));
          setImmediate(() => ipc.emit('message', copy));
        } }
      }, { exit, createTraceFile: () => undefined });
      vi.spyOn(this.worker as unknown as { selectAdapterPolicy(): AdapterPolicy }, 'selectAdapterPolicy')
        .mockImplementation(() => ({
          ...this.policy, getAdapterSpawnConfig: ({ logDir }) => ({ mode: 'connect', host: '127.0.0.1', port, logDir })
        }));
      const send = (command: ParentCommand) => {
        const copy = JSON.parse(JSON.stringify(command));
        setImmediate(async () => {
          await worker.handleCommand(copy);
          if (copy.cmd === 'terminate') exit();
        });
      };
      return Object.assign(this.ipc, { pid: -1, sendCommand: send, send, kill: exit }) as never;
    });
  }

  async call(name: string, args: object = {}, signal = new AbortController().signal) {
    const reply = await this.handler({ method: 'tools/call', params: {
      name, arguments: { sessionId: this.id, ...args }
    } }, { mcpReq: { signal } });
    // Keep formatting and field order, including repeated embedded fields.
    const ids = new Map<string, string>();
    return reply.content[0].text
      .replaceAll(JSON.stringify(program).slice(1, -1), '<program>')
      .replaceAll(JSON.stringify(resolve('.')).slice(1, -1), '<root>')
      .replaceAll('<root>\\\\', '<root>/')
      .replace(/("timestamp":\s*)\d+/g, '$10')
      .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, id => {
        if (!ids.has(id)) ids.set(id, 'session-' + ids.size);
        return ids.get(id)!;
      });
  }

  async launch() {
    const result = await this.call('start_debugging', { scriptPath: program, dapLaunchArgs: { stopOnEntry: true } });
    if (!JSON.parse(result).success) throw Error(result);
    return result;
  }

  async target() {
    // Install a program target as if js-debug had adopted it. Keep its
    // actual second connection, child event chain and root request routing.
    const { childSessionManager: manager } = this.client as unknown as {
      childSessionManager: {
        wireChildEvents(child: MinimalDapClient): void;
        childSessions: Map<string, MinimalDapClient>;
        cdpBridge: object;
      };
    };
    const child = this.dap.child = new ScriptedDapAdapter();
    const target = new MinimalDapClient('127.0.0.1', this.port, MockAdapterPolicy);
    manager.wireChildEvents(target);
    await target.connect();
    manager.childSessions.set('target', target);
    Object.assign(manager, { activeChild: target });
    Object.assign(this.client, { activeChild: target });
    return { manager, child, target };
  }

  async stop(reason: string, thread = 1) {
    const seen = once(this.proxy, 'stopped');
    this.dap.send(stopped(reason, thread));
    await seen;
  }

  async close() {
    try {
      await this.server.stop();
    } finally {
      await this.dap.close();
      vi.restoreAllMocks();
    }
  }
}
