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
 *
 * A PID is this host only while it is what the engine attaches to. A factory
 * names the keys whose commands can choose the target instead
 * (`AdapterModes.attachTargetCommandKeys`, CodeLLDB's `processCreateCommands`,
 * issue #1654); given one, the verdict says so and the locality is unknown.
 */
import {
  isLoopbackHost,
  normalizeProcessId,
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
  /**
   * `declared` is false when the factory declares no `attachBy` and the gate was skipped.
   * `targetChosenBy` names the declared target-command keys the request gave a value (#1654).
   */
  | { ok: true; locality: AttachLocality; declared: boolean; resolvedProcessId?: number; targetChosenBy?: readonly string[] }
  | { ok: false; error: string };

/** `adapterConfig` keys that carry a debugger URI (dart, js-debug). */
const URI_KEYS = ['vmServiceUri', 'websocketAddress'] as const;

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/** Read only the target keys declared by this factory, in declaration order. */
export function attachAliasValue(
  config: Record<string, unknown> | undefined,
  aliases: AdapterModes['attachAliases'],
  kind: 'port' | 'uri'
): string | undefined {
  for (const [key, form] of Object.entries(aliases ?? {})) {
    if (form !== kind || !config || !Object.hasOwn(config, key)) continue;
    const value = config[key];
    if (given(value) && (typeof value === 'number' || typeof value === 'string')) return String(value);
  }
  return undefined;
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
  const accepted = modes?.attachBy;
  const { adapterConfig, ...topLevel } = request;
  const { processId, port, error: conflict, targetChosenBy } = resolveAttachAddress(topLevel, adapterConfig, modes);
  // What the commands connect to is not observed here: not this host by the PID.
  const locality = targetChosenBy ? 'unknown' : attachLocalityOf({ ...request, processId, port });
  const chosen = targetChosenBy ? { targetChosenBy } : {};
  if (accepted === undefined) {
    return conflict ? { ok: false, error: conflict } : { ok: true, locality, declared: false, resolvedProcessId: processId, ...chosen };
  }
  const accepts = (form: AttachAddressing): boolean => accepted.includes(form);
  const hints = modes?.attachHints ?? {};

  if (given(request.processId) && !accepts('processId')) {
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
  if (!given(processId) && !given(port) && !accepts('adapterConfig')) {
    return { ok: false, error: ErrorMessages.attachAddressingMissing(language, accepted) };
  }
  return { ok: true, locality, declared: true, resolvedProcessId: processId, ...chosen };
}

/** A command list given a value: absent, null, an empty string or an empty list is not one. */
function givenCommands(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : given(value);
}

/**
 * The declared target-command keys this request gives a value, in declaration
 * order, judged by the value that reaches the adapter: adapterConfig is merged
 * over the top level (a direct start_debugging attach's dapLaunchArgs), so an
 * own adapterConfig key wins, whatever it holds, exactly as the merge lets it.
 * Undefined when there are none.
 */
export function targetCommandKeysGiven(
  topLevel: object | undefined,
  adapterConfig: Record<string, unknown>,
  keys: readonly string[] | undefined
): readonly string[] | undefined {
  const outer = topLevel as Readonly<Record<string, unknown>> | undefined;
  const found = (keys ?? []).filter(key => {
    const winner = Object.hasOwn(adapterConfig, key) ? adapterConfig : outer;
    return winner !== undefined && Object.hasOwn(winner, key) && givenCommands(winner[key]);
  });
  return found.length > 0 ? found : undefined;
}

/** What an attach route read of the language's factory declaration. */
export type AttachModesRead =
  | { ok: true; modes: AdapterModes | undefined }
  | { ok: false; error: string };

/**
 * Read the language's factory declaration for an attach, telling a failed read
 * from a factory that declares nothing (issue #1654). The registry answers
 * undefined when it could not produce the factory, and a factory's metadata
 * may throw, synchronously or not; each is retried once. A read that still fails refuses the attach by name: without
 * the declaration the core cannot tell which keys choose the target, so it
 * must not report the PID as the process it attached to.
 */
export async function readAttachModes(
  language: string,
  getFactoryMetadata: (language: string) => Promise<{ modes?: AdapterModes } | undefined>
): Promise<AttachModesRead> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let metadata: { modes?: AdapterModes } | undefined;
    try {
      // A synchronous throw is a failed read too, not an escape.
      metadata = await getFactoryMetadata(language);
    } catch {
      metadata = undefined;
    }
    if (metadata) {
      return { ok: true, modes: metadata.modes };
    }
  }
  return { ok: false, error: ErrorMessages.attachDeclarationUnreadable(language) };
}

/** Endpoint components compared independently of the canonical PID. */
const ATTACH_ADDRESSING_KEYS = ['port', 'host'] as const;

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
  processId?: number;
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
  if (form === 'processId') return { ...part, processId: normalizeProcessId(value) };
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
    // The controller checks the top-level host separately.
    if (left.form === 'host') return undefined;
    if (left.form === 'processId') {
      return left.processId === right.processId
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
 * Resolve the original spellings before either attach entry merges adapterConfig.
 * Record inline intent while reading each target. An unambiguous target wins
 * over a key shared with launch, but both still participate in conflict checks.
 */
export function resolveAttachAddress(
  topLevel: { processId?: unknown; port?: unknown; host?: unknown } | undefined,
  adapterConfig: Record<string, unknown> = {},
  modes?: Partial<AdapterModes>
): { processId?: number; port?: number; error?: string; inlineAttach: boolean; targetChosenBy?: readonly string[] } {
  const { attachAliases: aliases, attachBy: accepted, launchKeys } = modes ?? {};
  // Reported beside the target, never a target itself: it decides neither
  // inlineAttach nor a conflict (#1654).
  const targetChosenBy = targetCommandKeysGiven(topLevel, adapterConfig, modes?.attachTargetCommandKeys);
  const chosen = targetChosenBy ? { targetChosenBy } : {};
  // Explicit top-level targets always go through the controller, even on
  // unsupported adapters. A bare host remains a modifier (#905).
  let inlineAttach = false;
  // A host can precede the endpoint in declaration order. Keep validation
  // errors for explicit attaches, but finish deciding whether create attaches.
  let error: string | undefined;
  function nestedTarget(key: string): void {
    if (modes?.attach !== 'none' && !launchKeys?.includes(key)) inlineAttach = true;
  }
  let port: number | undefined;
  // On a port-only adapter, leave nested processId to the transform and its ignored-key warning.
  const ignoresPid = modes?.attach === 'none' || (accepted && !accepted.includes('processId'));
  const parts: TargetPart[] = [];
  let processId: number | undefined;
  for (const [name, value] of [
    ['processId', topLevel?.processId],
    ['adapterConfig.processId', Object.hasOwn(adapterConfig, 'processId') ? adapterConfig.processId : undefined]
  ] as const) {
    if (!given(value)) continue;
    if (name === 'processId') inlineAttach = true;
    if (ignoresPid) continue;
    if (name !== 'processId') nestedTarget('processId');
    const part = targetPart(name, value, 'processId');
    if (part.processId === undefined) return { inlineAttach, error: ErrorMessages.attachProcessIdType(name, value) };
    if (processId !== undefined && processId !== part.processId) {
      return { inlineAttach, error: ErrorMessages.attachAddressingConflict('processId', JSON.stringify(topLevel?.processId), JSON.stringify(value)) };
    }
    processId = part.processId;
    parts.push(part);
  }
  for (const key of ATTACH_ADDRESSING_KEYS) {
    const outer = topLevel?.[key];
    const inner = Object.hasOwn(adapterConfig, key) ? adapterConfig[key] : undefined;
    if (given(outer) && given(inner) && !sameAddress(key, outer, inner)) {
      error ??= ErrorMessages.attachAddressingConflict(key, JSON.stringify(outer), JSON.stringify(inner));
    }
    const value = given(inner) ? inner : outer;
    if (!given(value)) continue;
    const part = targetPart(given(inner) ? `adapterConfig.${key}` : key, value, key);
    if (key === 'port') {
      if (given(outer)) inlineAttach = true;
      if (!accepted || accepted.includes('port')) {
        port = part.port;
        if (given(inner)) nestedTarget(key);
      }
    }
    parts.push(part);
  }
  for (const [alias, form] of Object.entries(aliases ?? {})) {
    if (form === 'processId' && ignoresPid) continue;
    const value = adapterConfig[alias];
    if (!Object.hasOwn(adapterConfig, alias) || !given(value)) continue;
    if (form !== 'host') nestedTarget(alias);
    if (form === 'discovery') continue;
    if (form === 'host' && typeof value !== 'string') error ??= ErrorMessages.attachHostAliasType(alias);
    const part = targetPart(`adapterConfig.${alias}`, value, form);
    if (form === 'processId') {
      if (part.processId === undefined) error ??= ErrorMessages.attachProcessIdType(part.name, value);
      processId = part.processId;
    }
    for (const previous of parts) {
      error ??= aliasConflict(previous, part);
    }
    parts.push(part);
  }
  return error ? { inlineAttach, error } : { processId, port, inlineAttach, ...chosen };
}
