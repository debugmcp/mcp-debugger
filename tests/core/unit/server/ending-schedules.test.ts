import { ProxyManager } from '../../../../src/proxy/proxy-manager.js';
import { ProxyProcessLauncherImpl } from '../../../../src/implementations/process-launcher-impl.js';
import { classifyEnding } from '../../../../src/session/endings/evidence.js';
import { AdapterRegistry } from '../../../../src/adapters/adapter-registry.js';
import { event, response } from '../../../test-utils/helpers/scripted-dap-adapter.js';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { RubyAdapterPolicy, JsDebugAdapterPolicy, MockAdapterPolicy, PythonAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { program, requireScheduleBuild, StopSchedule } from '../../../test-utils/helpers/stop-schedule.js';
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
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
async function rootRow() {
  return JSON.parse(await s.call('list_debug_sessions')).sessions[0];
}

it('E4c root terminated with a live child', async () => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption,
    getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  const child = s.dap.reportChild();
  const [id] = await adopted;
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  const ended = once(s.proxy, 'terminated');
  s.dap.send(event('terminated'));
  await ended;
  expect(s.manager.getSession(s.id)?.state).toBe('stopped');
  expect(s.manager.getSession(id)?.state).toBe('paused');
  child.send(event('exited', { exitCode: 4 }));
  await vi.waitFor(() => expect(s.manager.getSession(id)?.ending).toMatchObject({
    first: { kind: 'exited', code: 4, source: 'adapter' }, context: { start: 'succeeded' }
  }));
  expect(s.manager.getSession(s.id)?.ending?.first?.kind).toBe('terminated');
});

it.each([undefined, 'refused', 'closed'])('E42 hot restart reply %s after exit', async message => {
  await s.open();
  policy({ restartViaDapRequest: true });
  await s.launch();
  const held = s.dap.hold('restart');
  const answer = s.call('restart_debugging');
  const request = await held;
  if (message === 'closed') {
    const seen = once(s.proxy, 'exited');
    s.dap.send(event('exited', { exitCode: 0 }), event('terminated'));
    await seen;
    await s.dap.close();
  } else s.dap.send(event('exited', { exitCode: 0 }), event('terminated'), response(request, {}, message));
  const reply = JSON.parse(await answer);
  if (message === 'refused') {
    // This refusal reaches the caller before the worker forwards X.
    expect(reply).toMatchObject({ success: false, message: 'The adapter refused the restart request.', detail: 'refused' });
  } else expect(reply).toMatchObject({
    success: !message, exitCode: 0, processEnded: true,
    message: message === 'closed'
      ? 'The program ran to completion (exit code 0) during the restart; the restart request got no answer (the connection closed).'
      : expect.stringContaining('The program ran to completion (exit code 0)')
  });
  await vi.waitFor(async () => expect(await rootRow()).toMatchObject({ state: 'stopped', exitCode: 0 }));
});

it.each(['inside', 'outside', 'native during fallback'])('E9 rdbg status %s', async mode => {
  await s.open();
  const proc = s.adapterProcess = new ChildProcess();
  await s.launch();
  // The script's spawn config has no opt-in. Enable the rdbg policy bit
  // after spawn, retaining the real worker's process status listener.
  Object.assign(s.worker, { adapterExitCodeIsDebuggeeExitCode: true });
  const waiting = gate();
  proc.on('newListener', name => {
    if (name === 'exit' && (s.worker as unknown as { adapterExitSynthesisAttempted: boolean }).adapterExitSynthesisAttempted) waiting.release();
  });
  const ended = gate();
  s.proxy.once('terminated', ended.release);
  s.dap.send(event('terminated'));
  await waiting.wait;
  if (mode === 'native during fallback') {
    // A native X decoded inside the fallback wait wins.
    const decoded = once(s.client, 'exited');
    s.dap.send(event('exited', { exitCode: 9 }));
    await decoded;
    expect(s.worker).toHaveProperty('exitedEventSeen', true);
  }
  if (mode === 'outside') await ended.wait;
  proc.emit('exit', 3, null);
  await vi.waitFor(() => expect(s.manager.getSession(s.id)?.state).toBe('stopped'));
  const row = await rootRow();
  expect(row.state).toBe('stopped');
  if (mode === 'inside') expect(s.manager.getSession(s.id)?.ending).toMatchObject({
    first: { kind: 'terminated' }, context: { start: 'succeeded' }, firstExit: { source: 'adapter-process-status' }
  });
  expect(row.exitCode).toBe(mode === 'outside' ? undefined : mode === 'inside' ? 3 : 9);
});

it.each([false, true])('E36 worker killed, terminated forwarded=%s', async forwarded => {
  await s.open();
  await s.launch();
  const running = once(s.proxy, 'continued');
  s.dap.send(event('continued', { threadId: 1 }));
  await running;
  const entered = gate(), held = gate();
  vi.spyOn(s.worker as unknown as { waitForAdapterStdioDrain(): Promise<void> }, 'waitForAdapterStdioDrain')
    .mockImplementationOnce(() => { entered.release(); return held.wait; });
  const answer = s.call('wait_for_stop', { timeout: 2000 });
  const ended = gate();
  s.proxy.once('terminated', ended.release);
  s.dap.send(event('terminated'));
  await entered.wait;
  if (forwarded) {
    held.release();
    await ended.wait;
  }
  s.ipc.emit('exit', null, 'SIGKILL');
  held.release();
  expect(await answer).not.toMatch(/timed out|pending":true/i);
  expect((await rootRow()).state).toBe(forwarded ? 'stopped' : 'error');
});


it.each(['E4a root', 'E4b adopted child'])('%s never lists adapter status as program code', async mode => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption,
    getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  let id = s.id;
  if (mode.includes('child')) {
    const adopted = once(s.manager, 'child-session-adopted');
    s.dap.reportChild();
    [id] = await adopted;
    await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  }
  s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: true, code: 7 });
  expect(s.manager.getSession(id)?.state).toBe('stopped');
  expect.soft(s.manager.getSession(id)?.exitCode).toBeUndefined();
  expect(s.manager.getSession(id)?.ending?.first).toMatchObject({ kind: 'adapter-exit', code: 7, expected: true });
  if (id !== s.id) expect(s.manager.getSession(id)?.ending).not.toBe(s.manager.getSession(s.id)?.ending);
  if (id === s.id) {
    expect.soft((await rootRow()).exitCode).toBeUndefined();
    expect(await s.call('wait_for_stop')).toMatch(/adapter exited with 7/i);
  }
});

