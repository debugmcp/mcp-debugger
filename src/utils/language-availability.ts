/**
 * Per-mode language availability computation for list_supported_languages.
 *
 * Availability is advisory-but-enforced for launch (checkLaunchToolchain
 * gates create_debug_session/start_debugging, failing open whenever the probe
 * can't assess the toolchain — issue #360) and authoritative for attach
 * 'none' (enforced in SessionManagerOperations.attachToProcess).
 */
import type {
  AdapterManifestEntry,
  AttachAddressing,
  AttachMechanism,
  FactoryLoadResult,
  FactoryValidationResult,
  IAdapterFactory
} from '@debugmcp/shared';
import { ErrorMessages } from './error-messages.js';
import { getErrorMessage } from '../errors/debug-errors.js';

export interface ModeAvailability {
  /** Whether the adapter implements this mode at all */
  supported: boolean;
  /** Whether the mode is usable in this runtime right now */
  available: boolean;
  /** Present iff available === false */
  reason?: string;
  /**
   * Attach only: the addressing forms attach_to_process may use for this
   * language (issue #903) — present when the adapter declares them.
   */
  by?: readonly AttachAddressing[];
}

export interface LanguageModes {
  launch: ModeAvailability;
  attach: ModeAvailability;
}

export interface ModeAvailabilityInput {
  language: string;
  packageName: string;
  installed: boolean;
  disabled: boolean;
  attach: AttachMechanism;
  /** The declared attach addressing forms (issue #903), when known */
  attachBy?: readonly AttachAddressing[];
  /**
   * Toolchain probe (IAdapterFactory.validate). Only called when the adapter
   * is installed and not disabled. Optional: absent means "assume valid".
   */
  validate?: () => Promise<FactoryValidationResult>;
  /**
   * The factory's dynamic-load failure, when the package is installed but
   * importing it failed (issue #795). Reported as both modes' reason: an
   * adapter that cannot import cannot start a session either way.
   */
  loadError?: unknown;
  logger?: { warn?: (message: string) => void };
}

/**
 * TTL cache for factory validation results so repeated
 * list_supported_languages calls don't re-probe toolchains.
 */
export class ValidationResultCache {
  private readonly entries = new Map<string, { result: FactoryValidationResult; at: number }>();

  constructor(private readonly ttlMs: number = 30_000) {}

