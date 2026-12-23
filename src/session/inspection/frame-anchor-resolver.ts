/**
 * Resolve the inspection anchor shared by stack, locals, and evaluation.
 *
 * The resolver owns thread selection, bounded stack readiness, adoption, and
 * language-policy filtering. Callers consume the same `StackTraceResult`
 * instead of independently asking the adapter for whichever frame happens to
 * be current at that instant. Which thread a stop is anchored on is the one
 * verdict it shares with the attach controller (`selectStopAnchor`, issue
 * #904); the resolver decides when to ask and what to do with the answer.
 */
import {
  deadline,
  SessionState,
  type AdapterPolicy,
  type Deadline,
  type DebugLanguage,
  type ILogger,
  type StackFrame
} from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import path from 'path';
import { bindInspection, type BoundStopReader, type StopReadPort } from './bound-stop-reader.js';
import type { ManagedSession } from '../session-store.js';
import { debuggerOffWhy } from '../debugger-off.js';
import { isDapRequestTimeout } from '../dap-request-helpers.js';
import { DapRequestFailure, DapResponseError } from '../../proxy/dap-response-error.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import {
  isProgramNeutralStopReason,
  policyUserFrames,
  programFrames,
  selectStopAnchor,
  toStackFrame,
  USER_DIRECTED_STOP_REASONS,
  type StopAnchorVerdict
} from './stop-anchor.js';

/** The frame fields a tool response names when it says which frame answered. */
export type FrameSummary = Pick<StackFrame, 'name' | 'file' | 'line' | 'unwound' | 'unresolvedSource'>;

export function frameSummary(frame: StackFrame): FrameSummary {
  // `unwound` rides along (issue #1143): an answer that names a frame the
  // exception has left says so wherever it names it. So does
  // `unresolvedSource` (issue #1131): a `file` that is a label, not a path,
  // is one wherever it is named, not only in get_stack_trace.
  return {
    name: frame.name,
    file: frame.file,
    line: frame.line,
    ...(frame.unwound ? { unwound: true as const } : {}),
    ...(frame.unresolvedSource ? { unresolvedSource: true as const } : {})
  };
}

/** The adapter's frames as the server's, in the shape the policy gives every stack (issue #1143). */
function framesOf(rawFrames: DebugProtocol.StackFrame[], policy: Pick<AdapterPolicy, 'normalizeStackFrames'>): StackFrame[] {
  const frames = rawFrames.map(toStackFrame);
  return policy.normalizeStackFrames ? policy.normalizeStackFrames(frames) : frames;
}

/**
 * Whether a read in the readiness window failed because the window ended:
 * the window's Deadline refused or abandoned it (by class), or the worker's
 * own timeout fired, which it was given the window's remaining time for and
 * which arrives once the window has passed. That timeout crosses the IPC
 * boundary with no DAP response, so its wording is all that names it; an
 * adapter's refusal comes as a DapResponseError and is never the window's.
 */
function endedByTheWindow(error: unknown, readiness: Deadline): boolean {
  if (error instanceof DapResponseError) {
    return false;
  }
  return readiness.expired && isDapRequestTimeout(error);
}

/**
 * The sentence for a stack whose top frames the exception has already left
 * (issue #1143): where it was raised, and where execution is paused.
 */
function describeUnwoundFrames(frames: StackFrame[]): string | undefined {
  if (!frames[0]?.unwound) {
    return undefined;
  }
  const live = frames.find((frame) => !frame.unwound);
  return ErrorMessages.exceptionRaisedInUnwoundFrame(
    frames[0].name,
    live ? { name: live.name, where: `${live.file.split(/[\\/]/).pop() ?? live.file}:${live.line}` } : undefined
  );
}

/**
 * The stopped thread's raw frame 0 when the policy classifies it internal
 * while other frames survive the filter (issue #672).
 */
export interface PausedFrameDisclosure {
  frame: StackFrame;
  /**
   * True when it was kept as `frames[0]`; false when it stays hidden and
   * `frames[0]` is the first visible frame instead.
   */
  kept: boolean;
}

