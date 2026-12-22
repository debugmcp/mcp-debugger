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
  private decision?: DecodeEvidence;
  private diagnostic?: Exit;
  private submittedTermination = false;

  get afterWrite(): boolean { return this.submittedTermination; }

  submitted(request: DebugProtocol.Request): void {
    if (request.command === 'launch' || request.command === 'attach') {
      this.request = request.seq;
      this.start = 'pending';
    }
    if (request.command === 'terminate' ||
        (request.command === 'disconnect' && request.arguments?.terminateDebuggee === true)) this.submittedTermination = true;
  }

  response(response: DebugProtocol.Response, message?: string): void {
    if (this.request === undefined || response.request_seq !== this.request) return;
    this.request = undefined;
    this.start = response.success ? 'succeeded' : 'refused';
    if (!response.success) this.decide({ kind: 'start-refused', message: (message ?? '').slice(0, 200) });
  }

  get decided(): boolean { return this.decision !== undefined; }

  decide(first: First): void {
    this.decision ??= { first, start: this.start };
  }

  event(name: string, body: unknown): void {
    if (name === 'terminated') this.decide({ kind: 'terminated' });
    if (name === 'exited') {
      if (body && typeof body === 'object' && !marks.has(body)) marks.set(body, this.afterWrite);
      const exit = this.report(body, 'adapter');
      this.decide(exit);
      // T still goes first in the FIFO. Preserve a same-write diagnostic
      // during start without publishing a late running exit ahead of T.
      if (this.decision?.first.kind === 'terminated' && this.decision.start !== 'succeeded') {
        this.diagnostic ??= exit;
      }
    }
  }

  private report(body: unknown, source: ExitSource): Exit {
    const code = (body as { exitCode?: number } | undefined)?.exitCode;
    return { kind: 'exited', code, source, afterWrite: marks.get(body as object) ?? this.afterWrite };
  }

  wire(event?: string, body?: unknown, source: ExitSource = 'adapter'): { ending?: DecodeEvidence } {
    const exit = event === 'exited' ? this.report(body, source) : this.diagnostic;
    if (exit) this.decide(exit);
    return this.decision ? { ending: { ...this.decision, ...(exit && { exit }) } } : {};
  }
}
