/**
 * The baseline license scan (scripts/license-scan/baseline.mjs): everything in the tree is
 * listed, and the run fails for a dependency that ships at runtime unless its license is
 * plainly on the allow list.
 *
 * The rule under test, for a runtime dependency: it passes when the policy file names it, or
 * when it has at least one license observation (the `license` string of every installed copy
 * of it; every conclusion GitHub has for it) and every observation it has is, as a whole
 * string, an entry of the allow list. Nothing is parsed on the way to a pass, and nothing
 * observed is replaced by something observed later.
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

const sbomPackage = (purl: string, name: string, version: string, concluded?: string, declared?: string) => ({
  name, versionInfo: version, licenseConcluded: concluded, licenseDeclared: declared, externalRefs: [{ referenceType: 'purl', referenceLocator: purl }],
});
/** GitHub's entry for an npm package. */
const github = (name: string, version: string, concluded?: string, declared?: string) => sbomPackage(`pkg:npm/${encodeURIComponent(name).replace(/%2F/g, '/')}@${version}`, name, version, concluded, declared);

interface Fixture {
  name: string;
  version: string;
  /** The package.json `license` field, as is. `undefined` leaves the field out. */
  license?: unknown;
  /** Other package.json fields. */
  manifest?: Record<string, unknown>;
  /** Listed by `pnpm list --prod`: under `dependencies`, or under `optionalDependencies`. */
  runtime?: boolean | 'optional';
  /** `false`: pnpm names a directory that is not there (an optional package of another platform). */
  installed?: boolean;
  /** The directory is there and its package.json is not JSON. */
  broken?: boolean;
}
const storeDir = (fixture: Fixture) => path.join(dir, 'node_modules', '.pnpm', `${fixture.name.replace('/', '+')}@${fixture.version}`, 'node_modules', ...fixture.name.split('/'));

interface Flagged { name: string; version: string; kind: string; runtime: boolean; why?: string }

function scan(input: { packages?: Fixture[]; sbom?: object[]; policy?: string; prodList?: unknown; policyText?: string; sbomFile?: unknown | false }) {
  const write = (name: string, value: unknown) => { const file = path.join(dir, name); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); return file; };
  for (const fixture of input.packages ?? []) {
    if (fixture.installed === false) continue;
    fs.mkdirSync(storeDir(fixture), { recursive: true });
    const manifest = { name: fixture.name, version: fixture.version, ...(fixture.license === undefined ? {} : { license: fixture.license }), ...fixture.manifest };
    fs.writeFileSync(path.join(storeDir(fixture), 'package.json'), fixture.broken ? '{ not json' : JSON.stringify(manifest));
  }
  fs.mkdirSync(path.join(dir, 'node_modules', '.pnpm'), { recursive: true });
  const listed = (kind: true | 'optional') => Object.fromEntries((input.packages ?? []).filter((fixture) => fixture.runtime === kind).map((fixture) => [fixture.name, { version: fixture.version, path: storeDir(fixture) }]));
  const prodList = input.prodList ?? [{ name: 'root', dependencies: listed(true), optionalDependencies: listed('optional') }];
  const policy = input.policyText === undefined ? input.policy ?? POLICY : write('policy.yml', input.policyText);
  const args = [SCRIPT, '--policy', policy, '--out', path.join(dir, 'out'), '--online', 'false', '--node-modules', path.join(dir, 'node_modules'), '--prod-list', write('prod-list.json', prodList)];
  // GitHub's data is part of every scan: with no entry for a package it has no conclusion for it.
  if (input.sbomFile !== false) args.push('--sbom', write('sbom.json', input.sbomFile ?? { sbom: { name: 'example', packages: input.sbom ?? [] } }));
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
  const reportFile = path.join(dir, 'out', 'report.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : undefined;
  return { status: result.status, stderr: result.stderr, text: report ? fs.readFileSync(path.join(dir, 'out', 'report.md'), 'utf8') : '', report: report as { total: number; runtime: number; flagged: Flagged[]; failing: Flagged[] } };
}
/** One runtime package with this `license` field. */
const runtimeDeclaring = (license: unknown, more: Partial<Fixture> = {}): Fixture => ({ name: 'two', version: '1.0.0', license, runtime: true, ...more });
const MIT_ONLY = 'allow-licenses:\n  - MIT\n';

