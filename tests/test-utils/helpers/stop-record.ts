import type { SessionStopInfo } from '@debugmcp/shared';
import { applyStop, type OperationRef, type StopHolder, type StopRecord } from '../../../src/session/stop-record.js';

/**
 * Gives a test session a stop the way the core applies one (tracking issue
 * #1362, stage "stop record"): a record with an id of its own, and
 * `lastStop` set to its info. A test that assigns `lastStop` itself writes
 * around the record, and every comparison of stops (the pins, the snapshot's
 * check, the resolver's gate, the shadow's guards) then reads that session
 * as having no record. Runs no gate, shadow or listener, like
 * `setSessionStateForTest`.
 */
export function setStopForTest(
  session: StopHolder,
  info: Partial<SessionStopInfo> & { reason: string },
  opts: { shown?: boolean; cause?: OperationRef } = {}
): StopRecord {
  // A complete stop is recorded as the very object given, as the core records its own.
  const complete: SessionStopInfo = typeof info.timestamp === 'number'
    ? info as SessionStopInfo
    : { timestamp: Date.now(), ...info };
  return applyStop(session, complete, { shown: opts.shown ?? true, ...(opts.cause ? { cause: opts.cause } : {}) });
}