it.each([true, false])('E10 failure after readiness, observed exit=%s', async observed => {
  await s.open();
  const { logger } = s.manager as unknown as { logger: { info(message: string): void } };
  vi.spyOn(logger, 'info').mockImplementation(message => {
    if (String(message).includes('Debugging started for session')) throw Error('failure after readiness');
  });
  const held = s.dap.hold('configurationDone');
  const answer = s.call('start_debugging', { scriptPath: program, dapLaunchArgs: { stopOnEntry: false } });
  s.dap.send(response(await held), ...(observed ? [event('exited', { exitCode: 0 })] : []), event('terminated'));
  const result = JSON.parse(await answer);
  expect(result.success).toBe(false);
  expect(JSON.stringify(result)).toContain('failure after readiness');
  if (!observed) {
    expect(result.state).toBe('stopped');
    const row = await rootRow();
    expect(row.state).toBe('stopped');
    expect(row.exitCode).toBeUndefined();
    expect(await s.call('wait_for_stop')).toMatch(/ended without reporting an exit code/i);
    return;
  }
  expect.soft(result.state).toBe('stopped');
  expect(s.manager.getSession(s.id)?.ending?.details).toContainEqual({ kind: 'start-failed', message: 'failure after readiness' });
  expect(await rootRow()).toMatchObject({ state: 'stopped', exitCode: 0 });
});

it('E11 close preserves error at removal', async () => {
  await s.open();
  await s.launch();
  s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 7 });
  expect(s.manager.getSession(s.id)?.state).toBe('error');
  const { sessionStore } = s.manager as unknown as { sessionStore: { remove(id: string): unknown } };
  const remove = sessionStore.remove.bind(sessionStore);
  let state;
  vi.spyOn(sessionStore, 'remove').mockImplementation(id => {
    state = s.manager.getSession(id)?.state;
    return remove(id);
  });
  await s.call('close_debug_session');
  expect(state).toBe('error');
});

it.each(['adapter', 'worker'])('retains raw %s zero and interrupted bit before normalization', async source => {
  await s.open();
  await s.launch();
  const held = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  await held;
  if (source === 'worker') s.ipc.emit('exit', 0, null);
  else s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 0 });
  await answer;
  expect(s.manager.getSession(s.id)?.ending).toMatchObject({
    first: { kind: source + '-exit', code: 0 }, context: { interrupted: true }
  });
});

async function expectFailedLaunch(result: { success: boolean; state: string }) {
  expect(result).toMatchObject({ success: false, state: 'error' });
  const wait = JSON.parse(await s.call('wait_for_stop'));
  expect(wait.message).toMatch(/launch did not complete/i);
  expect(wait.exitCode).toBeUndefined();
  expect(await rootRow()).toMatchObject({ state: 'error', diagnostics: expect.any(Object) });
}

function adapterStatus(code: number) {
  s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: true, code });
}

it.each(['refused', 'answered', 'unanswered', 'T then X refused', 'X then T refused'])(
  'held launch: %s', async mode => {
    await s.open();
    const held = s.dap.hold('launch');
    const answer = s.call('start_debugging', { scriptPath: program });
    const request = await held;
    const t = event('terminated'), x = event('exited', { exitCode: 3 });
    const frames = mode.startsWith('X') ? [x, t] : mode.startsWith('T') ? [t, x] : [t];
    const sent = forwards();
    const terminal = once(s.proxy, mode.startsWith('X') ? 'exited' : 'terminated');
    s.dap.send(...frames);
    await terminal;
    if (mode !== 'unanswered') s.dap.send(response(request, {}, mode === 'answered' ? undefined : 'refused'));
    const result = JSON.parse(await answer);
    const ending = s.manager.getSession(s.id)!.ending!;
    expect.soft(ending.context.start).toBe('pending');
    expect.soft(ending.first?.kind).toBe(mode.startsWith('X') ? 'exited' : 'terminated');
    expect.soft(classifyEnding(ending).phase).toBe(mode.startsWith('X') ? 'ended' : 'failed');
    if (mode.startsWith('T')) expect.soft(sent.map(([name]) => name)).toEqual(['exited', 'terminated']);
    if (mode.startsWith('T')) {
      expect.soft(classifyEnding(ending).diagnosticExit).toBe(3);
      const row = await rootRow();
      expect(row.state).toBe('error');
      expect(row.exitCode).toBeUndefined();
      expect(row.endNote).toBeUndefined();
    }
    if (!mode.startsWith('X')) {
      expect(startText(result.message)).toBe(mode.startsWith('T')
        ? 'The debug adapter ended the session during the launch handshake; exit code 3 was reported after.'
        : 'The debug adapter ended the session during the launch handshake.');
      return expectFailedLaunch(result);
    }
    expect(result.message).toContain('The program exited with code 3 before the launch was answered.');
    expect(result).toMatchObject({ success: false, state: 'stopped' });
    expect(await rootRow()).toMatchObject({ state: 'stopped', exitCode: 3 });
  });

it('adapter status during configurationDone fails launch', async () => {
  await s.open();
  const held = s.dap.hold('configurationDone');
  const answer = s.call('start_debugging', { scriptPath: program });
  await held;
  adapterStatus(7);
  expect(JSON.parse(await answer)).toMatchObject({ success: false, state: 'stopped' });
  expect(s.manager.getSession(s.id)?.ending?.context.start).toBe('succeeded');
  expect(await s.call('wait_for_stop')).toContain('adapter exited with 7');
});

it.each(['root', 'attach', 'detach 0', 'detach 1', 'step'])('adapter status during %s', async mode => {
  await s.open();
  const code = mode === 'step' ? 7 : mode === 'attach' ? 5 : mode === 'detach 1' ? 1 : 0;
  if (mode === 'root' || mode === 'step') await s.launch();
  else {
    if (mode.startsWith('detach')) s.adapterProcess = new ChildProcess();
    policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }) });
    // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
    expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
  }
  const note = mode.startsWith('detach')
    ? `Release not confirmed: the server cancelled the wait during shutdown. If the adapter belongs to the target (it was listening before this session attached), the target's debug port may have closed with it. Whether the process is still running is not known. The debug adapter exited with ${code}.`
    : `Debugging ended; the process's fate was not observed. The debug adapter exited with ${code}.`;
  if (mode.startsWith('detach')) {
    const held = s.dap.hold('disconnect');
    const answer = s.call('detach_from_process');
    await held;
    s.adapterProcess!.emit('exit', code, null);
    expect(JSON.parse(await answer).message).toBe(note);
  } else if (mode === 'step') {
    const held = s.dap.hold('next');
    const answer = s.call('step_over');
    await held;
    adapterStatus(code);
    expect(JSON.parse(await answer).message).toContain(`The debug adapter exited with ${code}.`);
  } else adapterStatus(code);
  const wait = JSON.parse(await s.call('wait_for_stop'));
  expect(wait.message).toBe(note);
  expect((await rootRow()).message).toBe(note);
  expect(wait.exitCode).toBeUndefined();
});

