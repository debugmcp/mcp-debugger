"""One arm64 runner, fresh traces for rates, unchanged traces for retries."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

BASE = Path(os.environ["RUNNER_TEMP"]) / "node-rates"
BASE.mkdir(exist_ok=True)
START = int(os.environ["REPLAY_START"])
ROUNDS = 12
GROUPS = {"default": [], "-n": ["-n"], "--chaos": ["--chaos"], "--chaos -n": ["--chaos", "-n"]}
CLEAN = dict(HOME=os.environ["HOME"], PATH=os.environ["PATH"], CI="true", NO_COLOR="1")
results = BASE / "results.json"
data = json.loads(results.read_text()) if results.exists() else {
    "rates": {}, "failures": [], "retries": [], "trees": {}
}


def save():
    results.write_text(json.dumps(data))


def run(label, args, limit=15, env=None):
    seconds = min(limit, int(850 - (time.time() - START)))
    if seconds < 1:
        return "deadline", "", ""
    proc = subprocess.run(["timeout", "-k", "2", str(seconds), *args], env=env,
                          capture_output=True, text=True, errors="replace")
    print(f"{label} exit={proc.returncode}", flush=True)
    if proc.returncode:
        print("\n".join(proc.stderr.splitlines()[-15:]), flush=True)
        fatal = next((s for s in proc.stderr.splitlines() if "FATAL" in s), "")
        assertion = re.search(r"^\s*-> Assertion.*", proc.stderr, re.M)
        data["failures"].append([label, proc.returncode, fatal,
                                 assertion[0].strip() if assertion else "no assertion"])
        save()
    else:
        fatal = ""
    event = re.search(r"\bat time (\d+)\b", fatal)
    return proc.returncode, event[1] if event else "", proc.stdout


def rates(name, flags, rr="rr", retry=False):
    counts = data["rates"][name] = {"passed": 0, "recorded": 0, "attempts": 0, "replayed": 0}
    for n in range(1, ROUNDS + 1):
        label = f"{name} round {n}"
        trace = BASE / f"{name}-{n}".replace(" ", "_")
        rc, _, _ = run(label + " record", [rr, "record", *flags, "-o", trace,
                                          "node", "-e", "console.log(1)"], env=CLEAN)
        if rc == "deadline":
            break
        counts["attempts"] += 1
        if rc == 0:
            counts["recorded"] += 1
            replay = [rr, "replay", "-a", trace]
            rc, first, _ = run(label + " replay 1", replay)
            if rc != "deadline":
                counts["replayed"] += 1
            if rc == 0:
                counts["passed"] += 1
            elif retry and rc != "deadline":
                row = [label, f"exit {rc}, event {first or 'unknown'}"]
                for i in (2, 3):
                    rc, event, _ = run(f"{label} replay {i}", replay)
                    if rc == 0:
                        row.append("PASS (0)")
                    elif not first or not event:
                        row.append(f"exit {rc}, event {event or 'unknown'}, cannot compare")
                    else:
                        match = "same" if first == event else "different"
                        row.append(f"exit {rc}, event {event} ({match})")
                data["retries"].append(row)
        save()
    print(f"{name} first replay passes {counts['passed']}/{ROUNDS}")


def release():
    for name, flags in GROUPS.items():
        rates(name, flags, retry=name == "default")
    eligible = any(data["rates"][key]["passed"] == ROUNDS for key in ("-n", "--chaos -n"))
    if eligible:
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print("tree=yes", file=output)
    else:
        data["tree_skip"] = "Neither -n group passed 12/12."
    save()


def proxy_pid(ps):
    servers, proxies = set(), {}
    for line in ps.splitlines():
        fields = line.split("\t", 3)
        if len(fields) != 4 or not fields[0][:1].isdigit():
            continue
        pid, parent, _, cmd = fields
        pid = pid.split()[0]
        if re.search(r"dist/index\.js stdio( |$)", cmd):
            servers.add(pid)
        if re.search(r"/(proxy-bootstrap|dap-proxy-entry)\.js( |$)", cmd):
            proxies[pid] = parent
    matches = [pid for pid, parent in proxies.items() if parent in servers]
    return matches[0] if len(matches) == 1 else None


def tree(mode, flags):
    work = BASE / mode
    work.mkdir()
    trace, report = work / "trace", work / "results.json"
    env = dict(CLEAN, XDG_STATE_HOME=str(work / "state"), DOTNET_CLI_TELEMETRY_OPTOUT="1",
               NETCOREDBG_PATH="")
    if "DOTNET_ROOT" in os.environ:
        env["DOTNET_ROOT"] = os.environ["DOTNET_ROOT"]
    args = ["rr", "record", *flags, "-n", "-o", trace, "npx", "vitest", "run",
            os.environ["TEST_FILE"], "--project", os.environ["TEST_PROJECT"],
            "--reporter=default", "--reporter=json", f"--outputFile={report}",
            "-t", os.environ["TEST_FILTER"]]
    label = f"Vitest {mode} -n"
    start = time.monotonic()
    rc, _, _ = run(label + " record", args, 180, env)
    wall = time.monotonic() - start
    try:
        test = json.loads(report.read_text())
    except (OSError, ValueError):
        test = {}
    passed = rc == 0 and test.get("success") and test.get("numPassedTests") == 1 and test.get("numFailedTests") == 0
    row = data["trees"][mode] = {
        "test": "PASS" if passed else "no passing test", "record": rc,
        "wall": f"{wall:.3f}s" if rc != "deadline" else "-",
        "reference": f"~75s, {wall / 75:.2f}x" if mode == "chaos" and passed else "-",
        "replays": [], "proxy": "not run"
    }
    save()
    if not trace.is_dir():
        return
    for i in (1, 2):
        code, _, _ = run(f"{label} replay {i}", ["rr", "replay", "-a", trace], 90)
        row["replays"].append(code)
        save()
    code, _, ps = run(label + " ps", ["rr", "ps", trace])
    pid = proxy_pid(ps) if code == 0 else None
    if pid:
        code, _, output = run(f"{label} proxy {pid}", ["rr", "replay", "-p", pid, trace,
                               "--", "-batch", "-ex", "bt 8", "-ex", "info threads"], 60)
        print(output)
        row["proxy"] = f"pid {pid} exit {code}"
        if code == 0 and not re.search(r"^#0", output, re.M):
            row["proxy"] += " missing stack"
    else:
        row["proxy"] = f"no unique proxy (ps exit {code})"
    save()


def upstream():
    elapsed = time.time() - START
    if elapsed >= 480:
        data["upstream"] = f"Skipped upstream build after {elapsed:.0f}s (eight-minute cutoff)."
    else:
        script = Path(__file__).with_name("build-upstream-rr.sh")
        rc, _, output = run("upstream build", ["bash", script, BASE], min(360, int(755 - elapsed)))
        rr = BASE / "build/bin/rr"
        if rc == 0:
            rc, _, output = run("upstream version", [rr, "--version"])
        if rc == 0:
            commit = (BASE / "commit").read_text().strip()
            print(commit, output)
            data["upstream"] = f"Upstream {commit}, {output.strip()}"
            rates("upstream default", [], rr, retry=True)
        else:
            print("\n".join(output.splitlines()[-15:]))
            data["upstream"] = f"Skipped upstream cases after build or version exit {rc}."
    save()


def table(headers, rows):
    lines = []
    for row in [headers, ["---"] * len(headers), *rows]:
        lines.append("| " + " | ".join(str(s).replace("|", r"\|") for s in row) + " |")
    return "\n".join(lines) + "\n"


def summary():
    groups = data["rates"]
    lines = [table(["Node recording", "Attempts", "Recorded", "Replayed", "First replay passes"],
                   [[name, c["attempts"], c["recorded"], c["replayed"], f"{c['passed']}/{ROUNDS}"]
                    for name, c in groups.items()])]
    if data["retries"]:
        lines.append(table(["Same trace", "Replay 1", "Replay 2", "Replay 3"], data["retries"]))
    if data["failures"]:
        lines.append(table(["Failure", "Exit", "First FATAL", "Assertion"], data["failures"]))
    trees = data["trees"]
    if trees:
        lines.append(table(["Vitest -n", "Test", "Record exit", "Wall", "Historical without -n",
                            "Replay exits", "GDB -p"],
                           [[mode, t["test"], t["record"], t["wall"], t["reference"],
                             str(t["replays"]), t["proxy"]] for mode, t in trees.items()]))
    for key in ("tree_skip", "upstream"):
        if key in data:
            lines.append(data[key])

    def aggregate(keys):
        counts = [groups.get(k, {}) for k in keys]
        total = sum(c.get("replayed", 0) for c in counts)
        wins = sum(c.get("passed", 0) for c in counts)
        return f"{wins}/{total} ({wins / total:.1%})" if total else "unmeasured"

    outcomes = []
    for mode in ("plain", "chaos"):
        t = trees.get(mode)
        if not t or t["test"] != "PASS" or len(t["replays"]) != 2 or "deadline" in t["replays"]:
            outcomes.append(f"{mode} unconfirmed")
        else:
            outcomes.append(f"{mode} {t['replays'].count(0)}/2")
    tree_result = ("the Vitest tree was skipped" if "tree_skip" in data else
                   "Vitest tree replay passes with -n were " + ", ".join(outcomes))
    lines.append(f"On rr 5.10.0 Node passed {aggregate(['-n', '--chaos -n'])} with -n and "
                 f"{aggregate(['default', '--chaos'])} without -n, and {tree_result}.")
    text = "\n\n".join(lines)
    print(text)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as output:
        print(text, file=output)


if __name__ == "__main__":
    if sys.argv[1] == "tree":
        tree("plain", [])
        tree("chaos", ["--chaos"])
    else:
        {"release": release, "upstream": upstream, "summary": summary}[sys.argv[1]]()
