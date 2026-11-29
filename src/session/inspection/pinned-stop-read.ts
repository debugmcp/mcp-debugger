/**
 * An answer describes one stop, as that stop was when its reads completed.
 * Files are enriched afterwards; freshness at serialization is not promised.
 * First reads retain their existing timing. Only a re-read gets a deadline.
 */
import { deadline, SessionState, type Deadline } from '@debugmcp/shared';
import type { ManagedSession } from '../session-store.js';
import { pinBroken, pinStop, stopRecordOf, type StopPin, type StopRecord } from '../stop-record.js';
import type { StopSnapshot } from '../session-manager-core.js';
import { describeStopLocation, type StopLanding, type StopLandingContext } from './stop-location.js';
import { composeStopSnapshot, type ComposeSnapshotOptions, type StopSnapshotContext } from './stop-snapshot.js';
import { ErrorMessages } from '../../utils/error-messages.js';

export type PinnedStopReadContext = StopLandingContext & StopSnapshotContext;
export const STOP_READ_BUDGET_MS = 35_000;

/** Starts no timer and changes no first-read timeout. */
export function startStopRead(): number { return performance.now(); }

/** The re-read has only what remains of 35s from the first read. */
export async function rereadStop<T>(startedAt: number, work: (budget: Deadline) => Promise<T>): Promise<
  { status: 'read'; value: T } | { status: 'expired'; note: string }
> {
  const remaining = STOP_READ_BUDGET_MS - (performance.now() - startedAt);
  if (remaining <= 0) return { status: 'expired', note: ErrorMessages.stopRereadBudgetExpired(false) };
  const budget = deadline(remaining, { label: 'stop re-read' });
  try { return { status: 'read', value: await budget.race(work(budget)) }; }
  catch (error) {
    if (budget.expired) return { status: 'expired', note: ErrorMessages.stopRereadBudgetExpired(true) };
    throw error;
  } finally { budget.dispose(); }
}

export interface PinnedStopReadOptions {
  /** Present only when this call is already the bounded re-read (the step snapshot path). */
  readonly deadline?: Deadline;
  readonly startedAt?: number;
  readonly pin?: StopPin;
  readonly snapshot?: Omit<ComposeSnapshotOptions, 'pin'> | false;
  readonly skipSnapshotWhenEnded?: boolean;
  readonly alsoAwait?: () => Promise<void>;
  readonly rereads?: 0 | 1;
}

export type PinnedStopRead =
  | { readonly status: 'pinned'; readonly pin: StopPin; readonly landing: StopLanding;
      readonly snapshot: StopSnapshot | undefined; readonly reread: boolean; readonly startedAt: number }
  | { readonly status: 'changed'; readonly current: StopRecord | undefined; readonly note: string };

function sessionOrUndefined(ctx: Pick<PinnedStopReadContext, 'getSession'>, sessionId: string): ManagedSession | undefined {
  try { return ctx.getSession(sessionId); } catch { return undefined; }
}

export function pinSession(ctx: Pick<PinnedStopReadContext, 'getSession'>, sessionId: string): StopPin {
  const session = sessionOrUndefined(ctx, sessionId);
  return session ? pinStop(session) : { sessionId, stop: undefined };
}

export async function readPinnedStop(
  ctx: PinnedStopReadContext, sessionId: string, logTag: string, opts: PinnedStopReadOptions = {}
): Promise<PinnedStopRead> {
  let pin = opts.pin ?? pinSession(ctx, sessionId);
  const startedAt = opts.startedAt ?? startStopRead();
  const changed = (note = ErrorMessages.stopChangedWhileRead()): PinnedStopRead => ({
    status: 'changed', current: stopRecordOf(sessionOrUndefined(ctx, sessionId)), note
  });
  const readUnder = async (under: StopPin, budget?: Deadline) => {
    const landing = await describeStopLocation(ctx, sessionId, logTag, under, budget);
    let snapshot: StopSnapshot | undefined;
    const session = sessionOrUndefined(ctx, sessionId);
    if (!pinBroken(session, under) && session?.state === SessionState.PAUSED && opts.snapshot !== false && !budget?.expired) {
      snapshot = await composeStopSnapshot(ctx, sessionId, landing.stackResult, logTag, {
        ...(opts.snapshot ?? {}), pin: under, ...(budget ? { deadline: budget } : {})
      });
    }
    if (opts.alsoAwait && !budget?.expired) {
      if (budget) await budget.race(opts.alsoAwait());
      else await opts.alsoAwait();
    }
    return { landing, snapshot };
  };
  let read = await readUnder(pin, opts.deadline);
  let reread = false;
  if (pinBroken(sessionOrUndefined(ctx, sessionId), pin)) {
    if ((opts.rereads ?? 1) === 0 || sessionOrUndefined(ctx, sessionId)?.state !== SessionState.PAUSED) return changed();
    const again = await rereadStop(startedAt, budget => {
      pin = pinSession(ctx, sessionId);
      return readUnder(pin, budget);
    });
    if (again.status === 'expired') return changed(again.note);
    read = again.value;
    reread = true;
  }
  if (pinBroken(sessionOrUndefined(ctx, sessionId), pin)) return changed();
  return { status: 'pinned', pin, landing: read.landing, snapshot: read.snapshot, reread, startedAt };
}

export interface DescribedStop {
  readonly stop: StopRecord | undefined;
  readonly landing: StopLanding;
  readonly snapshot: StopSnapshot | undefined;
  readonly note?: string;
}

export function describedStop(read: PinnedStopRead | undefined): DescribedStop {
  if (!read) return { stop: undefined, landing: {}, snapshot: undefined };
  if (read.status === 'changed') return { stop: read.current, landing: {}, snapshot: undefined, note: read.note };
  return { stop: read.pin.stop, landing: read.landing, snapshot: read.snapshot };
}
