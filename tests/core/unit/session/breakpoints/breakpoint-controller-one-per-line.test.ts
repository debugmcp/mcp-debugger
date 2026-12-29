/**
 * Issue #1593:
 * 1. Engines whose breakpoint table keeps one source breakpoint per file and
 *    line (`oneSourceBreakpointPerLine: true`, CodeLLDB for C/C++ and Rust)
 *    refuse a second source breakpoint on the same file and line before
 *    mutating the store or sending anything on the wire, pre-launch and live.
 * 2. Anchor re-resolution (`reresolveAnchors`) handles moves that would land
 *    on a line another breakpoint already holds truthfully without silently
 *    dropping either breakpoint.
 * 3. General adapter-independent note when an engine answers one numeric
 *    `adapterId` for two stored breakpoints of the same session (`sendFile`
 *    and launch-time `breakpoints_synced`), surfaced on `set_breakpoint` and
 *    `list_breakpoints`.
 */
import { describe, it, expect, vi } from 'vitest';
import path from 'node:path';
import {
  CobolAdapterPolicy,
  CppAdapterPolicy,
  DebugLanguage,
  PythonAdapterPolicy,
  RustAdapterPolicy,
  SessionState,
  type AdapterPolicy,
  type Breakpoint,
  type FunctionBreakpoint
} from '@debugmcp/shared';
import { BreakpointController } from '../../../../../src/session/breakpoints/breakpoint-controller.js';
import { reresolveAnchors } from '../../../../../src/session/breakpoints/anchor-resolution.js';
import { reconcileSharedAdapterIds } from '../../../../../src/session/breakpoints/hit-verification.js';
import { connectionBehaviorOf } from '../../../../../src/session/connection-behavior.js';
import type { BreakpointContext } from '../../../../../src/session/operations-context.js';
import type { ManagedSession } from '../../../../../src/session/session-store.js';
import { DuplicateBreakpointOnLineError } from '../../../../../src/errors/debug-errors.js';
import { ErrorMessages } from '../../../../../src/utils/error-messages.js';
import { setBreakpointTool, listBreakpointsTool } from '../../../../../src/server/handlers/breakpoint-tools.js';
import type { ToolContext } from '../../../../../src/server/tool-context.js';
import { createMockLogger } from '../../../../test-utils/helpers/test-dependencies.js';

const onWindows = process.platform === 'win32';
const FILE_A = onWindows ? 'C:\\proj\\src\\loop.cpp' : '/proj/src/loop.cpp';
const FILE_A_ALT = onWindows ? 'C:/proj/src/loop.cpp' : '/proj/src/../src/loop.cpp';
const FILE_A_CASE = onWindows ? 'c:\\PROJ\\src\\loop.cpp' : '/proj/src/./loop.cpp';
const FILE_B = onWindows ? 'C:\\proj\\src\\other.cpp' : '/proj/src/other.cpp';

function makeHarness(opts: {
  policy?: Partial<AdapterPolicy>;
  language?: DebugLanguage;
  state?: SessionState;
  live?: boolean;
  sendDapRequest?: ReturnType<typeof vi.fn>;
}) {
  let nextId = 1;
  const sendDapRequest =
    opts.sendDapRequest ??
    vi.fn(async (_command: string, args?: { breakpoints?: Array<{ line?: number }> }) => ({
      body: {
        breakpoints: (args?.breakpoints ?? []).map((bp) => ({
          id: nextId++,
          verified: true,
          line: bp.line
        }))
      }
    }));

  const policy = (opts.policy ?? CppAdapterPolicy) as AdapterPolicy;
  const session = {
    id: 'sess-1593',
    name: 'test-1593',
    language: opts.language ?? DebugLanguage.CPP,
    state: opts.state ?? (opts.live ? SessionState.PAUSED : SessionState.CREATED),
    run: {},
    proxyManager: opts.live ? { isRunning: () => true, sendDapRequest } : undefined,
    breakpoints: new Map<string, Breakpoint>(),
    functionBreakpoints: new Map<string, FunctionBreakpoint>()
  } as unknown as ManagedSession;

  const ctx: BreakpointContext = {
    logger: createMockLogger(),
    getSession: vi.fn().mockReturnValue(session),
    selectPolicy: vi.fn().mockReturnValue(policy),
    selectStorePolicy: vi.fn().mockReturnValue(policy),
    clientBehaviorOf: (s) => connectionBehaviorOf(s, policy),
    onStateChange: vi.fn().mockReturnValue(() => undefined),
    logpointChecker: () => undefined
  };

  return {
    controller: new BreakpointController(ctx),
    session,
    sendDapRequest,
    ctx
  };
}

