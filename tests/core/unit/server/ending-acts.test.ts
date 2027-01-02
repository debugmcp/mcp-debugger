import { GoAdapterPolicy } from '../../../../packages/shared/src/interfaces/adapter-policy-go.js';
import { ChildProcess } from 'node:child_process';
import { DapRequestFailure } from '../../../../src/proxy/dap-response-error.js';
import { composeEnding } from '../../../../src/session/endings/composer.js';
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
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
}

const advice = " If the adapter belongs to the target (it was listening before this session attached), the target's debug port may have closed with it. Whether the process is still running is not known.";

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
  const message = `The debug adapter confirmed the detach ${via === 'response' ? 'in its response' : 'by ending the session (terminated)'}; the server did not ask it to end the process.`;
  expect(JSON.parse(await answer)).toMatchObject({ success: true, released: true, message });
  expect(JSON.parse(await s.call('wait_for_stop'))).toMatchObject({ success: true, released: true, message });
  expect(JSON.parse(await s.call('list_debug_sessions')).sessions[0]).toMatchObject({ released: true, message });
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
  expect.soft(ending.stopRequest?.kind).toBe('terminate');
  s.dap.send(response(request, {}, outcome === 'refused' ? 'no' : undefined));
  expect(JSON.parse(await answer)).toMatchObject({ success: true, message: outcome === 'answered'
    ? "The server requested termination. The debug adapter answered the request. The program's exit was not observed."
    : "The server requested termination. The debug adapter refused the request. The program's exit was not observed." });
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
    expect(JSON.parse(reply)).toMatchObject({ success: true, connectionClosedBy: 'server',
      message: 'The debug adapter confirmed the detach by ending the session (terminated); the server did not ask it to end the process.' });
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
  expect(ending.stopRequest?.kind).toBe(action === 'detach' ? 'release' : 'terminate');
  expect(ending.first).toBeUndefined();
  if (action === 'restart') {
    expect(record()).not.toBe(ending);
    expect(record().stopRequested).toBeFalsy();
  }
  expect(ending.details.map(f => f.kind)).toEqual(expect.arrayContaining(['adapter-exit', 'error', 'worker-exit']));
  if (action === 'detach') expect(JSON.parse(await s.call('wait_for_stop')).message)
    .toBe('The debug adapter confirmed the detach in its response; the server did not ask it to end the process.');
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
  const projected = composeEnding(classifyEnding(ending), { tool: 'detach' });
  expect(projected.released).toBeUndefined();
  expect(projected.warning).toBe(written ? 'Release not confirmed: no adapter answered (the debug target was lost).' + advice : 'No detach was sent: no adapter answered (the debug target was lost).' + advice);
});

