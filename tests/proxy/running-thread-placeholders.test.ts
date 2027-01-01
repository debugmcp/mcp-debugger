/**
 * The whole stack, for an engine that answers `threads` with a placeholder
 * while the program runs (issue #1643): SessionManager -> ProxyManager -> (the
 * IPC channel, bridged in process) -> DapProxyWorker -> the engine-wire
 * funnel's raw-answer reading -> a scripted engine. Delve answers
 * `[{id: -1, name: "Current"}]` and CodeLLDB `[{id: 0, name: ""}]` while
 * running, and real threads once paused.
 *
 * Nothing downstream of the engine is faked: the placeholder enters where a
 * real engine's answer would, so what `list_threads` says, what the proxy
 * caches as the current thread, and what the worker backfills a stop with are
 * all read from the real path.
 */
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  DebugLanguage,
  SessionState,
  type IAdapterFactory,
  type IFileSystem,
  type IProxyProcess,
  type IProxyProcessLauncher
} from '@debugmcp/shared';
import type { IDapClient, ProxyInitPayload } from '../../src/proxy/dap-proxy-interfaces.js';
import { DapProxyWorker } from '../../src/proxy/dap-proxy-worker.js';
import { ProxyManager } from '../../src/proxy/proxy-manager.js';
import { SessionManager } from '../../src/session/session-manager.js';
import { MockSessionStoreFactory } from '../../src/factories/session-store-factory.js';
import { FakeDebugAdapter } from '../test-utils/fakes/fake-debug-adapter.js';
import {
  createMockFileSystem as createSessionMockFileSystem,
  createMockLogger,
  createMockNetworkManager
} from '../test-utils/helpers/test-dependencies.js';
import { createMockAdapterRegistry } from '../test-utils/mocks/mock-adapter-registry.js';
import { createMockDapClient } from '../test-utils/mocks/dap-client.js';
import { createMockFileSystem, createMockProcessSpawner } from '../test-utils/mocks/dap-proxy-doubles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

interface EngineScript {
  language: DebugLanguage.GO | DebugLanguage.CPP;
  placeholder: DebugProtocol.Thread;
  real: DebugProtocol.Thread;
  program: string;
  source: string;
}

const ENGINES: EngineScript[] = [
  { language: DebugLanguage.GO, placeholder: { id: -1, name: 'Current' }, real: { id: 1, name: '* [Go 1] main.main (Thread 4242)' }, program: '/app/main.go', source: '/app/main.go' },
  { language: DebugLanguage.CPP, placeholder: { id: 0, name: '' }, real: { id: 24680, name: 'thread #1, tid = 24680' }, program: '/app/pause_test', source: '/app/pause_test.cpp' }
];

/** A proxy process whose IPC channel is a real DapProxyWorker in this process. */
class BridgedProxyProcess extends EventEmitter implements IProxyProcess {
  sessionId = 'bridged';
  pid = 9191;
  killed = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdin: NodeJS.WritableStream | null = null;
  stdout: NodeJS.ReadableStream | null = null;
  stderr: NodeJS.ReadableStream | null = new EventEmitter() as unknown as NodeJS.ReadableStream;
  worker!: DapProxyWorker;
  private deliver(cmd: unknown): boolean {
    void this.worker.handleCommand(cmd as ProxyInitPayload).catch(() => undefined);
    return true;
  }
  send = vi.fn((cmd: unknown) => this.deliver(cmd));
  sendCommand = vi.fn((cmd: unknown) => { this.deliver(cmd); });
  exited(code: number): void {
    if (this.exitCode === null) {
      this.exitCode = code;
      this.emit('exit', code, null);
    }
  }
  kill = vi.fn(() => {
    this.killed = true;
    setImmediate(() => this.exited(0));
    return true;
  });
  waitForInitialization = vi.fn().mockResolvedValue(undefined);
}

