/**
 * The session tree with real js-debug (issue #1082): a Node program's forks
 * used to be released to run undebugged after the program's own target (#501).
 * With `autoAttachChildProcesses` on, js-debug reports each fork on the
 * program's connection and the server adopts it as a child debug session on a
 * connection of its own — the M1 mechanism (#1081) under js-debug's measured
 * shapes (docs/javascript/spike-notes-forks.md): the report is answered the
 * moment it is held, release is a throwaway attach, the tree's stdout and
 * stderr land on the launch session only (the lines of the logpoints a fork
 * hit are on the fork's own session, issue #1212), and a child's close
 * releases it.
 *
 * Every case names the key explicitly for the record; it is on by default
 * for launches since M2's second PR; the cascade suite checks that default.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { hasInspectorSocketCrashFix } from '../../../test-utils/helpers/node-inspector-version.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const treeDir = path.join(root, 'tests/fixtures/javascript/subprocess-tree');
const parentFixture = path.join(treeDir, 'parent.js');
const childFixture = path.join(treeDir, 'child.js');
const childGrandFixture = path.join(treeDir, 'child_grand.js');
const grandchildFixture = path.join(treeDir, 'grandchild.js');
const parentExitsFixture = path.join(treeDir, 'parent_exits.js');
const childShiftedFixture = path.join(treeDir, 'child_shifted.js');
/** The line of child_shifted.js that carries `marker`. */
const shiftedLine = (marker: string): number =>
  fs.readFileSync(childShiftedFixture, 'utf8').split('\n').findIndex((text) => text.includes(marker)) + 1;
const parentPipedFixture = path.join(treeDir, 'parent_piped.js');
const childPipedFixture = path.join(treeDir, 'child_piped.js');
/** The `// BREAKPOINT` lines of the fixtures. */
const PARENT_BREAKPOINT_LINE = 20;
const CHILD_BREAKPOINT_LINE = 14;
const CHILD_GRAND_BREAKPOINT_LINE = 18;
const GRANDCHILD_BREAKPOINT_LINE = 9;
/** child_piped.js: its first statement, and the first statement of its tick. */
const CHILD_PIPED_FIRST_LINE = 1;
const CHILD_PIPED_TICK_LINE = 3;

interface Row { id: string; name: string; state: string; language: string; parentSessionId?: string }
interface ChildSummary { sessionId: string; name: string; state: string; parentSessionId: string }
interface Stop extends ToolAnswer {
  sessionId?: string;
  pending?: boolean;
  exitCode?: number;
  unhitBreakpoints?: Array<{ file: string; line: number; verified: boolean }>;
  data?: { unhitBreakpoints?: Array<{ file: string; line: number; verified: boolean }> };
  location?: { file: string; line: number };
  lastStop?: { line?: number };
  children?: ChildSummary[];
  childrenClosed?: number;
  childrenReleased?: number;
  pausedChild?: {
    sessionId: string;
    name: string;
    state: string;
    reason: string;
    location?: { file: string; line: number };
    context?: { lineContent: string };
    snapshot?: { locals?: Record<string, string> };
  };
}
interface Closed extends ToolAnswer { childrenClosed?: number; processEnded?: boolean; released?: boolean }
interface Output extends ToolAnswer {
  entries: Array<{ output: string; category?: string }>;
  outputOn?: string;
  note?: string;
  children?: ChildSummary[];
}
interface Stack extends ToolAnswer { stackFrames: Array<{ id: number; file?: string; line?: number }> }
interface Listed extends ToolAnswer {
  breakpoints: Array<{ id: string; line: number; requestedLine?: number; verified: boolean; verifiedBy?: string; adapterId?: number }>;
}

let server: StdioClientHandle;
const call = <T extends ToolAnswer = ToolAnswer>(name: string, args: Record<string, unknown> = {}): Promise<T> => server.call<T>(name, args);
const rows = async (): Promise<Row[]> => (await call<ToolAnswer & { sessions: Row[] }>('list_debug_sessions')).sessions;
const outputOf = (sessionId: string): Promise<Output> => call<Output>('get_output', { sessionId, limit: 1000 });
const outputText = async (sessionId: string): Promise<string> => (await outputOf(sessionId)).entries.map((e) => e.output).join('');
const lineOf = (stop: Stop): number | undefined => stop.location?.line ?? stop.lastStop?.line;
const fileOf = (stop: Stop): string => stop.location?.file ?? '';

async function pollUntil<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs: number, intervalMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (!accept(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    last = await read();
  }
  return last;
}

