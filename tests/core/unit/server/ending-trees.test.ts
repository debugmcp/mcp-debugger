import { buildToolDefinitions } from '../../../../src/server/tool-schemas.js';
import { ChildProcess } from 'node:child_process';
import { ChildProxyView } from '../../../../src/proxy/child-proxy-view.js';
import { THROWAWAY_RELEASE_TIMEOUT_MS } from '../../../../src/proxy/throwaway-release.js';
import type { ChildConnections } from '../../../../src/proxy/child-connections.js';
import { AdapterRegistry } from '../../../../src/adapters/adapter-registry.js';
import { event, response } from '../../../test-utils/helpers/scripted-dap-adapter.js';
import { once } from 'node:events';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MockAdapterPolicy, PythonAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { requireScheduleBuild, StopSchedule } from '../../../test-utils/helpers/stop-schedule.js';
import { overridePolicy } from '../session/session-manager-test-utils.js';

// Keep production dispatch and transport, without piping the in-process
// worker and every per-session logger to the same console/file transport.
vi.mock('../../../../src/utils/logger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/utils/logger.js')>(),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}));
beforeAll(() => requireScheduleBuild('scripted'));
let s: StopSchedule;
beforeEach(() => {
  s = new StopSchedule();
});
afterEach(async () => {
  vi.useRealTimers();
  await s.close();
});
function policy(overrides: Partial<AdapterPolicy>) {
  s.policy = { ...MockAdapterPolicy, ...overrides };
  overridePolicy(s.manager, overrides);
  vi.spyOn(s.manager as unknown as { selectPolicy(): AdapterPolicy }, 'selectPolicy').mockReturnValue(s.policy);
}

async function root(borrowed = true, js = false) {
  await s.open();
  policy({
    childAdoption: { ...PythonAdapterPolicy.childAdoption!, ...(js && {
      closeChild: 'release' as const, releaseLever: 'throwaway-attach' as const
    }) },
    getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior,
    getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true })
  });
  if (!borrowed) return s.launch();
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue(undefined);
  expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
}

async function tree(borrowed = true, js = false) {
  await root(borrowed, js);
  const adopted = once(s.manager, 'child-session-adopted');
  const child = s.dap.reportChild();
  const [id] = await adopted;
  const member = s.manager.getSession(id)!;
  return { child, member, id, ending: member.ending! };
}

const connections = () => (s.worker as unknown as { childConnections: ChildConnections }).childConnections;
const frames = (peer = s.dap) => peer.requests.filter(r => r.command === 'disconnect').map(r => r.arguments.terminateDebuggee);
const confirmed = 'The debug adapter confirmed the detach in its response; the server did not ask it to end the process.';
const refusal = 'Release not confirmed: the debug adapter refused the request.';

it.each([true, false])('trace 6 child terminated, borrowed=%s', async borrowed => {
  const { member, child } = await tree(borrowed);
  const eof = child.eof;
  child.send(event('terminated'));
  await eof;
  expect(frames(child)).toEqual(borrowed ? [] : [true]);
  expect(member.ending?.first?.kind).toBe('terminated');
  expect(frames()).toEqual([]);
});

it('A2 overlapping child closes join even with different intent', async () => {
  const { id, child } = await tree();
  const held = child.hold('disconnect');
  const first = connections().close(id, { terminateDebuggee: false });
  const request = await held;
  const second = connections().close(id, { terminateDebuggee: true });
  child.send(response(request, {}, 'busy'));
  expect(await second).toEqual(await first);
  expect(await first).toMatchObject({ closed: true, disconnect: { kind: 'detach', outcome: 'refused', written: true } });
  expect(frames(child)).toEqual([false]);
});

it.each([true, false])('A2 cancel during attach, throwaway=%s', async js => {
  await root(true, js);
  const close = vi.spyOn(connections(), 'close');
  const child = s.dap.reportChild();
  if (js) child.refuseDisconnectBeforeConfigurationDone = true;
  await child.hold('attach');
  const member = s.manager.getAllSessions().find(row => row.id !== s.id)!;
  const answer = await s.call('close_debug_session', { sessionId: member.id });
  // Adoption already took the report. Only the connection owns its release.
  expect(close.mock.calls[0][1].reportId).toBeUndefined();
  await vi.waitFor(() => {
    expect(s.dap.replies.map(r => [r.command, r.success])).toEqual([['startDebugging', js]]);
    if (js) expect(frames(s.dap.connections[2])).toEqual([false]);
  });
  expect(s.dap.connections).toHaveLength(js ? 3 : 2);
  expect(frames(child)).toEqual(js ? [] : [false]);
  expect(frames()).toEqual([]);
  expect(JSON.parse(answer)).toEqual({ success: true, released: true, message: 'Closed debug session: session-1. ' + confirmed });
});

