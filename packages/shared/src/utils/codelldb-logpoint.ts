/**
 * CodeLLDB 1.12.3 logpoint message refusal guard (issue #1358).
 *
 * Ported from CodeLLDB's own logpoint formatter and expression preprocessors so
 * mcp-debugger refuses a `logMessage` on behalf of the pinned CodeLLDB 1.12.3
 * build if and only if hitting that logpoint would panic inside LLDB's
 * `extern "C"` breakpoint callback and abort the adapter process.
 *
 * Upstream source:
 *   Repository: https://github.com/vadimcn/codelldb
 *   Release:    v1.12.3
 *   Commit:     62def434dc22c1d77d4837c4d99cddef7ac3338f
 *   Files:
 *     - src/codelldb/src/debug_session/breakpoints.rs
 *       (`make_bp_info` `empty2none` L472-481; `format_logpoint_message` and
 *       `replace_logpoint_expressions` L725-769, `.unwrap()` at L763)
 *     - src/codelldb/src/expressions/mod.rs
 *       (`ws` L19-26; `unsigned` L28-31, `.unwrap()` at L30;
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

const U32_MAX = 4_294_967_295n;

/** Recursion guard so pathological `((((...))))` input never overflows the V8 stack. */
const MAX_NESTING_DEPTH = 512;

export type CodeLldbExpressionType = 'simple' | 'python' | 'native';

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
  const trimmed = logMessage.trim();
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
// Internal nom combinator port (`expressions/*.rs`)
// ---------------------------------------------------------------------------

type ParseResult<T = null> =
  | { status: 'ok'; rest: string; value: T }
  | { status: 'error'; rest: string }
  | { status: 'failure'; rest: string }
  | { status: 'panic'; digits: string };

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
    if (res.status === 'ok') {
      return res;
    }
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

function terminated<A, B>(first: Parser<A>, second: Parser<B>): Parser<A> {
  return (input: string): ParseResult<A> => {
    const r1 = first(input);
    if (r1.status !== 'ok') {
      return r1;
    }
    const r2 = second(r1.rest);
    if (r2.status !== 'ok') {
      return r2;
    }
    return ok(r2.rest, r1.value);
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
      if (res.status === 'ok' || res.status === 'failure' || res.status === 'panic') {
        return res;
      }
      lastErr = res;
    }
    return lastErr;
  };
}

function many0<T>(parser: Parser<T>): Parser<null> {
  return (input: string): ParseResult<null> => {
    let cur = input;
    for (;;) {
      const res = parser(cur);
      if (res.status === 'error') {
        return okNull(cur);
      }
      if (res.status !== 'ok') {
        return res;
      }
      if (res.rest.length === cur.length) {
        return okNull(cur);
      }
      cur = res.rest;
    }
  };
}

function separatedList0<S, T>(sep: Parser<S>, elem: Parser<T>): Parser<number> {
  return (input: string): ParseResult<number> => {
    const first = elem(input);
    if (first.status === 'error') {
      return ok(input, 0);
    }
    if (first.status !== 'ok') {
      return first;
    }
    let count = 1;
    let cur = first.rest;
    for (;;) {
      const rSep = sep(cur);
      if (rSep.status === 'error') {
        return ok(cur, count);
      }
      if (rSep.status !== 'ok') {
        return rSep;
      }
      const rElem = elem(rSep.rest);
      if (rElem.status === 'error') {
        return ok(cur, count);
      }
      if (rElem.status !== 'ok') {
        return rElem;
      }
      count += 1;
      cur = rElem.rest;
    }
  };
}

