/**
 * The attach-addressing contract (issue #903).
 *
 * `attach_to_process` takes `processId`, `port`, `host` and `adapterConfig`,
 * and which of those a language can act on is declared once, on its factory
 * metadata (`AdapterModes.attachBy`, with `attachHints` for the remedies).
 * This module turns a request plus that declaration into one verdict, taken
 * by the attach controller before any session state changes: a form the
 * language does not accept is refused by name, with the hint and the forms
 * it does take, and the session stays usable. Until now the top-level keys
 * went straight into the DAP attach arguments and each adapter's transform
 * dropped what it did not use, silently — the class behind issues #450,
 * #466, #871 and #895.
 *
 * The same pass records where the target lives (`AttachLocality`): a PID is
 * this host by construction, a port is local when its host is loopback, a
 * URI under `adapterConfig` is read for its hostname. `set_breakpoint` uses
 * that to decide whether the file on the mcp-debugger host is the debuggee's
 * own source (issue #899).
 */
import {
  isLoopbackHost,
  type AdapterModes,
  type AttachAddressing,
  type AttachLocality
} from '@debugmcp/shared';
import { ErrorMessages } from '../../utils/error-messages.js';

/** The addressing keys of an attach request, as the controller receives them. */
export interface AttachAddressingRequest {
  processId?: number | string;
  port?: number;
  host?: string;
  adapterConfig?: Record<string, unknown>;
}

export type AttachAddressingVerdict =
  /** `declared` is false when the factory declares no `attachBy` and the gate was skipped. */
  | { ok: true; locality: AttachLocality; declared: boolean; resolvedProcessId?: number | string }
  | { ok: false; error: string };

/** `adapterConfig` keys that carry a debugger URI (dart, js-debug). */
const URI_KEYS = ['vmServiceUri', 'websocketAddress'] as const;

/**
 * `adapterConfig` keys that name an attach target on their own (issue #905):
 * the URI keys, Dart's service-info file, and a Flutter device id — `flutter
 * attach -d <id>` discovers the app on the device itself (issue #882). Beside
 * `processId` and `port`, these are what make `create_debug_session` attach
 * in the same call.
 */
export const ADAPTER_CONFIG_TARGET_KEYS = [...URI_KEYS, 'vmServiceInfoFile', 'deviceId'] as const;

/** Whether a request names an attach target at all; `host` alone never does. */
export function namesAttachTarget(request: AttachAddressingRequest): boolean {
  return (
    given(request.processId) ||
    given(request.port) ||
    ADAPTER_CONFIG_TARGET_KEYS.some(key => given(request.adapterConfig?.[key]))
  );
}

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/** Read only the target keys declared by this factory, in declaration order. */
export function attachAliasValue(
  config: Record<string, unknown> | undefined,
  aliases: AdapterModes['attachAliases'],
  kind: 'port' | 'uri' | 'processId'
): string | undefined {
  for (const [key, form] of Object.entries(aliases ?? {})) {
    if (form !== kind || !config || !Object.hasOwn(config, key)) continue;
    const value = config[key];
    if (given(value) && (typeof value === 'number' || typeof value === 'string')) return String(value);
  }
  return undefined;
}

/** Resolve only declared PID spellings, leaving other adapters' addressing rules intact. */
function effectiveProcessId(
  request: AttachAddressingRequest,
  aliases: AdapterModes['attachAliases']
): number | string | undefined {
  if (given(request.processId) || !aliases || !Object.values(aliases).includes('processId')) return request.processId;
  const nested = request.adapterConfig?.processId;
  if (given(nested) && (typeof nested === 'number' || typeof nested === 'string')) return nested;
  return attachAliasValue(request.adapterConfig, aliases, 'processId');
}

export function endpointPort(uri: URL | undefined): string | undefined {
  if (!uri) return undefined;
  if (uri.port) return uri.port;
  if (uri.protocol === 'ws:' || uri.protocol === 'http:') return '80';
  if (uri.protocol === 'wss:' || uri.protocol === 'https:') return '443';
  return undefined;
}

function mergedHost(request: AttachAddressingRequest): string | undefined {
  const { host } = { host: request.host, ...request.adapterConfig };
  return typeof host === 'string' && host !== '' ? host : undefined;
}

