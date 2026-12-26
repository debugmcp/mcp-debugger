/**
 * Differential guarantee test for the CodeLLDB 1.12.3 logpoint and condition
 * refusal guard against the real vendored CodeLLDB binary (issue #1358).
 *
 * Every entry in the corpora below is checked by the guard AND sent RAW over
 * DAP (`setBreakpoints` / `setFunctionBreakpoints`) to the vendored CodeLLDB
 * 1.12.3 adapter (bypassing mcp-debugger's refusal gate):
 *   - Guard ACCEPTS => CodeLLDB must not stop on the logpoint line, must pause
 *     at the subsequent pausing breakpoint, must answer `threads`, `stackTrace`,
 *     `scopes`, AND `variables` (proving the session remains usable), emit the
 *     expected formatted logpoint text when specified, and exit 0.
 *   - Guard REFUSES (hit-time logpoint panic) => `setBreakpoints` (both located),
 *     `configurationDone`, and `launch` must succeed, and hitting the logpoint
 *     must abort the CodeLLDB process on its own (without harness kill) with the
 *     measured platform exit status (`0xC0000409` on Windows, `255` on Linux;
 *     nonzero self-exit or signal on macOS where the status is unmeasured) and
 *     `panicked at ... breakpoints.rs:763` or `expressions/mod.rs:30` on stderr.
 *   - Guard REFUSES (set-time condition `.N` u32 overflow) => writing the raw
 *     `setBreakpoints` / `setFunctionBreakpoints` request after `initialized`
 *     must panic CodeLLDB's main thread at `expressions/mod.rs:30` on stderr
 *     without answering the request.
 *
 * And for `evaluate` / `dataBreakpointInfo` on a paused session (issue #1487),
 * each row sent RAW after the program stops at the pause breakpoint:
 *   - Policy REFUSES => the request is written, never answered, and the engine
 *     (or, for COBOL, the shim that exits with the engine's status) aborts on
 *     its own with the measured platform status and `expressions/mod.rs:30` on
 *     stderr.
 *   - Policy SENDS => the request is answered (success or an error response),
 *     a follow-up `evaluate` succeeds, the session is inspectable, and the
 *     program runs to exit 0.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  CobolAdapterPolicy,
  CppAdapterPolicy,
  DapFrameDecoder,
  RustAdapterPolicy,
  encodeDapMessage,
  privateStatePath,
  resolveCommand,
  validateCodeLldbCondition,
  validateCodeLldbLogpoint,
  type CodeLldbEngineHost,
  type CodeLldbExpressionType
} from '@debugmcp/shared';
import {
  buildCodeLLDBArgs,
  configurePythonEnvironment,
  prepareCodelldbExecutablePath,
  resolveCodeLLDBExecutableWithSource
} from '@debugmcp/codelldb-common';
import {
  COBOL_PRIVATE_KEY,
  GnuCobolBuilder,
  SHIM_ENTRY_BASENAME,
  buildShimArgs,
  cobcEnvironment,
  findCobc
} from '@debugmcp/adapter-cobol';
import { cobolSourcePath } from '../../e2e/cobol-example-utils.js';
import { hasCppToolchain, prepareCppExample } from '../../e2e/cpp-example-utils.js';
import { hasRust } from '../../e2e/language-matrix-utils.js';
import { prepareRustExample } from '../../e2e/rust-example-utils.js';

export interface CorpusEntry {
  label: string;
  logMessage: string;
  condition?: string;
  expressions?: CodeLldbExpressionType;
  logpointLine?: number;
  pauseLine?: number;
  expectedGuard: 'accepts' | 'refuses';
  panicStage?: 'hit' | 'set';
  expectOutputContains?: string;
}

export interface ConditionCorpusEntry {
  label: string;
  kind: 'line' | 'function';
  condition: string;
  expressions?: CodeLldbExpressionType;
  expectedGuard: 'accepts' | 'refuses';
}

/**
 * Shared 50-message corpus exercised on both Rust (`examples/rust/hello_world/src/main.rs`,
 * `result = 15` at line 19, pause at line 23) and C++
 * (`examples/cpp/hello_world.cpp`, `result = 40` at line 10, pause at line 18).
 */
export const CODELLDB_LOGPOINT_CORPUS: readonly CorpusEntry[] = [
  // --- Accepted shapes (CodeLLDB 1.12.3 survives) ---
  { label: 'plain text', logMessage: 'LP plain text', expectedGuard: 'accepts', expectOutputContains: 'LP plain text' },
  { label: 'ordinary {x}', logMessage: 'result={result}', expectedGuard: 'accepts' },
  { label: 'comma hex format {x,x}', logMessage: 'hex={result,x}', expectedGuard: 'accepts' },
  { label: 'multiple comma formats {x,d} {x,b}', logMessage: 'dec={result,d} bin={result,b}', expectedGuard: 'accepts' },
  { label: 'array format {&x,[1]}', logMessage: 'arr={&result,[1]}', expectedGuard: 'accepts', expectOutputContains: 'arr={' },
  { label: 'leading-zero array format {&x,[09]}', logMessage: 'arr09={&result,[09]}', expectedGuard: 'accepts' },
  { label: 'tuple index <= u32::MAX {result.0}', logMessage: 'tup0={result.0}', expectedGuard: 'accepts' },
  { label: 'trailing comma {x,}', logMessage: 'trailing={result,}', expectedGuard: 'accepts' },
  { label: 'Simple arithmetic', logMessage: 'math={result + 2 * 3}', expectedGuard: 'accepts' },
  { label: 'Simple boolean/comparison', logMessage: 'ok={!false && result >= 10}', expectedGuard: 'accepts', expectOutputContains: 'ok=true' },
  { label: 'parenthesized compound expr', logMessage: 'parens={(result + 1) * 2}', expectedGuard: 'accepts' },
  { label: 'C-style cast {(int) x}', logMessage: 'cast={(int) result}', expectedGuard: 'accepts' },
  { label: '$ident and ${native} nested braces', logMessage: 'd={$result} n={${result + 1}}', expectedGuard: 'accepts' },
  { label: 'balanced braces in string {"a{b}c"}', logMessage: 'str={"a{b}c"}', expectedGuard: 'accepts' },
  { label: 'raw string {r"a\\b"}', logMessage: 'raw={r"a\\b"}', expectedGuard: 'accepts' },
  { label: 'raw string {r"\\"} (Python compile error, survives)', logMessage: 'rawq={r"\\"}', expectedGuard: 'accepts' },
  { label: 'unterminated {', logMessage: 'unterminated {result', expectedGuard: 'accepts', expectOutputContains: 'unterminated result' },
  { label: 'nested unclosed {', logMessage: 'nested {result + {result}', expectedGuard: 'accepts', expectOutputContains: 'nested result + {result}' },
  { label: 'stray } before valid {x}', logMessage: 'stray } ok={result}', expectedGuard: 'accepts' },
  { label: 'unknown identifier (runtime eval error, survives)', logMessage: 'missing={no_such_symbol_1358}', expectedGuard: 'accepts' },
  { label: 'binary < with template rhs {foo<bar<1 + 2>}', logMessage: 'lt={foo<bar<1 + 2>}', expectedGuard: 'accepts' },
  { label: '/nat expression', logMessage: 'nat={/nat result + 1}', expectedGuard: 'accepts' },
  { label: '/nat invalid syntax (LLDB eval error, survives)', logMessage: 'naterr={/nat ???}', expectedGuard: 'accepts' },
  { label: '/py expression', logMessage: 'py={/py $result + 1}', expectedGuard: 'accepts' },
  { label: '/py dict with nested braces', logMessage: 'pydict={/py {"k": 1}}', expectedGuard: 'accepts' },
  { label: '/py syntax error (Python compile error, survives)', logMessage: 'pyerr={/py 1 +}', expectedGuard: 'accepts' },
  { label: '/se explicit Simple prefix', logMessage: 'se={/se result + 1}', expectedGuard: 'accepts' },
  { label: 'deep 600 nested parens around literal (m1)', logMessage: `deep={${'('.repeat(600)}1${')'.repeat(600)}}`, expectedGuard: 'accepts' },
  { label: 'deep 600 nested result[...0...] (m1)', logMessage: `deepidx={${'result['.repeat(600)}0${']'.repeat(600)}}`, expectedGuard: 'accepts' },

  // --- Refused shapes (CodeLLDB 1.12.3 panics and aborts) ---
  { label: 'Rust Debug {result:?}', logMessage: 'result={result:?}', expectedGuard: 'refuses' },
  { label: 'Rust/printf alt hex {result:#x}', logMessage: 'hex={result:#x}', expectedGuard: 'refuses' },
  { label: 'printf float {result:.2f}', logMessage: 'float={result:.2f}', expectedGuard: 'refuses' },
  { label: 'escaped/doubled braces {{result}}', logMessage: 'escaped={{result}}', expectedGuard: 'refuses' },
  { label: 'empty braces {}', logMessage: 'empty={}', expectedGuard: 'refuses' },
  { label: 'whitespace braces {   }', logMessage: 'blank={   }', expectedGuard: 'refuses' },
  { label: 'unknown comma format {result,z}', logMessage: 'badfmt={result,z}', expectedGuard: 'refuses' },
  { label: '/nat with unknown comma format', logMessage: 'natbad={/nat result,Z}', expectedGuard: 'refuses' },
  { label: '/py with unknown comma format', logMessage: 'pybad={/py $result,z}', expectedGuard: 'refuses' },
  { label: 'u32 overflow in format array [4294967296]', logMessage: 'ovfarr={&result,[4294967296]}', expectedGuard: 'refuses' },
  { label: 'u32 overflow in postfix tuple .4294967296', logMessage: 'ovftup={result.4294967296}', expectedGuard: 'refuses' },
  { label: 'u32 overflow in an unterminated format array {&x,[4294967296}', logMessage: 'ovfopen={&result,[4294967296}', expectedGuard: 'refuses' },
  { label: 'u32 overflow in a format array with a tail {&x,[4294967296 + 1]}', logMessage: 'ovftail={&result,[4294967296 + 1]}', expectedGuard: 'refuses' },
  { label: 'function call in Simple {foo(result)}', logMessage: 'call={foo(result)}', expectedGuard: 'refuses' },
  { label: 'C ternary in Simple {result ? 1 : 0}', logMessage: 'tern={result ? 1 : 0}', expectedGuard: 'refuses' },
  { label: 'incomplete binary op {result +}', logMessage: 'inc={result +}', expectedGuard: 'refuses' },
  { label: '} inside string splitting field {"a}b"}', logMessage: 'split={"a}b"}', expectedGuard: 'refuses' },
  { label: 'nom greedy cast bug {(result)}', logMessage: 'gcast={(result)}', expectedGuard: 'refuses' },
  { label: 'deep 600 parens around ident {(result)}', logMessage: `deepcast={${'('.repeat(600)}result${')'.repeat(600)}}`, expectedGuard: 'refuses' },
  { label: 'nom greedy index bug {result[1 + result]}', logMessage: 'gidx={result[1 + result]}', expectedGuard: 'refuses' },
  { label: 'nom is_not empty raw string {r""}', logMessage: 'eraw={r""}', expectedGuard: 'refuses' },
  { label: 'nom is_not empty ${}', logMessage: 'edollar={${}}', expectedGuard: 'refuses' },
  { label: 'nom greedy template_params {result < 3 && result > 4}', logMessage: 'gtmpl={result < 3 && result > 4}', expectedGuard: 'refuses' },
  { label: 'leading space before /nat { /nat result}', logMessage: 'leadnat={ /nat result}', expectedGuard: 'refuses' },
  { label: 'bare prefix {not}', logMessage: 'bnot={not}', expectedGuard: 'refuses' },
  { label: 'newline in Simple {result\\n+ 1}', logMessage: 'nl={result\n+ 1}', expectedGuard: 'refuses' },
  {
    label: 'logpoint with u32-overflowing .N condition (M2)',
    logMessage: 'result={result}',
    condition: 'result.4294967296 == 1',
    expectedGuard: 'refuses',
    panicStage: 'set'
  }
];

/**
 * C++-specific rows covering `expressions: 'native' | 'python'` (M1) and every
 * documented/suggested C++ logpoint example (`docs/cpp/README.md`, `skills/debugging/references/cpp.md`, M4).
 */
export const CPP_EXTRA_CORPUS: readonly CorpusEntry[] = [
  {
    label: 'C++ expressions=native accepts {result:?}',
    logMessage: 'r={result:?}',
    expressions: 'native',
    expectedGuard: 'accepts',
    expectOutputContains: 'r={Error:'
  },
  {
    label: 'C++ expressions=native accepts function call {compute_answer(1, 2)}',
    logMessage: 'fn={compute_answer(1, 2)}',
    expressions: 'native',
    expectedGuard: 'accepts',
    expectOutputContains: 'fn=4'
  },
  {
    label: 'C++ expressions=native still refuses unknown comma format {result,z}',
    logMessage: 'bad={result,z}',
    expressions: 'native',
    expectedGuard: 'refuses'
  },
  {
    label: 'C++ expressions=native still refuses explicit {/se result:?}',
    logMessage: 'se={/se result:?}',
    expressions: 'native',
    expectedGuard: 'refuses'
  },
  {
    label: 'C++ expressions=python accepts {result:?}',
    logMessage: 'r={result:?}',
    expressions: 'python',
    expectedGuard: 'accepts',
    expectOutputContains: 'r={Error:'
  },
  {
    label: 'C++ expressions=python accepts Python call {len([1, 2, 3])}',
    logMessage: 'pylen={len([1, 2, 3])}',
    expressions: 'python',
    expectedGuard: 'accepts',
    expectOutputContains: 'pylen=3'
  },
  {
    label: 'C++ expressions=python still refuses explicit {/se result:?}',
    logMessage: 'se={/se result:?}',
    expressions: 'python',
    expectedGuard: 'refuses'
  },
  // Documented C++ examples at line 18 (pause at line 20, `count = 10`, `values = {1, 2, 3}`)
  {
    label: 'C++ docs example count={count} hex={count,x}',
    logMessage: 'count={count} hex={count,x}',
    logpointLine: 18,
    pauseLine: 20,
    expectedGuard: 'accepts',
    expectOutputContains: 'count=10 hex=0x0000000a'
  },
  {
    label: 'C++ docs & refusal suggestion {/nat values.size()}',
    logMessage: 'size={/nat values.size()}',
    logpointLine: 18,
    pauseLine: 20,
    expectedGuard: 'accepts',
    expectOutputContains: 'size=3'
  },
  {
    label: 'C++ Simple vector indexing {values[0]}',
    logMessage: 'first={values[0]}',
    logpointLine: 18,
    pauseLine: 20,
    expectedGuard: 'accepts',
    expectOutputContains: 'first=1'
  },
  {
    label: 'C++ refusal suggestion {/nat result}',
    logMessage: 'natres={/nat result}',
    expectedGuard: 'accepts',
    expectOutputContains: 'natres=40'
  },
  {
    label: 'C++ refusal suggestion {/nat (result)}',
    logMessage: 'natparen={/nat (result)}',
    expectedGuard: 'accepts',
    expectOutputContains: 'natparen=40'
  },
  {
    label: 'C++ unicode: {/nat result,U+10940[4294967296]} (Unicode 17 letter, no format spec) runs',
    logMessage: 'v={/nat result,\u{10940}[4294967296]}',
    expectedGuard: 'accepts',
    expectOutputContains: 'v={Error'
  },
  {
    label: 'C++ unicode: {/nat result,U+10D50[4294967296]} (Unicode 16 letter) aborts at the hit',
    logMessage: 'v={/nat result,\u{10D50}[4294967296]}',
    expectedGuard: 'refuses'
  },
  {
    label: 'C++ float comma format suggestion {/nat 1.75,f}',
    logMessage: 'floatf={/nat 1.75,f}',
    expectedGuard: 'accepts',
    expectOutputContains: 'floatf=1.75'
  }
];

