/**
 * PythonAdapterPolicy - policy for Python Debug Adapter (debugpy)
 *
 * Encodes debugpy specific behaviors and variable handling logic.
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { AdapterPolicy, AdapterSpecificState, CommandHandling, LocalVariableExtraction, LogMessageChecker, LogMessageVerdict, StepInFilterContext, UnboundBreakpointContext } from './adapter-policy.js';
import { emptyLocalVariableExtraction, extractionFromScope } from './adapter-policy.js';
import { checkPythonLogMessage } from './python-logpoint-check.js';
import type { StackFrame, Variable } from '../models/index.js';
import type { DapClientBehavior, DapClientContext, ReverseRequestResult } from './dap-client-behavior.js';
import type { ChildAdoptionContract, ChildReport } from './child-adoption.js';
import { resolveCommand } from '../utils/tool-lookup.js';

/**
 * A debugpy child report (issue #1081): a `startDebugging` whose configuration
 * names the child's pid. The configuration is the parent's launch arguments
 * plus `name: "Subprocess <pid>"`, `subProcessId` and `connect` (the adapter's
 * own port); `program` and `cwd` still name the parent's program
 * (docs/python/spike-notes-subprocess.md).
 */
function readDebugpyChildReport(request: DebugProtocol.Request): ChildReport | undefined {
  if (request.command !== 'startDebugging') {
    return undefined;
  }
  const args = (request.arguments ?? {}) as { request?: unknown; configuration?: unknown };
  const configuration = args.configuration;
  if (args.request !== 'attach' || typeof configuration !== 'object' || configuration === null) {
    return undefined;
  }
  const { subProcessId, name } = configuration as { subProcessId?: unknown; name?: unknown };
  if (typeof subProcessId !== 'number') {
    return undefined;
  }
  return {
    targetId: String(subProcessId),
    name: typeof name === 'string' && name.length > 0 ? name : `Subprocess ${subProcessId}`,
    configuration: configuration as Record<string, unknown>
  };
}

/** debugpy's pins for the session tree (docs/architecture/session-tree.md, the adapter survey). */
const pythonChildAdoption: ChildAdoptionContract = {
  // The request form carries the release lever; the event form (`debugpyAttach`) has none.
  advertiseStartDebugging: true,
  // Rejecting the request makes the adapter unblock the child itself (measured, 100 ms).
  releaseLever: 'reject-request',
  // With `redirectOutput` the child's stdout/stderr also arrive on its own connection.
  childOutput: 'own-connection',
  // `disconnect { terminateDebuggee: true }` on the child ends it (exit 0 reported to the parent).
  closeChild: 'terminate',
  readChildReport: readDebugpyChildReport,
  buildChildAttachArguments: (report: ChildReport): Record<string, unknown> => ({
    ...report.configuration,
    redirectOutput: true
  })
};

/**
 * What pydevd appends to the exception name at a user-unhandled stop
 * (`pydevd_comm.py`): the class ends where this begins (issue #985).
 */
const PYDEVD_PAUSED_AT_NOTE = '(note: full exception trace is shown but execution is paused at:';

/**
 * What pydevd appends to the NAME of the frame execution is paused in at a
 * user-unhandled exception stop (`pydevd_comm.py`), with the traceback's
 * frames, the ones the exception has already left, listed above it (issue
 * #1143). Measured on debugpy 1.8 across five pytest shapes: the marked frame
 * is always the first live one.
 */
const PYDEVD_CURRENT_FRAME_MARK = ' (Current frame)';

