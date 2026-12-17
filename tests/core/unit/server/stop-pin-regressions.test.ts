/** Regression probes from the two reviews of #1362's stop-record stage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DartAdapterPolicy, DebugLanguage, MockAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { createMockDependencies, overridePolicy } from '../session/session-manager-test-utils.js';
import { type OperationsContext } from '../../../../src/session/operations-context.js';
import { pinStop } from '../../../../src/session/stop-record.js';
import { composeStopSnapshot } from '../../../../src/session/inspection/stop-snapshot.js';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';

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

  it('discards the pinned runtime stack when a sibling unwind observes a replacement stop', async () => {
    policy({ isInternalFrame: item => item.name === 'runtime' });
    const s = await running(); stop('A', 'pause');
    const pin = pinStop(core.sessionManager.getSession(s)!);
    const requests: string[] = [];
    deps.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'threads') {
        requests.push('threads');
        return { success: true, body: { threads: [{ id: 1, name: 'runtime' }, { id: 3, name: 'worker' }] } };
      }
      if (command === 'stackTrace') {
        requests.push(`stackTrace:${args?.threadId}`);
        if (args?.threadId === 3) {
          stop('B', 'exception', 2);
          return { success: true, body: { stackFrames: [frame('worker', 50)] } };
        }
        return { success: true, body: { stackFrames: [frame('runtime', 11)] } };
      }
      return { success: true };
    });
    const answer = await core.sessionManager.getStackTraceDetailed(s, undefined, false, { ensureStackReady: true, pin });
    expect(requests).toEqual(['stackTrace:1', 'threads', 'stackTrace:3']);
    expect(answer.frames).toEqual([]);
    expect(answer.note).toBeUndefined();
    expect(deps.mockProxyManager.getCurrentThreadId()).toBe(2);
  });

  it('does not poll or scan after the initial stack read loses its pin', async () => {
    const s = await running(); stop('A', 'pause');
    const pin = pinStop(core.sessionManager.getSession(s)!);
    const requests: string[] = [];
    deps.mockProxyManager.setDapRequestHandler(async command => {
      requests.push(command);
      if (command === 'stackTrace') {
        stop('B', 'breakpoint', 2);
        return { success: true, body: { stackFrames: [] } };
      }
      return { success: true, body: { threads: [] } };
    });
    const pending = core.sessionManager.getStackTraceDetailed(s, undefined, false, { ensureStackReady: true, pin });
    await vi.advanceTimersByTimeAsync(4000);
    const answer = await pending;
    expect(requests).toEqual(['stackTrace']);
    expect(answer.frames).toEqual([]);
  });

  it('returns a pending step without landing or hint when locals reading resumes the program', async () => {
    policy({ describeStepInFilter: () => 'Run hint.' });
    const s = await running(); stop('origin');
    let stepped = false, resumed = false;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stepIn') { stepped = true; process.nextTick(() => stop('A', 'step')); return { success: true }; }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 11 : 1)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') {
        resumed = true;
        await core.sessionManager.continue(s);
        return { success: true, body: { variables: [{ name: 'x', value: '1', variablesReference: 0 }] } };
      }
      return { success: true };
    });
    const answer = await call('step_into', { sessionId: s });
    expect(resumed).toBe(true);
    expect(answer.state).toBe(SessionState.RUNNING);
    expect(answer.pending).toBe(true);
    expect(answer.location).toBeUndefined();
    expect(answer.snapshot).toBeUndefined();
    expect(answer.note ?? '').not.toContain('Run hint.');
    expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeUndefined();
    expect(core.sessionManager.getSession(s)!.run.deliveredStepFilterHints?.has('Run hint.')).not.toBe(true);
  });

  it('returns a pending step when the snapshot re-read resumes the program', async () => {
    policy({ describeStepInFilter: () => 'Run hint.' });
    const s = await running(); stop('origin');
    let stepped = false, localsReads = 0;
    const landings: number[] = [];
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stepIn') { stepped = true; process.nextTick(() => stop('A', 'step')); return { success: true }; }
      if (command === 'stackTrace') {
        const line = !stepped ? 1 : localsReads === 0 ? 11 : 50;
        if (stepped) landings.push(line);
        return { success: true, body: { stackFrames: [frame('main', line)] } };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') {
        if (++localsReads === 1) stop('B', 'step');
        else await core.sessionManager.continue(s);
        return { success: true, body: { variables: [{ name: 'x', value: '1', variablesReference: 0 }] } };
      }
      return { success: true };
    });
    const answer = await call('step_into', { sessionId: s });
    expect(landings).toEqual([11, 50]);
    expect(localsReads).toBe(2);
    expect(answer.state).toBe(SessionState.RUNNING);
    expect(answer.pending).toBe(true);
    expect(answer.message).toBe('The program resumed while this answer was being read.');
    expect(answer.location).toBeUndefined();
    expect(answer.snapshot).toBeUndefined();
    expect(answer.note ?? '').not.toContain('Run hint.');
    expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeUndefined();
    expect(core.sessionManager.getSession(s)!.run.deliveredStepFilterHints?.has('Run hint.')).not.toBe(true);
  });

  it('returns a pending step when a retried landing resumes during a snapshot that exhausts the window', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const s = await running(); stop('origin');
    let stepped = false, landingReads = 0, resumedAt = 0, firstReadAt = 0;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'next') { stepped = true; process.nextTick(() => stop('A', 'step')); return { success: true }; }
      if (command === 'stackTrace') {
        if (!stepped) return { success: true, body: { stackFrames: [frame('main', 1)] } };
        const read = ++landingReads;
        if (read === 1) firstReadAt = performance.now();
        // Both requests finish inside their adapter caps. Together they leave
        // less than the normal 2s locals cap in the 35s re-read window.
        await new Promise<void>(resolve => setTimeout(resolve, read === 1 ? 29_500 : 4_900));
        if (read === 1) stop('B', 'step');
        return { success: true, body: { stackFrames: [frame('main', read === 1 ? 11 : 50)] } };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') {
        await core.sessionManager.continue(s);
        resumedAt = performance.now();
        // A real in-flight adapter read: it ignores its timeout, so the
        // snapshot's parent deadline, rather than this response, settles it.
        return new Promise(() => {});
      }
      return { success: true };
    });
    let answer: Payload | undefined;
    const pending = call('step_over', { sessionId: s }).then(value => { answer = value; });
    await vi.advanceTimersByTimeAsync(34_800);
    expect(landingReads).toBe(2);
    expect(resumedAt - firstReadAt).toBeGreaterThanOrEqual(34_400);
    expect(resumedAt - firstReadAt).toBeLessThan(35_000);
    expect(core.sessionManager.getSession(s)!.state).toBe(SessionState.RUNNING);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(answer?.state).toBe(SessionState.RUNNING);
    expect(answer?.pending).toBe(true);
    expect(answer?.message).toBe('The program resumed while this answer was being read.');
    expect(answer?.location).toBeUndefined();
    expect(answer?.snapshot).toBeUndefined();
    expect(answer?.note).toBeUndefined();
    expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeUndefined();
  });

  it('reports the program ended when the first step snapshot outlives it', async () => {
    const s = await running(); stop('origin');
    let stepped = false, localsReads = 0;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stepIn') { stepped = true; process.nextTick(() => stop('A', 'step')); return { success: true }; }
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', stepped ? 11 : 1)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') {
        localsReads++;
        deps.mockProxyManager.simulateExited(17);
        return { success: true, body: { variables: [{ name: 'x', value: '1', variablesReference: 0 }] } };
      }
      return { success: true };
    });
    const answer = await call('step_into', { sessionId: s });
    expect(stepped).toBe(true);
    expect(localsReads).toBe(1);
    expect(answer.state).toBe(SessionState.STOPPED);
    expect(answer.message).toContain('the session ended before the stack could be read');
    expect(answer.exitCode).toBe(17);
    expect(answer.pending).toBeUndefined();
    expect(answer.location).toBeUndefined();
    expect(answer.snapshot).toBeUndefined();
    expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeUndefined();
  });

  it('reports the program ended when the step snapshot re-read outlives it', async () => {
    const s = await running(); stop('origin');
    let stepped = false, localsReads = 0;
    const landings: number[] = [];
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stepIn') { stepped = true; process.nextTick(() => stop('A', 'step')); return { success: true }; }
      if (command === 'stackTrace') {
        const line = !stepped ? 1 : localsReads === 0 ? 11 : 50;
        if (stepped) landings.push(line);
        return { success: true, body: { stackFrames: [frame('main', line)] } };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') {
        if (++localsReads === 1) stop('B', 'step');
        else deps.mockProxyManager.simulateExited(23);
        return { success: true, body: { variables: [{ name: 'x', value: '1', variablesReference: 0 }] } };
      }
      return { success: true };
    });
    const answer = await call('step_into', { sessionId: s });
    expect(landings).toEqual([11, 50]);
    expect(localsReads).toBe(2);
    expect(answer.state).toBe(SessionState.STOPPED);
    expect(answer.message).toContain('the session ended before the stack could be read');
    expect(answer.exitCode).toBe(23);
    expect(answer.pending).toBeUndefined();
    expect(answer.location).toBeUndefined();
    expect(answer.snapshot).toBeUndefined();
    expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeUndefined();
  });

  it('reports the program ended when a retried landing snapshot exhausts the window after exit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const s = await running(); stop('origin');
    let stepped = false, landingReads = 0, exitedAt = 0, firstReadAt = 0;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'next') { stepped = true; process.nextTick(() => stop('A', 'step')); return { success: true }; }
      if (command === 'stackTrace') {
        if (!stepped) return { success: true, body: { stackFrames: [frame('main', 1)] } };
        const read = ++landingReads;
        if (read === 1) firstReadAt = performance.now();
        await new Promise<void>(resolve => setTimeout(resolve, read === 1 ? 29_500 : 4_900));
        if (read === 1) stop('B', 'step');
        return { success: true, body: { stackFrames: [frame('main', read === 1 ? 11 : 50)] } };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') {
        deps.mockProxyManager.simulateExited(29);
        exitedAt = performance.now();
        // Keep the real locals request pending until the re-read expires:
        // ended must win over both resumed and budget-expiry wording.
        return new Promise(() => {});
      }
      return { success: true };
    });
    let answer: Payload | undefined;
    const pending = call('step_over', { sessionId: s }).then(value => { answer = value; });
    await vi.advanceTimersByTimeAsync(34_800);
    expect(landingReads).toBe(2);
    expect(exitedAt - firstReadAt).toBeGreaterThanOrEqual(34_400);
    expect(exitedAt - firstReadAt).toBeLessThan(35_000);
    expect(core.sessionManager.getSession(s)!.state).toBe(SessionState.STOPPED);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(answer?.state).toBe(SessionState.STOPPED);
    expect(answer?.message).toContain('the session ended before the stack could be read');
    expect(answer?.exitCode).toBe(29);
    expect(answer?.pending).toBeUndefined();
    expect(answer?.location).toBeUndefined();
    expect(answer?.snapshot).toBeUndefined();
    expect(answer?.note).toBeUndefined();
    expect(core.sessionManager.getSession(s)!.snapshotDiffBase).toBeUndefined();
  });

  it('discards a timed out snapshot after its stop is replaced', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const s = await running(); stop('A', 'exception');
    const pin = pinStop(core.sessionManager.getSession(s)!);
    let localsReads = 0;
    deps.mockProxyManager.setDapRequestHandler(async command => {
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('A', 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      if (command === 'variables') {
        localsReads++;
        stop('B', 'breakpoint', 2);
        return new Promise(() => {});
      }
      return { success: true };
    });
    const stack = await core.sessionManager.getStackTraceDetailed(s, undefined, false, { pin });
    const pending = composeStopSnapshot(ctx(), s, stack, 'snapshot-timeout-replacement', { pin });
    await vi.advanceTimersByTimeAsync(2100);
    expect(localsReads).toBe(1);
    expect(core.sessionManager.getSession(s)!.lastStop?.description).toBe('B');
    expect(await pending).toBeUndefined();
  });

  it('does not request scopes from a caller frame after the stop is replaced', async () => {
    const s = await running(); stop('A');
    const pin = pinStop(core.sessionManager.getSession(s)!);
    const frames: number[] = [];
    deps.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [
        frame('main', 11), { ...frame('caller', 5), id: 2 }
      ] } };
      if (command === 'scopes') {
        frames.push(args?.frameId as number);
        if (args?.frameId === 1) stop('B', 'exception');
        return { success: true, body: { scopes: [{ name: 'Locals', variablesReference: 101, expensive: false }] } };
      }
      return { success: true };
    });
    const stack = await core.sessionManager.getStackTraceDetailed(s, undefined, false, { pin });
    expect(stack.frames.map(item => item.id)).toEqual([1, 2]);
    const snapshot = await composeStopSnapshot(ctx(), s, stack, 'frame-scope-replacement', { pin });
    expect(frames).toEqual([1]);
    expect(snapshot).toBeUndefined();
  });

  it('does not request variables from a second scope after the stop is replaced', async () => {
    const s = await running(); stop('A');
    const pin = pinStop(core.sessionManager.getSession(s)!);
    const references: number[] = [];
    deps.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'stackTrace') return { success: true, body: { stackFrames: [frame('main', 11)] } };
      if (command === 'scopes') return { success: true, body: { scopes: [
        { name: 'Locals', variablesReference: 101, expensive: false },
        { name: 'Closure', variablesReference: 102, expensive: false }
      ] } };
      if (command === 'variables') {
        references.push(args?.variablesReference as number);
        if (args?.variablesReference === 101) stop('B', 'exception');
        return { success: true, body: { variables: [{ name: 'x', value: '1', variablesReference: 0 }] } };
      }
      return { success: true };
    });
    const stack = await core.sessionManager.getStackTraceDetailed(s, undefined, false, { pin });
    const snapshot = await composeStopSnapshot(ctx(), s, stack, 'scope-replacement', { pin });
    expect(references).toEqual([101]);
    expect(snapshot).toBeUndefined();
  });

  it('omits the last stop from a stack answer after the replacement resumes', async () => {
    const s = await running(); stop('A');
    const requests: string[] = [];
    deps.mockProxyManager.setDapRequestHandler(async command => {
      requests.push(command);
      if (command === 'stackTrace') {
        stop('B', 'exception');
        await core.sessionManager.continue(s);
        return { success: true, body: { stackFrames: [frame('B', 50)] } };
      }
      return { success: true };
    });
    const answer = await call('get_stack_trace', { sessionId: s });
    expect(requests).toEqual(['stackTrace', 'continue']);
    expect(core.sessionManager.getSession(s)?.lastStop?.description).toBe('B');
    expect(core.sessionManager.getSession(s)?.state).toBe(SessionState.RUNNING);
    expect(answer.stackFrames).toEqual([]);
    expect(answer.lastStop).toBeUndefined();
    expect(answer.stopReason).toBeUndefined();
    expect(answer.note).toBe(ErrorMessages.stopChangedWhileRead());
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
    expect(a?.note ?? a?.data?.note).toMatch(/stop changed.*re-read did not complete.*35000 ms window/i);
    await vi.advanceTimersByTimeAsync(35_000); await pending;
  });

});
