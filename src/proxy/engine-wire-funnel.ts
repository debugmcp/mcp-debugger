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
 *
 * A guard that throws decides nothing (`runGuard`, the one fail-open rule it
 * shares with `set_breakpoint`'s early check): the entry or request is sent as
 * written, its answer carries the "Not checked" note, and the failure is logged
 * once per funnel (issue #1487 follow-up).
 *
 * Answers (issue #1643): `readAnswer` is applied where an adapter's own answer
 * enters the server, exactly once per answer — the connection's socket
 * (`MinimalDapClient`'s pending-request settlement) and the raw `sendRequest`
 * of an injected client `attachEngineWireFunnel` wraps. It drops the server's
 * reserved fields from whatever the adapter sent, and reads a `threads` answer
 * against the policy's `threadPlaceholders`. `send` never reads an answer
 * itself: an answer a connection delegated to another connection (js-debug's
 * in-session child) was read by the connection that received it, and its
 * verdicts and notes reach the caller as that connection wrote them.
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  ENGINE_GUARD_REFUSED_FIELD,
  ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD,
  ENGINE_GUARD_UNCHECKED_FIELD,
  ENGINE_THREADS_UNLISTED_FIELD,
  UNCHECKED_NOTE_LIMIT,
  clipUtf16,
  readThreadList,
  runGuard,
  type AdapterPolicy,
  type EngineExpressionRequest,
  type EngineWireUnchecked,
  type LogpointGateContext
} from '@debugmcp/shared';
import type { IDapClient, RequestExpiry } from './dap-proxy-interfaces.js';
import { DapResponseError } from './dap-response-error.js';
import { createLogger } from '../utils/logger.js';

const defaultLogger = createLogger('engine-wire-funnel', { redirectable: true });

export interface EngineWireFunnelOptions {
  /** Where the funnel reports a guard that threw (once per funnel); the module logger by default. */
  readonly logGuardFailure?: (message: string) => void;
}

/** The policy members the funnel enforces. */
export type EngineWirePolicy = Pick<AdapterPolicy, 'logpoints' | 'threadPlaceholders'>;

export interface WireFunnelAwareClient {
  setBreakpointGate?(getGate: () => LogpointGateContext): void;
}

export class EngineWireFunnel {
  private policy: EngineWirePolicy | undefined;
  private getGate: () => LogpointGateContext;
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
   * Run a policy's decision, the gate's read included. A guard that throws
   * decides nothing: `{ unchecked }` carries the note for the answer, and the
   * failure is logged once per funnel (issue #1487 follow-up). The guard exists
   * to keep the engine up; an error of its own must not do what the engine's
   * abort would.
   */
  private decide(what: string, decision: () => string | EngineWireUnchecked | undefined): { reason?: string; unchecked?: string } {
    const outcome = runGuard(decision);
    if (outcome.ok) {
      const value = outcome.value;
      if (value === undefined) return {};
      // A guard that sends the request with a note (a deeply nested text, issue #1487): sent, with its note.
      return typeof value === 'string' ? { reason: value } : { unchecked: clipUtf16(value.unchecked, UNCHECKED_NOTE_LIMIT) };
    }
    if (!this.guardFailureLogged) {
      this.guardFailureLogged = true;
      const error = outcome.error;
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.logGuardFailure(`[EngineWireFunnel] the ${what} guard threw (${clipUtf16(detail, 200)}); sent as written`);
    }
    return { unchecked: outcome.note };
  }

  setPolicy(policy: EngineWirePolicy | undefined): void {
    this.policy = policy;
  }

  setGate(getGate: () => LogpointGateContext): void {
    this.getGate = getGate;
  }

  currentGateSnapshot(): LogpointGateContext {
    return this.currentGate();
  }

  private currentGate(): LogpointGateContext {
    const gate = this.getGate();
    return { backendVersion: gate.backendVersion, runConfig: gate.runConfig };
  }

  /** The gate read once per request, on first use, inside the guard's `decide` (so a gate that throws fails open too). */
  private lazyGate(): () => LogpointGateContext {
    let gate: LogpointGateContext | undefined;
    return () => (gate ??= this.currentGate());
  }

  /**
   * Read an adapter's own answer to `command`, where it enters the server
   * (see the header): the server's reserved fields are this funnel's to write,
   * so whatever the adapter put under those names is dropped before anything
   * reads the answer, and an adapter cannot assert a server fact. A
   * successful `threads` answer then loses each entry the policy declares is
   * not a thread; when none is left, the engine's meaning rides in
   * `ENGINE_THREADS_UNLISTED_FIELD`. A failed answer stays a failure.
   */
  readAnswer<T extends DebugProtocol.Response>(command: string, answer: Promise<T>): Promise<T> {
    return answer.then(
      (response) => this.readThreads(command, withoutReservedFields(response)),
      (error: unknown) => {
        throw error instanceof DapResponseError ? withoutReservedFieldsError(error) : error;
      }
    );
  }

  private readThreads<T extends DebugProtocol.Response>(command: string, response: T): T {
    if (command !== 'threads' || response === null || typeof response !== 'object' || response.success === false) {
      return response;
    }
    const body = response.body as { threads?: unknown } | undefined;
    if (body === null || typeof body !== 'object' || !Array.isArray(body.threads)) {
      return response;
    }
    const reading = readThreadList(body.threads as unknown[], this.policy?.threadPlaceholders);
    if (!reading) {
      return response;
    }
    return {
      ...response,
      body: {
        ...body,
        threads: reading.threads,
        ...(reading.unlisted ? { [ENGINE_THREADS_UNLISTED_FIELD]: reading.unlisted } : {})
      }
    } as T;
  }

  /**
   * Send one request through the funnel's guards. `adapterSend` yields answers
   * already read at their raw boundary (`readAnswer`); nothing here reads one
   * again.
   */
  async send<T extends DebugProtocol.Response = DebugProtocol.Response>(
    command: string,
    args: unknown,
    adapterSend: (filteredCommand: string, filteredArgs: unknown) => Promise<T>,
    hooks: { onUnchecked?: (note: string) => void } = {}
  ): Promise<T> {
    const rawSend = adapterSend;
    if (command === 'evaluate' || command === 'dataBreakpointInfo') {
      const refuse = this.policy?.logpoints?.withholdExpressionFromWire;
      if (refuse && args !== null && typeof args === 'object') {
        const { reason, unchecked } = this.decide(command, () =>
          refuse({ command, args } as EngineExpressionRequest, this.currentGate())
        );
        if (unchecked !== undefined) {
          // Before the write: the caller learns it even if no answer ever comes.
          hooks.onUnchecked?.(unchecked);
          let response: T;
          try {
            response = await rawSend(command, args);
          } catch (error) {
            // The engine's error answer stays its own; the note rides in its body.
            if (error instanceof DapResponseError) {
              throw new DapResponseError({
                ...error.response,
                body: { ...((error.response.body as Record<string, unknown> | undefined) ?? {}), [ENGINE_GUARD_UNCHECKED_FIELD]: unchecked }
              });
            }
            throw error;
          }
          return {
            ...response,
            body: { ...((response.body as Record<string, unknown> | undefined) ?? {}), [ENGINE_GUARD_UNCHECKED_FIELD]: unchecked }
          } as T;
        }
        if (reason !== undefined) {
          throw new DapResponseError({
            type: 'response',
            seq: this.syntheticSeq--,
            request_seq: 0,
            success: false,
            command,
            message: reason,
            // The typed marker consumers compare; `message` is for people.
            body: { [ENGINE_GUARD_REFUSED_FIELD]: true }
          });
        }
      }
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
    const gate = this.lazyGate();
    const reasons: Array<string | undefined> = [];
    const unchecked: Array<string | undefined> = [];
    const allowed: DebugProtocol.SourceBreakpoint[] = [];
    let withheldCount = 0;

    for (const bp of requested) {
      const { reason, unchecked: note } = this.decide('setBreakpoints', () => withhold(bp, gate()));
      reasons.push(reason);
      unchecked.push(note);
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
      return stampUnchecked(await sendCarrying(() => rawSend('setBreakpoints', bpArgs), unchecked), unchecked);
    }

    let baseResp: DebugProtocol.Response | undefined;
    let engineBps: DebugProtocol.Breakpoint[] = [];
    if (allowed.length > 0 || this.armedFiles.has(fileKey)) {
      if (allowed.length > 0) {
        this.armedFiles.add(fileKey);
      } else {
        this.armedFiles.delete(fileKey);
      }
      baseResp = await sendCarrying(() => rawSend('setBreakpoints', { ...bpArgs, breakpoints: allowed }), unchecked);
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
      return stampUnchecked({
        ...baseResp,
        body: {
          ...((baseResp.body as Record<string, unknown> | undefined) ?? {}),
          breakpoints: merged
        }
      } as T, unchecked);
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

    const gate = this.lazyGate();
    const reasons: Array<string | undefined> = [];
    const unchecked: Array<string | undefined> = [];
    const allowed: DebugProtocol.FunctionBreakpoint[] = [];
    let withheldCount = 0;

    for (const bp of requested) {
      const { reason, unchecked: note } = this.decide('setFunctionBreakpoints', () =>
        withhold({ condition: bp.condition }, gate())
      );
      reasons.push(reason);
      unchecked.push(note);
      if (reason !== undefined) {
        withheldCount++;
      } else {
        allowed.push(bp);
      }
    }

    if (withheldCount === 0) {
      this.armedFunctions = requested.length > 0;
      return stampUnchecked(await sendCarrying(() => rawSend('setFunctionBreakpoints', fnArgs), unchecked), unchecked);
    }

    let baseResp: DebugProtocol.Response | undefined;
    let engineBps: DebugProtocol.Breakpoint[] = [];
    if (allowed.length > 0 || this.armedFunctions) {
      this.armedFunctions = allowed.length > 0;
      baseResp = await sendCarrying(() => rawSend('setFunctionBreakpoints', { ...fnArgs, breakpoints: allowed }), unchecked);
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
      return stampUnchecked({
        ...baseResp,
        body: {
          ...((baseResp.body as Record<string, unknown> | undefined) ?? {}),
          breakpoints: merged
        }
      } as T, unchecked);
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

/**
 * Put each "Not checked" note on the breakpoint answered at its index, in a
 * typed field beside the engine's own `message` (never inside it), so the
 * session layer stores it as the server's fact and `set_breakpoint` and
 * `list_breakpoints` say the entry was sent unchecked (issue #1487).
 */
function stampUnchecked<T extends DebugProtocol.Response>(response: T, notes: ReadonlyArray<string | undefined>): T {
  if (!notes.some((note) => note !== undefined)) {
    return response;
  }
  const body = (response.body ?? {}) as { breakpoints?: DebugProtocol.Breakpoint[] };
  const breakpoints = (body.breakpoints ?? []).map((bp, index) => {
    const note = notes[index];
    return note === undefined ? bp : { ...bp, [ENGINE_GUARD_UNCHECKED_FIELD]: note };
  });
  return { ...response, body: { ...body, breakpoints } } as T;
}

const RESERVED_FIELDS = [
  ENGINE_GUARD_UNCHECKED_FIELD,
  ENGINE_GUARD_REFUSED_FIELD,
  ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD,
  ENGINE_THREADS_UNLISTED_FIELD
] as const;

function hasReserved(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && RESERVED_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function stripReserved(value: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...value };
  for (const key of RESERVED_FIELDS) {
    delete copy[key];
  }
  return copy;
}

/**
 * A response body (and its `breakpoints` entries) without the server's
 * reserved fields. The one helper for both edges: an adapter's answer coming
 * in (`readAnswer`) and a body the DAP mirror writes out to an IDE.
 */
export function withoutReservedBody(body: unknown): unknown {
  if (body === null || typeof body !== 'object') {
    return body;
  }
  const entries = (body as { breakpoints?: unknown }).breakpoints;
  const dirtyEntries = Array.isArray(entries) && entries.some(hasReserved);
  if (!hasReserved(body) && !dirtyEntries) {
    return body;
  }
  const clean = stripReserved(body as Record<string, unknown>);
  if (dirtyEntries) {
    clean.breakpoints = (entries as unknown[]).map((entry) => (hasReserved(entry) ? stripReserved(entry) : entry));
  }
  return clean;
}

function withoutReservedFields<T extends DebugProtocol.Response>(response: T): T {
  if (response === null || typeof response !== 'object') {
    return response;
  }
  const body = withoutReservedBody(response.body);
  return body === response.body ? response : ({ ...response, body } as T);
}

function withoutReservedFieldsError(error: DapResponseError): DapResponseError {
  const body = withoutReservedBody(error.response.body);
  return body === error.response.body ? error : new DapResponseError({ ...error.response, body });
}

/**
 * A breakpoint write some of whose entries went out unchecked, refused by the
 * engine as a whole: the refusal keeps those entries' notes, aligned with the
 * request (`ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD`), so the refusal stamped on
 * each record carries its own (issue #1487).
 */
async function sendCarrying<T extends DebugProtocol.Response>(
  send: () => Promise<T>,
  notes: ReadonlyArray<string | undefined>
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof DapResponseError && notes.some((note) => note !== undefined)) {
      throw new DapResponseError({
        ...error.response,
        body: { ...((error.response.body as Record<string, unknown> | undefined) ?? {}), [ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD]: [...notes] }
      });
    }
    throw error;
  }
}

const WRAPPED_CLIENTS = new WeakMap<IDapClient, EngineWireFunnel>();

/**
 * Configure or wrap an `IDapClient` with `EngineWireFunnel`.
 * `MinimalDapClient` embeds its own `EngineWireFunnel` directly inside
 * `sendRequest` and exposes `setBreakpointGate`, so it is configured in place.
 * For mock `IDapClient` test doubles without `setBreakpointGate`, `sendRequest`
 * is wrapped in place when `policy.logpoints.withholdFromWire`,
 * `policy.logpoints.withholdExpressionFromWire` or `policy.threadPlaceholders`
 * is defined (leaving `vi.fn()` spies untouched on policies with none of them).
 * The wrapped client's raw `sendRequest` is its adapter's answer: it is read
 * there (`readAnswer`), as `MinimalDapClient` reads its socket's.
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
  if (!policy?.logpoints?.withholdFromWire && !policy?.logpoints?.withholdExpressionFromWire && !policy?.threadPlaceholders?.length) {
    return client;
  }
  const funnel = new EngineWireFunnel(policy, getGate);
  const rawSendRequest = client.sendRequest.bind(client);
  client.sendRequest = <T extends DebugProtocol.Response = DebugProtocol.Response>(
    command: string,
    args?: unknown,
    timeoutMs?: number,
    _onWrite?: () => void,
    // As on main: a wrapped (non-MinimalDapClient) client gets neither hook nor expiry.
    _expiry?: RequestExpiry,
    onUnchecked?: (note: string) => void
  ): Promise<T> =>
    funnel.send<T>(command, args, (filteredCmd, filteredArgs) =>
      funnel.readAnswer(filteredCmd, rawSendRequest<T>(filteredCmd, filteredArgs, timeoutMs))
    , { onUnchecked });
  aware.setBreakpointGate = (nextGate) => funnel.setGate(nextGate);
  WRAPPED_CLIENTS.set(client, funnel);
  return client;
}
