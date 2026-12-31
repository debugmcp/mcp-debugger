import {
  isSessionTerminated,
  isTerminalSessionState,
  SessionState,
  type AdapterPolicy,
  type ILogger
} from '@debugmcp/shared';
import { stopOrder } from '../../proxy/stop-order.js';
import type { IProxyManager } from '../../proxy/proxy-manager.js';
import type { ManagedSession } from '../session-store.js';
import { isDapRequestTimeout } from '../dap-request-helpers.js';
import { armPauseIntent, clearPauseIntent, getCurrentPauseIntent, type PauseIntent } from './pause-intent.js';
import { isPartialStop } from './stop-scope.js';

/**
 * How long the wake evaluation may take before the pause is requested without
 * its answer (issue #1146). A target busy in native code answers neither; the
 * evaluation stays queued ahead of the pause there, so the order still holds.
 */
const PAUSE_WAKE_TIMEOUT_MS = 1000;

/** Undefined means the adapter needs a discovered thread (netcoredbg rejects zero). */
export function pauseAllThreadId(behavior?: { pauseAllThreads?: boolean }): 0 | undefined {
  return behavior?.pauseAllThreads ? 0 : undefined;
}

export type PauseOutcome =
  | { status: 'observed' }
  | { status: 'pending' }
  | { status: 'unconfirmed' }
  | { status: 'rejected'; error: unknown; ended?: true };

export interface CoordinatePauseInput {
  session: ManagedSession;
  proxyManager: IProxyManager;
  threadId: number;
  timeoutMs: number;
  source: 'user' | 'attach';
  /**
   * When pausing from an already-PAUSED partial stop (`allThreadsStopped: false`),
   * the stop that was already on record before this request; it must not satisfy
   * this pause on its own (issue #1599).
   */
  previousStop?: ManagedSession['lastStop'];
  /**
   * Explicit thread ID requested by the caller when pausing from a partial stop,
   * or `undefined` for an unnamed / pause-all request. Used when a queued pause
   * reaches the front to decide whether a stop produced by an earlier queued
   * pause satisfies this request's scope (issue #1599).
   */
  requestedThreadId?: number;
}

export interface PauseCoordinatorContext {
  logger: ILogger;
  selectPolicy(language: ManagedSession['language']): AdapterPolicy;
}

/**
 * Own the low-level pause race shared by pause_execution and attach.
 * Listeners and generation-scoped intent are installed before the request;
 * callers decide how the three outcomes map onto their public result shape.
 *
 * A pause is real or absent (issue #1146): for a policy with a wake
 * expression the coordinator first gives the program something to run, so
 * the pause lands on the program's own event loop instead of staying armed
 * for whatever the debugger evaluates next.
 */
export class PauseCoordinator {
  /** The tail of each session's pause requests: one at a time (issue #1146). */
  private readonly requests = new Map<string, Promise<void>>();

  constructor(private readonly ctx: PauseCoordinatorContext) {}

  /**
   * One pause request per session at a time: a second waits for the first to
   * answer. What a request finds armed is then always a pause whose own
   * request was accepted or went unanswered, never one still being decided,
   * so a refusal of this request can put it back, and the wake is never sent
   * beside a pause another request is arming.
   */
  requestPause(input: CoordinatePauseInput): Promise<PauseOutcome> {
    const sessionId = input.session.id;
    const generationAtEnqueue = input.session.proxyGeneration;
    const previous = this.requests.get(sessionId);
    const run = previous
      ? previous.then(() => this.pauseOnce(input, generationAtEnqueue))
      : this.pauseOnce(input, generationAtEnqueue);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.requests.set(sessionId, tail);
    void tail.then(() => {
      if (this.requests.get(sessionId) === tail) {
        this.requests.delete(sessionId);
      }
    });
    return run;
  }

