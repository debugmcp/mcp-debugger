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
import { DebugLanguage, type LogMessageChecker, type LogMessageVerdict } from '@debugmcp/shared';
import { createMockDependencies, overridePolicy } from './session-manager-test-utils.js';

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
      validateLogMessage: async (_message: string, _condition?: string, checker?: LogMessageChecker) => {
        seen.push(checker);
        return check(checker);
      }
    });
    dependencies.mockProxyManager.simulateEvent('child-reported', report('r1'));
    await vi.runAllTimersAsync();
    const childId = sessionManager.getAllSessions().find((s) => s.parentSessionId === rootId)?.id;
    const view = childId ? dependencies.mockProxyManager.childViews.get(childId) : undefined;
    const child = childId ? sessionManager.getSession(childId) : undefined;
    return { rootId, child, view, seen };
  }

  it("clears the inherited wire when the child's interpreter cannot be established: the child gets the message as written", async () => {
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

  it('gives a child adopted after its run ended no verdict at all: the message goes as written', async () => {
    const rootId = await startRoot();
    const checking = vi.fn(async () => ROOT_VERDICT);
    overridePolicy(sessionManager, { validateLogMessage: checking });
    // The run ended (its checkers are gone) while the worker still reports a child.
    await (sessionManager as unknown as { logMessageCheckers: { endRun(id: string): Promise<void> } }).logMessageCheckers.endRun(rootId);
    dependencies.mockProxyManager.simulateEvent('child-reported', report('r1'));
    await vi.runAllTimersAsync();
    const childId = sessionManager.getAllSessions().find((s) => s.parentSessionId === rootId)!.id;

    expect(checking).not.toHaveBeenCalled();
    expect(dependencies.mockProxyManager.childViews.get(childId)?.adoptCalls[0].breakpoints).toEqual([
      expect.objectContaining({ logMessage: '{x!r}' })
    ]);
  });
});
