/**
 * ProxyManager under a Deadline: the paths the deadline's own structure does
 * not prove (issue #1339). Whether a response is still wanted is asked of
 * the deadline (`held()`) before the response touches anything, on the
 * child's route as on the root's; a `stopped` event is the engine's own
 * evidence and is applied whatever became of a request; a response after
 * shutdown, or a launch barrier ready after the backstop, answers nothing;
 * and a request without a deadline settles on the same microtask turn as
 * before deadlines existed, when its send throws too.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  deadline,
  type AdapterLaunchBarrier,
  type IFileSystem,
  type ILogger,
  type IProxyProcessLauncher,
  type MonotonicClock
} from '@debugmcp/shared';
import { ProxyManager } from '../../../src/proxy/proxy-manager.js';
import { createInitialState } from '../../../src/dap-core/state.js';

interface DapCommand { cmd: string; sessionId: string; requestId: string; dapCommand: string }

interface Internals {
  pendingDapRequests: Map<string, unknown>;
  dapState: { pendingRequests: ReadonlyMap<string, unknown> };
  activeLaunchBarrier: unknown;
  adapter: unknown;
  handleProxyMessage(message: unknown): void;
  cleanup(): void;
}

function standIn(sendCommand: (command: DapCommand) => void = () => {}): { manager: ProxyManager; internals: Internals } {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ILogger;
  const manager = new ProxyManager(null, {} as IProxyProcessLauncher, {} as IFileSystem, logger);
  const internals = manager as unknown as Record<string, unknown>;
  internals.sessionId = 'root';
  internals.isInitialized = true;
  internals.proxyProcess = { sendCommand: vi.fn(sendCommand), exitCode: null, signalCode: null };
  internals.dapState = createInitialState('root');
  return { manager, internals: internals as unknown as Internals };
}

/** A clock that only the test moves; its timers never run. */
function stillClock(): { clock: MonotonicClock; set: (t: number) => void } {
  let now = 0;
  return { clock: { now: () => now, setTimeout: () => 0, clearTimeout: () => {} }, set: (t) => { now = t; } };
}

const threadsResponse = (command: DapCommand, threadId: number) => ({
  type: 'dapResponse',
  sessionId: command.sessionId,
  requestId: command.requestId,
  success: true,
  response: { type: 'response', seq: 1, request_seq: 1, success: true, command: command.dapCommand, body: { threads: [{ id: threadId, name: 'main' }] } }
});

function barrierThatWaitsFor(ready: Promise<void>): AdapterLaunchBarrier {
  return {
    awaitResponse: false,
    onRequestSent: () => {},
    onProxyStatus: () => {},
    onDapEvent: () => {},
    onProxyExit: () => {},
    waitUntilReady: () => ready,
    dispose: () => {}
  };
}

describe('ProxyManager under a deadline: routing the structure does not prove', () => {
  it('a child\'s response after the backstop goes through held() too: the child\'s thread anchor stays unset', async () => {
    let sent: DapCommand | undefined;
    const { manager, internals } = standIn((command) => { sent = command; });
    const child = manager.createChildView('child');
    const s = stillClock();
    const d = deadline(100, { clock: s.clock });
    const r = manager.sendDapRequestAs('child', 'threads', {}, { deadline: d }).then(() => 'answered', (error: unknown) => error);
    s.set(351);
    internals.handleProxyMessage(threadsResponse(sent!, 7));
    expect(await r).toBeInstanceOf(Error);
    expect(child.getCurrentThreadId()).toBeNull();
    expect({ pending: internals.pendingDapRequests.size, mirror: internals.dapState.pendingRequests.size }).toEqual({ pending: 0, mirror: 0 });
  });

  it('a stopped event after a request was abandoned is still applied: it is the engine\'s own evidence', async () => {
    const { manager, internals } = standIn();
    const s = stillClock();
    const d = deadline(100, { clock: s.clock });
    const r = manager.sendDapRequest('threads', {}, { deadline: d }).then(() => 'answered', (error: unknown) => error);
    s.set(351);
    internals.handleProxyMessage({ type: 'dapEvent', sessionId: 'root', event: 'stopped', body: { reason: 'breakpoint', threadId: 9 } });
    expect(manager.getCurrentThreadId()).toBe(9);
    d.dispose();
    expect(await r).toBeInstanceOf(Error);
  });

  it('a response after shutdown cannot apply its thread, and leaves no record behind', async () => {
    let sent: DapCommand | undefined;
    const { manager, internals } = standIn((command) => { sent = command; });
    const s = stillClock();
    const d = deadline(100, { clock: s.clock });
    const r = manager.sendDapRequest('threads', {}, { deadline: d }).then(() => 'answered', (error: unknown) => error);
    internals.cleanup();
    internals.handleProxyMessage(threadsResponse(sent!, 7));
    await r;
    d.dispose();
    expect(manager.getCurrentThreadId()).toBeNull();
    expect(internals.dapState.pendingRequests.size).toBe(0);
  });

  it('a launch barrier that becomes ready after the backstop cannot answer success', async () => {
    const { manager, internals } = standIn();
    const s = stillClock();
    const d = deadline(100, { clock: s.clock });
    let ready!: () => void;
    internals.adapter = { createLaunchBarrier: () => barrierThatWaitsFor(new Promise<void>((resolve) => { ready = resolve; })) };
    const r = manager.sendDapRequest('launch', {}, { deadline: d }).then(() => 'answered', (error: unknown) => error);
    s.set(351);
    ready();
    expect(await r).toBeInstanceOf(Error);
    expect(internals.activeLaunchBarrier).toBeNull();
  });

  it('without a deadline a request whose send throws settles on the same microtask turn as before the deadline existed', async () => {
    /** The microtask turn on which a promise settles, counted from now. */
    async function turnOf(promise: Promise<unknown>): Promise<number> {
      let turns = 0;
      let at: number | undefined;
      void promise.then(() => { at = turns; }, () => { at = turns; });
      for (let i = 0; i < 20 && at === undefined; i++) {
        turns++;
        await Promise.resolve();
      }
      return at ?? -1;
    }
    // The shape before: an async sendDapRequest returning an async
    // sendDapRequestAs whose pending-request promise rejects in its executor.
    const inner = async (): Promise<void> => new Promise<void>((_resolve, reject) => reject(new Error('IPC failure')));
    const outer = async (): Promise<void> => inner();
    const reference = await turnOf(outer());

    const { manager } = standIn(() => { throw new Error('IPC failure'); });
    expect(await turnOf(manager.sendDapRequest('threads', {}))).toBe(reference);
  });
});
