/**
 * Generic adapter process management for DAP proxy
 * Language-agnostic version that can spawn any debug adapter
 */

import { ChildProcess } from 'child_process';
import { once } from 'node:events';
import type { Readable } from 'stream';
import { LineBuffer, sanitizeStderr } from '@debugmcp/shared';
import {
  IProcessSpawner,
  ILogger,
  IFileSystem,
  AdapterSpawnResult
} from './dap-proxy-interfaces.js';

/** Which adapter-process stream a forwarded line came from. */
export type AdapterStdioSource = 'stdout' | 'stderr';

/**
 * How much of the adapter's stderr is remembered for its terminal report
 * (issue #897): enough to keep the first line of a stack trace behind its
 * frames (js-debug prints nine), short enough for one IPC message.
 */
export const RECENT_STDERR_LINES = 20;
export const RECENT_STDERR_LINE_CHARS = 400;

// ProxyManager adds this helper timeout to its 5 s cleanup budget for a
// spawned Windows adapter. The 300 ms exit grace fits in the base budget.
export const TASKKILL_TIMEOUT_MS = 3000;

/**
 * How a forwarded line ended. Only the fragment handed over by
 * AdapterSpawnResult.flushStdio carries `partial: true` (issue #860): the
 * program wrote it with no newline, so the forwarder must not add one. A
 * complete line is delivered without this argument.
 */
export interface AdapterStdioLineInfo {
  partial?: boolean;
}

/**
 * Configuration for spawning any debug adapter
 */
export interface GenericAdapterConfig {
  command: string;
  args: string[];
  logDir: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * When set, every raw line read from the adapter process's stdout/stderr —
   * including blank lines, unsanitized — is also delivered here (issue #222:
   * some adapters hand the debuggee their own stdio, so these lines ARE the
   * program's output). The sanitized, blank-dropping log path is unchanged;
   * the redaction that protects persisted logs must not rewrite what the
   * debugging client sees, matching debugpy/js-debug output-event behavior.
   */
  onStdioLine?: (source: AdapterStdioSource, line: string, info?: AdapterStdioLineInfo) => void;
}

/**
 * Generic adapter manager that can spawn any debug adapter process
 */
export class GenericAdapterManager {
  constructor(
    private processSpawner: IProcessSpawner,
    private logger: ILogger,
    private fileSystem: IFileSystem,
    /** Platform override for tests (issue #183); defaults to the real platform. */
    private platform: NodeJS.Platform = globalThis.process.platform,
    /**
     * Signal seam for tests (issue #183 pattern). A negative pid targets the
     * POSIX process group — sound only because spawn() below uses
     * detached:true off win32, which puts the adapter in its own group.
     */
    private signalPid: (pid: number, signal: NodeJS.Signals) => void =
      (pid, signal) => globalThis.process.kill(pid, signal)
  ) {}

