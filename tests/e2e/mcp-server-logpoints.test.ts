/**
 * E2E: logpoints (set_breakpoint logMessage) — issue #235.
 *
 * Supported adapters (python, javascript, go, rust, cpp, mock): a logpoint on a
 * hot line does NOT pause execution; the interpolated message arrives as
 * output readable via get_output.
 *
 * Known-unsupported adapters (java, dotnet, ruby): set_breakpoint with
 * logMessage fails fast with a clear error. (Ruby joined this group in
 * issue #469 — rdbg does not advertise supportsLogPoints and silently
 * downgrades logpoints into pausing breakpoints.)
 *
 * Unknown support ('warning' expectation): accepted with a warning; runtime
 * behavior is adapter-dependent and not asserted. No in-tree adapter is in
 * this group any more, but the path remains for dynamically loaded adapters.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, type TestContext } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import path from 'path';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { parseSdkToolResult, callToolSafely } from './smoke-test-utils.js';
import { skipIfSpawnBlocked } from '../test-utils/helpers/adapter-spawn.js';
import { prepareCppExample } from './cpp-example-utils.js';
import { ROOT, createLanguageMatrix, prepareLanguageMatrix } from './language-matrix-utils.js';

const LANGUAGES = createLanguageMatrix();

// Per-language expectation: how the logpoint request should behave.
const EXPECTATION: Record<string, 'logs' | 'error' | 'warning'> = {
  python: 'logs',
  javascript: 'logs',
  go: 'logs',
  rust: 'logs',
  cpp: 'logs',
  mock: 'logs',
  java: 'error',
  dotnet: 'error',
  ruby: 'error',
  cobol: 'logs',   // the shim interpolates {WS-NAME} and resumes (#759 M3)
  dart: 'logs',    // the SDK adapter interpolates {expr} itself (#790)
};

// Python's bpLine has a=1, b=2 in scope — assert real interpolation there.
const LOG_MESSAGES: Record<string, { message: string; expectInOutput?: string }> = {
  python: { message: 'LP-MARK a={a}', expectInOutput: 'LP-MARK a=1' },
  // hello.cob line 46 (ADD WS-SCALED TO WS-TOTAL): WS-TOTAL holds the table's sum, WS-SCALED its VALUE.
  cobol: { message: 'LP-MARK total={WS-TOTAL} scaled={WS-SCALED}', expectInOutput: 'LP-MARK total=1500.00 scaled=-123.45' },
  // hello.dart line 3: greeting = 'hello' is in scope; an expression keeps the check free of string quoting.
  dart: { message: 'LP-MARK len={greeting.length}', expectInOutput: 'LP-MARK len=5' },
  default: { message: 'LP-MARK plain', expectInOutput: 'LP-MARK plain' },
};

describe('Logpoints e2e (set_breakpoint logMessage)', () => {
  let mcpClient: Client | null = null;
  let transport: StdioClientTransport | null = null;
  let currentSessionId: string | null = null;
  let attachDebuggee: ChildProcess | null = null;

  beforeAll(async () => {
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'dist', 'index.js'), '--log-level', 'info'],
      env: { ...process.env, NODE_ENV: 'test' },
    });
    mcpClient = new Client(
      { name: 'logpoints-test-client', version: '1.0.0' },
      { capabilities: {} },
    );
    await mcpClient.connect(transport);
    await prepareLanguageMatrix(LANGUAGES);
  }, 120_000);

  afterAll(async () => {
    if (mcpClient) {
      await mcpClient.close().catch(() => {});
    }
    transport = null;
  });

  afterEach(async () => {
    if (mcpClient && currentSessionId) {
      await callToolSafely(mcpClient, 'close_debug_session', { sessionId: currentSessionId });
      currentSessionId = null;
    }
    if (attachDebuggee && !attachDebuggee.killed) {
      attachDebuggee.kill('SIGKILL');
    }
    attachDebuggee = null;
  });

  async function waitForState(sessionId: string, states: string[], timeoutMs = 30_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let lastState = 'unknown';
    while (Date.now() < deadline) {
      const res = await callToolSafely(mcpClient!, 'list_debug_sessions', {});
      const sessions = (res as { sessions?: Array<{ id: string; state: string }> }).sessions ?? [];
      const session = sessions.find(s => s.id === sessionId);
      lastState = session?.state ?? 'gone';
      if (session === undefined || states.includes(lastState)) {
        return lastState;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`Timed out waiting for state in [${states.join(', ')}]; last state: ${lastState}`);
  }

  for (const lang of LANGUAGES) {
    const expectation = EXPECTATION[lang.language] ?? 'warning';
    const itFn = lang.available ? it : it.skip;
    const title = `logpoint ${expectation === 'logs' ? 'logs without pausing' : expectation === 'error' ? 'is rejected with a clear error' : 'is accepted with a warning'} (${lang.language})${lang.available ? '' : ` — ${lang.skipReason}`}`;

    itFn(title, async () => {
      const createRes = await mcpClient!.callTool({
        name: 'create_debug_session',
        arguments: { language: lang.language, name: `logpoint-${lang.language}` },
      });
      currentSessionId = parseSdkToolResult(createRes).sessionId as string;
      expect(currentSessionId).toBeTruthy();

      const { message, expectInOutput } = LOG_MESSAGES[lang.language] ?? LOG_MESSAGES.default;
      const bpRes = await callToolSafely(mcpClient!, 'set_breakpoint', {
        sessionId: currentSessionId,
        file: lang.script,
        line: lang.bpLine,
        logMessage: message,
      });

      if (expectation === 'error') {
        expect(bpRes.success).toBe(false);
        expect(JSON.stringify(bpRes)).toMatch(/[Ll]ogpoint/);
        return;
      }

      expect(bpRes.success).toBe(true);
      expect((bpRes as { logMessage?: string }).logMessage).toBe(message);
      if (expectation === 'warning') {
        expect(String((bpRes as { warning?: string }).warning ?? '')).toMatch(/unknown/i);
        return; // runtime behavior for unknown-support adapters is not asserted
      }

      // Supported adapter: launch and let it run — the logpoint must not pause.
      const startRes = await callToolSafely(mcpClient!, 'start_debugging', {
        sessionId: currentSessionId,
        scriptPath: lang.launchScript ?? lang.script,
        dapLaunchArgs: { stopOnEntry: false, ...(lang.dapLaunchArgs ?? {}) },
      });
      expect(startRes.success).toBe(true);

      // If the logpoint wrongly paused execution, this times out at 'paused'.
      const finalState = await waitForState(currentSessionId, ['stopped', 'terminated']);
      expect(['stopped', 'terminated', 'gone']).toContain(finalState);

      // The interpolated message must be in the captured output.
      const outRes = await callToolSafely(mcpClient!, 'get_output', {
        sessionId: currentSessionId,
        since: 0,
      });
      const outputText = JSON.stringify((outRes as { entries?: unknown[] }).entries ?? []);
      expect(outputText).toContain(expectInOutput);

      // A logpoint that demonstrably fired must not read as unbound (issue
      // #439): the worker's breakpoints_synced status stamps the store even
      // though the never-paused launch skipped the post-launch re-sync.
      // javascript is excluded — its verification is child-event-driven and
      // timing-dependent on a program this short.
      if (lang.language !== 'javascript') {
        const bpList = await callToolSafely(mcpClient!, 'list_breakpoints', {
          sessionId: currentSessionId,
        });
        const bps = (bpList as { breakpoints?: Array<{ verified: boolean }> }).breakpoints ?? [];
        expect(bps[0]?.verified).toBe(true);
      }
    }, 60_000);
  }

  /**
   * JavaScript logpoints are compiled by mcp-debugger and delivered over the
   * proxy's CDP binding (issue #850), so they survive a program that replaced
   * console.log; a condition gates the log instead of pausing (issue #861);
   * and a message that does not compile is refused up front while a
   * condition js-debug rejects is reported on the breakpoint (issue #853).
   */
  describe('JavaScript logpoints independent of the program console (issues #850, #861, #853)', () => {
    const js = LANGUAGES.find(l => l.language === 'javascript');
    const itJs = js?.available ? it : it.skip;
    const script = path.join(ROOT, 'examples', 'javascript', 'console_silenced.js');

    async function createJsSession(name: string): Promise<string> {
      const createRes = await mcpClient!.callTool({
        name: 'create_debug_session',
        arguments: { language: 'javascript', name },
      });
      currentSessionId = parseSdkToolResult(createRes).sessionId as string;
      expect(currentSessionId).toBeTruthy();
      return currentSessionId;
    }

    async function runToEnd(sessionId: string): Promise<string> {
      const startRes = await callToolSafely(mcpClient!, 'start_debugging', {
        sessionId,
        scriptPath: script,
        dapLaunchArgs: { stopOnEntry: false },
      });
      expect(startRes.success, JSON.stringify(startRes)).toBe(true);
      const finalState = await waitForState(sessionId, ['stopped', 'terminated']);
      expect(['stopped', 'terminated', 'gone']).toContain(finalState);
      const outRes = await callToolSafely(mcpClient!, 'get_output', { sessionId, since: 0 });
      const entries = ((outRes as { entries?: Array<{ category?: string; output: string }> }).entries ?? []);
      return entries.map(e => `[${e.category}] ${e.output}`).join('');
    }

    itJs('logs the interpolated message from a program that silenced console.log, as console output', async () => {
      const sessionId = await createJsSession('logpoint-js-silenced');
      const bpRes = await callToolSafely(mcpClient!, 'set_breakpoint', {
        sessionId,
        file: script,
        statement: 'a += 1; // LOGPOINT_LINE',
        logMessage: 'LP-MARK a={a} obj={o}',
      });
      expect(bpRes.success, JSON.stringify(bpRes)).toBe(true);

      const output = await runToEnd(sessionId);
      expect(output).toContain('[console] LP-MARK a=0 obj={ k: 2 }');
      expect(output).toContain('LP-MARK a=2 obj={ k: 2 }');
      expect(output).toContain('silenced: a=3');
    }, 60_000);

    itJs('logs only when the condition holds and never pauses (issue #861)', async () => {
      const sessionId = await createJsSession('logpoint-js-condition');
      const bpRes = await callToolSafely(mcpClient!, 'set_breakpoint', {
        sessionId,
        file: script,
        statement: 'a += 1; // LOGPOINT_LINE',
        logMessage: 'LP-COND a={a}',
        condition: 'a === 2',
      });
      expect(bpRes.success, JSON.stringify(bpRes)).toBe(true);

      const output = await runToEnd(sessionId);
      expect(output).toContain('LP-COND a=2');
      expect(output).not.toContain('LP-COND a=0');
      expect(output).not.toContain('LP-COND a=1');
    }, 60_000);

    itJs('refuses a logMessage whose {expression} does not compile, with the syntax error (issue #853)', async () => {
      const sessionId = await createJsSession('logpoint-js-syntax');
      const bpRes = await callToolSafely(mcpClient!, 'set_breakpoint', {
        sessionId,
        file: script,
        statement: 'a += 1; // LOGPOINT_LINE',
        logMessage: 'bad {a +}',
      });
      expect(bpRes.success).toBe(false);
      expect(JSON.stringify(bpRes)).toMatch(/Invalid logpoint/);
      expect(JSON.stringify(bpRes)).toMatch(/Unexpected token/);
    }, 30_000);

    itJs("carries js-debug's own syntax error for a plain condition on the breakpoint record (issue #853)", async () => {
      const sessionId = await createJsSession('condition-js-syntax');
      const bpRes = await callToolSafely(mcpClient!, 'set_breakpoint', {
        sessionId,
        file: script,
        statement: 'a += 1; // LOGPOINT_LINE',
        condition: 'a >=',
      });
      expect(bpRes.success, JSON.stringify(bpRes)).toBe(true);

      const output = await runToEnd(sessionId);
      expect(output).toContain('Syntax error setting breakpoint with condition "a >="');
      const bpList = await callToolSafely(mcpClient!, 'list_breakpoints', { sessionId });
      const bps = (bpList as { breakpoints?: Array<{ verified: boolean; message?: string }> }).breakpoints ?? [];
      expect(bps[0]?.verified).toBe(false);
      expect(bps[0]?.message).toMatch(/Syntax error setting breakpoint with condition "a >=" on line \d+: Unexpected token/);
    }, 60_000);
  });

  /**
   * CodeLLDB 1.12.3 panics inside LLDB's extern "C" breakpoint callback when a
   * logpoint field fails `prepare_with_format`, and panics in `init_bp_actions`
   * on `.N` tuple-index `u32` overflows in `condition` (issue #1358). Refusing
   * an aborting logpoint or condition must leave an ordinary pausing breakpoint
   * alongside it intact so the launch still stops there, while C++ sessions
   * launching with `expressions: 'native'` run `{count:?}` without crashing.
   */
  describe('CodeLLDB logpoint and condition refusal beside a pausing breakpoint (issue #1358)', () => {
    const rust = LANGUAGES.find((l) => l.language === 'rust');
    const itRust = rust?.available ? it : it.skip;
    const cpp = LANGUAGES.find((l) => l.language === 'cpp');
    const itCpp = cpp?.available ? it : it.skip;
    const cobol = LANGUAGES.find((l) => l.language === 'cobol');
    const itCobol = cobol?.available ? it : it.skip;

    async function reachPausedLineAndFinish(sessionId: string, pauseLine: number): Promise<void> {
      let reachedPauseLine = false;
      for (let attempt = 0; attempt < 10 && !reachedPauseLine; attempt += 1) {
        const state = await waitForState(sessionId, ['paused', 'stopped', 'terminated']);
        expect(state).toBe('paused');
        const stackRes = await callToolSafely(mcpClient!, 'get_stack_trace', { sessionId });
        const frames = (stackRes as { stackFrames?: Array<{ file?: string; line?: number }> }).stackFrames ?? [];
        if (frames.some((f) => f.line === pauseLine)) {
          reachedPauseLine = true;
          break;
        }
        await callToolSafely(mcpClient!, 'continue_execution', { sessionId });
      }
      expect(reachedPauseLine).toBe(true);

      for (let attempt = 0; attempt < 8; attempt += 1) {
        await callToolSafely(mcpClient!, 'continue_execution', { sessionId });
        const state = await waitForState(sessionId, ['paused', 'stopped', 'terminated']);
        if (state === 'stopped' || state === 'terminated' || state === 'gone') {
          break;
        }
      }
      const endState = await waitForState(sessionId, ['stopped', 'terminated']);
      expect(['stopped', 'terminated', 'gone']).toContain(endState);
    }

    async function launchAndReachPauseAndFinish(
      sessionId: string,
      lang: NonNullable<typeof rust>,
      extraDapLaunchArgs: Record<string, unknown> = {}
    ): Promise<Record<string, unknown>> {
      const startRes = await callToolSafely(mcpClient!, 'start_debugging', {
        sessionId,
        scriptPath: lang.launchScript ?? lang.script,
        dapLaunchArgs: { stopOnEntry: false, ...(lang.dapLaunchArgs ?? {}), ...extraDapLaunchArgs }
      });
      expect(startRes.success, JSON.stringify(startRes)).toBe(true);
      await reachPausedLineAndFinish(sessionId, lang.laterLine);
      return startRes;
    }

    itRust(
      `refuses {result:?} and u32-overflow conditions on rust and still stops at an ordinary pausing breakpoint${rust?.available ? '' : ` — ${rust?.skipReason}`}`,
      async () => {
        const createRes = await mcpClient!.callTool({
          name: 'create_debug_session',
          arguments: { language: 'rust', name: 'logpoint-1358-rust' }
        });
        currentSessionId = parseSdkToolResult(createRes).sessionId as string;
        expect(currentSessionId).toBeTruthy();

        const pauseBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: rust!.script,
          line: rust!.laterLine
        });
        expect(pauseBp.success, JSON.stringify(pauseBp)).toBe(true);

        const refusedBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: rust!.script,
          line: rust!.bpLine,
          logMessage: 'result={result:?}'
        });
        expect(refusedBp.success).toBe(false);
        expect(JSON.stringify(refusedBp)).toContain('Invalid logpoint:');
        expect(JSON.stringify(refusedBp)).toContain('{result}');

        const refusedCond = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: rust!.script,
          line: rust!.bpLine,
          condition: 'result.4294967296 == 1'
        });
        expect(refusedCond.success).toBe(false);
        expect(JSON.stringify(refusedCond)).toContain('Invalid breakpoint condition:');

        const listed = await callToolSafely(mcpClient!, 'list_breakpoints', {
          sessionId: currentSessionId
        });
        const bps = (listed as { breakpoints?: Array<{ line: number; logMessage?: string }> }).breakpoints ?? [];
        expect(bps).toHaveLength(1);
        expect(bps[0]?.line).toBe(rust!.laterLine);

        await launchAndReachPauseAndFinish(currentSessionId, rust!);
      },
      90_000
    );

    itCpp(
      `withholds pre-launch {count:?} on C++ default launch and restart without refusing launch, and runs it when relaunched with expressions: native${cpp?.available ? '' : ` — ${cpp?.skipReason}`}`,
      async () => {
        const createRes = await mcpClient!.callTool({
          name: 'create_debug_session',
          arguments: { language: 'cpp', name: 'logpoint-1358-cpp' }
        });
        currentSessionId = parseSdkToolResult(createRes).sessionId as string;
        expect(currentSessionId).toBeTruthy();

        const pauseBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cpp!.script,
          line: cpp!.laterLine
        });
        expect(pauseBp.success, JSON.stringify(pauseBp)).toBe(true);

        // Mode-independent unknown comma format `{count,z}` is refused immediately at set_breakpoint.
        const refusedFmt = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cpp!.script,
          line: cpp!.bpLine,
          logMessage: 'bad={count,z}'
        });
        expect(refusedFmt.success).toBe(false);
        expect(JSON.stringify(refusedFmt)).toContain('Invalid logpoint:');
        expect(JSON.stringify(refusedFmt)).toContain('{count,x}');

        // 1. Pre-launch `{count:?}` is accepted with a truthful warning naming default `'simple'` mode,
        //    the working form `{count}`, and wire-funnel withholding (P2-2).
        const deferredBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cpp!.script,
          line: cpp!.bpLine,
          logMessage: 'c={count:?}'
        });
        expect(deferredBp.success, JSON.stringify(deferredBp)).toBe(true);
        const setWarn = String((deferredBp as { warning?: string }).warning ?? '');
        expect(setWarn).toContain("Under CodeLLDB 1.12.3's default 'simple' expression mode");
        expect(setWarn).toContain('{count}');
        expect(setWarn).toContain(
          "will be withheld at launch or attach unless 'expressions' is set to 'native' or 'python'"
        );

        // 2. `dryRunSpawn: true` predicts the withholding in `warning` rather than passing silently.
        const dryRunRes = await callToolSafely(mcpClient!, 'start_debugging', {
          sessionId: currentSessionId,
          scriptPath: cpp!.launchScript ?? cpp!.script,
          dryRunSpawn: true,
          dapLaunchArgs: { stopOnEntry: false, ...(cpp!.dapLaunchArgs ?? {}) }
        });
        expect(dryRunRes.success, JSON.stringify(dryRunRes)).toBe(true);
        expect(String((dryRunRes as { warning?: string }).warning ?? '')).toContain(
          '1 breakpoint(s) would be withheld without sending to the debugger: hello_world.cpp:17 (Withheld (not sent to CodeLLDB 1.12.3):'
        );

        // 3. Default `start_debugging` is NOT refused: CodeLLDB survives, pauses at line 18,
        //    and both `start_debugging.warning` and `list_breakpoints` report line 17 withheld!
        const defaultStart = await callToolSafely(mcpClient!, 'start_debugging', {
          sessionId: currentSessionId,
          scriptPath: cpp!.launchScript ?? cpp!.script,
          dapLaunchArgs: { stopOnEntry: false, ...(cpp!.dapLaunchArgs ?? {}) }
        });
        expect(defaultStart.success, JSON.stringify(defaultStart)).toBe(true);
        expect(String((defaultStart as { warning?: string }).warning ?? '')).toContain(
          '1 breakpoint(s) withheld without sending to the debugger: hello_world.cpp:17 (Withheld (not sent to CodeLLDB 1.12.3):'
        );

        const listedSimple = await callToolSafely(mcpClient!, 'list_breakpoints', {
          sessionId: currentSessionId
        });
        const simpleBps =
          (listedSimple as {
            breakpoints?: Array<{ line: number; verified: boolean; message?: string; logMessage?: string }>;
          }).breakpoints ?? [];
        const withheldEntry = simpleBps.find((b) => b.line === cpp!.bpLine);
        const pauseEntry = simpleBps.find((b) => b.line === cpp!.laterLine);
        expect(withheldEntry?.verified).toBe(false);
        expect(withheldEntry?.message).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\):/);
        expect(withheldEntry?.message).toContain('{count}');
        expect(pauseEntry?.verified).toBe(true);

        await reachPausedLineAndFinish(currentSessionId, cpp!.laterLine);

        // 4. `restart_debugging` also withholds `{count:?}` via the wire funnel without aborting CodeLLDB.
        const restartRes = await callToolSafely(mcpClient!, 'restart_debugging', {
          sessionId: currentSessionId
        });
        expect(restartRes.success, JSON.stringify(restartRes)).toBe(true);
        expect(String((restartRes as { warning?: string }).warning ?? '')).toContain(
          '1 breakpoint(s) withheld without sending to the debugger: hello_world.cpp:17 (Withheld (not sent to CodeLLDB 1.12.3):'
        );
        await reachPausedLineAndFinish(currentSessionId, cpp!.laterLine);

        // 5. Relaunching on the same session with `expressions: 'native'` sends `{count:?}` over the wire:
        //    no withholding warning, line 17 verifies, CodeLLDB formats `{Error: ...}` inline, and stops at pauseBp!
        const nativeStart = await launchAndReachPauseAndFinish(currentSessionId, cpp!, {
          expressions: 'native'
        });
        expect(String((nativeStart as { warning?: string }).warning ?? '')).not.toContain('withheld');
        const listedNative = await callToolSafely(mcpClient!, 'list_breakpoints', {
          sessionId: currentSessionId
        });
        const nativeBps =
          (listedNative as { breakpoints?: Array<{ line: number; verified: boolean; message?: string }> })
            .breakpoints ?? [];
        expect(nativeBps.find((b) => b.line === cpp!.bpLine)?.verified).toBe(true);
      },
      120_000
    );

    itCpp(
      `withholds C++ r={result:?} set 300 ms into an in-flight start_debugging so CodeLLDB survives (P2-1 reproduction)${cpp?.available ? '' : ` — ${cpp?.skipReason}`}`,
      async () => {
        const createRes = await mcpClient!.callTool({
          name: 'create_debug_session',
          arguments: { language: 'cpp', name: 'logpoint-1358-cpp-inflight-300ms' }
        });
        currentSessionId = parseSdkToolResult(createRes).sessionId as string;
        expect(currentSessionId).toBeTruthy();

        // Pausing breakpoint at line 18 (after `compute_answer(count, 4)` at line 17 runs line 10!).
        const pauseBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cpp!.script,
          line: cpp!.laterLine
        });
        expect(pauseBp.success, JSON.stringify(pauseBp)).toBe(true);

        // Launch source file with `forceRebuild: true` so `start_debugging` stays in INITIALIZING
        // across the 300 ms mark (the exact window in reviewer finding P2-1), while `set_breakpoint`
        // plants `r={result:?}` on line 10 (`return result + 2;` inside `compute_answer`).
        const startPromise = callToolSafely(mcpClient!, 'start_debugging', {
          sessionId: currentSessionId,
          scriptPath: cpp!.script,
          dapLaunchArgs: { stopOnEntry: false, forceRebuild: true, ...(cpp!.dapLaunchArgs ?? {}) }
        });

        await new Promise((resolve) => setTimeout(resolve, 300));
        const inFlightBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cpp!.script,
          line: 10,
          logMessage: 'r={result:?}'
        });

        const startRes = await startPromise;
        expect(startRes.success, JSON.stringify(startRes)).toBe(true);

        // Line 10 (`compute_answer`) executed BEFORE line 18 (`laterLine`): reaching line 18 proves
        // CodeLLDB 1.12.3 never received `{result:?}` and did not abort!
        await reachPausedLineAndFinish(currentSessionId, cpp!.laterLine);

        if (inFlightBp.success) {
          // Landed during INITIALIZING -> stored and withheld by EngineWireFunnel with reason.
          const listed = await callToolSafely(mcpClient!, 'list_breakpoints', {
            sessionId: currentSessionId
          });
          const bps =
            (listed as { breakpoints?: Array<{ line: number; verified: boolean; message?: string }> })
              .breakpoints ?? [];
          const line10 = bps.find((b) => b.line === 10);
          expect(line10?.verified).toBe(false);
          expect(line10?.message).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\):/);
          expect(line10?.message).toContain('{result}');
        } else {
          // If the host finished launch < 300 ms, live `set_breakpoint` refused it directly.
          expect(JSON.stringify(inFlightBp)).toContain('Invalid logpoint:');
        }
      },
      120_000
    );

    itCpp(
      `withholds C++ c={counter:?} across attach_to_process while pausing breakpoints work and target survives${cpp?.available ? '' : ` — ${cpp?.skipReason}`}`,
      async (ctx: TestContext) => {
        const { sourcePath: pauseSource, binaryPath: pauseBinary } = prepareCppExample('pause_test');
        expect(existsSync(pauseBinary)).toBe(true);

        attachDebuggee = spawn(pauseBinary, [], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
        const pid = attachDebuggee.pid;
        expect(pid).toBeDefined();
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(attachDebuggee.exitCode).toBeNull();

        const createRes = await mcpClient!.callTool({
          name: 'create_debug_session',
          arguments: { language: 'cpp', name: 'logpoint-1358-cpp-attach' }
        });
        currentSessionId = parseSdkToolResult(createRes).sessionId as string;
        expect(currentSessionId).toBeTruthy();

        // Pre-attach `{counter:?}` on hot loop line 19 (`counter++;`) + pausing breakpoint on line 20 (`sleep_for`).
        const preAttachLog = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: pauseSource,
          line: 19,
          logMessage: 'c={counter:?}'
        });
        expect(preAttachLog.success, JSON.stringify(preAttachLog)).toBe(true);

        const pauseBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: pauseSource,
          line: 20
        });
        expect(pauseBp.success, JSON.stringify(pauseBp)).toBe(true);

        const attachRes = await callToolSafely(mcpClient!, 'attach_to_process', {
          sessionId: currentSessionId,
          processId: pid,
          stopOnEntry: true,
          adapterConfig: { program: pauseBinary }
        });
        if (!attachRes.success) {
          skipIfSpawnBlocked(ctx, attachRes, 'C/C++');
          const msg = String(attachRes.message ?? attachRes.error ?? '').toLowerCase();
          if (msg.includes('ptrace') || msg.includes('operation not permitted')) {
            ctx.skip();
            return;
          }
          throw new Error(`attach_to_process failed: ${JSON.stringify(attachRes, null, 2)}`);
        }

        expect(String((attachRes as { warning?: string }).warning ?? '')).toContain(
          '1 breakpoint(s) withheld without sending to the debugger: pause_test.cpp:19 (Withheld (not sent to CodeLLDB 1.12.3):'
        );

        const listed = await callToolSafely(mcpClient!, 'list_breakpoints', {
          sessionId: currentSessionId
        });
        const bps =
          (listed as { breakpoints?: Array<{ line: number; verified: boolean; message?: string }> })
            .breakpoints ?? [];
        const line19 = bps.find((b) => b.line === 19);
        const line20 = bps.find((b) => b.line === 20);
        expect(line19?.verified).toBe(false);
        expect(line19?.message).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\):/);
        expect(line19?.message).toContain('{counter}');
        expect(line20?.verified).toBe(true);

        // Resume past the initial attach stop: the loop runs through line 19 (`counter++`) into the
        // pausing breakpoint at line 20 without CodeLLDB aborting!
        await waitForState(currentSessionId, ['paused']);
        await callToolSafely(mcpClient!, 'continue_execution', { sessionId: currentSessionId });
        const stopRes = await callToolSafely(mcpClient!, 'wait_for_stop', {
          sessionId: currentSessionId,
          timeout: 15_000
        });
        expect(stopRes.success, JSON.stringify(stopRes)).toBe(true);
        expect((stopRes as { state?: string }).state).toBe('paused');

        // Detach/close leaves the attached process running.
        await callToolSafely(mcpClient!, 'close_debug_session', { sessionId: currentSessionId });
        currentSessionId = null;
        expect(attachDebuggee.exitCode).toBeNull();
      },
      120_000
    );

    itCobol(
      `withholds u32-overflowing COBOL line and paragraph conditions while running COBOL logpoints and pausing on a control condition (P3-1)${cobol?.available ? '' : ` — ${cobol?.skipReason}`}`,
      async () => {
        const createRes = await mcpClient!.callTool({
          name: 'create_debug_session',
          arguments: { language: 'cobol', name: 'logpoint-1358-cobol' }
        });
        currentSessionId = parseSdkToolResult(createRes).sessionId as string;
        expect(currentSessionId).toBeTruthy();

        // 1. Explicit `/se x.4294967296 == 1` panics in every mode -> refused immediately at `set_breakpoint`.
        const refusedSe = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cobol!.script,
          line: 37,
          condition: '/se x.4294967296 == 1'
        });
        expect(refusedSe.success).toBe(false);
        expect(JSON.stringify(refusedSe)).toContain('Invalid breakpoint condition:');

        // 2. Reviewer's exact P3-1 reproduction: `hello.cob:37` with `condition: "x.4294967296 == 1"`
        //    plus a paragraph function breakpoint `2000-COMPUTE` with `condition: "y.4294967296 == 1"`.
        const preLineCond = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cobol!.script,
          line: 37,
          condition: 'x.4294967296 == 1'
        });
        expect(preLineCond.success, JSON.stringify(preLineCond)).toBe(true);
        expect(String((preLineCond as { warning?: string }).warning ?? '')).toContain(
          "will be withheld at launch or attach unless 'expressions' is set to 'native' or 'python'"
        );

        const preFnCond = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          function: '2000-COMPUTE',
          condition: 'y.4294967296 == 1'
        });
        expect(preFnCond.success, JSON.stringify(preFnCond)).toBe(true);
        expect(String((preFnCond as { warning?: string }).warning ?? '')).toContain(
          "will be withheld at launch or attach unless 'expressions' is set to 'native' or 'python'"
        );

        // 3. A COBOL logpoint with `{result:?}` alongside `{WS-TOTAL}` is interpolated by the shim,
        //    so it is neither refused nor warned about!
        const cobolLog = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cobol!.script,
          line: cobol!.bpLine, // line 46
          logMessage: 'LP-COBOL-1358 total={WS-TOTAL} rustStyle={result:?}'
        });
        expect(cobolLog.success, JSON.stringify(cobolLog)).toBe(true);
        expect((cobolLog as { warning?: string }).warning).toBeUndefined();

        // 4. Control conditional breakpoint (`WS-IDX == 6` at `hello.cob:48`): pauses normally!
        const controlBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cobol!.script,
          line: cobol!.laterLine, // line 48
          condition: 'WS-IDX == 6'
        });
        expect(controlBp.success, JSON.stringify(controlBp)).toBe(true);

        // 5. Launch succeeds promptly (no 33 s hang, no panic), reports both withheld conditions,
        //    runs the COBOL logpoint on line 46, and pauses at line 48!
        const startRes = await callToolSafely(mcpClient!, 'start_debugging', {
          sessionId: currentSessionId,
          scriptPath: cobol!.launchScript ?? cobol!.script,
          dapLaunchArgs: { stopOnEntry: false, ...(cobol!.dapLaunchArgs ?? {}) }
        });
        expect(startRes.success, JSON.stringify(startRes)).toBe(true);
        const startWarn = String((startRes as { warning?: string }).warning ?? '');
        expect(startWarn).toContain('2 breakpoint(s) withheld without sending to the debugger:');
        expect(startWarn).toContain('hello.cob:37 (Withheld (not sent to CodeLLDB 1.12.3):');
        expect(startWarn).toContain("function '2000-COMPUTE' (Withheld (not sent to CodeLLDB 1.12.3):");

        const listed = await callToolSafely(mcpClient!, 'list_breakpoints', {
          sessionId: currentSessionId
        });
        const lineBps =
          (listed as {
            breakpoints?: Array<{ line: number; verified: boolean; message?: string; condition?: string }>;
          }).breakpoints ?? [];
        const fnBps =
          (listed as {
            functionBreakpoints?: Array<{ functionName: string; verified: boolean; message?: string }>;
          }).functionBreakpoints ?? [];
        expect(lineBps.find((b) => b.line === 37)?.verified).toBe(false);
        expect(lineBps.find((b) => b.line === 37)?.message).toMatch(
          /^Withheld \(not sent to CodeLLDB 1\.12\.3\):/
        );
        expect(lineBps.find((b) => b.line === 46)?.verified).toBe(true);
        expect(lineBps.find((b) => b.line === 48)?.verified).toBe(true);
        expect(fnBps.find((b) => b.functionName === '2000-COMPUTE')?.verified).toBe(false);
        expect(fnBps.find((b) => b.functionName === '2000-COMPUTE')?.message).toMatch(
          /^Withheld \(not sent to CodeLLDB 1\.12\.3\):/
        );

        await reachPausedLineAndFinish(currentSessionId, cobol!.laterLine);

        const outRes = await callToolSafely(mcpClient!, 'get_output', {
          sessionId: currentSessionId,
          since: 0
        });
        expect(JSON.stringify((outRes as { entries?: unknown[] }).entries ?? [])).toContain(
          'LP-COBOL-1358 total=1500.00'
        );
      },
      120_000
    );

    itCpp(
      `refuses an evaluate_expression the pinned engine aborts on, stays paused, and answers the next one (issue #1487)${cpp?.available ? '' : ` — ${cpp?.skipReason}`}`,
      async () => {
        const createRes = await mcpClient!.callTool({
          name: 'create_debug_session',
          arguments: { language: 'cpp', name: 'evaluate-1487-cpp' }
        });
        currentSessionId = parseSdkToolResult(createRes).sessionId as string;
        const pauseBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cpp!.script,
          line: cpp!.laterLine
        });
        expect(pauseBp.success, JSON.stringify(pauseBp)).toBe(true);
        const startRes = await callToolSafely(mcpClient!, 'start_debugging', {
          sessionId: currentSessionId,
          scriptPath: cpp!.launchScript ?? cpp!.script,
          dapLaunchArgs: { stopOnEntry: false, ...(cpp!.dapLaunchArgs ?? {}) }
        });
        expect(startRes.success, JSON.stringify(startRes)).toBe(true);
        expect(await waitForState(currentSessionId, ['paused', 'stopped', 'terminated'])).toBe('paused');

        // The #1487 reproduction: without the guard the engine panics at expressions/mod.rs:30 and exits.
        const refused = await callToolSafely(mcpClient!, 'evaluate_expression', {
          sessionId: currentSessionId,
          expression: 'count.4294967296'
        });
        expect(refused.success, JSON.stringify(refused)).toBe(false);
        expect(String((refused as { error?: string }).error)).toMatch(
          /^Refused \(not sent to CodeLLDB 1\.12\.3\): evaluate expression "count\.4294967296": tuple index '4294967296' exceeds u32::MAX \(4294967295\)[\s\S]*\(for example count\.0\)/
        );
        expect(await waitForState(currentSessionId, ['paused', 'stopped', 'terminated', 'error'])).toBe('paused');

        const answered = await callToolSafely(mcpClient!, 'evaluate_expression', {
          sessionId: currentSessionId,
          expression: 'count'
        });
        expect(answered.success, JSON.stringify(answered)).toBe(true);
        expect((answered as { result?: string }).result).toBe('10');

        await callToolSafely(mcpClient!, 'continue_execution', { sessionId: currentSessionId });
        expect(['stopped', 'terminated', 'gone']).toContain(await waitForState(currentSessionId, ['stopped', 'terminated']));
      },
      90_000
    );

    itCpp(
      `sends a deeply nested evaluate_expression with a "Not checked" note; when the engine overflows on it the answer keeps the note and the session is reported ended, not paused (issue #1487)${cpp?.available ? '' : ` — ${cpp?.skipReason}`}`,
      async () => {
        const createRes = await mcpClient!.callTool({
          name: 'create_debug_session',
          arguments: { language: 'cpp', name: 'evaluate-1487-deep-cpp' }
        });
        currentSessionId = parseSdkToolResult(createRes).sessionId as string;
        const pauseBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
          sessionId: currentSessionId,
          file: cpp!.script,
          line: cpp!.laterLine
        });
        expect(pauseBp.success, JSON.stringify(pauseBp)).toBe(true);
        const startRes = await callToolSafely(mcpClient!, 'start_debugging', {
          sessionId: currentSessionId,
          scriptPath: cpp!.launchScript ?? cpp!.script,
          dapLaunchArgs: { stopOnEntry: false, ...(cpp!.dapLaunchArgs ?? {}) }
        });
        expect(startRes.success, JSON.stringify(startRes)).toBe(true);
        expect(await waitForState(currentSessionId, ['paused', 'stopped', 'terminated'])).toBe('paused');

        // Deep nesting is never refused: sent, with the note. 200 nested parentheses under /nat
        // overflow the pinned engine's main-thread stack on Windows (108 do) and on no measured
        // Linux stack (Clang stops at 256), so the outcome is the platform's; the note is not.
        const deep = '/nat ' + '('.repeat(200) + 'count' + ')'.repeat(200);
        const answer = await callToolSafely(mcpClient!, 'evaluate_expression', { sessionId: currentSessionId, expression: deep });
        expect(String((answer as { unchecked?: string }).unchecked), JSON.stringify(answer)).toMatch(
          /^Not checked: this evaluate expression nests deeply \(depth 200\)\. The pinned engine \(CodeLLDB 1\.12\.3\) can overflow its stack on deep nesting; if the session ends here, that is the likely cause\./
        );
        if (process.platform === 'win32') {
          // The engine aborted (0xC00000FD): the answer says so, and the session is not left "paused".
          expect(answer.success, JSON.stringify(answer)).toBe(false);
          const state = await waitForState(currentSessionId, ['stopped', 'terminated', 'error']);
          expect(['stopped', 'terminated', 'error', 'gone'], JSON.stringify(answer)).toContain(state);
          const list = await callToolSafely(mcpClient!, 'list_debug_sessions', {});
          const row = ((list as { sessions?: Array<{ id: string; state: string }> }).sessions ?? []).find(s => s.id === currentSessionId);
          expect(row?.state, JSON.stringify(row)).not.toBe('paused');
        }
      },
      90_000
    );
  });
});
