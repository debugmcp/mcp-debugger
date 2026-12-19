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
  it('starts with the package dist, then the npx bundle, then (off Windows) the image under /app', () => {
    const c = bridgePathCandidates(here, 'linux');
    expect(c[0]).toBe(path.join(here, 'bridge', 'dap-stdio-bridge.js'));
    expect(c[2]).toBe(path.join(here, 'packages', 'adapter-dart', 'dist', 'bridge', 'dap-stdio-bridge.js'));
    expect(c.some((p) => p.startsWith('/app/'))).toBe(true);
  });

  // `/app/...` on Windows is a folder at the root of the current drive, which any account may
  // create.
  it('names no /app path on Windows', () => {
    expect(bridgePathCandidates(here, 'win32').filter((p) => /^[\\/]app[\\/]/.test(p))).toEqual([]);
  });

  // Every candidate stays inside the package the code runs from: four directories up from an
  // installed package is the project it was installed into, or the root of the drive.
  it.each(['linux', 'win32'] as const)('names nothing above the package on %s', (platform) => {
    const escaped = path.join(here, '..', '..', '..', '..', 'packages', 'adapter-dart', 'dist', 'bridge', 'dap-stdio-bridge.js');
    expect(bridgePathCandidates(here, platform)).not.toContain(escaped);
    const inside = path.resolve(here, '..');
    for (const candidate of bridgePathCandidates(here, platform).filter((p) => !p.startsWith('/app/'))) {
      expect(path.resolve(candidate).startsWith(inside)).toBe(true);
    }
  });

  // Run from source (a dev server, an embed): the built bridge is in the package's own dist.
  it('reaches the package dist from its src', () => {
    const pkg = path.resolve('/repo/packages/adapter-dart');
    const want = path.join(pkg, 'dist', 'bridge', 'dap-stdio-bridge.js');
    expect(path.normalize(resolveBridgePath(path.join(pkg, 'src'), (p) => path.normalize(p) === want))).toBe(want);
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
