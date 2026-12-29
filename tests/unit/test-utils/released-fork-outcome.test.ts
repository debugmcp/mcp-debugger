import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertParentCloseWithoutOrWithEngineCrashExit,
  releasedForkRanOrEngineCrashed,
  releasedTargetServingOrEngineCrashed
} from '../../test-utils/helpers/released-fork-outcome.js';

type Observation = Parameters<typeof releasedForkRanOrEngineCrashed>[0];
interface Case {
  name: string;
  observation: Observation;
  outcome: 'ran' | 'engine-crash' | 'reject';
}

const clean = 'child done 3\nparent child exit 0 (123)\n';
const unsignedCrash = 'parent child exit 3221225477 (123)\n';
const signedCrash = 'parent child exit -1073741819 (123)\n';
const observation = (output: string, exitCode: number | null | undefined,
  extra: Partial<Observation> = {}): Observation => ({
  output, exitCode, platform: 'win32', nodeVersion: 'v24.14.1', ...extra
});

const cases: Case[] = [
  { name: 'clean end on affected Node', observation: observation(clean, 0), outcome: 'ran' },
  { name: 'clean end on fixed Node', observation: observation(clean, 0, { nodeVersion: 'v24.19.0' }), outcome: 'ran' },
  { name: 'attach fixture has no PID', observation: observation('child done 3\nparent child exit 0\n', 0), outcome: 'ran' },
  { name: 'unsigned Windows crash', observation: observation(unsignedCrash, 3221225477), outcome: 'engine-crash' },
  { name: 'signed Windows crash', observation: observation(signedCrash, -1073741819), outcome: 'engine-crash' },
  { name: 'unsigned child code and signed launch code', observation: observation(unsignedCrash, -1073741819), outcome: 'engine-crash' },
  { name: 'signed child code and unsigned launch code', observation: observation(signedCrash, 3221225477), outcome: 'engine-crash' },
  { name: 'Windows crash on fixed Node', observation: observation(unsignedCrash, -1073741819, { nodeVersion: 'v26.5.0' }), outcome: 'reject' },
  { name: 'clean output but crash exit code', observation: observation(clean, -1073741819), outcome: 'reject' },
  { name: 'crash output but clean exit code', observation: observation(unsignedCrash, 0), outcome: 'reject' },
  { name: 'missing exit code', observation: observation(clean, undefined), outcome: 'reject' },
  { name: 'parent killed by signal', observation: observation(unsignedCrash, null), outcome: 'reject' },
  { name: 'unrelated parent exit code', observation: observation(unsignedCrash, 2), outcome: 'reject' },
  { name: 'ordinary child error', observation: observation('parent child exit 1 (123)\n', 1), outcome: 'reject' },
  { name: 'missing completion evidence', observation: observation('parent child exit 0 (123)\n', 0), outcome: 'reject' },
  { name: 'missing exit line', observation: observation('child done 3\n', 0), outcome: 'reject' },
  { name: 'duplicate exit lines', observation: observation(clean + unsignedCrash, 0), outcome: 'reject' },
  { name: 'signal without its full name', observation: observation('parent child exit null signal SIGSEGVE\n', 1, { platform: 'linux' }), outcome: 'reject' },
  { name: 'POSIX crash code without signal', observation: observation('parent child exit null\n', 1, { platform: 'linux' }), outcome: 'reject' },
  { name: 'POSIX crash output but clean exit code', observation: observation('parent child exit null signal SIGSEGV\n', 0, { platform: 'linux' }), outcome: 'reject' },
  { name: 'Windows code on POSIX', observation: observation(unsignedCrash, -1073741819, { platform: 'linux' }), outcome: 'reject' },
  { name: 'POSIX signal on Windows', observation: observation('parent child exit null signal SIGSEGV\n', 1), outcome: 'reject' },
  {
    name: 'two clean forks with a selected PID',
    observation: observation(clean + 'child done 3\nparent child exit 0 (456)\nparent done 0\n', 0,
      { childPid: 123, parentExitMode: 'maximum' }), outcome: 'ran'
  },
  {
    name: 'selected fork crashes and sibling exits cleanly',
    observation: observation(unsignedCrash + 'child done 3\nparent child exit 0 (456)\nparent done 3221225477\n', -1073741819,
      { childPid: 123, parentExitMode: 'maximum' }), outcome: 'engine-crash'
  },
  {
    name: 'Math.max preserves 0 for a signed negative child status',
    observation: observation(signedCrash + 'child done 3\nparent child exit 0 (456)\nparent done 0\n', 0,
      { childPid: 123, parentExitMode: 'maximum' }), outcome: 'engine-crash'
  },
  {
    name: 'aggregate parent done line disagrees',
    observation: observation(unsignedCrash + 'parent done 0\n', -1073741819,
      { childPid: 123, parentExitMode: 'maximum' }), outcome: 'reject'
  },
  {
    name: 'two forks with a POSIX crash',
    observation: observation('parent child exit null (123) signal SIGSEGV\nchild done 3\nparent child exit 0 (456)\nparent done 1\n', 1,
      { platform: 'linux', childPid: 123, parentExitMode: 'maximum' }), outcome: 'engine-crash'
  },
  {
    name: 'selected PID is absent',
    observation: observation(clean, 0, { childPid: 456 }), outcome: 'reject'
  }
];

