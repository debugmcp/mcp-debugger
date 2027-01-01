/**
 * Logpoints (milestone M3): a `logMessage` never reaches the engine (its own
 * `{…}` parser aborts the adapter on a COBOL name, measured); the shim sets a
 * plain breakpoint, interpolates `{WS-NAME}` with its COBOL evaluator at the
 * stop, emits the text as an `output` event and resumes, so the client never
 * sees the stop. A pausing breakpoint on the same stop logs and pauses.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import path from 'node:path';
import { CobolAdapterPolicy, toWireSourceBreakpoint } from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { MAX_STEP_ITERATIONS, Router } from '../../../src/shim/router.js';
import { installMemory } from './fake-engine.js';
import { callsManifest, callsMemory, helloManifest, helloMemory } from './fixtures.js';
import { bringUp, frame, startShim, tick, waitFor, type Harness } from './harness.js';

const ROOT = path.resolve('/work/cobol/examples');
const HELLO_COB = path.join(ROOT, 'hello.cob');

interface Rig {
  sends: DebugProtocol.SetBreakpointsArguments[];
  commands: string[];
}

function rig(h: Harness, position: DebugProtocol.StackFrame): Rig {
  const out: Rig = { sends: [], commands: [] };
  const ids = new Map<number, number>();
  let next = 1;
  h.engine.on('setBreakpoints', (args: DebugProtocol.SetBreakpointsArguments) => {
    out.sends.push(args);
    return {
      breakpoints: (args.breakpoints ?? []).map((bp) => {
        if (!ids.has(bp.line)) {
          ids.set(bp.line, next++);
        }
        return { id: ids.get(bp.line), line: bp.line, verified: true };
      })
    };
  });
  h.engine.on('stackTrace', () => ({ stackFrames: [{ ...position, source: position.source ? { ...position.source } : undefined }], totalFrames: 1 }));
  h.engine.on('continue', () => {
    out.commands.push('continue');
    setImmediate(() => h.engine.emit('continued', { threadId: 1, allThreadsContinued: true }));
    return { allThreadsContinued: true };
  });
  return out;
}

describe('cobol shim logpoints', () => {
  let h: Harness | undefined;

  /**
   * The engine as CodeLLDB 1.12.3 answers inside a CALL (measured, review of #1526): no
   * `totalFrames`; the CALLed program's body frame (`CALLSUB_`) over its C entry wrapper
   * (`CALLSUB`), and the caller suspended in the CALL at its generated-C line, not at the
   * COBOL statement. A breakpoint hit cuts the `next` or `stepOut` in flight short, and the
   * thread plan is gone: the shim must carry the step on itself.
   */
  function codelldbCallEngine(h: Harness, start: DebugProtocol.StackFrame[]) {
    const main = path.join(ROOT, 'calls', 'main.cob');
    const sub = path.join(ROOT, 'calls', 'sub.cob');
    const mainC = path.join(ROOT, 'build', 'main.c');
    const subC = path.join(ROOT, 'build', 'sub.c');
    const state = { stack: start, commands: [] as string[] };
    const stop = (reason: string, hitBreakpointIds?: number[]) =>
      setImmediate(() => h.engine.emit('stopped', { reason, threadId: 1, ...(hitBreakpointIds ? { hitBreakpointIds } : {}) }));
    h.engine.on('stackTrace', (args: DebugProtocol.StackTraceArguments) => ({
      stackFrames: state.stack.slice(0, args.levels || state.stack.length).map(f => ({ ...f, source: f.source ? { ...f.source } : undefined }))
    }));
    h.engine.on('next', () => {
      state.commands.push('next');
      const top = state.stack[0];
      if (top.name === 'CALLMAIN_' && top.line === 13 && top.source?.path === main) {
        // LLDB's next over the CALL is cut short by the breakpoint on line 15 of the callee.
        state.stack = [frame(1, 'CALLSUB_', sub, 15), frame(4, 'CALLSUB', subC, 30), frame(2, 'CALLMAIN_', mainC, 150), frame(3, 'main', mainC, 40)];
        stop('breakpoint', [1]);
      } else if (top.name === 'CALLSUB') {
        state.stack = state.stack.slice(1);
        stop('step');
      } else {
        state.stack = [frame(2, 'CALLMAIN_', main, 14), frame(3, 'main', mainC, 40)];
        stop('step');
      }
      return {};
    });
    h.engine.on('stepOut', () => {
      state.commands.push('stepOut');
      const top = state.stack[0];
      if (top.name === 'CALLSUB_' && top.line === 14) {
        // A stepOut from line 14 is cut short by the breakpoint on line 15 of the same frame.
        state.stack = [frame(1, 'CALLSUB_', sub, 15), ...state.stack.slice(1)];
        stop('breakpoint', [1]);
      } else {
        state.stack = state.stack.slice(1);
        stop('step');
      }
      return {};
    });
    return { state, main, sub, mainC, subC };
  }

  it.each([{ logMessage: 'inside' }, { condition: 'LK-A = 99' }])('carries a next across a CALL on past %j in the callee, as CodeLLDB frames it', async bp => {
    h = await startShim({ manifests: [callsManifest(ROOT)], engineSetup: e => installMemory(e, callsMemory()) });
    await bringUp(h);
    const r = rig(h, frame(2, 'CALLMAIN_', path.join(ROOT, 'calls', 'main.cob'), 13));
    const engine = codelldbCallEngine(h, [frame(2, 'CALLMAIN_', path.join(ROOT, 'calls', 'main.cob'), 13), frame(3, 'main', path.join(ROOT, 'build', 'main.c'), 40)]);
    await h.client.request('setBreakpoints', { source: { path: engine.sub }, breakpoints: [{ line: 15, ...bp }] });
    await h.client.request('next', { threadId: 1 });
    const stopped = (await h.client.nextEvent('stopped')).body as DebugProtocol.StoppedEvent['body'];
    expect(stopped).toMatchObject({ reason: 'step' });
    expect(stopped.hitBreakpointIds).toBeUndefined();
    // Out of the body frame and its C wrapper, then the walk's next to the caller's next statement.
    expect(engine.state.commands).toEqual(['next', 'stepOut', 'stepOut', 'next']);
    expect(engine.state.stack[0]).toMatchObject({ name: 'CALLMAIN_', line: 14 });
    expect(r.commands).toEqual([]);
    if ('logMessage' in bp) {
      await expectLoggedOnce(h, 'inside');
    }
  });

  it('stops a next across a CALL at a TRUE condition in the callee, as a breakpoint', async () => {
    h = await startShim({ manifests: [callsManifest(ROOT)], engineSetup: e => installMemory(e, callsMemory()) });
    await bringUp(h);
    rig(h, frame(2, 'CALLMAIN_', path.join(ROOT, 'calls', 'main.cob'), 13));
    const engine = codelldbCallEngine(h, [frame(2, 'CALLMAIN_', path.join(ROOT, 'calls', 'main.cob'), 13), frame(3, 'main', path.join(ROOT, 'build', 'main.c'), 40)]);
    await h.client.request('setBreakpoints', { source: { path: engine.sub }, breakpoints: [{ line: 15, condition: 'LK-A = 1000' }] });
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'breakpoint' });
    expect(engine.state.commands).toEqual(['next']);
  });

  it.each([{ logMessage: 'inside' }, { condition: 'LK-A = 99' }])('sends stepOut again when %j cuts it short in its own frame', async bp => {
    h = await startShim({ manifests: [callsManifest(ROOT)], engineSetup: e => installMemory(e, callsMemory()) });
    await bringUp(h);
    const sub = path.join(ROOT, 'calls', 'sub.cob');
    const mainC = path.join(ROOT, 'build', 'main.c');
    rig(h, frame(1, 'CALLSUB_', sub, 14));
    const engine = codelldbCallEngine(h, [frame(1, 'CALLSUB_', sub, 14), frame(4, 'CALLSUB', path.join(ROOT, 'build', 'sub.c'), 30), frame(2, 'CALLMAIN_', mainC, 150), frame(3, 'main', mainC, 40)]);
    await h.client.request('setBreakpoints', { source: { path: sub }, breakpoints: [{ line: 15, ...bp }] });
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'step' });
    // Cut short on line 15, sent again, then the walk out of the wrapper to the caller's statement.
    expect(engine.state.commands).toEqual(['stepOut', 'stepOut', 'next', 'next']);
    expect(engine.state.stack[0]).toMatchObject({ name: 'CALLMAIN_', line: 14 });
  });

  /**
   * A scripted engine for the recovery schedules of the step review (#1526): each `next` or
   * `stepOut` takes the next entry, which says the stack it leaves and the stop it reports.
   * The stacks are CodeLLDB-shaped (no `totalFrames`, a suspended caller at a generated-C line).
   */
  function scriptedEngine(h: Harness, start: DebugProtocol.StackFrame[], script: Array<{ stack: DebugProtocol.StackFrame[]; hit?: number }>) {
    const state = { stack: start, commands: [] as string[] };
    h.engine.on('stackTrace', (args: DebugProtocol.StackTraceArguments) => ({
      stackFrames: state.stack.slice(0, args.levels || state.stack.length).map(f => ({ ...f, source: f.source ? { ...f.source } : undefined }))
    }));
    const step = (command: string) => () => {
      state.commands.push(command);
      const entry = script.shift();
      if (!entry) return {};
      state.stack = entry.stack;
      setImmediate(() => h.engine.emit('stopped', { reason: entry.hit ? 'breakpoint' : 'step', threadId: 1, ...(entry.hit ? { hitBreakpointIds: [entry.hit] } : {}) }));
      return {};
    };
    h.engine.on('next', step('next'));
    h.engine.on('stepOut', step('stepOut'));
    return state;
  }

  const MAIN = path.join(ROOT, 'calls', 'main.cob');
  const SUB = path.join(ROOT, 'calls', 'sub.cob');
  const MAIN_C = path.join(ROOT, 'build', 'main.c');
  const SUB_C = path.join(ROOT, 'build', 'sub.c');
  const logged = (h: Harness, text: string) =>
    h.client.events('output').filter(e => (e.body as DebugProtocol.OutputEvent['body']).output.includes(text)).length;

  async function expectLoggedOnce(h: Harness, ...messages: string[]) {
    await waitFor(() => messages.every(text => logged(h, text) > 0));
    for (const text of messages) {
      expect(logged(h, text)).toBe(1);
    }
  }

  const origin = frame(2, 'CALLMAIN_', MAIN, 13);
  const callee = frame(1, 'CALLSUB_', SUB, 15);
  const callers = ['C', 'R0', 'R1'].map((name, i) => frame(10 + i, name, undefined, 1));
  const padding = (count: number) => Array.from({ length: count }, (_, i) => frame(100 + i, 'runtime_' + i, undefined, 1));
  const alias = [origin, ...callers].map(f => ({ ...f, id: f.id + 20 }));

  it.each([
    ['stack unavailable after the hit', [], [], 'unknown'],
    ['origin last with its caller cut off', callers.slice(0, 1), [callee, ...padding(62), origin, callers[0]], 'unique activation'],
    ['visible alias with the origin hidden', callers, [callee, ...alias, ...padding(60), origin, ...callers], 'unique activation'],
    ['origin just outside the read', callers, [callee, ...padding(63), origin, ...callers], 'not within the first 64'],
    ['two visible activations with identical callers', callers, [callee, ...alias, origin, ...callers], 'occurs 2 times'],
    ['only the third caller differs', callers, [callee, origin, ...callers.slice(0, 2), frame(13, 'OTHER', undefined, 1)], 'different callers']
  ] as const)('interrupts next safely: %s', async (_, below, stack, why) => {
    h = await startShim({ manifests: [callsManifest(ROOT)] });
    await bringUp(h);
    rig(h, origin);
    const engine = scriptedEngine(h, [origin, ...below], [
      { stack: [...stack], hit: 1 },
      // Make an erroneous resume observable without waiting for a timeout.
      { stack: [frame(2, 'CALLMAIN_', MAIN, 14), ...below] }
    ]);
    await h.client.request('setBreakpoints', { source: { path: SUB }, breakpoints: [{ line: 15, logMessage: 'cut' }] });
    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(engine.commands).toEqual(['next']);
    expect(stopped.body).toMatchObject({ reason: 'breakpoint', description: expect.stringMatching(/Step interrupted.*could not be resumed/) });
    expect(stopped.body).toMatchObject({ description: expect.stringContaining(why) });
  });

  it('judges the caller if recovery returns past the original frame on a complete read', async () => {
    h = await startShim({ manifests: [callsManifest(ROOT)] });
    await bringUp(h);
    rig(h, origin);
    const caller = frame(3, 'main', MAIN_C, 40);
    const engine = scriptedEngine(h, [origin, caller], [
      { stack: [callee, origin, caller], hit: 1 },
      { stack: [caller] }
    ]);
    await h.client.request('setBreakpoints', { source: { path: SUB }, breakpoints: [{ line: 15, logMessage: 'cut' }] });
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'step' });
    expect(engine.commands).toEqual(['next', 'stepOut']);
  });

  it('checks the callers of a later next issued from generated C', async () => {
    h = await startShim({ manifests: [callsManifest(ROOT)] });
    await bringUp(h);
    rig(h, origin);
    const engine = scriptedEngine(h, [origin], [
      { stack: [frame(2, 'CALLMAIN_', MAIN_C, 150), ...callers] },
      { stack: [callee, origin], hit: 1 },
      { stack: [frame(2, 'CALLMAIN_', MAIN, 14)] }
    ]);
    await h.client.request('setBreakpoints', { source: { path: SUB }, breakpoints: [{ line: 15, logMessage: 'cut' }] });
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'breakpoint', description: expect.stringContaining('different callers') });
    expect(engine.commands).toEqual(['next', 'next']);
  });

  it('bounds repeated recovery sends while the origin remains below the top', async () => {
    h = await startShim({ manifests: [callsManifest(ROOT)] });
    await bringUp(h);
    rig(h, origin);
    const engine = scriptedEngine(h, [origin], [
      ...Array.from({ length: MAX_STEP_ITERATIONS }, (_, i) => ({ stack: [callee, origin], hit: i === 0 ? 1 : undefined })),
      { stack: [frame(2, 'CALLMAIN_', MAIN, 14)] }
    ]);
    await h.client.request('setBreakpoints', { source: { path: SUB }, breakpoints: [{ line: 15, logMessage: 'cut' }] });
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped', 15000)).body).toMatchObject({
      reason: 'breakpoint', description: expect.stringContaining('recovery reached')
    });
    expect(engine.commands).toHaveLength(MAX_STEP_ITERATIONS);
  }, 20000);

  it('keeps only the original next owed when recovery hits a different activation of the callee', async () => {
    h = await startShim({ manifests: [callsManifest(ROOT)] });
    await bringUp(h);
    rig(h, origin);
    const engine = scriptedEngine(h, [origin, ...callers], [
      { stack: [callee, origin, ...callers], hit: 1 },
      { stack: [callee, frame(7, 'wrapper', SUB_C, 30), origin, ...callers], hit: 1 },
      { stack: [frame(2, 'CALLMAIN_', MAIN, 14), ...callers] }
    ]);
    await h.client.request('setBreakpoints', { source: { path: SUB }, breakpoints: [{ line: 15, logMessage: 'cut' }] });
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'step' });
    expect(engine.commands).toEqual(['next', 'stepOut', 'stepOut']);
  });

  it.each([
    [{ logMessage: 'in-callee' }, { logMessage: 'at-return' }],
    [{ condition: 'LK-A = 99' }, { condition: 'WS-ARG-A = 99' }]
  ])('still owes a stepOut cut short in the callee when the recovery lands on another consumed hit (%j, %j)', async (callee, returnSite) => {
    h = await startShim({ manifests: [callsManifest(ROOT)], engineSetup: e => installMemory(e, callsMemory()) });
    await bringUp(h);
    rig(h, frame(2, 'CALLMAIN_', MAIN, 13));
    const engine = scriptedEngine(h, [frame(2, 'CALLMAIN_', MAIN, 13), frame(3, 'main', MAIN_C, 40)], [
      // stepOut from CALLMAIN_ is cut short in the CALLed program,
      { stack: [frame(1, 'CALLSUB_', SUB, 15), frame(4, 'CALLSUB', SUB_C, 30), frame(2, 'CALLMAIN_', MAIN_C, 150), frame(3, 'main', MAIN_C, 40)], hit: 1 },
      // the recovery climbs out of the body frame and its wrapper,
      { stack: [frame(4, 'CALLSUB', SUB_C, 30), frame(2, 'CALLMAIN_', MAIN_C, 150), frame(3, 'main', MAIN_C, 40)] },
      // and lands back in CALLMAIN_ on the return site's own consumed hit:
      { stack: [frame(2, 'CALLMAIN_', MAIN, 14), frame(3, 'main', MAIN_C, 40)], hit: 2 },
      // the stepOut from CALLMAIN_ is still owed, and ends in its caller.
      { stack: [frame(3, 'main', MAIN_C, 41)] }
    ]);
    await h.client.request('setBreakpoints', { source: { path: SUB }, breakpoints: [{ line: 15, ...callee }] });
    await h.client.request('setBreakpoints', { source: { path: MAIN }, breakpoints: [{ line: 14, ...returnSite }] });
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'step' });
    expect(engine.commands).toEqual(['stepOut', 'stepOut', 'stepOut', 'stepOut']);
    expect(engine.stack[0]).toMatchObject({ name: 'main' });
    if ('logMessage' in callee) {
      await expectLoggedOnce(h, 'in-callee', 'at-return');
      expectRecoveryOrder(h);
    }
  });

  function expectRecoveryOrder({ client }: Harness) {
    const [inside, returned] = client.events('output');
    expect(inside.body).toMatchObject({ output: 'in-callee\n' });
    expect(returned.body).toMatchObject({ output: 'at-return\n' });
    expect(client.received.indexOf(inside)).toBeLessThan(client.received.indexOf(returned));
    expect(client.received.indexOf(returned)).toBeLessThan(client.received.indexOf(client.events('stopped')[0]));
  }

  it('lands a next whose recovery returns onto a consumed hit on the next statement there, logging both once', async () => {
    h = await startShim({ manifests: [callsManifest(ROOT)], engineSetup: e => installMemory(e, callsMemory()) });
    await bringUp(h);
    rig(h, frame(2, 'CALLMAIN_', MAIN, 13));
    const engine = scriptedEngine(h, [frame(2, 'CALLMAIN_', MAIN, 13), frame(3, 'main', MAIN_C, 40)], [
      { stack: [frame(1, 'CALLSUB_', SUB, 15), frame(4, 'CALLSUB', SUB_C, 30), frame(2, 'CALLMAIN_', MAIN_C, 150), frame(3, 'main', MAIN_C, 40)], hit: 1 },
      { stack: [frame(4, 'CALLSUB', SUB_C, 30), frame(2, 'CALLMAIN_', MAIN_C, 150), frame(3, 'main', MAIN_C, 40)] },
      { stack: [frame(2, 'CALLMAIN_', MAIN, 14), frame(3, 'main', MAIN_C, 40)], hit: 2 }
    ]);
    await h.client.request('setBreakpoints', { source: { path: SUB }, breakpoints: [{ line: 15, logMessage: 'in-callee' }] });
    await h.client.request('setBreakpoints', { source: { path: MAIN }, breakpoints: [{ line: 14, logMessage: 'at-return' }] });
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'step' });
    expect(engine.commands).toEqual(['next', 'stepOut', 'stepOut']);
    expect(engine.stack[0]).toMatchObject({ name: 'CALLMAIN_', line: 14 });
    await expectLoggedOnce(h, 'in-callee', 'at-return');
    expectRecoveryOrder(h);
  });

  it.each([
    ['a recursive activation of the frame', [frame(5, 'CALLMAIN_', MAIN, 12), frame(2, 'CALLMAIN_', MAIN_C, 150), frame(3, 'main', MAIN_C, 40)], 12],
    ['another activation of the same name under a different caller', [frame(1, 'CALLSUB_', SUB, 15), frame(4, 'CALLSUB', SUB_C, 30), frame(6, 'CALLMAIN_', MAIN_C, 150), frame(7, 'OTHER_', MAIN_C, 60)], 15],
    ['an origin beyond the 64-frame lookup', [frame(1, 'CALLSUB_', SUB, 15), ...Array.from({ length: 70 }, (_, k) => frame(100 + k, `cob_runtime_${k}`, undefined, 1)), frame(2, 'CALLMAIN_', MAIN_C, 150)], 15]
  ] as const)('does not guess when the step frame is %s: the cut stop is shown, saying why', async (_what, cut, line) => {
    h = await startShim({ manifests: [callsManifest(ROOT)], engineSetup: e => installMemory(e, callsMemory()) });
    await bringUp(h);
    rig(h, frame(2, 'CALLMAIN_', MAIN, 13));
    const engine = scriptedEngine(h, [frame(2, 'CALLMAIN_', MAIN, 13), frame(3, 'main', MAIN_C, 40)], [{ stack: [...cut], hit: 1 }]);
    await h.client.request('setBreakpoints', { source: { path: line === 12 ? MAIN : SUB }, breakpoints: [{ line, logMessage: 'cut' }] });
    await h.client.request('next', { threadId: 1 });
    const stopped = (await h.client.nextEvent('stopped')).body as DebugProtocol.StoppedEvent['body'];
    expect(stopped.reason).not.toBe('step');
    expect(stopped.description).toMatch(/interrupted by a logpoint or a false breakpoint condition.*could not be resumed/);
    expect(engine.commands).toEqual(['next']);
  });

  it('does not apply the native conflict note to a local condition', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const set = await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      { line: 32, condition: 'WS-IDX > 1' }, { line: 32, condition: ' /py True ' }
    ] });
    const answers = (set.body as DebugProtocol.SetBreakpointsResponse['body']).breakpoints;
    expect(answers[0].message).toBeUndefined();
    expect(answers[1].message).toContain('condition not applied');
  });

  it('requires a unique program for a line in a shared source', async () => {
    const manifest = helloManifest(ROOT);
    const other = helloManifest(ROOT).programs[0];
    manifest.programs[0].procedure.statements.push({ sourceFileId: 1, line: 37, verb: 'MOVE' });
    other.programId = 'OTHER';
    other.cFunction = 'OTHER_';
    other.cEntry = 'OTHER';
    other.procedure.paragraphs = other.procedure.paragraphs.slice(0, 1);
    manifest.programs.push(other);
    h = await startShim({ manifests: [manifest] });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const reply = await h.client.request('setBreakpoints', { source: { path: HELLO_COB },
      breakpoints: [32, 37].map(line => ({ line, condition: 'WS-IDX > 1' })) });
    expect(reply.body).toMatchObject({ breakpoints: [
      { verified: false, message: expect.stringContaining('unique program') }, { verified: true }
    ] });
    expect(r.sends[0].breakpoints).toEqual([{ line: 37 }]);
    const missing = await h.client.request('setBreakpoints', { source: { path: SUB },
      breakpoints: [{ line: 15, condition: 'WS-IDX > 1' }] });
    expect(missing.body).toMatchObject({ breakpoints: [
      { verified: false, message: expect.stringContaining('no symbol manifest for ' + SUB) }
    ] });
  });

  it.each(['WS-NAME', 'WS-AMOUNT'])('rejects a non-scalar or non-numeric subscript %s', async index => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const reply = await h.client.request('setBreakpoints', { source: { path: HELLO_COB },
      breakpoints: [{ line: 32, condition: `WS-AMOUNT(${index}) > 0` }] });
    expect(reply.body).toMatchObject({ breakpoints: [
      { verified: false, message: expect.stringContaining(index + ' must be a scalar number') }
    ] });
    expect(r.sends.flatMap(s => s.breakpoints ?? [])).toEqual([]);
  });

  it('withholds invalid manifest operands individually', async () => {
    const manifest = helloManifest(ROOT);
    const item = manifest.programs[0].items.find(i => i.name === 'WS-SCALED')!;
    item.picture = 'N(4)';
    item.attr!.type = 0x40;
    h = await startShim({ manifests: [manifest] });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const conditions = ["WS-SCALED = 'AB'", "WS-GROUP = 'X'", 'WS-AMOUNT > 1', 'WS-STATUS-ACTIVE = 1', 'WS-NAME = 1', 'MISSING = 1', 'WS-ID = 1', 'WS-AMOUNT(6) > 0', 'WS-NAME(19:4) = "XY"'];
    const reply = await h.client.request('setBreakpoints', { source: { path: HELLO_COB },
      breakpoints: [...conditions.map(condition => ({ line: 32, condition })), { line: 33 }] });
    const answers = (reply.body as DebugProtocol.SetBreakpointsResponse['body']).breakpoints;
    expect(r.sends[0].breakpoints).toEqual([{ line: 33 }]);
    conditions.forEach((condition, i) => expect(answers[i]).toMatchObject({ verified: false, message: expect.stringContaining(condition) }));
    expect(answers.at(-1)?.verified).toBe(true);
  });

  it('uses evaluate references, adjacent quotes and right padding on the shorter item', async () => {
    const memory = helloMemory();
    memory.b_24.bytes.set(Buffer.from("O'NEIL".padEnd(20)), 4);
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: e => installMemory(e, memory) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const reply = await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      { line: 32, condition: "WS-NAME IN WS-GROUP(1:6) = 'O''NEIL' AND WS-STATUS = 'A   ' AND WS-AMOUNT(WS-IDX) = 200" },
      { line: 33, condition: 'WS-AMOUNT(1) = WS-AMOUNT(2)' }
    ] });
    expect(r.sends[0].breakpoints).toHaveLength(2);
    expect(reply.success).toBe(true);
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1, 2, 999] });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ hitBreakpointIds: [1, 999] });
  });

  it('requires a path and a manifest and keeps explicit engine expressions', async () => {
    h = await startShim({});
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const bp = { line: 32, condition: 'RX > 1' };
    expect((await h.client.request('setBreakpoints', { source: {}, breakpoints: [bp] })).success).toBe(false);
    const set = await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [bp, { line: 33, condition: '/py True' }] });
    expect((set.body as DebugProtocol.SetBreakpointsResponse['body']).breakpoints[0]).toMatchObject({
      verified: false, message: expect.stringMatching(/^Withheld .*manifest.*sources/)
    });
    expect(r.sends[0].breakpoints).toEqual([{ line: 33, condition: '/py True' }]);
  });

  it('forwards bare conditions in native mode', async () => {
    h = await startShim({});
    await bringUp(h, { expressions: 'native' });
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const breakpoints = [{ line: 32, condition: 'b_18[0] == 82' }];
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints });
    expect(r.sends[0].breakpoints).toEqual(breakpoints);
  });

  it.each([true, false])('preserves a step landing or pending pause on a false hit (pause=%s)', async pause => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: e => installMemory(e, helloMemory()) });
    await bringUp(h);
    const pos = frame(1, 'HELLO_', HELLO_COB, 32);
    const r = rig(h, pos);
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 33, condition: 'WS-IDX > 5' }] });
    h.engine.on('next', () => ({}));
    h.engine.on('pause', () => ({}));
    await h.client.request('next', { threadId: 1 });
    if (pause) await h.client.request('pause', { threadId: 1 });
    pos.line = 33;
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    const stop = await h.client.nextEvent('stopped');
    expect(stop.body).toMatchObject({ reason: pause ? 'pause' : 'step' });
    expect(stop.body).not.toHaveProperty('hitBreakpointIds');
    expect(r.commands).toEqual([]);
  });

  it('filters COBOL conditions before logging or pausing and keeps native conditions on the wire', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      { line: 32, condition: 'WS-SCALED > -123.45' },
      { line: 32, condition: "WS-STATUS = 'R'", logMessage: 'wrong' },
      { line: 32, logMessage: 'plain' },
      { line: 33, condition: "WS-NAME = 'ALICE' AND NOT WS-SCALED >= WS-ID OF WS-GROUP OR WS-STATUS <> 'A'" },
      { line: 34, condition: '/nat b_19[0] == 1' }
    ] });
    const hit = (ids: number[]) => h!.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: ids });
    hit([1]);
    // The engine can receive continue before the client reads the logpoint output.
    await waitFor(() => (r.commands.length > 0 && h!.client.events('output').length > 0)
      || h!.client.events('stopped').length > 0);
    expect(r.commands).toEqual(['continue']);
    expect(h.client.events('output').map(e => e.body)).toEqual([{ category: 'console', output: 'plain\n' }]);
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(r.sends[0].breakpoints).toEqual([{ line: 32 }, { line: 33 }, { line: 34, condition: '/nat b_19[0] == 1' }]);
    hit([1, 2]);
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ hitBreakpointIds: [1, 2] });
  });

  it('compares exact decimals and padded text, short-circuits and preserves unrelated hits', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      { line: 32, condition: 'ws-scaled < -123.449999999999999999 AND WS-IDX = +2.00' },
      { line: 33, condition: 'WS-IDX <> 2 AND WS-AMOUNT(WS-IDX + 8) > 0 OR WS-SCALED > 0' },
      { line: 34, condition: "WS-STATUS = 'A' OR WS-AMOUNT(WS-IDX + 8) > 0 AND WS-IDX > 3" },
      { line: 35, condition: "WS-NAME > 'ALICE''S'" },
      { line: 36, condition: 'WS-NAME == "ALICE" AND WS-NAME > "ALI"' }
    ] });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1, 2, 3, 4, 5, 999] });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ hitBreakpointIds: [1, 3, 5, 999] });
    expect(r.commands).toEqual([]);
  });

  it("evaluates COBOL's infix NOT = / NOT < / NOT > at the hit (issue #1526)", async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      { line: 32, condition: 'WS-IDX NOT = 2' },
      { line: 33, condition: "WS-NAME NOT = 'BOB'" },
      { line: 34, condition: 'WS-IDX NOT > 2 AND WS-IDX NOT < 2' },
      { line: 35, condition: "NOT WS-STATUS NOT = 'A'" },
      { line: 36, condition: 'WS-IDX not < 3' }
    ] });
    // No condition reaches the engine: the shim decides each one at the hit.
    expect(r.sends[0].breakpoints).toEqual([{ line: 32 }, { line: 33 }, { line: 34 }, { line: 35 }, { line: 36 }]);
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1, 2, 3, 4, 5] });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ hitBreakpointIds: [2, 3, 4] });
    expect(r.commands).toEqual([]);
  });

  it.each([
    { stepping: false, logpoint: false },
    { stepping: true, logpoint: false },
    { stepping: true, logpoint: true }
  ])('lets a pause take over during evaluation (stepping=$stepping, logpoint=$logpoint)', async ({ stepping, logpoint }) => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: e => installMemory(e, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const bp = logpoint ? { logMessage: 'index {WS-IDX}' } : { condition: 'WS-IDX > 5' };
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, ...bp }] });
    h.engine.on('next', () => ({}));
    h.engine.on('pause', () => ({}));
    if (stepping) await h.client.request('next', { threadId: 1 });
    const abort = vi.spyOn(Router.prototype as unknown as { abortStepLoop(): void }, 'abortStepLoop');
    const read = h.engine.handler('readMemory')!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.engine.on('readMemory', async (args, request) => {
      await gate;
      return read(args, request);
    });
    const reading = h.engine.waitForRequest('readMemory');
    const hit = { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] };
    h.engine.emit('stopped', hit);
    await reading;
    // Client responses are queued behind the stop being evaluated.
    const sent = h.engine.waitForRequest('pause');
    const paused = h.client.request('pause', { threadId: 1 });
    await sent;
    release();
    expect((await paused).success).toBe(true);
    h.engine.emit('stopped', hit);
    const stop = await h.client.nextEvent('stopped');
    expect(stop.body).toMatchObject({ reason: 'pause' });
    if (logpoint) {
      expect(stop.body).toEqual({ reason: 'pause', threadId: 1, description: 'Paused (on a logpoint line)' });
      expect(h.client.events('output')).toHaveLength(1);
    }
    expect(r.commands).toEqual([]);
    expect(h.engine.received('next')).toHaveLength(stepping ? 1 : 0);
    // Waiting for the requested pause is no longer a planning window.
    expect(abort).not.toHaveBeenCalled();
  });

  it.each([
    ['missing frame', [], 'WS-IDX > 5', /no COBOL frame available/],
    ['missing bytes', [frame(1, 'HELLO_', HELLO_COB, 32)], 'WS-IDX > 5', /WS-IDX.*unavailable/],
    ['different runtime type', [origin], 'WS-IDX > 5', /cannot compare text with a number/],
    ['missing runtime name', [origin], 'WS-COUNT > 5', /WS-COUNT.*not a data item of program CALLMAIN/]
  ] as const)('surfaces a diagnostic instead of recovering a step on %s', async (_, stack, condition, reason) => {
    const calls = callsManifest(ROOT);
    // The hit is in a different program whose identically named item is text.
    const text = calls.programs[0].items.find(item => item.name === 'WS-ARG-NAME')!;
    text.name = 'WS-IDX';
    text.qualifiedName = 'WS-IDX OF WS-ARG-REC';
    h = await startShim({ manifests: [helloManifest(ROOT), calls], engineSetup: e => installMemory(e, callsMemory()) });
    await bringUp(h);
    const hello = frame(1, 'HELLO_', HELLO_COB, 32);
    const r = rig(h, hello);
    const engine = scriptedEngine(h, [hello], [{ stack: [...stack], hit: 1 }]);
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, condition }] });
    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'breakpoint', description: expect.stringMatching(reason) });
    expect(engine.commands).toEqual(['next']);
    expect(r.commands).toEqual([]);
  });

  it('reports a timeout while resuming a false hit', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: e => installMemory(e, helloMemory()),
      timing: { engineRequestTimeoutMs: 500 } });
    await bringUp(h);
    rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    h.engine.on('continue', () => new Promise(() => undefined));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, condition: 'WS-IDX > 2' }] });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({
      description: expect.stringContaining("did not answer 'continue'")
    });
  });

  it('explains a failed auto-resume instead of presenting a false hit', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    h.engine.on('continue', () => { throw new Error('continue denied'); });
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, condition: 'WS-IDX > 2' }] });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    const stop = await h.client.nextEvent('stopped');
    expect(stop.body).toMatchObject({ description: expect.stringContaining('continue denied') });
    expect(stop.body).not.toHaveProperty('hitBreakpointIds');
  });

  it('shows the reason when a COBOL condition cannot be read', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, condition: 'WS-AMOUNT(WS-IDX + 8) > 0' }] });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ description: expect.stringMatching(/condition failed: .*WS-IDX.*unavailable/) });
    expect(r.commands).toEqual([]);
  });

  it('refuses unsupported COBOL conditions on both set paths before sending', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const condition = 'WS-SCALED + 1 > 5';
    for (const command of ['setBreakpoints', 'setFunctionBreakpoints']) {
      const reply = await h.client.request(command, { source: { path: HELLO_COB }, breakpoints: [{ line: 32, name: 'HELLO_', condition }] });
      expect(reply.success).toBe(false);
      expect(reply.message).toContain(condition);
      expect(reply.message).toContain('/nat');
    }
    expect(r.sends).toEqual([]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.cleanup();
    h = undefined;
  });

  it('strips logMessage before the engine, logs the interpolated message at the hit and resumes without a client stop', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const set = await h.client.request('setBreakpoints', {
      source: { path: HELLO_COB },
      breakpoints: [toWireSourceBreakpoint({
        id: 'scaled', line: 32, logMessage: 'scaled={WS-SCALED} id={WS-ID OF WS-GROUP} status={WS-STATUS-ACTIVE} raw={/nat 1+1}'
      }, CobolAdapterPolicy)]
    });
    expect((set.body as DebugProtocol.SetBreakpointsResponse['body']).breakpoints).toEqual([{ id: 1, line: 32, verified: true }]);
    expect(r.sends[0].breakpoints).toEqual([{ line: 32 }]);

    // `/nat` goes to the engine as-is; every other evaluate is the memory reader's (installMemory).
    const memoryEvaluate = h.engine.handler('evaluate')!;
    h.engine.on('evaluate', (args: { expression: string }, request) => {
      if (args.expression === '/nat 1+1') {
        return { result: '2', variablesReference: 0 };
      }
      return memoryEvaluate(args, request);
    });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true, hitBreakpointIds: [1] });
    const output = await h.client.nextEvent('output');
    expect(output.body).toEqual({ category: 'console', output: 'scaled=-123.45 id=42 status=true raw=2\n', data: { mcpBreakpointId: 'scaled' } });
    await waitFor(() => r.commands.length > 0 || h!.client.events('stopped').length > 0);
    // Drain the engine's continued event before checking that the shim suppressed it.
    await h.client.request('threads');
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(h.client.events('continued')).toHaveLength(0);
    expect(r.commands).toEqual(['continue']);
  });

  it.each([undefined, 'WS-IDX <= 2'])('keeps both ids on one line with condition %s', async condition => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const ids = ['first', 'second'];
    await h.client.request('setBreakpoints', {
      source: { path: HELLO_COB },
      breakpoints: ids.map(id => toWireSourceBreakpoint({ id, line: 32, condition, logMessage: id }, CobolAdapterPolicy))
    });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    await waitFor(() => h!.client.events('output').length === 2);
    expect(h.client.events('output').map(e => e.body)).toEqual(ids.map(id =>
      ({ category: 'console', output: id + '\n', data: { mcpBreakpointId: id } })));
  });

  it('a pausing breakpoint on the same stop logs and pauses, reporting only the pausing id', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', {
      source: { path: HELLO_COB },
      breakpoints: [{ line: 32, logMessage: 'at 32' }, { line: 33 }]
    });
    // The engine reports both lines hit (a stop that covers a logpoint line and a pausing line).
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true, hitBreakpointIds: [1, 2] });
    const output = await h.client.nextEvent('output');
    expect(output.body).toMatchObject({ output: 'at 32\n' });
    const stopped = await h.client.nextEvent('stopped');
    expect((stopped.body as DebugProtocol.StoppedEvent['body']).hitBreakpointIds).toEqual([1, 2]);
    expect(r.commands).toEqual([]);
  });

  it('renders an unknown name and a failed engine expression inline instead of failing the logpoint', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, logMessage: 'x={WS-NOPE} y={/nat boom} {not closed' }] });
    h.engine.on('evaluate', () => {
      throw new Error('boom failed');
    });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true, hitBreakpointIds: [1] });
    const output = await h.client.nextEvent('output');
    const text = (output.body as DebugProtocol.OutputEvent['body']).output;
    expect(text).toMatch(/^x=<unavailable: .*WS-NOPE.*> y=<unavailable: boom failed> \{not closed\n$/);
  });

  it('a step that lands on a logpoint line logs it and lands there, as a step', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const harness = h;
    let position = frame(1, 'HELLO_', HELLO_COB, 32);
    const commands: string[] = [];
    harness.engine.on('setBreakpoints', (args: DebugProtocol.SetBreakpointsArguments) => ({
      breakpoints: (args.breakpoints ?? []).map((bp) => ({ id: bp.line, line: bp.line, verified: true }))
    }));
    harness.engine.on('stackTrace', () => ({ stackFrames: [{ ...position, source: { ...position.source! } }], totalFrames: 1 }));
    // The engine reports a step that ends on an enabled breakpoint site as a breakpoint hit.
    const stops: Array<{ frame: DebugProtocol.StackFrame; body?: Partial<DebugProtocol.StoppedEvent['body']> }> = [
      { frame: frame(1, 'HELLO_', path.join(ROOT, 'build', 'hello.c'), 127) },
      { frame: frame(1, 'HELLO_', HELLO_COB, 33), body: { reason: 'breakpoint', hitBreakpointIds: [33] } },
      { frame: frame(1, 'HELLO_', HELLO_COB, 34) }
    ];
    harness.engine.on('next', () => {
      commands.push('next');
      const stop = stops.shift()!;
      position = stop.frame;
      setImmediate(() => harness.engine.emit('stopped', { reason: 'step', threadId: 1, allThreadsStopped: true, ...stop.body }));
      return {};
    });
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      toWireSourceBreakpoint({ id: 'passed', line: 33, logMessage: 'passing 33', condition: 'WS-IDX <= 2' }, CobolAdapterPolicy),
      { line: 33, condition: 'WS-IDX < 2' }
    ] });

    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step' });
    expect(stopped.body).not.toHaveProperty('hitBreakpointIds');
    await waitFor(() => h!.client.events('output').length > 0);
    expect(h.client.events('output').map((e) => (e.body as DebugProtocol.OutputEvent['body']).output)).toEqual(['passing 33\n']);
    expect(h.client.events('output')[0].body).toHaveProperty('data.mcpBreakpointId', 'passed');
    expect(h.client.received.indexOf(h.client.events('output')[0])).toBeLessThan(h.client.received.indexOf(stopped));
    expect(commands).toEqual(['next', 'next']);
    const frames = ((await h.client.request('stackTrace', { threadId: 1 })).body as DebugProtocol.StackTraceResponse['body']).stackFrames;
    expect(frames[0].line).toBe(33);
  });

  it('a logpoint sharing its line with a pausing breakpoint, met during a step, logs and pauses', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const harness = h;
    let position = frame(1, 'HELLO_', HELLO_COB, 32);
    harness.engine.on('setBreakpoints', (args: DebugProtocol.SetBreakpointsArguments) => ({
      breakpoints: (args.breakpoints ?? []).map((bp) => ({ id: bp.line, line: bp.line, verified: true }))
    }));
    harness.engine.on('stackTrace', () => ({ stackFrames: [{ ...position, source: { ...position.source! } }], totalFrames: 1 }));
    harness.engine.on('next', () => {
      position = frame(1, 'HELLO_', HELLO_COB, 33);
      setImmediate(() => harness.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true, hitBreakpointIds: [33] }));
      return {};
    });
    await harness.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 33, logMessage: 'at 33' }, { line: 33 }] });
    await harness.client.request('next', { threadId: 1 });
    const output = await harness.client.nextEvent('output');
    expect(output.body).toMatchObject({ output: 'at 33\n' });
    const stopped = await harness.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'breakpoint', hitBreakpointIds: [33] });
  });

  it('a stop that answers a client pause on a logpoint line is a pause: not logged again, not resumed', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, logMessage: 'at 32' }] });
    // A pause on a stopped process: CodeLLDB answers and re-reports the current stop (review of #764).
    h.engine.on('pause', () => {
      setImmediate(() => h!.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true, hitBreakpointIds: [1] }));
      return {};
    });
    const response = await h.client.request('pause', { threadId: 1 });
    expect(response.success).toBe(true);
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'pause', description: 'Paused (on a logpoint line)' });
    expect(stopped.body).not.toHaveProperty('hitBreakpointIds');
    await tick(30);
    expect(h.client.events('output')).toHaveLength(0);
    expect(r.commands).toEqual([]);
  });

  it('delivers a logpoint before the next plain breakpoint after automatic continue', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const { client, engine } = h;
    rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await client.request('setBreakpoints', {
      source: { path: HELLO_COB },
      breakpoints: [{ line: 32, logMessage: 'passing 32' }, { line: 33 }]
    });
    engine.on('continue', () => {
      engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [2] });
      return { allThreadsContinued: true };
    });
    engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    const stopped = await client.nextEvent('stopped');
    const output = await client.nextEvent('output');
    expect(stopped.body).toMatchObject({ reason: 'breakpoint', hitBreakpointIds: [2] });
    expect(output.body).toMatchObject({ output: 'passing 32\n' });
    expect(client.received.indexOf(output)).toBeLessThan(client.received.indexOf(stopped));
  });

  it('a logpoint sharing its line with a pausing breakpoint logs and pauses', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const set = await h.client.request('setBreakpoints', {
      source: { path: HELLO_COB },
      breakpoints: [{ line: 32, logMessage: 'scaled={WS-SCALED}' }, { line: 32 }]
    });
    // One engine entry for the line; both client entries answered from it.
    expect(r.sends[0].breakpoints).toEqual([{ line: 32 }]);
    expect((set.body as DebugProtocol.SetBreakpointsResponse['body']).breakpoints.map((bp) => bp.id)).toEqual([1, 1]);
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true, hitBreakpointIds: [1] });
    const output = await h.client.nextEvent('output');
    expect(output.body).toMatchObject({ output: 'scaled=-123.45\n' });
    const stopped = await h.client.nextEvent('stopped');
    expect((stopped.body as DebugProtocol.StoppedEvent['body']).hitBreakpointIds).toEqual([1]);
    expect(h.client.received.indexOf(output)).toBeLessThan(h.client.received.indexOf(stopped));
    expect(r.commands).toEqual([]);
  });
});
