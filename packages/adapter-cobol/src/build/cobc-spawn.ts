import crossSpawn from 'cross-spawn';
import { resolveCommand } from '@debugmcp/shared';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

/**
 * Shared by compiler discovery and builds. cross-spawn quotes cmd.exe arguments
 * for Windows batch wrappers; native executables and POSIX commands use spawn
 * directly. Keep shell mode disabled so its argument escaping remains active.
 */
export function spawnCobc(command: string, args: string[], options: SpawnOptions): ChildProcess {
  // A bare name is resolved on PATH first: cross-spawn would ask the `which` package, which
  // answers with a file in the working directory before PATH on Windows.
  return crossSpawn(resolveCommand(command, { env: options?.env }), args, { ...options, shell: false });
}
