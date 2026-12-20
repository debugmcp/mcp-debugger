#!/usr/bin/env node
/**
 * Generator and drift check for `THIRD-PARTY-NOTICES` across the five
 * `@debugmcp/codelldb-<platform>` packages, the Docker image, and the CLI fat
 * bundle.
 *
 * Usage:
 *   node scripts/check-codelldb-notices.mjs [--require-vendor] [--root <dir>]
 *   node scripts/check-codelldb-notices.mjs --write [--root <dir>]
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const NOTICES_DATA_DIR = path.join(SCRIPT_DIR, 'codelldb-notices');
const LICENSES_DIR = path.join(NOTICES_DATA_DIR, 'licenses');
const PIP_VENDOR_LICENSES_DIR = path.join(LICENSES_DIR, 'pip-vendor');
const PINNED_PIP_VERSION = '24.1.2';
const PINNED_PIP_VENDOR_TXT_PATH = path.join(NOTICES_DATA_DIR, `pip-${PINNED_PIP_VERSION}-vendor.txt`);

export const SUPPORTED_PLATFORMS = /** @type {const} */ ([
  'win32-x64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64'
]);

// Some native versions are absent from the binaries. Review the inventory and
// license sources on release changes before adopting the new digests reported below.
const NATIVE_DIGESTS = {
  'win32-x64': '88aff17cde9991bc9aef040817a540ef9a30a36c30cea73037047b48eec25cbe',
  'linux-x64': '79857bcab9e33efb3f898dc4e17ec4aad5c8651e7b83554eb507f75641d3bb89',
  'linux-arm64': 'fdadcae8277b0c95bc906e75fe15055318ddeb3c3b26af216d55057e5428199a',
  'darwin-x64': 'b761351c8132fedfa40f68d6cf3109c1439ee23b6865dcd0972d25ac80337005',
  'darwin-arm64': '7adc0f0fd62eab024d86fdd17d98c3e9afbd9ef522801e66bffe889c505b9562'
};

function nativeDigest(treeDir) {
  const hash = createHash('sha256');
  for (const dir of ['adapter', 'lldb/bin', 'lldb/lib', 'lldb/DLLs']) {
    const base = path.join(treeDir, dir);
    if (!fs.existsSync(base)) continue;
    for (const name of fs.readdirSync(base).sort()) {
      if (name.includes('.') && !/\.(dll|exe|pyd|dylib|so(\.\d+)*)$/i.test(name)) continue;
      const file = path.join(base, name);
      const stat = fs.statSync(file);
      if (stat.isFile()) {
        hash.update(dir + '/' + name + ':' + stat.size + ':');
        hash.update(fs.readFileSync(file));
      }
    }
  }
  return hash.digest('hex');
}

const PLATFORM_LABELS = {
  'win32-x64': 'Windows x64 (`win32-x64`)',
  'darwin-x64': 'macOS x64 (`darwin-x64`)',
  'darwin-arm64': 'macOS arm64 (`darwin-arm64`)',
  'linux-x64': 'Linux x64 (`linux-x64`)',
  'linux-arm64': 'Linux arm64 (`linux-arm64`)'
};

/**
 * Upstream `pip` `vendor.txt` package names that map to a differently named
 * directory/module under `pip/_vendor/`. (`setuptools` provides `pkg_resources`.)
 */
const VENDOR_TXT_KEY_ALIASES = {
  setuptools: 'pkg_resources'
};

/**
 * Metadata for `pip` and every library currently vendored under `pip/_vendor`
 * (plus nested vendored modules). Versions are verified against both the files
 * on disk and `scripts/codelldb-notices/pip-24.1.2-vendor.txt` by
 * `checkNoticesTextAgainstTree`.
 */
