/**
 * Nesting depth that overflows CodeLLDB 1.12.3's main-thread stack (issue
 * #1487, Gemini adversarial review, Major 1).
 *
 * CodeLLDB prepares every `evaluate`, `dataBreakpointInfo`, breakpoint
 * `condition` and logpoint field with recursive parsers: its own `nom`
 * Simple-expression parser, and for native expressions (`/nat`, or any
 * expression under `expressions: native`) LLDB's Clang, whose parser and code
 * generation recurse over the expression's tree. A deep enough tree overflows
 * the engine's main-thread stack and the process aborts (Windows `0xC00000FD`
 * `STATUS_STACK_OVERFLOW`, "thread 'main' has overflowed its stack"; Linux
 * `SIGSEGV`). Python expressions (`/py`) were measured not to abort (2,000
 * nested parentheses).
 *
 * The depth at which it aborts is the platform's: the main thread's stack is
 * 1 MB in the Windows x64 binary's header and the process's stack limit
 * (`RLIMIT_STACK`) on Linux, and the threshold moves with it. So a limit is
 * stated only for a platform, and a stack size, where it was measured
 * (`CODELLDB_NESTING_LIMITS`); anywhere else nothing is refused and a text
 * from the smallest measured limit up goes out with a "Not checked" note.
 *
 * The depth is weighted: each construct the parser recurses into counts as
 * the share of the stack it was measured to take, relative to the parser's
 * reference construct, whose own levels count 1. So every measured shape,
 * alone or mixed with the others (mixtures were measured too), aborts at the
 * same weighted depth: the platform's `firstAbort`.
 *
 * The counter is one pass over the text, a stack held in arrays, no recursion
 * and no regular expression: linear in the input (1 MB included).
 */

/** The two recursive parsers a CodeLLDB expression can reach. */
export type CodeLldbNestingParser = 'simple' | 'native';

/** Where the engine runs, as far as the overflow depends on it. */
export interface CodeLldbEngineHost {
  /** `process.platform` of the host that runs the engine, e.g. `'win32'`, `'linux'`. */
  readonly platform: string;
  /** `process.arch` of that host, e.g. `'x64'`, `'arm64'`. */
  readonly arch: string;
  /**
   * The engine process's main-thread stack limit in bytes where the platform
   * takes it from the process (Linux `RLIMIT_STACK`, soft); `null` when
   * unlimited or unreadable; absent where the binary fixes it (Windows).
   */
  readonly stackLimitBytes?: number | null;
}

/**
 * The depth at which each construct alone first aborted the engine
 * (conservatively, one past the deepest depth it survived), in its own levels.
 * A construct absent here was measured not to abort, or was not measured, and
 * is not counted.
 */
export interface CodeLldbNestingThresholds {
  /** A grouping `(` (and the inside of a cast's parentheses). */
  readonly paren?: number;
  /** A call's `(`: an identifier, `)` or `]` before it. */
  readonly call?: number;
  /** A `[`. */
  readonly bracket?: number;
  /** A template argument list: `<` right after an identifier (Simple). */
  readonly angle?: number;
  /** A cast `(T)` waiting for its operand (native). */
  readonly cast?: number;
  /** A prefix operator `! ~ - + * & ++ --` waiting for its operand (native). */
  readonly prefix?: number;
  /** `sizeof` / `alignof` waiting for its operand (native). */
  readonly sizeofOp?: number;
  /** A GNU statement expression `({ … })`, counted as the pair (native). */
  readonly statementExpression?: number;
  /** An assignment operator in a chain (`a = b = …`, native). */
  readonly assign?: number;
  /** A binary operator in a chain at one level (`1 + 1 + …`, native). */
  readonly binary?: number;
  /**
   * The extra a binary operator costs when its right operand opens a nested
   * level (`(1+(1+(…)))`: Clang's parser recurses through the operator), on
   * top of `binary` and the level's own weight (native).
   */
  readonly binaryNested?: number;
  /** A comma in a chain at one level (native). */
  readonly comma?: number;
}

