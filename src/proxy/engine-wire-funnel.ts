/**
 * The single DAP-write funnel between mcp-debugger and a debug engine: every
 * request a connection writes passes `EngineWireFunnel.send` at the
 * `IDapClient.sendRequest` boundary (`MinimalDapClient.sendRequest`, plus
 * `attachEngineWireFunnel` for injected mock `IDapClient` doubles in unit
 * tests). It is where the server refuses on an engine's behalf, and only what
 * the active policy proves the resolved engine aborts on under the run's real
 * configuration.
 *
 * Breakpoints (issue #1358): every `setBreakpoints` and `setFunctionBreakpoints`
 * — pre-launch / pre-attach initial sets (`DapProxyWorker.handleInitializedEvent`,
 * `DapProxyWorker.sendInitialFunctionBreakpoints`), live mutations and
 * mid-launch / post-launch / post-attach / hot-restart re-syncs
 * (`BreakpointController.sendFile`, `BreakpointController.sendFunctions`),
 * `restart_debugging` replays, in-session child mirroring (`ChildSessionManager`),
 * and multi-process adopted child connections (`ChildConnections`). When the
 * policy's `logpoints.withholdFromWire` proves an entry would abort or wedge
 * the engine, that entry is stripped before anything is written and spliced
 * back into the response at its original index as `{ verified: false, message }`.
 *
 * Expressions (issue #1487): every `evaluate` — the `evaluate_expression` tool,
 * the JS pause wake, an IDE on the `expose_session` mirror (any context) — and
 * every `dataBreakpointInfo`. When the policy's `logpoints.withholdExpressionFromWire`
 * proves the engine's expression preparer aborts on the request, nothing is
 * written and the request fails with a `DapResponseError` carrying the reason:
 * the caller sees a failed response, and the session is left as it was.
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { AdapterPolicy, EngineExpressionRequest, LogpointGateContext } from '@debugmcp/shared';
import type { IDapClient } from './dap-proxy-interfaces.js';
import { DapResponseError } from './dap-response-error.js';
import { createLogger } from '../utils/logger.js';

const defaultLogger = createLogger('engine-wire-funnel', { redirectable: true });

export interface EngineWireFunnelOptions {
  /** Where the funnel reports a guard that threw (once per funnel); the module logger by default. */
  readonly logGuardFailure?: (message: string) => void;
}

/** The policy members the funnel enforces. */
export type EngineWirePolicy = Pick<AdapterPolicy, 'logpoints'>;

export interface WireFunnelAwareClient {
  setBreakpointGate?(getGate: () => LogpointGateContext): void;
}

export class EngineWireFunnel {
  private policy: EngineWirePolicy | undefined;
  private getGate: () => LogpointGateContext;
  private observedRunConfig: Readonly<Record<string, unknown>> | undefined;
  /** `_adapterSettings` requests answered on this connection, on top of the start request's (issue #1487). */
  private observedAdapterSettings: Readonly<Record<string, unknown>> | undefined;
  private readonly armedFiles = new Set<string>();
  private armedFunctions = false;
  private syntheticSeq = -1;
  private guardFailureLogged = false;
  private readonly logGuardFailure: (message: string) => void;

  constructor(
    policy?: EngineWirePolicy,
    getGate: () => LogpointGateContext = () => ({}),
    options: EngineWireFunnelOptions = {}
  ) {
    this.policy = policy;
    this.getGate = getGate;
    this.logGuardFailure = options.logGuardFailure ?? ((message) => defaultLogger.error(message));
  }

  /**
   * Run a policy's decision. A guard that throws decides nothing: the entry or
   * request is sent as written (fail open), the failure is logged once per
   * funnel, and the caller's request neither fails nor takes the worker down
   * (issue #1487 follow-up). The guard exists to keep the engine up; an error
   * of its own must not do what the engine's abort would.
   */
  private decide(what: string, decision: () => string | undefined): string | undefined {
    try {
      return decision();
    } catch (error) {
      if (!this.guardFailureLogged) {
        this.guardFailureLogged = true;
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        this.logGuardFailure(`[EngineWireFunnel] the ${what} guard threw (${detail.slice(0, 200)}); sent as written`);
      }
      return undefined;
    }
  }

  setPolicy(policy: EngineWirePolicy | undefined): void {
    this.policy = policy;
  }

  setGate(getGate: () => LogpointGateContext): void {
    this.getGate = getGate;
  }

  observeStartConfig(args: unknown, command?: 'launch' | 'attach'): void {
    if (args !== null && typeof args === 'object') {
      // The wire command says launch or attach whatever the arguments carry
      // (CodeLLDB reads `noDebug` only on a launch, issue #1487).
      this.observedRunConfig = { ...(args as Record<string, unknown>), ...(command ? { request: command } : {}) };
    }
  }

  currentGateSnapshot(): LogpointGateContext {
    return this.currentGate();
  }

