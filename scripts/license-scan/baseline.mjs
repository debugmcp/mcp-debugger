#!/usr/bin/env node
/**
 * Baseline license scan: every dependency currently in the tree, not only what one pull
 * request changes.
 *
 * Inputs (the workflow passes what it could gather):
 *   --policy <file>      .github/dependency-review-config.yml: the allow list, and the
 *                        packages accepted by name. Required.
 *   --node-modules <dir> the installed pnpm tree (`node_modules`): each package's own
 *                        package.json is read for its license.
 *   --prod-list <file>   `pnpm list -r --prod --depth Infinity --json`: the part of that tree
 *                        that ships to users as runtime dependencies. Required with
 *                        --node-modules.
 *   --sbom <file>        GitHub's dependency-graph SBOM (SPDX JSON) for the repository: every
 *                        package in every lockfile and manifest, for every platform, with the
 *                        license GitHub concluded for each.
 *   --image-sbom <file>  an SPDX JSON SBOM of a container image (syft), reported separately.
 *   --bundled <file>     components shipped inside the artifacts that no package manager
 *                        lists (vendored debug engines), maintained by hand.
 *   --out <dir>          where report.md and report.json go.
 *
 * THE RULE, for a dependency that ships at runtime. It passes when
 *   - the policy file names it under allow-dependencies-licenses (a person accepted it), or
 *   - it has at least one license observation, and every observation it has is, as a whole
 *     string, an entry of allow-licenses. The observations are the `license` string of its
 *     installed package.json, and what GitHub concluded and read for it (NOASSERTION is no
 *     observation).
 * Anything else fails: an expression (also one made of allowed licenses), another spelling,
 * a license field that is not a string, a package.json that cannot be read, two sources that
 * disagree, no license known. Nothing is parsed on the way to a pass.
 *
 * Everything that does not ship is reported, not failed. For those lines only, expressions
 * are read (`A OR B`), to say what kind of license each is.
 *
 * Exit code: 0 clean, 1 a runtime dependency fails the rule, 2 the scan could not be done.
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
if (ALLOW.size === 0) {
  // The reader takes one `- item` per line under the key. A list it cannot read must not turn
  // into "nothing is allowed" or, worse, be mistaken for a clean result.
  console.error(`No allow-licenses list could be read from ${args.policy} (one "- <SPDX id>" per line under "allow-licenses:").`);
  process.exit(2);
}
/** `pkg:npm/%40scope/name@1.2.3` -> { ecosystem, name, version }; without `@version` it covers every version. */
const EXEMPT = listUnder(policyText, 'allow-dependencies-licenses').map((purl) => {
  const match = /^pkg:([^/]+)\/(@?[^@]+?)(?:@([^@/]+))?$/.exec(decodeURIComponent(purl));
  return match ? { ecosystem: match[1], name: match[2], version: match[3] } : undefined;
}).filter(Boolean);
/** An exception that only adds permissions to the license it is attached to. Any other needs its own allow-list entry. */
const ADDITIVE_EXCEPTIONS = new Set(['LLVM-exception']);

// ---------- labels for the report (never the pass decision of a runtime dependency) ----------
const STRONG = /^(?:A?GPL|SSPL|OSL|EUPL|CC-BY-SA|Sleepycat|QPL|RPL)/i;
const WEAK = /^(?:LGPL|MPL|EPL|CDDL|CPL|Ms-RL|APSL|CECILL|IPL)/i;
const RESTRICTED = /(?:-NC|NonCommercial|BUSL|Commons-Clause|Elastic|PolyForm|UNLICENSED|Proprietary|JSON$)/i;
// The whole value says "not known". A custom reference (`LicenseRef-...`) is judged as one
// identifier inside its expression, never as the whole of it.
const UNKNOWN = /^(?:NOASSERTION|NONE|UNKNOWN|Custom.*|SEE LICEN[CS]E.*|)$/i;

