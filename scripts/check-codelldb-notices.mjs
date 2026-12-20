#!/usr/bin/env node
// Scope: upstream build recipes plus fixed binary signatures. Statically linked
// code named by neither is undetected. CodeLLDB's license covers its adapter,
// whose Rust crates are not itemised. Review inventory.json, PIP_COMPONENTS
// and sources.json before regenerating with --write.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { isMain } from './lib/is-main.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DATA = path.join(ROOT, 'scripts/codelldb-notices');
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const sources = JSON.parse(read(DATA, 'sources.json'));
const inventory = JSON.parse(read(DATA, 'inventory.json'));
const doc = read(DATA, 'cpython-3.12.7-Doc-license.rst');
const appendix = doc.slice(doc.indexOf('Licenses and Acknowledgements for Incorporated Software'));
const CODELLDB = '1.12.3';
export const SUPPORTED_PLATFORMS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];

export function checkSources(dir = DATA) {
  const problems = [];
  for (const [file, { tag, sha256, url }] of Object.entries(sources)) {
    const source = path.join(dir, file);
    if (!url?.startsWith('https://') || !fs.existsSync(source) || createHash('sha256').update(fs.readFileSync(source)).digest('hex') !== sha256) {
      problems.push('sources.json: missing or changed ' + file + ' (' + tag + ')');
    }
  }
  if (!problems.length && !appendix.includes(read(dir, 'licenses/cpython-3.12.7-libmpdec-LICENSE'))) problems.push('Wrong libmpdec excerpt');
  if (!appendix.startsWith('Licenses and Acknowledgements')) problems.push('Missing CPython appendix');
  return problems;
}

// These signatures cross-check selected components and locations only.
const signatures = {
  'libc++abi': /libc\+\+abi:/,
  'libc++ and libunwind': /libunwind:/,
  Clang: /clang::/,
  OpenSSL: /OpenSSL \d+\.\d+\.\d+|crypto\/evp\/\w+\.c|libssl-3-x64\.dll/,
  bzip2: /\d+\.\d+\.\d+, \d+-[A-Z][a-z]{2}-\d{4}|BZ2_bzlibVersion/,
  libffi: /ffi_prep_cif failed|LIBFFI_TMPDIR|ffi_prep_closure_loc/,
  liblzma: /Call to liblzma failed|lzma_version_string|XZ Utils/,
  zstd: /Frame requires too much memory for decoding|Unknown frame descriptor|ZSTD_versionNumber/,
  zlib: /(?:deflate|inflate) \d+\.\d+|ZLIB_RUNTIME_VERSION|libz\.so\.1|\/usr\/lib\/libz\.1\.dylib/,
  libexpat: /expat_\d+\.\d+\.\d+/,
  SQLite: /SQLite format 3|sqlite3_libversion|sqlite3_open_v2/,
  mpdecimal: /libmpdec|mpd_qadd|mpd_version/,
  libxml2: /xmlSAX2AttributeDecl\(%s\)|xmlParseEntityRef|libxml2\.\d+\.dylib/,
  ncurses: /ncurses \d+\.\d+|ncurses_version|libncurses\w*\.(?:so|dylib)/,
  libedit: /libedit\.(?:so|dylib)|EditLine wrapper|el_init\b/,
  Tcl: /Tcl_CreateInterp|Tcl_Init\b/,
  Tk: /Tk_MainLoop|Tk_Init\b/,
  'LLDB / LLVM': /lldb version \d+/
};
export function compileSignatures(patterns) {
  const list = Object.values(patterns);
  if (!list.length || list.some(pattern => pattern.test(''))) throw new Error('Empty signature configuration');
  return new RegExp(list.map(pattern => pattern.source).join('|'), 'g');
}
const scan = compileSignatures(signatures);

// Locations are [target OS, relative path, marker, optional presence-only or UTF-16 mode].
export function nativeRows(platform) {
  const os = platform.split('-')[0];
  return Object.values(inventory.components).flatMap(({ locations, windows = [], files, ...entry }) =>
    locations.filter(([target]) => target === os).map(([, file, marker, mode]) => ({
      ...entry, file, marker, corroboration: entry.corroboration?.[os], presenceOnly: mode === 'presence',
      encoding: mode === 'utf16le' ? mode : 'latin1',
      files: os === 'win32' ? [...files, ...windows] : [...files]
    })));
}

