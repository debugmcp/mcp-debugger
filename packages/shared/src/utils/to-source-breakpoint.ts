import type { AdapterPolicy } from '../interfaces/adapter-policy.js';
/**
 * The single mapper from stored breakpoint fields to a DAP SourceBreakpoint.
 *
 * There are four places that build setBreakpoints arrays (SessionManager live
 * re-send, proxy worker initial breakpoints, connection-manager helper, and
 * the js-debug handshake). Before this mapper existed each mapped its own
 * subset of fields, so optional fields were silently dropped on some paths
 * (suspendPolicy never survived a launch, for example). All four now share
 * this function — add new per-breakpoint fields HERE, nowhere else (#235).
 */
import { DebugProtocol } from '@vscode/debugprotocol';

/** Exact lowercase UUID v4 spelling issued by BreakpointController. */
export function isBreakpointId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export interface BreakpointFields {
  id?: string;
  line: number;
  /** Durable asked-for line recorded in every addressing mode (issue #1593). */
  sourceLine?: number;
  /** Asked-for line recorded in assert/content loud-snapping modes (issue #271). */
  requestedLine?: number;
  condition?: string;
  logMessage?: string;
  /**
   * The checked repair the adapter receives in place of `logMessage` (issues
   * #1334, #1349). The session store keeps the caller's text in `logMessage`;
   * a record that leaves the store for the worker carries the wire there
   * instead (`toInitialBreakpoint`), so the worker never sees this field.
   */
  wireLogMessage?: string;
  /** Java/JDI-only suspend policy, passed through as a non-standard field */
  suspendPolicy?: 'all' | 'thread';
}

/**
 * The durable 1-based line a stored source breakpoint was asked for (issue
 * #1593): `sourceLine` (recorded in every addressing mode), falling back to
 * `requestedLine` and finally `line` for records constructed without it.
 */
export function askedLineOf(bp: { line: number; sourceLine?: number; requestedLine?: number }): number {
  return bp.sourceLine ?? bp.requestedLine ?? bp.line;
}

export interface LineBatchConflict<T> {
  /** The later entry held back from the batch. */
  entry: T;
  /** The earlier entry in the batch that already occupies `line`. */
  existing: T;
  /** The 1-based asked-for line that collided. */
  line: number;
}

export interface UniqueLineBatch<T> {
  /** Entries safe to send to the engine (at most one per asked-for line, in order). */
  toSend: T[];
  /** Later entries held back because an earlier entry already occupies the same asked-for line. */
  heldBack: LineBatchConflict<T>[];
}

/**
 * Verify per-file asked-for line uniqueness for a batch of source breakpoints
 * (issue #1593). When `policy?.oneSourceBreakpointPerLine === true`, the first
 * entry for each asked-for line is kept in `toSend` and every later entry on
 * that line is placed in `heldBack` naming the earlier occupant. Otherwise
 * every entry passes through to `toSend`.
 */
export function partitionUniqueLineBatch<
  T extends { line: number; sourceLine?: number; requestedLine?: number }
>(
  entries: readonly T[],
  policy?: AdapterPolicy | Pick<AdapterPolicy, 'oneSourceBreakpointPerLine'> | null
): UniqueLineBatch<T> {
  if (policy?.oneSourceBreakpointPerLine !== true) {
    return { toSend: [...entries], heldBack: [] };
  }
  const seen = new Map<number, T>();
  const toSend: T[] = [];
  const heldBack: LineBatchConflict<T>[] = [];
  for (const entry of entries) {
    const line = askedLineOf(entry);
    const existing = seen.get(line);
    if (existing !== undefined) {
      heldBack.push({ entry, existing, line });
    } else {
      seen.set(line, entry);
      toSend.push(entry);
    }
  }
  return { toSend, heldBack };
}

export function toSourceBreakpoint(bp: BreakpointFields): DebugProtocol.SourceBreakpoint {
  const logMessage = bp.wireLogMessage ?? bp.logMessage;
  return {
    line: bp.line,
    ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
    ...(logMessage !== undefined ? { logMessage } : {}),
    ...(bp.suspendPolicy !== undefined ? { suspendPolicy: bp.suspendPolicy } : {}),
  };
}

/** A stored breakpoint as it leaves the session store for the worker: the fields the worker's own mapping reads. */
export interface InitialBreakpoint {
  id?: string;
  file: string;
  line: number;
  condition?: string;
  logMessage?: string;
  suspendPolicy?: 'all' | 'thread';
}

/**
 * The one place a stored breakpoint is copied for the proxy worker — a
 * launch's initial set, a child's adoption (issues #1334, #1349): the wire,
 * when the run's check produced one, goes in `logMessage`, which is the field
 * the worker and the IPC parser carry to the adapter unchanged. On engines
 * with `oneSourceBreakpointPerLine` (issue #1593), the line carried is the
 * durable asked-for line (`askedLineOf(bp)`), never a mutated bound line.
 */
export function toInitialBreakpoint(
  bp: BreakpointFields & { id?: string; file: string },
  policy?: AdapterPolicy | Pick<AdapterPolicy, 'oneSourceBreakpointPerLine'> | null
): InitialBreakpoint {
  return {
    id: bp.id,
    file: bp.file,
    line: policy?.oneSourceBreakpointPerLine === true ? askedLineOf(bp) : bp.line,
    condition: bp.condition,
    logMessage: bp.wireLogMessage ?? bp.logMessage,
    suspendPolicy: bp.suspendPolicy,
  };
}

/**
 * The wire form a given adapter must receive (issue #850): the policy's
 * logpoints.toWire when it declares one (js-debug compiles logpoints into
 * conditions), otherwise the plain mapping above. On engines with
 * `oneSourceBreakpointPerLine` (issue #1593), the line sent is always the
 * durable asked-for line (`askedLineOf(bp)`), never a mutated bound line.
 * Use this at every setBreakpoints construction site that knows its policy.
 */
export function toWireSourceBreakpoint(
  bp: BreakpointFields,
  policy?: AdapterPolicy | Pick<AdapterPolicy, 'logpoints' | 'oneSourceBreakpointPerLine'> | null
): DebugProtocol.SourceBreakpoint {
  const effective =
    policy?.oneSourceBreakpointPerLine === true
      ? { ...bp, line: askedLineOf(bp) }
      : bp;
  return policy?.logpoints?.toWire?.(effective) ?? toSourceBreakpoint(effective);
}

export interface FunctionBreakpointFields {
  functionName: string;
  condition?: string;
}

/**
 * The single mapper to a DAP FunctionBreakpoint (issue #271 phase 3) — same
 * rule as toSourceBreakpoint: every setFunctionBreakpoints construction site
 * (live sync, worker initial send) maps through here.
 */
export function toFunctionBreakpoint(bp: FunctionBreakpointFields): DebugProtocol.FunctionBreakpoint {
  return {
    name: bp.functionName,
    ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
  };
}
