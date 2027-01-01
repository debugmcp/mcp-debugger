/**
 * Unit tests for netcoredbg-bridge-core.ts
 *
 * All tests use mock spawn and mock sockets — no real processes or TCP.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import net from 'net';
import { spawn as spawnProcess, type ChildProcess } from 'child_process';

vi.mock('child_process', () => ({ spawn: vi.fn() }));
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createBridge, type BridgeHandle, type BridgeOptions } from '../../src/utils/netcoredbg-bridge-core.js';
import { commandNamed } from '../../../../tests/test-utils/helpers/command-name.js';

type SpawnFn = NonNullable<BridgeOptions['spawnFn']>;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** Minimal mock ChildProcess with piped stdio */
function createMockChildProcess() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
    pid: 12345
  });
}

/** Wait for the TCP server to start listening; returns the OS-assigned port */
function waitForListening(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    if (server.listening) {
      resolve((server.address() as net.AddressInfo).port);
      return;
    }
    server.once('listening', () => resolve((server.address() as net.AddressInfo).port));
    server.once('error', reject);
  });
}

/** Connect a client socket to the bridge */
async function connectClient(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Wait briefly for event handlers to fire */
const tick = () => new Promise((r) => setTimeout(r, 30));

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('netcoredbg-bridge-core', () => {
  let bridge: BridgeHandle;
  let mockCp: ReturnType<typeof createMockChildProcess>;
  let spawnFn: Mock<SpawnFn>;
  let stderrChunks: string[];
  let stderrStream: NodeJS.WritableStream;

  beforeEach(() => {
    mockCp = createMockChildProcess();
    // The bridge only reads stdin/stdout/stderr/kill/pid off the child; the rest of
    // `ChildProcess` is deliberately absent, so the double is cast at this one boundary.
    spawnFn = vi.fn<SpawnFn>().mockReturnValue(mockCp as unknown as ChildProcess);
    stderrChunks = [];
    // Likewise: the bridge only ever calls `write`.
    stderrStream = {
      write: (chunk: string | Uint8Array) => { stderrChunks.push(String(chunk)); return true; }
    } as unknown as NodeJS.WritableStream;
  });

  afterEach(() => {
    bridge?.cleanup();
  });

  it('creates a TCP server on the specified port', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    await waitForListening(bridge.server);
    expect(bridge.server.listening).toBe(true);
    const addr = bridge.server.address() as net.AddressInfo;
    expect(addr.port).toBeGreaterThan(0);
  });

  it('spawns netcoredbg with correct args on first connection', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    expect(spawnFn).toHaveBeenCalledOnce();
    expect(spawnFn).toHaveBeenCalledWith(
      '/usr/bin/netcoredbg',
      ['--interpreter=vscode'],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] })
    );

    client.destroy();
  });

  it('sets TCP_NODELAY on the accepted client socket (issue #1608)', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const accepted = new Promise<net.Socket>((resolve) => {
      bridge.server.once('connection', resolve);
    });
    const setNoDelay = vi.spyOn(net.Socket.prototype, 'setNoDelay');
    let client: net.Socket | undefined;
    try {
      client = await connectClient(port);
      const serverSocket = await accepted;

      const callsForServerSocket = setNoDelay.mock.calls.filter(
        (_args, idx) => setNoDelay.mock.instances[idx] === serverSocket
      );
      expect(callsForServerSocket, 'accepted socket should enable TCP_NODELAY').not.toHaveLength(0);
      expect(callsForServerSocket.at(-1)?.[0] ?? true).toBe(true);
    } finally {
      client?.destroy();
      setNoDelay.mockRestore();
    }
  });

  it('forwards TCP data → netcoredbg stdin', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    const stdinWrite = vi.spyOn(mockCp.stdin, 'write');
    const payload = Buffer.from('Content-Length: 5\r\n\r\nhello');
    client.write(payload);
    await tick();

    expect(stdinWrite).toHaveBeenCalledWith(payload);
    client.destroy();
  });

  it('forwards netcoredbg stdout → TCP socket', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    const received: Buffer[] = [];
    client.on('data', (d: Buffer) => received.push(d));

    const chunk = Buffer.from('Content-Length: 3\r\n\r\nfoo');
    mockCp.stdout.emit('data', chunk);
    await tick();

    expect(Buffer.concat(received).toString()).toBe(chunk.toString());
    client.destroy();
  });

  it('rejects second TCP connection (single-client)', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client1 = await connectClient(port);
    await tick();

    // Second connection should be immediately destroyed
    const client2 = await connectClient(port);
    const closed = new Promise<void>((resolve) => {
      client2.on('close', resolve);
    });
    await closed;

    // Only one spawn should have happened
    expect(spawnFn).toHaveBeenCalledOnce();
    client1.destroy();
  });

  it('cleans up on TCP socket close', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    client.destroy();
    await tick();

    expect(mockCp.kill).toHaveBeenCalled();
  });

  it('cleans up once netcoredbg has closed', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    const ended = new Promise<void>((resolve) => {
      client.on('end', resolve);
      client.on('close', resolve);
    });

    mockCp.emit('exit', 0, null);
    mockCp.emit('close', 0, null);
    await ended;
  });

  it('keeps the socket open across netcoredbg exit until its streams close, then ends it (issue #878)', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    const received: Buffer[] = [];
    client.on('data', (d: Buffer) => received.push(d));
    const ended = new Promise<void>((resolve) => client.on('end', resolve));

    // Node fires `exit` when the process ends and `close` when its stdio has
    // drained: the last DAP frame can still be in the stdout pipe at `exit`.
    mockCp.emit('exit', 0, null);
    const lastFrame = Buffer.from('Content-Length: 2\r\n\r\n{}');
    mockCp.stdout.emit('data', lastFrame);
    mockCp.emit('close', 0, null);
    await ended;

    expect(Buffer.concat(received).toString()).toBe(lastFrame.toString());
    expect(stderrChunks.join('')).toBe('netcoredbg closed (code=0, signal=null)\n');
  });

  it('survives the proxy closing first and the child closing afterwards', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    client.destroy();
    await tick();
    expect(mockCp.kill).toHaveBeenCalled();

    // The late exit/close of the killed child must neither throw nor double-end.
    mockCp.emit('exit', null, 'SIGTERM');
    mockCp.emit('close', null, 'SIGTERM');
    await tick();
    expect(stderrChunks.join('')).toBe('netcoredbg closed (code=null, signal=SIGTERM)\n');
  });

  it('stops forwarding socket bytes to netcoredbg stdin once it has exited', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    const stdinWrite = vi.spyOn(mockCp.stdin, 'write');
    mockCp.emit('exit', 0, null);
    client.write(Buffer.from('Content-Length: 2\r\n\r\n{}'));
    await tick();

    expect(stdinWrite).not.toHaveBeenCalled();
    mockCp.emit('close', 0, null);
  });

  it('logs a netcoredbg stdin error instead of dying on it', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    mockCp.stdin.emit('error', new Error('EPIPE'));
    await tick();

    expect(stderrChunks.join('')).toContain('netcoredbg stdin: EPIPE');
    client.destroy();
  });

  it('handles netcoredbg spawn error', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    const closed = new Promise<void>((resolve) => {
      client.on('close', resolve);
    });

    mockCp.emit('error', new Error('ENOENT'));
    await closed;

    expect(stderrChunks.join('')).toContain('netcoredbg error: ENOENT');
  });

  it('logs netcoredbg stderr to stderr stream', async () => {
    bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'linux' });
    const port = await waitForListening(bridge.server);

    const client = await connectClient(port);
    await tick();

    mockCp.stderr.emit('data', Buffer.from('warning: something'));
    await tick();

    expect(stderrChunks.join('')).toContain('warning: something');
    client.destroy();
  });

  // On Windows `cp.kill()` is TerminateProcess on netcoredbg alone, and its
  // launched debuggee sits below it: the tree goes first, the plain kill is
  // the fallback, and nothing new reaches stderr on the way (#937).
  describe('on Windows (issue #937)', () => {
    let killTree: Mock<(pid: number) => void>;

    beforeEach(() => {
      killTree = vi.fn<(pid: number) => void>();
    });

    async function connectedBridge(): Promise<net.Socket> {
      bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'win32', killTree });
      const port = await waitForListening(bridge.server);
      const client = await connectClient(port);
      await tick();
      return client;
    }

    it('ends the child tree on socket close, with no plain kill and no extra stderr', async () => {
      const client = await connectedBridge();

      client.destroy();
      await tick();

      expect(killTree).toHaveBeenCalledWith(12345);
      expect(mockCp.kill).not.toHaveBeenCalled();
      expect(stderrChunks).toEqual([]);
    });

    it('falls back to the plain kill when the child outlives the tree kill', async () => {
      const client = await connectedBridge();

      client.destroy();
      await vi.waitFor(() => expect(mockCp.kill).toHaveBeenCalled(), { timeout: 2000 });
      expect(killTree).toHaveBeenCalledWith(12345);
    });

    it.each(['exit', 'error'] as const)('waits for the default taskkill %s before falling back (issue #1089)', async (event) => {
      const killer = new EventEmitter();
      vi.mocked(spawnProcess).mockClear().mockReturnValueOnce(killer as ChildProcess);
      bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'win32' });
      const client = await connectClient(await waitForListening(bridge.server));
      await tick();
      client.destroy();
      await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledWith(commandNamed('taskkill'), ['/PID', '12345', '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 5000
      }));
      try {
        await new Promise((resolve) => setTimeout(resolve, 450));
        expect(mockCp.kill).not.toHaveBeenCalled();
        expect(mockCp.stdin.writableEnded).toBe(false);
        killer.emit(event, event === 'error' ? new Error('spawn taskkill ENOENT') : 1);
        await vi.waitFor(() => expect(mockCp.kill).toHaveBeenCalledOnce());
        expect(mockCp.listenerCount('exit')).toBe(1);
      } finally {
        killer.emit('exit', 1);
      }
    });

    it('does not kill an adapter that exits while taskkill is still running', async () => {
      const killer = new EventEmitter();
      vi.mocked(spawnProcess).mockClear().mockReturnValueOnce(killer as ChildProcess);
      bridge = createBridge('/usr/bin/netcoredbg', 0, { spawnFn, stderr: stderrStream, platform: 'win32' });
      await connectClient(await waitForListening(bridge.server));
      await tick();
      bridge.cleanup();
      (mockCp as unknown as { exitCode: number | null }).exitCode = 0;
      mockCp.emit('exit', 0, null);
      killer.emit('exit', 0);
      await tick();
      expect(mockCp.kill).not.toHaveBeenCalled();
      expect(mockCp.listenerCount('exit')).toBe(1);
    });

    it('skips a child that has already exited (the pid may be someone else\'s by now)', async () => {
      const client = await connectedBridge();
      (mockCp as unknown as { exitCode: number | null }).exitCode = 0;

      client.destroy();
      await tick();

      expect(killTree).not.toHaveBeenCalled();
      expect(mockCp.kill).not.toHaveBeenCalled();
    });

    it('cleanup() ends the child tree the same way', async () => {
      await connectedBridge();

      bridge.cleanup();
      await tick();

      // cleanup() destroys the client too, whose close is a second endChild: once.
      expect(killTree).toHaveBeenCalledTimes(1);
      expect(killTree).toHaveBeenCalledWith(12345);
      expect(mockCp.kill).not.toHaveBeenCalled();
    });
  });
});