export function checkLicenses(rows) {
  const problems = [];
  for (const { name, files, license } of rows) {
    for (const file of files) {
      const source = sources['licenses/' + file];
      if (!source || ![source.component, ...(source.alsoCovers ?? [])].includes(name) || source.license !== license) {
        problems.push(name + ': wrong license assignment in sources.json or inventory: ' + file);
      }
    }
  }
  return problems;
}

function hasMarker(bytes, { marker, encoding, name, version, presenceOnly }) {
  if (presenceOnly) return bytes.includes(marker);
  if (!/^\d+\.\d+\.\d+(?:\.\d+|-codelldb)?$/.test(version)) return false;
  const token = name === 'libxml2'
    ? version.split('.').map((x, i) => x.padStart(i ? 2 : 1, '0')).join('')
    : version;
  if (!marker.includes(token)) return false;
  const needle = Buffer.from(marker, encoding);
  const width = encoding === 'utf16le' ? 2 : 1;
  for (let pos = bytes.indexOf(needle); pos >= 0; pos = bytes.indexOf(needle, pos + width)) {
    const start = pos + marker.indexOf(token) * width;
    const end = start + token.length * width;
    if (name === 'Python' && ((start && bytes[start - 1]) || (end < bytes.length && bytes[end]))) continue;
    const adjacent = String.fromCharCode(bytes[start - width], bytes[end]);
    if (!/[\d.]/.test(adjacent)) return true;
  }
  return false;
}

export function checkBinary(file, bytes, rows) {
  const problems = [];
  const expected = rows.filter(r => r.file === file);
  if (/\.dll$/i.test(file) && file !== 'lldb/bin/python3.dll' && !expected.length) problems.push('Unlisted DLL ' + file);
  for (const row of expected) {
    const { name, marker, version } = row;
    if (!hasMarker(bytes, row) || (row.corroboration && !bytes.includes(row.corroboration))) {
      problems.push(file + ': inventory.json expected ' + name + ' ' + version + ' (' + marker + ')');
    }
  }
  const found = [...new Set(bytes.toString('latin1').match(scan))];
  for (const [name, pattern] of Object.entries(signatures)) {
    if (!expected.some(row => row.name === name) && found.some(hit => pattern.test(hit))) {
      problems.push(file + ': unlisted ' + name + ' in nativeRows');
    }
  }
  return problems;
}

function checkNative(tree, platform) {
  const rows = nativeRows(platform);
  const files = new Set(rows.map(row => row.file));
  for (const base of ['adapter', 'lldb', 'lang_support']) {
    const dir = path.join(tree, base);
    if (!fs.existsSync(dir)) continue;
    for (const rel of fs.readdirSync(dir, { recursive: true })) {
      if (/\.(?:dll|exe|pyd|dylib|so(?:\.\d+)*)$/i.test(rel) || !path.extname(rel)) {
        if (fs.statSync(path.join(dir, rel)).isFile()) files.add(base + '/' + rel.replaceAll('\\', '/'));
      }
    }
  }
  const problems = [];
  for (const file of files) {
    const full = path.join(tree, file);
    if (!fs.existsSync(full)) problems.push('nativeRows missing ' + file);
    else problems.push(...checkBinary(file, fs.readFileSync(full), rows));
  }
  return problems;
}

