/**
 * Unit, engine-version resolution, expression-mode, condition, MIT-notice, and
 * vendor-manifest drift tests for the CodeLLDB 1.12.3 panic guard (issue #1358).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODELLDB_LOGPOINT_PORT_COMMIT,
  CODELLDB_LOGPOINT_PORT_VERSION,
  CODELLDB_VALID_FORMAT_SPECIFIERS,
  CobolAdapterPolicy,
  CppAdapterPolicy,
  RustAdapterPolicy,
  WITHHELD_BREAKPOINT_PREFIX,
  checkCodeLldbLogpointMessage,
  codelldbVersionUncheckedNote,
  evaluateCodeLldbCondition,
  evaluateCodeLldbLogpoint,
  extractCodeLldbLogpointFields,
  formatCppPrelaunchDeferredNote,
  formatLldbWithheldReason,
  isWithheldBreakpointMessage,
  resolveCodeLldbExpressionMode,
  validateCodeLldbCondition,
  validateCodeLldbLogpoint,
  validateLldbCondition,
  validateLldbLogpoint,
  withholdLldbBreakpointFromWire
} from '@debugmcp/shared';
import {
  DEFAULT_CODELLDB_VERSION,
  getCodeLLDBExecutableName,
  getCodeLLDBVersion,
  resolveCodeLLDBExecutableWithSource
} from '@debugmcp/codelldb-common';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VENDOR_MANIFEST_PATH = path.join(ROOT, 'packages', 'codelldb-common', 'vendor-manifest.json');
const PORT_SOURCE_PATH = path.join(ROOT, 'packages', 'shared', 'src', 'utils', 'codelldb-logpoint.ts');

function assertPortVersionMatchesManifest(manifestVersion: string, portVersion: string): void {
  if (manifestVersion !== portVersion) {
    throw new Error(
      `vendor-manifest.json pins CodeLLDB ${manifestVersion}, but codelldb-logpoint.ts was ported from ` +
      `CodeLLDB ${portVersion} (${CODELLDB_LOGPOINT_PORT_COMMIT}). Re-port format_logpoint_message ` +
      `(src/codelldb/src/debug_session/breakpoints.rs) and prepare/prepare_with_format ` +
      `(src/codelldb/src/expressions/*.rs) from vadimcn/codelldb v${manifestVersion} — or remove the ` +
      `refusal guard if upstream replaced the unwrap() panics — and update CODELLDB_LOGPOINT_PORT_VERSION.`
    );
  }
}

describe('CodeLLDB logpoint guard — vendor-manifest drift fence (issue #1358)', () => {
  it('matches the pinned CodeLLDB version in packages/codelldb-common/vendor-manifest.json and codelldb-resolver.ts', () => {
    const manifest = JSON.parse(fs.readFileSync(VENDOR_MANIFEST_PATH, 'utf8')) as {
      codelldb?: { version?: string };
    };
    const manifestVersion = manifest.codelldb?.version ?? '';
    expect(manifestVersion.length).toBeGreaterThan(0);
    expect(() => assertPortVersionMatchesManifest(manifestVersion, CODELLDB_LOGPOINT_PORT_VERSION)).not.toThrow();
    expect(DEFAULT_CODELLDB_VERSION).toBe(CODELLDB_LOGPOINT_PORT_VERSION);
  });

  it('fails loudly with re-porting instructions when the manifest version drifts', () => {
    expect(() => assertPortVersionMatchesManifest('1.13.0', CODELLDB_LOGPOINT_PORT_VERSION)).toThrow(
      /Re-port format_logpoint_message.*vadimcn\/codelldb v1\.13\.0/
    );
  });
});

describe('extractCodeLldbLogpointFields (`breakpoints.rs:472-481, 728-760`)', () => {
  it('returns no fields for plain text, empty/whitespace messages, stray closing braces, and unclosed opening braces', () => {
    expect(extractCodeLldbLogpointFields('')).toEqual([]);
    expect(extractCodeLldbLogpointFields('   \t\n ')).toEqual([]);
    expect(extractCodeLldbLogpointFields('plain message')).toEqual([]);
    expect(extractCodeLldbLogpointFields('stray } closing } braces')).toEqual([]);
    expect(extractCodeLldbLogpointFields('unterminated {x')).toEqual([]);
    expect(extractCodeLldbLogpointFields('{')).toEqual([]);
    expect(extractCodeLldbLogpointFields('open {x and {y}')).toEqual([]);
  });

  it('slices balanced brace groups by raw brace depth without string awareness or {{ escaping', () => {
    expect(extractCodeLldbLogpointFields('a={a} b={b + 1}')).toEqual(['a', 'b + 1']);
    expect(extractCodeLldbLogpointFields('} before {x} after {y')).toEqual(['x']);
    expect(extractCodeLldbLogpointFields('escaped={{x}}')).toEqual(['{x}']);
    expect(extractCodeLldbLogpointFields('empty={}')).toEqual(['']);
    expect(extractCodeLldbLogpointFields('native={${a + b}} py={/py {"k": 1}}')).toEqual([
      '${a + b}',
      '/py {"k": 1}'
    ]);
    expect(extractCodeLldbLogpointFields('quote={"a}b"}')).toEqual(['"a']);
    expect(extractCodeLldbLogpointFields('quote={"a{b}c"}')).toEqual(['"a{b}c"']);
  });
});

describe('CodeLLDB 1.12.3 expression acceptance and aborting set (`expressions/*.rs`)', () => {
  it('accepts every upstream unit-test expression and deep heap-stack nesting without artificial depth caps', () => {
    const upstreamAccepted = [
      // simple_expressions.rs primary_test
      '{ foo}',
      '{ foo::bar  }',
      '{ $foo::bar  }',
      '{  ${foo::bar + 3}  }',
      "{ 'st\ring'  }",
      '{ "string"  }',
      '{  std::numeric_limits<float>::digits }',
      // simple_expressions.rs postfix_test
      '{ foo . bar}',
      '{ foo . 0}',
      '{ foo -> bar}',
      '{ foo . 0 . bar . 42}',
      '{ foo::foo . bar . baz}',
      '{ foo::foo2 . bar [ 32 ] . baz}',
      '{ foo [ 0o77 ]}',
      '{ foo [ bar + 1 ]}',
      '{ (foo + 1)[bar + 2][0].baz}',
      '{foo<bar<1 + 2>}',
      // simple_expressions.rs locical_test & expression_test & cast_test
      '{!true && not false ||True}',
      '{ 12 *2 /  3}',
      '{ 2* 3  *2 *2 /  3}',
      '{ 48 +  3/2}',
      "{ 3 *'foo'/ 4 }",
      '{ 3 *foo::bar/ 4 }',
      '{ 3 *${foo::bar - 13}/ 4 }',
      '{ 1 +  2 }',
      '{ 12 + 6 - 4+  3}',
      '{ 1 + 2*3 + 4}',
      '{ 1 + 2*${foo::bar - 13} + 4 }',
      '{ (  2 )}',
      '{ 2* (  3 + 4 ) }',
      '{ a << 12345}',
      '{ a >> 12345}',
      '{ a >= 12345}',
      '{ a <= 12345}',
      '{ a < 3}',
      '{ a > 3}',
      '{ a == 3}',
      '{ a != 3}',
      '{ a | 1 ^ 2 & 3}',
      '{ a % 2}',
      '{ +a - -b + ~c}',
      '{ a // 12345}',
      '{ 0xff + 0b10}',
      '{  2*2 / ( 5 - 1) + 3}',
      '{2 ** 2 ** 3}',
      '{ 1 + (2 * ${foo::bar - 13}** 4) + 4 }',
      '{ 1 + (2 * $foo::bar.baz[ $quoox ** 4 ] ) + 5 }',
      '{  aa and not b or not True}',
      '{  aa && !b || not True}',
      '{  $and and not $not or not True}',
      '{  true && false}',
      '{ * foo.bar}',
      '{ & foo.bar}',
      '{ & foo->bar}',
      '{ (foo) bar}',
      '{ (foo * &) bar}',
      '{(result)-1.5}',
      '{(result)(result)}',
      '{nothing}',
      '{result ornament}',
      '{true_}',
      // literals.rs & qualified_ident.rs
      '{3.}',
      '{3.14}',
      '{.14}',
      '{6.02e23}',
      '{6E-12}',
      '{6e+12}',
      '{0B1010}',
      '{0o12}',
      '{trueValue}',
      '{foo :: bar < baz::quox< 3>, 1 +0.234>}',
      '{:: foo :: bar < baz::quox< 3>, 1 +0.234>}',
      '{foo<>}',
      '{std::vector<int>::npos}',
      // preprocess.rs python_string
      '{""}',
      "{''}",
      `{"a'aa"}`,
      `{'a"aa'}`,
      `{'aaa\\aaaa'}`,
      `{'aaa\\'aaa'}`,
      '{r"aaa\\aaa"}',
      "{r'aaa\\aaa'}",
      '{r"\\"}',
      // expression_format.rs
      ...CODELLDB_VALID_FORMAT_SPECIFIERS.map((fmt) => `{foo,${fmt}}`),
      '{foo,[08]}',
      '{foo,[09]}',
      '{foo,[42]}',
      '{foo,x[42]}',
      '{foo,[4294967295]}',
      '{tup.09}',
      '{tup.4294967295}',
      '{foo,}',
      '{99999999999999999999}',
      '{arr[99999999999999999999]}',
      // /nat and /py prefixes
      '{/nat }',
      '{/nat ,x}',
      '{/nat result}',
      '{/nat v.len()}',
      '{/nat foo(1, 2)}',
      '{/nat x,x}',
      '{/nat ???}',
      '{/nat result,\u0663}',
      '{/py }',
      '{/py $x + 1}',
      '{/py f"{$x:#x}"}',
      '{/py {"a": 1}}',
      '{/py 1 +}',
      '{/se x + 1}',
      // Deep iterative heap-stack cases (m1 & m2: no 512 cap, no JS RangeError)
      `{${'('.repeat(600)}1${')'.repeat(600)}}`,
      `{${'('.repeat(1500)}1${')'.repeat(1500)}}`,
      `{${'result['.repeat(600)}0${']'.repeat(600)}}`,
      `{${'result['.repeat(2000)}0${']'.repeat(2000)}}`,
      `{${'a<'.repeat(1500)}b${'>'.repeat(1500)}}`
    ];

    for (const msg of upstreamAccepted) {
      expect(validateCodeLldbLogpoint(msg), msg.slice(0, 80)).toBeUndefined();
    }
  });

  it('refuses every input shape that panics prepare_with_format or unsigned in CodeLLDB 1.12.3', () => {
    const aborting: Array<{ message: string; kind: 'invalid_format_specifier' | 'u32_overflow' | 'syntax_error' }> = [
      { message: 'result={result:?}', kind: 'syntax_error' },
      { message: 'dot={result.}', kind: 'syntax_error' },
      { message: 'result={result:#?}', kind: 'syntax_error' },
      { message: 'hex={x:#x}', kind: 'syntax_error' },
      { message: 'hex={x:04x}', kind: 'syntax_error' },
      { message: 'bin={x:#b}', kind: 'syntax_error' },
      { message: 'oct={x:o}', kind: 'syntax_error' },
      { message: 'ptr={p:p}', kind: 'syntax_error' },
      { message: 'float={total:.2f}', kind: 'syntax_error' },
      { message: 'py={x!r}', kind: 'syntax_error' },
      { message: 'py={x=}', kind: 'syntax_error' },
      { message: '{}', kind: 'syntax_error' },
      { message: 'empty={} here', kind: 'syntax_error' },
      { message: '{   }', kind: 'syntax_error' },
      { message: '{{x}}', kind: 'syntax_error' },
      { message: '{{}}', kind: 'syntax_error' },
      { message: '{x,z}', kind: 'invalid_format_specifier' },
      { message: '{x,Z}', kind: 'invalid_format_specifier' },
      { message: '{x,X}', kind: 'invalid_format_specifier' },
      { message: '{x,D}', kind: 'invalid_format_specifier' },
      { message: '{x,z[10]}', kind: 'invalid_format_specifier' },
      { message: '{,z}', kind: 'invalid_format_specifier' },
      { message: '{foo(),z}', kind: 'invalid_format_specifier' },
      { message: '{/nat x,z}', kind: 'invalid_format_specifier' },
      { message: '{/py x,z}', kind: 'invalid_format_specifier' },
      { message: '{/py 1,α}', kind: 'invalid_format_specifier' },
      { message: '{/py 1,\u{10D50}}', kind: 'invalid_format_specifier' },
      { message: '{/py 1,\u2177}', kind: 'invalid_format_specifier' },
      { message: '{foo,bar}', kind: 'syntax_error' },
      { message: '{foo, x}', kind: 'syntax_error' },
      { message: '{foo,x [42]}', kind: 'syntax_error' },
      { message: '{,}', kind: 'syntax_error' },
      { message: '{ptr,[4294967296]}', kind: 'u32_overflow' },
      { message: '{,[4294967296]}', kind: 'u32_overflow' },
      { message: '{ptr,x[99999999999]}', kind: 'u32_overflow' },
      { message: '{/nat ptr,[4294967296]}', kind: 'u32_overflow' },
      { message: '{/nat ptr,[4294967296}', kind: 'u32_overflow' },
      { message: '{tup.4294967296}', kind: 'u32_overflow' },
      { message: '{arr[tup.4294967296]}', kind: 'u32_overflow' },
      { message: '{v.len()}', kind: 'syntax_error' },
      { message: '{foo(1, 2)}', kind: 'syntax_error' },
      { message: '{a ? b : c}', kind: 'syntax_error' },
      { message: '{a = 1}', kind: 'syntax_error' },
      { message: '{a; b}', kind: 'syntax_error' },
      { message: '{x +}', kind: 'syntax_error' },
      { message: '{(1 + 2}', kind: 'syntax_error' },
      { message: '{a + (1 + 2}', kind: 'syntax_error' },
      { message: '{arr[]}', kind: 'syntax_error' },
      { message: '{arr[x + ]}', kind: 'syntax_error' },
      { message: '{arr[x + 1 y]}', kind: 'syntax_error' },
      { message: '{arr[1e]}', kind: 'syntax_error' },
      { message: '{/se }', kind: 'syntax_error' },
      { message: '{/se result:?}', kind: 'syntax_error' },
      { message: '{ /nat result}', kind: 'syntax_error' },
      { message: '{ /py $result}', kind: 'syntax_error' },
      { message: '{ /se result}', kind: 'syntax_error' },
      { message: '{/cmd bt}', kind: 'syntax_error' },
      { message: '{"a}b"}', kind: 'syntax_error' },
      { message: '{"abc\\}', kind: 'syntax_error' },
      { message: '{.x}', kind: 'syntax_error' },
      { message: '{foo::123}', kind: 'syntax_error' },
      { message: '{foo<1,>}', kind: 'syntax_error' },
      { message: '{foo<bar<1,>>}', kind: 'syntax_error' },
      { message: '{résult}', kind: 'syntax_error' },
      { message: '{result.x }', kind: 'syntax_error' },
      { message: '{result.0 }', kind: 'syntax_error' },
      { message: '{(foo)}', kind: 'syntax_error' },
      { message: '{(foo) + 1}', kind: 'syntax_error' },
      { message: '{(result)-1}', kind: 'syntax_error' },
      { message: '{(foo*) -3}', kind: 'syntax_error' },
      { message: `{${'('.repeat(600)}result${')'.repeat(600)}}`, kind: 'syntax_error' },
      { message: '{arr[1 + i]}', kind: 'syntax_error' },
      { message: '{r""}', kind: 'syntax_error' },
      { message: "{r''}", kind: 'syntax_error' },
      { message: '{r"\\""}', kind: 'syntax_error' },
      { message: '{${}}', kind: 'syntax_error' },
      { message: '{${Foo{x: 1}}}', kind: 'syntax_error' },
      { message: '{a < 3 && b > 4}', kind: 'syntax_error' },
      { message: '{foo<N + 1>}', kind: 'syntax_error' },
      { message: '{not}', kind: 'syntax_error' },
      { message: '{not<int>}', kind: 'syntax_error' },
      { message: '{1e}', kind: 'syntax_error' },
      { message: '{2else}', kind: 'syntax_error' },
      { message: '{1.5e+}', kind: 'syntax_error' },
      { message: '{x\n+ 1}', kind: 'syntax_error' }
    ];

    for (const { message, kind } of aborting) {
      const failure = checkCodeLldbLogpointMessage(message);
      expect(failure, message.slice(0, 80)).toBeDefined();
      expect(failure!.kind, message.slice(0, 80)).toBe(kind);
      expect(failure!.reason, message.slice(0, 80)).toContain('logMessage expression {');
    }
  });

  it('produces language-accurate working suggestions on Rust (never /nat calls) and C++ (M4, m4)', () => {
    const cppCases = [
      { bad: 'result={result:?}', mustContain: '{result}' },
      { bad: 'hex={x:#x}', mustContain: '{x,x}' },
      { bad: 'bin={x:#b}', mustContain: '{x,b}' },
      { bad: 'oct={x:o}', mustContain: '{x,o}' },
      { bad: 'ptr={p:p}', mustContain: '{p,p}' },
      { bad: 'float={total:.2f}', mustContain: '{total,f}' },
      { bad: 'badfmt={x,z}', mustContain: '{x,x}' },
      { bad: 'badfmt={,z}', mustContain: '{x,x}' },
      { bad: 'escaped={{count}}', mustContain: '{count}' },
      { bad: 'escaped={{}}', mustContain: '{x}' },
      { bad: 'empty={}', mustContain: '{x}' },
      { bad: 'parens={(count)}', mustContain: '{count}' },
      { bad: 'call={values.size()}', mustContain: '{/nat values.size()}' },
      { bad: 'lead={ /nat result}', mustContain: '{/nat result}', mustNotContain: '{/nat /nat' },
      { bad: 'leadpy={ /py $result}', mustContain: '{/py $result}' },
      { bad: 'leadse={ /se result}', mustContain: '{/se result}' },
      { bad: 'emptyse={/se }', mustContain: '{x}' },
      { bad: 'arr={&result,[5000000000]}', mustContain: '{&result,[1]}' },
      { bad: 'arr={,[5000000000]}', mustContain: '{x,[1]}' },
      { bad: 'tup={pair.5000000000}', mustContain: '{pair.0}', mustNotContain: '/nat pair.5000000000' },
      { bad: 'tup={(a + b).5000000000}', mustContain: '{x.0}', mustNotContain: '/nat' },
      { bad: 'cmd={/cmd p x}', mustContain: '{x}', mustNotContain: '{/nat p x}' }
    ];

    for (const { bad, mustContain, mustNotContain } of cppCases) {
      const reason = validateCodeLldbLogpoint(bad, { defaultType: 'simple', supportsNativeExpressions: true });
      expect(reason, bad).toBeDefined();
      expect(reason, bad).toContain(mustContain);
      if (mustNotContain) {
        expect(reason, bad).not.toContain(mustNotContain);
      }
      expect(
        validateCodeLldbLogpoint(mustContain, { defaultType: 'simple', supportsNativeExpressions: true }),
        `${bad} -> ${mustContain}`
      ).toBeUndefined();
    }
    expect(validateCodeLldbLogpoint('float={total:.2f}', { supportsNativeExpressions: true })).toContain(
      'reinterprets integer bits'
    );

    // Rust suggestions must never offer `/nat` calls (M4: LLDB has no Rust expression evaluator).
    const rustCases = [
      { bad: 'len={numbers.len()}', mustContain: '{numbers}', mustNotContain: '/nat' },
      { bad: 'call={foo(result)}', mustContain: '{x}', mustNotContain: '/nat' },
      { bad: 'parens={(result)}', mustContain: '{result}', mustNotContain: '/nat' },
      { bad: 'lead={ /nat result}', mustContain: '{result}', mustNotContain: '{/nat' },
      { bad: 'lead={ /nat }', mustContain: '{x}', mustNotContain: '{/nat' },
      { bad: 'leadpy={ /py $result}', mustContain: '{/py $result}' },
      { bad: 'cmd={/cmd p result}', mustContain: '{x}', mustNotContain: '/nat' }
    ];

    for (const { bad, mustContain, mustNotContain } of rustCases) {
      const reason = validateCodeLldbLogpoint(bad, { defaultType: 'simple', supportsNativeExpressions: false });
      expect(reason, bad).toBeDefined();
      expect(reason, bad).toContain(mustContain);
      if (mustNotContain) {
        expect(reason, bad).not.toContain(mustNotContain);
      }
      expect(
        validateCodeLldbLogpoint(mustContain, { defaultType: 'simple', supportsNativeExpressions: false }),
        `${bad} -> ${mustContain}`
      ).toBeUndefined();
    }
  });
});

describe('CodeLLDB 1.12.3 breakpoint condition panic guard (`init_bp_actions`, M2)', () => {
  it('refuses Simple postfix .N u32 overflows and accepts syntax errors, floats, /nat, /py, and early errors', () => {
    const panickingConditions = [
      'result.4294967296 == 1',
      '(a + b).99999999999',
      'result.0.4294967296',
      'result.4294967296 + ???',
      '/se result.4294967296 == 1',
      '  /se result.4294967296 == 1  '
    ];
    for (const cond of panickingConditions) {
      const reason = validateCodeLldbCondition(cond, 'simple');
      expect(reason, cond).toBeDefined();
      expect(reason, cond).toContain('exceeds u32::MAX');
      expect(reason, cond).toMatch(/(?:result|x)\.0 == 1/);
    }

    const survivingConditions = [
      '',
      '   \t\n ',
      'result == 40',
      'result:?',
      'foo(result) > 0',
      '1.4294967296 == 1',
      'foo() + result.4294967296',
      '??? + result.4294967296',
      'result,[4294967296]',
      '/nat result.4294967296 == 1',
      '  /nat result.4294967296 == 1  ',
      '/py $result.4294967296 == 1',
      '  /py $result.4294967296 == 1  '
    ];
    for (const cond of survivingConditions) {
      expect(validateCodeLldbCondition(cond, 'simple'), cond).toBeUndefined();
    }

    // Under `expressions: 'native'` or `'python'`, bare `.N` overflow does not run Simple, while `/se ` still panics.
    expect(validateCodeLldbCondition('result.4294967296 == 1', 'native')).toBeUndefined();
    expect(validateCodeLldbCondition('result.4294967296 == 1', 'python')).toBeUndefined();
    expect(validateCodeLldbCondition('/se result.4294967296 == 1', 'native')).toBeDefined();
    expect(validateCodeLldbCondition('/se result.4294967296 == 1', 'python')).toBeDefined();
  });
});

describe('Session expression mode (`expressions` on C++ vs Rust, M1)', () => {
  const pinnedVersion = '1.12.3';

  it('always resolves Rust to simple, and resolves C++ from runConfig or unknown pre-launch', () => {
    expect(resolveCodeLldbExpressionMode(undefined, false)).toBe('simple');
    expect(resolveCodeLldbExpressionMode({ expressions: 'native' }, false)).toBe('simple');
    expect(resolveCodeLldbExpressionMode(undefined, true)).toBe('unknown');
    expect(resolveCodeLldbExpressionMode({}, true)).toBe('simple');
    expect(resolveCodeLldbExpressionMode({ expressions: 'simple' }, true)).toBe('simple');
    expect(resolveCodeLldbExpressionMode({ expressions: 'native' }, true)).toBe('native');
    expect(resolveCodeLldbExpressionMode({ expressions: 'python' }, true)).toBe('python');
  });

  it('defers Simple-only failures on C++ before launch while immediately refusing mode-independent panics', () => {
    const preLaunchGate = { backendVersion: pinnedVersion, runConfig: undefined };

    // Valid Simple expressions pass all three modes -> runs with no deferred warning.
    expect(CppAdapterPolicy.logpoints.validate!('count={count} hex={count,x}', 'count > 0', undefined, preLaunchGate)).toEqual({
      status: 'runs'
    });
    expect(CppAdapterPolicy.logpoints.validateCondition!('count:? == 1', undefined, preLaunchGate)).toEqual({
      status: 'runs'
    });

    // Simple-only failures work under `expressions: 'native'` / `'python'` -> accepted pre-launch on C++
    // with a truthful disclosure naming default `'simple'` mode, the working form, and wire-funnel withholding (P2-2).
    const preLogVerdict = CppAdapterPolicy.logpoints.validate!('r={result:?}', undefined, undefined, preLaunchGate);
    expect(preLogVerdict).toEqual({
      status: 'unchecked',
      note: formatCppPrelaunchDeferredNote(
        validateCodeLldbLogpoint('r={result:?}', { defaultType: 'simple', supportsNativeExpressions: true })!,
        'logpoint'
      )
    });
    expect((preLogVerdict as { note: string }).note).toContain("Under CodeLLDB 1.12.3's default 'simple' expression mode");
    expect((preLogVerdict as { note: string }).note).toContain('{result}');
    expect((preLogVerdict as { note: string }).note).toContain(
      "will be withheld at launch or attach unless 'expressions' is set to 'native' or 'python'"
    );

    const preLogCondVerdict = CppAdapterPolicy.logpoints.validate!(
      'r={result}',
      'result.4294967296 == 1',
      undefined,
      preLaunchGate
    );
    expect(preLogCondVerdict).toEqual({
      status: 'unchecked',
      note: formatCppPrelaunchDeferredNote(
        validateCodeLldbCondition('result.4294967296 == 1', 'simple')!,
        'breakpoint'
      )
    });

    const preCondVerdict = CppAdapterPolicy.logpoints.validateCondition!(
      'result.4294967296 == 1',
      undefined,
      preLaunchGate
    );
    expect(preCondVerdict).toEqual({
      status: 'unchecked',
      note: formatCppPrelaunchDeferredNote(
        validateCodeLldbCondition('result.4294967296 == 1', 'simple')!,
        'breakpoint'
      )
    });

    // Early-INITIALIZING `unavailableChecker` (`backendVersion === undefined`, `gate === undefined`)
    // emits no bogus "version is unknown" verdict while the launch is still starting.
    const unavailableChecker = { ask: async () => ({ ok: false as const, cause: 'initializing' }) };
    expect(
      CppAdapterPolicy.logpoints.validate!('r={result:?}', undefined, unavailableChecker, undefined)
    ).toBeUndefined();
    expect(
      CppAdapterPolicy.logpoints.validateCondition!('result.4294967296 == 1', unavailableChecker, undefined)
    ).toBeUndefined();

    // Wire-funnel withholding (`logpoints.withholdFromWire`, P2-1):
    // When `runConfig` is concrete at DAP-write time (`{}` => `'simple'`), C++ withholds `{result:?}`
    // and `.4294967296`, while `expressions: 'native' | 'python'` lets them through!
    const withheldLog = CppAdapterPolicy.logpoints.withholdFromWire!(
      { logMessage: 'r={result:?}' },
      { backendVersion: pinnedVersion, runConfig: {} }
    ) as string | undefined;
    expect(withheldLog).toBeDefined();
    expect(withheldLog!.startsWith(WITHHELD_BREAKPOINT_PREFIX)).toBe(true);
    expect(isWithheldBreakpointMessage(withheldLog)).toBe(true);
    expect(withheldLog).toBe(
      formatLldbWithheldReason(
        validateCodeLldbLogpoint('r={result:?}', { defaultType: 'simple', supportsNativeExpressions: true })!
      )
    );
    expect(
      CppAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: 'r={result:?}', condition: 'result.4294967296 == 1' },
        { backendVersion: pinnedVersion, runConfig: { expressions: 'native' } }
      )
    ).toBeUndefined();
    expect(
      CppAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: 'r={result:?}', condition: 'result.4294967296 == 1' },
        { backendVersion: pinnedVersion, runConfig: { expressions: 'python' } }
      )
    ).toBeUndefined();
    // Explicit `/se ` and unknown comma formats are still withheld even under `expressions: 'native'`.
    expect(
      CppAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: 'r={/se result:?}' },
        { backendVersion: pinnedVersion, runConfig: { expressions: 'native' } }
      )
    ).toContain('Withheld (not sent to CodeLLDB 1.12.3):');
    expect(
      CppAdapterPolicy.logpoints.withholdFromWire!(
        { condition: '/se result.4294967296 == 1' },
        { backendVersion: pinnedVersion, runConfig: { expressions: 'native' } }
      )
    ).toContain('Withheld (not sent to CodeLLDB 1.12.3):');
    // Non-1.12.3 or unknown engine version is never withheld by the 1.12.3 funnel.
    expect(
      RustAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: 'r={result:?}' },
        { backendVersion: '1.13.0', runConfig: {} }
      )
    ).toBeUndefined();
    expect(
      withholdLldbBreakpointFromWire(
        { logMessage: 'r={result:?}' },
        { backendVersion: null, runConfig: {} },
        { supportsNativeExpressions: false, allowsExpressionsOverride: false }
      )
    ).toBeUndefined();

    // COBOL (`P3-1`): `logMessage` is interpolated by the COBOL shim and never withheld,
    // while unsupported conditions are refused even before the engine mode is known.
    expect(
      CobolAdapterPolicy.logpoints.validate!('total={WS-TOTAL} bad={result:?}', undefined, undefined, {
        backendVersion: pinnedVersion,
        runConfig: {}
      })
    ).toBeUndefined();
    expect(
      CobolAdapterPolicy.logpoints.validate!(
        'total={WS-TOTAL}',
        'x.4294967296 == 1',
        undefined,
        preLaunchGate
      )
    ).toMatchObject({ status: 'unchecked', note: expect.stringContaining('will be withheld') });
    expect(
      CobolAdapterPolicy.logpoints.validateCondition!('x.4294967296 == 1', undefined, {
        backendVersion: pinnedVersion,
        runConfig: {}
      })
    ).toMatchObject({ status: 'refused' });
    expect(
      CobolAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: 'total={WS-TOTAL} bad={result:?}' },
        { backendVersion: pinnedVersion, runConfig: {} }
      )
    ).toBeUndefined();
    expect(
      CobolAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: 'total={WS-TOTAL}', condition: 'x.4294967296 == 1' },
        { backendVersion: pinnedVersion, runConfig: {} }
      )
    ).toContain('Withheld (not sent to CodeLLDB 1.12.3):');
    expect(
      CobolAdapterPolicy.logpoints.withholdFromWire!(
        { condition: 'x.4294967296 == 1' },
        { backendVersion: pinnedVersion, runConfig: { expressions: 'native' } }
      )
    ).toBeUndefined();
    expect(
      CobolAdapterPolicy.logpoints.withholdFromWire!(
        { condition: '/se x.4294967296 == 1' },
        { backendVersion: pinnedVersion, runConfig: { expressions: 'native' } }
      )
    ).toContain('Withheld (not sent to CodeLLDB 1.12.3):');

    // Mode-independent panics (invalid `,fmt`, `,[>u32::MAX]`, explicit `/se `) refuse immediately pre-launch!
    expect(CppAdapterPolicy.logpoints.validate!('bad={result,z}', undefined, undefined, preLaunchGate)).toMatchObject({
      status: 'refused'
    });
    expect(CppAdapterPolicy.logpoints.validate!('ovf={&result,[4294967296]}', undefined, undefined, preLaunchGate)).toMatchObject({
      status: 'refused'
    });
    expect(CppAdapterPolicy.logpoints.validate!('se={/se result:?}', undefined, undefined, preLaunchGate)).toMatchObject({
      status: 'refused'
    });
    expect(CppAdapterPolicy.logpoints.validateCondition!('/se result.4294967296 == 1', undefined, preLaunchGate)).toMatchObject({
      status: 'refused'
    });

    // On Rust, `expressions` is never forwarded, so pre-launch refuses `{result:?}` and `.N` overflow immediately.
    expect(RustAdapterPolicy.logpoints.validate!('r={result:?}', undefined, undefined, preLaunchGate)).toMatchObject({
      status: 'refused'
    });
    expect(RustAdapterPolicy.logpoints.validateCondition!('result.4294967296 == 1', undefined, preLaunchGate)).toMatchObject({
      status: 'refused'
    });
  });

  it('accepts bare {result:?} and {foo(result)} on live C++ runs with expressions: native or python', () => {
    for (const expressions of ['native', 'python'] as const) {
      const gate = { backendVersion: pinnedVersion, runConfig: { expressions } };
      expect(CppAdapterPolicy.logpoints.validate!('r={result:?}', undefined, undefined, gate)).toEqual({
        status: 'runs'
      });
      expect(CppAdapterPolicy.logpoints.validate!('r={foo(result)}', 'result.4294967296 == 1', undefined, gate)).toEqual({
        status: 'runs'
      });
      expect(CppAdapterPolicy.logpoints.validateCondition!('result.4294967296 == 1', undefined, gate)).toEqual({
        status: 'runs'
      });
      // Invalid comma format and explicit `/se ` still abort in every mode and are still refused.
      expect(CppAdapterPolicy.logpoints.validate!('r={result,z}', undefined, undefined, gate)).toMatchObject({
        status: 'refused'
      });
      expect(CppAdapterPolicy.logpoints.validate!('r={/se result:?}', undefined, undefined, gate)).toMatchObject({
        status: 'refused'
      });
      expect(CppAdapterPolicy.logpoints.validateCondition!('/se result.4294967296 == 1', undefined, gate)).toMatchObject({
        status: 'refused'
      });
    }

    expect(evaluateCodeLldbLogpoint('r={result:?}', 'native')).toEqual({ status: 'runs' });
    expect(evaluateCodeLldbCondition('result.4294967296 == 1', 'python')).toEqual({ status: 'runs' });
  });
});

describe('Real CodeLLDB engine-version resolution across install layouts (C1)', () => {
  const tempRoots: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  function writeExecutable(rootDir: string, platform: NodeJS.Platform): string {
    const exe = path.join(rootDir, 'adapter', getCodeLLDBExecutableName(platform));
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, 'stub-codelldb');
    return exe;
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  it('activates the guard on a vendored 1.12.3 tree (with version.json and with vendor fallback)', async () => {
    const pkgRoot = makeTempDir('codelldb-vendored-');
    const vendorRoot = path.join(pkgRoot, 'vendor', 'codelldb', 'linux-x64');
    writeExecutable(vendorRoot, 'linux');
    fs.writeFileSync(path.join(vendorRoot, 'version.json'), JSON.stringify({ version: '1.12.3', platform: 'linux-x64' }));

    const opts = {
      platform: 'linux' as const,
      arch: 'x64',
      packageRoot: pkgRoot,
      env: {},
      resolvePlatformPackageRoot: () => null
    };
    const resolved = await resolveCodeLLDBExecutableWithSource(opts);
    expect(resolved?.source).toBe('vendored');
    const backendVersion = await getCodeLLDBVersion(opts);
    expect(backendVersion).toBe('1.12.3');
    expect(
      RustAdapterPolicy.logpoints.validate!('{result:?}', undefined, undefined, { backendVersion, runConfig: {} })
    ).toMatchObject({ status: 'refused' });

    // Vendored copy without version.json keeps DEFAULT_CODELLDB_VERSION.
    fs.rmSync(path.join(vendorRoot, 'version.json'));
    expect(await getCodeLLDBVersion(opts)).toBe(CODELLDB_LOGPOINT_PORT_VERSION);
  });

  it('activates the guard on an npm platform-package 1.12.3 layout', async () => {
    const emptyPkgRoot = makeTempDir('codelldb-cli-');
    const platformPkg = makeTempDir('codelldb-platpkg-');
    writeExecutable(platformPkg, 'linux');
    fs.writeFileSync(path.join(platformPkg, 'version.json'), JSON.stringify({ version: '1.12.3', platform: 'linux-x64' }));

    const opts = {
      platform: 'linux' as const,
      arch: 'x64',
      packageRoot: emptyPkgRoot,
      env: {},
      resolvePlatformPackageRoot: () => platformPkg
    };
    const resolved = await resolveCodeLLDBExecutableWithSource(opts);
    expect(resolved?.source).toBe('platform-package');
    const backendVersion = await getCodeLLDBVersion(opts);
    expect(backendVersion).toBe('1.12.3');
    expect(
      RustAdapterPolicy.logpoints.validate!('{result:?}', undefined, undefined, { backendVersion, runConfig: {} })
    ).toMatchObject({ status: 'refused' });
  });

  it('activates the guard in the Docker image layout (no /app/vendor, CODELLDB_PATH symlinked to 1.12.3) and on a 1.12.3 VSIX extraction', async () => {
    // Mirrors `/app` in the Docker runtime stage (`scripts/bundle.js:41`, `Dockerfile:108, 113, 243`).
    const appRoot = makeTempDir('codelldb-docker-app-');
    const vendorBase = path.join(appRoot, 'node_modules', '@debugmcp', 'codelldb-common', 'vendor', 'codelldb');
    const archRoot = path.join(vendorBase, 'linux-x64');
    writeExecutable(archRoot, 'linux');
    fs.writeFileSync(path.join(archRoot, 'version.json'), JSON.stringify({ version: '1.12.3', platform: 'linux-x64' }));

    const currentLink = path.join(vendorBase, 'current');
    fs.symlinkSync(archRoot, currentLink, process.platform === 'win32' ? 'junction' : 'dir');
    const dockerCodelldbPath = path.join(currentLink, 'adapter', 'codelldb');

    const dockerOpts = {
      platform: 'linux' as const,
      arch: 'x64',
      packageRoot: appRoot,
      env: { CODELLDB_PATH: dockerCodelldbPath },
      resolvePlatformPackageRoot: () => null
    };
    const resolved = await resolveCodeLLDBExecutableWithSource(dockerOpts);
    expect(resolved).toEqual({ path: dockerCodelldbPath, source: 'env:CODELLDB_PATH' });
    const backendVersion = await getCodeLLDBVersion(dockerOpts);
    expect(backendVersion).toBe('1.12.3');

    expect(
      RustAdapterPolicy.logpoints.validate!('r={result:?}', undefined, undefined, { backendVersion, runConfig: {} })
    ).toMatchObject({ status: 'refused' });
    expect(
      CppAdapterPolicy.logpoints.validate!('r={result:?}', undefined, undefined, { backendVersion, runConfig: {} })
    ).toMatchObject({ status: 'refused' });

    // Also test a raw upstream 1.12.3 VSIX extraction under CODELLDB_PATH (`package.json` name: 'vscode-lldb').
    const vsixRoot = makeTempDir('codelldb-vsix-1123-');
    const vsixExe = writeExecutable(vsixRoot, 'linux');
    fs.writeFileSync(
      path.join(vsixRoot, 'package.json'),
      JSON.stringify({ name: 'vscode-lldb', version: '1.12.3' })
    );
    const vsixVersion = await getCodeLLDBVersion({
      platform: 'linux',
      arch: 'x64',
      packageRoot: appRoot,
      env: { CODELLDB_PATH: vsixExe },
      resolvePlatformPackageRoot: () => null
    });
    expect(vsixVersion).toBe('1.12.3');
    expect(
      RustAdapterPolicy.logpoints.validate!('r={result:?}', undefined, undefined, {
        backendVersion: vsixVersion,
        runConfig: {}
      })
    ).toMatchObject({ status: 'refused' });
  });

  it('passes through with an accurate version note when CODELLDB_PATH points to a different or unversioned build', async () => {
    const emptyPkgRoot = makeTempDir('codelldb-empty-');

    // Different version via version.json (1.13.0)
    const newerRoot = makeTempDir('codelldb-1130-');
    const newerExe = writeExecutable(newerRoot, 'linux');
    fs.writeFileSync(path.join(newerRoot, 'version.json'), JSON.stringify({ version: '1.13.0', platform: 'linux-x64' }));
    const newerVersion = await getCodeLLDBVersion({
      platform: 'linux',
      arch: 'x64',
      packageRoot: emptyPkgRoot,
      env: { CODELLDB_PATH: newerExe },
      resolvePlatformPackageRoot: () => null
    });
    expect(newerVersion).toBe('1.13.0');
    expect(
      RustAdapterPolicy.logpoints.validate!('r={result:?}', undefined, undefined, {
        backendVersion: newerVersion,
        runConfig: {}
      })
    ).toEqual({
      status: 'unchecked',
      note: 'Not checked (resolved CodeLLDB version is 1.13.0; this guard models CodeLLDB 1.12.3); sent as written.'
    });
    expect(
      RustAdapterPolicy.logpoints.validateCondition!('result.4294967296 == 1', undefined, {
        backendVersion: newerVersion,
        runConfig: {}
      })
    ).toEqual({
      status: 'unchecked',
      note: codelldbVersionUncheckedNote('1.13.0')
    });

    // Unversioned hand-placed binary (no version.json, unrelated package.json) -> getCodeLLDBVersion returns null -> 'unknown'
    const customRoot = makeTempDir('codelldb-custom-');
    const customExe = writeExecutable(customRoot, 'linux');
    fs.writeFileSync(path.join(customRoot, 'package.json'), JSON.stringify({ name: 'some-project', version: '9.9.9' }));
    const customVersion = await getCodeLLDBVersion({
      platform: 'linux',
      arch: 'x64',
      packageRoot: emptyPkgRoot,
      env: { CODELLDB_PATH: customExe },
      resolvePlatformPackageRoot: () => null
    });
    expect(customVersion).toBeNull();
    expect(
      validateLldbLogpoint('r={result:?}', undefined, { ask: async () => ({ ok: false, cause: 'n/a' }), backendVersion: customVersion }, undefined, {
        supportsNativeExpressions: false,
        allowsExpressionsOverride: false
      })
    ).toEqual({
      status: 'unchecked',
      note: 'Not checked (resolved CodeLLDB version is unknown; this guard models CodeLLDB 1.12.3); sent as written.'
    });
    expect(
      validateLldbCondition('result.4294967296 == 1', { ask: async () => ({ ok: false, cause: 'n/a' }), backendVersion: customVersion }, undefined, {
        supportsNativeExpressions: true,
        allowsExpressionsOverride: true
      })
    ).toEqual({
      status: 'unchecked',
      note: codelldbVersionUncheckedNote(null)
    });
  });
});

describe('MIT legal notice preservation in bundles and supply-chain disclosures (M5)', () => {
  const REQUIRED_NOTICE_STRINGS = [
    'Copyright (c) 2016 Vadim Chugunov',
    'Permission is hereby granted, free of charge',
    CODELLDB_LOGPOINT_PORT_COMMIT
  ] as const;

  it('preserves the MIT attribution and upstream commit through esbuild minification and in built bundles', async () => {
    const sourceText = fs.readFileSync(PORT_SOURCE_PATH, 'utf8');
    expect(sourceText.startsWith('/*!')).toBe(true);
    for (const needle of REQUIRED_NOTICE_STRINGS) {
      expect(sourceText).toContain(needle);
    }

    // Prove esbuild bundle + minify (`scripts/bundle.js` settings) preserves the `/*!` legal comment.
    const minified = await esbuild.build({
      entryPoints: [PORT_SOURCE_PATH],
      bundle: true,
      minify: true,
      legalComments: 'inline',
      format: 'cjs',
      platform: 'node',
      write: false
    });
    const bundledCode = minified.outputFiles[0]?.text ?? '';
    for (const needle of REQUIRED_NOTICE_STRINGS) {
      expect(bundledCode).toContain(needle);
    }

    // Also verify the emitted build artifacts on disk (`packages/shared/dist` and `packages/mcp-debugger/dist/cli.mjs`).
    for (const builtRelPath of [
      'packages/shared/dist/utils/codelldb-logpoint.js',
      'packages/mcp-debugger/dist/cli.mjs'
    ]) {
      const fullPath = path.join(ROOT, builtRelPath);
      if (fs.existsSync(fullPath)) {
        const builtContent = fs.readFileSync(fullPath, 'utf8');
        for (const needle of REQUIRED_NOTICE_STRINGS) {
          expect(builtContent, `${builtRelPath} missing ${needle}`).toContain(needle);
        }
      }
    }
  });

  it('lists the ported parser in scripts/license-scan/bundled-components.json and SUPPLY-CHAIN-SECURITY.md', () => {
    const bundledJson = fs.readFileSync(
      path.join(ROOT, 'scripts', 'license-scan', 'bundled-components.json'),
      'utf8'
    );
    expect(bundledJson).toContain('codelldb-logpoint.ts');
    expect(bundledJson).toContain('Vadim Chugunov');
    expect(bundledJson).toContain(CODELLDB_LOGPOINT_PORT_COMMIT);

    const supplyChain = fs.readFileSync(path.join(ROOT, 'SUPPLY-CHAIN-SECURITY.md'), 'utf8');
    expect(supplyChain).toContain('packages/shared/src/utils/codelldb-logpoint.ts');
    expect(supplyChain).toContain('Vadim Chugunov');
    expect(supplyChain).toContain(CODELLDB_LOGPOINT_PORT_COMMIT);
  });
});

it('rejects unsupported COBOL conditions by name before launch and on replay', () => {
  const policy = CobolAdapterPolicy.logpoints;
  const condition = 'RX + 2 > 15';
  const gate = { backendVersion: '1.13.0', runConfig: {} };
  expect(policy.validateCondition(condition, undefined, gate)).toMatchObject({ status: 'refused', reason: expect.stringContaining(condition) });
  expect(policy.validate('hi', condition, undefined, gate)).toMatchObject({ status: 'refused' });
  expect(policy.withholdFromWire({ condition }, gate)).toContain(condition);
  expect(policy.validateCondition('WS_CNT IN REC(2) > 1', undefined, gate)).toEqual({ status: 'runs' });
  expect(policy.withholdFromWire({ condition: '/py True' }, gate)).toBeUndefined();
  expect(policy.withholdFromWire({ condition: 'b_18[0] == 82' }, { ...gate, runConfig: { expressions: 'native' } })).toBeUndefined();
  expect(policy.validateCondition('RX > 15', undefined, gate)).toEqual({ status: 'runs' });
});

it.each(['', 'RX', 'RX >', 'RX > 1 OR', 'RX > 1 AND NOT', 'RX > 15.', 'OF = 1', "RX = '\u20ac'", 'RX = SPACE', 'RX = ZERO', '(RX = 1)', "WS-X = 'R", 'RX = 1.2.3', '/nat'])(
  'rejects incomplete or unsupported COBOL grammar %j', condition => {
    expect(CobolAdapterPolicy.logpoints.validateCondition(condition)).toMatchObject({ status: 'refused' });
  }
);
