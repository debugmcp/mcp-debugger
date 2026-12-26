import type { DisconnectAct } from '../../dap-core/types.js';

type ExitReport = {
  kind: 'exited';
  code?: number;
  source?: 'adapter' | 'exit-file' | 'console-line' | 'adapter-process-status';
  afterWrite?: boolean;
};

export type Disappearance = {
  kind: 'connection-closed' | 'adapter-exit' | 'worker-exit' | 'ipc-loss';
  code?: number | null;
  signal?: string;
  expected?: boolean;
  interrupted?: boolean;
};

// Decisive observations are exited, terminated, disappearance, a refused
// start, or error (including a parent-side step, launch or attach failure).
type Decisive = ExitReport | Disappearance
  | { kind: 'terminated'; detachMatched?: boolean }
  | { kind: 'error' | 'start-refused'; message: string };

export type Observation = Decisive | { kind: 'start-failed'; message: string } | { kind: 'motion-refused'; message: string };

export interface Context {
  start?: 'not-sent' | 'pending' | 'succeeded' | 'refused';
  borrowed?: boolean;
  interrupted?: boolean;
  moving?: boolean;
  teardown?: 'complete' | 'failed';
}

export type Act = (
  | DisconnectAct
  | { kind: 'resume'; threadId?: number; motion?: string; motionAnswered?: boolean; outcome: 'answered' | 'refused' | 'expired' | 'no-answer' }
  | { kind: 'terminate';
      outcome: 'answered' | 'refused' | 'not-sent' | 'synthetic' | 'socket' | 'tracker' | 'unknown' }
  | { kind: 'tree-shutdown'; outcome: 'requested' }
  | { kind: 'kill'; outcome: 'accepted' | 'rejected' | 'threw' }
) & { message?: string };

function bounded<T extends Observation | Act>(fact: T): T {
  if ('message' in fact && fact.message) return { ...fact, message: fact.message.slice(0, 200) };
  if ('signal' in fact && fact.signal) return { ...fact, signal: fact.signal.slice(0, 200) };
  return { ...fact };
}

// Canonical keys keep deduplication and projection independent of property order.
function key(fact: Observation): string {
  return JSON.stringify(fact, Object.keys(fact).sort());
}

export class EndingEvidence {
  // Teardown gates event delivery later than the caller's intent. Keep that
  // boundary independent so a pending disconnect still receives its events.
  stopRequested?: boolean;
  stopRequest?: Readonly<{ kind: 'terminate' | 'release'; exitAlreadyObserved: boolean }>;

  requestStop(kind: 'terminate' | 'release'): void {
    // A worker can still be draining output for an exit it has decoded.
    // Only an exit already delivered here can be placed before this mark.
    this.stopRequest ??= Object.freeze({ kind, exitAlreadyObserved: !!this.firstExit });
  }

  disconnectCancellation?: string;
  first?: Decisive;
  context: Context = {};
  firstExit?: ExitReport;
  startFailure?: string;
  readonly details: Observation[] = [];
  readonly acts: Act[] = [];

  recordAct(act: Act): void {
    this.acts.push(Object.freeze(bounded(act)));
  }

  observe(observation: Observation, context: Context = {}): void {
    const fact = Object.freeze(bounded(observation));
    if (fact.kind === 'start-refused' || fact.kind === 'start-failed') this.startFailure ??= fact.message;
    if (fact.kind === 'exited') this.firstExit ??= fact;
    const teardown = this.stopRequested && (fact.kind === 'worker-exit' || fact.kind === 'connection-closed' ||
      (fact.kind === 'adapter-exit' && fact.expected) ||
      (fact.kind === 'error' && fact.message.includes('DAP client disconnected')));
    if (!teardown && !this.first && fact.kind !== 'start-failed' && fact.kind !== 'motion-refused') {
      this.first = fact;
      this.context = Object.freeze({ ...context });
    } else if (fact !== this.firstExit && this.details.length < 16 &&
        !this.details.some(d => key(d) === key(fact))) {
      this.details.push(fact);
    }
  }
}