const PIP_COMPONENTS = [
  {
    name: 'pip',
    kind: 'site-package',
    version: '24.1.2',
    license: 'MIT',
    upstream: 'https://github.com/pypa/pip',
    inTreeStatus:
      'No (`*.dist-info` and `LICENSE.txt` stripped; upstream `pip` `24.1.2` `LICENSE.txt` reproduced verbatim below)'
  },
  {
    name: 'cachecontrol',
    kind: 'pip-vendor',
    version: '0.14.0',
    license: 'Apache-2.0',
    upstream: 'https://github.com/psf/cachecontrol',
    inTreeStatus:
      'SPDX header in `__init__.py` (`2015 Eric Larson`); upstream `src/pip/_vendor/cachecontrol/LICENSE.txt` reproduced verbatim below'
  },
  {
    name: 'certifi',
    kind: 'pip-vendor',
    version: '2024.02.02 (in-tree __version__; pip vendor.txt: 2024.2.2)',
    license: 'MPL-2.0',
    upstream: 'https://github.com/certifi/python-certifi',
    inTreeStatus:
      'No (see MPL 2.0 Section 3 source-form notice and upstream `src/pip/_vendor/certifi/LICENSE` reproduced verbatim below)'
  },
  {
    name: 'distlib',
    kind: 'pip-vendor',
    version: '0.3.8',
    license: 'PSF-2.0',
    upstream: 'https://github.com/pypa/distlib',
    inTreeStatus:
      'Copyright header in `__init__.py` (`2012-2023 Vinay Sajip`, PSF contributor agreement); upstream `src/pip/_vendor/distlib/LICENSE.txt` reproduced verbatim below'
  },
  {
    name: 'distro',
    kind: 'pip-vendor',
    version: '1.9.0',
    license: 'Apache-2.0',
    upstream: 'https://github.com/python-distro/distro',
    inTreeStatus:
      'Apache-2.0 header in `distro.py` (`2015-2021 Nir Cohen`); upstream `src/pip/_vendor/distro/LICENSE` reproduced verbatim below'
  },
  {
    name: 'idna',
    kind: 'pip-vendor',
    version: '3.7',
    license: 'BSD-3-Clause',
    upstream: 'https://github.com/kjd/idna',
    inTreeStatus: 'No (upstream `src/pip/_vendor/idna/LICENSE.md` reproduced verbatim below)'
  },
  {
    name: 'msgpack',
    kind: 'pip-vendor',
    version: '1.0.8',
    license: 'Apache-2.0',
    upstream: 'https://github.com/msgpack/msgpack-python',
    inTreeStatus: 'No (upstream `src/pip/_vendor/msgpack/COPYING` reproduced verbatim below)'
  },
  {
    name: 'packaging',
    kind: 'pip-vendor',
    version: '24.1',
    license: 'Apache-2.0 OR BSD-2-Clause',
    upstream: 'https://github.com/pypa/packaging',
    inTreeStatus:
      'Dual-license header in `__init__.py` (`2014 Donald Stufft and individual contributors`); upstream `LICENSE`, `LICENSE.APACHE`, and `LICENSE.BSD` reproduced verbatim below'
  },
  {
    name: 'pkg_resources',
    kind: 'pip-vendor',
    version: '69.5.1 (pip vendor.txt: setuptools==69.5.1; no __version__ in tree)',
    license: 'MIT',
    upstream: 'https://github.com/pypa/setuptools',
    inTreeStatus: 'No (upstream `src/pip/_vendor/pkg_resources/LICENSE` reproduced verbatim below)'
  },
  {
    name: 'platformdirs',
    kind: 'pip-vendor',
    version: '4.2.1',
    license: 'MIT',
    upstream: 'https://github.com/tox-dev/platformdirs',
    inTreeStatus: 'No (upstream `src/pip/_vendor/platformdirs/LICENSE` reproduced verbatim below)'
  },
  {
    name: 'pygments',
    kind: 'pip-vendor',
    version: '2.17.2',
    license: 'BSD-2-Clause',
    upstream: 'https://github.com/pygments/pygments',
    inTreeStatus:
      'Copyright header in `__init__.py` (`2006-2023 by the Pygments team`); upstream `src/pip/_vendor/pygments/LICENSE` reproduced verbatim below'
  },
  {
    name: 'pyproject_hooks',
    kind: 'pip-vendor',
    version: '1.0.0',
    license: 'MIT',
    upstream: 'https://github.com/pypa/pyproject-hooks',
    inTreeStatus: 'No (upstream `src/pip/_vendor/pyproject_hooks/LICENSE` reproduced verbatim below)'
  },
  {
    name: 'requests',
    kind: 'pip-vendor',
    version: '2.32.3',
    license: 'Apache-2.0',
    upstream: 'https://github.com/psf/requests',
    inTreeStatus:
      'Metadata in `__version__.py` (`Copyright Kenneth Reitz`, `Apache-2.0`); upstream `src/pip/_vendor/requests/LICENSE` reproduced verbatim below'
  },
  {
    name: 'resolvelib',
    kind: 'pip-vendor',
    version: '1.0.1',
    license: 'ISC',
    upstream: 'https://github.com/sarugaku/resolvelib',
    inTreeStatus: 'No (upstream `src/pip/_vendor/resolvelib/LICENSE` reproduced verbatim below)'
  },
  {
    name: 'rich',
    kind: 'pip-vendor',
    version: '13.7.1 (pip vendor.txt; no __version__ in tree)',
    license: 'MIT',
    upstream: 'https://github.com/Textualize/rich',
    inTreeStatus:
      'Inline MIT notice in `_spinners.py` (`Sindre Sorhus`); upstream `src/pip/_vendor/rich/LICENSE` reproduced verbatim below'
  },
  {
    name: 'tenacity',
    kind: 'pip-vendor',
    version: '8.2.3 (pip vendor.txt; no __version__ in tree)',
    license: 'Apache-2.0',
    upstream: 'https://github.com/jd/tenacity',
    inTreeStatus:
      'Apache-2.0 header in `.py` files (`Julien Danjou`, `Elisey Zanko`, `Étienne Bersac`, `Joshua Harlow`, `Ray Holder`); upstream `src/pip/_vendor/tenacity/LICENSE` reproduced verbatim below'
  },
  {
    name: 'tomli',
    kind: 'pip-vendor',
    version: '2.0.1',
    license: 'MIT',
    upstream: 'https://github.com/hukkin/tomli',
    inTreeStatus:
      'SPDX header in `__init__.py` (`2021 Taneli Hukkinen`); upstream `src/pip/_vendor/tomli/LICENSE` reproduced verbatim below'
  },
  {
    name: 'truststore',
    kind: 'pip-vendor',
    version: '0.9.1',
    license: 'MIT',
    upstream: 'https://github.com/sethmlarson/truststore',
    inTreeStatus: 'No (upstream `src/pip/_vendor/truststore/LICENSE` reproduced verbatim below)'
  },
  {
    name: 'typing_extensions',
    kind: 'pip-vendor',
    version: '4.11.0 (pip vendor.txt; no __version__ in tree)',
    license: 'PSF-2.0',
    upstream: 'https://github.com/python/typing_extensions',
    inTreeStatus: 'No (upstream `src/pip/_vendor/typing_extensions.LICENSE` reproduced verbatim below)'
  },
  {
    name: 'urllib3',
    kind: 'pip-vendor',
    version: '1.26.18',
    license: 'MIT',
    upstream: 'https://github.com/urllib3/urllib3',
    inTreeStatus:
      'Copyright header in `contrib/securetransport.py` (`2015-2016 Will Bond`); upstream `src/pip/_vendor/urllib3/LICENSE.txt` reproduced verbatim below'
  },
  {
    name: 'six',
    kind: 'nested',
    version: '1.16.0',
    license: 'MIT',
    upstream: 'https://github.com/benjaminp/six',
    inTreeStatus:
      'Yes — full MIT text inline in `pip/_vendor/urllib3/packages/six.py` (`2010-2020 Benjamin Peterson`)'
  },
  {
    name: 'jaraco.text',
    kind: 'nested',
    version: 'unversioned in tree (functions in `pip/_internal/utils/_jaraco_text.py`; not in pip vendor.txt)',
    license: 'MIT',
    upstream: 'https://github.com/jaraco/jaraco.text',
    inTreeStatus:
      'Yes — full MIT text inline in `pip/_internal/utils/_jaraco_text.py` (`Copyright Jason R. Coombs`)'
  }
];

const PIP_VENDOR_LICENSE_SECTIONS = [
  {
    heading: 'cachecontrol (`0.14.0`) — `src/pip/_vendor/cachecontrol/LICENSE.txt`',
    file: 'cachecontrol__LICENSE.txt'
  },
  {
    heading: 'distlib (`0.3.8`) — `src/pip/_vendor/distlib/LICENSE.txt`',
    file: 'distlib__LICENSE.txt',
    note: 'In-tree `pip/_vendor/distlib/__init__.py` also carries: `Copyright (C) 2012-2023 Vinay Sajip. Licensed to the Python Software Foundation under a contributor agreement.`'
  },
  {
    heading: 'distro (`1.9.0`) — `src/pip/_vendor/distro/LICENSE`',
    file: 'distro__LICENSE'
  },
  {
    heading: 'idna (`3.7`) — `src/pip/_vendor/idna/LICENSE.md`',
    file: 'idna__LICENSE.md'
  },
  {
    heading: 'msgpack (`1.0.8`) — `src/pip/_vendor/msgpack/COPYING`',
    file: 'msgpack__COPYING'
  },
  {
    heading: 'packaging (`24.1`) — `src/pip/_vendor/packaging/LICENSE`',
    file: 'packaging__LICENSE'
  },
  {
    heading: 'packaging (`24.1`) — `src/pip/_vendor/packaging/LICENSE.APACHE`',
    file: 'packaging__LICENSE.APACHE'
  },
  {
    heading: 'packaging (`24.1`) — `src/pip/_vendor/packaging/LICENSE.BSD`',
    file: 'packaging__LICENSE.BSD'
  },
  {
    heading:
      'pkg_resources (`setuptools` `69.5.1` in `pip` `vendor.txt`) — `src/pip/_vendor/pkg_resources/LICENSE`',
    file: 'pkg_resources__LICENSE'
  },
  {
    heading: 'platformdirs (`4.2.1`) — `src/pip/_vendor/platformdirs/LICENSE`',
    file: 'platformdirs__LICENSE'
  },
  {
    heading: 'pygments (`2.17.2`) — `src/pip/_vendor/pygments/LICENSE`',
    file: 'pygments__LICENSE'
  },
  {
    heading: 'pyproject_hooks (`1.0.0`) — `src/pip/_vendor/pyproject_hooks/LICENSE`',
    file: 'pyproject_hooks__LICENSE'
  },
  {
    heading: 'requests (`2.32.3`) — `src/pip/_vendor/requests/LICENSE`',
    file: 'requests__LICENSE'
  },
  {
    heading: 'resolvelib (`1.0.1`) — `src/pip/_vendor/resolvelib/LICENSE`',
    file: 'resolvelib__LICENSE'
  },
  {
    heading: 'rich (`13.7.1` in `pip` `vendor.txt`) — `src/pip/_vendor/rich/LICENSE`',
    file: 'rich__LICENSE',
    note: 'In-tree `pip/_vendor/rich/_spinners.py` also includes an inline MIT notice for spinner definitions (`Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)`).'
  },
  {
    heading: 'tenacity (`8.2.3` in `pip` `vendor.txt`) — `src/pip/_vendor/tenacity/LICENSE`',
    file: 'tenacity__LICENSE'
  },
  {
    heading: 'tomli (`2.0.1`) — `src/pip/_vendor/tomli/LICENSE`',
    file: 'tomli__LICENSE'
  },
  {
    heading: 'truststore (`0.9.1`) — `src/pip/_vendor/truststore/LICENSE`',
    file: 'truststore__LICENSE'
  },
  {
    heading:
      'typing_extensions (`4.11.0` in `pip` `vendor.txt`) — `src/pip/_vendor/typing_extensions.LICENSE`',
    file: 'typing_extensions.LICENSE',
    identicalToMainLicense: 'cpython-3.12.7-LICENSE',
    identicalHeading: 'Python Runtime and Standard Library (`3.12.7`) — `LICENSE`'
  },
  {
    heading: 'urllib3 (`1.26.18`) — `src/pip/_vendor/urllib3/LICENSE.txt`',
    file: 'urllib3__LICENSE.txt',
    note: 'In-tree `pip/_vendor/urllib3/contrib/securetransport.py` also carries `Copyright 2015-2016 Will Bond`, and `pip/_vendor/urllib3/packages/six.py` carries its full MIT license text inline (`Copyright (c) 2010-2020 Benjamin Peterson`).'
  }
];