describe('Rule 1 & 2: oneSourceBreakpointPerLine refusal (issue #1593)', () => {
  it('sets oneSourceBreakpointPerLine on C++ and Rust, not on COBOL or Python', () => {
    const cpp: AdapterPolicy = CppAdapterPolicy;
    const rust: AdapterPolicy = RustAdapterPolicy;
    const cobol: AdapterPolicy = CobolAdapterPolicy;
    const python: AdapterPolicy = PythonAdapterPolicy;
    expect(cpp.oneSourceBreakpointPerLine).toBe(true);
    expect(rust.oneSourceBreakpointPerLine).toBe(true);
    expect(cobol.oneSourceBreakpointPerLine).toBeUndefined();
    expect(python.oneSourceBreakpointPerLine).toBeUndefined();
  });

  it('refuses a second source breakpoint on the same file and line pre-launch before mutating the store', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: false });

    const first = await controller.setBreakpoint('sess-1593', {
      file: FILE_A,
      line: 7,
      logMessage: 'LP1 i={i}'
    });

    await expect(
      controller.setBreakpoint('sess-1593', {
        file: FILE_A,
        line: 7,
        logMessage: 'LP2 i={i}'
      })
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DuplicateBreakpointOnLineError);
      const dup = err as DuplicateBreakpointOnLineError;
      expect(dup.existingBreakpointId).toBe(first.breakpoint.id);
      expect(dup.detail).toBe(ErrorMessages.duplicateBreakpointOnLine(FILE_A, 7, first.breakpoint.id));
      expect(dup.detail).toContain(first.breakpoint.id);
      expect(dup.detail.toLowerCase()).toContain('one breakpoint per line');
      expect(dup.detail).toContain('remove_breakpoint');
      expect(dup.detail).toContain('logMessage');
      return true;
    });

    // Store untouched: only the first breakpoint exists
    expect(session.breakpoints.size).toBe(1);
    expect(session.breakpoints.get(first.breakpoint.id)).toBe(first.breakpoint);
  });

  it('refuses a second source breakpoint on the same file and line live without sending anything on the wire', async () => {
    const { controller, session, sendDapRequest } = makeHarness({ policy: RustAdapterPolicy, language: DebugLanguage.RUST, live: true });

    const first = await controller.setBreakpoint('sess-1593', {
      file: FILE_A,
      line: 7,
      logMessage: 'LP1 i={i}'
    });
    expect(sendDapRequest).toHaveBeenCalledTimes(1);

    await expect(
      controller.setBreakpoint('sess-1593', {
        file: FILE_A,
        line: 7
      })
    ).rejects.toBeInstanceOf(DuplicateBreakpointOnLineError);

    // Nothing written to store and nothing sent to the adapter
    expect(session.breakpoints.size).toBe(1);
    expect(sendDapRequest).toHaveBeenCalledTimes(1);
    expect(first.breakpoint.verified).toBe(true);
  });

  it('refuses when the same file path is spelled two different ways', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: false });

    const first = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 });

    await expect(
      controller.setBreakpoint('sess-1593', { file: FILE_A_ALT, line: 7 })
    ).rejects.toMatchObject({
      existingBreakpointId: first.breakpoint.id
    });

    await expect(
      controller.setBreakpoint('sess-1593', { file: FILE_A_CASE, line: 7 })
    ).rejects.toMatchObject({
      existingBreakpointId: first.breakpoint.id
    });

    expect(session.breakpoints.size).toBe(1);
  });

  it('allows a breakpoint on a different line in the same file', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: true });

    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 });
    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 8 });

    expect(session.breakpoints.size).toBe(2);
  });

  it('allows a breakpoint on the same line in another file', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: true });

    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 });
    await controller.setBreakpoint('sess-1593', { file: FILE_B, line: 7 });

    expect(session.breakpoints.size).toBe(2);
  });

  it('allows function breakpoints alongside line breakpoints and allows duplicate function breakpoints', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: true });

    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 });
    const fn1 = await controller.setFunctionBreakpoint('sess-1593', { functionName: 'main' });
    const fn2 = await controller.setFunctionBreakpoint('sess-1593', { functionName: 'main', condition: 'argc > 1' });

    expect(session.breakpoints.size).toBe(1);
    expect(session.functionBreakpoints.size).toBe(2);
    expect(fn1.breakpoint.functionName).toBe('main');
    expect(fn2.breakpoint.functionName).toBe('main');
  });

  it('allows a second same-line source breakpoint on an engine without oneSourceBreakpointPerLine', async () => {
    const { controller, session } = makeHarness({ policy: PythonAdapterPolicy, language: DebugLanguage.PYTHON, live: false });

    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP1' });
    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP2' });

    expect(session.breakpoints.size).toBe(2);
  });

  it('allows setting a new breakpoint on the line after removing the existing one', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: true });

    const first = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP1' });
    await controller.removeBreakpoint('sess-1593', first.breakpoint.id);
    const second = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP2' });

    expect(session.breakpoints.size).toBe(1);
    expect(session.breakpoints.get(second.breakpoint.id)?.logMessage).toBe('LP2');
  });

  it('returns an ordinary {success: false} tool error carrying existingBreakpointId from set_breakpoint handler', async () => {
    const existingId = 'existing-bp-uuid';
    const detail = ErrorMessages.duplicateBreakpointOnLine(FILE_A, 7, existingId);
    const toolCtx = {
      environment: { get: () => undefined, getAll: () => ({}), getCurrentWorkingDirectory: () => process.cwd() },
      logger: createMockLogger(),
      validateLogPointSupport: vi.fn().mockResolvedValue({}),
      validateBreakpointCondition: vi.fn().mockResolvedValue({}),
      setBreakpoint: vi.fn().mockRejectedValue(
        new DuplicateBreakpointOnLineError('sess-1593', existingId, FILE_A, 7, detail)
      ),
      sessionManager: { getSession: vi.fn().mockReturnValue({ id: 'sess-1593', state: SessionState.PAUSED }) }
    } as unknown as ToolContext;

    const result = await setBreakpointTool(
      toolCtx,
      {
        sessionId: 'sess-1593',
        file: FILE_A,
        line: 7,
        logMessage: 'LP2'
      },
      'set_breakpoint'
    );

    const parsed = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(parsed).toEqual({
      success: false,
      error: detail,
      existingBreakpointId: existingId
    });
  });
});