it('M7 restart pins the new generation exit', async () => {
  await s.open();
  await s.launch();
  const old = s.ipc;
  for (const code of [3, 5]) {
    if (code === 5) {
      expect(JSON.parse(await s.call('restart_debugging')).success).toBe(true);
      old.emit('message', { type: 'dapEvent', sessionId: s.id, event: 'terminated',
        ending: { first: { kind: 'terminated' }, start: 'pending' } });
      expect(s.manager.getSession(s.id)?.ending?.first).toBeUndefined();
    }
    const done = once(s.proxy, 'exited');
    s.dap.send(event('exited', { exitCode: code }), event('terminated'));
    await done;
    expect((await rootRow()).exitCode).toBe(code);
    expect(s.manager.getSession(s.id)?.ending).toMatchObject({
      first: { kind: 'exited', code, source: 'adapter' }, context: { start: 'succeeded' }
    });
  }
});

it.each(['strict', 'record', 'off'])('nonterminal evidence in %s shadow mode', async mode => {
  vi.stubEnv('MCP_STATE_SHADOW', mode);
  try {
    await s.open();
    await s.launch();
    const session = s.manager.getSession(s.id)!;
    const record = session.ending!;
    const { logger } = s.manager as unknown as { logger: { error(message: string): void } };
    const log = vi.spyOn(logger, 'error');
    const stop = vi.spyOn(s.proxy, 'stop');
    record.context = { moving: mode !== 'off' };
    vi.spyOn(record, 'observe').mockImplementationOnce(() => {});
    const emit = () => s.proxy.emit('terminated');
    if (mode === 'strict') {
      expect(emit).toThrow(/nonterminal phase unknown/i);
      expect(session.state).toBe('paused');
    } else {
      emit();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/nonterminal phase (unknown|undefined)/i));
      expect(session.state).toBe('error');
      expect(session.proxyManager).toBeUndefined();
      expect(stop).toHaveBeenCalled();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(['T first', 'reply first', 'socket', 'refusal', 'adapter', 'worker'])('E12 attach %s', async mode => {
  await s.open();
  if (mode === 'adapter') s.adapterProcess = new ChildProcess();
  policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }) });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  const held = s.dap.hold('attach');
  const answer = s.call('attach_to_process', { processId: 4242 });
  const req = await held;
  const wire: unknown[] = [];
  s.ipc.on('message', m => { if (m.ending) wire.push(m.ending.first); });
  const t = event('terminated'), r = response(req);
  if (mode === 'socket') await s.dap.close();
  else if (mode === 'adapter') s.adapterProcess!.emit('exit', 7, null);
  else if (mode === 'worker') s.ipc.emit('exit', 7, null);
  else if (mode === 'refusal') s.dap.send(response(req, {}, 'target refused' + 'x'.repeat(210)));
  else s.dap.send(...(mode === 'T first' ? [t, r] : [r, t]), event('initialized'));
  const result = JSON.parse(await answer);
  const wait = JSON.parse(await s.call('wait_for_stop'));
  const record = s.manager.getSession(s.id)!.ending!;
  if (mode.endsWith('first')) expect(result.message).toMatch(/handshake/);
  expect(wait.exitCode).toBeUndefined();
  expect(result.success).toBe(false);
  const succeeded = mode === 'reply first';
  expect.soft(wait.message).toMatch(succeeded ? /whether the process still runs was not observed/i
    : mode === 'refusal' ? /target refused/ : mode === 'socket' ? /connection closed during the handshake/i
    : mode === 'adapter' ? /adapter/i : mode === 'worker' ? /server helper process/i : /attach did not complete/i);
  expect.soft(wait.state).toBe(succeeded ? 'stopped' : 'error');
  if (mode === 'refusal') {
    expect(wire[0]).toEqual({ kind: 'start-refused', message: 'target refused' + 'x'.repeat(186) });
    expect(wait.message).not.toContain('x'.repeat(187));
    expect(record.startFailure).toBe('target refused' + 'x'.repeat(186));
    expect(wait.message).not.toMatch(/program ended|program exited/i);
  }
  expect(record.first?.kind).toBe(mode === 'refusal' ? 'start-refused' : mode === 'socket' ? 'connection-closed'
    : mode === 'adapter' || mode === 'worker' ? mode + '-exit' : 'terminated');
  expect(record.context.start).toBe(succeeded ? 'succeeded' : mode === 'refusal' ? 'refused' : 'pending');
});

it.each([true, false])('E7b/E7c X after terminating disconnect=%s', async afterWrite => {
  await s.open();
  await s.launch();
  const record = s.manager.getSession(s.id)!.ending!;
  const held = s.dap.hold('disconnect');
  const deliver = () => s.dap.send(event('exited', { exitCode: 0 }), event('terminated'));
  if (!afterWrite) deliver();
  const answer = afterWrite ? s.call('close_debug_session') : undefined;
  const req = await held;
  if (afterWrite) {
    expect(req.arguments).toMatchObject({ terminateDebuggee: true });
    const forwarded = gate();
    s.ipc.on('message', m => { if (m.event === 'exited') forwarded.release(); });
    deliver();
    await forwarded.wait;
  }
  s.dap.send(response(req));
  if (answer) expect(JSON.parse(await answer)).toMatchObject({
    exitCode: 0, processEnded: true, message: 'Closed debug session: session-0. The server requested termination. The program exited with code 0. The debug adapter answered the request. Whether the program exited because of this request or on its own was not observed.'
  });
  expect(record.firstExit).toMatchObject({ code: 0, source: 'adapter', afterWrite });
  expect(classifyEnding(record)).toMatchObject({ phase: 'ended', source: 'adapter', afterWrite, exitCode: 0 });
});

it.each(['console-line', 'exit-file'])('fallback %s', async source => {
  await s.open();
  policy({ debuggeeExitCodeFromOutput: () => 3 });
  await s.launch();
  if (source === 'exit-file') {
    const worker = s.worker as unknown as {
      currentInitPayload: { launchConfig: { env: Record<string, string> } };
      dependencies: { fileSystem: object };
    };
    worker.currentInitPayload.launchConfig.env = { MCP_DEBUGGER_EXITCODE_FILE: 'fake-exit-file' };
    worker.dependencies.fileSystem = { pathExists: async () => true, readFile: async () => '3', remove: async () => {} };
  } else s.dap.send(event('output', { category: 'console', output: 'exit 3' }));
  const done = once(s.proxy, 'exited');
  s.dap.send(event('terminated'));
  await done;
  expect(classifyEnding(s.manager.getSession(s.id)!.ending!)).toMatchObject({
    first: { kind: 'terminated' }, context: { start: 'succeeded' }, source, exitCode: 3
  });
});

