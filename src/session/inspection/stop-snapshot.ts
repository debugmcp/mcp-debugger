/**
 * The stop snapshot (issue #982): the bounded state payload every PAUSED
 * answer carries so reading crash state costs zero extra tool calls —
 * the exception the stop reported, the top visible frames, and the top
 * frame's locals, all composed from the landing read's own resolver result.
 *
 * Ground rules, each load-bearing:
 * - never re-resolve: no `stackResult` (a failed landing) means no snapshot;
 * - never await exceptionInfo: it merges fire-and-forget onto `lastStop`
 *   (session-manager-core) and is included only if already there;
 * - never outlive the answer: the locals read races a tunable window and the
 *   note says what expired;
 * - never bypass least-privilege: explicit-names mode withholds locals;
 * - never synthesize: every value shown is one the adapter reported;
 * - never fail the answer: any throw degrades to no snapshot, debug-logged
 *   (the describeStopLocation pattern).
 */
import { deadline, SessionState, redactStopInfo, type Deadline } from '@debugmcp/shared';
import type { OperationsContext } from '../operations-context.js';
import type { ChangedVariable, SnapshotException, StopSnapshot } from '../session-manager-core.js';
import type { StackTraceResult } from './frame-anchor-resolver.js';
import { frameSummary } from './frame-anchor-resolver.js';
import { pinBroken, pinHolds, pinStop, type StopPin } from '../stop-record.js';
import { applyVariableCaps, snapshotLocalsLimits } from '../variable-caps.js';
import {
  buildSnapshotFrameKey,
  hasUnresolvedCallerUnwind,
  stepOutReenteredOriginFrame
} from '../execution/step-provenance.js';

export type StopSnapshotContext = Pick<
  OperationsContext,
  | 'logger'
  | 'getSession'
  | 'tunables'
  | 'extractLocalsFromResolved'
  | 'redactionEnabled'
  | 'snapshotEnabled'
  | 'variableAccessMode'
> &
  // The session's policy, for an adapter that decorates the exception name it
  // reports (issue #985); optional so a partial context reads the name as is.
  Partial<Pick<OperationsContext, 'selectPolicy'>>;

export interface ComposeSnapshotOptions {
  /**
   * Leave the exception out: wait_for_stop's answer already carries the
   * (redacted) `lastStop`, and the same message must never ship twice.
   */
  omitException?: boolean;
  /**
   * The stop the answer describes (pinned-stop-read.ts): the exception, the diff
   * base and the check after the locals read are this stop's. Without one,
   * the session's stop when the compose begins is pinned.
   */
  pin?: StopPin;
  deadline?: Deadline;
}

const pendingBaselines = new WeakMap<StopSnapshot, () => void>();

/** Called only for the snapshot selected for return, never a discarded attempt. */
export function commitStopSnapshot(snapshot: StopSnapshot | undefined): void {
  if (!snapshot) return;
  const commit = pendingBaselines.get(snapshot);
  if (!commit) return;
  pendingBaselines.delete(snapshot);
  // Session-layer return boundary: a later handler failure or cancellation
  // does not roll back an answer selected here.
  commit();
}

/** How many frames the snapshot shows, and how deep its locals read probes. */
const SNAPSHOT_FRAMES = 3;
/** Cap on each exception string; `frames` covers the stack, so no traceback. */
const EXCEPTION_FIELD_CAP = 500;

const TIMED_OUT: unique symbol = Symbol('snapshot-locals-timeout');
const FAILED: unique symbol = Symbol('snapshot-locals-failed');

function capped(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text.length > EXCEPTION_FIELD_CAP ? `${text.slice(0, EXCEPTION_FIELD_CAP)}…` : text;
}

/** A bare dotted identifier, the shape of an exception class name. */
function looksLikeTypeName(text: string): boolean {
  return /^[A-Za-z_$][\w$.]*$/.test(text.trim());
}

