/**
 * The CodeLLDB 1.12.3 `evaluate` abort guard (issue #1487): which expressions
 * the pinned engine's expression preparer aborts on when they arrive in an
 * `evaluate` (or `dataBreakpointInfo`) request, decided from the port of its
 * own grammar.
 *
 * In `evaluate`, CodeLLDB answers a preparer error with an error response
 * (`variables.rs:523`, `prepare_with_format(..).map_err(blame_user)?`), so the
 * only abort is the `u32` unwrap in `unsigned` (`expressions/mod.rs:30`): a
 * format-spec array length `,[N]` above 4294967295 in every expression type,
 * and a Simple tuple index `.N` above it when the parser reaches it. Which text
 * reaches the preparer at all depends on the request's context and the
 * console mode (`variables.rs:423-476`).
 */
import { describe, expect, it } from 'vitest';
import {
  CODELLDB_LOGPOINT_PORT_VERSION,
  CobolAdapterPolicy,
  CppAdapterPolicy,
  REFUSED_EXPRESSION_PREFIX,
  RustAdapterPolicy,
  checkCodeLldbPreparedExpression,
  cobolLogMessageFields,
  codelldbEvaluatePreparerInput,
  splitCobolLogMessage,
  isRefusedExpressionMessage,
  resolveCodeLldbEvaluateDispatch,
  validateCodeLldbLogpoint,
  type CodeLldbExpressionType
} from '@debugmcp/shared';

const MODES: readonly CodeLldbExpressionType[] = ['simple', 'native', 'python'];

/** expression -> the modes in which `prepare_with_format` aborts on it (every other mode: no abort). */
const PREPARER_TABLE: ReadonlyArray<{ text: string; abortsIn: readonly CodeLldbExpressionType[]; why: string }> = [
  // Tuple index above u32::MAX: Simple only.
  { text: 'result.4294967296', abortsIn: ['simple'], why: 'tuple index past u32::MAX in Simple' },
  { text: 'result . 4294967296', abortsIn: ['simple'], why: 'ws(tag(".")) then unsigned' },
  { text: 'result.18446744073709551616', abortsIn: ['simple'], why: 'any length of digits' },
  { text: 'a.b.4294967296 + 1', abortsIn: ['simple'], why: 'postfix chain' },
  { text: '(result + 0).4294967296', abortsIn: ['simple'], why: 'after a parenthesised operand' },
  { text: 'arr[0].4294967296', abortsIn: ['simple'], why: 'after an index postfix' },
  { text: '  result.4294967296', abortsIn: ['simple'], why: 'leading spaces are the parser\'s own whitespace' },
  { text: '/se result.4294967296', abortsIn: ['simple', 'native', 'python'], why: '/se forces Simple' },
  { text: '/nat result.4294967296', abortsIn: [], why: '/nat skips the Simple parser' },
  { text: '/py result.4294967296', abortsIn: [], why: '/py skips the Simple parser' },
  { text: ' /se result.4294967296', abortsIn: [], why: 'not trimmed: the space hides /se and Simple fails at "/"' },
  { text: '(result).4294967296', abortsIn: [], why: 'the greedy C cast takes (result), then .4294967296 is a float literal' },
  // Format-spec array length above u32::MAX: every type (get_expression_format runs first).
  { text: '&result,[4294967296]', abortsIn: ['simple', 'native', 'python'], why: 'format array length' },
  { text: 'result,x[4294967296]', abortsIn: ['simple', 'native', 'python'], why: 'format letter plus array length' },
  { text: '/nat values,[4294967296]', abortsIn: ['simple', 'native', 'python'], why: 'format parsed after the /nat prefix' },
  { text: '/py $result,[4294967296]', abortsIn: ['simple', 'native', 'python'], why: 'format parsed after the /py prefix' },
  { text: '/cmd x,[4294967296]', abortsIn: ['simple', 'native', 'python'], why: '/cmd is only a REPL prefix; the format still parses' },
  // Controls: no abort in any mode.
  { text: 'result', abortsIn: [], why: 'ordinary' },
  { text: 'result.0', abortsIn: [], why: 'tuple index in range' },
  { text: 'result.4294967295', abortsIn: [], why: 'u32::MAX itself' },
  { text: '&result,[4294967295]', abortsIn: [], why: 'array length u32::MAX itself' },
  { text: '&result,[1]', abortsIn: [], why: 'ordinary array format' },
  { text: 'result,x', abortsIn: [], why: 'ordinary format' },
  { text: 'result:?', abortsIn: [], why: 'Simple syntax error is an error response in evaluate' },
  { text: 'foo(result)', abortsIn: [], why: 'Simple rejects calls with an error response' },
  { text: 'result,z', abortsIn: [], why: 'unknown format letter is an error response in evaluate' },
  { text: 'result.4294967296,z', abortsIn: [], why: 'the format error comes before the Simple parse' },
  { text: 'foo() + result.4294967296', abortsIn: [], why: 'the Simple parse fails before reaching the digits' },
  { text: '1.4294967296', abortsIn: [], why: 'a float literal, not a tuple index' },
  { text: '"a.4294967296"', abortsIn: [], why: 'inside a string literal' },
  { text: 'result, [4294967296]', abortsIn: [], why: 'a space after the comma: partial parse, no format, no abort' },
  { text: '{}', abortsIn: [], why: 'an empty brace pair is an error response in evaluate, unlike a logpoint' },
  { text: '', abortsIn: [], why: 'empty' }
];

