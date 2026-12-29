/**
 * What an attach by processId leaves in a Node.js target, said, never undone
 * (issue #1261). This server closes no inspector, and the answers say what
 * the attach observed in one field, `inspector`. With a real Node target and
 * the built server, this pins:
 *
 *   1. an attach that saw the port refuse, signalled, and saw an inspector
 *      answer says that, in that order; the detach and the close say what one
 *      probe of that address sees; it still listens, and the process serves;
 *   2. one that was already open is said to be left as it was;
 *   3. an attach by port says nothing about it;
 *   4. two sessions on one target: neither one's end closes anything.
 *
 * Ports: each target is started with `--inspect-port=<n>` (where a signal
 * opens it) or `--inspect=<n>` on a free port. By default the kernel picks
 * it; MCP_TEST_INSPECT_PORT_RANGE=<from>-<to> picks from a range instead.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { releasedTargetServingOrEngineCrashed } from '../../../test-utils/helpers/released-fork-outcome.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const serverScript = path.join(root, 'examples/javascript/idle_server_attach_target.js');

interface Answer extends ToolAnswer { inspector?: string }
interface Target {
  proc: ChildProcess;
  pid: number;
  httpPort: number;
  inspectPort: number;
  exit?: { code: number | null; signal: NodeJS.Signals | null; at: string };
}

let server: StdioClientHandle;
let targets: Target[] = [];
const usedPorts = new Set<number>();

/** Preserve the socket error for a failed post-release check. */
function probePort(port: number): Promise<{ listening: boolean; probeError?: string }> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve({ listening: true }); });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve({ listening: false, probeError: error.code ?? error.message }));
  });
}

/** A port nothing on this host listens on, never handed out twice in this file. */
async function freePort(): Promise<number> {
  const range = /^(\d+)-(\d+)$/.exec(process.env.MCP_TEST_INSPECT_PORT_RANGE ?? '');
  if (range) {
    for (let port = Number(range[1]); port <= Number(range[2]); port++) {
      if (!usedPorts.has(port) && !(await probePort(port)).listening) {
        usedPorts.add(port);
        return port;
      }
    }
    throw new Error(`no free port in MCP_TEST_INSPECT_PORT_RANGE=${process.env.MCP_TEST_INSPECT_PORT_RANGE}`);
  }
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))));
      });
    });
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return port;
    }
  }
}

