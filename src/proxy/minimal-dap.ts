/**
 * MinimalDapClient - Lightweight DAP client for communicating with debug adapters
 * over TCP sockets using the Debug Adapter Protocol wire format.
 */

import net, { Socket } from 'net';
import { EventEmitter } from 'events';
import { DebugProtocol } from '@vscode/debugprotocol';
import { movement } from './stop-order.js';
import { DEFAULT_DAP_REQUEST_TIMEOUT_MS, requestClockMs } from './dap-proxy-request-tracker.js';
import { DEFAULT_DAP_FAILURE_MESSAGE, DapRequestFailure, DapResponseError, dapResponseErrorText } from './dap-response-error.js';
import { createLogger } from '../utils/logger.js';
import fs from 'fs';
import { dapSourcePath } from '../utils/dap-source.js';
import {
  AdapterPolicy,
  DefaultAdapterPolicy,
  DapClientBehavior,
  DapClientContext,
  type LogpointGateContext,
  type ParentStart,
  type ChildReport,
  type ChildSessionConfig,
  buildNoDebugTargetError,
  sanitizePayloadForLogging,
  memoryDataForLog,
  describeDapEventBodyForLog
} from '@debugmcp/shared';
import { EngineWireFunnel } from './engine-wire-funnel.js';
import { ChildSessionManager, type ChildSessionOptions } from './child-session-manager.js';
import { sendSetBreakpointsStamping } from './breakpoint-condition-errors.js';
import { ERR_DAP_SELF_CONNECT, type IDapClient, type RequestExpiry } from './dap-proxy-interfaces.js';
export { ERR_DAP_SELF_CONNECT };
import { markChildMirrorUnanswered, markChildOrigin, markChildSourced } from '../utils/child-origin-events.js';
import { getErrorMessage } from '../errors/debug-errors.js';
import { EndingLatch } from './ending-latch.js';
import { DapFrameDecoder, encodeDapMessage } from './dap-framing.js';

// redirectable: the proxy worker re-points this logger into the per-session
// proxy-<sessionId>.log at init so routing decisions are visible there (#519)
const logger = createLogger('minimal-dap-simple', { redirectable: true });

type MinimalDapClientOptions = {
  childSessionManagerFactory?: (options: ChildSessionOptions) => ChildSessionManager;
  timers?: {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  /** Byte cap for the opt-in DAP trace file; injectable for tests (issue #403) */
  traceMaxBytes?: number;
  /**
   * Connection tag stamped as `conn` on every DAP trace record (issue #518).
   * All clients in a proxy worker append to one trace file with independent
   * seq spaces; without this, parent and child frames are indistinguishable.
   */
  traceLabel?: string;
};

/** Trace cap consistent with the main logger's maxsize (issue #403). */
const DEFAULT_TRACE_MAX_BYTES = 50 * 1024 * 1024;

/**
 * How long a child-required command waits for an adoption to START when no
 * child exists yet (issue #513) — absorbs the attach → reverse-startDebugging
 * race without holding a genuinely childless session's request for the full
 * childInitTimeout.
 */
const CHILD_REQUIRED_ADOPTION_GRACE_MS = 2000;

// Upper bound on waiting for a mirrored setBreakpoints to be answered by the
// child session (issue #500). A healthy child answers in single-digit ms; the
// bound only matters when the child hangs, and then the parent's own
// (provisional) response is returned instead.
const CHILD_MIRROR_TIMEOUT_MS = 3000;

/** Errors indicating that a DAP socket is gone, closing, or rejected a write because the transport ended (#1474, #1493). */
const CONNECTION_CLOSED_ERROR_PATTERN =
  /\b(ECONNRESET|EPIPE|ENOTCONN|ECONNABORTED|ERR_STREAM_DESTROYED|ERR_STREAM_WRITE_AFTER_END|ERR_SOCKET_CLOSED|connection reset|write after end)\b|DAP client disconnected|Socket not connected|Client is disconnecting or disconnected/i;

function isConnectionClosedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return CONNECTION_CLOSED_ERROR_PATTERN.test(`${code ?? ''} ${message}`);
}

export class MinimalDapClient extends EventEmitter implements IDapClient {
  private socket: Socket | null = null;
  readonly ending = new EndingLatch();
  private decoder = new DapFrameDecoder({
    onError: (error, context) => {
      if (context === 'header' || context === 'overflow') {
        // A discarded frame that was a pending *response* is unrecoverable —
        // DAP has no resend, so the request promise only settles at its
        // timeout. Name the seq(s) at error level so this fails loudly
        // instead of as a generic init/request timeout (issue #470).
        const pendingSeqs = Array.from(this.pendingRequests.keys());
        if (pendingSeqs.length > 0) {
          logger.error(
            `[MinimalDapClient] ${error.message} (request seq(s) awaiting a response: ${pendingSeqs.join(', ')} — if the discarded frame was one of them, that request will time out)`
          );
        } else {
          logger.warn(`[MinimalDapClient] ${error.message}`);
        }
      } else {
        logger.error('[MinimalDapClient] Error parsing message:', error);
      }
    }
  });
  private pendingRequests = new Map<number, {
    resolve: (response: DebugProtocol.Response) => void;
    reject: (error: Error) => void;
    dispose: () => void;
    expired: () => boolean;
  }>();
  private nextSeq = 1;
  private isDisconnectingOrDisconnected = false;
  private host: string;
  private port: number;
  private traceFile?: string = process.env.DAP_TRACE_FILE;
  private traceMaxBytes: number = DEFAULT_TRACE_MAX_BYTES;
  private traceLabel: string = 'parent';
  private traceBytesWritten = 0;
  private traceTruncated = false;
  private adoptedTargets = new Set<string>();
  private childSessions = new Map<string, MinimalDapClient>();
  get programEnding() { return this.activeChild?.ending ?? this.ending; }
  disconnectEnding?: EndingLatch;
  private activeChild: MinimalDapClient | null = null;
  private targetConnectedEmitted = false;

  // The adapter does not echo our start intent in reverse requests (#124).
  // Keep it typed and separate from both sets of adapter arguments (#730).
  private parentStart?: ParentStart;

