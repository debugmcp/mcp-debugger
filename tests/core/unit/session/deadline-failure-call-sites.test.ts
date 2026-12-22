import { numberStop } from '../../../test-utils/helpers/numbered-stop.js';
/**
 * The callers of the timeout classification pass the failure itself, so a
 * Deadline's end is classified by its class wherever the failure surfaces:
 * the pause, evaluate, hot reload (plain and racing a stop), and the mirror's
 * expose and unexpose. Each case wraps the DeadlineExpired as a cause under
 * wording that would say the opposite, so only the class can decide.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { DeadlineExpired, SessionState } from '@debugmcp/shared';
import { PauseCoordinator } from '../../../../src/session/execution/pause-coordinator.js';
import { ExpressionEvaluator } from '../../../../src/session/inspection/expression-evaluator.js';
import { LiveUpdateController } from '../../../../src/session/live-update/live-update-controller.js';
import { MirrorController } from '../../../../src/session/mirror/mirror-controller.js';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';

const logger = (): Record<'info' | 'debug' | 'warn' | 'error', ReturnType<typeof vi.fn>> =>
  ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() });

afterEach(() => {
  vi.useRealTimers();
});

describe('a pause whose request a Deadline left unanswered', () => {
  it('keeps the pause armed: an unanswered request is not a refusal', async () => {
    const session: Record<string, unknown> = { id: 's1', state: SessionState.RUNNING, proxyGeneration: 7 };
    // Worded as nothing in particular: only the class says it went unanswered.
    const failure = new Error('wrapped', { cause: new DeadlineExpired('budget', 100) });
    const proxy = Object.assign(new EventEmitter(), { sendDapRequest: vi.fn().mockRejectedValue(failure) });
    const coordinator = new PauseCoordinator({
      logger: logger(),
      selectPolicy: () => ({ holdsBreakpointsWhilePauseArmed: true })
    } as never);

    await coordinator.requestPause({ session, proxyManager: proxy, threadId: 1, source: 'user', timeoutMs: 100 } as never);

    expect(session.pauseIntent).toMatchObject({ generation: 7, source: 'user' });
  });
});

describe.each(['evaluate', 'hot reload', 'hot reload racing a stop', 'expose', 'unexpose'] as const)('%s', (site) => {
  it.each(['budget', 'backstop', 'cancelled', 'disposed'] as const)('classifies a Deadline\'s %s end by its class', async (end) => {
    vi.useFakeTimers();
    const timedOut = end === 'budget' || end === 'backstop';
    // The wording says the opposite of the class.
    const failure = new Error(timedOut ? 'wrapped deadline end' : 'request timed out', { cause: new DeadlineExpired(end, 100) });
    const proxy = { isRunning: () => true, sendDapRequest: vi.fn().mockRejectedValue(failure) };
    const session = {
      id: 's1',
      language: 'mock',
      state: site === 'hot reload racing a stop' ? SessionState.RUNNING : SessionState.PAUSED,
      lastStop: { reason: 'breakpoint' },
      proxyManager: proxy
    };
    numberStop(proxy, session.lastStop);
    const ctx = {
      logger: logger(),
      getSession: () => session,
      selectPolicy: () => ({
        liveUpdate: { request: () => ({ command: 'update' }), mayStopDuringUpdate: site === 'hot reload racing a stop' }
      }),
      onStateChange: () => () => {},
      tunables: { launchHoldMs: 1000 }
    } as never;

    let result: { error?: string };
    if (site === 'evaluate') result = await new ExpressionEvaluator(ctx, {} as never).evaluateExpression('s1', 'x', 1);
    else if (site === 'expose') result = await new MirrorController(ctx).exposeSession('s1');
    else if (site === 'unexpose') result = await new MirrorController(ctx).unexposeSession('s1');
    else result = await new LiveUpdateController(ctx, {} as never).hotReload('s1');
    await vi.advanceTimersByTimeAsync(1000);

    expect(result.error).toBeDefined();
    expect(result.error!.endsWith(ErrorMessages.dapRequestTimeoutHint())).toBe(timedOut);
  });
});
