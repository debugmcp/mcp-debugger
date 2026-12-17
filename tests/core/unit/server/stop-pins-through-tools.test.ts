/**
 * One answer, one stop, through the tools (tracking issue #1362, stage
 * "stop record"; issue #1348): the same probes as the session layer's, made
 * through the real dispatch over the real SessionManager (mock proxy), so the
 * handlers' own reads (the source line and the stale-build note, read from
 * the answer's location) and get_stack_trace, whose pin is the handler's, are
 * covered too. The engine reports a new stop from inside the stack read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DebugLanguage, SessionState } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { createMockDependencies } from '../session/session-manager-test-utils.js';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';
import type { ToolContext } from '../../../../src/server/tool-context.js';

vi.mock('../../../../src/container/dependencies.js');

type Handler = (request: unknown, callCtx?: unknown) => Promise<{ content: Array<{ text: string }> }>;

const FRAMES = {
  A: { id: 1, name: 'main', source: { path: '/w/app.py' }, line: 11, column: 0 },
  B: { id: 2, name: 'callee', source: { path: '/w/app.py' }, line: 50, column: 0 },
  C: { id: 3, name: 'other', source: { path: '/w/app.py' }, line: 70, column: 0 }
} as const;
const STOPS = {
  B: { threadId: 2, reason: 'exception', description: 'B: ValueError' },
  C: { threadId: 3, reason: 'breakpoint', description: 'C: hit' }
} as const;

describe('one answer, one stop, through the tools', () => {
  let core: DebugMcpServer;
  let dependencies: ReturnType<typeof createMockDependencies>;
  let callTool: Handler;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(dependencies as unknown as Dependencies);
    core = new DebugMcpServer();
    let handler: Handler | undefined;
    registerToolHandlers({
      setRequestHandler: (method: string, registered: Handler) => {
        if (method === 'tools/call') handler = registered;
      }
    } as never, core);
    callTool = handler!;
  });

  afterEach(async () => {
    await core?.sessionManager.closeAllSessions().catch(() => undefined);
    vi.useRealTimers();
    vi.clearAllMocks();
    dependencies.mockProxyManager.reset();
  });

  async function answer(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
    const raw = await callTool(
      { method: 'tools/call', params: { name, arguments: args } },
      { mcpReq: { signal: new AbortController().signal } }
    );
    return JSON.parse(raw.content[0].text) as Record<string, any>;
  }

  /** A session paused at A on thread 1; the engine reports each of `then` from inside one stack read. */
  async function pausedAtA(then: Array<'B' | 'C'>) {
    const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    const started = core.sessionManager.startDebugging(session.id, 'app.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect((await started).state).toBe(SessionState.RUNNING);
    const proxy = dependencies.mockProxyManager;
    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    await vi.advanceTimersByTimeAsync(20);
    let current: 'A' | 'B' | 'C' = 'A';
    const queue = [...then];
    proxy.setDapRequestHandler(async (command: string) => {
      if (command === 'stackTrace') {
        const at = current;
        const next = queue.shift();
        if (next) {
          current = next;
          const { threadId, reason, description } = STOPS[next];
          proxy.simulateStopped(threadId, reason, { reason, threadId, description });
        }
        return { success: true, body: { stackFrames: [FRAMES[at]] } };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });
    return session.id;
  }

  it('wait_for_stop: the hoisted location, its source line and lastStop are one stop\'s', async () => {
    const sessionId = await pausedAtA(['B']);
    const context = core as unknown as ToolContext;
    vi.spyOn(context.lineReader, 'getLineContext').mockResolvedValue({ lineContent: 'raise ValueError("B")', surrounding: [] });
    const evidence = { sourceFile: '/w/app.py', sourceMtimeMs: 2000, generatedFile: '/w/app.pyc', generatedMtimeMs: 1000, linkedBy: 'launch' as const };
    vi.spyOn(context.buildStaleness, 'check').mockResolvedValue(evidence);

    const response = await answer('wait_for_stop', { sessionId, timeout: 2000 });

    expect(response.state).toBe(SessionState.PAUSED);
    expect(response.location).toMatchObject({ line: 50 });
    expect(response.lastStop).toMatchObject({ reason: 'exception', threadId: 2 });
    expect(response.message).toBe('Paused (exception) at /w/app.py:50');
    expect(context.lineReader.getLineContext).toHaveBeenCalledWith('/w/app.py', 50, { contextLines: 2 });
    expect(response.context).toEqual({ lineContent: 'raise ValueError("B")', surrounding: [] });
    expect(response.note).toBe(ErrorMessages.staleGeneratedFile(evidence));
  });

  it('step_over: the hoisted location and stopReason are one stop\'s', async () => {
    const sessionId = await pausedAtA([]);
    const proxy = dependencies.mockProxyManager;
    let stepped = false;
    let current: 'A' | 'S' | 'B' = 'A';
    proxy.setDapRequestHandler(async (command: string) => {
      if (command === 'next') {
        stepped = true;
        process.nextTick(() => {
          current = 'S';
          proxy.simulateStopped(1, 'step', { reason: 'step', threadId: 1 });
        });
        return { success: true };
      }
      if (command === 'stackTrace') {
        const at = current;
        if (stepped && current === 'S') {
          current = 'B';
          proxy.simulateStopped(2, 'exception', { reason: 'exception', threadId: 2, description: 'B: ValueError' });
        }
        return { success: true, body: { stackFrames: [at === 'B' ? FRAMES.B : FRAMES.A] } };
      }
      if (command === 'scopes') return { success: true, body: { scopes: [] } };
      return { success: true };
    });

    const response = await answer('step_over', { sessionId });

    expect(response.success).toBe(true);
    expect(response.location).toMatchObject({ line: 50 });
    expect(response.stopReason).toBe('exception');
  });

  it('get_stack_trace: a stop that lands during the fetch is fetched again, and its reason is the frames\' stop\'s', async () => {
    const sessionId = await pausedAtA(['B']);

    const response = await answer('get_stack_trace', { sessionId });

    expect(response.success).toBe(true);
    expect(response.stackFrames?.[0]).toMatchObject({ line: 50 });
    expect(response.stopReason).toBe('exception');
    expect(response.lastStop).toMatchObject({ reason: 'exception', threadId: 2 });
  });

  it('get_stack_trace: a stop that changes again during the second fetch is answered with no frames, the current stop and the sentence', async () => {
    const sessionId = await pausedAtA(['B', 'C']);

    const response = await answer('get_stack_trace', { sessionId });

    expect(response.success).toBe(true);
    expect(response.stackFrames).toEqual([]);
    expect(response.stopReason).toBe('breakpoint');
    expect(response.lastStop).toMatchObject({ reason: 'breakpoint', threadId: 3 });
    expect(response.note).toBe(ErrorMessages.stopChangedWhileRead());
  });
});