  // Adapter policy and DAP behavior configuration
  private policy: AdapterPolicy;
  private dapBehavior: DapClientBehavior;
  private readonly wireFunnel: EngineWireFunnel;
  private childSessionManager?: ChildSessionManager;

  private readonly timers: {
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };

  constructor(host: string, port: number, policy?: AdapterPolicy, options?: MinimalDapClientOptions) {
    super();
    this.host = host;
    this.port = port;
    this.policy = policy || DefaultAdapterPolicy;
    this.dapBehavior = this.policy.getDapClientBehavior();
    this.wireFunnel = new EngineWireFunnel(this.policy);
    this.timers = options?.timers ?? {
      setTimeout,
      clearTimeout
    };
    this.traceMaxBytes = options?.traceMaxBytes ?? DEFAULT_TRACE_MAX_BYTES;
    this.traceLabel = options?.traceLabel ?? 'parent';
    // Initialize ChildSessionManager for policies that support child sessions
    if (this.policy.supportsReverseStartDebugging) {
      const createChildSessionManager =
        options?.childSessionManagerFactory ??
        ((opts: ChildSessionOptions) => new ChildSessionManager(opts));

      this.childSessionManager = createChildSessionManager({
        onTerminalDecode: evt => this.ending.event(evt.event, evt.body, false),
        policy: this.policy,
        host,
        port,
        // Read for every adoption/release, including requests forwarded by
        // child connections (#712), without rewriting js-debug's config.
        getParentStart: () => this.parentStart,
        getBreakpointGate: () => this.wireFunnel.currentGateSnapshot()
      });
      
      // Wire up events from ChildSessionManager
      this.childSessionManager.on('childCreated', (pendingId, child) => {
        logger.info(`[MinimalDapClient] childCreated event: Setting activeChild for ${pendingId}`);
        this.childSessions.set(pendingId, child as MinimalDapClient);
        this.activeChild = child as MinimalDapClient;
        // The debuggee is released and the child is answering: the worker
        // turns this into the configured status a launch's readiness waits
        // on (issue #704).
        this.emit('child-adopted', pendingId);
      });
      
      this.childSessionManager.on('childEvent', (evt: DebugProtocol.Event) => {
        // Forward child events. Breakpoint events are tagged with their
        // origin so the SessionManager can tell the child's authoritative
        // verification apart from the parent's provisional stubs, whose ids
        // share the same integer space (issues #500/#495).
        if (evt.event === 'breakpoint') {
          markChildOrigin(evt.body);
        }
        this.emit(evt.event, evt.body);
        this.emit('event', evt);
      });
      
      this.childSessionManager.on('childError', (_pendingId, error) => {
        logger.error('[MinimalDapClient] Child session error:', error);
      });

      // A process reported on the program target's connection is a child of
      // this (the launch) session (issue #1082): hand it to this connection's
      // holder, to be answered on the connection it arrived on.
      this.childSessionManager.on('childReport', (held: { request: DebugProtocol.Request; report: ChildReport; client: IDapClient }) => {
        this.relayChildReport(held.request, held.report, held.client);
      });

      this.childSessionManager.on('targetLost', (child: MinimalDapClient) => {
        if (this.activeChild === child) this.reportTransportLoss();
      });

      this.childSessionManager.on('childClosed', () => {
        logger.info(`[MinimalDapClient] childClosed event: Clearing activeChild`);
        this.childSessions.clear();
        this.activeChild = null;
      });
    }
  }

  /**
   * Record the session's break-on-exception mode and propagate it to the
   * child-session manager so child sessions arm the same exception filters
   * (issue #220).
   */
  setExceptionBreakMode(mode: 'uncaught' | 'all' | 'none'): void {
    this.childSessionManager?.setExceptionBreakMode(mode);
  }

  /**
   * Supply the run's engine-version and configuration gate to the wire funnel
   * (`EngineWireFunnel`; breakpoints #1358, expressions #1487).
   */
  setBreakpointGate(getGate: () => LogpointGateContext): void {
    this.wireFunnel.setGate(getGate);
  }

  /**
   * Resolves once all child events enqueued so far (output included) have
   * been forwarded to this client's listeners (issue #366). Returns
   * undefined for adapters without child sessions so callers can skip the
   * flush-and-settle entirely (issue #378) — every adapter shares this
   * client class, so the method's mere presence says nothing.
   */
  flushChildEvents(): Promise<void> | undefined {
    return this.childSessionManager?.flushEvents();
  }

  /**
   * Whether this session steps through skipped code, as its start request
   * said (a launch's or an attach's `smartStep`, issue #1130). A forked
   * child's stepper takes the root's choice over. Undefined when this client
   * has no proxy stepper to ask: the caller falls back to what it knows.
   */
  stepsThroughSkippedCode(): boolean | undefined {
    return this.childSessionManager?.isSteppingThroughSkippedCode();
  }

  /**
   * Handle raw data using the same algorithm as vscode's ProtocolServer
   * (extracted to DapFrameDecoder). This ensures compatibility and proper
   * message boundaries.
   */
  private handleData(data: Buffer): void {
    for (const msg of this.decoder.push(data)) {
      void this.handleProtocolMessage(msg);
    }
  }

