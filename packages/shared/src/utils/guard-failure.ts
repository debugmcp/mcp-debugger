/**
 * The one fail-open rule for a check the server makes on an engine's behalf
 * (issues #1334, #1487): a check that throws proves nothing about the input,
 * so the input is sent as written and the answer says it was not checked.
 * Used by the engine-wire funnel, by `set_breakpoint`'s early logpoint and
 * condition checks, and by the launch-time logpoint check.
 */
import { clipUtf16 } from './engine-text.js';

/** The note a caller sees when a check failed instead of deciding. */
export function guardFailureNote(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `Not checked (the check failed: ${reason.length > 200 ? `${clipUtf16(reason, 200)}…` : reason}); sent as written.`;
}

export type GuardOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly note: string; readonly error: unknown };

/** Run a synchronous check; a throw becomes `{ ok: false, note }`, never an exception. */
export function runGuard<T>(check: () => T): GuardOutcome<T> {
  try {
    return { ok: true, value: check() };
  } catch (error) {
    return { ok: false, note: guardFailureNote(error), error };
  }
}

/**
 * Where the engine-wire funnel puts that note on a response it sent unchecked:
 * a field of the response body that no DAP client reads. `evaluate_expression`
 * reports it as `unchecked`.
 */
export const ENGINE_GUARD_UNCHECKED_FIELD = '__mcpDebuggerUnchecked';

/**
 * Where the funnel puts the notes of a breakpoint request the engine refused
 * as a whole after the guard failed for some of its entries: an array aligned
 * with the request's `breakpoints` (issue #1487).
 */
export const ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD = '__mcpDebuggerUncheckedEntries';

/**
 * The typed marker of the funnel's own refusal on the failed response it
 * answers with: consumers compare this, never the wording (issue #1487).
 */
export const ENGINE_GUARD_REFUSED_FIELD = '__mcpDebuggerRefused';

/** The longest "Not checked" note any consumer accepts (`guardFailureNote` stays well under it). */
export const UNCHECKED_NOTE_LIMIT = 300;

/** A "Not checked" note as carried in a typed field, bounded; anything else is no note. */
export function uncheckedNoteField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? clipUtf16(value, UNCHECKED_NOTE_LIMIT) : undefined;
}

/** The note the funnel stamped on one answered entry (`ENGINE_GUARD_UNCHECKED_FIELD`). */
export function uncheckedNoteOf(entry: unknown): string | undefined {
  return entry !== null && typeof entry === 'object'
    ? uncheckedNoteField((entry as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD])
    : undefined;
}

/** Whether an error is the funnel's own refusal: the typed marker on its failed response. */
export function isEngineGuardRefusal(error: unknown): boolean {
  const body = (error as { response?: { body?: unknown } } | undefined)?.response?.body;
  return body !== null && typeof body === 'object' && (body as Record<string, unknown>)[ENGINE_GUARD_REFUSED_FIELD] === true;
}

/** The requests whose expression the engine-wire funnel judges (`EngineExpressionRequest`). */
export const ENGINE_EXPRESSION_COMMANDS: ReadonlySet<string> = new Set(['evaluate', 'dataBreakpointInfo']);
