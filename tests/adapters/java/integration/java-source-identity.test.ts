/**
 * Which classes a Java line breakpoint set by path binds to (issues #1548,
 * #1158), through the real JDI bridge and a real JVM.
 *
 * A request's file names the set of prepared classes compiled from it: the
 * classes whose package-relative source path (`demo/Svc.java`, from the
 * class's name and its SourceFile attribute) is the file's, where the file's
 * own key is the package it declares plus its name. Every class of that set
 * binds, whatever order the classes load in, and nothing outside it does.
 *
 * The bridge's `jdiBreakpointState` request (answered under --debug only)
 * reads the requests and watches the bridge holds from the VM's own lists, so
 * the counts asserted here are the VM's, not a shadow of them.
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
const TEST_TIMEOUT_MS = 4 * JVM_STARTUP_TIMEOUT_MS + 60_000;
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

interface Fixture { file: string; lines: string[] }

/** Fixture sources by name, each at a path under the work directory. A `// NAME` marker names a line. */
const FIXTURES: Record<string, Fixture> = {
  Svc: {
    file: 's/demo/Svc.java',
    lines: [
      'package demo;',
      '',
      'public class Svc {',
      '    record Decision(boolean allowed, String reason) {}',
      '    static class Nested {',
      '        int twice(int n) {',
      '            return n * 2; // NESTED',
      '        }',
      '    }',
      '    class Inner {',
      '        int add(int n) {',
      '            return n + base; // INNER',
      '        }',
      '    }',
      '    int base = 3;',
      '    static Decision check(String tenant) {',
      '        int score = tenant.length() * 7; // CHECK',
      '        return new Decision(score % 2 == 0, "odd");',
      '    }',
      '    int run(int n) {',
      '        Runnable r = new Runnable() {',
      '            public void run() {',
      '                System.out.println("anon " + n); // ANON',
      '            }',
      '        };',
      '        java.util.function.IntUnaryOperator op = k -> {',
      '            return k + 1; // LAMBDA',
      '        };',
      '        r.run();',
      '        return op.applyAsInt(new Nested().twice(n)) + new Inner().add(n);',
      '    }',
      '}'
    ]
  },
  Multi: {
    file: 's/demo/Multi.java',
    lines: [
      'package demo;',
      '',
      'public class Multi {',
      '    public static int go(int n) {',
      '        return Helper.help(n) + 1; // MULTI',
      '    }',
      '}',
      '',
      'class Helper {',
      '    static int help(int n) {',
      '        return n * 3; // HELPER',
      '    }',
      '}'
    ]
  },
  Main: {
    file: 's/demo/Main.java',
    lines: [
      'package demo;',
      '',
      'import java.io.File;',
      '',
      'public class Main {',
      '    static void waitFor(String flag) throws InterruptedException {',
      '        while (!new File(flag).exists()) Thread.sleep(20);',
      '    }',
      '    public static void main(String[] args) throws Exception {',
      '        if (args[1].equals("nested-first")) new Svc.Nested().twice(1);',
      '        Svc.check("ab");',
      '        new File(args[0] + ".ready").createNewFile();',
      '        waitFor(args[0]);',
      '        while (true) {',
      '            new Svc().run(2);',
      '            Multi.go(1);',
      '            new File(args[0] + ".looped").createNewFile();',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  },
  Pair: {
    file: 'p/Pair.java',
    lines: [
      'public class Pair {',
      '    public static int right(int n) {',
      '        int k = n + 1; // PAIR',
      '        return k;',
      '    }',
      '}'
    ]
  },
  PairLeft: {
    file: 'p/Pair$Left.java',
    lines: [
      'public class Pair$Left {',
      '    public static int left(int n) {',
      '        int k = n - 1; // LEFT',
      '        return k;',
      '    }',
      '}'
    ]
  },
  PairMain: {
    file: 'p/PairMain.java',
    lines: [
      'public class PairMain {',
      '    public static void main(String[] args) throws Exception {',
      '        Pair$Left.left(1);',
      '        Pair.right(1);',
      '        new java.io.File(args[0] + ".ready").createNewFile();',
      '        while (true) {',
      '            Pair$Left.left(2);',
      '            Pair.right(2);',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  },
  Foo1: {
    file: 't1/Foo.java',
    lines: [
      'public class Foo {',
      '    public static int value() {',
      '        int one = 1; // FOO',
      '        return one;',
      '    }',
      '}'
    ]
  },
  Foo2: {
    file: 't2/Foo.java',
    lines: [
      'public class Foo {',
      '    public static int value() {',
      '        int two = 2; // FOO',
      '        return two;',
      '    }',
      '}'
    ]
  },
  // #1563 round 2: two files of one key (Foo.java) with a line that has code
  // in two methods, value() and its lambda.
  FooLam1: {
    file: 'u1/Foo.java',
    lines: [
      'public class Foo {',
      '    public static int value() {',
      '        java.util.function.IntUnaryOperator op = k -> k + 1; // LAMBDA',
      '        return op.applyAsInt(1);',
      '    }',
      '}'
    ]
  },
  FooLam2: {
    file: 'u2/Foo.java',
    lines: [
      'public class Foo {',
      '    public static int value() {',
      '        java.util.function.IntUnaryOperator op = k -> k + 2; // LAMBDA',
      '        return op.applyAsInt(2);',
      '    }',
      '}'
    ]
  },
  // Foo with a method more: a class file of Foo.java (t1) cannot replace it.
  FooWide: {
    file: 't3/Foo.java',
    lines: [
      'public class Foo {',
      '    public static int value() {',
      '        int three = 3; // FOO',
      '        return three;',
      '    }',
      '    public static int extra() { return 4; }',
      '}'
    ]
  },
  TwoLoaders: {
    file: 't0/TwoLoaders.java',
    lines: [
      'import java.io.File;',
      'import java.lang.reflect.Method;',
      'import java.net.URL;',
      'import java.net.URLClassLoader;',
      '',
      'public class TwoLoaders {',
      '    public static void main(String[] args) throws Exception {',
      '        Method[] values = new Method[2];',
      '        for (int i = 0; i < 2; i++) {',
      '            URLClassLoader loader = new URLClassLoader(new URL[] { new File(args[i]).toURI().toURL() }, ClassLoader.getPlatformClassLoader());',
      '            values[i] = loader.loadClass("Foo").getMethod("value");',
      '            values[i].invoke(null);',
      '        }',
      '        new File(args[2] + ".ready").createNewFile();',
      '        while (true) {',
      '            for (Method m : values) m.invoke(null);',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  },
  SegAbc: {
    file: 'e/x/abc/Seg.java',
    lines: ['package abc;', '', 'public class Seg {', '    public static int seg(int n) {', '        return n + 1; // SEG', '    }', '}']
  },
  SegZabc: {
    file: 'e/x/zabc/Seg.java',
    lines: ['package zabc;', '', 'public class Seg {', '    public static int seg(int n) {', '        return n + 2; // SEG', '    }', '}']
  },
  SegBc: {
    file: 'e/bc/Seg.java',
    lines: ['package bc;', '', 'public class Seg {', '    public static int seg(int n) {', '        return n + 3; // SEG', '    }', '}']
  },
  SegMain: {
    file: 'e/SegMain.java',
    lines: [
      'public class SegMain {',
      '    public static void main(String[] args) throws Exception {',
      '        // All three are prepared before the first call stops in one.',
      '        Class.forName("bc.Seg"); Class.forName("zabc.Seg"); Class.forName("abc.Seg");',
      '        abc.Seg.seg(0); zabc.Seg.seg(0); bc.Seg.seg(0);',
      '        new java.io.File(args[0] + ".ready").createNewFile();',
      '        while (true) {',
      '            abc.Seg.seg(1); zabc.Seg.seg(1); bc.Seg.seg(1);',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  },
  Lines: {
    file: 'g/demo/Lines.java',
    lines: [
      'package demo;',
      '',
      'public class Lines {',
      '    static class In {',
      '        static int in(int n) {',
      '            return n + 2; // LINES_IN',
      '        }',
      '    }',
      '    public static int top(int n) {',
      '        int k = In.in(n); // LINES_TOP',
      '        return k;',
      '    }',
      '}'
    ]
  },
  Bare: {
    file: 'g/demo/Bare.java',
    lines: ['package demo;', '', 'public class Bare {', '    public static int bare(int n) {', '        return n + 3; // BARE', '    }', '}']
  },
  GMain: {
    file: 'g/demo/GMain.java',
    lines: [
      'package demo;',
      '',
      'public class GMain {',
      '    public static void main(String[] args) throws Exception {',
      '        Lines.top(0); Bare.bare(0);',
      '        new java.io.File(args[0] + ".ready").createNewFile();',
      '        while (true) {',
      '            Lines.top(1); Bare.bare(1);',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  },
  Bom: {
    file: 'w/src/weird/Bom.java',
    lines: [
      '/* header */ package weird;',
      '',
      'public class Bom {',
      '    public static int bom(int n) {',
      '        return n + 4; // BOM',
      '    }',
      '    public static void main(String[] args) throws Exception {',
      '        bom(0);',
      '        new java.io.File(args[0] + ".ready").createNewFile();',
      '        while (true) {',
      '            bom(1);',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  },
  HelperBare: {
    file: 'h/Helper.java',
    lines: ['public class Helper {', '    public static int tick(int n) {', '        return n + 1; // TICK', '    }', '}']
  },
  HelperAcme: {
    file: 'h/com/acme/Helper.java',
    lines: ['package com.acme;', '', 'public class Helper {', '    public static int tock(int n) {', '        return n - 1; // TOCK', '    }', '}']
  },
  HMain: {
    file: 'h/HMain.java',
    lines: [
      'public class HMain {',
      '    public static void main(String[] args) throws Exception {',
      '        int n = 0;',
      '        while (true) {',
      '            n = com.acme.Helper.tock(n);',
      '            n = Helper.tick(n); // CALL_TICK',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  },
  Redef: {
    file: 'r/demo/Redef.java',
    lines: [
      'package demo;',
      '',
      'public class Redef {',
      '    static class In {',
      '        static String in() {',
      '            return "in-v1"; // REDEF_IN',
      '        }',
      '    }',
      '    public static String outer() {',
      '        String s = In.in(); // REDEF_OUT',
      '        return s + "-v1";',
      '    }',
      '    public static void main(String[] args) throws Exception {',
      '        outer();',
      '        new java.io.File(args[0] + ".ready").createNewFile();',
      '        while (true) {',
      '            outer();',
      '            Thread.sleep(50);',
      '        }',
      '    }',
      '}'
    ]
  }
};

function lineOf(name: string, marker: string): number {
  const index = FIXTURES[name].lines.findIndex(line => line.endsWith(`// ${marker}`));
  if (index < 0) throw new Error(`${name} has no ${marker} marker`);
  return index + 1;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

async function startBridge(classes: string): Promise<{ child: ChildProcess; port: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const { child, ready } = startJvm([
      '-Djava.net.preferIPv4Stack=true', '-cp', classes, 'JdiDapServer', '--port', String(port), '--debug'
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

interface LineRequest { source: string; id: number | null; type: string; line: number; loader: string; enabled: boolean }
interface BridgeState { lineRequests: LineRequest[]; lineWatches: Array<{ watch: string; enabled: boolean }> }
type Bp = DebugProtocol.Breakpoint;

describe('Java line breakpoints bind to the classes of their file (#1548, #1158) @requires-java', () => {
  let work: string;
  let bridgeClasses: string;
  let client: TcpDapClient;
  let bridge: ChildProcess | undefined;
  let jvm: ChildProcess | undefined;
  let flagCount = 0;
  /** Frames before this index hold stops a test already resumed. */
  let consumed = 0;
  const at = (relative: string): string => path.join(work, ...relative.split('/'));
  const src = (name: string): string => at(FIXTURES[name].file);

  beforeAll(() => {
    const cache = path.join(ROOT, 'node_modules', '.cache');
    fs.mkdirSync(cache, { recursive: true });
    work = fs.realpathSync(fs.mkdtempSync(path.join(cache, 'java-source-identity-')));
    for (const fixture of Object.values(FIXTURES)) {
      fs.mkdirSync(path.dirname(at(fixture.file)), { recursive: true });
      fs.writeFileSync(at(fixture.file), fixture.lines.join('\n') + '\n');
    }
    bridgeClasses = at('bridge');
    fs.mkdirSync(bridgeClasses);
    execFileSync('javac', ['-d', bridgeClasses, path.join(ROOT, 'packages', 'adapter-java', 'java', 'JdiDapServer.java')], { windowsHide: true });
    const javac = (flags: string[], out: string, names: string[]): void => {
      fs.mkdirSync(at(out), { recursive: true });
      execFileSync('javac', [...flags, '-d', at(out), ...names.map(src)], { windowsHide: true });
    };
    javac(['-g'], 's-out', ['Svc', 'Multi', 'Main']);
    javac(['-g'], 'p-out', ['Pair', 'PairLeft', 'PairMain']);
    javac(['-g:lines'], 'p-lines-out', ['Pair', 'PairLeft', 'PairMain']);
    javac(['-g'], 'h-out', ['HelperBare', 'HelperAcme', 'HMain']);
    javac(['-g'], 't1-out', ['Foo1']);
    javac(['-g'], 't2-out', ['Foo2']);
    javac(['-g'], 't0-out', ['TwoLoaders']);
    javac(['-g'], 't3-out', ['FooWide']);
    javac(['-g'], 'u1-out', ['FooLam1']);
    javac(['-g'], 'u2-out', ['FooLam2']);
    // Foo.java (t1), changed: the same lines, another value (#1562).
    fs.mkdirSync(at('t1-v2-src'), { recursive: true });
    fs.writeFileSync(at('t1-v2-src/Foo.java'), FIXTURES.Foo1.lines.join('\n').replace('int one = 1;', 'int one = 11;') + '\n');
    fs.mkdirSync(at('t1-v2'), { recursive: true });
    execFileSync('javac', ['-g', '-d', at('t1-v2'), at('t1-v2-src/Foo.java')], { windowsHide: true });
    javac(['-g'], 'e-out', ['SegAbc', 'SegZabc', 'SegBc', 'SegMain']);
    javac(['-g:lines'], 'g-lines-out', ['Lines']);
    javac(['-g:none'], 'g-none-out', ['Bare']);
    fs.mkdirSync(at('g-main-out'), { recursive: true });
    execFileSync('javac', ['-g', '-d', at('g-main-out'), '-cp', [at('g-lines-out'), at('g-none-out')].join(path.delimiter), src('GMain')], { windowsHide: true });
    javac(['-g'], 'w-out', ['Bom']);
    javac(['-g'], 'r-out', ['Redef']);
    // The second version of Redef: the same lines, other strings.
    fs.mkdirSync(at('r-v2-src/demo'), { recursive: true });
    fs.writeFileSync(at('r-v2-src/demo/Redef.java'), FIXTURES.Redef.lines.join('\n').replace(/-v1/g, '-v2') + '\n');
    fs.mkdirSync(at('r-v2'), { recursive: true });
    execFileSync('javac', ['-g', '-d', at('r-v2'), at('r-v2-src/demo/Redef.java')], { windowsHide: true });
    // Workspace copies of Bom.java outside any package-shaped directory
    // (#1548's copy row): a BOM and a comment before `package` on line 1,
    // so the lines stay those of the compiled file.
    fs.mkdirSync(at('w/ws'), { recursive: true });
    const bomBody = FIXTURES.Bom.lines.slice(1).join('\n') + '\n';
    fs.writeFileSync(at('w/ws/Bom.java'), '\uFEFF/* c */ package weird; // header\n' + bomBody);
    fs.mkdirSync(at('w/ws2'), { recursive: true });
    fs.copyFileSync(at('w/ws/Bom.java'), at('w/ws2/Bom.java'));
    // The same source tree under a second name: a directory junction on
    // Windows, a symbolic link elsewhere.
    fs.symlinkSync(at('s'), at('s-link'), 'junction');
    // A package keyword spelt with a unicode escape: legal Java the bridge does not parse.
    fs.mkdirSync(at('w/ws-escape'), { recursive: true });
    fs.writeFileSync(at('w/ws-escape/Bom.java'), '\\u0070ackage weird;\n' + bomBody);
  }, 120_000);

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

  async function connect(): Promise<void> {
    client = new TcpDapClient();
    consumed = 0;
    const started = await startBridge(bridgeClasses);
    bridge = started.child;
    await client.connect(started.port);
    expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
  }

  async function setBreakpoints(file: string, lines: number[]): Promise<Bp[]> {
    const response = await client.request('setBreakpoints', {
      source: { path: file }, breakpoints: lines.map(line => ({ line }))
    }) as DebugProtocol.SetBreakpointsResponse;
    expect(response, JSON.stringify(response)).toMatchObject({ success: true });
    return response.body.breakpoints;
  }

  /**
   * Start a target under a JDWP agent and attach. The target makes
   * `<flag>.ready` once its first classes are loaded and, where it waits,
   * goes on when `flag` exists.
   */
  async function attach(classpath: string[], mainClass: string, args: (flag: string) => string[]): Promise<string> {
    const flag = path.join(work, `flag-${process.pid}-${flagCount++}`);
    const target = startJvm([
      '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0',
      '-cp', classpath.map(at).join(path.delimiter), mainClass, ...args(flag)
    ], JDWP_PORT);
    jvm = target.child;
    const jdwp = await target.ready;
    expect(await client.request('attach', { host: '127.0.0.1', port: Number(jdwp[1]) })).toMatchObject({ success: true });
    expect(await client.request('configurationDone')).toMatchObject({ success: true });
    expect(await client.request('continue', { threadId: 1 })).toMatchObject({ success: true });
    return flag;
  }

  async function ready(flag: string): Promise<void> {
    await expect.poll(() => fs.existsSync(flag + '.ready'), { timeout: 20_000 }).toBe(true);
  }

  async function state(): Promise<BridgeState> {
    const response = await client.request('jdiBreakpointState') as DebugProtocol.Response & { body: BridgeState };
    expect(response, JSON.stringify(response)).toMatchObject({ success: true });
    return response.body;
  }

  /** `requests` for one source path, as "<type>:<line>" strings, sorted. */
  function placed(current: BridgeState, file: string): string[] {
    return current.lineRequests.filter(request => request.source === file).map(request => `${request.type}:${request.line}`).sort();
  }

  /** The last word on a breakpoint: its answer, then each `breakpoint` event with its id. */
  function latest(answer: Bp): Bp {
    let last = answer;
    for (const message of client.frames) {
      if (message.type !== 'event' || (message as DebugProtocol.Event).event !== 'breakpoint') continue;
      const body = (message as DebugProtocol.BreakpointEvent).body.breakpoint;
      if (body.id === answer.id) last = { ...last, ...body };
    }
    return last;
  }

  /** The `breakpoint` events for one id, in arrival order. */
  function breakpointEvents(id: number): Bp[] {
    return client.frames
      .filter(message => message.type === 'event' && (message as DebugProtocol.Event).event === 'breakpoint')
      .map(message => (message as DebugProtocol.BreakpointEvent).body.breakpoint)
      .filter(bp => bp.id === id);
  }

  /** Every `breakpoint` event's id. */
  function eventIds(): number[] {
    return client.frames
      .filter(message => message.type === 'event' && (message as DebugProtocol.Event).event === 'breakpoint')
      .map(message => (message as DebugProtocol.BreakpointEvent).body.breakpoint.id as number);
  }

  /** Resume through stops until each wanted line has stopped once; answers "<frame name>@<line>" per stop. */
  async function stopsAt(lines: number[], limit = 12): Promise<string[]> {
    const seen: string[] = [];
    const wanted = new Set(lines);
    for (let i = 0; i < limit && wanted.size > 0; i++) {
      await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
      const stop = client.frames.slice(consumed).find(isStopped) as DebugProtocol.StoppedEvent;
      // Consume this stop only: a frame that came while stackTrace was
      // answered is read by the next round, not skipped.
      consumed = client.frames.indexOf(stop) + 1;
      const stack = await client.request('stackTrace', { threadId: stop.body.threadId }) as DebugProtocol.StackTraceResponse;
      const top = stack.body.stackFrames[0];
      seen.push(`${top.name}@${top.line}`);
      wanted.delete(top.line);
      expect(await client.request('continue', { threadId: stop.body.threadId })).toMatchObject({ success: true });
    }
    return seen;
  }

  const isStopped = (message: DebugProtocol.ProtocolMessage): boolean =>
    message.type === 'event' && (message as DebugProtocol.Event).event === 'stopped';

  describe('a file that declares nested types (#1548)', () => {
    const lines = ['CHECK', 'NESTED', 'INNER', 'ANON', 'LAMBDA'].map(marker => lineOf('Svc', marker));
    const types: Record<number, string> = {
      [lineOf('Svc', 'CHECK')]: 'demo.Svc',
      [lineOf('Svc', 'NESTED')]: 'demo.Svc$Nested',
      [lineOf('Svc', 'INNER')]: 'demo.Svc$Inner',
      [lineOf('Svc', 'ANON')]: 'demo.Svc$1',
      [lineOf('Svc', 'LAMBDA')]: 'demo.Svc'
    };
    const expected = lines.map(line => `${types[line]}:${line}`).sort();

    for (const order of ['nested-first', 'outer-first']) {
      it(`set before the classes load (${order}): every line binds in the class that holds it, under the id it was answered with`, async () => {
        await connect();
        const answers = await setBreakpoints(src('Svc'), lines);
        const flag = await attach(['s-out'], 'demo.Main', flag => [flag, order]);
        fs.writeFileSync(flag, '');
        const stops = await stopsAt(lines);
        expect(new Set(stops.map(stop => Number(stop.split('@')[1])))).toEqual(new Set(lines));
        // Main calls Svc.Nested.twice before anything else of Svc.java: the first run of that line stops.
        if (order === 'nested-first') expect(stops[0], JSON.stringify(stops)).toMatch(/^demo\.Svc\$Nested\.twice@/);
        const current = await state();
        expect(placed(current, src('Svc'))).toEqual(expected);
        for (const answer of answers) {
          expect(latest(answer), JSON.stringify(answer)).toMatchObject({ verified: true });
        }
        // No breakpoint event names an id the answer did not hand out.
        const ids = new Set(answers.map(answer => answer.id));
        expect(eventIds().filter(id => !ids.has(id))).toEqual([]);
        // Each verified id is one real request.
        expect(current.lineRequests.map(request => request.id).sort()).toEqual([...ids].sort());
      }, TEST_TIMEOUT_MS);
    }

    it('set while the outer class is loaded: its lines verify at once, a nested class loaded later binds when it loads', async () => {
      await connect();
      const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
      await ready(flag);
      // Loaded now: Main, Svc and Svc$Decision. Nested, Inner and Svc$1 are not.
      const answers = await setBreakpoints(src('Svc'), lines);
      const byLine = new Map(answers.map(answer => [answer.line, answer]));
      expect(byLine.get(lineOf('Svc', 'CHECK')), JSON.stringify(answers)).toMatchObject({ verified: true });
      expect(byLine.get(lineOf('Svc', 'LAMBDA')), JSON.stringify(answers)).toMatchObject({ verified: true });
      const nested = byLine.get(lineOf('Svc', 'NESTED'))!;
      expect(nested.verified, JSON.stringify(nested)).toBe(false);
      // Not "No executable code": the class with that code has not loaded.
      expect(nested.message ?? '', JSON.stringify(nested)).not.toMatch(/^No executable code at line \d+$/);

      fs.writeFileSync(flag, '');
      await stopsAt(lines);
      for (const answer of answers) {
        expect(latest(answer), JSON.stringify(answer)).toMatchObject({ verified: true, line: answer.line });
      }
      expect(placed(await state(), src('Svc'))).toEqual(expected);
      // A breakpoint event says something new: never the state its id was last given.
      for (const answer of answers) {
        const told = [answer, ...breakpointEvents(answer.id!)].map(bp => `${bp.verified}|${bp.line}|${bp.message ?? ''}`);
        const repeats = told.filter((state, index) => index > 0 && state === told[index - 1]);
        expect(repeats, JSON.stringify(told)).toEqual([]);
      }
    }, TEST_TIMEOUT_MS);

    it('set when every class of the file is loaded: all lines verify in the response, whatever the order of allClasses()', async () => {
      await connect();
      const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'nested-first']);
      fs.writeFileSync(flag, '');
      await ready(flag);
      // One pass of the loop has run: every class of Svc.java is loaded.
      await expect.poll(() => fs.existsSync(flag + '.looped'), { timeout: 20_000 }).toBe(true);
      const answers = await setBreakpoints(src('Svc'), lines);
      for (const answer of answers) {
        expect(answer, JSON.stringify(answers)).toMatchObject({ verified: true });
      }
      expect(placed(await state(), src('Svc'))).toEqual(expected);
    }, TEST_TIMEOUT_MS);

    it('a workspace copy of the file outside any package directory binds by the package it declares', async () => {
      const copy = at('copy/workspace/Svc.java');
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(src('Svc'), copy);
      await connect();
      const answers = await setBreakpoints(copy, lines);
      const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'nested-first']);
      fs.writeFileSync(flag, '');
      await stopsAt(lines);
      expect(placed(await state(), copy)).toEqual(expected);
      for (const answer of answers) expect(latest(answer)).toMatchObject({ verified: true });
    }, TEST_TIMEOUT_MS);
  });

  it('a secondary top-level class of a file binds its lines (case 3)', async () => {
    await connect();
    const lines = [lineOf('Multi', 'MULTI'), lineOf('Multi', 'HELPER')];
    const answers = await setBreakpoints(src('Multi'), lines);
    const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
    fs.writeFileSync(flag, '');
    const stops = await stopsAt(lines);
    expect(stops.some(stop => stop.startsWith('demo.Helper.help'))).toBe(true);
    expect(placed(await state(), src('Multi'))).toEqual([`demo.Helper:${lines[1]}`, `demo.Multi:${lines[0]}`]);
    for (const answer of answers) expect(latest(answer)).toMatchObject({ verified: true });
  }, TEST_TIMEOUT_MS);

  it('a class whose name has a $ but is not nested is not taken for a nested class of another file (case 4)', async () => {
    await connect();
    const line = lineOf('Pair', 'PAIR');
    expect(lineOf('PairLeft', 'LEFT')).toBe(line);
    const [answer] = await setBreakpoints(src('Pair'), [line]);
    // Set before the classes load: Pair$Left loads (and runs) first.
    await attach(['p-out'], 'PairMain', flag => [flag]);
    const stops = await stopsAt([line], 3);
    expect(stops.every(stop => stop.startsWith('Pair.right')), JSON.stringify(stops)).toBe(true);
    expect(placed(await state(), src('Pair'))).toEqual([`Pair:${line}`]);
    expect(latest(answer)).toMatchObject({ verified: true });
  }, TEST_TIMEOUT_MS);

  it('a $ class compiled -g:lines (no SourceFile) is matched by name only, and the answer says so (case 4, measured limit)', async () => {
    await connect();
    const line = lineOf('Pair', 'PAIR');
    const flag = await attach(['p-lines-out'], 'PairMain', flag => [flag]);
    await ready(flag);
    const [answer] = await setBreakpoints(src('Pair'), [line]);
    expect(answer, JSON.stringify(answer)).toMatchObject({ verified: true });
    expect(answer.message ?? '', JSON.stringify(answer)).toMatch(/Pair\$Left by name only/);
    expect(placed(await state(), src('Pair'))).toEqual([`Pair$Left:${line}`, `Pair:${line}`]);
  }, TEST_TIMEOUT_MS);

  describe('two files with the same package-relative path (case 2)', () => {
    const line = lineOf('Foo1', 'FOO');

    it('a file already bound is unset, live, when a second file with its key gets breakpoints', async () => {
      await connect();
      const flag = await attach(['t0-out'], 'TwoLoaders', flag => [at('t1-out'), at('t2-out'), flag]);
      await ready(flag);
      const [first] = await setBreakpoints(src('Foo1'), [line]);
      expect(first).toMatchObject({ verified: true });
      expect(placed(await state(), src('Foo1'))).toEqual([`Foo:${line}`, `Foo:${line}`]);
      await setBreakpoints(src('Foo2'), [line]);
      await expect.poll(() => latest(first).verified, { timeout: 10_000 }).toBe(false);
      expect((await state()).lineRequests).toEqual([]);
    }, TEST_TIMEOUT_MS);

    // #1563 round 2: a line with code in two methods is two requests per
    // class; unsetting the file releases every one of them.
    it('a file bound on a line with code in two methods is unset with every request when a second file with its key gets breakpoints', async () => {
      const lambda = lineOf('FooLam1', 'LAMBDA');
      await connect();
      const flag = await attach(['t0-out'], 'TwoLoaders', flag => [at('u1-out'), at('u2-out'), flag]);
      await ready(flag);
      const [first] = await setBreakpoints(src('FooLam1'), [lambda]);
      expect(first).toMatchObject({ verified: true });
      // Two loaders' Foo, two methods each: value() and its lambda.
      expect(placed(await state(), src('FooLam1'))).toEqual(Array(4).fill(`Foo:${lambda}`));
      await setBreakpoints(src('FooLam2'), [lambda]);
      await expect.poll(() => latest(first).verified, { timeout: 10_000 }).toBe(false);
      expect((await state()).lineRequests).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('both with breakpoints: neither binds, and each answer says why; removing one binds the other', async () => {
      await connect();
      const [first] = await setBreakpoints(src('Foo1'), [line]);
      const [second] = await setBreakpoints(src('Foo2'), [line]);
      const flag = await attach(['t0-out'], 'TwoLoaders', flag => [at('t1-out'), at('t2-out'), flag]);
      await ready(flag);
      const before = await state();
      expect(placed(before, src('Foo1'))).toEqual([]);
      expect(placed(before, src('Foo2'))).toEqual([]);
      for (const [answer, other] of [[first, src('Foo2')], [second, src('Foo1')]] as const) {
        const now = latest(answer);
        expect(now.verified, JSON.stringify(now)).toBe(false);
        expect(now.message ?? '', JSON.stringify(now)).toMatch(/ambiguous/i);
        expect(now.message ?? '', JSON.stringify(now)).toContain(other);
      }

      // The other file's breakpoints go: the first file is the only one that names Foo.java.
      await setBreakpoints(src('Foo2'), []);
      await expect.poll(() => latest(first).verified, { timeout: 10_000 }).toBe(true);
      const after = await state();
      // One request in each loader's Foo: JDI cannot tell which file each was compiled from.
      expect(placed(after, src('Foo1'))).toEqual([`Foo:${line}`, `Foo:${line}`]);
      expect(new Set(after.lineRequests.map(request => request.loader)).size).toBe(2);
      expect(latest(first).message ?? '', JSON.stringify(latest(first))).toMatch(/2 class loaders/);
      expect(placed(after, src('Foo2'))).toEqual([]);
      // The stop side follows: a stop in Foo now answers the one file that names it.
      await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
      const stop = client.frames.slice(consumed).find(isStopped) as DebugProtocol.StoppedEvent;
      const stack = await client.request('stackTrace', { threadId: stop.body.threadId }) as DebugProtocol.StackTraceResponse;
      expect(stack.body.stackFrames[0].source?.path).toBe(src('Foo1'));
    }, TEST_TIMEOUT_MS);
  });

  describe('path segments (case 5)', () => {
    const line = lineOf('SegAbc', 'SEG');
    const missing = (...segments: string[]): string => path.join(work, 'missing', ...segments);

    it('a request path that cannot be read binds only the class whose package path it ends with, on whole segments', async () => {
      await connect();
      const native = missing('x', 'abc', 'Seg.java');
      const upper = missing('x', 'ABC', 'Seg.java');
      // Set before the classes load, so the binding happens on class prepare.
      const [nativeAnswer] = await setBreakpoints(native, [line]);
      const [upperAnswer] = await setBreakpoints(upper, [line]);
      await attach(['e-out'], 'SegMain', flag => [flag]);
      // The first call of abc.Seg stops: the classes are loaded by then.
      await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
      let current = await state();
      // Not bc.Seg (the path ends in "bc/Seg.java" as text, not on a segment) nor zabc.Seg.
      expect(placed(current, native)).toEqual([`abc.Seg:${line}`]);
      expect(latest(nativeAnswer)).toMatchObject({ verified: true });
      // Case is not folded: ABC/Seg.java is not the file of abc.Seg.
      expect(placed(current, upper)).toEqual([]);
      expect(latest(upperAnswer).verified).toBe(false);
      expect(latest(upperAnswer).message ?? '').toMatch(/could not be read/);

      // Two unreadable paths that end in abc/Seg.java would contest the
      // class (case 2's rule), so each spelling is tried on its own, live.
      await setBreakpoints(native, []);
      for (const file of [missing('y', 'abc', 'Seg.java').replace(/\\/g, '/'), 'C:\\nowhere\\x\\abc\\Seg.java']) {
        const [answer] = await setBreakpoints(file, [line]);
        expect(answer, file).toMatchObject({ verified: true });
        current = await state();
        expect(placed(current, file), file).toEqual([`abc.Seg:${line}`]);
        await setBreakpoints(file, []);
      }
      await setBreakpoints(native, [line]);
      const stops = await stopsAt([line], 3);
      expect(stops.every(stop => stop.startsWith('abc.Seg.seg')), JSON.stringify(stops)).toBe(true);
    }, TEST_TIMEOUT_MS);

    it('three readable files of one name bind each to the class of the package it declares', async () => {
      await connect();
      const flag = await attach(['e-out'], 'SegMain', flag => [flag]);
      await ready(flag);
      const files: Array<[string, string]> = [['SegAbc', 'abc.Seg'], ['SegZabc', 'zabc.Seg'], ['SegBc', 'bc.Seg']];
      for (const [name] of files) {
        const [answer] = await setBreakpoints(src(name), [line]);
        expect(answer, name).toMatchObject({ verified: true });
      }
      const current = await state();
      for (const [name, type] of files) {
        expect(placed(current, src(name)), name).toEqual([`${type}:${line}`]);
      }
    }, TEST_TIMEOUT_MS);
  });

  describe('debug information (case 6)', () => {
    it('-g:lines classes (no SourceFile) bind by name; a -g:none class answers that it has no line numbers', async () => {
      await connect();
      const top = lineOf('Lines', 'LINES_TOP');
      const inner = lineOf('Lines', 'LINES_IN');
      const bare = lineOf('Bare', 'BARE');
      const flag = await attach(['g-main-out', 'g-lines-out', 'g-none-out'], 'demo.GMain', flag => [flag]);
      await ready(flag);
      const lines = await setBreakpoints(src('Lines'), [top, inner]);
      const [bareAnswer] = await setBreakpoints(src('Bare'), [bare]);
      expect(lines[0], JSON.stringify(lines)).toMatchObject({ verified: true });
      expect(lines[1], JSON.stringify(lines)).toMatchObject({ verified: true });
      expect(bareAnswer.verified, JSON.stringify(bareAnswer)).toBe(false);
      expect(bareAnswer.message ?? '', JSON.stringify(bareAnswer)).toMatch(/demo\.Bare/);
      expect(bareAnswer.message ?? '', JSON.stringify(bareAnswer)).toMatch(/line numbers/);
      const current = await state();
      expect(placed(current, src('Lines'))).toEqual([`demo.Lines$In:${inner}`, `demo.Lines:${top}`].sort());
      expect(placed(current, src('Bare'))).toEqual([]);
      const stops = await stopsAt([top, inner]);
      expect(stops.length).toBeGreaterThanOrEqual(2);
    }, TEST_TIMEOUT_MS);

    it('set before a -g:none class loads, the answer moves from pending to "no line numbers", never to verified', async () => {
      await connect();
      const bare = lineOf('Bare', 'BARE');
      const [answer] = await setBreakpoints(src('Bare'), [bare]);
      expect(answer.verified).toBe(false);
      const flag = await attach(['g-main-out', 'g-lines-out', 'g-none-out'], 'demo.GMain', flag => [flag]);
      await ready(flag);
      await expect.poll(() => latest(answer).message ?? '', { timeout: 10_000 }).toMatch(/line numbers/);
      expect(latest(answer).verified).toBe(false);
    }, TEST_TIMEOUT_MS);
  });

  describe('reading the declared package (case 7)', () => {
    const line = lineOf('Bom', 'BOM');

    it('a BOM and a comment before `package`: the copy binds by the package it declares', async () => {
      await connect();
      const copy = at('w/ws/Bom.java');
      const [answer] = await setBreakpoints(copy, [line]);
      await attach(['w-out'], 'weird.Bom', flag => [flag]);
      await expect.poll(() => latest(answer).verified, { timeout: 10_000 }).toBe(true);
      await stopsAt([line], 1);
      expect(placed(await state(), copy)).toEqual([`weird.Bom:${line}`]);
    }, TEST_TIMEOUT_MS);

    it('two copies that declare the same package contest; once one is cleared, a stop answers the other', async () => {
      // Neither copy sits under a package-shaped directory, so no source root
      // can find weird/Bom.java: only the file a breakpoint named can answer.
      const first = at('w/ws/Bom.java');
      const second = at('w/ws2/Bom.java');
      await connect();
      const [firstAnswer] = await setBreakpoints(first, [line]);
      await setBreakpoints(second, [line]);
      const flag = await attach(['w-out'], 'weird.Bom', flag => [flag]);
      await ready(flag);
      expect(latest(firstAnswer).message ?? '').toMatch(/ambiguous/i);
      await setBreakpoints(second, []);
      await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
      const stop = client.frames.slice(consumed).find(isStopped) as DebugProtocol.StoppedEvent;
      const stack = await client.request('stackTrace', { threadId: stop.body.threadId }) as DebugProtocol.StackTraceResponse;
      expect(stack.body.stackFrames[0].source?.path).toBe(first);
    }, TEST_TIMEOUT_MS);

    it('what the reader takes for the declared package, header by header', () => {
      // `null` is "cannot tell": the source is then treated as unread.
      const headers: Array<[string, string | null]> = [
        ['package a.b;\nclass X {}', 'a.b'],
        ['\uFEFFpackage a.b;', 'a.b'],
        ['// one\n/* two\n three */\n\n  package a . /* mid */ b ;', 'a.b'],
        // An annotation is a declaration's: `package` can only come before it
        // (JLS 7.4.1; package annotations live in package-info.java, which has no code).
        ['@SuppressWarnings("all")\npublic class X {}', ''],
        ['@interface Marker {}', ''],
        ['import java.util.List;\nclass X {}', ''],
        ['public class X {}', ''],
        ['', ''],
        // Kotlin, Scala and Groovy end the declaration at the line, with no `;`.
        ['package com.example\n\nimport x.Y\nfun main() {}', 'com.example'],
        ['package a.b', 'a.b'],
        ['\\u0070ackage a;', null],
        ['/* never closed\npackage a;', null],
        // A first token the reader does not follow leaves the file unread, not in the default package.
        ['@file:JvmName("Utils")\npackage com.example\nfun main() {}', null],
        ['#!/usr/bin/env java --source 21\npackage demo;\nclass X {}', null],
        ['package a\\u0062;\nclass X {}', null]
      ];
      const dir = at('package-reader');
      fs.mkdirSync(dir, { recursive: true });
      headers.forEach(([text], index) => fs.writeFileSync(path.join(dir, `H${index}.java`), text));
      fs.writeFileSync(path.join(dir, 'PackageProbe.java'), [
        'public class PackageProbe {',
        '    public static void main(String[] args) {',
        '        for (String arg : args) {',
        '            String[] why = new String[1];',
        '            String pkg = JdiDapServer.readDeclaredPackage(new java.io.File(arg), why);',
        '            System.out.println(pkg == null ? "null:" + why[0] : "pkg:" + pkg);',
        '        }',
        '    }',
        '}'
      ].join('\n'));
      execFileSync('javac', ['-cp', bridgeClasses, '-d', dir, path.join(dir, 'PackageProbe.java')], { windowsHide: true });
      const out = execFileSync('java', [
        '-cp', [dir, bridgeClasses].join(path.delimiter), 'PackageProbe',
        ...headers.map((_, index) => path.join(dir, `H${index}.java`)), path.join(dir, 'Absent.java')
      ], { windowsHide: true, encoding: 'utf8' }).trim().split(/\r?\n/);
      expect(out.slice(0, headers.length).map(line => line.startsWith('pkg:') ? line.slice(4) : null))
        .toEqual(headers.map(([, expected]) => expected));
      expect(out.slice(0, headers.length).filter(line => line.startsWith('null:')).every(line => /does not read/.test(line))).toBe(true);
      expect(out[headers.length]).toBe('null:could not be read');
    }, TEST_TIMEOUT_MS);

    it('a header the bridge does not parse, or a path that does not exist: pending, and the answer says why', async () => {
      await connect();
      const escaped = at('w/ws-escape/Bom.java');
      const absent = at('w/nowhere/Bom.java');
      const [escapedAnswer] = await setBreakpoints(escaped, [line]);
      const [absentAnswer] = await setBreakpoints(absent, [line]);
      const flag = await attach(['w-out'], 'weird.Bom', flag => [flag]);
      await ready(flag);
      const current = await state();
      expect(placed(current, escaped)).toEqual([]);
      expect(placed(current, absent)).toEqual([]);
      expect(latest(escapedAnswer).verified).toBe(false);
      expect(latest(escapedAnswer).message ?? '').toMatch(/package declaration/);
      expect(latest(absentAnswer).verified).toBe(false);
      expect(latest(absentAnswer).message ?? '').toMatch(/could not be read/);
    }, TEST_TIMEOUT_MS);
  });

  describe('a breakpoint set by class name', () => {
    const lines = ['CHECK', 'NESTED', 'INNER', 'ANON', 'LAMBDA'].map(marker => lineOf('Svc', marker));

    it('names the file of that class: set before load with the nested class loading first, every line binds under its answered id', async () => {
      await connect();
      const answers = await setBreakpoints('demo.Svc', lines);
      const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'nested-first']);
      fs.writeFileSync(flag, '');
      const stops = await stopsAt(lines);
      expect(new Set(stops.map(stop => Number(stop.split('@')[1])))).toEqual(new Set(lines));
      // The nested class's first run, before demo.Svc itself has run, stops.
      expect(stops[0], JSON.stringify(stops)).toMatch(/^demo\.Svc\$Nested\.twice@/);
      expect(placed(await state(), 'demo.Svc')).toEqual([
        `demo.Svc$1:${lineOf('Svc', 'ANON')}`, `demo.Svc$Inner:${lineOf('Svc', 'INNER')}`,
        `demo.Svc$Nested:${lineOf('Svc', 'NESTED')}`, `demo.Svc:${lineOf('Svc', 'CHECK')}`, `demo.Svc:${lineOf('Svc', 'LAMBDA')}`
      ]);
      const ids = new Set(answers.map(answer => answer.id));
      expect(eventIds().filter(id => !ids.has(id))).toEqual([]);
      for (const answer of answers) expect(latest(answer)).toMatchObject({ verified: true });
    }, TEST_TIMEOUT_MS);

    it('a simple name for a class in a package binds nothing, and the answer names the class that is loaded', async () => {
      await connect();
      const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
      await ready(flag);
      const [answer] = await setBreakpoints('Svc', [lineOf('Svc', 'CHECK')]);
      expect(answer.verified, JSON.stringify(answer)).toBe(false);
      expect(answer.message ?? '', JSON.stringify(answer)).toContain('demo.Svc is loaded');
      expect(placed(await state(), 'Svc')).toEqual([]);
    }, TEST_TIMEOUT_MS);
  });

  it('a stop in a default-package class does not borrow the file of a same-named class in a package (#1158)', async () => {
    await connect();
    await setBreakpoints(src('HelperAcme'), [lineOf('HelperAcme', 'TOCK')]);
    await setBreakpoints(src('HMain'), [lineOf('HMain', 'CALL_TICK')]);
    await attach(['h-out'], 'HMain', () => []);
    const frameAfter = async (): Promise<DebugProtocol.StackFrame> => {
      await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
      const stop = client.frames.slice(consumed).find(isStopped) as DebugProtocol.StoppedEvent;
      consumed = client.frames.indexOf(stop) + 1;
      const stack = await client.request('stackTrace', { threadId: stop.body.threadId }) as DebugProtocol.StackTraceResponse;
      return { ...stack.body.stackFrames[0], id: stop.body.threadId! };
    };
    const tock = await frameAfter();
    expect(tock.name).toContain('com.acme.Helper.tock');
    expect(tock.source?.path).toBe(src('HelperAcme'));
    expect(await client.request('continue', { threadId: tock.id })).toMatchObject({ success: true });
    const call = await frameAfter();
    expect(call.line).toBe(lineOf('HMain', 'CALL_TICK'));
    expect(await client.request('stepIn', { threadId: call.id })).toMatchObject({ success: true });
    const tick = await frameAfter();
    expect(tick.name).toContain('Helper.tick');
    expect(tick.name).not.toContain('com.acme');
    // Before: the breakpoint's com/acme/Helper.java, kept by the base name Helper.
    expect(tick.source?.path).toBe(src('HelperBare'));
  }, TEST_TIMEOUT_MS);

  describe('one file under two names, and files the bridge did not read (review of #1552)', () => {
    const check = lineOf('Svc', 'CHECK');

    it('a junction or link to the source tree names the same file: both answers verify, one request', async () => {
      await connect();
      const [direct] = await setBreakpoints(src('Svc'), [check]);
      const [linked] = await setBreakpoints(at('s-link/demo/Svc.java'), [check]);
      await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
      await expect.poll(() => latest(direct).verified && latest(linked).verified, { timeout: 15_000 }).toBe(true);
      const current = await state();
      expect(current.lineRequests.map(request => `${request.type}:${request.line}`)).toEqual([`demo.Svc:${check}`]);
    }, TEST_TIMEOUT_MS);

    it('two spellings of one path plant one request, and the second survives the first being cleared', async () => {
      await connect();
      const dotted = [work, 's', '.', 'demo', 'Svc.java'].join('/');
      const [plain] = await setBreakpoints(src('Svc'), [check]);
      const [other] = await setBreakpoints(dotted, [check]);
      await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
      await expect.poll(() => latest(plain).verified && latest(other).verified, { timeout: 15_000 }).toBe(true);
      expect((await state()).lineRequests.map(request => request.type)).toEqual(['demo.Svc']);
      await setBreakpoints(src('Svc'), []);
      expect(latest(other)).toMatchObject({ verified: true });
      expect(placed(await state(), dotted)).toEqual([`demo.Svc:${check}`]);
    }, TEST_TIMEOUT_MS);

    // #1563 round 2: the requests the two spellings share are every method's.
    it('two spellings of a line with code in two methods share both requests, and the second keeps both when the first is cleared', async () => {
      const lambda = lineOf('FooLam1', 'LAMBDA');
      await connect();
      const dotted = [work, 'u1', '.', 'Foo.java'].join('/');
      const flag = await attach(['t0-out'], 'TwoLoaders', flag => [at('u1-out'), at('u1-out'), flag]);
      await ready(flag);
      const [plain] = await setBreakpoints(src('FooLam1'), [lambda]);
      const [other] = await setBreakpoints(dotted, [lambda]);
      await expect.poll(() => latest(plain).verified && latest(other).verified, { timeout: 15_000 }).toBe(true);
      // One request per method of each loader's Foo, shared by the two spellings.
      expect((await state()).lineRequests).toHaveLength(4);
      await setBreakpoints(src('FooLam1'), []);
      expect(latest(other)).toMatchObject({ verified: true });
      expect(placed(await state(), dotted)).toEqual(Array(4).fill(`Foo:${lambda}`));
    }, TEST_TIMEOUT_MS);

    it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
      'a file name typed in another case binds by the name the file system holds', async () => {
        await connect();
        const lower = path.join(path.dirname(src('Svc')), 'svc.java');
        const [answer] = await setBreakpoints(lower, [check]);
        await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
        await expect.poll(() => latest(answer).verified, { timeout: 15_000 }).toBe(true);
        expect(placed(await state(), lower)).toEqual([`demo.Svc:${check}`]);
      }, TEST_TIMEOUT_MS);

    it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
      'a file name typed in another case watches the real name, so a secondary top-level class loaded later binds', async () => {
        await connect();
        const helper = lineOf('Multi', 'HELPER');
        const lower = path.join(path.dirname(src('Multi')), 'multi.java');
        const [answer] = await setBreakpoints(lower, [helper]);
        const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
        fs.writeFileSync(flag, '');
        const stops = await stopsAt([helper], 3);
        expect(stops[0], JSON.stringify(stops)).toMatch(/^demo\.Helper\.help@/);
        expect(latest(answer)).toMatchObject({ verified: true });
        expect((await state()).lineWatches.map(watch => watch.watch)).toContain('source:Multi.java');
      }, TEST_TIMEOUT_MS);

    it('a path not read that names a read file\'s classes says so, and the read file is set without an ambiguity note', async () => {
      await connect();
      const tock = lineOf('HelperAcme', 'TOCK');
      const [read] = await setBreakpoints(src('HelperAcme'), [tock]);
      const remote = path.join(work, 'missing', 'src', 'com', 'acme', 'Helper.java');
      const [remoteAnswer] = await setBreakpoints(remote, [tock]);
      await attach(['h-out'], 'HMain', () => []);
      await expect.poll(() => latest(read).verified, { timeout: 15_000 }).toBe(true);
      expect(latest(read).message ?? '').not.toMatch(/ambiguous|neither/i);
      const told = latest(remoteAnswer);
      expect(told.verified).toBe(false);
      expect(told.message ?? '', JSON.stringify(told)).not.toMatch(/neither/i);
      expect(told.message ?? '').toMatch(/could not be read/);
      expect(told.message ?? '').toContain(src('HelperAcme'));
      expect(told.message ?? '').toMatch(/this path is not set/);
    }, TEST_TIMEOUT_MS);

    it('a path the bridge could not read never unsets a file it read, and a path with directories never binds a default-package class', async () => {
      await connect();
      const tick = lineOf('HelperBare', 'TICK');
      const tock = lineOf('HelperAcme', 'TOCK');
      const [bare] = await setBreakpoints(src('HelperBare'), [tick]);
      const remote = path.join(work, 'missing', 'src', 'com', 'acme', 'Helper.java');
      const [remoteAnswer] = await setBreakpoints(remote, [tock]);
      const flat = path.join(work, 'missing', 'Helper.java');
      const [flatAnswer] = await setBreakpoints(flat, [tick]);
      await attach(['h-out'], 'HMain', () => []);
      await expect.poll(() => latest(remoteAnswer).verified, { timeout: 15_000 }).toBe(true);
      // tock runs first and stops; the default-package Helper loads after it.
      await stopsAt([tock], 1);
      await expect.poll(() => latest(bare).verified, { timeout: 15_000 }).toBe(true);
      const current = await state();
      expect(placed(current, remote)).toEqual([`com.acme.Helper:${tock}`]);
      expect(placed(current, src('HelperBare'))).toEqual([`Helper:${tick}`]);
      expect(placed(current, flat)).toEqual([]);
      expect(latest(flatAnswer).verified).toBe(false);
      // Never un-verified along the way.
      expect(breakpointEvents(bare.id!).filter(bp => bp.verified === false)).toEqual([]);
      // With the read Helper.java gone nothing contests the flat path, and it still names no default-package class.
      await setBreakpoints(src('HelperBare'), []);
      expect(placed(await state(), flat)).toEqual([]);
      expect(latest(flatAnswer).verified).toBe(false);
    }, TEST_TIMEOUT_MS);

    it('a file cleared before another file with its key is set does not keep the stop side from answering the new one', async () => {
      await connect();
      const first = at('w/ws/Bom.java');
      const second = at('w/ws2/Bom.java');
      const line = lineOf('Bom', 'BOM');
      await setBreakpoints(first, [line]);
      await attach(['w-out'], 'weird.Bom', flag => [flag]);
      await stopsAt([line], 1);
      await setBreakpoints(first, []);
      const [answer] = await setBreakpoints(second, [line]);
      expect(answer).toMatchObject({ verified: true });
      await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
      const stop = client.frames.slice(consumed).find(isStopped) as DebugProtocol.StoppedEvent;
      const stack = await client.request('stackTrace', { threadId: stop.body.threadId }) as DebugProtocol.StackTraceResponse;
      expect(stack.body.stackFrames[0].source?.path).toBe(second);
    }, TEST_TIMEOUT_MS);

    it('a class-name request binds a -g:lines nested class (no SourceFile) by its name', async () => {
      await connect();
      const inner = lineOf('Lines', 'LINES_IN');
      const flag = await attach(['g-main-out', 'g-lines-out', 'g-none-out'], 'demo.GMain', flag => [flag]);
      await ready(flag);
      const [answer] = await setBreakpoints('demo.Lines', [inner]);
      expect(answer, JSON.stringify(answer)).toMatchObject({ verified: true });
      expect(placed(await state(), 'demo.Lines')).toEqual([`demo.Lines$In:${inner}`]);
    }, TEST_TIMEOUT_MS);
  });

  it('after hot reload of both classes of a file, its breakpoints are planted again on the same classes, under the same ids (case 9)', async () => {
    await connect();
    const outer = lineOf('Redef', 'REDEF_OUT');
    const inner = lineOf('Redef', 'REDEF_IN');
    const flag = await attach(['r-out'], 'demo.Redef', flag => [flag]);
    await ready(flag);
    const answers = await setBreakpoints(src('Redef'), [outer, inner]);
    for (const answer of answers) expect(answer, JSON.stringify(answers)).toMatchObject({ verified: true });
    const expected = [`demo.Redef$In:${inner}`, `demo.Redef:${outer}`];
    expect(placed(await state(), src('Redef'))).toEqual(expected);
    await stopsAt([outer]);

    const redefined = await client.request('redefineClasses', { classesDir: at('r-v2'), sinceTimestamp: 0 }) as DebugProtocol.Response;
    expect(redefined, JSON.stringify(redefined)).toMatchObject({ success: true, body: { redefinedCount: 2, replantedBreakpoints: 2 } });
    const current = await state();
    expect(placed(current, src('Redef'))).toEqual(expected);
    expect(current.lineRequests.map(request => request.id).sort()).toEqual(answers.map(answer => answer.id).sort());
    const stops = await stopsAt([outer, inner]);
    expect(stops.length).toBeGreaterThanOrEqual(2);
  }, TEST_TIMEOUT_MS);

  // #1562: hot reload redefines every loaded copy of a class, each on its
  // own, and says what happened to each.
  describe('hot reload of a class two class loaders loaded (#1562)', () => {
    type Copy = { fqcn: string; loader: string; redefined: boolean; error?: string };
    type Reloaded = Omit<DebugProtocol.Response, 'body'> & { body: {
      redefinedCount: number; copiesRedefined: number; copies: Copy[]; replantedBreakpoints: number;
      failed?: Array<{ fqcn: string; loader: string; error: string }>;
      partiallyRedefined?: Array<{ fqcn: string; redefinedCopies: number; loadedCopies: number }>;
    } };

    /** The local `one` at the next stops, one per copy: the loop calls each copy in turn. */
    async function nextValues(count: number): Promise<string[]> {
      const values: string[] = [];
      for (let i = 0; i < count; i++) {
        await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
        const stop = client.frames.slice(consumed).find(isStopped) as DebugProtocol.StoppedEvent;
        consumed = client.frames.indexOf(stop) + 1;
        const stack = await client.request('stackTrace', { threadId: stop.body.threadId }) as DebugProtocol.StackTraceResponse;
        const scopes = await client.request('scopes', { frameId: stack.body.stackFrames[0].id }) as DebugProtocol.ScopesResponse;
        const vars = await client.request('variables', { variablesReference: scopes.body.scopes[0].variablesReference }) as DebugProtocol.VariablesResponse;
        values.push(vars.body.variables.find(variable => variable.name === 'one')?.value ?? 'none');
        expect(await client.request('continue', { threadId: stop.body.threadId })).toMatchObject({ success: true });
      }
      return values;
    }

    /** The line's requests, one entry per request: its loader. */
    async function loadersAt(line: number): Promise<string[]> {
      return (await state()).lineRequests.filter(request => request.line === line).map(request => request.loader).sort();
    }

    it('the same class file in two loaders: both copies are redefined, the breakpoint set before is planted again in both, and both run the new code', async () => {
      await connect();
      const flag = await attach(['t0-out'], 'TwoLoaders', flag => [at('t1-out'), at('t1-out'), flag]);
      await ready(flag);
      const line = lineOf('Foo1', 'FOO') + 1;
      await setBreakpoints(src('Foo1'), [line]);
      const before = await loadersAt(line);
      expect(new Set(before).size).toBe(2);
      // The breakpoint is set while the loop runs: let the stops it makes before the reload go.
      await expect.poll(() => client.frames.slice(consumed).some(isStopped), { timeout: 15_000 }).toBe(true);
      const reloaded = await client.request('redefineClasses', { classesDir: at('t1-v2'), sinceTimestamp: 0 }) as Reloaded;
      expect(reloaded, JSON.stringify(reloaded)).toMatchObject({ success: true, body: { redefinedCount: 1, copiesRedefined: 2, replantedBreakpoints: 2 } });
      expect(reloaded.body.copies.map(copy => copy.redefined)).toEqual([true, true]);
      expect(reloaded.body.copies.map(copy => copy.fqcn)).toEqual(['Foo', 'Foo']);
      expect(new Set(reloaded.body.copies.map(copy => copy.loader)).size).toBe(2);
      expect(reloaded.body.partiallyRedefined).toBeUndefined();
      expect(reloaded.body.failed).toBeUndefined();
      // One request per copy again, in the same two loaders: none lost, none doubled.
      expect(await loadersAt(line)).toEqual(before);
      // Past the stops taken before the reload: the next two, one per copy, run the new code.
      consumed = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      expect(await nextValues(2)).toEqual(['11', '11']);
    }, TEST_TIMEOUT_MS);

    it('a copy the JVM refuses is named with its loader and error; the other copy is redefined and the answer says the class is part-done', async () => {
      await connect();
      const flag = await attach(['t0-out'], 'TwoLoaders', flag => [at('t1-out'), at('t3-out'), flag]);
      await ready(flag);
      // A breakpoint set before: both copies hold a request; after, still one each.
      const line = lineOf('Foo1', 'FOO') + 1;
      await setBreakpoints(src('Foo1'), [line]);
      const before = await loadersAt(line);
      expect(new Set(before).size).toBe(2);
      const reloaded = await client.request('redefineClasses', { classesDir: at('t1-v2'), sinceTimestamp: 0 }) as Reloaded;
      expect(reloaded, JSON.stringify(reloaded)).toMatchObject({ success: true, body: { redefinedCount: 0, copiesRedefined: 1, replantedBreakpoints: 1 } });
      expect(reloaded.body.copies.map(copy => copy.redefined).sort()).toEqual([false, true]);
      expect(reloaded.body.copies.map(copy => copy.fqcn)).toEqual(['Foo', 'Foo']);
      expect(await loadersAt(line)).toEqual(before);
      const refused = reloaded.body.copies.find(copy => !copy.redefined)!;
      expect(refused.error ?? '', JSON.stringify(refused)).toMatch(/Unsupported/);
      expect(reloaded.body.failed).toEqual([{ fqcn: 'Foo', loader: refused.loader, error: refused.error }]);
      expect(reloaded.body.partiallyRedefined).toEqual([{ fqcn: 'Foo', redefinedCopies: 1, loadedCopies: 2 }]);
    }, TEST_TIMEOUT_MS);
  });

  it('a class discovered twice gets one request per breakpoint, and the watch goes with the last breakpoint that needs it (case 10)', async () => {
    await connect();
    const lines = [lineOf('Multi', 'MULTI'), lineOf('Multi', 'HELPER')];
    // A bare function breakpoint watches every class load: each class of
    // Multi.java is then prepared under two watches in one event set.
    expect(await client.request('setFunctionBreakpoints', { breakpoints: [{ name: 'noSuchMethodAnywhere' }] })).toMatchObject({ success: true });
    await setBreakpoints(src('Multi'), lines);
    const svcAnswers = await setBreakpoints(src('Svc'), [lineOf('Svc', 'CHECK')]);
    const flag = await attach(['s-out'], 'demo.Main', flag => [flag, 'outer-first']);
    fs.writeFileSync(flag, '');
    await stopsAt(lines);
    // The same breakpoints again: they replace the old ones, they do not add to them.
    const again = await setBreakpoints(src('Multi'), lines);
    for (const answer of again) expect(answer).toMatchObject({ verified: true });
    let current = await state();
    expect(placed(current, src('Multi'))).toEqual([`demo.Helper:${lines[1]}`, `demo.Multi:${lines[0]}`]);
    expect(current.lineRequests.filter(request => request.source === src('Multi')).map(request => request.id).sort())
      .toEqual(again.map(answer => answer.id).sort());
    const watchesWithBoth = current.lineWatches.length;
    expect(watchesWithBoth).toBeGreaterThan(0);

    await setBreakpoints(src('Multi'), []);
    current = await state();
    expect(placed(current, src('Multi'))).toEqual([]);
    expect(current.lineWatches.length).toBeLessThan(watchesWithBoth);
    expect(current.lineWatches.length).toBeGreaterThan(0);
    expect(latest(svcAnswers[0])).toMatchObject({ verified: true });

    await setBreakpoints(src('Svc'), []);
    current = await state();
    expect(current.lineRequests).toEqual([]);
    expect(current.lineWatches).toEqual([]);
  }, TEST_TIMEOUT_MS);
});
