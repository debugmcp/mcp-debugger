#!/usr/bin/env bash
set -euo pipefail
state=$RUNNER_TEMP/fork-results
mkdir -p "$state"

if [[ $1 == summary ]]; then
  labels=('Trace' 'Processes' 'Forward' 'End order' 'Reverse')
  reason='setup or download failed'
  if [[ -s $state/reason ]]; then reason=$(cat "$state/reason"); fi
  failed=0
  {
    echo '| Item | Measurement |'
    echo '| --- | --- |'
    for i in {1..5}; do
      value="FAIL $reason"
      if [[ -s $state/$i ]]; then value=$(cat "$state/$i"); fi
      if [[ $value == FAIL* ]]; then failed=1; fi
      echo "| $i ${labels[i-1]} | $value |"
    done
  } > "$state/table"
  tee -a "$GITHUB_STEP_SUMMARY" < "$state/table"
  exit "$failed"
fi

shard=$1
if [[ $# == 1 ]]; then
  remaining=$((REPLAY_DEADLINE - $(date +%s)))
  rc=124
  if (( remaining > 0 )); then
    rc=0
    timeout -k 3 "$remaining" bash "$0" "$shard" replay || rc=$?
    if (( rc == 0 )); then exit 0; fi
  fi
  if (( rc == 124 || rc == 137 )); then
    if [[ -s $state/active ]]; then
      echo "Outer timeout killed the active command"
      cat "$state/active"
      tail -80 "$state/debugger"
    fi
    if [[ -s $state/report ]]; then cat "$state/report"; fi
    echo "10 minute deadline at $(cat "$state/progress" 2>/dev/null || echo download)" | tee "$state/reason"
  fi
  exit 1
fi

work=$(mktemp -d "$RUNNER_TEMP/fork.XXXXXX")
cpu_retry() {
  if grep -Ei 'cpu (mismatch|model|type|does not|is not)|incompatible.*(cpu|machine|processor)|microarch|unsupported cpu|pmu error|hardware performance counter' "$1"; then
    echo "FAIL CPU mismatch or counter error on shard $shard" | tee "$state/1" "$state/reason"
    if [[ $shard != 8 ]]; then echo 'retry=yes' >> "$GITHUB_OUTPUT"; fi
    exit 0
  fi
}

echo "shard $shard extraction" > "$state/progress"
echo "shard $shard extraction or metadata failed" > "$state/reason"
tar -xf "$RUNNER_TEMP/shard$shard/failure.tar" -C "$work"
trace=$work/trace
# traceinfo itself replays through exec and includes the entire recorded environ.
printf 'argv: rr traceinfo %q\n' "$trace"
if ! rr traceinfo "$trace" > "$work/raw" 2> "$work/errors"; then
  tail -80 "$work/errors"
  cpu_retry "$work/errors"
  exit 1
fi
jq 'del(.environ, .environment, .env)' "$work/raw" | tee "$work/info"
cpu=$(jq -r '"\(.uname.machine // "unknown") binding \(.bindToCpu // "unknown"), \(.cpuidRecords | length) CPUID records"' "$work/info")
echo "shard $shard, $(rr --version | head -1), $cpu" > "$state/1"
echo 'rr ps or process selection failed' > "$state/reason"
printf 'argv: rr ps %q\n' "$trace"
rr ps "$trace" | tee "$work/ps"
# The bootstrap loads the proxy bundle or dap-proxy-entry in-process.
awk -F '\t' '
  $4 ~ /dist\/index\.js stdio( |$)/ {server[$1+0]=1}
  $4 ~ /\/(proxy-bootstrap|dap-proxy-entry)\.js( |$)/ {
    proxy[$1+0]=$2; cmd[$1+0]=$4
  }
  END {
    for (p in proxy) if (proxy[p] in server) {
      print p, proxy[p], cmd[p]; n++
    }
    if (n != 1) exit 1
  }' "$work/ps" > "$work/pair"
read -r pid parent command < "$work/pair"
echo "proxy $pid (proxy-bootstrap or dap-proxy-entry), parent $parent (dist/index.js stdio)" | tee "$state/2"
root=$(sed -nE 's/.*--mcp-session-id=([^ ]+).*/\1/p' <<< "$command")
export PROBE_STATE="$state" ROOT_SESSION="$root" DEBUGINFOD_URLS='' LC_ALL=C.UTF-8

# One transcript per invocation. Use a shared path so the outer watchdog
# can still report the command and its output if this shell is interrupted.
out=$state/debugger
debug() {
  local phase=$1 limit=$2 display=$3 left
  shift 3
  left=$((REPLAY_DEADLINE - $(date +%s) - 6))
  if (( left <= 0 )); then
    echo "Deadline before $phase" | tee "$state/reason"
    exit 1
  fi
  if (( limit > left )); then limit=$left; fi
  echo "$phase (limit=$limit seconds, remaining=$left)" | tee "$state/progress"
  : > "$out"
  {
    printf 'argv:'
    printf ' %q' "$@"
    printf '\n'
  } | tee "$state/active"
  rc=0
  if [[ $display == stderr ]]; then
    timeout -k 2 "$limit" "$@" > /dev/null 2> "$out" || rc=$?
  else
    timeout -k 2 "$limit" "$@" > "$out" 2>&1 || rc=$?
  fi
  echo "$phase exit=$rc"
  if (( rc == 124 || rc == 137 )); then echo "$phase timeout or forced kill (limit=$limit seconds)"; fi
  if [[ $display == full ]]; then
    cat "$out"
  elif (( rc != 0 )); then
    tail -80 "$out"
  elif [[ $display == stderr ]]; then
    tail -20 "$out"
  fi
  : > "$state/active"
  if (( rc != 0 )); then cpu_retry "$out"; fi
}

node=/opt/hostedtoolcache/node/22.24.0/arm64/bin/node
if [[ -x $node ]]; then
  echo "Node 22.24.0 present at $node"
else
  echo "Node 22.24.0 absent at $node"
fi
# Match rr pack's mmap_*_node by basename. Never execute anything in the bundle.
mapfile -t copies < <(find "$trace" -type f \( -name '*_node' -o -name node \) -size +10M)
echo "Packed Node executable candidates: ${#copies[@]}"
symbols=()
if (( ${#copies[@]} == 1 )); then
  echo "Packed Node: ${copies[0]}"
  if [[ ! -x $node ]]; then symbols=(-ex "file ${copies[0]}"); fi
fi

# -q suppresses replayed stdio, including the recorded programs' stderr.
debug 'a whole tree' 240 stderr rr replay -a -q "$trace"
whole=$rc
for flag in -p -f; do
  debug "minimal $flag $pid" 35 full rr replay -q "$flag" "$pid" "$trace" -- \
    -batch -ex 'info inferiors' -ex 'bt 5'
  if [[ $flag == -p ]]; then at_exec=$rc; else at_fork=$rc; fi
done
echo "Whole replay exit=$whole, -p at exec exit=$at_exec, -f at fork exit=$at_fork"
echo 'Using the PID from rr ps. No guessed -g event.'
debug 'Launch debugger with (server wait timeout expected)' 10 full \
  rr replay -q -s 23456 -p "$pid" "$trace"
if ! grep -qi 'launch debugger with' "$out"; then echo "No debugger launch line before exit=$rc"; fi

# Keep item 3 independent of Python imports and the potentially slow I/O scan.
flags=(-p -f)
if (( at_exec != 0 && at_fork == 0 )); then flags=(-f -p); fi
for flag in "${flags[@]}"; do
  file=()
  # At fork the process still has the parent's executable until exec.
  if [[ $flag == -p ]]; then file=("${symbols[@]}"); fi
  debug "forward $flag $pid" 60 full rr replay -q "$flag" "$pid" "$trace" -- \
    -batch -ex 'set confirm off' "${file[@]}" -ex 'set print frame-arguments none' \
    -ex 'set breakpoint pending on' -ex 'handle SIGPIPE SIGUSR1 SIGUSR2 nostop noprint pass' \
    -ex 'handle SIGKILL stop print pass' -ex 'break write' -ex continue -ex 'bt 15' \
    -ex 'delete breakpoints' -ex continue -ex when -ex 'info threads'
  if (( rc == 0 )) && grep -q 'SIGKILL' "$out" && grep -q '^#0' "$out"; then
    event=$(sed -nE 's/.*[Ee]vent[^0-9]*([0-9]+).*/\1/p' "$out" | tail -1)
    if [[ -n $event ]]; then
      echo "$flag $pid exit stop @$event, native bt 15 and info threads above" > "$state/3"
      break
    fi
  fi
  echo "FAIL $flag forward exit=$rc, missing exit event or write stack" > "$state/3"
done

left=$((REPLAY_DEADLINE - $(date +%s)))
if (( left < 120 )); then
  echo "FAIL scan skipped, only $left seconds left after probes and forward replay" | tee "$state/4" "$state/5"
  exit 0
fi

if grep -q '^FAIL' "$state/3"; then
  flag=${flags[0]}
  file=()
  if [[ $flag == -p ]]; then file=("${symbols[@]}"); fi
fi
export PROBE_FLAG="$flag"
echo "rr/GDB startup failed on $flag before Python" > "$state/reason"
debug "Python scan $flag $pid" "$left" scan rr replay -q "$flag" "$pid" "$trace" -- \
  -batch -ex 'set confirm off' "${file[@]}" -ex 'echo Starting GDB Python\n' \
  -ex 'set python print-stack full' \
  -ex "source $PWD/.github/rr-probe/replay-fork.py"
if [[ -s $state/report ]]; then cat "$state/report"; fi
if [[ -f $state/imported ]]; then
  echo 'GDB Python imports and initialization succeeded'
elif grep -q 'Starting GDB Python' "$out"; then
  echo "GDB Python import or initialization failed on $flag" | tee "$state/reason"
else
  cat "$state/reason"
fi
if [[ ! -f $state/5 && $rc == 0 ]]; then tail -80 "$out"; fi
if (( rc == 124 || rc == 137 )); then
  echo "Scan timeout at $(cat "$state/progress")" | tee "$state/reason"
fi