it.each(['close', 'detach'])('E34 refused resume during %s', async action => {
  await borrowed(true);
  const ending = record();
  const held = s.dap.hold('continue');
  const answer = s.call(action === 'close' ? 'close_debug_session' : 'detach_from_process');
  s.dap.send(response(await held, {}, 'no'));
  expect(JSON.parse(await answer).warning).toContain('refused to resume');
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
  const status = new Promise<void>(resolve => s.ipc.on('message', message => {
    if (message.status === 'detach_result') resolve();
  }));
  const answer = s.call('detach_from_process');
  await status;
  release();
  const reply = JSON.parse(await answer);
  expect(reply).toMatchObject({ success: true, message: 'No detach was sent: the debug adapter had ended the session.' + advice });
  expect(reply.warning).toBe(reply.message);
  expect(reply.released).toBeUndefined();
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
  expect(composeEnding(classifyEnding(ending), { tool: 'detach', terminate: true }).message)
    .toContain('No termination request was sent');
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
  if (answer) expect(JSON.parse(await answer)).toMatchObject({
    success: true, exitCode: 5, processEnded: true, message: 'The server requested termination. The program exited with code 5. The debug adapter answered the request. Whether the program exited because of this request or on its own was not observed.'
  });
  await proxy.stop();
  expect(ending.firstExit).toMatchObject({ code: 5, afterWrite });
  if (!afterWrite) expect(composeEnding(classifyEnding(ending), { tool: 'detach' })).toMatchObject({
    processEnded: true, exitCode: 5, message: expect.stringContaining('The program exited with code 5.')
  });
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
    expect(JSON.parse(await answer).message).toContain('step over was still pending');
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
  expect(JSON.parse(await s.call('detach_from_process', { terminateProcess: true }))).toMatchObject({
    success: true, message: 'No termination request was sent: no adapter answered (the debug target was lost).'
  });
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
    expect(reply.message).toContain('confirmed the detach in its response');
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
  expect(s.proxy.getDetachResult()?.error).toBe('no disconnect response');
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

it.each([true, false])('P2 p2 worker cutoff after T terminating=%s', async terminateDebuggee => {
  await s.open();
  await s.launch();
  const ending = record();
  const held = s.dap.hold('disconnect');
  const answer = s.proxy.sendDapRequest('disconnect', { terminateDebuggee }).catch(() => undefined);
  await held;
  const seen = once(s.client, 'terminated');
  s.dap.send(event('terminated'));
  await seen;
  s.client.shutdown();
  await answer;
  await s.proxy.stop();
  expect(ending.acts.at(-1)).toMatchObject({ closedBy: 'worker', terminated: true, outcome: 'no-answer' });
  expect((ending.acts.at(-1) as { by?: string }).by).toBe(terminateDebuggee ? undefined : 'terminated');
});

it.each(['P6', 'P7', 'P9'])('%s waits only on detach shutdown with T in details', async mode => {
  await borrowed();
  record().observe({ kind: 'exited', code: 1 });
  record().observe({ kind: 'terminated' });
  const error = new DapRequestFailure(mode === 'P6' ? 'socket' : 'shutdown', 'cancelled');
  vi.spyOn(s.proxy, 'sendDapRequestAs').mockRejectedValueOnce(error);
  const stop = Promise.resolve();
  const joined = vi.spyOn(stop, 'catch');
  Object.assign(s.proxy, { stopPromise: stop });
  await expect(s.proxy.sendDapRequest('disconnect', { terminateDebuggee: mode === 'P9' })).rejects.toBe(error);
  Object.assign(s.proxy, { stopPromise: undefined });
  expect(joined).toHaveBeenCalledTimes(mode === 'P7' ? 1 : 0);
});

it.each([9, undefined])('E14 E15b E40 natural attach end %s', async code => {
  await borrowed();
  const seen = once(s.proxy, 'terminated');
  s.dap.send(...(code ? [event('exited', { exitCode: code })] : []), event('terminated'));
  await seen;
  await s.proxy.stop();
  const message = code ? 'The program exited with code 9.'
    : 'The debug adapter ended the session; whether the process still runs was not observed.';
  expect(JSON.parse(await s.call('wait_for_stop')).message).toBe(message);
  // C24 the caller did not send a detach after the natural end.
  expect(JSON.parse(await s.call('detach_from_process')).message).toBe(code ? message
    : message + ' No detach was sent: the adapter had already ended the session.');
  expect(JSON.parse(await s.call('close_debug_session')).message).toContain(message);
});

it('E7 close after a single write with X and T keeps the exit', async () => {
  await s.open();
  await s.launch();
  const seen = once(s.proxy, 'exited');
  s.dap.send(event('exited', { exitCode: 3 }), event('terminated'));
  await seen;
  const reply = JSON.parse(await s.call('close_debug_session'));
  expect(reply).toMatchObject({ success: true, processEnded: true, exitCode: 3,
    message: expect.stringContaining('The program exited with code 3.') });
  expect(frames().length).toBeLessThanOrEqual(1);
});

it('E16d terminating detach with a failed stop reports failure', async () => {
  await borrowed();
  const proxy = s.proxy;
  vi.spyOn(proxy, 'stop').mockRejectedValueOnce(Error('stop failed'));
  const reply = JSON.parse(await s.call('detach_from_process', { terminateProcess: true }));
  expect(reply).toMatchObject({ success: false, warning: expect.stringContaining('Stopping the debugger failed'), detail: 'stop failed' });
  expect(reply.processEnded).toBeUndefined();
  await proxy.stop();
});

it('E41 remote socket loss followed by adapter status zero', async () => {
  await s.open();
  s.adapterProcess = new ChildProcess();
  policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }) });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  expect(JSON.parse(await s.call('attach_to_process', { host: '127.0.0.1', port: 4242 })).success).toBe(true);
  const proxy = s.proxy;
  s.client.once('close', () => s.adapterProcess!.emit('exit', 0, null));
  void s.dap.close();
  await vi.waitFor(() => expect(s.manager.getSession(s.id)?.state).toBe('error'));
  await proxy.stop();
  const reply = JSON.parse(await s.call('detach_from_process'));
  expect(frames()).toHaveLength(0);
  expect(reply.message).toMatch(/connection.*closed.*code=0.*no detach was sent/i);
  expect(reply.exitCode).toBeUndefined();
  expect(reply.released).toBeUndefined();
});

it('E40 a late program exit during shutdown supersedes the borrowed T sentence', async () => {
  await borrowed();
  const held = s.dap.hold('disconnect');
  const reported = once(s.proxy, 'exited');
  const wait = s.call('wait_for_stop');
  s.dap.send(event('terminated'));
  const request = await held;
  expect(JSON.parse(await wait).message).toBe('The debug adapter ended the session; whether the process still runs was not observed.');
  s.dap.send(event('exited', { exitCode: 9 }), response(request));
  await reported;
  await s.proxy.stop();
  for (const tool of ['wait_for_stop', 'close_debug_session']) {
    const reply = JSON.parse(await s.call(tool));
    expect(reply).toMatchObject({ success: true, exitCode: 9, processEnded: true,
      message: expect.stringContaining('The program exited with code 9.') });
    expect(reply.released).toBeUndefined();
  }
});