describe('Anchor re-resolution with oneSourceBreakpointPerLine (issue #1593)', () => {
  it('blocks a move onto a line held by another breakpoint without dropping either', async () => {
    const bpUnanchored: Breakpoint = {
      id: 'bp-fixed',
      file: FILE_A,
      line: 3,
      verified: false
    };
    const bpAnchored: Breakpoint = {
      id: 'bp-anchored',
      file: FILE_A,
      line: 5,
      verified: false,
      requestedLine: 5,
      anchor: { statement: 'sum += i;' }
    };
    const session = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([
        [bpUnanchored.id, bpUnanchored],
        [bpAnchored.id, bpAnchored]
      ])
    };
    // File edited so `sum += i;` moved up from line 5 to line 3 (held by bp-fixed)
    const content = ['int main() {', '  int sum = 0;', '  sum += i;', '  return sum;', '}'].join('\n');

    const res = await reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(content) },
      selectPolicy: () => CppAdapterPolicy
    });

    expect(res).toBeDefined();
    expect(res!.moved).toEqual([]);
    expect(res!.stale).toHaveLength(1);
    expect(res!.stale[0]).toMatchObject({
      breakpointId: 'bp-anchored',
      file: FILE_A,
      line: 5,
      targetLine: 3,
      conflictingBreakpointId: 'bp-fixed',
      statement: 'sum += i;'
    });
    expect(res!.stale[0].reason).toContain('bp-fixed');
    // Neither breakpoint dropped; anchored bp kept its previous line
    expect(session.breakpoints.size).toBe(2);
    expect(bpUnanchored.line).toBe(3);
    expect(bpAnchored.line).toBe(5);
  });

  it('allows two anchored breakpoints to swap lines without false collision', async () => {
    const bp1: Breakpoint = {
      id: 'bp-1',
      file: FILE_A,
      line: 2,
      verified: false,
      requestedLine: 2,
      anchor: { statement: 'alpha();' }
    };
    const bp2: Breakpoint = {
      id: 'bp-2',
      file: FILE_A,
      line: 3,
      verified: false,
      requestedLine: 3,
      anchor: { statement: 'beta();' }
    };
    const session = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([
        [bp1.id, bp1],
        [bp2.id, bp2]
      ])
    };
    // Lines 2 and 3 swapped
    const content = ['int main() {', '  beta();', '  alpha();', '}'].join('\n');

    const res = await reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(content) },
      selectPolicy: () => CppAdapterPolicy
    });

    expect(res!.stale).toEqual([]);
    expect(res!.moved).toEqual([
      expect.objectContaining({ breakpointId: 'bp-1', from: 2, to: 3 }),
      expect.objectContaining({ breakpointId: 'bp-2', from: 3, to: 2 })
    ]);
    expect(bp1.line).toBe(3);
    expect(bp2.line).toBe(2);
  });

  it('handles chained collisions without dropping any breakpoint or allowing a collision', async () => {
    const bpFixed: Breakpoint = { id: 'bp-fixed', file: FILE_A, line: 2, verified: false };
    const bpB: Breakpoint = {
      id: 'bp-b',
      file: FILE_A,
      line: 3,
      verified: false,
      requestedLine: 3,
      anchor: { statement: 'beta();' }
    };
    const bpC: Breakpoint = {
      id: 'bp-c',
      file: FILE_A,
      line: 4,
      verified: false,
      requestedLine: 4,
      anchor: { statement: 'gamma();' }
    };
    const session = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([
        [bpFixed.id, bpFixed],
        [bpB.id, bpB],
        [bpC.id, bpC]
      ])
    };
    // Both beta() and gamma() shifted up one line: beta()->2 (collides with bp-fixed), gamma()->3 (collides with bp-b kept at 3)
    const content = ['int main() {', '  beta();', '  gamma();', '  return 0;', '}'].join('\n');

    const res = await reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(content) },
      selectPolicy: () => CppAdapterPolicy
    });

    expect(res!.moved).toEqual([]);
    expect(res!.stale).toHaveLength(2);
    expect(res!.stale).toContainEqual(
      expect.objectContaining({ breakpointId: 'bp-b', line: 3, targetLine: 2, conflictingBreakpointId: 'bp-fixed' })
    );
    expect(res!.stale).toContainEqual(
      expect.objectContaining({ breakpointId: 'bp-c', line: 4, targetLine: 3, conflictingBreakpointId: 'bp-b' })
    );
    expect(bpFixed.line).toBe(2);
    expect(bpB.line).toBe(3);
    expect(bpC.line).toBe(4);
  });

  it('still allows an anchor to move onto an occupied line on an engine without oneSourceBreakpointPerLine', async () => {
    const bpFixed: Breakpoint = { id: 'bp-fixed', file: FILE_A, line: 3, verified: false };
    const bpAnchored: Breakpoint = {
      id: 'bp-anchored',
      file: FILE_A,
      line: 5,
      verified: false,
      requestedLine: 5,
      anchor: { statement: 'sum += i' }
    };
    const session = {
      language: DebugLanguage.PYTHON,
      breakpoints: new Map<string, Breakpoint>([
        [bpFixed.id, bpFixed],
        [bpAnchored.id, bpAnchored]
      ])
    };
    const content = ['def main():', '  s = 0', '  sum += i', '  return s', ''].join('\n');

    const res = await reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(content) },
      selectPolicy: () => PythonAdapterPolicy
    });

    expect(res!.stale).toEqual([]);
    expect(res!.moved).toHaveLength(1);
    expect(bpAnchored.line).toBe(3);
  });
});

