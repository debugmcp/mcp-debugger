/**
 * The step after GitHub's dependency review action (scripts/license-scan/unlicensed-changes.mjs).
 * The action fails for a license outside the allow list; a dependency with no license at all it
 * only lists, in its `invalid-license-changes` output. This script fails for those, except
 * what is not third-party code or does not ship.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(fileURLToPath(new URL('../../..', import.meta.url)), 'scripts', 'license-scan', 'unlicensed-changes.mjs');

interface Change { name: string; version: string; manifest: string; scope?: string }
const change = (more: Partial<Change> = {}): Change => ({ name: 'left-pad', version: '1.3.0', manifest: 'pnpm-lock.yaml', scope: 'runtime', ...more });
function run(invalid: string | undefined) {
  const env = { ...process.env };
  delete env.INVALID;
  if (invalid !== undefined) env.INVALID = invalid;
  const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', windowsHide: true, env });
  return { status: result.status, out: result.stdout + result.stderr };
}
const output = (unlicensed: Change[], more: Record<string, Change[]> = {}) => JSON.stringify({ forbidden: [], unresolved: [], unlicensed, ...more });

describe('unlicensed dependency changes', () => {
  it('fails for a runtime dependency with no detectable license, and names it', () => {
    const { status, out } = run(output([change()]));
    expect(status).toBe(1);
    expect(out).toContain('::error::left-pad@1.3.0 (pnpm-lock.yaml) declares no license that could be detected');
  });

  it.each([['unknown'], [undefined]])('fails when the scope is %j', (scope) => {
    expect(run(output([change({ scope })])).status).toBe(1);
  });

  it('passes a development dependency', () => {
    expect(run(output([change({ scope: 'development' })])).status).toBe(0);
  });

  // GitHub has no license for a package of this repository that is named with the workspace
  // protocol; it is this project's own code, not a third party's.
  it.each(['workspace:*', 'workspace:^', 'workspace:^1.2.0'])('passes one of the repository\'s own packages (%s)', (version) => {
    expect(run(output([change({ name: '@debugmcp/codelldb-common', version, manifest: 'packages/adapter-cpp/package.json' })])).status).toBe(0);
  });

  it('still fails for a third-party change listed beside one of the repository\'s own', () => {
    const { status, out } = run(output([change({ name: '@debugmcp/shared', version: 'workspace:*' }), change({ name: 'mystery' })]));
    expect(status).toBe(1);
    expect(out).toContain('mystery@1.3.0');
    expect(out).not.toContain('@debugmcp/shared');
  });

  it.each([[undefined], [''], [output([])]])('passes when the action listed nothing (%j)', (invalid) => {
    expect(run(invalid).status).toBe(0);
  });

  // What the action itself fails for is its business: this step adds only the unlicensed ones.
  it('leaves forbidden and unresolved changes to the action', () => {
    expect(run(output([], { forbidden: [change()], unresolved: [change()] })).status).toBe(0);
  });

  it.each(['not json', '[]', '"text"', '{}', JSON.stringify({ forbidden: [] }), JSON.stringify({ unlicensed: null }), JSON.stringify({ unlicensed: 'left-pad' }), JSON.stringify({ unlicensed: ['left-pad'] })])('stops with an error when the action\'s output is not what it expects (%j)', (invalid) => {
    expect(run(invalid).status).toBe(2);
  });

  it('prints nothing that could be read as a second workflow command', () => {
    const { out } = run(output([change({ manifest: 'a\n::warning::x', name: 'p%0Aq' })]));
    expect(out.trim().split('\n')).toHaveLength(1);
    expect(out).not.toContain('%0A');
  });
});
