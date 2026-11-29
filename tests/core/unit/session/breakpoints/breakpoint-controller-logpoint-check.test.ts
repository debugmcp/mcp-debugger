/**
 * A logpoint set while a run is under way (issue #1334): the run's checker is
 * asked before the record is stored and sent; the record keeps the caller's
 * message; the adapter gets the wire on the set and on every re-send; a
 * verdict from a run that ended while it was asked is not kept, and the record
 * says it was not checked rather than nothing; before any run nothing is
 * checked.
 */
import { describe, it, expect, vi } from 'vitest';
import { connectionBehaviorOf } from '../../../../../src/session/connection-behavior.js';
import { BreakpointController } from '../../../../../src/session/breakpoints/breakpoint-controller.js';
import type { BreakpointContext } from '../../../../../src/session/operations-context.js';
import type { ManagedSession } from '../../../../../src/session/session-store.js';
import type { AdapterPolicy, Breakpoint, LogMessageChecker, LogMessageVerdict } from '@debugmcp/shared';
import { createMockLogger } from '../../../../test-utils/helpers/test-dependencies.js';

const REWRITE: LogMessageVerdict = { status: 'rewritten', wire: "{f'{x!r}'}", groups: ['x!r'], percentDoubled: false, note: 'rewritten' };

function harness(options: { checker?: boolean; current?: () => boolean; verdict?: LogMessageVerdict } = {}) {
  const sendDapRequest = vi.fn(async (_command: string, args: { breakpoints: Array<{ line: number }> }) => ({
    body: { breakpoints: args.breakpoints.map((bp, index) => ({ id: index + 1, verified: true, line: bp.line })) }
  }));
  const session = {
    run: {},
    id: 'sess-1',
    language: 'python',
    state: 'paused',
    proxyManager: { isRunning: () => true, sendDapRequest },
    breakpoints: new Map<string, Breakpoint>(),
    functionBreakpoints: new Map()
  } as unknown as ManagedSession;
  const checker: LogMessageChecker = { ask: vi.fn() };
  const validateLogMessage = vi.fn(async (_message: string, _condition?: string, given?: LogMessageChecker) =>
    given ? options.verdict ?? REWRITE : undefined
  );
  const policy = { name: 'python', validateLogMessage } as unknown as AdapterPolicy;
  const ctx: BreakpointContext = {
    logger: createMockLogger(),
    getSession: vi.fn().mockReturnValue(session),
    selectPolicy: vi.fn().mockReturnValue(policy),
    clientBehaviorOf: (s) => connectionBehaviorOf(s, ctx.selectPolicy(s.language)),
    selectStorePolicy: vi.fn(),
    onStateChange: vi.fn().mockReturnValue(() => undefined),
    logpointChecker: vi.fn(() => (options.checker === false ? undefined : { checker, isCurrent: options.current ?? (() => true) }))
  };
  const sent = () => sendDapRequest.mock.calls.map(([, args]) => args.breakpoints);
  return { controller: new BreakpointController(ctx), session, checker, validateLogMessage, sent };
}

describe('a logpoint set during a run is checked by the run (issue #1334)', () => {
  it('asks the run\'s checker, stores the verdict with the caller\'s message, and sends the wire', async () => {
    const { controller, session, checker, validateLogMessage, sent } = harness();

    const { breakpoint } = await controller.setBreakpoint('sess-1', { file: '/app/a.py', line: 7, logMessage: '{x!r}' });

    expect(validateLogMessage).toHaveBeenCalledWith('{x!r}', undefined, checker);
    expect(breakpoint.logMessage).toBe('{x!r}');
    expect(breakpoint.wireLogMessage).toBe("{f'{x!r}'}");
    expect(breakpoint.logMessageVerdict).toEqual(REWRITE);
    expect(sent()).toEqual([[{ line: 7, logMessage: "{f'{x!r}'}" }]]);
    expect(session.breakpoints.get(breakpoint.id)).toBe(breakpoint);
  });

  it('sends the wire again on every re-send of the file', async () => {
    const { controller, sent } = harness();
    await controller.setBreakpoint('sess-1', { file: '/app/a.py', line: 7, logMessage: '{x!r}' });
    const { breakpoint: other } = await controller.setBreakpoint('sess-1', { file: '/app/a.py', line: 9 });
    await controller.removeBreakpoint('sess-1', other.id);

    expect(sent()).toEqual([
      [{ line: 7, logMessage: "{f'{x!r}'}" }],
      [{ line: 7, logMessage: "{f'{x!r}'}" }, { line: 9 }],
      [{ line: 7, logMessage: "{f'{x!r}'}" }]
    ]);
  });

  it('keeps no verdict of an ended run: the message goes as written, and the record says it was not checked and why', async () => {
    const { controller, sent } = harness({ current: () => false });

    const { breakpoint } = await controller.setBreakpoint('sess-1', { file: '/app/a.py', line: 7, logMessage: '{x!r}' });

    expect(breakpoint.wireLogMessage).toBeUndefined();
    expect(breakpoint.logMessageVerdict).toEqual({
      status: 'unchecked',
      note: 'Not checked (the run it was checked on ended while it was being checked); sent as written.'
    });
    expect(sent()).toEqual([[{ line: 7, logMessage: '{x!r}' }]]);
  });

  it('checks nothing before any run: the launch will', async () => {
    const { controller, validateLogMessage } = harness({ checker: false });

    const { breakpoint } = await controller.setBreakpoint('sess-1', { file: '/app/a.py', line: 7, logMessage: '{x!r}' });

    expect(validateLogMessage).not.toHaveBeenCalled();
    expect(breakpoint.logMessageVerdict).toBeUndefined();
  });

  it('never refuses: a message that cannot run is stored and sent as written, with the verdict', async () => {
    const fails: LogMessageVerdict = { status: 'fails', note: 'cannot run' };
    const { controller, sent } = harness({ verdict: fails });

    const { breakpoint } = await controller.setBreakpoint('sess-1', { file: '/app/a.py', line: 7, logMessage: "{d['}']}" });

    expect(breakpoint.logMessageVerdict).toEqual(fails);
    expect(breakpoint.wireLogMessage).toBeUndefined();
    expect(sent()).toEqual([[{ line: 7, logMessage: "{d['}']}" }]]);
  });

  it('checks nothing for a plain breakpoint', async () => {
    const { controller, validateLogMessage } = harness();
    await controller.setBreakpoint('sess-1', { file: '/app/a.py', line: 7 });
    expect(validateLogMessage).not.toHaveBeenCalled();
  });
});
