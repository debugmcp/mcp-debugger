import type { DebugProtocol } from '@vscode/debugprotocol';
import type { DisconnectAct } from '../dap-core/types.js';
import type { IDapClient } from './dap-proxy-interfaces.js';
import { DapRequestFailure, DapResponseError } from './dap-response-error.js';

// Publish the promise before the first action can synchronously re-enter.
export class ConnectionEnd<T> {
  private operation?: Promise<T>;

  get pending() { return this.operation; }

  run(action: () => Promise<T>): Promise<T> {
    return this.operation ??= Promise.resolve().then(action);
  }
}

export interface ChildCloseResult {
  closed: boolean;
  disconnect?: DisconnectAct;
  ending?: import('./ending-latch.js').DecodeEvidence;
}

export function disconnectResult(
  client: IDapClient, terminate: boolean, local: boolean,
  response?: DebugProtocol.Response & { synthetic?: boolean }, failure?: unknown, child = false
) {
  const kind = terminate ? 'terminate-disconnect' : 'detach';
  const closed = failure instanceof DapRequestFailure && failure.kind === 'shutdown';
  const stamp = (client.disconnectEnding ?? client.ending)?.disconnect;
  const synthetic = response?.synthetic;
  const message = failure instanceof Error ? failure.message : failure ? String(failure) : undefined;
  const refused = failure instanceof DapResponseError;
  const timedOut = local && !refused && /timed out/i.test(message ?? '');
  const closedBy = closed || timedOut ? 'worker' : stamp?.closedBy;
  // A matching T acknowledges the physical detach even if shutdown
  // later ends the response wait. A real reply still decides refusal.
  const by = synthetic || (terminate && !response && !refused) || (closedBy === 'worker' && !stamp?.terminated) ? undefined
    : response || refused ? 'response' : stamp?.terminated ? 'terminated' : stamp?.exited ? 'exited' : undefined;
  const acknowledged = !refused && (by === 'response' || by === 'terminated');
  const disconnect: DisconnectAct = {
    kind, ...stamp, written: !!stamp, connection: child ? 'child' : client.disconnectEnding ? 'target' : 'root',
    synthetic, by,
    outcome: synthetic ? (stamp ? 'no-answer' : 'not-sent') : response ? 'answered'
      : failure instanceof DapResponseError ? 'refused' : stamp ? 'no-answer' : 'not-sent',
    closedBy,
    message: message?.slice(0, 200)
  };
  return { disconnect, acknowledged, by, message, synthetic };
}
