/**
 * The dispatch table of the shim: which client requests are forwarded to
 * CodeLLDB untouched, which are forwarded and their responses rewritten, and
 * which the shim answers itself from the manifest and the debuggee's memory.
 *
 * Each slot orders a whole operation. Emit its output through that slot
 * before resolving it, even when the stop itself will be swallowed.
 *   - a request the shim answers itself reserves its output slot when the
 *     request arrives, so a `stopped` that lands while the answer is being
 *     computed can never overtake it;
 *   - a request forwarded to the engine reserves its slot only when the
 *     engine's response arrives, because CodeLLDB emits `initialized` before
 *     the `launch` response and holds that response until the client has
 *     sent `configurationDone` — a slot reserved earlier would deadlock the
 *     handshake.
 */
import path from 'node:path';
import {
  clipUtf16,
  LLDB_THREAD_PLACEHOLDERS,
  normalizeLldbBreakpoint,
  parseCobolBreakpointCondition,
  readThreadList,
  WITHHELD_BREAKPOINT_PREFIX
} from '@debugmcp/shared';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { splitCobolLogMessage } from '@debugmcp/shared';
import type { CobolSection } from '../manifest/schema.js';
import { COBOL_PRIVATE_KEY, type CobolShimSessionOptions } from '../shim-protocol.js';
import type { ClientConnection, ClientInbound, OutputSlot } from './client-connection.js';
import { parseCobolExpression } from './cobol-expression.js';
import { EngineTimeoutError, type EngineClient, type EngineInbound } from './engine-client.js';
import type { EngineTrace } from './engine-trace.js';
import { EvaluateHandler } from './handlers/evaluate.js';
import { entryStopLocation } from './entry-stop.js';
import { readRuntimeStatements, annotateStackFrames, isCobolProgramFrame, isLandedCobolFrame } from './handlers/stack-trace.js';
import { VariablesHandler } from './handlers/variables.js';
import type { ShimLogger } from './logger.js';
import { conditionEvaluator, matchingRoles, validateOperands } from './breakpoint-condition.js';
import type { FunctionBreakpointRecord, SentEntry } from './breakpoint-table.js';
import { withEngineCondition } from './breakpoint-table.js';
import { normalisePath } from './manifest-registry.js';
import { ReturnBreakpoint } from './return-breakpoint.js';
import { MemoryReader } from './memory-reader.js';
import { readPerformDepth, readPerformThrough, readReturnAddress } from './perform-frames.js';
import { insertPerformFrames, performStatementOf } from './perform-stack.js';
import { PerformEscapeWatch } from './perform-escape.js';
import { resolveProcedureName } from './procedure-names.js';
import { readRuntimeMessage } from './runtime-message.js';
import { errorMessage, errorResponse, okResponse } from './protocol.js';
import { engineFrameId, type CachedFrame, type SessionState } from './session-state.js';

/** A condition quoted in a refusal, bounded: the refusal becomes a stored breakpoint message (issue #1487). */
function quotedCondition(condition: string): string {
  return condition.length > 120 ? clipUtf16(condition, 120) + '…' : condition;
}

export const COBOL_RUNTIME_ERROR_FILTER = 'cobol_runtime_error';
export const RUNTIME_ERROR_FUNCTION = 'cob_runtime_error';
export const MAX_STEP_ITERATIONS = 400;
export const STEP_BOUND_DESCRIPTION = `stepped ${MAX_STEP_ITERATIONS} generated lines without reaching a COBOL statement`;
/** Performed-range returns one client step waits for (one per iteration of a PERFORM … TIMES/UNTIL): a runaway loop's escape is `pause`. */
export const MAX_PERFORM_CYCLES = 100_000;
const performBoundDescription = (limit: number): string => `ran through the performed range ${limit} times without returning to the step's PERFORM depth; pause, or set a breakpoint after the PERFORM`;

export const PERFORM_BOUND_DESCRIPTION = performBoundDescription(MAX_PERFORM_CYCLES);

const NATIVE_EVALUATE_PREFIX = /^\/(nat|py|se|cmd)\b/;
const COBOL_SECTIONS: readonly CobolSection[] = ['WORKING-STORAGE', 'LOCAL-STORAGE', 'LINKAGE', 'FILE'];

type MaybePromise<T> = T | Promise<T>;

/** What travels with a forwarded client request and comes back with its response. */
export interface ForwardMeta {
  transform?: (response: DebugProtocol.Response) => MaybePromise<DebugProtocol.ProtocolMessage | null>;
}

export interface RouterHooks {
  /** The client asked to disconnect/terminate: the core arms its wait-then-kill. */
  onDisconnectRequested(): void;
  /** Something the shim must not paper over (a reference-band collision under `--ref-check strict`). */
  onFatal(message: string): void;
}

export interface RouterEnv {
  platform: NodeJS.Platform;
  arch: string;
  maxPerformCycles?: number;
  /** The shim-to-engine trace (issue #1662); the step machine's decisions go in beside the engine's frames. */
  trace?: EngineTrace;
}

type EmitOutput = OutputSlot['output'];
// Outlast the proxy's 30 s DEFAULT_DAP_REQUEST_TIMEOUT_MS plus ProxyManager's
// 5 s parent margin, but eventually release the reserved client reply slot.
const NATIVE_STEP_TIMEOUT_MS = 40_000;

type StepDecision = 'surface' | 'consume' | 'unhandled';

type StepSignal =
  | {
      kind: 'stopped';
      event: DebugProtocol.Event;
      output: EmitOutput;
      finish(decision: StepDecision): void;
      context: StopContext;
      returnCheck?: ReturnType<ReturnBreakpoint['uncertainHit']>;
    }
  | { kind: 'aborted' };

/**
 * A PERFORM-aware step (M3), driven by libcob's PERFORM stack rather than by source
 * order: `over` compares every COBOL landing's depth with the origin's and, when the
 * statement entered a performed range, arms an instruction breakpoint on that range's
 * return address, resumes, and walks on from the return — once per iteration of a
 * PERFORM … TIMES/UNTIL; `out` arms the current range's own return and is done at a
 * shallower landing. Depths are compared within the origin's program only.
 */
interface PerformPlan {
  escapeWatch?: PerformEscapeWatch;
  kind: 'over' | 'out';
  /** PERFORM depth where the step started. */
  depth: number;
  origin: CachedFrame;
  /** Walking `next` from a return stop: the first COBOL statement reached is the landing, the origin line included. */
  returning: boolean;
  /** Performed-range returns waited for so far. */
  cycles: number;
  /**
   * The PERFORM statement that runs the range: cobc 3.2 attributes the loop control of
   * `PERFORM … UNTIL`/`VARYING` to that statement's own line inside the loop, so a landing
   * there while walking from a return is the next iteration's test, not the step's end.
   */
  performLine?: { path: string; line: number };
}

/**
 * An engine command the step loop sent: the function it was sent from (the top frame's name),
 * the names of the frames below it then (up to three, its identity besides the name), and
 * whether it was a recovery stepOut (unwinding towards an owed command) rather than the step's own.
 */
interface IssuedStep {
  command: string;
  frame?: string;
  below?: string[];
  recovery?: boolean;
}

/** What a stop met by a step that a consumed hit cut short asks for. */
type StepRecovery =
  | { kind: 'judge' }
  | { kind: 'send'; command: 'continue' | 'stepOut'; recovery: boolean }
  | { kind: 'lost'; reason: string };

/** The frame names below index `at`, as `IssuedStep.below` records them. */
function namesBelow(frames: readonly DebugProtocol.StackFrame[], at = 0): string[] {
  return frames.slice(at + 1, at + 4).map(frame => frame.name);
}

interface StepLoop {
  owner: ReturnBreakpoint;
  cleanup?: Promise<void>;
  threadId: number;
  /** The client's request: `stepIn` continues with `stepIn` (into a CALLed program), the rest with `next`. */
  command: string;
  /** Where the step started; a landing on the very same statement is not a completed step. */
  origin?: { path?: string; line: number; name: string; below: string[] };
  /** True from request or landing until the next engine resume is issued. */
  planning: boolean;
  aborted?: 'stop' | 'cancel';
  cancelReply?: () => void;
  queued: StepSignal[];
  waiter?: (signal: StepSignal) => void;
  /** Wakes the loop while it still waits for the initial step's response. */
  abort?: () => void;
  plan?: PerformPlan;
}

/** Presentation, cancellation and the final handoff share one end-of-step attempt. */
function finishStep(loop: StepLoop): Promise<void> {
  return loop.cleanup ??= loop.owner.cleanup();
}

type StoppedBody = DebugProtocol.StoppedEvent['body'];

function onStepThread(body: StoppedBody, loop: StepLoop): boolean {
  return body.threadId === undefined || body.threadId === loop.threadId;
}

/** How deep the shim looks for the nearest COBOL frame above a libcob/C frame. */
const WALK_UP_STACK_LEVELS = 64;
/** How many other threads a re-anchor unwinds looking for the COBOL program. */
const RETARGET_MAX_THREADS = 8;
const LOGPOINT_PAUSE_DESCRIPTION = 'Paused (on a logpoint line)';

/** Stop descriptions a debugger-initiated stop carries: the break an attach or a pause injects (Windows), the signal a pause sends (POSIX). */
const NEUTRAL_STOP_DESCRIPTION = /0x80000003|breakpoint|SIGSTOP|SIGTRAP|SIGINT|EXC_BREAKPOINT/i;

/** What the shim knows about why a stop happened, beyond the event's own body. */
interface StopContext {
  /** The first stop after an `attach`: the handshake's, not the program's. */
  attachHandshake: boolean;
  /** A client `pause` was forwarded and this is the stop that answers it. */
  pausePending: boolean;
}

/**
 * True for a stop the debugger caused, not the program (see retargetToCobolThread). An
 * `exception` stop counts only when the shim knows a debugger stop was due — the attach
 * handshake, or a pause it forwarded (the gate the shared LLDB policy applies too): a
 * genuine __debugbreak()/int3/SIGTRAP in a CALLed C routine or a helper thread with
 * no pause in flight stays where it happened.
 */
function isProgramNeutralStop(body: StoppedBody, context: StopContext): boolean {
  if ((body.hitBreakpointIds ?? []).length > 0) {
    return false;
  }
  switch (body.reason) {
    case 'pause':
      // Not 'entry': a launch's entry stop precedes the program (no COBOL frame anywhere
      // yet), so the walk would only cost a threads request and a stack per thread.
      return true;
    case 'exception':
      return (context.attachHandshake || context.pausePending) && NEUTRAL_STOP_DESCRIPTION.test(`${body.description ?? ''} ${body.text ?? ''}`);
    default:
      return false;
  }
}

export class Router {
  private returnStop: ReturnBreakpoint;
  private readonly memory: MemoryReader;
  private readonly variables: VariablesHandler;
  private readonly evaluator: EvaluateHandler;
  private stepLoop?: StepLoop;
  private stopping = false;

  /** Cancel walks and step plans without suppressing the engine's final replies. */
  cancelPendingWork(): void {
    this.stopping = true;
    this.abortStepLoop();
  }

  private get inactive(): boolean {
    return this.stopping || this.client.isEnding;
  }

  constructor(
    private readonly state: SessionState,
    private readonly engine: EngineClient<ForwardMeta>,
    private readonly client: ClientConnection,
    private readonly logger: ShimLogger,
    private readonly hooks: RouterHooks,
    private readonly env: RouterEnv
  ) {
    this.returnStop = new ReturnBreakpoint(engine, logger);
    this.memory = new MemoryReader(engine, state, logger);
    this.variables = new VariablesHandler(state, this.memory, logger);
    this.evaluator = new EvaluateHandler(state, this.memory, this.variables, logger);
  }

  // ---------------------------------------------------------------- inbound

