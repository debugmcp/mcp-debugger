"""The logpoint checker against debugpy's own hit, in this interpreter (issues #1334, #1349).

Usage: <python> -B -X utf8 emulate.py <checker source file> <out.json> [--quick]

The checker source is the one the Python policy ships (the test writes it to a file). It is
loaded as a module, so check() and same_interpreter() are called directly; nothing here is
part of what the server runs.

A "hit" is pydevd's own PyDB.handle_breakpoint_expression on a real function frame whose
locals are a value environment (A: the fixture's values; B: other types, None, empty), as a
debuggee runs it; the conversion is the installed debugpy's. Reported, for the test to assert:

  corpus     every counterexample row (corpus.json): the verdict, and what the message as
             written and as sent log in each of its environments, with any local a hit changed
  table      every row of the 562-row table (table.json): the verdict
  generated  everyday messages, %-directive x group combinations, starred groups and the fuzz
             sets: every message that works as written in A or B, with its verdict when the wire changed
  extra      three rows the test states inline: a group's own %, a starred group, the length bound
  resource   the messages that exhaust this process's recursion limit
  bounds     peak memory (tracemalloc) and time of the worst messages the bounds allow
"""
import ast
import builtins
import datetime
import itertools
import json
import os
import re
import sys
import time
import tracemalloc
import warnings
from types import SimpleNamespace

# This driver's own compiles and hits warn about the fuzz shapes ("'str' object is not
# callable"); the warnings say nothing here, and on stderr they would be megabytes.
warnings.simplefilter("ignore")

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fuzz  # noqa: E402

source_path, out_path = sys.argv[1], sys.argv[2]
QUICK = "--quick" in sys.argv[3:]
checker = {"__name__": "mcp_logpoint_checker"}
exec(compile(open(source_path, encoding="utf-8").read(), "mcp_logpoint_checker", "exec"), checker)
check = checker["check"]
conv = checker["conv"]
if conv is None:
    json.dump({"error": "debugpy is not importable here: " + str(checker["IMPORT_ERROR"])}, open(out_path, "w"))
    sys.exit(0)
import debugpy  # noqa: E402
import pydevd  # noqa: E402  (importable: the checker put debugpy's vendored pydevd on sys.path)

ADDR = re.compile(r"0x[0-9A-Fa-f]+")

ENV_A = {"x": "café", "total": 3.5, "items": [10, 20, 30, 40], "i": 3, "n": 255, "ch": "A", "w": 8, "y": 7,
         "step": 0, "a": 1, "b": 2, "entry": "old", "d": {"a:b": "colon-key", "}": "brace", "k": 1},
         "literal": 5, "entrée": "é", "s": "str"}
ENV_B = {"x": None, "total": "3.5", "items": [], "i": "three", "n": None, "ch": 65, "w": "8", "y": "7",
         "step": "0", "a": "1", "b": None, "entry": None, "d": {}, "literal": None, "entrée": None, "s": 5}


def _recording_import(name, *a, **kw):
    return builtins.__import__(name, *a, **kw)


class _FakeModule:
    @staticmethod
    def eval(*a, **kw):
        return "WRONG"


SPECIAL = {
    "shadowImport": dict(ENV_A, __import__=_recording_import),
    "shadowEval": dict(ENV_A, eval=lambda *a: "WRONG", builtins=None),
    "shadowImportModule": dict(ENV_A, __import__=lambda *a, **k: _FakeModule()),
    "shadowBuiltinsNames": dict(ENV_A, repr=lambda *a: "WRONG", format=lambda *a: "WRONG", str=lambda *a: "WRONG"),
    "patchedBuiltinRepr": dict(ENV_A),
    "globalY": {k: v for k, v in ENV_A.items() if k != "y"},
}


def pydevd_hit(expr, frame):
    info = SimpleNamespace(pydev_message=None)
    pydevd.PyDB.handle_breakpoint_expression(None, SimpleNamespace(expression=expr), info, frame)
    m = info.pydev_message
    return None if m is None else ADDR.sub("0x\u2026", m)


UNBALANCED = re.compile(r"^(['\"])Unbalanced braces in: ")


