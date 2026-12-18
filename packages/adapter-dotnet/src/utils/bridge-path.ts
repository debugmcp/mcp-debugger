/**
 * Where the built `netcoredbg-bridge.js` lives, per distribution layout — the walk the Dart
 * bridge (`adapter-dart/src/utils/bridge-path.ts`) and the COBOL shim share, plus the
 * source-tree sibling (issue #743):
 *
 * 1. this package's own `dist/utils` (dev checkout, published npm package, Docker node_modules copy)
 * 2. the package's `dist/utils` reached from its `src/` — a vitest run or an embed from source,
 *    from any cwd (the same path as 1 when running from `dist/`, so it is deduplicated)
 * 3. the npx bundle (`packages/mcp-debugger/dist/cli.mjs` inlines the adapter and `bundle-cli.js`
 *    copies the bridge to `dist/packages/adapter-dotnet/dist/utils/`)
 * 4. the Docker image paths (not on Windows, where `/app` is a folder at the root of a drive)
 *
 * Nothing above the package this code runs from: the project a package was installed into is
 * not part of the installation.
 *
 * Never the working directory: the bridge is run by node, and another account may be able to
 * write into that directory, or a cloned repository may carry the path.
 */
import path from 'node:path';
import { containerPath, insidePackage } from '@debugmcp/shared';

const REL = ['utils', 'netcoredbg-bridge.js'] as const;

export function bridgePathCandidates(fromDir: string, platform: NodeJS.Platform = process.platform): string[] {
  // Every candidate stays inside the package this code runs from. Four directories up from an
  // installed package is the project it was installed into, or the root of a drive: not ours.
  const candidates = [
    ...insidePackage(fromDir, [
      path.join(fromDir, ...REL),
      path.join(fromDir, '..', 'dist', ...REL),
      path.join(fromDir, 'packages', 'adapter-dotnet', 'dist', ...REL),
    ]),
    ...containerPath(`/app/packages/adapter-dotnet/dist/${REL.join('/')}`, { platform }),
    ...containerPath(`/app/node_modules/@debugmcp/adapter-dotnet/dist/${REL.join('/')}`, { platform }),
  ];
  return [...new Set(candidates)];
}
