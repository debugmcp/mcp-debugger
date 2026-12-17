import { nextOperationId, type OperationId } from '../stop-record.js';

/** A pause request scoped to the proxy generation that received it. */
export interface PauseIntent {
  /** The pause's identity (tracking issue #1362): the `cause` its stop names. */
  id: OperationId;
  generation: number;
  source: 'user' | 'attach';
  armedAt: number;
  /** The thread the pause was sent for (0: every thread). */
  threadId?: number;
}

interface PauseIntentSession {
  proxyGeneration?: number;
  pauseIntent?: PauseIntent;
}

/** Start a new proxy generation and invalidate every earlier pause request. */
export function beginProxyGeneration(session: PauseIntentSession): number {
  const generation = (session.proxyGeneration ?? 0) + 1;
  session.proxyGeneration = generation;
  session.pauseIntent = undefined;
  return generation;
}

/** Arm a pause against the currently installed proxy only. */
export function armPauseIntent(
  session: PauseIntentSession,
  source: PauseIntent['source'],
  threadId?: number
): PauseIntent {
  const intent: PauseIntent = {
    id: nextOperationId(),
    generation: session.proxyGeneration ?? 0,
    source,
    armedAt: Date.now(),
    ...(typeof threadId === 'number' ? { threadId } : {})
  };
  session.pauseIntent = intent;
  return intent;
}

/** Whether this session's intent belongs to its current proxy generation. */
export function hasCurrentPauseIntent(session: PauseIntentSession): boolean {
  return session.pauseIntent !== undefined &&
    session.pauseIntent.generation === (session.proxyGeneration ?? 0);
}

/** Return the current generation's intent, excluding any stale worker intent. */
export function getCurrentPauseIntent(session: PauseIntentSession): PauseIntent | undefined {
  return hasCurrentPauseIntent(session) ? session.pauseIntent : undefined;
}

/** Clear one current intent, optionally only if it is the expected one (by id). */
export function clearPauseIntent(
  session: PauseIntentSession,
  expected?: PauseIntent
): void {
  if (!expected || session.pauseIntent?.id === expected.id) {
    session.pauseIntent = undefined;
  }
}