export interface StackTraceResult {
  /** Internal record paired with the implicit stack. Null suppresses the handler's earlier record. */
  stopAtRead?: import('./arrival.js').PublishedStop | null;
  changedState?: SessionState;
  frames: StackFrame[];
  /** Thread whose stack is represented by `frames` (or was queried when empty). */
  threadId?: number;
  totalFrameCount: number;
  hiddenFrameCount: number;
  allFramesInternal: boolean;
  /**
   * True when no frame of the resolved stack is program code (issue #904):
   * none is both one the policy calls the program's and one that names a
   * source (`programFrames`, issue #1131). The stop landed where nothing can
   * be opened at a line — a pause between event-loop dispatches, a runtime
   * thread no sibling could replace, a language's start-up shim after a step
   * out of `main`. Read off the per-frame classifier, so it holds for a
   * policy whose filter hands the whole stack back when nothing survives
   * (Java), where `allFramesInternal` stays false. Present only when true.
   */
  noProgramFrame?: boolean;
  /**
   * Present with `noProgramFrame` when some frame is NOT one the policy
   * calls internal: it is counted out because it has no source (issue
   * #1131). The sentence then says so instead of calling every frame
   * runtime — it may be the caller's own code built without debug info.
   */
  sourcelessFrames?: true;
  /**
   * Present when the frame the debuggee is actually paused in was filtered
   * as internal while ancestors survived (issue #672) — see the keep/hide rule
   * in `resolve`. `pausedFrameNote` states the fact neutrally; each consumer
   * appends the advice that fits its own parameters.
   */
  pausedFrame?: PausedFrameDisclosure;
  pausedFrameNote?: string;
  /** Explanation for an empty result or an adopted sibling thread. */
  note?: string;
}

/**
 * A kept frame whose `file` is a relative label rather than an openable path
 * (the JDI bridge synthesizes `java/io/PrintStream.java` for a class off the
 * sourcePath) gets the same `unresolvedSource` flag the source-map case
 * carries, so nobody feeds it to get_source_context. Placeholders (`<…>`) are
 * self-describing and left alone.
 */
function withUnresolvedLabel(frame: StackFrame): StackFrame {
  if (frame.unresolvedSource || frame.file.startsWith('<') || path.isAbsolute(frame.file)) {
    return frame;
  }
  return { ...frame, unresolvedSource: true };
}

/** One unwind's own timeout during a sibling scan: a thread that cannot be unwound must not cost the window. */
const SIBLING_UNWIND_TIMEOUT_MS = 3_000;

export interface FrameAnchorTunables {
  readonly pausedStackReadyTimeoutMs: number;
  readonly pausedStackReadyIntervalMs: number;
}

export interface FrameAnchorContext {
  readonly logger: ILogger;
  readonly tunables: FrameAnchorTunables;
  getSession(sessionId: string): ManagedSession;
  selectPolicy(language: string | DebugLanguage): AdapterPolicy;
}

export interface ResolveFrameAnchorOptions {
  reader: BoundStopReader;
  /**
   * The caller's permission to re-anchor, passed by the implicit reads
   * (the server facade's default stack, locals, evaluate) and never with
   * a caller's explicit threadId: an empty stack gets the bounded
   * readiness retry and may switch to a sibling with frames, and a
   * `pause` reported on a thread with no program frame may switch to the
   * first sibling whose stack reaches the program (issue #898).
   */
  ensureStackReady?: boolean;
}

function emptyResult(note?: string, threadId?: number): StackTraceResult {
  return {
    frames: [],
    totalFrameCount: 0,
    hiddenFrameCount: 0,
    allFramesInternal: false,
    ...(typeof threadId === 'number' ? { threadId } : {}),
    ...(note ? { note } : {})
  };
}

type StopRecord = NonNullable<ManagedSession['lastStop']>;

interface SiblingStack {
  threadId: number;
  threadName?: string;
  frames: DebugProtocol.StackFrame[];
}

function threadLabel(id: number, threads: DebugProtocol.Thread[] | undefined): string {
  const name = threads?.find((thread) => thread?.id === id)?.name;
  return name ? `${id} (${name})` : String(id);
}

class MalformedStackResponse extends Error {}

export class FrameAnchorResolver {
  /**
   * On successful publication, commit the first implicit scan's verdict
   * unless it was negative after a refusal or malformed reply, with no
   * timeout or budget exhaustion. In that case record one retry instead.
   * The next published scan commits any result, even another refusal.
   * Failed publication consumes nothing. Each new stop has its own key.
   */
  private readonly verdicts = new WeakMap<StopRecord, 'retry' | {
    verdict: StopAnchorVerdict;
    threads: DebugProtocol.Thread[];
  }>();

  constructor(private readonly ctx: FrameAnchorContext) {}

  resolve(sessionId: string, threadId: number | undefined, includeInternals: boolean, opts: ResolveFrameAnchorOptions) {
    return this.resolveStack(sessionId, threadId, includeInternals, opts);
  }

