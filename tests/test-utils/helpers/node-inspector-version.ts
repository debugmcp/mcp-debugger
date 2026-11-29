/** Whether a released Node version includes nodejs/node#64209 (issue #1119). */
export function hasInspectorSocketCrashFix(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major >= 27 || (major === 24 && minor >= 19) || (major === 26 && minor >= 5);
}
