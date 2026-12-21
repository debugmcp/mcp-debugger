/**
 * Differential guarantee test for the CodeLLDB 1.12.3 logpoint refusal guard
 * against the real vendored CodeLLDB binary (issue #1358).
 *
 * Every message in `CODELLDB_LOGPOINT_CORPUS` is checked by
 * `validateCodeLldbLogpoint` and also sent RAW over DAP `setBreakpoints` to the
 * vendored CodeLLDB 1.12.3 adapter (bypassing mcp-debugger's refusal gate),
 * alongside a pausing breakpoint a few lines after the logpoint:
 *   - If the guard ACCEPTS the message, CodeLLDB must survive hitting the
 *     logpoint, pause at the subsequent breakpoint, answer `threads` and
 *     `stackTrace` (proving the session remains usable), and run to exit 0.
 *   - If the guard REFUSES the message, hitting the logpoint raw must abort
 *     CodeLLDB. A refused message that leaves CodeLLDB alive fails this test
 *     ("guard is too wide").
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  DapFrameDecoder,
  encodeDapMessage,
  privateStatePath,
  validateCodeLldbLogpoint
} from '@debugmcp/shared';
import {
  buildCodeLLDBArgs,
  configurePythonEnvironment,
  prepareCodelldbExecutablePath,
  resolveCodeLLDBExecutableWithSource
} from '@debugmcp/codelldb-common';
import { hasCppToolchain, prepareCppExample } from '../../e2e/cpp-example-utils.js';
import { hasRust } from '../../e2e/language-matrix-utils.js';
import { prepareRustExample } from '../../e2e/rust-example-utils.js';

export interface CorpusEntry {
  label: string;
  logMessage: string;
  expectedGuard: 'accepts' | 'refuses';
}

/**
 * Shared corpus exercised on both Rust (`examples/rust/hello_world/src/main.rs`,
 * `result = 15` at line 19, pause at line 23) and C++
 * (`examples/cpp/hello_world.cpp`, `result = 40` at line 10, pause at line 18).
 */
