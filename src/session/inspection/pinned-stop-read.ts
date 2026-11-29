/**
 * Pins (tracking issue #1362, stage "stop record"; issue #1348): an answer
 * that describes a stop takes that stop's identity before its first await and
 * checks every read it makes against it, so no answer carries one stop's
 * location and another's reason.
 *
 * The rule, in `readPinnedStop`:
 *
 * 1. The pin is the session's stop record, taken synchronously
 *    (`pinStop`, src/session/stop-record.ts).
 * 2. The reads are made under it: the landing (`describeStopLocation`, which
 *    reads the stop it is handed, never the session's), the snapshot
 *    (`composeStopSnapshot`, whose exception, diff base and locals check are
 *    the pinned stop's), and whatever the caller adds (`alsoAwait`).
 * 3. If the session is paused at another stop when they end (`pinBroken`),
 *    all of them are made again once, under a pin of that stop.
 * 4. If it changed again, the read is `changed`: the stop the session is at
 *    now, and no landing. The caller gives that stop's reason and state and
 *    says that the stop changed while it was being read
 *    (`ErrorMessages.stopChangedWhileRead`).
 *
 * A session that is not paused when the reads end is the caller's to answer,
 * as it always was (an ending reported as ended, a resumed program as
 * running): the reads it gets back describe the pinned stop, and nothing else
 * in its answer may be taken from the session's stop. "Changed" means another
 * stop record, not a resume: a stop is never applied twice and an id is never
 * reused, so equal ids are the same stop.
 *
 * The answer's own fields come from the pin (`read.pin.stop`), never from
 * `session.lastStop` read after the reads. The tool handlers then read the
 * source line and the stale-build note from the answer's `location` alone;
 * they read nothing of the session's stop.
 */
import { SessionState } from '@debugmcp/shared';
import type { ManagedSession } from '../session-store.js';
import { pinBroken, pinStop, stopRecordOf, type StopPin, type StopRecord } from '../stop-record.js';
import type { StopSnapshot } from '../session-manager-core.js';
import { describeStopLocation, type StopLanding, type StopLandingContext } from './stop-location.js';
import { composeStopSnapshot, type ComposeSnapshotOptions, type StopSnapshotContext } from './stop-snapshot.js';
import { ErrorMessages } from '../../utils/error-messages.js';

export type PinnedStopReadContext = StopLandingContext & StopSnapshotContext;

export interface PinnedStopReadOptions {
  /** The pin, when the caller took it earlier (before an await of its own). */
  readonly pin?: StopPin;
  /** Compose the snapshot behind the landing (the default); `false` reads the landing alone. */
  readonly snapshot?: Omit<ComposeSnapshotOptions, 'pin'> | false;
  /**
   * Skip the snapshot when the session has ended under the landing read (the
   * pause answer's rule 2: there is no stack left to compose from).
   */
  readonly skipSnapshotWhenEnded?: boolean;
  /** Another wait of the answer's, made after the reads and again with them (wait_for_stop's child releases). */
  readonly alsoAwait?: () => Promise<void>;
  /** How many times the reads may be made again: 1 (the default), or 0 for a caller that has spent it. */
  readonly rereads?: 0 | 1;
}

export type PinnedStopRead =
  | {
      readonly status: 'pinned';
      /** The pin every read was made and checked under. */
      readonly pin: StopPin;
      readonly landing: StopLanding;
      readonly snapshot: StopSnapshot | undefined;
      /** The reads were made a second time, because the stop changed during the first. */
      readonly reread: boolean;
    }
  | {
      readonly status: 'changed';
      /** The stop the session is at now, which no read describes. */
      readonly current: StopRecord | undefined;
    };

function sessionOrUndefined(ctx: Pick<PinnedStopReadContext, 'getSession'>, sessionId: string): ManagedSession | undefined {
  try {
    return ctx.getSession(sessionId);
  } catch {
    return undefined;
  }
}

/** Pin the session's stop now, or pin nothing for a session that is gone. */
export function pinSession(ctx: Pick<PinnedStopReadContext, 'getSession'>, sessionId: string): StopPin {
  const session = sessionOrUndefined(ctx, sessionId);
  return session ? pinStop(session) : { sessionId, stop: undefined };
}

/** Read a stop's landing and snapshot under a pin, by the rule in this module's header. */
export async function readPinnedStop(
  ctx: PinnedStopReadContext,
  sessionId: string,
  logTag: string,
  opts: PinnedStopReadOptions = {}
): Promise<PinnedStopRead> {
  // Taken before the first await, unless the caller took it earlier still.
  let pin = opts.pin ?? pinSession(ctx, sessionId);
  const readUnder = async (under: StopPin): Promise<{ landing: StopLanding; snapshot: StopSnapshot | undefined }> => {
    const landing = await describeStopLocation(ctx, sessionId, logTag, under);
    let snapshot: StopSnapshot | undefined;
    const endedUnderLanding = opts.skipSnapshotWhenEnded === true &&
      isTerminal(sessionOrUndefined(ctx, sessionId)?.state);
    if (opts.snapshot !== false && !endedUnderLanding) {
      snapshot = await composeStopSnapshot(ctx, sessionId, landing.stackResult, logTag, { ...(opts.snapshot ?? {}), pin: under });
    }
    await opts.alsoAwait?.();
    return { landing, snapshot };
  };
  let read = await readUnder(pin);
  let reread = false;
  if ((opts.rereads ?? 1) > 0 && pinBroken(sessionOrUndefined(ctx, sessionId), pin)) {
    ctx.logger.info(`[SessionManager ${logTag} ${sessionId}] The stop changed while its answer was read; reading the stop now current`);
    pin = pinSession(ctx, sessionId);
    read = await readUnder(pin);
    reread = true;
  }
  const session = sessionOrUndefined(ctx, sessionId);
  if (pinBroken(session, pin)) {
    ctx.logger.info(`[SessionManager ${logTag} ${sessionId}] The stop changed again while its answer was read; answering without a landing`);
    return { status: 'changed', current: stopRecordOf(session) };
  }
  return { status: 'pinned', pin, landing: read.landing, snapshot: read.snapshot, reread };
}

function isTerminal(state: SessionState | undefined): boolean {
  return state === SessionState.STOPPED || state === SessionState.ERROR;
}

/** What an answer takes from a pinned read (or from none, for a session that was not paused). */
export interface DescribedStop {
  /** The stop the answer names: the pin's, or, when the stop changed twice, the one current now. */
  readonly stop: StopRecord | undefined;
  /** The landing read under the pin; empty when there was no read or the stop changed twice. */
  readonly landing: StopLanding;
  readonly snapshot: StopSnapshot | undefined;
  /** The sentence for a stop that changed twice while it was read; absent otherwise. */
  readonly note?: string;
}

/** The fields a launch-shaped answer (launch, restart, attach, hot reload) takes from a pinned read. */
export function describedStop(read: PinnedStopRead | undefined): DescribedStop {
  if (!read) {
    return { stop: undefined, landing: {}, snapshot: undefined };
  }
  if (read.status === 'changed') {
    return { stop: read.current, landing: {}, snapshot: undefined, note: ErrorMessages.stopChangedWhileRead() };
  }
  return { stop: read.pin.stop, landing: read.landing, snapshot: read.snapshot };
}
