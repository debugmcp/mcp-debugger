/**
 * Implementation of the Adapter Registry for managing debug adapters
 * 
 * @since 2.0.0
 */
import { EventEmitter } from 'events';
import { adapterLogPathFor } from '../proxy/session-log-layout.js';
import {
  IAdapterRegistry,
  IAdapterFactory,
  AdapterDependencies,
  AdapterInfo,
  AdapterNotFoundError,
  DuplicateRegistrationError,
  FactoryValidationError,
  AdapterRegistryConfig,
  AdapterFactoryMap,
  ActiveAdapterMap
} from '@debugmcp/shared';
import { IDebugAdapter, AdapterConfig } from '@debugmcp/shared';
import type { AdapterMetadata as SharedAdapterMetadata, AdapterManifestEntry, FactoryLoadResult } from '@debugmcp/shared';
import { AdapterLoader } from './adapter-loader.js';
import type { AdapterMetadata } from './adapter-loader.js';
import { isContainerRuntime } from '../utils/container-path-utils.js';
import { getErrorMessage } from '../errors/debug-errors.js';
import { disposeAdapterSafely } from './adapter-disposal.js';

/**
 * Default registry configuration
 */
const DEFAULT_CONFIG: Required<AdapterRegistryConfig> = {
  validateOnRegister: true,
  allowOverride: false,
  maxInstancesPerLanguage: 10,
  autoDispose: true,
  autoDisposeTimeout: 300000, // 5 minutes
  enableDynamicLoading: false,
  // No injected sink → discovery warnings are dropped. Deliberately NOT a
  // per-instance createLogger(): HTTP mode builds a registry per session and
  // a per-instance winston logger pipes each into the process-lifetime
  // shared transport with no detach path (the issue-#404 leak class).
  logger: {},
};

/**
 * Implementation of the adapter registry
 */
export class AdapterRegistry extends EventEmitter implements IAdapterRegistry {
  private readonly factories: AdapterFactoryMap = new Map();
  private readonly activeAdapters: ActiveAdapterMap = new Map();
  private readonly config: Required<AdapterRegistryConfig>;
  private readonly disposeTimers = new Map<IDebugAdapter, NodeJS.Timeout>();
  private readonly registrationTimestamps = new Map<string, Date>();
  private readonly loader = new AdapterLoader();
  // Dynamic loading is opt-in via constructor config or MCP_CONTAINER=true env var
  private readonly dynamicEnabled: boolean;

  private warn(message: string): void {
    this.config.logger.warn?.(message);
  }

  constructor(config: AdapterRegistryConfig = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
    // Enable dynamic loading only when explicitly requested (default false to
    // keep legacy behavior in tests). Read from the raw config param, not
    // this.config, so an unset field still falls back to the env check.
    this.dynamicEnabled = Boolean(
      config.enableDynamicLoading ?? isContainerRuntime()
    );

    // Safety handler: prevent crash from async dispose error events
    // (e.g. adapter.dispose() failures in unregister/disposeAll/setupAutoDispose)
    this.on('error', () => {});
  }

  /**
   * Register a new adapter factory for a language
   */
  async register(language: string, factory: IAdapterFactory): Promise<void> {
    // Check for duplicate registration
    if (this.factories.has(language) && !this.config.allowOverride) {
      throw new DuplicateRegistrationError(language);
    }

    // Validate factory if configured
    if (this.config.validateOnRegister) {
      const validationResult = await factory.validate();
      if (!validationResult.valid) {
        throw new FactoryValidationError(language, validationResult);
      }
    }

    // Register the factory
    this.factories.set(language, factory);
    this.registrationTimestamps.set(language, new Date());
    this.emit('factoryRegistered', language, factory.getMetadata());
  }

  /**
   * Unregister an adapter factory
   */
  unregister(language: string): boolean {
    const factory = this.factories.get(language);
    if (!factory) {
      return false;
    }

    // Dispose all active adapters for this language
    const activeSet = this.activeAdapters.get(language);
    if (activeSet) {
      for (const adapter of activeSet) {
        void disposeAdapterSafely(adapter, (error) => {
          this.emit('error', new Error(`Failed to dispose adapter: ${getErrorMessage(error)}`));
        });
        this.clearDisposeTimer(adapter);
      }
      this.activeAdapters.delete(language);
    }

    // Remove the factory
    this.factories.delete(language);
    this.emit('factoryUnregistered', language);
    return true;
  }