it.each([false, true])('synthetic terminating disconnect retains previous write=%s', async written => {
  await s.open();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands: new Set(['disconnect'])
  }) });
  await s.launch();
  const { target } = await s.target();
  if (written) await target.sendRequest('terminate', {});
  vi.spyOn(target, 'sendRequest').mockRejectedValueOnce(Error('DAP client disconnected'));
  expect(await s.client.sendRequest('disconnect', { terminateDebuggee: true })).toMatchObject({ request_seq: -1 });
  expect(target.ending.afterWrite).toBe(written);
  expect(s.client.ending.afterWrite).toBe(false);
  const done = once(s.proxy, 'exited');
  s.dap.child!.send(event('exited', { exitCode: 0 }));
  await done;
  expect(s.manager.getSession(s.id)?.ending?.firstExit?.afterWrite).toBe(written);
});

it('T before the launch was sent is a handshake failure', async () => {
  await s.open();
  const held = s.dap.hold('initialize');
  const answer = s.call('start_debugging', { scriptPath: program });
  await held;
  s.dap.send(event('terminated'));
  await expectFailedLaunch(JSON.parse(await answer));
  expect(s.manager.getSession(s.id)?.ending).toMatchObject({
    first: { kind: 'terminated' }, context: { start: 'not-sent' }
  });
});

function jsPolicy() {
  policy(JsDebugAdapterPolicy);
  void s.dap.hold('initialize').then(req => s.dap.send(response(req), event('initialized')));
}

it.each(['js', 'standard'])('%s worker loss during launch', async mode => {
  await s.open();
  if (mode === 'js') jsPolicy();
  const held = s.dap.hold('launch');
  const answer = s.call('start_debugging', { scriptPath: program });
  await held;
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(s.proxy.startStatus).toBe('pending');
  s.ipc.emit('exit', 0, null);
  await answer;
  expect(JSON.parse(await s.call('wait_for_stop'))).toMatchObject({
    state: 'error', message: expect.stringMatching(/server helper process exited during the handshake/i)
  });
});

it.each([['js', 0], ['js', 1], ['standard', 0], ['standard', 1]] as const)(
  '%s paused then worker exit %i', async (mode, code) => {
    await s.open();
    if (mode === 'js') {
      jsPolicy();
      s.dap.initial = '';
      const held = s.dap.hold('launch');
      const launching = s.launch();
      const req = await held;
      const { child } = await s.target();
      const received = s.decoded('launch');
      s.dap.send(response(req));
      await received;
      child.send(event('stopped', { reason: 'entry', threadId: 1 }));
      await launching;
    } else await s.launch();
    expect(s.manager.getSession(s.id)?.state).toBe('paused');
    expect(s.proxy).toHaveProperty('handshakeRequests', []);
    expect.soft(s.proxy.startStatus).toBe('succeeded');
    s.ipc.emit('exit', code, null);
    const wait = JSON.parse(await s.call('wait_for_stop'));
    expect(wait.state).toBe(code ? 'error' : 'stopped');
    expect(wait.message).toContain(code ? 'Proxy exited unexpectedly (code=1)' : "Debugging ended; the process's fate was not observed. The server helper process exited with 0.");
    expect(wait.message).not.toMatch(/during the handshake/i);
  });

it('worker exit between initialize and attach', async () => {
  await s.open();
  policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: false }) });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  const held = s.dap.hold('initialize');
  const answer = s.call('attach_to_process', { processId: 4242 });
  const req = await held;
  const initialized = gate();
  s.ipc.on('message', m => { if (m.stage === 'response_received' && m.command === 'initialize') initialized.release(); });
  s.dap.send(response(req));
  await initialized.wait;
  expect.soft(s.proxy.startStatus).toBe('not-sent');
  s.ipc.emit('exit', 0, null);
  await answer;
  expect(JSON.parse(await s.call('wait_for_stop'))).toMatchObject({
    state: 'error', message: expect.stringMatching(/server helper process exited during the handshake/i)
  });
});

it('configurationDone interrupted after launch success', async () => {
  await s.open();
  const held = s.dap.hold('configurationDone');
  const answer = s.call('start_debugging', { scriptPath: program });
  await held;
  expect(s.proxy.startStatus).toBe('succeeded');
  s.ipc.emit('exit', 0, null);
  await answer;
  expect(s.manager.getSession(s.id)?.ending?.context).toMatchObject({ interrupted: true, start: 'succeeded' });
  expect(JSON.parse(await s.call('wait_for_stop')).state).toBe('error');
});

it.each([{ code: 'x'.repeat(5000) }, { code: { nested: 'y'.repeat(5000) } }, { code: 3.5 }])(
  'finite exit code only, case %#', async ({ code }) => {
    await s.open();
    await s.launch();
    const sizes: number[] = [];
    s.ipc.on('message', m => { if (m.ending) sizes.push(Buffer.byteLength(JSON.stringify(m.ending))); });
    const done = once(s.proxy, 'exited');
    s.dap.send(event('exited', { exitCode: code }), event('terminated'));
    await done;
    await s.manager.getSession(s.id)?.pendingProxyStop;
    expect(sizes.length).toBeGreaterThan(0);
    expect.soft(Math.max(...sizes)).toBeLessThan(256);
    const expected = typeof code === 'number' ? code : undefined;
    expect.soft(s.manager.getSession(s.id)?.exitCode).toBe(expected);
    expect((await rootRow()).exitCode).toBe(expected);
  });

it.each(['adapter', 'socket', 'refusal', 'stderr'])('launch handshake preserves %s detail', async mode => {
  await s.open();
  if (mode === 'adapter' || mode === 'stderr') s.adapterProcess = new ChildProcess();
  const held = s.dap.hold('launch');
  const answer = s.call('start_debugging', { scriptPath: program });
  const req = await held;
  const wire: unknown[] = [];
  s.ipc.on('message', m => { if (m.ending) wire.push(m.ending.first); });
  if (mode === 'adapter') s.adapterProcess!.emit('exit', 3, null);
  else if (mode === 'socket') await s.dap.close();
  else {
    if (mode === 'stderr') Object.assign(s.worker, { adapterRecentStderr: () => ['parse failed here'] });
    s.dap.send(response(req, {}, 'no such program'));
  }
  await answer;
  const wait = JSON.parse(await s.call('wait_for_stop'));
  expect(wait.state).toBe('error');
  if (mode === 'adapter') {
    expect.soft(wire[0]).toMatchObject({ kind: 'adapter-exit', code: 3 });
    expect(wait.message).toMatch(/adapter exited during the handshake.*code=3/i);
  } else if (mode === 'socket') expect(wait.message).toMatch(/closed during the handshake.*127.0.0.1:/i);
  else {
    expect(wait.message.match(/no such program/g)).toHaveLength(1);
    expect(wait.message).toContain(mode === 'stderr' ? 'parse failed here' : 'direct connect');
  }
});