/** Own enumerable assignment that survives exotic names ('__proto__'). */
function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Strip sentences that `describeStopLocation` already placed in the top-level
 * landing `note` (`stackResult.note` and `stackResult.pausedFrameNote`, issue
 * #1181) so `snapshot.note` carries only snapshot-specific locals disclosures.
 */
function stripLandingNotesFromAnchorNote(anchorNote: string, stackResult: StackTraceResult): string {
  let rest = anchorNote;
  const stripPrefix = (prefix: string | undefined): void => {
    if (!prefix) {
      return;
    }
    if (rest === prefix) {
      rest = '';
    } else if (rest.startsWith(`${prefix}; `)) {
      rest = rest.slice(prefix.length + 2);
    } else if (rest.startsWith(`${prefix} `)) {
      rest = rest.slice(prefix.length + 1);
    }
  };
  stripPrefix(stackResult.note);
  stripPrefix(stackResult.pausedFrameNote);
  // When `pausedFrame.kept` walked down to a lower frame for locals,
  // `extractLocalsFromResolved` emits a combined sentence starting with
  // "Paused inside an internal frame '<name>' (<file>:<line>), which has no local variables; ...".
  // Since `landing.note` already states `pausedFrameNote`, keep only the locals walk-down half.
  if (stackResult.pausedFrameNote && stackResult.pausedFrame?.kept) {
    const pf = stackResult.pausedFrame.frame;
    const combinedPrefix = `Paused inside an internal frame '${pf.name}' (${pf.file}:${pf.line}), which has no local variables; `;
    if (rest.startsWith(combinedPrefix)) {
      rest = `Top frame '${pf.name}' has no local variables; ${rest.slice(combinedPrefix.length)}`;
    }
  }
  return rest.trim();
}

/**
 * What differs between the locals last shown and the ones shown now (issue
 * #1140): a changed value, a variable that appeared, a variable that left
 * scope. No placeholder stands in for a missing side — any text can be a
 * value — and a flag is only set when it is known:
 *
 * - `new` needs the BASE list to have been complete: a name missing from a
 *   list that was cut by the snapshot's cap may only not have fitted;
 * - `gone` needs the CURRENT list to be complete, for the same reason turned
 *   round. Whether the base was cut does not matter for it: a variable that
 *   was shown and is absent from a complete list has left scope.
 */
function diffLocals(
  base: { rendered: Record<string, string>; complete: boolean },
  now: Record<string, string>,
  nowComplete: boolean
): Record<string, ChangedVariable> {
  const has = (map: Record<string, string>, name: string): boolean =>
    Object.prototype.hasOwnProperty.call(map, name);
  const changed: Record<string, ChangedVariable> = {};
  for (const name of Object.keys(now)) {
    if (!has(base.rendered, name)) {
      setOwn(changed, name, { after: now[name], ...(base.complete ? { new: true as const } : {}) });
    } else if (base.rendered[name] !== now[name]) {
      setOwn(changed, name, { before: base.rendered[name], after: now[name] });
    }
  }
  if (nowComplete) {
    for (const name of Object.keys(base.rendered)) {
      if (!has(now, name)) {
        setOwn(changed, name, { before: base.rendered[name], gone: true as const });
      }
    }
  }
  return changed;
}

/**
 * Compose the snapshot for one answer. Call it once per ANSWER — a step that
 * repeats on the same line (Dart) reads the landing per attempt but composes
 * only from the final one. Returns undefined whenever there is nothing to
 * say or the snapshot is off; the caller spreads it conditionally.
 */
export async function composeStopSnapshot(
  ctx: StopSnapshotContext,
  sessionId: string,
  stackResult: StackTraceResult | undefined,
  logTag: string,
  opts: ComposeSnapshotOptions = {}
): Promise<StopSnapshot | undefined> {
  try {
    if (!ctx.snapshotEnabled() || !stackResult) {
      return undefined;
    }
    const session = ctx.getSession(sessionId);
    if (session.state !== SessionState.PAUSED) {
      return undefined;
    }
    const pin = opts.pin ?? pinStop(session);
    if (pinBroken(session, pin) || opts.deadline?.expired) return undefined;
    const stop = pin.stop?.info;
    const stopId = pin.stop?.id;
    const run = session.run;
    const generation = session.proxyGeneration;
    if (stop?.reason === 'entry') {
      // Locals at an entry stop are module scaffolding, not state worth paying for.
      return undefined;
    }

    const frames = stackResult.frames.slice(0, SNAPSHOT_FRAMES).map(frameSummary);

    let exception: SnapshotException | undefined;
    if (!opts.omitException && stop?.reason === 'exception') {
      // Redact a copy; the stored record keeps its identity (merge guards).
      const source = ctx.redactionEnabled() ? redactStopInfo(stop) : stop;
      // An adapter may decorate the exception name it reports (pydevd's
      // "(note: … paused at: <fn>)" at a user-unhandled stop, issue #985):
      // the policy says what the class is. The core already normalizes the
      // stored record at the write (issue #1047); applying the same lens here
      // keeps the snapshot right for a record written before that, and reads
      // the pair's shape through it.
      const normalizeTypeName = ctx.selectPolicy?.(session.language)?.normalizeExceptionTypeName;
      const withoutPausedAtNote = (value: string | undefined): string | undefined =>
        value === undefined || normalizeTypeName === undefined ? value : normalizeTypeName(value);
      // The merged exceptionInfo's typed fields win over the raw stopped-event
      // pair: adapters disagree on the pair's orientation — the repo's own
      // pins show debugpy and the JDI bridge putting the exception NAME in
      // `text` (the DAP-spec reading) while the mock adapter puts it in
      // `description` — but typeName / exceptionId / details.message are
      // unambiguous. Without exceptionInfo (not merged yet, or unsupported)
      // the pair is labeled by shape: the half that reads as a bare
      // identifier (a class name) is the type; two identifiers or two
      // sentences keep the model-comment order (description -> type).
      const details = source.exceptionInfo?.details;
      let rawType = withoutPausedAtNote(source.description);
      let rawMessage = withoutPausedAtNote(source.text);
      if (
        rawType !== undefined && rawMessage !== undefined &&
        looksLikeTypeName(rawMessage) && !looksLikeTypeName(rawType)
      ) {
        [rawType, rawMessage] = [rawMessage, rawType];
      }
      const type = capped(
        withoutPausedAtNote(details?.fullTypeName ?? details?.typeName ?? source.exceptionInfo?.exceptionId) ?? rawType
      );
      const message = capped(details?.message ?? rawMessage ?? source.exceptionInfo?.description);
      const extra = capped(source.exceptionInfo?.description);
      const detailsOut = extra !== undefined && extra !== message ? extra : undefined;
      if (type !== undefined || message !== undefined || detailsOut !== undefined) {
        exception = {
          ...(type !== undefined ? { type } : {}),
          ...(message !== undefined ? { message } : {}),
          ...(detailsOut !== undefined ? { details: detailsOut } : {})
        };
      }
    }

    if (frames.length === 0 && !exception) {
      return undefined;
    }

    const snapshot: StopSnapshot = {
      ...(exception ? { exception } : {}),
      frames
    };
    const notes: string[] = [];

    if (ctx.variableAccessMode() === 'explicit') {
      notes.push(
        'locals withheld (DEBUG_MCP_VARIABLE_ACCESS=explicit); use get_local_variables with names'
      );
    } else if (!stackResult.noProgramFrame && frames[0]) {
      // No gate on the top frame's own file: the #672 keep rule can put a
      // sourceless internal frame at frames[0] with program frames below,
      // and the walk-down (#468) exists exactly for that. A stack with no
      // program frame at all is caught by noProgramFrame above.
      const timeoutMs = ctx.tunables.snapshotLocalsTimeoutMs;
      const localsBudget = opts.deadline
        ? deadline(timeoutMs, { parent: opts.deadline, label: 'stop snapshot locals re-read' })
        : undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        // Failure folds into a sentinel so a read that loses the race can
        // never surface later as an unhandled rejection.
        const guardedRead = ctx.extractLocalsFromResolved(
          sessionId, stackResult, { maxFrames: SNAPSHOT_FRAMES, pin, ...(localsBudget ? { deadline: localsBudget } : {}) }
        ).catch((error: unknown): typeof FAILED => {
          ctx.logger.debug(`[SessionManager ${logTag} ${sessionId}] Snapshot locals read failed:`, error);
          return FAILED;
        });
        const raced = localsBudget
          ? await localsBudget.race(guardedRead).catch((error: unknown): typeof TIMED_OUT => {
              if (localsBudget.expired) return TIMED_OUT;
              throw error;
            })
          : await Promise.race([
              guardedRead,
              new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs); })
            ]);
        if (pinBroken(ctx.getSession(sessionId), pin) || ctx.getSession(sessionId).state !== SessionState.PAUSED) return undefined;
        if (raced === TIMED_OUT) {
          notes.push(
            `locals omitted: the locals read exceeded ${timeoutMs}ms; get_local_variables reads them`
          );
        } else if (raced === FAILED) {
          notes.push('locals omitted: the locals read failed; get_local_variables reads them');
        } else if (!pinHolds(ctx.getSession(sessionId), pin)) {
          // The stop changed under the read (or has no record to tell): these
          // locals may belong to another stop's world. No snapshot beats a
          // mixed one.
          return undefined;
        } else {
          const cappedLocals = applyVariableCaps(raced.variables, snapshotLocalsLimits());
          // Omissions merge from both passes; CUTS count only at the
          // snapshot's own cap (a value cut upstream and re-cut here is one
          // cut value, not two); unread scopes come from the pipeline.
          const omitted =
            (raced.truncation?.omittedCount ?? 0) + (cappedLocals.truncation?.omittedCount ?? 0);
          const cut = cappedLocals.truncation?.valueTruncatedCount
            ?? raced.truncation?.valueTruncatedCount ?? 0;
          const scopesUnread = raced.truncation?.scopesSkipped ?? 0;
          // Whether the list about to be shown is every local the frame has
          // (issue #1140). A shortened value still names its variable, so
          // cuts do not count; an omitted variable or an unread scope does.
          // A failed scope request is unread too, even when another scope
          // supplied enough locals to return a non-empty answer.
          const complete = omitted === 0 && scopesUnread === 0 && !raced.incomplete;
          if (cappedLocals.variables.length === 0 && stackResult.frames.length > SNAPSHOT_FRAMES) {
            // The capped probe may simply not have reached the frames that
            // have locals; silence here would be indistinguishable from
            // "locals-free frame" (review of #982).
            notes.push(
              `no locals in the top ${SNAPSHOT_FRAMES} frames; get_local_variables probes deeper frames`
            );
          }
          if (cappedLocals.variables.length > 0) {
            // First value wins on a duplicate name (scope merge order is the
            // policy's presentation order); defineProperty so exotic names
            // ('__proto__') land as own enumerable keys.
            const flat: Record<string, string> = {};
            for (const variable of cappedLocals.variables) {
              if (!Object.prototype.hasOwnProperty.call(flat, variable.name)) {
                setOwn(flat, variable.name, variable.value);
              }
            }
            // The diff cache (issues #983, #1183): a later stop in the same call
            // reports only what changed since the locals were last SHOWN.
            // Identity rules, each load-bearing: the same stop re-answered
            // never diffs against itself (base untouched); a frame-key
            // mismatch - thread, anchor name/file, visible depth, or caller-chain call
            // sites — a step_out that landed back in the origin function, or a
            // failed caller unwind re-emits full locals and rebases, never a
            // wrong diff across two calls. Only a successful, non-empty read
            // touches the cache.
            const anchor = raced.frame ?? frames[0];
            const frameKey = buildSnapshotFrameKey(anchor, stackResult.frames, stackResult.threadId ?? stop?.threadId);
            const callerResolved = !hasUnresolvedCallerUnwind(stackResult.frames);
            const provenance =
              session.lastStepProvenance && stopId !== undefined && session.lastStepProvenance.stopId === stopId
                ? session.lastStepProvenance
                : undefined;
            const stepOutSameFn = stepOutReenteredOriginFrame(
              provenance?.flavor,
              provenance?.origin,
              stackResult.frames
            );
            const base = session.snapshotDiffBase;
            // An unresolved caller cannot establish call identity on either
            // side of the comparison, even on consecutive broken unwinds.
            const brokenCallerUnwind = !callerResolved || base?.callerResolved === false;
            if (stopId !== undefined && base && base.stopId === stopId) {
              snapshot.locals = flat;
            } else {
              if (stopId !== undefined && base && base.frameKey === frameKey && !stepOutSameFn && !brokenCallerUnwind) {
                snapshot.changedVariables = diffLocals(base, flat, complete);
              } else {
                snapshot.locals = flat;
              }
              if (stopId !== undefined) {
                pendingBaselines.set(snapshot, () => {
                  if (session.run === run && session.proxyGeneration === generation &&
                      (!session.snapshotDiffBase || stopId >= session.snapshotDiffBase.stopId)) {
                    session.snapshotDiffBase = { stopId, frameKey, rendered: flat, complete, callerResolved };
                  }
                });
              }
            }
          }
          const parts: string[] = [];
          if (omitted > 0) parts.push(`${omitted} variable(s) omitted`);
          if (cut > 0) parts.push(`${cut} value(s) cut`);
          if (scopesUnread > 0) parts.push(`${scopesUnread} scope(s) unread`);
          if (parts.length > 0) {
            snapshot.truncation = `${parts.join(', ')} — get_local_variables returns the full list`;
          }
          if (raced.anchorNote) {
            // The resolver's own notes (`note` and `pausedFrameNote`, issue
            // #1181) already ride on the answer as the landing's note; the
            // same sentence never ships twice.
            const fresh = stripLandingNotesFromAnchorNote(raced.anchorNote, stackResult);
            if (fresh) {
              notes.push(fresh);
            }
          }
        }
      } finally {
        localsBudget?.dispose();
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    if (notes.length > 0) {
      snapshot.note = notes.join('; ');
    }
    return snapshot;
  } catch (error) {
    ctx.logger.debug(`[SessionManager ${logTag} ${sessionId}] Could not compose stop snapshot:`, error);
    return undefined;
  }
}
