/**
 * Tests for `scripts/check-codelldb-notices.mjs`:
 *
 * Verifies that each `@debugmcp/codelldb-<platform>` package (plus Docker and
 * CLI fat-bundle paths) ships an accurate `THIRD-PARTY-NOTICES` file covering
 * every component in the vendored CodeLLDB tree — including Python, pip, every
 * library under `pip/_vendor` cross-checked against upstream `pip` `vendor.txt`
 * (with `certifi` under MPL-2.0 and its Section 3 source-form notice), LLDB/LLVM,
 * bzip2, other CPython native C libraries, and Windows runtime DLLs — using
 * verbatim upstream license files with zero guessed licenses, and that the check
 * fails whenever a component, version, or verbatim text drifts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_PLATFORMS,
  checkAllCodeLLDBNotices,
  checkNoticesTextAgainstTree,
  checkPlatformNotices,
  crossCheckTreeAgainstVendorTxt,
  inspectCodeLLDBTree,
  parseNoticeInventoryRows,
  renderThirdPartyNotices,
  type CodeLLDBPlatform
} from '../../../scripts/check-codelldb-notices.mjs';
import { materializePackage } from '../../../scripts/materialize-docker-packages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-codelldb-notices.mjs');
const VENDOR_ROOT = path.join(ROOT, 'packages', 'codelldb-common', 'vendor', 'codelldb');

const PINNED_VERSION = (
  JSON.parse(
    fs.readFileSync(path.join(ROOT, 'packages', 'codelldb-common', 'vendor-manifest.json'), 'utf8')
  ) as { codelldb: { version: string } }
).codelldb.version;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function readLf(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function listFilesRecursive(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Create a minimal synthetic vendored CodeLLDB tree matching the real layout. */
function createSyntheticVendorTree(
  baseDir: string,
  platform: CodeLLDBPlatform,
  overrides?: {
    codelldbVersion?: string;
    pipVersion?: string;
    vendorLibs?: Record<string, string | null>;
    vendorTxt?: string;
    extraSitePackages?: Record<string, string>;
    extraWinDlls?: string[];
  }
): string {
  const treeDir = path.join(baseDir, platform);
  const codelldbVersion = overrides?.codelldbVersion ?? PINNED_VERSION;
  writeFile(
    path.join(treeDir, 'version.json'),
    JSON.stringify({ version: codelldbVersion, platform }, null, 2)
  );

  const isWin = platform === 'win32-x64';
  writeFile(path.join(treeDir, 'adapter', isWin ? 'codelldb.exe' : 'codelldb'), 'binary');
  if (isWin) {
    writeFile(path.join(treeDir, 'adapter', 'msdia140.dll'), 'dll');
    for (const dll of [
      'liblldb.dll',
      'python3.dll',
      'python312.dll',
      'msvcp140.dll',
      'vcruntime140.dll',
      'vcruntime140_1.dll',
      'vcruntime140_threads.dll'
    ]) {
      writeFile(path.join(treeDir, 'lldb', 'bin', dll), '3.12.7');
    }
    for (const dll of [
      'libcrypto-3-x64.dll',
      'libssl-3-x64.dll',
      'libffi-8.dll',
      ...(overrides?.extraWinDlls ?? [])
    ]) {
      writeFile(path.join(treeDir, 'lldb', 'DLLs', dll), 'dll');
    }
  } else {
    const ext = platform.startsWith('darwin-') ? 'dylib' : 'so';
    writeFile(path.join(treeDir, 'lldb', 'lib', `liblldb.${ext}`), 'lldb version 22.1.8-codelldb');
    writeFile(path.join(treeDir, 'lldb', 'lib', `libpython312.${ext}`), '3.12.7');
    writeFile(
      path.join(treeDir, 'lldb', 'lib', 'python3.12', '_sysconfigdata__posix.py'),
      "build_time_vars = {'VERSION': '3.12', ' CONFIG_ARGS': '3.12.7'}\n"
    );
  }

  const spDir = isWin
    ? path.join(treeDir, 'lldb', 'lib', 'site-packages')
    : path.join(treeDir, 'lldb', 'lib', 'python3.12', 'site-packages');

  const pipVersion = overrides?.pipVersion ?? '24.1.2';
  writeFile(path.join(spDir, 'pip', '__init__.py'), `__version__ = "${pipVersion}"\n`);
  writeFile(
    path.join(spDir, 'pip', '_internal', 'utils', '_jaraco_text.py'),
    '"""Copyright Jason R. Coombs"""\n'
  );

  const defaultVendorLibs: Record<string, string | null> = {
    cachecontrol: '0.14.0',
    certifi: '2024.02.02',
    distlib: '0.3.8',
    distro: '1.9.0',
    idna: '3.7',
    msgpack: '1.0.8',
    packaging: '24.1',
    pkg_resources: null,
    platformdirs: '4.2.1',
    pygments: '2.17.2',
    pyproject_hooks: '1.0.0',
    requests: '2.32.3',
    resolvelib: '1.0.1',
    rich: null,
    tenacity: null,
    tomli: '2.0.1',
    truststore: '0.9.1',
    'typing_extensions.py': null,
    urllib3: '1.26.18'
  };

  const vendorLibs = overrides?.vendorLibs ?? defaultVendorLibs;
  writeFile(path.join(spDir, 'pip', '_vendor', '__init__.py'), 'DEBUNDLED = False\n');
  if (overrides?.vendorTxt !== undefined) {
    writeFile(path.join(spDir, 'pip', '_vendor', 'vendor.txt'), overrides.vendorTxt);
  }

  for (const [entry, ver] of Object.entries(vendorLibs)) {
    if (entry.endsWith('.py')) {
      const body = ver ? `__version__ = "${ver}"\n` : 'ALL = []\n';
      writeFile(path.join(spDir, 'pip', '_vendor', entry), body);
    } else {
      const body = ver ? `__version__ = "${ver}"\n` : '# no version attribute\n';
      writeFile(path.join(spDir, 'pip', '_vendor', entry, '__init__.py'), body);
      if (entry === 'urllib3') {
        writeFile(
          path.join(spDir, 'pip', '_vendor', 'urllib3', 'packages', 'six.py'),
          '__version__ = "1.16.0"\n'
        );
      }
      if (entry === 'certifi') {
        writeFile(path.join(spDir, 'pip', '_vendor', 'certifi', 'cacert.pem'), '# certs\n');
      }
    }
  }

  for (const [pkg, ver] of Object.entries(overrides?.extraSitePackages ?? {})) {
    writeFile(path.join(spDir, pkg, '__init__.py'), `__version__ = "${ver}"\n`);
  }

  return treeDir;
}