  async get(
    language: string,
    validate: () => Promise<FactoryValidationResult>
  ): Promise<FactoryValidationResult> {
    const cached = this.entries.get(language);
    if (cached && Date.now() - cached.at < this.ttlMs) {
      return cached.result;
    }
    const result = await validate();
    this.entries.set(language, { result, at: Date.now() });
    return result;
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Launch-mode gate shared by create_debug_session and start_debugging
 * (issue #360): a thin wrapper over probeLanguageEntry (issue #435 part 3),
 * so on the toolchain axis the gate's answer — availability and reason text
 * alike — is literally the launch mode list_supported_languages reports and
 * cannot drift from it. (The disabled/not-installed axes intentionally
 * diverge: there list_supported_languages reports unavailable while the
 * gate fails open — see the synthetic entry below.)
 *
 * The synthetic entry (installed: true, empty disabledSet) provably
 * neutralizes the probe's notInstalled/disabled short-circuits: the gate
 * gates on the toolchain only — disabled languages are refused upstream
 * (server.ts create_debug_session), before this runs.
 *
 * Fail-open contract: any probe failure the probe cannot assess (registry
 * without getFactory, missing factory, thrown validate) reports available —
 * enforcement must never block a launch on a guess. A factory that failed to
 * IMPORT is not a guess (issue #795): the registry keeps no negative cache,
 * so the same import fails again inside start_debugging, later and with the
 * proxy already spawned. The gate refuses with the loader's own words — the
 * reason list_supported_languages reports on both modes.
 */
type EngineVersionProbeableFactory = ProbeableAdapterFactory & {
  resolveEngineVersion?: () => Promise<string | null | undefined>;
};

const engineVersionMemo = new WeakMap<
  NonNullable<AvailabilityProbeOptions['registry']>,
  Map<string, { envKey: string; version: string | null | undefined }>
>();

/** Clear the memoized `resolveBackendVersion` cache (for tests that re-stub factories on one registry). */
export function clearEngineVersionMemo(registry?: AvailabilityProbeOptions['registry']): void {
  if (registry) {
    engineVersionMemo.delete(registry);
  }
}

/**
 * Read the resolved debug engine's version from disk metadata without spawning
 * any subprocess (issue #1358). Calls `factory.resolveEngineVersion()` — never
 * `factory.validate()`, so `cargo -vV` and compiler probes never run on
 * `set_breakpoint` — memoized per `(registry, language, CODELLDB_PATH)`.
 *
 * Returns:
 * - a version string (for example `'1.12.3'`) when the factory reported one;
 * - `null` when a CodeLLDB-backed factory resolved an executable whose version
 *   metadata could not be read (for example an unversioned `CODELLDB_PATH` binary);
 * - `undefined` when no factory is registered/probeable or the factory does
 *   not report an engine version.
 */
export async function resolveBackendVersion(
  language: string,
  registry: AvailabilityProbeOptions['registry']
): Promise<string | null | undefined> {
  if (!registry) {
    return undefined;
  }
  const envKey = `${process.platform}\u0000${process.arch}\u0000${process.env.CODELLDB_PATH ?? ''}`;
  const cached = engineVersionMemo.get(registry)?.get(language);
  if (cached && cached.envKey === envKey) {
    return cached.version;
  }
  try {
    let factory: EngineVersionProbeableFactory | undefined;
    if (typeof registry.getFactoryResult === 'function') {
      factory = (await registry.getFactoryResult(language))?.factory as
        | EngineVersionProbeableFactory
        | undefined;
    } else if (typeof registry.getFactory === 'function') {
      factory = (await registry.getFactory(language)) as EngineVersionProbeableFactory | undefined;
    }
    if (!factory || typeof factory.resolveEngineVersion !== 'function') {
      return undefined;
    }
    const raw = await factory.resolveEngineVersion();
    const version =
      typeof raw === 'string' && raw.length > 0 ? raw : raw === null ? null : undefined;
    let byLanguage = engineVersionMemo.get(registry);
    if (!byLanguage) {
      byLanguage = new Map();
      engineVersionMemo.set(registry, byLanguage);
    }
    byLanguage.set(language, { envKey, version });
    return version;
  } catch {
    return undefined;
  }
}

export async function checkLaunchToolchain(
  language: string,
  registry: AvailabilityProbeOptions['registry'],
  cache: ValidationResultCache,
  logger?: { warn?: (message: string) => void }
): Promise<{ available: true } | { available: false; reason: string }> {
  try {
    const probe = await probeLanguageEntry(
      { language, packageName: `@debugmcp/adapter-${language}`, installed: true },
      {
        registry,
        disabledSet: new Set(),
        runValidate: (lang, validate) => cache.get(lang, validate),
        logger
      }
    );
    if (probe.factoryLoadError !== undefined) {
      // The real import failure is in hand (getFactoryResult plumbed it); the
      // modes below carry it as the refusal reason. The breadcrumb stays for
      // the server log.
      logger?.warn?.(
        `[language-availability] adapter factory for '${language}' failed to load; refusing launch. ` +
          `${getErrorMessage(probe.factoryLoadError)}`
      );
    }
    if (probe.modes.launch.available) {
      return { available: true };
    }
    // computeModeAvailability yields '' when validation.errors is empty; the
    // gate's user-facing error needs a sentence either way.
    const reason =
      probe.modes.launch.reason || ErrorMessages.modeUnavailableReason.launchFallback(language);
    return { available: false, reason };
  } catch (error) {
    logger?.warn?.(
      `[language-availability] launch gate probe failed for '${language}'; allowing launch. ` +
        `${error instanceof Error ? error.message : String(error)}`
    );
    return { available: true };
  }
}

/** A registry adapter entry as reported by listAvailableAdapters(). */
export interface LanguageAdapterEntry {
  language: string;
  packageName: string;
  installed: boolean;
  attach?: AttachMechanism;
  /** The declared attach addressing forms (issue #903), from the loader's known list */
  attachBy?: readonly AttachAddressing[];
}

/**
 * Build a probe entry from a known-adapter manifest record (issue #1133).
 * Shared by `list_supported_languages` and `mcp-debugger doctor` so both views
 * forward the exact same manifest fields (including `attachBy` fallback when
 * no factory is loaded) to `probeLanguageEntry`.
 */
export function toLanguageAdapterEntry(entry: AdapterManifestEntry): LanguageAdapterEntry {
  return {
    language: entry.name,
    packageName: entry.packageName,
    installed: entry.installed,
    attach: entry.attach,
    attachBy: entry.attachBy
  };
}

/**
 * The structural minimum the probe needs from a factory, plus the optional
 * adapter-owned doctor presentation (issue #435) so doctor can call it on
 * probe.factory without a re-fetch.
 */
export type ProbeableAdapterFactory = Pick<IAdapterFactory, 'validate' | 'getMetadata' | 'describeToolchain'>;

export interface AvailabilityProbeOptions {
  /**
   * Source of factories; absent getFactory means "cannot probe" (assume
   * valid). getFactoryResult is preferred when present — it carries the
   * dynamic-load failure, which getFactory's fail-open contract swallows
   * (issue #435 part 4).
   */
  registry?: {
    getFactory?: (language: string) => Promise<ProbeableAdapterFactory | undefined>;
    // Derived from the shared FactoryLoadResult (factory widened to the
    // probe's structural minimum) so a field rename there is a build break
    // here instead of silent drift back to the vague no-factory message.
    getFactoryResult?: (
      language: string
    ) => Promise<Omit<FactoryLoadResult, 'factory'> & { factory?: ProbeableAdapterFactory }>;
  };
  disabledSet: Set<string>;
  /**
   * Wraps each factory.validate call — the injection point for the server's
   * TTL cache and doctor's per-probe timeout. Default: call straight through.
   */
  runValidate?: (
    language: string,
    validate: () => Promise<FactoryValidationResult>
  ) => Promise<FactoryValidationResult>;
  logger?: { warn?: (message: string) => void };
}

export interface LanguageAvailabilityProbe {
  disabled: boolean;
  /** The loaded factory, when one was loaded (installed, enabled, load succeeded). */
  factory?: ProbeableAdapterFactory;
  /** Set when registry.getFactory threw (doctor reports it; the server fails open). */
  factoryLoadError?: unknown;
  /** Whether a validate() probe could actually run (factory loaded and callable). */
  probeable: boolean;
  /** The validate() outcome, when the probe ran and settled successfully. */
  validation?: FactoryValidationResult;
  /** The validate() rejection, when the probe ran and threw (modes fail open). */
  validationError?: unknown;
  modes: LanguageModes;
}

const KNOWN_ATTACH: readonly AttachMechanism[] = ['none', 'direct-connect', 'spawn'];

/**
 * Third-party factories are plain JS — an unknown attach string would fall
 * through computeModeAvailability's switch and leave modes.attach undefined.
 */
function normalizeAttach(value: unknown, fallback: AttachMechanism): AttachMechanism {
  return KNOWN_ATTACH.includes(value as AttachMechanism) ? (value as AttachMechanism) : fallback;
}

/**
 * The one per-entry availability probe shared by list_supported_languages and
 * `mcp-debugger doctor` (issue #435): disabled gate → installed gate →
 * factory load (fail-open on error) → metadata-over-entry attach preference →
 * computeModeAvailability. Keeping both consumers on this function is what
 * makes "doctor can never disagree with the server" structural rather than a
 * mirroring convention.
 */
export async function probeLanguageEntry(
  entry: LanguageAdapterEntry,
  options: AvailabilityProbeOptions
): Promise<LanguageAvailabilityProbe> {
  const disabled = options.disabledSet.has(entry.language);
  const entryAttach = normalizeAttach(entry.attach, 'none');

  let factory: ProbeableAdapterFactory | undefined;
  let factoryLoadError: unknown;
  if (!disabled && entry.installed) {
    try {
      if (typeof options.registry?.getFactoryResult === 'function') {
        // Optional chaining: an untyped plain-JS registry can resolve
        // undefined — that is "no factory", not a load error a TypeError
        // here would misattribute to a corrupt adapter package.
        const result = await options.registry.getFactoryResult(entry.language);
        factory = result?.factory;
        factoryLoadError = result?.loadError;
      } else if (typeof options.registry?.getFactory === 'function') {
        factory = await options.registry.getFactory(entry.language);
      }
    } catch (error) {
      factoryLoadError = error;
    }
  }

  // A malformed factory's getMetadata must not take the probe down — fall
  // back to the registry entry's attach declaration, but leave a breadcrumb.
  let attach = entryAttach;
  let attachBy = entry.attachBy;
  if (factory) {
    try {
      const modes = factory.getMetadata().modes;
      attach = normalizeAttach(modes?.attach, entryAttach);
      const declared = modes?.attachBy;
      attachBy = Array.isArray(declared) ? declared : entry.attachBy;
    } catch (error) {
      attach = entryAttach;
      options.logger?.warn?.(
        `[language-availability] getMetadata() threw for '${entry.language}'; using the registry attach declaration. ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const runValidate =
    options.runValidate ?? ((_language, validate) => validate());
  const probeable = factory !== undefined && typeof factory.validate === 'function';
  if (factory && !probeable) {
    options.logger?.warn?.(
      `[language-availability] factory for '${entry.language}' has no validate() function; assuming available.`
    );
  }

  let validation: FactoryValidationResult | undefined;
  let validationError: unknown;
  const modes = await computeModeAvailability({
    language: entry.language,
    packageName: entry.packageName,
    installed: entry.installed,
    disabled,
    attach,
    attachBy,
    loadError: factoryLoadError,
    validate: probeable
      ? async () => {
          try {
            validation = await runValidate(entry.language, () => factory!.validate());
            return validation;
          } catch (error) {
            validationError = error;
            throw error; // computeModeAvailability fails open and logs
          }
        }
      : undefined,
    logger: options.logger
  });

  return {
    disabled,
    factory,
    factoryLoadError,
    probeable,
    validation,
    validationError,
    modes
  };
}

export async function computeModeAvailability(input: ModeAvailabilityInput): Promise<LanguageModes> {
  const { language, packageName, installed, disabled, attach } = input;

  const attachSupported = attach !== 'none';
  // The declared addressing forms ride on every supported attach entry, even
  // an unavailable one (issue #903): what a language *would* accept is worth
  // knowing before installing it.
  const withForms = (availability: ModeAvailability): ModeAvailability =>
    availability.supported && input.attachBy !== undefined ? { ...availability, by: input.attachBy } : availability;

  if (disabled) {
    const reason = ErrorMessages.modeUnavailableReason.disabled(language);
    return {
      launch: { supported: true, available: false, reason },
      attach: withForms({ supported: attachSupported, available: false, reason })
    };
  }

  if (!installed) {
    const reason = ErrorMessages.modeUnavailableReason.notInstalled(packageName);
    return {
      launch: { supported: true, available: false, reason },
      attach: withForms({ supported: attachSupported, available: false, reason })
    };
  }

  if (input.loadError !== undefined) {
    // On disk but not importable (issue #795): the loader's own words are the
    // reason, and both modes need the factory (registry.create is the one
    // path launch and attach share).
    const reason = getErrorMessage(input.loadError) || ErrorMessages.modeUnavailableReason.loadFailed(packageName);
    return {
      launch: { supported: true, available: false, reason },
      attach: attachSupported
        ? withForms({ supported: true, available: false, reason })
        : { supported: false, available: false, reason: ErrorMessages.modeUnavailableReason.attachNotImplemented(language) }
    };
  }

  // Installed and enabled: probe the toolchain (advisory; fail open on probe errors)
  let validation: FactoryValidationResult | undefined;
  if (input.validate) {
    try {
      validation = await input.validate();
    } catch (error) {
      input.logger?.warn?.(
        `[language-availability] validate() threw for '${language}'; reporting available. ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
      validation = undefined;
    }
  }

  const toolchainOk = validation ? validation.valid : true;
  const toolchainReason = validation && !validation.valid ? validation.errors.join('; ') : undefined;

  const launch: ModeAvailability = toolchainOk
    ? { supported: true, available: true }
    : { supported: true, available: false, reason: toolchainReason };

  let attachAvailability: ModeAvailability;
  switch (attach) {
    case 'none':
      attachAvailability = {
        supported: false,
        available: false,
        reason: ErrorMessages.modeUnavailableReason.attachNotImplemented(language)
      };
      break;
    case 'direct-connect':
      // The debug engine runs inside the debuggee; only a socket is needed locally
      attachAvailability = { supported: true, available: true };
      break;
    case 'spawn':
      // Attach spawns the same local adapter the launch path uses
      attachAvailability = toolchainOk
        ? { supported: true, available: true }
        : { supported: true, available: false, reason: toolchainReason };
      break;
  }

  return { launch, attach: withForms(attachAvailability) };
}
