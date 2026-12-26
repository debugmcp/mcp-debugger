/*!
 * @license MIT
 * CodeLLDB 1.12.3 logpoint and breakpoint-condition panic guard (issue #1358).
 *
 * Ported from CodeLLDB's own logpoint formatter and expression preprocessors so
 * mcp-debugger refuses a `logMessage` or `condition` on behalf of the pinned
 * CodeLLDB 1.12.3 build if and only if sending or hitting that breakpoint would
 * panic and abort/wedge the adapter process.
 *
 * Upstream source:
 *   Repository: https://github.com/vadimcn/codelldb
 *   Release:    v1.12.3
 *   Commit:     62def434dc22c1d77d4837c4d99cddef7ac3338f
 *   Files:
 *     - src/codelldb/src/debug_session/breakpoints.rs
 *       (`make_bp_info` `empty2none` L472-481; `init_bp_actions` `condition`
 *       `expressions::prepare` L598-636; `format_logpoint_message` and
 *       `replace_logpoint_expressions` L725-769, `.unwrap()` at L763)
 *     - src/codelldb/src/expressions/mod.rs
 *       (`ws` L19-26; `unsigned` L28-31, `.unwrap()` at L30; `prepare` L73-81;
 *       `prepare_with_format` L83-95; `get_expression_type` L97-107)
 *     - src/codelldb/src/expressions/expression_format.rs
 *       (`get_expression_format` L23-71)
 *     - src/codelldb/src/expressions/preprocess.rs
 *       (`python_string` L16-33; `native_expr` L36-45;
 *       `preprocess_simple_expr` L48-54; `preprocess_python_expr` L57-80)
 *     - src/codelldb/src/expressions/simple_expressions.rs
 *       (`expression`, `operand`, `prefix`, `binary`, `postfix` L21-120)
 *     - src/codelldb/src/expressions/literals.rs
 *       (`float_literal`, `binary_literal`, `octal_literal`, `hex_literal`,
 *       `decimal_literal`, `integer_literal`, `numeric_literal`,
 *       `boolean_literal` L16-56)
 *     - src/codelldb/src/expressions/qualified_ident.rs
 *       (`ident`, `template_param`, `template_params`, `qident_segment`,
 *       `qualified_ident` L27-67)
 *     - src/codelldb/src/debug_session/variables.rs
 *       (`handle_evaluate` context / console-mode dispatch L423-476;
 *       `handle_evaluate_expression` `prepare_with_format(..).map_err(..)?`
 *       L515-524; issue #1487)
 *     - src/codelldb/src/debug_session.rs
 *       (noDebug bail L425-426; `handle_data_breakpoint_info` expression
 *       branch L1125-1127; default `console_mode: Commands` L177)
 *     - src/codelldb-types/src/lib.rs
 *       (`ConsoleMode` L27-34; `AdapterSettings.console_mode` L178,
 *       `evaluate_for_hovers` L181; `_adapterSettings` L220-222)
 *
 * Upstream license (MIT):
 *
 *   Copyright (c) 2016 Vadim Chugunov
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy
 *   of this software and associated documentation files (the "Software"), to deal
 *   in the Software without restriction, including without limitation the rights
 *   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *   copies of the Software, and to permit persons to whom the Software is
 *   furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *   SOFTWARE.
 */

import { clipUtf16, firstCodePoint, isRustAlphabetic, trimEcmaScript, trimRust } from './engine-text.js';

/** Pinned CodeLLDB release this port models; drift-tested against vendor-manifest.json. */
export const CODELLDB_LOGPOINT_PORT_VERSION = '1.12.3';

/** Exact upstream commit of tag v1.12.3 this port was translated from. */
export const CODELLDB_LOGPOINT_PORT_COMMIT = '62def434dc22c1d77d4837c4d99cddef7ac3338f';

/**
 * Valid single-letter format specifiers in `expression_format.rs:27-43`
 * (`{expr,x}`, `{ptr,x[16]}`, etc.). Case-sensitive: `y` and `Y` are both
 * defined; uppercase `X`, `D`, `F`, etc. are rejected by CodeLLDB.
 */
export const CODELLDB_VALID_FORMAT_SPECIFIERS = [
  'c',
  'h',
  'x',
  'o',
  'd',
  'b',
  'f',
  'p',
  'u',
  's',
  'y',
  'Y'
] as const;

const VALID_FORMAT_SET: ReadonlySet<string> = new Set(CODELLDB_VALID_FORMAT_SPECIFIERS);

/**
 * Whether a run of ASCII digits parses past `u32::MAX` (decimal, leading zeros
 * allowed, as `parse_int::parse::<u32>` reads it). Linear in the run's length:
 * no `BigInt` of an arbitrarily long run (issue #1487).
 */
function exceedsU32(digits: string): boolean {
  let start = 0;
  while (start < digits.length - 1 && digits[start] === '0') {
    start += 1;
  }
  const significant = digits.length - start;
  return significant > 10 || (significant === 10 && digits.slice(start) > '4294967295');
}

export type CodeLldbExpressionType = 'simple' | 'python' | 'native';

/**
 * Session expression mode: `'unknown'` when a C/C++ session has not yet
 * launched or attached (so `expressions` in launch/attach config may still set
 * `'native'` or `'python'`).
 */
export type CodeLldbExpressionMode = CodeLldbExpressionType | 'unknown';

export interface CodeLldbCheckOptions {
  /** Effective CodeLLDB `default_expr_type`, or `'unknown'` before C/C++ launch/attach config is known. */
  defaultType?: CodeLldbExpressionMode;
  /**
   * Whether LLDB's native `/nat` evaluator supports the target's expressions
   * (`true` on C/C++, `false` on Rust where LLDB answers
   * `"Expression evaluation in Rust not supported"`). Defaults to `true`.
   */
  supportsNativeExpressions?: boolean;
  /**
   * The COBOL shim trims a breakpoint `condition` with ECMAScript's `trim`
   * before CodeLLDB trims it with Rust's (issue #1487 follow-up).
   */
  shimTrimsCondition?: boolean;
}

export type CodeLldbLogpointFailure =
  | {
      kind: 'invalid_format_specifier';
      /** Raw text between the outer `{` and `}` that failed. */
      field: string;
      /** The rejected format letter after `,`. */
      specifier: string;
      /** Expression slice before the trailing `,spec` (including any `/nat ` etc. prefix). */
      baseExpr: string;
      reason: string;
    }
  | {
      kind: 'u32_overflow';
      field: string;
      where: 'array_length' | 'tuple_index';
      digits: string;
      baseExpr: string;
      reason: string;
    }
  | {
      kind: 'syntax_error';
      field: string;
      /** Expression body passed to `preprocess_simple_expr` (after prefix & format stripping). */
      expr: string;
      /** Unconsumed tail where `simple_expressions::expression` stopped or failed. */
      tail: string;
      reason: string;
    };

export interface CodeLldbConditionFailure {
  kind: 'condition_u32_overflow';
  condition: string;
  digits: string;
  reason: string;
}

export type CodeLldbLogpointDecision =
  | { status: 'runs' }
  | { status: 'deferred'; failure: CodeLldbLogpointFailure }
  | { status: 'refused'; failure: CodeLldbLogpointFailure };

export type CodeLldbConditionDecision =
  | { status: 'runs' }
  | { status: 'deferred'; failure: CodeLldbConditionFailure }
  | { status: 'refused'; failure: CodeLldbConditionFailure };

/**
 * Determine the effective CodeLLDB `default_expr_type` from a session's active
 * launch/attach configuration (`expressions` in CodeLLDB's launch/attach args).
 *
 * - Rust (`allowsExpressionsOverride === false`): `RustDebugAdapter.transformLaunchConfig`
 *   constructs an explicit allowlist without `expressions` and Rust has no
 *   attach mode, so CodeLLDB's `default_expr_type` is always `'simple'`.
 * - C/C++ (`allowsExpressionsOverride === true`): `CppDebugAdapter` spreads
 *   `...rest` on launch and attach, forwarding `expressions` (`'simple'`,
 *   `'python'`, `'native'`). Before a run's config is known (`runConfig === undefined`),
 *   returns `'unknown'` so pre-launch `set_breakpoint` only refuses
 *   mode-independent panics and defers `Simple`-only checks until launch/attach.
 */
