/**
 * CppAdapterPolicy - policy for the C/C++ Debug Adapter (CodeLLDB)
 *
 * Composes the shared LLDB helpers (lldb-policy-shared.ts) with the
 * C/C++-specific pieces: exception-filter presets and the absence of the
 * Rust CRT-trampoline function-breakpoint hint (issue #325).
 *
 * NOT registered in DapProxyWorker's legacy command-shape fallback chain:
 * that chain cannot distinguish two CodeLLDB consumers (rust matches the
 * same command shapes), and every real session carries a `language`, so
 * getPolicyForLanguage('cpp') routes correctly. Language-less payloads fall
 * back to RustAdapterPolicy, whose engine behavior is identical.
 */
import type { AdapterPolicy, GeneratedFileContext } from './adapter-policy.js';
import {
  normalizeLldbStopReason,
  normalizeLldbBreakpoint,
  describeLldbUnboundBreakpoint,
  extractLldbLocalVariables,
  lldbGeneratedFileCandidates,
  LLDB_LOCAL_SCOPE_NAMES,
  LLDB_ONE_SOURCE_BREAKPOINT_PER_LINE,
  LLDB_THREAD_PLACEHOLDERS,
  validateCodeLLDBExecutable,
  matchesLldbAdapterCommand,
  buildLldbSpawnConfig,
  lldbCommandHandling,
  createLldbInitialState,
  updateLldbStateOnCommand,
  updateLldbStateOnEvent,
  isLldbInitialized,
  isLldbConnected,
  getLldbDapClientBehavior,
  getLldbAttachBehavior,
  isLldbInternalFrame,
  filterLldbStackFrames,
  describeLldbUnresolvedSource,
  lldbShouldSuppressOutputEvent,
  isLldbAdapterOutputLine,
  validateLldbCondition,
  validateLldbLogpoint,
  withholdLldbBreakpointFromWire,
  withholdLldbExpressionFromWire
} from './lldb-policy-shared.js';

/** The sources CodeLLDB binds through the binary's DWARF (issue #950): headers included. */
const CPP_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx']);

/**
 * GCC `libstdc++` (`libsupc++/vterminate.cc` `__verbose_terminate_handler`)
 * fatal-error header on `std::terminate` (measured on Windows and Linux, issue
 * #1277; on Linux/macOS CodeLLDB merges pty `stderr` into `stdout`).
 */
