import type { DebugProtocol } from '@vscode/debugprotocol';
import type { EngineRequester } from './engine-client.js';
import type { ShimLogger } from './logger.js';
import { errorResponse } from './protocol.js';
import { hexAddress, parseAddress } from './memory-reader.js';

const CLEAR_TIMEOUT_MS = 500;

type State =
  | { kind: 'none' }
  | { kind: 'arming'; address: bigint; id?: number }
  | { kind: 'armed'; address: bigint; id: number }
  | { kind: 'owed'; target: { address: bigint; id?: number }; pending?: Promise<void> };

/** CodeLLDB replaces the entire instruction list. Never share it with a client list. */
export class ReturnBreakpoint {
  private lateArm?: AbortController;
  private clientOccupied = false;
  private updating?: Promise<void>;
  private state: State = { kind: 'none' };
  // Removal events and queued stops can arrive after the clear response.
  private readonly ids = new Set<number>();

  constructor(private readonly engine: EngineRequester, private readonly logger: ShimLogger) {}

  /** Stop listening once cleanup succeeds or the process changes. */
  forgetLateArm(): void {
    this.lateArm?.abort();
    this.lateArm = undefined;
  }

  get present(): boolean {
    return this.state.kind !== 'none';
  }

  owns(id: number): boolean {
    return this.ids.has(id);
  }

  /** Serialize replace-all requests with cleanup so a retry cannot erase a new list. */
  async setClientList(request: DebugProtocol.Request): Promise<DebugProtocol.Response> {
    if (this.state.kind === 'arming' || this.state.kind === 'armed') {
      return errorResponse(request, 'A COBOL step is in progress');
    }
    const previous = this.updating ?? (this.state.kind === 'owed' ? this.state.pending : undefined);
    let done!: () => void;
    const update = this.updating = new Promise<void>(resolve => { done = resolve; });
    try {
      await previous;
      const args = request.arguments as DebugProtocol.SetInstructionBreakpointsArguments | undefined;
      const breakpoints = args?.breakpoints ?? [];
      const response = await this.engine.request('setInstructionBreakpoints', { ...args, breakpoints });
      if (response.success) {
        this.forgetLateArm();
        this.state = { kind: 'none' };
        this.clientOccupied = breakpoints.length > 0;
      }
      return { ...response, request_seq: request.seq };
    } catch (error) {
      this.clientOccupied = true;
      throw error;
    } finally {
      if (this.updating === update) this.updating = undefined;
      done();
    }
  }

  async arm(address: bigint): Promise<boolean> {
    // Never overwrite an unresolved address. Fall back to ordinary stepping.
    if (this.present || this.clientOccupied || this.updating) {
      const why = this.present ? 'a return is still pending' : 'the client instruction breakpoint list is occupied or unconfirmed';
      this.logger.warn(`Skipping PERFORM return because ${why}. Using the engine step.`);
      return false;
    }
    const attempt: State = { kind: 'arming', address };
    this.state = attempt;
    this.lateArm = new AbortController();
    const record = (response: DebugProtocol.Response) => {
      const body = response.body as DebugProtocol.SetInstructionBreakpointsResponse['body'] | undefined;
      const bp = response.success ? body?.breakpoints?.[0] : undefined;
      if (typeof bp?.id === 'number') {
        attempt.id = bp.id;
        this.ids.add(bp.id);
      }
      return bp;
    };
    try {
      const response = await this.engine.request('setInstructionBreakpoints', {
        breakpoints: [{ instructionReference: hexAddress(address) }]
      }, undefined, { signal: this.lateArm.signal, receive: record });
      const bp = record(response);
      // A competing resume may have sent a clear after this request.
      if (this.state !== attempt) return false;
      if (typeof bp?.id === 'number' && bp.verified !== false) {
        this.state = { kind: 'armed', address, id: bp.id };
        return true;
      }
      this.logger.warn(`instruction breakpoint at ${hexAddress(address)} not bound: ${bp?.message ?? response.message ?? 'no answer'}. Using the engine step.`);
      if (!response.success) this.state = { kind: 'none' };
    } catch (error) {
      this.logger.warn('PERFORM return breakpoint unavailable', error);
    }
    if (this.state === attempt) await this.disarm();
    return false;
  }

  /** End a step once. Other presenters join that clear, even during the handoff. */
  async disarm(): Promise<void> {
    const state = this.state;
    if (state.kind === 'none') return;
    if (state.kind === 'owed') return state.pending;
    this.state = { kind: 'owed', target: state };
    await this.beforeResume();
  }

  /** A client resume or idle return needs exactly one attempt, including a fresh disarm. */
  async cleanup(): Promise<void> {
    if (this.state.kind === 'owed') await this.beforeResume();
    else await this.disarm();
  }

  /** One bounded attempt per client operation. A refusal or timeout leaves the address owed. */
  async beforeResume(): Promise<void> {
    while (this.updating) await this.updating;
    const debt = this.state;
    if (debt.kind !== 'owed') return;
    debt.pending ??= this.clear(debt);
    await debt.pending;
  }

  private async clear(debt: Extract<State, { kind: 'owed' }>): Promise<void> {
    try {
      const response = await this.engine.request('setInstructionBreakpoints', { breakpoints: [] }, CLEAR_TIMEOUT_MS);
      if (response.success) {
        this.forgetLateArm();
        this.state = { kind: 'none' };
      } else this.logger.warn(`PERFORM return clear refused: ${response.message ?? 'unknown'}`);
    } catch (error) {
      this.logger.warn('instruction breakpoints not cleared', error);
    } finally {
      debt.pending = undefined;
    }
  }

  /** Snapshot before any stop inspection awaits. A late arm/clear answer cannot change this hit. */
  uncertainHit(ids: number[], pc: () => Promise<string | undefined>): Promise<{ readonly id?: number } | undefined> | undefined {
    const state = this.state;
    if (state.kind !== 'arming' && state.kind !== 'owed') return undefined;
    const target = state.kind === 'owed' ? state.target : state;
    if (target.id !== undefined && ids.includes(target.id)) return Promise.resolve(target);
    return pc().then(reference => parseAddress(reference) === target.address ? target : undefined);
  }
}