type Evidence = Omit<EndingEvidence, 'observe' | 'recordAct' | 'requestStop'>;

// R2 rows 1–14. Only the decisive observation and its receipt context
// participate. In particular a later exit cannot repair a loss.
export function phaseOf({ first, context }: Pick<Evidence, 'first' | 'context'>) {
  if (!first) {
    if (context.teardown === 'failed') return 'failed';
    if (context.teardown === 'complete') return 'ended';
    return context.moving ? 'unknown' : undefined;
  }
  if (first.kind === 'exited') return 'ended';
  if (context.start === 'pending' || context.start === 'not-sent') return 'failed';
  switch (first.kind) {
    case 'terminated': return 'ended';
    case 'connection-closed': return first.expected ? 'ended' : 'failed';
    case 'worker-exit':
    case 'adapter-exit':
      if (first.expected) return 'ended';
      if (first.signal || (first.code === 0 && (context.interrupted || first.interrupted))) return 'failed';
      return first.code === 0 || (first.kind === 'worker-exit' && first.code === null && first.expected === undefined)
        ? 'ended' : 'failed';
    default: return 'failed';
  }
}

// Only a physical detach can be acknowledged by terminated. A real
// response takes precedence, including one that refused the request.
export function detachChannel(act: DisconnectAct) {
  if (act.connection === 'child' && (!act.written || (act.outcome === 'answered' && act.by !== 'response'))) return;
  if (act.kind !== 'detach' || act.synthetic || act.written === false || act.beforeWrite) return;
  if (act.outcome === 'answered') return 'response';
  if (act.written && act.outcome === 'no-answer' && act.by === 'terminated') return 'terminated';
}

// Rows 15–24 preserve the attempt and its actual outcome, including
// contradictory replies. Wording belongs to the answer projection.
export function classifyEnding(evidence: Evidence) {
  const { first, firstExit, context } = evidence;
  const phase = phaseOf(evidence);
  const details = [...evidence.details].sort((a, b) => {
    const left = key(a), right = key(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const acts = evidence.acts;
  const exit = phase === 'ended' ? firstExit : undefined;
  const matched = first?.kind === 'terminated' && first.detachMatched && phase === 'ended';
  const detach = acts.filter((a): a is DisconnectAct => a.kind === 'detach' && a.outcome !== 'sent');
  const channels = detach.map(detachChannel);
  const reported = detach.some(a => a.by === 'response');
  const rejected = detach.some(a => a.synthetic || a.outcome === 'synthetic' || a.outcome === 'refused');
  const channel = (matched && !reported && !rejected) || channels.includes('terminated') ? 'terminated'
    : channels.includes('response') ? 'response' : undefined;
  const fate = exit ? 'exited'
    : channel && !firstExit ? 'released'
    : phase === 'ended' && first?.kind === 'terminated' && !context.borrowed ? 'program-ended'
    : 'unknown';
  const diagnosticExit = phase === 'failed' ? firstExit?.code : undefined;
  const late = diagnosticExit === undefined ? undefined
    : first?.kind === 'ipc-loss' || first?.kind === 'worker-exit' ? 'received-after-loss'
    : first?.kind === 'adapter-exit' || first?.kind === 'connection-closed' ? 'after-loss'
    : 'after-failure';
  return {
    phase, fate, channel, first, firstExit, context, cause: first?.kind, details, acts,
    stopRequested: evidence.stopRequested, disconnectCancellation: evidence.disconnectCancellation,
    terminating: evidence.stopRequest?.kind === 'terminate',
    reportTermination: !!exit && evidence.stopRequest?.kind === 'terminate' && !evidence.stopRequest.exitAlreadyObserved,
    exitCode: exit?.code, source: firstExit?.source, afterWrite: firstExit?.afterWrite,
    processEnded: exit ? true : undefined,
    success: context.teardown === undefined ? undefined : context.teardown === 'complete',
    startFailure: evidence.startFailure,
    diagnosticExit, late,
    laterCodes: details.flatMap(d => d.kind === 'exited' && d.code !== firstExit?.code ? [d.code] : [])
  };
}
