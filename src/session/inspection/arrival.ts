import { AsyncLocalStorage } from 'node:async_hooks';
import { SessionState } from '@debugmcp/shared';
import type { ManagedSession } from '../session-store.js';
import type { OperationsContext } from '../operations-context.js';
import { bindStop, type BoundStopReader } from './bound-stop-reader.js';
import { describeStopLocation, type StopLandingContext } from './stop-location.js';
import { composeStopSnapshot, type StopSnapshotContext } from './stop-snapshot.js';

const changedStop = 'The stop changed while this answer was being read; its stack and snapshot were omitted. Call get_stack_trace again to read the current stop.';
const movedOn = 'The stop changed while this answer was being read. Call wait_for_stop or pause_execution.';
export function changedMessage(state: SessionState, kind: 'arrival' | 'inspection' = 'arrival') {
  if (kind === 'inspection') {
    if (state === SessionState.PAUSED) return 'The stack could not be read consistently. Call get_stack_trace again.';
    if (state === SessionState.RUNNING) return 'The program moved while the stack was being read. Call wait_for_stop or pause_execution.';
    return 'The stack is unavailable. Call list_debug_sessions to check the session state.';
  }
  return state === SessionState.PAUSED ? changedStop : movedOn;
}
export const unreadStop = 'The current stop could not be verified, so call wait_for_stop to check it again.';

type Context = StopLandingContext & StopSnapshotContext & Pick<OperationsContext, 'descendantsOf'>;

// The handler may still be reading source or build information. Keep the
// commit local to this call, including when two calls inspect the same stop.
export interface Publication {
  stop?: ManagedSession['lastStop'];
  finish?: () => { state: SessionState; message: string } | undefined;
}
export const stopPublication = new AsyncLocalStorage<Publication>();

export function publish(reader: BoundStopReader, session: ManagedSession,
  kind: 'arrival' | 'inspection' = 'arrival', allowed = () => true): boolean {
  const call = stopPublication.getStore();
  if (!call) return allowed() && reader.finalize(kind);
  if (!allowed() || !reader.ready(kind)) return false;
  call.stop = reader.stop;
  call.finish = () => allowed() && reader.finalize(kind) ? undefined : {
    state: session.state, message: reader.loss?.note ?? changedMessage(session.state, kind)
  };
  return true;
}

// A refused stack can still leave a fully observed stopped event. Publish
// only that event, without finalizing the failed reads or their effects.
export function publishRecord(reader: BoundStopReader, session: ManagedSession, allowed = () => true) {
  if (!allowed() || !reader.selected()) return false;
  const call = stopPublication.getStore();
  if (call) {
    call.stop = reader.stop;
    call.finish = () => allowed() && reader.selected() ? undefined : { state: session.state, message: changedMessage(session.state) };
  }
  return true;
}

export async function prepareArrival(ctx: Context, rootId: string, session: ManagedSession,
  tag: string, reader = bindStop(ctx, rootId, session), threadId?: number, settle = true) {
  if (!reader) return;
  const landing = await describeStopLocation(ctx, session.id, tag, reader, threadId, settle);
  const snapshot = await snapshotFor(ctx, session, reader, landing.stackResult, tag);
  return { reader, landing, snapshot };
}

export async function snapshotFor(ctx: Context, session: ManagedSession, reader: BoundStopReader,
  stack: Parameters<typeof composeStopSnapshot>[2], tag: string) {
  if (!reader.current() || !stack) return;
  // Locals are optional. A refused or timed-out read with no values
  // contributes only its omission note, never effects or unverified data.
  const locals = bindStop(ctx, session.id, session, 'optionalLocals');
  if (!locals) return;
  const snapshot = await composeStopSnapshot(ctx, session.id, stack, tag,
    { reader: locals, omitException: tag === 'waitForStop' });
  if (snapshot?.locals || snapshot?.changedVariables) {
    if (!locals.ready()) reader.skip();
    else reader.defer(() => locals.finalize());
  }
  return snapshot;
}

export async function arrival(ctx: Context, rootId: string, session: ManagedSession,
  tag: string, first?: BoundStopReader, threadId?: number) {
  let moved = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const prepared = await prepareArrival(ctx, rootId, session, tag,
      attempt ? undefined : first, attempt ? undefined : threadId, !attempt);
    if (!prepared) break;
    if (publish(prepared.reader, session)) return prepared;
    if (prepared.reader.current()) break;
    moved = true;
  }
  return { landing: { note: moved ? changedMessage(session.state) : unreadStop }, snapshot: undefined, reader: undefined };
}
