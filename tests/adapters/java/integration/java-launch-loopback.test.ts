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
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  it('launches the JVM with JDWP bound to 127.0.0.1 and connects successfully', async () => {
    const client = new TcpDapClient();
    let bridge: ChildProcess | undefined;
    let stderr = '';
    try {
      const reservation = net.createServer();
      reservation.listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const port = (reservation.address() as net.AddressInfo).port;
      await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));

      bridge = spawn('java', [
        '-Djava.net.preferIPv4Stack=true', '-cp', work, 'JdiDapServer', '--port', String(port), '--debug'
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      bridge.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      bridge.stdout!.resume();
      await expect.poll(() => stderr, { timeout: 10_000 }).toContain('JdiDapServer listening on port');
      await client.connect(port);
      expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
      const launched = await client.request('launch', {
        mainClass: 'LaunchLoopback', classpath: work, cwd: work, stopOnEntry: false
      });
      expect(launched, stderr).toMatchObject({ success: true });

      // HotSpot announces only the port, not the bind address. Inspect the
      // real launch's debug log and correlate it with that JVM announcement.
      const output = await client.waitForEvent('output') as DebugProtocol.OutputEvent;
      const announcement = /Listening for transport dt_socket at address: (\d+)/.exec(output.body.output);
      expect(announcement, output.body.output).not.toBeNull();
      const command = /Launching: ([^\r\n]+)/.exec(stderr)?.[1];
      expect(command, stderr).toBeDefined();
      const address = /-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=([^\s]+)/.exec(command!)?.[1];
      expect(address).toBe(`127.0.0.1:${announcement![1]}`);

      expect(await client.request('configurationDone')).toMatchObject({ success: true });
      await client.waitForEvent('terminated');
      const stdout = client.frames.filter((frame): frame is DebugProtocol.OutputEvent =>
        frame.type === 'event' && (frame as DebugProtocol.Event).event === 'output'
      ).map(frame => frame.body.output).join('');
      expect(stdout).toContain('launch completed');
    } finally {
      if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
        // The bridge owns the launched Process handle; disconnect cleans it
        // up there. Only our retained bridge handle is terminated here.
        if (!client.isClosed) {
          await client.request('disconnect').catch(() => {});
          await client.waitForClose().catch(() => {});
        }
        if (bridge.exitCode === null && bridge.signalCode === null) {
          const exited = once(bridge, 'exit');
          bridge.kill();
          await exited;
        }
      }
      client.close();
    }
  }, 30_000);
});
