#!/usr/bin/env node
/**
 * Baseline license scan: every dependency currently in the tree, not only what one pull
 * request changes.
 *
 * Inputs (all optional except --policy; the workflow passes what it could gather):
 *   --sbom <file>        GitHub's dependency-graph SBOM (SPDX JSON) for the repository: every
 *                        package in every lockfile and manifest, for every platform.
 *   --node-modules <dir> the installed pnpm tree (`node_modules`): each package's own
 *                        package.json is read for its license.
 *   --prod-list <file>   `pnpm list -r --prod --depth Infinity --json`: the part of that tree
 *                        that ships to users as runtime dependencies.
 *   --installed <file>, --prod <file>
 *                        the same two things as `pnpm licenses list --json [--prod]` prints
 *                        them, where that command works (it fails for a dependency installed
 *                        from a URL).
 *   --image-sbom <file>  an SPDX JSON SBOM of a container image (syft), reported separately.
 *   --bundled <file>     components shipped inside the artifacts that no package manager
 *                        lists (vendored debug engines), maintained by hand.
 *   --policy <file>      .github/dependency-review-config.yml (the allow list).
 *   --out <dir>          where report.md and report.json go.
 *
 * Exit code 1 when a dependency that ships at runtime is outside the allow list and not
 * listed under allow-dependencies-licenses. Everything else is reported, not failed.
 */
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => (value.startsWith('--') ? [...pairs, [value.slice(2), all[index + 1]]] : pairs), []));
const readJson = (file) => (file && fs.existsSync(file) && fs.statSync(file).size > 0 ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);

