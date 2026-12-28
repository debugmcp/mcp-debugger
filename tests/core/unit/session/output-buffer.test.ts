/**
 * Unit tests for OutputRingBuffer (issue #218)
 */
import { describe, it, expect } from 'vitest';
import { OutputRingBuffer, OUTPUT_BUFFER_CAP, MAX_OUTPUT_ENTRY_CHARS } from '../../../../src/session/output-buffer.js';

describe('OutputRingBuffer', () => {
  it('tails by sequence after eviction and preserves the retained range', () => {
    const buffer = new OutputRingBuffer(3);
    for (const line of ['a', 'b', 'c', 'd', 'e']) buffer.push('stdout', line);
    expect(buffer.readTail(2)).toMatchObject({
      entries: [{ seq: 4 }, { seq: 5 }], oldestSeq: 3, newestSeq: 5, nextSince: 5, dropped: 2, hasMore: false
    });
    expect(buffer.readTail(10).entries.map(e => e.seq)).toEqual([3, 4, 5]);
  });

  it('bounds direct reads and truncates tail counts before locating the start', () => {
    const buffer = new OutputRingBuffer();
    expect(buffer.read(-5, 10).nextSince).toBe(0);
    expect(buffer.read(NaN, 10).nextSince).toBe(0);
    expect(buffer.readTail(10).nextSince).toBe(0);
    for (const line of ['a', 'b', 'c']) buffer.push('stdout', line);
    for (const count of [1.5, 0, -5]) {
      expect(buffer.readTail(count)).toMatchObject({ entries: [{ seq: 3 }], nextSince: 3, hasMore: false });
    }
    expect(buffer.read(0, 0)).toMatchObject({ entries: [{ seq: 1 }], nextSince: 1, hasMore: true });
  });

  it('reports the retained range independently of the page and recovers an oversized cursor', () => {
    const buffer = new OutputRingBuffer(3);
    for (const line of ['a', 'b', 'c', 'd']) buffer.push('stdout', line);
    const past = buffer.read(1000, 1);
    buffer.push('stdout', 'next');
    expect(buffer.read(past.nextSince, 1).entries.map(e => e.seq)).toEqual([5]);
    expect(past).toEqual({ entries: [], nextSince: 4, oldestSeq: 2, newestSeq: 4, dropped: 1, hasMore: false });
    expect(buffer.read(0, 1)).toMatchObject({ oldestSeq: 3, newestSeq: 5, nextSince: 3, hasMore: true });
  });

  it('resumes at zero before the first entry', () => {
    expect(new OutputRingBuffer().read(9, 1)).toEqual({ entries: [], nextSince: 0, dropped: 0, hasMore: false });
  });

  it('assigns monotonic seq starting at 1 and preserves order', () => {
    const buffer = new OutputRingBuffer();
    buffer.push('stdout', 'one\n', 1000);
    buffer.push('stderr', 'two\n', 2000);
    buffer.push('console', 'three\n', 3000);

    const { entries, nextSince, hasMore, dropped } = buffer.read(0, 100);
    expect(entries.map(e => e.seq)).toEqual([1, 2, 3]);
    expect(entries.map(e => e.category)).toEqual(['stdout', 'stderr', 'console']);
    expect(entries.map(e => e.output)).toEqual(['one\n', 'two\n', 'three\n']);
    expect(entries.map(e => e.timestamp)).toEqual([1000, 2000, 3000]);
    expect(nextSince).toBe(3);
    expect(hasMore).toBe(false);
    expect(dropped).toBe(0);
  });

  it('evicts oldest entries past the cap, counting drops and keeping seq continuity', () => {
    const buffer = new OutputRingBuffer(5);
    for (let i = 0; i < 8; i++) {
      buffer.push('stdout', `line ${i}\n`);
    }

    const { entries, dropped } = buffer.read(0, 100);
    expect(entries).toHaveLength(5);
    expect(dropped).toBe(3);
    // Oldest 3 evicted: retained seqs are 4..8
    expect(entries.map(e => e.seq)).toEqual([4, 5, 6, 7, 8]);
    expect(entries[0].output).toBe('line 3\n');
  });

  it('truncates oversized entries and flags them', () => {
    const buffer = new OutputRingBuffer();
    buffer.push('stdout', 'x'.repeat(MAX_OUTPUT_ENTRY_CHARS + 100));
    buffer.push('stdout', 'small');

    const { entries } = buffer.read(0, 100);
    expect(entries[0].output).toHaveLength(MAX_OUTPUT_ENTRY_CHARS);
    expect(entries[0].truncated).toBe(true);
    expect(entries[1].truncated).toBeUndefined();
  });

  it('filters by since and pages by limit with hasMore/nextSince', () => {
    const buffer = new OutputRingBuffer();
    for (let i = 0; i < 10; i++) {
      buffer.push('stdout', `line ${i}\n`);
    }

    const page1 = buffer.read(0, 4);
    expect(page1.entries.map(e => e.seq)).toEqual([1, 2, 3, 4]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextSince).toBe(4);

    const page2 = buffer.read(page1.nextSince, 4);
    expect(page2.entries.map(e => e.seq)).toEqual([5, 6, 7, 8]);
    expect(page2.hasMore).toBe(true);

    const page3 = buffer.read(page2.nextSince, 4);
    expect(page3.entries.map(e => e.seq)).toEqual([9, 10]);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextSince).toBe(10);
  });

  it('echoes since as nextSince when no new entries exist', () => {
    const buffer = new OutputRingBuffer();
    buffer.push('stdout', 'only\n');

    const drained = buffer.read(1, 100);
    expect(drained.entries).toEqual([]);
    expect(drained.nextSince).toBe(1);
    expect(drained.hasMore).toBe(false);
  });

  it('renders a verbatim interleaved transcript', () => {
    const buffer = new OutputRingBuffer();
    buffer.push('stdout', 'out 1\n');
    buffer.push('stderr', 'err 1\n');
    buffer.push('stdout', 'partial');
    buffer.push('stdout', ' line\n');

    expect(buffer.renderText()).toBe('out 1\nerr 1\npartial line\n');
  });

  it('renders only the tail, by characters, from the newest entries back (issue #877)', () => {
    const buffer = new OutputRingBuffer();
    buffer.push('stdout', 'abc');
    buffer.push('stderr', 'defg');
    buffer.push('stdout', 'hij');

    expect(buffer.renderTail(5)).toBe('fghij');
    expect(buffer.renderTail(4)).toBe('ghij');
    expect(buffer.renderTail(100)).toBe('abcdefghij');
    expect(buffer.renderTail(0)).toBe('');
  });

  it('uses the default cap of 1000', () => {
    const buffer = new OutputRingBuffer();
    for (let i = 0; i < OUTPUT_BUFFER_CAP + 10; i++) {
      buffer.push('stdout', `${i}\n`);
    }
    const { entries, dropped } = buffer.read(0, OUTPUT_BUFFER_CAP + 10);
    expect(entries).toHaveLength(OUTPUT_BUFFER_CAP);
    expect(dropped).toBe(10);
  });
});
