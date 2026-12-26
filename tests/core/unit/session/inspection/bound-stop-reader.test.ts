import { describe, expect, it, vi } from 'vitest';
import { SessionState, type ILogger, type IFileSystem, type IProxyProcessLauncher } from '@debugmcp/shared';
import { setSessionStateForTest } from '../../../../test-utils/helpers/session-state.js';
import { createInitialState } from '../../../../../src/dap-core/state.js';
import { ProxyManager } from '../../../../../src/proxy/proxy-manager.js';
import { composeStopSnapshot, type StopSnapshotContext } from '../../../../../src/session/inspection/stop-snapshot.js';
import { stopOrder } from '../../../../../src/proxy/stop-order.js';
import type { ManagedSession } from '../../../../../src/session/session-store.js';
import {
  bindStop, recordDeliveredStepFilterHint, recordStepProvenance
} from '../../../../../src/session/inspection/bound-stop-reader.js';

function setup(child = false) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ILogger;
  const view = new ProxyManager(null, {} as IProxyProcessLauncher, {} as IFileSystem, logger);
  const sent: Array<{ requestId: string; dapCommand: string }> = [];
  const session = {
    id: 'target', state: SessionState.PAUSED, proxyManager: view, run: {},
    lastStop: { reason: 'pause', timestamp: 0, threadId: 1 }
  } as unknown as ManagedSession;
  Object.assign(view, {
    sessionId: session.id, isInitialized: true, dapState: { ...createInitialState(session.id), initialized: true },
    proxyProcess: { sendCommand: (command: typeof sent[number]) => sent.push(command) }
  });
  const receive = (msg: object) =>
    (view as unknown as { handleProxyMessage(m: object): void }).handleProxyMessage({ sessionId: session.id, ...msg });
  const event = (stopSeq: number) => receive({ type: 'dapEvent', event: 'stopped', stopSeq, body: { reason: 'pause' } });
  event(7);
  const order = stopOrder(view);
  order.numbers.set(session.lastStop!, 7);
  const root = child ? {
    id: 'root', state: SessionState.RUNNING,
    proxyManager: new ProxyManager(null, {} as IProxyProcessLauncher, {} as IFileSystem, logger)
  } as unknown as ManagedSession : session;
  const descendants = child ? [session] : [];
  const sessions = new Map([root, session].map(s => [s.id, s]));
  const ctx = {
    getSession(id: string) {
      const found = sessions.get(id);
      if (!found) throw new Error('Session removed');
      return found;
    },
    descendantsOf: () => descendants
  };
  const reader = bindStop(ctx, root.id, session)!;
  const reply = (index = 0, success = true, body: object = { threads: [{ id: 2 }] }) => {
    const { requestId, dapCommand } = sent[index];
    receive({ type: 'dapResponse', requestId, success, response: {
      type: 'response', command: dapCommand, success, seq: 12, request_seq: 1, body
    } });
  };
  return { reader, session, root, descendants, view, order, event, reply, sent, ctx, sessions };
}

