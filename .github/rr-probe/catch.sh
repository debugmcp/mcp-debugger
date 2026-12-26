#!/usr/bin/env bash
# Report test outcomes without propagating Vitest's exit status to Actions.
set -u -o pipefail
mode=${1:-}
case "$mode" in
  baseline) limit=1; budget=180; scope=native ;;
  chaos) limit=40; budget=2400; scope=tree ;;
  plain) limit=10; budget=600; scope=tree ;;
  *) echo "Expected baseline, chaos or plain"; exit 2 ;;
esac

work=$(mktemp -d "${RUNNER_TEMP:?}/rr-$mode.XXXXXX") || exit 2
trace=$work/trace
log=$work/run.log
report=$work/results.json
flags=()
if [[ $mode == chaos ]]; then flags+=(--chaos); fi
debugger=${NETCOREDBG_PATH:-}
if [[ -n $debugger ]]; then
  test_file=tests/e2e/mcp-server-smoke-dotnet-attach.test.ts
  project=e2e
  # Bake paths into the wrapper so it also works through a filtered proxy env.
  {
    echo '#!/usr/bin/env bash'
    echo 'set -u'
    printf 'if [[ ${1:-} == --interpreter=vscode ]]; then\n'
    printf '  exec rr record %s -o %q %q "$@"\n' "${flags[*]}" "$trace" "$debugger"
    printf 'fi\nexec %q "$@"\n' "$debugger"
  } > "$work/netcoredbg" || exit 2
  chmod +x "$work/netcoredbg" || exit 2
else
  test_file=tests/core/unit/session/log-message-checkers.test.ts
  project=unit
fi
echo "$mode $test_file"
vitest=(npx vitest run "$test_file" --project "$project" --reporter=default --reporter=json --outputFile="$report")
# Avoid recording Actions environment variables and credentials.
clean=(env -i "HOME=$HOME" "PATH=$PATH" CI=true NO_COLOR=1 DOTNET_CLI_TELEMETRY_OPTOUT=1)
if [[ -n ${DOTNET_ROOT:-} ]]; then clean+=("DOTNET_ROOT=$DOTNET_ROOT"); fi

inspect_failure() {
  local pid bytes
  du -sb "$trace" || return
  timeout -k 5 30 rr ps "$trace" > "$work/ps" || echo "rr ps incomplete"
  cut -c1-160 "$work/ps"
  # Count event headers, not the register/data continuation lines.
  timeout -k 5 90 rr dump "$trace" |
    awk '/global_time:/ {n++} END {print "rr dump events=" n+0, "lines=" NR}' ||
    echo "rr dump incomplete"
  # Match the executable, not the Node bridge whose argv also contains its path.
  pid=$(awk '$1 ~ /^[0-9]+$/ && /netcoredbg[[:space:]]+--interpreter=vscode/ && !/bridge/ {print $1; exit}' "$work/ps")
  if [[ -z $pid ]]; then
    pid=$(awk '$1 ~ /^[0-9]+$/ && /netcoredbg([[:space:]]|$)/ && !/bridge|--version/ {print $1; exit}' "$work/ps")
  fi
  if [[ -n $pid ]]; then
    echo "Replay netcoredbg pid=$pid through exit"
    timeout -k 5 240 rr replay -p "$pid" "$trace" > "$work/gdb" 2>&1 <<'GDB'
set pagination off
set confirm off
set debuginfod enabled off
set breakpoint pending on
handle SIGPIPE nostop noprint pass
break _exit
continue
bt 16
info threads
quit
GDB
    echo "replay exit=$?"
    tail -80 "$work/gdb" | cut -c1-160
  else
    echo "No netcoredbg PID found"
  fi
  if ! timeout -k 5 120 rr pack "$trace"; then
    echo "Packing failed, skipping upload"
    return
  fi
  bytes=$(du -sb "$trace" | cut -f1) || return
  echo "$mode packed bytes=$bytes"
  if (( bytes < 500000000 )); then
    echo "trace=$trace" >> "${GITHUB_OUTPUT:?}"
  else
    echo "Skipping upload at or above 500 MB"
  fi
}

deadline=$((SECONDS + budget))
for ((run=1; run<=limit; run++)); do
  remaining=$((deadline - SECONDS))
  (( remaining > 5 )) || break
  seconds=$((remaining - 5))
  (( seconds <= 180 )) || seconds=180
  rm -f -- "$report" || exit 2
  cmd=("${clean[@]}")
  case "$scope" in
    tree) cmd+=("NETCOREDBG_PATH=$debugger" rr record "${flags[@]}" -o "$trace") ;;
    debugger) cmd+=("NETCOREDBG_PATH=$work/netcoredbg") ;;
    native) cmd+=("NETCOREDBG_PATH=$debugger") ;;
  esac
  start=$(date +%s%3N)
  timeout -k 5 "$seconds" "${cmd[@]}" "${vitest[@]}" > "$log" 2>&1
  rc=$?
  ms=$(( $(date +%s%3N) - start ))
  result=ERROR
  if [[ -s $report ]]; then
    if jq -e '.numFailedTests > 0' "$report" >/dev/null; then
      result=FAIL
    elif (( rc == 0 )) && jq -e '.success and .numPassedTests > 0 and .numPassedTests == .numTotalTests' "$report" >/dev/null; then
      result=PASS
    elif jq -e '.numPendingTests > 0' "$report" >/dev/null; then
      result=SKIP
    fi
  fi
  echo "$mode run=$run scope=$scope $result exit=$rc wall=${ms}ms"
  if [[ $result != PASS ]]; then
    tail -30 "$log" | cut -c1-160
    if [[ -s $report ]]; then
      jq -r '.testResults[].assertionResults[] | select(.status=="failed") | .failureMessages[]' "$report" |
        fold -w 150 | sed -n '1,40p'
    fi
  fi
  if [[ $mode == baseline ]]; then
    if [[ $result == PASS ]]; then
      echo "ready=yes" >> "${GITHUB_OUTPUT:?}" || exit 2
    else
      echo "No passing baseline, skipping recordings"
    fi
    exit 0
  fi

  if [[ $result == PASS && $scope != native && ! -d $trace ]]; then
    echo "Test passed without producing a trace"
    result=ERROR
  fi
  if [[ $result == FAIL && -d $trace ]]; then
    if [[ $project == e2e ]] && grep -q 'no stack frames within 3000ms' "$report"; then
      echo "Matches #1351 empty stack note"
    else
      echo "Other test failure"
    fi
    inspect_failure
    exit 0
  fi
  rm -rf -- "$trace" || exit 2
  if [[ $result != PASS ]] || (( ms > 60000 )); then
    if [[ $scope == tree && -n $debugger ]]; then
      echo "Tree incomplete, skipped or over 60s. Switching to netcoredbg only."
      scope=debugger
    elif [[ $result != PASS ]]; then
      echo "No usable failing recording. Stopping $mode."
      exit 0
    fi
  fi
done
echo "$mode finished after $((run - 1)) attempts without a recorded test failure"
exit 0