describe('baseline license scan: what is counted', () => {
  it('passes when everything is on the allow list, and counts each package version once', () => {
    const { status, report } = scan({
      packages: [{ name: 'a', version: '1.0.0', license: 'MIT', runtime: true }, { name: 'b', version: '2.0.0', license: 'ISC' }],
      sbom: [github('a', '1.0.0', 'MIT'), github('b', '2.0.0', 'ISC'), sbomPackage('pkg:pypi/c@3.0', 'c', '3.0', 'BSD-3-Clause')],
    });
    expect(status).toBe(0);
    expect(report.total).toBe(3);
    expect(report.runtime).toBe(1);
    expect(report.flagged).toEqual([]);
  });

  it('does not count the build automation or the repository itself as dependencies to judge', () => {
    const { status, report } = scan({
      sbom: [
        sbomPackage('pkg:githubactions/actions/checkout@7.*.*', 'actions/checkout', '7.*.*', 'NOASSERTION'),
        sbomPackage('pkg:github/example/example@main', 'com.github.example/example', 'main', 'NOASSERTION'),
      ],
    });
    expect(status).toBe(0);
    expect(report.flagged).toEqual([]);
  });

  // pnpm lists optional runtime dependencies under their own key; they ship like the others.
  it('counts optional dependencies as runtime', () => {
    const { status, report } = scan({ packages: [{ name: '@s/g', version: '2.0.0', license: 'GPL-3.0-only', runtime: 'optional' }] });
    expect(report.runtime).toBe(1);
    expect(status).toBe(1);
  });

  it('reads name and version from the package itself when pnpm lists a URL where a version would be', () => {
    const fixture: Fixture = { name: 'ox', version: '0.9.3', license: 'GPL-3.0-only' };
    const { status, report } = scan({
      packages: [fixture],
      prodList: [{ name: 'root', dependencies: { ox: { version: 'https://pkg.example/ox@abc', path: storeDir(fixture) } } }],
    });
    expect(report.failing).toMatchObject([{ name: 'ox', version: '0.9.3' }]);
    expect(status).toBe(1);
  });

  it('counts a workspace project\'s dependencies, not the project itself', () => {
    const dep: Fixture = { name: 'dep', version: '1.0.0', license: 'MIT' };
    const own = path.join(dir, 'packages', 'own');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'package.json'), JSON.stringify({ name: '@ours/own', version: '0.1.0', license: 'GPL-3.0-only' }));
    const { status, report } = scan({
      packages: [dep],
      prodList: [{ name: 'root', dependencies: { '@ours/own': { version: 'link:packages/own', path: own, optionalDependencies: { dep: { version: '1.0.0', path: storeDir(dep) } } } } }],
    });
    expect(report.total).toBe(1);
    expect(report.runtime).toBe(1);
    expect(status).toBe(0);
  });

  it('keeps as runtime a dependency that calls itself private', () => {
    const { status } = scan({ packages: [runtimeDeclaring('GPL-3.0-only', { manifest: { private: true } })] });
    expect(status).toBe(1);
  });
});

describe('baseline license scan: what does not ship is reported, not failed', () => {
  it('reports a copyleft or unknown license on something that does not ship', () => {
    const { status, report } = scan({
      packages: [{ name: 'devtool', version: '1.0.0', license: 'GPL-3.0-only' }],
      sbom: [sbomPackage('pkg:pypi/tool@1.0', 'tool', '1.0', 'MPL-2.0'), github('mystery', '1.0.0', 'NOASSERTION')],
    });
    expect(status).toBe(0);
    expect(report.failing).toEqual([]);
    expect(report.flagged.map((entry) => [entry.name, entry.kind]).sort()).toEqual([['devtool', 'copyleft (strong)'], ['mystery', 'unknown'], ['tool', 'copyleft (weak)']]);
  });

  // For the report only, an expression is read: the allowed side of a choice, every side of a
  // conjunction. A wrong reading here mislabels a line; it cannot pass a runtime dependency.
  it('labels expressions on what does not ship', () => {
    const { report } = scan({
      sbom: [
        sbomPackage('pkg:cargo/either@1.0.0', 'either', '1.0.0', 'MIT OR Apache-2.0'),
        sbomPackage('pkg:cargo/both@1.0.0', 'both', '1.0.0', 'MIT AND GPL-2.0-only'),
      ],
    });
    expect(report.flagged.map((entry) => entry.name)).toEqual(['both']);
  });
});

