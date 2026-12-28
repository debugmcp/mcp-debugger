/**
 * TreeEndScheduler — the order a session tree's terminal work leaves the
 * worker in (issue #1541; docs/architecture/session-tree.md, "The order of a
 * tree's ends").
 *
 * One worker serves the root session and every child the adapter reports, and
 * each connection's end used to have its own hold: the root's a fixed drain
 * (issue #366), a js-debug fork's one CDP round trip for its last logpoint
 * lines (issue #1212). Nothing ordered the two, so a fork whose end the worker
 * had read first could be reported after its root, and the server, which
 * answers a tree's wait the moment the root's end lands, listed it running.
 *
 * The rule, and all it promises: before the first orderly end of a session
 * leaves, the end work its descendants had accepted before it has been
 * released. "Accepted" is the moment its slot is enqueued here, which is when
 * the worker's handler for the adapter's message runs (for the program
 * target of a js-debug launch, when its event leaves that target's chain).
 * "Released" means the slot's release ran; a release that throws is reported
 * and does not stop the slots after it (a child connection's batch also
 * attempts each of its sends on its own; the root's terminal task is one
 * unit). What is outside the rule:
 *
 * - work accepted after the session's end was accepted (a fork's end first
 *   read during the root's own drain), which is not waited for;
 * - work this scheduler is not given: losses (`reportLoss`, a child socket
 *   closing without an end), error reports of the worker itself, and the
 *   worker's own shutdown status;
 * - an explicitly closed lane (`exempt`), whose remaining work stops waiting
 *   for its descendants (the close answer then speaks for the session);
 * - whatever the parent does with an `adapter_exited`, which it fans out to
 *   every child view, and work still queued when the worker process exits.
 *
 * Each session has one lane: its slots leave in the order they were accepted.
 * An `end` slot also waits for the slots its descendants had pending when it
 * was accepted (a snapshot: a later descendant's work is not waited for). A
 * `follow` slot waits for its own lane only. Lineage is given by the caller
 * and never looked up here, so a session whose connection is gone still
 * orders its descendants' ancestors.
 *
 * Publication comes first: a slot and its completion are recorded before its
 * readiness is asked for or its release runs, so work enqueued from inside a
 * release (a synchronous sender re-entering) waits for it. Completion is
 * fail-open: every slot completes and is retired, whatever its readiness,
 * release or diagnostic does, and completion never rejects.
 */

export type TreeEndWork = 'end' | 'follow';
export type TreeEndStep = () => void | Promise<void>;

export interface TreeEndSlot {
  /** The session the work belongs to: its lane. */
  key: string;
  /** The session's ancestors, nearest first; `[]` for the root. */
  ancestors: readonly string[];
  /** `end`: an orderly terminal batch, which waits for its descendants' earlier work. `follow`: its own lane only. */
  work: TreeEndWork;
  /** Starts eagerly after publication, may enqueue on this lane and is awaited before release. */
  ready?: () => Promise<void> | void;
  /**
   * The sends. Runs once, after everything ahead of the slot and its
   * readiness. Several steps run as a promise chain (`.then(step)` each), so a
   * caller can keep the exact microtask schedule of a chain it replaces; a
   * step that throws ends the chain.
   */
  release: TreeEndStep | readonly TreeEndStep[];
  /** A synchronous release may run in this turn when nothing is ahead of it and it has no readiness. */
  immediate?: boolean;
  /** Best effort: a failure of the readiness or the release. A throwing diagnostic is swallowed. */
  onError?: (error: unknown) => void;
}

interface Entry {
  key: string;
  ancestors: readonly string[];
  done: Promise<void>;
}

interface Lane {
  tail: Promise<void>;
  pending: number;
  exempted: boolean;
  exemption: Promise<void>;
  exempt: () => void;
}

export class TreeEndScheduler {
  private readonly pending = new Set<Entry>();
  private readonly lanes = new Map<string, Lane>();

