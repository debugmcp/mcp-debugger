/**
 * The Python policy's logpoint check, without Python (issues #1334, #1349):
 * what it asks the checker, when it asks nothing, and what its answers say.
 * The checker itself is run on real interpreters by
 * tests/adapters/python/integration/python-logpoint-corpus.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  PYTHON_LOGPOINT_CHECKER,
  PYTHON_LOGPOINT_CHECKER_SOURCE,
  PythonAdapterPolicy,
  checkPythonLogMessage,
  verdictFromCheckerAnswer,
  type LogMessageChecker,
  type LogMessageCheckerReply
} from '@debugmcp/shared';

const VERSIONS = { python: '3.13.12', debugpy: '1.8.20' };

function checker(answers: Record<string, LogMessageCheckerReply>, extra: Partial<LogMessageChecker> = {}): LogMessageChecker & { asked: unknown[] } {
  const asked: unknown[] = [];
  return {
    asked,
    ask: vi.fn(async (_spec, request: unknown) => {
      asked.push(request);
      const op = (request as { op: string }).op;
      return answers[op] ?? { ok: false, cause: `no answer for ${op}` };
    }),
    ...extra
  };
}

const check = (value: Record<string, unknown>): LogMessageCheckerReply => ({ ok: true, value: { ...VERSIONS, ...value } });

describe('PythonAdapterPolicy.validateLogMessage (issue #1334)', () => {
  it('decides nothing without a checker: before any run the launch checks the message', () => {
    expect(PythonAdapterPolicy.validateLogMessage('{x!r}')).toBeUndefined();
  });

  it('never refuses: every answer is a verdict the core sends with', async () => {
    const statuses = new Set<string>();
    for (const value of [{ status: 'runs' }, { status: 'fails', cause: { kind: 'compile', text: 'invalid syntax' } }, { status: 'unchecked', cause: 'x' }, { nonsense: true }]) {
      const verdict = await PythonAdapterPolicy.validateLogMessage('{x!r}', undefined, checker({ check: check(value) }));
      statuses.add(verdict!.status);
    }
    expect(statuses.has('refused')).toBe(false);
  });

  it('starts the checker on the run\'s interpreter in UTF-8 mode with its own source', () => {
    expect(PYTHON_LOGPOINT_CHECKER.args).toEqual(['-X', 'utf8', '-c', PYTHON_LOGPOINT_CHECKER_SOURCE]);
    // A raw template literal: no backtick, no interpolation.
    expect(PYTHON_LOGPOINT_CHECKER_SOURCE).not.toMatch(/[`]|\$\{/);
    expect(PYTHON_LOGPOINT_CHECKER_SOURCE).toContain('if __name__ == "__main__":');
  });
});

describe('checkPythonLogMessage: whose interpreter, established or not', () => {
  it.each([
    ['python', { python: '/opt/py311/bin/python' }],
    ['python', { python: ['/opt/py311/bin/python', '-X', 'dev'] }],
    ['pythonPath', { pythonPath: 'C:\\Python311\\python.exe' }],
    ['pythonArgs', { pythonArgs: ['-W', 'error'] }]
  ])('does not check a launch that names its own interpreter or flags (%s), and asks nothing', async (key, launchConfig) => {
    const c = checker({}, { launchConfig });
    const verdict = await checkPythonLogMessage('{x!r}', c);
    expect(verdict).toEqual({
      status: 'unchecked',
      note: `Not checked (the launch names its own interpreter or interpreter arguments (${key}), and this check runs on the adapter's interpreter); sent as written.`
    });
    expect(c.asked).toEqual([]);
  });

  it('checks a launch whose interpreter keys are empty: debugpy then runs the program on its own interpreter', async () => {
    const c = checker({ check: check({ status: 'runs' }) }, { launchConfig: { python: [], pythonArgs: [], program: 'a.py' } });
    expect(await checkPythonLogMessage('{x}', c)).toEqual({ status: 'runs' });
  });

  it('asks a child\'s interpreter first, and checks only when it is the one that was checked', async () => {
    const child = { targetId: '4242', configuration: { subProcessId: 4242 } };
    const same = checker({ sameInterpreter: { ok: true, value: { image: 'C:\\Python313\\python.exe', same: true } }, check: check({ status: 'runs' }) }, { child });
    expect(await checkPythonLogMessage('{x}', same)).toEqual({ status: 'runs' });
    expect(same.asked).toEqual([{ op: 'sameInterpreter', pid: 4242 }, { op: 'check', m: '{x}' }]);
  });

  it('does not check a child on another interpreter, naming it', async () => {
    const child = { targetId: '4242', configuration: { subProcessId: 4242 } };
    const other = checker({ sameInterpreter: { ok: true, value: { image: '/usr/bin/python3.9', same: false } } }, { child });
    expect(await checkPythonLogMessage('{x!r}', other)).toEqual({
      status: 'unchecked',
      note: 'Not checked (the child runs on /usr/bin/python3.9, not on the interpreter that was checked); sent as written.'
    });
    expect(other.asked).toHaveLength(1);
  });

  it('does not check a child whose executable cannot be looked up', async () => {
    const child = { targetId: '4242', configuration: { subProcessId: 4242 } };
    const unknown = checker({ sameInterpreter: { ok: true, value: { image: null, same: null } } }, { child });
    expect(await checkPythonLogMessage('{x!r}', unknown)).toEqual({
      status: 'unchecked', note: "Not checked (the child's executable could not be looked up); sent as written."
    });
    const nopid = checker({}, { child: { targetId: 'x', configuration: {} } });
    expect((await checkPythonLogMessage('{x!r}', nopid)).status).toBe('unchecked');
    expect(nopid.asked).toEqual([]);
  });

  it("takes a child's interpreter question that got no answer for \"not checked\", with its cause, and asks nothing more", async () => {
    const child = { targetId: '4242', configuration: { subProcessId: 4242 } };
    const late = checker({
      sameInterpreter: { ok: false, cause: 'the checker did not start and answer within 5000 ms of the check' },
      check: check({ status: 'runs' })
    }, { child });
    expect(await checkPythonLogMessage('{x!r}', late)).toEqual({
      status: 'unchecked', note: 'Not checked (the checker did not start and answer within 5000 ms of the check); sent as written.'
    });
    expect(late.asked).toEqual([{ op: 'sameInterpreter', pid: 4242 }]);
  });

  it('takes a checker that could not answer for "not checked", with its cause: never for a verdict', async () => {
    const down = checker({ check: { ok: false, cause: 'the checker did not answer within 2000 ms' } });
    expect(await checkPythonLogMessage('{x!r}', down)).toEqual({
      status: 'unchecked', note: 'Not checked (the checker did not answer within 2000 ms); sent as written.'
    });
  });
});

describe("verdictFromCheckerAnswer: the answers' sentences claim only what was checked", () => {
  it('adds nothing for a message that runs and assigns nothing', () => {
    expect(verdictFromCheckerAnswer('{x}', { ...VERSIONS, status: 'runs' }, false)).toEqual({ status: 'runs' });
  });

  it('says an assignment expression is contained, possibly nested: not that every hit assigns', () => {
    const verdict = verdictFromCheckerAnswer('{False and (step:=99)}', { ...VERSIONS, status: 'runs', assigns: ['step'] }, false);
    expect(verdict).toEqual({ status: 'runs', assigns: ['step'], note: expect.any(String) });
    const note = (verdict as { note: string }).note;
    expect(note).toContain('contains an assignment expression (binding `step`), possibly in a nested scope');
    expect(note).not.toMatch(/every hit (sets|assigns)/);
    expect(note).toContain("on Python 3.13.12 that can change the running function's own variable");
    const older = verdictFromCheckerAnswer('{y := 7}', { python: '3.11.15', debugpy: '1.8.20', status: 'runs', assigns: ['y'] }, false);
    expect((older as { note: string }).note).not.toContain("function's own variable");
    const twelve = verdictFromCheckerAnswer('{y := 7}', { python: '3.12.13', debugpy: '1.8.20', status: 'runs', assigns: ['y'] }, false);
    expect((twelve as { note: string }).note).toContain("on Python 3.12.13 that can change the running function's own variable, depending on the debugpy version");
  });

  it("names the f-string reading of a walrus spec", () => {
    const verdict = verdictFromCheckerAnswer('{step:=99}', {
      ...VERSIONS, status: 'runs', assigns: ['step'], fstringReading: { 'step:=99': "{f'{step:=99}'}" }
    }, false);
    expect((verdict as { note: string }).note).toContain("As an f-string field, `{step:=99}` would be a format spec instead: `{f'{step:=99}'}`.");
  });

  it('says what a rewrite sends and on whose authority, and that no hit was executed', () => {
    const verdict = verdictFromCheckerAnswer('{x!r}', {
      ...VERSIONS, status: 'rewritten', cause: { kind: 'compile', text: 'invalid syntax (<string>, line 1)' },
      wire: "{f'{x!r}'}", groups: ['x!r'], percentDoubled: false
    }, false);
    expect(verdict).toEqual({
      status: 'rewritten', wire: "{f'{x!r}'}", groups: ['x!r'], percentDoubled: false,
      note: "debugpy reads `{x!r}` as a plain Python expression, and it does not compile (CPython: `invalid syntax (<string>, line 1)`), so as written every hit logs a compile error instead. " +
        "Sent as `{f'{x!r}'}`, the same field as an f-string. " +
        'Checked by compiling with Python 3.13.12 and debugpy 1.8.20, the interpreter this launch runs the program on; this check did not execute a hit.'
    });
    expect((verdict as { note: string }).note).not.toContain('observed');
  });

  it('keeps the % sentence to what was established: the literal % survives if the fields evaluate', () => {
    const verdict = verdictFromCheckerAnswer('100% {x}', {
      ...VERSIONS, status: 'rewritten', cause: { kind: 'percent', text: "unsupported format character '%' (0x25) at index 5" },
      wire: '100%% {x}', groups: [], percentDoubled: true
    }, false);
    const note = (verdict as { note: string }).note;
    expect(note).toContain("with the text's `%` doubled, which keeps each literal `%` if the fields evaluate");
    expect(note).not.toMatch(/logs as written/);
    expect(note).toContain('with every value 1');
  });

  it('says a child\'s check is the child\'s', () => {
    const verdict = verdictFromCheckerAnswer('{x!r}', {
      ...VERSIONS, status: 'rewritten', cause: { kind: 'compile', text: 'invalid syntax (<string>, line 1)' },
      wire: "{f'{x!r}'}", groups: ['x!r'], percentDoubled: false
    }, true);
    expect((verdict as { note: string }).note).toContain('the interpreter this child runs on');
  });

  it('says why a message fails, in the checker\'s words, and that it was sent as written', () => {
    const verdict = verdictFromCheckerAnswer("{d['}']}", {
      ...VERSIONS, status: 'fails', cause: { kind: 'compile', text: 'unterminated string literal (detected at line 1) (<string>, line 1)' }, group: "d['"
    }, false);
    expect(verdict).toEqual({ status: 'fails', group: "d['", note: expect.stringContaining('Sent as written.') });
    expect((verdict as { note: string }).note).toContain('it does not compile (CPython: `unterminated string literal');
    expect((verdict as { note: string }).note).toContain('so as written every hit logs a compile error instead');
    const unbalanced = verdictFromCheckerAnswer('unclosed {x', { ...VERSIONS, status: 'fails', cause: { kind: 'unbalanced', text: 'Unbalanced braces in: unclosed {x' } }, false);
    expect((unbalanced as { note: string }).note).toContain('logs `Unbalanced braces in: unclosed {x` instead of evaluating it');
  });

  it('reads anything it does not understand as "not checked"', () => {
    const bad = [
      null, 'text', { status: 'rewritten', cause: { kind: 'compile', text: 'x' }, wire: '{x!r}', groups: ['x!r'], percentDoubled: false },
      { status: 'rewritten', cause: 'bare', wire: 'w', groups: [], percentDoubled: false },
      { status: 'rewritten', cause: { kind: 'compile', text: 'x' }, wire: 'w', groups: [1], percentDoubled: false },
      { status: 'fails', cause: { kind: 'other', text: 'x' } },
      { status: 'refused', reason: 'x' },
      { error: 'KeyError: m' }
    ];
    for (const value of bad) {
      expect(verdictFromCheckerAnswer('{x!r}', value, false).status, JSON.stringify(value)).toBe('unchecked');
    }
  });
});