  /**
   * Create a new adapter instance for the specified language
   */
  async create(language: string, config: AdapterConfig): Promise<IDebugAdapter> {
    let factory = this.factories.get(language);
    if (!factory) {
      if (this.dynamicEnabled) {
        try {
          const loadedFactory = await this.loader.loadAdapter(language);
          // Register but also use the loadedFactory directly to avoid undefined from map lookup
          await this.register(language, loadedFactory);
          factory = loadedFactory;
        } catch (err) {
          // Re-throw registration errors as-is — a factory that loaded but
          // failed validation is a validation defect, not a load failure —
          // and only convert loader failures to AdapterNotFoundError.
          if (err instanceof AdapterNotFoundError || err instanceof FactoryValidationError) throw err;
          if (this.factories.has(language)) throw err;
          // The language may well be "available" by the metadata probe (its
          // package directory exists) — that is the case that just failed to
          // load, so it does not belong in the list of what can be created
          // (issue #795). The loader's own words travel as the cause.
          const available = (await this.listLanguages().catch(() => this.getSupportedLanguages()))
            .filter((name) => name !== language);
          throw new AdapterNotFoundError(language, available, { cause: err });
        }
      } else {
        // Legacy behavior: not dynamically loading -> throw not found using registered languages only
        throw new AdapterNotFoundError(language, this.getSupportedLanguages());
      }
    }

    // Check instance limit
    const activeSet = this.activeAdapters.get(language) || new Set();
    if (activeSet.size >= this.config.maxInstancesPerLanguage) {
      // The limit is per process and nothing expires by default (issue #1025),
      // so what fills it is sessions nobody closed: say how to find and end them.
      throw new Error(
        `Maximum adapter instances (${this.config.maxInstancesPerLanguage}) reached for language: ${language}. ` +
        `Each launched or attached ${language} debug session holds one: list_debug_sessions shows them (idleMs tells a forgotten one from a live one), and close_debug_session ends the ones no longer needed.`
      );
    }

    // Create dependencies for the adapter
    const dependencies = await this.createDependencies(config);

    // Create the adapter
    const adapter = factory.createAdapter(dependencies);

    // Initialize the adapter. initialize() gates on the local toolchain, which
    // direct-connect attach (a plain TCP connection to a remote DAP socket)
    // does not need — skip it so attach works on toolchain-less hosts (issue #331).
    const skipEnvironmentInit =
      config.attachMode === true &&
      factory.getMetadata().modes?.attach === 'direct-connect';
    if (!skipEnvironmentInit) {
      await adapter.initialize();
    }

    // Track the active adapter
    if (!this.activeAdapters.has(language)) {
      this.activeAdapters.set(language, new Set());
    }
    this.activeAdapters.get(language)!.add(adapter);

    // Set up auto-dispose if configured
    if (this.config.autoDispose) {
      this.setupAutoDispose(adapter);
    }

    // Listen for adapter disposal
    adapter.once('disposed', () => {
      const set = this.activeAdapters.get(language);
      if (set) {
        set.delete(adapter);
        if (set.size === 0) {
          this.activeAdapters.delete(language);
        }
      }
    });

    this.emit('adapterCreated', language, adapter);
    return adapter;
  }

  /**
   * Get list of all supported languages
   */
  getSupportedLanguages(): string[] {
    return Array.from(this.factories.keys());
  }

  /**
   * Check if a language is supported
   */
  isLanguageSupported(language: string): boolean {
    return this.factories.has(language);
  }

  /**
   * Get metadata about a registered adapter
   */
  getAdapterInfo(language: string): AdapterInfo | undefined {
    const factory = this.factories.get(language);
    if (!factory) {
      return undefined;
    }

    const metadata = factory.getMetadata();
    const activeSet = this.activeAdapters.get(language);
    
    return {
      ...metadata,
      language,
      available: true,
      activeInstances: activeSet?.size || 0,
      registeredAt: this.registrationTimestamps.get(language) || new Date(),
    };
  }

