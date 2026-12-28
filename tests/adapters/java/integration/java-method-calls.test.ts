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
    '        Thread a = new Thread(() -> { held("alpha"); System.out.println("A passed"); }, "A");',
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

async function startBridge(work: string): Promise<{ child: ChildProcess; port: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const { child, ready } = startJvm([
      '-Djava.net.preferIPv4Stack=true',
      // Short bounds, so a stuck call is seen within a test's time.
      `-Djdibridge.conditionBoundMs=${CONDITION_BOUND_MS}`, `-Djdibridge.evaluateBoundMs=${EVALUATE_BOUND_MS}`,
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
      owedAll: number; held: number; kept: number; paused: number[]; call: number;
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


  /** The frame id of a thread's top frame. */
  async function frameOf(threadId: number): Promise<number> {
    return (await topFrame(threadId)).id;
  }

  async function evaluate(expression: string, frameId: number, timeout = EVALUATE_BOUND_MS + 8_000): Promise<DebugProtocol.EvaluateResponse> {
    return await client.request('evaluate', { expression, frameId, context: 'repl' }, timeout) as DebugProtocol.EvaluateResponse;
  }

  async function suspensionState(): Promise<{ threads: Array<{ id: number; name: string; suspendCount: number }>; calls: number; call: number }> {
    const response = await client.request('jdiSuspensionState');
    expect(response, JSON.stringify(response)).toMatchObject({ success: true });
    return response.body as { threads: Array<{ id: number; name: string; suspendCount: number }>; calls: number; call: number };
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
        return quiet >= 10;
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
      expect(answer.message).toMatch(new RegExp(`thread ${a} was suspended during the call`));
      expect(took).toBeLessThan(EVALUATE_BOUND_MS + 2_000);
      const [bStop] = await stopsAfter(before);
      expect(bStop.body).toMatchObject({ reason: 'breakpoint', threadId: b, allThreadsStopped: true });
      // Continue: the call finishes; its thread's stop was continued, so it runs on.
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await waitForOut(/^A passed$/m);
      await waitForOut(/^B passed$/m);
      await expectSaid(before, new RegExp(`thread ${a} returned after \\d+ ms; its stop had been continued, so it runs on`));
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
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await finish();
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
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      await expectEveryTick();
      state = await suspensionState();
      expect(state.threads.find(thread => thread.id === a)?.suspendCount).toBe(0);
      const beforeRelease = client.frames.length;
      await finish();
      await waitForOut(/^A passed$/m);
      await expectSaid(beforeRelease, new RegExp(`thread ${a} returned after \\d+ ms; its stop had been continued, so it runs on`));
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }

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
      expect(stop.body.description).toMatch(new RegExp(`Condition spin\\(\\) == 42 was not evaluated: its method call did not return within ${CONDITION_BOUND_MS} ms`));
      expect(performance.now() - started).toBeLessThan(CONDITION_BOUND_MS + 8_000);
      expect(await client.request('continue', {})).toMatchObject({ success: true });
      const beforeRelease = client.frames.length;
      await finish();
      await waitForOut(/^A passed$/m);
      await expectSaid(beforeRelease, new RegExp(`thread ${a} returned after \\d+ ms; its stop had been continued, so it runs on`));
      await expectNoUnreportedSuspension();
    }, TEST_TIMEOUT_MS);
  }
});
