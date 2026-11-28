import { SessionState } from '@debugmcp/shared';
import type { ManagedSession } from '../../src/session/session-store.js';

/**
 * Compile-only contract, included by tsconfig.spec.json and never executed.
 * Removing readonly makes all seven @ts-expect-error directives fail (TS2578).
 */
export function managedSessionStateIsReadonly(session: ManagedSession): void {
  // @ts-expect-error -- state is readonly: plain assignment
  session.state = SessionState.PAUSED;
  // @ts-expect-error -- state is readonly: string index
  session['state'] = SessionState.PAUSED;
  const key = 'state';
  // @ts-expect-error -- state is readonly: constant key
  session[key] = SessionState.PAUSED;
  // @ts-expect-error -- state is readonly: non-null assignment target
  session.state! = SessionState.PAUSED;
  // @ts-expect-error -- state is readonly: destructuring target
  ({ state: session.state } = { state: SessionState.PAUSED });
  // @ts-expect-error -- state is readonly: logical assignment
  session.state ||= SessionState.PAUSED;
  // @ts-expect-error -- state is readonly: for-of target
  for (session.state of [SessionState.PAUSED]) { /* compile-only */ }
}
