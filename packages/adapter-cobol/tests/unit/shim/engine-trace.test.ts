/**
 * The shim's own trace of its CodeLLDB traffic (issue #1662): one ndjson record per
 * message it sends to or receives from the engine, plus the step machine's decisions,
 * in the DAP trace's record shape. Off unless a file is given; never throws.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngineTrace, NOOP_ENGINE_TRACE } from '../../../src/shim/engine-trace.js';

const dirs: string[] = [];
function tempFile(name = 'shim-engine-trace-s1.ndjson'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cobol-engine-trace-'));
  dirs.push(dir);
  return path.join(dir, name);
}
const records = (file: string): Array<Record<string, unknown>> =>
  readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

afterEach(() => {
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

  it('never throws into the message path when the file cannot be written, nor on an unserialisable payload', () => {
    const dir = path.dirname(tempFile());
    // A directory, not a file: every open fails.
    const trace = createEngineTrace(dir);
    const cyclic: Record<string, unknown> = { seq: 1 };
    cyclic.self = cyclic;
    expect(() => {
      trace.wire('out', { seq: 1, type: 'request', command: 'next' });
      trace.wire('in', cyclic);
      trace.note({ step: 'x' });
      trace.close();
    }).not.toThrow();
  });
});
