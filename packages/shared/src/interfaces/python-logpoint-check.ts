/**
 * The Python policy's logpoint check (issues #1334, #1349).
 *
 * debugpy turns a logMessage into one Python expression with pydevd's
 * `convert_dap_log_message_to_expression` — the text becomes a `%`-template
 * and every `{...}` group a plain expression in its tuple — and evaluates it
 * at every hit. A message written like an f-string (`{x!r}`, `{total:.2f}`,
 * `{x=}`) is accepted and then logs a syntax error at every hit, and a literal
 * `%` in the text can break the template.
 *
 * Nothing here reads the message. The checker below runs on the program's own
 * interpreter, with the adapter's environment and working directory, so it
 * imports the debugpy the program runs: debugpy's own conversion and brace
 * matcher, CPython's own compile() and ast, and CPython's own `%` with every
 * element 1 decide. A message that runs is sent as written, unchanged; one
 * that cannot run for any values gets the smallest repair that validates (the
 * failing groups as f-string fields, the text's `%` doubled); anything the
 * checker could not establish is sent as written and said to be unchecked.
 * Nothing is refused.
 */
import type { LogMessageChecker, LogMessageCheckerSpec, LogMessageVerdict } from './adapter-policy.js';

/**
 * The checker, started as `<python> -X utf8 -c <source>`. It must contain no
 * backtick and no dollar-brace (it is a raw template literal).
 */