describe('Rule 3: shared adapterId note (issue #1593)', () => {
  it('notes in set_breakpoint warning and on stored records when sendFile receives a duplicate adapterId', async () => {
    // Engine binds two different requested lines to the same adapterId (e.g., line 6 snaps to line 5)
    const sendDapRequest = vi.fn(async (_command: string, args?: { breakpoints?: Array<{ line?: number }> }) => ({
      body: {
        breakpoints: (args?.breakpoints ?? []).map(() => ({
          id: 42,
          verified: true,
          line: 5
        }))
      }
    }));
    const { controller, session } = makeHarness({
      policy: PythonAdapterPolicy,
      language: DebugLanguage.PYTHON,
      live: true,
      sendDapRequest
    });

    const first = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 5 });
    expect(first.warning).toBeUndefined();
    expect(first.breakpoint.sharedAdapterIdNote).toBeUndefined();

    const second = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 6 });
    expect(second.warning).toContain(first.breakpoint.id);
    expect(second.warning).toContain('42');
    expect(second.breakpoint.sharedAdapterIdNote).toBe(
      ErrorMessages.sharedAdapterBreakpointId(42, [first.breakpoint.id])
    );
    expect(first.breakpoint.sharedAdapterIdNote).toBe(
      ErrorMessages.sharedAdapterBreakpointId(42, [second.breakpoint.id])
    );

    // list_breakpoints surfaces the note on both breakpoints
    const listCtx = {
      listBreakpoints: () => Array.from(session.breakpoints.values()),
      sessionManager: {
        listFunctionBreakpoints: () => [],
        getSession: () => session
      }
    } as unknown as ToolContext;
    const listed = JSON.parse(
      (await listBreakpointsTool(listCtx, { sessionId: 'sess-1593' }, 'list_breakpoints')).content[0].text
    ) as { breakpoints: Array<{ id: string; sharedAdapterIdNote?: string }> };
    const listedFirst = listed.breakpoints.find((b) => b.id === first.breakpoint.id);
    const listedSecond = listed.breakpoints.find((b) => b.id === second.breakpoint.id);
    expect(listedFirst?.sharedAdapterIdNote).toContain(second.breakpoint.id);
    expect(listedSecond?.sharedAdapterIdNote).toContain(first.breakpoint.id);

    // Removing one clears the note from the survivor
    await controller.removeBreakpoint('sess-1593', second.breakpoint.id);
    expect(first.breakpoint.sharedAdapterIdNote).toBeUndefined();
    expect('sharedAdapterIdNote' in first.breakpoint).toBe(false);
  });

  it('detects duplicate adapterId across two files in the same session', async () => {
    const sendDapRequest = vi.fn(async () => ({
      body: { breakpoints: [{ id: 9, verified: true, line: 5 }] }
    }));
    const { controller } = makeHarness({
      policy: CppAdapterPolicy,
      live: true,
      sendDapRequest
    });

    const first = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 5 });
    const second = await controller.setBreakpoint('sess-1593', { file: FILE_B, line: 5 });

    expect(second.warning).toContain(first.breakpoint.id);
    expect(second.breakpoint.sharedAdapterIdNote).toContain(first.breakpoint.id);
    expect(first.breakpoint.sharedAdapterIdNote).toContain(second.breakpoint.id);
  });

  it('does not produce a false positive when an engine renumbers breakpoints in one response', async () => {
    let call = 0;
    const sendDapRequest = vi.fn(async (_cmd: string, args?: { breakpoints?: unknown[] }) => {
      call++;
      const count = args?.breakpoints?.length ?? 0;
      // First call: [id 1]; Second call: renumbered [id 2, id 3]
      const base = call === 1 ? 1 : 2;
      return {
        body: {
          breakpoints: Array.from({ length: count }, (_, i) => ({
            id: base + i,
            verified: true,
            line: 5 + i
          }))
        }
      };
    });
    const { controller } = makeHarness({
      policy: PythonAdapterPolicy,
      language: DebugLanguage.PYTHON,
      live: true,
      sendDapRequest
    });

    const first = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 5 });
    const second = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 6 });

    expect(first.breakpoint.sharedAdapterIdNote).toBeUndefined();
    expect(second.breakpoint.sharedAdapterIdNote).toBeUndefined();
    expect(second.warning).toBeUndefined();
  });

  it('reconciles duplicate adapterIds stamped during launch-time sync', () => {
    const bp1: Breakpoint = { id: 'bp-1', file: path.resolve(FILE_A), line: 10, verified: true, adapterId: 7 };
    const bp2: Breakpoint = { id: 'bp-2', file: path.resolve(FILE_A), line: 11, verified: true, adapterId: 7 };
    const bp3: Breakpoint = { id: 'bp-3', file: path.resolve(FILE_A), line: 12, verified: true, adapterId: 8 };
    const session = {
      breakpoints: new Map<string, Breakpoint>([
        [bp1.id, bp1],
        [bp2.id, bp2],
        [bp3.id, bp3]
      ])
    };

    reconcileSharedAdapterIds(session);

    expect(bp1.sharedAdapterIdNote).toBe(ErrorMessages.sharedAdapterBreakpointId(7, ['bp-2']));
    expect(bp2.sharedAdapterIdNote).toBe(ErrorMessages.sharedAdapterBreakpointId(7, ['bp-1']));
    expect(bp3.sharedAdapterIdNote).toBeUndefined();
    expect('sharedAdapterIdNote' in bp3).toBe(false);
  });
});
