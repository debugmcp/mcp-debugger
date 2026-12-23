import { SessionState } from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { DapRequestOptions, IProxyManager } from '../../proxy/proxy-manager.js';
import { DapResponseError } from '../../proxy/dap-response-error.js';
import { isDapRequestTimeout } from '../dap-request-helpers.js';
import { stopOrder } from '../../proxy/stop-order.js';
import { selectSettledInTree } from '../execution/tree-settle.js';
import type { OperationsContext } from '../operations-context.js';
import type { ManagedSession, StepStopProvenance } from '../session-store.js';

type ReadContext = Pick<OperationsContext, 'getSession' | 'descendantsOf'>;

type StopRead = 'stackTrace' | 'threads' | 'scopes' | 'variables' | 'exceptionInfo' | 'source';

const binding: unique symbol = Symbol('bound stop');
/**
 * `probe`: the caller tolerates this read failing and uses nothing from a
 * failed one (a sibling unwind in an anchor scan, a thread list it can do
 * without). An adapter's refusal of a probe is an answer about that thread,
 * not about the stop, so it fails the attempt only when the stop has moved.
 * Never forwarded to the proxy.
 */
export type StopReadOptions = DapRequestOptions & {
  probe?: true;
  /** A required poll may end with its window after an accepted empty stack. */
  windowPoll?: true;
};

// The readiness poll gets the window's remaining budget. Its worker timer
// can fire before the parent's monotonic clock reads expired. Either timeout
// ends the window. An adapter refusal is still a failure, even if its text
// says "timed out".
export function endedByTheWindow(error: unknown): boolean {
  return !(error instanceof DapResponseError) && isDapRequestTimeout(error);
}

export type StopReadPort = Pick<IProxyManager, 'setCurrentThreadId'> & {
  readonly [binding]: true;
  sendDapRequest<T extends DebugProtocol.Response>(command: StopRead, args?: unknown, options?: StopReadOptions): Promise<T>;
  defer: (effect: () => void) => void;
};

export function bindInspection(ctx: Pick<ReadContext, 'getSession'>, session: ManagedSession, purpose?: 'optionalLocals') {
  return bindStop({ getSession: id => ctx.getSession(id), descendantsOf: () => [] }, session.id, session, purpose);
}

// Core observes the step even when the tool has already returned pending.
// Keep that fact with its record until a live answer commits it.
const observedSteps = new WeakMap<object, StepStopProvenance>();

export function observeStep(provenance: StepStopProvenance): void {
  observedSteps.set(provenance.stopRef, provenance);
}

export function stepAt(session: ManagedSession, stop: StepStopProvenance['stopRef']) {
  return session.lastStepProvenance?.stopRef === stop ? session.lastStepProvenance : observedSteps.get(stop);
}

export function recordStepProvenance(
  session: ManagedSession, provenance: StepStopProvenance, reader: BoundStopReader
): void {
  reader.defer(() => { session.lastStepProvenance = provenance; });
}

/** Only a hint included in the returned note counts as delivered. */
export function recordDeliveredStepFilterHint(
  session: Pick<ManagedSession, 'run'>, hint: string | undefined, note: string | undefined, reader: BoundStopReader
): void {
  if (hint && note?.endsWith(hint)) {
    reader.defer(() => { (session.run.deliveredStepFilterHints ??= new Set()).add(hint); });
  }
}

/**
 * One attempt at an answer. Keep the requested root distinct from the
 * selected session (pausedChild). Rebinding and deadlines belong to the
 * caller. Unnumbered stops cannot certify an answer.
 */
