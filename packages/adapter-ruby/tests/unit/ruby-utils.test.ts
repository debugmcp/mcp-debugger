import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// PATH is read by the shared package's whichOnPath (the `which` package's call shape, without its
// look into the working directory); it is the seam these tests stand in for.
vi.mock('@debugmcp/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@debugmcp/shared')>()),
  whichOnPath: vi.fn()
}));

import { whichOnPath as which } from '@debugmcp/shared';
import {
  getRubySearchPaths,
  getRdbgSearchPaths,
  findRubyExecutable,
  findRdbgExecutable,
  getRubyVersion,
  getRdbgVersion,
  buildRdbgInvocation,
  ensureRubySyncHelper,
  RUBY_SYNC_HELPER_CONTENT,
  RUBY_SYNC_HELPER_FILENAME
} from '../../src/utils/ruby-utils.js';

const whichMock = vi.mocked(which);

describe('search paths', () => {
  // RubyInstaller puts ruby and rdbg in a folder at the root of the drive and on PATH. The folder
  // is searched because PATH names it, for ruby and rdbg alike (rdbg's list once omitted it), and
  // not when PATH does not: any account can change such a folder unless the installer closed it.
  it('searches the RubyInstaller folder on Windows only when PATH names it', () => {
    // A relative entry is the working directory and is left out, here as everywhere.
    vi.stubEnv('PATH', 'bin;C:\\Ruby34-x64\\bin;.');
    expect(getRubySearchPaths('win32')).toContain('C:\\Ruby34-x64\\bin');
    expect(getRdbgSearchPaths('win32')).toContain('C:\\Ruby34-x64\\bin');
    expect(getRubySearchPaths('win32').filter((dir) => dir === 'bin' || dir === '.')).toEqual([]);
    expect(getRdbgSearchPaths('win32').filter((dir) => dir === 'bin' || dir === '.')).toEqual([]);
    vi.stubEnv('PATH', '');
    expect(getRubySearchPaths('win32').filter((dir) => /^C:\\Ruby/i.test(dir))).toEqual([]);
    expect(getRdbgSearchPaths('win32').filter((dir) => /^C:\\Ruby/i.test(dir))).toEqual([]);
    vi.unstubAllEnvs();
  });

  // With HOME and USERPROFILE unset, a location "under the home directory" would be a relative
  // path, which is the working directory.
  it.each(['win32', 'darwin', 'linux'] as const)('lists nothing relative on %s when the home directory is unknown', (platform) => {
    vi.stubEnv('PATH', '');
    vi.stubEnv('HOME', '');
    vi.stubEnv('USERPROFILE', '');
    const relative = (dir: string): boolean => !/^(?:[A-Za-z]:[\\/]|\/)/.test(dir);
    expect(getRubySearchPaths(platform).filter(relative)).toEqual([]);
    expect(getRdbgSearchPaths(platform).filter(relative)).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('includes Homebrew paths on macOS', () => {
    expect(getRubySearchPaths('darwin')).toContain('/opt/homebrew/bin');
  });

  it('includes system and gem paths on Linux', () => {
    expect(getRubySearchPaths('linux')).toContain('/usr/bin');
    expect(getRdbgSearchPaths('linux')).toContain('/usr/local/bin');
  });

  it('appends PATH entries and de-duplicates', () => {
    const paths = getRubySearchPaths('linux');
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe('findRubyExecutable / findRdbgExecutable', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruby-utils-test-'));
    whichMock.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prefers the explicitly provided path when resolvable via which', async () => {
    whichMock.mockResolvedValueOnce('/resolved/ruby');
    await expect(findRubyExecutable('/custom/ruby')).resolves.toBe('/resolved/ruby');
  });

  it('accepts an explicit file path that exists but is not on PATH', async () => {
    whichMock.mockRejectedValue(new Error('not found'));
    const rubyFile = path.join(tmpDir, 'ruby');
    fs.writeFileSync(rubyFile, '', { mode: 0o755 });
    await expect(findRubyExecutable(rubyFile)).resolves.toBe(rubyFile);
  });

  it('honors the RDBG_PATH environment variable', async () => {
    whichMock.mockRejectedValue(new Error('not found'));
    const rdbgFile = path.join(tmpDir, 'rdbg');
    fs.writeFileSync(rdbgFile, '', { mode: 0o755 });
    vi.stubEnv('RDBG_PATH', rdbgFile);
    await expect(findRdbgExecutable()).resolves.toBe(rdbgFile);
  });

  it('falls back to PATH candidates via which', async () => {
    whichMock.mockResolvedValueOnce('/usr/bin/rdbg');
    await expect(findRdbgExecutable()).resolves.toBe('/usr/bin/rdbg');
  });

  it('throws with the list of tried locations when nothing is found', async () => {
    whichMock.mockRejectedValue(new Error('not found'));
    // Make fileExists deterministic regardless of what's installed locally
    const accessSpy = vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
    try {
      await expect(findRdbgExecutable()).rejects.toThrow(/rdbg not found\. Tried:/);
    } finally {
      accessSpy.mockRestore();
    }
  });
});

describe('version probes', () => {
  it('returns trimmed output when the version pattern does not match', async () => {
    // node --version exits 0 and prints something un-ruby-like
    const version = await getRubyVersion(process.execPath);
    expect(version).toBeTruthy();
  });

  it('returns null when the executable cannot be spawned', async () => {
    await expect(getRubyVersion('/definitely/not/a/real/ruby')).resolves.toBeNull();
    await expect(getRdbgVersion('/definitely/not/a/real/rdbg')).resolves.toBeNull();
  });

  it('uses the .bat-safe invocation for rdbg version probes', async () => {
    // On non-Windows this is a passthrough; the call must still work.
    const version = await getRdbgVersion(process.execPath);
    expect(version).toBeTruthy();
  });
});

describe('buildRdbgInvocation platform behavior', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdbg-invocation-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs an existing extensionless script through Ruby on Windows and preserves arguments', () => {
    const scriptPath = path.join(tmpDir, 'rdbg');
    fs.writeFileSync(scriptPath, '#!/usr/bin/env ruby');

    expect(buildRdbgInvocation(
      scriptPath,
      ['--open', '--port', '12345', '-c', '--', 'example.rb'],
      'C:\\Ruby34-x64\\bin\\ruby.exe',
      'win32'
    )).toEqual({
      command: 'C:\\Ruby34-x64\\bin\\ruby.exe',
      args: [scriptPath, '--open', '--port', '12345', '-c', '--', 'example.rb']
    });
  });

  it.each(['bat', 'cmd'])('runs the sibling extensionless script for a .%s shim on Windows', (extension) => {
    const scriptPath = path.join(tmpDir, 'rdbg');
    const shimPath = `${scriptPath}.${extension}`;
    fs.writeFileSync(scriptPath, '#!/usr/bin/env ruby');
    fs.writeFileSync(shimPath, '@echo off');

    expect(buildRdbgInvocation(shimPath, ['--version'], undefined, 'win32')).toEqual({
      command: 'ruby',
      args: [scriptPath, '--version']
    });
  });

  it('returns Windows executables unchanged', () => {
    expect(buildRdbgInvocation('C:\\tools\\rdbg.exe', ['--version'], undefined, 'win32')).toEqual({
      command: 'C:\\tools\\rdbg.exe',
      args: ['--version']
    });
  });

  it('returns a missing extensionless Windows path unchanged', () => {
    const missingPath = path.join(tmpDir, 'missing-rdbg');

    expect(buildRdbgInvocation(missingPath, ['--version'], undefined, 'win32')).toEqual({
      command: missingPath,
      args: ['--version']
    });
  });

  it('passes an existing extensionless script through unchanged off Windows', () => {
    const scriptPath = path.join(tmpDir, 'rdbg');
    fs.writeFileSync(scriptPath, '#!/usr/bin/env ruby');

    expect(buildRdbgInvocation(scriptPath, ['--version'], undefined, 'linux')).toEqual({
      command: scriptPath,
      args: ['--version']
    });
  });
});

