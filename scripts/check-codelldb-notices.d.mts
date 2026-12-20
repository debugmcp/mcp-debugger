/**
 * Types for `check-codelldb-notices.mjs`, so TypeScript unit tests have a typed API.
 */

export const SUPPORTED_PLATFORMS: readonly [
  'win32-x64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64'
];

export type CodeLLDBPlatform = (typeof SUPPORTED_PLATFORMS)[number];

export interface VendoredPythonPackage {
  name: string;
  version: string | null;
}

export interface CodeLLDBTreeInventory {
  platform: CodeLLDBPlatform;
  treeDir: string;
  codelldbVersion: string | null;
  pythonMajorMinor: string | null;
  pythonVersion: string | null;
  sitePackagesRelPath: string | null;
  sitePackages: VendoredPythonPackage[];
  pipVersion: string | null;
  hasInTreeVendorTxt: boolean;
  pipVendor: VendoredPythonPackage[];
  nestedVendored: VendoredPythonPackage[];
  windowsDlls: string[];
}

export interface ParsedNoticeRow {
  name: string;
  version: string;
  license: string;
  upstream: string;
  inTreeStatus: string;
}

export interface VendorTxtPin {
  vendorKey: string;
  rawPackageName: string;
  pinnedVersion: string;
}

export type VendorTxtCrossCheckStatus =
  | 'match'
  | 'disagreement'
  | 'resolved-from-vendor-txt'
  | 'missing-from-vendor-txt'
  | 'missing-from-tree';

export interface VendorTxtCrossCheckFinding {
  name: string;
  inTreeVersion: string | null;
  vendorTxtPackage: string | null;
  vendorTxtVersion: string | null;
  status: VendorTxtCrossCheckStatus;
}

export interface VendorTxtCrossCheckResult {
  pins: VendorTxtPin[];
  findings: VendorTxtCrossCheckFinding[];
  exactMatches: VendorTxtCrossCheckFinding[];
  disagreements: VendorTxtCrossCheckFinding[];
  resolvedFromVendorTxtOnly: VendorTxtCrossCheckFinding[];
  missingFromVendorTxt: VendorTxtCrossCheckFinding[];
  missingFromTree: VendorTxtCrossCheckFinding[];
}

export function inspectCodeLLDBTree(
  treeDir: string,
  platform: CodeLLDBPlatform
): CodeLLDBTreeInventory;

export function crossCheckTreeAgainstVendorTxt(
  inventory: Pick<CodeLLDBTreeInventory, 'pipVendor'>,
  vendorTxtContent?: string
): VendorTxtCrossCheckResult;

export function parseNoticeInventoryRows(noticesText: string): ParsedNoticeRow[];

export function renderThirdPartyNotices(
  platform: CodeLLDBPlatform,
  options?: { root?: string; codelldbVersion?: string }
): string;

export function checkNoticesTextAgainstTree(
  noticesText: string,
  inventory: CodeLLDBTreeInventory,
  expectedCodeLLDBVersion: string
): string[];

export function checkPlatformNotices(options: {
  root: string;
  platform: CodeLLDBPlatform;
  treeDir?: string;
  requireTree?: boolean;
}): string[];

export function checkAllCodeLLDBNotices(options?: {
  root?: string;
  platforms?: readonly CodeLLDBPlatform[];
  requireVendor?: boolean;
}): {
  problems: string[];
  checkedTrees: CodeLLDBPlatform[];
};
