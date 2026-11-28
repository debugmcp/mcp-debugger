/**
 * The 562-row live table and the counterexample corpus as real logpoints,
 * through the built server, on real debugpy (issues #1334, #1349).
 *
 * Every message is set as the caller wrote it, before the launch; the launch's
 * check decides what goes to debugpy. One launch per interpreter
 * (MCP_LOGPOINT_PYTHONS, see logpoint-interpreters.ts): the fixture is
 * generated with one function per logpoint, each with fresh locals, called in
 * order, and a marker logpoint after each call, so that each row's lines are
 * the ones between two markers.
 *
 * On any interpreter, with nothing recorded (the guarantee through the
 * server): what the adapter received for each row (`logMessageSent` in
 * list_breakpoints, or the message itself) is the wire the checker gives on
 * that same interpreter, asked directly; a rewrite is listed in the launch
 * answer with what was sent; a message that runs without assigning is not.
 *
 * And a local a corpus row's hit changed is one the check named in its
 * verdict (whether the change reaches the running function depends on the
 * interpreter and on how debugpy traces it, so that is not pinned).
 *
 * Where pins are recorded for the interpreter's minor version
 * (logpoint-pins.ts has the rule): the line each row logged. MCP_LOGPOINT_RECORD=1 records them
 * instead, with a second launch whose rows all go as written (the launch names
 * its interpreter, which the check does not check) for the as-written lines of
 * the rewritten corpus rows.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PYTHON_LOGPOINT_CHECKER } from '@debugmcp/shared';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { interpretersUnderTest, type InterpreterUnderTest } from './logpoint-interpreters.js';
import { DATA, hasPins, interpretersNamed, pinKeyOf, pinsSkipReason, recordingPins, sortedExpect, updateDataFile } from './logpoint-pins.js';

const runnable = interpretersUnderTest().filter((i) => i.version !== undefined);

interface LiveExpect { asWritten: string | null; sent?: string | null; assignedAsWritten?: Record<string, string>; assignedSent?: Record<string, string> }
interface Expectation { status: string; wire?: string; line?: string | null; assigns?: string[]; live?: LiveExpect }
interface Row { key?: string; id?: string; msg: string; expect: Record<string, Expectation> }

const table = (JSON.parse(fs.readFileSync(path.join(DATA, 'table.json'), 'utf8')) as { rows: Row[] }).rows;
const corpus = (JSON.parse(fs.readFileSync(path.join(DATA, 'corpus.json'), 'utf8')) as { rows: Row[] }).rows;

/** The 562-row table's locals (#1346's gen_fixture.py), the ones its lines were recorded with. */
const TABLE_HEADER = [
  'import datetime', 'import json', 'import os', 'import re', 'import time', '', '',
  'class Matrix:', '    def __getitem__(self, key):', '        return "M[%r]" % (key,)', '', '',
  'def _vals():',
  "    return ('café', 3.5, [10, 20, 30, 40], {'a:b': 'colon-key'}, 'old', 1, 2, 10, {'a': 8}, 2, 255,",
  "            datetime.datetime(2026, 11, 28, 13, 45, 7), re.match('(a)b', 'ab'), 'C', 'kk', 'vv', [('p', 1)],",
  "            Matrix(), len, True, 1, (lambda *aa: aa), object, 'é', 'L', 3, 5, 0, 7, 9, 8, 'jj', ['m'])",
  '', '', 'AFTER = {}', ''
];
const TABLE_LOCALS =
  '    x, total, items, d, entry, a, b, w, wd, prec, n, dt, match, case, k, v, pairs, matrix, fn, ready, ' +
  'i, f, obj, entrée, land, minor, literal, y, c, q, p, j, matches = _vals()';
/** The corpus's environment A (its live lines were recorded with these). */
const CORPUS_LOCALS =
  "    x, total, items, i, n, ch, w, y, step, a, b, entry, d, literal, entrée, s = 'café', 3.5, [10, 20, 30, 40], 3, 255, " +
  "'A', 8, 7, 0, 1, 2, 'old', {'a:b': 'colon-key', '}': 'brace', 'k': 1}, 5, 'é', 'str'";
const CORPUS_NAMES = 'x total items i n ch w y step a b entry d literal entrée s'.split(' ');
/** The locals whose change a corpus row records (the recorded run compared these three). */
const TRACKED: Record<string, string> = { step: '0', y: '7', x: "'café'" };
/** The marker logpoint's line text, after each case: what no case logs. */
const MARK = (k: number) => `@@logpoint-case ${k}@@`;

interface Case {
  key: string;
  row: Row;
  msg: string;
  line: number;
  corpus: boolean;
}

