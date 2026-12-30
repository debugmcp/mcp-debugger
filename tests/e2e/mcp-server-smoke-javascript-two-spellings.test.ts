/**
 * JavaScript breakpoints under two Windows path spellings of one file (issue #1619).
 *
 * On Windows, js-debug's BreakpointManager._byPath folds path case
 * (case-insensitive map keyed by Le(source.path, true).toLowerCase()). Because
 * DAP setBreakpoints is replace-all per file, grouping or matching breakpoints
 * by exact path string caused two spellings of one file (differing only in
 * directory letter case) to send separate requests where the second wiped the
 * first, and caused location-scoped remove/clear/list under an alternate
 * spelling to miss the stored breakpoint.
 *
 * Windows-only: on Linux/macOS js-debug keeps a case-sensitive _byPath map,
 * so different-cased paths are distinct files there.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { requireCliBundle } from '../test-utils/helpers/cli-bundle.js';
import { parseSdkToolResult, pollUntil } from './smoke-test-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const describeWindows = describe.skipIf(process.platform !== 'win32');

describeWindows('JavaScript Debugging - Breakpoints under two path spellings on Windows (issue #1619)', () => {
  let mcpClient: Client | null = null;
  let transport: StdioClientTransport | null = null;
  let sessionId: string | null = null;
  let tempRoot = '';
  let spelling1 = '';
  let spelling2 = '';
  let dotDotSpelling = '';

  async function call(name: string, args: Record<string, unknown>) {
    return parseSdkToolResult(await mcpClient!.callTool({ name, arguments: args }));
  }

  async function waitForState(sid: string, targets: readonly string[], timeoutMs = 20000): Promise<string | undefined> {
    return pollUntil(async () => {
      const listed = await call('list_debug_sessions', {});
      const sessions = (listed.sessions as Array<{ id: string; state: string }>) ?? [];
      const mine = sessions.find((s) => s.id === sid);
      return mine && targets.includes(mine.state) ? mine.state : undefined;
    }, timeoutMs, 150);
  }

  async function readConsoleOutput(sid: string): Promise<string> {
    const out = await call('get_output', { sessionId: sid });
    const entries = (out.entries as Array<{ category?: string; output?: string }>) ?? [];
    return entries.map((e) => e.output ?? '').join('\n');
  }

  beforeAll(async () => {
    tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-js-1619-')));
    const nested = path.join(tempRoot, 'sub', 'x');
    fs.mkdirSync(nested, { recursive: true });
    spelling1 = path.join(tempRoot, 'sub', 'x', 'test.cjs');
    spelling2 = path.join(tempRoot, 'SUB', 'X', 'test.cjs');
    // Uncollapsed `..` segment (string-concatenated because path.join collapses `..`).
    dotDotSpelling = `${nested}${path.sep}..${path.sep}x${path.sep}test.cjs`;
    fs.writeFileSync(
      spelling1,
      [
        'const x = 1;',
        'const a = x + 1;',
        'const b = a + 1;',
        "console.log('DONE', a, b);",
        ''
      ].join('\n'),
      'utf8'
    );

    const cliEntry = requireCliBundle(ROOT);
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'stdio', '--log-level', 'info'],
      env: { ...process.env, NODE_ENV: 'test' }
    });
    mcpClient = new Client({ name: 'js-1619-smoke-client', version: '1.0.0' }, { capabilities: {} });
    await mcpClient.connect(transport);
  }, 30000);

  afterEach(async () => {
    if (sessionId && mcpClient) {
      try {
        await call('close_debug_session', { sessionId });
      } catch {
        // Ignore cleanup errors
      }
      sessionId = null;
    }
  });

  afterAll(async () => {
    if (mcpClient) await mcpClient.close();
    if (transport) await transport.close();
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('case (a): pre-launch logpoints under two case spellings both fire', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-case-a' });
    sessionId = created.sessionId as string;

    const bp1 = await call('set_breakpoint', { sessionId, file: spelling1, line: 2, logMessage: 'A-line2' });
    const bp2 = await call('set_breakpoint', { sessionId, file: spelling2, line: 3, logMessage: 'B-line3' });
    expect(bp1.success, JSON.stringify(bp1)).toBe(true);
    expect(bp2.success, JSON.stringify(bp2)).toBe(true);

    const start = await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: false }
    });
    expect(start.success, JSON.stringify(start)).toBe(true);

    const finalState = await waitForState(sessionId, ['stopped', 'error']);
    expect(finalState).toBe('stopped');

    const output = await readConsoleOutput(sessionId);
    expect(output).toContain('A-line2');
    expect(output).toContain('B-line3');
  }, 60000);

  it('case (b) control: pre-launch logpoints under one spelling both fire', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-case-b' });
    sessionId = created.sessionId as string;

    await call('set_breakpoint', { sessionId, file: spelling1, line: 2, logMessage: 'A-line2' });
    await call('set_breakpoint', { sessionId, file: spelling1, line: 3, logMessage: 'B-line3' });

    const start = await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: false }
    });
    expect(start.success, JSON.stringify(start)).toBe(true);

    const finalState = await waitForState(sessionId, ['stopped', 'error']);
    expect(finalState).toBe('stopped');

    const output = await readConsoleOutput(sessionId);
    expect(output).toContain('A-line2');
    expect(output).toContain('B-line3');
  }, 60000);

  it('case (c-logpoints): live logpoints set under two spellings while paused at entry both print', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-case-c-logpoints' });
    sessionId = created.sessionId as string;

    await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: true }
    });
    expect(await waitForState(sessionId, ['paused'])).toBe('paused');

    const bp1 = await call('set_breakpoint', { sessionId, file: spelling1, line: 2, logMessage: 'A-line2' });
    const bp2 = await call('set_breakpoint', { sessionId, file: spelling2, line: 3, logMessage: 'B-line3' });
    expect(bp1.success, JSON.stringify(bp1)).toBe(true);
    expect(bp2.success, JSON.stringify(bp2)).toBe(true);

    await call('continue_execution', { sessionId });
    expect(await waitForState(sessionId, ['stopped', 'error'])).toBe('stopped');

    const output = await readConsoleOutput(sessionId);
    expect(output).toContain('A-line2');
    expect(output).toContain('B-line3');
  }, 60000);

  it('case (c-stops): live pausing breakpoints set under two spellings while paused at entry both stop', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-case-c-stops' });
    sessionId = created.sessionId as string;

    await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: true }
    });
    expect(await waitForState(sessionId, ['paused'])).toBe('paused');

    await call('set_breakpoint', { sessionId, file: spelling1, line: 2 });
    await call('set_breakpoint', { sessionId, file: spelling2, line: 3 });

    const stoppedLines: number[] = [];
    for (let i = 0; i < 3; i++) {
      await call('continue_execution', { sessionId });
      const st = await waitForState(sessionId, ['paused', 'stopped', 'error']);
      if (st !== 'paused') break;
      const stack = await call('get_stack_trace', { sessionId });
      const top = ((stack.stackFrames as Array<{ line?: number }>) ?? [])[0];
      if (typeof top?.line === 'number') stoppedLines.push(top.line);
    }
    expect(stoppedLines).toEqual([2, 3]);
  }, 60000);

  it('case (c-remove-by-id): removing one breakpoint by id keeps a sibling breakpoint stored under another spelling', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-remove-by-id' });
    sessionId = created.sessionId as string;

    await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: true }
    });
    expect(await waitForState(sessionId, ['paused'])).toBe('paused');

    const bp1 = await call('set_breakpoint', { sessionId, file: spelling1, line: 2 });
    const bp2 = await call('set_breakpoint', { sessionId, file: spelling2, line: 3 });
    expect(bp1.success).toBe(true);
    expect(bp2.success).toBe(true);

    const rem = await call('remove_breakpoint', { sessionId, breakpointId: bp1.breakpointId as string });
    expect(rem.success, JSON.stringify(rem)).toBe(true);

    await call('continue_execution', { sessionId });
    expect(await waitForState(sessionId, ['paused', 'stopped', 'error'])).toBe('paused');
    const stack = await call('get_stack_trace', { sessionId });
    const top = ((stack.stackFrames as Array<{ line?: number }>) ?? [])[0];
    expect(top?.line).toBe(3);
  }, 60000);

  it('file-scoped list_breakpoints returns both records under either spelling with original file fields preserved', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-list-scoped' });
    sessionId = created.sessionId as string;

    await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: true }
    });
    expect(await waitForState(sessionId, ['paused'])).toBe('paused');

    await call('set_breakpoint', { sessionId, file: spelling1, line: 2 });
    await call('set_breakpoint', { sessionId, file: spelling2, line: 3 });

    for (const filterFile of [spelling1, spelling2]) {
      const listed = await call('list_breakpoints', { sessionId, file: filterFile });
      const bps = (listed.breakpoints as Array<{ file: string; line: number; verified: boolean }>) ?? [];
      expect(listed.count, JSON.stringify(listed)).toBe(2);
      expect(bps.map((b) => ({ file: b.file, line: b.line, verified: b.verified }))).toEqual([
        { file: spelling1, line: 2, verified: true },
        { file: spelling2, line: 3, verified: true }
      ]);
    }
  }, 60000);

  it('case (d): live remove_breakpoint by file and line under spelling 2 removes a breakpoint set under spelling 1', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-case-d' });
    sessionId = created.sessionId as string;

    await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: true }
    });
    expect(await waitForState(sessionId, ['paused'])).toBe('paused');

    const bp1 = await call('set_breakpoint', { sessionId, file: spelling1, line: 2 });
    expect(bp1.success, JSON.stringify(bp1)).toBe(true);

    const rem = await call('remove_breakpoint', { sessionId, file: spelling2, line: 2 });
    expect(rem.success, JSON.stringify(rem)).toBe(true);

    const listed = await call('list_breakpoints', { sessionId });
    expect(listed.count).toBe(0);

    await call('continue_execution', { sessionId });
    expect(await waitForState(sessionId, ['paused', 'stopped', 'error'])).toBe('stopped');
  }, 60000);

  it('case (e): live clear_breakpoints scoped to spelling 2 clears a breakpoint set under spelling 1', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-case-e' });
    sessionId = created.sessionId as string;

    await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: true }
    });
    expect(await waitForState(sessionId, ['paused'])).toBe('paused');

    const bp1 = await call('set_breakpoint', { sessionId, file: spelling1, line: 2 });
    expect(bp1.success, JSON.stringify(bp1)).toBe(true);

    const clr = await call('clear_breakpoints', { sessionId, file: spelling2 });
    expect(clr.success, JSON.stringify(clr)).toBe(true);
    expect(clr.cleared).toBe(1);

    const listed = await call('list_breakpoints', { sessionId });
    expect(listed.count).toBe(0);

    await call('continue_execution', { sessionId });
    expect(await waitForState(sessionId, ['paused', 'stopped', 'error'])).toBe('stopped');
  }, 60000);

  it('handshake with uncollapsed .. spelling and clean spelling verifies both at entry and hits both stops', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-dotdot-handshake' });
    sessionId = created.sessionId as string;

    const bp1 = await call('set_breakpoint', { sessionId, file: dotDotSpelling, line: 2 });
    const bp2 = await call('set_breakpoint', { sessionId, file: spelling1, line: 3 });
    expect(bp1.success, JSON.stringify(bp1)).toBe(true);
    expect(bp2.success, JSON.stringify(bp2)).toBe(true);

    const start = await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: true }
    });
    expect(start.success, JSON.stringify(start)).toBe(true);
    expect(await waitForState(sessionId, ['paused'])).toBe('paused');

    const listed = await call('list_breakpoints', { sessionId });
    const bps = (listed.breakpoints as Array<{ line: number; verified: boolean }>) ?? [];
    expect(listed.count, JSON.stringify(listed)).toBe(2);
    expect(bps.every((b) => b.verified), JSON.stringify(listed)).toBe(true);

    const stoppedLines: number[] = [];
    for (let i = 0; i < 3; i++) {
      await call('continue_execution', { sessionId });
      const st = await waitForState(sessionId, ['paused', 'stopped', 'error']);
      if (st !== 'paused') break;
      const stack = await call('get_stack_trace', { sessionId });
      const top = ((stack.stackFrames as Array<{ line?: number }>) ?? [])[0];
      if (typeof top?.line === 'number') stoppedLines.push(top.line);
    }
    expect(stoppedLines).toEqual([2, 3]);
  }, 60000);

  it('restart_debugging re-applies breakpoints stored under two spellings so both fire again', async () => {
    const created = await call('create_debug_session', { language: 'javascript', name: 'js-1619-restart' });
    sessionId = created.sessionId as string;

    await call('set_breakpoint', { sessionId, file: spelling1, line: 2, logMessage: 'A-line2' });
    await call('set_breakpoint', { sessionId, file: spelling2, line: 3, logMessage: 'B-line3' });

    await call('start_debugging', {
      sessionId,
      scriptPath: spelling1,
      dapLaunchArgs: { stopOnEntry: false }
    });
    expect(await waitForState(sessionId, ['stopped', 'error'])).toBe('stopped');

    const restarted = await call('restart_debugging', { sessionId });
    expect(restarted.success, JSON.stringify(restarted)).toBe(true);
    expect(await waitForState(sessionId, ['stopped', 'error'])).toBe('stopped');

    const output = await readConsoleOutput(sessionId);
    expect(output).toContain('A-line2');
    expect(output).toContain('B-line3');
  }, 60000);
});
