"""Random Python expressions written as one logpoint group, "{" + expr + "}" (issues #1334, #1349).

The generator of #1346's fuzz sets, unchanged but for the filter, which asks the installed
debugpy's own conversion instead of a copy of it, and the running interpreter's compile(): the
filtered sets differ between interpreters (the f-string grammar changed in 3.12, and 3.11's
compile() raises SystemError on some of these). emulate.py builds the sets with it:

  generate(20000, 1)            messages debugpy's conversion compiles
  generate(40000, 2)            the same, another seed
  generate(60000, 3, all=True)  unfiltered: compiling or not

The expressions use a fixed set of names, numbers and strings, string prefixes, f-strings with
conversions, specs and "=", lambdas, comprehensions, walruses, slices, calls, comments: the
shapes where a model of Python's tokenizer goes wrong.
"""
import random

NAMES = ["x", "total", "items", "d", "a", "b", "k", "v", "match", "case", "type", "n", "r", "s", "lam", "f"]
NUMS = ["1", "1.5", "1.", "0x1f", "1e3", "1_000", "2j", "0"]
STR_CHARS = ["a", ":", "!", "r", "{", "}", "'", '"', "#", "\\\\", " ", "=", "%", ".2f", "!r", ":>10", "lambda", "\\n"]
PREFIXES = ["", "", "", "r", "b", "rb", "u", "R", "Br"]
FPREFIXES = ["f", "rf", "F", "fR"]
SPEC_PARTS = ["", ">10", ".2f", "^9", "=^9", "'<4", '"<4', "#x", ",", "%H:%M", "!<3", "{w}", ">{w}", ".{p}f"]


def rstr(rng, depth):
    q = rng.choice(["'", '"', "'''", '"""'])
    if rng.random() < 0.3 and depth < 3:
        return fstr(rng, depth, q)
    pre = rng.choice(PREFIXES)
    body = []
    for _ in range(rng.randint(0, 4)):
        c = rng.choice(STR_CHARS)
        if c in ("'", '"') and len(q) == 1 and c == q:
            c = "\\" + c
        if pre.lower().startswith("b") or pre.lower() == "rb" or "b" in pre.lower():
            if any(ord(ch) > 127 for ch in c):
                c = "a"
        body.append(c)
    s = "".join(body)
    if len(q) == 3 and s.endswith(q[0]):
        s += "a"
    if s.endswith("\\") and not s.endswith("\\\\"):
        s += "\\"
    return pre + q + s + q


def fstr(rng, depth, q):
    pre = rng.choice(FPREFIXES)
    parts = []
    for _ in range(rng.randint(1, 3)):
        kind = rng.random()
        if kind < 0.3:
            parts.append(rng.choice(["a", ":", "!r", " ", "{{", "}}", "x=", "%"]))
        else:
            inner = expr(rng, depth + 1)
            field = inner
            if rng.random() < 0.2:
                field += "="
            if rng.random() < 0.3:
                field += "!" + rng.choice("rsa")
            if rng.random() < 0.4:
                field += ":" + rng.choice(SPEC_PARTS)
            # f-string fields must not start with '{' immediately (would read as '{{')
            parts.append("{ " + field + "}" if field.startswith("{") else "{" + field + "}")
    return pre + q + "".join(parts) + q


def atom(rng, depth):
    r = rng.random()
    if r < 0.4:
        return rng.choice(NAMES)
    if r < 0.55:
        return rng.choice(NUMS)
    return rstr(rng, depth)