  onClientMessage(message: ClientInbound): void {
    if (this.inactive) return;
    switch (message.kind) {
      case 'request':
        this.onClientRequest(message.request);
        return;
      case 'response':
        if (message.engineSeq === undefined) {
          this.logger.warn(`client response to unknown reverse request ${message.response.request_seq}`);
          return;
        }
        this.engine.sendResponse({ ...message.response, request_seq: message.engineSeq });
        return;
      case 'event':
        this.logger.warn(`client sent an event (${message.event.event}); dropped`);
    }
  }

  onEngineMessage(message: EngineInbound<ForwardMeta>): void {
    if (message.kind === 'request') {
      this.client.send(message.request);
    } else if (message.kind === 'response') {
      const { response, meta } = message;
      void this.withSlot(() => meta.transform ? meta.transform(response) : response, () => response);
    } else {
      const { event } = message;
      void this.withSlot(output => this.onEngineEvent(event, output),
        () => event.event === 'stopped' ? this.presentStop(event, { loop: this.stepLoop, failed: true }) : event);
    }
  }

  /** The engine socket went away: nothing else will arrive, so a waiting step loop must let go. */
  onEngineClosed(): void {
    this.cancelPendingWork();
  }

  // ---------------------------------------------------------------- plumbing

  /** Own the position through every exit. Handlers can emit output but cannot close it. */
  private async withSlot(
    produce: (output: EmitOutput) => MaybePromise<DebugProtocol.ProtocolMessage | null>,
    fallback: (error: unknown) => MaybePromise<DebugProtocol.ProtocolMessage | null>
  ): Promise<void> {
    const slot = this.client.reserve();
    let message: DebugProtocol.ProtocolMessage | null = null;
    try {
      const result = produce(slot.output);
      message = result instanceof Promise ? await result : result;
    } catch (error) {
      this.logger.error('COBOL shim message handler failed', error);
      message = await fallback(error);
    } finally {
      slot.resolve(message);
    }
  }

  private forward(request: DebugProtocol.Request, meta: ForwardMeta = {}): void {
    if (!this.engine.forward(request, meta)) {
      this.client.send(errorResponse(request, 'engine connection closed'));
    }
  }

  /** Order the shim's work on arrival. A forwarded reply gets its own position when it arrives. */
  private serve(
    request: DebugProtocol.Request,
    decide: (output: EmitOutput) => Promise<DebugProtocol.Response | { forward: DebugProtocol.Request; transform?: ForwardMeta['transform'] }>
  ): void {
    void this.withSlot(async output => {
      const outcome = await decide(output);
      if (this.inactive) return null;
      if ('forward' in outcome) {
        this.forward(outcome.forward, { transform: outcome.transform });
        return null;
      }
      return outcome;
    }, error => errorResponse(request, 'COBOL shim: ' + errorMessage(error)));
  }

  private argsOf<T>(request: DebugProtocol.Request): T {
    return (request.arguments ?? {}) as T;
  }

  // ---------------------------------------------------------------- requests

  private onClientRequest(request: DebugProtocol.Request): void {
    this.logger.debug(`client request ${request.command} (seq ${request.seq})`);
    this.note({ client: request.command, seq: request.seq, stepLoop: this.stepLoop !== undefined });
    if (request.command === 'disconnect' || request.command === 'terminate') this.noteSnapshot(request.command);
    switch (request.command) {
      case 'initialize':
        this.forward(request, { transform: (response) => this.patchInitialize(response) });
        return;
      case 'launch':
      case 'attach':
        this.onLaunchOrAttach(request);
        return;
      case 'configurationDone':
        this.serve(request, async () => {
          if (this.entryStop) {
            await this.resendFile(normalisePath(this.entryStop.path));
            if (this.entryStop.engineId === undefined) throw new Error(`cannot arm COBOL entry stop: ${this.entryStop.message ?? 'engine returned no breakpoint id'}`);
          }
          return { forward: request };
        });
        return;
      case 'reverseContinue':
      case 'stepBack':
      case 'restartFrame':
      case 'goto':
      case 'continue':
        this.resumeAfterDisarming(request);
        return;
      case 'pause':
        // Remembered so the stop that answers it is known to be the debugger's doing; a
        // refused pause (already stopped, not interruptible) has no stop to answer it.
        this.state.pausePending = true;
        this.forward(request, {
          transform: (response) => {
            if (!response.success) {
              this.state.pausePending = false;
            }
            return response;
          }
        });
        return;
      case 'setInstructionBreakpoints':
        this.client.send(errorResponse(request, 'Instruction breakpoints are not supported for COBOL sessions. Only PERFORM stepping can set them.'));
        return;
      case 'setBreakpoints':
        this.onSetBreakpoints(request);
        return;
      case 'setExceptionBreakpoints':
        this.onSetExceptionBreakpoints(request);
        return;
      case 'setFunctionBreakpoints':
        this.onSetFunctionBreakpoints(request);
        return;
      case 'stackTrace':
        this.serve(request, output => this.onStackTrace(request, output));
        return;
      case 'scopes':
        this.serve(request, () => this.onScopes(request));
        return;
      case 'variables':
        this.onVariables(request);
        return;
      case 'evaluate':
        this.onEvaluate(request);
        return;
      case 'exceptionInfo':
        this.onExceptionInfo(request);
        return;
      case 'next':
      case 'stepIn':
      case 'stepOut':
        this.onStep(request);
        return;
      case 'setVariable':
      case 'setExpression':
      case 'dataBreakpointInfo':
        this.onDataOperation(request);
        return;
      case 'disconnect':
      case 'terminate':
        this.cancelPendingWork();
        this.hooks.onDisconnectRequested();
        this.forward(request);
        return;
      default:
        this.forward(request);
    }
  }

  private patchInitialize(response: DebugProtocol.Response): DebugProtocol.Response {
    if (!response.success) {
      return response;
    }
    const body = (response.body ?? {}) as DebugProtocol.Capabilities;
    this.state.engineCapabilities = { ...body };
    body.exceptionBreakpointFilters = [
      {
        filter: COBOL_RUNTIME_ERROR_FILTER,
        label: 'COBOL: runtime error (libcob cob_runtime_error)',
        default: true
      }
    ];
    body.supportsExceptionInfoRequest = true;
    // Paragraph, section and PROGRAM-ID names are resolved by the shim to source
    // breakpoints; a C symbol still goes to the engine. Either way the request is served.
    body.supportsFunctionBreakpoints = true;
    // `{WS-NAME}` is interpolated by the shim at the stop, which then resumes; the engine
    // never sees a logMessage (its own parser aborts the adapter on a COBOL name).
    body.supportsLogPoints = true;
    body.supportsSetVariable = false;
    body.supportsInstructionBreakpoints = false;
    response.body = body;
    return response;
  }

  private onLaunchOrAttach(request: DebugProtocol.Request): void {
    this.abortStepLoop();
    this.returnStop.forgetLateArm();
    this.returnStop = new ReturnBreakpoint(this.engine, this.logger);
    this.state.invalidateProcess(request.command);
    this.state.mode = request.command === 'attach' ? 'attach' : 'launch';
    const args = request.arguments as Record<string, unknown> | undefined;
    this.state.breakpoints.nativeExpressions = args?.expressions === 'native';
    // CodeLLDB stops the target after an attach only with stopOnEntry (it resumes otherwise),
    // so only then is the session's first stop the handshake's rather than the program's.
    this.state.attachStopExpected = request.command === 'attach' && args?.stopOnEntry !== false;
    let options: Partial<CobolShimSessionOptions> | undefined;
    if (args && typeof args === 'object') {
      const block = args[COBOL_PRIVATE_KEY];
      delete args[COBOL_PRIVATE_KEY];
      if (block && typeof block === 'object') {
        options = block as Partial<CobolShimSessionOptions>;
        this.state.applySessionOptions(options);
      }
    }
    this.state.ensureManifests();
    if (request.command === 'launch' && args?.stopOnEntry === true && args.noDebug !== true) {
      const location = entryStopLocation(this.state.registry, options);
      if (location) {
        this.entryStop = this.state.breakpoints.addFunctionBreakpoint('<entry>', location.path, location.line, 'COBOL entry');
        this.entryStop.internal = true;
        args.stopOnEntry = false;
      } else {
        this.client.send({ seq: 0, type: 'event', event: 'output', body: { category: 'console', output: 'COBOL entry location unavailable or ambiguous; stopping at the engine entry. Supply sources or matching manifests.\n' } } as DebugProtocol.OutputEvent);
      }
    }
    this.logger.info(`${request.command}: ${this.state.registry.programCount} program(s) from ${this.state.options.manifestDirs.length} manifest dir(s)`);
    this.forward(request);
  }

  private entryStop?: FunctionBreakpointRecord;

  /** A visible stop completes entry handling; user breakpoints, pause and exceptions keep their reason. */
  private async finishEntryStop(body: StoppedBody, hit: boolean): Promise<void> {
    const record = this.entryStop;
    if (!record) return;
    this.entryStop = undefined;
    if (hit && body.reason === 'breakpoint' && (body.hitBreakpointIds?.length ?? 0) === 0) {
      body.reason = 'entry';
      body.description = 'COBOL program entry';
    }
    this.state.breakpoints.removeInternal(record);
    await this.resendFile(normalisePath(record.path));
  }

  private onSetExceptionBreakpoints(request: DebugProtocol.Request): void {
    const args = this.argsOf<DebugProtocol.SetExceptionBreakpointsArguments>(request);
    const filters = args.filters ?? [];
    const index = filters.indexOf(COBOL_RUNTIME_ERROR_FILTER);
    const options = args.filterOptions;
    const armedByOption = options?.some((o) => o.filterId === COBOL_RUNTIME_ERROR_FILTER) ?? false;
    this.state.runtimeErrorArmed = index >= 0 || armedByOption;
    const forwardedArgs: DebugProtocol.SetExceptionBreakpointsArguments = {
      ...args,
      filters: filters.filter((f) => f !== COBOL_RUNTIME_ERROR_FILTER)
    };
    if (options) {
      forwardedArgs.filterOptions = options.filter((o) => o.filterId !== COBOL_RUNTIME_ERROR_FILTER);
    }
    this.forward(
      { ...request, arguments: forwardedArgs },
      {
        transform: async (response) => {
          const union = await this.sendFunctionBreakpointUnion();
          const body = response.body as DebugProtocol.SetExceptionBreakpointsResponse['body'] | undefined;
          if (index >= 0 && body && Array.isArray(body.breakpoints)) {
            body.breakpoints.splice(index, 0, { verified: union.verified, message: union.message });
          }
          return response;
        }
      }
    );
  }

  /** Re-send the engine-bound function breakpoints plus the runtime-error hook; a refusal (noDebug) is logged, never surfaced. */
  private async sendFunctionBreakpointUnion(): Promise<{ verified: boolean; message?: string }> {
    return (await this.sendEngineFunctionBreakpoints(this.state.userFunctionBps)).hook;
  }