  /**
   * Get all registered adapter information
   */
  getAllAdapterInfo(): Map<string, AdapterInfo> {
    const result = new Map<string, AdapterInfo>();
    
    for (const [language] of this.factories) {
      const info = this.getAdapterInfo(language);
      if (info) {
        result.set(language, info);
      }
    }
    
    return result;
  }

  /**
   * List all known languages from static registration and dynamic discovery
   */
  async listLanguages(): Promise<string[]> {
    const registered = this.getSupportedLanguages();

    if (!this.dynamicEnabled) {
      // Without dynamic loading, advertise the statically registered adapters.
      return registered;
    }

    const installed = new Set<string>();

    try {
      const adapters = await this.loader.listAvailableAdapters();
      for (const adapter of adapters) {
        // Include adapters that are marked as installed, OR are in the known list
        // (adapters load on-demand, so availability check might fail initially)
        if (adapter.installed) {
          installed.add(adapter.name);
        }
      }
    } catch (error) {
      // Fall back to registered adapters (bundled environments embed them),
      // but leave a breadcrumb — a broken loader should not be silent.
      this.warn(
        `[AdapterRegistry] listLanguages: loader discovery failed, falling back to registered adapters: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    // Always include statically registered adapters so bundled builds expose them.
    for (const language of registered) {
      installed.add(language);
    }

    return Array.from(installed);
  }

  /**
   * List detailed adapter metadata (known + install status)
   */
  async listAvailableAdapters(): Promise<AdapterManifestEntry[]> {
    const registered = new Set(this.getSupportedLanguages());

    const buildEntry = (language: string): AdapterMetadata => {
      // A registered plain-JS factory can throw from getMetadata(); one bad
      // factory must not reject the whole listing (doctor would lose every
      // verdict). Same defense probeLanguageEntry applies per entry.
      let attach: AdapterMetadata['attach'] = 'none';
      try {
        attach = this.factories.get(language)?.getMetadata().modes?.attach ?? 'none';
      } catch (error) {
        this.warn(
          `[AdapterRegistry] getMetadata() threw for registered '${language}'; listing it with attach 'none'. ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
      return {
        name: language,
        packageName: `@debugmcp/adapter-${language}`,
        description: undefined,
        installed: true,
        attach
      };
    };

    if (!this.dynamicEnabled) {
      // Provide minimal metadata from registered factories
      return Array.from(registered).map(buildEntry);
    }

    const results = new Map<string, AdapterMetadata>();
    try {
      const adapters = await this.loader.listAvailableAdapters();
      for (const adapter of adapters) {
        const installed = registered.has(adapter.name) ? true : adapter.installed;
        results.set(adapter.name, { ...adapter, installed });
        registered.delete(adapter.name);
      }
    } catch (error) {
      // Fall back to registered adapters, but leave a breadcrumb.
      this.warn(
        `[AdapterRegistry] listAvailableAdapters: loader discovery failed, falling back to registered adapters: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    for (const language of registered) {
      results.set(language, buildEntry(language));
    }

    return Array.from(results.values());
  }

  /** A session probe can populate the loader cache before registration. */
  getLoadedFactory(language: string): IAdapterFactory | undefined {
    return this.factories.get(language) ?? this.loader.getCachedFactory(language);
  }

  /**
   * Get the factory for a language without creating an adapter instance,
   * with the load failure preserved (issue #435 part 4): checks registered
   * factories first, then the loader cache, then attempts a dynamic load
   * (when enabled). Never throws — a failed load comes back as loadError so
   * the availability probe can surface the real import error instead of
   * "the registry returned no factory".
   */
  async getFactoryResult(language: string): Promise<FactoryLoadResult> {
    const factory = this.getLoadedFactory(language);
    if (factory) return { factory };
    if (!this.dynamicEnabled) {
      return { dynamicLoadingDisabled: true };
    }
    try {
      return { factory: await this.loader.loadAdapter(language) };
    } catch (error) {
      return { loadError: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  /**
   * Get the factory for a language without creating an adapter instance.
   * Fail-open contract: returns undefined whenever no factory can be
   * produced, whatever the reason — use getFactoryResult when the reason
   * matters.
   */
  async getFactory(language: string): Promise<IAdapterFactory | undefined> {
    return (await this.getFactoryResult(language)).factory;
  }

  /**
   * Get a language's factory-declared metadata (including per-mode capabilities)
   * without creating an adapter instance.
   */
  async getFactoryMetadata(language: string): Promise<SharedAdapterMetadata | undefined> {
    const factory = await this.getFactory(language);
    return factory?.getMetadata();
  }

  /**
   * Dispose all created adapters, clear factories, and reset registry
   */
  async disposeAll(): Promise<void> {
    const disposePromises: Promise<void>[] = [];

    // Dispose all active adapters
    for (const [language, activeSet] of this.activeAdapters) {
      for (const adapter of activeSet) {
        disposePromises.push(
          disposeAdapterSafely(adapter, (error) => {
            this.emit('error', new Error(`Failed to dispose adapter for ${language}: ${getErrorMessage(error)}`));
          })
        );
      }
    }

    // Clear all dispose timers
    for (const timer of this.disposeTimers.values()) {
      clearTimeout(timer);
    }
    this.disposeTimers.clear();

    // Wait for all disposals to complete
    await Promise.all(disposePromises);

    // Clear all tracking
    this.activeAdapters.clear();
    this.factories.clear();
    
    this.emit('registryDisposed');
  }

  /**
   * Get count of active adapter instances
   */
  getActiveAdapterCount(): number {
    let count = 0;
    for (const activeSet of this.activeAdapters.values()) {
      count += activeSet.size;
    }
    return count;
  }

  /**
   * Create dependencies for adapter creation
   */
  private async createDependencies(config: AdapterConfig): Promise<AdapterDependencies> {
    const { createProductionDependencies } = await import('../container/dependencies.js');
    const logFile = config.logDir && config.sessionId
      ? adapterLogPathFor(config.logDir, config.sessionId)
      : undefined;
    const deps = createProductionDependencies({
      logLevel: 'debug',
      ...(logFile ? { logFile } : {})
    });
    
    return {
      fileSystem: deps.fileSystem,
      logger: deps.logger,
      environment: deps.environment,
      networkManager: deps.networkManager,
    };
  }

  /**
   * Set up auto-dispose for an adapter
   */
  private setupAutoDispose(adapter: IDebugAdapter): void {
    this.clearDisposeTimer(adapter);

    // Listen for adapter state changes
    adapter.on('stateChanged', (oldState, newState) => {
      if (newState === 'disconnected' || newState === 'error') {
        // Clear any existing dispose timer before scheduling a new one
        this.clearDisposeTimer(adapter);
        // Start dispose timer
        const timer = setTimeout(() => {
          void disposeAdapterSafely(adapter, (error) => {
            this.emit('error', new Error(`Auto-dispose failed: ${getErrorMessage(error)}`));
          });
        }, this.config.autoDisposeTimeout);

        this.disposeTimers.set(adapter, timer);
      } else if (newState === 'connected' || newState === 'debugging') {
        // Cancel dispose timer if adapter becomes active again
        this.clearDisposeTimer(adapter);
      }
    });
  }

  private clearDisposeTimer(adapter: IDebugAdapter): void {
    const timer = this.disposeTimers.get(adapter);
    if (timer) {
      clearTimeout(timer);
      this.disposeTimers.delete(adapter);
    }
  }
}

/**
 * Singleton storage for the adapter registry
 */
let registryInstance: AdapterRegistry | null = null;

/**
 * Get or create the singleton adapter registry instance
 */
export function getAdapterRegistry(config?: AdapterRegistryConfig): AdapterRegistry {
  if (!registryInstance) {
    registryInstance = new AdapterRegistry(config);
  } else if (config) {
    console.warn('[AdapterRegistry] getAdapterRegistry called with config but singleton already exists; config ignored');
  }
  return registryInstance;
}

/**
 * Reset the singleton instance (mainly for testing)
 */
export async function resetAdapterRegistry(): Promise<void> {
  if (registryInstance) {
    const instance = registryInstance;
    registryInstance = null;
    await instance.disposeAll().catch(() => {
      // Ignore errors during reset
    });
  }
}