describe('checkCodeLldbPreparedExpression: the prepare_with_format abort set (issue #1487)', () => {
  for (const row of PREPARER_TABLE) {
    for (const mode of MODES) {
      const aborts = row.abortsIn.includes(mode);
      it(`${JSON.stringify(row.text)} under expressions=${mode}: ${aborts ? 'aborts' : 'no abort'} (${row.why})`, () => {
        const failure = checkCodeLldbPreparedExpression(row.text, mode);
        if (aborts) {
          expect(failure).toBeDefined();
          expect(failure!.kind).toBe('u32_overflow');
          expect(failure!.reason).toContain(`CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}`);
          expect(failure!.reason).toContain('4294967295');
        } else {
          expect(failure).toBeUndefined();
        }
      });
    }
  }

  it('names what to write instead, and the suggestion itself is accepted', () => {
    const tuple = checkCodeLldbPreparedExpression('result.4294967296', 'simple')!;
    expect(tuple.where).toBe('tuple_index');
    expect(tuple.digits).toBe('4294967296');
    expect(tuple.reason).toBe(
      `expression "result.4294967296": tuple index '4294967296' exceeds u32::MAX (4294967295) and aborts ` +
        `CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when evaluated; use a tuple field index <= 4294967295 (for example result.0).`
    );
    expect(checkCodeLldbPreparedExpression('result.0', 'simple')).toBeUndefined();

    const array = checkCodeLldbPreparedExpression('&result,x[4294967296]', 'native')!;
    expect(array.where).toBe('array_length');
    expect(array.reason).toBe(
      `expression "&result,x[4294967296]": array length '4294967296' exceeds u32::MAX (4294967295) and aborts ` +
        `CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION} when evaluated; use a length <= 4294967295 (for example &result,x[1]).`
    );
    expect(checkCodeLldbPreparedExpression('&result,x[1]', 'native')).toBeUndefined();

    const prefixed = checkCodeLldbPreparedExpression('/se a . 4294967296', 'native')!;
    expect(prefixed.reason).toContain('(for example /se a.0)');
  });

  it('keeps the words the evaluate answer relabels out of the reason', () => {
    for (const text of ['frame.4294967296', 'TypeError.4294967296', '&frame,[4294967296]']) {
      const failure = checkCodeLldbPreparedExpression(text, 'simple')!;
      expect(failure).toBeDefined();
    }
    // The fixed wording carries none of them; an expression the caller wrote may.
    const fixed = checkCodeLldbPreparedExpression('x.4294967296', 'simple')!.reason.replace('"x.4294967296"', '');
    expect(fixed).not.toMatch(/frame|SyntaxError|NameError|TypeError/);
  });

  it('is narrower than the logpoint guard: what a logpoint aborts on but evaluate answers with an error is not refused', () => {
    for (const text of ['result:?', 'foo(result)', 'result,z', '{}', '(result)', 'result ? 1 : 0']) {
      expect(validateCodeLldbLogpoint(`{${text}}`, 'simple'), text).toBeDefined();
      expect(checkCodeLldbPreparedExpression(text, 'simple'), text).toBeUndefined();
    }
  });
});

