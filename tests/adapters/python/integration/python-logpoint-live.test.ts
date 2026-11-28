/**
 * The 562-row live table and the counterexample corpus as real logpoints,
 * through the built server, on real debugpy (issues #1334, #1349).
 *
 * Every message is set as the caller wrote it, before the launch; the launch's
 * check decides what goes to debugpy. Per row, against what was recorded for
 * the interpreter: the message the adapter received (`logMessageSent` in
 * list_breakpoints, or the message itself), the line the program logged, and,
 * for the corpus rows, the locals a hit changed. A message that runs as
 * written is sent unchanged and adds nothing to the launch answer; one that
 * was rewritten is listed there with what was sent.
 *
 * One launch per interpreter (MCP_LOGPOINT_PYTHONS, see
 * logpoint-interpreters.ts): the fixture is generated with one function per
 * logpoint, each with fresh locals, called in order.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { interpretersUnderTest, minorOf } from './logpoint-interpreters.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(here, 'logpoint-corpus');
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

interface Case {
  key: string;
  msg: string;
  line: number;
  wire: string;
  status: string;
  /** The lines the hit logs: none when debugpy logs nothing. */
  lines: string[];
  assigned?: Record<string, string>;
}

function fixtureFor(minor: string, dir: string): { file: string; cases: Case[] } {
  const lines = [...TABLE_HEADER];
  const cases: Case[] = [];
  // One function per logpoint; the logpoint is on the function's last line before `return 0`
  // when `before` is set, else on `return 0` itself.
  const add = (key: string, msg: string, want: Expectation, logged: string | null | undefined,
    assigned: Record<string, string> | undefined, body: string[], before?: string) => {
    lines.push(`def c${cases.length}():`, ...body);
    if (before !== undefined) {
      lines.push(before);
    } else {
      lines.push('    return 0');
    }
    cases.push({
      key, msg, line: lines.length, wire: want.wire ?? msg, status: want.status,
      lines: logged === null || logged === undefined ? [] : logged.split('\n'),
      ...(assigned ? { assigned } : {})
    });
    if (before !== undefined) {
      lines.push('    return 0');
    }
    lines.push('');
  };
  for (const row of table) {
    const want = row.expect[minor];
    add(`table:${row.key}`, row.msg, want, want.line, undefined, [TABLE_LOCALS]);
  }
  for (const row of corpus) {
    const want = row.expect[minor];
    if (!want?.live) continue;
    const key = `corpus:${row.id}`;
    const rewritten = want.wire !== undefined;
    // The logpoint sits on the AFTER line: the hit runs first, so the line records what it changed.
    add(key, row.msg, want, rewritten ? want.live.sent : want.live.asWritten,
      rewritten ? want.live.assignedSent : want.live.assignedAsWritten,
      [CORPUS_LOCALS], `    AFTER['${key}'] = {${CORPUS_NAMES.map((n) => `'${n}': repr(${n})`).join(', ')}}`);
  }
  lines.push('', "if __name__ == '__main__':", ...cases.map((_, k) => `    c${k}()`),
    "    json.dump(AFTER, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'locals-after.json'), 'w', encoding='utf-8'), ensure_ascii=True)",
    // debugpy drops logpoint lines still queued at exit (#1265).
    '    time.sleep(1)', '');
  const file = path.join(dir, 'live_logpoints.py');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return { file, cases };
}

type OutputAnswer = ToolAnswer & { entries?: Array<{ category: string; output: string }>; hasMore?: boolean; nextSince?: number };
type ListAnswer = ToolAnswer & { breakpoints: Array<{ line: number; logMessage?: string; logMessageSent?: string; logMessageCheck?: string }> };
type LaunchAnswer = ToolAnswer & { data?: { logMessageChecks?: Array<{ line: number; logMessage: string; logMessageSent?: string; status: string }> } };

const normalize = (text: string): string => text.replace(/0x[0-9A-Fa-f]+/g, '0x…');

