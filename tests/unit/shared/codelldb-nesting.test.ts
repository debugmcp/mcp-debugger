/**
 * The CodeLLDB 1.12.3 nesting guard (issue #1487, Gemini adversarial review,
 * Major 1): the depth counter, the per-platform limits, and the policies'
 * verdicts on every route that reaches the engine's parsers.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODELLDB_NESTING_LIMITS,
  CobolAdapterPolicy,
  CppAdapterPolicy,
  RustAdapterPolicy,
  checkCodeLldbNesting,
  codelldbNestingDepth,
  type CodeLldbEngineHost
} from '@debugmcp/shared';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WINDOWS: CodeLldbEngineHost = { platform: 'win32', arch: 'x64' };
const LINUX_8M: CodeLldbEngineHost = { platform: 'linux', arch: 'x64', stackLimitBytes: 8 * 1024 * 1024 };
const LINUX_16M: CodeLldbEngineHost = { platform: 'linux', arch: 'x64', stackLimitBytes: 16 * 1024 * 1024 };
const MAC: CodeLldbEngineHost = { platform: 'darwin', arch: 'arm64', stackLimitBytes: null };

/** The measured shapes (the report's table), N levels deep. */
const SIMPLE_SHAPES: Record<string, (n: number) => string> = {
  paren: (n) => '('.repeat(n) + '1' + ')'.repeat(n),
  parenOpen: (n) => '('.repeat(n) + '1',
  bracket: (n) => 'a['.repeat(n) + '0' + ']'.repeat(n),
  bracketOpen: (n) => 'a['.repeat(n) + '0',
  angle: (n) => 'a<'.repeat(n) + 'b' + '>'.repeat(n),
  angleOpen: (n) => 'a<'.repeat(n) + 'b'
};
const NATIVE_SHAPES: Record<string, (n: number) => string> = {
  paren: (n) => '('.repeat(n) + '1' + ')'.repeat(n),
  bracket: (n) => 'a['.repeat(n) + '0' + ']'.repeat(n),
  call: (n) => 'f('.repeat(n) + '1' + ')'.repeat(n),
  cast: (n) => '(int)'.repeat(n) + '1',
  not: (n) => '!'.repeat(n) + '1',
  negSp: (n) => '- '.repeat(n) + '1',
  tilde: (n) => '~'.repeat(n) + '1',
  plusSp: (n) => '+ '.repeat(n) + '1',
  starSp: (n) => '* '.repeat(n) + 'p',
  ampSp: (n) => '& '.repeat(n) + 'count',
  inc: (n) => '++'.repeat(n) + 'count'
};

const WIN_NATIVE = CODELLDB_NESTING_LIMITS['win32-x64'].native;
const WIN_SIMPLE = CODELLDB_NESTING_LIMITS['win32-x64'].simple;
const LIN_NATIVE = CODELLDB_NESTING_LIMITS['linux-x64@8388608'].native;
const LIN_SIMPLE = CODELLDB_NESTING_LIMITS['linux-x64@8388608'].simple;

