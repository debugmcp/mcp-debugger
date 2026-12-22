// A continued event defaults an omitted flag to all threads. Only two known, different IDs
// can establish that an explicit single-thread resume excludes a stop.
function isUnanchored(threadId?: number): threadId is undefined {
  return typeof threadId !== 'number';
}

export function resumeScope(body: { threadId?: number; allThreadsContinued?: boolean } | undefined) {
  const singleThreadId = body?.allThreadsContinued === false && typeof body.threadId === 'number'
    ? body.threadId : undefined;
  return {
    singleThreadId,
    covers: (threadId?: number) =>
      singleThreadId === undefined || isUnanchored(threadId) || singleThreadId === threadId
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

// Parent-only identity shared by all dispatches of one tool step.
export interface StepOwner {
  readonly boundary: object;
  readonly threadId?: number;
  readonly motionAtBind: number;
}

// A later single-thread acknowledgement must not erase an earlier all-thread
// boundary while a lookup is still holding stops back.
export class StopOrder {
  // stopSeq is assigned by the worker. Motion also includes dispatches
  // (even a refused one) and events that carry no new stop number.
  private motionSeq = 0;
  private allMotion = 0;
  private readonly threadMotion = new Map<number, number>();
  private reportedMissing = false;
  private boundary = {};
  private step?: { owner: StepOwner; threadId: number; landing?: number };

  beginStep(threadId?: number): StepOwner {
    return { boundary: this.boundary, threadId, motionAtBind: this.motionFor(threadId) };
  }

  ownsLanding(owner?: StepOwner, seq?: number): boolean {
    return !!owner && seq !== undefined && this.step?.owner === owner && this.step.landing === seq;
  }

  // A pause can interrupt an engine walk without resuming a paused thread.
  // Invalidate attribution separately from Rule B and read acceptance.
  interruptStep(): void {
    this.boundary = {};
    this.step = undefined;
  }

  latestStopSeq?: number;

  // Only a known sibling is excluded by a single-thread resume. An
  // unanchored stop sees every motion, just as it does in resumed().
  motionFor(threadId?: number): number {
    return isUnanchored(threadId) ? this.motionSeq : this.threadMotion.get(threadId) ?? this.allMotion;
  }

  private advance(scope = resumeScope(undefined)): void {
    const id = scope.singleThreadId;
    this.motionSeq++;
    if (id === undefined) {
      this.allMotion = this.motionSeq;
      this.threadMotion.clear();
    } else {
      this.threadMotion.set(id, this.motionSeq);
    }
  }

  // Before the reply only the origin can establish all-thread coverage.
  // A refusal still invalidates in-flight reads, without superseding the stop.
  dispatch(command: string, threadId: number | undefined, originAllStopped: boolean, owner?: StepOwner): void {
    // First dispatch requires an uninterrupted bind. A token-position
    // repeat instead has to own the immediately preceding landing.
    const first = owner && owner.boundary === this.boundary &&
      (owner.threadId === undefined || owner.threadId === threadId) &&
      owner.motionAtBind === this.motionFor(owner.threadId);
    const repeat = this.ownsLanding(owner, this.latestStopSeq) && this.step?.threadId === threadId;
    this.interruptStep();
    if (owner && threadId !== undefined && (first || repeat)) this.step = { owner, threadId };
    this.advance(movement(command)
      ? resumeScope({ threadId, allThreadsContinued: resumesAll(command, undefined, originAllStopped) })
      : undefined);
  }

  /** Keep worker numbers intact for writtenAfter comparisons. A direct
   * view event or legacy replay without a worker number takes the next one. */
  recordStop(body: object, seq?: number, diagnostic?: { view: string; error: (message: string) => void }): void {
    if (seq === undefined) {
      if (diagnostic && !this.reportedMissing) {
        this.reportedMissing = true;
        const reason = 'reason' in body ? body.reason : 'unknown';
        diagnostic.error(`[StopOrder ${diagnostic.view}] Unnumbered stop (reason=${reason}), using arrival order`);
      }
      seq = (this.latestStopSeq ?? 0) + 1;
    }
    this.originAllStopped = 'allThreadsStopped' in body && body.allThreadsStopped === true;
    // Only the first stop after an owned write is a candidate. Even a
    // held stop that Rule B later classifies as resumed breaks the chain.
    this.boundary = {};
    if (this.step && this.step.landing === undefined) this.step.landing = seq;
    else this.step = undefined;
    this.latestStopSeq = seq;
    this.numbers.set(body, seq);
    this.advance();
  }

  observe(event: string, body?: Parameters<typeof resumeScope>[0]): void {
    if (event === 'continued') {
      const scope = resumeScope(body);
      // While dispatched, any covering continued acknowledges this step.
      // After landing it is a new resume. Siblings do not cover this thread.
      if (this.step?.landing !== undefined && scope.covers(this.step.threadId)) this.interruptStep();
      this.advance(scope);
    } else if (event === 'exited' || event === 'terminated') {
      this.interruptStep();
      this.advance();
    }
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
    return isUnanchored(threadId) ? seq !== undefined && seq <= this.all : this.resumed(seq, threadId);
  }

  resumed(seq?: number, threadId?: number): boolean {
    const through = isUnanchored(threadId) ? this.any : this.threads.get(threadId) ?? 0;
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
