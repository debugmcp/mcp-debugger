/**
 * Types for `check-release-ref.mjs`, so TypeScript tests see a typed API.
 */

export const RELEASE_TAG_REF: RegExp;

export function parseReleaseRef(ref: string, refType: string): string | null;

export function assertReleaseRef(
  ref: string,
  refType: string
): { ref: string; refType: 'tag'; version: string };