const pins = Object.fromEntries(read(DATA, 'pip-24.1.2-vendor.txt').trim().split(/\r?\n/).map(line => line.trim().split('==')));
// Name, observed version (or upstream pin), license and project.
const PIP_COMPONENTS = [
  ['pip', inventory.pip.version, 'MIT', 'https://github.com/pypa/pip'],
  ['cachecontrol', '0.14.0', 'Apache-2.0', 'https://github.com/psf/cachecontrol'],
  ['certifi', '2024.02.02', 'MPL-2.0', 'https://github.com/certifi/python-certifi'],
  ['distlib', '0.3.8', 'PSF-2.0', 'https://github.com/pypa/distlib'],
  ['distro', '1.9.0', 'Apache-2.0', 'https://github.com/python-distro/distro'],
  ['idna', '3.7', 'BSD-3-Clause', 'https://github.com/kjd/idna'],
  ['msgpack', '1.0.8', 'Apache-2.0', 'https://github.com/msgpack/msgpack-python'],
  ['packaging', '24.1', 'Apache-2.0 OR BSD-2-Clause', 'https://github.com/pypa/packaging'],
  ['pkg_resources', pins.setuptools, 'MIT', 'https://github.com/pypa/setuptools'],
  ['platformdirs', '4.2.1', 'MIT', 'https://github.com/tox-dev/platformdirs'],
  ['pygments', '2.17.2', 'BSD-2-Clause', 'https://github.com/pygments/pygments'],
  ['pyproject_hooks', '1.0.0', 'MIT', 'https://github.com/pypa/pyproject-hooks'],
  ['requests', '2.32.3', 'Apache-2.0', 'https://github.com/psf/requests'],
  ['resolvelib', '1.0.1', 'ISC', 'https://github.com/sarugaku/resolvelib'],
  ['rich', pins.rich, 'MIT', 'https://github.com/Textualize/rich'],
  ['tenacity', pins.tenacity, 'Apache-2.0', 'https://github.com/jd/tenacity'],
  ['tomli', '2.0.1', 'MIT', 'https://github.com/hukkin/tomli'],
  ['truststore', '0.9.1', 'MIT', 'https://github.com/sethmlarson/truststore'],
  ['typing_extensions', pins.typing_extensions, 'PSF-2.0', 'https://github.com/python/typing_extensions'],
  ['urllib3', '1.26.18', 'MIT', 'https://github.com/urllib3/urllib3'],
  ['six', '1.16.0', 'MIT', 'https://github.com/benjaminp/six'],
  ['jaraco.text', null, 'MIT', 'https://github.com/jaraco/jaraco.text']
].map(([name, version, license, upstream]) => {
  const files = Object.keys(sources).filter(file => file.startsWith('licenses/pip-vendor/' + name + '__')).map(f => f.slice(9));
  if (name === 'pip') files.push('pip-' + version + '-LICENSE.txt');
  if (name === 'certifi') files.push('MPL-2.0.txt');
  if (name === 'typing_extensions') files.push('pip-vendor/typing_extensions.LICENSE');
  return { name, version, license, upstream, files };
});
const pinOnly = ['pkg_resources','rich','tenacity','typing_extensions'];
const site = platform => platform.startsWith('win') ? 'lldb/lib/site-packages' : 'lldb/lib/python3.12/site-packages';
const certPath = platform => site(platform) + '/pip/_vendor/certifi/';

function moduleVersion(dir) {
  for (const file of ['__init__.py', '__version__.py', '_version.py', 'version.py', '__about__.py', 'package_data.py', path.basename(dir) + '.py']) {
    const full = dir.endsWith('.py') ? dir : path.join(dir, file);
    if (!fs.existsSync(full)) continue;
    const match = read(full).match(/^__version__\s*(?::\s*[^=\r\n]+)?=\s*(?:\w+\s*=\s*)?['"]([^'"]+)['"]/m);
    if (match) return match[1];
  }
  return null;
}

export function checkPython(tree, platform) {
  const problems = [];
  const sp = path.join(tree, site(platform));
  function inspect(dir, names, skip = []) {
    const missing = new Set(names);
    const entries = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
    for (const entry of entries) {
      if (entry.name.startsWith('.') || /^(?:__init__.py|__pycache__)$|\.(dist-info|egg-info)$/.test(entry.name)) continue;
      if (!entry.isDirectory() && !entry.name.endsWith('.py')) continue;
      const name = entry.name.replace(/\.py$/, '');
      if (skip.includes(name)) continue;
      if (!missing.delete(name)) {
        problems.push('Unlisted Python package ' + name);
        continue;
      }
      const expected = PIP_COMPONENTS.find(r => r.name === name).version;
      const actual = moduleVersion(path.join(dir, entry.name)) ?? (pinOnly.includes(name) ? expected : null);
      if (!expected || actual !== expected) problems.push(name + ' expected ' + expected + ', found ' + actual);
    }
    for (const name of missing) problems.push('Missing Python package ' + name);
  }
  const vendor = path.join(sp, 'pip/_vendor');
  inspect(sp, ['pip']);
  inspect(vendor, PIP_COMPONENTS.map(r => r.name).filter(n => !['pip','six','jaraco.text'].includes(n)));
  inspect(path.join(vendor, 'urllib3/packages'), ['six'], ['backports']);
  for (const file of ['pip/_internal/utils/_jaraco_text.py','pip/_vendor/certifi/core.py','pip/_vendor/certifi/cacert.pem']) {
    if (!fs.existsSync(path.join(sp, file))) problems.push('Missing ' + file);
  }
  return problems;
}

const adapter = { name: 'CodeLLDB', version: CODELLDB, license: 'MIT', upstream: 'https://github.com/vadimcn/codelldb', files: ['codelldb-' + CODELLDB + '-LICENSE'] };
const components = platform => [adapter, ...nativeRows(platform), ...PIP_COMPONENTS];

