import type { DebugProtocol } from '@vscode/debugprotocol';
import type { EngineRequester } from './engine-client.js';
import type { ShimLogger } from './logger.js';
import { errorResponse } from './protocol.js';
import { hexAddress, parseAddress } from './memory-reader.js';

const CLEAR_TIMEOUT_MS = 500;

type State =
  | { kind: 'none' }
  | { kind: 'arming'; address: bigint }
  | { kind: 'armed'; address: bigint; id: number }
  | { kind: 'owed'; address: bigint; id?: number; pending?: Promise<void> };

/** CodeLLDB replaces the entire instruction list. Never share it with a client list. */
export class ReturnBreakpoint {
  private clientList: 'empty' | 'updating' | 'occupied' = 'empty';
  private state: State = { kind: 'none' };
  // Removal events and queued stops can arrive after the clear response.
  private readonly ids = new Set<number>();

  constructor(private readonly engine: EngineRequester, private readonly logger: ShimLogger) {}

  get present(): boolean {
    return this.state.kind !== 'none';
  }

  owns(id: number): boolean {
    return this.ids.has(id);
  }

  /** Preserve direct DAP clients' instruction lists. While occupied, use ordinary steps. */
  async setClientList(request: DebugProtocol.Request): Promise<DebugProtocol.Response> {
    if (this.present || this.clientList === 'updating') {
      return errorResponse(request, 'Instruction breakpoints are busy');
    }
    const previous = this.clientList;
    this.clientList = 'updating';
    try {
      const args = request.arguments as DebugProtocol.SetInstructionBreakpointsArguments;
      const response = await this.engine.request('setInstructionBreakpoints', args);
      this.clientList = response.success ? (args?.breakpoints?.length === 0 ? 'empty' : 'occupied') : previous;
      return { ...response, request_seq: request.seq };
    } catch (error) {
      // A timeout leaves the client list unknown until an explicit, successful clear.
      this.clientList = 'occupied';
      throw error;
    }
  }

  async arm(address: bigint): Promise<boolean> {
    // Never overwrite an unresolved address. Fall back to ordinary stepping.
    if (this.present || this.clientList !== 'empty') return false;
    const attempt = { kind: 'arming' as const, address };
    this.state = attempt;
    try {
      const response = await this.engine.request('setInstructionBreakpoints', {
        breakpoints: [{ instructionReference: hexAddress(address) }]
      });
      const body = response.body as DebugProtocol.SetInstructionBreakpointsResponse['body'] | undefined;
      const bp = response.success ? body?.breakpoints?.[0] : undefined;
      if (typeof bp?.id === 'number') this.ids.add(bp.id);
      // A competing resume may have sent a clear after this request.
      if (this.state !== attempt) return false;
      if (typeof bp?.id === 'number' && bp.verified !== false) {
        this.state = { kind: 'armed', address, id: bp.id };
        return true;
      }
      this.logger.warn(`instruction breakpoint at ${hexAddress(address)} not bound: ${bp?.message ?? response.message ?? 'no answer'}`);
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
    this.state = { kind: 'owed', address: state.address, id: state.kind === 'armed' ? state.id : undefined };
    await this.beforeResume();
  }

  /** One bounded attempt per resume. A refusal or timeout leaves the address owed. */
  async beforeResume(): Promise<void> {
    const debt = this.state;
    if (debt.kind !== 'owed') return;
    debt.pending ??= this.clear(debt);
    await debt.pending;
  }

  private async clear(debt: Extract<State, { kind: 'owed' }>): Promise<void> {
    try {
      const response = await this.engine.request('setInstructionBreakpoints', { breakpoints: [] }, CLEAR_TIMEOUT_MS);
      if (response.success) this.state = { kind: 'none' };
      else this.logger.warn(`PERFORM return clear refused: ${response.message ?? 'unknown'}`);
    } catch (error) {
      this.logger.warn('instruction breakpoints not cleared', error);
    } finally {
      debt.pending = undefined;
    }
  }

  /** Snapshot before any stop inspection awaits. A late arm/clear answer cannot change this hit. */
  uncertainHit(ids: number[], pc: () => Promise<string | undefined>): Promise<boolean> | undefined {
    const state = this.state;
    if (state.kind !== 'arming' && state.kind !== 'owed') return undefined;
    if (state.kind === 'owed' && state.id !== undefined && ids.includes(state.id)) return Promise.resolve(true);
    return pc().then(reference => parseAddress(reference) === state.address);
  }
}
