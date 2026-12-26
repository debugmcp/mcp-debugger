/**
 * Deep nesting is noted, never refused (issue #1487): the count, its one
 * threshold, and the note on every route that reaches the pinned engine's
 * parsers.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODELLDB_DEEP_NESTING,
  CobolAdapterPolicy,
  CppAdapterPolicy,
  RustAdapterPolicy,
  codelldbDeepNestingNote,
  codelldbNestingDepth
} from '@debugmcp/shared';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PINNED = { backendVersion: '1.12.3', runConfig: {} };
const parens = (n: number) => '('.repeat(n) + '1' + ')'.repeat(n);
const NOTE = /^Not checked: this .+ nests deeply \(depth \d+\)\. The pinned engine \(CodeLLDB 1\.12\.3\) can overflow its stack on deep nesting; if the session ends here, that is the likely cause\. Sent as written\.$/;

describe('codelldbNestingDepth: the deepest nesting of ( [ { <, nothing else', () => {
  it('counts every opener alike and takes a level off for every closer', () => {
    expect(codelldbNestingDepth(parens(40))).toBe(40);
    expect(codelldbNestingDepth('a['.repeat(40) + '0' + ']'.repeat(40))).toBe(40);
    expect(codelldbNestingDepth('{'.repeat(40) + '}'.repeat(40))).toBe(40);
    expect(codelldbNestingDepth('a<'.repeat(40) + 'b' + '>'.repeat(40))).toBe(40);
    expect(codelldbNestingDepth('(a[a<{'.repeat(10) + '}>])'.repeat(10))).toBe(40);
    expect(codelldbNestingDepth('a' + '[0]'.repeat(2000))).toBe(1);
    expect(codelldbNestingDepth(')))' + '(')).toBe(1);
    // It models nothing: a flat `a<b || …` chain counts every `<` (a harmless false note),
    // and a prefix chain counts nothing (a harmless miss: today's behaviour).
    expect(codelldbNestingDepth('a<b||'.repeat(40) + 'c')).toBe(40);
    expect(codelldbNestingDepth('!'.repeat(1000) + '1')).toBe(0);
  });

  it('skips quoted literals', () => {
    expect(codelldbNestingDepth('"' + '('.repeat(500) + '"')).toBe(0);
    expect(codelldbNestingDepth("'('")).toBe(0);
    expect(codelldbNestingDepth('"\\"' + '('.repeat(500) + '"')).toBe(0);
  });

  it('is one linear pass with no recursion (1 MB inputs)', () => {
    const megabyte = 1 << 20;
    for (const text of ['('.repeat(megabyte), ')'.repeat(megabyte), '"'.repeat(megabyte), '\\'.repeat(megabyte), 'a<'.repeat(megabyte / 2)]) {
      const started = performance.now();
      codelldbNestingDepth(text);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
    const source = fs.readFileSync(path.join(ROOT, 'packages/shared/src/utils/codelldb-nesting.ts'), 'utf8');
    const body = source.slice(source.indexOf('export function codelldbNestingDepth('));
    expect(body.slice(body.indexOf('{'), body.indexOf('\n}\n')).match(/codelldbNestingDepth\(/g) ?? []).toHaveLength(0);
  });

  it('has one threshold, well below every abort measured (the shallowest bracket nesting that aborted was 54)', () => {
    expect(CODELLDB_DEEP_NESTING).toBe(32);
    expect(codelldbDeepNestingNote('condition', parens(31))).toBeUndefined();
    expect(codelldbDeepNestingNote('condition', parens(32))).toMatch(NOTE);
    expect(codelldbDeepNestingNote('condition', parens(32))).toContain('(depth 32)');
  });
});

describe('the policies send a deep text with the note, never refuse it for its depth', () => {
  const deepNat = '/nat ' + parens(120);

  it('evaluate and dataBreakpointInfo (Rust, C++, the COBOL shim)', () => {
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy, CobolAdapterPolicy]) {
      const withhold = policy.logpoints.withholdExpressionFromWire!;
      for (const expression of [deepNat, parens(2000), '/py ' + parens(2000)]) {
        expect(withhold({ command: 'evaluate', args: { expression, context: 'variables' } }, PINNED), policy.name).toEqual({
          unchecked: expect.stringMatching(/^Not checked: this evaluate expression nests deeply/)
        });
      }
      expect(withhold({ command: 'dataBreakpointInfo', args: { name: parens(40) } }, PINNED)).toEqual({
        unchecked: expect.stringMatching(/^Not checked: this dataBreakpointInfo expression nests deeply \(depth 40\)/)
      });
      expect(withhold({ command: 'evaluate', args: { expression: parens(31), context: 'variables' } }, PINNED)).toBeUndefined();
      // A proven abort is still refused, deep or not.
      expect(withhold({ command: 'evaluate', args: { expression: parens(40) + '+x.4294967296', context: 'variables' } }, PINNED)).toMatch(/^Refused/);
      // Another engine version: nothing of the pinned engine's is said.
      expect(withhold({ command: 'evaluate', args: { expression: deepNat, context: 'variables' } }, { backendVersion: '1.13.0', runConfig: {} })).toBeUndefined();
    }
  });

  it('conditions and logpoint fields (Rust, C++): at the wire; set_breakpoint does not refuse them', () => {
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy]) {
      expect(policy.logpoints.withholdFromWire!({ condition: deepNat }, PINNED)).toEqual({ unchecked: expect.stringMatching(/^Not checked: this condition nests deeply \(depth 120\)/) });
      expect(policy.logpoints.withholdFromWire!({ logMessage: `v={${deepNat}}` }, PINNED)).toEqual({ unchecked: expect.stringMatching(/^Not checked: this logMessage field nests deeply/) });
      expect(policy.logpoints.withholdFromWire!({ condition: parens(31), logMessage: `v={${parens(31)}}` }, PINNED)).toBeUndefined();
      expect(policy.logpoints.validateCondition!(deepNat, undefined, PINNED)).toEqual({ status: 'runs' });
      expect(policy.logpoints.validate!(`v={${deepNat}}`, undefined, undefined, PINNED)).toEqual({ status: 'runs' });
      // A note never hides a refusal, either way round.
      expect(policy.logpoints.withholdFromWire!({ logMessage: `v={${deepNat}}`, condition: 'x.4294967296 == 1' }, PINNED)).toMatch(/tuple index/);
      expect(policy.logpoints.withholdFromWire!({ logMessage: 'v={x.4294967296}', condition: deepNat }, PINNED)).toMatch(/^Withheld/);
    }
  });

  it('COBOL: a forwarded native condition, a field the shim evaluates at the hit; a note never hides the field\'s refusal', () => {
    const withhold = CobolAdapterPolicy.logpoints.withholdFromWire!;
    expect(withhold({ condition: deepNat }, PINNED)).toEqual({ unchecked: expect.stringMatching(/^Not checked: this condition nests deeply/) });
    expect(withhold({ logMessage: `v={${deepNat}}` }, PINNED)).toEqual({ unchecked: expect.stringMatching(/^Not checked: this logMessage field nests deeply/) });
    expect(withhold({ condition: deepNat, logMessage: 'v={x.4294967296}' }, PINNED)).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\): logMessage field /);
    // A condition over data names is the shim's: CodeLLDB never parses it, so nothing is said.
    expect(withhold({ condition: 'WS-IDX = 1 OR WS-IDX = 2' }, PINNED)).toBeUndefined();
  });
});
