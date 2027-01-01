/**
 * GoAdapterPolicy - policy for Go Debug Adapter (Delve/dlv)
 *
 * Encodes Delve-specific behaviors and variable handling logic.
 * Delve operates in DAP mode via `dlv dap --listen=127.0.0.1:<port>`
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import type { AdapterPolicy, AdapterSpecificState, CommandHandling, GeneratedFileCandidate, GeneratedFileContext, LocalVariableExtraction } from './adapter-policy.js';
import { emptyLocalVariableExtraction, extractionFromScope } from './adapter-policy.js';
import type { StackFrame, Variable } from '../models/index.js';
import type { DapClientBehavior, DapClientContext, ReverseRequestResult } from './dap-client-behavior.js';
import { resolveCommand } from '../utils/tool-lookup.js';

export const GoAdapterPolicy = {
  name: 'go',
  // Delve's own session lines (`Type 'dlv help'…`, `Process N has exited with
  // status S`, `Detaching`) arrive as `console` and are excluded from `outputTail`
  // by the default rule. In `debug` and `test` mode Delve also emits
  // `Building <pkg>` on `stdout` before starting the binary, with no debugger-only
  // marker to tell it apart from a Go program's own stdout; `programOutput` is
  // deliberately omitted so a real program line is never dropped (issue #1277).
  // Delve runs the program undebugged under noDebug (verified live: the
  // breakpoint never fired, the process exited 0) and, correctly, sends no
  // `initialized`: the worker does not wait for one (issue #746). It runs the
  // program through Go's exec.LookPath, so on Windows the binary needs its
  // .exe extension under the flag.
  honoursNoDebug: true,
  /**
   * Delve's non-threads (issue #1643), from Delve v1.27.2
   * `service/dap/server.go` (the same literals in v1.26.2):
   * - `{-1, "Current"}` answers every `threads` request while the program
   *   runs (`:767-781`, `IsRunning() || isRunningCmd()`), "so the client can
   *   still send pause requests" — seen live on Linux;
   * - `{1, "Dummy"}` answers one when goroutines cannot be listed
   *   (`onThreadsRequest`, `:2169-2210`): listing them failed (the process
   *   exited, or an `Unable to retrieve goroutines` stderr line is sent), the
   *   debugger is not set up, or the filters left none.
   * A real goroutine's name is always `[Go <id>] …` or `… Unreadable goroutine: …`
   * (`:2287-2293`), so neither name can be a goroutine's.
   */
  threadPlaceholders: [
    { id: -1, name: 'Current', means: 'running' },
    { id: 1, name: 'Dummy', means: 'unavailable' }
  ],
  logpoints: {
    supported: true,
    grammar: 'delve',
    category: 'stdout',
    honoursCondition: true,
    hold: 'engine',
  },
  supportsFunctionBreakpoints: true,
  /**
   * Delve resolves function breakpoints against package-qualified runtime
   * names; a bare identifier is accepted but never binds (issue #308) — the
   * program simply runs to completion with no pause and no error.
   */
  functionBreakpointNameHint: (name: string): string | undefined => {
    if (!name.includes('.')) {
      return `Go function breakpoints use package-qualified names — for func ${name} in package main use 'main.${name}'. A bare identifier like '${name}' will never bind`;
    }
    return undefined;
  },
  /**
   * A bare 'main' can only mean main.main (the language requires func main
   * to live in package main), and Delve will never bind the bare form — so
   * rewrite it instead of accepting a permanently-dead breakpoint (issue
   * #467). Other bare names keep the advisory hint only: their package is
   * not knowable here.
   */
  normalizeFunctionBreakpointName: (name: string) => {
    if (name === 'main') {
      return {
        name: 'main.main',
        note: "Auto-qualified function breakpoint 'main' to 'main.main' — Go resolves function breakpoints against package-qualified runtime names, and a bare 'main' never binds"
      };
    }
    return undefined;
  },
  supportsReverseStartDebugging: false,
  childSessionStrategy: 'none',
  buildChildStartArgs: () => {
    throw new Error('GoAdapterPolicy does not support child sessions');
  },
  isChildReadyEvent: (evt: DebugProtocol.Event): boolean => {
    return evt?.event === 'initialized';
  },
  
  /**
   * Extract local variables for Go, filtering out special variables by default
   */
  extractLocalVariables: (
    stackFrames: StackFrame[],
    scopes: Record<number, DebugProtocol.Scope[]>,
    variables: Record<number, Variable[]>,
    includeSpecial: boolean = false
  ): LocalVariableExtraction => {
    // Get the top frame
    if (!stackFrames || stackFrames.length === 0) {
      return emptyLocalVariableExtraction();
    }
    
    const topFrame = stackFrames[0];
    const frameScopes = scopes[topFrame.id];
    
    if (!frameScopes || frameScopes.length === 0) {
      return emptyLocalVariableExtraction();
    }
    
    // Find the "Locals" scope. Delve uses "Locals", but appends a warning
    // suffix for optimized frames — e.g. "Locals (warning: optimized
    // function)" — so match on the leading word, not exact equality.
    const localScope = frameScopes.find(scope => /^Locals?\b/.test(scope.name.trim()));
    
    if (!localScope) {
      return emptyLocalVariableExtraction();
    }
    
    // Get the variables for this scope
    let localVars = variables[localScope.variablesReference] || [];
    
    // Filter out special variables unless requested
    if (!includeSpecial) {
      localVars = localVars.filter(v => {
        const name = v.name;
        
        // Skip Go internal variables (those starting with underscore, except bare `_`)
        // Delve shows these explicitly when needed
        if (name.startsWith('_') && name !== '_') {
          return false;
        }
        
        // Skip function closure variables unless explicitly requested
        // (Delve presents these in a separate scope typically)
        
        return true;
      });
    }
    
    return extractionFromScope(localScope, localVars);
  },
  
  /**
   * Go/Delve uses "Locals" for local variables scope, also has "Arguments"
   */
  getLocalScopeName: (): string[] => {
    return ['Locals', 'Arguments'];
  },
  
  getDapAdapterConfiguration: () => {
    return {
      type: 'dlv-dap'  // Delve DAP adapter type
    };
  },
  
  resolveExecutablePath: (providedPath?: string) => {
    // Go/Delve executable path resolution
    // Priority: provided path > DLV_PATH env > default dlv command
    if (providedPath) {
      return providedPath;
    }

    // Check environment variable for Delve path
    if (process.env.DLV_PATH) {
      return process.env.DLV_PATH;
    }

    // Default: 'dlv' on all platforms (installed via go install)
    return 'dlv';
  },
  
  getDebuggerConfiguration: () => {
    return {
      // Go debugger configuration
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true  // Delve supports variable type information
    };
  },

  /**
   * Validate that the dlv executable is available and functional.
   */
  validateExecutable: async (dlvCmd: string): Promise<boolean> => {
    // Import spawn dynamically to avoid issues in browser environments
    const { spawn } = await import('child_process');
    
    return new Promise((resolve) => {
      const child = spawn(resolveCommand(dlvCmd), ['version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let hasOutput = false;
      child.stdout?.on('data', () => {
        hasOutput = true;
      });

      child.on('error', () => resolve(false));
      child.on('exit', (code) => {
        // dlv version should exit with 0 and produce output
        resolve(code === 0 && hasOutput);
      });
    });
  },

  /**
   * Go adapter doesn't require command queueing
   */
  requiresCommandQueueing: (): boolean => false,

  /**
   * Go doesn't need to queue commands
   */
  shouldQueueCommand: (): CommandHandling => {
    // Go adapter processes commands immediately
    return {
      shouldQueue: false,
      shouldDefer: false,
      reason: 'Go adapter does not queue commands'
    };
  },

  /**
   * Create initial state for Go adapter
   */
  createInitialState: (): AdapterSpecificState => {
    return {
      initialized: false,
      configurationDone: false
    };
  },

  /**
   * Update state when a command is sent
   */
  updateStateOnCommand: (command: string, _args: unknown, state: AdapterSpecificState): void => {
    if (command === 'configurationDone') {
      state.configurationDone = true;
    }
  },

  /**
   * Update state when an event is received
   */
  updateStateOnEvent: (event: string, _body: unknown, state: AdapterSpecificState): void => {
    if (event === 'initialized') {
      state.initialized = true;
    }
  },

  /**
   * Check if Go adapter is initialized
   */
  isInitialized: (state: AdapterSpecificState): boolean => {
    return state.initialized;
  },

  /**
   * Check if Go adapter is connected
   */
  isConnected: (state: AdapterSpecificState): boolean => {
    // Go adapter is connected once initialized
    return state.initialized;
  },

  /**
   * Check if this policy applies to the given adapter command
   */
  matchesAdapter: (adapterCommand: { command: string; args: string[] }): boolean => {
    // Check for dlv in command or arguments
    const commandStr = adapterCommand.command.toLowerCase();
    const argsStr = adapterCommand.args.join(' ').toLowerCase();
    
    return commandStr.includes('dlv') ||
           argsStr.includes('dlv dap') ||
           argsStr.includes('delve');
  },

  /**
   * Go adapter initialization behavior.
   * 
   * Note: Delve has a quirk where it returns "unknown goroutine 1" when
   * stack traces are requested immediately after stopping on entry.
   * This is handled by defaulting stopOnEntry to false in session-manager-operations.ts.
   */
  getInitializationBehavior: () => {
    return {
      // Go/Delve doesn't need deferred configDone
      deferConfigDone: false,
      // Delve returns "unknown goroutine" when stack traces are requested
      // immediately after stopping on entry. Default to false so the program
      // runs until the first breakpoint instead.
      defaultStopOnEntry: false,
      // Delve may send 'initialized' immediately after 'initialize' or after 'launch'.
      // The proxy uses two-phase handling: brief wait before launch, fallback after launch.
      sendLaunchBeforeConfig: true,
      // Delve has no caught/uncaught distinction; both modes arm the same
      // filters. IDs are Delve's real ones ('unrecovered-panic',
      // 'runtime-fatal-throw', dlv 1.26) — the shorthand 'panic'/'fatal'
      // shipped in #220 was silently accepted-and-ignored by Delve, caught
      // live by the #243 capability drift warning during #244 validation.
      exceptionFilters: {
        uncaught: ['unrecovered-panic', 'runtime-fatal-throw'],
        all: ['unrecovered-panic', 'runtime-fatal-throw']
      },
      // Launch sessions pause at panics by default (issue #244)
      defaultExceptionBreakMode: 'uncaught',
    };
  },

  /**
   * Go DAP client behaviors - minimal since Go doesn't use child sessions
   */
  getDapClientBehavior: (): DapClientBehavior => {
    return {
      // Go doesn't handle reverse requests
      handleReverseRequest: async (request: DebugProtocol.Request, context: DapClientContext): Promise<ReverseRequestResult> => {
        // Just acknowledge any reverse requests (shouldn't receive any)
        if (request.command === 'runInTerminal') {
          context.sendResponse(request, {});
          return { handled: true };
        }
        return { handled: false };
      },
      
      // No child session routing needed
      childRoutedCommands: undefined,
      
      // Go-specific behaviors
      mirrorBreakpointsToChild: false,
      pauseAfterChildAttach: false,
      
      // No adapter ID normalization needed
      normalizeAdapterId: undefined,
      
      // Standard timeouts
      childInitTimeout: 5000,
      suppressPostAttachConfigDone: false
    };
  },

  /**
   * Filter stack frames to remove internal/runtime frames
   */
  filterStackFrames: (frames: StackFrame[], includeInternals: boolean): StackFrame[] => {
    if (includeInternals) {
      return frames;
    }
    
    return frames.filter(frame => {
      // Filter out Go runtime frames
      const filePath = frame.file || '';
      
      // Skip runtime package frames
      if (filePath.includes('/runtime/')) {
        return false;
      }
      
      // Skip internal testing framework frames
      if (filePath.includes('/testing/')) {
        return false;
      }
      
      return true;
    });
  },

  /**
   * Check if a frame is internal (runtime/testing)
   */
  isInternalFrame: (frame: StackFrame): boolean => {
    const filePath = frame.file || '';
    return filePath.includes('/runtime/') || filePath.includes('/testing/');
  },

  /**
   * Delve before 1.27 never sends a DAP `exited` event; the status is one
   * console line, proc.ErrProcessExited.Error() — "Process %d has exited with
   * status %d" — logged before `terminated` under noDebug and, in debug mode,
   * only from stopDebugSession in reply to `disconnect` (issue #753). Console
   * category only: a debuggee printing the same words to stdout is not Delve
   * speaking. Go's ExitCode() is -1 for a signal-killed process — not a code.
   *
   * Delve 1.27+ sends `exited` itself (go-delve/delve#4371) and the worker
   * then never consults this. It stays as the fallback for older Delve, which
   * is all a Go older than 1.25 can run (Delve 1.27 supports Go 1.25+); drop
   * it, and exitStatusReportedOnDisconnect, once the supported Go floor is
   * 1.25 or later.
   */
  debuggeeExitCodeFromOutput: (category: string, text: string): number | undefined => {
    if (category !== 'console') {
      return undefined;
    }
    const match = /^Process \d+ has exited with status (-?\d+)$/.exec(text.trim());
    if (!match) {
      return undefined;
    }
    const status = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(status) && status >= 0 ? status : undefined;
  },

  /** In debug mode Delve before 1.27 prints the status line only in reply to `disconnect` (issue #753). */
  exitStatusReportedOnDisconnect: true,

  /**
   * A `.go` binds through the launched binary's DWARF only in `exec` mode
   * (issue #950), where Delve runs a prebuilt binary as given. In `debug` and
   * `test` mode Delve compiles the package for each launch, so nothing can be
   * stale there; before a launch no mode is known.
   */
  generatedFileCandidates: (info: GeneratedFileContext): GeneratedFileCandidate[] | undefined => {
    const program = info.program;
    if (
      program === undefined ||
      program.length === 0 ||
      info.launchConfig?.mode !== 'exec' ||
      path.extname(info.sourcePath).toLowerCase() !== '.go'
    ) {
      return undefined;
    }
    return [{ path: program, linkedBy: 'launch' }];
  },

  /**
   * Get the configuration for spawning the Go debug adapter (dlv)
   */
  getAdapterSpawnConfig: (payload) => {
    // If a custom adapter command was provided, use it directly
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

    // Otherwise, build the dlv dap command
    const dlvPath = payload.executablePath || 'dlv';
    
    return {
      mode: 'spawn',
      command: dlvPath,
      args: [
        'dap',
        '--listen', `${payload.adapterHost}:${payload.adapterPort}`,
        '--log',
        '--log-output', 'dap',
        '--log-dest', payload.logDir
      ],
      host: payload.adapterHost,
      port: payload.adapterPort,
      logDir: payload.logDir
    };
  }
} satisfies AdapterPolicy;
