/**
 * Unit tests for issue #1464: per-run recording of whether a program target
 * ever connected to the adapter (`Run`, `runFactsOf`), session-store
 * projection, run-to-completion summary, and unbound-at-exit warning.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { DebugLanguage, SessionState } from '@debugmcp/shared';
import { SessionStore, type ManagedSession } from '../../../../src/session/session-store.js';
import { resetProgramTargetTracking, runFactsOf } from '../../../../src/session/run-facts.js';
import { proxyLogPathFor } from '../../../../src/proxy/session-log-layout.js';
import {
  buildRunToCompletionSummary,
  buildUnboundBreakpointExitWarning
} from '../../../../src/session/breakpoints/launch-warnings.js';
import { EndingEvidence } from '../../../../src/session/endings/evidence.js';
import { SessionManager, type SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { createMockDependencies, setMockProxyRunning } from './session-manager-test-utils.js';
import { setSessionStateForTest } from '../../../test-utils/helpers/session-state.js';

const NO_TARGET_PATTERN = /No program target ever connected to the debug adapter, so no breakpoint, entry stop or logpoint could take effect in this run\./;

function makeManaged(fields: Record<string, unknown>): ManagedSession {
  return { run: {}, ...fields } as unknown as ManagedSession;
}

describe('runFactsOf programTargetConnected projection (issue #1464)', () => {
  it('projects programTargetConnected=false when expectsProgramTarget is set on a launch and no target connected', () => {
    const root = makeManaged({ id: 'root', run: { attachMode: false, expectsProgramTarget: true } });
    const facts = runFactsOf(root, (id) => (id === 'root' ? root : undefined));
    expect(facts.programTargetConnected).toBe(false);
  });

  it('projects programTargetConnected=true once recorded on the shared Run (visible from root and child)', () => {
    const root = makeManaged({
      id: 'root',
      run: { attachMode: false, expectsProgramTarget: true, programTargetConnected: true }
    });
    const child = makeManaged({ id: 'child', parentSessionId: 'root', run: root.run });
    const lookup = (id: string) => (id === 'root' ? root : id === 'child' ? child : undefined);

    expect(runFactsOf(root, lookup).programTargetConnected).toBe(true);
    expect(runFactsOf(child, lookup).programTargetConnected).toBe(true);
  });

  it('omits programTargetConnected for attach sessions, launch-shaped attaches, noDebug launches, and runs without expectsProgramTarget', () => {
    const attach = makeManaged({ id: 'a', run: { attachMode: true, expectsProgramTarget: true } });
    const launchShapedAttach = makeManaged({
      id: 'la',
      run: { attachMode: false, programOwnership: 'borrowed', expectsProgramTarget: true }
    });
    const noDebug = makeManaged({ id: 'n', run: { attachMode: false, expectsProgramTarget: true, launchDebuggerOff: true } });
    const other = makeManaged({ id: 'o', run: { attachMode: false } });

    expect(runFactsOf(attach, () => attach)).not.toHaveProperty('programTargetConnected');
    expect(runFactsOf(launchShapedAttach, () => launchShapedAttach)).not.toHaveProperty('programTargetConnected');
    expect(runFactsOf(noDebug, () => noDebug)).not.toHaveProperty('programTargetConnected');
    expect(runFactsOf(other, () => other)).not.toHaveProperty('programTargetConnected');
  });

  it('resetProgramTargetTracking clears both expectsProgramTarget and programTargetConnected', () => {
    const run: { expectsProgramTarget?: boolean; programTargetConnected?: boolean } = {
      expectsProgramTarget: true,
      programTargetConnected: true
    };
    resetProgramTargetTracking(run);
    expect(run.expectsProgramTarget).toBeUndefined();
    expect(run.programTargetConnected).toBeUndefined();
  });
});

describe('buildRunToCompletionSummary & buildUnboundBreakpointExitWarning when no program target connected (issue #1464)', () => {
  const facts = (session: { id?: string; logDir?: string; run?: Record<string, unknown> }) =>
    runFactsOf({ id: session.id ?? 'root-1', logDir: session.logDir, run: (session.run ?? {}) as never }, () => undefined);

  it('explains that no program target connected, withholds unhitBreakpoints, and withholds the unbound exit warning', () => {
    const logDir = path.join('/logs', 'root-1', 'run-1');
    const session = {
      id: 'root-1',
      logDir,
      exitCode: 0,
      breakpoints: new Map([
        ['bp-1', { id: 'bp-1', file: '/work/app.js', line: 2, verified: false }],
        ['lp-1', { id: 'lp-1', file: '/work/app.js', line: 3, verified: false, logMessage: 'y={y}' }]
      ]),
      functionBreakpoints: new Map(),
      adapterCapabilities: { supportsLogPoints: true },
      run: { attachMode: false, expectsProgramTarget: true }
    };

    const summary = buildRunToCompletionSummary(session as never, facts(session));
    expect(summary.summary).toMatch(NO_TARGET_PATTERN);
    expect(summary.summary).not.toMatch(/undebugged/i);
    expect(summary.summary).toContain('The program ran to completion (exit code 0).');
    expect(summary.summary).toContain(`The adapter's log for this run: ${proxyLogPathFor(logDir, 'root-1')}.`);
    expect(summary.data).not.toHaveProperty('unhitBreakpoints');
    expect(summary.data.exitCode).toBe(0);

    const warning = buildUnboundBreakpointExitWarning(session as never, facts(session));
    expect(warning).toBeUndefined();

    // Without a logDir (no proxyLogPath), omit the log pointer instead of printing undefined
    const noLogSession = { ...session, logDir: undefined };
    const noLogSummary = buildRunToCompletionSummary(noLogSession as never, facts(noLogSession));
    expect(noLogSummary.summary).toMatch(NO_TARGET_PATTERN);
    expect(noLogSummary.summary).not.toContain("The adapter's log for this run:");
  });

  it('does not add the no-target sentence when the target connected, for attach, or for noDebug', () => {
    const connectedRun = { attachMode: false, expectsProgramTarget: true, programTargetConnected: true };
    const connected = buildRunToCompletionSummary({
      exitCode: 0,
      breakpoints: new Map([['bp-1', { id: 'bp-1', file: '/work/app.js', line: 2, verified: true }]]),
      functionBreakpoints: new Map(),
      run: connectedRun
    } as never, facts({ run: connectedRun }));
    expect(connected.summary).not.toMatch(/no program target/i);
    expect(connected.data.unhitBreakpoints).toHaveLength(1);

    const noDebugRun = { attachMode: false, expectsProgramTarget: true, launchDebuggerOff: true };
    const noDebug = buildRunToCompletionSummary({
      exitCode: 0,
      breakpoints: new Map(),
      functionBreakpoints: new Map(),
      run: noDebugRun
    } as never, facts({ run: noDebugRun }));
    expect(noDebug.summary).not.toMatch(/no program target/i);

    const attachedRun = { attachMode: true, expectsProgramTarget: true };
    const attached = buildRunToCompletionSummary({
      exitCode: 0,
      breakpoints: new Map(),
      functionBreakpoints: new Map(),
      run: attachedRun
    } as never, facts({ run: attachedRun }));
    expect(attached.summary).not.toMatch(/no program target/i);

    const launchShapedAttachRun = { attachMode: false, programOwnership: 'borrowed', expectsProgramTarget: true };
    const launchShapedAttach = buildRunToCompletionSummary({
      exitCode: 0,
      breakpoints: new Map(),
      functionBreakpoints: new Map(),
      run: launchShapedAttachRun
    } as never, facts({ run: launchShapedAttachRun }));
    expect(launchShapedAttach.summary).not.toMatch(/no program target/i);
  });

  it('rewords the unbound-at-exit warning for logpoints when a target DID connect instead of saying "without stopping there"', () => {
    const connectedRun = { attachMode: false, expectsProgramTarget: true, programTargetConnected: true };
    const logpointOnly = buildUnboundBreakpointExitWarning({
      breakpoints: new Map([
        ['lp-1', { id: 'lp-1', file: '/work/app.js', line: 3, verified: false, logMessage: 'y={y}' }]
      ]),
      run: connectedRun
    } as never, facts({ run: connectedRun }));
    expect(logpointOnly).toBeDefined();
    expect(logpointOnly).toContain('1 logpoint(s) never bound');
    expect(logpointOnly).not.toContain('without stopping there');

    const mixed = buildUnboundBreakpointExitWarning({
      breakpoints: new Map([
        ['bp-1', { id: 'bp-1', file: '/work/app.js', line: 2, verified: false }],
        ['lp-1', { id: 'lp-1', file: '/work/app.js', line: 3, verified: false, logMessage: 'y={y}' }]
      ]),
      run: connectedRun
    } as never, facts({ run: connectedRun }));
    expect(mixed).toBeDefined();
    expect(mixed).toContain('without stopping or logging there');
    expect(mixed).not.toContain('without stopping there');
  });
});

describe('SessionStore.getAll() programEnd.note when no program target connected (issue #1464)', () => {
  it('projects programEnd.note on a STOPPED row whose run ended without a target connecting', () => {
    const store = new SessionStore();
    const created = store.createSession({ language: DebugLanguage.JAVASCRIPT });
    const managed = store.get(created.id)!;
    const ending = new EndingEvidence();
    ending.observe({ kind: 'exited', code: 0 });
    managed.ending = ending;
    managed.exitCode = 0;
    managed.run.expectsProgramTarget = true;
    setSessionStateForTest(managed, SessionState.STOPPED);

    const listed = store.getAll().find((s) => s.id === created.id)!;
    expect(listed.programEnd?.note).toMatch(NO_TARGET_PATTERN);

    // Also projects programEnd when ending evidence is absent on a STOPPED no-target row
    managed.ending = undefined;
    const withoutEnding = store.getAll().find((s) => s.id === created.id)!;
    expect(withoutEnding.programEnd?.note).toMatch(NO_TARGET_PATTERN);
    managed.ending = ending;

    // Once connected, no note is projected
    managed.run.programTargetConnected = true;
    const connectedListed = store.getAll().find((s) => s.id === created.id)!;
    expect(connectedListed.programEnd?.note ?? '').not.toMatch(/no program target/i);

    // On ERROR or RUNNING states, no note is projected even when not connected
    managed.run.programTargetConnected = undefined;
    setSessionStateForTest(managed, SessionState.ERROR);
    expect(store.getAll().find((s) => s.id === created.id)!.programEnd?.note ?? '').not.toMatch(/no program target/i);
    setSessionStateForTest(managed, SessionState.RUNNING);
    expect(store.getAll().find((s) => s.id === created.id)!.programEnd?.note ?? '').not.toMatch(/no program target/i);
  });
});

describe('SessionManager JavaScript launch recording of programTargetConnected (issue #1464)', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    const config: SessionManagerConfig = {
      logDirBase: '/tmp/test-sessions',
      defaultDapLaunchArgs: { stopOnEntry: false, justMyCode: true }
    };
    sessionManager = new SessionManager(config, dependencies);
  });

  afterEach(async () => {
    await sessionManager.closeAllSessions();
    vi.useRealTimers();
  });

  function setupJsHandshake(): void {
    dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
      if (command === 'initialize') {
        dependencies.mockProxyManager.simulateEvent('dap-event', 'initialized', {});
      }
      return { success: true };
    });
  }

  it('reports no-target-connected when a JS launch exits without program-target-connected or adapter-configured', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.JAVASCRIPT });
    await sessionManager.setBreakpoint(session.id, { file: '/work/app.js', line: 2 });
    await sessionManager.setBreakpoint(session.id, { file: '/work/app.js', line: 3, logMessage: 'y={y}' });
    setupJsHandshake();
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;

    const startPromise = sessionManager.startDebugging(session.id, '/work/app.js', [], { stopOnEntry: true });
    await vi.runAllTimersAsync();
    const result = await startPromise;

    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.STOPPED);
    expect(result.data?.message).toMatch(NO_TARGET_PATTERN);
    expect(result.data?.message).toContain(`The adapter's log for this run:`);
    expect(result.data?.warning ?? '').not.toMatch(/never bound/);
    expect(result.data).not.toHaveProperty('unhitBreakpoints');

    const managed = sessionManager.getSession(session.id)!;
    expect(runFactsOf(managed, (id) => sessionManager.getSession(id)).programTargetConnected).toBe(false);
  });

  it('records programTargetConnected=true when program-target-connected arrives before exit', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.JAVASCRIPT });
    await sessionManager.setBreakpoint(session.id, { file: '/work/app.js', line: 2 });
    setupJsHandshake();
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('program-target-connected' as any);
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;

    const startPromise = sessionManager.startDebugging(session.id, '/work/app.js', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    const result = await startPromise;

    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.STOPPED);
    expect(result.data?.message).not.toMatch(/no program target/i);

    const managed = sessionManager.getSession(session.id)!;
    expect(runFactsOf(managed, (id) => sessionManager.getSession(id)).programTargetConnected).toBe(true);
  });

  it('does not flag a noDebug JavaScript launch that ends without a target', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.JAVASCRIPT });
    setupJsHandshake();
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;

    const startPromise = sessionManager.startDebugging(session.id, '/work/app.js', [], { noDebug: true });
    await vi.runAllTimersAsync();
    const result = await startPromise;

    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.STOPPED);
    expect(result.data?.message).not.toMatch(/no program target/i);
  });

  it('reports no-target-connected on wait_for_stop when a JS launch ends after the readiness ceiling', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.JAVASCRIPT });
    await sessionManager.setBreakpoint(session.id, { file: '/work/app.js', line: 2 });
    setupJsHandshake();
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      // Never emits adapter-configured or program-target-connected during launch ceiling
    }) as any;

    const startPromise = sessionManager.startDebugging(session.id, '/work/app.js', [], { stopOnEntry: false });
    await vi.advanceTimersByTimeAsync(31_000);
    const started = await startPromise;
    expect(started.success).toBe(true);
    expect(started.state).toBe(SessionState.INITIALIZING);
    // Program has not ended yet: must not claim it ended undebugged
    expect(started.data?.message ?? '').not.toMatch(/no program target/i);

    const waitPromise = sessionManager.waitForStop(session.id, 10_000);
    dependencies.mockProxyManager.emit('exited', 0);
    await vi.runAllTimersAsync();
    const waited = await waitPromise;

    expect(waited.success).toBe(true);
    expect(waited.state).toBe(SessionState.STOPPED);
    expect(waited.data?.message).toMatch(NO_TARGET_PATTERN);
    expect(waited.data).not.toHaveProperty('unhitBreakpoints');
  });

  it('resets programTargetConnected across launches so a later connected run clears the prior run fact', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.JAVASCRIPT });
    setupJsHandshake();

    // Run 1: never connects
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;
    const run1Promise = sessionManager.startDebugging(session.id, '/work/app.js', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    const run1 = await run1Promise;
    expect(run1.data?.message).toMatch(NO_TARGET_PATTERN);

    // Run 2: connects via adapter-configured (the #704 signal) and exits normally
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('adapter-configured');
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;
    const run2Promise = sessionManager.restartDebugging(session.id);
    await vi.runAllTimersAsync();
    const run2 = await run2Promise;
    expect(run2.success).toBe(true);
    expect(run2.state).toBe(SessionState.STOPPED);
    expect(run2.data?.message).not.toMatch(/no program target/i);
    const managed = sessionManager.getSession(session.id)!;
    expect(runFactsOf(managed, (id) => sessionManager.getSession(id)).programTargetConnected).toBe(true);

    // Run 3: a later relaunch that does NOT connect must clear the prior true and report undebugged
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;
    const run3Promise = sessionManager.restartDebugging(session.id);
    await vi.runAllTimersAsync();
    const run3 = await run3Promise;
    expect(run3.success).toBe(true);
    expect(run3.state).toBe(SessionState.STOPPED);
    expect(run3.data?.message).toMatch(NO_TARGET_PATTERN);
    expect(runFactsOf(managed, (id) => sessionManager.getSession(id)).programTargetConnected).toBe(false);
  });

  it('does not track programTargetConnected for non-pending-target adapters like mock even after adapter-configured', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('adapter-configured');
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;

    const startPromise = sessionManager.startDebugging(session.id, '/work/app.mock', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    const result = await startPromise;

    expect(result.state).toBe(SessionState.STOPPED);
    expect(result.data?.message).not.toMatch(/no program target/i);
    const managed = sessionManager.getSession(session.id)!;
    expect(managed.run.programTargetConnected).toBeUndefined();
    expect(runFactsOf(managed, (id) => sessionManager.getSession(id))).not.toHaveProperty('programTargetConnected');
  });

  it('does not flag a launch-shaped attach (request: attach via start_debugging) that ends without a target', async () => {
    const session = await sessionManager.createSession({ language: DebugLanguage.JAVASCRIPT });
    setupJsHandshake();
    dependencies.mockProxyManager.start = vi.fn().mockImplementation(async (startConfig) => {
      setMockProxyRunning(dependencies.mockProxyManager, true);
      dependencies.mockProxyManager.startCalls.push(startConfig);
      dependencies.mockProxyManager.emit('expects-program-target' as any);
      process.nextTick(() => {
        dependencies.mockProxyManager.emit('exited', 0);
      });
    }) as any;

    const startPromise = sessionManager.startDebugging(
      session.id,
      '/work/app.js',
      [],
      { request: 'attach', port: 9229 } as any
    );
    await vi.runAllTimersAsync();
    const result = await startPromise;

    expect(result.success).toBe(true);
    expect(result.state).toBe(SessionState.STOPPED);
    expect(result.data?.message).not.toMatch(/no program target/i);
    const managed = sessionManager.getSession(session.id)!;
    expect(runFactsOf(managed, (id) => sessionManager.getSession(id))).not.toHaveProperty('programTargetConnected');
  });
});
