/**
 * createCobolShim lifecycle: listener, engine spawn and connect, teardown paths.
 * No CodeLLDB — the engine is a FakeEngine behind an injected spawnFn.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import net from 'node:net';
import crypto from 'node:crypto';
import { errorMonitor, once } from 'node:events';
import { encodeDapMessage } from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { frame, startShim, tick, waitFor, type Harness } from './harness.js';
import { helloManifest } from './fixtures.js';

describe('cobol shim lifecycle', () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it('spawns the engine with authenticated --connect, inherited stdio and windowsHide on the first client', async () => {
    h = await startShim();
    expect(h.spawnCalls).toHaveLength(1);
    const [call] = h.spawnCalls;
    expect(call.command).toBe('fake-codelldb');
    expect(call.args.slice(0, 2)).toEqual(['--liblldb', 'liblldb.so']);
    expect(call.args[2]).toBe('--connect');
    expect(Number(call.args[3])).toBeGreaterThan(0);
    expect(call.args[4]).toBe('--auth-token');
    expect(call.args[5]).toMatch(/^[a-f0-9]{64}$/);
    expect(h.logs.join('\n')).not.toContain(call.args[5]);
    expect(call.options.stdio).toEqual(['ignore', 'inherit', 'inherit']);
    expect(call.options.windowsHide).toBe(true);
  });

  it('binds the engine listener specifically to IPv4 loopback', async () => {
    const hosts: string[] = [];
    h = await startShim({ createServer(listener) {
      const server = net.createServer(listener);
      const listen = server.listen.bind(server);
      server.listen = ((port: number, host: string, callback?: () => void) => {
        hosts.push(host);
        // Never pass a mutated host through to the OS.
        return listen(port, '127.0.0.1', callback);
      }) as typeof server.listen;
      return server;
    } });
    expect(hosts).toEqual(['127.0.0.1', '127.0.0.1']);
  });

  it('compares the full authentication header with timingSafeEqual', async () => {
    const compare = vi.spyOn(crypto, 'timingSafeEqual');
    try {
      h = await startShim();
      const header = Buffer.from(`Auth-Token: ${h.spawnCalls[0].args[5]}\r\n`);
      expect(compare).toHaveBeenCalledWith(header, header);
    } finally {
      compare.mockRestore();
    }
  });

  it('refuses new connections to the engine port after authentication', async () => {
    h = await startShim();
    const socket = net.connect(Number(h.spawnCalls[0].args[3]), '127.0.0.1');
    try {
      await expect(once(socket, 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    } finally {
      socket.destroy();
    }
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

  function contendAtSpawn() {
    let connections = 0;
    let refused = false;
    const stranger = net.createServer(socket => {
      connections++;
      socket.on('error', () => undefined);
      socket.resume();
    });
    stranger.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      refused = true;
    });
    return {
      onSpawn: (port: number) => stranger.listen(port, '127.0.0.1'),
      get connections() { return connections; },
      get refused() { return refused; },
      close: () => stranger.close()
    };
  }

  it('never connects to another listener taking the engine port at spawn', async () => {
    const stranger = contendAtSpawn();
    try {
      h = await startShim({ onSpawn: stranger.onSpawn, delayEngineConnectMs: 100 });
      h.client.fire('threads', {});
      await waitFor(() => stranger.connections > 0 || h!.engine.received('threads').length > 0);
      expect(stranger.connections).toBe(0);
      expect(h.engine.received('threads')).toHaveLength(1);
    } finally {
      stranger.close();
    }
  });

  it('survives a competing bind that would make the engine exit without a fresh port', async () => {
    const stranger = contendAtSpawn();
    try {
      h = await startShim({ onSpawn: stranger.onSpawn, delayEngineConnectMs: 20 });
      await waitFor(() => h!.engine.connected || h!.exitCodes.length > 0);
      expect(h.engine.connected, h.logs.join('\n')).toBe(true);
      expect(stranger.refused).toBe(true);
      expect(h.exitCodes).toEqual([]);
    } finally {
      stranger.close();
    }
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
    h = await startShim({ delayEngineConnectMs: 150, engineSetup: (engine) => engine.on('threads', () => ({ threads: [{ id: 1, name: 'main' }] })) });
    const response = await h.client.request('threads', {});
    expect(response.success).toBe(true);
    expect((response.body as { threads: unknown[] }).threads).toHaveLength(1);
    expect(h.engine.received('threads')).toHaveLength(1);
  });

  // Force successive port-zero allocations onto real, occupied loopback ports.
  async function occupiedPorts(count: number) {
    const blockers: net.Server[] = [];
    const ports: number[] = [];
    const attempts: number[] = [];
    let first = true;
    for (let i = 0; i < count; i++) {
      const blocker = net.createServer(socket => socket.destroy());
      await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve));
      blockers.push(blocker);
      ports.push((blocker.address() as net.AddressInfo).port);
    }
    return {
      attempts,
      createServer(listener: (socket: net.Socket) => void) {
        const server = net.createServer(listener);
        if (first) {
          first = false; // The public shim listener.
        } else {
          const listen = server.listen.bind(server);
          server.listen = ((port: number, host: string) => {
            attempts.push(port);
            return listen(ports.shift() ?? port, host);
          }) as typeof server.listen;
        }
        return server;
      },
      close: () => blockers.forEach(server => server.close())
    };
  }

  it('chooses a fresh port when a second listener takes the next attempt too', async () => {
    const busy = await occupiedPorts(2);
    try {
      h = await startShim({ createServer: busy.createServer });
      expect(busy.attempts).toEqual([0, 0, 0]);
      expect(h.spawnCalls).toHaveLength(1);
      expect((await h.client.request('threads', {})).success).toBe(true);
      expect(h.engine.received('threads')).toHaveLength(1);
    } finally {
      busy.close();
    }
  });

  it('stops after three occupied ports and reports the observed bind error', async () => {
    const busy = await occupiedPorts(3);
    try {
      h = await startShim({ createServer: busy.createServer, delayEngineConnectMs: 20 });
      await waitFor(() => h!.exitCodes.length > 0);
      expect(busy.attempts).toEqual([0, 0, 0]);
      expect(h.spawnCalls).toHaveLength(0);
      expect(h.exitCodes).toEqual([1]);
      expect(h.logs.join('\n')).toMatch(/address already in use after 3 bind attempts: .*EADDRINUSE/);
    } finally {
      busy.close();
    }
  });

  it('does not retry or diagnose an occupied port on a different listen error', async () => {
    let calls = 0;
    let attempts = 0;
    h = await startShim({
      delayEngineConnectMs: 60_000,
      createServer(listener) {
        const server = net.createServer(listener);
        if (++calls > 1) {
          server.listen = () => {
            attempts++;
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          };
        }
        return server;
      }
    });
    await waitFor(() => h!.exitCodes.length > 0);
    expect(attempts).toBe(1);
    expect(h.spawnCalls).toHaveLength(0);
    expect(h.logs.join('\n')).toContain('permission denied');
    expect(h.logs.join('\n')).not.toMatch(/already in use|EADDRINUSE/);
  });

  it('consumes a fragmented token without losing the first DAP frame in the same write', async () => {
    h = await startShim({ delayEngineConnectMs: 60_000 });
    await waitFor(() => h!.spawnCalls.length > 0);
    const args = h.spawnCalls[0].args;
    const socket = net.connect(Number(args[3]), '127.0.0.1');
    try {
      await once(socket, 'connect');
      socket.write('Auth-Token: ');
      await tick();
      expect(h.logs.join('\n')).not.toContain('connected to engine');
      socket.write(Buffer.concat([
        Buffer.from(`${args[5]}\r\n`),
        encodeDapMessage({ seq: 1, type: 'event', event: 'initialized' } as DebugProtocol.Event)
      ]));
      await h.client.nextEvent('initialized', 1000);
    } finally {
      socket.destroy();
    }
  });

  it('rejects an impostor and closes silent peers without sending them buffered requests', async () => {
    const peers: net.Socket[] = [];
    const data = vi.fn();
    try {
      h = await startShim({ delayEngineConnectMs: 120, onSpawn(port) {
        for (const header of ['Auth-Token: ' + '0'.repeat(64) + '\r\n', 'Auth-']) {
          const socket = net.connect(port, '127.0.0.1', () => socket.write(header));
          socket.on('data', data);
          socket.on('error', () => undefined);
          peers.push(socket);
        }
      } });
      h.client.fire('threads', {});
      await waitFor(() => h!.engine.received('threads').length > 0);
      await waitFor(() => peers.every(socket => socket.destroyed));
      expect(peers).toHaveLength(2);
      expect(data).not.toHaveBeenCalled();
    } finally {
      for (const socket of peers) socket.destroy();
    }
  });

  it.each(['last hex digit', 'LF ending'])('rejects a header differing only in its %s', async difference => {
    h = await startShim({ delayEngineConnectMs: 60_000 });
    await waitFor(() => h!.spawnCalls.length > 0);
    const args = h.spawnCalls[0].args;
    const token = args[5];
    const changed = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
    const peer = net.connect(Number(args[3]), '127.0.0.1');
    try {
      await once(peer, 'connect');
      peer.end(difference === 'LF ending' ? `Auth-Token: ${token}\n` : `Auth-Token: ${changed}\r\n`);
      await once(peer, 'close');
      expect(h.logs.join('\n')).not.toContain('connected to engine');
      expect(h.logs.join('\n')).not.toContain(token);
      expect(h.logs.join('\n')).not.toContain(changed);
      if (difference === 'last hex digit') {
        expect(h.logs.filter(line => line.startsWith('[warn]'))).toEqual([
          '[warn] closed a connection on the engine port that did not present the token'
        ]);
      }
      await h.engine.connect(Number(args[3]), token);
      expect((await h.client.request('threads', {})).success).toBe(true);
    } finally {
      peer.destroy();
    }
  });

  it('handles a pending peer reset after a partial header and accepts the engine', async () => {
    const unhandled: Error[] = [];
    let pending: net.Socket | undefined;
    let servers = 0;
    h = await startShim({ delayEngineConnectMs: 60_000, createServer(listener) {
      if (++servers === 1) return net.createServer(listener);
      return net.createServer(socket => {
        pending = socket;
        // Observe errors before dispatch. The suite setup can swallow uncaught exceptions.
        socket.on(errorMonitor, error => {
          if (!socket.listenerCount('error')) {
            unhandled.push(error);
            socket.once('error', () => undefined);
          }
        });
        listener(socket);
      });
    } });
    await waitFor(() => h!.spawnCalls.length > 0);
    const args = h.spawnCalls[0].args;
    const peer = net.connect(Number(args[3]), '127.0.0.1');
    try {
      await once(peer, 'connect');
      peer.write('Auth-');
      await waitFor(() => pending?.readableLength === 5);
      peer.resetAndDestroy();
      await waitFor(() => pending?.destroyed === true);
      expect(unhandled).toEqual([]);
      await h.engine.connect(Number(args[3]), args[5]);
      expect((await h.client.request('threads', {})).success).toBe(true);
    } finally {
      peer.destroy();
    }
  });

  it('reports an unrelated engine exit before authentication without retrying', async () => {
    h = await startShim({ delayEngineConnectMs: 60_000 });
    await waitFor(() => h!.spawnCalls.length > 0);
    const port = h.spawnCalls[0].args[3];
    h.child.exitWith(3);
    await waitFor(() => h!.exitCodes.length > 0);
    expect(h.exitCodes).toEqual([3]);
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.logs).toContain(`[error] engine exited (code 3, signal none) before authenticating on port ${port}`);
    expect(h.logs.join('\n')).not.toContain(h.spawnCalls[0].args[5]);
    expect(h.logs.join('\n')).not.toMatch(/already in use|EADDRINUSE/);
  });

  it('gives up on an engine that never connects: client ended, exit 1', async () => {
    h = await startShim({ delayEngineConnectMs: 60_000, timing: { connectTimeoutMs: 200 } });
    await waitFor(() => h!.exitCodes.length > 0, 3000, 'exit');
    expect(h.exitCodes).toEqual([1]);
    expect(h.child.killCalls).toBe(1);
    expect(h.logs.join('\n')).toMatch(/engine did not authenticate on port \d+ within 200 ms/);
    expect(h.logs.join('\n')).not.toContain(h.spawnCalls[0].args[5]);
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
    h = await startShim({ delayEngineConnectMs: 120, timing: { disconnectGraceMs: 300 } });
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

  it('cancels a slow attach stop walk while delivering the final disconnect response', async () => {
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
    await h.client.request('attach', { pid: 4242, __cobol: { manifestDirs: [h.manifestDir] } });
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
