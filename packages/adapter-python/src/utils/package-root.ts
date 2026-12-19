/**
 * Where a module launch runs from: the directory above the top-most package a file is in.
 */
import * as path from 'path';
import { discoveryDirectories, isSharedDrop, type DiscoveryOptions } from '@debugmcp/shared';

/**
 * Walk up while the directory is a package (holds an `__init__.py`): a package's module
 * resolves from the directory above its top-most package. A file outside any package stays in
 * its own directory.
 *
 * A directory other accounts can add names to (discovery-walk.ts in the shared package) is
 * never taken for a package, whatever `__init__.py` lies in it. And when the directory above
 * the top-most package is such a directory, the answer is undefined: `python -m` puts the
 * working directory first on its module path, so that choice is left to the caller's `cwd`.
 */
export function directoryAbovePackage(
  dir: string,
  exists: (file: string) => boolean,
  options: DiscoveryOptions = {}
): string | undefined {
  let above = dir;
  for (const current of discoveryDirectories(dir, { limit: 64, ...options })) {
    if (!exists(path.join(current, '__init__.py'))) {
      return current;
    }
    above = path.dirname(current);
  }
  return isSharedDrop(above, options) ? undefined : above;
}