function separatedList1<S, T>(sep: Parser<S>, elem: Parser<T>): Parser<number> {
  return (input: string): ParseResult<number> => {
    const res = separatedList0(sep, elem)(input);
    if (res.status === 'ok' && res.value === 0) {
      return errError(input);
    }
    return res;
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
  if (BigInt(digits) > U32_MAX) {
    return { status: 'panic', digits };
  }
  return ok(input.slice(i), Number(digits));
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

/** `verify(anychar, |c| c.is_alphabetic())` in `expression_format.rs:46`. */
const UNICODE_ALPHABETIC = /^\p{Alphabetic}$/u;

function alphabeticChar(input: string): ParseResult<string> {
  if (input.length === 0) {
    return errError(input);
  }
  const cp = input.codePointAt(0)!;
  const ch = String.fromCodePoint(cp);
  return UNICODE_ALPHABETIC.test(ch) ? ok(input.slice(ch.length), ch) : errError(input);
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

// --- qualified_ident.rs ----------------------------------------------------

const IDENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*/;
const ident: Parser<string> = regexParser(IDENT_PATTERN);
const NOT_ANGLE_OR_COMMA = /^[^<,>]+/;
const space0Parser: Parser<null> = (input: string) => okNull(consumeSpace0(input));

function templateParam(input: string): ParseResult<null> {
  const qi = qualifiedIdent(input);
  if (qi.status === 'ok') {
    return okNull(qi.rest);
  }
  if (qi.status !== 'error') {
    return qi;
  }
  const other = NOT_ANGLE_OR_COMMA.exec(input);
  return other ? okNull(input.slice(other[0].length)) : errError(input);
}

const templateParams: Parser<number> = delimited(
  tag('<'),
  separatedList0(tag(','), ws(templateParam)),
  tag('>')
);

const qidentSegment: Parser<[string, number | undefined]> = pair(
  ident,
  opt(preceded(space0Parser, templateParams))
);

function qualifiedIdent(input: string): ParseResult<number> {
  return preceded(
    opt(terminated(tag('::'), space0Parser)),
    separatedList1(ws(tag('::')), qidentSegment)
  )(input);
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
    (input) => {
      const r = qualifiedIdent(input);
      return r.status === 'ok' ? okNull(r.rest) : r;
    },
    delimited(tag('{'), (input) => {
      const m = NOT_CLOSING_BRACE.exec(input);
      return m ? okNull(input.slice(m[0].length)) : errError(input);
    }, tag('}'))
  )
);

// --- simple_expressions.rs -------------------------------------------------

const castParser: Parser<null> = delimited(
  tag('('),
  (input) => {
    const r = pair(ws(qualifiedIdent), many0(ws(oneOf('*&'))))(input);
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

function parseSimpleExpression(input: string, depth: number): ParseResult<null> {
  if (depth > MAX_NESTING_DEPTH) {
    return errFailure(input);
  }

  const exprAtNextDepth: Parser<null> = (s) => parseSimpleExpression(s, depth + 1);

  const primaryOperand: Parser<null> = alt(
    (s) => {
      const r = numericLiteral(s);
      return r.status === 'ok' ? okNull(r.rest) : r;
    },
    (s) => {
      const r = booleanLiteral(s);
      return r.status === 'ok' ? okNull(r.rest) : r;
    },
    pythonString,
    (s) => {
      const r = qualifiedIdent(s);
      return r.status === 'ok' ? okNull(r.rest) : r;
    },
    nativeExpr,
    delimited(tag('('), exprAtNextDepth, tag(')'))
  );

  // `pair(opt(ws(cast)), ws(alt(...)))` (`simple_expressions.rs:29-43`):
  // `opt(ws(cast))` does not backtrack when a bare `(<qualified_ident>)` has
  // no operand following it.
  const operand: Parser<null> = (s) => {
    const r = pair(opt(ws(castParser)), ws(primaryOperand))(s);
    return r.status === 'ok' ? okNull(r.rest) : r;
  };

  // `postfix` (`simple_expressions.rs:84-97`): `alt((integer_literal, expression))`
  // inside `[ ... ]` does not backtrack when `integer_literal` matches only a
  // prefix of a larger index expression such as `arr[1 + i]`.
  const postfixOp: Parser<null> = alt(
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
    },
    delimited(
      ws(tag('[')),
      alt(
        (s) => {
          const r = integerLiteral(s);
          return r.status === 'ok' ? okNull(r.rest) : r;
        },
        exprAtNextDepth
      ),
      ws(tag(']'))
    )
  );

  const parseTerm: Parser<null> = (s) => {
    const rPre = many0(prefixOp)(s);
    if (rPre.status !== 'ok') {
      return rPre;
    }
    const rOp = operand(rPre.rest);
    if (rOp.status !== 'ok') {
      return rOp;
    }
    return many0(postfixOp)(rOp.rest);
  };

  const first = parseTerm(input);
  if (first.status !== 'ok') {
    return first;
  }
  let cur = first.rest;
  for (;;) {
    const rBin = binaryOp(cur);
    if (rBin.status === 'error') {
      return okNull(cur);
    }
    if (rBin.status !== 'ok') {
      return rBin;
    }
    const next = parseTerm(rBin.rest);
    if (next.status !== 'ok') {
      return next;
    }
    cur = next.rest;
  }
}

function isAcceptedSimpleExpr(expr: string): boolean {
  const res = parseSimpleExpression(expr, 0);
  return res.status === 'ok' && res.rest === '';
}

// ---------------------------------------------------------------------------
// Public pure check & refusal explanation
// ---------------------------------------------------------------------------

/**
 * Suggest a CodeLLDB comma format specifier (`x`, `b`, `o`, `p`, `f`) when a
 * Rust or printf colon format spec (`:?`, `:#x`, `:.2f`, `:04x`, `:b`, ...)
 * maps cleanly onto one.
 */
function nearestCommaFormatForColonSpec(colonSpec: string): string | undefined {
  const spec = colonSpec.trim();
  if (/^#?(?:0?\d+)?[xX]$/.test(spec)) return 'x';
  if (/^#?(?:0?\d+)?b$/.test(spec)) return 'b';
  if (/^#?(?:0?\d+)?o$/.test(spec)) return 'o';
  if (/^p$/.test(spec)) return 'p';
  if (/^(?:\d+)?(?:\.\d+)?[fFeEgG]$/.test(spec)) return 'f';
  return undefined;
}

function canAcceptWholeLogpoint(candidateField: string, defaultType: CodeLldbExpressionType): boolean {
  return checkSingleField(candidateField, defaultType) === undefined;
}

function formatSyntaxRefusalReason(
  field: string,
  expr: string,
  tail: string,
  defaultType: CodeLldbExpressionType
): string {
  // 1. Empty or whitespace-only `{}` / `{   }`
  if (field.trim().length === 0) {
    return (
      `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects empty '{}' fields ` +
      'and aborts the debug session when hit; put an expression inside (for example {x}) or remove the braces.'
    );
  }

  // 2. Escaped/doubled braces `{{expr}}` -> outer braces stripped leaving `{expr}`
  if (field.startsWith('{') && field.endsWith('}')) {
    const inner = field.slice(1, -1).trim();
    const innerCandidate = inner.length > 0 && canAcceptWholeLogpoint(inner, defaultType) ? `{${inner}}` : '{x}';
    return (
      `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} has no '{{...}}' brace escape ` +
      `(it parses '${field}' as an expression and aborts when hit); use ${innerCandidate} to log the value, ` +
      'or omit the braces.'
    );
  }

  // 3. Rust / printf / Python colon format specifier (`{result:?}`, `{x:#x}`, `{total:.2f}`)
  if (tail.startsWith(':') && !tail.startsWith('::')) {
    const lhs = expr.slice(0, expr.length - tail.length).trim();
    if (lhs.length > 0 && isAcceptedSimpleExpr(lhs)) {
      const mappedFmt = nearestCommaFormatForColonSpec(tail.slice(1));
      const commaCandidate = mappedFmt ? `${lhs},${mappedFmt}` : undefined;
      if (commaCandidate && canAcceptWholeLogpoint(commaCandidate, defaultType)) {
        return (
          `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects '${tail}' format ` +
          `specifiers and aborts the debug session when hit; use {${commaCandidate}} (or {${lhs}}).`
        );
      }
      if (canAcceptWholeLogpoint(lhs, defaultType)) {
        return (
          `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects '${tail}' format ` +
          `specifiers and aborts the debug session when hit; use {${lhs}} ` +
          `(or CodeLLDB's '{expr,fmt}' comma syntax, for example {${lhs},x}).`
        );
      }
    }
  }

  // 4. Bare parenthesized single identifier `{(x)}` (CodeLLDB's greedy C-cast quirk)
  const trimmedExpr = expr.trim();
  if (trimmedExpr.startsWith('(') && trimmedExpr.endsWith(')')) {
    const inner = trimmedExpr.slice(1, -1).trim();
    if (inner.length > 0 && isAcceptedSimpleExpr(inner) && canAcceptWholeLogpoint(inner, defaultType)) {
      return (
        `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}'s default expression parser ` +
        `misreads '(${inner})' as an incomplete C cast and aborts when hit; use {${inner}}` +
        (canAcceptWholeLogpoint(`/nat ${field.trim()}`, defaultType) ? ` or {/nat ${field.trim()}}.` : '.')
      );
    }
  }

  // 5. `/cmd ` prefix (recognized in `evaluate`, not in logpoint `prepare_with_format`)
  if (field.startsWith('/cmd ')) {
    const rest = field.slice(5).trim();
    const natExample = rest.length > 0 && canAcceptWholeLogpoint(`/nat ${rest}`, defaultType) ? `{/nat ${rest}}` : '{/nat expr}';
    return (
      `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} logpoints only accept ` +
      `'/nat ', '/py ', or '/se ' prefixes (not '/cmd ') and abort when hit; use ${natExample} or {x}.`
    );
  }

  // 6. General `Simple` expression rejection (function/method calls `{v.len()}`, ternary, etc.)
  const rawBody = field.startsWith('/se ') ? field.slice(4).trim() : field.trim();
  const natCandidate = `/nat ${rawBody}`;
  // Only suggest `{/nat ...}` when `replace_logpoint_expressions` would extract it intact
  // (balanced braces) and `get_expression_format` accepts it.
  const canSuggestNat =
    rawBody.length > 0 &&
    extractCodeLldbLogpointFields(`{${natCandidate}}`).length === 1 &&
    extractCodeLldbLogpointFields(`{${natCandidate}}`)[0] === natCandidate &&
    canAcceptWholeLogpoint(natCandidate, defaultType);

  const where = tail.length > 0 && tail !== expr ? ` (at ${JSON.stringify(tail)})` : '';
  const remedy = canSuggestNat
    ? `prefix a native LLDB expression with '/nat ' (for example {${natCandidate}}), or use a simple variable/field expression such as {x}`
    : "use a simple variable/field expression such as {x} (with optional ',fmt') or {/nat expr}";

  return (
    `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}'s default logpoint parser ` +
    `rejects this expression${where} and aborts the debug session when hit; ${remedy}.`
  );
}

function checkSingleField(
  field: string,
  defaultType: CodeLldbExpressionType
): CodeLldbLogpointFailure | undefined {
  const { prefix, body, type } = getExpressionType(field, defaultType);
  const formatted = getExpressionFormat(body);
  if (!formatted.ok) {
    const cleanBase = `${prefix}${formatted.baseExpr}`.trim();
    const fallbackExpr =
      cleanBase.length > 0 &&
      extractCodeLldbLogpointFields(`{${cleanBase}}`)[0] === cleanBase &&
      checkSingleField(cleanBase, defaultType) === undefined
        ? cleanBase
        : 'x';

    if (formatted.kind === 'invalid_format_specifier') {
      const validList = CODELLDB_VALID_FORMAT_SPECIFIERS.join(', ');
      return {
        kind: 'invalid_format_specifier',
        field,
        specifier: formatted.specifier,
        baseExpr: `${prefix}${formatted.baseExpr}`,
        reason:
          `logMessage expression {${field}}: CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} rejects unknown format ` +
          `specifier ',${formatted.specifier}' and aborts the debug session when hit; use {${fallbackExpr}} ` +
          `or one of CodeLLDB's format specifiers: ${validList} (for example {${fallbackExpr},x}).`
      };
    }

    return {
      kind: 'u32_overflow',
      field,
      where: 'array_length',
      digits: formatted.digits,
      baseExpr: `${prefix}${formatted.baseExpr}`,
      reason:
        `logMessage expression {${field}}: array length '${formatted.digits}' exceeds u32::MAX (4294967295) ` +
        `and aborts CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when hit; use a length <= 4294967295 ` +
        `(for example {${fallbackExpr},[64]}).`
    };
  }

  // `Expressions::Native` requires no preprocessing, and `Expressions::Python`
  // (`preprocess_python_expr` in `preprocess.rs:57-80`) falls back to `anychar`
  // and always returns `Ok`; runtime LLDB/Python errors are caught via `?` and
  // formatted inline as `{Error: ...}` without aborting.
  if (type === 'native' || type === 'python') {
    return undefined;
  }

  const expr = formatted.expr;
  const parsed = parseSimpleExpression(expr, 0);
  if (parsed.status === 'panic') {
    const natCandidate = `/nat ${field.trim()}`;
    const remedy =
      extractCodeLldbLogpointFields(`{${natCandidate}}`)[0] === natCandidate &&
      checkSingleField(natCandidate, defaultType) === undefined
        ? `{${natCandidate}}`
        : '{/nat expr}';
    return {
      kind: 'u32_overflow',
      field,
      where: 'tuple_index',
      digits: parsed.digits,
      baseExpr: expr,
      reason:
        `logMessage expression {${field}}: tuple index '${parsed.digits}' exceeds u32::MAX (4294967295) ` +
        `and aborts CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when hit; use an index <= 4294967295 or ${remedy}.`
    };
  }

  if (parsed.status === 'ok' && parsed.rest === '') {
    return undefined;
  }

  const tail = parsed.rest;
  return {
    kind: 'syntax_error',
    field,
    expr,
    tail,
    reason: formatSyntaxRefusalReason(field, expr, tail, defaultType)
  };
}

/**
 * Decide whether `logMessage` would panic and abort CodeLLDB 1.12.3 when its
 * line is hit (`breakpoints.rs:763`, `expressions/mod.rs:30`).
 *
 * Returns `undefined` when every `{...}` field survives `prepare_with_format`,
 * or details of the first aborting field (including a caller-facing `reason`).
 */
export function checkCodeLldbLogpointMessage(
  logMessage: string,
  defaultType: CodeLldbExpressionType = 'simple'
): CodeLldbLogpointFailure | undefined {
  for (const field of extractCodeLldbLogpointFields(logMessage)) {
    const failure = checkSingleField(field, defaultType);
    if (failure !== undefined) {
      return failure;
    }
  }
  return undefined;
}

/**
 * Caller-facing refusal reason for a `logMessage` that would abort CodeLLDB
 * 1.12.3, or `undefined` when CodeLLDB 1.12.3 handles it without aborting.
 */
export function validateCodeLldbLogpoint(
  logMessage: string,
  defaultType: CodeLldbExpressionType = 'simple'
): string | undefined {
  return checkCodeLldbLogpointMessage(logMessage, defaultType)?.reason;
}