it.each(['close', 'detach', 'idle', 'single'])('E19/E21 refusal via %s', async mode => {
  const { child, id, ending } = await tree();
  const held = child.hold('disconnect');
  const result = mode === 'idle' ? s.manager.sweepIdle(1000, { now: Date.now() + 60000 })
    : mode === 'detach' ? s.call('detach_from_process')
    : s.call('close_debug_session', { sessionId: mode === 'single' ? id : s.id });
  child.send(response(await held, {}, 'busy'));
  const answer = await result;
  const fields = { message: refusal, detail: 'busy', warning: refusal };
  const rootAnswer = { message: confirmed, released: true, warning: 'Child session session-1. ' + refusal, detail: 'busy' };
  if (mode === 'detach') {
    expect(JSON.parse(String(answer))).toEqual({ success: true, state: 'stopped', ...rootAnswer, data: rootAnswer });
    expect(JSON.parse(await s.call('wait_for_stop', { sessionId: id }))).toEqual({
      success: true, state: 'stopped', ...fields, sessionId: 'session-1'
    });
    const row = (index: number, reason: string) => ({
      id: 'session-' + index, language: 'mock', state: 'stopped', createdAt: expect.any(String), updatedAt: expect.any(String),
      lastStop: { reason, threadId: 1, timestamp: 0 }, idleMs: expect.any(Number)
    });
    expect(JSON.parse(await s.call('list_debug_sessions'))).toEqual({ success: true, count: 2, sessions: [
      { ...row(0, 'entry'), name: expect.any(String), message: confirmed, released: true },
      { ...row(1, 'breakpoint'), name: 'Child', parentSessionId: 'session-0', ...fields }
    ] });
  } else if (mode === 'idle') {
    const expiry = s.manager.idleExpiryOf(id, undefined)!;
    const when = new Date(expiry.closedAt).toISOString();
    const seconds = Math.round(expiry.idleMs / 1000);
    const definitions = buildToolDefinitions({ supportedLanguages: ['mock'], environment: s.server.environment });
    for (const { name, inputSchema } of definitions) {
      if (!Object.hasOwn(inputSchema.properties ?? {}, 'sessionId')) continue;
      const required = Object.fromEntries((inputSchema.required ?? []).map(key => [key, '1']));
      expect(JSON.parse(await s.call(name, { ...required, sessionId: id })), name).toEqual({
        success: false, closedBy: 'idle-policy',
        error: `Session session-1 (in the tree of session-0) was closed by the idle policy at ${when}: no tool call named it or its tree for ${seconds} s (the window is 1 s, MCP_DEBUG_SESSION_IDLE_MS=1000). ${refusal} Create a new session to continue.`
      });
    }
  } else {
    expect(JSON.parse(String(answer))).toEqual(mode === 'single'
      ? { success: true, ...fields, message: 'Closed debug session: session-1. ' + refusal }
      : { success: true, ...rootAnswer, message: 'Closed debug session: session-0. ' + confirmed, childrenClosed: 1 });
  }
  expect(frames(child)).toEqual([false]);
  expect(ending.acts).toContainEqual(expect.objectContaining({ outcome: 'refused' }));
  if (mode === 'idle') {
    expect(s.manager.idleExpiryOf(id, undefined)).toMatchObject({ outcome: 'unconfirmed' });
    expect(s.manager.idleExpiryOf(s.id, undefined)).toMatchObject({ outcome: 'released' });
  }
});

it('E20 already exited child is excluded from release', async () => {
  const { child, member, id } = await tree();
  const eof = child.eof;
  child.send(event('exited', { exitCode: 2 }), event('terminated'));
  await eof;
  const fields = { message: 'The program exited with code 2.', processEnded: true, exitCode: 2 };
  expect(JSON.parse(await s.call('wait_for_stop', { sessionId: id }))).toEqual({
    success: true, state: 'stopped', sessionId: 'session-1', ...fields
  });
  const close = vi.spyOn(s.manager, 'closeSessionReporting');
  expect(JSON.parse(await s.call('close_debug_session'))).toEqual({
    success: true, childrenClosed: 1, released: true, message: 'Closed debug session: session-0. ' + confirmed
  });
  const report = await close.mock.results[0].value;
  expect(report.releasedSessionIds).toEqual([s.id]);
  expect(member.ending?.firstExit?.code).toBe(2);
  expect(frames(child)).toEqual([]);
});

