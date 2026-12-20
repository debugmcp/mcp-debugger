/**
 * Unit tests for `scripts/check-release-ref.mjs` (issue #1273).
 *
 * `release.yml` takes no `workflow_dispatch` inputs and runs solely on its own
 * `github.ref` / `github.ref_type`. This guard refuses unless `ref_type` is
 * `'tag'` and `ref` matches `refs/tags/v<major>.<minor>.<patch>` (with optional
 * `-<prerelease>`).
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
  it.each(['v1.2.3-sources', 'v1.2.3-rc.1-sources'])('reserves companion tag %s', tag => {
    expect(parseReleaseRef('refs/tags/' + tag, 'tag')).toBeNull();
  });

  it.each([
    ['refs/tags/v0.27.0', '0.27.0'],
    ['refs/tags/v1.2.3', '1.2.3'],
    ['refs/tags/v10.20.30', '10.20.30'],
    ['refs/tags/v0.0.1', '0.0.1']
  ])('accepts release tag %s with type "tag" -> version %s', (ref, expectedVersion) => {
    expect(parseReleaseRef(ref, 'tag')).toBe(expectedVersion);
    expect(assertReleaseRef(ref, 'tag')).toEqual({ ref, refType: 'tag', version: expectedVersion });
    const res = runCli(ref, 'tag');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(ref);
  });

  it.each([
    ['refs/tags/v0.27.0-beta.1', '0.27.0-beta.1'],
    ['refs/tags/v1.2.3-rc.2', '1.2.3-rc.2'],
    ['refs/tags/v1.0.0-alpha', '1.0.0-alpha'],
    ['refs/tags/v2.1.0-beta.10.2', '2.1.0-beta.10.2'],
    ['refs/tags/v9.9.9-0.3.7', '9.9.9-0.3.7']
  ])('accepts prerelease tag %s with type "tag" -> version %s', (ref, expectedVersion) => {
    expect(parseReleaseRef(ref, 'tag')).toBe(expectedVersion);
    expect(assertReleaseRef(ref, 'tag')).toEqual({ ref, refType: 'tag', version: expectedVersion });
    const res = runCli(ref, 'tag');
    expect(res.status, res.stderr).toBe(0);
  });

  it.each([
    ['refs/tags/v1.2.3', 'branch'],
    ['refs/tags/v0.27.0-beta.1', 'branch'],
    ['refs/tags/v1.2.3', ''],
    ['refs/tags/v1.2.3', 'TAG'],
    ['refs/tags/v1.2.3', 'tag '],
    ['refs/tags/v1.2.3', 'heads']
  ])('refuses valid tag ref %s when ref_type is %j', (ref, badType) => {
    expect(parseReleaseRef(ref, badType)).toBeNull();
    expect(() => assertReleaseRef(ref, badType)).toThrow(
      /gh workflow run release\.yml --ref vX\.Y\.Z/
    );
    expect(() => assertReleaseRef(ref, badType)).toThrow(/gh run rerun <id> --failed/);

    const res = runCli(ref, badType);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('gh workflow run release.yml --ref vX.Y.Z');
    expect(res.stderr).toContain('gh run rerun <id> --failed');
  });

  it.each([
    // Branches (including a branch named like a tag)
    ['refs/heads/main', 'branch'],
    ['refs/heads/release/0.27.0', 'branch'],
    ['refs/heads/v1.2.3', 'branch'],
    ['refs/heads/v1.2.3', 'tag'],
    ['refs/heads/tags/v1.2.3', 'branch'],
    ['refs/heads/tags/v1.2.3', 'tag'],
    ['refs/remotes/origin/v1.2.3', 'tag'],
    ['main', 'branch'],
    ['v1.2.3', 'branch'],
    ['v1.2.3', 'tag'],
    ['tags/v1.2.3', 'tag'],
    // Empty / whitespace
    ['', 'tag'],
    ['   ', 'tag'],
    ['', 'branch'],
    // Trailing junk and malformed SemVer even when ref_type is 'tag'
    ['refs/tags/v1.2.3 ', 'tag'],
    [' refs/tags/v1.2.3', 'tag'],
    ['refs/tags/v1.2.3/extra', 'tag'],
    ['refs/tags/v1.2.3+build.1', 'tag'],
    ['refs/tags/v1.2.3-', 'tag'],
    ['refs/tags/v1.2.3-beta..1', 'tag'],
    ['refs/tags/v1.2.3-beta.01', 'tag'],
    ['refs/tags/v01.2.3', 'tag'],
    ['refs/tags/v1.02.3', 'tag'],
    ['refs/tags/v1.2.03', 'tag'],
    ['refs/tags/1.2.3', 'tag'],
    ['refs/tags/v1.2', 'tag'],
    ['refs/tags/v1.2.3.4', 'tag'],
    ['refs/tags/v1.2.3\nrefs/tags/v1.2.4', 'tag']
  ])('rejects (%j, %j) with exit 1 and rerun instructions', (badRef, refType) => {
    expect(parseReleaseRef(badRef, refType)).toBeNull();
    expect(() => assertReleaseRef(badRef, refType)).toThrow(/never runs from a branch/i);

    const res = runCli(badRef, refType);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(JSON.stringify(badRef));
    expect(res.stderr).toMatch(/never runs from a branch/i);
    expect(res.stderr).toContain('gh workflow run release.yml --ref vX.Y.Z');
    expect(res.stderr).toContain('gh run rerun <id> --failed');
  });

  it('rejects missing ref_type argument or extra trailing CLI arguments', () => {
    expect(runCli().status).toBe(1);
    expect(runCli('refs/tags/v1.2.3').status).toBe(1);

    const extra = runCli('refs/tags/v1.2.3', 'tag', 'trailing-junk');
    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain('trailing-junk');
  });
});
