import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { DapFrameDecoder, encodeDapMessage } from '@debugmcp/shared';

type Request = DebugProtocol.Request;
type Frame = Omit<DebugProtocol.Event, 'seq'> | Omit<DebugProtocol.Response, 'seq'>;
export const event = (event: string, body?: object): Frame => ({ type: 'event', event, body });
export const stopped = (reason: string, threadId = 1) => event('stopped', { reason, threadId });
export const response = (r: Request, body: object = {}, message?: string): Frame => ({
  type: 'response', request_seq: r.seq, command: r.command, success: !message, message, body
});

export const threads = { threads: [{ id: 1, name: 'main' }, { id: 2, name: 'other' }] };
export function stack(name: string, stop: number, thread = 1) {
  const line = stop * 10 + thread;
  return { stackFrames: [{ name, line, id: line * 10, column: 1, source: { path: 'app.mock' } }] };
}

// A hold consumes exactly one matching request. The script owns its response
// (including the choice never to send one), independently of later holds.
export class ScriptedDapAdapter {
  private socket!: Socket;
  private seq = 0;
  private holds: Array<{ command: string; resolve: (r: Request) => void }> = [];
  readonly requests: Request[] = [];
  name = 'A';
  private stop = 0;
  reuseReference = false;
  fixedOrigin?: string;
  refuseDisconnectBeforeConfigurationDone = false;
  private configured = false;
  onConnection?: (peer: ScriptedDapAdapter) => void;

  frame(thread = 1) {
    return stack(this.name, this.stop, thread);
  }
  initial = 'entry';

  child?: ScriptedDapAdapter;

  reportChild() {
    this.child = new ScriptedDapAdapter();
    this.child.initial = 'breakpoint';
    this.socket.write(encodeDapMessage({
      type: 'request', command: 'startDebugging', seq: ++this.seq,
      arguments: { request: 'attach', configuration: { subProcessId: 4242, name: 'Child' } }
    } as Request));
    return this.child;
  }

  readonly connections: ScriptedDapAdapter[] = [];
  readonly replies: DebugProtocol.Response[] = [];
  private server = createServer(socket => {
    const peer = !this.socket || !this.child ? this : !this.child.socket ? this.child : new ScriptedDapAdapter();
    this.connections.push(peer);
    this.onConnection?.(peer);
    peer.accept(socket);
  });

  drop() {
    this.socket?.destroy();
  }

  stopListening() {
    if (this.server.listening) this.server.close();
  }

  get eof() { return once(this.socket, 'end').catch(() => this.order.push('reset')); }
  readonly order: string[] = [];

  private accept(socket: Socket) {
    socket.once('end', () => this.order.push('EOF'));
    this.socket = socket;
    socket.setNoDelay();
    const decoder = new DapFrameDecoder();
    socket.on('data', chunk => {
      for (const message of decoder.push(Buffer.from(chunk))) {
        if (message.type === 'response') this.replies.push(message as DebugProtocol.Response);
        if (message.type === 'request') this.receive(message as Request);
      }
    });
  }

  async listen() {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    const address = this.server.address();
    if (!address || typeof address === 'string') throw Error('Expected TCP address');
    return address.port;
  }

  async close() {
    for (const peer of this.connections) peer.socket.destroy();
    this.socket?.destroy();
    if (!this.server.listening) return;
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  hold(command: string) {
    return new Promise<Request>(resolve => this.holds.push({ command, resolve }));
  }

  send(...frames: Frame[]) {
    for (const frame of frames) {
      if ('event' in frame && frame.event === 'stopped') this.stop++;
    }
    this.order.push(...frames.map(f => f.type));
    this.socket.write(Buffer.concat(frames.map(frame => encodeDapMessage({ ...frame, seq: ++this.seq }))));
  }

  private receive(r: Request) {
    this.requests.push(r);
    const index = this.holds.findIndex(h => h.command === r.command);
    if (index >= 0) return this.holds.splice(index, 1)[0].resolve(r);
    switch (r.command) {
      case 'initialize':
        return this.send(response(r, { supportsConfigurationDoneRequest: true, supportsRestartRequest: true }));
      case 'launch':
      case 'attach':
        return this.send(response(r), event('initialized', {}));
      case 'configurationDone':
        this.configured = true;
        return this.send(response(r), ...(this.initial ? [stopped(this.initial)] : []));
      case 'disconnect':
        if (this.refuseDisconnectBeforeConfigurationDone && !this.configured) {
          return this.send(response(r, {}, 'Unknown request: disconnect'));
        }
        return this.send(response(r));
      case 'threads': return this.send(response(r, threads));
      case 'stackTrace': return this.send(response(r, this.frame(r.arguments.threadId)));
      case 'scopes': {
        const thread = Math.floor(r.arguments.frameId / 10) % 10;
        const variablesReference = this.reuseReference ? 7 : this.stop * 100 + thread * 10 + 1;
        return this.send(response(r, { scopes: [{ name: 'Locals', variablesReference, expensive: false }] }));
      }
      case 'variables': return this.send(response(r, { variables: [
        { name: 'who', value: this.name, variablesReference: 0 },
        { name: 'origin', value: this.fixedOrigin ?? ('stop ' + this.stop + ' ref ' + r.arguments.variablesReference), variablesReference: 0 }
      ] }));
      default: return this.send(response(r));
    }
  }
}
