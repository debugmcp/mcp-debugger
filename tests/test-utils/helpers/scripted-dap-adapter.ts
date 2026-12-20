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
export function stack(name: string, line: number) {
  return { stackFrames: [{ name, line, id: 11, column: 1, source: { path: 'app.mock' } }] };
}

// A hold consumes exactly one matching request. The script owns its response
// (including the choice never to send one), independently of later holds.
export class ScriptedDapAdapter {
  private socket!: Socket;
  private seq = 0;
  private holds: Array<{ command: string; resolve: (r: Request) => void }> = [];
  readonly requests: Request[] = [];
  name = 'A';
  line = 1;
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

  private server = createServer(socket => (this.socket && this.child ? this.child : this).accept(socket));

  private accept(socket: Socket) {
    this.socket = socket;
    socket.setNoDelay();
    const decoder = new DapFrameDecoder();
    socket.on('data', chunk => {
      for (const message of decoder.push(Buffer.from(chunk))) {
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
    this.child?.socket?.destroy();
    this.socket?.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  hold(command: string) {
    return new Promise<Request>(resolve => this.holds.push({ command, resolve }));
  }

  send(...frames: Frame[]) {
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
        return this.send(response(r), ...(this.initial ? [stopped(this.initial)] : []));
      case 'threads': return this.send(response(r, threads));
      case 'stackTrace': return this.send(response(r, stack(this.name, this.line)));
      case 'scopes': return this.send(response(r, { scopes: [{ name: 'Locals', variablesReference: 7, expensive: false }] }));
      case 'variables': return this.send(response(r, { variables: [{ name: 'who', value: this.name, variablesReference: 0 }] }));
      default: return this.send(response(r));
    }
  }
}
