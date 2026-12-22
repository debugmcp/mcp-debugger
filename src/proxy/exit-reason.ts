/** Keep infrastructure failures separate from the debuggee's exit status. */
export function unexpectedExitReason(code: number | null, signal?: string | null, worker = false): string {
  if (!worker && code === null && !signal) return 'Debug adapter connection closed unexpectedly';
  return (worker ? 'Proxy' : 'Debug adapter') + ' exited unexpectedly ' + exitDetails(code, signal);
}

export function exitDetails(code: number | null, signal?: string | null): string {
  const details = [code !== null && 'code=' + code, signal && 'signal=' + signal].filter(Boolean);
  return '(' + details.join(', ') + ')';
}