export function resolveCodeLldbExpressionMode(
  runConfig: Readonly<Record<string, unknown>> | undefined,
  allowsExpressionsOverride: boolean
): CodeLldbExpressionMode {
  if (!allowsExpressionsOverride) {
    return 'simple';
  }
  if (runConfig === undefined) {
    return 'unknown';
  }
  const raw = runConfig.expressions;
  if (raw === 'native') {
    return 'native';
  }
  if (raw === 'python') {
    return 'python';
  }
  return 'simple';
}

function normalizeCheckOptions(
  options?: CodeLldbExpressionMode | CodeLldbCheckOptions
): { defaultType: CodeLldbExpressionMode; supportsNativeExpressions: boolean } {
  if (typeof options === 'string') {
    return { defaultType: options, supportsNativeExpressions: true };
  }
  return {
    defaultType: options?.defaultType ?? 'simple',
    supportsNativeExpressions: options?.supportsNativeExpressions ?? true
  };
}

/**
 * Extract the `{...}` slices `format_logpoint_message` passes to
 * `expressions::prepare_with_format` (`breakpoints.rs:472-481, 728-760`).
 *
 * Mirrors `make_bp_info`'s `empty2none` (whitespace-only messages become `None`
 * and never run `format_logpoint_message`) and `replace_logpoint_expressions`:
 * raw `{`/`}` depth counting with no string-quote awareness and no `{{` escape.
 * Stray `}` at depth 0 and unclosed `{` groups (depth > 0 at end of message)
 * never invoke the evaluation closure and therefore never abort CodeLLDB.
 */
export function extractCodeLldbLogpointFields(logMessage: string): string[] {
  // `empty2none` (`breakpoints.rs:473`): Rust `str::trim`.
  const trimmed = trimRust(logMessage);
  if (trimmed.length === 0) {
    return [];
  }
  const fields: string[] = [];
  let start = 0;
  let nesting = 0;
  for (let idx = 0; idx < trimmed.length; idx += 1) {
    const ch = trimmed[idx];
    if (ch === '{') {
      if (nesting === 0) {
        start = idx + 1;
      }
      nesting += 1;
    } else if (ch === '}' && nesting > 0) {
      nesting -= 1;
      if (nesting === 0) {
        fields.push(trimmed.slice(start, idx));
        start = idx + 1;
      }
    }
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Internal nom combinator port (`expressions/*.rs`) — iterative heap stacks
// ---------------------------------------------------------------------------

type ParseResult<T = null> =
  | { status: 'ok'; rest: string; value: T }
  | { status: 'error'; rest: string }
  | { status: 'failure'; rest: string }
  | { status: 'panic'; digits: string; rest: string };

type Parser<T = null> = (input: string) => ParseResult<T>;

const ok = <T>(rest: string, value: T): ParseResult<T> => ({
  status: 'ok',
  rest,
  value
});
const okNull = (rest: string): ParseResult<null> => ({
  status: 'ok',
  rest,
  value: null
});
const errError = (rest: string): ParseResult<never> => ({ status: 'error', rest });
const errFailure = (rest: string): ParseResult<never> => ({ status: 'failure', rest });

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function isIdentContinue(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= '0' && ch <= '9') ||
    ch === '_'
  );
}

/**
 * `nom::character::complete::space0`: zero or more ASCII spaces (`' '`) or
 * horizontal tabs (`'\t'`). Does NOT consume `\n` or `\r`.
 */
function consumeSpace0(input: string): string {
  let i = 0;
  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) {
    i += 1;
  }
  return i === 0 ? input : input.slice(i);
}

/** `expressions/mod.rs:19-26`: `delimited(space0, parser, space0)`. */
function ws<T>(parser: Parser<T>): Parser<T> {
  return (input: string): ParseResult<T> => {
    const r1 = consumeSpace0(input);
    const res = parser(r1);
    if (res.status !== 'ok') {
      return res;
    }
    return ok(consumeSpace0(res.rest), res.value);
  };
}

function tag(literal: string): Parser<string> {
  return (input: string): ParseResult<string> =>
    input.startsWith(literal) ? ok(input.slice(literal.length), literal) : errError(input);
}

function oneOf(chars: string): Parser<string> {
  return (input: string): ParseResult<string> =>
    input.length > 0 && chars.includes(input[0]) ? ok(input.slice(1), input[0]) : errError(input);
}

function opt<T>(parser: Parser<T>): Parser<T | undefined> {
  return (input: string): ParseResult<T | undefined> => {
    const res = parser(input);
    if (res.status === 'error') {
      return ok(input, undefined);
    }
    return res;
  };
}

function pair<A, B>(first: Parser<A>, second: Parser<B>): Parser<[A, B]> {
  return (input: string): ParseResult<[A, B]> => {
    const r1 = first(input);
    if (r1.status !== 'ok') {
      return r1;
    }
    const r2 = second(r1.rest);
    if (r2.status !== 'ok') {
      return r2;
    }
    return ok(r2.rest, [r1.value, r2.value]);
  };
}

function preceded<A, B>(first: Parser<A>, second: Parser<B>): Parser<B> {
  return (input: string): ParseResult<B> => {
    const r1 = first(input);
    if (r1.status !== 'ok') {
      return r1;
    }
    return second(r1.rest);
  };
}

function delimited<A, B, C>(first: Parser<A>, middle: Parser<B>, last: Parser<C>): Parser<B> {
  return (input: string): ParseResult<B> => {
    const r1 = first(input);
    if (r1.status !== 'ok') {
      return r1;
    }
    const r2 = middle(r1.rest);
    if (r2.status !== 'ok') {
      return r2;
    }
    const r3 = last(r2.rest);
    if (r3.status !== 'ok') {
      return r3;
    }
    return ok(r3.rest, r2.value);
  };
}

function alt<T>(...parsers: Array<Parser<T>>): Parser<T> {
  return (input: string): ParseResult<T> => {
    let lastErr: ParseResult<T> = errError(input);
    for (const parser of parsers) {
      const res = parser(input);
      if (res.status !== 'error') {
        return res;
      }
      lastErr = res;
    }
    return lastErr;
  };
}

/**
 * `nom::multi::many0` for element parsers that consume >= 1 char on `'ok'` and
 * only ever return `'ok'` or `'error'` (`oneOf('*&')`, `prefixOp`).
 */
function many0Simple<T>(parser: Parser<T>): (input: string) => { status: 'ok'; rest: string; value: null } {
  return (input: string) => {
    let cur = input;
    for (;;) {
      const res = parser(cur);
      if (res.status !== 'ok') {
        return { status: 'ok', rest: cur, value: null };
      }
      cur = res.rest;
    }
  };
}

/**
 * `expressions/mod.rs:28-31`:
 * `let (rest, s) = digit1(input)?; Ok((rest, parse_int::parse::<u32>(s).unwrap()))`
 *
 * Panics directly inside `unsigned` when `[0-9]+` overflows `u32::MAX`.
 */
function unsigned(input: string): ParseResult<number> {
  let i = 0;
  while (i < input.length && isAsciiDigit(input[i])) {
    i += 1;
  }
  if (i === 0) {
    return errError(input);
  }
  const digits = input.slice(0, i);
  if (exceedsU32(digits)) {
    // `rest` locates the digits for a caller's suggestion without searching for them.
    return { status: 'panic', digits, rest: input.slice(i) };
  }
  // At most 10 significant ASCII digits here: an exact value without a host number parser.
  let value = 0;
  for (let k = 0; k < digits.length; k += 1) {
    value = value * 10 + (digits.charCodeAt(k) - 48);
  }
  return ok(input.slice(i), value);
}

/** `expressions/mod.rs:97-107`: `get_expression_type`. */
function getExpressionType(
  expr: string,
  defaultType: CodeLldbExpressionType
): { prefix: '' | '/nat ' | '/py ' | '/se '; body: string; type: CodeLldbExpressionType } {
  if (expr.startsWith('/nat ')) {
    return { prefix: '/nat ', body: expr.slice(5), type: 'native' };
  }
  if (expr.startsWith('/py ')) {
    return { prefix: '/py ', body: expr.slice(4), type: 'python' };
  }
  if (expr.startsWith('/se ')) {
    return { prefix: '/se ', body: expr.slice(4), type: 'simple' };
  }
  return { prefix: '', body: expr, type: defaultType };
}

/**
 * `verify(anychar, |c| c.is_alphabetic())` in `expression_format.rs:46`:
 * Rust 1.91's `char::is_alphabetic`, from the Unicode 16 table the engine was
 * built with (`engine-text.ts`), never Node's own Unicode tables (issue #1487
 * follow-up: `\p{Alphabetic}` is Unicode 17 on Node 24 and 15.1 on Node 22.0).
 */
