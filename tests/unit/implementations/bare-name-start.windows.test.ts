/**
 * A program is never started from the working directory because its name matches.
 *
 * Node on Windows looks for a program given by bare name in the child's working directory
 * before PATH, unless NoDefaultCurrentDirectoryInExePath is set in this process's own
 * environment. A server started by a desktop client does not have it; the shell these tests
 * usually run in may. So the variable is removed for the test, a control shows that Node then
 * does start the file, and the server's own ways of starting a program are shown not to.
 *
 * The file is a copy of Windows' own whoami.exe under a name nothing on PATH has, in a
 * directory this test makes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCommand, runVersionProbe } from '@debugmcp/shared';
import { ProcessManagerImpl } from '../../../src/implementations/process-manager-impl.js';

const NAME = 'zz-mcp-debugger-not-a-tool';
const VARIABLE = 'NoDefaultCurrentDirectoryInExePath';

describe.skipIf(process.platform !== 'win32')('a bare name is not started from the working directory (Windows)', () => {
  let dir: string;
  let cwd: string;
  let saved: string | undefined;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bare-name-')));
    fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), path.join(dir, `${NAME}.exe`));
    cwd = process.cwd();
    saved = process.env[VARIABLE];
    delete process.env[VARIABLE];
  });
  afterEach(() => {
    process.chdir(cwd);
    if (saved !== undefined) process.env[VARIABLE] = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('control: Node itself starts it, from the child\'s working directory and from this process\'s', () => {
    expect(spawnSync(NAME, [], { cwd: dir, windowsHide: true }).error).toBeUndefined();
    process.chdir(dir);
    expect(spawnSync(NAME, [], { windowsHide: true }).error).toBeUndefined();
  });

  it('the resolved command is not that file, and does not start', () => {
    process.chdir(dir);
    const resolved = resolveCommand(NAME);
    expect(resolved.toLowerCase()).not.toContain(dir.toLowerCase());
    const result = spawnSync(resolved, [], { cwd: dir, windowsHide: true });
    expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe('ENOENT');
  });

  it('the process manager does not start it', async () => {
    process.chdir(dir);
    const manager = new ProcessManagerImpl();
    const child = manager.spawn(NAME, [], { cwd: dir });
    const outcome = await new Promise<string>((resolve) => {
      child.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
      child.on('spawn', () => resolve('started'));
    });
    expect(outcome).toBe('ENOENT');
    await expect(manager.execFile(NAME, [])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a version probe does not start it', async () => {
    process.chdir(dir);
    const probe = await runVersionProbe(NAME, [], { cwd: dir });
    expect(probe.code).toBeNull();
    expect(probe.error).toContain('ENOENT');
  });
});
