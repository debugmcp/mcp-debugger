/**
 * The stored side of a logpoint check (issue #1334): what a verdict writes on
 * a record, what the answers show, and that a verdict never outlives its run.
 */
import { describe, expect, it } from 'vitest';
import type { Breakpoint, LogMessageVerdict } from '@debugmcp/shared';
import { CppAdapterPolicy, PythonAdapterPolicy, toInitialBreakpoint, toSourceBreakpoint } from '@debugmcp/shared';
import {
  applyLogMessageVerdict,
  checkLogpoints,
  clearLogMessageCheck,
  logpointChecksField,
  publicBreakpoint,
  validateStoredBreakpointsForRun,
  verdictFor
} from '../../../../../src/session/breakpoints/logpoint-checks.js';

const REWRITE: LogMessageVerdict = { status: 'rewritten', wire: "{f'{x!r}'}", groups: ['x!r'], percentDoubled: false, note: 'rewritten' };
const record = (extra: Partial<Breakpoint> = {}): Breakpoint => ({ id: 'bp', file: '/a.py', line: 3, logMessage: '{x!r}', verified: true, ...extra });

describe('a verdict on a stored logpoint', () => {
  it('stores a wire only for a checked repair, and never touches logMessage', () => {
    const bp = record();
    applyLogMessageVerdict(bp, REWRITE);
    expect(bp).toMatchObject({ logMessage: '{x!r}', wireLogMessage: "{f'{x!r}'}", logMessageVerdict: REWRITE });
    for (const verdict of [{ status: 'runs' }, { status: 'fails', note: 'f' }, { status: 'unchecked', note: 'u' }] as LogMessageVerdict[]) {
      applyLogMessageVerdict(bp, verdict);
      expect(bp.wireLogMessage).toBeUndefined();
      expect(bp.logMessageVerdict).toEqual(verdict);
      expect(bp.logMessage).toBe('{x!r}');
    }
    applyLogMessageVerdict(bp, { status: 'refused', reason: 'r' });
    expect(bp.logMessageVerdict).toBeUndefined();
    applyLogMessageVerdict(bp, REWRITE);
    clearLogMessageCheck(bp);
    expect(bp).not.toHaveProperty('wireLogMessage');
    expect(bp).not.toHaveProperty('logMessageVerdict');
  });

  it('puts the wire where the record leaves the store, on both mappings', () => {
    const bp = record({ wireLogMessage: "{f'{x!r}'}" });
    expect(toInitialBreakpoint(bp)).toEqual({ id: 'bp', file: '/a.py', line: 3, condition: undefined, logMessage: "{f'{x!r}'}", suspendPolicy: undefined });
    expect(toSourceBreakpoint(bp)).toEqual({ line: 3, logMessage: "{f'{x!r}'}" });
    expect(toSourceBreakpoint(record())).toEqual({ line: 3, logMessage: '{x!r}' });
  });

  it('shows the caller\'s message, what was sent when it differs, and the sentence; never the bookkeeping', () => {
    const shown = publicBreakpoint({ ...record(), wireLogMessage: "{f'{x!r}'}", logMessageVerdict: REWRITE });
    expect(shown).toMatchObject({ logMessage: '{x!r}', logMessageSent: "{f'{x!r}'}", logMessageCheck: 'rewritten' });
    expect(shown).not.toHaveProperty('wireLogMessage');
    expect(shown).not.toHaveProperty('logMessageVerdict');
    // A message that runs adds nothing.
    const plain = publicBreakpoint({ ...record({ logMessage: '{x}' }), logMessageVerdict: { status: 'runs' } });
    expect(Object.keys(plain).sort()).toEqual(['file', 'id', 'line', 'logMessage', 'verified']);
  });

  it('lists in a launch answer only the logpoints whose check has something to say', () => {
    const records = [
      { ...record({ id: 'a' }), wireLogMessage: "{f'{x!r}'}", logMessageVerdict: REWRITE },
      { ...record({ id: 'b', logMessage: '{x}' }), logMessageVerdict: { status: 'runs' } as LogMessageVerdict },
      { ...record({ id: 'c', logMessage: '{y:=1}' }), logMessageVerdict: { status: 'runs', assigns: ['y'], note: 'assigns' } as LogMessageVerdict },
      record({ id: 'd', logMessage: undefined })
    ];
    expect(logpointChecksField(records)).toEqual({
      logMessageChecks: [
        { breakpointId: 'a', file: '/a.py', line: 3, logMessage: '{x!r}', logMessageSent: "{f'{x!r}'}", status: 'rewritten', logMessageCheck: 'rewritten' },
        { breakpointId: 'c', file: '/a.py', line: 3, logMessage: '{y:=1}', status: 'runs', logMessageCheck: 'assigns' }
      ]
    });
    expect(logpointChecksField([records[1], records[3]])).toEqual({});
  });
});