  private async pauseOnce(
    input: CoordinatePauseInput,
    generationAtEnqueue: number | undefined
  ): Promise<PauseOutcome> {
    const { session, proxyManager, threadId, timeoutMs, source, requestedThreadId } = input;
    let effectivePreviousStop = input.previousStop;

    // A queued pause must not dispatch to a proxy/session that ended or was
    // replaced while it waited its turn (issue #1599).
    const proxyEnded =
      isSessionTerminated(session) ||
      isTerminalSessionState(session.state) ||
      (generationAtEnqueue !== undefined && session.proxyGeneration !== generationAtEnqueue) ||
      (session.proxyManager !== undefined && session.proxyManager !== proxyManager) ||
      (typeof proxyManager.isRunning === 'function' && !proxyManager.isRunning());
    if (proxyEnded) {
      clearPauseIntent(session);
      return { status: 'rejected', error: new Error('Session ended before pause took effect'), ended: true };
    }

    // Judge a queued request against the stop that exists when its turn starts:
    // - On an ordinary (running) pause, any PAUSED state satisfies it.
    // - On a partial-stop pause, reuse a newer stop only if it satisfies this
    //   request's scope (all threads stopped, or matching the named thread);
    //   otherwise rebase previousStop on the current partial stop and dispatch
    //   this request's own command (issue #1599).
    if (session.state === SessionState.PAUSED) {
      if (effectivePreviousStop === undefined) {
        clearPauseIntent(session);
        return { status: 'observed' };
      }
      const currentStop = session.lastStop;
      const satisfiesScope =
        currentStop !== undefined &&
        currentStop !== effectivePreviousStop &&
        (!isPartialStop(currentStop) ||
          (requestedThreadId !== undefined && currentStop.threadId === requestedThreadId));
      if (satisfiesScope) {
        clearPauseIntent(session);
        return { status: 'observed' };
      }
      if (currentStop !== undefined) {
        effectivePreviousStop = currentStop;
      }
    }

    const sessionPaused = () =>
      session.state === SessionState.PAUSED &&
      (effectivePreviousStop === undefined || session.lastStop !== effectivePreviousStop);

    let stoppedSeen = false;
    let endedSeen = false;
    let resolveEvent: ((value: 'stopped' | 'ended') => void) | undefined;
    let event = new Promise<'stopped' | 'ended'>((resolve) => {
      resolveEvent = resolve;
    });
    const onStopped = (_thread?: number, _reason?: string, body?: object) => {
      const order = stopOrder(proxyManager);
      const seq = body && order.numbers.get(body);
      if (order.unanswered(seq)) return;
      stoppedSeen = true;
      resolveEvent?.('stopped');
    };
    const onEnded = () => {
      endedSeen = true;
      resolveEvent?.('ended');
    };

    // Listener registration precedes the wake, the intent and the request.
    proxyManager.on('stopped', onStopped);
    proxyManager.on('terminated', onEnded);
    proxyManager.on('exited', onEnded);
    proxyManager.on('exit', onEnded);
    let intent: PauseIntent | undefined;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      proxyManager.off('stopped', onStopped);
      proxyManager.off('terminated', onEnded);
      proxyManager.off('exited', onEnded);
      proxyManager.off('exit', onEnded);
    };
    const observed = (): PauseOutcome => {
      clearPauseIntent(session, intent);
      return { status: 'observed' };
    };
    // A pause that was already armed when this one was asked for: its own
    // request has answered (requests take turns), so it is still waiting in
    // the target whatever becomes of this one.
    const earlier = getCurrentPauseIntent(session);
    const rejected = (error: unknown, ended = false): PauseOutcome => {
      clearPauseIntent(session, intent);
      if (!ended && earlier !== undefined && intent !== undefined) {
        // This request replaced the earlier one's intent and was refused;
        // the earlier pause is no less armed for that (issue #1146).
        session.pauseIntent = earlier;
      }
      return { status: 'rejected', error, ...(ended ? { ended: true as const } : {}) };
    };
    /**
     * A pause request that got no answer is not a refusal: it may still be
     * queued in a target busy in native code, and arms when that returns.
     * Where breakpoint requests wait on the intent (issue #1146) it stays, so
     * they keep waiting and the stop it produces is still read as this
     * pause. Elsewhere it is cleared as before: a stale intent would relabel
     * some later, unrelated stop.
     */
    const unanswered = (error: unknown): PauseOutcome =>
      this.holdsBreakpointsOnIntent(session) ? { status: 'rejected', error } : rejected(error);