  private async handleProtocolMessage(message: DebugProtocol.ProtocolMessage): Promise<void> {
    this.appendTrace('in', message);
    const debugInfo: Record<string, unknown> = {
      type: message.type,
      seq: message.seq
    };
    
    // Add command if it's a request or response
    if (message.type === 'request' || message.type === 'response') {
      debugInfo.command = (message as DebugProtocol.Request | DebugProtocol.Response).command;
    }

    // Whether the adapter ACCEPTED a request was unknowable from the logs —
    // the response line carried only {type, seq, command} (issue #519).
    // 'errorMessage' not 'message': winston concatenates a meta 'message'
    // onto the log line's own message string.
    if (message.type === 'response') {
      const resp = message as DebugProtocol.Response;
      const errorMessage = resp.success ? undefined : dapResponseErrorText(resp);
      const pending = this.pendingRequests.get(resp.request_seq);
      if (pending && !pending.expired()) this.ending.response(resp, errorMessage);
      debugInfo.success = resp.success;
      debugInfo.request_seq = resp.request_seq;
      const memory = memoryDataForLog(resp.command, resp.body?.data);
      if (memory !== undefined) debugInfo.data = memory;
      if (resp.success === false) {
        if (errorMessage) {
          debugInfo.errorMessage = errorMessage;
        }
      }
    }

    // Add event if it's an event
    if (message.type === 'event') {
      const event = message as DebugProtocol.Event;
      this.ending.event(event.event, event.body);
      debugInfo.event = event.event;
    }
    
    // Log all incoming DAP messages
    logger.info(`[MinimalDapClient] DAP message: ${message.type}`, debugInfo);
    if (message.type === 'request') {
      const req = message as DebugProtocol.Request;
      logger.info(`[MinimalDapClient] Reverse request: ${req.command}`, {
        command: req.command,
        seq: req.seq,
        // Sanitized: js-debug's startDebugging carries a child launch
        // configuration that can include the debuggee's full environment
        arguments: sanitizePayloadForLogging(req.arguments, req.command)
      });
    } else if (message.type === 'event') {
      const evt = message as DebugProtocol.Event;
      // An output event's body is the debuggee's own text, and this logger
      // also writes the per-session proxy log: only its shape is recorded,
      // and other bodies are sanitized like request payloads (issue #852).
      logger.info(`[MinimalDapClient] Event: ${evt.event}`, {
        event: evt.event,
        body: describeDapEventBodyForLog(evt.event, evt.body)
      });
    }
    
    logger.debug(`[MinimalDapClient] Received message:`, debugInfo);
    
    if (message.type === 'response') {
      const response = message as DebugProtocol.Response;
      const pending = this.pendingRequests.get(response.request_seq);
      
      if (pending) {
        pending.dispose();
        this.pendingRequests.delete(response.request_seq);
        
        if (response.success) {
          pending.resolve(response);
        } else {
          pending.reject(new DapResponseError(response));
        }
      } else {
        if (this.isDisconnectingOrDisconnected) {
          logger.debug(`[MinimalDapClient] Received response for unknown request ${response.request_seq} during shutdown`);
        } else {
          logger.warn(`[MinimalDapClient] Received response for unknown request ${response.request_seq}`);
        }
      }
    } else if (message.type === 'event') {
      const event = message as DebugProtocol.Event;
      logger.info(`[MinimalDapClient] Received event: ${event.event}`);
      // Do not auto-send configurationDone on 'initialized'; defer to higher-level sequencing/policy.
      // This avoids premature resume and double-config in multi-session adapters like js-debug.
      // Emit both the specific event and the generic event for backward compatibility
      this.emit(event.event, event.body);
      this.emit('event', event);
    } else if (message.type === 'request') {
      const request = message as DebugProtocol.Request;
      logger.info(`[MinimalDapClient] Received adapter request: ${request.command}`);
      
      // Try to handle through policy's reverse request handler
      if (this.dapBehavior.handleReverseRequest) {
        try {
          const context: DapClientContext = {
            sendResponse: (req: DebugProtocol.Request, body: unknown, success?: boolean, errorMessage?: string) => {
              this.sendResponse(req, body, success ?? true, errorMessage);
            },
            createChildSession: async (config: ChildSessionConfig) => {
              if (this.childSessionManager) {
                await this.childSessionManager.createChildSession(config);
                // Update active child reference from manager
                this.activeChild = this.childSessionManager.getActiveChild();
              }
            },
            activeChildren: this.childSessions as Map<string, unknown>,
            adoptedTargets: this.adoptedTargets
          };
          
          const result = await this.dapBehavior.handleReverseRequest(request, context);
          
          if (result.handled) {
            if (result.childReport) {
              this.relayChildReport(request, result.childReport, this);
              return;
            }
            // Policy handled the request
            if (result.createChildSession && this.childSessionManager && result.childConfig) {
              // The adapter's reverse startDebugging request is the moment a program
              // target connected to it (issue #1464); emit once before adoption runs.
              this.emitTargetConnected(result.childConfig.pendingId);
              // Create child session through the manager
              logger.info(`[MinimalDapClient] Creating child session via ChildSessionManager`);
              try {
                await this.childSessionManager.createChildSession(result.childConfig);

                // Update active child reference from manager
                this.activeChild = this.childSessionManager.getActiveChild();
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                logger.error(`[MinimalDapClient] Failed to create child session: ${msg}`);
                // The policy adds the pending target to adoptedTargets before
                // adoption runs; roll that back so a re-sent startDebugging
                // for the same target can retry instead of silently no-oping
                // against a session with no debuggable child (issue #249)
                const failedPendingId = result.childConfig.pendingId;
                if (typeof failedPendingId === 'string') {
                  this.adoptedTargets.delete(failedPendingId);
                }
              }
            }
            return;
          }
        } catch (e) {
          const err = getErrorMessage(e);
          logger.error(`[MinimalDapClient] Error in policy reverse request handler: ${err}`);
        }
      }
      
      // Default handling for unhandled reverse requests
      try {
        switch (request.command) {
          case 'runInTerminal':
            // Acknowledge without spawning a terminal (internalConsole launch path).
            this.sendResponse(request, {});
            break;
          default:
            // For unrecognized adapter requests, reply success with empty body to avoid deadlocks.
            this.sendResponse(request, {});
            break;
        }
      } catch (e) {
          const err = getErrorMessage(e);
        logger.error(`[MinimalDapClient] Error handling adapter request '${request.command}': ${err}`);
        this.sendResponse(request, {});
      }
    }
  }

  /**
   * A child the debuggee started (the session tree, issues #1081/#1082):
   * the request stays unanswered while whoever listens decides to adopt or
   * release it; `origin` is the connection it arrived on (this one, or the
   * program target's), which is where the answer must go. With nobody
   * listening it is released at once — an acked-but-never-attached child
   * stays parked forever (docs/python/spike-notes-subprocess.md), a rejected
   * debugpy child runs; a rejected js-debug child parks too, so it is only
   * acked and said so.
   */
  private emitTargetConnected(pendingId: string): void {
    if (this.targetConnectedEmitted) return;
    this.targetConnectedEmitted = true;
    this.emit('target-connected', pendingId);
  }

