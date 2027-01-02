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
import { closeSync, fstatSync, openSync, writeSync } from 'node:fs';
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

/** Return addresses are bigints; `JSON.stringify` throws on one. */
function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? `0x${value.toString(16)}` : value;
}

const MAX_RECORD_BYTES = 1024 * 1024;

// Bound the traversal before the sanitizer copies the tree and runs regexes on
// strings. Charge each node as well as text, then check exact encoded bytes
// after escaping. Stop at the first excess without visiting later fields.
function oversized(payload: unknown): { length?: number } | undefined {
  let remaining = MAX_RECORD_BYTES;
  const ancestors = new Set<object>();
  function visit(value: unknown, depth: number): { length?: number } | undefined {
    if (typeof value === 'string') {
      if (value.length > remaining || (remaining -= Buffer.byteLength(value)) < 0) {
        return { length: value.length };
      }
    }
    remaining -= 8;
    if (remaining < 0 || depth > 100) return {};
    if (!value || typeof value !== 'object' || ancestors.has(value)) return;
    ancestors.add(value);
    if (Array.isArray(value)) {
      if (value.length * 8 > remaining) return { length: value.length };
      for (const item of value) {
        const excess = visit(item, depth + 1);
        if (excess) return excess;
      }
    } else {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        remaining -= key.length;
        if (remaining < 0) return { length: key.length };
        const excess = visit((value as Record<string, unknown>)[key], depth + 1);
        if (excess) return excess;
      }
    }
    ancestors.delete(value);
  }
  return visit(payload, 0);
}

export function createEngineTrace(file: string | undefined, options: { maxBytes?: number } = {}): EngineTrace {
  if (!file) {
    return NOOP_ENGINE_TRACE;
  }
  const maxBytes = options.maxBytes ?? DEFAULT_ENGINE_TRACE_MAX_BYTES;
  let fd: number | undefined;
  let written = 0;
  let stopped = false;

  const append = (descriptor: number, line: Buffer): void => {
    let offset = 0;
    while (offset < line.length) {
      try {
        const count = writeSync(descriptor, line, offset, line.length - offset);
        if (count === 0) throw new Error('trace write made no progress');
        written += count;
        offset += count;
      } catch {
        // A transient failure may still let us finish this JSON line. On a
        // second failure try only the newline, never loop on a stalled fd.
        const retry = !stopped && offset > 0;
        stopped = true;
        if (retry) continue;
        if (offset) written += writeSync(descriptor, '\n');
        break;
      }
    }
  };

  const record = (conn: string, direction: string, payload: unknown): void => {
    if (stopped) return;
    try {
      if (fd === undefined) {
        fd = openSync(file, 'a');
        written = fstatSync(fd).size;
      }
    } catch {
      stopped = true;
      return;
    }
    const ts = new Date().toISOString();
    let line: Buffer;
    try {
      const excess = oversized(payload);
      const header = { ts, conn, direction };
      const entry = excess ? { ...header, truncated: true, ...excess }
        : { ...header, payload: sanitizePayloadForLogging(payload) };
      line = Buffer.from(JSON.stringify(entry, replacer) + '\n');
      if (line.length > MAX_RECORD_BYTES) {
        line = Buffer.from(JSON.stringify({ ...header, truncated: true, bytes: line.length }) + '\n');
      }
    } catch {
      // An unserialisable payload loses its one record.
      return;
    }
    try {
      if (written + line.length > maxBytes) {
        stopped = true;
        line = Buffer.from(JSON.stringify({ ts, conn, truncated: true, reason: `trace byte cap ${maxBytes} reached` }) + '\n');
      }
      append(fd, line);
    } catch {
      stopped = true;
    }
  };

  return {
    get enabled() { return !stopped; },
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
