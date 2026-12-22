// A continued event defaults an omitted flag to all threads. Only two known, different IDs
// can establish that an explicit single-thread resume excludes a stop.
export function resumeScope(body: { threadId?: number; allThreadsContinued?: boolean } | undefined) {
  const singleThreadId = body?.allThreadsContinued === false && typeof body.threadId === 'number'
    ? body.threadId : undefined;
  return {
    singleThreadId,
    covers: (threadId?: number) =>
      singleThreadId === undefined || typeof threadId !== 'number' || singleThreadId === threadId
  };
}

export function movement(command: string): boolean {
  return ['continue', 'next', 'stepIn', 'stepOut'].includes(command);
}

// Unlike continued events, moving replies need evidence before they can
// supersede a sibling's stop. An explicit continue flag takes precedence.
export function resumesAll(command: string, reported?: boolean, originAllStopped = false): boolean {
  return reported === true || ((command !== 'continue' || reported === undefined) && originAllStopped);
}

// A later single-thread acknowledgement must not erase an earlier all-thread
// boundary while a lookup is still holding stops back.
export class StopOrder {
  // stopSeq is assigned by the worker. Motion also includes dispatches
  // (even a refused one) and events that carry no new stop number.
  motionSeq = 0;
  latestStopSeq?: number;

  /** Keep worker numbers intact for writtenAfter comparisons. A direct
   * view event or legacy replay without a worker number takes the next one. */
  recordStop(body: object, seq = (this.latestStopSeq ?? 0) + 1): void {
    this.observe('stopped', seq);
    this.numbers.set(body, seq);
  }

  observe(event: string, seq?: number): void {
    if (event === 'stopped') this.latestStopSeq = seq;
    else if (!['continued', 'exited', 'terminated'].includes(event)) return;
    this.motionSeq++;
  }

  unanswered(seq?: number): boolean {
    return seq !== undefined && seq <= this.unansweredThrough;
  }

  private all = 0;
  private any = 0;
  private readonly threads = new Map<number, number>();
  // Unanswered writes suppress delayed records without asserting motion.
  unansweredThrough = 0;
  coveringContinues = 0;
  originAllStopped = false;
  readonly numbers = new WeakMap<object, number>();

  resume(seq: number, threadId: number | undefined, allThreadsContinued: boolean): void {
    if (!allThreadsContinued && threadId === undefined) return;
    const single = resumeScope({ threadId, allThreadsContinued }).singleThreadId;
    this.any = Math.max(this.any, seq);
    if (single === undefined) {
      this.all = Math.max(this.all, seq);
      for (const [id, through] of this.threads) if (through <= this.all) this.threads.delete(id);
    } else if (seq > this.all) {
      this.threads.set(single, Math.max(seq, this.threads.get(single) ?? 0));
    }
  }

  // With no thread on an uncertain stop, only an all-thread success
  // establishes motion. Keep Rule B's replay comparison separate.
  confirmed(seq: number | undefined, threadId: number | undefined): boolean {
    return threadId === undefined ? seq !== undefined && seq <= this.all : this.resumed(seq, threadId);
  }

  resumed(seq?: number, threadId?: number): boolean {
    const through = threadId === undefined ? this.any : this.threads.get(threadId) ?? 0;
    return seq !== undefined && seq <= Math.max(this.all, through);
  }
}

// Each root manager and adopted child view has a distinct sequence space.
// Neither DAP bodies nor public lastStop records acquire extra properties.
const views = new WeakMap<object, StopOrder>();
export function stopOrder(view: object): StopOrder {
  let order = views.get(view);
  if (!order) {
    order = new StopOrder();
    views.set(view, order);
  }
  return order;
}
