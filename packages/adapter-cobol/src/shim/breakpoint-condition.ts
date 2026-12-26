import type { CobolComparison } from '@debugmcp/shared';
import type { SentEntry } from './breakpoint-table.js';
import { resolveDataName } from './name-resolver.js';
import { comparisonKind } from '../decoder/index.js';
import type { ManifestRegistry, ProgramEntry } from './manifest-registry.js';
import type { CachedFrame } from './session-state.js';
import type { EvaluateHandler } from './handlers/evaluate.js';

type Reference = CobolComparison['left'];
type Scalar = Exclude<CobolComparison['right'], Reference>;

export function validateOperands(registry: ManifestRegistry, entry: ProgramEntry, groups: CobolComparison[][]): void {
  function lookup(names: string[]) {
    const resolution = resolveDataName(registry, entry, names);
    if (resolution.kind !== 'found') {
      const why = resolution.kind === 'none' ? 'not found' : 'ambiguous';
      throw new Error(names.join(' OF ') + ' ' + why + ' in ' + entry.program.programId);
    }
    return resolution.item;
  }

  function kind({ source, ref }: Reference) {
    const item = lookup(ref.names);
    if (item.level === 88) throw new Error(source + ' is a level-88 condition name');
    if (item.occursDims.length !== ref.subscripts.length) {
      throw new Error(source + ' requires ' + item.occursDims.length + ' subscript(s)');
    }
    const type = comparisonKind(item);
    if (!type) throw new Error(source + ' (' + (item.picture ?? item.usage ?? 'group') + ') requires fixed-point or text storage');
    const operands = [...ref.subscripts, ref.refmod?.start, ref.refmod?.length];
    operands.forEach((operand, i) => {
      if (!operand) return;
      if (operand.kind === 'ident') {
        const index = lookup([operand.name]);
        if (index.occursDims.length || comparisonKind(index) !== 'numeric') {
          throw new Error(operand.name + ' must be a scalar number');
        }
      } else {
        const max = item.occursDims[i]?.max ?? item.size;
        if (operand.value < 1 || operand.value > max) throw new Error(source + ' index outside 1..' + max);
      }
    });
    const slice = ref.refmod;
    if (slice?.start.kind === 'int' && slice.length?.kind === 'int' && slice.start.value + slice.length.value - 1 > item.size) {
      throw new Error(source + ' exceeds the item size');
    }
    return slice ? 'text' : type;
  }

  for (const group of groups) {
    for (const { left, right } of group) {
      const lhs = kind(left);
      const rhs = typeof right === 'string' ? 'text' : 'ref' in right ? kind(right) : 'numeric';
      if (lhs !== rhs) throw new Error('cannot compare text with a number');
    }
  }
}

function compare(left: Scalar, right: Scalar): number {
  if (typeof left === 'string' && typeof right === 'string') {
    const width = Math.max(left.length, right.length);
    const a = left.padEnd(width);
    const b = right.padEnd(width);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (typeof left === 'string' || typeof right === 'string') throw new Error('cannot compare text with a number');
  const scale = Math.max(left.scale, right.scale);
  const a = left.mantissa * 10n ** BigInt(scale - left.scale);
  const b = right.mantissa * 10n ** BigInt(scale - right.scale);
  return a === b ? 0 : a < b ? -1 : 1;
}

function matches(order: number, operator: string): boolean {
  switch (operator) {
    case '=': case '==': return order === 0;
    case '<>': return order !== 0;
    case '<': return order < 0;
    case '>': return order > 0;
    case '<=': return order <= 0;
    case '>=': return order >= 0;
    default: throw new Error('unknown comparison ' + operator);
  }
}

/** Read each operand at most once per stop. Never fall back to evaluating an unknown name as C. */
export function conditionEvaluator(evaluator: EvaluateHandler, frame: CachedFrame) {
  const values = new Map<string, Scalar>();
  async function read({ source: name }: Reference): Promise<Scalar> {
    const cached = values.get(name);
    if (cached !== undefined) return cached;
    const outcome = await evaluator.evaluate(name, frame);
    if (outcome.kind !== 'response') throw new Error(outcome.kind === 'error' ? outcome.message : outcome.reason);
    const { decoded } = outcome;
    const value = decoded?.numeric ?? (decoded?.kind === 'text' ? decoded.text : undefined);
    if (value === undefined) throw new Error(name + ': ' + (decoded?.invalid ?? outcome.body.result));
    values.set(name, value);
    return value;
  }
  return async (groups: CobolComparison[][]): Promise<boolean> => {
    for (const group of groups) {
      let pass = true;
      for (const { left, right, operator, negate } of group) {
        const order = compare(await read(left), typeof right !== 'string' && 'ref' in right ? await read(right) : right);
        if (matches(order, operator) === negate) {
          pass = false;
          break;
        }
      }
      if (pass) return true;
    }
    return false;
  };
}

/** Filter a copy so a false comparison never removes a breakpoint from the next hit. */
export async function matchingRoles(entry: SentEntry, evaluate: ReturnType<typeof conditionEvaluator>): Promise<SentEntry> {
  const active: SentEntry = { ...entry, user: false, logpoint: true, fnIds: [], logMessages: [] };
  for (const target of entry.targets ?? []) {
    if (target.groups && !(await evaluate(target.groups))) continue;
    if (target.fnId !== undefined) {
      active.fnIds.push(target.fnId);
    } else {
      active.user = true;
      if (target.logMessage) active.logMessages.push(target.logMessage);
      else active.logpoint = false;
    }
  }
  return active;
}