  private relayChildReport(request: DebugProtocol.Request, report: ChildReport, origin: IDapClient): void {
    if (this.listenerCount('child-report') > 0) {
      this.emit('child-report', { request, report, client: origin });
      return;
    }
    const reason = 'no child-session adopter on this connection: child released';
    if (this.policy.childAdoption?.releaseLever === 'throwaway-attach') {
      logger.warn(`[MinimalDapClient] ${reason} — ${report.name} stays parked (no connection will attach to it)`);
      origin.respondToReverseRequest?.(request, {}, true, undefined);
      return;
    }
    origin.respondToReverseRequest?.(request, {}, false, reason);
  }

  private appendTrace(direction: 'in' | 'out', payload: unknown): void {
    if (!this.traceFile || this.traceTruncated) return;
    try {
      // env objects are redacted: the trace file persists next to the logs
      // and the launch request embeds the debuggee's full environment
      const line =
        JSON.stringify({ ts: new Date().toISOString(), conn: this.traceLabel, direction, payload: sanitizePayloadForLogging(payload) }) + '\n';
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (this.traceBytesWritten + lineBytes > this.traceMaxBytes) {
        // One marker, then stop for the client's lifetime — the trace must
        // never grow without bound (issue #403).
        this.traceTruncated = true;
        fs.appendFileSync(
          this.traceFile,
          JSON.stringify({ ts: new Date().toISOString(), conn: this.traceLabel, truncated: true, reason: `trace byte cap ${this.traceMaxBytes} reached` }) + '\n',
          'utf8'
        );
        return;
      }
      fs.appendFileSync(this.traceFile, line, 'utf8');
      this.traceBytesWritten += lineBytes;
    } catch {
      // ignore trace errors
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timers.setTimeout(resolve, ms);
    });
  }

  /**
   * Poll the ChildSessionManager for an active child for up to maxWaitMs,
   * refreshing this.activeChild as soon as one appears (issue #513).
   */
  private async awaitActiveChild(maxWaitMs: number): Promise<MinimalDapClient | null> {
    const manager = this.childSessionManager;
    if (!manager) {
      return this.activeChild;
    }
    if (!this.activeChild) {
      this.activeChild = manager.getActiveChild();
    }
    const pollIntervalMs = 100;
    const maxIterations = Math.max(1, Math.ceil(maxWaitMs / pollIntervalMs));
    for (let i = 0; i < maxIterations && !this.activeChild; i++) {
      await this.sleep(pollIntervalMs);
      this.activeChild = manager.getActiveChild();
    }
    return this.activeChild;
  }

  /**
   * Poll until the child target state reaches 'active' — adoption complete,
   * child bound to its pending target — or maxWaitMs elapses (issue #513).
   * An activeChild reference alone is NOT readiness: a request written to the
   * child between its initialize and attach is swallowed by js-debug without
   * a response. Returns the final observed state.
   */
  private async awaitChildTargetActive(maxWaitMs: number): Promise<'active' | 'adopting' | 'ended' | 'none'> {
    const manager = this.childSessionManager;
    if (!manager) {
      return 'none';
    }
    const pollIntervalMs = 100;
    const maxIterations = Math.max(1, Math.ceil(maxWaitMs / pollIntervalMs));
    let state = manager.getChildTargetState();
    for (let i = 0; i < maxIterations && state !== 'active'; i++) {
      await this.sleep(pollIntervalMs);
      state = manager.getChildTargetState();
    }
    if (state === 'active') {
      this.activeChild = manager.getActiveChild();
    }
    return state;
  }

  public connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      logger.info(`[MinimalDapClient] Connecting to ${this.host}:${this.port}`);
      
      let connected = false;
      let connectionRejected = false;
      
      const socket = net.createConnection({ host: this.host, port: this.port }, () => {
        // Before the adapter listens, TCP can assign its port to our outgoing
        // socket. Reject a self-connection before we answer our own initialize
        // request and wait for an initialized event that can never arrive.
        if (socket.localPort !== undefined && socket.localPort === socket.remotePort &&
            socket.localAddress !== undefined && socket.localAddress === socket.remoteAddress) {
          connectionRejected = true;
          this.socket = null;
          const selfConnectError: NodeJS.ErrnoException = new Error(
            `DAP client connected to itself at ${this.host}:${this.port}`
          );
          selfConnectError.code = ERR_DAP_SELF_CONNECT;
          reject(selfConnectError);
          // A normal close can leave the adapter's port in TIME_WAIT on Linux.
          // Reset this self-connection so the adapter can bind immediately.
          socket.resetAndDestroy();
          return;
        }
        logger.info(`[MinimalDapClient] Connected to ${this.host}:${this.port}`);
        connected = true;
        resolve();
      });
      this.socket = socket;
      this.transportLost = false;
      
      // Set up all handlers immediately
      socket.on('data', (data: Buffer) => {
        this.handleData(data);
      });
      
      socket.on('error', (err) => {
        // Before `connected` flips true in the createConnection callback, the
        // failure is returned via `reject(err)` so the caller owns logging
        // without duplicating diagnostics or writing a pre-listen error+stack (#1145).
        if (connected) {
          logger.error('[MinimalDapClient] Socket error:', err);
        }

        // After shutdown, all listeners are stripped — emitting 'error' would
        // crash the child process with an uncaught exception. Bail out early.
        if (this.isDisconnectingOrDisconnected) return;

        // Only emit error events after successful connection
        // During connection, just reject the promise
        if (connected) {
          this.reportTransportLoss();
          this.emit('error', err);
        } else if (!connectionRejected) {
          connectionRejected = true;
          reject(err);
        }
      });
      
      socket.on('close', () => {
        // Closing a discarded socket must not clean up a subsequent retry.
        if (connectionRejected && this.socket !== socket) return;
        logger.info('[MinimalDapClient] Socket closed');
        if (connected) this.ending.closing('adapter');
        if (connected) this.ending.decide({ kind: 'connection-closed', expected: this.isDisconnectingOrDisconnected || !!this.ending.disconnect });
        this.emit('close');
        this.cleanup();
        
        // If we never connected and haven't rejected yet, reject now
        if (!connected && !connectionRejected) {
          connectionRejected = true;
          reject(new Error('Socket closed before connection established'));
        }
      });
    });
  }

  private transportLost = false;

  private reportTransportLoss(): void {
    if (this.transportLost || this.isDisconnectingOrDisconnected) return;
    this.ending.decide({ kind: 'connection-closed', expected: false });
    this.transportLost = true;
    this.emit('transportLost');
  }

  public assertTransportOpen(): void {
    if (!this.socket || this.socket.destroyed) {
      this.reportTransportLoss();
      throw new Error('Socket not connected or destroyed');
    }
    if (this.isDisconnectingOrDisconnected) {
      throw new Error('Client is disconnecting or disconnected');
    }
  }

  public async sendRequest<T extends DebugProtocol.Response>(
    command: string,
    args?: unknown,
    timeoutMs: number = DEFAULT_DAP_REQUEST_TIMEOUT_MS,
    onWrite?: () => void,
    expiry?: RequestExpiry,
    onUnchecked?: (note: string) => void
  ): Promise<T> {
    this.assertTransportOpen();

    return this.wireFunnel.send<T>(command, args, (filteredCommand, filteredArgs) =>
      this.sendUnfilteredRequest<T>(filteredCommand, filteredArgs, timeoutMs, onWrite, expiry)
    , { onUnchecked });
  }

  private armRequestExpiry(expire: () => void, timeoutMs: number, expiry?: AbortSignal): () => void {
    if (expiry) {
      expiry.addEventListener('abort', expire, { once: true });
      return () => expiry.removeEventListener('abort', expire);
    }
    const timer = this.timers.setTimeout(expire, timeoutMs);
    return () => this.timers.clearTimeout(timer);
  }

  private async sendUnfilteredRequest<T extends DebugProtocol.Response>(
    command: string,
    args: unknown,
    timeoutMs: number,
    onWrite?: () => void,
    expiry?: RequestExpiry
  ): Promise<T> {

    if (expiry?.expired()) throw expiry.signal.reason;
    // A disconnect that leaves the program running (a detach) releases it
    // with nothing of the proxy's left in it (issue #1212): the adapter's
    // disconnect closes the target's CDP socket, so this comes first.
    if (
      command === 'disconnect' &&
      this.childSessionManager &&
      (args as { terminateDebuggee?: unknown } | undefined)?.terminateDebuggee === false
    ) {
      await this.childSessionManager.beforeRelease();
      this.assertTransportOpen();
    }

    // Remember the parent's start request so child session creation can see
    // the caller's intent: js-debug's reverse startDebugging configuration
    // only carries {type, name, __pendingTargetId} — request mode and
    // stopOnEntry never round-trip through the adapter (issue #124).
    if (command === 'attach' || command === 'launch') {
      // The start request's `smartStep` is the session's choice, not the
      // adapter's setting (issue #1130): the proxy's stepper steps through
      // skipped code, and the adapter's own stepper stays off whatever was
      // asked, because it loses steps and re-steps a statement at a time.
      // Before the snapshot below: an attach's child session sends these
      // arguments again, and they must not turn that stepper back on. Applied
      // on non-root child connections too (forked children run a child-safe
      // policy with no ChildSessionManager, and an attach root's config still
      // carries `smartStep: true`).
      if (this.dapBehavior.stepsThroughSkippedCode && args !== null && typeof args === 'object') {
        const start = args as Record<string, unknown>;
        this.childSessionManager?.setStepThroughSkippedCode(start.smartStep === true);
        args = { ...start, smartStep: false };
      }

      const { request: _request, stopOnEntry, ...attachArguments } =
        (args as Record<string, unknown> | undefined) ?? {};
      void _request;
      const intent = typeof stopOnEntry === 'boolean' ? { stopOnEntry } : {};
      this.parentStart = command === 'attach'
        ? { request: command, ...intent, attachArguments }
        : { request: command, ...intent };
    }

    // CDP-delivered function breakpoints (issue #295): the adapter has no
    // setFunctionBreakpoints handler at all, so the request must never reach
    // any DAP socket — the ChildSessionManager's CDP bridge owns the feature
    // and synthesizes the authoritative response.
    if (command === 'setFunctionBreakpoints' && this.policy?.functionBreakpointsVia === 'cdp' && this.childSessionManager) {
      if (this.transportLost || this.childSessionManager.getChildTargetState?.() === 'ended') {
        const message = buildNoDebugTargetError(command, 'ended');
        logger.warn(`[MinimalDapClient] ${message}`);
        throw new Error(message);
      }
      const fnArgs = (args as DebugProtocol.SetFunctionBreakpointsArguments | undefined) ?? { breakpoints: [] };
      const body = await this.childSessionManager.syncFunctionBreakpoints(fnArgs.breakpoints ?? []);
      const synthetic: DebugProtocol.Response = {
        type: 'response',
        seq: this.nextSeq++,
        request_seq: -1,
        command,
        success: true,
        body
      };
      return synthetic as T;
    }

    // Route debuggee-scoped requests to active child session when present using policy
    const manager = this.childSessionManager;
    const shouldRouteToChild = manager?.shouldRouteToChild(command) ?? false;

    if (shouldRouteToChild) {
      const isEndingCommand = command === 'disconnect' || command === 'terminate';
      const targetState = manager?.getChildTargetState?.();
      if (!isEndingCommand && (this.transportLost || targetState === 'ended')) {
        const message = buildNoDebugTargetError(command, 'ended');
        logger.warn(`[MinimalDapClient] ${message}`);
        throw new Error(message);
      }
      const hasActiveChild = manager?.hasActiveChildren?.() ?? false;
      const adoptionInProgress =
        typeof manager?.isAdoptionInProgress === 'function'
          ? manager.isAdoptionInProgress()
          : false;
      logger.info(
        `[MinimalDapClient] Routing '${command}' to child session (hasActiveChild=${hasActiveChild}, adoptionInProgress=${adoptionInProgress})`
      );

      // Special handling for stackTrace when child isn't ready yet.
      // Policies can opt-in to waiting for a child session instead of falling back immediately.
      const stackTraceRequiresChild = this.dapBehavior.stackTraceRequiresChild === true;
      const requiresChild = this.dapBehavior.childRequiredCommands?.has(command) === true;
      if (requiresChild && manager) {
        // Commands the parent session is known to no-op (issue #513): only a
        // FULLY adopted child may carry them. This gate runs even when an
        // activeChild reference already exists — during adoption the child is
        // connected but not yet bound to its target. js-debug v1.151.0
        // rejects a request without a handler (#2472), but that still cannot
        // pause the program. Wait for readiness rather than sending too soon.
        const childInitTimeout = this.dapBehavior.childInitTimeout ?? 12000;
        let state = manager.getChildTargetState();
        if (state === 'adopting' || (state === 'active' && !this.activeChild)) {
          logger.info(
            `[MinimalDapClient] Waiting for adoption to complete before '${command}' (child-required, state=${state})`
          );
          state = await this.awaitChildTargetActive(childInitTimeout);
        } else if (state === 'none') {
          // Adoption may not have started yet (attach just returned, the
          // reverse startDebugging is still in flight) — grant a short
          // grace, then the full wait if adoption began meanwhile
          logger.info(
            `[MinimalDapClient] No child session yet for child-required '${command}'; granting adoption grace`
          );
          state = await this.awaitChildTargetActive(CHILD_REQUIRED_ADOPTION_GRACE_MS);
          if (state === 'adopting') {
            state = await this.awaitChildTargetActive(childInitTimeout);
          }
        } // state === 'ended': no wait — nothing can appear
        if (state !== 'active' || !this.activeChild) {
          const message = buildNoDebugTargetError(command, state === 'ended' ? 'ended' : 'none');
          logger.warn(`[MinimalDapClient] ${message}`);
          throw new Error(message);
        }
      } else if (command === 'stackTrace' && !this.activeChild) {
        const expectChild =
          stackTraceRequiresChild || adoptionInProgress || hasActiveChild;

        if (expectChild) {
          logger.info(
            `[MinimalDapClient] stackTrace requested while child not ready - waiting for child session (policy=${this.policy?.name}, requiresChild=${stackTraceRequiresChild}, adoptionInProgress=${adoptionInProgress}, hasActiveChild=${hasActiveChild})`
          );

          const maxWaitMs = this.dapBehavior.childInitTimeout ?? 12000;
          const pollIntervalMs = 50;
          const maxIterations = maxWaitMs / pollIntervalMs;

          for (let i = 0; i < maxIterations && !this.activeChild; i++) {
            await this.sleep(pollIntervalMs);
            if (this.transportLost || manager?.getChildTargetState?.() === 'ended') {
              const message = buildNoDebugTargetError(command, 'ended');
              logger.warn(`[MinimalDapClient] ${message}`);
              throw new Error(message);
            }
            this.activeChild = manager?.getActiveChild() || null;

            if (i % 10 === 0 && i > 0) {
              const elapsedMs = i * pollIntervalMs;
              const stillAdopting = manager?.isAdoptionInProgress() ?? false;
              logger.info(
                `[MinimalDapClient] stackTrace wait ${elapsedMs}ms: activeChild=${!!this.activeChild}, adoptionInProgress=${stillAdopting}`
              );
            }
          }

          if (!this.activeChild) {
            logger.warn(
              `[MinimalDapClient] stackTrace: Child still not ready after ${maxWaitMs}ms wait`
            );
            if (stackTraceRequiresChild) {
              const syntheticFailure: DebugProtocol.Response = {
                type: 'response',
                seq: this.nextSeq++,
                request_seq: -1,
                command,
                success: false,
                message: `Child session not ready for '${command}' after waiting ${maxWaitMs}ms`
              };
              return syntheticFailure as T;
            }
          } else {
            logger.info('[MinimalDapClient] Child session now ready for stackTrace');
          }
        }
      } else if (!this.activeChild && manager?.hasActiveChildren()) {
        // For other commands, wait longer if needed
        logger.info(`[MinimalDapClient] Waiting for active child before routing '${command}'`);
        await this.awaitActiveChild(this.dapBehavior.childInitTimeout ?? 12000);
      }
      
      if (this.activeChild) {
        const child = this.activeChild;
        try {
          // A step of a session that steps through skipped code is the proxy
          // stepper's (issue #1130); any other request may end a step in flight.
          if (expiry?.expired()) throw expiry.signal.reason;
          const stepped = manager?.stepRequest(command, args, ...(onWrite ? [onWrite] : []));
          if (stepped) {
            logger.info(`[MinimalDapClient] '${command}' served by the proxy stepper`);
            return (await stepped) as T;
          }
          await manager?.beforeChildRequest(command);
          if (expiry?.expired()) throw expiry.signal.reason;
          if (!this.activeChild || this.activeChild !== child) {
            throw new Error(isEndingCommand ? 'DAP client disconnected' : buildNoDebugTargetError(command, 'ended'));
          }
          if (command === 'disconnect') this.disconnectEnding = child.ending;
          logger.info(`[MinimalDapClient] Dispatching '${command}' to child session`);
          if (expiry) return await child.sendRequest<T>(command, args, timeoutMs, onWrite, expiry);
          return await child.sendRequest<T>(command, args, timeoutMs, ...(onWrite ? [onWrite] : []));
        } catch (err) {
          // The program target was lost. Retrying on the launcher can
          // return a different stack or invent a successful resume.
          if (this.transportLost) throw err;
          if (isConnectionClosedError(err)) {
            const detail = err instanceof Error ? err.message : String(err);
            // Only disconnect and terminate synthesize an ending record when
            // the target is already gone: an ending that finds the target gone
            // has nothing to deliver and records synthetic/not-sent so the
            // ending ledger says so; any command that claims the program moved
            // or reads it must fail and never fall back to the launcher (#1474).
            if (isEndingCommand) {
              logger.warn(`[MinimalDapClient] Child session unavailable for '${command}' (${detail}); recording synthetic ending.`);
              onWrite?.();
              const syntheticResponse = {
                type: 'response',
                seq: this.nextSeq++,
                request_seq: -1,
                command,
                synthetic: true,
                success: true
              } as DebugProtocol.Response;
              return syntheticResponse as T;
            }
            const noTarget = buildNoDebugTargetError(command, 'ended');
            logger.warn(`[MinimalDapClient] Child session unavailable for '${command}' (${detail}); ${noTarget}`);
            throw new Error(noTarget, { cause: err });
          }
          throw err;
        }
      } else if (command === 'stackTrace') {
        logger.warn(`[MinimalDapClient] No active child for stackTrace - attempting parent session (may return empty)`);
        // Fall through to send to parent session
      } else {
        logger.warn(`[MinimalDapClient] No active child available for routed command '${command}'. Forwarding to parent session (may return empty/unsupported).`);
      }
    } else {
      const hasActiveChild = this.childSessionManager?.hasActiveChildren?.() ?? false;
      const adoptionInProgress =
        typeof this.childSessionManager?.isAdoptionInProgress === 'function'
          ? this.childSessionManager.isAdoptionInProgress()
          : false;
      logger.info(
        `[MinimalDapClient] Keeping '${command}' on parent session (hasActiveChild=${hasActiveChild}, adoptionInProgress=${adoptionInProgress})`
      );
    }
    
    // Reserved key (issue #500): strip before the adapter sees it, for every
    // adapter — only child-mirroring proxies act on it.
    let forceFreshEcho = false;
    if (command === 'setBreakpoints' && args !== null && typeof args === 'object') {
      const a = args as Record<string, unknown>;
      if ('__mcpForceFreshEcho' in a) {
        forceFreshEcho = a.__mcpForceFreshEcho === true;
        delete a.__mcpForceFreshEcho;
      }
    }

    // Track and mirror setBreakpoints to child if/when present using ChildSessionManager
    let childMirror: Promise<DebugProtocol.SetBreakpointsResponse | null> | null = null;
    let mirroredCount = 0;
    if (command === 'setBreakpoints' && this.childSessionManager) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const a: any = args ?? {};
        const sp: string | undefined = a?.source?.path;
        const bps: DebugProtocol.SourceBreakpoint[] | undefined = a?.breakpoints;
        if (typeof sp === 'string' && Array.isArray(bps)) {
          const wirePath = dapSourcePath(sp);
          mirroredCount = bps.length;
          // Store breakpoints in ChildSessionManager for mirroring; the
          // promise carries the child's response (or null) for the
          // child-authoritative merge below (issue #500).
          childMirror = this.childSessionManager.storeBreakpoints(wirePath, bps, {
            forceFreshEcho, ...(expiry && { timeoutMs, expiry })
          });
        }
      } catch {
        // ignore tracking errors
      }
    }
    

    const requestSeq = this.nextSeq++;
    
    // Normalize initialize args using policy
    if (command === 'initialize' && this.dapBehavior.normalizeAdapterId) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const a: any = args && typeof args === 'object' ? { ...(args as Record<string, unknown>) } : {};
        if (typeof a.adapterID === 'string') {
          const normalized = this.dapBehavior.normalizeAdapterId(a.adapterID);
          if (normalized !== a.adapterID) {
            a.adapterID = normalized;
            args = a;
            logger.info(`[MinimalDapClient] Normalized initialize.adapterID -> ${normalized}`);
          }
        }
      } catch {
        // ignore normalization errors
      }
    }

    const request: DebugProtocol.Request = {
      seq: requestSeq,
      type: 'request',
      command: command,
      arguments: args
    };
    
    logger.info(`[MinimalDapClient] Sending request:`, {
      command,
      seq: requestSeq,
      // Sanitized: 'launch'/'attach' args carry the debuggee's full environment
      args: sanitizePayloadForLogging(args || {}, command)
    });
    
    // The adapter's own answer enters the server here and only here (issue
    // #1643): the funnel reads it once, at the connection that received it
    // (reserved fields dropped, a `threads` list read against the policy's
    // placeholders). An answer delegated to a child connection above was read
    // by that connection and is returned as it came.
    const issueRequest = (): Promise<T> => this.wireFunnel.readAnswer(command, new Promise<T>((resolve, reject) => {
      // Routing and policy hooks can yield after the worker's check.
      if (command === 'disconnect' && this.ending.guardDetach && this.ending.terminated) {
        reject(Error('the debug adapter had ended the session'));
        return;
      }
      // The worker budget already includes routing. Standalone requests
      // (including initialization) own their socket timeout here.
      if (expiry?.expired()) throw expiry.signal.reason;
      const expire = () => {
        if (this.pendingRequests.delete(requestSeq)) {
          reject(new DapRequestFailure('socket', `DAP request '${command}' (seq ${requestSeq}) timed out`));
        }
      };
      const end = expiry ? undefined : requestClockMs() + timeoutMs;
      const dispose = this.armRequestExpiry(expire, timeoutMs, expiry?.signal);
      this.pendingRequests.set(requestSeq, {
        resolve: resolve as (value: DebugProtocol.Response) => void,
        reject,
        expired: expiry?.expired ?? (() => {
          if (requestClockMs() < end!) return false;
          dispose();
          expire();
          return true;
        }),
        dispose
      });

      // Send the request
      this.appendTrace('out', request);
      const message = encodeDapMessage(request);

      // Socket was already checked above, but TypeScript needs reassurance
      if (!this.socket) {
        dispose();
        this.pendingRequests.delete(requestSeq);
        this.reportTransportLoss();
        reject(new Error('Socket unexpectedly null'));
        return;
      }

      onWrite?.();
      const failedWrite = (error: unknown) => {
        dispose();
        this.pendingRequests.delete(requestSeq);
        if (command === 'disconnect' && this.ending.disconnect?.seq === requestSeq) {
          this.ending.disconnect.writeError = String(error).slice(0, 200);
        }
        const why = error instanceof Error ? error.message : String(error);
        // Signal transport loss before rejecting the request. Only a local
        // refusal on a live connection permits a moving request to roll back.
        if (!this.socket || this.socket.destroyed || isConnectionClosedError(error)) {
          this.reportTransportLoss();
          reject(error);
          return;
        }
        reject(movement(command) ? new DapRequestFailure('write', `DAP write failed: ${why}`, undefined, { cause: error }) : error);
      };
      try {
        this.socket.write(message, (err) => { if (err) failedWrite(err); });
        this.ending.submitted(request);
      } catch (error) {
        failedWrite(error);
      }
    }));

    // js-debug reports a breakpoint whose condition does not parse only as a
    // stderr line written during this request (issue #853): watch for it and
    // stamp it onto the answer's breakpoint, so the reason travels with the
    // record instead of only through the output stream.
    const requestedBreakpoints = command === 'setBreakpoints' && this.dapBehavior.reportsBreakpointSyntaxErrorsOnStderr
      ? (args as { breakpoints?: DebugProtocol.SourceBreakpoint[] } | undefined)?.breakpoints
      : undefined;
    const parentPromise = Array.isArray(requestedBreakpoints)
      ? sendSetBreakpointsStamping(this, requestedBreakpoints, issueRequest)
      : issueRequest();

    if (!childMirror) {
      return parentPromise;
    }

    // Child-authoritative setBreakpoints merge (issue #500): for mirroring
    // policies the parent session owns no runtime and answers with
    // pessimistic provisional stubs, while the mirrored child request gets
    // the real verification. When a fully-adopted child echoes every
    // requested breakpoint, hand its body back in place of the parent's so
    // the caller's positional merge stamps the truth synchronously — no
    // reliance on a later `breakpoint` event that js-debug may never send.
    const parentResp = await parentPromise;
    const { response: childResp, unanswered } = await this.awaitChildMirror(childMirror);
    const adoptionInProgress =
      typeof this.childSessionManager?.isAdoptionInProgress === 'function'
        ? this.childSessionManager.isAdoptionInProgress()
        : false;
    const hasActiveChild = this.childSessionManager?.hasActiveChildren?.() ?? false;
    const childBps = childResp?.body?.breakpoints;
    if (
      hasActiveChild &&
      !adoptionInProgress &&
      Array.isArray(childBps) &&
      childBps.length === mirroredCount
    ) {
      const merged = { ...(parentResp as object), body: childResp!.body } as T;
      markChildSourced(merged);
      logger.info(
        `[MinimalDapClient] setBreakpoints: using child session's response (${childBps.length} breakpoint(s)) over the parent's provisional answer`
      );
      return merged;
    }
    if (unanswered) {
      // The session that owns the runtime has not answered: the caller must
      // not read the parent's body as the target's verdict (issue #1146).
      markChildMirrorUnanswered(parentResp);
    }
    return parentResp;
  }

  /**
   * Await a child setBreakpoints mirror with a bound, resolving without a
   * response on timeout so a hung child can only delay — never fail — the
   * parent path; `unanswered` says the bound expired (issue #1146).
   * The mirror promise itself never rejects (storeBreakpoints catches).
   */
  private awaitChildMirror(
    mirror: Promise<DebugProtocol.SetBreakpointsResponse | null>
  ): Promise<{ response: DebugProtocol.SetBreakpointsResponse | null; unanswered: boolean }> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = this.timers.setTimeout(() => {
        if (!settled) {
          settled = true;
          logger.warn(
            `[MinimalDapClient] Child setBreakpoints mirror did not answer within ${CHILD_MIRROR_TIMEOUT_MS}ms; returning the parent response`
          );
          resolve({ response: null, unanswered: true });
        }
      }, CHILD_MIRROR_TIMEOUT_MS);
      void mirror.then((resp) => {
        if (!settled) {
          settled = true;
          this.timers.clearTimeout(timer);
          resolve({ response: resp, unanswered: false });
        }
      });
    });
  }

  private writeMessage(message: DebugProtocol.ProtocolMessage): boolean {
    const payload = encodeDapMessage(message);
    this.appendTrace('out', message);
    if (this.socket && !this.socket.destroyed && !this.isDisconnectingOrDisconnected) {
      this.socket.write(payload);
      return true;
    } else {
      logger.error('[MinimalDapClient] Cannot write message, socket not connected/destroyed');
      return false;
    }
  }

  /**
   * Answer a reverse request this client handed out as a `child-report` and
   * has held unanswered since (issue #1081): `success: true` once the child
   * is adopted, `success: false` to release it.
   */
  public respondToReverseRequest(request: DebugProtocol.Request, body: unknown, success: boolean, message?: string): boolean {
    return this.sendResponse(request, body, success, message);
  }

  private sendResponse(request: DebugProtocol.Request, body: unknown = {}, success: boolean = true, errorMessage?: string): boolean {
    const response: DebugProtocol.Response = {
      type: 'response',
      seq: this.nextSeq++,
      request_seq: request.seq,
      command: request.command,
      success,
      ...(success ? { body } : { message: errorMessage || DEFAULT_DAP_FAILURE_MESSAGE })
    };
    return this.writeMessage(response);
  }

  public disconnect(): void {
    this.shutdown('Client disconnect requested');
  }

  public shutdown(reason: string = 'shutdown'): void {
    if (this.isDisconnectingOrDisconnected) {
      logger.debug('[MinimalDapClient] Already disconnecting or disconnected');
      return;
    }
    
    this.isDisconnectingOrDisconnected = true;
    this.ending.closing('worker');
    logger.info(`[MinimalDapClient] Shutting down: ${reason}`);
    
    // Shutdown any child sessions
    try {
      for (const child of this.childSessions.values()) {
        try {
          child.shutdown('parent shutdown');
        } catch (e) {
          const emsg = getErrorMessage(e);
          logger.warn('[MinimalDapClient] Error shutting down child sessions:', emsg);
        }
      }
    } finally {
      this.childSessions.clear();
      this.activeChild = null;
      this.adoptedTargets.clear();
    }

    // Also shut down the manager's own registry: it tracks children from the
    // moment adoption starts, so this reaches mid-adoption sockets that were
    // never promoted into this.childSessions via childCreated (issue #248)
    try {
      void this.childSessionManager?.shutdown().catch(() => {});
    } catch (e) {
      logger.warn('[MinimalDapClient] Error shutting down child session manager:', getErrorMessage(e));
    }

    // Use immediate cleanup when explicitly shutting down
    this.cleanup(true);
    
    // Close socket
    if (this.socket && !this.socket.destroyed) {
      this.socket.end();
      this.socket.destroy();
    }
  }

  private cleanup(immediate: boolean = false): void {
    // Clear all pending requests
    this.pendingRequests.forEach((pending) => {
      pending.dispose();
      pending.reject(new Error('DAP client disconnected'));
    });
    this.pendingRequests.clear();
    
    // Clear buffer to free memory
    this.decoder.reset();
    
    // Remove all listeners to prevent memory leaks
    if (immediate) {
      this.removeAllListeners();
    } else {
      // Use setTimeout(0) to allow any pending emit operations to complete
      this.timers.setTimeout(() => {
        this.removeAllListeners();
      }, 0);
    }
  }
}
