/**
 * The 562-row live table and the counterexample corpus as real logpoints,
 * through the built server, on real debugpy (issues #1334, #1349).
 *
 * Every message is set as the caller wrote it, before the launch; the launch's
 * check decides what goes to debugpy. The rows go in launches of PER_LAUNCH
 * logpoints, one fixture file each (MCP_LOGPOINT_PYTHONS, see
 * logpoint-interpreters.ts, names the interpreters): one function per
 * logpoint, each with fresh locals, called in order, and a marker logpoint
 * after each call, so that each row's lines are the ones between two markers.
 *
 * On any interpreter, with nothing recorded (the guarantee through the
 * server): what the adapter received for each row (`logMessageSent` in
 * list_breakpoints, or the message itself) is the wire the checker gives on
 * that same interpreter, asked directly; every row whose check has something
 * to say is listed in the launch answer with that checker's verdict (and what
 * was sent, for a rewrite), and a message that runs without assigning is not;
 * and a local a corpus row's hit changed is one the check named in its
 * verdict (whether the change reaches the running function depends on the
 * interpreter and on how debugpy traces it, so that is not pinned).
 *
 * Where pins are recorded for the interpreter's minor version
 * (logpoint-pins.ts has the rule), its own test: the line each row logged,
 * except a row whose line depends on the platform (`linesDependOn`).
 * MCP_LOGPOINT_RECORD=1 records them instead, with a second set of launches
 * whose rows all go as written (the launch names its interpreter, which the
 * check does not check) for the as-written lines of the rewritten corpus rows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PYTHON_LOGPOINT_CHECKER } from '@debugmcp/shared';
import { startStdioClient, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { interpretersUnderTest, type InterpreterUnderTest } from './logpoint-interpreters.js';
import { DATA, hasPins, interpretersNamed, pinKeyOf, pinsSkipReason, recordingPins, sortedExpect, updateDataFile } from './logpoint-pins.js';

const runnable = interpretersUnderTest().filter((i) => i.version !== undefined);

interface LiveExpect { asWritten: string | null; sent?: string | null; assignedAsWritten?: Record<string, string>; assignedSent?: Record<string, string> }
interface Expectation { status: string; wire?: string; line?: string | null; assigns?: string[]; live?: LiveExpect }
interface Row { key?: string; id?: string; msg: string; linesDependOn?: string; expect: Record<string, Expectation> }

const table = (JSON.parse(fs.readFileSync(path.join(DATA, 'table.json'), 'utf8')) as { rows: Row[] }).rows;
const corpus = (JSON.parse(fs.readFileSync(path.join(DATA, 'corpus.json'), 'utf8')) as { rows: Row[] }).rows;

/**
 * Logpoints per launch. debugpy checks each breakpoint of a setBreakpoints by
 * reading and compiling its whole file again (pydevd_api.py add_breakpoint
 * calls `_get_code_lines(path)` per breakpoint; the same in 1.8.0, 1.8.20 and
 * 1.8.22), so n logpoints in a file of n functions cost n squared: all 641 in
 * one 2,600-line file took 16 to 21 s on a fast machine and more than the
 * server's 30 s launch window on a two-core one. A hundred a launch take well
 * under a second there.
 */
const PER_LAUNCH = 100;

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
/** The marker logpoint's line text, after each case of a launch: what no case logs. */
const MARK = (k: number) => `@@logpoint-case ${k}@@`;

interface Case {
  key: string;
  row: Row;
  msg: string;
  corpus: boolean;
  file: string;
  line: number;
}
interface Fixture { file: string; after: string; markLine: number; cases: Case[] }

/** A corpus row's message as the corpus means it (emulate.py corpus_message: DEEP3000 is 3,000 nested additions). */
const messageOf = (row: Row): string => (row.msg === 'DEEP3000' ? `{${Array(3000).fill('1').join('+')}}` : row.msg);

/**
 * Whether a corpus row runs live on this key: as recorded for it, else where every recorded
 * version ran it. A row whose lines depend on the platform records no lines, so no `live`: it
 * runs on every key, for what is sent and what the launch answer says, its lines not compared.
 */
function liveRow(row: Row, key: string): boolean {
  if (row.linesDependOn !== undefined) {
    return true;
  }
  const recorded = Object.entries(row.expect).filter(([k]) => k !== key);
  return row.expect[key] !== undefined && !recordingPins
    ? Boolean(row.expect[key].live)
    : recorded.length > 0 && recorded.every(([, e]) => e.live !== undefined);
}

