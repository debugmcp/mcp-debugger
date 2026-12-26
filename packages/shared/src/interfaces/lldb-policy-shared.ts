/**
 * CodeLLDB-generic policy helpers shared by every LLDB-backed adapter policy
 * (rust, cpp, cobol). These encode engine-level quirks — they are identical for any
 * language debugged through CodeLLDB, so the policies compose them instead
 * of copy-pasting (issue #325).
 */
import type { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import type {
  AdapterSpawnConfig,
  AdapterSpawnPayload,
  AdapterSpecificState,
  CommandHandling,
  EngineExpressionRequest,
  EngineWireUnchecked,
  GeneratedFileCandidate,
  GeneratedFileContext,
  LocalVariableExtraction,
  LogMessageChecker,
  LogMessageVerdict,
  LogpointGateContext,
  StopReasonContext,
  UnboundBreakpointContext,
  UnresolvedSourceContext
} from './adapter-policy.js';
import { emptyLocalVariableExtraction, extractionFromScope } from './adapter-policy.js';
import type { StackFrame, Variable } from '../models/index.js';
import type { DapClientBehavior, DapClientContext, ReverseRequestResult } from './dap-client-behavior.js';
import {
  CODELLDB_LOGPOINT_PORT_VERSION,
  checkCodeLldbEvaluate,
  checkCodeLldbPreparedExpression,
  codelldbConditionParserInput,
  codelldbEvaluatePreparerInput,
  codelldbFormattedParserInput,
  evaluateCodeLldbCondition,
  evaluateCodeLldbLogpoint,
  extractCodeLldbLogpointFields,
  resolveCodeLldbEvaluateDispatch,
  resolveCodeLldbExpressionMode,
  type CodeLldbEvaluateFailure,
  type CodeLldbExpressionMode,
  type CodeLldbExpressionType
} from '../utils/codelldb-logpoint.js';
import { checkCodeLldbNesting, type CodeLldbEngineHost } from '../utils/codelldb-nesting.js';
import { clipUtf16 } from '../utils/engine-text.js';
import { cobolLogMessageFields } from '../utils/cobol-logpoint.js';
import { parseCobolBreakpointCondition } from './cobol-breakpoint-condition.js';
import { resolveCommand } from '../utils/tool-lookup.js';

/**
 * CodeLLDB exposes the location count only in the DAP message (#1514).
 * Match the complete zero-count answer, leaving other diagnostics untouched.
 * Keep the id so a later breakpoint event can report a binding.
 */
const ZERO_LOCATIONS = 'Resolved locations: 0';

export function normalizeLldbBreakpoint<T extends { verified: boolean; message?: string; locationFound?: boolean }>(
  answer: T
): T & { locationFound?: boolean } {
  if (answer.message !== ZERO_LOCATIONS) return answer;
  // The COBOL shim may already have reconciled this answer before forwarding it.
  return { ...answer, verified: false, locationFound: answer.locationFound ?? answer.verified };
}

export function describeLldbUnboundBreakpoint(info: UnboundBreakpointContext): string | undefined {
  if (info.outcome !== 'unverified' || info.message !== ZERO_LOCATIONS) return undefined;
  const target = info.functionBreakpoint ? 'function' : 'line';
  const explanation = info.locationFound
    ? `CodeLLDB found this ${target}, but it has no address in the running process yet. The breakpoint cannot stop there until CodeLLDB resolves the address.`
    : 'CodeLLDB has not found a location for this breakpoint yet.';
  return explanation + (info.attachMode ? " This can mean the debugger cannot read the process's memory." : '');
}

/** CodeLLDB names the locals scope "Local" or "Locals" depending on version. */
export const LLDB_LOCAL_SCOPE_NAMES = ['Local', 'Locals'] as const;

/**
 * Where a CodeLLDB-debugged source binds (issue #950): the binary the launch
 * runs, whose DWARF the breakpoint resolves through. Known only once the
 * transform has named it — for a source launch that is the binary the
 * adapter just built (fresh, so the core finds nothing to say), for a
 * prebuilt launch the executable as given, which nothing rebuilds.
 * `sourceExtensions` is the language's own set (lower-case, dotted): a header
 * or copybook counts as much as a program file, which is exactly the gap the
 * adapters' single-source rebuild checks leave open. A program that is itself
 * a source has not been turned into a binary, and a toolchain source
 * (`isLldbToolchainSource`) is not built into the program: nothing to compare
 * against in either case.
 */
export function lldbGeneratedFileCandidates(
  info: GeneratedFileContext,
  sourceExtensions: ReadonlySet<string>
): GeneratedFileCandidate[] | undefined {
  const program = info.program;
  if (program === undefined || program.length === 0) {
    return undefined;
  }
  if (!sourceExtensions.has(path.extname(info.sourcePath).toLowerCase())) {
    return undefined;
  }
  if (sourceExtensions.has(path.extname(program).toLowerCase()) || isLldbToolchainSource(info.sourcePath)) {
    return undefined;
  }
  return [{ path: program, linkedBy: 'launch' }];
}

/**
 * Three CodeLLDB stop-reason quirks are normalized here:
 *
 * 1. A user-initiated pause is reported as reason 'exception': POSIX
 *    delivers it via SIGSTOP; Windows via DebugBreakProcess, whose
 *    injected break-in thread raises EXCEPTION_BREAKPOINT 0x80000003
 *    (issue #275). Map both back to 'pause'. A post-attach pause may carry
 *    any platform-specific exception detail, so its generation-scoped
 *    intent is authoritative; public pauses retain the narrower Windows
 *    detail checks so coincident real exceptions are not mislabeled.
 *    An attach's own initial stop is the same break-in with no intent to
 *    lean on (issue #817): CodeLLDB stops the target itself when the attach
 *    did not opt out of stopOnEntry, so the session layer never arms a pause,
 *    and the stopped event (measured: `{allThreadsStopped, description:
 *    "Exception 0x80000003 encountered at address 0x…", reason: "exception",
 *    threadId}`) even precedes the attach response. That first stop of an
 *    attach that asked to stop is 'pause' too — gated on the break-in code,
 *    so a real __debugbreak() met first by an attach that opted out stays an
 *    exception. (Measured on Windows; the POSIX shape of this stop is not
 *    pinned yet — a SIGSTOP would fall under the first rule.)
 *
 * 2. An exception-filter hit (rust_panic, cpp_throw) is reported as reason
 *    'breakpoint' because CodeLLDB implements filters as internal
 *    breakpoints (issue #260). Live capture (CodeLLDB 1.11.8, re-captured
 *    unchanged on 1.12.3 / LLDB 22.1.8, #1049): the stopped body is only
 *    {allThreadsStopped, hitBreakpointIds, reason, threadId} — no
 *    description/text to match on — so the discriminator is that the hit
 *    ids are disjoint from every user-set breakpoint id. Both sides must
 *    be known: no hitBreakpointIds (e.g. a step completion mislabeled as
 *    'breakpoint', the issue #255 trace) or no userBreakpointIds
 *    (incomplete bookkeeping) means keep the raw reason. The asymmetry is
 *    deliberate — a missed filter hit merely keeps the cosmetic
 *    'breakpoint' label, while a false 'exception' would mislead callers.
 *
 * 3. A function-breakpoint hit is also reported as plain 'breakpoint'
 *    (issue #302): CodeLLDB does not distinguish. When every hit id is a
 *    known function-breakpoint id, relabel to 'function breakpoint' —
 *    matching debugpy/delve, which send it natively. Mixed line+function
 *    hits keep 'breakpoint' (DAP convention: the plain reason wins).
 */
export function normalizeLldbStopReason(
  reason: string,
  body: DebugProtocol.StoppedEvent['body'] | undefined,
  context: StopReasonContext
): string | undefined {
  if (reason === 'breakpoint') {
    const hitIds = body?.hitBreakpointIds;
    if (!Array.isArray(hitIds) || hitIds.length === 0 || !context.userBreakpointIds) {
      return undefined;
    }
    const hitsUserBreakpoint = hitIds.some((id) => context.userBreakpointIds!.has(id));
    if (!hitsUserBreakpoint) {
      return 'exception';
    }
    if (
      context.functionBreakpointIds &&
      hitIds.every((id) => context.functionBreakpointIds!.has(id))
    ) {
      return 'function breakpoint';
    }
    return undefined;
  }
  if (reason !== 'exception') {
    return undefined;
  }
  const detail = `${body?.description ?? ''} ${body?.text ?? ''}`;
  if (/SIGSTOP/i.test(detail)) {
    return 'pause';
  }
  if (context.pauseSource === 'attach') {
    return 'pause';
  }
  // The attach's own initial stop (issue #817): first stop of an attach that
  // did not opt out of stopOnEntry, with no pause in flight, reported through
  // the Windows break-in code. (On POSIX a ptrace attach stops the target
  // with SIGSTOP, which the rule above would cover; that shape has not been
  // measured for this stop — the cpp attach e2e logs it off Windows.)
  if (
    context.sessionMode === 'attach' &&
    context.firstStop === true &&
    context.stopOnEntry === true &&
    !context.pausePending &&
    /0x80000003/i.test(detail)
  ) {
    return 'pause';
  }
  // Windows delivers a user-initiated pause via DebugBreakProcess: the
  // injected break-in thread raises EXCEPTION_BREAKPOINT (0x80000003),
  // which CodeLLDB reports as an exception stop (issue #275; captured
  // description: "Exception 0x80000003 encountered at address 0x…").
  // Gated on pausePending so a genuine __debugbreak()/int3 in user code
  // with no pause in flight stays an exception stop.
  if (context.pausePending && /0x80000003/i.test(detail)) {
    return 'pause';
  }
  if (context.pausePending && detail.trim() === '') {
    return 'pause';
  }
  return undefined;
}

/**
 * Extract local variables from the LLDB "Local"/"Locals" scope of the top
 * frame, filtering LLDB-internal names ($…, __…, _lldb…, _debug…) unless
 * includeSpecial is set.
 */
export function extractLldbLocalVariables(
  stackFrames: StackFrame[],
  scopes: Record<number, DebugProtocol.Scope[]>,
  variables: Record<number, Variable[]>,
  includeSpecial: boolean = false
): LocalVariableExtraction {
  if (!stackFrames || stackFrames.length === 0) {
    return emptyLocalVariableExtraction();
  }

  const topFrame = stackFrames[0];
  const frameScopes = scopes[topFrame.id];

  if (!frameScopes || frameScopes.length === 0) {
    return emptyLocalVariableExtraction();
  }

  const localScope = frameScopes.find((scope) =>
    (LLDB_LOCAL_SCOPE_NAMES as readonly string[]).includes(scope.name)
  );

  if (!localScope) {
    return emptyLocalVariableExtraction();
  }

  let localVars = variables[localScope.variablesReference] || [];

  if (!includeSpecial) {
    localVars = localVars.filter((v) => {
      const name = v.name;

      // Skip LLDB internal variables
      if (name.startsWith('$') || name.startsWith('__')) {
        return false;
      }

      // Skip debugger internal variables
      if (name.startsWith('_lldb') || name.startsWith('_debug')) {
        return false;
      }

      // A variable with no name is not one (issue #1131): CodeLLDB shows the
      // value a function returned after a step out, and for one that returns
      // nothing (Rust's `()`) the entry is nameless, typed `void`, and reads
      // `()` or `<Unable to determine byte size.>`. Nothing can address it.
      if (name === '') {
        return false;
      }

      return true;
    });
  }

  return extractionFromScope(localScope, localVars);
}

/**
 * Symbols LLDB synthesizes for stripped/unnamed code regions, e.g.
 * '___lldb_unnamed_symbol3688'. Frame names sometimes arrive with a leading
 * '@' (CodeLLDB renders source-less frames as '@symbol'), which is stripped
 * before matching.
 */
const LLDB_UNNAMED_SYMBOL_PATTERN = /^_*_lldb_unnamed_symbol/;

/** glibc internal aliases, e.g. '__GI___clock_nanosleep'. */
const GLIBC_INTERNAL_PATTERN = /^__GI_/;

/**
 * libc/runtime entry and thread plumbing — internal only when the frame also
 * lacks user source (see isLldbInternalFrame).
 */
const LIBC_RUNTIME_NAME_PATTERNS = [
  /^__libc_/,
  /^_start$/,
  /^__clone/,
  /^clone3?$/
];

/**
 * Common syscall wrappers that show up above user code in blocked/sleeping
 * threads. A user function may legitimately share one of these names, so
 * these only count as internal when the frame has no user source.
 */
const SYSCALL_WRAPPER_NAMES = new Set([
  'clock_nanosleep',
  'nanosleep',
  'usleep',
  'sleep',
  'poll',
  'ppoll',
  'epoll_wait',
  'epoll_pwait',
  'select',
  'pselect',
  'read',
  'write',
  'pread',
  'pwrite',
  'accept',
  'accept4',
  'recv',
  'recvfrom',
  'recvmsg',
  'send',
  'sendto',
  'sendmsg',
  'wait4',
  'waitpid',
  'futex_wait',
  'futex_wake',
  'sigwait',
  'sigtimedwait',
  'pause'
]);

/**
 * Windows CRT start-up, the kernel32/ntdll thread and wait plumbing, and
 * winpthreads — internal only when the frame also lacks user source (issue
 * #824). On Windows CodeLLDB reports these as '@symbol' frames without a
 * path; a user function that shares one of these names and has a workspace
 * path is kept, like the POSIX names above. `/^_*pthread_/` also covers
 * glibc's nptl frames — exported `pthread_*`, internal `__pthread_*` and,
 * since glibc 2.34, `___pthread_*` — whose source sits under './nptl/'.
 */
const WINDOWS_RUNTIME_NAME_PATTERNS = [
  /^w?(?:main|WinMain)CRTStartup$/,
  /^__tmainCRTStartup$/,
  /^__scrt_common_main(?:_seh)?$/,
  /^invoke_main$/,
  /^__acrt_/,
  /^BaseThreadInitThunk$/,
  /^RtlUserThreadStart$/,
  // The thread Windows injects for a debugger break-in (a pause lands here).
  /^Dbg(?:BreakPoint|UiRemoteBreakin)$/,
  /^(?:Nt|Zw)[A-Z]/,
  /^WaitFor(?:Single|Multiple)Objects?(?:Ex)?$/,
  /^Sleep(?:Ex)?$/,
  /^SleepConditionVariable(?:CS|SRW)$/,
  /^WaitOnAddress$/,
  /^_*pthread_/
];

/**
 * Source paths that mark a frame as non-user code: system library and header
 * roots (anchored — a project's own `lib/` folder is not one), glibc
 * build-tree paths (sysdeps/nptl), rustc's std sources, and — matched after
 * `\` is normalised to `/`, case-insensitively — the MSYS2 and MinGW-w64
 * system headers, the MSVC STL and the MSVC CRT source tree as its PDBs
 * record it (issue #824). Only consulted for name-matched frames — a plain
 * user frame that happens to live under /usr is never hidden by path alone.
 */
const SYSTEM_SOURCE_PATH_PATTERNS: readonly RegExp[] = [
  /^\/usr\/lib/,
  /^\/lib(?:64)?\//,
  /^\/usr\/include\//,
  /\.\.\/sysdeps\//,
  /^\.\/nptl\//,
  /\/rustc\//,
  /\/(?:mingw64|mingw32|ucrt64|clang64|clangarm64)\/include\//i,
  /\/(?:x86_64|i686|aarch64)-w64-mingw32\/include\//i,
  /\/VC\/Tools\/MSVC\//i,
  /\/vctools\//i,
  /\/Windows Kits\//i
];

function isSystemOrMissingSource(file: string | undefined): boolean {
  if (!file || file === '<unknown_source>') {
    return true;
  }
  // A frame CodeLLDB could not resolve arrives as `source: {name: '@symbol',
  // sourceReference: N}` with no path, and the anchor resolver carries that
  // label into `file` — it is a symbol, not a source (issue #824).
  if (file.startsWith('@')) {
    return true;
  }
  const normalized = file.replace(/\\/g, '/');
  return SYSTEM_SOURCE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Sources that are the toolchain's, not the program's (issue #950): the
 * system headers and libc build trees the frame filter knows, plus the Rust
 * sysroot's std sources (`<sysroot>/lib/rustlib/src/rust`, a `~/.rustup`
 * toolchain, the remapped `/rustc/<hash>/` form), cargo registry and git
 * checkouts, and GCC's own include trees. A step that lands in one compares
 * nothing: such a file is newer than every binary after a toolchain update,
 * and no rebuild of the program can clear it. Declared after
 * SYSTEM_SOURCE_PATH_PATTERNS, which it extends.
 */
const TOOLCHAIN_SOURCE_PATH_PATTERNS: readonly RegExp[] = [
  ...SYSTEM_SOURCE_PATH_PATTERNS,
  /\/\.rustup\/toolchains\//,
  /\/lib\/rustlib\/src\/rust\//,
  /\/\.cargo\/(?:registry|git)\//,
  /\/lib\/gcc\//
];

/** Whether a source path lies in a toolchain tree rather than the program's own sources (issue #950). */
export function isLldbToolchainSource(file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  return TOOLCHAIN_SOURCE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Classify an LLDB stack frame as debugger/libc/runtime-internal (issue
 * #369). Two rule classes:
 *
 * 1. Pure-name rules — LLDB-synthesized unnamed symbols and glibc '__GI_'
 *    aliases are internal regardless of source (they never carry user
 *    source anyway).
 * 2. Name+source rules — libc runtime plumbing, syscall wrappers and the
 *    Windows CRT / NT / winpthreads equivalents (issue #824) are internal
 *    only when the frame ALSO has no user source (absent, '<unknown_source>',
 *    a CodeLLDB '@symbol' label, or a system path). A user function named
 *    e.g. 'nanosleep' or 'Sleep' with workspace source is kept.
 */
export function isLldbInternalFrame(frame: StackFrame): boolean {
  // CodeLLDB renders source-less frames as '@symbol' — strip the sigil.
  const name = (frame.name ?? '').replace(/^@/, '');

  if (LLDB_UNNAMED_SYMBOL_PATTERN.test(name) || GLIBC_INTERNAL_PATTERN.test(name)) {
    return true;
  }

  const nameMatches =
    LIBC_RUNTIME_NAME_PATTERNS.some((pattern) => pattern.test(name)) ||
    SYSCALL_WRAPPER_NAMES.has(name) ||
    // glibc's own alias of a wrapper: `__nanosleep`, `__clock_nanosleep`,
    // `__poll` (issue #1131).
    (name.startsWith('__') && SYSCALL_WRAPPER_NAMES.has(name.slice(2))) ||
    WINDOWS_RUNTIME_NAME_PATTERNS.some((pattern) => pattern.test(name));
  return nameMatches && isSystemOrMissingSource(frame.file);
}

/**
 * Filter LLDB stack frames through isLldbInternalFrame. Deliberately no
 * empty-result fallback here — the central guarantee in
 * session-manager-data (issue #346) restores the top frame when every
 * frame is internal, and duplicating it would mask that annotation.
 */
export function filterLldbStackFrames(frames: StackFrame[], includeInternals: boolean): StackFrame[] {
  if (includeInternals) {
    return frames;
  }
  return frames.filter((frame) => !isLldbInternalFrame(frame));
}

/**
 * What an unresolvedSource frame is under CodeLLDB (issue #816). The usual
 * case is a frame without debug info, which CodeLLDB reports as `@symbol` with
 * a non-zero sourceReference and no path (measured on a Windows attach:
 * `{name: '@NtWaitForSingleObject', sourceReference: 1004}`) — system
 * libraries, the CRT start-up, the Windows break-in thread. The other case is
 * a paused frame the display filter kept whose source is a relative build
 * path (glibc's `../sysdeps/…`, issue #672): it has debug info, the file is
 * just not on this host. Nothing is source-mapped in either, so the js-debug
 * remedy does not apply; the program's own frames carry a full path. Shared
 * by the rust, cpp and cobol policies.
 */
export function describeLldbUnresolvedSource(info: UnresolvedSourceContext): string {
  const plural = info.count !== 1;
  const allSymbolic = info.files.length > 0 && info.files.every((file) => file.startsWith('@'));
  if (allSymbolic) {
    return (
      `${plural ? 'They are native frames' : 'It is a native frame'} without debug info (system libraries, ` +
      "CRT start-up) that CodeLLDB names by symbol; the program's own frames are the ones with a file path."
    );
  }
  return (
    `${plural ? 'They are frames' : 'It is a frame'} whose source CodeLLDB could not place on this host — ` +
    'native code it names by symbol (@…), or a runtime built elsewhere whose relative path (../sysdeps/…) is ' +
    "not present here; the program's own frames are the ones with a full path."
  );
}

/**
 * LLDB's own DWARF-parser diagnostics (issue #361). MinGW/g++-generated
 * debug info routinely trips LLDB's DWARF parser into printing multi-line
 * "error: ..." spew on stderr ("DIE has DW_AT_ranges ... range extraction
 * failed", "DW_TAG_member '...' refers to type ... which extends beyond the
 * bounds ..."), even though debugging then works perfectly. These are
 * adapter internals, not debuggee output — filter them out of the captured
 * output buffer the same way 'telemetry' events are.
 *
 * Patterns are anchored on DWARF-specific tokens (DIE / DW_AT_ / DW_TAG_ /
 * "please file a bug") so genuine program stderr containing the word
 * "error:" is never eaten.
 */
const LLDB_DWARF_NOISE_PATTERNS: RegExp[] = [
  // "error: <module> [0x...]: DIE has DW_AT_ranges(...) attribute, but ..."
  /^error:\s+.*\bDIE\b.*\bDW_AT_/,
  // "error: <module> 0x...: DW_TAG_member '...' refers to type ... which extends beyond the bounds ..."
  /^error:\s+.*\bDW_TAG_\w+\b/,
  // Generic DWARF diagnostic shape: "error: <module> 0x...: ... DW_AT_..."
  /^error:\s+\S+.*\bDW_(AT|TAG|FORM)_\w+/,
  // Continuation lines of the multi-line DIE diagnostic (LLDB wraps it; the
  // pieces can arrive trimmed or even as separate line-buffered events)
  /\bplease file a bug and attach the file\b/,
  /^start of this error message$/,
  /\brange extraction failed\b/,
  /\binvalid range list offset\b/,
  /\bextends beyond the bounds of 0x[0-9a-f]+\b/
];

/**
 * CodeLLDB's own console housekeeping (issue #1038): the console-mode banner,
 * the markers around its command scripts, the launch lines and the attach
 * line. They arrive as `console` output events ahead of any program output,
 * so they consumed the get_output cursor and read as the program's own.
 * Measured on a COBOL and a C++ launch (Windows and Linux) and a C++ attach
 * by PID, line for line. Anchored on the full line shape so a program's own
 * "Launching rockets" survives; the engine's "Process exited with code N."
 * stays — the worker reads the exit code from it — and so does its
 * "Stop reason: …" break-in report, which is on stderr and says something.
 * Console only: the same text on stdout or stderr is the program's.
 */
const LLDB_CONSOLE_HOUSEKEEPING_PATTERNS: RegExp[] = [
  /^Console is in '\w+' mode, prefix \w+ with '.+'\.$/,
  /^Executing script: \w+$/,
  /^Launching: .+$/,
  /^Launched process \d+ from '.+'$/,
  /^Attached to process \d+$/
];

/**
 * Suppress a DAP output event when it is purely LLDB DWARF-parser noise
 * (stderr or console), or purely CodeLLDB console housekeeping (console
 * only). Multi-line events are dropped only when EVERY non-empty line matches
 * a noise pattern — mixed content always passes through untouched (never
 * partially rewritten).
 */
export function lldbShouldSuppressOutputEvent(category: string, text: string): boolean {
  if (category !== 'stderr' && category !== 'console') {
    return false;
  }
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) {
    return false;
  }
  const patterns = category === 'console'
    ? [...LLDB_DWARF_NOISE_PATTERNS, ...LLDB_CONSOLE_HOUSEKEEPING_PATTERNS]
    : LLDB_DWARF_NOISE_PATTERNS;
  return lines.every((line) => patterns.some((pattern) => pattern.test(line)));
}

const LLDB_STDERR_STOP_REASON_LINE = /^Stop reason: .+$/;

/**
 * CodeLLDB writes `Stop reason: signal SIGABRT` (and similar stop summaries) to
 * `stderr` as the process ends on POSIX (measured on Linux, issue #1277). Kept
 * in `get_output` (see `lldbShouldSuppressOutputEvent`), excluded from a
 * non-zero exit's `outputTail` by all three CodeLLDB-backed policies.
 */
export function isLldbAdapterOutputLine(category: 'stdout' | 'stderr', line: string): boolean {
  return category === 'stderr' && LLDB_STDERR_STOP_REASON_LINE.test(line);
}

/**
 * CodeLLDB's lang_support/__init__.py prints this when a language module's
 * init throws — for Rust, typically because `rustc --print=sysroot` is not
 * available to locate the formatter scripts (issue #441). The session keeps
 * working, but &str/String/collection values render as raw LLDB structures.
 * 1.11.8 says "Failed to initialize language support for rust"; 1.12.3's
 * reworked loader says "Could not locate Rust toolchain" (issue #1049) —
 * the same degradation, measured in the Docker image with no rustc and
 * CODELLDB_RUST_SYSROOT cleared.
 */
const LLDB_RUST_LANG_SUPPORT_FAILURE =
  /Failed to initialize language support for rust|Could not locate Rust toolchain/i;

/**
 * Annotate a DAP output event that signals CodeLLDB failed to load its Rust
 * language support, so the degraded value rendering is attributable instead
 * of reading as a debugger bug. Returns undefined for everything else.
 */
export function lldbAnnotateOutputEvent(category: string, text: string): string | undefined {
  if (category !== 'stderr' && category !== 'console') {
    return undefined;
  }
  if (!LLDB_RUST_LANG_SUPPORT_FAILURE.test(text)) {
    return undefined;
  }
  return (
    'Rust type summaries are unavailable for this session: CodeLLDB could not load the ' +
    'Rust formatter scripts (no rustc on PATH and no valid CODELLDB_RUST_SYSROOT). ' +
    'String/&str/Vec values will render as raw LLDB structures. Set CODELLDB_RUST_SYSROOT ' +
    "to a directory whose lib/rustlib/etc contains the Rust toolchain's LLDB formatters, " +
    'or install rustc.'
  );
}

/**
 * Validate that a CodeLLDB binary exists and answers --version with output
 * containing 'codelldb'.
 */
export async function validateCodeLLDBExecutable(codelldbPath: string): Promise<boolean> {
  // Import fs/spawn dynamically to avoid issues in browser environments
  const fs = await import('fs/promises');
  const { spawn } = await import('child_process');

  try {
    await fs.access(codelldbPath, fs.constants.F_OK);

    return new Promise((resolve) => {
      const child = spawn(resolveCommand(codelldbPath), ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let output = '';
      child.stdout?.on('data', (data) => {
        output += data.toString();
      });

      child.on('error', () => resolve(false));
      child.on('exit', (code) => {
        resolve(code === 0 && output.includes('codelldb'));
      });
    });
  } catch {
    return false;
  }
}

/** Command-shape match for CodeLLDB spawns (legacy language-less fallback). */
export function matchesLldbAdapterCommand(adapterCommand: { command: string; args: string[] }): boolean {
  const commandStr = adapterCommand.command.toLowerCase();
  const argsStr = adapterCommand.args.join(' ').toLowerCase();

  return commandStr.includes('codelldb') ||
         commandStr.includes('lldb-server') ||
         argsStr.includes('codelldb') ||
         argsStr.includes('lldb');
}

/**
 * Spawn configuration for CodeLLDB: use the adapter-built command verbatim
 * when present, otherwise fall back to the shared vendored tree in
 * @debugmcp/codelldb-common. Windows only (issue #223): CodeLLDB's console
 * mode performs no stdio redirection, and unlike POSIX (where LLDB holds the
 * debuggee's stdio pipes and CodeLLDB emits DAP output events from the
 * STDOUT/STDERR process broadcasts), LLDB on Windows lets the debuggee
 * inherit the adapter process's pipes. Forward those as output events there;
 * on POSIX the channels are exclusive, so this stays off to avoid noise.
 * CodeLLDB outlives the debuggee and holds those pipes open until the session
 * ends, which the forwarding is told so that a program's exit is not held
 * back waiting for a close that only teardown brings (issue #856).
 */
export function buildLldbSpawnConfig(
  payload: AdapterSpawnPayload,
  platform: NodeJS.Platform = process.platform,
  _arch: NodeJS.Architecture = process.arch
): AdapterSpawnConfig {
  const forwardStdio = platform === 'win32' ? { adapterOutlivesDebuggee: true } : undefined;

  // If a custom adapter command was provided, use it directly
  if (payload.adapterCommand) {
    return {
      mode: 'spawn',
      command: payload.adapterCommand.command,
      args: payload.adapterCommand.args,
      host: payload.adapterHost,
      port: payload.adapterPort,
      logDir: payload.logDir,
      env: payload.adapterCommand.env,
      forwardStdio
    };
  }

  // Otherwise, the CodeLLDB the adapter resolved
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`Unsupported platform: ${platform}`);
  }

  // The adapter resolves CodeLLDB and hands the path in. There is no fallback to a path under
  // the working directory: that directory may not be ours, and what is found is run.
  const codelldbPath = payload.executablePath;
  if (!codelldbPath) {
    throw new Error('CodeLLDB executable path was not resolved for this launch');
  }

  // CodeLLDB is spawned with TCP port for DAP communication
  return {
    mode: 'spawn',
    command: codelldbPath,
    args: [
      '--port', String(payload.adapterPort)
    ],
    host: payload.adapterHost,
    port: payload.adapterPort,
    logDir: payload.logDir,
    env: {
      ...process.env,
      // Windows specific: enable native PDB reader
      ...(platform === 'win32' ? { LLDB_USE_NATIVE_PDB_READER: '1' } : {})
    },
    forwardStdio
  };
}

/** CodeLLDB processes commands immediately — no queueing. */
export function lldbCommandHandling(reason: string): CommandHandling {
  return {
    shouldQueue: false,
    shouldDefer: false,
    reason
  };
}

export function createLldbInitialState(): AdapterSpecificState {
  return {
    initialized: false,
    configurationDone: false
  };
}

export function updateLldbStateOnCommand(command: string, _args: unknown, state: AdapterSpecificState): void {
  if (command === 'configurationDone') {
    state.configurationDone = true;
  }
}

export function updateLldbStateOnEvent(event: string, _body: unknown, state: AdapterSpecificState): void {
  if (event === 'initialized') {
    state.initialized = true;
  }
}

export function isLldbInitialized(state: AdapterSpecificState): boolean {
  return state.initialized;
}

export function isLldbConnected(state: AdapterSpecificState): boolean {
  // LLDB adapters are connected once initialized
  return state.initialized;
}

/** Minimal DAP client behavior — CodeLLDB uses no child sessions. */
export function getLldbDapClientBehavior(): DapClientBehavior {
  return {
    // No reverse requests expected; acknowledge runInTerminal defensively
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
}

/**
 * Attach-mode tweaks shared by the CodeLLDB-backed policies (issue #763).
 *
 * On Windows, LLDB's ProcessWindows::DoDetach (since LLVM PR 115712) calls
 * TargetThreadWindows::DoResume() on every thread before
 * DebugActiveProcessStop, and DoResume sets the x86 trap flag whenever the
 * thread's temporary resume state is still eStateStepping — which a completed
 * `next`/`stepIn` leaves behind, since only Thread::ShouldResume recomputes
 * it. The detached thread then takes a single-step exception with no debugger
 * attached and the process exits with STATUS_SINGLE_STEP (0x80000004).
 * Measured on Windows 11 / CodeLLDB 1.11.8: step_over → detach and step_into
 * → detach kill the target every time; step_over → continue → detach, and a
 * detach with no step, leave it running. A DAP continue ahead of the
 * disconnect is the fix on the debugger's own terms (`resumeBeforeDetach`);
 * the ptrace-based Linux/macOS plugins have no such resume loop, so the
 * request stays win32-only. Still required on CodeLLDB 1.12.3 / LLDB 22.1.8
 * (#1049): with the resume switched off, the cpp attach smoke's
 * step-then-detach case exits the target with 0x80000004 as before.
 */
export function getLldbAttachBehavior(
  platform: NodeJS.Platform = process.platform
): { resumeBeforeDetach: boolean; resumeBeforeDetachReason?: string } {
  if (platform !== 'win32') {
    return { resumeBeforeDetach: false };
  }
  return {
    resumeBeforeDetach: true,
    resumeBeforeDetachReason:
      'on Windows, CodeLLDB detaching a thread whose last resume was a step ends the process with STATUS_SINGLE_STEP (0x80000004)'
  };
}

/**
 * Disclosure attached when the resolved CodeLLDB engine's version is unknown
 * or differs from the pinned `1.12.3` port (issue #1358). The policy never
 * probes the filesystem itself: the adapter layer resolves the binary and
 * reads its `version.json` / VSIX manifest via `getCodeLLDBVersion()`.
 */
export function codelldbVersionUncheckedNote(resolvedVersion: string | null | undefined): string {
  const found =
    typeof resolvedVersion === 'string' && resolvedVersion.length > 0
      ? resolvedVersion
      : 'unknown';
  return (
    `Not checked (resolved CodeLLDB version is ${found}; this guard models CodeLLDB ` +
    `${CODELLDB_LOGPOINT_PORT_VERSION}); sent as written.`
  );
}

/**
 * Prefix stamped on `Breakpoint.message` / `FunctionBreakpoint.message` by the
 * DAP-write funnel (`EngineWireFunnel`) when a breakpoint is withheld from
 * CodeLLDB 1.12.3 rather than sent over the wire (issue #1358).
 */
export const WITHHELD_BREAKPOINT_PREFIX = 'Withheld (not sent to ';

/** Whether a breakpoint's stored `message` is a wire-funnel withholding explanation. */
export function isWithheldBreakpointMessage(message: string | undefined): boolean {
  return typeof message === 'string' && message.startsWith(WITHHELD_BREAKPOINT_PREFIX);
}

/** Format the stored `Breakpoint.message` / `FunctionBreakpoint.message` for a withheld CodeLLDB 1.12.3 record. */
export function formatLldbWithheldReason(reason: string): string {
  return `${WITHHELD_BREAKPOINT_PREFIX}CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}): ${reason}`;
}

/**
 * Early-feedback disclosure attached on pre-launch C/C++ `set_breakpoint` when
 * a field or condition makes CodeLLDB 1.12.3 abort under the default `'simple'`
 * expression mode (issue #1358): tells the caller the exact aborting field and
 * working form now, and states that the wire funnel will withhold it at launch
 * or attach unless `'expressions'` is set to `'native'` or `'python'`.
 */
export function formatCppPrelaunchDeferredNote(
  failureReason: string,
  kind: 'logpoint' | 'breakpoint'
): string {
  return (
    `Under CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}'s default 'simple' expression mode, ` +
    `${failureReason} This ${kind} will be withheld at launch or attach unless 'expressions' is set to 'native' or 'python'.`
  );
}

export interface LldbPolicyGuardOptions {
  supportsNativeExpressions: boolean;
  allowsExpressionsOverride: boolean;
  /** COBOL: the shim trims a condition with ECMAScript's `trim` before CodeLLDB trims it with Rust's (issue #1487). */
  shimTrimsCondition?: boolean;
}

/**
 * `AdapterPolicy.logpoints.validate` shared by Rust and C/C++ (issue #1358).
 * Early convenience feedback on top of the wire-funnel enforcement: refuses at
 * once when `backendVersion === '1.12.3'` and the expression mode is known (or
 * the failure is mode-independent), and explains pre-launch C/C++ withholding
 * when the session's `expressions` mode is not yet known.
 */
/**
 * The nesting guard (issue #1487, Gemini adversarial review, Major 1): a text
 * a parser of the pinned engine descends into deeper than its main-thread
 * stack holds on the host the engine runs on (`checkCodeLldbNesting`).
 */
type NestingOutcome = { readonly refused: string } | { readonly unchecked: string } | undefined;

type ParserInput = { readonly parser: CodeLldbExpressionType; readonly text: string } | undefined;

function quotedForNesting(text: string): string {
  return JSON.stringify(text.length > 80 ? clipUtf16(text, 80) + '…' : text);
}

function nestingDepthText(depth: number): string {
  // Weighted levels: one decimal is enough to compare with the limit.
  return String(Math.floor(depth * 10) / 10);
}

function nestingOutcome(what: string, inputs: readonly ParserInput[], host: CodeLldbEngineHost | undefined): NestingOutcome {
  let unchecked: NestingOutcome;
  for (const input of inputs) {
    if (input === undefined || input.parser === 'python') continue;
    const verdict = checkCodeLldbNesting(input.text, input.parser, host);
    if (verdict.status === 'refused') {
      return {
        refused:
          `${what} ${quotedForNesting(input.text)} nests ${nestingDepthText(verdict.depth)} levels deep (a level is a ${verdict.unit}; ` +
          `other constructs count as the share of the stack they take): CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} overflows its stack ` +
          `at this nesting depth on ${verdict.host} (its ${input.parser === 'native' ? 'native' : 'Simple'} parser aborted the engine ` +
          `at ${verdict.firstAbort} levels there), and the limit is ${verdict.limit}; nest it less deeply.`
      };
    }
    if (verdict.status === 'unchecked' && unchecked === undefined) {
      unchecked = {
        unchecked:
          `Not checked: ${what} nests ${nestingDepthText(verdict.depth)} levels deep (a level is a ${verdict.unit}), and how deep ` +
          `CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} can nest before its stack overflows was not measured on ` +
          `${verdict.host ?? 'this engine\'s host'}; sent as written.`
      };
    }
  }
  return unchecked;
}

/** A refusal among `outcomes` if there is one, else the first note: a note never hides a refusal. */
function strongest(...outcomes: NestingOutcome[]): NestingOutcome {
  return outcomes.find((o) => o !== undefined && 'refused' in o) ?? outcomes.find((o) => o !== undefined);
}

/** Each logpoint field's parser input under `defaultType`. */
function logpointParserInputs(logMessage: string, defaultType: CodeLldbExpressionType): ParserInput[] {
  return extractCodeLldbLogpointFields(logMessage).map((field) => codelldbFormattedParserInput(field, defaultType));
}

/**
 * The nesting verdict at `set_breakpoint` (the validate path): before the run's
 * `expressions` mode is known an unprefixed text may reach either parser, so a
 * refusal under both is a refusal and one under either is a note.
 */
function nestingVerdict(
  defaultType: CodeLldbExpressionMode,
  host: CodeLldbEngineHost | undefined,
  outcomeFor: (type: CodeLldbExpressionType) => NestingOutcome
): LogMessageVerdict | undefined {
  const outcomes = defaultType === 'unknown' ? [outcomeFor('simple'), outcomeFor('native')] : [outcomeFor(defaultType)];
  const refused = outcomes.filter((o): o is { refused: string } => o !== undefined && 'refused' in o);
  if (refused.length === outcomes.length) {
    return { status: 'refused', reason: refused[0].refused };
  }
  const note = outcomes.find((o) => o !== undefined);
  if (note === undefined) return undefined;
  return { status: 'unchecked', note: 'refused' in note ? formatCppPrelaunchDeferredNote(note.refused, 'breakpoint') : note.unchecked };
}

export function validateLldbLogpoint(
  logMessage: string,
  condition: string | undefined,
  checker: LogMessageChecker | undefined,
  gate: LogpointGateContext | undefined,
  options: LldbPolicyGuardOptions
): LogMessageVerdict | undefined {
  // When `BreakpointController.setBreakpoint` runs during early INITIALIZING
  // before `LogMessageCheckers.beginRun` has bound the run, `checker` is the
  // generic `unavailableChecker` (`backendVersion === undefined`, `gate === undefined`):
  // emit no bogus "version is unknown" verdict — the server gate already spoke
  // and the wire funnel will enforce the real run configuration.
  if (gate === undefined && checker !== undefined && checker.backendVersion === undefined) {
    return undefined;
  }
  const backendVersion = gate?.backendVersion ?? checker?.backendVersion;
  if (backendVersion !== CODELLDB_LOGPOINT_PORT_VERSION) {
    return { status: 'unchecked', note: codelldbVersionUncheckedNote(backendVersion) };
  }
  const runConfig = gate?.runConfig ?? checker?.runConfig ?? checker?.launchConfig;
  const defaultType = resolveCodeLldbExpressionMode(runConfig, options.allowsExpressionsOverride);
  const logDecision = evaluateCodeLldbLogpoint(logMessage, {
    defaultType,
    supportsNativeExpressions: options.supportsNativeExpressions,
    shimTrimsCondition: options.shimTrimsCondition
  });
  if (logDecision.status === 'refused') {
    return { status: 'refused', reason: logDecision.failure.reason };
  }
  const condDecision =
    condition !== undefined
      ? evaluateCodeLldbCondition(condition, {
          defaultType,
          supportsNativeExpressions: options.supportsNativeExpressions,
          shimTrimsCondition: options.shimTrimsCondition
        })
      : ({ status: 'runs' } as const);
  if (condDecision.status === 'refused') {
    return { status: 'refused', reason: condDecision.failure.reason };
  }
  const nesting = nestingVerdict(defaultType, gate?.engineHost ?? checker?.engineHost, (type) =>
    strongest(
      nestingOutcome('logMessage field', logpointParserInputs(logMessage, type), gate?.engineHost ?? checker?.engineHost),
      condition === undefined
        ? undefined
        : nestingOutcome('condition', [codelldbConditionParserInput(condition, type, options.shimTrimsCondition)], gate?.engineHost ?? checker?.engineHost)
    )
  );
  if (nesting?.status === 'refused') {
    return nesting;
  }
  if (logDecision.status === 'deferred') {
    return {
      status: 'unchecked',
      note: formatCppPrelaunchDeferredNote(logDecision.failure.reason, 'logpoint')
    };
  }
  if (condDecision.status === 'deferred') {
    return {
      status: 'unchecked',
      note: formatCppPrelaunchDeferredNote(condDecision.failure.reason, 'breakpoint')
    };
  }
  return nesting ?? { status: 'runs' };
}

/**
 * `AdapterPolicy.logpoints.validateCondition` shared by Rust and C/C++ for
 * standalone breakpoint conditions on line and function breakpoints (issue #1358).
 */
export function validateLldbCondition(
  condition: string,
  checker: LogMessageChecker | undefined,
  gate: LogpointGateContext | undefined,
  options: LldbPolicyGuardOptions
): LogMessageVerdict | undefined {
  if (gate === undefined && checker !== undefined && checker.backendVersion === undefined) {
    return undefined;
  }
  const backendVersion = gate?.backendVersion ?? checker?.backendVersion;
  if (backendVersion !== CODELLDB_LOGPOINT_PORT_VERSION) {
    return { status: 'unchecked', note: codelldbVersionUncheckedNote(backendVersion) };
  }
  const runConfig = gate?.runConfig ?? checker?.runConfig ?? checker?.launchConfig;
  const defaultType = resolveCodeLldbExpressionMode(runConfig, options.allowsExpressionsOverride);
  const condDecision = evaluateCodeLldbCondition(condition, {
    defaultType,
    supportsNativeExpressions: options.supportsNativeExpressions,
    shimTrimsCondition: options.shimTrimsCondition
  });
  if (condDecision.status === 'refused') {
    return { status: 'refused', reason: condDecision.failure.reason };
  }
  const host = gate?.engineHost ?? checker?.engineHost;
  const nesting = nestingVerdict(defaultType, host, (type) =>
    nestingOutcome('condition', [codelldbConditionParserInput(condition, type, options.shimTrimsCondition)], host)
  );
  if (nesting?.status === 'refused') {
    return nesting;
  }
  if (condDecision.status === 'deferred') {
    return {
      status: 'unchecked',
      note: formatCppPrelaunchDeferredNote(condDecision.failure.reason, 'breakpoint')
    };
  }
  return nesting ?? { status: 'runs' };
}

/**
 * `AdapterPolicy.logpoints.withholdFromWire` shared by Rust and C/C++ (issue
 * #1358). Evaluated at the single DAP-write funnel (`EngineWireFunnel`)
 * once the run's real engine version and transformed launch/attach config are
 * known (`gate.runConfig ?? {}` is always concrete, so `defaultType` is never
 * `'unknown'`). Returns the stored withholding explanation iff sending `bp`
 * would provably abort or wedge CodeLLDB 1.12.3.
 */
export function withholdLldbBreakpointFromWire(
  bp: { readonly logMessage?: string; readonly condition?: string },
  gate: LogpointGateContext,
  options: LldbPolicyGuardOptions
): string | EngineWireUnchecked | undefined {
  if (gate.backendVersion !== CODELLDB_LOGPOINT_PORT_VERSION) {
    return undefined;
  }
  const defaultType = resolveCodeLldbExpressionMode(
    gate.runConfig ?? {},
    options.allowsExpressionsOverride
  );
  if (bp.logMessage !== undefined) {
    const logDecision = evaluateCodeLldbLogpoint(bp.logMessage, {
      defaultType,
      supportsNativeExpressions: options.supportsNativeExpressions,
      shimTrimsCondition: options.shimTrimsCondition
    });
    if (logDecision.status === 'refused') {
      return formatLldbWithheldReason(logDecision.failure.reason);
    }
  }
  if (bp.condition !== undefined) {
    const condDecision = evaluateCodeLldbCondition(bp.condition, {
      defaultType,
      supportsNativeExpressions: options.supportsNativeExpressions,
      shimTrimsCondition: options.shimTrimsCondition
    });
    if (condDecision.status === 'refused') {
      return formatLldbWithheldReason(condDecision.failure.reason);
    }
  }
  const mode = defaultType === 'unknown' ? 'simple' : defaultType;
  const nesting = strongest(
    bp.logMessage === undefined ? undefined : nestingOutcome('logMessage field', logpointParserInputs(bp.logMessage, mode), gate.engineHost),
    bp.condition === undefined
      ? undefined
      : nestingOutcome('condition', [codelldbConditionParserInput(bp.condition, mode, options.shimTrimsCondition)], gate.engineHost)
  );
  return wireOutcome(nesting, formatLldbWithheldReason);
}

/** A nesting outcome as the funnel takes it: a refusal's stored reason, or a "Not checked" note. */
function wireOutcome(outcome: NestingOutcome, format: (reason: string) => string): string | EngineWireUnchecked | undefined {
  if (outcome === undefined) return undefined;
  return 'refused' in outcome ? format(outcome.refused) : { unchecked: outcome.unchecked };
}

/**
 * Prefix of the reason an `evaluate` or `dataBreakpointInfo` request carries
 * when the engine-wire funnel (`EngineWireFunnel`) refuses to write it to
 * CodeLLDB 1.12.3 (issue #1487); the breakpoint counterpart is
 * `WITHHELD_BREAKPOINT_PREFIX`.
 */
export const REFUSED_EXPRESSION_PREFIX = 'Refused (not sent to ';

// Consumers recognise the refusal by its typed marker (`isEngineGuardRefusal`,
// the funnel's `ENGINE_GUARD_REFUSED_FIELD`), never by this wording.

/** The caller-facing text of a refused expression request. */
export function formatLldbRefusedExpressionReason(reason: string): string {
  return (
    `${REFUSED_EXPRESSION_PREFIX}CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}): ${reason} ` +
    'Nothing was sent to the debugger; the session is unchanged.'
  );
}

/**
 * `AdapterPolicy.logpoints.withholdExpressionFromWire` shared by Rust, C/C++ and COBOL
 * (issue #1487), evaluated at the engine-wire funnel once the run's engine
 * version and transformed start configuration are known. Refuses exactly what
 * CodeLLDB 1.12.3's preparer aborts on in that request's dispatch path, and
 * stands down for any other engine version.
 *
 * COBOL: the shim answers a COBOL data reference itself and forwards every
 * other `evaluate` to CodeLLDB with its expression and context unchanged
 * (`router.ts` `onEvaluate`); no text in the abort set tokenizes as a COBOL
 * reference (`.` and `[` are not COBOL tokens), so the engine's decision is the
 * shim's decision. `dataBreakpointInfo` is forwarded unless it names COBOL data.
 */
export function withholdLldbExpressionFromWire(
  request: EngineExpressionRequest,
  gate: LogpointGateContext,
  options: Pick<LldbPolicyGuardOptions, 'allowsExpressionsOverride'>
): string | EngineWireUnchecked | undefined {
  if (gate.backendVersion !== CODELLDB_LOGPOINT_PORT_VERSION) {
    return undefined;
  }
  const runConfig = gate.runConfig ?? {};
  const defaultType = resolveCodeLldbExpressionMode(runConfig, options.allowsExpressionsOverride);
  // `resolveCodeLldbExpressionMode` only answers 'unknown' for an undefined config.
  const mode = defaultType === 'unknown' ? 'simple' : defaultType;
  const dispatch = resolveCodeLldbEvaluateDispatch(runConfig);
  let failure: CodeLldbEvaluateFailure | undefined;
  let label: string;
  let input: ParserInput;
  if (request.command === 'evaluate') {
    const expression = request.args.expression;
    if (typeof expression !== 'string') {
      return undefined;
    }
    failure = checkCodeLldbEvaluate({ expression, context: request.args.context }, mode, dispatch);
    label = 'evaluate';
    const prepared = codelldbEvaluatePreparerInput(expression, request.args.context, dispatch);
    input = prepared === undefined ? undefined : codelldbFormattedParserInput(prepared, mode);
  } else {
    // `handle_data_breakpoint_info` (`debug_session.rs:1040-1127`): only a
    // request with no variablesReference and no asAddress prepares its name.
    const { name, variablesReference, asAddress } = request.args;
    if (dispatch.noDebug || typeof name !== 'string' || variablesReference !== undefined && variablesReference !== null || asAddress === true) {
      return undefined;
    }
    failure = checkCodeLldbPreparedExpression(name, mode);
    label = 'dataBreakpointInfo';
    input = codelldbFormattedParserInput(name, mode);
  }
  if (failure !== undefined) {
    return formatLldbRefusedExpressionReason(`${label} ${failure.reason}`);
  }
  return wireOutcome(nestingOutcome(`${label} expression`, [input], gate.engineHost), formatLldbRefusedExpressionReason);
}

/** The first COBOL logpoint field the shim would send to CodeLLDB 1.12.3 as an aborting `evaluate`. */
function cobolLogpointAbort(
  logMessage: string,
  defaultType: 'simple' | 'native' | 'python'
): CodeLldbEvaluateFailure | undefined {
  // A field that is not COBOL data is sent to CodeLLDB as an `evaluate` in the
  // `watch` context at the hit (`router.ts` `evaluateForLog`).
  for (const field of cobolLogMessageFields(logMessage)) {
    const failure = checkCodeLldbEvaluate({ expression: field, context: 'watch' }, defaultType);
    if (failure !== undefined) {
      return failure;
    }
  }
  return undefined;
}

function cobolLogpointReason(failure: CodeLldbEvaluateFailure): string {
  return (
    `logMessage field ${failure.reason.replace(/^expression /, '')} ` +
    'The COBOL shim evaluates such a field on CodeLLDB at every hit.'
  ).replace(' when evaluated;', ' when the logpoint is hit;');
}

/**
 * `CobolAdapterPolicy.logpoints.withholdFromWire` (issues #1358, #1487, #1534).
 * A breakpoint `condition` over COBOL data names is evaluated by the shim and
 * never reaches CodeLLDB; a native one (`/nat`, `/py`, or any condition under
 * `expressions: native`) is forwarded trimmed, as in Rust and C/C++, and gets
 * the engine guard; a condition the shim cannot read is refused by the shim, so
 * it is withheld with the shim's reason. The `logMessage` never reaches CodeLLDB,
 * but the shim sends each field that is not COBOL data to CodeLLDB as an
 * `evaluate` at every hit, so a field in the evaluate abort set withholds the
 * breakpoint.
 */
export function withholdCobolBreakpointFromWire(
  bp: { readonly logMessage?: string; readonly condition?: string },
  gate: LogpointGateContext
): string | EngineWireUnchecked | undefined {
  // A refusal of either part wins; a "Not checked" answer of the condition waits for the logMessage's verdict.
  let unchecked: EngineWireUnchecked | undefined;
  if (bp.condition !== undefined) {
    const parsed = parseCobolBreakpointCondition(bp.condition, gate.runConfig?.expressions === 'native');
    if (parsed.kind !== 'cobol') {
      const condition = withholdLldbBreakpointFromWire({ condition: bp.condition }, gate, {
        supportsNativeExpressions: true,
        allowsExpressionsOverride: true,
        shimTrimsCondition: true
      });
      if (typeof condition === 'string') {
        return condition;
      }
      if (parsed.kind === 'invalid') {
        return WITHHELD_BREAKPOINT_PREFIX + 'COBOL shim): ' + parsed.reason;
      }
      unchecked = condition;
    }
  }
  if (bp.logMessage === undefined || gate.backendVersion !== CODELLDB_LOGPOINT_PORT_VERSION) {
    return unchecked;
  }
  const mode = resolveCodeLldbExpressionMode(gate.runConfig ?? {}, true);
  const failure = cobolLogpointAbort(bp.logMessage, mode === 'unknown' ? 'simple' : mode);
  if (failure !== undefined) {
    return formatLldbWithheldReason(cobolLogpointReason(failure));
  }
  return wireOutcome(nestingOutcome('logMessage field', cobolLogpointParserInputs(bp.logMessage, mode === 'unknown' ? 'simple' : mode), gate.engineHost), formatLldbWithheldReason) ?? unchecked;
}

/** The parser inputs of the COBOL logpoint fields the shim may send to CodeLLDB as an `evaluate` at a hit. */
function cobolLogpointParserInputs(logMessage: string, defaultType: CodeLldbExpressionType): ParserInput[] {
  return cobolLogMessageFields(logMessage).map((field) => {
    const prepared = codelldbEvaluatePreparerInput(field, 'watch');
    return prepared === undefined ? undefined : codelldbFormattedParserInput(prepared, defaultType);
  });
}

/**
 * `CobolAdapterPolicy.logpoints.validate` (issues #1358, #1487): the condition
 * check of Rust and C/C++, plus the logMessage fields the shim sends to
 * CodeLLDB. Before the run's `expressions` mode is known, only a field that
 * aborts in every mode (a `,[N]` array length) is refused; a Simple-only one is
 * accepted with the note that the launch will withhold it.
 */
export function validateCobolBreakpoint(
  logMessage: string | undefined,
  condition: string | undefined,
  checker: LogMessageChecker | undefined,
  gate: LogpointGateContext | undefined,
  // The COBOL policy's condition check (#1534): a condition over data names is the shim's.
  validateCondition: (condition: string, checker?: LogMessageChecker, gate?: LogpointGateContext) => LogMessageVerdict | undefined
): LogMessageVerdict | undefined {
  const conditionVerdict = condition !== undefined ? validateCondition(condition, checker, gate) : undefined;
  if (conditionVerdict?.status === 'refused' || logMessage === undefined) {
    return conditionVerdict;
  }
  if (gate === undefined && checker !== undefined && checker.backendVersion === undefined) {
    return conditionVerdict;
  }
  const backendVersion = gate?.backendVersion ?? checker?.backendVersion;
  if (backendVersion !== CODELLDB_LOGPOINT_PORT_VERSION) {
    // The condition check already carries the version note when there is a condition.
    return conditionVerdict;
  }
  const runConfig = gate?.runConfig ?? checker?.runConfig ?? checker?.launchConfig;
  const mode = resolveCodeLldbExpressionMode(runConfig, true);
  const host = gate?.engineHost ?? checker?.engineHost;
  const nesting = nestingVerdict(mode, host, (type) => nestingOutcome('logMessage field', cobolLogpointParserInputs(logMessage, type), host));
  if (mode !== 'unknown') {
    const failure = cobolLogpointAbort(logMessage, mode);
    if (failure !== undefined) return { status: 'refused', reason: cobolLogpointReason(failure) };
    return nesting?.status === 'refused' ? nesting : conditionVerdict ?? nesting;
  }
  if (nesting?.status === 'refused') {
    return nesting;
  }
  const everyMode = (['simple', 'native', 'python'] as const).map((m) => cobolLogpointAbort(logMessage, m));
  if (everyMode.every((f) => f !== undefined)) {
    return { status: 'refused', reason: cobolLogpointReason(everyMode[0]!) };
  }
  if (everyMode[0] !== undefined) {
    return {
      status: 'unchecked',
      note: formatCppPrelaunchDeferredNote(cobolLogpointReason(everyMode[0]), 'logpoint')
    };
  }
  return conditionVerdict ?? nesting;
}