  /**
   * One `setFunctionBreakpoints` to the engine: the C-symbol names the client asked for plus
   * the runtime-error hook when armed. Answers with the engine's entry per name (none when the
   * engine refused) and the hook's own state.
   */
  private async sendEngineFunctionBreakpoints(
    names: readonly DebugProtocol.FunctionBreakpoint[]
  ): Promise<{ entries: DebugProtocol.Breakpoint[]; refused?: string; hook: { verified: boolean; message?: string } }> {
    const breakpoints: DebugProtocol.FunctionBreakpoint[] = [...names];
    if (this.state.runtimeErrorArmed) {
      breakpoints.push({ name: RUNTIME_ERROR_FUNCTION });
    }
    let response: DebugProtocol.Response;
    try {
      response = await this.engine.request('setFunctionBreakpoints', { breakpoints });
    } catch (error) {
      this.logger.warn('function breakpoint union not answered', error);
      return { entries: [], refused: errorMessage(error), hook: { verified: false, message: errorMessage(error) } };
    }
    if (!response.success) {
      this.logger.warn(`function breakpoint union refused by the engine: ${response.message ?? 'no message'}`);
      this.state.runtimeErrorBpId = undefined;
      return { entries: [], refused: response.message ?? 'setFunctionBreakpoints refused', hook: { verified: false, message: response.message } };
    }
    // A real engine answers with one entry per breakpoint; a body without them (measured under noDebug
    // refusals, possible from any engine) must not throw its way out of the client's response.
    const body = response.body as Partial<DebugProtocol.SetFunctionBreakpointsResponse['body']> | undefined;
    const answered = body?.breakpoints ?? [];
    const ours = this.state.runtimeErrorArmed ? answered[breakpoints.length - 1] : undefined;
    this.state.runtimeErrorBpId = ours?.id;
    this.logger.info(`runtime-error hook ${this.state.runtimeErrorArmed ? `armed (id ${ours?.id ?? 'unknown'}, verified ${ours?.verified ?? false})` : 'disarmed'}`);
    return { entries: answered.slice(0, names.length), hook: { verified: ours?.verified ?? false, message: ours?.message } };
  }

  /** Preserve the withheld marker through the core's launch and attach warnings. */
  private conditionRefusal(condition: string | undefined, source?: string, line?: number, procedure?: ReturnType<typeof resolveProcedureName>): string | undefined {
    if (!condition) return undefined;
    const parsed = parseCobolBreakpointCondition(condition, this.state.breakpoints.nativeExpressions);
    if (parsed.kind !== 'cobol') return undefined;
    this.state.ensureManifests();
    const registry = this.state.registry;
    const prefix = WITHHELD_BREAKPOINT_PREFIX + 'CodeLLDB): COBOL condition "' + quotedCondition(condition) + '". ';
    if (!registry.programCount) return prefix + 'missing symbol manifest. Provide sources or manifestDirs, or use /nat.';
    if (procedure && !procedure.ok) {
      return prefix + (procedure.reason === 'not-cobol' ? 'C symbols require /nat or /py' : procedure.message);
    }
    const candidates = procedure?.ok ? [procedure.entry] : registry.programsBySource(source);
    if (!candidates.length) return prefix + 'no symbol manifest for ' + source + '. Provide sources or manifestDirs.';
    const owners = candidates.length === 1 ? candidates : candidates.filter(entry => {
      const id = registry.sourceIdByPath(entry, source!);
      return id !== undefined && (entry.program.procedure.statements.some(s => s.sourceFileId === id && s.line === line)
        || registry.procedureAt(entry, id, line!).paragraph !== undefined);
    });
    if (owners.length !== 1) return prefix + 'cannot identify a unique program for this line';
    try {
      validateOperands(registry, owners[0], parsed.groups);
    } catch (error) {
      return prefix + errorMessage(error);
    }
    return undefined;
  }

  private validConditions(request: DebugProtocol.Request, entries: { condition?: string }[], hasPath = true): boolean {
    for (const { condition } of entries) {
      if (condition === undefined) continue;
      const parsed = parseCobolBreakpointCondition(condition, this.state.breakpoints.nativeExpressions);
      if (parsed.kind === 'invalid' || (!hasPath && parsed.kind === 'cobol')) {
        this.client.send(errorResponse(request, parsed.kind === 'invalid' ? parsed.reason : 'COBOL condition requires a source path: ' + quotedCondition(condition)));
        return false;
      }
    }
    return true;
  }

  /**
   * Function breakpoints, COBOL-shaped: a paragraph, section or PROGRAM-ID name becomes a
   * source breakpoint on its first statement, sent in the union with the client's own line
   * breakpoints of that file (see BreakpointTable) and reported under a shim id; a C symbol
   * (`HELLO_`, `cob_runtime_error`) still goes to the engine as a function breakpoint. The
   * response keeps the client's order.
   */
  private onSetFunctionBreakpoints(request: DebugProtocol.Request): void {
    const args = this.argsOf<DebugProtocol.SetFunctionBreakpointsArguments>(request);
    const user = args.breakpoints ?? [];
    if (!this.validConditions(request, user)) return;
    this.serve(request, async (output) => {
      this.state.ensureManifests();
      const table = this.state.breakpoints;
      const affected = new Set(table.clearFunctionBreakpoints());
      type Slot =
        | { kind: 'cobol'; record: FunctionBreakpointRecord }
        | { kind: 'engine'; index: number }
        | { kind: 'failed'; message: string };
      const layout: Slot[] = [];
      const engineNames: DebugProtocol.FunctionBreakpoint[] = [];
      for (const bp of user) {
        const resolved = resolveProcedureName(this.state.registry, bp.name);
        const refusal = this.conditionRefusal(bp.condition, undefined, undefined, resolved);
        if (refusal) {
          layout.push({ kind: 'failed', message: refusal });
        } else if (resolved.ok) {
          const record = table.addFunctionBreakpoint(bp.name, resolved.path, resolved.line, resolved.description, bp.condition);
          affected.add(normalisePath(resolved.path));
          layout.push({ kind: 'cobol', record });
          this.logger.info(`function breakpoint ${bp.name} -> ${resolved.description} at ${resolved.path}:${resolved.line}`);
        } else if (resolved.reason === 'not-cobol') {
          layout.push({ kind: 'engine', index: engineNames.length });
          engineNames.push(withEngineCondition(bp));
        } else {
          layout.push({ kind: 'failed', message: resolved.message });
          this.logger.warn(`function breakpoint ${bp.name}: ${resolved.message}`);
          // The policy pins function breakpoints as binding late (a module paragraph binds
          // on load), which also mutes the core's launch warning: say it here instead.
          output({ category: 'console', output: `COBOL function breakpoint "${bp.name}": ${resolved.message}\n` });
        }
      }
      this.state.userFunctionBps = engineNames;
      for (const key of affected) {
        await this.resendFile(key);
      }
      const union = await this.sendEngineFunctionBreakpoints(engineNames);
      const breakpoints: DebugProtocol.Breakpoint[] = layout.map((slot) => {
        switch (slot.kind) {
          case 'cobol': {
            const { record } = slot;
            const bound = `${path.basename(record.path)}:${record.line}`;
            const note = record.note ? `; ${record.note}` : '';
            // Preserve the engine's zero count for the policy, including whether
            // CodeLLDB had located the paragraph before address resolution.
            const zero = record.locationFound !== undefined;
            const message = record.verified ? `${record.description} -> ${bound}${note}` : `${record.description} -> ${bound}: ${record.message ?? 'not bound by the engine'}${note}`;
            return {
              id: record.id,
              verified: record.verified ?? false,
              ...(zero ? { locationFound: record.locationFound } : {}),
              message: zero ? record.message + note : message,
              line: record.line,
              source: { name: path.basename(record.path), path: record.path }
            };
          }
          case 'engine':
            return union.entries[slot.index] ?? { verified: false, message: union.refused ?? 'no answer from the engine' };
          case 'failed':
            return { verified: false, message: slot.message };
        }
      });
      return okResponse(request, { breakpoints });
    });
  }

  /**
   * The client's line breakpoints for a file, sent as the union with the shim's own lines
   * there (function breakpoints, temporary stops); the client sees only its entries back.
   */
  private onSetBreakpoints(request: DebugProtocol.Request): void {
    const args = this.argsOf<DebugProtocol.SetBreakpointsArguments>(request);
    if (!this.validConditions(request, args.breakpoints ?? [], !!args.source?.path)) return;
    if (!args.source?.path) {
      this.forward({ ...request, arguments: { ...args, breakpoints: (args.breakpoints ?? []).map(withEngineCondition) } });
      return;
    }
    const requested = args.breakpoints ?? [];
    const refusals = requested.map(bp => this.conditionRefusal(bp.condition, args.source.path, bp.line));
    const send = this.state.breakpoints.setUserBreakpoints(args.source, requested.filter((_, i) => !refusals[i]));
    // Under the file's one spelling (the engine keys its table on the raw path string).
    this.forward(
      { ...request, arguments: { ...args, source: send.args.source, breakpoints: send.args.breakpoints } },
      {
        transform: (response) => {
          const body = response.body as DebugProtocol.SetBreakpointsResponse['body'] | undefined;
          if (response.success && body && Array.isArray(body.breakpoints)) {
            const accepted = this.recordLineAnswers(send.key, body.breakpoints);
            let index = 0;
            body.breakpoints = refusals.map(message => message ? { verified: false, message } : accepted[index++]);
          } else if (!response.success) {
            this.state.breakpoints.recordRefusal(send.key, response.message);
          }
          return response;
        }
      }
    );
  }

  // Normalize before the table appends condition notes or replaces the
  // engine message with a paragraph description (#1514).
  private recordLineAnswers(key: string, answers: DebugProtocol.Breakpoint[]): DebugProtocol.Breakpoint[] {
    return this.state.breakpoints.recordResponse(key, answers.map(normalizeLldbBreakpoint));
  }

  /** Re-send one file's union after the shim's own lines there changed. */
  private async resendFile(key: string): Promise<void> {
    const send = this.state.breakpoints.engineSendFor(key);
    try {
      const response = await this.engine.request('setBreakpoints', send.args);
      const body = response.body as DebugProtocol.SetBreakpointsResponse['body'] | undefined;
      if (response.success && body && Array.isArray(body.breakpoints)) {
        this.recordLineAnswers(key, body.breakpoints);
      } else {
        this.state.breakpoints.recordRefusal(key, response.message ?? 'setBreakpoints refused');
        this.logger.warn(`setBreakpoints for ${send.args.source.path ?? key} refused: ${response.message ?? 'no message'}`);
      }
    } catch (error) {
      this.state.breakpoints.recordRefusal(key, errorMessage(error));
      this.logger.warn(`setBreakpoints for ${send.args.source.path ?? key} not answered`, error);
    }
  }

  private warnedRegeneratedLine = false;
  private statementTimeoutGeneration?: number;

  private async onStackTrace(request: DebugProtocol.Request, output: EmitOutput): Promise<DebugProtocol.Response | { forward: DebugProtocol.Request }> {
    const args = this.argsOf<DebugProtocol.StackTraceArguments>(request);
    if (this.state.registry.programCount === 0) return { forward: request };
    const generation = this.state.generation;
    // DAP pages refer to the logical stack. Asking the engine for the client's
    // page first loses PERFORM frames above it and shifts every later offset.
    const response = await this.state.memoise(`logical-stack:${args.threadId}:${JSON.stringify(args.format ?? {})}`, async () => {
      // CodeLLDB treats an explicit zero as an empty page. Omit levels for its
      // complete native stack, then apply the client's page to the logical stack.
      const engineArgs = { ...args, startFrame: 0 };
      delete engineArgs.levels;
      const response = await this.engine.request('stackTrace', engineArgs);
      const body = response.body as DebugProtocol.StackTraceResponse['body'] | undefined;
      if (!response.success || !body || !Array.isArray(body.stackFrames) || generation !== this.state.generation) return response;
      this.state.lastThreadId = args.threadId;
      const statements = await readRuntimeStatements(this.engine, this.state, body.stackFrames, (message, timeout) => {
        if (this.warnedRegeneratedLine) return;
        // A single slow stop must not spend the session's warning.
        if (timeout && (this.statementTimeoutGeneration === undefined || this.statementTimeoutGeneration === generation)) {
          this.statementTimeoutGeneration = generation;
          return;
        }
        this.warnedRegeneratedLine = true;
        output({ category: 'console', output: message + '\n' });
      });
      if (generation !== this.state.generation) return response;
      annotateStackFrames(this.state, body.stackFrames, args.threadId, 0, statements);
      const nativeCount = body.totalFrames ?? body.stackFrames.length;
      const inserted = await insertPerformFrames(this.engine, this.state, this.logger, args.threadId, body.stackFrames);
      body.totalFrames = nativeCount + inserted;
      if (generation === this.state.generation) this.state.deepFetched.add(args.threadId);
      return response;
    });
    if (generation !== this.state.generation) return errorResponse(request, 'Stack became stale (program has resumed)');
    if (!response.success) return errorResponse(request, response.message ?? 'stackTrace failed');
    const body = response.body as DebugProtocol.StackTraceResponse['body'] | undefined;
    if (!body || !Array.isArray(body.stackFrames)) return errorResponse(request, 'Engine returned no stack frames');
    const start = Math.max(0, args.startFrame ?? 0);
    const end = args.levels && args.levels > 0 ? start + args.levels : undefined;
    return okResponse(request, { ...body, stackFrames: body.stackFrames.slice(start, end) });
  }

