/**
 * The worker-facing side of the shim: the one socket mcp-debugger's proxy
 * connects to. Decodes its frames, and writes everything that goes back to it
 * through an ordered output queue.
 *
 * Why a queue: some engine messages are forwarded verbatim the moment they
 * arrive, others are held while the shim rewrites them (a `stackTrace`
 * response waits for annotation, a `variables` reply for memory reads). Every
 * engine message therefore takes a slot on arrival and the writer drains slots
 * strictly in that order, so a `stopped` that arrives while an older reply is
 * still being transformed can never reach the client before it.
 *
 * The shim owns the `seq` of everything it writes to the client (restamped at
 * write time) — the engine's sequence numbers and the shim's own would collide
 * otherwise. Reverse requests (`runInTerminal`, `startDebugging`) record the
 * mapping shim-seq → engine-seq at write time so the client's response can be
 * routed back to the engine under the seq the engine used.
 */
import type { Socket } from 'node:net';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { DapFrameDecoder, encodeDapMessage } from '@debugmcp/shared';
import type { ShimLogger } from './logger.js';

export interface OutputSlot {
  /** Output belongs to the operation, ahead of its eventual response or stop. */
  output(body: DebugProtocol.OutputEvent['body']): void;
  /** Finish the operation. A swallowed stop leaves its output intact. */
  resolve(message: DebugProtocol.ProtocolMessage | null): void;
}

export type ClientInbound =
  | { kind: 'request'; request: DebugProtocol.Request }
  | { kind: 'response'; response: DebugProtocol.Response; engineSeq: number | undefined }
  | { kind: 'event'; event: DebugProtocol.Event };

export interface ClientConnectionHandlers {
  onMessage(message: ClientInbound): void;
  onClose(): void;
}

interface QueueEntry {
  settled: boolean;
  messages: DebugProtocol.ProtocolMessage[];
}

export class ClientConnection {
  private readonly decoder: DapFrameDecoder;
  private readonly queue: QueueEntry[] = [];
  /** shim-seq of a reverse request written to the client → the engine's own seq for it. */
  private readonly reverseSeqs = new Map<number, number>();
  private outSeq = 0;
  private closed = false;
  private ending = false;

  constructor(
    private readonly socket: Socket,
    private readonly logger: ShimLogger,
    private readonly handlers: ClientConnectionHandlers
  ) {
    this.decoder = new DapFrameDecoder({
      onError: (error, context) => this.logger.warn(`client frame decode error (${context})`, error)
    });
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error) => this.logger.warn('client socket error', error));
    socket.on('end', () => {
      this.ending = true;
      this.queue.length = 0;
      this.reverseSeqs.clear();
    });
    socket.on('close', () => {
      this.closed = true;
      this.queue.length = 0;
      this.reverseSeqs.clear();
      this.handlers.onClose();
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Slots not yet written out, and how many of them still wait for their message (the trace's disconnect snapshot). */
  queueSnapshot(): { slots: number; unsettled: number } {
    return { slots: this.queue.length, unsettled: this.queue.filter(entry => !entry.settled).length };
  }

  get isEnding(): boolean {
    return this.ending || this.closed || this.socket.writableEnded || this.socket.destroyed;
  }

  /** Order operations on arrival. Each can stream output while its final message is pending. */
  reserve(): OutputSlot {
    if (this.isEnding) return { output: () => undefined, resolve: () => undefined };
    const entry: QueueEntry = { settled: false, messages: [] };
    this.queue.push(entry);
    return {
      output: (body) => {
        if (entry.settled || this.isEnding) return;
        const event: DebugProtocol.OutputEvent = { seq: 0, type: 'event', event: 'output', body };
        entry.messages.push(event);
        this.drain();
      },
      resolve: (message) => {
        if (entry.settled || this.isEnding) {
          return;
        }
        entry.settled = true;
        if (message) entry.messages.push(message);
        this.drain();
      }
    };
  }

  /** Reserve and resolve in one step: the message goes out behind everything already queued. */
  send(message: DebugProtocol.ProtocolMessage): void {
    this.reserve().resolve(message);
  }

  end(): void {
    if (this.isEnding) return;
    // An unfinished walk must not hold the final disconnect response behind it.
    // Flush already completed messages in order; late resolutions are discarded.
    for (const entry of this.queue) entry.settled = true;
    this.drain();
    this.ending = true;
    this.reverseSeqs.clear();
    this.socket.end();
  }

  destroy(): void {
    this.ending = true;
    this.queue.length = 0;
    this.reverseSeqs.clear();
    if (!this.closed) {
      this.socket.destroy();
    }
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const entry = this.queue[0];
      for (const message of entry.messages) this.write(message);
      entry.messages.length = 0;
      if (!entry.settled) return;
      this.queue.shift();
    }
  }

  private write(message: DebugProtocol.ProtocolMessage): void {
    if (this.isEnding) {
      return;
    }
    const engineSeq = message.seq;
    message.seq = ++this.outSeq;
    if (message.type === 'request') {
      this.reverseSeqs.set(message.seq, engineSeq);
    }
    this.socket.write(encodeDapMessage(message));
  }

  private onData(chunk: Buffer): void {
    if (this.isEnding) return;
    for (const message of this.decoder.push(chunk)) {
      this.dispatch(message);
    }
  }

  private dispatch(message: DebugProtocol.ProtocolMessage): void {
    switch (message.type) {
      case 'request':
        this.handlers.onMessage({ kind: 'request', request: message as DebugProtocol.Request });
        return;
      case 'response': {
        const response = message as DebugProtocol.Response;
        const engineSeq = this.reverseSeqs.get(response.request_seq);
        this.reverseSeqs.delete(response.request_seq);
        this.handlers.onMessage({ kind: 'response', response, engineSeq });
        return;
      }
      case 'event':
        this.handlers.onMessage({ kind: 'event', event: message as DebugProtocol.Event });
        return;
      default:
        this.logger.warn('client sent a message of unknown type', message);
    }
  }
}
