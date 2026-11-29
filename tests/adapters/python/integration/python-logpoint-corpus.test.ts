/**
 * The Python logpoint check, row by row, on real debugpy (issues #1334, #1349).
 *
 * The checker the policy ships (PYTHON_LOGPOINT_CHECKER_SOURCE) is run in each
 * interpreter under test against pydevd's own hit on real frames
 * (logpoint-corpus/emulate.py). What is asserted, per interpreter:
 *
 * - every counterexample of the design's reviews (corpus.json): the verdict, the
 *   wire, and what the message as written and as sent log in each value
 *   environment, against what was recorded for that interpreter;
 * - every row of the 562-row table (table.json): the verdict and the wire;
 * - the everyday messages, the %-directive x group combinations and the fuzz
 *   sets: no message that runs as written in either value environment has its
 *   wire changed — not one;
 * - three rows stated here: a rewritten group's own % is not doubled, a
 *   starred group's element count is left to the hit, a message past the
 *   length bound is not checked;
 * - a message whose group's f-string form this interpreter's tokenizer cannot
 *   read (some 3.12 releases) is not checked, never failed; where the
 *   tokenizer reads it, it is rewritten;
 * - a failure of the checker itself (its recursion limit) is never a verdict:
 *   the message goes as written;
 * - the bounds: the worst message the digit and width bounds allow peaks under
 *   4 MB and 1 s, and the review's 28.6 MB message is declined.
 *
 * Two kinds of assertion. The guarantee, as properties of the interpreter
 * itself, on any interpreter and debugpy, with no recorded line: per corpus and
 * table row, the verdict and the wire against what the message as written and
 * the wire do at pydevd's hit (emulate.py, run_properties); and the generated
 * sets, the stated rows, the resource rows and the bounds above. And the pins:
 * the recorded verdicts, wires and logs of the corpus and the table, per
 * Python minor version (the f-string grammar changed in 3.12), compared only
 * where recorded: logpoint-pins.ts has the rule. MCP_LOGPOINT_PYTHONS names
 * the interpreters (see logpoint-interpreters.ts); MCP_LOGPOINT_RECORD=1
 * records the pins of the named ones instead of comparing them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PYTHON_LOGPOINT_CHECKER_SOURCE } from '@debugmcp/shared';
import { interpretersUnderTest, type InterpreterUnderTest } from './logpoint-interpreters.js';
import { DATA, hasPins, interpretersNamed as named, pinKeyOf, pinsSkipReason, recordingPins, sortedExpect, updateDataFile } from './logpoint-pins.js';

const interpreters = interpretersUnderTest();
const runnable = interpreters.filter((i) => i.version !== undefined);

interface Expectation {
  status: string;
  wire?: string;
  assigns?: string[];
  envs?: Record<string, { asWritten: string | null; sent?: string | null; assignedAsWritten?: Record<string, string>; assignedSent?: Record<string, string> }>;
  line?: string | null;
}
/** linesDependOn: why the row's lines are not pinned (they depend on the platform, not the text or the minor version). */
interface CorpusRow { id: string; msg: string; linesDependOn?: string; expect: Record<string, Expectation> }
interface TableRow { key: string; msg: string; expect: Record<string, Expectation> }
interface Verdict { status: string; wire?: string; assigns?: string[] }
interface Emulated {
  error?: string;
  python: string;
  debugpy: string;
  seconds: number;
  corpus: Array<{ id: string; verdict: Verdict; envs: Record<string, { asWritten: string | null; sent?: string | null; assignedAsWritten?: Record<string, string>; assignedSent?: Record<string, string> }> }>;
  table: Array<{ key: string; verdict: Verdict }>;
  generated: Record<string, { messages: number; worksAsWritten: number; wireChanged: number; unchecked: number; examples: unknown[] }>;
  resource: Array<{ len: number; verdict: Verdict }>;
  bounds: Record<string, { len: number; status: string; wireChanged: boolean; peakBytes: number; ms: number }>;
  extra: Array<{ status: string; wire: string | null; logA: string | null }>;
  tokenizer: { tokenizerRaises: string[]; status: string; cause: string | null; wire: string | null; logA: string | null };
  properties: { counts: { corpus: Record<string, number>; table: Record<string, number>; mixed: Record<string, number> }; violations: Record<string, unknown> };
}