  /**
   * Ensure the log directory exists
   */
  async ensureLogDirectory(logDir: string): Promise<void> {
    try {
      await this.fileSystem.ensureDir(logDir);
      this.logger.info(`[AdapterManager] Ensured adapter log directory exists: ${logDir}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`[AdapterManager] Failed to ensure adapter log directory ${logDir}:`, error);
      throw new Error(`Failed to create adapter log directory: ${message}`);
    }
  }

  /**
   * Spawn a generic debug adapter process
   */
  async spawn(config: GenericAdapterConfig): Promise<AdapterSpawnResult> {
    const { command, args, logDir, cwd, env } = config;

    // Ensure log directory exists
    await this.ensureLogDirectory(logDir);

    const fullCommand = `${command} ${args.join(' ')}`;
    this.logger.info(`[AdapterManager] Spawning adapter: ${fullCommand}`);
    
    // Spawn options - no cwd manipulation, inherit from parent.
    //
    // detached is POSIX-only. There it puts the adapter in its own process
    // group, which is what shutdown()'s group kill relies on. On win32 the
    // same flag means DETACHED_PROCESS — the child gets no console at all —
    // and the win32 tree-kill is taskkill /T, which needs no group. Delve
    // pays for the missing console at every process it creates: measured on
    // Windows 11, `dlv version` takes 0.1 s with an inherited or hidden
    // console (CREATE_NO_WINDOW, which windowsHide sets as long as no stdio
    // slot is 'inherit' — keep the stdio below all pipes/ignore) and 2–3 s under
    // DETACHED_PROCESS, and a debug-mode launch of a trivial program spends
    // 6 s in `go build` plus 4 s launching the debuggee instead of ~1 s in
    // all — 8–13 s idle, past the 30 s launch limits under pre-push load
    // (issue #889). Node's detached also adds CREATE_NEW_PROCESS_GROUP,
    // which costs nothing and buys nothing here.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Need dynamic cwd property
    const spawnOptions: any = {
      stdio: ['ignore', 'pipe', 'pipe'] as ('ignore' | 'pipe' | 'inherit' | 'ipc' | number)[],
      env: env || process.env,
      detached: this.platform !== 'win32',
      windowsHide: true
    };

    // Only set cwd if explicitly provided
    if (cwd) {
      spawnOptions.cwd = cwd;
    }

    // Log critical environment variables for debugging. These key names are
    // not secret-shaped, so key-based redaction would pass every value
    // through — run the values through the stderr value-shape redaction
    // instead (catches tokens, JWTs, PEM headers smuggled into e.g.
    // NODE_OPTIONS).
    const describeEnvVar = (value: string | undefined): string =>
      value === undefined ? '<not set>' : sanitizeStderr([value])[0];
    const criticalEnvVars = {
      NODE_OPTIONS: describeEnvVar(spawnOptions.env?.NODE_OPTIONS),
      NODE_DEBUG: describeEnvVar(spawnOptions.env?.NODE_DEBUG),
      NODE_ENV: describeEnvVar(spawnOptions.env?.NODE_ENV),
      DEBUG: describeEnvVar(spawnOptions.env?.DEBUG),
      VSCODE_INSPECTOR_OPTIONS: describeEnvVar(spawnOptions.env?.VSCODE_INSPECTOR_OPTIONS),
      // Check for any inspector-related variables
      hasInspectVars: Object.keys(spawnOptions.env || {}).some(k =>
        k.includes('INSPECT') || k.includes('DEBUG')
      )
    };

    this.logger.info('[AdapterManager] Spawn configuration:', {
      command: command,
      args: args,
      cwd: cwd || 'inherited',
      envVars: Object.keys(spawnOptions.env || {}).length,
      criticalEnvVars
    });

    // Log the full command being executed
    this.logger.info('[AdapterManager] Full command to execute:', {
      fullCommand: fullCommand,
      execArgv: args.filter(arg => arg.startsWith('--inspect')),
      hasInspectFlag: args.some(arg => arg.includes('--inspect'))
    });

    // Spawn the process
    const adapterProcess = this.processSpawner.spawn(command, args, spawnOptions);

    if (!adapterProcess || !adapterProcess.pid) {
      throw new Error('Failed to spawn adapter process or get PID');
    }

    // Detach and unref so proxy lifecycle is not blocked by child adapter
    try {
      adapterProcess.unref();
      this.logger.info(`[AdapterManager] Called unref() on adapter process PID: ${adapterProcess.pid}`);
    } catch {
      // ignore unref errors (older Node or platform quirk)
    }

    // Spawned adapter process: a hidden console on Windows, its own process group off it.
    this.logger.info(`[AdapterManager] Spawned adapter process PID: ${adapterProcess.pid} (windowsHide=${!!spawnOptions.windowsHide}, detached=${!!spawnOptions.detached})`);

    // Set up error handlers and stderr capture
    const { flushStdio, recentStderr } = this.setupProcessHandlers(adapterProcess, config.onStdioLine);

    return {
      process: adapterProcess,
      pid: adapterProcess.pid,
      flushStdio,
      recentStderr
    };
  }

  /**
   * Set up process event handlers. Returns the early flush of both stdio
   * line buffers (AdapterSpawnResult.flushStdio, issue #860) and the reader
   * of the remembered stderr tail (AdapterSpawnResult.recentStderr, #897).
   */
  private setupProcessHandlers(
    adapterProcess: ChildProcess,
    onStdioLine?: (source: AdapterStdioSource, line: string, info?: AdapterStdioLineInfo) => void
  ): { flushStdio: () => void; recentStderr: () => string[] } {
    adapterProcess.on('error', (err: Error) => {
      this.logger.error('[AdapterManager] Adapter process spawn error:', err);
    });

    const flushes: Array<() => void> = [];
    // The tail is fed from the log copy below — sanitized and blank-free —
    // never from the raw forwarded line (issue #897).
    const recent: string[] = [];
    const remember = (line: string): void => {
      recent.push(line.length > RECENT_STDERR_LINE_CHARS ? `${line.slice(0, RECENT_STDERR_LINE_CHARS)}…` : line);
      if (recent.length > RECENT_STDERR_LINES) {
        recent.shift();
      }
    };

    // Capture stderr for diagnostics. Chunks arrive at arbitrary byte
    // boundaries, so they are line-buffered before sanitization — a secret
    // assignment split across two chunks would otherwise leak its tail past
    // the key/value redaction patterns (issues #151/#153).
    if (adapterProcess.stderr) {
      flushes.push(this.consumeStream(
        adapterProcess.stderr,
        'stderr',
        line => {
          this.logger.error(`[AdapterManager STDERR] ${line}`);
          remember(line);
        },
        onStdioLine
      ));
    }

    // stdout is piped but carries no DAP traffic (that goes over TCP); drain
    // it through the same sanitized path so a chatty adapter cannot fill the
    // pipe buffer and stall, and its diagnostics land in the log at debug.
    if (adapterProcess.stdout) {
      flushes.push(this.consumeStream(
        adapterProcess.stdout,
        'stdout',
        line => this.logger.debug(`[AdapterManager STDOUT] ${line}`),
        onStdioLine
      ));
    }

    adapterProcess.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      this.logger.info(`[AdapterManager] Adapter process exited. Code: ${code}, Signal: ${signal}`);
    });

    return {
      flushStdio: () => {
        for (const flush of flushes) {
          flush();
        }
      },
      recentStderr: () => [...recent]
    };
  }

  /**
   * Line-buffer, sanitize, and log a child output stream. The trailing
   * partial line is flushed on the stream's own 'end'/'close', never on
   * process 'exit' — the pipe can still deliver the rest of a split line
   * after exit, which would re-create the straddle leak (issue #151).
   *
   * Returns that same flush for the caller to run early, marking the lines
   * partial (issue #860): an adapter that outlives its debuggee never closes
   * the pipes when the program ends, so the worker runs it once its
   * exit-time drain has seen the pipes go quiet — the program has exited and
   * the fragment is its last word, not half of a line still being written.
   * The straddle reasoning above is about process 'exit' with the pipe still
   * live; this flush rests on the measured silence instead (issue #856).
   * Idempotent: an emptied buffer yields nothing on the later 'end'/'close'.
   */
  private consumeStream(
    stream: Readable,
    source: AdapterStdioSource,
    logLine: (line: string) => void,
    forwardLine?: (source: AdapterStdioSource, line: string, info?: AdapterStdioLineInfo) => void
  ): () => void {
    const buffer = new LineBuffer();
    const record = (lines: string[], info?: AdapterStdioLineInfo) => {
      if (forwardLine) {
        // Debuggee-output fan-out (issue #222): raw lines, blank lines
        // included — they are program output, not log noise. Only a flushed
        // fragment carries the info argument.
        for (const line of lines) {
          if (info) {
            forwardLine(source, line, info);
          } else {
            forwardLine(source, line);
          }
        }
      }
      for (const line of sanitizeStderr(lines.filter(l => l.trim().length > 0))) {
        logLine(line);
      }
    };
    stream.on('data', (data: Buffer | string) => record(buffer.append(data.toString())));
    const flush = () => record(buffer.flush());
    stream.on('end', flush);
    stream.on('close', flush);
    return () => record(buffer.flush(), { partial: true });
  }

  /**
   * Gracefully shutdown an adapter process.
   *
   * killProcessTree: the debuggee may be a grandchild of the adapter in
   * launch mode (e.g. rdbg -c spawns the target as a child), and helper
   * processes are children of the adapter in both modes (codelldb spawns
   * lldb-server, which holds the ptrace claim in attach mode — issue #337).
   * An attach TARGET is never a descendant of the adapter, so tree/group
   * kill cannot take a pre-existing debuggee down (the issue #156
   * invariant, preserved structurally).
   *
   * win32: a bare kill of the adapter is TerminateProcess — near-instant —
   * which orphans grandchildren, and taskkill /T can only discover children
   * while the parent is alive, so the tree-kill must be the FIRST strike,
   * not a fallback (issue #156).
   *
   * POSIX: the adapter is spawned detached:true (its own process group), so
   * signalling -pid reaches exactly the adapter and its descendants — and a
   * pgid cannot be recycled while any member is alive, so the group is safe
   * to signal even after the leader exited (unlike a bare PID).
   */
  async shutdown(process: ChildProcess | null, options: { killProcessTree?: boolean } = {}): Promise<void> {
    if (!process || !process.pid) {
      this.logger.info('[AdapterManager] No active adapter process to terminate.');
      return;
    }

    const pid = process.pid;
    const posixGroupKill = options.killProcessTree === true && this.platform !== 'win32';

    // An adapter that honored the DAP disconnect exits on its own during the
    // worker's grace wait — by now its PID may already belong to an unrelated
    // process, so signalling it (let alone taskkill /T /F) is a PID-reuse hazard.
    if (process.exitCode !== null || process.signalCode !== null) {
      if (posixGroupKill) {
        // The leader exiting does not mean its helpers did: codelldb honors
        // the disconnect and exits while lldb-server — its child, the actual
        // ptrace holder — survives (issue #337). Sweep the group.
        this.logger.info(`[AdapterManager] Adapter PID ${pid} already exited — sweeping its process group for surviving helpers.`);
        try { this.signalPid(-pid, 'SIGTERM'); } catch { /* ESRCH: group already empty */ }
        await new Promise(resolve => setTimeout(resolve, 300));
        try { this.signalPid(-pid, 'SIGKILL'); } catch { /* ESRCH: group already empty */ }
      } else {
        this.logger.info(`[AdapterManager] Adapter process PID: ${pid} already exited (code=${process.exitCode}, signal=${process.signalCode}). Nothing to terminate.`);
      }
      return;
    }

    this.logger.info(`[AdapterManager] Attempting to terminate adapter process PID: ${pid}`);

    const treeKillFirst = options.killProcessTree === true && this.platform === 'win32';

    try {
      if (!process.killed) {
        // Track actual termination via exit event (process.killed only indicates signal was sent)
        let exited = false;
        let finishGrace: (() => void) | undefined;
        const onExit = () => {
          exited = true;
          finishGrace?.();
        };
        process.once('exit', onExit);

        if (treeKillFirst) {
          this.logger.info(`[AdapterManager] Killing adapter process tree via taskkill /T /F for PID: ${pid}`);
          try {
            const killer = this.processSpawner.spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
              timeout: TASKKILL_TIMEOUT_MS
            });
            // Keep the parent discoverable until /T finishes. The spawn timeout
            // ends a stuck helper, so it cannot race the fallback either.
            const [code, signal] = await once(killer, 'exit');
            if (code !== 0 || signal) {
              this.logger.warn(`[AdapterManager] Cannot confirm tree termination for PID ${pid}. taskkill exited with code ${code}, signal ${signal} (timeout ${TASKKILL_TIMEOUT_MS}ms).`);
            } else if (!exited) {
              // The two child processes can deliver their exit events in either order.
              await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, 300);
                finishGrace = () => {
                  clearTimeout(timer);
                  resolve();
                };
              });
            }
          } catch (tkErr) {
            this.logger.error('[AdapterManager] taskkill tree-kill failed:', tkErr as Error);
          }
        } else if (posixGroupKill) {
          this.logger.info(`[AdapterManager] Sending SIGTERM to adapter process group -${pid}`);
          try {
            this.signalPid(-pid, 'SIGTERM');
          } catch (groupErr) {
            const message = groupErr instanceof Error ? groupErr.message : String(groupErr);
            this.logger.warn(`[AdapterManager] Group SIGTERM for -${pid} failed (${message}); falling back to direct SIGTERM.`);
            process.kill('SIGTERM');
          }
        } else {
          this.logger.info(`[AdapterManager] Sending SIGTERM to adapter process PID: ${pid}`);
          process.kill('SIGTERM');
        }

        // Preserve the SIGTERM grace before escalating or sweeping the group.
        if (!treeKillFirst) await new Promise(resolve => setTimeout(resolve, 300));
        process.removeListener('exit', onExit);

        if (!exited) {
          this.logger.warn(`[AdapterManager] Adapter process PID: ${pid} did not exit after ${treeKillFirst ? 'taskkill' : 'SIGTERM'}. Sending SIGKILL.`);
          if (posixGroupKill) {
            try { this.signalPid(-pid, 'SIGKILL'); } catch { /* ESRCH: group already empty */ }
          } else {
            try {
              process.kill('SIGKILL');
            } catch {
              // ignore SIGKILL errors
            }
          }
        } else {
          this.logger.info(`[AdapterManager] Adapter process PID: ${pid} exited after ${treeKillFirst ? 'taskkill' : 'SIGTERM'}.`);
          if (posixGroupKill) {
            // Leader exited on SIGTERM — helpers may remain; sweep the group.
            try { this.signalPid(-pid, 'SIGKILL'); } catch { /* ESRCH: group already empty */ }
          }
        }
      } else {
        this.logger.info(`[AdapterManager] Adapter process PID: ${pid} was already marked as killed.`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error(`[AdapterManager] Error during adapter process termination (PID: ${pid}): ${message}`, e);
    }
  }
}

