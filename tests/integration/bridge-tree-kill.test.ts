/**
 * The Dart and .NET bridges end their adapter when the worker's socket goes
 * away. On Windows `cp.kill()` is TerminateProcess on the direct child alone,
 * and the adapter is never alone (`dart.exe` → `dartvm.exe` → flutter.bat →
 * … → the app; netcoredbg → the debuggee): everything below the child was
 * re-parented and kept running (issue #937). Real processes: the bridge's
 * child and detached grandchild announce their own PIDs before disconnect.
 *
 * On POSIX the bridge alone is not expected to reach the grandchild — the
 * proxy's process-group kill covers that, and there is no proxy here — so
 * only the direct child is asserted gone there.
 */
import { describe, expect, it, onTestFinished } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import net from 'node:net';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createBridge as createDartBridge } from '../../packages/adapter-dart/src/bridge/dap-stdio-bridge-core.js';
import { createBridge as createDotnetBridge } from '../../packages/adapter-dotnet/src/utils/netcoredbg-bridge-core.js';
import { CAPTURE_TIMEOUT_MS, captureProcesses, exitWaitBudgetMs, isProcessAlive } from '../test-utils/helpers/process-table.js';

const BRIDGE_TEST_TIMEOUT_MS = 15_000 + CAPTURE_TIMEOUT_MS + exitWaitBudgetMs() + 10_000;

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-937-'));
  // Release even a detached POSIX grandchild or a late starter after a failed
  // assertion. No signal is sent to a remembered (possibly reused) PID.
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return {
    args: [fileURLToPath(new URL('../fixtures/bridge-tree.mjs', import.meta.url)), directory, 'child'],
    async disconnect(port: number) {
      const socket = net.connect({ host: '127.0.0.1', port });
      try {
        await once(socket, 'connect');
        await expect.poll(async () => (await readdir(directory)).length, { timeout: 15_000 }).toBe(2);
        const names = (await readdir(directory)).sort();
        expect(names).toEqual([expect.stringMatching(/^child-\d+$/), expect.stringMatching(/^grandchild-\d+$/)]);
        const pids = names.map(name => Number(name.split('-')[1]));
        expect(pids.every(isProcessAlive)).toBe(true);
        const tree = await captureProcesses(process.platform === 'win32' ? pids : pids.slice(0, 1));
        socket.destroy();
        expect(await tree.waitForExit('node'), 'survivors after disconnect').toEqual([]);
      } finally {
        socket.destroy();
      }
    },
  };
}

describe('bridge socket-gone ends the adapter tree, not just the direct child (issue #937)', () => {
  it('dart bridge', async () => {
    const tree = await fixture();
    const bridge = await createDartBridge({
      port: 0,
      host: '127.0.0.1',
      command: process.execPath,
      args: tree.args,
      stderr: new PassThrough()
    });
    try {
      await tree.disconnect(bridge.port);
      await expect.poll(() => bridge.exitCode, { timeout: 5000 }).toBeDefined();
    } finally {
      await bridge.close();
    }
  }, BRIDGE_TEST_TIMEOUT_MS);

  it('netcoredbg bridge', async () => {
    const tree = await fixture();
    // The bridge spawns `<netcoredbg> --interpreter=vscode`; the injected spawn
    // runs the fixture instead, through the real child_process.
    const spawnFn = (_cmd: string, _args: string[], opts: SpawnOptions): ChildProcess =>
      spawn(process.execPath, tree.args, { ...opts, windowsHide: true });
    const bridge = createDotnetBridge('netcoredbg', 0, { spawnFn, stderr: new PassThrough() });
    try {
      await once(bridge.server, 'listening');
      const { port } = bridge.server.address() as net.AddressInfo;
      await tree.disconnect(port);
    } finally {
      bridge.cleanup();
    }
  }, BRIDGE_TEST_TIMEOUT_MS);
});
