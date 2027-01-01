import type { DebugProtocol } from '@vscode/debugprotocol';

export type StartStatus = 'not-sent' | 'pending' | 'succeeded' | 'refused';
export type ExitSource = 'adapter' | 'exit-file' | 'adapter-process-status' | 'console-line';
type Exit = { kind: 'exited'; code?: number; source: ExitSource; afterWrite: boolean };
type First = Exit | { kind: 'terminated' } | { kind: 'start-refused'; message: string }
  | { kind: 'adapter-exit' | 'connection-closed'; expected: boolean; code?: number | null; signal?: string };

export interface DecodeEvidence {
  first: First;
  start: StartStatus;
  exit?: Exit;
}

// A program target's native body can cross the child event chain before
// forwarding. Carry its physical socket's mark without modifying DAP data.
const marks = new WeakMap<object, boolean>();

// One instance per physical client. All mutations run synchronously, before
// dispatch, promise resolution, terminal drains or synthetic responses.
export class EndingLatch {
  private start: StartStatus = 'not-sent';
  private request?: number;
  // Only the root reports progress. Configuration can overlap the start
  // request (debugpy) or precede it (js-debug).
  onHandshake?: (stage: 'request_pending' | 'response_received', command: string) => void;
  private readonly handshake = new Map<number, string>();
  private configured = false;
  private decision?: DecodeEvidence;
  private diagnostic?: Exit;
  // Keep the original body (including its physical write mark) even when
  // dispatch is still behind the program target's child event chain.
  nativeExit?: { body: unknown };
  disconnect?: { seq: number; beforeWrite?: string; terminated?: boolean; exited?: boolean; writeError?: string; closedBy?: 'adapter' | 'worker' };
  terminated = false;
  guardDetach = false;
  motion?: string;
  private motionSeq?: number;
  motionAnswered?: boolean;
  // Keep the decoded reply outside the stamp spread into the IPC disconnect act.
  disconnectResponse?: DebugProtocol.Response;
  private submittedTermination = false;

  get afterWrite(): boolean { return this.submittedTermination; }

  // A local shutdown also produces a socket close. Keep the first origin
  // while the physical disconnect is still awaiting its response.
  closing(origin: 'worker' | 'adapter'): void {
    if (this.disconnect && !this.disconnectResponse) this.disconnect.closedBy ??= origin;
  }

  submitted(request: DebugProtocol.Request): void {
    const { command } = request;
    if (command === 'disconnect') {
      this.disconnect = { seq: request.seq, beforeWrite: this.decision?.first.kind };
      this.disconnectResponse = undefined;
    }
    if (['next', 'stepIn', 'stepOut', 'continue', 'stepBack', 'reverseContinue'].includes(command)) {
      this.motion = command;
      this.motionSeq = request.seq;
      this.motionAnswered = false;
    }
    const startRequest = command === 'launch' || command === 'attach';
    if (startRequest) {
      this.request = request.seq;
      this.start = 'pending';
    }
    if (this.onHandshake && (startRequest || command === 'initialize' ||
        command === 'configurationDone' || (!this.configured && /^set.*Breakpoints$/.test(command)))) {
      this.handshake.set(request.seq, command);
      this.onHandshake('request_pending', command);
    }
    if (request.command === 'terminate' ||
        (request.command === 'disconnect' && request.arguments?.terminateDebuggee === true)) this.submittedTermination = true;
  }

  response(response: DebugProtocol.Response, message?: string): void {
    if (this.disconnect?.seq === response.request_seq) this.disconnectResponse ??= response;
    if (this.motionSeq === response.request_seq) {
      if (response.success) this.motionAnswered = true;
      else this.motion = undefined;
    }
    const command = this.handshake.get(response.request_seq);
    if (command) {
      this.handshake.delete(response.request_seq);
      if (command === 'configurationDone') this.configured = true;
      if (response.success || (command !== 'launch' && command !== 'attach')) {
        this.onHandshake?.('response_received', command);
      }
    }
    if (this.request === undefined || response.request_seq !== this.request) return;
    this.request = undefined;
    this.start = response.success ? 'succeeded' : 'refused';
    if (!response.success) this.decide({ kind: 'start-refused', message: (message ?? '').slice(0, 200) });
  }

  get decided(): boolean { return this.decision !== undefined; }

  decide(first: First): void {
    this.decision ??= { first, start: this.start };
  }

  markExit(body: object): void { marks.set(body, this.afterWrite); }

  event(name: string, body: unknown, physical = true): void {
    if (name === 'stopped') this.motion = undefined;
    if (physical && this.disconnect && !this.disconnectResponse && (name === 'terminated' || name === 'exited')) this.disconnect[name] = true;
    if (name === 'terminated') {
      this.terminated = true;
      this.decide({ kind: 'terminated' });
    }
    if (name === 'exited') {
      if (body && typeof body === 'object' && !marks.has(body)) marks.set(body, this.afterWrite);
      const exit = this.report(body, 'adapter');
      this.decide(exit);
      this.nativeExit ??= { body };
      if (this.decision?.first.kind === 'terminated' || this.decision?.first.kind === 'start-refused') {
        this.diagnostic ??= exit;
      }
    }
  }

  private report(body: unknown, source: ExitSource): Exit {
    const value = (body as { exitCode?: unknown } | undefined)?.exitCode;
    const code = typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    return { kind: 'exited', code, source, afterWrite: marks.get(body as object) ?? this.afterWrite };
  }

  wire(event?: string, body?: unknown, source: ExitSource = 'adapter'): { ending?: DecodeEvidence } {
    const exit = event === 'exited' ? this.report(body, source) : this.diagnostic;
    if (exit) this.decide(exit);
    return this.decision ? { ending: { ...this.decision, ...(exit && { exit }) } } : {};
  }
}