describe('bound stop reads', () => {
  it('an all-thread continued invalidates a read bound after single-thread motion', async () => {
    const { ctx, order, session, reply } = setup();
    order.observe('continued', { threadId: 1, allThreadsContinued: false });
    const reader = bindStop(ctx, session.id, session)!;
    const read = reader.sendDapRequest('stackTrace');
    order.observe('continued', { threadId: 2, allThreadsContinued: true });
    reply();
    await expect(read).rejects.toThrow('not accepted');
    expect(reader.finalize('inspection')).toBe(false);
  });

  it('an unanchored stop sees even a single-thread continued', () => {
    const { ctx, order, session } = setup();
    delete session.lastStop!.threadId;
    const reader = bindStop(ctx, session.id, session)!;
    order.observe('continued', { threadId: 2, allThreadsContinued: false });
    expect(reader.current()).toBe(false);
  });

  it('refuses to bind a record already behind the view at bind time', () => {
    const { event, session, ctx } = setup();
    // The proxy has seen B, but the session still holds A. A new binding
    // samples the motion counter after B, so it cannot detect this gap.
    event(8);
    expect(bindStop(ctx, session.id, session)).toBeUndefined();
  });

  it.each(['arrival', 'inspection'] as const)('a record alone cannot certify a zero-read %s', kind => {
    const { reader, view } = setup();
    reader.setCurrentThreadId(3);
    expect(reader.finalize(kind)).toBe(false);
    expect(view.getCurrentThreadId()).toBeNull();
  });

  it.each([
    { command: 'exceptionInfo', args: { threadId: 1 }, body: { exceptionId: 'E', breakMode: 'always' } },
    { command: 'source', args: { sourceReference: 9 }, body: { content: 'print(42)' } }
  ] as const)('routes $command with its arguments and certifies the returned body', async ({ command, args, body }) => {
    const { reader, sent, reply } = setup();
    const read = reader.sendDapRequest(command, args);
    expect(sent).toMatchObject([{ dapCommand: command, dapArgs: args }]);
    reply(0, true, body);
    await expect(read).resolves.toMatchObject({ command, body });
    expect(reader.finalize()).toBe(true);
  });

  it('keeps accepted inspection data but discards effects on same-id session replacement', async () => {
    const { reader, session, sessions, view, reply } = setup();
    const read = reader.sendDapRequest('threads');
    reply();
    await read;
    // Preserve both the record and the view. Inspection skips tree selection.
    sessions.set(session.id, { ...session });
    expect(reader.finalize('inspection')).toBe(true);
    expect(view.getCurrentThreadId()).toBeNull();
  });

  it.each(['target removed', 'root removed', 'root loss'])('rejects a prepared child arrival after %s', async change => {
    const { reader, session, sessions, root, view, reply } = setup(true);
    const read = reader.sendDapRequest('threads');
    reply();
    await read;
    if (change === 'target removed') sessions.delete(session.id);
    if (change === 'root removed') sessions.delete(root.id);
    if (change === 'root loss') root.proxyManager!.loss = { note: 'connection closed' };
    expect(reader.finalize()).toBe(false);
    expect(view.getCurrentThreadId()).toBeNull();
  });

  it('defers discovery, provenance and delivered hints until one successful finalize', async () => {
    const { reader, session, view, reply } = setup(true);
    const read = reader.sendDapRequest('threads');
    reply();
    expect(reader.acceptedSeq).toBe(7);
    await read;
    recordStepProvenance(session, { stopRef: reader.stop, flavor: 'stepInto' }, reader);
    recordDeliveredStepFilterHint(session, 'hint', 'note hint', reader);
    const effect = vi.fn();
    reader.defer(effect);
    expect(view.getCurrentThreadId()).toBeNull();
    expect(session.lastStepProvenance).toBeUndefined();
    expect(session.run.deliveredStepFilterHints).toBeUndefined();
    expect(reader.finalize()).toBe(true);
    expect(reader.finalize()).toBe(false);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(view.getCurrentThreadId()).toBe(2);
    expect(session.lastStepProvenance?.stopRef).toBe(reader.stop);
    expect(session.run.deliveredStepFilterHints?.has('hint')).toBe(true);
  });

  it.each([true, false])('publishes the snapshot base only for the selected stop (selected=%s)', async selected => {
    const { reader, session, descendants, reply } = setup(true);
    const ctx = {
      logger: { debug: vi.fn() }, snapshotEnabled: () => true, variableAccessMode: () => 'all',
      getSession: () => session, tunables: {},
      extractLocalsFromResolved: async (_id: string, _stack: unknown, opts: { reader: typeof reader }) => {
        const read = opts.reader.sendDapRequest('variables');
        reply();
        await read;
        return { variables: [{ name: 'x', value: '1' }] };
      }
    } as unknown as StopSnapshotContext;
    const result = await composeStopSnapshot(ctx, session.id, {
      frames: [{ id: 1, name: 'main', file: 'main.py', line: 1, column: 1 }],
      totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false
    }, 'wait', { reader });
    expect(result?.locals).toEqual({ x: '1' });
    expect(session.snapshotDiffBase).toBeUndefined();
    if (!selected) descendants.pop();
    expect(reader.finalize()).toBe(selected);
    expect(session.snapshotDiffBase?.stopRef).toBe(selected ? reader.stop : undefined);
  });

  it('a pending dependent read prevents publication even after stack acceptance', async () => {
    const { reader, reply } = setup();
    const stack = reader.sendDapRequest('stackTrace');
    reply();
    await stack;
    const scopes = reader.sendDapRequest('scopes');
    expect(reader.finalize()).toBe(false);
    reply(1);
    await scopes;
    expect(reader.finalize()).toBe(false);
  });

  it.each(['new stop', 'Rule B', 'unanswered', 'unknown', 'end', 'loss', 'record', 'view'])(
    'rejects a response after %s', async (change) => {
      const { reader, event, session, view, order, reply } = setup();
      const read = reader.sendDapRequest('stackTrace');
      switch (change) {
        case 'new stop': event(8); break;
        case 'Rule B': order.resume(7, 1, false); break;
        case 'unanswered': order.unansweredThrough = 7; break;
        case 'unknown': setSessionStateForTest(session, SessionState.UNKNOWN); break;
        case 'end': setSessionStateForTest(session, SessionState.STOPPED); break;
        case 'loss': view.loss = { note: 'gone' }; break;
        case 'record': session.lastStop = { ...reader.stop }; break;
        case 'view': session.proxyManager = setup().view; break;
      }
      reply();
      await expect(read).rejects.toThrow();
      expect(reader.acceptedSeq).toBeUndefined();
      await expect(reader.sendDapRequest('scopes')).rejects.toThrow();
      expect(reader.finalize('inspection')).toBe(false);
    }
  );

  it.each(['root paused', 'child removed', 'child overtaken', 'loss', 'skipped'])(
    'discards effects after preparation when %s', async (change) => {
      const { reader, root, descendants, reply, view } = setup(true);
      const read = reader.sendDapRequest('threads');
      reply();
      await read;
      switch (change) {
        case 'root paused': setSessionStateForTest(root, SessionState.PAUSED); break;
        case 'child removed': descendants.pop(); break;
        case 'child overtaken': descendants.unshift({ state: SessionState.PAUSED } as ManagedSession); break;
        case 'loss': view.loss = { note: 'gone' }; break;
        case 'skipped': reader.skip(); break;
      }
      expect(reader.finalize()).toBe(false);
      expect(view.getCurrentThreadId()).toBeNull();
    }
  );

  it.each(['arrival', 'inspection'] as const)('acceptance precedes resume dispatch for %s', async (kind) => {
    const { reader, view, reply } = setup();
    const read = reader.sendDapRequest('threads');
    reply();
    const move = view.sendDapRequest('continue');
    reply(1);
    await Promise.all([read, move]);
    expect(reader.acceptedSeq).toBe(7);
    expect(reader.finalize(kind)).toBe(kind === 'inspection');
    expect(view.getCurrentThreadId()).toBeNull();
  });

  it('dispatch before acceptance invalidates even inspection', async () => {
    const { reader, view, reply } = setup();
    const read = reader.sendDapRequest('threads');
    const move = view.sendDapRequest('next');
    reply();
    reply(1);
    await move;
    await expect(read).rejects.toThrow();
    expect(reader.finalize('inspection')).toBe(false);
  });

  it('a refused dependent read invalidates a previously accepted stack', async () => {
    const { reader, reply } = setup();
    const stack = reader.sendDapRequest('stackTrace');
    reply();
    await stack;
    const scopes = reader.sendDapRequest('scopes');
    reply(1, false);
    await expect(scopes).rejects.toThrow();
    expect(reader.finalize()).toBe(false);
  });

  // An anchor scan's sibling unwind (#1351 investigation): the adapter's
  // refusal answers for that thread, not for the stop.
  it('a refused probe keeps the attempt and its effects while the stop is current', async () => {
    const { reader, reply, view } = setup();
    const stack = reader.sendDapRequest('stackTrace');
    reply();
    await stack;
    const probe = reader.sendDapRequest('stackTrace', { threadId: 2 }, { probe: true });
    reply(1, false);
    await expect(probe).rejects.toThrow();
    reader.setCurrentThreadId(3);
    expect(reader.finalize()).toBe(true);
    expect(view.getCurrentThreadId()).toBe(3);
  });

  it('a probe refused after the stop moved still fails the attempt', async () => {
    const { reader, reply, order } = setup();
    const stack = reader.sendDapRequest('stackTrace');
    reply();
    await stack;
    const probe = reader.sendDapRequest('stackTrace', { threadId: 2 }, { probe: true });
    order.observe('continued', { threadId: 1, allThreadsContinued: true });
    reply(1, false);
    await expect(probe).rejects.toThrow();
    expect(reader.finalize('inspection')).toBe(false);
  });

  it.each([false, true])('keeps a window poll timeout local and tolerates it only while current (moved=%s)', async moved => {
    const { reader, reply, view, order } = setup();
    const stack = reader.sendDapRequest('stackTrace');
    reply(0, true, { stackFrames: [] });
    await stack;
    const send = vi.spyOn(view, 'sendDapRequest').mockRejectedValueOnce(new Error('stackTrace timed out'));
    const poll = reader.sendDapRequest('stackTrace', {}, { windowPoll: true });
    if (moved) order.observe('continued', { threadId: 1, allThreadsContinued: true });
    await expect(poll).rejects.toThrow('timed out');
    expect.soft(send.mock.calls[0][2]).not.toHaveProperty('windowPoll');
    expect(reader.finalize('inspection')).toBe(!moved);
  });

  it('never forwards the probe flag to the proxy', async () => {
    const { reader, reply, view } = setup();
    const send = vi.spyOn(view, 'sendDapRequest');
    const probe = reader.sendDapRequest('threads', {}, { probe: true });
    reply();
    await probe;
    expect(send.mock.calls[0][2]).not.toHaveProperty('probe');
  });
});
