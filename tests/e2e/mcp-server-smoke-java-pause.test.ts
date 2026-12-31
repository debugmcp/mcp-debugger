/**
 * Java PauseTest Smoke Test via MCP Interface
 *
 * Regression test for the 2026-04-28 testdebugger finding: examples/java/PauseTest.class
 * existed on disk compiled WITHOUT `-g`, so any debugger run that landed on it could not
 * report local variables. No test in the repo actually built PauseTest, so the staleness
 * went unnoticed.
 *
 * This test exercises PauseTest end-to-end: the java-example-utils helper guarantees a
 * fresh `-g` build, we hit a breakpoint inside the while-loop, and assert that the
 * `counter` local variable is reported with a numeric value. Without `-g`, the
 * LocalVariableTable is absent and `counter` would either be missing or returned as
 * the placeholder "Compile with javac -g to see variables".
 *
 * Skips gracefully when JDK is not installed.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync, execSync } from 'child_process';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { parseSdkToolResult, callToolSafely } from './smoke-test-utils.js';
import { prepareJavaExample } from './java-example-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

async function waitForPausedState(
  client: Client,
  sessionId: string,
  maxAttempts = 30,
  intervalMs = 500
): Promise<{ stackFrames?: Array<{ file?: string; name?: string; line?: number }> } | null> {
  for (let i = 0; i < maxAttempts; i++) {
    const result = await callToolSafely(client, 'get_stack_trace', { sessionId });
    if (result.stackFrames && (result.stackFrames as any[]).length > 0) {
      return result as { stackFrames: Array<{ file?: string; name?: string; line?: number }> };
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return null;
}

describe('MCP Server Java PauseTest Smoke Test @requires-java', () => {
  let mcpClient: Client | null = null;
  let transport: StdioClientTransport | null = null;
  let sessionId: string | null = null;

  beforeAll(async () => {
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'dist', 'index.js'), '--log-level', 'info'],
      env: {
        ...process.env,
        NODE_ENV: 'test'
      }
    });

    mcpClient = new Client({
      name: 'java-pause-test-client',
      version: '1.0.0'
    }, {
      capabilities: {}
    });

    await mcpClient.connect(transport);
  }, 30000);

  afterAll(async () => {
    if (sessionId && mcpClient) {
      try {
        await callToolSafely(mcpClient, 'close_debug_session', { sessionId });
      } catch {
        // Session may already be closed
      }
    }
    if (mcpClient) await mcpClient.close();
    if (transport) await transport.close();
  });

  afterEach(async () => {
    if (sessionId && mcpClient) {
      try {
        await callToolSafely(mcpClient, 'close_debug_session', { sessionId });
      } catch {
        // Session may already be closed
      }
      sessionId = null;
    }
  });

  it('returns local variables from inside the PauseTest loop (regression: stale .class without -g)', async () => {
    try {
      execSync('java -version', { stdio: 'ignore' });
      execSync('javac -version', { stdio: 'ignore' });
    } catch {
      console.log('[Java Pause Test] Skipping — JDK not installed');
      return;
    }

    const { sourcePath, classDir, mainClass } = prepareJavaExample('PauseTest');
    console.log('[Java Pause Test] PauseTest.class ready in', classDir);

    // 1. Create session
    const createResponse = parseSdkToolResult(await mcpClient!.callTool({
      name: 'create_debug_session',
      arguments: { language: 'java', name: 'java-pause-test' }
    }));
    expect(createResponse.sessionId).toBeDefined();
    sessionId = createResponse.sessionId as string;

    // 2. Set breakpoint on line 7 (Thread.sleep — inside the while(true) loop, after counter++)
    const bpResponse = parseSdkToolResult(await mcpClient!.callTool({
      name: 'set_breakpoint',
      arguments: { sessionId, file: sourcePath, line: 7 }
    }));
    expect(bpResponse.success).toBe(true);

    // 3. Start debugging
    const startResponse = parseSdkToolResult(await mcpClient!.callTool({
      name: 'start_debugging',
      arguments: {
        sessionId,
        scriptPath: sourcePath,
        args: [],
        dapLaunchArgs: { mainClass, classpath: classDir, cwd: classDir, stopOnEntry: false }
      }
    }));
    expect(startResponse.success).toBe(true);

    // 4. Wait for breakpoint hit inside the loop
    const stack = await waitForPausedState(mcpClient!, sessionId, 30, 500);
    expect(stack).not.toBeNull();
    const frames = stack!.stackFrames!;
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0].name?.toLowerCase()).toContain('main');

    // 5. Get local variables — `counter` must be present with a numeric value
    const localsResponse = parseSdkToolResult(await mcpClient!.callTool({
      name: 'get_local_variables',
      arguments: { sessionId }
    })) as {
      success?: boolean;
      variables?: Array<{ name: string; value: string }>;
    };

    expect(localsResponse.success).toBe(true);
    expect(Array.isArray(localsResponse.variables)).toBe(true);

    const counter = localsResponse.variables!.find(v => v.name === 'counter');
    // Regression assertion: without `-g`, this is either missing or a sentinel
    // placeholder string instead of a numeric value.
    expect(counter).toBeDefined();
    expect(Number.isFinite(Number(counter!.value))).toBe(true);
    console.log(`[Java Pause Test] counter = ${counter!.value} (numeric — -g present)`);

    // 6. Continue and let the test process clean up via afterEach (close_debug_session
    //    terminates the JVM since this is launch mode)
    const contResult = await callToolSafely(mcpClient!, 'continue_execution', { sessionId });
    expect(contResult.success).toBe(true);
  }, 60000);

  it('pause_execution on a running launch reports a thread with usable frames (issue #352)', async () => {
    try {
      execSync('java -version', { stdio: 'ignore' });
      execSync('javac -version', { stdio: 'ignore' });
    } catch {
      console.log('[Java Pause #352] Skipping — JDK not installed');
      return;
    }

    const { sourcePath, classDir, mainClass } = prepareJavaExample('PauseTest');

    // 1. Create session
    const createResponse = parseSdkToolResult(await mcpClient!.callTool({
      name: 'create_debug_session',
      arguments: { language: 'java', name: 'java-pause-352' }
    }));
    expect(createResponse.sessionId).toBeDefined();
    sessionId = createResponse.sessionId as string;

    // 2. Start debugging with NO breakpoints — PauseTest loops forever
    const startResponse = parseSdkToolResult(await mcpClient!.callTool({
      name: 'start_debugging',
      arguments: {
        sessionId,
        scriptPath: sourcePath,
        args: [],
        dapLaunchArgs: { mainClass, classpath: classDir, cwd: classDir, stopOnEntry: false }
      }
    }));
    expect(startResponse.success).toBe(true);

    // 3. Let the program actually run before pausing
    await new Promise(r => setTimeout(r, 1500));

    // 4. Pause all threads. Issue #352: the bridge previously announced
    //    vm.allThreads().get(0) — typically a JVM system thread like
    //    "Reference Handler" — in the stopped event, so the follow-up
    //    stackTrace came back with 0 frames.
    const pauseResponse = parseSdkToolResult(await mcpClient!.callTool({
      name: 'pause_execution',
      arguments: { sessionId }
    }));
    expect(pauseResponse.success).toBe(true);

    // 5. Stack trace must be non-empty and contain the user's main frame
    const stack = await waitForPausedState(mcpClient!, sessionId, 20, 500);
    expect(stack).not.toBeNull();
    const frames = stack!.stackFrames!;
    expect(frames.length).toBeGreaterThan(0);
    console.log('[Java Pause #352] Frames:', frames.map(f => f.name));
    expect(frames.some(f => (f.name ?? '').includes('PauseTest.main'))).toBe(true);

    console.log('[Java Pause #352] TEST PASSED — pause reported a usable thread');
  }, 60000);

  it('pause_execution without threadId suspends running threads at a thread-policy breakpoint and answers Already paused at an all-threads stop (issue #1599)', async () => {
    try {
      execSync('java -version', { stdio: 'ignore' });
      execSync('javac -version', { stdio: 'ignore' });
    } catch {
      console.log('[Java Pause #1599] Skipping — JDK not installed');
      return;
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'java-pause-1599-'));
    const sourcePath = path.join(workDir, 'ThreadPolicyPause.java');
    const sourceLines = [
      'public class ThreadPolicyPause {',
      '    static volatile boolean spinnerReady = false;',
      '    static volatile int ticks = 0;',
      '    static void spinLoop() {',
      '        spinnerReady = true;',
      '        while (true) {',
      '            ticks++;',
      '            try { Thread.sleep(50); } catch (InterruptedException e) { return; }',
      '        }',
      '    }',
      '    static int hitLine(int x) {',
      '        int y = x + 1;',
      '        return y;',
      '    }',
      '    public static void main(String[] args) throws Exception {',
      '        Thread spinner = new Thread(ThreadPolicyPause::spinLoop, "spinner");',
      '        spinner.setDaemon(true);',
      '        spinner.start();',
      '        while (!spinnerReady) Thread.sleep(5);',
      '        int r = hitLine(41);',
      '        System.out.println("done " + r);',
      '    }',
      '}',
      ''
    ];
    fs.writeFileSync(sourcePath, sourceLines.join('\n'), 'utf8');
    execFileSync('javac', ['-g', '-d', workDir, sourcePath], { windowsHide: true });

    try {
      // Part A: suspendPolicy "thread" — spinner keeps running until pause_execution freezes the VM.
      const create1 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'create_debug_session',
        arguments: { language: 'java', name: 'java-pause-1599-thread' }
      }));
      sessionId = create1.sessionId as string;

      const bp1 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'set_breakpoint',
        arguments: { sessionId, file: sourcePath, line: 13, suspendPolicy: 'thread' }
      }));
      expect(bp1.success).toBe(true);

      const start1 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'start_debugging',
        arguments: {
          sessionId,
          scriptPath: sourcePath,
          args: [],
          adapterLaunchConfig: { classpath: workDir, cwd: workDir },
          dapLaunchArgs: { stopOnEntry: false }
        }
      }));
      expect(start1.success).toBe(true);
      if (start1.state !== 'paused') {
        const waited = parseSdkToolResult(await mcpClient!.callTool({
          name: 'wait_for_stop',
          arguments: { sessionId, timeout: 20000 }
        }));
        expect(waited.state).toBe('paused');
      }

      const threads1 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'list_threads',
        arguments: { sessionId }
      })) as { threads?: Array<{ id: number; name: string }> };
      const spinner = threads1.threads?.find(t => t.name === 'spinner');
      expect(spinner).toBeDefined();

      // Before pause_execution, spinner is still running.
      const spinnerBefore = await callToolSafely(mcpClient!, 'get_stack_trace', {
        sessionId,
        threadId: spinner!.id
      });
      expect(spinnerBefore.success).toBe(false);
      expect(String(spinnerBefore.error ?? spinnerBefore.message)).toMatch(/not suspended|running/i);

      // Pause with no threadId: must be sent to the bridge and freeze spinner.
      const pause1 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'pause_execution',
        arguments: { sessionId }
      }));
      expect(pause1.success).toBe(true);
      expect(pause1.state).toBe('paused');
      expect(pause1.message).toBe('Paused');
      expect(pause1.stopReason).toBe('pause');

      const spinnerAfter = parseSdkToolResult(await mcpClient!.callTool({
        name: 'get_stack_trace',
        arguments: { sessionId, threadId: spinner!.id }
      })) as { success?: boolean; stackFrames?: Array<{ name?: string }> };
      expect(spinnerAfter.success).toBe(true);
      expect(spinnerAfter.stackFrames?.some(f => (f.name ?? '').includes('spinLoop'))).toBe(true);

      // Now that all threads are stopped, a second pause_execution answers Already paused.
      const pause2 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'pause_execution',
        arguments: { sessionId }
      }));
      expect(pause2.success).toBe(true);
      expect(pause2.message).toBe('Already paused');

      await callToolSafely(mcpClient!, 'close_debug_session', { sessionId });
      sessionId = null;

      // Part B: ordinary all-threads breakpoint — pause_execution still answers Already paused.
      const create2 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'create_debug_session',
        arguments: { language: 'java', name: 'java-pause-1599-all' }
      }));
      sessionId = create2.sessionId as string;

      const bp2 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'set_breakpoint',
        arguments: { sessionId, file: sourcePath, line: 13 }
      }));
      expect(bp2.success).toBe(true);

      const start2 = parseSdkToolResult(await mcpClient!.callTool({
        name: 'start_debugging',
        arguments: {
          sessionId,
          scriptPath: sourcePath,
          args: [],
          adapterLaunchConfig: { classpath: workDir, cwd: workDir },
          dapLaunchArgs: { stopOnEntry: false }
        }
      }));
      expect(start2.success).toBe(true);
      if (start2.state !== 'paused') {
        const waited = parseSdkToolResult(await mcpClient!.callTool({
          name: 'wait_for_stop',
          arguments: { sessionId, timeout: 20000 }
        }));
        expect(waited.state).toBe('paused');
      }

      const pauseAll = parseSdkToolResult(await mcpClient!.callTool({
        name: 'pause_execution',
        arguments: { sessionId }
      }));
      expect(pauseAll.success).toBe(true);
      expect(pauseAll.message).toBe('Already paused');
      expect(pauseAll.stopReason).toBe('breakpoint');
    } finally {
      if (sessionId && mcpClient) {
        try {
          await callToolSafely(mcpClient, 'close_debug_session', { sessionId });
        } catch {
          // Session may already be closed
        }
        sessionId = null;
      }
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90000);
});
