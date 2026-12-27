#!/usr/bin/env bash
set -euo pipefail
base=$RUNNER_TEMP/rr-node
mkdir -p "$base"
export DEBUGINFOD_URLS=''

# Keep the first fatal diagnostic across all phases of this recording.
probe() {
  local phase=$1 limit=$2 left output
  shift 2
  left=$((REPLAY_DEADLINE - $(date +%s)))
  output=$work/$phase.log
  if (( left <= 0 )); then
    result='SKIP deadline'
    echo "$phase $result"
    return
  fi
  if (( limit > left )); then limit=$left; fi
  local rc=0
  if [[ $phase == traceinfo ]]; then
    # Even incomplete JSON can contain the recorded environment.
    timeout -k 3 "$limit" "$@" > "$work/info.json" 2> "$output" || rc=$?
  else
    timeout -k 3 "$limit" "$@" > "$output" 2>&1 || rc=$?
  fi
  echo "$what $mode $phase exit=$rc"
  result='PASS (0)'
  if (( rc != 0 )); then
    result="FAIL ($rc)"
    tail -30 "$output"
    if [[ -z $fatal ]]; then fatal=$(grep -m1 'FATAL' "$output" || true); fi
  elif [[ $phase == traceinfo ]]; then
    jq 'del(.environ, .environment, .env)' "$work/info.json" 2>/dev/null || echo 'Invalid traceinfo JSON'
  elif [[ $phase == proxy || ( $phase == record && $what != Vitest ) ]]; then
    cat "$output"
  fi
}

row() {
  printf '| %s | %s | %s | %s | %s | %s | %s |\n' \
    "$what" "$mode" "$record" "$original" "$packed" "$proxy" "${fatal//|/\\|}" > "$work/row"
}

compare_tree() {
  probe pack 60 rr pack "$trace"
  if [[ $result == PASS* ]]; then
    probe packed 90 rr replay -a "$trace"
    packed=$result
  else
    packed="pack $result"
  fi
  row
  probe ps 15 rr ps "$trace"
  if [[ $result != PASS* ]]; then proxy="ps $result"; return; fi
  local pid
  if ! pid=$(awk -F '\t' '
    $4 ~ /dist\/index\.js stdio( |$)/ {server[$1+0]=1}
    $4 ~ /\/(proxy-bootstrap|dap-proxy-entry)\.js( |$)/ {proxy[$1+0]=$2}
    END {
      for (p in proxy) if (proxy[p] in server) {print p; n++}
      if (n != 1) exit 1
    }' "$work/ps.log"); then
    proxy='FAIL no unique proxy under stdio server'
    return
  fi
  echo "Proxy PID $pid from rr ps"
  probe proxy 60 rr replay -p "$pid" "$trace" -- -batch -ex 'bt 5' -ex 'info threads'
  proxy="$pid $result"
  if [[ $result == PASS* ]] && ! grep -q '^#0' "$work/proxy.log"; then
    proxy="$pid FAIL no stack (0)"
  fi
}

record_once() {
  what=$1
  mode=$2
  work=$base/$what-$mode
  mkdir "$work"
  trace=$work/trace
  record='pending'
  original='-'
  packed='-'
  proxy='-'
  fatal=''
  row
  local flags=() command=()
  local clean=(env -i "HOME=$HOME" "PATH=$PATH" "XDG_STATE_HOME=$work/state" CI=true NO_COLOR=1 DOTNET_CLI_TELEMETRY_OPTOUT=1)
  if [[ $mode == chaos ]]; then flags+=(--chaos); fi
  case "$what" in
    node) command=(node -e 'console.log(1)') ;;
    npx) command=(npx --version) ;;
    Vitest)
      clean+=(NETCOREDBG_PATH=)
      command=(npx vitest run "$TEST_FILE" --project "$TEST_PROJECT" --reporter=default \
        --reporter=json --outputFile="$work/results.json" -t "$TEST_FILTER")
      ;;
  esac
  probe record 180 "${clean[@]}" rr record "${flags[@]}" -o "$trace" "${command[@]}"
  record=$result
  if [[ $what == Vitest ]] && ! jq -e '.success and .numPassedTests == 1 and .numFailedTests == 0' \
      "$work/results.json" >/dev/null 2>&1; then
    record="FAIL no passing test, rr $result"
    echo "$mode did not produce one passing test. No retry."
  fi
  row
  if [[ ! -d $trace ]]; then
    original='FAIL no trace'
    row
    return
  fi
  probe replay 90 rr replay -a "$trace"
  original=$result
  echo "$record" > "$work/record.status"
  echo "$original" > "$work/replay.status"
  row
  if [[ $what == node ]]; then probe traceinfo 20 rr traceinfo "$trace"; fi
  if [[ $what == Vitest ]]; then compare_tree; fi
  row
}

case $1 in
  small)
    record_once node plain
    plain=$original
    recorded=$record
    record_once node chaos
    record_once npx plain
    if [[ $plain == PASS* && $recorded == PASS* ]]; then
      echo 'tree=yes' >> "$GITHUB_OUTPUT"
    elif [[ $recorded == PASS* && $plain == FAIL* ]] && grep -q FATAL "$base/node-plain/replay.log"; then
      echo 'Stopping after item 2. rr 5.10.0 on this runner cannot replay plain Node. Resolve this before pursuing the proxy.' | tee "$base/stop"
    else
      echo "Stopping after item 2. Plain Node record $recorded, replay $plain. Replayability unconfirmed." | tee "$base/stop"
    fi
    ;;
  tree)
    record_once Vitest plain
    record_once Vitest chaos
    if grep -Eq 'FAIL|SKIP|pending' "$base"/*/row; then
      echo 'No artifact because the same-job checks did not all pass.'
      exit 0
    fi
    uname -r
    rr --help > "$base/help" 2>&1 || true
    if grep -qw cpufeatures "$base/help"; then
      probe cpufeatures 10 rr cpufeatures
      if [[ $result == PASS* ]]; then cat "$work/cpufeatures.log"; fi
    else
      echo 'rr cpufeatures unavailable'
    fi
    what=node
    mode=plain
    work=$base/node-plain
    trace=$work/trace
    record=$(cat "$work/record.status")
    original=$(cat "$work/replay.status")
    proxy='-'
    fatal=''
    probe pack 60 rr pack "$trace"
    packed="pack $result"
    if [[ $result == PASS* ]]; then
      tar -C "$work" -cf "$base/node.tar" trace
      echo "trace=$base/node.tar" >> "$GITHUB_OUTPUT"
      probe packed 45 rr replay -a "$trace"
      packed=$result
    fi
    row
    ;;
  summary)
    {
      echo '| What | Mode | Recording | In-job replay | After pack | Proxy -p | First FATAL |'
      echo '| --- | --- | --- | --- | --- | --- | --- |'
      for id in node-plain node-chaos npx-plain Vitest-plain Vitest-chaos; do
        if [[ -f $base/$id/row ]]; then cat "$base/$id/row"; fi
      done
      echo
      if [[ -f $base/stop ]]; then cat "$base/stop"; fi
    } | tee -a "$GITHUB_STEP_SUMMARY"
    if [[ ! -f $base/node.tar ]]; then exit 1; fi
    if grep -Eq 'FAIL|SKIP|pending' "$base"/*/row; then exit 1; fi
    ;;
  *) exit 2 ;;
esac
