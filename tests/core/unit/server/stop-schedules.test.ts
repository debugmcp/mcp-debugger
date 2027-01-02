import { ChildSessionManager } from '../../../../src/proxy/child-session-manager.js';
import { resolve } from 'node:path';
import { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { JsStepper } from '../../../../src/proxy/js-stepper.js';
import { stopOrder } from '../../../../src/proxy/stop-order.js';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { DartAdapterPolicy, JsDebugAdapterPolicy, MockAdapterPolicy, PythonAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { AdapterRegistry } from '../../../../src/adapters/adapter-registry.js';
import { requireScheduleBuild, StopSchedule, today } from '../../../test-utils/helpers/stop-schedule.js';
import { event, response, stack, stopped, threads } from '../../../test-utils/helpers/scripted-dap-adapter.js';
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

it('accepts a copied bootstrap with fractional milliseconds lost and checks freshness only for A1', () => {
  const files = {
    exists: () => true,
    read: () => Buffer.from('bootstrap'),
    list: () => ['worker.ts'],
    modified: (file: string) => file === 'src/proxy/proxy-bootstrap.js' ? 1000.75 : 1000
  };
  expect(() => requireScheduleBuild('built', files)).not.toThrow();
  const edited = { ...files, modified: (file: string) => file.endsWith('.ts') ? 1001 : 1000 };
  expect(() => requireScheduleBuild('scripted', edited)).not.toThrow();
  expect(() => requireScheduleBuild('built', edited)).toThrow(/pnpm build/);
  expect(() => requireScheduleBuild('built', { ...files, read: file => Buffer.from(file) })).toThrow(/pnpm build/);
  expect(() => requireScheduleBuild('scripted', { ...files, exists: () => false })).toThrow(/pnpm build/);
});

// Plain root, no backfill request or artificial hold. Required: described
// in receipt order. A single socket write feeds all the frames together.
// State is a separate observation. SessionManagerCore ignores continued
// while paused as stale, so paused alone says nothing about delivery order.
it.each([
  { label: 'stop, continue, output', expected: ['continued', 'output'], clearsReplay: true,
    tail: [event('continued', { threadId: 2 }), event('output', { output: 'after' })] },
  { label: 'stop, output', expected: ['output'], tail: [event('output', { output: 'after' })] },
  { label: 'stop, other thread continues', expected: ['continued'],
    tail: [event('continued', { threadId: 1, allThreadsContinued: false })] },
  { label: 'two stops', expected: ['step/1'], tail: [stopped('step', 1)], secondStop: true }
])('same-write root event order, replay slot and state for $label', async ({ tail, expected, clearsReplay, secondStop }) => {
  await s.open();
  await s.launch();
  const all = s.observe(1 + tail.length);
  s.dap.send(stopped('breakpoint', 2), ...tail);
  await all;
  const last = secondStop ? { reason: 'step', threadId: 1 } : { reason: 'breakpoint', threadId: 2 };
  expect(s.events.slice(1)).toEqual(['breakpoint/2', ...expected]);
  expect(s.proxy.getCurrentThreadId()).toBe(last.threadId);
  expect(s.lastStop).toEqual(clearsReplay ? null : last);
  expect({
    events: s.events.slice(1), state: s.manager.getSession(s.id)?.state,
    anchor: s.proxy.getCurrentThreadId(), replay: s.lastStop
  }).toMatchSnapshot();
  expect(today(await s.call('get_stack_trace'))).toMatchSnapshot();
});

it('a continued on another thread with omitted scope clears the published stop', async () => {
  await s.open();
  await s.launch();
  await s.stop('breakpoint', 2);
  expect(s.lastStop).toEqual({ reason: 'breakpoint', threadId: 2 });
  const seen = once(s.proxy, 'continued');
  s.dap.send(event('continued', { threadId: 1 }));
  await seen;
  expect(s.lastStop).toBeNull();
});

function policy(overrides: Partial<AdapterPolicy>) {
  s.policy = { ...MockAdapterPolicy, ...overrides };
  overridePolicy(s.manager, overrides);
  vi.spyOn(s.manager as unknown as { selectPolicy(): AdapterPolicy }, 'selectPolicy').mockReturnValue(s.policy);
}

it.each([
  ['sibling', 'continued', { threadId: 2, allThreadsContinued: false }, 1],
  ['same thread', 'continued', { threadId: 1, allThreadsContinued: false }, undefined],
  ['omitted scope', 'continued', { threadId: 2 }, undefined],
  ['all threads', 'continued', { threadId: 2, allThreadsContinued: true }, undefined],
  ['replacement', 'stopped', { threadId: 2, reason: 'breakpoint' }, 2],
  ['termination', 'terminated', {}, undefined]
] as const)('JS first stop held during source read: %s', async (_, name, body, expectedThread) => {
  await s.open();
  policy({
    stopNeedsSourceLine: JsDebugAdapterPolicy.stopNeedsSourceLine,
    normalizeStopReason: JsDebugAdapterPolicy.normalizeStopReason
  });
  s.dap.initial = '';
  await s.launch(false);
  const session = s.manager.getSession(s.id)!;
  const { fileSystem } = s.manager as unknown as { fileSystem: { readFile(): Promise<string> } };
  let release!: (source: string) => void;
  const reading = new Promise<void>(resolve => {
    vi.spyOn(fileSystem, 'readFile').mockImplementationOnce(() => new Promise<string>(answer => {
      release = answer;
      resolve();
    }));
  });
  s.dap.send(event('stopped', { reason: 'pause', description: 'Paused on debugger statement', threadId: 1 }));
  await reading;
  expect(session.lastStop).toBeUndefined();
  const seen = once(s.proxy, name);
  s.dap.send(event(name, body));
  await seen;
  const beforeRelease = session.lastStop;
  release('debugger;\n'.repeat(32));
  await new Promise<void>(resolve => setImmediate(resolve));
  if (expectedThread === undefined) expect(session.lastStop).toBeUndefined();
  else {
    expect(session.state).toBe('paused');
    expect(session.lastStop).toMatchObject({ reason: 'breakpoint', threadId: expectedThread });
    if (name === 'stopped') expect(session.lastStop).toBe(beforeRelease);
    expectNumbered();
    expect(today(await s.call('wait_for_stop'))).toMatchObject({
      location: expect.anything(), frames: [expect.anything()]
    });
  }
});

async function move(tool: string, command: string, reason = 'step') {
  const sent = s.dap.hold(command);
  const answer = s.call(tool);
  s.dap.send(response(await sent), stopped(reason));
  return answer;
}

async function flutter() {
  policy({ liveUpdate: DartAdapterPolicy.liveUpdate });
  await s.launch();
  // ProxyManager.start looks up the mock language independently of the
  // harness's policy override. Model the real reload dispatch there too.
  Object.assign(s.proxy, { resumeCommands: DartAdapterPolicy.liveUpdate!.resumeCommands });
  const seen = once(s.proxy, 'output');
  s.dap.send(event('flutter.appStart', { launchMode: 'run', supportsRestart: true }),
    event('flutter.appStarted', {}), event('output', { output: 'ready' }));
  await seen;
}

async function attach() {
  policy({ getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }) });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  return s.call('attach_to_process', { processId: 4242 });
}

it.each(['stop first', 'response first'])('continue reports the observed state and the paused answer describes B (%s)', async order => {
  await s.open();
  await s.launch();
  expect(s.events).toEqual(['entry/1']);
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  const request = await sent;
  if (order === 'stop first') await s.stop('breakpoint', 2);
  s.dap.send(response(request));
  const result = JSON.parse(await answer);
  if (order === 'response first') {
    expect(result).toEqual({ success: true, message: 'Continued execution', state: 'running' });
    await s.stop('breakpoint', 2);
  } else {
    expect(result).toEqual({
      success: true, message: 'Continued execution and paused again (breakpoint) at app.mock:22',
      state: 'paused', sessionId: 'session-0', lastStop: { reason: 'breakpoint', threadId: 2, timestamp: 0 },
      snapshot: { frames: [{ name: 'A', file: 'app.mock', line: 22 }], locals: { who: 'A', origin: 'stop 2 ref 221' } },
      location: { file: 'app.mock', line: 22, column: 1 }
    });
  }
  expect(JSON.parse(await s.call('wait_for_stop'))).toMatchObject({
    message: expect.stringMatching(/^Paused\b/),
    state: 'paused', lastStop: { reason: 'breakpoint', threadId: 2 },
    location: { file: 'app.mock', line: 22 }, snapshot: { frames: [{ line: 22 }] }
  });
});

it.each(['refused', 'accepted'])('pause during a %s continue distinguishes the earlier stop from a new one (#1644)', async outcome => {
  await s.open();
  await s.launch();
  const resumeSent = s.dap.hold('continue');
  const resume = s.call('continue_execution');
  const resumeRequest = await resumeSent;
  expect(state()).toBe('running');
  const pauseSent = s.dap.hold('pause');
  const pause = s.call('pause_execution');
  const pauseRequest = await pauseSent;
  if (outcome === 'refused') {
    s.dap.send(response(resumeRequest, {}, 'continue refused'));
    expect(await resume).toContain('continue refused');
    expect(state()).toBe('paused');
    s.dap.send(response(pauseRequest));
    const result = JSON.parse(await pause);
    expect(result).toMatchObject({
      state: 'paused', message: expect.stringContaining('still at its earlier stop'),
      location: { file: 'app.mock', line: 11 }
    });
    expect(result).not.toHaveProperty('stopReason');
  } else {
    s.dap.send(response(resumeRequest));
    expect(JSON.parse(await resume).state).toBe('running');
    // A new stop can have exactly the same thread and location.
    const trace = s.dap.hold('stackTrace');
    s.dap.send(response(pauseRequest), stopped('pause', 1));
    s.dap.send(response(await trace, stack('A', 1)));
    expect(JSON.parse(await pause)).toMatchObject({
      state: 'paused', message: 'Paused', stopReason: 'pause',
      location: { file: 'app.mock', line: 11 }
    });
  }
});

it('pause reports a new breakpoint during thread discovery (#1644)', async () => {
  await s.open();
  await s.launch();
  expect(JSON.parse(await s.call('continue_execution'))).toMatchObject({ success: true, state: 'running' });

  const discovery = s.dap.hold('threads');
  const pause = s.call('pause_execution');
  const request = await discovery;
  await s.stop('breakpoint', 2);
  s.dap.send(response(request, threads));

  const answer = await pause;
  expect(JSON.parse(answer)).toMatchObject({
    message: 'Paused', stopReason: 'breakpoint',
    location: { file: 'app.mock', line: 22 }
  });
  expect(answer).not.toContain('still at its earlier stop');
});

it('continue still reports the breakpoint when the adapter refuses its stack', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  const request = await sent;
  await s.stop('breakpoint', 2);
  const stack = s.dap.hold('stackTrace');
  s.dap.send(response(request));
  s.dap.send(response(await stack, {}, 'refused'));
  const result = JSON.parse(await answer);
  expect(result).toMatchObject({
    success: true, state: 'paused', sessionId: 'session-0',
    lastStop: { reason: 'breakpoint', threadId: 2 }
  });
  expect(result).not.toHaveProperty('location');
});

// Required: unchanged. The raw tools/call text is the compatibility fixture.
it('ordinary entry, breakpoint, two threads, step diff and end', async () => {
  await s.open();
  expect(await s.launch()).toMatchSnapshot();
  expect(s.events).toEqual(['entry/1']);
  expect(await s.call('continue_execution')).toMatchSnapshot();
  await s.stop('breakpoint', 2);
  expect(await s.call('wait_for_stop')).toMatchSnapshot();
  expect(await s.call('get_stack_trace', { threadId: 1 })).toMatchSnapshot();
  for (const [tool, command] of [['step_over', 'next'], ['step_into', 'stepIn'], ['step_out', 'stepOut']]) {
    // The step into a new line preserves both locals, including origin.
    s.dap.fixedOrigin = command === 'stepOut' ? undefined : 'ordinary';
    const sent = s.dap.hold(command);
    const answer = s.call(tool);
    const request = await sent;
    s.dap.send(response(request), stopped('step', 2));
    expect(await answer).toMatchSnapshot(tool);
  }
  expect(await s.call('continue_execution')).toMatchSnapshot();
  expect(await move('pause_execution', 'pause', 'pause')).toMatchSnapshot();
  expect(await s.call('continue_execution')).toMatchSnapshot();
  const ended = s.call('wait_for_stop');
  s.dap.send(event('exited', { exitCode: 0 }), event('terminated', {}));
  expect(await ended).toMatchSnapshot();
});

it('ordinary attach', async () => {
  await s.open();
  expect(await attach()).toMatchSnapshot();
});

it('ordinary restart', async () => {
  await s.open();
  policy({ restartViaDapRequest: true });
  await s.launch();
  expect(await move('restart_debugging', 'restart', 'breakpoint')).toMatchSnapshot();
});

// Required: described on both reads.
it('M1 paused Flutter reload has no stop and both reads work', async () => {
  await s.open();
  await flutter();
  expect(await s.call('hot_reload')).toMatchSnapshot();
  expect(await s.call('get_stack_trace')).toMatchSnapshot();
  expect(await s.call('get_stack_trace')).toMatchSnapshot();
});

// Required: described for response first. With a write first, changed or
// re-read. F deliberately violates the adapter assumption and is unchanged.
it.each(['response first', 'write first', 'unsupported F mixes B frames'])('C1 #720 TODAY: %s under entry reason', async order => {
  await s.open();
  await s.launch();
  const accepted = gate(), held = gate();
  if (order === 'response first') {
    const send = s.proxy.sendDapRequest.bind(s.proxy);
    vi.spyOn(s.proxy, 'sendDapRequest').mockImplementationOnce(async (...args) => {
      const reply = await send(...args);
      accepted.release();
      await held.wait;
      return reply;
    });
  }
  const read = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  const r = await read;
  if (order === 'response first') {
    s.dap.send(response(r, stack('A', 1)));
    await accepted.wait;
  }
  const write = s.dap.hold('continue');
  const resume = s.call('continue_execution');
  const c = await write;
  if (order !== 'response first') {
    s.dap.send(response(r, order.startsWith('unsupported') ? stack('B', 2) : stack('A', 1)));
  }
  held.release();
  s.dap.send(response(c));
  const stackAnswer = today(await answer);
  if (order === 'response first') expect(stackAnswer).toMatchSnapshot();
  else expect(stackAnswer).toEqual({
    success: true, state: 'running', frames: [],
    note: 'The program moved while the stack was being read. Call wait_for_stop or pause_execution.'
  });
  expect(today(await resume)).toMatchSnapshot();
});

async function delayedStop() {
  const pending = s.dap.hold('threads');
  s.dap.send(event('stopped', { reason: 'breakpoint' }));
  const r = await pending;
  return async () => {
    const decoded = s.decoded('threads');
    s.dap.send(response(r, { threads: [...threads.threads].reverse() }));
    await decoded;
  };
}

// Required: described on clean refusal, unclaimed on unanswered until
// first stable stack, changed/rebind after motion, no stale rollback.
it.each(['refused', 'dropped', 'write failure', 'continued', 'B held before write mixes entry and B frames', 'B before refusal', 'B after refusal'])
('B4 C2 M1 TODAY: continue %s', async mode => {
  await s.open();
  await s.launch();
  const release = mode.startsWith('B held') && await delayedStop();
  const refused = release && s.decoded('continue');
  const write = s.dap.hold('continue');
  if (mode === 'write failure') {
    const { socket } = s.client as unknown as { socket: import('node:net').Socket };
    vi.spyOn(socket, 'write').mockImplementationOnce((_data, callback: unknown) => {
      if (typeof callback === 'function') callback(new Error('local write failed'));
      return false;
    });
  }
  const answer = s.call('continue_execution');
  if (mode !== 'write failure') {
    const r = await write;
    if (mode === 'continued') {
      const seen = once(s.proxy, 'continued');
      s.dap.send(event('continued', { threadId: 1 }));
      await seen;
    }
    if (mode === 'B before refusal') await s.stop('breakpoint', 2);
    if (mode === 'dropped') s.expire!();
    else s.dap.send(response(r, {}, 'refused'));
  }
  if (refused) await refused;
  else await answer;
  if (mode === 'B after refusal') await s.stop('breakpoint', 2);
  if (mode.startsWith('B')) s.dap.name = 'B';
  // A withheld refusal can leave the parent running, with no read sent.
  const decoded = release && s.manager.getSession(s.id)?.state === 'paused' && s.decoded('stackTrace');
  const first = s.call('get_stack_trace');
  if (decoded) await decoded;
  if (release) await release();
  expect(today(await answer)).toMatchSnapshot();
  expect(today(await first)).toMatchSnapshot();
  expect(today(await s.call('get_stack_trace'))).toMatchSnapshot();
});

it.each(['get_local_variables', 'evaluate_expression', 'step_over', 'step_into', 'step_out', 'get_scopes', 'get_variables'])('#1374 %s binds A then B', async tool => {
  await s.open();
  await s.launch();
  const handle = tool === 'get_scopes' || tool === 'get_variables';
  const held = s.dap.hold(handle ? tool.slice(4) : 'stackTrace');
  const command = ({ step_over: 'next', step_into: 'stepIn', step_out: 'stepOut', evaluate_expression: 'evaluate' } as Record<string, string>)[tool];
  const action = command && s.dap.hold(command);
  const answer = s.call(tool, tool === 'get_scopes' ? { frameId: 110 } : tool === 'get_variables' ? { scope: 111 } :
    tool === 'evaluate_expression' ? { expression: 'increment()' } : {});
  const request = await held;
  await s.stop('breakpoint', 2);
  s.dap.name = 'B';
  s.dap.send(response(request, handle ? { scopes: [{ name: 'wrong', variablesReference: 7 }], variables: [{ name: 'wrong', value: 'B', variablesReference: 0 }] } : stack('A', 1)));
  if (action) {
    const sent = await action;
    if (command === 'evaluate') s.dap.send(response(sent, { result: 'B', variablesReference: 0 }));
    else s.dap.send(response(sent), stopped('step', 2));
    expect.soft(sent.arguments).toMatchObject(command === 'evaluate' ? { frameId: 220 } : { threadId: 2 });
  }
  const result = JSON.parse(await answer);
  if (handle) expect(result).toMatchObject({ state: 'paused', note: expect.stringContaining('get_stack_trace'), [tool.slice(4)]: [] });
  else if (!tool.startsWith('step')) expect(result.frame).toMatchObject({ line: 22, name: 'B' });
  if (command) expect(s.dap.requests.filter(r => r.command === command)).toHaveLength(1);
});

it.each([false, true])('#1374 locals restarts the walk after scopes, second interruption=%s', async twice => {
  await s.open();
  await s.launch();
  const start = s.dap.requests.length;
  const first = s.dap.hold('scopes');
  const second = twice && s.dap.hold('variables');
  const answer = s.call('get_local_variables');
  const scopes = await first;
  await s.stop('breakpoint', 2);
  s.dap.name = 'B';
  s.dap.send(response(scopes, { scopes: [{ name: 'Locals', variablesReference: 111, expensive: false }] }));
  if (second) {
    const variables = await second;
    await s.stop('breakpoint', 1);
    s.dap.send(response(variables, { variables: [{ name: 'who', value: 'C', variablesReference: 0 }] }));
  }
  const result = JSON.parse(await answer);
  if (twice) {
    expect(result).toMatchObject({ variables: [], state: 'paused', note: expect.stringContaining('get_stack_trace') });
    expect(result).not.toHaveProperty('frame');
  } else {
    expect(result.frame).toMatchObject({ name: 'B', line: 22 });
    expect(result.variables[0]).toMatchObject({ name: 'who', value: 'B' });
  }
  expect(s.dap.requests.slice(start).map(r => r.command)).toEqual(['stackTrace', 'scopes', 'stackTrace', 'scopes', 'variables']);
});

it('#1374 unchanged answers and request counts', async () => {
  await s.open();
  await s.launch();
  for (const [tool, args, commands] of [
    ['get_local_variables', {}, ['stackTrace', 'scopes', 'variables']],
    ['evaluate_expression', { expression: 'who' }, ['stackTrace', 'evaluate']],
    ['get_scopes', { frameId: 110 }, ['scopes']],
    ['get_variables', { scope: 111 }, ['variables']],
    ['step_over', {}, ['stackTrace', 'next', 'stackTrace', 'scopes', 'variables']]
  ] as const) {
    const start = s.dap.requests.length;
    const held = tool === 'step_over' ? s.dap.hold('next') : undefined;
    const answer = s.call(tool, args);
    if (held) s.dap.send(response(await held), stopped('step'));
    expect(await answer).toMatchSnapshot();
    expect(s.dap.requests.slice(start).map(r => r.command)).toEqual(commands);
  }
});

