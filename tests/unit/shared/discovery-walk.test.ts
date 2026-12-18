/**
 * How far an upward search for a project may look. A directory that other accounts can add
 * names to, without being able to touch what is already in it, is a sticky directory its group
 * or everyone can write: /tmp. A marker there (pubspec.yaml, Cargo.toml, pytest.ini) may be
 * anybody's, so discovery reads nothing from such a directory and does not walk above it.
 *
 * A directory others can write WITHOUT the sticky bit is not one of these: whoever can write it
 * can replace the program itself, so a marker adds nothing. That keeps the rule free of owner
 * comparisons, which a container running as uid 0 over a project owned by a host uid would fail.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoveryDirectories, isSharedDrop, jsRunnerProjectRoot } from '@debugmcp/shared';
import { directoryAbovePackage } from '../../../packages/adapter-python/src/utils/package-root.js';

const posix = process.platform !== 'win32';

const DIR = 0o040000;
const modes = (table: Record<string, number>) => (dir: string): { mode: number } => {
  const mode = table[dir];
  if (mode === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return { mode: DIR | mode };
};

describe('isSharedDrop', () => {
  const linux = { platform: 'linux' as const };

  it.each([
    ['/tmp, sticky and open to all', 0o1777, true],
    ['a sticky group drop', 0o1770, true],
    ['a sticky directory only its owner writes', 0o1755, false],
    ['a home directory', 0o750, false],
    ['a project under a umask of 002', 0o775, false],
    // Not sticky: whoever can write it can already rename the project away.
    ['a folder a Windows host mounts into a container', 0o777, false],
    ['a setgid team directory', 0o2775, false],
  ])('%s: %s', (_label, mode, expected) => {
    expect(isSharedDrop('/x', { ...linux, stat: modes({ '/x': mode }) })).toBe(expected);
  });

  it('is false for a directory that cannot be read', () => {
    expect(isSharedDrop('/gone', { ...linux, stat: modes({}) })).toBe(false);
  });

  it('is never true on Windows, where there is no mode to read', () => {
    expect(isSharedDrop('C:\\Users\\Public', { platform: 'win32', stat: () => ({ mode: DIR | 0o1777 }) })).toBe(false);
  });
});

describe('discoveryDirectories', () => {
  const linux = { platform: 'linux' as const };
  const list = (start: string, table: Record<string, number>, extra: object = {}): string[] =>
    [...discoveryDirectories(start, { ...linux, stat: modes(table), ...extra })];

  it('walks from the start to the root', () => {
    expect(list('/home/someone/project/src', { '/home/someone/project/src': 0o755, '/home/someone/project': 0o755, '/home/someone': 0o750, '/home': 0o755, '/': 0o755 }))
      .toEqual(['/home/someone/project/src', '/home/someone/project', '/home/someone', '/home', '/']);
  });

  it('ends below a shared drop', () => {
    expect(list('/tmp/someone/project', { '/tmp/someone/project': 0o700, '/tmp/someone': 0o700, '/tmp': 0o1777, '/': 0o755 }))
      .toEqual(['/tmp/someone/project', '/tmp/someone']);
  });

  it('gives nothing when the start is itself a shared drop', () => {
    expect(list('/tmp', { '/tmp': 0o1777, '/': 0o755 })).toEqual([]);
  });

  it('walks through a container mount that reports every directory as open to all', () => {
    expect(list('/workspace/app/lib', { '/workspace/app/lib': 0o777, '/workspace/app': 0o777, '/workspace': 0o777, '/': 0o755 }))
      .toEqual(['/workspace/app/lib', '/workspace/app', '/workspace', '/']);
  });

  it('walks over directories that do not exist, as a caller with its own file system does', () => {
    expect(list('/virtual/project/src', {})).toEqual(['/virtual/project/src', '/virtual/project', '/virtual', '/']);
  });

  it('stops after the number of directories asked for', () => {
    expect(list('/a/b/c/d', {}, { limit: 2 })).toEqual(['/a/b/c/d', '/a/b/c']);
  });

  it('walks a Windows path with Windows rules, checking nothing', () => {
    expect([...discoveryDirectories('C:\\work\\app\\lib', { platform: 'win32', stat: () => ({ mode: DIR | 0o1777 }) })])
      .toEqual(['C:\\work\\app\\lib', 'C:\\work\\app', 'C:\\work', 'C:\\']);
  });

  describe.skipIf(!posix)('on a real file system', () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-discovery-'))); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    it('ends below a directory made sticky and open to all', () => {
      const drop = path.join(tmp, 'drop');
      const mine = path.join(drop, 'mine', 'project');
      fs.mkdirSync(mine, { recursive: true, mode: 0o700 });
      fs.chmodSync(drop, 0o1777);
      expect(isSharedDrop(drop)).toBe(true);
      expect([...discoveryDirectories(mine)]).toEqual([mine, path.join(drop, 'mine')]);
    });

    it('judges the directory a link leads to', () => {
      const drop = path.join(tmp, 'drop');
      fs.mkdirSync(drop);
      fs.chmodSync(drop, 0o1777);
      fs.symlinkSync(drop, path.join(tmp, 'link'));
      expect(isSharedDrop(path.join(tmp, 'link'))).toBe(true);
    });

    it('does not stop at the system temp directory when the search starts in a project below it', () => {
      const project = path.join(tmp, 'project', 'src');
      fs.mkdirSync(project, { recursive: true });
      const walked = [...discoveryDirectories(project)];
      expect(walked.slice(0, 3)).toEqual([project, path.join(tmp, 'project'), tmp]);
    });
  });
});

// Two searches answer with the PARENT of a directory they walked. The parent must be one the
// walk was allowed into as well: a `node_modules` or a package directly inside /tmp must not
// make /tmp the working directory.
describe('searches that answer with a parent directory', () => {
  const linux = { platform: 'linux' as const };

  describe('jsRunnerProjectRoot', () => {
    it('is the directory holding the outermost node_modules', () => {
      const stat = modes({ '/home/someone/app/node_modules/.bin': 0o755, '/home/someone/app/node_modules': 0o755, '/home/someone/app': 0o755, '/home/someone': 0o750, '/home': 0o755, '/': 0o755 });
      expect(jsRunnerProjectRoot('/home/someone/app/node_modules/.bin/vitest', { ...linux, stat })).toBe('/home/someone/app');
    });

    it('is not a shared drop that a node_modules lies directly in', () => {
      const stat = modes({ '/tmp/node_modules/pkg': 0o700, '/tmp/node_modules': 0o700, '/tmp': 0o1777, '/': 0o755 });
      expect(jsRunnerProjectRoot('/tmp/node_modules/pkg/run.ts', { ...linux, stat })).toBeUndefined();
    });
  });

  describe('directoryAbovePackage', () => {
    // The helper joins with the host's separator; the fixture paths are POSIX ones.
    const has = (...files: string[]) => (file: string): boolean => files.includes(file.replace(/\\/g, '/'));

    it('is the directory above the top-most package', () => {
      const stat = modes({ '/home/someone/src/pkg/sub': 0o755, '/home/someone/src/pkg': 0o755, '/home/someone/src': 0o755 });
      expect(directoryAbovePackage('/home/someone/src/pkg/sub', has('/home/someone/src/pkg/sub/__init__.py', '/home/someone/src/pkg/__init__.py'), { ...linux, stat }))
        .toBe('/home/someone/src');
    });

    it('is the file\'s own directory outside any package', () => {
      expect(directoryAbovePackage('/home/someone/scratch', has(), { ...linux, stat: modes({ '/home/someone/scratch': 0o755 }) })).toBe('/home/someone/scratch');
    });

    // `python -m` puts the working directory first on its module path.
    it('is undefined when the directory above the package is a shared drop', () => {
      const stat = modes({ '/tmp/mypkg/sub': 0o700, '/tmp/mypkg': 0o700, '/tmp': 0o1777, '/': 0o755 });
      expect(directoryAbovePackage('/tmp/mypkg/sub', has('/tmp/mypkg/sub/__init__.py', '/tmp/mypkg/__init__.py'), { ...linux, stat })).toBeUndefined();
    });

    it('does not take an __init__.py lying in a shared drop for a package', () => {
      const stat = modes({ '/tmp/mine/pkg': 0o700, '/tmp/mine': 0o700, '/tmp': 0o1777, '/': 0o755 });
      expect(directoryAbovePackage('/tmp/mine/pkg', has('/tmp/mine/pkg/__init__.py', '/tmp/__init__.py'), { ...linux, stat })).toBe('/tmp/mine');
    });
  });
});
