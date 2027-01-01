/**
 * A Go attach by PID meets Delve's running placeholder (issues #1537, #1643),
 * through the whole stack: SessionManager -> ProxyManager -> (the IPC channel,
 * bridged in process) -> DapProxyWorker -> the engine-wire funnel -> a
 * scripted Delve. The adapter is the real GoDebugAdapter (its attach
 * transform's `stopOnEntry ?? true`), the policy the real GoAdapterPolicy
 * (attach-first, no post-attach pause).
 *
 * The script follows Delve's DAP server (service/dap/server.go, read, not
 * measured here): `attach` sends `initialized` and then its response;
 * `configurationDone` with stopOnEntry sends `stopped{entry, threadId 1,
 * allThreadsStopped}` before its response and leaves the target halted,
 * without it answers and then runs; `threads` answers the goroutines while
 * halted and `[{id: -1, name: "Current"}]` while running.
 *
 * The Go launch's own case (list_threads, the pause's threadId 0, the
 * backfill) is `tests/proxy/running-thread-placeholders.test.ts`; the
 * verification unit (running verdict gated on the attach answer, an empty
 * list without a verdict still failing) is
 * `tests/core/unit/session/attach/attach-verification.test.ts`.
 */
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  DebugLanguage,
  SessionState,
  type IFileSystem,
  type IProxyProcess,
  type IProxyProcessLauncher
} from '@debugmcp/shared';
import { GoAdapterFactory, GoDebugAdapter } from '@debugmcp/adapter-go';
import type { IDapClient, ProxyInitPayload } from '../../../../src/proxy/dap-proxy-interfaces.js';
import { DapProxyWorker } from '../../../../src/proxy/dap-proxy-worker.js';
import { ProxyManager } from '../../../../src/proxy/proxy-manager.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { MockSessionStoreFactory } from '../../../../src/factories/session-store-factory.js';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';
import { attachRequestFromArgs } from '../../../../src/server/handlers/shared.js';
import {
  createMockFileSystem as createSessionMockFileSystem,
  createMockLogger,
  createMockNetworkManager
} from '../../../test-utils/helpers/test-dependencies.js';
import { createMockAdapterRegistry } from '../../../test-utils/mocks/mock-adapter-registry.js';
import { createMockDapClient } from '../../../test-utils/mocks/dap-client.js';
import { createMockFileSystem, createMockProcessSpawner } from '../../../test-utils/mocks/dap-proxy-doubles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PID = 4242;
const SOURCE = '/app/main.go';
const PLACEHOLDER: DebugProtocol.Thread = { id: -1, name: 'Current' };
const GOROUTINES: DebugProtocol.Thread[] = [
  { id: 1, name: '* [Go 1] main.main (Thread 4242)' },
  { id: 7, name: '[Go 7] main.worker' }
];