/** Port attaches use a flat host, debugpy's connect object or a VM service URI. */
export function attachPortHost(
  request: AttachAddressingRequest,
  config: Record<string, unknown>,
  aliases?: AdapterModes['attachAliases']
): string | undefined {
  const endpoint = parseAttachUri(attachAliasValue(config, aliases, 'uri'));
  if (endpoint?.hostname) return endpoint.hostname;
  const { host, connect, vmServiceUri } = config;
  if (typeof host === 'string' && host) return host;
  if (connect && typeof connect === 'object' && 'host' in connect && typeof connect.host === 'string' && connect.host) {
    return connect.host;
  }
  if (!aliases && typeof vmServiceUri === 'string') return parseAttachUri(vmServiceUri)?.hostname;
  return mergedHost(request);
}

export function parseAttachUri(uri: unknown): URL | undefined {
  if (typeof uri !== 'string') return undefined;
  try {
    return new URL(uri);
  } catch {
    return undefined;
  }
}

/**
 * Where a request's target lives, independent of what the adapter accepts.
 * `processId` wins over `port` (a JavaScript PID attach also names the port
 * its inspector opens on, and that port is loopback by construction).
 */
export function attachLocalityOf(request: AttachAddressingRequest): AttachLocality {
  if (given(request.processId)) {
    return 'pid';
  }
  if (given(request.port)) {
    // Match ProxyLauncher: adapterConfig keys override the top-level attach arguments.
    return isLoopbackHost(mergedHost(request) ?? 'localhost') ? 'loopback' : 'remote';
  }
  for (const key of URI_KEYS) {
    const uri = request.adapterConfig?.[key];
    if (typeof uri === 'string' && uri !== '') {
      const hostname = parseAttachUri(uri)?.hostname;
      if (hostname === undefined) {
        return 'unknown';
      }
      return isLoopbackHost(hostname) ? 'loopback' : 'remote';
    }
  }
  return 'unknown';
}

/**
 * Check a request against the language's declaration. With no `attachBy`
 * declared we still check for conflicting targets, but leave the choice
 * of accepted forms to the adapter's transform.
 */
export function classifyAttachAddressing(
  language: string,
  request: AttachAddressingRequest,
  modes: AdapterModes | undefined
): AttachAddressingVerdict {
  const processId = effectiveProcessId(request, modes?.attachAliases);
  const accepted = modes?.attachBy;
  // Compare the original spellings so errors name the keys the caller supplied.
  const { adapterConfig, ...topLevel } = request;
  const conflict = attachAddressingConflict(topLevel, adapterConfig, modes?.attachAliases);
  const locality = attachLocalityOf({ ...request, processId });
  if (accepted === undefined) {
    return conflict ? { ok: false, error: conflict } : { ok: true, locality, declared: false };
  }
  const accepts = (form: AttachAddressing): boolean => accepted.includes(form);
  const hints = modes?.attachHints ?? {};

  if (given(processId) && !accepts('processId')) {
    return {
      ok: false,
      error: ErrorMessages.attachAddressingNotAccepted(language, 'processId', accepted, hints.processId)
    };
  }
  if (given(request.port) && !accepts('port')) {
    return {
      ok: false,
      error: ErrorMessages.attachAddressingNotAccepted(language, 'port', accepted, hints.port)
    };
  }
  // A PID names a process on this host, so a remote host beside it names a
  // machine no language can reach — whatever else the language accepts. A
  // loopback host beside it is harmless.
  if (given(processId) && given(request.host) && !isLoopbackHost(request.host)) {
    return {
      ok: false,
      error: ErrorMessages.attachProcessIdWithRemoteHost(language, String(request.host), accepts('port'))
    };
  }
  // On a language without a port form, a remote host alone names a machine
  // the attach cannot reach either.
  if (given(request.host) && !accepts('port') && !isLoopbackHost(request.host)) {
    return {
      ok: false,
      error: ErrorMessages.attachAddressingNotAccepted(language, 'host', accepted, hints.port)
    };
  }
  // Prefer the adapter's remedy for unsupported forms over an alias conflict.
  if (conflict) return { ok: false, error: conflict };
  if (!given(processId) && !given(request.port) && !accepts('adapterConfig')) {
    return { ok: false, error: ErrorMessages.attachAddressingMissing(language, accepted) };
  }
  return { ok: true, locality, declared: true, ...(processId !== request.processId && { resolvedProcessId: processId }) };
}

/** The top-level attach arguments that name a target (issue #903's addressing forms). */
const ATTACH_ADDRESSING_KEYS = ['processId', 'port', 'host'] as const;

function sameAddress(key: typeof ATTACH_ADDRESSING_KEYS[number], a: unknown, b: unknown): boolean {
  const text = (value: unknown) => String(value).trim();
  return key === 'host' ? text(a).toLowerCase() === text(b).toLowerCase() : text(a) === text(b);
}