describe.skipIf(runnable.length === 0)('Python logpoints live through the server, row by row @requires-python', () => {
  let server: StdioClientHandle | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  it.each(runnable.map((i) => [`${i.version} (debugpy ${i.debugpy})`, i] as const))(
    'on Python %s: what was sent and what was logged, per row',
    async (_label, interpreter) => {
      const minor = minorOf(interpreter.version!);
      expect(Object.keys(table[0].expect), `no expectations recorded for Python ${minor}`).toContain(minor);
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-live-'));
      const { file, cases } = fixtureFor(minor, scratch);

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
      const launch = await server.call<LaunchAnswer>('start_debugging', { scriptPath: file });
      expect(launch.success, JSON.stringify(launch).slice(0, 2000)).toBe(true);
      if (launch.state !== 'stopped') {
        const ended = await server.call('wait_for_stop', { timeout: 240_000 });
        expect(ended.state).toBe('stopped');
      }
      const entries: Array<{ category: string; output: string }> = [];
      let since = 0;
      for (let page = 0; page < 200; page++) {
        const out = await server.call<OutputAnswer>('get_output', { since, limit: 1000 });
        entries.push(...(out.entries ?? []));
        if ((out.entries ?? []).length === 0 || out.hasMore !== true) break;
        since = out.nextSince!;
      }
      const listed = await server.call<ListAnswer>('list_breakpoints');
      const byLine = new Map(listed.breakpoints.map((bp) => [bp.line, bp]));
      const checks = new Map((launch.data?.logMessageChecks ?? []).map((note) => [note.line, note]));
      const after = JSON.parse(fs.readFileSync(path.join(scratch, 'locals-after.json'), 'utf8')) as Record<string, Record<string, string>>;
      const logged = entries.filter((e) => e.category === 'stdout').map((e) => e.output).join('').split(/\r?\n/);
      console.log(`[logpoint live] Python ${interpreter.version}: ${cases.length} logpoints, ${Math.round((Date.now() - started0) / 1000)} s from the first set to the last line`);

      const mismatches: unknown[] = [];
      let cursor = 0;
      for (const c of cases) {
        const bp = byLine.get(c.line);
        const sent = bp?.logMessageSent ?? bp?.logMessage;
        const live = logged.slice(cursor, cursor + c.lines.length).map(normalize);
        cursor += c.lines.length;
        if (bp?.logMessage !== c.msg || sent !== c.wire) {
          mismatches.push({ key: c.key, problem: 'sent', want: c.wire, got: sent });
        }
        if (JSON.stringify(live) !== JSON.stringify(c.lines.map(normalize))) {
          mismatches.push({ key: c.key, problem: 'logged', want: c.lines, got: live });
        }
        // The launch answer lists a rewrite with what was sent, and never a message that runs without assigning.
        const note = checks.get(c.line);
        if (c.wire !== c.msg && note?.logMessageSent !== c.wire) {
          mismatches.push({ key: c.key, problem: 'launch answer', want: c.wire, got: note });
        }
        if (c.status === 'runs' && c.wire === c.msg && note !== undefined && note.status !== 'runs') {
          mismatches.push({ key: c.key, problem: 'launch answer lists a message that runs', got: note });
        }
        if (c.key.startsWith('corpus:')) {
          const locals = after[c.key] ?? {};
          const changed = Object.fromEntries(Object.entries(locals).filter(([k, v]) => TRACKED[k] !== undefined && TRACKED[k] !== v));
          if (JSON.stringify(changed) !== JSON.stringify(c.assigned ?? {})) {
            mismatches.push({ key: c.key, problem: 'assigned', want: c.assigned ?? {}, got: changed });
          }
        }
      }
      expect(mismatches).toEqual([]);
      expect(logged.slice(cursor).filter(Boolean), 'lines no logpoint accounts for').toEqual([]);
    },
    600_000
  );
});