/** Names Debian's copyright files use for licenses that have an SPDX id. Used for the image report only. */
const DEBIAN_NAMES = new Map(Object.entries({
  expat: 'MIT', 'mit/x11': 'MIT', x11: 'MIT', 'mit-x11': 'MIT', 'public-domain': 'CC0-1.0', 'apache-2': 'Apache-2.0', 'apache-2.0': 'Apache-2.0',
  'bsd-2-clause': 'BSD-2-Clause', 'bsd-3-clause': 'BSD-3-Clause', isc: 'ISC', zlib: 'Zlib', 'python-2.0': 'Python-2.0', psf: 'PSF-2.0', 'psf-2': 'PSF-2.0',
}));
/** Spellings older packages use in place of an SPDX id, where the license meant is not in doubt. */
const SPELLINGS = [[/^Apache(?:[ -]License)?,?[ -]?(?:Version[ -])?2(?:\.0)?$/i, 'Apache-2.0'], [/^MIT[ -]License$/i, 'MIT'], [/^ISC[ -]License$/i, 'ISC']];
const respell = (expression) => SPELLINGS.find(([pattern]) => pattern.test(expression.trim()))?.[1] ?? expression;

/** A license or exception identifier: letters, digits, `.`, `-`, `+`; not an operator. */
const isIdentifier = (token) => token !== undefined && /^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(token) && !['AND', 'OR', 'WITH'].includes(token.toUpperCase());

function tokens(expression) {
  return respell(expression).replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').split(/\s+/).filter(Boolean);
}
/**
 * Parse an SPDX expression such as `A OR (B AND C WITH X)`; returns { ok, ids } where ids are
 * the licenses that bind. Anything that is not a complete, well-formed expression is not ok:
 * a leftover token, a missing operand, an unbalanced parenthesis. `lenient` (the image report)
 * also reads Debian's names and `LicenseRef-<name>`.
 */
