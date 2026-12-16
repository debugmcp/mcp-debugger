import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';

// Never clone, install dependencies or delete real files in these tests.
const calls = vi.hoisted(() => ({
  exec: vi.fn(), git: vi.fn(), mkdtemp: vi.fn(), remove: vi.fn()
}));
vi.mock('node:child_process', () => ({ execSync: calls.exec, execFileSync: calls.git }));
vi.mock('fs-extra', () => ({ default: { mkdtemp: calls.mkdtemp, remove: calls.remove } }));

const script = new URL('../../../scripts/validate-push.js', import.meta.url);
const { validatePush } = await import(script.href);
const prefix = path.join(os.tmpdir(), 'mcp-debugger-validate-');
const checkout = path.join(os.tmpdir(), 'repo with spaces & $money');
const scratch = prefix + 'unique';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'cwd').mockReturnValue(checkout);
  calls.exec.mockReturnValueOnce('main\n').mockReturnValueOnce('abc123\n').mockReturnValue('');
  calls.mkdtemp.mockResolvedValue(scratch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([true, false])('isolates the clone and runs inside it (verbose=%s)', async verbose => {
  await expect(validatePush({ verbose, runTests: false })).resolves.toBe(true);
  expect(calls.mkdtemp).toHaveBeenCalledWith(prefix);
  expect(calls.git).toHaveBeenCalledWith('git', ['clone', '--no-local', '--', checkout, '.'],
    { cwd: scratch, windowsHide: true, stdio: verbose ? 'inherit' : 'pipe' });
  expect(calls.git).toHaveBeenCalledWith('git', ['checkout', 'abc123'], expect.objectContaining({ cwd: scratch }));
  expect(calls.exec).toHaveBeenCalledWith('pnpm build', expect.objectContaining({ cwd: scratch }));
  expect(calls.remove).toHaveBeenCalledExactlyOnceWith(scratch);
});

it('does not clean up any path when allocation fails', async () => {
  calls.mkdtemp.mockRejectedValue(new Error('no space'));
  await expect(validatePush()).resolves.toBe(false);
  expect(calls.git).not.toHaveBeenCalled();
  expect(calls.remove).not.toHaveBeenCalled();
});

it('passes only the three smoke files as positional arguments to pnpm test', async () => {
  await expect(validatePush({ runSmoke: true })).resolves.toBe(true);
  expect(calls.exec).toHaveBeenLastCalledWith([
    'pnpm test',
    'tests/unit/index.test.ts',
    'tests/core/unit/server/server-initialization.test.ts',
    'tests/core/unit/server/server-lifecycle.test.ts'
  ].join(' '), expect.objectContaining({ cwd: scratch }));
});

it('keeps the full suite as the default', async () => {
  await expect(validatePush()).resolves.toBe(true);
  expect(calls.exec).toHaveBeenLastCalledWith('pnpm test', expect.objectContaining({ cwd: scratch }));
});

it.each([true, false])('respects keepTemp on clone failure (keepTemp=%s)', async keepTemp => {
  calls.git.mockImplementationOnce(() => { throw new Error('clone failed'); });
  await expect(validatePush({ keepTemp })).resolves.toBe(false);
  if (keepTemp) expect(calls.remove).not.toHaveBeenCalled();
  else expect(calls.remove).toHaveBeenCalledExactlyOnceWith(scratch);
});