for (const platform of ['linux', 'darwin'] as const) {
  for (const signal of ['SIGSEGV', 'SIGBUS', 'SIGABRT', 'SIGILL', 'SIGTRAP', 'SIGKILL', 'SIGTERM', 'SIGINT']) {
    for (const withPid of [true, false]) {
      cases.push({
        name: `${platform} ${signal}, PID ${withPid ? 'present' : 'absent'}`,
        observation: observation(`parent child exit null${withPid ? ' (123)' : ''} signal ${signal}\n`, 1, { platform }),
        outcome: ['SIGKILL', 'SIGTERM', 'SIGINT'].includes(signal) ? 'reject' : 'engine-crash'
      });
    }
  }
  cases.push({
    name: `${platform} signal rejected on fixed Node`,
    observation: observation('parent child exit null signal SIGTRAP\n', 1, { platform, nodeVersion: 'v27.0.0' }),
    outcome: 'reject'
  });
}

afterEach(() => vi.restoreAllMocks());

describe('releasedTargetServingOrEngineCrashed (issue #1557)', () => {
  const affected = {
    nodeVersion: 'v22.24.0', platform: 'win32' as const, inspectPort: 63642,
    listening: true, httpAnswer: 'work done: 3'
  };
  const fixed = { ...affected, nodeVersion: 'v24.19.0' };
  const dead = { ...affected, listening: false, httpAnswer: 'failed: ECONNREFUSED' };

  it('reports the exit and TCP error even when the tool answer fails first', () => {
    const observation = {
      ...dead,
      exit: { code: 3221225477, signal: null, at: '12:34:56.123Z' },
      probeError: 'ECONNREFUSED',
      inspector: { actual: 'not listening', expected: 'listening' }
    };
    expect(() => releasedTargetServingOrEngineCrashed(observation))
      .toThrow(/3221225477.*12:34:56.123Z.*ECONNREFUSED/);
  });

  it('keeps the raw TCP error for an attach by port', () => {
    const observation = { ...affected, listening: false, probeError: 'ECONNRESET' };
    expect(() => releasedTargetServingOrEngineCrashed(observation)).toThrow(/ECONNRESET/);
  });

  it.each([affected, fixed])('requires both services on live Node $nodeVersion', (input) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(releasedTargetServingOrEngineCrashed(input)).toBe('serving');
    expect(() => releasedTargetServingOrEngineCrashed({ ...input, listening: false }))
      .toThrow(/target still alive, 127\.0\.0\.1:63642 no longer listens/);
    expect(() => releasedTargetServingOrEngineCrashed({ ...input, httpAnswer: 'wrong' }))
      .toThrow(/target still alive.*HTTP/);
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([
    { platform: 'win32', code: 3221225477, signal: null },
    { platform: 'win32', code: -1073741819, signal: null },
    { platform: 'linux', code: null, signal: 'SIGSEGV' }
  ] as const)('accepts $platform $code $signal only on affected Node', ({ platform, code, signal }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exit = { code, signal };
    expect(() => releasedTargetServingOrEngineCrashed({ ...fixed, platform, exit }))
      .toThrow(`target exited (code=${code}, signal=${signal}) on fixed Node`);
    expect(releasedTargetServingOrEngineCrashed({ ...dead, platform, exit })).toBe('engine-crash');
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('engine crashed on detach'));
  });

  it.each([
    { platform: 'win32', code: 0, signal: null },
    { platform: 'win32', code: 2, signal: null },
    { platform: 'win32', code: null, signal: 'SIGSEGV' },
    { platform: 'linux', code: 1, signal: null },
    { platform: 'linux', code: null, signal: 'SIGTERM' },
    { platform: 'linux', code: 3221225477, signal: null }
  ] as const)('rejects $platform $code $signal on either version', ({ platform, code, signal }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const input of [dead, fixed]) {
      expect(() => releasedTargetServingOrEngineCrashed({ ...input, platform, exit: { code, signal } }))
        .toThrow(`target exited (code=${code}, signal=${signal})`);
    }
    expect(warning).not.toHaveBeenCalled();
  });
});

