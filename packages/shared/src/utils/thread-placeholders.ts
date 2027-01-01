/**
 * Thread entries an engine lists that are not threads (issue #1643).
 *
 * DAP gives a client no way to tell a thread from a placeholder: `Thread.id`
 * has no reserved value, and js-debug's one real thread has id 0. So each
 * engine declares its own placeholders as data on its policy
 * (`AdapterPolicy.threadPlaceholders`), matched exactly on id AND name, and
 * the one place an engine's answer enters the server (`EngineWireFunnel`'s
 * raw-answer reading, plus the COBOL shim's own read of CodeLLDB) turns a
 * `threads` answer through `readThreadList`. What the engine meant by its
 * placeholder rides in the same answer, in a server-reserved field that only
 * `threadsUnlistedOf` reads.
 */

/**
 * Why a `threads` answer listed no thread: the engine answered its placeholder
 * for a running program (`running`), or one for threads it could not list
 * (`unavailable`). Every signature that carries the verdict uses this type.
 */
export type ThreadsUnlisted = 'running' | 'unavailable';

/** One entry an engine lists in place of threads, and what it means. */
export interface ThreadPlaceholder {
  readonly id: number;
  readonly name: string;
  readonly means: ThreadsUnlisted;
}

/**
 * Where the funnel puts the verdict, on a `threads` answer whose list it
 * emptied: a body field no DAP client reads, stripped from anything an adapter
 * sends and from anything the DAP mirror writes to an IDE.
 */
export const ENGINE_THREADS_UNLISTED_FIELD = '__mcpDebuggerThreadsUnlisted';

const REASONS: ReadonlySet<string> = new Set<ThreadsUnlisted>(['running', 'unavailable']);

export interface ThreadListReading<T> {
  /** The listed entries that are threads, in the engine's order. */
  readonly threads: T[];
  /** Set only when nothing listed was a thread. */
  readonly unlisted?: ThreadsUnlisted;
}

function matchOf(entry: unknown, placeholders: ReadonlyArray<ThreadPlaceholder>): ThreadPlaceholder | undefined {
  if (entry === null || typeof entry !== 'object') return undefined;
  const { id, name } = entry as { id?: unknown; name?: unknown };
  if (typeof id !== 'number' || typeof name !== 'string') return undefined;
  return placeholders.find((p) => p.id === id && p.name === name);
}

/**
 * Read an engine's thread list against its declared placeholders. Undefined
 * when no entry is a declared placeholder: the list is the engine's as it
 * came. Otherwise every declared entry is removed, wherever it stands; the
 * verdict is given only when nothing real remains, and it is the entry's own
 * meaning only for the documented shape, the placeholder alone. Any other
 * list of placeholders only is read as `unavailable`: no engine documents it.
 */
export function readThreadList<T>(
  threads: ReadonlyArray<T>,
  placeholders: ReadonlyArray<ThreadPlaceholder> | undefined
): ThreadListReading<T> | undefined {
  if (!placeholders || placeholders.length === 0 || !Array.isArray(threads)) return undefined;
  const matches = threads.map((entry) => matchOf(entry, placeholders));
  if (!matches.some((m) => m !== undefined)) return undefined;
  const real = threads.filter((_, i) => matches[i] === undefined);
  if (real.length > 0) return { threads: real };
  return { threads: [], unlisted: threads.length === 1 ? matches[0]!.means : 'unavailable' };
}

/**
 * The verdict a `threads` answer carries: only on a successful answer whose
 * list is empty, and only one of the closed reasons. Undefined otherwise.
 */
export function threadsUnlistedOf(response: unknown): ThreadsUnlisted | undefined {
  if (response === null || typeof response !== 'object') return undefined;
  const { success, body } = response as { success?: unknown; body?: unknown };
  if (success === false || body === null || typeof body !== 'object') return undefined;
  if (!Object.prototype.hasOwnProperty.call(body, ENGINE_THREADS_UNLISTED_FIELD)) return undefined;
  const { threads } = body as { threads?: unknown };
  if (!Array.isArray(threads) || threads.length > 0) return undefined;
  const value = (body as Record<string, unknown>)[ENGINE_THREADS_UNLISTED_FIELD];
  return typeof value === 'string' && REASONS.has(value) ? (value as ThreadsUnlisted) : undefined;
}
