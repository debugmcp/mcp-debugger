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

/** The requests whose expression the engine-wire funnel judges (`EngineExpressionRequest`). */
export const ENGINE_EXPRESSION_COMMANDS: ReadonlySet<string> = new Set(['evaluate', 'dataBreakpointInfo']);
