import { parseCobolExpression, type CobolDataRef } from '../utils/cobol-expression.js';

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

export function parseCobolBreakpointCondition(source: string, native = false): CobolBreakpointCondition {
  const input = source.trim();
  if (/^\/(nat|py) +\S/.test(input) || (native && input && !input.startsWith('/'))) return { kind: 'native' };
  let detail = '';
  const invalid = (): CobolBreakpointCondition => ({
    kind: 'invalid',
    reason: 'Unsupported COBOL breakpoint condition "' + source + '". ' + detail + 'Compare a data name with a literal or another name, or use /nat for C (e.g. /nat b_19[0] > 15).'
  });
  let offset = 0;
  function take(pattern: RegExp): string | undefined {
    pattern.lastIndex = offset;
    const match = pattern.exec(input);
    if (!match) return undefined;
    offset = pattern.lastIndex;
    return match[0];
  }
  // Check a fixed-width word boundary at each space, never the whole remaining
  // whitespace run. Keep qualification and subscript syntax for the evaluate parser.
  const boundary = /[<>=]|\s(?=(?:AND|OR)\s)/ig;
  function reference(): Reference | undefined {
    boundary.lastIndex = offset;
    const end = boundary.exec(input)?.index ?? input.length;
    const source = input.slice(offset, end).trim();
    offset = end;
    if (!source) return undefined;
    const parsed = parseCobolExpression(source);
    if (!parsed || parsed.fn || parsed.prefix) return undefined;
    if (/^(AND|OR|NOT)$/.test(parsed.ref.names[0])) return undefined;
    if (/^(SPACES?|ZERO(?:S|ES)?|HIGH-VALUES?|LOW-VALUES?|QUOTES?|NULLS?)$/.test(parsed.ref.names[0])) {
      detail = 'Figurative constant ' + parsed.ref.names[0] + ' is unsupported. ';
      return undefined;
    }
    return { source, ref: parsed.ref };
  }

  const groups: CobolComparison[][] = [[]];
  for (;;) {
    take(/\s+/y);
    const negate = !!take(/NOT\s+/iy);
    const left = reference();
    const operator = take(/<>|<=|>=|==|=|<|>/y);
    if (!left || !operator) return invalid();
    take(/\s+/y);
    const decimal = take(/[+-]?\d+(?:\.\d+)?(?=\s+(?:AND|OR)\s|$)/iy);
    const quoted = decimal ? undefined : take(/'(?:''|[^'])*'|"(?:""|[^"])*"/y);
    let right: CobolComparison['right'];
    if (decimal) {
      right = { mantissa: BigInt(decimal.replace('.', '')), scale: decimal.split('.')[1]?.length ?? 0 };
    } else if (quoted) {
      right = quoted.slice(1, -1).replaceAll(quoted[0].repeat(2), quoted[0]);
      if (/[^\x00-\xff]/.test(right)) return invalid();
    } else {
      const names = reference();
      if (!names) return invalid();
      right = names;
    }
    groups[groups.length - 1].push({ negate, left, operator, right });
    if (offset === input.length) return { kind: 'cobol', groups };
    if (take(/\s+OR(?=\s)/iy)) groups.push([]);
    else if (!take(/\s+AND(?=\s)/iy)) return invalid();
  }
}
