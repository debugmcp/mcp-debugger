import { isCobolWhitespace, isDecimalDigit, parseCobolExpression, type CobolDataRef } from '../utils/cobol-expression.js';
import { clipUtf16, trimEcmaScript } from '../utils/engine-text.js';

/** The most UTF-16 units of the condition a refusal quotes. */
const QUOTE_LIMIT = 120;

type Reference = { source: string; ref: CobolDataRef };

/** OR of AND groups. NOT applies to one comparison. */
export interface CobolComparison {
  negate: boolean;
  left: Reference;
  operator: string;
  right: Reference | string | { mantissa: bigint; scale: number };
}

export type CobolBreakpointCondition =
  | { kind: 'native' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'cobol'; groups: CobolComparison[][] };

const FIGURATIVE = new Set([
  'SPACE', 'SPACES', 'ZERO', 'ZEROS', 'ZEROES', 'HIGH-VALUE', 'HIGH-VALUES',
  'LOW-VALUE', 'LOW-VALUES', 'QUOTE', 'QUOTES', 'NULL', 'NULLS'
]);
const OPERATORS = ['<>', '<=', '>=', '==', '=', '<', '>'];
/** The operators COBOL negates in place (`X NOT = Y`); it has no NOT form of the others. */
const NEGATABLE = new Set(['=', '<', '>']);
const ACCEPTED_FORMS = 'Write a data name, an operator and a number, a quoted text or another data name;'
  + ' the operators are = (or ==), NOT =, <>, <, NOT <, >, NOT >, <= and >=; join comparisons with AND or OR, and put NOT before one to negate it.'
  + ' A level-88 condition name is not a condition here: compare its parent item.'
  + ' Or use /nat for C (e.g. /nat b_19[0] > 15).';

