/**
 * The pytest preset end to end (issue #985 M1): `start_debugging { scriptPath:
 * <test file>, testRunner: "pytest", testTarget }` runs the test under a real
 * debugpy and pytest, and the launch answer is the autopsy — paused at the
 * failing assert with the exception, frames and locals — while a passing
 * test runs to completion. The matrix behind these cases is measured in
 * docs/python/spike-notes-pytest.md; the fixture project is
 * tests/fixtures/python/pytest-project.
 *
 * Two answer shapes land the autopsy (issue #1006): when pytest reaches the
 * assert inside the 1 s launch hold, `start_debugging` answers paused with
 * `snapshot.exception`; when pytest's start-up outlasts the hold (measured
 * 551–963 ms on an idle Windows box, over 1 s under load), the launch answers
 * `pending` and the `wait_for_stop` that lands it carries the stop record
 * (`lastStop`) instead — its snapshot omits the exception on purpose (#982).
 * `landed()` and `exceptionOf()` read whichever came.
 *
 * Needs pytest importable by the Python the server picks (CI installs
 * requirements/pytest.txt); skipped otherwise.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'url';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { ensurePythonOnPath } from './env-utils.js';

const currentDirName = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(currentDirName, '../../../fixtures/python/pytest-project');
const testFile = path.join(projectDir, 'tests', 'test_billing.py');
const ASSERT_LINE = 16; // `assert remaining == expected` in test_assert_fails

/**
 * Which of pydevd's two exception implementations the Python the server will
 * pick runs — frame tracing, or `sys.monitoring` — or null when none has
 * pytest and debugpy. One measured shape differs between them (see the
 * pytest.raises case). The implementation is debugpy's choice, not Python's:
 * `sys.monitoring` needs Python 3.12+ AND the pydevd vendored since debugpy
 * 1.8.6 (`PYDEVD_USE_SYS_MONITORING` in `_pydevd_bundle.pydevd_constants`, which
 * also honours the env override of the same name); an older debugpy, such as
 * Ubuntu 24.04's packaged 1.8.0, traces frames on 3.12 too. So the probe asks
 * pydevd itself rather than reading the version.
 */
type PydevdExceptionPath = 'frame-tracing' | 'sys.monitoring';

const PYDEVD_PROBE = [
  'import sys, pytest, debugpy',
  'import debugpy._vendored.force_pydevd',
  'try:',
  '    from _pydevd_bundle.pydevd_constants import PYDEVD_USE_SYS_MONITORING as m',
  'except ImportError:',
  '    m = False',
  'print(int(bool(m)))'
].join('\n');

function pydevdExceptionPath(): PydevdExceptionPath | null {
  const env: Record<string, string> = { PYDEVD_DISABLE_FILE_VALIDATION: '1' };
  for (const key in process.env) {
    if (process.env[key] !== undefined) env[key] = process.env[key] as string;
  }
  ensurePythonOnPath(env);
  for (const python of [process.env.PYTHON_PATH, 'python', 'python3'].filter((p): p is string => Boolean(p))) {
    try {
      const probe = spawnSync(python, ['-c', PYDEVD_PROBE], {
        env, timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
      });
      const verdict = String(probe.stdout).trim();
      if (probe.status === 0 && (verdict === '0' || verdict === '1')) {
        return verdict === '1' ? 'sys.monitoring' : 'frame-tracing';
      }
    } catch {
      // try the next spelling
    }
  }
  return null;
}

const exceptionPath = pydevdExceptionPath();

let client: Client | null = null;

async function startTestServer(): Promise<void> {
  const serverScriptPath = path.resolve(currentDirName, '../../../../dist/index.js');
  client = new Client({ name: 'mcp-test-client', version: '0.1.0' }, { capabilities: {} });
  const env: Record<string, string> = {};
  for (const key in process.env) {
    if (process.env[key] !== undefined) env[key] = process.env[key] as string;
  }
  ensurePythonOnPath(env);
  const logFilePath = path.resolve(currentDirName, '../../pytest_preset_test_server.log');
  try {
    if (fs.existsSync(logFilePath)) fs.unlinkSync(logFilePath);
  } catch { /* best effort */ }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverScriptPath, '--log-level', 'debug', '--log-file', logFilePath],
    env
  });
  await client.connect(transport);
}

