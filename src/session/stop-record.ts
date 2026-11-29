/**
 * One record per stop (tracking issue #1362, stage "stop record").
 *
 * A stop gets an id when the core applies it, and the record carries the run
 * it arrived on, its session, its thread, its reason, whether it is shown,
 * and the operation in flight that it answers. The session's `lastStop` is
 * the record's public face, `info`: the object every answer projects (and
 * redacts). The record itself never leaves the server, so nothing here adds
 * a field to an answer.
 *
 * What a session has recorded, the stop it is at, and the last stop it showed
 * are readings of these records:
 *
 * - `stopRecordOf(session)`: the record behind `session.lastStop`. It has
 *   today's lifetime: set at each stop (a shown one, or the entry stop the
 *   core resumes unseen, while that resume is in flight), erased with that
 *   hidden stop once it is resumed, kept across a resume of a shown stop,
 *   reset when a run starts.
 * - `currentStopOf(session)`: the stop the session is at, the record while
 *   the session is paused. It is a reading of the state rather than a field,
 *   so a resume, an ending and a refused resume's rollback each give the
 *   answer the state gives, with nothing to clear or restore.
 * - `session.lastShownStop`: the last stop shown in this run, kept across
 *   resumes and across a hidden stop. Nothing reads it yet: the stage that
 *   stops a hidden stop entering `paused` moves the readers that mean "a stop
 *   was shown in this run" onto it.
 *
 * Every write of `session.lastStop` in shipped code is one of the three
 * functions below (`applyStop`, `eraseHiddenStop`, `resetStops`); a source
 * scan in the unit suite (tests/core/unit/session/stop-record-writes.test.ts)
 * fails on any other. A record whose `info` is not the session's `lastStop`
 * (a stop written around this module, by a test) is no record: the reading
 * answers none, the snapshot's locals check never holds on it, and an answer
 * pinned on it names no stop.
 *
 * The comparisons that used to take a stop's identity from the identity of
 * the `lastStop` object compare these ids instead.
 */
import { SessionState, type SessionStopInfo } from '@debugmcp/shared';

/** A stop's identity: minted when the core applies the stop, never reused in this process. */
export type StopId = number;

/** An operation's identity (a step or a pause), minted when it is armed. */
export type OperationId = number;

/**
 * The operation a stop can answer: a step on its thread, a pause the user
 * asked for, or the pause an attach sends.
 */
export type OperationKind = 'step' | 'pause' | 'attach-pause';

export interface OperationRef {
  readonly id: OperationId;
  readonly kind: OperationKind;
  /** The thread the operation was sent for, when it names one. */
  readonly threadId?: number;
}

export interface StopRecord {
  readonly id: StopId;
  /** The proxy generation the stop arrived on: the session's run of its connection (`proxyGeneration`). */
  readonly runId: number;
  readonly sessionId: string;
  readonly threadId?: number;
  /** The reason as the core recorded it (after the policy's normalization). */
  readonly reason: string;
  /** False for the entry stop the core resumes without showing it. */
  readonly shown: boolean;
  /**
   * The operation that was in flight when the stop was applied, when one was
   * (a pause armed on this run's proxy before a step on the stop's thread).
   * What was in flight, not a verdict on what caused the stop: that is the
   * reducer's, in the stage after the next.
   */
  readonly cause?: OperationRef;
  /**
   * The worker's receipt sequence number for the `stopped` event. Empty in
   * this stage: the next part stamps it where the worker receives the event,
   * and applies no observation older than one already applied.
   */
  readonly seq?: number;
  /** The stop as answers show it: the object `session.lastStop` holds. */
  readonly info: SessionStopInfo;
}

/** The fields of a session this module reads and writes. A ManagedSession is one. */
export interface StopHolder {
  readonly id: string;
  readonly state: SessionState;
  lastStop?: SessionStopInfo;
  stopRecord?: StopRecord;
  lastShownStop?: StopRecord;
  proxyGeneration?: number;
}

/** The reading side only: what the comparisons need. */
export type StopReader = Pick<StopHolder, 'lastStop' | 'stopRecord'>;

