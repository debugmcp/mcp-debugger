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
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import path from 'path';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { parseSdkToolResult, callToolSafely } from './smoke-test-utils.js';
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
   * logpoint field fails `prepare_with_format` (issue #1358). Refusing the
   * aborting logpoint up front at `set_breakpoint` must leave an ordinary
   * pausing breakpoint alongside it intact so the launch still stops there.
   */
  describe('CodeLLDB logpoint refusal beside a pausing breakpoint (issue #1358)', () => {
    for (const languageName of ['rust', 'cpp'] as const) {
      const lang = LANGUAGES.find((l) => l.language === languageName);
      const itLldb = lang?.available ? it : it.skip;

      itLldb(
        `refuses {result:?} on ${languageName} and still stops at an ordinary pausing breakpoint${lang?.available ? '' : ` — ${lang?.skipReason}`}`,
        async () => {
          const createRes = await mcpClient!.callTool({
            name: 'create_debug_session',
            arguments: { language: languageName, name: `logpoint-1358-${languageName}` }
          });
          currentSessionId = parseSdkToolResult(createRes).sessionId as string;
          expect(currentSessionId).toBeTruthy();

          // Ordinary pausing breakpoint on the later line.
          const pauseBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
            sessionId: currentSessionId,
            file: lang!.script,
            line: lang!.laterLine
          });
          expect(pauseBp.success, JSON.stringify(pauseBp)).toBe(true);

          // Aborting logpoint on the earlier line: refused before launch, naming a working form.
          const refusedBp = await callToolSafely(mcpClient!, 'set_breakpoint', {
            sessionId: currentSessionId,
            file: lang!.script,
            line: lang!.bpLine,
            logMessage: 'result={result:?}'
          });
          expect(refusedBp.success).toBe(false);
          expect(JSON.stringify(refusedBp)).toContain('Invalid logpoint:');
          expect(JSON.stringify(refusedBp)).toContain('{result}');

          // Only the pausing breakpoint is stored.
          const listed = await callToolSafely(mcpClient!, 'list_breakpoints', {
            sessionId: currentSessionId
          });
          const bps = (listed as { breakpoints?: Array<{ line: number; logMessage?: string }> }).breakpoints ?? [];
          expect(bps).toHaveLength(1);
          expect(bps[0]?.line).toBe(lang!.laterLine);
          expect(bps[0]?.logMessage).toBeUndefined();

          // Launch: the earlier line runs without aborting CodeLLDB, and the pausing breakpoint stops.
          const startRes = await callToolSafely(mcpClient!, 'start_debugging', {
            sessionId: currentSessionId,
            scriptPath: lang!.launchScript ?? lang!.script,
            dapLaunchArgs: { stopOnEntry: false, ...(lang!.dapLaunchArgs ?? {}) }
          });
          expect(startRes.success, JSON.stringify(startRes)).toBe(true);

          let reachedLaterLine = false;
          for (let attempt = 0; attempt < 10 && !reachedLaterLine; attempt += 1) {
            const state = await waitForState(currentSessionId, ['paused', 'stopped', 'terminated']);
            expect(state).toBe('paused');
            const stackRes = await callToolSafely(mcpClient!, 'get_stack_trace', {
              sessionId: currentSessionId
            });
            const frames = (stackRes as { stackFrames?: Array<{ file?: string; line?: number }> }).stackFrames ?? [];
            if (frames.some((f) => f.line === lang!.laterLine)) {
              reachedLaterLine = true;
              break;
            }
            await callToolSafely(mcpClient!, 'continue_execution', { sessionId: currentSessionId });
          }
          expect(reachedLaterLine).toBe(true);

          // Continue to clean termination ( draining any remaining macro locations on the line ).
          for (let attempt = 0; attempt < 8; attempt += 1) {
            await callToolSafely(mcpClient!, 'continue_execution', { sessionId: currentSessionId });
            const state = await waitForState(currentSessionId, ['paused', 'stopped', 'terminated']);
            if (state === 'stopped' || state === 'terminated' || state === 'gone') {
              break;
            }
          }
          const endState = await waitForState(currentSessionId, ['stopped', 'terminated']);
          expect(['stopped', 'terminated', 'gone']).toContain(endState);
        },
        90_000
      );
    }
  });
});
