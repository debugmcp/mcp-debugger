/**
 * Unit tests for the CodeLLDB executable resolver.
 *
 * fs/promises is fully mocked — these tests must stay hermetic and never
 * depend on whether the local vendor/ directory has been populated.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import * as path from 'path';
import { readFileSync } from 'node:fs';

const accessMock: Mock = vi.fn();
const readFileMock: Mock = vi.fn();
const realpathMock: Mock = vi.fn();

vi.mock('fs/promises', () => ({
  access: (...args: unknown[]) => accessMock(...args),
  readFile: (...args: unknown[]) => readFileMock(...args),
  realpath: (...args: unknown[]) => realpathMock(...args)
}));

import {
  resolveCodeLLDBExecutable,
  resolveCodeLLDBExecutableWithSource,
  getCodeLLDBVersion,
  DEFAULT_CODELLDB_VERSION,
  getCodeLLDBPlatformDir,
  getCodeLLDBExecutableName,
  getCodeLLDBPlatformPackageName,
  resolveCodeLLDBPlatformPackageRoot,
  SUPPORTED_CODELLDB_PLATFORM_DIRS,
  buildVendorCandidatePaths,
  resolveCodeLLDBExecutableSyncImpl
} from '../src/codelldb-resolver.js';

const realProcess = process;

// The resolver reads process.platform/arch/cwd at call time, so a global stub
// is enough — no need to re-import the module per platform.
function stubPlatform(platform: string, arch = 'x64'): void {
  vi.stubGlobal('process', {
    ...realProcess,
    platform,
    arch,
    cwd: realProcess.cwd.bind(realProcess),
    env: realProcess.env
  });
}

describe('codelldb-resolver', () => {
  beforeEach(() => {
    accessMock.mockReset();
    readFileMock.mockReset();
    // No symlinks unless a test says so
    realpathMock.mockReset();
    realpathMock.mockImplementation(async (p: string) => p);
    // Hermetic: never let the host machine's CODELLDB_PATH leak into tests
    vi.stubEnv('CODELLDB_PATH', '');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe('resolveCodeLLDBExecutable', () => {
    describe.each([
      { platform: 'win32', arch: 'x64', dir: 'win32-x64', exe: 'codelldb.exe' },
      // Windows-on-ARM installs the x64 package (no upstream arm64 build)
      { platform: 'win32', arch: 'arm64', dir: 'win32-x64', exe: 'codelldb.exe' },
      { platform: 'darwin', arch: 'x64', dir: 'darwin-x64', exe: 'codelldb' },
      { platform: 'darwin', arch: 'arm64', dir: 'darwin-arm64', exe: 'codelldb' },
      { platform: 'linux', arch: 'x64', dir: 'linux-x64', exe: 'codelldb' },
      { platform: 'linux', arch: 'arm64', dir: 'linux-arm64', exe: 'codelldb' }
    ])('on $platform/$arch', ({ platform, arch, dir, exe }) => {
      it(`returns the first existing candidate under ${dir}`, async () => {
        stubPlatform(platform, arch);
        accessMock.mockResolvedValue(undefined);

        const result = await resolveCodeLLDBExecutable();

        expect(accessMock).toHaveBeenCalledTimes(1);
        const probed = accessMock.mock.calls[0][0] as string;
        expect(result).toBe(probed);
        expect(probed.endsWith(path.join(dir, 'adapter', exe))).toBe(true);
      });
    });

    it('returns null on unsupported platforms without touching the filesystem', async () => {
      stubPlatform('freebsd');

      await expect(resolveCodeLLDBExecutable()).resolves.toBeNull();
      expect(accessMock).not.toHaveBeenCalled();
    });

    it('falls through to the next candidate when the first does not exist', async () => {
      stubPlatform('linux', 'x64');
      accessMock
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce(undefined);

      const result = await resolveCodeLLDBExecutable();

      expect(accessMock).toHaveBeenCalledTimes(2);
      expect(result).toBe(accessMock.mock.calls[1][0]);
    });

    it('probes both vendored candidates before giving up', async () => {
      stubPlatform('linux', 'x64');
      accessMock.mockRejectedValue(new Error('ENOENT'));

      await expect(
        resolveCodeLLDBExecutable({ resolvePlatformPackageRoot: () => null })
      ).resolves.toBeNull();

      expect(accessMock).toHaveBeenCalledTimes(2);
      const suffix = path.join('vendor', 'codelldb', 'linux-x64', 'adapter', 'codelldb');
      for (const call of accessMock.mock.calls) {
        expect(call[0] as string).toMatch(new RegExp(`${suffix.replace(/\\/g, '\\\\')}$`));
      }
    });

    it('falls back to CODELLDB_PATH when no vendored candidate exists', async () => {
      stubPlatform('darwin', 'arm64');
      vi.stubEnv('CODELLDB_PATH', '/custom/codelldb');
      accessMock.mockImplementation((p: string) =>
        p === '/custom/codelldb' ? Promise.resolve() : Promise.reject(new Error('ENOENT'))
      );

      await expect(
        resolveCodeLLDBExecutable({ resolvePlatformPackageRoot: () => null })
      ).resolves.toBe('/custom/codelldb');
      expect(accessMock).toHaveBeenCalledTimes(3); // 2 vendored candidates + env path
    });

    it('returns null when CODELLDB_PATH is set but does not exist', async () => {
      stubPlatform('darwin', 'x64');
      vi.stubEnv('CODELLDB_PATH', '/missing/codelldb');
      accessMock.mockRejectedValue(new Error('ENOENT'));

      await expect(
        resolveCodeLLDBExecutable({ resolvePlatformPackageRoot: () => null })
      ).resolves.toBeNull();
      expect(accessMock).toHaveBeenCalledTimes(3);
    });
  });

  describe('resolveCodeLLDBExecutableWithSource (issue #423)', () => {
    const pkgRoot = path.resolve('/npx-install/node_modules/@debugmcp/codelldb-linux-x64');

    it('attributes a vendored candidate hit to source "vendored"', async () => {
      stubPlatform('linux', 'x64');
      accessMock.mockResolvedValue(undefined);

      const result = await resolveCodeLLDBExecutableWithSource();

      expect(result).not.toBeNull();
      expect(result!.source).toBe('vendored');
      expect(result!.path).toBe(accessMock.mock.calls[0][0]);
    });

    it('attributes a CODELLDB_PATH hit to source "env:CODELLDB_PATH"', async () => {
      stubPlatform('darwin', 'arm64');
      vi.stubEnv('CODELLDB_PATH', '/custom/codelldb');
      accessMock.mockImplementation((p: string) =>
        p === '/custom/codelldb' ? Promise.resolve() : Promise.reject(new Error('ENOENT'))
      );

      await expect(
        resolveCodeLLDBExecutableWithSource({ resolvePlatformPackageRoot: () => null })
      ).resolves.toEqual({ path: '/custom/codelldb', source: 'env:CODELLDB_PATH' });
    });

    it('attributes a platform-package hit to source "platform-package"', async () => {
      stubPlatform('linux', 'x64');
      const expected = path.join(pkgRoot, 'adapter', 'codelldb');
      accessMock.mockImplementation((p: string) =>
        p === expected ? Promise.resolve() : Promise.reject(new Error('ENOENT'))
      );

      await expect(
        resolveCodeLLDBExecutableWithSource({ resolvePlatformPackageRoot: () => pkgRoot })
      ).resolves.toEqual({ path: expected, source: 'platform-package' });
    });

    it('returns null when nothing resolves', async () => {
      stubPlatform('linux', 'x64');
      accessMock.mockRejectedValue(new Error('ENOENT'));

      await expect(
        resolveCodeLLDBExecutableWithSource({ resolvePlatformPackageRoot: () => null })
      ).resolves.toBeNull();
    });

    it('returns null on unsupported platforms without touching the filesystem', async () => {
      stubPlatform('freebsd');

      await expect(resolveCodeLLDBExecutableWithSource()).resolves.toBeNull();
      expect(accessMock).not.toHaveBeenCalled();
    });

    it('resolveCodeLLDBExecutable delegates: same path, same probe sequence', async () => {
      stubPlatform('linux', 'x64');
      accessMock
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce(undefined);

      const plain = await resolveCodeLLDBExecutable();

      accessMock.mockReset();
      accessMock
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce(undefined);

      const withSource = await resolveCodeLLDBExecutableWithSource();

      expect(withSource!.path).toBe(plain);
    });

    it('honors injected platform, arch, packageRoot, and env in Docker /app symlink layout (issue #1358 C1)', async () => {
      const appRoot = path.resolve('/app');
      const symlinkedBinary = path.join(
        appRoot,
        'packages',
        'codelldb-common',
        'vendor',
        'codelldb',
        'current',
        'adapter',
        'codelldb'
      );
      const realVendorDir = path.join(
        appRoot,
        'packages',
        'codelldb-common',
        'vendor',
        'codelldb',
        'linux-x64'
      );
      const realBinary = path.join(realVendorDir, 'adapter', 'codelldb');

      accessMock.mockImplementation(async (candidate: string) => {
        if (candidate !== symlinkedBinary) throw new Error('ENOENT');
      });
      realpathMock.mockImplementation(async (candidate: string) =>
        candidate === symlinkedBinary ? realBinary : candidate
      );
      readFileMock.mockImplementation(async (candidate: string) => {
        if (candidate === path.join(realVendorDir, 'version.json')) {
          return JSON.stringify({ version: '1.12.3', platform: 'linux-x64' });
        }
        throw new Error('ENOENT');
      });

      const opts = {
        platform: 'linux' as NodeJS.Platform,
        arch: 'x64',
        packageRoot: appRoot,
        env: { CODELLDB_PATH: symlinkedBinary },
        resolvePlatformPackageRoot: () => null
      };

      await expect(resolveCodeLLDBExecutableWithSource(opts)).resolves.toEqual({
        path: symlinkedBinary,
        source: 'env:CODELLDB_PATH'
      });
      await expect(getCodeLLDBVersion(opts)).resolves.toBe('1.12.3');
    });
  });

  describe('getCodeLLDBVersion', () => {
    // The version comes from the resolved binary's own root (<root>/adapter/codelldb):
    // <root>/version.json (the vendor script's, the platform package's), then the
    // upstream VSIX manifest <root>/package.json when it is CodeLLDB's own
    // (issue #1066). Another install's metadata is never read: a vendored copy with
    // no readable metadata keeps the pin, any other source reports no version.
    const vsixManifest = (version: string): string =>
      JSON.stringify({ name: 'vscode-lldb', publisher: 'vadimcn', version });

    /** Serve `files` (path -> content; undefined = ENOENT) and ENOENT for any other path. */
    function serveFiles(files: ReadonlyMap<string, string | undefined>): void {
      readFileMock.mockImplementation(async (candidate: string) => {
        const content = files.get(candidate);
        if (content === undefined) throw new Error('ENOENT');
        return content;
      });
    }

    it('returns null when the executable cannot be resolved', async () => {
      stubPlatform('win32');
      accessMock.mockRejectedValue(new Error('ENOENT'));

      await expect(getCodeLLDBVersion()).resolves.toBeNull();
      expect(readFileMock).not.toHaveBeenCalled();
    });

    it('reads the version from the vendored version.json', async () => {
      stubPlatform('linux', 'x64');
      accessMock.mockResolvedValue(undefined);
      readFileMock.mockResolvedValue(JSON.stringify({ version: '1.12.3', platform: 'linux-x64' }));

      await expect(getCodeLLDBVersion()).resolves.toBe('1.12.3');

      expect(readFileMock).toHaveBeenCalledTimes(1);
      const versionFile = readFileMock.mock.calls[0][0] as string;
      expect(versionFile.endsWith(path.join('linux-x64', 'version.json'))).toBe(true);
    });

    it('a vendored copy with a malformed version.json and no manifest reports the pin, reading nothing of another install', async () => {
      stubPlatform('linux', 'x64');
      accessMock.mockResolvedValue(undefined);
      readFileMock.mockResolvedValueOnce('not-json{').mockRejectedValue(new Error('ENOENT'));

      await expect(getCodeLLDBVersion()).resolves.toBe(DEFAULT_CODELLDB_VERSION);

      // version.json, then package.json, both beside the resolved binary — not the
      // other vendor candidates, not the platform package
      const vendorDir = path.dirname(path.dirname(accessMock.mock.calls[0][0] as string));
      expect(readFileMock.mock.calls.map((call) => call[0])).toEqual([
        path.join(vendorDir, 'version.json'),
        path.join(vendorDir, 'package.json')
      ]);
    });

    it('a vendored version.json without a version field falls through to the VSIX manifest beside it', async () => {
      stubPlatform('darwin', 'arm64');
      accessMock.mockResolvedValue(undefined);
      readFileMock.mockResolvedValueOnce('{}').mockResolvedValueOnce(vsixManifest('1.12.3'));

      await expect(getCodeLLDBVersion()).resolves.toBe('1.12.3');
      expect(readFileMock).toHaveBeenCalledTimes(2);
    });

    it('falls back to DEFAULT_CODELLDB_VERSION for a vendored copy with no readable metadata', async () => {
      stubPlatform('win32');
      accessMock.mockResolvedValue(undefined);
      readFileMock.mockRejectedValue(new Error('ENOENT'));

      await expect(
        getCodeLLDBVersion({ resolvePlatformPackageRoot: () => null })
      ).resolves.toBe(DEFAULT_CODELLDB_VERSION);
      // The two files beside the binary and nothing else
      expect(readFileMock).toHaveBeenCalledTimes(2);
    });

    describe('under CODELLDB_PATH (a raw VSIX extraction, issue #1066)', () => {
      const extensionRoot = path.resolve('/raw-vsix/extension');
      const executable = path.join(extensionRoot, 'adapter', 'codelldb');

      /** CODELLDB_PATH names the extraction's binary; the vendor candidates do not exist. */
      function stubExtraction(versionJson: string | undefined, packageJson: string | undefined): void {
        stubPlatform('linux', 'x64');
        vi.stubEnv('CODELLDB_PATH', executable);
        accessMock.mockImplementation(async (candidate: string) => {
          if (candidate !== executable) throw new Error('ENOENT');
        });
        serveFiles(new Map([
          [path.join(extensionRoot, 'version.json'), versionJson],
          [path.join(extensionRoot, 'package.json'), packageJson]
        ]));
      }

      it.each([
        {
          name: 'reads the VSIX manifest when there is no version.json',
          versionJson: undefined,
          packageJson: vsixManifest('1.11.8'),
          expected: '1.11.8'
        },
        {
          name: 'keeps version.json ahead of the manifest',
          versionJson: '{"version":"1.11.7"}',
          packageJson: vsixManifest('1.11.8'),
          expected: '1.11.7'
        },
        {
          name: 'falls through to the manifest when version.json has no version field',
          versionJson: '{}',
          packageJson: vsixManifest('1.11.8'),
          expected: '1.11.8'
        },
        {
          name: 'falls through to the manifest when version.json is malformed',
          versionJson: '{invalid',
          packageJson: vsixManifest('1.11.8'),
          expected: '1.11.8'
        },
        {
          name: 'reports no version when the manifest is malformed',
          versionJson: undefined,
          packageJson: '{invalid',
          expected: null
        },
        {
          name: 'reports no version when there is no metadata at all',
          versionJson: undefined,
          packageJson: undefined,
          expected: null
        },
        {
          name: 'reports no version when the manifest has no version',
          versionJson: undefined,
          packageJson: vsixManifest(''),
          expected: null
        },
        {
          name: "reports no version when the package.json beside the binary is not CodeLLDB's",
          versionJson: undefined,
          packageJson: '{"name":"my-app","version":"0.4.2"}',
          expected: null
        }
      ])('$name', async ({ versionJson, packageJson, expected }) => {
        stubExtraction(versionJson, packageJson);

        await expect(
          getCodeLLDBVersion({ resolvePlatformPackageRoot: () => null })
        ).resolves.toBe(expected);

        // Never the compiled default, never another install's metadata: every read
        // is beside the resolved binary.
        expect(readFileMock.mock.calls.length).toBeGreaterThan(0);
        for (const call of readFileMock.mock.calls) {
          expect(path.dirname(call[0] as string)).toBe(extensionRoot);
        }
      });

      it('follows a symlinked CODELLDB_PATH to the extraction it points into', async () => {
        const link = path.resolve('/usr/local/bin/codelldb');
        stubExtraction(undefined, vsixManifest('1.11.8'));
        vi.stubEnv('CODELLDB_PATH', link);
        accessMock.mockImplementation(async (candidate: string) => {
          if (candidate !== link) throw new Error('ENOENT');
        });
        realpathMock.mockImplementation(async (candidate: string) => (candidate === link ? executable : candidate));

        await expect(
          getCodeLLDBVersion({ resolvePlatformPackageRoot: () => null })
        ).resolves.toBe('1.11.8');
        expect(readFileMock.mock.calls.map((call) => call[0])).toEqual([
          path.join(extensionRoot, 'version.json'),
          path.join(extensionRoot, 'package.json')
        ]);
      });

      it('reads beside the path as given when it cannot be resolved', async () => {
        stubExtraction(undefined, vsixManifest('1.11.8'));
        realpathMock.mockRejectedValue(new Error('EACCES'));

        await expect(
          getCodeLLDBVersion({ resolvePlatformPackageRoot: () => null })
        ).resolves.toBe('1.11.8');
      });
    });

    describe('under the @debugmcp/codelldb-<platform> package', () => {
      const packageRoot = path.resolve('/pkg/node_modules/@debugmcp/codelldb-linux-x64');
      const executable = path.join(packageRoot, 'adapter', 'codelldb');

      /** Only the platform package's binary exists; its npm manifest is not CodeLLDB's. */
      function stubPlatformPackage(versionJson: string | undefined): void {
        stubPlatform('linux', 'x64');
        accessMock.mockImplementation(async (candidate: string) => {
          if (candidate !== executable) throw new Error('ENOENT');
        });
        serveFiles(new Map([
          [path.join(packageRoot, 'version.json'), versionJson],
          [path.join(packageRoot, 'package.json'), '{"name":"@debugmcp/codelldb-linux-x64","version":"1.12.4"}']
        ]));
      }

      it('reads the version.json the package ships', async () => {
        stubPlatformPackage('{"version":"1.12.3"}');

        await expect(
          getCodeLLDBVersion({ resolvePlatformPackageRoot: () => packageRoot })
        ).resolves.toBe('1.12.3');
      });

      it("reports no version without it — the npm manifest's version is the package's, not the engine's", async () => {
        stubPlatformPackage(undefined);

        await expect(
          getCodeLLDBVersion({ resolvePlatformPackageRoot: () => packageRoot })
        ).resolves.toBeNull();
      });
    });
  });

  describe('version drift guard', () => {
    it('keeps DEFAULT_CODELLDB_VERSION in sync with the pinned vendor-manifest version', () => {
      // The vendor script's default version comes from the committed digest
      // manifest; the resolver's compile-time default must match it.
      const manifest = JSON.parse(
        readFileSync(new URL('../vendor-manifest.json', import.meta.url), 'utf-8')
      ) as { codelldb: { version: string; assets: Record<string, string> } };

      expect(manifest.codelldb.version).toBe(DEFAULT_CODELLDB_VERSION);
      // Every pinned digest must look like a sha256 hex string.
      for (const [asset, digest] of Object.entries(manifest.codelldb.assets)) {
        expect(digest, `digest for ${asset}`).toMatch(/^[0-9a-f]{64}$/);
      }
    });

    it('pins a digest for every supported platform payload (issue #1049)', () => {
      // The Dockerfile, the canary and the release staging read the digest by
      // asset name; a key missing here fails only there, on another machine.
      const manifest = JSON.parse(
        readFileSync(new URL('../vendor-manifest.json', import.meta.url), 'utf-8')
      ) as { codelldb: { assets: Record<string, string> } };

      expect(new Set(Object.keys(manifest.codelldb.assets))).toEqual(
        new Set(SUPPORTED_CODELLDB_PLATFORM_DIRS.map((dir) => `codelldb-${dir}.vsix`))
      );
    });
  });

  describe('getCodeLLDBPlatformDir', () => {
    it.each([
      ['win32', 'x64', 'win32-x64'],
      ['win32', 'arm64', 'win32-x64'], // win32 always maps to x64 (no arm64 vendor build)
      ['darwin', 'x64', 'darwin-x64'],
      ['darwin', 'arm64', 'darwin-arm64'],
      ['linux', 'x64', 'linux-x64'],
      ['linux', 'arm64', 'linux-arm64']
    ])('maps %s/%s to %s', (platform, arch, expected) => {
      expect(getCodeLLDBPlatformDir(platform as NodeJS.Platform, arch)).toBe(expected);
    });

    it('returns null for unsupported platforms', () => {
      expect(getCodeLLDBPlatformDir('freebsd' as NodeJS.Platform, 'x64')).toBeNull();
      expect(getCodeLLDBPlatformDir('aix' as NodeJS.Platform, 'ppc64')).toBeNull();
    });
  });

  describe('getCodeLLDBExecutableName', () => {
    it('appends .exe on Windows only', () => {
      expect(getCodeLLDBExecutableName('win32')).toBe('codelldb.exe');
      expect(getCodeLLDBExecutableName('linux')).toBe('codelldb');
      expect(getCodeLLDBExecutableName('darwin')).toBe('codelldb');
    });
  });

  describe('buildVendorCandidatePaths', () => {
    // The working directory is not this package's to trust: another account may be able to
    // write into it, and a cloned repository can carry any path. In an npm install none of the
    // vendored candidates exists, so a candidate under the working directory would be the
    // first thing found, ahead of CODELLDB_PATH and the installed platform package.
    it('names nothing under the working directory', () => {
      const pkgRoot = path.resolve('/usr/lib/node_modules/@debugmcp/mcp-debugger');
      const underCwd = path.resolve(process.cwd(), 'packages', 'codelldb-common', 'vendor', 'codelldb', 'linux-x64', 'adapter', 'codelldb');
      expect(buildVendorCandidatePaths(pkgRoot, 'linux-x64', 'adapter', 'codelldb')).not.toContain(underCwd);

      const configured = path.resolve('/opt/codelldb/adapter/codelldb');
      vi.stubEnv('CODELLDB_PATH', configured);
      try {
        const result = resolveCodeLLDBExecutableSyncImpl({
          platform: 'linux', arch: 'x64', packageRoot: pkgRoot,
          exists: (p: string) => p === underCwd || p === configured,
          resolvePlatformPackageRoot: () => null
        });
        expect(result).toBe(configured);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('produces the two vendored candidates in precedence order, none above the package', () => {
      const pkgRoot = path.resolve('/repo/packages/codelldb-common');
      const candidates = buildVendorCandidatePaths(pkgRoot, 'linux-x64', 'adapter', 'codelldb');

      expect(candidates).toEqual([
        path.join(pkgRoot, 'vendor', 'codelldb', 'linux-x64', 'adapter', 'codelldb'),
        path.join(pkgRoot, 'dist', 'vendor', 'codelldb', 'linux-x64', 'adapter', 'codelldb')
      ]);
      // From the bundled CLI the package root is the CLI's, and two directories above it is the
      // project the CLI was installed into: no candidate there, the engine is run.
      const cli = path.resolve('/proj/node_modules/@debugmcp/mcp-debugger');
      for (const candidate of buildVendorCandidatePaths(cli, 'linux-x64', 'adapter', 'codelldb')) {
        expect(candidate.startsWith(cli + path.sep)).toBe(true);
      }
    });

    it('supports arbitrary suffix segments (version.json)', () => {
      const candidates = buildVendorCandidatePaths(path.resolve('/pkg'), 'win32-x64', 'version.json');

      expect(candidates).toHaveLength(2);
      for (const candidate of candidates) {
        expect(candidate.endsWith(path.join('codelldb', 'win32-x64', 'version.json'))).toBe(true);
      }
    });
  });

  describe('resolveCodeLLDBExecutableSyncImpl', () => {
    it('returns null on unsupported platforms without probing', () => {
      const exists = vi.fn();

      expect(
        resolveCodeLLDBExecutableSyncImpl({ platform: 'freebsd' as NodeJS.Platform, exists })
      ).toBeNull();
      expect(exists).not.toHaveBeenCalled();
    });

    it('returns the first existing candidate', () => {
      const pkgRoot = path.resolve('/pkg');
      const expected = buildVendorCandidatePaths(pkgRoot, 'linux-x64', 'adapter', 'codelldb');
      const exists = vi.fn((p: string) => p === expected[1]);

      const result = resolveCodeLLDBExecutableSyncImpl({
        platform: 'linux',
        arch: 'x64',
        packageRoot: pkgRoot,
        exists
      });

      expect(result).toBe(expected[1]);
      expect(exists).toHaveBeenCalledTimes(2);
    });

    it('probes candidates rooted at the provided packageRoot', () => {
      const pkgRoot = path.resolve('/elsewhere/adapter-rust');
      const exists = vi.fn().mockReturnValue(false);

      resolveCodeLLDBExecutableSyncImpl({ platform: 'linux', arch: 'arm64', packageRoot: pkgRoot, exists });

      const probed = exists.mock.calls.map((c) => c[0] as string);
      expect(probed[0]).toBe(path.join(pkgRoot, 'vendor', 'codelldb', 'linux-arm64', 'adapter', 'codelldb'));
      expect(probed[1]).toBe(path.join(pkgRoot, 'dist', 'vendor', 'codelldb', 'linux-arm64', 'adapter', 'codelldb'));
    });

    it('probes codelldb.exe when the injected platform is win32', () => {
      const exists = vi.fn().mockReturnValue(true);

      const result = resolveCodeLLDBExecutableSyncImpl({ platform: 'win32', arch: 'x64', exists });

      expect(result?.endsWith(path.join('win32-x64', 'adapter', 'codelldb.exe'))).toBe(true);
    });

    it('falls back to CODELLDB_PATH only after both candidates miss', () => {
      vi.stubEnv('CODELLDB_PATH', '/custom/sync/codelldb');
      const exists = vi.fn((p: string) => p === '/custom/sync/codelldb');

      const result = resolveCodeLLDBExecutableSyncImpl({
        platform: 'linux', arch: 'x64', exists, resolvePlatformPackageRoot: () => null
      });

      expect(result).toBe('/custom/sync/codelldb');
      expect(exists).toHaveBeenCalledTimes(3);
    });

    it('returns null when no candidate nor CODELLDB_PATH exists', () => {
      vi.stubEnv('CODELLDB_PATH', '/missing/codelldb');
      const exists = vi.fn().mockReturnValue(false);

      expect(resolveCodeLLDBExecutableSyncImpl({
        platform: 'linux', arch: 'x64', exists, resolvePlatformPackageRoot: () => null
      })).toBeNull();
      expect(exists).toHaveBeenCalledTimes(3);
    });

    it('defaults platform and arch from process at call time', () => {
      stubPlatform('darwin', 'arm64');
      const exists = vi.fn().mockReturnValue(true);

      const result = resolveCodeLLDBExecutableSyncImpl({ exists });

      expect(result).toContain('darwin-arm64');
    });
  });

  describe('platform package resolution (issue #383)', () => {
    const pkgRoot = path.resolve('/npx-install/node_modules/@debugmcp/codelldb-linux-x64');

    it('getCodeLLDBPlatformPackageName maps a platform dir to the npm package name', () => {
      expect(getCodeLLDBPlatformPackageName('linux-x64')).toBe('@debugmcp/codelldb-linux-x64');
      expect(getCodeLLDBPlatformPackageName('win32-x64')).toBe('@debugmcp/codelldb-win32-x64');
    });

    it('resolveCodeLLDBPlatformPackageRoot returns the package dir on success and null on failure', () => {
      const resolvePkg = vi.fn().mockReturnValue(path.join(pkgRoot, 'package.json'));
      expect(resolveCodeLLDBPlatformPackageRoot('linux-x64', resolvePkg)).toBe(pkgRoot);
      expect(resolvePkg).toHaveBeenCalledWith('@debugmcp/codelldb-linux-x64/package.json');

      const failing = vi.fn(() => {
        throw new Error('MODULE_NOT_FOUND');
      });
      expect(resolveCodeLLDBPlatformPackageRoot('linux-x64', failing)).toBeNull();
    });

    it('sync: resolves the installed platform package after the vendor candidates miss', () => {
      const expected = path.join(pkgRoot, 'adapter', 'codelldb');
      const exists = vi.fn((p: string) => p === expected);

      const result = resolveCodeLLDBExecutableSyncImpl({
        platform: 'linux',
        arch: 'x64',
        exists,
        resolvePlatformPackageRoot: () => pkgRoot
      });

      expect(result).toBe(expected);
      // the vendor candidates first, then the platform-package candidate
      expect(exists).toHaveBeenCalledTimes(3);
      expect(exists.mock.calls[2][0]).toBe(expected);
    });

    it('sync: the vendor tree wins without even resolving the platform package (lazy)', () => {
      const exists = vi.fn().mockReturnValue(true);
      const resolvePlatformPackageRoot = vi.fn().mockReturnValue(pkgRoot);

      const result = resolveCodeLLDBExecutableSyncImpl({
        platform: 'linux',
        arch: 'x64',
        exists,
        resolvePlatformPackageRoot
      });

      expect(exists).toHaveBeenCalledTimes(1);
      expect(result).not.toContain('@debugmcp');
      // Lazy: the require walk never runs when a vendor candidate hits.
      expect(resolvePlatformPackageRoot).not.toHaveBeenCalled();
    });

    it('sync: explicit CODELLDB_PATH beats the installed platform package', () => {
      vi.stubEnv('CODELLDB_PATH', '/custom/pkg/codelldb');
      const packageBinary = path.join(pkgRoot, 'adapter', 'codelldb');
      const exists = vi.fn((p: string) => p === '/custom/pkg/codelldb' || p === packageBinary);
      const resolvePlatformPackageRoot = vi.fn().mockReturnValue(pkgRoot);

      const result = resolveCodeLLDBExecutableSyncImpl({
        platform: 'linux',
        arch: 'x64',
        exists,
        resolvePlatformPackageRoot
      });

      expect(result).toBe('/custom/pkg/codelldb');
      // 4 vendor misses + env hit; the platform package is never consulted.
      expect(exists).toHaveBeenCalledTimes(3);
      expect(resolvePlatformPackageRoot).not.toHaveBeenCalled();
    });

    it('sync: platform package is the last resort when CODELLDB_PATH is set but missing', () => {
      vi.stubEnv('CODELLDB_PATH', '/missing/custom/codelldb');
      const packageBinary = path.join(pkgRoot, 'adapter', 'codelldb');
      const exists = vi.fn((p: string) => p === packageBinary);

      const result = resolveCodeLLDBExecutableSyncImpl({
        platform: 'linux',
        arch: 'x64',
        exists,
        resolvePlatformPackageRoot: () => pkgRoot
      });

      expect(result).toBe(packageBinary);
      // 2 vendor + env + platform package
      expect(exists).toHaveBeenCalledTimes(4);
      expect(exists.mock.calls[3][0]).toBe(packageBinary);
    });

    it('async: resolves the installed platform package after the vendor candidates miss', async () => {
      stubPlatform('linux', 'x64');
      const expected = path.join(pkgRoot, 'adapter', 'codelldb');
      accessMock.mockImplementation((p: string) =>
        p === expected ? Promise.resolve() : Promise.reject(new Error('ENOENT'))
      );

      await expect(
        resolveCodeLLDBExecutable({ resolvePlatformPackageRoot: () => pkgRoot })
      ).resolves.toBe(expected);
      expect(accessMock).toHaveBeenCalledTimes(3);
    });

  });

  describe('platform table drift guards', () => {
    it('matches the PLATFORMS keys in scripts/vendor-codelldb.js', () => {
      const source = readFileSync(new URL('../scripts/vendor-codelldb.js', import.meta.url), 'utf-8');
      const block = source.match(/const PLATFORMS = \{([\s\S]*?)\n\};/);

      expect(block).not.toBeNull();
      const keys = [...block![1].matchAll(/'([a-z0-9-]+)':\s*\{/g)].map((m) => m[1]);
      expect([...keys].sort()).toEqual([...SUPPORTED_CODELLDB_PLATFORM_DIRS].sort());
    });

    it('matches the Rust platforms list in scripts/check-adapters.js', () => {
      const source = readFileSync(new URL('../../../scripts/check-adapters.js', import.meta.url), 'utf-8');
      const match = source.match(/platforms:\s*\[([^\]]+)\]/);

      expect(match).not.toBeNull();
      const keys = match![1].split(',').map((s) => s.trim().replace(/['"]/g, ''));
      expect([...keys].sort()).toEqual([...SUPPORTED_CODELLDB_PLATFORM_DIRS].sort());
    });
  });
});