function normalizePkgKey(name) {
  return name.toLowerCase().replace(/[-_.]+/g, '_');
}

/**
 * Read a verbatim upstream license file (normalized to LF) and strip at most one
 * trailing LF so enclosing it in `['```text', body, '```'].join('\n')` preserves
 * the exact file text byte-for-byte inside the rendered markdown.
 */
function readVerbatimLicenseForFence(absPath) {
  const normalized = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
  return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
}

function readNormalizedVerbatimLicense(absPath) {
  return fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
}

function extractPythonModuleVersion(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, 'utf8');
  const match = text.match(
    /^__version__\s*(?::\s*[^=\r\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?['"]([^'"]+)['"]/m
  );
  return match ? match[1] : null;
}

function parseVendorTxtEntries(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/#.*$/, '').trim();
    const match = /^([A-Za-z0-9_.-]+)==([^\s;]+)/.exec(trimmed);
    if (match) {
      const rawPackageName = match[1];
      const rawKey = normalizePkgKey(rawPackageName);
      const vendorKey = VENDOR_TXT_KEY_ALIASES[rawKey] ?? rawKey;
      entries.push({
        vendorKey,
        rawPackageName,
        pinnedVersion: match[2]
      });
    }
  }
  return entries;
}

function parseVendorTxtFile(vendorTxtPath) {
  const map = new Map();
  if (!fs.existsSync(vendorTxtPath)) return map;
  for (const entry of parseVendorTxtEntries(fs.readFileSync(vendorTxtPath, 'utf8'))) {
    map.set(entry.vendorKey, entry.pinnedVersion);
  }
  return map;
}

/**
 * Cross-check the `pip/_vendor` libraries discovered in a CodeLLDB tree against
 * upstream `pip`'s `vendor.txt` pin list (`scripts/codelldb-notices/pip-24.1.2-vendor.txt`
 * by default). Disagreements (such as `certifi/__init__.py` `"2024.02.02"` vs
 * `vendor.txt` `certifi==2024.2.2`) are reported explicitly rather than smoothed over.
 *
 * @param {{ pipVendor: Array<{ name: string, version: string | null }> }} inventory
 * @param {string} [vendorTxtContent]
 */
export function crossCheckTreeAgainstVendorTxt(inventory, vendorTxtContent) {
  const rawText = vendorTxtContent ?? fs.readFileSync(PINNED_PIP_VENDOR_TXT_PATH, 'utf8');
  const pins = parseVendorTxtEntries(rawText);
  const pinsByKey = new Map(pins.map((p) => [p.vendorKey, p]));
  const seenKeys = new Set();

  const findings = [];
  for (const lib of inventory.pipVendor) {
    const key = normalizePkgKey(lib.name);
    seenKeys.add(key);
    const pin = pinsByKey.get(key) ?? null;

    if (!pin) {
      findings.push({
        name: lib.name,
        inTreeVersion: lib.version,
        vendorTxtPackage: null,
        vendorTxtVersion: null,
        status: /** @type {const} */ ('missing-from-vendor-txt')
      });
    } else if (lib.version === null) {
      findings.push({
        name: lib.name,
        inTreeVersion: null,
        vendorTxtPackage: pin.rawPackageName,
        vendorTxtVersion: pin.pinnedVersion,
        status: /** @type {const} */ ('resolved-from-vendor-txt')
      });
    } else if (lib.version === pin.pinnedVersion) {
      findings.push({
        name: lib.name,
        inTreeVersion: lib.version,
        vendorTxtPackage: pin.rawPackageName,
        vendorTxtVersion: pin.pinnedVersion,
        status: /** @type {const} */ ('match')
      });
    } else {
      findings.push({
        name: lib.name,
        inTreeVersion: lib.version,
        vendorTxtPackage: pin.rawPackageName,
        vendorTxtVersion: pin.pinnedVersion,
        status: /** @type {const} */ ('disagreement')
      });
    }
  }

  for (const pin of pins) {
    if (!seenKeys.has(pin.vendorKey)) {
      findings.push({
        name: pin.vendorKey,
        inTreeVersion: null,
        vendorTxtPackage: pin.rawPackageName,
        vendorTxtVersion: pin.pinnedVersion,
        status: /** @type {const} */ ('missing-from-tree')
      });
    }
  }

  return {
    pins,
    findings,
    exactMatches: findings.filter((f) => f.status === 'match'),
    disagreements: findings.filter((f) => f.status === 'disagreement'),
    resolvedFromVendorTxtOnly: findings.filter((f) => f.status === 'resolved-from-vendor-txt'),
    missingFromVendorTxt: findings.filter((f) => f.status === 'missing-from-vendor-txt'),
    missingFromTree: findings.filter((f) => f.status === 'missing-from-tree')
  };
}

function detectSitePackages(treeDir) {
  const winSp = path.join(treeDir, 'lldb', 'lib', 'site-packages');
  if (fs.existsSync(winSp)) {
    return { relPath: 'lldb/lib/site-packages', pythonMajorMinor: detectWinPythonMajorMinor(treeDir) };
  }
  const lldbLib = path.join(treeDir, 'lldb', 'lib');
  if (fs.existsSync(lldbLib)) {
    for (const entry of fs.readdirSync(lldbLib, { withFileTypes: true })) {
      const m = /^python(\d+\.\d+)$/.exec(entry.name);
      if (entry.isDirectory() && m) {
        const posixSp = path.join(lldbLib, entry.name, 'site-packages');
        if (fs.existsSync(posixSp)) {
          return { relPath: `lldb/lib/${entry.name}/site-packages`, pythonMajorMinor: m[1] };
        }
      }
    }
  }
  return { relPath: null, pythonMajorMinor: null };
}

function detectWinPythonMajorMinor(treeDir) {
  const binDir = path.join(treeDir, 'lldb', 'bin');
  if (!fs.existsSync(binDir)) return null;
  for (const name of fs.readdirSync(binDir)) {
    const m = /^python(\d)(\d{1,2})\.dll$/i.exec(name);
    if (m) return `${m[1]}.${m[2]}`;
  }
  return null;
}