  /** The cached frame, refetching the stack once when this generation has not seen a `stackTrace` yet. */
  private async ensureFrame(frameId: number): Promise<CachedFrame | undefined> {
    const cached = this.state.frame(frameId);
    if (cached || this.state.lastThreadId === undefined) {
      return cached;
    }
    await this.fetchStack(this.state.lastThreadId, WALK_UP_STACK_LEVELS);
    return this.state.frame(frameId);
  }

  /** Internal `stackTrace`, annotated and cached; the raw frames are returned for callers that need the engine's view. */
  private async fetchStack(threadId: number, levels: number): Promise<DebugProtocol.StackFrame[] | undefined> {
    if (this.inactive) return undefined;
    const generation = this.state.generation;
    try {
      const response = await this.engine.request('stackTrace', { threadId, startFrame: 0, levels });
      if (this.inactive || generation !== this.state.generation) return undefined;
      const body = response.body as DebugProtocol.StackTraceResponse['body'] | undefined;
      if (!response.success || !body || !Array.isArray(body.stackFrames)) {
        return undefined;
      }
      const raw = body.stackFrames.map((frame) => ({ ...frame, source: frame.source ? { ...frame.source } : undefined }));
      annotateStackFrames(this.state, body.stackFrames, threadId, 0);
      if (levels >= WALK_UP_STACK_LEVELS) {
        this.state.deepFetched.add(threadId);
      }
      return raw;
    } catch (error) {
      this.logger.warn('internal stackTrace failed', error);
      return undefined;
    }
  }

  private async onScopes(request: DebugProtocol.Request): Promise<DebugProtocol.Response | { forward: DebugProtocol.Request; transform?: ForwardMeta['transform'] }> {
    const args = this.argsOf<DebugProtocol.ScopesArguments>(request);
    const frame = this.state.registry.programCount > 0 ? await this.ensureFrame(args.frameId) : undefined;
    if (!frame) {
      return { forward: request, transform: (response) => this.checkRefBand(response) };
    }
    // A frame outside COBOL — paused in libcob or C$SLEEP after an attach, in the
    // runtime-error hook, in a C helper — shows the data division of the nearest COBOL
    // program up the stack (the same walk `evaluate` does), under names that say whose
    // it is. Only a stack with no COBOL frame above falls through to the engine.
    const anchor = frame.isCobol && frame.program ? { frame } : await this.anchorFrame(args.frameId);
    const entry = anchor?.frame.program;
    if (!anchor || !entry) {
      return { forward: request, transform: (response) => this.checkRefBand(response) };
    }
    const cobolFrame = anchor.frame;
    // Named by paragraph and distance, not by index: the client's stack view hides
    // internal frames, so an absolute frame number would name a frame it never showed.
    const distance = cobolFrame.index - frame.index;
    const suffix = cobolFrame.id === frame.id
      ? ''
      : ` of ${entry.program.programId} (${cobolFrame.paragraph ?? cobolFrame.section ?? cobolFrame.label}, ${distance} frame${distance === 1 ? '' : 's'} up)`;
    const scopes: DebugProtocol.Scope[] = [];
    for (const section of COBOL_SECTIONS) {
      const roots = this.state.registry.rootsOf(entry, section);
      if (roots.length === 0 && section !== 'WORKING-STORAGE') {
        continue;
      }
      scopes.push({
        name: `${section}${suffix}`,
        // Addresses are evaluated in the COBOL frame: its compilation unit owns the statics
        // (a synthesised PERFORM frame reads them in the real frame behind it).
        variablesReference: this.state.allocRef({ kind: 'section', frameId: engineFrameId(cobolFrame), program: entry, section }),
        namedVariables: roots.length,
        expensive: false
      });
    }
    if (this.state.options.engineScopes) {
      try {
        const response = this.checkRefBand(await this.engine.request('scopes', { ...args, frameId: engineFrameId(frame) }));
        const body = response.body as DebugProtocol.ScopesResponse['body'] | undefined;
        if (response.success && body && Array.isArray(body.scopes)) {
          scopes.push(...body.scopes);
        }
      } catch (error) {
        this.logger.warn('engine scopes unavailable', error);
      }
    }
    return okResponse(request, { scopes });
  }

  private onVariables(request: DebugProtocol.Request): void {
    const args = this.argsOf<DebugProtocol.VariablesArguments>(request);
    if (!this.state.isShimRef(args.variablesReference)) {
      this.forward(request, { transform: (response) => this.checkRefBand(response) });
      return;
    }
    this.serve(request, async () => {
      const lookup = this.state.lookupRef(args.variablesReference);
      if (!lookup.ok) {
        return errorResponse(request, 'Variables reference is stale (program has resumed)');
      }
      const variables = await this.variables.listRef(lookup.ref, args);
      return okResponse(request, { variables });
    });
  }

  private onEvaluate(request: DebugProtocol.Request): void {
    const args = this.argsOf<DebugProtocol.EvaluateArguments>(request);
    const expression = (args.expression ?? '').trim();
    // A synthesised PERFORM frame (perform-stack.ts) is read in the real frame behind it:
    // the engine would silently evaluate an unknown frame id in its selected frame.
    const cachedFrame = args.frameId !== undefined ? this.state.frame(args.frameId) : undefined;
    const engineArgs: DebugProtocol.EvaluateArguments = cachedFrame?.evalFrameId !== undefined ? { ...args, frameId: cachedFrame.evalFrameId } : args;
    request = { ...request, arguments: engineArgs };
    if (NATIVE_EVALUATE_PREFIX.test(expression)) {
      this.forward(request, { transform: (response) => this.checkRefBand(response) });
      return;
    }
    this.serve(request, async () => {
      const anchor = await this.anchorFrame(args.frameId);
      const outcome = anchor
        ? await this.evaluator.evaluate(expression, anchor.frame)
        : ({ kind: 'forward', reason: `'${expression}' has no COBOL frame to resolve against` } as const);
      switch (outcome.kind) {
        case 'response':
          if (anchor?.note) {
            outcome.body.result += anchor.note;
          }
          return okResponse(request, outcome.body);
        case 'error':
          return errorResponse(request, outcome.message);
        case 'forward':
          return {
            forward: request,
            transform: (response: DebugProtocol.Response) => {
              if (response.success) {
                return this.checkRefBand(response);
              }
              return errorResponse(
                request,
                `${outcome.reason} and native evaluation failed: ${response.message ?? 'unknown engine error'}. Use /nat for C expressions.`
              );
            }
          };
      }
    });
  }

  /**
   * The COBOL frame an expression is resolved in: the requested frame itself, or — when the
   * stop is inside libcob or generated C — the nearest COBOL frame up the cached stack, in
   * which case the result says so.
   */
  private async anchorFrame(frameId: number | undefined): Promise<{ frame: CachedFrame; note: string } | undefined> {
    if (this.state.registry.programCount === 0) {
      // No manifest: no frame can be COBOL, so there is nothing to walk up to.
      return undefined;
    }
    let frame: CachedFrame | undefined;
    if (frameId !== undefined) {
      frame = await this.ensureFrame(frameId);
      if (!frame) {
        return undefined;
      }
      if (frame.isCobol) {
        return { frame, note: '' };
      }
    } else if (this.state.lastThreadId === undefined) {
      return undefined;
    } else if (this.state.framesOfThread(this.state.lastThreadId).length === 0) {
      await this.fetchStack(this.state.lastThreadId, WALK_UP_STACK_LEVELS);
    }
    const threadId = frame?.threadId ?? this.state.lastThreadId;
    if (threadId === undefined) {
      return undefined;
    }
    const startIndex = frame ? frame.index + 1 : 0;
    const nearestCobol = (): CachedFrame | undefined =>
      this.state.framesOfThread(threadId).find((f) => f.index >= startIndex && f.isCobol);
    let nearest = nearestCobol();
    if (!nearest && !this.state.deepFetched.has(threadId)) {
      // The client may have fetched only the top of the stack (get_local_variables asks for
      // one frame): the COBOL frame it is inside of is further down. Fetch deeper once per
      // thread and generation; a stack that has none stays known to have none.
      await this.fetchStack(threadId, WALK_UP_STACK_LEVELS);
      nearest = nearestCobol();
    }
    if (!nearest) {
      return undefined;
    }
    // Named like the walk-up scopes: by label and distance, not by an engine frame index the
    // client's filtered stack view never showed.
    const distance = nearest.index - (frame?.index ?? 0);
    return { frame: nearest, note: ` (evaluated in ${nearest.label}, ${distance} frame${distance === 1 ? '' : 's'} up)` };
  }

  private onExceptionInfo(request: DebugProtocol.Request): void {
    const last = this.state.lastRuntimeError;
    if (!last || last.gen !== this.state.generation) {
      this.forward(request);
      return;
    }
    const message = last.text ?? 'COBOL runtime error';
    this.client.send(
      okResponse(request, {
        exceptionId: COBOL_RUNTIME_ERROR_FILTER,
        description: message,
        breakMode: 'always',
        details: { message }
      })
    );
  }

  private onDataOperation(request: DebugProtocol.Request): void {
    const args = this.argsOf<{ variablesReference?: number; name?: string; expression?: string }>(request);
    const touchesShimRef = args.variablesReference !== undefined && this.state.isShimRef(args.variablesReference);
    const text = args.expression ?? (args.variablesReference === undefined ? args.name : undefined);
    const namesCobol = text !== undefined && parseCobolExpression(text) !== undefined;
    if (touchesShimRef || namesCobol) {
      this.client.send(errorResponse(request, 'Not supported for COBOL data items yet'));
      return;
    }
    this.forward(request);
  }

  /** Engine refs must stay below the shim band; one inside it would be misrouted to the manifest. */
  private checkRefBand(response: DebugProtocol.Response): DebugProtocol.Response {
    const body = response.body as
      | { variables?: Array<{ variablesReference?: number }>; scopes?: Array<{ variablesReference?: number }>; variablesReference?: number }
      | undefined;
    if (!response.success || !body) {
      return response;
    }
    const refs: number[] = [];
    for (const list of [body.variables, body.scopes]) {
      for (const entry of list ?? []) {
        if (typeof entry.variablesReference === 'number') {
          refs.push(entry.variablesReference);
        }
      }
    }
    if (typeof body.variablesReference === 'number') {
      refs.push(body.variablesReference);
    }
    const collision = refs.find((ref) => this.state.isShimRef(ref));
    if (collision !== undefined) {
      const message = `REF_BAND_COLLISION: engine variablesReference ${collision} (${response.command}) is inside the shim band`;
      this.logger.error(message);
      if (this.state.options.refCheck === 'strict') {
        this.hooks.onFatal(message);
      }
    }
    return response;
  }

  // ---------------------------------------------------------------- stepping

