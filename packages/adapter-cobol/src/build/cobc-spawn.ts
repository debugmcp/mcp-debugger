import crossSpawn from 'cross-spawn';
import { resolveCommand } from '@debugmcp/shared';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/**
 * Shared by compiler discovery and builds. cross-spawn quotes cmd.exe arguments
 * for Windows batch wrappers; native executables and POSIX commands use spawn
 * directly. Keep shell mode disabled so its argument escaping remains active.
 */
export function spawnCobc(command: string, args: string[], options: SpawnOptions): ChildProcess {
  // A bare name is resolved on PATH first: cross-spawn would ask the `which` package, which
  // answers with a file in the working directory before PATH on Windows.
  const resolved = resolveCommand(command, { env: options?.env });
  // A real program is started directly. cross-spawn is for a launcher script (it reads the
  // interpreter line), and for one of those it builds a command of its own, which is its
  // behaviour and not looked up here.
  if (process.platform !== 'win32' || /\.(?:exe|com)$/i.test(resolved)) {
    return spawn(resolved, args, { windowsHide: true, ...options, shell: false });
  }
  return crossSpawn(resolved, args, { ...options, shell: false });
}