export const PYTHON_LOGPOINT_CHECKER_SOURCE = String.raw`"""mcp-debugger's logpoint checker for debugpy (issues #1334, #1349).

Started by the server on the interpreter, environment and working directory of the run's
debug adapter, so "import debugpy" finds the debugpy the program will run, as
"<python> -X utf8 -c <this source>". One JSON object per line in each direction, ASCII only.
It exits when its input closes.

  {"op": "check", "m": <message>}         the verdict for one logpoint message
  {"op": "sameInterpreter", "pid": <int>}  whether a local process runs on this interpreter

Nothing here runs the message: it calls debugpy's own conversion, CPython's own compile()
and ast.parse(), and formats pydevd's constant %-template with every element equal to 1.

  runs       debugpy's conversion compiles and its %-template formats with every element 1:
             sent as written. "assigns" names what an assignment expression in it binds.
  rewritten  it cannot run for any values, and replacing only the groups that do not compile
             on their own with the same field as an f-string (doubling the text's % when the
             template still cannot format) gives a form debugpy's conversion compiles, whose
             untouched parts are unchanged.
  fails      it cannot run for any values, and no such form was found: sent as written.
  unchecked  a bound declined it, or this process could not finish the check (recursion,
             memory, a hook): sent as written. A limit of this process is never a verdict on the text.

This process is a sibling of the program on the same interpreter binary, not the program: what
a process can set for itself, the program may have set otherwise. So every setting CPython's
compiler and tokenizer consult that a process can change is put in its most permissive state
here, and a compile failure seen here is one in every process; where that cannot be done, the
failure is declined ("unchecked"), never a verdict. (Read in the 3.11, 3.12 and 3.13 sources.)

  integer digit limit    -X int_max_str_digits, PYTHONINTMAXSTRDIGITS, sys.set_int_max_str_digits:
                         a longer decimal literal is a SyntaxError (Parser/pegen.c,
                         _PyPegen_number_token). Lifted: sys.set_int_max_str_digits(0).
  warnings filters       -W, PYTHONWARNINGS, warnings.simplefilter: under "error" a warning the
                         compiler or tokenizer emits becomes a SyntaxError (Python/compile.c
                         compiler_warn; Parser/tokenizer.c, 3.13 Parser/tokenizer/helpers.c
                         parser_warn and the invalid-escape warning; Parser/string_parser.c).
                         Ignored from the start, before any import, and again around every
                         compile, parse and tokenize (_permissive).
  recursion limit        3.11 compiles to sys.getrecursionlimit() * 3 less the caller's depth
                         (Python/symtable.c, Python/ast_opt.c), 3.12+ to the C recursion budget
                         left: a RecursionError, never a verdict (Decline). The parser's own
                         stack (Parser/parser.c MAXSTACK) and nesting limits are build constants.
  audit hooks            sys.addaudithook: compile() raises the "compile" event first
                         (Parser/peg_api.c), and a hook may raise anything. A SyntaxError or
                         ValueError counts only when compile() itself raised it (_from_compile).
  unicodedata            a named escape (backslash, N, a name in braces) and a non-ASCII name
                         need the module (Objects/unicodeobject.c, Parser/pegen.c); a failed
                         import makes the escape a SyntaxError. Imported from the standard
                         library at start, the working directory left out, and the escape
                         primed once; when that fails every check declines.
  future imports         compile() inherits the caller's; dont_inherit here, and pydevd's eval
                         at a hit (pydevd.py, no __future__ import) inherits none either.
  optimization level     -O only folds __debug__ (Python/ast_opt.c); no compile fails by it.
  memory                 MemoryError, never a verdict (Decline).
  PYTHONIOENCODING       overrides -X utf8 for the standard streams: the questions and answers
                         go through their bytes, ASCII either way (serve).

The other way round stays advisory: a program that lowered the digit limit, turned warnings
into errors, has another recursion depth or hooks, or a child started with other interpreter
flags, can fail at a hit on a message that compiles here.
"""
import sys

# The standard library first: "-c" puts the working directory (the program's) first on the path,
# where a file named like a module this check or the compiler imports would shadow it.
_cwd_entries = sys.path[:1] if sys.path[:1] == [""] else []
del sys.path[:len(_cwd_entries)]
try:
    import ast
    import io
    import json
    import os
    import re
    import tokenize
    import warnings
    # This process acts on no warning: one an import below raises under PYTHONWARNINGS=error would
    # otherwise stop it before a message is read. (Every compile also runs under _permissive.)
    warnings.simplefilter("ignore")
    try:
        import unicodedata  # noqa: F401  the compiler's: \N{...} escapes, non-ASCII names
        compile(r'"\N{BULLET}"', "<string>", "eval", dont_inherit=True)  # loads the name table once
        SETUP_ERROR = None
    except Exception as e:  # noqa: BLE001
        SETUP_ERROR = "the compiler's unicodedata module could not be loaded here (%s)" % type(e).__name__
finally:
    sys.path[:0] = _cwd_entries

if hasattr(sys, "set_int_max_str_digits"):
    sys.set_int_max_str_digits(0)

MAX_MESSAGE = 4096
# A %-directive's width or precision is formatted only up to 4 digits, and the widths and
# precisions of one template only up to this sum: the formatted line is bounded before any
# formatting happens (conservative: a literal "%%12345" is counted too).
MAX_DIGITS = 4
MAX_WIDTH_SUM = 65536


class Decline(Exception):
    """The check cannot be finished here; the message is sent as written."""


try:
    import debugpy

    _pydevd = os.path.join(os.path.dirname(debugpy.__file__), "_vendored", "pydevd")
    if _pydevd not in sys.path:
        sys.path.insert(0, _pydevd)
    from _pydevd_bundle import pydevd_utils

    conv = pydevd_utils.convert_dap_log_message_to_expression
    nested = pydevd_utils._extract_variable_nested_braces
    VERSIONS = {"python": sys.version.split()[0], "debugpy": str(debugpy.__version__)}
    IMPORT_ERROR = None
except Exception as e:  # noqa: BLE001  every check answers "unchecked"
    conv = nested = None
    VERSIONS = {"python": sys.version.split()[0]}
    IMPORT_ERROR = "%s: %s" % (type(e).__name__, str(e)[:200])


class _permissive(warnings.catch_warnings):
    """Every warning ignored: under an "error" filter the compiler turns one into a SyntaxError."""

    def __enter__(self):
        entered = super().__enter__()
        warnings.simplefilter("ignore")
        return entered


def _from_compile(e):
    """Whether compile() itself raised e: no Python frame ran below the call (an audit hook's
    would be on the traceback)."""
    return e.__traceback__ is None or e.__traceback__.tb_next is None


def _compile(src, flags):
    """compile(src) as an expression; None for a SyntaxError or ValueError of the text, which is
    returned with the result. Decline on anything else: a limit or a hook of this process."""
    try:
        with _permissive():
            return compile(src, "<string>", "eval", flags, dont_inherit=True), None
    except (SyntaxError, ValueError) as e:
        if not _from_compile(e):
            raise Decline("something in this process raised %s while compiling (an audit hook?)" % type(e).__name__)
        return None, e
    except Exception as e:  # noqa: BLE001  RecursionError, MemoryError, ...: not a property of the text
        raise Decline("the check could not compile it here (%s)" % type(e).__name__)


def _syntax_error(src):
    """None when src compiles as an expression; the SyntaxError or ValueError compile() raises
    for it otherwise (what debugpy logs at every hit, in every process)."""
    return _compile(src, 0)[1]


def _tree(src):
    """The expression's AST (ast.parse(src, mode="eval")), or None when it is a syntax error."""
    return _compile(src, ast.PyCF_ONLY_AST)[0]


class _Counting:
    """Iterator over a string that remembers how far pydevd's matcher read."""

    def __init__(self, s):
        self.s, self.pos = s, 0

    def __iter__(self):
        return self

    def __next__(self):
        if self.pos >= len(self.s):
            raise StopIteration
        self.pos += 1
        return self.s[self.pos - 1]


def split(m):
    """The message as pydevd splits it, by pydevd's own brace matcher: ("text", s), ("group", raw)
    and ("empty", raw) parts. None when its braces do not balance (pydevd's fallback)."""
    it, parts, text = _Counting(m), [], []
    for c in it:
        if c != "{":
            text.append(c)
            continue
        start = it.pos
        try:
            nested(it)
        except SyntaxError:
            return None
        raw = m[start:it.pos - 1]
        if text:
            parts.append(("text", "".join(text)))
            text = []
        parts.append(("group" if raw.strip() else "empty", raw))
    if text:
        parts.append(("text", "".join(text)))
    return parts


def join(parts):
    return "".join("{" + v + "}" if k in ("group", "empty") else v for k, v in parts)


def template_of(parts):
    return "".join(v if k == "text" else "%s" for k, v in parts if k != "empty")


_DIRECTIVE = re.compile(r"%[^A-Za-z%]*")
_DIGITS = re.compile(r"\d+")


def _bound_template(template):
    total = 0
    for directive in _DIRECTIVE.findall(template):
        for run in _DIGITS.findall(directive):
            if len(run) > MAX_DIGITS:
                raise Decline("a %%-directive width or precision of more than %d digits is not formatted" % MAX_DIGITS)
            total += int(run)
    if total > MAX_WIDTH_SUM:
        raise Decline("the %%-directive widths and precisions add up to more than %d" % MAX_WIDTH_SUM)


def cannot_run(n):
    """None when pydevd's expression n can run for some values; else why it cannot run for any."""
    err = _syntax_error(n)
    if err is not None:
        return {"kind": "compile", "text": str(err)}
    tree = _tree(n)
    if tree is None:
        raise Decline("compile() and ast.parse() disagreed")
    t = tree.body
    if (isinstance(t, ast.BinOp) and isinstance(t.op, ast.Mod) and isinstance(t.left, ast.Constant)
            and isinstance(t.left.value, str) and isinstance(t.right, ast.Tuple)):
        if any(isinstance(e, ast.Starred) for e in t.right.elts):
            return None  # how many elements there are is a value: left to the hit
        _bound_template(t.left.value)
        try:
            t.left.value % ((1,) * len(t.right.elts))  # 1 satisfies every conversion and every *
        except (TypeError, ValueError) as e:
            return {"kind": "percent", "text": str(e)}
        except Exception as e:  # noqa: BLE001
            raise Decline("the check could not format the template here (%s)" % type(e).__name__)
    return None


def assigns(tree):
    return sorted({x.target.id for x in ast.walk(tree)
                   if isinstance(x, ast.NamedExpr) and isinstance(x.target, ast.Name)})


_FSTRING_START = getattr(tokenize, "FSTRING_START", None)  # 3.12+: an f-string is several tokens
_FSTRING_END = getattr(tokenize, "FSTRING_END", None)
_LAYOUT = {tokenize.NEWLINE, tokenize.NL, tokenize.ENDMARKER, tokenize.INDENT, tokenize.DEDENT}


def _whole_literal(src):
    """Whether the tokenizer reads src as one string literal and nothing else. A group that holds
    the delimiter can end the f-string early and go on as another literal joined to it, or as
    a comment that hides the rest of the group (f"{{" f"{y + '}}'}" on 3.12+)."""
    try:
        with _permissive():
            tokens = list(tokenize.generate_tokens(io.StringIO(src).readline))
    except (tokenize.TokenError, SyntaxError):
        return False
    except Exception as e:  # noqa: BLE001  3.12's tokenize module raises SystemError on some f-strings it compiles
        raise Decline("the tokenizer failed here (%s)" % type(e).__name__)
    depth = top = 0
    for tok in tokens:
        if _FSTRING_START is not None and tok.type == _FSTRING_START:
            top += depth == 0
            depth += 1
        elif _FSTRING_END is not None and tok.type == _FSTRING_END:
            depth -= 1
        elif depth == 0 and tok.type not in _LAYOUT:
            top += 1
    return top == 1


def field_form(raw):
    """f<q>{raw}<q>: the same field as an f-string, when CPython reads it as exactly one field.
    Each delimiter is tried on every version: whether the group can hold it (an escaped quote in
    a format spec, a single quote in a triple-quoted literal) is the tokenizer's to say."""
    for q in ("'", '"', "'''", '"""'):
        src = "f" + q + "{" + raw + "}" + q
        tree = _tree(src)
        if tree is None or _syntax_error(src) is not None or not _whole_literal(src):
            continue
        vals = tree.body.values if isinstance(tree.body, ast.JoinedStr) else None
        if vals and isinstance(vals[-1], ast.FormattedValue) and all(
                isinstance(v, ast.Constant) for v in vals[:-1]) and len(vals) <= 2:
            return src
    return None


def _fails(why, **extra):
    out = {"status": "fails", "cause": why}
    out.update(extra)
    return out


def check(m):
    if conv is None:
        return {"status": "unchecked", "cause": "debugpy's conversion could not be imported (%s)" % IMPORT_ERROR}
    if SETUP_ERROR is not None:
        return {"status": "unchecked", "cause": SETUP_ERROR}
    if len(m) > MAX_MESSAGE:
        return {"status": "unchecked", "cause": "the message is longer than %d characters" % MAX_MESSAGE}
    try:
        n = conv(m)
        if n == repr("Unbalanced braces in: %s" % (m,)):
            return _fails({"kind": "unbalanced", "text": "Unbalanced braces in: %s" % (m,)})
        why = cannot_run(n)
        if why is None:
            out = {"status": "runs"}
            tree = _tree(n)
            if tree is None:
                raise Decline("compile() and ast.parse() disagreed")
            names = assigns(tree)
            if names:
                out["assigns"] = names
                # A walrus an f-string would read as a format spec ({x:=10}): name that reading.
                readings = {}
                for k, v in split(m) or []:
                    if k != "group":
                        continue
                    group_tree = _tree(conv("{" + v + "}"))
                    if group_tree is None or not assigns(group_tree):
                        continue
                    try:
                        f = field_form(v)
                    except Decline:
                        continue  # the reading is a remark: one that cannot be established is left out
                    if f is not None and _tree(f).body.values[-1].format_spec is not None:
                        readings[v] = "{" + f + "}"
                if readings:
                    out["fstringReading"] = readings
            return out
        parts = split(m)
        if parts is None or conv(join(parts)) != n:
            return _fails(why, note="split")
        new, changed = [], []
        for k, v in parts:
            if k == "group" and _syntax_error(conv("{" + v + "}")) is not None:
                f = field_form(v)
                if f is None:
                    return _fails(why, group=v)
                new.append(("group", f))
                changed.append(v)
            else:
                new.append((k, v))
        percent = False
        n2 = conv(join(new))
        if cannot_run(n2) is not None:
            new = [(k, v.replace("%", "%%")) if k == "text" else (k, v) for k, v in new]
            percent = True
            n2 = conv(join(new))
            if cannot_run(n2) is not None:
                return _fails(why)
        # Validated by CPython's own parser: the same template (with % doubled where it was),
        # every untouched group's expression unchanged, every replaced one an f-string.
        tree2 = _tree(n2)
        if tree2 is None:
            raise Decline("compile() and ast.parse() disagreed")
        t2 = tree2.body
        groups = sum(1 for k, _ in new if k == "group")
        if groups and not (isinstance(t2, ast.BinOp) and isinstance(t2.left, ast.Constant)
                           and t2.left.value == template_of(new) and isinstance(t2.right, ast.Tuple)
                           and len(t2.right.elts) == groups):
            return _fails(why, note="validation")
        gi = 0
        for (k, v), (_, v2) in zip(parts, new):
            if k != "group":
                continue
            e2 = t2.right.elts[gi]
            if v2 == v:
                single = _tree("(" + v.strip() + "\n,)")
                if not (single is not None and isinstance(single.body, ast.Tuple) and len(single.body.elts) == 1
                        and ast.dump(single.body.elts[0]) == ast.dump(e2)):
                    return _fails(why, note="validation")
            elif not isinstance(e2, ast.JoinedStr):
                return _fails(why, note="validation")
            gi += 1
        out = {"status": "rewritten", "cause": why, "wire": join(new), "groups": changed, "percentDoubled": percent}
        names = assigns(tree2)
        if names:
            out["assigns"] = names
        return out
    except Decline as e:
        return {"status": "unchecked", "cause": str(e)}
    except BaseException as e:  # noqa: BLE001  one message never ends the checker
        return {"status": "unchecked", "cause": "the check failed here (%s)" % type(e).__name__}


def _image(pid):
    """The executable of a local process, as the OS reports it (None when it cannot say)."""
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.OpenProcess.restype = wintypes.HANDLE
        h = k.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return None
        try:
            buf, size = ctypes.create_unicode_buffer(32768), wintypes.DWORD(32768)
            ok = k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size))
            return buf.value if ok else None
        finally:
            k.CloseHandle(h)
    link = "/proc/%d/exe" % int(pid)
    if os.path.exists(link):
        return os.path.realpath(link)
    return None


def same_interpreter(pid):
    image = _image(pid)
    if image is None:
        return {"image": None, "same": None}
    ours = {os.path.normcase(os.path.realpath(p))
            for p in (sys.executable, getattr(sys, "_base_executable", None)) if p}
    return {"image": image, "same": os.path.normcase(os.path.realpath(image)) in ours}


def serve():
    # The bytes of the pipes, not their text: PYTHONIOENCODING takes precedence over -X utf8 for
    # sys.stdin and sys.stdout, and the protocol is ASCII either way.
    for line in sys.stdin.buffer:
        try:
            req = json.loads(line)
            op = req.get("op")
            if op == "check":
                res = check(req["m"])
                res.update(VERSIONS)
            elif op == "sameInterpreter":
                res = same_interpreter(req["pid"])
            else:
                res = {"error": "unknown op"}
        except BaseException as e:  # noqa: BLE001
            res = {"error": "%s: %s" % (type(e).__name__, str(e)[:200])}
        sys.stdout.buffer.write((json.dumps(res, ensure_ascii=True) + "\n").encode("ascii"))
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    serve()
`;