function fixturesFor(key: string, dir: string): Fixture[] {
  const rows = [
    ...table.map((row) => ({ row, key: `table:${row.key}`, corpus: false })),
    ...corpus.filter((row) => liveRow(row, key)).map((row) => ({ row, key: `corpus:${row.id}`, corpus: true }))
  ];
  const fixtures: Fixture[] = [];
  for (let start = 0; start < rows.length; start += PER_LAUNCH) {
    const file = path.join(dir, `live_logpoints_${fixtures.length}.py`);
    const lines = [...TABLE_HEADER, 'def _mark(k):', '    return k', ''];
    const markLine = TABLE_HEADER.length + 2;
    const cases: Case[] = [];
    for (const r of rows.slice(start, start + PER_LAUNCH)) {
      // One function per logpoint, on `return 0`; a corpus row's on the AFTER line before it, so
      // the hit runs first and the line records what it changed.
      lines.push(`def c${cases.length}():`, r.corpus ? CORPUS_LOCALS : TABLE_LOCALS);
      if (r.corpus) {
        lines.push(`    AFTER['${r.key}'] = {${CORPUS_NAMES.map((n) => `'${n}': repr(${n})`).join(', ')}}`);
        cases.push({ key: r.key, row: r.row, msg: messageOf(r.row), corpus: true, file, line: lines.length });
        lines.push('    return 0');
      } else {
        lines.push('    return 0');
        cases.push({ key: r.key, row: r.row, msg: r.row.msg, corpus: false, file, line: lines.length });
      }
      lines.push('');
    }
    const after = file.replace(/\.py$/, '.after.json');
    lines.push('', "if __name__ == '__main__':", ...cases.map((_, k) => `    c${k}(); _mark(${k})`),
      `    json.dump(AFTER, open(${JSON.stringify(after)}, 'w', encoding='utf-8'), ensure_ascii=True)`,
      // debugpy drops logpoint lines still queued at exit (#1265).
      '    time.sleep(1)', '');
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    fixtures.push({ file, after, markLine, cases });
  }
  return fixtures;
}

type OutputAnswer = ToolAnswer & { entries?: Array<{ category: string; output: string }>; hasMore?: boolean; nextSince?: number };
type ListAnswer = ToolAnswer & { breakpoints: Array<{ file: string; line: number; logMessage?: string; logMessageSent?: string; logMessageCheck?: string }> };
type LaunchAnswer = ToolAnswer & { data?: { logMessageChecks?: Array<{ file: string; line: number; logMessage: string; logMessageSent?: string; status: string }> } };

const normalize = (text: string): string => text.replace(/0x[0-9A-Fa-f]+/g, '0x…');
const where = (file: string, line: number): string => `${path.resolve(file).toLowerCase()}:${line}`;

/** Per case, in order: what the adapter received, the launch answer's note, the lines it logged, the tracked locals after its hit. */
interface LiveRun {
  sent: Array<string | undefined>;
  checks: Array<{ logMessageSent?: string; status: string } | undefined>;
  segments: string[][];
  after: Array<Record<string, string>>;
}

