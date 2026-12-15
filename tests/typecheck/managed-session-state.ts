import { SessionState } from '@debugmcp/shared';
import type { DebugSessionInfo } from '@debugmcp/shared';
import type { DebuggerOffView } from '../../src/session/debugger-off.js';
import type { SettleCandidate } from '../../src/session/execution/tree-settle.js';
import type { ManagedSession } from '../../src/session/session-store.js';

/**
 * Compile-only contract, never executed. `npm run typecheck` compiles it
 * (tsconfig.typecheck.json includes tests/typecheck), and that check has no
 * baseline, so an unused directive here fails it outright; the tests' type
 * check compiles it too. Removing readonly from ManagedSession makes the
 * seven @ts-expect-error directives of the first function unused (TS2578),
 * from DebugSessionInfo the one in the second, from DebuggerOffView or
 * SettleCandidate its one in the third.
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

export function sessionSlicesAreReadonly(view: DebuggerOffView, candidate: SettleCandidate): void {
  // @ts-expect-error -- state is readonly on the debugger-off slice
  view.state = SessionState.PAUSED;
  // @ts-expect-error -- state is readonly on the settle candidate
  candidate.state = SessionState.PAUSED;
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