/**
 * Rust-specific rows covering every documented and suggested Rust logpoint
 * example (`docs/rust-debugging.md`, `skills/debugging/references/rust.md`, M4)
 * at line 30 (`if is_awesome`, where `result = 15`, `version = 1.75`,
 * `numbers = vec![1..=6]` are all in scope), pause at line 35.
 */
export const RUST_EXTRA_CORPUS: readonly CorpusEntry[] = [
  {
    label: 'Rust unicode control: {result,U+10940[4294967296]} still aborts (Simple fails, which a logpoint unwraps)',
    logMessage: 'v={result,\u{10940}[4294967296]}',
    expectedGuard: 'refuses'
  },
  {
    label: 'Rust docs example result={result} hex={result,x}',
    logMessage: 'result={result} hex={result,x}',
    logpointLine: 30,
    pauseLine: 35,
    expectedGuard: 'accepts',
    expectOutputContains: 'result=15 hex=0x0000000f'
  },
  {
    label: 'Rust docs & refusal suggestion vec={numbers} first={numbers[0]}',
    logMessage: 'vec={numbers} first={numbers[0]}',
    logpointLine: 30,
    pauseLine: 35,
    expectedGuard: 'accepts',
    expectOutputContains: 'first=1'
  },
  {
    label: 'Rust float format suggestion ver={version,f}',
    logMessage: 'ver={version,f}',
    logpointLine: 30,
    pauseLine: 35,
    expectedGuard: 'accepts',
    expectOutputContains: 'ver=1.75'
  }
];

/**
 * Standalone `condition` corpus (no `logMessage`) on plain line breakpoints
 * and function breakpoints (M2).
 */
export const CODELLDB_CONDITION_CORPUS: readonly ConditionCorpusEntry[] = [
  { label: 'plain line bp valid condition', kind: 'line', condition: 'result == 99999', expectedGuard: 'accepts' },
  { label: 'plain line bp tuple index <= u32::MAX result.0 == 1', kind: 'line', condition: 'result.0 == 1', expectedGuard: 'accepts' },
  { label: 'plain line bp syntax-error condition result:?', kind: 'line', condition: 'result:?', expectedGuard: 'accepts' },
  { label: 'plain line bp float literal 1.4294967296 == 1', kind: 'line', condition: '1.4294967296 == 1', expectedGuard: 'accepts' },
  { label: 'plain line bp syntax error before .N (foo() + result.4294967296)', kind: 'line', condition: 'foo() + result.4294967296', expectedGuard: 'accepts' },
  { label: 'plain line bp comma array [4294967296] (prepare has no format parser)', kind: 'line', condition: 'result,[4294967296]', expectedGuard: 'accepts' },
  { label: 'plain line bp unterminated comma array result,[4294967296', kind: 'line', condition: 'result,[4294967296', expectedGuard: 'accepts' },
  { label: 'plain line bp comma array with a tail result,[4294967296 + 1]', kind: 'line', condition: 'result,[4294967296 + 1]', expectedGuard: 'accepts' },
  { label: 'plain line bp trimmed /nat condition', kind: 'line', condition: '  /nat result.4294967296 == 1  ', expectedGuard: 'accepts' },
  { label: 'plain line bp .4294967296 u32 overflow', kind: 'line', condition: 'result.4294967296 == 1', expectedGuard: 'refuses' },
  // The engine trims with Rust's str::trim (review of #1496, Major 2): U+0085 is whitespace, U+FEFF is not.
  { label: 'plain line bp led by U+0085 (Rust trims it, then panics)', kind: 'line', condition: '\u0085result.4294967296 == 1', expectedGuard: 'refuses' },
  { label: 'plain line bp led by U+FEFF (Rust keeps it, Simple fails, the breakpoint is set)', kind: 'line', condition: '\uFEFFresult.4294967296 == 1', expectedGuard: 'accepts' },
  { label: 'plain line bp .4294967296 before trailing error', kind: 'line', condition: 'result.4294967296 + ???', expectedGuard: 'refuses' },
  { label: 'function bp valid condition', kind: 'function', condition: '1 == 0', expectedGuard: 'accepts' },
  { label: 'function bp .4294967296 u32 overflow', kind: 'function', condition: 'result.4294967296 == 1', expectedGuard: 'refuses' }
];

export interface CobolCorpusEntry {
  label: string;
  mode: 'logpoint' | 'line-condition' | 'function-condition';
  logMessage?: string;
  condition?: string;
  functionName?: string;
  expressions?: CodeLldbExpressionType;
  logpointLine?: number;
  pauseLine?: number;
  expectedPolicy: 'accepts' | 'withholds';
  /** Default 'set' (a condition panics when written); 'hit' for a logpoint field the shim evaluates at the hit (issue #1487). */
  panicStage?: 'set' | 'hit';
  expectOutputContains?: string;
}

/**
 * COBOL differential corpus exercised against the real bundled `cobol-shim.js`
 * + vendored CodeLLDB 1.12.3 + GnuCOBOL-compiled `examples/cobol/hello.cob`
 * The shim interpolates log messages and evaluates COBOL conditions locally.
 * Explicit /nat and /py conditions and bare native-mode conditions reach CodeLLDB. Invalid syntax must fail at set time
 * even when the probe bypasses the server's policy checks.
 */
export const COBOL_SHIM_CORPUS: readonly CobolCorpusEntry[] = [
  {
    label: 'COBOL control condition WS-IDX == 0 on hello.cob:37 pauses and keeps session usable',
    mode: 'line-condition',
    condition: 'WS-IDX == 0',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'accepts'
  },
  {
    label: 'COBOL false condition WS-IDX > 0 on hello.cob:37 runs past 37 to pause at 48',
    mode: 'line-condition',
    condition: 'WS-IDX > 0',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'accepts'
  },
  {
    // A COBOL condition is the shim's (#1534): an overflowing literal never reaches CodeLLDB.
    label: 'COBOL condition WS-IDX = 4294967296 is evaluated by the shim: runs past 37 to pause at 48',
    mode: 'line-condition',
    condition: 'WS-IDX = 4294967296',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'accepts'
  },
  {
    label: 'COBOL logpoint total={WS-TOTAL} rustStyle={result:?} logs in shim without touching CodeLLDB',
    mode: 'logpoint',
    logMessage: 'LP-CORPUS total={WS-TOTAL} rustStyle={result:?}',
    logpointLine: 46,
    pauseLine: 48,
    expectedPolicy: 'accepts',
    expectOutputContains: 'LP-CORPUS total=1500.00'
  },
  {
    label: 'COBOL line breakpoint condition x.4294967296 == 1 on hello.cob:37 (P3-1 repro)',
    mode: 'line-condition',
    condition: 'x.4294967296 == 1',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'withholds'
  },
  {
    label: 'COBOL conditional logpoint with x.4294967296 == 1 on hello.cob:46',
    mode: 'logpoint',
    logMessage: 'total={WS-TOTAL}',
    condition: 'x.4294967296 == 1',
    logpointLine: 46,
    pauseLine: 48,
    expectedPolicy: 'withholds'
  },
  {
    label: 'COBOL paragraph function breakpoint 2000-COMPUTE with x.4294967296 == 1',
    mode: 'function-condition',
    functionName: '2000-COMPUTE',
    condition: 'x.4294967296 == 1',
    pauseLine: 48,
    expectedPolicy: 'withholds'
  },
  {
    label: 'COBOL C-symbol function breakpoint cob_init with x.4294967296 == 1',
    mode: 'function-condition',
    functionName: 'cob_init',
    condition: 'x.4294967296 == 1',
    pauseLine: 48,
    expectedPolicy: 'withholds'
  },
  {
    label: 'COBOL expressions=native accepts x.4294967296 == 1 on hello.cob:37',
    mode: 'line-condition',
    condition: 'x.4294967296 == 1',
    expressions: 'native',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'accepts'
  },
  {
    label: 'COBOL expressions=native still withholds explicit /se x.4294967296 == 1',
    mode: 'line-condition',
    condition: '/se x.4294967296 == 1',
    expressions: 'native',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'withholds'
  },
  // The shim trims a condition (ECMAScript), then the engine trims it (Rust).
  {
    label: 'COBOL condition led by U+0085: the shim keeps it, the engine strips it and panics',
    mode: 'line-condition',
    condition: '\u0085x.4294967296 == 1',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'withholds'
  },
  {
    label: 'COBOL condition led by U+FEFF: the shim strips it, the engine panics',
    mode: 'line-condition',
    condition: '\uFEFFx.4294967296 == 1',
    logpointLine: 37,
    pauseLine: 48,
    expectedPolicy: 'withholds'
  },
  {
    label: 'COBOL logpoint field with a Unicode 17 format letter is forwarded and answered',
    mode: 'logpoint',
    logMessage: 'LP-U17 v={x,\u{10940}[4294967296]}',
    logpointLine: 46,
    pauseLine: 48,
    expectedPolicy: 'accepts',
    expectOutputContains: 'LP-U17 v=<'
  },
  {
    label: 'COBOL logpoint field with a Unicode 16 format letter aborts the engine at the hit',
    mode: 'logpoint',
    logMessage: 'LP-U16 v={x,\u{10D50}[4294967296]}',
    logpointLine: 46,
    pauseLine: 48,
    expectedPolicy: 'withholds',
    panicStage: 'hit'
  },
  // A logpoint field that is not COBOL data is sent by the shim to CodeLLDB as an
  // `evaluate` at the hit (`router.ts` `evaluateForLog`, issue #1487).
  {
    label: 'COBOL logpoint field {x.4294967296} the shim evaluates on the engine at the hit',
    mode: 'logpoint',
    logMessage: 'LP-EVAL total={WS-TOTAL} v={x.4294967296}',
    logpointLine: 46,
    pauseLine: 48,
    expectedPolicy: 'withholds',
    panicStage: 'hit'
  },
  {
    label: 'COBOL logpoint field {/nat x,[4294967296]} the shim evaluates on the engine at the hit',
    mode: 'logpoint',
    logMessage: 'LP-EVAL v={/nat x,[4294967296]}',
    logpointLine: 46,
    pauseLine: 48,
    expectedPolicy: 'withholds',
    panicStage: 'hit'
  },
  {
    label: 'COBOL control logpoint field {x.0} is forwarded and answered with an error',
    mode: 'logpoint',
    logMessage: 'LP-EVAL total={WS-TOTAL} v={x.0}',
    logpointLine: 46,
    pauseLine: 48,
    expectedPolicy: 'accepts',
    expectOutputContains: 'LP-EVAL total=1500.00 v=<'
  }
];

export interface EvaluateCorpusEntry {
  label: string;
  command?: 'evaluate' | 'dataBreakpointInfo';
  /** `{v}` stands for the target's variable in scope at the pause line. */
  expression: string;
  /** Omitted: the request carries no `context`. */
  context?: string;
  /** Default true: the request names the paused frame. */
  withFrameId?: boolean;
  expressions?: CodeLldbExpressionType;
  consoleMode?: 'commands' | 'evaluate' | 'split';
  /** Other `_adapterSettings` for the launch (for example `evaluateForHovers`). */
  adapterSettings?: Record<string, unknown>;
  expectedGuard: 'accepts' | 'refuses';
}

/**
 * `evaluate` rows exercised on C++ (`count` at hello_world.cpp:18) and Rust
 * (`result` at main.rs:23), each with a fresh engine paused at the pause line.
 */