/**
 * Issue #1119. On a Node without nodejs/node#64209 (it is in 24.19.0, 26.5.0
 * and from 27), the inspector can crash when it writes to its socket just
 * after a detach closed it. That is the engine's defect, and no server-side
 * workaround was found that is safe. The fork then dies of an access
 * violation (Windows) or of a fatal signal (elsewhere), and parent.js ends
 * with the fork's exit code, or with 1 when a signal killed it. Windows
 * reports 0xC0000005 unsigned or as a signed 32-bit number.
 *
 * Which Node runs the debuggee: these .js launches name no runtime, so the
 * adapter uses the Node that runs the server (startStdioClient starts it with
 * process.execPath), and parent.js's fork inherits it. process.version is the
 * debuggee's version.
 */
const WINDOWS_ACCESS_VIOLATION = 0xC0000005;
const ENGINE_CRASH_EXIT_CODES = process.platform === 'win32'
  ? [WINDOWS_ACCESS_VIOLATION, WINDOWS_ACCESS_VIOLATION | 0]
  : [1];
/** parent.js saw its fork die of the access violation, or of a memory-fault signal: never of a signal sent from outside. */
const ENGINE_CRASH_LINE = process.platform === 'win32'
  ? new RegExp(`parent child exit (${WINDOWS_ACCESS_VIOLATION}|${WINDOWS_ACCESS_VIOLATION | 0}) \\(`)
  : /parent child exit null \(\d+\) signal (SIGSEGV|SIGBUS|SIGABRT|SIGILL)/;

/**
 * What a fork the debugger has just detached from did: it ran to its end, or,
 * only on a Node without the fix, the engine crashed it. Nothing else passes.
 */
async function releasedForkRanOrEngineCrashed(rootId: string): Promise<'ran' | 'engine-crash'> {
  const settled = (text: string): boolean => text.includes('parent child exit 0') || ENGINE_CRASH_LINE.test(text);
  const output = await pollUntil(() => outputText(rootId), settled, 5000);
  if (output.includes('parent child exit 0')) {
    expect(output).toContain('child done 3');
    return 'ran';
  }
  expect(hasInspectorSocketCrashFix(process.version), `a released fork did not finish on a Node that has the fix: ${output}`).toBe(false);
  expect(output).toMatch(ENGINE_CRASH_LINE);
  // A tolerated crash stays visible in the run's output.
  console.warn(`[released fork] Node ${process.version} lacks nodejs/node#64209: the fork crashed when the debugger detached`);
  return 'engine-crash';
}

async function launch(scriptPath: string, extra: Record<string, unknown> = {}): Promise<Stop> {
  const started = await call<Stop>('start_debugging', {
    scriptPath,
    breakOnExceptions: 'none',
    dapLaunchArgs: { stopOnEntry: false, autoAttachChildProcesses: true },
    ...extra
  });
  expect(started.success, JSON.stringify(started)).toBe(true);
  return started;
}

/**
 * Wait on `sessionId` for a stop that must be a paused child of the tree at
 * `line`, and hand back its id. One wait, one answer: a child's first stop
 * anywhere else — js-debug's module-entry break surfacing under load as a
 * "debugger statement" pause at the module's first line — is the #1097
 * regression. The server verifies such a stop against the source line and
 * resumes it before anything is answered, so here it fails by name.
 */
async function waitForChildStop(sessionId: string, file: RegExp, line: number): Promise<Stop & { sessionId: string }> {
  const stop = await call<Stop>('wait_for_stop', { sessionId, timeout: 30000 });
  expect(stop.state, JSON.stringify(stop)).toBe('paused');
  expect(stop.sessionId, JSON.stringify(stop)).toBeDefined();
  expect(stop.sessionId).not.toBe(sessionId);
  expect(fileOf(stop), JSON.stringify(stop)).toMatch(file);
  expect(lineOf(stop), JSON.stringify(stop)).toBe(line);
  return stop as Stop & { sessionId: string };
}

async function startClient(env: Record<string, string> = {}): Promise<void> {
  server = await startStdioClient({ name: 'js-subprocess-tree', callTimeoutMs: 60_000, env });
}

beforeEach(async () => {
  await startClient();
});

afterEach(async () => {
  await server?.close();
}, 20_000);