it('E22 launched tree records requests', async () => {
  s.adapterProcess = new ChildProcess();
  const { child, ending } = await tree(false, true);
  const record = s.manager.getSession(s.id)!.ending!;
  const answer = await s.call('close_debug_session');
  expect(JSON.parse(answer)).toEqual({ success: true, childrenClosed: 1,
    message: "Closed debug session: session-0. The server requested termination. The debug adapter answered the request. The program's exit was not observed. The server requested shutdown of the adapter process tree." });
  expect(ending.acts).toEqual([expect.objectContaining({ kind: 'detach', outcome: 'answered', written: true })]);
  expect(frames(child)).toEqual([false]);
  expect(frames()).toEqual([true]);
  expect(record.acts).toContainEqual({ kind: 'tree-shutdown', outcome: 'requested' });
  expect(ending.firstExit).toBeUndefined();
});

for (const tool of ['close_debug_session', 'detach_from_process'] as const) {
  it.each(['exit', 'accepted', 'rejected', 'threw'])(`E23 ${tool} escalation %s`, async mode => {
    await s.open();
    await s.launch();
    const record = s.manager.getSession(s.id)!.ending!;
    const ipc = s.ipc as typeof s.ipc & { send(cmd: { cmd: string }): void };
    const send = ipc.send.bind(ipc);
    Object.assign(s.proxy, { stopTimeoutMs: 1 });
    Object.assign(ipc, {
      send(command: { cmd: string }) {
        if (command.cmd !== 'terminate') send(command);
      },
      kill() {
        if (mode === 'threw') throw Error('blocked');
        if (mode === 'exit') ipc.emit('exit', null, 'SIGKILL');
        return mode !== 'rejected';
      }
    });
    const result = JSON.parse(await s.call(tool, tool === 'detach_from_process' ? { terminateProcess: true } : {}));
    const success = mode === 'exit' || mode === 'accepted';
    const data = {
      // The final worker status is withheld, so the physical act is unknown.
      message: (tool === 'detach_from_process'
        ? 'Termination request: the server did not record a reply to the termination request. '
        : "Closed debug session: session-0. Debugging ended; the process's fate was not observed. ") +
        (success ? `The server requested a forced stop of the server helper process; its exit was ${mode === 'exit' ? '' : 'not '}observed.`
          : 'The server could not force the server helper process to stop.'),
      ...(!success && {
        detail: 'the server could not stop the server helper process' + (mode === 'threw' ? '\nError: blocked' : ''),
        warning: 'Stopping the debugger failed: the session was removed all the same, and whether its connection to the adapter was closed is not known'
      })
    };
    expect(result).toEqual(tool === 'detach_from_process'
      ? { success, state: 'stopped', ...data, data } : { success, ...data });
    expect(await s.proxy.stop()).toMatchObject({ kill: mode === 'exit' ? 'accepted' : mode, exitObserved: mode === 'exit' });
    expect(record.acts).toContainEqual(expect.objectContaining({ kind: 'kill', outcome: mode === 'exit' ? 'accepted' : mode }));
  });
}

it('A2 cancel after configurationDone chooses only the bound socket', async () => {
  await root(true, true);
  const child = s.dap.reportChild();
  await child.hold('configurationDone');
  const member = s.manager.getAllSessions().find(row => row.id !== s.id)!;
  await s.call('close_debug_session', { sessionId: member.id });
  await s.call('close_debug_session');
  expect(frames(child)).toEqual([false]);
  expect(s.dap.replies.map(r => r.success)).toEqual([true]);
  expect(s.dap.connections).toHaveLength(2);
});

it('E21 a failed child stop has its own reason', async () => {
  const { member, id } = await tree();
  vi.spyOn(member.proxyManager!, 'stop').mockRejectedValueOnce(Error('blocked'));
  await s.manager.sweepIdle(1000, { now: Date.now() + 60000 });
  expect(s.manager.idleExpiryOf(id, undefined)).toMatchObject({ outcome: 'unconfirmed', stopFailed: 'blocked' });
  expect(s.manager.idleExpiryOf(s.id, undefined)?.outcome).toBe('released');
});

