/**
 * Execution control: stepping, continue, pause, waiting for a stop, and the
 * thread list.
 *
 * The operations that drive the debuggee — step, continue, pause — share one
 * shape. The DAP request only acknowledges that the debugger accepted the
 * command; the state change arrives later as a `stopped` event handled by the
 * core listener. So each of them registers its listeners BEFORE sending, and
 * settles on whichever comes first — the stop, the debuggee ending, or a grace
 * window elapsing. The grace window is not a deadline on the debuggee: it
 * converts "still running" into an honest `pending: true` success rather than
 * a failure, and the operation completes asynchronously afterwards.
 *
 * `waitForStop` (issue #849) is the explicit continuation of that `pending`
 * answer, and the one operation here that sends nothing: it waits on the
 * state of the session and its descendants through `waitForSubtreeSettle` for as long as its caller
 * says. It registers no event listeners, so rule 1 below has nothing to
 * arbitrate for it; it does obey rule 2.
 *
 * THE SETTLE CONTRACT (issue #574). Two rules:
 *
 * 1. The stop path owns the settle. Once a `stopped` event has been observed,
 *    no other path may answer — not the grace timer, not a rejected request.
 *    Reading where the debuggee landed takes a DAP round trip, and every one
 *    of those paths would otherwise report, with more or less confidence,
 *    that the thing that demonstrably happened did not.
 *
 *    One deliberate asymmetry, and the reason rule 2 exists: pause's ended
 *    handler stands down for the stop path, because its wording ('Session
 *    ended before pause took effect') contradicts a stop that was observed.
 *    executeStep's do not — when no stop was seen, `stepEnding` says the
 *    step did not pause and reports how the program ended (`exitCode` included,
 *    issue #1177); when a stop was seen and the session ended during the stack
 *    read, `endedDuringReadMessage` says so. Both ends obey rule 2; they
 *    differ only in which path is allowed to deliver it.
 * 2. Ended-at-settle. Whoever does settle reads `session.state` at settle
 *    time. A session that reached a terminal state (STOPPED or ERROR) while
 *    the answer was being assembled is reported as ended — terminal state,
 *    ended wording, the stop reason if one was recorded, and no location,
 *    because there is no longer a stack to have read. Rule 1 without rule 2 is
 *    how "Paused" came to be returned alongside `state: 'stopped'`.
 */
import { stepEnding, stepReadEnded, endingFor } from '../endings/composer.js';
import { stopOrder } from '../../proxy/stop-order.js';
import { getErrorMessage } from '../../errors/debug-errors.js';
import {
  isSessionTerminated,
  isTerminalSessionState,
  NO_DEBUG_TARGET_MARKER,
  redactStopInfo,
  SessionState,
  threadsUnlistedOf,
  USER_BREAK_REASONS,
  type SessionStopInfo,
  type StackFrame,
  type ThreadsUnlisted
} from '@debugmcp/shared';
import { DebugProtocol } from '@vscode/debugprotocol';
import { ProxyNotRunningError, SessionTerminatedError } from '../../errors/debug-errors.js';
import { DapRequestFailure, DapResponseError, unanswered } from '../../proxy/dap-response-error.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import {
  PROXY_STEP_LEFT_STACK_EVENT,
  PROXY_STEP_RECORD_EVENTS,
  PROXY_STEP_WALK_ENDED_EVENT,
  PROXY_STEP_WALK_STARTED_EVENT
} from '../../proxy/dap-proxy-interfaces.js';
import type { InFlightStep, ManagedSession } from '../session-store.js';
import { rollbackRefusedStepWithoutStop } from '../session-store.js';
import {
  captureStepOrigin,
  compareStepOriginAndLanding,
  meaningfulStepStopDescription,
  type StepFlavor,
  type StepOrigin
} from './step-provenance.js';
import type {
  DebugResult,
  PauseResultData,
  StepResultData,
  StopLocation,
  WaitForStopResultData
} from '../session-manager-core.js';
import { debuggerOffWhy, isDebuggerOff, type DebuggerOffView } from '../debugger-off.js';
import { samePath } from '../breakpoints/hit-verification.js';
import type { ExecutionContext } from '../operations-context.js';
import { runFactsOf, type RunFacts } from '../run-facts.js';
import { arrival, prepareArrival, publish, publishRecord, emitStop, terminalHistory, snapshotFor, changedMessage, unreadStop, type PublishedStop } from '../inspection/arrival.js';
import { bindStop, type BoundStopReader, stepAt, recordDeliveredStepFilterHint, recordStepProvenance } from '../inspection/bound-stop-reader.js';
import { describeStopLocation, landingFields, type StopLanding } from '../inspection/stop-location.js';
import { composeStopSnapshot } from '../inspection/stop-snapshot.js';
import { pauseAllThreadId, type PauseCoordinator } from './pause-coordinator.js';
import { isAllThreadsStop, partialStopRequiresPause } from './stop-scope.js';
import { waitForSubtreeSettle } from './session-state-wait.js';
import { describeReleasedChildren, describeTreeAnswer, withReleasedChildren } from './tree-settle.js';
import { resolveDapTimeoutOverride } from '../dap-request-helpers.js';
import {
  buildAwaitingProgramTargetNote,
  buildRunToCompletionSummary,
  buildPendingAttachBreakpointClause,
  exitOutputTail,
  withOutputTailClause
} from '../breakpoints/launch-warnings.js';
import { describeLaunchArming } from '../launch/launch-arming.js';

/** What distinguishes the three step flavours: everything else is shared. */
interface StepKind {
  /** The DAP request to send. */
  command: 'next' | 'stepIn' | 'stepOut';
  /** The MCP tool name recorded on an in-flight step (issue #1178). */
  toolName: 'step_over' | 'step_into' | 'step_out';
  /** How the operation is named in a ProxyNotRunningError. */
  operation: string;
  /** The `[SM <tag> <id>]` log prefix. */
  logTag: string;
  successMessage: string;
}

const STEP_KINDS = {
  stepOver: {
    command: 'next',
    toolName: 'step_over',
    operation: 'step over',
    logTag: 'stepOver',
    successMessage: 'Stepped over'
  },
  stepInto: {
    command: 'stepIn',
    toolName: 'step_into',
    operation: 'step into',
    logTag: 'stepInto',
    successMessage: 'Stepped into'
  },
  stepOut: {
    command: 'stepOut',
    toolName: 'step_out',
    operation: 'step out',
    logTag: 'stepOut',
    successMessage: 'Stepped out'
  }
} as const satisfies Record<string, StepKind>;

/** What `list_threads` reads (issue #1643): the threads, and why none is listed when the engine listed a placeholder. */
export interface ThreadListing {
  threads: Array<{ id: number; name: string }>;
  unlisted?: ThreadsUnlisted;
}

export type StepKindName = keyof typeof STEP_KINDS;

/**
 * Rule 2's wording for pause: the pause took effect, and the session ended
 * before the stack that would say where could be read.
 */
const PAUSED_THEN_ENDED_MESSAGE = 'Paused; the session ended before the stack could be read';

/** The per-step options `executeStep` waits on. */
export interface StepOperationOptions {
  command: 'next' | 'stepIn' | 'stepOut';
  threadId: number;
  logTag: string;
  successMessage: string;
  terminatedMessage?: string;
  exitedMessage?: string;
  /**
   * The adapter policy's explanation for a step that may never land (issue
   * #678), appended to the grace-window message. Built by the step preamble
   * over the frame the step was issued from, and asked when the window
   * elapses, with the latest record the proxy's stepper sent of this step
   * (issue #1130): its walk through skipped code started or ended, or it
   * ended the step by resuming the program. When that record is the walk's
   * start or the left stack, the explanation follows
   * `ErrorMessages.stepNotLanded` instead of the generic lead.
   */
  describePending?: (record: StepperRecord | undefined) => string | undefined;
  /**
   * Where the step was issued from (issues #678, #1179, #1180). Used both to
   * name the paused location when the adapter refuses the step and to detect a
   * breakpoint stop on the very line the step started from.
   */
  origin?: StopLocation;
  /** Suppresses `backAtOrigin` on subsequent steps of a same-line repeat loop (issue #879). */
  suppressBackAtOrigin?: boolean;
  /** Step flavour for provenance comparison and in-flight tracking (issues #1178, #1180). */
  flavor?: StepFlavor;
  /** Public tool name for in-flight step reporting (issue #1178). */
  toolName?: 'step_over' | 'step_into' | 'step_out';
  /** Full starting stack captured before sending the step (issues #1180, #1183, #1184). */
  stepOrigin?: StepOrigin;
  stepOwner?: InFlightStep['owner'];
  /** Adapter policy note explaining why `step_into` skipped callees (issue #1184). */
  stepFilterHint?: string;
  /**
   * Hands each landing read to the caller (issue #983). A same-line-repeating
   * step (Dart, issue #879) reads a landing per attempt; the step snapshot
   * must be composed ONCE, from the final one — so `step()` sinks them here
   * and composes after the repeat loop, never inside it.
   */
  onLanding?: (landing: StopLanding, reader: BoundStopReader | undefined, rebound: boolean) => void;
}

/** One record of the proxy's JavaScript stepper (issue #1130): the event's name and body. */
export interface StepperRecord {
  event: string;
  body: unknown;
}

/**
 * The most DAP steps one step_over sends for an adapter that stops once per
 * token position (issue #879). The longest measured line took three.
 */
const MAX_SAME_LINE_STEPS = 8;

/** Same line of the same file, with the breakpoint layer's path equality (exact, Windows-folded). */
function isSameLine(a: StopLocation, b: StopLocation): boolean {
  return a.line === b.line && samePath(a.file, b.file);
}