describe('codelldbEvaluatePreparerInput: what CodeLLDB 1.12.3 handle_evaluate hands the preparer', () => {
  const cases: ReadonlyArray<{
    expression: string;
    context: string | undefined;
    dispatch?: Parameters<typeof codelldbEvaluatePreparerInput>[2];
    reaches: string | undefined;
  }> = [
    // Every context but repl and _command goes straight to the preparer.
    { expression: 'x.4294967296', context: undefined, reaches: 'x.4294967296' },
    { expression: 'x.4294967296', context: 'variables', reaches: 'x.4294967296' },
    { expression: 'x.4294967296', context: 'watch', reaches: 'x.4294967296' },
    { expression: 'x.4294967296', context: 'clipboard', reaches: 'x.4294967296' },
    { expression: 'x.4294967296', context: 'hover', reaches: 'x.4294967296' },
    { expression: 'x.4294967296', context: 'hover', dispatch: { evaluateForHovers: false }, reaches: undefined },
    { expression: 'x.4294967296', context: '_command', reaches: undefined },
    // repl in the default commands mode: a command unless it starts with '?'.
    { expression: 'x.4294967296', context: 'repl', reaches: undefined },
    { expression: 'p x.4294967296', context: 'repl', reaches: undefined },
    { expression: '?x.4294967296', context: 'repl', reaches: 'x.4294967296' },
    { expression: '? x.4294967296', context: 'repl', reaches: ' x.4294967296' },
    { expression: '?x.4294967296', context: 'repl', dispatch: { consoleMode: 'commands' }, reaches: 'x.4294967296' },
    // repl in evaluate or split mode: an expression unless it starts with a backtick or '/cmd '.
    { expression: 'x.4294967296', context: 'repl', dispatch: { consoleMode: 'evaluate' }, reaches: 'x.4294967296' },
    { expression: 'x.4294967296', context: 'repl', dispatch: { consoleMode: 'split' }, reaches: 'x.4294967296' },
    { expression: '`p x.4294967296', context: 'repl', dispatch: { consoleMode: 'evaluate' }, reaches: undefined },
    { expression: '/cmd p x.4294967296', context: 'repl', dispatch: { consoleMode: 'evaluate' }, reaches: undefined },
    { expression: '?x.4294967296', context: 'repl', dispatch: { consoleMode: 'evaluate' }, reaches: '?x.4294967296' },
    // A noDebug session answers every evaluate "Not supported in noDebug mode." first.
    { expression: 'x.4294967296', context: 'variables', dispatch: { noDebug: true }, reaches: undefined }
  ];
  for (const c of cases) {
    it(`${JSON.stringify(c.expression)} context=${String(c.context)} ${JSON.stringify(c.dispatch ?? {})} -> ${JSON.stringify(c.reaches)}`, () => {
      expect(codelldbEvaluatePreparerInput(c.expression, c.context, c.dispatch)).toBe(c.reaches);
    });
  }

  it('reads the console mode, hover setting and noDebug from the start request', () => {
    expect(resolveCodeLldbEvaluateDispatch(undefined)).toEqual({ consoleMode: 'commands', evaluateForHovers: true, noDebug: false });
    expect(resolveCodeLldbEvaluateDispatch({})).toEqual({ consoleMode: 'commands', evaluateForHovers: true, noDebug: false });
    expect(
      resolveCodeLldbEvaluateDispatch({ _adapterSettings: { consoleMode: 'evaluate', evaluateForHovers: false }, noDebug: true })
    ).toEqual({ consoleMode: 'evaluate', evaluateForHovers: false, noDebug: true });
    expect(resolveCodeLldbEvaluateDispatch({ _adapterSettings: { consoleMode: 'split' } }).consoleMode).toBe('split');
    // CodeLLDB reads noDebug only in handle_launch (launch.rs:23): an attach that carries it still evaluates.
    expect(resolveCodeLldbEvaluateDispatch({ noDebug: true, request: 'attach' }).noDebug).toBe(false);
    expect(resolveCodeLldbEvaluateDispatch({ noDebug: true, __attachMode: true }).noDebug).toBe(false);
    expect(resolveCodeLldbEvaluateDispatch({ noDebug: true, request: 'launch' }).noDebug).toBe(true);
    expect(resolveCodeLldbEvaluateDispatch({ _adapterSettings: { consoleMode: 'bogus' } }).consoleMode).toBe('commands');
  });
});