it.each(['terminated', 'silence', 'exit'])('child disconnect on its own socket, %s', async mode => {
  const { id, child, ending } = await tree(mode !== 'exit');
  const held = child.hold('disconnect');
  const answer = s.call('close_debug_session', { sessionId: id });
  const request = await held;
  if (mode === 'terminated') child.send(event('terminated'));
  if (mode === 'exit') child.send(event('exited', { exitCode: 7 }), response(request));
  const result = JSON.parse(await answer);
  expect(frames(child)).toEqual([mode === 'exit']);
  expect(ending.acts).toHaveLength(1);
  if (mode === 'exit') {
    expect(result).toEqual({ success: true, processEnded: true, exitCode: 7,
      message: 'Closed debug session: session-1. The server requested termination. The program exited with code 7. The debug adapter answered the request. Whether the program exited because of this request or on its own was not observed.' });
  } else if (mode === 'terminated') {
    expect(result).toEqual({ success: true, released: true, connectionClosedBy: 'server',
      message: 'Closed debug session: session-1. ' + confirmed.replace('in its response', 'by ending the session (terminated)') });
  } else {
    const warning = 'Release not confirmed: no answer (the server closed the connection).';
    expect(result).toEqual({ success: true, connectionClosedBy: 'server', warning, message: 'Closed debug session: session-1. ' + warning });
  }
});

it('trace 6 error without a terminal event leaves the socket for the borrowed close', async () => {
  const { member, child, id } = await tree();
  member.proxyManager!.emit('error', Error('child failed'));
  await member.pendingProxyStop;
  expect(frames(child)).toEqual([]);
  await s.call('close_debug_session', { sessionId: id });
  expect(frames(child)).toEqual([false]);
});

it('A2 childClose and worker closeAll join the held detach', async () => {
  const { child, id } = await tree();
  const held = child.hold('disconnect');
  const close = connections().close(id, { terminateDebuggee: false });
  const request = await held;
  const shutdown = connections().closeAll('test');
  const joined = connections().close(id, { terminateDebuggee: true });
  child.send(response(request));
  await shutdown;
  expect(await joined).toEqual(await close);
  expect(frames(child)).toEqual([false]);
});

it('Dart refused terminate and answered disconnect remain separate', async () => {
  await s.open();
  policy({ terminateBeforeDisconnect: true });
  await s.launch();
  Object.assign(s.worker, { adapterCapabilities: { supportsTerminateRequest: true } });
  const held = s.dap.hold('terminate');
  const answer = s.call('close_debug_session');
  s.dap.send(response(await held, {}, 'busy'));
  expect(JSON.parse(await answer)).toEqual({ success: true, detail: 'busy',
    message: "Closed debug session: session-0. The server requested termination. The debug adapter answered the request. The program's exit was not observed. The adapter refused the separate DAP terminate request." });
});

it('trace 6 detach consumes a deferred error reap without sending a terminating disconnect', async () => {
  const { member, child } = await tree();
  member.proxyManager!.emit('error', Error('child failed'));
  await member.pendingProxyStop;
  const result = JSON.parse(await s.call('detach_from_process'));
  expect(result.childrenReleased).toBe(1);
  expect(frames(child)).toEqual([false]);
  expect(member.ending?.acts).toContainEqual(expect.objectContaining({ outcome: 'answered', kind: 'detach' }));
});

it('a child termination refusal is visible on the launched tree close', async () => {
  const { child } = await tree(false);
  const held = child.hold('disconnect');
  const result = s.call('close_debug_session');
  child.send(response(await held, {}, 'busy'));
  expect(JSON.parse(await result)).toEqual({
    success: true, childrenClosed: 1, detail: 'busy',
    message: "Closed debug session: session-0. The server requested termination. The debug adapter answered the request. The program's exit was not observed.",
    warning: 'Child session session-1. Termination not confirmed: the debug adapter refused the request.'
  });
});

it('a child response followed by terminated in the same read still confirms the detach', async () => {
  const { child, id } = await tree();
  const held = child.hold('disconnect');
  const result = s.call('close_debug_session', { sessionId: id });
  child.send(response(await held), event('terminated'));
  expect(JSON.parse(await result)).toEqual({ success: true, message: 'Closed debug session: session-1. ' + confirmed, released: true });
});

