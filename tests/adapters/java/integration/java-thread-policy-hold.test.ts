/**
 * A breakpoint with suspendPolicy "thread" in a pool (issue #1549). The
 * bridge reports one stop and holds only that thread. Other threads that
 * reach the same breakpoint while it is held run on and are counted as
 * observed arrivals; one hit of a different breakpoint is kept and reported
 * after the held stop is continued, and a later one is let run with its
 * disposition said. Every continue, step and disconnect leaves no thread held
 * for a stop that is over, so no worker stays parked.
 *
 * Each case runs on an attached target and on a launched one.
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
const WORKERS = 6;

/** Fixture sources; a `// BP` marker names a line. Each waits for a release file before it exits. */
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
  Pool: [
    'import java.io.File;',
    'public class Pool {',
    '    static volatile boolean zeroNear = false;',
    '    static volatile boolean zeroDone = false;',
    '    static int work(int id) {',
    '        if (id == 0) zeroNear = true;',
    '        int seen = id * 10;',
    '        return seen + 1; // BP',
    '    }',
    '    static void waitZero() {',
    '        try {',
    '            while (!zeroNear) Thread.sleep(2);',
    '            Thread.sleep(300);',
    '        } catch (InterruptedException e) { throw new RuntimeException(e); }',
    '    }',
    '    static void waitZeroDone() {',
    '        try {',
    '            while (!zeroDone) Thread.sleep(2);',
    '        } catch (InterruptedException e) { throw new RuntimeException(e); }',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        int n = Integer.parseInt(args[0]);',
    '        boolean gated = args.length > 2 && args[2].equals("gated");',
    '        boolean after = args.length > 2 && args[2].equals("after");',
    '        Thread[] workers = new Thread[n];',
    '        for (int i = 0; i < n; i++) {',
    '            final int id = i;',
    '            workers[i] = new Thread(() -> {',
    '                if (gated && id > 0) waitZero();',
    '                if (after && id > 0) waitZeroDone();',
    '                work(id);',
    '                if (id == 0) zeroDone = true;',
    '                System.out.println("passed " + id);',
    '            }, "worker-" + i);',
    '        }',
    '        for (Thread t : workers) t.start();',
    '        for (Thread t : workers) t.join();',
    '        System.out.println("pool done");',
    '        File release = new File(args[1]);',
    '        while (!release.exists()) Thread.sleep(20);',
    '    }',
    '}'
  ],
  TwoBps: [
    'import java.io.File;',
    'public class TwoBps {',
    '    static volatile boolean aNear = false;',
    '    static volatile boolean bNear = false;',
    '    static int first(int k) {',
    '        aNear = true;',
    '        return k + 1; // BP1',
    '    }',
    '    static int second(int k) {',
    '        bNear = true;',
    '        return k + 2; // BP2',
    '    }',
    '    static int third(int k) {',
    '        int c = k + 3;',
    '        return c; // BP3',
    '    }',
    '    static void waitNear(boolean forB) {',
    '        try {',
    '            while (!(forB ? bNear : aNear)) Thread.sleep(2);',
    '        } catch (InterruptedException e) { throw new RuntimeException(e); }',
    '    }',
    '    static void pause(long ms) {',
    '        try { Thread.sleep(ms); } catch (InterruptedException e) { throw new RuntimeException(e); }',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        Thread a = new Thread(() -> { first(1); System.out.println("A passed"); }, "A");',
    '        Thread b = new Thread(() -> { waitNear(false); pause(300); second(2); System.out.println("B passed"); }, "B");',
    '        Thread c = new Thread(() -> { waitNear(true); pause(600); third(3); System.out.println("C passed"); }, "C");',
    '        Thread d = new Thread(() -> { waitNear(true); pause(600); first(4); System.out.println("D passed"); }, "D");',
    '        a.start();',
    '        b.start();',
    '        c.start();',
    '        d.start();',
    '        a.join(); b.join(); c.join(); d.join();',
    '        System.out.println("two done");',
    '        File release = new File(args[0]);',
    '        while (!release.exists()) Thread.sleep(20);',
    '    }',
    '}'
  ],
  // #1563 round 2: B's kept stop is at the first location of a one-line
  // method, the location a function breakpoint on that method is set at.
  KeptFn: [
    'import java.io.File;',
    'public class KeptFn {',
    '    static volatile boolean aNear = false;',
    '    static int first(int k) {',
    '        aNear = true;',
    '        return k + 1; // BP1',
    '    }',
    '    static int second(int k) { return k + 2; } // BP2',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        Thread a = new Thread(() -> { first(1); System.out.println("A passed"); }, "A");',
    '        Thread b = new Thread(() -> {',
    '            try { while (!aNear) Thread.sleep(2); Thread.sleep(300); } catch (InterruptedException e) { return; }',
    '            second(2);',
    '            System.out.println("B passed");',
    '        }, "B");',
    '        a.start();',
    '        b.start();',
    '        a.join(); b.join();',
    '        System.out.println("two done");',
    '        File release = new File(args[0]);',
    '        while (!release.exists()) Thread.sleep(20);',
    '    }',
    '}'
  ],
  Loop2: [
    'import java.util.concurrent.atomic.AtomicLongArray;',
    'public class Loop2 {',
    '    static final int N = 4;',
    '    static final AtomicLongArray passes = new AtomicLongArray(N);',
    '    static int one(int id) {',
    '        int v = id + 1;',
    '        return v; // BP1',
    '    }',
    '    static int two(int id) {',
    '        int v = id + 2;',
    '        return v; // BP2',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        for (int i = 0; i < N; i++) {',
    '            final int id = i;',
    '            Thread t = new Thread(() -> {',
    '                while (true) {',
    '                    one(id);',
    '                    two(id);',
    '                    passes.incrementAndGet(id);',
    '                    try { Thread.sleep(1); } catch (InterruptedException e) { return; }',
    '                }',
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
  RaceCond: [
    'import java.io.File;',
    'public class RaceCond {',
    '    static volatile boolean aNear = false;',
    '    static volatile boolean bNear = false;',
    '    static int first(int k) {',
    '        aNear = true;',
    '        return k + 1; // BP1',
    '    }',
    '    static boolean slow(int k) {',
    '        if (k == 3) {',
    '            System.out.println("slow start");',
    '            try { Thread.sleep(1500); } catch (InterruptedException e) { return true; }',
    '        }',
    '        return true;',
    '    }',
    '    static int second(int k) {',
    '        if (k == 2) bNear = true;',
    '        return k + 2; // BP2',
    '    }',
    '    static void waitFor(boolean forB) {',
    '        try { while (!(forB ? bNear : aNear)) Thread.sleep(2); Thread.sleep(300); }',
    '        catch (InterruptedException e) { throw new RuntimeException(e); }',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        Thread a = new Thread(() -> { first(1); System.out.println("A passed"); }, "A");',
    '        Thread b = new Thread(() -> { waitFor(false); second(2); System.out.println("B passed"); }, "B");',
    '        Thread c = new Thread(() -> { waitFor(true); second(3); System.out.println("C passed"); }, "C");',
    '        a.start(); b.start(); c.start();',
    '        a.join(); b.join(); c.join();',
    '        System.out.println("race done");',
    '        File release = new File(args[0]);',
    '        while (!release.exists()) Thread.sleep(20);',
    '    }',
    '}'
  ],
  Loop: [
    'import java.util.concurrent.atomic.AtomicLongArray;',
    'public class Loop {',
    '    static final int N = 3;',
    '    static final AtomicLongArray passes = new AtomicLongArray(N);',
    '    static int work(int id) {',
    '        int v = id + 1;',
    '        return v; // BP',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        for (int i = 0; i < N; i++) {',
    '            final int id = i;',
    '            Thread t = new Thread(() -> {',
    '                while (true) {',
    '                    work(id);',
    '                    passes.incrementAndGet(id);',
    '                    try { Thread.sleep(5); } catch (InterruptedException e) { return; }',
    '                }',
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

describe('Java suspendPolicy "thread": one stop, arrivals counted, no worker left parked (#1549) @requires-java', () => {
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
    work = fs.mkdtempSync(path.join(cache, 'java-thread-policy-hold-'));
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
    console.error(`[thread-policy-hold diagnostics] ${title}\n`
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
  async function run(runMode: Mode, mainClass: string, lines: Spec[], args: string[]): Promise<void> {
    mode = runMode;
    client = new TcpDapClient();
    const started = await startBridge(work);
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
      owedAll: number; held: number; kept: number; paused: number[];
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

  for (const runMode of MODES) {
    it(`${runMode}: a pool at one thread-policy breakpoint reports one stop; the other workers run on and are counted; continue lets every worker finish`, async () => {
      const line = lineOf('Pool', 'BP');
      releaseFile = path.join(work, `release-pool-${runMode}`);
      fs.rmSync(releaseFile, { force: true });
      await run(runMode, 'Pool', [line], [String(WORKERS), releaseFile]);
      const [stop] = await stopsAfter(0);
      expect(stop.body).toMatchObject({ reason: 'breakpoint', allThreadsStopped: false });
      const held = stop.body.threadId!;

      // (1) Every other worker passes the line while the stop is held.
      await expect.poll(() => countOf(/^passed \d+$/), { timeout: FINISH_MS }).toBe(WORKERS - 1);
      expect(eventsSince(client, 0, 'stopped')).toHaveLength(1);
      // The first arrival is announced while the stop is held, and the
      // announcement promises only what every end of the hold keeps.
      await expectSaid(0, new RegExp(`while thread ${held} is held at it, other threads that reach it run on\\. `
        + 'They are counted, and the count is said when this stop is continued or stepped\\.'));

      // (5) The held thread's frame reads during the hold, after the others were let run.
      const frame = await topFrame(held);
      expect(frame.line).toBe(line);
      expect(await localNames(frame.id)).toEqual(expect.arrayContaining(['id', 'seen']));

      const beforeContinue = client.frames.length;
      expect(await client.request('continue', { threadId: held })).toMatchObject({ success: true });
      await waitForOut(/^pool done$/m);
      expect(countOf(/^passed \d+$/)).toBe(WORKERS);

      // (2) The count is said, and it is what happened: one arrival per other worker.
      await expect.poll(() => notices(beforeContinue).join(''), { timeout: 5_000 }).toMatch(/other arrivals? at it/);
      const said = notices(beforeContinue).join('');
      const arrivals = Number(/(\d+) other arrivals? at it were observed/.exec(said)?.[1]);
      expect(arrivals, said).toBe(WORKERS - 1);
      expect(said).not.toMatch(/\ball\b/);

      // (5) The stop's own ids end with it.
      expectRefused(await client.request('scopes', { frameId: frame.id }));
      expect(eventsSince(client, 0, 'stopped')).toHaveLength(1);

      await expectNoUnreportedSuspension();
      fs.writeFileSync(releaseFile, '');
      if (runMode === 'attach') await once(jvm!, 'exit');
      else await client.waitForEvent('terminated', FINISH_MS);
    }, TEST_TIMEOUT_MS);

    it(`${runMode}: a different thread-policy breakpoint hit during the hold is reported once after the continue; a further one is let run and said`, async () => {
      const bp1 = lineOf('TwoBps', 'BP1');
      const bp2 = lineOf('TwoBps', 'BP2');
      const bp3 = lineOf('TwoBps', 'BP3');
      releaseFile = path.join(work, `release-two-${runMode}`);
      fs.rmSync(releaseFile, { force: true });
      await run(runMode, 'TwoBps', [bp1, bp2, bp3], [releaseFile]);
      const [stop] = await stopsAfter(0);
      const a = await threadNamed('A');
      expect(stop.body).toMatchObject({ reason: 'breakpoint', threadId: a });

      // B reaches BP2 during the hold and is kept: its frame reads.
      const b = await threadNamed('B');
      await expect.poll(async () => {
        const stack = await client.request('stackTrace', { threadId: b }) as DebugProtocol.StackTraceResponse;
        return stack.success ? stack.body.stackFrames[0]?.line : undefined;
      }, { timeout: FINISH_MS, interval: 100 }).toBe(bp2);
      const bFrame = await topFrame(b);
      // C (BP3, a second other breakpoint) and D (BP1, the held one) run on.
      await waitForOut(/^C passed$/m);
      await waitForOut(/^D passed$/m);
      expect(eventsSince(client, 0, 'stopped')).toHaveLength(1);
      const aFrame = await topFrame(a);

      const beforeContinue = client.frames.length;
      expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
      const next = await stopsAfter(beforeContinue);
      expect(next).toHaveLength(1);
      expect(next[0].body).toMatchObject({ reason: 'breakpoint', threadId: b, allThreadsStopped: false });
      await waitForOut(/^A passed$/m);

      // The continue's response comes before the kept stop.
      const continueAt = client.frames.findIndex((message, i) => i >= beforeContinue && message.type === 'response'
        && (message as DebugProtocol.Response).command === 'continue');
      expect(continueAt).toBeGreaterThanOrEqual(0);
      expect(client.frames.indexOf(next[0])).toBeGreaterThan(continueAt);

      const said = notices(beforeContinue).join('');
      expect(said).toMatch(/1 other arrival at it was observed/);
      expect(said).toMatch(/1 hit of another breakpoint was let run/);
      // A's ids end with its stop; B has not run, so its ids still read.
      expectRefused(await client.request('scopes', { frameId: aFrame.id }));
      expect(await localNames(bFrame.id)).toEqual(expect.arrayContaining(['k']));

      expect(await client.request('continue', { threadId: b })).toMatchObject({ success: true });
      await waitForOut(/^two done$/m);
      expect(eventsSince(client, 0, 'stopped')).toHaveLength(2);
      await expectNoUnreportedSuspension();
      fs.writeFileSync(releaseFile, '');
      if (runMode === 'attach') await once(jvm!, 'exit');
      else await client.waitForEvent('terminated', FINISH_MS);
    }, TEST_TIMEOUT_MS);

    it(`${runMode}: a step of the held stop lets the kept stop run and says so; nothing stays parked`, async () => {
      const bp1 = lineOf('TwoBps', 'BP1');
      const bp2 = lineOf('TwoBps', 'BP2');
      releaseFile = path.join(work, `release-step-${runMode}`);
      fs.rmSync(releaseFile, { force: true });
      await run(runMode, 'TwoBps', [bp1, bp2], [releaseFile]);
      await stopsAfter(0);
      const a = await threadNamed('A');
      const b = await threadNamed('B');
      await expect.poll(async () => {
        const stack = await client.request('stackTrace', { threadId: b }) as DebugProtocol.StackTraceResponse;
        return stack.success ? stack.body.stackFrames[0]?.line : undefined;
      }, { timeout: FINISH_MS, interval: 100 }).toBe(bp2);
      const keptFrame = await topFrame(b);
      // D reaches BP1 (the held line) during the hold and is counted.
      await waitForOut(/^D passed$/m);

      const beforeStep = client.frames.length;
      expect(await client.request('next', { threadId: a })).toMatchObject({ success: true });
      const stepped = await stopsAfter(beforeStep);
      expect(stepped[0].body).toMatchObject({ reason: 'step', threadId: a });
      expect(notices(beforeStep).join('')).toMatch(/thread \d+ .*was let run.*step/);
      // The step ends the hold and says its count.
      expect(notices(beforeStep).join('')).toMatch(new RegExp(`While thread ${a} was held at breakpoint .*1 other arrival at it was observed`));

      const beforeContinue = client.frames.length;
      expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
      // D reaches BP1 after the step, as a new stop; continue whatever stops.
      await continueUntil(beforeContinue, () => /^two done$/m.test(programOut()));
      // The step ended the hold and said its count; nothing says it again.
      // A request answered after the continue's notices were sent orders them.
      await client.request('threads');
      expect(notices(beforeContinue).join('')).not.toMatch(new RegExp(`While thread ${a} was held`));
      expect(eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped').filter(event => event.body.threadId === b)).toHaveLength(0);
      // (5) The kept thread was let run: the ids read during the hold end with it.
      expectRefused(await client.request('scopes', { frameId: keptFrame.id }));
      await expectNoUnreportedSuspension();
      fs.writeFileSync(releaseFile, '');
      if (runMode === 'attach') await once(jvm!, 'exit');
      else await client.waitForEvent('terminated', FINISH_MS);
    }, TEST_TIMEOUT_MS);

    it(`${runMode}: pause, continue and disconnect answer during the hold; after them every worker runs${runMode === 'attach' ? ' and the detached target stays alive' : ''}`, async () => {
      const line = lineOf('Loop', 'BP');
      await run(runMode, 'Loop', [line], []);
      const [stop] = await stopsAfter(0);
      const held = stop.body.threadId!;

      const beforePause = client.frames.length;
      expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
      await expect.poll(() => eventsSince(client, beforePause, 'stopped').length, { timeout: 10_000 }).toBe(1);
      // A worker the pause holds (not the breakpoint's thread): its frame id ends when it runs.
      const threads = (await client.request('threads') as DebugProtocol.ThreadsResponse).body.threads;
      const other = threads.find(t => t.name.startsWith('worker-') && t.id !== held)!;
      const otherFrame = await topFrame(other.id);
      const heldFrame = await topFrame(held);

      // The repro's order: clear the breakpoint, then continue.
      await setBreakpoints('Loop', []);
      expect(await client.request('continue', { threadId: held })).toMatchObject({ success: true });
      await expectEveryWorkerRuns();
      await expectNoUnreportedSuspension();
      expectRefused(await client.request('scopes', { frameId: otherFrame.id }));
      expectRefused(await client.request('scopes', { frameId: heldFrame.id }));

      // A new hold, then disconnect. The marker is read before the request:
      // the hold's stopped event can come in the same read as its answer.
      const second = client.frames.length;
      await setBreakpoints('Loop', [line]);
      await expect.poll(() => eventsSince(client, second, 'stopped').length, { timeout: 15_000 }).toBeGreaterThan(0);
      expect(await client.request('disconnect', { terminateDebuggee: false })).toMatchObject({ success: true });
      if (runMode === 'attach') {
        await expectEveryWorkerRuns();
        expect(jvm!.exitCode).toBeNull();
      }
    }, TEST_TIMEOUT_MS);
  }

  it('attach: arrivals at a conditional thread-policy breakpoint during the hold are counted without their condition, and the text says so', async () => {
    const line = lineOf('Pool', 'BP');
    releaseFile = path.join(work, 'release-pool-cond');
    fs.rmSync(releaseFile, { force: true });
    // Worker 0 arrives first and is the only one the condition holds true
    // for; the others arrive while it is held, so each is counted, not evaluated.
    await run('attach', 'Pool', [{ line, condition: 'id == 0', suspendPolicy: 'thread' }], [String(WORKERS), releaseFile, 'gated']);
    const [stop] = await stopsAfter(0);
    expect(stop.body.threadId).toBe(await threadNamed('worker-0'));
    await expect.poll(() => countOf(/^passed \d+$/), { timeout: FINISH_MS }).toBe(WORKERS - 1);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: stop.body.threadId })).toMatchObject({ success: true });
    await waitForOut(/^pool done$/m);
    await expect.poll(() => notices(beforeContinue).join(''), { timeout: 5_000 }).toMatch(/observed/);
    const said = notices(beforeContinue).join('');
    expect(said).toMatch(new RegExp(`${WORKERS - 1} other arrivals at it were observed and let run \\(their condition was not evaluated\\)`));
    expect(said).not.toMatch(/\bhits?\b/);
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: two breakpoints on the held line count each arrival once', async () => {
    const line = lineOf('Pool', 'BP');
    releaseFile = path.join(work, 'release-pool-twice');
    fs.rmSync(releaseFile, { force: true });
    await run('attach', 'Pool', [line, { line, condition: 'id >= 0', suspendPolicy: 'thread' }], [String(WORKERS), releaseFile]);
    const [stop] = await stopsAfter(0);
    await expect.poll(() => countOf(/^passed \d+$/), { timeout: FINISH_MS }).toBe(WORKERS - 1);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: stop.body.threadId })).toMatchObject({ success: true });
    await waitForOut(/^pool done$/m);
    await expect.poll(() => notices(beforeContinue).join(''), { timeout: 5_000 }).toMatch(/observed/);
    expect(notices(beforeContinue).join('')).toMatch(new RegExp(`${WORKERS - 1} other arrivals at it were observed`));
    expect(eventsSince(client, 0, 'stopped')).toHaveLength(1);
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  for (const runMode of MODES) {
    it(`${runMode}: an all-threads stop during a thread-policy hold, then continue: the held thread runs too`, async () => {
      const bp1 = lineOf('TwoBps', 'BP1');
      const bp2 = lineOf('TwoBps', 'BP2');
      releaseFile = path.join(work, `release-allstop-${runMode}`);
      fs.rmSync(releaseFile, { force: true });
      await run(runMode, 'TwoBps', [bp1, { line: bp2, suspendPolicy: 'all' }], [releaseFile]);
      const [first] = await stopsAfter(0);
      const a = await threadNamed('A');
      const b = await threadNamed('B');
      expect(first.body).toMatchObject({ threadId: a, allThreadsStopped: false });
      // B's all-threads breakpoint is a stop of its own, reported during the hold.
      const [, allStop] = await stopsAfter(0, 2);
      expect(allStop.body).toMatchObject({ threadId: b, allThreadsStopped: true });
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', { threadId: b })).toMatchObject({ success: true });
      await continueUntil(beforeContinue, () => /^two done$/m.test(programOut()));
      expect(programOut()).toMatch(/^A passed$/m);
      await expectNoUnreportedSuspension();
      fs.writeFileSync(releaseFile, '');
      if (runMode === 'attach') await once(jvm!, 'exit');
      else await client.waitForEvent('terminated', FINISH_MS);
    }, TEST_TIMEOUT_MS);
  }

  /** A held at BP1, B kept at BP2, C and D let run: the state both cases below start from. */
  async function holdWithKept(name: string): Promise<{ a: number; b: number; keptFrame: DebugProtocol.StackFrame }> {
    releaseFile = path.join(work, `release-${name}`);
    fs.rmSync(releaseFile, { force: true });
    await run('attach', 'TwoBps', [lineOf('TwoBps', 'BP1'), lineOf('TwoBps', 'BP2'), lineOf('TwoBps', 'BP3')], [releaseFile]);
    await stopsAfter(0);
    const a = await threadNamed('A');
    const b = await threadNamed('B');
    await expect.poll(async () => {
      const stack = await client.request('stackTrace', { threadId: b }) as DebugProtocol.StackTraceResponse;
      return stack.success ? stack.body.stackFrames[0]?.line : undefined;
    }, { timeout: FINISH_MS, interval: 100 }).toBe(lineOf('TwoBps', 'BP2'));
    await waitForOut(/^C passed$/m);
    await waitForOut(/^D passed$/m);
    return { a, b, keptFrame: await topFrame(b) };
  }

  it('attach: the same breakpoints sent again during the hold (as the server re-sends them) still count arrivals at the held line and report the kept stop', async () => {
    const lines = [lineOf('TwoBps', 'BP1'), lineOf('TwoBps', 'BP2'), lineOf('TwoBps', 'BP3')];
    releaseFile = path.join(work, 'release-resend');
    fs.rmSync(releaseFile, { force: true });
    await run('attach', 'TwoBps', lines, [releaseFile]);
    await stopsAfter(0);
    const a = await threadNamed('A');
    // Replace-all with the same list: the bridge plants new requests with new ids.
    await setBreakpoints('TwoBps', lines);
    const b = await threadNamed('B');
    await expect.poll(async () => {
      const stack = await client.request('stackTrace', { threadId: b }) as DebugProtocol.StackTraceResponse;
      return stack.success ? stack.body.stackFrames[0]?.line : undefined;
    }, { timeout: FINISH_MS, interval: 100 }).toBe(lineOf('TwoBps', 'BP2'));
    await setBreakpoints('TwoBps', lines);
    await waitForOut(/^C passed$/m);
    await waitForOut(/^D passed$/m);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    const [next] = await stopsAfter(beforeContinue);
    expect(next.body).toMatchObject({ reason: 'breakpoint', threadId: b });
    const said = notices(beforeContinue).join('');
    expect(said).toMatch(/1 other arrival at it was observed/);
    expect(said).toMatch(/1 hit of another breakpoint was let run/);
    expect(await client.request('continue', { threadId: b })).toMatchObject({ success: true });
    await waitForOut(/^two done$/m);
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: a continue that names no thread ends the hold and reports the kept stop', async () => {
    const { a, b } = await holdWithKept('nothread');
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    const [next] = await stopsAfter(beforeContinue);
    expect(next.body).toMatchObject({ reason: 'breakpoint', threadId: b });
    await waitForOut(/^A passed$/m);
    expect(next.body.threadId).not.toBe(a);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^two done$/m);
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: breakpoints cleared during the hold: the continue lets the kept hit run instead of reporting it, and says so', async () => {
    const { a, b, keptFrame } = await holdWithKept('cleared');
    await setBreakpoints('TwoBps', []);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await waitForOut(/^two done$/m);
    expect(eventsSince(client, beforeContinue, 'stopped')).toHaveLength(0);
    await expectSaid(beforeContinue, new RegExp(`thread ${b} .*was let run: its breakpoint was removed`));
    // (5) The kept thread was let run: the ids read during the hold end with it.
    expectRefused(await client.request('scopes', { frameId: keptFrame.id }));
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  // #1563: the kept stop's breakpoint is told by its line, not by any
  // request: with other breakpoints still set, clearing the kept line alone
  // still lets the kept hit run.
  it('attach: only the kept stop\'s breakpoint cleared during the hold, others still set: the continue lets the kept hit run and says so', async () => {
    const { a, b } = await holdWithKept('cleared-one');
    await setBreakpoints('TwoBps', [lineOf('TwoBps', 'BP1'), lineOf('TwoBps', 'BP3')]);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await waitForOut(/^two done$/m);
    expect(eventsSince(client, beforeContinue, 'stopped')).toHaveLength(0);
    await expectSaid(beforeContinue, new RegExp(`thread ${b} .*was let run: its breakpoint was removed`));
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  // #1563 round 2: "still set" is a line breakpoint's request: a function
  // breakpoint at the same location is not the kept stop's breakpoint.
  it('attach: the kept stop\'s line breakpoint cleared while a function breakpoint sits at the same location: the continue lets the kept hit run', async () => {
    releaseFile = path.join(work, 'release-keptfn');
    fs.rmSync(releaseFile, { force: true });
    await run('attach', 'KeptFn', [lineOf('KeptFn', 'BP1'), lineOf('KeptFn', 'BP2')], [releaseFile]);
    await stopsAfter(0);
    const a = await threadNamed('A');
    const b = await threadNamed('B');
    await expect.poll(async () => {
      const stack = await client.request('stackTrace', { threadId: b }) as DebugProtocol.StackTraceResponse;
      return stack.success ? stack.body.stackFrames[0]?.line : undefined;
    }, { timeout: FINISH_MS, interval: 100 }).toBe(lineOf('KeptFn', 'BP2'));
    expect(await client.request('setFunctionBreakpoints', { breakpoints: [{ name: 'KeptFn.second' }] }))
      .toMatchObject({ success: true, body: { breakpoints: [{ verified: true, line: lineOf('KeptFn', 'BP2') }] } });
    await setBreakpoints('KeptFn', [lineOf('KeptFn', 'BP1')]);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await waitForOut(/^two done$/m);
    expect(eventsSince(client, beforeContinue, 'stopped')).toHaveLength(0);
    await expectSaid(beforeContinue, new RegExp(`thread ${b} .*was let run: its breakpoint was removed`));
    expect(await client.request('setFunctionBreakpoints', { breakpoints: [] })).toMatchObject({ success: true });
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: a pause of one thread during the hold (the form the server sends), then a continue of that thread: every worker runs', async () => {
    const line = lineOf('Loop', 'BP');
    await run('attach', 'Loop', [line], []);
    const [stop] = await stopsAfter(0);
    const held = stop.body.threadId!;
    const main = await threadNamed('main');
    const beforePause = client.frames.length;
    expect(await client.request('pause', { threadId: main })).toMatchObject({ success: true });
    const [paused] = await stopsAfter(beforePause);
    expect(paused.body).toMatchObject({ reason: 'pause', threadId: main, allThreadsStopped: false });
    await setBreakpoints('Loop', []);
    expect(await client.request('continue', { threadId: main })).toMatchObject({ success: true });
    await expectEveryWorkerRuns();
    await expectNoUnreportedSuspension();
    expect(eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped').map(event => event.body.threadId)).toEqual([held, main]);
  }, TEST_TIMEOUT_MS);

  // The continue's release-and-promote and the event loop's keep decision
  // race on every cycle here: most stops are kept hits promoted by the
  // continue before them. A kept record the continue misses parks its thread.
  /**
   * Wait for each new stop and continue it, `cycles` times; the continue
   * names the stop's thread or none. A continue retires the stops reported
   * before its answer: between the answers of two continues, a stop of one
   * thread is never reported after another stop (a thread-policy hit during
   * a current stop is kept; an all-policy hit, which stops every thread, is
   * a stop of its own). The window is bounded by the answers, not by when
   * the test looked: a stop can arrive between the look and the continue.
   * Answers how many stops the last continue retired.
   */
  async function continueEachStop(cycles: number, withThread: boolean): Promise<number> {
    const isStop = (message: DebugProtocol.ProtocolMessage): message is DebugProtocol.StoppedEvent =>
      message.type === 'event' && (message as DebugProtocol.Event).event === 'stopped';
    let answeredAt = -1;
    for (let cycle = 0; cycle < cycles; cycle++) {
      lastMarker = answeredAt + 1;
      await expect.poll(() => client.frames.slice(answeredAt + 1).some(isStop), { timeout: 10_000, interval: 5 }).toBe(true);
      const latest = client.frames.slice(answeredAt + 1).filter(isStop).pop()!;
      const answer = await client.request('continue', withThread ? { threadId: latest.body.threadId } : {});
      expect(answer).toMatchObject({ success: true });
      const at = client.frames.indexOf(answer);
      const retired = client.frames.slice(answeredAt + 1, at).filter(isStop);
      expect(retired.slice(1).filter(stop => stop.body.allThreadsStopped !== true), JSON.stringify(retired.map(stop => stop.body))).toEqual([]);
      answeredAt = at;
    }
    return client.frames.slice(0, answeredAt).filter(isStop).length;
  }

  for (const withThread of [true, false]) {
    // Review probe P5: an all-threads stop, then a thread-policy hit taken
    // from the queue right after it, then the continue.
    it(`attach: an all-policy line and a thread-policy line under a looping pool, continue ${withThread ? 'naming the thread' : 'naming none'}, 20 times: the program never freezes`, async () => {
      const lines = [{ line: lineOf('Loop2', 'BP1'), suspendPolicy: 'all' }, lineOf('Loop2', 'BP2')];
      await run('attach', 'Loop2', lines, []);
      const seen = await continueEachStop(20, withThread);
      const stops = eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped');
      expect(stops.some(stop => stop.body.allThreadsStopped === true)).toBe(true);
      await setBreakpoints('Loop2', []);
      let quiet = 0;
      let last = seen;
      await continueUntil(0, () => {
        const now = eventsSince(client, 0, 'stopped').length;
        quiet = now === last ? quiet + 1 : 0;
        last = now;
        return quiet >= 10;
      }, seen);
      await expectEveryWorkerRuns();
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  for (const continueArgs of ['none', 'held'] as const) {
    // Review probe P4: the server's pause form during a hold, then a continue.
    it(`attach: a pause of one thread during the hold, then a continue naming ${continueArgs === 'none' ? 'no thread' : 'the held thread'}: the paused thread runs too`, async () => {
      const line = lineOf('Loop', 'BP');
      await run('attach', 'Loop', [line], []);
      const [stop] = await stopsAfter(0);
      const held = stop.body.threadId!;
      const main = await threadNamed('main');
      const beforePause = client.frames.length;
      expect(await client.request('pause', { threadId: main })).toMatchObject({ success: true });
      await stopsAfter(beforePause);
      await setBreakpoints('Loop', []);
      const continued = await client.request('continue', continueArgs === 'none' ? {} : { threadId: held });
      expect(continued).toMatchObject({ success: true, body: { allThreadsContinued: true } });
      await expectEveryWorkerRuns();
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // Review probe P8: the kept stop is promoted while a same-line hit's
  // condition is being evaluated; the hit is then an arrival at the held line.
  it('attach: a hit whose condition is evaluated while its line becomes the held one is counted as an arrival, not kept as another breakpoint', async () => {
    releaseFile = path.join(work, 'release-racecond');
    fs.rmSync(releaseFile, { force: true });
    await run('attach', 'RaceCond', [
      lineOf('RaceCond', 'BP1'),
      { line: lineOf('RaceCond', 'BP2'), condition: 'slow(k)', suspendPolicy: 'thread' }
    ], [releaseFile]);
    const [first] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(first.body.threadId).toBe(a);
    const b = await threadNamed('B');
    await expect.poll(async () => {
      const stack = await client.request('stackTrace', { threadId: b }) as DebugProtocol.StackTraceResponse;
      return stack.success ? stack.body.stackFrames[0]?.line : undefined;
    }, { timeout: FINISH_MS, interval: 50 }).toBe(lineOf('RaceCond', 'BP2'));
    // C's condition is running (1.5 s): promote B to the held stop meanwhile.
    await waitForOut(/^slow start$/m);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    const [promoted] = await stopsAfter(beforeContinue);
    expect(promoted.body.threadId).toBe(b);
    // C, at B's line, is let run while B is held: counted, not kept.
    await waitForOut(/^C passed$/m);
    const beforeB = client.frames.length;
    expect(await client.request('continue', { threadId: b })).toMatchObject({ success: true });
    await waitForOut(/^race done$/m);
    expect(eventsSince(client, beforeB, 'stopped')).toHaveLength(0);
    await expectSaid(beforeB, new RegExp(`While thread ${b} was held at breakpoint .*1 other arrival at it was observed and let run`));
    const said = notices(beforeB).join('');
    // C's condition was evaluated: the text must not say it was not.
    expect(said).not.toMatch(/not evaluated/);
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: a continue naming the kept thread lets the kept hit run, says so, and leaves nothing suspended', async () => {
    const { b } = await holdWithKept('continue-kept');
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: b })).toMatchObject({ success: true });
    await waitForOut(/^two done$/m);
    expect(eventsSince(client, beforeContinue, 'stopped')).toHaveLength(0);
    await expectSaid(beforeContinue, new RegExp(`thread ${b} .*was let run: the continue named its thread`));
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: a pause of every thread during the hold, then a step of the held thread: the step completes and nothing stays parked', async () => {
    const line = lineOf('Loop', 'BP');
    await run('attach', 'Loop', [line], []);
    const [stop] = await stopsAfter(0);
    const held = stop.body.threadId!;
    const beforePause = client.frames.length;
    expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
    await stopsAfter(beforePause);
    await setBreakpoints('Loop', []);
    const beforeStep = client.frames.length;
    expect(await client.request('next', { threadId: held })).toMatchObject({ success: true });
    const [stepped] = await stopsAfter(beforeStep);
    expect(stepped.body).toMatchObject({ reason: 'step', threadId: held });
    expect(await client.request('continue', { threadId: held })).toMatchObject({ success: true });
    await expectEveryWorkerRuns();
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  it('attach: after a step ends the hold, the next thread at the line is reported as a new stop, not counted against the stepped one', async () => {
    const line = lineOf('Pool', 'BP');
    releaseFile = path.join(work, 'release-pool-after-step');
    fs.rmSync(releaseFile, { force: true });
    // Workers 1.. wait until worker 0 has passed the line.
    await run('attach', 'Pool', [line], [String(WORKERS), releaseFile, 'after']);
    const [stop] = await stopsAfter(0);
    const zero = await threadNamed('worker-0');
    expect(stop.body.threadId).toBe(zero);
    const beforeStep = client.frames.length;
    expect(await client.request('next', { threadId: zero })).toMatchObject({ success: true });
    await stopsAfter(beforeStep);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: zero })).toMatchObject({ success: true });
    const [next] = await stopsAfter(beforeContinue);
    expect(next.body).toMatchObject({ reason: 'breakpoint' });
    expect(next.body.threadId).not.toBe(zero);
    await setBreakpoints('Pool', []);
    expect(await client.request('continue', { threadId: next.body.threadId })).toMatchObject({ success: true });
    await waitForOut(/^pool done$/m);
    await expectNoUnreportedSuspension();
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: a disconnect during a hold says the count before it answers', async () => {
    const line = lineOf('Pool', 'BP');
    releaseFile = path.join(work, 'release-pool-disconnect');
    fs.rmSync(releaseFile, { force: true });
    await run('attach', 'Pool', [line], [String(WORKERS), releaseFile]);
    await stopsAfter(0);
    await expect.poll(() => countOf(/^passed \d+$/), { timeout: FINISH_MS }).toBe(WORKERS - 1);
    const before = client.frames.length;
    expect(await client.request('disconnect', { terminateDebuggee: false })).toMatchObject({ success: true });
    const answeredAt = client.frames.findIndex((message, i) => i >= before && message.type === 'response');
    const said = client.frames.slice(before, answeredAt).filter(
      (message): message is DebugProtocol.OutputEvent => message.type === 'event' && (message as DebugProtocol.Event).event === 'output'
    ).map(event => event.body.output).join('');
    expect(said).toMatch(new RegExp(`${WORKERS - 1} other arrivals at it were observed and let run`));
    await waitForOut(/^pool done$/m);
    fs.writeFileSync(releaseFile, '');
    await once(jvm!, 'exit');
  }, TEST_TIMEOUT_MS);

  it('attach: repeated continues under a looping pool at two thread-policy lines: every stop is reported on a thread held at a line, and nothing stays parked', async () => {
    const lines = [lineOf('Loop2', 'BP1'), lineOf('Loop2', 'BP2')];
    await run('attach', 'Loop2', lines, []);
    const cycles = 300;
    let reportedOnRunningThread = 0;
    let seen = 0;
    for (let cycle = 0; cycle < cycles; cycle++) {
      await expect.poll(() => eventsSince(client, 0, 'stopped').length, { timeout: 15_000, interval: 1 }).toBeGreaterThan(seen);
      const stops = eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped');
      seen = stops.length;
      const threadId = stops[seen - 1].body.threadId!;
      const stack = await client.request('stackTrace', { threadId }) as DebugProtocol.StackTraceResponse;
      if (!stack.success || !lines.includes(stack.body.stackFrames[0]?.line)) reportedOnRunningThread++;
      expect(await client.request('continue', { threadId })).toMatchObject({ success: true });
    }
    expect(reportedOnRunningThread).toBe(0);
    // Kept hits were promoted: the race above was exercised.
    expect(eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped')
      .filter(stop => typeof stop.body.description === 'string').length).toBeGreaterThan(cycles / 2);
    await setBreakpoints('Loop2', []);
    // A stop reported after the last one answered, before or while the
    // breakpoint was cleared, is continued too.
    let quiet = 0;
    let last = seen;
    await continueUntil(0, () => {
      const now = eventsSince(client, 0, 'stopped').length;
      quiet = now === last ? quiet + 1 : 0;
      last = now;
      return quiet >= 5;
    }, seen);
    await expectEveryWorkerRuns();
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);
});
