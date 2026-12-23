import { classifyEnding } from '../../../../src/session/endings/evidence.js';
import { AdapterRegistry } from '../../../../src/adapters/adapter-registry.js';
import { event, response } from '../../../test-utils/helpers/scripted-dap-adapter.js';
import { once } from 'node:events';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MockAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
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

async function borrowed(resumeBeforeDetach = false) {
  await s.open();
  policy({
    getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }),
    getAttachBehavior: () => ({ resumeBeforeDetach })
  });
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue(undefined);
  expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
}

it.each(['response', 'terminated'])('E13 current detach and wait via %s', async via => {
  await borrowed();
  const held = s.dap.hold('disconnect');
  const answer = s.call('detach_from_process');
  const request = await held;
  if (via === 'terminated') {
    const seen = once(s.proxy, 'terminated');
    s.dap.send(event('terminated'));
    await seen;
    await s.dap.close();
  } else s.dap.send(response(request));
  expect(JSON.parse(await answer).message).toBe(
    'Detached from process: the debug adapter confirmed the detach, and the process was left running');
  expect(JSON.parse(await s.call('wait_for_stop')).message).toBe('The program ended without reporting an exit code.');
});

it('E33 continues again at a breakpoint before close', async () => {
  await borrowed(true);
  await s.call('continue_execution');
  await s.stop('breakpoint');
  await s.call('close_debug_session');
  expect(s.dap.requests.map(r => r.command).filter(c => ['continue', 'disconnect'].includes(c)))
    .toEqual(['continue', 'continue', 'disconnect']);
});

const frames = () => s.dap.requests.filter(r => r.command === 'disconnect');
const record = () => s.manager.getSession(s.id)!.ending!;

it.each(['answered', 'refused'])('A1 E16 launch terminating detach %s', async outcome => {
  await s.open();
  await s.launch();
  const ending = record();
  const held = s.dap.hold('disconnect');
  const answer = s.call('detach_from_process', { terminateProcess: true });
  const request = await held;
  const pending = ending.acts.slice();
  s.dap.send(response(request, {}, outcome === 'refused' ? 'no' : undefined));
  await answer;
  expect(frames()).toHaveLength(1);
  expect(request.arguments.terminateDebuggee).toBe(true);
  expect(pending).toContainEqual(expect.objectContaining({ outcome: 'sent' }));
  expect(ending.acts).toContainEqual(expect.objectContaining({ kind: 'terminate-disconnect', outcome, written: true }));
});

it.each(['close', 'detach', 'race', 'expire', 'peer'])('#1376 attach %s', async action => {
  await borrowed();
  const ending = record();
  const held = s.dap.hold('disconnect');
  const answer = s.call(action === 'close' ? 'close_debug_session' : 'detach_from_process');
  const request = await held;
  const close = action === 'race' && s.call('close_debug_session');
  if (action === 'expire') vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const proxy = s.proxy;
  const forwarded = vi.spyOn(s.worker as unknown as { sendDapEvent(name: string): void }, 'sendDapEvent');
  const seen = once(proxy, 'terminated');
  s.dap.order.length = 0;
  s.dap.send(event('terminated'));
  await seen;
  expect(forwarded.mock.calls.filter(([name]) => name === 'terminated')).toHaveLength(1);
  if (action === 'expire') {
    await vi.advanceTimersByTimeAsync(1999);
    expect(s.dap.order).toEqual(['event']);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
  } else if (action === 'peer') await s.dap.close();
  else {
    // A round trip after T lets the adapter observe an early EOF without sleeping.
    const probe = new Promise<void>(resolve => { s.client.once('output', () => resolve()); });
    s.dap.send(event('output', { output: 'probe' }));
    await Promise.race([s.dap.eof, probe]);
    if (s.dap.order.length === 2) s.dap.send(response(request));
  }
  const [reply] = await Promise.all([answer, close]);
  await proxy.stop();
  expect(frames()).toHaveLength(1);
  if (action === 'expire') {
    expect(JSON.parse(reply).released).toBe(true);
    expect(ending.acts.at(-1)).toMatchObject({
      by: 'terminated', terminated: true, outcome: 'no-answer', closedBy: 'worker',
      message: 'we closed after waiting for the disconnect response'
    });
    expect(proxy.getDetachResult()).toMatchObject({ acknowledged: true, by: 'terminated' });
    expect(classifyEnding(ending)).toMatchObject({ fate: 'released', channel: 'terminated' });
  }
  if (!['peer', 'expire'].includes(action)) {
    expect(s.dap.order.slice(1, 3)).toEqual(['event', 'response']);
    expect(ending.acts).toContainEqual(expect.objectContaining({ outcome: 'answered', by: 'response' }));
  } else {
    expect(ending.acts).toContainEqual(expect.objectContaining({
      outcome: 'no-answer', closedBy: action === 'peer' ? 'adapter' : 'worker'
    }));
  }
});

