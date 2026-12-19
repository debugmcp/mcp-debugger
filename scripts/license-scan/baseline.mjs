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
 * THE RULE, for a dependency that ships at runtime (a name and version). It passes when
 *   - the policy file names it under allow-dependencies-licenses (a person accepted it), or
 *   - it has at least one license observation, nothing about an installed copy of it is
 *     unreadable, it carries no other package inside it, and every observation is, as a whole
 *     string, an entry of allow-licenses. The observations are the `license` string of every
 *     installed copy of that name and version, and every `licenseConcluded` and
 *     `licenseDeclared` GitHub has for it (NOASSERTION is no observation). Observations
 *     accumulate: none replaces another.
 * Anything else fails and goes to a person: an expression (also one made of allowed
 * licenses), another spelling, a license field that is there and is not a license string,
 * the old `licenses` field, a package.json that cannot be read, bundled dependencies or a
 * node_modules directory of its own, any source naming something off the list, no license
 * known. Nothing is parsed on the way to a pass.
 *
 * What ships: every entry under `dependencies` and `optionalDependencies`, at any depth and
 * at every occurrence, of the pnpm list. A workspace project (a directory outside
 * node_modules) is this repository's own code: it is followed, not counted.
 *
 * Everything that does not ship is reported, not failed. For those lines, and for the "kind"
 * column of the report, expressions are read (`A OR B`), to say what kind of license each is.
 *
 * WHAT THIS IS FOR, AND WHAT IT IS NOT. It finds an ordinary change that brings in a runtime
 * dependency nobody looked at: a new package, an update, a platform package, a license that
 * changed. Its inputs are what `pnpm list` and GitHub's SBOM endpoint print, the packages as
 * published, and a policy file a maintainer edits. It stops (exit 2) for the input problems
 * listed here: no policy file or allow list, a list in the policy file that is not plain
 * `- token` lines, a by-name entry of another form; no SBOM, or one whose package list,
 * references or license fields are not of the expected type; no installed tree; no pnpm
 * list, or one with a dependency that has no absolute directory. It is not a defence against
 * someone who writes its inputs by hand, or against a pull request that changes this script
 * or the policy: a pull request runs its own copy of both, and that is what review is for.
 *
 * Exit code: 0 clean, 1 a runtime dependency fails the rule, 2 the scan could not be done.
 */
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => (value.startsWith('--') ? [...pairs, [value.slice(2), all[index + 1]]] : pairs), []));
const readJson = (file) => (file && fs.existsSync(file) && fs.statSync(file).size > 0 ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** The scan cannot be done: say why and stop. Never a clean result. */
const cannotScan = (message) => {
  console.error(message);
  process.exit(2);
};
/** The image report takes only the image's package list; everything else is a dependency scan. */
const dependencyScan = !args['image-sbom'];

// ---------- policy ----------
/**
 * The items of one list of the policy file. The reader knows one form: the key alone on a
 * line, then `- token` lines (a token has no space and no quote), blank lines and comments,
 * up to the next key. Anything else inside the list stops the scan, so that this never reads
 * less, or more, than the file says.
 */
function listUnder(yaml, key) {
  const lines = yaml.split(/\r?\n/);
  const starts = lines.flatMap((line, index) => (line.replace(/\s+#.*$/, '').trimEnd() === `${key}:` ? [index] : []));
  if (starts.length > 1) cannotScan(`The policy file ${args.policy} has the key ${key} more than once.`);
  if (starts.length === 0) return [];
  const out = [];
  for (const line of lines.slice(starts[0] + 1)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) break;
    // A comment starts at a `#` that has a space before it.
    const item = /^\s+-\s+([^\s'"#][^\s'"]*)(?:\s+#.*)?\s*$/.exec(line);
    if (!item) cannotScan(`The policy file ${args.policy} has a line under ${key} that is not of the form "- <item>": ${line.trim()}`);
    out.push(item[1]);
  }
  return out;
}
let policyText;
try {
  policyText = fs.readFileSync(args.policy, 'utf8');
} catch {
  cannotScan(`The policy file could not be read from --policy ${args.policy}.`);
}
const ALLOW = new Set(listUnder(policyText, 'allow-licenses'));
// The reader takes one `- item` per line under the key. A list it cannot read must not turn
// into "nothing is allowed" or, worse, be mistaken for a clean result.
if (ALLOW.size === 0) cannotScan(`No allow-licenses list could be read from ${args.policy} (one "- <SPDX id>" per line under "allow-licenses:").`);
/**
 * `pkg:npm/name@1.2.3`, `pkg:npm/%40scope/name` -> { ecosystem, name, version }; without
 * `@version` it covers every version. Only this form: an entry this cannot read stops the scan.
 */
const EXEMPT = listUnder(policyText, 'allow-dependencies-licenses').map((purl) => {
  let decoded;
  try {
    decoded = decodeURIComponent(purl);
  } catch {
    decoded = '';
  }
  const match = /^pkg:([a-z0-9.+-]+)\/((?:@[^@/?#\s]+\/)?[^@/?#\s]+)(?:@([^@/?#\s]+))?$/.exec(decoded);
  if (!match) cannotScan(`An entry under allow-dependencies-licenses in ${args.policy} is not of the form pkg:<type>/<name>[@<version>]: ${purl}`);
  return { ecosystem: match[1], name: match[2], version: match[3] };
});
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
 * name@version -> { ecosystem, name, version, key, sources, observations, problems, carries, copies }.
 *   observations  [where it was read, the license string], every one that was met
 *   problems      what could not be read about an installed copy
 *   carries       other packages an installed copy has inside it, which this scan does not read
 *   copies        how many installed copies were read
 * Everything accumulates. Nothing met later replaces something met earlier.
 */
const packages = new Map();
const record = (ecosystem, name, version, source) => {
  const key = `${ecosystem}:${name}@${version}`;
  if (!packages.has(key)) packages.set(key, { ecosystem, name, version, key, sources: [], observations: [], problems: [], carries: [], copies: 0 });
  const entry = packages.get(key);
  if (source && !entry.sources.includes(source)) entry.sources.push(source);
  return entry;
};
const observe = (entry, where, value) => {
  if (!entry.observations.some(([knownWhere, knownValue]) => knownWhere === where && knownValue === value)) entry.observations.push([where, value]);
};
const problem = (entry, what) => {
  if (!entry.problems.includes(what)) entry.problems.push(what);
};
const observed = (value) => typeof value === 'string' && value.trim() !== '' && value.trim() !== 'NOASSERTION';

// GitHub's dependency graph.
let repositoryName;
let sbom;
if (dependencyScan) {
  try {
    const file = JSON.parse(fs.readFileSync(args.sbom, 'utf8'));
    sbom = isObject(file?.sbom) ? file.sbom : file;
  } catch {
    sbom = undefined;
  }
  const stringOrAbsent = (value) => value === undefined || value === null || typeof value === 'string';
  const wellFormed = (entry) => isObject(entry) && stringOrAbsent(entry.licenseConcluded) && stringOrAbsent(entry.licenseDeclared) && (entry.externalRefs === undefined || (Array.isArray(entry.externalRefs) && entry.externalRefs.every(isObject)));
  if (!isObject(sbom) || !Array.isArray(sbom.packages) || !sbom.packages.every(wellFormed)) {
    // Without it a package is judged on its own word alone, and what GitHub found in it is lost.
    cannotScan(`GitHub's dependency graph could not be read from --sbom ${args.sbom} (the SPDX JSON that "gh api repos/<owner>/<repo>/dependency-graph/sbom" prints).`);
  }
  repositoryName = typeof sbom.name === 'string' ? sbom.name : undefined;
  for (const entry of sbom.packages) {
    const purl = String((entry.externalRefs ?? []).find((ref) => ref.referenceType === 'purl')?.referenceLocator ?? '');
    const ecosystem = /^pkg:([^/]+)\//.exec(purl)?.[1];
    if (!ecosystem || ecosystem === 'github') continue; // the repository itself
    const known = record(ecosystem, String(entry.name ?? '').replace(/^[a-z]+:/, ''), String(entry.versionInfo ?? ''), 'dependency graph');
    if (observed(entry.licenseConcluded)) observe(known, 'GitHub concluded', entry.licenseConcluded.trim());
    if (observed(entry.licenseDeclared)) observe(known, 'GitHub read its declaration as', entry.licenseDeclared.trim());
  }
}

// The installed tree: each package's own package.json.
const readManifest = (dir) => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return isObject(manifest) ? manifest : undefined;
  } catch {
    return undefined;
  }
};
const isNamed = (manifest) => typeof manifest?.name === 'string' && manifest.name !== '' && typeof manifest.version === 'string' && manifest.version !== '';
/** What one installed copy says. "Says nothing" means the field is not there. */
const declare = (entry, manifest, dir) => {
  entry.copies++;
  if (manifest === undefined) return problem(entry, 'its package.json could not be read');
  const bundled = manifest.bundledDependencies ?? manifest.bundleDependencies;
  if (Array.isArray(bundled) ? bundled.length > 0 : Boolean(bundled)) entry.carries.push('bundled dependencies');
  // pnpm puts a package's dependencies beside it; only command shims (.bin) go inside.
  let inside = [];
  try {
    inside = fs.readdirSync(path.join(dir, 'node_modules')).filter((name) => !name.startsWith('.'));
  } catch {
    inside = [];
  }
  if (inside.length > 0) entry.carries.push(`a node_modules directory of its own (${inside.slice(0, 3).join(', ')})`);
  if ('licenses' in manifest) problem(entry, 'its package.json has the old `licenses` field, which is not a license string');
  if (!('license' in manifest)) return undefined;
  const value = manifest.license;
  if (typeof value !== 'string') return problem(entry, 'the license field of its package.json is not a string');
  if (value.trim() === '') return problem(entry, 'the license field of its package.json is empty');
  return observe(entry, 'its package.json', value.trim());
};
/** Each installed directory is read once: real path -> the key of the package found there. */
const readDirectories = new Map();
const realPath = (dir) => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return undefined;
  }
};

// Every package in the store: node_modules/.pnpm/<id>/node_modules/<name>.
let walked = 0;
if (dependencyScan) {
  const store = path.join(String(args['node-modules']), '.pnpm');
  if (!args['node-modules'] || !fs.existsSync(store)) cannotScan(`The installed tree could not be read from --node-modules ${args['node-modules']} (no .pnpm directory in it: run "pnpm install" first).`);
  for (const id of fs.readdirSync(store)) {
    const inner = path.join(store, id, 'node_modules');
    if (!fs.existsSync(inner)) continue;
    for (const name of fs.readdirSync(inner)) {
      const dirs = name.startsWith('@') ? fs.readdirSync(path.join(inner, name)).map((scoped) => path.join(inner, name, scoped)) : [path.join(inner, name)];
      for (const dir of dirs) {
        // Only the package this store entry is for, not the links to its own dependencies.
        if (fs.lstatSync(dir).isSymbolicLink()) continue;
        const manifest = readManifest(dir);
        // One that cannot be named is met again below, by its directory, if it ships.
        if (!isNamed(manifest)) continue;
        const entry = record('npm', manifest.name, manifest.version, 'installed');
        declare(entry, manifest, dir);
        readDirectories.set(realPath(dir), entry.key);
        walked++;
      }
    }
  }
}

// What ships at runtime: `pnpm list -r --prod --depth Infinity --json` gives each runtime
// dependency's directory, under `dependencies` and under `optionalDependencies` (optional ones
// ship too: the platform packages). The package.json in that directory says what it is; a
// dependency installed from a URL has the URL where a version would be. A package named here
// is a runtime dependency whatever else is known about it. Every occurrence is followed:
// pnpm expands a repeated package once, and which occurrence that is, is its business.
// (`unsavedDependencies`, which pnpm also prints, are packages a workspace project can reach
// and does not depend on: not followed.)
const shipped = new Set();
const isWorkspaceProject = (dir) => !dir.split(/[\\/]/).includes('node_modules');
const badList = (what) => cannotScan(`The list of what ships could not be read from --prod-list ${args['prod-list']} (the JSON array that "pnpm list -r --prod --depth Infinity --json" prints): ${what}.`);
const visit = (node, where) => {
  for (const group of ['dependencies', 'optionalDependencies']) {
    if (node[group] === undefined) continue;
    if (!isObject(node[group])) badList(`${group} of ${where} is not an object`);
    for (const [alias, child] of Object.entries(node[group])) {
      if (!isObject(child) || typeof child.path !== 'string' || !path.isAbsolute(child.path)) badList(`${alias}, under ${where}, has no absolute directory`);
      const dir = child.path;
      if (!isWorkspaceProject(dir)) {
        const real = fs.existsSync(dir) ? realPath(dir) : undefined;
        if (real !== undefined && !readDirectories.has(real)) {
          const manifest = readManifest(dir);
          const named = isNamed(manifest);
          const entry = record('npm', named ? manifest.name : String(child.from ?? alias), named ? manifest.version : String(child.version ?? ''), 'installed');
          declare(entry, named ? manifest : undefined, dir);
          readDirectories.set(real, entry.key);
        }
        // Not on disk (an optional package of another platform): it is known by the name and
        // version pnpm gives, and goes by whatever is observed for those.
        shipped.add(real !== undefined ? readDirectories.get(real) : record('npm', String(child.from ?? alias), String(child.version ?? '')).key);
      }
      visit(child, `${where} > ${alias}`);
    }
  }
};
if (dependencyScan) {
  let projects;
  try {
    projects = JSON.parse(fs.readFileSync(args['prod-list'], 'utf8'));
  } catch {
    projects = undefined;
  }
  // Without the list nothing would count as runtime, and the result would read as clean.
  if (!Array.isArray(projects)) badList('it is not a JSON array');
  projects.forEach((project, index) => {
    if (!isObject(project)) badList(`project ${index + 1} is not an object`);
    visit(project, String(project.name ?? `project ${index + 1}`));
  });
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
    if (entry.ecosystem !== 'pypi' || entry.observations.length > 0) continue;
    const found = await fromPyPI(entry.name, /^[0-9][\w.]*$/.test(entry.version) ? entry.version : '');
    if (found) {
      observe(entry, 'PyPI metadata says', found);
      entry.sources.push('PyPI metadata');
    }
  }
}

// ---------- judge ----------
/** THE RULE (see the top of this file). No parsing: a string is on the allow list or it is not. */
function passesTheRule(entry) {
  if (entry.problems.length > 0) return { ok: false, why: entry.problems.join('; ') };
  if (entry.carries.length > 0) return { ok: false, why: `it has other packages inside it, which this scan does not read: ${[...new Set(entry.carries)].join('; ')}` };
  if (entry.observations.length === 0) return { ok: false, why: entry.copies === 0 ? 'it is not installed on this machine and GitHub knows no license for it' : 'it declares no license and GitHub knows none for it' };
  const off = entry.observations.filter(([, value]) => !ALLOW.has(value));
  return off.length === 0 ? { ok: true } : { ok: false, why: off.map(([where, value]) => `${where} \`${value}\``).join('; ') };
}
/** For the report: what kind of license the observations name, expressions read. */
function label(entry) {
  const verdicts = entry.observations.map(([, value]) => classify(value));
  if (verdicts.length === 0) return { kind: 'unknown', ok: false };
  return verdicts.find((verdict) => !verdict.ok) ?? verdicts[0];
}
const rows = [...packages.values()].map((entry) => {
  const runtime = shipped.has(entry.key);
  const exempt = EXEMPT.some((item) => item.ecosystem === entry.ecosystem && item.name === entry.name && (item.version === undefined || item.version === entry.version));
  const rule = passesTheRule(entry);
  const read = label(entry);
  // Every distinct license observed, so that a disagreement is never filed under one side of it.
  const own = ([where]) => where === 'its package.json';
  const seenLicenses = [...new Set([...entry.observations.filter(own), ...entry.observations.filter((observation) => !own(observation))].map(([, value]) => value))];
  const license = seenLicenses.length > 0 ? seenLicenses.join(' / ') : entry.problems.length > 0 ? '(unreadable)' : 'NOASSERTION';
  // What ships goes by the rule. What does not ship goes by the reading, for the report.
  const ok = exempt || (runtime ? rule.ok : read.ok);
  let kind = read.kind;
  if (ok && !exempt) kind = 'permissive';
  else if (runtime && !rule.ok && entry.problems.length > 0) kind = 'unreadable';
  else if (runtime && !rule.ok && read.ok) kind = entry.carries.length > 0 ? 'carries other packages' : 'an expression or spelling that is not an allow-list entry';
  return { ecosystem: entry.ecosystem, name: entry.name, version: entry.version, key: entry.key, license, observations: entry.observations, problems: entry.problems, kind, ok, exempt, runtime, why: runtime && !rule.ok ? rule.why : undefined };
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
out.push(`Sources: GitHub's dependency graph (every lockfile and manifest, every platform); the installed pnpm tree (${walked} packages read).`, '');
out.push('## How many, by ecosystem', '');
out.push(table(['Ecosystem', 'Packages', 'Note'], count(rows, (row) => row.ecosystem).map(([ecosystem, n]) => [ecosystem, String(n), ecosystem === 'npm' ? `${rows.filter((row) => row.runtime).length} of these ship to users as runtime dependencies` : SCOPE[ecosystem] ?? 'reported, not judged by the rule for runtime dependencies'])), '');
out.push(`Total: **${rows.length}** package versions.`, '');
out.push('## By license', '');
out.push(table(['License', 'Packages', 'Of which runtime', 'Verdict'], count(rows.filter((row) => row.ecosystem !== 'githubactions'), (row) => row.license).map(([license, n]) => [`\`${license}\``, String(n), String(rows.filter((row) => row.license === license && row.runtime).length), [...new Set(rows.filter((row) => row.license === license && row.ecosystem !== 'githubactions').map((row) => (row.exempt ? 'accepted by name' : row.kind)))].join('; ')])), '');
out.push('## Flagged: outside the allow list, unreadable, carrying other packages, or unknown', '');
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
if (hasDependencies) out.push(failing.length === 0 ? `No runtime dependency fails the rule (${rows.filter((row) => row.runtime).length} checked; GitHub had a license for ${rows.filter((row) => row.runtime && row.observations.some(([where]) => where.startsWith('GitHub'))).length} of them).` : `**${failing.length} runtime dependencies fail the rule** (see above). Each needs a person: replace it, or accept it by name under allow-dependencies-licenses in the policy file, with the reason.`, '');

fs.mkdirSync(args.out, { recursive: true });
fs.writeFileSync(path.join(args.out, 'report.md'), out.join('\n'));
fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify({ total: rows.length, runtime: rows.filter((row) => row.runtime).length, byEcosystem: count(rows, (row) => row.ecosystem), byLicense: count(rows, (row) => row.license), flagged, failing, runtimePackages: rows.filter((row) => row.runtime).map((row) => ({ name: row.name, version: row.version, observations: row.observations, problems: row.problems, accepted: row.ok, acceptedByName: row.exempt })), image: imageSummary }, null, 1));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.join('\n') + '\n');
console.log(out.join('\n'));
process.exit(failing.length === 0 ? 0 : 1);