export function parseCobolBreakpointCondition(source: string, native = false): CobolBreakpointCondition {
  // ECMAScript's trim, spelled out (`engine-text.ts`): the shim forwards a native condition trimmed the same way.
  const input = trimEcmaScript(source);
  let offset = 0;
  let detail = '';
  const invalid = (): CobolBreakpointCondition => ({
    kind: 'invalid',
    // The condition is quoted bounded: the reason becomes a stored breakpoint message (issue #1487).
    reason: 'Unsupported COBOL breakpoint condition "' + (source.length > QUOTE_LIMIT ? clipUtf16(source, QUOTE_LIMIT) + '…' : source) + '". ' + detail + ACCEPTED_FORMS
  });
  // Engine prefixes require literal spaces before the first non-whitespace character.
  if (input.startsWith('/nat ') || input.startsWith('/py ')) {
    offset = input[1] === 'n' ? 5 : 4;
    while (input[offset] === ' ') offset++;
    return isCobolWhitespace(input.charCodeAt(offset)) ? invalid() : { kind: 'native' };
  }
  if (native && input && !input.startsWith('/')) return { kind: 'native' };

  function skipWhitespace(): boolean {
    const start = offset;
    while (isCobolWhitespace(input.charCodeAt(offset))) offset++;
    return offset !== start;
  }

  function keyword(word: 'NOT' | 'AND' | 'OR'): boolean {
    for (let i = 0; i < word.length; i++) {
      const code = input.charCodeAt(offset + i);
      const upper = word.charCodeAt(i);
      if (code !== upper && code !== upper + 32) return false;
    }
    const end = offset + word.length;
    return end === input.length || isCobolWhitespace(input.charCodeAt(end));
  }

  /** COBOL's infix NOT (`X NOT = Y`): NOT, then an operator, with or without a space between. */
  function infixNot(): boolean {
    for (let i = 0; i < 3; i++) {
      const code = input.charCodeAt(offset + i);
      const upper = 'NOT'.charCodeAt(i);
      if (code !== upper && code !== upper + 32) return false;
    }
    let next = offset + 3;
    while (isCobolWhitespace(input.charCodeAt(next))) next++;
    const ch = input[next];
    return ch === '<' || ch === '>' || ch === '=';
  }

  function separator(): boolean {
    // A dangling connective is part of the malformed operand for diagnostics.
    return (offset + 3 < input.length && keyword('AND')) || (offset + 2 < input.length && keyword('OR'));
  }

  // Scan to a comparison or a whitespace-delimited connective. The expression
  // parser owns qualification, subscripts and reference modification.
  function reference(start = offset): Reference | undefined {
    let end = offset;
    while (offset < input.length) {
      if (skipWhitespace()) {
        if (separator() || infixNot()) break;
      } else {
        const ch = input[offset];
        if (ch === '<' || ch === '>' || ch === '=') break;
        end = ++offset;
      }
    }
    const source = input.slice(start, end);
    if (!source) return undefined;
    const parsed = parseCobolExpression(source);
    if (!parsed || parsed.fn || parsed.prefix) return undefined;
    const name = parsed.ref.names[0];
    if (name === 'AND' || name === 'OR' || name === 'NOT') return undefined;
    if (FIGURATIVE.has(name)) {
      detail = 'Figurative constant ' + name + ' is unsupported. ';
      return undefined;
    }
    return { source, ref: parsed.ref };
  }

  function quoted(delimiter: string): string | undefined {
    let start = ++offset;
    const chunks: string[] = [];
    while (offset < input.length) {
      if (input.charCodeAt(offset) > 255) return undefined;
      if (input[offset++] !== delimiter) continue;
      chunks.push(input.slice(start, offset - 1));
      if (input[offset] !== delimiter) {
        if (offset !== input.length && !skipWhitespace()) return undefined;
        return chunks.join(delimiter);
      }
      start = ++offset;
    }
    return undefined;
  }

  function operand(): CobolComparison['right'] | undefined {
    const start = offset;
    const ch = input[offset];
    if (ch === "'" || ch === '"') return quoted(ch);
    if (ch === '+' || ch === '-') offset++;
    if (!isDecimalDigit(input.charCodeAt(offset))) return reference(start);
    while (isDecimalDigit(input.charCodeAt(offset))) offset++;
    const integerEnd = offset;
    if (input[offset] === '.') {
      offset++;
      if (!isDecimalDigit(input.charCodeAt(offset))) return undefined;
      while (isDecimalDigit(input.charCodeAt(offset))) offset++;
    }
    const end = offset;
    const spaced = skipWhitespace();
    if (offset !== input.length && !(spaced && separator())) {
      // COBOL names may start with digits. Keep the prefix without rewinding.
      return reference(start);
    }
    const fraction = input.slice(integerEnd + 1, end);
    return { mantissa: BigInt(input.slice(start, integerEnd) + fraction), scale: fraction.length };
  }

  const groups: CobolComparison[][] = [[]];
  for (;;) {
    const negate = keyword('NOT');
    if (negate) {
      offset += 3;
      skipWhitespace();
    }
    const left = reference();
    if (!left) return invalid();
    // The reference stops before an infix NOT only when an operator follows it.
    const infix = infixNot();
    if (infix) {
      offset += 3;
      skipWhitespace();
    }
    const operator = OPERATORS.find(op => input.startsWith(op, offset));
    if (!operator) return invalid();
    if (infix && !NEGATABLE.has(operator)) {
      detail = 'NOT before an operator goes only with =, < or >. ';
      return invalid();
    }
    offset += operator.length;
    skipWhitespace();
    const right = operand();
    if (right === undefined) return invalid();
    // A leading NOT and an infix NOT cancel (`NOT X NOT = Y` is X = Y).
    groups[groups.length - 1].push({ negate: negate !== infix, left, operator, right });
    if (offset === input.length) return { kind: 'cobol', groups };
    if (keyword('OR')) {
      groups.push([]);
      offset += 2;
    } else if (keyword('AND')) {
      offset += 3;
    } else {
      return invalid();
    }
    skipWhitespace();
  }
}
