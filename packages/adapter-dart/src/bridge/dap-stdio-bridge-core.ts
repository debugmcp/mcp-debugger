/**
 * TCP ↔ stdio bridge for stdio-only DAP servers (`dart debug_adapter`, `flutter debug-adapter`).
 *
 * The proxy worker only connects to debug adapters over TCP. This bridge listens on a loopback
 * port, spawns the real adapter on the first connection, and pipes bytes both ways without
 * parsing them. Design points (several learned from the netcoredbg bridge):
 *
 * - the socket is ended on the child's `close` event, never on `exit` — the last DAP frames can
 *   still be in the stdout pipe after `exit`;
 * - the child's stderr goes to the bridge's own stderr (the proxy's adapter manager line-buffers
 *   and sanitises it) and never into the DAP stream;
 * - a spawn failure is reported on stderr, ends the socket, and sets a non-zero exit code;
 * - exactly one client is served; later connections are refused.
 *
 * This file has no dependencies outside Node so it can be bundled into one self-contained script.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import net from 'node:net';
import type { Writable } from 'node:stream';

/**
 * taskkill by its full path. Node on Windows looks for a program given by bare name in the
 * working directory before PATH, and this bridge runs in the debugged program's directory.
 */
const TASKKILL = `${process.env.SystemRoot || process.env.windir || 'C:\\Windows'}\\System32\\taskkill.exe`;

export interface BridgeArgs {
  port: number;
  host?: string;
  cwd?: string;
  command: string;
  args: string[];
}

export interface BridgeOptions extends BridgeArgs {
  /** Injected for tests; defaults to `child_process.spawn`. */
  spawnFn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** Where the child's stderr and the bridge's own diagnostics go; defaults to `process.stderr`. */
  stderr?: Writable;
  env?: NodeJS.ProcessEnv;
  /** Injected for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /**
   * Ends a process tree (Windows only). A promise settles when the bounded
   * killer exits; void keeps the legacy grace.
   */
  killTree?: (pid: number) => void | Promise<void>;
}

/** Legacy injected killers cannot report completion, so retain their fallback grace. */
const TREE_KILL_GRACE_MS = 300;
/** Bound a wedged taskkill, then wait for its exit before touching the adapter. */
const TREE_KILL_TIMEOUT_MS = 5000;

/** Never kill the adapter before taskkill has finished enumerating its descendants (#1089). */
function taskkillTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const killer = nodeSpawn(TASKKILL, ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true, timeout: TREE_KILL_TIMEOUT_MS
    });
    // spawn's timeout terminates a hung helper. Wait for exit even on that path,
    // so a late taskkill cannot inspect a pid after the plain fallback frees it.
    killer.once('exit', () => resolve());
    killer.once('error', () => resolve());
  });
}

/** Children a tree kill has already been issued for, so the socket-gone and close() paths do not repeat it. */
const treeKillIssued = new WeakSet<ChildProcess>();
const treeKillCompletion = new WeakMap<ChildProcess, Promise<void>>();

/**
 * End the child. On Windows `cp.kill()` is TerminateProcess on the direct child alone, and the
 * Dart/Flutter SDK adapter is never alone (`dart.exe` → `dartvm.exe` → flutter.bat → … → the app):
 * everything below it was re-parented and left running (issue #937). So the tree goes first —
 * `taskkill /T /F`, the proxy worker's own idiom — and the plain kill follows only after taskkill
 * exits or fails (its own timeout bounds a hung helper). A 300 ms grace applies only to legacy
 * injected killers that cannot report completion. A synchronous spawn failure falls back at once.
 * POSIX keeps `cp.kill()`: the proxy's process-group
 * kill covers the tree there. A child that has already exited is never touched: Node holds the
 * process handle until the tick that records its exit, so while `exitCode` is still null the pid
 * cannot have been recycled, and once it is set it may be someone else's. (Mirrored in the
 * netcoredbg bridge, which is dependency-free by the same rule.)
 */
function endChild(
  cp: ChildProcess,
  platform: NodeJS.Platform,
  killTree: (pid: number) => void | Promise<void>
): void | Promise<void> {
  const pending = treeKillCompletion.get(cp);
  if (pending) return pending;
  if ((cp.exitCode ?? null) !== null || cp.killed) return;
  const plainKill = (): void => {
    if ((cp.exitCode ?? null) === null && !cp.killed) {
      try { cp.kill(); } catch { /* already gone */ }
    }
  };
  if (platform !== 'win32' || cp.pid === undefined) {
    plainKill();
    return;
  }
  if (treeKillIssued.has(cp)) return;
  treeKillIssued.add(cp);
  let completed: void | Promise<void>;
  try {
    completed = killTree(cp.pid);
  } catch {
    plainKill();
    return;
  }
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const cancel = (): void => {
    finished = true;
    if (fallback !== undefined) clearTimeout(fallback);
    cp.off('exit', cancel);
  };
  const finish = (): void => {
    if (finished) return;
    cancel();
    plainKill();
  };
  cp.once('exit', cancel);
  if (completed) {
    const pending = completed.then(finish, finish);
    treeKillCompletion.set(cp, pending);
    return pending;
  } else {
    fallback = setTimeout(finish, TREE_KILL_GRACE_MS);
    fallback.unref?.();
  }
}

