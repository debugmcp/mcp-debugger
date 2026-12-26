/**
 * Production implementations of process launcher interfaces
 * These delegate to the existing ProcessManager for actual process operations
 */

import { EventEmitter } from 'events';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  IProcessOptions,
  IProxyProcessLauncher,
  IProxyProcess
} from '@debugmcp/shared';
import { IProcessManager, IChildProcess } from '@debugmcp/shared';
import { OWNER_PID_ARG_PREFIX, SESSION_ID_ARG_PREFIX } from '../utils/proxy-orphan-reaper.js';

/**
 * Upper bound on how long a raw child `exit` is held back while its IPC
 * channel is still open (issue #729). Channel EOF normally follows the exit
 * within the same poll; the cap only guards against a channel that never
 * reports EOF. Kept as a safety net, not a tuning knob: it has never been
 * observed to fire — on both platforms disconnect (or close) follows the raw
 * exit within the same poll.
 */
export const IPC_DRAIN_CAP_MS = 1000;

/**
 * The directory the proxy worker runs in — and so the directory an adapter
 * the worker spawns without a cwd of its own inherits. One computation for
 * both readers: the launcher below, and the logpoint checker, which runs on
 * the adapter's interpreter from the adapter's directory (issue #1334).
 */
export function proxyWorkerCwd(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

/**
 * Proxy process adapter that adds proxy-specific functionality
 * Does NOT extend ProcessAdapter to avoid double message handling
 */
class ProxyProcessAdapter extends EventEmitter implements IProxyProcess {
  private initializationPromise?: Promise<void>;
  private initializationResolve?: () => void;
  private initializationReject?: (error: Error) => void;
  private initializationState: 'none' | 'waiting' | 'completed' | 'failed' = 'none';
  private initializationCleanup?: () => void;
  private disposed = false;
  private promiseId: string;
  protected childProcessListeners: Array<{ event: string; listener: (...args: any[]) => void }> = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  /**
   * The exit as DELIVERED: the public exitCode/signalCode, written exactly
   * when the wrapper emits `exit`, so they and the event agree by
   * construction (issue #735). During the IPC drain hold both are still
   * null — to the parent a dead-but-held child is still running, as the
   * session's state still says.
   */
  private _exitCode: number | null = null;
  private _signalCode: string | null = null;
  /**
   * The exit as SEEN: set at the raw child `exit`, before any hold. This is
   * what the write guard and kill() test — a dead child's channel must not be
   * written to (EPIPE, issue #729) and its PID must not be killed (it may be
   * recycled) whether or not the exit has been delivered yet.
   */
  private rawExit?: { code: number | null; signal: string | null };
  private heldExit?: { code: number | null; signal: string | null };
  private heldExitTimer?: ReturnType<typeof setTimeout>;
  private heldExitDisconnectListener?: () => void;

  constructor(
    public readonly childProcess: IChildProcess,
    public readonly sessionId: string,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly treeKill?: (pid: number) => void
  ) {
    super();

    // Create a unique ID for this adapter's promises for debugging
    this.promiseId = `ProxyProcess-${sessionId}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    // Set up event handlers.
    //
    // Node dispatches the raw `exit` as soon as the process handle closes, but
    // IPC bytes the child wrote just before exiting can still be in the pipe:
    // they arrive as `message` events afterwards, up to the channel EOF that
    // flips `connected` to false (`disconnect`, or `close` when the channel was
    // the last open handle). handleEarlyExit() tears the message forwarder down
    // on our own `exit`, so reporting the exit while the channel was still open
    // dropped those late messages — a status the worker wrote just before it
    // exited (issue #729). Hold the exit until the channel has drained instead.
    const exitHandler = (code: number | null, signal: string | null) => {
      this.rawExit = { code, signal };
      if (childProcess.connected === true) {
        this.holdExitUntilChannelDrained(code, signal);
        return;
      }
      this.deliverExit(code, signal);
    };
    
    const closeHandler = (code: number | null, signal: string | null) => {
      this.deliverHeldExit();
      this.emit('close', code, signal);
    };
    
    const errorHandler = (error: Error) => {
      this.emit('error', error);
    };
    
    const spawnHandler = () => {
      this.emit('spawn');
    };
    
    // IMPORTANT: Forward messages from childProcess to ProxyManager
    const messageHandler = (message: unknown) => {
      this.emit('message', message);
    };
    
    // Add listeners and track them
    const disconnected = () => {
      // An exit held for IPC drain is now deliverable. Preserve its code.
      if (this.heldExit) this.deliverHeldExit();
      else if (!this.rawExit) this.emit('disconnect');
    };
    childProcess.on('disconnect', disconnected);
    childProcess.on('exit', exitHandler);
    childProcess.on('close', closeHandler);
    childProcess.on('error', errorHandler);
    childProcess.on('spawn', spawnHandler);
    childProcess.on('message', messageHandler);
    
    // Track all listeners for cleanup
    this.childProcessListeners.push(
      { event: 'disconnect', listener: disconnected },
      { event: 'exit', listener: exitHandler },
      { event: 'close', listener: closeHandler },
      { event: 'error', listener: errorHandler },
      { event: 'spawn', listener: spawnHandler },
      { event: 'message', listener: messageHandler }
    );

    // Permanent safety handler: prevents Node.js from throwing when the raw
    // child process emits 'error' after dispose() strips tracked listeners.
    // This handles late IPC/OS errors during process teardown (e.g. Java JDI bridge).
    // NOT tracked in childProcessListeners so it survives dispose().
    childProcess.on('error', () => {});

    // NO promise creation here - wait for waitForInitialization()

    // Set up early exit handler
    this.once('exit', this.handleEarlyExit.bind(this));

    // Set up error handling immediately to prevent unhandled errors
    // This must be done in the constructor to catch any early errors
    this.setupErrorHandling();
  }
  
  private setupErrorHandling(): void {
    // Set up error handling to support DAP spec
    // Note: We must handle errors to prevent Node.js from throwing unhandled errors
    this.on('error', () => {
      // Error is handled - prevent default throw behavior.
      // If we're waiting for initialization, the exit event handler will
      // call failInitialization to reject the promise.
    });
  }
  
  private createInitializationPromise(timeout: number): Promise<void> {
    // Log promise creation for debugging
    if (process.env.DEBUG_PROMISES || process.env.DEBUG_PROMISE_LEAKS) {
      console.error(`[DEBUG] Creating initialization promise [ID: ${this.promiseId}, Timeout: ${timeout}ms]`);

      // Enhanced tracking for test debugging
      if (process.env.NODE_ENV === 'test' && process.env.DEBUG_PROMISE_LEAKS) {
        const testName = this.sessionId.match(/session-([^-]+(?:-[^-]+)*)/)?.[1] || 'unknown';
        console.error(`[DEBUG] Promise created by test: ${testName}`);
        console.error(`[DEBUG] Stack trace:`, new Error().stack);
      }
    }

    const promise = new Promise<void>((resolve, reject) => {
      this.initializationResolve = resolve;
      this.initializationReject = reject;

      // Set up message handler
      const messageHandler = (message: unknown) => {
        const msg = message as { type?: string; status?: string } | null;
        if (msg?.type === 'status' && msg.status === 'adapter_configured_and_launched') {
          this.completeInitialization();
        }
      };
      this.on('message', messageHandler);

      // Set up timeout
      const timeoutId = setTimeout(() => {
        if (this.initializationState === 'waiting') {
          this.failInitialization(new Error(`Proxy initialization timeout [Promise ID: ${this.promiseId}]`));
        }
      }, timeout);

      // Store cleanup info
      this.initializationCleanup = () => {
        this.removeListener('message', messageHandler);
        clearTimeout(timeoutId);
      };
    });

    // Add a default catch handler to prevent unhandled rejection
    // This will be overridden when the caller awaits or catches the promise
    // IMPORTANT: We must handle rejections that occur from timeouts or dispose
    promise.catch((error) => {
      // Log the error if debugging is enabled
      if (process.env.DEBUG_PROMISES) {
        console.error(`[DEBUG] Promise rejection handled internally [ID: ${this.promiseId}]:`, error?.message);
      }
      // Silently handle rejection to prevent unhandled rejection warnings
      // The actual error handling is done by the caller
    });

    return promise;
  }
  
  private completeInitialization(): void {
    if (this.initializationState !== 'waiting') return;

    this.initializationState = 'completed';

    if (process.env.DEBUG_PROMISES || process.env.DEBUG_PROMISE_LEAKS) {
      console.error(`[DEBUG] Completing initialization [ID: ${this.promiseId}]`);
    }

    if (this.initializationResolve) {
      this.initializationResolve();
      this.initializationResolve = undefined;
      this.initializationReject = undefined;
    }
    this.cleanupInitialization();
  }
  
  private failInitialization(error: Error): void {
    if (this.initializationState !== 'waiting') return;

    this.initializationState = 'failed';

    if (process.env.DEBUG_PROMISES || process.env.DEBUG_PROMISE_LEAKS) {
      console.error(`[DEBUG] Failing initialization [ID: ${this.promiseId}]: ${error.message}`);
    }

    // Clear references first to prevent any re-entry
    const rejectFn = this.initializationReject;
    this.initializationResolve = undefined;
    this.initializationReject = undefined;

    // Clean up before rejecting to ensure no double-rejection from cleanup
    this.cleanupInitialization();

    // Now safely reject if we had a reject function
    if (rejectFn) {
      rejectFn(error);
    }
  }
  
  private cleanupInitialization(): void {
    if (this.initializationCleanup) {
      this.initializationCleanup();
      this.initializationCleanup = undefined;
    }
  }
  
  private holdExitUntilChannelDrained(code: number | null, signal: string | null): void {
    this.heldExit = { code, signal };
    const deliver = () => this.deliverHeldExit();
    this.heldExitDisconnectListener = deliver;
    this.childProcess.once('disconnect', deliver);
    this.heldExitTimer = setTimeout(deliver, IPC_DRAIN_CAP_MS);
    this.heldExitTimer.unref?.();
  }

  /** Emit a held exit exactly once, whichever of disconnect/close/cap fires first. */
  private deliverHeldExit(): void {
    const held = this.heldExit;
    this.clearHeldExit();
    if (held) {
      this.deliverExit(held.code, held.signal);
    }
  }

  /** The one place the public exit fields are written: with the event they describe. */
  private deliverExit(code: number | null, signal: string | null): void {
    this._exitCode = code;
    this._signalCode = signal;
    this.emit('exit', code, signal);
  }

  private clearHeldExit(): void {
    this.heldExit = undefined;
    if (this.heldExitTimer) {
      clearTimeout(this.heldExitTimer);
      this.heldExitTimer = undefined;
    }
    if (this.heldExitDisconnectListener) {
      this.childProcess.removeListener('disconnect', this.heldExitDisconnectListener);
      this.heldExitDisconnectListener = undefined;
    }
  }

  private handleEarlyExit(): void {
    if (this.initializationState === 'none') {
      // Process exited without initialization being requested
      // Mark as failed to prevent future initialization attempts
      this.initializationState = 'failed';
    }
    // dispose() will handle the rejection if we're waiting for initialization
    this.dispose();
  }
  
  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearHeldExit();

    // If we're waiting for initialization, fail it gracefully to avoid unhandled rejection
    if (this.initializationState === 'waiting') {
      // Use failInitialization to handle this cleanly
      this.failInitialization(new Error(`Proxy process exited before initialization [Promise ID: ${this.promiseId}]`));
    } else {
      // Clean up initialization resources
      this.cleanupInitialization();
    }

    // Remove all listeners from this adapter
    this.removeAllListeners();

    // Remove listeners from the underlying childProcess
    for (const { event, listener } of this.childProcessListeners) {
      this.childProcess.removeListener(event, listener);
    }
    this.childProcessListeners = [];
  }
  
  get pid(): number | undefined {
    return this.childProcess.pid;
  }
  
  get stdin(): NodeJS.WritableStream | null {
    return this.childProcess.stdin;
  }
  
  get stdout(): NodeJS.ReadableStream | null {
    return this.childProcess.stdout;
  }
  
  get stderr(): NodeJS.ReadableStream | null {
    return this.childProcess.stderr;
  }
  
  get killed(): boolean {
    return this.childProcess.killed;
  }
  
  get exitCode(): number | null {
    return this._exitCode;
  }
  
  get signalCode(): string | null {
    return this._signalCode;
  }
  
  /**
   * Whether the child has exited, on the raw exit — not on the delivered one
   * the public getters report, and deliberately not on `connected`: while a
   * raw exit is held back for the channel to drain (issue #729) the child is
   * dead but still connected, so `child.send()` accepts the write and Node
   * raises EPIPE on the next tick as an 'error', ending the session in ERROR
   * with the IPC fault as its stated cause instead of the exit that actually
   * happened. Same test `kill()` uses.
   */
  get hasExited(): boolean {
    return this.rawExit !== undefined;
  }

  send(message: unknown): boolean {
    // The IChildProcess interface only has send(message) - one parameter
    if (this.hasExited) {
      return false;
    }
    if (typeof this.childProcess.send === 'function') {
      const result = this.childProcess.send(message);
      return result;
    } else {
      return false;
    }
  }

  sendCommand(command: object): void {
    // Raised before the try below so the outer catch cannot rewrap it as an
    // "IPC send threw error" — the point is to name the exit, not an IPC fault.
    if (this.rawExit) {
      throw new Error(
        `Proxy process has already exited (code ${this.rawExit.code}, signal ${this.rawExit.signal})`
      );
    }
    // Send object directly - Node.js IPC will handle serialization
    try {
      const summary = JSON.stringify({
        cmd: (command as { cmd?: string }).cmd,
        requestId: (command as { requestId?: string }).requestId,
        sessionId: (command as { sessionId?: string }).sessionId
      });
      const connectedBefore = this.childProcess.connected;
      const pid = this.childProcess.pid;
      this.emit('ipc-send-start', {
        pid,
        connectedBefore,
        summary,
        timestamp: Date.now()
      });

      const queueSizeBefore =
        (this.childProcess as unknown as { channel?: { writeQueueSize?: number } }).channel?.writeQueueSize;
      const result = this.send(command);
      const queueSizeAfter =
        (this.childProcess as unknown as { channel?: { writeQueueSize?: number } }).channel?.writeQueueSize;
      // Log the result for debugging
      if (typeof result === 'boolean') {
        if (!result) {
          // Log details about why send failed
          const killed = this.killed;
          const hasChildProcess = !!this.childProcess;
          const childProcessKilled = hasChildProcess ? this.childProcess.killed : 'N/A';
          this.emit('ipc-send-failed', {
            pid,
            killed,
            childProcessKilled,
            summary,
            timestamp: Date.now()
          });
          throw new Error(`Failed to send command via IPC. Send returned false. Adapter killed: ${killed}, Has childProcess: ${hasChildProcess}, Child killed: ${childProcessKilled}`);
        }
        const connectedAfter = this.childProcess.connected;
        this.emit('ipc-send-complete', {
          pid,
          connectedAfter,
          summary,
          queueSizeBefore,
          queueSizeAfter,
          timestamp: Date.now()
        });
      }
    } catch (error) {
      this.emit('ipc-send-error', {
        pid: this.childProcess.pid,
        error: error instanceof Error ? error.message : String(error),
        summary: JSON.stringify({
          cmd: (command as { cmd?: string }).cmd,
          requestId: (command as { requestId?: string }).requestId,
          sessionId: (command as { sessionId?: string }).sessionId
        }),
        timestamp: Date.now()
      });
      throw new Error(`IPC send threw error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  async waitForInitialization(timeout: number = 30000): Promise<void> {
    // Handle completed states
    if (this.initializationState === 'completed') {
      return; // Already initialized
    }
    
    if (this.initializationState === 'failed') {
      throw new Error('Initialization already completed or failed');
    }
    
    // Handle concurrent calls - return existing promise if in progress
    if (this.initializationState === 'waiting' && this.initializationPromise) {
      return this.initializationPromise;
    }
    
    // Create promise only when first requested
    if (!this.initializationPromise) {
      this.initializationState = 'waiting';
      this.initializationPromise = this.createInitializationPromise(timeout);
    }
    
    return this.initializationPromise;
  }
  
  // Preserve the boolean API while allowing stop to distinguish a thrown signal.
  killError?: string;

  kill(signal?: string): boolean {
    this.killError = undefined;
    // Refuse only once the child has actually exited (or this adapter was
    // disposed, which itself follows the child's exit). Gating on .killed
    // blocked escalation: a delivered signal latches .killed while the
    // process may still be alive, so a follow-up SIGKILL was silently
    // swallowed (issue #502).
    if (this.disposed || this.hasExited) {
      return false; // Already exited or disposed
    }

    // If waiting for initialization, fail it
    if (this.initializationState === 'waiting') {
      this.failInitialization(new Error('Process killed during initialization'));
    }

    // win32: any cross-process signal is TerminateProcess on the single PID —
    // the worker's JS never runs, so its own adapter tree-kill cascade cannot
    // fire, stranding unref'd adapter children like js-debug's vsDebugServer
    // (issue #431). Sweep the tree FIRST, while the worker is still alive:
    // taskkill /T can only discover children through a live parent. Skipped
    // once the worker has exited — its PID may already be recycled.
    if (
      this.platform === 'win32' &&
      this.treeKill &&
      !this.hasExited &&
      typeof this.childProcess.pid === 'number'
    ) {
      try {
        this.treeKill(this.childProcess.pid);
      } catch {
        // Best-effort: fall through to the plain kill below.
      }
    }

    try {
      return this.childProcess.kill(signal);
    } catch (error) {
      this.killError = String(error);
      return false;
    }
  }
}

/**
 * Production implementation of IProxyProcessLauncher
 */
export class ProxyProcessLauncherImpl implements IProxyProcessLauncher {
  constructor(
    private processManager: IProcessManager,
    private platform: NodeJS.Platform = process.platform,
    private treeKill?: (pid: number) => void
  ) {}

  launchProxy(
    proxyScriptPath: string,
    sessionId: string,
    env?: Record<string, string>
  ): IProxyProcess {
    const diagnosticFlags = ['--trace-uncaught', '--trace-exit'];
    // Tag the worker so the startup reaper (proxy-orphan-reaper.ts) can find
    // chains orphaned by a hard-killed server (issue #343). The markers MUST
    // come after the script path: node then passes them through as the
    // script's argv (which proxy-bootstrap.js ignores) instead of consuming
    // them as node options.
    const ownerPid = Number(process.env.MCP_DEBUGGER_MAIN_PID) || process.pid;
    const args = [
      ...diagnosticFlags,
      proxyScriptPath,
      `${OWNER_PID_ARG_PREFIX}${ownerPid}`,
      `${SESSION_ID_ARG_PREFIX}${sessionId}`
    ];

    // Build environment for proxy process. When no custom env is provided, filter test-related variables from process.env.
    const processEnv: Record<string, string> = {};
    if (env) {
      Object.assign(processEnv, env);
    } else {
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) {
          // Skip test-related environment variables
          if (key === 'NODE_ENV' || key === 'VITEST' || key === 'JEST_WORKER_ID') {
            continue;
          }
          processEnv[key] = value;
        }
      }
    }

    // Belt-and-suspenders: explicitly delete test-runner env vars that may have
    // survived the conditional copy above (e.g. if they were in process.env but
    // not filtered by the loop guard). The proxy must never think it's in a test.
    delete processEnv.NODE_ENV;
    delete processEnv.VITEST;
    delete processEnv.JEST_WORKER_ID;

    // Ensure the proxy runs from the project root directory, not VS Code's directory
    // This is critical for IPC and path resolution to work correctly
    const projectRoot = proxyWorkerCwd();
    
    // Log critical environment variables being passed to proxy worker
    console.log('[ProxyProcessLauncher] Environment check for proxy worker:', {
      NODE_OPTIONS: processEnv.NODE_OPTIONS || '<not set>',
      NODE_DEBUG: processEnv.NODE_DEBUG || '<not set>',
      NODE_ENV: processEnv.NODE_ENV || '<not set>',
      DEBUG: processEnv.DEBUG || '<not set>',
      hasInspectInNodeOptions: processEnv.NODE_OPTIONS?.includes('--inspect') || false,
      launchingFrom: process.cwd(),
      targetCwd: projectRoot,
      sessionId
    });
    
    const options: IProcessOptions = {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'] as any, // eslint-disable-line @typescript-eslint/no-explicit-any -- Required for Node.js StdioOptions IPC compatibility
      env: processEnv,
      cwd: projectRoot, // Use project root instead of process.cwd() which might be VS Code's directory
      // Do NOT detach the process - this can interfere with IPC communication
      // especially when the debugged process pauses at a breakpoint
      detached: false,
      windowsHide: true
    };

    // Get the raw child process directly to avoid double-wrapping
    const childProcess = this.processManager.spawn(
      process.execPath,
      args,
      options
    );
    
    // Create the proxy process adapter with the raw child process. The
    // win32 tree-kill (issue #431) defaults to spawning taskkill through the
    // same process manager; injectable for tests.
    const treeKill =
      this.treeKill ??
      ((pid: number) => {
        const killer = this.processManager.spawn(
          'taskkill',
          ['/PID', String(pid), '/T', '/F'],
          { stdio: 'ignore', windowsHide: true } as IProcessOptions
        );
        // Fire-and-forget: a missing taskkill must not crash the server.
        killer.on('error', () => {});
      });
    return new ProxyProcessAdapter(childProcess, sessionId, this.platform, treeKill);
  }

}
