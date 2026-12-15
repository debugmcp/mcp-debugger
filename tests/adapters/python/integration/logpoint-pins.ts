/**
 * The recorded lines of the logpoint corpus: pins, not the guarantee (issues
 * #1334, #1349).
 *
 * What the check guarantees is asserted against the interpreter itself on any
 * interpreter and debugpy (the properties in logpoint-corpus/emulate.py, and
 * the live test's "what was sent is the checker's own wire"). What a hit logs,
 * word for word, is CPython's wording, recorded per interpreter: a pin.
 *
 * - A pin is keyed by the Python minor version (`3.13`). Not by debugpy's: the
 *   conversion and its unbalanced-braces line are the same in debugpy 1.8.0,
 *   1.8.20 and 1.8.22, and every other word a hit logs is CPython's (the pins
 *   pass on all three). Not by the patch version: the pins recorded on 3.12.13
 *   pass on 3.12.3. What does depend on debugpy is not pinned: whether a live
 *   hit's assignment reaches the running function (on 3.12, debugpy 1.8.0
 *   writes it back and 1.8.20 does not), so the live test asserts instead that
 *   every local a hit changed is one the verdict named; the recorded
 *   assignedAsWritten and assignedSent say what the recording's debugpy did.
 * - An interpreter named explicitly (MCP_LOGPOINT_PYTHONS, as the workflow
 *   does) whose minor version has no pins is a failure: it was named to be
 *   checked. The machine's default interpreter without pins skips the pin
 *   tests, with a reason naming its version, and still runs the properties.
 * - A row whose recorded lines depend on the platform rather than the text
 *   carries `linesDependOn` with the reason (gm-9: how deep the compiler can
 *   go at the hit is the C stack's, so 3.12 and 3.13 log a RecursionError on
 *   Windows and the sum on Linux). Its verdict and wire are pinned, its lines
 *   are not recorded or compared, and the properties hold it as any row.
 * - MCP_LOGPOINT_RECORD=1 records pins instead of comparing them, for the
 *   interpreters named: the corpus test writes the verdicts and the emulated
 *   logs, the live test the live lines. Then run the same files without it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { minorOf } from './logpoint-interpreters.js';

export const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'logpoint-corpus');

/** The interpreters were named (MCP_LOGPOINT_PYTHONS): one without pins is then a failure, not a skip. */
export const interpretersNamed = Boolean(process.env.MCP_LOGPOINT_PYTHONS?.trim());

/** Recording pins instead of comparing them. */
export const recordingPins = process.env.MCP_LOGPOINT_RECORD === '1';

/** The key a pin is recorded under for an interpreter version. */
export const pinKeyOf = (version: string): string => minorOf(version);

interface Pinned { rows: Array<{ expect: Record<string, unknown> }> }

/** Whether both data files hold pins for this key. */
export function hasPins(key: string): boolean {
  return ['corpus.json', 'table.json'].every((file) => {
    const rows = (JSON.parse(fs.readFileSync(path.join(DATA, file), 'utf8')) as Pinned).rows;
    return rows.length > 0 && rows.every((row) => row.expect[key] !== undefined);
  });
}

/** Why the pin tests of an interpreter do not run, or undefined when they do. */
export function pinsSkipReason(version: string): string | undefined {
  if (recordingPins || hasPins(pinKeyOf(version))) return undefined;
  return interpretersNamed
    ? `no pins recorded for Python ${pinKeyOf(version)} (${version}, named explicitly: that is a failure, asserted on its own)`
    : `no pins recorded for Python ${pinKeyOf(version)} (${version}, the machine's default interpreter): pins skipped, properties run`;
}

/** `expect` with its keys in order, so a recorded version lands where a reader looks for it. */
export function sortedExpect<T>(expect: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(expect).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })));
}

/**
 * Rewrite one data file in place, keeping its shape (one-space indent, ASCII,
 * no final newline): `update` changes its rows.
 */
export function updateDataFile<T extends Pinned>(file: string, update: (data: T) => void): void {
  const full = path.join(DATA, file);
  const data = JSON.parse(fs.readFileSync(full, 'utf8')) as T;
  update(data);
  const text = JSON.stringify(data, null, 1).replace(/[^\x00-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  fs.writeFileSync(full, text, 'utf8');
}
