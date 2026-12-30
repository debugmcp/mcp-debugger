/**
 * ChildConnections — the worker-side registry of the children an adapter
 * reports (the session tree, issue #1081; docs/architecture/session-tree.md).
 *
 * One worker serves one adapter process and every connection to it: the root
 * session's and one per adopted child. A child is reported on the connection
 * of the process that spawned it (a `child-report` from MinimalDapClient); the
 * report is held unanswered here while the parent process decides, then
 * adopted — a fresh connection to the same adapter, the child handshake with
 * the parent's breakpoints re-sent before configurationDone, every event the
 * connection produces forwarded under the child's session id — or released
 * by the policy's lever: the request answered `success: false`, on which
 * debugpy unblocks the child itself, or (js-debug, issue #1082, whose report
 * is acked the moment it is held because its answer decides nothing) a
 * throwaway connection that attaches to the target and detaches again. A
 * report nobody answers is released by a safety timer, so a child is never
 * parked forever by a silent parent. Every connection opened here is closed
 * here: the adapter lives while any client socket is open.
 */
import { ConnectionEnd, disconnectResult, type ChildCloseResult } from './connection-end.js';
import type { DisconnectAct } from '../dap-core/types.js';
import { EventEmitter } from 'events';
import { randomUUID } from 'node:crypto';
import { dapSourcePath } from '../utils/dap-source.js';
import { ErrorMessages } from '../utils/error-messages.js';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { groupBreakpointsByFile, partitionUniqueLineBatch, resolveExceptionFilters } from '@debugmcp/shared';
import type {
  AdapterPolicy,
  ChildAdoptionContract,
  ChildReport,
  LanguageSpecificLaunchConfig,
  LogpointGateContext
} from '@debugmcp/shared';
import { attachEngineWireFunnel } from './engine-wire-funnel.js';
import type { DapConnectionManager } from './dap-proxy-connection-manager.js';
import { createChildSafePolicy } from './child-safe-policy.js';
import type { CdpProxyClient } from './cdp-proxy-client.js';
import { JsTargetServices } from './js-target-services.js';
import { releaseByThrowawayAttachWithOutcome } from './throwaway-release.js';
import { TreeEndScheduler } from './tree-end-scheduler.js';
import type {
  BreakpointSyncResult,
  ChildAdoptArgs,
  DapEventMessage,
  ErrorMessage,
  IDapClient,
  IDapClientFactory,
  ILogger,
  IMessageSender,
  StatusMessage
} from './dap-proxy-interfaces.js';

/** The default time a held report waits for the parent process's answer. */
export const CHILD_REPORT_RELEASE_TIMEOUT_MS = 30_000;
/** How long the child handshake waits for `initialized` after its attach. */
export const CHILD_INITIALIZED_TIMEOUT_MS = 15_000;

/** What adopting a child needs: the adapter's address and the handshake helpers the root uses. */
export interface ChildAdoptionDeps {
  dapClientFactory: IDapClientFactory;
  connectionManager: Pick<
    DapConnectionManager,
    'initializeSession' | 'sendAttachRequest' | 'setExceptionBreakpoints' | 'setBreakpoints' | 'sendConfigurationDone' | 'disconnect'
  >;
  policy: AdapterPolicy;
  host: string;
  port: number;
  adapterId: string;
  breakOnExceptions?: 'uncaught' | 'all' | 'none';
  launchConfig?: LanguageSpecificLaunchConfig;
  getBreakpointGate?: () => LogpointGateContext;
  initializedTimeoutMs?: number;
  /**
   * Whether the root session steps through skipped code (issue #1130), as its
   * own start request said: a launch's or an attach's. A child's stepper
   * takes that choice over. Undefined (or absent) when the root cannot say.
   */
  stepsThroughSkippedCode?: () => boolean | undefined;
}

export interface ChildConnectionsOptions {
  messageSender: IMessageSender;
  logger: ILogger;
  /** How long a held report waits for adopt/release before it is released. */
  releaseTimeoutMs?: number;
  /** Absent for a worker whose policy reports no children: adopt() then refuses. */
  adoption?: ChildAdoptionDeps;
  /** DI seam for tests: the CDP socket of a child's target (issues #1130, #1212). */
  cdpClientFactory?: () => CdpProxyClient;
  /**
   * The worker's order of the tree's ends (issue #1541), shared with the
   * root's terminal signals. Absent (tests of this class alone): one of its own.
   */
  endScheduler?: TreeEndScheduler;
}

/** The worker's answer to CHILD_ADOPT_COMMAND. */
export interface ChildAdoptResult {
  sessionId: string;
  capabilities?: DebugProtocol.Capabilities;
}

interface HeldReport {
  request: DebugProtocol.Request;
  report: ChildReport;
  client: IDapClient;
  /** The session id of the connection the report arrived on. */
  connectionSessionId: string;
  /**
   * The reported process's ancestors, nearest first: the reporting session,
   * then that session's own (issue #1541). Carried from the registration the
   * report arrived on, never looked up: the reporting connection may be gone.
   */
  ancestors: readonly string[];
  timer: NodeJS.Timeout;
}

interface ChildConnection {
  end: ConnectionEnd<ChildCloseResult>;
  releasingReport?: boolean;
  disconnectFailed?: boolean;
  stopSeq: number;
  sessionId: string;
  client: IDapClient;
  /** The adapter reported the child's end on this connection. */
  terminatedSeen: boolean;
  /** This worker closed the connection on purpose. */
  closed: boolean;
  /** Cancel a handshake that is still opening this connection. */
  cancelAdoption?: (reason: string) => void;
  /** Release an unbound throwaway-lever target before configurationDone (issue #1543). */
  releaseUnbound?: () => Promise<{ outcome: ChildReleaseOutcome; disconnect: DisconnectAct }>;
  /**
   * The child's own CDP socket and what the proxy runs on it: its stepper
   * (issue #1130) and the channel its logpoints are delivered on (issue
   * #1212). The same composition the program's own target has. Absent for
   * an adapter that has neither (debugpy).
   */
  services?: JsTargetServices;
  /** This session's ancestors, nearest first (issue #1541). */
  ancestors: readonly string[];
  /**
   * The terminal batch not yet released (issue #1541): the `terminated` and
   * hoisted `exited` the adapter reported while the connection's CDP socket
   * may still hold its last logpoint lines. A terminal event that comes while
   * it is open joins it; one after it is released gets a batch of its own.
   */
  batch?: TerminalBatch;
  /** The one eager CDP settle of this connection's end has been asked for. */
  settleAsked?: boolean;
  settling?: boolean;
  /** Ends the connection's CDP wait at once: an explicit close (issue #1541). */
  cut: () => void;
  cutSignal: Promise<void>;
}

