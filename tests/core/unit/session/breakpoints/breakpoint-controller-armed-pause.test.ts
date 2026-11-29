/**
 * Issue #1146: nothing that runs code in the target goes out while a pause of
 * ours is armed and no stop has been observed.
 *
 * A pause requested on a program that is executing nothing stays armed in the
 * engine and fires inside the next code that runs there. For js-debug a
 * breakpoint request can be that code: the adapter installs its source-map
 * handler when its breakpoint count rises from zero by evaluating a script in
 * every execution context, and the function-breakpoint bridge evaluates too.
 * Measured on Node 24 with js-debug 1.140: the pause then landed inside the
 * evaluation, js-debug resumed it without reporting it or Node spun a core,
 * and `close_debug_session` did not free the target.
 *
 * So, for a policy that declares it, breakpoint requests wait for the stop:
 * the store takes the change at once, the wire gets it when the session
 * pauses. A policy without the declaration is not held, and neither is any
 * request while nothing is armed.
 *
 * The second half is the answer a re-send gets when the adapter answered but
 * the session that owns the runtime did not: the records carry no verdict
 * from the target, and the answer says so.
 */
import { describe, it, expect, vi } from 'vitest';
import { connectionBehaviorOf } from '../../../../../src/session/connection-behavior.js';
import { SessionState, type Breakpoint, type FunctionBreakpoint } from '@debugmcp/shared';
import { BreakpointController } from '../../../../../src/session/breakpoints/breakpoint-controller.js';
import type { BreakpointContext } from '../../../../../src/session/operations-context.js';
import type { ManagedSession } from '../../../../../src/session/session-store.js';
import { ErrorMessages } from '../../../../../src/utils/error-messages.js';
import { markChildMirrorUnanswered } from '../../../../../src/utils/child-origin-events.js';
import { createMockLogger } from '../../../../test-utils/helpers/test-dependencies.js';
import { setSessionStateForTest } from '../../../../test-utils/helpers/session-state.js';

const FILE = '/app/server.js';
const OTHER = '/app/routes.js';
const HOLDS = { holdsBreakpointsWhilePauseArmed: true };