// ---------- policy ----------
function listUnder(yaml, key) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `${key}:`);
  if (start < 0) return [];
  const out = [];
  for (const line of lines.slice(start + 1)) {
    const item = /^\s+-\s+(.+?)\s*(?:#.*)?$/.exec(line);
    if (item) out.push(item[1].replace(/^['"]|['"]$/g, ''));
    else if (line.trim() !== '' && !line.trim().startsWith('#')) break;
  }
  return out;
}
const policyText = fs.readFileSync(args.policy, 'utf8');
const ALLOW = new Set(listUnder(policyText, 'allow-licenses'));
const EXEMPT = listUnder(policyText, 'allow-dependencies-licenses');

// ---------- SPDX expressions ----------
const STRONG = /^(?:A?GPL|SSPL|OSL|EUPL|CC-BY-SA|Sleepycat|QPL|RPL)/i;
const WEAK = /^(?:LGPL|MPL|EPL|CDDL|CPL|Ms-RL|APSL|CECILL|IPL)/i;
const RESTRICTED = /(?:-NC|NonCommercial|BUSL|Commons-Clause|Elastic|PolyForm|UNLICENSED|Proprietary|JSON$)/i;
const UNKNOWN = /^(?:NOASSERTION|NONE|UNKNOWN|Custom.*|SEE LICEN[CS]E.*|LicenseRef-[0-9a-f]{32,}|)$/i;

/** Names Debian's copyright files and older metadata use for licenses that have an SPDX id. */
const ALIASES = new Map(Object.entries({
  expat: 'MIT', 'mit/x11': 'MIT', x11: 'MIT', 'public-domain': 'CC0-1.0', 'apache-2': 'Apache-2.0', 'apache-2.0': 'Apache-2.0',
  'bsd-2-clause': 'BSD-2-Clause', 'bsd-3-clause': 'BSD-3-Clause', isc: 'ISC', zlib: 'Zlib', 'python-2.0': 'Python-2.0', psf: 'PSF-2.0', 'psf-2': 'PSF-2.0',
}));
const canonical = (id) => {
  const bare = id.replace(/^LicenseRef-/, '');
  return ALIASES.get(bare.toLowerCase()) ?? (bare !== id && /^[A-Za-z0-9.+-]+$/.test(bare) && !/^[0-9a-f]{32,}$/.test(bare) ? bare : id);
};

/** Spellings older packages use in place of an SPDX id. */
const SPELLINGS = [[/^Apache(?:[ -]License)?,?[ -]?(?:Version[ -])?2(?:\.0)?$/i, 'Apache-2.0'], [/^MIT[ -]License$/i, 'MIT'], [/^BSD$/i, 'BSD-2-Clause'], [/^ISC[ -]License$/i, 'ISC']];
const respell = (expression) => SPELLINGS.find(([pattern]) => pattern.test(expression.trim()))?.[1] ?? expression;

function tokens(expression) {
  return respell(expression).replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').split(/\s+/).filter(Boolean);
}
/** Parse `A OR (B AND C WITH X)`; returns { ok, ids } where ids are the licenses that bind. */
function evaluate(expression) {
  const list = tokens(expression);
  let at = 0;
  const peek = () => list[at]?.toUpperCase();
  function factor() {
    if (list[at] === '(') {
      at++;
      const inner = or();
      if (list[at] === ')') at++;
      return inner;
    }
    let id = canonical(list[at++] ?? '');
    if (peek() === 'WITH') {
      const exception = list[at + 1] ?? '';
      at += 2;
      // An exception only adds permissions: the pair is acceptable when it is listed, or when
      // the license itself is.
      return { ok: ALLOW.has(`${id} WITH ${exception}`) || ALLOW.has(id), ids: [`${id} WITH ${exception}`] };
    }
    id = id.replace(/\+$/, '');
    return { ok: ALLOW.has(id), ids: [id] };
  }
  function and() {
    let left = factor();
    while (peek() === 'AND') {
      at++;
      const right = factor();
      left = { ok: left.ok && right.ok, ids: [...left.ids, ...right.ids] };
    }
    return left;
  }
  function or() {
    let left = and();
    while (peek() === 'OR') {
      at++;
      const right = and();
      // A choice: the side that is allowed is the one taken.
      left = left.ok ? left : right.ok ? right : { ok: false, ids: [...left.ids, ...right.ids] };
    }
    return left;
  }
  return or();
}
function classify(expression) {
  const text = (expression ?? '').trim();
  if (UNKNOWN.test(text)) return { kind: 'unknown', ok: false };
  const verdict = evaluate(text);
  if (verdict.ok) return { kind: 'permissive', ok: true };
  const bases = verdict.ids.map((id) => id.split(' WITH ')[0]);
  if (bases.some((id) => RESTRICTED.test(id))) return { kind: 'restricted', ok: false };
  if (bases.some((id) => STRONG.test(id))) return { kind: 'copyleft (strong)', ok: false };
  if (bases.some((id) => WEAK.test(id))) return { kind: 'copyleft (weak)', ok: false };
  return { kind: 'not on the allow list', ok: false };
}

// ---------- gather ----------
/** name@version -> { ecosystem, name, version, license, sources } */
const packages = new Map();
const add = (ecosystem, name, version, license, source) => {
  const key = `${ecosystem}:${name}@${version}`;
  const known = packages.get(key);
  if (!known) packages.set(key, { ecosystem, name, version, license: license || 'NOASSERTION', sources: [source] });
  else {
    known.sources.push(source);
    if (UNKNOWN.test(known.license) && license) known.license = license;
  }
};

const sbom = readJson(args.sbom)?.sbom ?? readJson(args.sbom);
let repositoryName;
if (sbom?.packages) {
  repositoryName = sbom.name;
  for (const entry of sbom.packages) {
    const purl = entry.externalRefs?.find((ref) => ref.referenceType === 'purl')?.referenceLocator ?? '';
    const ecosystem = /^pkg:([^/]+)\//.exec(purl)?.[1];
    if (!ecosystem || ecosystem === 'github') continue; // the repository itself
    const license = [entry.licenseConcluded, entry.licenseDeclared].find((value) => value && value !== 'NOASSERTION');
    add(ecosystem, entry.name.replace(/^[a-z]+:/, ''), entry.versionInfo ?? '', license, 'dependency graph');
  }
}
// The installed tree, read package by package: node_modules/.pnpm/<id>/node_modules/<name>.
const manifestLicense = (manifest) => {
  const value = manifest.license ?? manifest.licenses;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : item?.type)).filter(Boolean).join(' OR ');
  return value?.type;
};
const readManifest = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return undefined;
  }
};
let walked = 0;
const store = args['node-modules'] ? path.join(args['node-modules'], '.pnpm') : undefined;
if (store && fs.existsSync(store)) {
  for (const id of fs.readdirSync(store)) {
    const inner = path.join(store, id, 'node_modules');
    if (!fs.existsSync(inner)) continue;
    for (const entry of fs.readdirSync(inner)) {
      const dirs = entry.startsWith('@') ? fs.readdirSync(path.join(inner, entry)).map((name) => path.join(inner, entry, name)) : [path.join(inner, entry)];
      for (const dir of dirs) {
        // Only the package this store entry is for, not the links to its own dependencies.
        if (fs.lstatSync(dir).isSymbolicLink()) continue;
        const manifest = readManifest(dir);
        if (!manifest?.name || !manifest.version) continue;
        add('npm', manifest.name, manifest.version, manifestLicense(manifest), 'installed');
        walked++;
      }
    }
  }
}
const installed = readJson(args.installed)?.error ? undefined : readJson(args.installed);
for (const [license, entries] of Object.entries(installed ?? {})) {
  for (const entry of entries) for (const version of entry.versions ?? [entry.version]) add('npm', entry.name, version, license, 'installed');
}
const shipped = new Set();
for (const entries of Object.values(readJson(args.prod)?.error ? {} : readJson(args.prod) ?? {})) {
  for (const entry of entries) for (const version of entry.versions ?? [entry.version]) shipped.add(`npm:${entry.name}@${version}`);
}
// `pnpm list` gives each runtime dependency's directory; its package.json says what it is
// (a dependency installed from a URL has the URL where a version would be).
const visit = (node, seen) => {
  for (const child of Object.values(node.dependencies ?? {})) {
    if (!child?.path || seen.has(child.path)) continue;
    seen.add(child.path);
    const manifest = readManifest(child.path);
    if (manifest?.name && manifest.version && !manifest.private) {
      shipped.add(`npm:${manifest.name}@${manifest.version}`);
      add('npm', manifest.name, manifest.version, manifestLicense(manifest), 'installed');
    }
    visit(child, seen);
  }
};
for (const project of readJson(args['prod-list']) ?? []) visit(project, new Set());

