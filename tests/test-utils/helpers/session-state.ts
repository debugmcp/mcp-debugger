import type { SessionState } from '@debugmcp/shared';
import type { ManagedSession } from '../../../src/session/session-store.js';

/**
 * Sets up a test state with the same plain write the fixture used before state
 * became readonly (#1362). No gate, shadow, timestamps or listeners are run.
 * Keep the test-only cast that removes readonly here.
 */
export function setSessionStateForTest(session: ManagedSession, state: SessionState): void {
  (session as { state: SessionState }).state = state;
}