export interface BridgeHandle {
  readonly port: number;
  readonly listening: boolean;
  /** Set once the child has exited (its exit code) or could not be spawned (1). */
  readonly exitCode: number | undefined;
  /** Resolves when the server has closed and any Windows tree-kill helper has exited. */
  close(): Promise<void>;
  /** Resolves with the exit code when the session is over (child closed or spawn failed). */
  readonly done: Promise<number>;
}

/** `--port N [--host H] [--cwd D] -- <command> [args…]` */
export function parseBridgeArgs(argv: string[]): BridgeArgs {
  const sep = argv.indexOf('--');
  if (sep < 0 || sep === argv.length - 1) {
    throw new Error('usage: dap-stdio-bridge --port <port> [--host <host>] [--cwd <dir>] -- <command> [args...]');
  }
  const own = argv.slice(0, sep);
  const child = argv.slice(sep + 1);
  const out: Partial<BridgeArgs> = { command: child[0], args: child.slice(1) };
  for (let i = 0; i < own.length; i++) {
    const key = own[i];
    const value = own[i + 1];
    if (key === '--port') { out.port = Number(value); i++; }
    else if (key === '--host') { out.host = value; i++; }
    else if (key === '--cwd') { out.cwd = value; i++; }
    else throw new Error(`unknown bridge option ${key}`);
  }
  if (out.port === undefined || !Number.isInteger(out.port) || out.port < 0) {
    throw new Error('dap-stdio-bridge: --port <port> is required');
  }
  return out as BridgeArgs;
}

export function createBridge(options: BridgeOptions): Promise<BridgeHandle> {
  const spawnFn = options.spawnFn ?? nodeSpawn;
  const stderr = options.stderr ?? process.stderr;
  const host = options.host ?? '127.0.0.1';
  const platform = options.platform ?? process.platform;
  const killTree = options.killTree ?? taskkillTree;
  const log = (line: string): void => { stderr.write(`[dap-stdio-bridge] ${line}\n`); };

  let child: ChildProcess | undefined;
  let socket: net.Socket | undefined;
  let exitCode: number | undefined;
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => { resolveDone = resolve; });
  const finish = (code: number): void => {
    if (exitCode !== undefined) return;
    exitCode = code;
    resolveDone(code);
  };

  const server = net.createServer((conn) => {
    if (socket) {
      log('refusing a second client');
      conn.destroy();
      return;
    }
    socket = conn;
    conn.setNoDelay(true);
    log(`client connected; spawning ${options.command} ${options.args.join(' ')}`);
    try {
      child = spawnFn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      log(`spawn failed: ${(err as Error).message}`);
      finish(1);
      conn.end();
      server.close();
      return;
    }
    const cp = child;

    cp.on('error', (err: NodeJS.ErrnoException) => {
      log(`${options.command}: ${err.message}`);
      finish(1);
      conn.end();
      server.close();
    });

    // stderr → our stderr, line by line, never into the DAP stream.
    let errBuf = '';
    cp.stderr?.on('data', (chunk: Buffer) => {
      errBuf += chunk.toString('utf8');
      let idx: number;
      while ((idx = errBuf.indexOf('\n')) >= 0) {
        stderr.write(errBuf.slice(0, idx + 1));
        errBuf = errBuf.slice(idx + 1);
      }
    });
    cp.stderr?.on('end', () => { if (errBuf) { stderr.write(errBuf + '\n'); errBuf = ''; } });

    // Byte-transparent piping both ways. Nothing is written to a child that has ended: the
    // Flutter adapter exits by itself right after terminate/disconnect (measured) while the
    // proxy's follow-up request is still on its way, and a write to the dead pipe raises EPIPE.
    let childEnded = false;
    cp.stdin?.on('error', (err: NodeJS.ErrnoException) => { log(`adapter stdin: ${err.message}`); });
    conn.on('data', (chunk: Buffer) => {
      if (!childEnded && cp.stdin && !cp.stdin.destroyed && cp.stdin.writable) cp.stdin.write(chunk);
    });
    cp.stdout?.on('data', (chunk: Buffer) => { if (!conn.destroyed) conn.write(chunk); });

    cp.on('exit', () => { childEnded = true; });
    cp.on('close', (code, signal) => {
      childEnded = true;
      log(`adapter closed code=${code} signal=${signal}`);
      finish(code ?? (signal ? 1 : 0));
      conn.end();
      server.close();
    });

    const onSocketGone = (): void => {
      socket = undefined;
      // EOF can make the adapter exit before taskkill enumerates its tree.
      if (platform !== 'win32') {
        try { cp.stdin?.end(); } catch { /* already closed */ }
      }
      endChild(cp, platform, killTree);
      server.close();
    };
    conn.on('close', onSocketGone);
    conn.on('error', (err) => { log(`socket error: ${err.message}`); });
  });

  return new Promise<BridgeHandle>((resolve, reject) => {
    server.once('error', (err) => { log(`listen failed: ${err.message}`); reject(err); });
    server.listen(options.port, host, () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        get port() { return addr.port; },
        get listening() { return server.listening; },
        get exitCode() { return exitCode; },
        done,
        close: async () => {
          try { socket?.destroy(); } catch { /* ignore */ }
          const ending = child ? endChild(child, platform, killTree) : undefined;
          await new Promise<void>((res) => {
            if (!server.listening) { res(); return; }
            server.close(() => res());
          });
          // The entry point exits after close(): keep the helper alive until it
          // has finished, including when the adapter itself exited first.
          await ending;
        },
      });
    });
  });
}