it('E16d removal failure keeps the row and the reply to the terminating request', async () => {
  await borrowed();
  const store = (s.manager as unknown as { sessionStore: { remove(id: string): void } }).sessionStore;
  vi.spyOn(store, 'remove').mockImplementationOnce(() => { throw Error('removal failed'); });
  const reply = JSON.parse(await s.call('detach_from_process', { terminateProcess: true }));
  expect(s.manager.getSession(s.id)).toBeDefined();
  expect(reply).toMatchObject({ success: false,
    message: "The server requested termination. The debug adapter answered the request. The program's exit was not observed. Failed to detach.", detail: 'removal failed' });
  expect(reply.processEnded).toBeUndefined();
});

it('C31 root close prefers the record over a conflicting policy fate', async () => {
  await borrowed();
  vi.spyOn(s.manager as unknown as { fateOfClose(): object }, 'fateOfClose').mockReturnValue({ released: true, processEnded: false });
  const seen = once(s.proxy, 'exited');
  s.dap.send(event('exited', { exitCode: 0 }));
  await seen;
  const closed = JSON.parse(await s.call('close_debug_session'));
  expect(closed.released).toBeUndefined();
  expect(closed.processEnded).toBe(true);
});

it('C32 a rejected force kill fails close', async () => {
  await s.open();
  await s.launch();
  record().recordAct({ kind: 'kill', outcome: 'rejected' });
  const closed = JSON.parse(await s.call('close_debug_session'));
  expect(closed.success).toBe(false);
  expect(closed.warning).toContain('Stopping the debugger failed');
  expect(JSON.stringify(closed)).not.toMatch(/worker/i);
});

it('C42 wait hoists an unconfirmed release warning', async () => {
  await borrowed();
  const held = s.dap.hold('disconnect');
  const answer = s.call('detach_from_process');
  s.dap.send(response(await held, {}, 'busy'));
  await answer;
  const wait = JSON.parse(await s.call('wait_for_stop'));
  expect(wait.warning).toContain('refused the request');
  expect(wait.detail).toBe('busy');
  expect(wait.warning).toContain('debug port');
});

it.each([false, true])('local Delve disconnect requests termination=%s without inferring exit', async terminate => {
  await s.open();
  policy({ getInitializationBehavior: GoAdapterPolicy.getInitializationBehavior });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
  const held = s.dap.hold('disconnect');
  const answer = s.call('detach_from_process', terminate ? { terminateProcess: true } : {});
  const request = await held;
  s.dap.send(response(request), event('terminated'));
  const result = JSON.parse(await answer);
  expect(request.arguments).toMatchObject({ terminateDebuggee: terminate });
  expect(result.success).toBe(true);
  expect(result.processEnded).toBeUndefined();
  if (terminate) expect(result.message).toContain("The program's exit was not observed");
  else expect(result.released).toBe(true);
});

it('Delve drops the terminating disconnect without a reply', async () => {
  await borrowed();
  const held = s.dap.hold('disconnect');
  const answer = s.call('detach_from_process', { terminateProcess: true });
  await held;
  await s.dap.close();
  expect(JSON.parse(await answer)).toMatchObject({
    success: true, connectionClosedBy: 'adapter',
    message: "The server requested termination. No answer (the adapter closed the connection). The program's exit was not observed."
  });
});

it('Dart close observes the exit between terminate and cleanup disconnect', async () => {
  await s.open();
  policy({ terminateBeforeDisconnect: true });
  await s.launch();
  Object.assign(s.worker, { adapterCapabilities: { supportsTerminateRequest: true } });
  const ending = record();
  const terminate = s.dap.hold('terminate');
  const disconnect = s.dap.hold('disconnect');
  const answer = s.call('close_debug_session');
  s.dap.send(response(await terminate), event('exited', { exitCode: -1 }));
  s.dap.send(response(await disconnect));
  const closed = JSON.parse(await answer);
  expect(ending.acts).toContainEqual(expect.objectContaining({ beforeWrite: 'exited' }));
  expect(ending.acts).toContainEqual({ kind: 'terminate', outcome: 'answered' });
  expect(closed).toMatchObject({ processEnded: true, exitCode: -1,
    message: 'Closed debug session: session-0. The server requested termination. The program exited with code -1. The adapter answered the separate DAP terminate request. Whether the program exited because of this request or on its own was not observed.' });
});