describe('check-codelldb-notices', () => {
  it('passes across the repository and all vendored platform trees present on disk', () => {
    const { problems, checkedTrees } = checkAllCodeLLDBNotices({ root: ROOT });
    expect(problems).toEqual([]);

    const presentOnDisk = SUPPORTED_PLATFORMS.filter((p) =>
      fs.existsSync(path.join(VENDOR_ROOT, p, 'version.json'))
    );
    expect(checkedTrees).toEqual(presentOnDisk);
  });

  it.each(SUPPORTED_PLATFORMS)(
    'verifies %s THIRD-PARTY-NOTICES against its vendored tree when present on disk',
    (platform) => {
      const noticesPath = path.join(ROOT, 'packages', `codelldb-${platform}`, 'THIRD-PARTY-NOTICES');
      expect(fs.existsSync(noticesPath)).toBe(true);
      const noticesText = readLf(noticesPath);
      expect(noticesText).toBe(renderThirdPartyNotices(platform, { root: ROOT }));

      const treeDir = path.join(VENDOR_ROOT, platform);
      if (!fs.existsSync(path.join(treeDir, 'version.json'))) {
        return;
      }
      const inventory = inspectCodeLLDBTree(treeDir, platform);
      expect(inventory.codelldbVersion).toBe(PINNED_VERSION);
      expect(inventory.pipVersion).toBe('24.1.2');
      expect(inventory.pipVendor.map((v) => v.name)).toContain('certifi');
      expect(checkNoticesTextAgainstTree(noticesText, inventory, PINNED_VERSION)).toEqual([]);
    }
  );

  it('includes the complete applicable license files and distinguishes build pins from binaries', () => {
    const licenses = path.join(ROOT, 'scripts', 'codelldb-notices', 'licenses');
    const win = renderThirdPartyNotices('win32-x64');
    const linux = renderThirdPartyNotices('linux-x64');
    const mac = renderThirdPartyNotices('darwin-arm64');
    for (const name of fs.readdirSync(licenses, { recursive: true, encoding: 'utf8' })) {
      const file = path.join(licenses, name);
      if (!fs.statSync(file).isFile()) continue;
      const bytes = fs.readFileSync(file);
      expect(Buffer.from(win).includes(bytes), name).toBe(true);
      if (/^(llvm-|expat-|MPL-|pip-vendor)/.test(name)) {
        expect(Buffer.from(linux).includes(bytes), name).toBe(true);
        expect(Buffer.from(mac).includes(bytes), name).toBe(true);
      }
    }
    for (const text of [win, linux, mac]) {
      expect(text.split(readLf(path.join(licenses, 'MPL-2.0.txt')))).toHaveLength(2);
    }
    expect(win).toMatch(/python312.dll.*1\.2\.13.*get_externals.bat.*1\.3\.1/);
    expect(win).toContain('https://sqlite.org/copyright.html');
    expect(win).toContain('https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution');
    expect(linux).toContain('zlib-1.2.13-LICENSE');
    expect(mac).not.toContain('zlib-1.2.13-LICENSE');
  });

  it('cross-checks pip/_vendor versions against pip-24.1.2-vendor.txt and surfaces disagreements', () => {
    const dir = makeTempDir('codelldb-vendor-crosscheck-');
    const treeDir = createSyntheticVendorTree(dir, 'linux-x64');
    const inventory = inspectCodeLLDBTree(treeDir, 'linux-x64');

    const crossCheck = crossCheckTreeAgainstVendorTxt(inventory);
    expect(crossCheck.pins).toHaveLength(19);
    expect(crossCheck.exactMatches).toHaveLength(14);
    expect(crossCheck.missingFromVendorTxt).toEqual([]);
    expect(crossCheck.missingFromTree).toEqual([]);

    // certifi/__init__.py has "2024.02.02" while pip-24.1.2-vendor.txt pins "certifi==2024.2.2"
    expect(crossCheck.disagreements).toEqual([
      {
        name: 'certifi',
        inTreeVersion: '2024.02.02',
        vendorTxtPackage: 'certifi',
        vendorTxtVersion: '2024.2.2',
        status: 'disagreement'
      }
    ]);

    // The 4 libraries with no in-tree __version__ resolve from pip-24.1.2-vendor.txt
    expect(
      crossCheck.resolvedFromVendorTxtOnly.map((f) => [f.name, f.vendorTxtPackage, f.vendorTxtVersion])
    ).toEqual([
      ['pkg_resources', 'setuptools', '69.5.1'],
      ['rich', 'rich', '13.7.1'],
      ['tenacity', 'tenacity', '8.2.3'],
      ['typing_extensions', 'typing_extensions', '4.11.0']
    ]);

    // Smoothing over the certifi disagreement (showing only one of the two versions) fails the check
    const valid = renderThirdPartyNotices('linux-x64', { root: ROOT });
    const smoothedCertifi = valid.replace(
      '2024.02.02 (in-tree __version__; pip vendor.txt: 2024.2.2)',
      '2024.02.02'
    );
    const problems = checkNoticesTextAgainstTree(smoothedCertifi, inventory, PINNED_VERSION);
    expect(problems.some((p) => p.includes('certifi') && p.includes('2024.2.2'))).toBe(true);
  });

  it('generates platform-specific inventories and omits unverified Rust crate lists', () => {
    const linuxNotices = renderThirdPartyNotices('linux-x64', { root: ROOT });
    const darwinNotices = renderThirdPartyNotices('darwin-arm64', { root: ROOT });
    const winNotices = renderThirdPartyNotices('win32-x64', { root: ROOT });

    expect(winNotices).toContain('OpenSSL');
    expect(winNotices).toContain('bzip2 / libbzip2');
    expect(winNotices).toContain('msdia140.dll');
    expect(winNotices).toContain('vcruntime140.dll');
    expect(winNotices).toContain('lldb/lib/site-packages/pip/_vendor/certifi');

    expect(linuxNotices).not.toContain('msdia140.dll');
    expect(linuxNotices).not.toContain('libcrypto-3-x64.dll');
    expect(linuxNotices).not.toContain('bzip2/libbzip2 version 1.0.8');
    expect(linuxNotices).toContain('lldb/lib/python3.12/site-packages/pip/_vendor/certifi');

    expect(darwinNotices).not.toContain('msdia140.dll');
    expect(darwinNotices).toContain('lldb/lib/python3.12/site-packages/pip/_vendor/certifi');

    // Cargo.lock carries no crate license fields, so individual Rust crate licenses are not guessed
    for (const text of [linuxNotices, darwinNotices, winNotices]) {
      expect(text).toContain('Cargo.lock');
      expect(text).not.toContain('miniz_oxide');
    }
  });

  it('rejects an unreviewed native binary even when version.json is unchanged', () => {
    const platform = 'linux-x64';
    const treeDir = createSyntheticVendorTree(makeTempDir('native-drift-'), platform);
    writeFile(path.join(treeDir, 'lldb', 'lib', 'liblldb.so'), 'lldb version 99.0.0');
    expect(checkPlatformNotices({ root: ROOT, platform, treeDir }).join(' ')).toContain('native');
  });

  it('fails when a pip/_vendor library name is removed from THIRD-PARTY-NOTICES', () => {
    const dir = makeTempDir('codelldb-notices-missing-lib-');
    const treeDir = createSyntheticVendorTree(dir, 'linux-x64');
    const inventory = inspectCodeLLDBTree(treeDir, 'linux-x64');
    const valid = renderThirdPartyNotices('linux-x64', { root: ROOT });

    const withoutIdna = valid
      .split('\n')
      .filter((line) => !line.includes('`idna`'))
      .join('\n');
    expect(withoutIdna).not.toBe(valid);

    const problems = checkNoticesTextAgainstTree(withoutIdna, inventory, PINNED_VERSION);
    expect(problems.some((p) => p.includes('idna'))).toBe(true);
  });

  it('fails when a pip/_vendor library version changes in __init__.py or vendor.txt', () => {
    const dir = makeTempDir('codelldb-notices-ver-drift-');
    const treeDir = createSyntheticVendorTree(dir, 'linux-x64', {
      vendorLibs: {
        cachecontrol: '0.14.0',
        certifi: '2025.01.31',
        distlib: '0.3.8',
        distro: '1.9.0',
        idna: '3.7',
        msgpack: '1.0.8',
        packaging: '24.1',
        pkg_resources: null,
        platformdirs: '4.2.1',
        pygments: '2.17.2',
        pyproject_hooks: '1.0.0',
        requests: '2.32.3',
        resolvelib: '1.0.1',
        rich: null,
        tenacity: null,
        tomli: '2.0.1',
        truststore: '0.9.1',
        'typing_extensions.py': null,
        urllib3: '1.26.18'
      }
    });
    const inventory = inspectCodeLLDBTree(treeDir, 'linux-x64');
    const notices = renderThirdPartyNotices('linux-x64', { root: ROOT });

    const problems = checkNoticesTextAgainstTree(notices, inventory, PINNED_VERSION);
    expect(problems.some((p) => p.includes('certifi') && p.includes('2025.01.31'))).toBe(true);

    // Also reads versions from an in-tree vendor.txt when upstream provides one
    const dirWithVendorTxt = makeTempDir('codelldb-notices-vendortxt-');
    const treeWithVendorTxt = createSyntheticVendorTree(dirWithVendorTxt, 'linux-x64', {
      vendorTxt: 'rich==99.0.0\n'
    });
    const invVendorTxt = inspectCodeLLDBTree(treeWithVendorTxt, 'linux-x64');
    expect(invVendorTxt.pipVendor.find((v) => v.name === 'rich')?.version).toBe('99.0.0');
    const vendorTxtProblems = checkNoticesTextAgainstTree(notices, invVendorTxt, PINNED_VERSION);
    expect(vendorTxtProblems.some((p) => p.includes('rich') && p.includes('99.0.0'))).toBe(true);
  });

  it('fails when the vendored tree contains an unlisted pip/_vendor library or site-packages package', () => {
    const dir = makeTempDir('codelldb-notices-new-lib-');
    const treeDir = createSyntheticVendorTree(dir, 'linux-x64', {
      extraSitePackages: { wheel: '0.44.0' }
    });
    writeFile(
      path.join(
        treeDir,
        'lldb/lib/python3.12/site-packages/pip/_vendor/brand_new_lib/__init__.py'
      ),
      '__version__ = "1.0.0"\n'
    );

    const inventory = inspectCodeLLDBTree(treeDir, 'linux-x64');
    const notices = renderThirdPartyNotices('linux-x64', { root: ROOT });
    const problems = checkNoticesTextAgainstTree(notices, inventory, PINNED_VERSION);

    expect(problems.some((p) => p.includes('brand_new_lib'))).toBe(true);
    expect(problems.some((p) => p.includes('wheel'))).toBe(true);
  });

  it('fails when certifi MPL 2.0 source-form or unmodified statement is removed', () => {
    const dir = makeTempDir('codelldb-notices-certifi-mpl-');
    const treeDir = createSyntheticVendorTree(dir, 'darwin-arm64');
    const inventory = inspectCodeLLDBTree(treeDir, 'darwin-arm64');
    const valid = renderThirdPartyNotices('darwin-arm64', { root: ROOT });

    expect(
      parseNoticeInventoryRows(valid).some((r) => r.name === 'certifi' && r.license === 'MPL-2.0')
    ).toBe(true);

    const withoutMplSection = valid.replace(
      /## Mozilla Public License 2\.0 Notice[\s\S]*?(?=\n## )/,
      ''
    );
    const problems = checkNoticesTextAgainstTree(withoutMplSection, inventory, PINNED_VERSION);
    expect(problems.some((p) => /MPL|Mozilla Public License|certifi/i.test(p))).toBe(true);
  });

  it('CLI exits 0 on valid checkout and exits 1 when a component name is removed from notices', () => {
    const cleanRun = spawnSync(process.execPath, [SCRIPT], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true
    });
    expect(cleanRun.status, `stdout:\n${cleanRun.stdout}\nstderr:\n${cleanRun.stderr}`).toBe(0);

    const fixtureRoot = makeTempDir('codelldb-notices-cli-fail-');
    writeFile(
      path.join(fixtureRoot, 'packages', 'codelldb-common', 'vendor-manifest.json'),
      fs.readFileSync(path.join(ROOT, 'packages', 'codelldb-common', 'vendor-manifest.json'), 'utf8')
    );
    writeFile(
      path.join(fixtureRoot, 'Dockerfile'),
      fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8')
    );
    writeFile(
      path.join(fixtureRoot, 'packages', 'mcp-debugger', 'scripts', 'bundle-cli.js'),
      fs.readFileSync(
        path.join(ROOT, 'packages', 'mcp-debugger', 'scripts', 'bundle-cli.js'),
        'utf8'
      )
    );

    for (const platform of SUPPORTED_PLATFORMS) {
      const pkgDir = path.join(fixtureRoot, 'packages', `codelldb-${platform}`);
      writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify(
          {
            name: `@debugmcp/codelldb-${platform}`,
            version: PINNED_VERSION,
            files: [
              'adapter',
              'lldb',
              'lang_support',
              'version.json',
              'README.md',
              'LICENSE',
              'THIRD-PARTY-NOTICES'
            ]
          },
          null,
          2
        )
      );
      let notices = renderThirdPartyNotices(platform, { root: ROOT });
      if (platform === 'linux-x64') {
        notices = notices
          .split('\n')
          .filter((line) => !line.includes('`certifi`'))
          .join('\n');
      }
      writeFile(path.join(pkgDir, 'THIRD-PARTY-NOTICES'), notices);
    }

    // Exercise the static check without a vendor checkout.

    const failingRun = spawnSync(process.execPath, [SCRIPT, '--root', fixtureRoot], {
      cwd: fixtureRoot,
      encoding: 'utf8',
      windowsHide: true
    });
    expect(failingRun.status).toBe(1);
    expect(failingRun.stderr).toContain('certifi');
  });

  it('packs THIRD-PARTY-NOTICES in npm pack --dry-run and materializes it for Docker', () => {
    const pkgDir = path.join(ROOT, 'packages', 'codelldb-win32-x64');
    const packStdout = execSync('npm pack --dry-run --json', {
      cwd: pkgDir,
      encoding: 'utf8',
      windowsHide: true
    });
    const parsed = JSON.parse(packStdout) as Array<{ files: Array<{ path: string }> }>;
    const packedPaths = parsed[0]?.files.map((f) => f.path) ?? [];
    expect(packedPaths).toContain('THIRD-PARTY-NOTICES');
    expect(packedPaths).toContain('LICENSE');
    expect(packedPaths).toContain('README.md');
    expect(packedPaths).toContain('package.json');

    const stageRoot = makeTempDir('codelldb-staged-pack-');
    const stagedPkgDir = createSyntheticVendorTree(
      path.join(stageRoot, 'packages'),
      'codelldb-linux-x64' as CodeLLDBPlatform
    );
    expect(path.basename(stagedPkgDir)).toBe('codelldb-linux-x64');
    writeFile(
      path.join(stageRoot, 'packages', 'codelldb-common', 'vendor-manifest.json'),
      fs.readFileSync(path.join(ROOT, 'packages', 'codelldb-common', 'vendor-manifest.json'), 'utf8')
    );
    writeFile(
      path.join(stagedPkgDir, 'package.json'),
      fs.readFileSync(path.join(ROOT, 'packages', 'codelldb-linux-x64', 'package.json'), 'utf8')
    );
    writeFile(path.join(stagedPkgDir, 'lang_support', 'rust.py'), '# helper\n');
    writeFile(
      path.join(stagedPkgDir, 'THIRD-PARTY-NOTICES'),
      fs.readFileSync(
        path.join(ROOT, 'packages', 'codelldb-linux-x64', 'THIRD-PARTY-NOTICES'),
        'utf8'
      )
    );

    expect(
      checkPlatformNotices({
        root: stageRoot,
        platform: 'linux-x64',
        treeDir: path.join(stageRoot, 'absent-vendor')
      })
    ).toEqual([]);

    const destNodeModules = makeTempDir('codelldb-docker-mat-');
    const materialized = materializePackage(stageRoot, destNodeModules, 'codelldb-linux-x64');
    expect(materialized.entries).toContain('THIRD-PARTY-NOTICES');
    expect(
      fs.existsSync(
        path.join(destNodeModules, '@debugmcp', 'codelldb-linux-x64', 'THIRD-PARTY-NOTICES')
      )
    ).toBe(true);
  });

  it('contains no personal paths in the notices, check script, licenses, or tests', () => {
    const require = createRequire(import.meta.url);
    const { checkFile } = require('../../../scripts/check-personal-paths.cjs') as {
      checkFile: (absPath: string) => Array<{ pattern: string; matches: string[] }> | null;
    };

    const noticeDataFiles = listFilesRecursive(path.join(ROOT, 'scripts', 'codelldb-notices')).map(
      (abs) => path.relative(ROOT, abs)
    );

    const filesToAudit = [
      'scripts/check-codelldb-notices.mjs',
      'scripts/check-codelldb-notices.d.mts',
      'tests/unit/scripts/check-codelldb-notices.test.ts',
      'changelog.d/1460.added.md',
      ...noticeDataFiles,
      ...SUPPORTED_PLATFORMS.flatMap((platform) => [
        `packages/codelldb-${platform}/THIRD-PARTY-NOTICES`,
        `packages/codelldb-${platform}/LICENSE`,
        `packages/codelldb-${platform}/README.md`,
        `packages/codelldb-${platform}/package.json`
      ])
    ];

      for (const rel of filesToAudit) {
      expect(checkFile(path.join(ROOT, rel)), rel).toBeNull();
    }

    const fullAudit = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'check-all-personal-paths.cjs')],
      {
        cwd: ROOT,
        encoding: 'utf8',
        windowsHide: true
      }
    );
    expect(fullAudit.status, `stdout:\n${fullAudit.stdout}\nstderr:\n${fullAudit.stderr}`).toBe(0);
  });
});
