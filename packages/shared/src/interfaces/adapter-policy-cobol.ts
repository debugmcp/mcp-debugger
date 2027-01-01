/**
 * CobolAdapterPolicy - policy for the COBOL Debug Adapter (GnuCOBOL + CodeLLDB
 * behind the COBOL DAP shim, issue #759)
 *
 * The engine is CodeLLDB, so this composes the shared LLDB helpers exactly as
 * the C/C++ policy does. What differs is what the *shim* in front of CodeLLDB
 * presents: COBOL-shaped scopes (WORKING-STORAGE / LOCAL-STORAGE / LINKAGE /
 * FILE), decoded COBOL values, and a `cobol_runtime_error` exception filter
 * implemented as a function breakpoint on libcob's `cob_runtime_error`.
 *
 * Third CodeLLDB consumer: like cpp, this policy is NOT in DapProxyWorker's
 * legacy command-shape fallback chain — every real session carries a
 * `language`, and `matchesAdapter` only recognises the shim's own argv so a
 * language-less payload can never be mistaken for rust/cpp.
 */
import { CODELLDB_LOGPOINT_PORT_VERSION } from '../utils/codelldb-logpoint.js';
import { toSourceBreakpoint } from '../utils/to-source-breakpoint.js';
import { trimEcmaScript } from '../utils/engine-text.js';
import { parseCobolBreakpointCondition } from './cobol-breakpoint-condition.js';
import type { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import type { AdapterPolicy, GeneratedFileCandidate, GeneratedFileContext, LocalVariableExtraction, LogMessageChecker, LogpointGateContext } from './adapter-policy.js';
import { emptyLocalVariableExtraction } from './adapter-policy.js';
import type { StackFrame, Variable } from '../models/index.js';
import {
  normalizeLldbStopReason,
  normalizeLldbBreakpoint,
  describeLldbUnboundBreakpoint,
  lldbGeneratedFileCandidates,
  validateCodeLLDBExecutable,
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
  describeLldbUnresolvedSource,
  lldbShouldSuppressOutputEvent,
  isLldbAdapterOutputLine,
  validateCobolBreakpoint,
  validateLldbCondition,
  withholdCobolBreakpointFromWire,
  withholdLldbExpressionFromWire,
  LLDB_THREAD_PLACEHOLDERS
} from './lldb-policy-shared.js';

/**
 * Scopes the COBOL shim synthesises for a frame that belongs to a COBOL program,
 * in the order they are reported; LOCAL-STORAGE, LINKAGE and FILE only when the
 * program has items there.
 */
export const COBOL_SCOPE_NAMES = ['WORKING-STORAGE', 'LOCAL-STORAGE', 'LINKAGE', 'FILE'] as const;

/** The sources the engine binds through the executable's DWARF (issue #950): copybooks included. */
const COBOL_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.cob', '.cbl', '.cobol', '.cpy']);

/**
 * GnuCOBOL's module loader, the program a `runner: "cobcrun"` launch hands the
 * engine (issue #950). Recognised by name: the adapter's transform consumes the
 * `runner` key before the config reaches the engine, so the launched program is
 * the one signal that survives (measured on the dev proxy: with the key alone
 * as the guard, every cobcrun launch warned about the loader's 2023 mtime).
 */
const COBCRUN_LOADER = /^cobcrun(\.exe)?$/i;

/** Whether a launch runs the user's module under cobcrun, whose file is not in the launch config. */
function launchesUnderCobcrun(info: GeneratedFileContext): boolean {
  return (
    info.launchConfig?.runner === 'cobcrun' ||
    (info.program !== undefined && COBCRUN_LOADER.test(path.basename(info.program)))
  );
}

/**
 * The adapter's own build output (`<dirname(program)>/.debug-mcp/cobol/<platform>-<arch>[-container]/<name>/<buildKey>/`,
 * `ARTIFACT_ROOT_DIRNAME` and `buildEnvironmentSegment` in the adapter's gnucobol-builder;
 * the pattern below is unanchored on purpose, so every environment root matches). Its build key is
 * a content hash over the sources and copybooks, so a launch that reuses it
 * has just verified the build current by content: a source saved without a
 * change, or re-checked-out, is newer by mtime and would be reported stale
 * against the adapter's own verdict. Only a prebuilt executable is compared.
 */
const ADAPTER_BUILD_SEGMENT = /[\\/]\.debug-mcp[\\/]cobol[\\/]/;
/**
 * The same build when the cache next to the source could not be used and it went to this
 * account's state directory instead: `<state dir>/cobol/<hash of the program path>/<name>/<buildKey>/`
 * (`ensureProgramRoot` in the builder, `privateStatePath` for where that directory can be).
 */
const STATE_DIR_BUILD_SEGMENT = /[\\/](?:debug-mcp-server[^\\/]*|mcp-debugger)[\\/]cobol[\\/][0-9a-f]{12}[\\/]/;

/** Whether the launch runs an executable the adapter built (and keyed by content) this launch. */
function runsAdapterBuild(info: GeneratedFileContext): boolean {
  return info.program !== undefined && (ADAPTER_BUILD_SEGMENT.test(info.program) || STATE_DIR_BUILD_SEGMENT.test(info.program));
}

/** The exception filter the shim advertises; breaks on libcob's `cob_runtime_error`. */
export const COBOL_RUNTIME_ERROR_FILTER = 'cobol_runtime_error';

/** Source files the shim maps stops to. Generated C (`.c`, `.c.h`, `.c.l.h`) is never user code here. */
const COBOL_SOURCE_PATTERN = /\.(cob|cbl|cobol|cpy|copy)$/i;
/** `<prog>.c`, `<prog>.c.h`, `<prog>.c.l.h` and the nested-program `<prog>.c.l<N>.h` locals headers. */
const GENERATED_C_PATTERN = /\.c(\.h|\.l\d*\.h)?$/i;

/**
 * `get_local_variables` for COBOL is the union of the shim's data-division
 * scopes of the anchor frame, in declaration order (WORKING-STORAGE first).
 * Plural `scopeRefs` follow the js-debug Block+Local precedent. For a frame
 * outside COBOL (paused inside libcob or C$SLEEP after an attach, a C helper)
 * the shim serves the nearest COBOL program's sections under names that say
 * so — `WORKING-STORAGE of PAYROLL (frame #3)` — and those count here too.
 * Only a stack with no COBOL program above the frame, or one without a
 * symbol manifest, yields an empty extraction with a note rather than the
 * engine's C locals.
 */
/** A data-division scope name as the shim emits it: bare for a COBOL frame, `<SECTION> of <PROGRAM-ID> (frame #N)` when served for a frame above it. */
export function isCobolScopeName(name: string): boolean {
  return COBOL_SCOPE_NAMES.some((section) => name === section || name.startsWith(`${section} of `));
}

export function extractCobolLocalVariables(
  stackFrames: StackFrame[],
  scopes: Record<number, DebugProtocol.Scope[]>,
  variables: Record<number, Variable[]>
): LocalVariableExtraction {
  if (!stackFrames || stackFrames.length === 0) {
    return emptyLocalVariableExtraction();
  }
  const frameScopes = scopes[stackFrames[0].id] ?? [];
  if (frameScopes.length === 0) {
    // Contract: nothing read means the plain empty extraction, no note.
    return emptyLocalVariableExtraction();
  }
  const cobolScopes = frameScopes.filter((scope) => isCobolScopeName(scope.name));
  if (cobolScopes.length === 0) {
    // The engine reported scopes (Local/Static/…) but the shim added no COBOL
    // ones: no COBOL program on the stack above this frame, or no symbol manifest.
    return emptyLocalVariableExtraction(
      'No COBOL data division scopes at this frame (no COBOL program on the stack above it, or no symbol manifest for it).'
    );
  }
  const collected: Variable[] = [];
  const scopeRefs: number[] = [];
  for (const scope of cobolScopes) {
    const vars = variables[scope.variablesReference] ?? [];
    if (vars.length > 0) {
      collected.push(...vars);
      scopeRefs.push(scope.variablesReference);
    }
  }
  return collected.length > 0 ? { variables: collected, scopeRefs } : emptyLocalVariableExtraction();
}

/**
 * User code is what the shim maps back to a COBOL source. Everything the
 * compiler generated (`<prog>.c`, the `HELLO` entry wrapper, `main`, the
 * inline `cob_*` runtime checks) and every libcob frame is plumbing.
 */
export function isCobolInternalFrame(frame: StackFrame): boolean {
  if (isLldbInternalFrame(frame)) {
    return true;
  }
  const name = (frame.name ?? '').replace(/^@/, '');
  const file = frame.file ?? '';
  if (COBOL_SOURCE_PATTERN.test(file)) {
    return false;
  }
  if (/^cob_/.test(name)) {
    return true;
  }
  return GENERATED_C_PATTERN.test(file);
}

export function filterCobolStackFrames(frames: StackFrame[], includeInternals: boolean): StackFrame[] {
  if (includeInternals) {
    return frames;
  }
  return frames.filter((frame) => !isCobolInternalFrame(frame));
}

/** The shim is spawned as `node …/cobol-shim.js … -- <codelldb> …`. */
export function matchesCobolShimCommand(adapterCommand: { command: string; args: string[] }): boolean {
  return adapterCommand.args.some((arg) => /cobol-shim(\.c?js)?$/i.test(arg));
}

/**
 * libcob's fatal runtime-error header (`libcob/common.c` `cob_runtime_error` /
 * `cob_fatal_error`): `libcob: <file>:<line>: error: <msg>`, `libcob: <file>:
 * error: <msg>`, or `libcob: error: <msg>` when no source location is active
 * (issue #1277). Warnings (`warning:`) and follow-up `note:` lines do not match.
 * Needed on Linux and macOS, where CodeLLDB launches the debuggee on a pty and
 * delivers libcob's error and storage dump merged into `stdout`.
 */
const LIBCOB_PREFIX = 'libcob: ';
const LIBCOB_BARE_ERROR = 'error: ';
const LIBCOB_LOCATED_ERROR = ': error: ';

function isCobolFatalErrorLine(line: string): boolean {
  if (!line.startsWith(LIBCOB_PREFIX)) {
    return false;
  }
  const rest = line.slice(LIBCOB_PREFIX.length);
  if (rest.startsWith(LIBCOB_BARE_ERROR)) {
    return rest.length > LIBCOB_BARE_ERROR.length;
  }
  const marker = rest.lastIndexOf(LIBCOB_LOCATED_ERROR);
  return marker > 0 && marker + LIBCOB_LOCATED_ERROR.length < rest.length;
}

function validateCondition(condition: string, checker?: LogMessageChecker, gate?: LogpointGateContext) {
  const parsed = parseCobolBreakpointCondition(condition, gate?.runConfig?.expressions === 'native');
  if (parsed.kind === 'cobol') return { status: 'runs' } as const;
  const verdict = validateLldbCondition(condition, checker, gate, {
    supportsNativeExpressions: true,
    allowsExpressionsOverride: true,
    // A native condition is trimmed by the shim (ECMAScript) before CodeLLDB trims it (Rust).
    shimTrimsCondition: true
  });
  if (parsed.kind === 'invalid') {
    // Before launch the explicit engine mode is not known. Preserve the LLDB
    // overflow guard's deferred verdict and defer generated buffer expressions.
    if (!gate?.runConfig && verdict?.status === 'unchecked' && gate?.backendVersion === CODELLDB_LOGPOINT_PORT_VERSION) return verdict;
    if (!gate?.runConfig && /^[A-Za-z_][A-Za-z0-9_]*[ \t]*\[/.test(trimEcmaScript(condition))) {
      return { status: 'unchecked', note: 'Use /nat or expressions: native. This condition will be withheld in default COBOL mode.' } as const;
    }
    const reason = verdict?.status === 'refused' ? parsed.reason + ' ' + verdict.reason : parsed.reason;
    return { status: 'refused', reason } as const;
  }
  return verdict;
}

export const CobolAdapterPolicy = {
  name: 'cobol',
  programOutput: {
    isAdapterLine: isLldbAdapterOutputLine,
    isFatalErrorLine: isCobolFatalErrorLine,
  },
  // The shim forwards `noDebug` to CodeLLDB untouched, so the measured
  // CodeLLDB behaviour applies (issue #746): `initialized` still arrives,
  // breakpoint requests are refused with "Not supported in noDebug mode",
  // the launch response waits for configurationDone, the program runs.
  honoursNoDebug: true,
  // `{WS-NAME}` is interpolated by the shim at the stop (its COBOL evaluator,
  // `/nat` for C expressions), which then resumes; the engine never sees a
  // logMessage — CodeLLDB's own interpolation aborts on a COBOL name. A field
  // that is not COBOL data, however, the shim sends to CodeLLDB as an
  // `evaluate` at every hit (`router.ts` `evaluateForLog`), so a field in the
  // pinned engine's evaluate abort set withholds the logpoint (issue #1487).
  // A breakpoint `condition` over COBOL data names is evaluated by the shim
  // (#1534) and never reaches CodeLLDB; only a native condition (`/nat`,
  // `/py`, or any condition under `expressions: native`) is forwarded,
  // trimmed (`breakpoint-table.ts` `targetFor`), and honours `expressions`,
  // so only those carry the CodeLLDB 1.12.3 panic guard (issues #1358, #1487).
  logpoints: {
    supported: true,
    grammar: 'cobol',
    category: 'console',
    honoursCondition: true,
    hold: 'shim',
    toWire: bp => ({
      ...toSourceBreakpoint(bp),
      ...(bp.id && bp.logMessage !== undefined && { mcpBreakpointId: bp.id })
    }),
    validate: (logMessage, condition, checker, gate) =>
      validateCobolBreakpoint(logMessage, condition, checker, gate, validateCondition),
    validateCondition,
    withholdFromWire: (bp, gate) => withholdCobolBreakpointFromWire(bp, gate),
    // The shim forwards every `evaluate` that is not COBOL data to CodeLLDB
    // unchanged (`router.ts` `onEvaluate`), so the engine's evaluate abort set
    // is refused before it reaches the shim (issue #1487).
    withholdExpressionFromWire: (request, gate) =>
      withholdLldbExpressionFromWire(request, gate, { allowsExpressionsOverride: true }),
  },
  // The shim forwards `threads` to CodeLLDB unchanged, so the engine's running
  // dummy `{0, ""}` reaches this connection (issue #1643).
  threadPlaceholders: LLDB_THREAD_PLACEHOLDERS,
  // Intentionally omits `oneSourceBreakpointPerLine` (issue #1593): unlike direct
  // CodeLLDB consumers (cpp, rust), the COBOL shim's `BreakpointTable` deduplicates
  // same-line client entries into one engine breakpoint per line and evaluates every
  // logpoint and COBOL condition itself, preventing CodeLLDB's collapse/orphan bug.
  // Paragraph, section and PROGRAM-ID names are resolved by the shim to a
  // source breakpoint on the range's first statement (cobc emits them as C
  // labels, which LLDB cannot bind by name); a C symbol still binds natively.
  supportsFunctionBreakpoints: true,
  // A paragraph in a `-m` module the loader has not loaded yet is resolved to its
  // source line at once but binds (CodeLLDB re-verifies it) when the module loads,
  // like every breakpoint in such a module (R13): not a launch warning.
  functionBreakpointsBindLate: true,
  supportsReverseStartDebugging: false,
  childSessionStrategy: 'none',
  buildChildStartArgs: () => {
    throw new Error('CobolAdapterPolicy does not support child sessions');
  },
  isChildReadyEvent: (evt): boolean => {
    return evt?.event === 'initialized';
  },

  normalizeStopReason: normalizeLldbStopReason,
  normalizeBreakpointAnswer: normalizeLldbBreakpoint,
  describeUnboundBreakpoint: describeLldbUnboundBreakpoint,
  shouldSuppressOutputEvent: lldbShouldSuppressOutputEvent,

  filterStackFrames: filterCobolStackFrames,
  isInternalFrame: isCobolInternalFrame,
  // The engine is CodeLLDB: a `@symbol` frame is native code without debug
  // info, not a source map (issue #816).
  describeUnresolvedSource: describeLldbUnresolvedSource,

  extractLocalVariables: extractCobolLocalVariables,

  getLocalScopeName: (): string[] => [...COBOL_SCOPE_NAMES],

  getDapAdapterConfiguration: () => {
    return {
      type: 'lldb'
    };
  },

  resolveExecutablePath: (providedPath?: string) => {
    if (providedPath) {
      return providedPath;
    }
    // Defer to the adapter: cobc is only needed for source launch, CodeLLDB
    // comes from the vendored tree / CODELLDB_PATH / platform packages.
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

  shouldQueueCommand: () => lldbCommandHandling('COBOL/CodeLLDB adapter does not queue commands'),

  createInitialState: createLldbInitialState,
  updateStateOnCommand: updateLldbStateOnCommand,
  updateStateOnEvent: updateLldbStateOnEvent,
  isInitialized: isLldbInitialized,
  isConnected: isLldbConnected,

  matchesAdapter: matchesCobolShimCommand,

  getInitializationBehavior: () => {
    return {
      // CodeLLDB emits 'initialized' only after launch/attach (see cpp);
      // the shim does not change that ordering.
      sendAttachBeforeInitialized: true,
      // One filter, implemented by the shim as a function breakpoint on
      // libcob's exported `cob_runtime_error` — every runtime check
      // (subscript, ODO, reference modification, non-numeric data) calls it
      // right before the abort, so the stop lands with the offending
      // paragraph one frame up. STOP RUN never reaches it. Uncaught and all
      // presets are the same because COBOL has no catch semantics here.
      exceptionFilters: {
        uncaught: [COBOL_RUNTIME_ERROR_FILTER],
        all: [COBOL_RUNTIME_ERROR_FILTER]
      },
      defaultExceptionBreakMode: 'uncaught'
    };
  },

  getDapClientBehavior: getLldbDapClientBehavior,

  // The shim fronts CodeLLDB, so an attach carries the same Windows detach
  // hazard as cpp (issue #763).
  getAttachBehavior: () => getLldbAttachBehavior(),

  // A program or copybook binds through a prebuilt executable the launch runs
  // (issue #950), which nothing rebuilds. Not the adapter's own build (keyed
  // by the sources' content, so current by construction — see
  // runsAdapterBuild), and not under cobcrun, whose program is GnuCOBOL's
  // loader rather than the user's module — the module's own file is not in
  // the launch config, so nothing is named.
  generatedFileCandidates: (info: GeneratedFileContext): GeneratedFileCandidate[] | undefined =>
    launchesUnderCobcrun(info) || runsAdapterBuild(info) ? undefined : lldbGeneratedFileCandidates(info, COBOL_SOURCE_EXTENSIONS),

  getAdapterSpawnConfig: (payload, platform: NodeJS.Platform = process.platform, arch: NodeJS.Architecture = process.arch) =>
    buildLldbSpawnConfig(payload, platform, arch)
} satisfies AdapterPolicy;
