/**
 * The engine trace wired into the shim (issue #1662): with `--engine-trace` every frame
 * the shim exchanges with the engine is in the file under the engine's own seq, with the
 * step machine's decisions between them; without it no file is written.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FakeEngine } from './fake-engine.js';
import { helloManifest } from './fixtures.js';
import { bringUp, frame, startShim, tick, type Harness } from './harness.js';

const ROOT = path.resolve('/work/cobol/examples');
const HELLO_COB = path.join(ROOT, 'hello.cob');
const HELLO_C = path.join(ROOT, 'build', 'hello.c');

type TraceRecord = { ts: string; conn: string; direction: string; payload: Record<string, unknown> };

function scriptNext(engine: FakeEngine, lines: Array<[string, number]>): void {
  let index = 0;
  engine.on('next', () => {
    index = Math.min(index + 1, lines.length - 1);
    setImmediate(() => engine.emit('stopped', { reason: 'step', threadId: 1, allThreadsStopped: true }));
    return {};
  });
  engine.on('stackTrace', () => ({ stackFrames: [frame(1, 'HELLO_', lines[index][0], lines[index][1])], totalFrames: 1 }));
}

describe('cobol shim engine trace', () => {
  let h: Harness | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('records both directions of the engine traffic and the step decisions', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'cobol-engine-trace-wiring-'));
    const file = path.join(dir, 'shim-engine-trace-s1.ndjson');
    h = await startShim({
      manifests: [helloManifest(ROOT)],
      argv: { engineTraceFile: file },
      engineSetup: engine => scriptNext(engine, [[HELLO_COB, 32], [HELLO_C, 127], [HELLO_COB, 33]])
    });
    await bringUp(h);
    expect((await h.client.request('next', { threadId: 1 })).success).toBe(true);
    await h.client.nextEvent('stopped');
    await tick(30);

    const records = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as TraceRecord);
    const wire = records.filter(r => r.conn === 'shim-engine');
    const out = wire.filter(r => r.direction === 'out').map(r => r.payload.command);
    expect(out).toEqual(expect.arrayContaining(['initialize', 'launch', 'next']));
    // Inbound frames keep the engine's own request_seq (before it is restored to the client's).
    const initOut = wire.find(r => r.direction === 'out' && r.payload.command === 'initialize')!;
    const initIn = wire.find(r => r.direction === 'in' && r.payload.type === 'response' && r.payload.command === 'initialize')!;
    expect(initIn.payload.request_seq).toBe(initOut.payload.seq);
    expect(wire.filter(r => r.direction === 'in' && r.payload.event === 'stopped').length).toBeGreaterThanOrEqual(2);

    const notes = records.filter(r => r.conn === 'shim-step').map(r => r.payload);
    expect(notes).toContainEqual(expect.objectContaining({ step: 'start', command: 'next' }));
    expect(notes).toContainEqual(expect.objectContaining({ step: 'decision', decision: 'consume' }));
    expect(notes).toContainEqual(expect.objectContaining({ step: 'decision', decision: 'surface' }));
    expect(notes).toContainEqual(expect.objectContaining({ step: 'end' }));
  });

});
