/**
 * Single DAP-write funnel for `setBreakpoints` and `setFunctionBreakpoints`
 * (issue #1358).
 *
 * Every breakpoint request that leaves mcp-debugger for a debug adapter —
 * pre-launch / pre-attach initial sets (`DapProxyWorker.handleInitializedEvent`,
 * `DapProxyWorker.sendInitialFunctionBreakpoints`), live mutations and
 * mid-launch / post-launch / post-attach / hot-restart re-syncs
 * (`BreakpointController.sendFile`, `BreakpointController.sendFunctions`),
 * `restart_debugging` replays, in-session child mirroring (`ChildSessionManager`),
 * and multi-process adopted child connections (`ChildConnections`) — passes
 * through `BreakpointWireFunnel.send` at the `IDapClient.sendRequest` boundary
 * (`MinimalDapClient.sendRequest`, plus `attachBreakpointWireFunnel` for
 * injected mock `IDapClient` doubles in unit tests).
 *
 * When the active policy's `logpoints.withholdFromWire` proves an entry would
 * abort or wedge the resolved engine under the run's real configuration, that
 * entry is stripped before anything is written to the engine and spliced back
 * into the response at its original index as `{ verified: false, message }`.
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { AdapterPolicy, LogpointGateContext } from '@debugmcp/shared';
import type { IDapClient } from './dap-proxy-interfaces.js';

export interface BreakpointFunnelAwareClient {
  setBreakpointGate?(getGate: () => LogpointGateContext): void;
}

export class BreakpointWireFunnel {
  private policy: Pick<AdapterPolicy, 'logpoints'> | undefined;
  private getGate: () => LogpointGateContext;
  private observedRunConfig: Readonly<Record<string, unknown>> | undefined;
  private readonly armedFiles = new Set<string>();
  private armedFunctions = false;
  private syntheticSeq = -1;

  constructor(
    policy?: Pick<AdapterPolicy, 'logpoints'>,
    getGate: () => LogpointGateContext = () => ({})
  ) {
    this.policy = policy;
    this.getGate = getGate;
  }

  setPolicy(policy: Pick<AdapterPolicy, 'logpoints'> | undefined): void {
    this.policy = policy;
  }

  setGate(getGate: () => LogpointGateContext): void {
    this.getGate = getGate;
  }

  observeStartConfig(args: unknown): void {
    if (args !== null && typeof args === 'object') {
      this.observedRunConfig = { ...(args as Record<string, unknown>) };
    }
  }

  currentGateSnapshot(): LogpointGateContext {
    return this.currentGate();
  }

  private currentGate(): LogpointGateContext {
    const gate = this.getGate();
    return {
      backendVersion: gate.backendVersion,
      runConfig: gate.runConfig ?? this.observedRunConfig
    };
  }

  async send<T extends DebugProtocol.Response = DebugProtocol.Response>(
    command: string,
    args: unknown,
    rawSend: (filteredCommand: string, filteredArgs: unknown) => Promise<T>
  ): Promise<T> {
    if (command === 'launch' || command === 'attach') {
      this.observeStartConfig(args);
      return rawSend(command, args);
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
      const reason = withhold(bp, gate);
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
      const reason = withhold({ condition: bp.condition }, gate);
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

const WRAPPED_CLIENTS = new WeakMap<IDapClient, BreakpointWireFunnel>();

/**
 * Configure or wrap an `IDapClient` with `BreakpointWireFunnel`.
 * `MinimalDapClient` embeds its own `BreakpointWireFunnel` directly inside
 * `sendRequest` and exposes `setBreakpointGate`, so it is configured in place.
 * For mock `IDapClient` test doubles without `setBreakpointGate`, `sendRequest`
 * is wrapped in place when `policy.logpoints.withholdFromWire` is defined
 * (leaving `vi.fn()` spies untouched on policies with no wire-withholding rule).
 */
export function attachBreakpointWireFunnel(
  client: IDapClient,
  policy: Pick<AdapterPolicy, 'logpoints'> | undefined,
  getGate: () => LogpointGateContext
): IDapClient {
  const existing = WRAPPED_CLIENTS.get(client);
  if (existing) {
    existing.setPolicy(policy);
    existing.setGate(getGate);
    return client;
  }
  const aware = client as IDapClient & BreakpointFunnelAwareClient;
  if (typeof aware.setBreakpointGate === 'function') {
    aware.setBreakpointGate(getGate);
    return client;
  }
  if (!policy?.logpoints?.withholdFromWire) {
    return client;
  }
  const funnel = new BreakpointWireFunnel(policy, getGate);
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
