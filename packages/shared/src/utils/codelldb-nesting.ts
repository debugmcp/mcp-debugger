/**
 * Deep nesting, noted and never refused (issue #1487).
 *
 * CodeLLDB 1.12.3 prepares every `evaluate`, `dataBreakpointInfo`, breakpoint
 * `condition` and logpoint field with recursive parsers (its own Simple
 * parser, and LLDB's Clang for native text), and a deep enough nesting
 * overflows the stack of the thread they run on and ends the adapter. How deep
 * is the platform's and the route's: the main thread's stack is the binary's
 * on Windows and the process's limit on Linux, and conditions and logpoint
 * fields run on another thread with about twice the room. No syntactic count
 * of another program's stack use can be exact, so a depth is never a reason
 * to refuse: a text this count calls deep is sent as written with a
 * "Not checked" note, which reaches the caller even if the adapter then ends.
 *
 * The count is deliberately simple: the deepest nesting of `(`, `[`, `{` and
 * `<`, each closer taking one level off, quoted literals skipped. It models
 * nothing of the engine, so it misses shapes that abort without brackets and
 * can call a flat `a<b || c<d …` chain deep; both are harmless, because it
 * only adds a sentence. One pass, no recursion, linear in the input.
 */

/**
 * The depth from which a text is noted: one number for every platform and
 * route. The shallowest bracket nesting measured to abort the engine is 54
 * (`~-(`×54 under `/nat`, Windows `evaluate`, where prefix operators between
 * the parentheses take stack too; bare parentheses abort at 108), so 32 is well
 * below every abort anyone measured, and no hand-written expression nests
 * that deep.
 */
export const CODELLDB_DEEP_NESTING = 32;

/** The deepest nesting of `(`, `[`, `{` and `<` in `text`, quoted literals skipped. */
export function codelldbNestingDepth(text: string): number {
  let depth = 0;
  let max = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 34 || c === 39) {
      // A quoted literal: skip to its closing quote (a backslash escapes one character).
      let k = i + 1;
      while (k < n && text.charCodeAt(k) !== c) k += text.charCodeAt(k) === 92 ? 2 : 1;
      i = k + 1;
      continue;
    }
    if (c === 40 || c === 91 || c === 123 || c === 60) {
      depth += 1;
      if (depth > max) max = depth;
    } else if ((c === 41 || c === 93 || c === 125 || c === 62) && depth > 0) {
      depth -= 1;
    }
    i += 1;
  }
  return max;
}

/** The "Not checked" note for a deep text, or `undefined` when it is not deep. */
export function codelldbDeepNestingNote(what: string, text: string): string | undefined {
  const depth = codelldbNestingDepth(text);
  if (depth < CODELLDB_DEEP_NESTING) return undefined;
  return (
    `Not checked: this ${what} nests deeply (depth ${depth}). The pinned engine (CodeLLDB 1.12.3) can overflow its stack ` +
    'on deep nesting; if the session ends here, that is the likely cause. Sent as written.'
  );
}
