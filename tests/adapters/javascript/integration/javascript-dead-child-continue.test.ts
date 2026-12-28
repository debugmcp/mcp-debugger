/**
 * Real js-debug integration test for dead child connections (issue #1474).
 *
 * Spawns the real vendored js-debug adapter, launches a real Node.js program
 * (stopOnEntry), waits for real in-session child adoption, then deterministically
 * destroys the child's TCP socket while keeping the parent (launcher) socket open.
 *
 * Verifies that continue, next, stepIn, stepOut, pause, stackTrace, and evaluate
 * addressed to the session never answer as success once the child connection is
 * destroyed or closed.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { JsDebugAdapterPolicy } from '@debugmcp/shared';
import { MinimalDapClient } from '../../../../src/proxy/minimal-dap.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const jsDebugServer = path.join(root, 'packages/adapter-javascript/vendor/js-debug/vsDebugServer.cjs');
const simpleScript = path.join(root, 'examples/javascript/simple_test.js');

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Expected TCP port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function spawnJsDebug(): Promise<{ proc: ChildProcess; port: number }> {
  const port = await findFreePort();
  const proc = spawn(process.execPath, [jsDebugServer, String(port), '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('js-debug did not start listening')), 15_000);
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text.includes('Debug server listening')) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.once('error', (err) => { clearTimeout(timer); reject(err); });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`js-debug exited early (${code})`)); });
  });
  return { proc, port };
}

async function launchAndAdoptChild(port: number): Promise<{
  parent: MinimalDapClient;
  child: MinimalDapClient;
  threadId: number;
}> {
  const parent = new MinimalDapClient('127.0.0.1', port, JsDebugAdapterPolicy);
  await parent.connect();

  const initialized = once(parent, 'initialized');
  const adopted = once(parent, 'child-adopted');
  const stopped = once(parent, 'stopped');

  await parent.sendRequest('initialize', {
    clientID: 'mcp-test',
    adapterID: 'pwa-node',
    pathFormat: 'path',
    linesStartAt1: true,
    columnsStartAt1: true,
    supportsStartDebuggingRequest: true
  });
  await initialized;
  await parent.sendRequest('configurationDone', {});
  await parent.sendRequest('launch', {
    type: 'pwa-node',
    request: 'launch',
    program: simpleScript,
    stopOnEntry: true,
    runtimeExecutable: process.execPath,
    console: 'internalConsole',
    autoAttachChildProcesses: false
  });

  await adopted;
  const [stopBody] = (await stopped) as [DebugProtocol.StoppedEvent['body']];
  const child = (parent as unknown as { activeChild: MinimalDapClient | null }).activeChild;
  if (!child) throw new Error('Expected adopted child client');
  return { parent, child, threadId: stopBody.threadId ?? 1 };
}

describe('JavaScript real js-debug: dead child connection (#1474)', () => {
  const procs: ChildProcess[] = [];
  const clients: MinimalDapClient[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      try { clients.pop()!.shutdown('test cleanup'); } catch { /* ignore */ }
    }
    while (procs.length > 0) {
      const p = procs.pop()!;
      if (p.exitCode === null && !p.killed) {
        p.kill('SIGKILL');
      }
    }
  });

  it('rejects continue, step, pause, stackTrace and evaluate once the real js-debug child socket closes', async () => {
    const { proc, port } = await spawnJsDebug();
    procs.push(proc);

    const { parent, child, threadId } = await launchAndAdoptChild(port);
    clients.push(parent);

    // Wait for child close so activeChild is cleared while parent stays connected to js-debug.
    const closed = once(child, 'close');
    const childSocket = (child as unknown as { socket: net.Socket }).socket;
    childSocket.destroy();
    await closed;

    // Parent launcher socket is still open, yet every routed request must fail, never succeed.
    const parentSocket = (parent as unknown as { socket: net.Socket }).socket;
    expect(parentSocket.destroyed).toBe(false);

    for (const [command, args] of [
      ['continue', { threadId }],
      ['next', { threadId }],
      ['stepIn', { threadId }],
      ['stepOut', { threadId }],
      ['pause', { threadId }],
      ['stackTrace', { threadId }],
      ['evaluate', { expression: '1 + 1' }]
    ] as const) {
      await expect(
        parent.sendRequest(command, args),
        `expected '${command}' on dead real js-debug child to reject`
      ).rejects.toThrow(/ended|disconnected|not connected|destroyed|no debug target/i);
    }
  }, 30_000);

  it('rejects continue synchronously after destroying the real js-debug child socket (before close event)', async () => {
    const { proc, port } = await spawnJsDebug();
    procs.push(proc);

    const { parent, child, threadId } = await launchAndAdoptChild(port);
    clients.push(parent);

    // Destroy the real child TCP socket and immediately invoke continue before I/O close fires.
    const childSocket = (child as unknown as { socket: net.Socket }).socket;
    childSocket.destroy();

    await expect(parent.sendRequest('continue', { threadId })).rejects.toThrow(
      /ended|disconnected|not connected|destroyed|no debug target/i
    );
  }, 30_000);

  it('rejects continue when the real js-debug child is closing (never synthesizes success)', async () => {
    const { proc, port } = await spawnJsDebug();
    procs.push(proc);

    const { parent, child, threadId } = await launchAndAdoptChild(port);
    clients.push(parent);

    // Shut down the child connection directly (closing state, parent stays alive).
    child.shutdown('closing');

    await expect(parent.sendRequest('continue', { threadId })).rejects.toThrow(
      /ended|disconnected|not connected|destroyed|no debug target/i
    );
  }, 30_000);
});
