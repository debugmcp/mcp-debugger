/**
 * The CodeLLDB 1.12.3 guard reads no definition from the host runtime where
 * the engine has its own (issue #1487 follow-up).
 *
 * Review of PR #1496 found two instances of one category:
 * - the format letter was judged by Node's `\p{Alphabetic}` (Unicode 17 on
 *   Node 24, 15.1 on Node 22.0) instead of rustc 1.91's `char::is_alphabetic`
 *   (Unicode 16);
 * - conditions were trimmed with JS `trim()` instead of Rust's `str::trim`
 *   (they differ in U+0085 and U+FEFF).
 * Both are measured live in the corpus (`codelldb-logpoint-corpus.test.ts`).
 * This file pins the fixed decisions on whatever Node runs it, and fails when a
 * host-dependent construct comes back into the guard's sources.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CODELLDB_UNICODE_VERSION,
  CobolAdapterPolicy,
  CppAdapterPolicy,
  RustAdapterPolicy,
  checkCodeLldbPreparedExpression,
  evaluateCodeLldbCondition,
  isEcmaScriptTrimmed,
  isRustAlphabetic,
  isRustWhitespace,
  trimEcmaScript,
  trimRust,
  validateCodeLldbLogpoint
} from '@debugmcp/shared';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PINNED = { backendVersion: '1.12.3', runConfig: {} };

describe('the guard\'s sources use no host-runtime definition (structural)', () => {
  /** The guard's files, and for lldb-policy-shared.ts only its guard section. */
  const GUARD_SOURCES: Array<{ file: string; from?: string }> = [
    { file: 'packages/shared/src/utils/codelldb-logpoint.ts' },
    { file: 'packages/shared/src/utils/cobol-logpoint.ts' },
    { file: 'src/proxy/engine-wire-funnel.ts' },
    { file: 'packages/shared/src/interfaces/lldb-policy-shared.ts', from: 'export function validateLldbLogpoint(' }
  ];
  /**
   * Each a definition Node supplies from its own Unicode or locale tables.
   * `engine-text.ts` (and the generated `codelldb-unicode-16.ts`) is where the
   * guard spells these out instead, so it is not scanned.
   */
  const HOST_DEPENDENT: Array<[string, RegExp]> = [
    ['a Unicode property escape', /\\[pP]\{/],
    ['a Unicode-aware class escape (\\s \\S \\w \\W \\d \\D \\b \\B)', /\\[sSwWdDbB]/],
    ['String.prototype.trim / trimStart / trimEnd', /\.trim(?:Start|End|Left|Right)?\(/],
    ['case mapping or locale comparison', /\.(?:toLowerCase|toUpperCase|toLocaleLowerCase|toLocaleUpperCase|localeCompare)\(/],
    ['Unicode normalization', /\.normalize\(/],
    ['a host number parser', /\b(?:parseInt|parseFloat|isNaN|Number)\(/],
    ['Intl', /\bIntl\./]
  ];
  /** A regular-expression literal's flags. */
  const REGEX_LITERAL = /(?<![\w)\]'"`])\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/([a-z]*)/g;

  function code(file: string, from?: string): string {
    let text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    if (from !== undefined) {
      const at = text.indexOf(from);
      expect(at, `${file}: anchor ${from}`).toBeGreaterThan(0);
      text = text.slice(at);
    }
    // Comments may name what the code avoids.
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  }

  for (const { file, from } of GUARD_SOURCES) {
    it(`${file}${from ? ' (guard section)' : ''}`, () => {
      const text = code(file, from);
      for (const [what, pattern] of HOST_DEPENDENT) {
        const line = text.split('\n').find((l) => pattern.test(l));
        expect(line, `${file} uses ${what}; use packages/shared/src/utils/engine-text.ts`).toBeUndefined();
      }
      for (const match of text.matchAll(REGEX_LITERAL)) {
        expect(match[1], `${file}: regular expression ${match[0]} has a case-folding or Unicode flag`).not.toMatch(/[iuv]/);
      }
    });
  }

  it('the scan is looking at something: it flags each construct in a sample', () => {
    const sample = ["/^\\p{Alphabetic}$/u", "/\\s+/", "x.trim()", "s.toUpperCase()", "parseInt(s)", "/abc/i"];
    expect(HOST_DEPENDENT.filter(([, p]) => sample.some((l) => p.test(l))).length).toBeGreaterThanOrEqual(5);
    expect([...'/abc/i'.matchAll(REGEX_LITERAL)][0]?.[1]).toBe('i');
  });
});

describe('the engine\'s own tables (engine-text.ts, generated from UCD 16.0.0)', () => {
  it('is Unicode 16, the version of rustc 1.91.0 that CodeLLDB 1.12.3 is built with', () => {
    expect(CODELLDB_UNICODE_VERSION).toBe('16.0.0');
  });

  it('classifies the review\'s letters by Unicode 16 whatever Node ships', () => {
    // New in Unicode 16 (Garay, Kirat Rai): alphabetic to the engine.
    expect(isRustAlphabetic(0x10d50)).toBe(true);
    expect(isRustAlphabetic(0x16d43)).toBe(true);
    // New in Unicode 17 (Sidetic, Tolong Siki): unassigned, not alphabetic, to the engine.
    expect(isRustAlphabetic(0x10940)).toBe(false);
    expect(isRustAlphabetic(0x11db0)).toBe(false);
    // Long-standing letters, ASCII and astral.
    for (const cp of [0x41, 0x7a, 0xe9, 0x2b0, 0x4e2d, 0x1d400]) expect(isRustAlphabetic(cp), cp.toString(16)).toBe(true);
    for (const cp of [0x30, 0x5f, 0x2c, 0x5b, 0x20, 0xd800]) expect(isRustAlphabetic(cp), cp.toString(16)).toBe(false);
  });

  it('Rust\'s White_Space is the PropList set: U+0085 in, U+FEFF out', () => {
    const expected = [0x9, 0xa, 0xb, 0xc, 0xd, 0x20, 0x85, 0xa0, 0x1680, ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000];
    const found: number[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) if (isRustWhitespace(cp)) found.push(cp);
    expect(found).toEqual(expected);
    expect(trimRust('\u0085\uFEFFx\u0085')).toBe('\uFEFFx');
  });

  it('the spelled-out ECMAScript trim is exactly this runtime\'s String.prototype.trim (the shim runs on it)', () => {
    for (let unit = 0; unit <= 0xffff; unit++) {
      const ch = String.fromCharCode(unit);
      expect(isEcmaScriptTrimmed(unit), `U+${unit.toString(16)}`).toBe(`${ch}x`.trim() === 'x');
    }
    expect(trimEcmaScript('\uFEFF\u0085x\uFEFF')).toBe('\u0085x');
  });
});

describe('decisions that depended on the host runtime (Major 1, Major 2)', () => {
  const evaluate = (policy: typeof CppAdapterPolicy | typeof RustAdapterPolicy | typeof CobolAdapterPolicy, expression: string) =>
    policy.logpoints.withholdExpressionFromWire!({ command: 'evaluate', args: { expression, context: 'variables' } }, PINNED);

  it('a format letter new in Unicode 17 is no letter to the engine: sent; one new in Unicode 16 is: refused', () => {
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy, CobolAdapterPolicy]) {
      expect(evaluate(policy, 'count,\u{10940}[4294967296]'), policy.name).toBeUndefined();
      expect(evaluate(policy, 'count,\u{11DB0}[4294967296]'), policy.name).toBeUndefined();
      expect(evaluate(policy, 'count,\u{10D50}[4294967296]'), policy.name).toBeDefined();
      expect(evaluate(policy, 'count,\u{16D43}[4294967296]'), policy.name).toBeDefined();
    }
    // Logpoints: C++ /nat field, COBOL field (sent by the shim as an evaluate).
    expect(validateCodeLldbLogpoint('v={/nat count,\u{10940}[4294967296]}', 'simple')).toBeUndefined();
    expect(validateCodeLldbLogpoint('v={/nat count,\u{10D50}[4294967296]}', 'simple')).toBeDefined();
    expect(CobolAdapterPolicy.logpoints.withholdFromWire!({ logMessage: 'v={x,\u{10940}[4294967296]}' }, PINNED)).toBeUndefined();
    expect(CobolAdapterPolicy.logpoints.withholdFromWire!({ logMessage: 'v={x,\u{10D50}[4294967296]}' }, PINNED)).toBeDefined();
    // Rust logpoint control: Simple fails on the unknown letter anyway, which aborts in a logpoint.
    expect(validateCodeLldbLogpoint('v={result,\u{10940}[4294967296]}', { defaultType: 'simple', supportsNativeExpressions: false })).toBeDefined();
  });

  it('conditions are trimmed as the engine trims them: U+0085 stripped, U+FEFF kept (C++, Rust)', () => {
    const withheld = (policy: typeof CppAdapterPolicy | typeof RustAdapterPolicy | typeof CobolAdapterPolicy, condition: string) =>
      policy.logpoints.withholdFromWire!({ condition }, PINNED);
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy]) {
      expect(withheld(policy, '\u0085count.4294967296 == 1'), policy.name).toBeDefined();
      expect(withheld(policy, '\uFEFFcount.4294967296 == 1'), policy.name).toBeUndefined();
      expect(policy.logpoints.validateCondition!('\u0085count.4294967296 == 1', undefined, PINNED)).toMatchObject({ status: 'refused' });
    }
    // COBOL: the shim's ECMAScript trim strips the BOM first, then the engine's Rust trim strips NEL.
    expect(withheld(CobolAdapterPolicy, '\u0085x.4294967296 == 1')).toBeDefined();
    expect(withheld(CobolAdapterPolicy, '\uFEFFx.4294967296 == 1')).toBeDefined();
    expect(CobolAdapterPolicy.logpoints.validateCondition!('\uFEFFx.4294967296 == 1', undefined, PINNED)).toMatchObject({ status: 'refused' });
    // Native mode: `\u0085/se` is the /se prefix once the engine has trimmed.
    expect(evaluateCodeLldbCondition('\u0085/se count.4294967296', 'native').status).toBe('refused');
  });
});