function harness(policy: unknown = HOLDS) {
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn();
  const sendDapRequest = vi.fn(async (command: string, args?: { breakpoints?: unknown[] }) => ({
    body: { breakpoints: (args?.breakpoints ?? []).map(() => ({ verified: true })) },
    command
  }));
  const session = {
    id: 'sess-1',
    language: 'javascript',
    state: SessionState.RUNNING,
    proxyGeneration: 3,
    proxyManager: { isRunning: () => true, sendDapRequest },
    breakpoints: new Map<string, Breakpoint>(),
    functionBreakpoints: new Map<string, FunctionBreakpoint>()
  } as unknown as ManagedSession;
  const ctx: BreakpointContext = {
    logger: createMockLogger(),
    getSession: vi.fn().mockReturnValue(session),
    selectPolicy: vi.fn().mockReturnValue(policy),
    clientBehaviorOf: (s) => connectionBehaviorOf(s, ctx.selectPolicy(s.language)),
    selectStorePolicy: vi.fn(),
    onStateChange: vi.fn((_sessionId: string, listener: () => void) => {
      listeners.add(listener);
      return () => {
        unsubscribe();
        listeners.delete(listener);
      };
    }),
    logpointChecker: () => undefined
  };
  const controller = new BreakpointController(ctx);
  /** What the core does on a transition: tell the listeners, inside the change. */
  const notify = async () => {
    for (const listener of [...listeners]) listener();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const arm = () => { session.pauseIntent = { id: 9001, generation: 3, source: 'user', armedAt: Date.now() }; };
  const land = async () => {
    session.pauseIntent = undefined;
    session.lastStop = { reason: 'pause' } as ManagedSession['lastStop'];
    setSessionStateForTest(session, SessionState.PAUSED);
    await notify();
  };
  const sent = () => sendDapRequest.mock.calls.map(([command, args]) => {
    const a = args as { source?: { path: string }; breakpoints: Array<{ line?: number; name?: string }> };
    return command === 'setBreakpoints'
      ? `${command} ${a.source?.path} [${a.breakpoints.map((bp) => bp.line).join(',')}]`
      : `${command} [${a.breakpoints.map((bp) => bp.name).join(',')}]`;
  });
  return { controller, session, ctx, sendDapRequest, listeners, unsubscribe, notify, arm, land, sent };
}

describe('breakpoint requests wait for an armed pause (issue #1146)', () => {
  it('holds a line breakpoint set under an armed pause: stored, answered as held, not sent', async () => {
    const { controller, session, arm, sent } = harness();
    arm();

    const result = await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    expect(sent()).toEqual([]);
    expect(result.warning).toBe(ErrorMessages.breakpointHeldForPendingPause);
    expect(result.breakpoint).toMatchObject({ file: FILE, line: 29, verified: false });
    expect(session.breakpoints.size).toBe(1);
  });

  it('sends what it held when the session stops, with a fresh echo, and stamps the answer', async () => {
    const { controller, session, arm, land, sent, sendDapRequest, unsubscribe } = harness();
    arm();
    const { breakpoint } = await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    await land();

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);
    expect(sendDapRequest.mock.calls[0][1]).toMatchObject({ __mcpForceFreshEcho: true });
    expect(session.breakpoints.get(breakpoint.id)?.verified).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('sends each held file once, however many requests named it, and subscribes once', async () => {
    const { controller, ctx, arm, land, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    await controller.setBreakpoint('sess-1', { file: FILE, line: 31 });
    await controller.setBreakpoint('sess-1', { file: OTHER, line: 4 });

    await land();

    expect(ctx.onStateChange).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([`setBreakpoints ${FILE} [29,31]`, `setBreakpoints ${OTHER} [4]`]);
  });

  it('does not lose a removal made while held: the file is sent with its empty set', async () => {
    const { controller, session, arm, land, sent, sendDapRequest } = harness();
    const first = await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);
    sendDapRequest.mockClear();
    arm();

    await controller.removeBreakpoint('sess-1', first.breakpoint.id);
    expect(session.breakpoints.size).toBe(0);
    expect(sent()).toEqual([]);

    await land();

    expect(sent()).toEqual([`setBreakpoints ${FILE} []`]);
  });

  it('holds the function breakpoints too, and sends them after the files', async () => {
    const { controller, arm, land, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    const fn = await controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });
    expect(fn.warning).toBe(ErrorMessages.breakpointHeldForPendingPause);
    expect(sent()).toEqual([]);

    await land();

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`, 'setFunctionBreakpoints [doWork]']);
  });

  it('keeps holding through a state change that leaves the pause armed', async () => {
    const { controller, arm, notify, sent, listeners } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    await notify();

    expect(sent()).toEqual([]);
    expect(listeners.size).toBe(1);
  });

  it('sends what it held when the armed pause is gone without a stop (the adapter resumed it unreported)', async () => {
    const { controller, session, arm, notify, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    session.pauseIntent = undefined;
    await notify();

    expect(session.state).toBe(SessionState.RUNNING);
    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);
  });

  it('drops what it held when the session ended instead', async () => {
    const { controller, session, arm, notify, sent, unsubscribe, listeners } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    session.pauseIntent = undefined;
    setSessionStateForTest(session, SessionState.STOPPED);
    await notify();

    expect(sent()).toEqual([]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('drops what it held when the session was removed', async () => {
    const { controller, ctx, arm, notify, sent, unsubscribe } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    vi.mocked(ctx.getSession).mockImplementation((id: string) => {
      if (id === 'sess-1' && unsubscribe.mock.calls.length === 0 && sent().length === 0) {
        throw new Error('Managed session not found: sess-1');
      }
      throw new Error('unexpected lookup');
    });
    await notify();

    expect(sent()).toEqual([]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    // The entry is gone too, not only its subscription.
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
  });

  it('sends what it held ahead of the next request, when the armed pause ended with no state change', async () => {
    // A refused pause request clears its intent and changes no state: the
    // listener never runs, and the held file must not sit unsent while a
    // request for another file goes out.
    const { controller, session, arm, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    session.pauseIntent = undefined;

    const result = await controller.setBreakpoint('sess-1', { file: OTHER, line: 4 });

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`, `setBreakpoints ${OTHER} [4]`]);
    expect(result.warning).toBeUndefined();
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
  });

  it('sends the held files ahead of a function breakpoint request too', async () => {
    const { controller, session, arm, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    session.pauseIntent = undefined;

    await controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`, 'setFunctionBreakpoints [doWork]']);
  });

  it('says it once when a clear of several files and the functions is held', async () => {
    const { controller, session, arm, sent } = harness();
    session.breakpoints.set('a', { id: 'a', file: FILE, line: 29, verified: true } as Breakpoint);
    session.breakpoints.set('b', { id: 'b', file: OTHER, line: 4, verified: true } as Breakpoint);
    session.functionBreakpoints.set('f', { id: 'f', functionName: 'doWork', verified: true } as FunctionBreakpoint);
    arm();

    const cleared = await controller.clearBreakpoints('sess-1');

    expect(cleared.cleared).toBe(3);
    expect(cleared.warning).toBe(ErrorMessages.breakpointHeldForPendingPause);
    expect(sent()).toEqual([]);
  });

  it('says it once for a re-sync made under the armed pause, and sends nothing', async () => {
    const { controller, session, arm, sent } = harness();
    session.breakpoints.set('a', { id: 'a', file: FILE, line: 29, verified: false } as Breakpoint);
    session.breakpoints.set('b', { id: 'b', file: OTHER, line: 4, verified: false } as Breakpoint);
    session.functionBreakpoints.set('f', { id: 'f', functionName: 'doWork', verified: false } as FunctionBreakpoint);
    arm();

    const outcome = await controller.resyncAll(session, { forceFreshEcho: true });

    expect(outcome.warnings).toEqual([ErrorMessages.breakpointHeldForPendingPause]);
    expect(outcome.functionBreakpointsFailed).toBe(false);
    expect(sent()).toEqual([]);
  });

  it('holds nothing once the pause has landed: a request while paused goes straight out', async () => {
    const { controller, arm, land, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    await land();
    sendDapRequest.mockClear();

    const result = await controller.setBreakpoint('sess-1', { file: FILE, line: 31 });

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29,31]`]);
    expect(result.warning).toBeUndefined();
  });

  it.each([
    ['no pause is armed', HOLDS, (session: ManagedSession) => { session.pauseIntent = undefined; }],
    ['the armed pause belongs to an earlier proxy generation', HOLDS, (session: ManagedSession) => {
      session.pauseIntent = { id: 9002, generation: 2, source: 'user', armedAt: 1 };
    }],
    ['the policy does not declare the hold', {}, (session: ManagedSession) => {
      session.pauseIntent = { id: 9003, generation: 3, source: 'user', armedAt: 1 };
    }],
    ['the policy cannot be selected', undefined, (session: ManagedSession) => {
      session.pauseIntent = { id: 9003, generation: 3, source: 'user', armedAt: 1 };
    }]
  ] as const)('sends at once when %s', async (_name, policy, prepare) => {
    const { controller, session, ctx, sent } = harness(policy);
    if (policy === undefined) {
      vi.mocked(ctx.selectPolicy).mockImplementation(() => { throw new Error('no policy'); });
    }
    prepare(session);

    const result = await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);
    expect(result.warning).toBeUndefined();
    expect(ctx.onStateChange).not.toHaveBeenCalled();
  });
});

