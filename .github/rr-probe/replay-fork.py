"""GDB 15 Python script for the arm64 JS attach recording."""
import json
import os
from pathlib import Path
import re

import gdb

state = Path(os.environ["PROBE_STATE"])
flag = os.environ["PROBE_FLAG"]
root = os.environ["ROOT_SESSION"]
report = (state / "report").open("w", buffering=1)
(state / "imported").touch()
names = ("write", "writev", "sendmsg", "read", "recvmsg", "readv")
hits = 0
missed = 0
mode = "libc"
stack = False
matches = []
sockets = {}
pending = {}
returns = {}
fragments = {}


def save(name, value):
    (state / str(name)).write_text(value + "\n")


def log(*args):
    print(*args, file=report)


def run(command):
    return gdb.execute(command, to_string=True)


def when():
    output = run("when")
    return int(re.search(r"(?:event\D*|^\s*)(\d+)", output, re.I | re.M)[1])


def reg(name):
    return int(gdb.selected_frame().read_register(name)) & ((1 << 64) - 1)


def memory(address, size):
    return bytes(gdb.selected_inferior().read_memory(address, size))


def word(address):
    return int.from_bytes(memory(address, 8), "little")


def vectors(name):
    address, count = reg("x1"), reg("x2")
    if name.endswith("msg"):
        address, count = word(address + 16), word(address + 24)
    elif not name.endswith("v"):
        return [(address, count)]
    return [(word(p), word(p + 8)) for p in range(address, address + 16 * min(count, 1024), 16)]


def payload(parts, size):
    data = bytearray()
    for address, length in parts:
        n = min(size - len(data), length)
        if n:
            data.extend(memory(address, n))
        if len(data) == size:
            break
    return bytes(data)


def messages(fd, direction, data):
    # IPC is newline JSON on stdio slot 3. DAP uses byte-counted frames.
    key = fd, direction
    data = fragments.pop(key, b"") + data
    while data:
        if fd == 3:
            body, sep, rest = data.partition(b"\n")
            if not sep:
                break
        else:
            start = data.find(b"Content-Length:")
            if start < 0:
                data = data[-14:] if b"Content-Length:".startswith(data[-14:]) else b""
                break
            data = data[start:]
            header, sep, rest = data.partition(b"\r\n\r\n")
            if not sep:
                break
            length = re.match(rb"Content-Length:\s*(\d+)", header)
            if not length:
                return
            size = int(length[1])
            if len(rest) < size:
                break
            body, rest = rest[:size], rest[size:]
        data = rest
        try:
            obj = json.loads(body)
        except (ValueError, UnicodeError):
            continue
        if isinstance(obj, dict):
            yield obj, body
    if 0 < len(data) <= 2**20:
        fragments[key] = data


def observe(name, fd, parts, size):
    global root, missed
    direction = "READ" if name in ("read", "recvmsg", "readv") else "WRITE"
    if size == 0 or size >= 1 << 63:
        return
    if size > 2**20:
        missed += 1
        return
    data = payload(parts, size)
    for obj, body in messages(fd, direction, data):
        kind, event = obj.get("type"), obj.get("event")
        if fd == 3:
            if direction == "READ" and obj.get("cmd") == "init":
                root = obj.get("sessionId") or root
            if direction != "WRITE" or kind != "dapEvent":
                continue
            session = obj.get("sessionId")
            role = ("root" if session == root else "fork") if root and session else "unknown"
        else:
            # This test has one root attach and one fork which hits child.js three times.
            if direction == "WRITE" and kind == "request" and obj.get("command") == "initialize":
                sockets[fd] = "fork" if sockets else "root"
            if direction != "READ" or kind != "event":
                continue
            if event == "stopped" and (obj.get("body") or {}).get("reason") == "breakpoint":
                sockets[fd] = "fork"
            role = sockets.get(fd, "unknown")
        if event not in ("terminated", "exited"):
            continue
        number = when()
        label = f"{direction} {role} {event} fd={fd} @{number}"
        # Keep only this frame, even when one syscall carries several messages.
        sample = json.dumps(body.decode("utf-8", "replace"))[:300]
        log(name, label, sample)
        matches.append((label, number, reg("pc"), reg("sp"), gdb.selected_thread().ptid,
                        parts, size, data, sample))
        save("progress", f"{mode} hits={hits}, last {label}")


def reverse():
    index = next((i for i, m in enumerate(matches) if m[0].startswith("WRITE root terminated ")), None)
    if not index:
        save(5, "FAIL no root terminated write with an earlier match")
        return
    # Return from exit to the first root write, then reverse-continue once more.
    # Re-read memory at both stops. A PC alone can recur in libuv's I/O loop.
    for bp in gdb.breakpoints():
        bp.enabled = False
    for target in (matches[index], matches[index - 1]):
        label, number, pc, sp, thread, parts, size, data, sample = target
        save("progress", f"reverse to {label}, hits={hits}")
        bp = gdb.Breakpoint(f"*{pc:#x}", internal=True)
        while True:
            run("reverse-continue")
            current = when()
            if current < number:
                raise RuntimeError("passed target")
            if (current == number and reg("pc") == pc and reg("sp") == sp
                    and gdb.selected_thread().ptid == thread and payload(parts, size) == data):
                log("reverse-continue", label, sample)
                break
        bp.delete()
    save(5, matches[index][0] + " back to " + matches[index - 1][0])


