import type { DebugProtocol } from '@vscode/debugprotocol';
import type { AdapterPolicy, AdapterSpecificState, CommandHandling, LocalVariableExtraction, UnboundBreakpointContext } from './adapter-policy.js';
import { emptyLocalVariableExtraction, extractionFromScope } from './adapter-policy.js';
import type { StackFrame, Variable } from '../models/index.js';
import type { DapClientBehavior, DapClientContext, ReverseRequestResult } from './dap-client-behavior.js';
import { resolveCommand } from '../utils/tool-lookup.js';

const RDBG_UNAVAILABLE_PATH_HINT =
  "Hint: attach sessions send breakpoint paths to the remote debugger verbatim; the path must be valid on the debug target's filesystem. Use target-side paths, or pass localfsMap in the attach config to map local paths to remote ones.";

export const RubyAdapterPolicy = {
  name: 'ruby',
  // Topology guidance for a Ruby attach session whose breakpoint request rdbg
  // rejects with "<path> is not available" on the target's filesystem
  // (issues #357, #1320).
  describeUnboundBreakpoint: ({ outcome, message, attachMode }: UnboundBreakpointContext): string | undefined =>
    attachMode && outcome === 'syncFailed' && /is not available/.test(message)
      ? RDBG_UNAVAILABLE_PATH_HINT
      : undefined,
  // rdbg does not advertise supportsLogPoints and its setBreakpoints ignores
  // logMessage, silently downgrading a logpoint into a pausing breakpoint —
  // the inverse of what a logpoint promises. Reject up front (issue #469).
  logpoints: { supported: false },
  // rdbg's initialize response advertises supportsFunctionBreakpoints, but the
  // gem's DAP handler is an acknowledge-and-ignore stub (debug 1.11.0
  // server_dap.rb: `when 'setFunctionBreakpoints' then send_response req`) —
  // the request succeeds on the wire and nothing ever binds. Pin false so the
  // gate rejects up front instead of accept -> warn -> never bind; an explicit
  // policy verdict deliberately outranks the (lying) live capabilities (#636).
  supportsFunctionBreakpoints: false,
  supportsReverseStartDebugging: false,
  childSessionStrategy: 'none',
  buildChildStartArgs: () => {
    throw new Error('RubyAdapterPolicy does not support child sessions');
  },
  isChildReadyEvent: (evt: DebugProtocol.Event): boolean => {
    return evt?.event === 'initialized';
  },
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

    // rdbg reports the scope as "Local variables"; prefer the DAP
    // presentationHint so a future rename doesn't break us.
    const localScope = frameScopes.find((scope) =>
      scope.presentationHint === 'locals' || scope.name === 'Local variables'
    );

    if (!localScope) {
      return emptyLocalVariableExtraction();
    }

    const localVariables = variables[localScope.variablesReference] || [];
    // rdbg injects %self (the receiver, rdbg's `this`) into every frame,
    // including native [C] frames. Hide it by default so a %self-only frame
    // counts as empty and the core walk-down can reach the real Ruby frame
    // below it (issue #549). Only %self: rdbg's other %-pseudo-variables —
    // %return after a step-out, %raised at an exception stop — carry the
    // value the user paused to see and must stay visible.
    return extractionFromScope(
      localScope,
      includeSpecial
        ? localVariables
        : localVariables.filter(variable => variable.name !== '%self')
    );
  },
  getLocalScopeName: (): string[] => {
    return ['Local variables'];
  },
  getDapAdapterConfiguration: () => {
    return {
      type: 'rdbg'
    };
  },
  resolveExecutablePath: (providedPath?: string) => {
    if (providedPath) {
      return providedPath;
    }

    return process.env.RUBY_PATH || process.env.RUBY_EXECUTABLE || 'ruby';
  },
  getDebuggerConfiguration: () => {
    return {
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true
    };
  },
  // rdbg reports its stop-at-load as `stopped reason: 'pause'` on
  // configurationDone when the launch went out as `attach { nonstop: false }`
  // (issue #798). That is the entry stop, and only that: the first stop of a
  // LAUNCH that asked for one, with no pause intent pending. Every other
  // rdbg pause stays a pause — the user's pause_execution and the post-attach
  // pause (both register an intent first), a real attach's load-time pause
  // (an attach, not a launch), and a signal delivered to the target
  // (rdbg's suspend_trap): relabelling one of those 'entry' would hand it
  // to the stopOnEntry:false auto-continue.
  normalizeStopReason: (reason, _body, context) =>
    reason === 'pause' &&
    !context.pausePending &&
    context.sessionMode === 'launch' &&
    context.firstStop === true &&
    context.stopOnEntry === true
      ? 'entry'
      : undefined,
  validateExecutable: async (rubyCmd: string): Promise<boolean> => {
    const { spawn } = await import('child_process');

    return new Promise((resolve) => {
      const child = spawn(resolveCommand(rubyCmd), ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });

      let hasOutput = false;
      child.stdout?.on('data', () => {
        hasOutput = true;
      });
      child.stderr?.on('data', () => {
        hasOutput = true;
      });

      child.on('error', () => resolve(false));
      child.on('exit', (code) => resolve(code === 0 && hasOutput));
    });
  },
  requiresCommandQueueing: (): boolean => false,
  shouldQueueCommand: (): CommandHandling => {
    return {
      shouldQueue: false,
      shouldDefer: false,
      reason: 'Ruby adapter does not queue commands'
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

    return commandStr.includes('rdbg') || argsStr.includes('rdbg');
  },
  getInitializationBehavior: () => {
    return {
      sendLaunchBeforeConfig: true,
      // rdbg's DAP `launch` handler goes nonstop unconditionally
      // (server_dap.rb: `when 'launch' … @nonstop = true`) and only `attach`
      // reads `nonstop`, so a `launch` request can never stop at entry. The
      // rdbg process is ours, spawned suspended at load, so a launch that
      // asks for the entry stop goes out as `attach { nonstop: false }`
      // (issue #798). One that does not keeps the `launch` verb — byte for
      // byte what shipped before, and safe on debug gems older than 1.7.0,
      // whose attach handler ignores `nonstop` and would hold the pause.
      launchRequestCommand: ({ stopOnEntry }) => (stopOnEntry ? 'attach' : 'launch'),
      // rdbg can process 'initialize' (proving it with the 'initialized' event)
      // yet never send the response — its DAP send silently skips writing when
      // the socket slot is momentarily unset (issue #492). Don't let the missing
      // response park the launch until the 30s deadline.
      initializeResponseOptional: true,
      // rdbg only offers 'any' (break on every raise) — no uncaught-only filter
      exceptionFilters: {
        uncaught: [],
        all: ['any']
      }
    };
  },
  // rdbg rejects the DAP-default 'variables' evaluate context
  // ("unknown context: variables"); it accepts 'repl' and 'watch'.
  // 'repl' also permits state-modifying expressions, which is the
  // documented behavior of the evaluate_expression tool.
  getEvaluateContext: (): string => 'repl',
  // rdbg only suspends on attach when the target was started suspended
  // (stop-at-load). Re-attaching to a running target leaves it running, so
  // an explicit pause is required for stopOnEntry to hold.
  getAttachBehavior: () => ({ pauseAfterAttach: true }),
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
  filterStackFrames: (frames: StackFrame[], includeInternals: boolean): StackFrame[] => {
    if (includeInternals) {
      return frames;
    }

    return frames.filter((frame) => {
      const filePath = frame.file || '';
      return !filePath.startsWith('<internal:') && !filePath.includes('/gems/');
    });
  },
  isInternalFrame: (frame: StackFrame): boolean => {
    const filePath = frame.file || '';
    return filePath.startsWith('<internal:') || filePath.includes('/gems/');
  },
  getAdapterSpawnConfig: (payload) => {
    const launchConfig = (payload.launchConfig ?? {}) as Record<string, unknown>;

    // Attach: rdbg is already listening as a DAP server (started with --open),
    // so there is no adapter process to spawn — connect directly.
    if (launchConfig.request === 'attach') {
      const host = typeof launchConfig.host === 'string' && launchConfig.host.length > 0
        ? launchConfig.host
        : '127.0.0.1';
      const port = launchConfig.port;

      if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(
          `Ruby attach requires a valid TCP port for the listening rdbg server (got: ${String(port)}). ` +
          `Start the target with: rdbg --open --port <port> <script.rb>`
        );
      }

      return {
        mode: 'connect',
        host,
        port,
        logDir: payload.logDir,
        // For the answer of an attach that reached something else (issue #1139).
        listener: `an rdbg debug server (rdbg --open --port ${port} …)`
      };
    }

    // Launch: the adapter always provides the rdbg command via buildAdapterCommand.
    if (!payload.adapterCommand) {
      throw new Error('RubyAdapterPolicy requires an adapter command for launch (none provided)');
    }

    return {
      mode: 'spawn',
      command: payload.adapterCommand.command,
      args: payload.adapterCommand.args,
      host: payload.adapterHost,
      port: payload.adapterPort,
      logDir: payload.logDir,
      env: payload.adapterCommand.env,
      // The debuggee inherits this process's working directory (rdbg -c),
      // so the user's launch cwd must be applied at spawn (issue #320).
      cwd: payload.adapterCommand.cwd,
      // rdbg -c runs the debuggee as a child of the adapter process with
      // inherited stdio while DAP travels over TCP — the program's output
      // only ever appears on the adapter's pipes (issue #222). rdbg's own
      // stderr banners ("DEBUGGER: wait for debugger connection...") are
      // excluded from forwarding but still logged.
      forwardStdio: { excludeStderrLinePattern: /^DEBUGGER: / },
      // For the same reason the adapter process's exit status is the
      // debuggee's, and rdbg never sends a DAP exited event — let the
      // worker synthesize one (issue #258).
      adapterExitCodeIsDebuggeeExitCode: true
    };
  }
} satisfies AdapterPolicy;
