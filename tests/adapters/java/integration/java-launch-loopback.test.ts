/** The bridge's real launch keeps the debuggee's JDWP endpoint on loopback. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { TcpDapClient } from '../../../test-utils/helpers/dap-test-client.js';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const APP = [
  'public class LaunchLoopback {',
  '    public static void main(String[] args) {',
  '        System.out.println("launch completed");',
  '    }',
  '}',
  ''
].join('\n');

class StartupExitError extends Error {}

/** End only the child whose handle this test retained. */
async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

/** Retry if another process claims the reserved port before the bridge binds it. */
async function startBridge(work: string): Promise<{ child: ChildProcess; port: number; stderr: () => string }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));

    const child = spawn('java', [
      '-cp', work, 'JdiDapServer', '--port', String(port), '--owner-pid', String(process.pid), '--debug'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout!.resume();
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          clearTimeout(timer);
          child.off('error', fail);
          child.off('exit', exited);
        };
        const fail = (error: Error): void => { cleanup(); reject(error); };
        const exited = (code: number | null): void => fail(new StartupExitError(`Bridge exited (${code}): ${stderr}`));
        const timer = setTimeout(() => fail(new Error(`Bridge startup timed out: ${stderr}`)), 10_000);
        // Keep this reader for the child's lifetime: --debug continues writing
        // after readiness, and the launch assertion reads the accumulated log.
        child.stderr!.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
          if (stderr.includes('JdiDapServer listening on port')) {
            cleanup();
            resolve();
          }
        });
        child.once('error', fail);
        child.once('exit', exited);
      });
      return { child, port, stderr: () => stderr };
    } catch (error) {
      await stopChild(child);
      if (!(error instanceof StartupExitError) || attempt === 2) throw error;
    }
  }
  throw new Error('Bridge startup attempts exhausted');
}

describe('Java launch JDWP address @requires-java', () => {
  let work: string;

  beforeAll(() => {
    const cache = path.join(ROOT, 'node_modules', '.cache');
    fs.mkdirSync(cache, { recursive: true });
    work = fs.realpathSync(fs.mkdtempSync(path.join(cache, 'java-launch-loopback-')));
    const source = path.join(work, 'LaunchLoopback.java');
    fs.writeFileSync(source, APP);
    execFileSync('javac', [
      '-g', '-d', work,
      path.join(ROOT, 'packages', 'adapter-java', 'java', 'JdiDapServer.java'), source
    ], { windowsHide: true });
  }, 30_000);

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('launches the JVM with JDWP bound to 127.0.0.1 and connects successfully', async () => {
    const client = new TcpDapClient();
    let bridge: ChildProcess | undefined;
    let connected = false;
    try {
      const started = await startBridge(work);
      bridge = started.child;
      await client.connect(started.port);
      connected = true;
      expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
      const launched = await client.request('launch', {
        mainClass: 'LaunchLoopback', classpath: work, cwd: work, stopOnEntry: false
      });
      expect(launched, started.stderr()).toMatchObject({ success: true });

      // HotSpot announces only the port, not the bind address. Inspect the
      // real launch's debug log and correlate it with that JVM announcement.
      const announcement = (): RegExpExecArray | null => {
        for (const frame of client.frames) {
          if (frame.type === 'event' && (frame as DebugProtocol.Event).event === 'output') {
            const match = /Listening for transport dt_socket at address: (\d+)/.exec(
              (frame as DebugProtocol.OutputEvent).body.output
            );
            if (match) return match;
          }
        }
        return null;
      };
      await expect.poll(announcement, { timeout: 10_000 }).not.toBeNull();
      const command = /Launching: ([^\r\n]+)/.exec(started.stderr())?.[1];
      expect(command, started.stderr()).toBeDefined();
      const address = /-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=([^\s]+)/.exec(command!)?.[1];
      expect(address).toBe(`127.0.0.1:${announcement()![1]}`);

      expect(await client.request('configurationDone')).toMatchObject({ success: true });
      await client.waitForEvent('terminated');
      const stdout = client.frames.filter((frame): frame is DebugProtocol.OutputEvent =>
        frame.type === 'event' && (frame as DebugProtocol.Event).event === 'output'
      ).map(frame => frame.body.output).join('');
      expect(stdout).toContain('launch completed');
    } finally {
      try {
        // The bridge owns the target's Process handle; disconnect ends it.
        // A failed connection needs no DAP request or request-timeout wait.
        if (connected && !client.isClosed && bridge?.exitCode === null && bridge.signalCode === null) {
          await client.request('disconnect', undefined, 1_000).catch(() => {});
          await client.waitForClose(1_000).catch(() => {});
        }
      } finally {
        try {
          client.close();
        } finally {
          await stopChild(bridge);
        }
      }
    }
  }, 30_000);
});