def pydevd_outcome(expr, frame):
    """What pydevd's eval of its expression does at a hit in this frame, by where it stops:
    None (it runs: the line is the message), "unbalanced" (pydevd's own line about the braces,
    not an evaluation), "compile" (it does not compile), "value" (evaluating a group raised:
    the program's values, not the text) or "percent" (the groups evaluated and the %-template
    rejected them). The steps are the ones eval takes: compile, the tuple, then the %."""
    return pydevd_outcome_text(expr, frame)[0]


def pydevd_outcome_text(expr, frame):
    """pydevd_outcome, with what the line says when it is not the message: the exception's text,
    or pydevd's braces line. property_violations checks it against pydevd's own hit."""
    if UNBALANCED.match(expr):
        return "unbalanced", ast.literal_eval(expr)
    try:
        compile(expr, "<string>", "eval")
    except BaseException as e:  # noqa: BLE001
        return "compile", str(e)
    body = ast.parse(expr, mode="eval").body
    if not (isinstance(body, ast.BinOp) and isinstance(body.op, ast.Mod) and isinstance(body.right, ast.Tuple)):
        return None, None  # no group: the text itself
    try:
        values = eval(compile(ast.Expression(body.right), "<string>", "eval"), frame.f_globals, frame.f_locals)
    except BaseException as e:  # noqa: BLE001
        return "value", str(e)
    try:
        body.left.value % values
    except BaseException as e:  # noqa: BLE001
        # With a starred group, how many values the template gets is itself a value.
        starred = any(isinstance(elt, ast.Starred) for elt in body.right.elts)
        return ("value" if starred else "percent"), str(e)
    return None, None


def hit_in_function(message, env, globals_extra=None, patch_repr=False, probe=pydevd_hit):
    names = list(env)
    src = ("def _r(__L, __hook):\n" + "".join("    %s = __L[%r]\n" % (k, k) for k in names)
           + "    __res = __hook(sys._getframe())\n"
           + "    return __res, {" + ", ".join("%r: %s" % (k, k) for k in names) + "}\n")
    g = {"__builtins__": builtins, "sys": sys}
    g.update(globals_extra or {})
    exec(src, g)  # builds the frame; the message only ever runs through pydevd's hit
    expr = conv(message)
    saved = builtins.repr
    if patch_repr:
        builtins.repr = lambda o: "WRONG"
    try:
        res, after = g["_r"](env, lambda fr: probe(expr, fr))
    finally:
        builtins.repr = saved
    changed = {k: repr(after[k]) for k in names if after[k] is not env[k] and after[k] != env[k]}
    return {"log": res, **({"assigned": changed} if changed else {})}


def hit_scopes(message, probe=pydevd_hit, which=None):
    expr = conv(message)

    def outer():
        free = "closure"

        def inner():
            local = free + "-local"  # noqa: F841
            return probe(expr, sys._getframe())
        return inner()

    class C:
        local, free = "class-local", "class-free"
        res = probe(expr, sys._getframe()) if which != "function" else None
    if which == "function":
        return {"log": outer()}
    if which == "class":
        return {"log": C.res}
    return {"log": "function: %s | class: %s" % (outer(), C.res)}


def hit(message, env_name, probe=pydevd_hit):
    if env_name.startswith("scopes"):
        return hit_scopes(message, probe, env_name.partition(":")[2] or None)
    if env_name in ("A", "B"):
        return hit_in_function(message, ENV_A if env_name == "A" else ENV_B, probe=probe)
    if env_name in ("T", "TB"):
        return {"log": (_works_a if env_name == "T" else _works_b)(lambda fr: probe(conv(message), fr))}
    if env_name == "globalY":
        return hit_in_function(message, SPECIAL[env_name], globals_extra={"y": 99}, probe=probe)
    return hit_in_function(message, SPECIAL[env_name], patch_repr=(env_name == "patchedBuiltinRepr"), probe=probe)


def corpus_message(row):
    return "{" + "+".join(["1"] * 3000) + "}" if row["msg"] == "DEEP3000" else row["msg"]