describe('mutation survivors of the review (M3, M20, M21)', () => {
  it('M3: the format spec is read after the LAST comma', () => {
    expect(checkCodeLldbPreparedExpression('a,b,[4294967296]', 'simple')?.where).toBe('array_length');
    expect(checkCodeLldbPreparedExpression('a,,[4294967296]', 'simple')?.where).toBe('array_length');
    // After the last comma `x` is a valid format, so the spec is fine and Simple fails at the first comma.
    expect(checkCodeLldbPreparedExpression('a,[4294967296],x', 'simple')).toBeUndefined();
  });

  it('M20: a noDebug launch answers dataBreakpointInfo before preparing it: sent', () => {
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy, CobolAdapterPolicy]) {
      const info = (runConfig: Record<string, unknown>) =>
        policy.logpoints.withholdExpressionFromWire!(
          { command: 'dataBreakpointInfo', args: { name: 'result.4294967296' } },
          { backendVersion: '1.12.3', runConfig }
        );
      expect(info({ noDebug: true, request: 'launch' }), policy.name).toBeUndefined();
      expect(info({ request: 'launch' }), policy.name).toBeDefined();
    }
  });

  it('M21: a valid format spec does not stop the Simple parser from reaching the tuple index', () => {
    expect(checkCodeLldbPreparedExpression('count.4294967296,x', 'simple')?.where).toBe('tuple_index');
    expect(checkCodeLldbPreparedExpression('count.4294967296,x', 'native')).toBeUndefined();
  });
});