it('#1374 default evaluation loses the frame after send and keeps the value', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('evaluate');
  const answer = s.call('evaluate_expression', { expression: 'increment()' });
  const request = await sent;
  await s.stop('breakpoint', 2);
  s.dap.send(response(request, { result: '1', variablesReference: 0 }));
  const result = JSON.parse(await answer);
  expect(result).toMatchObject({ result: '1', anchorNote: expect.stringMatching(/evaluated.*frame/i) });
  expect(result).not.toHaveProperty('frame');
  expect(s.dap.requests.filter(r => r.command === 'evaluate')).toHaveLength(1);
});

it.each([false, true])('M2 evaluate once, motion=%s', async motion => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('evaluate');
  const answer = s.call('evaluate_expression', { expression: 'increment()', frameId: 110 });
  const r = await sent;
  if (motion) await s.stop('breakpoint', 2);
  s.dap.send(response(r, { result: '1', variablesReference: 0 }));
  const result = await answer;
  if (motion) expect(JSON.parse(result)).toMatchObject({ result: '1', anchorNote: expect.stringMatching(/evaluated.*frame/i) });
  else expect(today(result)).toMatchSnapshot();
  expect(s.dap.requests.filter(r => r.command === 'evaluate')).toHaveLength(1);
});

it.each(['all', 'single', 'child', 'multiple'])('step ownership: step_into keeps its note after continued (%s)', async mode => {
  await s.open();
  const childRoutedCommands = new Set(['stepIn']);
  if (mode === 'child') policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands
  }) });
  await s.launch();
  const dap = mode === 'child' ? (await s.target()).child : s.dap;
  const sent = dap.hold('stepIn');
  const answer = s.call('step_into');
  const request = await sent;
  const ack = event('continued', { threadId: 1, allThreadsContinued: mode === 'all' });
  dap.send(response(request), ack, ...(mode === 'multiple' ? [ack] : []), stopped('step'));
  expect(today(await answer).note).toContain("The stop is in 'A' at the same visible call-stack depth as before step_into.");
  expect(s.manager.getSession(s.id)?.lastStepProvenance?.origin).toBeDefined();
});

it.each([true, false])('step ownership: continued after landing (all=%s)', async allThreadsContinued => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('stepIn');
  const answer = s.call('step_into');
  const request = await sent;
  const owner = s.manager.getSession(s.id)?.inFlightStep?.owner;
  expect(owner).toBeDefined();
  s.dap.send(response(request), stopped('step'), event('continued', { threadId: 2, allThreadsContinued }));
  const result = today(await answer);
  const order = stopOrder(s.proxy);
  expect(order.ownsLanding(owner, order.latestStopSeq)).toBe(!allThreadsContinued);
  if (allThreadsContinued) expect(result.note).toBeUndefined();
  else expect(result.note).toContain('same visible call-stack depth');
});

it.each([true, false])('pending step_out collected by wait_for_stop (foreign pause=%s)', async foreign => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('stepOut');
  const answer = s.call('step_out');
  s.dap.send(response(await sent));
  await s.proxy.sendDapRequest('threads', {});
  await vi.advanceTimersByTimeAsync(5100);
  expect(today(await answer).pending).toBe(true);
  vi.useRealTimers();
  if (foreign) await s.proxy.sendDapRequest('pause', { threadId: 1 });
  expect(s.manager.getSession(s.id)?.inFlightStep?.owner).toBeDefined();
  await s.stop('step', 1);
  const result = today(await s.call('wait_for_stop'));
  expect(result.state).toBe('paused');
  expect(!!s.manager.getSession(s.id)?.lastStepProvenance).toBe(!foreign);
  if (foreign) expect(result.note).toBeUndefined();
  else expect(result.note).toContain('same visible call-stack depth');
});

it('step ownership: Dart token positions take three acknowledged next requests', async () => {
  await s.open();
  policy({ stepsByTokenPosition: true });
  await s.launch();
  let line = 1;
  vi.spyOn(s.dap, 'frame').mockImplementation(() => stack('A', line));
  const requests = [s.dap.hold('next'), s.dap.hold('next'), s.dap.hold('next')];
  const answer = s.call('step_over');
  for (const [index, sent] of requests.entries()) {
    const request = await Promise.race([sent, answer]);
    if (typeof request === 'string') throw Error('Repeat stopped early: ' + request);
    if (index === 2) line = 2;
    s.dap.send(response(request), event('continued', { threadId: 1, allThreadsContinued: false }), stopped('step'));
  }
  expect(today(await answer)).toMatchObject({ message: expect.stringContaining('in 3 steps'), location: { line: 21 } });
  expect(s.manager.getSession(s.id)?.lastStepProvenance?.origin).toBeDefined();
});

it('step ownership: js stepper walks skipped code on the program target', async () => {
  await s.open();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands: new Set(['stepIn'])
  }) });
  await s.launch();
  const { manager, child } = await s.target();
  const commands: string[] = [];
  const frame = (scriptId: string) => ({
    functionName: scriptId, functionLocation: { scriptId, lineNumber: 0, columnNumber: 0 },
    location: { scriptId, lineNumber: 10 + commands.length, columnNumber: 0 }
  });
  const cdp = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    async send<T>(method: string): Promise<T> {
      if (method.startsWith('Debugger.step')) {
        commands.push(method);
        setImmediate(() => {
          cdp.emit('cdp-event', 'Debugger.resumed', {});
          stepper.withholds({ seq: 0, type: 'event', event: 'continued', body: { threadId: 1, allThreadsContinued: false } });
          const frames = commands.length === 1 ? [frame('lib'), frame('A')] : [frame('A')];
          cdp.emit('cdp-event', 'Debugger.paused', { reason: 'step', callFrames: frames });
          stepper.withholds({ seq: 0, type: 'event', event: 'stopped', body: { threadId: 1, reason: 'pause' } });
        });
      }
      return {} as T;
    }
  });
  const stepper = new JsStepper({
    target: { sendRequest: async () => ({ body: { stackFrames: [{
      ...stack('A', 1).stackFrames[0], presentationHint: commands.length === 1 ? 'deemphasize' : 'normal'
    }] } }) as never },
    deliver: evt => child.send(evt)
  });
  Object.assign(manager, { stepper });
  stepper.attachCdp(cdp);
  stepper.setEnabled(true);
  cdp.emit('cdp-event', 'Debugger.paused', { reason: 'step', callFrames: [frame('A')] });
  const result = today(await s.call('step_into'));
  expect(commands).toEqual(['Debugger.stepInto', 'Debugger.stepInto']);
  expect(result.state).toBe('paused');
  expect(s.manager.getSession(s.id)?.lastStepProvenance?.origin).toBeDefined();
});

it.each([1, 2])('step ownership: continued on t%s before step dispatch', async threadId => {
  await s.open();
  await s.launch();
  const send = s.proxy.sendDapRequest.bind(s.proxy);
  vi.spyOn(s.proxy, 'sendDapRequest').mockImplementation(async (...args) => {
    if (args[0] === 'stepIn') {
      const seen = once(s.proxy, 'continued');
      s.dap.send(event('continued', { threadId, allThreadsContinued: false }));
      await seen;
    }
    return send(...args);
  });
  const sent = s.dap.hold('stepIn');
  const answer = s.call('step_into');
  s.dap.send(response(await sent), stopped('step'));
  const result = today(await answer);
  if (threadId === 1) expect(result.note).toBeUndefined();
  else expect(result.note).toContain('same visible call-stack depth');
  expect(!!s.manager.getSession(s.id)?.lastStepProvenance).toBe(threadId === 2);
});

it.each(['pause', 'continue', 'next', 'restart', 'hotReload'])('step ownership: foreign %s disowns the landing', async command => {
  await s.open();
  await flutter();
  const sent = s.dap.hold('stepIn');
  const answer = s.call('step_into');
  const request = await sent;
  await s.proxy.sendDapRequest(command, { threadId: 1 });
  s.dap.send(response(request), stopped('step'));
  expect(today(await answer).note).toBeUndefined();
  expect(s.manager.getSession(s.id)?.lastStepProvenance).toBeUndefined();
});

it.each(['held B', 'reload', 'held B same thread', 'reload same thread'])('C2: step provenance after %s', async label => {
  const mode = label.startsWith('reload') ? 'reload' : 'held B';
  const same = label.endsWith('same thread');
  await s.open();
  // Required: changed origin for held B, unchanged for a write marker alone.
  if (mode === 'reload') await flutter();
  else await s.launch();
  // Introduce B after the origin read. A future ordered worker could
  // otherwise hold the origin response and never see the step.
  let release: (() => Promise<void>) | undefined;
  if (mode === 'held B') {
    const send = s.proxy.sendDapRequest.bind(s.proxy);
    vi.spyOn(s.proxy, 'sendDapRequest').mockImplementation(async (...args) => {
      if (args[0] === 'next') release = await delayedStop();
      return send(...args);
    });
  }
  const reload = mode === 'reload' && s.dap.hold('hotReload');
  const updating = reload && s.call('hot_reload');
  const update = await reload;
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  const r = await sent;
  if (mode === 'held B') expect(release).toBeDefined();
  expect(r.arguments).toMatchSnapshot();
  if (update) s.dap.send(response(update));
  if (updating) expect(today(await updating)).toMatchSnapshot();
  if (release) await release();
  s.dap.send(response(r), stopped('step', same ? 1 : 2));
  const result = await answer;
  const provenance = s.manager.getSession(s.id)?.lastStepProvenance;
  if (!same || mode === 'held B') expect(provenance).toBeUndefined();
  else expect(provenance?.origin).toBeDefined();
  expect(today(result)).toMatchSnapshot();
  expect(s.dap.requests.filter(r => r.command === 'next')).toHaveLength(1);
});

// Required: described in observation order. The same lastStop feeds the
// mirror's getLastStop and the configured status replay.
it.each(['control', 'missing id', 'all threads'])('B1 B3 C3 C4: %s publication order', publicationOrder);
it('B1 B3 C3 C4 Java publication order', () => publicationOrder('Java'));

async function publicationOrder(mode: string) {
  await s.open();
  if (mode === 'Java') policy({ name: 'java' });
  await s.launch();
  const mirror = { broadcastEvent: (name: string) => s.mirror.push(name), close: async () => {} };
  Object.assign(s.worker, { mirrorServer: mirror });
  if (mode === 'control') {
    await s.stop('breakpoint', 2);
    const seen = once(s.proxy, 'continued');
    s.dap.send(event('continued', { threadId: 2 }));
    await seen;
  } else if (mode === 'Java') {
    const send = vi.spyOn(s.client, 'sendRequest');
    const both = s.observe(2);
    s.dap.send(event('stopped', { reason: 'pause', threadId: 1, allThreadsStopped: true }), stopped('breakpoint', 2));
    await both;
    expect(send.mock.calls.map(([command]) => command)).not.toContain('threads');
    expect(s.events.slice(1)).toEqual(['pause/1', 'breakpoint/2']);
    expect(s.lastStop).toEqual({ reason: 'breakpoint', threadId: 2 });
    expect(s.proxy.getCurrentThreadId()).toBe(2);
  } else {
    const pause = s.dap.hold('threads');
    const both = s.observe(3);
    s.dap.send(event('stopped', { reason: 'pause', allThreadsStopped: true }), event('output', { output: 'after' }),
      mode === 'missing id' ? event('continued', { threadId: 2 }) : stopped('breakpoint', 2));
    s.dap.send(response(await pause, threads));
    await both;
    expect(s.events.slice(1)).toEqual(['pause/1', 'output', mode === 'missing id' ? 'continued' : 'breakpoint/2']);
  }
  expect({ events: s.events, mirror: s.mirror, replay: s.lastStop, thread: s.proxy.getCurrentThreadId() }).toMatchSnapshot();
  expect(today(await s.call('get_stack_trace'))).toMatchSnapshot();
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  const request = await sent;
  s.dap.send(response(request));
  await answer;
  Object.assign(s.worker, { mirrorServer: undefined });
  expect(request.arguments).toMatchSnapshot();
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

// Required: changed or described at B. No response should pass this stop.
it('B2 TODAY (#1511): bridge holds B and output while B frames answer under A', async () => {
  await s.open();
  const childRoutedCommands = new Set<string>();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands
  }) });
  await s.launch();
  const { manager, child, target } = await s.target();
  const entered = gate(), held = gate();
  // Harness-dependent bridge gate. PR 3 must move it to the ordered child path.
  manager.cdpBridge = {
    hasArmedOrPending: () => true,
    processStoppedEvent: async (e: unknown) => {
      entered.release();
      await held.wait;
      return e;
    }
  };
  try {
    childRoutedCommands.add('stackTrace');
    child.name = 'B';
    child.send(stopped('breakpoint', 2), event('output', { output: 'after' }));
    await entered.wait;
    const decoded = s.decoded('stackTrace', target);
    const answer = s.call('get_stack_trace');
    const both = s.observe(2);
    await decoded;
    const before = [...s.events];
    held.release();
    await both;
    expect(today(await answer)).toMatchSnapshot();
    expect(before).toMatchSnapshot();
    expect({ events: s.events, anchor: s.proxy.getCurrentThreadId(), replay: s.lastStop }).toMatchSnapshot();
  } finally {
    held.release();
    target.shutdown('test complete');
  }
});

// Required: described at B. A7's settle reads the slot once. Force B
// before that read, rather than making the stack race another replacement.
it('A7 TODAY: wait settle selects B consistently', async () => {
  await s.open();
  await s.launch();
  const session = s.manager.getSession(s.id)!;
  const original = session.lastStop;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const answer = s.call('wait_for_stop');
  await vi.advanceTimersByTimeAsync(0);
  s.dap.name = 'B';
  await s.stop('breakpoint', 2);
  expect(session.lastStop).not.toBe(original);
  await vi.advanceTimersToNextTimerAsync();
  vi.useRealTimers();
  expect(today(await answer)).toMatchSnapshot();
});

// Required: changed or described. Both the root and the child are real
// connections. Hold the root's first motion until adoption has completed.
it.each(['ordinary', 'A frame with B locals', 'root overtakes child'])('A4 child launch: %s', async mode => {
  const overlap = mode !== 'ordinary';
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  const ready = s.dap.hold('configurationDone');
  const answer = s.launch();
  const request = await ready;
  const configured = once(s.proxy, 'adapter-configured');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  s.dap.send(response(request));
  await configured;
  const adopted = once(s.manager, 'child-session-adopted');
  const child = s.dap.reportChild();
  const read = child.hold('stackTrace');
  const [id] = await adopted;
  // A stopOnEntry root remains INITIALIZING until its first motion.
  const running = once(s.proxy, 'continued');
  s.dap.send(event('continued', { threadId: 1 }));
  await running;
  await vi.advanceTimersByTimeAsync((s.manager as unknown as { launchHoldMs: number }).launchHoldMs);
  vi.useRealTimers();
  const r = await read;
  if (mode === 'root overtakes child') {
    s.dap.name = 'B';
    await s.stop('breakpoint', 2);
  } else if (overlap) {
    const seen = once(s.manager.getSession(id)!.proxyManager!, 'stopped');
    child.name = 'B';
    child.send(stopped('step', 2));
    await seen;
  }
  child.send(response(r, stack('A', 1)));
  expectNumbered(id);
  if (mode === 'root overtakes child') {
    const result = today(await answer);
    expect(result).toMatchObject({ state: 'paused', reason: 'breakpoint', frames: [{ name: 'B' }], locals: { who: 'B' } });
    expect(result.child).toBeUndefined();
    expect(result.pending).toBeUndefined();
    expect(s.manager.getSession(id)?.snapshotDiffBase).toBeUndefined();
  } else if (overlap) expect(today(await answer)).toMatchObject({ locals: { who: 'B' }, frames: [{ name: 'B', file: 'app.mock', line: 22 }] });
  else expect(await answer).toMatchSnapshot();
});

// Required: changed after motion. Characterize each independent refusal path.
it.each(['step_over', 'restart_debugging'])('B4 TODAY: %s refused after continued', async tool => {
  await s.open();
  policy({ restartViaDapRequest: true });
  await s.launch();
  const write = s.dap.hold(tool === 'step_over' ? 'next' : 'restart');
  const answer = s.call(tool);
  const r = await write;
  const moved = once(s.proxy, 'continued');
  s.dap.send(event('continued', { threadId: 1 }));
  await moved;
  s.dap.send(response(r, {}, 'refused'));
  expect(today(await answer)).toMatchSnapshot();
  expect(today(await s.call('get_stack_trace'))).toMatchSnapshot();
});

// Required: changed after termination, ordered behind the terminal event.
it('B6 M4 TODAY: stack overtakes terminal drain and synthetic exit', async () => {
  await s.open();
  policy({ debuggeeExitCodeFromOutput: () => 9 });
  await s.launch();
  const entered = gate(), held = gate();
  vi.spyOn(s.worker as unknown as { waitForAdapterStdioDrain(): Promise<void> }, 'waitForAdapterStdioDrain')
    .mockImplementationOnce(() => { entered.release(); return held.wait; });
  const read = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  const r = await read;
  const decoded = s.decoded('stackTrace');
  s.dap.send(event('output', { output: 'exit 9' }), event('terminated'), response(r, stack('A', 1)));
  await Promise.all([entered.wait, decoded]);
  const before = { events: [...s.events], replay: s.lastStop };
  // The first terminal event starts proxy teardown. Observe the second
  // envelope on IPC, where the worker actually publishes it.
  // Harness-dependent third snapshot. The IPC double emits exit without
  // waiting for close. PR 3 must recheck this against the terminal outbox.
  const terminal = gate();
  const sent: string[] = [];
  s.ipc.on('message', m => {
    if (m.type === 'dapEvent') sent.push(m.event);
    if (m.event === 'terminated') terminal.release();
  });
  held.release();
  await terminal.wait;
  expect(today(await answer)).toMatchSnapshot();
  expect(before).toMatchSnapshot();
  expect({ sent, events: s.events }).toMatchSnapshot();
});

// Required: unchanged single delivery. Force the event *before* the
// configuration response, so the readiness status actually carries a stop.
it('B5 TODAY: ordered early stop still has a duplicate replay', async () => {
  await s.open();
  const ready = s.dap.hold('configurationDone');
  const launch = s.launch();
  const request = await ready;
  const statuses: object[] = [];
  s.ipc.on('message', m => {
    if (m.status === 'adapter_configured_and_launched') statuses.push(m.lastStop);
  });
  await s.stop('breakpoint');
  s.dap.send(response(request));
  expect(today(await launch)).toMatchSnapshot();
  expect({ statuses, events: s.events }).toMatchSnapshot();
});

it('M4 Dart sibling resumes leave held entries and pending drops on their own threads', async () => {
  await s.open();
  policy({ suppressesAdapterEntryStop: true });
  s.dap.initial = 'breakpoint';
  await s.launch();
  const seen = once(s.proxy, 'output');
  const resume = (threadId: number) => event('continued', { threadId, allThreadsContinued: false });
  s.dap.send(stopped('entry', 1), resume(2), stopped('step', 2), resume(3), resume(1),
    event('output', { output: 'barrier' }));
  await seen;
  expect(s.events.slice(1)).toEqual(['continued', 'step/2', 'continued', 'output']);
  expect(s.lastStop).toEqual({ reason: 'step', threadId: 2 });
});

it.each([{ threadId: 2 }, { threadId: 2, allThreadsContinued: true }])(
  'M4 Dart entry cancelled by %j also resumes the published breakpoint',
  async resume => {
    await s.open();
    policy({ suppressesAdapterEntryStop: true });
    await s.launch();
    await s.stop('breakpoint', 2);
    expect(s.lastStop).toEqual({ reason: 'breakpoint', threadId: 2 });
    const seen = once(s.proxy, 'output');
    s.dap.send(stopped('entry', 1), event('continued', resume), event('output', { output: 'barrier' }));
    await seen;
    expect(s.events.slice(1)).toEqual(['breakpoint/2', 'continued', 'output']);
    expect(s.lastStop).toBeNull();
  }
);