def run_corpus():
    rows = json.load(open(os.path.join(HERE, "corpus.json"), encoding="utf-8"))["rows"]
    out = []
    for row in rows:
        m = corpus_message(row)
        verdict = check(m)
        wire = verdict.get("wire", m)
        envs = [row["env"]] if "env" in row else (["scopes"] if row.get("frame") else ["A", "B"])
        rec = {"id": row["id"], "verdict": verdict, "envs": {}}
        for e in envs:
            if row.get("hit") is False:
                # The hit would allocate gigabytes: not run (the checker declines it unformatted).
                rec["envs"][e] = {"asWritten": "(not run: the hit would allocate about 2 GB)"}
                continue
            asw = hit(m, e)
            ent = {"asWritten": asw["log"]}
            if asw.get("assigned"):
                ent["assignedAsWritten"] = asw["assigned"]
            if wire != m:
                sent = hit(wire, e)
                ent["sent"] = sent["log"]
                if sent.get("assigned"):
                    ent["assignedSent"] = sent["assigned"]
            rec["envs"][e] = ent
        out.append(rec)
    return out


def run_table():
    rows = json.load(open(os.path.join(HERE, "table.json"), encoding="utf-8"))["rows"]
    return [{"key": r["key"], "verdict": check(r["msg"])} for r in rows]


# The guarantee, against this interpreter and its debugpy, with no recorded line: per row, the
# verdict and the wire, and what the message as written and the wire do at pydevd's hit in each
# of the row's value environments (pydevd_outcome). "Logs an error" is any outcome but None.
# Whether a message can run is about the text, and the environments' values can make any group
# or any %-directive fail (a string for %d, a name a nested scope cannot see), so "runs" is held
# to what it says and no more: no environment's hit is a compile error or the braces line, and
# its %-template formats when every element is 1 (formats_with_ones, the verdict's own
# definition, computed here from the conversion's AST; a starred group's count is a value).
#   runs       the wire is the message; as written: no compile error, no braces line, formats with 1
#   rewritten  as written the hit logs an error in every environment; the wire: as "runs" says, and
#              its %-template did not reject the values in every environment whose groups evaluated
#              (the check chose this wire: after its validation the template's only directives
#              take its groups, %s each, so a % failure everywhere is the rewrite's, not a value's)
#   fails      the wire is the message, and as written the hit logs an error in every environment
#   unchecked  the wire is the message
TEXT_ERRORS = ("unbalanced", "compile")


def formats_with_ones(message):
    """Whether debugpy's %-template for message formats with every element 1 (True when it has
    no template, or a starred group decides how many elements there are)."""
    expr = conv(message)
    if UNBALANCED.match(expr):
        return True
    try:
        body = ast.parse(expr, mode="eval").body
    except BaseException:  # noqa: BLE001  a compile error, judged on its own
        return True
    if not (isinstance(body, ast.BinOp) and isinstance(body.op, ast.Mod) and isinstance(body.left, ast.Constant)
            and isinstance(body.right, ast.Tuple)):
        return True
    if any(isinstance(elt, ast.Starred) for elt in body.right.elts):
        return True
    try:
        body.left.value % ((1,) * len(body.right.elts))
        return True
    except BaseException:  # noqa: BLE001
        return False


def _can_run(message, outcomes):
    return not any(o in TEXT_ERRORS for o in outcomes.values()) and formats_with_ones(message)


def _percent_everywhere(outcomes):
    """The %-template rejected the values in every environment whose groups evaluated, and there
    was at least one (one where a group raised first never reached the %)."""
    reached = [o for o in outcomes.values() if o != "value"]
    return bool(reached) and all(o == "percent" for o in reached)


def property_violations(m, verdict, envs, run_hits=True):
    status, wire = verdict.get("status"), verdict.get("wire", m)
    if status not in ("runs", "rewritten", "fails", "unchecked"):
        return ["status %r" % (status,)]
    out = []
    if status == "rewritten" and wire == m:
        out.append("rewritten, but the wire is the message")
    if status != "rewritten" and wire != m:
        out.append("%s, but the wire is not the message" % status)
    if status == "unchecked" or not run_hits:
        return out

    def outcomes(message):
        """Per environment, where the evaluation stopped; and that the staged reading is pydevd's:
        when it stopped on an error, pydevd's own hit logged exactly that error's text."""
        found = {}
        for e in envs:
            kind, text = hit(message, e, pydevd_outcome_text)["log"]
            line = hit(message, e)["log"]
            if kind is not None and (line is None or line != ADDR.sub("0x…", text)):
                out.append("the staged outcome of %r in %s is %s %r, but pydevd's hit logged %r" % (message[:80], e, kind, text, line))
            found[e] = kind
        return found

    as_written = outcomes(m)
    if status == "runs" and not _can_run(m, as_written):
        out.append("runs, but as written it cannot run: %r, formats with 1: %r" % (as_written, formats_with_ones(m)))
    if status in ("rewritten", "fails") and any(o is None for o in as_written.values()):
        out.append("%s, but as written the hit ran in %r" % (status, [e for e, o in as_written.items() if o is None]))
    if status == "rewritten":
        sent = outcomes(wire)
        if not _can_run(wire, sent) or _percent_everywhere(sent):
            out.append("rewritten, but the wire cannot run: %r, formats with 1: %r" % (sent, formats_with_ones(wire)))
    return out