  /**
   * One client step = one engine step plus as many engine `next`s as it takes to land on a
   * COBOL statement: a raw `next` stops on every generated-C line between two statements,
   * and `stepIn` walks the callee's entry wrapper and its DATA DIVISION initialisation before
   * the first PROCEDURE DIVISION line. The client sees one response and one final `stopped`.
   *
   * PERFORM awareness (M3): libcob keeps the PERFORM stack in the program's frame
   * (perform-frames.ts). `next` compares each COBOL landing's PERFORM depth with the
   * origin's — a deeper landing means the statement entered a performed range, so the shim
   * arms an instruction breakpoint on that range's return address, resumes, and walks on
   * from the return, however the PERFORM was reached (an IF branch, an inline loop, a
   * copybook) and once per iteration of a PERFORM … TIMES/UNTIL. `stepOut` inside a range
   * arms the range's own return and is done at a shallower landing. `stepIn` is the plain
   * walk: it enters the paragraph.
   */
  private onStep(request: DebugProtocol.Request): void {
    const args = this.argsOf<DebugProtocol.NextArguments>(request);
    if (this.stepLoop) {
      this.logger.warn(`${request.command} while a step loop is active; forwarding without a loop`);
      this.resumeAfterDisarming(request);
      return;
    }
    const reply = this.client.reserve();
    const loop: StepLoop = {
      owner: this.returnStop, threadId: args.threadId, command: request.command, planning: true, queued: [],
      // A competing client command must not wait behind a blocked planning read.
      cancelReply: () => reply.resolve(this.inactive ? null : errorResponse(request, 'Step cancelled before execution'))
    };
    this.stepLoop = loop;
    void this.startStepLoop(loop, request, reply);
  }

  private async startStepLoop(loop: StepLoop, request: DebugProtocol.Request, reply: OutputSlot): Promise<void> {
    try {
      await this.planAndRunStep(loop, request, reply);
    } catch (error) {
      reply.resolve(errorResponse(request, errorMessage(error)));
      this.logger.error('COBOL step failed', error);
    } finally {
      if (!this.inactive) await finishStep(loop);
      this.note({ step: 'end', command: loop.command, aborted: loop.aborted, inactive: this.inactive, queued: loop.queued.length });
      this.stepLoop = undefined;
      // Stops still awaiting a decision go back to ordinary stop handling.
      for (const signal of loop.queued) {
        if (signal.kind === 'stopped') signal.finish('unhandled');
      }
      loop.queued.length = 0;
    }
  }

  private async planAndRunStep(loop: StepLoop, request: DebugProtocol.Request, reply: OutputSlot): Promise<void> {
    // Pay prior debt once. A failed new arm performs its own cleanup.
    await loop.owner.beforeResume();
    const originStack = loop.aborted ? undefined : await this.fetchStack(loop.threadId, 4);
    const origin = originStack?.[0];
    if (this.inactive) return;
    if (origin && !loop.aborted) {
      const cached = this.state.frame(origin.id);
      const mapped = cached?.remappedFromC && cached.program?.statementMode ? cached : undefined;
      loop.origin = {
        path: mapped?.sourcePath ?? origin.source?.path, line: mapped?.line ?? origin.line,
        name: origin.name, below: namesBelow(originStack!)
      };
      try {
        loop.plan = await this.planPerformStep(loop, origin.id);
      } catch (error) {
        this.logger.warn('PERFORM-aware step planning failed; stepping statement by statement', error);
        await loop.owner.disarm();
      }
    }
    if (loop.aborted || this.inactive) {
      if (loop.aborted === 'stop') reply.resolve(okResponse(request, {}));
      return;
    }
    loop.planning = false;
    loop.cancelReply = undefined;
    this.note({
      step: 'start', command: request.command, threadId: loop.threadId, origin: loop.origin,
      plan: loop.plan && { kind: loop.plan.kind, depth: loop.plan.depth, escapeWatch: loop.plan.escapeWatch !== undefined, performLine: loop.plan.performLine }
    });
    // Keep the request's queue position through the first engine response. A
    // translated stepOut must answer as stepOut, even when the engine ran next.
    const translated = loop.plan?.kind === 'out';
    const command = translated ? (loop.plan?.escapeWatch ? 'next' : 'continue') : request.command;
    const args = translated ? { threadId: loop.threadId } : request.arguments;
    const responded = this.engine.request(command, args, translated ? undefined : NATIVE_STEP_TIMEOUT_MS).then(response => {
      const result = translated
        ? response.success ? okResponse(request, {}) : errorResponse(request, response.message ?? 'continue refused')
        : { ...response, request_seq: request.seq };
      reply.resolve(result);
      return result;
    }, error => {
      const result = errorResponse(request, !translated && error instanceof EngineTimeoutError
        ? `The engine did not answer in ${NATIVE_STEP_TIMEOUT_MS / 1000} s. The program may be running.`
        : errorMessage(error));
      reply.resolve(result);
      return result;
    });
    await this.runStepLoop(loop, responded);
  }

  /**
   * The PERFORM depth the step starts at and, for `stepOut`, the armed return of the range
   * it leaves. No plan for `stepIn`, for a frame that is not a cobc body frame or has no
   * `frame_ptr` (no DWARF), or for `stepOut` outside any PERFORM — that one is the engine's
   * stepOut, leaving the program.
   */
  private async planPerformStep(loop: StepLoop, frameId: number): Promise<PerformPlan | undefined> {
    if (loop.command === 'stepIn') {
      return undefined;
    }
    const origin = this.state.frame(frameId);
    if (!origin || !origin.isCobol || !origin.program) {
      return undefined;
    }
    const depth = await readPerformDepth(this.engine, origin.id);
    if (depth === undefined || this.inactive || loop.aborted) {
      return undefined;
    }
    const escapeWatch = origin.program.program.controlFlow?.hasGoto || origin.program.program.procedure.statements.some(statement => statement.verb === 'GO TO')
      ? new PerformEscapeWatch(this.engine, origin.program) : undefined;
    if (loop.command === 'stepOut') {
      if (depth === 0) {
        return undefined;
      }
      if (escapeWatch) {
        const callLine = await escapeWatch.callLine(origin.id, depth);
        if (loop.aborted) return undefined;
        // A step starting on GO TO can jump straight back to its caller's PERFORM.
        // Record that we were inside the range before judging that first destination.
        await escapeWatch.inspect(origin.id, depth, origin.remappedFromC?.line);
        if (loop.aborted) return undefined;
        const mapped = callLine === undefined ? undefined : this.state.registry.mapGeneratedLine(origin.program, callLine);
        const address = mapped ? undefined : await readReturnAddress(this.engine, origin.id, depth);
        const through = address === undefined ? undefined : await readPerformThrough(this.engine, origin.id, depth);
        const performLine = mapped ? { path: mapped.source.path, line: mapped.line }
          : address === undefined ? undefined : await this.performLineOf(origin, address, through);
        return { kind: 'out', depth, origin, returning: false, cycles: 0, performLine, escapeWatch };
      }
      const armed = await this.armReturnStop(loop, origin.id, depth);
      if (armed === undefined || loop.aborted) {
        return undefined;
      }
      const through = await readPerformThrough(this.engine, origin.id, depth);
      if (loop.aborted) return undefined;
      const performLine = await this.performLineOf(origin, armed, through);
      this.logger.info(`stepOut at ${origin.label} (PERFORM depth ${depth}): running to the range's return${performLine ? ` (PERFORM at line ${performLine.line})` : ''}`);
      return { kind: 'out', depth, origin, returning: false, cycles: 0, performLine };
    }
    const performLine = origin.sourcePath !== undefined && origin.line !== undefined ? { path: origin.sourcePath, line: origin.line } : undefined;
    return { kind: 'over', depth, origin, returning: false, cycles: 0, performLine, escapeWatch };
  }

  /**
   * The COBOL statement a performed range returns to: the PERFORM that runs it —
   * the manifest's call site for the entry's THRU label, the return address
   * through the line map only as the fallback (issue #1034; the same reading
   * the stack frames give).
   */
  private async performLineOf(origin: CachedFrame, returnAddress: bigint, labelId?: number): Promise<{ path: string; line: number } | undefined> {
    if (this.inactive) return undefined;
    const entry = origin.program;
    if (!entry) {
      return undefined;
    }
    try {
      const statement = await performStatementOf(this.engine, this.state, entry, origin.id, returnAddress, labelId);
      const source = statement ? this.state.registry.sourceById(entry, statement.fileId) : undefined;
      return statement && source ? { path: source.path, line: statement.line } : undefined;
    } catch (error) {
      this.logger.warn('PERFORM statement of the range unavailable', error);
    }
    return undefined;
  }

  /** Recursive PERFORMs can reuse a depth with a different return address. */
  private async armReturnStop(loop: StepLoop, frameId: number, depth: number): Promise<bigint | undefined> {
    try {
      const address = await readReturnAddress(this.engine, frameId, depth);
      if (address === undefined) {
        this.logger.warn(`PERFORM return address of frame_stack[${depth}] unavailable`);
      } else if (!this.inactive && !loop.aborted && await loop.owner.arm(address)) {
        return address;
      }
    } catch (error) {
      this.logger.warn('PERFORM return breakpoint unavailable', error);
    }
    return undefined;
  }

  /** A client resume/step while a PERFORM-aware step is in flight: its return stop is dropped before the request goes out. */
  private resumeAfterDisarming(request: DebugProtocol.Request): void {
    if (!this.stepLoop && !this.returnStop.present) {
      this.forward(request);
      return;
    }
    this.logger.info(`${request.command} during a PERFORM-aware step: its return stop is dropped`);
    const loop = this.stepLoop;
    this.abortStepLoop();
    this.serve(request, async () => {
      if (loop) await finishStep(loop);
      else await this.returnStop.cleanup();
      return { forward: request };
    });
  }

  /** Describe a landing after running a range. The presenter handles cleanup. */
  private describeLanding(loop: StepLoop, body: StoppedBody, landing: DebugProtocol.StackFrame | undefined): void {
    const plan = loop.plan;
    if (!plan) {
      return;
    }
    if (body.description || (plan.kind === 'over' && plan.cycles === 0)) {
      return;
    }
    const origin = plan.origin;
    const performer = origin.paragraph ?? origin.section ?? origin.program?.program.programId ?? origin.label;
    const landed = landing ? this.state.frame(landing.id) : undefined;
    const where = landed?.paragraph ?? landed?.section ?? landed?.label ?? 'the performer';
    body.reason = 'step';
    delete body.hitBreakpointIds;
    const times = plan.cycles > 1 ? ` (${plan.cycles} times through the performed range)` : '';
    body.description = plan.kind === 'over'
      ? `stepped over the PERFORM at ${origin.sourcePath ? path.basename(origin.sourcePath) : '?'}:${origin.line ?? '?'}${times}`
      : `returned from ${performer} to ${where}${times}`;
  }

  private swallowContinued = 0;

  private note(payload: Record<string, unknown>): void {
    this.env.trace?.note(payload);
  }

  /** At a disconnect: what the engine still owes, where the step loop is, what the client queue holds. */
  private noteSnapshot(command: string): void {
    if (!this.env.trace?.enabled) return;
    const loop = this.stepLoop;
    this.note({
      snapshot: command,
      engine: this.engine.pendingSnapshot(),
      clientQueue: this.client.queueSnapshot(),
      stepLoop: loop && { command: loop.command, planning: loop.planning, aborted: loop.aborted, waiting: loop.waiter !== undefined, queued: loop.queued.length, plan: loop.plan?.kind },
      returnStop: this.returnStop.present
    });
  }

  /** Resolve conditional targets once per stop, before either resume or step handling. */
  private async filterConditions(body: StoppedBody, active: Map<number, SentEntry>): Promise<boolean> {
    const hits = body.hitBreakpointIds ?? [];
    const table = this.state.breakpoints;
    if (!hits.some(id => table.rolesOf(id)?.targets)) return true;
    try {
      const top = body.threadId === undefined ? undefined : (await this.fetchStack(body.threadId, 1))?.[0];
      const anchor = top && await this.anchorFrame(top.id);
      if (!anchor) throw new Error('no COBOL frame available');
      const evaluate = conditionEvaluator(this.evaluator, anchor.frame);
      for (const id of hits) {
        const entry = table.rolesOf(id);
        if (entry?.targets) active.set(id, await matchingRoles(entry, evaluate));
      }
      body.hitBreakpointIds = hits.filter(id => {
        const roles = active.get(id);
        return !roles || roles.user || roles.fnIds.length > 0;
      });
      return true;
    } catch (error) {
      active.clear();
      body.description = 'COBOL breakpoint condition failed: ' + errorMessage(error);
      return false;
    }
  }

