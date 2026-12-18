/**
 * With --log-file the session logs go to `sessions` next to that file. The user named the file,
 * not that directory, and the file may sit where every account can write (/tmp/server.log), so
 * the directory is used only when it is this account's own, each time it is used: files in it
 * are loaded into the debugged program (the Ruby output helper).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('@debugmcp/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@debugmcp/shared')>()),
  privateStateDir: () => state.dir
}));

import { sessionLogBaseBeside } from '../../../src/utils/session-log-base.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-session-log-beside-')));
  state.dir = path.join(tmp, 'state');
  fs.mkdirSync(state.dir);
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('sessionLogBaseBeside', () => {
  const logFile = (): string => path.join(tmp, 'logs', 'server.log');
  const beside = (): string => path.join(tmp, 'logs', 'sessions');

  it('is `sessions` next to the log file, created with its directory', () => {
    const base = sessionLogBaseBeside(logFile());
    expect(base()).toBe(beside());
    expect(fs.statSync(beside()).isDirectory()).toBe(true);
  });

  it('is the private state directory when `sessions` there is a link, and says so once', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.dirname(beside()));
    fs.symlinkSync(elsewhere, beside(), 'junction');
    const warn = vi.fn();
    const base = sessionLogBaseBeside(logFile(), warn);

    expect(base()).toBe(path.join(state.dir, 'sessions'));
    expect(base()).toBe(path.join(state.dir, 'sessions'));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/sessions.*link.*private state directory/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('notices when the directory stops being its own after it was used', () => {
    const base = sessionLogBaseBeside(logFile());
    expect(base()).toBe(beside());
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.rmSync(beside(), { recursive: true });
    fs.symlinkSync(elsewhere, beside(), 'junction');
    expect(base()).toBe(path.join(state.dir, 'sessions'));
  });

  it.skipIf(process.platform === 'win32')('is the private state directory when everyone can write into `sessions`', () => {
    fs.mkdirSync(beside(), { recursive: true });
    fs.chmodSync(beside(), 0o777);
    expect(sessionLogBaseBeside(logFile())()).toBe(path.join(state.dir, 'sessions'));
  });
});
