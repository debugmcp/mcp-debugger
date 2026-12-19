/**
 * Unit tests for the cobc locator (issue #759).
 *
 * Every probe is injected — `exists` and `probeVersion` — so nothing here
 * touches the real filesystem or spawns a compiler, except the last block,
 * which exercises the default probe against node itself. Expected paths are built
 * with the same `path.*` calls the source uses, because `path.join` /
 * `path.delimiter` follow the host even when a `platform` argument is passed.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  findCobc,
  cobcEnvironment,
  cobcCandidatePaths,
  parseCobcVersion,
  probeCobcVersion,
  COBC_ENV_PATH_VAR,
  type CobcLocation
} from '../../../src/build/cobc-locator.js';

const BANNER = 'cobc (GnuCOBOL) 3.2.0';

/** An absolute path on the host: PATH entries that are not absolute are not searched. */
const abs = (...parts: string[]): string => path.resolve(path.sep, ...parts);

/**
 * Fake install dirs for the win32-platform cases. Derived from os.tmpdir() so a
 * value placed in PATH never contains the host's path.delimiter: a literal
 * `C:\tools` would be split at the colon on a Linux host.
 */
const TOOLS_DIR = path.join(os.tmpdir(), 'msys64', 'mingw64', 'bin');
const WINDOWS_DIR = path.join(os.tmpdir(), 'Windows');

/** `exists` that answers true for exactly the given paths (case-insensitively, like NTFS). */
function existsFor(...paths: string[]): (p: string) => boolean {
  const known = new Set(paths.map((p) => p.toLowerCase()));
  return (p: string) => known.has(p.toLowerCase());
}

function location(overrides: Partial<CobcLocation> = {}): CobcLocation {
  const binDir = abs('opt', 'gnucobol', 'bin');
  return {
    path: path.join(binDir, 'cobc'),
    binDir,
    prefix: abs('opt', 'gnucobol'),
    versionLine: BANNER,
    version: '3.2.0',
    ...overrides
  };
}

describe('cobcCandidatePaths', () => {
  // GnuCOBOL installs on Windows under MSYS2, in a folder at the root of the drive that any
  // account can change: it is used when PATH or COBC_PATH names it, and not searched for.
  it('lists no install dir on win32', () => {
    expect(cobcCandidatePaths('win32')).toEqual([]);
  });

  it('prefers Homebrew locations on darwin', () => {
    expect(cobcCandidatePaths('darwin')).toEqual(['/opt/homebrew/bin/cobc', '/usr/local/bin/cobc', '/usr/bin/cobc']);
  });

  it('falls back to the distro locations elsewhere', () => {
    expect(cobcCandidatePaths('linux')).toEqual(['/usr/bin/cobc', '/usr/local/bin/cobc']);
    expect(cobcCandidatePaths('freebsd')).toEqual(['/usr/bin/cobc', '/usr/local/bin/cobc']);
  });
});

describe('parseCobcVersion', () => {
  it('extracts the dotted version from the banner', () => {
    expect(parseCobcVersion('cobc (GnuCOBOL) 3.2.0')).toBe('3.2.0');
    expect(parseCobcVersion('cobc (GnuCOBOL) 3.1.2.0')).toBe('3.1.2');
    expect(parseCobcVersion('cobc (GnuCOBOL) 3.2')).toBe('3.2');
  });

  it('returns null for a null banner or one without a version', () => {
    expect(parseCobcVersion(null)).toBeNull();
    expect(parseCobcVersion('')).toBeNull();
    expect(parseCobcVersion('cobc: command not found')).toBeNull();
  });
});

