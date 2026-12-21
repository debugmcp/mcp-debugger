/**
 * Unit, override-gate, and vendor-manifest drift tests for the CodeLLDB 1.12.3
 * logpoint refusal guard (issue #1358).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODELLDB_LOGPOINT_PORT_COMMIT,
  CODELLDB_LOGPOINT_PORT_VERSION,
  CODELLDB_OVERRIDE_UNCHECKED_NOTE,
  CODELLDB_VALID_FORMAT_SPECIFIERS,
  checkCodeLldbLogpointMessage,
  extractCodeLldbLogpointFields,
  isLldbEngineOverridden,
  validateCodeLldbLogpoint,
  validateLldbLogpoint
} from '@debugmcp/shared';
import { DEFAULT_CODELLDB_VERSION } from '@debugmcp/codelldb-common';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VENDOR_MANIFEST_PATH = path.join(ROOT, 'packages', 'codelldb-common', 'vendor-manifest.json');

function assertPortVersionMatchesManifest(manifestVersion: string, portVersion: string): void {
  if (manifestVersion !== portVersion) {
    throw new Error(
      `vendor-manifest.json pins CodeLLDB ${manifestVersion}, but codelldb-logpoint.ts was ported from ` +
      `CodeLLDB ${portVersion} (${CODELLDB_LOGPOINT_PORT_COMMIT}). Re-port format_logpoint_message ` +
      `(src/codelldb/src/debug_session/breakpoints.rs) and prepare_with_format ` +
      `(src/codelldb/src/expressions/*.rs) from vadimcn/codelldb v${manifestVersion} — or remove the ` +
      `refusal guard if upstream replaced the unwrap() panic — and update CODELLDB_LOGPOINT_PORT_VERSION.`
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

describe('extractCodeLldbLogpointFields (`breakpoints.rs:488-496, 728-760`)', () => {
  it('returns no fields for plain text, empty/whitespace messages, stray closing braces, and unclosed opening braces', () => {
    expect(extractCodeLldbLogpointFields('')).toEqual([]);
    expect(extractCodeLldbLogpointFields('   \t\n ')).toEqual([]);
    expect(extractCodeLldbLogpointFields('plain message')).toEqual([]);
    expect(extractCodeLldbLogpointFields('stray } closing } braces')).toEqual([]);
    expect(extractCodeLldbLogpointFields('unterminated {x')).toEqual([]);
    expect(extractCodeLldbLogpointFields('{')).toEqual([]);
    // First `{` increments nesting to 1, second `{` to 2, single `}` drops to 1 (never reaches 0).
    expect(extractCodeLldbLogpointFields('open {x and {y}')).toEqual([]);
  });

  it('slices balanced brace groups by raw brace depth without string awareness or {{ escaping', () => {
    expect(extractCodeLldbLogpointFields('a={a} b={b + 1}')).toEqual(['a', 'b + 1']);
    expect(extractCodeLldbLogpointFields('} before {x} after {y')).toEqual(['x']);
    // `{{x}}` reaches depth 2 and closes at the outer `}`, passing `{x}` to prepare_with_format.
    expect(extractCodeLldbLogpointFields('escaped={{x}}')).toEqual(['{x}']);
    expect(extractCodeLldbLogpointFields('empty={}')).toEqual(['']);
    expect(extractCodeLldbLogpointFields('native={${a + b}} py={/py {"k": 1}}')).toEqual([
      '${a + b}',
      '/py {"k": 1}'
    ]);
    // A `}` inside a string closes the outer `{` early because replace_logpoint_expressions counts raw braces.
    expect(extractCodeLldbLogpointFields('quote={"a}b"}')).toEqual(['"a']);
    // Balanced `{b}` inside a string balances back to 0 at the outer `}`.
    expect(extractCodeLldbLogpointFields('quote={"a{b}c"}')).toEqual(['"a{b}c"']);
  });
});

describe('CodeLLDB 1.12.3 expression acceptance and aborting set (`expressions/*.rs`)', () => {
  it('accepts every upstream unit-test expression from simple_expressions.rs, literals.rs, qualified_ident.rs, preprocess.rs, and expression_format.rs', () => {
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
      // literals.rs & qualified_ident.rs
      '{3.}',
      '{3.14}',
      '{.14}',
      '{6.02e23}',
      '{6E-12}',
      '{0B1010}',
      '{0o12}',
      '{trueValue}',
      '{foo :: bar < baz::quox< 3>, 1 +0.234>}',
      '{:: foo :: bar < baz::quox< 3>, 1 +0.234>}',
      '{foo<>}',
      // preprocess.rs python_string
      '{""}',
      "{''}",
      `{"a'aa"}`,
      `{'a"aa'}`,
      `{'aaa\\aaaa'}`,
      `{'aaa\\'aaa'}`,
      '{r"aaa\\aaa"}',
      "{r'aaa\\aaa'}",
      // r"\" passes preprocess_simple_expr (`is_not("\"")` matches `\`) and fails harmlessly in Python compile at hit time
      '{r"\\"}',
      // expression_format.rs
      ...CODELLDB_VALID_FORMAT_SPECIFIERS.map((fmt) => `{foo,${fmt}}`),
      '{foo,[42]}',
      '{foo,x[42]}',
      '{foo,[4294967295]}',
      '{tup.4294967295}',
      // Trailing comma: spec is "", parser returns Ok(("", (None, None))), strips comma
      '{foo,}',
      // integer_literal in Simple does not call unsigned::<u32>, so > u32::MAX literals and index literals survive
      '{99999999999999999999}',
      '{arr[99999999999999999999]}',
      // /nat and /py prefixes (including ones that fail evaluation at hit time without aborting)
      '{/nat result}',
      '{/nat v.len()}',
      '{/nat foo(1, 2)}',
      '{/nat x,x}',
      '{/nat ???}',
      '{/py $x + 1}',
      '{/py f"{$x:#x}"}',
      '{/py {"a": 1}}',
      '{/py 1 +}',
      '{/se x + 1}'
    ];

    for (const msg of upstreamAccepted) {
      expect(validateCodeLldbLogpoint(msg), msg).toBeUndefined();
    }
  });

  it('refuses every input shape that panics prepare_with_format or unsigned in CodeLLDB 1.12.3', () => {
    const aborting: Array<{ message: string; kind: 'invalid_format_specifier' | 'u32_overflow' | 'syntax_error' }> = [
      // Issue #1358 motivating Rust / C++ / Python format specs
      { message: 'result={result:?}', kind: 'syntax_error' },
      { message: 'result={result:#?}', kind: 'syntax_error' },
      { message: 'hex={x:#x}', kind: 'syntax_error' },
      { message: 'hex={x:04x}', kind: 'syntax_error' },
      { message: 'bin={x:#b}', kind: 'syntax_error' },
      { message: 'oct={x:o}', kind: 'syntax_error' },
      { message: 'ptr={p:p}', kind: 'syntax_error' },
      { message: 'float={total:.2f}', kind: 'syntax_error' },
      { message: 'py={x!r}', kind: 'syntax_error' },
      { message: 'py={x=}', kind: 'syntax_error' },
      // Empty braces & doubled/escaped braces
      { message: '{}', kind: 'syntax_error' },
      { message: 'empty={} here', kind: 'syntax_error' },
      { message: '{   }', kind: 'syntax_error' },
      { message: '{{x}}', kind: 'syntax_error' },
      // Unknown format specifiers (including on /nat and /py)
      { message: '{x,z}', kind: 'invalid_format_specifier' },
      { message: '{x,Z}', kind: 'invalid_format_specifier' },
      { message: '{x,X}', kind: 'invalid_format_specifier' },
      { message: '{x,D}', kind: 'invalid_format_specifier' },
      { message: '{x,z[10]}', kind: 'invalid_format_specifier' },
      { message: '{/nat x,z}', kind: 'invalid_format_specifier' },
      { message: '{/py x,z}', kind: 'invalid_format_specifier' },
      { message: '{/py 1,α}', kind: 'invalid_format_specifier' },
      { message: '{/py 1,𝐀}', kind: 'invalid_format_specifier' },
      // Partially parsed comma format stays in Simple expr, where `,` is a syntax error
      { message: '{foo,bar}', kind: 'syntax_error' },
      { message: '{foo, x}', kind: 'syntax_error' },
      { message: '{foo,x [42]}', kind: 'syntax_error' },
      { message: '{,}', kind: 'syntax_error' },
      // u32::MAX + 1 panics inside unsigned (`expressions/mod.rs:30`)
      { message: '{ptr,[4294967296]}', kind: 'u32_overflow' },
      { message: '{ptr,x[99999999999]}', kind: 'u32_overflow' },
      { message: '{/nat ptr,[4294967296]}', kind: 'u32_overflow' },
      { message: '{/nat ptr,[4294967296}', kind: 'u32_overflow' },
      { message: '{tup.4294967296}', kind: 'u32_overflow' },
      // Calls, ternaries, assignments, statements, /cmd in Simple
      { message: '{v.len()}', kind: 'syntax_error' },
      { message: '{foo(1, 2)}', kind: 'syntax_error' },
      { message: '{a ? b : c}', kind: 'syntax_error' },
      { message: '{a = 1}', kind: 'syntax_error' },
      { message: '{a; b}', kind: 'syntax_error' },
      { message: '{x +}', kind: 'syntax_error' },
      { message: '{/se result:?}', kind: 'syntax_error' },
      { message: '{/cmd bt}', kind: 'syntax_error' },
      // String with `}` split early by replace_logpoint_expressions
      { message: '{"a}b"}', kind: 'syntax_error' },
      // nom non-backtracking & combinator edge cases inCodeLLDB 1.12.3
      { message: '{(foo)}', kind: 'syntax_error' },
      { message: '{(foo) + 1}', kind: 'syntax_error' },
      { message: '{(foo*) -3}', kind: 'syntax_error' },
      { message: '{arr[1 + i]}', kind: 'syntax_error' },
      { message: '{r""}', kind: 'syntax_error' },
      { message: "{r''}", kind: 'syntax_error' },
      // r"\"" closes at the first `"` after `\`, leaving trailing `"` unconsumed
      { message: '{r"\\""}', kind: 'syntax_error' },
      { message: '{${}}', kind: 'syntax_error' },
      { message: '{${Foo{x: 1}}}', kind: 'syntax_error' },
      { message: '{a < 3 && b > 4}', kind: 'syntax_error' },
      { message: '{foo<N + 1>}', kind: 'syntax_error' },
      { message: '{not}', kind: 'syntax_error' },
      { message: '{not<int>}', kind: 'syntax_error' },
      { message: '{1e}', kind: 'syntax_error' },
      { message: '{1.5e+}', kind: 'syntax_error' },
      // space0 is only ' ' and '\t', not '\n'
      { message: '{x\n+ 1}', kind: 'syntax_error' }
    ];

    for (const { message, kind } of aborting) {
      const failure = checkCodeLldbLogpointMessage(message);
      expect(failure, message).toBeDefined();
      expect(failure!.kind, message).toBe(kind);
      expect(failure!.reason, message).toContain('logMessage expression {');
    }
  });

  it('words every refusal with the offending field and a working suggestion that the guard itself accepts', () => {
    const cases = [
      { bad: 'result={result:?}', mustContain: '{result}' },
      { bad: 'hex={x:#x}', mustContain: '{x,x}' },
      { bad: 'bin={x:#b}', mustContain: '{x,b}' },
      { bad: 'oct={x:o}', mustContain: '{x,o}' },
      { bad: 'ptr={p:p}', mustContain: '{p,p}' },
      { bad: 'float={total:.2f}', mustContain: '{total,f}' },
      { bad: 'badfmt={x,z}', mustContain: '{x,x}' },
      { bad: 'escaped={{count}}', mustContain: '{count}' },
      { bad: 'empty={}', mustContain: '{x}' },
      { bad: 'parens={(count)}', mustContain: '{count}' },
      { bad: 'call={v.len()}', mustContain: '{/nat v.len()}' },
      { bad: 'arr={ptr,[5000000000]}', mustContain: '{ptr,[64]}' },
      { bad: 'tup={pair.5000000000}', mustContain: '{/nat pair.5000000000}' },
      { bad: 'cmd={/cmd p x}', mustContain: '{/nat p x}' }
    ];

    for (const { bad, mustContain } of cases) {
      const reason = validateCodeLldbLogpoint(bad);
      expect(reason, bad).toBeDefined();
      expect(reason, bad).toContain(mustContain);
      // Every suggested `{...}` form must itself be accepted by the guard!
      expect(validateCodeLldbLogpoint(mustContain), `${bad} -> ${mustContain}`).toBeUndefined();
    }
  });

  it('never overflows the call stack on deeply nested parentheses', () => {
    const deep = `{${'('.repeat(1500)}1${')'.repeat(1500)}}`;
    expect(() => validateCodeLldbLogpoint(deep)).not.toThrow();
    expect(validateCodeLldbLogpoint(deep)).toBeDefined();
  });
});

describe('isLldbEngineOverridden & validateLldbLogpoint (`CODELLDB_PATH` gate, issue #1358)', () => {
  it('stays active (not overridden) when CODELLDB_PATH is unset or empty', () => {
    expect(isLldbEngineOverridden({ env: {} })).toBe(false);
    expect(isLldbEngineOverridden({ env: { CODELLDB_PATH: '' } })).toBe(false);
    expect(validateLldbLogpoint('{result:?}', undefined, undefined, { env: {} })).toMatchObject({
      status: 'refused'
    });
    expect(validateLldbLogpoint('x={x}', undefined, undefined, { env: {} })).toEqual({
      status: 'runs'
    });
  });

  it('passes messages through with an unchecked note when CODELLDB_PATH exists and no vendored binary wins', () => {
    const opts = {
      env: { CODELLDB_PATH: '/custom/codelldb' },
      platform: 'linux' as const,
      arch: 'x64',
      packageRoots: ['/npx/node_modules/@debugmcp/mcp-debugger'],
      exists: (p: string) => p === '/custom/codelldb'
    };
    expect(isLldbEngineOverridden(opts)).toBe(true);
    expect(validateLldbLogpoint('{result:?}', undefined, undefined, opts)).toEqual({
      status: 'unchecked',
      note: CODELLDB_OVERRIDE_UNCHECKED_NOTE
    });
    expect(validateLldbLogpoint('x={x}', undefined, undefined, opts)).toEqual({
      status: 'unchecked',
      note: CODELLDB_OVERRIDE_UNCHECKED_NOTE
    });
  });

  it('keeps the guard active when CODELLDB_PATH does not exist on disk (resolver falls through to pinned platform package)', () => {
    const opts = {
      env: { CODELLDB_PATH: '/missing/codelldb' },
      platform: 'linux' as const,
      arch: 'x64',
      packageRoots: ['/npx/node_modules/@debugmcp/mcp-debugger'],
      exists: () => false
    };
    expect(isLldbEngineOverridden(opts)).toBe(false);
    expect(validateLldbLogpoint('{result:?}', undefined, undefined, opts)).toMatchObject({
      status: 'refused'
    });
  });

  it('keeps the guard active when a vendored CodeLLDB binary exists (repo checkouts and Dockerfile ENV CODELLDB_PATH)', () => {
    const vendored = path.resolve(
      '/app/node_modules/@debugmcp/codelldb-common',
      'vendor',
      'codelldb',
      'linux-x64',
      'adapter',
      'codelldb'
    );
    const opts = {
      env: { CODELLDB_PATH: '/app/node_modules/@debugmcp/codelldb-common/vendor/codelldb/current/adapter/codelldb' },
      platform: 'linux' as const,
      arch: 'x64',
      packageRoots: ['/app/node_modules/@debugmcp/shared', '/app/node_modules/@debugmcp/codelldb-common'],
      exists: (p: string) => p === vendored || p.includes('/current/adapter/codelldb')
    };
    expect(isLldbEngineOverridden(opts)).toBe(false);
    expect(validateLldbLogpoint('{result:?}', undefined, undefined, opts)).toMatchObject({
      status: 'refused'
    });
  });
});