describe('policy.logpoints.withholdExpressionFromWire on the CodeLLDB policies (issue #1487)', () => {
  const pinned = { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig: {} };
  const policies = [
    ['cpp', CppAdapterPolicy],
    ['rust', RustAdapterPolicy],
    ['cobol', CobolAdapterPolicy]
  ] as const;

  for (const [name, policy] of policies) {
    it(`${name}: refuses the #1487 reproduction as it is sent, in the breakpoint refusal's words`, () => {
      const reason = policy.logpoints.withholdExpressionFromWire!(
        { command: 'evaluate', args: { expression: 'result.4294967296', frameId: 1000, context: 'variables' } },
        pinned
      );
      expect(reason).toBeDefined();
      expect(reason!.startsWith(`${REFUSED_EXPRESSION_PREFIX}CodeLLDB ${CODELLDB_LOGPOINT_PORT_VERSION}): `)).toBe(true);
      expect(isRefusedExpressionMessage(reason)).toBe(true);
      expect(reason).toContain("tuple index '4294967296' exceeds u32::MAX (4294967295)");
      expect(reason).toContain('(for example result.0)');
      expect(reason).toContain('the session is unchanged');
    });

    it(`${name}: sends what does not abort, and stands down for any other engine version`, () => {
      const send = (expression: string, context = 'variables', gate: Parameters<NonNullable<typeof policy.logpoints.withholdExpressionFromWire>>[1] = pinned) =>
        policy.logpoints.withholdExpressionFromWire!({ command: 'evaluate', args: { expression, context } }, gate);
      expect(send('result.0')).toBeUndefined();
      expect(send('result:?')).toBeUndefined();
      expect(send('x.4294967296', 'repl')).toBeUndefined();
      expect(send('?x.4294967296', 'repl')).toBeDefined();
      for (const backendVersion of ['1.12.4', '1.13.0', null, undefined]) {
        expect(send('result.4294967296', 'variables', { backendVersion, runConfig: {} }), String(backendVersion)).toBeUndefined();
      }
    });

    it(`${name}: covers dataBreakpointInfo only when its name is an expression`, () => {
      const info = (args: Record<string, unknown>) =>
        policy.logpoints.withholdExpressionFromWire!({ command: 'dataBreakpointInfo', args: { name: 'result.4294967296', ...args } }, pinned);
      expect(info({})).toBeDefined();
      expect(info({ frameId: 1000 })).toBeDefined();
      expect(info({ variablesReference: 7 })).toBeUndefined();
      expect(info({ variablesReference: 0 })).toBeUndefined();
      expect(info({ asAddress: true })).toBeUndefined();
    });

    it(`${name}: stands down for a noDebug launch, never for an attach that carries noDebug`, () => {
      const ev = { command: 'evaluate' as const, args: { expression: 'result.4294967296', context: 'variables' } };
      const gate = (runConfig: Record<string, unknown>) => ({ backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig });
      expect(policy.logpoints.withholdExpressionFromWire!(ev, gate({ noDebug: true, request: 'launch' }))).toBeUndefined();
      expect(policy.logpoints.withholdExpressionFromWire!(ev, gate({ noDebug: true, request: 'attach', pid: 4242 }))).toBeDefined();
    });
  }

  it('honours the run\'s expressions setting where the adapter forwards it (C++, COBOL), not on Rust', () => {
    const native = { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig: { expressions: 'native' } };
    const ev = (expression: string) => ({ command: 'evaluate' as const, args: { expression, context: 'variables' } });
    expect(CppAdapterPolicy.logpoints.withholdExpressionFromWire!(ev('result.4294967296'), native)).toBeUndefined();
    expect(CobolAdapterPolicy.logpoints.withholdExpressionFromWire!(ev('result.4294967296'), native)).toBeUndefined();
    expect(CppAdapterPolicy.logpoints.withholdExpressionFromWire!(ev('/se result.4294967296'), native)).toBeDefined();
    expect(CppAdapterPolicy.logpoints.withholdExpressionFromWire!(ev('&result,[4294967296]'), native)).toBeDefined();
    // The Rust adapter never forwards `expressions`: Simple whatever the config says.
    expect(RustAdapterPolicy.logpoints.withholdExpressionFromWire!(ev('result.4294967296'), native)).toBeDefined();
  });

  it('reads the console mode from the run: in evaluate mode a bare repl line reaches the preparer', () => {
    const evaluateMode = {
      backendVersion: CODELLDB_LOGPOINT_PORT_VERSION,
      runConfig: { _adapterSettings: { consoleMode: 'evaluate' } }
    };
    const repl = (expression: string) => ({ command: 'evaluate' as const, args: { expression, context: 'repl' } });
    expect(CppAdapterPolicy.logpoints.withholdExpressionFromWire!(repl('x.4294967296'), evaluateMode)).toBeDefined();
    expect(CppAdapterPolicy.logpoints.withholdExpressionFromWire!(repl('`p x.4294967296'), evaluateMode)).toBeUndefined();
  });
});

