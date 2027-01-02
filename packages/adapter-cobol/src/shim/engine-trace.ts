/**
 * The shim's own trace of its CodeLLDB traffic (issue #1662).
 *
 * The session's DAP trace (`DAP_TRACE=1`) records what the proxy exchanges with
 * the shim; this one records what the shim exchanges with the engine behind it,
 * plus the step machine's decisions, so a step that never ends can be told apart:
 * a stop the engine never sent, a stop the shim swallowed, or a request the
 * engine never answered. One ndjson record per line in the DAP trace's shape
 * (`{ts, conn, direction, payload}`): `conn` is `shim-engine` for a frame on the
 * engine socket (`direction` `out` or `in`, the payload under the engine's own
 * seq) and `shim-step` for a decision (`direction` `note`).
 *
 * Off unless the adapter passes `--engine-trace <file>`. Writes are synchronous
 * on one descriptor, so the last records before a kill are on disk and a frame
 * and a decision are in the file in the order they happened. Bounded by a byte
 * cap with one truncation marker. Nothing here may throw into the message path:
 * a file that cannot be written turns the trace off.
 */
import { closeSync, openSync, writeSync } from 'node:fs';
import { sanitizePayloadForLogging } from '@debugmcp/shared';

export const DEFAULT_ENGINE_TRACE_MAX_BYTES = 50 * 1024 * 1024;

export interface EngineTrace {
  readonly enabled: boolean;
  /** A frame on the engine socket, as written (`out`) or as decoded (`in`). */
  wire(direction: 'in' | 'out', payload: unknown): void;
  /** A decision of the shim's own (the step machine's). */
  note(payload: Record<string, unknown>): void;
  close(): void;
}

export const NOOP_ENGINE_TRACE: EngineTrace = {
  enabled: false,
  wire: () => undefined,
  note: () => undefined,
  close: () => undefined
};

/**
 * Memory contents travel base64-encoded (`readMemory` response `body.data`, `writeMemory`
 * request `arguments.data`), where the value-shape redaction cannot see a secret held in
 * the program's storage. The file keeps only their length; address, count, offset,
 * unreadable bytes and success stay.
 */
function withoutMemoryContents(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const message = payload as { type?: string; command?: string; body?: unknown; arguments?: unknown };
  if (message.command !== 'readMemory' && message.command !== 'writeMemory') return payload;
  const summarise = (holder: unknown): unknown => {
    if (!holder || typeof holder !== 'object') return holder;
    const data = (holder as { data?: unknown }).data;
    if (typeof data !== 'string') return holder;
    return { ...holder, data: `<${Buffer.from(data, 'base64').length} bytes>` };
  };
  return message.type === 'response'
    ? { ...message, body: summarise(message.body) }
    : { ...message, arguments: summarise(message.arguments) };
}

/** Return addresses are bigints; `JSON.stringify` throws on one. */
function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? `0x${value.toString(16)}` : value;
}

export function createEngineTrace(file: string | undefined, options: { maxBytes?: number } = {}): EngineTrace {
  if (!file) {
    return NOOP_ENGINE_TRACE;
  }
  const maxBytes = options.maxBytes ?? DEFAULT_ENGINE_TRACE_MAX_BYTES;
  let fd: number | undefined;
  let written = 0;
  let stopped = false;

  const append = (line: string): void => {
    fd ??= openSync(file, 'a');
    writeSync(fd, line);
  };

  const record = (conn: string, direction: string, payload: unknown): void => {
    if (stopped) return;
    let line: string;
    try {
      line = JSON.stringify({ ts: new Date().toISOString(), conn, direction, payload: sanitizePayloadForLogging(withoutMemoryContents(payload)) }, replacer) + '\n';
    } catch {
      // An unserialisable payload loses its one record.
      return;
    }
    try {
      const bytes = Buffer.byteLength(line, 'utf8');
      if (written + bytes > maxBytes) {
        stopped = true;
        append(JSON.stringify({ ts: new Date().toISOString(), conn, truncated: true, reason: `trace byte cap ${maxBytes} reached` }) + '\n');
        return;
      }
      append(line);
      written += bytes;
    } catch {
      // A file that cannot be opened or written ends the trace rather than failing every message.
      stopped = true;
    }
  };

  return {
    enabled: true,
    wire: (direction, payload) => record('shim-engine', direction, payload),
    note: (payload) => record('shim-step', 'note', payload),
    close: () => {
      stopped = true;
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // already gone
        }
        fd = undefined;
      }
    }
  };
}
