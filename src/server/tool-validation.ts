/**
 * Intake validation shared by the tool handlers: the required-argument
 * guards, the start_debugging argument normalization and the least-privilege
 * names gate. Pure functions over the arguments (plus the environment where a
 * mode gate needs it) — no session state, no ToolContext.
 */
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { ExceptionBreakMode, IEnvironment } from '@debugmcp/shared';
import { DebugProtocol } from '@vscode/debugprotocol';
import { didYouMean } from '../utils/did-you-mean.js';
import { getVariableAccessMode, requiresExplicitNames } from '../utils/variable-access.js';
import type { ToolArguments } from './tool-arguments.js';
import type { ToolDefinition } from './tool-schemas.js';

/** Arguments whose sessionId has been established at dispatch or by requireSessionId. */
export type WithSessionId = ToolArguments & { sessionId: string };

/**
 * Enforce the required properties advertised for one tool before dispatch.
 * The schema order is intentional: when several values are absent, clients
 * receive a deterministic error naming the first missing parameter.
 */
export function assertRequiredToolArguments(
  definition: Pick<ToolDefinition, 'inputSchema'>,
  args: Record<string, unknown>
): void {
  for (const parameterName of definition.inputSchema.required ?? []) {
    const value = args[parameterName];
    if (value === undefined || value === null || value === '') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Missing required parameter: ${parameterName}`
      );
    }
  }
}

/** A non-null, non-array object — what the pass-through config bags must be. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Defensive narrowing for handlers that are also invoked directly by unit
 * tests. Production dispatch has already enforced the schema's required
 * fields through assertRequiredToolArguments.
 */
export function requireSessionId(args: ToolArguments): asserts args is WithSessionId {
  if (!args.sessionId) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing required parameter: sessionId');
  }
}

/**
 * Reject a pass-through config bag that is not a plain object. Undefined is
 * allowed — these arguments are all optional.
 */
export function assertPlainObjectArg(value: unknown, parameterName: string): void {
  if (value === undefined || isPlainObject(value)) {
    return;
  }
  throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${parameterName} must be an object when provided`);
}

export function validateBreakOnExceptions(value: string | undefined): ExceptionBreakMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== 'uncaught' && value !== 'all' && value !== 'none') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `breakOnExceptions must be one of 'uncaught', 'all', 'none' (got '${value}')`
    );
  }
  return value;
}

/**
 * Top-level start_debugging parameters that have no meaning inside
 * dapLaunchArgs. Deliberately excludes keys that are legitimate DAP launch
 * arguments (program, cwd, args, env, stopOnEntry, justMyCode, ...) —
 * compiled languages pass the binary as dapLaunchArgs.program.
 * breakOnExceptions is handled separately (honored as an alias).
 */
export const NEVER_VALID_DAP_LAUNCH_KEYS = [
  'dryRunSpawn',
  'sessionId',
  'scriptPath',
  'adapterLaunchConfig',
  'dapLaunchArgs',
  'testRunner',
  'testTarget'
] as const;

/**
 * The test-runner preset (issue #985) rides start_debugging as two optional
 * top-level arguments and travels to the adapter inside adapterLaunchConfig —
 * where the launcher's gate and the adapter's transform read it, and where
 * restart_debugging replays it — so the seven-argument facade signature stays
 * as it is. The top-level spelling wins over a nested one.
 */
export function foldTestRunnerPreset(
  adapterLaunchConfig: Record<string, unknown> | undefined,
  testRunner: string | undefined,
  testTarget: string | undefined
): Record<string, unknown> | undefined {
  if (testRunner === undefined && testTarget === undefined) {
    return adapterLaunchConfig;
  }
  return {
    ...(adapterLaunchConfig ?? {}),
    ...(testRunner !== undefined ? { testRunner } : {}),
    ...(testTarget !== undefined ? { testTarget } : {})
  };
}