function alphabeticChar(input: string): ParseResult<string> {
  const first = firstCodePoint(input);
  if (first === undefined || !isRustAlphabetic(first.cp)) {
    return errError(input);
  }
  return ok(input.slice(first.units), input.slice(0, first.units));
}

const formatSpecParser = pair(
  opt(alphabeticChar),
  opt(delimited(tag('['), unsigned, tag(']')))
);

type ExpressionFormatOutcome =
  | { ok: true; expr: string }
  | { ok: false; kind: 'invalid_format_specifier'; specifier: string; baseExpr: string }
  | { ok: false; kind: 'u32_overflow'; digits: string; baseExpr: string };

/** `expressions/expression_format.rs:23-71`: `get_expression_format`. */
function getExpressionFormat(expr: string): ExpressionFormatOutcome {
  const pos = expr.lastIndexOf(',');
  if (pos === -1) {
    return { ok: true, expr };
  }
  const spec = expr.slice(pos + 1);
  const parsed = formatSpecParser(spec);
  if (parsed.status === 'panic') {
    return { ok: false, kind: 'u32_overflow', digits: parsed.digits, baseExpr: expr.slice(0, pos) };
  }
  if (parsed.status === 'ok' && parsed.rest === '') {
    const [formatCh] = parsed.value;
    if (formatCh !== undefined && !VALID_FORMAT_SET.has(formatCh)) {
      return {
        ok: false,
        kind: 'invalid_format_specifier',
        specifier: formatCh,
        baseExpr: expr.slice(0, pos)
      };
    }
    return { ok: true, expr: expr.slice(0, pos) };
  }
  // Partially parsed: CodeLLDB returns `(expr, FormatSpec::NONE)` unchanged.
  return { ok: true, expr };
}

// --- literals.rs -----------------------------------------------------------

/** `nom::number::complete::recognize_float` (`literals.rs:16-21`). */
function recognizeFloat(input: string): ParseResult<string> {
  let i = 0;
  if (input[i] === '+' || input[i] === '-') {
    i += 1;
  }
  if (isAsciiDigit(input[i])) {
    while (i < input.length && isAsciiDigit(input[i])) {
      i += 1;
    }
    if (input[i] === '.') {
      i += 1;
      while (i < input.length && isAsciiDigit(input[i])) {
        i += 1;
      }
    }
  } else if (input[i] === '.') {
    i += 1;
    if (!isAsciiDigit(input[i])) {
      return errError(input);
    }
    while (i < input.length && isAsciiDigit(input[i])) {
      i += 1;
    }
  } else {
    return errError(input);
  }

  if (input[i] === 'e' || input[i] === 'E') {
    i += 1;
    if (input[i] === '+' || input[i] === '-') {
      i += 1;
    }
    // `cut(digit1)` in nom's `recognize_float` returns `Err::Failure`.
    if (!isAsciiDigit(input[i])) {
      return errFailure(input.slice(i));
    }
    while (i < input.length && isAsciiDigit(input[i])) {
      i += 1;
    }
  }

  return ok(input.slice(i), input.slice(0, i));
}

function floatLiteral(input: string): ParseResult<string> {
  const res = recognizeFloat(input);
  if (res.status !== 'ok') {
    return res;
  }
  const lexeme = res.value;
  if (lexeme.includes('.') || lexeme.includes('e') || lexeme.includes('E')) {
    return res;
  }
  return errError(input);
}

const HEX_LITERAL = /^0[xX][0-9a-fA-F]+/;
const BINARY_LITERAL = /^0[bB][01]+/;
const OCTAL_LITERAL = /^0[oO][0-7]+/;
const DECIMAL_LITERAL = /^[0-9]+/;

function regexParser(pattern: RegExp): Parser<string> {
  return (input: string): ParseResult<string> => {
    const match = pattern.exec(input);
    return match ? ok(input.slice(match[0].length), match[0]) : errError(input);
  };
}

const integerLiteral: Parser<string> = alt(
  regexParser(HEX_LITERAL),
  regexParser(BINARY_LITERAL),
  regexParser(OCTAL_LITERAL),
  regexParser(DECIMAL_LITERAL)
);

const numericLiteral: Parser<string> = alt(floatLiteral, integerLiteral);

const BOOLEAN_WORDS = ['true', 'True', 'false', 'False'] as const;

function booleanLiteral(input: string): ParseResult<string> {
  for (const word of BOOLEAN_WORDS) {
    if (input.startsWith(word) && !isIdentContinue(input[word.length])) {
      return ok(input.slice(word.length), word);
    }
  }
  return errError(input);
}

// --- qualified_ident.rs (iterative heap-stack port) ------------------------

const IDENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*/;
const ident: Parser<string> = regexParser(IDENT_PATTERN);
const NOT_ANGLE_OR_COMMA = /^[^<,>]+/;

type QIdentFrame =
  | { kind: 'qident'; afterIdentRest: string; startLength: number }
  | { kind: 'tparams'; beforeParamRest: string; afterCommaRest?: string };

/**
 * `qualified_ident` is a pure function of the text it starts at. While
 * `parseSimpleExpression` runs, every text it is applied to is a suffix of the
 * one expression, so a suffix's length identifies it: this memo maps it to the
 * length of the rest after the identifier. Without it, an unclosed chain such
 * as `a<b<c<…` is re-parsed from every `<` the binary-operator loop resumes at,
 * which is quadratic (issue #1487 follow-up: 20,000 levels took 15 s).
 */
let qualifiedIdentMemo: Map<number, number> | undefined;

/**
 * Iterative heap-stack port of `qualified_ident.rs:27-67` (`qualified_ident`,
 * `qident_segment`, `template_params`, `template_param`), avoiding JS call-stack
 * recursion so arbitrarily nested `<...>` templates never throw `RangeError`.
 */
