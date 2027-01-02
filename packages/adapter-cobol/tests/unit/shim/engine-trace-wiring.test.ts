/**
 * The engine trace wired into the shim (issue #1662): with `--engine-trace` every frame
 * the shim exchanges with the engine is in the file under the engine's own seq, with the
 * step machine's decisions between them; without it no file is written.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeSync, openSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as traces from '../../../src/shim/engine-trace.js';
import { Router } from '../../../src/shim/router.js';
import type { FakeEngine } from './fake-engine.js';
import { helloManifest } from './fixtures.js';
import { bringUp, frame, startShim, waitFor, type Harness } from './harness.js';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, openSync: vi.fn(fs.openSync), closeSync: vi.fn(fs.closeSync) };
});

const ROOT = path.resolve('/work/cobol/examples');
const HELLO_COB = path.join(ROOT, 'hello.cob');
const HELLO_C = path.join(ROOT, 'build', 'hello.c');

type TraceRecord = { ts: string; conn: string; direction: string; payload: Record<string, unknown> };

function scriptNext(engine: FakeEngine, lines: Array<[string, number]>, autoStop = true): void {
  let index = 0;
  engine.on('next', () => {
    index = Math.min(index + 1, lines.length - 1);
    if (autoStop) setImmediate(() => engine.emit('stopped', { reason: 'step', threadId: 1, allThreadsStopped: true }));
    return {};
  });
  engine.on('stackTrace', () => ({ stackFrames: [frame(1, 'HELLO_', lines[index][0], lines[index][1])], totalFrames: 1 }));
}

describe('cobol shim engine trace', () => {
  let h: Harness | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await h?.cleanup();
    vi.restoreAllMocks();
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
      engineSetup: engine => scriptNext(engine, [[HELLO_COB, 32], [HELLO_C, 127], [HELLO_COB, 33]], false)
    });
    await bringUp(h);
    expect((await h.client.request('next', { threadId: 1 })).success).toBe(true);
    // Deliver each stop after its response has been processed, independent of TCP coalescing.
    for (const marker of ['"step":"responded"', '"decision":"consume"']) {
      await waitFor(() => readFileSync(file, 'utf8').includes(marker));
      h.engine.emit('stopped', { reason: 'step', threadId: 1, allThreadsStopped: true });
    }
    await h.client.nextEvent('stopped');

    const records = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as TraceRecord);
    expect(records.map(({ conn, direction, payload: p }) =>
      conn === 'shim-engine' ? [direction, p.command ?? p.event, p.request_seq ?? p.seq].join(' ')
        : [direction, p.client ?? p.step ?? p.stop, p.decision].filter(Boolean).join(' ')
    )).toEqual([
      'note initialize', 'out initialize 1', 'in initialize 1',
      'note launch', 'out launch 2', 'in launch 2',
      'note next', 'out stackTrace 3', 'in stackTrace 3', 'out evaluate 4', 'in evaluate 4',
      'note start', 'out next 5', 'in next 5', 'note responded',
      'in stopped 6', 'note to-step-loop', 'out stackTrace 6', 'in stackTrace 6',
      'out next 7', 'in next 7', 'note decision consume',
      'in stopped 9', 'note to-step-loop', 'out stackTrace 8', 'in stackTrace 8',
      'note decision surface', 'note end'
    ]);
  });

  it('closes the trace after the exit marker', async () => {
    const factory = vi.spyOn(traces, 'createEngineTrace');
    dir = mkdtempSync(path.join(os.tmpdir(), 'cobol-engine-exit-'));
    const file = path.join(dir, 'exit.ndjson');
    h = await startShim({ argv: { engineTraceFile: file } });
    const trace = factory.mock.results[0].value as traces.EngineTrace;
    await bringUp(h);
    await h.client.close();
    await waitFor(() => !!h?.exitCodes.length);
    const index = vi.mocked(openSync).mock.calls.findIndex(([name]) => name === file);
    expect(closeSync).toHaveBeenCalledWith(vi.mocked(openSync).mock.results[index].value);
    trace.note({ shim: 'late' });
    const last = readFileSync(file, 'utf8').trim().split('\n').at(-1)!;
    expect(JSON.parse(last)).toMatchObject({ payload: { shim: 'exit' } });
  });

  it('skips note construction on a disabled step and shutdown', async () => {
    const note = vi.spyOn(traces.NOOP_ENGINE_TRACE, 'note');
    const routerNote = vi.spyOn(Router.prototype as unknown as { note(): void }, 'note');
    h = await startShim({
      manifests: [helloManifest(ROOT)],
      engineSetup: engine => scriptNext(engine, [[HELLO_COB, 32], [HELLO_COB, 33]])
    });
    await bringUp(h);
    await h.client.request('next', { threadId: 1 });
    await h.client.nextEvent('stopped');
    await h.client.close();
    await waitFor(() => !!h?.exitCodes.length);
    expect.soft(routerNote).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
  });
});