describe('JavaScript forks as child sessions (the session tree, issue #1082)', () => {
  /**
   * The designed flow (docs/architecture/session-tree.md): a breakpoint in
   * the fork's code only, start the parent, wait on the parent. The wait
   * answers the fork's stop with the fork's id, again after each continue,
   * and the parent's own end once the fork has ended.
   */
  it("the parent's wait_for_stop reports the fork's stops with its sessionId, its output points at the launch session, then the parent ends", async () => {
    const rootId = await server.createSession('javascript', 'js-tree-designed-flow');
    const childBp = await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE });
    expect(childBp.success, JSON.stringify(childBp)).toBe(true);
    const started = await launch(parentFixture);
    expect(started.state, JSON.stringify(started)).toBe('running');
    // child.js hits its first breakpoint on a 200 ms setInterval tick after
    // Node fork startup + js-debug bootloader + child attach handshake, which
    // can exceed the fixed 1,000 ms launch hold on a loaded runner. Assert
    // both branches strictly so neither outcome goes unchecked.
    if (started.pausedChild) {
      expect(started.message, JSON.stringify(started)).not.toContain('has not reached');
      expect(started.message, JSON.stringify(started)).toContain('(pausedChild carries its stop snapshot)');
      expect(started.pausedChild, JSON.stringify(started)).toMatchObject({
        state: 'paused',
        reason: 'breakpoint',
        location: expect.objectContaining({ line: CHILD_BREAKPOINT_LINE }),
        context: expect.objectContaining({ lineContent: expect.stringContaining('total += i') }),
        snapshot: expect.objectContaining({ locals: expect.objectContaining({ i: '0' }) })
      });
    } else {
      expect(started.pending, JSON.stringify(started)).toBe(true);
      expect(started.message, JSON.stringify(started)).toContain('has not reached');
    }

    let childId: string | undefined;
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const stop = await waitForChildStop(rootId, /child\.js$/, CHILD_BREAKPOINT_LINE);
      childId ??= stop.sessionId;
      expect(stop.sessionId).toBe(childId);
      expect(stop.children, JSON.stringify(stop)).toEqual([
        { sessionId: childId, name: expect.stringMatching(/child\.js \[\d+\]$/), state: 'paused', parentSessionId: rootId }
      ]);
      // The answer's own stop is the fork's: inspect it with that id.
      const stack = await call<Stack>('get_stack_trace', { sessionId: childId });
      expect(stack.success, JSON.stringify(stack)).toBe(true);
      expect(stack.stackFrames[0]?.line).toBe(CHILD_BREAKPOINT_LINE);
      const tick = await call<ToolAnswer & { result?: string }>('evaluate_expression', { sessionId: childId, expression: 'i', frameId: stack.stackFrames[0].id });
      expect(tick.success, JSON.stringify(tick)).toBe(true);
      expect(tick.result).toBe(String(iteration));
      const resumed = await call('continue_execution', { sessionId: childId });
      expect(resumed.success, JSON.stringify(resumed)).toBe(true);
    }

    const listing = await rows();
    const childRow = listing.find((row) => row.id === childId);
    expect(childRow, JSON.stringify(listing)).toMatchObject({ language: 'javascript', parentSessionId: rootId });

    // The fork runs to its end; the parent then sees its exit code and ends.
    const ended = await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.sessionId, JSON.stringify(ended)).toBe(rootId);
    expect(ended.exitCode, JSON.stringify(ended)).toBe(0);
    expect(ended.children, JSON.stringify(ended)).toEqual([
      expect.objectContaining({ sessionId: childId, state: 'stopped', parentSessionId: rootId })
    ]);
    // The end answer is about the tree (issue #1128): the fork stopped on
    // child.js:14 three times, so the run did not "hit nothing", and that
    // breakpoint — never bound in the parent process itself — is not listed
    // as unhit.
    expect(ended.message, JSON.stringify(ended)).toBe(
      'The program ran to completion (exit code 0). Its child sessions stopped 3 times during this run.'
    );
    expect(ended.unhitBreakpoints).toBeUndefined();

    // The whole tree's output is the launch session's (js-debug delivers it on the root connection only)…
    const rootOutput = await pollUntil(() => outputText(rootId), (text) => text.includes('parent child exit 0'), 5000);
    expect(rootOutput).toContain('parent start');
    expect(rootOutput).toContain('child start');
    expect(rootOutput).toContain('child done 3');
    expect(rootOutput).toContain('parent child exit 0');
    // …and the fork's own answer says so instead of pretending it printed nothing.
    const childOutput = await outputOf(childId!);
    expect(childOutput.entries).toEqual([]);
    expect(childOutput.outputOn).toBe(rootId);
    expect(childOutput.note).toContain(rootId);
  }, 120_000);

  it('a grandchild the fork starts hangs under the fork, and the root’s wait reports it too', async () => {
    const rootId = await server.createSession('javascript', 'js-tree-grandchild');
    expect((await call('set_breakpoint', { file: childGrandFixture, line: CHILD_GRAND_BREAKPOINT_LINE })).success).toBe(true);
    expect((await call('set_breakpoint', { file: grandchildFixture, line: GRANDCHILD_BREAKPOINT_LINE })).success).toBe(true);
    await launch(parentFixture, { args: ['child_grand.js'] });

    const childStop = await waitForChildStop(rootId, /child_grand\.js$/, CHILD_GRAND_BREAKPOINT_LINE);
    const childId = childStop.sessionId;
    expect((await call('continue_execution', { sessionId: childId })).success).toBe(true);

    const grandchildStop = await waitForChildStop(rootId, /grandchild\.js$/, GRANDCHILD_BREAKPOINT_LINE);
    const grandchildId = grandchildStop.sessionId;
    expect(grandchildId).not.toBe(childId);
    // Pre-order: the fork, then its grandchild; the grandchild's parent is the fork.
    expect(grandchildStop.children).toEqual([
      expect.objectContaining({ sessionId: childId, parentSessionId: rootId }),
      expect.objectContaining({ sessionId: grandchildId, state: 'paused', parentSessionId: childId })
    ]);
    const listing = await rows();
    expect(listing.find((row) => row.id === grandchildId)).toMatchObject({ parentSessionId: childId, name: expect.stringMatching(/grandchild\.js \[\d+\]$/) });

    // A wait on the fork's own id observes its subtree: the paused grandchild.
    const viaChild = await call<Stop>('wait_for_stop', { sessionId: childId, timeout: 5000 });
    expect(viaChild.sessionId).toBe(grandchildId);

    expect((await call('continue_execution', { sessionId: grandchildId })).success).toBe(true);
    const second = await waitForChildStop(rootId, /grandchild\.js$/, GRANDCHILD_BREAKPOINT_LINE);
    expect(second.sessionId).toBe(grandchildId);
    expect((await call('continue_execution', { sessionId: grandchildId })).success).toBe(true);

    const ended = await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.sessionId).toBe(rootId);
    expect(ended.children).toEqual([
      expect.objectContaining({ sessionId: childId, state: 'stopped' }),
      expect.objectContaining({ sessionId: grandchildId, state: 'stopped' })
    ]);
    const output = await pollUntil(() => outputText(rootId), (text) => text.includes('parent child exit 0'), 5000);
    expect(output).toContain('grandchild done 3');
    expect(output).toContain('child grandchild exit 0');
  }, 120_000);

  it("closing a paused fork releases it to run on (js-debug cannot end a target it adopted), and says released", async () => {
    const rootId = await server.createSession('javascript', 'js-tree-close-child');
    expect((await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE })).success).toBe(true);
    await launch(parentFixture);
    const { sessionId: childId } = await waitForChildStop(rootId, /child\.js$/, CHILD_BREAKPOINT_LINE);

    const closed = await call<Closed>('close_debug_session', { sessionId: childId });
    expect(closed.success, JSON.stringify(closed)).toBe(true);
    expect(closed.released, JSON.stringify(closed)).toBe(true);
    expect(closed.processEnded).toBeUndefined();
    expect(closed.childrenClosed).toBeUndefined();
    expect((await rows()).some((row) => row.id === childId)).toBe(false);

    // The released fork finishes undebugged and the parent sees exit 0 and ends;
    // or, on a Node without the fix, the engine crashes the fork at the detach
    // (issue #1119: measured on this test too) and the parent ends with that.
    const ended = await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.sessionId).toBe(rootId);
    // The fork's row is gone, but what the tree did is not (issue #1128): it
    // stopped once before it was closed.
    expect(ended.message, JSON.stringify(ended)).toContain('Its child sessions stopped 1 time during this run.');
    expect(ended.message).not.toContain('without hitting any breakpoint');
    expect(ended.unhitBreakpoints).toBeUndefined();
    await releasedForkRanOrEngineCrashed(rootId);
  }, 120_000);

  it("restarting the parent closes the previous run's fork, and closing the parent takes the fork with it", async () => {
    const rootId = await server.createSession('javascript', 'js-tree-restart-close');
    expect((await call('set_breakpoint', { file: parentFixture, line: PARENT_BREAKPOINT_LINE })).success).toBe(true);
    expect((await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE })).success).toBe(true);

    const childOf = async (): Promise<Row | undefined> =>
      (await pollUntil(rows, (listing) => listing.some((row) => row.parentSessionId === rootId), 15000)).find((row) => row.parentSessionId === rootId);
    const pausedAtParent = async (answer: Stop): Promise<void> => {
      let paused = answer;
      if (answer.state !== 'paused') {
        paused = await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
      }
      expect(paused.state, JSON.stringify(paused)).toBe('paused');
      expect(fileOf(paused)).toMatch(/parent\.js$/);
      expect(lineOf(paused)).toBe(PARENT_BREAKPOINT_LINE);
    };

    await pausedAtParent(await launch(parentFixture));
    const firstChild = await childOf();
    expect(firstChild, 'the fork is reported while the parent is paused').toBeDefined();
    const firstChildStop = await call<Stop>('wait_for_stop', { sessionId: firstChild!.id, timeout: 30000 });
    expect(firstChildStop.state, JSON.stringify(firstChildStop)).toBe('paused');

    const restarted = await call<Stop>('restart_debugging', { sessionId: rootId });
    expect(restarted.success, JSON.stringify(restarted)).toBe(true);
    expect(restarted.childrenClosed, JSON.stringify(restarted)).toBe(1);
    await pausedAtParent(restarted);
    expect((await rows()).some((row) => row.id === firstChild!.id)).toBe(false);

    const secondChild = await childOf();
    expect(secondChild).toBeDefined();
    expect(secondChild!.id).not.toBe(firstChild!.id);
    const closed = await call<Closed>('close_debug_session', { sessionId: rootId });
    expect(closed.success, JSON.stringify(closed)).toBe(true);
    expect(closed.childrenClosed, JSON.stringify(closed)).toBe(1);
    expect(closed.processEnded).toBeUndefined();
    server.sessionId = undefined;
    expect(await rows()).toEqual([]);
  }, 120_000);

  it('with the child-session cap at 0 the program is still adopted and its fork is released by a throwaway attach', async () => {
    await server.close();
    await startClient({ DEBUG_MCP_MAX_CHILD_SESSIONS: '0' });
    const rootId = await server.createSession('javascript', 'js-tree-cap-0');
    expect((await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE })).success).toBe(true);
    const started = await launch(parentFixture);

    // No child session, no stop: the parent ends when the released fork exits
    // (normally or in the engine crash below) — inside the launch hold on a fast box, so the
    // launch answer itself may be the end.
    const ended = started.state === 'stopped' ? started : await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    if (ended !== started) {
      expect(ended.sessionId).toBe(rootId);
    }
    // A launch answer carries the exit code under `data`; a wait answer hoists it.
    const exitCode = ended.exitCode ?? (ended as { data?: { exitCode?: number } }).data?.exitCode;
    // A clean exit, or (only on a Node without the fix) the engine's own crash: issue #1119, above.
    if (hasInspectorSocketCrashFix(process.version)) {
      expect(exitCode, JSON.stringify(ended)).toBe(0);
    } else {
      expect([0, ...ENGINE_CRASH_EXIT_CODES], JSON.stringify(ended)).toContain(exitCode);
    }
    expect(ended.childrenReleased, JSON.stringify(ended)).toBe(1);
    expect(ended.children).toBeUndefined();
    // The count is explained where it appears (issue #1137): what it means,
    // that the fork was released, and which setting decided it — so "without
    // hitting any breakpoint" no longer reads as a wrong breakpoint.
    const RELEASED =
      '1 child process was released to run undebugged (child sessions are off: DEBUG_MCP_MAX_CHILD_SESSIONS=0): ' +
      'a breakpoint only it reaches will not hit.';
    // "to run undebugged" describes the release's intent, not proof the child
    // survived the engine's detach. Keep checking the server's exact wording.
    expect(JSON.stringify(ended)).toContain(RELEASED);
    // A launch that answered while the program was still running promised a
    // pause at the breakpoint; once the fork has been released, the same answer
    // says that promise cannot be kept for it.
    if (started !== ended && (started as Stop).childrenReleased === 1) {
      expect(JSON.stringify(started)).toContain(RELEASED);
    }
    expect((await rows()).filter((row) => row.parentSessionId === rootId)).toEqual([]);
    // The launch's exit code and what parent.js saw agree: 0 with a fork that ran, the crash code with one that crashed.
    expect(await releasedForkRanOrEngineCrashed(rootId), JSON.stringify(ended)).toBe(exitCode === 0 ? 'ran' : 'engine-crash');
  }, 120_000);

  /**
   * Lifecycle row 2 (docs/architecture/session-tree.md): the spike measured
   * that a program's exit kills its unreported forks within 300 ms, and left
   * an adopted one unmeasured. Measured here, 2026-11-05 with js-debug
   * v1.140.0: the adopted fork, paused on its breakpoint, is ended the
   * moment its parent exits (its `terminated` arrives at the parent's exit;
   * no exit code) — the launch owns the tree. The server keeps the child's
   * row until it is closed, as for any ended session.
   */
  it('an adopted fork paused on a breakpoint ends with its parent’s exit (measured), and its row says so', async () => {
    const rootId = await server.createSession('javascript', 'js-tree-parent-exits');
    expect((await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE })).success).toBe(true);
    await launch(parentExitsFixture);
    const { sessionId: childId } = await waitForChildStop(rootId, /child\.js$/, CHILD_BREAKPOINT_LINE);
    expect((await rows()).find((row) => row.id === childId)?.state).toBe('paused');

    // The parent exits 12 s after the fork (room for a slow CI runner to
    // adopt and observe the stop first), while the fork is still paused.
    const listing = await pollUntil(rows, (list) => list.find((row) => row.id === rootId)?.state === 'stopped', 30000);
    expect(listing.find((row) => row.id === rootId)?.state, JSON.stringify(listing)).toBe('stopped');
    const rootOutput = await pollUntil(() => outputText(rootId), (text) => text.includes('parent exiting'), 5000);
    expect(rootOutput).toContain('parent exiting');

    const childEnd = await pollUntil(rows, (list) => list.find((row) => row.id === childId)?.state === 'stopped', 10000);
    const childRow = childEnd.find((row) => row.id === childId);
    expect(childRow, JSON.stringify(childEnd)).toMatchObject({ state: 'stopped', parentSessionId: rootId });
    // Killed while paused: it never ran its ticks.
    expect(await outputText(rootId)).not.toContain('child done');
    const childEnded = await call<Stop>('wait_for_stop', { sessionId: childId, timeout: 5000 });
    expect(childEnded.state).toBe('stopped');
    expect(childEnded.exitCode).toBeUndefined();
  }, 120_000);

  /**
   * Issue #1211. A fork's connection is the adapter's own word for that
   * process, but the fork's session was read with the launch root's client
   * behaviour (which mirrors breakpoints to an in-session child and trusts
   * none of its own answers), so no adapter id ever reached the fork's
   * records. A breakpoint that bound on the line it was asked for was
   * verified by its location; one that bound on another line stayed
   * `verified: false` at the asked line after it had paused the fork there.
   */
  it("a fork's breakpoint that binds on another line is verified there, with the fork's own adapter id", async () => {
    const asked = shiftedLine('// ASKED');
    const bound = shiftedLine('// BOUND');
    expect(bound).toBe(asked + 1);
    const rootId = await server.createSession('javascript', 'js-tree-shifted-breakpoint');
    expect((await call('set_breakpoint', { file: childShiftedFixture, line: asked })).success).toBe(true);
    await launch(parentFixture, { args: ['child_shifted.js'] });

    const stop = await waitForChildStop(rootId, /child_shifted\.js$/, bound);
    const listed = await call<Listed>('list_breakpoints', { sessionId: stop.sessionId });
    expect(listed.breakpoints, JSON.stringify(listed)).toEqual([
      expect.objectContaining({ line: bound, requestedLine: asked, verified: true, verifiedBy: 'adapter', adapterId: expect.any(Number) })
    ]);

    expect((await call('close_debug_session', { sessionId: rootId })).success).toBe(true);
  }, 120_000);

  /**
   * Issue #1220. js-debug numbers a pending target's breakpoints from one
   * counter before its attach and from another after it: a breakpoint added
   * to a fork while it is paused comes back with the id the one set before
   * the adoption still holds, and the bind event and the stop then name both
   * by it. An id two records share addresses neither, so each record keeps
   * what the positional answer said about it. (If a later js-debug numbers
   * them apart, this case holds all the same.)
   */
  it('a breakpoint added to a paused fork and the one it was adopted with keep their own lines, whatever ids the adapter gives them', async () => {
    const first = shiftedLine('// BOUND');
    const second = shiftedLine('// SECOND');
    const rootId = await server.createSession('javascript', 'js-tree-added-breakpoint');
    expect((await call('set_breakpoint', { file: childShiftedFixture, line: first })).success).toBe(true);
    await launch(parentFixture, { args: ['child_shifted.js'] });
    const childId = (await waitForChildStop(rootId, /child_shifted\.js$/, first)).sessionId;

    const added = await call<ToolAnswer & { verified?: boolean }>('set_breakpoint', { sessionId: childId, file: childShiftedFixture, line: second });
    expect(added.success, JSON.stringify(added)).toBe(true);
    const lines = async (): Promise<Array<{ line: number; verified: boolean }>> =>
      (await call<Listed>('list_breakpoints', { sessionId: childId })).breakpoints.map(({ line, verified }) => ({ line, verified }));
    // The bind event of the new one follows its answer by a few milliseconds.
    const settled = await pollUntil(lines, (list) => list.every((bp) => bp.verified), 5000);
    expect(settled).toEqual([{ line: first, verified: true }, { line: second, verified: true }]);

    expect((await call('continue_execution', { sessionId: childId })).success).toBe(true);
    const next = await call<Stop>('wait_for_stop', { sessionId: childId, timeout: 30000 });
    expect(lineOf(next), JSON.stringify(next)).toBe(second);
    expect(await lines()).toEqual([{ line: first, verified: true }, { line: second, verified: true }]);

    expect((await call('close_debug_session', { sessionId: rootId })).success).toBe(true);
  }, 120_000);

  /**
   * Issue #1219. js-debug has no `setFunctionBreakpoints` and sends nothing
   * back for a request it does not know. Sent raw to the fork's connection,
   * the parent's function breakpoint held the adoption for 30 s until it
   * failed, and the fork was then left paused on its line breakpoint with no
   * session: the program never ended. Function breakpoints live in the
   * session's own program (the CDP bridge); in a fork they are reported as
   * not armed, and the fork is adopted in the usual time.
   */
  it('a function breakpoint on the parent does not hold up the fork: it is adopted, stops on its line breakpoint, and says the function breakpoint is not armed there', async () => {
    const rootId = await server.createSession('javascript', 'js-tree-function-breakpoint');
    expect((await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE })).success).toBe(true);
    const fnBp = await call('set_breakpoint', { function: 'noSuchFunction' });
    expect(fnBp.success, JSON.stringify(fnBp)).toBe(true);
    const startedAt = Date.now();
    await launch(parentFixture);

    const stop = await waitForChildStop(rootId, /child\.js$/, CHILD_BREAKPOINT_LINE);
    // Far inside the 30 s the unanswered request used to cost.
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    const childId = stop.sessionId;

    const listed = await call<ToolAnswer & { functionBreakpoints?: Array<{ functionName: string; verified: boolean; message?: string }> }>(
      'list_breakpoints', { sessionId: childId }
    );
    expect(listed.functionBreakpoints, JSON.stringify(listed)).toEqual([
      expect.objectContaining({ functionName: 'noSuchFunction', verified: false, message: expect.stringContaining('not armed in a child session') })
    ]);
    // Asked for on the child while it is paused, one is answered the same way, at once.
    const live = await call<ToolAnswer & { verified?: boolean; message?: string }>('set_breakpoint', { sessionId: childId, function: 'alsoNotThere' });
    expect(live.success, JSON.stringify(live)).toBe(true);
    expect(live.verified).toBe(false);
    expect(JSON.stringify(live)).toContain('not armed in a child session');

    // The fork is a live session: resumed past its ticks, the tree ends with its exit code.
    expect((await call('clear_breakpoints', { sessionId: childId })).success).toBe(true);
    expect((await call('continue_execution', { sessionId: childId })).success).toBe(true);
    const ended = await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.exitCode).toBe(0);
    expect(ended.childrenReleased).toBeUndefined();
    expect(await outputText(rootId)).toContain('child done 3');
  }, 120_000);

  it("a logpoint set on the parent reaches the fork: its lines are on the fork's own session, in order, and not in the program's output", async () => {
    const rootId = await server.createSession('javascript', 'js-tree-logpoint');
    const logpoint = await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE, logMessage: 'tick {i} total {total}' });
    expect(logpoint.success, JSON.stringify(logpoint)).toBe(true);
    await launch(parentFixture);

    const ended = await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.sessionId).toBe(rootId);
    await pollUntil(() => outputText(rootId), (text) => text.includes('parent child exit 0'), 5000);

    // The program's own output is the program's: the logpoint printed nothing into it (issue #1212).
    const rootOutput = await outputOf(rootId);
    const rootText = rootOutput.entries.map((e) => e.output).join('');
    expect(rootText).toContain('child done 3');
    expect(rootText).not.toContain('tick 0 total 0');
    // The same answer lists the tree, so a caller that reads only this session learns of the fork's.
    expect(rootOutput.children, JSON.stringify(rootOutput)).toEqual([
      { sessionId: expect.any(String), name: expect.stringMatching(/child\.js \[\d+\]$/), state: 'stopped', parentSessionId: rootId }
    ]);

    // The lines are on the session of the process that hit the logpoint, every one, in order.
    const childOutput = await outputOf(rootOutput.children![0].sessionId);
    expect(childOutput.entries.map((e) => e.output)).toEqual(['tick 0 total 0\n', 'tick 1 total 0\n', 'tick 2 total 1\n']);
    expect(childOutput.entries.every((e) => e.category === 'console')).toBe(true);
    // What it prints to inherited stdio is still read on the launch session, and the note says which is which.
    expect(childOutput.outputOn).toBe(rootId);
    expect(childOutput.note).toMatch(/writes to inherited stdio is on its launch session's buffer/);
    expect(childOutput.note).toMatch(/the lines of the logpoints it hit/);
    expect(childOutput.children).toBeUndefined();
  }, 120_000);

  it("a logpoint in a fork whose stdout the parent parses leaves that pipe alone: the protocol is intact and the lines are on the fork's session", async () => {
    // Before (issue #1212): the compiled logpoint fell back to the fork's own
    // console.log, the text went down the pipe, the parent reported its
    // protocol corrupted and exited 3, and no session showed the lines.
    const rootId = await server.createSession('javascript', 'js-tree-piped-logpoint');
    const first = await call('set_breakpoint', { file: childPipedFixture, line: CHILD_PIPED_FIRST_LINE, logMessage: 'fork first statement' });
    expect(first.success, JSON.stringify(first)).toBe(true);
    const tick = await call('set_breakpoint', { file: childPipedFixture, line: CHILD_PIPED_TICK_LINE, logMessage: 'fork tick n={n}' });
    expect(tick.success, JSON.stringify(tick)).toBe(true);
    await launch(parentPipedFixture);

    const ended = await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.sessionId).toBe(rootId);
    // The program behaved as it does without a debugger: three protocol lines, exit 0.
    expect(ended.exitCode, JSON.stringify(ended)).toBe(0);
    const rootOutput = await pollUntil(() => outputOf(rootId), (out) => out.entries.some((e) => e.output.includes('protocol')), 5000);
    const rootText = rootOutput.entries.map((e) => e.output).join('');
    expect(rootText).toContain('protocol ok 3');
    expect(rootText).not.toContain('fork tick');
    expect(rootText).not.toContain('fork first statement');

    // Every line, the fork's first statement included, in order, on the fork's session.
    expect(rootOutput.children, JSON.stringify(rootOutput)).toHaveLength(1);
    const childOutput = await outputOf(rootOutput.children![0].sessionId);
    expect(childOutput.entries.map((e) => e.output)).toEqual([
      'fork first statement\n',
      'fork tick n=0\n',
      'fork tick n=1\n',
      'fork tick n=2\n'
    ]);
    // This fork's stdout is a pipe: no session shows it, and the note does not claim the launch session does.
    expect(rootText).not.toContain('{"n":1}');
    expect(childOutput.note).toMatch(/what it writes to a pipe is read by its parent process only/);
  }, 120_000);

  it('marks a fork-bound unhit breakpoint verified: true with no false unbound warning when the fork never executes that branch (issue #1150)', async () => {
    const rootId = await server.createSession('javascript', 'js-tree-fork-verified-unhit');
    // Conditional false so the breakpoint binds in child.js (never loaded by parent.js) without pausing.
    const bp = await call('set_breakpoint', {
      file: childFixture,
      line: CHILD_BREAKPOINT_LINE,
      condition: 'i === 999'
    });
    expect(bp.success, JSON.stringify(bp)).toBe(true);
    const started = await launch(parentFixture);
    const ended = started.state === 'stopped'
      ? started
      : await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.warning, JSON.stringify(ended)).toBeUndefined();
    const unhit = ended.unhitBreakpoints ?? ended.data?.unhitBreakpoints;
    expect(unhit, JSON.stringify(ended)).toEqual([
      expect.objectContaining({ line: CHILD_BREAKPOINT_LINE, verified: true })
    ]);
    expect(ended.message, JSON.stringify(ended)).toContain(`Verified but never hit: child.js:${CHILD_BREAKPOINT_LINE}.`);
  }, 120_000);

  it('qualifies the end summary and unbound warning when autoAttachChildProcesses: false turns fork debugging off (issue #1150)', async () => {
    const rootId = await server.createSession('javascript', 'js-tree-opt-out');
    const bp = await call('set_breakpoint', { file: childFixture, line: CHILD_BREAKPOINT_LINE });
    expect(bp.success, JSON.stringify(bp)).toBe(true);
    const started = await call<Stop>('start_debugging', {
      scriptPath: parentFixture,
      breakOnExceptions: 'none',
      dapLaunchArgs: { stopOnEntry: false, autoAttachChildProcesses: false }
    });
    expect(started.success, JSON.stringify(started)).toBe(true);
    const ended = started.state === 'stopped'
      ? started
      : await call<Stop>('wait_for_stop', { sessionId: rootId, timeout: 30000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.message, JSON.stringify(ended)).toContain(
      'without hitting any breakpoint in the launched process (child-process debugging was off via autoAttachChildProcesses: false, so any child processes would not be debugged).'
    );
    if (ended.warning) {
      expect(ended.warning).toContain('autoAttachChildProcesses: false');
    }
  }, 120_000);
});
