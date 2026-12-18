/**
 * Where a tool is looked for when nobody gave its path: in the directories PATH names, and in
 * fixed install locations that ordinary accounts cannot write. Never the working directory,
 * which is what the `which` package and `where.exe` try first on Windows, and what a relative
 * or empty PATH entry means.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { containerPath, findAllOnPath, findOnPath, findProgramOnPath, insidePackage, isBareCommandName, knownDir, packageRootOf, pathDirectories, resolveCommand, unusedInstallHint, whichOnPath, whichOnPathSync } from '@debugmcp/shared';

const win = process.platform === 'win32';
const exe = (name: string): string => (win ? `${name}.exe` : name);
/** Windows gives the extension as PATHEXT spells it (`.EXE`); the file is the same one. */
const spelled = (file: string | undefined): string | undefined => (win ? file?.toLowerCase() : file);

let tmp: string;
let cwd: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tool-lookup-')));
  cwd = process.cwd();
});
afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const place = (dir: string, name: string): string => {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '');
  fs.chmodSync(file, 0o755);
  return file;
};

describe('findOnPath', () => {
  it('finds a tool in a directory PATH names', () => {
    const bin = path.join(tmp, 'bin');
    const tool = place(bin, exe('sometool'));
    expect(spelled(findOnPath('sometool', { env: { PATH: bin } }))).toBe(spelled(tool));
  });

  it('takes the first directory that has it, in PATH order', () => {
    const first = place(path.join(tmp, 'a'), exe('sometool'));
    place(path.join(tmp, 'b'), exe('sometool'));
    const env = { PATH: [path.join(tmp, 'a'), path.join(tmp, 'b')].join(path.delimiter) };
    expect(spelled(findOnPath('sometool', { env }))).toBe(spelled(first));
    expect(findAllOnPath('sometool', { env }).map(spelled)).toEqual([first, path.join(tmp, 'b', exe('sometool'))].map(spelled));
  });

  // The measured defect: `which` and `where.exe` answer with a file in the working directory
  // before they read PATH.
  it('does not find a tool that is only in the working directory', () => {
    place(tmp, exe('sometool'));
    process.chdir(tmp);
    expect(findOnPath('sometool', { env: { PATH: path.join(tmp, 'elsewhere') } })).toBeUndefined();
  });

  // An empty PATH entry means the working directory to a POSIX shell, and so does `.`.
  it.each([
    ['an empty entry', (other: string) => `${path.delimiter}${other}`],
    ['a trailing separator', (other: string) => `${other}${path.delimiter}`],
    ['a dot', (other: string) => `.${path.delimiter}${other}`],
    ['a relative directory', (other: string) => `bin${path.delimiter}${other}`],
  ])('does not read %s in PATH as the working directory', (_label, build) => {
    place(tmp, exe('sometool'));
    place(path.join(tmp, 'bin'), exe('sometool'));
    process.chdir(tmp);
    const env = { PATH: build(path.join(tmp, 'elsewhere')) };
    expect(findOnPath('sometool', { env })).toBeUndefined();
    expect(pathDirectories({ env })).toEqual([path.join(tmp, 'elsewhere')]);
  });

  it('is not a lookup for a name that has a directory in it', () => {
    const bin = path.join(tmp, 'bin');
    place(path.join(bin, 'sub'), exe('sometool'));
    expect(findOnPath(path.join('sub', exe('sometool')), { env: { PATH: bin } })).toBeUndefined();
    expect(findOnPath(path.join(bin, 'sub', exe('sometool')), { env: { PATH: bin } })).toBeUndefined();
  });

  it('does not take a directory for a tool', () => {
    fs.mkdirSync(path.join(tmp, 'bin', exe('sometool')), { recursive: true });
    expect(findOnPath('sometool', { env: { PATH: path.join(tmp, 'bin') } })).toBeUndefined();
  });

  it('answers undefined without a PATH', () => {
    expect(findOnPath('sometool', { env: {} })).toBeUndefined();
  });

  it('stops at the first directory that has it', () => {
    const asked: string[] = [];
    const env = { PATH: ['/a', '/b', '/c'].join(':') };
    expect(findOnPath('sometool', { platform: 'linux', env, isFile: (candidate) => { asked.push(candidate); return candidate !== '/a/sometool'; } })).toBe('/b/sometool');
    expect(asked).toEqual(['/a/sometool', '/b/sometool']);
  });

  it.skipIf(win)('does not take a file that cannot be run', () => {
    const bin = path.join(tmp, 'bin');
    fs.chmodSync(place(bin, 'sometool'), 0o644);
    expect(findOnPath('sometool', { env: { PATH: bin } })).toBeUndefined();
  });

  describe('on Windows', () => {
    const isFile = (existing: string[]) => (candidate: string): boolean => existing.includes(candidate.toLowerCase());
    const win32 = { platform: 'win32' as const };

    it('tries the extensions PATHEXT names, in that order', () => {
      const options = { ...win32, env: { PATH: 'C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, isFile: isFile(['c:\\tools\\rdbg.bat', 'c:\\tools\\rdbg.cmd']) };
      expect(findOnPath('rdbg', options)).toBe('C:\\tools\\rdbg.BAT');
    });

    it('does not take a file without one of those extensions for a bare name', () => {
      const options = { ...win32, env: { PATH: 'C:\\tools', PATHEXT: '.COM;.EXE' }, isFile: isFile(['c:\\tools\\rdbg']) };
      expect(findOnPath('rdbg', options)).toBeUndefined();
    });

    it('takes a name that already carries an extension as it is', () => {
      const options = { ...win32, env: { PATH: 'C:\\tools', PATHEXT: '.COM;.EXE' }, isFile: isFile(['c:\\tools\\python.exe']) };
      expect(findOnPath('python.exe', options)).toBe('C:\\tools\\python.exe');
    });

    // With PATHEXT unset or empty the `which` package tried .EXE, .CMD, .BAT, .COM, in that order.
    it.each([undefined, ''])('tries .EXE first when PATHEXT is %j', (pathext) => {
      const options = { ...win32, env: { PATH: 'C:\\tools', PATHEXT: pathext }, isFile: isFile(['c:\\tools\\netcoredbg.com', 'c:\\tools\\netcoredbg.exe', 'c:\\tools\\netcoredbg.cmd']) };
      expect(findOnPath('netcoredbg', options)).toBe('C:\\tools\\netcoredbg.EXE');
    });

    it('reads the variable whatever its case, as a copied environment has it', () => {
      const options = { ...win32, env: { Path: 'C:\\tools' }, isFile: isFile(['c:\\tools\\go.exe']) };
      expect(findOnPath('go', options)).toBe('C:\\tools\\go.EXE');
    });

    it('reads the spelling that has a value when another spelling is there without one', () => {
      const options = { ...win32, env: { PATH: undefined, Path: 'C:\\tools' }, isFile: isFile(['c:\\tools\\go.exe']) };
      expect(findOnPath('go', options)).toBe('C:\\tools\\go.EXE');
    });

    it('accepts a quoted entry and skips one that is not absolute', () => {
      const options = { ...win32, env: { PATH: '"C:\\Program Files\\Go\\bin";tools;\\tools;C:tools;' } };
      expect(pathDirectories(options)).toEqual(['C:\\Program Files\\Go\\bin']);
    });

    it('accepts a network share', () => {
      expect(pathDirectories({ ...win32, env: { PATH: '\\\\server\\share\\bin' } })).toEqual(['\\\\server\\share\\bin']);
    });
  });
});

// The adapters called the `which` package; this has its call shape and not its first look.
describe('whichOnPath', () => {
  it('answers like findOnPath for a bare name, and rejects when there is nothing', async () => {
    const bin = path.join(tmp, 'bin');
    const tool = place(bin, exe('sometool'));
    expect(spelled(await whichOnPath('sometool', { env: { PATH: bin } }))).toBe(spelled(tool));
    expect((await whichOnPath('sometool', { env: { PATH: bin }, all: true })).map(spelled)).toEqual([spelled(tool)]);
    await expect(whichOnPath('othertool', { env: { PATH: bin } })).rejects.toThrow('not found: othertool');
    expect(whichOnPathSync('othertool', { env: { PATH: bin } })).toBeUndefined();
  });

  it('does not find a bare name in the working directory', async () => {
    place(tmp, exe('sometool'));
    process.chdir(tmp);
    await expect(whichOnPath('sometool', { env: { PATH: path.join(tmp, 'elsewhere') } })).rejects.toThrow('not found');
    await expect(whichOnPath(exe('sometool'), { env: { PATH: path.join(tmp, 'elsewhere') } })).rejects.toThrow('not found');
    expect(whichOnPathSync('sometool', { env: { PATH: '' } })).toBeUndefined();
  });

  // `RUBY_PATH=C:\tools\ruby` names C:\tools\ruby.exe on Windows; without this the lookup fell
  // through to another ruby on PATH.
  it('completes a path the caller gave without an extension, on Windows', async () => {
    const options = {
      platform: 'win32' as const,
      env: { PATH: 'C:\\other', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      isFile: (candidate: string) => ['c:\\tools\\ruby.exe', 'c:\\other\\ruby.exe'].includes(candidate.toLowerCase()),
    };
    expect(await whichOnPath('C:\\tools\\ruby', options)).toBe('C:\\tools\\ruby.EXE');
    expect(whichOnPathSync('C:\\tools\\ruby.exe', options)).toBe('C:\\tools\\ruby.exe');
    expect(whichOnPathSync('C:\\nowhere\\ruby', options)).toBeUndefined();
  });

  it('answers a path the caller gave as it is, when that file exists', async () => {
    const tool = place(path.join(tmp, 'opt'), exe('sometool'));
    expect(await whichOnPath(tool, { env: { PATH: '' } })).toBe(tool);
    await expect(whichOnPath(path.join(tmp, 'opt', 'missing'), { env: { PATH: '' } })).rejects.toThrow('not found');
  });
});

// A fixed location is built from the home directory or LOCALAPPDATA. With that variable unset,
// `path.join('', 'go', 'bin')` is a relative path: a lookup under the working directory.
describe('knownDir', () => {
  it('joins onto an absolute base', () => {
    expect(knownDir(tmp, 'go', 'bin')).toEqual([path.join(tmp, 'go', 'bin')]);
  });

  it.each([undefined, '', 'relative', '.', 'undefined'])('gives nothing for the base %j', (base) => {
    expect(knownDir(base, 'go', 'bin')).toEqual([]);
  });

  it('judges the base by the platform asked about', () => {
    expect(knownDir('C:\\Users\\someone', 'go', 'bin', { platform: 'win32' })).toEqual(['C:\\Users\\someone\\go\\bin']);
    expect(knownDir('/home/someone', 'go', 'bin', { platform: 'linux' })).toEqual(['/home/someone/go/bin']);
    expect(knownDir('C:\\Users\\someone', 'go', { platform: 'linux' })).toEqual([]);
    // Rooted on the current drive, whichever that is: not a place anybody named.
    expect(knownDir('\\Users\\someone', 'go', { platform: 'win32' })).toEqual([]);
  });
});

// Node on Windows starts a program given by bare name from the child's working directory
// before PATH (measured on Node 24.14.1 with NoDefaultCurrentDirectoryInExePath absent, as it
// is under a desktop client). So a bare name is resolved here, on PATH only, and what is handed
// to spawn is a full path: the file found, or a path that cannot exist.
describe('resolveCommand', () => {
  const isFile = (existing: string[]) => (candidate: string): boolean => existing.includes(candidate.toLowerCase());
  const win32 = { platform: 'win32' as const };

  it('gives the file PATH has for a bare name', () => {
    const options = { ...win32, env: { PATH: 'C:\\tools;C:\\other' }, isFile: isFile(['c:\\other\\cargo.exe']) };
    expect(resolveCommand('cargo', options)).toBe('C:\\other\\cargo.exe');
  });

  // The extensions a program start tries, not PATHEXT's: a .cmd or .bat cannot be started
  // without a shell, and Node skips them for a bare name.
  it('tries .com and .exe only, .com first', () => {
    const options = { ...win32, env: { PATH: 'C:\\tools', PATHEXT: '.CMD;.BAT;.EXE' } };
    expect(resolveCommand('tool', { ...options, isFile: isFile(['c:\\tools\\tool.cmd', 'c:\\tools\\tool.bat']) })).toBe('\\\\.\\NUL\\not-on-PATH\\tool');
    expect(resolveCommand('tool', { ...options, isFile: isFile(['c:\\tools\\tool.com', 'c:\\tools\\tool.exe']) })).toBe('C:\\tools\\tool.com');
  });

  it('takes a name that carries an extension as it is, then with .com and .exe', () => {
    const options = { ...win32, env: { PATH: 'C:\\tools' } };
    expect(resolveCommand('powershell.exe', { ...options, isFile: isFile(['c:\\tools\\powershell.exe']) })).toBe('C:\\tools\\powershell.exe');
    expect(resolveCommand('python3.12', { ...options, isFile: isFile(['c:\\tools\\python3.12.exe']) })).toBe('C:\\tools\\python3.12.exe');
  });

  it('gives a path that cannot exist when PATH does not have it, so nothing in the working directory starts', () => {
    const options = { ...win32, env: { PATH: 'C:\\tools' }, isFile: () => false };
    const resolved = resolveCommand('cargo', options);
    expect(resolved).toBe('\\\\.\\NUL\\not-on-PATH\\cargo');
    expect(/^(?:[A-Za-z]:\\|\\\\)/.test(resolved)).toBe(true);
  });

  it('does not read a relative or empty PATH entry', () => {
    const asked: string[] = [];
    resolveCommand('cargo', { ...win32, env: { PATH: ';.;bin;C:\\tools' }, isFile: (candidate) => { asked.push(candidate); return false; } });
    expect(asked.every((candidate) => candidate.startsWith('C:\\tools\\'))).toBe(true);
  });

  it('leaves a path alone', () => {
    const options = { ...win32, env: { PATH: 'C:\\tools' }, isFile: () => false };
    expect(resolveCommand('C:\\Program Files\\Go\\bin\\go.exe', options)).toBe('C:\\Program Files\\Go\\bin\\go.exe');
    expect(resolveCommand('.\\tool.exe', options)).toBe('.\\tool.exe');
    expect(resolveCommand('bin/tool', options)).toBe('bin/tool');
  });

  // Node itself falls back to this process's PATH when the environment it is given has none.
  it('reads this process\'s PATH when the environment given has no PATH at all', () => {
    const saved = process.env.PATH;
    process.env.PATH = 'C:\\fromparent';
    try {
      const isFile = (candidate: string): boolean => candidate.toLowerCase() === 'c:\\fromparent\\node.exe';
      expect(resolveCommand('node', { ...win32, env: { SystemRoot: 'C:\\Windows' }, isFile })).toBe('C:\\fromparent\\node.exe');
      expect(resolveCommand('node', { ...win32, env: { PATH: '' }, isFile })).toBe('\\\\.\\NUL\\not-on-PATH\\node');
    } finally {
      process.env.PATH = saved;
    }
  });

  // execvp reads PATH and nothing else; an empty PATH entry there is the user's own setting.
  it('leaves every command alone off Windows', () => {
    expect(resolveCommand('cargo', { platform: 'linux', env: { PATH: '/usr/bin' }, isFile: () => true })).toBe('cargo');
    expect(resolveCommand('cargo', { platform: 'darwin', env: { PATH: '' }, isFile: () => false })).toBe('cargo');
  });
});

// "Where is this program" for something that will be STARTED: on Windows a start tries .com and
// .exe, not PATHEXT's .cmd and .bat, so a `java.cmd` earlier on PATH does not hide `java.exe`.
describe('findProgramOnPath', () => {
  const isFile = (existing: string[]) => (candidate: string): boolean => existing.includes(candidate.toLowerCase());

  it('skips a .cmd or .bat of that name and takes the .exe further along PATH', () => {
    const options = { platform: 'win32' as const, env: { PATH: 'C:\\shims;C:\\jdk\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, isFile: isFile(['c:\\shims\\java.cmd', 'c:\\jdk\\bin\\java.exe']) };
    expect(findOnPath('java', options)).toBe('C:\\shims\\java.CMD');
    expect(findProgramOnPath('java', options)).toBe('C:\\jdk\\bin\\java.exe');
  });

  // A name with a dot in it is tried as it is first, as a program start does (`.hidden`).
  it('takes the exact file for a name that has a dot in it', () => {
    const options = { platform: 'win32' as const, env: { PATH: 'C:\\tools' }, isFile: isFile(['c:\\tools\\.hidden', 'c:\\tools\\q.x']) };
    expect(findProgramOnPath('.hidden', options)).toBe('C:\\tools\\.hidden');
    expect(findProgramOnPath('q.x', options)).toBe('C:\\tools\\q.x');
  });

  it('is undefined when PATH has no program of that name', () => {
    expect(findProgramOnPath('java', { platform: 'win32', env: { PATH: 'C:\\shims' }, isFile: () => false })).toBeUndefined();
  });

  it('is the PATH lookup off Windows', () => {
    expect(findProgramOnPath('java', { platform: 'linux', env: { PATH: '/opt/jdk/bin' }, isFile: (candidate) => candidate === '/opt/jdk/bin/java' })).toBe('/opt/jdk/bin/java');
  });
});

// A bare name is a name to look up, never a path to test: `existsSync('node')` asks about the
// working directory.
describe('isBareCommandName', () => {
  it.each(['node', 'python3.12', 'netcoredbg', 'g++'])('%s is a bare name', (name) => {
    expect(isBareCommandName(name, 'win32')).toBe(true);
    expect(isBareCommandName(name, 'linux')).toBe(true);
  });
  it.each(['./node', 'bin/node', '/usr/bin/node', ''])('%j is not, anywhere', (name) => {
    expect(isBareCommandName(name, 'win32')).toBe(false);
    expect(isBareCommandName(name, 'linux')).toBe(false);
  });
  // A backslash and a drive prefix are path syntax on Windows; elsewhere they are ordinary
  // characters of a file name.
  it.each(['C:\\tools\\node.exe', '.\\node', 'C:node', 'bin\\node'])('%j is a path on Windows and a bare name elsewhere', (name) => {
    expect(isBareCommandName(name, 'win32')).toBe(false);
    expect(isBareCommandName(name, 'linux')).toBe(true);
  });
});

// A file of the installation is looked for inside the package the code runs from: the nearest
// directory at or above it that holds a package.json.
describe('insidePackage', () => {
  const has = (...files: string[]) => (file: string): boolean => files.map((entry) => path.normalize(entry)).includes(path.normalize(file));
  const root = path.resolve(path.sep, 'proj', 'node_modules', '@debugmcp', 'mcp-debugger');
  const dist = path.join(root, 'dist');

  it('finds the package root above the running code', () => {
    expect(packageRootOf(dist, has(path.join(root, 'package.json')))).toBe(root);
    expect(packageRootOf(path.join(root, 'dist', 'utils'), has(path.join(root, 'package.json')))).toBe(root);
  });

  it('keeps candidates inside the package and drops the ones that climb out of it', () => {
    const exists = has(path.join(root, 'package.json'));
    const inside = path.join(dist, 'packages', 'adapter-java', 'java', 'out');
    const sibling = path.resolve(dist, '..', '..', 'java', 'out');
    const project = path.resolve(dist, '..', '..', '..', '..', 'packages', 'adapter-java', 'java', 'out');
    expect(insidePackage(dist, [sibling, inside, project, path.join(root, 'vendor')], { exists })).toEqual([inside, path.join(root, 'vendor')]);
  });

  it('does not take a directory whose name merely starts like the package root', () => {
    const exists = has(path.join(root, 'package.json'));
    expect(insidePackage(dist, [`${root}-evil${path.sep}x`], { exists })).toEqual([]);
  });

  // Tests and odd layouts: with no package.json in reach, two directories above the running
  // code is the widest any of our layouts needs (dist/utils and src/utils).
  it('falls back to two directories above the running code when no package.json is found', () => {
    const from = path.resolve(path.sep, 'virtual', 'pkg', 'dist', 'utils');
    const exists = (): boolean => false;
    expect(insidePackage(from, [path.resolve(from, '..', '..', 'java'), path.resolve(from, '..', '..', '..', 'java')], { exists })).toEqual([path.resolve(from, '..', '..', 'java')]);
  });
});

// The image keeps the installation under /app. On Windows that spelling means a folder at the
// root of the current drive, which any account may create, so it is no candidate there.
describe('containerPath', () => {
  it('is a candidate on Linux and macOS', () => {
    expect(containerPath('/app/packages/x/dist/y.js', { platform: 'linux' })).toEqual(['/app/packages/x/dist/y.js']);
    expect(containerPath('/app/packages/x/dist/y.js', { platform: 'darwin' })).toEqual(['/app/packages/x/dist/y.js']);
  });

  it('is nothing on Windows', () => {
    expect(containerPath('/app/packages/x/dist/y.js', { platform: 'win32' })).toEqual([]);
  });
});

// Folders at the root of a Windows drive are not searched: any account may create one, and one
// an installer made there is open to every account unless the installer closed it. When a tool
// is missing and one of them holds it, the message says so and how to name it.
describe('unusedInstallHint', () => {
  const exists = (existing: string[]) => (candidate: string): boolean => existing.includes(candidate.toLowerCase());

  it('names the file that is there and the way to use it', () => {
    const hint = unusedInstallHint('cobc', { platform: 'win32', variable: 'COBC_PATH', exists: exists(['c:\\msys64\\ucrt64\\bin\\cobc.exe']) });
    expect(hint).toContain('C:\\msys64\\ucrt64\\bin\\cobc.exe');
    expect(hint).toContain('COBC_PATH');
    expect(hint).toContain('PATH');
  });

  it('says nothing when none of those folders holds the tool', () => {
    expect(unusedInstallHint('cobc', { platform: 'win32', variable: 'COBC_PATH', exists: () => false })).toBeUndefined();
  });

  it('says nothing on other systems', () => {
    expect(unusedInstallHint('cobc', { platform: 'linux', variable: 'COBC_PATH', exists: () => true })).toBeUndefined();
  });
});
