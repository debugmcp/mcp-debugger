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
import { createHash } from 'node:crypto';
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
import * as unicodeTables from '../../../packages/shared/src/utils/codelldb-unicode-16.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PINNED = { backendVersion: '1.12.3', runConfig: {} };

describe('the guard\'s sources use no host-runtime definition (structural)', () => {
  /** The guard's files, and for lldb-policy-shared.ts only its guard section. */
  const GUARD_SOURCES: Array<{ file: string; from?: string; allow?: string[] }> = [
    { file: 'packages/shared/src/utils/codelldb-logpoint.ts' },
    { file: 'packages/shared/src/utils/cobol-logpoint.ts' },
    { file: 'src/proxy/engine-wire-funnel.ts' },
    { file: 'packages/shared/src/interfaces/lldb-policy-shared.ts', from: 'export function validateLldbLogpoint(' },
    // Gemini review, Minor 3: the COBOL condition parser the shim and the policy share, and the
    // COBOL policy's guard section; and the nesting counter (Major 1).
    // `BigInt` reads a run of ASCII digits (`isDecimalDigit`, 48..57) into a literal's mantissa: a
    // grammar ECMAScript fixes for those characters, with no table of the host's behind it.
    { file: 'packages/shared/src/interfaces/cobol-breakpoint-condition.ts', allow: ['a host number parser'] },
    { file: 'packages/shared/src/interfaces/adapter-policy-cobol.ts', from: 'function validateCondition(' },
    { file: 'packages/shared/src/utils/codelldb-nesting.ts' }
  ];
  /**
   * Each a definition Node supplies from its own Unicode or locale tables.
   * `engine-text.ts` (and the generated `codelldb-unicode-16.ts`) is where the
   * guard spells these out instead, so it is not scanned.
   */
  const HOST_DEPENDENT: Array<{ what: string; pattern: RegExp; sample: string }> = [
    { what: 'a Unicode property escape', pattern: /\\[pP]\{/, sample: '/^\\p{Alphabetic}$/u' },
    { what: 'a Unicode-aware class escape (\\s \\S \\w \\W \\d \\D \\b \\B)', pattern: /\\[sSwWdDbB]/, sample: '/\\s+/' },
    { what: 'String.prototype.trim / trimStart / trimEnd', pattern: /\.trim(?:Start|End|Left|Right)?\(/, sample: 'x.trimStart()' },
    {
      what: 'case mapping or locale comparison',
      pattern: /\.(?:toLowerCase|toUpperCase|toLocaleLowerCase|toLocaleUpperCase|toLocaleString|localeCompare)\(/,
      sample: 's.toUpperCase()'
    },
    { what: 'Unicode normalization', pattern: /\.normalize\(/, sample: 's.normalize()' },
    { what: 'a host number parser', pattern: /\b(?:parseInt|parseFloat|isNaN|isFinite|Number|BigInt)\(|\bNumber\.\w+\(/, sample: 'Number.parseFloat(s)' },
    { what: 'an implicit numeric conversion (~~x, x | 0, x >>> 0, x >> 0)', pattern: /~~|\|\s*0\b|>>>?\s*0\b/, sample: 'const n = s | 0;' },
    { what: 'a unary plus on a value', pattern: /(?:^|[=(,:?]|\breturn)\s*\+(?![+=])\s*[\w$(]/, sample: 'const n = +text;' },
    { what: 'Intl, the locale and Unicode service', pattern: /\bIntl\b/, sample: 'new Intl.Segmenter()' },
    { what: 'a regular expression built at run time (from user text)', pattern: /\bnew\s+RegExp\(|\bRegExp\(/, sample: 'new RegExp(digits)' }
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
    // Import specifiers are paths, not regular expressions.
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/^import .*$/gm, '');
  }

  for (const { file, from, allow = [] } of GUARD_SOURCES) {
    it(`${file}${from ? ' (guard section)' : ''}`, () => {
      const text = code(file, from);
      for (const { what, pattern } of HOST_DEPENDENT.filter((entry) => !allow.includes(entry.what))) {
        const line = text.split('\n').find((l) => pattern.test(l));
        expect(line, `${file} uses ${what}; use packages/shared/src/utils/engine-text.ts`).toBeUndefined();
      }
      for (const match of text.matchAll(REGEX_LITERAL)) {
        expect(match[1], `${file}: regular expression ${match[0]} has a case-folding or Unicode flag`).not.toMatch(/[iuv]/);
      }
    });
  }

  it('the scan is looking at something: each pattern flags its own sample, and plain code passes', () => {
    for (const { what, pattern, sample } of HOST_DEPENDENT) {
      expect(pattern.test(sample), `${what} must flag ${sample}`).toBe(true);
    }
    const plain = ['const end = text.length;', 'if (a + b > c) {', "return input.startsWith('/nat ');", 'x = y + 1;', 'const mid = (low + high) >> 1;'];
    for (const line of plain) {
      expect(HOST_DEPENDENT.filter(({ pattern }) => pattern.test(line)).map(({ what }) => what), line).toEqual([]);
    }
    expect([...'/abc/i'.matchAll(REGEX_LITERAL)][0]?.[1]).toBe('i');
    expect([...'/abc/u'.matchAll(REGEX_LITERAL)][0]?.[1]).toBe('u');
  });
});

describe('the engine\'s own tables (engine-text.ts, generated from UCD 16.0.0)', () => {
  it('each table is exactly what the generator emitted: its digest matches the one written beside it (review pass 2, Minor 1)', () => {
    const tables = {
      RUST_ALPHABETIC_RANGES: unicodeTables.RUST_ALPHABETIC_RANGES,
      RUST_WHITE_SPACE_RANGES: unicodeTables.RUST_WHITE_SPACE_RANGES,
      ECMASCRIPT_TRIM_RANGES: unicodeTables.ECMASCRIPT_TRIM_RANGES
    };
    expect(Object.keys(unicodeTables.CODELLDB_UNICODE_TABLE_SHA256).sort()).toEqual(Object.keys(tables).sort());
    for (const [name, ranges] of Object.entries(tables)) {
      // The generator's canonical serialisation (`tableDigest`): decimal numbers joined by commas.
      const digest = createHash('sha256').update(ranges.join(',')).digest('hex');
      expect(digest, `${name} was edited without scripts/generate-codelldb-unicode-tables.mjs`).toBe(
        unicodeTables.CODELLDB_UNICODE_TABLE_SHA256[name as keyof typeof tables]
      );
      // Well-formed: sorted, inclusive, disjoint, non-adjacent ranges of code points.
      expect(ranges.length % 2, name).toBe(0);
      for (let i = 0; i < ranges.length; i += 2) {
        expect(ranges[i] <= ranges[i + 1] && ranges[i + 1] <= 0x10ffff, `${name}[${i}]`).toBe(true);
        if (i > 0) expect(ranges[i] > ranges[i - 1] + 1, `${name}[${i}] merges with the previous range`).toBe(true);
      }
    }
  });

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

  it('pins shimTrimsCondition itself, apart from any COBOL fallback refusal (Gemini review, M10)', () => {
    // The shim strips U+FEFF (ECMAScript trim); then the engine sees a Simple tuple index past u32::MAX.
    expect(evaluateCodeLldbCondition('\uFEFFx.4294967296 == 1', { defaultType: 'simple', shimTrimsCondition: true }).status).toBe('refused');
    // Without the shim, Rust's trim keeps U+FEFF: a Simple syntax error, which survives.
    expect(evaluateCodeLldbCondition('\uFEFFx.4294967296 == 1', { defaultType: 'simple' }).status).toBe('runs');
    // U+0085 is the other way round: the shim keeps it and the engine strips it, so both refuse.
    expect(evaluateCodeLldbCondition('\u0085x.4294967296 == 1', { defaultType: 'simple', shimTrimsCondition: true }).status).toBe('refused');
    expect(evaluateCodeLldbCondition('\u0085x.4294967296 == 1', { defaultType: 'simple' }).status).toBe('refused');
    // An explicit /se after a BOM is the /se prefix only once the shim has trimmed.
    expect(evaluateCodeLldbCondition('\uFEFF/se x.4294967296', { defaultType: 'native', shimTrimsCondition: true }).status).toBe('refused');
    expect(evaluateCodeLldbCondition('\uFEFF/se x.4294967296', { defaultType: 'native' }).status).toBe('runs');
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

describe('clipped reasons cut on a code-point boundary (review pass 2, Minor 3)', () => {
  /** A lone surrogate anywhere makes the text ill-formed UTF-16. */
  const wellFormed = (text: string): boolean => {
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        i++;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) {
        return false;
      }
    }
    return true;
  };
  const emoji = '\u{1F600}'.repeat(100);

  it('the review\'s input, and every alignment of an astral run against the cut', () => {
    const reasons: Array<[string, string | undefined]> = [];
    reasons.push(['logpoint (review input)', validateCodeLldbLogpoint(`{${emoji}.4294967296}`, 'simple')]);
    for (let pad = 0; pad < 4; pad++) {
      const lead = 'x'.repeat(pad);
      reasons.push([`evaluate tuple pad ${pad}`, checkCodeLldbPreparedExpression(`${lead}x.4294967296 + "${emoji}"`, 'simple')?.reason]);
      reasons.push([`evaluate array pad ${pad}`, checkCodeLldbPreparedExpression(`${lead}"${emoji}",[4294967296]`, 'native')?.reason]);
      reasons.push([`logpoint tuple pad ${pad}`, validateCodeLldbLogpoint(`{${lead}x.4294967296 + "${emoji}"}`, 'simple')]);
      reasons.push([`logpoint syntax pad ${pad}`, validateCodeLldbLogpoint(`{${lead}${emoji}:?}`, 'simple')]);
      reasons.push([`condition pad ${pad}`, evaluateCodeLldbCondition(`${lead}x.4294967296 == "${emoji}"`, 'simple').status === 'refused'
        ? (evaluateCodeLldbCondition(`${lead}x.4294967296 == "${emoji}"`, 'simple') as { failure: { reason: string } }).failure.reason
        : undefined]);
      reasons.push([`wire evaluate pad ${pad}`, CppAdapterPolicy.logpoints.withholdExpressionFromWire!(
        { command: 'evaluate', args: { expression: `${lead}x.4294967296 + "${emoji}"`, context: 'variables' } }, PINNED) as string | undefined]);
      reasons.push([`wire breakpoint pad ${pad}`, CppAdapterPolicy.logpoints.withholdFromWire!({ condition: `${lead}x.4294967296 == "${emoji}"` }, PINNED) as string | undefined]);
      reasons.push([`cobol logpoint pad ${pad}`, CobolAdapterPolicy.logpoints.withholdFromWire!({ logMessage: `v={${lead}x.4294967296 + "${emoji}"}` }, PINNED) as string | undefined]);
    }
    for (const [label, reason] of reasons) {
      expect(reason, label).toBeDefined();
      expect(wellFormed(reason!), `${label}: ${JSON.stringify(reason!.slice(0, 80))}`).toBe(true);
    }
  });
});
