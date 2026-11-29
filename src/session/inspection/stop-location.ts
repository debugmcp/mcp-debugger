/**
 * Where a stop landed, for the answers that name a location (issue #904):
 * pause, the steps, wait_for_stop, the attach, and a launch or relaunch that
 * is paused when it answers (issue #951). One read through the
 * frame-anchor resolver, so an answer sees the resolver's verdict — which
 * thread it is anchored on, whether any frame is program code, the note
 * that explains a switch — instead of the top frame alone, which used to be
 * copied three times and knew nothing (issues #898/#900).
 */
import { SessionState, type Deadline } from '@debugmcp/shared';
import type { OperationsContext } from '../operations-context.js';
import type { StopLandingFields } from '../session-manager-core.js';
import type { StackTraceResult } from './frame-anchor-resolver.js';
import { hasPausingBreakpoint } from '../launch/launch-arming.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import { isProgramNeutralStopReason } from './stop-anchor.js';
import { pinBroken, type StopPin } from '../stop-record.js';

/**
 * The landing as read: the answer's fields (`StopLandingFields`) plus the
 * flag the wording was built from.
 */
export interface StopLanding extends StopLandingFields {
  /** True when no frame of the shown stack is program code. */
  noProgramFrame?: true;
  /**
   * INTERNAL: the resolver read behind this landing, carried so the stop
   * snapshot (issue #982) composes from the same stack instead of
   * re-resolving. Never emitted — `landingFields()` strips it. Absent when
   * the read itself failed, which is what "no snapshot on a failed landing"
   * hangs off.
   */
  stackResult?: StackTraceResult;
}

export type StopLandingContext = Pick<OperationsContext, 'getStackTraceDetailed' | 'getSession' | 'logger'>;

/**
 * Read the stop's landing. A program-neutral stop (a `pause`) is read with
 * the resolver's readiness option, so a frameless or internal-only thread
 * may be traded for a sibling in the program's code; a breakpoint, step,
 * exception or entry stop is read plainly — it belongs to its thread. A
 * failed read is logged and answers nothing: the location is advisory.
 *
 * The pinned reason controls re-anchor permission. Its identity gates the
 * resolver's current anchor before and after the read, including after the
 * settle; that anchor may already have been adopted for this same record.
 * Without a pin the standalone reader uses the session's stop as before.
 */
export async function describeStopLocation(
  ctx: StopLandingContext,
  sessionId: string,
  logTag: string,
  pin?: StopPin,
  budget?: Deadline
): Promise<StopLanding> {
  try {
    // A brief settle after the stopped event, as every reader here always had.
    if (budget) {
      if (await budget.sleep(10) === 'expired') return {};
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (pin && pinBroken(ctx.getSession(sessionId), pin)) return {};
    const stop = pin ? pin.stop?.info : ctx.getSession(sessionId).lastStop;
    const options = { ...(pin ? { pin } : {}), ...(budget ? { deadline: budget } : {}) };
    const result = isProgramNeutralStopReason(stop?.reason)
      ? await ctx.getStackTraceDetailed(sessionId, undefined, false, { ...options, ensureStackReady: true })
      : pin || budget
        ? await ctx.getStackTraceDetailed(sessionId, undefined, false, options)
        : await ctx.getStackTraceDetailed(sessionId);
    if (pin && pinBroken(ctx.getSession(sessionId), pin)) return {};
    if (budget?.expired) return {};
    const top = result.frames[0];
    const landing: StopLanding = { stackResult: result };
    // The frames read are the landing even if the session left PAUSED under
    // the read (a concurrent continue, an adapter's own bookkeeping); the
    // resolver's "not paused" note is not, so it never rides on an answer
    // that says 'Paused'.
    const stillPaused = ctx.getSession(sessionId).state === SessionState.PAUSED;
    if (top) {
      landing.location = {
        file: top.file,
        line: top.line,
        column: top.column,
        // The flag get_stack_trace puts on the same frame (issue #1131):
        // this `file` is a label, not a path to open.
        ...(top.unresolvedSource ? { unresolvedSource: true as const } : {})
      };
    }
    if (
      typeof result.threadId === 'number' &&
      typeof stop?.threadId === 'number' &&
      result.threadId !== stop.threadId
    ) {
      landing.threadId = result.threadId;
    }
    const notes: string[] = [];
    if (result.note && stillPaused) {
      notes.push(result.note);
    }
    // Issue #1181: an internal paused frame (kept as frame 0 or hidden above
    // the visible anchor, issue #672) belongs on the top-level stop `note` so
    // callers see it even with snapshots off or explicit variable access.
    if (result.pausedFrameNote && stillPaused) {
      notes.push(result.pausedFrameNote);
    }
    if (result.noProgramFrame && top) {
      landing.noProgramFrame = true;
      // The answer shows one frame, as `location`; the rest of the thread's
      // stack, when it has one, is get_stack_trace's to list (issue #1141).
      notes.push(ErrorMessages.stopWithoutProgramFrame(result.threadId, result.totalFrameCount, top, {
        framesUnseen: result.totalFrameCount > 1,
        hasBreakpoints: hasPausingBreakpoint(ctx.getSession(sessionId)),
        sourceless: result.sourcelessFrames
      }));
    }
    if (notes.length > 0) {
      landing.note = notes.join(' ');
    }
    if (landing.location) {
      ctx.logger.debug(`[SessionManager ${logTag} ${sessionId}] Captured location: ${landing.location.file}:${landing.location.line}`);
    }
    return landing;
  } catch (error) {
    ctx.logger.debug(`[SessionManager ${logTag} ${sessionId}] Could not capture location:`, error);
    return {};
  }
}

/** The fields an answer spreads: everything but the internal flag. */
export function landingFields(landing: StopLanding): StopLandingFields {
  return {
    ...(landing.location ? { location: landing.location } : {}),
    ...(typeof landing.threadId === 'number' ? { threadId: landing.threadId } : {}),
    ...(landing.note ? { note: landing.note } : {})
  };
}