function detectPythonPatchVersion(treeDir, pythonMajorMinor) {
  if (!pythonMajorMinor) return null;
  const escaped = pythonMajorMinor.replace('.', '\\.');
  const patchRx = new RegExp(`\\b(${escaped}\\.\\d+)\\b`);

  const posixPyDir = path.join(treeDir, 'lldb', 'lib', `python${pythonMajorMinor}`);
  if (fs.existsSync(posixPyDir)) {
    for (const name of fs.readdirSync(posixPyDir)) {
      if (name.startsWith('_sysconfigdata')) {
        const txt = fs.readFileSync(path.join(posixPyDir, name), 'utf8');
        const m = patchRx.exec(txt);
        if (m) return m[1];
      }
    }
  }

  const compact = pythonMajorMinor.replace('.', '');
  for (const rel of [
    `lldb/bin/python${compact}.dll`,
    `lldb/lib/libpython${compact}.so`,
    `lldb/lib/libpython${compact}.dylib`,
    `lldb/lib/libpython${pythonMajorMinor}.so`,
    `lldb/lib/libpython${pythonMajorMinor}.dylib`
  ]) {
    const full = path.join(treeDir, rel);
    if (!fs.existsSync(full)) continue;
    const buf = fs.readFileSync(full);
    const step = 4 * 1024 * 1024;
    for (let i = 0; i < buf.length; i += step - 64) {
      const slice = buf.subarray(i, Math.min(buf.length, i + step));
      const mAscii = patchRx.exec(slice.toString('latin1'));
      if (mAscii) return mAscii[1];
      const mUtf16 = patchRx.exec(slice.toString('utf16le'));
      if (mUtf16) return mUtf16[1];
    }
  }
  return null;
}

function inspectPackageVersion(pkgPath, pkgName, vendorTxtMap) {
  const fromVendorTxt = vendorTxtMap?.get(normalizePkgKey(pkgName));
  if (fromVendorTxt) return fromVendorTxt;

  const stat = fs.statSync(pkgPath);
  if (stat.isFile()) {
    return extractPythonModuleVersion(pkgPath);
  }

  const candidates = [
    '__init__.py',
    '__version__.py',
    '_version.py',
    'version.py',
    '__about__.py',
    'package_data.py',
    `${pkgName}.py`
  ];
  for (const candidate of candidates) {
    const ver = extractPythonModuleVersion(path.join(pkgPath, candidate));
    if (ver) return ver;
  }
  return null;
}

/**
 * Scan a vendored or staged CodeLLDB platform directory on disk.
 *
 * @param {string} treeDir
 * @param {'win32-x64'|'darwin-x64'|'darwin-arm64'|'linux-x64'|'linux-arm64'} platform
 */
export function inspectCodeLLDBTree(treeDir, platform) {
  let codelldbVersion = null;
  const versionJsonPath = path.join(treeDir, 'version.json');
  if (fs.existsSync(versionJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
      if (typeof parsed.version === 'string') codelldbVersion = parsed.version;
    } catch {
      codelldbVersion = null;
    }
  }

  const { relPath: sitePackagesRelPath, pythonMajorMinor } = detectSitePackages(treeDir);
  const pythonVersion = detectPythonPatchVersion(treeDir, pythonMajorMinor);

  const sitePackages = [];
  let pipVersion = null;
  let hasInTreeVendorTxt = false;
  const pipVendor = [];
  const nestedVendored = [];

  if (sitePackagesRelPath) {
    const spDir = path.join(treeDir, sitePackagesRelPath);
    for (const entry of fs.readdirSync(spDir, { withFileTypes: true })) {
      if (
        entry.name === '__pycache__' ||
        entry.name.startsWith('.') ||
        /\.(dist-info|egg-info|pth)$/i.test(entry.name) ||
        entry.name.endsWith('.pyc')
      ) {
        continue;
      }
      if (!entry.isDirectory() && !entry.name.endsWith('.py')) continue;
      const name = entry.isFile() ? entry.name.replace(/\.py$/, '') : entry.name;
      const version = inspectPackageVersion(path.join(spDir, entry.name), name, null);
      sitePackages.push({ name, version });
      if (name === 'pip') pipVersion = version;
    }
    sitePackages.sort((a, b) => a.name.localeCompare(b.name));

    const vendorDir = path.join(spDir, 'pip', '_vendor');
    if (fs.existsSync(vendorDir)) {
      const inTreeVendorTxtPath = path.join(vendorDir, 'vendor.txt');
      hasInTreeVendorTxt = fs.existsSync(inTreeVendorTxtPath);
      const vendorTxtMap = parseVendorTxtFile(inTreeVendorTxtPath);
      for (const entry of fs.readdirSync(vendorDir, { withFileTypes: true })) {
        if (
          entry.name === '__init__.py' ||
          entry.name === '__pycache__' ||
          entry.name === 'vendor.txt' ||
          entry.name.startsWith('.') ||
          entry.name.endsWith('.pyc')
        ) {
          continue;
        }
        if (!entry.isDirectory() && !entry.name.endsWith('.py')) continue;
        const name = entry.isFile() ? entry.name.replace(/\.py$/, '') : entry.name;
        const version = inspectPackageVersion(path.join(vendorDir, entry.name), name, vendorTxtMap);
        pipVendor.push({ name, version });

        if (entry.isDirectory()) {
          const packagesSubdir = path.join(vendorDir, entry.name, 'packages');
          if (fs.existsSync(packagesSubdir)) {
            for (const sub of fs.readdirSync(packagesSubdir, { withFileTypes: true })) {
              if (sub.name === '__init__.py' || sub.name === '__pycache__' || sub.name === 'backports') {
                continue;
              }
              if (!sub.isDirectory() && !sub.name.endsWith('.py')) continue;
              const subName = sub.isFile() ? sub.name.replace(/\.py$/, '') : sub.name;
              const subVer = inspectPackageVersion(path.join(packagesSubdir, sub.name), subName, null);
              nestedVendored.push({ name: subName, version: subVer });
            }
          }
        }
      }
      pipVendor.sort((a, b) => a.name.localeCompare(b.name));
    }

    const jaracoPath = path.join(spDir, 'pip', '_internal', 'utils', '_jaraco_text.py');
    if (fs.existsSync(jaracoPath)) {
      nestedVendored.push({ name: 'jaraco.text', version: extractPythonModuleVersion(jaracoPath) });
    }
    nestedVendored.sort((a, b) => a.name.localeCompare(b.name));
  }

  const windowsDlls = [];
  for (const relDir of ['adapter', 'lldb/bin', 'lldb/DLLs']) {
    const absDir = path.join(treeDir, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.dll$/i.test(entry.name)) continue;
      if (/^(liblldb|python3\d*)\.dll$/i.test(entry.name)) continue;
      windowsDlls.push(entry.name);
    }
  }
  windowsDlls.sort((a, b) => a.localeCompare(b));

  return {
    platform,
    treeDir,
    codelldbVersion,
    pythonMajorMinor,
    pythonVersion,
    sitePackagesRelPath,
    sitePackages,
    pipVersion,
    hasInTreeVendorTxt,
    pipVendor,
    nestedVendored,
    windowsDlls
  };
}

/**
 * Parse markdown inventory table rows whose first column is `` `<name>` ``.
 *
 * @param {string} noticesText
 */
