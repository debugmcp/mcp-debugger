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


def hit_in_function(message, env, globals_extra=None, patch_repr=False):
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
        res, after = g["_r"](env, lambda fr: pydevd_hit(expr, fr))
    finally:
        builtins.repr = saved
    changed = {k: repr(after[k]) for k in names if after[k] is not env[k] and after[k] != env[k]}
    return {"log": res, **({"assigned": changed} if changed else {})}


def hit_scopes(message):
    expr = conv(message)

    def outer():
        free = "closure"

        def inner():
            local = free + "-local"  # noqa: F841
            return pydevd_hit(expr, sys._getframe())
        return inner()

    class C:
        local, free = "class-local", "class-free"
        res = pydevd_hit(expr, sys._getframe())
    return {"log": "function: %s | class: %s" % (outer(), C.res)}


def hit(message, env_name):
    if env_name == "scopes":
        return hit_scopes(message)
    if env_name in ("A", "B"):
        return hit_in_function(message, ENV_A if env_name == "A" else ENV_B)
    if env_name == "globalY":
        return hit_in_function(message, SPECIAL[env_name], globals_extra={"y": 99})
    return hit_in_function(message, SPECIAL[env_name], patch_repr=(env_name == "patchedBuiltinRepr"))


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


class _Matrix:
    def __getitem__(self, key):
        return "M[%r]" % (key,)


def _works_a(expr):
    x = "café"; total = 3.5; items = [10, 20, 30, 40]; d = {"a:b": "colon-key", "a": 1}  # noqa: E702,F841
    entry = "old"; a = 1; b = 2; w = 10; wd = {"a": 8}; prec = 2; n = 255  # noqa: E702,F841
    dt = datetime.datetime(2026, 11, 28, 13, 45, 7); match = re.match("(a)b", "ab"); case = "C"  # noqa: E702,F841
    k = "kk"; v = "vv"; pairs = [("p", 1)]; matrix = _Matrix(); fn = len; ready = True; i = 1  # noqa: E702,F841
    f = (lambda *aa: aa); obj = object; entrée = "é"; land = "L"; minor = 3; literal = 5  # noqa: E702,F841
    y = 0; c = 7; q = 9; p = 8; j = "jj"; matches = ["m"]; r = 7; s = "str"; lam = (lambda *aa: aa)  # noqa: E702,F841
    frame = sys._getframe()
    return eval(expr, frame.f_globals, frame.f_locals)  # what pydevd does at a hit


def _works_b(expr):
    x = None; total = "3.5"; items = []; d = {}; a = "1"; b = None; i = "three"; n = None  # noqa: E702,F841
    entry = None; w = "8"; y = "7"; r = None; s = 5; k = None; v = None; ch = 65; lam = None  # noqa: E702,F841
    frame = sys._getframe()
    return eval(expr, frame.f_globals, frame.f_locals)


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
            run(expr)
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
    sets = {"everyday": PLAUSIBLE, "percent-x-groups": percent_set(), "starred": STARRED, "table": table}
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
]


def run_extra():
    out = []
    for m in EXTRA:
        v = check(m)
        wire = v.get("wire", m)
        out.append({"status": v["status"], "wire": wire if wire != m else None, "logA": hit(wire, "A")["log"]})
    return out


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
          "corpus": run_corpus(), "table": run_table(), "resource": run_resource(), "bounds": run_bounds(),
          "extra": run_extra()}
result["generated"] = run_generated()
result["seconds"] = round(time.perf_counter() - started, 1)
json.dump(result, open(out_path, "w", encoding="utf-8"), ensure_ascii=True)