async function stopTestServer(): Promise<void> {
  if (client) {
    try { await client.close(); } catch { /* best effort */ }
  }
  client = null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const parseToolResult = (raw: any): any => {
  if (!raw?.content?.[0] || raw.content[0].type !== 'text') {
    throw new Error(`Invalid tool result: ${JSON.stringify(raw)}`);
  }
  return JSON.parse(raw.content[0].text);
};

async function call(name: string, args: Record<string, unknown>) {
  if (!client) throw new Error('MCP client not initialized');
  return parseToolResult(await client.callTool({ name, arguments: args }));
}

/** The launch answer, landed: a `running` answer is waited out (the hold is short, pytest's start-up is not). */
async function landed(sessionId: string, answer: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (answer.state !== 'running') return answer;
  const waited = await call('wait_for_stop', { sessionId, timeout: 30000 });
  expect(waited.success, JSON.stringify(waited)).toBe(true);
  return waited;
}

/**
 * The exit code wherever the answer carries it: a launch that ends within its
 * hold answers `stopped` with `data.exitCode` (fast machines), a wait_for_stop
 * answer carries `exitCode` at the top level.
 */
const exitCodeOf = (answer: Record<string, unknown>): unknown =>
  answer.exitCode ?? (answer.data as { exitCode?: unknown } | undefined)?.exitCode;

interface StopRecord {
  text?: string;
  description?: string;
  exceptionInfo?: { exceptionId?: string; description?: string; details?: { typeName?: string; message?: string } };
}

/**
 * The exception wherever the landed answer carries it (issue #1006): a launch
 * answer's `snapshot.exception` (the hold caught the stop), else the
 * wait_for_stop answer's `lastStop` — the merged `exceptionInfo` when debugpy's
 * enrichment had landed, else the stopped event's own pair (`text` is the type,
 * `description` the message). pydevd appends "(note: full exception trace is
 * shown but execution is paused at: …)" to the type name it reports; the core
 * strips it when it stores the record (issue #1047), so both paths must name
 * the bare class — read as-is here, nothing stripped.
 */
function exceptionOf(answer: Record<string, unknown>): { type?: string; message?: string } {
  const snapshot = answer.snapshot as { exception?: { type?: string; message?: string } } | undefined;
  if (snapshot?.exception) return snapshot.exception;
  const stop = answer.lastStop as StopRecord | undefined;
  const info = stop?.exceptionInfo;
  return {
    type: info?.details?.typeName ?? info?.exceptionId ?? stop?.text,
    message: info?.details?.message ?? info?.description ?? stop?.description
  };
}

async function withSession<T>(name: string, body: (sessionId: string) => Promise<T>): Promise<T> {
  const created = await call('create_debug_session', { language: 'python', name });
  expect(created.success).toBe(true);
  const sessionId = created.sessionId as string;
  try {
    return await body(sessionId);
  } finally {
    await call('close_debug_session', { sessionId });
  }
}

const preset = (testTarget: string, extra: Record<string, unknown> = {}) => ({
  scriptPath: testFile,
  testRunner: 'pytest',
  testTarget,
  ...extra
});

describe.skipIf(exceptionPath === null)('pytest preset (issue #985 M1) @requires-python', () => {
  beforeAll(async () => {
    await startTestServer();
  }, 30000);

  afterAll(async () => {
    await stopTestServer();
  });

  it('answers a failing assert as the autopsy: paused in the test frame with the exception, frames and locals', async () => {
    await withSession('pytest-assert', async (sessionId) => {
      const started = await call('start_debugging', { sessionId, ...preset('test_assert_fails') });
      expect(started.success, JSON.stringify(started)).toBe(true);
      expect(started.warning).toMatch(/testRunner: pytest/);
      expect(started.warning).toMatch(/python -m pytest/);
      expect(started.warning).toContain('pytest.ini');

      const answer = await landed(sessionId, started);
      expect(answer.state, JSON.stringify(answer)).toBe('paused');
      const snapshot = answer.snapshot as { frames: Array<{ file: string; line: number; name: string }>; locals?: Record<string, string> };
      // Either shape names the exception bare: the snapshot and the stored record both come through the policy's lens (#1047).
      const exception = exceptionOf(answer);
      expect(exception.type, JSON.stringify(answer)).toBe('AssertionError');
      expect(exception.message).toContain('20.0 == 21.0');
      expect(snapshot.frames[0].file.replace(/\\/g, '/')).toContain('pytest-project/tests/test_billing.py');
      expect(snapshot.frames[0].line).toBe(ASSERT_LINE);
      expect(snapshot.locals?.remaining).toBe('20.0');
      expect(snapshot.locals?.expected).toBe('21.0');

      const listed = await call('list_debug_sessions', {});
      const session = (listed.sessions as Array<{ id: string; lastStop?: { reason: string } }>).find(s => s.id === sessionId);
      expect(session?.lastStop?.reason).toBe('exception');

      // The run ends with pytest's exit code once the stop is released.
      await call('continue_execution', { sessionId });
      const ended = await call('wait_for_stop', { sessionId, timeout: 30000 });
      expect(['stopped', 'terminated']).toContain(ended.state);
      expect(ended.exitCode).toBe(1);

      // restart_debugging replays the preset: the same assert pauses again.
      const restarted = await landed(sessionId, await call('restart_debugging', { sessionId }));
      expect(restarted.state, JSON.stringify(restarted)).toBe('paused');
      expect(exceptionOf(restarted).type, JSON.stringify(restarted)).toBe('AssertionError');
    });
  }, 120000);

  // Issue #1143: pydevd lists the frames the exception has left above the
  // frame execution is paused in, and marks that one by appending
  // " (Current frame)" to its name. A frame's name is the function's name:
  // the marker comes off, the frames above it carry `unwound: true`, and the
  // answer says in a sentence where the exception was raised and where
  // execution is paused.
  it('names frames by their functions, flags the ones the exception has left, and says where execution is paused', async () => {
    type Frame = { name: string; file: string; line: number; unwound?: boolean };
    await withSession('pytest-helper-frames', async (sessionId) => {
      const answer = await landed(sessionId, await call('start_debugging', { sessionId, ...preset('test_assert_in_helper') }));
      expect(answer.state, JSON.stringify(answer)).toBe('paused');

      const snapshot = answer.snapshot as { frames: Frame[] };
      expect(snapshot.frames.map((f) => [f.name, f.unwound])).toEqual([
        ['check_positive', true],
        ['test_assert_in_helper', undefined]
      ]);
      expect(answer.note, JSON.stringify(answer)).toMatch(
        /^The exception was raised in 'check_positive', which has already unwound: its variables are readable\. Execution is paused in 'test_assert_in_helper' \(test_billing\.py:\d+\); a step continues from there\.$/
      );

      const stack = await call('get_stack_trace', { sessionId });
      const frames = stack.stackFrames as Frame[];
      expect(frames.slice(0, 2).map((f) => [f.name, f.unwound])).toEqual([
        ['check_positive', true],
        ['test_assert_in_helper', undefined]
      ]);
      expect(JSON.stringify(frames)).not.toContain('(Current frame)');
      expect(stack.note).toBe(answer.note);

      // The traceback text in the stop record loses the marker too (issue #1296).
      // exceptionInfo merges after the stop, so wait for it, bounded.
      type Row = { id: string; lastStop?: { exceptionInfo?: { details?: { stackTrace?: string } } } };
      let trace: string | undefined;
      for (let attempt = 0; attempt < 50 && trace === undefined; attempt++) {
        const listed = await call('list_debug_sessions', {});
        trace = (listed.sessions as Row[]).find(s => s.id === sessionId)?.lastStop?.exceptionInfo?.details?.stackTrace;
        if (trace === undefined) await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(trace, 'exceptionInfo.details.stackTrace never arrived in list_debug_sessions').toBeTypeOf('string');
      const testFrameLine = trace!.split('\n').find(l => l.startsWith('  File "') && l.includes(', in test_assert_in_helper'));
      expect(testFrameLine, trace).toMatch(/^ {2}File ".*test_billing\.py", line 20, in test_assert_in_helper$/);

      // The raise site's variables are what locals read, and the answer says whose they are.
      const locals = await call('get_local_variables', { sessionId });
      expect((locals.frame as Frame | undefined)?.name).toBe('check_positive');
      expect((locals.frame as Frame | undefined)?.unwound).toBe(true);
    });

    // A stop whose frame 0 is live carries no flag and no such note.
    await withSession('pytest-body-frames', async (sessionId) => {
      const answer = await landed(sessionId, await call('start_debugging', { sessionId, ...preset('test_assert_fails') }));
      const snapshot = answer.snapshot as { frames: Frame[] };
      expect(snapshot.frames[0].name).toBe('test_assert_fails');
      expect(snapshot.frames[0]).not.toHaveProperty('unwound');
      expect(String(answer.note ?? '')).not.toContain('already unwound');
    });
  }, 180000);

  it('runs a passing test to completion with exit code 0', async () => {
    await withSession('pytest-passes', async (sessionId) => {
      const started = await call('start_debugging', { sessionId, ...preset('test_passes') });
      expect(started.success, JSON.stringify(started)).toBe(true);
      const answer = await landed(sessionId, started);
      expect(['stopped', 'terminated']).toContain(answer.state);
      expect(exitCodeOf(answer), JSON.stringify(answer)).toBe(0);
    });
  }, 90000);

  // Measured on both of pydevd's implementations (docs/python/spike-notes-pytest.md):
  // `sys.monitoring` (3.12+ on debugpy 1.8.6 or later) only sees the exception
  // unwind out of the test frame, which a handled `pytest.raises` never does;
  // frame tracing (≤3.11, or an older debugpy on any Python) decides at the
  // raise and does not count the `with` handler as a catch, so the expected
  // exception pauses once and the test then passes.
  it('handles an exception pytest.raises expects: no stop under sys.monitoring, one stop then a pass under frame tracing', async () => {
    await withSession('pytest-raises', async (sessionId) => {
      const started = await call('start_debugging', { sessionId, ...preset('test_raises_around_helper') });
      expect(started.success, JSON.stringify(started)).toBe(true);
      let answer = await landed(sessionId, started);
      if (exceptionPath === 'frame-tracing') {
        expect(answer.state, JSON.stringify(answer)).toBe('paused');
        expect(exceptionOf(answer).type, JSON.stringify(answer)).toBe('KeyError');
        await call('continue_execution', { sessionId });
        answer = await call('wait_for_stop', { sessionId, timeout: 30000 });
      }
      expect(['stopped', 'terminated']).toContain(answer.state);
      expect(exitCodeOf(answer), JSON.stringify(answer)).toBe(0);
    });
  }, 90000);

  it("lets a failing test run to its exit under breakOnExceptions 'none'", async () => {
    await withSession('pytest-none', async (sessionId) => {
      const started = await call('start_debugging', { sessionId, ...preset('test_assert_fails', { breakOnExceptions: 'none' }) });
      expect(started.success, JSON.stringify(started)).toBe(true);
      const answer = await landed(sessionId, started);
      expect(['stopped', 'terminated']).toContain(answer.state);
      expect(exitCodeOf(answer), JSON.stringify(answer)).toBe(1);
    });
  }, 90000);

  it('refuses a runner Python has no preset for, by name, leaving the session untouched', async () => {
    await withSession('pytest-jest', async (sessionId) => {
      const refused = await call('start_debugging', { sessionId, scriptPath: testFile, testRunner: 'jest' });
      expect(refused.success).toBe(false);
      expect(refused.message).toContain("'jest'");
      expect(refused.message).toContain('pytest');
      const listed = await call('list_debug_sessions', {});
      const session = (listed.sessions as Array<{ id: string; state: string }>).find(s => s.id === sessionId);
      expect(session?.state).toBe('created');
    });
  }, 30000);

  it('describes the preset in a dry run: the module target and the expansion, nothing started', async () => {
    await withSession('pytest-dry-run', async (sessionId) => {
      const dry = await call('start_debugging', { sessionId, ...preset('test_assert_fails', { dryRunSpawn: true }) });
      expect(dry.success, JSON.stringify(dry)).toBe(true);
      expect(dry.state).toBe('created');
      expect(dry.data.dryRun).toBe(true);
      expect(dry.data.script).toBe('module: pytest');
      expect(dry.warning).toMatch(/testRunner: pytest/);
      expect(dry.warning).toContain('test_billing.py::test_assert_fails');
    });
  }, 60000);
});