/** Every shape measured to abort, with the smallest depth it aborted at (its own units). */
const WINDOWS_ABORTS: Array<[string, 'native' | 'simple', (n: number) => string, number]> = [
  ['paren', 'native', NATIVE_SHAPES.paren, 108],
  ['cast', 'native', NATIVE_SHAPES.cast, 111],
  ['call', 'native', NATIVE_SHAPES.call, 149],
  ['bracket', 'native', NATIVE_SHAPES.bracket, 157],
  ['not', 'native', NATIVE_SHAPES.not, 210],
  ['negSp', 'native', NATIVE_SHAPES.negSp, 250],
  ['tilde', 'native', NATIVE_SHAPES.tilde, 250],
  ['plusSp', 'native', NATIVE_SHAPES.plusSp, 250],
  ['starSp', 'native', NATIVE_SHAPES.starSp, 250],
  ['ampSp', 'native', NATIVE_SHAPES.ampSp, 250],
  ['inc', 'native', NATIVE_SHAPES.inc, 250],
  ['sizeof', 'native', (n) => 'sizeof '.repeat(n) + 'count', 105],
  ['statement expression', 'native', (n) => '({'.repeat(n) + '1;' + '})'.repeat(n), 83],
  ['assignment', 'native', (n) => 'count = '.repeat(n) + '1', 290],
  ['flat sum', 'native', (n) => '1+'.repeat(n) + '1', 3250],
  ['flat comma', 'native', (n) => '1,'.repeat(n) + '1', 2500],
  ['cast-minus pairs', 'native', (n) => '(int)-'.repeat(n) + '1', 75],
  ['cast-star pairs', 'native', (n) => '(int)*'.repeat(n) + 'p', 100],
  ['paren-bracket pairs', 'native', (n) => '(a['.repeat(n) + '0' + '])'.repeat(n), 64],
  ['cast-bracket pairs', 'native', (n) => '(int)a['.repeat(n) + '0' + ']'.repeat(n), 65],
  ['paren-plus', 'native', (n) => '(1+'.repeat(n) + '1' + ')'.repeat(n), 99],
  ['paren-times', 'native', (n) => '(2*'.repeat(n) + '1' + ')'.repeat(n), 100],
  ['paren-or', 'native', (n) => '(1||'.repeat(n) + '1' + ')'.repeat(n), 100],
  ['bracket-plus', 'native', (n) => 'a[1+'.repeat(n) + '0' + ']'.repeat(n), 140],
  ['not-index', 'native', (n) => '!a['.repeat(n) + '0' + ']'.repeat(n), 93],
  ['angle', 'simple', SIMPLE_SHAPES.angle, 434],
  ['paren', 'simple', SIMPLE_SHAPES.paren, 884],
  ['bracket', 'simple', SIMPLE_SHAPES.bracket, 1031],
  ['paren-bracket pairs', 'simple', (n) => '(a['.repeat(n) + '0' + '])'.repeat(n), 500]
];

