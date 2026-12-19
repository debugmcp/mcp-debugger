/**
 * Unit tests for `scripts/check-release-ref.mjs` (issue #1273).
 *
 * Because `release.yml`'s `workflow_dispatch` `ref` input has no `default:`,
 * a bare dispatch falls back to `github.ref`. This guard refuses anything that
 * is not `refs/tags/v<major>.<minor>.<patch>` (with optional `-<prerelease>`)
 * before any build or publish step runs.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertReleaseRef, parseReleaseRef } from '../../../scripts/check-release-ref.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-release-ref.mjs');

function runCli(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true
  });
}

describe('scripts/check-release-ref.mjs (issue #1273)', () => {
  it.each([
    ['refs/tags/v0.27.0', '0.27.0'],
    ['refs/tags/v1.2.3', '1.2.3'],
    ['refs/tags/v10.20.30', '10.20.30'],
    ['refs/tags/v0.0.1', '0.0.1']
  ])('accepts release tag %s -> version %s', (ref, expectedVersion) => {
    expect(parseReleaseRef(ref)).toBe(expectedVersion);
    expect(assertReleaseRef(ref)).toEqual({ ref, version: expectedVersion });
    const res = runCli(ref);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(ref);
  });

  it.each([
    ['refs/tags/v0.27.0-beta.1', '0.27.0-beta.1'],
    ['refs/tags/v1.2.3-rc.2', '1.2.3-rc.2'],
    ['refs/tags/v1.0.0-alpha', '1.0.0-alpha'],
    ['refs/tags/v2.1.0-beta.10.2', '2.1.0-beta.10.2'],
    ['refs/tags/v9.9.9-0.3.7', '9.9.9-0.3.7']
  ])('accepts prerelease tag %s -> version %s', (ref, expectedVersion) => {
    expect(parseReleaseRef(ref)).toBe(expectedVersion);
    expect(assertReleaseRef(ref)).toEqual({ ref, version: expectedVersion });
    const res = runCli(ref);
    expect(res.status, res.stderr).toBe(0);
  });

  it.each([
    // Branches
    'refs/heads/main',
    'refs/heads/release/0.27.0',
    'main',
    // Tag-like branch names and bare tag names
    'refs/heads/v1.2.3',
    'refs/heads/tags/v1.2.3',
    'refs/remotes/origin/v1.2.3',
    'v1.2.3',
    'tags/v1.2.3',
    // Empty / whitespace
    '',
    '   ',
    // Trailing junk and malformed SemVer
    'refs/tags/v1.2.3 ',
    ' refs/tags/v1.2.3',
    'refs/tags/v1.2.3/extra',
    'refs/tags/v1.2.3+build.1',
    'refs/tags/v1.2.3-',
    'refs/tags/v1.2.3-beta..1',
    'refs/tags/v1.2.3-beta.01',
    'refs/tags/v01.2.3',
    'refs/tags/v1.02.3',
    'refs/tags/v1.2.03',
    'refs/tags/1.2.3',
    'refs/tags/v1.2',
    'refs/tags/v1.2.3.4',
    'refs/tags/v1.2.3\nrefs/tags/v1.2.4'
  ])('rejects non-release ref %j with exit 1 naming the ref and branch rule', (badRef) => {
    expect(parseReleaseRef(badRef)).toBeNull();
    expect(() => assertReleaseRef(badRef)).toThrow(/never runs from a branch/i);

    const res = runCli(badRef);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(JSON.stringify(badRef));
    expect(res.stderr).toMatch(/never runs from a branch/i);
  });

  it('rejects missing argument or extra trailing CLI arguments', () => {
    const missing = runCli();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/never runs from a branch/i);

    const extra = runCli('refs/tags/v1.2.3', 'trailing-junk');
    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain('trailing-junk');
  });
});