/**
 * Standard `dapLaunchArgs` boolean keys that callers may pass at the top level
 * of `start_debugging` (matching `attach_to_process` and `create_debug_session`
 * for `stopOnEntry`/`justMyCode`, plus `noDebug`). Each is honored as an alias
 * with a warning; the canonical `dapLaunchArgs` placement wins when both are given.
 */
export const TOP_LEVEL_DAP_LAUNCH_ALIASES = [
  'stopOnEntry',
  'justMyCode',
  'noDebug'
] as const;

export type TopLevelDapLaunchAliasKey = (typeof TOP_LEVEL_DAP_LAUNCH_ALIASES)[number];

const MAX_UNUSED_KEYS = 10;
const MAX_KEY_LENGTH = 64;

function quotedKey(key: string): string {
  return JSON.stringify(key.length > MAX_KEY_LENGTH ? key.slice(0, MAX_KEY_LENGTH - 1) + '…' : key);
}

/** Only inspect the outer argument names. Launch intake owns its accepted aliases. */
export function undeclaredArgumentWarning(definition: ToolDefinition, keys: string[]): string | undefined {
  const properties = definition.inputSchema.properties ?? {};
  const unused: string[] = [];
  let omitted = 0;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
    if (definition.name === 'start_debugging' && TOP_LEVEL_DAP_LAUNCH_ALIASES.some(alias => alias === key)) continue;
    if (unused.length < MAX_UNUSED_KEYS) unused.push(key);
    else omitted++;
  }
  if (!unused.length) return undefined;

  const declared = Object.keys(properties);
  const names = unused.map(quotedKey).join(', ') + (omitted ? ` and ${omitted} more` : '');
  const message = unused.length === 1
    ? `${definition.name} has no argument ${names}; it was not used.`
    : `${definition.name} has no arguments named ${names}; they were not used.`;
  if (!declared.length) return `${message} This tool takes no arguments.`;

  const hints: string[] = [];
  for (const key of unused) {
    // Avoid building a distance matrix for arbitrarily long caller-supplied names.
    const suggestion = didYouMean(key, declared.filter(name => Math.abs(name.length - key.length) <= 2));
    if (suggestion) {
      const prefix = unused.length > 1 ? `For ${quotedKey(key)}: ` : '';
      hints.push(`${prefix}Did you mean "${suggestion}"?`);
    }
  }
  return [message, ...hints, `Its arguments are: ${declared.join(', ')}.`].join(' ');
}

/**
 * Intake normalization for start_debugging (issues #305, #1524). dapLaunchArgs
 * is declared additionalProperties:true, so a top-level parameter nested there
 * by mistake used to ride through the launch-config merge as a junk DAP key
 * adapters silently ignore — and top-level `dapLaunchArgs` flags (`stopOnEntry`,
 * `justMyCode`, `noDebug`) used to be silently dropped by `start_debugging`. Now:
 * - `dapLaunchArgs`, when provided, must be a plain object (`null` is treated
 *   as absent for serializer compatibility; arrays, strings and numbers are
 *   refused with `InvalidParams` so a malformed bag cannot silently discard
 *   aliases).
 * - dapLaunchArgs.breakOnExceptions is honored as an alias for the
 *   top-level parameter (top-level wins when both are given), stripped from
 *   the forwarded launch args, and reported via a warning.
 * - Each key in `TOP_LEVEL_DAP_LAUNCH_ALIASES` passed at the top level must be
 *   a boolean (refused with `InvalidParams` otherwise). When `dapLaunchArgs`
 *   omits the key, intake copies it into `dapLaunchArgs.<key>` and warns with
 *   placement advice; when `dapLaunchArgs` already defines the key (including a
 *   non-boolean value such as `null` or `"false"`), intake keeps the nested
 *   value verbatim, ignores the top-level value, and warns.
 * - Other never-valid nested keys are stripped with a warning.
 * Fixing at intake also cures restart_debugging replay, which snapshots the
 * post-intake values into session.run.lastLaunch downstream.
 */