def expr(rng, depth=0):
    if depth > 4 or rng.random() < 0.25:
        return atom(rng, depth)
    e = lambda: expr(rng, depth + 1)  # noqa: E731
    forms = [
        lambda: f"{e()} {rng.choice(['+', '-', '*', '!=', '==', '<', 'and', 'or', 'in', 'is not', 'not in', '%'])} {e()}",
        lambda: f"not {e()}",
        lambda: f"-{e()}",
        lambda: f"{e()} if {e()} else {e()}",
        lambda: f"lambda: {e()}",
        lambda: f"lambda {rng.choice(['q', 'q=' + e(), '*q', 'q, /', '*, q=' + e(), 'q, **kw'])}: {e()}",
        lambda: f"({e()})",
        lambda: f"[{e()}, {e()}]",
        lambda: "{" + f"{e()}: {e()}" + "}",
        lambda: "{" + f"{e()}, {e()}" + "}",
        lambda: "{" + f"kk: vv for kk, vv in {e()}" + "}",
        lambda: f"[vv for vv in {e()} if {e()}]",
        lambda: f"{e()}[{e()}]",
        lambda: f"{e()}[{rng.choice(['', e()])}:{rng.choice(['', e()])}{rng.choice(['', ':' + e()])}]",
        lambda: f"{e()}({e()}, kw={e()})",
        lambda: f"{e()}.attr",
        lambda: f"(nn := {e()})",
        lambda: f"[nn := {e()}, nn]",
        lambda: f"[*{e()}]",
        lambda: "{" + f"**{e()}" + "}",
        lambda: f"f(vv for vv in {e()})",
        lambda: f"{e()}(key=lambda vv: {e()})",
        lambda: f"({e()}, {e()})",
        lambda: f"{e()} # c:!r\n",
        lambda: f"(lambda {rng.choice(['q', 'q=' + e()])}: {e()})({e()})",
        lambda: f"{e()} if {e()} else lambda: {e()}",
        lambda: f"nn := {e()}",
    ]
    return rng.choice(forms)()


def generate(count, seed, conv, all=False):
    """`count` distinct messages from `seed`; unless `all`, only those debugpy's conversion compiles."""
    rng = random.Random(seed)
    found, tries, seen = [], 0, set()
    while len(found) < count and tries < count * 200:
        tries += 1
        msg = "{" + expr(rng).strip() + "}"
        if msg in seen:
            continue
        seen.add(msg)
        if all:
            found.append(msg)
            continue
        converted = conv(msg)
        if converted.startswith("'Unbalanced") or converted.startswith('"Unbalanced'):
            continue
        try:
            compile(converted, "<string>", "eval")
        except Exception:  # noqa: BLE001  SyntaxError, ValueError; on 3.11 also a SystemError from compile itself
            continue
        found.append(msg)
    return found


# Groups of every kind the check treats differently, and %-texts, for messages of two and three
# groups (the second review of stage 1: the sets above are one group each, and a rewrite's
# validation is about how groups and the template line up). Kinds: runs as is, fails alone and
# has an f-string form, holds two elements, starred, assigns, a display, a comment, a nested
# f-string, its own %.
MIXED_GROUPS = ["{x}", "{x!r}", "{total:.2f}", "{1, 2}", "{n, x}", "{*items}", "{x=}", "{y:=7}",
                "{(y := 7)}", "{d['a:b']}", "{ {a, b} }", "{f'{x}'}", "{x # c\n}", "{lambda v: v}",
                "{[i * 2 for i in items]}", "{'%s' % x}"]
MIXED_TEXTS = ["", " ", "%d ", "%s ", "%% ", "100% ", "%r ", "%5d ", "%(k)s ", "%*s "]


def mixed():
    """Every ordered pair of distinct groups after each text and between them, and every ordered
    triple of the first ten after the first four texts: 7,680 messages."""
    out = []
    for t in MIXED_TEXTS:
        for g1 in MIXED_GROUPS:
            for g2 in MIXED_GROUPS:
                if g1 != g2:
                    out += [t + g1 + " " + g2, g1 + " " + t + g2]
    head = MIXED_GROUPS[:10]
    for t in MIXED_TEXTS[:4]:
        for g1 in head:
            for g2 in head:
                for g3 in head:
                    if len({g1, g2, g3}) == 3:
                        out.append(t + g1 + g2 + g3)
    return out
