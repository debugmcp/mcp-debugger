import { EndingEvidence } from '../../../src/session/endings/evidence.js';
/**
 * The #729 regression, driven end to end through the real process wrapper.
 *
 * proxy-manager.start.test.ts substitutes a hand-written IProxyProcess, so it
 * cannot see the bug at all: the ordering that broke short-lived workers is
 * produced by ProxyProcessAdapter, between the raw child and the manager. Here
 * the manager gets a real ProxyProcessLauncherImpl over a fake IProcessManager,
 * and the fake child replays exactly what Node does — the raw `exit` first, the
 * status the child had already written still queued behind it, then the
 * channel EOF. (The worker that exposed it was the dry run's, which exited
 * right after acknowledging; since #812 a dry run never reaches the proxy, but
 * the ordering is Node's and applies to any status written just before exit.)
 *
 * Before the fix the adapter tore its message forwarder down on that raw exit,
 * the acknowledgement was dropped, and start() rejected with "Proxy exited
 * during initialization. Code: 0".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { ProxyManager } from '../../../src/proxy/proxy-manager.js';
import { ProxyProcessLauncherImpl } from '../../../src/implementations/process-launcher-impl.js';
import type { ProxyConfig } from '../../../src/proxy/proxy-config.js';
import {
  DebugLanguage,
  type IChildProcess,
  type IFileSystem,
  type ILogger,
  type IProcessManager
} from '@debugmcp/shared';

class FakeChildProcess extends EventEmitter implements IChildProcess {
  pid = 5150;
  killed = false;
  connected = true;
  stdin: NodeJS.WritableStream | null = null;
  stdout: NodeJS.ReadableStream | null = null;
  stderr: NodeJS.ReadableStream | null = new PassThrough();

  kill = vi.fn().mockReturnValue(true);
  send = vi.fn().mockReturnValue(true);
}

describe('ProxyManager worker whose exit beats its last status (issue #729)', () => {
  let child: FakeChildProcess;
  let logger: ILogger;
  let proxyManager: ProxyManager;

  const config: ProxyConfig = {
    sessionId: 'session-729',
    language: DebugLanguage.JAVASCRIPT,
    executablePath: 'node',
    adapterHost: '127.0.0.1',
    adapterPort: 9229,
    logDir: './.tmp/logs',
    scriptPath: './tests/fixtures/app.js'
  };

  beforeEach(() => {
    child = new FakeChildProcess();

    // Node's real ordering for a short-lived worker: it acks, writes its last
    // status and exits; the process handle closes before the last IPC bytes
    // are drained, so `exit` is dispatched with the message still in the pipe
    // and the channel still connected.
    child.send.mockImplementation((command: unknown) => {
      if ((command as { cmd?: string }).cmd !== 'init') return true;
      setImmediate(() => {
        child.emit('message', { type: 'status', status: 'init_received', sessionId: config.sessionId });
        // A turn later, as a real worker's boot takes: the process handle
        // closes with the last IPC bytes still in the pipe, so Node dispatches
        // `exit` BEFORE the status the child had already written, and only
        // then reports channel EOF.
        setImmediate(() => {
          child.emit('exit', 0, null);
          child.emit('message', {
            type: 'status',
            status: 'adapter_connected',
            sessionId: config.sessionId
          });
          child.connected = false;
          child.emit('disconnect');
        });
      });
      return true;
    });

    const processManager = {
      spawn: vi.fn().mockReturnValue(child),
      exec: vi.fn()
    } as unknown as IProcessManager;

    const fileSystem = {
      pathExists: vi.fn().mockResolvedValue(true)
    } as unknown as IFileSystem;

    logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    } as unknown as ILogger;

    proxyManager = new ProxyManager(
      null,
      new ProxyProcessLauncherImpl(processManager, process.platform, () => {}),
      fileSystem,
      logger
    );
  });

  afterEach(async () => {
    child.removeAllListeners();
    (child.stderr as unknown as PassThrough | null)?.removeAllListeners();
    proxyManager.removeAllListeners();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('completes the start from the late status instead of reporting a death before initialization', async () => {
    await expect(proxyManager.start(config)).resolves.toBeUndefined();

    expect(logger.error).not.toHaveBeenCalledWith(
      expect.stringContaining('exited before initialization'),
      expect.anything()
    );
  });
});

// Issue #735 item 1. The wrapper holds the raw exit until the IPC channel
// drains (above). The parent must see the worker as running for exactly as
// long as the wrapper has not delivered that exit: the session is still
// RUNNING/PAUSED in that window, so a listing that drops `exposure`, a tool
// call that answers "no active proxy", or a stop() that resolves before the
// worker's exit is on record all contradict what the session says.
describe('ProxyManager while the worker exit is held for the IPC drain (issue #735 item 1)', () => {
  let child: FakeChildProcess;
  let proxyManager: ProxyManager;

  const config: ProxyConfig = {
    sessionId: 'session-735',
    language: DebugLanguage.JAVASCRIPT,
    executablePath: 'node',
    adapterHost: '127.0.0.1',
    adapterPort: 9229,
    logDir: './.tmp/logs',
    scriptPath: './tests/fixtures/app.js'
  };

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    child = new FakeChildProcess();
    // A worker that boots: the init ack, then — a turn later, as a real
    // worker's boot takes and after the parent has armed its initialization
    // wait — the launched status that wait resolves on.
    child.send.mockImplementation((command: unknown) => {
      if ((command as { cmd?: string }).cmd !== 'init') return true;
      setImmediate(() => {
        child.emit('message', { type: 'status', status: 'init_received', sessionId: config.sessionId });
        setImmediate(() => {
          child.emit('message', { type: 'status', status: 'adapter_configured_and_launched', sessionId: config.sessionId });
        });
      });
      return true;
    });

    const processManager = {
      spawn: vi.fn().mockReturnValue(child),
      exec: vi.fn()
    } as unknown as IProcessManager;
    const fileSystem = {
      pathExists: vi.fn().mockResolvedValue(true)
    } as unknown as IFileSystem;
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    } as unknown as ILogger;

    proxyManager = new ProxyManager(
      null,
      new ProxyProcessLauncherImpl(processManager, process.platform, () => {}),
      fileSystem,
      logger
    );
  });

  afterEach(async () => {
    child.removeAllListeners();
    (child.stderr as unknown as PassThrough | null)?.removeAllListeners();
    proxyManager.removeAllListeners();
    await tick();
  });

  it('isRunning() stays true while the raw exit is held and flips once it is delivered', async () => {
    await proxyManager.start(config);
    expect(proxyManager.isRunning()).toBe(true);

    child.emit('exit', 0, null);
    expect(proxyManager.isRunning()).toBe(true);

    child.connected = false;
    child.emit('disconnect');
    expect(proxyManager.isRunning()).toBe(false);
  });

  it('IPC loss before process exit rejects the request once and keeps the later signal', async () => {
    await proxyManager.start(config);
    const ended = vi.fn();
    proxyManager.on('exit', ended);
    const pending = proxyManager.sendDapRequest('stackTrace', { threadId: 1 });
    child.connected = false;
    child.emit('disconnect');
    expect(ended).toHaveBeenCalledTimes(1);
    child.emit('error', new Error('write EPIPE'));
    child.emit('exit', null, 'SIGKILL');
    await expect(pending).rejects.toThrow(/IPC disconnected/);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(proxyManager.loss?.note).toMatch(/IPC disconnected.*SIGKILL/);
  });

  it('does not record a failed kill during the real wrapper IPC drain', async () => {
    const record = new EndingEvidence();
    proxyManager.endingRecord = record;
    await proxyManager.start(config);
    const manager = proxyManager as unknown as { stopTimeoutMs: number; proxyProcess: { exitCode: number | null; kill(): boolean } };
    const wrapper = manager.proxyProcess;
    const kill = vi.spyOn(wrapper, 'kill');
    vi.useFakeTimers();
    try {
      const stopping = proxyManager.stop();
      await vi.advanceTimersByTimeAsync(manager.stopTimeoutMs - 1);
      child.emit('exit', 0, null);
      expect(wrapper.exitCode).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(kill).toHaveReturnedWith(false);
      expect(child.kill).not.toHaveBeenCalled();
      expect(record.acts.some(act => act.kind === 'kill')).toBe(false);
    } finally {
      child.emit('disconnect');
      vi.useRealTimers();
    }
  });

  it.each(['accepted', 'rejected', 'threw'])('records worker kill %s after IPC disconnect', async outcome => {
    const record = new EndingEvidence();
    proxyManager.endingRecord = record;
    child.kill.mockImplementation(() => {
      if (outcome === 'threw') throw Error('kill failed');
      return outcome === 'accepted';
    });
    await proxyManager.start(config);
    child.connected = false;
    child.emit('disconnect');
    child.send.mockImplementation(() => { throw new Error('write EPIPE'); });
    vi.useFakeTimers();
    try {
      const stopping = proxyManager.stop();
      await vi.advanceTimersByTimeAsync(25_000);
      await stopping;
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(record.acts.at(-1)).toMatchObject({ kind: 'kill', outcome: outcome === 'threw' ? 'rejected' : outcome });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a new request after IPC loss without writing to the worker', async () => {
    await proxyManager.start(config);
    child.connected = false;
    child.emit('disconnect');
    child.send.mockClear().mockImplementation(() => { throw new Error('unexpected send'); });
    await expect(proxyManager.sendDapRequest('threads')).rejects.toThrow(/IPC disconnected/);
    expect(child.send).not.toHaveBeenCalled();
    child.emit('exit', 1, null);
  });

  it('stop() during the hold resolves on the delivered exit, not before it', async () => {
    await proxyManager.start(config);
    child.emit('exit', 0, null);

    let resolved = false;
    const stopping = proxyManager.stop().then(() => { resolved = true; });
    await tick();
    await tick();
    expect(resolved).toBe(false);

    child.connected = false;
    child.emit('disconnect');
    await stopping;
    expect(resolved).toBe(true);
  });

  // The closure statuses (adapter_exited, dap_connection_closed, terminated)
  // emit `exit` ahead of the process exit. stop() then ran cleanup(), which
  // reset the one-exit latch, so the held raw exit delivered afterwards
  // emitted `exit` a second time on a manager the session had discarded.
  it('emits exit once when a closure status already reported it and the held raw exit lands after stop()', async () => {
    await proxyManager.start(config);
    const exits: unknown[] = [];
    proxyManager.on('exit', (code, signal) => exits.push([code, signal]));

    child.emit('message', { type: 'status', status: 'dap_connection_closed', sessionId: config.sessionId, expected: true });
    expect(exits).toHaveLength(1);

    child.emit('exit', 0, null);
    const stopping = proxyManager.stop();
    // stop() has run its cleanup by now; the delivery comes after it, as it
    // does when the channel EOF lands a poll later.
    await tick();
    child.connected = false;
    child.emit('disconnect');
    await stopping;

    expect(exits).toHaveLength(1);
  });
});
