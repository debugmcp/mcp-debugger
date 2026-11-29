/**
 * One record per stop (tracking issue #1362, stage "stop record"): the record
 * a stop gets when the core applies it, the readings of it, the pin rules,
 * and the operation in flight a stop names as its cause.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DebugLanguage, SessionState } from '@debugmcp/shared';
import {
  applyStop,
  currentStopOf,
  eraseHiddenStop,
  pinBroken,
  pinHolds,
  pinStop,
  resetStops,
  stopIdOf,
  stopRecordOf,
  type StopHolder
} from '../../../../src/session/stop-record.js';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { createMockDependencies } from './session-manager-test-utils.js';

function holder(state: SessionState = SessionState.PAUSED): StopHolder & { state: SessionState } {
  return { id: 's1', state, proxyGeneration: 3 };
}

describe('the stop record', () => {
  it('a stop gets a record with an id, its run, session, thread, reason and visibility; lastStop is its info', () => {
    const session = holder();
    const info = { reason: 'breakpoint', threadId: 7, timestamp: 1 };
    const record = applyStop(session, info, { shown: true });

    expect(record).toMatchObject({ runId: 3, sessionId: 's1', threadId: 7, reason: 'breakpoint', shown: true });
    expect(record.seq).toBeUndefined();
    expect(record.info).toBe(info);
    expect(session.lastStop).toBe(info);
    expect(stopRecordOf(session)).toBe(record);
    expect(session.lastShownStop).toBe(record);
  });

  it('ids are never reused: every stop applied gets a new one, the same info applied twice included', () => {
    const session = holder();
    const info = { reason: 'step', timestamp: 1 };
    const first = applyStop(session, info, { shown: true });
    const second = applyStop(session, info, { shown: true });
    expect(second.id).toBeGreaterThan(first.id);
    expect(stopIdOf(session)).toBe(second.id);
  });

  it('a hidden stop is not the last shown, and erasing it keeps a newer stop that raced its resume', () => {
    const session = holder();
    const shown = applyStop(session, { reason: 'breakpoint', timestamp: 1 }, { shown: true });
    const hidden = applyStop(session, { reason: 'entry', timestamp: 2 }, { shown: false });
    expect(session.lastShownStop).toBe(shown);
    expect(stopRecordOf(session)).toBe(hidden);

    const newer = applyStop(session, { reason: 'exception', timestamp: 3 }, { shown: true });
    expect(eraseHiddenStop(session, hidden)).toBe(false);
    expect(stopRecordOf(session)).toBe(newer);

    const again = applyStop(session, { reason: 'entry', timestamp: 4 }, { shown: false });
    expect(eraseHiddenStop(session, again)).toBe(true);
    expect(session.lastStop).toBeUndefined();
    expect(stopRecordOf(session)).toBeUndefined();
    expect(session.lastShownStop).toBe(newer);
  });

  it('a run starts with nothing recorded and nothing shown', () => {
    const session = holder();
    applyStop(session, { reason: 'breakpoint', timestamp: 1 }, { shown: true });
    resetStops(session);
    expect(session.lastStop).toBeUndefined();
    expect(session.stopRecord).toBeUndefined();
    expect(session.lastShownStop).toBeUndefined();
  });

  it('a lastStop written around the module has no record, and the record left behind is not read as its', () => {
    const session = holder();
    applyStop(session, { reason: 'breakpoint', timestamp: 1 }, { shown: true });
    session.lastStop = { reason: 'exception', timestamp: 2 };
    expect(stopRecordOf(session)).toBeUndefined();
    expect(stopIdOf(session)).toBeUndefined();
  });

  it('the stop the session is at is its record while paused, and none otherwise', () => {
    const session = holder(SessionState.RUNNING);
    const record = applyStop(session, { reason: 'breakpoint', timestamp: 1 }, { shown: true });
    expect(currentStopOf(session)).toBeUndefined();
    session.state = SessionState.PAUSED;
    expect(currentStopOf(session)).toBe(record);
  });
});

describe('the pin rules', () => {
  it('a pin holds while the session records the pinned stop, and breaks on another while paused', () => {
    const session = holder();
    applyStop(session, { reason: 'breakpoint', timestamp: 1 }, { shown: true });
    const pin = pinStop(session);
    expect(pinHolds(session, pin)).toBe(true);
    expect(pinBroken(session, pin)).toBe(false);

    applyStop(session, { reason: 'exception', timestamp: 2 }, { shown: true });
    expect(pinHolds(session, pin)).toBe(false);
    expect(pinBroken(session, pin)).toBe(true);
  });

  it('a session that is not paused, or gone, never asks for the reads to be made again', () => {
    const session = holder(SessionState.RUNNING);
    applyStop(session, { reason: 'breakpoint', timestamp: 1 }, { shown: true });
    const pin = pinStop(session);
    applyStop(session, { reason: 'exception', timestamp: 2 }, { shown: true });
    expect(pinBroken(session, pin)).toBe(false);
    expect(pinBroken(undefined, pin)).toBe(false);
  });

  it('holding fails closed without a record; breaking treats "no record" as a value of its own', () => {
    const session = holder();
    const empty = pinStop(session);
    expect(empty.stop).toBeUndefined();
    expect(pinHolds(session, empty)).toBe(false);
    expect(pinBroken(session, empty)).toBe(false);

    applyStop(session, { reason: 'breakpoint', timestamp: 1 }, { shown: true });
    expect(pinBroken(session, empty)).toBe(true);

    const pinned = pinStop(session);
    session.lastStop = { reason: 'written around', timestamp: 2 };
    expect(pinHolds(session, pinned)).toBe(false);
    expect(pinBroken(session, pinned)).toBe(true);
  });
});

describe('a stop names the operation in flight that it answers', () => {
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

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    dependencies.mockProxyManager.reset();
  });

  async function runningSession(): Promise<string> {
    const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    const started = sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect((await started).state).toBe(SessionState.RUNNING);
    return session.id;
  }

  it('a step\'s stop names the step, by the id the step was sent with', async () => {
    const sessionId = await runningSession();
    dependencies.mockProxyManager.simulateStopped(1, 'breakpoint');
    await vi.advanceTimersByTimeAsync(20);
    const session = sessionManager.getSession(sessionId)!;
    expect(stopRecordOf(session)?.cause).toBeUndefined();

    let stepId: number | undefined;
    const proxy = dependencies.mockProxyManager;
    const original = proxy.sendDapRequest.bind(proxy);
    vi.spyOn(proxy, 'sendDapRequest').mockImplementation((command, args, options) => {
      if (command === 'next') stepId = session.inFlightStep?.id;
      return original(command, args, options);
    });
    const stepped = sessionManager.stepOver(sessionId);
    await vi.advanceTimersByTimeAsync(50);
    await stepped;

    expect(stepId).toBeDefined();
    expect(stopRecordOf(session)).toMatchObject({ reason: 'step', shown: true, cause: { kind: 'step', id: stepId, threadId: 1 } });
    expect(session.lastStepProvenance?.stopId).toBe(stopIdOf(session));
  });

  it('a pause\'s stop names the pause, and a later stop with nothing in flight names none', async () => {
    const sessionId = await runningSession();
    const proxy = dependencies.mockProxyManager;
    let intentId: number | undefined;
    proxy.setDapRequestHandler(async (command: string) => {
      if (command === 'pause') {
        intentId = sessionManager.getSession(sessionId)?.pauseIntent?.id;
        process.nextTick(() => proxy.simulateStopped(1, 'pause', { reason: 'pause', threadId: 1 }));
      }
      if (command === 'stackTrace') {
        return { success: true, body: { stackFrames: [{ id: 1, name: 'main', source: { path: '/w/app.py' }, line: 3, column: 0 }] } };
      }
      return { success: true };
    });
    const paused = sessionManager.pause(sessionId, 1);
    await vi.advanceTimersByTimeAsync(50);
    await paused;
    const session = sessionManager.getSession(sessionId)!;

    expect(intentId).toBeDefined();
    expect(stopRecordOf(session)).toMatchObject({ reason: 'pause', cause: { kind: 'pause', id: intentId, threadId: 1 } });

    proxy.simulateStopped(1, 'breakpoint', { reason: 'breakpoint', threadId: 1 });
    expect(stopRecordOf(session)?.cause).toBeUndefined();
  });
});
