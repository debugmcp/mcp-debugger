/**
 * Per-session ring buffer for debuggee output (issue #218).
 *
 * Holds the DAP 'output' events captured for one launch. Bounded in both
 * entry count and per-entry size so a chatty debuggee cannot grow server
 * memory without limit.
 */
import { SessionOutputEntry } from '@debugmcp/shared';

/** Maximum retained entries per launch; oldest are evicted beyond this. */
export const OUTPUT_BUFFER_CAP = 1000;
/** Per-entry size cap; longer chunks are cut and flagged `truncated`. */
export const MAX_OUTPUT_ENTRY_CHARS = 8192;

/**
 * Internal buffered record: extends the public wire entry with whether the
 * source omitted an explicit DAP `category` (issue #1277). Stripped by `read()`
 * and `push()` so it never appears in `get_output`, events, or resources.
 */
export interface BufferedOutputEntry extends SessionOutputEntry {
  categoryOmitted?: boolean;
}

export interface OutputReadResult {
  entries: SessionOutputEntry[];
  /** Retained range across all pages, omitted when empty. */
  oldestSeq?: number;
  newestSeq?: number;
  /** Last returned seq, or the requested cursor capped at the last issued seq. */
  nextSince: number;
  /** True when more entries matched than `limit` allowed */
  hasMore: boolean;
  /** Total entries evicted from the buffer since launch */
  dropped: number;
}

export class OutputRingBuffer {
  // A late hit can follow removal. This history expires with the launch buffer.
  private readonly removedLogpoints = new Set<string>();

  rememberRemovedLogpoint(id: string): void {
    this.removedLogpoints.add(id);
    if (this.removedLogpoints.size > 256) {
      this.removedLogpoints.delete(this.removedLogpoints.values().next().value!);
    }
  }

  wasLogpoint(id: string): boolean {
    return this.removedLogpoints.has(id);
  }

  private entries: BufferedOutputEntry[] = [];
  private nextSeq = 1;
  private droppedCount = 0;

  constructor(private readonly cap: number = OUTPUT_BUFFER_CAP) {}

  push(
    category: string,
    output: string,
    timestamp: number = Date.now(),
    flags?: { redacted?: boolean; categoryOmitted?: boolean; breakpointId?: string }
  ): SessionOutputEntry {
    const truncated = output.length > MAX_OUTPUT_ENTRY_CHARS;
    const publicEntry: SessionOutputEntry = {
      seq: this.nextSeq++,
      ...(flags?.breakpointId && { breakpointId: flags.breakpointId }),
      category,
      output: truncated ? output.slice(0, MAX_OUTPUT_ENTRY_CHARS) : output,
      timestamp,
      ...(truncated ? { truncated: true } : {}),
      ...(flags?.redacted ? { redacted: true } : {})
    };
    const stored: BufferedOutputEntry = flags?.categoryOmitted
      ? { ...publicEntry, categoryOmitted: true }
      : publicEntry;
    this.entries.push(stored);
    if (this.entries.length > this.cap) {
      this.entries.shift();
      this.droppedCount++;
    }
    return publicEntry;
  }

  readTail(count: number): OutputReadResult {
    const size = Math.min(OUTPUT_BUFFER_CAP, Math.max(1, Math.trunc(count) || 1));
    return this.read(this.nextSeq - 1 - size, size);
  }

  read(since: number, limit: number): OutputReadResult {
    const cursor = Math.max(0, since || 0);
    const matched = this.entries.filter(e => e.seq > cursor);
    const page = matched.slice(0, Math.max(1, limit || 1)).map(({ categoryOmitted: _omitted, ...entry }) => entry);
    return {
      entries: page,
      ...(this.entries.length ? { oldestSeq: this.entries[0].seq, newestSeq: this.nextSeq - 1 } : {}),
      nextSince: page.length > 0 ? page[page.length - 1].seq : Math.min(cursor, this.nextSeq - 1),
      hasMore: matched.length > page.length,
      dropped: this.droppedCount
    };
  }

  /** Internal snapshot retaining `categoryOmitted` for `outputTail` / `outputBeforeFailure` (#1277). */
  readBuffered(): readonly BufferedOutputEntry[] {
    return this.entries;
  }

  /**
   * Verbatim concatenation of every retained chunk, in arrival order —
   * what a terminal running the program would have shown (all categories
   * interleaved). Used by the debug://sessions/{id}/output resource.
   */
  renderText(): string {
    return this.entries.map(e => e.output).join('');
  }

  /**
   * The last `maxChars` characters of the transcript, gathered from the newest entries back —
   * what a policy reads the program's end from (issue #877) without joining a full buffer.
   */
  renderTail(maxChars: number): string {
    if (maxChars <= 0) {
      return '';
    }
    const parts: string[] = [];
    let length = 0;
    for (let i = this.entries.length - 1; i >= 0 && length < maxChars; i--) {
      parts.push(this.entries[i].output);
      length += this.entries[i].output.length;
    }
    return parts.reverse().join('').slice(-maxChars);
  }
}