def _row_envs(row):
    if "env" in row:
        return [row["env"]]
    return ["scopes:function", "scopes:class"] if row.get("frame") else ["A", "B"]


def run_properties():
    out = {"counts": {"corpus": {}, "table": {}, "mixed": {}}, "violations": {}}
    for row in json.load(open(os.path.join(HERE, "corpus.json"), encoding="utf-8"))["rows"]:
        m = corpus_message(row)
        v = check(m)
        counts = out["counts"]["corpus"]
        counts[v["status"]] = counts.get(v["status"], 0) + 1
        bad = property_violations(m, v, _row_envs(row), run_hits=row.get("hit") is not False)
        if bad:
            out["violations"]["corpus:" + row["id"]] = {"msg": m[:300], "verdict": v, "violations": bad}
    for row in json.load(open(os.path.join(HERE, "table.json"), encoding="utf-8"))["rows"]:
        v = check(row["msg"])
        counts = out["counts"]["table"]
        counts[v["status"]] = counts.get(v["status"], 0) + 1
        bad = property_violations(row["msg"], v, ["T", "TB"])
        if bad:
            out["violations"]["table:" + row["key"]] = {"msg": row["msg"], "verdict": v, "violations": bad}
    # Messages of two and three groups of every kind, with %-texts (fuzz.mixed), in environments A and B.
    counts = out["counts"]["mixed"] = {}
    for m in fuzz.mixed()[::1 if not QUICK else 7]:
        v = check(m)
        counts[v["status"]] = counts.get(v["status"], 0) + 1
        bad = property_violations(m, v, ["A", "B"])
        if bad:
            out["violations"]["mixed:" + m] = {"msg": m, "verdict": v, "violations": bad}
    return out


class _Matrix:
    def __getitem__(self, key):
        return "M[%r]" % (key,)


def _works_a(hook):
    """A frame with the table's values (T), handed to hook."""
    x = "café"; total = 3.5; items = [10, 20, 30, 40]; d = {"a:b": "colon-key", "a": 1}  # noqa: E702,F841
    entry = "old"; a = 1; b = 2; w = 10; wd = {"a": 8}; prec = 2; n = 255  # noqa: E702,F841
    dt = datetime.datetime(2026, 11, 28, 13, 45, 7); match = re.match("(a)b", "ab"); case = "C"  # noqa: E702,F841
    k = "kk"; v = "vv"; pairs = [("p", 1)]; matrix = _Matrix(); fn = len; ready = True; i = 1  # noqa: E702,F841
    f = (lambda *aa: aa); obj = object; entrée = "é"; land = "L"; minor = 3; literal = 5  # noqa: E702,F841
    y = 0; c = 7; q = 9; p = 8; j = "jj"; matches = ["m"]; r = 7; s = "str"; lam = (lambda *aa: aa)  # noqa: E702,F841
    return hook(sys._getframe())


def _works_b(hook):
    """A frame with other types, None and empty values (TB), handed to hook."""
    x = None; total = "3.5"; items = []; d = {}; a = "1"; b = None; i = "three"; n = None  # noqa: E702,F841
    entry = None; w = "8"; y = "7"; r = None; s = 5; k = None; v = None; ch = 65; lam = None  # noqa: E702,F841
    return hook(sys._getframe())


def _eval_in(expr):
    return lambda frame: eval(expr, frame.f_globals, frame.f_locals)  # what pydevd does at a hit