describe('baseline license scan: the rule for a runtime dependency', () => {
  it.each(['MIT', 'ISC', 'Apache-2.0', 'BSD-3-Clause', '0BSD', ' MIT '])('passes one that declares %j', (license) => {
    expect(scan({ packages: [runtimeDeclaring(license)] }).status).toBe(0);
  });

  // Only the whole string counts. An expression, even one made of allowed licenses, goes to a
  // person, who accepts the package by name.
  it.each([
    'GPL-3.0-only',
    'MIT OR ISC',
    '(MIT)',
    'MIT AND Zlib',
    'MIT OR GPL-3.0-only',
    'MIT GPL-3.0-only',
    '(MIT) ) AND GPL-3.0-only',
    'MIT OR',
    'ISC OR MIT WITH (',
    'MIT OR ???',
    'MIT WITH Commons-Clause',
    'Apache-2.0 WITH LLVM-exception',
    'LicenseRef-MIT',
    'LicenseRef-X OR MIT',
    'MIT OR LicenseRef-X',
    'BSD',
    'MIT+',
    'mit',
    'Apache 2.0',
    'UNLICENSED',
    'NONE',
    'SEE LICENSE IN TERMS',
  ])('fails one that declares %j, whatever GitHub concluded', (license) => {
    expect(scan({ packages: [runtimeDeclaring(license)] }).status).toBe(1);
    expect(scan({ packages: [runtimeDeclaring(license)], sbom: [github('two', '1.0.0', 'MIT')] }).status).toBe(1);
  });

  // A license field that is there and is not a string is not "no declaration".
  it.each([[{ name: 'Proprietary' }], [{ type: 'MIT' }], [[{ type: 'MIT' }]], [['MIT']], [42], [true]])('fails one whose license field is %j, whatever GitHub concluded', (license) => {
    const { status, report } = scan({ packages: [runtimeDeclaring(license)], sbom: [github('two', '1.0.0', 'MIT')] });
    expect(status).toBe(1);
    expect(report.failing[0].why).toContain('not a string');
  });

  // "Declares nothing" means the field is not there. A field that is there and names no
  // license is a finding.
  it.each([[null], [''], ['   ']])('fails one whose license field is %j, whatever GitHub concluded', (license) => {
    expect(scan({ packages: [runtimeDeclaring(license)], sbom: [github('two', '1.0.0', 'MIT')] }).status).toBe(1);
  });

  it.each([
    [undefined, [{ type: 'MIT' }]],
    [undefined, null],
    ['MIT', [{ type: 'GPL-3.0-only' }]],
    ['MIT', [{ type: 'MIT' }]],
  ])('fails one with license %j and the old `licenses` field %j', (license, licenses) => {
    expect(scan({ packages: [runtimeDeclaring(license, { manifest: { licenses } })], sbom: [github('two', '1.0.0', 'MIT')] }).status).toBe(1);
  });

  // Declares nothing: GitHub's conclusion is the one observation there is.
  it.each([
    [undefined, 'ISC', 0],
    [undefined, 'GPL-3.0-only', 1],
    [undefined, 'MIT OR ISC', 1],
    [undefined, 'NOASSERTION', 1],
    [undefined, 'NONE', 1],
    [undefined, undefined, 1],
  ])('one that declares %j, with GitHub concluding %j, exits %i', (license, concluded, expected) => {
    const sbom = concluded === undefined ? [] : [github('two', '1.0.0', concluded)];
    expect(scan({ packages: [runtimeDeclaring(license)], sbom }).status).toBe(expected);
  });

  // Both observations have to be on the list: a disagreement is the finding.
  it.each([
    ['MIT', 'MIT', undefined, 0],
    ['MIT', 'NOASSERTION', undefined, 0],
    ['MIT', 'ISC', undefined, 0],
    ['MIT', 'GPL-3.0-only', undefined, 1],
    ['MIT', 'LicenseRef-X AND GPL-3.0-only', undefined, 1],
    ['MIT', 'GPL-3.0-only AND LicenseRef-X', undefined, 1],
    ['MIT', 'LicenseRef-Proprietary', undefined, 1],
    ['MIT', 'Apache-2.0 OR (Apache-2.0 AND LGPL-3.0-only)', undefined, 1],
    ['MIT', 'NONE', undefined, 1],
    ['MIT', 'MIT', 'GPL-3.0-only', 1],
    ['MIT', 'NOASSERTION', 'GPL-3.0-only', 1],
    ['GPL-3.0-only', 'MIT', undefined, 1],
  ])('one that declares %j, with GitHub concluding %j and reading %j as declared, exits %i', (license, concluded, declared, expected) => {
    const { status, report } = scan({ packages: [runtimeDeclaring(license)], sbom: [github('two', '1.0.0', concluded, declared)] });
    expect(status).toBe(expected);
    expect(report.failing).toHaveLength(expected);
  });

  // Nothing observed is replaced by something observed later.
  it.each([[['GPL-3.0-only', 'MIT']], [['MIT', 'GPL-3.0-only']]])('fails one for which GitHub has two records, concluding %j', (conclusions) => {
    const { status } = scan({ packages: [runtimeDeclaring('MIT')], sbom: conclusions.map((concluded) => github('two', '1.0.0', concluded)) });
    expect(status).toBe(1);
  });

  it.each([[['GPL-3.0-only', 'MIT']], [['MIT', 'GPL-3.0-only']]])('fails one installed twice, the copies declaring %j', (licenses) => {
    const copies = licenses.map((license, index) => path.join(dir, 'node_modules', '.pnpm', `copy-${index}`, 'node_modules', 'two'));
    copies.forEach((copy, index) => {
      fs.mkdirSync(copy, { recursive: true });
      fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify({ name: 'two', version: '1.0.0', license: licenses[index] }));
    });
    const both = scan({ prodList: [{ name: 'root', dependencies: { two: { version: '1.0.0', path: copies[0] } }, optionalDependencies: { alias: { version: '1.0.0', path: copies[1] } } }] });
    expect(both.report.runtime).toBe(1);
    expect(both.status).toBe(1);
    // Also when only one of the copies is the one that ships.
    expect(scan({ prodList: [{ name: 'root', dependencies: { two: { version: '1.0.0', path: copies[0] } } }] }).status).toBe(1);
    expect(scan({ prodList: [{ name: 'root', dependencies: { two: { version: '1.0.0', path: copies[1] } } }] }).status).toBe(1);
  });

  it('follows the dependencies of every occurrence of a directory in the list', () => {
    const x: Fixture = { name: 'x', version: '1.0.0', license: 'MIT' };
    const y: Fixture = { name: 'y', version: '1.0.0', license: 'GPL-3.0-only' };
    const { status, report } = scan({
      packages: [x, y],
      prodList: [{
        name: 'root',
        dependencies: { x: { version: '1.0.0', path: storeDir(x) } },
        optionalDependencies: { second: { version: '1.0.0', path: storeDir(x), optionalDependencies: { y: { version: '1.0.0', path: storeDir(y) } } } },
      }],
    });
    expect(report.runtime).toBe(2);
    expect(report.failing).toMatchObject([{ name: 'y' }]);
    expect(status).toBe(1);
  });

  // An optional package of another platform is listed by pnpm and is not on disk here.
  it('takes GitHub\'s conclusion for one that is not installed on this machine', () => {
    const absent = runtimeDeclaring('MIT', { installed: false, runtime: 'optional' });
    expect(scan({ packages: [absent], sbom: [github('two', '1.0.0', 'MIT')] }).status).toBe(0);
    expect(scan({ packages: [absent], sbom: [github('two', '1.0.0', 'GPL-3.0-only')] }).status).toBe(1);
  });

  it('fails one that is not installed on this machine and that GitHub does not know', () => {
    const { status, report } = scan({ packages: [runtimeDeclaring('MIT', { installed: false })] });
    expect(status).toBe(1);
    expect(report.failing).toMatchObject([{ name: 'two', version: '1.0.0', kind: 'unknown', runtime: true }]);
  });

  it('goes by another installed copy of the same version when the listed directory is not there', () => {
    const elsewhere = (license: string): Fixture => ({ name: 'two', version: '1.0.0', license });
    const listed = [{ name: 'root', optionalDependencies: { two: { version: '1.0.0', path: path.join(dir, 'node_modules', '.pnpm', 'not-there', 'node_modules', 'two') } } }];
    const permissive = scan({ packages: [elsewhere('MIT')], prodList: listed });
    expect(permissive.report.runtime).toBe(1);
    expect(permissive.status).toBe(0);
    expect(scan({ packages: [elsewhere('GPL-3.0-only')], prodList: listed }).status).toBe(1);
  });

  it('fails one whose package.json cannot be read, whatever GitHub concluded', () => {
    const { status, report } = scan({ packages: [runtimeDeclaring('MIT', { broken: true })], sbom: [github('two', '1.0.0', 'MIT')] });
    expect(status).toBe(1);
    expect(report.failing[0].why).toContain('could not be read');
  });

  // A package that carries other packages inside it ships them too, and this scan does not
  // read them: it goes to a person.
  it('fails one that has a package in a node_modules directory of its own', () => {
    const outer = runtimeDeclaring('MIT');
    const run = () => scan({ packages: [outer], sbom: [github('two', '1.0.0', 'MIT')] });
    expect(run().status).toBe(0);
    fs.mkdirSync(path.join(storeDir(outer), 'node_modules', '.bin'), { recursive: true });
    expect(run().status).toBe(0);
    fs.mkdirSync(path.join(storeDir(outer), 'node_modules', 'inner'), { recursive: true });
    fs.writeFileSync(path.join(storeDir(outer), 'node_modules', 'inner', 'package.json'), JSON.stringify({ name: 'inner', version: '1.0.0', license: 'GPL-3.0-only' }));
    const nested = run();
    expect(nested.status).toBe(1);
    expect(nested.report.failing[0].why).toContain('inside it');
  });

  it.each([['bundledDependencies', ['inner']], ['bundleDependencies', ['inner']], ['bundledDependencies', true]])('fails one that lists %s %j', (key, value) => {
    expect(scan({ packages: [runtimeDeclaring('MIT', { manifest: { [key]: value } })] }).status).toBe(1);
  });

  it.each([['bundledDependencies', []], ['bundleDependencies', false]])('passes one that lists %s %j', (key, value) => {
    expect(scan({ packages: [runtimeDeclaring('MIT', { manifest: { [key]: value } })] }).status).toBe(0);
  });

  // The report is read by people: each line has to say what was found, not something near it.
  it('names the kind of failure when it is not the license string', () => {
    const kindOf = (fixture: Fixture) => scan({ packages: [fixture], sbom: [github('two', '1.0.0', 'MIT')] }).report.failing[0].kind;
    expect(kindOf(runtimeDeclaring('MIT', { manifest: { bundledDependencies: ['inner'] } }))).toBe('carries other packages');
    expect(kindOf(runtimeDeclaring({ type: 'MIT' }))).toBe('unreadable');
    expect(kindOf(runtimeDeclaring('MIT', { broken: true }))).toBe('unreadable');
    expect(kindOf(runtimeDeclaring('MIT OR ISC'))).toBe('an expression or spelling that is not an allow-list entry');
  });

  it('shows every license observed for a package, and does not count a disagreement under the permissive one', () => {
    const { report, text } = scan({ packages: [runtimeDeclaring('MIT'), { name: 'plain', version: '1.0.0', license: 'MIT', runtime: true }], sbom: [github('two', '1.0.0', 'MIT AND LGPL-3.0-only'), github('plain', '1.0.0', 'MIT')] });
    expect(report.failing).toMatchObject([{ name: 'two', kind: 'copyleft (weak)' }]);
    expect((report.failing[0] as unknown as { license: string }).license).toBe('MIT / MIT AND LGPL-3.0-only');
    expect((report as unknown as { byLicense: [string, number][] }).byLicense).toEqual(expect.arrayContaining([['MIT', 1], ['MIT / MIT AND LGPL-3.0-only', 1]]));
    expect(text).toContain('| `MIT` | 1 | 1 | permissive |');
  });

  it('labels what does not ship by the licenses observed, also when the strict rule would send it to a person', () => {
    const { report } = scan({ packages: [{ name: 'devtool', version: '1.0.0', license: 'MIT', manifest: { licenses: [{ type: 'MIT' }] } }] });
    expect(report.flagged).toEqual([]);
  });

  it('does not call what it only reports development code', () => {
    const { text } = scan({ sbom: [sbomPackage('pkg:pypi/click@8.1', 'click', '8.1', 'BSD-3-Clause')] });
    expect(text).toContain('| pypi | 1 | reported, not judged by the rule for runtime dependencies |');
  });

  it('says in the report which dependency failed and why', () => {
    const { text, report } = scan({ packages: [runtimeDeclaring('MIT')], sbom: [github('two', '1.0.0', 'GPL-3.0-only')] });
    expect(report.failing).toMatchObject([{ name: 'two', version: '1.0.0', kind: 'copyleft (strong)', runtime: true }]);
    expect(report.failing[0].why).toContain('GPL-3.0-only');
    expect(text).toContain('1 runtime dependencies fail the rule');
  });
});

