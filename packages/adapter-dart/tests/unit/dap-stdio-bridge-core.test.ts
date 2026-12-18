/**
 * TCP ↔ stdio bridge for stdio-only DAP servers (`dart debug_adapter`, `flutter debug-adapter`).
 *
 * The proxy connects over TCP; the bridge spawns the child on the first connection and pipes
 * bytes both ways untouched. Lessons carried from the netcoredbg bridge: end the socket on the
 * child's `close` (not `exit`, which can precede the last stdout chunk), honour the bind host,
 * and exit non-zero when the child cannot be spawned.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { spawn as spawnProcess, type ChildProcess } from 'node:child_process';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
import { createBridge, parseBridgeArgs, type BridgeHandle, type BridgeOptions } from '../../src/bridge/dap-stdio-bridge-core.js';
import { commandNamed } from '../../../../tests/test-utils/helpers/command-name.js';

type SpawnFn = NonNullable<BridgeOptions['spawnFn']>;

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 4242,
    exitCode: null as number | null,
    killed: false,
    kill: vi.fn(() => true),
  });
  // The bridge calls `spawnFn` inside its `connection` handler, and that call is the only
  // signal that the server side has taken the socket and wired the child: the client's own
  // `connect` event says nothing about it (on macOS it fires before the server's callback has
  // run, so a test that drove the child straight after it raced the bridge; issue #1021).
  let markSpawned!: () => void;
  const spawned = new Promise<void>((resolve) => { markSpawned = resolve; });
  const spawnFn: SpawnFn = () => { markSpawned(); return child as unknown as ChildProcess; };
  return Object.assign(child, { spawnFn, spawned });
}

let bridge: BridgeHandle | undefined;
afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
});

/** Connect as the proxy would, and return only once the bridge has spawned the child for it. */
async function connect(handle: BridgeHandle, child: ReturnType<typeof fakeChild>): Promise<net.Socket> {
  const socket = net.connect({ host: '127.0.0.1', port: handle.port });
  await once(socket, 'connect');
  await child.spawned;
  return socket;
}

describe('parseBridgeArgs', () => {
  it('reads --port/--host/--cwd and everything after -- as the child command', () => {
    const a = parseBridgeArgs(['--port', '4711', '--host', '127.0.0.1', '--cwd', 'C:\\proj', '--', 'C:\\dart\\bin\\dart.exe', 'debug_adapter', '--test']);
    expect(a).toEqual({ port: 4711, host: '127.0.0.1', cwd: 'C:\\proj', command: 'C:\\dart\\bin\\dart.exe', args: ['debug_adapter', '--test'] });
  });

  it('rejects a missing port or missing child command', () => {
    expect(() => parseBridgeArgs(['--', 'dart'])).toThrow(/--port/);
    expect(() => parseBridgeArgs(['--port', '1'])).toThrow(/--/);
  });
});

