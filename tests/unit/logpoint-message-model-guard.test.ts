/**
 * No TypeScript reads a Python logpoint message (issues #1334, #1349).
 *
 * debugpy splits a logMessage into its text and its `{...}` groups and the
 * program's own interpreter decides what a group means; the Python policy
 * asks that interpreter. A brace scanner over a message anywhere else in the
 * shipped sources is a model of a language that will drift from the
 * language. Four are an engine's own and stay: the JavaScript logpoint
 * compiler (js-debug's message syntax, issue #850), the CodeLLDB 1.12.3
 * refusal guard ported from CodeLLDB's own source (issue #1358), the COBOL
 * logpoint grammar the shim interpolates `{WS-NAME}` with and the COBOL policy
 * reads to guard the engine (one module both import, issue #1487), and the mock adapter, the test
 * engine whose interpolation it is. The Python checker's source is Python, run
 * by the program's interpreter with pydevd's own brace matcher: a raw template
 * literal, not scanned here. This fails when any other module both speaks of
 * logpoints and scans braces.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALLOWED = new Set([
  'packages/shared/src/utils/js-logpoint.ts',
  'packages/shared/src/utils/codelldb-logpoint.ts',
  'packages/shared/src/utils/cobol-logpoint.ts',
  'packages/adapter-mock/src/mock-adapter-process.ts'
]);

/** Source text another language reads: a `String.raw` template literal (the Python checker). */
const FOREIGN_SOURCE = /String\.raw`[\s\S]*?`/g;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') out.push(...sources(full));
    } else if (/\.(ts|mts|cts|js|mjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** A brace scan: a character compared with '{', or a regular expression that splits or matches on an escaped brace. */
const BRACE_SCAN = /(===|!==|==|!=|case)\s*['"`]\{['"`]|['"`]\{['"`]\s*(===|!==|==|!=)|\.(split|match|matchAll|replace|replaceAll)\(\s*\/[^/\n]*\\\{/;
const SPEAKS_OF_LOGPOINTS = /logMessage|logpoint/i;

describe('the logpoint message guard', () => {
  it('finds no brace scanner over a logpoint message outside the two that belong to their languages', () => {
    const roots = [path.join(ROOT, 'src'), ...fs.readdirSync(path.join(ROOT, 'packages')).map((p) => path.join(ROOT, 'packages', p, 'src'))]
      .filter((dir) => fs.existsSync(dir));
    const offenders = roots
      .flatMap(sources)
      .filter((file) => {
        const text = fs.readFileSync(file, 'utf8').replace(FOREIGN_SOURCE, '``');
        return SPEAKS_OF_LOGPOINTS.test(text) && BRACE_SCAN.test(text);
      })
      .map((file) => path.relative(ROOT, file).split(path.sep).join('/'))
      .filter((file) => !ALLOWED.has(file));
    expect(offenders).toEqual([]);
  });

  it('still recognizes the two it allows: the guard is looking at something', () => {
    for (const file of ALLOWED) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      expect(SPEAKS_OF_LOGPOINTS.test(text) && BRACE_SCAN.test(text), file).toBe(true);
    }
  });
});
