/** Read a stop under one identity and one deadline, with at most one re-read. */
import { deadline, SessionState, type Deadline } from '@debugmcp/shared';
import type { ManagedSession } from '../session-store.js';
import { pinBroken, pinStop, stopRecordOf, type StopPin, type StopRecord } from '../stop-record.js';
import type { StopSnapshot } from '../session-manager-core.js';
import { describeStopLocation, type StopLanding, type StopLandingContext } from './stop-location.js';
import { commitStopSnapshot, composeStopSnapshot, type ComposeSnapshotOptions, type StopSnapshotContext } from './stop-snapshot.js';
import { enrichPinnedStop, retainStopAnswerDeadline, trackStopAnswerState } from './stop-answer-effects.js';
import { ErrorMessages } from '../../utils/error-messages.js';

export type PinnedStopReadContext = StopLandingContext & StopSnapshotContext;

/** The old landing ceiling (30s DAP plus the proxy margin), shared by all reads and the retry. */
export const STOP_READ_BUDGET_MS = 35_000;

export interface PinnedStopReadOptions {
  readonly deadline?: Deadline;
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
      readonly note: string;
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
  let pin = opts.pin ?? pinSession(ctx, sessionId);
  const budget = opts.deadline ?? deadline(STOP_READ_BUDGET_MS, { label: 'stop answer' });
  const retained = !opts.deadline && retainStopAnswerDeadline(budget);
  const changed = (expired = false): PinnedStopRead => ({
    status: 'changed', current: stopRecordOf(sessionOrUndefined(ctx, sessionId)),
    note: expired ? ErrorMessages.stopReadBudgetExpired(budget.budgetMs) : ErrorMessages.stopChangedWhileRead()
  });
  const readUnder = async (under: StopPin) => {
    const landing = await describeStopLocation(ctx, sessionId, logTag, under, budget);
    let snapshot: StopSnapshot | undefined;
    const session = sessionOrUndefined(ctx, sessionId);
    if (!pinBroken(session, under) && session?.state === SessionState.PAUSED && opts.snapshot !== false && !budget.expired) {
      snapshot = await composeStopSnapshot(ctx, sessionId, landing.stackResult, logTag, {
        ...(opts.snapshot ?? {}), pin: under, deadline: budget
      });
    }
    if (landing.location && !pinBroken(sessionOrUndefined(ctx, sessionId), under) && !budget.expired) {
      await enrichPinnedStop(sessionId, landing.location, budget);
    }
    if (opts.alsoAwait && !budget.expired) await budget.race(opts.alsoAwait());
    return { landing, snapshot };
  };
  try {
    if (budget.expired) return changed(true);
    let read = await readUnder(pin);
    let reread = false;
    if (budget.expired) return changed(true);
    if (pinBroken(sessionOrUndefined(ctx, sessionId), pin)) {
      if ((opts.rereads ?? 1) === 0 || sessionOrUndefined(ctx, sessionId)?.state !== SessionState.PAUSED) return changed();
      ctx.logger.info(`[SessionManager ${logTag} ${sessionId}] The stop changed while its answer was read; reading the stop now current`);
      pin = pinSession(ctx, sessionId);
      if (budget.expired) return changed(true);
      read = await readUnder(pin);
      reread = true;
    }
    if (budget.expired) return changed(true);
    if (pinBroken(sessionOrUndefined(ctx, sessionId), pin)) return changed();
    return { status: 'pinned', pin, landing: read.landing, snapshot: read.snapshot, reread };
  } catch (error) {
    if (budget.expired) return changed(true);
    throw error;
  } finally {
    if (!opts.deadline && !retained) budget.dispose();
  }
}


/** What an answer takes from a pinned read (or from none, for a session that was not paused). */
export interface DescribedStop {
  /** The stop the answer names: the accepted pin's, or the current record when reads were omitted. */
  readonly stop: StopRecord | undefined;
  /** The accepted landing; empty when there was no read, identity failed or the budget expired. */
  readonly landing: StopLanding;
  readonly snapshot: StopSnapshot | undefined;
  /** Why the landing and snapshot were omitted after an invalid or expired read. */
  readonly note?: string;
}

/** The fields a launch-shaped answer (launch, restart, attach, hot reload) takes from a pinned read. */
export function describedStop(read: PinnedStopRead | undefined): DescribedStop {
  if (!read) {
    return { stop: undefined, landing: {}, snapshot: undefined };
  }
  if (read.status === 'changed') {
    return { stop: read.current, landing: {}, snapshot: undefined, note: read.note };
  }
  return { stop: read.pin.stop, landing: read.landing, snapshot: read.snapshot };
}

/** Select the caller's final state before publishing any snapshot in its answer. */
export function completeStopAnswer<T extends object>(answer: T, state: () => SessionState | undefined): T {
  trackStopAnswerState(answer, state);
  const root = answer as { snapshot?: StopSnapshot; data?: { snapshot?: StopSnapshot; pausedChild?: { snapshot?: StopSnapshot } } };
  commitStopSnapshot(root.snapshot ?? root.data?.snapshot);
  commitStopSnapshot(root.data?.pausedChild?.snapshot);
  return answer;
}
