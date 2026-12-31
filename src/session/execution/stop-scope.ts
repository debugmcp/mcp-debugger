import type { SessionStopInfo } from '@debugmcp/shared';

/**
 * Private session-layer record of what a DAP `stopped` event reported for
 * `allThreadsStopped`, keyed by the recorded `SessionStopInfo` object's
 * identity (issue #1599). Kept out of the published stop record so non-pause
 * tool answers (`list_debug_sessions`, `get_stack_trace`, `wait_for_stop`,
 * `step_*`) stay unchanged and engines like js-debug do not expose a
 * misleading `allThreadsStopped: false` field to callers.
 */
const stopScopes = new WeakMap<SessionStopInfo, boolean>();

/** Record the stop's reported `allThreadsStopped` flag when it is a literal boolean. */
export function recordStopScope(stop: SessionStopInfo, allThreadsStopped: unknown): void {
  if (typeof allThreadsStopped === 'boolean') {
    stopScopes.set(stop, allThreadsStopped);
  }
}

/** Whether the stop explicitly reported `allThreadsStopped: false`. */
export function isPartialStop(stop: SessionStopInfo | undefined): boolean {
  return stop !== undefined && stopScopes.get(stop) === false;
}

/** Whether the stop explicitly reported `allThreadsStopped: true`. */
export function isAllThreadsStop(stop: SessionStopInfo | undefined): boolean {
  return stop !== undefined && stopScopes.get(stop) === true;
}

/**
 * Whether a paused stop with `allThreadsStopped: false` still requires sending
 * a pause request for `threadId` (`0` or `undefined` means pause all threads;
 * a nonzero id means pause that specific thread) (issue #1599).
 */
export function partialStopRequiresPause(
  stop: SessionStopInfo | undefined,
  threadId: number | undefined
): boolean {
  return isPartialStop(stop) && (!threadId || threadId !== stop?.threadId);
}
