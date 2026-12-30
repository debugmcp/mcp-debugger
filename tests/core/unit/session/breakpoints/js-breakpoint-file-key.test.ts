/**
 * Unit tests for per-engine breakpoint file identity (issue #1619):
 * - Table-driven JsDebugAdapterPolicy.breakpointFileKey comparison against
 *   js-debug's BreakpointManager._byPath (drive-rooted Windows folding only,
 *   Linux/macOS identity)
 * - Shared seam helpers (breakpointFileKeyOf, sameBreakpointFile, groupBreakpointsByFile)
 * - JsDebugAdapterPolicy.performHandshake grouping (win32, `..` separation, linux)
 * - BreakpointController live sync, resyncAll, remove by location, clear, and
 *   armed-pause held-send flush
 * - SessionManagerData.listBreakpoints file-scoped filtering under both spellings
 * - ChildSessionManager.storeBreakpoints deduplication across spellings
 * - Non-JS policies keep exact path identity byte-for-byte
 *
 * Host portability: no test depends on Node's host `path` being `path.win32`.
 * Pure key tests pass an explicit `platform`; controller/list tests bind the
 * Windows key on a test policy without mutating `process.platform`; the
 * cross-platform ChildSessionManager test uses slash-rooted paths that are
 * absolute under both `path.posix` and `path.win32`.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as nodePath from 'node:path';
import {
  breakpointFileKeyOf,
  CppAdapterPolicy,
  DartAdapterPolicy,
  DebugLanguage,
  groupBreakpointsByFile,
  JavaAdapterPolicy,
  JsDebugAdapterPolicy,
  PythonAdapterPolicy,
  sameBreakpointFile,
  SessionLifecycleState,
  SessionState,
  type AdapterPolicy,
  type Breakpoint,
  type HandshakeContext
} from '@debugmcp/shared';
import { BreakpointController } from '../../../../../src/session/breakpoints/breakpoint-controller.js';
import type { BreakpointContext } from '../../../../../src/session/operations-context.js';
import type { ManagedSession, SessionStore } from '../../../../../src/session/session-store.js';
import { SessionManagerData } from '../../../../../src/session/session-manager-data.js';
import { SessionManagerOperations } from '../../../../../src/session/session-manager-operations.js';
import type { SessionManagerDependencies } from '../../../../../src/session/session-manager-core.js';
import { MockProxyManagerFactory } from '../../../../../src/factories/proxy-manager-factory.js';
import type { IProxyManager } from '../../../../../src/proxy/proxy-manager.js';
import { armPauseIntent, clearPauseIntent } from '../../../../../src/session/execution/pause-intent.js';
import { ChildSessionManager } from '../../../../../src/proxy/child-session-manager.js';
import {
  createMockEnvironment,
  createMockLogger,
  createMockNetworkManager
} from '../../../../test-utils/helpers/test-dependencies.js';
import { createMockFileSystem } from '../../../../test-utils/helpers/test-utils.js';
import { createMockAdapterRegistry } from '../../../../test-utils/mocks/mock-adapter-registry.js';
import { createPartialSessionStore } from '../../../../test-utils/mocks/session-doubles.js';
import { FakeDebugAdapter } from '../../../../test-utils/fakes/fake-debug-adapter.js';

async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T> | T): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    return await fn();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

/**
 * JsDebugAdapterPolicy with `breakpointFileKey` pinned to `'win32'`, so
 * controller and session-list tests exercise Windows folding without mutating
 * `process.platform` (leaving `dapSourcePath` consistent with the host's
 * `path` module on Linux/macOS CI).
 */
const jsWin32Policy: AdapterPolicy = {
  ...JsDebugAdapterPolicy,
  breakpointFileKey: (file: string) => JsDebugAdapterPolicy.breakpointFileKey!(file, 'win32')
};

