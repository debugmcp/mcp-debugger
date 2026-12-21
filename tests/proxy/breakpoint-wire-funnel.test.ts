/**
 * Structural and dynamic proof that `BreakpointWireFunnel` is the sole route by
 * which `setBreakpoints` and `setFunctionBreakpoints` reach a debug engine
 * (issue #1358, Pass 2):
 *   1. Structural scan of `src/`: every DAP-frame encoder and `IDapClient`
 *      creation site passes through `BreakpointWireFunnel`.
 *   2. Real TCP `MinimalDapClient` frame test: aborting CodeLLDB 1.12.3
 *      logpoints and conditions are stripped before bytes hit the socket,
 *      index positions are preserved 1-to-1, unarmed all-withheld requests send
 *      zero frames, and removing the last valid breakpoint sends `[]` to clear
 *      the engine while keeping withheld entries off the wire.
 *   3. 5-route DAP-write boundary spy (`launch`, `attach`, `live-set` /
 *      mid-launch resync, `restart`, and `child` adoption + live child forward):
 *      every raw `setBreakpoints` / `setFunctionBreakpoints` write traverses
 *      `BreakpointWireFunnel.prototype.send` and zero aborting entries reach
 *      the raw transport.
 *   4. Launch/dry-run/exit warning and launch-arming helpers report withheld
 *      breakpoints without double-counting them as unbound or unhit.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  CppAdapterPolicy,
  DapFrameDecoder,
  PythonAdapterPolicy,
  RustAdapterPolicy,
  encodeDapMessage,
  formatLldbWithheldReason,
  isWithheldBreakpointMessage,
  validateCodeLldbCondition,
  validateCodeLldbLogpoint,
  type AdapterPolicy
} from '@debugmcp/shared';
import { BreakpointWireFunnel } from '../../src/proxy/breakpoint-wire-funnel.js';
import { ChildConnections, type ChildAdoptionDeps } from '../../src/proxy/child-connections.js';
import { DapConnectionManager } from '../../src/proxy/dap-proxy-connection-manager.js';
import type {
  DapCommandPayload,
  DapProxyDependencies,
  IDapClient,
  IDapClientFactory,
  ProxyInitPayload,
  StatusMessage
} from '../../src/proxy/dap-proxy-interfaces.js';
import { DapProxyWorker } from '../../src/proxy/dap-proxy-worker.js';
import { MinimalDapClient } from '../../src/proxy/minimal-dap.js';
import {
  buildDryRunWithheldBreakpointWarning,
  buildFunctionBreakpointLaunchWarning,
  buildRunToCompletionSummary,
  buildUnboundBreakpointExitWarning,
  buildWithheldBreakpointLaunchWarning
} from '../../src/session/breakpoints/launch-warnings.js';
import { describeLaunchArming, hasPausingBreakpoint } from '../../src/session/launch/launch-arming.js';
import type { Breakpoint, FunctionBreakpoint } from '@debugmcp/shared';
import { createMockLogger } from '../test-utils/helpers/test-dependencies.js';
import { createMockDapClient } from '../test-utils/mocks/dap-client.js';
import { createMockFileSystem, createMockProcessSpawner } from '../test-utils/mocks/dap-proxy-doubles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_ROOT = path.join(ROOT, 'src');

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

describe('BreakpointWireFunnel — structural single-route proof across src/', () => {
  it('routes every DAP socket encoder and IDapClient creation site through BreakpointWireFunnel', () => {
    const allSrcFiles = collectTsFiles(SRC_ROOT);
    const rel = (p: string): string => path.relative(ROOT, p).replace(/\\/g, '/');

    // 1. Only `minimal-dap.ts` (engine transport) and `dap-mirror-server.ts`
    //    (outbound read-only IDE viewer mirror, never an engine) call `encodeDapMessage(`.
    const encoderCallers = allSrcFiles
      .filter((file) => /\bencodeDapMessage\s*\(/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(encoderCallers).toEqual([
      'src/proxy/dap-mirror-server.ts',
      'src/proxy/minimal-dap.ts'
    ]);

    // 2. `MinimalDapClient.sendRequest` delegates every outbound DAP request to
    //    `this.breakpointFunnel.send(...)` before `this.sendUnfilteredRequest(...)`,
    //    and `sendUnfilteredRequest` is private with no other caller.
    const minimalDapSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'minimal-dap.ts'), 'utf8');
    expect(minimalDapSource).toMatch(
      /public async sendRequest[\s\S]*?return this\.breakpointFunnel\.send<T>\([\s\S]*?this\.sendUnfilteredRequest<T>/
    );
    const unfilteredMatches = minimalDapSource.match(/\bsendUnfilteredRequest\b/g) ?? [];
    expect(unfilteredMatches).toHaveLength(2); // 1 call inside sendRequest + 1 private declaration

    // 3. Only `dap-proxy-dependencies.ts` and `child-session-manager.ts` construct
    //    `new MinimalDapClient(...)`, so in-session child adoption automatically
    //    inherits `MinimalDapClient`'s embedded `BreakpointWireFunnel`.
    const minimalDapConstructors = allSrcFiles
      .filter((file) => /\bnew MinimalDapClient\s*\(/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(minimalDapConstructors).toEqual([
      'src/proxy/child-session-manager.ts',
      'src/proxy/dap-proxy-dependencies.ts'
    ]);

    // 4. Only `dap-proxy-connection-manager.ts` and `child-connections.ts` call
    //    `dapClientFactory.create(...)`, and both attach `attachBreakpointWireFunnel`.
    const factoryCallers = allSrcFiles
      .filter((file) => /\bdapClientFactory\.create\s*\(/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(factoryCallers).toEqual([
      'src/proxy/child-connections.ts',
      'src/proxy/dap-proxy-connection-manager.ts'
    ]);
    for (const caller of factoryCallers) {
      const content = fs.readFileSync(path.join(ROOT, caller), 'utf8');
      expect(content, `${caller} must wrap created clients with attachBreakpointWireFunnel`).toContain(
        'attachBreakpointWireFunnel('
      );
    }

    // `child-connections.ts` has one throwaway `releaseByThrowaway` client used solely to
    // unblock an unadopted child (`initialize` -> `attach` -> `disconnect`); verify it
    // never sends `setBreakpoints` or `setFunctionBreakpoints`.
    const childConnSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'child-connections.ts'), 'utf8');
    const releaseStart = childConnSource.indexOf('private async releaseByThrowaway');
    const releaseEnd = childConnSource.indexOf('private takeHeld', releaseStart);
    expect(releaseStart).toBeGreaterThan(0);
    const releaseSlice = childConnSource.slice(releaseStart, releaseEnd > releaseStart ? releaseEnd : undefined);
    expect(releaseSlice).not.toContain('setBreakpoints');
    expect(releaseSlice).not.toContain('setFunctionBreakpoints');
  });
});

describe('BreakpointWireFunnel — real TCP wire proof on MinimalDapClient', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it('strips aborting CodeLLDB 1.12.3 entries before TCP write, preserves indices, and handles empty-set clears', async () => {
    const wireRequests: DebugProtocol.Request[] = [];
    let nextBpId = 500;

    const server = net.createServer((socket) => {
      const decoder = new DapFrameDecoder();
      let serverSeq = 1;
      socket.on('data', (chunk: Buffer) => {
        for (const msg of decoder.push(chunk)) {
          if (msg.type !== 'request') continue;
          const req = msg as DebugProtocol.Request;
          wireRequests.push(req);

          let body: Record<string, unknown> = {};
          if (req.command === 'setBreakpoints') {
            const bps = ((req.arguments as DebugProtocol.SetBreakpointsArguments | undefined)?.breakpoints) ?? [];
            body = {
              breakpoints: bps.map((b) => ({
                id: ++nextBpId,
                verified: true,
                line: b.line
              }))
            };
          } else if (req.command === 'setFunctionBreakpoints') {
            const fns =
              ((req.arguments as DebugProtocol.SetFunctionBreakpointsArguments | undefined)?.breakpoints) ?? [];
            body = {
              breakpoints: fns.map(() => ({
                id: ++nextBpId,
                verified: true
              }))
            };
          }

          socket.write(
            encodeDapMessage({
              seq: serverSeq++,
              type: 'response',
              request_seq: req.seq,
              success: true,
              command: req.command,
              body
            } as DebugProtocol.Response)
          );
        }
      });
    });

    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed binding ephemeral TCP server'));
          return;
        }
        resolve(addr.port);
      });
    });

    const client = new MinimalDapClient('127.0.0.1', port, CppAdapterPolicy);
    closers.push(async () => {
      client.shutdown('test cleanup');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    let gateConfig: Record<string, unknown> | undefined;
    client.setBreakpointGate(() => ({
      backendVersion: '1.12.3',
      runConfig: gateConfig
    }));

    await client.connect();

    // 1. `launch` observation sets the funnel's observedRunConfig (`{}` -> default `simple`).
    await client.sendRequest('launch', { program: '/bin/hello_world', stopOnEntry: false });
    expect(wireRequests.map((r) => r.command)).toEqual(['launch']);

    // 2. All-withheld `setBreakpoints` on an unarmed file sends ZERO frames over TCP!
    const unarmedRes = await client.sendRequest<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
      source: { path: '/src/unarmed.cpp' },
      breakpoints: [{ line: 5, logMessage: 'bad={result:?}' }]
    });
    expect(wireRequests).toHaveLength(1); // still just `launch`!
    expect(unarmedRes.body.breakpoints).toHaveLength(1);
    expect(unarmedRes.body.breakpoints[0]).toMatchObject({
      verified: false,
      line: 5,
      message: expect.stringMatching(/^Withheld \(not sent to CodeLLDB 1\.12\.3\):/)
    });

    // 3. Mixed `setBreakpoints`: indices [0] and [2] are withheld, [1] goes over TCP.
    const mixedRes = await client.sendRequest<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
      source: { path: '/src/hello_world.cpp' },
      breakpoints: [
        { line: 10, logMessage: 'r={result:?}' },
        { line: 18 },
        { line: 20, condition: 'result.4294967296 == 1' }
      ]
    });
    expect(wireRequests).toHaveLength(2);
    expect(wireRequests[1]?.command).toBe('setBreakpoints');
    expect((wireRequests[1]?.arguments as DebugProtocol.SetBreakpointsArguments).breakpoints).toEqual([
      { line: 18 }
    ]);
    expect(mixedRes.body.breakpoints).toEqual([
      {
        verified: false,
        line: 10,
        message: formatLldbWithheldReason(
          validateCodeLldbLogpoint('r={result:?}', { defaultType: 'simple', supportsNativeExpressions: true })!
        )
      },
      { id: 501, verified: true, line: 18 },
      {
        verified: false,
        line: 20,
        message: formatLldbWithheldReason(validateCodeLldbCondition('result.4294967296 == 1', 'simple')!)
      }
    ]);

    // 4. Removing line 18 while keeping withheld line 10 MUST send `breakpoints: []` over TCP
    //    to clear the previously armed line 18 on the engine without sending line 10!
    const clearRes = await client.sendRequest<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
      source: { path: '/src/hello_world.cpp' },
      breakpoints: [{ line: 10, logMessage: 'r={result:?}' }]
    });
    expect(wireRequests).toHaveLength(3);
    expect((wireRequests[2]?.arguments as DebugProtocol.SetBreakpointsArguments).breakpoints).toEqual([]);
    expect(clearRes.body.breakpoints).toHaveLength(1);
    expect(clearRes.body.breakpoints[0]?.verified).toBe(false);
    expect(isWithheldBreakpointMessage(clearRes.body.breakpoints[0]?.message)).toBe(true);

    // 5. Mixed `setFunctionBreakpoints`: `.4294967296` condition is withheld, valid function goes over TCP.
    const fnRes = await client.sendRequest<DebugProtocol.SetFunctionBreakpointsResponse>(
      'setFunctionBreakpoints',
      {
        breakpoints: [
          { name: 'bad_fn', condition: 'base.4294967296 == 1' },
          { name: 'compute_answer' }
        ]
      }
    );
    expect(wireRequests).toHaveLength(4);
    expect((wireRequests[3]?.arguments as DebugProtocol.SetFunctionBreakpointsArguments).breakpoints).toEqual([
      { name: 'compute_answer' }
    ]);
    expect(fnRes.body.breakpoints[0]?.verified).toBe(false);
    expect(isWithheldBreakpointMessage(fnRes.body.breakpoints[0]?.message)).toBe(true);
    expect(fnRes.body.breakpoints[1]).toEqual({ id: 502, verified: true });

    // 6. Under `expressions: 'native'`, `{result:?}` IS valid and goes over TCP, while `{/se result:?}` is withheld.
    gateConfig = { expressions: 'native' };
    const nativeRes = await client.sendRequest<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
      source: { path: '/src/hello_world.cpp' },
      breakpoints: [
        { line: 10, logMessage: 'r={result:?}' },
        { line: 12, logMessage: 'se={/se result:?}' }
      ]
    });
    expect(wireRequests).toHaveLength(5);
    expect((wireRequests[4]?.arguments as DebugProtocol.SetBreakpointsArguments).breakpoints).toEqual([
      { line: 10, logMessage: 'r={result:?}' }
    ]);
    expect(nativeRes.body.breakpoints[0]).toEqual({ id: 503, verified: true, line: 10 });
    expect(nativeRes.body.breakpoints[1]?.verified).toBe(false);
    expect(isWithheldBreakpointMessage(nativeRes.body.breakpoints[1]?.message)).toBe(true);
  });
});

describe('BreakpointWireFunnel — 5-route DAP-write boundary spy (launch, attach, live-set, restart, child)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  interface RawTransportRecord {
    route: string;
    command: string;
    args: unknown;
  }

  function createInstrumentedMockClient(
    route: string,
    rawCalls: RawTransportRecord[]
  ): ReturnType<typeof createMockDapClient> {
    const mock = createMockDapClient();
    let nextId = 700;
    mock.sendRequest.mockImplementation(async (command: string, args?: unknown) => {
      rawCalls.push({ route, command, args });
      if (command === 'initialize') {
        return {
          seq: 1,
          type: 'response',
          request_seq: 1,
          success: true,
          command,
          body: { supportsConfigurationDoneRequest: true, supportsLogPoints: true, supportsFunctionBreakpoints: true }
        };
      }
      if (command === 'setBreakpoints') {
        const bps = ((args as DebugProtocol.SetBreakpointsArguments | undefined)?.breakpoints) ?? [];
        return {
          seq: 2,
          type: 'response',
          request_seq: 2,
          success: true,
          command,
          body: { breakpoints: bps.map((b) => ({ id: ++nextId, verified: true, line: b.line })) }
        };
      }
      if (command === 'setFunctionBreakpoints') {
        const fns = ((args as DebugProtocol.SetFunctionBreakpointsArguments | undefined)?.breakpoints) ?? [];
        return {
          seq: 3,
          type: 'response',
          request_seq: 3,
          success: true,
          command,
          body: { breakpoints: fns.map(() => ({ id: ++nextId, verified: true })) }
        };
      }
      return {
        seq: 4,
        type: 'response',
        request_seq: 4,
        success: true,
        command,
        body: {}
      };
    });
    return mock;
  }

  async function driveWorkerHandshake(
    route: string,
    rawCalls: RawTransportRecord[],
    payloadOverrides: Partial<ProxyInitPayload>
  ): Promise<{
    worker: DapProxyWorker;
    client: ReturnType<typeof createMockDapClient>;
    messages: Array<Record<string, unknown>>;
  }> {
    const client = createInstrumentedMockClient(route, rawCalls);
    const messages: Array<Record<string, unknown>> = [];
    const fileSystem = createMockFileSystem();
    const processSpawner = createMockProcessSpawner();
    const dependencies: DapProxyDependencies = {
      loggerFactory: vi.fn().mockResolvedValue(createMockLogger()),
      fileSystem,
      processSpawner,
      dapClientFactory: { create: vi.fn(() => client as unknown as IDapClient) },
      messageSender: { send: (m: unknown) => messages.push(m as Record<string, unknown>) }
    };
    const worker = new DapProxyWorker(dependencies, { exit: vi.fn() });

    const initPayload: ProxyInitPayload = {
      cmd: 'init',
      sessionId: `sess-${route}`,
      language: 'cpp',
      executablePath: '/vendor/codelldb',
      adapterHost: '127.0.0.1',
      adapterPort: 4711,
      logDir: path.join(ROOT, 'tmp'),
      scriptPath: '/app/hello_world',
      adapterCommand: { command: '/vendor/codelldb', args: ['--port', '4711'] },
      backendVersion: '1.12.3',
      initialBreakpoints: [
        { id: 'bp-bad', file: '/app/hello_world.cpp', line: 10, logMessage: 'r={result:?}' },
        { id: 'bp-ok', file: '/app/hello_world.cpp', line: 18 }
      ],
      initialFunctionBreakpoints: [
        { name: 'bad_fn', condition: 'result.4294967296 == 1' },
        { name: 'compute_answer' }
      ],
      ...payloadOverrides
    };

    const isAttach =
      (initPayload.launchConfig as { request?: string } | undefined)?.request === 'attach';
    const initPromise = worker.handleCommand(initPayload);
    // Wait until `initialize` (for standard attach, which awaits `initialized` before `attach`)
    // or `launch` (for standard launch, which awaits `initialized` after `launch`) has been sent.
    const triggerCommand = isAttach ? 'initialize' : 'launch';
    for (let tick = 0; tick < 50; tick++) {
      if (rawCalls.some((c) => c.route === route && c.command === triggerCommand)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setImmediate(r));
    client.emit('initialized');
    await initPromise;
    // Allow async `handleInitializedEvent` (triggered by non-deferred `initialized` in launch mode) to settle.
    for (let tick = 0; tick < 20; tick++) {
      if (messages.some((m) => m.type === 'status' && m.status === 'adapter_configured_and_launched')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    return { worker, client, messages };
  }

  it('enforces withholding at the DAP-write boundary across launch, attach, live-set, restart, and child adoption', async () => {
    const funnelSpy = vi.spyOn(BreakpointWireFunnel.prototype, 'send');
    const rawCalls: RawTransportRecord[] = [];

    // --- Route 1: Launch (`DapProxyWorker.handleInitCommand` -> `handleInitializedEvent` + `sendInitialFunctionBreakpoints`) ---
    const launchRun = await driveWorkerHandshake('launch', rawCalls, {
      launchConfig: { type: 'lldb', request: 'launch', program: '/app/hello_world' }
    });

    const launchBpSynced = launchRun.messages.find(
      (m) => m.type === 'status' && m.status === 'breakpoints_synced'
    ) as StatusMessage | undefined;
    expect(launchBpSynced?.breakpoints).toEqual([
      expect.objectContaining({
        id: 'bp-bad',
        line: 10,
        verified: false,
        message: expect.stringMatching(/^Withheld \(not sent to CodeLLDB 1\.12\.3\):/)
      }),
      expect.objectContaining({
        id: 'bp-ok',
        line: 18,
        verified: true
      })
    ]);
    const launchFnSynced = launchRun.messages.find(
      (m) => m.type === 'status' && m.status === 'function_breakpoints_synced'
    ) as StatusMessage | undefined;
    expect(launchFnSynced?.functionBreakpoints).toEqual([
      expect.objectContaining({
        name: 'bad_fn',
        verified: false,
        message: expect.stringMatching(/^Withheld \(not sent to CodeLLDB 1\.12\.3\):/)
      }),
      expect.objectContaining({
        name: 'compute_answer',
        verified: true
      })
    ]);

    // --- Route 2: Live-set & mid-launch resync (`DapProxyWorker.handleDapCommand`) ---
    const liveBpCmd: DapCommandPayload = {
      cmd: 'dap',
      sessionId: 'sess-launch',
      requestId: 'req-live-bp',
      dapCommand: 'setBreakpoints',
      dapArgs: {
        source: { path: '/app/hello_world.cpp' },
        breakpoints: [
          { line: 14, logMessage: 'inFlight={result:?}' },
          { line: 18 }
        ]
      }
    };
    await launchRun.worker.handleCommand(liveBpCmd);
    const liveBpResp = launchRun.messages.find(
      (m) => m.type === 'dapResponse' && m.requestId === 'req-live-bp'
    ) as { response?: DebugProtocol.SetBreakpointsResponse } | undefined;
    expect(liveBpResp?.response?.body.breakpoints).toEqual([
      expect.objectContaining({
        line: 14,
        verified: false,
        message: expect.stringMatching(/^Withheld \(not sent to CodeLLDB 1\.12\.3\):/)
      }),
      expect.objectContaining({ line: 18, verified: true })
    ]);

    // --- Route 3: Attach (`launchConfig.request: 'attach'` initial breakpoints + post-attach live resync) ---
    const attachRun = await driveWorkerHandshake('attach', rawCalls, {
      launchConfig: { type: 'lldb', request: 'attach', pid: 4242, stopOnEntry: true }
    });
    await attachRun.worker.handleCommand({
      cmd: 'dap',
      sessionId: 'sess-attach',
      requestId: 'req-post-attach-fn',
      dapCommand: 'setFunctionBreakpoints',
      dapArgs: {
        breakpoints: [
          { name: 'bad_attach_fn', condition: '/se result.4294967296 == 1' },
          { name: 'compute_answer' }
        ]
      }
    });

    // --- Route 4: Restart (fresh worker replay + hot `restart` + post-restart resync) ---
    const restartRun = await driveWorkerHandshake('restart', rawCalls, {
      launchConfig: { type: 'lldb', request: 'launch', program: '/app/hello_world' }
    });
    await restartRun.worker.handleCommand({
      cmd: 'dap',
      sessionId: 'sess-restart',
      requestId: 'req-hot-restart',
      dapCommand: 'restart',
      dapArgs: {}
    });
    await restartRun.worker.handleCommand({
      cmd: 'dap',
      sessionId: 'sess-restart',
      requestId: 'req-after-restart-bp',
      dapCommand: 'setBreakpoints',
      dapArgs: {
        source: { path: '/app/hello_world.cpp' },
        breakpoints: [{ line: 10, logMessage: 'afterRestart={count,z}' }, { line: 18 }]
      }
    });

    // --- Route 5: Adopted child (`ChildConnections.adopt` initial line + fn bps & live child `setBreakpoints`) ---
    const childPolicyWithGuard: AdapterPolicy = {
      ...PythonAdapterPolicy,
      logpoints: CppAdapterPolicy.logpoints
    };
    const rootClient = createMockDapClient();
    const childClient = createInstrumentedMockClient('child', rawCalls);
    const childMessages: Array<Record<string, unknown>> = [];
    const logger = createMockLogger();
    const childFactory: IDapClientFactory = {
      create: vi.fn(() => childClient as unknown as IDapClient)
    };
    const realChildConnMgr = new DapConnectionManager(childFactory, logger);
    realChildConnMgr.setAdapterPolicy(childPolicyWithGuard);
    const adoptionDeps: ChildAdoptionDeps = {
      dapClientFactory: childFactory,
      connectionManager: realChildConnMgr,
      policy: childPolicyWithGuard,
      host: '127.0.0.1',
      port: 5678,
      adapterId: 'lldb',
      breakOnExceptions: 'uncaught',
      getBreakpointGate: () => ({ backendVersion: '1.12.3', runConfig: {} })
    };
    const childConnections = new ChildConnections({
      messageSender: { send: (m: unknown) => childMessages.push(m as Record<string, unknown>) },
      logger,
      adoption: adoptionDeps
    });
    childConnections.attach(rootClient, 'root-sess');
    rootClient.emit('child-report', {
      request: {
        seq: 7,
        type: 'request',
        command: 'startDebugging',
        arguments: {
          request: 'attach',
          configuration: {
            type: 'python',
            name: 'Subprocess 9001',
            subProcessId: 9001,
            connect: { host: '127.0.0.1', port: 5678 }
          }
        }
      },
      report: {
        targetId: '9001',
        name: 'Subprocess 9001',
        configuration: {
          type: 'python',
          name: 'Subprocess 9001',
          subProcessId: 9001,
          connect: { host: '127.0.0.1', port: 5678 }
        }
      }
    });
    const reportId = (childMessages.find((m) => m.status === 'child_reported')?.reportId) as string;
    const adopting = childConnections.adopt('child-sess-1', {
      reportId,
      breakpoints: [
        { id: 'c-bad', file: '/app/child.cpp', line: 9, logMessage: 'c={result:?}' },
        { id: 'c-ok', file: '/app/child.cpp', line: 15 }
      ],
      functionBreakpoints: [
        { name: 'child_bad_fn', condition: 'result.4294967296 == 1' },
        { name: 'child_ok_fn' }
      ]
    });
    for (let tick = 0; tick < 20; tick++) {
      if (rawCalls.some((c) => c.route === 'child' && c.command === 'attach')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    childClient.emit('initialized');
    await adopting;

    // Live child command (`DapProxyWorker.forwardToChild` uses `childConnections.clientOf(id)!.sendRequest(...)`):
    const adoptedClient = childConnections.clientOf('child-sess-1')!;
    const liveChildRes = await adoptedClient.sendRequest<DebugProtocol.SetBreakpointsResponse>('setBreakpoints', {
      source: { path: '/app/child.cpp' },
      breakpoints: [
        { line: 11, logMessage: 'liveChild={result:?}' },
        { line: 15 }
      ]
    });
    expect(liveChildRes.body.breakpoints[0]?.verified).toBe(false);
    expect(isWithheldBreakpointMessage(liveChildRes.body.breakpoints[0]?.message)).toBe(true);
    expect(liveChildRes.body.breakpoints[1]?.verified).toBe(true);

    // --- Global invariant assertions across ALL 5 routes ---
    const rawBpWrites = rawCalls.filter(
      (c) => c.command === 'setBreakpoints' || c.command === 'setFunctionBreakpoints'
    );
    expect(rawBpWrites.length).toBeGreaterThanOrEqual(11);
    for (const expectedRoute of ['launch', 'attach', 'restart', 'child']) {
      expect(
        rawBpWrites.some((c) => c.route === expectedRoute),
        `missing raw breakpoint writes on route ${expectedRoute}`
      ).toBe(true);
    }

    // Every raw breakpoint write traversed `BreakpointWireFunnel.prototype.send`:
    const funnelBpCalls = funnelSpy.mock.calls.filter(
      ([cmd]) => cmd === 'setBreakpoints' || cmd === 'setFunctionBreakpoints'
    );
    expect(funnelBpCalls.length).toBeGreaterThanOrEqual(rawBpWrites.length);

    // ZERO aborting logMessages or `.4294967296` conditions EVER reached the raw transport on any route!
    for (const call of rawBpWrites) {
      const serialized = JSON.stringify(call.args);
      expect(serialized, `aborting payload leaked on route ${call.route}`).not.toContain('result:?');
      expect(serialized, `aborting payload leaked on route ${call.route}`).not.toContain('count,z');
      expect(serialized, `aborting condition leaked on route ${call.route}`).not.toContain('4294967296');
    }
  });
});

describe('Withheld breakpoint reporting and launch-arming helpers', () => {
  const withheldMsg = formatLldbWithheldReason(
    validateCodeLldbLogpoint('r={result:?}', { defaultType: 'simple', supportsNativeExpressions: true })!
  );
  const withheldFnMsg = formatLldbWithheldReason(
    validateCodeLldbCondition('result.4294967296 == 1', 'simple')!
  );

  it('reports withheld line and function breakpoints in launch and dry-run warnings without counting them as unbound, unhit, or armed', () => {
    const breakpoints = new Map<string, Breakpoint>([
      [
        'bp-withheld',
        {
          id: 'bp-withheld',
          file: '/workspace/hello_world.cpp',
          line: 10,
          logMessage: 'r={result:?}',
          verified: false,
          message: withheldMsg
        }
      ],
      [
        'bp-unbound',
        {
          id: 'bp-unbound',
          file: '/workspace/hello_world.cpp',
          line: 999,
          verified: false,
          message: 'No executable code at line 999'
        }
      ]
    ]);
    const functionBreakpoints = new Map<string, FunctionBreakpoint>([
      [
        'fb-withheld',
        {
          id: 'fb-withheld',
          functionName: 'compute_answer',
          condition: 'result.4294967296 == 1',
          verified: false,
          message: withheldFnMsg
        }
      ]
    ]);

    const session = {
      breakpoints,
      functionBreakpoints,
      adapterCapabilities: { supportsLogPoints: true },
      exitCode: 0,
      lastStop: undefined,
      descendantStops: 0,
      programEndExplanation: undefined,
      run: {
        effectiveBreakOnExceptions: 'none' as const,
        launchExceptionFilters: undefined
      }
    };

    // 1. `buildWithheldBreakpointLaunchWarning` names both withheld entries with their reasons:
    const launchWarn = buildWithheldBreakpointLaunchWarning(session);
    expect(launchWarn).toContain('2 breakpoint(s) withheld without sending to the debugger:');
    expect(launchWarn).toContain('hello_world.cpp:10 (Withheld (not sent to CodeLLDB 1.12.3):');
    expect(launchWarn).toContain("function 'compute_answer' (Withheld (not sent to CodeLLDB 1.12.3):");

    // 2. `buildDryRunWithheldBreakpointWarning` predicts withholding under default `simple` and vanishes under `native`:
    const dryWarnSimple = buildDryRunWithheldBreakpointWarning(session, CppAdapterPolicy, {
      backendVersion: '1.12.3',
      runConfig: {}
    });
    expect(dryWarnSimple).toContain('2 breakpoint(s) would be withheld without sending to the debugger:');
    const dryWarnNative = buildDryRunWithheldBreakpointWarning(session, CppAdapterPolicy, {
      backendVersion: '1.12.3',
      runConfig: { expressions: 'native' }
    });
    expect(dryWarnNative).toBeUndefined();
    expect(
      buildDryRunWithheldBreakpointWarning(session, RustAdapterPolicy, {
        backendVersion: '1.13.0',
        runConfig: {}
      })
    ).toBeUndefined();

    // 3. `buildUnboundBreakpointExitWarning` reports line 999 ONLY — never the withheld line 10:
    const unboundWarn = buildUnboundBreakpointExitWarning(session);
    expect(unboundWarn).toContain('1 breakpoint(s) never bound');
    expect(unboundWarn).toContain('hello_world.cpp:999');
    expect(unboundWarn).not.toContain('hello_world.cpp:10');

    // 4. `buildFunctionBreakpointLaunchWarning` skips the withheld function breakpoint:
    expect(buildFunctionBreakpointLaunchWarning(session, CppAdapterPolicy)).toBeUndefined();

    // 5. `buildRunToCompletionSummary` excludes withheld entries from `unhitBreakpoints`:
    const completion = buildRunToCompletionSummary(session);
    expect(completion.data.unhitBreakpoints).toEqual([
      { file: '/workspace/hello_world.cpp', line: 999, verified: false }
    ]);

    // 6. `describeLaunchArming` / `hasPausingBreakpoint` exclude withheld breakpoints:
    const onlyWithheldSession = {
      ...session,
      breakpoints: new Map([['bp-withheld', breakpoints.get('bp-withheld')!]])
    };
    expect(hasPausingBreakpoint(onlyWithheldSession)).toBe(false);
    const arming = describeLaunchArming(onlyWithheldSession, false);
    expect(arming.armed).toBe(false);
    expect(arming.logpoints).toBe(0);
    expect(arming.functionBreakpoints).toBe(0);
  });
});
