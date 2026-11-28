/**
 * The working directory a spawned debug adapter gets, decided in one place
 * for the proxy worker that spawns it and for the logpoint checker that must
 * run where it runs (issue #1334): the policy's own cwd when it names one;
 * otherwise, in container mode, the workspace root when that directory
 * exists, so relative paths in DAP launch arguments resolve against the
 * mounted project rather than /app (a kubectl-debug ephemeral container
 * mounts nothing there, and a nonexistent cwd fails with an opaque ENOENT,
 * issue #332); otherwise none, and the adapter inherits the worker's.
 */
export function adapterSpawnCwd(
  policyCwd: string | undefined,
  env: NodeJS.ProcessEnv,
  exists: (dir: string) => boolean
): string | undefined {
  if (policyCwd) {
    return policyCwd;
  }
  const workspaceRoot = env.MCP_WORKSPACE_ROOT;
  return workspaceRoot && exists(workspaceRoot) ? workspaceRoot : undefined;
}