  private currentGate(): LogpointGateContext {
    const gate = this.getGate();
    const runConfig = gate.runConfig ?? this.observedRunConfig;
    if (this.observedAdapterSettings === undefined) {
      return { backendVersion: gate.backendVersion, runConfig };
    }
    const started = runConfig?._adapterSettings;
    return {
      backendVersion: gate.backendVersion,
      runConfig: {
        ...(runConfig ?? {}),
        _adapterSettings: {
          ...(started !== null && typeof started === 'object' ? (started as Record<string, unknown>) : {}),
          ...this.observedAdapterSettings
        }
      }
    };
  }

  async send<T extends DebugProtocol.Response = DebugProtocol.Response>(
    command: string,
    args: unknown,
    rawSend: (filteredCommand: string, filteredArgs: unknown) => Promise<T>
  ): Promise<T> {
    if (command === 'launch' || command === 'attach') {
      this.observeStartConfig(args, command);
      return rawSend(command, args);
    }

    if (command === 'evaluate' || command === 'dataBreakpointInfo') {
      const refuse = this.policy?.logpoints?.withholdExpressionFromWire;
      if (refuse && args !== null && typeof args === 'object') {
        const reason = this.decide(command, () => refuse({ command, args } as EngineExpressionRequest, this.currentGate()));
        if (reason !== undefined) {
          throw new DapResponseError({
            type: 'response',
            seq: this.syntheticSeq--,
            request_seq: 0,
            success: false,
            command,
            message: reason
          });
        }
      }
      return rawSend(command, args);
    }

    if (command === '_adapterSettings') {
      const response = await rawSend(command, args);
      if (args !== null && typeof args === 'object') {
        this.observedAdapterSettings = { ...(this.observedAdapterSettings ?? {}), ...(args as Record<string, unknown>) };
      }
      return response;
    }

    if (command !== 'setBreakpoints' && command !== 'setFunctionBreakpoints') {
      return rawSend(command, args);
    }

    const withhold = this.policy?.logpoints?.withholdFromWire;
    if (!withhold || args === null || typeof args !== 'object') {
      return rawSend(command, args);
    }

    if (command === 'setBreakpoints') {
      return this.filterSetBreakpoints<T>(
        args as DebugProtocol.SetBreakpointsArguments & Record<string, unknown>,
        withhold,
        rawSend
      );
    }

    return this.filterSetFunctionBreakpoints<T>(
      args as DebugProtocol.SetFunctionBreakpointsArguments & Record<string, unknown>,
      withhold,
      rawSend
    );
  }

  private async filterSetBreakpoints<T extends DebugProtocol.Response>(
    bpArgs: DebugProtocol.SetBreakpointsArguments & Record<string, unknown>,
    withhold: NonNullable<NonNullable<AdapterPolicy['logpoints']>['withholdFromWire']>,
    rawSend: (filteredCommand: string, filteredArgs: unknown) => Promise<T>
  ): Promise<T> {
    const requested = bpArgs.breakpoints;
    if (!Array.isArray(requested)) {
      return rawSend('setBreakpoints', bpArgs);
    }

    const fileKey = String(bpArgs.source?.path ?? bpArgs.source?.sourceReference ?? '');
    const gate = this.currentGate();
    const reasons: Array<string | undefined> = [];
    const allowed: DebugProtocol.SourceBreakpoint[] = [];
    let withheldCount = 0;

    for (const bp of requested) {
      const reason = this.decide('setBreakpoints', () => withhold(bp, gate));
      reasons.push(reason);
      if (reason !== undefined) {
        withheldCount++;
      } else {
        allowed.push(bp);
      }
    }

    if (withheldCount === 0) {
      if (requested.length > 0) {
        this.armedFiles.add(fileKey);
      } else {
        this.armedFiles.delete(fileKey);
      }
      return rawSend('setBreakpoints', bpArgs);
    }

    let baseResp: DebugProtocol.Response | undefined;
    let engineBps: DebugProtocol.Breakpoint[] = [];
    if (allowed.length > 0 || this.armedFiles.has(fileKey)) {
      if (allowed.length > 0) {
        this.armedFiles.add(fileKey);
      } else {
        this.armedFiles.delete(fileKey);
      }
      baseResp = await rawSend('setBreakpoints', { ...bpArgs, breakpoints: allowed });
      engineBps =
        ((baseResp as DebugProtocol.SetBreakpointsResponse | undefined)?.body?.breakpoints) ?? [];
    }

    const merged: DebugProtocol.Breakpoint[] = [];
    let allowedIdx = 0;
    for (let i = 0; i < requested.length; i++) {
      const reason = reasons[i];
      if (reason !== undefined) {
        merged.push({
          verified: false,
          line: requested[i].line,
          message: reason
        });
      } else {
        merged.push(engineBps[allowedIdx++] ?? { verified: false, line: requested[i].line });
      }
    }

    if (baseResp) {
      return {
        ...baseResp,
        body: {
          ...((baseResp.body as Record<string, unknown> | undefined) ?? {}),
          breakpoints: merged
        }
      } as T;
    }

    return {
      type: 'response',
      seq: this.syntheticSeq--,
      request_seq: 0,
      success: true,
      command: 'setBreakpoints',
      body: { breakpoints: merged }
    } as unknown as T;
  }

