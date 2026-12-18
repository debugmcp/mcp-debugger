/**
 * Where the bundled bridge script lives in each distribution layout (the .NET and COBOL
 * adapters walk the same candidates): the package's own dist, the npx bundle, the monorepo,
 * the cwd, and the Docker image.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { bridgePathCandidates, resolveBridgePath } from '../../src/utils/bridge-path.js';

const here = 'C:\\repo\\packages\\adapter-dart\\dist';

describe('bridgePathCandidates', () => {
  it('starts with the package dist, then the npx bundle, the monorepo, then /app', () => {
    const c = bridgePathCandidates(here);
    expect(c[0]).toBe(path.join(here, 'bridge', 'dap-stdio-bridge.js'));
    expect(c[2]).toBe(path.join(here, 'packages', 'adapter-dart', 'dist', 'bridge', 'dap-stdio-bridge.js'));
    expect(c.some((p) => p.startsWith('/app/'))).toBe(true);
  });

  // Run from source (a dev server, an embed): the built bridge is in the package's own dist.
  it('reaches the package dist from its src', () => {
    const src = 'C:\\repo\\packages\\adapter-dart\\src';
    const want = path.join('C:\\repo\\packages\\adapter-dart', 'dist', 'bridge', 'dap-stdio-bridge.js');
    expect(path.normalize(resolveBridgePath(src, (p) => path.normalize(p) === path.normalize(want)))).toBe(path.normalize(want));
  });

  // The bridge is run by node: it is never looked for under the working directory, which
  // another account may be able to write into and a cloned repository can fill.
  it('names nothing under the working directory', () => {
    const underCwd = path.join(process.cwd(), 'packages', 'adapter-dart', 'dist', 'bridge', 'dap-stdio-bridge.js');
    expect(bridgePathCandidates(here)).not.toContain(underCwd);
  });
});

describe('resolveBridgePath', () => {
  it('returns the first candidate that exists', () => {
    const want = path.join(here, 'packages', 'adapter-dart', 'dist', 'bridge', 'dap-stdio-bridge.js');
    expect(resolveBridgePath(here, (p) => p === want)).toBe(want);
  });

  it('throws naming the build command when none exists', () => {
    expect(() => resolveBridgePath(here, () => false)).toThrow(/adapter-dart.*build|dap-stdio-bridge/);
  });
});
