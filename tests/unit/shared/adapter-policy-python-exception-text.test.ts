/**
 * Issue #1296: pydevd's " (Current frame)" marker, taken off frame names by
 * issue #1143, was still in the exception's traceback text
 * (`exceptionInfo.details.stackTrace`, read through `list_debug_sessions` and
 * `wait_for_stop`).
 *
 * pydevd builds that text (`build_exception_info_response`, pydevd_comm.py)
 * from `traceback.FrameSummary` entries whose name it has suffixed with
 * " (Current frame)" for the frame execution is paused in, rendered by
 * `StackSummary.format()`: one `  File "<path>", line <n>, in <name>` line per
 * frame, then the source line, then `<Type>: <message>`. A chained exception
 * (`raise … from`, or one raised while handling another) is one more such
 * block in the same string, joined by Python's "The above exception was the
 * direct cause of the following exception:" sentence. pydevd sends no
 * `innerException` (pydevd_comm.py: "ExceptionDetails actually accepts an
 * 'innerException', but when passing it, VSCode is not showing the stack trace
 * at all"), so the chain is only ever in this text.
 *
 * `MARKED` and the chained fixture are the output of CPython 3.13.12's own
 * `traceback` module (`StackSummary.format()` over `FrameSummary` entries with
 * the marker in the name, as pydevd builds them), not hand-written; the
 * others are that format without column carets, which is what Python 3.10 and
 * older print.
 */
import { describe, it, expect } from 'vitest';
import { PythonAdapterPolicy } from '@debugmcp/shared';

const stackTrace = (text: string): string => PythonAdapterPolicy.normalizeExceptionText!(text, 'stackTrace');

const MARKED =
  '  File "/proj/tests/test_billing.py", line 20, in check_positive\n' +
  '    raise ValueError(f"not positive: {value}")\n' +
  '            ~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^\n' +
  '  File "/proj/tests/test_billing.py", line 16, in test_assert_in_helper (Current frame)\n' +
  '    check_positive(-1)\n' +
  '        ~~~~~~~~~~^^^^\n' +
  'ValueError: not positive: -1\n';

const CLEAN =
  '  File "/proj/tests/test_billing.py", line 20, in check_positive\n' +
  '    raise ValueError(f"not positive: {value}")\n' +
  '            ~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^\n' +
  '  File "/proj/tests/test_billing.py", line 16, in test_assert_in_helper\n' +
  '    check_positive(-1)\n' +
  '        ~~~~~~~~~~^^^^\n' +
  'ValueError: not positive: -1\n';

