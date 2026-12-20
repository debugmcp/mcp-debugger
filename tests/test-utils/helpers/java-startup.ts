import { spawn, type ChildProcess } from 'node:child_process';
import { beforeEach } from 'vitest';

// The proxy parent owns the initialization deadline. The worker's extra 500 ms
// only lets the parent's diagnostic win.
export const JVM_STARTUP_TIMEOUT_MS = 30_000;
const CLEANUP_MARGIN_MS = 5_000;
export const JDWP_PORT = /Listening for transport dt_socket at address: (\d+)/;
export const BRIDGE_READY = /JdiDapServer listening on port/;
export class StartupExitError extends Error {}

interface StartupOptions {
  cwd?: string;
  executable?: string;
  timeoutMs?: number;
}

export async function stopJvm(child: ChildProcess | null | undefined): Promise<void> {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  if (!child.killed) child.kill('SIGKILL');
  await exited;
}

/** Register inside a serial suite. Track even a bridge still awaiting its first line. */
export function useJvmStartup() {
  let deadline: number;
  const children = new Set<ChildProcess>();
  beforeEach(({ task }) => {
    deadline = performance.now() + task.timeout;
    return async () => {
      await Promise.all(Array.from(children, stopJvm));
      children.clear();
    };
  });
  return (args: string[], pattern: RegExp, options: Pick<StartupOptions, 'cwd'> = {}) => {
    // Slow fixture compilation or a lost port reservation can consume the budget.
    if (deadline - performance.now() < JVM_STARTUP_TIMEOUT_MS + CLEANUP_MARGIN_MS) {
      throw new Error('JVM startup skipped after 0 ms waiting for ' + pattern +
        ': insufficient test time for startup and cleanup');
    }
    const started = startJvm(args, pattern, options);
    children.add(started.child);
    return started;
  };
}

/** Keep the handle available for test cleanup even while waiting for readiness. */
export function startJvm(args: string[], pattern: RegExp, options: StartupOptions = {}) {
  const timeoutMs = options.timeoutMs ?? JVM_STARTUP_TIMEOUT_MS;
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  const child = spawn(options.executable ?? 'java', args, {
    cwd: options.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const ready = new Promise<RegExpExecArray>((resolve, reject) => {
    const tails = { stdout: '', stderr: '' };
    const diagnostics = () =>
      'stdout: ' + (tails.stdout || '<empty>') + '\nstderr: ' + (tails.stderr || '<empty>');

    function cleanup(): void {
      clearTimeout(timer);
      child.off('error', failed);
      child.off('exit', exited);
      for (const stream of ['stdout', 'stderr'] as const) {
        child[stream].off('data', readers[stream]);
        // The bridge keeps logging after readiness. Drain both pipes.
        child[stream].resume();
      }
    }

    function fail(error: Error): void {
      cleanup();
      child.stdout.destroy();
      child.stderr.destroy();
      stopJvm(child).then(() => reject(error), reject);
    }

    function failed(error: Error): void {
      fail(new Error('JVM startup failed after ' + elapsed() + ' ms waiting for ' + pattern +
        ': ' + error.message + '\n' + diagnostics(), { cause: error }));
    }

    function exited(code: number | null, signal: NodeJS.Signals | null): void {
      // Do not wait for inherited pipes to close after the JVM exits.
      const reason = signal ? 'signal ' + signal : 'code ' + code;
      fail(new StartupExitError('JVM exited with ' + reason + ' after ' + elapsed() +
        ' ms waiting for ' + pattern + '\n' + diagnostics()));
    }

    function reader(stream: keyof typeof tails) {
      let partial = '';
      return (chunk: string): void => {
        tails[stream] = (tails[stream] + chunk).slice(-4096);
        const lines = (partial + chunk).split(/\r?\n/);
        partial = lines.pop()!.slice(-4096);
        for (const line of lines) {
          const match = pattern.exec(line);
          if (match) {
            cleanup();
            resolve(match);
            return;
          }
        }
      };
    }

    const readers = { stdout: reader('stdout'), stderr: reader('stderr') };
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        exited(child.exitCode, child.signalCode);
        return;
      }
      fail(new Error('JVM startup timed out after ' + timeoutMs + ' ms waiting for ' + pattern +
        ' (still alive at timeout)\n' + diagnostics()));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', readers.stdout);
    child.stderr.setEncoding('utf8').on('data', readers.stderr);
    child.once('error', failed);
    child.once('exit', exited);
  });
  return { child, ready };
}