function evaluate(expression, lenient = false) {
  const list = tokens(expression);
  let at = 0;
  let wellFormed = list.length > 0;
  const peek = () => list[at]?.toUpperCase();
  const name = (id) => {
    if (!lenient) return id;
    const bare = id.replace(/^LicenseRef-/, '');
    return DEBIAN_NAMES.get(bare.toLowerCase()) ?? (bare !== id && /^[A-Za-z0-9.+-]+$/.test(bare) && !/^[0-9a-f]{32,}$/.test(bare) ? bare : id);
  };
  function factor() {
    if (list[at] === '(') {
      at++;
      const inner = or();
      if (list[at] === ')') at++;
      else wellFormed = false;
      return inner;
    }
    const token = list[at];
    if (!isIdentifier(token)) {
      wellFormed = false;
      if (token !== undefined && token !== ')') at++;
      return { ok: false, ids: token === undefined ? [] : [token] };
    }
    at++;
    const id = name(token);
    if (peek() === 'WITH') {
      const exception = list[at + 1];
      at += 2;
      if (!isIdentifier(exception)) wellFormed = false;
      return { ok: ALLOW.has(`${id} WITH ${exception}`) || (ALLOW.has(id) && ADDITIVE_EXCEPTIONS.has(exception)), ids: [`${id} WITH ${exception}`] };
    }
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
  const result = or();
  // Not well formed anywhere means not ok, whichever side of a choice was the broken one.
  if (at < list.length) wellFormed = false;
  return wellFormed ? result : { ok: false, ids: result.ids, malformed: true };
}
function classify(expression, lenient = false) {
  const text = (expression ?? '').trim();
  // A name that says "restricted" is restricted, also when it is not an SPDX id
  // (`UNLICENSED`, `LicenseRef-Proprietary`): that is read before "unknown".
  if (RESTRICTED.test(text) && !evaluate(text, lenient).ok) return { kind: 'restricted', ok: false };
  if (UNKNOWN.test(text)) return { kind: 'unknown', ok: false };
  const verdict = evaluate(text, lenient);
  if (verdict.ok) return { kind: 'permissive', ok: true };
  const bases = verdict.ids.map((id) => id.split(' WITH ')[0]);
  if (bases.some((id) => RESTRICTED.test(id))) return { kind: 'restricted', ok: false };
  if (bases.some((id) => STRONG.test(id))) return { kind: 'copyleft (strong)', ok: false };
  if (bases.some((id) => WEAK.test(id))) return { kind: 'copyleft (weak)', ok: false };
  if (verdict.malformed) return { kind: 'not a readable license expression', ok: false };
  // A custom reference names terms this scan has not read.
  if (bases.some((id) => /^LicenseRef-/i.test(id))) return { kind: 'unknown', ok: false };
  return { kind: 'not on the allow list', ok: false };
}

// ---------- gather ----------
/**
 * name@version -> { ecosystem, name, version, declared, concluded, githubDeclared, sources }.
 * `declared` is what the installed package.json says, kept as one of three states, because
 * "says nothing" and "says something that cannot be read" are different findings:
 *   undefined                       not installed on this machine
 *   { state: 'none' }               installed, no license field
 *   { state: 'string', value }      installed, the license string
 *   { state: 'unreadable', why }    installed, and the field or the file cannot be read
 */
const packages = new Map();
const record = (ecosystem, name, version, source) => {
  const key = `${ecosystem}:${name}@${version}`;
  if (!packages.has(key)) packages.set(key, { ecosystem, name, version, key, sources: [] });
  const entry = packages.get(key);
  if (source && !entry.sources.includes(source)) entry.sources.push(source);
  return entry;
};
const readManifest = (dir) => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : undefined;
  } catch {
    return undefined;
  }
};
const declaredBy = (manifest) => {
  if (manifest === undefined) return { state: 'unreadable', why: 'its package.json could not be read' };
  const value = manifest.license;
  if (typeof value === 'string') return value.trim() === '' ? { state: 'none' } : { state: 'string', value: value.trim() };
  if (value !== undefined && value !== null) return { state: 'unreadable', why: 'the license field of its package.json is not a string' };
  if (manifest.licenses !== undefined && manifest.licenses !== null) return { state: 'unreadable', why: 'its package.json has the old `licenses` field, which is not a string' };
  return { state: 'none' };
};

const sbom = readJson(args.sbom)?.sbom ?? readJson(args.sbom);
let repositoryName;
if (sbom?.packages) {
  repositoryName = sbom.name;
  for (const entry of sbom.packages) {
    const purl = entry.externalRefs?.find((ref) => ref.referenceType === 'purl')?.referenceLocator ?? '';
    const ecosystem = /^pkg:([^/]+)\//.exec(purl)?.[1];
    if (!ecosystem || ecosystem === 'github') continue; // the repository itself
    const known = record(ecosystem, entry.name.replace(/^[a-z]+:/, ''), entry.versionInfo ?? '', 'dependency graph');
    known.concluded = entry.licenseConcluded;
    known.githubDeclared = entry.licenseDeclared;
  }
}

// The installed tree, read package by package: node_modules/.pnpm/<id>/node_modules/<name>.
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
        // One that cannot be named is met again below, by its directory, if it ships.
        if (typeof manifest?.name !== 'string' || typeof manifest.version !== 'string') continue;
        record('npm', manifest.name, manifest.version, 'installed').declared = declaredBy(manifest);
        walked++;
      }
    }
  }
}