it.each(['detach', 'close', 'restart'])('requested stop during %s', async action => {
  if (action === 'detach') await borrowed();
  else { await s.open(); await s.launch(); }
  const ending = record();
  const proxy = s.proxy;
  const stop = proxy.stop.bind(proxy);
  vi.spyOn(proxy, 'stop').mockImplementationOnce(() => {
    s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: true, code: 0 });
    proxy.emit('error', Error('DAP client disconnected'));
    return stop();
  });
  await s.call(action === 'close' ? 'close_debug_session' : action === 'detach' ? 'detach_from_process' : 'restart_debugging');
  expect(ending.stopRequested).toBe(true);
  expect(ending.first).toBeUndefined();
  if (action === 'restart') {
    expect(record()).not.toBe(ending);
    expect(record().stopRequested).toBeFalsy();
  }
  expect(ending.details.map(f => f.kind)).toEqual(expect.arrayContaining(['adapter-exit', 'error', 'worker-exit']));
  if (action === 'detach') expect(JSON.parse(await s.call('wait_for_stop')).message)
    .toBe('The program ended without reporting an exit code.');
});

async function routedConnection() {
  await s.open();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands: new Set(['disconnect'])
  }) });
  await s.launch();
  return s.target();
}

async function routed() {
  return (await routedConnection()).target;
}

it('exit-file uses target submission', async () => {
  const target = await routed();
  await target.sendRequest('terminate', {});
  const worker = s.worker as unknown as {
    currentInitPayload: { launchConfig: { env: Record<string, string> } };
    dependencies: { fileSystem: object };
  };
  worker.currentInitPayload.launchConfig.env = { MCP_DEBUGGER_EXITCODE_FILE: 'fake-exit-file' };
  worker.dependencies.fileSystem = { pathExists: async () => true, readFile: async () => '3', remove: async () => {} };
  const done = once(s.proxy, 'exited');
  s.dap.send(event('terminated'));
  await done;
  expect(record().firstExit).toMatchObject({ source: 'exit-file', afterWrite: true });
});

it.each(['before', 'pending', 'parent T'])('E18 synthetic %s', async phase => {
  const written = phase !== 'before';
  const target = await routed();
  const ending = record();
  if (!written) vi.spyOn(target, 'sendRequest').mockRejectedValueOnce(Error('DAP client disconnected'));
  const held = s.dap.child!.hold('disconnect');
  const answer = s.proxy.sendDapRequest('disconnect', { terminateDebuggee: false });
  if (written) {
    await held;
    if (phase === 'parent T') {
      const decoded = once(s.client, 'terminated');
      s.dap.send(event('terminated'));
      await decoded;
    }
    target.shutdown('lost');
  }
  expect(await answer).toMatchObject({ synthetic: true });
  expect(ending.acts.at(-1)).toMatchObject({ synthetic: true, written, connection: 'target' });
  expect(ending.acts.at(-1)).not.toHaveProperty('by');
  expect(s.proxy.getDetachResult()?.acknowledged).toBe(false);
});

it.each(['close', 'detach'])('E34 refused resume during %s', async action => {
  await borrowed(true);
  const ending = record();
  const held = s.dap.hold('continue');
  const answer = s.call(action === 'close' ? 'close_debug_session' : 'detach_from_process');
  s.dap.send(response(await held, {}, 'no'));
  await answer;
  expect(ending.acts).toContainEqual(expect.objectContaining({ kind: 'resume', outcome: 'refused' }));
});

it('E15a natural T inside the worker drain precludes a forwarded detach', async () => {
  await borrowed();
  const ending = record();
  const worker = s.worker as unknown as { waitForAdapterStdioDrain(): Promise<void> };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(worker, 'waitForAdapterStdioDrain').mockReturnValueOnce(gate);
  const decoded = once(s.client, 'terminated');
  s.dap.send(event('terminated'));
  await decoded;
  await s.proxy.sendDapRequest('disconnect', { terminateDebuggee: false }).catch(() => {});
  release();
  expect(frames()).toHaveLength(0);
  expect(ending.acts.at(-1)).toMatchObject({ outcome: 'not-sent', written: false });
});

it('E16c proxy refusal before IPC', async () => {
  await borrowed();
  const ending = record();
  const proxy = s.proxy;
  await proxy.stop();
  await expect(proxy.sendDapRequest('disconnect', { terminateDebuggee: true })).rejects.toThrow();
  expect(ending.acts.at(-1)).toMatchObject({ outcome: 'not-sent', written: false });
});