function scriptedEngine(script: EngineScript) {
  const client = createMockDapClient();
  const wire: Array<{ command: string; args: unknown }> = [];
  const state = { running: true, threadsWhileStopped: [script.real] as DebugProtocol.Thread[] };
  const ok = (command: string, body: unknown = {}): DebugProtocol.Response =>
    ({ seq: 1, type: 'response', request_seq: 1, success: true, command, body });
  client.sendRequest.mockImplementation(async (command: string, args?: unknown) => {
    wire.push({ command, args });
    switch (command) {
      case 'initialize':
        // Delve sends `initialized` before the launch; CodeLLDB after it.
        if (script.language === DebugLanguage.GO) setImmediate(() => client.emit('initialized'));
        return ok(command, { supportsConfigurationDoneRequest: true });
      case 'launch':
        if (script.language === DebugLanguage.CPP) setImmediate(() => client.emit('initialized'));
        return ok(command);
      case 'threads':
        return ok(command, { threads: state.running ? [script.placeholder] : state.threadsWhileStopped });
      case 'pause':
        state.running = false;
        setImmediate(() => client.emit('stopped', { reason: 'pause', threadId: script.real.id, allThreadsStopped: true }));
        return ok(command);
      case 'continue':
        state.running = true;
        return ok(command, { allThreadsContinued: true });
      case 'stackTrace':
        return ok(command, { stackFrames: [{ id: 1000, name: 'main', line: 3, column: 1, source: { path: script.source } }], totalFrames: 1 });
      case 'scopes':
        return ok(command, { scopes: [] });
      case 'variables':
        return ok(command, { variables: [] });
      default:
        return ok(command);
    }
  });
  return { client, wire, state };
}

async function startRunning(script: EngineScript) {
  const engine = scriptedEngine(script);
  const proc = new BridgedProxyProcess();
  const workerMessages: Array<Record<string, unknown>> = [];
  proc.worker = new DapProxyWorker(
    {
      loggerFactory: vi.fn().mockResolvedValue(createMockLogger()),
      fileSystem: createMockFileSystem(),
      processSpawner: createMockProcessSpawner(),
      dapClientFactory: { create: vi.fn(() => engine.client as unknown as IDapClient) },
      messageSender: {
        send: (m: unknown) => {
          workerMessages.push(m as Record<string, unknown>);
          // Asynchronous and in order, as the IPC channel is.
          setImmediate(() => proc.emit('message', m));
        }
      }
    },
    { exit: (code?: number) => setImmediate(() => proc.exited(code ?? 0)) }
  );
  const launcher: IProxyProcessLauncher = {
    launchProxy: vi.fn((_scriptPath: string, sessionId: string) => {
      proc.sessionId = sessionId;
      setImmediate(() => proc.emit('spawn'));
      return proc;
    })
  };
  const proxyFs = { pathExists: vi.fn().mockResolvedValue(true) } as unknown as IFileSystem;
  const logger = createMockLogger();
  const adapterRegistry = createMockAdapterRegistry();
  vi.mocked(adapterRegistry.isLanguageSupported).mockReturnValue(true);
  vi.mocked(adapterRegistry.getSupportedLanguages).mockReturnValue(['go', 'cpp']);
  const fakeAdapter = new FakeDebugAdapter({ language: script.language });
  vi.spyOn(fakeAdapter, 'transformLaunchConfig').mockImplementation(async (cfg) => ({
    ...cfg,
    type: script.language === DebugLanguage.GO ? 'go' : 'lldb',
    request: 'launch',
    program: script.program
  }));
  vi.spyOn(fakeAdapter, 'buildAdapterCommand').mockReturnValue({ command: '/vendor/engine', args: [], env: {} });
  const factory: IAdapterFactory = {
    createAdapter: () => fakeAdapter,
    getMetadata: () => ({
      language: script.language,
      displayName: script.language,
      version: '0.1.0',
      author: 'test',
      description: 'test',
      fileExtensions: [path.extname(script.source)]
    }),
    validate: vi.fn(async () => ({ valid: true, errors: [], warnings: [] }))
  };
  vi.mocked(adapterRegistry.create).mockResolvedValue(fakeAdapter);
  vi.mocked(adapterRegistry.getFactory).mockResolvedValue(factory);

  const sessionManager = new SessionManager(
    { logDirBase: path.join(ROOT, 'tmp', 'running-thread-placeholders') },
    {
      logger,
      fileSystem: createSessionMockFileSystem(),
      networkManager: createMockNetworkManager(),
      proxyManagerFactory: { create: (adapter?: FakeDebugAdapter | null) => new ProxyManager(adapter ?? null, launcher, proxyFs, logger) } as never,
      sessionStoreFactory: new MockSessionStoreFactory(),
      adapterRegistry,
      environment: {
        get: (key: string) => process.env[key],
        getAll: () => ({ ...process.env }),
        getCurrentWorkingDirectory: () => process.cwd()
      }
    }
  );
  const session = await sessionManager.createSession({ language: script.language, name: `placeholder-${script.language}` });
  const started = await sessionManager.startDebugging(session.id, script.source, [], { stopOnEntry: false });
  expect(started.success, JSON.stringify(started)).toBe(true);
  const managed = sessionManager.getSession(session.id)!;
  // Teardown only: the bridged worker is told to stop, then its process is
  // reported gone, so the close does not wait out the proxy's exit backstop.
  const close = async () => {
    const closing = sessionManager.closeSession(session.id);
    setTimeout(() => proc.exited(0), 50);
    await closing;
  };
  return { sessionManager, sessionId: session.id, managed, engine, workerMessages, close };
}

