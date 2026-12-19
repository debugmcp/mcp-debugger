/**
 * createCobolShim lifecycle: listener, engine spawn and connect, teardown paths.
 * No CodeLLDB — the engine is a FakeEngine behind an injected spawnFn.
 */
import { describe, expect, it, afterEach, vi, type TestContext } from 'vitest';
import net from 'node:net';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { bringUp, frame, startShim, tick, waitFor, type Harness, type HarnessOptions } from './harness.js';
import { helloManifest } from './fixtures.js';

describe('cobol shim lifecycle', () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it('spawns the engine with --port appended, inherited stdio and windowsHide on the first client', async () => {
    h = await startShim();
    expect(h.spawnCalls).toHaveLength(1);
    const [call] = h.spawnCalls;
    expect(call.command).toBe('fake-codelldb');
    expect(call.args.slice(0, 2)).toEqual(['--liblldb', 'liblldb.so']);
    expect(call.args[2]).toBe('--port');
    expect(Number(call.args[3])).toBeGreaterThan(0);
    expect(call.options.stdio).toEqual(['ignore', 'inherit', 'inherit']);
    expect(call.options.windowsHide).toBe(true);
  });

  it('opens --stdin-file, hands the fd to the engine as stdin and closes its own copy', async () => {
    const opened: string[] = [];
    const closed: number[] = [];
    h = await startShim({
      argv: { stdinFile: '/data/input.txt' },
      openStdinFile: (file) => {
        opened.push(file);
        return 42;
      },
      closeFd: (fd) => {
        closed.push(fd);
      }
    });
    expect(opened).toEqual(['/data/input.txt']);
    expect(h.spawnCalls[0].options.stdio).toEqual([42, 'inherit', 'inherit']);
    expect(closed).toEqual([42]);
  });

  it('refuses a second client', async () => {
    h = await startShim();
    const second = await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection({ port: h!.handle.port(), host: '127.0.0.1' }, () => resolve(socket));
      socket.once('error', reject);
    });
    await new Promise<void>((resolve) => second.once('close', () => resolve()));
    expect(second.destroyed).toBe(true);
    expect(h.spawnCalls).toHaveLength(1);
  });

  it('buffers client frames until the engine socket is up', async () => {
    h = await startShim({ delayEngineListenMs: 150, engineSetup: (engine) => engine.on('threads', () => ({ threads: [{ id: 1, name: 'main' }] })) });
    const response = await h.client.request('threads', {});
    expect(response.success).toBe(true);
    expect((response.body as { threads: unknown[] }).threads).toHaveLength(1);
    expect(h.engine.received('threads')).toHaveLength(1);
  });

  async function startWithSelfConnection(ctx: TestContext, options: HarnessOptions) {
    let attempts = 0;
    let selfSocket: net.Socket | undefined;
    let firstError: NodeJS.ErrnoException | undefined;
    type Endpoint = [address: string | undefined, port: number | undefined];
    let endpoints: { local: Endpoint; remote: Endpoint } | undefined;
    let releasePort!: () => void;
    const firstClosed = new Promise<void>((resolve) => { releasePort = resolve; });
    h = await startShim({
      ...options,
      beforeEngineListen: firstClosed,
      connect: (port, host) => {
        attempts += 1;
        if (attempts === 1) {
          const socket = net.connect({ port, host, localPort: port });
          selfSocket = socket;
          vi.spyOn(socket, 'resetAndDestroy');
          const onError = (error: Error) => { firstError = error; };
          socket.once('error', onError);
          socket.once('connect', () => {
            socket.removeListener('error', onError);
            endpoints = {
              local: [socket.localAddress, socket.localPort],
              remote: [socket.remoteAddress, socket.remotePort]
            };
          });
          socket.once('close', releasePort);
          return socket;
        }
        return net.connect({ port, host });
      }
    });
    await firstClosed;
    if (firstError && process.platform !== 'linux' && process.platform !== 'win32') {
      ctx.skip(`${process.platform} refused the self-connection: ${firstError.code ?? firstError.message}`);
    }
    expect(firstError, `first socket errored instead of connecting: ${firstError?.message}`).toBeUndefined();
    const port = Number(h.spawnCalls[0].args.at(-1));
    expect(endpoints?.local).toEqual(['127.0.0.1', port]);
    expect(endpoints?.remote).toEqual(endpoints?.local);
    expect(selfSocket?.resetAndDestroy).toHaveBeenCalledTimes(1);
    expect(selfSocket?.destroyed).toBe(true);
    return { harness: h, port, get attempts() { return attempts; } };
  }

  it('rejects a connection to itself and retries until the engine accepts', async (ctx) => {
    const { harness, port, attempts } = await startWithSelfConnection(ctx, {
      engineSetup: (engine) => engine.on('threads', () => ({ threads: [{ id: 1, name: 'main' }] }))
    });
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(harness.engine.connected).toBe(true);
    expect(harness.logs).toContain(`[info] rejected self-connection on port ${port}, retrying`);
    const response = await harness.client.request('threads', {});
    expect(harness.engine.received('threads')).toHaveLength(1);
    expect(response.success).toBe(true);
    expect(response.body).toEqual({ threads: [{ id: 1, name: 'main' }] });
  });

  it('rejects a self-connection at the deadline without scheduling a retry', async (ctx) => {
    const connectRetryMs = 137;
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      const run = await startWithSelfConnection(ctx, {
        delayEngineListenMs: 60_000,
        timing: { connectTimeoutMs: 0, connectRetryMs }
      });
      const { harness, port } = run;
      await waitFor(() => harness.exitCodes.length > 0, 3000, 'exit');
      expect(harness.exitCodes).toEqual([1]);
      expect(run.attempts).toBe(1);
      expect(timer).not.toHaveBeenCalledWith(expect.any(Function), connectRetryMs);
      expect(harness.logs).toContainEqual(expect.stringContaining(`connected to itself at 127.0.0.1:${port}`));
      expect(harness.logs).not.toContainEqual(expect.stringContaining(`rejected self-connection on port ${port}, retrying`));
    } finally {
      timer.mockRestore();
    }
  });

  it('reports the port when the engine exits before accepting a connection', async () => {
    h = await startShim({ delayEngineListenMs: 60_000 });
    await waitFor(() => h!.spawnCalls.length > 0, 3000, 'engine spawn');
    const port = h.spawnCalls[0].args.at(-1);
    h.child.exitWith(3);
    // The next connection attempt observes the child exit after shutdown has begun.
    await waitFor(() => h!.logs.some(line => line.includes('engine start failed')), 3000, 'engine start failure');
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    expect(h.exitCodes).toEqual([3]);
    expect(h.logs).toContain(`[error] engine start failed engine exited (code 3, signal none) before accepting a connection on port ${port}`);
  });

  it('gives up on an engine that never listens: client ended, exit 1', async () => {
    h = await startShim({ delayEngineListenMs: 60_000, timing: { connectTimeoutMs: 200, connectRetryMs: 20 } });
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    expect(h.exitCodes).toEqual([1]);
    expect(h.child.killCalls).toBe(1);
    await waitFor(() => h!.client.closed, 2000, 'client close');
  });

  it('client close: kills the engine after the grace period and exits 0', async () => {
    h = await startShim();
    await h.client.close();
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    expect(h.child.killCalls).toBe(1);
    expect(h.exitCodes).toEqual([0]);
  });

  it('client close after launch: the engine is told to terminate the debuggee', async () => {
    h = await startShim();
    await h.client.request('launch', { program: '/bin/prog' });
    await h.client.close();
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    const [disconnect] = h.engine.received('disconnect');
    expect(disconnect?.arguments).toEqual({ terminateDebuggee: true });
  });

  it('client close after attach: the attached process is detached from, not terminated', async () => {
    h = await startShim();
    await h.client.request('attach', { pid: 4242 });
    await h.client.close();
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    const [disconnect] = h.engine.received('disconnect');
    expect(disconnect?.arguments).toEqual({ terminateDebuggee: false });
  });

  it('client vanishes while the engine is starting: the buffered attach is never replayed, the engine is just taken down', async () => {
    h = await startShim({ delayEngineListenMs: 120, timing: { disconnectGraceMs: 300 } });
    void h.client.request('initialize', { clientID: 'test', adapterID: 'lldb' }, 50).catch(() => undefined);
    void h.client.request('attach', { pid: 4242 }, 50).catch(() => undefined);
    await tick(20);
    await h.client.close();
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    expect(h.engine.received('attach')).toHaveLength(0);
    expect(h.engine.received('initialize')).toHaveLength(0);
    expect(h.exitCodes).toEqual([0]);
  });

  it('engine exit: ends the client and exits with the engine code', async () => {
    h = await startShim();
    h.child.exitWith(3);
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    expect(h.exitCodes).toEqual([3]);
    await waitFor(() => h!.client.closed, 2000, 'client end');
    expect(h.child.killCalls).toBe(0);
  });

  it('disconnect: forwarded, then the engine gets the grace period before being killed', async () => {
    h = await startShim({ timing: { disconnectGraceMs: 150 } });
    const response = await h.client.request('disconnect', {});
    expect(response.success).toBe(true);
    expect(h.engine.received('disconnect')).toHaveLength(1);
    expect(h.child.killCalls).toBe(0);
    await tick(80);
    expect(h.child.killCalls).toBe(0);
    await waitFor(() => h!.child.killCalls === 1, 2000, 'kill after grace');
    await waitFor(() => h!.exitCodes.length > 0, 2000, 'exit');
    expect(h.exitCodes).toEqual([0]);
  });

  it('disconnect: an engine that exits on its own is not killed', async () => {
    h = await startShim({
      timing: { disconnectGraceMs: 500 },
      engineSetup: (engine) => engine.on('disconnect', () => {
        setTimeout(() => h?.child.exitWith(0), 30);
        return {};
      })
    });
    await h.client.request('disconnect', {});
    await waitFor(() => h!.exitCodes.length > 0, 2000, 'exit');
    expect(h.child.killCalls).toBe(0);
    expect(h.exitCodes).toEqual([0]);
  });

  it('delivers the disconnect response even when the engine exits right after answering it', async () => {
    h = await startShim({
      engineSetup: (engine) =>
        engine.on('disconnect', () => {
          setImmediate(() => h?.child.exitWith(0));
          return {};
        })
    });
    const response = await h.client.request('disconnect', {});
    expect(response.success).toBe(true);
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    expect(h.exitCodes).toEqual([0]);
    expect(h.child.killCalls).toBe(0);
  });

  it('exits 1 instead of idling when the listen port cannot be taken', async () => {
    const blocker = net.createServer();
    const port = await new Promise<number>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as net.AddressInfo).port)));
    const exitCodes: number[] = [];
    const logs: string[] = [];
    const { createCobolShim } = await import('../../../src/shim/shim-core.js');
    const { recordingLogger } = await import('./harness.js');
    const handle = createCobolShim(
      { listenPort: port, manifestDirs: [], engineCommand: ['fake-codelldb'] },
      { exit: (code) => { exitCodes.push(code); }, logger: recordingLogger(logs) }
    );
    await expect(handle.ready).rejects.toThrow(/EADDRINUSE/);
    expect(exitCodes).toEqual([1]);
    expect(logs.some((line) => line.includes('listen failed'))).toBe(true);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  });

  it('cancels a slow stop walk while delivering the final disconnect response', async () => {
    h = await startShim({
      manifests: [helloManifest('/work')],
      engineSetup: engine => {
        engine.on('stackTrace', () => new Promise(() => undefined));
        engine.on('disconnect', () => {
          setImmediate(() => h?.child.exitWith(0));
          return {};
        });
      }
    });
    await bringUp(h);
    const walking = h.engine.waitForRequest('stackTrace');
    h.engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await walking;
    expect((await h.client.request('disconnect', {})).success).toBe(true);
    await waitFor(() => h!.exitCodes.length > 0);
    expect(h.engine.received('threads')).toHaveLength(0);
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(h.logs.some(line => /write after end|write-after-end|ERR_STREAM_WRITE_AFTER_END/i.test(line))).toBe(false);
  });

  it('cancels a pending step plan before it can resume an attached process after disconnect', async () => {
    let release!: (body: unknown) => void;
    h = await startShim({ manifests: [helloManifest('/work')], engineSetup: engine => {
      engine.on('stackTrace', () => new Promise(resolve => { release = resolve; }));
    } });
    await h.client.request('attach', { pid: 4242 });
    const planning = h.engine.waitForRequest('stackTrace');
    h.client.fire('stepOut', { threadId: 1 });
    await planning;
    expect((await h.client.request('disconnect', { terminateDebuggee: false })).success).toBe(true);
    release({ stackFrames: [frame(1, 'HELLO_', '/work/hello.cob', 32)] });
    await tick(50);
    expect(h.engine.received('stepOut')).toHaveLength(0);
    expect(h.engine.received('continue')).toHaveLength(0);
    expect(h.engine.received('evaluate')).toHaveLength(0);
    expect(h.engine.received('disconnect')[0].arguments).toEqual({ terminateDebuggee: false });
  });

  it('does not deadlock the handshake: initialized reaches the client before the launch response', async () => {
    h = await startShim({
      engineSetup: (engine) => {
        engine.on('launch', async () => {
          engine.emit('initialized');
          await engine.waitForRequest('configurationDone');
          return {};
        });
      }
    });
    await h.client.request('initialize', {});
    const launchDone = h.client.request('launch', { program: '/x' });
    const initialized = await h.client.nextEvent('initialized');
    expect(initialized.event).toBe('initialized');
    expect(h.client.responses('launch')).toHaveLength(0);
    await h.client.request('configurationDone', {});
    const launch = await launchDone;
    expect(launch.success).toBe(true);
    const order = h.client.received.map((m) => (m.type === 'event' ? `event:${(m as DebugProtocol.Event).event}` : `response:${(m as DebugProtocol.Response).command}`));
    expect(order.indexOf('event:initialized')).toBeLessThan(order.indexOf('response:launch'));
  });
});
