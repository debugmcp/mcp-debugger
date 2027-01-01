/**
 * RustAdapterPolicy - policy for Rust Debug Adapter (CodeLLDB)
 *
 * Encodes CodeLLDB specific behaviors and variable handling logic.
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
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
  lldbAnnotateOutputEvent,
  isLldbAdapterOutputLine,
  validateLldbCondition,
  validateLldbLogpoint,
  withholdLldbBreakpointFromWire,
  withholdLldbExpressionFromWire
} from './lldb-policy-shared.js';

/** The sources CodeLLDB binds through the binary's DWARF (issue #950). */
const RUST_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.rs']);

/**
 * The main thread's panic and stack-overflow lines (`library/std/src/panicking.rs`
 * and `sys/pal/unix/stack_overflow.rs`, issue #1277): covers current Rust with
 * the thread id in parentheses (`thread 'main' (1409179) panicked at src/main.rs:18:5:`,
 * measured on rustc 1.91.1), Rust 1.73+ without an id (`thread 'main' panicked at
 * src/main.rs:18:5:`), pre-1.73 (`thread 'main' panicked at 'msg', src/main.rs:18:5`),
 * and stack overflow (`thread 'main' (1409179) has overflowed its stack` /
 * `thread 'main' has overflowed its stack`, without matching the trailing
 * `fatal runtime error:` line that follows it). Limited to `'main'` on purpose:
 * `isFatalErrorLine` requires a line the runtime prints only as the process ends,
 * and a panic in a spawned thread or a test-harness thread does not end the process.
 * Needed on Linux/macOS where CodeLLDB merges pty `stderr` into `stdout` and
 * `RUST_BACKTRACE=1` pushes the panic line above the cut.
 */
const RUST_FATAL_LINE = /^thread 'main'(?: \(\d+\))? (?:panicked at .+|has overflowed its stack)$/;

