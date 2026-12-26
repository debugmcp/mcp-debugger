/**
 * Logpoints (milestone M3): a `logMessage` never reaches the engine (its own
 * `{…}` parser aborts the adapter on a COBOL name, measured); the shim sets a
 * plain breakpoint, interpolates `{WS-NAME}` with its COBOL evaluator at the
 * stop, emits the text as an `output` event and resumes, so the client never
 * sees the stop. A pausing breakpoint on the same stop logs and pauses.
 */
import { describe, expect, it, afterEach } from 'vitest';
import path from 'node:path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { installMemory } from './fake-engine.js';
import { helloManifest, helloMemory } from './fixtures.js';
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

  it('filters COBOL conditions before logging or pausing and keeps native conditions on the wire', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      { line: 32, condition: 'WS-SCALED > -123.45' },
      { line: 32, condition: "WS-STATUS = 'R'", logMessage: 'wrong' },
      { line: 33, condition: "WS-NAME = 'ALICE' AND NOT WS-SCALED >= WS-ID OF WS-GROUP OR WS-STATUS <> 'A'" },
      { line: 34, condition: '/nat b_19[0] == 1' }
    ] });
    const hit = (ids: number[]) => h!.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: ids });
    hit([1]);
    await waitFor(() => r.commands.length > 0 || h!.client.events('stopped').length > 0);
    expect(r.commands).toEqual(['continue']);
    expect(h.client.events('output')).toHaveLength(0);
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(r.sends[0].breakpoints).toEqual([{ line: 32 }, { line: 33 }, { line: 34, condition: '/nat b_19[0] == 1' }]);
    hit([1, 2]);
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ hitBreakpointIds: [2] });
  });

  it('compares exact decimals and padded text, short-circuits and preserves unrelated hits', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [
      { line: 32, condition: 'ws-scaled < -123.449999999999999999 AND WS-IDX = +2.00' },
      { line: 33, condition: 'WS-IDX <> 2 AND MISSING > 0 OR WS-SCALED > 0' },
      { line: 34, condition: "WS-STATUS = 'A' OR MISSING > 0 AND WS-IDX > 3" },
      { line: 35, condition: "WS-NAME > 'ALICE''S'" },
      { line: 36, condition: 'WS-NAME == "ALICE"' }
    ] });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1, 2, 3, 4, 5, 999] });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ hitBreakpointIds: [1, 3, 5, 999] });
    expect(r.commands).toEqual([]);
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
    await h.client.request('setBreakpoints', { source: { path: HELLO_COB }, breakpoints: [{ line: 32, condition: 'MISSING > 0' }] });
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [1] });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ description: expect.stringMatching(/MISSING.*not found/) });
    expect(r.commands).toEqual([]);
  });

  it('refuses unsupported COBOL conditions on both set paths before sending', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const condition = 'WS-SCALED + 1 > 5';
    for (const command of ['setBreakpoints', 'setFunctionBreakpoints']) {
      const reply = await h.client.request(command, { source: { path: HELLO_COB }, breakpoints: [{ line: 32, name: 'HELLO', condition }] });
      expect(reply.success).toBe(false);
      expect(reply.message).toContain(condition);
      expect(reply.message).toContain('/nat');
    }
    expect(r.sends).toEqual([]);
  });

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it('strips logMessage before the engine, logs the interpolated message at the hit and resumes without a client stop', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: (engine) => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const r = rig(h, frame(1, 'HELLO_', HELLO_COB, 32));
    const set = await h.client.request('setBreakpoints', {
      source: { path: HELLO_COB },
      breakpoints: [{ line: 32, logMessage: 'scaled={WS-SCALED} id={WS-ID OF WS-GROUP} status={WS-STATUS-ACTIVE} raw={/nat 1+1}' }]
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
    expect(output.body).toEqual({ category: 'console', output: 'scaled=-123.45 id=42 status=true raw=2\n' });
    await tick(50);
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(h.client.events('continued')).toHaveLength(0);
    expect(r.commands).toEqual(['continue']);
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
      { line: 33, logMessage: 'passing 33', condition: 'WS-IDX <= 2' },
      { line: 33, condition: 'WS-IDX < 2' }
    ] });

    await h.client.request('next', { threadId: 1 });
    const stopped = await h.client.nextEvent('stopped');
    expect(stopped.body).toMatchObject({ reason: 'step' });
    expect(stopped.body).not.toHaveProperty('hitBreakpointIds');
    expect(h.client.events('output').map((e) => (e.body as DebugProtocol.OutputEvent['body']).output)).toEqual(['passing 33\n']);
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
    expect(r.commands).toEqual([]);
  });
});