it('a launched child with release policy records a release intent', async () => {
  const { ending, id } = await tree(false, true);
  expect(JSON.parse(await s.call('close_debug_session', { sessionId: id }))).toEqual({
    success: true, released: true, message: 'Closed debug session: session-1. ' + confirmed
  });
  expect(ending.stopRequest?.kind).toBe('release');
});

it('E19 acknowledged and refused siblings retain distinct outcomes through detach and later close', async () => {
  const { id, child } = await tree();
  const adopted = once(s.manager, 'child-session-adopted');
  const sibling = s.dap.reportChild();
  const [second] = await adopted;
  const held = child.hold('disconnect');
  const result = s.call('detach_from_process');
  child.send(response(await held, {}, 'busy'));
  const data = { message: confirmed, released: true, childrenReleased: 1,
    detail: 'busy', warning: 'Child session session-1. ' + refusal };
  expect(JSON.parse(await result)).toEqual({ success: true, state: 'stopped', ...data, data });
  expect(JSON.parse(await s.call('wait_for_stop', { sessionId: second }))).toEqual({
    success: true, state: 'stopped', sessionId: 'session-2', released: true, message: confirmed
  });
  const closed = await s.manager.closeSessionReporting(s.id);
  expect(closed.releasedSessionIds).toContain(second);
  expect(closed.releasedSessionIds).not.toContain(id);
  expect(frames(child)).toEqual([false]);
  expect(frames(sibling)).toEqual([false]);
});

it('E22 terminating detach records tree shutdown without attributing an exit', async () => {
  s.adapterProcess = new ChildProcess();
  const { child } = await tree(false, true);
  const data = { childrenClosed: 1, message: "The server requested termination. The debug adapter answered the request. The program's exit was not observed. The server requested shutdown of the adapter process tree." };
  expect(JSON.parse(await s.call('detach_from_process', { terminateProcess: true }))).toEqual({
    success: true, state: 'stopped', data, ...data
  });
  expect(frames(child)).toEqual([false]);
  expect(frames()).toEqual([true]);
});

it('E22 idle expiry reports only the detach acknowledgement for a launched child', async () => {
  s.adapterProcess = new ChildProcess();
  const { child, id } = await tree(false, true);
  await s.manager.sweepIdle(1000, { now: Date.now() + 60000 });
  const expiry = s.manager.idleExpiryOf(id, undefined)!;
  expect(expiry.outcome).toBe('released');
  expect(JSON.parse(await s.call('wait_for_stop', { sessionId: id }))).toEqual({
    success: false, closedBy: 'idle-policy',
    error: `Session session-1 (in the tree of session-0) was closed by the idle policy at ${new Date(expiry.closedAt).toISOString()}: no tool call named it or its tree for ${Math.round(expiry.idleMs / 1000)} s (the window is 1 s, MCP_DEBUG_SESSION_IDLE_MS=1000). The adapter confirmed the detach for this session. Create a new session to continue.`
  });
  expect(frames(child)).toEqual([false]);
  expect(frames()).toEqual([true]);
});

it.each(['close_debug_session', 'detach_from_process'])('E19 child stop fails before forwarding via %s', async tool => {
  const { member } = await tree();
  vi.spyOn(member.proxyManager!, 'stop').mockRejectedValueOnce(Error('blocked'));
  const answer = JSON.parse(await s.call(tool));
  const warning = 'Child session session-1. Release not confirmed: stopping the child connection failed.';
  const fields = { message: confirmed, released: true, detail: 'blocked', warning };
  expect(answer).toEqual(tool === 'detach_from_process'
    ? { success: true, state: 'stopped', ...fields, data: fields }
    : { success: true, ...fields, childrenClosed: 1, message: 'Closed debug session: session-0. ' + confirmed,
      warning: warning + ' Stopping the debugger failed: the session was removed all the same, and whether its connection to the adapter was closed is not known' });
});


