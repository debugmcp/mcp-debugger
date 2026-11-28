import { SessionState } from '@debugmcp/shared';
import type { DebugSessionInfo } from '@debugmcp/shared';
import type { ManagedSession } from '../../src/session/session-store.js';

/**
 * Compile-only contract, included by tsconfig.spec.json and never executed.
 * Removing readonly from ManagedSession makes the seven @ts-expect-error
 * directives of the first function fail (TS2578); removing it from
 * DebugSessionInfo makes the one in the second fail. Such an error is never
 * to be recorded in tests/typecheck-baseline.json: it says a guarantee is
 * gone, and a baseline that lists this file hides that.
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

export function publicSessionStateIsReadonly(info: DebugSessionInfo): void {
  // @ts-expect-error -- state is readonly on the public session type too
  info.state = SessionState.PAUSED;
}

/**
 * The route readonly leaves open without a cast: a read-only object is
 * assignable to a type that declares the same property mutable. This must
 * keep compiling for as long as the limit is documented; if it stops, the
 * compiler has closed the route, and the property comment and
 * docs/architecture/session-state-machine.md are to be updated.
 */
export function aMutableViewStillCompiles(session: ManagedSession): void {
  const view: { state: SessionState } = session;
  view.state = SessionState.PAUSED;
}
