/**
 * PERFORM-aware stepping (milestone M3), driven by libcob's PERFORM stack: a `next`
 * whose landing is deeper than its origin entered a performed range, so the shim
 * arms an instruction breakpoint on that range's return address, resumes, and
 * walks on from the return — once per iteration of a PERFORM … TIMES; `stepOut`
 * inside a range arms the range's own return and is done at a shallower landing.
 * The return stop is dropped on every exit. The flows scripted here mirror what
 * was measured on GnuCOBOL 3.2 with examples/cobol/perform.cob (see the e2e).
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import path from 'node:path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { CobolManifest } from '../../../src/manifest/schema.js';
import { ReturnBreakpoint } from '../../../src/shim/return-breakpoint.js';
import { BreakpointTable } from '../../../src/shim/breakpoint-table.js';
import { DEPTH_EXPRESSION } from '../../../src/shim/perform-frames.js';
import { engineError, installMemory, type FakeEngine } from './fake-engine.js';
import { helloManifest, helloMemory } from './fixtures.js';
import { bringUp, frame, startShim, tick, waitFor, type Harness } from './harness.js';

const ROOT = path.resolve('/work/cobol/examples');
const HELLO_COB = path.join(ROOT, 'hello.cob');
const HELLO_C = path.join(ROOT, 'build', 'hello.c');
const RETURN_ADDRESS = 140698323261470n; // 0x7ff6e194181e
const INSTRUCTION_ID = 77;

function helloWithStatements(): CobolManifest {
  const manifest = helloManifest(ROOT);
  manifest.programs[0].procedure.statements = [
    { sourceFileId: 1, line: 32, verb: 'PERFORM' },
    { sourceFileId: 1, line: 33, verb: 'PERFORM' },
    { sourceFileId: 1, line: 34, verb: 'PERFORM' },
    { sourceFileId: 1, line: 35, verb: 'STOP RUN' },
    { sourceFileId: 1, line: 37, verb: 'MOVE' },
    { sourceFileId: 1, line: 38, verb: 'PERFORM' },
    { sourceFileId: 1, line: 39, verb: 'COMPUTE' }
  ];
  return manifest;
}

interface Stop {
  cLine?: number;
  frame: DebugProtocol.StackFrame;
  /** The PERFORM depth the engine reports from this stop on. */
  depth?: number;
  stopped?: Partial<DebugProtocol.StoppedEvent['body']>;
}

interface Rig {
  cLine?: number;
  returnLocationCLine?: number;
  controlReturns?: Record<number, number>;
  position: DebugProtocol.StackFrame;
  depth: number;
  /** Stops each `next`/`stepIn`/`stepOut` advances to; the last one repeats. */
  nextStops: Stop[];
  /** Stops each `continue` advances to; the last one repeats. */
  continueStops: Stop[];
  commands: string[];
  breakpointSends: DebugProtocol.SetBreakpointsArguments[];
  instructionSends: DebugProtocol.SetInstructionBreakpointsArguments[];
  returnAddressReads: string[];
}

/** A CodeLLDB-shaped engine for one COBOL program: ids per line, the PERFORM stack readable, scripted stops. */
function rigEngine(engine: FakeEngine, start: DebugProtocol.StackFrame, depth: number): Rig {
  const rig: Rig = { position: start, depth, nextStops: [], continueStops: [], commands: [], breakpointSends: [], instructionSends: [], returnAddressReads: [] };
  const ids = new Map<number, number>();
  let nextId = 1;
  engine.on('setBreakpoints', (args: DebugProtocol.SetBreakpointsArguments) => {
    rig.breakpointSends.push(args);
    return {
      breakpoints: (args.breakpoints ?? []).map((bp) => {
        if (!ids.has(bp.line)) {
          ids.set(bp.line, nextId++);
        }
        return { id: ids.get(bp.line), line: bp.line, verified: true };
      })
    };
  });
  engine.on('setInstructionBreakpoints', (args: DebugProtocol.SetInstructionBreakpointsArguments) => {
    rig.instructionSends.push(args);
    return { breakpoints: args.breakpoints.map((bp) => ({ id: INSTRUCTION_ID, verified: true, instructionReference: bp.instructionReference })) };
  });
  engine.on('stackTrace', () => ({ stackFrames: [{ ...rig.position, source: rig.position.source ? { ...rig.position.source } : undefined }], totalFrames: 1 }));
  engine.on('evaluate', (args: { expression: string }) => {
    if (args.expression === DEPTH_EXPRESSION) {
      return { result: String(rig.depth), variablesReference: 0 };
    }
    const through = /frame_stack\[(\d+)\]\.perform_through/.exec(args.expression);
    if (through) return { result: String(Number(through[1]) + 4), variablesReference: 0 };
    const read = /frame_stack\[(\d+)\]\.return_address_ptr/.exec(args.expression);
    if (read) {
      rig.returnAddressReads.push(read[1]);
      return { result: (RETURN_ADDRESS + BigInt(rig.controlReturns ? Number(read[1]) : 0)).toString(), variablesReference: 0 };
    }
    if (args.expression.includes('GetNumLineEntries')) {
      const address = /ResolveLoadAddress\((\d+)\)/.exec(args.expression);
      return { result: String(address ? rig.controlReturns?.[Number(BigInt(address[1]) - RETURN_ADDRESS)] ?? 0 : rig.cLine ?? 0), variablesReference: 0 };
    }
    if (args.expression.startsWith('/py ') && args.expression.includes('ResolveLoadAddress')) {
      // The return address sits in the generated C of the PERFORM at hello.cob:32 (line map row 127 -> 32).
      return { result: `'${HELLO_C.replace(/\\/g, '\\\\')}|${rig.returnLocationCLine ?? 130}'`, variablesReference: 0 };
    }
    throw new Error(`unexpected evaluate ${args.expression}`);
  });
  const advance = (command: string, list: Stop[]) => () => {
    rig.commands.push(command);
    const stop = list.length > 1 ? list.shift()! : list[0];
    if (!stop) {
      throw new Error(`no scripted stop for ${command}`);
    }
    rig.position = stop.frame;
    rig.cLine = stop.cLine;
    if (stop.depth !== undefined) {
      rig.depth = stop.depth;
    }
    const body = { reason: 'step', threadId: 1, allThreadsStopped: true, ...(stop.stopped ?? {}) };
    setImmediate(() => engine.emit('stopped', body));
    return {};
  };
  engine.on('next', advance('next', rig.nextStops));
  engine.on('stepIn', advance('stepIn', rig.nextStops));
  engine.on('stepOut', advance('stepOut', rig.nextStops));
  engine.on('continue', advance('continue', rig.continueStops));
  return rig;
}

const returnHit = (): Partial<DebugProtocol.StoppedEvent['body']> => ({ reason: 'breakpoint', hitBreakpointIds: [INSTRUCTION_ID] });
const armed = (rig: Rig): string[] => rig.instructionSends.map((s) => s.breakpoints.map((b) => b.instructionReference).join(','));

