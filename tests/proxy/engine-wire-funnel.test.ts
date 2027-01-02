/**
 * Structural and dynamic proof that `EngineWireFunnel` is the sole route by
 * which `setBreakpoints` and `setFunctionBreakpoints` (issue #1358, Pass 2),
 * and `evaluate` and `dataBreakpointInfo` (issue #1487), reach a debug engine:
 *   1. Structural scan of `src/`: every DAP-frame encoder and `IDapClient`
 *      creation site passes through `EngineWireFunnel`.
 *   2. Real TCP `MinimalDapClient` frame test: aborting CodeLLDB 1.12.3
 *      logpoints and conditions are stripped before bytes hit the socket,
 *      index positions are preserved 1-to-1, unarmed all-withheld requests send
 *      zero frames, and removing the last valid breakpoint sends `[]` to clear
 *      the engine while keeping withheld entries off the wire.
 *   3. 5-route DAP-write boundary spy (`launch`, `attach`, `live-set` /
 *      mid-launch resync, `restart`, and `child` adoption + live child forward):
 *      every raw `setBreakpoints` / `setFunctionBreakpoints` write traverses
 *      `EngineWireFunnel.prototype.send` and zero aborting entries reach
 *      the raw transport.
 *   4. Launch/dry-run/exit warning and launch-arming helpers report withheld
 *      breakpoints without double-counting them as unbound or unhit.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  CobolAdapterPolicy,
  CppAdapterPolicy,
  DefaultAdapterPolicy,
  DapFrameDecoder,
  DebugLanguage,
  PythonAdapterPolicy,
  RustAdapterPolicy,
  encodeDapMessage,
  ENGINE_GUARD_REFUSED_FIELD,
  ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD,
  ENGINE_GUARD_UNCHECKED_FIELD,
  ENGINE_THREADS_UNLISTED_FIELD,
  GoAdapterPolicy,
  JsDebugAdapterPolicy,
  threadsUnlistedOf,
  formatLldbWithheldReason,
  isEngineGuardRefusal,
  REFUSED_EXPRESSION_PREFIX,
  isWithheldBreakpointMessage,
  validateCodeLldbCondition,
  validateCodeLldbLogpoint,
  type AdapterPolicy,
  type Breakpoint,
  type FunctionBreakpoint,
  type IAdapterFactory,
  type IFileSystem,
  type IProxyProcess,
  type IProxyProcessLauncher
} from '@debugmcp/shared';
import { EngineWireFunnel, attachEngineWireFunnel } from '../../src/proxy/engine-wire-funnel.js';
import { DapResponseError } from '../../src/proxy/dap-response-error.js';
import { parseCobolExpression } from '../../packages/adapter-cobol/src/shim/cobol-expression.js';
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
import type { ChildSessionManager } from '../../src/proxy/child-session-manager.js';
import { ProxyManager } from '../../src/proxy/proxy-manager.js';
import { SessionManager } from '../../src/session/session-manager.js';
import {
  buildDryRunWithheldBreakpointWarning,
  buildFunctionBreakpointLaunchWarning,
  buildRunToCompletionSummary,
  buildUnboundBreakpointExitWarning,
  buildWithheldBreakpointLaunchWarning
} from '../../src/session/breakpoints/launch-warnings.js';
import { runFactsOf } from '../../src/session/run-facts.js';
import { describeLaunchArming, hasPausingBreakpoint } from '../../src/session/launch/launch-arming.js';
import { FakeDebugAdapter } from '../test-utils/fakes/fake-debug-adapter.js';
import {
  createMockFileSystem as createSessionMockFileSystem,
  createMockLogger,
  createMockNetworkManager
} from '../test-utils/helpers/test-dependencies.js';
import { createMockAdapterRegistry } from '../test-utils/mocks/mock-adapter-registry.js';
import { createMockDapClient } from '../test-utils/mocks/dap-client.js';
import { createMockFileSystem, createMockProcessSpawner } from '../test-utils/mocks/dap-proxy-doubles.js';
import { MockSessionStoreFactory } from '../../src/factories/session-store-factory.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_ROOT = path.join(ROOT, 'src');
const COBOL_SHIM_ROOT = path.join(ROOT, 'packages', 'adapter-cobol', 'src', 'shim');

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

/** Every .ts file under src/ but the named ones (repo-relative, forward slashes). */
function allSrcFilesOutside(excluded: string[]): string[] {
  return collectTsFiles(SRC_ROOT).filter((file) => !excluded.includes(path.relative(ROOT, file).replace(/\\/g, '/')));
}