/**
 * The step/continue refusal for a session that is not paused, with the why
 * when the session's launch runs with the debugger off (issue #749).
 */
function notPausedError(session: DebuggerOffView): string {
  return ErrorMessages.notPaused(debuggerOffWhy(session));
}

/**
 * A pause the adapter answered with an error, with the why beside the
 * adapter's own words when the launch runs with the debugger off (issue
 * #749). The adapter's error travels as the cause exactly as it was
 * thrown — an Error, or whatever else the bridge rejected with.
 */
function withDebuggerOffWhy(session: DebuggerOffView, error: unknown, message: string): { error: Error; message: string } {
  const err = error instanceof Error ? error : new Error(message);
  const why = debuggerOffWhy(session);
  if (!why) {
    return { error: err, message: err.message };
  }
  const composed = ErrorMessages.withDebuggerOffWhy(err.message, why);
  return { error: new Error(composed, { cause: error }), message: composed };
}

function unknownState(session: ManagedSession): boolean {
  return session.state === SessionState.UNKNOWN;
}

function proxyStoppedReason(session: ManagedSession): string | undefined {
  return isTerminalSessionState(session.state) && session.lastProxyExit ? session.programEndExplanation?.note : undefined;
}

// A timeout can carry the same write boundary as an acknowledgement.
// Without one only a stop seen after dispatch can supply new evidence.
function uncertainStop(session: ManagedSession, error: DapRequestFailure, origin: ManagedSession['lastStop']): boolean {
  const order = stopOrder(session.proxyManager!);
  const boundary = error.writtenAfter;
  if (boundary !== undefined) order.unansweredThrough = Math.max(order.unansweredThrough, boundary);
  const seq = session.lastStop && order.numbers.get(session.lastStop);
  return session.lastStop === origin || (seq !== undefined && seq <= order.unansweredThrough);
}

export class ExecutionController {
  constructor(
    private readonly ctx: ExecutionContext,
    private readonly pauseCoordinator: PauseCoordinator
  ) {}

  private resumedCurrentStop(session: ManagedSession, proxy: object): boolean {
    const stop = session.lastStop;
    if (session.proxyManager !== proxy || !stop || (session.state !== SessionState.PAUSED && !unknownState(session))) return false;
    const order = stopOrder(proxy);
    const seq = order.numbers.get(stop);
    return unknownState(session) ? order.confirmed(seq, stop.threadId) : order.resumed(seq, stop.threadId);
  }

  private revertToPaused(
    session: ManagedSession,
    resumeToken: ReturnType<ExecutionContext['stateShadow']['token']>
  ): void {
    if (session.lastStop) {
      this.ctx.updateState(session, SessionState.PAUSED, {
        site: 'revertToPaused',
        event: 'resume-refused',
        facts: { since: resumeToken }
      });
    } else {
      const unrecordedFrom = session.state;
      rollbackRefusedStepWithoutStop(session);
      this.ctx.stateShadow.note(
        session,
        { site: 'executeStep.refused-unrecorded', event: 'resume-refused', facts: { since: resumeToken } },
        { from: unrecordedFrom }
      );
    }
  }

  /**
   * Shared dead-target failure handling for step and continue (issues #513, #1474):
   * do not record an ending error or transition to ERROR — leave the origin state
   * intact so the pending `terminated` event settles the session cleanly to STOPPED.
   */
  private deadTargetResumeFailure(
    session: ManagedSession,
    errorMessage: string,
    opts: {
      canRevertToPaused: boolean;
      resumeToken: ReturnType<ExecutionContext['stateShadow']['token']>;
    }
  ): { success: false; error: string; state: SessionState } {
    if (opts.canRevertToPaused && !isTerminalSessionState(session.state) && !unknownState(session)) {
      this.revertToPaused(session, opts.resumeToken);
    }
    return { success: false, error: errorMessage, state: session.state };
  }

  async stepOver(sessionId: string): Promise<DebugResult<StepResultData>> {
    return this.step(sessionId, 'stepOver');
  }

  async stepInto(sessionId: string): Promise<DebugResult<StepResultData>> {
    return this.step(sessionId, 'stepInto');
  }

  async stepOut(sessionId: string): Promise<DebugResult<StepResultData>> {
    return this.step(sessionId, 'stepOut');
  }

  /**
   * The preamble the three step flavours share: liveness and paused-ness
   * checks, the current thread, and the error handling around the wait.
   */
  private async step(sessionId: string, kind: StepKindName): Promise<DebugResult<StepResultData>> {
    const { command, toolName, operation, logTag, successMessage } = STEP_KINDS[kind];
    const session = this.ctx.getSession(sessionId);

    // Check if session is terminated
    if (isSessionTerminated(session)) {
      throw new SessionTerminatedError(sessionId);
    }

    let threadId = (unknownState(session) ? session.lastStop?.threadId : undefined) ?? session.proxyManager?.getCurrentThreadId();
    this.ctx.logger.info(
      `[SM ${logTag} ${sessionId}] Entered. Current state: ${session.state}, ThreadID: ${threadId}`
    );

    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      throw new ProxyNotRunningError(sessionId, operation, proxyStoppedReason(session));
    }
    if (session.state !== SessionState.PAUSED && !unknownState(session)) {
      this.ctx.logger.warn(`[SM ${logTag} ${sessionId}] Not paused. State: ${session.state}`);
      return { success: false, error: notPausedError(session), state: session.state };
    }
    // Retry only the preamble. Once the command is dispatched no rebind
    // can establish where it started.
    let discover = false;
    let origin: StepOrigin | undefined;
    let stepOwner: InFlightStep['owner'];
    for (let attempt = 0; attempt < 2; attempt++) {
      const reader = bindStop(this.ctx, sessionId, session);
      threadId = (unknownState(session) ? session.lastStop?.threadId : undefined) ?? session.proxyManager?.getCurrentThreadId();
      discover = threadId == null;
      if (reader) {
        stepOwner = stopOrder(session.proxyManager).beginStep(threadId ?? undefined);
        if (discover) {
          try {
            const response = await reader.sendDapRequest<DebugProtocol.ThreadsResponse>('threads', {});
            threadId = response.body.threads[0]?.id;
          } catch {
            threadId = undefined;
          }
        }
        if (typeof threadId === 'number') {
          origin = await this.readStepOrigin(session, sessionId, threadId, reader);
        }
        if (reader.current()) break;
        stepOwner = undefined;
        origin = undefined;
        if (session.state !== SessionState.PAUSED) break;
        if (attempt) return { success: false, error: changedMessage(session.state, 'inspection'), state: session.state };
        continue;
      }
      if (discover && unknownState(session)) threadId = await this.discoverResumeThread(sessionId);
      break;
    }
    if (typeof threadId !== 'number') {
      this.ctx.logger.warn(`[SM ${logTag} ${sessionId}] No current thread ID.`);
      return { success: false, error: 'No current thread ID', state: session.state };
    }

    // Read the starting stack for every adapter (issue #1180): one bounded
    // stackTrace supplies the raw top frame (JS pending hints and Dart
    // same-line repeats) and the policy-filtered stack (landing provenance and
    // changedVariables call identity, issues #1183/#1184).
    const repeatsOnSameLine =
      kind === 'stepOver' && this.ctx.selectPolicy(session.language).stepsByTokenPosition === true;

    const fromFrame = origin?.rawTop;
    const stepFilterHint = kind === 'stepInto' ? this.describeStepInFilter(session, sessionId) : undefined;
    const describePending = (record: StepperRecord | undefined): string | undefined =>
      this.describePendingStop(session, sessionId, 'step', fromFrame, record);

