/**
 * An observation is published only with the answer that contains it. The MCP
 * scope spans source/footprint enrichment too; direct SessionManager callers
 * publish at their return boundary. Scopes are per async call, never per session.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { SessionState, type Deadline } from '@debugmcp/shared';
import { ErrorMessages } from '../../utils/error-messages.js';

interface Publication { shown: (payload: unknown) => boolean; commit: () => void }
interface EnrichmentLocation { file: string; line: number; unresolvedSource?: boolean }
export interface StopEnrichment {
  context?: { lineContent: string; surrounding: Array<{ line: number; content: string }> };
  staleBuild?: string;
}
type EnrichStop = (sessionId: string, location: EnrichmentLocation) => Promise<StopEnrichment>;
interface AnswerScope { publications: Publication[]; deadlines: Deadline[]; enrich?: EnrichStop }
const scopes = new AsyncLocalStorage<AnswerScope>();
const refreshers = new WeakMap<object, () => void>();
const managerAnswers = new WeakSet<object>();
const enrichments = new WeakMap<object, StopEnrichment>();

/** Lets handlers recognize manager answers even after the session was removed. */
export function isTrackedStopAnswer(value: unknown): boolean {
  return typeof value === 'object' && value !== null && managerAnswers.has(value);
}

export async function withStopAnswerEffects<T>(work: () => Promise<T>, enrich?: EnrichStop): Promise<T> {
  const scope: AnswerScope = { publications: [], deadlines: [], enrich };
  return scopes.run(scope, async () => {
    try { return await work(); }
    finally { for (const budget of scope.deadlines) budget.dispose(); }
  });
}

/** True when the tool scope owns disposal; otherwise the reader uses finally. */
export function retainStopAnswerDeadline(budget: Deadline): boolean {
  const scope = scopes.getStore();
  if (!scope) return false;
  if (!scope.deadlines.includes(budget)) scope.deadlines.push(budget);
  return true;
}

export function stopAnswerDeadline(): Deadline | undefined { return scopes.getStore()?.deadlines[0]; }

/** Called inside the pinned transaction, so its caller checks identity afterwards. */
export async function enrichPinnedStop(sessionId: string, location: EnrichmentLocation, budget: Deadline): Promise<void> {
  const enrich = scopes.getStore()?.enrich;
  if (!enrich || budget.expired) return;
  const result = await budget.race(enrich(sessionId, location));
  enrichments.set(location, result);
}

export function stopEnrichmentFor(location: object): StopEnrichment | undefined { return enrichments.get(location); }

/** Source/build reads belong to the same answer budget as its debugger reads. */
export async function readStopEnrichment<T>(work: () => Promise<T>, answer: Record<string, unknown>): Promise<T | undefined> {
  const budget = stopAnswerDeadline();
  try { return budget ? await budget.request(work) : await work(); }
  catch (error) {
    if (!budget?.expired) throw error;
    const data = answer.data && typeof answer.data === 'object' ? answer.data as Record<string, unknown> : undefined;
    for (const part of [answer, data]) {
      if (!part) continue;
      for (const field of ['location', 'context', 'snapshot', 'threadId']) delete part[field];
      part.note = ErrorMessages.stopReadBudgetExpired(budget.budgetMs);
    }
    return undefined;
  }
}

function visit(value: unknown, action: (value: object) => void, seen = new Set<object>()): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  action(value);
  for (const child of Object.values(value)) visit(child, action, seen);
}

export function publishStopEffect(commit: () => void, shown: (payload: unknown) => boolean): void {
  const scope = scopes.getStore();
  if (scope) scope.publications.push({ commit, shown });
  else commit();
}

export function containsStopValue(payload: unknown, value: object): boolean {
  let found = false;
  visit(payload, item => { found ||= item === value; });
  return found;
}

export function containsStopNote(payload: unknown, note: string): boolean {
  let found = false;
  visit(payload, item => {
    const text = (item as { note?: unknown }).note;
    found ||= typeof text === 'string' && text.includes(note);
  });
  return found;
}

/** Re-read state after the handler's own awaits, immediately before serialization. */
export function refreshStopAnswer(payload: unknown): void {
  visit(payload, item => refreshers.get(item)?.());
}

export function beforeStopAnswerReturn(answer: object, refresh: () => void): void {
  const previous = refreshers.get(answer);
  refreshers.set(answer, () => { previous?.(); refresh(); });
}

export function publishReturnedStopEffects(payload: unknown): void {
  const scope = scopes.getStore();
  if (!scope) return;
  for (const publication of scope.publications.splice(0)) if (publication.shown(payload)) publication.commit();
}

const STOP_FIELDS = ['location', 'context', 'snapshot', 'threadId', 'note', 'reason', 'stopReason', 'rawStopReason', 'lastStop'];
export function trackStopAnswerState<T extends object>(answer: T, state: () => SessionState | undefined): T {
  managerAnswers.add(answer);
  const data = (answer as { data?: unknown }).data;
  if (data && typeof data === 'object') managerAnswers.add(data);
  const refresh = () => {
    const record = answer as Record<string, unknown>;
    const current = state() ?? SessionState.STOPPED;
    if (record.state === undefined) return;
    const data = record.data && typeof record.data === 'object' ? record.data as Record<string, unknown> : undefined;
    const invalidLanding = current !== SessionState.PAUSED && [record, data].some(part => part && (part.location || part.snapshot || part.context));
    if (record.state === current && !invalidLanding) return;
    // This is an outbound projection, never a ManagedSession state write.
    Object.assign(record, { state: current });
    for (const part of [record, data]) {
      if (!part) continue;
      for (const field of STOP_FIELDS) delete part[field];
      part.message = current === SessionState.RUNNING
        ? 'The program resumed while this answer was being read.'
        : current === SessionState.PAUSED
          ? 'The program paused while this answer was being read. Call get_stack_trace to read the stop.'
          : 'The session ended while this answer was being read.';
      if (current !== SessionState.RUNNING) delete part.pending;
      if ('stopOnEntrySuccessful' in part && current !== SessionState.PAUSED) part.stopOnEntrySuccessful = false;
    }
  };
  refresh();
  refreshers.set(answer, refresh);
  return answer;
}
