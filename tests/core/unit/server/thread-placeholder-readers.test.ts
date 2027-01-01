/**
 * Who may know that an engine lists non-threads (issue #1643). The engine-wire
 * funnel reads a `threads` answer once, where the adapter's answer enters the
 * server, and every other reader receives a list that holds only threads. So:
 *
 *   (a) an engine's declared placeholders (`AdapterPolicy.threadPlaceholders`)
 *       are read by the funnel alone; policies only declare them;
 *   (b) the reserved field the verdict rides in is named only by the funnel
 *       and the shared module that defines it (and reads it, through
 *       `threadsUnlistedOf`, for `list_threads` and attach verification).
 *
 * Scanned as TypeScript syntax, over src/ and packages/*\/src, so a comment
 * or a test cannot satisfy or break it.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function tsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const sources = [
  ...tsFiles(path.join(ROOT, 'src')),
  ...readdirSync(path.join(ROOT, 'packages')).flatMap((pkg) => tsFiles(path.join(ROOT, 'packages', pkg, 'src')))
].map((file) => ({ rel: path.relative(ROOT, file).replace(/\\/g, '/'), text: readFileSync(file, 'utf8') }));

function visit(text: string, rel: string, onNode: (node: ts.Node) => void): void {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const walk = (node: ts.Node): void => {
    onNode(node);
    ts.forEachChild(node, walk);
  };
  walk(sf);
}

describe('thread placeholders have one reader (issue #1643)', () => {
  it('(a) reads `threadPlaceholders` only in the engine-wire funnel; policies only declare it', () => {
    const readers = new Set<string>();
    const declarers = new Set<string>();
    for (const { rel, text } of sources) {
      if (!text.includes('threadPlaceholders')) continue;
      visit(text, rel, (node) => {
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'threadPlaceholders') readers.add(rel);
        if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === 'threadPlaceholders') readers.add(rel);
        if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'threadPlaceholders') readers.add(rel);
        if ((ts.isPropertyAssignment(node) || ts.isPropertySignature(node)) && node.name.getText() === 'threadPlaceholders') declarers.add(rel);
      });
    }
    expect([...readers].sort()).toEqual(['src/proxy/engine-wire-funnel.ts']);
    expect([...declarers].sort()).toEqual([
      'packages/shared/src/interfaces/adapter-policy-cobol.ts',
      'packages/shared/src/interfaces/adapter-policy-cpp.ts',
      'packages/shared/src/interfaces/adapter-policy-go.ts',
      'packages/shared/src/interfaces/adapter-policy-rust.ts',
      'packages/shared/src/interfaces/adapter-policy.ts'
    ]);
  });

  it('(b) names the reserved verdict field only in the funnel and the shared module that defines and reads it', () => {
    const namers = new Set<string>();
    for (const { rel, text } of sources) {
      if (!text.includes('ENGINE_THREADS_UNLISTED_FIELD') && !text.includes('__mcpDebuggerThreadsUnlisted')) continue;
      visit(text, rel, (node) => {
        if (ts.isIdentifier(node) && node.text === 'ENGINE_THREADS_UNLISTED_FIELD') namers.add(rel);
        if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === '__mcpDebuggerThreadsUnlisted') namers.add(rel);
      });
    }
    expect([...namers].sort()).toEqual([
      'packages/shared/src/index.ts',
      'packages/shared/src/utils/thread-placeholders.ts',
      'src/proxy/engine-wire-funnel.ts'
    ]);
  });
});
