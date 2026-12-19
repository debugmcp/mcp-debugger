/**
 * Where the bundled `dap-stdio-bridge.js` lives, per distribution layout. The same walk the
 * .NET bridge and the COBOL shim use:
 *
 * 1. this package's own `dist/` (dev checkout, published npm package, Docker node_modules copy),
 *    also when reached from its `src/` (a run from source)
 * 2. the npx bundle (`packages/mcp-debugger/dist/cli.mjs` inlines the adapter, and `bundle-cli.js`
 *    copies the bridge to `dist/packages/adapter-dart/dist/bridge/`)
 * 3. the Docker image paths (not on Windows, where `/app` is a folder at the root of a drive)
 *
 * Nothing above the package this code runs from.
 *
 * Never the working directory: the bridge is run by node, and another account may be able to
 * write into that directory, or a cloned repository may carry the path.
 */
import path from 'node:path';
import { containerPath, insidePackage } from '@debugmcp/shared';

const REL = ['bridge', 'dap-stdio-bridge.js'] as const;

export function bridgePathCandidates(fromDir: string, platform: NodeJS.Platform = process.platform): string[] {
  // Every candidate stays inside the package this code runs from. Four directories up from an
  // installed package is the project it was installed into, or the root of a drive: not ours.
  return [
    ...insidePackage(fromDir, [
      path.join(fromDir, ...REL),
      path.join(fromDir, '..', 'dist', ...REL),
      path.join(fromDir, 'packages', 'adapter-dart', 'dist', ...REL),
    ]),
    ...containerPath(`/app/packages/adapter-dart/dist/${REL.join('/')}`, { platform }),
    ...containerPath(`/app/node_modules/@debugmcp/adapter-dart/dist/${REL.join('/')}`, { platform }),
  ];
}

export function resolveBridgePath(fromDir: string, exists: (p: string) => boolean): string {
  const candidates = bridgePathCandidates(fromDir);
  const found = candidates.find((p) => exists(p));
  if (found) return found;
  throw new Error(`dap-stdio-bridge.js not found (searched: ${candidates.join(', ')}). Run: pnpm --filter @debugmcp/adapter-dart run build`);
}