describe('codelldbNestingDepth (weighted)', () => {
  it('counts each construct as its measured share of the stack: every shape reaches the first abort at its own first abort', () => {
    // (A cast's own parentheses add a level while they are open: within one level of 108.)
    expect(codelldbNestingDepth(NATIVE_SHAPES.paren(108), 'native')).toBeCloseTo(108);
    expect(codelldbNestingDepth(NATIVE_SHAPES.cast(109), 'native')).toBeGreaterThanOrEqual(108);
    expect(codelldbNestingDepth(NATIVE_SHAPES.cast(109), 'native')).toBeLessThan(109.1);
    expect(codelldbNestingDepth(NATIVE_SHAPES.not(206), 'native')).toBeCloseTo(108);
    expect(codelldbNestingDepth(SIMPLE_SHAPES.angle(434), 'simple')).toBeCloseTo(434);
    expect(codelldbNestingDepth(SIMPLE_SHAPES.paren(884), 'simple')).toBeCloseTo(434);
    expect(codelldbNestingDepth(SIMPLE_SHAPES.angleOpen(434), 'simple')).toBeCloseTo(434);
    expect(codelldbNestingDepth(SIMPLE_SHAPES.parenOpen(884), 'simple')).toBeCloseTo(434);
  });

  it('refuses every shape measured to abort on Windows x64 at the depth it aborted', () => {
    for (const [name, parser, shape, aborted] of WINDOWS_ABORTS) {
      expect(checkCodeLldbNesting(shape(aborted), parser, WINDOWS).status, `${parser} ${name} at ${aborted}`).toBe('refused');
    }
  });

  it('does not count what the parsers were measured to walk without deepening', () => {
    expect(codelldbNestingDepth('a' + '.b'.repeat(2000), 'simple')).toBe(0);
    expect(codelldbNestingDepth('a' + '::b'.repeat(2000), 'native')).toBe(0);
    expect(codelldbNestingDepth('count' + '[0]'.repeat(2000), 'native')).toBeLessThan(1);
    expect(codelldbNestingDepth('1?'.repeat(1000) + '1' + ':1'.repeat(1000), 'native')).toBeLessThan(1);
    expect(codelldbNestingDepth('{'.repeat(400) + '1' + '}'.repeat(400), 'native')).toBe(0);
    // Simple: prefix operators, casts, calls and flat chains were measured not to deepen it.
    expect(codelldbNestingDepth('!'.repeat(9000) + '1', 'simple')).toBe(0);
    expect(codelldbNestingDepth('1+'.repeat(4900) + '1', 'simple')).toBe(0);
    expect(checkCodeLldbNesting('(int)'.repeat(1900) + '1', 'simple', WINDOWS)).toEqual({ status: 'runs' });
    // With a space, `<` is a comparison to Simple's template parser; and `a<b||c` was measured to survive 1,000.
    expect(codelldbNestingDepth('a < '.repeat(1000) + 'b', 'simple')).toBe(0);
    // A parenthesised name followed by `-` is not taken for a cast (`(count)-(count)-…` survived 1,000).
    expect(checkCodeLldbNesting('(count)' + '-(count)'.repeat(1000), 'native', WINDOWS).status).toBe('runs');
  });

  it('skips literals, and comments in native text', () => {
    expect(codelldbNestingDepth('"' + '('.repeat(5000) + '"', 'simple')).toBe(0);
    expect(codelldbNestingDepth("'('" + ' + x', 'native')).toBeLessThan(1);
    expect(codelldbNestingDepth('"\\"' + '('.repeat(5000) + '"', 'native')).toBe(0);
    expect(codelldbNestingDepth('/* ' + '('.repeat(5000) + ' */ x', 'native')).toBe(0);
    expect(codelldbNestingDepth('x // ' + '('.repeat(5000), 'native')).toBe(0);
  });

  it('is linear and never recurses: 1 MB inputs', () => {
    const megabyte = 1 << 20;
    for (const text of ['('.repeat(megabyte), 'a<'.repeat(megabyte / 2), '!'.repeat(megabyte), '(int)'.repeat(megabyte / 5), ')'.repeat(megabyte), '"'.repeat(megabyte), '1+'.repeat(megabyte / 2), '=('.repeat(megabyte / 2)]) {
      for (const parser of ['simple', 'native'] as const) {
        const started = performance.now();
        codelldbNestingDepth(text, parser);
        expect(performance.now() - started, `${parser} ${text.slice(0, 5)}`).toBeLessThan(2_000);
      }
    }
    const source = fs.readFileSync(path.join(ROOT, 'packages/shared/src/utils/codelldb-nesting.ts'), 'utf8');
    const body = source.slice(source.indexOf('export function codelldbNestingDepth('));
    expect(body.slice(body.indexOf('{')).match(/codelldbNestingDepth\(/g) ?? []).toHaveLength(0);
  });
});

describe('checkCodeLldbNesting: per platform, measured or noted', () => {
  it('Windows x64: refuses from 90 % of the smallest depth that aborted, and reports the real depth', () => {
    expect([WIN_NATIVE.firstAbort, WIN_NATIVE.limit, WIN_SIMPLE.firstAbort, WIN_SIMPLE.limit]).toEqual([108, 97, 434, 390]);
    expect(checkCodeLldbNesting(NATIVE_SHAPES.paren(96), 'native', WINDOWS)).toEqual({ status: 'runs' });
    expect(checkCodeLldbNesting(NATIVE_SHAPES.paren(97), 'native', WINDOWS)).toMatchObject({ status: 'refused', limit: 97, firstAbort: 108, host: 'win32-x64', unit: 'parenthesis' });
    expect(checkCodeLldbNesting(NATIVE_SHAPES.paren(150), 'native', WINDOWS)).toMatchObject({ depth: 150 });
    expect(checkCodeLldbNesting(SIMPLE_SHAPES.angle(389), 'simple', WINDOWS)).toEqual({ status: 'runs' });
    expect(checkCodeLldbNesting(SIMPLE_SHAPES.angle(390), 'simple', WINDOWS)).toMatchObject({ status: 'refused', limit: 390, firstAbort: 434 });
  });

  it('Linux x64 under an 8 MiB stack: its own limits; Clang stops parsing at 256 brackets', () => {
    expect([LIN_NATIVE.firstAbort, LIN_NATIVE.limit, LIN_SIMPLE.firstAbort, LIN_SIMPLE.limit]).toEqual([1146, 1031, 5200, 4680]);
    expect(checkCodeLldbNesting(NATIVE_SHAPES.cast(1030), 'native', LINUX_8M)).toEqual({ status: 'runs' });
    expect(checkCodeLldbNesting(NATIVE_SHAPES.cast(1031), 'native', LINUX_8M)).toMatchObject({ status: 'refused', host: 'linux-x64@8388608' });
    expect(checkCodeLldbNesting(NATIVE_SHAPES.cast(1150), 'native', LINUX_8M).status).toBe('refused');
    expect(checkCodeLldbNesting(SIMPLE_SHAPES.angle(4679), 'simple', LINUX_8M)).toEqual({ status: 'runs' });
    expect(checkCodeLldbNesting(SIMPLE_SHAPES.angle(5200), 'simple', LINUX_8M).status).toBe('refused');
    // Measured: 20,000 nested parentheses or brackets survive on Linux; Clang's own limit ends the parse.
    expect(checkCodeLldbNesting(NATIVE_SHAPES.paren(20000), 'native', LINUX_8M)).toEqual({ status: 'runs' });
    expect(checkCodeLldbNesting(NATIVE_SHAPES.bracket(20000), 'native', LINUX_8M)).toEqual({ status: 'runs' });
    // ...but what sits inside 255 of them still counts (measured: 255 parentheses + 895 casts abort).
    expect(checkCodeLldbNesting('('.repeat(255) + '(int)'.repeat(895) + '1' + ')'.repeat(255), 'native', LINUX_8M).status).toBe('refused');
    expect(checkCodeLldbNesting('!'.repeat(2200) + '1', 'native', LINUX_8M).status).toBe('refused');
  });

  it('on a host whose limit was not measured, refuses nothing and notes a depth from the smallest measured limit up', () => {
    for (const host of [MAC, LINUX_16M, { platform: 'win32', arch: 'arm64' }, undefined]) {
      expect(checkCodeLldbNesting(NATIVE_SHAPES.paren(96), 'native', host)).toEqual({ status: 'runs' });
      expect(checkCodeLldbNesting(NATIVE_SHAPES.paren(97), 'native', host)).toMatchObject({ status: 'unchecked' });
    }
  });
});

describe('the policies refuse an overflowing nesting depth on every route', () => {
  const gate = (engineHost: CodeLldbEngineHost | undefined, runConfig: Record<string, unknown> = {}) => ({ backendVersion: '1.12.3', runConfig, engineHost });
  const deepNat = '/nat ' + NATIVE_SHAPES.paren(97);
  const shallowNat = '/nat ' + NATIVE_SHAPES.paren(96);

  it('evaluate and dataBreakpointInfo (Rust, C++, the COBOL shim)', () => {
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy, CobolAdapterPolicy]) {
      const refuse = policy.logpoints.withholdExpressionFromWire!;
      const reason = refuse({ command: 'evaluate', args: { expression: deepNat, context: 'variables' } }, gate(WINDOWS));
      expect(reason, policy.name).toMatch(/^Refused \(not sent to CodeLLDB 1\.12\.3\): evaluate expression ".*" nests 97 levels deep \(a level is a parenthesis; other constructs count as the share of the stack they take\): CodeLLDB 1\.12\.3 overflows its stack at this nesting depth on win32-x64 \(its native parser aborted the engine at 108 levels there\), and the limit is 97; nest it less deeply\./);
      expect(refuse({ command: 'evaluate', args: { expression: shallowNat, context: 'variables' } }, gate(WINDOWS))).toBeUndefined();
      expect(refuse({ command: 'evaluate', args: { expression: SIMPLE_SHAPES.angle(390), context: 'watch' } }, gate(WINDOWS))).toMatch(/a level is a template argument list; .*Simple parser aborted the engine at 434 levels/);
      // A Simple parenthesis takes half a template list's stack: refused from 795.
      expect(refuse({ command: 'evaluate', args: { expression: SIMPLE_SHAPES.paren(794), context: 'watch' } }, gate(WINDOWS))).toBeUndefined();
      expect(refuse({ command: 'evaluate', args: { expression: SIMPLE_SHAPES.paren(795), context: 'watch' } }, gate(WINDOWS))).toMatch(/Simple parser/);
      expect(refuse({ command: 'dataBreakpointInfo', args: { name: SIMPLE_SHAPES.angle(390) } }, gate(WINDOWS))).toMatch(/^Refused \(not sent to CodeLLDB 1\.12\.3\): dataBreakpointInfo expression /);
      // `/py` survives any depth measured; a repl command never reaches the preparer.
      expect(refuse({ command: 'evaluate', args: { expression: '/py ' + NATIVE_SHAPES.paren(2000), context: 'variables' } }, gate(WINDOWS))).toBeUndefined();
      expect(refuse({ command: 'evaluate', args: { expression: NATIVE_SHAPES.paren(2000), context: 'repl' } }, gate(WINDOWS))).toBeUndefined();
      // Unmeasured host: sent, with the note.
      expect(refuse({ command: 'evaluate', args: { expression: deepNat, context: 'variables' } }, gate(MAC))).toEqual({
        unchecked: expect.stringMatching(/^Not checked: evaluate expression nests 97 levels deep \(a level is a parenthesis\), .* not measured on darwin-arm64@unlimited; sent as written\.$/)
      });
    }
    // Under expressions: native a bare expression is Clang's (C/C++ and COBOL honour the option).
    for (const policy of [CppAdapterPolicy, CobolAdapterPolicy]) {
      expect(policy.logpoints.withholdExpressionFromWire!({ command: 'evaluate', args: { expression: NATIVE_SHAPES.not(190), context: 'variables' } }, gate(WINDOWS, { expressions: 'native' }))).toMatch(/native parser/);
    }
  });

  it('conditions and logpoint fields (Rust, C++), at the wire and at set_breakpoint', () => {
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy]) {
      expect(policy.logpoints.withholdFromWire!({ condition: deepNat }, gate(WINDOWS))).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\): condition ".*" nests 97 levels deep/);
      expect(policy.logpoints.withholdFromWire!({ logMessage: `v={${deepNat}}` }, gate(WINDOWS))).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\): logMessage field ".*" nests 97/);
      expect(policy.logpoints.withholdFromWire!({ condition: shallowNat, logMessage: `v={${shallowNat}}` }, gate(WINDOWS))).toBeUndefined();
      expect(policy.logpoints.validateCondition!(deepNat, undefined, gate(WINDOWS))).toMatchObject({ status: 'refused' });
      expect(policy.logpoints.validate!(`v={${deepNat}}`, undefined, undefined, gate(WINDOWS))).toMatchObject({ status: 'refused' });
    }
    // Rust has no expressions option: Simple, known before launch.
    expect(RustAdapterPolicy.logpoints.validateCondition!(SIMPLE_SHAPES.angle(390), undefined, { backendVersion: '1.12.3', engineHost: WINDOWS })).toMatchObject({ status: 'refused' });
    // C/C++ before launch: an unprefixed text may reach either parser. Simple runs 97 parentheses, so a note only.
    expect(CppAdapterPolicy.logpoints.validateCondition!(NATIVE_SHAPES.paren(97), undefined, { backendVersion: '1.12.3', engineHost: WINDOWS })).toMatchObject({ status: 'unchecked' });
    expect(RustAdapterPolicy.logpoints.validateCondition!(NATIVE_SHAPES.paren(97), undefined, { backendVersion: '1.12.3', engineHost: WINDOWS })).toEqual({ status: 'runs' });
  });

  it('COBOL: a native condition the shim forwards, and a logMessage field it evaluates at the hit', () => {
    const withhold = CobolAdapterPolicy.logpoints.withholdFromWire!;
    expect(withhold({ condition: deepNat }, gate(WINDOWS))).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\): condition /);
    expect(withhold({ condition: shallowNat }, gate(WINDOWS))).toBeUndefined();
    expect(withhold({ logMessage: `v={${deepNat}}` }, gate(WINDOWS))).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\): logMessage field /);
    // A condition over data names is the shim's: CodeLLDB never parses it.
    expect(withhold({ condition: '(((WS-IDX = 1)))' }, gate(WINDOWS))).not.toMatch(/nests/);
  });
});

