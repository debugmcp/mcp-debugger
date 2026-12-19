/**
 * Types for `check-release-ref.mjs`, so TypeScript tests see a typed API.
 */

export const RELEASE_TAG_REF: RegExp;

export function parseReleaseRef(ref: string): string | null;

export function assertReleaseRef(ref: string): { ref: string; version: string };
