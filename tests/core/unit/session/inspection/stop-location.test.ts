/**
 * describeStopLocation — the one landing read behind the pause, step,
 * wait_for_stop and attach answers (issue #904).
 */
import { describe, it, expect, vi } from 'vitest';
import { SessionState } from '@debugmcp/shared';
import { applyStop, pinStop } from '../../../../../src/session/stop-record.js';
import type { StackTraceResult } from '../../../../../src/session/inspection/frame-anchor-resolver.js';
import {
  describeStopLocation,
  landingFields,
  type StopLandingContext
} from '../../../../../src/session/inspection/stop-location.js';

const MAIN = { id: 6, name: 'main', file: '/proj/pause_test.cpp', line: 20, column: 36 };
const IDLE = { id: 0, name: '<anonymous>', file: '<unknown_source>', line: 1, column: 1 };

function result(overrides: Partial<StackTraceResult> = {}): StackTraceResult {
  return { frames: [MAIN], totalFrameCount: 1, hiddenFrameCount: 0, allFramesInternal: false, ...overrides };
}

function context(opts: {
  reason?: string;
  hasBreakpoints?: boolean;
  functionBreakpoint?: boolean;
  logpoint?: boolean;
  supportsLogPoints?: boolean;
  stopThreadId?: number;
  state?: SessionState;
  read?: StackTraceResult | Error;
  stateAfterRead?: SessionState;
}) {
  let state = opts.state ?? SessionState.PAUSED;
  const getStackTraceDetailed = vi.fn(async () => {
    if (opts.stateAfterRead) {
      state = opts.stateAfterRead;
    }
    if (opts.read instanceof Error) {
      throw opts.read;
    }
    return opts.read ?? result();
  });
  const ctx = {
    getStackTraceDetailed,
    getSession: () => ({
      state,
      breakpoints: new Map(opts.hasBreakpoints || opts.logpoint ? [['bp', opts.logpoint ? { logMessage: 'log' } : {}]] : []),
      functionBreakpoints: new Map(opts.functionBreakpoint ? [['fn', {}]] : []),
      adapterCapabilities: { supportsLogPoints: opts.supportsLogPoints },
      lastStop: opts.reason === undefined
        ? undefined
        : { reason: opts.reason, timestamp: 1, ...(opts.stopThreadId !== undefined ? { threadId: opts.stopThreadId } : {}) }
    }),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } as unknown as StopLandingContext;
  return { ctx, getStackTraceDetailed };
}

