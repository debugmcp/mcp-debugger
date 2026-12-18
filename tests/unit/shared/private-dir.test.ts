/**
 * Where the server keeps what it writes outside the user's project, and which directories it
 * believes are this account's own. The system temp directory is shared between accounts on most
 * Linux machines, so a directory there is used only when this account owns it and nobody else can
 * write into it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrivateState, ensureOwnDirectoryChain, privateStatePath, stemForDerivedName, whyNotOwnDirectory, whyNotOwnFile } from '@debugmcp/shared';

const posix = process.platform !== 'win32';
const myUid = process.getuid?.();
const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;
/** A directory link that needs no privilege on Windows either. */
const linkDir = (target: string, link: string): void => fs.symlinkSync(target, link, 'junction');

let tmp: string;
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-private-dir-'))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

// Per-user state does not belong in a namespace that is shared. Where the temp directory is this
// account's own (macOS, a private TMPDIR; Windows, where it is per user) the state directory
// stays `<tmp>/debug-mcp-server`. Where the temp directory is shared (Linux /tmp) it is under
// the home directory. A fresh random directory is the last resort.
describe('where the state directory is', () => {
  const inTmp = (): string => path.join(tmp, 'debug-mcp-server');
  let home: string;
  beforeEach(() => {
    home = path.join(tmp, 'home');
    fs.mkdirSync(home);
  });
  const inHome = (): string => path.join(home, '.local', 'state', 'mcp-debugger');
  const sharedTmp = (): string => {
    const shared = path.join(tmp, 'shared-tmp');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o1777);
    return shared;
  };

  it('is <tmp>/debug-mcp-server when the temp directory is this account\'s own', () => {
    const state = createPrivateState({ tmp, home });
    expect(state.dir()).toBe(inTmp());
    expect(state.notice()).toBeUndefined();
    if (posix) expect(modeOf(inTmp())).toBe(0o700);
    expect(fs.existsSync(path.join(home, '.local'))).toBe(false);
  });

  it('creates a temp directory that does not exist yet, as the versions before did', () => {
    const nested = path.join(tmp, 'not', 'there', 'yet');
    expect(createPrivateState({ tmp: nested, home }).dir()).toBe(path.join(nested, 'debug-mcp-server'));
    if (posix) expect(modeOf(nested)).toBe(0o700);
  });

  // Whether a group is the account's alone cannot be verified from here, so a temp directory
  // its group can write into counts as shared, like /tmp.
  it.skipIf(!posix)('treats a temp directory its group can write into as shared', () => {
    fs.chmodSync(tmp, 0o775);
    expect(createPrivateState({ tmp, home }).dir()).toBe(inHome());
    expect(fs.existsSync(inTmp())).toBe(false);
  });

  it.skipIf(!posix)('is under the home directory when the temp directory is shared, and uses nothing in it', () => {
    const shared = sharedTmp();
    fs.mkdirSync(path.join(shared, 'debug-mcp-server'), { mode: 0o700 });
    const state = createPrivateState({ tmp: shared, home });
    expect(state.dir()).toBe(inHome());
    expect(modeOf(inHome())).toBe(0o700);
    expect(state.notice()).toBeUndefined();
    expect(fs.readdirSync(path.join(shared, 'debug-mcp-server'))).toEqual([]);
    expect(state.path('sessions')).toBe(path.join(inHome(), 'sessions'));
  });

  it.skipIf(!posix)('honours XDG_STATE_HOME when it is an absolute path', () => {
    const xdg = path.join(tmp, 'xdg-state');
    expect(createPrivateState({ tmp: sharedTmp(), home, xdgStateHome: xdg }).dir()).toBe(path.join(xdg, 'mcp-debugger'));
    expect(createPrivateState({ tmp: path.join(tmp, 'shared-tmp'), home, xdgStateHome: 'relative/path' }).dir()).toBe(inHome());
  });

  it.skipIf(!posix)('closes its directory under the home directory when an earlier run left it open', () => {
    fs.mkdirSync(inHome(), { recursive: true });
    fs.chmodSync(inHome(), 0o755);
    expect(createPrivateState({ tmp: sharedTmp(), home }).dir()).toBe(inHome());
    expect(modeOf(inHome())).toBe(0o700);
  });

  // ~/.local is commonly group-writable under a umask of 002. What protects the state directory
  // is that it is this account's own and closed, checked at each use, not its parents' modes.
  it.skipIf(!posix || process.getgid?.() !== myUid)('goes through directories on the way that the account\'s own group can write into, and stays closed itself', () => {
    fs.mkdirSync(path.join(home, '.local', 'state'), { recursive: true });
    fs.chmodSync(path.join(home, '.local'), 0o775);
    fs.chmodSync(path.join(home, '.local', 'state'), 0o775);
    const state = createPrivateState({ tmp: sharedTmp(), home });
    expect(state.dir()).toBe(inHome());
    expect(modeOf(inHome())).toBe(0o700);
  });

  it.skipIf(!posix)('does not use its own directory under the home directory when its group can write into it', () => {
    fs.mkdirSync(inHome(), { recursive: true });
    fs.chmodSync(inHome(), 0o770);
    const state = createPrivateState({ tmp: sharedTmp(), home });
    expect(state.dir()).not.toBe(inHome());
    expect(state.notice()).toMatch(/group can write/);
  });

  it.skipIf(!posix)('makes the directories on the way closed to other accounts', () => {
    createPrivateState({ tmp: sharedTmp(), home }).dir();
    expect(modeOf(path.join(home, '.local'))).toBe(0o700);
    expect(modeOf(path.join(home, '.local', 'state'))).toBe(0o700);
  });

  it.skipIf(!posix)('follows a home directory that is itself a link to the account\'s own directory', () => {
    const real = path.join(tmp, 'real-home');
    fs.renameSync(home, real);
    fs.symlinkSync(real, home);
    expect(createPrivateState({ tmp: sharedTmp(), home }).dir()).toBe(path.join(real, '.local', 'state', 'mcp-debugger'));
  });

  it.skipIf(!posix).each([
    ['a link where its directory under the home directory would be', (h: string) => { fs.mkdirSync(path.join(h, '.local', 'state'), { recursive: true }); fs.mkdirSync(path.join(tmp, 'elsewhere')); fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(h, '.local', 'state', 'mcp-debugger')); }],
    ['a home directory everyone can write into', (h: string) => { fs.chmodSync(h, 0o777); }],
    ['a directory on the way that everyone can write into', (h: string) => { fs.mkdirSync(path.join(h, '.local')); fs.chmodSync(path.join(h, '.local'), 0o777); }],
    ['no home directory', (h: string) => { fs.rmSync(h, { recursive: true }); }],
  ])('makes a fresh directory in the temp directory, and says why, with %s', (_name, arrange) => {
    arrange(home);
    const shared = sharedTmp();
    const state = createPrivateState({ tmp: shared, home });
    const fresh = state.dir();
    expect(path.dirname(fresh)).toBe(shared);
    expect(path.basename(fresh)).toMatch(/^debug-mcp-server-tmp-.{6}$/);
    expect(modeOf(fresh)).toBe(0o700);
    expect(state.dir()).toBe(fresh);
    expect(state.notice()).toMatch(/for this process only/);
    expect(fs.existsSync(path.join(tmp, 'elsewhere')) ? fs.readdirSync(path.join(tmp, 'elsewhere')) : []).toEqual([]);
  });

  it('does not follow a link at the name, or use a file there', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    linkDir(elsewhere, inTmp());
    const linked = createPrivateState({ tmp, home }).dir();
    expect(linked).not.toBe(inTmp());
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    fs.rmSync(inTmp(), { recursive: true });
    fs.writeFileSync(inTmp(), '');
    expect(createPrivateState({ tmp, home }).dir()).not.toBe(inTmp());
  });

  it('makes a fresh directory under a random name, never a name someone could wait for', () => {
    fs.writeFileSync(inTmp(), '');
    const options = { tmp, home: path.join(tmp, 'no-home'), platform: 'win32' as const };
    const one = createPrivateState(options).dir();
    const two = createPrivateState(options).dir();
    expect(one).not.toBe(two);
    expect(path.basename(one)).toMatch(/^debug-mcp-server-tmp-.{6}$/);
  });
});