/** A missing component is irrelevant. A present but undefined one failed to parse. */
interface TargetPart {
  name: string;
  value: unknown;
  host?: string;
  port?: number;
  form: string;
}

function decimalNumber(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function aliasHost(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const host = value.trim().toLowerCase();
  return host.startsWith('[') && host.endsWith(']') && host.includes(':') ? host.slice(1, -1) : host;
}

function targetPart(name: string, value: unknown, form: string): TargetPart {
  const part = { name, value, form };
  if (form === 'host') return { ...part, host: aliasHost(value) };
  if (form === 'port') return { ...part, port: decimalNumber(value) };
  if (form === 'uri') {
    const uri = parseAttachUri(value);
    return { ...part, host: aliasHost(uri?.hostname), port: decimalNumber(endpointPort(uri)) };
  }
  return part;
}

function aliasConflict(left: TargetPart, right: TargetPart): string | undefined {
  if (right.form === 'processId') {
    // A loopback host is harmless beside a local PID. The addressing gate
    // rejects a remote host and unsupported ports separately.
    if (left.form === 'host') return undefined;
    if (left.form === 'processId') {
      return sameAddress('processId', left.value, right.value)
        ? undefined : ErrorMessages.attachAliasConflict(left, right, true);
    }
  }
  let unchecked = false;
  for (const key of ['host', 'port'] as const) {
    if (!(key in left && key in right)) continue;
    if (left[key] === undefined || right[key] === undefined) {
      unchecked = true;
    } else if (left[key] !== right[key]) {
      return ErrorMessages.attachAliasConflict(left, right, true);
    }
  }
  // A host and a port complement one another. A PID or discovery file
  // supplies neither component and cannot establish endpoint identity.
  const opaque = (part: TargetPart) => !('host' in part || 'port' in part);
  if (unchecked || opaque(left) || opaque(right)) {
    return ErrorMessages.attachAliasConflict(left, right, false);
  }
  return undefined;
}

/**
 * The refusal for an attach whose adapterConfig repeats an addressing key of
 * the top-level request with another value or gives a conflicting alias,
 * or undefined (issue #1537,
 * review round 2). adapterConfig is merged over the top-level arguments
 * (ProxyLauncher.prepareLaunchInputs, issue #336), so `processId: 1234` beside
 * `adapterConfig: { processId: 9999 }` attached to 9999 while the answer
 * named 1234. An addressing key given only under adapterConfig keeps
 * working: `adapterConfig.host` beside a top-level port (#1617, #1288), a
 * consumed `adapterConfig.processId` (#903). The same value twice is one
 * target. Read by the attach controller before the session changes state,
 * and by ProxyLauncher.prepareLaunchInputs for every other way into an attach.
 */
export function attachAddressingConflict(
  topLevel: Record<string, unknown> | undefined,
  adapterConfig: Record<string, unknown> | undefined,
  aliases?: AdapterModes['attachAliases']
): string | undefined {
  if (!adapterConfig || typeof adapterConfig !== 'object') return undefined;
  for (const key of ATTACH_ADDRESSING_KEYS) {
    const outer = topLevel?.[key];
    const inner = Object.hasOwn(adapterConfig, key) ? adapterConfig[key] : undefined;
    if (given(outer) && given(inner) && !sameAddress(key, outer, inner)) {
      return ErrorMessages.attachAddressingConflict(key, JSON.stringify(outer), JSON.stringify(inner));
    }
  }
  if (!aliases) return undefined;
  // Compare each alias with the merged address and all earlier aliases.
  const parts: TargetPart[] = [];
  for (const key of ATTACH_ADDRESSING_KEYS) {
    const nested = Object.hasOwn(adapterConfig, key) && given(adapterConfig[key]);
    const value = nested ? adapterConfig[key] : topLevel?.[key];
    if (given(value)) parts.push(targetPart(nested ? `adapterConfig.${key}` : key, value, key));
  }
  for (const [alias, form] of Object.entries(aliases)) {
    const value = adapterConfig[alias];
    if (!Object.hasOwn(adapterConfig, alias) || value === null || value === undefined) continue;
    if (form === 'processId') {
      const id = decimalNumber(value);
      if (id === undefined || !Number.isInteger(id) || id <= 0) return ErrorMessages.attachProcessIdAliasType(alias);
    }
    if (!given(value)) continue;
    if (form === 'host' && typeof value !== 'string') {
      return ErrorMessages.attachHostAliasType(alias);
    }
    const part = targetPart(`adapterConfig.${alias}`, value, form);
    for (const previous of parts) {
      const conflict = aliasConflict(previous, part);
      if (conflict) return conflict;
    }
    parts.push(part);
  }
  return undefined;
}
