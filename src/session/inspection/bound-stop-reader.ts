import { SessionState } from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { DapRequestOptions, IProxyManager } from '../../proxy/proxy-manager.js';
import { stopOrder } from '../../proxy/stop-order.js';
import { selectSettledInTree } from '../execution/tree-settle.js';
import type { OperationsContext } from '../operations-context.js';
import type { ManagedSession, StepStopProvenance } from '../session-store.js';

type ReadContext = Pick<OperationsContext, 'getSession' | 'descendantsOf'>;

type StopRead = 'stackTrace' | 'threads' | 'scopes' | 'variables' | 'exceptionInfo' | 'source';

export type StopReadPort = Pick<IProxyManager, 'setCurrentThreadId'> & {
  sendDapRequest<T extends DebugProtocol.Response>(command: StopRead, args?: unknown, options?: DapRequestOptions): Promise<T>;
  defer?: (effect: () => void) => void;
};

type Effects = Pick<StopReadPort, 'defer'>;

export function stopEffect(port: Effects | undefined, effect: () => void): void {
  if (port?.defer) port.defer(effect);
  else effect();
}

export function recordStepProvenance(
  session: ManagedSession, provenance: StepStopProvenance, reader?: Effects
): void {
  stopEffect(reader, () => { session.lastStepProvenance = provenance; });
}

/** Only a hint included in the returned note counts as delivered. */
export function recordDeliveredStepFilterHint(
  session: Pick<ManagedSession, 'run'>, hint: string | undefined, note: string | undefined, reader?: Effects
): void {
  if (hint && note?.endsWith(hint)) {
    stopEffect(reader, () => { (session.run.deliveredStepFilterHints ??= new Set()).add(hint); });
  }
}

/**
 * One attempt at an answer. Keep the requested root distinct from the
 * selected session (pausedChild). Rebinding and deadlines belong to the
 * caller. Unnumbered stops cannot certify an answer.
 */
export function bindStop(ctx: ReadContext, rootId: string, session: ManagedSession) {
  const view = session.proxyManager;
  const stop = session.lastStop;
  if (!view || !stop) return;
  const order = stopOrder(view);
  const seq = order.numbers.get(stop);
  if (seq === undefined) return;
  const motion = order.motionSeq;
  const root = ctx.getSession(rootId);

  const current = (): boolean => {
    try {
      return ctx.getSession(session.id) === session && session.proxyManager === view &&
        !view.loss && session.state === SessionState.PAUSED && session.lastStop === stop &&
        order.latestStopSeq === seq && order.motionSeq === motion &&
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
    command: StopRead, args?: unknown, options?: DapRequestOptions
  ): Promise<T> => {
    if (finished || !current()) {
      skip();
      throw new Error('Stop changed before read');
    }
    pending++;
    try {
      // Per request, even for overlapping reads. A response can precede a
      // resume in the same turn while its promise continuation follows it.
      let accepted = false;
      const request: DapRequestOptions = {
        ...options,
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
      if (!accepted || response.success === false) throw new Error('Stop read was not accepted');
      return response;
    } catch (error) {
      skip();
      throw error;
    } finally {
      pending--;
    }
  };

  function finalize(kind: 'arrival' | 'inspection' = 'arrival'): boolean {
    if (finished) return false;
    finished = true;
    if (failed || pending || acceptedSeq !== seq) return false;
    const live = current();
    if (kind === 'arrival') {
      if (!live || root.proxyManager?.loss) return false;
      try {
        if (ctx.getSession(rootId) !== root ||
            selectSettledInTree(root, ctx.descendantsOf(rootId)) !== session) return false;
      } catch {
        return false;
      }
    }
    if (live) for (const effect of effects) effect();
    return true;
  }

  return { stop, seq, sendDapRequest, setCurrentThreadId, defer, skip, finalize,
    get acceptedSeq() { return acceptedSeq; } };
}

export type BoundStopReader = NonNullable<ReturnType<typeof bindStop>>;