describe("PythonAdapterPolicy.normalizeExceptionText, a traceback's text (issue #1296)", () => {
  it('takes the marker off the frame line pydevd marked', () => {
    expect(stackTrace(MARKED)).toBe(CLEAN);
  });

  it('takes it off every block of a chained exception', () => {
    const chained =
      '  File "C:\\proj\\billing.py", line 7, in days_in (Current frame)\n' +
      '    return DAYS[month]\n' +
      '               ^^^^^^^\n' +
      'KeyError: 13\n' +
      '\nThe above exception was the direct cause of the following exception:\n\n' +
      '  File "C:\\proj\\billing.py", line 9, in days_in (Current frame)\n' +
      '    raise BillingError("no such month") from exc\n' +
      '            ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n' +
      'billing.BillingError: no such month\n';

    expect(stackTrace(chained)).toBe(
      '  File "C:\\proj\\billing.py", line 7, in days_in\n' +
        '    return DAYS[month]\n' +
        '               ^^^^^^^\n' +
        'KeyError: 13\n' +
        '\nThe above exception was the direct cause of the following exception:\n\n' +
        '  File "C:\\proj\\billing.py", line 9, in days_in\n' +
        '    raise BillingError("no such month") from exc\n' +
        '            ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n' +
        'billing.BillingError: no such month\n'
    );
  });

  it("leaves the words alone in the user's message and source line", () => {
    const words =
      '  File "/proj/report.py", line 3, in render\n' +
      '    raise RuntimeError("stale view (Current frame)")\n' +
      '  File "/proj/report.py", line 8, in main (Current frame)\n' +
      '    render()  # (Current frame)\n' +
      'RuntimeError: stale view (Current frame)\n';

    expect(stackTrace(words)).toBe(
      '  File "/proj/report.py", line 3, in render\n' +
        '    raise RuntimeError("stale view (Current frame)")\n' +
        '  File "/proj/report.py", line 8, in main\n' +
        '    render()  # (Current frame)\n' +
        'RuntimeError: stale view (Current frame)\n'
    );
  });

  it('only reads the marker at the end of a frame line', () => {
    const inside = '  File "/proj/a.py", line 1, in <module>\n    x = "(Current frame) totals"\nValueError: (Current frame) x\n';

    expect(stackTrace(inside)).toBe(inside);
  });

  // pydevd appends the exception's description verbatim after a block's frames
  // (`"%s: %s\n" % (stype, exc_desc)`, pydevd_comm.py): a message that quotes a
  // frame line is the user's text, and only a chain sentence starts frames again.
  it("keeps a frame line the exception's message quotes, and still reads a later chained block", () => {
    const quoted =
      '  File "C:\\x.py", line 1, in run (Current frame)\n' +
      'ValueError: copied trace\n' +
      '  File "C:\\x.py", line 1, in run (Current frame)\n' +
      '\nThe above exception was the direct cause of the following exception:\n\n' +
      '  File "C:\\x.py", line 5, in main (Current frame)\n' +
      '    run()\n' +
      'RuntimeError: wrapped\n' +
      '  File "C:\\x.py", line 5, in main (Current frame)\n' +
      '\nDuring handling of the above exception, another exception occurred:\n\n' +
      '  File "C:\\x.py", line 9, in <module> (Current frame)\n' +
      'SystemExit: 1\n';

    expect(stackTrace(quoted)).toBe(
      '  File "C:\\x.py", line 1, in run\n' +
        'ValueError: copied trace\n' +
        '  File "C:\\x.py", line 1, in run (Current frame)\n' +
        '\nThe above exception was the direct cause of the following exception:\n\n' +
        '  File "C:\\x.py", line 5, in main\n' +
        '    run()\n' +
        'RuntimeError: wrapped\n' +
        '  File "C:\\x.py", line 5, in main (Current frame)\n' +
        '\nDuring handling of the above exception, another exception occurred:\n\n' +
        '  File "C:\\x.py", line 9, in <module>\n' +
        'SystemExit: 1\n'
    );
  });

  it('reads the frames of a block after one that had none', () => {
    const frameless =
      'KeyError: 13\n' +
      '\nThe above exception was the direct cause of the following exception:\n\n' +
      '  File "/proj/a.py", line 3, in main (Current frame)\n' +
      '  [Previous line repeated 2 more times]\n' +
      '  File "/proj/a.py", line 4, in run (Current frame)\n' +
      'ValueError: x\n';

    expect(stackTrace(frameless)).toBe(
      'KeyError: 13\n' +
        '\nThe above exception was the direct cause of the following exception:\n\n' +
        '  File "/proj/a.py", line 3, in main\n' +
        '  [Previous line repeated 2 more times]\n' +
        '  File "/proj/a.py", line 4, in run\n' +
        'ValueError: x\n'
    );
  });

  // The frame section is CPython's formatter grammar, not "any line indented
  // by two spaces": an exception class may be named with leading spaces
  // (`type('  CustomError', (Exception,), {})`), and pydevd prints its
  // qualname untrimmed. The fixture's last two lines are CPython's own
  // `"%s: %s\n" % (qualname, exc)` for such a class (issue #1296 review).
  it('ends the frame section at an exception line indented by two spaces, keeping the frame its message quotes', () => {
    const indentedClass =
      '  File "x.py", line 1, in run (Current frame)\n' +
      '  CustomError: copied\n' +
      '  File "x.py", line 1, in run (Current frame)\n';

    expect(stackTrace(indentedClass)).toBe(
      '  File "x.py", line 1, in run\n' +
        '  CustomError: copied\n' +
        '  File "x.py", line 1, in run (Current frame)\n'
    );
  });

  it('reads the source, caret, elided-lines and repetition lines as the frame section', () => {
    // CPython 3.13.12's StackSummary.format() for a multi-line statement and a recursion.
    const forms =
      '  File "/p/a.py", line 3, in run\n' +
      '    total = add(\n' +
      '        ^^^^^^^^\n' +
      '    ...<2 lines>...\n' +
      '        2)\n' +
      '        ^^\n' +
      '  File "/p/a.py", line 7, in r\n' +
      '    return r(n-1) if n else 1/0\n' +
      '  [Previous line repeated 48 more times]\n' +
      '  [Previous line repeated 1 more time]\n' +
      '  File "/p/a.py", line 9, in main (Current frame)\n' +
      'ZeroDivisionError: division by zero\n';

    expect(stackTrace(forms)).toBe(forms.replace('in main (Current frame)', 'in main'));
  });

  it('does not take a line indented by four spaces for a source line before any frame header', () => {
    const noHeader = '    fake source\n  File "x.py", line 1, in run (Current frame)\nValueError: x\n';

    expect(stackTrace(noHeader)).toBe(noHeader);
  });

  // A file name holding a newline splits its header over two physical lines
  // (CPython 3.13.12's output below). Neither half is a standard header, so
  // the frame section ends there and the rest of the block is kept as written,
  // a later real marker included: reading on would mean guessing where the
  // header ends, which a message could imitate. The next chained block is read.
  it('ends the frame section at a header split by a newline in its file name, and reads the next block', () => {
    const split =
      '  File "a\nb.py", line 3, in helper\n' +
      '    raise ValueError()\n' +
      '  File "x.py", line 1, in run (Current frame)\n' +
      '    helper()\n' +
      'ValueError: boom\n' +
      '\nThe above exception was the direct cause of the following exception:\n\n' +
      '  File "x.py", line 5, in main (Current frame)\n' +
      'RuntimeError: wrapped\n';

    expect(stackTrace(split)).toBe(split.replace('in main (Current frame)', 'in main'));
  });

  it('does not take a four-space line for a source line at the start of a chained block', () => {
    const chainedNoHeader =
      '  File "x.py", line 1, in run\n' +
      'KeyError: 13\n' +
      '\nThe above exception was the direct cause of the following exception:\n\n' +
      '    CustomError: copied\n' +
      '  File "x.py", line 1, in run (Current frame)\n';

    expect(stackTrace(chainedNoHeader)).toBe(chainedNoHeader);
  });

  it('needs the line number and function of a header, not only its File prefix', () => {
    const prefixOnly = '  File "x.py" (Current frame)\nValueError: x\n';

    expect(stackTrace(prefixOnly)).toBe(prefixOnly);
  });

  it('needs the empty line on both sides of a chain sentence before it reads frames again', () => {
    const noBlankBefore =
      '  File "x.py", line 1, in run\n' +
      'ValueError: copied\n' +
      'The above exception was the direct cause of the following exception:\n\n' +
      '  File "x.py", line 1, in run (Current frame)\n';
    const noBlankAfter =
      '  File "x.py", line 1, in run\n' +
      'ValueError: copied\n\n' +
      'During handling of the above exception, another exception occurred:\n' +
      '  File "x.py", line 1, in run (Current frame)\n' +
      '  File "x.py", line 2, in main (Current frame)\n';

    expect(stackTrace(noBlankBefore)).toBe(noBlankBefore);
    expect(stackTrace(noBlankAfter)).toBe(noBlankAfter);
  });

  it('reads the next block of a chain written with \\r\\n line endings', () => {
    const crlf =
      '  File "x.py", line 1, in run\r\n' +
      'KeyError: 13\r\n' +
      '\r\nThe above exception was the direct cause of the following exception:\r\n\r\n' +
      '  File "x.py", line 5, in main (Current frame)\r\n' +
      'RuntimeError: wrapped\r\n';

    expect(stackTrace(crlf)).toBe(crlf.replace('in main (Current frame)', 'in main'));
  });

  it('keeps the words inside a frame line exactly, with and without a real trailing marker', () => {
    const interior = '  File "/proj/a.py", line 1, in run (Current frame) helper\nValueError: x\n';
    const both = '  File "/proj/a.py", line 1, in run (Current frame) helper (Current frame)\nValueError: x\n';

    expect(stackTrace(interior)).toBe(interior);
    expect(stackTrace(both)).toBe('  File "/proj/a.py", line 1, in run (Current frame) helper\nValueError: x\n');
  });

  it('hands back a traceback pydevd marked nothing in as it is', () => {
    expect(stackTrace(CLEAN)).toBe(CLEAN);
  });

  it('keeps a \\r\\n line ending as it was', () => {
    const crlf = '  File "C:\\proj\\a.py", line 3, in main (Current frame)\r\n    run()\r\nValueError: x\r\n';

    expect(stackTrace(crlf)).toBe('  File "C:\\proj\\a.py", line 3, in main\r\n    run()\r\nValueError: x\r\n');
  });

  // The text comes from the debugged program: a long line costs time linear in its length.
  it('reads a 200,000-character line in linear time, with and without the marker', () => {
    const longName = 'x'.repeat(200_000);
    const unmarked = `  File "/proj/${longName}.py", line 1, in ${longName}\n  File "${longName}", line 2, in ${longName}`;
    const marked = `  File "/proj/${longName}.py", line 1, in ${longName} (Current frame)\n`;
    const message = `ValueError: ${'", line 1, in '.repeat(20_000)} (Current frame)`;

    const started = performance.now();
    expect(stackTrace(unmarked)).toBe(unmarked);
    expect(stackTrace(marked)).toBe(`  File "/proj/${longName}.py", line 1, in ${longName}\n`);
    expect(stackTrace(message)).toBe(message);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("does not read a type name as a traceback: the paused-at note is the type name's", () => {
    const note = 'AssertionError       (note: full exception trace is shown but execution is paused at: test_x)';

    expect(PythonAdapterPolicy.normalizeExceptionText!(note, 'typeName')).toBe('AssertionError');
    expect(stackTrace(note)).toBe(note);
    expect(PythonAdapterPolicy.normalizeExceptionText!(MARKED, 'typeName')).toBe(MARKED);
  });
});