it('a child disconnect reply past the cleanup budget cannot confirm a release before the timer runs', async () => {
  const { id, child, ending } = await tree();
  const held = child.hold('disconnect');
  const answer = s.call('close_debug_session', { sessionId: id });
  const request = await held;
  const clock = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(process.hrtime.bigint() + 1500000000n);
  try {
    child.send(response(request));
    const warning = 'Release not confirmed: no answer (the server closed the connection).';
    expect(JSON.parse(await answer)).toEqual({
      success: true, connectionClosedBy: 'server', warning, message: 'Closed debug session: session-1. ' + warning
    });
    expect(ending.acts).toMatchObject([{ kind: 'detach', outcome: 'no-answer', written: true }]);
  } finally {
    clock.mockRestore();
  }
});

/**
 * The order of a tree's ends through the real worker, IPC and session layer
 * (issue #1541). The scripted adapter has no CDP socket, so a child's held
 * end is made the way any held end is: a slot of one of its descendants that
 * the worker's shared scheduler still has pending.
 */
type Ends = { enqueue(slot: { key: string; ancestors: readonly string[]; work: 'end'; ready: () => Promise<void>; release: () => void }): Promise<void>; pendingCount(): number };
const treeEnds = () => (s.worker as unknown as { treeEnds: Ends }).treeEnds;
function holdBehindADescendantOf(sessionId: string): () => void {
  let resolve!: () => void;
  const held = new Promise<void>((r) => { resolve = r; });
  treeEnds().enqueue({ key: 'stalled-descendant', ancestors: [sessionId, s.id], work: 'end', ready: () => held, release: () => undefined });
  return resolve;
}

it('a child whose end the worker read before the root\'s is stopped in the store when the root\'s end is applied, even while that end was held (issue #1541)', async () => {
  const { child, id } = await tree();
  const stoppedAt: string[] = [];
  const core = s.manager as unknown as { _updateSessionState(session: { id: string }, state: string, ...rest: unknown[]): void };
  const update = core._updateSessionState.bind(s.manager);
  vi.spyOn(core, '_updateSessionState').mockImplementation((session, state, ...rest) => {
    if (state === 'stopped') stoppedAt.push(session.id === s.id ? 'root' : session.id === id ? 'child' : session.id);
    return update(session, state, ...rest);
  });
  const release = holdBehindADescendantOf(id);
  child.send(event('terminated'));
  await vi.waitFor(() => expect(treeEnds().pendingCount()).toBe(2));
  s.dap.send(event('terminated'));
  await vi.waitFor(() => expect(treeEnds().pendingCount()).toBe(3));
  expect(stoppedAt).toEqual([]);

  release();
  await vi.waitFor(() => expect(stoppedAt).toContain('root'));
  expect(stoppedAt.slice(0, 2)).toEqual(['child', 'root']);
  // The contract the agent reads: the root's end answer lists the child stopped.
  expect(JSON.parse(await s.call('wait_for_stop', { sessionId: s.id }))).toMatchObject({
    success: true, state: 'stopped', children: [{ sessionId: 'session-1', state: 'stopped', parentSessionId: 'session-0' }]
  });
});

it("a sibling's end is not held behind a stalled one, so its row frees the child-session cap for the next report (issue #1541)", async () => {
  const environment = (s.manager as unknown as { environment: { get(key: string): string | undefined } }).environment;
  const get = environment.get.bind(environment);
  vi.spyOn(environment, 'get').mockImplementation((key: string) => (key === 'DEBUG_MCP_MAX_CHILD_SESSIONS' ? '2' : get(key)));
  const { child: first, id: firstId } = await tree();
  const adoptedSecond = once(s.manager, 'child-session-adopted');
  const second = s.dap.reportChild();
  const [secondId] = await adoptedSecond;

  // The first child's end is held (a stalled descendant); the second ends at once.
  const releaseFirst = holdBehindADescendantOf(firstId);
  first.send(event('terminated'));
  second.send(event('terminated'));
  await vi.waitFor(() => expect(s.manager.getSession(secondId)?.state).toBe('stopped'));
  expect(s.manager.getSession(firstId)?.state).not.toBe('stopped');

  // One live child under a cap of two: the next report is adopted, not released.
  const adoptedThird = once(s.manager, 'child-session-adopted');
  s.dap.reportChild();
  const [thirdId] = await adoptedThird;
  expect(s.manager.getSession(thirdId)?.parentSessionId).toBe(s.id);
  expect(JSON.parse(await s.call('list_debug_sessions')).sessions.filter((row: { parentSessionId?: string }) => row.parentSessionId)).toHaveLength(3);

  // The held end still lands once its descendant's work is done, and nothing stays queued.
  releaseFirst();
  await vi.waitFor(() => expect(s.manager.getSession(firstId)?.state).toBe('stopped'));
  await vi.waitFor(() => expect(treeEnds().pendingCount()).toBe(0));
});