describe('releasedForkRanOrEngineCrashed (issue #1119)', () => {
  it.each(cases)('$name', ({ observation: observed, outcome }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (outcome === 'reject') {
      expect(() => releasedForkRanOrEngineCrashed(observed)).toThrow();
      expect(warning).not.toHaveBeenCalled();
    } else {
      expect(releasedForkRanOrEngineCrashed(observed)).toBe(outcome);
      expect(warning).toHaveBeenCalledTimes(outcome === 'engine-crash' ? 1 : 0);
      if (outcome === 'engine-crash') {
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('native crash status after detach'));
      }
    }
  });
});

describe('assertParentCloseWithoutOrWithEngineCrashExit (issue #1543)', () => {
  it.each([
    { name: 'no exit on affected Windows', input: { nodeVersion: 'v24.14.1', platform: 'win32' as const }, ok: true },
    { name: 'no exit on fixed Node', input: { nodeVersion: 'v24.19.0', platform: 'win32' as const }, ok: true },
    { name: 'signed crash code on affected Windows', input: { processEnded: true, exitCode: -1073741819, nodeVersion: 'v24.14.1', platform: 'win32' as const }, ok: true },
    { name: 'unsigned crash code on affected Windows', input: { processEnded: true, exitCode: 3221225477, nodeVersion: 'v24.14.1', platform: 'win32' as const }, ok: true },
    { name: 'forwarded signal code 1 on affected Linux', input: { processEnded: true, exitCode: 1, nodeVersion: 'v24.14.1', platform: 'linux' as const }, ok: true },
    { name: 'crash code rejected on fixed Node', input: { processEnded: true, exitCode: -1073741819, nodeVersion: 'v24.19.0', platform: 'win32' as const }, ok: false },
    { name: 'exit code 0 rejected on affected Windows', input: { processEnded: true, exitCode: 0, nodeVersion: 'v24.14.1', platform: 'win32' as const }, ok: false },
    { name: 'unrelated exit code 2 rejected on affected Windows', input: { processEnded: true, exitCode: 2, nodeVersion: 'v24.14.1', platform: 'win32' as const }, ok: false },
    { name: 'Windows crash code rejected on affected Linux', input: { processEnded: true, exitCode: -1073741819, nodeVersion: 'v24.14.1', platform: 'linux' as const }, ok: false },
    { name: 'exitCode without processEnded rejected', input: { exitCode: -1073741819, nodeVersion: 'v24.14.1', platform: 'win32' as const }, ok: false }
  ])('$name', ({ input, ok }) => {
    if (ok) {
      expect(() => assertParentCloseWithoutOrWithEngineCrashExit(input)).not.toThrow();
    } else {
      expect(() => assertParentCloseWithoutOrWithEngineCrashExit(input)).toThrow();
    }
  });
});