it('M4 Dart entry drop cannot swallow the next breakpoint resume', async () => {
  await s.open();
  policy({ suppressesAdapterEntryStop: true });
  await s.launch();
  const seen = once(s.proxy, 'output');
  s.dap.send(stopped('entry', 1), stopped('step', 2),
    event('continued', { threadId: 2, allThreadsContinued: true }), stopped('breakpoint', 1),
    event('continued', { threadId: 1, allThreadsContinued: false }), event('output', { output: 'barrier' }));
  await seen;
  expect(s.events.slice(1)).toEqual(['step/2', 'continued', 'breakpoint/1', 'continued', 'output']);
  expect(s.lastStop).toBeNull();
});

it('M4 Dart entry matched', () => dartEntry({ threadId: 1, allThreadsContinued: false }, ['continued', 'output']));
it('M4 Dart entry omitted scope cancels hold', () => dartEntry({ threadId: 2 }, ['continued', 'output']));
it('M4 Dart entry other thread preserves hold', () =>
  dartEntry({ threadId: 2, allThreadsContinued: false }, ['continued', 'output', 'entry/1']));
it('M4 Dart entry superseded drops bookkeeping resume', () =>
  dartEntry({ threadId: 1, allThreadsContinued: false }, ['step/2', 'output'], true));
it('M4 Dart entry superseded forwards all-thread resume and clears replay', () =>
  dartEntry({ threadId: 1, allThreadsContinued: true }, ['step/2', 'continued', 'output'], true));

async function dartEntry(resume: { threadId: number; allThreadsContinued?: boolean }, expected: string[], superseded = false) {
  await s.open();
  policy({ suppressesAdapterEntryStop: true });
  s.dap.initial = 'breakpoint';
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const seen = once(s.proxy, 'output');
  s.dap.send(stopped('entry'), ...(superseded ? [stopped('step', 2)] : []),
    event('continued', resume),
    event('output', { output: 'barrier' }));
  await seen;
  await vi.advanceTimersByTimeAsync((s.worker.constructor as unknown as { ENTRY_STOP_HOLD_MS: number }).ENTRY_STOP_HOLD_MS);
  // Drain queued IPC after the hold expires.
  await new Promise<void>(resolve => setImmediate(resolve));
  vi.useRealTimers();
  expect(s.events).toEqual(['breakpoint/1', ...expected]);
  if (superseded) {
    expect(s.lastStop).toEqual(resume.allThreadsContinued ? null : { reason: 'step', threadId: 2 });
  }
  expect({ events: s.events, replay: s.lastStop, thread: s.proxy.getCurrentThreadId() }).toMatchSnapshot();
  expect(today(await s.call('get_stack_trace'))).toMatchSnapshot();
}

// Required: described as received at the candidate H, no late amendment.
it('B1 TODAY: no cap at 250ms, response passes backfill', async () => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const release = await delayedStop();
  await vi.advanceTimersByTimeAsync(250);
  const decoded = s.decoded('stackTrace');
  const answer = s.call('get_stack_trace');
  await decoded;
  const before = [...s.events];
  await release();
  vi.useRealTimers();
  expect(today(await answer)).toMatchSnapshot();
  expect(before).toMatchSnapshot();
  expect(s.events).toMatchSnapshot();
});

// A variables refusal is usually folded into incomplete locals. Exercise
// both that path and FAILED by rejecting extraction after the wire refusal.
// Required: unchanged (no motion).
it.each(['incomplete', 'rejected extraction'])('A5 TODAY: refused variables without overlap, %s', async mode => {
  await s.open();
  await s.launch();
  await s.stop('breakpoint');
  if (mode === 'rejected extraction') {
    // PR 4 must retarget this boundary when snapshot composition moves.
    const manager = s.manager as unknown as { extractLocalsFromResolved(...args: unknown[]): Promise<{ incomplete?: boolean }> };
    const extract = manager.extractLocalsFromResolved.bind(manager);
    vi.spyOn(manager, 'extractLocalsFromResolved').mockImplementationOnce(async (...args) => {
      const result = await extract(...args);
      if (result.incomplete) throw Error('locals extraction failed');
      return result;
    });
  }
  const read = s.dap.hold('variables');
  const answer = s.call('wait_for_stop');
  s.dap.send(response(await read, {}, 'refused'));
  expect(today(await answer)).toMatchSnapshot();
});

// Required: described or changed. A refusal absorbed by extraction still
// hits the identity guard. A timeout or rejected extraction bypasses it.
it.each(['scopes', 'variables', 'failure', 'timeout'])('A5 rebinds wait across %s', async mode => {
  await s.open();
  await s.launch();
  await s.stop('breakpoint');
  const read = s.dap.hold(mode === 'scopes' ? 'scopes' : 'variables');
  const stackRead = mode === 'timeout' && s.dap.hold('stackTrace');
  const answer = s.call('wait_for_stop');
  if (stackRead) {
    const request = await stackRead;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    s.dap.send(response(request, s.dap.frame(request.arguments.threadId)));
  }
  const r = await read;
  s.dap.name = 'B';
  await s.stop('step', 2);
  if (mode === 'timeout') {
    await vi.advanceTimersByTimeAsync((s.manager as unknown as { snapshotLocalsTimeoutMs: number }).snapshotLocalsTimeoutMs);
    vi.useRealTimers();
  }
  if (mode === 'scopes') s.dap.send(response(r, { scopes: [{ name: 'Locals', variablesReference: 311 }] }));
  else if (mode !== 'timeout') s.dap.send(response(r, { variables: [] }, mode === 'failure' ? 'lost' : undefined));
  expect(today(await answer)).toMatchObject({ locals: { who: 'B' }, frames: [expect.objectContaining({ name: 'B' })] });
  if (mode === 'timeout') s.dap.send(response(r, { variables: [] }));
  expect(today(await s.call('wait_for_stop'))).toMatchSnapshot();
});

// Required: unchanged. A raw id has no stop provenance.
it('M2 reused reference 7 reads the current value', async () => {
  await s.open();
  await s.launch();
  s.dap.reuseReference = true;
  for (const name of ['A', 'B']) {
    s.dap.name = name;
    await s.stop('breakpoint');
    expect(today(await s.call('get_variables', { scope: 7 }))).toMatchSnapshot();
  }
});

// Required: changed or described at re-selection. No speculative effects.
it.each(['release', 'cancel', 'deadline', 'reselect'])('M3 wait after prepare then %s', async mode => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  await s.call('continue_execution');
  const adopted = once(s.manager, 'child-session-adopted');
  s.dap.reportChild();
  const [id] = await adopted;
  const child = s.manager.getSession(id)!;
  const entered = gate(), held = gate();
  // Hold the release barrier between preparation and publication.
  const operations = s.manager as unknown as { settleInFlightChildReleases(): Promise<void> };
  vi.spyOn(operations, 'settleInFlightChildReleases').mockImplementationOnce(() => {
    entered.release();
    return held.wait;
  });
  const controller = new AbortController();
  const answer = s.call('wait_for_stop', { timeout: 3000 }, controller.signal);
  await entered.wait;
  const effects = () => ({
    base: child.snapshotDiffBase?.rendered, thread: child.proxyManager?.getCurrentThreadId(),
    provenance: child.lastStepProvenance?.flavor, hints: Array.from(child.run.deliveredStepFilterHints ?? [])
  });
  expect(effects()).toMatchObject({ base: undefined, hints: [], provenance: undefined });
  if (mode === 'release') await s.call('close_debug_session', { sessionId: id });
  else await s.call('continue_execution', { sessionId: id });
  if (mode === 'cancel') controller.abort();
  if (mode === 'deadline') {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 4000);
  }
  if (mode === 'reselect' || mode === 'release') await s.stop('breakpoint', 2);
  held.release();
  const result = today(await answer);
  if (mode === 'release' || mode === 'reselect') {
    expect(result).toMatchObject({ sessionId: 'session-0', state: 'paused', lastStop: { threadId: 2 } });
  } else {
    expect(result).toMatchObject({ state: 'running', pending: true });
    expect(result.frames).toBeUndefined();
  }
  expect(result).toMatchSnapshot();
  if (mode === 'deadline') vi.mocked(Date.now).mockRestore();
  expect(effects().base).toBeUndefined();
  if (mode !== 'release') {
    const next = s.dap.child!;
    const stoppedAgain = once(child.proxyManager!, 'stopped');
    next.send(stopped('step'));
    await stoppedAgain;
    expect(today(await s.call('wait_for_stop', { sessionId: id }))).toMatchSnapshot();
  }
});

it.each<[string, boolean]>([
  ['TODAY: root stack during child motion, wrong tag=false', false],
  ['rejects a wrong tag and waits for the root stack during child motion', true]
])('M5 %s', async (_label, wrong) => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  const child = s.dap.reportChild();
  const [id] = await adopted;
  const read = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  const r = await read;
  const seen = once(s.manager.getSession(id)!.proxyManager!, 'stopped');
  child.send(stopped('step', 2));
  await seen;
  if (wrong) {
    const settled = vi.fn();
    void answer.then(settled, settled);
    let intercepted = false;
    const original = new Promise<object>(resolve => {
      s.ipc.prependListener('message', m => {
        if (intercepted || m.type !== 'dapResponse' || m.response?.command !== 'stackTrace') return;
        intercepted = true;
        resolve({ ...m });
        m.sessionId = id;
      });
    });
    s.dap.send(response(r, stack('A', 1)));
    const correct = await original;
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    s.ipc.emit('message', correct);
  } else {
    s.dap.send(response(r, stack('A', 1)));
  }
  expect(today(await answer)).toMatchSnapshot();
});

// Required: described or changed. The listing projection itself is
// unchanged. A type fence (M6) has no runtime interleaving.
it('A6 explicit stack accepted before B keeps its frames without adopting its thread', async () => {
  await s.open();
  await s.launch();
  const get = s.server.getStackTrace.bind(s.server);
  vi.spyOn(s.server, 'getStackTrace').mockImplementationOnce(async (...args) => {
    const result = await get(...args);
    expect(s.proxy.getCurrentThreadId()).toBe(1);
    await s.stop('breakpoint', 1);
    return result;
  });
  const result = today(await s.call('get_stack_trace', { threadId: 2 }));
  expect(result).toMatchObject({ reason: 'entry', threadId: 2, frames: [expect.objectContaining({ line: 12 })] });
  expect(s.proxy.getCurrentThreadId()).toBe(1);
});

it.each(['discovery', 'explicit'])('A6 M3 M6: %s returns B frames with B stop', async mode => {
  await s.open();
  await s.launch();
  const discovery = mode === 'discovery';
  // Force implicit discovery without changing the explicit-thread control.
  if (discovery) Object.assign(s.proxy, { currentThreadId: null });
  const read = s.dap.hold(discovery ? 'threads' : 'stackTrace');
  const answer = s.call('get_stack_trace', discovery ? {} : { threadId: 1 });
  const request = await read;
  await s.stop('breakpoint', 2);
  s.dap.name = 'B';
  s.dap.send(response(request, discovery ? threads : stack('B', 2)));
  expect(today(await answer)).toMatchObject({
    reason: 'breakpoint', threadId: discovery ? 2 : 1, frames: [expect.objectContaining({ name: 'B' })]
  });
  const listed = s.manager.getAllSessions().find(row => row.id === s.id);
  expect({ anchor: s.proxy.getCurrentThreadId(), listed: listed?.lastStop?.threadId }).toEqual({ anchor: discovery ? 2 : 1, listed: 2 });
});

// Required: changed. Hold after acceptance so the old worker can finish
// shutdown normally and a new proxy can start for the same session id.
it('M5 wait rebinds across proxy replacement', async () => {
  await s.open();
  await s.launch();
  const previous = s.proxy;
  const accepted = gate(), held = gate();
  const send = previous.sendDapRequest.bind(previous);
  vi.spyOn(previous, 'sendDapRequest').mockImplementationOnce(async (...args) => {
    const reply = await send(...args);
    accepted.release();
    await held.wait;
    return reply;
  });
  const answer = s.call('wait_for_stop');
  await accepted.wait;
  s.dap.initial = 'breakpoint';
  s.dap.name = 'B';
  const restart = await s.call('restart_debugging');
  held.release();
  expect(today(restart)).toMatchSnapshot();
  expect(s.proxy === previous).toMatchSnapshot();
  expect(today(await answer)).toMatchObject({ locals: { who: 'B' }, frames: [expect.objectContaining({ name: 'B' })] });
});

// Begin just after the CDP resume write and drive the queue from the target socket.
it('M4 stepper teardown discards the held stop and resume', async () => {
  await s.open();
  policy({ supportsReverseStartDebugging: true });
  await s.launch();
  const { manager, child, target } = await s.target();
  const delivered: string[] = [];
  const stepper = new JsStepper({
    target: { sendRequest: async () => { throw Error('No engine requests during cancellation'); } },
    deliver: e => {
      delivered.push(e.event);
      (manager as unknown as { forwardChildEvent(evt: unknown): void }).forwardChildEvent(e);
    }
  });
  const chain = { leaving: true, stoppedSeen: 0, kept: 0, afterLeaving: [], commands: [] };
  Object.assign(stepper, { chain });
  Object.assign(manager, { stepper });
  try {
    const barrier = once(s.proxy, 'output');
    child.send(stopped('breakpoint', 2), event('continued', { threadId: 2 }), event('output', { output: 'done' }));
    await barrier;
    expect(delivered).toEqual([]);
    stepper.detachCdp();
    stepper.detachCdp(); // repeated teardown cannot release the batch again
    expect({ events: s.events, delivered, held: chain.afterLeaving }).toMatchSnapshot();
    expect(today(await s.call('get_stack_trace'))).toMatchSnapshot();
  } finally {
    target.shutdown('test complete');
  }
});

// Required: described (A) or retry at B. The hand reproduction, with
// production process creation, adapter and unchanged accepted response.
it('A1 real mock wait_for_stop rebinds to the step', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {}); // ProxyProcessLauncher environment dump
  await s.open(false);
  await s.launch();
  const send = s.proxy.sendDapRequest.bind(s.proxy);
  let armed = true;
  let step;
  vi.spyOn(s.proxy, 'sendDapRequest').mockImplementation(async (...args) => {
    const reply = await send(...args);
    if (armed && args[0] === 'stackTrace') {
      armed = false;
      step = await s.call('step_over');
    }
    return reply;
  });
  const wait = await s.call('wait_for_stop', { timeout: 1500 });
  expect(today(step!)).toMatchSnapshot();
  expect(today(wait)).toMatchObject({ location: { line: 2 }, lastStop: { reason: 'step' } });
});

// Required: described or changed, never A frames with B reason/locals.
it.each(['wait_for_stop', 'get_stack_trace', 'step_over', 'step_into', 'step_out',
  'pause_execution', 'start_debugging', 'restart_debugging', 'attach_to_process', 'hot_reload'])
('%s rebinds after movement across a stack read', async tool => {
  await s.open();
  if (tool === 'restart_debugging') policy({ restartViaDapRequest: true });
  const launching = tool === 'start_debugging' || tool === 'attach_to_process';
  if (launching) s.dap.initial = 'breakpoint';
  else if (tool === 'hot_reload') await flutter();
  else await s.launch();
  if (tool === 'pause_execution' || tool === 'hot_reload') await s.call('continue_execution');
  const commands: Record<string, string> = {
    step_over: 'next', step_into: 'stepIn', step_out: 'stepOut',
    pause_execution: 'pause', restart_debugging: 'restart', hot_reload: 'hotReload'
  };
  const command = commands[tool];
  const sent = command && s.dap.hold(command);
  let read = !sent && s.dap.hold('stackTrace');
  const answer = tool === 'start_debugging' ? s.launch() : tool === 'attach_to_process' ? attach() : s.call(tool);
  let reload;
  if (sent) {
    const request = await sent;
    read = s.dap.hold('stackTrace');
    if (tool === 'hot_reload') {
      reload = request;
      await s.stop('breakpoint');
    } else s.dap.send(response(request), stopped('step'));
  }
  if (tool === 'attach_to_process') {
    // The attach verifier unwinds the program thread before the landing.
    const verification = await read;
    if (!verification) throw Error('missing verifier');
    read = s.dap.hold('stackTrace');
    s.dap.send(response(verification, stack('A', 1)));
  }
  const request = await read;
  if (!request) throw Error('missing stack read');
  const prior = s.dap.frame(request.arguments.threadId);
  s.dap.name = 'B';
  await s.stop('breakpoint', 2);
  s.dap.send(response(request, tool === 'get_stack_trace' ? s.dap.frame(request.arguments.threadId) : prior));
  const result = today(await answer);
  expect(result).toMatchObject({ frames: [expect.objectContaining({ name: 'B' })] });
  if (tool === 'get_stack_trace') expect(result.reason).toBe('breakpoint');
  else expect(result.locals).toMatchObject({ who: 'B' });
  if (tool.startsWith('step_')) {
    expect(result.reason).toBe('breakpoint');
    expect(result.message).not.toContain('rather than on the step itself');
    expect(s.manager.getSession(s.id)?.lastStepProvenance).toBeUndefined();
  }
  expect(result).toMatchSnapshot();
  if (reload) s.dap.send(response(reload));
});

// Required: unchanged. The reverse request opens a second DAP connection.
it('ordinary child closure leaves root usable', async () => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  s.dap.reportChild();
  const [sessionId] = await adopted;
  expect(await s.call('wait_for_stop', { sessionId })).toMatchSnapshot();
  expect(await s.call('close_debug_session', { sessionId })).toMatchSnapshot();
  expect(await s.call('get_stack_trace')).toMatchSnapshot();
});

async function missingStop(reason = 'pause') {
  const lookup = s.dap.hold('threads');
  s.dap.send(event('stopped', { reason }));
  return lookup;
}

async function expireStop() {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const lookup = await missingStop();
  await vi.advanceTimersByTimeAsync(1999);
  expect(s.events).toEqual(['entry/1']);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.events).toEqual(['entry/1', 'pause/undefined']);
  expect(s.proxy.getCurrentThreadId()).toBeNull();
  return lookup;
}

it('R7 expires from receipt and ignores the late thread', async () => {
  const lookup = await expireStop();
  await vi.advanceTimersByTimeAsync(150);
  const seen = once(s.proxy, 'output');
  s.dap.send(response(lookup, { threads: [{ id: 2 }] }), event('output', { output: 'late' }));
  await seen;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(s.events).toEqual(['entry/1', 'pause/undefined', 'output']);
  expect(s.lastStop).toEqual({ reason: 'pause' });
  expect(s.proxy.getCurrentThreadId()).toBeNull();
  const discovery = s.dap.hold('threads');
  const read = s.call('get_stack_trace');
  s.dap.send(response(await discovery, { threads: [{ id: 2 }] }));
  await read;
  expect(s.proxy.getCurrentThreadId()).toBe(2);
  expect(s.dap.requests.filter(r => r.command === 'stackTrace').at(-1)?.arguments).toMatchObject({ threadId: 2 });
});

it('R8 overlapping stops have independent deadlines', async () => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await missingStop();
  await vi.advanceTimersByTimeAsync(500);
  await missingStop('step');
  await vi.advanceTimersByTimeAsync(1500);
  expect(s.events).toEqual(['entry/1', 'pause/undefined']);
  await vi.advanceTimersByTimeAsync(499);
  expect(s.events).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.events.slice(1)).toEqual(['pause/undefined', 'step/undefined']);
});

it.each([
  ['continue_execution', 'continue'], ['step_over', 'next'], ['step_into', 'stepIn'], ['step_out', 'stepOut']
])('R9 %s discovers a thread after expiry', async (tool, command) => {
  await expireStop();
  vi.useRealTimers();
  const lookup = s.dap.hold('threads');
  const sent = s.dap.hold(command);
  const answer = s.call(tool);
  s.dap.send(response(await lookup, { threads: [{ id: 2 }, { id: 1 }] }));
  const request = await sent;
  expect(request.arguments).toMatchObject({ threadId: 2 });
  s.dap.send(response(request), stopped('step', 2));
  expect(JSON.parse(await answer)).toMatchObject({ success: true, note: expect.stringMatching(/thread 2/i) });
});

