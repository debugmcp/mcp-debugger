/**
 * The space-free mirror of the vendored CodeLLDB (Windows): an executable is run from it, so it
 * is made in the state directory the caller hands in, and that directory is asked for only when
 * a mirror is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareCodelldbExecutablePath } from '../src/codelldb-command.js';

let root: string;
let stateDir: string;
let executable: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelldb-mirror-'));
  stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir);
  const platformDir = path.join(root, 'with space', 'win32-x64');
  fs.mkdirSync(path.join(platformDir, 'adapter'), { recursive: true });
  fs.writeFileSync(path.join(platformDir, 'version.json'), '"1.0"');
  executable = path.join(platformDir, 'adapter', 'codelldb.exe');
  fs.writeFileSync(executable, 'binary');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** What the adapters hand in: a directory inside the state directory, created. */
const statePath = (...segments: string[]): string => {
  const dir = path.join(stateDir, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

describe('prepareCodelldbExecutablePath', () => {
  it('mirrors into <state directory>/codelldb when the path has a space on Windows', () => {
    const mirrored = prepareCodelldbExecutablePath(executable, 'win32', undefined, statePath);
    expect(mirrored).toBe(path.join(stateDir, 'codelldb', 'win32-x64', 'adapter', 'codelldb.exe'));
    expect(fs.readFileSync(mirrored as string, 'utf8')).toBe('binary');
  });

  it.each([
    ['another platform', (): [string, NodeJS.Platform] => [executable, 'linux']],
    ['a path without a space', (): [string, NodeJS.Platform] => [path.join(root, 'state', 'codelldb.exe'), 'win32']],
  ])('does not ask for the state directory on %s', (_name, input) => {
    const ask = vi.fn(statePath);
    const [original, platform] = input();
    if (original.includes(' ')) expect(platform).not.toBe('win32');
    expect(prepareCodelldbExecutablePath(original, platform, undefined, ask)).toBe(original);
    expect(ask).not.toHaveBeenCalled();
  });

  it('keeps the original path when no state directory can be had', () => {
    const warn = vi.fn();
    const result = prepareCodelldbExecutablePath(executable, 'win32', { warn }, () => { throw new Error('no writable temp directory'); });
    expect(result).toBe(executable);
    expect(warn).toHaveBeenCalled();
  });
});