it('unbound throwaway connect failure records not-sent and says connection unavailable, not no reply (issue #1543)', async () => {
  await root(true, true);
  const child = s.dap.reportChild();
  child.refuseDisconnectBeforeConfigurationDone = true;
  await child.hold('attach');
  const member = s.manager.getAllSessions().find(row => row.id !== s.id)!;
  const ending = s.manager.getSession(member.id)!.ending!;
  s.dap.stopListening();

  const answer = JSON.parse(await s.call('close_debug_session', { sessionId: member.id }));
  const warning = 'Release not confirmed: the connection was unavailable.';
  expect(answer).toEqual({
    success: true,
    warning,
    detail: expect.stringMatching(/ECONNREFUSED|connect/i),
    message: `Closed debug session: session-1. ${warning}`
  });
  expect(answer.released).toBeUndefined();
  expect(ending.acts).toContainEqual(expect.objectContaining({
    kind: 'detach', connection: 'child', written: false, outcome: 'not-sent'
  }));
});

it('unbound throwaway that attaches but gets no disconnect answer warns no answer, not confirmed (issue #1543)', async () => {
  await root(true, true);
  const child = s.dap.reportChild();
  child.refuseDisconnectBeforeConfigurationDone = true;
  await child.hold('attach');
  const member = s.manager.getAllSessions().find(row => row.id !== s.id)!;
  const ending = s.manager.getSession(member.id)!.ending!;
  s.dap.onConnection = (peer) => {
    void peer.hold('disconnect').then(() => peer.drop());
  };

  const answer = JSON.parse(await s.call('close_debug_session', { sessionId: member.id }));
  const warning = 'Release not confirmed: no answer (the adapter closed the connection).';
  expect(answer).toEqual({
    success: true,
    connectionClosedBy: 'adapter',
    warning,
    message: `Closed debug session: session-1. ${warning}`
  });
  expect(answer.released).toBeUndefined();
  expect(ending.acts).toContainEqual(expect.objectContaining({
    kind: 'detach', connection: 'child', written: true, outcome: 'no-answer', closedBy: 'adapter'
  }));
});

it('unbound throwaway slower than the childClose backstop returns stop-failed warning without claiming released (issue #1543 N-3)', async () => {
  await root(true, true);
  const child = s.dap.reportChild();
  child.refuseDisconnectBeforeConfigurationDone = true;
  await child.hold('attach');
  const member = s.manager.getAllSessions().find(row => row.id !== s.id)!;
  let heldThrowawayAttach!: { peer: typeof child; req: Parameters<typeof response>[0] };
  s.dap.onConnection = (peer) => {
    void peer.hold('attach').then((req) => { heldThrowawayAttach = { peer, req }; });
  };
  // Shrink the parent backstop margin so effectiveTimeoutMs = 5000 + (-4800) = 200 ms.
  (s.manager.getSession(s.id)!.proxyManager as unknown as { dapParentMarginMs: number }).dapParentMarginMs = -4800;

  try {
    const answer = JSON.parse(await s.call('close_debug_session', { sessionId: member.id }));
    expect(answer).toEqual({
      success: false,
      detail: expect.stringContaining("Debug adapter did not respond to 'childClose' request within"),
      warning: 'Release not confirmed: stopping the child connection failed. Stopping the debugger failed: the session was removed all the same, and whether its connection to the adapter was closed is not known',
      message: 'Closed debug session: session-1. Release not confirmed: stopping the child connection failed.'
    });
    expect(answer.released).toBeUndefined();
  } finally {
    if (heldThrowawayAttach) {
      heldThrowawayAttach.peer.send(response(heldThrowawayAttach.req), event('initialized', {}));
    }
  }
});

it('a tree close accounts for descendants deepest first', async () => {
  const { child, id } = await tree();
  const adopted = once(s.manager, 'child-session-adopted');
  child.reportChild();
  const [grandchild] = await adopted;
  const report = await s.manager.closeSessionReporting(s.id);
  expect(report.closedSessionIds).toEqual([grandchild, id, s.id]);
  expect(report.childrenClosed).toBe(2);
});

