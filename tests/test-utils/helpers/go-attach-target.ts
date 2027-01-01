import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDelveExecutable } from '@debugmcp/adapter-go';

function hasGo(): boolean {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export const canAttachGo = process.platform === 'linux' && hasGo() &&
  await findDelveExecutable().then(Boolean, () => false);

interface Target {
  processId: number;
  file: string;
  line: number;
  nextTick(): Promise<void>;
}

export async function withGoAttachTarget(test: (target: Target) => Promise<void>): Promise<void> {
  const cwd = fileURLToPath(new URL('../../../examples/go/attach_target/', import.meta.url));
  const file = path.join(cwd, 'main.go');
  const line = readFileSync(file, 'utf8').split('\n').findIndex(text => text.includes('// breakpoint')) + 1;
  const dir = mkdtempSync(path.join(tmpdir(), 'go-attach-'));
  const binary = path.join(dir, 'target');
  try {
    execFileSync('go', ['build', '-gcflags=all=-N -l', '-o', binary, '.'], { cwd, windowsHide: true });
    const child = spawn(binary, [], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      await once(child, 'spawn');
      const nextTick = async () => {
        await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      };
      await nextTick();
      await test({ processId: child.pid!, file, line, nextTick });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
