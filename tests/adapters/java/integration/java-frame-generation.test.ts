/**
 * A Java stop's frames and references (issues #1547, #1295): a method call in
 * an evaluation resumes the thread for the call, and JDI invalidates every
 * StackFrame taken before it. The bridge reads the frame again for each read,
 * and a frame id or variablesReference from an earlier stop answers an error,
 * never an empty success or another stop's frame. Every path that lets a
 * thread run retires the ids of that thread, and only of that thread.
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

/** Fixture sources; a `// BP` or `// BP2` marker names a line. */
const SOURCES: Record<string, string[]> = {
  FrameReads: [
    'public class FrameReads {',
    '    public static void main(String[] args) {',
    '        String s = "acme";',
    '        int n = 28;',
    '        System.out.println(s + n); // BP',
    '        int m = n + 1; // NEXT',
    '        System.out.println(m); // LAST',
    '    }',
    '}'
  ],
  LoopReads: [
    'public class LoopReads {',
    '    public static void main(String[] args) {',
    '        for (int i = 0; i < 3; i++) {',
    '            int[] box = new int[] { i, i + 1 };',
    '            StringBuilder sb = new StringBuilder("v" + i);',
    '            System.out.println(sb.toString() + box[0]); // BP',
    '        }',
    '    }',
    '}'
  ],
  TwoHeld: [
    'public class TwoHeld {',
    '    static int hold(String who) {',
    '        int mark = who.length(); // BP',
    '        return mark;',
    '    }',
    '    static int hold2(String who) {',
    '        int mark = who.length(); // BP2',
    '        return mark;',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Thread a = new Thread(() -> hold("first"), "T1");',
    '        Thread b = new Thread(() -> hold2("second"), "T2");',
    '        a.start(); b.start(); a.join(); b.join();',
    '    }',
    '}'
  ],
  StepOther: [
    'public class StepOther {',
    '    static volatile boolean done = false;',
    '    public static void main(String[] args) throws Exception {',
    '        Thread b = new Thread(() -> {',
    '            for (int iter = 0; iter < 5; iter++) {',
    '                int bVal = iter * 2; // BP',
    '                try { Thread.sleep(5); } catch (InterruptedException e) { return; }',
    '            }',
    '            done = true;',
    '        }, "worker-B");',
    '        b.start();',
    '        while (!done) { Thread.sleep(20); }',
    '        b.join();',
    '    }',
    '}'
  ],
  GcReads: [
    'public class GcReads {',
    '    static volatile int[] arr = new int[] { 4, 5, 6 };',
    '    static volatile StringBuilder obj = new StringBuilder("tmp");',
    '    static volatile boolean drop = false;',
    '    static volatile boolean dropped = false;',
    '    static boolean dropNow() { drop = true; return true; }',
    '    public static void main(String[] args) throws Exception {',
    '        Thread g = new Thread(() -> {',
    '            while (!drop) { try { Thread.sleep(1); } catch (InterruptedException e) { return; } }',
    '            arr = null;',
    '            obj = null;',
    '            for (int k = 0; k < 3; k++) { System.gc(); }',
    '            dropped = true;',
    '        }, "G");',
    '        g.start();',
    '        int here = 1;',
    '        System.out.println(here); // BP',
    '        g.join();',
    '    }',
    '}'
  ],
  CprReads: [
    'import java.util.concurrent.CountDownLatch;',
    'public class CprReads {',
    '    static volatile boolean go = false;',
    '    static final CountDownLatch atStop = new CountDownLatch(1);',
    '    static boolean open() throws InterruptedException { go = true; Thread.sleep(400); return true; }',
    '    static int held(String who) {',
    '        int mark = who.length(); // BP',
    '        return mark;',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        boolean timed = args.length > 0;',
    '        Thread b = new Thread(() -> {',
    '            try {',
    '                if (timed) { atStop.await(); Thread.sleep(300); }',
    '                else { while (!go) { Thread.sleep(1); } }',
    '            } catch (InterruptedException e) { return; }',
    '            new LateLoaded().run();',
    '        }, "B");',
    '        b.start();',
    '        atStop.countDown();',
    '        held("alpha");',
    '        b.join();',
    '    }',
    '}'
  ],
  LateLoaded: [
    'public class LateLoaded {',
    '    int run() { return 3; }',
    '    int never() {',
    '        int z = 4; // BP',
    '        return z;',
    '    }',
    '}'
  ],
  InvokeCond: [
    'public class InvokeCond {',
    '    static int helper(int k) {',
    '        int t = k + 1;',
    '        return t; // BP2',
    '    }',
    '    public static void main(String[] args) {',
    '        int n = 28;',
    '        System.out.println(n); // BP',
    '    }',
    '}'
  ],
  PassOther: [
    'public class PassOther {',
    '    static volatile boolean go = false;',
    '    static volatile boolean aDone = false;',
    '    static boolean release() { go = true; return true; }',
    '    static int hold(String who) {',
    '        int mark = who.length(); // BP',
    '        return mark;',
    '    }',
    '    static int pass(int i) {',
    '        int x = i * 3;',
    '        return x; // BP2',
    '    }',
    '    public static void main(String[] args) throws Exception {',
    '        Thread a = new Thread(() -> {',
    '            try {',
    '                while (!go) { Thread.sleep(1); }',
    '                Thread.sleep(100);',
    '                for (int i = 0; i < 20; i++) { pass(i); Thread.sleep(2); }',
    '            } catch (InterruptedException e) { return; }',
    '            aDone = true;',
    '        }, "A");',
    '        a.start();',
    '        hold("held");',
    '        a.join();',
    '    }',
    '}'
  ],
  RedefActive: [
    'public class RedefActive {',
    '    public static void main(String[] args) throws Exception {',
    '        int localA = 7;',
    '        System.out.println("before " + localA); // BP',
    '        Thread.sleep(10);',
    '        System.out.println("after " + localA);',
    '    }',
    '}'
  ]
};

