/**
 * Every place the JDI bridge lets a target thread run goes through one helper
 * per kind of resume, and each helper retires the ids of the threads it lets
 * run (issues #1547, #1295). A raw `resume()` or `dispose()` anywhere else
 * would hand an agent ids that outlive their stop, so the source is read and
 * any such call outside the helpers fails this test.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/adapter-java/java/JdiDapServer.java'
);

/** The helpers allowed to call `resume()` / `dispose()` on JDI mirrors. */
const HELPERS = ['resumeAllThreads', 'resumeOneThread', 'resumeEventSet', 'disposeVm'];

/** Blank out comments and string/char literals, keeping offsets, so neither can hide or fake a call. */
function code(source: string): string {
  return source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    match => match.replace(/[^\n]/g, ' ')
  );
}

/** [start, end) of the body of the method declared with this name. */
function bodyOf(text: string, name: string): [number, number] {
  const declaration = new RegExp(`private\\s+[\\w<>\\[\\], ]+\\s+${name}\\s*\\(`).exec(text);
  if (!declaration) throw new Error(`helper ${name} is not declared in JdiDapServer.java`);
  const open = text.indexOf('{', declaration.index);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return [open, i + 1];
  }
  throw new Error(`unbalanced body for ${name}`);
}

function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

describe('JDI bridge resume sites (#1547)', () => {
  const text = code(fs.readFileSync(SOURCE, 'utf8'));

  it('calls resume() and dispose() only inside the helpers that retire ids', () => {
    // A missing helper counts as an empty body, so every raw call is listed.
    const bodies = HELPERS.flatMap(name => { try { return [bodyOf(text, name)]; } catch { return []; } });
    const raw: string[] = [];
    for (const match of text.matchAll(/\.\s*(resume|dispose)\s*\(\s*\)/g)) {
      const at = match.index!;
      if (!bodies.some(([start, end]) => at >= start && at < end)) {
        raw.push(`line ${lineAt(text, at)}: ${match[0]}`);
      }
    }
    expect(raw, 'raw resume()/dispose() outside the id-retiring helpers').toEqual([]);
  });

  it('each helper retires ids before it lets anything run', () => {
    for (const name of HELPERS) {
      const [start, end] = bodyOf(text, name);
      const body = text.slice(start, end);
      const retire = body.search(/threadResumed\s*\(|allThreadsResumed\s*\(|retireAllIds\s*\(/);
      const run = body.search(/\.\s*(resume|dispose)\s*\(\s*\)/);
      expect(retire, `${name} retires ids`).toBeGreaterThanOrEqual(0);
      expect(run, `${name} resumes`).toBeGreaterThan(retire);
    }
  });
});
