import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { vi } from 'vitest';
import { DebugLanguage, MockAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import type { SessionStore } from '../../../src/session/session-store.js';
import { DebugMcpServer } from '../../../src/server.js';
import { registerToolHandlers } from '../../../src/server/tool-dispatch.js';
import { ProxyProcessLauncherImpl } from '../../../src/implementations/process-launcher-impl.js';
import { ProxyManager } from '../../../src/proxy/proxy-manager.js';
import { createProductionDependencies } from '../../../src/proxy/dap-proxy-dependencies.js';
import { GenericAdapterManager } from '../../../src/proxy/dap-proxy-adapter-manager.js';
import { DapProxyWorker } from '../../../src/proxy/dap-proxy-worker.js';
import { MinimalDapClient } from '../../../src/proxy/minimal-dap.js';
import { DapConnectionManager } from '../../../src/proxy/dap-proxy-connection-manager.js';
import type { ParentCommand } from '../../../src/proxy/dap-proxy-interfaces.js';
import { ScriptedDapAdapter, stopped } from './scripted-dap-adapter.js';
import { createMockLogger } from './test-dependencies.js';

type Handler = (request: unknown, context: unknown) => Promise<{ content: Array<{ text: string }> }>;
export const program = resolve('examples/python/fibonacci.py');

const buildFiles = {
  exists: (file: string) => existsSync(file),
  read: (file: string) => readFileSync(file),
  modified: (file: string) => statSync(file).mtimeMs,
  list: (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' })
};

export function requireScheduleBuild(mode: 'scripted' | 'built', files = buildFiles) {
  // Even the in-process launcher is reached only after findProxyScript.
  const bootstrap = 'dist/proxy/proxy-bootstrap.js';
  if (!files.exists(bootstrap)) throw Error('Missing ' + bootstrap + '. Run pnpm build before rerunning this file.');
  if (mode === 'scripted') return;

  // Only A1 runs the compiled worker and mock. The bootstrap is copied
  // with preserveTimestamps, which can lose fractions of a millisecond.
  const stale = (dir: string, output: string) => {
    if (!files.exists(output)) return true;
    const built = files.modified(output);
    return files.list(dir).some(file =>
      file.endsWith('.ts') && files.modified(resolve(dir, file)) > built);
  };
  if (!files.exists('dist/proxy/dap-proxy.js') ||
      !files.read('src/proxy/proxy-bootstrap.js').equals(files.read(bootstrap)) ||
      stale('src', 'dist/proxy/dap-proxy-worker.js') ||
      stale('packages/adapter-mock/src', 'packages/adapter-mock/dist/mock-adapter-process.js')) {
    throw Error('Stop schedules need a current worker and mock adapter. Run pnpm build before rerunning this file.');
  }
}

// Keep independent claims separate, especially when the note, lastStop and
// stack disagree. The ordinary golden bypasses this projection entirely.
export function today(text: string) {
  const a = JSON.parse(text);
  const stop = a.pausedChild ?? a;
  const snapshot = stop.snapshot;
  return Object.fromEntries(Object.entries({
    success: a.success, state: a.state, pending: a.pending, sessionId: a.sessionId,
    children: a.children, child: a.pausedChild?.sessionId,
    reason: stop.stopReason ?? stop.reason ?? a.data?.reason,
    lastStop: a.lastStop, threadId: stop.threadId, location: stop.location,
    frames: stop.stackFrames ?? snapshot?.frames,
    locals: snapshot?.locals, changedVariables: snapshot?.changedVariables,
    variables: a.variables, result: a.result, exception: snapshot?.exception,
    note: a.note, snapshotNote: snapshot?.note, warning: a.warning,
    message: a.message, error: a.error?.replace(/ \(seq \d+\)/g, '')
  }).filter(([, value]) => value !== undefined));
}

export class StopSchedule {
  private readonly ids = new Map<string, string>();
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
  adapterProcess?: ChildProcess;
  policy: AdapterPolicy = MockAdapterPolicy;

  async open(scripted: boolean | 'built-scripted' = true) {
    if (scripted === 'built-scripted') this.port = await this.dap.listen();
    if (scripted !== true) requireScheduleBuild('built');
    registerToolHandlers({ setRequestHandler: (method: string, handler: Handler) => {
      if (method === 'tools/call') this.handler = handler;
    } } as never, this.server);
    // Allocate at creation, even if two child adoptions finish in reverse
    // order. Keep removed ids so a stale answer cannot inherit a new number.
    const { sessionStore } = this.manager as unknown as { sessionStore: SessionStore };
    const create = sessionStore.createSession.bind(sessionStore);
    vi.spyOn(sessionStore, 'createSession').mockImplementation(params => {
      const session = create(params);
      this.ids.set(session.id, 'session-' + this.ids.size);
      return session;
    });
    this.id = (await this.manager.createSession({ language: DebugLanguage.MOCK })).id;
    const schedule = this;
    const start = ProxyManager.prototype.start;
    vi.spyOn(ProxyManager.prototype, 'start').mockImplementation(function (this: ProxyManager, config) {
      schedule.proxy = this;
      if (scripted === 'built-scripted') {
        // Use the built worker's TCP attach path with the scripted DAP endpoint.
        config.language = DebugLanguage.PYTHON;
        config.launchConfig = { request: 'attach', connect: { host: '127.0.0.1', port: schedule.port } };
      }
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
    if (scripted !== true) return;
    const port = this.port = await this.dap.listen();
    // Already listening. Skip the spawn retry delay and expose the client's
    // timeout callback so a dropped request needs no wall-clock sleep.
    vi.spyOn(DapConnectionManager.prototype, 'connectWithRetry').mockImplementation(async (host, port) => {
      this.client = new MinimalDapClient(host, port, this.policy);
      // Socket-failure schedules invoke the actual expiry callback even
      // when it is registered on a signal instead of a standalone timer.
      const client = this.client as unknown as {
        armRequestExpiry(expire: () => void, ms: number, signal?: AbortSignal): () => void;
      };
      const arm = client.armRequestExpiry.bind(client);
      vi.spyOn(client, 'armRequestExpiry').mockImplementation((expire, ms, signal) => {
        const dispose = arm(expire, ms, signal);
        this.expire = () => { dispose(); expire(); };
        return dispose;
      });
      await this.client.connect();
      return this.client;
    });
    // Replace only process creation and the adapter address. Keep the worker,
    // socket client, request correlation and both sides of the IPC protocol.
    vi.spyOn(ProxyProcessLauncherImpl.prototype, 'launchProxy').mockImplementation(() => {
      const ipc = this.ipc = new EventEmitter();
      const exit = () => ipc.emit('exit', 0, null);
      if (this.adapterProcess) {
        vi.spyOn(GenericAdapterManager.prototype, 'spawn').mockResolvedValueOnce({ process: this.adapterProcess, pid: -1 });
      }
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
          ...this.policy, getAdapterSpawnConfig: ({ logDir }) => this.adapterProcess
            ? { mode: 'spawn', command: 'scripted', args: [], host: '127.0.0.1', port, logDir }
            : { mode: 'connect', host: '127.0.0.1', port, logDir }
        }));
      const send = (command: ParentCommand) => {
        const copy = JSON.parse(JSON.stringify(command));
        setImmediate(async () => {
          await worker.handleCommand(copy);
          // Deliver statuses already posted by handleCommand before simulating process exit.
          if (copy.cmd === 'terminate') setImmediate(exit);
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
    return reply.content[0].text
      .replaceAll(JSON.stringify(program).slice(1, -1), '<program>')
      .replaceAll(JSON.stringify(resolve('.')).slice(1, -1), '<root>')
      .replaceAll('<root>\\\\', '<root>/')
      .replace(/("timestamp":\s*)\d+/g, '$10')
      .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, id => this.ids.get(id) ?? id);
  }

  async launch(stopOnEntry = true) {
    const result = await this.call('start_debugging', { scriptPath: program, dapLaunchArgs: { stopOnEntry } });
    if (!JSON.parse(result).success) throw Error(result);
    return result;
  }

  async target() {
    // Harness-dependent B2/M4. PR 3 must rewire this when replacing the
    // child event chain and program target's publication path.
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

  // PR 3 should follow the decode boundary if MinimalDapClient changes.
  // Let the decoder's microtasks run, then drain this double's FIFO IPC.
  // This resolves even when the worker has withheld the response.
  decoded(command: string, client = this.client) {
    type Message = { type: string; command?: string };
    const decoder = client as unknown as { handleProtocolMessage(m: Message): Promise<void> };
    const handle = decoder.handleProtocolMessage.bind(decoder);
    return new Promise<void>(resolve => {
      const spy = vi.spyOn(decoder, 'handleProtocolMessage').mockImplementation(m => {
        const result = handle(m);
        if (m.type === 'response' && m.command === command) {
          spy.mockRestore();
          // PR 3 receipt ordering: replace this two-turn drain with a queue
          // barrier if a hop is added between decoding and parent delivery.
          setImmediate(() => setImmediate(resolve));
        }
        return result;
      });
    });
  }

  // Register before writing. Resolve by count, never by which event won.
  observe(count: number) {
    const names = ['stopped', 'continued', 'output'] as const;
    return new Promise<void>(resolve => {
      const received = () => {
        if (--count) return;
        for (const name of names) this.proxy.off(name, received);
        resolve();
      };
      for (const name of names) this.proxy.on(name, received);
    });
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