it('strict shadow accepts expected adapter exit on a terminated carrier', async () => {
  await s.open();
  await s.launch();
  s.ipc.emit('message', { type: 'dapEvent', sessionId: s.id, event: 'terminated', body: {},
    ending: { first: { kind: 'adapter-exit', expected: true, code: 7 }, start: 'succeeded' } });
  expect(s.manager.getSession(s.id)?.state).toBe('stopped');
  const { stateShadow } = s.manager as unknown as { stateShadow: { mismatches(): { site: string }[] } };
  expect(stateShadow.mismatches().filter(m => m.site === 'handleTerminated')).toEqual([]);
});

it('debugpy configuration replies cannot answer the pending launch', async () => {
  await s.open();
  const launch = s.dap.hold('launch');
  const config = s.dap.hold('configurationDone');
  const answer = s.call('start_debugging', { scriptPath: program });
  const req = await launch;
  await s.client.sendRequest('setBreakpoints', { source: { path: program }, breakpoints: [] });
  s.dap.send(event('initialized'));
  s.dap.send(response(await config), event('terminated'), response(req));
  await answer;
  expect(s.manager.getSession(s.id)?.ending?.context.start).toBe('pending');
  expect(await s.call('wait_for_stop')).toMatch(/launch did not complete/i);
});

it('program target decides T before its forwarding chain runs', async () => {
  await s.open();
  policy({ supportsReverseStartDebugging: true });
  await s.launch();
  const { manager, child, target } = await s.target();
  const hold = gate();
  Object.assign(manager, { cdpBridge: {}, bridgeAttachSettled: hold.wait });
  const decoded = once(target, 'event');
  child.send(event('terminated'));
  await decoded;
  hold.release();
  expect(s.client.ending.wire().ending?.first.kind).toBe('terminated');
});

it('rdbg missing initialize reply does not interrupt a later worker exit', async () => {
  await s.open();
  policy({ getInitializationBehavior: RubyAdapterPolicy.getInitializationBehavior });
  const init = s.dap.hold('initialize');
  const launch = s.launch();
  await init;
  const stages: string[] = [];
  s.ipc.on('message', m => {
    if (m.command === 'launch' || m.command === 'attach') stages.push(m.stage + ':' + m.command);
  });
  s.dap.send(event('initialized'));
  await launch;
  expect(s.dap.requests.some(r => r.command === 'attach')).toBe(true);
  expect.soft(stages).toEqual(['request_pending:launch', 'response_received:launch']);
  expect(s.manager.getSession(s.id)?.state).toBe('paused');
  expect.soft(s.proxy).toHaveProperty('handshakeRequests', []);
  s.ipc.emit('exit', 0, null);
  expect.soft(s.manager.getSession(s.id)?.ending?.context.interrupted).toBe(false);
  expect(JSON.parse(await s.call('wait_for_stop'))).toMatchObject({
    state: 'stopped', message: "Debugging ended; the process's fate was not observed. The server helper process exited with 0."
  });
});

it.each(['launch', 'attach'])('fast program exit during held %s reports the program code', async command => {
  await s.open();
  policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }) });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  const held = s.dap.hold(command);
  const answer = command === 'launch' ? s.call('start_debugging', { scriptPath: program })
    : s.call('attach_to_process', { processId: 4242 });
  await held;
  s.dap.send(event('exited', { exitCode: 3 }), event('terminated'));
  const result = JSON.parse(await answer);
  expect(result.success).toBe(false);
  expect(startText(result.message)).toBe((command === 'attach' ? 'Failed to attach: ' : '') +
    `The program exited with code 3 before the ${command} was answered.`);
  expect(await rootRow()).toMatchObject({ state: 'stopped', exitCode: 3 });
});

it.each(['', ' [Adapter command:', '; adapter stderr:'])('direct refusal caps the text before endpoint detail (%s)', async marker => {
  await s.open();
  const held = s.dap.hold('launch');
  const answer = s.call('start_debugging', { scriptPath: program });
  const req = await held;
  const stages: string[] = [];
  s.ipc.on('message', m => { if (m.command === 'launch') stages.push(m.stage); });
  const capped = 'Z'.repeat(200);
  s.dap.send(response(req, {}, (capped + marker).padEnd(300, 'x')));
  expect(startText(JSON.parse(await answer).message)).toBe(capped);
  expect(stages).not.toContain('response_received');
  expect(JSON.parse(await s.call('wait_for_stop')).message).toMatch(
    /^The debug session ended in an error state: Z{200} \[direct connect to 127\.0\.0\.1:\d+; no adapter process was started\]$/);
});

it('guard receives the interruption bit beside a latched adapter exit', async () => {
  await s.open();
  await s.launch();
  const held = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  await held;
  s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 0,
    ending: { first: { kind: 'adapter-exit', code: 0, expected: false }, start: 'succeeded' } });
  await answer;
  expect(s.manager.getSession(s.id)?.state).toBe('error');
  const { stateShadow } = s.manager as unknown as { stateShadow: { mismatches(): { site: string }[] } };
  expect(stateShadow.mismatches().filter(m => m.site === 'handleExit')).toEqual([]);
});

async function running() {
  await s.open();
  await s.launch();
  expect(JSON.parse(await s.call('continue_execution'))).toMatchObject({ success: true, state: 'running' });
}

async function adoptedChild(bridge = false) {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption,
    ...(bridge && { functionBreakpointsVia: 'cdp' as const }),
    getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  const dap = s.dap.reportChild();
  const [id] = await adopted;
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  const session = s.manager.getSession(id)!;
  return { dap, session, proxy: session.proxyManager! };
}

function forwards() {
  return vi.spyOn(s.worker as unknown as { sendDapEvent(name: string, body: unknown): void }, 'sendDapEvent')
    .mock.calls;
}
const line = () => event('output', { category: 'stdout', output: 'last-line\n' });
const x3 = () => event('exited', { exitCode: 3 });

it.each(Array.from({ length: process.env.MCP_MEASURE_ENDINGS ? 20 : 1 }, (_, i) => i))('E2 X then T %i', async () => {
  await running();
  const start = performance.now();
  const wait = s.call('wait_for_stop');
  s.dap.send(x3(), event('terminated'));
  const result = JSON.parse(await wait);
  if (process.env.MCP_MEASURE_ENDINGS) console.log('elapsed-ms', performance.now() - start);
  expect(result.exitCode).toBe(3);
  expect((await rootRow()).exitCode).toBe(3);
});