  /** CodeLLDB can answer pause by repeating the current stop, including its private ids. */
  private markPaused(body: StoppedBody, description?: string): void {
    body.reason = 'pause';
    delete body.hitBreakpointIds;
    if (description) body.description = description;
    else delete body.description;
  }

  /**
   * Logpoints (M3): a stop on lines the client asked only to log at emits the interpolated
   * messages as `output` events and resumes the program; the client never sees the stop.
   * Mixed hits (a pausing breakpoint on the same stop) log and pause. A stop that answers a
   * client `pause` is the pause's, not a logpoint's: shown as a pause, never resumed.
   * Returns true when the stop was consumed.
   */
  private async logAndResume(output: EmitOutput, body: StoppedBody, context: StopContext, active: Map<number, SentEntry>): Promise<boolean> {
    const table = this.state.breakpoints;
    const original = body.hitBreakpointIds ?? [];
    const conditional = original.some(id => table.rolesOf(id)?.targets);
    if (!conditional && !table.logMessagesOf(original).length) return false;
    if (context.pausePending) {
      this.markPaused(body, conditional ? 'Paused' : LOGPOINT_PAUSE_DESCRIPTION);
      return false;
    }
    const generation = this.state.generation;
    if (conditional && !(await this.filterConditions(body, active))) return false;
    const hits = body.hitBreakpointIds ?? [];
    if (body.threadId === undefined) return false;
    await this.emitLogpoints(output, body.threadId, hits, active);
    if (body.reason !== 'breakpoint' || (hits.length && !table.isLogpointOnlyHit(hits, active))) {
      return false;
    }
    await this.returnStop.beforeResume();
    if (this.inactive || this.state.generation !== generation || this.state.pausePending) {
      // A newer stop or a pause arrived while the message was evaluated: that one owns the
      // process (the pause is answered by the engine's re-reported stop). This stop is history.
      this.logger.info('breakpoint stop superseded during evaluation; not resumed');
      return true;
    }
    let response: DebugProtocol.Response;
    const resumeFailed = (reason: string): false => {
      // A continued event may have already consumed this credit.
      this.swallowContinued = Math.max(0, this.swallowContinued - 1);
      if (conditional) {
        body.description = 'Could not resume after checking breakpoint conditions: ' + reason;
        if (!hits.length) delete body.hitBreakpointIds;
      }
      this.logger.warn('Automatic resume failed: ' + reason);
      return false;
    };
    try {
      this.swallowContinued += 1;
      response = await this.engine.request('continue', { threadId: body.threadId });
    } catch (error) {
      return resumeFailed(errorMessage(error));
    }
    return response.success || resumeFailed(response.message ?? 'continue refused');
  }

  /** Emit every logpoint message the hit ids carry, `{…}` interpolated in the COBOL frame of the stop. */
  private async emitLogpoints(output: EmitOutput, threadId: number, hits: readonly number[], active: Map<number, SentEntry>): Promise<void> {
    try {
      const messages = this.state.breakpoints.logMessagesOf(hits, active);
      if (messages.length === 0) {
        return;
      }
      const top = (await this.fetchStack(threadId, 1))?.[0];
      for (const { text: message, mcpBreakpointId } of messages) {
        const text = await this.interpolateLogMessage(message, top);
        const body = { category: 'console', output: `${text}\n`, ...(mcpBreakpointId && { data: { mcpBreakpointId } }) };
        output(body);
        this.logger.info(`logpoint: ${text}`);
      }
    } catch (error) {
      // Logging is best effort. The caller must still resume or continue the step.
      this.logger.warn('logpoint output failed', error);
    }
  }

  private async interpolateLogMessage(message: string, top: DebugProtocol.StackFrame | undefined): Promise<string> {
    // The one COBOL logpoint grammar, shared with the COBOL policy's engine guard (issue #1487).
    let out = '';
    for (const part of splitCobolLogMessage(message)) {
      out += part.kind === 'text' ? part.text : await this.evaluateForLog(part.expression, top);
    }
    return out;
  }

  private async evaluateForLog(expression: string, top: DebugProtocol.StackFrame | undefined): Promise<string> {
    const native = async (text: string): Promise<string> => {
      try {
        const response = await this.engine.request('evaluate', { expression: text, frameId: top?.id, context: 'watch' });
        const result = (response.body as { result?: string } | undefined)?.result;
        return response.success && result !== undefined ? result : `<unavailable: ${response.message ?? 'no result'}>`;
      } catch (error) {
        return `<unavailable: ${errorMessage(error)}>`;
      }
    };
    if (NATIVE_EVALUATE_PREFIX.test(expression)) {
      return native(expression);
    }
    const anchor = top ? await this.anchorFrame(top.id) : undefined;
    if (!anchor) {
      return native(expression);
    }
    const outcome = await this.evaluator.evaluate(expression, anchor.frame);
    switch (outcome.kind) {
      case 'response':
        return outcome.body.result;
      case 'error':
        return `<${outcome.message}>`;
      case 'forward': {
        // Not a COBOL data reference: the engine may know it as C. When it does not either,
        // the COBOL reason is the useful one (`WS-NOPE is not a data item of program HELLO`).
        const result = await native(expression);
        return result.startsWith('<unavailable:') ? `<unavailable: ${outcome.reason}>` : result;
      }
    }
  }

  /** Present a stop once, even on handler failure. Never fall back to engine-private ids. */
  private async presentStop(
    event: DebugProtocol.Event,
    { loop, active, failed, returnHit, context }: {
      context?: StopContext;
      loop?: StepLoop;
      active?: Map<number, SentEntry>;
      failed?: boolean;
      returnHit?: { paused: boolean; target: { readonly id?: number } };
    }
  ): Promise<DebugProtocol.Event | null> {
    if (this.inactive) return null;
    const body = (event.body ?? {}) as StoppedBody;
    const entryHit = this.entryStop?.engineId !== undefined && (body.hitBreakpointIds ?? []).includes(this.entryStop.engineId);
    try {
      const owner = loop?.owner ?? this.returnStop;
      if (loop) await finishStep(loop);
      else if (returnHit) await owner.cleanup();
      else await owner.disarm();
      if (returnHit) {
        const landing = loop !== undefined && onStepThread(body, loop);
        this.describeReturnHit(body, owner, landing, returnHit.paused, returnHit.target.id === undefined);
      } else {
        const ids = body.hitBreakpointIds ?? [];
        if (failed && loop && body.reason === 'breakpoint' && this.state.breakpoints.isLogpointOnlyHit(ids, active)) {
          body.reason = 'step';
          delete body.hitBreakpointIds;
        }
        this.presentHits(body, owner, active);
      }
    } catch (error) {
      delete body.hitBreakpointIds;
      this.logger.warn('stop hit translation failed', error);
    }
    if (this.inactive) return null;
    try {
      await this.finishEntryStop(body, entryHit);
    } catch (error) {
      this.logger.warn('entry stop cleanup failed', error);
    }
    try {
      if (context) await this.retargetToCobolThread(body, context);
    } catch (error) {
      this.logger.warn('stop retarget failed', error);
    }
    return this.inactive ? null : event;
  }

  /**
   * A stop as the client sees it: hit ids it knows, plus the function breakpoints on those
   * lines, never the shim's own return stops (a stop that was only one of those is a step's).
   */
  private presentHits(body: StoppedBody, owner: ReturnBreakpoint, active?: Map<number, SentEntry>): void {
    if (body.hitBreakpointIds && body.hitBreakpointIds.length > 0) {
      const foreign = body.hitBreakpointIds.filter((id) => !owner.owns(id));
      if (foreign.length === 0 && body.reason === 'breakpoint') {
        body.reason = 'step';
      }
      const translated = this.state.breakpoints.translateHitIds(foreign, active);
      if (translated.length > 0) {
        body.hitBreakpointIds = translated;
      } else {
        delete body.hitBreakpointIds;
      }
    }
  }

  private async safeDepth(frameId: number): Promise<number | undefined> {
    try {
      return await readPerformDepth(this.engine, frameId);
    } catch (error) {
      this.logger.warn('PERFORM depth unavailable', error);
      return undefined;
    }
  }

  /**
   * Whether an intermediate stop completes the step. A COBOL statement does, unless it is
   * the statement the step started on: a paragraph header line carries two `#line` blocks
   * (Entry, then Paragraph) separated by generated code, so the first `next` from it would
   * otherwise "complete" on the same line — except when walking from a performed range's
   * return, where the origin line is a real landing (a PERFORM … TIMES re-entering the
   * paragraph at its first statement). With manifests loaded, a stop in the generated C
   * `main` with no COBOL program frame above it (`step_out` of the outermost program) has
   * nothing left to reach and is forwarded as it is.
   */
  private stepLanded(loop: StepLoop, top: DebugProtocol.StackFrame, frames: DebugProtocol.StackFrame[]): boolean {
    if (isLandedCobolFrame(this.state, top)) {
      const plan = loop.plan;
      if (plan?.returning) {
        // Walking from a performed range's return: the range's first statement is a landing
        // even when the step started there (a PERFORM … TIMES re-entering it); the PERFORM
        // statement's own line is not — UNTIL/VARYING loops can stop there for their test.
        const performLine = plan.performLine;
        return !(performLine !== undefined && top.line === performLine.line && normalisePath(top.source?.path ?? '') === normalisePath(performLine.path));
      }
      const origin = loop.origin;
      const sameStatement =
        origin !== undefined &&
        top.line === origin.line &&
        top.name === origin.name &&
        (top.source?.path ?? '') === (origin.path ?? '');
      return !sameStatement;
    }
    // `step_out` of the outermost program lands in the generated C `main`, which no step
    // can turn into a COBOL statement: forward that stop instead of stepping to exit.
    return this.state.registry.programCount > 0 && top.name === 'main' && !frames.some((frame) => isCobolProgramFrame(this.state, frame));
  }

