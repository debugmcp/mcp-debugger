/** A step landing on a breakpoint is one JDI suspension (issue #1383). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as settle } from 'node:timers/promises';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { TcpDapClient } from '../../../test-utils/helpers/dap-test-client.js';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const FIXTURE = [
  'public class EventSetStop {',
  '    public static void main(String[] args) {',
  '        int n = 1;',
  '        n++;',
  '        System.out.println(n);',
  '    }',
  '}',
  ''
].join('\n');

/** Wait on this child's output, without probing the bridge's single-client socket. */
function announced(child: ChildProcess, pattern: RegExp): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    let output = '';
    const cleanup = (): void => {
      clearTimeout(timer);
      child.stdout?.off('data', read);
      child.stderr?.off('data', read);
      child.off('error', fail);
      child.off('exit', exited);
    };
    const fail = (error: Error): void => { cleanup(); reject(error); };
    const exited = (code: number | null): void => fail(new Error(`Child exited (${code}): ${output}`));
    const read = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = pattern.exec(output);
      if (match) { cleanup(); resolve(match); }
    };
    const timer = setTimeout(() => fail(new Error(`Child startup timed out: ${output}`)), 10_000);
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.once('error', fail);
    child.once('exit', exited);
  });
}

/** Only the retained handle of a child we started may be terminated. */
async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

describe('One Java stopped event per event set @requires-java', () => {
  let work: string;
  let source: string;

  beforeAll(() => {
    const cache = path.join(ROOT, 'node_modules', '.cache');
    fs.mkdirSync(cache, { recursive: true });
    work = fs.mkdtempSync(path.join(cache, 'java-event-set-'));
    source = path.join(work, 'EventSetStop.java');
    fs.writeFileSync(source, FIXTURE);
    execFileSync('javac', [
      '-g', '-d', work,
      path.join(ROOT, 'packages', 'adapter-java', 'java', 'JdiDapServer.java'), source
    ], { windowsHide: true });
  }, 30_000);

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  it('next onto a breakpoint emits exactly one stopped event with reason breakpoint', async () => {
    const client = new TcpDapClient();
    let bridge: ChildProcess | undefined;
    let jvm: ChildProcess | undefined;
    try {
      const reservation = net.createServer();
      reservation.listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const port = (reservation.address() as net.AddressInfo).port;
      await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));

      bridge = spawn('java', [
        '-Djava.net.preferIPv4Stack=true', '-cp', work, 'JdiDapServer', '--port', String(port), '--debug'
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      await announced(bridge, /JdiDapServer listening on port/);
      await client.connect(port);
      expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
      expect(await client.request('setBreakpoints', {
        source: { path: source }, breakpoints: [{ line: 3 }, { line: 4 }]
      })).toMatchObject({ success: true });

      jvm = spawn('java', [
        '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0',
        '-cp', work, 'EventSetStop'
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const jdwp = await announced(jvm, /Listening for transport dt_socket at address: (\d+)/);
      expect(await client.request('attach', { host: '127.0.0.1', port: Number(jdwp[1]) })).toMatchObject({ success: true });
      expect(await client.request('configurationDone')).toMatchObject({ success: true });
      expect(await client.request('continue', { threadId: 1 })).toMatchObject({ success: true });
      const initial = await client.waitForEvent('stopped') as DebugProtocol.StoppedEvent;
      expect(initial.body.reason).toBe('breakpoint');
      const stack = await client.request('stackTrace', { threadId: initial.body.threadId }) as DebugProtocol.StackTraceResponse;
      expect(stack.body.stackFrames[0].line).toBe(3);

      const firstFrame = client.frames.length;
      expect(await client.request('next', { threadId: initial.body.threadId })).toMatchObject({ success: true });
      // waitForEvent retains history: start at the saved frame index to wait
      // for a fresh stop, then collect all stops during a short settle window.
      await expect.poll(() => client.frames.slice(firstFrame).some(message =>
        message.type === 'event' && (message as DebugProtocol.Event).event === 'stopped'
      ), { timeout: 10_000 }).toBe(true);
      await settle(200);
      const stops = client.frames.slice(firstFrame).filter((message): message is DebugProtocol.StoppedEvent =>
        message.type === 'event' && (message as DebugProtocol.Event).event === 'stopped'
      );
      expect(stops.map(stop => stop.body.reason)).toEqual(['breakpoint']);
      expect(stops[0].body).toMatchObject({ threadId: initial.body.threadId, allThreadsStopped: true });
      const landed = await client.request('stackTrace', { threadId: initial.body.threadId }) as DebugProtocol.StackTraceResponse;
      expect(landed.body.stackFrames[0].line).toBe(4);
    } finally {
      client.close();
      await stopChild(bridge);
      await stopChild(jvm);
    }
  }, 30_000);
});