/** Whether a corpus row runs live on this key: as recorded for it, else where every recorded version ran it. */
function liveRow(row: Row, key: string): boolean {
  const recorded = Object.entries(row.expect).filter(([k]) => k !== key);
  return row.expect[key] !== undefined && !recordingPins
    ? Boolean(row.expect[key].live)
    : recorded.length > 0 && recorded.every(([, e]) => e.live !== undefined);
}

function fixtureFor(key: string, dir: string): { file: string; cases: Case[]; markLine: number } {
  const lines = [...TABLE_HEADER, 'def _mark(k):', '    return k', ''];
  const markLine = TABLE_HEADER.length + 2;
  const cases: Case[] = [];
  // One function per logpoint; the logpoint is on the function's last line before `return 0`
  // when `before` is set, else on `return 0` itself.
  const add = (caseKey: string, row: Row, body: string[], corpusRow: boolean, before?: string) => {
    lines.push(`def c${cases.length}():`, ...body);
    lines.push(before ?? '    return 0');
    cases.push({ key: caseKey, row, msg: row.msg, line: lines.length, corpus: corpusRow });
    if (before !== undefined) lines.push('    return 0');
    lines.push('');
  };
  for (const row of table) add(`table:${row.key}`, row, [TABLE_LOCALS], false);
  for (const row of corpus) {
    if (!liveRow(row, key)) continue;
    const caseKey = `corpus:${row.id}`;
    // The logpoint sits on the AFTER line: the hit runs first, so the line records what it changed.
    add(caseKey, row, [CORPUS_LOCALS], true, `    AFTER['${caseKey}'] = {${CORPUS_NAMES.map((n) => `'${n}': repr(${n})`).join(', ')}}`);
  }
  // The output buffer keeps the last 1,000 entries and every case logs a marker too: the program
  // waits after each chunk until the test has read it (it then writes go-<chunk> beside the file).
  lines.push(
    'def _wait(j):',
    "    go = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'go-%d' % j)",
    '    deadline = time.time() + 120',
    '    while not os.path.exists(go) and time.time() < deadline:',
    '        time.sleep(0.05)',
    '',
    '',
    "if __name__ == '__main__':",
    ...cases.flatMap((_, k) => [
      `    c${k}(); _mark(${k})`,
      ...((k + 1) % CHUNK === 0 && k + 1 < cases.length ? [`    _wait(${(k + 1) / CHUNK - 1})`] : [])
    ]),
    "    json.dump(AFTER, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'locals-after.json'), 'w', encoding='utf-8'), ensure_ascii=True)",
    // debugpy drops logpoint lines still queued at exit (#1265).
    '    time.sleep(1)', '');
  const file = path.join(dir, 'live_logpoints.py');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return { file, cases, markLine };
}

/** Cases per chunk: their lines, their markers and what the program writes to stderr (a warning per hit as written) stay inside the 1,000 entries the buffer keeps. */
const CHUNK = 100;

type OutputAnswer = ToolAnswer & { entries?: Array<{ category: string; output: string }>; hasMore?: boolean; nextSince?: number };
type ListAnswer = ToolAnswer & { breakpoints: Array<{ line: number; logMessage?: string; logMessageSent?: string; logMessageCheck?: string }> };
type LaunchAnswer = ToolAnswer & { data?: { logMessageChecks?: Array<{ line: number; logMessage: string; logMessageSent?: string; status: string }> } };

const normalize = (text: string): string => text.replace(/0x[0-9A-Fa-f]+/g, '0x…');

interface LiveRun {
  sent: Map<number, string | undefined>;
  checks: Map<number, { logMessageSent?: string; status: string }>;
  segments: string[][];
  after: Record<string, Record<string, string>>;
}