describe('checking a set of records', () => {
  const policy = (verdict: (m: string) => LogMessageVerdict | undefined) => ({ logpoints: { ...PythonAdapterPolicy.logpoints, validate: async (m: string) => verdict(m) } });

  it("keeps no verdict of a run that ended while the policy was asked: a record without one says so, one a newer run checked keeps that run's", async () => {
    const bp = record();
    const newer = record({ id: 'newer' });
    const newerVerdict: LogMessageVerdict = { status: 'runs' };
    const asked = checkLogpoints(policy(() => REWRITE), [bp, newer], { ask: async () => ({ ok: false, cause: 'x' }) }, () => false, () => true);
    // While this run's check was out, a newer run's check gave this record its verdict.
    newer.logMessageVerdict = newerVerdict;
    await asked;
    expect(bp.wireLogMessage).toBeUndefined();
    expect(bp.logMessageVerdict).toEqual({
      status: 'unchecked',
      note: 'Not checked (the run it was checked on ended while it was being checked); sent as written.'
    });
    expect(newer.wireLogMessage).toBeUndefined();
    expect(newer.logMessageVerdict).toBe(newerVerdict);
  });

  it('stores nothing on a record that left the store meanwhile', async () => {
    const kept = record({ id: 'kept' });
    const removed = record({ id: 'removed' });
    await checkLogpoints(policy(() => REWRITE), [kept, removed], { ask: async () => ({ ok: false, cause: 'x' }) }, () => true, (bp) => bp.id === 'kept');
    expect(kept.wireLogMessage).toBe("{f'{x!r}'}");
    expect(removed.wireLogMessage).toBeUndefined();
  });

  it('turns a policy that throws into "not checked", and a policy without a check into no verdict', async () => {
    const failing = { logpoints: { ...PythonAdapterPolicy.logpoints, validate: () => { throw new Error('boom'); } } };
    expect(await verdictFor(failing, '{x}', undefined, undefined)).toEqual({ status: 'unchecked', note: 'Not checked (the check failed: boom); sent as written.' });
    expect(await verdictFor({}, '{x}', undefined, undefined)).toBeUndefined();
    expect(await verdictFor(undefined, '{x}', undefined, undefined)).toBeUndefined();
  });

  it('surfaces a synchronous or run-time refused verdict from checkLogpoints and validateStoredBreakpointsForRun', async () => {
    const bp = record({ file: '/main.cpp', line: 10, logMessage: 'r={result:?}' });
    const refusal = await checkLogpoints(
      CppAdapterPolicy,
      [bp],
      { ask: async () => ({ ok: false, cause: 'x' }), backendVersion: '1.12.3', runConfig: {} },
      () => true,
      () => true
    );
    expect(refusal).toContain('/main.cpp:10');

    expect(validateStoredBreakpointsForRun(undefined, [bp], [], {})).toBeUndefined();
    expect(validateStoredBreakpointsForRun(PythonAdapterPolicy, [bp], [], {})).toBeUndefined();
    expect(
      validateStoredBreakpointsForRun(CppAdapterPolicy, [bp], [], {
        backendVersion: '1.12.3',
        runConfig: { expressions: 'native' }
      })
    ).toBeUndefined();
    expect(
      validateStoredBreakpointsForRun(CppAdapterPolicy, [bp], [], {
        backendVersion: '1.12.3',
        runConfig: {}
      })
    ).toContain('/main.cpp:10');
    expect(
      validateStoredBreakpointsForRun(
        CppAdapterPolicy,
        [{ id: 'c1', file: '/main.cpp', line: 12, condition: 'result.4294967296 == 1', verified: false }],
        [],
        { backendVersion: '1.12.3', runConfig: {} }
      )
    ).toContain('/main.cpp:12');
    expect(
      validateStoredBreakpointsForRun(
        CppAdapterPolicy,
        [],
        [{ id: 'f1', functionName: 'compute_answer', condition: 'result.4294967296 == 1', verified: false }],
        { backendVersion: '1.12.3', runConfig: {} }
      )
    ).toContain("function 'compute_answer'");
  });
});
