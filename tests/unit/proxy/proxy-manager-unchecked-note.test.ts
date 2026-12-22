/**
 * The parent's side of the engine-wire funnel's "Not checked" note (issue
 * #1487): the worker's `dapRequestNote` message is kept on the pending
 * request it names, and put on whatever settles that request. It is accepted
 * only for a pending `evaluate` / `dataBreakpointInfo` of the same session,
 * bounded; anything else is ignored.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { ProxyManager } from '../../../src/proxy/proxy-manager.js';
import { DAP_REQUEST_NOTE } from '../../../src/proxy/dap-proxy-interfaces.js';
import type { ProxyConfig } from '../../../src/proxy/proxy-config.js';
import {
  DebugLanguage,
  ENGINE_GUARD_UNCHECKED_FIELD,
  UNCHECKED_NOTE_LIMIT,
  type IProxyProcess,
  type IProxyProcessLauncher,
  type IFileSystem,
  type ILogger
} from '@debugmcp/shared';

class FakeProxyProcess extends EventEmitter implements IProxyProcess {
  sessionId = 'root';
  pid = 4242;
  killed = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdin: NodeJS.WritableStream | null = null;
  stdout: NodeJS.ReadableStream | null = null;
  stderr: NodeJS.ReadableStream | null = new EventEmitter() as unknown as NodeJS.ReadableStream;
  send = vi.fn().mockReturnValue(true);
  sendCommand = vi.fn();
  kill = vi.fn().mockReturnValue(true);
  waitForInitialization = vi.fn().mockResolvedValue(undefined);
}

const config: ProxyConfig = {
  sessionId: 'root',
  language: DebugLanguage.PYTHON,
  executablePath: 'python',
  adapterHost: '127.0.0.1',
  adapterPort: 5678,
  logDir: './.tmp/logs',
  scriptPath: './tests/fixtures/parent.py'
};

const NOTE = 'Not checked (the check failed: guard bug); sent as written.';

describe('ProxyManager: the funnel\'s "Not checked" note on a pending request (issue #1487)', () => {
  let fakeProcess: FakeProxyProcess;
  let root: ProxyManager;

  const sentDap = () =>
    fakeProcess.sendCommand.mock.calls.map(([cmd]) => cmd as Record<string, unknown>).filter((cmd) => cmd.cmd === 'dap');
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const note = (requestId: unknown, unchecked: unknown = NOTE, sessionId = 'root') =>
    fakeProcess.emit('message', { type: DAP_REQUEST_NOTE, sessionId, requestId, unchecked });
  const answer = (requestId: unknown, command: string, body: Record<string, unknown> = { result: '1' }) =>
    fakeProcess.emit('message', {
      type: 'dapResponse', sessionId: 'root', requestId, success: true, body,
      response: { type: 'response', seq: 1, request_seq: 1, success: true, command, body }
    });

  beforeEach(async () => {
    fakeProcess = new FakeProxyProcess();
    fakeProcess.sendCommand.mockImplementation((cmd: { cmd: string; sessionId: string }) => {
      if (cmd.cmd === 'init') {
        process.nextTick(() => {
          fakeProcess.emit('message', { type: 'status', status: 'init_received', sessionId: cmd.sessionId });
          setImmediate(() => fakeProcess.emit('message', { type: 'status', status: 'adapter_connected', sessionId: cmd.sessionId }));
        });
      }
    });
    const launcher: IProxyProcessLauncher = {
      launchProxy: vi.fn().mockImplementation(() => {
        setImmediate(() => fakeProcess.emit('spawn'));
        return fakeProcess;
      })
    };
    const fileSystem = { pathExists: vi.fn().mockResolvedValue(true) } as unknown as IFileSystem;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ILogger;
    root = new ProxyManager(null, launcher, fileSystem, logger);
    await root.start(config);
    (root as unknown as { isInitialized: boolean }).isInitialized = true;
    fakeProcess.sendCommand.mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    fakeProcess.removeAllListeners();
    root.removeAllListeners();
    await tick();
  });

  it('P3: two evaluates in flight on one view: each note lands on its own request', async () => {
    const first = root.sendDapRequest('evaluate', { expression: 'a' });
    const second = root.sendDapRequest('evaluate', { expression: 'b' });
    await tick();
    const [a, b] = sentDap();
    note(b.requestId, 'Not checked (the check failed: only b); sent as written.');
    answer(a.requestId, 'evaluate');
    answer(b.requestId, 'evaluate');
    expect((await first).body).not.toHaveProperty(ENGINE_GUARD_UNCHECKED_FIELD);
    expect(((await second).body as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD]).toBe(
      'Not checked (the check failed: only b); sent as written.'
    );
  });

  it('ignores a note for another session, another command, or no pending request', async () => {
    const evaluate = root.sendDapRequest('evaluate', { expression: 'a' });
    const stack = root.sendDapRequest('stackTrace', { threadId: 1 });
    await tick();
    const [e, s] = sentDap();
    note(e.requestId, NOTE, 'some-other-session');
    note(s.requestId);
    expect(() => note('no-such-request')).not.toThrow();
    note(e.requestId, 42);
    answer(e.requestId, 'evaluate');
    answer(s.requestId, 'stackTrace', { stackFrames: [] });
    expect((await evaluate).body).not.toHaveProperty(ENGINE_GUARD_UNCHECKED_FIELD);
    expect((await stack).body).not.toHaveProperty(ENGINE_GUARD_UNCHECKED_FIELD);
  });

  it('P13: bounds the note\'s length (a surrogate pair is never split)', async () => {
    const evaluate = root.sendDapRequest('evaluate', { expression: 'a' });
    await tick();
    const [e] = sentDap();
    note(e.requestId, 'N' + '\u{1F600}'.repeat(10_000));
    answer(e.requestId, 'evaluate');
    const kept = ((await evaluate).body as Record<string, string>)[ENGINE_GUARD_UNCHECKED_FIELD];
    expect(kept.length).toBeLessThanOrEqual(UNCHECKED_NOTE_LIMIT);
    expect(kept.length).toBeGreaterThan(UNCHECKED_NOTE_LIMIT - 2);
    expect(/[\uD800-\uDBFF]$/.test(kept)).toBe(false);
  });

  it('P6: the proxy process exits mid-evaluate: the loss rejection carries the note', async () => {
    const evaluate = root.sendDapRequest('evaluate', { expression: 'a' }).catch((error: unknown) => error);
    await tick();
    note(sentDap()[0].requestId);
    fakeProcess.emit('exit', 1, null);
    const failure = (await evaluate) as Error & { unchecked?: string };
    expect(failure).toBeInstanceOf(Error);
    expect(failure.unchecked).toBe(NOTE);
  });

  it('the backstop timeout carries the note (review pass 3)', async () => {
    vi.useFakeTimers();
    (root as unknown as { dapParentMarginMs: number }).dapParentMarginMs = 0;
    const evaluate = root.sendDapRequest('evaluate', { expression: 'a' }, { timeoutMs: 50 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    note(sentDap()[0].requestId);
    await vi.advanceTimersByTimeAsync(100);
    const failure = (await evaluate) as Error & { unchecked?: string };
    expect(failure.message).toMatch(/did not respond/i);
    expect(failure.unchecked).toBe(NOTE);
  });
});
