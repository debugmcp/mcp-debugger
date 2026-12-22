import { event, response } from '../../../test-utils/helpers/scripted-dap-adapter.js';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MockAdapterPolicy, PythonAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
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
  s.dap.reportChild();
  const [id] = await adopted;
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  const ended = once(s.proxy, 'terminated');
  s.dap.send(event('terminated'));
  await ended;
  expect(s.manager.getSession(s.id)?.state).toBe('stopped');
  expect(s.manager.getSession(id)?.state).toBe('paused');
});

it.each([undefined, 'refused'])('E42 hot restart reply %s after exit', async message => {
  await s.open();
  policy({ restartViaDapRequest: true });
  await s.launch();
  const held = s.dap.hold('restart');
  const answer = s.call('restart_debugging');
  const request = await held;
  s.dap.send(event('exited', { exitCode: 0 }), event('terminated'), response(request, {}, message));
  await answer;
  await vi.waitFor(async () => expect(await rootRow()).toMatchObject({ state: 'stopped', exitCode: 0 }));
});

it.each(['inside', 'outside', 'TODAY native overtaken by fallback'])('E9 rdbg status %s', async mode => {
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
  if (mode === 'TODAY native overtaken by fallback') {
    // PR 2 expects 9. Pin native X at decode and forward before T even when synthesis is suppressed.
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
  expect(row.exitCode).toBe(mode === 'outside' ? undefined : 3);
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

it('E10 launch failure after readiness preserves exit', async () => {
  await s.open();
  const { logger } = s.manager as unknown as { logger: { info(message: string): void } };
  vi.spyOn(logger, 'info').mockImplementation(message => {
    if (String(message).includes('Debugging started for session')) throw Error('failure after readiness');
  });
  const held = s.dap.hold('configurationDone');
  const answer = s.call('start_debugging', { scriptPath: program, dapLaunchArgs: { stopOnEntry: false } });
  s.dap.send(response(await held), event('exited', { exitCode: 0 }), event('terminated'));
  const result = JSON.parse(await answer);
  expect(result.success).toBe(false);
  expect(JSON.stringify(result)).toContain('failure after readiness');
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