export function reviewVersions(version, platform) {
  if (version === CODELLDB) return [];
  return components(platform).map(row => 'CodeLLDB ' + version + ': review ' +
    (row.file ? 'nativeRows in inventory.json ' + row.file : row === adapter ? 'CODELLDB' : 'PIP_COMPONENTS') +
    ' ' + row.name + ' ' + (row.version ?? 'unversioned') + (row.files.length ? ' and sources.json ' + row.files.join(', ') : ''));
}

function rowText(row) {
  const { name, version, license, upstream, file, marker } = row;
  const evidence = file ? file + ' (' + marker + ') ' + row.source :
    name === 'pip' ? '__version__ and ' + inventory.pip.source :
    name === 'CodeLLDB' ? 'version.json' :
    name === 'certifi' ? '__version__ (pip pin ' + pins.certifi + ')' :
    pinOnly.includes(name) ? 'pip vendor.txt (' + (name === 'pkg_resources' ? 'setuptools' : name) + ')' :
    name === 'jaraco.text' ? 'pip/_internal/utils/_jaraco_text.py (inline MIT)' :
    name === 'six' ? 'urllib3/packages/six.py (inline MIT)' : '__version__';
  return '| ' + [name, version ?? 'unversioned', license, upstream, evidence].join(' | ') + ' |';
}

function licenseText(dir, file) {
  if (!sources['licenses/' + file]) throw new Error('No sources.json record for ' + file);
  return read(dir, 'licenses', file);
}

export function renderThirdPartyNotices(platform, dir = DATA) {
  const lines = [
    '# Third-party notices for @debugmcp/codelldb-' + platform, '',
    "This inventory covers upstream build recipes and the fixed signatures checked in the binaries. Statically linked code named by neither is undetected. CodeLLDB's license covers its adapter binary. Its Rust crates are not itemised.",
    'The LLDB recipe selects python-build-standalone archives labelled 3.12.7+20241016. The payload is consistent with release 20241016, exact release not established.',
    'Python dependency versions come from downloads.py. A marker without a version confirms presence only. The CPython appendix covers the upstream distribution, including modules removed during packaging.',
    ...(platform.startsWith('linux') ? [
      'LLDB links zstd statically from the Debian Bullseye sysroot. Both binaries contain an unattributed 1.4.8 string. The 1.4.8 BSD license is supplied as a reference. The linked version is unconfirmed.'
    ] : []),
    inventory.flags[platform.split('-')[0]] ?? '',
    ...(!platform.startsWith('win') ? ['The Python library also contains an unlabelled 5.2.12 string consistent with the XZ pin.'] : []),
    'The standalone bzip2 license names 1.0.6. Its manifest and the payload identify 1.0.8, whose upstream license also follows.',
    'Recipe references use vadimcn/lldb-build 9a553c683609976a11129fe0991b9e85d51f638d and python-build-standalone 20241016.',
    'LLDB identifies a CodeLLDB build. The license files are from the corresponding LLVM release. The fork revision is unconfirmed.',
    'libxml2 reports 21004 (2.10.4) alongside XML parser diagnostics. Reference texts for libraries without an established version do not identify the build.',
    ...(platform.startsWith('win') ? [
      'lldb/bin/python312.dll contains zlib 1.2.13. CPython PCbuild/get_externals.bat pins zlib 1.3.1. Both texts follow.',
      'Standalone pins libffi 3.4.6 and XZ 5.2.12. CPython get_externals.bat pins 3.4.4 and 5.2.5 respectively. The Windows markers do not establish which versions were linked.',
      'SQLite 3.45.3.0 and Tcl/Tk 8.6.13.0 are build pins only. No corresponding modules were found. SQLite is public domain (https://sqlite.org/copyright.html).',
      'The Microsoft runtime and DIA DLLs are redistributable under the Microsoft terms linked below.'
    ] : []), '',
    '| Component | Version | License | Upstream | Evidence |', '| --- | --- | --- | --- | --- |',
    ...components(platform).map(rowText), '',
    '## certifi', '',
    'certifi is covered by the Mozilla Public License 2.0 (MPL-2.0).',
    'A copy follows and is available at https://mozilla.org/MPL/2.0/.',
    'The files are unmodified from the copy vendored by pip.',
    'This package ships the Source Code Form at ' + certPath(platform),
    'Upstream source is available at https://github.com/certifi/python-certifi.', ''
  ];
  const blocks = new Map();
  for (const row of components(platform)) {
    for (const file of row.files) {
      const body = licenseText(dir, file);
      if (!blocks.has(body)) blocks.set(body, { labels: new Set(), files: new Set() });
      const block = blocks.get(body);
      if (!block.files.has(file)) block.labels.add(row.name + ' ' + row.version);
      block.files.add(file);
    }
  }
  for (const [body, { labels, files }] of blocks) {
    lines.push('## ' + [...labels].join(' / '), 'Source files ' + [...files].join(', '), '', body, '');
  }
  lines.push('## CPython 3.12.7 Doc/license.rst', '', appendix);
  return lines.join('\n');
}