describe('a "Not checked" nesting note never hides a refusal (advisor review)', () => {
  const mac = { backendVersion: '1.12.3', runConfig: {}, engineHost: MAC };
  const deepNat = '/nat ' + NATIVE_SHAPES.paren(120);

  it('COBOL: a deep native condition on an unmeasured host still lets the logMessage field be refused', () => {
    const verdict = CobolAdapterPolicy.logpoints.withholdFromWire!({ condition: deepNat, logMessage: 'v={x.4294967296}' }, mac);
    expect(verdict).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\): logMessage field /);
    expect(CobolAdapterPolicy.logpoints.withholdFromWire!({ condition: deepNat }, mac)).toEqual({ unchecked: expect.stringMatching(/^Not checked: condition nests 120/) });
  });

  it('Rust and C++: a noted logMessage field does not hide a refused condition, nor the other way round', () => {
    for (const policy of [CppAdapterPolicy, RustAdapterPolicy]) {
      expect(policy.logpoints.withholdFromWire!({ logMessage: `v={${deepNat}}`, condition: 'x.4294967296 == 1' }, mac)).toMatch(/tuple index/);
      expect(policy.logpoints.withholdFromWire!({ logMessage: 'v={x.4294967296}', condition: deepNat }, mac)).toMatch(/^Withheld/);
    }
  });
});

