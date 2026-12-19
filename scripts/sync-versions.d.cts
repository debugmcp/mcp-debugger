/**
 * Types for `sync-versions.cjs`, so TypeScript tests see a typed API.
 */

export function readPyprojectVersion(content: string, filePath?: string): string;

export function updatePyprojectVersion(
  content: string,
  targetVersion: string,
  filePath?: string
): {
  content: string;
  oldVersion: string;
  changed: boolean;
};

export function readWorkflowDispatchRef(content: string, filePath?: string): string;

export function updateWorkflowDispatchRef(
  content: string,
  targetVersion: string,
  filePath?: string
): {
  content: string;
  oldRef: string;
  expectedRef: string;
  changed: boolean;
};

export function discoverWorkspacePackages(rootDir?: string): Promise<string[]>;

export function syncVersions(options?: {
  rootDir?: string;
  targetVersion?: string;
}): Promise<{
  updatedCount: number;
  versionChanges: string[];
  errors: string[];
}>;