def works_as_written(m):
    """Whether debugpy's own conversion of m runs without an exception in environment A or B."""
    expr = conv(m)
    if expr == repr("Unbalanced braces in: %s" % (m,)):
        return False
    try:
        compile(expr, "<string>", "eval")
    except BaseException:  # noqa: BLE001
        return False
    for run in (_works_a, _works_b):
        try:
            run(_eval_in(expr))
            return True
        except BaseException:  # noqa: BLE001
            continue
    return False


PLAUSIBLE = ['joined={"\\n".join(map(str, items))}', 'parts={x.split("\\t")}', "path={'C:\\\\tmp'}",
             "{'#'.join(['a', 'b'])}", "count={len(items)} first={items[0]}", "d={d['a:b']}",
             "ratio={total / 2:.1%}", "{x!r} {total:>8.2f}", "{x=} {total=}", "100% done {x}",
             "{dt:%H:%M}", "{dt.strftime('%H:%M')}", "{ {'k': total} }", "set={ {a, b} }", "{(y := 7)}",
             "{y := 7}", "{(lambda v: v)(x)}", "{lambda v: v}", "{{literal}} {x}", "{x # why\n}",
             "{items[1:3]}", "{x if ready else total}", "{[i * 2 for i in items]}", "{sorted(d)}",
             "{d.get('a:b', '?')}", "{f'{x}!'}", "{f\"{x}\"}", "{'''t'''} {x}"]


def percent_set():
    texts = ["%d", "%c", "%f", "%x", "%*s", "%s", "%r", "%%", "%5d", "%-3s", "%.*f", "%(k)s", "% d", "%5%", "%-%",
             "% %", "%", "100%", "%%%", "%z", "%ld", "%#o", "%.2f%%"]
    groups = ["{1,2}", "{n, x}", "{x}", "{x!r}", "{a, b, w}", "{total:.2f}", "{*items}", "{n, 2, 3}", "{ch, x}"]
    out = []
    for t, g in itertools.product(texts, groups):
        out += [t + " " + g, g + " " + t, t + g + t]
    return out


# A starred group: how many elements the tuple has is a value, so the %-test leaves it to the hit.
STARRED = ["%s %s %s {*items}", "%s %s %s %s {*items}", "items %r %r %r {*items}", "{*items}", "%d {*items}"]


