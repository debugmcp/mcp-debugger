/** OR of AND groups. NOT applies to one comparison. */
export interface CobolComparison {
  negate: boolean;
  left: string[];
  operator: string;
  right: string[] | string | { mantissa: bigint; scale: number };
}

export type CobolBreakpointCondition =
  | { kind: 'native' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'cobol'; groups: CobolComparison[][] };

export function parseCobolBreakpointCondition(source: string): CobolBreakpointCondition {
  const input = source.trim();
  if (/^\/nat +\S/.test(input)) return { kind: 'native' };
  const invalid = (): CobolBreakpointCondition => ({
    kind: 'invalid',
    reason: 'Unsupported COBOL breakpoint condition "' + source + '". Compare a data name with a literal or another name, or use /nat for C (e.g. /nat b_19[0] > 15).'
  });
  let offset = 0;
  function take(pattern: RegExp): string | undefined {
    pattern.lastIndex = offset;
    const match = pattern.exec(input);
    if (!match) return undefined;
    offset = pattern.lastIndex;
    return match[0].trimStart();
  }
  function reference(): string[] | undefined {
    const names: string[] = [];
    do {
      const name = take(/\s*[a-z][a-z0-9]*(?:-[a-z0-9]+)*/iy);
      if (!name || /^(AND|OR|NOT|OF)$/i.test(name)) return undefined;
      names.push(name.toUpperCase());
    } while (take(/\s+OF(?=\s)/iy));
    return names;
  }

  const groups: CobolComparison[][] = [[]];
  for (;;) {
    const negate = !!take(/\s*NOT(?=\s)/iy);
    const left = reference();
    const operator = take(/\s*(?:<>|<=|>=|==|=|<|>)/y);
    if (!left || !operator) return invalid();
    const decimal = take(/\s*[+-]?\d+(?:\.\d+)?/y);
    const quoted = decimal ? undefined : take(/\s*(?:'(?:''|[^'])*'|"(?:""|[^"])*")/y);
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
