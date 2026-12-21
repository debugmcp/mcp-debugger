/**
 * DotnetAdapterPolicy - DAP proxy policy for the .NET debug adapter (netcoredbg)
 *
 * This policy encodes all netcoredbg-specific behaviors that the DAP proxy worker
 * needs to know about. It is selected by `selectPolicy()` in
 * `session-manager-data.ts` when the session language is 'dotnet'.
 *
 * ## netcoredbg communication
 *
 * A TCP-to-stdio bridge is used by default for netcoredbg communication.
 * Falls back to direct stdio if the bridge adapter command is unavailable.
 *
 * ## DAP sequence
 *
 * netcoredbg follows the standard DAP sequence:
 *   initialize â†’ response â†’ initialized event â†’ attach/launch â†’ configurationDone
 *
 * ## Adapter ID
 *
 * netcoredbg uses `adapterID: 'coreclr'`.
 *
 * ## Scope naming
 *
 * netcoredbg uses `'Locals'` for the local variables scope.
 *
 * ## Compiler-generated variables
 *
 * C# compilers generate variables with names like `<>c__DisplayClass`,
 * `CS$<>`, `<>t__builder`. These are filtered out by `extractLocalVariables`
 * unless `includeSpecial` is true.
 *
 * ## Safety
 *
 * terminateDebuggee is always false when detaching from attached processes.
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import type { AdapterPolicy, AdapterSpecificState, CommandHandling, GeneratedFileCandidate, GeneratedFileContext, LocalVariableExtraction, StepInFilterContext, StopReasonContext } from './adapter-policy.js';
import { emptyLocalVariableExtraction, extractionFromScope } from './adapter-policy.js';
import type { StackFrame, Variable } from '../models/index.js';
import type { DapClientBehavior, DapClientContext, ReverseRequestResult } from './dap-client-behavior.js';
import { resolveCommand } from '../utils/tool-lookup.js';

/** The sources netcoredbg binds through the launched DLL's Portable PDB (issue #950). */
const DOTNET_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.cs', '.fs', '.vb']);
/** The muxer: `program: dotnet` with the assembly as the first argument is a launch shape netcoredbg accepts. */
const DOTNET_HOST = /^dotnet(\.exe)?$/i;
/** A managed assembly or its apphost — the files `dotnet build` writes beside the PDB. */
const MANAGED_ASSEMBLY = /\.(dll|exe)$/i;

/**
 * The assembly a `dotnet <app.dll>` launch runs: the first argument when it
 * is a `.dll`, resolved against the launch cwd (netcoredbg resolves it the
 * same way). Nothing when the host runs a command (`dotnet run`) or the
 * argument cannot be placed.
 */
function hostedAssembly(launchConfig: Record<string, unknown> | undefined): string | undefined {
  const first = Array.isArray(launchConfig?.args) ? launchConfig.args[0] : undefined;
  if (typeof first !== 'string' || !/\.dll$/i.test(first)) {
    return undefined;
  }
  if (path.isAbsolute(first)) {
    return first;
  }
  const cwd = launchConfig?.cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? path.resolve(cwd, first) : undefined;
}