describe('cobol shim PERFORM-aware stepping', () => {
  let h: Harness | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.cleanup();
    h = undefined;
  });

  it.each([true, false])('explains an idle return after arm timeout, late reply=%s', async late => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { engineRequestTimeoutMs: 200 } });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    h.engine.on('setInstructionBreakpoints', async args => {
      if (!args.breakpoints.length) throw new Error('clear refused');
      await held;
      return { breakpoints: [{ verified: true, id: INSTRUCTION_ID }] };
    });
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 });
    await h.client.request('stepOut', { threadId: 1 });
    await h.client.nextEvent('stopped');
    if (late) release();
    await h.client.request('threads');
    rig.position.instructionPointerReference = RETURN_ADDRESS.toString();
    h.engine.emit('stopped', { ...returnHit(), threadId: 1 });
    const stop = await h.client.nextEvent('stopped');
    expect(stop.body.hitBreakpointIds).toEqual(late ? undefined : [77]);
    expect(stop.body.description).toMatch(/temporary breakpoint.*earlier step/i);
    expect(stop.body.description.includes('may')).toBe(!late);
    expect(h.engine.received('continue')).toHaveLength(0);
  });

  it('keeps every unknown id with a possible return during a step', async () => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { engineRequestTimeoutMs: 200 } });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    h.engine.on('setInstructionBreakpoints', args => {
      if (args.breakpoints.length) return new Promise(() => {});
      throw new Error('clear refused');
    });
    rig.nextStops.push({ frame: { ...rig.position, instructionPointerReference: RETURN_ADDRESS.toString() },
      stopped: { reason: 'breakpoint', hitBreakpointIds: [5, 77] } });
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({
      reason: 'breakpoint', hitBreakpointIds: [5, 77], description: expect.stringMatching(/may/)
    });
  });

  it('holds an unhandled stop until the refused stepOut disarm answers', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const arm = h.engine.handler('setInstructionBreakpoints')!;
    h.engine.on('setInstructionBreakpoints', async (args, request) => {
      if (!args.breakpoints.length) await held;
      return arm(args, request);
    });
    h.engine.on('continue', () => {
      h!.engine.emit('stopped', { reason: 'pause', threadId: 1 });
      throw new Error('refused');
    });
    expect((await h.client.request('stepOut', { threadId: 1 })).success).toBe(false);
    await waitFor(() => h!.engine.received('setInstructionBreakpoints').length === 2);
    await tick();
    const early = h.client.events('stopped');
    release();
    expect((await h.client.nextEvent('stopped')).body.reason).toBe('pause');
    expect(early).toHaveLength(0);
  });

  it('retries a silent clear before continue, then clears and shows a private hit outside a step', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    const arm = h.engine.handler('setInstructionBreakpoints')!;
    const order: string[] = [];
    h.engine.on('setInstructionBreakpoints', (args, request) => {
      if (args.breakpoints.length) return arm(args, request);
      order.push('clear');
      return order.length < 4 ? new Promise(() => {}) : { breakpoints: [] };
    });
    h.engine.on('continue', () => { order.push('continue'); return {}; });
    await h.client.request('stepOut', { threadId: 1 });
    order.length = 0;
    h.engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await h.client.nextEvent('stopped', 2000);
    await h.client.request('continue', { threadId: 1 });
    expect(order).toEqual(['clear', 'clear', 'continue']);
    rig.position.instructionPointerReference = '0x' + RETURN_ADDRESS.toString(16);
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1 });
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    await h.client.nextEvent('thread');
    expect(order).toEqual(['clear', 'clear', 'continue', 'clear']);
    const stop = await h.client.nextEvent('stopped');
    expect(stop.body.description).toMatch(/temporary breakpoint.*stopped.*continue/i);
    await h.client.request('continue', { threadId: 1 });
    expect(order.slice(4)).toEqual(['continue']);
  });

  it('retries before the loop walks from a return, without hiding a simultaneous source hit', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 33 }] });
    const arm = h.engine.handler('setInstructionBreakpoints')!;
    h.engine.on('setInstructionBreakpoints', (args, request) => {
      if (args.breakpoints.length) return arm(args, request);
      throw new Error('refused');
    });
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), stopped: returnHit() });
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 33),
      stopped: { reason: 'breakpoint', hitBreakpointIds: [INSTRUCTION_ID, 1] } });
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'breakpoint', hitBreakpointIds: [1] });
    expect(h.engine.requests.map(r => r.command).filter(c => ['setInstructionBreakpoints', 'next'].includes(c)))
      .toEqual(['setInstructionBreakpoints', 'setInstructionBreakpoints', 'next', 'setInstructionBreakpoints']);
  });

  it('recognizes a stop received during arming even after the clear succeeds', async () => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { engineRequestTimeoutMs: 250 } });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    h.engine.on('setInstructionBreakpoints', args => {
      if (!args.breakpoints.length) return { breakpoints: [] };
      rig.position.instructionPointerReference = RETURN_ADDRESS.toString();
      h!.engine.emit('stopped', { reason: 'breakpoint', threadId: 1 });
      return new Promise(() => {});
    });
    h.engine.on('stepOut', () => ({}));
    const reply = h.client.request('stepOut', { threadId: 1 });
    const landing = await h.client.nextEvent('stopped');
    expect((await reply).success).toBe(true);
    await h.client.request('threads');
    expect(h.client.responses('stepOut')).toHaveLength(1);
    expect(h.client.events('stopped')).toHaveLength(1);
    expect(landing.body).toEqual({ reason: 'step', threadId: 1, description: expect.stringMatching(/may/) });
    expect(h.engine.received('stepOut')).toHaveLength(0);
  });

  it('judges a return during step-over arming when cleanup overtakes the PC read', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 32), 0);
    await bringUp(h);
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    h.engine.on('setInstructionBreakpoints', async args => {
      if (!args.breakpoints.length) {
        release();
        return { breakpoints: [] };
      }
      const reading = h!.engine.waitForRequest('stackTrace');
      h!.engine.on('stackTrace', async () => {
        await held;
        return { stackFrames: [{ ...rig.position, instructionPointerReference: RETURN_ADDRESS.toString() }] };
      });
      h!.engine.emit('stopped', { reason: 'breakpoint', threadId: 1 });
      await reading;
      return { breakpoints: [{ verified: false }] };
    });
    await h.client.request('next', { threadId: 1 });
    const stop = await h.client.nextEvent('stopped');
    expect(stop.body).toEqual({ reason: 'step', threadId: 1, description: expect.stringMatching(/may/) });
    expect(rig.commands).toEqual(['next']);
  });

  it('passes through an unrelated breakpoint while a clear is owed', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    h.engine.on('setInstructionBreakpoints', args => {
      if (!args.breakpoints.length) throw new Error('refused');
      return { breakpoints: [{ verified: false }] };
    });
    rig.nextStops.push({
      frame: { ...rig.position, instructionPointerReference: '0x1234' },
      stopped: { reason: 'breakpoint', hitBreakpointIds: [123] }
    });
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'breakpoint', hitBreakpointIds: [123] });
    expect(rig.commands).toEqual(['stepOut']);
  });

  it('clears and reports the final return at the injected PERFORM cycle bound', async () => {
    h = await startShim({ manifests: [helloWithStatements()], maxPerformCycles: 2 });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), stopped: returnHit() });
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 });
    await h.client.request('stepOut', { threadId: 1 });
    const stop = await h.client.nextEvent('stopped');
    expect(stop.body).toMatchObject({ reason: 'step', description: expect.stringContaining('range 2 times') });
    expect(stop.body).not.toHaveProperty('hitBreakpointIds');
    expect(rig.commands).toEqual(['continue', 'next', 'continue']);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '', '0x7ff6e194181e', '']);
  });

  it.each(['continue', 'next'])('cancels planning on client %s before the arm', async command => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const evaluate = h.engine.handler('evaluate')!;
    h.engine.on('evaluate', async (args, req) => {
      const result = evaluate(args, req);
      if (args.expression.includes('return_address_ptr')) await held;
      return result;
    });
    h.engine.on(command, () => ({}));
    const step = h.client.request('stepOut', { threadId: 1 });
    await waitFor(() => rig.returnAddressReads.length > 0);
    await h.client.request(command, { threadId: 1 });
    release();
    expect((await step).success).toBe(false);
    expect(armed(rig)).toEqual([]);
    expect(h.engine.received(command)).toHaveLength(1);
  });

  async function running() {
    const session = h = await startShim({ manifests: [helloWithStatements()], timing: { engineRequestTimeoutMs: 250 } });
    const rig = rigEngine(session.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(session);
    session.engine.on('continue', () => ({}));
    await session.client.request('stepOut', { threadId: 1 });
    return { ...session, rig };
  }

  it.each([
    { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] },
    { reason: 'pause', threadId: 1 }
  ])('preserves a running range stop racing a pause: $reason', async body => {
    const { engine, client, rig } = await running();
    await client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 38 }] });
    expect(engine.received('continue')).toHaveLength(1);
    await client.request('pause', { threadId: 1 });
    rig.position = frame(1, 'HELLO_', HELLO_COB, 38);
    engine.emit('stopped', body);
    expect((await client.nextEvent('stopped')).body).toEqual(body);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it('delivers the original worker pause and later events without a thread scan', async () => {
    const { engine, client, rig, logs } = await running();
    rig.position = frame(9, 'worker', undefined, 0);
    engine.on('threads', () => new Promise(() => {}));
    const pause = { reason: 'pause', threadId: 9 };
    engine.emit('stopped', pause);
    engine.emit('thread', { reason: 'started', threadId: 2 });
    const later = await client.nextEvent('thread');
    expect(client.events('stopped').map(event => event.body)).toEqual([pause]);
    expect(client.events('stopped')[0].seq).toBeLessThan(later.seq);
    expect(engine.received('threads')).toHaveLength(0);
    expect(logs.some(line => line.includes('stop retarget failed'))).toBe(false);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it.each(['timeout', 'refusal'])('reports a translated continue failure on stepOut: %s', async mode => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { engineRequestTimeoutMs: 200 } });
    const { engine, client } = h;
    const rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    // DAP allows a failed response to omit the optional message.
    const refusal = engineError('');
    Reflect.deleteProperty(refusal, 'message');
    engine.on('continue', () => mode === 'timeout' ? new Promise(() => {}) : refusal);
    const reply = await client.request('stepOut', { threadId: 1 });
    expect(reply).toMatchObject({
      command: 'stepOut', success: false,
      message: mode === 'timeout' ? "engine did not answer 'continue' within 200 ms" : 'continue refused'
    });
    await client.request('threads');
    expect(client.responses('stepOut')).toEqual([reply]);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it('skips entry cleanup when disconnect overtakes presentation of an owed return', async () => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { disconnectGraceMs: 3000 } });
    const { engine, client } = h;
    rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h, { stopOnEntry: true });
    await client.request('configurationDone');
    expect(engine.received('setBreakpoints')).toHaveLength(1);
    engine.on('setInstructionBreakpoints', args => args.breakpoints.length
      ? { breakpoints: [{ id: INSTRUCTION_ID, verified: false }] } : engineError('clear refused'));
    engine.on('stepOut', () => ({}));
    await client.request('stepOut', { threadId: 1 });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    engine.on('setInstructionBreakpoints', async () => { await held; return { breakpoints: [] }; });
    const clearing = engine.waitForRequest('setInstructionBreakpoints');
    engine.emit('stopped', { ...returnHit(), threadId: 1 });
    await clearing;
    engine.on('disconnect', () => { release(); return {}; });
    expect((await client.request('disconnect')).success).toBe(true);
    expect(client.events('stopped')).toHaveLength(0);
    expect(engine.received('setBreakpoints')).toHaveLength(1);
  });

  it('filters a false condition from a mixed hit interrupting inspection', async () => {
    const { engine, client, rig } = await running();
    installMemory(engine, helloMemory(), engine.handler('evaluate'));
    await client.request('setBreakpoints', {
      source: { path: HELLO_COB }, breakpoints: [{ line: 37, condition: 'WS-IDX > 5' }, { line: 38 }]
    });
    const stack = engine.handler('stackTrace')!;
    engine.on('stackTrace', (args, request) => {
      engine.on('stackTrace', stack);
      engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1, 2] });
      return stack(args, request);
    });
    engine.emit('stopped', { ...returnHit(), threadId: 1 });
    expect((await client.nextEvent('stopped')).body).toMatchObject({ reason: 'breakpoint', hitBreakpointIds: [2] });
    expect(engine.received('continue')).toHaveLength(1);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it('does not describe a return during its own clear as left behind', async () => {
    const { engine, client, rig } = await running();
    const clear = engine.handler('setInstructionBreakpoints')!;
    engine.on('setInstructionBreakpoints', (args, request) => {
      engine.emit('stopped', { ...returnHit(), threadId: 1 });
      return clear(args, request);
    });
    engine.emit('stopped', { ...returnHit(), threadId: 1 });
    expect((await client.nextEvent('stopped')).body).toEqual({ reason: 'step', threadId: 1 });
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it('names the logpoint when pause re-reports it during inspection', async () => {
    const { engine, client } = await running();
    await client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 37, logMessage: 'trace' }] });
    const hit = { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] };
    const stack = engine.handler('stackTrace')!;
    engine.on('pause', () => {
      engine.emit('stopped', hit);
      return {};
    });
    engine.on('stackTrace', async (args, request) => {
      engine.on('stackTrace', stack);
      const paused = engine.waitForRequest('pause');
      client.fire('pause', { threadId: 1 });
      await paused;
      return stack(args, request);
    });
    engine.emit('stopped', hit);
    expect((await client.nextEvent('stopped')).body).toEqual({
      reason: 'pause', threadId: 1, description: 'Paused (on a logpoint line)'
    });
    expect(engine.received('continue')).toHaveLength(1);
  });

  it('bounds silent clears to the start and end of a multi-command step', async () => {
    const { client, engine, rig } = await running();
    engine.on('setInstructionBreakpoints', () => new Promise(() => {}));
    engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await client.nextEvent('stopped');
    const start = engine.requests.length;
    rig.nextStops.push(...[140, 141, 142].map(line => ({ frame: frame(1, 'HELLO_', HELLO_C, line) })),
      { frame: frame(1, 'HELLO_', HELLO_COB, 33) });
    await client.request('next', { threadId: 1 });
    await client.nextEvent('stopped');
    expect(engine.requests.slice(start).map(req => req.command).filter(c => ['next', 'setInstructionBreakpoints'].includes(c)))
      .toEqual(['setInstructionBreakpoints', 'next', 'next', 'next', 'next', 'setInstructionBreakpoints']);
  });

  it('retries debt before a logpoint auto-continue', async () => {
    const { client, engine } = await running();
    await client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 37, logMessage: 'trace' }] });
    engine.on('setInstructionBreakpoints', () => { throw new Error('refused'); });
    engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await client.nextEvent('stopped');
    const start = engine.requests.length;
    const resumed = engine.waitForRequest('continue');
    engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    await resumed;
    expect(engine.requests.slice(start).map(req => req.command).slice(-2)).toEqual(['setInstructionBreakpoints', 'continue']);
  });

  it('does not arm over unpaid debt and retries at step end', async () => {
    const { client, engine, rig } = await running();
    engine.on('setInstructionBreakpoints', () => { throw new Error('refused'); });
    engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await client.nextEvent('stopped');
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 });
    await client.request('stepOut', { threadId: 1 });
    await client.nextEvent('stopped');
    expect(engine.received('setInstructionBreakpoints').slice(2).map(r => r.arguments.breakpoints)).toEqual([[], []]);
    expect(h!.logs.filter(line => line.includes('a return is still pending'))).toHaveLength(1);
  });

  it.each(['return inspection', 'walk inspection', 'clear', 'worker'])('shows a re-reported stop as pause during %s', async phase => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const { engine, client } = h;
    const rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    const walking = phase === 'walk inspection';
    const worker = phase === 'worker';
    const current = { threadId: 1, allThreadsStopped: true, description: 'engine landing', ...(walking ? { reason: 'step' } : returnHit()) };
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), stopped: walking ? returnHit() : current });
    if (walking) rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 141), stopped: current });
    const read = phase === 'clear' ? 'setInstructionBreakpoints' : 'stackTrace';
    const handler = engine.handler(read)!;
    let sent = false;
    engine.on('pause', () => {
      engine.emit('stopped', current);
      return {};
    });
    engine.on(read, async (args, request) => {
      if (!sent && rig.commands.length === (walking ? 2 : 1)) {
        sent = true;
        const paused = engine.waitForRequest('pause');
        client.fire('pause', { threadId: 1 });
        await paused;
      }
      if (worker && sent) {
        engine.on('threads', () => ({ threads: [{ id: 2, name: 'program' }] }));
        return { stackFrames: [args.threadId === 1 ? frame(9, 'worker', undefined, 0) : frame(10, 'HELLO_', HELLO_COB, 37)] };
      }
      return handler(args, request);
    });
    const reply = await client.request('stepOut', { threadId: 1 });
    const stop = await client.nextEvent('stopped');
    await client.request('threads');
    expect(stop.body).toMatchObject({ reason: 'pause', threadId: 1 });
    expect(stop.body).not.toHaveProperty('hitBreakpointIds');
    expect(stop.body).not.toHaveProperty('description');
    expect(stop.body.description ?? '').not.toMatch(/temporary|left behind/i);
    expect(client.events('stopped')).toEqual([stop]);
    expect(client.responses('stepOut')).toEqual([reply]);
    expect(client.responses('pause')).toHaveLength(1);
    expect(rig.commands).toEqual(walking ? ['continue', 'next'] : ['continue']);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it('skips the THRU read if cancellation overtakes a successful arm', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const { engine, client } = h;
    const rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    const arm = ReturnBreakpoint.prototype.arm;
    vi.spyOn(ReturnBreakpoint.prototype, 'arm').mockImplementationOnce(async function (this: ReturnBreakpoint, address) {
      const armed = await arm.call(this, address);
      const clearing = engine.waitForRequest('setInstructionBreakpoints');
      engine.emit('stopped', { reason: 'pause', threadId: 1 });
      await clearing;
      return armed;
    });
    await client.request('stepOut', { threadId: 1 });
    await client.nextEvent('stopped');
    expect(engine.received('evaluate').some(r => r.arguments.expression.includes('perform_through'))).toBe(false);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
    expect(rig.commands).toEqual([]);
  });

  it('cancels next during the retry of an earlier return clear', async () => {
    const { client, engine } = await running();
    engine.on('setInstructionBreakpoints', () => { throw new Error('refused'); });
    engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await client.nextEvent('stopped');
    engine.on('setInstructionBreakpoints', () => {
      engine.emit('stopped', { reason: 'pause', threadId: 1 });
      return { breakpoints: [] };
    });
    engine.on('next', () => ({}));
    const reply = await client.request('next', { threadId: 1 });
    const stop = await client.nextEvent('stopped');
    await client.request('continue', { threadId: 1 });
    expect(engine.received('next')).toHaveLength(0);
    expect(engine.received('setInstructionBreakpoints').slice(2).map(r => r.arguments.breakpoints)).toEqual([[]]);
    expect(client.responses('next')).toEqual([reply]);
    expect(client.events('stopped')).toHaveLength(2);
    expect(reply.seq).toBeLessThan(stop.seq);
  });

  it.each([{ condition: 'WS-IDX > 5' }, { logMessage: 'index {WS-IDX}' }])('stops during recovery evaluation of %j', async bp => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const { engine, client } = h;
    const rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    installMemory(engine, helloMemory(), engine.handler('evaluate'));
    await bringUp(h);
    await client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ ...bp, line: 37 }] });
    const read = engine.handler('readMemory')!;
    engine.on('readMemory', (args, request) => {
      engine.emit('stopped', { reason: 'pause', threadId: 1 });
      engine.on('continue', () => ({}));
      return read(args, request);
    });
    rig.continueStops.push({ frame: rig.position, stopped: { reason: 'breakpoint', hitBreakpointIds: [1] } });
    const reply = await client.request('stepOut', { threadId: 1 });
    const stop = await client.nextEvent('stopped');
    await client.request('threads');
    expect(engine.received('continue')).toHaveLength(1);
    expect(client.responses('stepOut')).toEqual([reply]);
    expect(client.events('stopped')).toEqual([stop]);
    expect(stop.body.reason).toBe('pause');
    expect(reply.seq).toBeLessThan(stop.seq);
    await client.request('continue', { threadId: 1 });
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it.each([
    ['stepIn', 'stackTrace', 'cycle'], ['stepOut', 'GetPCAddress', 'GO TO'],
    ['next', 'GetPCAddress', 'GO TO cycle'],
    ['stepIn', 'stackTrace', 'initial'], ['next', 'stackTrace', 'initial'], ['stepOut', 'stackTrace', 'initial'],
    ['next', DEPTH_EXPRESSION, 'initial'], ['stepOut', DEPTH_EXPRESSION, 'initial'],
    ['stepOut', 'return_address_ptr', 'initial'], ['stepOut', 'perform_through', 'initial'], ['stepOut', 'ResolveLoadAddress', 'initial'],
    ['next', 'stackTrace', 'cycle'], ['next', DEPTH_EXPRESSION, 'cycle'],
    ['next', 'return_address_ptr', 'cycle'], ['next', 'setInstructionBreakpoints', 'cycle'],
    ['stepOut', 'setInstructionBreakpoints', 'clear'], ['stepOut', 'return_address_ptr', 're-entry'],
    ['stepOut', 'GetNumLineEntries', 'GO TO'], ['next', 'GetNumLineEntries', 'GO TO cycle']
  ])('interrupts %s during %s (%s)', async (command, window, phase) => {
    const manifest = helloWithStatements();
    const cycle = phase.endsWith('cycle');
    const escape = phase.startsWith('GO TO');
    if (escape) manifest.programs[0].controlFlow = {
      hasGoto: true, ranges: [{ labelId: 5, startCLine: 200, endCLine: 249 }],
      performs: [{ callCLine: 127, returnCLine: 140, endCLine: 149, startLabel: 5, endLabel: 5 }]
    };
    h = await startShim({ manifests: [manifest] });
    const { engine, client } = h;
    const rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, cycle ? 32 : 37), cycle ? 0 : 1);
    if (escape) rig.controlReturns = { 1: 141 };
    await bringUp(h);
    if (cycle || phase === 're-entry') rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, command === 'stepIn' ? 32 : 37), depth: 1, cLine: 210 });
    if (phase === 'clear' || phase === 're-entry') {
      rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), stopped: returnHit() });
    }
    const expected = cycle ? [command] : phase === 'clear' ? ['continue'] : phase === 're-entry' ? ['continue', 'next'] : [];
    const read = ['stackTrace', 'setInstructionBreakpoints'].includes(window) ? window : 'evaluate';
    const handler = engine.handler(read)!;
    let interrupted = false;
    engine.on(read, (args, request) => {
      if (!interrupted && rig.commands.length === expected.length && (read !== 'evaluate' || args.expression.includes(window))) {
        interrupted = true;
        engine.emit('stopped', { reason: 'pause', threadId: 1 });
        for (const resume of ['next', 'stepIn', 'stepOut', 'continue']) {
          engine.on(resume, () => { rig.commands.push(resume); return {}; });
        }
      }
      return handler(args, request);
    });
    const reply = await client.request(command, { threadId: 1 });
    const stop = await client.nextEvent('stopped');
    await client.request('threads');
    expect(interrupted).toBe(true);
    expect.soft(rig.commands).toEqual(expected);
    expect.soft(client.responses(command)).toEqual([reply]);
    expect.soft(client.events('stopped')).toEqual([stop]);
    expect.soft(stop.body.reason).toBe('pause');
    expect.soft(reply.seq).toBeLessThan(stop.seq);
    const sends = armed(rig);
    expect.soft(sends.at(-1) ?? '').toBe('');
    engine.on('continue', () => ({}));
    await client.request('continue', { threadId: 1 });
    expect(armed(rig)).toEqual(sends);
  });

  it.each(['next', 'stepOut'])('answers %s and continue once after a queued planning stop', async command => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const { client, engine } = h;
    rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    const evaluate = engine.handler('evaluate')!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    engine.on('evaluate', async (args, request) => {
      engine.emit('stopped', { reason: 'pause', threadId: 1 });
      await held;
      return evaluate(args, request);
    });
    engine.on('continue', () => ({}));
    const reading = engine.waitForRequest('evaluate');
    const step = client.fire(command, { threadId: 1 });
    await reading;
    const resumed = engine.waitForRequest('continue');
    const resume = client.fire('continue', { threadId: 1 });
    await resumed;
    release();
    const stop = await client.nextEvent('stopped');
    await client.request('threads');
    expect(stop.body.reason).toBe('pause');
    expect(client.events('stopped')).toHaveLength(1);
    expect(engine.received('continue')).toHaveLength(1);
    expect(client.responses('continue')).toMatchObject([{ request_seq: resume, success: true }]);
    expect(client.responses(command)).toMatchObject([{ request_seq: step }]);
    expect(client.responses(command)[0].seq).toBeLessThan(stop.seq);
  });

  it('releases the late arm observer after a successful clear', async () => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { engineRequestTimeoutMs: 200 } });
    const { client, engine } = h;
    const rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const arm = engine.handler('setInstructionBreakpoints')!;
    engine.on('setInstructionBreakpoints', async (args, request) => {
      if (args.breakpoints.length) await held;
      return arm(args, request);
    });
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 });
    await client.request('stepOut', { threadId: 1 });
    await client.nextEvent('stopped');
    expect(armed(rig)).toEqual(['']);
    release();
    await client.request('threads');
    // A stale answer must not claim this id after the list has been cleared.
    engine.emit('stopped', { ...returnHit(), threadId: 1 });
    expect((await client.nextEvent('stopped')).body.hitBreakpointIds).toEqual([INSTRUCTION_ID]);
    expect(h.logs.join(' ')).toContain('engine response without a pending request: setInstructionBreakpoints');
  });

  it.each([
    { mode: 'first pause', threadId: 1, reasons: ['pause', 'breakpoint'] },
    { mode: 'aborted', threadId: 1, reasons: ['pause'] },
    { mode: 'other thread', threadId: 2, reasons: ['breakpoint'] },
    { mode: 'no thread', threadId: undefined, reasons: ['step'] }
  ])('delivers planning replies and stops exactly once: $mode', async ({ mode, threadId, reasons }) => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    const arm = h.engine.handler('setInstructionBreakpoints')!;
    h.engine.on('continue', () => ({}));
    h.engine.on('setInstructionBreakpoints', async (args, req) => {
      if (args.breakpoints.length) {
        rig.position.instructionPointerReference = RETURN_ADDRESS.toString();
        if (mode === 'first pause' || mode === 'aborted') h!.engine.emit('stopped', { reason: 'pause', threadId: 1 });
        if (mode === 'aborted') h!.engine.emit('exited', { exitCode: 0 });
        else h!.engine.emit('stopped', { reason: 'breakpoint', threadId });
        await tick();
      }
      return arm(args, req);
    });
    const reply = await h.client.request('stepOut', { threadId: 1 });
    const stop = await h.client.nextEvent('stopped');
    expect(reply.success).toBe(mode !== 'aborted');
    await h.client.request('threads');
    expect(h.client.responses('stepOut')).toHaveLength(1);
    expect(h.client.events('stopped').map(event => event.body.reason)).toEqual(reasons);
    if (mode === 'other thread') expect(stop.body).toMatchObject({ reason: 'breakpoint', threadId: 2 });
    expect(h.engine.received('continue')).toHaveLength(0);
    expect(reply.seq).toBeLessThan(stop.seq);
  });

  it.each(['launch', 'attach'])('cleans the old step owner after %s', async command => {
    const { client, engine, rig } = await running();
    await client.request(command, {});
    await client.request('threads');
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
    expect(engine.received('continue')).toHaveLength(1);
  });

  it('shows an idle mixed hit and sends only the racing client continue', async () => {
    const { client, engine } = await running();
    engine.on('setInstructionBreakpoints', () => { throw new Error('clear refused'); });
    engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await client.nextEvent('stopped');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    engine.on('setInstructionBreakpoints', async () => { await held; return { breakpoints: [] }; });
    const clearing = engine.waitForRequest('setInstructionBreakpoints');
    engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [INSTRUCTION_ID, 5] });
    await clearing;
    const reply = client.request('continue', { threadId: 1 });
    await waitFor(() => h!.logs.filter(line => line.includes('client request continue')).length > 0);
    expect(client.events('stopped')).toHaveLength(1);
    release();
    await reply;
    expect((await client.nextEvent('stopped')).body).toEqual({ reason: 'breakpoint', threadId: 1, hitBreakpointIds: [5] });
    expect(engine.received('continue')).toHaveLength(2); // The initial step and the client resume.
    expect(engine.received('setInstructionBreakpoints')).toHaveLength(3);
  });

  it.each(['launch', 'attach'])('forgets private ids on %s', async command => {
    const { client, engine } = await running();
    engine.emit('stopped', { reason: 'pause', threadId: 1 });
    await client.nextEvent('stopped');
    await client.request(command, {});
    engine.emit('stopped', { ...returnHit(), threadId: 1 });
    expect((await client.nextEvent('stopped')).body.hitBreakpointIds).toEqual([INSTRUCTION_ID]);
  });

  it.each([true, false])('handles late arm after competing clear success=%s', async cleared => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const arm = h.engine.handler('setInstructionBreakpoints')!;
    h.engine.on('setInstructionBreakpoints', async (args, request) => {
      if (args.breakpoints.length) await held;
      else if (!cleared) throw new Error('refused');
      return arm(args, request);
    });
    h.engine.on('continue', () => ({}));
    const arming = h.engine.waitForRequest('setInstructionBreakpoints');
    const step = h.client.request('stepOut', { threadId: 1 });
    await arming;
    await h.client.request('continue', { threadId: 1 });
    release();
    expect((await step).success).toBe(false);
    await h.client.request('threads');
    expect(h.engine.received('setInstructionBreakpoints')).toHaveLength(2);
    if (!cleared) {
      h.engine.emit('stopped', { ...returnHit(), threadId: 1 });
      expect((await h.client.nextEvent('stopped')).body.description).toMatch(/temporary breakpoint/);
      expect(h.engine.received('stackTrace')).toHaveLength(1);
    }
    expect(rig.commands).toEqual([]);
  });

  it('cancels the planned resume when an arming stop misses the address', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    const arm = h.engine.handler('setInstructionBreakpoints')!;
    h.engine.on('setInstructionBreakpoints', (args, req) => {
      if (args.breakpoints.length) {
        rig.position.instructionPointerReference = '0x1234';
        h!.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [5] });
      }
      return arm(args, req);
    });
    h.engine.on('continue', () => ({}));
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body.hitBreakpointIds).toEqual([5]);
    expect(h.engine.received('continue')).toHaveLength(0);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  // Running to a null return address would replace the engine stepOut with a continue.
  it('falls back to stepOut when the PERFORM return address is null', async () => {
    h = await startShim({ manifests: [helloWithStatements()] });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    const evaluate = h.engine.handler('evaluate')!;
    h.engine.on('evaluate', (args, request) => args.expression.includes('return_address_ptr')
      ? { result: '0', variablesReference: 0 } : evaluate(args, request));
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 });
    await bringUp(h);
    const reply = await h.client.request('stepOut', { threadId: 1 });
    const stop = await h.client.nextEvent('stopped');
    expect(reply).toMatchObject({ command: 'stepOut', success: true });
    expect(stop.seq).toBeGreaterThan(reply.seq);
    expect(stop.body).toEqual({ reason: 'step', threadId: 1, allThreadsStopped: true });
    expect(rig.commands).toEqual(['stepOut']);
    expect(armed(rig)).toEqual([]);
  });

  // Continuing planning after disconnect arms a stale breakpoint or sends a cancelled step reply.
  it('abandons stepOut when disconnect overtakes the return address read', async () => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { disconnectGraceMs: 3000 } });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    const evaluate = h.engine.handler('evaluate')!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    h.engine.on('evaluate', async (args, request) => {
      const result = evaluate(args, request);
      if (args.expression.includes('return_address_ptr')) await held;
      return result;
    });
    h.client.fire('stepOut', { threadId: 1 });
    await waitFor(() => rig.returnAddressReads.length === 1);
    h.engine.on('disconnect', () => { release(); return {}; });
    expect((await h.client.request('disconnect')).success).toBe(true);
    h.engine.emit('thread', { reason: 'exited', threadId: 1 });
    await h.client.nextEvent('thread');
    expect(h.client.responses('stepOut')).toHaveLength(0);
    expect(armed(rig)).toEqual([]);
  });

  // Skipping signal settlement on cancellation delays the disconnect reply until forced shutdown.
  it('releases the stop while disconnecting during step stack inspection', async () => {
    h = await startShim({ timing: { disconnectGraceMs: 3000 } });
    await bringUp(h);
    await h.client.request('next', { threadId: 1 });
    h.engine.hold();
    const stack = h.engine.waitForRequest('stackTrace');
    h.engine.emit('stopped', { reason: 'step', threadId: 1 });
    await stack;
    const closing = h.engine.waitForRequest('disconnect');
    const reply = h.client.request('disconnect');
    await closing;
    h.engine.release();
    expect((await reply).success).toBe(true);
    expect(h.child.killCalls).toBe(0);
    expect(h.client.events('stopped')).toHaveLength(0);
  });

  // Resuming after disarm despite disconnect sends an extra next to the engine.
  it('cancels the walk during return breakpoint removal', async () => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { disconnectGraceMs: 3000 } });
    const rig = rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    h.engine.on('continue', () => ({}));
    await h.client.request('stepOut', { threadId: 1 });
    const stack = h.engine.handler('stackTrace')!;
    h.engine.on('stackTrace', (args, request) => {
      h!.engine.hold();
      return stack(args, request);
    });
    const clearing = h.engine.waitForRequest('setInstructionBreakpoints');
    h.engine.emit('stopped', { ...returnHit(), threadId: 1 });
    await clearing;
    const closing = h.engine.waitForRequest('disconnect');
    const reply = h.client.request('disconnect');
    await closing;
    h.engine.release();
    expect((await reply).success).toBe(true);
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(rig.commands).toEqual([]);
  });

  // Forwarding private breakpoint changes leaks the return id; swallowing a timeout loses the stop.
  it('hides return breakpoint events and reports a timed-out walk at the return', async () => {
    h = await startShim({ manifests: [helloWithStatements()], timing: { engineRequestTimeoutMs: 250 } });
    rigEngine(h.engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
    await bringUp(h);
    h.engine.on('continue', () => ({}));
    h.engine.on('next', () => new Promise(() => {}));
    await h.client.request('stepOut', { threadId: 1 });
    h.engine.emit('breakpoint', { reason: 'changed', breakpoint: { id: INSTRUCTION_ID, verified: true } });
    h.engine.emit('stopped', { ...returnHit(), threadId: 1 });
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    await h.client.nextEvent('thread');
    expect(h.client.events('breakpoint')).toHaveLength(0);
    expect(h.client.events('stopped').map(event => event.body)).toEqual([{
      reason: 'step', threadId: 1, description: "step loop stopped early: engine did not answer 'next' within 250 ms"
    }]);
  });


  it('releases later events when arming the PERFORM return times out', async () => {
    let rig!: Rig;
    h = await startShim({
      manifests: [helloWithStatements()],
      timing: { engineRequestTimeoutMs: 200 },
      engineSetup: engine => {
        rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 32), 0);
        engine.on('setInstructionBreakpoints', args => args.breakpoints.length ? new Promise(() => {}) : { breakpoints: [] });
      }
    });
    await bringUp(h);
    await h.client.request('setBreakpoints', {
      source: { path: HELLO_COB }, breakpoints: [{ line: 37, logMessage: 'landing' }]
    });
    rig.nextStops.push({
      frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1,
      stopped: { reason: 'breakpoint', hitBreakpointIds: [1] }
    });
    const arming = h.engine.waitForRequest('setInstructionBreakpoints');
    await h.client.request('next', { threadId: 1 });
    await arming;
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    const later = await h.client.nextEvent('thread', 1500);
    const [stop] = h.client.events('stopped');
    expect(stop.seq).toBeLessThan(later.seq);
    expect(h.engine.received('setInstructionBreakpoints')[1]?.arguments).toEqual({ breakpoints: [] });
    expect(stop.body).toMatchObject({ reason: 'step', threadId: 1 });
    expect(stop.body).not.toHaveProperty('hitBreakpointIds');
    expect(stop.body).not.toHaveProperty('description');
    expect(h.client.events('stopped')).toHaveLength(1);
  });

  it.each(['refused step', 'ordinary handler failure'])('translates a function hit after %s', async phase => {
    h = await startShim({
      manifests: [helloWithStatements()],
      engineSetup: engine => { rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); }
    });
    await bringUp(h);
    const reply = await h.client.request('setFunctionBreakpoints', { breakpoints: [{ name: '1000-INIT' }] });
    const [bp] = (reply.body as DebugProtocol.SetFunctionBreakpointsResponse['body']).breakpoints;
    expect(bp.id).toBeDefined();
    expect(bp.id).not.toBe(1);
    const hit = () => h!.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    if (phase === 'refused step') {
      h.engine.on('next', () => {
        hit();
        throw new Error('step refused');
      });
      expect((await h.client.request('next', { threadId: 1 })).success).toBe(false);
    } else {
      vi.spyOn(BreakpointTable.prototype, 'rolesOf').mockImplementationOnce(() => {
        throw new Error('ordinary hit inspection failed');
      });
      hit();
    }
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ hitBreakpointIds: [bp.id] });
  });

  it('disarms before presenting a failed step and translates only visible hits', async () => {
    let rig!: Rig;
    h = await startShim({
      manifests: [helloWithStatements()],
      engineSetup: engine => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); }
    });
    await bringUp(h);
    const reply = await h.client.request('setFunctionBreakpoints', { breakpoints: [{ name: '1000-INIT' }] });
    const [bp] = (reply.body as DebugProtocol.SetFunctionBreakpointsResponse['body']).breakpoints;
    expect(bp.id).toBeDefined();
    expect(bp.id).not.toBe(1);
    rig.continueStops.push({
      frame: frame(1, 'HELLO_', HELLO_COB, 37),
      stopped: { reason: 'breakpoint', hitBreakpointIds: [INSTRUCTION_ID, 1] }
    });
    let release!: () => void;
    const cleared = new Promise<void>(resolve => { release = resolve; });
    const arm = h.engine.handler('setInstructionBreakpoints')!;
    h.engine.on('setInstructionBreakpoints', async (args, request) => {
      if (args.breakpoints.length) return arm(args, request);
      await cleared;
      return { breakpoints: [] };
    });
    vi.spyOn(BreakpointTable.prototype, 'rolesOf').mockImplementationOnce(() => {
      throw new Error('step hit inspection failed');
    });
    await h.client.request('stepOut', { threadId: 1 });
    await waitFor(() => h!.engine.received('setInstructionBreakpoints').length === 2);
    await tick();
    const early = h.client.events('stopped');
    release();
    const stop = await h.client.nextEvent('stopped');
    expect(early).toHaveLength(0);
    expect(stop.body).toMatchObject({ reason: 'breakpoint', hitBreakpointIds: [bp.id] });
  });

  it('next on a PERFORM: the walk lands deeper, the range runs to its armed return, the walk goes on to the next statement', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 32), 0); } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_C, 127) },
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 },
      // after the return stop: the generated C after the goto, then the next statement at depth 0
      { frame: frame(1, 'HELLO_', HELLO_C, 141) },
      { frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 }
    );
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), depth: 1, stopped: returnHit() });

    const response = await h.client.request('next', { threadId: 1 });
    expect(response.success).toBe(true);
    expect(response.command).toBe('next');
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step', threadId: 1, description: 'stepped over the PERFORM at hello.cob:32' });
    expect(stopped.body).not.toHaveProperty('hitBreakpointIds');
    await tick(30);
    expect(h.client.events('stopped')).toHaveLength(1);
    expect(h.client.events('continued')).toHaveLength(0);
    expect(rig.commands).toEqual(['next', 'next', 'continue', 'next', 'next']);
    // The return of the entry just pushed (frame_stack[1]) was armed, then dropped.
    expect(rig.returnAddressReads).toEqual(['1']);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
    expect(rig.breakpointSends).toHaveLength(0);
    const frames = ((await h.client.request('stackTrace', { threadId: 1 })).body as DebugProtocol.StackTraceResponse['body']).stackFrames;
    expect(frames[0].line).toBe(33);
  });

  it('next on an ordinary statement reads the depth and lands as before: no return stop, no description', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); } });
    await bringUp(h);
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 210) }, { frame: frame(1, 'HELLO_', HELLO_COB, 38) });
    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step' });
    expect(stopped.body).not.toHaveProperty('description');
    expect(rig.commands).toEqual(['next', 'next']);
    expect(rig.instructionSends).toHaveLength(0);
    expect(h.engine.received('evaluate').map((r) => (r.arguments as { expression: string }).expression)).toEqual([DEPTH_EXPRESSION, DEPTH_EXPRESSION]);
  });

  it('a user breakpoint inside the performed range ends the step as a breakpoint stop, the return stop dropped', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 32), 0); } });
    await bringUp(h);
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 39 }] });
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 127) }, { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 });
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 39), depth: 1, stopped: { reason: 'breakpoint', hitBreakpointIds: [1] } });

    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'breakpoint', hitBreakpointIds: [1] });
    expect(rig.commands).toEqual(['next', 'next', 'continue']);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it.each([{ logMessage: 'inside' }, { condition: 'WS-IDX > 5' }])('retries continue after %j interrupts the run to a PERFORM return', async bp => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: e => {
      rig = rigEngine(e, frame(1, 'HELLO_', HELLO_COB, 37), 1);
      installMemory(e, helloMemory(), e.handler('evaluate'));
    } });
    await bringUp(h);
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 39, ...bp }] });
    rig.continueStops.push(
      { frame: frame(1, 'HELLO_', HELLO_COB, 39), stopped: { reason: 'breakpoint', hitBreakpointIds: [1] } },
      { frame: frame(1, 'HELLO_', HELLO_C, 140), stopped: returnHit() }
    );
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 });
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'step' });
    expect(rig.commands).toEqual(['continue', 'continue', 'next']);
  });

  it('stepOut inside a performed paragraph runs to its armed return and walks to the next statement at a shallower depth', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); } });
    await bringUp(h);
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), depth: 1, stopped: returnHit() });
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 141) }, { frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 });

    const response = await h.client.request('stepOut', { threadId: 1 });
    expect(response.success).toBe(true);
    expect(response.command).toBe('stepOut');
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step', description: 'returned from 1000-INIT to 0000-MAIN' });
    expect(rig.commands).toEqual(['continue', 'next', 'next']);
    expect(rig.returnAddressReads).toEqual(['1']);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
    await tick(30);
    expect(h.client.events('stopped')).toHaveLength(1);
  });

  it('stepOut from a paragraph performed 3 TIMES re-arms the return at each re-entry and lands after the last iteration', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); } });
    await bringUp(h);
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), depth: 1, stopped: returnHit() });
    // Each walk after a return re-enters the paragraph at its first statement (depth 1) twice, then lands at depth 0.
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_C, 141) }, { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 },
      { frame: frame(1, 'HELLO_', HELLO_C, 141) }, { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 },
      { frame: frame(1, 'HELLO_', HELLO_C, 141) }, { frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 }
    );

    await h.client.request('stepOut', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step', description: 'returned from 1000-INIT to 0000-MAIN (3 times through the performed range)' });
    expect(rig.commands).toEqual(['continue', 'next', 'next', 'continue', 'next', 'next', 'continue', 'next', 'next']);
    // The origin line (37) is a real landing when walking from a return, and the entry is re-read every time.
    expect(rig.returnAddressReads).toEqual(['1', '1', '1']);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '', '0x7ff6e194181e', '', '0x7ff6e194181e', '']);
    const frames = ((await h.client.request('stackTrace', { threadId: 1 })).body as DebugProtocol.StackTraceResponse['body']).stackFrames;
    expect(frames[0].line).toBe(33);
  });

  it('next on a PERFORM that ends a performed paragraph: the walk after the inner return leaves the outer range too', async () => {
    let rig!: Rig;
    // Paused on `PERFORM 3100-INNER` at depth 1 (inside 3000-OUTER); the hello fixture stands in for the shape.
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 38), 1); } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_C, 220) },
      { frame: frame(1, 'HELLO_', HELLO_COB, 39), depth: 2 },
      // after the inner return: the outer paragraph's own return code, then the performer's next statement at depth 0
      { frame: frame(1, 'HELLO_', HELLO_C, 240) },
      { frame: frame(1, 'HELLO_', HELLO_COB, 34), depth: 0 }
    );
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 236), depth: 2, stopped: returnHit() });

    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step', description: 'stepped over the PERFORM at hello.cob:38' });
    expect(rig.returnAddressReads).toEqual(['2']);
    const frames = ((await h.client.request('stackTrace', { threadId: 1 })).body as DebugProtocol.StackTraceResponse['body']).stackFrames;
    expect(frames[0].line).toBe(34);
  });

  it('next on `PERFORM … UNTIL` (cobc 3.2): the loop test on the PERFORM\'s own line is not a landing while walking from a return', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 32), 0); } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_C, 127) },
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 },
      // after the first return: the UNTIL test, attributed to the PERFORM's line, at depth 0 — then the range again
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 0 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 },
      // after the second return: the test again, then the loop exits to the next statement
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 0 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 }
    );
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), depth: 1, stopped: returnHit() });

    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step', description: 'stepped over the PERFORM at hello.cob:32 (2 times through the performed range)' });
    expect(rig.commands).toEqual(['next', 'next', 'continue', 'next', 'next', 'continue', 'next', 'next']);
    const frames = ((await h.client.request('stackTrace', { threadId: 1 })).body as DebugProtocol.StackTraceResponse['body']).stackFrames;
    expect(frames[0].line).toBe(33);
  });

  it('stepOut from a paragraph performed UNTIL (cobc 3.2) runs through the loop test on the PERFORM\'s line to the statement after it', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); } });
    await bringUp(h);
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), depth: 1, stopped: returnHit() });
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 0 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 0 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 }
    );
    await h.client.request('stepOut', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step', description: 'returned from 1000-INIT to 0000-MAIN (2 times through the performed range)' });
    // The PERFORM's line was resolved from the return address before the first continue.
    expect(h.engine.received('evaluate').some((r) => (r.arguments as { expression: string }).expression.includes('ResolveLoadAddress'))).toBe(true);
    expect(rig.commands).toEqual(['continue', 'next', 'next', 'continue', 'next', 'next']);
    const frames = ((await h.client.request('stackTrace', { threadId: 1 })).body as DebugProtocol.StackTraceResponse['body']).stackFrames;
    expect(frames[0].line).toBe(33);
  });

  it('a resume refused right after a return hit surfaces the stop as a step without the shim\'s own breakpoint id', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); } });
    await bringUp(h);
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 140), depth: 1, stopped: returnHit() });
    h.engine.on('next', () => {
      throw new Error('Process is exiting');
    });
    await h.client.request('stepOut', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step' });
    expect(stopped.body).not.toHaveProperty('hitBreakpointIds');
    expect((stopped.body as DebugProtocol.StoppedEvent['body']).description).toMatch(/step loop stopped early/);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it('stepOut outside any PERFORM is the engine\'s stepOut (leaving the program), not a plan', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 33), 0); } });
    await bringUp(h);
    rig.nextStops.push({ frame: frame(2, 'main', HELLO_C, 40) });
    await h.client.request('stepOut', { threadId: 1 });
    await h.client.nextEvent('stopped');
    expect(rig.commands).toEqual(['stepOut']);
    expect(rig.instructionSends).toHaveLength(0);
  });

  it('a client continue while the range runs drops the return stop before it goes to the engine; a pause surfaces as a pause', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); } });
    await bringUp(h);
    // The range never returns (a long PERFORM UNTIL); the client gives up and continues itself.
    h.engine.on('continue', () => {
      rig.commands.push('continue');
      return {};
    });
    await h.client.request('stepOut', { threadId: 1 });
    await tick(30);
    expect(armed(rig)).toEqual(['0x7ff6e194181e']);
    const response = await h.client.request('continue', { threadId: 1 });
    expect(response.success).toBe(true);
    expect(rig.commands).toEqual(['continue', 'continue']);
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
    rig.position = frame(1, 'HELLO_', HELLO_COB, 39);
    h.engine.emit('stopped', { reason: 'pause', threadId: 1, allThreadsStopped: true });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'pause' });
  });

  it('a pause answered while the range runs ends the step as a pause and drops the return stop', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1); } });
    await bringUp(h);
    rig.continueStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 39), depth: 1, stopped: { reason: 'pause' } });
    await h.client.request('stepOut', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'pause' });
    expect(armed(rig)).toEqual(['0x7ff6e194181e', '']);
  });

  it('falls back to the statement walk when the frame has no PERFORM stack to read', async () => {
    let rig!: Rig;
    h = await startShim({ manifests: [helloWithStatements()], engineSetup: (engine) => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 32), 0); } });
    await bringUp(h);
    h.engine.on('evaluate', () => {
      throw new Error("use of undeclared identifier 'frame_ptr'");
    });
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_C, 127) }, { frame: frame(1, 'HELLO_', HELLO_COB, 36) });
    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step' });
    expect(rig.commands).toEqual(['next', 'next']);
    expect(rig.instructionSends).toHaveLength(0);
  });

  it.each([
    ['next', HELLO_COB], ['stepOut', HELLO_COB],
    ['next', HELLO_COB.replace(/\\/g, '/').toUpperCase()]
  ])('%s stops at a GO TO destination (%s) without waiting for a return that will never run', async (command, destination) => {
    const manifest = helloWithStatements();
    manifest.programs[0].procedure.statements.push({ sourceFileId: 1, line: 41, verb: 'MOVE' });
    manifest.programs[0].controlFlow = {
      hasGoto: true,
      ranges: [{ labelId: 5, startCLine: 200, endCLine: 249 }],
      performs: [{ callCLine: 127, returnCLine: 140, endCLine: 149, startLabel: 5, endLabel: 5 }]
    };
    let rig!: Rig;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, command === 'next' ? 32 : 37), command === 'next' ? 0 : 1);
      rig.controlReturns = { 1: 141 };
    } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1, cLine: 210 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 38), depth: 1, cLine: 220 },
      { frame: frame(1, 'HELLO_', destination, 41), depth: 1, cLine: 310 }
    );
    await h.client.request(command, { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step', description: expect.stringMatching(/GO TO left the active PERFORM range; stopped at hello\.cob:41/i) });
    expect(rig.commands).toEqual(['next', 'next', 'next']);
    expect(rig.instructionSends).toEqual([]);
  });

  it('stepOut walks repeated loop-control stops after a GO TO-containing range returns', async () => {
    const manifest = helloWithStatements();
    manifest.programs[0].controlFlow = {
      hasGoto: true, ranges: [{ labelId: 5, startCLine: 200, endCLine: 249 }],
      performs: [{ callCLine: 124, returnCLine: 140, endCLine: 149, startLabel: 5, endLabel: 5 }]
    };
    let rig!: Rig;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
      // A shared return block points into the performed paragraph, not its caller.
      rig.controlReturns = { 1: 244 };
      rig.returnLocationCLine = 244;
    } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 0 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 0 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1, cLine: 210 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 0 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0 }
    );
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body?.reason).toBe('step');
    expect(rig.position.line).toBe(33);
    expect(rig.commands).toEqual(Array(5).fill('next'));
    expect(rig.instructionSends).toEqual([]);
    expect(h.client.events('stopped')).toHaveLength(1);
  });

  it('stepOut starting on GO TO stops before reexecuting the caller PERFORM', async () => {
    const manifest = helloWithStatements();
    manifest.programs[0].procedure.statements.push({ sourceFileId: 1, line: 41, verb: 'MOVE' });
    manifest.programs[0].controlFlow = {
      hasGoto: true, ranges: [{ labelId: 5, startCLine: 200, endCLine: 249 }],
      performs: [{ callCLine: 124, returnCLine: 140, endCLine: 149, startLabel: 5, endLabel: 5 }]
    };
    let rig!: Rig;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
      rig.controlReturns = { 1: 141 };
      rig.cLine = 210;
    } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_COB, 32), depth: 1, cLine: 128 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 41), depth: 1, cLine: 310 }
    );
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body?.description).toContain('GO TO left');
    expect(rig.position.line).toBe(32);
    expect(rig.commands).toEqual(['next']);
  });

  it('distinguishes the destination from a repeated COPY source line, even when stepOut began on that same line', async () => {
    const manifest = helloWithStatements();
    manifest.programs[0].controlFlow = {
      hasGoto: true, ranges: [{ labelId: 5, startCLine: 200, endCLine: 249 }],
      performs: [{ callCLine: 127, returnCLine: 140, endCLine: 149, startLabel: 5, endLabel: 5 }]
    };
    let rig!: Rig;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 37), 1);
      rig.controlReturns = { 1: 141 };
    } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1, cLine: 210 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1, cLine: 310 }
    );
    await h.client.request('stepOut', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'step', description: expect.stringContaining('GO TO left') });
    expect(rig.commands).toEqual(['next', 'next']);
  });

  it('keeps a nested PERFORM outside the outer range running and recognizes a normal return before the depth pop', async () => {
    const manifest = helloWithStatements();
    manifest.programs[0].procedure.statements.push({ sourceFileId: 1, line: 41, verb: 'MOVE' });
    manifest.programs[0].controlFlow = {
      hasGoto: true, ranges: [{ labelId: 5, startCLine: 200, endCLine: 249 }, { labelId: 6, startCLine: 300, endCLine: 349 }],
      performs: [
        { callCLine: 127, returnCLine: 140, endCLine: 149, startLabel: 5, endLabel: 5 },
        { callCLine: 220, returnCLine: 230, endCLine: 235, startLabel: 6, endLabel: 6 }
      ]
    };
    let rig!: Rig;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 32), 0);
      rig.controlReturns = { 1: 141, 2: 231 };
    } });
    await bringUp(h);
    rig.nextStops.push(
      { frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1, cLine: 210 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 38), depth: 2, cLine: 222 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 41), depth: 2, cLine: 310 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 38), depth: 2, cLine: 231 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 39), depth: 1, cLine: 240 },
      { frame: frame(1, 'HELLO_', HELLO_COB, 33), depth: 0, cLine: 151 }
    );
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body?.reason).toBe('step');
    expect(rig.position.line).toBe(33);
    expect(rig.commands).toEqual(Array(6).fill('next'));
  });

  it('surfaces an honest single-statement fallback for old GO TO manifests without range identities', async () => {
    const manifest = helloWithStatements();
    manifest.programs[0].procedure.statements.push({ sourceFileId: 1, line: 39, verb: 'GO TO' });
    let rig!: Rig;
    h = await startShim({ manifests: [manifest], engineSetup: engine => { rig = rigEngine(engine, frame(1, 'HELLO_', HELLO_COB, 32), 0); } });
    await bringUp(h);
    rig.nextStops.push({ frame: frame(1, 'HELLO_', HELLO_COB, 37), depth: 1 });
    await h.client.request('next', { threadId: 1 });
    expect((await h.client.nextEvent('stopped')).body?.description).toContain('metadata or PC location unavailable');
    expect(rig.commands).toEqual(['next']);
    expect(rig.instructionSends).toEqual([]);
  });

});
