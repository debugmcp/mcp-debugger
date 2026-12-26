import type { CobolComparison } from '@debugmcp/shared';
import type { SentEntry } from './breakpoint-table.js';
import { resolveDataName } from './name-resolver.js';
import { engineFrameId, type CachedFrame, type SessionState } from './session-state.js';
import type { VariablesHandler } from './handlers/variables.js';

type Scalar = Exclude<CobolComparison['right'], string[]>;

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
export function conditionEvaluator(state: SessionState, variables: VariablesHandler, frame: CachedFrame) {
  const values = new Map<string, Scalar>();
  async function read(names: string[]): Promise<Scalar> {
    const name = names.join(' OF ');
    const cached = values.get(name);
    if (cached !== undefined) return cached;
    if (!frame.program) throw new Error('no COBOL program');
    const resolution = resolveDataName(state.registry, frame.program, names);
    if (resolution.kind !== 'found') throw new Error(name + (resolution.kind === 'none' ? ' not found' : ' is ambiguous'));
    const item = resolution.item;
    if (item.occursDims.length || item.level === 88) throw new Error(name + ' is not a scalar data item');
    const { decoded, error } = await variables.render(engineFrameId(frame), frame.program, item, []);
    const value = decoded?.numeric ?? (decoded?.kind === 'text' ? decoded.text : undefined);
    if (value === undefined) throw new Error(name + ': ' + (error ?? decoded?.invalid ?? 'expected fixed-point numeric or text'));
    values.set(name, value);
    return value;
  }
  return async (groups: CobolComparison[][]): Promise<boolean> => {
    for (const group of groups) {
      let pass = true;
      for (const { left, right, operator, negate } of group) {
        const order = compare(await read(left), Array.isArray(right) ? await read(right) : right);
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