interface TerminalBatch {
  released: boolean;
  exit?: { body: unknown };
  terminated: unknown[];
}

/** Forwarded as-is under the child's session id; terminal signals have their own handling. */
const FORWARDED_CHILD_EVENTS = ['output', 'stopped', 'continued', 'thread', 'breakpoint'] as const;

/** Whether the adapter acknowledged letting a non-adopted child continue running (issue #1221). */
export type ChildReleaseOutcome = 'confirmed' | 'unconfirmed' | 'closed';

const MAX_RECORDED_RELEASE_OUTCOMES = 256;

export class ChildConnections extends EventEmitter {
  private readonly held = new Map<string, HeldReport>();
  /** Adopted child connections by their session id. */
  private readonly clients = new Map<string, ChildConnection>();
  /** Releases own sockets too; shutdown must wait until they have detached. */
  private readonly releases = new Set<Promise<void>>();
  /** Bounded per-reportId release confirmation outcomes so CHILD_RELEASE_COMMAND can await adopt-failure fallbacks (#1221). */
  private readonly releaseOutcomes = new Map<string, Promise<ChildReleaseOutcome>>();
  private readonly releaseTimeoutMs: number;
  private closing = false;
  /** The policy the connections opened here run (child-safe for an in-session adopter, issue #1082). */
  private connectionPolicy?: AdapterPolicy;
  /** The order of the tree's ends, shared with the root's terminal signals (issue #1541). */
  private readonly ends: TreeEndScheduler;

  constructor(private readonly options: ChildConnectionsOptions) {
    super();
    this.releaseTimeoutMs = options.releaseTimeoutMs ?? CHILD_REPORT_RELEASE_TIMEOUT_MS;
    this.ends = options.endScheduler ?? new TreeEndScheduler();
  }

  /**
   * Hold every child reported on this connection and tell the parent process.
   * `connectionSessionId` is the session the connection serves: the root's id
   * for the root connection, the child's id for an adopted child (so a
   * grandchild's report is stamped with its spawning session). A report the
   * client relays from another connection (js-debug's program target, whose
   * forks are reported on its own connection) names that connection as
   * `client`: the answer goes there.
   */
  attach(client: IDapClient, connectionSessionId: string, ancestors: readonly string[] = []): void {
    // The lineage of what is reported here is fixed now, at registration
    // (issue #1541): the session this connection serves, then its ancestors.
    const lineage = Object.freeze([connectionSessionId, ...ancestors]);
    client.on('child-report', ({ request, report, client: origin }: { request: DebugProtocol.Request; report: ChildReport; client?: IDapClient }) => {
      this.hold(origin ?? client, connectionSessionId, lineage, request, report);
    });
  }

  /** Whether `sessionId` names an adopted child connection of this worker. */
  has(sessionId: string): boolean {
    return !!this.clientOf(sessionId);
  }

  /** The adopted child's client, for routing its requests. */
  clientOf(sessionId: string): IDapClient | undefined {
    const connection = this.clients.get(sessionId);
    return connection?.end.pending ? undefined : connection?.client;
  }

  /** How many adopted or releasing child connections are open. */
  liveCount(): number {
    let count = this.releases.size;
    for (const connection of this.clients.values()) if (!connection.releasingReport) count++;
    return count;
  }

  /**
   * Release a held report so the child runs undebugged, by the policy's
   * lever: answer the adapter `success: false` (debugpy), or attach a
   * throwaway connection and detach again (js-debug; runs on after this
   * returns). Returns false when the report is unknown or already answered.
   */
  release(reportId: string, reason: string): boolean {
    const held = this.takeHeld(reportId);
    if (!held) {
      return false;
    }
    this.options.logger.info(`[ChildConnections] Releasing child ${held.report.targetId} (${held.report.name}): ${reason}`);
    void this.giveUp(held, reason, reportId);
    return true;
  }

  /**
   * Release a held report — or join the fallback release started by a failed
   * `adopt()` — and report whether the debug adapter confirmed letting the
   * child process continue running (issue #1221).
   */
  async releaseWithConfirmation(
    reportId: string,
    reason: string
  ): Promise<{ held: boolean; released: boolean; closed?: true }> {
    const existing = this.releaseOutcomes.get(reportId);
    if (existing) {
      const outcome = await existing;
      return {
        held: false,
        released: outcome === 'confirmed',
        ...(outcome === 'closed' ? { closed: true } : {})
      };
    }
    const held = this.takeHeld(reportId);
    if (!held) {
      return { held: false, released: false };
    }
    this.options.logger.info(`[ChildConnections] Releasing child ${held.report.targetId} (${held.report.name}): ${reason}`);
    const outcome = await this.giveUp(held, reason, reportId);
    return { held: true, released: outcome === 'confirmed' };
  }

  /** Release held reports and wait for every throwaway socket before the adapter can be stopped. */
  async releaseAllHeld(reason: string): Promise<void> {
    do {
      for (const reportId of Array.from(this.held.keys())) {
        this.release(reportId, reason);
      }
      await Promise.all(this.releases);
      // A released process can report another process before it detaches.
    } while (this.held.size > 0 || this.releases.size > 0);
  }