// What ships at runtime: `pnpm list -r --prod --depth Infinity --json` gives each runtime
// dependency's directory, under `dependencies` and under `optionalDependencies` (optional ones
// ship too: the platform packages). The package.json in that directory says what it is; a
// dependency installed from a URL has the URL where a version would be. A package named here
// is a runtime dependency whatever else is known about it. A workspace project (a directory
// outside node_modules) is this repository's own code: its dependencies are followed, it is
// not itself counted.
const shipped = new Set();
const isWorkspaceProject = (dir) => !dir.split(/[\\/]/).includes('node_modules');
const visit = (node, seen) => {
  for (const [alias, child] of [...Object.entries(node.dependencies ?? {}), ...Object.entries(node.optionalDependencies ?? {})]) {
    if (!child || typeof child !== 'object') continue;
    const dir = typeof child.path === 'string' ? child.path : undefined;
    if (dir !== undefined && seen.has(dir)) continue;
    if (dir !== undefined) seen.add(dir);
    if (dir === undefined || !isWorkspaceProject(dir)) {
      const installed = dir !== undefined && fs.existsSync(dir);
      const manifest = installed ? readManifest(dir) : undefined;
      const named = typeof manifest?.name === 'string' && typeof manifest.version === 'string';
      const entry = record('npm', named ? manifest.name : child.from ?? alias, named ? manifest.version : String(child.version ?? ''), installed ? 'installed' : undefined);
      if (installed) entry.declared = declaredBy(named ? manifest : undefined);
      shipped.add(entry.key);
    }
    visit(child, seen);
  }
};
if (args['node-modules'] || args['prod-list']) {
  let projects;
  try {
    projects = JSON.parse(fs.readFileSync(args['prod-list'], 'utf8'));
  } catch {
    projects = undefined;
  }
  if (!Array.isArray(projects)) {
    // Without the list nothing would count as runtime, and the result would read as clean.
    console.error(`The list of what ships could not be read from --prod-list ${args['prod-list']} (the JSON array that "pnpm list -r --prod --depth Infinity --json" prints).`);
    process.exit(2);
  }
  for (const project of projects) visit(project, new Set());
}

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
    if (entry.ecosystem !== 'pypi' || !UNKNOWN.test(entry.concluded ?? '')) continue;
    const found = await fromPyPI(entry.name, /^[0-9][\w.]*$/.test(entry.version) ? entry.version : '');
    if (found) {
      entry.concluded = found;
      entry.sources.push('PyPI metadata');
    }
  }
}

