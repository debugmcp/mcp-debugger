/**
 * What depends on a process's settings is not a property of the text (issues
 * #1334, #1349; the reviews of stage 1).
 *
 * The checker is a sibling of the program on the same interpreter binary, not
 * the program: what a process can set for itself, the program may have set
 * otherwise. Every setting CPython's compiler consults that a process can
 * change is relaxed in the checker (PYTHON_LOGPOINT_CHECKER_SOURCE lists them),
 * so what fails there fails in every process; what compiles there can still
 * fail in a program that made the compiler stricter, which the guide says.
 *
 * Per interpreter under test (MCP_LOGPOINT_PYTHONS, see logpoint-interpreters.ts):
 *
 * - live, through the built server and real debugpy, the review's four
 *   counterexamples, with the program moving the integer digit limit both
 *   ways: the checker's environment at 640 and the program lifting its own
 *   limit (a working message is neither rewritten nor said to fail), the
 *   program lowering its limit and turning warnings into errors (the message
 *   still "runs": the check is advisory that way);
 * - the checker on its own, started as the server starts it, against each
 *   setting a process can change: the digit limit, warnings as errors (with a
 *   module the checker imports that warns as it loads, too), a file in the
 *   working directory named like a module the compiler imports, an audit hook
 *   that raises on compile.
 *
 * And once, live: of five set_breakpoint calls at once against a checker made
 * to take 1.6 s an answer, none is held by its check past the 2 s a check has
 * (each answers a little after that, by the call's own round trip).
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { PYTHON_LOGPOINT_CHECKER } from '@debugmcp/shared';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { interpretersUnderTest, type InterpreterUnderTest } from './logpoint-interpreters.js';

const interpreters = interpretersUnderTest().filter((i) => i.version !== undefined);
const D = '1'.repeat(1000);

type Answer = ToolAnswer & Record<string, unknown> & {
  logMessageSent?: string;
  logMessageCheck?: string;
  data?: { logMessageChecks?: Array<{ line: number; logMessage: string; logMessageSent?: string; status: string; logMessageCheck: string }> };
};
type ListAnswer = ToolAnswer & { breakpoints: Array<{ line: number; logMessage?: string; logMessageSent?: string; logMessageCheck?: string }> };
type OutputAnswer = ToolAnswer & { entries?: Array<{ category: string; output: string }>; hasMore?: boolean; nextSince?: number };

/** A fixture whose lines are found by their marker comments. */
function fixture(lines: string[]): { source: string; line: (marker: string) => number } {
  return {
    source: lines.join('\n') + '\n',
    line: (marker) => {
      const index = lines.findIndex((text) => text.includes(`# ${marker}`));
      if (index < 0) throw new Error(`no line marked ${marker}`);
      return index + 1;
    }
  };
}

/** Rows 1 and 2: the program lifts the limit its environment (and the checker's) set to 640. */
const LIFTED = fixture([
  'import sys, time',
  '',
  'def row1():',
  '    x = 0',
  '    return x  # ROW1',
  '',
  'def row2():',
  '    x = 0',
  '    return x  # ROW2',
  '',
  'if __name__ == "__main__":',
  '    sys.set_int_max_str_digits(0)',
  '    row1()',
  '    row2()',
  '    time.sleep(1)  # debugpy drops logpoint lines still queued at exit (#1265)',
]);

/** Rows 3 and 4: the program makes its compiler stricter than the checker's around each hit. */
const STRICTER = fixture([
  'import sys, time, warnings',
  '',
  'def row3():',
  '    x = 0',
  '    return x  # ROW3',
  '',
  'def row4():',
  '    x = 0',
  '    return x  # ROW4',
  '',
  'if __name__ == "__main__":',
  '    sys.set_int_max_str_digits(640)',
  '    row3()',
  '    sys.set_int_max_str_digits(4300)',
  '    with warnings.catch_warnings():',
  '        warnings.simplefilter("error")',
  '        row4()',
  '    time.sleep(1)',
]);