describe('baseline license scan: the policy file', () => {
  it('accepts by name only the version the policy file names', () => {
    const policyText = `${MIT_ONLY}allow-dependencies-licenses:\n  - pkg:npm/%40s/g@1.0.0\n`;
    const gpl = (version: string): Fixture => ({ name: '@s/g', version, license: 'GPL-3.0-only', runtime: true });
    expect(scan({ policyText, packages: [gpl('1.0.0')] }).status).toBe(0);
    expect(scan({ policyText, packages: [gpl('2.0.0')] }).status).toBe(1);
    expect(scan({ policyText, packages: [gpl('1.0.00')] }).status).toBe(1);
  });

  it.each(['pkg:npm/%40s/g', 'pkg:npm/@s/g'])('accepts every version of a package named without one (%s)', (purl) => {
    const policyText = `${MIT_ONLY}allow-dependencies-licenses:\n  - ${purl}\n`;
    const { status, text } = scan({ policyText, packages: [{ name: '@s/g', version: '2.0.0', license: 'GPL-3.0-only', runtime: true }] });
    expect(status).toBe(0);
    expect(text).toContain('Accepted by name in the policy file: @s/g@2.0.0');
  });

  it('does not accept another package whose name starts the same', () => {
    const policyText = `${MIT_ONLY}allow-dependencies-licenses:\n  - pkg:npm/g\n`;
    expect(scan({ policyText, packages: [{ name: 'g-plus', version: '1.0.0', license: 'GPL-3.0-only', runtime: true }] }).status).toBe(1);
  });

  it('accepts by name a package whose license cannot be read at all', () => {
    const policyText = `${MIT_ONLY}allow-dependencies-licenses:\n  - pkg:npm/two@1.0.0\n`;
    expect(scan({ policyText, packages: [runtimeDeclaring({ type: 'MIT' })] }).status).toBe(0);
  });

  it('stops with an error when the policy file gives no allow list it can read', () => {
    const { status, stderr } = scan({ policyText: 'allow-licenses: [MIT, ISC]\n', packages: [runtimeDeclaring('MIT')] });
    expect(status).toBe(2);
    expect(stderr).toContain('No allow-licenses list could be read');
  });

  // A comment needs a space before its `#`; a package URL with a `#subpath` or `?qualifier` is
  // not a form this scan accepts by name.
  it.each(['pkg:npm/two#docs', 'pkg:npm/two?arch=x64', 'npm/two', 'pkg:npm/', 'pkg:npm/two@'])('stops with an error for the by-name entry %j', (purl) => {
    const { status, stderr } = scan({ policyText: `${MIT_ONLY}allow-dependencies-licenses:\n  - ${purl}\n`, packages: [runtimeDeclaring('GPL-3.0-only')] });
    expect(status).toBe(2);
    expect(stderr).toContain('allow-dependencies-licenses');
  });

  // The reader knows one form of list: `- token` lines. Anything else in a list it reads stops
  // the scan, so that it never reads less, or more, than the file says.
  it.each([
    ['an entry continued on the next line', 'allow-licenses:\n  - MIT\n    OR GPL-3.0-only\n'],
    ['a quoted entry', "allow-licenses:\n  - 'MIT'\n"],
    ['an unterminated quote', "allow-licenses:\n  - MIT\nallow-dependencies-licenses:\n  - 'pkg:npm/two\n"],
    ['an entry with a space in it', 'allow-licenses:\n  - MIT OR ISC\n'],
    ['a nested list', 'allow-licenses:\n  - MIT\n  -\n    - ISC\n'],
    ['the key twice', 'allow-licenses:\n  - MIT\nallow-licenses:\n  - ISC\n'],
  ])('stops with an error for a policy file with %s', (_what, policyText) => {
    const { status, stderr } = scan({ policyText, packages: [runtimeDeclaring('MIT')] });
    expect(status).toBe(2);
    expect(stderr).toContain('policy');
  });

  it('stops with an error when there is no policy file', () => {
    expect(scan({ policy: path.join(dir, 'absent.yml'), packages: [runtimeDeclaring('MIT')] }).status).toBe(2);
  });

  it('reads a by-name entry that has a comment after it', () => {
    const policyText = `${MIT_ONLY}allow-dependencies-licenses:\n  - pkg:npm/two@1.0.0  # accepted, see above\n`;
    expect(scan({ policyText, packages: [runtimeDeclaring('GPL-3.0-only')] }).status).toBe(0);
  });
});