// ---------- judge ----------
const observed = (value) => typeof value === 'string' && value.trim() !== '' && value.trim() !== 'NOASSERTION';
/** Every license observation there is for a package: [where it comes from, the whole string]. */
const observationsOf = (entry) => [
  entry.declared?.state === 'string' ? ['its package.json', entry.declared.value] : undefined,
  observed(entry.concluded) ? ['GitHub concluded', entry.concluded.trim()] : undefined,
  observed(entry.githubDeclared) ? ['GitHub read its declaration as', entry.githubDeclared.trim()] : undefined,
].filter(Boolean);
/** THE RULE (see the top of this file). No parsing: a string is on the allow list or it is not. */
function passesTheRule(entry) {
  if (entry.declared?.state === 'unreadable') return { ok: false, why: entry.declared.why };
  const observations = observationsOf(entry);
  if (observations.length === 0) return { ok: false, why: entry.declared === undefined ? 'it is not installed on this machine and GitHub knows no license for it' : 'it declares no license and GitHub knows none for it' };
  const off = observations.filter(([, value]) => !ALLOW.has(value));
  return off.length === 0 ? { ok: true } : { ok: false, why: off.map(([source, value]) => `${source} \`${value}\``).join('; '), off: off.map(([, value]) => value) };
}
/** For the report: what kind of license the observations name, expressions read. */
function label(entry) {
  if (entry.declared?.state === 'unreadable') return { kind: 'unknown', ok: false };
  const verdicts = observationsOf(entry).map(([, value]) => classify(value));
  if (verdicts.length === 0) return { kind: 'unknown', ok: false };
  return verdicts.find((verdict) => !verdict.ok) ?? verdicts[0];
}
const rows = [...packages.values()].map((entry) => {
  const runtime = shipped.has(entry.key);
  const exempt = EXEMPT.some((item) => item.ecosystem === entry.ecosystem && item.name === entry.name && (item.version === undefined || item.version === entry.version));
  const rule = passesTheRule(entry);
  const read = label(entry);
  const license = entry.declared?.state === 'string' ? entry.declared.value : entry.declared?.state === 'unreadable' ? '(unreadable)' : observationsOf(entry)[0]?.[1] ?? 'NOASSERTION';
  // What ships goes by the rule. What does not ship goes by the reading, for the report.
  const ok = exempt || (runtime ? rule.ok : read.ok);
  const kind = ok && !exempt ? 'permissive' : runtime && !rule.ok && read.ok ? 'an expression or spelling that is not an allow-list entry' : read.kind;
  return { ecosystem: entry.ecosystem, name: entry.name, version: entry.version, key: entry.key, license, declared: entry.declared, githubConcluded: entry.concluded, githubDeclared: entry.githubDeclared, kind, ok, exempt, runtime, why: runtime && !rule.ok ? rule.why : undefined };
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
out.push(`Sources: ${[sbom?.packages ? "GitHub's dependency graph (every lockfile and manifest, every platform)" : null, walked ? 'the installed pnpm tree' : null].filter(Boolean).join('; ') || 'none'}.`, '');
out.push('## How many, by ecosystem', '');
out.push(table(['Ecosystem', 'Packages', 'Note'], count(rows, (row) => row.ecosystem).map(([ecosystem, n]) => [ecosystem, String(n), ecosystem === 'npm' ? `${rows.filter((row) => row.runtime).length} of these ship to users as runtime dependencies` : SCOPE[ecosystem] ?? 'development, test or example code'])), '');
out.push(`Total: **${rows.length}** package versions.`, '');
out.push('## By license', '');
out.push(table(['License', 'Packages', 'Of which runtime', 'Verdict'], count(rows.filter((row) => row.ecosystem !== 'githubactions'), (row) => row.license).map(([license, n]) => [`\`${license}\``, String(n), String(rows.filter((row) => row.license === license && row.runtime).length), [...new Set(rows.filter((row) => row.license === license && row.ecosystem !== 'githubactions').map((row) => (row.exempt ? 'accepted by name' : row.kind)))].join('; ')])), '');
out.push('## Outside the allow list', '');
if (flagged.length === 0) out.push('None.', '');
else out.push(table(['Package', 'Ecosystem', 'License', 'Kind', 'Ships at runtime'], flagged.sort((a, b) => Number(b.runtime) - Number(a.runtime) || a.key.localeCompare(b.key)).map((row) => [`${row.name}@${row.version}`, row.ecosystem, `\`${row.license}\``, row.kind, row.runtime ? `**yes**: ${row.why}` : 'no'])), '');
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
  const entries = image.packages.filter((entry) => entry.versionInfo !== undefined).map((entry) => ({ name: entry.name, version: entry.versionInfo, type: typeOf(entry), license: licenseOf(entry), kind: classify(licenseOf(entry), true).kind }));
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
if (hasDependencies) out.push(failing.length === 0 ? `No runtime dependency is outside the allow list (${rows.filter((row) => row.runtime).length} checked).` : `**${failing.length} runtime dependencies are outside the allow list** (see above). Each needs a person: replace it, or accept it by name under allow-dependencies-licenses in the policy file, with the reason.`, '');

fs.mkdirSync(args.out, { recursive: true });
fs.writeFileSync(path.join(args.out, 'report.md'), out.join('\n'));
fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify({ total: rows.length, runtime: rows.filter((row) => row.runtime).length, byEcosystem: count(rows, (row) => row.ecosystem), byLicense: count(rows, (row) => row.license), flagged, failing, runtimePackages: rows.filter((row) => row.runtime).map((row) => ({ name: row.name, version: row.version, declared: row.declared, githubConcluded: row.githubConcluded, githubDeclared: row.githubDeclared, accepted: row.ok, acceptedByName: row.exempt })), image: imageSummary }, null, 1));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.join('\n') + '\n');
console.log(out.join('\n'));
process.exit(failing.length === 0 ? 0 : 1);