async function readOutput(server: StdioClientHandle): Promise<string[]> {
  const entries: Array<{ category: string; output: string }> = [];
  let since = 0;
  for (let page = 0; page < 50; page++) {
    const out = await server.call<OutputAnswer>('get_output', { since, limit: 1000 });
    entries.push(...(out.entries ?? []));
    if ((out.entries ?? []).length === 0 || out.hasMore !== true) break;
    since = out.nextSince!;
  }
  return entries.filter((e) => e.category === 'stdout').map((e) => e.output).join('').split(/\r?\n/).filter(Boolean);
}

/**
 * Whether this interpreter has `unicodedata` compiled in. A built-in module is found before the
 * path is searched, so no file of that name can stand in for it there.
 */
function hasBuiltInUnicodedata(command: string): boolean {
  const run = spawnSync(command, ['-c', "import sys; print('unicodedata' in sys.builtin_module_names)"], { encoding: 'utf8', windowsHide: true });
  const answer = (run.stdout ?? '').trim();
  if (run.status !== 0 || (answer !== 'True' && answer !== 'False')) {
    throw new Error(`could not ask ${command} whether unicodedata is built in (status ${run.status}): ${(run.stderr ?? '').slice(-500)}`);
  }
  return answer === 'True';
}

/** One question to the checker, started the way the server starts it, in the given environment and directory. */
async function askChecker(command: string, messages: string[], options: { env?: Record<string, string>; cwd?: string }): Promise<Array<Record<string, unknown>>> {
  const child = spawn(command, [...PYTHON_LOGPOINT_CHECKER.args], {
    cwd: options.cwd,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...(options.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
  for (const m of messages) child.stdin.write(JSON.stringify({ op: 'check', m }) + '\n');
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 60_000);
  await exited;
  clearTimeout(timer);
  const answers = out.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(answers, err.slice(-2000)).toHaveLength(messages.length);
  return answers.map(({ python: _p, debugpy: _d, ...verdict }) => verdict);
}

describe.skipIf(interpreters.length === 0)('Python logpoints: a process setting is never a verdict on the text @requires-python', () => {
  let server: StdioClientHandle | undefined;
  let scratch: string | undefined;
  const started: ChildProcess[] = [];

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const child of started.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  async function launch(interpreter: InterpreterUnderTest, name: string, source: string, logpoints: Array<{ line: number; logMessage: string }>, env: Record<string, string> = {}) {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-settings-'));
    const file = path.join(scratch, `${name.replace(/[^a-z0-9]+/gi, '_')}.py`);
    fs.writeFileSync(file, source, 'utf8');
    server = await startStdioClient({ name, env: { PYTHON_PATH: interpreter.command, ...env }, callTimeoutMs: 120_000 });
    await server.createSession('python', name);
    for (const lp of logpoints) {
      const set = await server.call<Answer>('set_breakpoint', { file, ...lp });
      expect(set.success, JSON.stringify(set)).toBe(true);
    }
    const launched = await server.call<Answer>('start_debugging', { scriptPath: file });
    expect(launched.success, JSON.stringify(launched).slice(0, 2000)).toBe(true);
    if (launched.state !== 'stopped') {
      const ended = await server.call('wait_for_stop', { timeout: 60_000 });
      expect(ended.state).toBe('stopped');
    }
    const listed = await server.call<ListAnswer>('list_breakpoints');
    return { launched, listed, lines: await readOutput(server) };
  }

  describe.each(interpreters.map((i) => [`${i.version} (debugpy ${i.debugpy})`, i] as const))('on Python %s', (_label, interpreter) => {
    it("rows 1 and 2, live: the checker's limit at 640, the program's lifted: a working message is sent as written and logs its value", async () => {
      const { launched, listed, lines } = await launch(interpreter, 'logpoint-settings-lifted', LIFTED.source, [
        { line: LIFTED.line('ROW1'), logMessage: `{x:=${D}}` },
        { line: LIFTED.line('ROW2'), logMessage: `{${D}}` }
      ], { PYTHONINTMAXSTRDIGITS: '640' });
      for (const bp of listed.breakpoints) {
        expect(bp.logMessageSent, `line ${bp.line}`).toBeUndefined();
      }
      // Row 1 assigns (its note says so); neither is rewritten or said to fail.
      for (const note of launched.data?.logMessageChecks ?? []) {
        expect(note.status, JSON.stringify(note).slice(0, 500)).toBe('runs');
        expect(note.logMessageSent).toBeUndefined();
      }
      expect(lines).toEqual([D, D]);
    }, 180_000);

    it('rows 3 and 4, live: a program that lowered its limit or turned warnings into errors fails where the check said it runs (advisory)', async () => {
      const { launched, listed, lines } = await launch(interpreter, 'logpoint-settings-stricter', STRICTER.source, [
        { line: STRICTER.line('ROW3'), logMessage: `{${D}}` },
        { line: STRICTER.line('ROW4'), logMessage: '{1 is 1}' }
      ]);
      for (const bp of listed.breakpoints) {
        expect(bp.logMessageSent, `line ${bp.line}`).toBeUndefined();
        expect(bp.logMessageCheck, `line ${bp.line}`).toBeUndefined();
      }
      expect(launched.data?.logMessageChecks).toBeUndefined();
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^Exceeds the limit \(640 digits\) for integer string conversion/);
      expect(lines[1]).toMatch(/^"is" with /);
    }, 180_000);

    it('the checker relaxes every setting a process can change, and declines what it cannot', async () => {
      const BS = '\\';
      // The digit limit, set to 640 in the checker's environment.
      expect(await askChecker(interpreter.command, [`{x:=${D}}`, `{${D}}`, `{x!r} {${D}}`], { env: { PYTHONINTMAXSTRDIGITS: '640' } })).toEqual([
        expect.objectContaining({ status: 'runs', assigns: ['x'] }),
        { status: 'runs' },
        expect.objectContaining({ status: 'rewritten', wire: `{f'{x!r}'} {${D}}` })
      ]);
      // Warnings as errors in the checker's environment.
      expect(await askChecker(interpreter.command, ['{1 is 1}', `{'${BS}d'}`, '{x!r} {1 is 1}'], { env: { PYTHONWARNINGS: 'error' } })).toEqual([
        { status: 'runs' },
        { status: 'runs' },
        expect.objectContaining({ status: 'rewritten', wire: "{f'{x!r}'} {1 is 1}" })
      ]);
      // A stream encoding in the checker's environment: PYTHONIOENCODING outranks -X utf8 for the
      // standard streams, and the protocol is ASCII bytes whatever it says.
      expect(await askChecker(interpreter.command, ['{x!r}'], { env: { PYTHONIOENCODING: 'utf-16' } })).toEqual([
        expect.objectContaining({ status: 'rewritten', wire: "{f'{x!r}'}" })
      ]);
      // A unicodedata.py in the working directory (the program's), which would make a named escape a
      // SyntaxError and a non-ASCII name an ImportError if the compiler imported it.
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-settings-'));
      fs.writeFileSync(path.join(scratch, 'unicodedata.py'), 'raise ImportError("shadowed")\n', 'utf8');
      expect(await askChecker(interpreter.command, [`{"${BS}N{BULLET}"}`, `{x!r} {"${BS}N{BULLET}"}`, '{entrée}'], { cwd: scratch })).toEqual([
        { status: 'runs' },
        expect.objectContaining({ status: 'rewritten', wire: `{f'{x!r}'} {"${BS}N{BULLET}"}` }),
        { status: 'runs' }
      ]);
      // An audit hook that raises SyntaxError on the compile of anything naming HOOKED: not the text's.
      const hooks = path.join(scratch, 'hooks');
      fs.mkdirSync(hooks);
      fs.writeFileSync(path.join(hooks, 'sitecustomize.py'), [
        'import sys',
        'def _hook(event, args):',
        '    if event == "compile" and args and "HOOKED" in str(args[0]):',
        '        raise SyntaxError("raised by a hook")',
        'sys.addaudithook(_hook)',
        ''
      ].join('\n'), 'utf8');
      const hooked = await askChecker(interpreter.command, ['{HOOKED}', '{x}'], { env: { PYTHONPATH: hooks } });
      expect(hooked[0]).toEqual({ status: 'unchecked', cause: 'something in this process raised SyntaxError while compiling (an audit hook?)' });
      expect(hooked[1]).toEqual({ status: 'runs' });
      // A process where unicodedata cannot be imported at all: no verdict from it. (debugpy's own
      // import needs it too, through the idna codec, so that is what declines first.)
      const blocked = path.join(scratch, 'blocked');
      fs.mkdirSync(blocked);
      fs.writeFileSync(path.join(blocked, 'sitecustomize.py'), 'import sys\nsys.modules["unicodedata"] = None\n', 'utf8');
      expect(await askChecker(interpreter.command, ['{x!r}'], { env: { PYTHONPATH: blocked } })).toEqual([
        { status: 'unchecked', cause: expect.stringMatching(/unicodedata|idna/) }
      ]);
      // A unicodedata on the path that imports (debugpy's idna codec is content) but has no name
      // table: a named escape would be a SyntaxError of this process's making. The checker finds out
      // at its start (it compiles one) and declines every message, rather than judging any. That
      // needs an interpreter that loads unicodedata from a file, which the test asks first.
      const partial = path.join(scratch, 'partial');
      fs.mkdirSync(partial);
      fs.writeFileSync(path.join(partial, 'unicodedata.py'), [
        'import importlib.machinery, importlib.util, os, sys',
        'here = os.path.dirname(os.path.abspath(__file__))',
        'path = [p for p in sys.path if os.path.abspath(p or ".") != here]',
        'spec = importlib.machinery.PathFinder.find_spec("unicodedata", path) or importlib.machinery.BuiltinImporter.find_spec("unicodedata")',
        'real = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(real)',
        'globals().update({k: getattr(real, k) for k in dir(real) if not k.startswith("__") and k != "_ucnhash_CAPI"})',
        ''
      ].join('\n'), 'utf8');
      const shadowed = await askChecker(interpreter.command, ['{x!r}', `{"${BS}N{BULLET}"}`], { env: { PYTHONPATH: partial } });
      const builtIn = hasBuiltInUnicodedata(interpreter.command);
      if (builtIn) {
        // Compiled into this interpreter (Ubuntu 24.04's own Python 3.12): the import never searches the path,
        // the file is not loaded, and the checker answers as it does without it.
        console.log(`[logpoint settings] Python ${interpreter.version}: unicodedata is built in, so a file of that name on the path is not loaded`);
        expect(shadowed).toEqual([
          expect.objectContaining({ status: 'rewritten', wire: "{f'{x!r}'}" }),
          { status: 'runs' }
        ]);
      } else {
        expect(shadowed).toEqual([
          { status: 'unchecked', cause: "the compiler's unicodedata module could not be loaded here (SyntaxError)" },
          { status: 'unchecked', cause: "the compiler's unicodedata module could not be loaded here (SyntaxError)" }
        ]);
      }
      // Warnings as errors and a module the checker imports after it starts that warns as it loads
      // (here a unicodedata on the path that warns, then gives the real one): the checker ignores
      // warnings before those imports, so it starts and answers as usual. Where unicodedata is built
      // in, the file is never loaded and this asks nothing more than the case without it.
      const warns = path.join(scratch, 'warns');
      fs.mkdirSync(warns);
      fs.writeFileSync(path.join(warns, 'unicodedata.py'), [
        'import importlib.machinery, importlib.util, os, sys, warnings',
        'warnings.warn("a module that warns as it loads", DeprecationWarning)',
        'here = os.path.dirname(os.path.abspath(__file__))',
        'path = [p for p in sys.path if os.path.abspath(p or ".") != here]',
        'spec = importlib.machinery.PathFinder.find_spec("unicodedata", path)',
        'real = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(real)',
        'sys.modules[__name__] = real',
        ''
      ].join('\n'), 'utf8');
      const warned = await askChecker(interpreter.command, ['{x!r}', `{"${BS}N{BULLET}"}`], { env: { PYTHONPATH: warns, PYTHONWARNINGS: 'error' } });
      if (builtIn) {
        console.log(`[logpoint settings] Python ${interpreter.version}: unicodedata is built in, so a module of that name that warns as it loads is not loaded`);
      }
      expect(warned).toEqual([
        expect.objectContaining({ status: 'rewritten', wire: "{f'{x!r}'}" }),
        { status: 'runs' }
      ]);
    }, 180_000);
  });

  it.skipIf(interpreters.length === 0)('bounds a live set_breakpoint by its check: of five at once against a checker taking 1.6 s an answer, none is held past the 2 s a check has', async () => {
    const interpreter = interpreters[0];
    const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-slow-'));
    try {
      // Only the checker is slowed: its command line carries its own docstring.
      fs.writeFileSync(path.join(hooks, 'sitecustomize.py'), [
        'import sys',
        'if "logpoint checker for debugpy" in " ".join(getattr(sys, "orig_argv", [])):',
        '    import json, time',
        '    _loads = json.loads',
        '    def _slow(s, *a, **k):',
        '        time.sleep(1.6)',
        '        return _loads(s, *a, **k)',
        '    json.loads = _slow',
        ''
      ].join('\n'), 'utf8');
      const SLOW = fixture([
        'import time',
        '',
        'def main():',
        '    x = "café"',
        '    y = 0  # PAUSE',
        '    y += 1  # LP1',
        '    y += 1  # LP2',
        '    y += 1  # LP3',
        '    y += 1  # LP4',
        '    y += 1  # LP5',
        '    y += 1  # WARM',
        '    return y',
        '',
        'if __name__ == "__main__":',
        '    main()',
        '    time.sleep(0.5)',
      ]);
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-settings-'));
      const file = path.join(scratch, 'slow_checker.py');
      fs.writeFileSync(file, SLOW.source, 'utf8');
      server = await startStdioClient({ name: 'logpoint-settings-slow', env: { PYTHON_PATH: interpreter.command, PYTHONPATH: hooks }, callTimeoutMs: 120_000 });
      await server.createSession('python', 'logpoint-settings-slow');
      // The launch's check starts the checker (its first answer has 5 s); the later checks have 2 s each.
      await server.call('set_breakpoint', { file, line: SLOW.line('WARM'), logMessage: 'warm={x}' });
      await server.call('set_breakpoint', { file, line: SLOW.line('PAUSE') });
      const launched = await server.call<Answer>('start_debugging', { scriptPath: file });
      expect(launched.success, JSON.stringify(launched).slice(0, 2000)).toBe(true);
      if (launched.state !== 'paused') {
        const stopped = await server.call('wait_for_stop', { timeout: 60_000 });
        expect(stopped.state).toBe('paused');
      }
      const t0 = Date.now();
      const answers = await Promise.all(['LP1', 'LP2', 'LP3', 'LP4', 'LP5'].map(async (marker) => {
        const answer = await server!.call<Answer>('set_breakpoint', { file, line: SLOW.line(marker), logMessage: `${marker}={x}` });
        return { answer, ms: Date.now() - t0 };
      }));
      console.log(`[logpoint settings] five set_breakpoint at once against a 1.6 s checker answered after ${answers.map((a) => a.ms).join(', ')} ms`);
      for (const { answer, ms } of answers) {
        expect(answer.success, JSON.stringify(answer)).toBe(true);
        // The 2 s check plus the call's own work (a setBreakpoints round trip while paused).
        expect(ms).toBeLessThan(2000 + 1500);
        expect(answer.logMessageSent).toBeUndefined();
      }
      const notChecked = answers.filter(({ answer }) => answer.logMessageCheck === 'Not checked (the checker did not answer within 2000 ms of the check); sent as written.');
      expect(notChecked.length).toBeGreaterThanOrEqual(3);
      await server.call('continue_execution');
      const ended = await server.call('wait_for_stop', { timeout: 60_000 });
      expect(ended.state).toBe('stopped');
    } finally {
      fs.rmSync(hooks, { recursive: true, force: true });
    }
  }, 240_000);
});