it.each(['shutdown', 'auto', 'early'])('A1b competing sender %s', async sender => {
  if (sender === 'auto') await borrowed();
  else {
    await s.open();
    policy({ debuggeeExitCodeFromOutput: () => undefined, exitStatusReportedOnDisconnect: true });
    await s.launch();
  }
  const worker = s.worker as unknown as {
    handleTerminate(): Promise<void>;
    maybeSynthesizeExitedFromOutput(): Promise<void>;
  };
  const held = s.dap.hold('disconnect');
  const forward = () => s.proxy.sendDapRequest('disconnect', { terminateDebuggee: sender !== 'early' });
  const first = sender === 'shutdown' ? forward() : sender === 'auto'
    ? worker.handleTerminate() : worker.maybeSynthesizeExitedFromOutput();
  const request = await held;
  if (sender === 'shutdown') {
    await Promise.all([expect(first).rejects.toThrow(), s.worker.shutdown()]);
    expect(frames()).toHaveLength(1);
    return;
  }
  const second = forward();
  const probe = once(s.client, 'output');
  s.dap.send(event('output', { output: 'probe' }));
  await probe;
  s.dap.send(response(request));
  await Promise.all([first, second]);
  expect(request.arguments.terminateDebuggee).toBe(sender !== 'auto');
  expect(frames()).toHaveLength(1);
});

it.each([true, false])('E17 exited(5) after terminating submission=%s', async afterWrite => {
  await s.open();
  await s.launch();
  const ending = record();
  const proxy = s.proxy;
  const held = s.dap.hold('disconnect');
  const exited = once(proxy, 'exited');
  if (!afterWrite) s.dap.send(event('exited', { exitCode: 5 }), event('terminated'));
  const answer = afterWrite && s.call('detach_from_process', { terminateProcess: true });
  const request = await held;
  if (afterWrite) s.dap.send(event('exited', { exitCode: 5 }));
  await exited;
  s.dap.send(response(request));
  await answer;
  await proxy.stop();
  expect(ending.firstExit).toMatchObject({ code: 5, afterWrite });
  expect(ending.acts.at(-1)).toMatchObject({ kind: 'terminate-disconnect', written: true,
    ...(afterWrite ? { exited: true } : { beforeWrite: 'exited' }) });
});

for (const mode of ['answered', 'pending', 'expired']) {
  it.each(['close', 'detach'])(`E31 E32 E34 ${mode} motion before %s`, async action => {
    await borrowed(true);
    const ending = record();
    const held = s.dap.hold('next');
    const step = s.proxy.sendDapRequest('next', { threadId: 1 }).catch(() => undefined);
    const request = await held;
    if (mode === 'answered') {
      s.dap.send(response(request));
      await step;
    }
    const resume = mode === 'expired' && s.dap.hold('continue');
    const answer = s.call(action === 'close' ? 'close_debug_session' : 'detach_from_process');
    if (resume) {
      await resume;
      s.expire!();
    }
    await answer;
    await step;
    expect(ending.acts).toContainEqual(expect.objectContaining({ kind: 'detach', motion: 'next', motionAnswered: mode === 'answered' }));
    if (mode !== 'answered') expect(ending.acts).toContainEqual(expect.objectContaining({
      kind: 'resume', motion: 'next', outcome: mode === 'expired' ? 'expired' : 'answered'
    }));
    expect(s.dap.requests.map(r => r.command).filter(c => ['next', 'continue', 'disconnect'].includes(c)))
      .toEqual(mode === 'answered' ? ['next', 'disconnect'] : ['next', 'continue', 'disconnect']);
  });
}

it('E18c synthetic terminating detach', async () => {
  const target = await routed();
  const ending = record();
  vi.spyOn(target, 'sendRequest').mockRejectedValueOnce(Error('DAP client disconnected'));
  await s.call('detach_from_process', { terminateProcess: true });
  expect(ending.acts.at(-1)).toMatchObject({
    kind: 'terminate-disconnect', written: false, synthetic: true, outcome: 'not-sent'
  });
});

it.each(['detach', 'close', 'refusal'])('row 7 after drain cancellation at 1.5 s: %s', async mode => {
  await borrowed();
  const proxy = s.proxy;
  const ending = record();
  const held = s.dap.hold('disconnect');
  const answer = s.call(mode === 'close' ? 'close_debug_session' : 'detach_from_process');
  const request = await held;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const seen = once(proxy, 'terminated');
  s.dap.send(event('terminated'));
  await seen;
  await vi.advanceTimersByTimeAsync(1500);
  s.dap.send(response(request, {}, mode === 'refusal' ? 'adapter refused' : undefined));
  vi.useRealTimers();
  const reply = JSON.parse(await answer);
  await proxy.stop();
  expect(ending.disconnectCancellation).toBe('Request cancelled during proxy shutdown: disconnect');
  expect(ending.acts.at(-1)).toMatchObject({
    outcome: mode === 'refusal' ? 'refused' : 'answered', by: 'response', terminated: true
  });
  if (mode === 'refusal') {
    expect(reply.released).toBeUndefined();
    expect(reply.warning).toContain('adapter refused');
    expect(proxy.getDetachResult()?.acknowledged).toBe(false);
  } else {
    expect(reply.released).toBe(true);
    expect(reply.warning).toBeUndefined();
  }
});

