#!/usr/bin/env node
/**
 * Guard for `.github/workflows/release.yml` (issue #1273).
 *
 * `workflow_dispatch.inputs.ref` carries no `default:`, so an empty dispatch input
 * falls back to `github.ref`. Before anything builds or publishes, the resolved ref
 * must be a SemVer release tag (`refs/tags/v<major>.<minor>.<patch>` with an optional
 * `-<prerelease>` suffix) — a release never runs from a branch.
 */
import { isMain } from './lib/is-main.mjs';

export const RELEASE_TAG_REF =
  /^refs\/tags\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?)$/;

/**
 * Extract `<major>.<minor>.<patch>[-<prerelease>]` from a valid `refs/tags/v...` ref,
 * or return `null` if `ref` is not a release tag ref.
 *
 * @param {string} ref
 * @returns {string | null}
 */
export function parseReleaseRef(ref) {
  if (typeof ref !== 'string') return null;
  const match = RELEASE_TAG_REF.exec(ref);
  return match ? match[1] : null;
}

/**
 * Validate `ref` as a release tag ref, or throw an Error naming the ref and
 * explaining that a release never runs from a branch.
 *
 * @param {string} ref
 * @returns {{ ref: string, version: string }}
 */
export function assertReleaseRef(ref) {
  const version = parseReleaseRef(ref);
  if (!version) {
    throw new Error(
      `Invalid release ref ${JSON.stringify(ref ?? '')}: expected refs/tags/v<major>.<minor>.<patch> ` +
        '(with an optional -<prerelease> suffix). A release never runs from a branch; push a vX.Y.Z tag ' +
        'or dispatch on one with "gh workflow run release.yml --ref vX.Y.Z".'
    );
  }
  return { ref, version };
}

if (isMain(import.meta.url)) {
  try {
    if (process.argv.length !== 3) {
      const received = process.argv.slice(2).join(' ');
      assertReleaseRef(received);
    }
    const { ref, version } = assertReleaseRef(process.argv[2]);
    console.log(`Release ref verified: ${ref} (version ${version})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