it('M2s output in the same write precedes X', async () => {
  await running();
  const sent = forwards();
  const done = once(s.proxy, 'exited');
  s.dap.send(event('exited', { exitCode: 0 }), line(), event('terminated'));
  await done;
  expect(sent.map(([name]) => name).slice(0, 2)).toEqual(['output', 'exited']);
  expect(s.manager.getSession(s.id)?.outputBuffer?.renderTail(500)).toContain('last-line');
});

it.each(['E3b', 'M2r', 'M2'])('%s after socket disposal', async mode => {
  const child = mode === 'M2' ? await adoptedChild() : undefined;
  if (!child) await running();
  const session = child?.session ?? s.manager.getSession(s.id)!;
  const dap = child?.dap ?? s.dap;
  const socket = (dap as unknown as { socket: import('node:net').Socket }).socket;
  const disposed = once(socket, 'close');
  const sent: string[] = [];
  s.ipc.on('message', m => {
    if (m.type === 'dapEvent' && m.sessionId === session.id) sent.push(m.event);
  });
  dap.send(mode === 'E3b' ? event('terminated') : event('exited', { exitCode: 0 }));
  await disposed;
  dap.send(mode === 'E3b' ? x3() : line(), event('terminated'));
  await session.pendingProxyStop;
  expect(session.state).toBe('stopped');
  expect(session.exitCode).toBe(mode === 'E3b' ? undefined : 0);
  expect(session.outputBuffer?.renderTail(500)).not.toContain('last-line');
  expect(sent).not.toContain('output');
  if (mode === 'E3b') expect(sent).not.toContain('exited');
});

it('M7 old view settles after the new run is published', async () => {
  await running();
  const session = s.manager.getSession(s.id)!;
  const old = s.proxy;
  const ipc = s.ipc;
  const held = s.dap.hold('disconnect');
  const socket = (s.dap as unknown as { socket: import('node:net').Socket }).socket;
  s.dap.send(event('terminated'));
  await held;
  const pending = session.pendingProxyStop!;
  // Force overlap even when the restart path would join the reap.
  session.pendingProxyStop = undefined;
  try {
    expect(JSON.parse(await s.call('restart_debugging')).success).toBe(true);
    ipc.emit('message', { type: 'status', sessionId: s.id, status: 'dap_handshake_stage',
      stage: 'request_pending', command: 'attach' });
    expect(s.proxy).toHaveProperty('handshakeRequests', []);
    expect(s.proxy.startStatus).toBe('succeeded');
    ipc.emit('message', { type: 'dapEvent', sessionId: s.id, event: 'output', body: { output: 'stale-line' } });
    ipc.emit('message', { type: 'dapEvent', sessionId: s.id, event: 'exited', body: { exitCode: 42 },
      ending: { first: { kind: 'terminated' }, start: 'succeeded',
        exit: { kind: 'exited', code: 42, source: 'adapter', afterWrite: false } } });
    expect(session.exitCode).toBeUndefined();
    expect(session.ending?.first).toBeUndefined();
    expect(session.outputBuffer?.renderTail(500)).not.toContain('stale-line');
  } finally {
    socket.destroy();
    await pending;
  }
  expect(old.listenerCount('exited')).toBe(1); // StopSchedule's own event recorder
  const done = once(s.proxy, 'exited');
  s.dap.send(x3());
  await done;
  expect(session.exitCode).toBe(3);
});

it('close_debug_session of a running program leaves no interrupted request', async () => {
  await running();
  const session = s.manager.getSession(s.id)!;
  expect(session.state).toBe('running');
  const answer = JSON.parse(await s.call('close_debug_session'));
  expect(answer.success).toBe(true);
  expect(session.state).toBe('stopped');
  expect(s.proxy).toHaveProperty('handshakeRequests', []);
  expect(s.proxy.rawExit).toMatchObject({ kind: 'worker-exit', code: 0, interrupted: false });
});

it('E1 T then X in one write', async () => {
  await running();
  const sent = forwards();
  const wait = s.call('wait_for_stop');
  const done = once(s.proxy, 'terminated');
  s.dap.send(event('terminated'), x3());
  await done;
  expect.soft(JSON.parse(await wait).exitCode).toBe(3);
  expect.soft((await rootRow()).exitCode).toBe(3);
  expect(sent.map(([name]) => name)).toEqual(['exited', 'terminated']);
});

it.each(['E3', 'E5r socket', 'E5r IPC'])('%s queued X during shutdown', async mode => {
  await running();
  const held = s.dap.hold('disconnect');
  const wait = s.call('wait_for_stop');
  const queued = gate(), release = gate();
  if (mode !== 'E3') {
    vi.spyOn(s.worker as unknown as { waitForAdapterStdioDrain(): Promise<void> }, 'waitForAdapterStdioDrain')
      .mockImplementationOnce(() => { queued.release(); return release.wait; });
    if (mode === 'E5r socket') {
      // Signal the transport error with the X bytes already in the read.
      // The real client latches loss and the worker sends the status.
      const socket = (s.client as unknown as { socket: import('node:net').Socket }).socket;
      socket.prependOnceListener('data', () => socket.emit('error', Error('read ECONNRESET')));
    }
    s.dap.send(x3());
    await queued.wait;
  }
  if (mode === 'E3') s.dap.send(event('terminated'));
  else if (mode.endsWith('IPC')) s.ipc.emit('ipc-send-error', { error: 'EPIPE' });
  const request = await held;
  const first = JSON.parse(await wait);
  const forwarded = gate();
  s.ipc.on('message', m => { if (m.event === 'exited') forwarded.release(); });
  s.dap.send(line(), ...(mode === 'E3' ? [x3()] : []));
  if (mode !== 'E3') {
    await once(s.client, 'output');
    release.release();
  }
  await forwarded.wait;
  s.dap.send(response(request));
  expect(first.exitCode).toBeUndefined();
  const row = await rootRow();
  const later = JSON.parse(await s.call('wait_for_stop'));
  const session = s.manager.getSession(s.id)!;
  if (mode === 'E3') {
    expect.soft(row.exitCode).toBe(3);
    expect.soft(later.exitCode).toBe(3);
  } else {
    expect.soft(classifyEnding(session.ending!)).toMatchObject({
      phase: 'failed', diagnosticExit: 3, late: mode.endsWith('IPC') ? 'received-after-loss' : 'after-loss'
    });
    expect.soft(row.state).toBe('error');
    expect.soft(row.exitCode).toBeUndefined();
    const loss = mode.endsWith('IPC') ? /received the exit report after detecting the loss \(code 3\)/i : /3.*after.*loss/i;
    expect.soft(row.endNote).toMatch(loss);
    expect.soft(later.message).toMatch(loss);
    expect.soft(later.exitCode).toBeUndefined();
  }
  expect(session.outputBuffer?.renderTail(500)).toContain('last-line');
});