export const CODELLDB_LOGPOINT_CORPUS: readonly CorpusEntry[] = [
  // --- Accepted shapes (CodeLLDB 1.12.3 survives) ---
  { label: 'plain text', logMessage: 'LP plain text', expectedGuard: 'accepts' },
  { label: 'ordinary {x}', logMessage: 'result={result}', expectedGuard: 'accepts' },
  { label: 'comma hex format {x,x}', logMessage: 'hex={result,x}', expectedGuard: 'accepts' },
  { label: 'multiple comma formats {x,d} {x,b}', logMessage: 'dec={result,d} bin={result,b}', expectedGuard: 'accepts' },
  { label: 'array format {&x,[1]}', logMessage: 'arr={&result,[1]}', expectedGuard: 'accepts' },
  { label: 'trailing comma {x,}', logMessage: 'trailing={result,}', expectedGuard: 'accepts' },
  { label: 'Simple arithmetic', logMessage: 'math={result + 2 * 3}', expectedGuard: 'accepts' },
  { label: 'Simple boolean/comparison', logMessage: 'ok={!false && result >= 10}', expectedGuard: 'accepts' },
  { label: 'parenthesized compound expr', logMessage: 'parens={(result + 1) * 2}', expectedGuard: 'accepts' },
  { label: 'C-style cast {(int) x}', logMessage: 'cast={(int) result}', expectedGuard: 'accepts' },
  { label: '$ident and ${native} nested braces', logMessage: 'd={$result} n={${result + 1}}', expectedGuard: 'accepts' },
  { label: 'balanced braces in string {"a{b}c"}', logMessage: 'str={"a{b}c"}', expectedGuard: 'accepts' },
  { label: 'raw string {r"a\\b"}', logMessage: 'raw={r"a\\b"}', expectedGuard: 'accepts' },
  { label: 'raw string {r"\\"} (Python compile error, survives)', logMessage: 'rawq={r"\\"}', expectedGuard: 'accepts' },
  { label: 'unterminated {', logMessage: 'unterminated {result', expectedGuard: 'accepts' },
  { label: 'nested unclosed {', logMessage: 'nested {result + {result}', expectedGuard: 'accepts' },
  { label: 'stray } before valid {x}', logMessage: 'stray } ok={result}', expectedGuard: 'accepts' },
  { label: 'unknown identifier (runtime eval error, survives)', logMessage: 'missing={no_such_symbol_1358}', expectedGuard: 'accepts' },
  { label: '/nat expression', logMessage: 'nat={/nat result + 1}', expectedGuard: 'accepts' },
  { label: '/nat invalid syntax (LLDB eval error, survives)', logMessage: 'naterr={/nat ???}', expectedGuard: 'accepts' },
  { label: '/py expression', logMessage: 'py={/py $result + 1}', expectedGuard: 'accepts' },
  { label: '/py dict with nested braces', logMessage: 'pydict={/py {"k": 1}}', expectedGuard: 'accepts' },
  { label: '/py syntax error (Python compile error, survives)', logMessage: 'pyerr={/py 1 +}', expectedGuard: 'accepts' },
  { label: '/se explicit Simple prefix', logMessage: 'se={/se result + 1}', expectedGuard: 'accepts' },

  // --- Refused shapes (CodeLLDB 1.12.3 panics and aborts) ---
  { label: 'Rust Debug {result:?}', logMessage: 'result={result:?}', expectedGuard: 'refuses' },
  { label: 'Rust/printf alt hex {result:#x}', logMessage: 'hex={result:#x}', expectedGuard: 'refuses' },
  { label: 'printf float {result:.2f}', logMessage: 'float={result:.2f}', expectedGuard: 'refuses' },
  { label: 'escaped/doubled braces {{result}}', logMessage: 'escaped={{result}}', expectedGuard: 'refuses' },
  { label: 'empty braces {}', logMessage: 'empty={}', expectedGuard: 'refuses' },
  { label: 'whitespace braces {   }', logMessage: 'blank={   }', expectedGuard: 'refuses' },
  { label: 'unknown comma format {result,z}', logMessage: 'badfmt={result,z}', expectedGuard: 'refuses' },
  { label: '/nat with unknown comma format', logMessage: 'natbad={/nat result,Z}', expectedGuard: 'refuses' },
  { label: '/py with unknown comma format', logMessage: 'pybad={/py $result,z}', expectedGuard: 'refuses' },
  { label: 'u32 overflow in format array [4294967296]', logMessage: 'ovfarr={&result,[4294967296]}', expectedGuard: 'refuses' },
  { label: 'u32 overflow in postfix tuple .4294967296', logMessage: 'ovftup={result.4294967296}', expectedGuard: 'refuses' },
  { label: 'function call in Simple {foo(result)}', logMessage: 'call={foo(result)}', expectedGuard: 'refuses' },
  { label: 'C ternary in Simple {result ? 1 : 0}', logMessage: 'tern={result ? 1 : 0}', expectedGuard: 'refuses' },
  { label: 'incomplete binary op {result +}', logMessage: 'inc={result +}', expectedGuard: 'refuses' },
  { label: '} inside string splitting field {"a}b"}', logMessage: 'split={"a}b"}', expectedGuard: 'refuses' },
  { label: 'nom greedy cast bug {(result)}', logMessage: 'gcast={(result)}', expectedGuard: 'refuses' },
  { label: 'nom greedy index bug {result[1 + result]}', logMessage: 'gidx={result[1 + result]}', expectedGuard: 'refuses' },
  { label: 'nom is_not empty raw string {r""}', logMessage: 'eraw={r""}', expectedGuard: 'refuses' },
  { label: 'nom is_not empty ${}', logMessage: 'edollar={${}}', expectedGuard: 'refuses' },
  { label: 'nom greedy template_params {result < 3 && result > 4}', logMessage: 'gtmpl={result < 3 && result > 4}', expectedGuard: 'refuses' },
  { label: 'bare prefix {not}', logMessage: 'bnot={not}', expectedGuard: 'refuses' },
  { label: 'newline in Simple {result\\n+ 1}', logMessage: 'nl={result\n+ 1}', expectedGuard: 'refuses' }
];