const CPP_TERMINATE_LINE =
  /^terminate called (?:after throwing (?:an instance of '[^']+'(?:  what\(\): .+)?|a foreign exception)|without an active exception|recursively)$/;

export const CppAdapterPolicy = {
  name: 'cpp',
  programOutput: {
    isAdapterLine: isLldbAdapterOutputLine,
    isFatalErrorLine: (line: string): boolean => CPP_TERMINATE_LINE.test(line),
  },
  // CodeLLDB honours noDebug by refusing debugger requests ("Not supported in
  // noDebug mode") while still opening a configuration phase — it withholds
  // the launch response until configurationDone; the worker tolerates the
  // refusals and closes the phase (issue #746).
  honoursNoDebug: true,
  logpoints: {
    supported: true,
    grammar: 'codelldb',
    category: 'console',
    honoursCondition: true,
    hold: 'engine',
    validate: (logMessage, condition, checker, gate) =>
      validateLldbLogpoint(logMessage, condition, checker, gate, {
        supportsNativeExpressions: true,
        allowsExpressionsOverride: true
      }),
    validateCondition: (condition, checker, gate) =>
      validateLldbCondition(condition, checker, gate, {
        supportsNativeExpressions: true,
        allowsExpressionsOverride: true
      }),
    withholdFromWire: (bp, gate) =>
      withholdLldbBreakpointFromWire(bp, gate, {
        supportsNativeExpressions: true,
        allowsExpressionsOverride: true
      }),
    // An expression CodeLLDB 1.12.3's preparer aborts on in an `evaluate` or
    // `dataBreakpointInfo` request is never written (issue #1487).
    withholdExpressionFromWire: (request, gate) =>
      withholdLldbExpressionFromWire(request, gate, { allowsExpressionsOverride: true }),
  },
  oneSourceBreakpointPerLine: LLDB_ONE_SOURCE_BREAKPOINT_PER_LINE,
  // CodeLLDB's running dummy `{0, ""}` is not a thread (issue #1643).
  threadPlaceholders: LLDB_THREAD_PLACEHOLDERS,
  supportsFunctionBreakpoints: true,
  // Unlike Rust (issue #303), a bare 'main' in C/C++ IS the user's entry
  // function — LLDB binds it to the right symbol, so no name hint is needed.
  supportsReverseStartDebugging: false,
  childSessionStrategy: 'none',
  buildChildStartArgs: () => {
    throw new Error('CppAdapterPolicy does not support child sessions');
  },
  isChildReadyEvent: (evt): boolean => {
    return evt?.event === 'initialized';
  },

  normalizeStopReason: normalizeLldbStopReason,
  normalizeBreakpointAnswer: normalizeLldbBreakpoint,
  describeUnboundBreakpoint: describeLldbUnboundBreakpoint,
  shouldSuppressOutputEvent: lldbShouldSuppressOutputEvent,

  /**
   * Hide LLDB-synthesized symbols and libc/runtime plumbing from stack
   * traces (issue #369); the central issue-#346 fallback keeps the top
   * frame when everything is internal.
   */
  filterStackFrames: filterLldbStackFrames,
  isInternalFrame: isLldbInternalFrame,
  // A `@symbol` frame is native code without debug info, not a source map
  // (issue #816).
  describeUnresolvedSource: describeLldbUnresolvedSource,

  extractLocalVariables: extractLldbLocalVariables,

  getLocalScopeName: (): string[] => [...LLDB_LOCAL_SCOPE_NAMES],

  getDapAdapterConfiguration: () => {
    return {
      type: 'lldb'  // CodeLLDB adapter type
    };
  },

  resolveExecutablePath: (providedPath?: string) => {
    if (providedPath) {
      return providedPath;
    }

    // Defer to adapter for CodeLLDB path resolution
    // (CODELLDB_PATH env var is checked in codelldb-resolver.ts)
    return undefined;
  },

  getDebuggerConfiguration: () => {
    return {
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true,
      supportsValueFormat: true,
      supportsMemoryReferences: true
    };
  },

  validateExecutable: validateCodeLLDBExecutable,

  requiresCommandQueueing: (): boolean => false,

  shouldQueueCommand: () => lldbCommandHandling('C++/CodeLLDB adapter does not queue commands'),

  createInitialState: createLldbInitialState,
  updateStateOnCommand: updateLldbStateOnCommand,
  updateStateOnEvent: updateLldbStateOnEvent,
  isInitialized: isLldbInitialized,
  isConnected: isLldbConnected,

  matchesAdapter: matchesLldbAdapterCommand,

  getInitializationBehavior: () => {
    return {
      // CodeLLDB emits 'initialized' only AFTER it receives the launch/attach
      // request (verified live: initialize response arrives, then nothing —
      // waiting for 'initialized' before sending attach deadlocks, the same
      // shape as debugpy's issue #145). Launch mode already sends launch
      // first; attach must lead with the attach request too.
      sendAttachBeforeInitialized: true,
      // LLDB has no uncaught-only C++ filter: cpp_throw fires on EVERY
      // throw, and an uncaught exception reaches std::terminate -> SIGABRT,
      // which LLDB stops on natively. So the uniform 'uncaught' launch
      // default (issue #244) maps to NO filters here — the session still
      // pauses at genuinely uncaught exceptions via the abort signal —
      // while breakOnExceptions: 'all' opts into first-chance cpp_throw
      // stops. cpp_catch stays available via explicit filter config but is
      // in neither preset (pure noise for agents).
      exceptionFilters: {
        uncaught: [],
        all: ['cpp_throw']
      },
      defaultExceptionBreakMode: 'uncaught',
      // The abort-signal stop is a POSIX fact. Measured on Windows (MinGW
      // g++, issue #1032): abort() ends the process with exit code 3 and
      // CodeLLDB reports no stop, so there the launch answer must promise
      // the exit, not a crash stop.
      stopsOnUncaughtWithoutFilter: process.platform !== 'win32'
    };
  },

  getDapClientBehavior: getLldbDapClientBehavior,

  getAttachBehavior: () => getLldbAttachBehavior(),

  // A source or header binds through the executable the launch runs (issue
  // #950): the one the adapter compiled from a lone source (fresh — but its
  // headers are not staleness-tracked by that compile, and a header newer
  // than the binary now compares) or the prebuilt one, which nothing rebuilds.
  generatedFileCandidates: (info: GeneratedFileContext) => lldbGeneratedFileCandidates(info, CPP_SOURCE_EXTENSIONS),

  getAdapterSpawnConfig: (payload, platform: NodeJS.Platform = process.platform, arch: NodeJS.Architecture = process.arch) =>
    buildLldbSpawnConfig(payload, platform, arch)
} satisfies AdapterPolicy;
