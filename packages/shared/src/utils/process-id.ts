/** A positive safe integer, supplied as a number or decimal digits only. */
export function normalizeProcessId(value: unknown): number | undefined {
  if (typeof value === 'string') value = value.trim();
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined;
  return parsed !== undefined && Number.isSafeInteger(parsed) && parsed >= 1
    ? parsed
    : undefined;
}