/** The idle HTTP fixture, with its inspector closed (`--inspect-port`) or already open (`--inspect`). */
async function startTarget(inspector: 'closed' | 'open'): Promise<Target> {
  const inspectPort = await freePort();
  const flag = inspector === 'open' ? `--inspect=127.0.0.1:${inspectPort}` : `--inspect-port=127.0.0.1:${inspectPort}`;
  const proc = spawn(process.execPath, [flag, serverScript], { cwd: path.dirname(serverScript), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const target: Target = { proc, pid: proc.pid!, httpPort: 0, inspectPort };
  targets.push(target);
  target.httpPort = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the target did not listen: ${stdout} ${stderr}`)), 30000);
    const check = () => {
      const served = /listening (\d+)/.exec(stdout);
      const ready = inspector === 'closed' || /Debugger listening on/.test(stderr);
      if (served && ready) { clearTimeout(timer); resolve(Number(served[1])); }
    };
    proc.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); check(); });
    proc.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); check(); });
    proc.once('exit', (code, signal) => {
      target.exit = { code, signal, at: new Date().toISOString() };
      clearTimeout(timer);
      reject(new Error(`target exited (code=${code}, signal=${signal}): ${stderr}`));
    });
  });
  return target;
}

function get(port: number, timeoutMs = 10000): Promise<string> {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/work', agent: false }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve(body.trim()));
      response.on('error', (error) => resolve(`failed: ${error.message}`));
    });
    request.setTimeout(timeoutMs, () => { request.destroy(); resolve(`no answer within ${timeoutMs} ms`); });
    request.on('error', (error) => resolve(`failed: ${error.message}`));
  });
}

async function expectOpenAndServing(target: Target, answer?: Answer) {
  const inspector = answer && { actual: answer.inspector, expected: listeningNow(target), at: new Date().toISOString() };
  const [probe, httpAnswer] = await Promise.all([probePort(target.inspectPort), get(target.httpPort)]);
  // Socket errors can arrive before the child's exit event. Never retry a failed probe.
  if (!target.exit && (!probe.listening || !httpAnswer.startsWith('work done:') || inspector?.actual !== inspector?.expected)) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 1000);
      function done() {
        clearTimeout(timer);
        target.proc.off('exit', done);
        resolve();
      }
      target.proc.once('exit', done);
    });
  }
  return releasedTargetServingOrEngineCrashed({
    exit: target.exit, inspectPort: target.inspectPort, ...probe, httpAnswer, inspector
  });
}

const call = (name: string, args: Record<string, unknown> = {}): Promise<Answer> => server.call<Answer>(name, args);
const attachByPid = (target: Target): Promise<Answer> =>
  call('attach_to_process', { processId: target.pid, port: target.inspectPort, stopOnEntry: false, verifyTimeout: 20000 });
function detach(target: Target, sessionId?: string): Promise<Answer> {
  expect(target.exit, 'target exited before detach').toBeUndefined();
  return call('detach_from_process', sessionId ? { sessionId } : {});
}

const signalled = (target: Target) =>
  `signalled: 127.0.0.1:${target.inspectPort} refused this attach's first probe, this attach then signalled PID ${target.pid}, ` +
  'and an inspector answered there after the signal, unauthenticated; this server does not close it';
const listeningNow = (target: Target) =>
  `listening: an inspector answers on 127.0.0.1:${target.inspectPort}, unauthenticated ` +
  `(one answered there after this attach signalled PID ${target.pid}); this server does not close it`;
const found = (target: Target) =>
  `an inspector answered this attach's first probe on 127.0.0.1:${target.inspectPort}, so no signal was sent`;

beforeEach(async () => {
  server = await startStdioClient({ name: 'js-attach-inspector-stays-open', callTimeoutMs: 60_000 });
});

afterEach(async () => {
  await server?.close();
  for (const target of targets) {
    if (target.proc.exitCode === null && target.proc.signalCode === null) target.proc.kill();
  }
  targets = [];
});

describe('the inspector an attach by processId leaves in the target (issue #1261)', () => {
  it('an attach that signalled says what it saw; detach and close say it still listens; nothing closes it', async () => {
    const target = await startTarget('closed');
    await server.createSession('javascript', 'inspector-opened');
    const { listening: open } = await probePort(target.inspectPort);
    expect(target.exit, 'target exited before attach').toBeUndefined();
    expect(open, `target still alive, 127.0.0.1:${target.inspectPort} already listens`).toBe(false);

    const attached = await attachByPid(target);
    expect(attached.success, JSON.stringify(attached)).toBe(true);
    expect(attached.inspector).toBe(signalled(target));

    const detached = await detach(target);
    if (await expectOpenAndServing(target, detached) === 'engine-crash') return;

    const closed = await call('close_debug_session');
    server.sessionId = undefined;
    await expectOpenAndServing(target, closed);
  }, 120000);

  it('one that was already open is left as it was, and the answers say so', async () => {
    const target = await startTarget('open');
    await server.createSession('javascript', 'inspector-found');

    const attached = await attachByPid(target);
    expect(attached.success, JSON.stringify(attached)).toBe(true);
    expect(attached.inspector).toBe(`already open: ${found(target)}; this server does not close it`);

    const detached = await detach(target);
    expect(detached.inspector).toBe(`left as it was: ${found(target)}; this server does not close it`);
    await expectOpenAndServing(target);
  }, 120000);

  it('an attach by port says nothing about it', async () => {
    const target = await startTarget('open');
    await server.createSession('javascript', 'inspector-by-port');

    const attached = await call('attach_to_process', { host: '127.0.0.1', port: target.inspectPort, stopOnEntry: false, verifyTimeout: 20000 });
    expect(attached.success, JSON.stringify(attached)).toBe(true);
    expect(attached).not.toHaveProperty('inspector');
    expect(await detach(target)).not.toHaveProperty('inspector');
    await expectOpenAndServing(target);
  }, 120000);

  it('two sessions on one target: neither one\'s end closes anything under the other', async () => {
    const target = await startTarget('closed');
    const first = await server.createSession('javascript', 'inspector-first');
    expect((await attachByPid(target)).inspector).toBe(signalled(target));

    const second = await server.createSession('javascript', 'inspector-second');
    expect((await attachByPid(target)).inspector).toBe(`already open: ${found(target)}; this server does not close it`);

    const detached = await detach(target, first);
    if (await expectOpenAndServing(target, detached) === 'engine-crash') return;
    // The second session still debugs.
    const paused = await call('pause_execution', { sessionId: second });
    expect(paused.success, JSON.stringify(paused)).toBe(true);
    await call('continue_execution', { sessionId: second });
    await detach(target, second);
    await expectOpenAndServing(target);
    await call('close_debug_session', { sessionId: first });
  }, 120000);
});