  // Direct data API calls have no enclosing answer. Own both bind and finalize.
  resolveDirect(sessionId: string, threadId?: number, includeInternals = false, ensureStackReady?: boolean) {
    return this.resolveStack(sessionId, threadId, includeInternals, { ensureStackReady });
  }

  private async resolveStack(
    sessionId: string,
    threadId: number | undefined,
    includeInternals: boolean,
    opts: Partial<ResolveFrameAnchorOptions>
  ): Promise<StackTraceResult> {
    const session = this.ctx.getSession(sessionId);
    const currentThreadId = session.proxyManager?.getCurrentThreadId();
    this.ctx.logger.info(
      `[FrameAnchor ${sessionId}] Requested threadId=${threadId}, currentThreadId=${currentThreadId}, state=${session.state}, includeInternals=${includeInternals}`
    );

    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      opts.reader?.skip();
      this.ctx.logger.warn(`[FrameAnchor ${sessionId}] No active proxy.`);
      return emptyResult('No active debug process for this session.', threadId);
    }
    if (session.state !== SessionState.PAUSED) {
      opts.reader?.skip();
      this.ctx.logger.warn(`[FrameAnchor ${sessionId}] Session not paused: ${session.state}.`);
      // With the why, when the launch runs with the debugger off (issue #749).
      return emptyResult(ErrorMessages.stackTraceNotPaused(session.state, debuggerOffWhy(session)), threadId);
    }