// GitHub's graph has no license for some Python packages (a manifest entry without a pinned
// version, a package whose metadata it could not read). PyPI's own metadata is asked for those.
const CLASSIFIERS = [[/MIT License/, 'MIT'], [/BSD License/, 'BSD-3-Clause'], [/Apache Software License/, 'Apache-2.0'], [/Mozilla Public License 2\.0/, 'MPL-2.0'], [/ISC License/, 'ISC'], [/Python Software Foundation/, 'PSF-2.0']];
async function fromPyPI(name, version) {
  try {
    const response = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/${version ? `${encodeURIComponent(version)}/` : ''}json`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return undefined;
    const info = (await response.json()).info ?? {};
    if (info.license_expression) return info.license_expression;
    for (const classifier of info.classifiers ?? []) {
      const known = CLASSIFIERS.find(([pattern]) => pattern.test(classifier));
      if (known && classifier.startsWith('License ::')) return known[1];
    }
    return typeof info.license === 'string' && info.license.length > 0 && info.license.length <= 40 ? info.license : undefined;
  } catch {
    return undefined;
  }
}
if (args.online !== 'false') {
  for (const entry of packages.values()) {
    if (entry.ecosystem !== 'pypi' || !UNKNOWN.test(entry.license)) continue;
    const found = await fromPyPI(entry.name, /^[0-9][\w.]*$/.test(entry.version) ? entry.version : '');
    if (found) {
      entry.license = found;
      entry.sources.push('PyPI metadata');
    }
  }
}

// ---------- judge ----------
const rows = [...packages.entries()].map(([key, entry]) => {
  const verdict = classify(entry.license);
  const purlName = `pkg:${entry.ecosystem}/${entry.name}`;
  const exempt = EXEMPT.map((purl) => decodeURIComponent(purl)).some((purl) => purl === purlName || purl.startsWith(`${purlName}@`));
  return { ...entry, key, kind: verdict.kind, ok: verdict.ok || exempt, exempt, runtime: shipped.has(key) };
});
const SCOPE = { githubactions: 'build automation (GitHub Actions), not distributed' };
const flagged = rows.filter((row) => !row.ok && row.ecosystem !== 'githubactions');
const failing = flagged.filter((row) => row.runtime);

// ---------- report ----------
const count = (items, by) => [...items.reduce((map, item) => map.set(by(item), (map.get(by(item)) ?? 0) + 1), new Map()).entries()].sort((a, b) => b[1] - a[1]);
const table = (head, lines) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...lines.map((line) => `| ${line.join(' | ')} |`)].join('\n');
const out = [];
out.push(`# License scan: ${args.title ?? repositoryName ?? 'repository'}`, '');
const hasDependencies = rows.length > 0 || !args['image-sbom'];
if (hasDependencies) {
out.push(`Sources: ${[sbom?.packages ? "GitHub's dependency graph (every lockfile and manifest, every platform)" : null, installed || walked ? 'the installed pnpm tree' : null].filter(Boolean).join('; ') || 'none'}.`, '');
out.push('## How many, by ecosystem', '');
out.push(table(['Ecosystem', 'Packages', 'Note'], count(rows, (row) => row.ecosystem).map(([ecosystem, n]) => [ecosystem, String(n), ecosystem === 'npm' ? `${rows.filter((row) => row.runtime).length} of these ship to users as runtime dependencies` : SCOPE[ecosystem] ?? 'development, test or example code'])), '');
out.push(`Total: **${rows.length}** package versions.`, '');
out.push('## By license', '');
out.push(table(['License', 'Packages', 'Of which runtime', 'Verdict'], count(rows.filter((row) => row.ecosystem !== 'githubactions'), (row) => row.license).map(([license, n]) => [`\`${license}\``, String(n), String(rows.filter((row) => row.license === license && row.runtime).length), classify(license).kind])), '');
out.push('## Outside the allow list', '');
if (flagged.length === 0) out.push('None.', '');
else out.push(table(['Package', 'Ecosystem', 'License', 'Kind', 'Ships at runtime'], flagged.sort((a, b) => Number(b.runtime) - Number(a.runtime) || a.key.localeCompare(b.key)).map((row) => [`${row.name}@${row.version}`, row.ecosystem, `\`${row.license}\``, row.kind, row.runtime ? '**yes**' : 'no'])), '');
const exempted = rows.filter((row) => row.exempt);
if (exempted.length) out.push('Accepted by name in the policy file: ' + exempted.map((row) => `${row.name}@${row.version} (\`${row.license}\`)`).join(', ') + '.', '');
}

const bundled = readJson(args.bundled);
if (bundled?.components?.length) {
  out.push('## Shipped inside the artifacts, outside any package manager', '');
  out.push(table(['Component', 'License', 'Shipped in', 'Note'], bundled.components.map((item) => [item.name, item.license, item.shippedIn, item.note ?? ''])), '');
}

const image = readJson(args['image-sbom']);
let imageSummary;
if (image?.packages) {
  const licenseOf = (entry) => [entry.licenseConcluded, entry.licenseDeclared].find((value) => value && value !== 'NOASSERTION' && value !== 'NONE') ?? 'NOASSERTION';
  const typeOf = (entry) => /^pkg:([^/]+)\//.exec(entry.externalRefs?.find((ref) => ref.referenceType === 'purl')?.referenceLocator ?? '')?.[1] ?? 'other';
  const entries = image.packages.filter((entry) => entry.versionInfo !== undefined).map((entry) => ({ name: entry.name, version: entry.versionInfo, type: typeOf(entry), license: licenseOf(entry), kind: classify(licenseOf(entry)).kind }));
  imageSummary = { image: args['image-name'], total: entries.length, byType: count(entries, (entry) => entry.type), byKind: count(entries, (entry) => entry.kind) };
  out.push(`## Container image ${args['image-name'] ?? ''}`, '');
  out.push(`${entries.length} packages found in the image (operating system packages, language packages, binaries).`, '');
  out.push(table(['Package type', 'Packages'], imageSummary.byType.map(([type, n]) => [type, String(n)])), '');
  out.push(table(['Kind of license', 'Packages'], imageSummary.byKind.map(([kind, n]) => [kind, String(n)])), '');
  const notable = entries.filter((entry) => entry.kind.startsWith('copyleft') || entry.kind === 'restricted');
  out.push(`Copyleft or restricted (${notable.length}), mostly operating system packages of the base image:`, '');
  out.push(table(['License', 'Packages', 'Examples'], count(notable, (entry) => entry.license).slice(0, 40).map(([license, n]) => [`\`${license}\``, String(n), notable.filter((entry) => entry.license === license).slice(0, 4).map((entry) => entry.name).join(', ')])), '');
  fs.mkdirSync(args.out, { recursive: true });
  fs.writeFileSync(path.join(args.out, 'image-packages.json'), JSON.stringify(entries, null, 1));
}

if (hasDependencies) out.push('## Result', '');
if (hasDependencies) out.push(failing.length === 0 ? 'No runtime dependency is outside the allow list.' : `**${failing.length} runtime dependencies are outside the allow list** (see above).`, '');

fs.mkdirSync(args.out, { recursive: true });
fs.writeFileSync(path.join(args.out, 'report.md'), out.join('\n'));
fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify({ total: rows.length, runtime: rows.filter((row) => row.runtime).length, byEcosystem: count(rows, (row) => row.ecosystem), byLicense: count(rows, (row) => row.license), flagged, image: imageSummary }, null, 1));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.join('\n') + '\n');
console.log(out.join('\n'));
process.exit(failing.length === 0 ? 0 : 1);