describe('a resume does not outrun what was held (issue #1146)', () => {
  // Measured in the Linux image: a client that continued 47 ms after the
  // stop ran the program past a held breakpoint that was not set yet.
  it('has nothing for a resume to wait for when nothing is held', () => {
    const { controller, arm } = harness();
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
    arm();
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
  });

  it('hands a resume the send that is on its way, and it settles when the adapter has answered', async () => {
    const { controller, arm, land, sendDapRequest, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    let answer: ((value: unknown) => void) | undefined;
    sendDapRequest.mockImplementation(() => new Promise((resolve) => { answer = resolve; }) as never);

    await land();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);

    const waiting = controller.heldInFlight('sess-1');
    expect(waiting).toBeInstanceOf(Promise);
    let settled = false;
    void waiting!.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    answer!({ body: { breakpoints: [{ verified: true }] } });
    await waiting;
    expect(settled).toBe(true);
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
  });

  it('starts the send itself when a resume arrives before the state listener has run', async () => {
    const { controller, session, arm, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    // The stop has been recorded, the listener's turn has not come yet.
    session.pauseIntent = undefined;
    session.lastStop = { reason: 'pause' } as ManagedSession['lastStop'];
    setSessionStateForTest(session, SessionState.PAUSED);

    await controller.heldInFlight('sess-1');

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);
  });

  it('sends once when the listener and a resume both ask', async () => {
    const { controller, arm, land, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    const landed = land();
    const waiting = controller.heldInFlight('sess-1');
    await Promise.all([landed, waiting]);

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);
  });

  it('does not keep a resume waiting on a pause that is still armed', async () => {
    const { controller, arm, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    await controller.heldInFlight('sess-1');

    expect(sent()).toEqual([]);
  });
});

describe('held requests go out in turn, and nothing else waits (issue #1146)', () => {
  // The second review found the first version of "send what is held first"
  // could wait on itself and could send under a pause armed meanwhile, so the
  // send of what was held takes a turn in a queue per session, and so does
  // every request that arrives while that queue exists. The third review
  // found the queue had been given to every request: a resume could then
  // overtake a request still waiting its turn behind an unanswered one. With
  // nothing held there is no queue, and a request goes out as it always did.
  const THIRD = '/app/third.js';
  const FOURTH = '/app/fourth.js';

  /** A proxy whose answers the test releases one by one, in the order the requests went out. */
  function deferred(sendDapRequest: ReturnType<typeof harness>['sendDapRequest']) {
    const answers: Array<() => void> = [];
    sendDapRequest.mockImplementation((command: string, args?: { breakpoints?: unknown[] }) =>
      new Promise((resolve) => {
        answers.push(() => resolve({ body: { breakpoints: (args?.breakpoints ?? []).map(() => ({ verified: true })) }, command }));
      }) as never
    );
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    return {
      /** Answer the oldest request still open, then let what waited on it run. */
      async answerNext() {
        const next = answers.shift();
        if (!next) throw new Error('no request is waiting for an answer');
        next();
        await turn();
      },
      open: () => answers.length,
      turn
    };
  }

  it('sends two requests side by side when nothing is held, so a resume sent after them follows both', async () => {
    const { controller, sent, sendDapRequest } = harness();
    const proxy = deferred(sendDapRequest);

    const first = controller.setBreakpoint('sess-1', { file: FILE, line: 29 });
    const second = controller.setBreakpoint('sess-1', { file: OTHER, line: 4 });
    void controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });

    // All on the wire before any is answered, and a resume has nothing to wait for.
    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`, `setBreakpoints ${OTHER} [4]`, 'setFunctionBreakpoints [doWork]']);
    expect(controller.heldInFlight('sess-1')).toBeUndefined();

    while (proxy.open() > 0) {
      await proxy.answerNext();
    }
    await Promise.all([first, second]);
  });

  it('keeps later requests in turn, each behind the one before, while held requests are going out', async () => {
    const { controller, session, arm, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const second = controller.setBreakpoint('sess-1', { file: OTHER, line: 2 });
    const third = controller.setBreakpoint('sess-1', { file: THIRD, line: 3 });
    await proxy.turn();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);
    await proxy.answerNext();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`, `setBreakpoints ${OTHER} [2]`]);
    await proxy.answerNext();
    // The second request has been answered and the third is on the wire: a
    // fourth, arriving now, still waits for the third.
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`, `setBreakpoints ${OTHER} [2]`, `setBreakpoints ${THIRD} [3]`]);
    const fourth = controller.setBreakpoint('sess-1', { file: FOURTH, line: 4 });
    await proxy.turn();
    expect(sent()).toHaveLength(3);
    await proxy.answerNext();
    expect(sent()[3]).toBe(`setBreakpoints ${FOURTH} [4]`);
    await proxy.answerNext();
    await Promise.all([second, third, fourth]);

    // The queue is gone with its last turn: the next request is ordinary again.
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
    void controller.setBreakpoint('sess-1', { file: FILE, line: 8 });
    expect(sent()[4]).toBe(`setBreakpoints ${FILE} [1,8]`);
  });

  it('answers a request from the send of what was held when that send carried its file, whatever was armed since', async () => {
    const { controller, session, arm, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const second = controller.setBreakpoint('sess-1', { file: FILE, line: 9 });
    await proxy.turn();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1,9]`]);
    arm();
    await proxy.answerNext();
    const result = await second;

    // Sent and answered: not "held", and not kept to be sent a second time.
    expect(result.warning).toBeUndefined();
    expect(result.breakpoint.verified).toBe(true);
    session.pauseIntent = undefined;
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1,9]`]);
  });

  it('sends nothing more when the session ends while a held file is being answered', async () => {
    const { controller, session, arm, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    await controller.setBreakpoint('sess-1', { file: OTHER, line: 2 });
    await controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const flush = controller.heldInFlight('sess-1');
    await proxy.turn();
    setSessionStateForTest(session, SessionState.STOPPED);
    await proxy.answerNext();
    await flush;

    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
  });

  it('puts the function set back when a pause is armed while the last held file is being answered', async () => {
    const { controller, session, arm, land, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    await controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const flush = controller.heldInFlight('sess-1');
    await proxy.turn();
    arm();
    await proxy.answerNext();
    await flush;
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);

    const landed = land();
    await proxy.turn();
    await proxy.answerNext();
    await landed;
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`, 'setFunctionBreakpoints [doWork]']);
  });

  it('sends the function set once when the request for it follows a stranded hold of it', async () => {
    const { controller, session, arm, sent } = harness();
    arm();
    await controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });
    session.pauseIntent = undefined;

    const result = await controller.setFunctionBreakpoint('sess-1', { functionName: 'other' });

    expect(sent()).toEqual(['setFunctionBreakpoints [doWork,other]']);
    expect(result.warning).toBeUndefined();
  });

  it('sends nothing to a proxy that is not running', async () => {
    const { controller, session, sent } = harness();
    (session.proxyManager as unknown as { isRunning: () => boolean }).isRunning = () => false;

    const result = await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    expect(sent()).toEqual([]);
    expect(result.warning).toBeUndefined();
    expect(result.breakpoint.verified).toBe(false);
  });

  it('starts an uncontended request in the caller\'s own stack', () => {
    const { controller, sent } = harness();

    void controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    expect(sent()).toEqual([`setBreakpoints ${FILE} [29]`]);
  });

  it('settles every caller when a pause is asked for and lands while a flush is on its way', async () => {
    // The interleaving that hung the first version: two files stranded by a
    // refused pause; a third request starts the flush; while the first file
    // is being answered a new pause is asked for, a fourth request arrives
    // under it, and that pause lands. In the queue the fourth request simply
    // waits its turn, and by then nothing is armed.
    const { controller, session, arm, land, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    await controller.setBreakpoint('sess-1', { file: OTHER, line: 2 });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const third = controller.setBreakpoint('sess-1', { file: THIRD, line: 3 });
    await proxy.turn();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);
    arm();
    const fourth = controller.setBreakpoint('sess-1', { file: FOURTH, line: 4 });
    const landed = land();
    const later = controller.setBreakpoint('sess-1', { file: FILE, line: 7 });

    for (let guard = 0; guard < 20 && sent().length < 5; guard++) {
      if (proxy.open() > 0) await proxy.answerNext(); else await proxy.turn();
    }
    while (proxy.open() > 0) {
      await proxy.answerNext();
    }
    const [, fourthResult] = await Promise.all([third, fourth, landed, later]);

    expect(sent()).toEqual([
      `setBreakpoints ${FILE} [1]`,
      `setBreakpoints ${OTHER} [2]`,
      `setBreakpoints ${THIRD} [3]`,
      `setBreakpoints ${FOURTH} [4]`,
      `setBreakpoints ${FILE} [1,7]`
    ]);
    expect(fourthResult.warning).toBeUndefined();
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
  });

  it('makes a resume wait for held requests that a later request is sending in its own turn', async () => {
    // Held requests stranded by a refused pause go out ahead of the next
    // request, inside that request's turn and with no state change to tell
    // anyone. Their callers were told "sent when the program stops", so a
    // resume that arrives while they are on their way waits for them too.
    const { controller, session, arm, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    await controller.setBreakpoint('sess-1', { file: OTHER, line: 2 });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const third = controller.setBreakpoint('sess-1', { file: THIRD, line: 3 });
    await proxy.turn();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);

    const resume = controller.heldInFlight('sess-1');
    expect(resume).toBeInstanceOf(Promise);
    let resumed = false;
    void resume?.then(() => { resumed = true; });

    await proxy.answerNext();
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`, `setBreakpoints ${OTHER} [2]`]);
    expect(resumed).toBe(false);
    await proxy.answerNext();
    await proxy.answerNext();
    await Promise.all([third, resume]);

    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`, `setBreakpoints ${OTHER} [2]`, `setBreakpoints ${THIRD} [3]`]);
    expect(resumed).toBe(true);
    expect(controller.heldInFlight('sess-1')).toBeUndefined();
  });

  it('holds a request that reaches its turn while a pause is still armed', async () => {
    // The same start, but the new pause does not land: the request that
    // waited behind the flush is held when its turn comes, and so is the
    // rest of the flush.
    const { controller, session, arm, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    await controller.setBreakpoint('sess-1', { file: OTHER, line: 2 });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const third = controller.setBreakpoint('sess-1', { file: THIRD, line: 3 });
    await proxy.turn();
    arm();
    const fourth = controller.setBreakpoint('sess-1', { file: FOURTH, line: 4 });
    await proxy.answerNext();
    const [thirdResult, fourthResult] = await Promise.all([third, fourth]);

    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);
    expect(thirdResult.warning).toBe(ErrorMessages.breakpointHeldForPendingPause);
    expect(fourthResult.warning).toBe(ErrorMessages.breakpointHeldForPendingPause);
  });

  it('holds a request when a pause is armed while the flush ahead of it is being answered', async () => {
    const { controller, session, arm, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const third = controller.setBreakpoint('sess-1', { file: THIRD, line: 3 });
    await proxy.turn();
    arm();
    await proxy.answerNext();
    const result = await third;

    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);
    expect(result.warning).toBe(ErrorMessages.breakpointHeldForPendingPause);
    expect(result.breakpoint.verified).toBe(false);
  });

  it('holds a function breakpoint request the same way', async () => {
    const { controller, session, arm, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const fn = controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });
    await proxy.turn();
    arm();
    await proxy.answerNext();

    expect((await fn).warning).toBe(ErrorMessages.breakpointHeldForPendingPause);
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);
  });

  it('puts the rest back when a pause is armed part-way through a flush', async () => {
    const { controller, session, arm, land, sent, sendDapRequest } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    await controller.setBreakpoint('sess-1', { file: OTHER, line: 2 });
    await controller.setFunctionBreakpoint('sess-1', { functionName: 'doWork' });
    session.pauseIntent = undefined;
    const proxy = deferred(sendDapRequest);

    const flush = controller.heldInFlight('sess-1');
    await proxy.turn();
    arm();
    await proxy.answerNext();
    await flush;
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`]);

    // ...and they go out when that pause lands.
    const landed = land();
    while (proxy.open() > 0 || sent().length < 3) {
      await proxy.turn();
      if (proxy.open() > 0) await proxy.answerNext();
    }
    await landed;
    expect(sent()).toEqual([`setBreakpoints ${FILE} [1]`, `setBreakpoints ${OTHER} [2]`, 'setFunctionBreakpoints [doWork]']);
  });

  it('sends a file once when the request for it follows a stranded hold of the same file', async () => {
    const { controller, session, arm, sent } = harness();
    arm();
    await controller.setBreakpoint('sess-1', { file: FILE, line: 1 });
    session.pauseIntent = undefined;

    const result = await controller.setBreakpoint('sess-1', { file: FILE, line: 9 });

    expect(sent()).toEqual([`setBreakpoints ${FILE} [1,9]`]);
    expect(result.breakpoint.verified).toBe(true);
    expect(result.warning).toBeUndefined();
  });

  it.each([
    ['only files', true, false],
    ['only the function set', false, true]
  ] as const)('says the re-sync was held when %s waited', async (_name, files, functions) => {
    const { controller, session, arm, sent } = harness();
    if (files) session.breakpoints.set('a', { id: 'a', file: FILE, line: 29, verified: false } as Breakpoint);
    if (functions) session.functionBreakpoints.set('f', { id: 'f', functionName: 'doWork', verified: false } as FunctionBreakpoint);
    arm();

    const outcome = await controller.resyncAll(session, { forceFreshEcho: true });

    expect(outcome.warnings).toEqual([ErrorMessages.breakpointHeldForPendingPause]);
    expect(sent()).toEqual([]);
  });
});

describe("a re-send the target session did not answer says so (issue #1146)", () => {
  it('reports the outstanding answer on set_breakpoint and leaves the record unverified', async () => {
    const { controller, sendDapRequest } = harness({ ...HOLDS, getDapClientBehavior: () => ({ mirrorBreakpointsToChild: true }) });
    sendDapRequest.mockImplementation(async () => {
      // The parent session's provisional stub; the child never answered.
      const response = { body: { breakpoints: [{ verified: false, message: 'Unbound breakpoint' }] }, command: 'setBreakpoints' };
      markChildMirrorUnanswered(response);
      return response;
    });

    const result = await controller.setBreakpoint('sess-1', { file: FILE, line: 29 });

    expect(result.warning).toBe(ErrorMessages.breakpointTargetUnanswered('server.js'));
    expect(result.breakpoint.verified).toBe(false);
  });

  it('hands resyncAll the fact, with one sentence naming the files', async () => {
    const { controller, session, sendDapRequest } = harness();
    session.breakpoints.set('a', { id: 'a', file: FILE, line: 29, verified: false } as Breakpoint);
    session.breakpoints.set('b', { id: 'b', file: OTHER, line: 4, verified: false } as Breakpoint);
    sendDapRequest.mockImplementation(async (_command: string, args?: { breakpoints?: unknown[] }) => {
      const response = { body: { breakpoints: (args?.breakpoints ?? []).map(() => ({ verified: false })) }, command: 'setBreakpoints' };
      markChildMirrorUnanswered(response);
      return response;
    });

    const outcome = await controller.resyncAll(session, { forceFreshEcho: true });

    expect(outcome.unanswered).toBe(true);
    expect(outcome.warnings).toEqual([ErrorMessages.breakpointTargetUnanswered('server.js, routes.js')]);
    expect(outcome.functionBreakpointsFailed).toBe(false);
  });

  it('adds nothing when every re-send was answered', async () => {
    const { controller, session } = harness();
    session.breakpoints.set('a', { id: 'a', file: FILE, line: 29, verified: false } as Breakpoint);

    const outcome = await controller.resyncAll(session, { forceFreshEcho: true });

    expect(outcome).toEqual({ warnings: [], functionBreakpointsFailed: false });
  });
});