it.each([false, true])('shared stop child=%s', async child => {
  const adopted = child ? await adoptedChild() : undefined;
  if (!child) await running();
  const dap = adopted?.dap ?? s.dap;
  const proxy = (adopted?.proxy ?? s.proxy) as typeof s.proxy;
  const held = dap.hold('disconnect');
  const stop = vi.spyOn(proxy, 'stop');
  dap.send(event('terminated'));
  const req = await held;
  const original = stop.mock.results[0].value;
  const joined = (proxy as { stop(opts: object): Promise<unknown> }).stop({ terminateDebuggee: false });
  expect.soft(joined).toBe(original);
  if (child) expect.soft(req.arguments.terminateDebuggee).toBe(true);
  const recorder = child ? 0 : 1;
  expect.soft(proxy.listenerCount('exited')).toBe(recorder + 1);
  if (adopted) {
    const late = once(proxy, 'exited');
    dap.send(line(), x3());
    await late;
    expect(adopted.session.exitCode).toBe(3);
    expect(adopted.session.outputBuffer?.renderTail(500)).toContain('last-line');
    expect(s.manager.getSession(s.id)?.ending?.first).toBeUndefined();
    expect(s.manager.getSession(s.id)?.outputBuffer?.renderTail(500)).not.toContain('last-line');
  }
  dap.send(response(req));
  expect(await joined).toBe(await original);
  expect(proxy.listenerCount('exited')).toBe(recorder);
});

it.each([false, true])('E35 child settle abandoned=%s', async abandon => {
  const { dap, session, proxy } = await adoptedChild(true);
  const registry = (s.worker as unknown as { childConnections: {
    clients: Map<string, { client: import('node:events').EventEmitter; services: import('../../../../src/proxy/js-target-services.js').JsTargetServices }>;
    options: { logger: { warn(message: string): void } };
  } }).childConnections;
  const { client, services } = registry.clients.get(session.id)!;
  const warn = vi.spyOn(registry.options.logger, 'warn');
  const held = gate();
  const settle = vi.spyOn(services, 'settle').mockReturnValue(held.wait);
  const sent: string[] = [];
  const done = gate();
  proxy.on('exited', () => {
    sent.push(session.outputBuffer?.renderTail(500) ?? '');
    done.release();
  });
  dap.send(x3());
  // Decode a following frame as a barrier even if X skipped the settle.
  const decoded = once(client, 'thread');
  dap.send(event('thread', { reason: 'started', threadId: 2 }));
  await decoded;
  try {
    expect(settle).toHaveBeenCalledTimes(1);
    if (abandon) {
      await s.call('close_debug_session', { sessionId: session.id });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/abandon.*settle/i));
      return;
    }
    services.bridge!.emit('outputEvent', line());
    const t = once(client, 'terminated');
    dap.send(event('terminated'));
    await t;
    expect(sent).toEqual([]);
  } finally {
    held.release();
  }
  await done.wait;
  expect(sent[0]).toContain('last-line');
  expect(settle).toHaveBeenCalledTimes(1);
});

function startText(message: string, connection = 'direct') {
  const context = connection === 'direct'
    ? / \[direct connect to 127\.0\.0\.1:\d+; no adapter process was started\]$/
    : / \[Adapter command: .+ \| adapter PID=-1 exitCode=n\/a\]$/;
  expect.soft(message).toMatch(context);
  return message.replace(context, '');
}

const startOrders = (['direct', 'spawn'] as const).flatMap(connection =>
  ['pending', 'answered'].flatMap(stage =>
    ['X3+T', 'X3 then T', 'invalid X', 'T+X3', 'refused', 'refused then X3'].flatMap(shape =>
      ['launch', 'attach'].flatMap(command =>
        ['exit', 'error', 'terminated'].map(carrier => ({ connection, stage, shape, command, carrier }))))));

it.each(startOrders)('early start $connection $stage $shape $command $carrier first', async ({
  connection, stage, shape, command, carrier
}) => {
  await s.open();
  if (connection === 'spawn') s.adapterProcess = new ChildProcess();
  policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }) });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  const held = s.dap.hold(command);
  const answer = command === 'launch' ? s.call('start_debugging', { scriptPath: program })
    : s.call('attach_to_process', { processId: 4242 });
  const request = await held;
  // Hold the drain and drive the three existing IPC carriers at the
  // decoder boundary. No timer decides which start listener wins.
  const drain = gate();
  vi.spyOn(s.worker as unknown as { waitForAdapterStdioDrain(): Promise<void> }, 'waitForAdapterStdioDrain')
    .mockReturnValue(drain.wait);
  const refused = shape.startsWith('refused');
  const invalid = shape === 'invalid X';
  const t = event('terminated');
  const x = event('exited', { exitCode: invalid ? 'three' : 3 });
  const prefix = stage === 'answered' && !refused ? [response(request)] : [];
  const frames = refused
    // A negative answer replaces the positive reply. Never answer twice.
    ? [response(request, {}, 'target refused'), ...(shape === 'refused then X3' ? [x] : []), ...(stage === 'answered' ? [t] : [])]
    : shape === 'T+X3' ? [t, x] : [x, t];
  const decoded = once(s.client, 'thread');
  if (shape === 'X3 then T') {
    const seen = once(s.client, 'exited');
    s.dap.send(...prefix, x);
    await seen;
    frames.shift();
    prefix.length = 0;
  }
  s.dap.send(...prefix, ...frames, event('thread', { threadId: 1, reason: 'started' }));
  await decoded;
  const carriers = {
    exit: { type: 'status', status: 'terminated', code: 0, expected: true },
    error: { type: 'error', message: 'Critical initialization error: DAP client disconnected' },
    terminated: { type: 'dapEvent', event: 'terminated', body: {} }
  };
  const order = Object.keys(carriers) as (keyof typeof carriers)[];
  const start = order.findIndex(key => key === carrier);
  for (const key of [...order.slice(start), ...order.slice(0, start)]) {
    s.ipc.emit('message', { sessionId: s.id, ...carriers[key], ...s.client.ending.wire() });
  }
  drain.release();
  const result = JSON.parse(await answer);
  const message = shape === 'refused then X3' ? 'target refused; exit code 3 was reported after.'
    : refused ? 'target refused'
    : shape === 'T+X3' && stage === 'pending'
      ? `The debug adapter ended the session during the ${command} handshake; exit code 3 was reported after.`
    : invalid ? `The program exited without reporting an exit code before the ${command} was answered.`
    : `The program exited with code 3 before the ${command} was answered.`;
  expect.soft(startText(result.message, connection)).toBe((command === 'attach' ? 'Failed to attach: ' : '') + message);
  expect(result.success).toBe(false);
  const failed = refused || (shape === 'T+X3' && stage === 'pending');
  const row = await rootRow();
  expect(row.state).toBe(failed ? 'error' : 'stopped');
  expect(row.exitCode).toBe(failed || invalid ? undefined : 3);
  const claimed = /The program exited with code (\d+)/.exec(result.message);
  expect(claimed ? Number(claimed[1]) : undefined).toBe(row.exitCode);
});

