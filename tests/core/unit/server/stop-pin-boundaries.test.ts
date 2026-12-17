/** Regression probes from the two reviews of #1362's stop-record stage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DartAdapterPolicy, DebugLanguage, MockAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { createMockDependencies, overridePolicy } from '../session/session-manager-test-utils.js';
import { type OperationsContext } from '../../../../src/session/operations-context.js';
import { readPinnedStop } from '../../../../src/session/inspection/pinned-stop-read.js';
import { pinStop } from '../../../../src/session/stop-record.js';
import { DapResponseError } from '../../../../src/proxy/dap-response-error.js';

vi.mock('../../../../src/container/dependencies.js');

type Payload = Record<string, any>;
type Handler = (request: unknown, context: unknown) => Promise<{ content: Array<{ text: string }> }>;
const frame = (name: string, line: number) => ({ id: 1, name, source: { path: '/w/app.py' }, line, column: 0 });

describe('stop pins: async boundaries', () => {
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

  it('does not restart a stop read while a refused concurrent step is still running', async () => {
    const s = await running(); stop('A');
    const requests: string[] = [];
    let step!: Promise<unknown>;
    let sent!: () => void;
    const stepSent = new Promise<void>(resolve => { sent = resolve; });
    let stackReads = 0;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      requests.push(command);
      if (command === 'stackTrace') {
        stackReads++;
        if (stackReads === 1) {
          stop('B');
          step = core.sessionManager.stepOver(s);
          await stepSent;
        }
        return { success: true, body: { stackFrames: [frame('main', 11)] } };
      }
      if (command === 'next') {
        sent();
        return new Promise((_resolve, reject) => setTimeout(() => reject(new DapResponseError({
          seq: 1, type: 'response', request_seq: 1, command: 'next', success: false, message: 'Step refused before resume'
        })), 5));
      }
      return { success: true };
    });
    const alsoAwait = vi.fn(async () => undefined);
    const pending = readPinnedStop(ctx(), s, 'concurrent-refusal', { snapshot: false, alsoAwait });
    await vi.advanceTimersByTimeAsync(100);
    const answer = await pending;
    await step;
    // A's landing, B's concurrent step origin, then the refused resume.
    // A retry admitted while B was running would send a third stack request
    // after the refusal restores B to paused without applying a new stop.
    expect(requests).toEqual(['stackTrace', 'stackTrace', 'next']);
    expect(alsoAwait).toHaveBeenCalledTimes(1);
    expect(answer.status).toBe('changed');
    expect(core.sessionManager.getSession(s)?.state).toBe(SessionState.PAUSED);
  });


  it.each(['wait_for_stop', 'pause_execution', 'start_debugging'])('M12/M13/M15 %s keeps its pin across the helper-to-caller microtask', async tool => {
    const s = tool === 'start_debugging'
      ? (await core.sessionManager.createSession({ language: DebugLanguage.MOCK })).id : await running();
    if (tool === 'wait_for_stop') stop('A');
    let current = 'A', fired = false;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'pause') { process.nextTick(() => stop('A')); return { success: true }; }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame(current, current === 'A' ? 11 : 50)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      if (command === 'threads') return { success: true, body: { threads: [{ id: 1, name: 'main' }] } };
      return { success: true };
    });
    const session = core.sessionManager.getSession(s)!;
    let record = session.stopRecord;
    Object.defineProperty(session, 'stopRecord', { configurable: true, get() {
      const stack = new Error().stack ?? '';
      if (!fired && stack.includes('pinBroken') && stack.includes('readPinnedStop') && !stack.includes('readUnder')) {
        fired = true; queueMicrotask(() => { current = 'B'; stop('B', 'exception'); });
      }
      return record;
    }, set(value) { record = value; } });
    let pending: Promise<unknown>;
    if (tool === 'start_debugging') {
      pending = core.sessionManager.startDebugging(s, 'app.py', [], { stopOnEntry: false });
      await vi.advanceTimersByTimeAsync(50); stop('A');
    } else pending = call(tool, { sessionId: s, timeout: 2000 });
    await vi.advanceTimersByTimeAsync(3000);
    const raw = await pending as Payload, a = { ...raw.data, ...raw };
    expect(fired).toBe(true);
    expect(a.reason ?? a.stopReason ?? a.lastStop?.reason).toBe('breakpoint');
    expect(a.location.line).toBe(11);
  });

  it('M11 the final step retry keeps B fields when C arrives before the answer is rebuilt', async () => {
    const s = await running(); stop('origin');
    let current = 'origin', changed = false, gap = false;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      const at = current;
      if (command === 'next') { process.nextTick(() => { current = 'A'; stop('A', 'step'); }); return { success: true }; }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame(at, at === 'origin' ? 1 : at === 'A' ? 11 : at === 'B' ? 50 : 70)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 100, expensive: false }] } };
      if (command === 'variables') { if (!changed) { changed = true; current = 'B'; stop('B'); } return { success: true, body: { variables: [{ name: 'who', value: at, variablesReference: 0 }] } }; }
      return { success: true };
    });
    const session = core.sessionManager.getSession(s)!; let record = session.stopRecord;
    Object.defineProperty(session, 'stopRecord', { configurable: true, get() {
      const stack = new Error().stack ?? '';
      if (!gap && current === 'B' && stack.includes('pinBroken') && stack.includes('readPinnedStop') && !stack.includes('readUnder')) {
        gap = true; queueMicrotask(() => { current = 'C'; stop('C', 'exception'); });
      }
      return record;
    }, set(value) { record = value; } });
    const a = await call('step_over', { sessionId: s });
    expect(gap).toBe(true); expect(a.stopReason).toBe('breakpoint'); expect(a.location.line).toBe(50);
  });

  it('M19 replacement reaches the snapshot and its locals timeout under B alone', async () => {
    const s = await running(); stop('A');
    let reads = 0;
    vi.spyOn(ctx(), 'getStackTraceDetailed').mockImplementation(async () => {
      reads++;
      if (reads === 1) stop('B', 'exception');
      return { frames: [{ id: 1, name: reads === 1 ? 'A' : 'B', file: '/w/app.py', line: reads === 1 ? 11 : 50, column: 0 }], threadId: 1, totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false };
    });
    const locals = vi.spyOn(ctx(), 'extractLocalsFromResolved').mockImplementation(() => new Promise(() => {}));
    let answer: Awaited<ReturnType<typeof readPinnedStop>> | undefined;
    const pending = readPinnedStop(ctx(), s, 'review', { pin: pinStop(core.sessionManager.getSession(s)!) }).then(value => { answer = value; });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answer, 'the reachable locals timeout settles the accepted B snapshot').toBeDefined();
    await pending;
    const a = answer!;
    expect(reads).toBe(2);
    expect(locals).toHaveBeenCalledTimes(1);
    expect(a.status).toBe('pinned');
    if (a.status !== 'pinned') throw new Error('Expected the accepted B read');
    expect(a.landing.location?.line).toBe(50);
    expect(a.snapshot?.exception?.type).toBe('B');
    expect(a.snapshot?.note).toMatch(/locals read exceeded/);
  });

  it('M14 the origin reader rejects a replacement before using the old frames for provenance', async () => {
    const s = await running(); stop('A');
    vi.spyOn(ctx(), 'getStackTraceDetailed').mockImplementation(async () => {
      stop('B', 'exception');
      return { frames: [{ id: 1, name: 'A', file: '/w/app.py', line: 11, column: 0 }], totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false };
    });
    const execution = (core.sessionManager as unknown as { execution: { readStepOrigin: (session: unknown, id: string, thread: number) => Promise<unknown> } }).execution;
    expect(await execution.readStepOrigin(core.sessionManager.getSession(s), s, 1)).toBeUndefined();
  });

  it('an exhausted re-read window does not start another read or claim it did', async () => {
    const s = await running(); stop('A');
    const stack = vi.spyOn(ctx(), 'getStackTraceDetailed').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 36_000));
      stop('B', 'exception');
      return { frames: [{ id: 1, name: 'A', file: '/w/app.py', line: 11, column: 0 }], totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false };
    });
    const pending = readPinnedStop(ctx(), s, 'window');
    await vi.advanceTimersByTimeAsync(36_020); const answer = await pending;
    expect(stack).toHaveBeenCalledTimes(1);
    expect(answer.status).toBe('changed');
    if (answer.status !== 'changed') throw new Error('Expected an omitted re-read');
    expect(answer.note).toMatch(/stop changed.*was not read again.*35000 ms window/i);
  });

  it('M20 a replacement during the settle cannot borrow the pinned pause thread disclosure', async () => {
    const s = await running(); stop('A', 'pause', 3);
    vi.spyOn(ctx(), 'getStackTraceDetailed').mockImplementation(async () => {
      deps.mockProxyManager.simulateExited(0);
      return { frames: [{ id: 1, name: 'B', file: '/w/app.py', line: 50, column: 0 }], threadId: 3, totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false };
    });
    const schedule = globalThis.setTimeout;
    let changed = false;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
      const atSettle = !changed && (new Error().stack ?? '').includes('describeStopLocation');
      if (atSettle) changed = true;
      return schedule(atSettle ? (() => { stop('B', 'exception', 2); (callback as () => void)(); }) : callback, ms, ...args);
    });
    const pending = readPinnedStop(ctx(), s, 'review');
    await vi.advanceTimersByTimeAsync(2000); const a = await pending;
    expect(changed).toBe(true);
    expect(a.status).toBe('pinned');
    if (a.status === 'pinned') {
      expect(a.landing.location?.line).toBe(50);
      expect(a.pin.stop?.threadId).toBe(2);
      expect(a.landing.threadId).toBe(3);
    }
  });

  it('M22 stale exceptionInfo cannot mutate the historical stop emitted by get_stack_trace', async () => {
    const s = await running(), p = deps.mockProxyManager;
    p.emit('adapter-capabilities', { supportsExceptionInfoRequest: true });
    let exception!: (value: unknown) => void, stack!: (value: unknown) => void;
    p.setDapRequestHandler(async command => {
      if (command === 'exceptionInfo') return new Promise(resolve => { exception = resolve; });
      if (command === 'stackTrace') return new Promise(resolve => { stack = resolve; });
      return { success: true };
    });
    stop('A', 'exception'); await vi.advanceTimersByTimeAsync(1); expect(exception).toBeDefined();
    const original = core.sessionManager.getSession(s)!.stopRecord!;
    const pending = call('get_stack_trace', { sessionId: s }); await vi.advanceTimersByTimeAsync(1); expect(stack).toBeDefined();
    stop('B'); await core.sessionManager.continue(s);
    exception({ success: true, body: { exceptionId: 'BException', breakMode: 'always', description: 'B details' } });
    await vi.advanceTimersByTimeAsync(1);
    stack({ success: true, body: { stackFrames: [frame('A', 11)] } });
    const a = await pending;
    expect(a.stackFrames).toEqual([]);
    expect(original.info.exceptionInfo).toBeUndefined();
  });
});