interface RawProbeTarget {
  language: 'rust' | 'cpp';
  sourcePath: string;
  binaryPath: string;
  logpointLine: number;
  pauseLine: number;
}

interface RawProbeOutcome {
  codelldb: 'alive' | 'aborted';
  sessionUsable: boolean;
  exitCode: number | null;
  adapterExitCode: number | null;
  adapterSignal: NodeJS.Signals | null;
  consoleLines: string[];
  stderrSummary: string;
}

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Failed to allocate ephemeral TCP port'));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function connectTcpWithRetry(
  port: number,
  child: ChildProcess,
  timeoutMs = 10_000
): Promise<net.Socket> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `CodeLLDB exited before accepting TCP connection (code=${child.exitCode}, signal=${child.signalCode})`
      );
    }
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        sock.once('connect', () => {
          sock.removeAllListeners('error');
          resolve(sock);
        });
        sock.once('error', (err) => {
          sock.destroy();
          reject(err);
        });
      });
      return socket;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  throw new Error(`Timed out connecting to CodeLLDB on port ${port}: ${String(lastErr)}`);
}

async function runRawCodeLldbProbe(
  codelldbExecutable: string,
  target: RawProbeTarget,
  logMessage: string
): Promise<RawProbeOutcome> {
  const port = await allocatePort();
  const args = buildCodeLLDBArgs(codelldbExecutable, port, process.platform);
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  if (process.platform === 'win32') {
    env.LLDB_USE_NATIVE_PDB_READER = '1';
    if (target.language === 'rust') {
      env.RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu';
    }
  }
  configurePythonEnvironment(env, codelldbExecutable);

  const child = spawn(codelldbExecutable, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stderrText = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
  });

  let childExited = false;
  const childExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => {
      childExited = true;
      resolve({ code: child.exitCode, signal: child.signalCode });
    });
    child.once('exit', (code, signal) => {
      childExited = true;
      resolve({ code, signal });
    });
  });

  let socket: net.Socket | undefined;
  const consoleLines: string[] = [];
  const prePauseConsoleLines: string[] = [];
  let debuggeeExitCode: number | null = null;
  let reachedPause = false;
  let sessionUsable = false;

  try {
    socket = await connectTcpWithRetry(port, child);
    const decoder = new DapFrameDecoder();
    let seq = 1;
    const pending = new Map<
      number,
      { resolve: (res: DebugProtocol.Response) => void; reject: (err: Error) => void }
    >();
    const eventWaiters: Array<{
      predicate: (evt: DebugProtocol.Event) => boolean;
      resolve: (evt: DebugProtocol.Event) => void;
      reject: (err: Error) => void;
    }> = [];
    const bufferedEvents: DebugProtocol.Event[] = [];

    const failPending = (reason: Error) => {
      for (const waiter of pending.values()) {
        waiter.reject(reason);
      }
      pending.clear();
      while (eventWaiters.length > 0) {
        eventWaiters.shift()!.reject(reason);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      for (const msg of decoder.push(chunk)) {
        if (msg.type === 'response') {
          const resp = msg as DebugProtocol.Response;
          const waiter = pending.get(resp.request_seq);
          if (waiter) {
            pending.delete(resp.request_seq);
            waiter.resolve(resp);
          }
        } else if (msg.type === 'event') {
          const evt = msg as DebugProtocol.Event;
          if (evt.event === 'output') {
            const body = (evt.body ?? {}) as { category?: string; output?: string };
            if ((body.category ?? 'console') === 'console' && typeof body.output === 'string') {
              const trimmed = body.output.trimEnd();
              consoleLines.push(trimmed);
              if (!reachedPause && !trimmed.startsWith('Launching:')) {
                prePauseConsoleLines.push(trimmed);
              }
            }
          } else if (evt.event === 'exited') {
            const body = (evt.body ?? {}) as { exitCode?: number };
            if (typeof body.exitCode === 'number') {
              debuggeeExitCode = body.exitCode;
            }
          }
          const idx = eventWaiters.findIndex((w) => w.predicate(evt));
          if (idx >= 0) {
            const [matched] = eventWaiters.splice(idx, 1);
            matched.resolve(evt);
          } else {
            bufferedEvents.push(evt);
          }
        } else if (msg.type === 'request') {
          const req = msg as DebugProtocol.Request;
          if (req.command === 'runInTerminal') {
            socket?.write(
              encodeDapMessage({
                seq: seq++,
                type: 'response',
                request_seq: req.seq,
                success: true,
                command: req.command,
                body: {}
              } as DebugProtocol.Response)
            );
          }
        }
      }
    });

    socket.on('error', (err) => failPending(err instanceof Error ? err : new Error(String(err))));
    socket.on('close', () => failPending(new Error('DAP socket closed')));

    const sendRequest = (command: string, commandArgs?: Record<string, unknown>, timeoutMs = 15_000): Promise<DebugProtocol.Response> =>
      new Promise((resolve, reject) => {
        if (!socket || socket.destroyed) {
          reject(new Error(`Socket closed before sending ${command}`));
          return;
        }
        const requestSeq = seq++;
        const timer = setTimeout(() => {
          pending.delete(requestSeq);
          reject(new Error(`Timed out waiting for DAP ${command} response`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(requestSeq, {
          resolve: (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          }
        });
        socket.write(
          encodeDapMessage({
            seq: requestSeq,
            type: 'request',
            command,
            arguments: commandArgs
          } as DebugProtocol.Request)
        );
      });

    const waitForEvent = (
      predicate: (evt: DebugProtocol.Event) => boolean,
      timeoutMs = 15_000
    ): Promise<DebugProtocol.Event> => {
      const existingIdx = bufferedEvents.findIndex(predicate);
      if (existingIdx >= 0) {
        const [found] = bufferedEvents.splice(existingIdx, 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = eventWaiters.findIndex((w) => w.resolve === wrappedResolve);
          if (i >= 0) eventWaiters.splice(i, 1);
          reject(new Error('Timed out waiting for DAP event'));
        }, timeoutMs);
        timer.unref?.();
        const wrappedResolve = (evt: DebugProtocol.Event) => {
          clearTimeout(timer);
          resolve(evt);
        };
        const wrappedReject = (err: Error) => {
          clearTimeout(timer);
          reject(err);
        };
        eventWaiters.push({ predicate, resolve: wrappedResolve, reject: wrappedReject });
      });
    };

    const initRes = await sendRequest('initialize', {
      clientID: 'codelldb-logpoint-corpus',
      adapterID: 'lldb',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
      supportsVariableType: true
    });
    expect(initRes.success).toBe(true);

    // CodeLLDB emits `initialized` after receiving `launch` and withholds the
    // `launch` response until `configurationDone`.
    const launchPromise = sendRequest('launch', {
      program: target.binaryPath,
      cwd: path.dirname(target.binaryPath),
      stopOnEntry: false,
      terminal: 'console',
      sourceLanguages: [target.language]
    });

    await waitForEvent((e) => e.event === 'initialized');

    const bpRes = await sendRequest('setBreakpoints', {
      source: { path: target.sourcePath },
      breakpoints: [
        { line: target.logpointLine, logMessage },
        { line: target.pauseLine }
      ]
    });
    expect(bpRes.success).toBe(true);
    const plantedBps = (
      (bpRes.body ?? {}) as {
        breakpoints?: Array<{ id?: number; verified?: boolean; line?: number }>;
      }
    ).breakpoints ?? [];
    expect(plantedBps[0]?.verified, `logpoint at line ${target.logpointLine} must bind`).toBe(true);
    expect(plantedBps[1]?.verified, `pause breakpoint at line ${target.pauseLine} must bind`).toBe(true);
    const boundPauseLine = plantedBps[1]?.line ?? target.pauseLine;
    const pauseBpId = plantedBps[1]?.id;
    const targetBasename = path.basename(target.sourcePath).toLowerCase();

    const configRes = await sendRequest('configurationDone', {});
    expect(configRes.success).toBe(true);
    const launchRes = await launchPromise;
    expect(launchRes.success).toBe(true);

    // Wait for the pausing breakpoint after the logpoint line (continuing past
    // any incidental launch-time system stop).
    let pausedThreadId = 1;
    for (let stops = 0; stops < 6 && !reachedPause; stops += 1) {
      const evt = await waitForEvent((e) => e.event === 'stopped' || e.event === 'terminated');
      if (evt.event === 'terminated') {
        break;
      }
      const stopBody = (evt.body ?? {}) as { threadId?: number; hitBreakpointIds?: number[] };
      const threadId = stopBody.threadId ?? 1;
      const threadsRes = await sendRequest('threads');
      const stackRes = await sendRequest('stackTrace', { threadId, startFrame: 0, levels: 10 });
      if (threadsRes.success && stackRes.success) {
        const frames = (((stackRes.body ?? {}) as { stackFrames?: Array<{ line?: number; source?: { path?: string } }> })
          .stackFrames ?? []);
        const hitPauseId =
          typeof pauseBpId === 'number' &&
          Array.isArray(stopBody.hitBreakpointIds) &&
          stopBody.hitBreakpointIds.includes(pauseBpId);
        const atPauseLine = frames.some(
          (f) =>
            f.line === boundPauseLine &&
            typeof f.source?.path === 'string' &&
            path.basename(f.source.path).toLowerCase() === targetBasename
        );
        if ((hitPauseId || atPauseLine) && frames.length > 0) {
          reachedPause = true;
          sessionUsable = true;
          pausedThreadId = threadId;
          break;
        }
      }
      await sendRequest('continue', { threadId });
    }

    if (reachedPause) {
      await sendRequest('setBreakpoints', {
        source: { path: target.sourcePath },
        breakpoints: []
      });
      await sendRequest('continue', { threadId: pausedThreadId });
      await waitForEvent((e) => e.event === 'terminated' || e.event === 'exited');
    }

    await sendRequest('disconnect', { terminateDebuggee: true }, 3_000).catch(() => undefined);
  } catch {
    // Expected when a raw aborting logpoint crashes CodeLLDB mid-flight.
  } finally {
    socket?.destroy();
    if (!childExited) {
      const killTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Already exited
        }
      }, 1_500);
      killTimer.unref?.();
      await childExitPromise;
      clearTimeout(killTimer);
    }
  }

  const exit = await childExitPromise;
  const aborted = !reachedPause || !sessionUsable || debuggeeExitCode !== 0;
  const panicLine =
    stderrText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.includes('panicked at') || l.includes('non-unwinding panic') || l.includes('Invlaid format')) ??
    stderrText.trim().split(/\r?\n/).slice(-1)[0] ??
    '';

  return {
    codelldb: aborted ? 'aborted' : 'alive',
    sessionUsable,
    exitCode: debuggeeExitCode,
    adapterExitCode: exit.code,
    adapterSignal: exit.signal,
    consoleLines: prePauseConsoleLines.length > 0 ? prePauseConsoleLines : consoleLines,
    stderrSummary: panicLine
  };
}