export function normalizeStartDebuggingArgs(
  dapLaunchArgs: Partial<DebugProtocol.LaunchRequestArguments> | undefined,
  topLevelBreakOnExceptions: string | undefined,
  topLevelArgs?: Record<string, unknown>
): {
  dapLaunchArgs: Partial<DebugProtocol.LaunchRequestArguments> | undefined;
  breakOnExceptions: string | undefined;
  warnings: string[];
} {
  const launchArgs = dapLaunchArgs === null ? undefined : dapLaunchArgs;
  assertPlainObjectArg(launchArgs, 'dapLaunchArgs');
  const warnings: string[] = [];
  let breakOnExceptions = topLevelBreakOnExceptions;
  const topLevelAliases: Array<[TopLevelDapLaunchAliasKey, boolean]> = [];
  if (topLevelArgs) {
    for (const key of TOP_LEVEL_DAP_LAUNCH_ALIASES) {
      const value = topLevelArgs[key];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `${key} must be a boolean when provided (got '${String(value)}')`
        );
      }
      topLevelAliases.push([key, value]);
    }
  }
  if (launchArgs === undefined && topLevelAliases.length === 0) {
    return { dapLaunchArgs: launchArgs, breakOnExceptions, warnings };
  }
  const cleaned: Record<string, unknown> = launchArgs ? { ...launchArgs } : {};
  if ('breakOnExceptions' in cleaned) {
    const nested = cleaned.breakOnExceptions;
    delete cleaned.breakOnExceptions;
    if (topLevelBreakOnExceptions === undefined) {
      breakOnExceptions = nested as string;
      warnings.push(
        `breakOnExceptions is a top-level start_debugging parameter, not a dapLaunchArgs key — honored as '${String(nested)}' this time; pass it at the top level`
      );
    } else {
      warnings.push(
        `breakOnExceptions was passed both top-level ('${topLevelBreakOnExceptions}') and inside dapLaunchArgs ('${String(nested)}'); the top-level value wins and the nested key was ignored`
      );
    }
  }
  for (const [key, value] of topLevelAliases) {
    if (cleaned[key] === undefined) {
      cleaned[key] = value;
      warnings.push(
        `Read top-level ${key} as dapLaunchArgs.${key}=${String(value)}. Pass it inside dapLaunchArgs.`
      );
    } else {
      warnings.push(
        `${key} was passed in both dapLaunchArgs (${String(cleaned[key])}) and at the top level (${String(value)}); kept dapLaunchArgs.${key} and ignored the top-level value. Pass it inside dapLaunchArgs.`
      );
    }
  }
  for (const key of NEVER_VALID_DAP_LAUNCH_KEYS) {
    if (key in cleaned) {
      delete cleaned[key];
      warnings.push(
        `'${key}' is a top-level start_debugging parameter and has no meaning inside dapLaunchArgs — ignored; pass it at the top level`
      );
    }
  }
  return {
    dapLaunchArgs: cleaned as Partial<DebugProtocol.LaunchRequestArguments>,
    breakOnExceptions,
    warnings
  };
}

/**
 * Least-privilege enforcement (issue #237): in explicit mode, bulk scope
 * dumps are disabled — the tools require a non-empty names filter, and the
 * error teaches the correct call shape.
 */
export function enforceExplicitNames(
  environment: IEnvironment,
  toolName: string,
  names: string[] | undefined
): void {
  if (!requiresExplicitNames(getVariableAccessMode(environment))) {
    return;
  }
  if (!names || names.length === 0) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `${toolName} requires "names" in least-privilege mode (DEBUG_MCP_VARIABLE_ACCESS=explicit): ` +
      `pass the exact variable names you need, e.g. names:["user","order_total"]. ` +
      `Unfiltered scope dumps are disabled by this server's configuration.`
    );
  }
}
