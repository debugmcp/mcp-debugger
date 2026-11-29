/** Regression probes from the two reviews of #1362's stop-record stage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DartAdapterPolicy, DebugLanguage, MockAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { createMockDependencies, overridePolicy } from '../session/session-manager-test-utils.js';
import { type OperationsContext } from '../../../../src/session/operations-context.js';
import { pinStop } from '../../../../src/session/stop-record.js';
import { FakeDebugAdapter } from '../../../test-utils/fakes/fake-debug-adapter.js';

vi.mock('../../../../src/container/dependencies.js');

type Payload = Record<string, any>;
type Handler = (request: unknown, context: unknown) => Promise<{ content: Array<{ text: string }> }>;
const frame = (name: string, line: number) => ({ id: 1, name, source: { path: '/w/app.py' }, line, column: 0 });

describe('stop pins: consistency and unchanged timing', () => {
  let core: DebugMcpServer;
  let deps: ReturnType<typeof createMockDependencies>;
  let handler: Handler;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    deps = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(deps as unknown as Dependencies);
    core = new DebugMcpServer();
    registerToolHandlers({ setRequestHandler: (method: string, registered: Handler) => {
      if (method === 'tools/call') handler = registered;
    } } as never, core);
  });
  afterEach(async () => {
    await core.sessionManager.closeAllSessions().catch(() => undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    deps.mockProxyManager.reset();
  });
  const ctx = () => (core.sessionManager as unknown as { opsContext: OperationsContext }).opsContext;
  const stop = (name: string, reason = 'breakpoint', threadId = 1) =>
    deps.mockProxyManager.simulateStopped(threadId, reason, { threadId, reason, description: name });
  const call = async (name: string, args: Payload): Promise<Payload> => JSON.parse((await handler(
    { method: 'tools/call', params: { name, arguments: args } },
    { mcpReq: { signal: new AbortController().signal } }
  )).content[0].text) as Payload;
  const policy = (overrides: Partial<AdapterPolicy>) => {
    overridePolicy(core.sessionManager, overrides);
    vi.spyOn(core.sessionManager as unknown as { selectPolicy: () => AdapterPolicy }, 'selectPolicy')
      .mockReturnValue({ ...MockAdapterPolicy, ...overrides });
  };
  async function running() {
    const s = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    const pending = core.sessionManager.startDebugging(s.id, 'app.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect((await pending).state).toBe(SessionState.RUNNING);
    return s.id;
  }

  it('uses the paused child snapshot as the next child step diff base', async () => {
    const root = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    const launch = core.sessionManager.startDebugging(root.id, 'app.py', [], { stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(20);
    deps.mockProxyManager.simulateEvent('child-reported', { reportId: 'diff-child', targetId: '4242', name: 'Child', configuration: { type: 'python', subProcessId: 4242 } });
    await vi.advanceTimersByTimeAsync(30);
    const child = core.sessionManager.getAllSessions().find(item => item.parentSessionId === root.id)!;
    const proxy = deps.mockProxyManager.childViews.get(child.id)!;
    let stepped = false;
    proxy.setDapRequestHandler(async command => {
      if (command === 'next') {
        stepped = true;
        process.nextTick(() => proxy.simulateStopped(1, 'step', { threadId: 1, reason: 'step' }));
        return { success: true };
      }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 12 : 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'x', value: stepped ? '2' : '1', variablesReference: 0 }] } };
      return { success: true };
    });
    proxy.simulateStopped(1, 'breakpoint', { threadId: 1, reason: 'breakpoint' });
    await vi.runAllTimersAsync();
    const launched = await launch;
    expect(launched.state).toBe(SessionState.RUNNING);
    expect(launched.data?.pausedChild?.sessionId).toBe(child.id);
    expect(launched.data?.pausedChild?.snapshot?.locals).toEqual({ x: '1' });
    const pending = core.sessionManager.stepOver(child.id);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.snapshot?.locals).toBeUndefined();
    expect(answer.data?.snapshot?.changedVariables).toEqual({ x: { before: '1', after: '2' } });
  });


  it('uses the attach snapshot as the next step diff base', async () => {
    vi.mocked(deps.adapterRegistry.create).mockResolvedValue(
      new FakeDebugAdapter({ language: DebugLanguage.MOCK }).withAttachSupport({ directConnect: true })
    );
    const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    let attachedStop = false, stepped = false;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'threads') {
        if (!attachedStop) { attachedStop = true; stop('attached'); }
        return { success: true, body: { threads: [{ id: 1, name: 'main' }] } };
      }
      if (command === 'next') {
        stepped = true;
        process.nextTick(() => stop('stepped', 'step'));
        return { success: true };
      }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 12 : 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'x', value: stepped ? '2' : '1', variablesReference: 0 }] } };
      return { success: true };
    });
    const attaching = core.sessionManager.attachToProcess(session.id, { host: '127.0.0.1', port: 12345, stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(100);
    const attached = await attaching;
    expect(attachedStop).toBe(true);
    expect(attached).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(attached.data?.snapshot?.locals).toEqual({ x: '1' });
    const pending = core.sessionManager.stepOver(session.id);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.snapshot?.locals).toBeUndefined();
    expect(answer.data?.snapshot?.changedVariables).toEqual({ x: { before: '1', after: '2' } });
  });

  it('uses the hot reload snapshot as the next step diff base', async () => {
    policy({ liveUpdate: DartAdapterPolicy.liveUpdate });
    const s = await running();
    const proxy = deps.mockProxyManager;
    proxy.emit('dap-event', 'flutter.appStart', { launchMode: 'run', supportsRestart: true });
    proxy.emit('dap-event', 'flutter.appStarted', {});
    let stepped = false;
    proxy.setDapRequestHandler(async command => {
      if (command === 'hotReload') return new Promise(resolve => setTimeout(() => resolve({ success: true, body: {} }), 60_000));
      if (command === 'next') {
        stepped = true;
        process.nextTick(() => stop('stepped', 'step'));
        return { success: true };
      }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 12 : 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'x', value: stepped ? '2' : '1', variablesReference: 0 }] } };
      return { success: true };
    });
    const reloading = core.sessionManager.hotReload(s, {});
    await vi.advanceTimersByTimeAsync(50); stop('reloaded');
    await vi.advanceTimersByTimeAsync(100);
    const reloaded = await reloading;
    expect(reloaded).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(reloaded.snapshot?.locals).toEqual({ x: '1' });
    const pending = core.sessionManager.stepOver(s);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.snapshot?.locals).toBeUndefined();
    expect(answer.data?.snapshot?.changedVariables).toEqual({ x: { before: '1', after: '2' } });
    await vi.runAllTimersAsync();
  });

  it('uses the hot restart snapshot as the next step diff base', async () => {
    policy({ restartViaDapRequest: true });
    const s = await running(); stop('origin');
    const proxy = deps.mockProxyManager;
    proxy.emit('adapter-capabilities', { supportsRestartRequest: true });
    let restarted = false, stepped = false;
    proxy.setDapRequestHandler(async command => {
      if (command === 'restart') {
        restarted = true;
        process.nextTick(() => stop('restarted'));
        return { success: true };
      }
      if (command === 'next') {
        stepped = true;
        process.nextTick(() => stop('stepped', 'step'));
        return { success: true };
      }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 12 : 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'x', value: stepped ? '2' : '1', variablesReference: 0 }] } };
      return { success: true };
    });
    const restarting = core.sessionManager.restartDebugging(s);
    await vi.advanceTimersByTimeAsync(100);
    const restartedAnswer = await restarting;
    expect(restarted).toBe(true);
    expect(restartedAnswer).toMatchObject({ success: true, state: SessionState.PAUSED, data: { hotRestart: true } });
    expect(restartedAnswer.data?.snapshot?.locals).toEqual({ x: '1' });
    const pending = core.sessionManager.stepOver(s);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.snapshot?.locals).toBeUndefined();
    expect(answer.data?.snapshot?.changedVariables).toEqual({ x: { before: '1', after: '2' } });
  });

  it('uses the root launch snapshot as the next step diff base', async () => {
    const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    let stepped = false;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'next') {
        stepped = true;
        process.nextTick(() => stop('stepped', 'step'));
        return { success: true };
      }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 12 : 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'x', value: stepped ? '2' : '1', variablesReference: 0 }] } };
      return { success: true };
    });
    const launching = core.sessionManager.startDebugging(session.id, 'app.py', [], { stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(50); stop('launched');
    await vi.advanceTimersByTimeAsync(100);
    const launched = await launching;
    expect(launched).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(launched.data?.pausedChild).toBeUndefined();
    expect(launched.data?.snapshot?.locals).toEqual({ x: '1' });
    const pending = core.sessionManager.stepOver(session.id);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.snapshot?.locals).toBeUndefined();
    expect(answer.data?.snapshot?.changedVariables).toEqual({ x: { before: '1', after: '2' } });
  });

  it('uses the pause snapshot as the next step diff base', async () => {
    const s = await running();
    let paused = false, stepped = false;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'pause') {
        paused = true;
        process.nextTick(() => stop('paused', 'pause'));
        return { success: true };
      }
      if (command === 'next') {
        stepped = true;
        process.nextTick(() => stop('stepped', 'step'));
        return { success: true };
      }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 12 : 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'x', value: stepped ? '2' : '1', variablesReference: 0 }] } };
      return { success: true };
    });
    const pausing = core.sessionManager.pause(s);
    await vi.advanceTimersByTimeAsync(100);
    const pausedAnswer = await pausing;
    expect(paused).toBe(true);
    expect(pausedAnswer).toMatchObject({ success: true, state: SessionState.PAUSED });
    expect(pausedAnswer.data?.snapshot?.locals).toEqual({ x: '1' });
    const pending = core.sessionManager.stepOver(s);
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.snapshot?.locals).toBeUndefined();
    expect(answer.data?.snapshot?.changedVariables).toEqual({ x: { before: '1', after: '2' } });
  });

  it.each(['get_stack_trace', 'wait_for_stop', 'pause_execution', 'step_over', 'start_debugging', 'restart', 'hot_reload'])(
    'B3 %s keeps the first stack request timeout and failure shape', async tool => {
      if (tool === 'restart') policy({ restartViaDapRequest: true });
      if (tool === 'hot_reload') policy({ liveUpdate: DartAdapterPolicy.liveUpdate });
      const s = tool === 'start_debugging' ? (await core.sessionManager.createSession({ language: DebugLanguage.MOCK })).id : await running();
      const proxy = deps.mockProxyManager;
      if (tool === 'restart') proxy.emit('adapter-capabilities', { supportsRestartRequest: true });
      if (tool === 'hot_reload') {
        proxy.emit('dap-event', 'flutter.appStart', { launchMode: 'run', supportsRestart: true });
        proxy.emit('dap-event', 'flutter.appStarted', {});
      }
      let armed = ['get_stack_trace', 'wait_for_stop'].includes(tool);
      if (armed || tool === 'restart' || tool === 'step_over') stop('origin');
      const requests = vi.spyOn(proxy, 'sendDapRequest');
      let timeout: number | undefined;
      let began = 0, completedAt = 0;
      proxy.setDapRequestHandler(async command => {
        if (command === 'next' || command === 'pause') { armed = true; process.nextTick(() => stop('A')); return { success: true }; }
        if (command === 'stackTrace') {
          if (!armed) return { success: true, body: { stackFrames: [frame('origin', 1)] } };
          const options = requests.mock.calls.at(-1)?.[2];
          timeout = options?.timeoutMs;
          began = performance.now();
          return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('DAP stackTrace timeout')), timeout ?? 30_000));
        }
        if (command === 'hotReload') return new Promise(resolve => setTimeout(() => resolve({ success: true, body: {} }), 120_000));
        return { success: true };
      });
      let pending: Promise<unknown>;
      if (tool === 'start_debugging') pending = core.sessionManager.startDebugging(s, 'app.py', [], { stopOnEntry: false });
      else if (tool === 'restart') pending = core.sessionManager.restartDebugging(s);
      else if (tool === 'hot_reload') pending = core.sessionManager.hotReload(s, {});
      else pending = call(tool, { sessionId: s, timeout: 120_000 });
      let answer: Payload | undefined;
      const completed = pending.then(value => { answer = value as Payload; completedAt = performance.now(); });
      if (['start_debugging', 'restart', 'hot_reload'].includes(tool)) { await vi.advanceTimersByTimeAsync(50); armed = true; stop('A'); }
      await vi.advanceTimersByTimeAsync(31_000);
      const at31s = answer;
      await vi.runAllTimersAsync(); await completed;
      expect(timeout).toBeUndefined();
      expect(at31s).toBeDefined();
      expect(completedAt - began).toBe(30_000);
      if (tool === 'get_stack_trace') { expect(at31s?.success).toBe(false); expect(at31s?.error).toMatch(/timeout/); }
      else expect(at31s?.note ?? at31s?.data?.note ?? '').not.toMatch(/budget|window/);
    }
  );

  it.each([false, true])('B2/B4 a late stop gets a full first read even if cancellation follows: %s', async cancel => {
    const s = await running();
    deps.mockProxyManager.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame('A', 11)] } }
      : command === 'scopes' ? { success: true, body: { scopes: [] } } : { success: true });
    const controller = new AbortController();
    const pending = core.sessionManager.waitForStop(s, 30_000, controller.signal);
    await vi.advanceTimersByTimeAsync(29_995); stop('A');
    await vi.advanceTimersByTimeAsync(1); if (cancel) controller.abort();
    await vi.advanceTimersByTimeAsync(30);
    const answer = await pending;
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.data?.location?.line).toBe(11);
    expect(answer.data?.note ?? '').not.toMatch(/budget|window/);
  });

  it('B1 a step with no stop keeps its original grace and pending wording', async () => {
    const s = await running(); stop('A');
    vi.spyOn(ctx().tunables, 'stepGraceMs', 'get').mockReturnValue(60_000);
    deps.mockProxyManager.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame('A', 11)] } } : { success: true });
    let answer: Payload | undefined;
    const pending = call('step_over', { sessionId: s }).then(value => { answer = value; });
    await vi.advanceTimersByTimeAsync(35_300); const early = answer;
    await vi.runAllTimersAsync(); await pending;
    expect(early).toBeUndefined();
    expect(answer?.pending).toBe(true);
    expect(answer?.note ?? answer?.error ?? '').not.toMatch(/budget|window/);
  });

  it('B1 origin preflight is not turned into a refusal by a stop-read window', async () => {
    const s = await running(); stop('A');
    vi.spyOn(ctx().tunables, 'stepGraceMs', 'get').mockReturnValue(300_000);
    vi.spyOn(ctx(), 'getStackTraceDetailed').mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 40_000));
      return { frames: [{ id: 1, name: 'A', file: '/w/app.py', line: 11, column: 0 }], totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false };
    });
    deps.mockProxyManager.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame('A', 11)] } }
      : command === 'scopes' ? { success: true, body: { scopes: [] } } : { success: true });
    const requests = vi.spyOn(deps.mockProxyManager, 'sendDapRequest');
    let answer: Payload | undefined;
    const pending = call('step_over', { sessionId: s }).then(value => { answer = value; });
    await vi.advanceTimersByTimeAsync(35_300);
    expect(answer).toBeUndefined();
    expect(requests.mock.calls.some(([command]) => command === 'next')).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests.mock.calls.some(([command]) => command === 'next')).toBe(true);
    stop('landed', 'step'); await vi.advanceTimersByTimeAsync(1000); await pending;
    expect(answer?.success).toBe(true);
    expect(answer?.note ?? answer?.error ?? '').not.toMatch(/budget|window/);
  });

  it.each(['refusal', 'dry run'])('C1 a non-stop %s survives a state change during handler assembly', async kind => {
    const s = await running();
    vi.spyOn(core, 'startDebugging').mockImplementation(async () => {
      stop('unrelated');
      return kind === 'refusal'
        ? { success: false, state: SessionState.RUNNING, error: 'Launch refused: original explanation' }
        : { success: true, state: SessionState.RUNNING, data: { message: 'Dry run: nothing was started.', dryRun: true } };
    });
    const answer = await call('start_debugging', { sessionId: s, scriptPath: 'app.py' });
    expect(answer.success).toBe(kind === 'dry run');
    expect(answer.state).toBe(SessionState.RUNNING);
    expect(answer.message).toBe(kind === 'refusal' ? 'Launch refused: original explanation' : 'Dry run: nothing was started.');
  });

  it('source enrichment describes the accepted location even after the session ends', async () => {
    const s = await running(); stop('A');
    deps.mockProxyManager.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame('A', 11)] } }
      : command === 'scopes' ? { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 100, expensive: false }] } }
      : command === 'variables' ? { success: true, body: { variables: [{ name: 'who', value: 'A', variablesReference: 0 }] } } : { success: true });
    const reader = (core as unknown as { lineReader: { getLineContext: (file: string, line: number) => Promise<unknown> } }).lineReader;
    vi.spyOn(reader, 'getLineContext').mockImplementation(async (_file, line) => {
      expect(line).toBe(11);
      expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeDefined();
      stop('B', 'exception'); deps.mockProxyManager.simulateExited(0);
      return { lineContent: 'A source', surrounding: [] };
    });
    const answer = await call('wait_for_stop', { sessionId: s });
    expect(answer.state).toBe(SessionState.PAUSED);
    expect(answer.location.line).toBe(11);
    expect(answer.lastStop.description).toBe('A');
    expect(answer.context.lineContent).toBe('A source');
    expect(answer.snapshot.locals).toEqual({ who: 'A' });
  });

  it('get_stack_trace keeps its accepted stop when stale-build enrichment sees a later stop', async () => {
    const s = await running(); stop('A');
    deps.mockProxyManager.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame('A', 11)] } } : { success: true });
    const checker = (core as unknown as { buildStaleness: { check: () => Promise<unknown> } }).buildStaleness;
    vi.spyOn(checker, 'check').mockImplementation(async () => { stop('B', 'exception'); return undefined; });
    const answer = await call('get_stack_trace', { sessionId: s });
    expect(answer.stackFrames[0].line).toBe(11);
    expect(answer.lastStop.description).toBe('A');
  });

  it.each(['paused', 'ended'])('E4 root %s during a child landing is sampled at session-layer assembly', async state => {
    const root = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    const pending = core.sessionManager.startDebugging(root.id, 'app.py', [], { stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(20);
    deps.mockProxyManager.simulateEvent('child-reported', { reportId: 'consistency-child', targetId: '4242', name: 'Child', configuration: { type: 'python', subProcessId: 4242 } });
    await vi.advanceTimersByTimeAsync(30);
    const child = core.sessionManager.getAllSessions().find(item => item.parentSessionId === root.id)!;
    const proxy = deps.mockProxyManager.childViews.get(child.id)!;
    proxy.setDapRequestHandler(async command => {
      if (command === 'stackTrace') {
        if (state === 'paused') stop('root', 'exception');
        else deps.mockProxyManager.simulateExited(0);
        return { success: true, body: { stackFrames: [frame('child', 11)] } };
      }
      return { success: true, body: { scopes: [] } };
    });
    proxy.simulateStopped(1, 'breakpoint', { threadId: 1, reason: 'breakpoint' });
    await vi.runAllTimersAsync(); const answer = await pending;
    expect(answer.state).toBe(state === 'paused' ? SessionState.PAUSED : SessionState.STOPPED);
    expect(answer.data?.pausedChild).toBeUndefined();
    expect(answer.data?.location).toBeUndefined();
    if (state === 'paused') expect(answer.data?.reason).toBe('exception');
  });

  it.each(['resumed', 'ended', 'removed'])('E4 a child %s during its landing is absent from the selected launch summary', async state => {
    const root = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    const pending = core.sessionManager.startDebugging(root.id, 'app.py', [], { stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(20);
    deps.mockProxyManager.simulateEvent('child-reported', { reportId: 'child-state', targetId: '4242', name: 'Child', configuration: { type: 'python', subProcessId: 4242 } });
    await vi.advanceTimersByTimeAsync(30);
    const child = core.sessionManager.getAllSessions().find(item => item.parentSessionId === root.id)!;
    const proxy = deps.mockProxyManager.childViews.get(child.id)!;
    proxy.setDapRequestHandler(async command => {
      if (command === 'stackTrace') {
        if (state === 'resumed') await core.sessionManager.continue(child.id);
        else if (state === 'removed') await core.sessionManager.closeSession(child.id);
        else proxy.simulateExited(0);
        return { success: true, body: { stackFrames: [frame('child', 11)] } };
      }
      return { success: true, body: { scopes: [] } };
    });
    proxy.simulateStopped(1, 'breakpoint', { threadId: 1, reason: 'breakpoint' });
    await vi.runAllTimersAsync(); const answer = await pending;
    expect(answer.state).toBe(SessionState.RUNNING);
    expect(answer.data?.pausedChild).toBeUndefined();
    expect(answer.data?.pending).toBe(true);
  });
});