    try {
      // An intent that is still armed is a pause waiting in the target, and
      // the wake is itself an evaluation: exactly what that pause fires in.
      // When pausing from an already-paused partial stop, do not evaluate a
      // wake expression on the paused thread.
      if (effectivePreviousStop === undefined && getCurrentPauseIntent(session) === undefined) {
        await this.wakeBeforePause(session, proxyManager);
        if (sessionPaused() && session.lastStop) {
          return observed();
        }
        if (endedSeen) {
          return rejected(new Error('Session ended before pause took effect'), true);
        }
        if (stoppedSeen) {
          // A stop came and went during the wake: no intent was armed, so
          // the core treated it as its own (it auto-continues a launch's
          // entry stop). It is not this pause's answer; listen afresh.
          stoppedSeen = false;
          event = new Promise<'stopped' | 'ended'>((resolve) => {
            resolveEvent = resolve;
          });
        }
      }
      intent = armPauseIntent(session, source);

      const request = proxyManager
        .sendDapRequest('pause', { threadId })
        .then(() => ({ kind: 'accepted' as const }))
        .catch((error: unknown) => ({ kind: 'rejected' as const, error }));

      const first = await Promise.race([
        event.then((kind) => ({ kind } as const)),
        request
      ]);

      if (first.kind === 'stopped') {
        return observed();
      }
      if (first.kind === 'ended') {
        return rejected(new Error('Session ended before pause took effect'), true);
      }
      if (first.kind === 'rejected') {
        if (stoppedSeen || (sessionPaused() && session.lastStop)) {
          return observed();
        }
        return isDapRequestTimeout(first.error) ? unanswered(first.error) : rejected(first.error);
      }

      this.ctx.logger.info(
        `[PauseCoordinator] DAP pause accepted for session ${session.id}; waiting for stopped event`
      );
      if (stoppedSeen || (sessionPaused() && session.lastStop)) {
        return observed();
      }
      if (endedSeen) {
        return rejected(new Error('Session ended before pause took effect'), true);
      }

      const afterAcceptance = await Promise.race([
        event,
        new Promise<'timeout'>((resolve) => {
          timeout = setTimeout(() => resolve('timeout'), timeoutMs);
        })
      ]);
      if (afterAcceptance === 'stopped') {
        return observed();
      }
      if (afterAcceptance === 'ended') {
        return rejected(new Error('Session ended before pause took effect'), true);
      }

      // A stop the core was still settling when the wake returned (it reads
      // the source line of a launch's first stop before it reports it)
      // enters PAUSED with no second event: read the state before calling
      // the pause pending.
      if (sessionPaused() && session.lastStop) {
        return observed();
      }
      // On the partial-stop path, if the session is still paused on the earlier
      // stop when grace expires, clear the intent this call armed so it cannot
      // leak across a later continue or mislabel a later stop (issue #1599).
      if (effectivePreviousStop !== undefined && session.state === SessionState.PAUSED) {
        clearPauseIntent(session, intent);
        return { status: 'unconfirmed' };
      }
      // A delivered pause may stop later when the target next executes. Keep
      // this exact generation's intent armed for core stop normalization.
      return { status: 'pending' };
    } finally {
      cleanup();
    }
  }

  /** Whether the session's policy holds breakpoint requests on an armed pause (issue #1146). Never throws. */
  private holdsBreakpointsOnIntent(session: ManagedSession): boolean {
    try {
      return this.ctx.selectPolicy(session.language).holdsBreakpointsWhilePauseArmed === true;
    } catch {
      return false;
    }
  }

  /**
   * Give an idle program something to run before the pause is requested
   * (issue #1146). Never throws and never waits long: a wake that is refused
   * or unanswered costs the pause nothing but its help.
   */
  private async wakeBeforePause(session: ManagedSession, proxyManager: IProxyManager): Promise<void> {
    let expression: string | undefined;
    try {
      expression = this.ctx.selectPolicy(session.language).pauseWakeExpression;
    } catch {
      return;
    }
    if (!expression) {
      return;
    }
    try {
      await proxyManager.sendDapRequest(
        'evaluate',
        { expression, context: 'repl' },
        { timeoutMs: PAUSE_WAKE_TIMEOUT_MS }
      );
    } catch (error) {
      this.ctx.logger.info(
        `[PauseCoordinator] Wake evaluation before pause got no usable answer for session ${session.id} (${error instanceof Error ? error.message : String(error)}); requesting the pause without it`
      );
    }
  }
}
