/**
 * The interpreters the logpoint corpus runs on (issues #1334, #1349).
 *
 * `MCP_LOGPOINT_PYTHONS` names them: Python executables separated by the
 * platform's path delimiter (`;` on Windows, `:` elsewhere). Unset, the corpus
 * runs on the one interpreter the Python suite already uses — `PYTHON_PATH`,
 * else `python` on Windows and `python3` elsewhere — so CI's existing job
 * covers its Python with no change to it, and a second workflow names another.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface InterpreterUnderTest {
  /** The executable as named. */
  command: string;
  /** `3.13.12`, or undefined when it does not run or has no debugpy. */
  version?: string;
  debugpy?: string;
  /** Its `sys.executable`: an absolute path, where `command` may be a bare name a child would resolve elsewhere. */
  executable?: string;
}

function probe(command: string): InterpreterUnderTest {
  try {
    const result = spawnSync(
      command,
      ['-c', 'import sys, debugpy; print(sys.version.split()[0], debugpy.__version__); print(sys.executable)'],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true }
    );
    const [first = '', executable] = (result.status === 0 ? result.stdout.trim() : '').split(/\r?\n/);
    const [version, debugpy] = first.split(/\s+/);
    return version && debugpy ? { command, version, debugpy, ...(executable ? { executable: executable.trim() } : {}) } : { command };
  } catch {
    return { command };
  }
}

export function interpretersUnderTest(): InterpreterUnderTest[] {
  const named = process.env.MCP_LOGPOINT_PYTHONS?.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean);
  const commands = named && named.length > 0
    ? named
    : [process.env.PYTHON_PATH || (process.platform === 'win32' ? 'python' : 'python3')];
  return commands.map(probe);
}

/** `3.13` for `3.13.12`: the key the recorded expectations are kept under. */
export function minorOf(version: string): string {
  return version.split('.').slice(0, 2).join('.');
}