describe('findCobc', () => {
  it('does not search a folder at the root of the drive that PATH does not name', async () => {
    const exists = vi.fn(() => true);
    const found = await findCobc({ env: { PATH: '' }, platform: 'win32', exists, probeVersion: async () => BANNER });
    expect(found).toBeNull();
    expect(exists).not.toHaveBeenCalled();
  });

  // An empty or relative PATH entry is the working directory.
  it('does not look for cobc under the working directory', async () => {
    const asked: string[] = [];
    const found = await findCobc({
      env: { PATH: ['', '.', 'bin', abs('real')].join(path.delimiter) },
      platform: 'linux',
      exists: (candidate) => { asked.push(candidate); return candidate === path.join(abs('real'), 'cobc'); },
      probeVersion: async () => BANNER
    });
    expect(found?.path).toBe(path.join(abs('real'), 'cobc'));
    expect(asked.every((candidate) => path.isAbsolute(candidate))).toBe(true);
  });

  it('uses COBC_PATH first when it exists and runs', async () => {
    const explicit = abs('opt', 'cobol', 'bin', 'cobc');
    const onPath = abs('usr', 'bin', 'cobc');
    const probe = vi.fn(async () => BANNER);

    const found = await findCobc({
      env: { [COBC_ENV_PATH_VAR]: explicit, PATH: abs('usr', 'bin') },
      platform: 'linux',
      exists: existsFor(explicit, onPath),
      probeVersion: probe
    });

    expect(found).toEqual({
      path: explicit,
      binDir: abs('opt', 'cobol', 'bin'),
      prefix: abs('opt', 'cobol'),
      versionLine: BANNER,
      version: '3.2.0'
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(explicit);
  });

  it('ignores a COBC_PATH that does not exist and falls through to PATH', async () => {
    const onPath = abs('usr', 'local', 'bin', 'cobc');
    const probe = vi.fn(async () => BANNER);

    const found = await findCobc({
      env: { [COBC_ENV_PATH_VAR]: '/nowhere/cobc', PATH: [abs('nope'), abs('usr', 'local', 'bin')].join(path.delimiter) },
      platform: 'linux',
      exists: existsFor(onPath),
      probeVersion: probe
    });

    expect(found?.path).toBe(onPath);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('ignores a whitespace-only COBC_PATH', async () => {
    const onPath = abs('usr', 'bin', 'cobc');
    const found = await findCobc({
      env: { [COBC_ENV_PATH_VAR]: '   ', PATH: abs('usr', 'bin') },
      platform: 'linux',
      exists: existsFor(onPath),
      probeVersion: async () => BANNER
    });
    expect(found?.path).toBe(onPath);
  });

  it('walks PATH in order and takes the first cobc that exists', async () => {
    const first = abs('first', 'cobc');
    const second = abs('second', 'cobc');
    const found = await findCobc({
      env: { PATH: [abs('empty'), abs('first'), abs('second')].join(path.delimiter) },
      platform: 'linux',
      exists: existsFor(first, second),
      probeVersion: async () => BANNER
    });
    expect(found?.path).toBe(first);
  });

  it('tries cobc.exe before the bare name on win32 and reads the Path spelling', async () => {
    const exe = path.join(TOOLS_DIR, 'cobc.exe');
    const bare = path.join(TOOLS_DIR, 'cobc');
    const found = await findCobc({
      env: { Path: TOOLS_DIR },
      platform: 'win32',
      exists: existsFor(exe, bare),
      probeVersion: async () => BANNER
    });
    expect(found?.path).toBe(exe);
    expect(found?.binDir).toBe(TOOLS_DIR);
  });

  it('accepts the bare name on win32 when there is no .exe', async () => {
    const bare = path.join(TOOLS_DIR, 'cobc');
    const found = await findCobc({
      env: { PATH: TOOLS_DIR },
      platform: 'win32',
      exists: existsFor(bare),
      probeVersion: async () => BANNER
    });
    expect(found?.path).toBe(bare);
  });

  it('falls back to the well-known install locations when PATH has nothing', async () => {
    const found = await findCobc({
      env: { PATH: '' },
      platform: 'darwin',
      exists: existsFor('/usr/local/bin/cobc'),
      probeVersion: async () => BANNER
    });
    expect(found?.path).toBe('/usr/local/bin/cobc');
    expect(found?.binDir).toBe(path.dirname('/usr/local/bin/cobc'));
  });

  it('skips a candidate whose --version does not run and keeps looking', async () => {
    const explicit = abs('broken', 'cobc');
    const onPath = abs('usr', 'bin', 'cobc');
    const probe = vi.fn(async (command: string) => (command === explicit ? null : BANNER));

    const found = await findCobc({
      env: { [COBC_ENV_PATH_VAR]: explicit, PATH: abs('usr', 'bin') },
      platform: 'linux',
      exists: existsFor(explicit, onPath),
      probeVersion: probe
    });

    expect(found?.path).toBe(onPath);
    expect(probe.mock.calls.map(([command]) => command)).toEqual([explicit, onPath]);
  });

  it('returns null when no candidate exists or runs', async () => {
    const probe = vi.fn(async () => null);
    const found = await findCobc({
      env: { PATH: '/nowhere' },
      platform: 'linux',
      exists: () => false,
      probeVersion: probe
    });
    expect(found).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('probes a path only once even when COBC_PATH and PATH name it in different case', async () => {
    const probe = vi.fn(async () => null);
    const explicit = path.join(TOOLS_DIR.toUpperCase(), 'cobc.exe');
    await findCobc({
      env: { [COBC_ENV_PATH_VAR]: explicit, Path: TOOLS_DIR },
      platform: 'win32',
      exists: existsFor(path.join(TOOLS_DIR, 'cobc.exe')),
      probeVersion: probe
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(explicit);
  });

  it('records configDir and copyDir only when the install has them', async () => {
    const cobc = abs('opt', 'gnucobol', 'bin', 'cobc');
    const prefix = abs('opt', 'gnucobol');
    const configDir = path.join(prefix, 'share', 'gnucobol', 'config');
    const copyDir = path.join(prefix, 'share', 'gnucobol', 'copy');

    const withConfig = await findCobc({
      env: { [COBC_ENV_PATH_VAR]: cobc },
      platform: 'linux',
      exists: existsFor(cobc, configDir),
      probeVersion: async () => BANNER
    });
    expect(withConfig?.configDir).toBe(configDir);
    expect(withConfig).not.toHaveProperty('copyDir');

    const withBoth = await findCobc({
      env: { [COBC_ENV_PATH_VAR]: cobc },
      platform: 'linux',
      exists: existsFor(cobc, configDir, copyDir),
      probeVersion: async () => BANNER
    });
    expect(withBoth?.configDir).toBe(configDir);
    expect(withBoth?.copyDir).toBe(copyDir);
  });

  it('keeps the raw banner and the parsed version side by side', async () => {
    const cobc = abs('usr', 'bin', 'cobc');
    const found = await findCobc({
      env: { [COBC_ENV_PATH_VAR]: cobc },
      platform: 'linux',
      exists: existsFor(cobc),
      probeVersion: async () => 'cobc (GnuCOBOL) 3.1.2.0'
    });
    expect(found?.versionLine).toBe('cobc (GnuCOBOL) 3.1.2.0');
    expect(found?.version).toBe('3.1.2');
  });
});

describe('cobcEnvironment', () => {
  it('prepends the cobc bin dir to PATH and keeps the rest of the base env', () => {
    const loc = location();
    const base = { PATH: ['/usr/bin', '/bin'].join(path.delimiter), HOME: '/home/jf' };

    const env = cobcEnvironment(loc, base, 'linux');

    expect(env.PATH).toBe([loc.binDir, '/usr/bin', '/bin'].join(path.delimiter));
    expect(env.HOME).toBe('/home/jf');
  });

  it('does not prepend again when the bin dir is already on PATH (case-insensitively)', () => {
    const loc = location();
    const already = ['/usr/bin', loc.binDir.toUpperCase()].join(path.delimiter);

    const env = cobcEnvironment(loc, { PATH: already }, 'linux');

    expect(env.PATH).toBe(already);
  });

  it('writes through the existing Path key on win32 instead of adding a second one', () => {
    const loc = location({ path: path.join(TOOLS_DIR, 'cobc.exe'), binDir: TOOLS_DIR, prefix: path.dirname(TOOLS_DIR) });

    const env = cobcEnvironment(loc, { Path: WINDOWS_DIR }, 'win32');

    expect(env.Path).toBe([TOOLS_DIR, WINDOWS_DIR].join(path.delimiter));
    expect(env).not.toHaveProperty('PATH');
  });

  it('creates PATH on win32 when the base has no path variable at all', () => {
    const loc = location({ binDir: TOOLS_DIR });
    const env = cobcEnvironment(loc, {}, 'win32');
    expect(env.PATH).toBe(TOOLS_DIR);
  });

  it('pins COB_CONFIG_DIR and COB_COPY_DIR from the install when the caller has not set them', () => {
    const loc = location({ configDir: abs('opt', 'gnucobol', 'share', 'gnucobol', 'config'), copyDir: abs('opt', 'gnucobol', 'share', 'gnucobol', 'copy') });

    const env = cobcEnvironment(loc, { PATH: '' }, 'linux');

    expect(env.COB_CONFIG_DIR).toBe(loc.configDir);
    expect(env.COB_COPY_DIR).toBe(loc.copyDir);
  });

  it('keeps caller-set COB_CONFIG_DIR / COB_COPY_DIR', () => {
    const loc = location({ configDir: '/install/config', copyDir: '/install/copy' });

    const env = cobcEnvironment(loc, { COB_CONFIG_DIR: '/mine/config', COB_COPY_DIR: '/mine/copy' }, 'linux');

    expect(env.COB_CONFIG_DIR).toBe('/mine/config');
    expect(env.COB_COPY_DIR).toBe('/mine/copy');
  });

  it('sets no COB_* keys when the install has no config/copy dirs', () => {
    const env = cobcEnvironment(location(), { PATH: '' }, 'linux');
    expect(env).not.toHaveProperty('COB_CONFIG_DIR');
    expect(env).not.toHaveProperty('COB_COPY_DIR');
  });

  it('drops non-string base values and never mutates the base', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin', UNSET: undefined };
    const snapshot = { ...base };

    const env = cobcEnvironment(location(), base, 'linux');

    expect(env).not.toHaveProperty('UNSET');
    expect(base).toEqual(snapshot);
  });
});

describe('probeCobcVersion (the default `--version` probe)', () => {
  it('returns the first non-empty stdout line of `<command> --version`', async () => {
    expect(await probeCobcVersion(process.execPath)).toMatch(/^v\d+\.\d+\.\d+/);
  });

  it('returns null when the command cannot be spawned', async () => {
    expect(await probeCobcVersion(path.join(os.tmpdir(), `no-such-cobc-${process.pid}`))).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('returns null on a non-zero exit even when a banner was printed', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cobc-probe-'));
    const script = path.join(dir, 'cobc');
    writeFileSync(script, '#!/bin/sh\necho "cobc (GnuCOBOL) 9.9.9"\nexit 1\n', { mode: 0o755 });
    try {
      expect(await probeCobcVersion(script)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