it('a natural termination remains first without requested stop', async () => {
  await borrowed();
  const ending = record();
  const proxy = s.proxy;
  const seen = once(proxy, 'terminated');
  s.dap.send(event('terminated'));
  await seen;
  await proxy.stop();
  expect(ending.stopRequested).toBe(false);
  expect(ending.first?.kind).toBe('terminated');
});

it('L2 terminated after the disconnect response is outside the attempt', async () => {
  await borrowed();
  const ending = record();
  const held = s.dap.hold('disconnect');
  const answer = s.call('detach_from_process');
  const request = await held;
  const decoded = once(s.client, 'terminated');
  s.dap.send(response(request), event('terminated'));
  await decoded;
  await answer;
  const act = ending.acts.at(-1);
  expect(act).toMatchObject({ outcome: 'answered', by: 'response' });
  expect(act).not.toHaveProperty('terminated');
});

it('J5 shutdown joining during resume starts the bound at disconnect', async () => {
  await borrowed(true);
  const held = s.dap.hold('continue');
  const pending = s.dap.hold('disconnect');
  const answer = s.proxy.sendDapRequest('disconnect', { terminateDebuggee: false }).catch(() => undefined);
  const resume = await held;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const shutdown = s.worker.shutdown();
  const close = vi.spyOn(s.client, 'shutdown');
  s.dap.send(response(resume));
  const request = await pending;
  await vi.advanceTimersByTimeAsync(1999);
  expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const atBound = close.mock.calls.length;
  vi.useRealTimers();
  if (!atBound) s.dap.send(response(request));
  await Promise.all([shutdown, answer]);
  expect(atBound).toBe(1);
  expect(s.proxy.getDetachResult()?.acknowledged).toBe(false);
  const act = record().acts.at(-1);
  expect(act).toMatchObject({ outcome: 'no-answer', closedBy: 'worker' });
  expect(act).not.toHaveProperty('by');
});

it('J7 D2 target termination while routing prevents the physical write', async () => {
  const { manager, child, target } = await routedConnection();
  const ending = record();
  vi.spyOn(manager as unknown as { beforeChildRequest(command: string): Promise<void> }, 'beforeChildRequest')
    .mockImplementationOnce(async () => {
      const decoded = once(target, 'terminated');
      child.send(event('terminated'));
      await decoded;
    });
  await s.proxy.sendDapRequest('disconnect', { terminateDebuggee: false }).catch(() => undefined);
  expect(child.requests.filter(r => r.command === 'disconnect')).toHaveLength(0);
  expect(ending.acts.at(-1)).toMatchObject({ outcome: 'not-sent', connection: 'target', written: false });
});

it('L4 a routed stop clears target motion before detach', async () => {
  const { target, child } = await routedConnection();
  await target.sendRequest('next', { threadId: 1 });
  expect(target.ending.motion).toBe('next');
  const landed = once(target, 'stopped');
  child.send(event('stopped', { reason: 'step', threadId: 1 }));
  await landed;
  await s.proxy.sendDapRequest('disconnect', { terminateDebuggee: false });
  expect(record().acts.at(-1)).toMatchObject({ connection: 'target', outcome: 'answered' });
  expect(record().acts.at(-1)).not.toHaveProperty('motion');
});

it('n1 a local disconnect resolving without a response is synthetic', async () => {
  await borrowed();
  const ending = record();
  vi.spyOn(s.client, 'sendRequest').mockResolvedValueOnce(undefined as never);
  const status = new Promise<void>(resolve => s.ipc.on('message', message => {
    if (message.status === 'detach_result') resolve();
  }));
  await s.worker.handleTerminate();
  await status;
  expect(ending.acts.at(-1)).toMatchObject({ synthetic: true, outcome: 'not-sent' });
  expect(s.proxy.getDetachResult()?.acknowledged).toBe(false);
});

it.each(['worker', 'adapter'])('n3 identical disconnect error from %s close', async origin => {
  await borrowed();
  const ending = record();
  const held = s.dap.hold('disconnect');
  const answer = s.proxy.sendDapRequest('disconnect', { terminateDebuggee: false }).catch(() => undefined);
  await held;
  if (origin === 'worker') s.client.shutdown();
  else await s.dap.close();
  await answer;
  expect(ending.acts.at(-1)).toMatchObject({
    message: 'DAP client disconnected', outcome: 'no-answer', closedBy: origin
  });
});