describe('JsDebugAdapterPolicy.breakpointFileKey table (issue #1619)', () => {
  // Comparison table from the adversarial review: drive-rooted Windows pairs
  // match js-debug's pure Le(path, true) + toLowerCase() projection; every
  // non-drive-rooted pair stays distinct (narrowed to align with samePath).
  const COMPARISON_PAIRS: ReadonlyArray<[label: string, a: string, b: string, sameOnWin32: boolean]> = [
    ['drive-rooted case and slash variant', 'C:\\foo\\a.js', 'c:/FOO/a.js', true],
    ['drive-rooted with uncollapsed ..', 'C:\\foo\\a.js', 'C:/d/../foo/a.js', false],
    ['UNC backslash vs forward-slash', '\\\\srv\\share\\A', '//srv/share/a', false],
    ['UNC case/slash variant (narrowed: distinct)', '\\\\srv\\share\\A', '\\\\SRV/share/a', false],
    ['file:/// drive URI case/slash (narrowed: distinct)', 'file:///C:/a', 'file:///c:\\a', false],
    ['FILE:/// uppercase scheme vs lowercase', 'FILE:///C:/a', 'file:///c:/a', false],
    ['file:/// non-letter prefix', 'file:///1:/a', 'file:///1:\\a', false],
    ['drive-relative path (narrowed: distinct)', 'C:X/Y', 'c:x\\y', false],
    ['relative mixed slashes', 'X/Y', 'x\\y', false],
    ['relative case variant (narrowed: distinct)', 'X/Y', 'x/y', false],
    ['POSIX path case variant (narrowed: distinct)', '/APP/a', '/app/a', false],
    ['drive-rooted trailing dot', 'C:/x', 'C:/x.', false],
    ['drive-rooted trailing space', 'C:/x', 'C:/x ', false],
    ['drive-rooted Unicode sharp S (U+1E9E -> U+00DF)', 'C:/\u1E9E', 'C:/\u00DF', true],
    ['drive-rooted sharp S vs ss (no full Unicode fold)', 'C:/\u00DF', 'C:/ss', false]
  ];

  it.each(COMPARISON_PAIRS)(
    'win32: %s (%s vs %s -> same=%s)',
    (_label, a, b, expectedSame) => {
      const key = JsDebugAdapterPolicy.breakpointFileKey!;
      expect(key(a, 'win32') === key(b, 'win32')).toBe(expectedSame);
      expect(sameBreakpointFile(a, b, JsDebugAdapterPolicy, 'win32')).toBe(expectedSame);
    }
  );

  it.each(['linux', 'darwin'] as const)(
    '%s: returns identity (no folding) for every pair in the table',
    (platform) => {
      const key = JsDebugAdapterPolicy.breakpointFileKey!;
      for (const [, a, b] of COMPARISON_PAIRS) {
        expect(key(a, platform)).toBe(a);
        expect(key(b, platform)).toBe(b);
        expect(sameBreakpointFile(a, b, JsDebugAdapterPolicy, platform)).toBe(false);
      }
    }
  );
});