it.each(['continue_execution', 'step_over'])('R9 %s stays paused when discovery is refused', async tool => {
  await expireStop();
  const before = s.dap.requests.length;
  const lookup = s.dap.hold('threads');
  const answer = s.call(tool);
  s.dap.send(response(await lookup, {}, 'threads unavailable'));
  expect(JSON.parse(await answer)).toEqual({ success: false, error: 'No current thread ID', state: 'paused' });
  expect(s.dap.requests.slice(before).map(r => r.command)).toEqual(['threads']);
  expect(s.proxy.getCurrentThreadId()).toBeNull();
  expect(s.lastStop).toEqual({ reason: 'pause' });
});

it('R9 a discovery reply for a replaced stop cannot resume the new stop', async () => {
  await expireStop();
  const before = s.dap.requests.length;
  const lookup = s.dap.hold('threads');
  const answer = s.call('continue_execution');
  const request = await lookup;
  await s.stop('breakpoint', 3);
  s.dap.send(response(request, { threads: [{ id: 2 }] }));
  expect(JSON.parse(await answer)).toEqual({ success: false, error: 'No current thread ID', state: 'paused' });
  expect(s.dap.requests.slice(before).map(r => r.command)).toEqual(['threads']);
  expect(s.proxy.getCurrentThreadId()).toBe(3);
  expect(s.lastStop).toEqual({ reason: 'breakpoint', threadId: 3 });
});

it.each(['exited', 'terminated'])('%s releases discovery and preserves final output', async name => {
  await s.open();
  await s.launch();
  const lookup = await missingStop();
  const end = once(s.proxy, name);
  s.dap.send(event('output', { output: 'last' }), event(name, { exitCode: 0 }));
  await end;
  expect(s.events.slice(1)).toEqual(['pause/undefined', 'output', name]);
  expect(s.lastStop).toBeNull();
  expect(lookup.command).toBe('threads');
});

it('a promoted Dart entry counts its 200 ms hold against the receipt deadline', async () => {
  await s.open();
  policy({ suppressesAdapterEntryStop: true });
  s.dap.initial = 'breakpoint';
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const received = once(s.client, 'stopped');
  const send = vi.spyOn(s.client, 'sendRequest');
  const lookup = missingStop('entry');
  await received;
  await vi.advanceTimersByTimeAsync(199);
  expect(send).not.toHaveBeenCalledWith('threads', {});
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledWith('threads', {});
  await lookup;
  await vi.advanceTimersByTimeAsync(1799);
  expect(s.events).toEqual(['breakpoint/1']);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.events).toEqual(['breakpoint/1', 'entry/undefined']);
});

it('delivers unrelated and lookup responses without advancing the stop timer', async () => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const lookup = await missingStop();
  const request = s.dap.hold('stackTrace');
  const delivered = vi.fn();
  const answer = s.proxy.sendDapRequest('stackTrace', { threadId: 1 }).then(delivered);
  const decoded = s.decoded('stackTrace');
  s.dap.send(response(await request, stack('before', 1)));
  await decoded;
  expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ body: stack('before', 1) }));
  expect(s.events).toEqual(['entry/1']);
  const discovered = s.decoded('threads');
  s.dap.send(response(lookup, { threads: [{ id: 2 }] }));
  await discovered;
  expect(s.events).toEqual(['entry/1', 'pause/2']);
  await answer;
});

it.each(['paused', 'running'])('adapter loss while %s', async state => {
  await s.open();
  s.adapterProcess = new ChildProcess();
  await s.launch();
  if (state === 'running') await s.call('continue_execution');
  expect(s.manager.getSession(s.id)?.state).toBe(state);
  const waiting = state === 'running' && s.call('wait_for_stop');
  const exited = once(s.proxy, 'exit');
  s.adapterProcess.emit('exit', 17, null);
  await exited;
  expect(s.manager.getSession(s.id)?.state).toBe('error');
  expect(await (waiting || s.call('wait_for_stop'))).toMatch(/adapter exited unexpectedly.*17/i);
});

it('adapter loss on socket close settles the pending read before any follow-up', async () => {
  await s.open();
  await s.launch();
  const held = s.dap.hold('stackTrace');
  const pending = s.call('get_stack_trace');
  await held;
  void s.dap.close();
  const reason = /adapter connection closed unexpectedly/i;
  expect(await pending).toMatch(reason);
  expect(s.manager.getSession(s.id)?.state).toBe('error');
  expect(JSON.parse(await s.call('list_debug_sessions')).sessions).toMatchObject([
    { state: 'error', endNote: expect.stringMatching(reason) }
  ]);
  for (const name of ['wait_for_stop', 'step_over', 'evaluate_expression', 'get_stack_trace']) {
    expect(await s.call(name, name === 'evaluate_expression' ? { expression: 'x' } : {})).toMatch(reason);
  }
});

it('adapter loss on a reset keeps the close reason when error precedes close', async () => {
  await s.open();
  await s.launch();
  const held = s.dap.hold('stackTrace');
  const pending = s.call('get_stack_trace');
  await held;
  const { socket } = s.client as unknown as { socket: import('node:net').Socket };
  socket.destroy(new Error('read ECONNRESET'));
  expect(await pending).toMatch(/adapter connection closed unexpectedly/i);
  expect(await s.call('wait_for_stop')).toMatch(/adapter connection closed unexpectedly/i);
});

it('adapter loss during a step reports the signal', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('next');
  const pending = s.call('step_over');
  await sent;
  s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, signal: 'SIGKILL' });
  expect(await pending).toMatch(/adapter exited unexpectedly.*SIGKILL/i);
  expect(s.manager.getSession(s.id)?.state).toBe('error');
});

it('adapter loss rejects a written continue without a Rule B boundary', async () => {
  await s.open();
  await launchWithScope(true);
  const order = stopOrder(s.proxy);
  expect(order.originAllStopped).toBe(true);
  const resume = vi.spyOn(order, 'resume');
  const sent = s.dap.hold('continue');
  const pending = s.proxy.sendDapRequest('continue', { threadId: 1 });
  await sent;
  void s.dap.close();
  await expect(pending).rejects.toThrow(/adapter connection closed unexpectedly/i);
  expect(s.manager.getSession(s.id)?.state).toBe('error');
  expect(resume).not.toHaveBeenCalled();
});

it.each(['stop first', 'loss first'])('adapter loss and numbered stop in one tick, %s', async order => {
  await s.open();
  await launchWithScope(true);
  const sent = s.dap.hold('next');
  const pending = s.call('step_over');
  await sent;
  const body = { reason: 'breakpoint', threadId: 2, allThreadsStopped: false };
  const stop = { type: 'dapEvent', event: 'stopped', sessionId: s.id, stopSeq: 2, body };
  const loss = { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 17 };
  for (const message of order === 'stop first' ? [stop, loss] : [loss, stop]) {
    s.ipc.emit('message', message);
  }
  expect(await pending).toMatch(/adapter exited unexpectedly.*17/i);
  const session = s.manager.getSession(s.id)!;
  expect(session.state).toBe('error');
  expect(session.lastStop?.threadId).toBe(order === 'stop first' ? 2 : 1);
  const sequence = stopOrder(s.proxy);
  expect(sequence.resumed(1, 1)).toBe(false);
  if (order === 'stop first') {
    expect(sequence.numbers.get(body)).toBe(2);
    expect(sequence.originAllStopped).toBe(false);
  }
});

it('adapter loss through worker crash', async () => {
  await s.open();
  await s.launch();
  s.ipc.emit('exit', null, 'SIGKILL');
  expect(s.manager.getSession(s.id)?.state).toBe('error');
  expect(await s.call('wait_for_stop')).toMatch(/proxy exited unexpectedly.*SIGKILL/i);
});

it('adapter loss on a child socket leaves its root paused', async () => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  const child = s.dap.reportChild();
  const [id] = await adopted;
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  const held = child.hold('stackTrace');
  const pending = s.call('get_stack_trace', { sessionId: id });
  await held;
  await child.close();
  expect(await pending).toMatch(/adapter connection closed unexpectedly/i);
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('error'));
  expect(s.manager.getSession(s.id)?.state).toBe('paused');
  expect(await s.call('wait_for_stop', { sessionId: id })).toMatch(/adapter connection closed unexpectedly/i);
});

it.each(['R1', 'R2', 'R3', 'R4', 'R6'])('%s continue classifies B by write order and scope', async row => {
  await s.open();
  await s.launch();
  const release = ['R2', 'R6'].includes(row) ? undefined : await delayedStop();
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  const request = await sent;
  if (release) {
    const seen = once(s.proxy, 'stopped');
    await release();
    await seen;
  } else await s.stop('breakpoint', 2);
  s.dap.send(response(request, { allThreadsContinued: row !== 'R3' }, row === 'R4' ? 'refused' : undefined));
  const result = JSON.parse(await answer);
  const session = s.manager.getSession(s.id)!;
  const b = { reason: 'breakpoint', threadId: 2 };
  expect(session.lastStop).toMatchObject(b);
  if (row === 'R1') {
    expect(result).toMatchObject({ message: 'Continued execution', state: 'running' });
    expect(session.state).toBe('running');
    expect(s.lastStop).toBeNull();
    await move('pause_execution', 'pause', 'pause');
    return;
  }
  expect(session.state).toBe('paused');
  if (row === 'R4') expect(result.error).toContain('refused');
  else expect(result).toMatchObject({ message: expect.stringContaining('paused again'), lastStop: b });
  if (row !== 'R2') expect(s.lastStop).toEqual(b);
});

it.each([['step_over', 'next'], ['step_into', 'stepIn'], ['step_out', 'stepOut']])('R5 %s lands at C', async (tool, command) => {
  await s.open();
  await launchWithScope(true);
  const release = await delayedStop();
  const sent = s.dap.hold(command);
  const answer = s.call(tool);
  const request = await sent;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const seen = once(s.proxy, 'stopped');
  await release();
  await seen;
  // Give an eager landing its 10 ms settle and a round trip before the reply.
  await vi.advanceTimersByTimeAsync(10);
  vi.useRealTimers();
  await s.proxy.sendDapRequest('threads', {});
  s.dap.send(response(request));
  await s.proxy.sendDapRequest('threads', {});
  const session = s.manager.getSession(s.id)!;
  expect(session.state).toBe('running');
  expect(session.lastStop).toMatchObject({ threadId: 2 });
  s.dap.send(stopped('step', 1));
  const result = JSON.parse(await answer);
  expect(result.message).toMatch(/^Stepped/);
  expect(result.location.line).toBe(31);
});

it('R1 B published after success stays recorded and wait_for_stop lands at C', async () => {
  await s.open();
  await launchWithScope(true);
  const release = await delayedStop();
  expect(JSON.parse(await s.call('continue_execution')).state).toBe('running');
  const seen = once(s.proxy, 'stopped');
  await release();
  await seen;
  expect(s.manager.getSession(s.id)).toMatchObject({
    state: 'running', lastStop: { reason: 'breakpoint', threadId: 2 }
  });
  expect(s.lastStop).toBeNull();
  const wait = s.call('wait_for_stop');
  await s.stop('step', 1);
  expect(JSON.parse(await wait)).toMatchObject({ state: 'paused', lastStop: { reason: 'step', threadId: 1 } });
});

async function launchWithScope(allThreadsStopped?: boolean) {
  const ready = s.dap.hold('configurationDone');
  const launched = s.launch();
  s.dap.send(response(await ready), event('stopped', { reason: 'entry', threadId: 1, allThreadsStopped }));
  await launched;
}

it.each([
  ['next', false, undefined, false],
  ['next', true, undefined, true],
  ['next', undefined, undefined, false],
  ['continue', false, false, false],
  ['continue', true, false, false],
  ['continue', false, undefined, false],
  ['continue', true, undefined, true],
  ['continue', false, true, true]
] as const)('R1/R5 %s between dispatch and write, origin all=%s, reply all=%s', async (command, origin, reply, covered) => {
  await s.open();
  await launchWithScope(origin);
  const dispatched = gate();
  const write = gate();
  const send = s.client.sendRequest.bind(s.client);
  vi.spyOn(s.client, 'sendRequest').mockImplementation(async (...args) => {
    if (args[0] === command) {
      dispatched.release();
      await write.wait;
    }
    return send(...args);
  });
  const sent = s.dap.hold(command);
  const answer = s.call(command === 'next' ? 'step_over' : 'continue_execution');
  await dispatched.wait;
  // B advertises the opposite scope. It must not supply A's evidence.
  const seen = once(s.proxy, 'stopped');
  const b = { reason: 'breakpoint', threadId: 2, allThreadsStopped: !origin };
  s.dap.send(event('stopped', b));
  await seen;
  write.release();
  const request = await sent;
  expect(request.arguments.threadId).toBe(1);
  s.dap.send(response(request, { allThreadsContinued: reply }));
  await s.proxy.sendDapRequest('threads', {});
  const session = s.manager.getSession(s.id)!;
  expect(session.state).toBe(covered ? 'running' : 'paused');
  expect(session.lastStop).toMatchObject({ threadId: 2 });
  expect(s.lastStop).toEqual(covered ? null : b);
  if (covered && command === 'next') s.dap.send(stopped('step', 1));
  const result = JSON.parse(await answer);
  if (covered && command === 'continue') expect(result.message).toBe('Continued execution');
  else expect(result.location.line).toBe(covered ? 31 : 22);
});

it('M4 a fresh step stop waits for classification until grace expires', async () => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  const request = await sent;
  await s.stop('step', 1);
  const reads = () => s.dap.requests.filter(r => r.command === 'stackTrace').length;
  const before = reads();
  await vi.advanceTimersByTimeAsync(4999);
  await s.proxy.sendDapRequest('threads', {});
  expect(reads()).toBe(before);
  await vi.advanceTimersByTimeAsync(1 + 10); // grace expiry plus the landing reader's settle
  vi.useRealTimers();
  const result = JSON.parse(await answer);
  expect(result).toMatchObject({ state: 'unknown', pending: true });
  s.dap.send(response(request));
  await s.proxy.sendDapRequest('threads', {});
  expect(s.manager.getSession(s.id)?.state).toBe('paused');
});

async function unanswered(held = false) {
  await s.open();
  await launchWithScope(true);
  const release = held && await delayedStop();
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  await sent;
  s.expire!();
  const result = await answer;
  if (release) {
    const seen = once(s.proxy, 'stopped');
    await release();
    await seen;
  }
  return result;
}

async function continued(threadId: number) {
  const seen = once(s.proxy, 'continued');
  s.dap.send(event('continued', { threadId, allThreadsContinued: false }));
  await seen;
}

const state = () => s.manager.getSession(s.id)?.state;

it('U1 unanswered continue then pause lands at C', async () => {
  expect(await unanswered()).toContain('state unknown');
  expect(state()).toBe('unknown');
  expect(s.lastStop).toBeNull();
  expect(JSON.parse(await move('pause_execution', 'pause', 'pause')).state).toBe('paused');
  expect(s.lastStop).toMatchObject({ reason: 'pause' });
});

it('U2 refused pause cannot restore A', async () => {
  await unanswered();
  expect(state()).toBe('unknown');
  const sent = s.dap.hold('pause');
  const answer = s.call('pause_execution');
  s.dap.send(response(await sent, {}, 'already suspended'));
  expect(await answer).toMatch(/already suspended.*state unknown/);
  expect(await s.call('get_stack_trace')).toContain('the last resume got no answer');
  expect(JSON.parse(await s.call('continue_execution')).state).toBe('running');
});

it('U3 delayed pre-write stop stays unknown', async () => {
  await unanswered(true);
  expect(state()).toBe('unknown');
  expect(s.lastStop).toBeNull();
});

it('U4 continued without an anchored stop thread', async () => {
  await expireStop();
  await continued(2);
  expect(state()).toBe('unknown');
});

it('U5 sibling then covering continued', async () => {
  await unanswered();
  await continued(2);
  expect(state()).toBe('unknown');
  await continued(1);
  expect(state()).toBe('running');
});

it('S1 sibling continued does not defeat rollback', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  const request = await sent;
  await continued(2);
  s.dap.send(response(request, {}, 'denied'));
  expect(await answer).toContain('denied');
  expect(state()).toBe('paused');
  expect(s.lastStop).toMatchObject({ threadId: 1 });
});

it('M3 an unclassified candidate is pending until late success', async () => {
  await s.open();
  await launchWithScope(true);
  const release = await delayedStop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  const request = await sent;
  const seen = once(s.proxy, 'stopped');
  await release();
  await seen;
  await vi.advanceTimersByTimeAsync(5010);
  vi.useRealTimers();
  const result = JSON.parse(await answer);
  s.dap.send(response(request));
  await s.proxy.sendDapRequest('threads', {});
  expect(state()).toBe('running');
  expect(result).toMatchObject({ state: 'unknown', pending: true });
  expect(result.location).toBeUndefined();
});

it('unknown is live, unsettled and has no inspectable stop', async () => {
  await unanswered();
  const row = JSON.parse(await s.call('list_debug_sessions')).sessions[0];
  expect(row.state).toBe('unknown');
  expect(row.lastStop).toBeUndefined();
  const count = s.dap.requests.length;
  for (const [tool, args] of [
    ['get_stack_trace', {}], ['get_scopes', { frameId: 110 }], ['get_variables', { scope: 7 }],
    ['get_local_variables', {}], ['evaluate_expression', { expression: 'x' }]
  ] as const) {
    expect(await s.call(tool, args)).toContain('whether the program is paused is unknown');
  }
  expect(s.dap.requests).toHaveLength(count);
  expect(JSON.parse(await s.call('wait_for_stop', { timeout: 25 }))).toMatchObject({
    state: 'unknown', pending: true, message: expect.stringContaining('state unknown')
  });
  const wait = s.call('wait_for_stop');
  await s.stop('pause', 1);
  expect(JSON.parse(await wait).state).toBe('paused');
});

it.each([['step_over', 'next'], ['step_into', 'stepIn'], ['step_out', 'stepOut'], ['continue_execution', 'continue']])(
  'unknown sends %s and keeps the refusal', async (tool, command) => {
    await unanswered();
    const sent = s.dap.hold(command);
    const answer = s.call(tool);
    const request = await sent;
    expect(request.arguments.threadId).toBe(1);
    s.dap.send(response(request, {}, 'adapter declined'));
    expect(JSON.parse(await answer)).toMatchObject({ state: 'unknown', error: expect.stringMatching(/adapter declined.*state unknown/) });
    expect(state()).toBe('unknown');
    if (command !== 'continue') {
      expect(JSON.parse(await move(tool, command)).state).toBe('paused');
      expect(s.manager.getSession(s.id)?.lastStepProvenance).toBeUndefined();
    }
  });

it.each(['continued', 'stop', 'end'])('timeout preserves earlier %s', async evidence => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  await sent;
  const expire = s.expire!;
  if (evidence === 'continued') await continued(1);
  else if (evidence === 'stop') await s.stop('breakpoint', 2);
  else {
    const seen = once(s.proxy, 'terminated');
    s.dap.send(event('terminated', {}));
    await seen;
  }
  expire();
  await answer;
  expect(state()).toBe(evidence === 'continued' ? 'running' : evidence === 'stop' ? 'paused' : 'stopped');
});

it('#1475 worker timeout leaves an unconfirmed resume unknown', async () => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  await sent;
  await vi.advanceTimersByTimeAsync(30_000);
  vi.useRealTimers();
  expect(JSON.parse(await answer)).toMatchObject({
    state: 'unknown', error: "Request 'continue' timed out after 30s, leaving the state unknown because the operation may still take effect."
  });
});

it('unknown pause without a stop stays pending', async () => {
  await unanswered();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('pause');
  const answer = s.call('pause_execution');
  s.dap.send(response(await sent));
  await s.proxy.sendDapRequest('threads', {});
  await vi.advanceTimersByTimeAsync(5100);
  vi.useRealTimers();
  expect(JSON.parse(await answer)).toMatchObject({
    state: 'unknown', pending: true, message: expect.stringContaining('state unknown')
  });
});

it('a step write failure preserves the latest stop', async () => {
  await s.open();
  await s.launch();
  const { socket } = s.client as unknown as { socket: import('node:net').Socket };
  const send = s.client.sendRequest.bind(s.client);
  vi.spyOn(s.client, 'sendRequest').mockImplementation(async (...args) => {
    if (args[0] === 'next') {
      vi.spyOn(socket, 'write').mockImplementationOnce((_data, callback: unknown) => {
        if (typeof callback === 'function') callback(new Error('local write failed'));
        return false;
      });
    }
    return send(...args);
  });
  expect(JSON.parse(await s.call('step_over'))).toMatchObject({ state: 'paused', success: false });
});