/** One measured limit, in weighted levels: refuse at `limit` and deeper. */
export interface CodeLldbNestingLimit {
  /** The reference construct's smallest aborting depth: one weighted level is one of its levels. */
  readonly firstAbort: number;
  /** `floor(0.9 * firstAbort)`. */
  readonly limit: number;
  /** What one weighted level is. */
  readonly unit: string;
  readonly thresholds: CodeLldbNestingThresholds;
}

function measured(firstAbort: number, unit: string, thresholds: CodeLldbNestingThresholds): CodeLldbNestingLimit {
  return { firstAbort, limit: Math.floor(0.9 * firstAbort), unit, thresholds };
}

/**
 * The measured limits, per platform (and stack size where the platform takes
 * it from the process). `limit` is `floor(0.9 * firstAbort)`: 10 % below the
 * smallest aborting depth, more than three times the widest run-to-run spread
 * measured (3 levels, 3 %, at 108). The measurements, per shape and route, are
 * in the issue #1487 follow-up report.
 */
export const CODELLDB_NESTING_LIMITS: Readonly<Record<string, Readonly<Record<CodeLldbNestingParser, CodeLldbNestingLimit>>>> = {
  // 1 MB main-thread stack, from the vendored codelldb.exe.
  'win32-x64': {
    native: measured(108, 'parenthesis', {
      paren: 108,
      call: 147,
      bracket: 156,
      cast: 109,
      prefix: 206,
      sizeofOp: 104,
      statementExpression: 83,
      assign: 286,
      binary: 3001,
      // `(1+`×N aborts at 99 (one level 108/99 = 1.091 of a parenthesis, so the
      // operator 0.091, flat 0.036), `a[1+`×N at 131-140: 0.1 covers both.
      binaryNested: 1080,
      comma: 2001
    }),
    simple: measured(434, 'template argument list', { angle: 434, paren: 884, call: 884, bracket: 1031 })
  },
  // RLIMIT_STACK 8 MiB, the usual default (the threshold moves with the limit:
  // Simple parentheses abort at 4,400-4,800 under 4 MiB, 8,800-9,600 under 8 MiB
  // and 18,000-19,000 under 16 MiB, so only the measured size is stated). Clang's
  // own limit of 256 delimiters ends a paren or bracket nesting before it overflows.
  'linux-x64@8388608': {
    // Parentheses alone never abort here; inside a cast chain each costs what a cast does
    // (255 parentheses + 890 casts survive, + 895 abort), and calls, brackets and a statement
    // expression's parenthesis are counted the same. Flat binary and comma chains survived
    // 4,900 terms and are not counted.
    native: measured(1146, 'cast', {
      cast: 1146,
      paren: 1146,
      call: 1146,
      bracket: 1146,
      statementExpression: 1146,
      prefix: 2001,
      sizeofOp: 1001,
      assign: 2001
    }),
    simple: measured(5200, 'template argument list', { angle: 5200, paren: 9001, call: 9001, bracket: 11101 })
  }
};

/** The key of `CODELLDB_NESTING_LIMITS` for a host. */
export function codelldbNestingHostKey(host: CodeLldbEngineHost): string {
  const base = `${host.platform}-${host.arch}`;
  return host.platform === 'win32' ? base : `${base}@${host.stackLimitBytes ?? 'unlimited'}`;
}

/** The smallest limit measured anywhere: the one an unmeasured host is noted against. */
function smallestLimit(parser: CodeLldbNestingParser): CodeLldbNestingLimit | undefined {
  let least: CodeLldbNestingLimit | undefined;
  for (const limits of Object.values(CODELLDB_NESTING_LIMITS)) {
    if (least === undefined || limits[parser].limit < least.limit) least = limits[parser];
  }
  return least;
}

export type CodeLldbNestingVerdict =
  | { status: 'runs' }
  | { status: 'refused'; depth: number; limit: number; firstAbort: number; unit: string; host: string }
  | { status: 'unchecked'; depth: number; unit: string; host: string | undefined };