/** How the core starts the checker: on the run's adapter executable (the program's interpreter). */
export const PYTHON_LOGPOINT_CHECKER: LogMessageCheckerSpec = {
  key: 'debugpy-logpoint',
  args: ['-X', 'utf8', '-c', PYTHON_LOGPOINT_CHECKER_SOURCE]
};

/**
 * Launch keys with which debugpy runs the program on another interpreter, or
 * with other interpreter flags, than its own (`debugpy/adapter/clients.py`:
 * `python` — a string or a vector — the deprecated `pythonPath`, and
 * `pythonArgs`). The checker runs on the adapter's interpreter, so a launch
 * that names any of them is not checked.
 */
function ownInterpreterKey(config: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!config) {
    return undefined;
  }
  const present = (value: unknown): boolean =>
    typeof value === 'string' ? value.length > 0 : Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
  for (const key of ['python', 'pythonPath', 'pythonArgs']) {
    if (present(config[key])) {
      return key;
    }
  }
  return undefined;
}

const unchecked = (reason: string): LogMessageVerdict => ({ status: 'unchecked', note: `Not checked (${reason}); sent as written.` });

const quote = (text: string): string => `\`${text}\``;

function listOf(items: string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

interface CheckerCause {
  kind: 'compile' | 'percent' | 'unbalanced';
  text: string;
}

interface CheckerAnswer {
  status?: unknown;
  cause?: unknown;
  wire?: unknown;
  groups?: unknown;
  percentDoubled?: unknown;
  assigns?: unknown;
  fstringReading?: unknown;
  group?: unknown;
  python?: unknown;
  debugpy?: unknown;
  error?: unknown;
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

function causeOf(value: unknown): CheckerCause | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { kind, text } = value as { kind?: unknown; text?: unknown };
  return (kind === 'compile' || kind === 'percent' || kind === 'unbalanced') && typeof text === 'string'
    ? { kind, text }
    : undefined;
}

/**
 * What the message as written does at every hit, in the checker's words. A
 * compile failure is one the checker saw with every setting a process can
 * relax relaxed, so it fails in every process; which error a hit logs can
 * differ in a program that made the compiler stricter, so the sentence quotes
 * CPython's text as what the checker saw, not as the line every hit logs.
 */
function asWritten(cause: CheckerCause): string {
  switch (cause.kind) {
    case 'compile':
      return `it does not compile (CPython: ${quote(cause.text)}), so as written every hit logs a compile error instead`;
    case 'percent':
      return `its text cannot be formatted with \`%\` for any values (with every value 1, CPython's \`%\` says ${quote(cause.text)}; real values can fail with another message), so as written every hit logs an error`;
    case 'unbalanced':
      return `its braces do not balance, so as written every hit logs ${quote(cause.text)} instead of evaluating it`;
  }
}

/**
 * The assignment sentence (issue #1349's review): an assignment expression in
 * the evaluated text is what the AST shows, not what a hit does — it may sit
 * in a branch that never runs or in a nested scope.
 */
function assignmentNote(names: string[], python: string, readings: Record<string, string> | undefined): string {
  const major = /^(\d+)\.(\d+)/.exec(python);
  const version = major === null ? 0 : Number(major[1]) * 100 + Number(major[2]);
  // Measured in the live corpus: 3.13 writes a hit's assignment into the frame (PEP 667); on 3.12
  // it depends on how debugpy traces the program (1.8.0 does, 1.8.20 does not); 3.11 does not.
  const reading = readings && Object.keys(readings).length > 0
    ? ' ' + Object.entries(readings)
      .map(([group, form]) => `As an f-string field, ${quote(`{${group}}`)} would be a format spec instead: ${quote(form)}.`)
      .join(' ')
    : '';
  return (
    `The message contains an assignment expression (binding ${listOf(names.map(quote))}), possibly in a nested scope: ` +
    'debugpy evaluates it as Python, so where it runs it assigns' +
    (version >= 313
      ? `, and on Python ${python} that can change the running function's own variable.`
      : version === 312
        ? `, and on Python ${python} that can change the running function's own variable, depending on the debugpy version (1.8.0 does, 1.8.20 does not).`
        : '.') +
    reading
  );
}

function authority(python: string, debugpy: string, child: boolean): string {
  return `Checked by compiling with Python ${python} and debugpy ${debugpy}, the interpreter ${
    child ? 'this child runs on' : 'this launch runs the program on'
  }; this check did not execute a hit.`;
}

/** The checker's answer as a verdict for the core, with the sentence the answers carry. */
export function verdictFromCheckerAnswer(message: string, value: unknown, child: boolean): LogMessageVerdict {
  if (typeof value !== 'object' || value === null) {
    return unchecked("the checker's answer was not understood");
  }
  const answer = value as CheckerAnswer;
  if (typeof answer.error === 'string') {
    return unchecked(`the checker answered an error: ${answer.error}`);
  }
  const python = typeof answer.python === 'string' ? answer.python : 'unknown';
  const debugpy = typeof answer.debugpy === 'string' ? answer.debugpy : 'unknown';
  const assigns = isStringArray(answer.assigns) && answer.assigns.length > 0 ? answer.assigns : undefined;
  const readings = typeof answer.fstringReading === 'object' && answer.fstringReading !== null
    ? Object.fromEntries(
      Object.entries(answer.fstringReading as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    )
    : undefined;
  switch (answer.status) {
    case 'runs':
      return assigns
        ? { status: 'runs', assigns, note: assignmentNote(assigns, python, readings) }
        : { status: 'runs' };
    case 'rewritten': {
      const cause = causeOf(answer.cause);
      if (
        cause === undefined || typeof answer.wire !== 'string' || answer.wire === message ||
        !isStringArray(answer.groups) || typeof answer.percentDoubled !== 'boolean'
      ) {
        return unchecked("the checker's answer was not understood");
      }
      const groups = answer.groups;
      const what = groups.length > 0
        ? `debugpy reads ${listOf(groups.map((g) => quote(`{${g}}`)))} as ${groups.length === 1 ? 'a plain Python expression' : 'plain Python expressions'}, and ${asWritten(cause)}.`
        : `debugpy cannot run this message as written: ${asWritten(cause)}.`;
      const how = [
        groups.length > 0 ? (groups.length === 1 ? 'the same field as an f-string' : 'each the same field as an f-string') : undefined,
        answer.percentDoubled ? "with the text's `%` doubled, which keeps each literal `%` if the fields evaluate" : undefined
      ].filter((part): part is string => part !== undefined).join(', ');
      const note = [
        what,
        `Sent as ${quote(answer.wire)}, ${how}.`,
        authority(python, debugpy, child),
        ...(assigns ? [assignmentNote(assigns, python, undefined)] : [])
      ].join(' ');
      return {
        status: 'rewritten',
        wire: answer.wire,
        groups,
        percentDoubled: answer.percentDoubled,
        note,
        ...(assigns ? { assigns } : {})
      };
    }
    case 'fails': {
      const cause = causeOf(answer.cause);
      if (cause === undefined) {
        return unchecked("the checker's answer was not understood");
      }
      const group = typeof answer.group === 'string' ? answer.group : undefined;
      const note =
        `debugpy cannot run this message as written: ${asWritten(cause)}.` +
        (cause.kind === 'unbalanced'
          ? ''
          : ` This check found no form that keeps the message's other parts${group !== undefined ? ` (${quote(`{${group}}`)} has no f-string form here)` : ''}.`) +
        ` Sent as written. ${authority(python, debugpy, child)}`;
      return { status: 'fails', note, ...(group !== undefined ? { group } : {}) };
    }
    case 'unchecked':
      return unchecked(typeof answer.cause === 'string' ? answer.cause : 'the checker gave no reason');
    default:
      return unchecked("the checker's answer was not understood");
  }
}

/**
 * The Python policy's `validateLogMessage` once the core can say where the
 * message runs. Every path that cannot establish the interpreter, its flags
 * or the converter ends in `unchecked`: the message is then sent as written.
 */
export async function checkPythonLogMessage(message: string, checker: LogMessageChecker): Promise<LogMessageVerdict> {
  const key = ownInterpreterKey(checker.launchConfig);
  if (key !== undefined) {
    return unchecked(`the launch names its own interpreter or interpreter arguments (${key}), and this check runs on the adapter's interpreter`);
  }
  if (checker.child) {
    const pid = checker.child.configuration.subProcessId;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
      return unchecked("the child's report does not name its process");
    }
    const same = await checker.ask(PYTHON_LOGPOINT_CHECKER, { op: 'sameInterpreter', pid });
    if (!same.ok) {
      return unchecked(same.cause);
    }
    const { image, same: isSame } = (same.value ?? {}) as { image?: unknown; same?: unknown };
    if (isSame !== true) {
      return unchecked(
        typeof image === 'string' && image.length > 0
          ? `the child runs on ${image}, not on the interpreter that was checked`
          : "the child's executable could not be looked up"
      );
    }
  }
  const reply = await checker.ask(PYTHON_LOGPOINT_CHECKER, { op: 'check', m: message });
  if (!reply.ok) {
    return unchecked(reply.cause);
  }
  return verdictFromCheckerAnswer(message, reply.value, checker.child !== undefined);
}