function lineOf(name: string, marker: string): number {
  const index = SOURCES[name].findIndex(line => line.endsWith(`// ${marker}`));
  if (index < 0) throw new Error(`${name} has no ${marker} marker`);
  return index + 1;
}

const CALL_LINE = lineOf('FrameReads', 'BP');
const NEXT_LINE = lineOf('FrameReads', 'NEXT');
const LAST_LINE = lineOf('FrameReads', 'LAST');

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

function eventsSince<T extends DebugProtocol.Event>(client: TcpDapClient, first: number, name: string): T[] {
  return client.frames.slice(first).filter(
    (message): message is T => message.type === 'event' && (message as DebugProtocol.Event).event === name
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
    const sources = Object.entries(SOURCES).map(([name, lines]) => {
      const source = path.join(work, `${name}.java`);
      fs.writeFileSync(source, lines.join('\n') + '\n');
      return source;
    });
    execFileSync('javac', [
      '-g', '-d', work,
      path.join(ROOT, 'packages', 'adapter-java', 'java', 'JdiDapServer.java'), ...sources
    ], { windowsHide: true });
    // The second version of RedefActive, for the hot-reload rule.
    const v2 = path.join(work, 'v2');
    fs.mkdirSync(v2);
    const redefined = path.join(v2, 'RedefActive.java');
    fs.writeFileSync(redefined, SOURCES.RedefActive.join('\n').replace('"after "', '"after (v2) "') + '\n');
    execFileSync('javac', ['-g', '-d', v2, redefined], { windowsHide: true });
  }, 60_000);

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

  type Breakpoints = Record<string, Array<{ line: number; condition?: string; suspendPolicy?: string }>>;

  async function connect(breakpoints: Breakpoints): Promise<void> {
    client = new TcpDapClient();
    const started = await startBridge(work);
    bridge = started.child;
    await client.connect(started.port);
    expect(await client.request('initialize', { adapterID: 'java' })).toMatchObject({ success: true });
    for (const [file, list] of Object.entries(breakpoints)) {
      expect(await client.request('setBreakpoints', {
        source: { path: path.join(work, `${file}.java`) }, breakpoints: list
      })).toMatchObject({ success: true });
    }
  }

  /** Attach to a suspend=y target and let it run; the caller waits for its stops. */
  async function attachAndRun(mainClass: string, breakpoints: Breakpoints, args: string[] = []): Promise<void> {
    await connect(breakpoints);
    const target = startJvm([
      '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0',
      '-cp', work, mainClass, ...args
    ], JDWP_PORT);
    jvm = target.child;
    const jdwp = await target.ready;
    expect(await client.request('attach', { host: '127.0.0.1', port: Number(jdwp[1]) })).toMatchObject({ success: true });
    expect(await client.request('configurationDone')).toMatchObject({ success: true });
    expect(await client.request('continue', { threadId: 1 })).toMatchObject({ success: true });
  }

  async function attachAndStop(mainClass: string, breakpoints: Breakpoints, args: string[] = []): Promise<DebugProtocol.StoppedEvent> {
    await attachAndRun(mainClass, breakpoints, args);
    return await client.waitForEvent('stopped', 15_000) as DebugProtocol.StoppedEvent;
  }

  /** Wait for the next `count` stopped events after frame index `first`. */
  async function stopsAfter(first: number, count: number): Promise<DebugProtocol.StoppedEvent[]> {
    await expect.poll(() => eventsSince(client, first, 'stopped').length, { timeout: 15_000 }).toBeGreaterThanOrEqual(count);
    return eventsSince<DebugProtocol.StoppedEvent>(client, first, 'stopped').slice(0, count);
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

  async function variables(variablesReference: number): Promise<DebugProtocol.Variable[]> {
    const response = await client.request('variables', { variablesReference }) as DebugProtocol.VariablesResponse;
    expect(response, JSON.stringify(response)).toMatchObject({ success: true });
    return response.body.variables;
  }

  async function names(variablesReference: number): Promise<string[]> {
    return (await variables(variablesReference)).map(variable => variable.name);
  }

  function expectRefused(response: DebugProtocol.Response, pattern: RegExp): void {
    expect.soft(response.success, JSON.stringify(response)).toBe(false);
    expect.soft(response.message ?? '').toMatch(pattern);
  }

  it('evaluates a local read after a method call, and the Locals scope reads the same before and after it (#1547)', async () => {
    const stop = await attachAndStop('FrameReads', { FrameReads: [{ line: CALL_LINE }] });
    const frame = await topFrame(stop.body.threadId!);
    expect(frame.line).toBe(CALL_LINE);
    const ref = await localsRef(frame.id);
    const before = await variables(ref);
    expect(before.map(variable => variable.name)).toEqual(expect.arrayContaining(['s', 'n']));

    const mixed = await client.request('evaluate', { expression: 's.length() + n', frameId: frame.id });
    expect.soft(mixed).toMatchObject({ success: true, body: { result: '32' } });
    // A plain read in a later request, after the call above resumed the thread.
    const later = await client.request('evaluate', { expression: 'n', frameId: frame.id });
    expect.soft(later).toMatchObject({ success: true, body: { result: '28' } });

    // Names and values, read again after the calls.
    const after = await variables(ref);
    expect.soft(after.map(variable => [variable.name, variable.value]))
      .toEqual(before.map(variable => [variable.name, variable.value]));
  }, TEST_TIMEOUT_MS);

  it('a condition that reads a local after a method call is evaluated, not taken as an error (#1547)', async () => {
    // False once evaluated: `n` is 28. Read through a frame the call
    // invalidated, it used to throw, and an error breaks.
    const stop = await attachAndStop('FrameReads', {
      FrameReads: [{ line: CALL_LINE, condition: 's.length() == 4 && n == 99' }, { line: LAST_LINE }]
    });
    const frame = await topFrame(stop.body.threadId!);
    expect(frame.line).toBe(LAST_LINE);
  }, TEST_TIMEOUT_MS);

  it('a true condition that calls a method and then reads a local stops where it was set (#1547)', async () => {
    const stop = await attachAndStop('FrameReads', {
      FrameReads: [{ line: CALL_LINE, condition: 's.length() == 4 && n == 28' }, { line: LAST_LINE }]
    });
    const frame = await topFrame(stop.body.threadId!);
    expect(frame.line).toBe(CALL_LINE);
  }, TEST_TIMEOUT_MS);

  it('a frame id and a variablesReference from before a step answer an error, not an empty success or the new frame (#1295)', async () => {
    const stop = await attachAndStop('FrameReads', { FrameReads: [{ line: CALL_LINE }] });
    const threadId = stop.body.threadId!;
    const oldFrame = await topFrame(threadId);
    const oldRef = await localsRef(oldFrame.id);

    const first = client.frames.length;
    expect(await client.request('next', { threadId })).toMatchObject({ success: true });
    await stopsAfter(first, 1);
    const newFrame = await topFrame(threadId);
    expect(newFrame.line).toBe(NEXT_LINE);
    expect.soft(newFrame.id).not.toBe(oldFrame.id);

    expectRefused(await client.request('variables', { variablesReference: oldRef }), /earlier stop/);
    expectRefused(await client.request('evaluate', { expression: 'n', frameId: oldFrame.id }), /earlier stop/);
    expectRefused(await client.request('scopes', { frameId: oldFrame.id }), /earlier stop/);

    // The current stop still reads.
    expect(await names(await localsRef(newFrame.id))).toEqual(expect.arrayContaining(['s', 'n']));
  }, TEST_TIMEOUT_MS);

  it('after a continue, the frame id, the Locals reference and an object reference of the earlier stop are refused, and no id is reused', async () => {
    const line = lineOf('LoopReads', 'BP');
    const stop = await attachAndStop('LoopReads', { LoopReads: [{ line }] });
    const threadId = stop.body.threadId!;
    const oldFrame = await topFrame(threadId);
    const oldLocals = await localsRef(oldFrame.id);
    const box = (await variables(oldLocals)).find(variable => variable.name === 'box');
    const sb = (await variables(oldLocals)).find(variable => variable.name === 'sb');
    expect(box?.variablesReference).toBeGreaterThan(0);
    expect(sb?.variablesReference).toBeGreaterThan(0);
    const oldIds = [oldFrame.id, oldLocals, box!.variablesReference, sb!.variablesReference];

    const first = client.frames.length;
    expect(await client.request('continue', { threadId })).toMatchObject({ success: true });
    await stopsAfter(first, 1);
    // The same line again, one iteration later.
    const newFrame = await topFrame(threadId);
    expect(newFrame.line).toBe(line);
    const newLocals = await localsRef(newFrame.id);

    expectRefused(await client.request('scopes', { frameId: oldFrame.id }), /earlier stop/);
    expectRefused(await client.request('evaluate', { expression: 'i', frameId: oldFrame.id }), /earlier stop/);
    expectRefused(await client.request('variables', { variablesReference: oldLocals }), /earlier stop/);
    expectRefused(await client.request('variables', { variablesReference: box!.variablesReference }), /earlier stop/);
    expectRefused(await client.request('variables', { variablesReference: sb!.variablesReference }), /earlier stop/);

    // Ids are never handed out twice.
    expect.soft(newFrame.id).toBeGreaterThan(Math.max(...oldIds.slice(0, 1)));
    expect.soft(newLocals).toBeGreaterThan(Math.max(...oldIds.slice(1)));
    expect((await variables(newLocals)).find(variable => variable.name === 'i')?.value).toBe('1');
  }, TEST_TIMEOUT_MS);

  it('a single-thread continue retires the ids of the resumed thread only; another held thread still reads', async () => {
    // Two thread-policy lines: the first thread to arrive is reported, the
    // other is kept suspended at its own line and reported after it (#1549).
    const lines = [lineOf('TwoHeld', 'BP'), lineOf('TwoHeld', 'BP2')];
    await attachAndRun('TwoHeld', { TwoHeld: lines.map(line => ({ line, suspendPolicy: 'thread' })) });
    const [stop] = await stopsAfter(0, 1);
    const one = stop.body.threadId!;
    // T2 may not have started when T1 stops: read the threads until it is there.
    let two = 0;
    await expect.poll(async () => {
      const threads = (await client.request('threads') as DebugProtocol.ThreadsResponse).body.threads;
      two = threads.find(thread => /^T[12]$/.test(thread.name) && thread.id !== one)?.id ?? 0;
      return two;
    }, { timeout: 15_000, interval: 50 }).toBeGreaterThan(0);
    await expect.poll(async () => {
      const stack = await client.request('stackTrace', { threadId: two }) as DebugProtocol.StackTraceResponse;
      return stack.success ? lines.includes(stack.body.stackFrames[0]?.line) : false;
    }, { timeout: 15_000, interval: 100 }).toBe(true);
    const frameOne = await topFrame(one);
    const frameTwo = await topFrame(two);
    const refOne = await localsRef(frameOne.id);
    const refTwo = await localsRef(frameTwo.id);

    const continued = await client.request('continue', { threadId: one }) as DebugProtocol.ContinueResponse;
    expect(continued).toMatchObject({ success: true, body: { allThreadsContinued: false } });

    expectRefused(await client.request('variables', { variablesReference: refOne }), /earlier stop/);
    expectRefused(await client.request('scopes', { frameId: frameOne.id }), /earlier stop/);
    // The thread that did not run keeps its stop.
    expect(await names(refTwo)).toEqual(expect.arrayContaining(['who']));
    expect(await client.request('evaluate', { expression: 'who.length() > 0', frameId: frameTwo.id }))
      .toMatchObject({ success: true, body: { result: 'true' } });
  }, TEST_TIMEOUT_MS);

  it('a step on one thread retires the ids of a thread-policy stop on another, even when that thread stops on the same line again', async () => {
    const line = lineOf('StepOther', 'BP');
    await attachAndRun('StepOther', { StepOther: [{ line, suspendPolicy: 'thread' }] });
    const [bStop] = await stopsAfter(0, 1);
    const b = bStop.body.threadId!;
    const oldFrame = await topFrame(b);
    const oldRef = await localsRef(oldFrame.id);
    const threads = await client.request('threads') as DebugProtocol.ThreadsResponse;
    const main = threads.body.threads.find(thread => thread.name === 'main')!.id;

    const beforeStep = client.frames.length;
    expect(await client.request('pause', { threadId: main })).toMatchObject({ success: true });
    expect(await client.request('next', { threadId: main })).toMatchObject({ success: true });
    // worker-B runs on with main's step and stops at the same line, one iteration later.
    await expect.poll(() => eventsSince<DebugProtocol.StoppedEvent>(client, beforeStep, 'stopped')
      .filter(stop => stop.body.threadId === b && stop.body.reason === 'breakpoint').length, { timeout: 15_000 }).toBeGreaterThan(0);
    const newFrame = await topFrame(b);
    expect(newFrame.line).toBe(line);

    expectRefused(await client.request('variables', { variablesReference: oldRef }), /earlier stop/);
    expectRefused(await client.request('scopes', { frameId: oldFrame.id }), /earlier stop/);
    expectRefused(await client.request('evaluate', { expression: 'iter', frameId: oldFrame.id }), /earlier stop/);
  }, TEST_TIMEOUT_MS);

  it('the ids read before configurationDone of a launch are refused once the launch has run', async () => {
    await connect({ FrameReads: [{ line: CALL_LINE }] });
    try {
      await launchedReads();
    } finally {
      // The bridge owns the launched JVM: a disconnect ends it.
      await client.request('disconnect', undefined, 2_000).catch(() => {});
    }
  }, TEST_TIMEOUT_MS);

  async function launchedReads(): Promise<void> {
    expect(await client.request('launch', {
      mainClass: 'FrameReads', classpath: work, cwd: work, stopOnEntry: false
    })).toMatchObject({ success: true });
    // The launch holds the JVM at suspend=y: some thread has frames to read.
    const threads = await client.request('threads') as DebugProtocol.ThreadsResponse;
    let early: DebugProtocol.StackFrame | undefined;
    for (const thread of threads.body.threads) {
      const stack = await client.request('stackTrace', { threadId: thread.id }) as DebugProtocol.StackTraceResponse;
      if (stack.success && stack.body.stackFrames.length > 0) {
        early = stack.body.stackFrames[0];
        break;
      }
    }
    expect(early).toBeDefined();
    const earlyRef = await localsRef(early!.id);

    const first = client.frames.length;
    expect(await client.request('configurationDone')).toMatchObject({ success: true });
    await stopsAfter(first, 1);

    expectRefused(await client.request('scopes', { frameId: early!.id }), /earlier stop/);
    expectRefused(await client.request('variables', { variablesReference: earlyRef }), /earlier stop/);
  }

  it('a variablesReference of 0 or below is unknown, not from an earlier stop', async () => {
    await attachAndStop('FrameReads', { FrameReads: [{ line: CALL_LINE }] });
    for (const variablesReference of [0, -5]) {
      expectRefused(await client.request('variables', { variablesReference }), new RegExp(`^Unknown variablesReference ${variablesReference}$`));
    }
    expectRefused(await client.request('scopes', { frameId: 0 }), /^Invalid frame ID: 0$/);
  }, TEST_TIMEOUT_MS);

  it('an object or array reference whose object was collected answers an error, not an empty list', async () => {
    // A thread-policy stop: thread G keeps running, drops the only
    // references to both objects and collects them.
    const stop = await attachAndStop('GcReads', { GcReads: [{ line: lineOf('GcReads', 'BP'), suspendPolicy: 'thread' }] });
    const frame = await topFrame(stop.body.threadId!);
    const arr = await client.request('evaluate', { expression: 'arr', frameId: frame.id }) as DebugProtocol.EvaluateResponse;
    const obj = await client.request('evaluate', { expression: 'obj', frameId: frame.id }) as DebugProtocol.EvaluateResponse;
    expect(arr.body.variablesReference).toBeGreaterThan(0);
    expect(obj.body.variablesReference).toBeGreaterThan(0);
    expect(await client.request('evaluate', { expression: 'dropNow()', frameId: frame.id })).toMatchObject({ success: true });
    await expect.poll(async () => ((await client.request('evaluate', { expression: 'dropped', frameId: frame.id })) as DebugProtocol.EvaluateResponse).body?.result,
      { timeout: 10_000 }).toBe('true');

    expectRefused(await client.request('variables', { variablesReference: arr.body.variablesReference }), /collected/i);
    expectRefused(await client.request('variables', { variablesReference: obj.body.variablesReference }), /collected/i);
  }, TEST_TIMEOUT_MS);

  for (const [title, args] of [
    ['during a method call on the held thread', [] as string[]],
    ['while the held thread is at its stop', ['timed']]
  ] as const) {
    it(`a class prepared on another thread ${title} leaves the held thread's ids readable`, async () => {
        await attachAndRun('CprReads', {
        CprReads: [{ line: lineOf('CprReads', 'BP'), suspendPolicy: 'thread' }],
        // Never runs: it arms a class-prepare request for LateLoaded.
        LateLoaded: [{ line: lineOf('LateLoaded', 'BP') }]
      }, [...args]);
      const [held] = await stopsAfter(0, 1);
      // From the stop itself, not after the reads below: B can load
      // LateLoaded (timed: 300 ms after the stop) while they are answered.
      const afterStop = client.frames.indexOf(held);
      const frame = await topFrame(held.body.threadId!);
      const ref = await localsRef(frame.id);
      if (args.length === 0) {
        // The call lets B run and load LateLoaded while the held thread is inside it.
        expect(await client.request('evaluate', { expression: 'open()', frameId: frame.id }))
          .toMatchObject({ success: true, body: { result: 'true' } });
      }
      // LateLoaded was prepared: its breakpoint was bound.
      await expect.poll(() => eventsSince(client, afterStop, 'breakpoint').length, { timeout: 15_000 }).toBeGreaterThan(0);
      expect(await names(ref)).toEqual(expect.arrayContaining(['who']));
      expect(await client.request('evaluate', { expression: 'who', frameId: frame.id }))
        .toMatchObject({ success: true, body: { result: '"alpha"' } });
    }, TEST_TIMEOUT_MS);
  }

  it('an evaluation whose call passes a false-condition breakpoint on the same thread leaves the stop\'s ids readable', async () => {
    // The call runs on the stopped thread and reaches helper's breakpoint,
    // whose condition is false: the bridge resumes that set while the
    // evaluation is still in its call, and the stop must keep its ids.
    const stop = await attachAndStop('InvokeCond', {
      InvokeCond: [{ line: lineOf('InvokeCond', 'BP') }, { line: lineOf('InvokeCond', 'BP2'), condition: 't == 999' }]
    });
    const frame = await topFrame(stop.body.threadId!);
    const ref = await localsRef(frame.id);
    expect(await names(ref)).toEqual(expect.arrayContaining(['n']));

    expect(await client.request('evaluate', { expression: 'helper(1) + n', frameId: frame.id }))
      .toMatchObject({ success: true, body: { result: '30' } });

    const after = await client.request('variables', { variablesReference: ref });
    expect.soft(after, JSON.stringify(after)).toMatchObject({ success: true });
    expect.soft(await client.request('evaluate', { expression: 'n', frameId: frame.id }))
      .toMatchObject({ success: true, body: { result: '28' } });
    expect.soft(await client.request('scopes', { frameId: frame.id })).toMatchObject({ success: true });
  }, TEST_TIMEOUT_MS);

  it('a false-condition thread-policy breakpoint on another thread leaves a held thread\'s ids readable', async () => {
    // main is held by its own thread-policy stop (suspend count 1); thread A
    // passes a thread-policy breakpoint whose condition is false 20 times.
    // That set suspends A only, so resuming it must not retire main's ids.
    const stop = await attachAndStop('PassOther', {
      PassOther: [
        { line: lineOf('PassOther', 'BP'), suspendPolicy: 'thread' },
        { line: lineOf('PassOther', 'BP2'), suspendPolicy: 'thread', condition: 'x == -1' }
      ]
    });
    const frame = await topFrame(stop.body.threadId!);
    const ref = await localsRef(frame.id);
    expect(await names(ref)).toEqual(expect.arrayContaining(['who']));

    // The ids exist before A starts passing its breakpoint.
    expect(await client.request('evaluate', { expression: 'release()', frameId: frame.id }))
      .toMatchObject({ success: true, body: { result: 'true' } });
    await expect.poll(async () => ((await client.request('evaluate', { expression: 'aDone', frameId: frame.id })) as DebugProtocol.EvaluateResponse).body?.result,
      { timeout: 10_000, interval: 200 }).toBe('true');

    expect(await names(ref)).toEqual(expect.arrayContaining(['who']));
    expect(await client.request('evaluate', { expression: 'who', frameId: frame.id }))
      .toMatchObject({ success: true, body: { result: '"held"' } });
  }, TEST_TIMEOUT_MS);

  it('after the method on the stopped stack is redefined, its earlier ids say so; a redefinition is not a resume', async () => {
    const stop = await attachAndStop('RedefActive', { RedefActive: [{ line: lineOf('RedefActive', 'BP') }] });
    const threadId = stop.body.threadId!;
    const frame = await topFrame(threadId);
    const ref = await localsRef(frame.id);
    expect(await names(ref)).toEqual(expect.arrayContaining(['localA']));

    expect(await client.request('redefineClasses', { classesDir: path.join(work, 'v2'), sinceTimestamp: 0 }))
      .toMatchObject({ success: true, body: { redefinedCount: 1 } });

    expectRefused(await client.request('variables', { variablesReference: ref }), /was redefined.*old code/);
    expectRefused(await client.request('evaluate', { expression: 'localA', frameId: frame.id }), /was redefined.*old code/);
    // The thread did not run: its other frame ids are unaffected. The step that
    // leaves the old code retires them as any resume does.
    const first = client.frames.length;
    expect(await client.request('next', { threadId })).toMatchObject({ success: true });
    await stopsAfter(first, 1);
    expectRefused(await client.request('variables', { variablesReference: ref }), /earlier stop/);
  }, TEST_TIMEOUT_MS);
});
