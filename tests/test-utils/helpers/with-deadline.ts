/** Bound a named test step. Only cooperative work stops on abort. */
export async function withDeadline<T>(
  step: string,
  timeoutMs: number,
  run: (innerTimeoutMs: number, signal: AbortSignal) => Promise<T>
): Promise<T> {
  // Leave 1 ms margin for an inner command timeout (e.g. execFileBounded) to
  // kill its child and surface its own error before the outer step guard fires.
  const innerTimeoutMs = timeoutMs > 1 ? timeoutMs - 1 : 1;
  const controller = new AbortController();
  const attempt = run(innerTimeoutMs, controller.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        Object.assign(
          new Error(`${step} timed out after ${timeoutMs}ms`),
          { code: 'ETIMEDOUT' }
        )
      );
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([attempt, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