  private nextStepSignal(loop: StepLoop): Promise<StepSignal> {
    const queued = loop.queued.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve) => {
      loop.waiter = resolve;
    });
  }

  private deliverStepSignal(signal: StepSignal): void {
    const loop = this.stepLoop;
    if (!loop) {
      return;
    }
    if (signal.kind === 'aborted') {
      loop.abort?.();
    }
    const waiter = loop.waiter;
    if (waiter) {
      loop.waiter = undefined;
      waiter(signal);
    } else {
      loop.queued.push(signal);
    }
  }

  private abortStepLoop(reason: 'stop' | 'cancel' = 'cancel'): void {
    const loop = this.stepLoop;
    if (loop) {
      this.note({ step: 'abort', reason, planning: loop.planning, waiting: loop.waiter !== undefined, queued: loop.queued.length });
      loop.aborted = reason;
      if (reason === 'cancel') loop.cancelReply?.();
      this.deliverStepSignal({ kind: 'aborted' });
    }
  }

  /**
   * A consumed hit (a logpoint, a false condition) is a breakpoint LLDB stopped at, and LLDB
   * drops the thread plan of the command it interrupted. The step goes on as that command:
   * - a `continue` (a performed range run to its armed return) is sent again;
   * - a `next` or `stepOut` the hit cut short is owed: while its frame is below the top (a
   *   CALLed program, its C entry wrapper), recovery `stepOut`s climb back to it; once it is
   *   on top again, an owed `stepOut` is sent again and an owed `next` lets the walk judge the
   *   landing as usual. A consumed hit met by a recovery `stepOut` (one at the return site)
   *   leaves the owed command owed: it is resolved the same way, never dropped;
   * - a `stepIn` enters frames by design, and is judged as usual.
   * The owed command's frame is found by function name and the names of the three frames
   * below it when it was sent: CodeLLDB reports no `totalFrames`, and a caller suspended in a
   * CALL shows its generated-C line, not the COBOL statement (measured on 1.12.3), so neither
   * depth counts nor source positions identify it. When that does not identify one frame (the
   * name more than once in the stack: a RECURSIVE program, one PROGRAM-ID in two modules, a
   * repeated runtime symbol; a frame of that name over different callers; no such frame in a
   * truncated stack, or a possible alias hiding the original below the read limit), the
   * step is not resumed: `lost`, and the stop is shown.
   */
  private recoverStep(consumed: boolean, issued: IssuedStep, owed: IssuedStep[], frames: readonly DebugProtocol.StackFrame[]): StepRecovery {
    if (consumed) {
      if (issued.command === 'continue') {
        return { kind: 'send', command: 'continue', recovery: false };
      }
      if (!issued.recovery && (issued.command === 'next' || issued.command === 'stepOut')) {
        owed.push(issued);
      }
    }
    while (owed.length > 0) {
      const target = owed[owed.length - 1];
      const at = this.locateStepFrame(frames, target);
      if (typeof at === 'string') {
        if (at === 'gone') {
          // Returned past its frame: an owed stepOut has left it, an owed next is judged.
          owed.pop();
          continue;
        }
        owed.length = 0;
        return { kind: 'lost', reason: at };
      }
      if (at > 0) {
        return { kind: 'send', command: 'stepOut', recovery: true };
      }
      owed.pop();
      if (target.command === 'stepOut') {
        return { kind: 'send', command: 'stepOut', recovery: false };
      }
      return { kind: 'judge' };
    }
    return { kind: 'judge' };
  }

  /** Where the frame an owed command was sent from is now: its index, `gone`, or why it cannot be told. */
  private locateStepFrame(frames: readonly DebugProtocol.StackFrame[], target: IssuedStep): number | 'gone' | string {
    const name = target.frame;
    if (name === undefined || frames.length === 0) {
      return 'the frame the step was sent from is unknown';
    }
    const named = frames.flatMap((frame, i) => (frame.name === name ? [i] : []));
    const truncated = frames.length >= WALK_UP_STACK_LEVELS;
    if (named.length > 1) {
      return `the frame it was sent from (${name}) occurs ${named.length} times in the stack`;
    }
    if (named.length === 0) {
      return truncated ? `the frame it was sent from (${name}) is not within the first ${WALK_UP_STACK_LEVELS} frames` : 'gone';
    }
    // Even a unique visible match with all three callers can be an alias:
    // CodeLLDB gives no totalFrames to rule out another activation below the read.
    if (truncated) {
      return `the first ${WALK_UP_STACK_LEVELS} frames cannot establish a unique activation of ${name}`;
    }
    const at = named[0];
    const recorded = target.below ?? [];
    const now = namesBelow(frames, at);
    if (now.length !== recorded.length || recorded.some((n, k) => n !== now[k])) {
      return `the only frame named ${name} has different callers from the one the step was sent from`;
    }
    return at;
  }

  /**
   * The judging loop. Two counters bound it: `walk`, engine stops since the last COBOL
   * landing (a runaway generated-C walk), reset at every landing; and the plan's `cycles`,
   * performed-range returns waited for (one per loop iteration). A logpoint service counts
   * towards neither.
   */
  private async runStepLoop(loop: StepLoop, responded: Promise<DebugProtocol.Response>): Promise<void> {
    // The engine command in flight and the frame it was issued from: first the client's own
    // (or the stepOut plan's), then each one the loop sends.
    let issued: IssuedStep = {
      command: loop.plan?.kind === 'out' ? (loop.plan.escapeWatch ? 'next' : 'continue') : loop.command,
      frame: loop.origin?.name,
      below: loop.origin?.below
    };
    const owed: IssuedStep[] = [];
    let recoverySend = false;
    const active = new Map<number, SentEntry>();
    const aborted = new Promise<undefined>((resolve) => {
      loop.abort = () => resolve(undefined);
    });
    const response = await Promise.race([responded, aborted]);
    this.note({ step: 'responded', command: issued.command, success: response?.success, aborted: loop.aborted, inactive: this.inactive });
    if (this.inactive || loop.aborted || !response || !response.success) return;
    let walk = 0;
    for (;;) {
      const signal = await this.nextStepSignal(loop);
      if (signal.kind === 'aborted') {
        this.note({ step: 'signal', kind: 'aborted', aborted: loop.aborted });
        return;
      }
      loop.planning = true;
      let decision: StepDecision = 'consume';
      let sent: string | undefined;
      try {
        if (this.inactive) return;
        const { event, output, context } = signal;
        const body = event.body as StoppedBody;
        const surface = async (): Promise<void> => {
          if (await this.presentStop(event, { loop, active, context })) decision = 'surface';
        };
        active.clear();
        const target = await signal.returnCheck;
        if (target) {
          decision = await this.presentStop(event, { loop, context, returnHit: { paused: context.pausePending, target } }) ? 'surface' : 'consume';
          return;
        }
        const before = body.hitBreakpointIds ?? [];
        if (context.pausePending && before.some(id => this.state.breakpoints.rolesOf(id)?.targets)) {
          this.markPaused(body);
          await surface();
          return;
        }
        const valid = await this.filterConditions(body, active);
        if (loop.aborted) return;
        if (!valid) {
          await surface();
          return;
        }
        if (active.size && this.state.pausePending) {
          loop.planning = false;
          continue;
        }
        const hits = body.hitBreakpointIds ?? [];
        if (before.length && !hits.length && body.reason === 'breakpoint') {
          body.reason = 'step';
          delete body.hitBreakpointIds;
        }
        const plan = loop.plan;
        const onThread = onStepThread(body, loop);
        const returnHit =
          plan !== undefined && onThread && hits.length > 0 && hits.every((id) => loop.owner.owns(id));
        const logged = !returnHit && onThread && hits.length > 0 && this.state.breakpoints.logMessagesOf(hits, active).length > 0;
        const logpointOnly = logged && this.state.breakpoints.isLogpointOnlyHit(hits, active);
        if (logged) {
          // A logpoint on a stop of the walk: logged, then judged like any step stop when
          // nothing on the line pauses (the engine reports a step that ends on a breakpoint
          // site as a breakpoint hit); a line that also pauses logs and pauses.
          if (context.pausePending) {
            this.markPaused(body, LOGPOINT_PAUSE_DESCRIPTION);
            await surface();
            return;
          }
          await this.emitLogpoints(output, loop.threadId, hits, active);
          if (loop.aborted) return;
          if (this.state.pausePending) {
            // The pause that arrived meanwhile is answered by the engine's re-reported stop.
            loop.planning = false;
            continue;
          }
        }
        if (!returnHit && !logpointOnly) {
          const foreign = body.reason !== 'step' || hits.length > 0 || !onThread;
          if (foreign) {
            await surface();
            return;
          }
        }
        // A hit the shim consumed (a logpoint, a false condition) cut the engine command short
        // where the hit was: the step goes on as the command it was (see `recoverStep`).
        const consumed = before.length > 0 && (!hits.length || logpointOnly);
        const raw = await this.fetchStack(loop.threadId, consumed || owed.length > 0 ? WALK_UP_STACK_LEVELS : 4);
        if (this.inactive || loop.aborted) return;
        const top = raw?.[0];
        const recovery = consumed || owed.length > 0 ? this.recoverStep(consumed, issued, owed, raw ?? []) : { kind: 'judge' as const };
        let continuation: 'next' | 'stepIn' | 'stepOut' | 'continue' = loop.command === 'stepIn' ? 'stepIn' : 'next';
        recoverySend = false;
        if (recovery.kind === 'lost' || (recovery.kind === 'send' && ++walk >= MAX_STEP_ITERATIONS)) {
          // Not resumed: the stop where the step was cut is shown, and says so (never a landing).
          const where = top ? `${top.source?.path ? path.basename(top.source.path) : top.name}:${top.line}` : 'an unknown location';
          const why = recovery.kind === 'lost' ? recovery.reason : `the recovery reached the ${MAX_STEP_ITERATIONS}-stop bound`;
          body.reason = 'breakpoint';
          delete body.hitBreakpointIds;
          body.description = `Step interrupted by a logpoint or a false breakpoint condition; it could not be resumed (${why}). Stopped at ${where}.`;
          await surface();
          return;
        }
        if (recovery.kind === 'send') {
          continuation = recovery.command;
          recoverySend = recovery.recovery;
          body.reason = 'step';
          delete body.hitBreakpointIds;
        } else if (returnHit && plan) {
          // The performed range returned: walk on from here (generated C after the goto).
          plan.returning = true;
          plan.cycles += 1;
          walk = 0;
          delete body.hitBreakpointIds;
          body.reason = 'step';
          await loop.owner.disarm();
          const limit = this.env.maxPerformCycles ?? MAX_PERFORM_CYCLES;
          if (plan.cycles >= limit) {
            body.description = performBoundDescription(limit);
            await surface();
            return;
          }
        } else if (!top || this.stepLanded(loop, top, raw) || (plan?.escapeWatch && isLandedCobolFrame(this.state, top))) {
          walk = 0;
          let done = true;
          const landed = top ? this.state.frame(top.id) : undefined;
          if (plan && top && landed?.isCobol && landed.program === plan.origin.program) {
            const depthNow = await this.safeDepth(top.id);
            if (loop.aborted) return;
            if (depthNow !== undefined) {
              plan.escapeWatch?.observeDepth(depthNow);
              if (plan.escapeWatch && plan.kind === 'out' && depthNow < plan.depth) {
                // The statement walk reached the caller without an instruction return stop.
                // Skip its PERFORM loop test just as the return-breakpoint route does.
                plan.returning = true;
              }
              if (plan.escapeWatch && (plan.kind === 'over' ? depthNow > plan.depth : depthNow >= plan.depth)) {
                const outcome = await plan.escapeWatch.inspect(top.id, depthNow, landed.remappedFromC?.line);
                if (outcome === 'inside') {
                  done = false;
                } else if (outcome === 'escaped' && !landed.program!.program.procedure.statements.some(statement =>
                  statement.line === top.line && normalisePath(this.state.registry.sourceById(landed.program!, statement.sourceFileId)?.path ?? '') === normalisePath(top.source?.path ?? ''))) {
                  done = false; // Walk the destination paragraph header to its first executable statement.
                } else {
                  body.description = outcome === 'escaped'
                    ? `GO TO left the active PERFORM range; stopped at ${path.basename(top.source?.path ?? '?')}:${top.line}`
                    : 'PERFORM control-flow metadata or PC location unavailable; stopped at the next COBOL statement';
                }
              } else if (plan.escapeWatch && !this.stepLanded(loop, top, raw)) {
                done = false;
              } else if (plan.kind === 'over' && depthNow > plan.depth) {
                // The statement entered a performed range: run it to its return.
                const armed = await this.armReturnStop(loop, top.id, plan.depth + 1);
                if (armed !== undefined) {
                  done = false;
                }
              } else if (plan.kind === 'out' && depthNow >= plan.depth) {
                // Still in the range (a PERFORM … TIMES re-entered it): run to its return again.
                const armed = await this.armReturnStop(loop, top.id, plan.depth);
                if (armed !== undefined) {
                  done = false;
                }
              }
            }
          }
          if (loop.aborted) return;
          if (done) {
            if (hits.length > 0) {
              // A logpoint line was the landing: logged above, and the stop is the step's.
              body.reason = 'step';
              delete body.hitBreakpointIds;
            }
            if (plan) {
              this.describeLanding(loop, body, top);
            }
            await surface();
            return;
          }
          if (!plan!.escapeWatch) plan!.returning = false;
          continuation = plan!.escapeWatch ? 'next' : 'continue';
        } else {
          walk += 1;
          if (walk >= MAX_STEP_ITERATIONS) {
            body.description = STEP_BOUND_DESCRIPTION;
            await surface();
            return;
          }
        }
        // `stepIn` must keep stepping in, or the CALL it started on is stepped over; LLDB
        // skips libcob (no debug info) by itself. `stepOut` continues with `next`.
        let next: DebugProtocol.Response;
        if (this.inactive || loop.aborted) return;
        loop.planning = false;
        issued = { command: continuation, frame: top?.name, below: raw ? namesBelow(raw) : undefined, recovery: recoverySend };
        try {
          sent = continuation;
          next = await this.engine.request(continuation, { threadId: loop.threadId });
        } catch (error) {
          body.description = `step loop stopped early: ${errorMessage(error)}`;
          await surface();
          return;
        }
        if (!next.success) {
          body.description = `step loop stopped early: ${next.message ?? `${continuation} refused`}`;
          await surface();
          return;
        }
      } catch (error) {
        // The engine is stopped. Keep that stop visible if the walk cannot proceed.
        if (await this.presentStop(signal.event, { loop, active, context: signal.context, failed: true })) decision = 'surface';
        throw error;
      } finally {
        const body = signal.event.body as StoppedBody | undefined;
        this.note({
          step: 'decision', decision, sent, walk, cycles: loop.plan?.cycles, returning: loop.plan?.returning,
          stop: { reason: body?.reason, hits: body?.hitBreakpointIds, threadId: body?.threadId, description: body?.description },
          aborted: loop.aborted, inactive: this.inactive
        });
        signal.finish(decision);
      }
    }
  }

  // ---------------------------------------------------------------- events

  private onEngineEvent(event: DebugProtocol.Event, output: EmitOutput): MaybePromise<DebugProtocol.Event | null> {
    switch (event.event) {
      case 'stopped':
        return this.onStopped(event, output);
      case 'continued':
        this.state.bumpGeneration('continued');
        this.state.pausePending = false;
        if (this.swallowContinued > 0) {
          this.swallowContinued -= 1;
          return null;
        }
        return this.stepLoop ? null : event;
      case 'breakpoint': {
        // Mirror function breakpoints under their shim ids and hide internal return stops.
        const raw = (event.body ?? {}) as DebugProtocol.BreakpointEvent['body'];
        if (typeof raw.breakpoint?.id === 'number' && this.returnStop.owns(raw.breakpoint.id)) {
          return null;
        }
        const bodies = this.state.breakpoints.translateBreakpointEvent(raw);
        const mirrored: DebugProtocol.Event[] = bodies.map((body) => ({ ...event, body }));
        for (const extra of mirrored.slice(1)) {
          this.client.send(extra);
        }
        return mirrored[0] ?? null;
      }
      case 'process':
      case 'module':
        this.state.invalidateProcess(event.event);
        return event;
      case 'terminated':
      case 'exited':
        this.state.invalidateProcess(event.event);
        this.abortStepLoop();
        return event;
      default:
        return event;
    }
  }

  /** A matching PC warrants cleanup, never a guess about who owns another id. */
  private describeReturnHit(body: StoppedBody, owner: ReturnBreakpoint, stepping: boolean, paused: boolean, unknown: boolean): void {
    const visible = body.hitBreakpointIds?.filter(id => !owner.owns(id));
    if (visible?.length) {
      body.hitBreakpointIds = visible;
    } else {
      delete body.hitBreakpointIds;
      if (paused) body.reason = 'pause';
      else if (stepping) body.reason = 'step';
    }
    if (unknown) {
      body.description = 'A leftover temporary breakpoint from an earlier step may have stopped the program here.';
    } else if (!stepping && !visible?.length) {
      body.description = 'A temporary breakpoint from an earlier step was left behind. The program is stopped. Use continue to go on.';
    }
  }

  private async onStopped(event: DebugProtocol.Event, output: EmitOutput): Promise<DebugProtocol.Event | null> {
    if (this.inactive) return null;
    // Decide on arrival, before relabelling or a PC lookup can yield to the planner.
    const interrupted = this.stepLoop?.planning && !this.stepLoop.aborted ? this.stepLoop : undefined;
    if (interrupted) this.abortStepLoop('stop');
    this.state.bumpGeneration('stopped');
    const body = (event.body ?? {}) as StoppedBody;
    if (body.threadId !== undefined) {
      this.state.lastThreadId = body.threadId;
    }
    const context: StopContext = {
      attachHandshake: this.state.mode === 'attach' && this.state.attachStopExpected && this.state.stopsSeen === 0,
      pausePending: this.state.pausePending
    };
    const threadId = body.threadId ?? this.stepLoop?.threadId ?? this.state.lastThreadId;
    const ids = body.hitBreakpointIds ?? [];
    // During inspection the engine is already stopped. After a resume a real
    // breakpoint or runtime error can win the race with the requested pause.
    if (interrupted && context.pausePending) {
      const logpoint = !ids.some(id => this.state.breakpoints.rolesOf(id)?.targets) && this.state.breakpoints.logMessagesOf(ids).length > 0;
      this.markPaused(body, logpoint ? LOGPOINT_PAUSE_DESCRIPTION : undefined);
    }
    const match = body.reason === 'breakpoint' ? this.returnStop.uncertainHit(ids, async () =>
      threadId === undefined ? undefined : (await this.fetchStack(threadId, 1))?.[0]?.instructionPointerReference) : undefined;
    this.state.stopsSeen += 1;
    this.state.pausePending = false;
    try {
      await this.relabelRuntimeError(body);
    } catch (error) {
      this.logger.warn('runtime-error relabel failed', error);
    }
    if (this.inactive) return null;
    const returnCheck = body.reason === 'breakpoint' ? match : undefined;
    this.note({
      stop: interrupted ? 'interrupted-planning' : this.stepLoop ? 'to-step-loop' : 'idle',
      reason: body.reason, hits: ids, threadId: body.threadId, returnCheck: returnCheck !== undefined
    });
    if (interrupted) {
      // The PC snapshot may still be pending when cleanup finishes. Keep this
      // stop in its own slot and never auto-resume it as an idle logpoint.
      await finishStep(interrupted);
      const target = await returnCheck;
      const active = new Map<number, SentEntry>();
      if (!target) await this.filterConditions(body, active);
      return this.presentStop(event, {
        loop: interrupted, active, context, returnHit: target && { paused: context.pausePending, target }
      });
    }
    if (this.stepLoop) {
      const decision = await new Promise<StepDecision>(finish => {
        this.deliverStepSignal({ kind: 'stopped', event, output, finish, returnCheck, context });
      });
      if (this.inactive || decision === 'consume') return null;
      if (decision === 'surface') return event;
    }
    const active = new Map<number, SentEntry>();
    const target = await returnCheck;
    if (target) return this.presentStop(event, { context, returnHit: { paused: context.pausePending, target } });
    if (this.inactive) return null;
    if (await this.logAndResume(output, body, context, active)) {
      return null;
    }
    return this.presentStop(event, { active, context });
  }

  /**
   * A stop the program did not cause on the reported thread — on Windows an attach is
   * reported on the break thread the OS injects (exception 0x80000003), a pause can land on
   * a runtime worker thread — is re-anchored on the first thread that is inside a COBOL
   * program, so the first stackTrace/scopes/evaluate a client asks for show the program
   * rather than a thread-pool stack. Breakpoint, step, entry and runtime-error stops are
   * on the right thread by construction and are left alone, as is any real fault. The
   * original thread and reason stay in the description.
   */
  private async retargetToCobolThread(body: StoppedBody, context: StopContext): Promise<void> {
    if (body.threadId === undefined || this.state.registry.programCount === 0 || !isProgramNeutralStop(body, context)) {
      return;
    }
    if (this.state.lastRuntimeError?.gen === this.state.generation) {
      return;
    }
    // The stop event's slot is held while this runs, so the walk is bounded: one stack
    // for the reported thread, then the other threads' stacks in parallel (at most
    // RETARGET_MAX_THREADS), and a stop or continue landing meanwhile abandons it — the
    // frames it would decide on are the previous generation's.
    const generation = this.state.generation;
    const hasCobolFrame = (threadId: number): boolean => this.state.framesOfThread(threadId).some((f) => f.isCobol);
    await this.fetchStack(body.threadId, WALK_UP_STACK_LEVELS);
    if (this.inactive || this.state.generation !== generation || hasCobolFrame(body.threadId)) {
      return;
    }
    const response = await this.engine.request('threads', {});
    if (this.inactive || this.state.generation !== generation) {
      return;
    }
    // The shim's own read of the engine's list takes the same reading the
    // server's funnel gives every answer it forwards (issue #1643): CodeLLDB's
    // running dummy is not a thread to unwind or to show the stop on.
    const listed = (response.body as DebugProtocol.ThreadsResponse['body'] | undefined)?.threads ?? [];
    const others = (readThreadList(listed, LLDB_THREAD_PLACEHOLDERS)?.threads ?? listed)
      .filter((thread) => thread.id !== body.threadId)
      .slice(0, RETARGET_MAX_THREADS);
    await Promise.all(others.map((thread) => this.fetchStack(thread.id, WALK_UP_STACK_LEVELS)));
    if (this.inactive || this.state.generation !== generation) {
      return;
    }
    const target = others.find((thread) => hasCobolFrame(thread.id));
    if (!target) {
      return;
    }
    const reported = body.threadId;
    this.logger.info(`stop (${body.reason}) reported on thread ${reported}, which has no COBOL frame; shown on thread ${target.id}`);
    // A debugger-initiated stop, shown where the program is: `pause`, so no client asks
    // for exceptionInfo about a thread that has no exception.
    const original = body.description ?? body.reason ?? 'stopped';
    body.reason = 'pause';
    body.description = `${context.attachHandshake ? 'Attached' : 'Paused'} (reported on thread ${reported} as "${original}"; shown on thread ${target.id}, inside the COBOL program)`;
    body.threadId = target.id;
    this.state.lastThreadId = target.id;
  }

  /**
   * A stop on the injected `cob_runtime_error` breakpoint is reported as an exception with
   * libcob's formatted message as its text, read from target ABI arguments in frame 0.
   * When the breakpoint id is unknown (the engine answered without one), the frame name
   * decides.
   */
  private async relabelRuntimeError(body: StoppedBody): Promise<void> {
    if (!this.state.runtimeErrorArmed) {
      return;
    }
    const hitIds = body.hitBreakpointIds ?? [];
    const ownId = this.state.runtimeErrorBpId;
    const byId = ownId !== undefined && hitIds.includes(ownId);
    const maybe = !byId && ownId === undefined && /breakpoint/i.test(body.reason ?? '');
    if (!byId && !maybe) {
      return;
    }
    const threadId = body.threadId ?? this.state.lastThreadId;
    let top: DebugProtocol.StackFrame | undefined;
    if (threadId !== undefined) {
      top = (await this.fetchStack(threadId, 1))?.[0];
    }
    if (!byId && top?.name !== RUNTIME_ERROR_FUNCTION) {
      return;
    }
    let text: string | undefined;
    if (top) {
      const result = await readRuntimeMessage(this.engine, top.id);
      text = result.message ?? `[unformatted libcob message: ${result.unavailable ?? 'arguments unavailable'}] ${result.format ?? '(format unavailable)'}`;
    }
    body.reason = 'exception';
    body.description = 'COBOL runtime error';
    if (text) {
      body.text = text;
    }
    if (ownId !== undefined) {
      const remaining = hitIds.filter((id) => id !== ownId);
      if (remaining.length > 0) {
        body.hitBreakpointIds = remaining;
      } else {
        delete body.hitBreakpointIds;
      }
    }
    this.state.lastRuntimeError = { gen: this.state.generation, threadId, text };
    this.logger.info(`runtime error stop: ${text ?? '(format string unavailable)'}`);
  }

}