  private async filterSetFunctionBreakpoints<T extends DebugProtocol.Response>(
    fnArgs: DebugProtocol.SetFunctionBreakpointsArguments & Record<string, unknown>,
    withhold: NonNullable<NonNullable<AdapterPolicy['logpoints']>['withholdFromWire']>,
    rawSend: (filteredCommand: string, filteredArgs: unknown) => Promise<T>
  ): Promise<T> {
    const requested = fnArgs.breakpoints;
    if (!Array.isArray(requested)) {
      return rawSend('setFunctionBreakpoints', fnArgs);
    }

    const gate = this.currentGate();
    const reasons: Array<string | undefined> = [];
    const allowed: DebugProtocol.FunctionBreakpoint[] = [];
    let withheldCount = 0;

    for (const bp of requested) {
      const reason = this.decide('setFunctionBreakpoints', () => withhold({ condition: bp.condition }, gate));
      reasons.push(reason);
      if (reason !== undefined) {
        withheldCount++;
      } else {
        allowed.push(bp);
      }
    }

    if (withheldCount === 0) {
      this.armedFunctions = requested.length > 0;
      return rawSend('setFunctionBreakpoints', fnArgs);
    }

    let baseResp: DebugProtocol.Response | undefined;
    let engineBps: DebugProtocol.Breakpoint[] = [];
    if (allowed.length > 0 || this.armedFunctions) {
      this.armedFunctions = allowed.length > 0;
      baseResp = await rawSend('setFunctionBreakpoints', { ...fnArgs, breakpoints: allowed });
      engineBps =
        ((baseResp as DebugProtocol.SetFunctionBreakpointsResponse | undefined)?.body?.breakpoints) ??
        [];
    }

    const merged: DebugProtocol.Breakpoint[] = [];
    let allowedIdx = 0;
    for (let i = 0; i < requested.length; i++) {
      const reason = reasons[i];
      if (reason !== undefined) {
        merged.push({
          verified: false,
          message: reason
        });
      } else {
        merged.push(engineBps[allowedIdx++] ?? { verified: false });
      }
    }

    if (baseResp) {
      return {
        ...baseResp,
        body: {
          ...((baseResp.body as Record<string, unknown> | undefined) ?? {}),
          breakpoints: merged
        }
      } as T;
    }

    return {
      type: 'response',
      seq: this.syntheticSeq--,
      request_seq: 0,
      success: true,
      command: 'setFunctionBreakpoints',
      body: { breakpoints: merged }
    } as unknown as T;
  }
}

const WRAPPED_CLIENTS = new WeakMap<IDapClient, EngineWireFunnel>();

/**
 * Configure or wrap an `IDapClient` with `EngineWireFunnel`.
 * `MinimalDapClient` embeds its own `EngineWireFunnel` directly inside
 * `sendRequest` and exposes `setBreakpointGate`, so it is configured in place.
 * For mock `IDapClient` test doubles without `setBreakpointGate`, `sendRequest`
 * is wrapped in place when `policy.logpoints.withholdFromWire` or
 * `policy.logpoints.withholdExpressionFromWire` is defined (leaving `vi.fn()` spies
 * untouched on policies with no wire-withholding rule).
 */
export function attachEngineWireFunnel(
  client: IDapClient,
  policy: EngineWirePolicy | undefined,
  getGate: () => LogpointGateContext
): IDapClient {
  const existing = WRAPPED_CLIENTS.get(client);
  if (existing) {
    existing.setPolicy(policy);
    existing.setGate(getGate);
    return client;
  }
  const aware = client as IDapClient & WireFunnelAwareClient;
  if (typeof aware.setBreakpointGate === 'function') {
    aware.setBreakpointGate(getGate);
    return client;
  }
  if (!policy?.logpoints?.withholdFromWire && !policy?.logpoints?.withholdExpressionFromWire) {
    return client;
  }
  const funnel = new EngineWireFunnel(policy, getGate);
  const rawSendRequest = client.sendRequest.bind(client);
  client.sendRequest = <T extends DebugProtocol.Response = DebugProtocol.Response>(
    command: string,
    args?: unknown,
    timeoutMs?: number
  ): Promise<T> =>
    funnel.send<T>(command, args, (filteredCmd, filteredArgs) =>
      rawSendRequest<T>(filteredCmd, filteredArgs, timeoutMs)
    );
  aware.setBreakpointGate = (nextGate) => funnel.setGate(nextGate);
  WRAPPED_CLIENTS.set(client, funnel);
  return client;
}