export const CODELLDB_EVALUATE_CORPUS: readonly EvaluateCorpusEntry[] = [
  // --- Refused: the preparer's unwrap (`expressions/mod.rs:30`) ---
  { label: '#1487 repro: tuple index > u32::MAX, variables context, frameId', expression: '{v}.4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'tuple index > u32::MAX without frameId', expression: '{v}.4294967296', context: 'variables', withFrameId: false, expectedGuard: 'refuses' },
  { label: 'tuple index > u32::MAX with no context', expression: '{v}.4294967296', expectedGuard: 'refuses' },
  { label: 'tuple index > u32::MAX, watch', expression: '{v}.4294967296', context: 'watch', expectedGuard: 'refuses' },
  { label: 'tuple index > u32::MAX, hover', expression: '{v}.4294967296', context: 'hover', expectedGuard: 'refuses' },
  { label: 'tuple index > u32::MAX, clipboard', expression: '{v}.4294967296', context: 'clipboard', expectedGuard: 'refuses' },
  { label: 'repl in commands mode: ?-prefixed expression', expression: '?{v}.4294967296', context: 'repl', expectedGuard: 'refuses' },
  { label: 'repl in evaluate mode: bare expression', expression: '{v}.4294967296', context: 'repl', consoleMode: 'evaluate', expectedGuard: 'refuses' },
  { label: 'format array length > u32::MAX', expression: '&{v},[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'explicit /se tuple index', expression: '/se {v}.4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'dataBreakpointInfo name with tuple index > u32::MAX', command: 'dataBreakpointInfo', expression: '{v}.4294967296', expectedGuard: 'refuses' },
  // Every position the format spec is read from (the text after the LAST comma, `rfind(',')`), and
  // the digits are unwrapped before any closing `]` is looked for (issue #1487 follow-up).
  { label: 'position: format spec inside a call argument', expression: 'f({v},[4294967296])', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: format spec after an index', expression: '{v}[0],[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: format spec inside a string literal', expression: '"s,[4294967296]"', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: space before the comma', expression: '{v} ,[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: unterminated bracket', expression: '{v},[4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: unterminated bracket after a format letter', expression: '{v},x[4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: a + 1 tail inside the bracket', expression: '{v},[4294967296 + 1]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: leading zero, value past u32::MAX', expression: '{v},[04294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: tuple index with a + 1 tail', expression: '{v}.4294967296 + 1', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: tuple index with spaces around the dot', expression: '{v} . 4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: tuple index after an index', expression: '{v}[0].4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'position: 200-digit tuple index', expression: `{v}.${'9'.repeat(200)}`, context: 'variables', expectedGuard: 'refuses' },
  // --- Sent: answered, and the session stays usable ---
  { label: 'control: the variable itself', expression: '{v}', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: tuple index u32::MAX itself', expression: '{v}.4294967295', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: array format [1]', expression: '&{v},[1]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: Simple syntax error is an error response', expression: '{v}:?', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: unknown format letter is an error response', expression: '{v},z', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: format error comes before the tuple index', expression: '{v}.4294967296,z', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: Simple fails before reaching the digits', expression: 'foo() + {v}.4294967296', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: greedy cast then a float literal', expression: '({v}).4294967296', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: leading space hides /se', expression: ' /se {v}.4294967296', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control: repl in commands mode is an LLDB command', expression: '{v}.4294967296', context: 'repl', expectedGuard: 'accepts' },
  { label: 'control: repl `p` command', expression: 'p {v}.4294967296', context: 'repl', expectedGuard: 'accepts' },
  { label: 'control: repl in evaluate mode, backtick command', expression: '`p {v}.4294967296', context: 'repl', consoleMode: 'evaluate', expectedGuard: 'accepts' },
  { label: 'control: repl in evaluate mode, /cmd command', expression: '/cmd p {v}.4294967296', context: 'repl', consoleMode: 'evaluate', expectedGuard: 'accepts' },
  { label: 'control: _command context', expression: '{v}.4294967296', context: '_command', expectedGuard: 'accepts' },
  { label: 'control: hover with evaluateForHovers false is answered before the preparer', expression: '{v}.4294967296', context: 'hover', adapterSettings: { evaluateForHovers: false }, expectedGuard: 'accepts' },
  { label: 'control: dataBreakpointInfo on the variable', command: 'dataBreakpointInfo', expression: '{v}', expectedGuard: 'accepts' },
  { label: 'control position: space after the comma inside a call', expression: 'g({v}, [4294967296])', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control position: space after the comma', expression: '{v}, [4294967296]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control position: space inside the bracket', expression: '{v},[ 4294967296]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control position: leading zeros, value in range', expression: '&{v},[0001]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control position: unterminated bracket within range', expression: '{v},[4294967295', context: 'variables', expectedGuard: 'accepts' },
  { label: 'control position: tuple index inside a string literal', expression: '"s.4294967296"', context: 'variables', expectedGuard: 'accepts' },
  // The engine's Unicode is rustc 1.91's (16.0), never the host Node's (review of #1496, Major 1).
  { label: 'unicode: a format letter new in Unicode 17 (U+10940) is no letter to the engine', expression: '{v},\u{10940}[4294967296]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'unicode: a format letter new in Unicode 17 (U+11DB0) is no letter to the engine', expression: '{v},\u{11DB0}[4294967296]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'unicode: a format letter new in Unicode 16 (U+10D50) is one', expression: '{v},\u{10D50}[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'unicode: a format letter new in Unicode 16 (U+16D43) is one', expression: '{v},\u{16D43}[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  // Mutation survivors of the review: M3 (the LAST comma) and M21 (a valid spec, then the tuple index).
  { label: 'M3: the format spec after the last of two commas', expression: '{v},{v},[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'M3 control: a valid format after the last comma, the overflow before it', expression: '{v},[4294967296],x', context: 'variables', expectedGuard: 'accepts' },
  { label: 'M21: a valid format spec, then Simple reaches the tuple index', expression: '{v}.4294967296,x', context: 'variables', expectedGuard: 'refuses' }
];

/** C++ rows for the `expressions` launch setting and the `/nat` prefix (the Rust adapter forwards neither). */
export const CPP_EVALUATE_EXTRA_CORPUS: readonly EvaluateCorpusEntry[] = [
  // u32::MAX itself parses, so no unwrap: C++ answers with a 4294967295-element view. (On Rust the
  // engine's summary of that array did not answer within 10 s: a different behaviour, not this abort,
  // so the guard sends it and this row is C++ only.)
  { label: 'C++ control position: leading zeros, value u32::MAX', expression: '{v},[00004294967295]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'C++ /nat skips the Simple parser', expression: '/nat {v}.4294967296', context: 'variables', expectedGuard: 'accepts' },
  { label: 'C++ /nat still parses a format array length', expression: '/nat {v},[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'C++ expressions=native: tuple index is native', expression: '{v}.4294967296', context: 'variables', expressions: 'native', expectedGuard: 'accepts' },
  { label: 'C++ expressions=native: /se forces Simple', expression: '/se {v}.4294967296', context: 'variables', expressions: 'native', expectedGuard: 'refuses' },
  { label: 'C++ expressions=native: format array length', expression: '&{v},[4294967296]', context: 'variables', expressions: 'native', expectedGuard: 'refuses' },
  { label: 'C++ expressions=python: tuple index is Python', expression: '{v}.4294967296', context: 'variables', expressions: 'python', expectedGuard: 'accepts' },
  { label: 'C++ expressions=python: format array length', expression: '&{v},[4294967296]', context: 'variables', expressions: 'python', expectedGuard: 'refuses' }
];

/** COBOL rows through the bundled shim (pause at hello.cob:48): what the shim does not serve itself it forwards. */
/**
 * Nesting-depth rows (issue #1487, Gemini adversarial review, Major 1), on the
 * C++ fixture's `evaluate`. For each shape the test finds, with the guard, the
 * first depth Windows x64's weighted limit refuses; the shape is sent one
 * level short of it and must survive anywhere (Linux nests far deeper), and,
 * on Windows, is sent at a measured aborting depth to prove the engine still
 * overflows there. (A depth between the limit and the abort survives, so a
 * refusal at the limit is a guard-only fact.)
 */
interface NestingCorpusEntry {
  label: string;
  expression: (depth: number) => string;
  /** A depth that aborted the engine in every measured run on Windows x64. */
  aborting?: number;
}

const NESTING_CORPUS: readonly NestingCorpusEntry[] = [
  { label: 'native parentheses', expression: (n) => '/nat ' + '('.repeat(n) + '1' + ')'.repeat(n), aborting: 120 },
  { label: 'native brackets', expression: (n) => '/nat ' + 'a['.repeat(n) + '0' + ']'.repeat(n), aborting: 170 },
  { label: 'native calls', expression: (n) => '/nat ' + 'f('.repeat(n) + '1' + ')'.repeat(n), aborting: 160 },
  { label: 'native casts', expression: (n) => '/nat ' + '(int)'.repeat(n) + '1', aborting: 130 },
  { label: 'native logical not', expression: (n) => '/nat ' + '!'.repeat(n) + '1', aborting: 240 },
  { label: 'native unary minus', expression: (n) => '/nat ' + '- '.repeat(n) + '1', aborting: 300 },
  { label: 'native complement', expression: (n) => '/nat ' + '~'.repeat(n) + '1', aborting: 300 },
  { label: 'native pre-increment', expression: (n) => '/nat ' + '++'.repeat(n) + 'count', aborting: 300 },
  { label: 'native sizeof', expression: (n) => '/nat ' + 'sizeof '.repeat(n) + 'count', aborting: 110 },
  { label: 'native statement expressions', expression: (n) => '/nat ' + '({'.repeat(n) + '1;' + '})'.repeat(n), aborting: 90 },
  { label: 'native assignment chain', expression: (n) => '/nat ' + 'count = '.repeat(n) + '1', aborting: 320 },
  { label: 'native flat sum', expression: (n) => '/nat ' + '1+'.repeat(n) + '1', aborting: 4000 },
  { label: 'native flat comma', expression: (n) => '/nat ' + '1,'.repeat(n) + '1', aborting: 3000 },
  { label: 'native cast-minus pairs', expression: (n) => '/nat ' + '(int)-'.repeat(n) + '1', aborting: 80 },
  { label: 'native parenthesis-bracket pairs', expression: (n) => '/nat ' + '(a['.repeat(n) + '0' + '])'.repeat(n), aborting: 70 },
  { label: 'native cast-bracket pairs', expression: (n) => '/nat ' + '(int)a['.repeat(n) + '0' + ']'.repeat(n), aborting: 70 },
  { label: 'native nested sums', expression: (n) => '/nat ' + '(1+'.repeat(n) + '1' + ')'.repeat(n), aborting: 105 },
  { label: 'Simple parentheses', expression: (n) => '('.repeat(n) + '1' + ')'.repeat(n), aborting: 900 },
  { label: 'Simple unclosed parentheses', expression: (n) => '('.repeat(n) + '1' },
  { label: 'Simple brackets', expression: (n) => 'a['.repeat(n) + '0' + ']'.repeat(n), aborting: 1050 },
  { label: 'Simple unclosed brackets', expression: (n) => 'a['.repeat(n) + '0' },
  { label: 'Simple template arguments', expression: (n) => 'a<'.repeat(n) + 'b' + '>'.repeat(n), aborting: 450 },
  { label: 'Simple unclosed template arguments', expression: (n) => 'a<'.repeat(n) + 'b' },
  { label: 'Simple parenthesis-bracket pairs', expression: (n) => '(a['.repeat(n) + '0' + '])'.repeat(n), aborting: 520 }
];

export const COBOL_EVALUATE_CORPUS: readonly EvaluateCorpusEntry[] = [
  { label: 'COBOL shim forwards a tuple index > u32::MAX', expression: 'x.4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'COBOL shim forwards a COBOL-looking name with a tuple index', expression: 'WS-TOTAL.4294967296', context: 'variables', expectedGuard: 'refuses' },
  { label: 'COBOL shim forwards /nat with a format array length', expression: '/nat x,[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'COBOL control: the shim serves WS-TOTAL itself', expression: 'WS-TOTAL', context: 'variables', expectedGuard: 'accepts' },
  { label: 'COBOL unicode: a Unicode 17 format letter (U+10940) is forwarded and answered', expression: 'x,\u{10940}[4294967296]', context: 'variables', expectedGuard: 'accepts' },
  { label: 'COBOL unicode: a Unicode 16 format letter (U+10D50) is forwarded and aborts', expression: 'x,\u{10D50}[4294967296]', context: 'variables', expectedGuard: 'refuses' },
  { label: 'COBOL control: forwarded Simple syntax error', expression: 'x:?', context: 'variables', expectedGuard: 'accepts' },
  { label: 'COBOL control: expressions=native forwards the tuple index natively', expression: 'x.4294967296', context: 'variables', expressions: 'native', expectedGuard: 'accepts' }
];

function evaluateAdapterSettings(entry: EvaluateCorpusEntry): Record<string, unknown> | undefined {
  const settings = { ...(entry.consoleMode ? { consoleMode: entry.consoleMode } : {}), ...(entry.adapterSettings ?? {}) };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function evaluateGateConfig(entry: EvaluateCorpusEntry): Record<string, unknown> {
  const settings = evaluateAdapterSettings(entry);
  return {
    ...(entry.expressions ? { expressions: entry.expressions } : {}),
    ...(settings ? { _adapterSettings: settings } : {})
  };
}

function evaluatePolicyVerdict(
  policy: typeof CppAdapterPolicy | typeof RustAdapterPolicy | typeof CobolAdapterPolicy,
  entry: EvaluateCorpusEntry,
  variable: string
): 'accepts' | 'refuses' {
  const text = entry.expression.replace(/\{v\}/g, variable);
  const request =
    entry.command === 'dataBreakpointInfo'
      ? ({ command: 'dataBreakpointInfo', args: { name: text, frameId: 1000 } } as const)
      : ({
          command: 'evaluate',
          args: { expression: text, ...(entry.context !== undefined ? { context: entry.context } : {}), frameId: 1000 }
        } as const);
  const reason = policy.logpoints.withholdExpressionFromWire!(request, { backendVersion: '1.12.3', runConfig: evaluateGateConfig(entry) });
  return reason === undefined ? 'accepts' : 'refuses';
}

interface RawProbeTarget {
  language: 'rust' | 'cpp' | 'cobol';
  sourcePath: string;
  binaryPath: string;
  logpointLine: number;
  pauseLine: number;
  functionName: string;
  /** A variable in scope at `pauseLine`, for the evaluate rows (issue #1487). */
  evaluateVariable?: string;
  cobolShim?: {
    shimPath: string;
    manifestDir: string;
    extraEnv: Record<string, string>;
  };
}

export interface RawProbeOutcome {
  setRequestWritten: boolean;
  setResponseReceived: boolean;
  breakpointsVerified: boolean;
  debuggeeLaunched: boolean;
  stopsAtLogpoint: number;
  reachedPause: boolean;
  sessionUsable: boolean;
  killedByHarness: boolean;
  exitCode: number | null;
  adapterExitCode: number | null;
  adapterSignal: NodeJS.Signals | null;
  logpointOutput: string[];
  stderrText: string;
  stderrSummary: string;
  /** Evaluate rows (issue #1487): the probe request was written / answered, and how. */
  evaluateWritten?: boolean;
  evaluateAnswered?: boolean;
  evaluateResponse?: { success: boolean; message?: string; result?: string };
  followUpSucceeded?: boolean;
  /** The adapter closed the DAP connection before the harness did (issue #1487). */
  peerClosedBeforeHarness?: boolean;
  /** ...and the probe `evaluate` was written and still unanswered at that moment. */
  evaluatePendingAtPeerClose?: boolean;
}

const WINDOWS_FASTFAIL_UNSIGNED = 0xc0000409;
const WINDOWS_FASTFAIL_SIGNED = -1073740791;
/**
 * Measured twice on Linux against vendored CodeLLDB 1.12.3 (Ubuntu CI and a
 * separate container reproduction of the released linux-x64 binary): after
 * printing `panicked at src/codelldb/src/debug_session/breakpoints.rs:763` and
 * `panic in a function that cannot unwind`, CodeLLDB/liblldb exits with status
 * 255 (`signal: null`).
 */
const LINUX_PANIC_EXIT_CODE = 255;
const HIT_PANIC_STDERR_PATTERN =
  /panicked at .*(?:breakpoints\.rs:763|expressions[\\/]mod\.rs:30)/;
const SET_PANIC_STDERR_PATTERN =
  /panicked at .*expressions[\\/]mod\.rs:30/;

export interface HitProbeExitEvidence {
  killedByHarness: boolean;
  adapterExitCode: number | null;
  adapterSignal: NodeJS.Signals | null;
  stderrText: string;
}

/**
 * Pure platform classifier for whether a raw hit-time logpoint probe ended in
 * a genuine CodeLLDB 1.12.3 panic-abort:
 * - Every platform requires self-exit (`!killedByHarness`) AND the panic site
 *   (`breakpoints.rs:763` or `expressions/mod.rs:30`) on stderr.
 * - Windows status `0xC0000409` (`-1073740791`) is measured.
 * - Linux status `255` (`signal: null`) is measured.
 * - macOS (`darwin`) and other POSIX targets: the exit status of the
 *   non-unwinding panic is not measured there, so any self-exit with a nonzero
 *   status or a signal, plus the panic site on stderr, counts as an abort.
 */
export function evaluateHitProbeAbort(
  evidence: HitProbeExitEvidence,
  platform: NodeJS.Platform = process.platform
): { aborted: true } | { aborted: false; reason: string } {
  if (evidence.killedByHarness) {
    return {
      aborted: false,
      reason: 'adapter survived until harness kill instead of aborting'
    };
  }

  if (platform === 'win32') {
    const winMatch =
      evidence.adapterExitCode === WINDOWS_FASTFAIL_UNSIGNED ||
      evidence.adapterExitCode === WINDOWS_FASTFAIL_SIGNED;
    if (!winMatch) {
      return {
        aborted: false,
        reason: `expected Windows 0xC0000409 fast-fail exit code, got code=${evidence.adapterExitCode} signal=${evidence.adapterSignal}`
      };
    }
  } else if (platform === 'linux') {
    if (evidence.adapterExitCode !== LINUX_PANIC_EXIT_CODE) {
      return {
        aborted: false,
        reason: `expected measured Linux exit code 255, got code=${evidence.adapterExitCode} signal=${evidence.adapterSignal}`
      };
    }
  } else {
    // macOS (`darwin`) exit status on the non-unwinding CodeLLDB panic is unmeasured:
    // accept self-exit with any nonzero status or termination signal (paired with the
    // mandatory panic-site check on stderr below).
    const exitedAbnormally =
      (typeof evidence.adapterExitCode === 'number' && evidence.adapterExitCode !== 0) ||
      evidence.adapterSignal !== null;
    if (!exitedAbnormally) {
      return {
        aborted: false,
        reason: `expected nonzero self-exit status or signal on ${platform} (status unmeasured), got code=${evidence.adapterExitCode} signal=${evidence.adapterSignal}`
      };
    }
  }

  if (!HIT_PANIC_STDERR_PATTERN.test(evidence.stderrText)) {
    return {
      aborted: false,
      reason: `expected CodeLLDB panic site on stderr, got ${JSON.stringify(evidence.stderrText)}`
    };
  }

  return { aborted: true };
}

/**
 * Strict abort assertion for refused hit-time logpoints (M3):
 * fails if the message was never sent/verified/launched, if the harness had to
 * kill the adapter, if the adapter exited cleanly, or if the platform abort
 * exit status/signal and panic site on stderr are missing.
 */
export function assertRefusedHitProbeAborted(
  outcome: RawProbeOutcome,
  label: string,
  platform: NodeJS.Platform = process.platform
): void {
  expect(outcome.setRequestWritten, `${label}: setBreakpoints was never sent`).toBe(true);
  expect(outcome.breakpointsVerified, `${label}: logpoint and pause breakpoint must both bind before hit`).toBe(true);
  expect(outcome.debuggeeLaunched, `${label}: configurationDone/launch must succeed before hit`).toBe(true);
  expect(outcome.reachedPause, `${label}: adapter survived hitting refused logpoint (guard is too wide!)`).toBe(false);

  const verdict = evaluateHitProbeAbort(outcome, platform);
  if (!verdict.aborted) {
    throw new Error(`${label}: ${verdict.reason}`);
  }
}

/**
 * Strict panic assertion for refused set-time breakpoint conditions (M2, M3):
 * `init_bp_actions` panics on CodeLLDB's Rust session thread at `expressions/mod.rs:30`
 * before answering `setBreakpoints` / `setFunctionBreakpoints` (leaving the process
 * wedged for harness teardown on Windows or exiting nonzero if panic=abort/unwound).
 * Platform-independent: requires the request to have been sent, no DAP response,
 * no clean exit 0, and `expressions/mod.rs:30` on stderr.
 */
export function assertRefusedSetTimeConditionPanicked(
  outcome: RawProbeOutcome,
  label: string
): void {
  expect(outcome.setRequestWritten, `${label}: setBreakpoints/setFunctionBreakpoints was never sent`).toBe(true);
  expect(outcome.setResponseReceived, `${label}: set request answered cleanly instead of panicking (guard is too wide!)`).toBe(false);
  expect(outcome.adapterExitCode, `${label}: adapter exited cleanly with status 0 instead of panicking`).not.toBe(0);
  expect(
    outcome.stderrText,
    `${label}: expected expressions/mod.rs:30 panic on stderr, got ${JSON.stringify(outcome.stderrText)}`
  ).toMatch(SET_PANIC_STDERR_PATTERN);
}

/**
 * Strict survival + session-usability assertion for accepted rows (M3):
 * the logpoint line must not pause execution, the subsequent pause breakpoint
 * must hit, `threads` + `stackTrace` + `scopes` + `variables` must all succeed
 * while paused, any expected logpoint output must appear, and the debuggee
 * must finish with exit code 0.
 */
export function assertAcceptedProbeSurvived(
  outcome: RawProbeOutcome,
  label: string,
  options?: { isLogpoint?: boolean; expectOutputContains?: string }
): void {
  expect(outcome.setRequestWritten, `${label}: breakpoint request not sent`).toBe(true);
  expect(outcome.setResponseReceived, `${label}: breakpoint request not answered`).toBe(true);
  expect(outcome.debuggeeLaunched, `${label}: launch did not complete`).toBe(true);
  expect(outcome.breakpointsVerified, `${label}: both breakpoints must bind by the pause`).toBe(true);
  expect(outcome.killedByHarness, `${label}: adapter hung and was killed by harness`).toBe(false);
  if (options?.isLogpoint !== false) {
    expect(outcome.stopsAtLogpoint, `${label}: logpoint paused execution instead of logging`).toBe(0);
  }
  expect(outcome.reachedPause, `${label}: never reached pausing breakpoint (stderr=${outcome.stderrSummary})`).toBe(true);
  expect(outcome.sessionUsable, `${label}: session failed post-logpoint threads/stackTrace/scopes/variables inspection`).toBe(true);
  if (options?.expectOutputContains !== undefined) {
    expect(
      outcome.logpointOutput.join('\n'),
      `${label}: missing expected logpoint output ${JSON.stringify(options.expectOutputContains)}`
    ).toContain(options.expectOutputContains);
  }
  expect(outcome.exitCode, `${label}: debuggee exit code`).toBe(0);
}

/**
 * The measured shape of an `evaluate` that CodeLLDB 1.12.3's preparer aborts on
 * (issue #1487). Unlike a logpoint or condition panic (inside LLDB's
 * breakpoint callback, which cannot unwind), this panic unwinds on the
 * session's own task: stderr carries
 * `thread 'main' panicked at src\codelldb\src\expressions\mod.rs:30:46:` and
 * `called \`Result::unwrap()\` on an \`Err\` value: ParseIntError { kind: PosOverflow }`,
 * the request is never answered, the adapter closes the DAP connection while
 * it is pending (before the harness closes its side), and the process ends on
 * its own. Its exit status was measured on Windows (`0`); elsewhere it is
 * unmeasured, so any self-exit status counts, with the panic text required.
 */
const EVALUATE_PANIC_STDERR_PATTERN =
  /panicked at .*expressions[\\/]mod\.rs:30[\s\S]*ParseIntError \{ kind: PosOverflow \}/;
const WINDOWS_EVALUATE_PANIC_EXIT_CODE = 0;

export function evaluateEvaluateProbeAbort(
  outcome: Pick<
    RawProbeOutcome,
    'evaluateWritten' | 'evaluateAnswered' | 'evaluatePendingAtPeerClose' | 'killedByHarness' | 'adapterExitCode' | 'adapterSignal' | 'stderrText'
  >,
  platform: NodeJS.Platform = process.platform
): { aborted: true } | { aborted: false; reason: string } {
  if (!outcome.evaluateWritten) {
    return { aborted: false, reason: 'the request was never written' };
  }
  if (outcome.evaluateAnswered) {
    return { aborted: false, reason: 'the request was answered instead of aborting (guard is too wide!)' };
  }
  if (!outcome.evaluatePendingAtPeerClose) {
    return { aborted: false, reason: 'the adapter did not close the connection while the request was pending (a timeout, not an abort)' };
  }
  if (outcome.killedByHarness) {
    return { aborted: false, reason: 'adapter survived until harness kill instead of aborting' };
  }
  if (platform === 'win32' && !(outcome.adapterExitCode === WINDOWS_EVALUATE_PANIC_EXIT_CODE && outcome.adapterSignal === null)) {
    return {
      aborted: false,
      reason: `expected the measured Windows self-exit status 0 after the unwinding panic, got code=${outcome.adapterExitCode} signal=${outcome.adapterSignal}`
    };
  }
  if (!EVALUATE_PANIC_STDERR_PATTERN.test(outcome.stderrText)) {
    return { aborted: false, reason: `expected the expressions/mod.rs:30 ParseIntError panic on stderr, got ${JSON.stringify(outcome.stderrText)}` };
  }
  return { aborted: true };
}

/** Windows' `STATUS_STACK_OVERFLOW`, the exit status of an engine whose main thread overflowed its stack. */
const WINDOWS_STACK_OVERFLOW_EXIT_CODE = 0xc00000fd;

/**
 * A nesting row's live abort (issue #1487, Major 1): the request was written,
 * never answered, and the engine ended on its own with a stack overflow.
 */
export function assertEvaluateOverflowedStack(outcome: RawProbeOutcome, label: string): void {
  expect(outcome.reachedPause, `${label}: the session never paused before the evaluate`).toBe(true);
  expect(outcome.evaluateWritten, `${label}: the request was never written`).toBe(true);
  expect(outcome.evaluateAnswered, `${label}: answered instead of aborting (the limit is too low!)`).toBe(false);
  expect(outcome.killedByHarness, `${label}: the adapter hung instead of aborting`).toBe(false);
  expect(outcome.adapterExitCode, `${label}: exit status`).toBe(WINDOWS_STACK_OVERFLOW_EXIT_CODE);
  expect(outcome.stderrText, `${label}: stderr`).toMatch(/thread 'main' \(\d+\) has overflowed its stack/);
}

/**
 * Strict abort assertion for refused `evaluate` rows (issue #1487): the session
 * paused, the request was written and never answered, and the process ended on
 * its own after the `expressions/mod.rs:30` panic.
 */
export function assertRefusedEvaluateAborted(outcome: RawProbeOutcome, label: string, platform: NodeJS.Platform = process.platform): void {
  expect(outcome.reachedPause, `${label}: the session never paused before the evaluate`).toBe(true);
  const verdict = evaluateEvaluateProbeAbort(outcome, platform);
  if (!verdict.aborted) {
    throw new Error(`${label}: ${verdict.reason} (response=${JSON.stringify(outcome.evaluateResponse)})`);
  }
}

/** Survival assertion for sent `evaluate` rows (issue #1487). */
export function assertSentEvaluateSurvived(outcome: RawProbeOutcome, label: string): void {
  expect(outcome.reachedPause, `${label}: the session never paused (stderr=${outcome.stderrSummary})`).toBe(true);
  expect(outcome.evaluateAnswered, `${label}: evaluate was not answered`).toBe(true);
  expect(outcome.followUpSucceeded, `${label}: the follow-up evaluate failed`).toBe(true);
  expect(outcome.sessionUsable, `${label}: session failed post-evaluate inspection`).toBe(true);
  expect(outcome.killedByHarness, `${label}: adapter hung and was killed by harness`).toBe(false);
  expect(outcome.exitCode, `${label}: debuggee exit code`).toBe(0);
}

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Failed to allocate ephemeral TCP port'));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function connectTcpWithRetry(
  port: number,
  child: ChildProcess,
  timeoutMs = 10_000
): Promise<net.Socket> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `CodeLLDB exited before accepting TCP connection (code=${child.exitCode}, signal=${child.signalCode})`
      );
    }
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        sock.once('connect', () => {
          sock.removeAllListeners('error');
          resolve(sock);
        });
        sock.once('error', (err) => {
          sock.destroy();
          reject(err);
        });
      });
      return socket;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  throw new Error(`Timed out connecting to CodeLLDB on port ${port}: ${String(lastErr)}`);
}

interface ProbeSpec {
  mode: 'logpoint' | 'line-condition' | 'function-condition' | 'evaluate';
  evaluate?: {
    command: 'evaluate' | 'dataBreakpointInfo';
    text: string;
    context?: string;
    withFrameId: boolean;
    followUp: string;
  };
  adapterSettings?: Record<string, unknown>;
  logMessage?: string;
  condition?: string;
  functionName?: string;
  expressions?: CodeLldbExpressionType;
  logpointLine?: number;
  pauseLine?: number;
  expectSetTimePanic?: boolean;
}

async function runRawCodeLldbProbe(
  codelldbExecutable: string,
  target: RawProbeTarget,
  spec: ProbeSpec
): Promise<RawProbeOutcome> {
  const port = await allocatePort();
  const rawEngineArgs = buildCodeLLDBArgs(codelldbExecutable, port, process.platform);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...(target.cobolShim?.extraEnv ?? {})
  };
  if (process.platform === 'win32') {
    env.LLDB_USE_NATIVE_PDB_READER = '1';
    if (target.language === 'rust') {
      env.RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu';
    }
  }
  configurePythonEnvironment(env, codelldbExecutable);

  const spawnCmd = target.cobolShim ? process.execPath : codelldbExecutable;
  const spawnArgs = target.cobolShim
    ? [
        target.cobolShim.shimPath,
        ...buildShimArgs({
          listenPort: port,
          manifestDirs: [target.cobolShim.manifestDir],
          engineCommand: [
            resolveCommand(codelldbExecutable),
            ...rawEngineArgs.filter(
              (arg, idx, all) => !(arg === '--port' || (idx > 0 && all[idx - 1] === '--port'))
            )
          ]
        })
      ]
    : rawEngineArgs;

  const child = spawn(spawnCmd, spawnArgs, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stderrText = '';
  let setPanicResolve: (() => void) | undefined;
  const setPanicObserved = new Promise<void>((resolve) => {
    setPanicResolve = resolve;
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
    if (SET_PANIC_STDERR_PATTERN.test(stderrText)) {
      setPanicResolve?.();
    }
  });

  const stderrClosedPromise = new Promise<void>((resolve) => {
    if (!child.stderr) {
      resolve();
      return;
    }
    child.stderr.once('end', () => resolve());
    child.stderr.once('close', () => resolve());
    child.stderr.once('error', () => resolve());
  });

  let childExited = false;
  const childExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => {
      childExited = true;
      resolve({ code: child.exitCode, signal: child.signalCode });
    });
    child.once('exit', (code, signal) => {
      childExited = true;
      resolve({ code, signal });
    });
  });

  let socket: net.Socket | undefined;
  const prePauseConsoleLines: string[] = [];
  let debuggeeExitCode: number | null = null;
  let setRequestWritten = false;
  let setResponseReceived = false;
  let breakpointsVerified = false;
  let debuggeeLaunched = false;
  let stopsAtLogpoint = 0;
  let reachedPause = false;
  let sessionUsable = false;
  let killedByHarness = false;
  let evaluateWritten = false;
  let evaluateAnswered = false;
  let evaluateResponse: RawProbeOutcome['evaluateResponse'];
  let followUpSucceeded = false;
  let harnessClosing = false;
  let peerClosedBeforeHarness = false;
  let evaluatePendingAtPeerClose = false;

  const effectiveLogpointLine = spec.logpointLine ?? target.logpointLine;
  const effectivePauseLine = spec.pauseLine ?? target.pauseLine;

  try {
    socket = await connectTcpWithRetry(port, child);
    const decoder = new DapFrameDecoder();
    let seq = 1;
    const pending = new Map<
      number,
      { resolve: (res: DebugProtocol.Response) => void; reject: (err: Error) => void }
    >();
    const eventWaiters: Array<{
      predicate: (evt: DebugProtocol.Event) => boolean;
      resolve: (evt: DebugProtocol.Event) => void;
      reject: (err: Error) => void;
    }> = [];
    const bufferedEvents: DebugProtocol.Event[] = [];

    const failPending = (reason: Error) => {
      for (const waiter of pending.values()) {
        waiter.reject(reason);
      }
      pending.clear();
      while (eventWaiters.length > 0) {
        eventWaiters.shift()!.reject(reason);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      for (const msg of decoder.push(chunk)) {
        if (msg.type === 'response') {
          const resp = msg as DebugProtocol.Response;
          const waiter = pending.get(resp.request_seq);
          if (waiter) {
            pending.delete(resp.request_seq);
            waiter.resolve(resp);
          }
        } else if (msg.type === 'event') {
          const evt = msg as DebugProtocol.Event;
          if (evt.event === 'output') {
            const body = (evt.body ?? {}) as { category?: string; output?: string };
            if ((body.category ?? 'console') === 'console' && typeof body.output === 'string') {
              const trimmed = body.output.trimEnd();
              if (!reachedPause && !trimmed.startsWith('Launching:')) {
                prePauseConsoleLines.push(trimmed);
              }
            }
          } else if (evt.event === 'exited') {
            const body = (evt.body ?? {}) as { exitCode?: number };
            if (typeof body.exitCode === 'number') {
              debuggeeExitCode = body.exitCode;
            }
          }
          const idx = eventWaiters.findIndex((w) => w.predicate(evt));
          if (idx >= 0) {
            const [matched] = eventWaiters.splice(idx, 1);
            matched.resolve(evt);
          } else {
            bufferedEvents.push(evt);
          }
        } else if (msg.type === 'request') {
          const req = msg as DebugProtocol.Request;
          if (req.command === 'runInTerminal') {
            socket?.write(
              encodeDapMessage({
                seq: seq++,
                type: 'response',
                request_seq: req.seq,
                success: true,
                command: req.command,
                body: {}
              } as DebugProtocol.Response)
            );
          }
        }
      }
    });

    socket.on('error', (err) => failPending(err instanceof Error ? err : new Error(String(err))));
    socket.on('close', () => {
      if (!harnessClosing) {
        peerClosedBeforeHarness = true;
        evaluatePendingAtPeerClose = evaluateWritten && !evaluateAnswered;
      }
      failPending(new Error('DAP socket closed'));
    });

    const sendRequest = (
      command: string,
      commandArgs?: Record<string, unknown>,
      timeoutMs = 15_000,
      onWritten?: () => void
    ): Promise<DebugProtocol.Response> =>
      new Promise((resolve, reject) => {
        if (!socket || socket.destroyed) {
          reject(new Error(`Socket closed before sending ${command}`));
          return;
        }
        const requestSeq = seq++;
        const timer = setTimeout(() => {
          pending.delete(requestSeq);
          reject(new Error(`Timed out waiting for DAP ${command} response`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(requestSeq, {
          resolve: (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          }
        });
        socket.write(
          encodeDapMessage({
            seq: requestSeq,
            type: 'request',
            command,
            arguments: commandArgs
          } as DebugProtocol.Request),
          () => onWritten?.()
        );
      });

    const waitForEvent = (
      predicate: (evt: DebugProtocol.Event) => boolean,
      timeoutMs = 15_000
    ): Promise<DebugProtocol.Event> => {
      const existingIdx = bufferedEvents.findIndex(predicate);
      if (existingIdx >= 0) {
        const [found] = bufferedEvents.splice(existingIdx, 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = eventWaiters.findIndex((w) => w.resolve === wrappedResolve);
          if (i >= 0) eventWaiters.splice(i, 1);
          reject(new Error('Timed out waiting for DAP event'));
        }, timeoutMs);
        timer.unref?.();
        const wrappedResolve = (evt: DebugProtocol.Event) => {
          clearTimeout(timer);
          resolve(evt);
        };
        const wrappedReject = (err: Error) => {
          clearTimeout(timer);
          reject(err);
        };
        eventWaiters.push({ predicate, resolve: wrappedResolve, reject: wrappedReject });
      });
    };

    // --- Phase 1: Setup (NEVER swallowed — errors here fail the test outright) ---
    const initRes = await sendRequest('initialize', {
      clientID: 'codelldb-logpoint-corpus',
      adapterID: 'lldb',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
      supportsVariableType: true
    });
    if (!initRes.success) {
      throw new Error(`DAP initialize failed: ${JSON.stringify(initRes)}`);
    }

    const launchPromise = sendRequest('launch', {
      program: target.binaryPath,
      cwd: path.dirname(target.binaryPath),
      stopOnEntry: false,
      terminal: 'console',
      sourceLanguages: [target.language === 'cobol' ? 'cpp' : target.language],
      ...(target.cobolShim ? { env: target.cobolShim.extraEnv } : {}),
      ...(target.cobolShim
        ? {
            [COBOL_PRIVATE_KEY]: {
              manifestDirs: [target.cobolShim.manifestDir],
              entrySource: target.sourcePath
            }
          }
        : {}),
      ...(spec.expressions ? { expressions: spec.expressions } : {}),
      ...(spec.adapterSettings ? { _adapterSettings: spec.adapterSettings } : {})
    });

    // A shim refusal can end the probe before configurationDone answers the pending launch.
    void launchPromise.catch(() => undefined);
    await waitForEvent((e) => e.event === 'initialized');

    // Before configurationDone the COBOL shim can report a location with no loaded code yet.
    type ProbeBreakpoint = DebugProtocol.Breakpoint & { locationFound?: boolean };
    const planted = (response: DebugProtocol.Response, count: number): ProbeBreakpoint[] => {
      const bps = (response.body as { breakpoints?: ProbeBreakpoint[] } | undefined)?.breakpoints ?? [];
      if (bps.length !== count || bps.some(bp => bp.verified !== true && bp.locationFound !== true)) {
        throw new Error(`${response.command}: expected ${count} located breakpoint(s): ${JSON.stringify(bps)}`);
      }
      return bps;
    };
    let first: ProbeBreakpoint | undefined;
    let pause: ProbeBreakpoint;
    let boundFirstLine = effectiveLogpointLine;
    let boundPauseLine = effectivePauseLine;

    if (spec.mode === 'evaluate') {
      const pauseSetup = await sendRequest('setBreakpoints', {
        source: { path: target.sourcePath },
        breakpoints: [{ line: effectivePauseLine }]
      });
      setResponseReceived = pauseSetup.success;
      setRequestWritten = true;
      if (!pauseSetup.success) {
        throw new Error(`Failed setting pause breakpoint: ${JSON.stringify(pauseSetup)}`);
      }
      // An evaluate probe plants only the pause breakpoint: there is no first one.
      [pause] = planted(pauseSetup, 1);
      boundPauseLine = pause.line ?? effectivePauseLine;
    } else if (spec.mode === 'function-condition') {
      // Plant pausing line breakpoint first so an accepted false/dropped function condition still pauses at pauseLine.
      const pauseSetup = await sendRequest('setBreakpoints', {
        source: { path: target.sourcePath },
        breakpoints: [{ line: effectivePauseLine }]
      });
      if (!pauseSetup.success) {
        throw new Error(`Failed setting pause breakpoint: ${JSON.stringify(pauseSetup)}`);
      }
      [pause] = planted(pauseSetup, 1);
      boundPauseLine = pause.line ?? effectivePauseLine;

      const fnReqPromise = sendRequest(
        'setFunctionBreakpoints',
        {
          breakpoints: [{ name: spec.functionName ?? target.functionName, condition: spec.condition }]
        },
        spec.expectSetTimePanic ? 1_500 : 10_000,
        () => {
          setRequestWritten = true;
        }
      );

      if (spec.expectSetTimePanic) {
        await Promise.race([
          setPanicObserved,
          fnReqPromise.then(() => {
            setResponseReceived = true;
          }).catch(() => undefined)
        ]);
        // Give any unexpectedly fast response or pipe-buffered stderr panic a brief window to arrive.
        if (!SET_PANIC_STDERR_PATTERN.test(stderrText) && !setResponseReceived) {
          await Promise.race([
            setPanicObserved,
            stderrClosedPromise,
            fnReqPromise.then(() => {
              setResponseReceived = true;
            }).catch(() => undefined),
            new Promise<void>((r) => {
              const t = setTimeout(r, 1_500);
              t.unref?.();
            })
          ]);
          if (!SET_PANIC_STDERR_PATTERN.test(stderrText) && !setResponseReceived) {
            await Promise.race([
              setPanicObserved,
              stderrClosedPromise,
              new Promise<void>((r) => {
                const t = setTimeout(r, 1_500);
                t.unref?.();
              })
            ]);
          }
        }
        launchPromise.catch(() => undefined);
        return buildOutcome();
      }

      const fnRes = await fnReqPromise;
      setResponseReceived = true;
      if (!fnRes.success) {
        throw new Error(`setFunctionBreakpoints failed: ${JSON.stringify(fnRes)}`);
      }
      [first] = planted(fnRes, 1);
    } else {
      const firstBp: DebugProtocol.SourceBreakpoint =
        spec.mode === 'logpoint'
          ? {
              line: effectiveLogpointLine,
              logMessage: spec.logMessage,
              ...(spec.condition !== undefined ? { condition: spec.condition } : {})
            }
          : {
              line: effectiveLogpointLine,
              condition: spec.condition
            };

      const bpReqPromise = sendRequest(
        'setBreakpoints',
        {
          source: { path: target.sourcePath },
          breakpoints: [firstBp, { line: effectivePauseLine }]
        },
        spec.expectSetTimePanic ? 1_500 : 10_000,
        () => {
          setRequestWritten = true;
        }
      );

      if (spec.expectSetTimePanic) {
        await Promise.race([
          setPanicObserved,
          bpReqPromise.then(() => {
            setResponseReceived = true;
          }).catch(() => undefined)
        ]);
        if (!SET_PANIC_STDERR_PATTERN.test(stderrText) && !setResponseReceived) {
          await Promise.race([
            setPanicObserved,
            stderrClosedPromise,
            bpReqPromise.then(() => {
              setResponseReceived = true;
            }).catch(() => undefined),
            new Promise<void>((r) => {
              const t = setTimeout(r, 1_500);
              t.unref?.();
            })
          ]);
          if (!SET_PANIC_STDERR_PATTERN.test(stderrText) && !setResponseReceived) {
            await Promise.race([
              setPanicObserved,
              stderrClosedPromise,
              new Promise<void>((r) => {
                const t = setTimeout(r, 1_500);
                t.unref?.();
              })
            ]);
          }
        }
        launchPromise.catch(() => undefined);
        return buildOutcome();
      }

      const bpRes = await bpReqPromise;
      setResponseReceived = true;
      if (!bpRes.success) {
        throw new Error(`setBreakpoints failed: ${JSON.stringify(bpRes)}`);
      }
      [first, pause] = planted(bpRes, 2);
      boundFirstLine = first.line ?? effectiveLogpointLine;
      boundPauseLine = pause.line ?? effectivePauseLine;
    }

    const firstBpId = first?.id;
    const pauseBpId = pause.id;
    const configRes = await sendRequest('configurationDone', {});
    if (!configRes.success) {
      throw new Error(`configurationDone failed: ${JSON.stringify(configRes)}`);
    }
    const launchRes = await launchPromise;
    if (!launchRes.success) {
      throw new Error(`launch failed: ${JSON.stringify(launchRes)}`);
    }
    debuggeeLaunched = true;

    // --- Phase 2: Execution (may drop socket if hit-time logpoint panics CodeLLDB) ---
    const targetBasename = path.basename(target.sourcePath).toLowerCase();
    try {
      let pausedThreadId = 1;
      for (let stops = 0; stops < 8 && !reachedPause; stops += 1) {
        const evt = await waitForEvent((e) => e.event === 'stopped' || e.event === 'terminated');
        if (evt.event === 'terminated') {
          break;
        }
        const stopBody = (evt.body ?? {}) as { threadId?: number; hitBreakpointIds?: number[] };
        const threadId = stopBody.threadId ?? 1;
        const threadsRes = await sendRequest('threads');
        const stackRes = await sendRequest('stackTrace', { threadId, startFrame: 0, levels: 10 });
        if (threadsRes.success && stackRes.success) {
          const frames =
            ((stackRes.body ?? {}) as {
              stackFrames?: Array<{ id?: number; line?: number; source?: { path?: string } }>;
            }).stackFrames ?? [];
          const hitFirstBp =
            (typeof firstBpId === 'number' &&
              Array.isArray(stopBody.hitBreakpointIds) &&
              stopBody.hitBreakpointIds.includes(firstBpId)) ||
            (spec.mode !== 'function-condition' && frames.some(
              (f) =>
                f.line === boundFirstLine &&
                typeof f.source?.path === 'string' &&
                path.basename(f.source.path).toLowerCase() === targetBasename
            ));
          if (hitFirstBp && boundFirstLine !== boundPauseLine) {
            stopsAtLogpoint += 1;
          }

          const hitPauseId =
            typeof pauseBpId === 'number' &&
            Array.isArray(stopBody.hitBreakpointIds) &&
            stopBody.hitBreakpointIds.includes(pauseBpId);
          const matchingPauseFrame = frames.find(
            (f) =>
              f.line === boundPauseLine &&
              typeof f.source?.path === 'string' &&
              path.basename(f.source.path).toLowerCase() === targetBasename
          );
          if ((hitPauseId || matchingPauseFrame !== undefined) && frames.length > 0) {
            reachedPause = true;
            pausedThreadId = threadId;
            // Prove the session is genuinely usable after the logpoint fired by
            // inspecting scopes AND local variables on the paused frame (M3).
            const frameId = matchingPauseFrame?.id ?? frames[0]?.id;
            if (typeof frameId === 'number') {
              const scopesRes = await sendRequest('scopes', { frameId });
              const scopes =
                ((scopesRes.body ?? {}) as {
                  scopes?: Array<{ name?: string; variablesReference?: number }>;
                }).scopes ?? [];
              const localScope =
                scopes.find((s) => s.name === 'Local' || s.name === 'Locals') ?? scopes[0];
              if (scopesRes.success && localScope && typeof localScope.variablesReference === 'number') {
                const varsRes = await sendRequest('variables', {
                  variablesReference: localScope.variablesReference
                });
                const vars = ((varsRes.body ?? {}) as { variables?: unknown[] }).variables ?? [];
                sessionUsable = varsRes.success && vars.length > 0;
              }
            }
            if (spec.evaluate) {
              const probe = spec.evaluate;
              const probeArgs =
                probe.command === 'dataBreakpointInfo'
                  ? { name: probe.text, ...(probe.withFrameId && typeof frameId === 'number' ? { frameId } : {}) }
                  : {
                      expression: probe.text,
                      ...(probe.context !== undefined ? { context: probe.context } : {}),
                      ...(probe.withFrameId && typeof frameId === 'number' ? { frameId } : {})
                    };
              const answer = await sendRequest(probe.command, probeArgs, 10_000, () => {
                evaluateWritten = true;
              });
              evaluateAnswered = true;
              evaluateResponse = {
                success: answer.success,
                message: answer.message,
                result: ((answer.body ?? {}) as { result?: string; description?: string }).result ??
                  ((answer.body ?? {}) as { description?: string }).description
              };
              const followUp = await sendRequest('evaluate', {
                expression: probe.followUp,
                context: 'variables',
                ...(typeof frameId === 'number' ? { frameId } : {})
              });
              followUpSucceeded = followUp.success;
              const threadsAfter = await sendRequest('threads');
              sessionUsable = sessionUsable && threadsAfter.success;
            }
            break;
          }
        }
        await sendRequest('continue', { threadId });
      }

      if (reachedPause) {
        await sendRequest('setBreakpoints', {
          source: { path: target.sourcePath },
          breakpoints: []
        });
        if (spec.mode === 'function-condition') {
          await sendRequest('setFunctionBreakpoints', { breakpoints: [] });
        }
        await sendRequest('continue', { threadId: pausedThreadId });
        await waitForEvent((e) => e.event === 'terminated' || e.event === 'exited');
      }

      await sendRequest('disconnect', { terminateDebuggee: true }, 3_000).catch(() => undefined);
    } catch {
      // Expected ONLY when a hit-time panic aborts CodeLLDB and closes the DAP socket;
      // wait below for the natural process exit before any fallback kill.
    }

    // The event buffer also captures changes that raced the launch response.
    const verified = (bp: ProbeBreakpoint) => bp.verified === true || bufferedEvents.some(evt => {
      if (evt.event !== 'breakpoint' || typeof bp.id !== 'number') return false;
      const body = evt.body as DebugProtocol.BreakpointEvent['body'];
      return body.reason === 'changed' && body.breakpoint.id === bp.id && body.breakpoint.verified === true;
    });
    breakpointsVerified = (first === undefined || verified(first) || stopsAtLogpoint > 0) && (verified(pause) || reachedPause);

    // Close the client socket after `disconnect` so CodeLLDB's `--port` session loop
    // sees EOF and exits naturally, or give a crashing CodeLLDB process up to 5 s to
    // report its own OS abort exit status before considering it hung.
    harnessClosing = true;
    socket?.destroy();
    if (!childExited) {
      await Promise.race([
        childExitPromise,
        new Promise((r) => {
          const t = setTimeout(r, 5_000);
          t.unref?.();
        })
      ]);
    }
    return await buildOutcome();
  } finally {
    harnessClosing = true;
    socket?.destroy();
    if (!childExited) {
      killedByHarness = true;
      try {
        child.kill();
      } catch {
        // Already exited
      }
      await childExitPromise;
    }
  }

  async function buildOutcome(): Promise<RawProbeOutcome> {
    harnessClosing = true;
    socket?.destroy();
    if (!childExited) {
      killedByHarness = true;
      try {
        child.kill();
      } catch {
        // Already exited
      }
    }
    const exit = await childExitPromise;
    await Promise.race([
      stderrClosedPromise,
      new Promise<void>((r) => {
        const t = setTimeout(r, 1_000);
        t.unref?.();
      })
    ]);
    const panicLine =
      stderrText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(
          (l) =>
            l.includes('panicked at') ||
            l.includes('non-unwinding panic') ||
            l.includes('Invlaid format')
        ) ??
      stderrText.trim().split(/\r?\n/).slice(-1)[0] ??
      '';

    return {
      setRequestWritten,
      setResponseReceived,
      breakpointsVerified,
      debuggeeLaunched,
      stopsAtLogpoint,
      reachedPause,
      sessionUsable,
      killedByHarness,
      exitCode: debuggeeExitCode,
      adapterExitCode: exit.code,
      adapterSignal: exit.signal,
      logpointOutput: prePauseConsoleLines,
      stderrText,
      stderrSummary: panicLine,
      peerClosedBeforeHarness,
      ...(spec.mode === 'evaluate'
        ? { evaluateWritten, evaluateAnswered, evaluateResponse, followUpSucceeded, evaluatePendingAtPeerClose }
        : {})
    };
  }
}

describe('CodeLLDB 1.12.3 differential logpoint & condition corpus guarantee (issue #1358)', () => {
  let codelldbPath: string | null = null;
  let codelldbSkipReason: string | undefined;
  let rustTarget: RawProbeTarget | null = null;
  let rustSkipReason: string | undefined;
  let cppTarget: RawProbeTarget | null = null;
  let cppSkipReason: string | undefined;
  let cobolTarget: RawProbeTarget | null = null;
  let cobolSkipReason: string | undefined;

  beforeAll(async () => {
    const resolved = await resolveCodeLLDBExecutableWithSource();
    if (!resolved || !existsSync(resolved.path)) {
      codelldbSkipReason = `Vendored CodeLLDB binary is not present on disk (resolved=${JSON.stringify(resolved)})`;
      console.log(`[codelldb-logpoint-corpus.test.ts] ${codelldbSkipReason}`);
      return;
    }
    if (resolved.source !== 'vendored') {
      codelldbSkipReason = `Resolved CodeLLDB source is '${resolved.source}', expected 'vendored' (${resolved.path})`;
      console.log(`[codelldb-logpoint-corpus.test.ts] ${codelldbSkipReason}`);
      return;
    }
    codelldbPath =
      prepareCodelldbExecutablePath(resolved.path, process.platform, undefined, privateStatePath) ??
      resolved.path;

    const spawnCheck = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
      try {
        const probe = spawn(codelldbPath!, ['--help'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
        let out = '';
        probe.stdout?.on('data', (d: Buffer) => {
          out += d.toString();
        });
        probe.stderr?.on('data', (d: Buffer) => {
          out += d.toString();
        });
        probe.once('error', (err) => resolve({ ok: false, detail: String(err) }));
        probe.once('exit', (code, sig) =>
          resolve({ ok: code === 0, detail: `code=${code} sig=${sig} out=${out.trim()}` })
        );
      } catch (err) {
        resolve({ ok: false, detail: String(err) });
      }
    });
    if (!spawnCheck.ok) {
      codelldbSkipReason = `OS or sandbox blocked spawning CodeLLDB at ${codelldbPath} (${spawnCheck.detail})`;
      console.log(`[codelldb-logpoint-corpus.test.ts] ${codelldbSkipReason}`);
      codelldbPath = null;
      return;
    }

    if (hasRust) {
      try {
        const { sourcePath, binaryPath } = await prepareRustExample('hello_world');
        rustTarget = {
          language: 'rust',
          sourcePath,
          binaryPath,
          logpointLine: 19,
          pauseLine: 23,
          functionName: 'calculate_sum',
          evaluateVariable: 'result'
        };
      } catch (err) {
        rustSkipReason = `Rust fixture build failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      rustSkipReason = 'Rust toolchain (rustc/cargo) not available';
    }
    console.log(
      `[codelldb-logpoint-corpus.test.ts] Rust target: ${rustTarget ? rustTarget.binaryPath : rustSkipReason}`
    );

    if (hasCppToolchain()) {
      try {
        const { sourcePath, binaryPath } = prepareCppExample('hello_world');
        cppTarget = {
          language: 'cpp',
          sourcePath,
          binaryPath,
          logpointLine: 10,
          pauseLine: 18,
          functionName: 'compute_answer',
          evaluateVariable: 'count'
        };
      } catch (err) {
        cppSkipReason = `C++ fixture build failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      cppSkipReason = 'C/C++ compiler (g++/clang++) not available';
    }
    console.log(
      `[codelldb-logpoint-corpus.test.ts] C++ target: ${cppTarget ? cppTarget.binaryPath : cppSkipReason}`
    );

    const shimPath = path.resolve(
      __dirname,
      '../../../packages/adapter-cobol/dist/shim',
      SHIM_ENTRY_BASENAME
    );
    const cobc = await findCobc();
    if (!existsSync(shimPath)) {
      cobolSkipReason = `Bundled COBOL shim missing at ${shimPath} (run npm run build first)`;
    } else if (!cobc) {
      cobolSkipReason = 'GnuCOBOL (cobc) toolchain not available';
    } else {
      try {
        const helloSource = cobolSourcePath('hello');
        const builder = new GnuCobolBuilder({ cobc, platform: process.platform });
        const built = await builder.build({ program: helloSource, mode: 'executable' });
        if (!built.success || !built.binaryPath || !built.artifactDir) {
          cobolSkipReason = `COBOL fixture build failed: ${built.error ?? 'missing binary/manifest'}`;
        } else {
          cobolTarget = {
            language: 'cobol',
            sourcePath: helloSource,
            binaryPath: built.binaryPath,
            logpointLine: 37,
            pauseLine: 48,
            functionName: '2000-COMPUTE',
            evaluateVariable: 'WS-TOTAL',
            cobolShim: {
              shimPath,
              manifestDir: built.artifactDir,
              extraEnv: cobcEnvironment(cobc, {}, process.platform)
            }
          };
        }
      } catch (err) {
        cobolSkipReason = `COBOL fixture build threw: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    console.log(
      `[codelldb-logpoint-corpus.test.ts] COBOL target: ${cobolTarget ? cobolTarget.binaryPath : cobolSkipReason}`
    );
  }, 120_000);

  it('rejects false-abort outcomes for the evaluate rows (issue #1487 mutation fence)', () => {
    const measured = {
      evaluateWritten: true,
      evaluateAnswered: false,
      evaluatePendingAtPeerClose: true,
      killedByHarness: false,
      adapterExitCode: 0,
      adapterSignal: null,
      stderrText:
        "thread 'main' (47024) panicked at src\\codelldb\\src\\expressions\\mod.rs:30:46:\n" +
        'called `Result::unwrap()` on an `Err` value: ParseIntError { kind: PosOverflow }\n'
    };
    expect(evaluateEvaluateProbeAbort(measured, 'win32')).toEqual({ aborted: true });
    expect(evaluateEvaluateProbeAbort({ ...measured, adapterExitCode: 255 }, 'linux')).toEqual({ aborted: true });
    expect(evaluateEvaluateProbeAbort({ ...measured, evaluateWritten: false }, 'win32').aborted).toBe(false);
    expect(evaluateEvaluateProbeAbort({ ...measured, evaluateAnswered: true }, 'win32').aborted).toBe(false);
    // A request that timed out while the engine stayed up, then a clean exit once the harness hung up.
    expect(evaluateEvaluateProbeAbort({ ...measured, evaluatePendingAtPeerClose: false }, 'win32').aborted).toBe(false);
    expect(evaluateEvaluateProbeAbort({ ...measured, killedByHarness: true }, 'win32').aborted).toBe(false);
    expect(evaluateEvaluateProbeAbort({ ...measured, adapterExitCode: 1 }, 'win32').aborted).toBe(false);
    expect(evaluateEvaluateProbeAbort({ ...measured, stderrText: '' }, 'linux').aborted).toBe(false);
    expect(
      evaluateEvaluateProbeAbort({ ...measured, stderrText: 'panicked at src/codelldb/src/debug_session/breakpoints.rs:763' }, 'linux').aborted
    ).toBe(false);
  });

  it('rejects false-abort harness outcomes including skipped sends (H1 mutation fence, M3)', () => {
    const baseOutcome: RawProbeOutcome = {
      setRequestWritten: true,
      setResponseReceived: true,
      breakpointsVerified: true,
      debuggeeLaunched: true,
      stopsAtLogpoint: 0,
      reachedPause: false,
      sessionUsable: false,
      killedByHarness: false,
      exitCode: null,
      adapterExitCode: WINDOWS_FASTFAIL_UNSIGNED,
      adapterSignal: null,
      logpointOutput: [],
      stderrText: "thread '<unnamed>' panicked at src\\codelldb\\src\\debug_session\\breakpoints.rs:763:105:",
      stderrSummary: 'panicked at breakpoints.rs:763'
    };

    // 1. Recorded Windows 0xC0000409 + panic line passes:
    expect(
      evaluateHitProbeAbort(
        {
          killedByHarness: false,
          adapterExitCode: WINDOWS_FASTFAIL_UNSIGNED,
          adapterSignal: null,
          stderrText:
            "thread '<unnamed>' panicked at src\\codelldb\\src\\debug_session\\breakpoints.rs:763:105:"
        },
        'win32'
      )
    ).toEqual({ aborted: true });
    expect(() => assertRefusedHitProbeAborted(baseOutcome, 'valid-win32', 'win32')).not.toThrow();

    // 2. Recorded Linux 255 + panic line passes:
    const linuxStderr =
      "thread '<unnamed>' panicked at src/codelldb/src/debug_session/breakpoints.rs:763:105:\n" +
      'called `Result::unwrap()` on an `Err` value: "Invlaid format specifier"\n' +
      'thread caused non-unwinding panic. aborting.\n' +
      'panic in a function that cannot unwind';
    expect(
      evaluateHitProbeAbort(
        {
          killedByHarness: false,
          adapterExitCode: 255,
          adapterSignal: null,
          stderrText: linuxStderr
        },
        'linux'
      )
    ).toEqual({ aborted: true });
    expect(
      evaluateHitProbeAbort(
        {
          killedByHarness: false,
          adapterExitCode: 255,
          adapterSignal: null,
          stderrText:
            "thread '<unnamed>' panicked at src/codelldb/src/expressions/mod.rs:30:46:\n" +
            'panic in a function that cannot unwind'
        },
        'linux'
      )
    ).toEqual({ aborted: true });
    expect(() =>
      assertRefusedHitProbeAborted(
        { ...baseOutcome, adapterExitCode: 255, adapterSignal: null, stderrText: linuxStderr },
        'valid-linux-255',
        'linux'
      )
    ).not.toThrow();

    // Unmeasured macOS (`darwin`): self-exit (nonzero status or signal) + panic line passes; exit 0 fails:
    expect(
      evaluateHitProbeAbort(
        {
          killedByHarness: false,
          adapterExitCode: null,
          adapterSignal: 'SIGABRT',
          stderrText: linuxStderr
        },
        'darwin'
      )
    ).toEqual({ aborted: true });
    expect(
      evaluateHitProbeAbort(
        {
          killedByHarness: false,
          adapterExitCode: 255,
          adapterSignal: null,
          stderrText: linuxStderr
        },
        'darwin'
      )
    ).toEqual({ aborted: true });
    expect(
      evaluateHitProbeAbort(
        {
          killedByHarness: false,
          adapterExitCode: 0,
          adapterSignal: null,
          stderrText: linuxStderr
        },
        'darwin'
      ).aborted
    ).toBe(false);

    // 3. Exit 0 or harness kill = NOT an abort on any platform:
    for (const plat of ['win32', 'linux', 'darwin'] as const) {
      expect(
        evaluateHitProbeAbort(
          {
            killedByHarness: false,
            adapterExitCode: 0,
            adapterSignal: null,
            stderrText: linuxStderr
          },
          plat
        ).aborted,
        `exit 0 on ${plat}`
      ).toBe(false);
      expect(
        evaluateHitProbeAbort(
          {
            killedByHarness: true,
            adapterExitCode: plat === 'win32' ? WINDOWS_FASTFAIL_UNSIGNED : 255,
            adapterSignal: null,
            stderrText: linuxStderr
          },
          plat
        ).aborted,
        `harness kill on ${plat}`
      ).toBe(false);
      expect(
        evaluateHitProbeAbort(
          {
            killedByHarness: false,
            adapterExitCode: plat === 'win32' ? WINDOWS_FASTFAIL_UNSIGNED : 255,
            adapterSignal: null,
            stderrText: ''
          },
          plat
        ).aborted,
        `missing panic line on ${plat}`
      ).toBe(false);
    }

    // H1 mutation: skipped sending refused message -> MUST FAIL!
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, setRequestWritten: false }, 'H1-no-send', 'win32')
    ).toThrow(/setBreakpoints was never sent/);
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, breakpointsVerified: false }, 'H1-unverified', 'win32')
    ).toThrow(/must both bind/);
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, debuggeeLaunched: false }, 'H1-unlaunched', 'win32')
    ).toThrow(/launch must succeed/);

    // Harness killed a live/wedged process -> MUST FAIL!
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, killedByHarness: true, adapterExitCode: null }, 'harness-kill', 'win32')
    ).toThrow(/survived until harness kill/);
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, killedByHarness: true, adapterExitCode: 255 }, 'linux-harness-kill', 'linux')
    ).toThrow(/survived until harness kill/);

    // Adapter survived or exited without abort code / without panic stderr -> MUST FAIL!
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, reachedPause: true }, 'survived-to-pause', 'win32')
    ).toThrow(/guard is too wide/);
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, adapterExitCode: 0 }, 'exit-0', 'win32')
    ).toThrow(/0xC0000409/);
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, adapterExitCode: 0, adapterSignal: null }, 'linux-exit-0', 'linux')
    ).toThrow(/255/);
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, adapterExitCode: 1, adapterSignal: null }, 'linux-exit-1', 'linux')
    ).toThrow(/255/);
    expect(() =>
      assertRefusedHitProbeAborted({ ...baseOutcome, stderrText: '' }, 'missing-stderr', 'win32')
    ).toThrow(/panic site on stderr/);

    // Set-time condition H1 fences:
    expect(() =>
      assertRefusedSetTimeConditionPanicked(
        { ...baseOutcome, setRequestWritten: false, setResponseReceived: false },
        'H1-cond-no-send'
      )
    ).toThrow(/never sent/);
    expect(() =>
      assertRefusedSetTimeConditionPanicked(
        {
          ...baseOutcome,
          setResponseReceived: true,
          stderrText: 'thread main panicked at src/codelldb/src/expressions/mod.rs:30:46'
        },
        'cond-answered'
      )
    ).toThrow(/guard is too wide/);
    expect(() =>
      assertRefusedSetTimeConditionPanicked(
        {
          ...baseOutcome,
          setResponseReceived: false,
          adapterExitCode: 0,
          stderrText: 'thread main panicked at src/codelldb/src/expressions/mod.rs:30:46'
        },
        'cond-clean-exit-0'
      )
    ).toThrow(/status 0/);
    expect(() =>
      assertRefusedSetTimeConditionPanicked(
        { ...baseOutcome, setResponseReceived: false, stderrText: '' },
        'cond-no-stderr'
      )
    ).toThrow(/mod\.rs:30/);

    // Accepted-probe survival fences (`H3` & `H3b`, Pass 2 Minor):
    const validAccepted: RawProbeOutcome = {
      setRequestWritten: true,
      setResponseReceived: true,
      breakpointsVerified: true,
      debuggeeLaunched: true,
      stopsAtLogpoint: 0,
      reachedPause: true,
      sessionUsable: true,
      killedByHarness: false,
      exitCode: 0,
      adapterExitCode: 0,
      adapterSignal: null,
      logpointOutput: ['count=10 hex=0x0000000a'],
      stderrText: '',
      stderrSummary: ''
    };
    expect(() =>
      assertAcceptedProbeSurvived(validAccepted, 'valid-accepted', {
        isLogpoint: true,
        expectOutputContains: 'count=10'
      })
    ).not.toThrow();
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, setRequestWritten: false }, 'H3-no-send')
    ).toThrow(/breakpoint request not sent/);
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, setResponseReceived: false }, 'H3-no-resp')
    ).toThrow(/breakpoint request not answered/);
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, breakpointsVerified: false }, 'H3-unbound')
    ).toThrow(/both breakpoints must bind/);
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, killedByHarness: true }, 'H3-hung-killed')
    ).toThrow(/killed by harness/);
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, stopsAtLogpoint: 1 }, 'H3-paused-at-logpoint', {
        isLogpoint: true
      })
    ).toThrow(/logpoint paused execution/);
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, reachedPause: false }, 'H3-missed-pause')
    ).toThrow(/never reached pausing breakpoint/);
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, sessionUsable: false }, 'H3-unusable-session')
    ).toThrow(/session failed post-logpoint/);
    expect(() =>
      assertAcceptedProbeSurvived(validAccepted, 'H3b-missing-output', {
        isLogpoint: true,
        expectOutputContains: 'count=999'
      })
    ).toThrow(/missing expected logpoint output/);
    expect(() =>
      assertAcceptedProbeSurvived({ ...validAccepted, exitCode: 1 }, 'H3-nonzero-exit')
    ).toThrow(/debuggee exit code/);
  });

  it('agrees with the guard expectation for every entry in all corpora', () => {
    for (const entry of [...CODELLDB_LOGPOINT_CORPUS, ...CPP_EXTRA_CORPUS]) {
      const mode = entry.expressions ?? 'simple';
      const logReason = validateCodeLldbLogpoint(entry.logMessage, {
        defaultType: mode,
        supportsNativeExpressions: true
      });
      const condReason =
        entry.condition !== undefined
          ? validateCodeLldbCondition(entry.condition, { defaultType: mode, supportsNativeExpressions: true })
          : undefined;
      const guardVerdict = logReason === undefined && condReason === undefined ? 'accepts' : 'refuses';
      expect(guardVerdict, `${entry.label}: ${JSON.stringify(entry.logMessage)}`).toBe(entry.expectedGuard);
    }
    for (const entry of RUST_EXTRA_CORPUS) {
      const logReason = validateCodeLldbLogpoint(entry.logMessage, {
        defaultType: 'simple',
        supportsNativeExpressions: false
      });
      const guardVerdict = logReason === undefined ? 'accepts' : 'refuses';
      expect(guardVerdict, entry.label).toBe(entry.expectedGuard);
    }
    for (const entry of CODELLDB_CONDITION_CORPUS) {
      const mode = entry.expressions ?? 'simple';
      const guardVerdict = validateCodeLldbCondition(entry.condition, mode) === undefined ? 'accepts' : 'refuses';
      expect(guardVerdict, entry.label).toBe(entry.expectedGuard);
    }
    for (const entry of [...CODELLDB_EVALUATE_CORPUS, ...CPP_EVALUATE_EXTRA_CORPUS]) {
      expect(evaluatePolicyVerdict(CppAdapterPolicy, entry, 'count'), `cpp evaluate: ${entry.label}`).toBe(entry.expectedGuard);
    }
    for (const entry of CODELLDB_EVALUATE_CORPUS) {
      expect(evaluatePolicyVerdict(RustAdapterPolicy, entry, 'result'), `rust evaluate: ${entry.label}`).toBe(entry.expectedGuard);
    }
    for (const entry of COBOL_EVALUATE_CORPUS) {
      expect(evaluatePolicyVerdict(CobolAdapterPolicy, entry, 'WS-TOTAL'), `cobol evaluate: ${entry.label}`).toBe(entry.expectedGuard);
    }
    for (const entry of COBOL_SHIM_CORPUS) {
      const reason = CobolAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: entry.logMessage, condition: entry.condition },
        {
          backendVersion: '1.12.3',
          runConfig: entry.expressions ? { expressions: entry.expressions } : {}
        }
      );
      const verdict = reason === undefined ? 'accepts' : 'withholds';
      expect(verdict, entry.label).toBe(entry.expectedPolicy);
    }
  });

  async function runLogpointCorpusOnTarget(
    target: RawProbeTarget,
    entries: readonly CorpusEntry[]
  ): Promise<void> {
    const supportsNativeExpressions = target.language === 'cpp';
    for (const entry of entries) {
      const mode = entry.expressions ?? 'simple';
      const logReason = validateCodeLldbLogpoint(entry.logMessage, {
        defaultType: mode,
        supportsNativeExpressions
      });
      const condReason =
        entry.condition !== undefined
          ? validateCodeLldbCondition(entry.condition, { defaultType: mode, supportsNativeExpressions })
          : undefined;
      const guardVerdict = logReason === undefined && condReason === undefined ? 'accepts' : 'refuses';
      const isSetPanic = entry.panicStage === 'set';

      const outcome = await runRawCodeLldbProbe(codelldbPath!, target, {
        mode: 'logpoint',
        logMessage: entry.logMessage,
        condition: entry.condition,
        expressions: entry.expressions,
        logpointLine: entry.logpointLine,
        pauseLine: entry.pauseLine,
        expectSetTimePanic: isSetPanic
      });

      const summary =
        guardVerdict === 'accepts'
          ? `alive (exit=${outcome.exitCode}, usable=${outcome.sessionUsable}, log=${JSON.stringify(outcome.logpointOutput.at(-1) ?? '')})`
          : isSetPanic
            ? `set-panicked (stderr=${JSON.stringify(outcome.stderrSummary)})`
            : `aborted (code=${outcome.adapterExitCode}, sig=${outcome.adapterSignal}, stderr=${JSON.stringify(outcome.stderrSummary)})`;
      console.log(
        `[codelldb-logpoint-corpus.test.ts][${target.language}] ${entry.label} | ${guardVerdict} | ${summary}`
      );

      if (guardVerdict === 'accepts') {
        assertAcceptedProbeSurvived(outcome, `${target.language}: ${entry.label}`, {
          isLogpoint: true,
          expectOutputContains: entry.expectOutputContains
        });
      } else if (isSetPanic) {
        assertRefusedSetTimeConditionPanicked(outcome, `${target.language}: ${entry.label}`);
      } else {
        assertRefusedHitProbeAborted(outcome, `${target.language}: ${entry.label}`);
      }
    }
  }

  async function runConditionCorpusOnTarget(
    target: RawProbeTarget,
    entries: readonly ConditionCorpusEntry[]
  ): Promise<void> {
    const supportsNativeExpressions = target.language === 'cpp';
    for (const entry of entries) {
      const mode = entry.expressions ?? 'simple';
      const guardVerdict =
        validateCodeLldbCondition(entry.condition, { defaultType: mode, supportsNativeExpressions }) === undefined
          ? 'accepts'
          : 'refuses';
      const expectSetTimePanic = guardVerdict === 'refuses';

      const outcome = await runRawCodeLldbProbe(codelldbPath!, target, {
        mode: entry.kind === 'function' ? 'function-condition' : 'line-condition',
        condition: entry.condition,
        expressions: entry.expressions,
        expectSetTimePanic
      });

      const summary =
        guardVerdict === 'accepts'
          ? `alive (exit=${outcome.exitCode}, usable=${outcome.sessionUsable})`
          : `set-panicked (stderr=${JSON.stringify(outcome.stderrSummary)})`;
      console.log(
        `[codelldb-logpoint-corpus.test.ts][${target.language}-cond] ${entry.label} | ${guardVerdict} | ${summary}`
      );

      if (guardVerdict === 'accepts') {
        assertAcceptedProbeSurvived(outcome, `${target.language} cond: ${entry.label}`, {
          isLogpoint: false
        });
      } else {
        assertRefusedSetTimeConditionPanicked(outcome, `${target.language} cond: ${entry.label}`);
      }
    }
  }

  it('matches live vendored CodeLLDB 1.12.3 on every logpoint, expressions-mode, doc, and condition row (C++ fixture)', async (ctx) => {
    if (!codelldbPath || !cppTarget) {
      ctx.skip(codelldbSkipReason ?? cppSkipReason ?? 'C++ or CodeLLDB unavailable');
      return;
    }

    await runLogpointCorpusOnTarget(cppTarget, [...CODELLDB_LOGPOINT_CORPUS, ...CPP_EXTRA_CORPUS]);
    await runConditionCorpusOnTarget(cppTarget, [
      ...CODELLDB_CONDITION_CORPUS,
      {
        label: 'C++ expressions=native accepts .4294967296 condition',
        kind: 'line',
        condition: 'result.4294967296 == 1',
        expressions: 'native',
        expectedGuard: 'accepts'
      },
      {
        label: 'C++ expressions=native still refuses /se .4294967296 condition',
        kind: 'line',
        condition: '/se result.4294967296 == 1',
        expressions: 'native',
        expectedGuard: 'refuses'
      }
    ]);
  }, 300_000);

  it('matches live vendored CodeLLDB 1.12.3 on every logpoint, doc, and condition row (Rust fixture)', async (ctx) => {
    if (!codelldbPath || !rustTarget) {
      ctx.skip(codelldbSkipReason ?? rustSkipReason ?? 'Rust or CodeLLDB unavailable');
      return;
    }

    await runLogpointCorpusOnTarget(rustTarget, [...CODELLDB_LOGPOINT_CORPUS, ...RUST_EXTRA_CORPUS]);
    await runConditionCorpusOnTarget(rustTarget, CODELLDB_CONDITION_CORPUS);
  }, 300_000);

  async function runEvaluateCorpusOnTarget(
    target: RawProbeTarget,
    policy: typeof CppAdapterPolicy | typeof RustAdapterPolicy | typeof CobolAdapterPolicy,
    entries: readonly EvaluateCorpusEntry[]
  ): Promise<void> {
    const variable = target.evaluateVariable ?? 'x';
    for (const entry of entries) {
      const verdict = evaluatePolicyVerdict(policy, entry, variable);
      expect(verdict, `${target.language} evaluate: ${entry.label}`).toBe(entry.expectedGuard);
      const text = entry.expression.replace(/\{v\}/g, variable);
      const outcome = await runRawCodeLldbProbe(codelldbPath!, target, {
        mode: 'evaluate',
        expressions: entry.expressions,
        ...(evaluateAdapterSettings(entry) ? { adapterSettings: evaluateAdapterSettings(entry) } : {}),
        evaluate: {
          command: entry.command ?? 'evaluate',
          text,
          context: entry.context,
          withFrameId: entry.withFrameId !== false,
          // `/se` reads the variable in every expressions mode; the COBOL shim serves its own data names.
          followUp: target.language === 'cobol' ? variable : `/se ${variable}`
        }
      });
      const summary =
        verdict === 'accepts'
          ? `answered (success=${outcome.evaluateResponse?.success}, ${JSON.stringify((outcome.evaluateResponse?.message ?? outcome.evaluateResponse?.result ?? '').slice(0, 80))}), follow-up=${outcome.followUpSucceeded}, exit=${outcome.exitCode}`
          : `aborted (code=${outcome.adapterExitCode}, sig=${outcome.adapterSignal}, stderr=${JSON.stringify(outcome.stderrSummary)})`;
      console.log(`[codelldb-logpoint-corpus.test.ts][${target.language}-evaluate] ${entry.label} | ${JSON.stringify(text)} ctx=${entry.context ?? '(none)'} | ${verdict} | ${summary}`);
      if (verdict === 'accepts') {
        assertSentEvaluateSurvived(outcome, `${target.language} evaluate: ${entry.label}`);
      } else {
        assertRefusedEvaluateAborted(outcome, `${target.language} evaluate: ${entry.label}`);
      }
    }
  }

  it('matches live vendored CodeLLDB 1.12.3 on every evaluate row (C++ fixture, issue #1487)', async (ctx) => {
    if (!codelldbPath || !cppTarget) {
      ctx.skip(codelldbSkipReason ?? cppSkipReason ?? 'C++ or CodeLLDB unavailable');
      return;
    }
    await runEvaluateCorpusOnTarget(cppTarget, CppAdapterPolicy, [...CODELLDB_EVALUATE_CORPUS, ...CPP_EVALUATE_EXTRA_CORPUS]);
  }, 300_000);

  it('matches live vendored CodeLLDB 1.12.3 on every evaluate row (Rust fixture, issue #1487)', async (ctx) => {
    if (!codelldbPath || !rustTarget) {
      ctx.skip(codelldbSkipReason ?? rustSkipReason ?? 'Rust or CodeLLDB unavailable');
      return;
    }
    await runEvaluateCorpusOnTarget(rustTarget, RustAdapterPolicy, CODELLDB_EVALUATE_CORPUS);
  }, 300_000);

  it('matches live COBOL shim + vendored CodeLLDB 1.12.3 on every evaluate row (issue #1487)', async (ctx) => {
    if (!codelldbPath || !cobolTarget) {
      ctx.skip(codelldbSkipReason ?? cobolSkipReason ?? 'COBOL or CodeLLDB unavailable');
      return;
    }
    await runEvaluateCorpusOnTarget(cobolTarget, CobolAdapterPolicy, COBOL_EVALUATE_CORPUS);
  }, 300_000);

  it('matches live vendored CodeLLDB 1.12.3 on every nesting-depth row (C++ fixture, issue #1487 Major 1)', async (ctx) => {
    if (!codelldbPath || !cppTarget) {
      ctx.skip(codelldbSkipReason ?? cppSkipReason ?? 'C++ or CodeLLDB unavailable');
      return;
    }
    const windows: CodeLldbEngineHost = { platform: 'win32', arch: 'x64' };
    const gate = { backendVersion: '1.12.3', runConfig: {}, engineHost: windows };
    const refused = (expression: string) =>
      typeof CppAdapterPolicy.logpoints.withholdExpressionFromWire!({ command: 'evaluate', args: { expression, context: 'variables' } }, gate) === 'string';
    for (const entry of NESTING_CORPUS) {
      // The first depth the guard refuses: refusal grows with depth, so a binary search finds it.
      let low = 1;
      let high = 20_000;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (refused(entry.expression(mid))) high = mid;
        else low = mid + 1;
      }
      const limit = low;
      expect(refused(entry.expression(limit - 1)), `${entry.label} at ${limit - 1}: sent`).toBe(false);
      expect(refused(entry.expression(limit)), `${entry.label} at ${limit}: refused`).toBe(true);
      if (entry.aborting !== undefined) {
        expect(limit, `${entry.label}: the limit is below the measured abort`).toBeLessThan(entry.aborting);
      }
      const below = entry.expression(limit - 1);
      const sent = await runRawCodeLldbProbe(codelldbPath, cppTarget, {
        mode: 'evaluate',
        evaluate: { command: 'evaluate', text: below, context: 'variables', withFrameId: true, followUp: '/se count' }
      });
      console.log(`[codelldb-logpoint-corpus.test.ts][cpp-nesting] ${entry.label}: limit ${limit} | sent ${limit - 1} | answered=${sent.evaluateAnswered} follow-up=${sent.followUpSucceeded} exit=${sent.exitCode}`);
      assertSentEvaluateSurvived(sent, `nesting: ${entry.label} at ${limit - 1}`);
      if (process.platform === 'win32' && entry.aborting !== undefined) {
        const outcome = await runRawCodeLldbProbe(codelldbPath, cppTarget, {
          mode: 'evaluate',
          evaluate: { command: 'evaluate', text: entry.expression(entry.aborting), context: 'variables', withFrameId: true, followUp: '/se count' }
        });
        console.log(`[codelldb-logpoint-corpus.test.ts][cpp-nesting] ${entry.label} at ${entry.aborting} | refused | code=${outcome.adapterExitCode} stderr=${JSON.stringify(outcome.stderrSummary)}`);
        assertEvaluateOverflowedStack(outcome, `nesting: ${entry.label} at ${entry.aborting}`);
      }
    }
  }, 900_000);

  it('matches live COBOL shim + vendored CodeLLDB 1.12.3 on every COBOL condition, function-bp, expressions, and logpoint row (P3-1)', async (ctx) => {
    if (!codelldbPath || !cobolTarget) {
      ctx.skip(codelldbSkipReason ?? cobolSkipReason ?? 'COBOL or CodeLLDB unavailable');
      return;
    }

    for (const entry of COBOL_SHIM_CORPUS) {
      const withheldReason = CobolAdapterPolicy.logpoints.withholdFromWire!(
        { logMessage: entry.logMessage, condition: entry.condition },
        {
          backendVersion: '1.12.3',
          runConfig: entry.expressions ? { expressions: entry.expressions } : {}
        }
      );
      const policyVerdict = withheldReason === undefined ? 'accepts' : 'withholds';
      expect(policyVerdict, entry.label).toBe(entry.expectedPolicy);

      // A logpoint field the shim evaluates on CodeLLDB aborts the engine at the hit
      // (issue #1487); every other withheld row is a condition the shim itself refuses
      // at set time (#1534), so CodeLLDB never sees it.
      const hitPanic = policyVerdict === 'withholds' && entry.panicStage === 'hit';
      const probe = runRawCodeLldbProbe(codelldbPath, cobolTarget, {
        mode: entry.mode,
        logMessage: entry.logMessage,
        condition: entry.condition,
        functionName: entry.functionName,
        expressions: entry.expressions,
        logpointLine: entry.logpointLine,
        pauseLine: entry.pauseLine,
        expectSetTimePanic: false
      });
      if (policyVerdict === 'withholds' && !hitPanic) {
        // Even a direct DAP client now gets a set-time error before CodeLLDB sees the input.
        await expect(probe, entry.label).rejects.toThrow('Unsupported COBOL breakpoint condition');
        console.log(`[codelldb-logpoint-corpus.test.ts][cobol] ${entry.label} | withholds | refused by the shim at set time`);
        continue;
      }
      const outcome = await probe;

      const summary =
        policyVerdict === 'accepts'
          ? `alive (exit=${outcome.exitCode}, usable=${outcome.sessionUsable}, log=${JSON.stringify(outcome.logpointOutput.at(-1) ?? '')})`
          : `aborted at hit (code=${outcome.adapterExitCode}, sig=${outcome.adapterSignal}, stderr=${JSON.stringify(outcome.stderrSummary)})`;
      console.log(
        `[codelldb-logpoint-corpus.test.ts][cobol] ${entry.label} | ${policyVerdict} | ${summary}`
      );

      if (policyVerdict === 'accepts') {
        assertAcceptedProbeSurvived(outcome, `cobol: ${entry.label}`, {
          isLogpoint: entry.mode === 'logpoint',
          expectOutputContains: entry.expectOutputContains
        });
        if (entry.mode === 'line-condition' && !entry.expressions) {
          expect(outcome.stopsAtLogpoint, entry.label).toBe(entry.condition === 'WS-IDX == 0' ? 1 : 0);
        }
      } else {
        // The shim's own `evaluate` at the hit is not visible here: the logpoint bound, the
        // program launched, never reached the pause, and the shim left with the engine's
        // evaluate-panic status (issue #1487).
        const label = `cobol: ${entry.label}`;
        expect(outcome.breakpointsVerified, `${label}: logpoint and pause breakpoint must both bind`).toBe(true);
        expect(outcome.debuggeeLaunched, `${label}: launch must succeed before the hit`).toBe(true);
        expect(outcome.reachedPause, `${label}: survived the hit (guard is too wide!)`).toBe(false);
        const verdict = evaluateEvaluateProbeAbort({
          evaluateWritten: outcome.debuggeeLaunched,
          evaluateAnswered: outcome.reachedPause,
          evaluatePendingAtPeerClose: outcome.peerClosedBeforeHarness === true && !outcome.reachedPause,
          killedByHarness: outcome.killedByHarness,
          adapterExitCode: outcome.adapterExitCode,
          adapterSignal: outcome.adapterSignal,
          stderrText: outcome.stderrText
        });
        if (!verdict.aborted) {
          throw new Error(`${label}: ${verdict.reason}`);
        }
      }
    }
  }, 300_000);
});