describe('baseline license scan: a scan that cannot be done is not a clean scan', () => {
  it.each([
    ['a dependency that is a string', [{ name: 'root', dependencies: { two: '1.0.0' } }]],
    ['a dependency that is null', [{ name: 'root', dependencies: { two: null } }]],
    ['a dependency without a path', [{ name: 'root', dependencies: { two: { version: '1.0.0' } } }]],
    ['a dependency with a blank path', [{ name: 'root', dependencies: { two: { version: '1.0.0', path: '   ' } } }]],
    ['a dependency with a relative path', [{ name: 'root', dependencies: { two: { version: '1.0.0', path: 'two' } } }]],
    ['a nested dependency without a path', [{ name: 'root', dependencies: { one: { version: '1.0.0', path: '/x/node_modules/one', dependencies: { two: { version: '1.0.0' } } } } }]],
    ['dependencies that are a list', [{ name: 'root', dependencies: [{ version: '1.0.0', path: '/x/node_modules/two' }] }]],
    ['optionalDependencies that are a string', [{ name: 'root', optionalDependencies: 'two' }]],
    ['a project that is a string', ['root']],
    ['an object, not a list', { name: 'root' }],
  ])('stops with an error for a list of what ships with %s', (_what, prodList) => {
    const { status, stderr } = scan({ packages: [runtimeDeclaring('GPL-3.0-only')], prodList });
    expect(status).toBe(2);
    expect(stderr).toContain('--prod-list');
  });

  it.each([
    ['no file', false],
    ['no package list', { sbom: { name: 'example' } }],
    ['a package list that is not a list', { sbom: { packages: {} } }],
    ['a package that is not an object', { sbom: { packages: ['two'] } }],
    ['package references that are not a list', { sbom: { packages: [{ name: 'two', versionInfo: '1.0.0', licenseConcluded: 'GPL-3.0-only', externalRefs: { referenceType: 'purl', referenceLocator: 'pkg:npm/two@1.0.0' } }] } }],
    ['a conclusion that is not a string', { sbom: { packages: [{ name: 'two', versionInfo: '1.0.0', licenseConcluded: { id: 'MIT' }, externalRefs: [{ referenceType: 'purl', referenceLocator: 'pkg:npm/two@1.0.0' }] }] } }],
    ['a declared license that is not a string', { sbom: { packages: [{ name: 'two', versionInfo: '1.0.0', licenseDeclared: ['GPL-3.0-only'], externalRefs: [{ referenceType: 'purl', referenceLocator: 'pkg:npm/two@1.0.0' }] }] } }],
  ])('stops with an error when GitHub\'s data has %s', (_what, sbomFile) => {
    const { status, stderr } = scan({ packages: [runtimeDeclaring('MIT')], sbomFile });
    expect(status).toBe(2);
    expect(stderr).toContain('--sbom');
  });

  it('stops with an error when nothing is installed', () => {
    fs.writeFileSync(path.join(dir, 'sbom.json'), JSON.stringify({ sbom: { packages: [] } }));
    fs.writeFileSync(path.join(dir, 'prod-list.json'), '[]');
    const result = spawnSync(process.execPath, [SCRIPT, '--policy', POLICY, '--out', path.join(dir, 'out'), '--online', 'false', '--sbom', path.join(dir, 'sbom.json'), '--node-modules', path.join(dir, 'node_modules'), '--prod-list', path.join(dir, 'prod-list.json')], { encoding: 'utf8', windowsHide: true });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--node-modules');
  });

  it('stops with an error when it is given no list of what ships', () => {
    fs.writeFileSync(path.join(dir, 'sbom.json'), JSON.stringify({ sbom: { packages: [] } }));
    fs.mkdirSync(path.join(dir, 'node_modules', '.pnpm'), { recursive: true });
    const result = spawnSync(process.execPath, [SCRIPT, '--policy', POLICY, '--out', path.join(dir, 'out'), '--online', 'false', '--sbom', path.join(dir, 'sbom.json'), '--node-modules', path.join(dir, 'node_modules'), '--prod-list', path.join(dir, 'absent.json')], { encoding: 'utf8', windowsHide: true });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--prod-list');
  });
});