it('a borrowed child exiting during idle detach keeps its own outcome', async () => {
  const { child, id } = await tree();
  const close = vi.spyOn(s.manager, 'closeSessionReporting');
  const held = child.hold('disconnect');
  const sweep = s.manager.sweepIdle(1000, { now: Date.now() + 60000 });
  child.send(event('exited', { exitCode: 7 }), response(await held));
  await sweep;
  const report = await close.mock.results[0].value;
  expect(report.releasedSessionIds).toEqual([s.id]);
  expect(report.childAnswers?.get(id)).toMatchObject({
    processEnded: true, exitCode: 7, message: 'The program exited with code 7.'
  });
  expect(frames(child)).toEqual([false]);
  expect(s.manager.idleExpiryOf(id, undefined)?.outcome).toBe('ended');
  expect(s.manager.idleExpiryOf(s.id, undefined)?.outcome).toBe('released');
});

async function beforeAdoption(borrowed: boolean, js = false) {
  await root(borrowed, js);
  const original = ChildProxyView.prototype.adopt;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const adopt = vi.spyOn(ChildProxyView.prototype, 'adopt').mockImplementationOnce(async function (this: ChildProxyView, ...args) {
    await gate;
    return original.apply(this, args);
  });
  const child = s.dap.reportChild();
  await vi.waitFor(() => expect(adopt).toHaveBeenCalledOnce());
  const member = s.manager.getAllSessions().find(row => row.id !== s.id)!;
  return { child, id: member.id, ending: s.manager.getSession(member.id)!.ending!, resume };
}

it.each([false, true])('Python child close before adoption, borrowed=%s', async borrowed => {
  const { child, id, ending, resume } = await beforeAdoption(borrowed);
  try {
    const answer = JSON.parse(await s.call('close_debug_session', { sessionId: id }));
    const warning = borrowed ? 'Release not confirmed: no detach was sent.'
      : 'Termination not confirmed: no termination request was sent.';
    expect(child.requests).toEqual([]);
    expect(ending.acts).toEqual([{ kind: borrowed ? 'detach' : 'terminate-disconnect',
      connection: 'child', outcome: 'unknown', written: false }]);
    expect(answer).toEqual({ success: true, warning, message: 'Closed debug session: session-1. ' + warning });
  } finally {
    resume();
  }
  await vi.waitFor(() => expect(s.dap.replies.map(r => r.success)).toEqual([false]));
  expect(child.requests).toEqual([]);
});

it('a successful child close without disconnect evidence leaves the write unknown', async () => {
  const { id, member, ending } = await tree();
  vi.spyOn(member.proxyManager!, 'stop').mockResolvedValueOnce({ closed: true });
  await s.call('close_debug_session', { sessionId: id });
  expect(ending.acts).toStrictEqual([{ kind: 'detach', connection: 'child', outcome: 'unknown' }]);
});

it.each([true, false])('js-debug child close before adoption waits for release, borrowed=%s', async borrowed => {
  const { child, id, ending, resume } = await beforeAdoption(borrowed, true);
  const held = child.hold('disconnect');
  const release = vi.spyOn(s.proxy, 'sendDapRequest');
  const send = vi.spyOn(s.proxy, 'sendDapRequestAs');
  try {
    const close = s.call('close_debug_session', { sessionId: id });
    const request = await Promise.race([held, close.then(() => { throw Error('close answered before disconnect'); })]);
    child.send(response(request, {}, borrowed ? undefined : 'busy'));
    const answer = JSON.parse(await close);
    expect(send.mock.calls.find(([, command]) => command === 'childClose')?.[3]?.timeoutMs)
      .toBe(THROWAWAY_RELEASE_TIMEOUT_MS);
    expect(answer).toEqual(borrowed
      ? { success: true, released: true, message: 'Closed debug session: session-1. ' + confirmed }
      : { success: true, warning: refusal, detail: 'busy', message: 'Closed debug session: session-1. ' + refusal });
    expect(ending.acts).toMatchObject([{ kind: 'detach', written: true, outcome: borrowed ? 'answered' : 'refused' }]);
  } finally {
    resume();
  }
  await new Promise(resolve => setImmediate(resolve));
  expect(release.mock.calls.map(([command]) => command)).not.toContain('childRelease');
  await connections().releaseAllHeld('worker shutdown');
  expect(frames(child)).toEqual([false]);
  expect(s.dap.connections).toHaveLength(2);
});