/** The checker's wire for each message, and the names it says the sent form assigns, on this interpreter, asked the way the server asks. */
async function checkerWires(interpreter: InterpreterUnderTest, messages: string[]): Promise<Array<{ wire: string; assigns: string[] }>> {
  const child = spawn(interpreter.command, [...PYTHON_LOGPOINT_CHECKER.args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.stderr.on('data', () => {});
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  for (const m of messages) child.stdin.write(JSON.stringify({ op: 'check', m }) + '\n');
  child.stdin.end();
  await closed;
  const answers = out.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { wire?: string; assigns?: string[] });
  expect(answers).toHaveLength(messages.length);
  return answers.map((answer, i) => ({ wire: answer.wire ?? messages[i], assigns: answer.assigns ?? [] }));
}

describe.skipIf(runnable.length === 0)('Python logpoints live through the server, row by row @requires-python', () => {
  let server: StdioClientHandle | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  /** One launch of the fixture: every logpoint set before it, as written; `dapLaunchArgs` as given. */
  async function liveRun(interpreter: InterpreterUnderTest, file: string, cases: Case[], markLine: number, dapLaunchArgs?: Record<string, unknown>): Promise<LiveRun> {
    server = await startStdioClient({ name: 'python-logpoint-live', env: { PYTHON_PATH: interpreter.command }, callTimeoutMs: 300_000 });
    await server.createSession('python', 'python-logpoint-live');
    const started0 = Date.now();
    for (const c of cases) {
      const set = await server.call<ToolAnswer & { logMessageSent?: string; logMessageCheck?: string }>('set_breakpoint', { file, line: c.line, logMessage: c.msg });
      expect(set.success, JSON.stringify(set)).toBe(true);
      // Before the launch nothing is checked: the answer adds nothing.
      expect(set.logMessageSent, c.key).toBeUndefined();
      expect(set.logMessageCheck, c.key).toBeUndefined();
    }
    await server.call('set_breakpoint', { file, line: markLine, logMessage: '@@logpoint-case {k}@@' });
    // A previous run's go files would let this one run ahead of what is read.
    for (const name of fs.readdirSync(path.dirname(file)).filter((entry) => /^go-\d+$/.test(entry))) {
      fs.rmSync(path.join(path.dirname(file), name));
    }
    const launch = await server.call<LaunchAnswer>('start_debugging', { scriptPath: file, ...(dapLaunchArgs ? { dapLaunchArgs } : {}) });
    expect(launch.success, JSON.stringify(launch).slice(0, 2000)).toBe(true);
    const entries: Array<{ category: string; output: string }> = [];
    let since = 0;
    const drain = async (): Promise<string> => {
      for (let page = 0; page < 50; page++) {
        const out = await server!.call<OutputAnswer>('get_output', { since, limit: 1000 });
        entries.push(...(out.entries ?? []));
        if (out.nextSince !== undefined) since = out.nextSince;
        if ((out.entries ?? []).length === 0 || out.hasMore !== true) break;
      }
      return entries.map((e) => e.output).join('');
    };
    for (let chunk = 0; (chunk + 1) * CHUNK < cases.length; chunk++) {
      const last = MARK((chunk + 1) * CHUNK - 1);
      const deadline = Date.now() + 120_000;
      while (!(await drain()).includes(last)) {
        expect(Date.now() < deadline, `chunk ${chunk} logged its last marker`).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      fs.writeFileSync(path.join(path.dirname(file), `go-${chunk}`), '');
    }
    const ended = await server.call('wait_for_stop', { timeout: 240_000 });
    expect(ended.state).toBe('stopped');
    await drain();
    const listed = await server.call<ListAnswer>('list_breakpoints');
    const after = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'locals-after.json'), 'utf8')) as Record<string, Record<string, string>>;
    const logged = entries.filter((e) => e.category === 'stdout').map((e) => e.output).join('').split(/\r?\n/);
    if (logged[logged.length - 1] === '') logged.pop();
    console.log(`[logpoint live] Python ${interpreter.version}: ${cases.length} logpoints, ${Math.round((Date.now() - started0) / 1000)} s from the first set to the last line`);
    // Each case's lines are the ones before its marker.
    const segments: string[][] = [];
    let current: string[] = [];
    for (const line of logged) {
      if (line === MARK(segments.length)) {
        segments.push(current);
        current = [];
      } else {
        current.push(line);
      }
    }
    expect(segments, `a marker for every case, in order (the log begins: ${JSON.stringify(logged.slice(0, 6))})`).toHaveLength(cases.length);
    expect(current, 'lines after the last case').toEqual([]);
    await server.close();
    server = undefined;
    return {
      sent: new Map(listed.breakpoints.map((bp) => [bp.line, bp.logMessageSent ?? bp.logMessage])),
      checks: new Map((launch.data?.logMessageChecks ?? []).map((note) => [note.line, note])),
      segments,
      after
    };
  }

  const changedLocals = (run: LiveRun, c: Case): Record<string, string> =>
    Object.fromEntries(Object.entries(run.after[c.key] ?? {}).filter(([k, v]) => TRACKED[k] !== undefined && TRACKED[k] !== v));

  it.each(runnable.map((i) => [`${i.version} (debugpy ${i.debugpy})`, i] as const))(
    'on Python %s: what was sent and, where pinned, what was logged, per row',
    async (_label, interpreter) => {
      const key = pinKeyOf(interpreter.version!);
      const skipPins = pinsSkipReason(interpreter.version!);
      if (interpretersNamed && !recordingPins) {
        expect(hasPins(key), `no pins recorded for Python ${key} (${interpreter.version}); record them with MCP_LOGPOINT_RECORD=1`).toBe(true);
      }
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-live-'));
      const { file, cases, markLine } = fixtureFor(key, scratch);
      const run = await liveRun(interpreter, file, cases, markLine);
      const verdicts = await checkerWires(interpreter, cases.map((c) => c.msg));
      const wires = verdicts.map((v) => v.wire);

      // The guarantee through the server: no recorded line needed.
      const mismatches: unknown[] = [];
      cases.forEach((c, index) => {
        const sent = run.sent.get(c.line);
        if (sent !== wires[index]) {
          mismatches.push({ key: c.key, problem: "sent is not the checker's wire", want: wires[index], got: sent });
        }
        const note = run.checks.get(c.line);
        if (wires[index] !== c.msg && note?.logMessageSent !== wires[index]) {
          mismatches.push({ key: c.key, problem: 'launch answer', want: wires[index], got: note });
        }
        if (wires[index] === c.msg && note !== undefined && note.status !== 'runs' && note.status !== 'fails' && note.status !== 'unchecked') {
          mismatches.push({ key: c.key, problem: 'launch answer lists what was not rewritten as a rewrite', got: note });
        }
        // A local the hit changed is one the check named. Whether a hit's assignment reaches the
        // running function is the interpreter's and debugpy's (3.13 always; 3.12 with debugpy 1.8.0,
        // not with 1.8.20), so that is not a pin; that the answer named it is the guarantee.
        if (c.corpus) {
          const unnamed = Object.keys(changedLocals(run, c)).filter((name) => !verdicts[index].assigns.includes(name));
          if (unnamed.length > 0) {
            mismatches.push({ key: c.key, problem: 'the hit assigned a local the check did not name', got: unnamed, assigns: verdicts[index].assigns });
          }
        }
      });
      expect(mismatches).toEqual([]);

      if (recordingPins) {
        // The as-written lines of what was rewritten: a launch that names its interpreter is not checked.
        const rewritten = cases.filter((c, index) => c.corpus && wires[index] !== c.msg);
        const asWritten = rewritten.length > 0
          ? await liveRun(interpreter, file, cases, markLine, { python: interpreter.executable ?? interpreter.command })
          : undefined;
        const joined = (lines: string[]): string | null => (lines.length === 0 ? null : lines.join('\n'));
        const byRow = new Map(cases.map((c, index) => [c.row, { c, index }]));
        // The corpus test records the verdicts first (MCP_LOGPOINT_RECORD=1, that file before this one).
        updateDataFile<{ rows: Row[] }>('table.json', (data) => data.rows.forEach((row) => {
          const found = byRow.get(table.find((t) => t.key === row.key)!);
          expect(row.expect[key], `the corpus test has not recorded Python ${key} yet`).toBeDefined();
          row.expect = sortedExpect({ ...row.expect, [key]: { ...row.expect[key], line: joined(run.segments[found!.index]) } });
        }));
        updateDataFile<{ rows: Row[] }>('corpus.json', (data) => data.rows.forEach((row) => {
          const found = byRow.get(corpus.find((r) => r.id === row.id)!);
          if (!found || row.expect[key] === undefined) return;
          const { c, index } = found;
          const assigned = changedLocals(run, c);
          const live: LiveExpect = wires[index] === c.msg
            ? { asWritten: joined(run.segments[index]), ...(Object.keys(assigned).length ? { assignedAsWritten: assigned } : {}) }
            : {
              asWritten: joined(asWritten!.segments[index]),
              sent: joined(run.segments[index]),
              ...(Object.keys(changedLocals(asWritten!, c)).length ? { assignedAsWritten: changedLocals(asWritten!, c) } : {}),
              ...(Object.keys(assigned).length ? { assignedSent: assigned } : {})
            };
          row.expect = sortedExpect({ ...row.expect, [key]: { ...row.expect[key], live } });
        }));
        return;
      }
      if (skipPins !== undefined) {
        console.log(`[logpoint live] Python ${interpreter.version}: ${skipPins}`);
        return;
      }

      // The pins: what was sent and what each row logged. (The recorded assignedAsWritten and
      // assignedSent say what the recording's debugpy did; they are not compared, see above.)
      const pinned: unknown[] = [];
      cases.forEach((c, index) => {
        const want = c.row.expect[key];
        const wantLines = c.corpus ? (want.wire !== undefined ? want.live!.sent : want.live!.asWritten) : want.line;
        const lines = wantLines === null || wantLines === undefined ? [] : wantLines.split('\n');
        if ((want.wire ?? c.msg) !== run.sent.get(c.line)) {
          pinned.push({ key: c.key, problem: 'sent', want: want.wire ?? c.msg, got: run.sent.get(c.line) });
        }
        if (JSON.stringify(run.segments[index].map(normalize)) !== JSON.stringify(lines.map(normalize))) {
          pinned.push({ key: c.key, problem: 'logged', want: lines, got: run.segments[index] });
        }
      });
      expect(pinned).toEqual([]);
    },
    900_000
  );
});