function qualifiedIdent(input: string): ParseResult<null> {
  const memo = qualifiedIdentMemo;
  const known = memo?.get(input.length);
  if (known !== undefined) {
    return okNull(input.slice(input.length - known));
  }
  const matchLeadingQIdentHead = (s: string): string | null => {
    const afterColons = s.startsWith('::') ? consumeSpace0(s.slice(2)) : s;
    const m = IDENT_PATTERN.exec(afterColons);
    return m ? afterColons.slice(m[0].length) : null;
  };

  const firstAfterIdent = matchLeadingQIdentHead(input);
  if (firstAfterIdent === null) {
    return errError(input);
  }

  const stack: QIdentFrame[] = [{ kind: 'qident', afterIdentRest: firstAfterIdent, startLength: input.length }];
  let action:
    | { type: 'probe_opt_tparams'; afterIdent: string }
    | { type: 'advance_qident_segments'; segEndRest: string }
    | { type: 'probe_tparam' }
    | { type: 'deliver_qident'; outcome: { ok: true; rest: string } | { ok: false } } = {
    type: 'probe_opt_tparams',
    afterIdent: firstAfterIdent
  };

  for (;;) {
    if (action.type === 'probe_opt_tparams') {
      const afterSpace = consumeSpace0(action.afterIdent);
      if (afterSpace[0] !== '<') {
        action = { type: 'advance_qident_segments', segEndRest: action.afterIdent };
      } else {
        stack.push({ kind: 'tparams', beforeParamRest: afterSpace.slice(1) });
        action = { type: 'probe_tparam' };
      }
      continue;
    }

    if (action.type === 'advance_qident_segments') {
      let cur: string = action.segEndRest;
      let enteredTParams = false;
      for (;;) {
        const r1 = consumeSpace0(cur);
        if (!r1.startsWith('::')) {
          break;
        }
        const r2 = consumeSpace0(r1.slice(2));
        const m = IDENT_PATTERN.exec(r2);
        if (!m) {
          break;
        }
        const afterIdent = r2.slice(m[0].length);
        const afterSpace = consumeSpace0(afterIdent);
        if (afterSpace[0] !== '<') {
          cur = afterIdent;
          continue;
        }
        const top = stack[stack.length - 1] as { kind: 'qident'; afterIdentRest: string };
        top.afterIdentRest = afterIdent;
        stack.push({ kind: 'tparams', beforeParamRest: afterSpace.slice(1) });
        action = { type: 'probe_tparam' };
        enteredTParams = true;
        break;
      }
      if (enteredTParams) {
        continue;
      }
      const done = stack.pop() as { kind: 'qident'; startLength: number };
      memo?.set(done.startLength, cur.length);
      if (stack.length === 0) {
        return okNull(cur);
      }
      action = { type: 'deliver_qident', outcome: { ok: true, rest: cur } };
      continue;
    }

    if (action.type === 'probe_tparam') {
      const tframe = stack[stack.length - 1] as {
        kind: 'tparams';
        beforeParamRest: string;
        afterCommaRest?: string;
      };
      const paramStart = consumeSpace0(tframe.beforeParamRest);
      const knownRest = memo?.get(paramStart.length);
      if (knownRest !== undefined) {
        action = { type: 'deliver_qident', outcome: { ok: true, rest: paramStart.slice(paramStart.length - knownRest) } };
        continue;
      }
      const afterIdent = matchLeadingQIdentHead(paramStart);
      if (afterIdent === null) {
        action = { type: 'deliver_qident', outcome: { ok: false } };
      } else {
        stack.push({ kind: 'qident', afterIdentRest: afterIdent, startLength: paramStart.length });
        action = { type: 'probe_opt_tparams', afterIdent };
      }
      continue;
    }

    // deliver_qident to enclosing 'tparams' frame
    const tframe = stack[stack.length - 1] as {
      kind: 'tparams';
      beforeParamRest: string;
      afterCommaRest?: string;
    };
    let afterParam: string | null = null;
    if (action.outcome.ok) {
      afterParam = consumeSpace0(action.outcome.rest);
    } else {
      const paramStart = consumeSpace0(tframe.beforeParamRest);
      const m = NOT_ANGLE_OR_COMMA.exec(paramStart);
      if (m) {
        afterParam = consumeSpace0(paramStart.slice(m[0].length));
      }
    }

    if (afterParam !== null && afterParam[0] === ',') {
      tframe.afterCommaRest = afterParam;
      tframe.beforeParamRest = afterParam.slice(1);
      action = { type: 'probe_tparam' };
      continue;
    }

    const listEnd =
      afterParam !== null
        ? afterParam
        : tframe.afterCommaRest !== undefined
          ? tframe.afterCommaRest
          : tframe.beforeParamRest;

    stack.pop();
    const parentQIdent = stack[stack.length - 1] as { kind: 'qident'; afterIdentRest: string };
    const segEndRest = listEnd[0] === '>' ? listEnd.slice(1) : parentQIdent.afterIdentRest;
    action = { type: 'advance_qident_segments', segEndRest };
  }
}

// --- preprocess.rs ---------------------------------------------------------

function escapedQuotedString(quote: '"' | "'"): Parser<null> {
  return (input: string): ParseResult<null> => {
    if (input[0] !== quote) {
      return errError(input);
    }
    let i = 1;
    while (i < input.length) {
      const ch = input[i];
      if (ch === '\\') {
        if (i + 1 < input.length) {
          const next = String.fromCodePoint(input.codePointAt(i + 1)!);
          i += 1 + next.length;
          continue;
        }
        // Trailing `\` at EOF falls through `alt` to `none_of(delim)` in Rust,
        // consuming `\` and failing on the missing closing delimiter.
        i += 1;
        continue;
      }
      if (ch === quote) {
        return okNull(input.slice(i + 1));
      }
      const scalar = String.fromCodePoint(input.codePointAt(i)!);
      i += scalar.length;
    }
    return errError(input);
  };
}

/**
 * `delimited(tag("r\""), is_not("\""), char('"'))` (`preprocess.rs:30-31`).
 * Note `nom::bytes::complete::is_not` requires at least 1 character (`r""` and
 * `r''` fail `is_not`, and `r"\"` closes at the `"` after `\`).
 */
function rawQuotedString(prefix: 'r"' | "r'", quote: '"' | "'"): Parser<null> {
  return (input: string): ParseResult<null> => {
    if (!input.startsWith(prefix)) {
      return errError(input);
    }
    const close = input.indexOf(quote, prefix.length);
    if (close <= prefix.length) {
      return errError(input);
    }
    return okNull(input.slice(close + 1));
  };
}

const pythonString: Parser<null> = alt(
  escapedQuotedString('"'),
  escapedQuotedString("'"),
  rawQuotedString('r"', '"'),
  rawQuotedString("r'", "'")
);

/** `preprocess.rs:36-45`: `native_expr` (`$foo::bar` or `${...}` with >= 1 non-`}` char). */
const NOT_CLOSING_BRACE = /^[^}]+/;

const nativeExpr: Parser<null> = preceded(
  tag('$'),
  alt(
    qualifiedIdent,
    delimited(
      tag('{'),
      (input) => {
        const m = NOT_CLOSING_BRACE.exec(input);
        return m ? okNull(input.slice(m[0].length)) : errError(input);
      },
      tag('}')
    )
  )
);

// --- simple_expressions.rs (iterative heap-stack port) ---------------------

const castParser: Parser<null> = delimited(
  tag('('),
  (input) => {
    const r = pair(ws(qualifiedIdent), many0Simple(ws(oneOf('*&'))))(input);
    return r.status === 'ok' ? okNull(r.rest) : r;
  },
  tag(')')
);

const prefixOp: Parser<string> = ws(
  alt(
    tag('!'),
    tag('not'),
    tag('-'),
    tag('+'),
    tag('~'),
    tag('*'),
    tag('&')
  )
);

const binaryOp: Parser<string> = ws(
  alt(
    tag('or'),
    tag('||'),
    tag('and'),
    tag('&&'),
    tag('<<'),
    tag('>>'),
    tag('**'),
    tag('>='),
    tag('>'),
    tag('<='),
    tag('<'),
    tag('+'),
    tag('-'),
    tag('*'),
    tag('//'),
    tag('/'),
    tag('%'),
    tag('|'),
    tag('^'),
    tag('&'),
    tag('=='),
    tag('!=')
  )
);

const nonParenPrimaryOperand: Parser<null> = alt(
  (s) => {
    const r = numericLiteral(s);
    return r.status === 'ok' ? okNull(r.rest) : r;
  },
  (s) => {
    const r = booleanLiteral(s);
    return r.status === 'ok' ? okNull(r.rest) : r;
  },
  pythonString,
  qualifiedIdent,
  nativeExpr
);

const nonBracketPostfixOp: Parser<null> = alt(
  (s) => {
    const r = preceded(ws(tag('.')), ident)(s);
    return r.status === 'ok' ? okNull(r.rest) : r;
  },
  (s) => {
    const r = preceded(ws(tag('.')), unsigned)(s);
    return r.status === 'ok' ? okNull(r.rest) : r;
  },
  (s) => {
    const r = preceded(ws(tag('->')), ident)(s);
    return r.status === 'ok' ? okNull(r.rest) : r;
  }
);

type ExprFrame =
  | { kind: 'paren_operand' }
  | { kind: 'bracket_postfix'; beforeBracketRest: string };

/**
 * Iterative heap-stack port of `simple_expressions::expression`
 * (`simple_expressions.rs:21-120`). Models `opt(ws(cast))` non-backtracking on
 * `(ident)` (`L30`) and `alt((integer_literal, expression))` non-backtracking
 * inside `[...]` (`L91`), with zero JS call-stack recursion and no artificial
 * nesting cap.
 */
function parseSimpleExpression(input: string): ParseResult<null> {
  const outer = qualifiedIdentMemo;
  qualifiedIdentMemo = new Map();
  try {
    return parseSimpleExpressionWithMemo(input);
  } finally {
    qualifiedIdentMemo = outer;
  }
}

