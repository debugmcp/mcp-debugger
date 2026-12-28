/**
 * Method calls the bridge makes for a condition or an evaluation (issue
 * #1546). A JDI method call resumes its thread for the call; it never
 * returns while another suspension holds that thread, and a call made on the
 * JDI event thread blocks the events that would release it. The bridge makes
 * every call on one worker thread, bounded from when the event or request was
 * received; a call it cannot start safely is declined, and the answer says
 * what was not evaluated and why. A condition that only reads needs no call.
 *
 * Each case that can runs on an attached target and on a launched one.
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
/** How long a released or continued worker has to finish. */
const FINISH_MS = 15_000;
const CONDITION_BOUND_MS = 1500;
const EVALUATE_BOUND_MS = 2500;

const SOURCES: Record<string, string[]> = {
  // A launched target is the bridge's child: if a test fails before its
  // disconnect, the target must not outlive the run.
  Watchdog: [
    'public class Watchdog {',
    '    static void start() {',
    '        Thread t = new Thread(() -> {',
    '            try { Thread.sleep(90_000); } catch (InterruptedException e) { return; }',
    '            Runtime.getRuntime().halt(3);',
    '        }, "watchdog");',
    '        t.setDaemon(true);',
    '        t.start();',
    '    }',
    '}'
  ],
  // The issue's reproduction: a pool calls check() as fast as it can.
  Calls: [
    'import java.util.concurrent.atomic.AtomicLongArray;',
    'public class Calls {',
    '    static final int N = 6;',
    '    static final AtomicLongArray passes = new AtomicLongArray(N);',
    '    static final String[] TENANTS = { "acme", "bluefin", "acme", "kestrel" };',
    '    static int check(String tenant) {',
    '        int score = tenant.length() * 7;',
    '        return score; // BP',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        for (int i = 0; i < N; i++) {',
    '            final int id = i;',
    '            Thread t = new Thread(() -> {',
    '                int k = id;',
    '                while (true) { check(TENANTS[k++ % TENANTS.length]); passes.incrementAndGet(id); }',
    '            }, "worker-" + i);',
    '            t.setDaemon(true);',
    '            t.start();',
    '        }',
    '        while (true) {',
    '            StringBuilder line = new StringBuilder("tick");',
    '            for (int i = 0; i < N; i++) line.append(\' \').append(passes.get(i));',
    '            System.out.println(line);',
    '            Thread.sleep(100);',
    '        }',
    '    }',
    '}'
  ],
  // A stops at BPA (thread policy). spin() returns only once the release
  // file exists; slow(ms) sleeps. B reaches BPB once A is inside a call.
  Blocker: [
    'import java.io.File;',
    'public class Blocker {',
    '    static volatile boolean release = false;',
    '    static volatile boolean inCall = false;',
    '    static volatile int flag = 1;',
    '    static volatile long beats = 0;',
    '    static void nap(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { throw new RuntimeException(e); } }',
    '    static int spin() {',
    '        inCall = true;',
    '        while (!release) nap(5);',
    '        return 42;',
    '    }',
    '    static int slow(int ms) {',
    '        inCall = true;',
    '        nap(ms);',
    '        return 7;',
    '    }',
    '    static int held(String who) {',
    '        int mark = who.length();',
    '        return mark; // BPA',
    '    }',
    '    static int next(int k) {',
    '        int n = k + 1;',
    '        return n; // BPN',
    '    }',
    '    static int other(int k) {',
    '        int v = k + flag;',
    '        return v; // BPB',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        File releaseFile = new File(args[0]);',
    '        boolean withB = args[1].equals("b");',
    '        Thread watcher = new Thread(() -> { while (!releaseFile.exists()) nap(20); release = true; }, "watcher");',
    '        watcher.setDaemon(true);',
    '        watcher.start();',
    '        Thread a = new Thread(() -> { held("alpha"); next(1); System.out.println("A passed"); }, "A");',
    '        Thread b = new Thread(() -> {',
    '            if (!withB) return;',
    '            while (!inCall) nap(2);',
    '            nap(200);',
    '            other(1);',
    '            System.out.println("B passed");',
    '        }, "B");',
    '        a.start();',
    '        b.start();',
    '        while (true) {',
    '            beats++;',
    '            System.out.println("tick " + beats);',
    '            nap(100);',
    '        }',
    '    }',
    '}'
  ],
  Loop20: [
    'public class Loop20 {',
    '    static volatile boolean inCall = false;',
    '    static void nap(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { throw new RuntimeException(e); } }',
    '    static int slow(int ms, int i) {',
    '        inCall = true;',
    '        nap(ms);',
    '        return i;',
    '    }',
    '    static int step(int i) {',
    '        int v = i * 2;',
    '        return v; // BPL',
    '    }',
    '    static int other(int i) {',
    '        int w = i + 1;',
    '        return w; // BPO',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        Thread a = new Thread(() -> {',
    '            for (int i = 0; i < 25; i++) { step(i); System.out.println("A_ITER " + i); }',
    '        }, "A");',
    '        Thread b = new Thread(() -> {',
    '            for (int i = 0; i < 25; i++) {',
    '                while (!inCall) nap(1);',
    '                inCall = false;',
    '                nap(100);',
    '                other(i);',
    '            }',
    '        }, "B");',
    '        a.start();',
    '        b.start();',
    '        a.join();',
    '        Thread.sleep(60_000);',
    '    }',
    '}'
  ],
  // A stops at BPA at once. Every other thread waits for its go file in
  // the run directory (args[0]); "release" ends spin(). BPB is reached by
  // B 200 ms into a call when B's file is "go-b".
  Cast: [
    'import java.io.File;',
    'public class Cast {',
    '    static volatile boolean release = false;',
    '    static volatile boolean inCall = false;',
    '    static volatile int flag = 1;',
    '    static File dir;',
    '    static void nap(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { throw new RuntimeException(e); } }',
    '    static void await(String name) { while (!new File(dir, name).exists()) nap(10); }',
    '    static int spin() {',
    '        inCall = true;',
    '        while (!release) nap(5);',
    '        return 42;',
    '    }',
    '    static int slow(int ms) {',
    '        inCall = true;',
    '        nap(ms);',
    '        return 7;',
    '    }',
    '    static int held(String who) {',
    '        int mark = who.length();',
    '        return mark; // BPA',
    '    }',
    '    static int next(int k) {',
    '        int n = k + 1;',
    '        return n; // BPN',
    '    }',
    '    static int other(int k) {',
    '        int v = k + flag;',
    '        return v; // BPB',
    '    }',
    '    static int side(int k) {',
    '        int sd = k * 3;',
    '        return sd; // BPS',
    '    }',
    '    static int third(int k) {',
    '        int w3 = k * 5;',
    '        return w3; // BPW',
    '    }',
    '    static int inner(int k) {',
    '        int q = k + 2;',
    '        return q; // BPI',
    '    }',
    '    static int nested() {',
    '        inCall = true;',
    '        return inner(1) + 1;',
    '    }',
    '    static boolean yes() { return true; }',
    '    static int busyMs(int ms) {',
    '        long end = System.nanoTime() + ms * 1_000_000L;',
    '        while (System.nanoTime() < end) { }',
    '        return ms;',
    '    }',
    '    static int loadLate() { return new LateOne().v(); }',
    '    static void role(String name, Runnable body) {',
    '        Thread t = new Thread(() -> { await("go-" + name); body.run(); System.out.println(name + " passed"); }, name);',
    '        t.setDaemon(true);',
    '        t.start();',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        dir = new File(args[0]);',
    '        Thread watcher = new Thread(() -> { await("release"); release = true; }, "watcher");',
    '        watcher.setDaemon(true);',
    '        watcher.start();',
    '        Thread a = new Thread(() -> { held("alpha"); next(1); System.out.println("A passed"); }, "A");',
    '        a.start();',
    '        Thread b = new Thread(() -> { await("go-b"); while (!inCall) nap(2); nap(200); other(1); System.out.println("B passed"); }, "B");',
    '        b.setDaemon(true);',
    '        b.start();',
    '        role("U1", () -> held("u"));',
    '        role("U2", () -> side(1));',
    '        role("U3", () -> other(2));',
    '        role("V", () -> side(2));',
    '        role("W", () -> third(3));',
    '        int spawned = 0;',
    '        while (true) {',
    '            System.out.println("tick " + spawned);',
    '            if (new File(dir, "go-spawn").exists()) {',
    '                final int k = spawned++;',
    '                Thread s = new Thread(() -> System.out.println("spawn " + k + " ran"), "spawn-" + k);',
    '                s.setDaemon(true);',
    '                s.start();',
    '            }',
    '            nap(100);',
    '        }',
    '    }',
    '}'
  ],
  LateOne: [
    'public class LateOne {',
    '    int v() { return 3; }',
    '    int never() {',
    '        int z = 4; // BPL',
    '        return z;',
    '    }',
    '}'
  ],
  Reads: [
    'public class Reads {',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        String s = "acme";',
    '        Integer boxed = 28;',
    '        int n = 28;',
    '        System.out.println(s + n); // BP1',
    '        System.out.println(n + 1); // BP2',
    '        Thread.sleep(60_000);',
    '    }',
    '}'
  ]
};

function lineOf(name: string, marker: string): number {
  const index = SOURCES[name].findIndex(line => line.endsWith(`// ${marker}`));
  if (index < 0) throw new Error(`${name} has no ${marker} marker`);
  return index + 1;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

async function startBridge(work: string, evaluateBoundMs = EVALUATE_BOUND_MS, props: string[] = []): Promise<{ child: ChildProcess; port: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const { child, ready } = startJvm([
      '-Djava.net.preferIPv4Stack=true',
      // Short bounds, so a stuck call is seen within a test's time.
      `-Djdibridge.conditionBoundMs=${CONDITION_BOUND_MS}`, `-Djdibridge.evaluateBoundMs=${evaluateBoundMs}`, ...props,
      '-cp', work, 'JdiDapServer', '--port', String(port), '--debug'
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

/** The latest "since" marker a test read events from: a failure dump starts there. */
let lastMarker = 0;

function eventsSince<T extends DebugProtocol.Event>(client: TcpDapClient, first: number, name: string): T[] {
  if (first > lastMarker) lastMarker = first;
  return client.frames.slice(first).filter(
    (message): message is T => message.type === 'event' && (message as DebugProtocol.Event).event === name
  );
}

type Mode = 'attach' | 'launch';
const MODES: Mode[] = ['attach', 'launch'];

describe('Java method calls for conditions and evaluations: one worker, one bound, declined when unsafe (#1546) @requires-java', () => {
  let work: string;
  let client: TcpDapClient;
  let bridge: ChildProcess | undefined;
  let jvm: ChildProcess | undefined;
  let mode: Mode;
  let targetOut = '';
  let releaseFile: string;

  beforeAll(() => {
    const cache = path.join(ROOT, 'node_modules', '.cache');
    fs.mkdirSync(cache, { recursive: true });
    work = fs.mkdtempSync(path.join(cache, 'java-method-calls-'));
    const sources = Object.entries(SOURCES).map(([name, lines]) => {
      const source = path.join(work, `${name}.java`);
      fs.writeFileSync(source, lines.join('\n') + '\n');
      return source;
    });
    execFileSync('javac', [
      '-g', '-d', work,
      path.join(ROOT, 'packages', 'adapter-java', 'java', 'JdiDapServer.java'), ...sources
    ], { windowsHide: true });
  }, 60_000);

  /** One line per frame, the fields a hold test reads. */
  function describeFrame(message: DebugProtocol.ProtocolMessage): string {
    if (message.type === 'event') {
      const event = message as DebugProtocol.Event;
      const body = (event.body ?? {}) as Record<string, unknown>;
      const fields = ['reason', 'threadId', 'allThreadsStopped', 'description', 'category']
        .filter(key => body[key] !== undefined).map(key => `${key}=${JSON.stringify(body[key])}`);
      if (typeof body.output === 'string') fields.push('output=' + JSON.stringify(body.output.slice(0, 200)));
      return `event ${event.event} ${fields.join(' ')}`;
    }
    if (message.type === 'response') {
      const response = message as DebugProtocol.Response;
      return `response ${response.command} success=${response.success}`
        + (response.message ? ' message=' + JSON.stringify(response.message) : '')
        + (response.command === 'continue' ? ' body=' + JSON.stringify(response.body) : '');
    }
    return message.type;
  }

  /**
   * A failed test prints what a CI log needs to tell a test race from a
   * bridge defect: every frame received since the test's last "since"
   * marker, and the bridge's suspension state (every thread's
   * suspendCount and the owed records).
   */
  async function dumpForFailure(title: string): Promise<void> {
    const frames = client.frames;
    // From a few frames before the marker: an event the test missed because
    // it came before its marker is the first thing to look for.
    const from = Math.max(0, lastMarker - 10, frames.length - 150);
    const lines = frames.slice(from).map((message, i) =>
      `  [${from + i}]${from + i === lastMarker ? ' <marker>' : ''} ${describeFrame(message)}`);
    let state = 'no session';
    if (!client.isClosed) {
      const response = await client.request('jdiSuspensionState', undefined, 3_000).catch((error: unknown) => String(error));
      state = JSON.stringify(response);
    }
    console.error(`[method-calls diagnostics] ${title}\n`
      + `frames ${from}..${frames.length - 1} (marker ${lastMarker}${from > lastMarker ? `, ${from - lastMarker} after it skipped` : ''}):\n`
      + lines.join('\n') + `\njdiSuspensionState: ${state}\nprogram output tail: ${JSON.stringify(programOut().slice(-600))}`);
  }

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && client) await dumpForFailure(task.name).catch(() => undefined);
    lastMarker = 0;
    // A launched target is the bridge's child; the bridge's disconnect ends it.
    if (mode === 'launch' && client && !client.isClosed) {
      await client.request('disconnect', { terminateDebuggee: true }, 5_000).catch(() => undefined);
      // The bridge answers before it ends its target: let it finish, so the
      // target does not outlive a bridge killed right after the answer.
      if (bridge && bridge.exitCode === null) {
        await Promise.race([once(bridge, 'exit'), new Promise(resolve => setTimeout(resolve, 5_000))]);
      }
    }
    client?.close();
    const results = await Promise.allSettled([stopChild(bridge), stopChild(jvm)]);
    bridge = undefined;
    jvm = undefined;
    targetOut = '';
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Child cleanup failed');
  });

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  /** The program's stdout: the child's own pipe when attached, the bridge's output events when launched. */
  function programOut(): string {
    if (mode === 'attach') return targetOut;
    return eventsSince<DebugProtocol.OutputEvent>(client, 0, 'output')
      .filter(event => event.body.category === 'stdout')
      .map(event => event.body.output).join('');
  }

  /** What the bridge said to the client about the hold (console output events). */
  function notices(first = 0): string[] {
    return eventsSince<DebugProtocol.OutputEvent>(client, first, 'output')
      .filter(event => event.body.category === 'console')
      .map(event => event.body.output);
  }

  /**
   * The bridge's notices travel on the DAP socket, the program's output on
   * its own pipe: a notice can arrive after output printed after it was sent.
   */
  async function expectSaid(first: number, pattern: RegExp): Promise<void> {
    await expect.poll(() => notices(first).join(''), { timeout: 5_000, interval: 25 }).toMatch(pattern);
  }

  async function waitForOut(pattern: RegExp, timeout = FINISH_MS): Promise<void> {
    await expect.poll(() => pattern.test(programOut()), { timeout, interval: 50 }).toBe(true);
  }

  function countOf(pattern: RegExp): number {
    return programOut().split(/\r?\n/).filter(line => pattern.test(line)).length;
  }

  /** Start the program under the bridge with thread-policy breakpoints on the given lines; it runs on return. */
  async function run(runMode: Mode, mainClass: string, lines: Spec[], args: string[], evaluateBoundMs = EVALUATE_BOUND_MS,
                     props: string[] = []): Promise<void> {
    mode = runMode;
    client = new TcpDapClient();
    const started = await startBridge(work, evaluateBoundMs, props);
    bridge = started.child;
    await client.connect(started.port);
    expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
    await setBreakpoints(mainClass, lines);
    if (runMode === 'attach') {
      const target = startJvm([
        '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0',
        '-cp', work, mainClass, ...args
      ], JDWP_PORT);
      jvm = target.child;
      const jdwp = await target.ready;
      jvm.stdout!.setEncoding('utf8');
      jvm.stdout!.on('data', (chunk: string) => { targetOut += chunk; });
      expect(await client.request('attach', { host: '127.0.0.1', port: Number(jdwp[1]) })).toMatchObject({ success: true });
      expect(await client.request('configurationDone')).toMatchObject({ success: true });
      expect(await client.request('continue', { threadId: 1 })).toMatchObject({ success: true });
    } else {
      expect(await client.request('launch', {
        mainClass, classpath: work, cwd: work, stopOnEntry: false, args
      })).toMatchObject({ success: true });
      expect(await client.request('configurationDone')).toMatchObject({ success: true });
    }
  }

  /** A line, thread policy; or a breakpoint spelled out. */
  type Spec = number | { line: number; condition?: string; suspendPolicy?: string };

  async function setBreakpoints(mainClass: string, lines: Spec[]): Promise<void> {
    expect(await client.request('setBreakpoints', {
      source: { path: path.join(work, `${mainClass}.java`) },
      breakpoints: lines.map(spec => typeof spec === 'number' ? { line: spec, suspendPolicy: 'thread' } : spec)
    })).toMatchObject({ success: true });
  }

  /** The first `count` stopped events after frame index `first`, once they have arrived. */
  async function stopsAfter(first: number, count = 1): Promise<DebugProtocol.StoppedEvent[]> {
    await expect.poll(() => eventsSince(client, first, 'stopped').length, { timeout: 15_000 }).toBeGreaterThanOrEqual(count);
    return eventsSince<DebugProtocol.StoppedEvent>(client, first, 'stopped');
  }

  async function threadNamed(name: string): Promise<number> {
    let found: number | undefined;
    await expect.poll(async () => {
      const response = await client.request('threads') as DebugProtocol.ThreadsResponse;
      found = response.body.threads.find(t => t.name === name)?.id;
      return found !== undefined;
    }, { timeout: FINISH_MS, interval: 50 }).toBe(true);
    return found!;
  }

  /**
   * The invariant every hold test ends on: no thread is suspended by the
   * debugger except the threads named (a stop that has been reported). Read
   * from every thread's suspendCount through the bridge's --debug probe.
   * Polled: a thread can be suspended for an instant by its own breakpoint
   * event before the bridge lets it run.
   */
  async function expectNoUnreportedSuspension(reported: number[] = []): Promise<void> {
    type State = {
      threads: Array<{ id: number; name: string; suspendCount: number }>;
      owedAll: number; held: number; kept: number; paused: number[]; call: number; callStop: number;
    };
    await expect.poll(async () => {
      const response = await client.request('jdiSuspensionState');
      if (!response.success) return ['probe refused: ' + response.message];
      const state = response.body as State;
      const left = state.threads
        .filter(thread => thread.suspendCount > 0 && !reported.includes(thread.id))
        .map(thread => `${thread.name} (${thread.id}) suspendCount ${thread.suspendCount}`);
      // With no stop reported, the bridge owes nothing either: a record left
      // behind would make a later continue release a suspension it never made.
      if (reported.length === 0) {
        if (state.owedAll !== 0) left.push(`owedAll ${state.owedAll}`);
        if (state.held !== 0) left.push(`held ${state.held}`);
        if (state.kept !== 0) left.push(`kept ${state.kept}`);
        if (state.paused.length > 0) left.push(`paused ${state.paused.join(',')}`);
        if (state.call !== 0) left.push(`call outstanding on ${state.call}`);
        if (state.callStop !== 0) left.push(`callStop ${state.callStop}`);
      }
      return left;
    }, { timeout: 5_000, interval: 100 }).toEqual([]);
  }

  async function topFrame(threadId: number): Promise<DebugProtocol.StackFrame> {
    const stack = await client.request('stackTrace', { threadId }) as DebugProtocol.StackTraceResponse;
    expect(stack, JSON.stringify(stack)).toMatchObject({ success: true });
    return stack.body.stackFrames[0];
  }

  async function localNames(frameId: number): Promise<string[]> {
    const scopes = await client.request('scopes', { frameId }) as DebugProtocol.ScopesResponse;
    expect(scopes, JSON.stringify(scopes)).toMatchObject({ success: true });
    const locals = scopes.body.scopes.find(scope => scope.name === 'Locals')!;
    const vars = await client.request('variables', { variablesReference: locals.variablesReference }) as DebugProtocol.VariablesResponse;
    expect(vars, JSON.stringify(vars)).toMatchObject({ success: true });
    return vars.body.variables.map(variable => variable.name);
  }

  function expectRefused(response: DebugProtocol.Response): void {
    expect.soft(response.success, JSON.stringify(response)).toBe(false);
    expect.soft(response.message ?? '').toMatch(/earlier stop/);
  }

  /** Every counter of a later `tick` line is above the counters of the newest tick seen now. */
  async function expectEveryWorkerRuns(): Promise<void> {
    const ticks = (): number[][] => programOut().split(/\r?\n/)
      .filter(line => /^tick( \d+)+$/.test(line))
      .map(line => line.split(' ').slice(1).map(Number));
    await expect.poll(() => ticks().length, { timeout: FINISH_MS }).toBeGreaterThan(0);
    const seen = ticks().length;
    const base = ticks()[seen - 1];
    await expect.poll(() => {
      const later = ticks().slice(seen);
      return later.some(tick => tick.every((count, i) => count > base[i]));
    }, { timeout: FINISH_MS, interval: 100 }).toBe(true);
  }

  /**
   * Continue every stop reported from frame index `first` on until `done`
   * holds; a breakpoint still set may stop a thread that reached it later.
   */
  async function continueUntil(first: number, done: () => boolean, answeredStops?: number): Promise<void> {
    let answered = answeredStops ?? eventsSince(client, 0, 'stopped').length - eventsSince(client, first, 'stopped').length;
    const deadline = performance.now() + FINISH_MS;
    while (!done()) {
      const stops = eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped');
      if (stops.length > answered) {
        answered = stops.length;
        expect(await client.request('continue', { threadId: stops[stops.length - 1].body.threadId })).toMatchObject({ success: true });
      }
      if (performance.now() > deadline) throw new Error('Not done after ' + FINISH_MS + ' ms; program output:\n' + programOut());
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }


  /** T is reported again at its stop once, as the design's re-report; its stack reads. */
  async function expectReReported(t: number, since: number): Promise<DebugProtocol.StoppedEvent> {
    let found: DebugProtocol.StoppedEvent | undefined;
    await expect.poll(() => {
      found = eventsSince<DebugProtocol.StoppedEvent>(client, since, 'stopped')
        .find(stop => stop.body.threadId === t && /^Back at its stop/.test(String(stop.body.description ?? '')));
      return found !== undefined;
    }, { timeout: FINISH_MS, interval: 25 }).toBe(true);
    expect(eventsSince<DebugProtocol.StoppedEvent>(client, since, 'stopped')
      .filter(stop => stop.body.threadId === t && /^Back at its stop/.test(String(stop.body.description ?? '')))).toHaveLength(1);
    const stack = await client.request('stackTrace', { threadId: t }) as DebugProtocol.StackTraceResponse;
    expect(stack.success && stack.body.stackFrames.length > 0, JSON.stringify(stack)).toBe(true);
    expect((await suspensionState()).threads.find(thread => thread.id === t)?.suspendCount).toBe(1);
    return found!;
  }

  /** The frame id of a thread's top frame. */
  async function frameOf(threadId: number): Promise<number> {
    return (await topFrame(threadId)).id;
  }

  async function evaluate(expression: string, frameId: number, timeout = EVALUATE_BOUND_MS + 8_000): Promise<DebugProtocol.EvaluateResponse> {
    return await client.request('evaluate', { expression, frameId, context: 'repl' }, timeout) as DebugProtocol.EvaluateResponse;
  }

  type SuspensionState = {
    threads: Array<{ id: number; name: string; suspendCount: number }>;
    calls: number; call: number; callStop: number; held: number; kept: number; owedAll: number;
  };
  async function suspensionState(): Promise<SuspensionState> {
    const response = await client.request('jdiSuspensionState');
    expect(response, JSON.stringify(response)).toMatchObject({ success: true });
    return response.body as SuspensionState;
  }

  function tickCount(): number {
    return countOf(/^tick\b/);
  }

  /** Blocker, attached or launched: A held at BPA (thread policy), BPB as given. */
  async function holdA(runMode: Mode, name: string, withB: boolean, bpb?: Spec): Promise<{ a: number; frame: number }> {
    releaseFile = path.join(work, `release-${name}-${runMode}`);
    fs.rmSync(releaseFile, { force: true });
    const specs: Spec[] = [lineOf('Blocker', 'BPA')];
    if (bpb !== undefined) specs.push(bpb);
    await run(runMode, 'Blocker', specs, [releaseFile, withB ? 'b' : 'none']);
    const [stop] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(stop.body).toMatchObject({ reason: 'breakpoint', threadId: a });
    return { a, frame: await frameOf(a) };
  }

  async function finish(): Promise<void> {
    fs.writeFileSync(releaseFile, '');
  }

  for (const runMode of MODES) {
    // (1) The issue's reproduction (#1546 part 1): a method-calling condition
    // on an all-threads line, hit by several threads at once.
    it(`${runMode}: a method-calling condition hit by a pool: every outcome is a reported stop or the program running`, async () => {
      const line = lineOf('Calls', 'BP');
      await run(runMode, 'Calls', [{ line, condition: 'tenant.equals("acme")', suspendPolicy: 'all' }], []);
      let answeredAt = -1;
      let stops = 0;
      let notEvaluated = 0;
      const isStop = (message: DebugProtocol.ProtocolMessage): message is DebugProtocol.StoppedEvent =>
        message.type === 'event' && (message as DebugProtocol.Event).event === 'stopped';
      for (let cycle = 0; cycle < 10; cycle++) {
        lastMarker = answeredAt + 1;
        const ticks = tickCount();
        // Within the condition's bound and a margin, either a stop is
        // reported or the program is seen running.
        let outcome: 'stop' | 'running' | undefined;
        await expect.poll(() => {
          if (client.frames.slice(answeredAt + 1).some(isStop)) outcome = 'stop';
          else if (tickCount() >= ticks + 3) outcome = 'running';
          return outcome;
        }, { timeout: CONDITION_BOUND_MS + 6_000, interval: 20, message: 'neither a reported stop nor the program running' }).toBeDefined();
        if (outcome === 'running') continue;
        const stop = client.frames.slice(answeredAt + 1).filter(isStop).pop()!;
        stops++;
        if (/was not evaluated/.test(String(stop.body.description ?? ''))) notEvaluated++;
        const answer = await client.request('continue', {});
        expect(answer).toMatchObject({ success: true });
        answeredAt = client.frames.indexOf(answer);
      }
      expect(stops).toBeGreaterThan(0);
      console.log(`[method-calls] ${runMode} pool: ${stops} stops, ${notEvaluated} with the condition not evaluated`);
      const cleared = client.frames.length;
      await setBreakpoints('Calls', []);
      let quiet = 0;
      let last = 0;
      await continueUntil(cleared, () => {
        const now = eventsSince(client, cleared, 'stopped').length;
        quiet = now === last ? quiet + 1 : 0;
        last = now;
        // Quiet for longer than a condition's bound: a hit taken just before
        // the clear is reported only when its condition's call gives up.
        return quiet >= (CONDITION_BOUND_MS + 1_500) / 100;
      }, eventsSince(client, 0, 'stopped').length - eventsSince(client, answeredAt + 1, 'stopped').length);
      await expectEveryWorkerRuns();
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);

    // (2) An evaluation's call during which another thread stops every
    // thread: the evaluation answers within its bound, the stop is reported.
    it(`${runMode}: an evaluate whose call is held by another thread's stop answers within its bound, and that stop is reported`, async () => {
      const { a, frame } = await holdA(runMode, 'held-call', true, { line: lineOf('Blocker', 'BPB'), suspendPolicy: 'all' });
      const b = await threadNamed('B');
      const before = client.frames.length;
      const started = performance.now();
      const answer = await evaluate('slow(1500)', frame);
      const took = performance.now() - started;
      expect(answer.success, JSON.stringify(answer)).toBe(false);
      expect(answer.message).toMatch(new RegExp(`did not return within ${EVALUATE_BOUND_MS} ms`));
      expect(answer.message).toMatch(new RegExp(`thread ${a} is held \\(suspended 1 time\\)`));
      expect(took).toBeLessThan(EVALUATE_BOUND_MS + 2_000);
      const [bStop] = await stopsAfter(before);
      expect(bStop.body).toMatchObject({ reason: 'breakpoint', threadId: b, allThreadsStopped: true });
      // Continue: the others run; A stays at its stop until its call returns,
      // and is reported there again; the next continue releases it.
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
      await expectSaid(beforeContinue, new RegExp(`Thread ${a} is inside the method call made for slow\\(1500\\): the other threads were continued`));
      await waitForOut(/^B passed$/m);
      await expectReReported(a, beforeContinue);
      expect(programOut()).not.toMatch(/^A passed$/m);
      // The client continued: ids from before that continue are refused; the re-reported stop's are new.
      expectRefused(await client.request('scopes', { frameId: frame }));
      expect(await localNames(await frameOf(a))).toEqual(expect.arrayContaining(['who', 'mark']));
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
      await finish();
    }, TEST_TIMEOUT_MS);

    it(`${runMode}: an evaluate whose call runs while another thread stops at a thread-policy line answers its value; that stop is reported after`, async () => {
      const { a, frame } = await holdA(runMode, 'kept-during-call', true, lineOf('Blocker', 'BPB'));
      const b = await threadNamed('B');
      const answer = await evaluate('slow(1500)', frame);
      expect(answer, JSON.stringify(answer)).toMatchObject({ success: true, body: { result: '7' } });
      const before = client.frames.length;
      expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
      const [bStop] = await stopsAfter(before);
      expect(bStop.body).toMatchObject({ threadId: b });
      expect(await client.request('continue', { threadId: b })).toMatchObject({ success: true });
      await waitForOut(/^B passed$/m);
      await expectNoUnreportedSuspension();
      await finish();
    }, TEST_TIMEOUT_MS);

    // (3) The design review's required case: A's evaluation is blocked
    // inside the target; B hits an all-threads line whose condition only
    // reads a field, and is true. B's stop is reported, as main reports it.
    it(`${runMode}: while an evaluate's call never returns, another thread's field-only condition on an all-threads line stops it`, async () => {
      const { a, frame } = await holdA(runMode, 'field-cond', true, { line: lineOf('Blocker', 'BPB'), condition: 'flag == 1', suspendPolicy: 'all' });
      const b = await threadNamed('B');
      const before = client.frames.length;
      const answer = await evaluate('spin()', frame);
      expect(answer.success, JSON.stringify(answer)).toBe(false);
      expect(answer.message).toMatch(new RegExp(`did not return within ${EVALUATE_BOUND_MS} ms`));
      const [bStop] = await stopsAfter(before);
      expect(bStop.body).toMatchObject({ reason: 'breakpoint', threadId: b, allThreadsStopped: true });
      expect(bStop.body.description ?? '').not.toMatch(/not evaluated/);
      // One call at a time: a second one is declined at once, and says why.
      const second = await evaluate('other(5)', await frameOf(b));
      expect(second.success, JSON.stringify(second)).toBe(false);
      expect(second.message).toMatch(new RegExp(`an earlier method call \\(spin\\(\\) on thread ${a}\\) has not returned`));
      // A read needs no call: it still answers.
      expect(await evaluate('flag', await frameOf(b))).toMatchObject({ success: true, body: { result: '1' } });
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^B passed$/m);
      await finish();
      await expectReReported(a, beforeContinue);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);

    // (4) A call that never returns: the bound fires and says so; pause,
    // continue and disconnect still answer; the state stays consistent.
    it(`${runMode}: an evaluate whose method never returns answers at its bound; pause and continue answer; when it returns, its thread runs on`, async () => {
      const { a, frame } = await holdA(runMode, 'never', false);
      const answer = await evaluate('spin()', frame);
      expect(answer.success, JSON.stringify(answer)).toBe(false);
      expect(answer.message).toMatch(new RegExp(`did not return within ${EVALUATE_BOUND_MS} ms; thread ${a} is still running the call`));
      let state = await suspensionState();
      expect(state.call).toBe(a);
      const beforePause = client.frames.length;
      expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
      await stopsAfter(beforePause);
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await expectEveryTick();
      state = await suspensionState();
      expect(state.threads.find(thread => thread.id === a)?.suspendCount).toBe(0);
      expect(state.callStop).toBe(a);
      await finish();
      await expectReReported(a, beforeContinue);
      expect(programOut()).not.toMatch(/^A passed$/m);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  /**
   * Every stopped event on A is a stop A is really at: its stack reads and
   * its top frame is the line it was reported at. A stop reported while A
   * runs (a resume released it after the report) fails here.
   */
  async function expectAtReportedStop(a: number, line: number): Promise<void> {
    const stack = await client.request('stackTrace', { threadId: a }) as DebugProtocol.StackTraceResponse;
    expect(stack.success && stack.body.stackFrames.length > 0, JSON.stringify(stack)).toBe(true);
    expect(stack.body.stackFrames[0]?.line, JSON.stringify(stack.body.stackFrames[0])).toBe(line);
    const state = await suspensionState();
    expect(state.threads.find(thread => thread.id === a)?.suspendCount, JSON.stringify(state)).toBe(1);
  }

  // Review F1, way 1: test 2's parameters plus a line breakpoint A reaches
  // right after its stop. The continue after the bound must not run A past it.
  for (const runMode of MODES) {
    it(`${runMode}: after an evaluate held by another thread's stop, a continue does not run its thread past the next breakpoint`, async () => {
      const { a, frame } = await holdA(runMode, 'f1-next', true, { line: lineOf('Blocker', 'BPB'), suspendPolicy: 'all' });
      await setBreakpoints('Blocker', [lineOf('Blocker', 'BPA'), { line: lineOf('Blocker', 'BPB'), suspendPolicy: 'all' }, lineOf('Blocker', 'BPN')]);
      const before = client.frames.length;
      const answer = await evaluate('slow(1500)', frame);
      expect(answer.success, JSON.stringify(answer)).toBe(false);
      await stopsAfter(before);
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      // A is reported where it is: at BPA again (its stop survived the
      // call), or at BPN; never reported and running.
      const deadline = performance.now() + FINISH_MS;
      let checked = 0;
      while (!/^A passed$/m.test(programOut()) && performance.now() < deadline) {
        const aStops = eventsSince<DebugProtocol.StoppedEvent>(client, beforeContinue, 'stopped').filter(stop => stop.body.threadId === a);
        if (aStops.length > checked) {
          checked = aStops.length;
          const top = await topFrame(a).catch(() => undefined);
          expect(top, 'A was reported stopped but has no frames: it is running').toBeDefined();
          expect([lineOf('Blocker', 'BPA'), lineOf('Blocker', 'BPN')]).toContain(top!.line);
          await expectAtReportedStop(a, top!.line);
          expect(await client.request('continue', {})).toMatchObject({ success: true });
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      // A passed BPN only after being reported there.
      const reportedAtNext = eventsSince<DebugProtocol.StoppedEvent>(client, beforeContinue, 'stopped').filter(stop => stop.body.threadId === a).length;
      expect(reportedAtNext, 'A ran past BPN without a reported stop there').toBeGreaterThan(0);
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
      await finish();
    }, TEST_TIMEOUT_MS);
  }

  // ---- The accepted design (rounds 1 and 2): Cast fixture ----

  let castDir = '';
  function go(name: string): void {
    fs.writeFileSync(path.join(castDir, name), '');
  }

  /** Cast, attached or launched: A stops at BPA (thread policy unless given). */
  async function castHoldA(runMode: Mode, name: string, specs: Spec[], props: string[] = []): Promise<{ a: number; frame: number }> {
    castDir = path.join(work, `cast-${name}-${runMode}`);
    fs.rmSync(castDir, { recursive: true, force: true });
    fs.mkdirSync(castDir);
    releaseFile = path.join(castDir, 'release');
    await run(runMode, 'Cast', specs, [castDir], EVALUATE_BOUND_MS, props);
    const [stop] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(stop.body).toMatchObject({ reason: 'breakpoint', threadId: a });
    return { a, frame: await frameOf(a) };
  }

  /** Start an evaluate, and say when its answer is back (the request is answered asynchronously). */
  function evaluateLater(expression: string, frameId: number): Promise<DebugProtocol.EvaluateResponse> {
    return client.request('evaluate', { expression, frameId, context: 'repl' }, EVALUATE_BOUND_MS + 8_000) as Promise<DebugProtocol.EvaluateResponse>;
  }

  async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
    const started = performance.now();
    const value = await work();
    return { value, ms: performance.now() - started };
  }

  const BPA = lineOf('Cast', 'BPA');
  const BPN = lineOf('Cast', 'BPN');
  const BPB = lineOf('Cast', 'BPB');
  const BPS = lineOf('Cast', 'BPS');
  const BPW = lineOf('Cast', 'BPW');
  const BPI = lineOf('Cast', 'BPI');
  // Answer limit while a call is out (F3). Measured: see the report.
  const ANSWER_MS = 500;

  for (const runMode of MODES) {
    // F1 in ordering ii, forced by the knob: the call returns at 100 ms, the
    // worker processes it at 1.6 s; B stops every thread at 200 ms (after
    // the return), and the continue lands before the processing.
    it(`${runMode}: F1 ordering ii: a continue between a call's return and its processing leaves its thread at its stop, re-reported once, and the next breakpoint is reached only after a second continue`, async () => {
      const { a, frame } = await castHoldA(runMode, 'f1-ii', [BPA, { line: BPB, suspendPolicy: 'all' }, BPN], ['-Djdibridge.callProcessDelayMs=1500']);
      go('go-b');
      const b = await threadNamed('B');
      const before = client.frames.length;
      const answered = evaluateLater('slow(100)', frame);
      const [bStop] = await stopsAfter(before);
      expect(bStop.body).toMatchObject({ threadId: b, allThreadsStopped: true });
      expect((await suspensionState()).call).toBe(a);
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
      expect(await answered).toMatchObject({ success: true, body: { result: '7' } });
      await waitForOut(/^B passed$/m);
      await expectReReported(a, beforeContinue);
      expect(programOut()).not.toMatch(/^A passed$/m);
      const beforeNext = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      const [atNext] = await stopsAfter(beforeNext);
      expect(atNext.body).toMatchObject({ threadId: a });
      await expectAtReportedStop(a, BPN);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);

    // F2: a breakpoint hit by A inside its own call is let run and said.
    for (const policy of ['thread', 'all']) {
      it(`${runMode}: F2: a ${policy}-policy breakpoint hit inside the evaluate's own call is let run and said, never reported or held`, async () => {
        const { a, frame } = await castHoldA(runMode, `f2-${policy}`, [BPA, { line: BPI, suspendPolicy: policy }]);
        const before = client.frames.length;
        expect(await evaluate('nested()', frame)).toMatchObject({ success: true, body: { result: '4' } });
        expect(eventsSince(client, before, 'stopped')).toHaveLength(0);
        await expectSaid(before, new RegExp(`Thread ${a} reached a breakpoint at Cast:${BPI} inside the method call made for nested\\(\\); it was let run`));
        const state = await suspensionState();
        expect(state.held).toBe(a);
        expect(state.threads.find(thread => thread.id === a)?.suspendCount).toBe(1);
        expect(await client.request('continue', {})).toMatchObject({ success: true });
        await waitForOut(/^A passed$/m);
        await expectNoUnreportedSuspension();
      }, TEST_TIMEOUT_MS);
    }

    // F3: pause, continue and disconnect answer while a call is out.
    it(`${runMode}: F3: pause, continue and disconnect sent while a call is out each answer within ${ANSWER_MS} ms`, async () => {
      const { a, frame } = await castHoldA(runMode, 'f3', [BPA]);
      const answered = evaluateLater('spin()', frame);
      await new Promise(resolve => setTimeout(resolve, 300));
      const pause = await timed(() => client.request('pause', { threadId: 0 }));
      const cont = await timed(() => client.request('continue', {}));
      const disc = await timed(() => client.request('disconnect', { terminateDebuggee: runMode === 'launch' }));
      console.log(`[method-calls] ${runMode} F3: pause ${Math.round(pause.ms)} ms, continue ${Math.round(cont.ms)} ms, disconnect ${Math.round(disc.ms)} ms`);
      expect(pause.value).toMatchObject({ success: true });
      expect(cont.value).toMatchObject({ success: true });
      expect(disc.value).toMatchObject({ success: true });
      expect(pause.ms).toBeLessThan(ANSWER_MS);
      expect(cont.ms).toBeLessThan(ANSWER_MS);
      expect(disc.ms).toBeLessThan(ANSWER_MS);
      // The pending evaluate is answered too: the session ended during it.
      expect(await answered).toMatchObject({ success: false, message: 'Not evaluated: the session ended during the call.' });
      void a;
      if (runMode === 'attach') {
        go('release');
        await waitForOut(/^A passed$/m);
        expect(jvm!.exitCode).toBeNull();
      }
    }, TEST_TIMEOUT_MS);

    // F4, F5, R3: evaluate, step and reads on A while its call is out.
    it(`${runMode}: F4/F5/R3: evaluate, step and frame reads on a thread whose call is out are declined at once and say why; threads lists it`, async () => {
      const { a, frame } = await castHoldA(runMode, 'f45', [BPA, BPN]);
      const scopes = await client.request('scopes', { frameId: frame }) as DebugProtocol.ScopesResponse;
      const locals = scopes.body.scopes[0].variablesReference;
      const answered = evaluateLater('spin()', frame);
      await new Promise(resolve => setTimeout(resolve, 300));
      const second = await timed(() => evaluate('who', frame));
      expect(second.ms).toBeLessThan(ANSWER_MS);
      expect(second.value.success).toBe(false);
      expect(second.value.message).toMatch(new RegExp(`^Not evaluated: thread ${a} is inside the method call made for spin\\(\\) \\(out \\d+ ms\\); nothing on it can be read or called until that call returns\\.$`));
      const beforeStep = client.frames.length;
      const step = await timed(() => client.request('next', { threadId: a }));
      expect(step.ms).toBeLessThan(ANSWER_MS);
      expect(step.value.success).toBe(false);
      expect(step.value.message).toMatch(new RegExp(`^Not stepped: thread ${a} is inside the method call made for spin\\(\\)`));
      for (const [command, args] of [['stackTrace', { threadId: a }], ['scopes', { frameId: frame }], ['variables', { variablesReference: locals }]] as const) {
        const read = await client.request(command, args);
        expect(read.success, `${command}: ${JSON.stringify(read)}`).toBe(false);
        expect(read.message ?? '').toMatch(new RegExp(`hread ${a} is inside the method call made for spin\\(\\)`));
      }
      const threads = (await client.request('threads') as DebugProtocol.ThreadsResponse).body.threads;
      expect(threads.map(thread => thread.id)).toContain(a);
      go('release');
      expect(await answered).toMatchObject({ success: true, body: { result: '42' } });
      // The step was not armed: A goes on to BPN on a continue, with no step stop.
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      const [atNext] = await stopsAfter(beforeStep);
      expect(atNext.body).toMatchObject({ reason: 'breakpoint', threadId: a });
      await expectAtReportedStop(a, BPN);
      expect(eventsSince<DebugProtocol.StoppedEvent>(client, beforeStep, 'stopped').filter(stop => stop.body.reason === 'step')).toHaveLength(0);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // R1 (a), (b), (c): after a continue with A's call out, other threads'
  // hits are ordinary reported stops; then the call returns (A re-reported
  // once) or never does (then a detach leaves the target alive).
  const R1_CASES = [
    { name: 'a', role: 'U1', line: BPA, spec: BPA as Spec, all: false, what: 'the same line' },
    { name: 'b', role: 'U2', line: BPS, spec: BPS as Spec, all: false, what: 'a different thread-policy line' },
    { name: 'c', role: 'U3', line: BPB, spec: { line: BPB, suspendPolicy: 'all' } as Spec, all: true, what: 'an all-threads line' }
  ];
  for (const r1 of R1_CASES) {
    for (const returns of [true, false]) {
      it(`attach: R1 (${r1.name}): after a continue with a call out, another thread at ${r1.what} is an ordinary reported stop; the call ${returns ? 'returns and its thread is re-reported once' : 'never returns, and a detach leaves the target alive'}`, async () => {
        const specs: Spec[] = [BPA];
        if (r1.spec !== BPA) specs.push(r1.spec);
        const { a, frame } = await castHoldA('attach', `r1-${r1.name}-${returns}`, specs);
        const answered = evaluateLater('spin()', frame);
        await new Promise(resolve => setTimeout(resolve, 300));
        const beforeContinue = client.frames.length;
        expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
        expect((await suspensionState()).callStop).toBe(a);
        go(`go-${r1.role}`);
        const u = await threadNamed(r1.role);
        const [uStop] = await stopsAfter(beforeContinue);
        expect(uStop.body).toMatchObject({ reason: 'breakpoint', threadId: u, allThreadsStopped: r1.all });
        expect(uStop.body.description).toBeUndefined();
        await expectAtReportedStop(u, r1.line);
        if (returns) {
          go('release');
          if (r1.all) {
            // A is held by U's stop of every thread too: its call returns
            // only after U is continued (its bound may pass meanwhile).
            const beforeU = client.frames.length;
            expect(await client.request('continue', {})).toMatchObject({ success: true });
            await waitForOut(new RegExp(`^${r1.role} passed$`, 'm'));
            const answer = await answered;
            expect(answer.success || /did not return within/.test(answer.message ?? ''), JSON.stringify(answer)).toBe(true);
            await expectReReported(a, beforeU);
          } else {
            expect(await answered).toMatchObject({ success: true, body: { result: '42' } });
            await expectReReported(a, beforeContinue);
            // Nothing else was owed at the continue: A's ids still end with it.
            expectRefused(await client.request('scopes', { frameId: frame }));
            const state = await suspensionState();
            expect(state.held).toBe(u);
            expect(state.callStop).toBe(a);
            expect(await client.request('continue', {})).toMatchObject({ success: true });
            await waitForOut(new RegExp(`^${r1.role} passed$`, 'm'));
          }
          if (!/^A passed$/m.test(programOut())) {
            expect(await client.request('continue', {})).toMatchObject({ success: true });
          }
          await waitForOut(/^A passed$/m);
          await expectNoUnreportedSuspension();
        } else {
          expect(await client.request('continue', {})).toMatchObject({ success: true });
          await waitForOut(new RegExp(`^${r1.role} passed$`, 'm'));
          const state = await suspensionState();
          expect(state.call).toBe(a);
          expect(state.threads.find(thread => thread.id === a)?.suspendCount).toBe(0);
          expect(eventsSince<DebugProtocol.StoppedEvent>(client, beforeContinue, 'stopped').filter(stop => stop.body.threadId === a)).toHaveLength(0);
          expect(await client.request('disconnect', { terminateDebuggee: false })).toMatchObject({ success: true });
          expect(await answered).toMatchObject({ success: false });
              await expectEveryTick();
          go('release');
          await waitForOut(/^A passed$/m);
          expect(jvm!.exitCode).toBeNull();
        }
      }, TEST_TIMEOUT_MS);
    }
  }

  // R2 / case B: A at its own all-threads stop; a continue during the call
  // lets the others run (threads started later too); A is re-reported with
  // allThreadsStopped false; the next continue releases A by its own
  // record: a kept stop held meanwhile is promoted, not released.
  it('attach: R2: a continue of a call\'s own all-threads stop lets the others and new threads run; its thread is re-reported alone, and the next continue does not release a kept stop', async () => {
    const { a, frame } = await castHoldA('attach', 'r2', [{ line: BPA, suspendPolicy: 'all' }, BPS, BPW]);
    const answered = evaluateLater('spin()', frame);
    await new Promise(resolve => setTimeout(resolve, 300));
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
    go('go-spawn');
    await waitForOut(/^spawn 2 ran$/m);
    let state = await suspensionState();
    expect(state.owedAll).toBe(0);
    expect(state.callStop).toBe(a);
    // V is held at a thread-policy stop, W is kept behind it.
    go('go-V');
    const v = await threadNamed('V');
    const [vStop] = await stopsAfter(beforeContinue);
    expect(vStop.body).toMatchObject({ threadId: v });
    go('go-W');
    const w = await threadNamed('W');
    await expect.poll(async () => (await suspensionState()).kept, { timeout: FINISH_MS }).toBe(w);
    go('release');
    expect(await answered).toMatchObject({ success: true, body: { result: '42' } });
    const reReport = await expectReReported(a, beforeContinue);
    expect(reReport.body.allThreadsStopped).toBe(false);
    const beforeNext = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
    await waitForOut(/^A passed$/m);
    await waitForOut(/^V passed$/m);
    // The kept W is promoted, not released: reported, and still at BPW.
    const [wStop] = await stopsAfter(beforeNext);
    expect(wStop.body).toMatchObject({ threadId: w });
    await expectAtReportedStop(w, BPW);
    expect(programOut()).not.toMatch(/^W passed$/m);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^W passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // R2 in ordering ii, forced by the knob: the call has returned (A back at
  // its own all-threads suspension) but is not processed when the continue
  // comes. Only the compensation keeps A at its stop then.
  for (const runMode of MODES) {
    it(`${runMode}: R2 ordering ii: a continue of a call's own all-threads stop after the call returned, before it is processed, leaves its thread at its stop`, async () => {
      const { a, frame } = await castHoldA(runMode, 'r2-ii', [{ line: BPA, suspendPolicy: 'all' }, BPN], ['-Djdibridge.callProcessDelayMs=1500']);
      // yes() returns at once and takes no lock a suspended thread could hold.
      const answered = evaluateLater('yes()', frame);
      await new Promise(resolve => setTimeout(resolve, 400));
      expect((await suspensionState()).call).toBe(a);
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
      await expectEveryTick();
      expect(programOut()).not.toMatch(/^A passed$/m);
      expect(await answered).toMatchObject({ success: true, body: { result: 'true' } });
      const reReport = await expectReReported(a, beforeContinue);
      expect(reReport.body.allThreadsStopped).toBe(false);
      await expectAtReportedStop(a, BPA);
      const beforeNext = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      const [atNext] = await stopsAfter(beforeNext);
      expect(atNext.body).toMatchObject({ threadId: a });
      await expectAtReportedStop(a, BPN);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // R3: a condition's stop reported while its call is out, and the call
  // returns before any continue: the thread is reported again at the
  // breakpoint, now with a readable stack.
  for (const policy of ['all', 'thread']) {
    it(`attach: R3: a ${policy}-policy condition stop reported mid-call is reported again, readable, when the call returns before any continue`, async () => {
      castDir = path.join(work, `cast-r3-${policy}`);
      fs.rmSync(castDir, { recursive: true, force: true });
      fs.mkdirSync(castDir);
      releaseFile = path.join(castDir, 'release');
      // U2 reaches BPS once the program has settled; its condition's call
      // takes 3 s and needs no lock, so it returns with nothing continued.
      await run('attach', 'Cast', [{ line: BPS, condition: 'busyMs(3000) == 3000', suspendPolicy: policy }], [castDir]);
      await expectEveryTick();
      go('go-U2');
      const [stop] = await stopsAfter(0);
      const a = await threadNamed('U2');
      expect(stop.body).toMatchObject({ threadId: a, allThreadsStopped: policy === 'all' });
      expect(stop.body.description).toMatch(/Thread \d+ is inside that call, not at the breakpoint/);
      expect((await client.request('stackTrace', { threadId: a })).success).toBe(false);
      const before = client.frames.length;
      let again: DebugProtocol.StoppedEvent | undefined;
      await expect.poll(() => {
        again = eventsSince<DebugProtocol.StoppedEvent>(client, before, 'stopped').find(s => s.body.threadId === a);
        return again !== undefined;
      }, { timeout: FINISH_MS }).toBe(true);
      expect(again!.body.description).toMatch(/^Back at its stop: the method call made for the condition busyMs\(3000\) == 3000 returned after \d+ ms; the stack can be read now\.$/);
      expect(again!.body.allThreadsStopped).toBe(policy === 'all');
      await expectAtReportedStop(a, BPS);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^U2 passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // M10: a DECLINED condition (busy worker) stops; it is never passed.
  it('attach: M10: a method-calling condition declined while another call is out stops its thread and says why', async () => {
    const { a, frame } = await castHoldA('attach', 'm10', [BPA, { line: BPB, condition: 'yes()', suspendPolicy: 'all' }]);
    const answered = evaluateLater('spin()', frame);
    await new Promise(resolve => setTimeout(resolve, 300));
    const before = client.frames.length;
    go('go-b');
    const b = await threadNamed('B');
    const [bStop] = await stopsAfter(before);
    expect(bStop.body).toMatchObject({ threadId: b, allThreadsStopped: true });
    expect(bStop.body.description).toMatch(new RegExp(`^Condition yes\\(\\) was not evaluated: an earlier method call \\(spin\\(\\) on thread ${a}\\) has not returned`));
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^B passed$/m);
    go('release');
    expect(await answered).toMatchObject({ success: true, body: { result: '42' } });
    await expectReReported(a, beforeContinue);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // M15: a class prepared during the call (a pending breakpoint's class)
  // does not retire the calling thread's ids: its Locals read after it.
  it('attach: M15: a class loaded during a call leaves the calling thread\'s ids readable', async () => {
    const { frame } = await castHoldA('attach', 'm15', [BPA]);
    expect(await client.request('setBreakpoints', {
      source: { path: path.join(work, 'LateOne.java') }, breakpoints: [{ line: lineOf('LateOne', 'BPL') }]
    })).toMatchObject({ success: true });
    const scopes = await client.request('scopes', { frameId: frame }) as DebugProtocol.ScopesResponse;
    const locals = scopes.body.scopes[0].variablesReference;
    expect(await evaluate('loadLate()', frame)).toMatchObject({ success: true, body: { result: '3' } });
    const vars = await client.request('variables', { variablesReference: locals }) as DebugProtocol.VariablesResponse;
    expect(vars, JSON.stringify(vars)).toMatchObject({ success: true });
    expect(vars.body.variables.map(variable => variable.name)).toEqual(expect.arrayContaining(['who', 'mark']));
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  /**
   * Review F1, way 2: 20 cycles of A at its thread-policy stop BPL, an
   * evaluate during which B stops every thread, and a continue. Each cycle:
   * A is reported at iteration i and is really there; the continue during
   * the call leaves A at its stop, re-reported once; the next continue moves
   * A to iteration i + 1. Never a skipped iteration, never a stop reported
   * on a running thread.
   */
  async function loop20(boundMs: number, props: string[], expression: (i: number) => string): Promise<void> {
    const bpl = lineOf('Loop20', 'BPL');
    await run('attach', 'Loop20', [bpl, { line: lineOf('Loop20', 'BPO'), suspendPolicy: 'all' }], [], boundMs, props);
    const a = await threadNamed('A');
    let since = 0;
    for (let cycle = 0; cycle < 20; cycle++) {
      lastMarker = since;
      await expect.poll(() => eventsSince<DebugProtocol.StoppedEvent>(client, since, 'stopped').some(stop => stop.body.threadId === a),
        { timeout: FINISH_MS, interval: 10 }).toBe(true);
      const top = await topFrame(a);
      expect(top.line).toBe(bpl);
      await expectAtReportedStop(a, bpl);
      const i = Number((await evaluate('i', top.id)).body?.result);
      expect(i, `cycle ${cycle}`).toBe(cycle);
      const before = client.frames.length;
      const answered = evaluateLater(expression(i), top.id);
      await stopsAfter(before); // B's stop of every thread, during or just after the call
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await answered;
      // A's call was out at the continue: A stays at its stop and is re-reported.
      await expectReReported(a, beforeContinue);
      since = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
    }
    await setBreakpoints('Loop20', []);
    await continueUntil(since, () => /^A_ITER 24$/m.test(programOut()));
    await expectNoUnreportedSuspension();
  }

  it('attach: F1 loop, ordering i: 20 cycles of an evaluate held by another thread\'s stop past its bound, then a continue', async () => {
    await loop20(500, [], i => `slow(250, ${i})`);
  }, TEST_TIMEOUT_MS);

  it('attach: F1 loop, ordering ii: 20 cycles of an evaluate whose return is processed after another thread\'s stop and a continue', async () => {
    await loop20(1_500, ['-Djdibridge.callProcessDelayMs=400'], i => `slow(50, ${i})`);
  }, TEST_TIMEOUT_MS);

  /** The heartbeat advances. */
  async function expectEveryTick(): Promise<void> {
    const ticks = tickCount();
    await expect.poll(() => tickCount(), { timeout: FINISH_MS, interval: 50 }).toBeGreaterThan(ticks + 2);
  }

  it('attach: a disconnect while a call has not returned answers, and the detached program runs on once the call returns', async () => {
    const { frame } = await holdA('attach', 'detach', false);
    const answer = await evaluate('spin()', frame);
    expect(answer.success, JSON.stringify(answer)).toBe(false);
    expect(await client.request('disconnect', { terminateDebuggee: false })).toMatchObject({ success: true });
    await finish();
    await waitForOut(/^A passed$/m);
    await expectEveryTick();
    expect(jvm!.exitCode).toBeNull();
  }, TEST_TIMEOUT_MS);

  it('attach: an evaluate with a call on a thread a pause also holds is declined at once, and says why', async () => {
    const { a, frame } = await holdA('attach', 'count2', false);
    const before = client.frames.length;
    expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
    await stopsAfter(before);
    const started = performance.now();
    const answer = await evaluate('slow(1)', frame);
    expect(performance.now() - started).toBeLessThan(EVALUATE_BOUND_MS);
    expect(answer.success, JSON.stringify(answer)).toBe(false);
    expect(answer.message).toMatch(new RegExp(`thread ${a} is suspended 2 times`));
    // A read still answers.
    expect(await evaluate('who', frame)).toMatchObject({ success: true, body: { result: '"alpha"' } });
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
    await finish();
  }, TEST_TIMEOUT_MS);

  it('attach: an evaluate with a call on a thread held only by a pause is declined, and says why', async () => {
    releaseFile = path.join(work, 'release-pause-only');
    fs.rmSync(releaseFile, { force: true });
    await run('attach', 'Blocker', [], [releaseFile, 'none']);
    await expectEveryTick();
    const before = client.frames.length;
    expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
    await stopsAfter(before);
    const main = await threadNamed('main');
    const stack = await client.request('stackTrace', { threadId: main }) as DebugProtocol.StackTraceResponse;
    const own = stack.body.stackFrames.find(f => f.name.startsWith('Blocker.main'))!;
    const answer = await evaluate('slow(1)', own.id);
    expect(answer.success, JSON.stringify(answer)).toBe(false);
    expect(answer.message).toMatch(new RegExp(`thread ${main} was not stopped by an event of its own`));
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await expectNoUnreportedSuspension();
    await finish();
  }, TEST_TIMEOUT_MS);

  // (5) A condition that only reads needs no call: the worker's call count
  // (a --debug probe) stays 0; a method-calling condition makes one call.
  it('attach: a read-only condition or expression makes no method call; a method-calling one, or a string join with an object, makes one', async () => {
    await run('attach', 'Reads', [
      { line: lineOf('Reads', 'BP1'), condition: 'n == 28 && boxed == 28' },
      { line: lineOf('Reads', 'BP2'), condition: 's.length() == 4' }
    ], []);
    const [first] = await stopsAfter(0);
    const top = await topFrame(first.body.threadId!);
    expect(top.line).toBe(lineOf('Reads', 'BP1'));
    expect((await suspensionState()).calls).toBe(0);
    // A read evaluates with no call; joining an object to a string calls its
    // toString, and that call is made on the call worker too.
    expect(await evaluate('n + 1', top.id)).toMatchObject({ success: true, body: { result: '29' } });
    expect((await suspensionState()).calls).toBe(0);
    expect(await evaluate('"v=" + boxed', top.id)).toMatchObject({ success: true, body: { result: '"v=28"' } });
    expect((await suspensionState()).calls).toBe(1);
    const before = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    const [second] = await stopsAfter(before);
    expect((await topFrame(second.body.threadId!)).line).toBe(lineOf('Reads', 'BP2'));
    expect((await suspensionState()).calls).toBe(2);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // (6) Step A's ids around a call: they read after a successful call (it is
  // not a resume of the stop), and are refused once the thread ran.
  it('attach: the stop\'s frame and variable ids read after a successful call and are refused after a continue', async () => {
    const { a, frame } = await holdA('attach', 'ids', false);
    const scopes = await client.request('scopes', { frameId: frame }) as DebugProtocol.ScopesResponse;
    const locals = scopes.body.scopes.find(scope => scope.name === 'Locals')!.variablesReference;
    expect(await evaluate('slow(1) + who.length()', frame)).toMatchObject({ success: true, body: { result: '12' } });
    expect(await client.request('scopes', { frameId: frame })).toMatchObject({ success: true });
    expect(await client.request('variables', { variablesReference: locals })).toMatchObject({ success: true });
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    expectRefused(await client.request('scopes', { frameId: frame }));
    expectRefused(await client.request('variables', { variablesReference: locals }));
    await expectNoUnreportedSuspension();
    await finish();
  }, TEST_TIMEOUT_MS);

  // A condition whose call never returns, on an all-threads line: the
  // program stops and the stop says the condition was not evaluated.
  for (const runMode of MODES) {
    it(`${runMode}: a condition whose call does not return in its bound stops the program and says it was not evaluated`, async () => {
      releaseFile = path.join(work, `release-cond-${runMode}`);
      fs.rmSync(releaseFile, { force: true });
      await run(runMode, 'Blocker', [{ line: lineOf('Blocker', 'BPA'), condition: 'spin() == 42', suspendPolicy: 'all' }], [releaseFile, 'none']);
      const started = performance.now();
      const [stop] = await stopsAfter(0);
      const a = await threadNamed('A');
      expect(stop.body).toMatchObject({ reason: 'breakpoint', threadId: a, allThreadsStopped: true });
      expect(stop.body.description).toMatch(new RegExp(`Condition spin\\(\\) == 42 was not evaluated: its method call did not return within ${CONDITION_BOUND_MS} ms\\. `
        + `Thread ${a} is inside that call, not at the breakpoint \\(Blocker:${lineOf('Blocker', 'BPA')}\\): its stack cannot be read until the call returns`));
      expect(performance.now() - started).toBeLessThan(CONDITION_BOUND_MS + 8_000);
      // R3: reads on A answer that it is inside the call; threads lists it.
      const stack = await client.request('stackTrace', { threadId: a });
      expect(stack.success, JSON.stringify(stack)).toBe(false);
      expect(stack.message).toMatch(new RegExp(`Thread ${a} is inside the method call made for the condition spin\\(\\) == 42`));
      const threads = (await client.request('threads') as DebugProtocol.ThreadsResponse).body.threads;
      expect(threads.map(thread => thread.id)).toContain(a);
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await finish();
      await expectReReported(a, beforeContinue);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }
});
