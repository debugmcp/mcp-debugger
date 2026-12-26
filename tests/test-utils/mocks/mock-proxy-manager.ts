/**
 * Mock implementation of ProxyManager for testing
 */
import { accepting, numberStop } from '../helpers/numbered-stop.js';
import { stopOrder } from '../../../src/proxy/stop-order.js';
import type { DapRequestOptions } from '../../../src/proxy/proxy-manager.js';
import { EventEmitter } from 'events';
import { DebugProtocol } from '@vscode/debugprotocol';
import { IProxyManager, ProxyManagerEvents, type DetachResult, type PreDetachResume } from '../../../src/proxy/proxy-manager.js';
import type { ChildAdoptResult, ChildStopOptions, IChildProxyView } from '../../../src/proxy/child-proxy-view.js';
import type { ChildAdoptArgs } from '../../../src/proxy/dap-proxy-interfaces.js';
import type { ProxyMessage } from '../../../src/dap-core/types.js';
import { ProxyConfig } from '../../../src/proxy/proxy-config.js';

/** Error message thrown by start() when shouldFailStart is set; import this in
 * assertions instead of repeating the literal. */
export const MOCK_START_FAILURE_MESSAGE = 'Mock start failure';

/**
 * Mock ProxyManager for unit testing
 */
export class MockProxyManager extends EventEmitter implements IProxyManager {
  protected _isRunning = false;
  /** Child views handed out by createChildView (the session tree, issue #1081), by child session id. */
  public childViews = new Map<string, MockChildProxyView>();
  private _currentThreadId: number | null = null;
  private _config: ProxyConfig | null = null;
  private _dapRequestHandler: ((command: string, args?: any) => Promise<any>) | null = null;

  // Track calls for testing
  public startCalls: ProxyConfig[] = [];
  public stopCalls: number = 0;
  public dapRequestCalls: Array<{ command: string; args?: any; options?: { timeoutMs?: number } }> = [];

  // Control behavior for testing
  public shouldFailStart = false;
  public startDelay = 0;
  public shouldFailDapRequests = false;
  public dapRequestDelay = 0;
  /** Reported by getProxyPid() (issue #502); settable per-test. */
  public proxyPid: number | null = 4242;
  /** Reported by getAdapterStderrTail() (issue #897); settable per-test. */
  public adapterStderrTail: string[] = [];
  /** Test seam for childRelease adapter confirmation (issue #1221); true by default. */
  public childReleaseConfirmed = true;

  constructor() {
    super();
    let send = this.sendDapRequest;
    Object.defineProperty(this, 'sendDapRequest', {
      configurable: true, get: () => send, set: replacement => { send = accepting(this, replacement); }
    });
  }

  async start(config: ProxyConfig): Promise<void> {
    this.startCalls.push(config);

    if (this.shouldFailStart) {
      throw new Error(MOCK_START_FAILURE_MESSAGE);
    }

    if (this.startDelay > 0) {
      await new Promise(resolve => setTimeout(resolve, this.startDelay));
    }

    this._config = config;
    this._isRunning = true;

    // Simulate initialization
    process.nextTick(() => {
      this.emit('adapter-configured');
      this.emit('initialized');

      // If stopOnEntry is true, simulate stop
      if (config.stopOnEntry) {
        this._currentThreadId = 1;
        this.emit('stopped', 1, 'entry');
      }
    });
  }

  async stop(): Promise<void> {
    this.stopCalls++;
    // A healthy worker's auto-detach, answered (issue #1148). Only a
    // borrowed program's close reads it.
    if (this.reportsDetachOnStop && this.detachResult === undefined) {
      this.detachResult = { trigger: 'close', acknowledged: true, by: 'response' };
    }
    this._isRunning = false;
    this._currentThreadId = null;
    this._config = null;

    process.nextTick(() => {
      this.emit('exit', 0, undefined);
    });
  }

  override emit(event: string | symbol, ...args: any[]) {
    if (event === 'stopped') {
      numberStop(this, args[2] ??= { reason: args[1], threadId: args[0] });
    }
    return super.emit(event, ...args);
  }

