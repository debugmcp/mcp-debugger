/**
 * The id lookups of the breakpoint store (issue #1220): an adapter id names a
 * record only while exactly one record holds it.
 */
import { describe, it, expect } from 'vitest';
import type { Breakpoint, FunctionBreakpoint } from '@debugmcp/shared';
import { applyHitBreakpointIds, recordTreeVerifiedBreakpoint, resetBinding, setAdapterMessage, soleHolderOf, stampRefusalMessage } from '../../../../../src/session/breakpoints/hit-verification.js';

const line = (id: string, lineNumber: number, adapterId: number | undefined, verified: boolean): Breakpoint =>
  ({ id, file: '/w/app.js', line: lineNumber, verified, ...(adapterId !== undefined ? { adapterId } : {}) }) as Breakpoint;

const sessionOf = (lines: Breakpoint[], functions: FunctionBreakpoint[] = []) => ({
  breakpoints: new Map(lines.map((bp) => [bp.id, bp])),
  functionBreakpoints: new Map(functions.map((bp) => [bp.id, bp]))
});

describe('soleHolderOf', () => {
  it('answers the one record that holds the id, and nothing when none or several do', () => {
    const a = line('a', 5, 1, true);
    const b = line('b', 8, 2, true);
    const c = line('c', 9, 2, true);
    expect(soleHolderOf([a, b, c], 1)).toBe(a);
    expect(soleHolderOf([a, b, c], 2)).toBeUndefined();
    expect(soleHolderOf([a, b, c], 7)).toBeUndefined();
  });
});

describe('applyHitBreakpointIds', () => {
  it('upgrades the unverified record a hit names', () => {
    const a = line('a', 5, 1, false);
    const upgraded = applyHitBreakpointIds(sessionOf([a, line('b', 8, 2, false)]), [1]);
    expect(a).toMatchObject({ verified: true, verifiedBy: 'hit' });
    expect(upgraded.map((hit) => hit.breakpoint)).toEqual([a]);
  });

  it('credits no record for an id two of them share: the stop says which id, not which of the two (#1220)', () => {
    // Measured with js-debug on a fork connection: a breakpoint added after
    // the attach got the id an earlier, still unbound one held, and the stop
    // on the newer one named that id.
    const earlier = line('a', 5, 1, false);
    const later = line('b', 8, 1, true);
    const upgraded = applyHitBreakpointIds(sessionOf([earlier, later]), [1]);
    expect(upgraded).toEqual([]);
    expect(earlier.verified).toBe(false);
  });

  it('does not fall through to a function breakpoint when the id is shared among line breakpoints', () => {
    const fn = { id: 'f', functionName: 'handle', verified: false, adapterId: 1 } as FunctionBreakpoint;
    const upgraded = applyHitBreakpointIds(sessionOf([line('a', 5, 1, true), line('b', 8, 1, true)], [fn]), [1]);
    expect(upgraded).toEqual([]);
    expect(fn.verified).toBe(false);
  });

  it('credits no function breakpoint for an id two of them share (#1220)', () => {
    const first = { id: 'f', functionName: 'handle', verified: false, adapterId: 7 } as FunctionBreakpoint;
    const second = { id: 'g', functionName: 'render', verified: false, adapterId: 7 } as FunctionBreakpoint;
    const upgraded = applyHitBreakpointIds(sessionOf([line('a', 5, 1, true)], [first, second]), [7]);
    expect(upgraded).toEqual([]);
    expect(first.verified).toBe(false);
    expect(second.verified).toBe(false);
  });
});

describe('recordTreeVerifiedBreakpoint (I5, issue #1150)', () => {
  it('records verified breakpoints on the shared run and ignores unverified ones', () => {
    const run: { treeVerifiedBreakpointIds?: Set<string> } = {};
    recordTreeVerifiedBreakpoint({ run }, line('unverified', 5, 1, false));
    expect(run.treeVerifiedBreakpointIds?.has('unverified')).toBeFalsy();

    recordTreeVerifiedBreakpoint({ run }, line('verified', 8, 2, true));
    expect(run.treeVerifiedBreakpointIds?.has('verified')).toBe(true);
    expect(run.treeVerifiedBreakpointIds?.has('unverified')).toBe(false);
  });
});

describe('the engine-wire funnel\'s "Not checked" note on a record (issue #1487, review pass 3)', () => {
  const note = 'Not checked (the check failed: guard bug); sent as written.';
  const fresh = (): Breakpoint => ({ id: 'bp', file: '/a.cpp', line: 3, verified: false } as Breakpoint);

  it('P17: resetBinding clears the note with every other binding fact', () => {
    const record = fresh();
    setAdapterMessage(record, 'pending', false, { unchecked: note });
    expect(record.message).toBe(`pending ${note}`);
    resetBinding(record);
    expect(record.uncheckedNote).toBeUndefined();
    expect(record.message).toBeUndefined();
  });

  it('an answer sets it, events keep it, the next answer without one clears it; nothing is parsed from words', () => {
    const record = fresh();
    setAdapterMessage(record, undefined, false, { unchecked: note });
    expect(record.message).toBe(note);
    setAdapterMessage(record, 'Resolved locations: 1', true);
    expect(record.message).toBe(`Resolved locations: 1 ${note}`);
    setAdapterMessage(record, undefined, true);
    expect(record.message).toBe(note);
    // An event's words that contain the note's text set nothing.
    const other = fresh();
    setAdapterMessage(other, `x ${note}`, true);
    expect(other.uncheckedNote).toBeUndefined();
    setAdapterMessage(record, undefined, true, { unchecked: undefined });
    expect(record.uncheckedNote).toBeUndefined();
    expect(record.message).toBeUndefined();
  });

  it('P19: a refusal of a checked write clears a stale note; one of an unchecked write keeps its own', () => {
    const record = fresh();
    setAdapterMessage(record, undefined, false, { unchecked: note });
    stampRefusalMessage(record, 'refused');
    expect(record.uncheckedNote).toBeUndefined();
    expect(record.message).toBe('refused');
    stampRefusalMessage(record, 'refused', note);
    expect(record.message).toBe(`refused ${note}`);
  });
});