describe('CodeLLDB 1.12.3 differential logpoint corpus guarantee (issue #1358)', () => {
  let codelldbPath: string | null = null;
  let codelldbSkipReason: string | undefined;
  let rustTarget: RawProbeTarget | null = null;
  let rustSkipReason: string | undefined;
  let cppTarget: RawProbeTarget | null = null;
  let cppSkipReason: string | undefined;

  beforeAll(async () => {
    const resolved = await resolveCodeLLDBExecutableWithSource();
    if (!resolved || !existsSync(resolved.path)) {
      codelldbSkipReason = `Vendored CodeLLDB binary is not present on disk (resolved=${JSON.stringify(resolved)})`;
      console.log(`[codelldb-logpoint-corpus.test.ts] ${codelldbSkipReason}`);
      return;
    }
    if (resolved.source !== 'vendored') {
      codelldbSkipReason = `Resolved CodeLLDB source is '${resolved.source}', expected 'vendored' (${resolved.path})`;
      console.log(`[codelldb-logpoint-corpus.test.ts] ${codelldbSkipReason}`);
      return;
    }
    codelldbPath =
      prepareCodelldbExecutablePath(resolved.path, process.platform, undefined, privateStatePath) ??
      resolved.path;

    // Quick spawn sanity probe (`--help`) to detect OS/sandbox execution blocks cleanly.
    const spawnCheck = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
      try {
        const probe = spawn(codelldbPath!, ['--help'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let out = '';
        probe.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
        probe.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
        probe.once('error', (err) => resolve({ ok: false, detail: String(err) }));
        probe.once('exit', (code, sig) => resolve({ ok: code === 0, detail: `code=${code} sig=${sig} out=${out.trim()}` }));
      } catch (err) {
        resolve({ ok: false, detail: String(err) });
      }
    });
    if (!spawnCheck.ok) {
      codelldbSkipReason = `OS or sandbox blocked spawning CodeLLDB at ${codelldbPath} (${spawnCheck.detail})`;
      console.log(`[codelldb-logpoint-corpus.test.ts] ${codelldbSkipReason}`);
      codelldbPath = null;
      return;
    }

    if (hasRust) {
      try {
        const { sourcePath, binaryPath } = await prepareRustExample('hello_world');
        // examples/rust/hello_world/src/main.rs: line 19 has `result = 15`; line 23 is `numbers.push(6);`
        rustTarget = { language: 'rust', sourcePath, binaryPath, logpointLine: 19, pauseLine: 23 };
      } catch (err) {
        rustSkipReason = `Rust fixture build failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      rustSkipReason = 'Rust toolchain (rustc/cargo) not available';
    }
    console.log(`[codelldb-logpoint-corpus.test.ts] Rust target: ${rustTarget ? rustTarget.binaryPath : rustSkipReason}`);

    if (hasCppToolchain()) {
      try {
        const { sourcePath, binaryPath } = prepareCppExample('hello_world');
        // examples/cpp/hello_world.cpp: line 10 has `result = 40` in compute_answer; line 18 prints CPP_DEBUG_MARKER
        cppTarget = { language: 'cpp', sourcePath, binaryPath, logpointLine: 10, pauseLine: 18 };
      } catch (err) {
        cppSkipReason = `C++ fixture build failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      cppSkipReason = 'C/C++ compiler (g++/clang++) not available';
    }
    console.log(`[codelldb-logpoint-corpus.test.ts] C++ target: ${cppTarget ? cppTarget.binaryPath : cppSkipReason}`);
  }, 120_000);

  it('agrees with the guard expectation for every entry in CODELLDB_LOGPOINT_CORPUS', () => {
    for (const entry of CODELLDB_LOGPOINT_CORPUS) {
      const guardVerdict = validateCodeLldbLogpoint(entry.logMessage) === undefined ? 'accepts' : 'refuses';
      expect(guardVerdict, `${entry.label}: ${JSON.stringify(entry.logMessage)}`).toBe(entry.expectedGuard);
    }
  });

  it('matches live vendored CodeLLDB 1.12.3 on every corpus message (C++ fixture)', async (ctx) => {
    if (!codelldbPath || !cppTarget) {
      ctx.skip(codelldbSkipReason ?? cppSkipReason ?? 'C++ or CodeLLDB unavailable');
      return;
    }

    for (const entry of CODELLDB_LOGPOINT_CORPUS) {
      const guardVerdict = validateCodeLldbLogpoint(entry.logMessage) === undefined ? 'accepts' : 'refuses';
      const outcome = await runRawCodeLldbProbe(codelldbPath, cppTarget, entry.logMessage);
      const summary =
        outcome.codelldb === 'alive'
          ? `alive (exit=0, log=${JSON.stringify(outcome.consoleLines.slice(-1)[0] ?? '')})`
          : `aborted (code=${outcome.adapterExitCode}, stderr=${JSON.stringify(outcome.stderrSummary)})`;
      console.log(`[codelldb-logpoint-corpus.test.ts][cpp] ${JSON.stringify(entry.logMessage)} | ${guardVerdict} | ${summary}`);

      if (guardVerdict === 'accepts') {
        expect(
          outcome.codelldb,
          `Guard ACCEPTED ${JSON.stringify(entry.logMessage)} (${entry.label}), so CodeLLDB must survive — got abort (exit=${outcome.adapterExitCode}, stderr=${outcome.stderrSummary})`
        ).toBe('alive');
        expect(outcome.sessionUsable, entry.label).toBe(true);
        expect(outcome.exitCode, entry.label).toBe(0);
      } else {
        expect(
          outcome.codelldb,
          `Guard REFUSED ${JSON.stringify(entry.logMessage)} (${entry.label}), so raw send MUST abort CodeLLDB (guard is too wide! console=${JSON.stringify(outcome.consoleLines)})`
        ).toBe('aborted');
      }
    }
  }, 180_000);

  it('matches live vendored CodeLLDB 1.12.3 on every corpus message (Rust fixture)', async (ctx) => {
    if (!codelldbPath || !rustTarget) {
      ctx.skip(codelldbSkipReason ?? rustSkipReason ?? 'Rust or CodeLLDB unavailable');
      return;
    }

    for (const entry of CODELLDB_LOGPOINT_CORPUS) {
      const guardVerdict = validateCodeLldbLogpoint(entry.logMessage) === undefined ? 'accepts' : 'refuses';
      const outcome = await runRawCodeLldbProbe(codelldbPath, rustTarget, entry.logMessage);
      const summary =
        outcome.codelldb === 'alive'
          ? `alive (exit=0, log=${JSON.stringify(outcome.consoleLines.slice(-1)[0] ?? '')})`
          : `aborted (code=${outcome.adapterExitCode}, stderr=${JSON.stringify(outcome.stderrSummary)})`;
      console.log(`[codelldb-logpoint-corpus.test.ts][rust] ${JSON.stringify(entry.logMessage)} | ${guardVerdict} | ${summary}`);

      if (guardVerdict === 'accepts') {
        expect(
          outcome.codelldb,
          `Guard ACCEPTED ${JSON.stringify(entry.logMessage)} (${entry.label}), so CodeLLDB must survive — got abort (exit=${outcome.adapterExitCode}, stderr=${outcome.stderrSummary})`
        ).toBe('alive');
        expect(outcome.sessionUsable, entry.label).toBe(true);
        expect(outcome.exitCode, entry.label).toBe(0);
      } else {
        expect(
          outcome.codelldb,
          `Guard REFUSED ${JSON.stringify(entry.logMessage)} (${entry.label}), so raw send MUST abort CodeLLDB (guard is too wide! console=${JSON.stringify(outcome.consoleLines)})`
        ).toBe('aborted');
      }
    }
  }, 180_000);
});
