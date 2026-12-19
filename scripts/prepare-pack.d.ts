/**
 * Types for `prepare-pack.js`, so TypeScript tests see a typed API.
 */

export function getWorkspaceVersions(packagesDir?: string): Record<string, string>;

export function resolveWorkspaceDeps<T extends Record<string, unknown>>(
  pkg: T,
  versions: Record<string, string>
): T;

export function preparePack(options?: { packageDir?: string; packagesDir?: string }): void;

export function restorePack(options?: { packageDir?: string }): void;