def forward():
    global hits, mode, stack, missed
    for command in ("set pagination off", "set debuginfod enabled off", "set print frame-arguments none",
                    "set breakpoint pending on", "handle SIGPIPE SIGUSR1 SIGUSR2 nostop noprint pass"):
        run(command)
    # Wait until the dynamic loader has mapped libc, including on -f before exec.
    start = gdb.Breakpoint("__libc_start_main", internal=True)
    while not start.hit_count:
        run("continue")
    start.delete()
    save("reached", flag)
    save("progress", f"{flag} proxy startup, setting catchpoints")
    save("reason", f"{flag} reached libc but forward replay failed")
    log(flag, "reached proxy startup")
    # rr reports a synthetic SIGKILL before the last task exits. Keep the
    # inferior alive there for info threads and reverse execution.
    run("handle SIGKILL stop print pass")
    entries = {}
    for name in names:
        try:
            pc = int(gdb.parse_and_eval("(void *)&" + name))
            entries[pc] = name
            gdb.Breakpoint(f"*{pc:#x}", internal=True)
        except gdb.error:
            log("no libc symbol", name)
    # Some remote stubs silently ignore QCatchSyscalls. Keep libc entry/return
    # breakpoints until we see a real syscall stop or a complete wrapper call.
    catch = None
    try:
        run("catch syscall " + " ".join(names))
        catch = gdb.breakpoints()[-1]
    except gdb.error:
        log("syscall catchpoint unavailable")
    while True:
        try:
            stop = run("continue")
        except gdb.error:
            if not catch or mode == "syscall":
                raise
            catch.delete()
            catch = None
            continue
        if "SIGKILL" in stop:
            break
        pc, tid = reg("pc"), gdb.selected_thread().ptid
        syscall = re.search(r"(call to|returned from) syscall ['\"]?(\w+)", stop)
        if syscall:
            if mode != "syscall":
                mode = "syscall"
                for bp in gdb.breakpoints():
                    if bp.number != catch.number:
                        bp.enabled = False
                pending.clear()
            entering, name = syscall[1] == "call to", syscall[2]
        elif mode == "libc" and pc in entries:
            entering, name = True, entries[pc]
            lr = reg("x30")
            if lr not in returns:
                returns[lr] = gdb.Breakpoint(f"*{lr:#x}", internal=True)
        elif mode == "libc" and pc in returns and tid in pending and pending[tid][0] == pc:
            entering = False
            if catch:
                catch.delete()
                catch = None
                log("no remote syscall stops, using libc entry and return")
        else:
            continue
        hits += 1
        if hits == 1 or hits % 100 == 0:
            save("progress", f"{flag} {mode} hits={hits}, matches={len(matches)}, when={when()}")
        if entering:
            if not stack and name in ("write", "sendmsg"):
                log(mode, name, "bt 15 (native frames only, JavaScript JIT frames may appear as ??)")
                log(run("bt 15"))
                stack = True
            pending[tid] = (lr if mode == "libc" else None, name, reg("x0"), vectors(name))
        elif tid in pending:
            _, name, fd, parts = pending.pop(tid)
            try:
                observe(name, fd, parts, reg("x0"))
            except gdb.MemoryError:
                missed += 1
    number = when()
    threads = run("info threads")
    log("exit stop when", number, threads)
    log(mode, "total entry/return hits", hits, "skipped buffers", missed)
    status = "" if stack else "FAIL no write stack, "
    if not (state / "3").exists() or ((state / "3").read_text().startswith("FAIL") and stack):
        save(3, f"{status}{flag} {mode} exit stop @{number}, {len(gdb.selected_inferior().threads())} threads")
    order = [m[0] for m in matches]
    missing = [f"{op} {role} terminated" for op in ("READ", "WRITE") for role in ("root", "fork")
               if not any(item.startswith(f"{op} {role} terminated ") for item in order)]
    status = "FAIL missing " + ", ".join(missing) + ", " if missing else ""
    save(4, f"{status}{hits} hits, {missed} skipped, " + " → ".join(order))
    save("reason", "reverse replay failed")
    reverse()


try:
    forward()
except Exception as error:
    # Exception text from GDB can include arbitrary inferior data.
    trace = error.__traceback__
    while trace.tb_next:
        trace = trace.tb_next
    reason = f"{type(error).__name__} at line {trace.tb_lineno}, hits={hits}, matches={len(matches)}"
    log("probe stopped", reason)
    save("reason", reason)
    raise
