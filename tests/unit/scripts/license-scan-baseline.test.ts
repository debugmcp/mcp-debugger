/**
 * The baseline license scan (scripts/license-scan/baseline.mjs): everything in the tree is
 * listed, and the run fails only for a dependency that ships at runtime under a license the
 * policy file does not allow.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts', 'license-scan', 'baseline.mjs');
const POLICY = path.join(ROOT, '.github', 'dependency-review-config.yml');

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-scan-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const sbomPackage = (purl: string, name: string, version: string, license: string) => ({
  name, versionInfo: version, licenseConcluded: license, externalRefs: [{ referenceType: 'purl', referenceLocator: purl }],
});

function scan(input: { sbom?: object[]; installed?: Record<string, object[]>; prod?: Record<string, object[]>; policy?: string }) {
  const write = (name: string, value: unknown) => { const file = path.join(dir, name); fs.writeFileSync(file, JSON.stringify(value)); return file; };
  const args = [SCRIPT, '--policy', input.policy ?? POLICY, '--out', path.join(dir, 'out'), '--online', 'false'];
  if (input.sbom) args.push('--sbom', write('sbom.json', { sbom: { name: 'example', packages: input.sbom } }));
  if (input.installed) args.push('--installed', write('installed.json', input.installed));
  if (input.prod) args.push('--prod', write('prod.json', input.prod));
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'report.json'), 'utf8'));
  return { status: result.status, text: fs.readFileSync(path.join(dir, 'out', 'report.md'), 'utf8'), report };
}

describe('baseline license scan', () => {
  it('passes when everything is on the allow list, and counts each package version once', () => {
    const { status, report } = scan({
      sbom: [sbomPackage('pkg:npm/a@1.0.0', 'a', '1.0.0', 'MIT'), sbomPackage('pkg:npm/b@2.0.0', 'b', '2.0.0', 'ISC'), sbomPackage('pkg:pypi/c@3.0', 'c', '3.0', 'BSD-3-Clause')],
      installed: { MIT: [{ name: 'a', versions: ['1.0.0'] }] },
      prod: { MIT: [{ name: 'a', versions: ['1.0.0'] }] },
    });
    expect(status).toBe(0);
    expect(report.total).toBe(3);
    expect(report.runtime).toBe(1);
    expect(report.flagged).toEqual([]);
  });

  it('fails for a runtime dependency under a copyleft license', () => {
    const { status, text, report } = scan({
      installed: { 'GPL-3.0-only': [{ name: 'g', versions: ['1.0.0'] }] },
      prod: { 'GPL-3.0-only': [{ name: 'g', versions: ['1.0.0'] }] },
    });
    expect(status).toBe(1);
    expect(report.flagged).toHaveLength(1);
    expect(report.flagged[0]).toMatchObject({ name: 'g', kind: 'copyleft (strong)', runtime: true });
    expect(text).toContain('1 runtime dependencies are outside the allow list');
  });

  it('reports, without failing, a copyleft or unknown license on something that does not ship', () => {
    const { status, report } = scan({
      sbom: [sbomPackage('pkg:pypi/tool@1.0', 'tool', '1.0', 'MPL-2.0'), sbomPackage('pkg:npm/mystery@1.0.0', 'mystery', '1.0.0', 'NOASSERTION')],
      prod: {},
    });
    expect(status).toBe(0);
    expect(report.flagged.map((entry: { name: string; kind: string }) => [entry.name, entry.kind])).toEqual(
      expect.arrayContaining([['tool', 'copyleft (weak)'], ['mystery', 'unknown']])
    );
  });

  it('takes the allowed side of a choice, and requires every side of a conjunction', () => {
    const { report } = scan({
      sbom: [
        sbomPackage('pkg:npm/either@1.0.0', 'either', '1.0.0', 'Apache-2.0 OR (Apache-2.0 AND LGPL-3.0-only)'),
        sbomPackage('pkg:npm/both@1.0.0', 'both', '1.0.0', 'MIT AND GPL-2.0-only'),
        sbomPackage('pkg:cargo/llvm@1.0.0', 'llvm', '1.0.0', 'Apache-2.0 WITH LLVM-exception'),
      ],
    });
    expect(report.flagged.map((entry: { name: string }) => entry.name)).toEqual(['both']);
  });

  it('does not count the build automation or the repository itself as dependencies to judge', () => {
    const { report } = scan({
      sbom: [sbomPackage('pkg:githubactions/actions/checkout@7', 'actions/checkout', '7', 'NOASSERTION'), sbomPackage('pkg:github/example/example@main', 'example', 'main', 'MIT')],
    });
    expect(report.flagged).toEqual([]);
    expect(report.total).toBe(1);
  });

  // `pnpm licenses list` fails for a dependency installed from a URL, so the installed tree is
  // read directly: node_modules/.pnpm/<id>/node_modules/<name>/package.json.
  it('reads the installed tree itself, and what ships from the directories pnpm list names', () => {
    const store = path.join(dir, 'node_modules', '.pnpm');
    const place = (id: string, name: string, manifest: object): string => {
      const at = path.join(store, id, 'node_modules', name);
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(path.join(at, 'package.json'), JSON.stringify(manifest));
      return at;
    };
    const runtime = place('rt@1.0.0', 'rt', { name: 'rt', version: '1.0.0', license: 'Apache 2.0' });
    place('@scope+dev@2.0.0', path.join('@scope', 'dev'), { name: '@scope/dev', version: '2.0.0', license: 'MPL-2.0' });
    const nameless = place('url@x', 'nolicense', { name: 'nolicense', version: '0.1.0-abc.0' });
    const prodList = path.join(dir, 'prod-list.json');
    fs.writeFileSync(prodList, JSON.stringify([{ name: 'root', dependencies: { rt: { version: '1.0.0', path: runtime, dependencies: { nolicense: { version: 'https://example.invalid/x', path: nameless } } } } }]));
    const result = spawnSync(process.execPath, [SCRIPT, '--policy', POLICY, '--out', path.join(dir, 'out'), '--online', 'false', '--node-modules', path.join(dir, 'node_modules'), '--prod-list', prodList], { encoding: 'utf8', windowsHide: true, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'report.json'), 'utf8'));
    expect(report.total).toBe(3);
    expect(report.runtime).toBe(2);
    // "Apache 2.0" is an old spelling of Apache-2.0; no license at all is unknown, and it ships.
    expect(report.flagged.map((entry: { name: string; kind: string; runtime: boolean }) => [entry.name, entry.kind, entry.runtime]).sort()).toEqual([
      ['@scope/dev', 'copyleft (weak)', false],
      ['nolicense', 'unknown', true],
    ]);
    expect(result.status).toBe(1);
  });

  it('accepts a package the policy file names, also in its encoded spelling', () => {
    const encoded = path.join(dir, 'encoded.yml');
    fs.writeFileSync(encoded, 'allow-licenses:\n  - MIT\nallow-dependencies-licenses:\n  - pkg:npm/%40scope/g\n');
    expect(scan({ policy: encoded, installed: { 'GPL-3.0-only': [{ name: '@scope/g', versions: ['1.0.0'] }] }, prod: { 'GPL-3.0-only': [{ name: '@scope/g', versions: ['1.0.0'] }] } }).status).toBe(0);
  });

  it('accepts a package the policy file names', () => {
    const policy = path.join(dir, 'policy.yml');
    fs.writeFileSync(policy, 'allow-licenses:\n  - MIT\nallow-dependencies-licenses:\n  - pkg:npm/g\n');
    const { status } = scan({ policy, installed: { 'GPL-3.0-only': [{ name: 'g', versions: ['1.0.0'] }] }, prod: { 'GPL-3.0-only': [{ name: 'g', versions: ['1.0.0'] }] } });
    expect(status).toBe(0);
  });
});