it('U4 needs all-thread evidence for an unthreaded unknown stop', async () => {
  await expireStop();
  await continued(2);
  vi.useRealTimers();
  for (const allThreadsContinued of [false, true]) {
    const sent = s.dap.hold('continue');
    const answer = s.call('continue_execution');
    s.dap.send(response(await sent, { allThreadsContinued }));
    expect(JSON.parse(await answer).state).toBe(allThreadsContinued ? 'running' : 'unknown');
  }
});

it.each(['alone', 'sibling', 'newer'])('MA1 late refusal after grace, %s', async mode => {
  await s.open();
  await launchWithScope(true);
  let replay!: () => unknown;
  const { dependencies } = s.worker as unknown as { dependencies: object };
  Object.assign(dependencies, { mirrorServerFactory: {
    create(host: { getLastStop(): unknown }) {
      replay = host.getLastStop;
      return { start: async () => ({ host: '127.0.0.1', port: 1234, token: 'test' }),
        stop: async () => {}, broadcastEvent: () => {} };
    }
  } });
  await s.call('expose_session');
  const a = s.lastStop;
  expect(replay()).toEqual(a);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  const request = await sent;
  await vi.advanceTimersByTimeAsync(5001);
  vi.useRealTimers();
  expect(JSON.parse(await answer)).toMatchObject({ pending: true, state: 'unknown' });
  expect(replay()).toBeUndefined();
  if (mode === 'sibling') await continued(2);
  if (mode === 'newer') await s.stop('breakpoint', 2);
  s.dap.send(response(request, {}, 'step refused'));
  await s.proxy.sendDapRequest('threads', {});
  expect(state()).toBe('paused');
  expect(replay()).toEqual(mode === 'newer' ? { reason: 'breakpoint', threadId: 2 } : a);
  const stack = JSON.parse(await s.call('get_stack_trace'));
  expect(stack.stackFrames[0].line).toBe(mode === 'newer' ? 22 : 11);
});

it('review uncovered acknowledgement at grace', async () => {
  await expireStop();
  await continued(2);
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  s.dap.send(response(await sent));
  await s.proxy.sendDapRequest('threads', {});
  await vi.advanceTimersByTimeAsync(5100);
  expect(JSON.parse(await answer)).toMatchObject({ state: 'unknown', pending: true, message: expect.stringMatching(/acknowledged.*state unknown/i) });
});

it('review configured cannot confirm a resume', async () => {
  await s.open();
  s.dap.initial = 'breakpoint';
  await s.launch(false);
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  await sent;
  s.expire!();
  await answer;
  expect(state()).toBe('unknown');
  s.proxy.emit('adapter-configured');
  expect(state()).toBe('unknown');
});

it.each(['socket', 'tracker'])('review early step %s timeout with reworded diagnostic excludes delayed B during pause', async source => {
  await s.open();
  await launchWithScope(true);
  const release = await delayedStop();
  const worker = s.worker as unknown as {
    requestTracker: { defaultTimeoutMs: number };
    sendDapResponse(...args: unknown[]): void;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  if (source === 'tracker') worker.requestTracker.defaultTimeoutMs = 300;
  const send = worker.sendDapResponse.bind(worker);
  vi.spyOn(worker, 'sendDapResponse').mockImplementation((...args) => {
    if (!args[1]) args[3] = 'budget spent';
    send(...args);
  });
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  await sent;
  if (source === 'tracker') await vi.advanceTimersByTimeAsync(300);
  else s.expire!();
  expect(JSON.parse(await answer)).toMatchObject({ state: 'unknown', error: expect.stringContaining('budget spent') });
  expect(s.lastStop).toBeNull();
  const pause = s.dap.hold('pause');
  const result = s.call('pause_execution');
  const request = await pause;
  const seen = once(s.proxy, 'stopped');
  await release();
  await seen;
  // Give a mistaken landing the reader's 10 ms settle before C arrives.
  await vi.advanceTimersByTimeAsync(20);
  vi.useRealTimers();
  expect(state()).toBe('unknown');
  s.dap.send(response(request), stopped('pause', 1));
  expect(JSON.parse(await result)).toMatchObject({ state: 'paused', stopReason: 'pause' });
});

it.each([
  ['local', true], ['ECONNRESET', false], ['ECONNRESET', true], ['EPIPE', false], ['destroyed', true], ['reset text', true]
] as const)('MA1 write %s after grace=%s', async (failure, late) => {
  await s.open();
  await s.launch();
  const { socket } = s.client as unknown as { socket: import('node:net').Socket };
  const send = s.client.sendRequest.bind(s.client);
  const writing = gate();
  let fail!: () => void;
  vi.spyOn(s.client, 'sendRequest').mockImplementation(async (...args) => {
    if (args[0] === 'next') {
      vi.spyOn(socket, 'write').mockImplementationOnce((_data, callback: unknown) => {
        if (typeof callback !== 'function') throw Error('missing write callback');
        fail = () => {
          if (failure === 'destroyed') vi.spyOn(socket, 'destroyed', 'get').mockReturnValue(true);
          callback(failure === 'local'
            ? new Error('local write refused')
            : Object.assign(new Error('connection reset'), { code: failure === 'reset text' ? undefined : failure }));
        };
        writing.release();
        return false;
      });
    }
    return send(...args);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const answer = s.call('step_over');
  await writing.wait;
  if (late) {
    await vi.advanceTimersByTimeAsync(5001);
    expect(JSON.parse(await answer)).toMatchObject({ pending: true, state: 'unknown' });
  }
  vi.useRealTimers();
  const kinds: string[] = [];
  s.ipc.on('message', message => { if (message.failureKind) kinds.push(message.failureKind); });
  const changes: unknown[] = [];
  const manager = s.manager as unknown as { onSessionStateChange(id: string, fn: () => void): () => void };
  const unsubscribe = manager.onSessionStateChange(s.id, () => changes.push(state()));
  fail();
  await vi.waitFor(() => expect(changes.length).toBeGreaterThan(0));
  unsubscribe();
  if (failure === 'local') {
    expect(changes).toEqual(['paused']);
    expect(kinds).toContain('write');
    expect(s.lastStop).toMatchObject({ threadId: 1 });
  } else {
    expect(changes).toEqual(['error']);
    expect(kinds).not.toContain('write');
    expect(await lossRow()).toMatchObject({ state: 'error', endNote: expect.stringMatching(connectionLost) });
    if (!late) expect(await answer).toMatch(connectionLost);
  }
});

const connectionLost = /adapter connection closed unexpectedly/i;

it.each(['adapter', 'socket', 'worker'])('P2 loss of %s settles wait from unknown', async source => {
  await unanswered();
  expect(state()).toBe('unknown');
  const waiting = s.call('wait_for_stop', { timeout: 2000 });
  await new Promise<void>(resolve => setImmediate(resolve));
  if (source === 'worker') s.ipc.emit('exit', null, 'SIGKILL');
  else if (source === 'adapter') {
    s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 17 });
  } else clientSocket(s.client).destroy(new Error('read ECONNRESET'));
  const cause = source === 'worker' ? /proxy exited unexpectedly.*SIGKILL/i
    : source === 'adapter' ? /adapter exited unexpectedly.*17/i : connectionLost;
  const answer = JSON.parse(await waiting);
  expect(answer).toMatchObject({ state: 'error', message: expect.stringMatching(cause) });
  expect(await lossRow()).toMatchObject({ state: 'error', endNote: expect.stringMatching(cause) });
});

it.each([
  ['tracker', true], ['tracker', false], ['socket', true], ['socket', false]
] as const)('P2 %s timeout and loss, loss first=%s', async (timer, lossFirst) => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  if (timer === 'tracker') {
    (s.worker as unknown as { requestTracker: { defaultTimeoutMs: number } }).requestTracker.defaultTimeoutMs = 300;
  }
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  await sent;
  const lose = async () => {
    const exit = once(s.proxy, 'exit');
    clientSocket(s.client).emit('error', new Error('read ECONNRESET'));
    await exit;
  };
  if (lossFirst) await lose();
  if (timer === 'tracker') await vi.advanceTimersByTimeAsync(300);
  else s.expire!();
  await new Promise<void>(resolve => setImmediate(resolve));
  vi.useRealTimers();
  if (lossFirst) expect(await answer).toMatch(connectionLost);
  else {
    expect(JSON.parse(await answer).state).toBe('unknown');
    await lose();
  }
  expect(await lossRow()).toMatchObject({ state: 'error', endNote: expect.stringMatching(connectionLost) });
});

it.each(['unknown origin', 'covered B'])('P2 late refusal cannot restore %s', async mode => {
  if (mode === 'unknown origin') await unanswered();
  else {
    await s.open();
    await launchWithScope(true);
  }
  // Hold B before the write, but start the fake clock only afterwards
  // so the lookup does not expire with the step grace.
  const release = mode === 'covered B' && await delayedStop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  const request = await sent;
  await vi.advanceTimersByTimeAsync(5001);
  vi.useRealTimers();
  expect(JSON.parse(await answer)).toMatchObject({ pending: true, state: 'unknown' });
  if (release) {
    const step = s.manager.getSession(s.id)?.inFlightStep;
    // A separate acknowledged wire resume covers B without replacing the
    // controller's step owner. The only changed fact is the latest record.
    await s.proxy.sendDapRequest('continue', { threadId: 1 });
    const seen = once(s.proxy, 'stopped');
    await release();
    await seen;
    const session = s.manager.getSession(s.id)!;
    expect(session.lastStop).toMatchObject({ threadId: 2 });
    expect(step).toBeDefined();
    expect(session.inFlightStep).toBe(step);
    const order = stopOrder(s.proxy);
    expect(order.resumed(order.numbers.get(session.lastStop!), 2)).toBe(true);
    expect(state()).toBe('unknown');
  }
  s.dap.send(response(request, {}, 'step refused'));
  await s.proxy.sendDapRequest('threads', {});
  expect(state()).toBe('unknown');
  expect(JSON.parse(await s.call('get_stack_trace')).stackFrames).toEqual([]);
});

it('review built worker timeout carries the write boundary', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await s.open('built-scripted');
  await s.launch();
  const sent = s.dap.hold('continue');
  const result = s.proxy.sendDapRequest('continue', { threadId: 1 }, { timeoutMs: 300 }).catch(error => error);
  await sent;
  expect(await result).toMatchObject({ kind: 'tracker', writtenAfter: 1, message: "Request 'continue' timed out after 300ms. The operation may still take effect." });
});

function clientSocket(client: unknown) {
  return (client as { socket: import('node:net').Socket }).socket;
}

async function lossRow() {
  return JSON.parse(await s.call('list_debug_sessions')).sessions[0];
}

it('a read after silent socket destruction reports loss before close', async () => {
  await s.open();
  await s.launch();
  const socket = clientSocket(s.client);
  const closed = once(socket, 'close');
  const onClose = vi.fn();
  socket.once('close', onClose);
  const read = vi.spyOn(s.client, 'sendRequest');
  // Hold the socket's own close until the read has answered: Linux emits it sooner than
  // Windows, and the window under test is the one before it.
  const emit = socket.emit.bind(socket);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(socket, 'emit').mockImplementation((event: string | symbol, ...args: unknown[]) => {
    if (event !== 'close') return emit(event, ...args);
    void held.then(() => emit(event, ...args));
    return true;
  });
  socket.destroy();
  const answer = await s.call('get_stack_trace');
  expect(s.manager.getSession(s.id)?.state).toBe('error');
  release();
  await closed;
  expect(read.mock.calls[0][0]).toBe('stackTrace');
  expect(read).toHaveBeenCalledBefore(onClose);
  expect(answer).toMatch(/adapter connection closed unexpectedly/i);
});

it('detach succeeds without a loss note when the adapter drops disconnect', async () => {
  await s.open();
  await attach();
  const sent = s.dap.hold('disconnect');
  const answer = s.call('detach_from_process');
  expect((await sent).arguments.terminateDebuggee).toBe(false);
  await s.dap.close();
  expect(JSON.parse(await answer)).toMatchObject({
    success: true, message: expect.stringContaining('did not confirm the release')
  });
  const row = await lossRow();
  expect(row.state).toBe('stopped');
  expect(row.endNote).toBeUndefined();
});

it.each([false, true])('loss PROBE4 immediate read on reset, child flush=%s', async flush => {
  await s.open();
  await s.launch();
  if (flush) vi.spyOn(s.client, 'flushChildEvents').mockResolvedValue(undefined);
  clientSocket(s.client).destroy(new Error('read ECONNRESET'));
  const answer = await s.call('get_stack_trace');
  expect.soft(s.manager.getSession(s.id)?.state).toBe('error');
  expect(answer).toMatch(/adapter connection closed unexpectedly/i);
});

it.each([0, 26])('loss PROBE1 close before adapter exit zero after %i ms', async delay => {
  await s.open();
  s.adapterProcess = new ChildProcess();
  await s.launch();
  vi.spyOn(s.client, 'flushChildEvents').mockResolvedValue(undefined);
  const held = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  await held;
  const exit = () => s.adapterProcess!.emit('exit', 0, null);
  s.client.once('close', () => delay ? setTimeout(exit, delay) : exit());
  void s.dap.close();
  expect.soft(await answer).toMatch(/adapter connection closed unexpectedly/i);
  await vi.waitFor(async () => expect(await lossRow()).toMatchObject({
    state: 'error', endNote: expect.stringMatching(/connection closed.*adapter exited.*code=0/i)
  }));
  expect(await s.call('wait_for_stop')).toMatch(/error.*code=0/i);
});

it.each(['error', 'disconnect', 'throw'])('loss IPC %s before exit preserves the cause', async sign => {
  await s.open();
  await s.launch();
  const cause = sign === 'disconnect' ? /IPC disconnected/i : /EPIPE/;
  const held = s.dap.hold('stackTrace');
  if (sign === 'throw') Object.assign(s.ipc, { sendCommand() { throw new Error('write EPIPE'); } });
  const answer = s.call('get_stack_trace');
  if (sign !== 'throw') {
    await held;
    s.ipc.emit(sign, new Error('write EPIPE'));
  }
  if (sign !== 'throw') expect.soft(s.manager.getSession(s.id)?.state).toBe('error');
  if (sign === 'disconnect') s.ipc.emit('exit', 9, null);
  expect.soft(await answer).toMatch(cause);
  if (sign !== 'disconnect') s.ipc.emit('exit', 9, null);
  expect.soft(await lossRow()).toMatchObject({ state: 'error', endNote: expect.stringMatching(cause) });
  for (const tool of ['wait_for_stop', 'evaluate_expression', 'get_stack_trace', 'step_over']) {
    expect.soft(await s.call(tool, tool === 'evaluate_expression' ? { expression: 'x' } : {})).toMatch(cause);
  }
  expect((await lossRow()).endNote).toMatch(/code=9/);
});

it.each(['clean', 'expected', 'ended'])('loss guard preserves %s ending', async mode => {
  await s.open();
  await s.launch();
  const session = s.manager.getSession(s.id)!;
  if (mode === 'ended') {
    // Simulate a late callback after another end.
    Object.assign(session, { state: 'stopped', programEndExplanation: { note: 'Already ended' } });
  }
  s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id,
    expected: mode === 'expected', code: mode === 'clean' ? 0 : 17 });
  expect(session.state).toBe('stopped');
  const row = await lossRow();
  if (mode === 'expected') {
    // E4a with status 17. Adapter detail is not a loss or a program code.
    expect(row.endNote).toBe("The debug adapter exited with 17. The program's own exit was not observed.");
    expect(row.exitCode).toBeUndefined();
  } else {
    expect(row.endNote).toBe(mode === 'ended' ? 'Already ended' : undefined);
  }
});

it.each(['end', 'close', 'restart', 'detach'])('no loss on ordinary %s', async mode => {
  await s.open();
  if (mode === 'detach') {
    await attach();
    expect(JSON.parse(await s.call('detach_from_process')).success).toBe(true);
  } else {
    if (mode === 'restart') policy({ restartViaDapRequest: true });
    await s.launch();
    if (mode === 'close') {
      expect(JSON.parse(await s.call('close_debug_session')).success).toBe(true);
      expect(await lossRow()).toBeUndefined();
      return;
    }
    if (mode === 'restart') await move('restart_debugging', 'restart', 'breakpoint');
    const exited = once(s.proxy, 'exited');
    s.dap.send(event('exited', { exitCode: 0 }), event('terminated', {}));
    await exited;
  }
  const row = await lossRow();
  expect(row.state).toBe('stopped');
  expect(row.endNote).toBeUndefined();
});

it.each(['adapter', 'child reset', 'root closed'])('loss with concurrent tree reads: %s', async mode => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  const child = s.dap.reportChild();
  const [id] = await adopted;
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  const held = child.hold('stackTrace');
  const pending = s.call('get_stack_trace', { sessionId: id });
  const read = await held;
  if (mode === 'adapter') {
    s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 17 });
    child.send(response(read, {}, 'late reply'));
    expect(await pending).toMatch(/adapter exited unexpectedly.*17/i);
    return;
  }
  if (mode === 'root closed') {
    // A live child's refusal must not wait for the root's output drain.
    const flush = gate();
    vi.spyOn(s.client, 'flushChildEvents').mockReturnValue(flush.wait);
    const closed = once(s.client, 'close');
    clientSocket(s.client).destroy();
    await closed;
    child.send(response(read, {}, 'child refused'));
    try {
      const blocked = new Promise(resolve => setTimeout(() => resolve('blocked by root drain'), 1000));
      expect(await Promise.race([pending, blocked])).toContain('child refused');
    } finally {
      flush.release();
    }
    expect(s.manager.getSession(id)?.state).toBe('paused');
    return;
  }
  const rootHeld = s.dap.hold('stackTrace');
  const root = s.call('get_stack_trace');
  const request = await rootHeld;
  const worker = s.worker as unknown as { childConnections: { clientOf(id: string): unknown } };
  clientSocket(worker.childConnections.clientOf(id)).destroy(new Error('read ECONNRESET'));
  expect(await pending).toMatch(/adapter connection closed unexpectedly/i);
  s.dap.send(response(request, s.dap.frame(1)));
  expect(JSON.parse(await root).success).toBe(true);
  expect(await s.call('wait_for_stop', { sessionId: id })).toMatch(/connection closed unexpectedly/i);
});

it('loss on a write callback before socket close', async () => {
  await s.open();
  await s.launch();
  const socket = clientSocket(s.client);
  vi.spyOn(socket, 'write').mockImplementationOnce(((_data: unknown, callback: (error: Error) => void) => {
    callback(new Error('write ECONNRESET'));
    return false;
  }) as typeof socket.write);
  expect(await s.call('get_stack_trace')).toMatch(/adapter connection/i);
  expect(s.manager.getSession(s.id)?.state).toBe('error');
});

it.each(['worker', 'adapter'])('loss on %s exit zero with a pending request is an error', async source => {
  await s.open();
  await s.launch();
  const held = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  await held;
  if (source === 'worker') s.ipc.emit('exit', 0, null);
  else s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 0 });
  expect(await answer).toMatch(/code=0/);
  expect(s.manager.getSession(s.id)?.state).toBe('error');
});

it('a program target closing behind bridge-held terminated ends normally', async () => {
  await s.open();
  policy({ supportsReverseStartDebugging: true });
  await s.launch();
  const { manager, child, target } = await s.target();
  const bridge = gate();
  Object.assign(manager, { cdpBridge: {}, bridgeAttachSettled: bridge.wait });
  try {
    const received = once(target, 'terminated');
    child.send(event('terminated', {}));
    await received;
    const closed = once(target, 'close');
    clientSocket(target).destroy();
    await closed;
    // Drain IPC while the program target alone knows about terminated.
    await new Promise(resolve => setImmediate(resolve));
    expect(s.manager.getSession(s.id)?.state).toBe('paused');
  } finally {
    bridge.release();
  }
  await vi.waitFor(() => expect(s.manager.getSession(s.id)?.state).toBe('stopped'));
  expect((await lossRow()).endNote).toBeUndefined();
});

