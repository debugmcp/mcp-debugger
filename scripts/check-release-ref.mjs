#!/usr/bin/env node
/**
 * Guard for `.github/workflows/release.yml` (issue #1273).
 *
 * `release.yml` declares no `workflow_dispatch` inputs and runs solely on its own
 * `github.ref` and `github.ref_type`. Before anything builds or publishes, the run's
 * ref type must be `tag` and its ref must match `refs/tags/v<major>.<minor>.<patch>`
 * (with an optional `-<prerelease>` suffix) — a release never runs from a branch.
 */
import { isMain } from './lib/is-main.mjs';

export const RELEASE_TAG_REF =
  /^refs\/tags\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?)$/;

/**
 * Extract `<major>.<minor>.<patch>[-<prerelease>]` when `refType === 'tag'` and `ref`
 * is a valid `refs/tags/v...` release tag; otherwise return `null`.
 *
 * @param {string} ref
 * @param {string} refType
 * @returns {string | null}
 */
export function parseReleaseRef(ref, refType) {
  // Reserve the Docker companion namespace even for prerelease builds.
  if (refType !== 'tag' || typeof ref !== 'string' || ref.endsWith('-sources')) return null;
  const match = RELEASE_TAG_REF.exec(ref);
  return match ? match[1] : null;
}

/**
 * Validate `(ref, refType)` as a release tag run, or throw an Error naming both values,
 * stating that a release never runs from a branch, and showing how to rerun.
 *
 * @param {string} ref
 * @param {string} refType
 * @returns {{ ref: string, refType: 'tag', version: string }}
 */
export function assertReleaseRef(ref, refType) {
  const version = parseReleaseRef(ref, refType);
  if (!version) {
    throw new Error(
      `Invalid release ref ${JSON.stringify(ref ?? '')} (ref_type=${JSON.stringify(refType ?? '')}): ` +
        'expected ref_type "tag" and ref refs/tags/v<major>.<minor>.<patch> (with an optional -<prerelease> suffix). ' +
        'A release never runs from a branch; rerun on a tag with "gh workflow run release.yml --ref vX.Y.Z" ' +
        'or retry failed jobs with "gh run rerun <id> --failed".'
    );
  }
  return { ref, refType: 'tag', version };
}

if (isMain(import.meta.url)) {
  try {
    if (process.argv.length !== 4) {
      throw new Error(
        `Usage: node scripts/check-release-ref.mjs <github.ref> <github.ref_type> ` +
          `(received ${JSON.stringify(process.argv.slice(2))}). ` +
          'A release never runs from a branch; rerun on a tag with "gh workflow run release.yml --ref vX.Y.Z" ' +
          'or retry failed jobs with "gh run rerun <id> --failed".'
      );
    }
    const { ref, version } = assertReleaseRef(process.argv[2], process.argv[3]);
    console.log(`Release ref verified: ${ref} (type: tag, version: ${version})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