// A server runs for days. The choice is checked again at each use, and a path inside it is
// built one checked directory at a time.
describe('createPrivateState', () => {
  const plain = (): string => path.join(tmp, 'debug-mcp-server');
  const noHome = (): string => path.join(tmp, 'no-home');

  it('answers the same directory while it stays its own', () => {
    const state = createPrivateState({ tmp, home: noHome() });
    expect(state.dir()).toBe(plain());
    expect(state.dir()).toBe(plain());
  });

  it('makes the directory again when it was removed', () => {
    const state = createPrivateState({ tmp, home: noHome() });
    fs.rmSync(state.dir(), { recursive: true });
    expect(state.dir()).toBe(plain());
    expect(fs.statSync(plain()).isDirectory()).toBe(true);
  });

  it('does not go on using a name that has become a link', () => {
    const state = createPrivateState({ tmp, home: noHome() });
    const first = state.dir();
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.rmSync(first, { recursive: true });
    linkDir(elsewhere, first);

    const inner = state.path('cpp', 'abcd12345678');

    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(inner.startsWith(first + path.sep)).toBe(false);
    expect(fs.statSync(inner).isDirectory()).toBe(true);
    expect(state.dir()).not.toBe(first);
  });

  it('does not create behind a link inside its directory', () => {
    const state = createPrivateState({ tmp, home: noHome() });
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    linkDir(elsewhere, path.join(state.dir(), 'cobol'));
    expect(() => state.path('cobol', 'x')).toThrow(/link/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('gives its own directory when asked for no segment', () => {
    const state = createPrivateState({ tmp, home: noHome() });
    expect(state.path()).toBe(state.dir());
  });

  it('stops using a fresh directory once another directory stands under its name', () => {
    // The fresh directory is known by what it is, not by its name: if it is removed and someone
    // makes that name again, the directory there is not the one this process created.
    fs.writeFileSync(plain(), '');
    const state = createPrivateState({ tmp, home: noHome() });
    const fresh = state.dir();
    expect(state.dir()).toBe(fresh);
    const other = path.join(tmp, 'made-by-someone-else');
    fs.mkdirSync(other);
    fs.rmSync(fresh, { recursive: true });
    fs.renameSync(other, fresh);

    const next = state.dir();

    expect(next).not.toBe(fresh);
    expect(fs.readdirSync(fresh)).toEqual([]);
    expect(state.path('sessions')).toBe(path.join(next, 'sessions'));
  });

  it('answers a new directory, without throwing, when the fresh one has vanished', () => {
    fs.writeFileSync(plain(), '');
    const state = createPrivateState({ tmp, home: noHome() });
    const fresh = state.dir();
    fs.rmSync(fresh, { recursive: true });
    expect(state.dir()).not.toBe(fresh);
  });
});

describe('privateStatePath', () => {
  it('creates a directory inside the state directory', () => {
    const name = `private-dir-test-${process.pid}`;
    const dir = privateStatePath(name, 'inner');
    try {
      expect(dir).toBe(path.join(privateStatePath(), name, 'inner'));
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(path.join(privateStatePath(), name), { recursive: true, force: true });
    }
  });

  it.each([['..', 'outside'], ['a/b'], [''], ['.']])('refuses a segment that is not a single name, and creates nothing: %j', (...segments) => {
    // A state of its own: the real state directory is shared with every test that runs now.
    const state = createPrivateState({ tmp, home: path.join(tmp, 'no-home') });
    const root = state.dir();
    expect(() => state.path(...segments)).toThrow(/segment/);
    expect(() => privateStatePath(...segments)).toThrow(/segment/);
    expect(fs.readdirSync(tmp)).toEqual([path.basename(root)]);
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('whyNotOwnDirectory', () => {
  it('accepts a directory this account made', () => {
    expect(whyNotOwnDirectory(tmp)).toBeUndefined();
  });

  it('names what is wrong with a missing path, a file and a link', () => {
    const file = path.join(tmp, 'f');
    const link = path.join(tmp, 'l');
    fs.writeFileSync(file, '');
    linkDir(tmp, link);
    expect(whyNotOwnDirectory(path.join(tmp, 'missing'))).toMatch(/does not exist/);
    expect(whyNotOwnDirectory(file)).toMatch(/not a directory/);
    expect(whyNotOwnDirectory(link)).toMatch(/link/);
  });

  it.skipIf(!posix)('refuses another account\'s directory and one that everyone can write into', () => {
    const open = path.join(tmp, 'open');
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    expect(whyNotOwnDirectory(tmp, { uid: (myUid ?? 0) + 1 })).toMatch(/another account/);
    expect(whyNotOwnDirectory(open)).toMatch(/write/);
  });

  it.skipIf(!posix)('refuses a directory its group can write into, except as a directory on the way', () => {
    const shared = path.join(tmp, 'group');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o775);
    const gid = fs.statSync(shared).gid;
    expect(whyNotOwnDirectory(shared)).toMatch(/group can write/);
    expect(whyNotOwnDirectory(shared, { onTheWay: true, ownGroup: gid })).toBeUndefined();
    // On the way, the group still has to be the account's own (by its id), or the directory
    // sticky: otherwise a member of that group could swap what lies beyond it.
    expect(whyNotOwnDirectory(shared, { onTheWay: true, ownGroup: gid + 1 })).toMatch(/group other than/);
    fs.chmodSync(shared, 0o1775);
    expect(whyNotOwnDirectory(shared, { onTheWay: true, ownGroup: gid + 1 })).toBeUndefined();
    fs.chmodSync(shared, 0o777);
    expect(whyNotOwnDirectory(shared, { onTheWay: true, ownGroup: gid })).toMatch(/write/);
    fs.chmodSync(shared, 0o755);
    expect(whyNotOwnDirectory(shared)).toBeUndefined();
  });
});

// A file that is run or read back has to be this account's, and nobody else may be able to
// change it: either its own mode says so, or its directory lets nobody else in.
describe('whyNotOwnFile', () => {
  const make = (dirMode: number, fileMode: number): string => {
    const dir = path.join(tmp, 'd');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, 'x');
    if (posix) {
      fs.chmodSync(file, fileMode);
      fs.chmodSync(dir, dirMode);
    }
    return file;
  };

  it('accepts a plain file of this account', () => {
    expect(whyNotOwnFile(make(0o755, 0o644))).toBeUndefined();
  });

  it('names what is wrong with a missing path and a directory', () => {
    expect(whyNotOwnFile(path.join(tmp, 'missing'))).toMatch(/does not exist/);
    expect(whyNotOwnFile(tmp)).toMatch(/not a file/);
  });

  it.skipIf(!posix)('refuses a link, another account\'s file, and a file others can change in place', () => {
    const file = make(0o755, 0o775);
    expect(whyNotOwnFile(file)).toMatch(/write/);
    fs.chmodSync(file, 0o755);
    expect(whyNotOwnFile(file)).toBeUndefined();
    expect(whyNotOwnFile(file, { uid: (myUid ?? 0) + 1 })).toMatch(/another account/);
    const link = path.join(tmp, 'link');
    fs.symlinkSync(file, link);
    expect(whyNotOwnFile(link)).toMatch(/link/);
  });

  it.skipIf(!posix)('accepts a file its group can write when nobody else can reach its directory', () => {
    expect(whyNotOwnFile(make(0o700, 0o775))).toBeUndefined();
  });
});

describe('ensureOwnDirectoryChain', () => {
  it('creates each directory and returns the last', () => {
    const result = ensureOwnDirectoryChain(tmp, ['.debug-mcp', 'cobol', 'x']);
    expect(result).toEqual({ dir: path.join(tmp, '.debug-mcp', 'cobol', 'x') });
    expect(fs.statSync(path.join(tmp, '.debug-mcp', 'cobol', 'x')).isDirectory()).toBe(true);
  });

  it('accepts directories that are already there', () => {
    fs.mkdirSync(path.join(tmp, 'a', 'b'), { recursive: true, mode: 0o755 });
    expect(ensureOwnDirectoryChain(tmp, ['a', 'b'])).toEqual({ dir: path.join(tmp, 'a', 'b') });
  });

  it.skipIf(!posix)('refuses a chain with a directory its group can write into: what is in it may not be ours', () => {
    fs.mkdirSync(path.join(tmp, '.debug-mcp'));
    fs.chmodSync(path.join(tmp, '.debug-mcp'), 0o775);
    expect(ensureOwnDirectoryChain(tmp, ['.debug-mcp', 'cobol'])).toEqual({ refused: expect.stringMatching(/\.debug-mcp.*group can write.*chmod g-w/) });
    expect(fs.existsSync(path.join(tmp, '.debug-mcp', 'cobol'))).toBe(false);
  });

  it.skipIf(!posix)('makes what it creates closed to other accounts, whatever the umask', () => {
    const before = process.umask(0o002);
    try {
      ensureOwnDirectoryChain(tmp, ['.debug-mcp', 'cobol']);
    } finally {
      process.umask(before);
    }
    expect(modeOf(path.join(tmp, '.debug-mcp'))).toBe(0o700);
    expect(modeOf(path.join(tmp, '.debug-mcp', 'cobol'))).toBe(0o700);
  });

  it('refuses a chain with a link in it, and creates nothing behind the link', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    linkDir(elsewhere, path.join(tmp, '.debug-mcp'));
    const result = ensureOwnDirectoryChain(tmp, ['.debug-mcp', 'cobol']);
    expect(result).toEqual({ refused: expect.stringMatching(/\.debug-mcp.*link/) });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses when a directory cannot be created, with the reason', () => {
    const result = ensureOwnDirectoryChain(path.join(tmp, 'missing'), ['a']);
    expect(result).toEqual({ refused: expect.stringMatching(/ENOENT|no such file/i) });
  });

  it.skipIf(!posix)("refuses a chain through another account's directory", () => {
    fs.mkdirSync(path.join(tmp, '.debug-mcp'));
    expect(ensureOwnDirectoryChain(tmp, ['.debug-mcp', 'x'], { uid: (myUid ?? 0) + 1 })).toEqual({ refused: expect.stringMatching(/another account/) });
    expect(fs.existsSync(path.join(tmp, '.debug-mcp', 'x'))).toBe(false);
  });

  it('refuses a segment that is not a single name', () => {
    for (const segment of ['..', '.', 'a/b', '']) {
      expect(() => ensureOwnDirectoryChain(tmp, [segment]), segment).toThrow(/segment/);
    }
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  // Windows drops trailing dots and spaces from a name when most programs open it, so such a
  // name is one directory to this process and another to the compiler it starts.
  it.skipIf(posix).each(['.. ', '...', 'name.', 'name ', 'a\\b'])('refuses a name Windows would read differently: %j', (segment) => {
    expect(() => ensureOwnDirectoryChain(tmp, [segment])).toThrow(/segment/);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it.skipIf(!posix)('takes a backslash as part of a name where it is one', () => {
    expect(ensureOwnDirectoryChain(tmp, ['a\\b'])).toEqual({ dir: path.join(tmp, 'a\\b') });
  });
});

describe('stemForDerivedName', () => {
  it.each([['/work/hello.cpp', 'hello'], ['/work/my prog.v2.cob', 'my prog.v2'], ['/work/caf\u00e9 (1).c', 'caf\u00e9 (1)']])('keeps an ordinary stem: %s', (file, stem) => {
    expect(stemForDerivedName(file)).toBe(stem);
  });

  // `path.basename('...cpp', '.cpp')` is `..`; a trailing dot or space and a device name are
  // another name, or no file at all, to most Windows programs.
  it.each(['..cpp', '...cpp', 'name..cpp', 'name .cpp', 'nul.cob', 'CON.cpp', 'com1.x.cob', 'LPT0.c', 'conout$.c'])('answers "program" when the stem cannot name an output: %s', (file) => {
    expect(stemForDerivedName(path.join('/work', file))).toBe('program');
  });
});