it.each(['reset', 'terminated'])('program target loss during a routed stack read: %s', async mode => {
  await s.open();
  const childRoutedCommands = new Set<string>();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands
  }) });
  await s.launch();
  const { child, target } = await s.target();
  childRoutedCommands.add('stackTrace');
  const held = child.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  await held;
  if (mode === 'terminated') {
    const ended = once(target, 'terminated');
    child.send(event('terminated', {}));
    await ended;
    clientSocket(target).destroy();
    await answer;
    await vi.waitFor(() => expect(s.manager.getSession(s.id)?.state).toBe('stopped'));
    expect((await lossRow()).endNote).toBeUndefined();
    return;
  }
  clientSocket(target).destroy(new Error('read ECONNRESET'));
  expect(await answer).toMatch(/adapter connection closed unexpectedly/i);
  expect(s.manager.getSession(s.id)?.state).toBe('error');
});

it('plain step and stack request counts', async () => {
  await s.open();
  await s.launch();
  for (const tool of ['step_over', 'get_stack_trace']) {
    const before = s.dap.requests.length;
    const step = tool === 'step_over' && s.dap.hold('next');
    const answer = s.call(tool);
    if (step) s.dap.send(response(await step), stopped('step'));
    await answer;
    expect(s.dap.requests.slice(before).map(r => r.command)).toEqual(step
      ? ['stackTrace', 'next', 'stackTrace', 'scopes', 'variables'] : ['stackTrace']);
  }
});

function expectNumbered(id = s.id) {
  const session = s.manager.getSession(id)!;
  const order = stopOrder(session.proxyManager!);
  expect(order.latestStopSeq).toBeGreaterThan(0);
  expect(order.numbers.get(session.lastStop!)).toBe(order.latestStopSeq);
}

it.each(['numbered', 'legacy'])('configured status replay certifies a %s stop', async mode => {
  await s.open();
  const ready = s.dap.hold('configurationDone');
  const launch = s.launch();
  const request = await ready;
  s.ipc.prependListener('message', message => {
    if (message.status === 'adapter_configured_and_launched') {
      message.lastStop = { reason: 'breakpoint', threadId: 1 };
      if (mode === 'numbered') message.stopSeq = 7;
    }
  });
  s.dap.send(response(request));
  expect(today(await launch)).toMatchObject({ location: expect.anything(), frames: [expect.anything()] });
  expectNumbered();
  expect(stopOrder(s.proxy).latestStopSeq).toBe(mode === 'numbered' ? 7 : 1);
});

it.each(['direct', 'legacy event', 'refusal', 'Dart entry'])('certifies the current stop after %s', async mode => {
  await s.open();
  s.dap.initial = 'breakpoint';
  await s.launch();
  const session = s.manager.getSession(s.id)!;
  const original = session.lastStop;
  if (mode === 'direct') s.proxy.emit('stopped', 1, 'pause');
  if (mode === 'legacy event') s.ipc.emit('message', {
    type: 'dapEvent', sessionId: s.id, event: 'stopped', body: { reason: 'pause', threadId: 1 }
  });
  if (mode === 'refusal') {
    const sent = s.dap.hold('continue');
    const answer = s.call('continue_execution');
    s.dap.send(response(await sent, {}, 'refused'));
    await answer;
    expect(session.lastStop).toBe(original);
  }
  if (mode === 'Dart entry') {
    Object.assign(s.worker, { entryBreakpointAdapterId: 99, entryHitPending: true });
    await s.stop('breakpoint');
    expect(session.lastStop?.reason).toBe('entry');
  }
  expectNumbered();
  const answer = today(await s.call('wait_for_stop'));
  expect(answer.location).toBeDefined();
  if (mode === 'Dart entry') expect(answer.frames).toBeUndefined();
  else expect(answer.frames).toHaveLength(1);
});

it('post-attach pause is certified by its stopped event', async () => {
  await s.open();
  s.dap.initial = '';
  policy({
    getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }),
    getAttachBehavior: () => ({ pauseAfterAttach: true })
  });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  const pause = s.dap.hold('pause');
  const answer = s.call('attach_to_process', { processId: 4242, stopOnEntry: true });
  s.dap.send(response(await pause), stopped('pause'));
  expect(today(await answer)).toMatchObject({ location: expect.anything(), frames: [expect.anything()] });
  expectNumbered();
});

// netcoredbg's shape (#353, #1351): the post-attach pause lands on the first
// listed thread, which has no frames; thread 2 is a runtime thread; thread 3 is
// the program's. Names are netcoredbg's "<No name>", so the "main" rule never
// applies. An adapter that refuses to unwind thread 2 has answered about
// thread 2, not about the stop: the scan skips it, and the anchor on thread 3
// must survive into the attach answer and the first get_stack_trace. Before
// the fix the refusal failed the bound read, the attach answered "could not
// be verified" without a location, the anchor stayed on thread 1, and every
// get_stack_trace answered "could not be read consistently" with no frames.
// The same with an adapter that stops the target on attach (CodeLLDB): the
// attach controller's own scan (threadReachingProgram) picks thread 3.
it.each([
  ['post-attach pause', 'answers empty'], ['post-attach pause', 'refuses'],
  ['stop on attach', 'answers empty'], ['stop on attach', 'refuses']
] as const)(
  'a %s on a frameless thread anchors on the program thread (sibling %s)',
  async (shape, sibling) => {
    await s.open();
    const pauses = shape === 'post-attach pause';
    s.dap.initial = pauses ? '' : 'pause';
    policy({
      getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }),
      ...(pauses && { getAttachBehavior: () => ({ pauseAfterAttach: true }) })
    });
    // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
    Object.assign(s.manager, { pausedStackReadyTimeoutMs: 1000, pausedStackReadyIntervalMs: 100 });
    const adapter = s.dap as unknown as { receive(r: { seq: number; command: string; arguments?: { threadId?: number } }): void };
    const receive = adapter.receive.bind(s.dap);
    adapter.receive = r => {
      const thread = r.arguments?.threadId;
      if (r.command === 'threads') {
        s.dap.requests.push(r as never);
        return s.dap.send(response(r as never, { threads: [1, 2, 3].map(id => ({ id, name: '<No name>' })) }));
      }
      if (r.command === 'stackTrace' && (thread === 1 || thread === 2)) {
        s.dap.requests.push(r as never);
        return thread === 2 && sibling === 'refuses'
          ? s.dap.send(response(r as never, {}, "Failed command 'stackTrace' : 0x80131c49"))
          : s.dap.send(response(r as never, { stackFrames: [], totalFrames: 0 }));
      }
      return receive(r);
    };
    const stackReads = () => s.dap.requests.filter(r => r.command === 'stackTrace').map(r => r.arguments.threadId);

    let answer: Promise<string>;
    if (pauses) {
      const pause = s.dap.hold('pause');
      answer = s.call('attach_to_process', { processId: 4242, stopOnEntry: true });
      s.dap.send(response(await pause), stopped('pause', 1));
    } else {
      answer = s.call('attach_to_process', { processId: 4242 });
    }
    expect(today(await answer)).toMatchObject({
      state: 'paused', threadId: 3, location: { file: 'app.mock', line: 13 },
      note: pauses
        ? 'The stopped thread 1 reported no stack frames; switched to thread 3, which has one.'
        : 'The stop was reported on thread 1; inspection is anchored on thread 3.'
    });
    expect(s.proxy.getCurrentThreadId()).toBe(3);

    const before = stackReads().length;
    expect(today(await s.call('get_stack_trace'))).toMatchObject({
      threadId: 3, lastStop: { reason: 'pause', threadId: 1 }, frames: [{ file: 'app.mock', line: 13 }],
      note: 'The stop was reported on thread 1; inspection is anchored on thread 3.'
    });
    // The first stack read after the attach goes straight to the anchor.
    expect(stackReads().slice(before)).toEqual([3]);
  }
);

it('fails closed on a damaged record without adapter reads', async () => {
  await s.open();
  await s.launch();
  stopOrder(s.proxy).numbers.delete(s.manager.getSession(s.id)!.lastStop!);
  const before = s.dap.requests.length;
  expect(today(await s.call('get_stack_trace'))).toMatchObject({
    state: 'paused', frames: [], note: expect.stringContaining('could not be verified')
  });
  expect(today(await s.call('wait_for_stop'))).toEqual({
    success: true, state: 'paused', sessionId: 'session-0', message: expect.stringContaining('could not be verified')
  });
  expect(s.dap.requests).toHaveLength(before);
});

it('exception enrichment cannot cross a refused moving dispatch on the same record', async () => {
  await s.open();
  await s.launch();
  const session = s.manager.getSession(s.id)!;
  session.adapterCapabilities = { supportsExceptionInfoRequest: true };
  const info = s.dap.hold('exceptionInfo');
  await s.stop('exception');
  const request = await info;
  const stop = session.lastStop;
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  s.dap.send(response(await sent, {}, 'refused'));
  await answer;
  s.dap.send(response(request, { exceptionId: 'wrong', breakMode: 'always' }));
  const stack = today(await s.call('get_stack_trace'));
  expect(session.lastStop).toBe(stop);
  expect(stack.lastStop).not.toHaveProperty('exceptionInfo');
  expect(stop?.exceptionInfo).toBeUndefined();
});

it('discards a landing and all effects if source enrichment outlives the stop', async () => {
  await s.open();
  await s.launch();
  const entered = gate(), held = gate();
  const frame = s.dap.frame.bind(s.dap);
  vi.spyOn(s.dap, 'frame').mockImplementation(thread => {
    const body = frame(thread);
    body.stackFrames[0].source.path = resolve('app.mock');
    return body;
  });
  vi.spyOn(s.server['sourceProvider']['lineReader'], 'getLineContext').mockImplementationOnce(async () => {
    entered.release();
    await held.wait;
    return undefined as never;
  });
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  s.dap.send(response(await sent), stopped('step'));
  await entered.wait;
  const session = s.manager.getSession(s.id)!;
  expect(session.snapshotDiffBase).toBeUndefined();
  expect(session.lastStepProvenance).toBeUndefined();
  await s.stop('breakpoint', 2);
  held.release();
  expect(today(await answer)).toEqual({ success: true, state: 'paused', message: expect.stringContaining('stop changed') });
  expect(session.snapshotDiffBase).toBeUndefined();
  expect(session.lastStepProvenance).toBeUndefined();
});

it('continue rebinds its landing without sending another resume', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('continue');
  const answer = s.call('continue_execution');
  const request = await sent;
  const read = s.dap.hold('stackTrace');
  s.dap.send(response(request), stopped('breakpoint'));
  const first = await read;
  s.dap.name = 'B';
  await s.stop('step', 2);
  s.dap.send(response(first, stack('A', 2)));
  expect(today(await answer)).toMatchObject({
    lastStop: { reason: 'step', threadId: 2 }, frames: [{ name: 'B' }], locals: { who: 'B' }
  });
  expect(s.dap.requests.filter(r => r.command === 'continue')).toHaveLength(1);
});

it('one pure rebind exhausts the wait budget for movement', async () => {
  await s.open();
  await s.launch();
  const read = s.dap.hold('stackTrace');
  const before = s.dap.requests.length;
  const answer = s.call('wait_for_stop');
  const first = await read;
  const retry = s.dap.hold('stackTrace');
  await s.stop('step');
  s.dap.send(response(first, stack('A', 1)));
  const second = await retry;
  await s.stop('breakpoint', 2);
  s.dap.send(response(second, stack('B', 2)));
  expect(today(await answer)).toEqual({
    success: true, state: 'paused', sessionId: 'session-0', message: expect.stringContaining('stop changed')
  });
  expect(s.dap.requests.slice(before).map(r => r.command)).toEqual(['stackTrace', 'stackTrace']);
  expect(s.manager.getSession(s.id)?.snapshotDiffBase).toBeUndefined();
});

it('in-place restart reports the still-paused child of a running root', async () => {
  await s.open();
  policy({ restartViaDapRequest: true, childAdoption: PythonAdapterPolicy.childAdoption,
    getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  s.dap.reportChild();
  const [id] = await adopted;
  const sent = s.dap.hold('restart');
  const answer = s.call('restart_debugging');
  const request = await sent;
  const continued = once(s.proxy, 'continued');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  s.dap.send(response(request), event('continued', { threadId: 1 }));
  await continued;
  await vi.advanceTimersByTimeAsync((s.manager as unknown as { launchHoldMs: number }).launchHoldMs);
  vi.useRealTimers();
  expectNumbered(id);
  expect(today(await answer)).toMatchObject({
    state: 'running', child: 'session-1', reason: 'breakpoint', location: expect.anything(), frames: [expect.anything()]
  });
});

it('a refused automatic continue exposes the same numbered entry', async () => {
  await s.open();
  s.dap.initial = '';
  await s.launch(false);
  const sent = s.dap.hold('continue');
  await s.stop('entry');
  const request = await sent;
  const session = s.manager.getSession(s.id)!;
  const entry = session.lastStop;
  s.dap.send(response(request, {}, 'refused'));
  await vi.waitFor(() => expect(session.state).toBe('paused'));
  expect(session.lastStop).toBe(entry);
  expectNumbered();
  const wait = today(await s.call('wait_for_stop'));
  expect(wait).toMatchObject({ lastStop: { reason: 'entry' }, location: expect.anything() });
  expect(wait.frames).toBeUndefined();
});

it.each(['get_stack_trace', 'wait_for_stop', 'step_over'])('review5b sibling resumes during %s preserve t1', async tool => {
  await s.open();
  await launchWithScope(false);
  if (tool === 'wait_for_stop') await s.stop('breakpoint');
  const next = tool === 'step_over' && s.dap.hold('next');
  const answer = s.call(tool);
  if (next) s.dap.send(response(await next), stopped('step'));
  const frame = s.dap.frame.bind(s.dap);
  const reads = vi.spyOn(s.dap, 'frame').mockImplementation(thread => {
    s.dap.send(event('continued', { threadId: 2, allThreadsContinued: false }),
      event('continued', { threadId: 2, allThreadsContinued: false }));
    return frame(thread);
  });
  expect(today(await answer).frames).toHaveLength(1);
  expect(s.manager.getSession(s.id)!.state).toBe('paused');
  expect(reads).toHaveBeenCalledExactlyOnceWith(1);
});

it.each([[1, false], [2, true], [2, undefined]] as const)(
  'review5b covering continued t%s all=%s invalidates both reads', async (threadId, allThreadsContinued) => {
    await s.open();
    await s.launch();
    const frame = s.dap.frame.bind(s.dap);
    const reads = vi.spyOn(s.dap, 'frame').mockImplementation(thread => {
      s.dap.send(event('continued', { threadId, allThreadsContinued }));
      return frame(thread);
    });
    expect(today(await s.call('get_stack_trace'))).toMatchObject({
      state: 'paused', frames: [], note: expect.stringContaining('could not be read consistently')
    });
    expect(reads).toHaveBeenCalledTimes(2);
  });

it.each([[2, false, 1], [2, true, 2], [1, false, 2]] as const)(
  'review5b refused next on t%s all-stop=%s costs %s reads', async (threadId, all, count) => {
    await s.open();
    await launchWithScope(all);
    const requests = s.dap.requests.length;
    const held = s.dap.hold('stackTrace');
    const answer = s.call('get_stack_trace');
    const stackRead = await held;
    const next = s.dap.hold('next');
    const refused = s.proxy.sendDapRequest('next', { threadId }).catch(() => undefined);
    s.dap.send(response(await next, {}, 'refused'));
    await refused;
    s.dap.send(response(stackRead, s.dap.frame(1)));
    expect(today(await answer).frames).toHaveLength(1);
    expect(s.dap.requests.slice(requests).filter(r => r.command === 'stackTrace')).toHaveLength(count);
  });

it.each(['direct', 'legacy'])('review5b logs missing numbers once per view for %s', async mode => {
  await s.open();
  await s.launch();
  const owner = mode === 'direct' ? s.manager : s.proxy;
  const log = vi.spyOn((owner as unknown as { logger: { error(message: string): void } }).logger, 'error');
  for (const reason of ['pause', 'breakpoint']) {
    if (mode === 'direct') s.proxy.emit('stopped', 1, reason);
    else s.ipc.emit('message', { type: 'dapEvent', event: 'stopped', sessionId: s.id, body: { threadId: 1, reason } });
    expectNumbered();
  }
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Unnumbered stop'));
  expect(log.mock.calls[0][0]).toContain(s.id);
  expect(log.mock.calls[0][0]).toContain('pause');
});

it.each(['loss', 'skip'])('review5b accepted stack blocked at publication by %s', async mode => {
  await s.open();
  await s.launch();
  const get = s.manager.getStackTraceDetailed.bind(s.manager);
  vi.spyOn(s.manager, 'getStackTraceDetailed').mockImplementationOnce(async (...args) => {
    const result = await get(...args);
    expect(result.frames).toHaveLength(1);
    if (mode === 'skip') args[3]!.reader!.skip();
    else s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 17 });
    return result;
  });
  const answer = today(await s.call('get_stack_trace'));
  expect(answer).toMatchObject({ frames: [], state: mode === 'loss' ? 'error' : 'paused',
    note: mode === 'loss' ? s.proxy.loss!.note : expect.stringContaining('could not be read consistently') });
  expect(answer.lastStop).toBeUndefined();
});

it('review5b 50 stops cost at most two step landing reads', async () => {
  await s.open();
  await s.launch();
  const next = s.dap.hold('next');
  const answer = s.call('step_over');
  const request = await next;
  const before = s.dap.requests.length;
  const first = s.dap.hold('stackTrace'), second = s.dap.hold('stackTrace');
  s.dap.send(response(request), stopped('step'));
  const a = await first;
  const seen = s.observe(49);
  s.dap.send(...Array.from({ length: 49 }, () => stopped('step')));
  await seen;
  s.dap.send(response(await second, s.dap.frame(1)), response(a, s.dap.frame(1)));
  expect(today(await answer).frames).toBeUndefined();
  expect(s.dap.requests.slice(before).filter(r => r.command === 'stackTrace')).toHaveLength(2);
});

it('review5b accepted exceptionInfo cannot enrich a replaced record', async () => {
  await s.open();
  await s.launch();
  const session = s.manager.getSession(s.id)!;
  session.adapterCapabilities = { supportsExceptionInfoRequest: true };
  const info = s.dap.hold('exceptionInfo');
  const send = s.proxy.sendDapRequest.bind(s.proxy);
  const accepted = gate(), held = gate();
  vi.spyOn(s.proxy, 'sendDapRequest').mockImplementationOnce(async (...args) => {
    const reply = await send(...args);
    accepted.release();
    await held.wait;
    return reply;
  });
  await s.stop('exception');
  const old = session.lastStop!;
  s.dap.send(response(await info, { exceptionId: 'wrong', breakMode: 'always' }));
  await accepted.wait;
  await s.stop('breakpoint', 2);
  held.release();
  await s.call('get_stack_trace');
  expect(old.exceptionInfo).toBeUndefined();
  expect(session.lastStop?.exceptionInfo).toBeUndefined();
});

it('review5b stale same-line landing cannot trigger a token step repeat', async () => {
  await s.open();
  policy({ stepsByTokenPosition: true });
  await s.launch();
  const next = s.dap.hold('next');
  const answer = s.call('step_over');
  const request = await next;
  const landing = s.dap.hold('stackTrace');
  const before = s.dap.requests.length;
  const get = s.manager.getStackTraceDetailed.bind(s.manager);
  vi.spyOn(s.manager, 'getStackTraceDetailed').mockImplementationOnce(async (...args) => {
    const result = await get(...args);
    s.ipc.emit('message', { type: 'dapEvent', event: 'continued', sessionId: s.id, body: { threadId: 1 } });
    return result;
  });
  s.dap.send(response(request), stopped('step'));
  const read = await landing;
  // A depth change on any following read also stops an erroneous repeat.
  vi.spyOn(s.dap, 'frame').mockReturnValue({
    stackFrames: [...stack('A', 2).stackFrames, ...stack('caller', 3).stackFrames]
  });
  s.dap.send(response(read, stack('A', 1)));
  const reply = today(await answer);
  expect(reply.location).toMatchObject({ line: 21 });
  expect(reply.lastStop).toBeUndefined();
  expect(s.dap.requests.slice(before).filter(r => r.command === 'stackTrace')).toHaveLength(2);
});

