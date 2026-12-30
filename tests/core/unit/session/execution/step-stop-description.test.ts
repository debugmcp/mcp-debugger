/**
 * Issue #1614: a step that ends on another stop (breakpoint, exception, pause)
 * carries that stop's description under the exact same `lastStop` field,
 * filtering, and secret redaction as `wait_for_stop` and `continue_execution`.
 * A step ending on its own `step` stop is unchanged.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DebugLanguage, type AdapterPolicy, type SessionStopInfo } from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { SessionManager } from '../../../../../src/session/session-manager.js';
import type { ExecutionController } from '../../../../../src/session/execution/execution-controller.js';
import { ErrorMessages } from '../../../../../src/utils/error-messages.js';
import { createMockDependencies, createMockEnvironment, overridePolicy } from '../session-manager-test-utils.js';

const SECRET = 'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123';

function makeManager(envOverrides?: Partial<Record<string, string>>) {
  const dependencies = createMockDependencies();
  if (envOverrides) {
    dependencies.environment = createMockEnvironment(envOverrides);
  }
  const sessionManager = new SessionManager(
    { logDirBase: '/tmp/test-step-stop-description' },
    dependencies
  );
  return { sessionManager, dependencies };
}

async function createPausedSession(
  sessionManager: SessionManager,
  dependencies: ReturnType<typeof createMockDependencies>,
  policyOverrides?: Partial<AdapterPolicy>
) {
  if (policyOverrides) {
    overridePolicy(sessionManager, policyOverrides);
  }
  const session = await sessionManager.createSession({
    language: DebugLanguage.MOCK,
    executablePath: 'python'
  });
  await sessionManager.startDebugging(session.id, 'app.py', [], { stopOnEntry: true });
  await vi.runAllTimersAsync();
  dependencies.mockProxyManager.simulateStopped(1, 'entry', { reason: 'entry', threadId: 1 });
  await vi.runAllTimersAsync();
  return session;
}

function stubStepLanding(
  dependencies: ReturnType<typeof createMockDependencies>,
  command: 'next' | 'stepIn' | 'stepOut',
  stopBody: DebugProtocol.StoppedEvent['body'],
  line = 12
) {
  let stackReads = 0;
  dependencies.mockProxyManager.sendDapRequest = vi.fn().mockImplementation(async (sent: string) => {
    if (sent === command) {
      process.nextTick(() => {
        dependencies.mockProxyManager.simulateStopped(stopBody.threadId ?? 1, stopBody.reason, stopBody);
      });
      return { success: true };
    }
    if (sent === 'stackTrace') {
      const currentLine = stackReads++ === 0 ? 10 : line;
      return {
        success: true,
        body: {
          stackFrames: [{ id: 1, name: 'work', source: { path: '/app/Main.java' }, line: currentLine, column: 1 }],
          totalFrames: 1
        }
      };
    }
    if (sent === 'scopes') {
      return { success: true, body: { scopes: [] } };
    }
    return { success: true };
  });
}

describe('step arrival stop description parity with wait_for_stop (issue #1614)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each([
    ['step_over', 'next', 'Stepped over', (m: SessionManager, id: string) => m.stepOver(id)],
    ['step_into', 'stepIn', 'Stepped into', (m: SessionManager, id: string) => m.stepInto(id)],
    ['step_out', 'stepOut', 'Stepped out', (m: SessionManager, id: string) => m.stepOut(id)]
  ] as const)(
    '%s ending on a breakpoint stop with a description carries the exact same lastStop as wait_for_stop',
    async (_tool, command, stepped, runStep) => {
      const { sessionManager, dependencies } = makeManager();
      const session = await createPausedSession(sessionManager, dependencies);
      const description =
        'Condition x == 2 was not evaluated: evaluating it in this frame failed (x). Stopped here instead of passing the breakpoint.';

      stubStepLanding(dependencies, command, {
        reason: 'breakpoint',
        threadId: 1,
        description
      });

      const stepPromise = runStep(sessionManager, session.id);
      await vi.runAllTimersAsync();
      const stepResult = await stepPromise;

      // Read the exact same stop record through waitForStop on the same fixture.
      const waitPromise = sessionManager.waitForStop(session.id, 1000);
      await vi.runAllTimersAsync();
      const waitResult = await waitPromise;

      expect(stepResult.success).toBe(true);
      expect(waitResult.success).toBe(true);
      expect(stepResult.data?.stopReason).toBe('breakpoint');
      expect(stepResult.data?.message).toBe(ErrorMessages.stepStoppedOn(stepped, 'breakpoint'));
      expect(stepResult.data?.message).not.toContain(description);
      expect(stepResult.data?.note).toBeUndefined();
      // Exact parity with wait_for_stop: same field name (`lastStop`) and identical stop record.
      expect(stepResult.data?.lastStop).toBeDefined();
      expect(stepResult.data?.lastStop).toEqual(waitResult.data?.lastStop);
      expect(stepResult.data?.lastStop?.description).toBe(description);
    }
  );

  it('carries js-debug boilerplate breakpoint description unfiltered, matching wait_for_stop', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createPausedSession(sessionManager, dependencies);

    stubStepLanding(dependencies, 'next', {
      reason: 'breakpoint',
      threadId: 1,
      description: 'Paused on breakpoint'
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    const waitPromise = sessionManager.waitForStop(session.id, 1000);
    await vi.runAllTimersAsync();
    const waitResult = await waitPromise;

    expect(stepResult.data?.stopReason).toBe('breakpoint');
    expect(stepResult.data?.lastStop).toEqual(waitResult.data?.lastStop);
    expect(stepResult.data?.lastStop?.description).toBe('Paused on breakpoint');
  });

  it('ending on an exception stop carries the exact same redacted lastStop as wait_for_stop without mutating session.lastStop', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createPausedSession(sessionManager, dependencies);
    const description = `AuthError: token ${SECRET} rejected`;
    const text = `AuthError`;

    stubStepLanding(dependencies, 'next', {
      reason: 'exception',
      threadId: 1,
      description,
      text
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    const waitPromise = sessionManager.waitForStop(session.id, 1000);
    await vi.runAllTimersAsync();
    const waitResult = await waitPromise;

    expect(stepResult.data?.stopReason).toBe('exception');
    expect(stepResult.data?.message).toBe(ErrorMessages.stepStoppedOn('Stepped over', 'exception'));
    expect(stepResult.data?.message).not.toContain('AuthError');
    expect(stepResult.data?.lastStop).toBeDefined();
    expect(stepResult.data?.lastStop).toEqual(waitResult.data?.lastStop);
    expect(stepResult.data?.lastStop?.description).toContain('<redacted:github-pat>');
    expect(stepResult.data?.lastStop?.description).not.toContain(SECRET);
    // One copy of the exception: when lastStop is carried, snapshot omits exception (matching wait_for_stop).
    expect(stepResult.data?.snapshot?.frames).toHaveLength(1);
    expect(waitResult.data?.snapshot?.frames).toHaveLength(1);
    expect(stepResult.data?.snapshot?.exception).toBeUndefined();
    expect(waitResult.data?.snapshot?.exception).toBeUndefined();
    // Stored stop record on the session stays untouched (identity & merge guards).
    expect(sessionManager.getSession(session.id)?.lastStop?.description).toContain(SECRET);
  });

  it('respects DEBUG_MCP_NO_REDACT=1 identically to wait_for_stop', async () => {
    const { sessionManager, dependencies } = makeManager({ DEBUG_MCP_NO_REDACT: '1' });
    const session = await createPausedSession(sessionManager, dependencies);
    const description = `AuthError: token ${SECRET} rejected`;

    stubStepLanding(dependencies, 'next', {
      reason: 'exception',
      threadId: 1,
      description,
      text: 'AuthError'
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    const waitPromise = sessionManager.waitForStop(session.id, 1000);
    await vi.runAllTimersAsync();
    const waitResult = await waitPromise;

    expect(stepResult.data?.lastStop).toEqual(waitResult.data?.lastStop);
    expect(stepResult.data?.lastStop?.description).toBe(description);
  });

  it('keeps carrying lastStop on a non-step stop even when DEBUG_MCP_NO_SNAPSHOT=1', async () => {
    const { sessionManager, dependencies } = makeManager({ DEBUG_MCP_NO_SNAPSHOT: '1' });
    const session = await createPausedSession(sessionManager, dependencies);
    const description = 'Condition x == 2 was not evaluated: missing symbol x. Stopped here instead of passing the breakpoint.';

    stubStepLanding(dependencies, 'next', {
      reason: 'breakpoint',
      threadId: 1,
      description
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    const waitPromise = sessionManager.waitForStop(session.id, 1000);
    await vi.runAllTimersAsync();
    const waitResult = await waitPromise;

    expect(stepResult.data?.snapshot).toBeUndefined();
    expect(stepResult.data?.lastStop).toEqual(waitResult.data?.lastStop);
    expect(stepResult.data?.lastStop?.description).toBe(description);
  });

  it('ending on a normalized pause stop carries rawStopReason and lastStop identical to wait_for_stop', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createPausedSession(sessionManager, dependencies, {
      normalizeStopReason: (reason, body) =>
        reason === 'exception' && /0x80000003/i.test(body?.description ?? '') ? 'pause' : undefined
    });
    const description = 'Exception 0x80000003 encountered at address 0x7ff958103ab0';

    stubStepLanding(dependencies, 'next', {
      reason: 'exception',
      threadId: 1,
      description
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    const waitPromise = sessionManager.waitForStop(session.id, 1000);
    await vi.runAllTimersAsync();
    const waitResult = await waitPromise;

    expect(stepResult.data?.stopReason).toBe('pause');
    expect(stepResult.data?.rawStopReason).toBe('exception');
    expect(stepResult.data?.message).toBe('Stepped over');
    expect(stepResult.data?.lastStop).toEqual(waitResult.data?.lastStop);
    expect(stepResult.data?.lastStop).toMatchObject({
      reason: 'pause',
      rawReason: 'exception',
      description
    });
  });

  it('leaves a step ending on its own step stop unchanged (no stopReason, no lastStop)', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createPausedSession(sessionManager, dependencies);

    stubStepLanding(dependencies, 'next', {
      reason: 'step',
      threadId: 1,
      description: 'returned from BUMP-PARA to VIA-TIMES',
      text: 'Walk finished.'
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    expect(stepResult.success).toBe(true);
    expect(stepResult.data?.stopReason).toBeUndefined();
    expect(stepResult.data?.lastStop).toBeUndefined();
    expect(stepResult.data?.message).toBe('Stepped over. Walk finished.');
    expect(stepResult.data?.note).toBe('returned from BUMP-PARA to VIA-TIMES');
  });

  it('redacts both description and text on an own step stop with default settings', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createPausedSession(sessionManager, dependencies);

    stubStepLanding(dependencies, 'next', {
      reason: 'step',
      threadId: 1,
      description: `returned with token ${SECRET}`,
      text: `walk stopped near ${SECRET}`
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    expect(stepResult.success).toBe(true);
    expect(stepResult.data?.stopReason).toBeUndefined();
    expect(stepResult.data?.lastStop).toBeUndefined();
    expect(stepResult.data?.note).toContain('<redacted:github-pat>');
    expect(stepResult.data?.note).not.toContain(SECRET);
    expect(stepResult.data?.message).toContain('<redacted:github-pat>');
    expect(stepResult.data?.message).not.toContain(SECRET);
    // Stored stop record stays untouched.
    expect(sessionManager.getSession(session.id)?.lastStop?.text).toContain(SECRET);
    expect(sessionManager.getSession(session.id)?.lastStop?.description).toContain(SECRET);
  });

  it('keeps unredacted description and text on an own step stop when DEBUG_MCP_NO_REDACT=1', async () => {
    const { sessionManager, dependencies } = makeManager({ DEBUG_MCP_NO_REDACT: '1' });
    const session = await createPausedSession(sessionManager, dependencies);

    stubStepLanding(dependencies, 'next', {
      reason: 'step',
      threadId: 1,
      description: `returned with token ${SECRET}`,
      text: `walk stopped near ${SECRET}`
    });

    const stepPromise = sessionManager.stepOver(session.id);
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    expect(stepResult.success).toBe(true);
    expect(stepResult.data?.note).toContain(SECRET);
    expect(stepResult.data?.message).toContain(SECRET);
  });

  it('direct executeStep without onLanding also carries redacted lastStop on a non-step stop', async () => {
    const { sessionManager, dependencies } = makeManager();
    const session = await createPausedSession(sessionManager, dependencies);
    const managed = sessionManager.getSession(session.id)!;
    const description = `Condition secret == "${SECRET}" was not evaluated`;

    stubStepLanding(dependencies, 'next', {
      reason: 'breakpoint',
      threadId: 1,
      description
    });

    const execution = (sessionManager as unknown as { execution: ExecutionController }).execution;
    const stepPromise = execution.executeStep(managed, session.id, {
      command: 'next',
      threadId: 1,
      logTag: 'stepOver',
      successMessage: 'Stepped over'
    });
    await vi.runAllTimersAsync();
    const stepResult = await stepPromise;

    const waitPromise = sessionManager.waitForStop(session.id, 1000);
    await vi.runAllTimersAsync();
    const waitResult = await waitPromise;

    expect(stepResult.data?.stopReason).toBe('breakpoint');
    expect(stepResult.data?.lastStop).toEqual(waitResult.data?.lastStop as SessionStopInfo | undefined);
    expect(stepResult.data?.lastStop?.description).toContain('<redacted:github-pat>');
    expect(stepResult.data?.lastStop?.description).not.toContain(SECRET);
  });
});