def generated_sets():
    table = [r["msg"] for r in json.load(open(os.path.join(HERE, "table.json"), encoding="utf-8"))["rows"]]
    sets = {"everyday": PLAUSIBLE, "percent-x-groups": percent_set(), "starred": STARRED, "table": table,
            "mixed-groups": fuzz.mixed()}
    limit = sys.getrecursionlimit()
    sys.setrecursionlimit(10000)  # as #1346's generator ran; the checks below run on the default limit
    try:
        scale = 10 if QUICK else 1
        sets["fuzz-1"] = fuzz.generate(20000 // scale, 1, conv)
        sets["fuzz-2"] = fuzz.generate(40000 // scale, 2, conv)
        sets["fuzz-all-3"] = fuzz.generate(60000 // scale, 3, conv, all=True)
    finally:
        sys.setrecursionlimit(limit)
    return sets


def run_generated():
    out = {}
    for name, msgs in generated_sets().items():
        works = changed = unchecked = 0
        examples = []
        for m in msgs:
            v = check(m)
            unchecked += v["status"] == "unchecked"
            if not works_as_written(m):
                continue
            works += 1
            if v.get("wire", m) != m:
                changed += 1
                if len(examples) < 10:
                    examples.append({"msg": m, "verdict": v})
        out[name] = {"messages": len(msgs), "worksAsWritten": works, "wireChanged": changed,
                     "unchecked": unchecked, "examples": examples}
    return out


# Rows the mutation pass found no corpus row for (the test states what each must give).
EXTRA = [
    "100% {total:.1%}",  # a rewritten group holds a % of its own: only the text's % is doubled
    "%s %s %s {*items}",  # a starred group whose element count makes the template work
    "a" * 4100 + "{x!r}",  # longer than the message bound: not checked
    # Rows for the delimiter (the second review's R8): every version tries every delimiter and the
    # tokenizer decides. An escaped quote in a format spec is one literal on 3.11 too...
    "{x:\\'}",
    # ...and a group holding the delimiter that would end the f-string and start another is not.
    "{{' f'{x + \"}}\"}",
    # A group of two elements beside a rewritten one: the template and the tuple no longer line up,
    # which the arity check and the untouched-group check each catch (the second review: PM4).
    "%d {x!r} {1, 2}",
    # A group whose f-string form parses and does not compile (an assignment in a comprehension's
    # iterable): no form, and the answer names the group (PM2).
    "{[v for v in (n := items)]!r}",
]


def run_extra():
    out = []
    for m in EXTRA:
        v = check(m)
        wire = v.get("wire", m)
        row = {"status": v["status"], "wire": wire if wire != m else None, "logA": hit(wire, "A")["log"]}
        for field in ("group", "note"):
            if field in v:
                row[field] = v[field]
        out.append(row)
    return out


# A group whose f-string form a working tokenizer reads as one literal, and some 3.12 releases'
# tokenize module cannot read at all (3.12.13: SystemError, "Negative size passed to PyUnicode_New";
# 3.12.3, 3.11, 3.13 and 3.14 read it): where the tokenizer fails, the check cannot finish and the
# message is not checked, never "fails" for a message that a working tokenizer repairs (the
# mutation pass's F9 read the failure as "not one literal"). It takes a lambda's default and a
# dict display holding a newline. What this interpreter's tokenizer does with the form is reported
# with the verdict: it differs between patch releases of one minor version, so no pin can hold it.
TOKENIZER_ROW = "{(lambda q=1:q)()or{1:2" + chr(10) + "}!r}"


def run_tokenizer_row():
    import io
    import tokenize

    raised = set()
    for q in ("'", '"', "'''", '"""'):
        form = "f" + q + "{" + TOKENIZER_ROW[1:-1] + "}" + q
        try:
            list(tokenize.generate_tokens(io.StringIO(form).readline))
        except (tokenize.TokenError, SyntaxError):
            pass
        except Exception as e:  # noqa: BLE001  what the checker declines on
            raised.add(type(e).__name__)
    v = check(TOKENIZER_ROW)
    wire = v.get("wire", TOKENIZER_ROW)
    return {"tokenizerRaises": sorted(raised), "status": v["status"],
            "cause": v.get("cause") if v["status"] == "unchecked" else None,
            "wire": wire if wire != TOKENIZER_ROW else None, "logA": hit(wire, "A")["log"]}


RESOURCE = ["{y:=" + "-" * 3000 + "1}", "{" + "-" * 3500 + "1}"]


def run_resource():
    return [{"len": len(m), "verdict": check(m)} for m in RESOURCE]


def _ones(n):
    return "{" + ",".join(["1"] * n) + "}"


def run_bounds():
    worst = "\U0001F600" + "%9999s" * 6 + "%5536s"
    k = 8
    while len(worst + "%s" + _ones(k + 1)) <= 4096:
        worst += "%s"
        k += 1
    cases = {
        "review: an emoji, 511 x %9999s, 512 fields": "\U0001F600" + "%9999s" * 511 + _ones(512),
        "an emoji, widths adding up to 65,535, then %s to 4,096 characters": worst + _ones(k),
        "an emoji, 6 x %.9999f and %.5536f": "\U0001F600" + "%.9999f" * 6 + "%.5536f" + _ones(8),
        "%2147483647s {x}": "%2147483647s {x}",
        "%10000000s {1,2}": "%10000000s {1,2}",
    }
    out = {}
    for name, m in cases.items():
        tracemalloc.start()
        t0 = time.perf_counter()
        v = check(m)
        elapsed = time.perf_counter() - t0
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        out[name] = {"len": len(m), "status": v["status"], "wireChanged": v.get("wire", m) != m,
                     "peakBytes": peak, "ms": round(elapsed * 1000, 3)}
    return out


started = time.perf_counter()
result = {"python": sys.version.split()[0], "debugpy": str(debugpy.__version__),
          "properties": run_properties(), "corpus": run_corpus(), "table": run_table(), "resource": run_resource(),
          "bounds": run_bounds(), "extra": run_extra(), "tokenizer": run_tokenizer_row()}
result["generated"] = run_generated()
result["seconds"] = round(time.perf_counter() - started, 1)
json.dump(result, open(out_path, "w", encoding="utf-8"), ensure_ascii=True)