export const DotnetAdapterPolicy = {
  name: 'dotnet',
  logpoints: { supported: false },
  supportsFunctionBreakpoints: true,
  supportsReverseStartDebugging: false,
  childSessionStrategy: 'none',
  buildChildStartArgs: () => {
    throw new Error('DotnetAdapterPolicy does not support child sessions');
  },
  isChildReadyEvent: (evt: DebugProtocol.Event): boolean => {
    return evt?.event === 'initialized';
  },
  /**
   * netcoredbg reads `stopAtEntry` and ignores `stopOnEntry` (issue #973,
   * measured on the dev proxy: `stopOnEntry: true` ran to completion,
   * `stopAtEntry: true` paused at Main's opening brace, reason `entry`).
   */
  entryStopLaunchKey: 'stopAtEntry',
  /**
   * netcoredbg answers a program it cannot start as a .NET assembly with a
   * bare HRESULT at configurationDone (issue #959), and refuses `stepOut` /
   * closing-brace `next` in an async iterator or async ValueTask method that
   * has awaited with `0x80004005` (issues #1179, #1207).
   */
  explainRequestFailure: (command: string, message: string, context: { program?: string }): string | undefined => {
    if ((command === 'stepOut' || command === 'next') && /0x80004005/i.test(message)) {
      return (
        'netcoredbg cannot step out of (or step over the closing brace of) an async iterator or async ValueTask method ' +
        'that has awaited (0x80004005); set a breakpoint in the consumer and continue_execution.'
      );
    }
    if (!/0x800700c1/i.test(message)) {
      return undefined;
    }
    return (
      `netcoredbg could not start ${context.program ?? 'the program'} as a .NET assembly ` +
      `(0x800700c1, ERROR_BAD_EXE_FORMAT); check that it is a managed assembly built by dotnet build for this runtime.`
    );
  },

  /**
   * netcoredbg enables `enableStepFiltering` by default on launch (matching
   * vsdbg / Visual Studio), skipping property accessors and operators on
   * `stepIn`; its attach handler ignores the key (issues #1184, #1281, #1328).
   */
  describeStepInFilter: ({ attachMode, launch }: StepInFilterContext): string | undefined => {
    if (attachMode) {
      return (
        'If the line invoked a property accessor or operator, netcoredbg steps over property accessors and operators ' +
        'on a .NET attach (enableStepFiltering cannot be turned off on attach).'
      );
    }
    const adapterConfig = launch?.adapterLaunchConfig;
    const merged = { ...(launch?.dapLaunchArgs ?? {}), ...(adapterConfig ?? {}) };
    if (merged.enableStepFiltering === false) {
      return undefined;
    }
    const configBag =
      adapterConfig !== undefined && Object.hasOwn(adapterConfig, 'enableStepFiltering')
        ? 'adapterLaunchConfig'
        : 'dapLaunchArgs';
    return (
      'If the line invoked a property accessor or operator, netcoredbg steps over property accessors and operators ' +
      `by default on a .NET launch; pass ${configBag}: { enableStepFiltering: false } to step into them.`
    );
  },

  /**
   * netcoredbg reports a function-breakpoint hit as plain reason
   * 'breakpoint' (issue #302). Relabel to 'function breakpoint' — matching
   * debugpy/delve, which send it natively — when the hit is attributable to
   * function breakpoints:
   * - Preferred: body.hitBreakpointIds all match known fn-bp ids.
   * - Fallback (netcoredbg omits hitBreakpointIds): when the session's only
   *   user breakpoints are function breakpoints, a 'breakpoint' stop can
   *   only be a fn-bp hit. Count-based, so it never touches hit ids.
   *   Caveat: a Debugger.Break() in user code during a fn-bp-only session
   *   would also be relabeled; acceptable, the stop position is honest.
   */
  normalizeStopReason: (
    reason: string,
    body: DebugProtocol.StoppedEvent['body'] | undefined,
    context: StopReasonContext
  ): string | undefined => {
    if (reason !== 'breakpoint') {
      return undefined;
    }
    const hitIds = body?.hitBreakpointIds;
    if (Array.isArray(hitIds) && hitIds.length > 0) {
      if (
        context.functionBreakpointIds &&
        hitIds.every((id) => context.functionBreakpointIds!.has(id))
      ) {
        return 'function breakpoint';
      }
      return undefined;
    }
    if (context.functionBreakpointCount > 0 && context.lineBreakpointCount === 0) {
      return 'function breakpoint';
    }
    return undefined;
  },

  /**
   * Extract local variables for .NET, filtering out compiler-generated variables
   */
  extractLocalVariables: (
    stackFrames: StackFrame[],
    scopes: Record<number, DebugProtocol.Scope[]>,
    variables: Record<number, Variable[]>,
    includeSpecial: boolean = false
  ): LocalVariableExtraction => {
    if (!stackFrames || stackFrames.length === 0) {
      return emptyLocalVariableExtraction();
    }

    const topFrame = stackFrames[0];
    const frameScopes = scopes[topFrame.id];

    if (!frameScopes || frameScopes.length === 0) {
      return emptyLocalVariableExtraction();
    }

    // netcoredbg uses "Locals" for local variables scope
    const localScope = frameScopes.find(scope =>
      scope.name === 'Locals' || scope.name === 'Local'
    );

    if (!localScope) {
      return emptyLocalVariableExtraction();
    }

    let localVars = variables[localScope.variablesReference] || [];

    if (!includeSpecial) {
      localVars = localVars.filter(v => {
        const name = v.name;

        // Filter out C# compiler-generated variables
        if (name.startsWith('<>')) {
          return false;
        }

        // Filter out compiler-generated closure variables
        if (name.startsWith('CS$<>')) {
          return false;
        }

        // Filter out VB.NET compiler-generated variables
        if (name.startsWith('$VB$')) {
          return false;
        }

        return true;
      });
    }

    return extractionFromScope(localScope, localVars);
  },

  /**
   * netcoredbg uses "Locals" for local variables scope.
   * extractLocalVariables also checks for 'Local' as a fallback.
   */
  getLocalScopeName: (): string[] => {
    return ['Locals'];
  },

  /**
   * Returns the DAP adapter configuration.
   * netcoredbg always uses 'coreclr' as adapter ID,
   * even for .NET Framework (Desktop CLR detection is internal).
   */
  getDapAdapterConfiguration: () => {
    return {
      type: 'coreclr'
    };
  },

  resolveExecutablePath: (providedPath?: string) => {
    if (providedPath) {
      return providedPath;
    }

    // Check environment variable for netcoredbg path
    if (process.env.NETCOREDBG_PATH) {
      return process.env.NETCOREDBG_PATH;
    }

    // Default: netcoredbg (will be resolved by adapter's findNetcoredbgExecutable)
    return 'netcoredbg';
  },

  getDebuggerConfiguration: () => {
    return {
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true
    };
  },

  /**
   * Validate that netcoredbg is available and functional.
   */
  validateExecutable: async (netcoredbgCmd: string): Promise<boolean> => {
    const { spawn } = await import('child_process');

    return new Promise((resolve) => {
      const child = spawn(resolveCommand(netcoredbgCmd), ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let hasOutput = false;
      child.stdout?.on('data', () => {
        hasOutput = true;
      });
      child.stderr?.on('data', () => {
        hasOutput = true;
      });

      child.on('error', () => resolve(false));
      child.on('exit', (code) => {
        resolve(code === 0 || hasOutput);
      });
    });
  },

  requiresCommandQueueing: (): boolean => false,

  shouldQueueCommand: (): CommandHandling => {
    return {
      shouldQueue: false,
      shouldDefer: false,
      reason: '.NET adapter does not queue commands'
    };
  },

  createInitialState: (): AdapterSpecificState => {
    return {
      initialized: false,
      configurationDone: false
    };
  },

  updateStateOnCommand: (command: string, _args: unknown, state: AdapterSpecificState): void => {
    if (command === 'configurationDone') {
      state.configurationDone = true;
    }
  },

  updateStateOnEvent: (event: string, _body: unknown, state: AdapterSpecificState): void => {
    if (event === 'initialized') {
      state.initialized = true;
    }
  },

  isInitialized: (state: AdapterSpecificState): boolean => {
    return state.initialized;
  },

  isConnected: (state: AdapterSpecificState): boolean => {
    return state.initialized;
  },

  matchesAdapter: (adapterCommand: { command: string; args: string[] }): boolean => {
    const commandStr = adapterCommand.command.toLowerCase();
    const argsStr = adapterCommand.args.join(' ').toLowerCase();

    return commandStr.includes('netcoredbg') ||
           argsStr.includes('netcoredbg') ||
           argsStr.includes('dotnet');
  },

  getInitializationBehavior: () => {
    return {
      // netcoredbg sends the `initialized` event immediately after the
      // `initialize` response — before any launch/attach request.
      // We must defer configurationDone handling and send launch first,
      // because netcoredbg requires launch before configurationDone.
      sendLaunchBeforeConfig: true,
      sendAttachBeforeInitialized: false,
      // netcoredbg filter IDs
      exceptionFilters: {
        uncaught: ['user-unhandled'],
        all: ['all']
      },
      // Launch sessions pause at unhandled exceptions by default (issue #244)
      defaultExceptionBreakMode: 'uncaught'
    };
  },

  getDapClientBehavior: (): DapClientBehavior => {
    return {
      handleReverseRequest: async (request: DebugProtocol.Request, context: DapClientContext): Promise<ReverseRequestResult> => {
        if (request.command === 'runInTerminal') {
          context.sendResponse(request, {});
          return { handled: true };
        }
        return { handled: false };
      },

      childRoutedCommands: undefined,
      mirrorBreakpointsToChild: false,
      pauseAfterChildAttach: false,
      normalizeAdapterId: undefined,
      childInitTimeout: 5000,
      suppressPostAttachConfigDone: false
    };
  },

  /**
   * netcoredbg does not suspend the target on attach — it reports attach
   * success while the debuggee keeps running. Without an explicit post-attach
   * pause the session claims PAUSED while the process is live: stackTrace
   * fails with 0x80131302 (process not synchronized) and pause_execution
   * short-circuits with "Already paused" (issue #353). Same contract as the
   * python/ruby/js policies.
   */
  getAttachBehavior: () => ({ pauseAfterAttach: true }),

  /**
   * A .NET source binds through the launched assembly's PDB (issue #950). The
   * adapter never builds user code, so every launch is a prebuilt one: the
   * DLL (or apphost `.exe`) the transform handed netcoredbg is the artefact,
   * and `dotnet build` writes it and its PDB together, so its mtime stands for
   * both. When the program is the `dotnet` host itself, the assembly is its
   * first argument — the host's own mtime says nothing about the user's build.
   * Unknown before a launch.
   */
  generatedFileCandidates: (info: GeneratedFileContext): GeneratedFileCandidate[] | undefined => {
    const program = info.program;
    if (program === undefined || program.length === 0 || !DOTNET_SOURCE_EXTENSIONS.has(path.extname(info.sourcePath).toLowerCase())) {
      return undefined;
    }
    const artefact = DOTNET_HOST.test(path.basename(program))
      ? hostedAssembly(info.launchConfig)
      : MANAGED_ASSEMBLY.test(program)
        ? program
        : undefined;
    return artefact === undefined ? undefined : [{ path: artefact, linkedBy: 'launch' }];
  },

  /**
   * Filter stack frames to remove .NET runtime/framework internal frames
   */
  filterStackFrames: (frames: StackFrame[], includeInternals: boolean): StackFrame[] => {
    if (includeInternals) {
      return frames;
    }

    return frames.filter(frame => {
      const filePath = frame.file || '';
      const frameName = frame.name || '';

      // Skip frames with no source file (framework internals)
      if (!filePath) {
        return false;
      }

      // Skip System.* and Microsoft.* runtime frames
      if (frameName.startsWith('System.') || frameName.startsWith('Microsoft.')) {
        return false;
      }

      return true;
    });
  },

  isInternalFrame: (frame: StackFrame): boolean => {
    const filePath = frame.file || '';
    const frameName = frame.name || '';
    return !filePath || frameName.startsWith('System.') || frameName.startsWith('Microsoft.');
  },

  /**
   * Get the configuration for spawning netcoredbg.
   *
   * netcoredbg's --server=PORT mode has a connection bug on all platforms
   * (originally discovered on Windows), so we use a TCP-to-stdio bridge. The adapter's buildAdapterCommand()
   * returns the bridge command, which is passed here via payload.adapterCommand.
   */
  getAdapterSpawnConfig: (payload) => {
    if (payload.adapterCommand) {
      return {
        mode: 'spawn',
        command: payload.adapterCommand.command,
        args: payload.adapterCommand.args,
        host: payload.adapterHost,
        port: payload.adapterPort,
        logDir: payload.logDir,
        env: payload.adapterCommand.env
      };
    }

    // Fallback: try direct netcoredbg (may not work on Windows due to server mode bug)
    const netcoredbgPath = payload.executablePath || 'netcoredbg';

    return {
      mode: 'spawn',
      command: netcoredbgPath,
      args: [
        '--interpreter=vscode',
        `--server=${payload.adapterPort}`
      ],
      host: payload.adapterHost,
      port: payload.adapterPort,
      logDir: payload.logDir
    };
  }
} satisfies AdapterPolicy;