// Check the distribution guarantees independently of regeneration.
export function validateNotice(platform, text) {
  const rows = components(platform);
  const errors = checkLicenses(rows);
  if (!text.includes(appendix)) errors.push('Missing CPython incorporated software section');
  const statement = text.split('## certifi\n')[1]?.split('\n## ')[0] ?? '';
  for (const term of ['Mozilla Public License 2.0', 'https://mozilla.org/MPL/2.0/', 'unmodified',
    'Source Code Form', certPath(platform), 'https://github.com/certifi/python-certifi']) {
    if (!statement.includes(term)) errors.push('Missing certifi statement: ' + term);
  }
  for (const row of rows) {
    if (row.file && !row.presenceOnly && !hasMarker(Buffer.from(row.marker, row.encoding), row)) errors.push('Invalid version marker for ' + row.name);
    if (!text.includes(rowText(row))) errors.push('Missing row for ' + row.name + ' ' + row.version);
    for (const file of row.files) if (!text.includes(licenseText(DATA, file))) errors.push('Missing license ' + file);
  }
  return errors;
}

export function checkPlatformNotices({ root = ROOT, platform, treeDir, requireTree = false }) {
  const common = path.join(root, 'packages/codelldb-common');
  const pkg = path.join(root, 'packages/codelldb-' + platform);
  const tree = treeDir ?? path.join(common, 'vendor/codelldb', platform);
  const version = JSON.parse(read(common, 'vendor-manifest.json')).codelldb.version;
  const sourceErrors = checkSources();
  const problems = [...reviewVersions(version, platform), ...sourceErrors];
  if (!JSON.parse(read(pkg, 'package.json')).files.includes('THIRD-PARTY-NOTICES')) problems.push('Missing files entry');
  const notice = path.join(pkg, 'THIRD-PARTY-NOTICES');
  if (!fs.existsSync(notice)) problems.push('Missing THIRD-PARTY-NOTICES');
  else if (!sourceErrors.length) {
    const text = read(notice);
    if (text !== renderThirdPartyNotices(platform)) problems.push('Stale THIRD-PARTY-NOTICES (regenerate with --write)');
    problems.push(...validateNotice(platform, text));
  }
  if (fs.existsSync(path.join(tree, 'version.json'))) {
    const actual = JSON.parse(read(tree, 'version.json')).version;
    if (actual !== version && version === CODELLDB) problems.push(...reviewVersions(actual, platform));
    if (actual !== version) problems.push('Unexpected version.json ' + actual);
    problems.push(...checkPython(tree, platform), ...checkNative(tree, platform));
  } else if (requireTree || fs.existsSync(tree)) problems.push('Missing vendor tree or version.json at ' + tree);
  return problems.map(problem => platform + ': ' + problem);
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2).filter(arg => arg !== '--');
  const platforms = [];
  let root = ROOT;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--root') root = path.resolve(args[++i]);
    else if (arg === '--platform') platforms.push(args[++i]);
    else if (!['--write','--require-vendor'].includes(arg)) platforms.push(arg);
  }
  for (const platform of platforms.length ? platforms : SUPPORTED_PLATFORMS) {
    if (!SUPPORTED_PLATFORMS.includes(platform)) throw new Error('Unknown platform ' + platform);
    if (args.includes('--write') && !checkSources().length) {
      fs.writeFileSync(path.join(root, 'packages/codelldb-' + platform, 'THIRD-PARTY-NOTICES'), renderThirdPartyNotices(platform));
    }
    const errors = checkPlatformNotices({ root, platform, requireTree: args.includes('--require-vendor') });
    if (errors.length) {
      console.error(errors.join('\n'));
      process.exitCode = 1;
    } else console.log(platform + ' notices OK');
  }
}
