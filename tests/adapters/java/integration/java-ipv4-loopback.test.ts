/**
 * The Java bridge's DAP socket and attach default use literal 127.0.0.1
 * (issue #1394).
 *
 * When JAVA_TOOL_OPTIONS=-Djava.net.preferIPv6Addresses=true is present in the
 * server's environment, the adapter passes it to the bridge JVM. Binding
 * InetAddress.getLoopbackAddress() then binds ::1 while the proxy dials
 * 127.0.0.1, and defaulting attach host to "localhost" can resolve to ::1
 * while the target JVM's JDWP agent listens on 127.0.0.1.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_READY, JDWP_PORT, stopJvm, useJvmStartup } from '../../../test-utils/helpers/java-startup.js';
import { TcpDapClient } from '../../../test-utils/helpers/dap-test-client.js';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';

const IPV6_PREF_ENV = { JAVA_TOOL_OPTIONS: '-Djava.net.preferIPv6Addresses=true' };
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

type StopAnswer = ToolAnswer & {
  pending?: boolean;
  location?: { file: string; line: number };
  context?: { lineContent?: string };
};
type StackAnswer = ToolAnswer & { stackFrames: Array<{ name: string; file: string; line: number }> };

const APP = [
  'public class LoopbackApp {',
  '    public static int work(int x) {',
  '        int doubled = x * 2;',
  '        return doubled;',
  '    }',
  '',
  '    public static void main(String[] args) throws InterruptedException {',
  '        if (args.length > 0 && "hold".equals(args[0])) {',
  '            while (true) {',
  '                work(21);',
  '                Thread.sleep(50);',
  '            }',
  '        }',
  '        int value = work(21);',
  '        System.out.println("result=" + value);',
  '    }',
  '}',
  ''
].join('\n');
const BREAKPOINT_LINE = 4;

const startJvm = useJvmStartup();

describe('Java IPv4 loopback under preferIPv6Addresses (issue #1394) @requires-java', () => {
  let root: string;
  let sourceFile: string;
  let classes: string;
  let server: StdioClientHandle | undefined;
  let jvm: ChildProcess | undefined;
  let extraChild: ChildProcess | undefined;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'java-ipv4-loopback-')));
    sourceFile = path.join(root, 'LoopbackApp.java');
    classes = path.join(root, 'out');
    fs.writeFileSync(sourceFile, APP);
    fs.mkdirSync(classes, { recursive: true });
    execFileSync('javac', ['-g', '-d', classes, sourceFile], { windowsHide: true });
  }, 60_000);

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await stopJvm(jvm);
    jvm = undefined;
    await stopJvm(extraChild);
    extraChild = undefined;
  });

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  async function startTargetJvm(): Promise<number> {
    const { child, ready } = startJvm(
      ['-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:0', '-cp', classes, 'LoopbackApp', 'hold'],
      JDWP_PORT,
      { cwd: classes }
    );
    jvm = child;
    return Number((await ready)[1]);
  }

  it('launches and hits a breakpoint with JAVA_TOOL_OPTIONS=-Djava.net.preferIPv6Addresses=true', async () => {
    const started = Date.now();
    server = await startStdioClient({
      name: 'java-ipv4-launch',
      env: IPV6_PREF_ENV,
      callTimeoutMs: 60_000
    });
    await server.createSession('java', 'java-ipv4-launch');

    const bp = await server.call('set_breakpoint', { file: sourceFile, line: BREAKPOINT_LINE });
    expect(bp, JSON.stringify(bp)).toMatchObject({ success: true });

    const launch = await server.call<StopAnswer>('start_debugging', {
      scriptPath: sourceFile,
      adapterLaunchConfig: { classpath: classes },
      dapLaunchArgs: { stopOnEntry: false }
    });
    const elapsedMs = Date.now() - started;
    expect(launch, `elapsed=${elapsedMs}ms response=${JSON.stringify(launch)}`).toMatchObject({ success: true });

    const stop = launch.state === 'paused'
      ? launch
      : await server.call<StopAnswer>('wait_for_stop', { timeout: 20_000 });
    expect(stop, JSON.stringify(stop)).toMatchObject({ success: true, state: 'paused' });
    expect(stop.location?.line, JSON.stringify(stop)).toBe(BREAKPOINT_LINE);
  }, 120_000);

  it('attaches with no host given under JAVA_TOOL_OPTIONS=-Djava.net.preferIPv6Addresses=true', async () => {
    const port = await startTargetJvm();
    const started = Date.now();
    server = await startStdioClient({
      name: 'java-ipv4-attach',
      env: IPV6_PREF_ENV,
      callTimeoutMs: 60_000
    });
    await server.createSession('java', 'java-ipv4-attach');

    const attached = await server.call<StopAnswer>('attach_to_process', { port });
    const elapsedMs = Date.now() - started;
    expect(attached, `elapsed=${elapsedMs}ms response=${JSON.stringify(attached)}`).toMatchObject({ success: true });

    const paused = attached.state === 'paused'
      ? attached
      : await server.call<StopAnswer>('wait_for_stop', { timeout: 20_000 });
    expect(paused, JSON.stringify(paused)).toMatchObject({ success: true, state: 'paused' });

    const stack = await server.call<StackAnswer>('get_stack_trace', {});
    expect(stack.stackFrames.some(f => f.name.includes('LoopbackApp')), JSON.stringify(stack)).toBe(true);
  }, 120_000);

  it('bridge handleAttach defaults to 127.0.0.1 when no host is passed under preferIPv6Addresses', async () => {
    const jdwpPort = await startTargetJvm();
    const bridgeDir = path.join(ROOT, 'packages', 'adapter-java', 'java', 'out');

    let bridgePort = 0;
    let stderr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const reservation = net.createServer();
      reservation.listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      bridgePort = (reservation.address() as net.AddressInfo).port;
      await new Promise<void>((resolve, reject) => reservation.close(err => err ? reject(err) : resolve()));

      stderr = '';
      const child = spawn('java', ['-cp', bridgeDir, 'JdiDapServer', '--port', String(bridgePort), '--debug'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...IPV6_PREF_ENV }
      });
      extraChild = child;
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Bridge timeout; stderr=${stderr}`)), 15_000);
          child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            stderr += chunk;
            if (BRIDGE_READY.test(stderr)) {
              clearTimeout(timer);
              resolve();
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Bridge exited ${code}; stderr=${stderr}`));
          });
        });
        break;
      } catch (err) {
        await stopJvm(child);
        extraChild = undefined;
        if (attempt === 2) throw err;
      }
    }

    const client = new TcpDapClient();
    try {
      await client.connect(bridgePort, '127.0.0.1');
      expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
      const attachResp = await client.request('attach', { port: jdwpPort }, 15_000);
      expect(attachResp, `stderr=${stderr} resp=${JSON.stringify(attachResp)}`).toMatchObject({ success: true });
      expect(stderr).toContain(`Attaching to 127.0.0.1:${jdwpPort}`);
    } finally {
      await client.request('disconnect', undefined, 1_000).catch(() => {});
      client.close();
    }
  }, 60_000);
});
