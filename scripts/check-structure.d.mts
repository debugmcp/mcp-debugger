/**
 * Types for `check-structure.mjs`, so its TypeScript tests see a real API instead of
 * `@ts-ignore`-ing the import into `any`.
 */

export interface Measurement {
  /** Every source file of the TypeScript program under the source roots (declarations aside): the language-branch check's scope. */
  sources: string[];
  items: {
    /** Every contract member, with the engines that use it. */
    policyMembers: { key: string; users: string[] }[];
    /** Members exactly one engine uses; `key` is `member [engine]`. */
    oneAdapterMembers: { key: string; member: string; policy: string }[];
  };
  contract: {
    /** The engine policies' names, in registry order. */
    engines: string[];
    /** Member key to the engines that use it. */
    usersOf: Map<string, string[]>;
    /** Members no read in the core resolves to. */
    unread: string[];
    /** Boolean members the core only truth-tests, where `false` is the same as absent. */
    falseIsAbsent: string[];
    /** Boolean members where `false` counts as a use. */
    falseIsAUse: string[];
    /** `engine: key` for keys an engine sets that the contract does not declare. */
    outside: string[];
  };
}

export type MeasureId = keyof Measurement['items'];

/** One measure in `tests/structure-baseline.json`. */
export interface MeasureRecord {
  count: number;
  items: string[];
  accepted: { item: string; reason: string }[];
}

export type StructureBaseline = Record<MeasureId, MeasureRecord>;

export interface MeasureDefinition {
  id: MeasureId;
  label: string;
  advice: string;
}

export const BASELINE_FILE: string;
export const CONFIG_FILE: string;
export const MEASURES: MeasureDefinition[];

/** A check that cannot be run (exit code 2). */
export class StructureError extends Error {}

/** Both measures of the tree at `root`, from the checker and the loaded policies. */
export function measure(root: string): Promise<Measurement>;

export function parseBaseline(text: string): StructureBaseline;
export function compareItems(
  currentKeys: string[],
  recordedKeys: string[]
): { outcome: 'growth' | 'reduction' | 'change' | 'same'; added: string[]; removed: string[]; delta: number };

/** The CLI without the process: never exits, returns what to print and the exit code. */
export function run(root: string, argv: string[]): Promise<{ code: 0 | 1 | 2; stdout: string; stderr: string }>;