/** A proxy process whose IPC channel is a real DapProxyWorker in this process. */
class BridgedProxyProcess extends EventEmitter implements IProxyProcess {
  sessionId = 'bridged';
  pid = 9292;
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

/** Delve, in the order its DAP server sends things. */
function scriptedDelve(mode: 'attach' | 'launch') {
  const client = createMockDapClient();
  const wire: Array<{ command: string; args: unknown }> = [];
  const state = { halted: false, stopOnEntry: undefined as boolean | undefined };
  const ok = (command: string, body: unknown = {}): DebugProtocol.Response =>
    ({ seq: 1, type: 'response', request_seq: 1, success: true, command, body });
  client.sendRequest.mockImplementation(async (command: string, args?: unknown) => {
    wire.push({ command, args });
    switch (command) {
      case 'initialize':
        // For a launch the worker waits for `initialized` before sending the
        // launch, then falls back after 2 s: send it early to keep the test fast.
        if (mode === 'launch') setImmediate(() => client.emit('initialized'));
        return ok(command, { supportsConfigurationDoneRequest: true });
      case 'launch':
        state.halted = true;
        state.stopOnEntry = (args as { stopOnEntry?: boolean } | undefined)?.stopOnEntry;
        return ok(command);
      case 'attach':
        // The attach halts the target; `initialized` goes out before the response.
        state.halted = true;
        state.stopOnEntry = (args as { stopOnEntry?: boolean } | undefined)?.stopOnEntry;
        client.emit('initialized');
        return ok(command);
      case 'configurationDone':
        if (state.stopOnEntry) {
          // The entry stop goes out before the response; the target stays halted.
          client.emit('stopped', { reason: 'entry', threadId: 1, allThreadsStopped: true });
          return ok(command);
        }
        // Answered, then continued.
        state.halted = false;
        return ok(command);
      case 'threads':
        return ok(command, { threads: state.halted ? GOROUTINES : [PLACEHOLDER] });
      case 'pause':
        state.halted = true;
        setImmediate(() => client.emit('stopped', { reason: 'pause', threadId: 1, allThreadsStopped: true }));
        return ok(command);
      case 'continue':
        state.halted = false;
        return ok(command, { allThreadsContinued: true });
      case 'stackTrace':
        return ok(command, {
          stackFrames: [{ id: 1000, name: 'main.main', line: 24, column: 1, source: { path: SOURCE } }],
          totalFrames: 1
        });
      case 'scopes':
        return ok(command, { scopes: [{ name: 'Locals', variablesReference: 11, expensive: false }] });
      case 'variables':
        return ok(command, {
          variables: (args as { variablesReference?: number } | undefined)?.variablesReference === 11
            ? [{ name: 'n', value: '3', type: 'int', variablesReference: 0 }]
            : []
        });
      default:
        return ok(command);
    }
  });
  return { client, wire, state };
}

async function startGo(mode: 'attach' | 'launch', stopOnEntry: boolean | undefined) {
  const engine = scriptedDelve(mode);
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
  const adapter = new GoDebugAdapter({ logger } as never);
  vi.spyOn(adapter, 'initialize').mockResolvedValue(undefined);
  // No Delve on the host is needed: the engine is scripted.
  vi.spyOn(adapter, 'validateEnvironment').mockResolvedValue({ valid: true, errors: [], warnings: [] });
  vi.spyOn(adapter, 'resolveExecutablePath').mockResolvedValue('/usr/local/bin/dlv');
  const adapterRegistry = createMockAdapterRegistry();
  vi.mocked(adapterRegistry.isLanguageSupported).mockReturnValue(true);
  vi.mocked(adapterRegistry.getSupportedLanguages).mockReturnValue(['go']);
  vi.mocked(adapterRegistry.create).mockResolvedValue(adapter);
  vi.mocked(adapterRegistry.getFactoryMetadata).mockResolvedValue(new GoAdapterFactory().getMetadata());

  const sessionManager = new SessionManager(
    { logDirBase: path.join(ROOT, 'tmp', 'go-running-placeholder') },
    {
      logger,
      fileSystem: createSessionMockFileSystem(),
      networkManager: createMockNetworkManager(),
      proxyManagerFactory: { create: (a?: GoDebugAdapter | null) => new ProxyManager(a ?? null, launcher, proxyFs, logger) } as never,
      sessionStoreFactory: new MockSessionStoreFactory(),
      adapterRegistry,
      environment: {
        get: (key: string) => process.env[key],
        getAll: () => ({ ...process.env }),
        getCurrentWorkingDirectory: () => process.cwd()
      }
    }
  );
  const session = await sessionManager.createSession({ language: DebugLanguage.GO, name: 'go-attach' });
  // The request the attach_to_process handler builds: every key spelled, an
  // unspecified stopOnEntry as `undefined`, which the Go attach transform
  // turns into true.
  const attached = mode === 'attach'
    ? await sessionManager.attachToProcess(
      session.id,
      attachRequestFromArgs({ processId: PID, stopOnEntry, verifyTimeout: 2000 })
    )
    : await sessionManager.startDebugging(session.id, SOURCE, [], stopOnEntry === undefined ? {} : { stopOnEntry });
  const managed = sessionManager.getSession(session.id)!;
  // Teardown only: the bridged worker is told to stop, then its process is
  // reported gone, so the close does not wait out the proxy's exit backstop.
  const close = async () => {
    const closing = sessionManager.closeSession(session.id);
    setTimeout(() => proc.exited(0), 50);
    await closing;
  };
  return { sessionManager, sessionId: session.id, managed, engine, workerMessages, attached, close };
}

describe('a Go attach by PID and Delve\'s running placeholder (issues #1537, #1643)', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => undefined);
    vi.restoreAllMocks();
  });

  it('stopOnEntry false: verified on the running verdict, answers running with the note, caches no thread, and pause goes out with 0', async () => {
    const run = await startGo('attach', false);
    cleanups.push(() => run.close());

    expect(run.attached, JSON.stringify(run.attached)).toMatchObject({ success: true, state: SessionState.RUNNING });
    expect(run.attached.data?.note).toBe(ErrorMessages.threadsUnlisted('running'));
    expect(run.attached.data).not.toHaveProperty('pending');
    expect(run.attached.data).not.toHaveProperty('location');
    // Delve received the caller's value, and the server asked for no pause.
    expect(run.engine.wire.find((c) => c.command === 'attach')?.args).toMatchObject({ mode: 'local', processId: PID, stopOnEntry: false });
    expect(run.engine.wire.filter((c) => c.command === 'pause')).toEqual([]);
    // The placeholder was never taken for a thread, nor sent over IPC.
    expect(run.engine.wire.filter((c) => c.command === 'threads').length).toBeGreaterThan(0);
    expect(run.managed.proxyManager!.getCurrentThreadId()).toBeNull();
    expect(JSON.stringify(run.workerMessages)).not.toContain(JSON.stringify(PLACEHOLDER));
    expect(JSON.stringify(run.attached)).not.toContain('__mcpDebugger');

    // list_threads while it runs: no thread, and why.
    expect(await run.sessionManager.listThreads(run.sessionId)).toEqual({ threads: [], unlisted: 'running' });

    // The pause has no thread to name: 0, the tool's own "no thread known"
    // (Delve's pause handler does not read it). The stop it causes anchors.
    const paused = await run.sessionManager.pause(run.sessionId);
    expect(paused.success, JSON.stringify(paused)).toBe(true);
    expect(run.engine.wire.filter((c) => c.command === 'pause')).toEqual([{ command: 'pause', args: { threadId: 0 } }]);
    expect(run.managed.state).toBe(SessionState.PAUSED);
    expect(run.managed.proxyManager!.getCurrentThreadId()).toBe(1);
    expect(await run.sessionManager.listThreads(run.sessionId)).toEqual({ threads: GOROUTINES });
  });

  it.each([
    ['unspecified (the Go attach default)', undefined],
    ['true', true]
  ] as const)('stopOnEntry %s: Delve\'s entry stop is observed before verification and reported as the attach\'s pause, paused on goroutine 1 with a snapshot, no running note and no pause sent', async (_label, stopOnEntry) => {
    const run = await startGo('attach', stopOnEntry);
    cleanups.push(() => run.close());

    expect(run.attached, JSON.stringify(run.attached)).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(run.attached.data?.note ?? '').not.toContain(ErrorMessages.threadsUnlisted('running'));
    expect(run.attached.data).not.toHaveProperty('pending');
    expect(run.attached.data?.location).toMatchObject({ file: SOURCE, line: 24 });
    expect(run.engine.wire.find((c) => c.command === 'attach')?.args).toMatchObject({ stopOnEntry: true });
    expect(run.engine.wire.filter((c) => c.command === 'pause')).toEqual([]);
    // Like every adapter's attach stop: a pause, the engine's own word kept.
    expect(run.managed.lastStop).toMatchObject({ reason: 'pause', rawReason: 'entry', threadId: 1 });
    expect(run.attached.data?.snapshot).toMatchObject({
      frames: [expect.objectContaining({ line: 24 })],
      locals: { n: '3' }
    });
    expect(run.managed.proxyManager!.getCurrentThreadId()).toBe(1);
    // Halted: the goroutines, no verdict.
    expect(await run.sessionManager.listThreads(run.sessionId)).toEqual({ threads: GOROUTINES });
  });

  it('a Go LAUNCH with stopOnEntry true keeps its entry stop as entry, as on main: no relabel, no rawReason', async () => {
    const run = await startGo('launch', true);
    cleanups.push(() => run.close());

    expect(run.attached, JSON.stringify(run.attached)).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(run.engine.wire.find((c) => c.command === 'launch')?.args).toMatchObject({ stopOnEntry: true });
    expect(run.managed.lastStop).toMatchObject({ reason: 'entry', threadId: 1 });
    expect(run.managed.lastStop).not.toHaveProperty('rawReason');
  });
});