it('#1614 step retry after held variables redacts lastStop and omits snapshot.exception', async () => {
  const secret = 'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123';
  await s.open();
  await s.launch();
  const next = s.dap.hold('next');
  const answer = s.call('step_over');
  const motion = await next;
  const vars = s.dap.hold('variables');
  s.dap.send(response(motion), stopped('step'));
  const varsReq = await vars;
  s.dap.name = 'B';
  const seen = once(s.proxy, 'stopped');
  s.dap.send(event('stopped', {
    reason: 'exception',
    threadId: 2,
    text: `AuthError(${secret})`,
    description: `token ${secret} rejected`
  }));
  await seen;
  s.dap.send(response(varsReq, { variables: [{ name: 'who', value: 'A', variablesReference: 0 }] }));
  const stepReply = JSON.parse(await answer);
  const waitReply = JSON.parse(await s.call('wait_for_stop'));

  expect(stepReply.message).toBe('Paused (exception)');
  expect(stepReply.stopReason).toBe('exception');
  expect(stepReply.lastStop).toBeDefined();
  expect(stepReply.lastStop).toEqual(waitReply.lastStop);
  expect(stepReply.lastStop.description).toContain('<redacted:github-pat>');
  expect(stepReply.lastStop.description).not.toContain(secret);
  expect(stepReply.lastStop.text).toContain('<redacted:github-pat>');
  expect(stepReply.lastStop.text).not.toContain(secret);
  expect(stepReply.snapshot?.frames).toEqual([{ name: 'B', file: 'app.mock', line: 32 }]);
  expect(stepReply.snapshot?.exception).toBeUndefined();
  expect(waitReply.snapshot?.exception).toBeUndefined();
  expect(s.manager.getSession(s.id)?.lastStop?.description).toContain(secret);
  expect(s.manager.getSession(s.id)?.lastStop?.text).toContain(secret);
});

it('review5b a skipped second scope cannot publish partial locals or seed the diff', async () => {
  await s.open();
  await s.launch();
  await s.stop('breakpoint');
  const scopes = s.dap.hold('scopes');
  const variables = s.manager.getVariablesDetailed.bind(s.manager);
  const reads = vi.spyOn(s.manager, 'getVariablesDetailed').mockImplementation(async (...args) => {
    if (args[1] === 12) vi.spyOn(s.proxy, 'isRunning').mockReturnValueOnce(false);
    return variables(...args);
  });
  const answer = s.call('wait_for_stop');
  s.dap.send(response(await scopes, { scopes: [
    { name: 'Locals', variablesReference: 11, expensive: false },
    { name: 'Block', variablesReference: 12, expensive: false }
  ] }));
  const result = today(await answer);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(result.locals).toBeUndefined();
  expect(s.manager.getSession(s.id)!.snapshotDiffBase).toBeUndefined();
});

it('review5b loss at tool finalization replaces the prepared stack with the loss fact', async () => {
  await s.open();
  await s.launch();
  const get = s.server.getStackTrace.bind(s.server);
  vi.spyOn(s.server, 'getStackTrace').mockImplementationOnce(async (...args) => {
    const result = await get(...args);
    expect(result.frames).toHaveLength(1);
    s.ipc.emit('message', { type: 'status', status: 'adapter_exited', sessionId: s.id, expected: false, code: 17 });
    return result;
  });
  expect(today(await s.call('get_stack_trace'))).toEqual({ success: true, state: 'error', message: s.proxy.loss!.note });
});

it.each([true, false])('review5b sibling continue reply all=%s applies Rule B before stack acceptance', async allThreadsContinued => {
  await s.open();
  await launchWithScope(false);
  const held = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  const request = await held;
  const sent = s.dap.hold('continue');
  const move = s.proxy.sendDapRequest('continue', { threadId: 2 });
  s.dap.send(response(await sent, { allThreadsContinued }));
  await move;
  s.dap.send(response(request, s.dap.frame(1)));
  const result = today(await answer);
  expect(result.frames).toHaveLength(allThreadsContinued ? 0 : 1);
  if (allThreadsContinued) expect(result.lastStop).toBeUndefined();
});

const noSource = { stackFrames: [{ id: 10, name: 'runtime', line: 0, column: 0 }] };
const threeThreads = { threads: [...threads.threads, { id: 3, name: 'program' }] };

it.each(['list refusal', 'malformed list', 'unwind refusal', 'malformed stack', 'refusal then runtime', 'accepted empty'])('implicit scan cache after %s', async mode => {
  await s.open();
  await s.launch();
  const seen = s.observe(1);
  s.dap.send(stopped('pause'));
  await seen;
  const primary = s.dap.hold('stackTrace');
  const list = s.dap.hold('threads');
  const first = s.call('get_stack_trace');
  s.dap.send(response(await primary, noSource));
  if (mode === 'list refusal' || mode === 'malformed list') {
    s.dap.send(response(await list, { threads: {} }, mode === 'list refusal' ? 'timed out' : undefined));
  } else if (mode === 'refusal then runtime') {
    const refused = s.dap.hold('stackTrace');
    const runtime = s.dap.hold('stackTrace');
    s.dap.send(response(await list, threeThreads));
    s.dap.send(response(await refused, {}, 'thread is running'));
    s.dap.send(response(await runtime, noSource));
  } else {
    const sibling = s.dap.hold('stackTrace');
    s.dap.send(response(await list, threads));
    const body = mode === 'malformed stack' ? {} : { stackFrames: [] };
    s.dap.send(response(await sibling, body, mode === 'unwind refusal' ? 'timed out' : undefined));
  }
  expect(today(await first)).toMatchObject({ threadId: 1, lastStop: { reason: 'pause' } });
  const next = s.dap.hold('stackTrace');
  const retryList = mode === 'refusal then runtime' && s.dap.hold('threads');
  const second = s.call('get_stack_trace');
  s.dap.send(response(await next, noSource));
  if (retryList) void retryList.then(request => s.dap.send(response(request, threeThreads)));
  expect(today(await second)).toMatchObject({ threadId: mode === 'accepted empty' ? 1 : 2 });
});

it('stops after two refused scans but still allows an explicit thread and a fresh stop', async () => {
  await s.open();
  await s.launch();
  const pause = async () => {
    const seen = s.observe(1);
    s.dap.send(stopped('pause'));
    await seen;
  };
  await pause();
  for (let i = 0; i < 2; i++) {
    const primary = s.dap.hold('stackTrace');
    const sibling = s.dap.hold('stackTrace');
    const read = s.call('get_stack_trace');
    s.dap.send(response(await primary, noSource));
    s.dap.send(response(await sibling, {}, 'thread is running'));
    expect(today(await read)).toMatchObject({ threadId: 1 });
  }
  const implicit = async () => {
    const primary = s.dap.hold('stackTrace');
    const read = s.call('get_stack_trace');
    s.dap.send(response(await primary, noSource));
    return today(await read);
  };
  const before = s.dap.requests.length;
  expect(await implicit()).toMatchObject({ threadId: 1 });
  expect(s.dap.requests.slice(before).map(r => r.command)).toEqual(['stackTrace']);
  expect(today(await s.call('get_stack_trace', { threadId: 2 }))).toMatchObject({ threadId: 2, frames: [{ line: 22 }] });
  await pause();
  expect(await implicit()).toMatchObject({ threadId: 2, frames: [{ line: 32 }] });
});

it.each(['root', 'child', 'child loss', 'js-debug', 'replacement'])('implicit sibling probe on %s', async mode => {
  await s.open();
  const adopted = mode.startsWith('child');
  if (adopted) policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  if (mode === 'js-debug') policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands: JsDebugAdapterPolicy.getDapClientBehavior().childRoutedCommands
  }) });
  await s.launch();
  let id = s.id;
  let dap = s.dap;
  if (adopted) {
    const ready = once(s.manager, 'child-session-adopted');
    dap = s.dap.reportChild();
    [id] = await ready;
    await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  }
  if (mode === 'js-debug') dap = (await s.target()).child;
  const view = s.manager.getSession(id)!.proxyManager!;
  const paused = once(view, 'stopped');
  dap.send(stopped('pause'));
  await paused;
  const before = s.dap.requests.length;
  const rootWrite = vi.spyOn(s.proxy, 'setCurrentThreadId');
  const write = adopted ? vi.spyOn(view, 'setCurrentThreadId') : rootWrite;
  const primary = dap.hold('stackTrace');
  const pending = s.call('get_stack_trace', { sessionId: id });
  let read = await primary;
  if (mode === 'replacement') {
    const retry = dap.hold('stackTrace');
    dap.send(stopped('pause'), response(read, stack('obsolete', 1, 3)));
    read = await retry;
  }
  const list = dap.hold('threads');
  dap.send(response(read, noSource));
  const sibling = dap.hold('stackTrace');
  dap.send(response(await list, threeThreads));
  const refused = await sibling;
  expect(refused.arguments.threadId).toBe(2);
  if (mode === 'child loss') {
    await dap.close();
    expect(await pending).toMatch(/adapter connection closed unexpectedly/i);
    expect(write).not.toHaveBeenCalledWith(3);
  } else {
    const winner = dap.hold('stackTrace');
    dap.send(response(refused, {}, 'unavailable'));
    const candidate = await winner;
    expect(candidate.arguments.threadId).toBe(3);
    expect(write).not.toHaveBeenCalledWith(3);
    dap.send(response(candidate, stack('program', 2, 3)));
    expect(today(await pending)).toMatchObject({ threadId: 3, frames: [{ line: 23 }] });
    expect(write.mock.calls.filter(([thread]) => thread === 3)).toHaveLength(1);
  }
  if (adopted) expect(rootWrite).not.toHaveBeenCalled();
  if (dap !== s.dap) expect(s.dap.requests.slice(before)).toEqual([]);
});

it.each(['mock', 'Python', 'netcoredbg'])('plain scripted attach counts for %s', async shape => {
  await s.open();
  const pauses = shape !== 'mock';
  s.dap.initial = pauses ? '' : 'pause';
  policy({
    getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }),
    ...(pauses && { getAttachBehavior: shape === 'Python' ? PythonAdapterPolicy.getAttachBehavior : () => ({ pauseAfterAttach: true }) })
  });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  const pause = pauses && s.dap.hold('pause');
  const answer = s.call('attach_to_process', { processId: 4242 });
  if (pause) s.dap.send(response(await pause), stopped('pause'));
  expect(today(await answer)).toMatchObject({ state: 'paused' });
  expect(s.dap.requests.map(r => r.command)).toEqual([
    'initialize', 'attach', 'configurationDone', 'threads', pauses ? 'pause' : 'stackTrace', 'stackTrace', 'scopes', 'variables'
  ]);
});

const pausedStackReadyTimeoutMs = 250, pausedStackReadyIntervalMs = 25;

it.each([
  ['server', 'reply first'], ['server', 'timeout first'], ['server', 'early timeout'],
  ['user', 'reply first'], ['user', 'timeout first'], ['user', 'early timeout']
])('empty %s pause with two loaded modules stays paused (%s)', async (owner, order) => {
  await s.open();
  s.dap.initial = '';
  policy({
    getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }),
    getAttachBehavior: () => ({ pauseAfterAttach: owner === 'server' })
  });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  Object.assign(s.manager, { pausedStackReadyTimeoutMs, pausedStackReadyIntervalMs });
  const configured = s.dap.hold('configurationDone');
  const pause = s.dap.hold('pause');
  const attach = s.call('attach_to_process', { processId: 4242 });
  s.dap.send(
    ...[1, 2].flatMap(id => [
      event('thread', { reason: 'started', threadId: id }),
      event('module', { reason: 'new', module: { id, name: 'module' + id } })
    ]),
    response(await configured)
  );
  if (owner === 'user') await attach;
  const answer = owner === 'user' ? s.call('pause_execution') : attach;
  const first = s.dap.hold('stackTrace');
  s.dap.send(response(await pause), stopped('pause'));
  const initial = await first;
  expect(s.events).toEqual(['pause/1']);
  expect(s.manager.getSession(s.id)?.state).toBe('paused');
  await emptyStackPoll(initial, order);
  const result = await answer;
  expect(JSON.parse(result).state).toBe('paused');
  expect(result).toContain('no stack frames within 250ms');
  expect(s.dap.requests.filter(r => r.command === 'continue')).toHaveLength(0);
  expect(s.dap.requests.filter(r => r.command === 'pause')).toHaveLength(1);
});

it('implicit get_stack_trace retains the pause when the poll timeout arrives early', async () => {
  await s.open();
  await s.launch();
  await s.stop('pause');
  Object.assign(s.manager, { pausedStackReadyTimeoutMs, pausedStackReadyIntervalMs });
  const first = s.dap.hold('stackTrace');
  const answer = s.call('get_stack_trace');
  await emptyStackPoll(await first, 'early timeout');
  expect(JSON.parse(await answer)).toMatchObject({
    stackFrames: [], note: expect.stringContaining('no stack frames within 250ms'),
    stopReason: 'pause', lastStop: { reason: 'pause', threadId: 1 }
  });
});

it('wait_for_stop includes the empty-stack note when a pause readiness poll times out', async () => {
  await s.open();
  s.dap.initial = '';
  await s.launch(false);
  Object.assign(s.manager, { pausedStackReadyTimeoutMs, pausedStackReadyIntervalMs });
  const first = s.dap.hold('stackTrace');
  const answer = s.call('wait_for_stop');
  await s.stop('pause');
  await emptyStackPoll(await first, 'timeout first');
  expect(JSON.parse(await answer)).toMatchObject({
    state: 'paused', message: 'Paused (pause)',
    note: expect.stringContaining('no stack frames within 250ms')
  });
});

async function emptyStackPoll(initial: typeof s.dap.requests[number], order: string) {
  // Every order starts with an accepted empty stack before the first poll.
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const replyEmpty = async (request: typeof initial) => {
    const decoded = s.decoded('stackTrace');
    s.dap.send(response(request, { stackFrames: [] }));
    await decoded;
  };
  const poll = s.dap.hold('stackTrace');
  await replyEmpty(initial);
  await vi.advanceTimersByTimeAsync(pausedStackReadyIntervalMs);
  const request = await poll;
  expect(request.arguments.threadId).toBe(1);
  if (order === 'reply first') {
    // Leave exactly one interval for the final sleep after the sibling scan.
    await vi.advanceTimersByTimeAsync(pausedStackReadyTimeoutMs - 2 * pausedStackReadyIntervalMs);
    const sibling = s.dap.hold('stackTrace');
    await replyEmpty(request);
    await replyEmpty(await sibling);
    await vi.advanceTimersByTimeAsync(pausedStackReadyIntervalMs);
  } else if (order === 'early timeout') {
    // Let the socket timeout reach the parent with its clock still at 249 ms.
    await vi.advanceTimersByTimeAsync(pausedStackReadyTimeoutMs - pausedStackReadyIntervalMs - 1);
    s.expire!();
  } else {
    await vi.advanceTimersByTimeAsync(pausedStackReadyTimeoutMs - pausedStackReadyIntervalMs);
  }
}

it.each(['wait_for_stop', 'step_over', 'continue_execution', 'pause_execution',
  'start_debugging', 'attach_to_process', 'locals', 'continued', 'child'])
('#1348 one landing across replacement: %s', async mode => {
  await s.open();
  if (mode === 'child') policy({ childAdoption: PythonAdapterPolicy.childAdoption,
    getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  const launching = mode === 'start_debugging' || mode === 'attach_to_process';
  if (launching) s.dap.initial = 'breakpoint';
  else await s.launch();
  if (mode === 'pause_execution') await s.call('continue_execution');
  if (mode === 'locals' || mode === 'child') await s.stop('breakpoint');
  const commands: Record<string, string> = {
    step_over: 'next', continue_execution: 'continue', pause_execution: 'pause'
  };
  const command = commands[mode];
  const sent = command && s.dap.hold(command);
  const read = () => s.dap.hold(mode === 'locals' ? 'variables' : 'stackTrace');
  let held = !sent && read();
  const answer = mode === 'start_debugging' ? s.launch() : mode === 'attach_to_process' ? attach() :
    s.call(command ? mode : 'wait_for_stop');
  if (sent) {
    const motion = await sent;
    held = read();
    if (mode === 'continue_execution') {
      await s.stop('breakpoint');
      s.dap.send(response(motion));
    } else s.dap.send(response(motion), stopped('step'));
  }
  if (mode === 'attach_to_process' && held) {
    const verifier = await held;
    held = read();
    s.dap.send(response(verifier, stack('A', 1)));
  }
  if (!held) throw Error('missing landing');
  const request = await held;
  const prior = mode === 'locals' ? { variables: [{ name: 'who', value: 'A', variablesReference: 0 }] } :
    s.dap.frame(request.arguments.threadId);
  if (mode === 'child') {
    const adopted = once(s.manager, 'child-session-adopted');
    const child = s.dap.reportChild();
    child.name = 'B';
    const [sessionId] = await adopted;
    expect(JSON.parse(await s.call('wait_for_stop', { sessionId })).snapshot.frames[0].name).toBe('B');
  } else {
    if (mode === 'continued') await continued(1);
    s.dap.name = 'B';
    const seen = once(s.proxy, 'stopped');
    s.dap.send(event('stopped', { reason: 'exception', threadId: 2, text: 'BError',
      description: 'B failure', hitBreakpointIds: [42] }));
    await seen;
  }
  s.dap.send(response(request, prior));
  // Keep the complete wire answer, including omitted fields and step wording.
  expect(await answer).toMatchSnapshot();
});

it('TODAY: handles issued at stop A go to the adapter unchanged at stop B (this peer accepts them)', async () => {
  await s.open();
  await s.launch();
  const frameId = JSON.parse(await s.call('get_stack_trace')).stackFrames[0].id;
  const scope = JSON.parse(await s.call('get_scopes', { frameId })).scopes[0].variablesReference;
  s.dap.name = 'B';
  await s.stop('breakpoint', 2);
  expect([frameId, scope]).toEqual([110, 111]);
  expect(await s.call('get_stack_trace')).toMatchSnapshot();
  expect(await s.call('get_local_variables')).toMatchSnapshot();
  // The server does not judge a handle's age: the adapter does. This scripted peer accepts A's numbers at B,
  // so the reads below describe B. A real adapter drops its handles on resume and refuses them.
  expect(await s.call('get_variables', { scope })).toMatchSnapshot();
  const held = s.dap.hold('evaluate');
  const answer = s.call('evaluate_expression', { expression: 'who', frameId });
  const request = await held;
  expect(request.arguments.frameId).toBe(frameId);
  s.dap.send(response(request, { result: 'B', variablesReference: 0 }));
  expect(JSON.parse(await answer)).toEqual({ success: true, result: 'B', variablesReference: 0 });
});

it.each(['tracker', 'tool'])('#1528 a superseded step delivers continued and stopped once when its acknowledgement is late (%s)', async mode => {
  await s.open();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands: new Set(['stepIn'])
  }) });
  await s.launch();
  if (mode === 'tracker') {
    const move = s.dap.hold('continue');
    const moving = s.call('continue_execution');
    s.dap.send(response(await move, { allThreadsContinued: true }));
    await moving;
    expect(s.manager.getSession(s.id)?.state).toBe('running');
  }
  const { manager } = await s.target();
  const sent = gate(), ack = gate();
  const frame = {
    functionName: 'main', functionLocation: { scriptId: '1', lineNumber: 0, columnNumber: 0 },
    location: { scriptId: '1', lineNumber: 10, columnNumber: 0 }
  };
  const resume = { seq: 1, type: 'event', event: 'continued', body: { threadId: 1, allThreadsContinued: true } };
  const landing = { seq: 2, type: 'event', event: 'stopped', body: { threadId: 1, reason: 'breakpoint' } };
  const cdp = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    async send<T>(method: string): Promise<T> {
      if (method === 'Debugger.stepInto') {
        cdp.emit('cdp-event', 'Debugger.resumed', {});
        if (!stepper.withholds(resume)) deliver(resume);
        cdp.emit('cdp-event', 'Debugger.paused', { reason: 'step', callFrames: [frame] });
        if (!stepper.withholds(landing)) deliver(landing);
        sent.release();
        await ack.wait;
      }
      return {} as T;
    }
  });
  const deliver = vi.fn((evt) => (manager as unknown as { forwardChildEvent(evt: unknown): void }).forwardChildEvent(evt));
  const stepper = new JsStepper({
    target: { sendRequest: async () => ({ body: { stackFrames: [{ name: 'main' }] } }) as never }, deliver
  });
  Object.assign(manager, { stepper });
  stepper.attachCdp(cdp);
  stepper.setEnabled(true);
  cdp.emit('cdp-event', 'Debugger.paused', { reason: 'step', callFrames: [frame] });
  const result = mode === 'tool' ? s.call('step_into') : s.proxy.sendDapRequest('stepIn', { threadId: 1 }, { timeoutMs: 100 }).catch(error => error);
  await sent.wait;
  await stepper.beforeRequest('continue');
  if (mode === 'tracker') {
    expect(await result).toMatchObject({ kind: 'tracker' });
    ack.release();
  } else {
    ack.release();
    const answer = JSON.parse(await result);
    expect(answer).toMatchObject({ success: true, pending: true });
    expect(answer).not.toHaveProperty('location');
  }
  expect(stepper.describe().paused).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(deliver.mock.calls.map(([evt]) => evt)).toEqual([resume, landing]);
  expect(s.events.slice(-2)).toEqual(['continued', 'breakpoint/1']);
  expect(s.manager.getSession(s.id)?.lastStepProvenance).toBeUndefined();
  expect(s.manager.getSession(s.id)?.state).toBe('paused');
});

