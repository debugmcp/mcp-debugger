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

interface OutputPageEntry extends SessionOutputEntry {
  repeat?: number;
  lastTimestamp?: number;
}

export interface OutputReadResult {
  entries: OutputPageEntry[];
  collapsedRuns?: number;
  /** Raw masked events covered by this page, including those grouped into runs. */
  masked?: number;
  /** Retained range across all pages, omitted when empty. */
  oldestSeq?: number;
  newestSeq?: number;
  /** Last raw seq covered, or the requested cursor capped at the last issued seq. */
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

  readTail(count: number, collapseRepeats = true): OutputReadResult {
    const size = Math.min(OUTPUT_BUFFER_CAP, Math.max(1, Math.trunc(count) || 1));
    return this.read(this.nextSeq - 1 - size, size, collapseRepeats);
  }

  read(since: number, limit: number, collapseRepeats = true): OutputReadResult {
    const cursor = Math.max(0, since || 0);
    const matched = this.entries.filter(e => e.seq > cursor);
    const size = Math.max(1, Math.trunc(limit) || 1);
    const page: OutputPageEntry[] = [];
    let consumed = 0;
    let collapsedRuns = 0;
    let masked = 0;
    while (consumed < matched.length && page.length < size) {
      const { categoryOmitted: _omitted, ...first } = matched[consumed];
      // Compare complete chunks only. Equal truncated prefixes can hide different endings.
      let end = consumed + 1;
      if (collapseRepeats && !first.truncated) {
        while (end < matched.length && !matched[end].truncated &&
          matched[end].breakpointId === first.breakpointId &&
          matched[end].category === first.category && matched[end].output === first.output) {
          end++;
        }
      }
      // Leave a pair to page one entry at a time, even in the last slot.
      const repeat = end - consumed;
      if (first.redacted) masked++;
      if (repeat < 3) {
        page.push(first);
        consumed++;
        continue;
      }
      for (let i = consumed + 1; i < end; i++) {
        if (matched[i].redacted) {
          first.redacted = true;
          masked++;
        }
      }
      page.push({ ...first, repeat, lastTimestamp: matched[end - 1].timestamp });
      consumed = end;
      collapsedRuns++;
    }
    return {
      entries: page,
      ...(masked ? { masked } : {}),
      ...(collapsedRuns ? { collapsedRuns } : {}),
      ...(this.entries.length ? { oldestSeq: this.entries[0].seq, newestSeq: this.nextSeq - 1 } : {}),
      nextSince: consumed ? matched[consumed - 1].seq : Math.min(cursor, this.nextSeq - 1),
      hasMore: matched.length > consumed,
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