let lastStopId = 0;
let lastOperationId = 0;

/** A new operation's identity. */
export function nextOperationId(): OperationId {
  lastOperationId += 1;
  return lastOperationId;
}

/**
 * Apply a stop the core has decided on: mint its record and make it the
 * session's. `info` becomes `session.lastStop`. A shown stop also becomes the
 * last stop shown in this run.
 */
export function applyStop(
  session: StopHolder,
  info: SessionStopInfo,
  opts: { shown: boolean; cause?: OperationRef }
): StopRecord {
  lastStopId += 1;
  const record: StopRecord = {
    id: lastStopId,
    runId: session.proxyGeneration ?? 0,
    sessionId: session.id,
    ...(typeof info.threadId === 'number' ? { threadId: info.threadId } : {}),
    reason: info.reason,
    shown: opts.shown,
    ...(opts.cause ? { cause: opts.cause } : {}),
    info
  };
  session.lastStop = info;
  session.stopRecord = record;
  if (opts.shown) {
    session.lastShownStop = record;
  }
  return record;
}

/**
 * Erase the hidden stop the core resumed, if it is still the session's: a
 * newer stop that raced the resume replaced it and is kept. True when erased.
 */
export function eraseHiddenStop(session: StopHolder, record: StopRecord): boolean {
  if (stopRecordOf(session)?.id !== record.id) {
    return false;
  }
  session.lastStop = undefined;
  session.stopRecord = undefined;
  return true;
}

/** A run starts: nothing is recorded, nothing has been shown. */
export function resetStops(session: StopHolder): void {
  session.lastStop = undefined;
  session.stopRecord = undefined;
  session.lastShownStop = undefined;
}

/**
 * The record behind `session.lastStop`, or undefined when there is none or
 * when `lastStop` was written around this module.
 */
export function stopRecordOf(session: StopReader | undefined): StopRecord | undefined {
  const record = session?.stopRecord;
  return record !== undefined && session?.lastStop !== undefined && record.info === session.lastStop
    ? record
    : undefined;
}

/** The id of the record behind `session.lastStop`, or undefined (see `stopRecordOf`). */
export function stopIdOf(session: StopReader | undefined): StopId | undefined {
  return stopRecordOf(session)?.id;
}

/** The stop the session is at: its record while it is paused. */
export function currentStopOf(session: (StopReader & { readonly state: SessionState }) | undefined): StopRecord | undefined {
  return session?.state === SessionState.PAUSED ? stopRecordOf(session) : undefined;
}

/**
 * The stop an answer describes, taken before the answer's first await
 * (inspection/pinned-stop-read.ts has the rule every answer follows).
 */
export interface StopPin {
  readonly sessionId: string;
  /** The session's stop record when the pin was taken; undefined when it had none. */
  readonly stop: StopRecord | undefined;
}

/** Pin the session's stop now. Synchronous: call it before the answer's first await. */
export function pinStop(session: StopReader & { readonly id: string }): StopPin {
  return { sessionId: session.id, stop: stopRecordOf(session) };
}

/**
 * Whether the session still records the pinned stop, by the record's id: what
 * a read that must belong to a recorded stop checks (the snapshot's locals).
 * Fails closed: false when either side has no record.
 */
export function pinHolds(session: StopReader | undefined, pin: StopPin): boolean {
  return pin.stop !== undefined && stopIdOf(session) === pin.stop.id;
}

/**
 * Whether an answer's reads must be made again: the session is paused, and
 * the id of the stop it records is not the pin's. Having no record counts as
 * a value of its own, so a session paused with none (the refused step's
 * rollback with no stop recorded) and pinned with none is unchanged, and its
 * answer names no stop, as before; one that has a record now, or has lost
 * the pinned one, is changed. A session that is gone, not paused, or still at
 * the pinned stop is not; how it is answered is the caller's rule (an ending
 * as ended, a resume as running).
 */
export function pinBroken(session: (StopReader & { readonly state: SessionState }) | undefined, pin: StopPin): boolean {
  return session !== undefined && session.state === SessionState.PAUSED && stopIdOf(session) !== pin.stop?.id;
}
