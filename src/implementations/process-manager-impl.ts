/**
 * Concrete implementation of IProcessManager using Node.js child_process
 */
import { spawn, SpawnOptions, exec, execFile } from 'child_process';
import { promisify } from 'util';
import { IProcessManager, IChildProcess, resolveCommand } from '@debugmcp/shared';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export class ProcessManagerImpl implements IProcessManager {
  spawn(command: string, args: string[] = [], options?: SpawnOptions): IChildProcess {
    // windowsHide defaults on: a child spawned from a console-less parent (the
    // normal case for an MCP server launched by a GUI client) otherwise gets a
    // visible console window allocated on Windows (#215). Callers can still
    // opt out explicitly.
    // Cast Node.js ChildProcess to our IChildProcess interface (structurally compatible)
    // A bare name is resolved on PATH here: Node on Windows would look in the working directory first.
    return spawn(resolveCommand(command, { env: options?.env }), args, { windowsHide: true, ...(options || {}) }) as unknown as IChildProcess;
  }

  async execFile(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
    const { stdout, stderr } = await execFileAsync(resolveCommand(file), args, { windowsHide: true, encoding: 'utf8' });
    return { stdout, stderr };
  }

  async exec(command: string): Promise<{ stdout: string; stderr: string }> {
    const promisifiedResult = await execAsync(command, { windowsHide: true });

    // promisify(exec) resolves to { stdout: string, stderr: string }
    if (typeof promisifiedResult === 'object' && promisifiedResult !== null && 'stdout' in promisifiedResult && 'stderr' in promisifiedResult) {
      return promisifiedResult as { stdout: string; stderr: string };
    }

    // Fallback - this shouldn't be reached with Node.js promisify(exec)
    throw new Error(`[ProcessManagerImpl] execAsync resolved to unexpected type: ${typeof promisifiedResult}`);
  }
}