  /** Accept a slot. The returned promise fulfils once the slot is released and retired; it never rejects. */
  enqueue(slot: TreeEndSlot): Promise<void> {
    const lane = this.laneOf(slot.key);
    const descendants: Promise<void>[] = [];
    if (slot.work === 'end' && !lane.exempted) {
      for (const entry of this.pending) {
        if (entry.key !== slot.key && entry.ancestors.includes(slot.key)) descendants.push(entry.done);
      }
    }
    const ownTail = lane.pending > 0 ? lane.tail : undefined;
    const steps: readonly TreeEndStep[] = typeof slot.release === 'function' ? [slot.release] : slot.release;
    // The exemption this slot answers to: the lane's at acceptance. `forget`
    // gives a lane with work still pending a fresh one for what comes later.
    const exemption = lane.exemption;

    // Publish first so same-lane work enqueued from readiness or release waits for this slot.
    let complete!: () => void;
    const done = new Promise<void>((resolve) => { complete = resolve; });
    const entry: Entry = { key: slot.key, ancestors: slot.ancestors, done };
    this.pending.add(entry);
    lane.pending++;
    lane.tail = done;

    const report = (error: unknown): void => {
      try {
        slot.onError?.(error);
      } catch {
        // A diagnostic is best effort.
      }
    };
    let retired = false;
    const retire = (): void => {
      if (retired) return;
      retired = true;
      this.pending.delete(entry);
      lane.pending--;
      if (lane.pending === 0 && !lane.exempted && this.lanes.get(slot.key) === lane) this.lanes.delete(slot.key);
      complete();
    };

    if (slot.immediate && !slot.ready && !ownTail && descendants.length === 0 && steps.length === 1) {
      try {
        const result = steps[0]();
        if (result && typeof (result as Promise<void>).then === 'function') {
          (result as Promise<void>).then(retire, (error: unknown) => { report(error); retire(); });
          return done;
        }
      } catch (error) {
        report(error);
      }
      retire();
      return done;
    }

    let readiness: Promise<void> | undefined;
    if (slot.ready) {
      try {
        readiness = Promise.resolve(slot.ready()).catch(report);
      } catch (error) {
        report(error);
      }
    }
    // A promise chain, not an async function: with nothing ahead of it but
    // the lane's own earlier work, a slot starts each step in the same
    // microtask as `queue.then(step).then(step)` (the worker's root queue
    // before issue #1541, whose timing the ending schedules observe). It never
    // runs in the turn that accepted it (issue #746).
    let gate: Promise<unknown> = ownTail ?? Promise.resolve();
    const waits: Promise<unknown>[] = [];
    if (descendants.length > 0) waits.push(Promise.race([Promise.all(descendants), exemption]));
    if (readiness) waits.push(readiness);
    if (waits.length > 0) gate = Promise.all([gate, ...waits]);
    let chain: Promise<unknown> = gate;
    for (const step of steps) chain = chain.then(step);
    const tail: Promise<void> = chain.then(() => undefined, report);
    // Readiness may already have published a newer tail on this lane.
    if (lane.tail === done) lane.tail = tail;
    tail.then(retire, retire);
    return tail;
  }

  /**
   * The session is being closed explicitly: its work, outstanding and later,
   * stops waiting for its descendants (their own work is not touched). Its
   * own order is kept. `forget` ends the exemption for work accepted after it.
   */
  exempt(key: string): void {
    const lane = this.laneOf(key);
    if (lane.exempted) return;
    lane.exempted = true;
    lane.exempt();
  }

  /** Resolves once every slot accepted for the session, up to then and while waiting, is retired. */
  async idle(key: string): Promise<void> {
    for (let lane = this.lanes.get(key); lane && lane.pending > 0; lane = this.lanes.get(key)) {
      await lane.tail;
    }
  }

  /**
   * The session is gone: drop its lane, or, while work accepted on it is
   * still pending, keep the lane (its own order holds for what comes later)
   * and end its exemption: work accepted from now on waits for its
   * descendants again, the work already pending keeps the exemption it had.
   */
  forget(key: string): void {
    const lane = this.lanes.get(key);
    // Pending slots still need this promise if exempt is called later.
    if (!lane?.exempted) return;
    if (lane.pending === 0) {
      this.lanes.delete(key);
      return;
    }
    lane.exempted = false;
    lane.exemption = new Promise<void>((resolve) => { lane.exempt = resolve; });
  }

  /** Bookkeeping, for tests and diagnostics. */
  pendingCount(): number {
    return this.pending.size;
  }

  laneCount(): number {
    return this.lanes.size;
  }

  private laneOf(key: string): Lane {
    let lane = this.lanes.get(key);
    if (!lane) {
      let exempt!: () => void;
      const exemption = new Promise<void>((resolve) => { exempt = resolve; });
      lane = { tail: Promise.resolve(), pending: 0, exempted: false, exemption, exempt };
      this.lanes.set(key, lane);
    }
    return lane;
  }
}