    const effectiveThreadId = threadId ?? currentThreadId;
    if (typeof effectiveThreadId !== 'number') {
      opts.reader?.skip();
      this.ctx.logger.warn(`[FrameAnchor ${sessionId}] No effective thread ID to use.`);
      // With its own next step: get_local_variables adds none to a stack
      // read that has spoken (issue #1132).
      return emptyResult(
        'No stopped thread is known for this session. Name one: get_stack_trace with a threadId from list_threads reads that thread\'s stack.'
      );
    }
    // The stop this stack belongs to. A new stop landing while the stack is
    // in flight makes the frames stale; the paused-frame rule below and every
    // adoption only apply when the stop they reason about is still current.
    if (!opts.reader) {
      const reader = bindInspection(this.ctx, session);
      if (!reader) return emptyResult('The current stop could not be verified.', threadId);
      try {
        const result = await this.resolve(sessionId, threadId, includeInternals, { ...opts, reader });
        if (reader.finalize('inspection') || (reader.current() && !result.frames.length)) return result;
      } catch (error) {
        if (reader.current() || reader.loss) throw error;
      }
      return emptyResult(reader.loss?.note ?? (session.state === SessionState.PAUSED
        ? 'The stack could not be read consistently. Call get_stack_trace again.'
        : ErrorMessages.stackTraceNotPaused(session.state, debuggerOffWhy(session))));
    }
    const stopAtGate = opts.reader.stop;
    const proxyManager = opts.reader;
    const policy = this.ctx.selectPolicy(session.language);
    try {
      let rawFrames = await this.requestRawStackFrames(sessionId, proxyManager, effectiveThreadId);
      let note: string | undefined;
      let resultThreadId = effectiveThreadId;

      if (rawFrames.length === 0 && opts.ensureStackReady) {
        const ready = await this.waitForReadyStack(
          sessionId,
          session,
          proxyManager,
          effectiveThreadId,
          stopAtGate,
          policy
        );
        rawFrames = ready.frames;
        note = ready.note;
        resultThreadId = ready.threadId;
      } else if (rawFrames.length === 0 && typeof threadId === 'number') {
        note = await this.describeFramelessThread(sessionId, proxyManager, threadId, policy, stopAtGate?.reason);
      } else if (
        rawFrames.length > 0 &&
        opts.ensureStackReady &&
        isProgramNeutralStopReason(stopAtGate?.reason) &&
        this.isStoppedThread(stopAtGate, currentThreadId, effectiveThreadId) &&
        programFrames(rawFrames.map(toStackFrame), policy).length === 0
      ) {
        // A pause reported on a thread whose stack has no program frame (the
        // break-in thread Windows injects, issue #898; frames the debugger
        // has no source for, issue #1131) says nothing about where the
        // program is; a sibling in the program's code does. Only a
        // program-neutral stop may move: a breakpoint, step, exception or
        // entry stop belongs to the thread it was reported on. Only an
        // implicit read may move, and `ensureStackReady` is what the implicit
        // reads pass (the server facade names the current thread when it
        // passes it; a caller's explicit threadId comes without the option).
        const adopted = await this.adoptProgramThread(
          sessionId,
          session,
          proxyManager,
          effectiveThreadId,
          rawFrames,
          stopAtGate,
          policy
        );
        if (adopted) {
          rawFrames = adopted.frames;
          resultThreadId = adopted.threadId;
          note = adopted.note;
        }
      }

      let frames: StackFrame[] = framesOf(rawFrames, policy);
      const totalFrameCount = frames.length;
      let allFramesInternal = false;
      let pausedFrame: PausedFrameDisclosure | undefined;
      let pausedFrameNote: string | undefined;
      if (policy.filterStackFrames) {
        const filtered = policy.filterStackFrames(frames, includeInternals);
        const rawTop = frames[0];
        if (filtered.length === 0 && frames.length > 0) {
          allFramesInternal = true;
          frames = [rawTop];
        } else if (
          filtered.length > 0 &&
          filtered[0].id !== rawTop.id &&
          session.lastStop === stopAtGate &&
          this.isStoppedThread(stopAtGate, currentThreadId, resultThreadId)
        ) {
          // The paused frame itself was filtered out while ancestors survived
          // (issue #672). Only the stopped thread's top frame is "where the
          // debuggee paused": a sibling thread parked in runtime code is
          // simply filtered as before.
          const visible = filtered[0];
          const hiddenAbove = frames.slice(1, frames.indexOf(visible));
          const crossesAsyncBoundary =
            policy.isAsyncBoundaryFrame !== undefined &&
            hiddenAbove.some((frame) => policy.isAsyncBoundaryFrame!(frame));
          const where = `'${rawTop.name}' (${rawTop.file}:${rawTop.line})`;
          if (USER_DIRECTED_STOP_REASONS.has(stopAtGate?.reason ?? '') || crossesAsyncBoundary) {
            const kept = withUnresolvedLabel(rawTop);
            frames = [kept, ...filtered];
            pausedFrame = { frame: kept, kept: true };
            pausedFrameNote =
              `Paused inside an internal frame ${where}; kept as frame 0 so locals and evaluate ` +
              `anchor on the actual stop location.`;
          } else {
            frames = filtered;
            pausedFrame = { frame: rawTop, kept: false };
            pausedFrameNote =
              `Paused inside an internal frame ${where}, hidden by default; inspection anchors on ` +
              `'${visible.name}' (${visible.file}:${visible.line}).`;
          }
        } else {
          frames = filtered;
        }
      }
      // The filter above removes only frames the policy calls internal, and
      // those are never program frames, so the verdict on what is shown is
      // the verdict on the whole stack.
      const noProgramFrame = frames.length > 0 && programFrames(frames, policy).length === 0;
      const sourcelessFrames = noProgramFrame && policyUserFrames(frames, policy).length > 0;

      // An implicit read answered from a thread other than the one the stop
      // named — the attach controller or an earlier resolve moved the anchor
      // there — says so, so the stop's thread in list_threads is not a
      // puzzle. Never on an explicit threadId (read without the readiness
      // option): the caller chose it.
      if (
        !note &&
        opts.ensureStackReady &&
        typeof stopAtGate?.threadId === 'number' &&
        resultThreadId !== stopAtGate.threadId &&
        session.lastStop === stopAtGate
      ) {
        note = `The stop was reported on thread ${stopAtGate.threadId}; inspection is anchored on thread ${resultThreadId}.`;
      }

      // Where the exception was raised is not where execution is paused
      // (issue #1143): say both, beside whatever else the read has to say.
      const unwoundNote = describeUnwoundFrames(frames);
      if (unwoundNote) {
        note = note ? `${note} ${unwoundNote}` : unwoundNote;
      }

      this.ctx.logger.info(
        `[FrameAnchor ${sessionId}] Resolved ${frames.length}/${totalFrameCount} frame(s) on thread ${resultThreadId}`
      );
      return {
        frames,
        threadId: resultThreadId,
        totalFrameCount,
        hiddenFrameCount: totalFrameCount - frames.length,
        allFramesInternal,
        ...(noProgramFrame ? { noProgramFrame } : {}),
        ...(sourcelessFrames ? { sourcelessFrames: true as const } : {}),
        ...(pausedFrame ? { pausedFrame, pausedFrameNote } : {}),
        ...(note ? { note } : {})
      };
    } catch (error) {
      this.ctx.logger.error(`[FrameAnchor ${sessionId}] Error getting stack trace:`, error);
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Whether the resolved stack belongs to the thread the stop event named.
   * When the stop carried no thread id, "the stopped thread" is the thread
   * that was current when this resolve began — the same answer whether the
   * caller named it explicitly (get_stack_trace does) or resolved implicitly
   * (locals and evaluate do), so the consumers agree on frame 0. A readiness
   * adoption of a sibling within this call is not it.
   */
  private isStoppedThread(
    stop: ManagedSession['lastStop'],
    currentThreadId: number | null | undefined,
    resultThreadId: number
  ): boolean {
    const stoppedThreadId = stop?.threadId;
    if (typeof stoppedThreadId === 'number') {
      return resultThreadId === stoppedThreadId;
    }
    return typeof currentThreadId === 'number' && resultThreadId === currentThreadId;
  }

  private async requestRawStackFrames(
    sessionId: string,
    proxyManager: StopReadPort,
    threadId: number,
    opts?: { timeoutMs?: number; within?: Deadline; probe?: true }
  ): Promise<DebugProtocol.StackFrame[]> {
    this.ctx.logger.info(`[FrameAnchor ${sessionId}] Sending DAP stackTrace for thread ${threadId}.`);
    const within = opts?.within;
    const probe = opts?.probe ? { probe: true as const } : {};
    // Two arguments when no timeout is asked for: the plain read is what
    // every consumer and test of the resolver has always seen.
    const response = within
      // Inside the readiness window: the request is the window's,
      // so it is answered by the window's backstop even from a proxy that
      // ignores the deadline it is handed.
      ? await within.request((remainingMs) => proxyManager.sendDapRequest<DebugProtocol.StackTraceResponse>(
        'stackTrace',
        { threadId },
        {
          timeoutMs: Math.min(opts?.timeoutMs ?? remainingMs, remainingMs), deadline: within, ...probe,
          endedByWindow: error => endedByTheWindow(error, within)
        }
      ))
      : typeof opts?.timeoutMs === 'number' || opts?.probe
        ? await proxyManager.sendDapRequest<DebugProtocol.StackTraceResponse>(
          'stackTrace',
          { threadId },
          { ...(typeof opts?.timeoutMs === 'number' && { timeoutMs: opts.timeoutMs }), ...probe }
        )
        : await proxyManager.sendDapRequest<DebugProtocol.StackTraceResponse>('stackTrace', { threadId });
    if (response?.success === false) {
      throw new DapResponseError(response);
    }
    if (!Array.isArray(response?.body?.stackFrames)) {
      this.ctx.logger.warn(
        `[FrameAnchor ${sessionId}] No stackFrames in response body. Response:`,
        response
      );
      throw new MalformedStackResponse(`DAP 'stackTrace' response did not include stack frames`);
    }
    return response.body.stackFrames;
  }

  private async waitForReadyStack(
    sessionId: string,
    session: Pick<ManagedSession, 'state' | 'lastStop'>,
    proxyManager: StopReadPort,
    threadId: number,
    stopAtGate: ManagedSession['lastStop'],
    policy: AdapterPolicy
  ): Promise<{ frames: DebugProtocol.StackFrame[]; threadId: number; note?: string }> {
    const { pausedStackReadyTimeoutMs, pausedStackReadyIntervalMs } = this.ctx.tunables;
    // What an empty paused stack means under this adapter (issue #1132). Where
    // the policy says no frame will appear there is nothing to wait for: one
    // look at the sibling threads, then the policy's sentence.
    //
    // The policy's reading is for a pause, the stop it was measured on. Any
    // other stop with an empty stack (a Dart isolate held at its start under
    // --pause_isolates_on_start reports an entry stop with no frames) is not
    // "idle between events": it keeps the wait and the generic sentence, as
    // it had before the policy could speak.
    //
    // The scan has the whole window, since it returns as soon as the threads
    // have answered, but each unwind only one poll interval: a sibling that
    // neither answers nor refuses must not turn the answer that skips the
    // wait into one that takes the wait, on every read of the stop.
    const empty = isProgramNeutralStopReason(stopAtGate?.reason) ? policy.describeEmptyPausedStack?.() : undefined;
    if (empty?.framesWillNotAppear) {
      const sibling = await this.scanSiblings(
        sessionId,
        proxyManager,
        threadId,
        policy,
        pausedStackReadyTimeoutMs,
        undefined,
        pausedStackReadyIntervalMs
      );
      if (sibling) {
        return this.adoptFramedSibling(sessionId, session, proxyManager, threadId, stopAtGate, sibling);
      }
      this.ctx.logger.info(`[FrameAnchor ${sessionId}] Thread ${threadId} is paused with no frames: ${empty.note}`);
      return { frames: [], threadId, note: empty.note };
    }
    // The window is a Deadline: each poll interval ends at the
    // window, every request in it is given what remains of it (and is
    // answered by the window's backstop, the window plus PARENT_GRACE_MS, if
    // the proxy never answers), and no read or scan starts once it has
    // closed. So the sentence below that names the window is true.
    const readiness = deadline(pausedStackReadyTimeoutMs, { label: `paused stack readiness for session ${sessionId}` });
    try {
      for (;;) {
        const slept = await readiness.sleep(pausedStackReadyIntervalMs);
        // Checked after every interval, the last one too: a session that
        // resumed while it ran is answered as such.
        if (session.state !== SessionState.PAUSED) {
          return {
            frames: [],
            threadId,
            note: 'The session left the paused state while waiting for the stack; it is no longer paused.'
          };
        }
        if (slept === 'expired') {
          break;
        }
        let frames: DebugProtocol.StackFrame[];
        try {
          frames = await this.requestRawStackFrames(sessionId, proxyManager, threadId, { within: readiness });
        } catch (error) {
          // A read the window cut off is the window's answer, not a failure;
          // any other failure (the adapter's refusal, the proxy exiting, a
          // shutdown) is the answer, as it always was.
          if (endedByTheWindow(error, readiness)) {
            break;
          }
          throw error;
        }
        if (frames.length > 0) {
          // The stopped thread's own stack, answered inside the grace at the
          // latest: it changes nothing but the answer, so it wins.
          return { frames, threadId };
        }
        if (readiness.expired) {
          break;
        }
        const scanned = await this.scanSiblings(
          sessionId,
          proxyManager,
          threadId,
          policy,
          readiness.remaining(),
          undefined,
          undefined,
          readiness
        );
        // Adopting a sibling moves the session's inspection anchor, which
        // outlives this read: never after the window the answer states.
        if (readiness.expired) {
          break;
        }
        if (scanned) {
          return this.adoptFramedSibling(sessionId, session, proxyManager, threadId, stopAtGate, scanned);
        }
      }
    } finally {
      readiness.dispose();
    }
    if (empty) {
      // The policy's own reading, after the wait it did not rule out.
      this.ctx.logger.info(
        `[FrameAnchor ${sessionId}] Thread ${threadId} is paused with no frames after ${readiness.budgetMs}ms: ${empty.note}`
      );
      return { frames: [], threadId, note: empty.note };
    }
    this.ctx.logger.warn(
      `[FrameAnchor ${sessionId}] Stack stayed empty for ${readiness.budgetMs}ms on thread ${threadId}.`
    );
    return {
      frames: [],
      threadId,
      note: `The stopped thread reported no stack frames within ${readiness.budgetMs}ms; the target may be paused in native code. Try get_stack_trace with a threadId from list_threads, or continue_execution followed by pause_execution to re-anchor the session on a reportable thread.`
    };
  }

  /** Anchor the session on a sibling thread that has frames, unless the stop changed while it was being found. */
  private adoptFramedSibling(
    sessionId: string,
    session: Pick<ManagedSession, 'state' | 'lastStop'>,
    proxyManager: StopReadPort,
    threadId: number,
    stopAtGate: ManagedSession['lastStop'],
    scanned: { threadId: number; frames: DebugProtocol.StackFrame[] }
  ): { frames: DebugProtocol.StackFrame[]; threadId: number; note: string } {
    // A stop that landed during the scan has re-anchored the session
    // itself; adopting now would clobber it with a stale verdict.
    if (session.lastStop !== stopAtGate || session.state !== SessionState.PAUSED) {
      this.ctx.logger.info(
        `[FrameAnchor ${sessionId}] The stop changed while scanning for a framed thread; not adopting thread ${scanned.threadId}.`
      );
      return {
        frames: [],
        threadId,
        note: 'A new stop landed while the stack was being read; ask again.'
      };
    }
    proxyManager.setCurrentThreadId(scanned.threadId);
    this.ctx.logger.info(
      `[FrameAnchor ${sessionId}] Thread ${threadId} stayed frameless; adopted thread ${scanned.threadId}.`
    );
    return {
      frames: scanned.frames,
      threadId: scanned.threadId,
      note: `The stopped thread ${threadId} reported no stack frames; switched to thread ${scanned.threadId}, which has one.`
    };
  }

  /**
   * The thread to show for a program-neutral stop reported on a thread whose
   * stack is all runtime (issue #898): the first sibling whose stack reaches
   * the program, by the shared verdict, within the readiness window. A
   * persistent refusal costs at most two published scans per stop, each with
   * one threads request plus one stackTrace per sibling up to the budget.
   * Returns undefined if the stop changed or no different thread reached
   * the program.
   */
  private async adoptProgramThread(
    sessionId: string,
    session: Pick<ManagedSession, 'state' | 'lastStop'>,
    proxyManager: StopReadPort,
    stoppedThreadId: number,
    stoppedFrames: DebugProtocol.StackFrame[],
    stopAtGate: ManagedSession['lastStop'],
    policy: AdapterPolicy
  ): Promise<{ frames: DebugProtocol.StackFrame[]; threadId: number; note: string } | undefined> {
    const cached = stopAtGate ? this.verdicts.get(stopAtGate) : undefined;
    const remembered = cached === 'retry' ? undefined : cached;
    const { verdict, threads, retryNegative } = remembered ? { ...remembered, retryNegative: false } : await this.verdictFor(
      sessionId,
      proxyManager,
      stoppedThreadId,
      stoppedFrames,
      policy,
      this.ctx.tunables.pausedStackReadyTimeoutMs
    );
    const programThreadId = verdict.programThreadId;
    if (!remembered && stopAtGate) {
      proxyManager.defer(() => {
        // Count in publication order, even if two readers started together.
        const current = this.verdicts.get(stopAtGate);
        if (current && current !== 'retry') return;
        const retry = !current && programThreadId === undefined && retryNegative;
        this.verdicts.set(stopAtGate, retry ? 'retry' : { verdict, threads });
      });
    }
    if (programThreadId === undefined || programThreadId === stoppedThreadId) {
      return undefined;
    }
    const frames = verdict.stacks.get(programThreadId) ?? [];
    if (frames.length === 0) {
      return undefined;
    }
    if (session.lastStop !== stopAtGate || session.state !== SessionState.PAUSED) {
      this.ctx.logger.info(
        `[FrameAnchor ${sessionId}] The stop changed while scanning for the program thread; not adopting thread ${programThreadId}.`
      );
      return undefined;
    }
    proxyManager.setCurrentThreadId(programThreadId);
    const reportedTop = toStackFrame(stoppedFrames[0]);
    const landing = programFrames(frames.map(toStackFrame), policy)[0] ?? toStackFrame(frames[0]);
    this.ctx.logger.info(
      `[FrameAnchor ${sessionId}] Stop on thread ${stoppedThreadId} has no program frame; adopted thread ${programThreadId} in '${landing.name}'.`
    );
    const count = stoppedFrames.length;
    // Left for being runtime, or for having no source (issue #1131): a frame
    // the policy keeps is not shown to be runtime, so the note does not say so.
    const sourceless = policyUserFrames(stoppedFrames.map(toStackFrame), policy).length > 0;
    const whatTheyAre = sourceless
      ? (count === 1 ? ' has no source' : 's are all internal/runtime or have no source')
      : `${count === 1 ? ' is' : 's are all'} internal/runtime`;
    return {
      frames,
      threadId: programThreadId,
      note:
        `The stop was reported on thread ${threadLabel(stoppedThreadId, threads)}, whose ${count} frame${whatTheyAre} ` +
        `(top: '${reportedTop.name}'); showing thread ${threadLabel(programThreadId, threads)}, ` +
        `which is in '${landing.name}' (${landing.file}:${landing.line}).`
    };
  }

  private async verdictFor(
    sessionId: string,
    proxyManager: StopReadPort,
    stoppedThreadId: number,
    stoppedFrames: DebugProtocol.StackFrame[],
    policy: AdapterPolicy,
    budgetMs: number,
    threads?: DebugProtocol.Thread[],
    unwindTimeoutMs: number = SIBLING_UNWIND_TIMEOUT_MS,
    within?: Deadline
  ): Promise<{ verdict: StopAnchorVerdict; threads: DebugProtocol.Thread[]; retryNegative: boolean }> {
    const result = threads ?? await this.listThreadsForScan(sessionId, proxyManager, within);
    let refused = result === null;
    let localFailure = false;
    const listed = result ?? [];
    const verdict = await selectStopAnchor({
      stoppedThreadId,
      stoppedFrames,
      threads: listed,
      policy,
      // Every listed thread, as the readiness scan always has (a .NET process
      // may list its one user thread twentieth); each unwind under its own
      // short timeout, all within the window the caller has left.
      bounds: { maxThreads: Number.POSITIVE_INFINITY, unwindTimeoutMs, budgetMs: Math.max(budgetMs, 0) },
      // A sibling the adapter refuses to unwind is skipped (selectStopAnchor),
      // so its refusal is a probe's answer, not a reason to drop the stack read.
      unwind: async (threadId, { timeoutMs }) => {
        try {
          return await this.requestRawStackFrames(sessionId, proxyManager, threadId, { timeoutMs, within, probe: true });
        } catch (error) {
          if (error instanceof DapResponseError || error instanceof MalformedStackResponse) refused = true;
          if (error instanceof DapRequestFailure) localFailure = true;
          throw error;
        }
      },
      log: (message) => this.ctx.logger.debug(`[FrameAnchor ${sessionId}] ${message}`)
    });
    return { verdict, threads: listed, retryNegative: refused && !localFailure && !verdict.budgetExhausted };
  }

  /**
   * For a stopped thread with no frames: the first sibling whose stack reaches
   * the program, else the first with any frames at all (issue #496 — any stack
   * beats none). Null when nothing has frames.
   */
  private async scanSiblings(
    sessionId: string,
    proxyManager: StopReadPort,
    excludeThreadId: number,
    policy: AdapterPolicy,
    budgetMs: number,
    threads?: DebugProtocol.Thread[],
    unwindTimeoutMs?: number,
    within?: Deadline
  ): Promise<SiblingStack | null> {
    const { verdict, threads: listed } = await this.verdictFor(
      sessionId,
      proxyManager,
      excludeThreadId,
      [],
      policy,
      budgetMs,
      threads,
      unwindTimeoutMs,
      within
    );
    const chosen = verdict.programThreadId ?? verdict.framedSiblingId;
    if (chosen === undefined || chosen === excludeThreadId) {
      return null;
    }
    const frames = verdict.stacks.get(chosen) ?? [];
    if (frames.length === 0) {
      return null;
    }
    return { threadId: chosen, threadName: listed.find((thread) => thread?.id === chosen)?.name, frames };
  }

  private async describeFramelessThread(
    sessionId: string,
    proxyManager: StopReadPort,
    threadId: number,
    policy: AdapterPolicy,
    stopReason: string | undefined
  ): Promise<string> {
    const threads = await this.listThreadsForScan(sessionId, proxyManager) ?? [];
    const label = (id: number, name?: string): string => name ? `${id} (${name})` : String(id);
    const requested = label(threadId, threads.find((thread) => thread?.id === threadId)?.name);
    const alternative = await this.scanSiblings(
      sessionId,
      proxyManager,
      threadId,
      policy,
      this.ctx.tunables.pausedStackReadyTimeoutMs,
      threads
    );
    if (alternative) {
      return (
        `Thread ${requested} reported no stack frames; thread ${label(alternative.threadId, alternative.threadName)} has frames. ` +
        `Try get_stack_trace with threadId ${alternative.threadId}.`
      );
    }
    // The same pause-only reading as the implicit readiness path (issue
    // #1132): naming a thread does not make an entry stop an idle isolate.
    const empty = isProgramNeutralStopReason(stopReason) ? policy.describeEmptyPausedStack?.() : undefined;
    if (empty) {
      return empty.note;
    }
    return (
      `Thread ${requested} reported no stack frames (it may be a native/runtime thread, or its stack may not have materialized yet). ` +
      'Retry, or try get_stack_trace with another threadId from list_threads.'
    );
  }

  private async listThreadsForScan(
    sessionId: string,
    proxyManager: StopReadPort,
    within?: Deadline
  ): Promise<DebugProtocol.Thread[] | null> {
    try {
      // A probe: a scan without a thread list has nothing to adopt, and says so.
      const response = within
        ? await within.request((remainingMs) => proxyManager.sendDapRequest<DebugProtocol.ThreadsResponse>(
          'threads',
          {},
          { timeoutMs: remainingMs, deadline: within, probe: true }
        ))
        : await proxyManager.sendDapRequest<DebugProtocol.ThreadsResponse>('threads', {}, { probe: true });
      const threads = response?.body?.threads;
      return Array.isArray(threads) ? threads : null;
    } catch (error) {
      this.ctx.logger.warn(
        `[FrameAnchor ${sessionId}] Could not list threads: ${error instanceof Error ? error.message : String(error)}`
      );
      // Null signals a reply worth retrying. Local failures (including
      // tracker, socket and parent timeouts) end discovery for this stop.
      return error instanceof DapResponseError ? null : [];
    }
  }
}