/** The checker's verdict for each message, its wire, and the names it says the sent form assigns, on this interpreter, asked the way the server asks. */
async function checkerWires(interpreter: InterpreterUnderTest, messages: string[]): Promise<Array<{ status: string; wire: string; assigns: string[] }>> {
  const child = spawn(interpreter.command, [...PYTHON_LOGPOINT_CHECKER.args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.stderr.on('data', () => {});
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  for (const m of messages) child.stdin.write(JSON.stringify({ op: 'check', m }) + '\n');
  child.stdin.end();
  await closed;
  const answers = out.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { status?: string; wire?: string; assigns?: string[] });
  expect(answers).toHaveLength(messages.length);
  return answers.map((answer, i) => ({ status: answer.status ?? '(none)', wire: answer.wire ?? messages[i], assigns: answer.assigns ?? [] }));
}

/** Every fixture launched in turn, a session each, every logpoint set before its launch as written; `dapLaunchArgs` as given. */
async function liveRun(interpreter: InterpreterUnderTest, fixtures: Fixture[], dapLaunchArgs?: Record<string, unknown>): Promise<LiveRun> {
  const server = await startStdioClient({ name: 'python-logpoint-live', env: { PYTHON_PATH: interpreter.command }, callTimeoutMs: 300_000 });
  const run: LiveRun = { sent: [], checks: [], segments: [], after: [] };
  const started0 = Date.now();
  try {
    for (const fixture of fixtures) {
      await server.createSession('python', 'python-logpoint-live');
      for (const c of fixture.cases) {
        const set = await server.call<ToolAnswer & { logMessageSent?: string; logMessageCheck?: string }>('set_breakpoint', { file: c.file, line: c.line, logMessage: c.msg });
        expect(set.success, JSON.stringify(set)).toBe(true);
        // Before the launch nothing is checked: the answer adds nothing.
        expect(set.logMessageSent, c.key).toBeUndefined();
        expect(set.logMessageCheck, c.key).toBeUndefined();
      }
      await server.call('set_breakpoint', { file: fixture.file, line: fixture.markLine, logMessage: '@@logpoint-case {k}@@' });
      const launch = await server.call<LaunchAnswer>('start_debugging', { scriptPath: fixture.file, ...(dapLaunchArgs ? { dapLaunchArgs } : {}) });
      expect(launch.success, JSON.stringify(launch).slice(0, 2000)).toBe(true);
      if (launch.state !== 'stopped') {
        const ended = await server.call('wait_for_stop', { timeout: 240_000 });
        expect(ended.state).toBe('stopped');
      }
      const entries: Array<{ category: string; output: string }> = [];
      let since = 0;
      for (let page = 0; page < 50; page++) {
        const out = await server.call<OutputAnswer>('get_output', { since, limit: 1000 });
        entries.push(...(out.entries ?? []));
        if ((out.entries ?? []).length === 0 || out.hasMore !== true) break;
        since = out.nextSince!;
      }
      const listed = await server.call<ListAnswer>('list_breakpoints');
      const sent = new Map(listed.breakpoints.map((bp) => [where(bp.file, bp.line), bp.logMessageSent ?? bp.logMessage]));
      const checks = new Map((launch.data?.logMessageChecks ?? []).map((note) => [where(note.file, note.line), note]));
      const after = JSON.parse(fs.readFileSync(fixture.after, 'utf8')) as Record<string, Record<string, string>>;
      const logged = entries.filter((e) => e.category === 'stdout').map((e) => e.output).join('').split(/\r?\n/);
      if (logged[logged.length - 1] === '') logged.pop();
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
      expect(segments, `a marker for every case of ${path.basename(fixture.file)}, in order (the log begins: ${JSON.stringify(logged.slice(0, 6))})`).toHaveLength(fixture.cases.length);
      expect(current, 'lines after the last case').toEqual([]);
      fixture.cases.forEach((c, k) => {
        run.sent.push(sent.get(where(c.file, c.line)));
        run.checks.push(checks.get(where(c.file, c.line)));
        run.segments.push(segments[k]);
        run.after.push(after[c.key] ?? {});
      });
      await server.call('close_debug_session');
      server.sessionId = undefined;
    }
  } finally {
    await server.close();
  }
  console.log(`[logpoint live] Python ${interpreter.version}: ${run.sent.length} logpoints in ${fixtures.length} launches, ${Math.round((Date.now() - started0) / 1000)} s`);
  return run;
}

const changedLocals = (run: LiveRun, index: number): Record<string, string> =>
  Object.fromEntries(Object.entries(run.after[index]).filter(([k, v]) => TRACKED[k] !== undefined && TRACKED[k] !== v));

describe.skipIf(runnable.length === 0)('Python logpoints live through the server, row by row @requires-python', () => {
  describe.each(runnable.map((i) => [`${i.version} (debugpy ${i.debugpy})`, i] as const))('on Python %s', (_label, interpreter) => {
    const key = pinKeyOf(interpreter.version!);
    const skipPins = pinsSkipReason(interpreter.version!);
    let scratch: string;
    let fixtures: Fixture[];
    let cases: Case[];
    let run: LiveRun;
    let verdicts: Array<{ status: string; wire: string; assigns: string[] }>;

    beforeAll(async () => {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-live-'));
      fixtures = fixturesFor(key, scratch);
      cases = fixtures.flatMap((f) => f.cases);
      run = await liveRun(interpreter, fixtures);
      verdicts = await checkerWires(interpreter, cases.map((c) => c.msg));
    }, 900_000);

    afterAll(() => {
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    });

    it.skipIf(!interpretersNamed || recordingPins)(`has pins recorded for Python ${key}: it was named to be checked`, () => {
      expect(hasPins(key), `no pins recorded for Python ${key} (${interpreter.version}); record them with MCP_LOGPOINT_RECORD=1`).toBe(true);
    });

    it('sends what the checker on this interpreter says, lists exactly the checks that have something to say, and names every local a hit changed', () => {
      const mismatches: unknown[] = [];
      cases.forEach((c, index) => {
        const { status, wire, assigns } = verdicts[index];
        if (run.sent[index] !== wire) {
          mismatches.push({ key: c.key, problem: "sent is not the checker's wire", want: wire, got: run.sent[index] });
        }
        // The launch answer lists a logpoint if and only if its check has something to say: every
        // verdict but a message that runs without assigning. A listed one carries the checker's
        // verdict, and `logMessageSent` exactly when what was sent is not what was written.
        const note = run.checks[index];
        const listed = !(status === 'runs' && assigns.length === 0);
        const want = { status, logMessageSent: wire !== c.msg ? wire : undefined };
        if (listed && note === undefined) {
          mismatches.push({ key: c.key, problem: 'launch answer omits a check that has something to say', want });
        } else if (!listed && note !== undefined) {
          mismatches.push({ key: c.key, problem: 'launch answer lists a message that runs without assigning', got: note });
        } else if (note !== undefined && (note.status !== want.status || note.logMessageSent !== want.logMessageSent)) {
          mismatches.push({ key: c.key, problem: 'launch answer', want, got: { status: note.status, logMessageSent: note.logMessageSent } });
        }
        // Whether a hit's assignment reaches the running function is the interpreter's and debugpy's
        // (3.13 always; 3.12 with debugpy 1.8.0, not with 1.8.20): that the answer named it is the guarantee.
        if (c.corpus) {
          const unnamed = Object.keys(changedLocals(run, index)).filter((name) => !assigns.includes(name));
          if (unnamed.length > 0) {
            mismatches.push({ key: c.key, problem: 'the hit assigned a local the check did not name', got: unnamed, assigns });
          }
        }
      });
      expect(mismatches).toEqual([]);
    });

    describe.skipIf(skipPins !== undefined || recordingPins)(`pins of Python ${key}${skipPins ? ` (${skipPins})` : ''}`, () => {
      it('sends and logs what was recorded, row by row (a row whose line depends on the platform: what was sent only)', () => {
        // (The recorded assignedAsWritten and assignedSent say what the recording's debugpy did; not compared, see above.)
        const pinned: unknown[] = [];
        cases.forEach((c, index) => {
          const want = c.row.expect[key];
          if (want === undefined) {
            pinned.push({ key: c.key, problem: `no pin recorded for Python ${key}` });
            return;
          }
          if ((want.wire ?? c.msg) !== run.sent[index]) {
            pinned.push({ key: c.key, problem: 'sent', want: want.wire ?? c.msg, got: run.sent[index] });
          }
          if (c.row.linesDependOn !== undefined) return;
          const wantLines = c.corpus ? (want.wire !== undefined ? want.live!.sent : want.live!.asWritten) : want.line;
          const lines = wantLines === null || wantLines === undefined ? [] : wantLines.split('\n');
          if (JSON.stringify(run.segments[index].map(normalize)) !== JSON.stringify(lines.map(normalize))) {
            pinned.push({ key: c.key, problem: 'logged', want: lines, got: run.segments[index] });
          }
        });
        expect(pinned).toEqual([]);
      });
    });

    // Registered only while recording: the workflow counts a skipped test as a job that proved nothing.
    if (recordingPins) {
      it(`records the live lines of Python ${key}`, async () => {
        // The as-written lines of what was rewritten: a launch that names its interpreter is not checked.
        const rewritten = cases.some((c, index) => c.corpus && verdicts[index].wire !== c.msg);
        const asWritten = rewritten ? await liveRun(interpreter, fixtures, { python: interpreter.executable ?? interpreter.command }) : undefined;
        const joined = (lines: string[]): string | null => (lines.length === 0 ? null : lines.join('\n'));
        const indexOf = new Map(cases.map((c, index) => [c.key, index]));
        // The corpus test records the verdicts first (MCP_LOGPOINT_RECORD=1, that file before this one).
        updateDataFile<{ rows: Row[] }>('table.json', (data) => data.rows.forEach((row) => {
          const index = indexOf.get(`table:${row.key}`)!;
          expect(row.expect[key], `the corpus test has not recorded Python ${key} yet`).toBeDefined();
          row.expect = sortedExpect({ ...row.expect, [key]: { ...row.expect[key], line: row.linesDependOn ? null : joined(run.segments[index]) } });
        }));
        updateDataFile<{ rows: Row[] }>('corpus.json', (data) => data.rows.forEach((row) => {
          const index = indexOf.get(`corpus:${row.id}`);
          if (index === undefined || row.expect[key] === undefined || row.linesDependOn !== undefined) return;
          const assigned = changedLocals(run, index);
          const live: LiveExpect = verdicts[index].wire === row.msg
            ? { asWritten: joined(run.segments[index]), ...(Object.keys(assigned).length ? { assignedAsWritten: assigned } : {}) }
            : {
              asWritten: joined(asWritten!.segments[index]),
              sent: joined(run.segments[index]),
              ...(Object.keys(changedLocals(asWritten!, index)).length ? { assignedAsWritten: changedLocals(asWritten!, index) } : {}),
              ...(Object.keys(assigned).length ? { assignedSent: assigned } : {})
            };
          row.expect = sortedExpect({ ...row.expect, [key]: { ...row.expect[key], live } });
        }));
      }, 900_000);
    }
  });
});
