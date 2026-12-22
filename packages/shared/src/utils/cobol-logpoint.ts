/**
 * The COBOL logpoint message grammar (issues #759, #1487): the one place a
 * COBOL `logMessage` is split into its text and its `{…}` fields.
 *
 * The COBOL shim interpolates a logpoint itself at the hit
 * (`packages/adapter-cobol/src/shim/router.ts`, `interpolateLogMessage`): a
 * field is a brace group with no brace inside it and more than the two braces,
 * its expression trimmed; everything else is text, kept as written. The shim
 * evaluates a field that is COBOL data itself and sends any other field to
 * CodeLLDB as an `evaluate`, which is why the COBOL policy reads the same
 * fields to withhold one the pinned engine aborts on. Both import this module,
 * so the shim and the policy cannot disagree about what a field is.
 */

export type CobolLogMessagePart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'field'; readonly expression: string };

/** Split a COBOL logpoint message into text and fields, in order. */
export function splitCobolLogMessage(message: string): CobolLogMessagePart[] {
  const parts: CobolLogMessagePart[] = [];
  for (const part of message.split(/(\{[^{}]*\})/)) {
    if (part.startsWith('{') && part.endsWith('}') && part.length > 2) {
      parts.push({ kind: 'field', expression: part.slice(1, -1).trim() });
    } else if (part.length > 0) {
      parts.push({ kind: 'text', text: part });
    }
  }
  return parts;
}

/** The trimmed expressions of a COBOL logpoint message's fields, in order. */
export function cobolLogMessageFields(message: string): string[] {
  return splitCobolLogMessage(message).flatMap((part) => (part.kind === 'field' ? [part.expression] : []));
}
