/**
 * Issue #1593 (Round 2):
 * 1. Invariant: on engines with `oneSourceBreakpointPerLine: true` (CodeLLDB
 *    for C/C++ and Rust), every per-file list sent to the engine has at most
 *    one entry per asked-for line, and the line sent is always the durable
 *    asked-for line (`sourceLine`), never a mutated bound line.
 * 2. Up-front refusal via the shared batch-uniqueness check, atomic across
 *    async validation (no concurrent-insert race), with exact prose.
 * 3. Batch safety net in `sendFile` / worker / adoption: never drops an entry
 *    silently; holds back duplicates with a clear message.
 * 4. Real `SessionManagerCore` event/sync wiring preserves `sourceLine` across
 *    `breakpoints-synced` and `breakpoint` relocations; no `sharedAdapterIdNote`.
 * 5. Anchor re-resolution: safe removal during pending `readFile`, final-occupant
 *    reporting (A/B/C + 625-case grid), two-mover competition on free space
 *    (kills Mutant #11), and asked-for line collision checks.
 * 6. Uniform file identity (`samePath` / `breakpointFileKey`) across set, list,
 *    clear, remove, send, and UNC case folding.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  CobolAdapterPolicy,
  CppAdapterPolicy,
  DebugLanguage,
  PythonAdapterPolicy,
  RustAdapterPolicy,
  SessionState,
  askedLineOf,
  partitionUniqueLineBatch,
  toInitialBreakpoint,
  type AdapterPolicy,
  type Breakpoint,
  type FunctionBreakpoint
} from '@debugmcp/shared';
import { BreakpointController } from '../../../../../src/session/breakpoints/breakpoint-controller.js';
import { reresolveAnchors } from '../../../../../src/session/breakpoints/anchor-resolution.js';
import { samePath } from '../../../../../src/session/breakpoints/hit-verification.js';
import { connectionBehaviorOf } from '../../../../../src/session/connection-behavior.js';
import { SessionManagerCore } from '../../../../../src/session/session-manager-core.js';
import { SessionManagerData } from '../../../../../src/session/session-manager-data.js';
import { ProxyLauncher } from '../../../../../src/session/launch/proxy-launcher.js';
import { DapProxyWorker } from '../../../../../src/proxy/dap-proxy-worker.js';
import type { DapProxyDependencies, ProxyInitPayload } from '../../../../../src/proxy/dap-proxy-interfaces.js';
import type { BreakpointContext, ProxyLaunchContext } from '../../../../../src/session/operations-context.js';
import type { ManagedSession } from '../../../../../src/session/session-store.js';
import { DuplicateBreakpointOnLineError } from '../../../../../src/errors/debug-errors.js';
import { setBreakpointTool } from '../../../../../src/server/handlers/breakpoint-tools.js';
import type { ToolContext } from '../../../../../src/server/tool-context.js';
import { createMockLogger } from '../../../../test-utils/helpers/test-dependencies.js';
import { createMockDapClient } from '../../../../test-utils/mocks/dap-client.js';
import { createMockFileSystem as createMockProxyFs, createMockProcessSpawner } from '../../../../test-utils/mocks/dap-proxy-doubles.js';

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
  logpointChecker?: BreakpointContext['logpointChecker'];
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
    logpointChecker: opts.logpointChecker ?? (() => undefined)
  };

  return {
    controller: new BreakpointController(ctx),
    session,
    sendDapRequest,
    ctx
  };
}

describe('One source breakpoint per line — policy, refusal & exact wording (issue #1593)', () => {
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

  it('refuses a second source breakpoint pre-launch with exact wording before mutating the store', async () => {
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
      // Assert literal expected wording (never derived from the formatter itself)
      expect(dup.detail).toBe(
        `A source breakpoint already exists at ${FILE_A}:7. Remove ${first.breakpoint.id} with remove_breakpoint before setting a replacement.`
      );
      expect(dup.detail).not.toContain('orphan');
      expect(dup.detail.split(first.breakpoint.id)).toHaveLength(2); // ID appears once
      return true;
    });

    expect(session.breakpoints.size).toBe(1);
    expect(session.breakpoints.get(first.breakpoint.id)).toBe(first.breakpoint);
  });

  it('refuses a second source breakpoint live without sending anything on the wire', async () => {
    const { controller, session, sendDapRequest } = makeHarness({
      policy: RustAdapterPolicy,
      language: DebugLanguage.RUST,
      live: true
    });

    const first = await controller.setBreakpoint('sess-1593', {
      file: FILE_A,
      line: 7,
      logMessage: 'LP1 i={i}'
    });
    expect(sendDapRequest).toHaveBeenCalledTimes(1);

    await expect(
      controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 })
    ).rejects.toBeInstanceOf(DuplicateBreakpointOnLineError);

    expect(session.breakpoints.size).toBe(1);
    expect(sendDapRequest).toHaveBeenCalledTimes(1);
    expect(first.breakpoint.verified).toBe(true);
  });

  it('refuses when the same file path is spelled two different ways', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: false });

    const first = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 });

    await expect(
      controller.setBreakpoint('sess-1593', { file: FILE_A_ALT, line: 7 })
    ).rejects.toMatchObject({ existingBreakpointId: first.breakpoint.id });

    await expect(
      controller.setBreakpoint('sess-1593', { file: FILE_A_CASE, line: 7 })
    ).rejects.toMatchObject({ existingBreakpointId: first.breakpoint.id });

    expect(session.breakpoints.size).toBe(1);
  });

  it('allows different line, another file, function breakpoints, engines without the flag, and remove-then-set', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: true });

    const first = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP1' });
    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 8 });
    await controller.setBreakpoint('sess-1593', { file: FILE_B, line: 7 });
    await controller.setFunctionBreakpoint('sess-1593', { functionName: 'main' });
    await controller.setFunctionBreakpoint('sess-1593', { functionName: 'main', condition: 'argc > 1' });
    expect(session.breakpoints.size).toBe(3);
    expect(session.functionBreakpoints.size).toBe(2);

    await controller.removeBreakpoint('sess-1593', first.breakpoint.id);
    const replacement = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP2' });
    expect(session.breakpoints.get(replacement.breakpoint.id)?.logMessage).toBe('LP2');

    // Engine without the flag allows same-line duplicates and emits no sharedAdapterIdNote
    const py = makeHarness({ policy: PythonAdapterPolicy, language: DebugLanguage.PYTHON, live: true });
    const py1 = await py.controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP1' });
    const py2 = await py.controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7, logMessage: 'LP2' });
    expect(py.session.breakpoints.size).toBe(2);
    expect('sharedAdapterIdNote' in py1.breakpoint).toBe(false);
    expect('sharedAdapterIdNote' in py2.breakpoint).toBe(false);
  });

  it('serializes concurrent live logpoint inserts so only one succeeds and wire never sees duplicates', async () => {
    const wireBatches: number[][] = [];
    const sendDapRequest = vi.fn(async (_cmd: string, args?: { breakpoints?: Array<{ line: number }> }) => {
      const lines = (args?.breakpoints ?? []).map((b) => b.line);
      wireBatches.push(lines);
      return {
        body: { breakpoints: lines.map((line, i) => ({ id: i + 1, line, verified: true })) }
      };
    });
    const { controller, session } = makeHarness({
      policy: CppAdapterPolicy,
      live: true,
      sendDapRequest,
      // Live run checker that triggers an async await before insertion
      logpointChecker: () => ({
        checker: {
          ask: vi.fn().mockResolvedValue({ ok: false, cause: 'none' }),
          backendVersion: '1.12.3'
        },
        isCurrent: () => true
      })
    });

    const results = await Promise.allSettled([
      controller.setBreakpoint('sess-1593', { file: FILE_A, line: 4, logMessage: 'a' }),
      controller.setBreakpoint('sess-1593', { file: FILE_A, line: 4, logMessage: 'b' })
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(DuplicateBreakpointOnLineError);
    expect(session.breakpoints.size).toBe(1);
    expect(wireBatches).toEqual([[4]]);
  });

  it('returns an ordinary {success: false} tool error carrying existingBreakpointId from set_breakpoint handler', async () => {
    const existingId = 'existing-bp-uuid';
    const detail = `A source breakpoint already exists at ${FILE_A}:7. Remove ${existingId} with remove_breakpoint before setting a replacement.`;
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
      { sessionId: 'sess-1593', file: FILE_A, line: 7, logMessage: 'LP2' },
      'set_breakpoint'
    );

    expect(JSON.parse(result.content[0].text)).toEqual({
      success: false,
      error: detail,
      existingBreakpointId: existingId
    });
  });
});

describe('Durable asked-for line & batch uniqueness invariant (issue #1593)', () => {
  it('keeps durable asked-for line in line mode when adapter binds comment line 4 to line 5, and sends [4, 5]', async () => {
    const wireBatches: number[][] = [];
    const sendDapRequest = vi.fn(async (_cmd: string, args?: { breakpoints?: Array<{ line: number }> }) => {
      const sent = (args?.breakpoints ?? []).map((b) => b.line);
      wireBatches.push(sent);
      return {
        body: {
          breakpoints: sent.map((asked, i) => ({
            id: i + 1,
            // Line 4 (comment) snaps to 5; line 5 stays on 5
            line: asked === 4 ? 5 : asked,
            verified: true
          }))
        }
      };
    });
    const { controller } = makeHarness({ policy: CppAdapterPolicy, live: true, sendDapRequest });

    // Omit `requestedLine` (line addressing mode!)
    const bpComment = await controller.setBreakpoint('sess-1593', {
      file: FILE_A,
      line: 4,
      logMessage: 'comment'
    });
    expect(bpComment.breakpoint.line).toBe(5);
    expect(bpComment.breakpoint.requestedLine).toBeUndefined();
    expect(askedLineOf(bpComment.breakpoint)).toBe(4);

    // Asking for 4 again MUST be refused even though `line` mutated to 5,
    // naming the bound line so `line`-mode callers can match it to list_breakpoints.
    await expect(
      controller.setBreakpoint('sess-1593', { file: FILE_A, line: 4, logMessage: 'again' })
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DuplicateBreakpointOnLineError);
      const dup = err as DuplicateBreakpointOnLineError;
      expect(dup.existingBreakpointId).toBe(bpComment.breakpoint.id);
      expect(dup.detail).toBe(
        `A source breakpoint already exists at ${FILE_A}:4 (bound at line 5). Remove ${bpComment.breakpoint.id} with remove_breakpoint before setting a replacement.`
      );
      return true;
    });

    // Asking for 5 MUST succeed and send [4, 5] (NOT [5, 5]!)
    const bpCode = await controller.setBreakpoint('sess-1593', {
      file: FILE_A,
      line: 5,
      logMessage: 'code'
    });
    expect(bpCode.breakpoint.line).toBe(5);
    expect(askedLineOf(bpCode.breakpoint)).toBe(5);
    expect(wireBatches).toEqual([[4], [4, 5]]);

    // Launch/restart snapshot via toInitialBreakpoint also sends asked-for line 4, not bound line 5
    expect(toInitialBreakpoint(bpComment.breakpoint, CppAdapterPolicy).line).toBe(4);
    expect(toInitialBreakpoint(bpCode.breakpoint, CppAdapterPolicy).line).toBe(5);
  });

  it('holds back a duplicate entry in a non-unique batch instead of sending or silently dropping it', async () => {
    const wireBatches: number[][] = [];
    const sendDapRequest = vi.fn(async (_cmd: string, args?: { breakpoints?: Array<{ line: number }> }) => {
      const sent = (args?.breakpoints ?? []).map((b) => b.line);
      wireBatches.push(sent);
      return {
        body: { breakpoints: sent.map((line, i) => ({ id: i + 1, line, verified: true })) }
      };
    });
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: true, sendDapRequest });

    // Inject a corrupted store directly to verify the batch-level safety net
    const bp1: Breakpoint = { id: 'bp-1', file: FILE_A, line: 5, sourceLine: 4, verified: false };
    const bp2: Breakpoint = { id: 'bp-2', file: FILE_A, line: 5, sourceLine: 4, verified: false };
    session.breakpoints.set(bp1.id, bp1);
    session.breakpoints.set(bp2.id, bp2);

    const outcome = await controller.syncBreakpointsForFile(session, FILE_A);

    expect(wireBatches).toEqual([[4]]);
    expect(bp1.verified).toBe(true);
    expect(bp2.verified).toBe(false);
    expect(bp2.message).toContain('bp-1');
    expect(outcome.warning).toContain('bp-1');
    // Neither entry dropped from store
    expect(session.breakpoints.size).toBe(2);

    // Direct partitionUniqueLineBatch check: passes everything through on non-flagged policies
    expect(partitionUniqueLineBatch([bp1, bp2], PythonAdapterPolicy).toSend).toHaveLength(2);
    expect(partitionUniqueLineBatch([bp1, bp2], PythonAdapterPolicy).heldBack).toHaveLength(0);
  });

  it('preserves durable asked-for line through real SessionManagerCore breakpoints-synced and breakpoint event handlers', () => {
    const mgr = Object.assign(Object.create(SessionManagerCore.prototype), {
      logger: createMockLogger(),
      sessionStore: { selectPolicy: () => CppAdapterPolicy },
      sessionEventHandlers: new WeakMap()
    });
    const bp: Breakpoint = { id: 'bp-comment', file: FILE_A, line: 4, sourceLine: 4, verified: false };
    const session = {
      id: 'sess-wired',
      name: 'wired',
      language: DebugLanguage.CPP,
      run: {},
      breakpoints: new Map<string, Breakpoint>([[bp.id, bp]]),
      functionBreakpoints: new Map<string, FunctionBreakpoint>()
    } as unknown as ManagedSession;
    const proxy = new EventEmitter();
    (mgr as any).setupProxyEventHandlers(session, proxy, {});

    // Launch-time sync relocates bound line from 4 to 5
    proxy.emit('breakpoints-synced', [{ id: 'bp-comment', file: FILE_A, line: 4, boundLine: 5, adapterId: 2, verified: true }]);
    expect(bp.line).toBe(5);
    expect(bp.sourceLine).toBe(4);
    expect(bp.verified).toBe(true);
    expect('sharedAdapterIdNote' in bp).toBe(false);

    // DAP breakpoint changed event relocates bound line to 6
    proxy.emit('breakpoint', { reason: 'changed', breakpoint: { id: 2, verified: true, source: { path: FILE_A }, line: 6 } });
    expect(bp.line).toBe(6);
    expect(bp.sourceLine).toBe(4);
    expect('sharedAdapterIdNote' in bp).toBe(false);
  });
});

describe('Anchor re-resolution fixes (issue #1593)', () => {
  it('does not crash when an anchored breakpoint is removed while readFile is pending', async () => {
    const bp: Breakpoint = {
      id: 'a',
      file: FILE_A,
      line: 1,
      sourceLine: 1,
      verified: false,
      anchor: { statement: 'f();' }
    };
    const session = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([['a', bp]])
    };
    let resolveRead!: (content: string) => void;
    const readPromise = new Promise<string>((r) => { resolveRead = r; });

    const pending = reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: () => readPromise },
      selectPolicy: () => CppAdapterPolicy
    });

    session.breakpoints.delete('a');
    resolveRead('// edited\nf();');

    const res = await pending;
    expect(res).toEqual({ moved: [], stale: [] });
    expect(session.breakpoints.size).toBe(0);
  });

  it('blocks a second mover targeting a previously free line claimed by an earlier mover (kills Mutant #11)', async () => {
    const bpA: Breakpoint = {
      id: 'bp-a',
      file: FILE_A,
      line: 1,
      sourceLine: 1,
      verified: false,
      anchor: { statement: 'alpha();' }
    };
    const bpB: Breakpoint = {
      id: 'bp-b',
      file: FILE_A,
      line: 2,
      sourceLine: 2,
      verified: false,
      anchor: { statement: 'beta();' }
    };
    const session = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([
        ['bp-a', bpA],
        ['bp-b', bpB]
      ])
    };
    // Both alpha() and beta() moved onto previously free line 4
    const content = ['// 1', '// 2', '// 3', 'alpha(); beta();'].join('\n');

    const res = await reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(content) },
      selectPolicy: () => CppAdapterPolicy
    });

    expect(res!.moved).toEqual([expect.objectContaining({ breakpointId: 'bp-a', from: 1, to: 4 })]);
    expect(res!.stale).toEqual([
      expect.objectContaining({
        breakpointId: 'bp-b',
        line: 2,
        targetLine: 4,
        conflictingBreakpointId: 'bp-a'
      })
    ]);
    expect(bpA.line).toBe(4);
    expect(bpA.sourceLine).toBe(4);
    expect(bpB.line).toBe(2);
    expect(bpB.sourceLine).toBe(2);
  });

  it('reports the final occupant in the three-way A/B/C competition (never a provisional claimant)', async () => {
    // A@1->3, B@2->3, C@3->2: all three stay put; final occupant of line 3 is C, not A!
    const bpA: Breakpoint = { id: 'A', file: FILE_A, line: 1, sourceLine: 1, verified: false, anchor: { statement: 'fA();' } };
    const bpB: Breakpoint = { id: 'B', file: FILE_A, line: 2, sourceLine: 2, verified: false, anchor: { statement: 'fB();' } };
    const bpC: Breakpoint = { id: 'C', file: FILE_A, line: 3, sourceLine: 3, verified: false, anchor: { statement: 'fC();' } };
    const session = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([
        ['A', bpA],
        ['B', bpB],
        ['C', bpC]
      ])
    };
    const content = ['// 1', 'fC();', 'fA(); fB();'].join('\n');

    const res = await reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(content) },
      selectPolicy: () => CppAdapterPolicy
    });

    expect(res!.moved).toEqual([]);
    expect(bpA.line).toBe(1);
    expect(bpB.line).toBe(2);
    expect(bpC.line).toBe(3);
    const staleB = res!.stale.find((s) => s.breakpointId === 'B')!;
    const staleA = res!.stale.find((s) => s.breakpointId === 'A')!;
    const staleC = res!.stale.find((s) => s.breakpointId === 'C')!;
    expect(staleB.conflictingBreakpointId).toBe('C');
    expect(staleA.conflictingBreakpointId).toBe('C');
    expect(staleC.conflictingBreakpointId).toBe('B');
  });

  it('passes all 625 four-anchor assignments with unique final lines, full coverage, and zero wrong occupants', async () => {
    const logger = createMockLogger();
    for (let n = 0; n < 625; n++) {
      const targets = [0, 1, 2, 3].map((i) => (Math.floor(n / 5 ** i) % 5) + 1);
      const records: Breakpoint[] = targets.map((_, i) => ({
        id: `b${i}`,
        file: FILE_A,
        line: i + 1,
        sourceLine: i + 1,
        verified: false,
        anchor: { statement: `f${i}();` }
      }));
      const lines = [1, 2, 3, 4, 5].map((t) =>
        records
          .filter((_, i) => targets[i] === t)
          .map((r) => r.anchor!.statement)
          .join(' ')
      );
      const session = {
        language: DebugLanguage.CPP,
        breakpoints: new Map(records.map((b) => [b.id, b]))
      };
      const res = await reresolveAnchors(session, {
        logger,
        fileSystem: { readFile: async () => lines.join('\n') },
        selectPolicy: () => CppAdapterPolicy
      });
      expect(new Set(records.map((b) => askedLineOf(b))).size).toBe(4);
      const reported = [...res!.moved, ...res!.stale];
      for (let i = 0; i < 4; i++) {
        expect(reported.filter((x) => x.breakpointId === records[i].id)).toHaveLength(
          targets[i] !== i + 1 ? 1 : 0
        );
      }
      for (const s of res!.stale) {
        if (s.conflictingBreakpointId !== undefined) {
          expect(askedLineOf(session.breakpoints.get(s.conflictingBreakpointId)!)).toBe(s.targetLine);
        }
      }
    }
  });

  it('judges anchor collisions on asked-for line (sourceLine), not mutated bound line', async () => {
    // bpFixed asked for line 3 (bound to 4); bpAnchored at 5 resolves to 4 (free asked-for line!)
    const bpFixed: Breakpoint = { id: 'bp-fixed', file: FILE_A, line: 4, sourceLine: 3, verified: true };
    const bpAnchored: Breakpoint = {
      id: 'bp-anchored',
      file: FILE_A,
      line: 5,
      sourceLine: 5,
      verified: false,
      anchor: { statement: 'work();' }
    };
    const session = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([
        [bpFixed.id, bpFixed],
        [bpAnchored.id, bpAnchored]
      ])
    };
    const content = ['// 1', '// 2', '// 3', 'work();', '// 5'].join('\n');

    const res = await reresolveAnchors(session, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(content) },
      selectPolicy: () => CppAdapterPolicy
    });

    expect(res!.stale).toEqual([]);
    expect(res!.moved).toEqual([expect.objectContaining({ breakpointId: 'bp-anchored', from: 5, to: 4 })]);
    expect(bpAnchored.sourceLine).toBe(4);
  });
});

describe('Uniform file identity across set, list, clear, remove, and UNC paths (issue #1593)', () => {
  it('folds case on Windows UNC paths', () => {
    expect(samePath('\\\\srv\\share\\a.cpp', '\\\\SRV\\share\\A.cpp')).toBe(true);
    if (onWindows) {
      expect(samePath('//srv/share/a.cpp', '//SRV/share/A.cpp')).toBe(true);
    }
  });

  it('lists, removes by location, and clears a breakpoint set with another slash/case spelling', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: false });
    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 });

    // listBreakpoints through SessionManagerData uses the same file identity
    const data = Object.assign(Object.create(SessionManagerData.prototype), {
      _getSessionById: () => session
    }) as SessionManagerData;
    expect(data.listBreakpoints('sess-1593', FILE_A_ALT)).toHaveLength(1);
    expect(data.listBreakpoints('sess-1593', FILE_A_CASE)).toHaveLength(1);

    // clearBreakpoints with alternate spelling clears it so a subsequent set succeeds
    const cleared = await controller.clearBreakpoints('sess-1593', FILE_A_ALT);
    expect(cleared.cleared).toBe(1);
    expect(session.breakpoints.size).toBe(0);

    // removeBreakpointsByLocation with alternate spelling removes it too
    await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 7 });
    const removed = await controller.removeBreakpointsByLocation('sess-1593', FILE_A_ALT, 7);
    expect(removed.removed).toHaveLength(1);
    expect(session.breakpoints.size).toBe(0);
  });

  it('pins one wire spelling per file across live send, resync, remove, clear, and launch snapshots (F1, kills Mutants 25, 27, 28)', async () => {
    const SPELLING_1 = onWindows ? 'C:\\proj\\SubDir\\loop.cpp' : '/proj/src/loop.cpp';
    const SPELLING_2 = onWindows ? 'C:\\proj\\SUBDIR\\loop.cpp' : '/proj/src/../src/loop.cpp';
    const EXPECTED_WIRE = path.resolve(SPELLING_1);

    const calls: Array<{ path: string; lines: number[] }> = [];
    const sendDapRequest = vi.fn(async (_cmd: string, args?: { source?: { path: string }; breakpoints?: Array<{ line: number }> }) => {
      const sentPath = args?.source?.path ?? '';
      const sentLines = (args?.breakpoints ?? []).map((b) => b.line);
      calls.push({ path: sentPath, lines: sentLines });
      return {
        body: { breakpoints: sentLines.map((line, i) => ({ id: i + 1, line, verified: true })) }
      };
    });

    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: true, sendDapRequest });

    // 1. Live set under spelling 1 establishes the session's wire spelling for this file
    await controller.setBreakpoint('sess-1593', { file: SPELLING_1, line: 5, logMessage: 'A' });
    expect(calls.at(-1)).toEqual({ path: EXPECTED_WIRE, lines: [5] });

    // 2. Live set under spelling 2 MUST send under spelling 1's wire path with both lines (kills Mutant 25)
    const bp2 = await controller.setBreakpoint('sess-1593', { file: SPELLING_2, line: 6, logMessage: 'B' });
    expect(calls.at(-1)).toEqual({ path: EXPECTED_WIRE, lines: [5, 6] });

    // 3. resyncAll sends ONE request under spelling 1's wire path
    const beforeResync = calls.length;
    await controller.resyncAll(session);
    expect(calls.slice(beforeResync)).toEqual([{ path: EXPECTED_WIRE, lines: [5, 6] }]);

    // 4. removeBreakpoint by id for the spelling-2 record sends under spelling 1's wire path
    const beforeRemove = calls.length;
    await controller.removeBreakpoint('sess-1593', bp2.breakpoint.id);
    expect(calls.slice(beforeRemove)).toEqual([{ path: EXPECTED_WIRE, lines: [5] }]);

    // 5. Re-add under spelling 2, then clearBreakpoints under spelling 2 sends ONE clear to spelling 1's wire path (kills Mutant 28)
    await controller.setBreakpoint('sess-1593', { file: SPELLING_2, line: 6, logMessage: 'B' });
    const beforeClear = calls.length;
    const cleared = await controller.clearBreakpoints('sess-1593', SPELLING_2);
    expect(cleared.cleared).toBe(2);
    expect(calls.slice(beforeClear)).toEqual([{ path: EXPECTED_WIRE, lines: [] }]);

    // 6. Launch / restart snapshot via ProxyLauncher carries the session's single wire spelling (kills Mutant 27)
    await controller.setBreakpoint('sess-1593', { file: SPELLING_2, line: 7, logMessage: 'after-restart' });
    const launcher = new ProxyLauncher({
      logger: createMockLogger(),
      fileSystem: {
        ensureDir: vi.fn().mockResolvedValue(undefined),
        stat: vi.fn().mockRejectedValue(new Error('ENOENT'))
      },
      findFreePort: vi.fn().mockResolvedValue(5678),
      selectPolicy: () => CppAdapterPolicy,
      logDirBase: onWindows ? 'C:\\tmp\\logs' : '/tmp/logs',
      defaultDapLaunchArgs: {}
    } as unknown as ProxyLaunchContext);
    const inputs = await launcher.prepareLaunchInputs(session, { scriptPath: SPELLING_2 });
    expect(inputs.initialBreakpoints).toEqual([
      expect.objectContaining({ file: EXPECTED_WIRE, line: 7 })
    ]);

    // Pre-launch session with two spellings (never sent yet): prepareLaunchInputs unifies both under the first spelling
    const fresh = makeHarness({ policy: CppAdapterPolicy, live: false });
    await fresh.controller.setBreakpoint('sess-1593', { file: SPELLING_1, line: 5 });
    await fresh.controller.setBreakpoint('sess-1593', { file: SPELLING_2, line: 6 });
    const preInputs = await launcher.prepareLaunchInputs(fresh.session, { scriptPath: SPELLING_1 });
    expect(preInputs.initialBreakpoints.map((b) => ({ file: b.file, line: b.line }))).toEqual([
      { file: EXPECTED_WIRE, line: 5 },
      { file: EXPECTED_WIRE, line: 6 }
    ]);
  });

  it('groups two spellings of one file together in list_breakpoints sorted by line', async () => {
    const SPELLING_1 = onWindows ? 'C:\\proj\\SubDir\\loop.cpp' : '/proj/src/loop.cpp';
    const SPELLING_2 = onWindows ? 'C:\\proj\\SUBDIR\\loop.cpp' : '/proj/src/../src/loop.cpp';
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: false });

    await controller.setBreakpoint('sess-1593', { file: SPELLING_1, line: 3 });
    await controller.setBreakpoint('sess-1593', { file: SPELLING_2, line: 4 });
    await controller.setBreakpoint('sess-1593', { file: SPELLING_1, line: 5 });

    const data = Object.assign(Object.create(SessionManagerData.prototype), {
      _getSessionById: () => session
    }) as SessionManagerData;
    expect(data.listBreakpoints('sess-1593').map((b) => b.line)).toEqual([3, 4, 5]);
  });
});

describe('Round 3 guards — F3, F4, worker uniqueness, and anchor origin (issue #1593)', () => {
  it('assertLineAvailable checks only the candidate conflict, even when the store already holds an unrelated duplicate', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: false });
    session.breakpoints.set('dup-1', { id: 'dup-1', file: FILE_A, line: 10, sourceLine: 10, verified: false });
    session.breakpoints.set('dup-2', { id: 'dup-2', file: FILE_A, line: 10, sourceLine: 10, verified: false });

    // Free line 20 must succeed (must NOT fail citing dup-1/dup-2 on line 10)
    const free = await controller.setBreakpoint('sess-1593', { file: FILE_A, line: 20 });
    expect(free.breakpoint.line).toBe(20);

    // Colliding line 10 still refuses citing dup-1
    await expect(
      controller.setBreakpoint('sess-1593', { file: FILE_A, line: 10 })
    ).rejects.toMatchObject({ existingBreakpointId: 'dup-1' });
  });

  it('removeBreakpointsByLocation matches listed line first, falls back to asked-for line only when none are listed there, and never mixes notions (F3, kills Mutant 21)', async () => {
    const { controller, session } = makeHarness({ policy: CppAdapterPolicy, live: false });
    // bpA: asked 4 (comment), bound 5
    // bpB: asked 3 (comment), bound 4
    session.breakpoints.set('bpA', { id: 'bpA', file: FILE_A, line: 5, sourceLine: 4, verified: true });
    session.breakpoints.set('bpB', { id: 'bpB', file: FILE_A, line: 4, sourceLine: 3, verified: true });

    // Removing line 4 removes ONLY bpB (listed at 4), never bpA (asked at 4, bound at 5)
    const first = await controller.removeBreakpointsByLocation('sess-1593', FILE_A, 4);
    expect(first.removed.map((b) => b.id)).toEqual(['bpB']);
    expect(session.breakpoints.has('bpA')).toBe(true);

    // Now nothing is listed at line 4, so removing line 4 falls back to asked-for line and removes bpA (kills Mutant 21)
    const second = await controller.removeBreakpointsByLocation('sess-1593', FILE_A, 4);
    expect(second.removed.map((b) => b.id)).toEqual(['bpA']);
    expect(session.breakpoints.size).toBe(0);
  });

  it('uses asked-for line as anchor origin on one-per-line engines (kills Mutant 13) and preserves bound-line origin on other engines (F3)', async () => {
    // CodeLLDB (oneSourceBreakpointPerLine): bp asked on line 4 (bound to 5), file unchanged -> NO move
    const cppBp: Breakpoint = {
      id: 'cpp-anchor',
      file: FILE_A,
      line: 5,
      sourceLine: 4,
      verified: true,
      anchor: { statement: 'work();' }
    };
    const cppSession = {
      language: DebugLanguage.CPP,
      breakpoints: new Map<string, Breakpoint>([[cppBp.id, cppBp]])
    };
    const unchanged = ['// 1', '// 2', '// 3', 'work();', '// 5'].join('\n');
    const resUnchanged = await reresolveAnchors(cppSession, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(unchanged) },
      selectPolicy: () => CppAdapterPolicy
    });
    expect(resUnchanged).toEqual({ moved: [], stale: [] });

    // When statement moves to line 6, from is 4 (asked-for line), not 5 (bound line)
    const shifted = ['// 1', '// 2', '// 3', '// 4', '// 5', 'work();'].join('\n');
    const resShifted = await reresolveAnchors(cppSession, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(shifted) },
      selectPolicy: () => CppAdapterPolicy
    });
    expect(resShifted!.moved).toEqual([expect.objectContaining({ breakpointId: 'cpp-anchor', from: 4, to: 6 })]);

    // Python (no oneSourceBreakpointPerLine): keeps bound-line (`bp.line`) origin untouched
    const pyBp: Breakpoint = {
      id: 'py-anchor',
      file: FILE_A,
      line: 5,
      sourceLine: 4,
      verified: true,
      anchor: { statement: 'work()' }
    };
    const pySession = {
      language: DebugLanguage.PYTHON,
      breakpoints: new Map<string, Breakpoint>([[pyBp.id, pyBp]])
    };
    const pyContent = ['# 1', '# 2', '# 3', '# 4', 'work()'].join('\n');
    const resPy = await reresolveAnchors(pySession, {
      logger: createMockLogger(),
      fileSystem: { readFile: vi.fn().mockResolvedValue(pyContent) },
      selectPolicy: () => PythonAdapterPolicy
    });
    expect(resPy).toEqual({ moved: [], stale: [] });
  });

  it('DapProxyWorker holds back duplicate same-line initial breakpoints on CppAdapterPolicy and echoes them unverified (kills Mutant 7)', async () => {
    const mockDapClient = createMockDapClient();
    const sentMessages: Array<Record<string, unknown>> = [];
    const wireBatches: Array<{ file: string; lines: number[] }> = [];

    const dependencies = {
      fileSystem: createMockProxyFs(),
      loggerFactory: vi.fn().mockResolvedValue(createMockLogger()),
      processSpawner: createMockProcessSpawner(),
      dapClientFactory: { create: vi.fn().mockResolvedValue(mockDapClient) },
      messageSender: { send: vi.fn((msg: Record<string, unknown>) => sentMessages.push(msg)) }
    } as unknown as DapProxyDependencies;

    const worker = new DapProxyWorker(dependencies, { exit: vi.fn() });
    const w = worker as unknown as Record<string, unknown>;
    w.logger = createMockLogger();
    w.dapClient = mockDapClient;
    w.connectionManager = {
      setBreakpoints: vi.fn(async (_client: unknown, file: string, bps: Array<{ line: number }>) => {
        wireBatches.push({ file, lines: bps.map((b) => b.line) });
        return {
          body: { breakpoints: bps.map((b, i) => ({ id: i + 1, line: b.line, verified: true })) }
        };
      }),
      setExceptionBreakpoints: vi.fn(async () => ({})),
      sendConfigurationDone: vi.fn(async () => ({})),
      setupEventHandlers: vi.fn()
    };
    w.adapterPolicy = CppAdapterPolicy;
    w.adapterState = CppAdapterPolicy.createInitialState();
    w.currentSessionId = 's-worker';
    w.state = 'connected';

    const payload = {
      cmd: 'init',
      sessionId: 's-worker',
      executablePath: 'codelldb',
      adapterHost: '127.0.0.1',
      adapterPort: 1,
      logDir: onWindows ? 'C:\\logs' : '/tmp/logs',
      scriptPath: FILE_A,
      stopOnEntry: false,
      initialBreakpoints: [
        { id: 'bp-1', file: FILE_A, line: 5, logMessage: 'first' },
        { id: 'bp-2', file: FILE_A, line: 5, logMessage: 'second' }
      ],
      initialFunctionBreakpoints: []
    } as unknown as ProxyInitPayload;
    w.currentInitPayload = payload;

    await (w.runConfigurationPhase as (p: ProxyInitPayload, c: unknown, cm: unknown) => Promise<void>)(
      payload,
      mockDapClient,
      w.connectionManager
    );

    expect(wireBatches).toEqual([{ file: path.resolve(FILE_A), lines: [5] }]);
    const synced = sentMessages.find((m) => m.type === 'status' && m.status === 'breakpoints_synced') as
      | { breakpoints: Array<{ id?: string; verified: boolean; message?: string }> }
      | undefined;
    expect(synced).toBeDefined();
    expect(synced!.breakpoints).toHaveLength(2);
    expect(synced!.breakpoints[0]).toMatchObject({ id: 'bp-1', verified: true });
    expect(synced!.breakpoints[1]).toMatchObject({
      id: 'bp-2',
      verified: false,
      message: expect.stringContaining('bp-1')
    });
  });
});
