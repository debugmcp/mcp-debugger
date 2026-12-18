/**
 * Where a session's logs go when the caller names no directory: under this account's private
 * state directory, never a name in the shared temp directory that another account could own.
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

import { SessionManager } from '../../../../src/session/session-manager.js';
import { createMockDependencies } from './session-manager-test-utils.js';
import { sweepStaleSessionRuns } from '../../../../src/utils/startup-janitor.js';
import { sessionRunDirectoryFor } from '../../../../src/proxy/session-log-layout.js';

describe('the default session log directory', () => {
  beforeEach(() => { state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-session-log-base-')); });
  afterEach(() => { fs.rmSync(state.dir, { recursive: true, force: true }); });

  it('is <private state directory>/sessions', () => {
    const dependencies = createMockDependencies();
    const manager = new SessionManager({}, dependencies);
    expect((manager as unknown as { logDirBase: string }).logDirBase).toBe(path.join(state.dir, 'sessions'));
    expect(dependencies.fileSystem.ensureDirSync).toHaveBeenCalledWith(path.join(state.dir, 'sessions'));
  });

  it('gives way to the directory the caller names', () => {
    const named = path.join(os.tmpdir(), 'named-by-the-caller');
    const manager = new SessionManager({ logDirBase: named }, createMockDependencies());
    expect((manager as unknown as { logDirBase: string }).logDirBase).toBe(named);
  });

  it('is the directory the startup sweep reads when it is given none', async () => {
    const stale = sessionRunDirectoryFor(path.join(state.dir, 'sessions'), 'session-1', 1);
    fs.mkdirSync(stale, { recursive: true });
    fs.utimesSync(stale, new Date(0), new Date(0));
    await expect(sweepStaleSessionRuns()).resolves.toEqual({ removedRuns: 1 });
    expect(fs.existsSync(stale)).toBe(false);
  });
});
