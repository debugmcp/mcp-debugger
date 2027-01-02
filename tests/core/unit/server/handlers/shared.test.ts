/**
 * Helpers shared by more than one tool handler.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildNoDebugTargetError, JsDebugAdapterPolicy, SessionState, Variable } from '@debugmcp/shared';
import {
  appendNote,
  attachRequestFromArgs,
  describeStaleBuild,
  formatNoDebugTargetError,
  hoistProgramEnd,
  redactionSummary,
  variablePayloadExtras,
  successWarning
} from '../../../../../src/server/handlers/shared.js';
import type { ToolArguments } from '../../../../../src/server/tool-arguments.js';
import { createMockToolContext } from '../server-test-helpers.js';

// DebugMcpServer builds its dependencies in the constructor; mock the container
// so createMockToolContext() never opens a real logger transport or session dir.
vi.mock('../../../../../src/container/dependencies.js');
vi.mock('../../../../../src/session/session-manager.js');

function variable(name: string, overrides: Partial<Variable> = {}): Variable {
  return { name, value: '1', type: 'int', expandable: false, ...overrides };
}

describe('variablePayloadExtras', () => {
  it('returns nothing when there is no filter, no redaction and no truncation', () => {
    expect(variablePayloadExtras([variable('x')], undefined, undefined)).toEqual({});
  });

  it('emits notFound: [] for a filter that matched everything', () => {
    const extras = variablePayloadExtras([variable('x')], ['x'], undefined);

    expect(extras.notFound).toEqual([]);
    expect('notFound' in extras).toBe(true);
  });

  it('emits notFound: [] for an EMPTY filter — [] is truthy, so the key must still appear', () => {
    const extras = variablePayloadExtras([variable('x')], [], undefined);

    expect('notFound' in extras).toBe(true);
    expect(extras.notFound).toEqual([]);
  });
  it('lists only the names that were not returned', () => {
    const extras = variablePayloadExtras([variable('x')], ['x', 'missing'], undefined);
    expect(extras.notFound).toEqual(['missing']);
  });

  it('keys notFound, redaction and truncation in that order', () => {
    const extras = variablePayloadExtras(
      [variable('secret', { redacted: true })],
      ['secret', 'gone'],
      { omittedCount: 2, valueTruncatedCount: 1 }
    );

    expect(Object.keys(extras)).toEqual(['notFound', 'redaction', 'truncation']);
    expect(extras.redaction?.masked).toBe(1);
    expect(extras.truncation?.omittedCount).toBe(2);
    expect(typeof extras.truncation?.notice).toBe('string');
    expect(extras.truncation?.notice.length).toBeGreaterThan(0);
  });
});

describe('redactionSummary', () => {
  it('is absent when nothing was masked', () => {
    expect(redactionSummary([{ redacted: false }, {}])).toBeUndefined();
  });

  it('counts the masked entries', () => {
    expect(redactionSummary([{ redacted: true }, {}, { redacted: true }])?.masked).toBe(2);
  });
});

describe('successWarning', () => {
  it('reports the data warning of a successful attach', () => {
    expect(successWarning({ success: true, data: { warning: 'dropped foo' } })).toBe('dropped foo');
  });

  it('stays silent on failure, and when there is no data or no warning', () => {
    expect(successWarning({ success: false, data: { warning: 'dropped foo' } })).toBeUndefined();
    expect(successWarning({ success: true })).toBeUndefined();
    expect(successWarning({ success: true, data: {} })).toBeUndefined();
  });
});

describe('describeStaleBuild (issues #938/#950)', () => {
  let ctx: any;
  const evidence = {
    sourceFile: '/app/src/a.ts',
    sourceMtimeMs: Date.UTC(2026, 9, 16, 23, 9, 0),
    generatedFile: '/app/dist/a.js',
    generatedMtimeMs: Date.UTC(2026, 9, 16, 23, 4, 0),
    linkedBy: 'sourceMap',
    mapFile: '/app/dist/a.js.map'
  };
  /** What the adapter's transform handed the engine for the current launch. */
  const launched = { program: '/app/dist/main.js', launchConfig: { program: '/app/dist/main.js' } };

  beforeEach(() => {
    ctx = createMockToolContext();
    ctx.buildStaleness = { check: vi.fn().mockResolvedValue(evidence) };
    ctx.sessionManager.getSession.mockReturnValue({ id: 's1', run: { transformedLaunch: launched } });
    ctx.sessionManager.getSessionPolicy.mockReturnValue(JsDebugAdapterPolicy);
  });

  it('names both files and their mtimes in a hedged sentence when the build is older than the source', async () => {
    const sentence = await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint');

    expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', JsDebugAdapterPolicy, launched);
    expect(sentence).toMatch(/may be stale/);
    expect(sentence).toContain('/app/dist/a.js');
    expect(sentence).toContain('/app/src/a.ts');
    expect(sentence).toContain('2026-10-16T23:04');
    expect(sentence).toContain('2026-10-16T23:09');
  });

  it('says nothing when the checker finds nothing', async () => {
    ctx.buildStaleness.check.mockResolvedValue(undefined);

    expect(await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint')).toBeUndefined();
  });

  it('leaves a policy without the hook to the checker, which answers nothing: the handler knows no language', async () => {
    ctx.sessionManager.getSessionPolicy.mockReturnValue({});
    ctx.buildStaleness.check.mockResolvedValue(undefined);

    expect(await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint')).toBeUndefined();
    expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', {}, launched);
  });

  it('asks nothing for an attach whose target is not on this host: the host file is not the debuggee\'s source', async () => {
    ctx.sessionManager.getSession.mockReturnValue({ id: 's1', run: { attachMode: true, attachLocality: 'remote' } });

    expect(await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint')).toBeUndefined();
    expect(ctx.buildStaleness.check).not.toHaveBeenCalled();
  });

  it('hands the transformed launch to the checker whatever the program is: how the sources run is the policy\'s word, not the core\'s (issue #950)', async () => {
    const tsx = { program: '/app/src/main.ts', launchConfig: { program: '/app/src/main.ts' } };
    ctx.sessionManager.getSession.mockReturnValue({ id: 's1', run: { transformedLaunch: tsx } });

    await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint');

    expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', JsDebugAdapterPolicy, tsx);
  });

  it('hands no launch before one exists', async () => {
    ctx.sessionManager.getSession.mockReturnValue({ run: {}, id: 's1' });

    await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint');

    expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', JsDebugAdapterPolicy, undefined);
  });

  it('hands no launch on an attach session: the attached process is not the one launched before', async () => {
    ctx.sessionManager.getSession.mockReturnValue({
      id: 's1', run: { attachMode: true, attachLocality: 'pid', transformedLaunch: launched }
    });

    expect(await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint')).toMatch(/may be stale/);
    expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', JsDebugAdapterPolicy, undefined);
  });

  it('asks nothing for an unknown session', async () => {
    ctx.sessionManager.getSession.mockReturnValue(undefined);

    expect(await describeStaleBuild(ctx, 'nope', '/app/src/a.ts', 'breakpoint')).toBeUndefined();
    expect(ctx.buildStaleness.check).not.toHaveBeenCalled();
  });

  it('swallows a checker failure and logs it under the caller label', async () => {
    ctx.buildStaleness.check.mockRejectedValue(new Error('disk on fire'));

    expect(await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'step result')).toBeUndefined();
    expect(ctx.logger.debug).toHaveBeenCalledWith(
      'Could not check build staleness for step result',
      expect.objectContaining({ file: '/app/src/a.ts' })
    );
  });

  it('swallows a policy lookup failure', async () => {
    ctx.sessionManager.getSessionPolicy.mockImplementation(() => { throw new Error('no such session'); });

    expect(await describeStaleBuild(ctx, 's1', '/app/src/a.ts', 'breakpoint')).toBeUndefined();
  });
});

describe('appendNote', () => {
  it('space-joins onto an existing note, sets an absent one, and leaves the response alone for nothing', () => {
    const withNote: Record<string, unknown> = { note: 'existing' };
    appendNote(withNote, 'more');
    expect(withNote.note).toBe('existing more');

    const without: Record<string, unknown> = {};
    appendNote(without, 'first');
    expect(without.note).toBe('first');

    const untouched: Record<string, unknown> = { note: 'existing' };
    appendNote(untouched, undefined);
    expect(untouched).toEqual({ note: 'existing' });
    const empty: Record<string, unknown> = {};
    appendNote(empty, undefined);
    expect('note' in empty).toBe(false);
  });
});

describe('targetSourceFor().lineContext', () => {
  let ctx: any;

  beforeEach(() => {
    ctx = createMockToolContext();
  });

  it('returns the line content and its surroundings', async () => {
    const getLineContext = vi.fn().mockResolvedValue({
      lineContent: 'x = 1',
      surrounding: [{ line: 1, content: 'x = 1' }],
      extraFieldTheHandlerIgnores: true
    });
    ctx.lineReader = { getLineContext };

    const context = (await ctx.targetSourceFor('s').lineContext('/app/main.py', 1, 'breakpoint')).context;

    expect(getLineContext).toHaveBeenCalledWith('/app/main.py', 1, { contextLines: 2 });
    expect(context).toEqual({ lineContent: 'x = 1', surrounding: [{ line: 1, content: 'x = 1' }] });
  });

  it('reports no context when the reader returns nothing', async () => {
    ctx.lineReader = { getLineContext: vi.fn().mockResolvedValue(null) };

    expect((await ctx.targetSourceFor('s').lineContext('/app/main.py', 1, 'breakpoint')).context).toBeUndefined();
    expect(ctx.logger.debug).not.toHaveBeenCalled();
  });

  it('swallows a reader failure and logs it under the caller label', async () => {
    const failure = new Error('unreadable');
    ctx.lineReader = { getLineContext: vi.fn().mockRejectedValue(failure) };

    expect((await ctx.targetSourceFor('s').lineContext('/app/main.py', 7, 'step result')).context).toBeUndefined();
    expect(ctx.logger.debug).toHaveBeenCalledWith(
      'Could not get line context for step result',
      { file: '/app/main.py', line: 7, error: failure }
    );
  });
});

describe('attachRequestFromArgs (issue #905)', () => {
  it('spells every AttachRequest key, forwarded as given, with breakOnExceptions validated', () => {
    const args: ToolArguments = {
      port: 5009, host: '10.0.0.5', processId: 4242, timeout: 7000, verifyTimeout: 12000,
      sourcePaths: ['/src'], stopOnEntry: false, justMyCode: false, breakOnExceptions: 'uncaught',
      adapterConfig: { pathMappings: [] }
    };

    expect(attachRequestFromArgs(args)).toEqual({ ...args });
  });

  it('defaults nothing: an absent host or timeout stays absent for the adapter to decide', () => {
    const request = attachRequestFromArgs({ port: 5009 });

    expect(Object.keys(request).sort()).toEqual([
      'adapterConfig', 'breakOnExceptions', 'host', 'justMyCode', 'port', 'processId',
      'sourcePaths', 'stopOnEntry', 'timeout', 'verifyTimeout'
    ]);
    expect(request.host).toBeUndefined();
    expect(request.timeout).toBeUndefined();
    expect(request.breakOnExceptions).toBeUndefined();
  });

  it('refuses an invalid breakOnExceptions', () => {
    expect(() => attachRequestFromArgs({ port: 5009, breakOnExceptions: 'sometimes' })).toThrow(/breakOnExceptions/);
  });
});

describe('a child session reads the run of its tree (issue #1214)', () => {
  let ctx: any;
  const runner = { program: '/app/node_modules/vitest/vitest.mjs', launchConfig: { program: '/app/node_modules/vitest/vitest.mjs' } };

  const sessions = (root: Record<string, unknown>): void => {
    const rows: Record<string, Record<string, unknown>> = {
      root: { id: 'root', ...root },
      // Adoption gives a child the run record of its root.
      child: { id: 'child', parentSessionId: 'root', run: root.run }
    };
    ctx.sessionManager.getSession.mockImplementation((sessionId: string) => rows[sessionId]);
  };

  beforeEach(() => {
    ctx = createMockToolContext();
    ctx.buildStaleness = { check: vi.fn().mockResolvedValue(undefined) };
    ctx.sessionManager.getSessionPolicy.mockReturnValue(JsDebugAdapterPolicy);
  });

  it("hands the stale-build check the launch of the child's root: a worker of a runner is not a session that has launched nothing", async () => {
    sessions({ run: { transformedLaunch: runner } });

    await describeStaleBuild(ctx, 'child', '/app/src/a.ts', 'stop');

    expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', JsDebugAdapterPolicy, runner);
  });

  it('says nothing for a child of an attach whose target is not on this host, as for the attach itself', async () => {
    ctx.buildStaleness.check.mockResolvedValue({ generated: '/app/dist/a.js' });
    sessions({ run: { attachMode: true, attachLocality: 'remote' } });

    expect(await describeStaleBuild(ctx, 'child', '/app/src/a.ts', 'stop')).toBeUndefined();
    expect(ctx.buildStaleness.check).not.toHaveBeenCalled();
  });

  it('reads no launch for a child of a local attach', async () => {
    sessions({ run: { attachMode: true, attachLocality: 'pid', transformedLaunch: runner } });

    await describeStaleBuild(ctx, 'child', '/app/src/a.ts', 'stop');

    expect(ctx.buildStaleness.check).toHaveBeenCalledWith('/app/src/a.ts', JsDebugAdapterPolicy, undefined);
  });
});

describe('hoistProgramEnd (issue #1254)', () => {
  it('hoists exitCode (0 included), non-empty unhitBreakpoints, and non-empty outputTail, stripping outputTail from embedded data without mutating input', () => {
    const unhitBreakpoints = [{ file: '/app/main.py', line: 9, verified: true }];
    const outputTail = ['No module named pytest'];
    const data = { exitCode: 1, unhitBreakpoints, outputTail, stopOnEntrySuccessful: false };
    const response: Record<string, unknown> = { success: true, state: 'stopped', data };

    hoistProgramEnd(response, data);

    expect(response).toEqual({
      success: true,
      state: 'stopped',
      exitCode: 1,
      unhitBreakpoints,
      outputTail,
      data: { exitCode: 1, unhitBreakpoints, stopOnEntrySuccessful: false }
    });
    // Session-layer data object is never mutated.
    expect(data.outputTail).toEqual(outputTail);

    const cleanExit: Record<string, unknown> = { success: true, state: 'stopped' };
    hoistProgramEnd(cleanExit, { exitCode: 0, unhitBreakpoints: [], outputTail: [] });
    expect(cleanExit).toEqual({ success: true, state: 'stopped', exitCode: 0 });
  });

  it('leaves the response untouched when data is absent or carries no end fields', () => {
    const response: Record<string, unknown> = { success: true, state: 'running' };
    hoistProgramEnd(response, undefined);
    hoistProgramEnd(response, {});
    expect(response).toEqual({ success: true, state: 'running' });
  });
});

describe('formatNoDebugTargetError (#1474)', () => {
  it('tailors ended-target wording for launch vs attach and pending vs terminal state without recommending wait_for_stop', () => {
    const raw = buildNoDebugTargetError('continue', 'ended');
    const makeCtx = (attached: boolean, state: SessionState) => {
      const ctx = createMockToolContext();
      vi.mocked(ctx.sessionManager.getSession).mockReturnValue({
        id: 'sess-1',
        state,
        run: attached ? { attachMode: true } : {}
      } as never);
      return ctx;
    };

    expect(formatNoDebugTargetError(makeCtx(false, SessionState.PAUSED), 'sess-1', raw, SessionState.PAUSED)).toBe(
      "Cannot deliver 'continue': the adopted debug target has ended or disconnected (no debug target available). " +
      "The session's end is still being recorded, so the state shown is the last one before the target ended. " +
      "Call restart_debugging to start a new run, or close_debug_session; list_debug_sessions shows the end once it is recorded."
    );
    expect(formatNoDebugTargetError(makeCtx(false, SessionState.STOPPED), 'sess-1', raw, SessionState.STOPPED)).toBe(
      "Cannot deliver 'continue': the adopted debug target has ended or disconnected (no debug target available). " +
      'Call restart_debugging to start a new run, or close_debug_session.'
    );
    expect(formatNoDebugTargetError(makeCtx(true, SessionState.PAUSED), 'sess-1', raw, SessionState.PAUSED)).toBe(
      "Cannot deliver 'continue': the adopted debug target has ended or disconnected (no debug target available). " +
      "The session's end is still being recorded, so the state shown is the last one before the target ended. " +
      'Re-attach to continue debugging.'
    );
    expect(formatNoDebugTargetError(makeCtx(true, SessionState.STOPPED), 'sess-1', raw, SessionState.STOPPED)).toBe(
      "Cannot deliver 'continue': the adopted debug target has ended or disconnected (no debug target available). " +
      'Re-attach to continue debugging.'
    );
  });
});