export function bindStop(ctx: ReadContext, rootId: string, session: ManagedSession, purpose?: 'optionalLocals'): BoundStopReader | undefined {
  const view = session.proxyManager;
  const stop = session.lastStop;
  if (!view || !stop) return;
  const order = stopOrder(view);
  const seq = order.numbers.get(stop);
  if (seq === undefined) return;
  const motion = order.motionFor(stop.threadId);
  let root: ManagedSession;
  try {
    root = ctx.getSession(rootId);
  } catch {
    return;
  }

  const current = (): boolean => {
    try {
      return ctx.getSession(session.id) === session && session.proxyManager === view &&
        !view.loss && session.state === SessionState.PAUSED && session.lastStop === stop &&
        order.latestStopSeq === seq && order.motionFor(stop.threadId) === motion &&
        !order.unanswered(seq) && !order.resumed(seq, stop.threadId);
    } catch {
      return false; // session removed
    }
  };
  if (!current()) return;

  const effects: Array<() => void> = [];
  let failed = false;
  let finished = false;
  let pending = 0;
  let acceptedSeq: number | undefined;
  const defer = (effect: () => void) => {
    if (!finished) effects.push(effect);
  };
  const skip = () => { failed = true; };
  const setCurrentThreadId = (id: number) => defer(() => view.setCurrentThreadId(id));

  const sendDapRequest = async <T extends DebugProtocol.Response>(
    command: StopRead, args?: unknown, options?: StopReadOptions
  ): Promise<T> => {
    if (finished || !current()) {
      skip();
      throw new Error('Stop changed before read');
    }
    const { probe, windowPoll, ...forwarded } = options ?? {};
    pending++;
    try {
      // Per request, even for overlapping reads. A response can precede a
      // resume in the same turn while its promise continuation follows it.
      let accepted = false;
      const request: DapRequestOptions = {
        ...forwarded,
        boundRead: {
          defer,
          onAccepted(target, at) {
            accepted = target === view && at === seq && current();
            if (accepted) acceptedSeq = at;
          }
        }
      };
      // Keep the pure reads explicit in the sender inventory. A moving
      // request (including evaluate) must never be retried as a stop read.
      let response: T;
      switch (command) {
        case 'stackTrace': response = await view.sendDapRequest<T>('stackTrace', args, request); break;
        case 'threads': response = await view.sendDapRequest<T>('threads', args, request); break;
        case 'scopes': response = await view.sendDapRequest<T>('scopes', args, request); break;
        case 'variables': response = await view.sendDapRequest<T>('variables', args, request); break;
        case 'exceptionInfo': response = await view.sendDapRequest<T>('exceptionInfo', args, request); break;
        case 'source': response = await view.sendDapRequest<T>('source', args, request); break;
      }
      if (response.success === false) throw new DapResponseError(response);
      if (!accepted) throw new Error(response.message || 'Stop read was not accepted');
      return response;
    } catch (error) {
      // An optional scope that returned no data can be omitted, and so can a
      // probe the caller does without. Any movement still invalidates the
      // entire arrival, including its base.
      const tolerated = probe === true || (windowPoll && command === 'stackTrace' && endedByTheWindow(error)) ||
        (purpose === 'optionalLocals' && (command === 'scopes' || command === 'variables'));
      if (!tolerated || !current()) skip();
      throw error;
    } finally {
      pending--;
    }
  };

  // Unlike a pure read, retain an uncertified result. The caller cannot
  // repeat a program action to obtain a better answer.
  async function evaluateOnce(args: DebugProtocol.EvaluateArguments, timeoutMs?: number) {
    if (!current() || finished || failed) throw new Error('Stop changed before evaluation');
    let certified = false;
    const response = await view!.sendDapRequest<DebugProtocol.EvaluateResponse>('evaluate', args, {
      ...(timeoutMs !== undefined && { timeoutMs }),
      boundRead: {
        defer,
        onAccepted(target, at) {
          certified = target === view && at === seq && current();
          if (certified) acceptedSeq = at;
        }
      }
    });
    return { response, certified };
  }

  function selected(): boolean {
    try {
      return current() && !root.proxyManager?.loss && ctx.getSession(rootId) === root &&
        selectSettledInTree(root, ctx.descendantsOf(rootId)) === session;
    } catch {
      return false;
    }
  }

  function ready(kind: 'arrival' | 'inspection' = 'arrival'): boolean {
    return !finished && !failed && !pending && acceptedSeq === seq &&
      (kind === 'inspection' ? !view?.loss : selected());
  }

  function finalize(kind: 'arrival' | 'inspection' = 'arrival'): boolean {
    const ok = ready(kind);
    finished = true;
    if (!ok) return false;
    if (current()) for (const effect of effects) effect();
    return true;
  }

  return {
    [binding]: true, stop, seq, get loss() { return view.loss; },
    current, selected, ready, evaluateOnce, sendDapRequest, setCurrentThreadId, defer, skip, finalize,
    get acceptedSeq() { return acceptedSeq; }
  };
}

export interface BoundStopReader extends StopReadPort {
  readonly stop: NonNullable<ManagedSession['lastStop']>;
  readonly seq: number;
  readonly loss: IProxyManager['loss'];
  readonly acceptedSeq: number | undefined;
  current(): boolean;
  selected(): boolean;
  ready(kind?: 'arrival' | 'inspection'): boolean;
  finalize(kind?: 'arrival' | 'inspection'): boolean;
  skip(): void;
  evaluateOnce(args: DebugProtocol.EvaluateArguments, timeoutMs?: number): Promise<{
    response: DebugProtocol.EvaluateResponse;
    certified: boolean;
  }>;
}
