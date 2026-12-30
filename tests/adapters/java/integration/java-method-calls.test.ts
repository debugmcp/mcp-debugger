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
import { startStdioClient, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';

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
  // B 200 ms into a call when B's file is "go-b". Every lambda is created
  // before A starts: the class-prepare watch on Cast$* also takes each
  // lambda's hidden class, under a suspension of every thread, and A at its
  // stop would be suspended twice for that instant (a call declined at once).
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
    '        Thread b = new Thread(() -> { await("go-b"); while (!inCall) nap(2); nap(200); other(1); System.out.println("B passed"); }, "B");',
    '        b.setDaemon(true);',
    '        b.start();',
    '        role("U1", () -> held("u"));',
    '        role("U2", () -> side(1));',
    '        role("U3", () -> other(2));',
    '        role("V", () -> side(2));',
    '        role("W", () -> third(3));',
    '        java.util.function.IntFunction<Runnable> spawnOf = k -> () -> System.out.println("spawn " + k + " ran");',
    '        spawnOf.apply(-1);',
    '        a.start();',
    '        int spawned = 0;',
    '        while (true) {',
    '            System.out.println("tick " + spawned);',
    '            if (new File(dir, "go-spawn").exists()) {',
    '                final int k = spawned++;',
    '                Thread s = new Thread(spawnOf.apply(k), "spawn-" + k);',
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
  // A stop of each kind a thread reaches by an event of its own: an
  // all-threads line, steps, an uncaught exception, a function breakpoint.
  Stops: [
    'public class Stops {',
    '    static boolean yes() { return true; }',
    '    static int f(int k) {',
    '        int r = k + 1; // BPF',
    '        return r;',
    '    }',
    '    static int h(int k) {',
    '        int hv = k * 7;',
    '        return hv;',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        int a = 1; // BPM',
    '        int b = f(a);',
    '        int c = b + 1;',
    '        Thread t = new Thread(() -> { throw new IllegalStateException("boom"); }, "thrower");',
    '        t.start();',
    '        t.join();',
    '        System.out.println("h " + h(c));',
    '        Thread.sleep(60_000);',
    '    }',
    '}'
  ],
  // main ends at once; A stops at BPA a moment later; W runs on.
  Orphan: [
    'public class Orphan {',
    '    static void nap(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { throw new RuntimeException(e); } }',
    '    static int held(String who) {',
    '        int mark = who.length();',
    '        return mark; // BPA',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        Thread w = new Thread(() -> { while (true) nap(20); }, "W");',
    '        Thread a = new Thread(() -> { nap(300); held("alpha"); System.out.println("A passed"); }, "A");',
    '        w.setDaemon(true);',
    '        w.start();',
    '        a.start();',
    '    }',
    '}'
  ],
  // #1563: lines with code in more than one method. A one-line lambda (its
  // body is a method of its own), an anonymous class on one line (its
  // constructor and run), a loop header (two locations in one method), and
  // a lambda in an instance method that captures a local and `this`.
  Lambdas: [
    'import java.util.*;',
    'public class Lambdas {',
    '    static int f(int x) { return x * 2; }',
    '    int base = 10;',
    '    int viaInstance(List<Integer> list) {',
    '        int bump = 5;',
    '        list.forEach(x -> f(x + base + bump)); // INSTANCE',
    '        return bump;',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        List<Integer> list = Arrays.asList(1, 2, 3);',
    '        list.forEach(x -> f(x)); // LAMBDA',
    '        Runnable r = new Runnable() { public void run() { f(1); } }; r.run(); // ANON',
    '        int k = 0;',
    '        for (int j = 0;',
    '             j < 3; j++) { // HEADER',
    '            k += j;',
    '        }',
    '        new Lambdas().viaInstance(list);',
    '        System.out.println("done " + k);',
    '        Thread.sleep(60_000);',
    '    }',
    '}'
  ],
  // #1563 hot reload: a one-line method whose lambda is on the same line,
  // called again and again, so both methods run fresh after a reload.
  LambdaLoop: [
    'import java.util.*;',
    'public class LambdaLoop {',
    '    static int f(int x) { return x * 2; }',
    '    static void pass(List<Integer> l) { l.forEach(x -> f(x)); } // LOOP',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        List<Integer> list = Arrays.asList(1);',
    '        while (true) { pass(list); Thread.sleep(50); }',
    '    }',
    '}'
  ],
  // #1563 round 2: stepping across a line's other stops. A one-line lambda,
  // a call whose body has a breakpoint, a slow call to pause or to step
  // over while another thread stops.
  Steps: [
    'import java.util.*;',
    'public class Steps {',
    '    static volatile boolean inSlow = false;',
    '    static int f(int x) { return x * 2; }',
    '    static int g(int x) {',
    '        int y = x + 1; // INSIDE',
    '        return y; // INSIDE2',
    '    }',
    '    static int slow() throws InterruptedException {',
    '        inSlow = true;',
    '        Thread.sleep(1500);',
    '        return 1;',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        Thread w = new Thread(() -> {',
    '            try { while (!inSlow) Thread.sleep(5); } catch (InterruptedException e) { return; }',
    '            int seen = 1; // WORKER',
    '            System.out.println("worker " + seen);',
    '        }, "W");',
    '        w.setDaemon(true);',
    '        w.start();',
    '        List<Integer> list = Arrays.asList(1, 2, 3);',
    '        int before = 0; // BEFORE',
    '        list.forEach(x -> f(x)); // LAMBDA',
    '        int after = g(before); // CALL',
    '        int s = slow(); // SLOW',
    '        int done = after + s; // AFTER',
    '        System.out.println("done " + done);',
    '        Thread.sleep(60_000);',
    '    }',
    '}'
  ],
  // #1563 round 2: generic classes. A one-line class whose put() has a
  // bridge on the same line; a class whose declaration line holds only a
  // bridge (its constructor and put() are on lines of their own).
  Bridges: [
    'public class Bridges {',
    '    interface Box<T> { void put(T v); }',
    '    static class OneLine implements Box<String> { String c = "a"; public void put(String v) { c = v; } } // ONELINE',
    '    static class Late implements Box<String> { // LATE',
    '        String c;',
    '        Late() { c = "b"; }',
    '        public void put(String v) {',
    '            c = v;',
    '        }',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        Box<String> a = new OneLine();',
    '        a.put("hi");',
    '        Box<String> b = new Late();',
    '        b.put("yo");',
    '        System.out.println("done");',
    '        Thread.sleep(60_000);',
    '    }',
    '}'
  ],
  // #1563 round 2: a condition whose method call throws.
  Booms: [
    'public class Booms {',
    '    static int boom() { throw new IllegalStateException("no"); }',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        int k = 1; // COND',
    '        System.out.println("passed " + k);',
    '        Thread.sleep(60_000);',
    '    }',
    '}'
  ],
  // #1563 round 2: Relay with the job an anonymous class on one line: its
  // constructor and run are methods of another class (RelayAnon$1).
  RelayAnon: [
    'import java.io.File;',
    'public class RelayAnon {',
    '    static int f(int x) { return x * 2; }',
    '    static void work() { Runnable job = new Runnable() { public void run() { f(7); } }; job.run(); } // JOB',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        File go = new File(args[0]);',
    '        Thread a = new Thread(() -> { work(); System.out.println("A passed"); }, "A");',
    '        Thread b = new Thread(() -> {',
    '            while (!go.exists()) { try { Thread.sleep(10); } catch (InterruptedException e) { return; } }',
    '            work();',
    '            System.out.println("B passed");',
    '        }, "B");',
    '        a.start();',
    '        b.start();',
    '        while (true) { System.out.println("tick"); Thread.sleep(100); }',
    '    }',
    '}'
  ],
  // #1563 holds: one line where a thread creates and runs a lambda; A holds
  // at its enclosing location, B passes both of its locations.
  Relay: [
    'import java.io.File;',
    'public class Relay {',
    '    static int f(int x) { return x * 2; }',
    '    static void work() { Runnable job = () -> f(7); job.run(); } // JOB',
    '    public static void main(String[] args) throws Exception {',
    '        Watchdog.start();',
    '        File go = new File(args[0]);',
    '        Thread a = new Thread(() -> { work(); System.out.println("A passed"); }, "A");',
    '        Thread b = new Thread(() -> {',
    '            while (!go.exists()) { try { Thread.sleep(10); } catch (InterruptedException e) { return; } }',
    '            work();',
    '            System.out.println("B passed");',
    '        }, "B");',
    '        a.start();',
    '        b.start();',
    '        while (true) { System.out.println("tick"); Thread.sleep(100); }',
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

async function startBridge(work: string, evaluateBoundMs = EVALUATE_BOUND_MS, props: string[] = [],
                           debugBridge = true): Promise<{ child: ChildProcess; port: number }> {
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
      '-cp', work, 'JdiDapServer', '--port', String(port), ...(debugBridge ? ['--debug'] : [])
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
  let bridgeLog = '';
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
      + lines.join('\n') + `\njdiSuspensionState: ${state}\nprogram output tail: ${JSON.stringify(programOut().slice(-600))}`
      + `\nbridge log tail:\n${bridgeLog.split(/\r?\n/).slice(-40).join('\n')}`);
  }

  /** Rule C: every request is answered at most once (a second answer to one request_seq is a defect). */
  function duplicateAnswers(): string[] {
    const answers = new Map<number, number>();
    for (const message of client.frames) {
      if (message.type !== 'response') continue;
      const seq = (message as DebugProtocol.Response).request_seq;
      answers.set(seq, (answers.get(seq) ?? 0) + 1);
    }
    return [...answers].filter(([, count]) => count > 1).map(([seq, count]) => `request ${seq}: ${count} responses`);
  }

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && client) await dumpForFailure(task.name).catch(() => undefined);
    const duplicates = client ? duplicateAnswers() : [];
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
    bridgeLog = '';
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Child cleanup failed');
    expect(duplicates, 'a request answered more than once').toEqual([]);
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
                     props: string[] = [], debugBridge = true): Promise<void> {
    mode = runMode;
    client = new TcpDapClient();
    const started = await startBridge(work, evaluateBoundMs, props, debugBridge);
    bridge = started.child;
    bridgeLog = '';
    bridge.stderr!.on('data', (chunk: string) => { bridgeLog = (bridgeLog + chunk).slice(-200_000); });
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

  /** Attach `mainClass` with these breakpoints set before it runs. */
  async function setBreakpointsBeforeRun(mainClass: string, specs: Spec[]): Promise<void> {
    await run('attach', mainClass, specs, []);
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
      owedAll: number; held: number; kept: number; paused: number[]; call: number; callStop: number; allStopThreads: number[];
      stepRequests?: number[];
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
        if ((state.allStopThreads ?? []).length > 0) left.push(`allStopThreads ${state.allStopThreads.join(',')}`);
        // #1563 round 2: a step request outlives no reported stop.
        if ((state.stepRequests ?? []).length > 0) left.push(`step requests on ${state.stepRequests!.join(',')}`);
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
    paused: number[]; allStopThreads: number[]; callBoundPassed: boolean; stepRequests: number[];
  };
  async function suspensionState(): Promise<SuspensionState> {
    const response = await client.request('jdiSuspensionState');
    expect(response, JSON.stringify(response)).toMatchObject({ success: true });
    return response.body as SuspensionState;
  }

  function tickCount(): number {
    return countOf(/^tick\b/);
  }

  /**
   * The program's start is over: main prints its heartbeat only after it
   * has started every thread and created every lambda (B7). A class
   * prepared before that suspends every thread for an instant, and a call
   * on the stopped thread is then declined as "suspended 2 times".
   */
  async function settled(): Promise<void> {
    await expect.poll(() => tickCount(), { timeout: FINISH_MS, interval: 20 }).toBeGreaterThan(0);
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
    await settled();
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
  async function castHoldA(runMode: Mode, name: string, specs: Spec[], props: string[] = [],
                          evaluateBoundMs = EVALUATE_BOUND_MS, debugBridge = true): Promise<{ a: number; frame: number }> {
    castRun(name, runMode);
    await run(runMode, 'Cast', specs, [castDir], evaluateBoundMs, props, debugBridge);
    const [stop] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(stop.body).toMatchObject({ reason: 'breakpoint', threadId: a });
    // A stop of every thread holds main too, and nothing can load meanwhile.
    if (!stop.body.allThreadsStopped) await settled();
    return { a, frame: await frameOf(a) };
  }

  /** A fresh run directory for Cast. */
  function castRun(name: string, runMode: Mode): void {
    castDir = path.join(work, `cast-${name}-${runMode}`);
    fs.rmSync(castDir, { recursive: true, force: true });
    fs.mkdirSync(castDir);
    releaseFile = path.join(castDir, 'release');
  }

  /**
   * The call is out on `t` and its thread runs inside it (suspend count 0).
   * A call marked out is not yet running: the call thread starts it a moment
   * later, and a request sent "during the call" on the strength of a sleep
   * or of the mark can land before (CI, #1592).
   */
  async function callRunning(t: number): Promise<void> {
    await expect.poll(async () => {
      const state = await suspensionState();
      return state.call === t && state.threads.find(thread => thread.id === t)?.suspendCount === 0;
    }, { timeout: FINISH_MS, interval: 10 }).toBe(true);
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
      await callRunning(a);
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
      await callRunning(a);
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
        await callRunning(a);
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
    await callRunning(a);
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
      // Back at its own event: a call on it is made (rule B).
      expect(await evaluate('yes()', await frameOf(a))).toMatchObject({ success: true, body: { result: 'true' } });
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^U2 passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // ---- S2c: rules A, B and C (R8 of the design), B4, B5, and the review's mutants ----

  /** The id of a thread's frame in the given method (`Class.method`). */
  async function frameIn(threadId: number, method: string): Promise<number> {
    const stack = await client.request('stackTrace', { threadId }) as DebugProtocol.StackTraceResponse;
    expect(stack.success, JSON.stringify(stack)).toBe(true);
    const frame = stack.body.stackFrames.find(f => f.name.startsWith(method));
    expect(frame, `${method} on thread ${threadId}: ${JSON.stringify(stack.body.stackFrames.map(f => f.name))}`).toBeDefined();
    return frame!.id;
  }

  /** No stopped event on this thread since the marker. */
  function stopsOn(threadId: number, since: number): DebugProtocol.StoppedEvent[] {
    return eventsSince<DebugProtocol.StoppedEvent>(client, since, 'stopped').filter(stop => stop.body.threadId === threadId);
  }

  // Rule A (B1): A is at the stop its continued call left (callStop,
  // reported again); U2's condition needs a call. No call is made: the
  // condition is not evaluated and U2 stops through S1's slots, and the
  // next continue releases both. In S2b the condition's call ran, outlived
  // its bound and overwrote A's record: A stayed suspended, unreported.
  for (const policy of ['thread', 'all']) {
    it(`attach: rule A: while thread A is at the stop its ${policy}-policy call left, another thread's method-calling condition makes no call; it stops, and a continue releases both`, async () => {
      const { a, frame } = await castHoldA('attach', `rule-a-${policy}`, [
        { line: BPA, suspendPolicy: policy }, { line: BPS, condition: 'busyMs(3000) == 3000', suspendPolicy: 'thread' }
      ]);
      const answered = evaluateLater('spin()', frame);
      await callRunning(a);
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
      go('release');
      expect(await answered).toMatchObject({ success: true, body: { result: '42' } });
      await expectReReported(a, beforeContinue);
      expect(await suspensionState()).toMatchObject({ call: 0, callStop: a, calls: 1 });
      const beforeU = client.frames.length;
      go('go-U2');
      const u = await threadNamed('U2');
      const [uStop] = await stopsAfter(beforeU);
      expect(uStop.body).toMatchObject({ reason: 'breakpoint', threadId: u, allThreadsStopped: false });
      expect(uStop.body.description).toMatch(new RegExp(`^Condition busyMs\\(3000\\) == 3000 was not evaluated: thread ${a} is still at`
        + ` the stop its earlier method call left \\(reported again when that call returned\\); a continue releases it with the other`
        + ` stops, after which a call can be made\\. Stopped here instead of passing the breakpoint\\.$`));
      expect(await suspensionState()).toMatchObject({ call: 0, callStop: a, held: u, calls: 1 });
      await expectAtReportedStop(u, BPS);
      await expectAtReportedStop(a, BPA);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await waitForOut(/^U2 passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // Rule B (B2): a thread that no stop event of its own holds is not lent
  // to a call: another thread at A's all-threads stop (2a), or any thread at
  // a pause that suspended (2b). Declined at once; a continue then releases
  // it like every other thread. In S2b the call was made and JDWP refused
  // it; a continue before that refusal was processed compensated the
  // thread, which then stayed suspended and was falsely reported "back at
  // its stop". The knob holds the processing for 1.5 s to make that order.
  for (const variant of ['another thread\'s all-threads stop', 'a pause of every thread'] as const) {
    it(`attach: rule B: an evaluate needing a call on a thread held by ${variant} is declined before any call; a continue releases it and nothing is reported on it`, async () => {
      const pauseAll = variant === 'a pause of every thread';
      const { a } = await castHoldA('attach', `rule-b-${pauseAll ? 'pause' : 'all'}`,
        [{ line: BPA, suspendPolicy: pauseAll ? 'thread' : 'all' }], ['-Djdibridge.callProcessDelayMs=1500']);
      if (pauseAll) {
        const beforePause = client.frames.length;
        expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
        await stopsAfter(beforePause);
        expect((await suspensionState()).owedAll).toBe(1);
      }
      const main = await threadNamed('main');
      const calls = (await suspensionState()).calls;
      const mainFrame = await frameIn(main, 'Cast.main');
      const answered = evaluateLater('yes()', mainFrame);
      await new Promise(resolve => setTimeout(resolve, 300));
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      const answer = await answered;
      expect(answer.success, JSON.stringify(answer)).toBe(false);
      expect(answer.message).toMatch(new RegExp(`^Not evaluated: thread ${main} was not stopped by an event of its own`));
      // Answered before the continue was sent: no call was made to wait for.
      expect(client.frames.indexOf(answer)).toBeLessThan(beforeContinue);
      expect((await suspensionState()).calls).toBe(calls);
      await waitForOut(/^A passed$/m);
      await new Promise(resolve => setTimeout(resolve, 2_000));
      expect(stopsOn(main, beforeContinue)).toEqual([]);
      await expectEveryTick();
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // Rule B, the other side: a pause of every thread that suspends nothing
  // (every thread already stopped) leaves the event thread at its own event:
  // a call on it is made, as main makes it.
  it('attach: rule B: at an all-threads stop, a pause that suspends nothing leaves the stopped thread able to make a call', async () => {
    const { a, frame } = await castHoldA('attach', 'rule-b-pause-noop', [{ line: BPA, suspendPolicy: 'all' }]);
    const beforePause = client.frames.length;
    expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
    await stopsAfter(beforePause);
    expect((await suspensionState()).owedAll).toBe(1);
    expect(await evaluate('yes()', frame)).toMatchObject({ success: true, body: { result: 'true' } });
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // Rule B declines nothing main answers: a method call evaluates at every
  // stop a thread reaches by an event of its own.
  it('attach: rule B: a method call evaluates at an all-threads breakpoint, after next, stepIn and stepOut, at an uncaught exception and at a function breakpoint', async () => {
    await run('attach', 'Stops', [{ line: lineOf('Stops', 'BPM'), suspendPolicy: 'all' }], []);
    expect(await client.request('setFunctionBreakpoints', { breakpoints: [{ name: 'Stops.h' }] })).toMatchObject({ success: true });
    const [first] = await stopsAfter(0);
    const main = first.body.threadId!;
    const evaluatesAt = async (where: string, threadId: number) => {
      const answer = await evaluate('yes()', await frameOf(threadId));
      expect(answer, `${where}: ${JSON.stringify(answer)}`).toMatchObject({ success: true, body: { result: 'true' } });
    };
    await evaluatesAt('breakpoint', main);
    for (const step of ['next', 'stepIn', 'stepOut'] as const) {
      const before = client.frames.length;
      expect(await client.request(step, { threadId: main })).toMatchObject({ success: true });
      const [stop] = await stopsAfter(before);
      expect(stop.body).toMatchObject({ reason: 'step', threadId: main, allThreadsStopped: true });
      await evaluatesAt(step, main);
    }
    expect(await client.request('setExceptionBreakpoints', { filters: ['uncaught'] })).toMatchObject({ success: true });
    let before = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    const [thrown] = await stopsAfter(before);
    expect(thrown.body).toMatchObject({ reason: 'exception' });
    await evaluatesAt('exception', thrown.body.threadId!);
    expect(await client.request('setExceptionBreakpoints', { filters: [] })).toMatchObject({ success: true });
    before = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    const [atH] = await stopsAfter(before);
    expect(atH.body).toMatchObject({ reason: 'function breakpoint', threadId: main });
    await evaluatesAt('function breakpoint', main);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^h 21$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // R9 (G1): a thread paused alone is not at an event of its own: declined
  // before any call (the worker's call count does not move).
  it('attach: rule B: an evaluate needing a call on a thread paused alone is declined before any call is made', async () => {
    await castHoldA('attach', 'rule-b-pause-one', [BPA]);
    const main = await threadNamed('main');
    const before = client.frames.length;
    expect(await client.request('pause', { threadId: main })).toMatchObject({ success: true });
    await stopsAfter(before);
    expect(await suspensionState()).toMatchObject({ owedAll: 0, paused: [main] });
    const calls = (await suspensionState()).calls;
    const answer = await evaluate('yes()', await frameIn(main, 'Cast.main'));
    expect(answer.success, JSON.stringify(answer)).toBe(false);
    expect(answer.message).toMatch(new RegExp(`^Not evaluated: thread ${main} was not stopped by an event of its own`));
    expect((await suspensionState()).calls).toBe(calls);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // B4 and rule B's measured fact: a second call on the thread at its
  // callStop is made (JDWP keeps the thread at its own event, through the
  // compensation too); a continue while it is out retires the ids of the
  // re-reported stop, as the re-report says.
  for (const policy of ['thread', 'all']) {
    it(`attach: B4: a second call on a ${policy}-policy stop that survived a continue is made, and a continue during it refuses the ids read before it`, async () => {
      const { a, frame } = await castHoldA('attach', `b4-${policy}`, [{ line: BPA, suspendPolicy: policy }]);
      const first = evaluateLater('slow(1500)', frame);
      await callRunning(a);
      const beforeContinue = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
      expect(await first).toMatchObject({ success: true, body: { result: '7' } });
      await expectReReported(a, beforeContinue);
      const frame2 = await frameOf(a);
      const second = evaluateLater('slow(1500)', frame2);
      await callRunning(a);
      expect((await suspensionState()).call).toBe(a);
      const beforeSecond = client.frames.length;
      expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
      expect(await second).toMatchObject({ success: true, body: { result: '7' } });
      await expectReReported(a, beforeSecond);
      expectRefused(await client.request('scopes', { frameId: frame2 }));
      expect(await localNames(await frameOf(a))).toEqual(expect.arrayContaining(['who', 'mark']));
      expect(programOut()).not.toMatch(/^A passed$/m);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // B5: the timed-out condition's stop on a thread-policy line says what
  // holds the other threads: A's held stop, or a pause of every thread made
  // while the condition's call was out.
  for (const others of ['a held stop', 'a pause of every thread'] as const) {
    it(`attach: B5: a thread-policy condition stop reported mid-call says what holds the other threads: ${others}`, async () => {
      const pauseAll = others === 'a pause of every thread';
      const { a } = await castHoldA('attach', `b5-${pauseAll ? 'pause' : 'held'}`,
        [BPA, { line: BPS, condition: 'busyMs(3000) == 3000', suspendPolicy: 'thread' }]);
      const before = client.frames.length;
      go('go-U2');
      const u = await threadNamed('U2');
      if (pauseAll) {
        await callRunning(u);
        expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
      }
      let uStop: DebugProtocol.StoppedEvent | undefined;
      await expect.poll(() => {
        uStop = stopsOn(u, before).find(stop => /was not evaluated/.test(String(stop.body.description ?? '')));
        return uStop !== undefined;
      }, { timeout: FINISH_MS }).toBe(true);
      expect(uStop!.body).toMatchObject({ allThreadsStopped: false });
      expect(uStop!.body.description).toMatch(new RegExp(`Thread ${u} is inside that call, not at the breakpoint .*`
        + (pauseAll ? ' The other threads are stopped as well: a stop or pause of every thread holds them\\.$'
          : ` Thread ${a} stays at its stop or pause; the other threads run\\.$`)));
      if (pauseAll) {
        // The pause holds U2 inside its call too: the continue releases it.
        const beforeContinue = client.frames.length;
        expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
        await waitForOut(/^A passed$/m);
        await expectReReported(u, beforeContinue);
      } else {
        await expect.poll(() => stopsOn(u, before).some(stop => /^Back at its stop/.test(String(stop.body.description ?? ''))),
          { timeout: FINISH_MS }).toBe(true);
      }
      await expectAtReportedStop(u, BPS);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await waitForOut(/^U2 passed$/m);
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

  // Rule B: a pause of every thread that suspends (here A's call was
  // running) is no thread's own event: the event threads are cleared; A is
  // reported back at its stop once its call returns after the continue.
  it('attach: rule B: a pause that suspends during a call clears the event threads; the call\'s thread is re-reported once', async () => {
    const { a, frame } = await castHoldA('attach', 'rule-b-pause-in-call', [{ line: BPA, suspendPolicy: 'all' }]);
    expect((await suspensionState()).allStopThreads).toEqual([a]);
    const answered = evaluateLater('spin()', frame);
    await callRunning(a);
    const beforePause = client.frames.length;
    expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
    await stopsAfter(beforePause);
    expect(await suspensionState()).toMatchObject({ owedAll: 2, allStopThreads: [] });
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
    await expectEveryTick();
    go('release');
    expect(await answered).toMatchObject({ success: true, body: { result: '42' } });
    await expectReReported(a, beforeContinue);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // R10 (G3): the kept thread's call is out at a continue: its stop moves
  // into callStop; it is not promoted while its call is out, and it is
  // reported back at its stop when the call returns.
  it('attach: G3: a continue while the kept thread\'s call is out leaves it at its stop, reported when the call returns', async () => {
    const { a } = await castHoldA('attach', 'g3', [BPA, BPS]);
    go('go-U2');
    const u = await threadNamed('U2');
    await expect.poll(async () => (await suspensionState()).kept, { timeout: FINISH_MS }).toBe(u);
    const answered = evaluateLater('slow(1500)', await frameOf(u));
    await callRunning(u);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true, body: { allThreadsContinued: false } });
    await expectSaid(beforeContinue, new RegExp(`Thread ${u} is inside the method call made for slow\\(1500\\)`));
    await waitForOut(/^A passed$/m);
    expect(await answered).toMatchObject({ success: true, body: { result: '7' } });
    await expectReReported(u, beforeContinue);
    expect(stopsOn(u, beforeContinue)).toHaveLength(1);
    await expectAtReportedStop(u, BPS);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^U2 passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // R11 (G4): every thread is suspended by an all-threads line whose
  // condition's call has returned but is not processed yet (the knob), and
  // nothing is recorded: a continue then must not resume every thread.
  it('attach: G4: a continue while every thread is held by a condition still being evaluated resumes nothing; the stop is then real', async () => {
    castRun('g4', 'attach');
    // The knob (700 ms) is under the condition's bound (1500 ms): the
    // condition is evaluated, true, and its stop is an ordinary one.
    await run('attach', 'Cast', [{ line: BPA, condition: 'yes()', suspendPolicy: 'all' }], [castDir], EVALUATE_BOUND_MS,
      ['-Djdibridge.callProcessDelayMs=700']);
    const a = await threadNamed('A');
    await expect.poll(async () => (await suspensionState()).call, { timeout: FINISH_MS, interval: 20 }).toBe(a);
    expect(eventsSince(client, 0, 'stopped')).toHaveLength(0);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    const [stop] = await stopsAfter(beforeContinue);
    expect(stop.body).toMatchObject({ reason: 'breakpoint', threadId: a, allThreadsStopped: true });
    expect(stop.body.description).toBeUndefined();
    await expectAtReportedStop(a, BPA);
    expect(programOut()).not.toMatch(/^A passed$/m);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // R12 (G5): the re-report of a stop owned by a stop of every thread
  // carries that stop's reason: here a step.
  it('attach: G5: a step stop that survived a continue during a call is re-reported as a step', async () => {
    const { a } = await castHoldA('attach', 'g5', [BPA]);
    const beforeStep = client.frames.length;
    expect(await client.request('next', { threadId: a })).toMatchObject({ success: true });
    const [stepped] = await stopsAfter(beforeStep);
    expect(stepped.body).toMatchObject({ reason: 'step', threadId: a, allThreadsStopped: true });
    const answered = evaluateLater('slow(1500)', await frameOf(a));
    await callRunning(a);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
    expect(await answered).toMatchObject({ success: true, body: { result: '7' } });
    const again = await expectReReported(a, beforeContinue);
    expect(again.body.reason).toBe('step');
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // R14 (R5): the delay knob is a test knob: without --debug it is ignored.
  it('attach: the call-start, call-processing and session-end delays are ignored without --debug', async () => {
    const { frame } = await castHoldA('attach', 'knob-off', [BPA, { line: BPS, condition: 'busyMs(2500) == 2500', suspendPolicy: 'thread' }],
      ['-Djdibridge.callStartDelayMs=3000', '-Djdibridge.callProcessDelayMs=3000', '-Djdibridge.vmEndDelayMs=3000',
        '-Djdibridge.conditionRecordDelayMs=3000'], EVALUATE_BOUND_MS, false);
    const { value, ms } = await timed(() => evaluate('yes()', frame));
    expect(value).toMatchObject({ success: true, body: { result: 'true' } });
    expect(ms).toBeLessThan(1_500);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    // A condition whose call outlives its bound (1.5 s) is reported at the
    // bound, not 3 s after it.
    const beforeU = client.frames.length;
    const went = performance.now();
    go('go-U2');
    await expect.poll(() => eventsSince(client, beforeU, 'stopped').length, { timeout: FINISH_MS, interval: 20 }).toBeGreaterThan(0);
    expect(performance.now() - went).toBeLessThan(CONDITION_BOUND_MS + 2_000);
    // The VM's end is said at once (#1591's knob is a test knob too).
    const killedAt = client.frames.length;
    const exited = once(jvm!, 'exit');
    jvm!.kill('SIGKILL');
    await exited;
    // From the JVM's exit: how long the OS takes to kill it is not the bridge's.
    const ended = performance.now();
    await expect.poll(() => client.frames.slice(killedAt).some(m => m.type === 'event' && (m as DebugProtocol.Event).event === 'terminated'),
      { timeout: FINISH_MS, interval: 20 }).toBe(true);
    expect(performance.now() - ended).toBeLessThan(2_000);
  }, TEST_TIMEOUT_MS);

  // R16 (rule C, G6): the VM dies after an evaluate's bound answered it and
  // before the worker processed its call's return (the knob): the
  // evaluate stays answered once, and nothing is said after "terminated".
  it('attach: rule C: the VM ending during a call whose bound has answered leaves the evaluate answered once and says nothing after terminated', async () => {
    const { frame } = await castHoldA('attach', 'rule-c-death', [BPA], ['-Djdibridge.callProcessDelayMs=1500'], 500);
    const started = performance.now();
    const answer = await evaluate('yes()', frame);
    expect(answer.success, JSON.stringify(answer)).toBe(false);
    expect(answer.message).toMatch(/did not return within 500 ms/);
    const exited = once(jvm!, 'exit');
    jvm!.kill('SIGKILL');
    await exited;
    let terminatedAt = -1;
    await expect.poll(() => {
      terminatedAt = client.frames.findIndex(m => m.type === 'event' && (m as DebugProtocol.Event).event === 'terminated');
      return terminatedAt;
    }, { timeout: FINISH_MS }).toBeGreaterThanOrEqual(0);
    // Past the worker's processing of the return, and a margin.
    await new Promise(resolve => setTimeout(resolve, Math.max(0, started + 1_500 + 1_000 - performance.now())));
    expect(client.frames.slice(terminatedAt + 1).map(describeFrame)).toEqual([]);
    expect(client.frames.filter(m => m.type === 'response'
      && (m as DebugProtocol.Response).request_seq === answer.request_seq)).toHaveLength(1);
  }, TEST_TIMEOUT_MS);

  // ---- #1591: the VM going away while a call is out ----
  // The call fails at once when the VM goes; the event loop ends the session
  // when it sees the death. The knob holds the event loop's end for 1.5 s,
  // so the call thread processes the failed call first: the order the
  // review saw in 1 of 6 trials. Whatever was out, nothing is said about the
  // call or the thread before "terminated", and an evaluate still waiting is
  // answered that the session ended.
  const VM_END_DELAY = '-Djdibridge.vmEndDelayMs=1500';
  // A bound that cannot pass while a case sets up: those cases are about the
  // VM dying before it (finding 6 of the j3 review).
  const NO_BOUND_MS = 30_000;
  type DeathCase = {
    name: string; boundMs: number; condition: boolean; continueFirst: boolean; pastBound: boolean;
    expression?: string; props?: string[]; returnedFirst?: boolean; recordLate?: boolean;
  };
  const DEATH_CASES: DeathCase[] = [
    { name: 'an evaluate before its bound', boundMs: NO_BOUND_MS, condition: false, continueFirst: false, pastBound: false },
    { name: 'an evaluate past its bound', boundMs: 500, condition: false, continueFirst: false, pastBound: true },
    { name: 'an evaluate whose thread\'s stop survived a continue', boundMs: NO_BOUND_MS, condition: false, continueFirst: true, pastBound: false },
    { name: 'a condition before its bound', boundMs: NO_BOUND_MS, condition: true, continueFirst: false, pastBound: false,
      props: [`-Djdibridge.conditionBoundMs=${NO_BOUND_MS}`] },
    { name: 'a condition whose stop was reported mid-call', boundMs: NO_BOUND_MS, condition: true, continueFirst: false, pastBound: true },
    // j3 review finding 2: the call returned a reference; its processing (the
    // knob, 2 s) comes after the VM died, and reading the value needs the VM.
    { name: 'an evaluate whose call returned a reference, read after the VM died', boundMs: NO_BOUND_MS, condition: false,
      continueFirst: true, pastBound: false, expression: 'who.toUpperCase()', returnedFirst: true,
      props: ['-Djdibridge.callProcessDelayMs=2000', '-Djdibridge.vmEndDelayMs=5000'] },
    // j4 review Minor 1: the call returned a primitive; the knob holds its
    // processing 3 s; the VM dies; the evaluate's bound (1.5 s) finds it gone
    // and answers. The late processing must then say nothing either.
    { name: 'an evaluate whose bound found the VM gone before its return was processed', boundMs: 1_500, condition: false,
      continueFirst: false, pastBound: false, expression: 'yes()', returnedFirst: true,
      props: ['-Djdibridge.callProcessDelayMs=3000', '-Djdibridge.vmEndDelayMs=6000'] },
    // j3 review finding 1: the condition's bound passed; its stop is recorded
    // 3 s later (the knob); the VM dies in between, and the failed call is
    // processed before the record.
    { name: 'a condition whose bound passed, the VM dying before its stop is recorded', boundMs: NO_BOUND_MS, condition: true,
      continueFirst: false, pastBound: false, recordLate: true,
      props: ['-Djdibridge.conditionRecordDelayMs=3000', '-Djdibridge.vmEndDelayMs=5000'] }
  ];
  for (const death of DEATH_CASES) {
    it(`attach: #1591: the VM dying during ${death.name} says nothing about the call before terminated`, async () => {
      let answered: Promise<DebugProtocol.EvaluateResponse> | undefined;
      let caller: number;
      const props = [VM_END_DELAY, ...(death.props ?? [])];
      if (death.condition) {
        // No other stop: a condition that failed would be reported at once.
        castRun(`death-${DEATH_CASES.indexOf(death)}`, 'attach');
        await run('attach', 'Cast', [{ line: BPS, condition: 'busyMs(8000) == 8000', suspendPolicy: 'thread' }], [castDir],
          death.boundMs, props);
        await expectEveryTick();
        const before = client.frames.length;
        go('go-U2');
        caller = await threadNamed('U2');
        await callRunning(caller);
        if (death.pastBound) {
          await expect.poll(() => stopsOn(caller, before).some(stop => /inside that call/.test(String(stop.body.description ?? ''))),
            { timeout: FINISH_MS }).toBe(true);
        }
        if (death.recordLate) {
          // The bound has passed and the stop is not recorded yet.
          await expect.poll(async () => (await suspensionState()).callBoundPassed, { timeout: FINISH_MS, interval: 20 }).toBe(true);
          expect(stopsOn(caller, before)).toEqual([]);
        }
      } else {
        const { a, frame } = await castHoldA('attach', `death-${DEATH_CASES.indexOf(death)}`, [BPA], props, death.boundMs);
        caller = a;
        answered = evaluateLater(death.expression ?? 'spin()', frame);
        if (death.returnedFirst) {
          // The call returns at once; the knob holds its processing.
          await expect.poll(async () => (await suspensionState()).call, { timeout: FINISH_MS, interval: 20 }).toBe(a);
          await new Promise(resolve => setTimeout(resolve, 300));
        } else {
          await callRunning(a);
        }
        if (death.continueFirst) {
          const beforeContinue = client.frames.length;
          expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
          // Its notice comes after its answer: read it before the death's marker.
          await expectSaid(beforeContinue, new RegExp(`thread ${a} stays at its stop and is reported there when the call returns`));
        }
        if (death.pastBound) {
          expect((await answered).message).toMatch(/did not return within 500 ms/);
        }
      }
      const killedAt = client.frames.length;
      lastMarker = killedAt;
      const exited = once(jvm!, 'exit');
      // The JVM dies: SIGKILL (on Linux a SIGTERM's orderly shutdown waits
      // while a debugger's call is out on one of its threads).
      jvm!.kill('SIGKILL');
      await exited;
      if (answered && !death.pastBound) {
        expect(await answered).toMatchObject({ success: false, message: 'Not evaluated: the session ended during the call.' });
      }
      let terminatedAt = -1;
      await expect.poll(() => {
        terminatedAt = client.frames.findIndex((m, i) => i >= killedAt && m.type === 'event' && (m as DebugProtocol.Event).event === 'terminated');
        return terminatedAt;
      }, { timeout: FINISH_MS }).toBeGreaterThanOrEqual(0);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      const said = client.frames.slice(killedAt).filter(m => m.type === 'event').map(m => m as DebugProtocol.Event)
        .filter(e => e.event === 'stopped'
          || (e.event === 'output' && /returned after|returned just after|Back at its stop|at its stop/.test(String((e.body as { output?: string }).output ?? ''))));
      expect(said.map(describeFrame), `caller ${caller}`).toEqual([]);
      expect(client.frames.slice(killedAt).filter(m => m.type === 'event' && (m as DebugProtocol.Event).event === 'terminated')).toHaveLength(1);
    }, TEST_TIMEOUT_MS);
  }

  // j3 review finding 4: once the VM is gone, a stackTrace says the session
  // ended, never an empty stack or that the thread is not the program's.
  it('attach: #1587: a stackTrace after the VM died answers that the session ended', async () => {
    const { a } = await castHoldA('attach', 'stack-vm-gone', [BPA]);
    const killedAt = client.frames.length;
    const exited = once(jvm!, 'exit');
    jvm!.kill('SIGKILL');
    await exited;
    await expect.poll(() => client.frames.slice(killedAt).some(m => m.type === 'event' && (m as DebugProtocol.Event).event === 'terminated'),
      { timeout: FINISH_MS, interval: 20 }).toBe(true);
    const stack = await client.request('stackTrace', { threadId: a }, 5_000);
    expect(stack.success, JSON.stringify(stack)).toBe(false);
    expect(stack.message).toBe(`Thread ${a}'s frames cannot be read: the session ended, and the debugger is no longer connected to the program.`);
  }, TEST_TIMEOUT_MS);

  // ---- #1587: a stack is the requested thread's, or an answer that says why not ----
  it('attach: #1587: a stackTrace for a running thread answers that it is running, never another thread\'s frames', async () => {
    const { a } = await castHoldA('attach', 'stack-running', [BPA]);
    const u = await threadNamed('U1');
    const stack = await client.request('stackTrace', { threadId: u }) as DebugProtocol.StackTraceResponse;
    expect(stack.success, JSON.stringify(stack)).toBe(false);
    expect(stack.message).toBe(`Thread ${u} is not suspended: it is running, and a running thread's frames cannot be read.`
      + ' They can be read while it is stopped (a breakpoint, a step or a pause).');
    expect(stack.body?.stackFrames).toBeUndefined();
    // The stopped thread's own stack still reads.
    expect((await topFrame(a)).line).toBe(BPA);
    const gone = await client.request('stackTrace', { threadId: 987_654_321 });
    expect(gone.success, JSON.stringify(gone)).toBe(false);
    expect(gone.message).toBe('Thread 987654321 is not a thread of the program: it has ended, or the id is not one the threads request gave.');
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  it('attach: #1587: at a stop of every thread, another thread\'s stackTrace reads that thread\'s own frames', async () => {
    const { a } = await castHoldA('attach', 'stack-all', [{ line: BPA, suspendPolicy: 'all' }]);
    const u = await threadNamed('U1');
    const stack = await client.request('stackTrace', { threadId: u }) as DebugProtocol.StackTraceResponse;
    expect(stack.success, JSON.stringify(stack)).toBe(true);
    const names = stack.body.stackFrames.map(f => f.name);
    expect(names, JSON.stringify(names)).toContain('Cast.await');
    expect(names).not.toContain('Cast.held');
    expect((await topFrame(a)).line).toBe(BPA);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // #1587, the issue's own shape: main has ended, so the old retry found no
  // main and answered the stopped thread's frames under the running thread's id.
  it('attach: #1587: with main ended, a stackTrace for a running thread is not answered with the stopped thread\'s frames', async () => {
    await run('attach', 'Orphan', [lineOf('Orphan', 'BPA')], []);
    const [stop] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(stop.body).toMatchObject({ threadId: a });
    const threads = (await client.request('threads') as DebugProtocol.ThreadsResponse).body.threads;
    expect(threads.map(t => t.name)).not.toContain('main');
    const w = await threadNamed('W');
    const stack = await client.request('stackTrace', { threadId: w }) as DebugProtocol.StackTraceResponse;
    expect(stack.success, JSON.stringify(stack)).toBe(false);
    expect(stack.message).toMatch(new RegExp(`^Thread ${w} is not suspended: it is running`));
    expect((await topFrame(a)).line).toBe(lineOf('Orphan', 'BPA'));
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
  }, TEST_TIMEOUT_MS);

  // #1592: a pause of every thread that lands after a call is marked out
  // and before the call thread has let its thread run (the knob holds the
  // start 1.5 s). Every thread is stopped then, so the pause suspends
  // nothing; the call then runs; a continue lets the others run, the
  // thread is reported back at its stop once its call returns, and nothing
  // is left suspended.
  it('attach: #1592: a pause between a call being marked out and its start suspends nothing; the call runs, and every later answer holds', async () => {
    const { a, frame } = await castHoldA('attach', 'pause-before-start', [{ line: BPA, suspendPolicy: 'all' }],
      ['-Djdibridge.callStartDelayMs=1500']);
    const answered = evaluateLater('spin()', frame);
    await expect.poll(async () => (await suspensionState()).call, { timeout: FINISH_MS, interval: 20 }).toBe(a);
    expect((await suspensionState()).threads.find(thread => thread.id === a)?.suspendCount).toBe(1);
    const beforePause = client.frames.length;
    expect(await client.request('pause', { threadId: 0 })).toMatchObject({ success: true });
    const [paused] = await stopsAfter(beforePause);
    expect(paused.body).toMatchObject({ reason: 'pause' });
    console.log(`[method-calls] #1592 pause before the call's start: ${JSON.stringify(paused.body)}`);
    expect(await suspensionState()).toMatchObject({ call: a, owedAll: 1, allStopThreads: [a] });
    await callRunning(a);
    const main = await threadNamed('main');
    expect((await suspensionState()).threads.find(thread => thread.id === main)?.suspendCount).toBe(1);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true, body: { allThreadsContinued: false } });
    await expectEveryTick();
    go('release');
    expect(await answered).toMatchObject({ success: true, body: { result: '42' } });
    await expectReReported(a, beforeContinue);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // #1582: a DAP round trip to the bridge carries no Nagle wait. On Linux a
  // message the bridge wrote as header then body waited, before the fix, for
  // the client's delayed ACK (about 40 ms per message).
  it('attach: #1582: a request to the bridge is answered without a Nagle wait', async () => {
    await castHoldA('attach', 'round-trip', [BPA]);
    const times: number[] = [];
    for (let i = 0; i < 50; i++) {
      const { value, ms } = await timed(() => client.request('threads'));
      expect(value.success).toBe(true);
      times.push(ms);
    }
    times.sort((x, y) => x - y);
    const median = times[Math.floor(times.length / 2)];
    console.log(`[method-calls] #1582 threads round trip over 50: median ${median.toFixed(1)} ms, max ${times[times.length - 1].toFixed(1)} ms`);
    expect(median).toBeLessThan(20);
    // Two messages back to back (a pause's stopped event, then its answer):
    // the second must not wait behind the first's ACK either.
    const pauses: number[] = [];
    for (let i = 0; i < 20; i++) {
      const { value, ms } = await timed(() => client.request('pause', { threadId: 0 }));
      expect(value.success).toBe(true);
      pauses.push(ms);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
    }
    pauses.sort((x, y) => x - y);
    const pauseMedian = pauses[Math.floor(pauses.length / 2)];
    console.log(`[method-calls] #1582 pause round trip over 20: median ${pauseMedian.toFixed(1)} ms, max ${pauses[pauses.length - 1].toFixed(1)} ms`);
    expect(pauseMedian).toBeLessThan(20);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // ---- #1563: a line breakpoint stops at the line in every method that has code on it ----

  /** Every stop until the program has been quiet for `quietMs`: "<top frame name>" each, continuing each. */
  async function everyStop(quietMs = 2_000, limit = 20): Promise<Array<{ name: string; line: number; description?: string; frame: number }>> {
    const seen: Array<{ name: string; line: number; description?: string; frame: number }> = [];
    let consumed = 0;
    for (let i = 0; i < limit; i++) {
      const arrived = await expect.poll(() => eventsSince(client, consumed, 'stopped').length, { timeout: quietMs, interval: 20 })
        .toBeGreaterThan(0).then(() => true, () => false);
      if (!arrived) break;
      const stop = eventsSince<DebugProtocol.StoppedEvent>(client, consumed, 'stopped')[0];
      consumed = client.frames.indexOf(stop) + 1;
      const top = await topFrame(stop.body.threadId!);
      seen.push({ name: top.name, line: top.line, description: stop.body.description, frame: top.id });
      expect(await client.request('continue', {})).toMatchObject({ success: true });
    }
    return seen;
  }

  type LineRequest = { source: string; id: number | null; type: string; line: number; loader: string; enabled: boolean };
  async function lineRequests(): Promise<LineRequest[]> {
    const response = await client.request('jdiBreakpointState') as DebugProtocol.Response;
    expect(response, JSON.stringify(response)).toMatchObject({ success: true });
    return (response.body as { lineRequests: LineRequest[] }).lineRequests;
  }

  it('attach: #1563: a one-line lambda stops in the enclosing method and in the lambda body on each call, under one breakpoint', async () => {
    const line = lineOf('Lambdas', 'LAMBDA');
    await setBreakpointsBeforeRun('Lambdas', [{ line, suspendPolicy: 'all' }]);
    const stops = await everyStop();
    expect(stops.map(stop => stop.name)).toEqual([
      'Lambdas.main', expect.stringMatching(/^Lambdas\.lambda\$main\$\d+$/), expect.stringMatching(/^Lambdas\.lambda\$main\$\d+$/),
      expect.stringMatching(/^Lambdas\.lambda\$main\$\d+$/)
    ]);
    expect(new Set(stops.map(stop => stop.line))).toEqual(new Set([line]));
    // One breakpoint: one id on each of its requests, one per method.
    const requests = (await lineRequests()).filter(request => request.line === line);
    expect(requests).toHaveLength(2);
    expect(new Set(requests.map(request => request.id)).size).toBe(1);
    // A hot reload plants it again per method (#1562's per-copy re-plant).
    const reloaded = await client.request('redefineClasses', { classesDir: work, sinceTimestamp: 0 });
    expect(reloaded, JSON.stringify(reloaded)).toMatchObject({ success: true });
    const again = (await lineRequests()).filter(request => request.line === line);
    expect(again).toHaveLength(2);
    expect(new Set(again.map(request => request.id))).toEqual(new Set(requests.map(request => request.id)));
    // Removing the breakpoint removes every request.
    await setBreakpoints('Lambdas', []);
    expect((await lineRequests()).filter(request => request.line === line)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: a hot reload plants a lambda line\'s breakpoint again in each method: one request per method, both stop after it, counted as one breakpoint', async () => {
    const line = lineOf('LambdaLoop', 'LOOP');
    await setBreakpointsBeforeRun('LambdaLoop', [{ line, suspendPolicy: 'all' }]);
    let at = 0;
    /** The next `n` stops' top frame names; continues each but the last when `holdLast`. */
    const nextStops = async (n: number, holdLast: boolean): Promise<string[]> => {
      const names: string[] = [];
      for (let i = 0; i < n; i++) {
        await expect.poll(() => eventsSince(client, at, 'stopped').length, { timeout: 15_000, interval: 20 }).toBeGreaterThan(0);
        const stop = eventsSince<DebugProtocol.StoppedEvent>(client, at, 'stopped')[0];
        at = client.frames.indexOf(stop) + 1;
        const top = await topFrame(stop.body.threadId!);
        expect(top.line).toBe(line);
        names.push(top.name);
        if (!(holdLast && i === n - 1)) expect(await client.request('continue', {})).toMatchObject({ success: true });
      }
      return names;
    };
    const lambda = expect.stringMatching(/^LambdaLoop\.lambda\$pass\$\d+$/);
    expect(await nextStops(2, true)).toEqual(['LambdaLoop.pass', lambda]);
    const requests = (await lineRequests()).filter(request => request.line === line);
    expect(requests).toHaveLength(2);
    // Paused in the lambda: the reload makes this call's frames obsolete; the next call runs the new code.
    const reloaded = await client.request('redefineClasses', { classesDir: work, sinceTimestamp: 0 }) as DebugProtocol.Response;
    expect(reloaded, JSON.stringify(reloaded)).toMatchObject({ success: true });
    // replantedBreakpoints counts breakpoints planted again on a redefined copy, not requests:
    // this line's one breakpoint, planted in its two methods, is 1.
    expect((reloaded.body as { replantedBreakpoints: number }).replantedBreakpoints).toBe(1);
    const again = (await lineRequests()).filter(request => request.line === line);
    expect(again).toHaveLength(2);
    expect(new Set(again.map(request => request.id))).toEqual(new Set(requests.map(request => request.id)));
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    // The obsolete call finishes without a stop; the next call stops in both methods again.
    expect(await nextStops(2, false)).toEqual(['LambdaLoop.pass', lambda]);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: an anonymous class on one line stops in the enclosing method, the class\'s constructor and its run', async () => {
    await setBreakpointsBeforeRun('Lambdas', [{ line: lineOf('Lambdas', 'ANON'), suspendPolicy: 'all' }]);
    expect((await everyStop()).map(stop => stop.name)).toEqual(['Lambdas.main', 'Lambdas$1.<init>', 'Lambdas$1.run']);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: a loop header, two locations in one method, stops once per pass', async () => {
    const line = lineOf('Lambdas', 'HEADER');
    await setBreakpointsBeforeRun('Lambdas', [{ line, suspendPolicy: 'all' }]);
    // Three passes and the exit test: the condition, four times; the update's location is not planted.
    const stops = await everyStop();
    expect(stops.map(stop => `${stop.name}@${stop.line}`)).toEqual(Array(4).fill(`Lambdas.main@${line}`));
    expect((await lineRequests()).filter(request => request.line === line)).toHaveLength(1);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: a condition at a lambda location runs in the lambda\'s frame: its parameter, the captured local and this', async () => {
    const line = lineOf('Lambdas', 'INSTANCE');
    await setBreakpointsBeforeRun('Lambdas', [{ line, condition: 'x == 2 && bump == 5 && base == 10', suspendPolicy: 'all' }]);
    const stops = await everyStop();
    // The enclosing method has no `x`: the condition is not evaluated there,
    // and that stop says so; in the lambda it is true once, for x == 2.
    expect(stops.map(stop => stop.name)).toEqual(['Lambdas.viaInstance', expect.stringMatching(/^Lambdas\.lambda\$viaInstance\$\d+$/)]);
    expect(stops[0].description ?? '').toMatch(/^Condition x == 2 && bump == 5 && base == 10 was not evaluated: evaluating it in this frame failed \(.*x.*\)\. Stopped here instead of passing the breakpoint\.$/);
    expect(stops[1].description).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: what a lambda frame holds: the parameter, the captured local, and this (the enclosing instance)', async () => {
    const line = lineOf('Lambdas', 'INSTANCE');
    await setBreakpointsBeforeRun('Lambdas', [{ line, condition: 'x == 3', suspendPolicy: 'all' }]);
    // The enclosing stop (condition not evaluated there), then the lambda at x == 3: read it before continuing.
    await expect.poll(() => eventsSince(client, 0, 'stopped').length, { timeout: FINISH_MS }).toBeGreaterThan(0);
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await expect.poll(() => eventsSince(client, 0, 'stopped').length, { timeout: FINISH_MS }).toBeGreaterThan(1);
    const stop = eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped')[1];
    const top = await topFrame(stop.body.threadId!);
    expect(top.name).toMatch(/^Lambdas\.lambda\$viaInstance\$\d+$/);
    const names = await localNames(top.id);
    console.log(`[method-calls] #1563 lambda frame locals: ${JSON.stringify(names)}`);
    expect(names).toEqual(expect.arrayContaining(['x', 'bump']));
    expect(await evaluate('x + bump', top.id)).toMatchObject({ success: true, body: { result: '8' } });
    expect(await evaluate('this.base', top.id)).toMatchObject({ success: true, body: { result: '10' } });
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: while a thread-policy stop is held at a line\'s enclosing location, another thread at its lambda location is an arrival, not another breakpoint', async () => {
    const goFile = path.join(work, `relay-go-${Date.now()}`);
    await run('attach', 'Relay', [lineOf('Relay', 'JOB')], [goFile]);
    const [held] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(held.body.threadId).toBe(a);
    expect((await topFrame(a)).name).toBe('Relay.work');
    fs.writeFileSync(goFile, '');
    await waitForOut(/^B passed$/m);
    // B reached the line at both locations, the enclosing one and the lambda's: both counted, none kept.
    const state = await suspensionState();
    expect(state.kept).toBe(0);
    expect(eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped').filter(stop => stop.body.threadId !== a)).toEqual([]);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await expectSaid(beforeContinue, /2 other arrivals at it were observed and let run/);
    // A goes on into its own lambda: a stop of its own, on the same breakpoint.
    const [inLambda] = await stopsAfter(beforeContinue);
    expect(inLambda.body.threadId).toBe(a);
    expect((await topFrame(a)).name).toMatch(/^Relay\.lambda\$work\$\d+$/);
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // ---- #1563 round 2: a reported stop ends every pending step ----

  /** Send a step and answer the stop it ends on. */
  async function stepAndStop(command: 'next' | 'stepIn' | 'stepOut', threadId: number): Promise<DebugProtocol.StoppedEvent> {
    const before = client.frames.length;
    const answer = await client.request(command, { threadId });
    expect(answer, JSON.stringify(answer)).toMatchObject({ success: true });
    const [stop] = await stopsAfter(before);
    return stop;
  }

  /** No step request is left in the VM (the --debug probe reads the VM's own list). */
  async function expectNoStepRequest(): Promise<void> {
    expect((await suspensionState()).stepRequests).toEqual([]);
  }

  /** Clear the file's breakpoints, continue, and see the program end its run with no stop. */
  async function expectRunsToDone(mainClass: string, done: RegExp): Promise<void> {
    await setBreakpoints(mainClass, []);
    const before = client.frames.length;
    expect(await client.request('continue', {})).toMatchObject({ success: true });
    await waitForOut(done);
    expect(eventsSince(client, before, 'stopped')).toEqual([]);
  }

  it('attach: #1563: step_over from a breakpointed one-line lambda ends on the lambda\'s stop, and the next step_over is a step of its own', async () => {
    await setBreakpointsBeforeRun('Steps', [{ line: lineOf('Steps', 'LAMBDA'), suspendPolicy: 'all' }]);
    const [first] = await stopsAfter(0);
    const main = first.body.threadId!;
    expect((await topFrame(main)).name).toBe('Steps.main');
    const inLambda = await stepAndStop('next', main);
    expect(inLambda.body.reason).toBe('breakpoint');
    expect((await topFrame(main)).name).toMatch(/^Steps\.lambda\$main\$\d+$/);
    // The step ended on the breakpoint: its request is gone, and the next step is accepted.
    await expectNoStepRequest();
    const next = await stepAndStop('next', main);
    expect(['step', 'breakpoint']).toContain(next.body.reason);
    await expectRunsToDone('Steps', /^done 2$/m);
    await expectNoStepRequest();
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: step_over that ends on the lambda\'s breakpoint, then continue: the program runs on, with no step stop later', async () => {
    await setBreakpointsBeforeRun('Steps', [{ line: lineOf('Steps', 'LAMBDA'), suspendPolicy: 'all' }]);
    const [first] = await stopsAfter(0);
    const main = first.body.threadId!;
    expect((await stepAndStop('next', main)).body.reason).toBe('breakpoint');
    await expectNoStepRequest();
    await expectRunsToDone('Steps', /^done 2$/m);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: step_over across a call that stops at a breakpoint inside it, then step again: a step from the inner stop', async () => {
    await setBreakpointsBeforeRun('Steps', [{ line: lineOf('Steps', 'CALL'), suspendPolicy: 'all' }]);
    const [first] = await stopsAfter(0);
    const main = first.body.threadId!;
    await setBreakpoints('Steps', [
      { line: lineOf('Steps', 'CALL'), suspendPolicy: 'all' }, { line: lineOf('Steps', 'INSIDE'), suspendPolicy: 'all' }
    ]);
    const inside = await stepAndStop('next', main);
    expect(inside.body.reason).toBe('breakpoint');
    expect((await topFrame(main))).toMatchObject({ name: 'Steps.g', line: lineOf('Steps', 'INSIDE') });
    await expectNoStepRequest();
    const stepped = await stepAndStop('next', main);
    expect(stepped.body.reason).toBe('step');
    expect((await topFrame(main))).toMatchObject({ name: 'Steps.g', line: lineOf('Steps', 'INSIDE2') });
    await expectRunsToDone('Steps', /^done 2$/m);
    await expectNoStepRequest();
  }, TEST_TIMEOUT_MS);

  // The Java bridge has no logpoints (supportsLogPoints: false): a hit passed
  // without a stop is a breakpoint whose condition is false.
  it('attach: #1563: a hit passed without a stop during a step (its condition is false) leaves the step armed: it lands where it was going', async () => {
    await setBreakpointsBeforeRun('Steps', [{ line: lineOf('Steps', 'CALL'), suspendPolicy: 'all' }]);
    const [first] = await stopsAfter(0);
    const main = first.body.threadId!;
    await setBreakpoints('Steps', [
      { line: lineOf('Steps', 'CALL'), suspendPolicy: 'all' },
      { line: lineOf('Steps', 'INSIDE'), condition: 'x == 99', suspendPolicy: 'all' }
    ]);
    const landed = await stepAndStop('next', main);
    expect(landed.body.reason).toBe('step');
    expect((await topFrame(main))).toMatchObject({ name: 'Steps.main', line: lineOf('Steps', 'SLOW') });
    await expectNoStepRequest();
    await expectRunsToDone('Steps', /^done 2$/m);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: a pause during a step_over ends the step: the continue after it runs the program on, with no step stop', async () => {
    await setBreakpointsBeforeRun('Steps', [{ line: lineOf('Steps', 'SLOW'), suspendPolicy: 'all' }]);
    const [first] = await stopsAfter(0);
    const main = first.body.threadId!;
    expect(await client.request('next', { threadId: main })).toMatchObject({ success: true });
    const beforePause = client.frames.length;
    expect(await client.request('pause', { threadId: main })).toMatchObject({ success: true });
    const [paused] = await stopsAfter(beforePause);
    expect(paused.body.reason).toBe('pause');
    await expectNoStepRequest();
    await expectRunsToDone('Steps', /^done 2$/m);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: a thread-policy stop of another thread during a step_over ends the step: the stepping thread runs on and never stops for it', async () => {
    await setBreakpointsBeforeRun('Steps', [{ line: lineOf('Steps', 'SLOW'), suspendPolicy: 'all' }]);
    const [first] = await stopsAfter(0);
    const main = first.body.threadId!;
    await setBreakpoints('Steps', [
      { line: lineOf('Steps', 'SLOW'), suspendPolicy: 'all' }, { line: lineOf('Steps', 'WORKER'), suspendPolicy: 'thread' }
    ]);
    const worker = await stepAndStop('next', main);
    expect(worker.body).toMatchObject({ reason: 'breakpoint', allThreadsStopped: false });
    expect(worker.body.threadId).not.toBe(main);
    // The step was answered by this stop: it is over, and main runs on as after a continue.
    await expectNoStepRequest();
    await setBreakpoints('Steps', []);
    const before = client.frames.length;
    expect(await client.request('continue', { threadId: worker.body.threadId })).toMatchObject({ success: true });
    await waitForOut(/^done 2$/m);
    expect(eventsSince(client, before, 'stopped')).toEqual([]);
  }, TEST_TIMEOUT_MS);

  // ---- #1563 round 2: bridge methods ----

  /** Every stop until quiet, with the top frame's local names read at the stop. */
  async function everyStopWithLocals(quietMs = 2_000, limit = 10): Promise<Array<{ name: string; locals: string[] }>> {
    const seen: Array<{ name: string; locals: string[] }> = [];
    let consumed = 0;
    for (let i = 0; i < limit; i++) {
      const arrived = await expect.poll(() => eventsSince(client, consumed, 'stopped').length, { timeout: quietMs, interval: 20 })
        .toBeGreaterThan(0).then(() => true, () => false);
      if (!arrived) break;
      const stop = eventsSince<DebugProtocol.StoppedEvent>(client, consumed, 'stopped')[0];
      consumed = client.frames.indexOf(stop) + 1;
      const top = await topFrame(stop.body.threadId!);
      seen.push({ name: top.name, locals: await localNames(top.id) });
      expect(await client.request('continue', {})).toMatchObject({ success: true });
    }
    return seen;
  }

  it('attach: #1563: a one-line generic class stops in its constructor and its real put, never in the bridge put the compiler added on the line', async () => {
    const line = lineOf('Bridges', 'ONELINE');
    await setBreakpointsBeforeRun('Bridges', [{ line, suspendPolicy: 'all' }]);
    const stops = await everyStopWithLocals();
    expect(stops.map(stop => stop.name)).toEqual(['Bridges$OneLine.<init>', 'Bridges$OneLine.put']);
    // The real put(String): its parameter is there (the bridge put(Object) has none by that name).
    expect(stops[1].locals).toContain('v');
    expect((await lineRequests()).filter(request => request.line === line)).toHaveLength(2);
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: a class declaration line whose only code is a bridge still binds: in the bridge, its one method with code there', async () => {
    const line = lineOf('Bridges', 'LATE');
    await setBreakpointsBeforeRun('Bridges', [{ line, suspendPolicy: 'all' }]);
    const stops = await everyStopWithLocals();
    expect(stops.map(stop => stop.name)).toEqual(['Bridges$Late.put']);
    expect((await lineRequests()).filter(request => request.line === line)).toHaveLength(1);
  }, TEST_TIMEOUT_MS);

  // ---- #1563 round 2: the review's test gaps ----

  it('attach: #1563: a condition whose method call throws stops, and the stop says the call failed and how', async () => {
    await setBreakpointsBeforeRun('Booms', [{ line: lineOf('Booms', 'COND'), condition: 'boom() == 1', suspendPolicy: 'all' }]);
    const [stop] = await stopsAfter(0);
    expect(stop.body.description).toMatch(
      /^Condition boom\(\) == 1 was not evaluated: evaluating it in this frame failed \((Static method|Method) 'boom' threw java\.lang\.IllegalStateException/);
    await expectRunsToDone('Booms', /^passed 1$/m);
  }, TEST_TIMEOUT_MS);

  it('#1563: a condition that failed with an exception that has no message names the exception\'s class, not "null"', () => {
    const dir = path.join(work, 'condition-probe');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ConditionProbe.java'), [
      'public class ConditionProbe {',
      '    public static void main(String[] args) {',
      '        System.out.println(JdiDapServer.conditionFailed(new NullPointerException()));',
      '        System.out.println(JdiDapServer.conditionFailed(new IllegalStateException("no such name")));',
      '    }',
      '}'
    ].join('\n'));
    execFileSync('javac', ['-cp', work, '-d', dir, path.join(dir, 'ConditionProbe.java')], { windowsHide: true });
    const out = execFileSync('java', ['-cp', [dir, work].join(path.delimiter), 'ConditionProbe'],
      { windowsHide: true, encoding: 'utf8' }).trim().split(/\r?\n/);
    expect(out).toEqual([
      'evaluating it in this frame failed (NullPointerException)',
      'evaluating it in this frame failed (no such name)'
    ]);
  });

  it('attach: #1563: a conditional thread-policy lambda line: another thread\'s arrivals at both its locations are counted before their condition is evaluated', async () => {
    const goFile = path.join(work, `relay-cond-go-${Date.now()}`);
    await run('attach', 'Relay', [{ line: lineOf('Relay', 'JOB'), condition: '1 == 1', suspendPolicy: 'thread' }], [goFile]);
    const [held] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(held.body.threadId).toBe(a);
    expect((await topFrame(a)).name).toBe('Relay.work');
    fs.writeFileSync(goFile, '');
    await waitForOut(/^B passed$/m);
    expect((await suspensionState()).kept).toBe(0);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await expectSaid(beforeContinue, /2 other arrivals at it were observed and let run \(their condition was not evaluated\)/);
    const [inLambda] = await stopsAfter(beforeContinue);
    expect(inLambda.body.threadId).toBe(a);
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  it('attach: #1563: a thread-policy hold on a one-line anonymous class: another thread at the class\'s constructor and run is an arrival, not another breakpoint', async () => {
    const goFile = path.join(work, `relay-anon-go-${Date.now()}`);
    await run('attach', 'RelayAnon', [lineOf('RelayAnon', 'JOB')], [goFile]);
    const [held] = await stopsAfter(0);
    const a = await threadNamed('A');
    expect(held.body.threadId).toBe(a);
    expect((await topFrame(a)).name).toBe('RelayAnon.work');
    fs.writeFileSync(goFile, '');
    await waitForOut(/^B passed$/m);
    expect((await suspensionState()).kept).toBe(0);
    expect(eventsSince<DebugProtocol.StoppedEvent>(client, 0, 'stopped').filter(stop => stop.body.threadId !== a)).toEqual([]);
    const beforeContinue = client.frames.length;
    expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    await expectSaid(beforeContinue, /3 other arrivals at it were observed and let run/);
    // A goes on into the class's constructor and run: stops of its own, on the same breakpoint.
    let at = beforeContinue;
    for (const name of ['RelayAnon$1.<init>', 'RelayAnon$1.run']) {
      const [next] = await stopsAfter(at);
      at = client.frames.indexOf(next) + 1;
      expect(next.body.threadId).toBe(a);
      expect((await topFrame(a)).name).toBe(name);
      expect(await client.request('continue', { threadId: a })).toMatchObject({ success: true });
    }
    await waitForOut(/^A passed$/m);
    await expectNoUnreportedSuspension();
  }, TEST_TIMEOUT_MS);

  // M10: a DECLINED condition (busy worker) stops; it is never passed.
  it('attach: M10: a method-calling condition declined while another call is out stops its thread and says why', async () => {
    const { a, frame } = await castHoldA('attach', 'm10', [BPA, { line: BPB, condition: 'yes()', suspendPolicy: 'all' }]);
    const answered = evaluateLater('spin()', frame);
    await callRunning(a);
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

  // #1614: stepping onto a breakpoint whose condition cannot be evaluated must
  // carry the same lastStop.description through step_over as through wait_for_stop.
  it('launch (MCP): #1614: step_over onto a breakpoint with an unevaluable condition carries lastStop.description matching wait_for_stop', async () => {
    type StepOrWaitAnswer = ToolAnswer & {
      pending?: boolean;
      stopReason?: string;
      lastStop?: { reason?: string; description?: string; threadId?: number };
      location?: { file: string; line: number };
    };
    const instanceLine = lineOf('Lambdas', 'INSTANCE');
    const beforeInstanceLine = instanceLine - 1;
    const condition = 'x == 2 && bump == 5 && base == 10';
    const lambdasSource = path.join(work, 'Lambdas.java');
    const mcp = await startStdioClient({ name: 'java-step-unevaluable-condition-1614' });
    try {
      await mcp.createSession('java', 'java-step-1614');
      expect(await mcp.call('set_breakpoint', { file: lambdasSource, line: beforeInstanceLine })).toMatchObject({ success: true });
      expect(await mcp.call('set_breakpoint', { file: lambdasSource, line: instanceLine, condition })).toMatchObject({ success: true });
      let started = await mcp.call<StepOrWaitAnswer>('start_debugging', {
        scriptPath: lambdasSource,
        adapterLaunchConfig: { program: 'Lambdas', classpath: work, cwd: work },
        dapLaunchArgs: { stopOnEntry: false }
      });
      if (started.pending) {
        started = await mcp.call<StepOrWaitAnswer>('wait_for_stop', { timeout: 20_000 });
      }
      expect(started, JSON.stringify(started)).toMatchObject({
        success: true,
        state: 'paused',
        location: { line: beforeInstanceLine }
      });

      const stepped = await mcp.call<StepOrWaitAnswer>('step_over', {});
      expect(stepped, JSON.stringify(stepped)).toMatchObject({
        success: true,
        state: 'paused',
        stopReason: 'breakpoint',
        location: { line: instanceLine }
      });
      expect(stepped.message).toMatch(/stopped on 'breakpoint' rather than on the step itself/);

      const waited = await mcp.call<StepOrWaitAnswer>('wait_for_stop', { timeout: 5_000 });
      expect(waited, JSON.stringify(waited)).toMatchObject({ success: true, state: 'paused' });
      expect(stepped.lastStop, JSON.stringify({ stepped, waited })).toEqual(waited.lastStop);
      expect(stepped.lastStop?.description ?? '').toMatch(
        /^Condition x == 2 && bump == 5 && base == 10 was not evaluated: evaluating it in this frame failed \(.*x.*\)\. Stopped here instead of passing the breakpoint\.$/
      );
    } finally {
      await mcp.close();
    }
  }, TEST_TIMEOUT_MS);
});
