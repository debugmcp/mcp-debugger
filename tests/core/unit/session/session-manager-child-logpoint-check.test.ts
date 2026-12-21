/**
 * A child's logpoints (issue #1334): the parent's check never travels with
 * the copy. The child gets a check of its own, through its root's run and its
 * own report; until that check says otherwise each message goes as written —
 * a child whose interpreter cannot be established clears the inherited wire,
 * it does not merely skip a new rewrite — and no failure of the check fails
 * the adoption.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { PythonAdapterPolicy, DebugLanguage, type AdapterPolicy, type LogMessageChecker, type LogMessageVerdict } from '@debugmcp/shared';
import { createMockDependencies, overridePolicy } from './session-manager-test-utils.js';
import type { LogMessageCheckers } from '../../../../src/session/log-message-checkers.js';

const report = (reportId: string, pid = 4242) => ({
  reportId,
  targetId: String(pid),
  name: `Subprocess ${pid}`,
  configuration: { type: 'python', subProcessId: pid }
});

const ROOT_WIRE = "{f'{x!r}'}";
const ROOT_VERDICT: LogMessageVerdict = { status: 'rewritten', wire: ROOT_WIRE, groups: ['x!r'], percentDoubled: false, note: 'root' };

describe("a child session's logpoints are checked for the child (issue #1334)", () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;
  const config: SessionManagerConfig = { logDirBase: '/tmp/test-sessions', defaultDapLaunchArgs: { stopOnEntry: false, justMyCode: true } };

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    sessionManager = new SessionManager(config, dependencies);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    dependencies.mockProxyManager.reset();
  });

  /** A launched root whose logpoint the root's run rewrote. */
  async function startRoot(): Promise<string> {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
    await sessionManager.setBreakpoint(session.id, { file: '/w/child.py', line: 7, logMessage: '{x!r}' });
    await sessionManager.startDebugging(session.id, 'test.py');
    await vi.runAllTimersAsync();
    for (const bp of sessionManager.getSession(session.id)!.breakpoints.values()) {
      bp.wireLogMessage = ROOT_WIRE;
      bp.logMessageVerdict = ROOT_VERDICT;
    }
    return session.id;
  }

  async function adoptWith(check: (checker: LogMessageChecker | undefined) => Promise<LogMessageVerdict | undefined>) {
    const rootId = await startRoot();
    const seen: Array<LogMessageChecker | undefined> = [];
    overridePolicy(sessionManager, {
      logpoints: {
        ...PythonAdapterPolicy.logpoints,
        validate: async (_message: string, _condition?: string, checker?: LogMessageChecker) => {
          seen.push(checker);
          return check(checker);
        }
      }
    });
    dependencies.mockProxyManager.simulateEvent('child-reported', report('r1'));
    await vi.runAllTimersAsync();
    const childId = sessionManager.getAllSessions().find((s) => s.parentSessionId === rootId)?.id;
    const view = childId ? dependencies.mockProxyManager.childViews.get(childId) : undefined;
    const child = childId ? sessionManager.getSession(childId) : undefined;
    return { rootId, child, view, seen };
  }

  it("sends a child the message as written, not the parent's wire, when the child's policy has no check of its own", async () => {
    // No override: the mock policy has no logpoints.validate, so nothing checks the child, and only
    // the adoption's clearing of the copy stands between the parent's wire and the child.
    const rootId = await startRoot();
    dependencies.mockProxyManager.simulateEvent('child-reported', report('r1'));
    await vi.runAllTimersAsync();
    const childId = sessionManager.getAllSessions().find((s) => s.parentSessionId === rootId)!.id;
    expect(dependencies.mockProxyManager.childViews.get(childId)?.adoptCalls[0].breakpoints).toEqual([
      expect.objectContaining({ line: 7, logMessage: '{x!r}' })
    ]);
    const [record] = sessionManager.getSession(childId)!.breakpoints.values();
    expect(record.wireLogMessage).toBeUndefined();
    expect(record.logMessageVerdict).toBeUndefined();
  });

  it("replaces the inherited verdict with the child's own when its interpreter cannot be established: the child gets the message as written", async () => {
    const unchecked: LogMessageVerdict = { status: 'unchecked', note: "Not checked (the child's executable could not be looked up); sent as written." };
    const { child, view, rootId } = await adoptWith(async () => unchecked);

    expect(view?.adoptCalls[0].breakpoints).toEqual([expect.objectContaining({ line: 7, logMessage: '{x!r}' })]);
    const [record] = child!.breakpoints.values();
    expect(record.logMessage).toBe('{x!r}');
    expect(record.wireLogMessage).toBeUndefined();
    expect(record.logMessageVerdict).toEqual(unchecked);
    // The parent's own record is untouched.
    const [parentRecord] = sessionManager.getSession(rootId)!.breakpoints.values();
    expect(parentRecord.wireLogMessage).toBe(ROOT_WIRE);
  });

  it("asks through the root's run with the child's own report, and sends the child the wire its check produced", async () => {
    const { view, seen, child } = await adoptWith(async () => ROOT_VERDICT);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.child).toEqual({ targetId: '4242', configuration: { type: 'python', subProcessId: 4242 } });
    expect(view?.adoptCalls[0].breakpoints).toEqual([expect.objectContaining({ line: 7, logMessage: ROOT_WIRE })]);
    expect([...child!.breakpoints.values()][0].wireLogMessage).toBe(ROOT_WIRE);
  });

  it('adopts the child with the message as written when the check throws: no failure of the check fails the adoption', async () => {
    const { view, child } = await adoptWith(async () => {
      throw new Error('checker crashed');
    });

    expect(child).toBeDefined();
    expect(view?.adoptCalls[0].breakpoints).toEqual([expect.objectContaining({ logMessage: '{x!r}' })]);
    expect(dependencies.mockProxyManager.dapRequestCalls.filter((c) => c.command === 'childRelease')).toHaveLength(0);
  });

  /** A policy that, like the Python one, says "not checked" with the handle's reason when its question gets no answer. */
  const consulting = vi.fn(async (_message: string, _condition?: string, checker?: LogMessageChecker): Promise<LogMessageVerdict | undefined> => {
    if (!checker) return undefined;
    const reply = await checker.ask({ key: 'probe', args: [] }, {});
    return reply.ok ? ROOT_VERDICT : { status: 'unchecked', note: `Not checked (${reply.cause}); sent as written.` };
  });

  /** The policy the breakpoint controller reads (the facade's), beside the store's the adoption reads. */
  function overrideBothPolicies(overrides: Partial<AdapterPolicy>): void {
    overridePolicy(sessionManager, overrides);
    const facade = sessionManager as unknown as { selectPolicy(language: string): AdapterPolicy };
    const original = facade.selectPolicy.bind(facade);
    vi.spyOn(facade, 'selectPolicy').mockImplementation((language: string) => ({ ...original(language), ...overrides }));
  }

  const checkersOf = (manager: SessionManager) =>
    (manager as unknown as { logMessageCheckers: LogMessageCheckers }).logMessageCheckers;

  it('says why a child adopted after its run ended is not checked, and sends it the message as written', async () => {
    const rootId = await startRoot();
    overridePolicy(sessionManager, { logpoints: { ...PythonAdapterPolicy.logpoints, validate: consulting } });
    // The run ended (its checkers are gone) while the worker still reports a child.
    await checkersOf(sessionManager).endRun(rootId, 'the run ended in this test');
    dependencies.mockProxyManager.simulateEvent('child-reported', report('r1'));
    await vi.runAllTimersAsync();
    const childId = sessionManager.getAllSessions().find((s) => s.parentSessionId === rootId)!.id;

    expect(dependencies.mockProxyManager.childViews.get(childId)?.adoptCalls[0].breakpoints).toEqual([
      expect.objectContaining({ logMessage: '{x!r}' })
    ]);
    const [record] = sessionManager.getSession(childId)!.breakpoints.values();
    expect(record.wireLogMessage).toBeUndefined();
    expect(record.logMessageVerdict).toEqual({ status: 'unchecked', note: 'Not checked (the run ended in this test); sent as written.' });
  });

  it("keeps the tree's run while a child is being debugged: it ends when the root and every child have ended", async () => {
    const { rootId, child } = await adoptWith(async () => ROOT_VERDICT);
    const checkers = checkersOf(sessionManager);
    const generation = checkers.currentGeneration(rootId);
    expect(generation).toBeDefined();

    dependencies.mockProxyManager.simulateEvent('terminated');
    await vi.runAllTimersAsync();
    expect(sessionManager.getSession(rootId)!.state).toBe('stopped');
    expect(sessionManager.getSession(child!.id)!.state).not.toBe('stopped');
    expect(checkers.currentGeneration(rootId)).toBe(generation);

    // A logpoint set on the surviving child is checked through the tree's run, not sent unmarked.
    const seen: Array<LogMessageChecker | undefined> = [];
    overrideBothPolicies({
      logpoints: {
        ...PythonAdapterPolicy.logpoints,
        validate: async (_m: string, _c?: string, checker?: LogMessageChecker) => {
          seen.push(checker);
          return ROOT_VERDICT;
        }
      }
    });
    await sessionManager.setBreakpoint(child!.id, { file: '/w/child.py', line: 9, logMessage: '{x!r} later' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.child).toEqual({ targetId: '4242', configuration: { type: 'python', subProcessId: 4242 } });
    const later = [...sessionManager.getSession(child!.id)!.breakpoints.values()].find((bp) => bp.line === 9)!;
    expect(later.logMessageVerdict).toEqual(ROOT_VERDICT);

    dependencies.mockProxyManager.childViews.get(child!.id)!.simulateEvent('terminated');
    await vi.runAllTimersAsync();
    expect(checkers.currentGeneration(rootId)).toBeUndefined();
    expect(checkers.endedBecause(rootId)).toBe('the program and every child process it started have ended');
  });

  it("says why a child's logpoint is not checked when the tree's run ends while the child is being adopted", async () => {
    const rootId = await startRoot();
    let answer: (verdict: LogMessageVerdict) => void = () => undefined;
    overridePolicy(sessionManager, {
      logpoints: { ...PythonAdapterPolicy.logpoints, validate: () => new Promise<LogMessageVerdict>((resolve) => { answer = resolve; }) }
    });
    dependencies.mockProxyManager.simulateEvent('child-reported', report('r1'));
    await vi.advanceTimersByTimeAsync(0);
    // The check is under way; the run ends before it answers.
    await checkersOf(sessionManager).endRun(rootId, 'the run ended in this test');
    answer(ROOT_VERDICT);
    await vi.runAllTimersAsync();
    const childId = sessionManager.getAllSessions().find((s) => s.parentSessionId === rootId)!.id;
    const [record] = sessionManager.getSession(childId)!.breakpoints.values();
    expect(record.wireLogMessage).toBeUndefined();
    expect(record.logMessageVerdict).toEqual({
      status: 'unchecked',
      note: 'Not checked (the run it was checked on ended while it was being checked); sent as written.'
    });
    expect(dependencies.mockProxyManager.childViews.get(childId)?.adoptCalls[0].breakpoints).toEqual([
      expect.objectContaining({ logMessage: '{x!r}' })
    ]);
  });

  it('answers the close of the last live child of an ended root only once the tree\'s checkers have stopped', async () => {
    const { rootId, child } = await adoptWith(async () => ROOT_VERDICT);
    dependencies.mockProxyManager.simulateEvent('terminated');
    await vi.runAllTimersAsync();
    expect(sessionManager.getSession(rootId)!.state).toBe('stopped');
    // A checker of the tree still stopping (its grace not over): the child's close must wait for it.
    let stopped: () => void = () => undefined;
    const stopping = new Promise<void>((resolve) => { stopped = resolve; });
    (checkersOf(sessionManager) as unknown as { track(id: string, stop: Promise<void>): Promise<void> }).track(rootId, stopping);
    let closed = false;
    const closing = sessionManager.closeSession(child!.id).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(closed).toBe(false);
    stopped();
    await closing;
    expect(closed).toBe(true);
    // And the close ended the tree's run: the root had ended, and its last live child is gone.
    expect(checkersOf(sessionManager).currentGeneration(rootId)).toBeUndefined();
  });

  it("says why a logpoint set on a child whose report was not kept is not checked", async () => {
    const { child } = await adoptWith(async () => ROOT_VERDICT);
    overrideBothPolicies({ logpoints: { ...PythonAdapterPolicy.logpoints, validate: consulting } });
    delete (child as { childReport?: unknown }).childReport;
    const result = await sessionManager.setBreakpoint(child!.id, { file: '/w/child.py', line: 9, logMessage: '{x!r} later' });
    expect(result.breakpoint.logMessageVerdict).toEqual({
      status: 'unchecked',
      note: "Not checked (the child's report was not kept, so the interpreter it runs on is not known); sent as written."
    });
  });

  it('says why a logpoint set on a live session with no run to check it on is not checked', async () => {
    const rootId = await startRoot();
    overrideBothPolicies({ logpoints: { ...PythonAdapterPolicy.logpoints, validate: consulting } });
    // What start() does first on a restart: the previous run ends before the next one begins.
    await checkersOf(sessionManager).endRun(rootId, 'a new run of this session is starting');
    expect(sessionManager.getSession(rootId)!.state).not.toBe('stopped');
    const result = await sessionManager.setBreakpoint(rootId, { file: '/w/child.py', line: 9, logMessage: '{x!r} later' });
    expect(result.breakpoint.logMessageVerdict).toEqual({
      status: 'unchecked',
      note: 'Not checked (a new run of this session is starting); sent as written.'
    });
  });
});
