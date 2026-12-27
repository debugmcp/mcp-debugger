/**
 * A Java stop's frames and references (issues #1547, #1295): a method call in
 * an evaluation resumes the thread for the call, and JDI invalidates every
 * StackFrame taken before it. The bridge reads the frame again for each read,
 * and a frame id or variablesReference from an earlier stop answers an error,
 * never an empty success or another stop's frame.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { BRIDGE_READY, JDWP_PORT, JVM_STARTUP_TIMEOUT_MS, StartupExitError, useJvmStartup } from '../../../test-utils/helpers/java-startup.js';
import { TcpDapClient } from '../../../test-utils/helpers/dap-test-client.js';

const startJvm = useJvmStartup();
const TEST_TIMEOUT_MS = 4 * JVM_STARTUP_TIMEOUT_MS + 30_000;
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const FIXTURE = [
  'public class FrameReads {',
  '    public static void main(String[] args) {',
  '        String s = "acme";',
  '        int n = 28;',
  '        System.out.println(s + n);',
  '        int m = n + 1;',
  '        System.out.println(m);',
  '    }',
  '}',
  ''
].join('\n');
const CALL_LINE = 5;
const NEXT_LINE = 6;
const LAST_LINE = 7;

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

async function startBridge(work: string): Promise<{ child: ChildProcess; port: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const { child, ready } = startJvm([
      '-Djava.net.preferIPv4Stack=true', '-cp', work, 'JdiDapServer', '--port', String(port), '--debug'
    ], BRIDGE_READY);
    try {
      await ready;
      return { child, port };
    } catch (error) {
      if (!(error instanceof StartupExitError) || attempt === 2) throw error;
    }
  }
  throw new Error('Bridge startup attempts exhausted');
}

function stopsSince(client: TcpDapClient, first: number): DebugProtocol.StoppedEvent[] {
  return client.frames.slice(first).filter(
    (message): message is DebugProtocol.StoppedEvent =>
      message.type === 'event' && (message as DebugProtocol.Event).event === 'stopped'
  );
}

describe('Java frames and references across a method call and a resume (#1547, #1295) @requires-java', () => {
  let work: string;
  let client: TcpDapClient;
  let bridge: ChildProcess | undefined;
  let jvm: ChildProcess | undefined;

  beforeAll(() => {
    const cache = path.join(ROOT, 'node_modules', '.cache');
    fs.mkdirSync(cache, { recursive: true });
    work = fs.mkdtempSync(path.join(cache, 'java-frame-generation-'));
    const source = path.join(work, 'FrameReads.java');
    fs.writeFileSync(source, FIXTURE);
    execFileSync('javac', [
      '-g', '-d', work,
      path.join(ROOT, 'packages', 'adapter-java', 'java', 'JdiDapServer.java'), source
    ], { windowsHide: true });
  }, 30_000);

  afterEach(async () => {
    client?.close();
    const results = await Promise.allSettled([stopChild(bridge), stopChild(jvm)]);
    bridge = undefined;
    jvm = undefined;
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Child cleanup failed');
  });

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  /** Attach to a suspend=y FrameReads and run to its first breakpoint stop. */
  async function attachAndStop(breakpoints: Array<{ line: number; condition?: string }>): Promise<DebugProtocol.StoppedEvent> {
    client = new TcpDapClient();
    const started = await startBridge(work);
    bridge = started.child;
    await client.connect(started.port);
    expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
    expect(await client.request('setBreakpoints', {
      source: { path: path.join(work, 'FrameReads.java') }, breakpoints
    })).toMatchObject({ success: true });
    const target = startJvm([
      '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0',
      '-cp', work, 'FrameReads'
    ], JDWP_PORT);
    jvm = target.child;
    const jdwp = await target.ready;
    expect(await client.request('attach', { host: '127.0.0.1', port: Number(jdwp[1]) })).toMatchObject({ success: true });
    expect(await client.request('configurationDone')).toMatchObject({ success: true });
    expect(await client.request('continue', { threadId: 1 })).toMatchObject({ success: true });
    return await client.waitForEvent('stopped', 15_000) as DebugProtocol.StoppedEvent;
  }

  async function topFrame(threadId: number): Promise<DebugProtocol.StackFrame> {
    const stack = await client.request('stackTrace', { threadId }) as DebugProtocol.StackTraceResponse;
    expect(stack.success).toBe(true);
    return stack.body.stackFrames[0];
  }

  async function localsRef(frameId: number): Promise<number> {
    const scopes = await client.request('scopes', { frameId }) as DebugProtocol.ScopesResponse;
    expect(scopes.success).toBe(true);
    const locals = scopes.body.scopes.find(scope => scope.name === 'Locals');
    expect(locals).toBeDefined();
    return locals!.variablesReference;
  }

  async function names(variablesReference: number): Promise<string[]> {
    const response = await client.request('variables', { variablesReference }) as DebugProtocol.VariablesResponse;
    expect(response.success).toBe(true);
    return response.body.variables.map(variable => variable.name);
  }

  it('evaluates a local read after a method call, and the Locals scope reads the same before and after it (#1547)', async () => {
    const stop = await attachAndStop([{ line: CALL_LINE }]);
    const frame = await topFrame(stop.body.threadId!);
    expect(frame.line).toBe(CALL_LINE);
    const ref = await localsRef(frame.id);
    const before = await names(ref);
    expect(before).toEqual(expect.arrayContaining(['s', 'n']));

    const mixed = await client.request('evaluate', { expression: 's.length() + n', frameId: frame.id });
    expect.soft(mixed).toMatchObject({ success: true, body: { result: '32' } });
    // A plain read in a later request, after the call above resumed the thread.
    const later = await client.request('evaluate', { expression: 'n', frameId: frame.id });
    expect.soft(later).toMatchObject({ success: true, body: { result: '28' } });

    expect.soft(await names(ref)).toEqual(before);
  }, TEST_TIMEOUT_MS);

  it('a condition that reads a local after a method call is evaluated, not taken as an error (#1547)', async () => {
    // False once evaluated: `n` is 28. Read through a frame the call
    // invalidated, it used to throw, and an error breaks.
    const stop = await attachAndStop([{ line: CALL_LINE, condition: 's.length() == 4 && n == 99' }, { line: LAST_LINE }]);
    const frame = await topFrame(stop.body.threadId!);
    expect(frame.line).toBe(LAST_LINE);
  }, TEST_TIMEOUT_MS);

  it('a frame id and a variablesReference from before a step answer an error, not an empty success or the new frame (#1295)', async () => {
    const stop = await attachAndStop([{ line: CALL_LINE }]);
    const threadId = stop.body.threadId!;
    const oldFrame = await topFrame(threadId);
    const oldRef = await localsRef(oldFrame.id);

    const first = client.frames.length;
    expect(await client.request('next', { threadId })).toMatchObject({ success: true });
    await expect.poll(() => stopsSince(client, first).length, { timeout: 10_000 }).toBeGreaterThan(0);
    const newFrame = await topFrame(threadId);
    expect(newFrame.line).toBe(NEXT_LINE);
    expect.soft(newFrame.id).not.toBe(oldFrame.id);

    const staleVariables = await client.request('variables', { variablesReference: oldRef });
    expect.soft(staleVariables.success).toBe(false);
    expect.soft(staleVariables.message).toMatch(/earlier stop/);

    const staleEvaluate = await client.request('evaluate', { expression: 'n', frameId: oldFrame.id });
    expect.soft(staleEvaluate.success).toBe(false);
    expect.soft(staleEvaluate.message).toMatch(/earlier stop/);

    const staleScopes = await client.request('scopes', { frameId: oldFrame.id });
    expect.soft(staleScopes.success).toBe(false);
    expect.soft(staleScopes.message).toMatch(/earlier stop/);

    // The current stop still reads.
    expect(await names(await localsRef(newFrame.id))).toEqual(expect.arrayContaining(['s', 'n']));
  }, TEST_TIMEOUT_MS);
});
