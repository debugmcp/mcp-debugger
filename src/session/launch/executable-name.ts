/**
 * What the launcher hands an adapter as "the executable the session names".
 *
 * A session's executable is a path the caller gave, a path from the adapter's variable, or a
 * bare name: the policy's default (`node`, `netcoredbg`, `dlv`) or one the caller typed
 * (`python3.11`). A bare name is something to look up, and it is never handed on as it is,
 * because every adapter treats what it is handed as a path: `existsSync('node')` asks whether
 * the WORKING DIRECTORY has an entry of that name, and `path.resolve('node')` then makes that
 * entry the executable.
 *
 * - The policy's own default is handed on as nothing: the adapter's discovery knows more than
 *   a PATH lookup does (launchers, store aliases, its own variable, install locations).
 * - A bare name the caller gave becomes the program PATH has. When PATH has none, nothing is
 *   handed on either, and the adapter's discovery reports what it finds or that it finds
 *   nothing, as it did for such a name before.
 */
import { findProgramOnPath, isBareCommandName } from '@debugmcp/shared';

export function executableForAdapter(
  named: string | undefined,
  policyDefault: string | undefined,
  lookup: (name: string) => string | undefined = findProgramOnPath
): string | undefined {
  if (named === undefined || !isBareCommandName(named)) return named;
  if (named === policyDefault) return undefined;
  return lookup(named);
}