  async sendDapRequest<T extends DebugProtocol.Response>(
    command: string, args?: any, options?: DapRequestOptions
  ): Promise<T> {
    if (['next', 'stepIn', 'stepOut'].includes(command)) stopOrder(this).dispatch(command, args?.threadId, false, options?.stepOwner);
    const result = await this.respond<T>(command, args, options);
    if (result.success !== false) options?.boundRead?.onAccepted(this, stopOrder(this).latestStopSeq);
    return result;
  }

  private async respond<T extends DebugProtocol.Response>(
    command: string,
    args?: any,
    options?: { timeoutMs?: number }
  ): Promise<T> {
    this.dapRequestCalls.push({ command, args, ...(options !== undefined ? { options } : {}) });

    if (!this._isRunning) {
      throw new Error('Proxy not running');
    }

    if (this.shouldFailDapRequests) {
      throw new Error(`Mock DAP request failure: ${command}`);
    }

    if (this.dapRequestDelay > 0) {
      await new Promise(resolve => setTimeout(resolve, this.dapRequestDelay));
    }

    // Use custom handler if provided
    if (this._dapRequestHandler) {
      const result = await this._dapRequestHandler(command, args);
      return result as T;
    }

    // Default mock responses
    switch (command) {
      case 'setBreakpoints':
        return {
          success: true,
          body: {
            breakpoints: args?.breakpoints?.map((bp: any) => ({
              verified: true,
              line: bp.line
            })) || []
          }
        } as T;

      case 'stackTrace':
        return {
          success: true,
          body: {
            stackFrames: [{
              id: 1,
              name: 'main',
              source: { path: 'test.py' },
              line: 10,
              column: 0
            }]
          }
        } as T;

      case 'scopes':
        return {
          success: true,
          body: {
            scopes: [{
              name: 'Locals',
              variablesReference: 100,
              expensive: false
            }]
          }
        } as T;

      case 'variables':
        return {
          success: true,
          body: {
            variables: [{
              name: 'test_var',
              value: '42',
              type: 'int',
              variablesReference: 0
            }]
          }
        } as T;

      case 'next':
      case 'stepIn':
      case 'stepOut':
        // Simulate step completion
        process.nextTick(() => {
          this.emit('stopped', this._currentThreadId || 1, 'step');
        });
        return { success: true } as T;

      case 'continue':
        process.nextTick(() => {
          this.emit('continued');
        });
        return { success: true } as T;

      case 'mirrorExpose':
        return {
          success: true,
          body: { host: '127.0.0.1', port: 43117, token: 'mock-mirror-token' }
        } as T;

      case 'mirrorUnexpose':
        return {
          success: true,
          body: { closed: true, closedClients: 0 }
        } as T;

      case 'childRelease':
        return {
          success: true,
          body: { held: true, released: this.childReleaseConfirmed }
        } as T;

      default:
        return { success: true } as T;
    }
  }

  isRunning(): boolean {
    return this._isRunning;
  }

  getProxyPid(): number | null {
    return this.proxyPid;
  }

  /** A child session's view over this worker (the session tree, issue #1081). */
  createChildView(childSessionId: string): MockChildProxyView {
    const view = new MockChildProxyView(this, childSessionId);
    this.childViews.set(childSessionId, view);
    return view;
  }

  getCurrentThreadId(): number | null {
    return this._currentThreadId;
  }

  setCurrentThreadId(threadId: number): void {
    this._currentThreadId = threadId;
  }

  /** Issue #763: what a test wants the detach to report (default: no resume called for). */
  preDetachResume: PreDetachResume | undefined = undefined;

  getPreDetachResume(): PreDetachResume | undefined {
    return this.preDetachResume;
  }

  /** Test seam: what the worker would have reported for a detaching disconnect (issue #1148). */
  detachResult: DetachResult | undefined = undefined;
  /** Test seam: false for a worker that reports nothing about its detach (killed, or too old). */
  reportsDetachOnStop = true;