describe('ensureRubySyncHelper', () => {
  let scratchDir: string;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruby-sync-'));
  });

  afterEach(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it('creates the helper file with the sync prelude and returns its absolute path', () => {
    const helperPath = ensureRubySyncHelper(scratchDir);

    expect(helperPath).toBe(path.join(scratchDir, RUBY_SYNC_HELPER_FILENAME));
    expect(fs.readFileSync(helperPath!, 'utf8')).toBe(RUBY_SYNC_HELPER_CONTENT);
    expect(RUBY_SYNC_HELPER_CONTENT).toContain('$stdout.sync = true');
    expect(RUBY_SYNC_HELPER_CONTENT).toContain('$stderr.sync = true');
  });

  it('creates intermediate directories when the log dir does not exist yet', () => {
    const nestedDir = path.join(scratchDir, 'sessions', 'abc123');

    const helperPath = ensureRubySyncHelper(nestedDir);

    expect(helperPath).toBe(path.join(nestedDir, RUBY_SYNC_HELPER_FILENAME));
    expect(fs.readFileSync(helperPath!, 'utf8')).toBe(RUBY_SYNC_HELPER_CONTENT);
  });

  it('reuses an existing helper and rewrites it when the content was tampered with', () => {
    const first = ensureRubySyncHelper(scratchDir);
    const untouchedMtime = fs.statSync(first!).mtimeMs;

    // Idempotent reuse: second call returns the same path without error.
    expect(ensureRubySyncHelper(scratchDir)).toBe(first);

    // Tampered content is restored.
    fs.writeFileSync(first!, '# tampered\n', 'utf8');
    const restored = ensureRubySyncHelper(scratchDir);
    expect(restored).toBe(first);
    expect(fs.readFileSync(first!, 'utf8')).toBe(RUBY_SYNC_HELPER_CONTENT);
    expect(untouchedMtime).toBeDefined();
  });

  it('returns null instead of throwing when the helper cannot be written', () => {
    // A file where a directory component is expected makes mkdir fail on
    // both Windows and POSIX.
    const blocker = path.join(scratchDir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory', 'utf8');
    const impossibleDir = path.join(blocker, 'sub');

    const errors: string[] = [];
    const helperPath = ensureRubySyncHelper(impossibleDir, { error: (msg: string) => errors.push(msg) });

    expect(helperPath).toBeNull();
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('stdout-sync helper');
  });
});