describe('createBridge', () => {
  it('listens before any child is spawned, and spawns the child only on the first connection', async () => {
    const child = fakeChild();
    const spawnFn = vi.fn<SpawnFn>(child.spawnFn);
    bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'linux', command: 'dart', args: ['debug_adapter'], cwd: 'C:\\proj', spawnFn, stderr: new PassThrough() });
    expect(bridge.port).toBeGreaterThan(0);
    expect(spawnFn).not.toHaveBeenCalled();
    const socket = await connect(bridge, child);
    await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
    expect(spawnFn).toHaveBeenCalledWith('dart', ['debug_adapter'], expect.objectContaining({ cwd: 'C:\\proj', stdio: ['pipe', 'pipe', 'pipe'] }));
    socket.destroy();
  });

  it('pipes socket bytes to the child stdin and child stdout bytes back, untouched', async () => {
    const child = fakeChild();
    bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'linux', command: 'dart', args: [], spawnFn: child.spawnFn, stderr: new PassThrough() });
    const socket = await connect(bridge, child);
    const toChild: Buffer[] = [];
    child.stdin.on('data', (d: Buffer) => toChild.push(d));
    const req = 'Content-Length: 2\r\n\r\n{}';
    socket.write(req);
    await vi.waitFor(() => expect(Buffer.concat(toChild).toString()).toBe(req));
    const fromChild: Buffer[] = [];
    socket.on('data', (d: Buffer) => fromChild.push(d));
    child.stdout.write('Content-Length: 15\r\n\r\n{"seq":1,"a":2}');
    await vi.waitFor(() => expect(Buffer.concat(fromChild).toString()).toBe('Content-Length: 15\r\n\r\n{"seq":1,"a":2}'));
    socket.destroy();
  });

  it('keeps the socket open across child exit until the child streams close, then ends it', async () => {
    const child = fakeChild();
    bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'linux', command: 'dart', args: [], spawnFn: child.spawnFn, stderr: new PassThrough() });
    const socket = await connect(bridge, child);
    const got: Buffer[] = [];
    socket.on('data', (d: Buffer) => got.push(d));
    const ended = once(socket, 'end');
    child.emit('exit', 0, null);
    // The last DAP frame can still be in flight after `exit`.
    child.stdout.write('Content-Length: 2\r\n\r\n{}');
    child.stdout.end();
    child.emit('close', 0, null);
    await ended;
    expect(Buffer.concat(got).toString()).toBe('Content-Length: 2\r\n\r\n{}');
    expect(bridge.exitCode).toBe(0);
  });

  it('kills the child and closes the server when the socket goes away', async () => {
    const child = fakeChild();
    bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'linux', command: 'dart', args: [], spawnFn: child.spawnFn, stderr: new PassThrough() });
    const socket = await connect(bridge, child);
    await vi.waitFor(() => expect(child.kill).not.toHaveBeenCalled());
    socket.destroy();
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    await vi.waitFor(() => expect(bridge!.listening).toBe(false));
  });

  it('copies the child stderr to its own stderr line by line, never into the socket', async () => {
    const child = fakeChild();
    const stderr = new PassThrough();
    const err: Buffer[] = [];
    stderr.on('data', (d: Buffer) => err.push(d));
    bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'linux', command: 'dart', args: [], spawnFn: child.spawnFn, stderr });
    const socket = await connect(bridge, child);
    const got: Buffer[] = [];
    socket.on('data', (d: Buffer) => got.push(d));
    child.stderr.write('warning: something\n');
    await vi.waitFor(() => expect(Buffer.concat(err).toString()).toContain('warning: something'));
    expect(got).toHaveLength(0);
    socket.destroy();
  });

  it('reports a spawn failure on stderr and ends the socket with a non-zero exit code', async () => {
    const child = fakeChild();
    const stderr = new PassThrough();
    const err: Buffer[] = [];
    stderr.on('data', (d: Buffer) => err.push(d));
    bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'linux', command: 'C:\\missing\\dart.exe', args: [], spawnFn: child.spawnFn, stderr });
    const socket = await connect(bridge, child);
    const ended = once(socket, 'close');
    await vi.waitFor(() => expect(child.listenerCount('error')).toBeGreaterThan(0));
    child.emit('error', Object.assign(new Error('spawn C:\\missing\\dart.exe ENOENT'), { code: 'ENOENT' }));
    await ended;
    expect(Buffer.concat(err).toString()).toMatch(/ENOENT/);
    expect(bridge.exitCode).not.toBe(0);
  });

  it('refuses a second client while the first is connected', async () => {
    const child = fakeChild();
    bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'linux', command: 'dart', args: [], spawnFn: child.spawnFn, stderr: new PassThrough() });
    const first = await connect(bridge, child);
    const second = net.connect({ host: '127.0.0.1', port: bridge.port });
    await once(second, 'close');
    expect(first.destroyed).toBe(false);
    first.destroy();
  });

  // On Windows `cp.kill()` is TerminateProcess on the direct child alone, and
  // the SDK launcher is never alone (dart.exe → dartvm.exe → flutter.bat → …
  // → the app): the tree goes first, the plain kill is the fallback (#937).
  describe('on Windows (issue #937)', () => {
    const win32 = (child: ReturnType<typeof fakeChild>, killTree: (pid: number) => void) =>
      createBridge({ port: 0, host: '127.0.0.1', platform: 'win32', killTree, command: 'dart', args: [], spawnFn: child.spawnFn, stderr: new PassThrough() });

    it('ends the child tree when the socket goes away, with no plain kill while the tree kill works', async () => {
      const child = fakeChild();
      const killTree = vi.fn();
      bridge = await win32(child, killTree);
      const socket = await connect(bridge, child);
      socket.destroy();
      await vi.waitFor(() => expect(killTree).toHaveBeenCalledWith(4242));
      expect(child.kill).not.toHaveBeenCalled();
      child.exitCode = 1;
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(child.kill).not.toHaveBeenCalled();
    });

    it('falls back to the plain kill when the child outlives the tree kill', async () => {
      const child = fakeChild();
      const killTree = vi.fn();
      bridge = await win32(child, killTree);
      const socket = await connect(bridge, child);
      socket.destroy();
      await vi.waitFor(() => expect(killTree).toHaveBeenCalledWith(4242));
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalled(), { timeout: 2000 });
    });

    it('falls back to the plain kill at once when the tree kill cannot be started', async () => {
      const child = fakeChild();
      const killTree = vi.fn(() => { throw new Error('spawn taskkill ENOENT'); });
      bridge = await win32(child, killTree);
      const socket = await connect(bridge, child);
      socket.destroy();
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    });

    it.each(['exit', 'error'] as const)('waits for the default taskkill %s before falling back (issue #1089)', async (event) => {
      const child = fakeChild();
      const killer = new EventEmitter();
      vi.mocked(spawnProcess).mockClear().mockReturnValueOnce(killer as ChildProcess);
      bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'win32', command: 'dart', args: [], spawnFn: child.spawnFn, stderr: new PassThrough() });
      const socket = await connect(bridge, child);
      socket.destroy();
      await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledWith(commandNamed('taskkill'), ['/PID', '4242', '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 5000
      }));
      try {
        // Slow enumeration must retain the parent beyond the old 300 ms race.
        await new Promise((resolve) => setTimeout(resolve, 450));
        expect(child.kill).not.toHaveBeenCalled();
        expect(child.stdin.writableEnded).toBe(false);
        killer.emit(event, event === 'error' ? new Error('spawn taskkill ENOENT') : 1);
        await vi.waitFor(() => expect(child.kill).toHaveBeenCalledOnce());
        expect(child.listenerCount('exit')).toBe(1); // only the bridge's lifecycle listener
      } finally {
        killer.emit('exit', 1);
      }
    });

    it('close waits for taskkill even if the adapter exits first, without killing it again', async () => {
      const child = fakeChild();
      const killer = new EventEmitter();
      vi.mocked(spawnProcess).mockClear().mockReturnValueOnce(killer as ChildProcess);
      bridge = await createBridge({ port: 0, host: '127.0.0.1', platform: 'win32', command: 'dart', args: [], spawnFn: child.spawnFn, stderr: new PassThrough() });
      await connect(bridge, child);
      let closed = false;
      const closing = bridge.close().then(() => { closed = true; });
      try {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(closed).toBe(false);
        expect(child.listenerCount('exit')).toBe(1);
        killer.emit('exit', 0);
        await closing;
        expect(child.kill).not.toHaveBeenCalled();
      } finally {
        killer.emit('exit', 0);
      }
    });

    it('never kills a child that has already exited (the pid may be someone else\'s by now)', async () => {
      const child = fakeChild();
      child.exitCode = 0;
      const killTree = vi.fn();
      bridge = await win32(child, killTree);
      const socket = await connect(bridge, child);
      socket.destroy();
      await vi.waitFor(() => expect(bridge!.listening).toBe(false));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(killTree).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    });

    it('close() ends the child tree the same way, once', async () => {
      const child = fakeChild();
      const killTree = vi.fn();
      bridge = await win32(child, killTree);
      await connect(bridge, child);
      await bridge.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(killTree).toHaveBeenCalledTimes(1);
      expect(killTree).toHaveBeenCalledWith(4242);
      expect(child.kill).not.toHaveBeenCalled();
    });
  });
});