/** What the nesting depth of `text` does to the engine on `host`, for `parser`. */
export function checkCodeLldbNesting(
  text: string,
  parser: CodeLldbNestingParser,
  host: CodeLldbEngineHost | undefined
): CodeLldbNestingVerdict {
  const key = host === undefined ? undefined : codelldbNestingHostKey(host);
  const own = key === undefined ? undefined : CODELLDB_NESTING_LIMITS[key]?.[parser];
  const basis = own ?? smallestLimit(parser);
  if (basis === undefined) {
    return { status: 'runs' };
  }
  const depth = codelldbNestingDepth(text, parser, basis);
  if (depth < basis.limit) {
    return { status: 'runs' };
  }
  if (own === undefined) {
    return { status: 'unchecked', depth, unit: basis.unit, host: key };
  }
  return { status: 'refused', depth, limit: own.limit, firstAbort: own.firstAbort, unit: own.unit, host: key! };
}

/** Clang's default `-fbracket-depth`: past it nothing deeper is parsed. */
const CLANG_BRACKET_DEPTH = 256;

/** Clang's multi-character binary operators (the prefix-operator count must not split them). */
const BINARY_3 = new Set(['<<=', '>>=', '->*', '<=>']);
const BINARY_2 = new Set(['&&', '||', '<<', '>>', '<=', '>=', '==', '!=', '.*', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=']);
const ASSIGNMENTS = new Set(['=', '<<=', '>>=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=']);

/** The builtin type words a parenthesised cast is recognised by when a sign, `*` or `&` follows it. */
const TYPE_WORDS = new Set([
  'void', 'bool', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'const', 'volatile',
  'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t', 'int8_t', 'int16_t', 'int32_t', 'int64_t',
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t', 'wchar_t', 'char8_t', 'char16_t', 'char32_t'
]);

const SIZEOF_WORDS = new Set(['sizeof', 'alignof', '_Alignof', '__alignof', '__alignof__']);

const OPEN_PAREN = 1;
const OPEN_BRACKET = 2;
const OPEN_ANGLE = 3;
const OPEN_CALL = 4;

function isIdentCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/** Skip a quoted literal starting at `i` (the quote); returns the index after it. */
function skipQuoted(text: string, i: number): number {
  const quote = text.charCodeAt(i);
  let k = i + 1;
  while (k < text.length) {
    const c = text.charCodeAt(k);
    if (c === 92) {
      k += 2;
      continue;
    }
    if (c === quote) {
      return k + 1;
    }
    k += 1;
  }
  return k;
}

/** Whether the group `(…)` from `open` to `close` holds only builtin type words (and `*`, `&`). */
function isTypeGroup(text: string, open: number, close: number): boolean {
  if (close - open > 64) return false;
  let k = open + 1;
  let words = 0;
  while (k < close) {
    const c = text.charCodeAt(k);
    if (isSpace(c) || c === 42 || c === 38) {
      k += 1;
      continue;
    }
    if (!isIdentCode(c)) return false;
    const start = k;
    while (k < close && isIdentCode(text.charCodeAt(k))) k += 1;
    if (!TYPE_WORDS.has(text.slice(start, k))) return false;
    words += 1;
  }
  return words > 0;
}

/** A construct's weight: the reference's first abort over its own (0 when it is not counted). */
function weightOf(limit: CodeLldbNestingLimit, threshold: number | undefined): number {
  return threshold === undefined ? 0 : limit.firstAbort / threshold;
}

/**
 * The weighted depth the parser for `parser` descends into on `text` (see the
 * module comment), with the weights of `limit` (Windows x64's by default).
 *
 * - **Simple** (CodeLLDB's `nom` parser): open `(` and `[`, and a template
 *   argument list (`<` right after an identifier character). Prefix operators,
 *   casts and flat chains were measured not to deepen it.
 * - **Native** (Clang): open `(` and `[`; casts, prefix operators and
 *   `sizeof`/`alignof` still waiting for their operand (a binary operator, an
 *   assignment, `,`, `?`, `:` or `;` gives it them); the `{` of a statement
 *   expression; and, per open level, its chain of assignments, of binary
 *   operators and of commas. Comments are skipped, and the count stops where
 *   Clang's own bracket-depth limit (256 per delimiter kind) ends the parse.
 *
 * String and character literals are skipped in both.
 */
export function codelldbNestingDepth(
  text: string,
  parser: CodeLldbNestingParser,
  limit: CodeLldbNestingLimit = CODELLDB_NESTING_LIMITS['win32-x64'][parser]
): number {
  const native = parser === 'native';
  const t = limit.thresholds;
  const W = {
    paren: weightOf(limit, t.paren),
    call: weightOf(limit, t.call),
    bracket: weightOf(limit, t.bracket),
    angle: weightOf(limit, t.angle),
    cast: weightOf(limit, t.cast),
    prefix: weightOf(limit, t.prefix),
    sizeofOp: weightOf(limit, t.sizeofOp),
    statement: Math.max(0, weightOf(limit, t.statementExpression) - weightOf(limit, t.paren)),
    assign: weightOf(limit, t.assign),
    binary: weightOf(limit, t.binary),
    binaryNested: weightOf(limit, t.binaryNested),
    comma: weightOf(limit, t.comma)
  };
  let afterBinary = false; // the last token was a binary operator: a level opened now is its right operand
  // One frame per open delimiter: its kind, where it opened, and its own weight.
  const kinds: number[] = [];
  const opens: number[] = [];
  const own: number[] = [];
  // Saved per frame: what was pending and chained at the level it opened in.
  const savedPending: number[] = [];
  const savedChain: number[] = [];
  const savedBinaries: number[] = [];
  let pending = 0; // casts, prefix operators and sizeof waiting for their operand, at this level
  let chain = 0; // assignments, binary operators and commas at this level
  let binaries = 0; // binary operators since this level's last comma
  let depth = 0;
  let max = 0;
  let expectOperand = true;
  let parens = 0;
  let brackets = 0;
  let i = 0;
  const n = text.length;
  const raise = (amount: number): void => {
    depth += amount;
    if (depth > max) max = depth;
  };
  const push = (kind: number, weight: number): void => {
    kinds.push(kind);
    opens.push(i);
    own.push(weight);
    savedPending.push(pending);
    savedChain.push(chain);
    savedBinaries.push(binaries);
    pending = 0;
    chain = 0;
    binaries = 0;
    raise(weight);
    expectOperand = true;
  };
  const pop = (): number => {
    if (kinds.length === 0) {
      return -1;
    }
    kinds.pop();
    depth -= (own.pop() ?? 0) + pending + chain;
    pending = savedPending.pop() ?? 0;
    chain = savedChain.pop() ?? 0;
    binaries = savedBinaries.pop() ?? 0;
    return opens.pop() ?? -1;
  };
  const endPending = (): void => {
    depth -= pending;
    pending = 0;
    expectOperand = true;
  };
  const addPending = (weight: number): void => {
    pending += weight;
    raise(weight);
  };
  const addChain = (weight: number): void => {
    chain += weight;
    raise(weight);
  };
  while (i < n) {
    const c = text.charCodeAt(i);
    if (isSpace(c)) {
      i += 1;
      continue;
    }
    const wasBinary = afterBinary;
    afterBinary = false;
    if (c === 34 || c === 39) {
      i = skipQuoted(text, i);
      expectOperand = false;
      continue;
    }
    if (native && c === 47 && text.charCodeAt(i + 1) === 42) {
      const close = text.indexOf('*/', i + 2);
      i = close < 0 ? n : close + 2;
      continue;
    }
    if (native && c === 47 && text.charCodeAt(i + 1) === 47) {
      const eol = text.indexOf('\n', i + 2);
      i = eol < 0 ? n : eol + 1;
      continue;
    }
    if (isIdentCode(c)) {
      const start = i;
      while (i < n && isIdentCode(text.charCodeAt(i))) i += 1;
      if (!native && text.charCodeAt(i) === 60) {
        // A template argument list in Simple: `name<` with nothing between.
        push(OPEN_ANGLE, W.angle);
        i += 1;
        continue;
      }
      if (native && expectOperand && SIZEOF_WORDS.has(text.slice(start, i))) {
        addPending(W.sizeofOp);
        continue;
      }
      expectOperand = false;
      continue;
    }
    if (c === 40 || c === 91) {
      const rhs = wasBinary ? W.binaryNested : 0;
      if (c === 91) {
        push(OPEN_BRACKET, W.bracket + rhs);
      } else if (!expectOperand) {
        push(OPEN_CALL, W.call + rhs);
      } else if (native && text.charCodeAt(i + 1) === 123) {
        // A GNU statement expression `({`: its brace is a level of its own.
        push(OPEN_PAREN, W.paren + W.statement + rhs);
      } else {
        push(OPEN_PAREN, W.paren + rhs);
      }
      if (native) {
        if (c === 40) parens += 1;
        else brackets += 1;
        if (parens > CLANG_BRACKET_DEPTH || brackets > CLANG_BRACKET_DEPTH) break;
      }
      i += 1;
      continue;
    }
    if (c === 41 || c === 93) {
      const top = kinds[kinds.length - 1];
      if (native && (top === OPEN_PAREN || top === OPEN_CALL)) parens -= 1;
      else if (native && top === OPEN_BRACKET) brackets -= 1;
      const open = pop();
      i += 1;
      expectOperand = false;
      if (native && top === OPEN_PAREN && open >= 0) {
        // A cast: `(T)` followed by its operand stays pending until that operand ends.
        let k = i;
        while (k < n && isSpace(text.charCodeAt(k))) k += 1;
        const next = text.charCodeAt(k);
        const operand = isIdentCode(next) || next === 40 || next === 34 || next === 39 || next === 33 || next === 126;
        const signed = next === 45 || next === 43 || next === 42 || next === 38;
        if (operand || (signed && isTypeGroup(text, open, i - 1))) {
          addPending(W.cast);
          expectOperand = true;
        }
      }
      continue;
    }
    if (!native) {
      // A closing `>` of a template argument list.
      if (c === 62 && kinds[kinds.length - 1] === OPEN_ANGLE) {
        pop();
        expectOperand = false;
      }
      i += 1;
      continue;
    }
    if (c === 123 || c === 125) {
      // A brace outside a statement expression: no level (nested `{` was measured not to deepen it).
      i += 1;
      expectOperand = c === 123;
      continue;
    }
    // Native operators.
    const two = i + 1 < n ? text.slice(i, i + 2) : '';
    const three = i + 2 < n ? text.slice(i, i + 3) : '';
    if (two === '->' || two === '::') {
      i += 2;
      expectOperand = true;
      continue;
    }
    if (c === 46 /* . */) {
      i += 1;
      expectOperand = true;
      continue;
    }
    if (expectOperand) {
      if (two === '++' || two === '--') {
        addPending(W.prefix);
        i += 2;
        continue;
      }
      if (c === 33 || c === 126 || c === 45 || c === 43 || c === 42 || c === 38) {
        addPending(W.prefix);
        i += 1;
        continue;
      }
      // Anything else where an operand belongs: skip it.
      i += 1;
      continue;
    }
    if (two === '++' || two === '--') {
      // Postfix: no new level, the operand goes on.
      i += 2;
      continue;
    }
    const op = BINARY_3.has(three) || ASSIGNMENTS.has(three) ? three : BINARY_2.has(two) ? two : text[i];
    endPending();
    if (ASSIGNMENTS.has(op)) {
      // Right-associative: each assignment a level until the level ends.
      addChain(W.assign);
    } else if (op === ',') {
      // A comma's operands are separate chains of binary operators.
      depth -= binaries * W.binary;
      chain -= binaries * W.binary;
      binaries = 0;
      addChain(W.comma);
    } else if (op !== '?' && op !== ':' && op !== ';') {
      // `?`, `:` and `;` end operands but build no chain (nested `?:` was measured not to deepen it).
      binaries += 1;
      addChain(W.binary);
      i += op.length;
      afterBinary = true;
      continue;
    }
    i += op.length;
  }
  return max;
}
