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
    if [[ -s $state/report ]]; then cat "$state/report"; fi
    echo "10 minute deadline at $(cat "$state/progress" 2>/dev/null || echo download)" | tee "$state/reason"
  fi
  exit 1
fi

work=$(mktemp -d "$RUNNER_TEMP/fork.XXXXXX")
cpu_retry() {
  # Keep the original diagnostic lines, never echo the raw GDB transcript.
  if grep -Ei 'cpu|microarch|pmu|hardware performance counter|incompatible.*(machine|processor)' "$1"; then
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
if ! rr traceinfo "$trace" > "$work/raw" 2> "$work/errors"; then
  cpu_retry "$work/errors"
  exit 1
fi
jq 'del(.environ, .environment, .env)' "$work/raw" | tee "$work/info"
cpu=$(jq -r '"\(.uname.machine // "unknown") binding \(.bindToCpu // "unknown"), \(.cpuidRecords | length) CPUID records"' "$work/info")
echo "shard $shard, $(rr --version | head -1), $cpu" > "$state/1"
echo 'rr ps or process selection failed' > "$state/reason"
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
export PROBE_STATE="$state" ROOT_SESSION="$root" DEBUGINFOD_URLS=''
for flag in -p -f; do
  echo "$flag $pid startup" | tee "$state/progress"
  echo "rr $flag failed to reach proxy" > "$state/reason"
  export PROBE_FLAG="$flag"
  rc=0
  rr replay -q "$flag" "$pid" "$trace" -- -batch -ex 'set confirm off' \
    -ex "source $PWD/.github/rr-probe/replay-fork.py" > "$work/gdb" 2>&1 || rc=$?
  # Keep GDB's automatic displays private. The script emits only selected observations.
  if [[ -s $state/report ]]; then cat "$state/report"; fi
  if [[ -f $state/reached ]]; then
    echo "GDB exit=$rc"
    exit 0
  fi
  cpu_retry "$work/gdb"
  echo "rr $flag did not reach the proxy (exit=$rc)"
done
exit 1
