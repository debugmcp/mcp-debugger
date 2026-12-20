interface SourceFile { name: string; size: number; sha256: string }
export function parseStatus(text: string): string[];
export function union(lists: string[][]): string[];
export function requireComplete(expected: string[], found: string[]): void;
export function parseDsc(text: string, key: string): SourceFile[];
interface Dependency { module: string; version: string }
type Download = (url: string) => Promise<import('node:stream').Readable | null>;
export const request: Download;
export function baseTag(version: string): string | null;
export function pebbleSource(build: { commit: string | null; moduleVersion: string }, get?: Download): Promise<{
  url: string;
  download: import('node:stream').Readable;
  fallback?: { buildCommit: string; tag: string; tagCommit: string; recipe: string; note: string };
}>;
export function parsePebble(binary: Buffer): {
  moduleVersion: string;
  commit: string | null;
  identity: 'vcs.revision' | 'pseudo-version' | 'tag';
  toolchain: string;
  settings: Record<string, string>;
  dependencies: Dependency[];
};
export function checkVendor(dependencies: Dependency[], text: string): void;
export function savePayload(body: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, path: string,
  expected?: SourceFile, limit?: number): Promise<{ size: number; sha256: string }>;
export function runtimePlatforms(manifests: { platform?: { architecture: string; os: string; variant?: string }; digest?: string; annotations?: Record<string,string> }[]): {platform: string; digest: string}[];
export function downloadHeaders(target: URL, token?: string): Record<string, string>;
export function redirectTarget(target: URL, location: string): URL;
export function collect(key: string, root: string, get?: Download): Promise<unknown>;