it.each(['step_into', 'step_out'])('#1528 %s ends with the program while walk pauses are held', async tool => {
  await s.open();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands: new Set(['stepIn', 'stepOut'])
  }) });
  await s.launch();
  const { manager } = await s.target();
  const frame = { functionName: 'main', location: { scriptId: '1', lineNumber: 0 } };
  const forward = (evt: unknown) => (manager as unknown as { forwardChildEvent(e: unknown): void }).forwardChildEvent(evt);
  const commands: string[] = [];
  const cdp = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    async send<T>(method: string): Promise<T> {
      commands.push(method);
      cdp.emit('cdp-event', 'Debugger.resumed', {});
      stepper.withholds({ seq: 1, type: 'event', event: 'continued', body: { threadId: 1 } });
      if (method === 'Debugger.resume' || commands.length === 4) {
        const end = { seq: 3, type: 'event', event: 'terminated', body: {} };
        if (!stepper.withholds(end)) forward(end);
      } else {
        cdp.emit('cdp-event', 'Debugger.paused', { reason: 'step', callFrames: [frame] });
        stepper.withholds({ seq: 2, type: 'event', event: 'stopped', body: { threadId: 1, reason: 'pause' } });
      }
      return {} as T;
    }
  });
  const deliver = vi.fn(forward);
  const stepper = new JsStepper({
    target: { sendRequest: async () => ({ body: { stackFrames: [{
      name: 'processTicksAndRejections', presentationHint: commands.length ? 'deemphasize' : 'normal'
    }] } }) as never }, deliver
  });
  Object.assign(manager, { stepper });
  stepper.attachCdp(cdp);
  stepper.setEnabled(true);
  cdp.emit('cdp-event', 'Debugger.paused', { reason: 'step', callFrames: [frame] });
  const answer = JSON.parse(await s.call(tool));
  expect(commands).toEqual(tool === 'step_into' ? Array(4).fill('Debugger.stepInto') : ['Debugger.stepOut', 'Debugger.resume']);
  expect(deliver.mock.calls.map(([e]) => (e as {event: string}).event)).not.toContain('stopped');
  expect(answer).toMatchObject({ success: true, state: 'stopped' });
  expect(answer.message).toMatch(/ended|completion/);
});

it('#1533 a superseded reply leaves a newer step in flight', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('stepIn');
  const answer = s.call('step_into');
  const request = await sent;
  const session = s.manager.getSession(s.id)!;
  // A replacement has taken ownership while the first reply is in transit.
  const replacement = { ...session.inFlightStep! };
  session.inFlightStep = replacement;
  s.dap.send(response(request, { proxyStepSuperseded: true }));
  expect(today(await answer).pending).toBe(true);
  expect(session.inFlightStep).toBe(replacement);
});

it('#1533 a step awaiting its reply ignores the preceding walk being superseded', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('stepIn');
  const answer = s.call('step_into');
  const request = await sent;
  s.proxy.emit('dap-event', 'proxyStepWalkEnded', { threadId: 1, why: 'superseded' });
  s.dap.send(response(request), stopped('step'));
  expect(today(await answer).note).toContain('same visible call-stack depth');
  expect(s.manager.getSession(s.id)?.lastStepProvenance?.origin).toBeDefined();
});

it.each(['origin', 'ack', 'walking'])('#1528 supersession during %s clears only the interrupted step', async phase => {
  await s.open();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), childRoutedCommands: new Set(['stepIn'])
  }) });
  await s.launch();
  const { manager } = await s.target();
  const entered = gate(), release = gate();
  const cdp = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    async send<T>(): Promise<T> {
      entered.release();
      if (phase === 'ack') await release.wait;
      return {} as T;
    }
  });
  const stepper = new JsStepper({
    target: { sendRequest: async () => {
      if (phase === 'origin') { entered.release(); await release.wait; }
      return { body: { stackFrames: [{ name: 'main' }] } } as never;
    } },
    deliver: e => (manager as unknown as { forwardChildEvent(evt: unknown): void }).forwardChildEvent(e)
  });
  Object.assign(manager, { stepper });
  stepper.attachCdp(cdp);
  stepper.setEnabled(true);
  cdp.emit('cdp-event', 'Debugger.paused', { reason: 'step', callFrames: [{ location: { scriptId: '1', lineNumber: 1 } }] });
  const result = s.call('step_into');
  await entered.wait;
  const execution = (s.manager as unknown as { execution: { resumedCurrentStop(): boolean } }).execution;
  const resumed = vi.spyOn(execution, 'resumedCurrentStop');
  if (phase === 'walking') {
    await vi.waitFor(() => expect(resumed).toHaveBeenCalled());
    resumed.mockClear();
  }
  const session = s.manager.getSession(s.id)!;
  expect(session.inFlightStep).toBeDefined();
  await stepper.beforeRequest('continue');
  release.release();
  const answer = JSON.parse(await result);
  expect(answer).toMatchObject({ success: true, pending: true });
  expect(answer.message).toMatch(/superseded.*current state/i);
  expect(session.inFlightStep).toBeUndefined();
  expect(resumed).not.toHaveBeenCalled();
});

it.each(['silent', 'late', 'blocked'] as const)('#1475 one continue outcome with %s adapter', async mode => {
  await s.open();
  await s.launch();
  const entered = gate();
  const hook = gate();
  // Route once through the real beforeChildRequest path, using the scripted
  // connection as the target. Subsequent sends go straight to its socket.
  let route = true;
  const client = s.client as unknown as { childSessionManager?: object; activeChild?: unknown };
  client.activeChild = s.client;
  client.childSessionManager = {
    shouldRouteToChild: (command: string) => route && command === 'continue',
    hasActiveChildren: () => true,
    stepRequest: () => undefined,
    beforeChildRequest: () => {
      route = false;
      entered.release();
      return hook.wait;
    }
  };
  const replies: boolean[] = [];
  let requestId: string | undefined;
  s.ipc.on('message', m => {
    if (m.type !== 'dapResponse') return;
    requestId ??= m.requestId;
    if (m.requestId === requestId) replies.push(m.success);
  });
  const worker = s.worker as unknown as { noteResumeCommand(command: string): void };
  const resume = vi.spyOn(worker, 'noteResumeCommand');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const socketTimers = vi.spyOn((s.client as unknown as { timers: { setTimeout: typeof setTimeout } }).timers, 'setTimeout');
  const timers = vi.getTimerCount();
  const sent = s.dap.hold('continue');
  const result = s.proxy.sendDapRequest('continue', { threadId: 1 }, { timeoutMs: 400 }).catch(error => error);
  await entered.wait;
  const release = () => {
    hook.release();
    client.childSessionManager = undefined;
  };
  if (mode !== 'blocked') {
    if (mode === 'late') await vi.advanceTimersByTimeAsync(100);
    release();
    await sent;
    // One worker timer and the parent no-answer backstop.
    expect(socketTimers).not.toHaveBeenCalled();
    expect(vi.getTimerCount() - timers).toBe(2);
  }
  await vi.advanceTimersByTimeAsync(mode === 'late' ? 300 : 400);
  expect(await result).toMatchObject({ kind: 'tracker' });
  await new Promise<void>(resolve => setImmediate(resolve));
  const replay = s.lastStop;
  if (mode === 'blocked') {
    expect(replay).toMatchObject({ threadId: 1 });
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  client.activeChild = undefined;
  if (mode !== 'silent') {
    if (mode === 'late') await s.stop('breakpoint', 2);
    // A second round trip flushes any write released by the hook.
    await s.proxy.sendDapRequest('threads', {});
    const request = s.dap.requests.find(r => r.command === 'continue');
    if (request) {
      const decoded = s.decoded('continue');
      s.dap.send(response(request));
      await decoded;
    }
    expect.soft(s.client.ending.motionAnswered).not.toBe(true);
    expect.soft(s.lastStop).toEqual(mode === 'late' ? { reason: 'breakpoint', threadId: 2 } : replay);
    expect.soft(request !== undefined).toBe(mode === 'late');
    expect.soft(resume.mock.calls.filter(([command]) => command === 'continue')).toHaveLength(0);
  }
  expect(replies).toEqual([false]);
});

it('#1475 a socket timeout retires the sequence before a late success can mark motion answered', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('next');
  const result = s.client.sendRequest('next', { threadId: 1 }).catch(error => error);
  const request = await sent;
  s.expire!();
  expect(await result).toMatchObject({ kind: 'socket' });
  const decoded = s.decoded('next');
  s.dap.send(response(request));
  await decoded;
  expect(s.client.ending.motionAnswered).toBe(false);
});

it('#1475 an overdue socket response cannot win before the timer callback runs', async () => {
  await s.open();
  await s.launch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('continue');
  const result = s.proxy.sendDapRequest('continue', { threadId: 1 }, { timeoutMs: 400 }).catch(error => error);
  const request = await sent;
  const decoded = s.decoded('continue');
  const clock = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(process.hrtime.bigint() + 6000000000n);
  try {
    s.dap.send(response(request));
    await decoded;
    expect.soft(s.client.ending.motionAnswered).toBe(false);
    expect(await result).toMatchObject({ kind: 'tracker', writtenAfter: 1 });
  } finally {
    clock.mockRestore();
  }
});

it('#1475 IPC delivery after the parent backstop cannot start a fresh continue', async () => {
  await s.open();
  await s.launch();
  const entered = gate();
  const deliver = gate();
  const handled = gate();
  const handle = s.worker.handleCommand.bind(s.worker);
  vi.spyOn(s.worker, 'handleCommand').mockImplementationOnce(async payload => {
    entered.release();
    await deliver.wait;
    await handle(payload);
    handled.release();
  });
  vi.useFakeTimers({ toFake: ['hrtime', 'setTimeout', 'clearTimeout'] });
  const result = s.proxy.sendDapRequest('continue', { threadId: 1 }, { timeoutMs: 400 }).catch(error => error);
  await entered.wait;
  await vi.advanceTimersByTimeAsync(5400);
  expect(await result).toMatchObject({ kind: 'backstop' });
  deliver.release();
  await handled.wait;
  expect(s.dap.requests.map(r => r.command)).not.toContain('continue');
  expect(s.lastStop).toMatchObject({ reason: 'entry', threadId: 1 });
});

it.each(['verified', 'short', 'clear'])('#1475 expired child mirror ignores a late %s reply', async mode => {
  await s.open();
  await s.launch();
  const manager = new ChildSessionManager({
    host: '127.0.0.1', port: 1,
    policy: { ...MockAdapterPolicy, getDapClientBehavior: () => ({
      ...MockAdapterPolicy.getDapClientBehavior(), mirrorBreakpointsToChild: true
    }) }
  });
  const entered = gate();
  const release = gate();
  const readEcho = vi.fn();
  let writes = 0;
  const sendRequest = vi.fn(async (..._args: unknown[]) => {
    if (++writes === (mode === 'clear' ? 2 : 1)) {
      entered.release();
      await release.wait;
    }
    const breakpoints = mode === 'verified' ? [{ id: 817, verified: true, line: 42 }] : [];
    return { success: true, get body() { readEcho(); return { breakpoints }; } };
  });
  Object.assign(manager, { activeChild: { sendRequest } });
  const event = vi.fn();
  manager.on('childEvent', event);
  const mirror = vi.spyOn(manager, 'storeBreakpoints');
  const client = s.client as unknown as { childSessionManager?: ChildSessionManager };
  client.childSessionManager = manager;
  vi.useFakeTimers({ toFake: ['hrtime', 'setTimeout', 'clearTimeout'] });
  const sent = s.dap.hold('setBreakpoints');
  const result = s.proxy.sendDapRequest('setBreakpoints', {
    source: { path: resolve('late.js') }, breakpoints: [{ line: 42 }], __mcpForceFreshEcho: true
  }, { timeoutMs: 400 }).catch(error => error);
  try {
    await entered.wait;
    await sent;
    await vi.advanceTimersByTimeAsync(400);
    expect(await result).toMatchObject({ kind: 'tracker' });
    release.release();
    await mirror.mock.results[0].value;
    if (mode !== 'clear') expect(readEcho).not.toHaveBeenCalled();
    expect.soft(event).not.toHaveBeenCalled();
    expect.soft((manager as unknown as { childEchoedIds: Map<string, unknown> }).childEchoedIds.size).toBe(0);
    expect.soft(writes).toBe(mode === 'clear' ? 2 : 1);
    expect(mirror.mock.calls[0][2]?.expiry?.signal.aborted).toBe(true);
    for (const call of sendRequest.mock.calls) expect(call[2]).toBe(400);
  } finally {
    client.childSessionManager = undefined;
  }
});

it('#1475 standalone retires a live socket sequence before decode', async () => {
  await s.open();
  await s.launch();
  const sent = s.dap.hold('next');
  const result = s.client.sendRequest('next', { threadId: 1 }, 400).catch(error => error);
  const request = await sent;
  const decoded = s.decoded('next');
  const clock = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(process.hrtime.bigint() + 6000000000n);
  try {
    s.dap.send(response(request));
    await decoded;
    expect.soft(s.client.ending.motionAnswered).toBe(false);
    expect(await result).toBeInstanceOf(Error);
  } finally {
    clock.mockRestore();
  }
});

it.each(['verdict', 'clear'])('#1475 an answered root leaves the slow child %s live', async mode => {
  await s.open();
  await s.launch();
  const manager = new ChildSessionManager({
    host: '127.0.0.1', port: 1,
    policy: { ...MockAdapterPolicy, getDapClientBehavior: () => ({
      ...MockAdapterPolicy.getDapClientBehavior(), mirrorBreakpointsToChild: true
    }) }
  });
  const release = gate();
  const writes: number[] = [];
  const verified = { id: 817, verified: true, line: 42 };
  const sendRequest = async (_command: string, args: { breakpoints: unknown[] }) => {
    writes.push(args.breakpoints.length);
    if (mode === 'clear' && writes.length === 1) return { body: { breakpoints: [] } };
    await release.wait;
    return { success: true, body: { breakpoints: args.breakpoints.map(() => verified) } };
  };
  Object.assign(manager, { activeChild: { sendRequest } });
  const changed = vi.fn();
  manager.on('childEvent', changed);
  const mirror = vi.spyOn(manager, 'storeBreakpoints');
  const client = s.client as unknown as { childSessionManager?: ChildSessionManager };
  client.childSessionManager = manager;
  try {
    const result = await s.proxy.sendDapRequest('setBreakpoints', {
      source: { path: resolve('slow.js') }, breakpoints: [{ line: 42 }], __mcpForceFreshEcho: mode === 'clear'
    });
    expect(result).toMatchObject({ success: true });
    expect(writes).toEqual(mode === 'clear' ? [1, 0] : [1]);
    expect(changed).not.toHaveBeenCalled();
    release.release();
    const reply = await mirror.mock.results[0].value;
    expect(writes).toEqual(mode === 'clear' ? [1, 0, 1] : [1]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(reply).toMatchObject({ body: { breakpoints: [verified] } });
  } finally {
    release.release();
    client.childSessionManager = undefined;
  }
});

it('#1475 shutdown answers the outstanding child request with its disconnect', async () => {
  await s.open();
  policy({ childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  const child = s.dap.reportChild();
  const [id] = await adopted;
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  const sent = child.hold('evaluate');
  const answer = s.call('evaluate_expression', { sessionId: id, expression: 'x' });
  await sent;
  const replies: unknown[] = [];
  s.ipc.on('message', m => {
    if (m.type === 'dapResponse' && m.sessionId === id) replies.push(m);
  });
  await (s.worker as unknown as { shutdown(): Promise<void> }).shutdown();
  await vi.waitFor(() => expect(replies).toMatchObject([{ success: false, error: 'DAP client disconnected' }]));
  expect(await answer).toContain('DAP client disconnected');
});

it('#1475 pause timeout reports the unknown state without double punctuation', async () => {
  await unanswered();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });
  const held = s.dap.hold('pause');
  const answer = s.call('pause_execution');
  await held;
  await vi.advanceTimersByTimeAsync(30000);
  expect(JSON.parse(await answer).error).toBe("Request 'pause' timed out after 30s, leaving the state unknown because the operation may still take effect.");
});

it('#1475 a setBreakpoints timeout releases the held breakpoint event', async () => {
  await s.open();
  await s.launch();
  const observed: unknown[] = [];
  s.ipc.on('message', m => {
    if (m.type === 'dapResponse') observed.push(m.failureKind);
    if (m.type === 'dapEvent' && m.event === 'breakpoint') observed.push(m.body);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });
  const sent = s.dap.hold('setBreakpoints');
  const answer = s.proxy.sendDapRequest('setBreakpoints', {
    source: { path: resolve('held.js') }, breakpoints: [{ line: 42 }]
  }, { timeoutMs: 400 }).catch(error => error);
  await sent;
  const body = { reason: 'changed', breakpoint: { id: 817, verified: true, line: 42 } };
  s.client.emit('breakpoint', body);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(observed).toEqual([]);
  await vi.advanceTimersByTimeAsync(400);
  expect(await answer).toMatchObject({ kind: 'tracker' });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(observed).toEqual(['tracker', body]);
});

it('#1475 an answered request has no second outcome at its deadline', async () => {
  await s.open();
  await s.launch();
  const replies: boolean[] = [];
  s.ipc.on('message', m => {
    if (m.type === 'dapResponse') replies.push(m.success);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });
  await s.proxy.sendDapRequest('threads', {}, { timeoutMs: 400 });
  await vi.advanceTimersByTimeAsync(400);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(replies).toEqual([true]);
});

it.each(['set', 'clear'])('#1475 an unanswered child %s stays bounded after the root answers', async mode => {
  await s.open();
  policy({ supportsReverseStartDebugging: true, getDapClientBehavior: () => ({
    ...MockAdapterPolicy.getDapClientBehavior(), mirrorBreakpointsToChild: true
  }) });
  await s.launch();
  vi.useFakeTimers({ toFake: ['hrtime', 'setTimeout', 'clearTimeout'] });
  const { manager, child, target } = await s.target();
  const mirror = manager as unknown as ChildSessionManager;
  const changed = vi.fn();
  mirror.on('childEvent', changed);
  const pending = (target as unknown as { pendingRequests: Map<number, unknown> }).pendingRequests;
  const before = vi.getTimerCount();
  const first = child.hold('setBreakpoints');
  const answer = s.proxy.sendDapRequest('setBreakpoints', {
    source: { path: resolve('slow.js') }, breakpoints: [{ line: 42 }], __mcpForceFreshEcho: mode === 'clear'
  });
  let held = await first;
  if (mode === 'clear') {
    const clear = child.hold('setBreakpoints');
    child.send(response(held, { breakpoints: [] }));
    held = await clear;
  }
  // The root captured real timers before the child was connected.
  expect(await answer).toMatchObject({ success: true });
  expect(pending.size).toBe(1);
  expect.soft(vi.getTimerCount() - before).toBe(1);
  await vi.advanceTimersByTimeAsync(30000);
  expect.soft(pending.size).toBe(0);
  const decoded = s.decoded('setBreakpoints', target);
  child.send(response(held, { breakpoints: mode === 'clear' ? [] : [{ id: 817, verified: true, line: 42 }] }));
  await decoded;
  await target.sendRequest('threads');
  expect(child.requests.filter(r => r.command === 'setBreakpoints').map(r => r.arguments.breakpoints.length))
    .toEqual(mode === 'clear' ? [1, 0] : [1]);
  expect(changed).not.toHaveBeenCalled();
});