/**
 * The same marker in the exception's traceback text (issue #1296).
 * `build_exception_info_response` (`pydevd_comm.py`, debugpy 1.8.20) builds
 * that text one block per exception of the chain: the frames, rendered by
 * `traceback.StackSummary.format()` (`traceback.format_list` before Python
 * 3.11), then `"%s: %s\n" % (stype, exc_desc)` (the class's qualname
 * untrimmed and the description verbatim, any number of lines), then the
 * block's `exc_context_msg`; the blocks are joined cause first. The marker is
 * in the `FrameSummary` name, so it ends a frame header.
 *
 * A block's frame section is CPython's closed grammar for a formatted stack,
 * read in `traceback.py` of CPython 3.13.12 (`StackSummary.format`,
 * `format_frame_summary`), as pydevd calls it (no locals, no colour):
 *   - a frame header, `  File "<path>", line <n>, in <name>`, the one form
 *     whose trailing marker is taken off;
 *   - under a header, lines indented by four spaces: the source line, the
 *     caret/anchor lines (`~` and `^`, Python 3.11 and later) and, in the
 *     3.13.12 source read, a multi-line statement's further lines and its
 *     `...<n lines>...`;
 *   - after a header, the repetition summary,
 *     `  [Previous line repeated <n> more time(s)]`.
 * The section ends at the first line that is none of these: the exception's
 * own text, and everything after it is kept as written until one of pydevd's
 * two chain sentences (`_cause_message`, `_context_message` in
 * `pydevd_frame_utils.py`), alone on a line between two empty lines, starts
 * the next block's frames.
 *
 * Plain text has limits the grammar cannot remove: the program's own text
 * that looks like a frame header, a source line or a chain boundary (a
 * message that reproduces a whole boundary and then a marked header, a class
 * named with four leading spaces or like a header) cannot be told from the
 * real thing, and a marked header quoted there loses the marker. A header
 * split over lines by a newline in its file or function name is not a header
 * of the grammar: the section ends at the first physical line that is not a
 * traceback line, and the rest of that block keeps its marks, because reading
 * on would mean guessing where the header ends, which a message could
 * imitate. The split header's own first line can itself look like a complete
 * header (a name such as `helper (Current frame)\npart`, or a file name
 * holding `", line 1, in x (Current frame)`): it is read as one, and loses
 * that suffix.
 *
 * The text comes from the debugged program (paths, names, messages), so the
 * read is linear in its length: each line is tested with `startsWith` /
 * `endsWith` first, and only then against a pattern with no unbounded
 * wildcard.
 */
const PYDEVD_FRAME_LINE_START = '  File "';
const PYDEVD_FRAME_LINE_SHAPE = /", line \d+, in /;
const PYDEVD_FRAME_BODY_INDENT = '    ';
const PYDEVD_REPEAT_LINE = /^ {2}\[Previous line repeated \d+ more times?\]$/;
const PYDEVD_CHAIN_SENTENCES: ReadonlySet<string> = new Set([
  'The above exception was the direct cause of the following exception:',
  'During handling of the above exception, another exception occurred:'
]);

function withoutCurrentFrameMarks(text: string): string {
  const lines = text.split('\n');
  // Keep a `\r\n` ending as it was: the marker sits before the `\r`.
  const bodyOf = (line: string | undefined): string | undefined =>
    line !== undefined && line.endsWith('\r') ? line.slice(0, -1) : line;
  let changed = false;
  let inFrames = true;
  let underHeader = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const body = bodyOf(line) as string;
    if (!inFrames) {
      if (PYDEVD_CHAIN_SENTENCES.has(body) && bodyOf(lines[i - 1]) === '' && bodyOf(lines[i + 1]) === '') {
        inFrames = true;
        underHeader = false;
        i++; // the empty line after the sentence; the next block's frames follow it
      }
      continue;
    }
    if (body.startsWith(PYDEVD_FRAME_LINE_START) && PYDEVD_FRAME_LINE_SHAPE.test(body)) {
      underHeader = true;
      if (body.endsWith(PYDEVD_CURRENT_FRAME_MARK)) {
        lines[i] = body.slice(0, -PYDEVD_CURRENT_FRAME_MARK.length) + line.slice(body.length);
        changed = true;
      }
      continue;
    }
    if (underHeader && (body.startsWith(PYDEVD_FRAME_BODY_INDENT) || PYDEVD_REPEAT_LINE.test(body))) {
      continue;
    }
    // Not the grammar: the exception's own text, kept as written until a chain sentence.
    inFrames = false;
  }
  return changed ? lines.join('\n') : text;
}

/** debugpy's unverified-breakpoint sentence when `pydevd_file_utils.exists` finds no file on the target (issue #1320). */
const DEBUGPY_MISSING_FILE_MESSAGE = 'Breakpoint in file that does not exist.';

const PYTHON_ATTACH_UNBOUND_FILE_HINT =
  "debugpy looked for this path, after any adapterConfig.pathMappings, on the target's file system. " +
  'If the target runs in a container or on another machine, attach with a pathMappings entry whose ' +
  'localRoot contains this file and whose remoteRoot is the same directory on the target, or set the ' +
  "breakpoint by the target's own path when no pathMappings entry rewrites it.";