describe('COBOL logpoint fields the shim evaluates on the engine (issue #1487)', () => {
  const pinned = { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig: {} };
  const withhold = (logMessage: string, runConfig: Record<string, unknown> = {}) =>
    CobolAdapterPolicy.logpoints.withholdFromWire!({ logMessage }, { ...pinned, runConfig });

  it('withholds a logpoint whose field the shim would forward to the engine as an aborting evaluate', () => {
    expect(withhold('v={x.4294967296}')).toMatch(/^Withheld \(not sent to CodeLLDB 1\.12\.3\): /);
    expect(withhold('v={ x.4294967296 }')).toBeDefined();
    expect(withhold('v={/nat x,[4294967296]}')).toBeDefined();
    expect(withhold('total={WS-TOTAL} v={x.4294967296}')).toBeDefined();
  });

  it('sends what the engine survives or what the shim serves itself', () => {
    expect(withhold('total={WS-TOTAL}')).toBeUndefined();
    expect(withhold('rustStyle={result:?}')).toBeUndefined();
    expect(withhold('v={x.0} n={/nat 1+2}')).toBeUndefined();
    expect(withhold('v={x.4294967296}', { expressions: 'native' })).toBeUndefined();
    // The shim's split never sees a field with a brace inside it.
    expect(withhold('v={{x.4294967296}}')).toBeDefined();
    expect(withhold('v={x.{4294967296}}')).toBeUndefined();
  });
});

describe('COBOL logpoint early feedback at set_breakpoint (issue #1487)', () => {
  const validate = (logMessage: string, gate: { backendVersion?: string | null; runConfig?: Record<string, unknown> }) =>
    CobolAdapterPolicy.logpoints.validate!(logMessage, undefined, undefined, gate);

  it('refuses once the run\'s mode is known, and in any mode for a format array length', () => {
    const refused = validate('v={x.4294967296}', { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig: {} });
    expect(refused).toMatchObject({ status: 'refused' });
    expect((refused as { reason: string }).reason).toContain('logMessage field "x.4294967296"');
    expect((refused as { reason: string }).reason).toContain('when the logpoint is hit');
    expect(validate('v={/nat x,[4294967296]}', { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION })).toMatchObject({ status: 'refused' });
  });

  it('before the mode is known, notes that a Simple-only field will be withheld unless expressions says otherwise', () => {
    const before = validate('v={x.4294967296}', { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION });
    expect(before).toMatchObject({ status: 'unchecked' });
    expect((before as { note: string }).note).toMatch(/will be withheld at launch or attach unless 'expressions' is set to 'native' or 'python'/);
  });

  it('says nothing for what runs, and for any other engine version', () => {
    expect(validate('total={WS-TOTAL}', { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig: {} })).toBeUndefined();
    expect(validate('v={x.4294967296}', { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig: { expressions: 'native' } })).toBeUndefined();
    expect(validate('v={x.4294967296}', { backendVersion: '1.12.4', runConfig: {} })).toBeUndefined();
  });
});

describe('the one COBOL logpoint grammar: splitCobolLogMessage (issue #1487)', () => {
  it('splits text and trimmed fields the way the shim always interpolated them', () => {
    expect(splitCobolLogMessage('total={ WS-TOTAL } v={x.0}!')).toEqual([
      { kind: 'text', text: 'total=' },
      { kind: 'field', expression: 'WS-TOTAL' },
      { kind: 'text', text: ' v=' },
      { kind: 'field', expression: 'x.0' },
      { kind: 'text', text: '!' }
    ]);
    // `{}` is text; a group with a brace inside splits at the inner group.
    expect(splitCobolLogMessage('a{}b').every((part) => part.kind === 'text')).toBe(true);
    expect(splitCobolLogMessage('a{}b').map((part) => (part.kind === 'text' ? part.text : '')).join('')).toBe('a{}b');
    expect(cobolLogMessageFields('v={{x.1}} w={x.{2}}')).toEqual(['x.1', '2']);
    expect(cobolLogMessageFields('no fields')).toEqual([]);
  });
});