describe('shared breakpoint file seam helpers (issue #1619)', () => {
  it('groups two Windows drive-rooted spellings into one group for js-debug and preserves the first spelling', () => {
    const bps = [
      { id: '1', file: 'C:\\proj\\tmp\\x\\test.cjs', line: 2 },
      { id: '2', file: 'C:\\proj\\TMP\\X\\test.cjs', line: 3 },
      { id: '3', file: 'C:\\proj\\tmp\\x\\other.cjs', line: 5 }
    ];
    const groups = groupBreakpointsByFile(bps, JsDebugAdapterPolicy, (f) => f, 'win32');

    expect(groups).toHaveLength(2);
    expect(groups[0].file).toBe('C:\\proj\\tmp\\x\\test.cjs');
    expect(groups[0].breakpoints.map((b) => b.id)).toEqual(['1', '2']);
    expect(groups[1].file).toBe('C:\\proj\\tmp\\x\\other.cjs');
    expect(groups[1].breakpoints.map((b) => b.id)).toEqual(['3']);
  });

  it('groups an uncollapsed .. spelling and a clean second spelling into one [2, 3] group after resolving', () => {
    const bpsWin = [
      { id: '1', file: 'C:\\proj\\sub\\x\\..\\x\\test.cjs', line: 2 },
      { id: '2', file: 'C:\\proj\\sub\\x\\test.cjs', line: 3 }
    ];
    const winGroups = groupBreakpointsByFile(
      bpsWin,
      JsDebugAdapterPolicy,
      (f) => nodePath.win32.resolve(f),
      'win32'
    );
    expect(winGroups).toHaveLength(1);
    expect(winGroups[0].file).toBe('C:\\proj\\sub\\x\\test.cjs');
    expect(winGroups[0].breakpoints.map((b) => b.line)).toEqual([2, 3]);

    // Also when the clean second spelling differs in case.
    const winMixedGroups = groupBreakpointsByFile(
      [
        { id: '1', file: 'C:\\proj\\sub\\x\\..\\x\\test.cjs', line: 2 },
        { id: '2', file: 'C:\\proj\\SUB\\X\\test.cjs', line: 3 }
      ],
      JsDebugAdapterPolicy,
      (f) => nodePath.win32.resolve(f),
      'win32'
    );
    expect(winMixedGroups).toHaveLength(1);
    expect(winMixedGroups[0].file).toBe('C:\\proj\\sub\\x\\test.cjs');
    expect(winMixedGroups[0].breakpoints.map((b) => b.line)).toEqual([2, 3]);

    // And on POSIX (linux): resolving before keying merges .. and clean forms.
    const posixGroups = groupBreakpointsByFile(
      [
        { id: '1', file: '/proj/sub/x/../x/test.cjs', line: 2 },
        { id: '2', file: '/proj/sub/x/test.cjs', line: 3 }
      ],
      JsDebugAdapterPolicy,
      (f) => nodePath.posix.resolve(f),
      'linux'
    );
    expect(posixGroups).toHaveLength(1);
    expect(posixGroups[0].file).toBe('/proj/sub/x/test.cjs');
    expect(posixGroups[0].breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('keeps two spellings separate on Linux for js-debug', () => {
    const bps = [
      { id: '1', file: '/proj/tmp/x/test.cjs', line: 2 },
      { id: '2', file: '/proj/TMP/X/test.cjs', line: 3 }
    ];
    const groups = groupBreakpointsByFile(bps, JsDebugAdapterPolicy, (f) => f, 'linux');

    expect(groups).toHaveLength(2);
    expect(groups[0].breakpoints.map((b) => b.id)).toEqual(['1']);
    expect(groups[1].breakpoints.map((b) => b.id)).toEqual(['2']);
  });

  it('keeps exact path identity for every other adapter policy even on win32', () => {
    const otherPolicies: Array<AdapterPolicy | undefined> = [
      PythonAdapterPolicy,
      JavaAdapterPolicy,
      CppAdapterPolicy,
      DartAdapterPolicy,
      undefined
    ];
    const a = 'C:\\proj\\tmp\\x\\file.ext';
    const b = 'C:\\proj\\TMP\\X\\file.ext';

    for (const policy of otherPolicies) {
      expect(breakpointFileKeyOf(a, policy, 'win32')).toBe(a);
      expect(breakpointFileKeyOf(b, policy, 'win32')).toBe(b);
      expect(sameBreakpointFile(a, b, policy, 'win32')).toBe(false);
      expect(sameBreakpointFile(a, a, policy, 'win32')).toBe(true);
      const groups = groupBreakpointsByFile(
        [{ id: '1', file: a, line: 2 }, { id: '2', file: b, line: 3 }],
        policy,
        (f) => f,
        'win32'
      );
      expect(groups).toHaveLength(2);
    }
  });
});

describe('JsDebugAdapterPolicy.performHandshake grouping (issue #1619)', () => {
  function makeHandshakeHarness(bps: Breakpoint[]) {
    const emitter = new EventEmitter();
    const calls: Array<{ command: string; args: unknown }> = [];
    const proxyManager = {
      isRunning: () => true,
      sendDapRequest: vi.fn(async (command: string, args?: unknown) => {
        calls.push({ command, args });
        if (command === 'initialize') {
          queueMicrotask(() => emitter.emit('dap-event', 'initialized', {}));
        }
        return { success: true, body: {} } as never;
      }),
      on: (event: 'dap-event', listener: (event: string, body: unknown) => void) => emitter.on(event, listener),
      removeListener: (event: 'dap-event', listener: (event: string, body: unknown) => void) =>
        emitter.removeListener(event, listener)
    };
    const context: HandshakeContext = {
      proxyManager,
      sessionId: 'sess-1619',
      scriptPath: bps[0].file,
      breakpoints: new Map(bps.map((bp) => [bp.id, bp]))
    };
    return { context, calls };
  }

  it('sends one setBreakpoints request containing both entries under one spelling on win32', async () => {
    const bps: Breakpoint[] = [
      { id: 'bp-1', file: 'C:\\proj\\tmp\\x\\test.cjs', line: 2, logMessage: 'A-line2', verified: false },
      { id: 'bp-2', file: 'C:\\proj\\TMP\\X\\test.cjs', line: 3, logMessage: 'B-line3', verified: false }
    ];
    const { context, calls } = makeHandshakeHarness(bps);

    await withPlatform('win32', () => JsDebugAdapterPolicy.performHandshake!(context));

    const setBpCalls = calls.filter((c) => c.command === 'setBreakpoints');
    expect(setBpCalls).toHaveLength(1);
    const args = setBpCalls[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe('C:\\proj\\tmp\\x\\test.cjs');
    expect(args.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('groups uncollapsed .. and case-variant spellings into one clean wire request when resolveSourcePath is provided', async () => {
    const bps: Breakpoint[] = [
      { id: 'bp-1', file: 'C:\\proj\\sub\\x\\..\\x\\test.cjs', line: 2, verified: false },
      { id: 'bp-2', file: 'C:\\proj\\SUB\\x\\..\\x\\test.cjs', line: 3, verified: false }
    ];
    const { context, calls } = makeHandshakeHarness(bps);
    context.resolveSourcePath = (f) => nodePath.win32.resolve(f);

    await withPlatform('win32', () => JsDebugAdapterPolicy.performHandshake!(context));

    const setBpCalls = calls.filter((c) => c.command === 'setBreakpoints');
    expect(setBpCalls).toHaveLength(1);
    const args = setBpCalls[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe('C:\\proj\\sub\\x\\test.cjs');
    expect(args.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('groups an uncollapsed .. spelling and a clean second spelling into one [2, 3] handshake request', async () => {
    const bps: Breakpoint[] = [
      { id: 'bp-1', file: 'C:\\proj\\sub\\x\\..\\x\\test.cjs', line: 2, verified: false },
      { id: 'bp-2', file: 'C:\\proj\\sub\\x\\test.cjs', line: 3, verified: false }
    ];
    const { context, calls } = makeHandshakeHarness(bps);
    context.resolveSourcePath = (f) => nodePath.win32.resolve(f);

    await withPlatform('win32', () => JsDebugAdapterPolicy.performHandshake!(context));

    const setBpCalls = calls.filter((c) => c.command === 'setBreakpoints');
    expect(setBpCalls).toHaveLength(1);
    const args = setBpCalls[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe('C:\\proj\\sub\\x\\test.cjs');
    expect(args.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('keeps an uncollapsed .. spelling separate from the clean spelling when resolveSourcePath is omitted', async () => {
    const bps: Breakpoint[] = [
      { id: 'bp-1', file: 'C:\\proj\\sub\\x\\..\\x\\test.cjs', line: 2, verified: false },
      { id: 'bp-2', file: 'C:\\proj\\sub\\x\\test.cjs', line: 3, verified: false }
    ];
    const { context, calls } = makeHandshakeHarness(bps);

    await withPlatform('win32', () => JsDebugAdapterPolicy.performHandshake!(context));

    const setBpCalls = calls.filter((c) => c.command === 'setBreakpoints');
    expect(setBpCalls).toHaveLength(2);
    expect((setBpCalls[0].args as { source: { path: string } }).source.path).toBe('C:\\proj\\sub\\x\\..\\x\\test.cjs');
    expect((setBpCalls[1].args as { source: { path: string } }).source.path).toBe('C:\\proj\\sub\\x\\test.cjs');
  });

  it('keeps two setBreakpoints requests for distinct-cased paths on linux', async () => {
    const bps: Breakpoint[] = [
      { id: 'bp-1', file: '/proj/tmp/x/test.cjs', line: 2, logMessage: 'A-line2', verified: false },
      { id: 'bp-2', file: '/proj/TMP/X/test.cjs', line: 3, logMessage: 'B-line3', verified: false }
    ];
    const { context, calls } = makeHandshakeHarness(bps);

    await withPlatform('linux', () => JsDebugAdapterPolicy.performHandshake!(context));

    const setBpCalls = calls.filter((c) => c.command === 'setBreakpoints');
    expect(setBpCalls).toHaveLength(2);
  });
});

describe('BreakpointController with JsDebugAdapterPolicy (win32 key) vs non-JS policies (issue #1619)', () => {
  const SPELLING_1 = 'C:\\proj\\tmp\\x\\test.cjs';
  const SPELLING_2 = 'C:\\proj\\TMP\\X\\test.cjs';

  function makeControllerHarness(
    language: DebugLanguage,
    policy: AdapterPolicy,
    initialState: SessionState = SessionState.PAUSED
  ) {
    const sent: Array<{ command: string; args: unknown }> = [];
    const stateListeners: Array<() => void> = [];
    let nextAdapterId = 100;
    const proxyManager = {
      isRunning: () => true,
      sendDapRequest: vi.fn(async (command: string, args: unknown) => {
        sent.push({ command, args });
        if (command === 'setBreakpoints') {
          const bps = ((args as { breakpoints?: Array<{ line: number }> })?.breakpoints ?? []);
          return {
            success: true,
            body: {
              breakpoints: bps.map((bp) => ({
                id: nextAdapterId++,
                verified: true,
                line: bp.line
              }))
            }
          };
        }
        return { success: true, body: {} };
      })
    };

    const session = {
      id: 'sess-1',
      name: 'test-session',
      language,
      state: initialState,
      breakpoints: new Map<string, Breakpoint>(),
      functionBreakpoints: new Map(),
      proxyManager,
      proxyGeneration: 1,
      run: {}
    } as unknown as ManagedSession;

    const ctx: BreakpointContext = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      getSession: () => session,
      selectPolicy: () => policy,
      selectStorePolicy: () => policy,
      clientBehaviorOf: () => policy.getDapClientBehavior(),
      onStateChange: (_sid, listener) => {
        stateListeners.push(listener);
        return () => {
          const idx = stateListeners.indexOf(listener);
          if (idx >= 0) stateListeners.splice(idx, 1);
        };
      },
      logpointChecker: () => undefined
    };

    const controller = new BreakpointController(ctx);
    const notifyStateChange = () => {
      for (const listener of [...stateListeners]) listener();
    };
    return { controller, session, sent, notifyStateChange };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('live set under spelling 2 sends both breakpoints under spelling 1', async () => {
    const { controller, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, jsWin32Policy);

    await controller.setBreakpoint('sess-1', { file: SPELLING_1, line: 2, logMessage: 'A-line2' });
    await controller.setBreakpoint('sess-1', { file: SPELLING_2, line: 3, logMessage: 'B-line3' });

    expect(sent).toHaveLength(2);
    const secondArgs = sent[1].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(secondArgs.source.path).toBe(SPELLING_1);
    expect(secondArgs.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('live mixed pair (uncollapsed .. then uppercase clean spelling) sends one list [2, 3]', async () => {
    // Uses host-native absolute paths so dapSourcePath collapses `..` on both
    // Windows and POSIX hosts, verifying sendFile keys dapSourcePath(bp.file)
    // rather than raw bp.file.
    const isWin = process.platform === 'win32';
    const mixedPolicy: AdapterPolicy = isWin
      ? JsDebugAdapterPolicy
      : { ...JsDebugAdapterPolicy, breakpointFileKey: (file: string) => file.toLowerCase() };
    const dotDotFile = isWin ? 'C:\\sub\\x\\..\\x\\f.js' : '/sub/x/../x/f.js';
    const upperCleanFile = isWin ? 'C:\\SUB\\X\\f.js' : '/SUB/X/f.js';
    const expectedWirePath = isWin ? 'C:\\sub\\x\\f.js' : '/sub/x/f.js';

    const { controller, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, mixedPolicy);

    await controller.setBreakpoint('sess-1', { file: dotDotFile, line: 2 });
    await controller.setBreakpoint('sess-1', { file: upperCleanFile, line: 3 });

    expect(sent).toHaveLength(2);
    const secondArgs = sent[1].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(secondArgs.source.path).toBe(expectedWirePath);
    expect(secondArgs.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('resyncAll deduplicates two spellings into one setBreakpoints call', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, jsWin32Policy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: false });
    session.breakpoints.set('bp-2', { id: 'bp-2', file: SPELLING_2, line: 3, sourceLine: 3, verified: false });

    await controller.resyncAll(session);

    expect(sent).toHaveLength(1);
    const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe(SPELLING_1);
    expect(args.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('removeBreakpointsByLocation under spelling 2 removes spelling 1 and re-sends surviving sibling', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, jsWin32Policy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: true });
    session.breakpoints.set('bp-2', { id: 'bp-2', file: SPELLING_1, line: 3, sourceLine: 3, verified: true });

    const res = await controller.removeBreakpointsByLocation('sess-1', SPELLING_2, 2);

    expect(res.removed.map((b) => b.id)).toEqual(['bp-1']);
    expect(session.breakpoints.size).toBe(1);
    expect(sent).toHaveLength(1);
    const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe(SPELLING_1);
    expect(args.breakpoints.map((b) => b.line)).toEqual([3]);
  });

  it('clearBreakpoints scoped to spelling 2 clears breakpoints under spelling 1 and sends one empty list', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, jsWin32Policy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: true });
    session.breakpoints.set('bp-2', { id: 'bp-2', file: SPELLING_2, line: 3, sourceLine: 3, verified: true });

    const res = await controller.clearBreakpoints('sess-1', SPELLING_2);

    expect(res.cleared).toBe(2);
    expect(session.breakpoints.size).toBe(0);
    expect(sent).toHaveLength(1);
    const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.breakpoints).toEqual([]);
  });

  it('held-send sequence under armed pause flushes A:2 and B:3 in one request carrying both lines', async () => {
    const { controller, session, sent, notifyStateChange } = makeControllerHarness(
      DebugLanguage.JAVASCRIPT,
      jsWin32Policy,
      SessionState.RUNNING
    );
    armPauseIntent(session, 'user');

    const resA = await controller.setBreakpoint('sess-1', { file: SPELLING_1, line: 2 });
    const resB = await controller.setBreakpoint('sess-1', { file: SPELLING_2, line: 3 });

    // Nothing sent while the pause is still armed.
    expect(sent).toHaveLength(0);
    expect(resA.warning).toBeDefined();
    expect(resB.warning).toBeDefined();

    // Pause lands: disarm pause intent, move to PAUSED, notify state change, and await the flush.
    clearPauseIntent(session);
    (session as { state: SessionState }).state = SessionState.PAUSED;
    notifyStateChange();
    await controller.heldInFlight('sess-1');

    expect(sent).toHaveLength(1);
    const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe(SPELLING_1);
    expect(args.breakpoints.map((b) => b.line)).toEqual([2, 3]);
    expect(resA.breakpoint.verified).toBe(true);
    expect(resB.breakpoint.verified).toBe(true);
  });

  it('does NOT fold case for non-JS adapters (Python)', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.PYTHON, PythonAdapterPolicy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: true });

    const rem = await controller.removeBreakpointsByLocation('sess-1', SPELLING_2, 2);
    expect(rem.removed).toEqual([]);
    expect(session.breakpoints.size).toBe(1);
    expect(sent).toHaveLength(0);

    const clr = await controller.clearBreakpoints('sess-1', SPELLING_2);
    expect(clr.cleared).toBe(0);
    expect(session.breakpoints.size).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it('scoped remove and clear with clean path find a record stored under an uncollapsed .. path for JS, while Python stays exact', async () => {
    const isWin = process.platform === 'win32';
    const dotDotFile = isWin ? 'C:\\proj\\sub\\x\\..\\x\\test.cjs' : '/proj/sub/x/../x/test.cjs';
    const cleanFile = isWin ? 'C:\\proj\\sub\\x\\test.cjs' : '/proj/sub/x/test.cjs';
    const jsPolicy = isWin ? JsDebugAdapterPolicy : { ...JsDebugAdapterPolicy, breakpointFileKey: (f: string) => f };

    // Remove by location using the clean path finds and removes the uncollapsed record.
    {
      const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, jsPolicy);
      session.breakpoints.set('bp-1', { id: 'bp-1', file: dotDotFile, line: 2, sourceLine: 2, verified: true });

      const rem = await controller.removeBreakpointsByLocation('sess-1', cleanFile, 2);
      expect(rem.removed.map((b) => ({ id: b.id, file: b.file }))).toEqual([{ id: 'bp-1', file: dotDotFile }]);
      expect(session.breakpoints.size).toBe(0);
      expect(sent).toHaveLength(1);
      const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
      expect(args.source.path).toBe(cleanFile);
      expect(args.breakpoints).toEqual([]);
    }

    // Clear scoped to the clean path finds and clears the uncollapsed record while preserving its stored file field.
    {
      const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, jsPolicy);
      session.breakpoints.set('bp-1', { id: 'bp-1', file: dotDotFile, line: 2, sourceLine: 2, verified: true });

      const clr = await controller.clearBreakpoints('sess-1', cleanFile);
      expect(clr.cleared).toBe(1);
      expect(clr.files).toEqual([dotDotFile]);
      expect(session.breakpoints.size).toBe(0);
      expect(sent).toHaveLength(1);
      const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
      expect(args.source.path).toBe(cleanFile);
      expect(args.breakpoints).toEqual([]);
    }

    // Python control (no breakpointFileKey): clean path must NOT match uncollapsed .. record.
    {
      const { controller, session, sent } = makeControllerHarness(DebugLanguage.PYTHON, PythonAdapterPolicy);
      session.breakpoints.set('bp-1', { id: 'bp-1', file: dotDotFile, line: 2, sourceLine: 2, verified: true });

      const rem = await controller.removeBreakpointsByLocation('sess-1', cleanFile, 2);
      expect(rem.removed).toEqual([]);
      expect(session.breakpoints.size).toBe(1);
      expect(sent).toHaveLength(0);

      const clr = await controller.clearBreakpoints('sess-1', cleanFile);
      expect(clr.cleared).toBe(0);
      expect(session.breakpoints.size).toBe(1);
      expect(sent).toHaveLength(0);
    }
  });
});

describe('SessionManagerData.listBreakpoints file-scoped filtering (issue #1619)', () => {
  const SPELLING_1 = 'C:\\proj\\tmp\\x\\test.cjs';
  const SPELLING_2 = 'C:\\proj\\TMP\\X\\test.cjs';

  function runListBreakpoints(policy: AdapterPolicy, filterFile?: string): Breakpoint[] {
    const session = {
      id: 'sess-list',
      language: DebugLanguage.JAVASCRIPT,
      breakpoints: new Map<string, Breakpoint>([
        ['bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: true }],
        ['bp-2', { id: 'bp-2', file: SPELLING_2, line: 3, sourceLine: 3, verified: true }]
      ])
    } as unknown as ManagedSession;

    const fakeThis = {
      _getSessionById: () => session,
      selectPolicy: () => policy
    };
    return SessionManagerData.prototype.listBreakpoints.call(fakeThis, 'sess-list', filterFile);
  }

  it('returns both records (preserving original file fields) when filtering by spelling A or spelling B for js-debug', () => {
    const byA = runListBreakpoints(jsWin32Policy, SPELLING_1);
    const byB = runListBreakpoints(jsWin32Policy, SPELLING_2);

    expect(byA.map((b) => ({ id: b.id, file: b.file, line: b.line }))).toEqual([
      { id: 'bp-1', file: SPELLING_1, line: 2 },
      { id: 'bp-2', file: SPELLING_2, line: 3 }
    ]);
    expect(byB.map((b) => ({ id: b.id, file: b.file, line: b.line }))).toEqual([
      { id: 'bp-1', file: SPELLING_1, line: 2 },
      { id: 'bp-2', file: SPELLING_2, line: 3 }
    ]);
  });

  it('returns only the exact-matching spelling for adapters without breakpointFileKey', () => {
    const byA = runListBreakpoints(PythonAdapterPolicy, SPELLING_1);
    const byB = runListBreakpoints(PythonAdapterPolicy, SPELLING_2);

    expect(byA.map((b) => b.id)).toEqual(['bp-1']);
    expect(byB.map((b) => b.id)).toEqual(['bp-2']);
  });

  it('clean path filter finds a record stored under an uncollapsed .. spelling for js-debug while preserving stored file, and Python stays exact', () => {
    const isWin = process.platform === 'win32';
    const dotDotFile = isWin ? 'C:\\proj\\sub\\x\\..\\x\\test.cjs' : '/proj/sub/x/../x/test.cjs';
    const cleanFile = isWin ? 'C:\\proj\\sub\\x\\test.cjs' : '/proj/sub/x/test.cjs';
    const jsPolicy = isWin ? JsDebugAdapterPolicy : { ...JsDebugAdapterPolicy, breakpointFileKey: (f: string) => f };

    const session = {
      id: 'sess-list-dotdot',
      language: DebugLanguage.JAVASCRIPT,
      breakpoints: new Map<string, Breakpoint>([
        ['bp-1', { id: 'bp-1', file: dotDotFile, line: 2, sourceLine: 2, verified: true }]
      ])
    } as unknown as ManagedSession;

    const listedJs = SessionManagerData.prototype.listBreakpoints.call(
      { _getSessionById: () => session, selectPolicy: () => jsPolicy },
      'sess-list-dotdot',
      cleanFile
    );
    expect(listedJs.map((b) => ({ id: b.id, file: b.file, line: b.line }))).toEqual([
      { id: 'bp-1', file: dotDotFile, line: 2 }
    ]);

    const listedPython = SessionManagerData.prototype.listBreakpoints.call(
      { _getSessionById: () => session, selectPolicy: () => PythonAdapterPolicy },
      'sess-list-dotdot',
      cleanFile
    );
    expect(listedPython).toEqual([]);
  });
});

describe('ChildSessionManager.storeBreakpoints deduplication (issue #1619)', () => {
  it('replaces and clears one stored entry across two spellings on any host (slash-rooted fixtures)', async () => {
    // Slash-rooted paths are absolute on both path.posix and path.win32, so
    // ChildSessionManager.storeBreakpoints never rewrites them through cwd.
    const foldingPolicy: AdapterPolicy = {
      ...JsDebugAdapterPolicy,
      breakpointFileKey: (file: string) => file.toLowerCase()
    };
    const manager = new ChildSessionManager({
      policy: foldingPolicy,
      host: '127.0.0.1',
      port: 9229
    });

    await manager.storeBreakpoints('/proj/tmp/x/test.cjs', [{ line: 2 }]);
    await manager.storeBreakpoints('/proj/TMP/X/test.cjs', [{ line: 2 }, { line: 3 }]);

    const stored = (manager as unknown as { storedBreakpoints: Map<string, Array<{ line: number }>> }).storedBreakpoints;
    expect(stored.size).toBe(1);
    expect(stored.get('/proj/tmp/x/test.cjs')).toEqual([{ line: 2 }, { line: 3 }]);

    await manager.storeBreakpoints('/proj/TMP/X/test.cjs', []);
    expect(stored.size).toBe(0);
  });

  it('does NOT fold relative or drive-relative paths that the parent keeps apart', async () => {
    const manager = new ChildSessionManager({
      policy: jsWin32Policy,
      host: '127.0.0.1',
      port: 9229
    });
    const stored = (manager as unknown as { storedBreakpoints: Map<string, Array<{ line: number }>> }).storedBreakpoints;

    // Relative-path pair: dapSourcePath leaves both untouched, so they never
    // become drive-rooted and stay separate in the mirror.
    await manager.storeBreakpoints('foo/a', [{ line: 2 }]);
    await manager.storeBreakpoints('FOO/a', [{ line: 3 }]);
    expect(stored.size).toBe(2);
    expect(stored.get('foo/a')).toEqual([{ line: 2 }]);
    expect(stored.get('FOO/a')).toEqual([{ line: 3 }]);

    await manager.storeBreakpoints('FOO/a', []);
    expect(stored.size).toBe(1);
    expect(stored.get('foo/a')).toEqual([{ line: 2 }]);

    // Drive-relative pair: likewise not drive-rooted, so never folded.
    await manager.storeBreakpoints('C:X/Y', [{ line: 4 }]);
    await manager.storeBreakpoints('c:x\\y', [{ line: 5 }]);
    expect(stored.size).toBe(3);
    expect(stored.get('C:X/Y')).toEqual([{ line: 4 }]);
    expect(stored.get('c:x\\y')).toEqual([{ line: 5 }]);
  });

  it.skipIf(process.platform !== 'win32')(
    'on win32: shares one wire-form slot across drive-rooted case and .. spellings under JsDebugAdapterPolicy',
    async () => {
      const manager = new ChildSessionManager({
        policy: JsDebugAdapterPolicy,
        host: '127.0.0.1',
        port: 9229
      });
      const stored = (manager as unknown as { storedBreakpoints: Map<string, Array<{ line: number }>> }).storedBreakpoints;

      await manager.storeBreakpoints('C:\\proj\\tmp\\x\\test.cjs', [{ line: 2 }]);
      await manager.storeBreakpoints('C:\\proj\\TMP\\X\\test.cjs', [{ line: 2 }, { line: 3 }]);
      expect(stored.size).toBe(1);
      expect(stored.get('C:\\proj\\tmp\\x\\test.cjs')).toEqual([{ line: 2 }, { line: 3 }]);

      // With dapSourcePath as the single wire form, an uncollapsed .. path
      // resolves to the same wire slot and clears cleanly with its siblings.
      await manager.storeBreakpoints('C:\\proj\\tmp\\x\\..\\x\\test.cjs', [{ line: 3 }]);
      expect(stored.size).toBe(1);
      expect(stored.get('C:\\proj\\tmp\\x\\test.cjs')).toEqual([{ line: 3 }]);

      await manager.storeBreakpoints('C:\\proj\\TMP\\X\\test.cjs', []);
      expect(stored.size).toBe(0);
    }
  );
});

describe('DebugLauncher and AttachController handshake wire path (issue #1619)', () => {
  class TestableJsSessionManagerOperations extends SessionManagerOperations {
    protected attachVerifyIntervalMs = 5;
    protected attachPauseStopTimeoutMs = 10;
    protected async handleAutoContinue(_sessionId: string): Promise<void> {
      // no-op for unit tests
    }
  }

  function makeOperationsHarness(queuedBp: Breakpoint) {
    const emitter = new EventEmitter();
    const sentRequests: Array<{ command: string; args: unknown }> = [];

    const mockProxyManager = Object.assign(emitter, {
      isRunning: vi.fn().mockReturnValue(true),
      getCurrentThreadId: vi.fn().mockReturnValue(1),
      getPreDetachResume: vi.fn().mockReturnValue(undefined),
      getDetachResult: vi.fn().mockReturnValue(undefined),
      setCurrentThreadId: vi.fn(),
      sendDapRequest: vi.fn(async (command: string, args?: unknown) => {
        sentRequests.push({ command, args });
        if (command === 'initialize') {
          queueMicrotask(() => emitter.emit('dap-event', 'initialized', {}));
          return { success: true, body: {} };
        }
        if (command === 'setBreakpoints') {
          const bps = ((args as { breakpoints?: Array<{ line: number }> })?.breakpoints ?? []);
          return {
            success: true,
            body: {
              breakpoints: bps.map((bp, idx) => ({ id: idx + 1, verified: true, line: bp.line }))
            }
          };
        }
        if (command === 'launch') {
          queueMicrotask(() => emitter.emit('terminated'));
          return { success: true, body: {} };
        }
        if (command === 'threads') {
          return { success: true, body: { threads: [{ id: 1, name: 'main' }] } };
        }
        return { success: true, body: {} };
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined)
    });

    const mockSession: ManagedSession = {
      run: {},
      id: 'js-handshake-session',
      name: 'JS Handshake Session',
      language: DebugLanguage.JAVASCRIPT,
      state: SessionState.CREATED,
      sessionLifecycle: SessionLifecycleState.CREATED,
      proxyManager: undefined,
      breakpoints: new Map([[queuedBp.id, queuedBp]]),
      functionBreakpoints: new Map(),
      createdAt: new Date(),
      updatedAt: new Date(),
      executablePath: undefined
    };

    const mockSessionStore = createPartialSessionStore(mockSession);
    const fileSystem = createMockFileSystem();
    const networkManager = createMockNetworkManager();
    vi.mocked(networkManager.findFreePort).mockResolvedValue(9000);
    const proxyManagerFactory = new MockProxyManagerFactory();
    proxyManagerFactory.createFn = () => mockProxyManager as unknown as IProxyManager;

    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.JAVASCRIPT,
      resolveExecutablePath: async () => 'node',
      buildAdapterCommand: () => ({ command: 'node', args: ['js-debug.js'] })
    }).withAttachSupport({
      transform: () => ({ request: 'attach', host: '127.0.0.1', port: 9229 })
    });

    const adapterRegistry = createMockAdapterRegistry();
    vi.mocked(adapterRegistry.create).mockResolvedValue(adapter);

    const dependencies: SessionManagerDependencies = {
      logger: createMockLogger(),
      fileSystem,
      networkManager,
      environment: createMockEnvironment(),
      adapterRegistry,
      proxyManagerFactory,
      sessionStoreFactory: { create: vi.fn(() => mockSessionStore as unknown as SessionStore) }
    };

    const operations = new TestableJsSessionManagerOperations(
      { logDirBase: '/tmp/logs' },
      dependencies
    );
    return { operations, mockSession, sentRequests };
  }

  it('launcher: first parent setBreakpoints of a launch carries the resolved path for a queued dot-segment breakpoint', async () => {
    const isWin = process.platform === 'win32';
    const dotDotFile = isWin ? 'C:\\proj\\sub\\x\\..\\x\\test.cjs' : '/proj/sub/x/../x/test.cjs';
    const cleanFile = isWin ? 'C:\\proj\\sub\\x\\test.cjs' : '/proj/sub/x/test.cjs';

    const { operations, mockSession, sentRequests } = makeOperationsHarness({
      id: 'bp-1',
      file: dotDotFile,
      line: 2,
      sourceLine: 2,
      verified: false
    });

    await operations.startDebugging(mockSession.id, cleanFile, undefined, { stopOnEntry: false });

    const setBpCalls = sentRequests.filter((c) => c.command === 'setBreakpoints');
    expect(setBpCalls.length).toBeGreaterThanOrEqual(1);
    const firstArgs = setBpCalls[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(firstArgs.source.path).toBe(cleanFile);
    expect(firstArgs.breakpoints.map((b) => b.line)).toEqual([2]);
  });

  it('attach controller: first parent setBreakpoints of an attach carries the resolved path for a queued dot-segment breakpoint', async () => {
    const isWin = process.platform === 'win32';
    const dotDotFile = isWin ? 'C:\\proj\\sub\\x\\..\\x\\test.cjs' : '/proj/sub/x/../x/test.cjs';
    const cleanFile = isWin ? 'C:\\proj\\sub\\x\\test.cjs' : '/proj/sub/x/test.cjs';

    const { operations, mockSession, sentRequests } = makeOperationsHarness({
      id: 'bp-1',
      file: dotDotFile,
      line: 2,
      sourceLine: 2,
      verified: false
    });

    const result = await operations.attachToProcess(mockSession.id, { port: 9229, stopOnEntry: false });
    expect(result.success, result.error).toBe(true);

    const setBpCalls = sentRequests.filter((c) => c.command === 'setBreakpoints');
    expect(setBpCalls.length).toBeGreaterThanOrEqual(1);
    const firstArgs = setBpCalls[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(firstArgs.source.path).toBe(cleanFile);
    expect(firstArgs.breakpoints.map((b) => b.line)).toEqual([2]);
  });
});
