/**
 * The adapter spawn command a launch would run, computed where the dry run is
 * answered (issue #812). Until the dry run became a parent-side query, this
 * string was built by the proxy worker from its init payload and logged just
 * before the worker exited; the formula is kept — the policy's spawn config,
 * rendered as `command args…` or `[connect] host:port` — so the answer reads
 * the same as it always did.
 */
import { existsSync } from 'fs';
import { launchTargetKeysOf, type AdapterPolicy, type AdapterSpawnPayload } from '@debugmcp/shared';
import type { ProxyConfig } from '../../proxy/proxy-config.js';
import { adapterSpawnCwd } from '../../proxy/adapter-cwd.js';
import { proxyWorkerCwd } from '../../implementations/process-launcher-impl.js';
import type { CheckerRuntime } from '../log-message-checkers.js';

/** A code-string target longer than this is cut in the dry run's `script`. */
const TARGET_PREVIEW_LENGTH = 60;

/**
 * What the launch runs, for the dry run's `script` (issue #985): the program
 * when the transformed config carries one; else the first non-program target
 * the policy's launch-target keys name (`module: pytest`, `code: …` — a long
 * code string truncated); else the payload's scriptPath, the stand-in file a
 * module launch only uses to say which file it is about.
 */
export function describeLaunchTarget(
  policy: Pick<AdapterPolicy, 'launchTargetKeys'>,
  config: Pick<SpawnCommandSource, 'scriptPath' | 'launchConfig'>
): string {
  const launchConfig = config.launchConfig ?? {};
  for (const key of launchTargetKeysOf(policy)) {
    const value = launchConfig[key];
    const text = typeof value === 'string' ? value : Array.isArray(value) ? value.map(String).join(' ') : '';
    if (text.length === 0) {
      continue;
    }
    if (key === 'program') {
      return text;
    }
    const preview = text.length > TARGET_PREVIEW_LENGTH ? `${text.slice(0, TARGET_PREVIEW_LENGTH)}…` : text;
    return `${key}: ${preview}`;
  }
  return config.scriptPath;
}

/**
 * The ProxyConfig fields the policy's spawn config reads — the worker's init
 * payload minus what only a running proxy needs.
 */
export type SpawnCommandSource = Pick<
  ProxyConfig,
  'executablePath' | 'adapterHost' | 'adapterPort' | 'logDir' | 'scriptPath' | 'launchConfig' | 'adapterCommand'
>;

/**
 * Render the command the proxy worker would spawn (or the endpoint it would
 * connect to) for this configuration. Throws, naming the policy, when the
 * policy cannot say — the worker refused the same way.
 */
function spawnPayloadOf(config: SpawnCommandSource): AdapterSpawnPayload {
  return {
    executablePath: config.executablePath ?? '',
    adapterHost: config.adapterHost,
    adapterPort: config.adapterPort,
    logDir: config.logDir,
    scriptPath: config.scriptPath,
    launchConfig: config.launchConfig,
    adapterCommand: config.adapterCommand
  };
}

/**
 * Where the worker will run the adapter: its executable, environment and
 * working directory, read from the policy's spawn config the way the worker
 * reads it (and the cwd decided by the worker's own rule). The logpoint
 * checker runs there, so it imports what the adapter imports (issue #1334).
 * Undefined when the policy connects to an adapter instead of spawning one,
 * or cannot say.
 */
export function describeAdapterRuntime(
  policy: Pick<AdapterPolicy, 'getAdapterSpawnConfig'>,
  config: SpawnCommandSource
): CheckerRuntime | undefined {
  let spawn: ReturnType<NonNullable<AdapterPolicy['getAdapterSpawnConfig']>> | undefined;
  try {
    spawn = policy.getAdapterSpawnConfig?.(spawnPayloadOf(config));
  } catch {
    return undefined;
  }
  if (!spawn || spawn.mode !== 'spawn' || spawn.command.length === 0) {
    return undefined;
  }
  return {
    command: spawn.command,
    ...(spawn.env ? { env: spawn.env } : {}),
    cwd: adapterSpawnCwd(spawn.cwd, process.env, existsSync) ?? proxyWorkerCwd()
  };
}

export function describeSpawnCommand(
  policy: Pick<AdapterPolicy, 'name' | 'getAdapterSpawnConfig'>,
  config: SpawnCommandSource
): string {
  const spawn = policy.getAdapterSpawnConfig?.(spawnPayloadOf(config));
  if (!spawn) {
    throw new Error(`Cannot determine adapter command for dry run (policy: ${policy.name})`);
  }
  return spawn.mode === 'connect'
    ? `[connect] ${spawn.host}:${spawn.port}`
    : `${spawn.command} ${spawn.args.join(' ')}`;
}