  getDetachResult(): DetachResult | undefined {
    return this.detachResult;
  }

  getAdapterStderrTail(): readonly string[] {
    return this.adapterStderrTail;
  }

  // Test helpers
  setDapRequestHandler(handler: (command: string, args?: any) => Promise<any>): void {
    this._dapRequestHandler = handler;
  }

  simulateEvent<K extends keyof ProxyManagerEvents>(
    event: K,
    ...args: Parameters<ProxyManagerEvents[K]>
  ): void {
    this.emit(event, ...args);
  }

  simulateStopped(threadId: number, reason: string, body?: DebugProtocol.StoppedEvent['body']): void {
    this._currentThreadId = threadId;
    this.emit('stopped', threadId, reason, body);
  }

  simulateExited(exitCode?: number): void {
    this.emit('exited', exitCode);
  }

  simulateError(error: Error): void {
    this.emit('error', error);
  }

  simulateExit(code: number, signal?: string): void {
    this._isRunning = false;
    this._currentThreadId = null;
    this.emit('exit', code, signal);
  }

  reset(): void {
    this.detachResult = undefined;
    this.reportsDetachOnStop = true;
    this.startCalls = [];
    this.stopCalls = 0;
    this.dapRequestCalls = [];
    this.shouldFailStart = false;
    this.startDelay = 0;
    this.shouldFailDapRequests = false;
    this.dapRequestDelay = 0;
    this._isRunning = false;
    this._currentThreadId = null;
    this._config = null;
    this._dapRequestHandler = null;
    this.proxyPid = 4242;
    this.adapterStderrTail = [];
    this.childViews.clear();
    this.removeAllListeners();
  }
}

/**
 * A child session's proxy view over a mock worker (the session tree, issue
 * #1081): adopt() records its arguments and reports the view ready; stop() is
 * connection-scoped and emits no exit; a grandchild view is created on the root.
 */
export class MockChildProxyView extends MockProxyManager implements IChildProxyView {
  public adoptCalls: ChildAdoptArgs[] = [];
  /** How each stop() asked for the connection to be closed (undefined: the default, ending the child). */
  endingRecord?: IProxyManager['endingRecord'];
  public stopOptions: Array<ChildStopOptions | undefined> = [];
  public shouldFailAdopt = false;
  /** When set, adopt() waits for resolveAdopt() instead of resolving on its own. */
  public holdAdopt = false;
  private adoptResolve: (() => void) | null = null;

  constructor(private readonly root: MockProxyManager, public readonly childSessionId: string) {
    super();
  }

  async start(): Promise<void> {
    throw new Error(`child session ${this.childSessionId} is started by its parent, not launched`);
  }

  async adopt(args: ChildAdoptArgs): Promise<ChildAdoptResult> {
    this.adoptCalls.push(args);
    if (this.shouldFailAdopt) {
      throw new Error('mock adoption failure');
    }
    if (this.holdAdopt) {
      await new Promise<void>((resolve) => { this.adoptResolve = resolve; });
    }
    this._isRunning = true;
    this.emit('adapter-configured');
    this.emit('initialized');
    return { sessionId: this.childSessionId };
  }

  resolveAdopt(): void {
    this.adoptResolve?.();
    this.adoptResolve = null;
  }

  async stop(options?: ChildStopOptions): Promise<void> {
    this.stopCalls++;
    this.stopOptions.push(options);
    if (!options?.reap) this.endingRecord?.recordAct({
      kind: options?.terminateDebuggee === false ? 'detach' : 'terminate-disconnect',
      connection: 'child', written: true, by: 'response', outcome: 'answered'
    });
    this._isRunning = false;
  }

  dispatch(_message: ProxyMessage): void {
    // Messages are simulated through simulateEvent in tests.
  }

  onWorkerExit(code: number | null, signal?: string, expected?: boolean): void {
    this._isRunning = false;
    this.emit('exit', code, signal, expected);
  }

  createChildView(childSessionId: string): MockChildProxyView {
    return this.root.createChildView(childSessionId);
  }
}