describe.each(ENGINES)('a running $language program lists no placeholder (issue #1643)', (script) => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => undefined);
    vi.restoreAllMocks();
  });

  it('list_threads: no thread and the running reason while running, the real threads while paused, and no placeholder ever cached', async () => {
    const run = await startRunning(script);
    cleanups.push(() => run.close());
    expect(run.managed.state).toBe(SessionState.RUNNING);

    // Running: the engine answered its placeholder.
    expect(await run.sessionManager.listThreads(run.sessionId)).toEqual({ threads: [], unlisted: 'running' });
    expect(run.engine.wire.filter((c) => c.command === 'threads')).toHaveLength(1);
    // The proxy's anchor sniffs every threads answer: it took nothing.
    expect(run.managed.proxyManager!.getCurrentThreadId()).toBeNull();
    // The IPC answer carries the emptied list, never the placeholder.
    const answers = run.workerMessages.filter((m) => m.type === 'dapResponse' && (m.response as DebugProtocol.Response | undefined)?.command === 'threads');
    expect(JSON.stringify(answers)).not.toContain(JSON.stringify(script.placeholder));

    // Pause discovery finds no thread, so the pause goes out with 0, the
    // tool's own "no thread known" (Delve and CodeLLDB both ignore it).
    const paused = await run.sessionManager.pause(run.sessionId);
    expect(paused.success, JSON.stringify(paused)).toBe(true);
    const pauses = run.engine.wire.filter((c) => c.command === 'pause');
    expect(pauses).toEqual([{ command: 'pause', args: { threadId: 0 } }]);
    expect(run.managed.proxyManager!.getCurrentThreadId()).toBe(script.real.id);

    // Paused: the real list, no reason.
    expect(await run.sessionManager.listThreads(run.sessionId)).toEqual({ threads: [script.real] });

    // Running again.
    const resumed = await run.sessionManager.continue(run.sessionId);
    expect(resumed.success, JSON.stringify(resumed)).toBe(true);
    expect(await run.sessionManager.listThreads(run.sessionId)).toEqual({ threads: [], unlisted: 'running' });
  });

  it("the worker's backfill of a stop that names no thread never takes the placeholder", async () => {
    const run = await startRunning(script);
    cleanups.push(() => run.close());
    // A stop with no threadId, backfilled from the thread list while the
    // engine still answers its placeholder.
    run.engine.client.emit('stopped', { reason: 'pause', allThreadsStopped: true });
    for (let tick = 0; tick < 50 && run.managed.state !== SessionState.PAUSED; tick++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(run.managed.state).toBe(SessionState.PAUSED);
    expect(run.engine.wire.filter((c) => c.command === 'threads').length).toBeGreaterThan(0);
    const stops = run.workerMessages.filter((m) => m.type === 'dapEvent' && m.event === 'stopped');
    expect(stops.length).toBeGreaterThan(0);
    for (const stop of stops) {
      expect((stop.body as { threadId?: number }).threadId).toBeUndefined();
    }
    expect(run.managed.lastStop?.threadId).toBeUndefined();
    expect(run.managed.proxyManager!.getCurrentThreadId()).toBeNull();
  });
});
