export const SUPPORTED_PLATFORMS: string[];
interface NativeRow {
  name: string;
  file: string;
  version: string;
  marker: string;
  license: string;
  encoding: BufferEncoding;
  files: string[];
}
export function nativeRows(platform: string): NativeRow[];
export function checkBinary(file: string, bytes: Buffer, rows: NativeRow[]): string[];
export function checkPython(tree: string, platform: string): string[];
export function renderThirdPartyNotices(platform: string, dir?: string): string;
export function validateNotice(platform: string, text: string): string[];
export function reviewVersions(version: string, platform: string): string[];
export function checkSources(dir?: string): string[];
export function checkPlatformNotices(options: {
  root?: string;
  platform: string;
  treeDir?: string;
  requireTree?: boolean;
}): string[];
export function compileSignatures(patterns: Record<string, RegExp>): RegExp;
export function checkLicenses(rows: Pick<NativeRow, "name" | "files" | "license">[]): string[];