const corpus = (JSON.parse(fs.readFileSync(path.join(DATA, 'corpus.json'), 'utf8')) as { rows: CorpusRow[] }).rows;
const table = (JSON.parse(fs.readFileSync(path.join(DATA, 'table.json'), 'utf8')) as { rows: TableRow[] }).rows;

let scratch: string;

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-corpus-'));
  fs.writeFileSync(path.join(scratch, 'checker.py'), PYTHON_LOGPOINT_CHECKER_SOURCE, 'utf8');
});

afterAll(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

function emulate(interpreter: InterpreterUnderTest): Emulated {
  const out = path.join(scratch, `emulated-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const run = spawnSync(
    interpreter.command,
    // -B: no bytecode written beside the committed generator.
    ['-B', '-X', 'utf8', path.join(DATA, 'emulate.py'), path.join(scratch, 'checker.py'), out],
    { encoding: 'utf8', timeout: 900_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }
  );
  if (run.status !== 0) {
    throw new Error(`emulate.py failed on ${interpreter.command} (status ${run.status}): ${run.stderr.slice(-2000)}`);
  }
  return JSON.parse(fs.readFileSync(out, 'utf8')) as Emulated;
}

describe('Python logpoint corpus: the interpreters are the ones named @requires-python', () => {
  it.skipIf(!named)('every interpreter MCP_LOGPOINT_PYTHONS names runs and has debugpy', () => {
    expect(interpreters.filter((i) => i.version === undefined).map((i) => i.command)).toEqual([]);
  });
});

describe.skipIf(runnable.length === 0)('Python logpoint corpus, emulated on real debugpy @requires-python', () => {
  describe.each(runnable.map((i) => [`${i.version} (debugpy ${i.debugpy})`, i] as const))('on Python %s', (_label, interpreter) => {
    let result: Emulated;
    const minor = pinKeyOf(interpreter.version!);
    const skipPins = pinsSkipReason(interpreter.version!);

    beforeAll(() => {
      result = emulate(interpreter);
      console.log(`[logpoint corpus] Python ${result.python}, debugpy ${result.debugpy}: emulated in ${result.seconds} s`);
    }, 900_000);

    it('emulates on this interpreter: debugpy imports and the checker loads', () => {
      expect(result.error).toBeUndefined();
    });

    it("holds the guarantee here, row by row: each verdict and wire against what the message and the wire do at pydevd's hit", () => {
      expect(result.properties.violations).toEqual({});
      const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
      expect(total(result.properties.counts.corpus)).toBe(corpus.length);
      expect(total(result.properties.counts.table)).toBe(table.length);
      // The messages of two and three groups (fuzz.mixed): 7,680.
      expect(total(result.properties.counts.mixed)).toBe(7680);
      console.log(`[logpoint corpus] Python ${result.python}, debugpy ${result.debugpy} properties: ${JSON.stringify(result.properties.counts)}`);
    });

    it.skipIf(!named || recordingPins)(`has pins recorded for Python ${minor}: it was named to be checked`, () => {
      expect(hasPins(minor), `no pins recorded for Python ${minor} (${interpreter.version}); record them with MCP_LOGPOINT_RECORD=1`).toBe(true);
    });

    // Registered only while recording: the workflow counts a skipped test as a job that proved nothing.
    if (recordingPins) it(`records the pins of Python ${minor}: verdicts, wires and emulated logs`, () => {
      updateDataFile<{ rows: CorpusRow[] }>('corpus.json', (data) => data.rows.forEach((row, index) => {
        const got = result.corpus[index];
        expect(got.id).toBe(row.id);
        const live = (row.expect[minor] as { live?: unknown } | undefined)?.live;
        row.expect = sortedExpect({ ...row.expect, [minor]: {
          status: got.verdict.status,
          ...(got.verdict.wire !== undefined ? { wire: got.verdict.wire } : {}),
          ...(got.verdict.assigns !== undefined ? { assigns: got.verdict.assigns } : {}),
          ...(row.linesDependOn === undefined ? { envs: got.envs } : {}),
          ...(live !== undefined ? { live } : {})
        } as Expectation });
      }));
      updateDataFile<{ rows: TableRow[] }>('table.json', (data) => data.rows.forEach((row, index) => {
        const got = result.table[index];
        expect(got.key).toBe(row.key);
        row.expect = sortedExpect({ ...row.expect, [minor]: {
          status: got.verdict.status,
          ...(got.verdict.wire !== undefined ? { wire: got.verdict.wire } : {}),
          line: row.expect[minor]?.line ?? null
        } });
      }));
    });

    describe.skipIf(skipPins !== undefined || recordingPins)(`pins of Python ${minor}${skipPins ? ` (${skipPins})` : ''}`, () => {
    it('gives every counterexample its recorded verdict, wire and logs, row by row (a row whose lines depend on the platform: its verdict and wire)', () => {
      const mismatches: unknown[] = [];
      corpus.forEach((row, index) => {
        const want = row.expect[minor];
        const got = result.corpus[index];
        if (!want || got?.id !== row.id) {
          mismatches.push({ id: row.id, problem: 'no expectation or out of order' });
          return;
        }
        const wire = got.verdict.wire ?? undefined;
        if (got.verdict.status !== want.status || wire !== want.wire || JSON.stringify(got.verdict.assigns ?? null) !== JSON.stringify(want.assigns ?? null)) {
          mismatches.push({ id: row.id, want: { status: want.status, wire: want.wire, assigns: want.assigns }, got: got.verdict });
        }
        if (row.linesDependOn !== undefined) {
          if (want.envs !== undefined) mismatches.push({ id: row.id, problem: 'lines pinned for a row whose lines depend on the platform' });
          return;
        }
        for (const [env, expected] of Object.entries(want.envs ?? {})) {
          const observed = got.envs[env];
          if (JSON.stringify(observed ?? null) !== JSON.stringify(expected)) {
            mismatches.push({ id: row.id, env, want: expected, got: observed });
          }
        }
      });
      expect(mismatches).toEqual([]);
    });

    it('gives every row of the 562-row table its recorded verdict and wire', () => {
      const mismatches: unknown[] = [];
      table.forEach((row, index) => {
        const want = row.expect[minor];
        const got = result.table[index];
        if (!want || got?.key !== row.key) {
          mismatches.push({ key: row.key, problem: 'no expectation or out of order' });
          return;
        }
        if (got.verdict.status !== want.status || (got.verdict.wire ?? undefined) !== want.wire) {
          mismatches.push({ key: row.key, msg: row.msg, want: { status: want.status, wire: want.wire }, got: got.verdict });
        }
      });
      expect(mismatches).toEqual([]);
    });
    });

    it('never changes the wire of a message that runs as written (generated sets, the table)', () => {
      const changed = Object.entries(result.generated)
        .filter(([, set]) => set.wireChanged > 0)
        .map(([name, set]) => ({ name, wireChanged: set.wireChanged, examples: set.examples }));
      expect(changed).toEqual([]);
      for (const [name, set] of Object.entries(result.generated)) {
        // Each set reached its size and has messages that run: the assertion above is about something.
        expect(set.messages, name).toBeGreaterThan(0);
        expect(set.worksAsWritten, name).toBeGreaterThan(0);
      }
      console.log(
        `[logpoint corpus] Python ${result.python}: messages that run as written, wire unchanged: ` +
        Object.entries(result.generated).map(([name, set]) => `${name} ${set.worksAsWritten}/${set.messages}`).join(', ')
      );
    });

    it("doubles only the text's %, never a group's own; leaves a starred count to the hit; does not check past the length bound", () => {
      expect(result.extra.slice(0, 3)).toEqual([
        { status: 'rewritten', wire: "100%% {f'{total:.1%}'}", logA: '100% 350.0%' },
        { status: 'runs', wire: null, logA: '10 20 30 40' },
        { status: 'unchecked', wire: null, logA: 'invalid syntax (<string>, line 1)' }
      ]);
    });

    it('takes the delimiter as the tokenizer reads it: an escaped quote in a format spec is one literal, a group that would end the f-string and start another is not', () => {
      const pep701 = Number(minor.split('.')[1]) >= 12;
      expect(result.extra.slice(3, 5)).toEqual([
        // The same wire on every version: before PEP 701 too, an escaped delimiter in a format spec stays inside the literal.
        { status: 'rewritten', wire: "{f'{x:\\'}'}", logA: expect.any(String) },
        // Not f'{{' f'{x + "}}"}' (two literals joined: `{` and the field): one literal holding the group's text.
        { status: 'rewritten', wire: pep701 ? `{f"{{' f'{x + "}}"}"}` : `{f'''{{' f'{x + "}}"}'''}`, logA: "{' f'café}}" }
      ]);
    });

    it('fails a group of two elements beside a rewritten one, and names a group whose f-string form does not compile', () => {
      expect(result.extra.slice(5)).toEqual([
        // '%d %s %s' % (f'{x!r}', 1, 2,) would format with every element 1 and fail at every hit (%d gets a string):
        // the arity check and the untouched-group check each refuse it.
        { status: 'fails', wire: null, logA: expect.any(String), note: 'validation' },
        { status: 'fails', wire: null, logA: expect.any(String), group: '[v for v in (n := items)]!r' }
      ]);
    });

    it('never takes a failure of the checker itself for a verdict', () => {
      for (const { verdict } of result.resource) {
        expect(['runs', 'unchecked']).toContain(verdict.status);
        expect(verdict.wire).toBeUndefined();
      }
    });

    it("does not check a message whose group's f-string form this tokenizer cannot read, and rewrites it where the tokenizer can", () => {
      // emulate.py TOKENIZER_ROW: 3.12.13's tokenize raises on its form, 3.12.3's does not, so the
      // row is held by what this interpreter's tokenizer does, which emulate.py reports.
      const row = result.tokenizer;
      if (row.tokenizerRaises.length > 0) {
        console.log(`[logpoint corpus] Python ${result.python}: the tokenizer raises ${row.tokenizerRaises.join(', ')} on the tokenizer row's f-string form`);
        expect(row).toEqual({
          tokenizerRaises: row.tokenizerRaises,
          status: 'unchecked',
          cause: `the tokenizer failed here (${row.tokenizerRaises[0]})`,
          wire: null,
          logA: expect.any(String)
        });
      } else {
        const q = Number(minor.split('.')[1]) >= 12 ? "'" : "'''";
        expect(row).toEqual({
          tokenizerRaises: [],
          status: 'rewritten',
          cause: null,
          wire: `{f${q}{(lambda q=1:q)()or{1:2\n}!r}${q}}`,
          logA: '1'
        });
      }
    });

    it('bounds the formatting before it happens: memory and time of the worst messages', () => {
      const review = result.bounds['review: an emoji, 511 x %9999s, 512 fields'];
      expect(review.status).toBe('unchecked');
      expect(review.wireChanged).toBe(false);
      for (const [name, bound] of Object.entries(result.bounds)) {
        expect(bound.peakBytes, name).toBeLessThan(4 * 1024 * 1024);
        expect(bound.ms, name).toBeLessThan(1000);
      }
      console.log(`[logpoint corpus] Python ${result.python} bounds: ${JSON.stringify(result.bounds)}`);
    });
  });
});
