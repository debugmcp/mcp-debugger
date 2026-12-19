import { spawn } from 'node:child_process';

// Match the proxy's 30 s initialization deadline plus its 500 ms spawn-mode margin.
export const JVM_STARTUP_TIMEOUT_MS = 30_500;
export const JDWP_PORT = /Listening for transport dt_socket at address: (\d+)/;
export const BRIDGE_READY = /JdiDapServer listening on port/;
export class StartupExitError extends Error {}

interface StartupOptions {
  cwd?: string;
  executable?: string;
  timeoutMs?: number;
}

/** Keep the handle available for test cleanup even while waiting for readiness. */
export function startJvm(args: string[], pattern: RegExp, options: StartupOptions = {}) {
  const timeoutMs = options.timeoutMs ?? JVM_STARTUP_TIMEOUT_MS;
  const child = spawn(options.executable ?? 'java', args, {
    cwd: options.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const ready = new Promise<RegExpExecArray>((resolve, reject) => {
    const tails = { stdout: '', stderr: '' };
    const diagnostics = () =>
      'stdout: ' + (tails.stdout || '<empty>') + '\nstderr: ' + (tails.stderr || '<empty>');

    function cleanup(): void {
      clearTimeout(timer);
      child.off('error', fail);
      child.off('close', closed);
      for (const stream of ['stdout', 'stderr'] as const) {
        child[stream].off('data', readers[stream]);
        // The bridge keeps logging after readiness. Drain both pipes.
        child[stream].resume();
      }
    }

    function fail(error: Error): void {
      cleanup();
      reject(error);
    }

    function closed(code: number | null, signal: NodeJS.Signals | null): void {
      const reason = signal ? 'signal ' + signal : 'code ' + code;
      fail(new StartupExitError('JVM exited with ' + reason + ' before ' + pattern + '\n' + diagnostics()));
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
        closed(child.exitCode, child.signalCode);
        return;
      }
      child.kill('SIGKILL');
      fail(new Error('JVM startup timed out after ' + timeoutMs + ' ms waiting for ' + pattern +
        ' (still alive at timeout)\n' + diagnostics()));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', readers.stdout);
    child.stderr.setEncoding('utf8').on('data', readers.stderr);
    child.once('error', fail);
    // close follows the last output, including a line written just before exit.
    child.once('close', closed);
  });
  return { child, ready };
}