export const RustAdapterPolicy = {
  name: 'rust',
  programOutput: {
    isAdapterLine: isLldbAdapterOutputLine,
    isFatalErrorLine: (line: string): boolean => RUST_FATAL_LINE.test(line),
  },
  logpoints: {
    supported: true,
    grammar: 'codelldb',
    category: 'console',
    honoursCondition: true,
    hold: 'engine',
    validate: (logMessage, condition, checker, gate) =>
      validateLldbLogpoint(logMessage, condition, checker, gate, {
        supportsNativeExpressions: false,
        allowsExpressionsOverride: false
      }),
    validateCondition: (condition, checker, gate) =>
      validateLldbCondition(condition, checker, gate, {
        supportsNativeExpressions: false,
        allowsExpressionsOverride: false
      }),
    withholdFromWire: (bp, gate) =>
      withholdLldbBreakpointFromWire(bp, gate, {
        supportsNativeExpressions: false,
        allowsExpressionsOverride: false
      }),
    // An expression CodeLLDB 1.12.3's preparer aborts on in an `evaluate` or
    // `dataBreakpointInfo` request is never written (issue #1487).
    withholdExpressionFromWire: (request, gate) =>
      withholdLldbExpressionFromWire(request, gate, { allowsExpressionsOverride: false }),
  },
  oneSourceBreakpointPerLine: LLDB_ONE_SOURCE_BREAKPOINT_PER_LINE,
  // CodeLLDB's running dummy `{0, ""}` is not a thread (issue #1643).
  threadPlaceholders: LLDB_THREAD_PLACEHOLDERS,
  supportsFunctionBreakpoints: true,
  /**
   * A bare 'main' resolves to the C runtime's main trampoline, not the
   * crate's fn main() (issue #303): LLDB finds the CRT symbol first, the
   * session "successfully" pauses at a source-less frame (@main), and
   * CodeLLDB reports no binding location we could check after the fact —
   * so warn at set time. Other bare names resolve fine via LLDB.
   */
  functionBreakpointNameHint: (name: string): string | undefined => {
    if (name === 'main') {
      return "On Rust targets a bare 'main' usually binds to the C runtime's entry point, not your fn main() — the debugger would pause in startup code with no source. Use the crate-qualified name, e.g. 'my_crate::main'";
    }
    return undefined;
  },
  supportsReverseStartDebugging: false,
  childSessionStrategy: 'none',
  buildChildStartArgs: () => {
    throw new Error('RustAdapterPolicy does not support child sessions');
  },
  isChildReadyEvent: (evt: DebugProtocol.Event): boolean => {
    return evt?.event === 'initialized';
  },

  /**
   * CodeLLDB stop-reason quirks (issues #260/#275/#302) — shared with every
   * LLDB-backed policy; see normalizeLldbStopReason for the full rules.
   */
  normalizeStopReason: normalizeLldbStopReason,
  normalizeBreakpointAnswer: normalizeLldbBreakpoint,
  describeUnboundBreakpoint: describeLldbUnboundBreakpoint,
  shouldSuppressOutputEvent: lldbShouldSuppressOutputEvent,
  // Rust-only (issue #441): cpp sessions never set sourceLanguages:['rust'],
  // so the rust language-support failure can't occur there.
  annotateOutputEvent: lldbAnnotateOutputEvent,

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

  // CodeLLDB's Rust support sets `target.process.thread.step-avoid-regexp` to
  // `^<?(std|core|alloc)::` (issues #1184, #1328): `step_into` skips
  // standard-library calls and `Drop::drop` glue invoked via `core::ptr::drop_in_place`.
  describeStepInFilter: (): string =>
    'If the line called into Rust std/core/alloc (including Drop::drop glue entered through core::ptr::drop_in_place), ' +
    'CodeLLDB skips those frames by default; set a breakpoint inside the target function to stop there.',

  /**
   * Extract local variables for Rust, filtering out special variables by default
   */
  extractLocalVariables: extractLldbLocalVariables,

  /**
   * Rust/CodeLLDB uses "Local" or "Locals" for local variables scope
   */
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
      // CodeLLDB debugger configuration
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true,  // CodeLLDB supports variable type information
      supportsValueFormat: true,    // CodeLLDB supports value formatting
      supportsMemoryReferences: true // CodeLLDB supports memory references
    };
  },

  /**
   * Validate that the CodeLLDB adapter is available and executable
   */
  validateExecutable: validateCodeLLDBExecutable,

  /**
   * Rust adapter doesn't require command queueing
   */
  requiresCommandQueueing: (): boolean => false,

  /**
   * Rust doesn't need to queue commands
   */
  shouldQueueCommand: () => lldbCommandHandling('Rust/CodeLLDB adapter does not queue commands'),

  createInitialState: createLldbInitialState,
  updateStateOnCommand: updateLldbStateOnCommand,
  updateStateOnEvent: updateLldbStateOnEvent,
  isInitialized: isLldbInitialized,
  isConnected: isLldbConnected,

  /**
   * Check if this policy applies to the given adapter command
   */
  matchesAdapter: matchesLldbAdapterCommand,

  /**
   * Rust adapter has no special initialization requirements
   */
  getInitializationBehavior: () => {
    return {
      // CodeLLDB filter IDs. Note (issue #260): CodeLLDB 1.11.8 advertises
      // only cpp_throw/cpp_catch in exceptionBreakpointFilters, yet
      // setExceptionBreakpoints with rust_panic still succeeds and fires
      // (legacy acceptance, confirmed live; the same on 1.12.3 / LLDB 22.1.8,
      // #1049). Keep rust_panic; the capability drift warning in
      // session-manager-core is the early alarm if a future CodeLLDB drops
      // the legacy id.
      exceptionFilters: {
        uncaught: ['rust_panic'],
        all: ['rust_panic', 'cpp_throw']
      },
      // Launch sessions pause at panics by default (issue #244)
      defaultExceptionBreakMode: 'uncaught'
    };
  },

  /**
   * Rust DAP client behaviors - minimal since Rust doesn't use child sessions
   */
  getDapClientBehavior: getLldbDapClientBehavior,

  // Shared CodeLLDB engine: the same Windows detach hazard as cpp (issue #763).
  getAttachBehavior: () => getLldbAttachBehavior(),

  // A `.rs` binds through the binary the launch runs (issue #950): the one
  // cargo built for a `.rs` program (fresh, so nothing is said — though a
  // file outside `src/` that `needsRebuild` does not walk now compares too),
  // or the one a `program` / `cargo:` config named, which nothing rebuilds.
  generatedFileCandidates: (info: GeneratedFileContext) => lldbGeneratedFileCandidates(info, RUST_SOURCE_EXTENSIONS),

  /**
   * Get the configuration for spawning the Rust debug adapter (CodeLLDB).
   * Shared with every LLDB-backed policy — see buildLldbSpawnConfig for the
   * win32 forwardStdio rationale (issue #223) and the vendor fallback path.
   */
  getAdapterSpawnConfig: (payload, platform: NodeJS.Platform = process.platform, arch: NodeJS.Architecture = process.arch) =>
    buildLldbSpawnConfig(payload, platform, arch)
} satisfies AdapterPolicy;