export function parseNoticeInventoryRows(noticesText) {
  const rows = [];
  for (const line of noticesText.split(/\r?\n/)) {
    const match = /^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/.exec(
      line
    );
    if (match) {
      rows.push({
        name: match[1].trim(),
        version: match[2].trim(),
        license: match[3].trim(),
        upstream: match[4].trim(),
        inTreeStatus: match[5].trim()
      });
    }
  }
  return rows;
}

function parseSectionRows(noticesText, headingText) {
  const idx = noticesText.indexOf(headingText);
  if (idx === -1) return [];
  const rest = noticesText.slice(idx + headingText.length);
  const nextHeading = rest.search(/\n###? /);
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  return parseNoticeInventoryRows(section);
}

function readPinnedCodeLLDBVersion(root) {
  const manifestPath = path.join(root, 'packages', 'codelldb-common', 'vendor-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return manifest.codelldb.version;
}

/**
 * Render the complete `THIRD-PARTY-NOTICES` text for one platform.
 *
 * @param {'win32-x64'|'darwin-x64'|'darwin-arm64'|'linux-x64'|'linux-arm64'} platform
 * @param {{ root?: string, codelldbVersion?: string }} [options]
 */
export function renderThirdPartyNotices(platform, options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const codelldbVersion = options.codelldbVersion ?? readPinnedCodeLLDBVersion(root);
  if (codelldbVersion !== '1.12.3') {
    throw new Error('Review CodeLLDB license sources and native inventory for ' + codelldbVersion);
  }
  const isWin = platform === 'win32-x64';
  const isDarwin = platform.startsWith('darwin-');
  const sitePackagesPath = isWin ? 'lldb/lib/site-packages' : 'lldb/lib/python3.12/site-packages';
  const certifiPath = `${sitePackagesPath}/pip/_vendor/certifi`;
  const stdlibPath = isWin ? 'lldb/lib' : 'lldb/lib/python3.12';
  const codelldbBinaryPath = isWin ? 'adapter/codelldb.exe' : 'adapter/codelldb';

  const codelldbLicense = readVerbatimLicenseForFence(path.join(LICENSES_DIR, 'codelldb-1.12.3-LICENSE'));
  const licenseBlock = (file) => [
    '### ' + file, '', '```text', readVerbatimLicenseForFence(path.join(LICENSES_DIR, file)), '```', ''
  ];
  const cpythonLicense = readVerbatimLicenseForFence(path.join(LICENSES_DIR, 'cpython-3.12.7-LICENSE'));
  const pipLicense = readVerbatimLicenseForFence(path.join(LICENSES_DIR, 'pip-24.1.2-LICENSE.txt'));
  const certifiUpstreamLicense = readVerbatimLicenseForFence(
    path.join(PIP_VENDOR_LICENSES_DIR, 'certifi__LICENSE')
  );


  const coreRows = [
    {
      name: 'CodeLLDB',
      version: codelldbVersion,
      license: 'MIT',
      upstream: 'https://github.com/vadimcn/codelldb',
      inTreeStatus: 'No (`adapter/`, `lang_support/`; upstream `LICENSE` reproduced verbatim below)'
    },
    {
      name: 'LLDB / LLVM',
      version: '22.1.8-codelldb',
      license: 'Apache-2.0 WITH LLVM-exception',
      upstream: 'https://github.com/llvm/llvm-project',
      inTreeStatus: isDarwin
        ? 'SPDX header in `lldb/lib/lldb-python/lldb/macosx/heap/heap_find.cpp` only; full Apache-2.0 + LLVM-exception text reproduced verbatim below'
        : 'No (`lldb/bin/`, `lldb/lib/`; full Apache-2.0 + LLVM-exception text reproduced verbatim below)'
    },
    {
      name: 'Python',
      version: '3.12.7',
      license: 'PSF-2.0',
      upstream: 'https://github.com/python/cpython',
      inTreeStatus: `Embedded copyright table in Python library; \`${stdlibPath}/optparse.py\` (BSD-3-Clause) and \`${stdlibPath}/profile.py\` + \`pstats.py\` (Apache-2.0 header) inline; upstream CPython \`v3.12.7\` \`LICENSE\` reproduced verbatim below`
    },
    {
      name: 'libexpat',
      version: '2.6.3',
      license: 'MIT',
      upstream: 'https://github.com/libexpat/libexpat',
      inTreeStatus: isWin
        ? 'No (version marker `expat_2.6.3` in `lldb/DLLs/pyexpat.pyd` and `_elementtree.pyd`)'
        : 'No (version marker `expat_2.6.3` in `lldb/lib/libpython312`)'
    }
  ];

  if (!isDarwin) {
    coreRows.push({
      name: 'zlib',
      version: '1.2.13',
      license: 'Zlib',
      upstream: 'https://zlib.net/',
      inTreeStatus: isWin
        ? 'No (version marker `1.2.13` in `lldb/bin/python312.dll`)'
        : 'Copyright string `deflate 1.2.13 Copyright 1995-2022 Jean-loup Gailly and Mark Adler` in `lldb/lib/libpython312.so`'
    });
  }

  if (isWin) {
    coreRows.push(
      {
        name: 'bzip2 / libbzip2',
        version: '1.0.8',
        license: 'bzip2 (see LICENSE below)',
        upstream: 'https://sourceware.org/bzip2/',
        inTreeStatus:
          'No (version marker `1.0.8, 13-Jul-2019` in `lldb/DLLs/_bz2.pyd`; upstream `bzip2` `1.0.8` `LICENSE` reproduced verbatim below)'
      },
      {
        name: 'OpenSSL',
        version: '3.0.15',
        license: 'Apache-2.0',
        upstream: 'https://github.com/openssl/openssl',
        inTreeStatus:
          'PE copyright `Copyright 1998-2024 The OpenSSL Authors. All rights reserved.` in `lldb/DLLs/libcrypto-3-x64.dll` and `lldb/DLLs/libssl-3-x64.dll`'
      },
      {
        name: 'libffi',
        version: '3.4.4 (get_externals.bat pin only)',
        license: 'MIT',
        upstream: 'https://github.com/libffi/libffi',
        inTreeStatus: 'No (`lldb/DLLs/libffi-8.dll`)'
      },
      {
        name: 'mpdecimal',
        version: '2.5.1',
        license: 'BSD-2-Clause',
        upstream: 'https://www.bytereef.org/mpdecimal/',
        inTreeStatus: 'No (version marker `2.5.1` in `lldb/DLLs/_decimal.pyd`)'
      },
      {
        name: 'liblzma',
        version: '5.2.5 (get_externals.bat pin only)',
        license: 'Public domain (liblzma)',
        upstream: 'https://tukaani.org/xz/',
        inTreeStatus: 'No (`lldb/DLLs/_lzma.pyd`)'
      },
      {
        name: 'Microsoft Visual C++ Runtime',
        version: '14.51.36247.0',
        license: 'Microsoft proprietary redistributable (license text not in tree)',
        upstream: 'https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist',
        inTreeStatus:
          'PE copyright `© Microsoft Corporation. All rights reserved.` in `lldb/bin/msvcp140.dll`, `vcruntime140.dll`, `vcruntime140_1.dll`, `vcruntime140_threads.dll`'
      },
      {
        name: 'Microsoft DIA SDK',
        version: '14.51.36256.0',
        license: 'Microsoft proprietary redistributable (license text not in tree)',
        upstream:
          'https://learn.microsoft.com/en-us/visualstudio/debugger/debug-interface-access/debug-interface-access-sdk',
        inTreeStatus: 'PE copyright `© Microsoft Corporation. All rights reserved.` in `adapter/msdia140.dll`'
      }
    );
  }

  const formatRows = (rows) =>
    rows
      .map((r) => `| \`${r.name}\` | ${r.version} | ${r.license} | ${r.upstream} | ${r.inTreeStatus} |`)
      .join('\n');

  const lines = [
    `# Third-Party Notices — CodeLLDB Payload (${PLATFORM_LABELS[platform]})`,
    '',
    `This file accompanies the unmodified CodeLLDB \`${codelldbVersion}\` release payload for ${PLATFORM_LABELS[platform]} redistributed in \`@debugmcp/codelldb-${platform}\` (and in the \`debugmcp/mcp-debugger\` container image on Linux or optional fat CLI bundles).`,
    '',
    'The packaging metadata in this npm package is MIT-licensed (see `LICENSE`). The redistributed CodeLLDB payload contains the third-party components inventoried below.',
    '',
    '## Component Inventory',
    '',
    '### Core Runtime and Native Libraries',
    '',
    '| Component | Version | License | Upstream URL | License Text Already in Tree |',
    '| --- | --- | --- | --- | --- |',
    formatRows(coreRows),
    '',
    'The LLDB binaries identify themselves as 22.1.8-codelldb. Both license files below come from llvmorg-22.1.8. The exact fork revision is unconfirmed.',
    'LLDB binaries contain libxml2 references. The version and linkage are unconfirmed and its license text is not included (https://gitlab.gnome.org/GNOME/libxml2).',
    ...(isWin ? [
      '',
      'lldb/bin/python312.dll contains 1.2.13 for zlib. CPython 3.12.7 PCbuild/get_externals.bat pins zlib 1.3.1. Both texts follow. The build pin alone does not establish the linked version.',
      'The same script pins SQLite 3.45.3.0 and Tcl/Tk 8.6.13.0. No corresponding modules or DLLs were found in this payload. SQLite is public domain (https://sqlite.org/copyright.html).'
    ] : []),
    '',
    `Note on \`${codelldbBinaryPath}\`: CodeLLDB's compiled adapter binary is covered by CodeLLDB's \`LICENSE\` file (reproduced verbatim below) and upstream's notices at https://github.com/vadimcn/codelldb (\`v${codelldbVersion}\`). Upstream \`Cargo.lock\` contains no license metadata for statically linked Rust crates, so individual crate licenses are not listed here.`,
    '',
    `### pip and Vendored Python Libraries (\`${sitePackagesPath}/pip/\`)`,
    '',
    '| Component | Version | License | Upstream URL | License Text Already in Tree |',
    '| --- | --- | --- | --- | --- |',
    formatRows(PIP_COMPONENTS),
    '',
    '## Mozilla Public License 2.0 Notice (`certifi`)',
    '',
    `The \`certifi\` package (\`2024.02.02\` in \`certifi/__init__.py\`; pinned as \`certifi==2024.2.2\` in \`pip\` \`24.1.2\` \`vendor.txt\`), located at \`${certifiPath}/\` inside this package (\`__init__.py\`, \`__main__.py\`, \`core.py\`, and the Mozilla CA certificate bundle \`cacert.pem\`), is governed by the **Mozilla Public License, v. 2.0 (MPL-2.0)**.`,
    '',
    '- **MPL 2.0 license copy**: You can obtain a copy of the Mozilla Public License, v. 2.0 at https://mozilla.org/MPL/2.0/.',
    '- **Modification status in this distribution**: All `certifi` files in this distribution are **unmodified** from upstream `certifi` `2024.02.02` as vendored by `pip` `24.1.2` (note: upstream `certifi`\'s own `LICENSE` file below states that `certifi` itself packages a modified conversion of Mozilla\'s `certdata.txt`).',
    `- **Source Code Form availability**: \`certifi\` is pure Python plus PEM certificate data and is shipped directly in **Source Code Form** at \`${certifiPath}/\` within this package (the distributed files are themselves the Source Code Form). Upstream source is also available at https://github.com/certifi/python-certifi (release tag \`2024.02.02\`).`,
    '',
    'Upstream `src/pip/_vendor/certifi/LICENSE` (from `pip` `24.1.2`):',
    '',
    '```text',
    certifiUpstreamLicense,
    '```',
    '',
    '## Verbatim Upstream License Texts',
    '',
    `### CodeLLDB (\`${codelldbVersion}\`) — \`LICENSE\``,
    '',
    '```text',
    codelldbLicense,
    '```',
    '',
    ...licenseBlock('MPL-2.0.txt'),
    ...licenseBlock('llvm-22.1.8-lldb-LICENSE.TXT'),
    ...licenseBlock('llvm-22.1.8-llvm-LICENSE.TXT'),
    ...licenseBlock('expat-2.6.3-COPYING'),
    ...(!isDarwin ? licenseBlock('zlib-1.2.13-LICENSE') : []),
    '### Python Runtime and Standard Library (`3.12.7`) — `LICENSE`',
    '',
    `Note: In addition to \`LICENSE\` below, \`${stdlibPath}/optparse.py\` carries its \`BSD-3-Clause\` notice inline and \`${stdlibPath}/profile.py\` / \`pstats.py\` carry their \`Apache-2.0\` notice header inline in the tree.`,
    '',
    '```text',
    cpythonLicense,
    '```',
    '',
    '### pip (`24.1.2`) — `LICENSE.txt`',
    '',
    '```text',
    pipLicense,
    '```'
  ];

  for (const section of PIP_VENDOR_LICENSE_SECTIONS) {
    const vendorLicensePath = path.join(PIP_VENDOR_LICENSES_DIR, section.file);
    lines.push('', `### ${section.heading}`);
    if (section.note) {
      lines.push('', section.note);
    }
    if (section.identicalToMainLicense) {
      const mainLicensePath = path.join(LICENSES_DIR, section.identicalToMainLicense);
      if (
        readNormalizedVerbatimLicense(vendorLicensePath) !==
        readNormalizedVerbatimLicense(mainLicensePath)
      ) {
        throw new Error(
          `Expected ${section.file} to be identical to ${section.identicalToMainLicense}; reproduce both separately.`
        );
      }
      lines.push(
        '',
        `Upstream \`src/pip/_vendor/${section.file}\` is byte-for-byte identical to CPython \`v3.12.7\` \`LICENSE\` reproduced verbatim under **${section.identicalHeading}** above (verified by \`scripts/check-codelldb-notices.mjs\`).`
      );
    } else {
      const body = readVerbatimLicenseForFence(vendorLicensePath);
      lines.push('', '```text', body, '```');
    }
  }

  if (isWin) {
    lines.push(
      '',
      ...licenseBlock('bzip2-1.0.8-LICENSE'),
      ...licenseBlock('openssl-3.0.15-LICENSE.txt'),
      ...licenseBlock('libffi-3.4.4-LICENSE'),
      ...licenseBlock('xz-5.2.5-COPYING'),
      ...licenseBlock('cpython-3.12.7-libmpdec-LICENSE'),
      ...licenseBlock('zlib-1.3.1-LICENSE'),
      '### Windows Microsoft Redistributable Libraries (PE Metadata in Tree)',
      '',
      'The Microsoft runtime and DIA DLLs listed above are redistributable subject to Microsoft terms at https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution.'
    );
  }

  lines.push('');
  return lines.join('\n');
}

function checkStaticNoticeInvariants(noticesText, platform, expectedCodeLLDBVersion) {
  const expected = renderThirdPartyNotices(platform, { codelldbVersion: expectedCodeLLDBVersion });
  if (noticesText === expected) return [];
  const lines = noticesText.split('\n');
  const first = expected.split('\n').find((line, i) => line !== lines[i]);
  return [platform + ': stale THIRD-PARTY-NOTICES. Run with --write. Expected ' + (first ?? 'end of file')];
}

/**
 * Verify a `THIRD-PARTY-NOTICES` text against an actual scanned CodeLLDB tree
 * and `scripts/codelldb-notices/pip-24.1.2-vendor.txt`.
 *
 * @param {string} noticesText
 * @param {ReturnType<typeof inspectCodeLLDBTree>} inventory
 * @param {string} expectedCodeLLDBVersion
 * @returns {string[]}
 */
export function checkNoticesTextAgainstTree(noticesText, inventory, expectedCodeLLDBVersion) {
  const { platform } = inventory;
  const problems = checkStaticNoticeInvariants(noticesText, platform, expectedCodeLLDBVersion);

  if (inventory.codelldbVersion && inventory.codelldbVersion !== expectedCodeLLDBVersion) {
    problems.push(
      `${platform}: vendored version.json has ${inventory.codelldbVersion}, expected ${expectedCodeLLDBVersion}`
    );
  }

  const allRows = parseNoticeInventoryRows(noticesText);
  const rowsByKey = new Map(allRows.map((r) => [normalizePkgKey(r.name), r]));

  const pythonRow = rowsByKey.get('python');
  if (pythonRow) {
    if (inventory.pythonVersion && pythonRow.version !== inventory.pythonVersion) {
      problems.push(
        `${platform}: THIRD-PARTY-NOTICES lists Python ${pythonRow.version}, but tree has ${inventory.pythonVersion}`
      );
    } else if (
      !inventory.pythonVersion &&
      inventory.pythonMajorMinor &&
      !pythonRow.version.startsWith(`${inventory.pythonMajorMinor}.`)
    ) {
      problems.push(
        `${platform}: THIRD-PARTY-NOTICES lists Python ${pythonRow.version}, incompatible with tree Python ${inventory.pythonMajorMinor}`
      );
    }
  }

  if (!inventory.sitePackagesRelPath) {
    problems.push(`${platform}: could not locate site-packages directory in ${inventory.treeDir}`);
    return problems;
  }

  for (const sp of inventory.sitePackages) {
    const row = rowsByKey.get(normalizePkgKey(sp.name));
    if (!row) {
      problems.push(
        `${platform}: site-packages contains '${sp.name}' (${sp.version ?? 'unversioned'}) which is not listed in THIRD-PARTY-NOTICES`
      );
    } else if (sp.version && row.version !== sp.version) {
      problems.push(
        `${platform}: site-packages '${sp.name}' is version ${sp.version} on disk, but THIRD-PARTY-NOTICES lists ${row.version}`
      );
    }
  }

  if (inventory.pipVersion && inventory.pipVersion !== PINNED_PIP_VERSION) {
    problems.push(
      `${platform}: bundled pip is ${inventory.pipVersion}, which does not match pinned scripts/codelldb-notices/pip-${PINNED_PIP_VERSION}-vendor.txt`
    );
  }

  const usePinnedVendorTxt = !inventory.hasInTreeVendorTxt && inventory.pipVersion === PINNED_PIP_VERSION;
  const crossCheck = usePinnedVendorTxt ? crossCheckTreeAgainstVendorTxt(inventory) : null;
  const findingByKey = new Map(
    (crossCheck?.findings ?? []).map((f) => [normalizePkgKey(f.name), f])
  );

  if (crossCheck) {
    for (const missing of crossCheck.missingFromVendorTxt) {
      problems.push(
        `${platform}: pip/_vendor contains '${missing.name}' (${missing.inTreeVersion ?? 'unversioned'}) which is not present in pip-${PINNED_PIP_VERSION}-vendor.txt`
      );
    }
    for (const missing of crossCheck.missingFromTree) {
      problems.push(
        `${platform}: pip-${PINNED_PIP_VERSION}-vendor.txt lists '${missing.vendorTxtPackage}==${missing.vendorTxtVersion}' ('${missing.name}'), which is not present in pip/_vendor`
      );
    }
  }

  for (const lib of inventory.pipVendor) {
    const key = normalizePkgKey(lib.name);
    const row = rowsByKey.get(key);
    if (!row) {
      problems.push(
        `${platform}: pip/_vendor contains '${lib.name}' (${lib.version ?? 'unversioned'}) which is not listed in THIRD-PARTY-NOTICES`
      );
      continue;
    }

    const finding = findingByKey.get(key);
    if (finding) {
      if (finding.status === 'match') {
        if (row.version !== lib.version) {
          problems.push(
            `${platform}: pip/_vendor '${lib.name}' is version ${lib.version} on disk (and in vendor.txt), but THIRD-PARTY-NOTICES lists '${row.version}'`
          );
        }
      } else if (finding.status === 'disagreement') {
        if (
          !row.version.startsWith(`${finding.inTreeVersion} (`) ||
          !row.version.includes(`pip vendor.txt: ${finding.vendorTxtVersion}`)
        ) {
          problems.push(
            `${platform}: pip/_vendor '${lib.name}' disagrees between tree (${finding.inTreeVersion}) and vendor.txt (${finding.vendorTxtVersion}); THIRD-PARTY-NOTICES must report both instead of '${row.version}'`
          );
        }
      } else if (finding.status === 'resolved-from-vendor-txt') {
        if (
          !row.version.startsWith(`${finding.vendorTxtVersion} (`) ||
          !row.version.includes('no __version__ in tree')
        ) {
          problems.push(
            `${platform}: pip/_vendor '${lib.name}' has no __version__ in tree and is pinned to ${finding.vendorTxtVersion} in vendor.txt; expected notice version to report both, got '${row.version}'`
          );
        }
      }
      continue;
    }

    if (lib.version !== null) {
      if (row.version !== lib.version && !row.version.startsWith(`${lib.version} (`)) {
        problems.push(
          `${platform}: pip/_vendor '${lib.name}' is version ${lib.version} on disk, but THIRD-PARTY-NOTICES lists '${row.version}'`
        );
      }
    } else if (!row.version.includes('no __version__ in tree') && !row.version.startsWith('unversioned in tree')) {
      problems.push(
        `${platform}: pip/_vendor '${lib.name}' has no __version__/vendor.txt in tree, expected notice version to state 'no __version__ in tree', got '${row.version}'`
      );
    }
  }

  const pipSectionRows = parseSectionRows(noticesText, '### pip and Vendored Python Libraries');
  const presentPythonKeys = new Set([
    ...inventory.sitePackages.map((p) => normalizePkgKey(p.name)),
    ...inventory.pipVendor.map((p) => normalizePkgKey(p.name)),
    ...inventory.nestedVendored.map((p) => normalizePkgKey(p.name))
  ]);
  for (const row of pipSectionRows) {
    if (!presentPythonKeys.has(normalizePkgKey(row.name))) {
      problems.push(
        `${platform}: THIRD-PARTY-NOTICES lists Python library '${row.name}', which is not present in ${inventory.sitePackagesRelPath}`
      );
    }
  }

  for (const nested of inventory.nestedVendored) {
    const row = rowsByKey.get(normalizePkgKey(nested.name));
    if (!row) {
      problems.push(
        `${platform}: nested vendored module '${nested.name}' is not listed in THIRD-PARTY-NOTICES`
      );
    } else if (nested.version && row.version !== nested.version) {
      problems.push(
        `${platform}: nested vendored module '${nested.name}' is version ${nested.version} on disk, but THIRD-PARTY-NOTICES lists '${row.version}'`
      );
    }
  }

  if (inventory.sitePackagesRelPath && !noticesText.includes(inventory.sitePackagesRelPath + '/pip/_vendor/certifi')) {
    problems.push(platform + ': certifi source location differs from the vendored tree');
  }

  for (const dll of inventory.windowsDlls) {
    if (!noticesText.includes(dll)) {
      problems.push(`${platform}: bundled Windows DLL '${dll}' is not mentioned in THIRD-PARTY-NOTICES`);
    }
  }

  return problems;
}

/**
 * Verify one platform package's manifest, `THIRD-PARTY-NOTICES`, and (when
 * present or required) its vendored/staged payload directory.
 *
 * @param {{ root: string, platform: 'win32-x64'|'darwin-x64'|'darwin-arm64'|'linux-x64'|'linux-arm64', treeDir?: string, requireTree?: boolean }} options
 * @returns {string[]}
 */
export function checkPlatformNotices({ root, platform, treeDir, requireTree = false }) {
  const problems = [];
  const expectedVersion = readPinnedCodeLLDBVersion(root);
  const pkgDir = path.join(root, 'packages', `codelldb-${platform}`);
  const pkgJsonPath = path.join(pkgDir, 'package.json');

  if (!fs.existsSync(pkgJsonPath)) {
    problems.push(`${platform}: missing ${pkgJsonPath}`);
    return problems;
  }

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  if (!Array.isArray(pkg.files) || !pkg.files.includes('THIRD-PARTY-NOTICES')) {
    problems.push(`packages/codelldb-${platform}/package.json: "files" must include "THIRD-PARTY-NOTICES"`);
  }

  const noticesPath = path.join(pkgDir, 'THIRD-PARTY-NOTICES');
  if (!fs.existsSync(noticesPath)) {
    problems.push(`packages/codelldb-${platform}/THIRD-PARTY-NOTICES does not exist`);
    return problems;
  }

  const noticesText = fs.readFileSync(noticesPath, 'utf8');
  const candidateTree =
    treeDir ?? path.join(root, 'packages', 'codelldb-common', 'vendor', 'codelldb', platform);
  const hasTree = fs.existsSync(path.join(candidateTree, 'version.json'));

  if (requireTree && !hasTree) {
    problems.push(`${platform}: expected vendored/staged CodeLLDB tree at ${candidateTree}`);
    return problems;
  }

  if (hasTree) {
    const digest = nativeDigest(candidateTree);
    if (digest !== NATIVE_DIGESTS[platform]) {
      problems.push(platform + ': review native binaries and notices, observed SHA-256 ' + digest);
    }
    const inventory = inspectCodeLLDBTree(candidateTree, platform);
    problems.push(...checkNoticesTextAgainstTree(noticesText, inventory, expectedVersion));
  } else {
    problems.push(...checkStaticNoticeInvariants(noticesText, platform, expectedVersion));
  }

  return problems;
}

/**
 * Verify all five CodeLLDB platform packages, plus Dockerfile and CLI bundle
 * inclusion hooks, and every vendored platform tree present on disk.
 *
 * @param {{ root?: string, platforms?: readonly ('win32-x64'|'darwin-x64'|'darwin-arm64'|'linux-x64'|'linux-arm64')[], requireVendor?: boolean }} [options]
 */
export function checkAllCodeLLDBNotices(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const platforms = options.platforms ?? SUPPORTED_PLATFORMS;
  const requireVendor = options.requireVendor ?? false;
  const problems = [];
  const checkedTrees = [];

  for (const platform of platforms) {
    const vendorTree = path.join(root, 'packages', 'codelldb-common', 'vendor', 'codelldb', platform);
    if (fs.existsSync(path.join(vendorTree, 'version.json'))) {
      checkedTrees.push(platform);
    }
    problems.push(
      ...checkPlatformNotices({
        root,
        platform,
        treeDir: vendorTree,
        requireTree: requireVendor
      })
    );
  }

  const dockerfilePath = path.join(root, 'Dockerfile');
  if (fs.existsSync(dockerfilePath)) {
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    if (!dockerfile.includes('THIRD-PARTY-NOTICES')) {
      problems.push('Dockerfile does not copy THIRD-PARTY-NOTICES alongside the vendored CodeLLDB payload');
    }
  }

  const bundleCliPath = path.join(root, 'packages', 'mcp-debugger', 'scripts', 'bundle-cli.js');
  if (fs.existsSync(bundleCliPath)) {
    const bundleCli = fs.readFileSync(bundleCliPath, 'utf8');
    if (!bundleCli.includes('THIRD-PARTY-NOTICES')) {
      problems.push(
        'packages/mcp-debugger/scripts/bundle-cli.js does not copy THIRD-PARTY-NOTICES when CODELLDB_PACKAGE_PLATFORMS bundles CodeLLDB'
      );
    }
  }

  return { problems, checkedTrees };
}

function writeAllNotices(root, platforms) {
  const codelldbVersion = readPinnedCodeLLDBVersion(root);
  for (const platform of platforms) {
    const noticesPath = path.join(root, 'packages', `codelldb-${platform}`, 'THIRD-PARTY-NOTICES');
    const content = renderThirdPartyNotices(platform, { root, codelldbVersion });
    fs.writeFileSync(noticesPath, content, 'utf8');
    console.log(`[codelldb-notices] Wrote packages/codelldb-${platform}/THIRD-PARTY-NOTICES`);
  }
}

function parseCliArgs(argv) {
  let write = false;
  let requireVendor = false;
  let root = DEFAULT_ROOT;
  const platforms = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--write') {
      write = true;
    } else if (arg === '--require-vendor') {
      requireVendor = true;
    } else if (arg === '--root') {
      root = path.resolve(argv[++i]);
    } else if (arg === '--platform') {
      platforms.push(argv[++i]);
    } else if (SUPPORTED_PLATFORMS.includes(/** @type {any} */ (arg))) {
      platforms.push(arg);
    } else {
      throw new Error(
        `Unknown argument '${arg}'. Usage: node scripts/check-codelldb-notices.mjs [--write] [--require-vendor] [--root <dir>] [platform...]`
      );
    }
  }

  for (const p of platforms) {
    if (!SUPPORTED_PLATFORMS.includes(/** @type {any} */ (p))) {
      throw new Error(`Unsupported platform '${p}' (expected one of: ${SUPPORTED_PLATFORMS.join(', ')})`);
    }
  }

  return {
    write,
    requireVendor,
    root,
    platforms: platforms.length > 0 ? /** @type {any} */ (platforms) : SUPPORTED_PLATFORMS
  };
}

if (isMain(import.meta.url)) {
  try {
    const { write, requireVendor, root, platforms } = parseCliArgs(process.argv.slice(2));
    if (write) {
      writeAllNotices(root, platforms);
    }
    const { problems, checkedTrees } = checkAllCodeLLDBNotices({
      root,
      platforms,
      requireVendor
    });
    if (problems.length > 0) {
      console.error(`CodeLLDB third-party notices check failed (${problems.length} problem(s)):`);
      for (const problem of problems) {
        console.error(`  - ${problem}`);
      }
      console.error(
        'Update PIP_COMPONENTS / core inventory in scripts/check-codelldb-notices.mjs and regenerate with: node scripts/check-codelldb-notices.mjs --write'
      );
      process.exit(1);
    }
    console.log(
      `CodeLLDB third-party notices OK (${platforms.length} platform package(s) verified; ` +
        `${checkedTrees.length} vendored tree(s) checked on disk: ${checkedTrees.join(', ') || 'none'}).`
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