export const PythonAdapterPolicy = {
  name: 'python',
  describeUnboundBreakpoint: ({ outcome, message, attachMode }: UnboundBreakpointContext): string | undefined =>
    attachMode && outcome === 'unverified' && message === DEBUGPY_MISSING_FILE_MESSAGE
      ? PYTHON_ATTACH_UNBOUND_FILE_HINT
      : undefined,
  // Python prints `Traceback (most recent call last):` and debugpy/runpy launcher
  // frames first and the user's innermost frame + `<Exception>: <message>` last
  // (issue #1277), so the plain last 8 lines carry both the user frame and the cause.
  programOutput: {
    causeLast: true,
  },
  // A frame's name is the function's name (issue #1143). pydevd's marker
  // comes off, and what it said becomes data: the frames above the marked
  // one have been left by the exception (`unwound: true`), so the first
  // frame without the flag is the live one, as on every other stop.
  normalizeStackFrames: (frames: StackFrame[]): StackFrame[] => {
    // A frame with no name carries no marker; the hook reads what is there.
    const live = frames.findIndex((frame) => typeof frame.name === 'string' && frame.name.endsWith(PYDEVD_CURRENT_FRAME_MARK));
    if (live === -1) {
      return frames;
    }
    return frames.map((frame, index) => {
      if (index < live) {
        return { ...frame, unwound: true as const };
      }
      return index === live ? { ...frame, name: frame.name.slice(0, -PYDEVD_CURRENT_FRAME_MARK.length) } : frame;
    });
  },
  // debugpy runs the program undebugged under noDebug (verified live) and,
  // correctly, sends no `initialized`: the worker does not wait for one (#746).
  honoursNoDebug: true,
  logpoints: {
    supported: true,
    grammar: 'debugpy',
    category: 'stdout',
    honoursCondition: true,
    hold: 'none',
    // debugpy evaluates each `{...}` group of a logMessage as a plain Python
    // expression at every hit, so an f-string-style field (`{x!r}`) or a
    // literal `%` in the text can log an error at every hit (issues #1334,
    // #1349). The program's own interpreter checks the message; nothing is
    // refused, a message that runs goes as written, and before any run there
    // is no verdict: the launch checks it.
    validate: (logMessage: string, _condition?: string, checker?: LogMessageChecker): Promise<LogMessageVerdict> | undefined =>
      checker ? checkPythonLogMessage(logMessage, checker) : undefined,
  },
  supportsFunctionBreakpoints: true,
  supportsReverseStartDebugging: false,
  // debugpy runs exactly one of these (`debugpy/adapter/clients.py`: '"program",
  // "module", and "code" are mutually exclusive'), so a `module` launch
  // (`python -m pytest`) must go out without the `program` the connection
  // manager would otherwise fill from scriptPath (issue #985).
  launchTargetKeys: ['program', 'module', 'code'],
  // The js-shaped single-target adoption stays off; debugpy's children are
  // tree children (issue #1081), handled through `childAdoption`.
  childSessionStrategy: 'none',
  childAdoption: pythonChildAdoption,
  buildChildStartArgs: () => {
    throw new Error('PythonAdapterPolicy does not support child sessions');
  },
  isChildReadyEvent: (evt: DebugProtocol.Event): boolean => {
    return evt?.event === 'initialized';
  },

  /**
   * debugpy defaults `justMyCode` to `true` on launch, running calls into
   * Python library or dependency code without stopping on `stepIn` unless
   * `justMyCode: false` is passed (issue #1328). Attach sessions do not carry
   * their `justMyCode` argument on `StepInFilterContext`, and `dapLaunchArgs`
   * is launch-only, so attach returns `undefined`.
   */
  describeStepInFilter: ({ attachMode, launch }: StepInFilterContext): string | undefined => {
    if (attachMode) {
      return undefined;
    }
    const adapterConfig = launch?.adapterLaunchConfig;
    const merged = { ...(launch?.dapLaunchArgs ?? {}), ...(adapterConfig ?? {}) };
    if (merged.justMyCode === false) {
      return undefined;
    }
    const configBag =
      adapterConfig !== undefined && Object.hasOwn(adapterConfig, 'justMyCode')
        ? 'adapterLaunchConfig'
        : 'dapLaunchArgs';
    return (
      'If the line called into Python library or dependency code, debugpy ran through it without stopping ' +
      `(justMyCode is true by default); pass ${configBag}: { justMyCode: false } to step into it.`
    );
  },
  
  /**
   * Extract local variables for Python, filtering out most special variables by default (preserves common dunders like __name__, __file__, __doc__)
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
    
    // Find the "Locals" scope (Python uses "Locals")
    const localScope = frameScopes.find(scope => 
      scope.name === 'Locals' || scope.name === 'Local'
    );
    
    if (!localScope) {
      return emptyLocalVariableExtraction();
    }
    
    // Get the variables for this scope
    let localVars = variables[localScope.variablesReference] || [];
    
    // Filter out special variables unless requested
    if (!includeSpecial) {
      localVars = localVars.filter(v => {
        // Filter out Python special/internal variables
        const name = v.name;
        
        // Skip special variables category
        if (name === 'special variables' || name === 'function variables') {
          return false;
        }
        
        // Skip dunder variables unless they're commonly used ones
        if (name.startsWith('__') && name.endsWith('__')) {
          // Keep common ones like __name__, __file__ if desired
          const keepDunders = ['__name__', '__file__', '__doc__'];
          return keepDunders.includes(name);
        }
        
        // Skip internal debugger variables
        if (name.startsWith('_pydev') || name === '_') {
          return false;
        }
        
        return true;
      });
    }
    
    return extractionFromScope(localScope, localVars);
  },
  
  /**
   * Python uses "Locals" for local variables scope, with 'Local' as fallback
   */
  getLocalScopeName: (): string[] => {
    return ['Locals', 'Local'];
  },
  
  getDapAdapterConfiguration: () => {
    return {
      type: 'debugpy'  // Python Debug Adapter Protocol type
    };
  },
  
  resolveExecutablePath: (providedPath?: string, platform: NodeJS.Platform = process.platform) => {
    // Python-specific executable path resolution
    // Priority: provided path > PYTHON_PATH env > default python command
    if (providedPath) {
      return providedPath;
    }

    // Check environment variable for Python path
    if (process.env.PYTHON_PATH) {
      return process.env.PYTHON_PATH;
    }

    // Platform-specific default: 'python' on Windows, 'python3' on Unix-like systems
    return platform === 'win32' ? 'python' : 'python3';
  },
  
  getDebuggerConfiguration: () => {
    return {
      // Python debugger configuration
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true  // Python debugpy supports variable type information
    };
  },

  /**
   * Validate that a Python command is a real Python executable, not a Windows Store alias.
   * This validation is critical on Windows to avoid false positives.
   */
  validateExecutable: async (pythonCmd: string): Promise<boolean> => {
    // Import spawn dynamically to avoid issues in browser environments
    const { spawn } = await import('child_process');
    
    return new Promise((resolve) => {
      const child = spawn(resolveCommand(pythonCmd), ['-c', 'import sys; sys.exit(0)'], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });

      let stderrData = '';
      child.stderr?.on('data', (data) => {
        stderrData += data.toString();
      });

      child.on('error', () => resolve(false));
      child.on('exit', (code) => {
        const storeAlias =
          code === 9009 ||
          stderrData.includes('Microsoft Store') ||
          stderrData.includes('Windows Store') ||
          stderrData.includes('AppData\\Local\\Microsoft\\WindowsApps');
        if (storeAlias) {
          // Windows Store alias detected - not a valid Python
          resolve(false);
        } else {
          resolve(code === 0);
        }
      });
    });
  },

  /**
   * Python adapter doesn't require command queueing
   */
  requiresCommandQueueing: (): boolean => false,

  /**
   * Python doesn't need to queue commands
   */
  shouldQueueCommand: (): CommandHandling => {
    // Python adapter processes commands immediately
    return {
      shouldQueue: false,
      shouldDefer: false,
      reason: 'Python adapter does not queue commands'
    };
  },

  /**
   * Create initial state for Python adapter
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
   * Check if Python adapter is initialized
   */
  isInitialized: (state: AdapterSpecificState): boolean => {
    return state.initialized;
  },

  /**
   * Check if Python adapter is connected
   */
  isConnected: (state: AdapterSpecificState): boolean => {
    // Python adapter is connected once initialized
    return state.initialized;
  },

  /**
   * Check if this policy applies to the given adapter command
   */
  matchesAdapter: (adapterCommand: { command: string; args: string[] }): boolean => {
    // Check for debugpy in command or arguments
    const commandStr = adapterCommand.command.toLowerCase();
    const argsStr = adapterCommand.args.join(' ').toLowerCase();
    
    return commandStr.includes('debugpy') ||
           commandStr.includes('python') ||
           argsStr.includes('debugpy');
  },

  /**
   * debugpy emits 'initialized' only AFTER it receives the launch/attach
   * request. Launch mode already sends launch first; attach must do the
   * same or the worker deadlocks waiting for 'initialized' (issue #145).
   */
  getInitializationBehavior: () => {
    return {
      sendAttachBeforeInitialized: true,
      // debugpy filter IDs. Its third filter, 'userUnhandled' ("break when an
      // exception escapes into library code"), is armed per launch below, not
      // here: for a plain program it fires on every exception a library
      // catches for user code; for a pytest run it is the only filter that
      // pauses on a test failure (issue #985).
      exceptionFilters: {
        uncaught: ['uncaught'],
        all: ['raised', 'uncaught']
      },
      // Launch sessions pause at uncaught exceptions by default (issue #244)
      defaultExceptionBreakMode: 'uncaught'
    };
  },

  // A pytest run catches every test failure (`CallInfo.from_call`), so
  // debugpy's `uncaught` never fires on one. `userUnhandled` does — at the
  // failing assert with the test frame live, with the raise-site frames above
  // it when a helper raised, never inside `pytest.raises`; `pytest.skip()` is
  // the expected noise (measured: docs/python/spike-notes-pytest.md). Armed
  // beside `uncaught` for a pytest module launch under the default mode;
  // 'all' (raised, which false-stops on expected exceptions) and 'none' are
  // left alone. Keyed on the module, not the preset flag, so a hand-written
  // `dapLaunchArgs: { module: 'pytest' }` gets it too (issue #985).
  exceptionFiltersForLaunch: (mode, launchConfig) =>
    mode === 'uncaught' && launchConfig?.module === 'pytest' ? ['uncaught', 'userUnhandled'] : undefined,

  // At a user-unhandled stop pydevd (`pydevd_comm.py`) suffixes the exception
  // name — on the stopped event's `text`, the exceptionInfo `exceptionId` and
  // `typeName` alike — with where execution is paused. The class is what the
  // snapshot reports (issue #985). In the traceback text it marks the live
  // frame's header the way it marks the frame's name (issues #1143, #1296);
  // only each block's frame section is read, with the limits stated above.
  normalizeExceptionText: (text: string, part: 'typeName' | 'stackTrace'): string => {
    if (part === 'stackTrace') {
      return withoutCurrentFrameMarks(text);
    }
    const note = text.indexOf(PYDEVD_PAUSED_AT_NOTE);
    return note === -1 ? text : text.slice(0, note).trimEnd();
  },

  // debugpy does not suspend a running target on attach, so an explicit
  // pause is required for the session to land in a truthful PAUSED state
  // (same rationale as rdbg re-attach).
  getAttachBehavior: () => ({ pauseAfterAttach: true }),

  /**
   * Python DAP client behaviors: runInTerminal is acknowledged, a child report
   * is handed to the worker (issue #1081), everything else passes through unhandled.
   */
  getDapClientBehavior: (): DapClientBehavior => {
    return {
      handleReverseRequest: async (request: DebugProtocol.Request, context: DapClientContext): Promise<ReverseRequestResult> => {
        if (request.command === 'runInTerminal') {
          context.sendResponse(request, {});
          return { handled: true };
        }
        const childReport = pythonChildAdoption.readChildReport(request);
        if (childReport) {
          // No response here: the worker holds the request until the server
          // adopts the child (success) or releases it (failure, which makes
          // debugpy unblock the child itself).
          return { handled: true, childReport };
        }
        return { handled: false };
      },
      
      // No child session routing needed
      childRoutedCommands: undefined,
      
      // Python-specific behaviors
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
   * Get the configuration for spawning the Python debug adapter (debugpy)
   */
  getAdapterSpawnConfig: (payload) => {
    const launchConfig = (payload.launchConfig ?? {}) as Record<string, unknown>;

    // Attach: debugpy is already listening as a DAP server next to the target
    // (python -m debugpy --listen host:port), so there is no adapter process
    // to spawn — connect directly.
    if (launchConfig.request === 'attach') {
      const connect = launchConfig.connect as { host?: string; port?: number } | undefined;
      const host = connect?.host
        ?? (typeof launchConfig.host === 'string' && launchConfig.host.length > 0
          ? launchConfig.host
          : '127.0.0.1');
      const port = connect?.port ?? launchConfig.port;

      if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(
          `Python attach requires the TCP port of a listening debugpy endpoint (got: ${String(port)}). ` +
          `Start the target with: python -m debugpy --listen 127.0.0.1:<port> [--wait-for-client] script.py`
        );
      }

      return {
        mode: 'connect',
        host,
        port,
        logDir: payload.logDir,
        // For the answer of an attach that reached something else (issue #1139).
        listener: `a debugpy listener (python -m debugpy --listen ${host}:${port} …)`
      };
    }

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

    // Otherwise, build the debugpy command (no --log-dir: issue #1264)
    const pythonPath = payload.executablePath || (process.platform === 'win32' ? 'python' : 'python3');
    
    return {
      mode: 'spawn',
      command: pythonPath,
      args: [
        '-m', 'debugpy.adapter',
        '--host', payload.adapterHost,
        '--port', String(payload.adapterPort)
      ],
      host: payload.adapterHost,
      port: payload.adapterPort,
      logDir: payload.logDir
    };
  }
} satisfies AdapterPolicy;
