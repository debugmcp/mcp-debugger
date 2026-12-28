/**
 * Core types for the functional DAP handling
 */
import { DebugProtocol } from '@vscode/debugprotocol';

export interface DisconnectAct {
  kind: 'detach' | 'terminate-disconnect';
  outcome: 'sent' | 'answered' | 'refused' | 'no-answer' | 'not-sent' | 'unknown' | 'synthetic' | 'socket' | 'tracker';
  by?: 'response' | 'terminated' | 'exited';
  written?: boolean;
  connection?: 'root' | 'target' | 'child';
  seq?: number;
  beforeWrite?: string;
  terminated?: boolean;
  exited?: boolean;
  writeError?: string;
  synthetic?: boolean;
  closedBy?: 'adapter' | 'worker';
  motion?: string;
  motionAnswered?: boolean;
  message?: string;
}

/**
 * Pending request information (pure data, no timeout logic)
 */
export interface PendingRequest {
  readonly requestId: string;
  readonly command: string;
  readonly seq: number;
  readonly timestamp: number;
}

/**
 * Immutable state representation for a DAP session
 */
export interface DAPSessionState {
  readonly sessionId: string;
  readonly initialized: boolean;
  readonly pendingRequests: ReadonlyMap<string, PendingRequest>;
  // Additional state can be added here as we expand
}

/**
 * Commands that the functional core can emit (but not execute)
 */
export type DAPCommand = 
  | { type: 'sendToClient'; message: DebugProtocol.Response | DebugProtocol.Event }
  | { type: 'sendToProxy'; command: Record<string, unknown> }
  | { type: 'log'; level: 'info' | 'error' | 'warn' | 'debug'; message: string; data?: unknown }
  | { type: 'emitEvent'; event: string; args: unknown[] }
  | { type: 'killProcess' };

/**
 * Result of processing a DAP message
 */
export interface DAPProcessingResult {
  commands: DAPCommand[];
  newState?: DAPSessionState;
}

/**
 * Message types from proxy (matching current ProxyManager implementation)
 */
export type ProxyStatusMessage =
  | { type: 'status'; sessionId: string; status: 'proxy_minimal_ran_ipc_test'; message?: string }
  | { type: 'status'; sessionId: string; status: 'init_received'; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'adapter_connected'; expectsProgramTarget?: boolean; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'program_target_connected'; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'adapter_configured_and_launched'; stopSeq?: number; lastStop?: DebugProtocol.StoppedEvent['body']; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'adapter_capabilities'; capabilities: DebugProtocol.Capabilities; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'function_breakpoints_synced'; functionBreakpoints: Array<{ name: string; verified: boolean; id?: number; line?: number; source?: string; message?: string; refused?: boolean }>; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'breakpoints_synced'; breakpoints: Array<{ id?: string; file: string; line: number; verified: boolean; adapterId?: number; boundLine?: number; message?: string; refused?: boolean }>; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'adapter_notice'; note: string; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'adapter_spawned'; pid?: number; data?: unknown }
  /** The worker spawned no adapter: it dials a DAP server that is already listening (issue #1139). `listener` is the policy's phrase for what should be there. */
  | { type: 'status'; sessionId: string; status: 'direct_connect'; host: string; port: number; listener?: string; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'dap_handshake_stage'; stage: 'transport_connected' | 'request_pending' | 'response_received'; command?: string; data?: unknown }
  /** The worker's pre-detach resume outcome (issue #763): a continue sent ahead of an attach-mode disconnect. */
  | { type: 'status'; sessionId: string; status: 'pre_detach_resume'; motion?: string; motionAnswered?: boolean; outcome?: 'answered' | 'refused' | 'expired' | 'no-answer'; trigger: 'detach' | 'close' | 'shutdown'; threadId?: number; resumed: boolean; error?: string; data?: unknown }
  /**
   * What the adapter did with a detaching disconnect (issue #1148): answered it, sent `terminated` in
   * reply, or neither; and whether an `exited` event says the program ended instead of being released.
   */
  | { type: 'status'; sessionId: string; status: 'detach_result'; disconnect?: DisconnectAct; trigger: 'detach' | 'close' | 'shutdown'; acknowledged: boolean; by?: 'response' | 'terminated'; debuggeeExited?: boolean; error?: string; data?: unknown }
  /** A child the debuggee started (the session tree, issue #1081), held by the worker under `reportId` until adopted or released. */
  | { type: 'status'; sessionId: string; status: 'child_reported'; reportId: string; targetId: string; name: string; configuration: Record<string, unknown>; data?: unknown }
  | { type: 'status'; sessionId: string; status: 'adapter_exited' | 'dap_connection_closed' | 'terminated'; disconnect?: DisconnectAct; code?: number | null; signal?: NodeJS.Signals | null; expected?: boolean; stderrTail?: string[]; data?: unknown };

export type ProxyDapEventMessage = { 
  type: 'dapEvent';
  stopSeq?: number;
  sessionId: string; 
  event: string; 
  body?: unknown; 
  data?: unknown 
};

export type ProxyDapResponseMessage = { 
  type: 'dapResponse';
  writtenAfter?: number;
  failureKind?: import('../proxy/dap-response-error.js').WorkerFailureKind;
  sessionId: string; 
  requestId: string; 
  success: boolean; 
  response?: DebugProtocol.Response; 
  body?: unknown; 
  error?: string;
  data?: unknown;
};

export type ProxyErrorMessage = { 
  type: 'error'; 
  sessionId: string; 
  message: string;
  /** The adapter process's last stderr lines (issue #897). */
  stderrTail?: string[]; 
  data?: unknown 
};

export type ProxyMessage = (ProxyStatusMessage | ProxyDapEventMessage | ProxyDapResponseMessage | ProxyErrorMessage) & {
  ending?: import('../proxy/ending-latch.js').DecodeEvidence;
};
