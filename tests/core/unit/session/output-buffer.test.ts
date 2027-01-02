/**
 * Unit tests for OutputRingBuffer (issue #218)
 */
import { describe, it, expect } from 'vitest';
import { OutputRingBuffer, OUTPUT_BUFFER_CAP, MAX_OUTPUT_ENTRY_CHARS } from '../../../../src/session/output-buffer.js';

describe('OutputRingBuffer', () => {
  it('leaves singles and pairs intact and counts three or more across category and blank-line boundaries', () => {
    const buffer = new OutputRingBuffer();
    for (const [i, category] of ['stdout', 'stderr', 'stderr', 'stdout', 'stdout', 'stdout'].entries()) {
      buffer.push(category, 'same\n', i);
    }
    buffer.push('stdout', '\n', 6);
    for (let i = 7; i <= 10; i++) buffer.push('stdout', 'same\n', i);
    expect(buffer.read(0, 100)).toEqual({
      entries: [
        { seq: 1, category: 'stdout', output: 'same\n', timestamp: 0 },
        { seq: 2, category: 'stderr', output: 'same\n', timestamp: 1 },
        { seq: 3, category: 'stderr', output: 'same\n', timestamp: 2 },
        { seq: 4, category: 'stdout', output: 'same\n', timestamp: 3, lastTimestamp: 5, repeat: 3 },
        { seq: 7, category: 'stdout', output: '\n', timestamp: 6 },
        { seq: 8, category: 'stdout', output: 'same\n', timestamp: 7, lastTimestamp: 10, repeat: 4 }
      ],
      collapsedRuns: 2, oldestSeq: 1, newestSeq: 11, nextSince: 11, hasMore: false, dropped: 0
    });
  });

  it('fits 308 repeats in the last slot and covers the same sequence as raw pages', () => {
    const buffer = new OutputRingBuffer();
    buffer.push('console', 'before');
    for (let i = 0; i < 308; i++) buffer.push('console', 'loop', i, { categoryOmitted: true });
    buffer.push('console', 'after');
    const page = buffer.read(0, 2);
    expect(page).toMatchObject({
      entries: [{ seq: 1 }, { seq: 2, repeat: 308, lastTimestamp: 307 }],
      nextSince: 309, hasMore: true, collapsedRuns: 1
    });
    const raw = [];
    let cursor = 0;
    while (cursor < page.nextSince) {
      const part = buffer.read(cursor, Math.min(100, page.nextSince - cursor), false);
      expect(part.nextSince).toBeGreaterThan(cursor);
      cursor = part.nextSince;
      raw.push(...part.entries);
    }
    expect(cursor).toBe(page.nextSince);
    expect(raw).toEqual(page.entries.flatMap(({ repeat, lastTimestamp: _last, ...entry }) =>
      Array.from({ length: repeat ?? 1 }, (_, i) => ({ ...entry, seq: entry.seq + i, timestamp: entry.timestamp + i }))));
    expect(buffer.read(cursor, 1, false).entries[0].output).toBe('after');
    expect(buffer.renderText()).toBe('before' + 'loop'.repeat(308) + 'after');
  });

  it('restarts a growing run at the cursor and counts only the raw tail window', () => {
    const buffer = new OutputRingBuffer();
    for (let i = 0; i < 3; i++) buffer.push('stdout', 'x', i);
    const first = buffer.read(0, 1);
    expect(first).toMatchObject({ entries: [{ repeat: 3 }], nextSince: 3, hasMore: false });
    for (let i = 3; i < 7; i++) buffer.push('stdout', 'x', i);
    expect(buffer.read(first.nextSince, 1)).toMatchObject({ entries: [{ seq: 4, repeat: 4 }], nextSince: 7 });
    expect(buffer.readTail(3).entries).toMatchObject([{ seq: 5, repeat: 3 }]);
    expect(buffer.readTail(3, false).entries.map(e => e.seq)).toEqual([5, 6, 7]);
  });

  it('starts a new run when the logpoint changes or becomes absent', () => {
    const buffer = new OutputRingBuffer();
    for (const breakpointId of ['a', 'b', undefined]) {
      for (let i = 0; i < 3; i++) buffer.push('console', 'hit', i, { breakpointId });
    }
    const page = buffer.read(0, 2);
    expect(page).toMatchObject({
      entries: [{ seq: 1, breakpointId: 'a', repeat: 3 }, { seq: 4, breakpointId: 'b', repeat: 3 }],
      nextSince: 6, hasMore: true, collapsedRuns: 2
    });
    const tail = buffer.read(page.nextSince, 1);
    expect(tail.entries).toEqual([{ seq: 7, category: 'console', output: 'hit', timestamp: 0, lastTimestamp: 2, repeat: 3 }]);
  });

  it('flags masking anywhere in a run and retains the logpoint ID', () => {
    const buffer = new OutputRingBuffer();
    buffer.push('console', '***', 1, { breakpointId: 'a' });
    buffer.push('console', '***', 2, { breakpointId: 'a', redacted: true });
    buffer.push('console', '***', 3, { breakpointId: 'a' });
    expect(buffer.read(0, 1).entries).toEqual([
      { seq: 1, breakpointId: 'a', category: 'console', output: '***', timestamp: 1, lastTimestamp: 3, repeat: 3, redacted: true }
    ]);
  });

  it('keeps truncated prefixes separate and leaves the following run intact', () => {
    const buffer = new OutputRingBuffer();
    const prefix = 'x'.repeat(MAX_OUTPUT_ENTRY_CHARS);
    for (const suffix of ['a', 'b', 'c', '', '', '']) buffer.push('stdout', prefix + suffix);
    expect(buffer.read(0, 10).entries).toMatchObject([
      { truncated: true }, { truncated: true }, { truncated: true }, { seq: 4, repeat: 3, output: prefix }
    ]);
  });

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