    // Re-check after the awaits — the origin read is a real DAP round trip
    // — in the order and spirit of pause()'s re-check (#574): a
    // continue_execution or a second step can have resumed the thread, or
    // the session can have ended, in the meantime. Without this the step
    // would go to a running thread and its rejection would flip a healthy
    // session to ERROR.
    if (isSessionTerminated(session)) {
      throw new SessionTerminatedError(sessionId);
    }
    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      throw new ProxyNotRunningError(sessionId, operation, proxyStoppedReason(session));
    }
    if (session.state !== SessionState.PAUSED && !unknownState(session)) {
      this.ctx.logger.warn(`[SM ${logTag} ${sessionId}] No longer paused after the origin read. State: ${session.state}`);
      return { success: false, error: notPausedError(session), state: session.state };
    }

    this.ctx.logger.info(`[SM ${logTag} ${sessionId}] Sending DAP '${command}' for threadId ${threadId}`);

    // Set once the step (and any same-line repeats) has landed: a failure
    // after that is in reading the answer, not in the resume.
    let landed = false;
    try {
      // The last landing read, whatever attempt made it (issue #983): the
      // snapshot is composed once per ANSWER, after any same-line repeats.
      let finalLanding: StopLanding | undefined;
      let rebound = false;
      let finalReader: BoundStopReader | undefined;
      const stepOptions: StepOperationOptions = {
        command,
        flavor: kind,
        toolName,
        threadId,
        logTag,
        successMessage,
        describePending,
        stepOwner,
        ...(origin ? { stepOrigin: origin } : {}),
        ...(stepFilterHint ? { stepFilterHint } : {}),
        ...(fromFrame ? { origin: { file: fromFrame.file, line: fromFrame.line, column: fromFrame.column } } : {}),
        onLanding: (landing, reader, retried) => {
          finalLanding = landing;
          finalReader = reader;
          rebound = retried;
        },
      };
      const first = await this.executeStep(session, sessionId, stepOptions);
      const result = repeatsOnSameLine && origin?.rawTop
        ? await this.repeatWhileOnOriginLine(session, sessionId, stepOptions, origin, first)
        : first;
      landed = true;
      if (discover && result.success && result.data) {
        result.data.note = [result.data.note, this.discoveryNote(threadId)].filter(Boolean).join(' ');
      }
      if (result.success && result.data && !result.data.pending && finalLanding && !isTerminalSessionState(result.state)) {
        if (finalReader) {
          // When this step answer will carry `lastStop` (non-step stop), omit
          // `snapshot.exception` so the exception never ships twice — the same
          // contract as `wait_for_stop` (issues #982, #1614).
          const carriesLastStop = Boolean(result.data.stopReason);
          const snapshot = await snapshotFor(
            this.ctx, session, finalReader, finalLanding.stackResult, logTag, carriesLastStop
          );
          const published = publish(finalReader, session);
          if (published) {
            // A step that ended on another stop carries that stop's record
            // under the same field, filtering and redaction as wait_for_stop
            // and continue_execution (issue #1614).
            const lastStop = carriesLastStop
              ? emitStop(published, this.ctx.redactionEnabled())
              : undefined;
            if (snapshot || lastStop) {
              return {
                ...result,
                data: {
                  ...result.data,
                  ...(lastStop ? { lastStop } : {}),
                  ...(snapshot ? { snapshot } : {})
                }
              };
            }
            return result;
          }
          if (!rebound && !finalReader.current()) {
            // A replacement exception stop always has reason !== 'step' and
            // carries `lastStop`, so omit `snapshot.exception` here too.
            const retry = await prepareArrival(this.ctx, sessionId, session, logTag, undefined, undefined, false, true);
            const retryPublished = retry && publish(retry.reader, session);
            if (retry && retryPublished) {
              const reason = retryPublished.reason;
              return { success: true, state: session.state, data: {
                message: `Paused (${reason})`,
                stopReason: reason,
                ...(retryPublished.rawReason ? { rawStopReason: retryPublished.rawReason } : {}),
                ...(reason !== 'step' ? { lastStop: emitStop(retryPublished, this.ctx.redactionEnabled()) } : {}),
                ...landingFields(retry.landing),
                ...(retry.snapshot && { snapshot: retry.snapshot })
              } };
            }
          }
        }
        return { success: true, state: session.state, data: { message: finalReader && !finalReader.current() ? changedMessage(session.state) : unreadStop } };
      }
      return result;
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      this.ctx.logger.error(`[SM ${logTag} ${sessionId}] Error during step:`, error);
      if (!(error instanceof DapResponseError) && !isTerminalSessionState(session.state)) {
        session.ending?.observe({ kind: 'error', message: errorMessage });
        this.ctx.updateState(
          session,
          SessionState.ERROR,
          landed ? { site: 'step.failed', event: 'answer-failed' } : { site: 'step.failed', event: 'resume-failed' }
        );
      }
      return { success: false, error: errorMessage, state: session.state };
    }
  }

  /**
   * Send one step request and wait for whatever ends it. Public because the
   * step preamble and its tests both drive it directly.
   */
  executeStep(
    session: ManagedSession,
    sessionId: string,
    options: StepOperationOptions
  ): Promise<DebugResult<StepResultData>> {
    const proxyManager = session.proxyManager;

    if (!proxyManager) {
      return Promise.resolve({
        success: false,
        error: 'Proxy manager unavailable',
        state: session.state,
      });
    }

    // Rule 2's wording for this step flavour: the step landed, but the stack
    // read that would say where outlived the session.
    const endedDuringReadMessage = stepReadEnded(options.successMessage);

    // The stop recorded before this step was sent; a different object in
    // onStopped is THIS step's stop, whose reason says whether the step ended
    // it or something else did (issue #678) — the same discipline pause uses.
    const lastStopBefore = session.lastStop;

    const flavor: StepFlavor =
      options.flavor ?? (options.command === 'stepIn' ? 'stepInto' : options.command === 'stepOut' ? 'stepOut' : 'stepOver');
    const inFlightRecord: InFlightStep = {
      kind: options.toolName ?? (options.command === 'stepIn' ? 'step_into' : options.command === 'stepOut' ? 'step_out' : 'step_over'),
      flavor,
      command: options.command,
      threadId: options.threadId,
      sentAt: Date.now(),
      ...(unknownState(session) && { unbound: true }),
      owner: options.stepOwner,
      ...(options.stepOrigin ? { origin: options.stepOrigin } : {})
    };

    // The latest record the proxy's JavaScript stepper sent of this step
    // (issue #1130): its walk through skipped code started, or ended without
    // a landing, or it ended the step by resuming the program. The pending
    // answer says what the latest one means. Only records that arrive while
    // this step waits.
    let latestRecord: StepperRecord | undefined;

    return new Promise((resolve) => {
      let settled = false;
      // Rule 1's flag: "a stop has been observed, the stop path owns the
      // settle". Set as the first statement of onStopped, so every other path
      // can tell "nothing stopped" from "stopped, still resolving where".
      let stopSeen = false;
      const order = stopOrder(proxyManager);
      const continued = order.coveringContinues;
      const continuedSeen = () => order.coveringContinues !== continued;
      const cleanup = () => {
        proxyManager.off('stopped', onStopped);
        proxyManager.off('terminated', onTerminated);
        proxyManager.off('exited', onExited);
        proxyManager.off('exit', onExit);
        proxyManager.off('dap-event', onDapEvent);
        clearTimeout(timeout);
      };

      const settle = (result: DebugResult<StepResultData>) => {
        if (!result.data?.pending && session.inFlightStep === inFlightRecord) {
          session.inFlightStep = undefined;
        }
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      };

      const superseded = () => {
        if (session.inFlightStep === inFlightRecord) session.inFlightStep = undefined;
        settle({ success: true, state: session.state, data: {
          pending: true, message: ErrorMessages.proxyStepSuperseded
        } });
      };
      const onDapEvent = (event: string, body: unknown): void => {
        if (event === PROXY_STEP_WALK_ENDED_EVENT && (body as { why?: string })?.why === 'superseded') {
          // A replacement step can already be listening for its own reply.
          if (answered) superseded();
        } else if (PROXY_STEP_RECORD_EVENTS.includes(event)) {
          latestRecord = { event, body };
        }
      };

      let directReader: BoundStopReader | undefined;
      const success = (
        message: string,
        landing?: StopLanding,
        extra?: Pick<StepResultData, 'stopReason' | 'rawStopReason' | 'lastStop' | 'exitCode' | 'outputTail'>
      ) => {
        this.ctx.logger.info(`[SM ${options.logTag} ${sessionId}] ${message} Current state: ${session.state}`);
        let lastStop: PublishedStop | undefined;
        if (!options.onLanding && landing && directReader) {
          const published = publish(directReader, session);
          if (!published) {
            return settle({ success: true, state: session.state, data: { message: changedMessage(session.state) } });
          }
          if (extra?.stopReason) {
            lastStop = emitStop(published, this.ctx.redactionEnabled());
          }
        }
        const data: StepResultData = {
          message,
          ...extra,
          ...(lastStop ? { lastStop } : {}),
          ...(landing ? landingFields(landing) : {})
        };
        settle({
          success: true,
          state: session.state,
          data,
        });
      };

      const settleEnded = (overrideMessage?: string) => {
        const { message, ...fields } = stepEnding(session.ending, session.exitCode, session.run?.attachMode,
          stopSeen ? endedDuringReadMessage : overrideMessage);
        const outputTail = exitOutputTail(session);
        success(withOutputTailClause(message, outputTail), undefined, { ...fields, ...(outputTail ? { outputTail } : {}) });
      };

      /** Rule 2: has the session reached a terminal state by settle time? */
      const sessionEnded = () =>
        isTerminalSessionState(session.state);

      let answered = false;
      // Until the reply, a numbered stop can still be an earlier held stop.
      let candidate: { seq: number; threadId?: number } | undefined;
      const onStopped = (threadId?: number, _reason?: string, body?: object) => {
        const seq = body && order.numbers.get(body);
        if (order.resumed(seq, threadId) || (seq !== undefined && seq <= order.unansweredThrough)) return;
        if (!answered && seq !== undefined) {
          candidate = { seq, threadId };
          return;
        }
        return land();
      };
      const confirmLateCandidate = () => {
        if (settled && candidate && unknownState(session) && session.lastStop &&
            order.numbers.get(session.lastStop) === candidate.seq) classifyStep(SessionState.PAUSED);
      };
      const releaseCandidate = () => {
        answered = true;
        if (!candidate || settled) return;
        const { seq, threadId } = candidate;
        candidate = undefined;
        if (!order.resumed(seq, threadId)) void land();
      };
      let landings = 0;
      const land = async () => {
        if (settled || landings >= 2) return;
        const attempt = ++landings;
        stopSeen = true;
        clearTimeout(timeout);
        // Where the step landed, through the resolver (issue #904): a failed
        // read answers no location and never fails the step.
        const reader = bindStop(this.ctx, sessionId, session);
        const landing = reader ? await describeStopLocation(this.ctx, sessionId, options.logTag, reader, undefined, attempt === 1) : {};
        if (settled || attempt !== landings) return;
        directReader = reader;
        options.onLanding?.(landing, reader, attempt > 1);

        const location = landing.location;
        // Rule 2. An ended event that reached the listeners below has already
        // settled with its own wording; this covers the endings that did not
        // (handlers torn down by the core, an exit mapped straight to ERROR).
        if (sessionEnded()) {
          settleEnded(endedDuringReadMessage);
          return;
        }
        if (!reader?.ready()) return success(reader && !reader.current() ? changedMessage(session.state) : unreadStop);
        // A stop recorded for THIS step whose reason is not the step: name it,
        // and for a breakpoint or exception say so in the wording too — with
        // the lost-step signature when it is on the line the step left from.
        const ownStop = reader.stop !== lastStopBefore ? reader.stop : undefined;
        const stoppedOnRequestedThread = ownStop?.threadId === undefined || ownStop.threadId === options.threadId;
        const landedOnRequestedThread =
          landing.stackResult?.threadId === undefined || landing.stackResult.threadId === options.threadId;
        const certified = !inFlightRecord.unbound && order.ownsLanding(inFlightRecord.owner, reader.seq);
        if (certified && ownStop && stoppedOnRequestedThread && session.lastStepProvenance?.stopRef !== ownStop) {
          recordStepProvenance(session, {
            stopRef: ownStop,
            flavor,
            origin: options.stepOrigin
          }, reader);
        }
        if (ownStop && ownStop.reason !== 'step') {
          const stop = {
            stopReason: ownStop.reason,
            ...(ownStop.rawReason ? { rawStopReason: ownStop.rawReason } : {})
          };
          const backAtOrigin =
            certified && !options.suppressBackAtOrigin &&
            options.origin !== undefined &&
            location !== undefined &&
            isSameLine(options.origin, location);
          const message = certified && USER_BREAK_REASONS.has(ownStop.reason)
            ? ErrorMessages.stepStoppedOn(options.successMessage, ownStop.reason, { backAtOrigin })
            : options.successMessage;
          success(message, landing, stop);
          return;
        }
        // What the step itself has to say about how it landed (the JavaScript
        // stepper: how far a step-in walked without reaching the program's
        // code, or that every command it may send was spent there; issue #1130).
        let stepNote: string | undefined;
        let enrichedLanding = landing;
        if (ownStop?.reason === 'step') {
          const redactedOwnStop = this.ctx.redactionEnabled() ? redactStopInfo(ownStop) : ownStop;
          stepNote = redactedOwnStop.text;
          const adapterDescription = meaningfulStepStopDescription(redactedOwnStop.description);
          const candidateHint = this.undeliveredStepFilterHint(session, options.stepFilterHint);
          const provenanceNote = !certified ? undefined : compareStepOriginAndLanding(
            flavor,
            stoppedOnRequestedThread && landedOnRequestedThread ? options.stepOrigin : undefined,
            landing.stackResult?.frames ?? [],
            {
              stepFilterHint: candidateHint,
              hasStepperWalkNote: stepNote !== undefined,
              noProgramFrame: landing.noProgramFrame === true
            }
          );
          if (!settled) {
            recordDeliveredStepFilterHint(session, candidateHint, provenanceNote, reader);
          }
          const mergedNotes = [adapterDescription, landing.note, provenanceNote].filter(
            (part): part is string => typeof part === 'string' && part.length > 0
          );
          if (mergedNotes.length > 0) {
            enrichedLanding = { ...landing, note: mergedNotes.join(' ') };
          }
        }
        success(stepNote ? `${options.successMessage}. ${stepNote}` : options.successMessage, enrichedLanding);
      };

      const onTerminated = () => settleEnded(options.terminatedMessage);
      const onExited = () => settleEnded(options.exitedMessage);
      const onExit = () => {
        if (session.state === SessionState.ERROR && session.programEndExplanation?.note) {
          settle({ success: false, state: session.state, error: session.programEndExplanation.note });
          return;
        }
        settleEnded(options.exitedMessage);
      };

      const timeout = setTimeout(() => {
        if ((!answered || unknownState(session)) && !stopSeen && !continuedSeen() && session.proxyManager === proxyManager &&
            !isTerminalSessionState(session.state)) {
          // A numbered candidate may predate the write. Never report it as a landing at grace.
          if (!unknownState(session)) classifyStep(SessionState.UNKNOWN);
          settle({ success: true, state: session.state, data: {
            pending: true,
            message: answered
              ? 'Step acknowledged, state unknown. No event confirmed that the program moved or stopped. Call wait_for_stop or pause_execution.'
              : 'Step unanswered, state unknown. Call wait_for_stop or pause_execution.'
          } });
          return;
        }
        if (candidate && !answered) {
          settle({ success: true, state: session.state, data: {
            pending: true, message: 'Step unanswered. The observed stop may predate the step.'
          } });
          return;
        }
        // Rule 1: the stop already arrived, so onStopped owns the settle and
        // will report where it landed. "Still executing" from here would be a
        // lie the caller has no way to correct.
        // Trade-off: past this point the answer is bounded by the stackTrace
        // round trip (a 30s DAP request timeout plus the proxy's 5s parent
        // margin) rather than by this 5s window. Worth it — a slow truthful
        // answer beats a fast wrong one — but it IS the ceiling, which is why
        // the stand-down is logged.
        if (stopSeen) {
          this.ctx.logger.debug(
            `[SM ${options.logTag} ${sessionId}] Grace window elapsed but the stop is already being resolved; standing down`
          );
          return;
        }
        this.ctx.logger.info(
          `[SM ${options.logTag} ${sessionId}] Step still running after ${this.ctx.tunables.stepGraceMs}ms grace window; completing asynchronously`
        );
        const graceSeconds = this.ctx.tunables.stepGraceMs / 1000;
        const pendingHint = options.describePending?.(latestRecord);
        // A step the stepper has a record of, worded by the policy, is known
        // not to be "stepping over a long-running call" (issue #1130's
        // complaint), and nothing promises it will pause: the lead says only
        // that it has not landed. Any other step keeps the generic lead: no
        // record, a walk that ended, or a record the policy says nothing of.
        const recorded = pendingHint !== undefined && (
          latestRecord?.event === PROXY_STEP_WALK_STARTED_EVENT || latestRecord?.event === PROXY_STEP_LEFT_STACK_EVENT
        );
        const lead = recorded ? ErrorMessages.stepNotLanded(graceSeconds) : ErrorMessages.stepStillRunning(graceSeconds);
        settle({
          success: true,
          state: session.state,
          data: {
            message: pendingHint ? `${lead} ${pendingHint}` : lead,
            pending: true,
          },
        });
      }, this.ctx.tunables.stepGraceMs);

      proxyManager.on('stopped', onStopped);
      proxyManager.on('terminated', onTerminated);
      proxyManager.on('exited', onExited);
      proxyManager.on('exit', onExit);
      proxyManager.on('dap-event', onDapEvent);

      session.inFlightStep = inFlightRecord;
      // Where the step started, for the shadow's judgement of a refusal.
      const resumeToken = this.ctx.stateShadow.token(session);
      const markRunning = () => this.ctx.updateState(session, SessionState.RUNNING, { site: 'executeStep.sent', event: 'resume' });
      const classifyStep = (state: SessionState.UNKNOWN | SessionState.PAUSED | SessionState.ERROR) =>
        this.ctx.updateState(session, state, state === SessionState.UNKNOWN
          ? { site: 'executeStep.classified', event: 'resume-unanswered', facts: { since: resumeToken } }
          : state === SessionState.PAUSED
            ? { site: 'executeStep.classified', event: 'stop-shown' }
            : { site: 'executeStep.classified', event: 'resume-failed' });
      const fromUnknown = unknownState(session);
      if (!fromUnknown) markRunning();

      proxyManager
        .sendDapRequest(options.command, { threadId: options.threadId },
          { stepOwner: options.stepOwner })
        .then(response => {
          if (session.proxyManager !== proxyManager || isTerminalSessionState(session.state)) return;
          // The proxy released the target's raw events before this reply.
          // They describe the session, but cannot certify this step's landing.
          if (response?.body?.proxyStepSuperseded === true) return superseded();
          if (this.resumedCurrentStop(session, proxyManager)) {
            if (!settled) session.inFlightStep = inFlightRecord;
            markRunning();
          } else {
            confirmLateCandidate();
          }
          releaseCandidate();
        })
        .catch((error: unknown) => {
          const errorMessage = getErrorMessage(error);
          const refused = error instanceof DapResponseError || (error instanceof DapRequestFailure && error.kind === 'write');
          if (!stopSeen && session.proxyManager === proxyManager && !isTerminalSessionState(session.state)) {
            const missing = unanswered(error);
            if (missing && !continuedSeen()) {
              const uncertain = uncertainStop(session, error, lastStopBefore);
              if (uncertain && !unknownState(session)) classifyStep(SessionState.UNKNOWN);
              if (!uncertain) confirmLateCandidate();
            }
            // Grace only settled the tool answer. A late refusal can still
            // restore its pause, unless a subsequent operation owns the session.
            const canRestore = refused && !fromUnknown && !continuedSeen();
            if (canRestore) confirmLateCandidate();
            const restoreOrigin = canRestore && settled && session.inFlightStep === inFlightRecord &&
              session.lastStop === lastStopBefore;
            if (!restoreOrigin && (unknownState(session) || continuedSeen() || candidate || missing)) {
              settle({ success: false, error: unknownState(session) ? ErrorMessages.withUnknownState(errorMessage) : errorMessage, state: session.state });
              return;
            }
          }
          releaseCandidate();
          // Rule 1. A proxy that dies just after the stop rejects the still
          // pending step request; failing the call would deny a step that
          // demonstrably landed. The stop path settles, under rule 2.
          if (stopSeen) {
            this.ctx.logger.debug(
              `[SM ${options.logTag} ${sessionId}] Step request rejected after the stop was observed; standing down: ${errorMessage}`
            );
            return;
          }
          // A pending answer removes the stop listeners. Core may since have
          // recorded another stop/resume or replaced the proxy on relaunch;
          // a rejection of the old request must not roll back that newer run.
          if (settled && (
            session.inFlightStep !== inFlightRecord || session.proxyManager !== proxyManager
          )) {
            return;
          }
          if (errorMessage.includes(NO_DEBUG_TARGET_MARKER)) {
            settle(this.deadTargetResumeFailure(session, errorMessage, {
              canRevertToPaused: !fromUnknown && !continuedSeen(),
              resumeToken
            }));
            return;
          }
          // Issue #1179: when the debug adapter itself refuses the step
          // (`DapResponseError`) without having resumed execution, the program
          // is still paused where it was — revert to PAUSED so inspection,
          // other steps, and continue_execution stay available.
          if (
            refused &&
            !fromUnknown && !continuedSeen() &&
            !isTerminalSessionState(session.state)
          ) {
            this.ctx.logger.warn(
              `[SM ${options.logTag} ${sessionId}] Adapter refused '${options.command}'; reverting session to PAUSED: ${errorMessage}`
            );
            this.revertToPaused(session, resumeToken);
            let hint: string | undefined;
            try {
              hint = this.ctx.selectPolicy(session.language).explainRequestFailure?.(
                options.command,
                errorMessage,
                { program: this.runOf(session).launch?.program }
              );
            } catch {
              // Policy explanation is advisory.
            }
            settle({
              success: false,
              error: ErrorMessages.stepRefused(errorMessage, options.origin, hint),
              state: session.state
            });
            return;
          }
          this.ctx.logger.error(
            `[SM ${options.logTag} ${sessionId}] Error during step request:`,
            error
          );
          if (!isTerminalSessionState(session.state)) {
            session.ending?.observe({ kind: 'error', message: errorMessage });
            classifyStep(SessionState.ERROR);
          }
          settle({ success: false, error: errorMessage, state: session.state });
        });
    });
  }

  /**
   * Resume a paused or unconfirmed session. `unseen` marks the core's own resume of a stop
   * no caller was shown (an entry stop with `stopOnEntry` off); it runs the
   * same path and only names its transition differently.
   */
  async continue(sessionId: string, options: { unseen?: boolean } = {}): Promise<DebugResult> {
    const unseen = options.unseen === true;
    const session = this.ctx.getSession(sessionId);

    // Check if session is terminated
    if (isSessionTerminated(session)) {
      throw new SessionTerminatedError(sessionId);
    }

    let threadId = (unknownState(session) ? session.lastStop?.threadId : undefined) ?? session.proxyManager?.getCurrentThreadId();
    this.ctx.logger.info(
      `[SessionManager continue] Called for session ${sessionId}. Current state: ${session.state}, ThreadID: ${threadId}`
    );

    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      throw new ProxyNotRunningError(sessionId, 'continue', proxyStoppedReason(session));
    }
    if (session.state !== SessionState.PAUSED && !unknownState(session)) {
      this.ctx.logger.warn(
        `[SessionManager continue] Session ${sessionId} not paused. State: ${session.state}.`
      );
      return { success: false, error: notPausedError(session), state: session.state };
    }
    const discover = threadId == null;
    if (discover) {
      threadId = await this.discoverResumeThread(sessionId);
    }
    if (typeof threadId !== 'number') {
      this.ctx.logger.warn(
        `[SessionManager continue] No current thread ID for session ${sessionId}.`
      );
      return { success: false, error: 'No current thread ID', state: session.state };
    }

    const proxy = session.proxyManager;
    const order = stopOrder(proxy);
    const continued = order.coveringContinues;
    const origin = session.lastStop;
    // Where the resume started, for the shadow's judgement of a refusal.
    const resumeToken = this.ctx.stateShadow.token(session);
    try {
      this.ctx.logger.info(
        `[SessionManager continue] Sending DAP 'continue' for session ${sessionId}, threadId ${threadId}.`
      );
      // Set RUNNING *before* sending the DAP request so that concurrent
      // operations (e.g. getStackTrace polling) see the correct state.
      // If a breakpoint fires during the await, the handleStopped callback
      // will set state back to PAUSED before the await resolves.
      session.inFlightStep = undefined;
      const markRunning = () => this.ctx.updateState(
        session,
        SessionState.RUNNING,
        unseen ? { site: 'continue.sent', event: 'resume-unseen' } : { site: 'continue.sent', event: 'resume' }
      );
      if (!unknownState(session)) markRunning();
      await proxy.sendDapRequest('continue', { threadId });
      if (this.resumedCurrentStop(session, proxy)) markRunning();

      this.ctx.logger.info(
        `[SessionManager continue] DAP 'continue' sent, session ${sessionId} state is ${session.state}.`
      );
      return { success: true, state: session.state, ...(discover && { data: { message: this.discoveryNote(threadId) } }) };
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      if (errorMessage.includes(NO_DEBUG_TARGET_MARKER)) {
        return this.deadTargetResumeFailure(session, errorMessage, {
          canRevertToPaused: session.proxyManager === proxy && continued === order.coveringContinues,
          resumeToken
        });
      }
      if (session.proxyManager === proxy && !isTerminalSessionState(session.state)) {
        const missing = unanswered(error);
        const uncertain = missing && uncertainStop(session, error, origin);
        if (continued === order.coveringContinues && !unknownState(session)) {
          this.ctx.updateState(
            session,
            uncertain ? SessionState.UNKNOWN : SessionState.PAUSED,
            missing
              ? { site: 'continue.rejected', event: 'resume-unanswered', facts: { since: resumeToken } }
              : unseen
                ? { site: 'continue.rejected', event: 'resume-unseen-failed', facts: { since: resumeToken } }
                : { site: 'continue.rejected', event: 'resume-refused', facts: { since: resumeToken } }
          );
        }
        if (unknownState(session)) {
          return { success: false, error: ErrorMessages.withUnknownState(errorMessage), state: session.state };
        }
      }
      this.ctx.logger.error(
        `[SessionManager continue] Error sending 'continue' to proxy for session ${sessionId}: ${errorMessage}`
      );
      throw error;
    }
  }

  async pause(sessionId: string, threadId?: number): Promise<DebugResult<PauseResultData>> {
    const session = this.ctx.getSession(sessionId);

    if (isSessionTerminated(session)) {
      throw new SessionTerminatedError(sessionId);
    }

    this.ctx.logger.info(
      `[SessionManager pause] Called for session ${sessionId}. Current state: ${session.state}`
    );

    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      throw new ProxyNotRunningError(sessionId, 'pause', proxyStoppedReason(session));
    }

    // A stop that reported allThreadsStopped: false left other threads running
    // (e.g. a Java thread-policy breakpoint). Only bypass "Already paused" when
    // the policy pins pauseAllThreads: true (meaning a pause on this engine
    // stops every thread without discovery) and the caller did not name the
    // single thread already at this stop (issue #1599).
    const partialStop =
      session.state === SessionState.PAUSED &&
      partialStopRequiresPause(session.lastStop, threadId) &&
      pauseAllThreadId(this.ctx.selectPolicy(session.language).getAttachBehavior?.()) !== undefined;

    if (session.state === SessionState.PAUSED && !partialStop) {
      const stop = bindStop(this.ctx, sessionId, session)?.stop;
      return {
        success: true,
        state: session.state,
        data: {
          message: 'Already paused',
          ...(stop?.reason ? { stopReason: stop.reason } : {}),
          ...(stop?.rawReason ? { rawStopReason: stop.rawReason } : {})
        }
      };
    }

    if (session.state !== SessionState.RUNNING && !unknownState(session) && !partialStop) {
      // With the why while the launch is still initializing with the
      // debugger off (issue #749) — every other surface carries it in that
      // state.
      const why = debuggerOffWhy(session);
      const refusal = `Cannot pause in state: ${session.state}`;
      return {
        success: false,
        error: why ? ErrorMessages.withDebuggerOffWhy(refusal, why) : refusal,
        state: session.state
      };
    }

    this.ctx.logger.debug(`[SessionManager] pauseExecution: sending DAP pause for session=${sessionId} currentState=${session.state}`);

    // Snapshot the current lastStop so result paths can tell whether the stop
    // they observe belongs to THIS pause (handleStopped replaces the object)
    // rather than reporting a stale earlier stop. Taken BEFORE the
    // threads-discovery await below: a stop delivered during that await has
    // already replaced session.lastStop, so a snapshot taken afterwards would
    // compare this pause's own stop against itself and report no reason at
    // all — the very case the post-response race branch exists for (#574).
    const lastStopBefore = session.lastStop;
    // Omitted and zero both mean no specific thread was requested.
    let effectiveThreadId = threadId || pauseAllThreadId(
      this.ctx.selectPolicy(session.language).getAttachBehavior?.()
    );
    if (effectiveThreadId === undefined) {
      effectiveThreadId = 0; // Fallback if discovery fails or finds no threads.
      try {
        const threadsResp = await session.proxyManager.sendDapRequest<DebugProtocol.ThreadsResponse>('threads', {});
        const threads = threadsResp?.body?.threads;
        if (Array.isArray(threads) && threads.length > 0 && typeof threads[0]?.id === 'number') {
          effectiveThreadId = threads[0].id;
          this.ctx.logger.info(`[SessionManager pause] Auto-discovered threadId=${effectiveThreadId} for pause`);
        } else if (Array.isArray(threads) && threads.length === 0) {
          // Tell-tale for child-session adapters (issue #513): on a policy
          // that routes 'threads' to a child session, an empty list usually
          // means the request hit the parent (root) session — the pause below
          // goes through the same routing, where child-required handling
          // waits for/rejects on the missing child.
          this.ctx.logger.info(
            `[SessionManager pause] threads returned empty for session ${sessionId}; proceeding with threadId=0`
          );
        }
      } catch {
        // threads request failed — fall through with threadId=0
      }
    }

    // Re-check after the await: the session can close, terminate or exit
    // while the threads request is in flight, and the listener registration
    // below would then throw a TypeError on a null handle instead of the
    // failure the pre-flight checks report for the same condition (#574).
    // Lifecycle first, and in the same order as the pre-flight checks: the
    // core flips the lifecycle to TERMINATED for exactly the endings that
    // also clear the handle, and 'session is over' is the more useful of the
    // two answers.
    if (isSessionTerminated(session)) {
      throw new SessionTerminatedError(sessionId);
    }
    const proxyManager = session.proxyManager;
    if (!proxyManager || !proxyManager.isRunning()) {
      throw new ProxyNotRunningError(sessionId, 'pause', proxyStoppedReason(session));
    }

    const outcome = await this.pauseCoordinator.requestPause({
      session,
      proxyManager,
      threadId: effectiveThreadId,
      timeoutMs: this.ctx.tunables.pauseGraceMs,
      source: 'user',
      ...(partialStop ? { previousStop: lastStopBefore } : {})
    });
    // The await above lets asynchronous proxy events mutate session.state;
    // keeping this behind a function also prevents TypeScript from retaining
    // the RUNNING-only narrowing established before dispatch.
    const sessionEnded = () =>
      isTerminalSessionState(session.state);

    /** The stop reason, but only when core recorded a NEW stop for this pause. */
    const ownStopReason = (stop: SessionStopInfo | undefined): Pick<PauseResultData, 'stopReason' | 'rawStopReason'> => {
      if (!stop || stop === lastStopBefore) {
        return {};
      }
      return {
        stopReason: stop.reason,
        ...(stop.rawReason ? { rawStopReason: stop.rawReason } : {})
      };
    };

    if (outcome.status === 'observed') {
      const observedStop = session.lastStop;
      // Where the pause landed, through the resolver (issue #904): a pause
      // reported on a thread with no program frame shows the sibling in the
      // program's code (issue #898), or says that no program frame is
      // active (issue #900), in note.
      const { landing, snapshot, reader } = await arrival(this.ctx, sessionId, session, 'pause');
      // The compose is a real wait (locals read, bounded by its tunable): a
      // debuggee that ended under it must get the ended wording, exactly as
      // one that ended under the landing read does (#574's rule 2).
      if (sessionEnded()) {
        return {
          success: true,
          state: session.state,
          data: { message: PAUSED_THEN_ENDED_MESSAGE, ...ownStopReason(session.lastStop) }
        };
      }
      if (!reader) return { success: true, state: session.state, data: { message: landing.note, ...ownStopReason(bindStop(this.ctx, sessionId, session)?.stop) } };
      this.ctx.logger.info(
        `[SessionManager pause] Paused session ${sessionId}. Current state: ${session.state}`
      );
      const fields = landingFields(landing);
      if (
        partialStop &&
        lastStopBefore &&
        reader.stop === observedStop &&
        reader.stop !== lastStopBefore &&
        isAllThreadsStop(reader.stop) &&
        typeof lastStopBefore.threadId === 'number' &&
        typeof reader.stop.threadId === 'number' &&
        reader.stop.threadId !== lastStopBefore.threadId
      ) {
        const earlierNote = `The earlier ${lastStopBefore.reason} stop was on thread ${lastStopBefore.threadId}. If it is still stopped, get_stack_trace with threadId ${lastStopBefore.threadId} reads its current stack.`;
        fields.note = fields.note
          ? `${/[.!?]$/.test(fields.note) ? fields.note : `${fields.note}.`} ${earlierNote}`
          : earlierNote;
      }
      return {
        success: true,
        state: session.state,
        data: {
          // A refused resume restores PAUSED without replacing the stop (#1644).
          // Compare the record that supplied the location, even if arrival retried.
          message: !partialStop && lastStopBefore && reader.stop === lastStopBefore
            ? ErrorMessages.pauseEarlierStop
            : 'Paused',
          ...ownStopReason(reader.stop),
          ...fields,
          ...(snapshot ? { snapshot } : {})
        }
      };
    }

    if (outcome.status === 'unconfirmed') {
      this.ctx.logger.info(
        `[SessionManager pause] No new stopped event within ${this.ctx.tunables.pauseGraceMs}ms grace window after partial-stop pause in session ${sessionId}`
      );
      return {
        success: true,
        state: session.state,
        data: {
          message: ErrorMessages.pausePartialUnconfirmed(
            this.ctx.tunables.pauseGraceMs / 1000,
            session.lastStop
          )
        }
      };
    }

    if (outcome.status === 'pending') {
      this.ctx.logger.info(
        `[SessionManager pause] No stopped event within ${this.ctx.tunables.pauseGraceMs}ms grace window in session ${sessionId}; completing asynchronously`
      );
      const hint = this.describePendingStop(session, sessionId, 'pause');
      // With the debugger off for this launch the why is known (issue #749):
      // one message that promises no stop, with the policy's own explanation
      // kept — on js-debug a pause can land under the flag, and #678's
      // advice is what makes it.
      if (isDebuggerOff(session)) {
        return {
          success: true,
          state: session.state,
          data: {
            message: ErrorMessages.pausePendingDebuggerOff(this.ctx.tunables.pauseGraceMs / 1000, hint),
            pending: true
          }
        };
      }
      const pausePending = ErrorMessages.pausePending(this.ctx.tunables.pauseGraceMs / 1000);
      return {
        success: true,
        state: session.state,
        data: {
          message: unknownState(session) ? 'Pause pending, state unknown. Call wait_for_stop.'
            : hint ? `${pausePending} ${hint}` : pausePending,
          pending: true
        }
      };
    }

    if (outcome.ended || sessionEnded()) {
      if (session.state === SessionState.ERROR && session.programEndExplanation?.note) {
        return {
          success: false,
          error: session.programEndExplanation.note,
          state: session.state
        };
      }
      return {
        success: true,
        state: session.state,
        data: { message: 'Session ended before pause took effect' }
      };
    }

    const errorMessage = getErrorMessage(outcome.error);
    this.ctx.logger.error(
      `[SessionManager pause] Error sending 'pause' for session ${sessionId}: ${errorMessage}`
    );
    // The adapter's answer stands — a refusal (CodeLLDB under noDebug), or
    // no debug target yet (js-debug before the child adopts) — with the why
    // beside it when the launch runs with the debugger off (issue #749).
    if (unknownState(session)) return { success: false, error: ErrorMessages.withUnknownState(errorMessage), state: session.state };
    const answered = withDebuggerOffWhy(session, outcome.error, errorMessage);
    if (errorMessage.includes(NO_DEBUG_TARGET_MARKER)) {
      return { success: false, error: answered.message, state: session.state };
    }
    throw answered.error;
  }

  private discoveryNote(id: number): string {
    return `Used thread ${id}, the first thread returned because the stop reported no thread ID.`;
  }

  private async discoverResumeThread(sessionId: string): Promise<number | undefined> {
    const session = this.ctx.getSession(sessionId);
    const stop = session.lastStop;
    try {
      const { threads: [first] } = await this.listThreads(sessionId);
      if ((session.state === SessionState.PAUSED || unknownState(session)) && session.lastStop === stop && session.proxyManager?.isRunning()) {
        return first?.id;
      }
    } catch (error) {
      this.ctx.logger.warn('Could not discover a thread for resume', error);
    }
    return undefined;
  }

  /**
   * The debuggee's threads as the debugger listed them just now. `unlisted`
   * says why none is listed when the engine answered a placeholder instead of
   * threads (issue #1643): the funnel has already removed it from the list.
   */
  async listThreads(sessionId: string): Promise<ThreadListing> {
    const session = this.ctx.getSession(sessionId);

    if (isSessionTerminated(session)) {
      throw new SessionTerminatedError(sessionId);
    }

    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      throw new ProxyNotRunningError(sessionId, 'list threads', proxyStoppedReason(session));
    }

    const response = await session.proxyManager.sendDapRequest<DebugProtocol.ThreadsResponse>('threads', {});
    // A failed DAP response must not be flattened into an empty-but-successful
    // thread list (issue #124): propagate the failure to the caller.
    if (response?.success === false) {
      throw new Error(response.message || `DAP 'threads' request failed`);
    }
    const threads = (response?.body?.threads ?? []).map(t => ({ id: t.id, name: t.name }));
    const unlisted = threadsUnlistedOf(response);
    return unlisted ? { threads, unlisted } : { threads };
  }

  /**
   * Block until the session next pauses or ends, or the caller's timeout
   * passes (issue #849) — the explicit wait behind every `pending: true` and
   * behind `continue_execution`, which does not wait at all.
   *
   * The wait is on the session's state, not on the adapter's `stopped`
   * event, so a stop the core auto-continues is not reported. The answer is
   * built from the session as it is once the wait has settled (and, for a
   * pause, once the stack has been read): a session that is already paused or
   * already over answers at once; a wait that ran out, or whose caller went
   * away, answers `pending: true` with the session still live.
   *
   * Tree-aware (the session tree, issue #1081): the wait observes the session
   * and all its descendants, present or adopted meanwhile, and answers for
   * the one `selectSettledInTree` names — the session itself when paused or
   * in error, else the first paused or errored descendant, else the session
   * itself when ended; only descendants ending never completes it. The
   * answer's `sessionId` names that session, and everything else in it is
   * that session's ordinary stop answer; `children` lists the descendants.
   */
  async waitForStop(
    sessionId: string,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<DebugResult<WaitForStopResultData>> {
    const session = this.ctx.getSession(sessionId);

    const timeoutCheck = resolveDapTimeoutOverride(timeoutMs, 'SessionManager waitForStop', this.ctx.logger);
    if (timeoutCheck.error) {
      return { success: false, error: timeoutCheck.error, state: session.state };
    }
    if (session.state === SessionState.CREATED) {
      return { success: false, error: ErrorMessages.waitForStopNotStarted(), state: session.state };
    }
    const waitMs = timeoutCheck.timeoutMs ?? this.ctx.tunables.waitForStopDefaultMs;

    // The stop on record before this wait began, per session of the tree. A
    // different record afterwards is a stop that landed during it — the
    // discipline step and pause use to tell their own stop from an earlier
    // one. A descendant adopted during the wait has no entry: whatever it
    // recorded is this wait's.
    const lastStopBefore = new Map<string, SessionStopInfo | undefined>([
      [session.id, session.lastStop],
      ...this.ctx.descendantsOf(sessionId).map((d): [string, SessionStopInfo | undefined] => [d.id, d.lastStop])
    ]);

    const deadline = Date.now() + waitMs;
    const wait = () => waitForSubtreeSettle(this.ctx, sessionId, {
      timeoutMs: Math.max(0, deadline - Date.now()), signal
    });
    let settled = await wait();
    let target = session;
    let landing: StopLanding;
    let stopAtLanding: SessionStopInfo | undefined;
    let snapshot: Awaited<ReturnType<typeof composeStopSnapshot>>;
    let attempts = 0;
    let answerReader: BoundStopReader | undefined;
    const allowed = () => !signal?.aborted && Date.now() < deadline;
    for (;;) {
      if (settled.outcome === 'gone') {
        return {
          success: false,
          error: ErrorMessages.sessionClosedWhileWaiting(sessionId),
          state: SessionState.STOPPED
        };
      }
      // The session this answer is about: the selection's, or — pending —
      // the one asked for.
      target = settled.outcome === 'matched' ? settled.value : session;

      const paused = target.state === SessionState.PAUSED;
      const prepared = paused ? await prepareArrival(this.ctx, sessionId, target, 'waitForStop', undefined, undefined, !attempts) : undefined;
      if (paused) attempts++;
      landing = prepared?.landing ?? {};
      snapshot = prepared?.snapshot;
      answerReader = prepared?.reader;
      stopAtLanding = answerReader?.stop;

      // Settle any in-flight child releases (bounded to min(1.5 s, remaining
      // deadline) and cancelled on abort) BEFORE the loop's final re-check so
      // a child that resumed or closed during the wait never returns a stale
      // landing (issue #1221).
      await this.ctx.settleInFlightChildReleases(sessionId, {
        timeoutMs: Math.max(0, deadline - Date.now()),
        signal
      });

      try {
        this.ctx.getSession(sessionId);
      } catch {
        settled = { outcome: 'gone' };
        continue;
      }
      const removed = target !== session && !this.ctx.descendantsOf(sessionId).includes(target);
      if (paused && (removed || !isTerminalSessionState(target.state)) && (!allowed() || !answerReader?.ready())) {
        const stop = answerReader && publishRecord(answerReader, target, allowed);
        if (stop) {
          // A refused stack leaves the observed event intact. Discard all
          // attempted reads and report only the current record.
          return { success: true, state: target.state, data: {
            sessionId: target.id, message: `Paused (${stop.reason})`,
            lastStop: emitStop(stop, this.ctx.redactionEnabled()),
            ...describeTreeAnswer(session, this.ctx.descendantsOf(sessionId))
          } };
        }
        if (attempts < 2 && allowed() && answerReader && (target !== session || target.state === SessionState.PAUSED)) {
          settled = await wait();
          continue;
        }
        if (target !== session && (removed || !answerReader?.selected())) target = session;
        if (!isTerminalSessionState(target.state)) {
          return { success: true, state: target.state, data: {
            sessionId: target.id, message: answerReader ? changedMessage(target.state) : unreadStop,
            ...(target.state !== SessionState.PAUSED && { pending: true }),
            ...describeTreeAnswer(session, this.ctx.descendantsOf(sessionId))
          } };
        }
        stopAtLanding = undefined;
      }
      break;
    }
    const location = landing.location;
    const tree = () => describeTreeAnswer(session, this.ctx.descendantsOf(sessionId));
    // Every answer that carries the run's `childrenReleased` says what it means
    // (issue #1137): read from the session asked about, as the count is.
    const explained = (message: string): string => withReleasedChildren(message, describeReleasedChildren(session));
    // Emit a redacted copy of the stop record (issue #982); the stored record
    // keeps its identity — the exceptionInfo merge and `lastStop !== before`
    // guards depend on it.
    const state = target.state;
    // Rule 2 of the settle contract: a session that is over by now is
    // reported as ended, with the stop that landed during this wait if there
    // was one — an exception stop and the exit can arrive in one tick. A stop
    // from before the wait is not this wait's to report: the program was
    // resumed past it.
    const history = terminalHistory(target, lastStopBefore.get(target.id));
    const stopDuringWait = history ? { lastStop: emitStop(history, this.ctx.redactionEnabled()) } : {};
    if (state === SessionState.PAUSED && stopAtLanding && answerReader) {
      const where = location ? ` at ${location.file}:${location.line}` : '';
      let waitLanding = landing;
      const prov = stepAt(target, stopAtLanding);
      if (prov) recordStepProvenance(target, prov, answerReader);
      if (stopAtLanding.reason === 'step' && prov) {
        const landedOnOriginThread =
          landing.stackResult?.threadId === undefined || landing.stackResult.threadId === prov.origin?.threadId;
        const candidateHint =
          prov.flavor === 'stepInto'
            ? this.undeliveredStepFilterHint(target, this.describeStepInFilter(target, target.id))
            : undefined;
        const provenanceNote = compareStepOriginAndLanding(
          prov.flavor,
          landedOnOriginThread ? prov.origin : undefined,
          landing.stackResult?.frames ?? [],
          {
            stepFilterHint: candidateHint,
            hasStepperWalkNote: stopAtLanding.text !== undefined,
            noProgramFrame: landing.noProgramFrame === true
          }
        );
        if (provenanceNote) {
          recordDeliveredStepFilterHint(target, candidateHint, provenanceNote, answerReader);
          waitLanding = {
            ...landing,
            note: landing.note ? `${landing.note} ${provenanceNote}` : provenanceNote
          };
        }
      }
      const published = publish(answerReader, target, 'arrival', allowed);
      if (!published) {
        return { success: true, state: target.state, data: { sessionId: target.id, message: changedMessage(target.state) } };
      }
      return {
        success: true,
        state,
        data: {
          sessionId: target.id,
          message: explained(`Paused (${stopAtLanding.reason})${where}`),
          lastStop: emitStop(published, this.ctx.redactionEnabled()),
          ...landingFields(waitLanding),
          ...(snapshot ? { snapshot } : {}),
          ...tree()
        }
      };
    }
    if (state === SessionState.ERROR) {
      const diagnosis = target.lastProxyError ?? target.programEndExplanation?.note;
      const ending = target.ending?.first ? endingFor(target.ending, { tool: 'wait', diagnosis }) : undefined;
      const reason = ending?.message ?? diagnosis;
      const detail = reason ? `: ${reason}` : '';
      const which = target === session ? 'The debug session' : `Child session ${target.id}`;
      return {
        success: true,
        state,
        data: { sessionId: target.id, message: explained(`${which} ended in an error state${detail}`),
          ...(ending?.detail ? { detail: ending.detail } : {}), ...stopDuringWait, ...tree() }
      };
    }
    if (state === SessionState.STOPPED) {
      // Only the session itself can be selected already ended (rule 3); a
      // selected descendant can also end while its answer is assembled.
      // No stop was recorded in this launch:
      // the program ran past every breakpoint, and the answer says which —
      // the same run-to-completion summary the launch gives when the program
      // ends inside its hold (issues #701, #1033); it already joins the
      // adapter's reading of the end (issue #877). A program resumed past a
      // stop keeps the plain message: its breakpoints were not all missed.
      const targetRun = this.runOf(target);
      const ending = endingFor(target.ending, { tool: 'wait', borrowed: targetRun.attached }, target.exitCode);
      const ranPast = target.lastStop || targetRun.attached || target.ending?.first && target.ending.first.kind !== 'terminated' && !target.ending.firstExit
        ? undefined : buildRunToCompletionSummary(target, targetRun);
      const outputTail = ranPast ? ranPast.data.outputTail : exitOutputTail(target);
      return {
        success: true,
        state,
        data: {
          sessionId: target.id,
          ...ending,
          message: explained(ranPast?.summary ?? withOutputTailClause(ending.message, outputTail)),
          ...(outputTail ? { outputTail } : {}),
          ...(ranPast?.data ?? {}),
          ...(target.programEndExplanation ? { programEnd: target.programEndExplanation } : {}),
          ...stopDuringWait,
          ...tree()
        }
      };
    }
    this.ctx.logger.info(
      `[SessionManager waitForStop] Session ${sessionId} still ${state} after ${waitMs}ms (${settled.outcome}); answering with pending`
    );
    // What is armed now words the answer: with something armed, that it stays
    // armed; with nothing, no pause is promised. An entry stop is not part of
    // it — that belongs to the launch, which is behind a running program.
    const arming = describeLaunchArming(session, false);
    const run = this.runOf(session);
    const pendingClause = state === SessionState.RUNNING
      ? buildPendingAttachBreakpointClause(arming, run)
      : undefined;
    const noProgramTargetYetClause = buildAwaitingProgramTargetNote(state, run);
    const inFlightStep =
      state === SessionState.RUNNING && session.inFlightStep
        ? {
            kind: session.inFlightStep.kind,
            ageSeconds: Math.max(1, Math.round((Date.now() - session.inFlightStep.sentAt) / 1000))
          }
        : undefined;
    return {
      success: true,
      state,
      data: {
        sessionId: session.id,
        message: state === SessionState.UNKNOWN ? 'Wait pending, state unknown. Call wait_for_stop or pause_execution.' : explained(ErrorMessages.waitForStopPending(
          waitMs / 1000,
          state === SessionState.INITIALIZING ? 'initializing' : 'running',
          {
            ...(arming.armed ? { armedSummary: arming.summary } : {}),
            ...(arming.loggingSummary ? { loggingSummary: arming.loggingSummary } : {}),
            ...(debuggerOffWhy(session) ? { debuggerOffWhy: debuggerOffWhy(session) } : {}),
            ...(inFlightStep ? { inFlightStep } : {}),
            attachBreakpointClause: pendingClause,
            ...(noProgramTargetYetClause ? { noProgramTargetYetClause } : {}),
            noUncaughtStop: arming.noUncaughtStop
          }
        )),
        pending: true,
        ...tree()
      }
    };
  }

  /**
   * Read the starting stack before sending a step (issues #678, #879, #1180):
   * one unfiltered `stackTrace` call, bounded to a fraction of `stepGraceMs` so
   * a wedged adapter never stalls the step for 30s. A failed, empty, or late
   * read returns `undefined` and never blocks the step itself.
   */
  private async readStepOrigin(
    session: ManagedSession,
    sessionId: string,
    threadId: number,
    reader: BoundStopReader
  ): Promise<StepOrigin | undefined> {
    const boundMs = Math.max(1, Math.floor(this.ctx.tunables.stepGraceMs / 5));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), boundMs);
    });
    try {
      const detailed = await Promise.race([
        this.ctx.getStackTraceDetailed(sessionId, threadId, true, { ensureStackReady: false, reader }),
        late
      ]);
      if (!detailed) {
        this.ctx.logger.debug(`[SM step ${sessionId}] Origin stack read exceeded ${boundMs}ms; stepping without it`);
        return undefined;
      }
      const policy = this.ctx.selectPolicy(session.language);
      return reader.ready('inspection')
        ? captureStepOrigin(detailed.frames, policy, threadId, reader.stop.reason) : undefined;
    } catch (error) {
      this.ctx.logger.debug(`[SM step ${sessionId}] Could not read the origin stack before stepping:`, error);
      return undefined;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * For an adapter that stops once per token position (issues #879, #1190):
   * send the step again while it stopped, as a plain step, on the origin's
   * file and line at the origin's frame depth, up to MAX_SAME_LINE_STEPS.
   * Rewords the final answer according to why the repeat loop exited so an
   * ended session, a caller-frame return on the same line, or a location-less
   * stop never claims the line changed.
   */
  private async repeatWhileOnOriginLine(
    session: ManagedSession,
    sessionId: string,
    stepOptions: StepOperationOptions,
    origin: StepOrigin,
    first: DebugResult<StepResultData>
  ): Promise<DebugResult<StepResultData>> {
    const originTop = origin.rawTop!;
    let result = first;
    let steps = 1;
    let stoppedInCallerOnSameLine = false;
    let rereadFailedOnSameLine = false;
    for (;;) {
      const data = result.data;
      const onOriginLine =
        result.success &&
        session.state === SessionState.PAUSED &&
        data !== undefined &&
        !data.pending &&
        data.stopReason === undefined &&
        data.location !== undefined &&
        isSameLine(originTop, data.location);
      if (!onOriginLine) {
        break;
      }
      if (steps >= MAX_SAME_LINE_STEPS) {
        return {
          ...result,
          data: { ...data!, message: ErrorMessages.stepRepeatedOnSameLine(stepOptions.successMessage, steps, { stillOnLine: true }) }
        };
      }
      // The thread the caller stepped, not whichever thread is current now:
      // another isolate stopping meanwhile must not be stepped in its place.
      const threadId = stepOptions.threadId;
      if (!session.proxyManager?.isRunning()) {
        rereadFailedOnSameLine = true;
        break;
      }
      const reader = bindStop(this.ctx, sessionId, session);
      const order = stopOrder(session.proxyManager);
      if (!order.ownsLanding(stepOptions.stepOwner, reader?.seq)) break;
      const here = reader && await this.readStepOrigin(session, sessionId, threadId, reader);
      // Re-check after the read, as the step preamble does: a continue or
      // another step may have resumed the thread meanwhile.
      if (session.state !== SessionState.PAUSED) {
        break;
      }
      if (!here || !reader?.current() || !order.ownsLanding(stepOptions.stepOwner, reader.seq)) {
        rereadFailedOnSameLine = true;
        break;
      }
      if (here.rawDepth !== origin.rawDepth) {
        stoppedInCallerOnSameLine = here.rawDepth < origin.rawDepth;
        break;
      }
      this.ctx.logger.info(
        `[SM ${stepOptions.logTag} ${sessionId}] Still on ${originTop.file}:${originTop.line} after step ${steps}; stepping again (the adapter stops per token position)`
      );
      // Keep the current pause location for refusal diagnostics (#1179), while
      // suppressing `backAtOrigin` because execution moved within the line (#879).
      const repeatOptions: StepOperationOptions = {
        ...stepOptions,
        stepOrigin: here,
        origin: data.location,
        suppressBackAtOrigin: true
      };
      result = await this.executeStep(session, sessionId, repeatOptions);
      steps += 1;
    }
    const last = result.data;
    if (steps > 1 && result.success && last !== undefined && !last.pending && last.stopReason === undefined) {
      if (isTerminalSessionState(session.state) || session.state !== SessionState.PAUSED) {
        return {
          ...result,
          data: { ...last, message: ErrorMessages.stepRepeatedThenEnded(last.message, steps) }
        };
      }
      if (last.location !== undefined && !isSameLine(originTop, last.location)) {
        return {
          ...result,
          data: { ...last, message: ErrorMessages.stepRepeatedOnSameLine(stepOptions.successMessage, steps) }
        };
      }
      if (stoppedInCallerOnSameLine) {
        return {
          ...result,
          data: {
            ...last,
            message: ErrorMessages.stepRepeatedOnSameLine(stepOptions.successMessage, steps, { callerOnSameLine: true })
          }
        };
      }
      if (last.location === undefined || rereadFailedOnSameLine || isSameLine(originTop, last.location)) {
        return {
          ...result,
          data: {
            ...last,
            message: ErrorMessages.stepRepeatedOnSameLine(stepOptions.successMessage, steps, { locationUnknown: true })
          }
        };
      }
    }
    return result;
  }

  /**
   * The run this session belongs to (issue #1214): its tree's launch or
   * attach. A child was adopted, not launched; what was asked for at the
   * launch is its root's.
   */
  private runOf(session: ManagedSession): RunFacts {
    return runFactsOf(session, (sessionId) => this.ctx.getSession(sessionId));
  }

  /**
   * The adapter policy's explanation for an engine step filter that skips
   * callees during `step_into` (issues #1184, #1328), or `undefined`. Calling
   * this helper never marks the hint delivered: delivery is recorded on
   * `session.run` only when a returned stop answer actually carries the hint.
   */
  private describeStepInFilter(session: ManagedSession, sessionId: string): string | undefined {
    const policy = this.ctx.selectPolicy(session.language);
    if (!policy.describeStepInFilter) {
      return undefined;
    }
    try {
      const run = this.runOf(session);
      const launch = run.request
        ? {
            dapLaunchArgs: { ...this.ctx.defaultDapLaunchArgs, ...(run.request.dapLaunchArgs ?? {}) },
            adapterLaunchConfig: run.request.adapterLaunchConfig
          }
        : undefined;
      return policy.describeStepInFilter({
        attachMode: run.attached,
        launch
      }) || undefined;
    } catch (error) {
      this.ctx.logger.debug(`[SM stepInto ${sessionId}] Step-in filter explanation failed:`, error);
      return undefined;
    }
  }

  /**
   * Withhold a `describeStepInFilter` hint once it has already been delivered
   * in this run (`session.run.deliveredStepFilterHints`, issue #1328).
   */
  private undeliveredStepFilterHint(
    session: Pick<ManagedSession, 'run'>,
    hint: string | undefined
  ): string | undefined {
    return hint && !session.run.deliveredStepFilterHints?.has(hint) ? hint : undefined;
  }

  /**
   * The adapter policy's explanation for a pause or step that may never stop
   * (issue #678), or undefined when it has none. A throwing hook only costs
   * the explanation.
   */
  private describePendingStop(
    session: ManagedSession,
    sessionId: string,
    operation: 'pause' | 'step',
    fromFrame?: StackFrame,
    record?: StepperRecord
  ): string | undefined {
    const policy = this.ctx.selectPolicy(session.language);
    if (!policy.describePendingStop) {
      return undefined;
    }
    try {
      // The launcher's merge order: defaults under the caller's dapLaunchArgs,
      // adapterLaunchConfig on top (proxy-launcher.ts). lastLaunch records the
      // caller's input only, so the defaults layer is re-applied here.
      const run = this.runOf(session);
      const launch = run.request
        ? {
            dapLaunchArgs: { ...this.ctx.defaultDapLaunchArgs, ...(run.request.dapLaunchArgs ?? {}) },
            adapterLaunchConfig: run.request.adapterLaunchConfig
          }
        : undefined;
      // What the latest record says, and only that one: a walk that ended
      // is not walking, and a walk followed by a resume left the stack.
      const stepLimit = (record?.body as { stepLimit?: unknown } | undefined)?.stepLimit;
      return policy.describePendingStop({
        operation,
        attachMode: run.attached,
        launch,
        ...(fromFrame ? { fromFrame } : {}),
        ...(record?.event === PROXY_STEP_LEFT_STACK_EVENT ? { stepLeftStack: true } : {}),
        ...(record?.event === PROXY_STEP_WALK_STARTED_EVENT
          ? { stepWalking: typeof stepLimit === 'number' ? { stepLimit } : {} }
          : {})
      }) || undefined;
    } catch (error) {
      this.ctx.logger.debug(`[SM ${operation} ${sessionId}] Pending-stop explanation failed:`, error);
      return undefined;
    }
  }

}