it('close during prepareSpawnContext never launches a worker', async () => {
  await s.open();
  const entered = gate(), resume = gate();
  const proto = ProxyManager.prototype as unknown as { prepareSpawnContext(config: object): Promise<object> };
  const prepare = proto.prepareSpawnContext;
  vi.spyOn(proto, 'prepareSpawnContext').mockImplementation(async function (this: typeof proto, config) {
    const context = await prepare.call(this, config);
    entered.release();
    await resume.wait;
    return context;
  });
  const spawn = vi.mocked(ProxyProcessLauncherImpl.prototype.launchProxy);
  spawn.mockImplementation(() => { throw Error('unexpected post-close spawn'); });
  const answer = s.call('start_debugging', { scriptPath: program });
  await entered.wait;
  expect(JSON.parse(await s.call('close_debug_session')).success).toBe(true);
  resume.release();
  expect.soft(JSON.parse(await answer).message).toMatch(/session was closed while starting/i);
  expect(spawn).not.toHaveBeenCalled();
});

it('settled stop discards later IPC even for an external listener', async () => {
  await running();
  await s.call('close_debug_session');
  const output = vi.fn();
  s.proxy.on('output', output);
  s.ipc.emit('message', { type: 'dapEvent', sessionId: s.id, event: 'output', body: { output: 'too late' } });
  expect(output).not.toHaveBeenCalled();
});

it('two native exits pin and forward only the first', async () => {
  await running();
  const sent = forwards();
  const done = once(s.proxy, 'terminated');
  s.dap.send(x3(), event('exited', { exitCode: 5 }), event('terminated'));
  await done;
  expect(sent.filter(([name]) => name === 'exited')).toEqual([['exited', { exitCode: 3 }]]);
  expect((await rootRow()).exitCode).toBe(3);
});

it.each(['close', 'detach', 'restart'])('T and X during explicit %s do not publish phase', async action => {
  if (action === 'detach') {
    await s.open();
    policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }) });
    // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
    expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
  } else await running();
  const session = s.manager.getSession(s.id)!;
  const proxy = s.proxy;
  const stop = proxy.stop.bind(proxy);
  const observations: unknown[] = [];
  vi.spyOn(proxy, 'stop').mockImplementationOnce(() => {
    const state = session.state;
    for (const name of ['terminated', 'exited'] as const) {
      proxy.emit(name, 9);
      observations.push([state === session.state, session.proxyManager === proxy]);
    }
    return stop();
  });
  await s.call(action === 'close' ? 'close_debug_session' : action === 'detach' ? 'detach_from_process' : 'restart_debugging');
  expect(observations).toEqual([[true, true], [true, true]]);
});

it('a start ended by T keeps forwarding through its held disconnect', async () => {
  await s.open();
  const launch = s.dap.hold('launch');
  const answer = s.call('start_debugging', { scriptPath: program });
  await launch;
  const held = s.dap.hold('disconnect');
  s.dap.send(event('terminated'));
  const request = await held;
  const forwarded = gate();
  s.ipc.on('message', m => { if (m.event === 'exited') forwarded.release(); });
  s.dap.send(line(), x3());
  await forwarded.wait;
  s.dap.send(response(request));
  expect(JSON.parse(await answer).state).toBe('error');
  const session = s.manager.getSession(s.id)!;
  expect.soft(session.outputBuffer?.renderTail(500)).toContain('last-line');
  expect(classifyEnding(session.ending!).diagnosticExit).toBe(3);
});

it.each(['Go', 'mock'])('%s natural T, cleanup write, then zero exit', async adapter => {
  await s.open();
  if (adapter === 'Go') policy({ exitStatusReportedOnDisconnect: true, debuggeeExitCodeFromOutput: () => 0 });
  await s.launch();
  const proxy = s.proxy;
  const held = s.dap.hold('disconnect');
  const done = once(proxy, 'exited');
  s.dap.send(event('terminated'));
  const req = await held;
  if (adapter === 'Go') s.dap.send(event('output', { category: 'console', output: 'exit 0' }));
  if (adapter === 'mock') s.dap.send(event('exited', { exitCode: 0 }));
  s.dap.send(response(req));
  await done;
  await proxy.stop();
  const ending = s.manager.getSession(s.id)!.ending!;
  expect(ending.firstExit).toMatchObject({ afterWrite: true, source: adapter === 'Go' ? 'console-line' : 'adapter' });
  expect(ending.acts).toContainEqual(expect.objectContaining({ beforeWrite: 'terminated' }));
  const answer = { message: 'The program ran to completion (exit code 0).', exitCode: 0, processEnded: true };
  expect(await rootRow()).toMatchObject(answer);
  expect(JSON.parse(await s.call('wait_for_stop'))).toMatchObject(answer);
  expect(JSON.parse(await s.call('close_debug_session'))).toMatchObject({
    ...answer, message: 'Closed debug session: session-0. ' + answer.message
  });
});

it.each(['held drain', 'same tick'])('M4 close during exit delivery: %s', async mode => {
  await running();
  const record = s.manager.getSession(s.id)!.ending!;
  const decoded = gate(), drain = gate();
  if (mode === 'held drain') {
    vi.spyOn(s.worker as unknown as { waitForAdapterStdioDrain(): Promise<void> }, 'waitForAdapterStdioDrain')
      .mockImplementationOnce(() => { decoded.release(); return drain.wait; });
  }
  s.dap.send(x3(), event('terminated'));
  if (mode === 'held drain') await decoded.wait;
  expect(record.firstExit).toBeUndefined();
  const close = s.call('close_debug_session');
  await vi.waitFor(() => expect(record.stopRequest?.kind).toBe('terminate'));
  drain.release();
  const result = JSON.parse(await close);
  expect(result).toMatchObject({ success: true, processEnded: true, exitCode: 3,
    message: 'Closed debug session: session-0. The server requested termination. The program exited with code 3. Whether the program exited because of this request or on its own was not observed.' });
  expect(result.message).not.toMatch(/after|following|then|as a result/i);
});