describe('EngineWireFunnel — structural single-route proof across src/', () => {
  it('routes every DAP socket encoder and IDapClient creation site through EngineWireFunnel', () => {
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
    //    `this.wireFunnel.send(...)` before `this.sendUnfilteredRequest(...)`,
    //    and `sendUnfilteredRequest` is private with no other caller.
    const minimalDapSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'minimal-dap.ts'), 'utf8');
    expect(minimalDapSource).toMatch(
      /public async sendRequest[\s\S]*?return this\.wireFunnel\.send<T>\([\s\S]*?this\.sendUnfilteredRequest<T>/
    );
    const unfilteredMatches = minimalDapSource.match(/\bsendUnfilteredRequest\b/g) ?? [];
    expect(unfilteredMatches).toHaveLength(2); // 1 call inside sendRequest + 1 private declaration

    // 3. Only `dap-proxy-dependencies.ts` and `child-session-manager.ts` construct
    //    `new MinimalDapClient(...)`, so in-session child adoption automatically
    //    inherits `MinimalDapClient`'s embedded `EngineWireFunnel`.
    const minimalDapConstructors = allSrcFiles
      .filter((file) => /\bnew MinimalDapClient\s*\(/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(minimalDapConstructors).toEqual([
      'src/proxy/child-session-manager.ts',
      'src/proxy/dap-proxy-dependencies.ts'
    ]);

    // 4. Only `dap-proxy-connection-manager.ts` and `child-connections.ts` call
    //    `dapClientFactory.create(...)`, and both invoke `attachEngineWireFunnel(`
    //    in executable code (ignoring `import` statements so a leftover import cannot mask F5).
    const factoryCallers = allSrcFiles
      .filter((file) => /\bdapClientFactory\.create\s*\(/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(factoryCallers).toEqual([
      'src/proxy/child-connections.ts',
      'src/proxy/dap-proxy-connection-manager.ts'
    ]);
    for (const caller of factoryCallers) {
      const content = fs
        .readFileSync(path.join(ROOT, caller), 'utf8')
        .replace(/^\s*import\b[\s\S]*?from\s+['"][^'"]+['"];?/gm, '');
      expect(content, `${caller} must invoke attachEngineWireFunnel(`).toContain(
        'attachEngineWireFunnel('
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
    // ...nor anything that carries an expression (Gemini review, Minor 3).
    for (const command of ['evaluate', 'dataBreakpointInfo', 'setInstructionBreakpoints', 'setDataBreakpoints', 'setExceptionBreakpoints']) {
      expect(releaseSlice).not.toContain(`'${command}'`);
    }
  });

  it('reads an adapter\'s answer at the two raw boundaries only, never in send (issue #1643)', () => {
    const funnelSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'engine-wire-funnel.ts'), 'utf8');
    const minimalDapSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'minimal-dap.ts'), 'utf8');
    // The socket: the one promise a response from this connection's adapter settles.
    expect(minimalDapSource.match(/\.readAnswer\(/g) ?? []).toHaveLength(1);
    expect(minimalDapSource).toMatch(/const issueRequest = \(\): Promise<T> => this\.wireFunnel\.readAnswer\(command, new Promise<T>\(/);
    // The injected-client wrapper: around the client's own raw sendRequest.
    expect(funnelSource).toMatch(/funnel\.readAnswer\(filteredCmd, rawSendRequest<T>\(/);
    expect(funnelSource.match(/\.readAnswer\(/g) ?? []).toHaveLength(1);
    // `send` reads nothing: the reserved-field strip and the threads reading live only in readAnswer.
    const sendBody = funnelSource.slice(funnelSource.indexOf('  async send<'), funnelSource.indexOf('  private async filterSetBreakpoints'));
    expect(sendBody).not.toMatch(/withoutReserved|readThreads|readThreadList/);
    const elsewhere = allSrcFilesOutside(['src/proxy/engine-wire-funnel.ts']).filter((file) => /\breadThreadList\b/.test(fs.readFileSync(file, 'utf8')));
    expect(elsewhere).toEqual([]);
  });

  it('accounts for every engine breakpoint write inside packages/adapter-cobol/src/shim/ (P3-1)', () => {
    const shimFiles = collectTsFiles(COBOL_SHIM_ROOT);
    const rel = (p: string): string => path.relative(ROOT, p).replace(/\\/g, '/');

    // 1. Only `engine-client.ts` (to CodeLLDB) and `client-connection.ts` (back to mcp-debugger's
    //    worker, never to CodeLLDB) encode DAP frames in the shim.
    const shimEncoders = shimFiles
      .filter((file) => /\bencodeDapMessage\s*\(/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(shimEncoders).toEqual([
      'packages/adapter-cobol/src/shim/client-connection.ts',
      'packages/adapter-cobol/src/shim/engine-client.ts'
    ]);

    // 2. No file in the shim sends `setDataBreakpoints`.
    const dataBpCallers = shimFiles
      .filter((file) => /\bsetDataBreakpoints\b/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(dataBpCallers).toEqual([]);

    // 3. Only the router and the PERFORM return owner handle these breakpoint commands.
    const shimCode = (file: string) => fs.readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    const bpWriterFiles = shimFiles
      .filter(file => /\b(?:setBreakpoints|setFunctionBreakpoints|setInstructionBreakpoints)\b/.test(shimCode(file)))
      .map(rel);
    expect(bpWriterFiles).toEqual([
      'packages/adapter-cobol/src/shim/return-breakpoint.ts',
      'packages/adapter-cobol/src/shim/router.ts'
    ]);

    const routerSource = shimCode(path.join(COBOL_SHIM_ROOT, 'router.ts'));

    // 3a. The router's only instruction command is a local refusal. It must return before
    //     the default forward, with no engine.request or engine.forward route for this command.
    const instructionCommand = /\bsetInstructionBreakpoints\b/g;
    expect(routerSource.match(instructionCommand)).toHaveLength(1);
    const dispatch = routerSource.slice(routerSource.indexOf('private onClientRequest('), routerSource.indexOf('private patchInitialize('));
    expect(dispatch).toMatch(
      /case 'setInstructionBreakpoints':\s*this\.client\.send\(errorResponse\(request,\s*'[^']+'\)\);\s*return;[\s\S]*default:\s*this\.forward\(request\);/
    );

    // Only the owner writes the list. Pin both complete payloads, excluding spreads
    // and all client fields including condition, hitCondition and logMessage.
    const owner = shimCode(path.join(COBOL_SHIM_ROOT, 'return-breakpoint.ts'));
    expect(owner.match(instructionCommand)).toHaveLength(2);
    const writes = [...owner.matchAll(/engine\.request\(\s*'setInstructionBreakpoints'\s*,\s*(\{[^;]*?\})\s*[,)]/g)];
    expect(writes.map(match => match[1].replace(/\s/g, ''))).toEqual([
      '{breakpoints:[{instructionReference:hexAddress(address)}]}',
      '{breakpoints:[]}'
    ]);

    // 3b. `setFunctionBreakpoints` to the engine occurs solely in `sendEngineFunctionBreakpoints`,
    //     combining client `setFunctionBreakpoints` (already filtered by `EngineWireFunnel` under
    //     `CobolAdapterPolicy.logpoints.withholdFromWire`) with internal `{ name: RUNTIME_ERROR_FUNCTION }`
    //     (which carries no `condition`).
    const fnMatches = [...routerSource.matchAll(/engine\.request\(\s*'setFunctionBreakpoints'/g)];
    expect(fnMatches).toHaveLength(1);
    expect(routerSource).toContain('breakpoints.push({ name: RUNTIME_ERROR_FUNCTION });');

    // 3c. `setBreakpoints` to the engine goes solely through `BreakpointTable` (`onSetBreakpoints` +
    //     `resendFile`), whose internal `<entry>` stop carries no condition (`addFunctionBreakpoint('<entry>', location.path, location.line, 'COBOL entry')`),
    //     and `BreakpointTable` retains COBOL conditions and log messages locally, forwarding only native conditions.
    const setBpRequests = [...routerSource.matchAll(/engine\.request\(\s*'setBreakpoints'/g)];
    expect(setBpRequests).toHaveLength(1);
    expect(routerSource).toContain(
      "addFunctionBreakpoint('<entry>', location.path, location.line, 'COBOL entry')"
    );

    const tableSource = fs.readFileSync(path.join(COBOL_SHIM_ROOT, 'breakpoint-table.ts'), 'utf8');
    // `BreakpointTable.engineSendFor` builds `{ line: entry.line }`, never copying `logMessage` to the engine,
    // and copies only the shared native `entry.condition`.
    const engineSendSliceStart = tableSource.indexOf(
      'const breakpoints: DebugProtocol.SourceBreakpoint[] = sent.map'
    );
    expect(engineSendSliceStart).toBeGreaterThan(0);
    const engineSendSlice = tableSource.slice(
      engineSendSliceStart,
      tableSource.indexOf('recordResponse(', engineSendSliceStart)
    );
    expect(engineSendSlice).toContain('const bp: DebugProtocol.SourceBreakpoint = { line: entry.line };');
    expect(engineSendSlice).not.toContain('logMessage');
    expect(tableSource).not.toContain('parseCobolExpression');
  });

  it('accounts for every route by which an expression reaches the engine\'s preparer (issue #1487)', () => {
    const allSrcFiles = collectTsFiles(SRC_ROOT);
    const rel = (p: string): string => path.relative(ROOT, p).replace(/\\/g, '/');
    const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

    // 1. The funnel owns `evaluate` and `dataBreakpointInfo` before anything is written.
    const funnelSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'engine-wire-funnel.ts'), 'utf8');
    expect(funnelSource).toMatch(/command === 'evaluate' \|\| command === 'dataBreakpointInfo'/);
    expect(funnelSource).toMatch(/withholdExpressionFromWire/);
    // A wrapped test double gets the funnel whenever the policy has either guard.
    expect(funnelSource).toMatch(/!policy\?\.logpoints\?\.withholdFromWire && !policy\?\.logpoints\?\.withholdExpressionFromWire/);

    // 2. Server-side senders of `evaluate` in src/: the evaluate tool (since #1498 through the bound
    //    reader's `evaluateOnce`, its one send) and the JS pause wake, both via `sendDapRequest`
    //    (-> worker IPC -> the connection's `sendRequest` -> this funnel).
    const evaluateSenders = allSrcFiles
      .filter((file) => /sendDapRequest[^(]*\(\s*'evaluate'/.test(fs.readFileSync(file, 'utf8')))
      .map(rel);
    expect(evaluateSenders).toEqual([
      'src/session/execution/pause-coordinator.ts',
      'src/session/inspection/bound-stop-reader.ts'
    ]);
    // The evaluate tool sends once (#1498): its only send is the reader's `evaluateOnce`, whose only
    // request is one `sendDapRequest('evaluate')`, so the funnel judges the text once, before that send.
    const evaluator = stripComments(fs.readFileSync(path.join(SRC_ROOT, 'session', 'inspection', 'expression-evaluator.ts'), 'utf8'));
    expect(evaluator.match(/\.evaluateOnce\(/g) ?? []).toHaveLength(1);
    expect(evaluator).not.toMatch(/sendDapRequest/);
    const reader = stripComments(fs.readFileSync(path.join(SRC_ROOT, 'session', 'inspection', 'bound-stop-reader.ts'), 'utf8'));
    expect(reader.match(/sendDapRequest<[^>]*>\('evaluate'/g) ?? []).toHaveLength(1);
    // Nothing in src/ sends `dataBreakpointInfo`, `setExpression`, `_adapterSettings`, or a `hitCondition`
    // (CodeLLDB 1.12.3 parses `hitCondition` with the same `unsigned`, `hit_condition.rs:20-27`).
    for (const file of allSrcFiles.filter((f) => rel(f) !== 'src/proxy/engine-wire-funnel.ts')) {
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      expect(code, rel(file)).not.toMatch(/['"](?:dataBreakpointInfo|setExpression|_adapterSettings)['"]/);
      expect(code, rel(file)).not.toMatch(/\bhitCondition\b/);
      // Gemini review, Minor 3: CodeLLDB 1.12.3 prepares the `condition` of an instruction or data
      // breakpoint and of a `setExceptionBreakpoints` filter option with the same `unsigned` (proven live
      // to abort at `expressions/mod.rs:30:46`), and no funnel judges those. Nothing in src/ writes them:
      // the mirror only soft-succeeds the first two (checked below), and no exception request carries
      // `filterOptions`.
      expect(code, rel(file)).not.toMatch(/\bfilterOptions\b/);
      if (rel(file) !== 'src/proxy/dap-mirror-server.ts') {
        expect(code, rel(file)).not.toMatch(/['"](?:setInstructionBreakpoints|setDataBreakpoints)['"]/);
      }
    }

    // 3. The mirror (expose_session) forwards an IDE's `evaluate`, with any context, and nothing else
    //    that prepares an expression, through the worker's root client.
    const mirrorSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'dap-mirror-server.ts'), 'utf8');
    const forwarded = /const FORWARDED_REQUESTS = new Set\(\[([\s\S]*?)\]\)/.exec(mirrorSource)?.[1] ?? '';
    const forwardedCommands = [...forwarded.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(forwardedCommands).toContain('evaluate');
    for (const command of [
      'dataBreakpointInfo', 'setExpression', 'setVariable', '_adapterSettings', 'completions',
      'setInstructionBreakpoints', 'setDataBreakpoints', 'setExceptionBreakpoints', 'setBreakpoints', 'setFunctionBreakpoints'
    ]) {
      expect(forwardedCommands).not.toContain(command);
    }
    const workerSource = fs.readFileSync(path.join(SRC_ROOT, 'proxy', 'dap-proxy-worker.ts'), 'utf8');
    expect(workerSource).toMatch(
      /forwardRequest: async \(command, args\) => \{[\s\S]*?const client = this\.dapClient;[\s\S]*?return client\.sendRequest<DebugProtocol\.Response>\(command, args\);/
    );

    // 4. The COBOL shim: every engine `evaluate` it sends. Only two carry client text: the client's own
    //    request forwarded with only its frameId remapped (`onEvaluate`), and a logpoint field
    //    (`evaluateForLog`), whose breakpoint the funnel withholds when the field aborts. The rest build
    //    their text from the symbol manifest or fixed libcob names.
    const shimFiles = collectTsFiles(COBOL_SHIM_ROOT);
    const evaluateSites = shimFiles.flatMap((file) =>
      [...fs.readFileSync(file, 'utf8').matchAll(/engine\.request\(\s*'evaluate'\s*,\s*\{([^}]*)\}/g)].map(
        (m) => `${rel(file)}: ${m[1].trim()}`
      )
    );
    expect(evaluateSites).toEqual([
      // Fixed text: the running statement of an attached program (issue #1294).
      "packages/adapter-cobol/src/shim/handlers/stack-trace.ts: expression: STATEMENT_EXPRESSION, frameId, context: 'variables'",
      "packages/adapter-cobol/src/shim/memory-reader.ts: expression, frameId, context: 'variables'",
      "packages/adapter-cobol/src/shim/perform-escape.ts: expression, frameId, context: 'variables'",
      "packages/adapter-cobol/src/shim/perform-frames.ts: expression: DEPTH_EXPRESSION, frameId, context: 'variables'",
      "packages/adapter-cobol/src/shim/perform-frames.ts: expression, frameId, context: 'variables'",
      "packages/adapter-cobol/src/shim/perform-frames.ts: expression, frameId, context: 'variables'",
      "packages/adapter-cobol/src/shim/perform-frames.ts: expression, frameId, context: 'variables'",
      "packages/adapter-cobol/src/shim/router.ts: expression: text, frameId: top?.id, context: 'watch'"
    ]);
    const runtimeMessage = fs.readFileSync(path.join(COBOL_SHIM_ROOT, 'runtime-message.ts'), 'utf8');
    expect(runtimeMessage).toMatch(/request\('evaluate', \{ expression, frameId, context: 'variables' \}\)/);
    const routerSource = fs.readFileSync(path.join(COBOL_SHIM_ROOT, 'router.ts'), 'utf8');
    const onEvaluate = routerSource.slice(
      routerSource.indexOf('private onEvaluate('),
      routerSource.indexOf('private async anchorFrame(')
    );
    expect(onEvaluate).toContain('const engineArgs: DebugProtocol.EvaluateArguments = cachedFrame?.evalFrameId !== undefined ? { ...args, frameId: cachedFrame.evalFrameId } : args;');
    expect(onEvaluate).not.toMatch(/expression:/);
    // One COBOL logpoint grammar: the shim interpolates with the splitter the COBOL policy guards with.
    expect(routerSource).toContain('for (const part of splitCobolLogMessage(message)) {');
    expect(routerSource).toContain('await this.evaluateForLog(part.expression, top)');
    const lldbShared = fs.readFileSync(path.join(ROOT, 'packages', 'shared', 'src', 'interfaces', 'lldb-policy-shared.ts'), 'utf8');
    expect(lldbShared).toContain('for (const field of cobolLogMessageFields(logMessage)) {');
  });

  it('never refuses a text the COBOL shim would answer itself (issue #1487)', () => {
    const refusedTexts = [
      'result.4294967296',
      'x . 4294967296',
      'WS-TOTAL.4294967296',
      '&result,[4294967296]',
      'WS-TOTAL,[4294967296]',
      '/hex WS-TOTAL,[4294967296]',
      '/nat x,[4294967296]',
      '?x.4294967296'
    ];
    for (const text of refusedTexts) {
      const refused = CobolAdapterPolicy.logpoints.withholdExpressionFromWire!(
        { command: 'evaluate', args: { expression: text, context: text.startsWith('?') ? 'repl' : 'variables' } },
        { backendVersion: '1.12.3', runConfig: {} }
      );
      expect(refused, text).toBeDefined();
      expect(parseCobolExpression(text), text).toBeUndefined();
      expect(parseCobolExpression(text.trim().replace(/^\?/, '')), text).toBeUndefined();
    }
  });
});

describe('EngineWireFunnel — real TCP wire proof on MinimalDapClient', () => {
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

    // 1. `launch` goes out as is; with no run config from the gate the mode is the default `simple`.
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

describe('EngineWireFunnel — 5-route DAP-write boundary spy (launch, attach, live-set, restart, child)', () => {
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
    const funnelSpy = vi.spyOn(EngineWireFunnel.prototype, 'send');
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

    // --- Route 5 (F5 fence): Adopted child constructed via production `new MinimalDapClient` over real TCP ---
    // A fresh `MinimalDapClient` starts with `backendVersion: undefined` and ONLY withholds when
    // `ChildConnections.adopt` applies `attachEngineWireFunnel` with `deps.getBreakpointGate`!
    let nextChildBpId = 900;
    const childTcpServer = net.createServer((socket) => {
      const decoder = new DapFrameDecoder();
      let serverSeq = 1;
      socket.on('data', (chunk: Buffer) => {
        for (const msg of decoder.push(chunk)) {
          if (msg.type !== 'request') continue;
          const req = msg as DebugProtocol.Request;
          rawCalls.push({ route: 'child', command: req.command, args: req.arguments });

          let body: Record<string, unknown> = {};
          if (req.command === 'initialize') {
            body = {
              supportsConfigurationDoneRequest: true,
              supportsLogPoints: true,
              supportsFunctionBreakpoints: true
            };
          } else if (req.command === 'setBreakpoints') {
            const bps = ((req.arguments as DebugProtocol.SetBreakpointsArguments | undefined)?.breakpoints) ?? [];
            body = {
              breakpoints: bps.map((b) => ({ id: ++nextChildBpId, verified: true, line: b.line }))
            };
          } else if (req.command === 'setFunctionBreakpoints') {
            const fns =
              ((req.arguments as DebugProtocol.SetFunctionBreakpointsArguments | undefined)?.breakpoints) ?? [];
            body = {
              breakpoints: fns.map(() => ({ id: ++nextChildBpId, verified: true }))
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

          if (req.command === 'attach') {
            socket.write(
              encodeDapMessage({
                seq: serverSeq++,
                type: 'event',
                event: 'initialized'
              } as DebugProtocol.Event)
            );
          }
        }
      });
    });

    const childPort = await new Promise<number>((resolve, reject) => {
      childTcpServer.once('error', reject);
      childTcpServer.listen(0, '127.0.0.1', () => {
        const addr = childTcpServer.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed binding child TCP server'));
          return;
        }
        resolve(addr.port);
      });
    });

    let childConnections: ChildConnections | undefined;
    try {
      const childPolicyWithGuard: AdapterPolicy = {
        ...PythonAdapterPolicy,
        logpoints: CppAdapterPolicy.logpoints
      };
      const rootClient = createMockDapClient();
      const childMessages: Array<Record<string, unknown>> = [];
      const logger = createMockLogger();
      // Exact production `dapClientFactory` (`src/proxy/dap-proxy-dependencies.ts:59`):
      // returns a brand-new `MinimalDapClient` on every `create(...)` call!
      const productionChildFactory: IDapClientFactory = {
        create: (host, port, policy, options) => new MinimalDapClient(host, port, policy, options)
      };
      const realChildConnMgr = new DapConnectionManager(productionChildFactory, logger);
      realChildConnMgr.setAdapterPolicy(childPolicyWithGuard);
      const adoptionDeps: ChildAdoptionDeps = {
        dapClientFactory: productionChildFactory,
        connectionManager: realChildConnMgr,
        policy: childPolicyWithGuard,
        host: '127.0.0.1',
        port: childPort,
        adapterId: 'lldb',
        breakOnExceptions: 'uncaught',
        getBreakpointGate: () => ({ backendVersion: '1.12.3', runConfig: {} })
      };
      childConnections = new ChildConnections({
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
              connect: { host: '127.0.0.1', port: childPort }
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
            connect: { host: '127.0.0.1', port: childPort }
          }
        }
      });
      const reportId = (childMessages.find((m) => m.status === 'child_reported')?.reportId) as string;
      await childConnections.adopt('child-sess-1', {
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

      // Live child command (`DapProxyWorker.forwardToChild` uses `childConnections.clientOf(id)!.sendRequest(...)`):
      const adoptedClient = childConnections.clientOf('child-sess-1')!;
      const liveChildRes = await adoptedClient.sendRequest<DebugProtocol.SetBreakpointsResponse>(
        'setBreakpoints',
        {
          source: { path: '/app/child.cpp' },
          breakpoints: [
            { line: 11, logMessage: 'liveChild={result:?}' },
            { line: 15 }
          ]
        }
      );
      expect(liveChildRes.body.breakpoints[0]?.verified).toBe(false);
      expect(isWithheldBreakpointMessage(liveChildRes.body.breakpoints[0]?.message)).toBe(true);
      expect(liveChildRes.body.breakpoints[1]?.verified).toBe(true);
    } finally {
      await childConnections?.closeAll('test cleanup');
      await new Promise<void>((resolve) => childTcpServer.close(() => resolve()));
    }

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

    // Every raw breakpoint write traversed `EngineWireFunnel.prototype.send`:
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

  it('never writes an aborting evaluate on the server route or the mirror route, and the session answers the next request (issue #1487)', async () => {
    const funnelSpy = vi.spyOn(EngineWireFunnel.prototype, 'send');
    const rawCalls: RawTransportRecord[] = [];
    const run = await driveWorkerHandshake('evaluate', rawCalls, {
      launchConfig: { type: 'lldb', request: 'launch', program: '/app/hello_world' },
      initialBreakpoints: [{ id: 'bp-ok', file: '/app/hello_world.cpp', line: 18 }],
      initialFunctionBreakpoints: []
    });

    // Server route: `evaluate_expression` -> ProxyManager -> IPC 'dap' -> DapProxyWorker.handleDapCommand.
    await run.worker.handleCommand({
      cmd: 'dap',
      sessionId: 'sess-evaluate',
      requestId: 'req-eval-bad',
      dapCommand: 'evaluate',
      dapArgs: { expression: 'result.4294967296', frameId: 1000, context: 'variables' }
    });
    const refused = run.messages.find((m) => m.type === 'dapResponse' && m.requestId === 'req-eval-bad') as
      | { success?: boolean; error?: string; response?: DebugProtocol.Response }
      | undefined;
    expect(refused?.success).toBe(false);
    expect(refused?.error).toMatch(/^Refused \(not sent to CodeLLDB 1\.12\.3\): evaluate expression "result\.4294967296": tuple index '4294967296' exceeds u32::MAX/);
    expect(refused?.response?.success).toBe(false);
    expect(refused?.response?.command).toBe('evaluate');
    expect((refused as { writtenAfter?: number } | undefined)?.writtenAfter).toBeUndefined();

    // The same connection answers the next evaluate, and a REPL command line (never prepared) is sent as is.
    for (const [requestId, dapArgs] of [
      ['req-eval-ok', { expression: 'result.0', frameId: 1000, context: 'variables' }],
      ['req-eval-repl-command', { expression: 'p result.4294967296', frameId: 1000, context: 'repl' }]
    ] as const) {
      await run.worker.handleCommand({ cmd: 'dap', sessionId: 'sess-evaluate', requestId, dapCommand: 'evaluate', dapArgs });
      const answer = run.messages.find((m) => m.type === 'dapResponse' && m.requestId === requestId) as { success?: boolean } | undefined;
      expect(answer?.success, requestId).toBe(true);
    }

    // Mirror route (`expose_session`): DapMirrorServer -> host.forwardRequest -> this.dapClient.sendRequest.
    const mirrorClient = (run.worker as unknown as { dapClient: IDapClient }).dapClient;
    await expect(
      mirrorClient.sendRequest('evaluate', { expression: '?x.4294967296', frameId: 1000, context: 'repl' })
    ).rejects.toThrow(/^Refused \(not sent to CodeLLDB 1\.12\.3\): evaluate expression "x\.4294967296"/);
    await expect(
      mirrorClient.sendRequest('evaluate', { expression: '&result,[4294967296]', context: 'hover' })
    ).rejects.toThrow(/array length '4294967296'/);
    await expect(
      mirrorClient.sendRequest('dataBreakpointInfo', { name: 'result.4294967296', frameId: 1000 })
    ).rejects.toThrow(/^Refused \(not sent to CodeLLDB 1\.12\.3\): dataBreakpointInfo expression/);

    const rawEvaluates = rawCalls.filter((c) => c.command === 'evaluate' || c.command === 'dataBreakpointInfo');
    expect(rawEvaluates.map((c) => (c.args as { expression?: string }).expression)).toEqual([
      'result.0',
      'p result.4294967296'
    ]);
    const funnelEvaluates = funnelSpy.mock.calls.filter(([cmd]) => cmd === 'evaluate' || cmd === 'dataBreakpointInfo');
    expect(funnelEvaluates).toHaveLength(6);
  });

  it('a guard that throws on the worker route sends the evaluate and the worker keeps answering (issue #1487 follow-up)', async () => {
    vi.spyOn(CppAdapterPolicy.logpoints, 'withholdExpressionFromWire').mockImplementation(() => {
      throw new RangeError('expression guard bug');
    });
    const rawCalls: RawTransportRecord[] = [];
    const run = await driveWorkerHandshake('evaluate-throws', rawCalls, {
      launchConfig: { type: 'lldb', request: 'launch', program: '/app/hello_world' },
      initialBreakpoints: [{ id: 'bp-ok', file: '/app/hello_world.cpp', line: 18 }],
      initialFunctionBreakpoints: []
    });
    for (const requestId of ['req-throws-1', 'req-throws-2']) {
      await run.worker.handleCommand({
        cmd: 'dap',
        sessionId: 'sess-evaluate-throws',
        requestId,
        dapCommand: 'evaluate',
        dapArgs: { expression: 'result.4294967296', frameId: 1000, context: 'variables' }
      });
      const answer = run.messages.find((m) => m.type === 'dapResponse' && m.requestId === requestId) as
        | { success?: boolean; body?: Record<string, unknown> }
        | undefined;
      expect(answer?.success, requestId).toBe(true);
      expect(answer?.body?.[ENGINE_GUARD_UNCHECKED_FIELD], requestId).toMatch(/^Not checked \(the check failed: expression guard bug\)/);
    }
    expect(rawCalls.filter((c) => c.command === 'evaluate')).toHaveLength(2);
  });
});

describe('EngineWireFunnel — a guard that throws fails open (issue #1487 follow-up)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const throwingPolicy: AdapterPolicy = {
    ...CppAdapterPolicy,
    logpoints: {
      ...CppAdapterPolicy.logpoints,
      withholdFromWire: () => {
        throw new RangeError('breakpoint guard bug');
      },
      withholdExpressionFromWire: () => {
        throw new RangeError('expression guard bug');
      }
    }
  };

  it('sends the request unchanged, logs once, and never fails the caller', async () => {
    const logged: string[] = [];
    const funnel = new EngineWireFunnel(throwingPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }), {
      logGuardFailure: (message) => logged.push(message)
    });
    const written: Array<{ command: string; args: unknown }> = [];
    const rawSend = async (command: string, args: unknown) => {
      written.push({ command, args });
      const entries = (args as { breakpoints?: unknown[] } | undefined)?.breakpoints;
      const body = Array.isArray(entries)
        ? { breakpoints: entries.map((_, i) => ({ id: 100 + i, verified: true, ...(i === 1 ? { message: 'engine note' } : {}) })) }
        : { result: '1' };
      return { type: 'response', seq: 1, request_seq: 1, success: true, command, body } as DebugProtocol.Response;
    };
    const notChecked = /^Not checked \(the check failed: (?:expression|breakpoint) guard bug\); sent as written\.$/;
    const evaluateArgs = { expression: 'result.4294967296', frameId: 1000, context: 'variables' };
    const evaluated = await funnel.send('evaluate', evaluateArgs, rawSend);
    expect(evaluated).toMatchObject({ success: true, body: { result: '1' } });
    expect((evaluated.body as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD]).toMatch(notChecked);
    await expect(funnel.send('dataBreakpointInfo', { name: 'x' }, rawSend)).resolves.toMatchObject({ success: true });
    const bpArgs = { source: { path: '/app/a.cpp' }, breakpoints: [{ line: 3, logMessage: 'r={result:?}' }, { line: 4 }] };
    const set = (await funnel.send('setBreakpoints', bpArgs, rawSend)) as DebugProtocol.SetBreakpointsResponse;
    expect(set.success).toBe(true);
    // Each entry sent unchecked says so in a typed field; the engine's own message is left as it said it.
    const entryNote = (bp: DebugProtocol.Breakpoint | undefined) => (bp as Record<string, unknown> | undefined)?.[ENGINE_GUARD_UNCHECKED_FIELD];
    expect(entryNote(set.body.breakpoints[0])).toMatch(notChecked);
    expect(set.body.breakpoints[0]?.message).toBeUndefined();
    expect(entryNote(set.body.breakpoints[1])).toMatch(notChecked);
    expect(set.body.breakpoints[1]?.message).toBe('engine note');
    const fnArgs = { breakpoints: [{ name: 'f', condition: 'x.4294967296 == 1' }] };
    const fnSet = (await funnel.send('setFunctionBreakpoints', fnArgs, rawSend)) as DebugProtocol.SetFunctionBreakpointsResponse;
    expect(entryNote(fnSet.body.breakpoints[0])).toMatch(notChecked);
    expect(written).toEqual([
      { command: 'evaluate', args: evaluateArgs },
      { command: 'dataBreakpointInfo', args: { name: 'x' } },
      { command: 'setBreakpoints', args: bpArgs },
      { command: 'setFunctionBreakpoints', args: fnArgs }
    ]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^\[EngineWireFunnel\] the evaluate guard threw \(RangeError: expression guard bug\); sent as written$/);
  });

  it('an unchecked evaluate the engine answers with an error carries the note in that error too', async () => {
    const funnel = new EngineWireFunnel(throwingPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }), {
      logGuardFailure: () => undefined
    });
    const rawSend = async (command: string): Promise<DebugProtocol.Response> => {
      throw new DapResponseError({ type: 'response', seq: 1, request_seq: 1, success: false, command, message: 'Syntax error: x' });
    };
    const failure = await funnel.send('evaluate', { expression: 'x.4294967296', context: 'variables' }, rawSend).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(DapResponseError);
    expect((failure as DapResponseError).message).toBe('Syntax error: x');
    expect(((failure as DapResponseError).response.body as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD]).toMatch(
      /^Not checked \(the check failed: expression guard bug\); sent as written\.$/
    );
  });

  it('a deeply nested text is sent with its "Not checked" note, never refused for its depth (issue #1487)', async () => {
    const deep = '/nat ' + '('.repeat(120) + '1' + ')'.repeat(120);
    const notes: string[] = [];
    const written: unknown[] = [];
    const rawSend = async (command: string, args: unknown): Promise<DebugProtocol.Response> => {
      written.push(args);
      return { type: 'response', seq: 1, request_seq: 1, success: true, command, body: { result: '1', variablesReference: 0 } };
    };
    const funnel = new EngineWireFunnel(CppAdapterPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }));
    const answered = await funnel.send('evaluate', { expression: deep, context: 'variables' }, rawSend, { onUnchecked: (note) => notes.push(note) });
    expect(written).toHaveLength(1);
    expect(notes).toEqual([expect.stringMatching(/^Not checked: this evaluate expression nests deeply \(depth 120\)\. The pinned engine/)]);
    expect((answered.body as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD]).toBe(notes[0]);
    // A setBreakpoints entry goes out with the typed note.
    const set = (await funnel.send('setBreakpoints', { source: { path: '/a.cpp' }, breakpoints: [{ line: 3, condition: deep }] }, async (command) => ({
      type: 'response', seq: 1, request_seq: 1, success: true, command, body: { breakpoints: [{ id: 1, verified: true }] }
    }))) as DebugProtocol.SetBreakpointsResponse;
    expect((set.body.breakpoints[0] as unknown as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD]).toMatch(/^Not checked: this condition nests deeply \(depth 120\)/);
    // The engine then dies on it: the hook had already told the caller.
    const lost = await funnel
      .send('evaluate', { expression: deep, context: 'variables' }, async () => { throw new Error('Debug adapter connection closed unexpectedly'); }, { onUnchecked: (note) => notes.push(note) })
      .then(() => undefined, (error: unknown) => error);
    expect((lost as Error).message).toBe('Debug adapter connection closed unexpectedly');
    expect(notes).toHaveLength(2);
  });

  it('the dry run lists only refusals: a deeply nested breakpoint is sent, never reported as withheld (issue #1487)', () => {
    const deep = '/nat ' + '('.repeat(120) + '1' + ')'.repeat(120);
    const session = {
      breakpoints: new Map([
        ['b1', { id: 'b1', file: '/w/a.cpp', line: 3, condition: deep, verified: false }],
        ['b2', { id: 'b2', file: '/w/a.cpp', line: 4, condition: 'x.4294967296 == 1', verified: false }]
      ]),
      functionBreakpoints: new Map([['f1', { id: 'f1', functionName: 'main', condition: deep, verified: false }]])
    } as unknown as Parameters<typeof buildDryRunWithheldBreakpointWarning>[0];
    const warning = buildDryRunWithheldBreakpointWarning(session, CppAdapterPolicy, { backendVersion: '1.12.3', runConfig: {} });
    expect(warning).toMatch(/^1 breakpoint\(s\) would be withheld without sending to the debugger: a\.cpp:4 /);
    expect(warning).not.toContain('[object Object]');
  });

  it('hooks.onUnchecked: called with the note before the request is written (Gemini review, M18)', async () => {
    const funnel = new EngineWireFunnel(throwingPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }), { logGuardFailure: () => undefined });
    const order: string[] = [];
    const notes: string[] = [];
    const rawSend = async (command: string): Promise<DebugProtocol.Response> => {
      order.push('write');
      return { type: 'response', seq: 1, request_seq: 1, success: true, command, body: { result: '1', variablesReference: 0 } };
    };
    await funnel.send('evaluate', { expression: 'x', context: 'variables' }, rawSend, {
      onUnchecked: (note) => { order.push('note'); notes.push(note); }
    });
    expect(order).toEqual(['note', 'write']);
    expect(notes).toEqual([expect.stringMatching(/^Not checked \(the check failed: (RangeError: )?expression guard bug\); sent as written\.$/)]);
  });

  it('hooks.onUnchecked: already called when the adapter then dies without answering (Gemini review, M18)', async () => {
    const funnel = new EngineWireFunnel(throwingPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }), { logGuardFailure: () => undefined });
    const notes: string[] = [];
    let noteBeforeLoss = false;
    const rawSend = async (): Promise<DebugProtocol.Response> => {
      noteBeforeLoss = notes.length === 1;
      throw new Error('Debug adapter connection closed unexpectedly');
    };
    const failure = await funnel
      .send('dataBreakpointInfo', { name: 'x' }, rawSend, { onUnchecked: (note) => notes.push(note) })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Debug adapter connection closed unexpectedly');
    expect(noteBeforeLoss).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^Not checked \(the check failed: /);
  });

  it('hooks.onUnchecked: not called for a request the guard decided (Gemini review, M18)', async () => {
    const funnel = new EngineWireFunnel(CppAdapterPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }));
    const notes: string[] = [];
    await funnel.send('evaluate', { expression: 'x', context: 'variables' }, async (command) => ({
      type: 'response', seq: 1, request_seq: 1, success: true, command, body: { result: '1', variablesReference: 0 }
    }), { onUnchecked: (note) => notes.push(note) });
    await funnel.send('evaluate', { expression: 'x.4294967296', context: 'variables' }, async () => { throw new Error('never written'); }, {
      onUnchecked: (note) => notes.push(note)
    }).catch(() => undefined);
    expect(notes).toEqual([]);
  });

  it('a breakpoint write the engine refuses as a whole keeps the notes of the entries sent unchecked (review pass 3)', async () => {
    const funnel = new EngineWireFunnel(throwingPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }), {
      logGuardFailure: () => undefined
    });
    const rawSend = async (command: string): Promise<DebugProtocol.Response> => {
      throw new DapResponseError({ type: 'response', seq: 1, request_seq: 1, success: false, command, message: 'Not supported in noDebug mode.' });
    };
    const failure = await funnel
      .send('setBreakpoints', { source: { path: '/a.cpp' }, breakpoints: [{ line: 1 }, { line: 2 }] }, rawSend)
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(DapResponseError);
    expect((failure as DapResponseError).message).toBe('Not supported in noDebug mode.');
    const notes = ((failure as DapResponseError).response.body as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD];
    expect(notes).toEqual([expect.stringMatching(/^Not checked/), expect.stringMatching(/^Not checked/)]);
  });

  it('the mixed case: the carried notes are aligned with the request, not with the entries left after a withhold', async () => {
    // Entry 0 is withheld (a proven abort), entry 1's guard throws (sent unchecked); the engine refuses the write.
    const mixed: AdapterPolicy = {
      ...CppAdapterPolicy,
      logpoints: {
        ...CppAdapterPolicy.logpoints,
        withholdFromWire: (bp, gate) => {
          if (bp.condition === 'boom') throw new RangeError('guard bug');
          return CppAdapterPolicy.logpoints!.withholdFromWire!(bp, gate);
        }
      }
    };
    const funnel = new EngineWireFunnel(mixed, () => ({ backendVersion: '1.12.3', runConfig: {} }), { logGuardFailure: () => undefined });
    const sent: unknown[] = [];
    const rawSend = async (command: string, args: unknown): Promise<DebugProtocol.Response> => {
      sent.push(args);
      throw new DapResponseError({ type: 'response', seq: 1, request_seq: 1, success: false, command, message: 'refused' });
    };
    const failure = (await funnel
      .send('setBreakpoints', { source: { path: '/a.cpp' }, breakpoints: [{ line: 1, condition: 'x.4294967296 == 1' }, { line: 2, condition: 'boom' }] }, rawSend)
      .then(() => undefined, (error: unknown) => error)) as DapResponseError;
    expect((sent[0] as { breakpoints: unknown[] }).breakpoints).toEqual([{ line: 2, condition: 'boom' }]);
    const notes = (failure.response.body as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD] as unknown[];
    expect(notes).toHaveLength(2);
    expect(notes[0]).toBeUndefined();
    expect(notes[1]).toMatch(/^Not checked \(the check failed: guard bug\)/);
  });

  describe('an adapter cannot assert a server fact through the reserved fields (review pass 3)', () => {
    const forged = 'Not checked (the check failed: forged); sent as written.';
    const policies: Array<[string, AdapterPolicy]> = [['a guarding policy', CppAdapterPolicy], ['a policy with no guard', DefaultAdapterPolicy]];
    // The adapter's answer as the raw boundary reads it (issue #1643): both
    // production boundaries, MinimalDapClient's socket and the injected-client
    // wrapper, hand `send` an answer `readAnswer` has read; `send` reads none.
    const atBoundary = <T extends DebugProtocol.Response>(funnel: EngineWireFunnel, answer: (command: string) => Promise<T>) =>
      (command: string) => funnel.readAnswer(command, answer(command));

    it.each(policies)('%s: an answer\'s unchecked fields are dropped', async (_label, policy) => {
      const funnel = new EngineWireFunnel(policy, () => ({ backendVersion: '1.12.3', runConfig: {} }));
      const evaluated = await funnel.send('evaluate', { expression: 'x', context: 'variables' }, atBoundary(funnel, async () => ({
        type: 'response', seq: 1, request_seq: 1, success: true, command: 'evaluate',
        body: { result: '1', variablesReference: 0, [ENGINE_GUARD_UNCHECKED_FIELD]: forged }
      })));
      expect(evaluated.body).toEqual({ result: '1', variablesReference: 0 });
      const set = (await funnel.send('setBreakpoints', { source: { path: '/a.cpp' }, breakpoints: [{ line: 1 }] }, atBoundary(funnel, async () => ({
        type: 'response', seq: 1, request_seq: 1, success: true, command: 'setBreakpoints',
        body: { breakpoints: [{ id: 1, verified: true, [ENGINE_GUARD_UNCHECKED_FIELD]: forged }] }
      })))) as DebugProtocol.SetBreakpointsResponse;
      expect(set.body.breakpoints).toEqual([{ id: 1, verified: true }]);
      // Nor the threads verdict (issue #1643): a real list stays as listed.
      const listed = await funnel.send('threads', {}, atBoundary(funnel, async () => ({
        type: 'response', seq: 1, request_seq: 1, success: true, command: 'threads',
        body: { threads: [{ id: 7, name: 'thread #1' }], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }
      })));
      expect(listed.body).toEqual({ threads: [{ id: 7, name: 'thread #1' }] });
      expect(threadsUnlistedOf(await funnel.send('threads', {}, atBoundary(funnel, async () => ({
        type: 'response', seq: 1, request_seq: 1, success: true, command: 'threads',
        body: { threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }
      }))))).toBeUndefined();
    });

    it.each(policies)('%s: an error\'s refusal marker and entry notes are dropped', async (_label, policy) => {
      const funnel = new EngineWireFunnel(policy, () => ({ backendVersion: '1.12.3', runConfig: {} }));
      const refusal = await funnel
        .send('evaluate', { expression: 'x', context: 'variables' }, atBoundary(funnel, async () => {
          throw new DapResponseError({
            type: 'response', seq: 1, request_seq: 1, success: false, command: 'evaluate', message: 'no',
            body: { [ENGINE_GUARD_REFUSED_FIELD]: true, error: { id: 1, format: 'no' } }
          });
        }))
        .then(() => undefined, (error: unknown) => error);
      expect(isEngineGuardRefusal(refusal)).toBe(false);
      expect((refusal as DapResponseError).response.body).toEqual({ error: { id: 1, format: 'no' } });
      const write = await funnel
        .send('setBreakpoints', { source: { path: '/a.cpp' }, breakpoints: [{ line: 1 }] }, atBoundary(funnel, async () => {
          throw new DapResponseError({
            type: 'response', seq: 1, request_seq: 1, success: false, command: 'setBreakpoints', message: 'no',
            body: { [ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD]: [forged] }
          });
        }))
        .then(() => undefined, (error: unknown) => error);
      expect((write as DapResponseError).response.body).toEqual({});
    });
  });

  it('marks its own refusal with a typed field, which is what consumers compare (review pass 3)', async () => {
    const funnel = new EngineWireFunnel(CppAdapterPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }));
    const refusal = await funnel
      .send('evaluate', { expression: 'x.4294967296', context: 'variables' }, async () => { throw new Error('never written'); })
      .then(() => undefined, (error: unknown) => error);
    expect(isEngineGuardRefusal(refusal)).toBe(true);
    // An adapter's own error that merely begins with the same words is not the funnel's refusal.
    expect(isEngineGuardRefusal(new DapResponseError({ type: 'response', seq: 1, request_seq: 1, success: false, command: 'evaluate', message: 'Refused (not sent to anything)' }))).toBe(false);
  });

  it('a gate that throws is read inside the guard and fails open the same way', async () => {
    const funnel = new EngineWireFunnel(CppAdapterPolicy, () => {
      throw new TypeError('gate bug');
    }, { logGuardFailure: () => undefined });
    const written: string[] = [];
    const rawSend = async (command: string, args: unknown) => {
      written.push(command);
      const entries = (args as { breakpoints?: unknown[] } | undefined)?.breakpoints ?? [];
      return { type: 'response', seq: 1, request_seq: 1, success: true, command, body: { breakpoints: entries.map(() => ({ verified: true })) } } as DebugProtocol.Response;
    };
    const set = (await funnel.send('setBreakpoints', { source: { path: '/a.cpp' }, breakpoints: [{ line: 1, condition: 'x.4294967296 == 1' }] }, rawSend)) as DebugProtocol.SetBreakpointsResponse;
    expect((set.body.breakpoints[0] as unknown as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD]).toMatch(/^Not checked \(the check failed: gate bug\)/);
    await expect(funnel.send('evaluate', { expression: 'x.4294967296' }, rawSend)).resolves.toMatchObject({ success: true });
    expect(written).toEqual(['setBreakpoints', 'evaluate']);
  });

  it('keeps the worker answering: the evaluate is written and answered, and the next request works', async () => {
    vi.spyOn(CppAdapterPolicy.logpoints, 'withholdExpressionFromWire').mockImplementation(() => {
      throw new RangeError('expression guard bug');
    });
    const client = createMockDapClient();
    const calls: string[] = [];
    client.sendRequest.mockImplementation(async (command: string) => {
      calls.push(command);
      if (command === 'initialize') {
        return { seq: 1, type: 'response', request_seq: 1, success: true, command, body: { supportsConfigurationDoneRequest: true } };
      }
      return { seq: 2, type: 'response', request_seq: 2, success: true, command, body: command === 'evaluate' ? { result: '1' } : {} };
    });
    const wrapped = attachEngineWireFunnel(client as unknown as IDapClient, CppAdapterPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }));
    await expect(wrapped.sendRequest('evaluate', { expression: 'result.4294967296', context: 'variables' })).resolves.toMatchObject({
      success: true
    });
    await expect(wrapped.sendRequest('threads', {})).resolves.toMatchObject({ success: true });
    expect(calls).toEqual(['evaluate', 'threads']);
  });
});

describe('EngineWireFunnel — evaluate on the real TCP wire (issue #1487)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  async function wireClient(policy: AdapterPolicy, gate: () => { backendVersion?: string | null; runConfig?: Record<string, unknown> }) {
    const wireRequests: DebugProtocol.Request[] = [];
    const server = net.createServer((socket) => {
      const decoder = new DapFrameDecoder();
      let serverSeq = 1;
      socket.on('data', (chunk: Buffer) => {
        for (const msg of decoder.push(chunk)) {
          if (msg.type !== 'request') continue;
          const req = msg as DebugProtocol.Request;
          wireRequests.push(req);
          socket.write(
            encodeDapMessage({
              seq: serverSeq++,
              type: 'response',
              request_seq: req.seq,
              success: true,
              command: req.command,
              body: req.command === 'evaluate' ? { result: '40', variablesReference: 0 } : {}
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
    const client = new MinimalDapClient('127.0.0.1', port, policy);
    closers.push(async () => {
      client.shutdown('test cleanup');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    client.setBreakpointGate(gate);
    await client.connect();
    return { client, wireRequests };
  }

  it('writes zero bytes for a refused evaluate, rejects it as a failed response, and writes the controls', async () => {
    let runConfig: Record<string, unknown> = {};
    const { client, wireRequests } = await wireClient(CppAdapterPolicy, () => ({ backendVersion: '1.12.3', runConfig }));

    const refusal = await client.sendRequest('evaluate', { expression: 'result.4294967296', frameId: 1000, context: 'variables' })
      .then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(DapResponseError);
    expect((refusal as DapResponseError).response).toMatchObject({ success: false, command: 'evaluate' });
    expect(isEngineGuardRefusal(refusal)).toBe(true);
    expect((refusal as Error).message.startsWith(REFUSED_EXPRESSION_PREFIX)).toBe(true);
    expect(wireRequests).toHaveLength(0);

    for (const args of [
      { expression: 'result', frameId: 1000, context: 'variables' },
      { expression: 'result:?', frameId: 1000, context: 'variables' },
      { expression: 'result.4294967296,z', context: 'watch' },
      { expression: 'result.4294967296', context: 'repl' },
      { expression: 'result.4294967296', context: '_command' }
    ]) {
      await expect(client.sendRequest('evaluate', args)).resolves.toMatchObject({ success: true });
    }
    expect(wireRequests.map((r) => (r.arguments as { expression: string }).expression)).toEqual([
      'result',
      'result:?',
      'result.4294967296,z',
      'result.4294967296',
      'result.4294967296'
    ]);

    // The run's `_adapterSettings.consoleMode` decides how a repl line is dispatched.
    runConfig = { _adapterSettings: { consoleMode: 'evaluate' } };
    await expect(client.sendRequest('evaluate', { expression: 'result.4294967296', context: 'repl' })).rejects.toThrow(
      /^Refused \(not sent to CodeLLDB 1\.12\.3\)/
    );
    await expect(client.sendRequest('evaluate', { expression: '`p result.4294967296', context: 'repl' })).resolves.toMatchObject({
      success: true
    });

    // The run's `expressions` mode decides: native skips the Simple parser, a /se prefix does not.
    runConfig = { expressions: 'native' };
    await expect(client.sendRequest('evaluate', { expression: 'result.4294967296', context: 'variables' })).resolves.toMatchObject({
      success: true
    });
    await expect(client.sendRequest('evaluate', { expression: '/se result.4294967296', context: 'variables' })).rejects.toThrow(
      /Refused/
    );
    expect(wireRequests.filter((r) => r.command === 'evaluate')).toHaveLength(7);
  });

  it('stands down for an engine that is not the pinned version, and for adapters without the guard', async () => {
    const other = await wireClient(CppAdapterPolicy, () => ({ backendVersion: '1.12.4', runConfig: {} }));
    await expect(other.client.sendRequest('evaluate', { expression: 'result.4294967296', context: 'variables' })).resolves.toMatchObject({
      success: true
    });
    const python = await wireClient(PythonAdapterPolicy, () => ({ backendVersion: '1.12.3', runConfig: {} }));
    await expect(python.client.sendRequest('evaluate', { expression: 'result.4294967296', context: 'variables' })).resolves.toMatchObject({
      success: true
    });
    expect(other.wireRequests).toHaveLength(1);
    expect(python.wireRequests).toHaveLength(1);
  });
});

describe('EngineWireFunnel — thread lists read once, where the answer arrives (issue #1643)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  type Answer = { success?: boolean; message?: string; body?: unknown };

  /** A fake adapter on a real loopback socket that answers each request with `answer(request)`. */
  async function fakeAdapter(answer: (request: DebugProtocol.Request) => Answer) {
    const requests: DebugProtocol.Request[] = [];
    const server = net.createServer((socket) => {
      const decoder = new DapFrameDecoder();
      let serverSeq = 1;
      socket.on('data', (chunk: Buffer) => {
        for (const msg of decoder.push(chunk)) {
          if (msg.type !== 'request') continue;
          const req = msg as DebugProtocol.Request;
          requests.push(req);
          socket.write(encodeDapMessage({
            seq: serverSeq++, type: 'response', request_seq: req.seq, command: req.command, success: true, ...answer(req)
          } as DebugProtocol.Response));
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
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return { port, requests };
  }

  async function connected(policy: AdapterPolicy, port: number, options?: ConstructorParameters<typeof MinimalDapClient>[3]) {
    const client = new MinimalDapClient('127.0.0.1', port, policy, options);
    closers.push(async () => client.shutdown('test cleanup'));
    await client.connect();
    return client;
  }

  const threadsAnswer = (threads: unknown[], extra: Record<string, unknown> = {}) =>
    (req: DebugProtocol.Request): Answer => (req.command === 'threads' ? { body: { threads, ...extra } } : { body: {} });

  it.each([
    ['cpp', CppAdapterPolicy],
    ['rust', RustAdapterPolicy],
    ['cobol', CobolAdapterPolicy]
  ] as Array<[string, AdapterPolicy]>)('%s: CodeLLDB\'s running dummy {0, ""} is no thread, and the answer says running', async (_label, policy) => {
    const adapter = await fakeAdapter(threadsAnswer([{ id: 0, name: '' }]));
    const client = await connected(policy, adapter.port);
    const answer = await client.sendRequest<DebugProtocol.ThreadsResponse>('threads', {});
    expect(answer.success).toBe(true);
    expect(answer.body.threads).toEqual([]);
    expect(threadsUnlistedOf(answer)).toBe('running');
  });

  it('go: Delve\'s {-1, "Current"} reads running, {1, "Dummy"} unavailable, and a placeholder beside real goroutines is removed with no verdict', async () => {
    const lists: unknown[][] = [
      [{ id: -1, name: 'Current' }],
      [{ id: 1, name: 'Dummy' }],
      [{ id: -1, name: 'Current' }, { id: 1, name: '* [Go 1] main.main (Thread 4242)' }]
    ];
    let call = 0;
    const adapter = await fakeAdapter((req) => (req.command === 'threads' ? { body: { threads: lists[call++] } } : { body: {} }));
    const client = await connected(GoAdapterPolicy, adapter.port);
    const running = await client.sendRequest<DebugProtocol.ThreadsResponse>('threads', {});
    expect(running.body.threads).toEqual([]);
    expect(threadsUnlistedOf(running)).toBe('running');
    const unavailable = await client.sendRequest<DebugProtocol.ThreadsResponse>('threads', {});
    expect(unavailable.body.threads).toEqual([]);
    expect(threadsUnlistedOf(unavailable)).toBe('unavailable');
    const mixed = await client.sendRequest<DebugProtocol.ThreadsResponse>('threads', {});
    expect(mixed.body).toEqual({ threads: [{ id: 1, name: '* [Go 1] main.main (Thread 4242)' }] });
    expect(adapter.requests.map((r) => r.command)).toEqual(['threads', 'threads', 'threads']);
  });

  it('leaves every other answer exactly as the adapter sent it: other policies, other names, other commands', async () => {
    const adapter = await fakeAdapter((req) => (
      req.command === 'threads'
        ? { body: { threads: [{ id: 0, name: '' }] } }
        : { body: { threads: [{ id: 0, name: '' }], result: '1', variablesReference: 0 } }
    ));
    // A policy that declares no placeholder: id 0 stays a thread (js-debug's real one is id 0).
    const python = await connected(PythonAdapterPolicy, adapter.port);
    expect((await python.sendRequest('threads', {})).body).toEqual({ threads: [{ id: 0, name: '' }] });
    // A non-threads answer under a declaring policy is untouched.
    const cpp = await connected(CppAdapterPolicy, adapter.port);
    expect((await cpp.sendRequest('evaluate', { expression: 'x', context: 'variables' })).body).toEqual({
      threads: [{ id: 0, name: '' }], result: '1', variablesReference: 0
    });
    // The same id with a name is a thread.
    const named = await fakeAdapter(threadsAnswer([{ id: 0, name: 'thread #1' }]));
    const cppNamed = await connected(CppAdapterPolicy, named.port);
    expect((await cppNamed.sendRequest('threads', {})).body).toEqual({ threads: [{ id: 0, name: 'thread #1' }] });
    // js-debug declares none: its real thread 0 passes the same reading untouched.
    const js = new EngineWireFunnel(JsDebugAdapterPolicy);
    const jsThread = { type: 'response', seq: 1, request_seq: 1, success: true, command: 'threads', body: { threads: [{ id: 0, name: 'main.js [12345]' }] } } as DebugProtocol.Response;
    expect(await js.readAnswer('threads', Promise.resolve(jsThread))).toBe(jsThread);
  });

  it('keeps a failed threads answer a failure, with nothing added', async () => {
    const adapter = await fakeAdapter(() => ({ success: false, message: 'not now', body: { threads: [{ id: 0, name: '' }] } }));
    const client = await connected(CppAdapterPolicy, adapter.port);
    const failure = await client.sendRequest('threads', {}).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(DapResponseError);
    expect((failure as DapResponseError).message).toBe('not now');
    expect((failure as DapResponseError).response.body).toEqual({ threads: [{ id: 0, name: '' }] });
  });

  it('drops a verdict the adapter sends itself, on every policy', async () => {
    const adapter = await fakeAdapter(threadsAnswer([], { [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }));
    for (const policy of [CppAdapterPolicy, DefaultAdapterPolicy, PythonAdapterPolicy]) {
      const client = await connected(policy, adapter.port);
      const answer = await client.sendRequest('threads', {});
      expect(answer.body).toEqual({ threads: [] });
      expect(threadsUnlistedOf(answer)).toBeUndefined();
    }
  });

  describe('a connection that delegates to another returns that connection\'s reading, never a second one', () => {
    /** A parent whose js-debug-style manager routes `threads` to a child connection on its own socket. */
    async function parentRoutingTo(parentPolicy: AdapterPolicy, childPolicy: AdapterPolicy, childThreads: unknown[]) {
      const parentAdapter = await fakeAdapter(threadsAnswer([{ id: 99, name: 'the parent must not be asked' }]));
      const childAdapter = await fakeAdapter(threadsAnswer(childThreads));
      const child = await connected(childPolicy, childAdapter.port);
      const manager = Object.assign(new EventEmitter(), {
        shouldRouteToChild: (command: string) => command === 'threads',
        getChildTargetState: () => 'active',
        hasActiveChildren: () => true,
        isAdoptionInProgress: () => false,
        getActiveChild: () => child,
        stepRequest: () => null,
        beforeChildRequest: async () => undefined,
        storeBreakpoints: () => Promise.resolve(null),
        setStepThroughSkippedCode: () => undefined,
        flushEvents: () => Promise.resolve(),
        beforeRelease: async () => undefined,
        shutdown: async () => undefined
      });
      const parent = await connected(
        { ...parentPolicy, supportsReverseStartDebugging: true },
        parentAdapter.port,
        { childSessionManagerFactory: () => manager as unknown as ChildSessionManager }
      );
      manager.emit('childCreated', 'child-1', child);
      return { parent, parentAdapter, childAdapter };
    }

    it('a child that declares the placeholder: its verdict reaches the parent\'s caller', async () => {
      const { parent, parentAdapter } = await parentRoutingTo(DefaultAdapterPolicy, CppAdapterPolicy, [{ id: 0, name: '' }]);
      const answer = await parent.sendRequest('threads', {});
      expect(answer.body).toEqual({ threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' });
      expect(threadsUnlistedOf(answer)).toBe('running');
      expect(parentAdapter.requests.filter((r) => r.command === 'threads')).toEqual([]);
    });

    it('a child that declares none: the parent\'s own placeholders do not re-read the child\'s real thread', async () => {
      const { parent, parentAdapter } = await parentRoutingTo(CppAdapterPolicy, DefaultAdapterPolicy, [{ id: 0, name: '' }]);
      const answer = await parent.sendRequest('threads', {});
      expect(answer.body).toEqual({ threads: [{ id: 0, name: '' }] });
      expect(threadsUnlistedOf(answer)).toBeUndefined();
      expect(parentAdapter.requests.filter((r) => r.command === 'threads')).toEqual([]);
    });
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

    const runFacts = runFactsOf({ id: 'test', run: {} }, () => undefined);
    // 3. `buildUnboundBreakpointExitWarning` reports line 999 ONLY — never the withheld line 10:
    const unboundWarn = buildUnboundBreakpointExitWarning(session, runFacts);
    expect(unboundWarn).toContain('1 breakpoint(s) never bound');
    expect(unboundWarn).toContain('hello_world.cpp:999');
    expect(unboundWarn).not.toContain('hello_world.cpp:10');

    // 4. `buildFunctionBreakpointLaunchWarning` skips the withheld function breakpoint:
    expect(buildFunctionBreakpointLaunchWarning(session, CppAdapterPolicy)).toBeUndefined();

    // 5. `buildRunToCompletionSummary` excludes withheld entries from `unhitBreakpoints`:
    const completion = buildRunToCompletionSummary(session, runFacts);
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

describe('ProxyLauncher -> ProxyManager -> DapProxyWorker init-payload boundary (F8 & COBOL P3-1 fence)', () => {
  class CapturingProxyProcess extends EventEmitter implements IProxyProcess {
    sessionId = 'f8-session';
    pid = 8181;
    killed = false;
    exitCode: number | null = null;
    signalCode: string | null = null;
    stdin: NodeJS.WritableStream | null = null;
    stdout: NodeJS.ReadableStream | null = null;
    stderr: NodeJS.ReadableStream | null = new EventEmitter() as unknown as NodeJS.ReadableStream;
    sentCommands: Array<Record<string, unknown>> = [];

    send = vi.fn().mockReturnValue(true);
    sendCommand = vi.fn((cmd: unknown) => {
      const record = cmd as Record<string, unknown>;
      this.sentCommands.push(record);
      if (record.cmd === 'init') {
        process.nextTick(() => {
          this.emit('message', {
            type: 'status',
            status: 'init_received',
            sessionId: record.sessionId
          });
          setImmediate(() => {
            this.emit('message', {
              type: 'status',
              status: 'adapter_configured_and_launched',
              sessionId: record.sessionId
            });
          });
        });
      }
    });
    kill = vi.fn().mockReturnValue(true);
    waitForInitialization = vi.fn().mockResolvedValue(undefined);
  }

  it('threads resolved backendVersion and launchConfig from SessionManager/ProxyLauncher through ProxyManager into DapProxyWorker so C++ and COBOL withholding stays armed (F8)', async () => {
    for (const language of [DebugLanguage.CPP, DebugLanguage.COBOL] as const) {
      const fakeProcess = new CapturingProxyProcess();
      const launcher: IProxyProcessLauncher = {
        launchProxy: vi.fn((_scriptPath: string, sessionId: string) => {
          fakeProcess.sessionId = sessionId;
          setImmediate(() => fakeProcess.emit('spawn'));
          return fakeProcess;
        })
      };
      const proxyFs = { pathExists: vi.fn().mockResolvedValue(true) } as unknown as IFileSystem;
      const logger = createMockLogger();

      const adapterRegistry = createMockAdapterRegistry();
      vi.mocked(adapterRegistry.isLanguageSupported).mockReturnValue(true);
      vi.mocked(adapterRegistry.getSupportedLanguages).mockReturnValue(['python', 'mock', 'cpp', 'cobol']);
      const fakeAdapter = new FakeDebugAdapter({ language });
      vi.spyOn(fakeAdapter, 'transformLaunchConfig').mockImplementation(async (cfg) => {
        const expressions = (cfg as Record<string, unknown>).expressions;
        return {
          ...cfg,
          type: 'lldb',
          request: 'launch',
          program: language === DebugLanguage.COBOL ? '/app/hello.exe' : '/app/hello_world',
          ...(expressions !== undefined ? { expressions } : {})
        };
      });
      vi.spyOn(fakeAdapter, 'buildAdapterCommand').mockReturnValue({
        command: language === DebugLanguage.COBOL ? process.execPath : '/vendor/codelldb',
        args:
          language === DebugLanguage.COBOL
            ? ['/pkg/dist/shim/cobol-shim.js', '--port', '4711', '--', '/vendor/codelldb']
            : ['--port', '4711'],
        env: {}
      });

      const factory: IAdapterFactory = {
        createAdapter: () => fakeAdapter,
        getMetadata: () => ({
          language,
          displayName: language.toUpperCase(),
          version: '0.1.0',
          author: 'test',
          description: 'test',
          fileExtensions: language === DebugLanguage.COBOL ? ['.cob'] : ['.cpp']
        }),
        resolveEngineVersion: vi.fn(async () => '1.12.3'),
        validate: vi.fn(async () => ({ valid: true, errors: [], warnings: [] }))
      };
      vi.mocked(adapterRegistry.create).mockResolvedValue(fakeAdapter);
      vi.mocked(adapterRegistry.getFactory).mockResolvedValue(factory);

      const proxyManagerFactory = {
        create: (adapter?: FakeDebugAdapter | null) =>
          new ProxyManager(adapter ?? null, launcher, proxyFs, logger)
      };

      const sessionManager = new SessionManager(
        { logDirBase: path.join(ROOT, 'tmp', 'f8-logs') },
        {
          logger,
          fileSystem: createSessionMockFileSystem(),
          networkManager: createMockNetworkManager(),
          proxyManagerFactory: proxyManagerFactory as never,
          sessionStoreFactory: new MockSessionStoreFactory(),
          adapterRegistry,
          environment: {
            get: (key: string) => process.env[key],
            getAll: () => ({ ...process.env }),
            getCurrentWorkingDirectory: () => process.cwd()
          }
        }
      );

      const session = await sessionManager.createSession({ language, name: `f8-${language}` });
      const sourceFile = language === DebugLanguage.COBOL ? '/app/hello.cob' : '/app/hello_world.cpp';

      // Set an aborting breakpoint (and for COBOL also a `{result:?}` logpoint that MUST NOT be withheld!)
      await sessionManager.setBreakpoint(session.id, {
        file: sourceFile,
        line: 37,
        ...(language === DebugLanguage.COBOL
          ? { condition: 'x.4294967296 == 1' }
          : { logMessage: 'r={result:?}' })
      });
      if (language === DebugLanguage.COBOL) {
        await sessionManager.setBreakpoint(session.id, {
          file: sourceFile,
          line: 46,
          logMessage: 'LP total={WS-TOTAL} rustStyle={result:?}'
        });
      }

      const startRes = await sessionManager.startDebugging(
        session.id,
        sourceFile,
        [],
        { stopOnEntry: false }
      );
      expect(startRes.success, JSON.stringify(startRes)).toBe(true);

      // 1. Assert the real `ProxyManager.start` IPC `init` command carries `backendVersion: '1.12.3'`
      //    and the transformed `launchConfig` (fails immediately if F8 drops either in ProxyLauncher or ProxyManager!).
      const initCmd = fakeProcess.sentCommands.find((c) => c.cmd === 'init') as ProxyInitPayload | undefined;
      expect(initCmd, `${language}: ProxyManager did not send init command`).toBeDefined();
      expect(initCmd?.backendVersion).toBe('1.12.3');
      expect(initCmd?.launchConfig).toMatchObject({ type: 'lldb', request: 'launch' });

      // 2. Feed that exact IPC `initCmd` into a real `DapProxyWorker` and verify the engine wire payload!
      const rawWireCalls: Array<{ command: string; args: unknown }> = [];
      const mockEngineClient = createMockDapClient();
      mockEngineClient.sendRequest.mockImplementation(async (command: string, args?: unknown) => {
        rawWireCalls.push({ command, args });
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
            body: { breakpoints: bps.map((b, idx) => ({ id: 800 + idx, verified: true, line: b.line })) }
          };
        }
        return { seq: 3, type: 'response', request_seq: 3, success: true, command, body: {} };
      });

      const workerMessages: Array<Record<string, unknown>> = [];
      const worker = new DapProxyWorker(
        {
          loggerFactory: vi.fn().mockResolvedValue(createMockLogger()),
          fileSystem: createMockFileSystem(),
          processSpawner: createMockProcessSpawner(),
          dapClientFactory: { create: vi.fn(() => mockEngineClient as unknown as IDapClient) },
          messageSender: { send: (m: unknown) => workerMessages.push(m as Record<string, unknown>) }
        },
        { exit: vi.fn() }
      );

      const workerInit = worker.handleCommand(initCmd!);
      for (let tick = 0; tick < 50; tick++) {
        if (rawWireCalls.some((c) => c.command === 'launch')) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setImmediate(r));
      mockEngineClient.emit('initialized');
      await workerInit;
      for (let tick = 0; tick < 20; tick++) {
        if (workerMessages.some((m) => m.status === 'adapter_configured_and_launched')) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      const wireBpCalls = rawWireCalls.filter((c) => c.command === 'setBreakpoints');
      for (const call of wireBpCalls) {
        const text = JSON.stringify(call.args);
        if (language === DebugLanguage.CPP) {
          expect(text).not.toContain('result:?');
        } else {
          // On COBOL, `x.4294967296 == 1` was withheld, while line 46's `{result:?}` logMessage WAS sent to the shim!
          expect(text).not.toContain('4294967296');
          expect(text).toContain('WS-TOTAL');
        }
      }

      const synced = workerMessages.find((m) => m.status === 'breakpoints_synced') as StatusMessage | undefined;
      expect(
        synced?.breakpoints?.some(
          (b) => b.line === 37 && b.verified === false && isWithheldBreakpointMessage(b.message)
        ),
        `${language}: line 37 must be withheld when initCmd from ProxyManager feeds DapProxyWorker`
      ).toBe(true);

      await sessionManager.closeSession(session.id);
    }
  });
});
