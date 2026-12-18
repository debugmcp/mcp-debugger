/**
 * Where the built bridge lives in each distribution layout (issue #743): the package's own
 * dist, that dist reached from the package's src, the npx bundle, the project root from a
 * node_modules copy, the cwd, and the Docker image. Fixture paths go through path.resolve so
 * the same test holds on Windows and POSIX.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { bridgePathCandidates } from '../../src/utils/bridge-path.js';

const pkg = path.resolve('/repo/packages/adapter-dotnet');
const dist = path.join(pkg, 'dist');
const src = path.join(pkg, 'src');
const REL = path.join('utils', 'netcoredbg-bridge.js');

describe('bridgePathCandidates (issue #743)', () => {
  it('starts with the package dist, then the npx bundle, the project root from a node_modules copy, then /app', () => {
    const c = bridgePathCandidates(dist);
    expect(c[0]).toBe(path.join(dist, REL));
    expect(c[1]).toBe(path.join(dist, 'packages', 'adapter-dotnet', 'dist', REL));
    expect(c.filter((p) => p.startsWith('/app/'))).toHaveLength(2);
    // From dist/ the source-tree sibling is the package dist itself, so five remain, not six.
    expect(c).toHaveLength(5);
  });

  it('reaches the package dist from its src', () => {
    const c = bridgePathCandidates(src);
    expect(c[0]).toBe(path.join(src, REL));
    expect(c[1]).toBe(path.join(dist, REL));
  });

  // The bridge is run by node: it is never looked for under the working directory, which
  // another account may be able to write into and a cloned repository can fill.
  it('names nothing under the working directory', () => {
    expect(bridgePathCandidates(dist)).not.toContain(path.join(process.cwd(), 'packages', 'adapter-dotnet', 'dist', REL));
    expect(bridgePathCandidates(src)).not.toContain(path.join(process.cwd(), 'packages', 'adapter-dotnet', 'dist', REL));
  });

  it('reaches the project root from node_modules/@debugmcp/adapter-dotnet/dist', () => {
    const project = path.resolve('/proj');
    const fromNodeModules = path.join(project, 'node_modules', '@debugmcp', 'adapter-dotnet', 'dist');
    expect(bridgePathCandidates(fromNodeModules)).toContain(path.join(project, 'packages', 'adapter-dotnet', 'dist', REL));
  });
});
