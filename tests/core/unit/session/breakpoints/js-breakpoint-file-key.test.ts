/**
 * Unit tests for per-engine breakpoint file identity (issue #1619):
 * - JsDebugAdapterPolicy.breakpointFileKey on Windows vs Linux/macOS
 * - Shared seam helpers (breakpointFileKeyOf, sameBreakpointFile, groupBreakpointsByFile)
 * - JsDebugAdapterPolicy.performHandshake grouping on Windows vs Linux
 * - BreakpointController live sync, resyncAll, remove by id/location, clear, and pause-hold flush
 * - ChildSessionManager.storeBreakpoints deduplication across spellings
 * - Non-JS policies keep exact path identity byte-for-byte
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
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
  SessionState,
  type AdapterPolicy,
  type Breakpoint,
  type HandshakeContext
} from '@debugmcp/shared';
import { BreakpointController } from '../../../../../src/session/breakpoints/breakpoint-controller.js';
import type { BreakpointContext } from '../../../../../src/session/operations-context.js';
import type { ManagedSession } from '../../../../../src/session/session-store.js';
import { ChildSessionManager } from '../../../../../src/proxy/child-session-manager.js';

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

describe('JsDebugAdapterPolicy.breakpointFileKey (issue #1619)', () => {
  it('folds Windows drive, directory, filename case, slashes and relative segments on win32', () => {
    const key = JsDebugAdapterPolicy.breakpointFileKey!;
    const a = key('C:\\Users\\dev\\tmp\\x\\test.cjs', 'win32');
    const b = key('C:\\Users\\dev\\TMP\\X\\test.cjs', 'win32');
    const c = key('c:/users/dev/tmp/./y/../x/TEST.CJS', 'win32');

    expect(a).toBe('c:\\users\\dev\\tmp\\x\\test.cjs');
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('folds UNC paths, file:/// drive URIs, drive-relative and non-Windows paths on win32', () => {
    const key = JsDebugAdapterPolicy.breakpointFileKey!;

    expect(key('\\\\Server\\Share\\Tmp\\a.cjs', 'win32')).toBe(
      key('//server/share/TMP/a.cjs', 'win32')
    );
    expect(key('file:///C:/dir/Tmp/a.cjs', 'win32')).toBe(
      key('file:///c:\\DIR\\tmp\\a.cjs', 'win32')
    );
    expect(key('C:dir/Sub/a.cjs', 'win32')).toBe(
      key('c:DIR\\sub\\a.cjs', 'win32')
    );
    expect(key('/app/Src/a.cjs', 'win32')).toBe('/app/src/a.cjs');
    expect(key('', 'win32')).toBe('');
  });

  it('preserves exact path identity off Windows (linux and darwin)', () => {
    const key = JsDebugAdapterPolicy.breakpointFileKey!;

    for (const platform of ['linux', 'darwin'] as const) {
      expect(key('/dir/tmp/x/test.cjs', platform)).toBe('/dir/tmp/x/test.cjs');
      expect(key('/dir/TMP/X/test.cjs', platform)).toBe('/dir/TMP/X/test.cjs');
      expect(key('/dir/tmp/x/test.cjs', platform)).not.toBe(key('/dir/TMP/X/test.cjs', platform));
      expect(key('C:\\dir\\tmp\\x\\test.cjs', platform)).toBe('C:\\dir\\tmp\\x\\test.cjs');
      expect(key('C:\\dir\\TMP\\X\\test.cjs', platform)).toBe('C:\\dir\\TMP\\X\\test.cjs');
    }
  });
});

describe('shared breakpoint file seam helpers (issue #1619)', () => {
  it('groups two Windows spellings into one group for js-debug and preserves the first spelling', () => {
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

describe('BreakpointController with JsDebugAdapterPolicy on win32 vs non-JS policies (issue #1619)', () => {
  const SPELLING_1 = 'C:\\proj\\tmp\\x\\test.cjs';
  const SPELLING_2 = 'C:\\proj\\TMP\\X\\test.cjs';

  function makeControllerHarness(language: DebugLanguage, policy: AdapterPolicy) {
    const sent: Array<{ command: string; args: unknown }> = [];
    let nextAdapterId = 10;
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
      state: SessionState.PAUSED,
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
      onStateChange: () => () => undefined,
      logpointChecker: () => undefined
    };

    const controller = new BreakpointController(ctx);
    return { controller, session, sent };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('live set under spelling 2 sends both breakpoints under spelling 1 on win32 for js-debug', async () => {
    const { controller, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, JsDebugAdapterPolicy);

    await withPlatform('win32', async () => {
      await controller.setBreakpoint('sess-1', { file: SPELLING_1, line: 2, logMessage: 'A-line2' });
      await controller.setBreakpoint('sess-1', { file: SPELLING_2, line: 3, logMessage: 'B-line3' });
    });

    expect(sent).toHaveLength(2);
    const secondArgs = sent[1].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(secondArgs.source.path).toBe(SPELLING_1);
    expect(secondArgs.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('resyncAll deduplicates two spellings into one setBreakpoints call on win32 for js-debug', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, JsDebugAdapterPolicy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: false });
    session.breakpoints.set('bp-2', { id: 'bp-2', file: SPELLING_2, line: 3, sourceLine: 3, verified: false });

    await withPlatform('win32', () => controller.resyncAll(session));

    expect(sent).toHaveLength(1);
    const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe(SPELLING_1);
    expect(args.breakpoints.map((b) => b.line)).toEqual([2, 3]);
  });

  it('removeBreakpointsByLocation under spelling 2 removes spelling 1 and re-sends surviving sibling on win32', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, JsDebugAdapterPolicy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: true });
    session.breakpoints.set('bp-2', { id: 'bp-2', file: SPELLING_1, line: 3, sourceLine: 3, verified: true });

    const res = await withPlatform('win32', () => controller.removeBreakpointsByLocation('sess-1', SPELLING_2, 2));

    expect(res.removed.map((b) => b.id)).toEqual(['bp-1']);
    expect(session.breakpoints.size).toBe(1);
    expect(sent).toHaveLength(1);
    const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.source.path).toBe(SPELLING_1);
    expect(args.breakpoints.map((b) => b.line)).toEqual([3]);
  });

  it('clearBreakpoints scoped to spelling 2 clears breakpoints under spelling 1 and sends one empty list on win32', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.JAVASCRIPT, JsDebugAdapterPolicy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: true });
    session.breakpoints.set('bp-2', { id: 'bp-2', file: SPELLING_2, line: 3, sourceLine: 3, verified: true });

    const res = await withPlatform('win32', () => controller.clearBreakpoints('sess-1', SPELLING_2));

    expect(res.cleared).toBe(2);
    expect(session.breakpoints.size).toBe(0);
    expect(sent).toHaveLength(1);
    const args = sent[0].args as { source: { path: string }; breakpoints: Array<{ line: number }> };
    expect(args.breakpoints).toEqual([]);
  });

  it('does NOT fold case for non-JS adapters (Python) even on win32', async () => {
    const { controller, session, sent } = makeControllerHarness(DebugLanguage.PYTHON, PythonAdapterPolicy);
    session.breakpoints.set('bp-1', { id: 'bp-1', file: SPELLING_1, line: 2, sourceLine: 2, verified: true });

    const rem = await withPlatform('win32', () => controller.removeBreakpointsByLocation('sess-1', SPELLING_2, 2));
    expect(rem.removed).toEqual([]);
    expect(session.breakpoints.size).toBe(1);
    expect(sent).toHaveLength(0);

    const clr = await withPlatform('win32', () => controller.clearBreakpoints('sess-1', SPELLING_2));
    expect(clr.cleared).toBe(0);
    expect(session.breakpoints.size).toBe(1);
    expect(sent).toHaveLength(0);
  });
});

describe('ChildSessionManager.storeBreakpoints deduplication (issue #1619)', () => {
  it('replaces and clears one stored entry across two Windows spellings for js-debug', async () => {
    const manager = new ChildSessionManager({
      policy: JsDebugAdapterPolicy,
      host: '127.0.0.1',
      port: 9229
    });

    await withPlatform('win32', async () => {
      await manager.storeBreakpoints('C:\\proj\\tmp\\x\\test.cjs', [{ line: 2 }]);
      await manager.storeBreakpoints('C:\\proj\\TMP\\X\\test.cjs', [{ line: 2 }, { line: 3 }]);

      const stored = (manager as unknown as { storedBreakpoints: Map<string, Array<{ line: number }>> }).storedBreakpoints;
      expect(stored.size).toBe(1);
      expect(stored.get('C:\\proj\\tmp\\x\\test.cjs')).toEqual([{ line: 2 }, { line: 3 }]);

      await manager.storeBreakpoints('C:\\proj\\TMP\\X\\test.cjs', []);
      expect(stored.size).toBe(0);
    });
  });
});
