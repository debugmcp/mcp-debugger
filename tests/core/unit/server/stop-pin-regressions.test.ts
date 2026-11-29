/** Regression probes from the two reviews of #1362's stop-record stage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DartAdapterPolicy, DebugLanguage, MockAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { createMockDependencies, overridePolicy } from '../session/session-manager-test-utils.js';
import { type OperationsContext } from '../../../../src/session/operations-context.js';
import { pinStop } from '../../../../src/session/stop-record.js';

vi.mock('../../../../src/container/dependencies.js');

type Payload = Record<string, any>;
type Handler = (request: unknown, context: unknown) => Promise<{ content: Array<{ text: string }> }>;
const frame = (name: string, line: number) => ({ id: 1, name, source: { path: '/w/app.py' }, line, column: 0 });

describe('stop pins: review regressions', () => {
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

  const families = ['get_stack_trace', 'start_debugging', 'restart', 'hot_reload', 'step_over', 'step_into', 'step_out', 'pause_execution', 'wait_for_stop'];
  it.each(families.flatMap(tool => ['ended', 'resumed'].map(ending => ({ tool, ending }))))(
    'F1 $tool: discards B frames read under A when B $ending', async ({ tool, ending }) => {
      if (tool === 'restart') policy({ restartViaDapRequest: true });
      if (tool === 'hot_reload') policy({ liveUpdate: DartAdapterPolicy.liveUpdate });
      const s = tool === 'start_debugging'
        ? (await core.sessionManager.createSession({ language: DebugLanguage.MOCK })).id : await running();
      const proxy = deps.mockProxyManager;
      if (tool === 'restart') proxy.emit('adapter-capabilities', { supportsRestartRequest: true });
      if (tool === 'hot_reload') {
        proxy.emit('dap-event', 'flutter.appStart', { launchMode: 'run', supportsRestart: true });
        proxy.emit('dap-event', 'flutter.appStarted', {});
      }
      let armed = ['get_stack_trace', 'wait_for_stop'].includes(tool), fired = false;
      if (armed || tool === 'restart' || tool.startsWith('step_')) stop('origin');
      proxy.setDapRequestHandler(async (command: string) => {
        if (['next', 'stepIn', 'stepOut', 'pause'].includes(command)) {
          armed = true;
          process.nextTick(() => stop('A'));
          return { success: true };
        }
        if (command === 'stackTrace') {
          if (armed && !fired) {
            fired = true;
            stop('B', 'exception');
            if (ending === 'ended') proxy.simulateExited(0);
            else void core.sessionManager.continue(s);
            return { success: true, body: { stackFrames: [frame('B', 50)] } };
          }
          return { success: true, body: { stackFrames: [frame('origin', 1)] } };
        }
        if (command === 'threads') return { success: true, body: { threads: [{ id: 1, name: 'main' }] } };
        if (command === 'scopes') return { success: true, body: { scopes: [] } };
        if (command === 'hotReload') return new Promise(resolve => setTimeout(() => resolve({ success: true, body: {} }), 60_000));
        return { success: true };
      });
      let pending: Promise<unknown>;
      if (tool === 'start_debugging') pending = core.sessionManager.startDebugging(s, 'app.py', [], { stopOnEntry: false });
      else if (tool === 'restart') pending = core.sessionManager.restartDebugging(s);
      else if (tool === 'hot_reload') pending = core.sessionManager.hotReload(s, {});
      else pending = call(tool, { sessionId: s, timeout: 2000 });
      if (['start_debugging', 'restart', 'hot_reload'].includes(tool)) {
        await vi.advanceTimersByTimeAsync(50); armed = true; stop('A');
      }
      await vi.advanceTimersByTimeAsync(3000);
      const raw = await pending as Payload;
      const a = { ...raw.data, ...raw };
      expect(fired).toBe(true);
      expect(a.location).toBeUndefined();
      expect(a.snapshot).toBeUndefined();
      if (tool === 'get_stack_trace') expect(a.stackFrames).toEqual([]);
      else expect(a.state).toBe(ending === 'ended' ? SessionState.STOPPED : SessionState.RUNNING);
      if (tool === 'hot_reload') await vi.runAllTimersAsync();
    }
  );

  it('F2 explicit get_stack_trace cannot adopt a thread after its stop changed', async () => {
    const s = await running(); stop('A');
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stackTrace') { stop('B', 'exception', 2); return { success: true, body: { stackFrames: [frame('A', 11)] } }; }
      return { success: true };
    });
    await core.getStackTrace(s, false, 7);
    expect(deps.mockProxyManager.getCurrentThreadId()).toBe(2);
  });
  it('F2 the resolver rejects an older pin before borrowing its re-anchor permission', async () => {
    const s = await running(); stop('A', 'pause');
    const pin = pinStop(core.sessionManager.getSession(s)!);
    stop('B', 'breakpoint', 2);
    const reads: string[] = [];
    deps.mockProxyManager.setDapRequestHandler(async (command, args) => {
      reads.push(command);
      if (command === 'threads') return { success: true, body: { threads: [{ id: 2, name: 'stopped' }, { id: 3, name: 'worker' }] } };
      if (command === 'stackTrace') return { success: true, body: { stackFrames: args?.threadId === 3 ? [frame('worker', 70)] : [] } };
      return { success: true };
    });
    const options = { ensureStackReady: true, pin };
    const a = await core.sessionManager.getStackTraceDetailed(s, undefined, false, options);
    expect(a.frames).toEqual([]);
    expect(reads).toEqual([]);
    expect(deps.mockProxyManager.getCurrentThreadId()).toBe(2);
  });
  it('F1/F6 a stop ending during source enrichment discards its landing and unshown baseline', async () => {
    const s = await running(); stop('A');
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('A', 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 100, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'who', value: 'A', variablesReference: 0 }] } };
      return { success: true };
    });
    const lineReader = (core as unknown as { lineReader: { getLineContext: () => Promise<unknown> } }).lineReader;
    vi.spyOn(lineReader, 'getLineContext').mockImplementation(async () => {
      deps.mockProxyManager.simulateExited(0);
      return { lineContent: 'A source', surrounding: [] };
    });
    const a = await call('wait_for_stop', { sessionId: s });
    expect(a.state).toBe(SessionState.STOPPED);
    expect(a.location).toBeUndefined(); expect(a.snapshot).toBeUndefined();
    expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeUndefined();
  });

  it('source context is part of the pinned read: a replacement retries the entire answer', async () => {
    const s = await running(); stop('A'); let current = 'A';
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame(current, current === 'A' ? 11 : 50)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });
    const lineReader = (core as unknown as { lineReader: { getLineContext: (file: string, line: number) => Promise<unknown> } }).lineReader;
    const lines: number[] = [];
    vi.spyOn(lineReader, 'getLineContext').mockImplementation(async (_file, line) => {
      lines.push(line);
      if (line === 11) { current = 'B'; stop('B', 'exception'); }
      return { lineContent: line === 11 ? 'A source' : 'B source', surrounding: [] };
    });
    const a = await call('wait_for_stop', { sessionId: s, timeout: 2000 });
    expect(a.location.line).toBe(50);
    expect(a.lastStop.description).toBe('B');
    expect(a.context.lineContent).toBe('B source');
    expect(lines).toEqual([11, 50]);
  });

  it('get_stack_trace validates the pin after its stale-build read', async () => {
    const s = await running(); stop('A'); let current = 'A';
    deps.mockProxyManager.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame(current, current === 'A' ? 11 : 50)] } }
      : { success: true });
    const checker = (core as unknown as { buildStaleness: { check: () => Promise<unknown> } }).buildStaleness;
    vi.spyOn(checker, 'check').mockImplementation(async () => {
      if (current === 'A') { current = 'B'; stop('B', 'exception'); }
      return undefined;
    });
    const a = await call('get_stack_trace', { sessionId: s });
    expect(a.stackFrames[0].line).toBe(50);
    expect(a.lastStop.description).toBe('B');
  });

  it.each(['replaced', 'ended'])('a child %s during source enrichment cannot leave a stale pausedChild', async change => {
    const checker = (core as unknown as { fileChecker: { checkExists: (file: string) => Promise<unknown> } }).fileChecker;
    vi.spyOn(checker, 'checkExists').mockResolvedValue({ exists: true, effectivePath: '/w/app.py' });
    const s = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    const pending = call('start_debugging', { sessionId: s.id, scriptPath: 'app.py', stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(20);
    deps.mockProxyManager.simulateEvent('child-reported', { reportId: 'review-child', targetId: '4242', name: 'Child', configuration: { type: 'python', subProcessId: 4242 } });
    await vi.advanceTimersByTimeAsync(30);
    const child = core.sessionManager.getAllSessions().find(item => item.parentSessionId === s.id)!;
    const proxy = deps.mockProxyManager.childViews.get(child.id)!;
    let current = 'A';
    proxy.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame(current, current === 'A' ? 11 : 50)] } }
      : command === 'scopes' ? { success: true, body: { scopes: [] } } : { success: true });
    const reader = (core as unknown as { lineReader: { getLineContext: (file: string, line: number) => Promise<unknown> } }).lineReader;
    vi.spyOn(reader, 'getLineContext').mockImplementation(async (_file, line) => {
      if (line === 11) {
        current = 'B';
        if (change === 'ended') proxy.simulateExited(0);
        else proxy.simulateStopped(1, 'exception', { threadId: 1, reason: 'exception', description: 'B' });
      }
      return { lineContent: current, surrounding: [] };
    });
    proxy.simulateStopped(1, 'breakpoint', { threadId: 1, reason: 'breakpoint', description: 'A' });
    await vi.runAllTimersAsync();
    const a = await pending;
    if (change === 'ended') {
      expect(a.pausedChild).toBeUndefined();
      expect(a.data?.pausedChild).toBeUndefined();
      expect(a.message).not.toContain('already paused');
    } else {
      expect(a.pausedChild.location.line).toBe(50);
      expect(a.pausedChild.context.lineContent).toBe('B');
    }
  });

  it('F6 a discarded snapshot cannot consume the last emitted locals baseline', async () => {
    const s = await running(); let current = 'P';
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', current === 'P' ? 1 : current === 'A' ? 11 : 50)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 100, expensive: false }] } };
      if (command === 'variables') return { success: true, body: { variables: [{ name: 'who', value: current === 'P' ? 'P' : 'A', variablesReference: 0 }] } };
      return { success: true };
    });
    stop('P');
    expect((await call('wait_for_stop', { sessionId: s })).snapshot.locals).toEqual({ who: 'P' });
    await core.sessionManager.continue(s); current = 'A'; stop('A');
    let release!: () => void;
    core.sessionManager.getSession(s)!.run.inFlightChildReleases = new Set([new Promise<void>(resolve => { release = resolve; })]);
    const pending = call('wait_for_stop', { sessionId: s, timeout: 2000 });
    await vi.advanceTimersByTimeAsync(20);
    current = 'B'; stop('B'); release();
    const a = await pending;
    expect(a.location.line).toBe(50);
    expect(a.snapshot.changedVariables).toEqual({ who: { before: 'P', after: 'A' } });
  });

  it('F5 a hint in a snapshot-superseded step answer remains undelivered', async () => {
    policy({ describeStepInFilter: () => 'Run hint.' });
    const s = await running(); stop('origin'); let stepped = false, changed = false;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stepIn') { stepped = true; process.nextTick(() => stop('A', 'step')); return { success: true }; }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 11 : 1)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 100, expensive: false }] } };
      if (command === 'variables') { if (!changed) { changed = true; stop('B', 'exception'); } return { success: true, body: { variables: [] } }; }
      return { success: true };
    });
    const a = await call('step_into', { sessionId: s });
    expect(a.stopReason).toBe('exception');
    expect(a.note ?? '').not.toContain('Run hint.');
    expect(core.sessionManager.getSession(s)!.run.deliveredStepFilterHints?.has('Run hint.')).not.toBe(true);
  });

  it.each(['step_over', 'pause_execution', 'wait_for_stop'])('budget %s: retry shares the first landing budget', async tool => {
    const s = await running(); if (tool !== 'pause_execution') stop('A');
    let armed = tool === 'wait_for_stop', reads = 0;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'next' || command === 'pause') { armed = true; process.nextTick(() => stop('A')); return { success: true }; }
      if (command === 'stackTrace') {
        if (!armed) return { success: true, body: { stackFrames: [frame('origin', 1)] } };
        const read = ++reads;
        await new Promise<void>(resolve => setTimeout(() => { if (read === 1) stop('B'); resolve(); }, 34_000));
        return { success: true, body: { stackFrames: [frame(read === 1 ? 'A' : 'B', read === 1 ? 11 : 50)] } };
      }
      if (command === 'threads') return { success: true, body: { threads: [{ id: 1, name: 'main' }] } };
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });
    let a: Payload | undefined;
    const pending = call(tool, { sessionId: s, timeout: 35_000 }).then(result => { a = result; });
    await vi.advanceTimersByTimeAsync(35_300);
    expect(a, 'one 35s budget plus the deadline grace').toBeDefined();
    expect(a?.location).toBeUndefined();
    expect(a?.note ?? a?.data?.note).toMatch(/budget|time|exceed/i);
    await vi.advanceTimersByTimeAsync(35_000); await pending;
  });

  it('budget step grace cannot outlive the answer budget after the origin read', async () => {
    const s = await running(); stop('A');
    vi.spyOn(ctx().tunables, 'stepGraceMs', 'get').mockReturnValue(60_000);
    deps.mockProxyManager.setDapRequestHandler(async command => command === 'stackTrace'
      ? { success: true, body: { stackFrames: [frame('A', 11)] } }
      : { success: true });
    let answer: Payload | undefined;
    const pending = call('step_over', { sessionId: s }).then(value => { answer = value; });
    await vi.advanceTimersByTimeAsync(35_300);
    expect(answer).toBeDefined();
    expect(answer?.state).toBe(SessionState.RUNNING);
    expect(answer?.note).toMatch(/35000 ms answer budget/);
    await vi.runAllTimersAsync(); await pending;
  });
});
