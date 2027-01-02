/**
 * The shim's own trace of its CodeLLDB traffic (issue #1662): one ndjson record per
 * message it sends to or receives from the engine, plus the step machine's decisions,
 * in the DAP trace's record shape. Off unless a file is given; never throws.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeSync, writeFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngineTrace, NOOP_ENGINE_TRACE } from '../../../src/shim/engine-trace.js';

import { Socket } from 'node:net';
import { EngineClient, EngineTimeoutError } from '../../../src/shim/engine-client.js';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, writeSync: vi.fn(fs.writeSync) };
});

const dirs: string[] = [];
function tempFile(name = 'shim-engine-trace-s1.ndjson'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cobol-engine-trace-'));
  dirs.push(dir);
  return path.join(dir, name);
}
const records = (file: string): Array<Record<string, unknown>> =>
  readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(writeSync).mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('createEngineTrace', () => {
  it('is off without a file: nothing is created and every call is a no-op', () => {
    const trace = createEngineTrace(undefined);
    expect(trace.enabled).toBe(false);
    expect(trace).toBe(NOOP_ENGINE_TRACE);
    expect(() => {
      trace.wire('out', { seq: 1, type: 'request', command: 'next' });
      trace.note({ step: 'start' });
      trace.close();
    }).not.toThrow();
  });

  it('writes wire records in the DAP trace shape and notes beside them, in call order', () => {
    const file = tempFile();
    const trace = createEngineTrace(file);
    expect(trace.enabled).toBe(true);
    expect(existsSync(file)).toBe(false);
    trace.wire('out', { seq: 7, type: 'request', command: 'next', arguments: { threadId: 1 } });
    trace.note({ step: 'decision', decision: 'consume' });
    trace.wire('in', { seq: 9, type: 'response', request_seq: 7, command: 'next', success: true });
    trace.close();

    const [out, note, inbound] = records(file);
    expect(out).toMatchObject({ conn: 'shim-engine', direction: 'out', payload: { seq: 7, command: 'next', arguments: { threadId: 1 } } });
    expect(typeof out.ts).toBe('string');
    expect(Number.isNaN(Date.parse(out.ts as string))).toBe(false);
    expect(note).toMatchObject({ conn: 'shim-step', direction: 'note', payload: { step: 'decision', decision: 'consume' } });
    expect(inbound).toMatchObject({ conn: 'shim-engine', direction: 'in', payload: { request_seq: 7, success: true } });
  });

  it('keeps a record whose payload carries a bigint (a PERFORM return address)', () => {
    const file = tempFile();
    const trace = createEngineTrace(file);
    trace.note({ step: 'arm', address: 0x7ff6_1234_5678n });
    trace.close();
    expect(records(file)[0]).toMatchObject({ payload: { step: 'arm', address: '0x7ff612345678' } });
  });

  it('redacts an env object the way the DAP trace does (a forwarded launch carries the debuggee env)', () => {
    const file = tempFile();
    const trace = createEngineTrace(file);
    trace.wire('out', { seq: 1, type: 'request', command: 'launch', arguments: { program: 'x', env: { SECRET_TOKEN: 'hunter2' } } });
    trace.close();
    expect(readFileSync(file, 'utf8')).not.toContain('hunter2');
  });

  it('keeps memory contents out of the file: readMemory and writeMemory data become a byte count', () => {
    const file = tempFile();
    const trace = createEngineTrace(file);
    const secret = Buffer.from('PASSWORD=hunter2-in-working-storage').toString('base64');
    trace.wire('in', { seq: 5, type: 'response', request_seq: 4, command: 'readMemory', success: true, body: { address: '0x7FF6', data: secret, unreadableBytes: 0 } });
    trace.wire('out', { seq: 6, type: 'request', command: 'writeMemory', arguments: { memoryReference: '0x7FF6', offset: 2, data: secret } });
    trace.wire('out', { seq: 7, type: 'request', command: 'readMemory', arguments: { memoryReference: '0x7FF6', offset: 0, count: 35 } });
    trace.close();
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(secret);
    expect(text).not.toContain('hunter2');
    const [read, write, request] = records(file);
    expect(read).toMatchObject({ payload: { command: 'readMemory', success: true, request_seq: 4, body: { address: '0x7FF6', data: '<35 bytes>', unreadableBytes: 0 } } });
    expect(write).toMatchObject({ payload: { command: 'writeMemory', arguments: { memoryReference: '0x7FF6', offset: 2, data: '<35 bytes>' } } });
    expect(request).toMatchObject({ payload: { arguments: { memoryReference: '0x7FF6', offset: 0, count: 35 } } });
  });

  it('stops at the byte cap with one truncation marker', () => {
    const file = tempFile();
    const trace = createEngineTrace(file, { maxBytes: 400 });
    for (let i = 0; i < 50; i++) trace.wire('in', { seq: i, type: 'event', event: 'output', body: { output: 'x'.repeat(40) } });
    trace.close();
    const lines = records(file);
    expect(lines.filter(line => line.truncated === true)).toHaveLength(1);
    expect(lines.at(-1)).toMatchObject({ conn: 'shim-engine', truncated: true });
    expect(readFileSync(file).length).toBeLessThan(400 + 200);
  });

  it('drops only a record that throws during serialization', () => {
    const file = tempFile();
    const trace = createEngineTrace(file);
    const toJSON = vi.fn(() => { throw new Error('bad record'); });
    expect(() => trace.wire('in', { toJSON })).not.toThrow();
    expect(toJSON).toHaveBeenCalledOnce();
    trace.note({ step: 'later' });
    trace.close();
    expect(records(file).map(r => r.payload)).toEqual([{ step: 'later' }]);
  });

  it('bounds output, nested strings and aggregate size before serialization', () => {
    const file = tempFile();
    const trace = createEngineTrace(file);
    const huge = 'x'.repeat(1024 * 1024 + 1);
    const late = vi.fn(() => 'too late');
    trace.wire('in', { event: 'output', body: { output: huge } });
    trace.wire('out', { arguments: { expression: huge } });
    trace.wire('in', { values: Array(2000).fill(huge.slice(0, 1024)), get tail() { return late(); } });
    trace.note({ step: 'later' });
    trace.close();
    expect(late).not.toHaveBeenCalled();
    expect(records(file)).toMatchObject([
      { truncated: true, length: huge.length },
      { truncated: true, length: huge.length },
      { truncated: true },
      { payload: { step: 'later' } }
    ]);
    expect(readFileSync(file).length).toBeLessThan(1024);
  });

  it('counts an existing file toward the cap', () => {
    const file = tempFile();
    writeFileSync(file, JSON.stringify({ earlier: 'x'.repeat(180) }) + '\n');
    const trace = createEngineTrace(file, { maxBytes: 250 });
    trace.note({ step: 'next' });
    trace.close();
    expect(records(file)[1]).toMatchObject({ truncated: true });
  });

  it('finishes a short write even across a UTF-8 character', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const file = tempFile();
    const trace = createEngineTrace(file);
    vi.mocked(writeSync).mockImplementationOnce((fd, data) => {
      const bytes = Buffer.from(data);
      return fs.writeSync(fd, bytes.subarray(0, bytes.indexOf('\u20ac') + 1));
    });
    trace.note({ text: '\u20ac' });
    trace.close();
    expect(records(file)[0]).toMatchObject({ payload: { text: '\u20ac' } });
  });

  it('terminates a partial line on a stalled write and stops', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const file = tempFile();
    const trace = createEngineTrace(file);
    vi.mocked(writeSync).mockImplementationOnce((fd) => fs.writeSync(fd, '{')).mockReturnValueOnce(0);
    trace.note({ step: 'start' });
    trace.note({ step: 'later' });
    trace.close();
    expect(readFileSync(file, 'utf8')).toMatch(/\n$/);
    expect(records(file)).toMatchObject([{ payload: { step: 'start' } }]);
  });

  it('never throws into the message path when the file cannot be written', () => {
    const dir = path.dirname(tempFile());
    // A directory, not a file: every open fails.
    const trace = createEngineTrace(dir);
    expect(() => {
      trace.wire('out', { seq: 1, type: 'request', command: 'next' });
      trace.note({ step: 'x' });
      trace.close();
    }).not.toThrow();
  });
});

describe('engine request tracing', () => {
  function client(enabled: boolean) {
    vi.useFakeTimers();
    const socket = new Socket();
    vi.spyOn(socket, 'write').mockReturnValue(true);
    const trace = { enabled, note: vi.fn(), wire: vi.fn(), close: vi.fn() };
    const log = vi.fn();
    const engine = new EngineClient(socket, { debug: log, info: log, warn: log, error: log },
      { onClose: log, onMessage: log }, 100, trace);
    return { engine, trace, socket };
  }

  it('starts the request budget after the outbound trace completes', async () => {
    const { engine, trace } = client(true);
    trace.wire.mockImplementation(() => vi.advanceTimersByTime(200));
    const result = engine.request('stackTrace').catch(error => error);
    vi.advanceTimersByTime(99);
    expect(trace.note).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(await result).toBeInstanceOf(EngineTimeoutError);
  });

  it('skips timestamps, timeout notes and close snapshots when disabled', async () => {
    const { engine, socket, trace } = client(false);
    const snapshot = vi.spyOn(engine, 'pendingSnapshot');
    const now = vi.spyOn(Date, 'now');
    engine.forward({ type: 'request', seq: 1, command: 'launch' }, {});
    const result = engine.request('next', {}, 1, { signal: new AbortController().signal, receive: vi.fn() }).catch(error => error);
    vi.advanceTimersByTime(1);
    socket.emit('close');
    const stamps = now.mock.calls.length;
    now.mockRestore();
    expect(await result).toBeInstanceOf(EngineTimeoutError);
    expect.soft(stamps).toBe(0);
    expect.soft(snapshot).not.toHaveBeenCalled();
    expect(trace.note).not.toHaveBeenCalled();
  });
});
