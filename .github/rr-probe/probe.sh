#!/usr/bin/env bash
# Second step of the rr probe (#1539): catch a race under chaos mode, replay it backwards, and try managed runtimes.
set -u
cd "$(dirname "$0")"
gcc -g -O0 -pthread race.c -o race

runs_to_fail() { # $1 = extra rr flags; prints how many recordings until the first failure (cap 200)
  local n=0
  while [ $n -lt 200 ]; do
    n=$((n + 1))
    rm -rf "$HOME/.local/share/rr/race-"* 2>/dev/null
    if ! rr record $1 ./race >/dev/null 2>race.err; then echo "$n"; return 0; fi
  done
  echo "none-in-200"
}

echo "== plain runs (no rr) failing out of 200: $(c=0; for i in $(seq 1 200); do ./race 2>/dev/null || c=$((c+1)); done; echo $c)"
echo "== rr record, runs to first failure: $(runs_to_fail "")"
echo "== rr record --chaos, runs to first failure: $(runs_to_fail "--chaos")"
cat race.err || true
ls "$HOME/.local/share/rr/" || true

echo "== replay with gdb: stop at abort, watch the counter, reverse-continue to the last two writes"
cat > replay.gdb <<'GDB'
set pagination off
set confirm off
continue
bt 4
watch -l counter
reverse-continue
bt 2
info threads
reverse-continue
bt 2
info threads
p counter
quit
GDB
timeout 300 rr replay "$(ls -d "$HOME"/.local/share/rr/race-* | head -1)" < replay.gdb 2>&1 | grep -v -E "^(GNU gdb|Copyright|License|This is free|There is NO|Type |For bug|<https|Find the GDB|    <http|For help|This GDB)" | tail -70 || echo "replay exit=$?"

echo "== the same replay twice gives the same event count (determinism)"
rr dump "$HOME/.local/share/rr/latest-trace" 2>/dev/null | wc -l
rr dump "$HOME/.local/share/rr/latest-trace" 2>/dev/null | md5sum

echo "== Node.js under rr"
node --version
cat > race.js <<'JS'
let order = [];
setTimeout(() => order.push('a'), 1);
setImmediate(() => order.push('b'));
require('fs').readFile(__filename, () => { order.push('c'); });
setTimeout(() => { console.log(order.join('')); }, 20);
JS
( time node race.js ) 2>&1 | tail -12
( time rr record node race.js ) 2>&1 | tail -12; echo "rr node exit=$?"
( time rr record --chaos node race.js ) 2>&1 | tail -6; echo "rr chaos node exit=$?"
cat > node.gdb <<'GDB'
set pagination off
break uv_fs_read
continue
bt 6
reverse-finish
bt 3
quit
GDB
timeout 120 rr replay "$(ls -d "$HOME"/.local/share/rr/node-* | head -1)" < node.gdb 2>&1 | tail -25 || echo "node replay exit=$?"

echo "== Python under rr"
python3 --version
( time rr record python3 -c "import threading;x=[0]
def w():
    for _ in range(100000): x[0]+=1
t=[threading.Thread(target=w) for _ in range(4)]
[i.start() for i in t];[i.join() for i in t];print(x[0])" ) 2>&1 | tail -6; echo "rr python exit=$?"

echo "== rr replay as a gdb server, lldb connects"
(rr replay -s 50505 -k "$(ls -d "$HOME"/.local/share/rr/race-* | head -1)" > rr-server.log 2>&1 &)
sleep 3
command -v lldb || sudo apt-get install -y -qq lldb >/dev/null 2>&1 || true
timeout 60 lldb -b -o "gdb-remote 127.0.0.1:50505" -o "bt 3" -o "process status" 2>&1 | tail -15 || echo "lldb exit=$?"
pkill -f "rr replay -s 50505" || true
echo "== done"