  /**
   * Adopt a held report as the connection of `childSessionId`: connect to
   * the adapter, run the child handshake in the adapter's order (debugpy:
   * initialize → attach → initialized → breakpoints → configurationDone, the
   * attach answered only after configurationDone), then answer the held
   * request. On any failure the request is released instead and the
   * connection torn down.
   */
  async adopt(
    childSessionId: string,
    args: ChildAdoptArgs,
    onFailure?: (ending: import('./ending-latch.js').DecodeEvidence) => void
  ): Promise<ChildAdoptResult> {
    const deps = this.options.adoption;
    const contract = deps?.policy.childAdoption;
    if (!deps || !contract) {
      throw new Error('this adapter reports no child processes');
    }
    if (this.closing) {
      throw new Error('child connections are shutting down');
    }
    if (this.clients.has(childSessionId)) {
      throw new Error(`child session ${childSessionId} already has a connection`);
    }
    const held = this.takeHeld(args.reportId);
    if (!held) {
      throw new Error(`unknown or already answered child report ${args.reportId}`);
    }

    const { logger } = this.options;
    const label = `child:${childSessionId.slice(0, 8)}`;
    let client: IDapClient | undefined;
    let connection: ChildConnection | undefined;
    let initializedTimer: NodeJS.Timeout | undefined;
    let onInitialized: (() => void) | undefined;
    // Once configurationDone is on the wire the adapter may bind the target
    // to this connection; a failure after that is cleaned up differently.
    // "Sent", not "bound": the adapter binds the target a little later.
    let configurationDoneSent = false;
    let unboundRelease: Promise<{ outcome: ChildReleaseOutcome; disconnect: DisconnectAct }> | undefined;
    try {
      const childPolicy = this.policyForConnections(deps);
      const rawClient = deps.dapClientFactory.create(deps.host, deps.port, childPolicy, { traceLabel: label });
      client = attachEngineWireFunnel(
        rawClient,
        childPolicy,
        () =>
          deps.getBreakpointGate?.() ?? {
            runConfig: deps.launchConfig as Record<string, unknown> | undefined
          }
      );
      let cancelAdoption!: (reason: string) => void;
      const cancelled = new Promise<never>((_, reject) => {
        cancelAdoption = (reason) => reject(new Error(reason));
      });
      const wait = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, cancelled]);
      let cut!: () => void;
      const cutSignal = new Promise<void>((resolve) => { cut = resolve; });
      connection = {
        end: new ConnectionEnd(), stopSeq: 0, sessionId: childSessionId, client, terminatedSeen: false, closed: false, cancelAdoption,
        ...(this.lever() === 'throwaway-attach'
          ? { releaseUnbound: () => (unboundRelease ??= this.giveUpThrowaway(held, 'child session closed during adoption')) }
          : {}),
        ancestors: held.ancestors, cut, cutSignal
      };
      // Own the socket before connect yields: close/closeAll must also reach
      // pending handshakes, and a root ending must wait for them.
      this.clients.set(childSessionId, connection);
      this.wireChildEvents(connection);
      // A grandchild is reported on this connection: it is this child's.
      this.attach(client, childSessionId, held.ancestors);
      logger.info(`[ChildConnections] Adopting child ${held.report.targetId} (${held.report.name}) as session ${childSessionId}`);
      await wait(client.connect());

      const initializedSeen = new Promise<void>((resolve) => {
        onInitialized = resolve;
        client!.once('initialized', onInitialized);
      });
      const capabilities = await wait(deps.connectionManager.initializeSession(client, childSessionId, deps.adapterId));

      const attach = deps.connectionManager.sendAttachRequest(
        client,
        contract.buildChildAttachArguments(held.report, deps.launchConfig as Readonly<Record<string, unknown>> | undefined)
      );
      let attachFailed: { error: unknown } | undefined;
      const attachFailure = new Promise<never>((_, reject) => {
        attach.catch((error: unknown) => {
          attachFailed = { error };
          reject(error);
        });
      });
      // Raced wherever the handshake waits below; handled here for the
      // moments when nothing is racing it.
      attachFailure.catch(() => undefined);
      const initializedTimeout = new Promise<never>((_, reject) => {
        initializedTimer = setTimeout(
          () => reject(new Error(`Timeout waiting for initialized event after the child attach (${deps.initializedTimeoutMs ?? CHILD_INITIALIZED_TIMEOUT_MS} ms)`)),
          deps.initializedTimeoutMs ?? CHILD_INITIALIZED_TIMEOUT_MS
        );
      });
      await wait(Promise.race([initializedSeen, attachFailure, initializedTimeout]));
      clearTimeout(initializedTimer);

      // An attach that has already failed ends the handshake where it is
      // (issue #1219). Going on to configurationDone would bind the target
      // to a connection this adoption is about to abandon, and the release
      // by a throwaway attach cannot reach a target that is no longer
      // pending.
      const step = <T>(operation: Promise<T>): Promise<T> => wait(Promise.race([operation, attachFailure]));
      await step(this.sendExceptionBreakpoints(deps, client, childSessionId));
      await step(this.sendBreakpoints(deps, client, childSessionId, args.breakpoints ?? []));
      await step(this.sendFunctionBreakpoints(client, childSessionId, args.functionBreakpoints ?? []));
      // The race above is not a gate: a step that had already settled wins
      // over a failure that arrived with it. This check is the gate.
      const failedBeforeConfigurationDone = attachFailed as { error: unknown } | undefined;
      if (failedBeforeConfigurationDone) {
        throw failedBeforeConfigurationDone.error;
      }
      configurationDoneSent = true;
      connection.releaseUnbound = undefined;
      await step(deps.connectionManager.sendConfigurationDone(client));
      // Here and not after the attach (issue #1212): the adapter answers
      // `requestCDPProxy` from this moment on, and lets the child run about
      // 20 ms later, right before it answers the attach. Asked now, the
      // logpoint binding is in the child before its first statement. Not
      // awaited: the child is adopted either way, and the socket's replay
      // covers a pause that comes before it is open.
      this.startServices(deps, connection, args.breakpoints ?? []);
      await wait(attach);