function parseSimpleExpressionWithMemo(input: string): ParseResult<null> {
  const stack: ExprFrame[] = [];
  let phase: 'start_term' | 'after_operand' | 'after_postfixes' | 'unwind_error' = 'start_term';
  let cur = input;

  for (;;) {
    if (phase === 'start_term') {
      const rPre = many0Simple(prefixOp)(cur);
      const rCast = opt(ws(castParser))(rPre.rest);
      // `castParser` only uses `qualifiedIdent` and `oneOf('*&')`, which only
      // return `'ok'` or `'error'`, so `opt(ws(castParser))` always returns `'ok'`.
      const operandStart = consumeSpace0((rCast as { status: 'ok'; rest: string }).rest);
      const primary = nonParenPrimaryOperand(operandStart);
      if (primary.status === 'ok') {
        cur = consumeSpace0(primary.rest);
        phase = 'after_operand';
        continue;
      }
      if (primary.status === 'failure') {
        return primary;
      }
      if (operandStart[0] === '(') {
        stack.push({ kind: 'paren_operand' });
        cur = operandStart.slice(1);
        phase = 'start_term';
        continue;
      }
      cur = operandStart;
      phase = 'unwind_error';
      continue;
    }

    if (phase === 'after_operand') {
      const simplePost = nonBracketPostfixOp(cur);
      if (simplePost.status === 'ok') {
        cur = simplePost.rest;
        continue;
      }
      if (simplePost.status === 'panic') {
        return simplePost;
      }
      // Check `delimited(ws(char('[')), alt((integer_literal, expression)), ws(char(']')))`
      const afterSpace = consumeSpace0(cur);
      if (afterSpace[0] === '[') {
        const insideBracket = consumeSpace0(afterSpace.slice(1));
        const intRes = integerLiteral(insideBracket);
        if (intRes.status === 'ok') {
          const afterInt = consumeSpace0(intRes.rest);
          if (afterInt[0] === ']') {
            cur = consumeSpace0(afterInt.slice(1));
            continue;
          }
          // `alt((integer_literal, expression))` does NOT backtrack when
          // `integer_literal` matched a prefix (e.g. `arr[1 + i]`), so
          // `delimited` fails with `Err::Error` and `many0(postfix)` stops at `cur`.
          phase = 'after_postfixes';
          continue;
        }
        stack.push({ kind: 'bracket_postfix', beforeBracketRest: cur });
        cur = insideBracket;
        phase = 'start_term';
        continue;
      }
      phase = 'after_postfixes';
      continue;
    }

    if (phase === 'after_postfixes') {
      const rBin = binaryOp(cur);
      if (rBin.status === 'ok') {
        cur = rBin.rest;
        phase = 'start_term';
        continue;
      }
      // Current expression level completed with `okNull(cur)`.
      if (stack.length === 0) {
        return okNull(cur);
      }
      const frame = stack.pop()!;
      if (frame.kind === 'paren_operand') {
        if (cur[0] === ')') {
          // Trailing `space0` of `ws(alt(..., delimited("(", expression, ")")))`.
          cur = consumeSpace0(cur.slice(1));
          phase = 'after_operand';
        } else {
          phase = 'unwind_error';
        }
        continue;
      }
      // frame.kind === 'bracket_postfix': check closing `ws(char(']'))`
      const afterSpace = consumeSpace0(cur);
      if (afterSpace[0] === ']') {
        cur = consumeSpace0(afterSpace.slice(1));
        phase = 'after_operand';
      } else {
        // `many0(postfix)` catches `Err::Error` from `[...]` and stops before `[`.
        cur = frame.beforeBracketRest;
        phase = 'after_postfixes';
      }
      continue;
    }

    // phase === 'unwind_error': propagate `Err::Error` out to nearest `bracket_postfix` or top level.
    while (stack.length > 0 && stack[stack.length - 1].kind === 'paren_operand') {
      stack.pop();
    }
    if (stack.length === 0) {
      return errError(cur);
    }
    const bracket = stack.pop() as { kind: 'bracket_postfix'; beforeBracketRest: string };
    cur = bracket.beforeBracketRest;
    phase = 'after_postfixes';
  }
}

function isAcceptedSimpleExpr(expr: string): boolean {
  const res = parseSimpleExpression(expr);
  return res.status === 'ok' && res.rest === '';
}

// ---------------------------------------------------------------------------
// Public pure checks & refusal explanations
// ---------------------------------------------------------------------------

/**
 * Suggest a CodeLLDB comma format specifier (`x`, `b`, `o`, `p`, `f`) when a
 * Rust or printf colon format spec (`:?`, `:#x`, `:.2f`, `:04x`, `:b`, ...)
 * maps cleanly onto one.
 */