describe('describeStopLocation (issue #904)', () => {
  it('reads a pause with the readiness option, so an internal-only or frameless thread may be traded for a sibling', async () => {
    const { ctx, getStackTraceDetailed } = context({ reason: 'pause', stopThreadId: 1 });

    await describeStopLocation(ctx, 'sid', 'pause');

    expect(getStackTraceDetailed).toHaveBeenCalledWith('sid', undefined, false, { ensureStackReady: true });
  });

  it.each(['step', 'breakpoint', 'exception', 'entry'])('reads a %s stop plainly: it belongs to its thread', async (reason) => {
    const { ctx, getStackTraceDetailed } = context({ reason, stopThreadId: 1 });

    await describeStopLocation(ctx, 'sid', 'stepOver');

    expect(getStackTraceDetailed).toHaveBeenCalledWith('sid');
  });

  it('answers the first visible frame as location, carrying the read itself for the snapshot (issue #982)', async () => {
    const read = result({ threadId: 1 });
    const { ctx } = context({ reason: 'step', stopThreadId: 1, read });

    const landing = await describeStopLocation(ctx, 'sid', 'stepOver');

    expect(landing).toEqual({ location: { file: '/proj/pause_test.cpp', line: 20, column: 36 }, stackResult: read });
    // The answer's spread stays exactly the three landing fields: the read is internal.
    expect(landingFields(landing)).toEqual({ location: { file: '/proj/pause_test.cpp', line: 20, column: 36 } });
  });

  it('names the thread and passes the note when the resolver anchored off the reported thread', async () => {
    const note = "The stop was reported on thread 20256, whose 4 frames are all internal/runtime (top: 'DbgBreakPoint'); showing thread 15896, which is in 'main'.";
    const read = result({ threadId: 15896, note });
    const { ctx } = context({ reason: 'pause', stopThreadId: 20256, read });

    const landing = await describeStopLocation(ctx, 'sid', 'pause');

    expect(landing).toEqual({ location: { file: '/proj/pause_test.cpp', line: 20, column: 36 }, threadId: 15896, note, stackResult: read });
  });

  it('omits threadId when the answer is on the reported thread, and when the stop named no thread', async () => {
    const same = await describeStopLocation(context({ reason: 'pause', stopThreadId: 7, read: result({ threadId: 7 }) }).ctx, 'sid', 'pause');
    expect(same).not.toHaveProperty('threadId');

    const unnamed = await describeStopLocation(context({ reason: 'pause', read: result({ threadId: 7, note: 'switched' }) }).ctx, 'sid', 'pause');
    expect(unnamed).not.toHaveProperty('threadId');
    expect(unnamed.note).toBe('switched');
  });

  it('says no program frame is active when the shown stack has none, after any resolver note', async () => {
    const { ctx } = context({
      reason: 'pause',
      stopThreadId: 0,
      read: result({ frames: [IDLE], threadId: 0, allFramesInternal: true, noProgramFrame: true })
    });

    const landing = await describeStopLocation(ctx, 'sid', 'pause');

    expect(landing.noProgramFrame).toBe(true);
    expect(landing.location).toEqual({ file: '<unknown_source>', line: 1, column: 1 });
    // One frame, and the note names it: there is no fuller stack to point at (issue #1141).
    expect(landing.note).toBe(
      "No program frame is active on thread 0: the only frame is internal/runtime (top: '<anonymous>' <unknown_source>:1). " +
      'The stop landed outside your code: continue_execution and trigger activity, or set a breakpoint.'
    );
    // The flag stays internal; the answer carries the sentence.
    expect(landingFields(landing)).toEqual({ location: { file: '<unknown_source>', line: 1, column: 1 }, note: landing.note });
  });

  it('points at get_stack_trace when the thread has more frames than the one the answer shows (issue #1141)', async () => {
    const crt = { id: 1027, name: '__tmainCRTStartup', file: '@__tmainCRTStartup', line: 51, column: 0 };
    const { ctx } = context({
      reason: 'step',
      stopThreadId: 12952,
      read: result({ frames: [crt], threadId: 12952, totalFrameCount: 4, hiddenFrameCount: 3, allFramesInternal: true, noProgramFrame: true })
    });

    const landing = await describeStopLocation(ctx, 'sid', 'stepOut');

    expect(landing.note).toBe(
      "No program frame is active on thread 12952: all 4 frames are internal/runtime (top: '__tmainCRTStartup' @__tmainCRTStartup:51). " +
      'The stop landed outside your code: continue_execution and trigger activity, or set a breakpoint; ' +
      'get_stack_trace with includeInternals: true lists the frames.'
    );
  });

  it('keeps the resolver note for a frameless landing while the session is still paused', async () => {
    const note = 'The stopped thread reported no stack frames within 3000ms; the target may be paused in native code.';
    const read = result({ frames: [], totalFrameCount: 0, threadId: 1, note });
    const { ctx } = context({ reason: 'pause', stopThreadId: 1, read });

    const landing = await describeStopLocation(ctx, 'sid', 'pause');

    expect(landing).toEqual({ note, stackResult: read });
  });

  it('surfaces pausedFrameNote on the landing note while paused so callers see internal stops even without snapshots (issue #1181)', async () => {
    const mathMax = { id: 1, name: 'java.lang.Math.max', file: 'java/lang/Math.java', line: 2020, column: 0, unresolvedSource: true as const };
    const pausedFrameNote =
      "Paused inside an internal frame 'java.lang.Math.max' (java/lang/Math.java:2020); kept as frame 0 so locals and evaluate anchor on the actual stop location.";
    const read = result({
      frames: [mathMax, MAIN],
      totalFrameCount: 2,
      threadId: 1,
      pausedFrame: { frame: mathMax, kept: true },
      pausedFrameNote
    });
    const { ctx } = context({ reason: 'step', stopThreadId: 1, read });

    const landing = await describeStopLocation(ctx, 'sid', 'stepInto');

    expect(landing.note).toBe(pausedFrameNote);
    expect(landingFields(landing)).toEqual({
      location: { file: 'java/lang/Math.java', line: 2020, column: 0, unresolvedSource: true },
      note: pausedFrameNote
    });
  });

  it('drops the resolver note once the session left PAUSED under the read, so a "not paused" note never rides on a Paused answer', async () => {
    const read = result({ frames: [], totalFrameCount: 0, note: 'Cannot get stack trace: session is running.' });
    const { ctx } = context({
      reason: 'pause',
      stopThreadId: 1,
      stateAfterRead: SessionState.RUNNING,
      read
    });

    // The read still rides along internally; the snapshot's own PAUSED gate is
    // what keeps it out of any answer for a session that moved on.
    expect(await describeStopLocation(ctx, 'sid', 'pause')).toEqual({ stackResult: read });
  });

  it('answers nothing when the read throws, and logs at debug level', async () => {
    const { ctx } = context({ reason: 'pause', stopThreadId: 1, read: new Error('stackTrace failed') });

    expect(await describeStopLocation(ctx, 'sid', 'pause')).toEqual({});
    expect((ctx.logger.debug as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      expect.stringContaining('Could not capture location'),
      expect.any(Error)
    );
  });
});


it.each([
  { hasBreakpoints: true, pauses: true },
  { functionBreakpoint: true, pauses: true },
  { logpoint: true, supportsLogPoints: true, pauses: false },
  { logpoint: true, supportsLogPoints: false, pauses: true },
  { pauses: false }
])('gives stop advice for pausing breakpoints: %j (#1288)', async opts => {
  const { ctx } = context({ reason: 'pause', ...opts, read: result({ frames: [IDLE], noProgramFrame: true }) });
  const landing = await describeStopLocation(ctx, 'sid', 'pause');
  expect(landing.note?.includes('or set a breakpoint')).toBe(!opts.pauses);
});


describe('pinned landing boundaries (#1362 review F1/F2)', () => {
  it('rejects a replacement after the settle before requesting its stack', async () => {
    const { ctx, getStackTraceDetailed } = context({ reason: 'pause' });
    const session = ctx.getSession('sid');
    applyStop(session, { reason: 'pause', threadId: 1, timestamp: 1 }, { shown: true });
    vi.spyOn(ctx, 'getSession').mockReturnValue(session);
    const pin = pinStop(session);
    let settle!: () => void;
    const timer = setTimeout(() => undefined, 60_000);
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce((callback) => { settle = () => (callback as () => void)(); return timer; });
    try {
      const pending = describeStopLocation(ctx, 'sid', 'review', pin);
      expect(settle).toBeDefined();
      applyStop(session, { reason: 'exception', threadId: 2, timestamp: 2 }, { shown: true });
      settle();
      expect(await pending).toEqual({}); expect(getStackTraceDetailed).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); clearTimeout(timer); }
  });
  it.each([SessionState.RUNNING, SessionState.STOPPED])('rejects B frames under pin A even when the session is %s on return', async state => {
    const { ctx, getStackTraceDetailed } = context({ reason: 'breakpoint' });
    const session = ctx.getSession('sid');
    applyStop(session, { reason: 'breakpoint', threadId: 1, timestamp: 1 }, { shown: true });
    vi.spyOn(ctx, 'getSession').mockReturnValue(session);
    const pin = pinStop(session);
    getStackTraceDetailed.mockImplementation(async () => {
      applyStop(session, { reason: 'exception', threadId: 2, timestamp: 2 }, { shown: true });
      // This reader unit test has no transition machine; the session is a plain fixture.
      Object.assign(session, { state });
      return result();
    });
    expect(await describeStopLocation(ctx, 'sid', 'review', pin)).toEqual({});
  });
});