      connection.cancelAdoption = undefined;
      this.answer(held, true);
      logger.info(`[ChildConnections] Child ${held.report.targetId} adopted as session ${childSessionId}`);
      return { sessionId: childSessionId, capabilities };
    } catch (error) {
      clearTimeout(initializedTimer);
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[ChildConnections] Adoption of child ${held.report.targetId} as session ${childSessionId} failed: ${message}`);
      const ending = client?.ending?.wire().ending;
      if (ending) onFailure?.(ending);
      const closing = connection?.end.pending;
      if (connection) connection.cancelAdoption = undefined;

      // Once configurationDone went out js-debug can have bound this
      // target. Choose the owner synchronously and publish the report
      // outcome before the adoption rejection reaches the server.
      if (connection && configurationDoneSent && this.lever() === 'throwaway-attach') {
        if (closing) {
          this.recordReleaseOutcome(args.reportId, closing.then(() => 'closed' as const));
        } else {
          void this.letGoOnItsConnection(connection, held, message, args.reportId);
        }
      } else {
        // The reverse reply belongs to held.client even during close.
        // A throwaway release is evidence about the report only.
        const release = unboundRelease
          ? unboundRelease.then((result) => result.outcome)
          : this.giveUp(held, `adoption failed: ${message}`);
        this.recordReleaseOutcome(args.reportId, closing ? release.then(() => 'closed' as const) : release);
        if (connection && !closing) {
          const failed = connection;
          await failed.end.run(() => this.endConnection(failed));
        }
      }
      throw error;
    } finally {
      clearTimeout(initializedTimer);
      if (onInitialized) {
        client?.off('initialized', onInitialized);
      }
    }
  }

  close(sessionId: string, options: { terminateDebuggee: boolean; reap?: boolean }): Promise<ChildCloseResult> {
    const connection = this.clients.get(sessionId);
    if (!connection) return Promise.resolve({ closed: false });
    if (connection.end.pending) return connection.end.pending;
    if (options.reap && !connection.terminatedSeen) return Promise.resolve({ closed: false });
    return connection.end.run(() => this.endConnection(connection, options.reap ? undefined : options.terminateDebuggee));
  }

  private async endConnection(connection: ChildConnection, terminate?: boolean): Promise<ChildCloseResult> {
    const { sessionId, client } = connection;
    // A grandchild can be reported just as this child is closed. Release it
    // while its reporting socket still exists; its safety timer cannot
    // answer the reverse request after that socket has been destroyed.
    for (const [reportId, held] of this.held) {
      if (held.connectionSessionId === sessionId) {
        this.release(reportId, 'reporting child session closed');
      }
    }
    if (connection.settling) {
      this.options.logger.warn(`[ChildConnections] Child session ${sessionId}: abandoning outstanding CDP settle on explicit close`);
    }
    connection.closed = true;
    // The close's delivery boundary (issue #1541): this connection's CDP wait
    // ends now, and its outstanding sends stop waiting for its descendants
    // (whose own waits are left alone). They are joined below, before the
    // answer.
    connection.cut();
    this.ends.exempt(sessionId);
    let disconnect: ChildCloseResult['disconnect'];
    // Whatever throws on the way, the connection leaves the map and its lane
    // is let go: a lane left exempted would exempt the next work on that key.
    try {
      const releaseUnbound = connection.releaseUnbound;
      connection.releaseUnbound = undefined;
      connection.cancelAdoption?.('child session closed during adoption');
      this.closeServices(connection);
      // Only detach closes (`terminate === false`) take the unbound throwaway
      // path; `terminate === true` stays on the existing path (issue #1543).
      if (terminate === false && releaseUnbound) {
        try {
          client.shutdown('child session closed during adoption');
        } catch {
          // best effort
        }
        const releasing = releaseUnbound();
        disconnect = (await releasing).disconnect;
      } else if (terminate !== undefined) {
        try {
          const result = await this.options.adoption?.connectionManager.disconnect(client, terminate);
          const failure = result?.answered ? undefined : result?.failure ?? result?.error;
          disconnect = disconnectResult(client, terminate, true, result?.response, failure, true).disconnect;
        } catch (error) {
          connection.disconnectFailed = true;
          this.options.logger.warn(`[ChildConnections] Disconnecting child session ${sessionId} failed: ${String(error)}`);
          if (connection.releasingReport) this.options.logger.error(`[ChildConnections] Failed to release child: ${String(error)}`);
          disconnect = disconnectResult(client, terminate, true, undefined, error, true).disconnect;
        }
      }
      // Everything this connection accepted, events that came during the
      // disconnect included, leaves before the close answers.
      await this.ends.idle(sessionId);
    } finally {
      try {
        client.shutdown('child session closed');
      } catch {
        // best effort
      }
      if (this.clients.get(sessionId) === connection) this.clients.delete(sessionId);
      this.ends.forget(sessionId);
      this.emitEmptyIfSo();
    }
    return { closed: true, disconnect, ...client.ending?.wire() };
  }

  /** Close every adopted connection without ending the children (the worker is going down). */
  async closeAll(reason: string): Promise<void> {
    this.closing = true;
    await this.releaseAllHeld(reason);
    this.options.logger.info(`[ChildConnections] Closing ${this.clients.size} child connection(s): ${reason}`);
    for (const sessionId of Array.from(this.clients.keys())) {
      await this.close(sessionId, { terminateDebuggee: false });
    }
    await this.releaseAllHeld(reason);
    this.releaseOutcomes.clear();
  }

  // ----- internals -----

  private hold(
    client: IDapClient,
    connectionSessionId: string,
    ancestors: readonly string[],
    request: DebugProtocol.Request,
    report: ChildReport
  ): void {
    const throwaway = this.lever() === 'throwaway-attach';
    if (this.closing && !throwaway) {
      client.respondToReverseRequest?.(request, {}, false, 'worker shutdown');
      return;
    }
    const reportId = randomUUID();
    const timer = setTimeout(() => {
      this.release(reportId, `no answer from the server within ${this.releaseTimeoutMs} ms`);
    }, this.releaseTimeoutMs);
    timer.unref?.();
    this.held.set(reportId, { request, report, client, connectionSessionId, ancestors, timer });
    if (throwaway) {
      // The answer decides nothing for this adapter (a pending target is
      // resolved only by a connection attaching with its id), so answer
      // once, now, and never again for this request.
      client.respondToReverseRequest?.(request, {}, true, undefined);
    }
    if (this.closing) {
      this.release(reportId, 'worker shutdown');
      return;
    }
    this.options.logger.info(
      `[ChildConnections] Holding child ${report.targetId} (${report.name}) reported on session ${connectionSessionId} as ${reportId}`
    );
    const message: StatusMessage = {
      type: 'status',
      status: 'child_reported',
      sessionId: connectionSessionId,
      reportId,
      targetId: report.targetId,
      name: report.name,
      configuration: report.configuration
    };
    this.options.messageSender.send(message);
  }

  private lever(): ChildAdoptionContract['releaseLever'] {
    return this.options.adoption?.policy.childAdoption?.releaseLever ?? 'reject-request';
  }

  /** Answer a held request the adapter is still waiting on; a throwaway-lever report was answered when held. */
  private answer(held: HeldReport, success: boolean, message?: string): void {
    if (this.lever() === 'throwaway-attach') {
      return;
    }
    held.client.respondToReverseRequest?.(held.request, {}, success, message);
  }

  private recordReleaseOutcome(reportId: string, outcome: Promise<ChildReleaseOutcome>): Promise<ChildReleaseOutcome> {
    if (!this.releaseOutcomes.has(reportId) && this.releaseOutcomes.size >= MAX_RECORDED_RELEASE_OUTCOMES) {
      const oldest = this.releaseOutcomes.keys().next().value;
      if (oldest !== undefined) {
        this.releaseOutcomes.delete(oldest);
      }
    }
    this.releaseOutcomes.set(reportId, outcome);
    return outcome;
  }

  /** Let a taken report's child run undebugged, by the policy's lever: refuse the request, or attach and detach. */
  private giveUp(held: HeldReport, reason: string, reportId?: string): Promise<ChildReleaseOutcome> {
    if (this.lever() === 'throwaway-attach') {
      return this.giveUpThrowaway(held, reason, reportId).then((result) => result.outcome);
    }
    let outcomePromise: Promise<ChildReleaseOutcome>;
    try {
      const responder = held.client.respondToReverseRequest;
      if (typeof responder !== 'function') {
        outcomePromise = Promise.resolve('unconfirmed');
      } else {
        const sent = responder.call(held.client, held.request, {}, false, reason);
        outcomePromise = Promise.resolve(sent === false ? 'unconfirmed' : 'confirmed');
      }
    } catch {
      outcomePromise = Promise.resolve('unconfirmed');
    }
    return reportId !== undefined ? this.recordReleaseOutcome(reportId, outcomePromise) : outcomePromise;
  }

  private giveUpThrowaway(
    held: HeldReport,
    reason: string,
    reportId?: string
  ): Promise<{ outcome: ChildReleaseOutcome; disconnect: DisconnectAct }> {
    const resultPromise = this.releaseByThrowawayWithResult(held, reason)
      .then(({ released, disconnect }) => ({
        outcome: (released ? 'confirmed' : 'unconfirmed') as ChildReleaseOutcome,
        disconnect
      }))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.options.logger.error(`[ChildConnections] Failed to release child ${held.report.targetId}: ${message}`);
        return {
          outcome: 'unconfirmed' as ChildReleaseOutcome,
          disconnect: {
            kind: 'detach' as const,
            connection: 'child' as const,
            written: false,
            outcome: 'not-sent' as const,
            message: message.slice(0, 200)
          }
        };
      });
    const releasing = resultPromise
      .then(() => undefined)
      .finally(() => {
        this.releases.delete(releasing);
        this.emitEmptyIfSo();
      });
    this.releases.add(releasing);
    if (reportId !== undefined) {
      this.recordReleaseOutcome(reportId, resultPromise.then((result) => result.outcome));
    }
    return resultPromise;
  }

  /**
   * A step the child's proxy stepper serves now, or null when it goes to the
   * adapter as it is (issue #1130).
   */
  stepRequest(sessionId: string, command: string, args?: unknown, onWrite?: () => void): Promise<DebugProtocol.Response> | null {
    const stepper = this.clients.get(sessionId)?.services?.stepper;
    return stepper?.handles(command, args) ? stepper.request(command, args, onWrite) : null;
  }

  /**
   * Any other request for the child: one that resumes or ends it ends a
   * step still in flight, and breakpoints on their way to it are looked at
   * for a logpoint (issue #1212: a child that holds one is told when its
   * logpoints cannot be delivered).
   */
  async beforeRequest(sessionId: string, command: string, args?: unknown): Promise<void> {
    const services = this.clients.get(sessionId)?.services;
    if (command === 'setBreakpoints') {
      services?.noteBreakpoints((args as { breakpoints?: unknown[] } | undefined)?.breakpoints);
    }
    await services?.stepper?.beforeRequest(command);
  }

  /**
   * The answer to a `setFunctionBreakpoints` for a child whose adapter has no
   * such request, or null when the request goes to the adapter as it is
   * (issue #1219). An adapter that arms function breakpoints through the CDP
   * bridge (js-debug, issue #295) arms them in the session's own program
   * only: nothing syncs them onto a child's bridge (issue #1226), and the
   * adapter sends nothing back for a request it does not know, so a caller
   * would wait out its deadline. Each one is answered as it is: not armed,
   * with the reason.
   */
  unarmedFunctionBreakpoints(
    sessionId: string,
    command: string,
    args?: unknown
  ): DebugProtocol.SetFunctionBreakpointsResponse | null {
    if (command !== 'setFunctionBreakpoints' || !this.clients.has(sessionId) || !this.functionBreakpointsNeedTheBridge()) {
      return null;
    }
    const asked = (args as { breakpoints?: unknown[] } | undefined)?.breakpoints ?? [];
    return {
      seq: 0,
      type: 'response',
      request_seq: 0,
      command,
      success: true,
      body: {
        breakpoints: asked.map(() => ({ verified: false, message: ErrorMessages.functionBreakpointsNotArmedInChildSession() }))
      }
    };
  }

  /** Whether this adapter's function breakpoints exist only where the CDP bridge is: the session's own program. */
  private functionBreakpointsNeedTheBridge(): boolean {
    return this.options.adoption?.policy.functionBreakpointsVia === 'cdp';
  }

  /**
   * Let go of a child whose adoption failed after configurationDone went
   * out: a disconnect on the connection the target is bound to by then, with
   * the process kept. When the adapter does not acknowledge it (the socket
   * is gone, or the target is not bound to this connection yet and is
   * still pending), the throwaway attach runs as it would have before, so
   * this path releases whatever the old one could. Counted with the
   * releases, so the worker does not stop the adapter underneath it.
   */
  private letGoOnItsConnection(
    connection: ChildConnection,
    held: HeldReport,
    reason: string,
    reportId?: string
  ): Promise<ChildReleaseOutcome> {
    const { logger } = this.options;
    const child = `${held.report.targetId} (${held.report.name})`;
    connection.releasingReport = true;
    const outcomePromise = connection.end.run(() => this.endConnection(connection, false))
      .then(async ({ disconnect: outcome }): Promise<ChildReleaseOutcome> => {
        if (connection.disconnectFailed) return 'unconfirmed';
        if (outcome?.outcome !== 'answered' && outcome?.by !== 'terminated') {
          logger.warn(
            `[ChildConnections] Child ${child}: the adapter did not acknowledge the disconnect after a failed adoption (${outcome?.message ?? 'no answer'}); trying the throwaway attach in case the target is still pending`
          );
          const released = await this.releaseByThrowaway(held, `adoption failed: ${reason}`);
          return released ? 'confirmed' : 'unconfirmed';
        }
        logger.warn(
          `[ChildConnections] Child ${child} let go on its own connection (adoption failed: ${reason}) — breakpoints will not bind in that process`
        );
        return 'confirmed';
      })
      .catch((error: unknown): ChildReleaseOutcome => {
        logger.error(`[ChildConnections] Failed to release child ${child}: ${error instanceof Error ? error.message : String(error)}`);
        return 'unconfirmed';
      });
    const releasing = outcomePromise
      .then(() => undefined)
      .finally(() => {
        this.releases.delete(releasing);
        this.emitEmptyIfSo();
      });
    this.releases.add(releasing);
    return reportId !== undefined ? this.recordReleaseOutcome(reportId, outcomePromise) : outcomePromise;
  }

  /**
   * The child's own CDP socket and what the proxy runs on it, for an adapter
   * that hands one out per target (js-debug): the proxy's stepper when the
   * adapter's is kept off (issue #1130), and the channel the child's
   * logpoints are delivered on (issue #1212). One composition, the same the
   * program's own target has. Not fatal: without the socket the child's
   * steps are the engine's plain ones, and the session is told its
   * logpoints are not delivered.
   *
   * A logpoint's line leaves here under the child's session id: it is this
   * process that hit it. Function breakpoints stay unarmed in a child (issue
   * #1219): nothing syncs them onto this socket.
   */
  private startServices(deps: ChildAdoptionDeps, connection: ChildConnection, adopted: readonly unknown[]): void {
    const stepper = deps.policy.getDapClientBehavior().stepsThroughSkippedCode === true;
    const bridge = deps.policy.functionBreakpointsVia === 'cdp';
    if (!stepper && !bridge) {
      return;
    }
    const { client, sessionId } = connection;
    const { logger, cdpClientFactory } = this.options;
    const services = new JsTargetServices({
      stepper,
      bridge,
      sendRequest: (command, args, timeoutMs) => client.sendRequest(command, args, timeoutMs),
      deliverStep: (event) => this.sendEvent(sessionId, event.event, event.body, connection),
      ...(cdpClientFactory ? { cdpClientFactory } : {})
    });
    // The session's choice is the root's: its start request's `smartStep`, a
    // launch's or an attach's. The launch configuration is the fallback for a
    // root that cannot say.
    services.stepper?.setEnabled(
      deps.stepsThroughSkippedCode?.() ?? (deps.launchConfig as { smartStep?: unknown } | undefined)?.smartStep === true
    );
    // Sent as they arrive, never behind the connection's end batch: these
    // lines are what a child's end waits for.
    services.bridge?.on('outputEvent', (event: DebugProtocol.Event) => {
      this.sendEvent(sessionId, 'output', event.body);
    });
    connection.services = services;
    // The breakpoints this child was adopted with went out before the
    // socket existed: say now whether a logpoint was among them.
    services.noteBreakpoints(adopted);
    void services
      .attach({ sendRequest: (command, args, timeoutMs) => client.sendRequest(command, args, timeoutMs) })
      .then(() => {
        logger.info(`[ChildConnections] Child session ${sessionId}: its CDP socket was asked for (stepper ${stepper ? 'on' : 'off'}, logpoint channel ${bridge ? 'on' : 'off'})`);
      });
  }

  private closeServices(connection: ChildConnection): void {
    connection.services?.detach();
  }

  /** The policy for a connection opened here: never an in-session adopter (issue #1082). */
  private policyForConnections(deps: ChildAdoptionDeps): AdapterPolicy {
    this.connectionPolicy ??= createChildSafePolicy(deps.policy);
    return this.connectionPolicy;
  }

  /**
   * The throwaway release (issues #501, #1082): a fresh connection attaches
   * to the target so the adapter resumes it, then detaches with the target
   * kept. A process the released child reports in that window is held like
   * any other, stamped with the session the released child was reported on.
   */
  private async releaseByThrowaway(held: HeldReport, reason: string): Promise<boolean> {
    return (await this.releaseByThrowawayWithResult(held, reason)).released;
  }

  private async releaseByThrowawayWithResult(
    held: HeldReport,
    reason: string
  ): Promise<{ released: boolean; disconnect: DisconnectAct }> {
    const deps = this.options.adoption;
    const contract = deps?.policy.childAdoption;
    const { logger } = this.options;
    if (!deps || !contract) {
      logger.warn(`[ChildConnections] Child ${held.report.targetId} (${held.report.name}) cannot be released: this worker opens no connections; it stays parked`);
      return {
        released: false,
        disconnect: {
          kind: 'detach',
          connection: 'child',
          written: false,
          outcome: 'not-sent',
          message: 'this worker opens no connections'
        }
      };
    }
    const label = held.report.targetId.slice(0, 8);
    const attachArguments = contract.buildChildAttachArguments(held.report, deps.launchConfig as Readonly<Record<string, unknown>> | undefined);
    const client = deps.dapClientFactory.create(deps.host, deps.port, this.policyForConnections(deps), { traceLabel: `release:${label}` });
    // What is reported here is the released report's sibling, stamped with
    // the same reporting session and lineage (issue #1541).
    this.attach(client, held.connectionSessionId, held.ancestors.slice(1));
    const outcome = await releaseByThrowawayAttachWithOutcome({
      client,
      policy: deps.policy,
      attachArguments,
      label,
      logger
    });
    if (outcome.released) {
      logger.warn(
        `[ChildConnections] Child ${held.report.targetId} (${held.report.name}) released to run UNDEBUGGED (${reason}) — breakpoints will not bind in that process`
      );
    }
    const response = outcome.disconnect.status === 'answered' ? outcome.disconnect.response : undefined;
    const failure = outcome.disconnect.status === 'answered' ? undefined : outcome.disconnect.error;
    const { disconnect } = disconnectResult(client, false, true, response, failure, true);
    return { released: outcome.released, disconnect };
  }

  private takeHeld(reportId: string): HeldReport | undefined {
    const held = this.held.get(reportId);
    if (!held) {
      return undefined;
    }
    this.held.delete(reportId);
    clearTimeout(held.timer);
    return held;
  }

  private wireChildEvents(connection: ChildConnection): void {
    const { client, sessionId } = connection;
    // A send that throws must not take the sends after it along: the last one
    // removes the connection, and a root's worker waits for that.
    const attempt = (send: () => void): void => {
      try {
        send();
      } catch (error) {
        this.options.logger.warn(
          `[ChildConnections] Child session ${sessionId}: a message held behind its end failed to send: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    };
    // Before the connection's first end its events go out as they come: a
    // live session waits for nothing, a descendant's held end included. From
    // its first end on, everything it sends keeps its place behind that end,
    // in the tree's end order (issue #1541): its own lane, nobody else's.
    const inOrder = (send: () => void): void => {
      // Before the first end the lane is empty and an `immediate` follow-up
      // would run in this turn anyway, so the order is the same either way
      // (mutation j1). This branch keeps a live session's sends out of the
      // scheduler on purpose: a send that throws surfaces as it always did,
      // not as "held behind its end", which it is not.
      if (!connection.terminatedSeen) {
        send();
        return;
      }
      this.ends.enqueue({
        key: sessionId, ancestors: connection.ancestors, work: 'follow', immediate: true,
        release: () => attempt(send)
      });
    };
    for (const event of FORWARDED_CHILD_EVENTS) {
      client.on(event, (body: unknown) => {
        // A step's own pauses and resumes are the stepper's (issue #1130): of
        // their `stopped` events it reports one itself.
        if ((event === 'stopped' || event === 'continued') &&
            connection.services?.stepper?.withholds({ seq: 0, type: 'event', event, body } as DebugProtocol.Event)) {
          return;
        }
        inOrder(() => this.sendEvent(sessionId, event, body, connection));
      });
    }
    // The connection's end is one batch: the `terminated` and an `exited`
    // hoisted ahead of it, each send owned by the batch alone. It waits for
    // the connection's one CDP round trip (issue #1212: the bridge's output
    // bypasses it, so the last logpoint lines reach the parent first) and for
    // the end work of this session's descendants accepted before it (issue
    // #1541). An `exited` read while the batch is open joins it (hoisted, as
    // before); a further `terminated` gets a batch of its own, so it keeps its
    // place after whatever of the session was read before it (the parent
    // applies only the first). An event read after the batch was released
    // gets a batch of its own too.
    const release = (batch: TerminalBatch): void => {
      batch.released = true;
      const exit = batch.exit;
      if (exit) attempt(() => this.sendEvent(sessionId, 'exited', exit.body, connection));
      for (const body of batch.terminated) {
        attempt(() => this.sendEvent(sessionId, 'terminated', body, connection));
      }
    };
    for (const event of ['terminated', 'exited'] as const) {
      client.on(event, (body: unknown) => {
        connection.services?.stepper?.detachCdp();
        connection.terminatedSeen = true;
        const open = connection.batch && !connection.batch.released ? connection.batch : undefined;
        if (open && event === 'exited') {
          open.exit ??= { body };
          return;
        }
        const batch: TerminalBatch = {
          released: false,
          ...(event === 'exited' ? { exit: { body } } : {}),
          terminated: event === 'terminated' ? [body] : []
        };
        // The first open batch is the one a later `exited` joins.
        if (!open) connection.batch = batch;
        const services = connection.services;
        const settle = !connection.settleAsked && services?.bridge && !connection.closed ? services : undefined;
        if (settle) connection.settleAsked = true;
        this.ends.enqueue({
          key: sessionId,
          ancestors: connection.ancestors,
          work: 'end',
          immediate: true,
          ...(settle
            ? {
                ready: () => {
                  connection.settling = true;
                  return Promise.race([settle.settle(), connection.cutSignal]).finally(() => {
                    connection.settling = false;
                  });
                }
              }
            : {}),
          release: () => release(batch),
          onError: (error) => {
            this.options.logger.warn(
              `[ChildConnections] Child session ${sessionId}: its end failed to send: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        });
      });
    }
    client.on('transportLost', () => {
      if (!connection.closed && !connection.terminatedSeen) this.onConnectionClosed(connection);
    });
    client.on('error', (error: unknown) => {
      if (this.clients.get(sessionId) !== connection) return;
      const message: ErrorMessage = {
        type: 'error',
        ...client.ending?.wire(),
        sessionId,
        message: error instanceof Error ? error.message : String(error)
      };
      // After the connection's end, behind it (issue #1541): an error report
      // that overtook the held end would end the session before its last lines.
      inOrder(() => this.options.messageSender.send(message));
    });
    // Behind a held end too: closing takes the CDP socket with it, and the
    // connection counts as live until its end has been reported. A socket
    // that closes before any end is a loss and is reported as it comes.
    client.on('close', () => inOrder(() => this.onConnectionClosed(connection)));
  }

  private onConnectionClosed(connection: ChildConnection): void {
    if (connection.end.pending || this.clients.get(connection.sessionId) !== connection) {
      // Closed by this worker already (close()/closeAll()), reported then.
      return;
    }
    this.clients.delete(connection.sessionId);
    this.closeServices(connection);
    connection.cancelAdoption?.('child connection closed during adoption');
    const message: StatusMessage = {
      type: 'status',
      status: 'dap_connection_closed',
      sessionId: connection.sessionId,
      ...connection.client.ending?.wire(),
      expected: connection.terminatedSeen || connection.closed
    };
    this.options.messageSender.send(message);
    // A cancelled adoption registers its fallback release in its catch.
    // Let that path announce emptiness, after it owns the replacement socket.
    if (!connection.cancelAdoption) {
      this.emitEmptyIfSo();
    }
  }

  private emitEmptyIfSo(): void {
    if (this.liveCount() === 0) {
      this.emit('empty');
    }
  }

  stopSequence(sessionId: string): number {
    return this.clients.get(sessionId)?.stopSeq ?? 0;
  }

  private sendEvent(sessionId: string, event: string, body: unknown, connection = this.clients.get(sessionId)): void {
    const message: DapEventMessage = { type: 'dapEvent', sessionId, event, body };
    if (event === 'terminated' || event === 'exited') Object.assign(message, connection?.client.ending?.wire(event, body));
    if (event === 'stopped' && connection) message.stopSeq = ++connection.stopSeq;
    this.options.messageSender.send(message);
  }

  private async sendExceptionBreakpoints(deps: ChildAdoptionDeps, client: IDapClient, sessionId: string): Promise<void> {
    const mode = deps.breakOnExceptions;
    if (!mode || mode === 'none') {
      return;
    }
    const filters = resolveExceptionFilters(deps.policy, mode, deps.launchConfig);
    if (filters.length === 0) {
      return;
    }
    try {
      await deps.connectionManager.setExceptionBreakpoints(client, filters);
    } catch (error) {
      this.options.logger.warn(
        `[ChildConnections] setExceptionBreakpoints on child session ${sessionId} failed (continuing without): ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /** The parent's breakpoints, per file, echoed as the launch echoes its own (issue #439). */
  private async sendBreakpoints(
    deps: ChildAdoptionDeps,
    client: IDapClient,
    sessionId: string,
    breakpoints: NonNullable<ChildAdoptArgs['breakpoints']>
  ): Promise<void> {
    // Group by the form every route sends a breakpoint's file under (issue
    // #1147) and, when the policy folds spellings (js-debug on Windows, issue
    // #1619), by its engine file key of that wire form so two spellings share
    // one request under the first spelling seen. Parent sends, the in-session
    // child mirror and adopted forks may pick different spellings of a folded
    // group; that is safe because every member of a folded group is a case or
    // slash variant of one drive-rooted Windows path.
    const grouped = groupBreakpointsByFile(breakpoints, deps.policy, dapSourcePath);
    const syncResults: BreakpointSyncResult[] = [];
    for (const { file, breakpoints: group } of grouped) {
      // No child-adopting adapter declares `oneSourceBreakpointPerLine` today
      // (only Python and JavaScript adopt children); kept here for defensive
      // consistency with the controller and launch worker (issue #1593).
      const { toSend, heldBack } = partitionUniqueLineBatch(group, deps.policy);
      const response = await deps.connectionManager.setBreakpoints(client, file, toSend, deps.policy);
      const answered = response.body?.breakpoints ?? [];
      toSend.forEach((breakpoint, i) => {
        syncResults.push({
          ...(breakpoint.id !== undefined ? { id: breakpoint.id } : {}),
          file: breakpoint.file,
          line: breakpoint.line,
          verified: answered[i]?.verified === true,
          ...(typeof answered[i]?.id === 'number' ? { adapterId: answered[i].id } : {}),
          ...(typeof answered[i]?.line === 'number' ? { boundLine: answered[i].line } : {}),
          ...(answered[i]?.message !== undefined ? { message: answered[i].message } : {})
        });
      });
      for (const conflict of heldBack) {
        syncResults.push({
          ...(conflict.entry.id !== undefined ? { id: conflict.entry.id } : {}),
          file: conflict.entry.file,
          line: conflict.line,
          verified: false,
          message: ErrorMessages.heldBackDuplicateBreakpointOnLine(
            conflict.entry.file,
            conflict.line,
            conflict.existing.id
          )
        });
      }
    }
    if (syncResults.length > 0) {
      const message: StatusMessage = { type: 'status', status: 'breakpoints_synced', sessionId, breakpoints: syncResults };
      this.options.messageSender.send(message);
    }
  }

  private async sendFunctionBreakpoints(
    client: IDapClient,
    sessionId: string,
    functionBreakpoints: NonNullable<ChildAdoptArgs['functionBreakpoints']>
  ): Promise<void> {
    if (functionBreakpoints.length === 0) {
      return;
    }
    if (this.functionBreakpointsNeedTheBridge()) {
      // Nothing to send (issue #1219): the adapter has no such request and
      // would leave it unanswered. The parent's copies are reported as
      // they are in this child: not armed.
      const message: StatusMessage = {
        type: 'status',
        status: 'function_breakpoints_synced',
        sessionId,
        functionBreakpoints: functionBreakpoints.map((bp) => ({
          name: bp.name,
          verified: false,
          message: ErrorMessages.functionBreakpointsNotArmedInChildSession()
        }))
      };
      this.options.messageSender.send(message);
      return;
    }
    try {
      const response = await client.sendRequest<DebugProtocol.SetFunctionBreakpointsResponse>('setFunctionBreakpoints', {
        breakpoints: functionBreakpoints.map((bp) => ({
          name: bp.name,
          ...(bp.condition !== undefined ? { condition: bp.condition } : {})
        }))
      });
      const results = response.body?.breakpoints ?? [];
      const message: StatusMessage = {
        type: 'status',
        status: 'function_breakpoints_synced',
        sessionId,
        functionBreakpoints: functionBreakpoints.map((bp, i) => ({
          name: bp.name,
          verified: results[i]?.verified === true,
          ...(typeof results[i]?.id === 'number' ? { id: results[i].id } : {}),
          ...(typeof results[i]?.line === 'number' ? { line: results[i].line } : {}),
          ...(results[i]?.source?.path ? { source: results[i].source.path } : {}),
          ...(results[i]?.message !== undefined ? { message: results[i].message } : {})
        }))
      };
      this.options.messageSender.send(message);
    } catch (error) {
      this.options.logger.warn(
        `[ChildConnections] setFunctionBreakpoints on child session ${sessionId} failed (continuing without): ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