function nearestCommaFormatForColonSpec(colonSpec: string): 'x' | 'b' | 'o' | 'p' | 'f' | undefined {
  const spec = trimRust(colonSpec);
  if (/^#?(?:0?[0-9]+)?[xX]$/.test(spec)) return 'x';
  if (/^#?(?:0?[0-9]+)?b$/.test(spec)) return 'b';
  if (/^#?(?:0?[0-9]+)?o$/.test(spec)) return 'o';
  if (/^p$/.test(spec)) return 'p';
  if (/^(?:[0-9]+)?(?:\.[0-9]+)?[fFeEgG]$/.test(spec)) return 'f';
  return undefined;
}

/**
 * Whether the logpoint formatter runs `field` under the default Simple type
 * without aborting: the status `checkSingleField` would give, computed without
 * building any reason. It calls only the iterative parsers, never
 * `checkSingleField` or a reason builder, so a suggestion check can never
 * recurse (issue #1487: a chain of `,[N]`, `,z` or `{{…}}` groups recursed once
 * per group and overflowed the stack).
 */
function simpleFieldRuns(field: string): boolean {
  const { body, type } = getExpressionType(field, 'simple');
  const formatted = getExpressionFormat(body);
  if (!formatted.ok) {
    return false;
  }
  return type !== 'simple' || isAcceptedSimpleExpr(formatted.expr);
}

function canAcceptSingleSimpleField(candidateField: string): boolean {
  const fields = extractCodeLldbLogpointFields(`{${candidateField}}`);
  return fields.length === 1 && fields[0] === candidateField && simpleFieldRuns(candidateField);
}

function formatSyntaxRefusalReason(
  field: string,
  expr: string,
  tail: string,
  supportsNativeExpressions: boolean
): string {
  const trimmedField = trimRust(field);

  // 1. Empty or whitespace-only `{}` / `{   }`
  if (trimmedField.length === 0) {
    return (
      `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects empty '{}' fields ` +
      'and aborts the debug session when hit; put an expression inside (for example {x}) or remove the braces.'
    );
  }

  // 2. Escaped/doubled braces `{{expr}}` -> outer braces stripped leaving `{expr}`
  if (field.startsWith('{') && field.endsWith('}')) {
    const inner = trimRust(field.slice(1, -1));
    const innerCandidate = inner.length > 0 && canAcceptSingleSimpleField(inner) ? `{${clipText(inner)}}` : '{x}';
    return (
      `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} has no '{{...}}' brace escape ` +
      `(it parses '${clipText(field)}' as an expression and aborts when hit); use ${clipText(innerCandidate)} to log the value, ` +
      'or omit the braces.'
    );
  }

  // 3. Leading whitespace before `/nat `, `/py `, or `/se ` (`{ /nat result}`)
  if (field !== trimmedField) {
    for (const prefix of ['/nat ', '/py ', '/se '] as const) {
      if (trimmedField.startsWith(prefix)) {
        if (prefix === '/nat ' && !supportsNativeExpressions) {
          const rest = trimRust(trimmedField.slice(prefix.length));
          const simpleFallback = rest.length > 0 && canAcceptSingleSimpleField(rest) ? `{${clipText(rest)}}` : '{x}';
          return (
            `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} requires prefixes ` +
            `immediately after '{' (no leading space) and its native LLDB evaluator does not support this target's ` +
            `expressions; use ${clipText(simpleFallback)} instead.`
          );
        }
        if (canAcceptSingleSimpleField(trimmedField)) {
          return (
            `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} requires '${prefix}' ` +
            `immediately after '{' with no leading space (otherwise it parses as Simple and aborts when hit); ` +
            `use {${clipText(trimmedField)}}.`
          );
        }
      }
    }
  }

  // 4. Rust / printf / Python colon format specifier (`{result:?}`, `{x:#x}`, `{total:.2f}`)
  if (tail.startsWith(':') && !tail.startsWith('::')) {
    const lhs = trimRust(expr.slice(0, expr.length - tail.length));
    if (lhs.length > 0 && isAcceptedSimpleExpr(lhs)) {
      const mappedFmt = nearestCommaFormatForColonSpec(tail.slice(1));
      const commaCandidate = mappedFmt ? `${clipText(lhs)},${mappedFmt}` : undefined;
      if (commaCandidate && canAcceptSingleSimpleField(commaCandidate)) {
        const floatNote =
          mappedFmt === 'f'
            ? ` (on floating-point values; ',f' reinterprets integer bits as float, so use {${clipText(lhs)}} on integers)`
            : ` (or {${clipText(lhs)}})`;
        return (
          `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects '${clipText(tail)}' format ` +
          `specifiers and aborts the debug session when hit; use {${clipText(commaCandidate)}}${floatNote}.`
        );
      }
      if (canAcceptSingleSimpleField(lhs)) {
        return (
          `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects '${clipText(tail)}' format ` +
          `specifiers and aborts the debug session when hit; use {${clipText(lhs)}} ` +
          `(or CodeLLDB's '{expr,fmt}' comma syntax, for example {${clipText(lhs)},x}).`
        );
      }
    }
  }

  // 5. Bare parenthesized single identifier `{(x)}` (CodeLLDB's greedy C-cast quirk)
  const trimmedExpr = trimRust(expr);
  if (trimmedExpr.startsWith('(') && trimmedExpr.endsWith(')')) {
    const inner = trimRust(trimmedExpr.slice(1, -1));
    if (inner.length > 0 && isAcceptedSimpleExpr(inner) && canAcceptSingleSimpleField(inner)) {
      const natSuffix =
        supportsNativeExpressions && canAcceptSingleSimpleField(`/nat ${clipText(trimmedField)}`)
          ? ` or {/nat ${clipText(trimmedField)}}.`
          : '.';
      return (
        `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}'s default expression parser ` +
        `misreads '(${clipText(inner)})' as an incomplete C cast and aborts when hit; use {${clipText(inner)}}${natSuffix}`
      );
    }
  }

  // 6. `/cmd ` prefix (LLDB console commands are recognized in `evaluate`, not in logpoints)
  if (trimmedField.startsWith('/cmd ')) {
    const fallback = supportsNativeExpressions ? '{x} or {/nat expr}' : '{x}';
    return (
      `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} logpoints do not accept ` +
      `'/cmd ' LLDB console commands and abort when hit; log a value expression such as ${fallback}.`
    );
  }

  // 7. General `Simple` expression rejection (function/method calls `{v.len()}`, ternary, etc.)
  const rawBody = field.startsWith('/se ') ? trimRust(field.slice(4)) : trimmedField;
  const where = tail.length > 0 && tail !== expr ? ` (at ${JSON.stringify(clipText(tail))})` : '';

  if (!supportsNativeExpressions) {
    const receiverMatch = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*[A-Za-z_][A-Za-z0-9_]*[ \t]*\(/.exec(rawBody);
    const receiver = receiverMatch?.[1];
    const targetExample = receiver && canAcceptSingleSimpleField(receiver) ? `{${receiver}}` : '{x}';
    return (
      `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}'s logpoint parser ` +
      `rejects this expression${where} and aborts the debug session when hit; use a variable, field, or index ` +
      `expression such as ${clipText(targetExample)} (with optional ',fmt', for example '{expr,x}' on integers).`
    );
  }

  const natCandidate = `/nat ${rawBody}`;
  const canSuggestNat = rawBody.length > 0 && canAcceptSingleSimpleField(natCandidate);
  const remedy = canSuggestNat
    ? `prefix a native C/C++ LLDB expression with '/nat ' (for example {${clipText(natCandidate)}}), or use a simple variable/field expression such as {x}`
    : "use a simple variable/field expression such as {x} (with optional ',fmt') or {/nat expr}";

  return (
    `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}'s default logpoint parser ` +
    `rejects this expression${where} and aborts the debug session when hit; ${remedy}.`
  );
}

function checkSingleField(
  field: string,
  defaultType: CodeLldbExpressionMode,
  supportsNativeExpressions: boolean
): CodeLldbLogpointDecision {
  const effectiveDefault: CodeLldbExpressionType = defaultType === 'unknown' ? 'simple' : defaultType;
  const { prefix, body, type } = getExpressionType(field, effectiveDefault);
  const formatted = getExpressionFormat(body);
  if (!formatted.ok) {
    const cleanBase = trimRust(`${prefix}${formatted.baseExpr}`);
    const fallbackExpr =
      cleanBase.length > 0 &&
      extractCodeLldbLogpointFields(`{${cleanBase}}`)[0] === cleanBase &&
      simpleFieldRuns(cleanBase)
        ? cleanBase
        : 'x';

    if (formatted.kind === 'invalid_format_specifier') {
      const validList = CODELLDB_VALID_FORMAT_SPECIFIERS.join(', ');
      return {
        status: 'refused',
        failure: {
          kind: 'invalid_format_specifier',
          field,
          specifier: formatted.specifier,
          baseExpr: `${prefix}${formatted.baseExpr}`,
          reason:
            `logMessage expression {${clipText(field)}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects unknown format ` +
            `specifier ',${formatted.specifier}' and aborts the debug session when hit; use {${clipText(fallbackExpr)}} ` +
            `or one of CodeLLDB's format specifiers: ${validList} (for example {${clipText(fallbackExpr)},x}).`
        }
      };
    }

    return {
      status: 'refused',
      failure: {
        kind: 'u32_overflow',
        field,
        where: 'array_length',
        digits: formatted.digits,
        baseExpr: `${prefix}${formatted.baseExpr}`,
        reason:
          `logMessage expression {${clipText(field)}}: array length '${shortDigits(formatted.digits)}' exceeds u32::MAX (4294967295) ` +
          `and aborts CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when hit; use a length <= 4294967295 ` +
          `(for example {${clipText(fallbackExpr)},[1]}).`
      }
    };
  }

  // `Expressions::Native` requires no preprocessing, and `Expressions::Python`
  // (`preprocess_python_expr` in `preprocess.rs:57-80`) falls back to `anychar`
  // and always returns `Ok`; runtime LLDB/Python errors are caught via `?` and
  // formatted inline as `{Error: ...}` without aborting.
  if (type === 'native' || type === 'python') {
    return { status: 'runs' };
  }

  const expr = formatted.expr;
  const parsed = parseSimpleExpression(expr);
  let failure: CodeLldbLogpointFailure | undefined;

  if (parsed.status === 'panic') {
    const tupleReceiverMatch = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*[0-9]+/.exec(trimRust(expr));
    const tupleZeroField =
      tupleReceiverMatch && canAcceptSingleSimpleField(`${tupleReceiverMatch[1]}.0`)
        ? `{${tupleReceiverMatch[1]}.0}`
        : '{x.0}';
    failure = {
      kind: 'u32_overflow',
      field,
      where: 'tuple_index',
      digits: parsed.digits,
      baseExpr: expr,
      reason:
        `logMessage expression {${clipText(field)}}: tuple index '${shortDigits(parsed.digits)}' exceeds u32::MAX (4294967295) ` +
        `and aborts CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when hit; use a tuple field index <= 4294967295 ` +
        `(for example ${clipText(tupleZeroField)}).`
    };
  } else if (!(parsed.status === 'ok' && parsed.rest === '')) {
    const tail = parsed.rest;
    failure = {
      kind: 'syntax_error',
      field,
      expr,
      tail,
      reason: formatSyntaxRefusalReason(field, expr, tail, supportsNativeExpressions)
    };
  }

  if (failure === undefined) {
    return { status: 'runs' };
  }

  // When `defaultType === 'unknown'` (C/C++ pre-launch before `expressions` is
  // known), an unprefixed field that only fails `Simple` will succeed if the
  // launch/attach sets `expressions: 'native'` or `'python'`. Explicit `/se `
  // forces `Simple` in every mode and is refused immediately.
  if (defaultType === 'unknown' && prefix === '') {
    return { status: 'deferred', failure };
  }

  return { status: 'refused', failure };
}

/**
 * Decide whether `logMessage` runs, must be deferred until C/C++ launch/attach
 * determines `expressions`, or provably panics CodeLLDB 1.12.3 when hit
 * (`breakpoints.rs:763`, `expressions/mod.rs:30`).
 */
export function evaluateCodeLldbLogpoint(
  logMessage: string,
  options?: CodeLldbExpressionMode | CodeLldbCheckOptions
): CodeLldbLogpointDecision {
  const { defaultType, supportsNativeExpressions } = normalizeCheckOptions(options);
  let firstDeferred: CodeLldbLogpointFailure | undefined;
  for (const field of extractCodeLldbLogpointFields(logMessage)) {
    const decision = checkSingleField(field, defaultType, supportsNativeExpressions);
    if (decision.status === 'refused') {
      return decision;
    }
    if (decision.status === 'deferred' && firstDeferred === undefined) {
      firstDeferred = decision.failure;
    }
  }
  if (firstDeferred !== undefined) {
    return { status: 'deferred', failure: firstDeferred };
  }
  return { status: 'runs' };
}

/**
 * Decide whether `logMessage` would panic and abort CodeLLDB 1.12.3 when its
 * line is hit (`breakpoints.rs:763`, `expressions/mod.rs:30`).
 *
 * Returns `undefined` when no abort is proven under `options`, or details of
 * the first provably aborting field (including a caller-facing `reason`).
 */
export function checkCodeLldbLogpointMessage(
  logMessage: string,
  options?: CodeLldbExpressionMode | CodeLldbCheckOptions
): CodeLldbLogpointFailure | undefined {
  const decision = evaluateCodeLldbLogpoint(logMessage, options);
  return decision.status === 'refused' ? decision.failure : undefined;
}

/**
 * Caller-facing refusal reason for a `logMessage` that provably aborts CodeLLDB
 * 1.12.3 under `options`, or `undefined` otherwise.
 */
export function validateCodeLldbLogpoint(
  logMessage: string,
  options?: CodeLldbExpressionMode | CodeLldbCheckOptions
): string | undefined {
  return checkCodeLldbLogpointMessage(logMessage, options)?.reason;
}

/**
 * Decide whether a breakpoint `condition` (on a line breakpoint, logpoint, or
 * function breakpoint) panics CodeLLDB 1.12.3 inside `init_bp_actions`
 * (`breakpoints.rs:472-480, 599-636`, `expressions/mod.rs:30, 73-81`).
 *
 * `init_bp_actions` calls `expressions::prepare` (not `prepare_with_format`)
 * and catches `Err(...)` via `console_error`, so ordinary syntax errors in
 * `condition` survive. The sole `condition` panic is `unsigned`'s `.unwrap()`
 * on a `Simple` postfix tuple index `.N` where `N > 4294967295` (`u32::MAX`).
 * (Upstream `hit_condition.rs:20-27` also parses `hitCondition` with `unsigned`,
 * sharing the `expressions/mod.rs:30` `.unwrap()`, but mcp-debugger exposes no
 * `hitCondition` parameter so that path is unreachable through the server.)
 */
export function evaluateCodeLldbCondition(
  condition: string,
  options?: CodeLldbExpressionMode | CodeLldbCheckOptions
): CodeLldbConditionDecision {
  const { defaultType } = normalizeCheckOptions(options);
  // `empty2none` (`breakpoints.rs:473`) trims with Rust's `str::trim`; on COBOL
  // the shim has already trimmed with ECMAScript's (`breakpoint-table.ts`).
  const shimTrimmed =
    typeof options === 'object' && options.shimTrimsCondition === true ? trimEcmaScript(condition) : condition;
  const trimmed = trimRust(shimTrimmed);
  if (trimmed.length === 0) {
    return { status: 'runs' };
  }
  const effectiveDefault: CodeLldbExpressionType = defaultType === 'unknown' ? 'simple' : defaultType;
  const { prefix, body, type } = getExpressionType(trimmed, effectiveDefault);
  if (type === 'native' || type === 'python') {
    return { status: 'runs' };
  }
  const parsed = parseSimpleExpression(body);
  if (parsed.status !== 'panic') {
    return { status: 'runs' };
  }
  const condReceiverMatch = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*[0-9]+/.exec(trimRust(body));
  const condExample = condReceiverMatch ? `${condReceiverMatch[1]}.0 == 1` : 'x.0 == 1';
  const failure: CodeLldbConditionFailure = {
    kind: 'condition_u32_overflow',
    condition,
    digits: parsed.digits,
    reason:
      `condition ${JSON.stringify(clipText(condition))}: tuple index '${shortDigits(parsed.digits)}' exceeds u32::MAX (4294967295) ` +
      `and panics CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when setting the breakpoint; ` +
      `use a tuple field index <= 4294967295 (for example ${clipText(condExample)}).`
  };
  if (defaultType === 'unknown' && prefix === '') {
    return { status: 'deferred', failure };
  }
  return { status: 'refused', failure };
}

/**
 * Caller-facing refusal reason for a `condition` that provably panics CodeLLDB
 * 1.12.3 at breakpoint-set time under `options`, or `undefined` otherwise.
 */
export function validateCodeLldbCondition(
  condition: string,
  options?: CodeLldbExpressionMode | CodeLldbCheckOptions
): string | undefined {
  const decision = evaluateCodeLldbCondition(condition, options);
  return decision.status === 'refused' ? decision.failure.reason : undefined;
}

// ---------------------------------------------------------------------------
// `evaluate` and `dataBreakpointInfo` (issue #1487)
// ---------------------------------------------------------------------------

/** CodeLLDB's debug-console mode (`codelldb-types/src/lib.rs` `ConsoleMode`, camelCase on the wire). */
export type CodeLldbConsoleMode = 'commands' | 'evaluate' | 'split';

/** The run settings `handle_evaluate` dispatches on before any expression is prepared. */
export interface CodeLldbEvaluateDispatch {
  /** `_adapterSettings.consoleMode`; CodeLLDB's default is `commands` (`debug_session.rs:177`). */
  readonly consoleMode?: CodeLldbConsoleMode;
  /** `_adapterSettings.evaluateForHovers`; default `true`. */
  readonly evaluateForHovers?: boolean;
  /**
   * A `noDebug` launch answers every `evaluate` "Not supported in noDebug mode."
   * (`debug_session.rs:425-426`). Only `handle_launch` reads the flag
   * (`launch.rs:23`): an attach is never `noDebug`, whatever its arguments say.
   */
  readonly noDebug?: boolean;
}

/**
 * Whether a start configuration is an attach: DAP's `request`, or the marker
 * mcp-debugger's attach transforms leave on it (`__attachMode`).
 */
function isAttachConfig(runConfig: Readonly<Record<string, unknown>> | undefined): boolean {
  return runConfig?.request === 'attach' || runConfig?.__attachMode === true;
}

/**
 * Read the dispatch settings from a run's launch or attach configuration as
 * CodeLLDB receives it. mcp-debugger passes no `--settings` on CodeLLDB's
 * command line, so `_adapterSettings` in the start request is the only source;
 * a value CodeLLDB would not parse leaves its default in place.
 */
export function resolveCodeLldbEvaluateDispatch(
  runConfig: Readonly<Record<string, unknown>> | undefined
): Required<CodeLldbEvaluateDispatch> {
  const settings = runConfig?._adapterSettings;
  const record = settings !== null && typeof settings === 'object' ? (settings as Record<string, unknown>) : {};
  const mode = record.consoleMode;
  return {
    consoleMode: mode === 'evaluate' || mode === 'split' ? mode : 'commands',
    evaluateForHovers: record.evaluateForHovers === false ? false : true,
    noDebug: runConfig?.noDebug === true && !isAttachConfig(runConfig)
  };
}

/**
 * The text CodeLLDB 1.12.3's `handle_evaluate` (`variables.rs:423-476`) passes
 * to `prepare_with_format`, or `undefined` when the request never reaches the
 * expression preparer: an LLDB command line (`repl` in `commands` mode without
 * a leading `?`; `repl` in `evaluate` or `split` mode after a backtick or
 * `/cmd `; the `_command` context), a hover with hovers disabled, or any
 * request of a `noDebug` run. The expression is not trimmed: CodeLLDB does not.
 */
export function codelldbEvaluatePreparerInput(
  expression: string,
  context: string | undefined,
  dispatch?: CodeLldbEvaluateDispatch
): string | undefined {
  if (dispatch?.noDebug === true) {
    return undefined;
  }
  switch (context) {
    case 'repl':
      if ((dispatch?.consoleMode ?? 'commands') === 'commands') {
        return expression.startsWith('?') ? expression.slice(1) : undefined;
      }
      return expression.startsWith('`') || expression.startsWith('/cmd ') ? undefined : expression;
    case '_command':
      return undefined;
    case 'hover':
      return dispatch?.evaluateForHovers === false ? undefined : expression;
    default:
      // `clipboard`, `watch`, `variables`, none, and every other context.
      return expression;
  }
}

/** Why `prepare_with_format` aborts CodeLLDB 1.12.3 on a text (`expressions/mod.rs:30`). */
export interface CodeLldbEvaluateFailure {
  kind: 'u32_overflow';
  where: 'array_length' | 'tuple_index';
  /** The text that reached the preparer. */
  expression: string;
  digits: string;
  reason: string;
}

const TUPLE_RECEIVER = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*[0-9]+/;

/** Longest text quoted back in a refusal or offered as a suggestion. */
const REASON_TEXT_LIMIT = 120;

/**
 * User text quoted in a refusal: at most `REASON_TEXT_LIMIT` UTF-16 units, so
 * a 1 MB field cannot make a megabyte reason (issue #1487 follow-up).
 */
function clipText(text: string): string {
  return text.length > REASON_TEXT_LIMIT ? `${clipUtf16(text, REASON_TEXT_LIMIT)}…` : text;
}

function shortDigits(digits: string): string {
  return digits.length > 20 ? `${digits.slice(0, 20)}…` : digits;
}

function quoteForReason(text: string): string {
  return JSON.stringify(clipText(text));
}

/** What `prepare_with_format(text, defaultType)` does, without any reason text. */
type PreparedVerdict =
  | { readonly aborts: false; readonly formatted: Extract<ExpressionFormatOutcome, { ok: true }> | undefined }
  | {
      readonly aborts: true;
      readonly where: 'array_length';
      readonly prefix: string;
      readonly baseExpr: string;
      readonly spec: string;
      readonly digits: string;
    }
  | {
      readonly aborts: true;
      readonly where: 'tuple_index';
      readonly prefix: string;
      readonly expr: string;
      readonly digits: string;
      readonly rest: string;
    };

/**
 * The decision itself: `get_expression_type`, `get_expression_format` and,
 * for Simple, the Simple parser, each a single iterative pass. It never calls
 * itself or a reason builder.
 */
function prepareVerdict(text: string, defaultType: CodeLldbExpressionType): PreparedVerdict {
  const { prefix, body, type } = getExpressionType(text, defaultType);
  const formatted = getExpressionFormat(body);
  if (!formatted.ok) {
    if (formatted.kind !== 'u32_overflow') {
      return { aborts: false, formatted: undefined };
    }
    return {
      aborts: true,
      where: 'array_length',
      prefix,
      baseExpr: formatted.baseExpr,
      spec: body.slice(formatted.baseExpr.length + 1),
      digits: formatted.digits
    };
  }
  if (type !== 'simple') {
    return { aborts: false, formatted };
  }
  const parsed = parseSimpleExpression(formatted.expr);
  if (parsed.status !== 'panic') {
    return { aborts: false, formatted };
  }
  return { aborts: true, where: 'tuple_index', prefix, expr: formatted.expr, digits: parsed.digits, rest: parsed.rest };
}

/** A suggestion is offered only when it is short, does not abort, and evaluates as written. */
function goodSuggestion(candidate: string, defaultType: CodeLldbExpressionType): boolean {
  if (candidate.length > REASON_TEXT_LIMIT) {
    return false;
  }
  const verdict = prepareVerdict(candidate, defaultType);
  if (verdict.aborts || verdict.formatted === undefined) {
    return false;
  }
  return getExpressionType(candidate, defaultType).type !== 'simple' || isAcceptedSimpleExpr(verdict.formatted.expr);
}

/**
 * Decide whether `prepare_with_format(text, defaultType)` aborts CodeLLDB
 * 1.12.3. Unlike a logpoint (whose formatter unwraps every preparer error,
 * `breakpoints.rs:763`), `evaluate` and `dataBreakpointInfo` turn a preparer
 * error into an error response (`variables.rs:523`, `debug_session.rs:1127`),
 * so the only abort is `unsigned`'s unwrap: a format-spec array length
 * (`,[N]`, parsed before the expression type matters) or a Simple tuple index
 * (`.N`, when the parser reaches it) above `u32::MAX`. Everything else is sent.
 *
 * The format spec is the text after the expression's LAST comma
 * (`expression_format.rs:24`, `rfind(',')`), whatever brackets, call or
 * string it sits in, and `unsigned` unwraps as soon as it has read the digits,
 * before any closing `]`: `f(a,[N])`, `"s,[N]"`, `a,[N` and `a,[N + 1]` all
 * abort; `a, [N]` (a space after the comma) does not.
 *
 * Total: a single pass per parser, linear in the text, no recursion, no
 * regular expression built from the text (issue #1487 follow-up).
 */
export function checkCodeLldbPreparedExpression(
  text: string,
  defaultType: CodeLldbExpressionType
): CodeLldbEvaluateFailure | undefined {
  const verdict = prepareVerdict(text, defaultType);
  if (!verdict.aborts) {
    return undefined;
  }
  if (verdict.where === 'array_length') {
    // The canonical spec: the format letter if it is one CodeLLDB knows, then `[1]`.
    const letter = verdict.spec.slice(0, Math.max(0, verdict.spec.indexOf('[')));
    const candidate = `${verdict.prefix}${verdict.baseExpr},${VALID_FORMAT_SET.has(letter) ? letter : ''}[1]`;
    const example = trimRust(verdict.baseExpr).length > 0 && goodSuggestion(candidate, defaultType) ? candidate : 'x,[1]';
    return {
      kind: 'u32_overflow',
      where: 'array_length',
      expression: text,
      digits: verdict.digits,
      reason:
        `expression ${quoteForReason(text)}: array length '${shortDigits(verdict.digits)}' exceeds u32::MAX (4294967295) ` +
        `and aborts CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when evaluated; use a length <= 4294967295 ` +
        `(for example ${example}).`
    };
  }
  // The digits end where the parser's rest begins: replace them by `0`, no search.
  const digitsEnd = verdict.expr.length - verdict.rest.length;
  const replaced = trimRust(`${verdict.expr.slice(0, digitsEnd - verdict.digits.length)}0${verdict.rest}`);
  const receiver = TUPLE_RECEIVER.exec(verdict.expr)?.[1];
  const candidates = [...(receiver !== undefined ? [`${verdict.prefix}${receiver}.0`] : []), `${verdict.prefix}${replaced}`];
  const example = candidates.find((c) => goodSuggestion(c, defaultType)) ?? 'x.0';
  return {
    kind: 'u32_overflow',
    where: 'tuple_index',
    expression: text,
    digits: verdict.digits,
    reason:
      `expression ${quoteForReason(text)}: tuple index '${shortDigits(verdict.digits)}' ` +
      `exceeds u32::MAX (4294967295) and aborts CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when evaluated; ` +
      `use a tuple field index <= 4294967295 (for example ${example}).`
  };
}

/**
 * What CodeLLDB 1.12.3's preparer hands a parser for `text` prepared with a
 * format (`prepare_with_format`: `evaluate`, `dataBreakpointInfo`, a logpoint
 * field): which parser, and the text it parses. `undefined` when the format
 * spec is rejected first, so no parser runs (issue #1487, the nesting guard).
 */
export function codelldbFormattedParserInput(
  text: string,
  defaultType: CodeLldbExpressionType
): { parser: CodeLldbExpressionType; text: string } | undefined {
  const { body, type } = getExpressionType(text, defaultType);
  const formatted = getExpressionFormat(body);
  return formatted.ok ? { parser: type, text: formatted.expr } : undefined;
}

/**
 * What the preparer hands a parser for a breakpoint `condition`
 * (`expressions::prepare`, after `empty2none`'s trim, and the COBOL shim's
 * before it): which parser, and the text. `undefined` for an empty condition.
 */
export function codelldbConditionParserInput(
  condition: string,
  defaultType: CodeLldbExpressionType,
  shimTrimsCondition = false
): { parser: CodeLldbExpressionType; text: string } | undefined {
  const trimmed = trimRust(shimTrimsCondition ? trimEcmaScript(condition) : condition);
  if (trimmed.length === 0) {
    return undefined;
  }
  const { body, type } = getExpressionType(trimmed, defaultType);
  return { parser: type, text: body };
}

/**
 * Decide whether an `evaluate` request aborts CodeLLDB 1.12.3: the context and
 * console mode decide what reaches the preparer (`codelldbEvaluatePreparerInput`),
 * the expression type decides what the preparer aborts on
 * (`checkCodeLldbPreparedExpression`).
 */
export function checkCodeLldbEvaluate(
  request: { readonly expression: string; readonly context?: string },
  defaultType: CodeLldbExpressionType,
  dispatch?: CodeLldbEvaluateDispatch
): CodeLldbEvaluateFailure | undefined {
  const text = codelldbEvaluatePreparerInput(request.expression, request.context, dispatch);
  return text === undefined ? undefined : checkCodeLldbPreparedExpression(text, defaultType);
}
