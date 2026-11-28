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
 * - a failure of the checker itself (its recursion limit) is never a verdict:
 *   the message goes as written;
 * - the bounds: the worst message the digit and width bounds allow peaks under
 *   4 MB and 1 s, and the review's 28.6 MB message is declined.
 *
 * The expectations are recorded per Python minor version (the f-string grammar
 * changed in 3.12); an interpreter with none recorded fails here rather than
 * passing on the invariants alone. MCP_LOGPOINT_PYTHONS names the interpreters
 * (see logpoint-interpreters.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PYTHON_LOGPOINT_CHECKER_SOURCE } from '@debugmcp/shared';
import { interpretersUnderTest, minorOf, type InterpreterUnderTest } from './logpoint-interpreters.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(here, 'logpoint-corpus');
const named = Boolean(process.env.MCP_LOGPOINT_PYTHONS);
const interpreters = interpretersUnderTest();
const runnable = interpreters.filter((i) => i.version !== undefined);

interface Expectation {
  status: string;
  wire?: string;
  assigns?: string[];
  envs?: Record<string, { asWritten: string | null; sent?: string | null; assignedAsWritten?: Record<string, string>; assignedSent?: Record<string, string> }>;
  line?: string | null;
}
interface CorpusRow { id: string; msg: string; expect: Record<string, Expectation> }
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
    const minor = minorOf(interpreter.version!);

    beforeAll(() => {
      result = emulate(interpreter);
      console.log(`[logpoint corpus] Python ${result.python}, debugpy ${result.debugpy}: emulated in ${result.seconds} s`);
    }, 900_000);

    it('has expectations recorded for this interpreter', () => {
      expect(result.error).toBeUndefined();
      expect(Object.keys(corpus[0].expect), `no expectations recorded for Python ${minor}`).toContain(minor);
    });

    it('gives every counterexample its recorded verdict, wire and logs, row by row', () => {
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
      expect(result.extra).toEqual([
        { status: 'rewritten', wire: "100%% {f'{total:.1%}'}", logA: '100% 350.0%' },
        { status: 'runs', wire: null, logA: '10 20 30 40' },
        { status: 'unchecked', wire: null, logA: 'invalid syntax (<string>, line 1)' }
      ]);
    });

    it('never takes a failure of the checker itself for a verdict', () => {
      for (const { verdict } of result.resource) {
        expect(['runs', 'unchecked']).toContain(verdict.status);
        expect(verdict.wire).toBeUndefined();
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
