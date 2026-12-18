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
import { createPrivateState, ensureOwnDirectoryChain, privateStateDir, privateStatePath, resolvePrivateStateDir, whyNotOwnDirectory } from '@debugmcp/shared';

const posix = process.platform !== 'win32';
const myUid = process.getuid?.();
const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;
/** A directory link that needs no privilege on Windows either. */
const linkDir = (target: string, link: string): void => fs.symlinkSync(target, link, 'junction');

let tmp: string;
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-private-dir-'))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('resolvePrivateStateDir', () => {
  const plain = (): string => path.join(tmp, 'debug-mcp-server');
  const perUser = (uid = myUid): string => path.join(tmp, `debug-mcp-server-${uid}`);

  it('creates debug-mcp-server in the temp directory, closed to other accounts', () => {
    expect(resolvePrivateStateDir({ tmp })).toBe(plain());
    expect(fs.statSync(plain()).isDirectory()).toBe(true);
    if (posix) expect(modeOf(plain())).toBe(0o700);
  });

  it.skipIf(!posix)('adopts its own directory from an older version and closes it', () => {
    fs.mkdirSync(plain(), { mode: 0o755 });
    fs.chmodSync(plain(), 0o755);
    expect(resolvePrivateStateDir({ tmp })).toBe(plain());
    expect(modeOf(plain())).toBe(0o700);
  });

  it.skipIf(!posix).each([0o777, 0o775, 0o757])('does not adopt a directory others could write into (mode %o): what is in it may not be ours', (mode) => {
    fs.mkdirSync(plain());
    fs.chmodSync(plain(), mode);
    expect(resolvePrivateStateDir({ tmp })).toBe(perUser());
    expect(modeOf(perUser())).toBe(0o700);
    expect(modeOf(plain())).toBe(mode);
  });

  it('does not follow a link at the name', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    linkDir(elsewhere, plain());
    const dir = resolvePrivateStateDir({ tmp });
    expect(dir).not.toBe(plain());
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('does not use a file at the name', () => {
    fs.writeFileSync(plain(), '');
    expect(resolvePrivateStateDir({ tmp })).not.toBe(plain());
  });

  it.skipIf(!posix)("does not use another account's directories, and says so: a fresh one is made", () => {
    // The directories this call creates belong to the real account, so to a caller with another
    // uid both names are foreign.
    const foreign = (myUid ?? 0) + 1;
    fs.mkdirSync(plain(), { mode: 0o700 });
    const warnings: string[] = [];
    const dir = resolvePrivateStateDir({ tmp, uid: foreign, warn: (m) => warnings.push(m) });
    expect(dir).not.toBe(plain());
    expect(dir).not.toBe(perUser(foreign));
    expect(path.dirname(dir)).toBe(tmp);
    expect(modeOf(dir)).toBe(0o700);
    expect(warnings.join('\n')).toMatch(/another account/);
  });

  it('gives the same directory on the next call when it can use a stable name', () => {
    expect(resolvePrivateStateDir({ tmp })).toBe(resolvePrivateStateDir({ tmp }));
  });

  it('creates a temp directory that does not exist yet, as the versions before did', () => {
    const nested = path.join(tmp, 'not', 'there', 'yet');
    expect(resolvePrivateStateDir({ tmp: nested })).toBe(path.join(nested, 'debug-mcp-server'));
  });
});

// A server runs for days, and a temp cleaner may remove what it has not seen used. So the choice
// is checked again at each use, and a path inside it is built one checked directory at a time.
describe('createPrivateState', () => {
  const plain = (): string => path.join(tmp, 'debug-mcp-server');

  it('answers the same directory while it stays its own', () => {
    const state = createPrivateState({ tmp });
    expect(state.dir()).toBe(plain());
    expect(state.dir()).toBe(plain());
    expect(state.notice()).toBeUndefined();
  });

  it('makes the directory again when it was removed', () => {
    const state = createPrivateState({ tmp });
    fs.rmSync(state.dir(), { recursive: true });
    expect(state.dir()).toBe(plain());
    expect(fs.statSync(plain()).isDirectory()).toBe(true);
  });

  it('does not go on using a name that has become a link', () => {
    const state = createPrivateState({ tmp });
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
    const state = createPrivateState({ tmp });
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    linkDir(elsewhere, path.join(state.dir(), 'cobol'));
    expect(() => state.path('cobol', 'x')).toThrow(/link/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('makes a fresh directory under a random name, never a name someone could wait for', () => {
    fs.writeFileSync(plain(), '');
    const one = createPrivateState({ tmp, uid: undefined, platform: 'win32' }).dir();
    const two = createPrivateState({ tmp, uid: undefined, platform: 'win32' }).dir();
    expect(one).not.toBe(two);
    expect(path.basename(one)).toMatch(/^debug-mcp-server-tmp-.{6}$/);
  });

  it('says why the usual directory is not the one in use', () => {
    fs.writeFileSync(plain(), '');
    const state = createPrivateState({ tmp });
    expect(state.dir()).not.toBe(plain());
    expect(state.notice()).toMatch(/debug-mcp-server.*not a directory/);
  });

  it('stops using a fresh directory once another directory stands under its name', () => {
    // The fresh directory is known by what it is, not by its name: if it is removed and someone
    // makes that name again, the directory there is not the one this process created.
    fs.writeFileSync(plain(), '');
    const state = createPrivateState({ tmp, uid: posix ? (myUid ?? 0) + 1 : undefined });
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

  it.skipIf(!posix)('keeps the one fresh directory it had to make, instead of a new one at every use', () => {
    // Where the file system reports every directory as someone else's (a host folder mounted
    // into a container), the fresh directory cannot be told from a foreign one either.
    const state = createPrivateState({ tmp, uid: (myUid ?? 0) + 1 });
    const fresh = state.dir();
    expect(state.dir()).toBe(fresh);
    expect(state.path('sessions')).toBe(path.join(fresh, 'sessions'));
    expect(state.notice()).toMatch(/another account/);
  });
});

describe('privateStatePath', () => {
  it('creates a directory inside the state directory', () => {
    const name = `private-dir-test-${process.pid}`;
    const dir = privateStatePath(name, 'inner');
    try {
      expect(dir).toBe(path.join(privateStateDir(), name, 'inner'));
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(path.join(privateStateDir(), name), { recursive: true, force: true });
    }
  });

  it.each([['..', 'outside'], ['a/b'], [''], ['.']])('refuses a segment that is not a single name, and creates nothing: %j', (...segments) => {
    // A state of its own: the real state directory is shared with every test that runs now.
    const state = createPrivateState({ tmp });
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

  it.skipIf(!posix)('lets a group write unless the directory has to be exclusive', () => {
    const shared = path.join(tmp, 'group');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o775);
    expect(whyNotOwnDirectory(shared)).toBeUndefined();
    expect(whyNotOwnDirectory(shared, { exclusive: true })).toMatch(/write/);
  });
});

describe('ensureOwnDirectoryChain', () => {
  it('creates each directory and returns the last', () => {
    const result = ensureOwnDirectoryChain(tmp, ['.debug-mcp', 'cobol', 'x']);
    expect(result).toEqual({ dir: path.join(tmp, '.debug-mcp', 'cobol', 'x') });
    expect(fs.statSync(path.join(tmp, '.debug-mcp', 'cobol', 'x')).isDirectory()).toBe(true);
  });

  it('accepts directories that are already there', () => {
    fs.mkdirSync(path.join(tmp, 'a', 'b'), { recursive: true });
    expect(ensureOwnDirectoryChain(tmp, ['a', 'b'])).toEqual({ dir: path.join(tmp, 'a', 'b') });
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
