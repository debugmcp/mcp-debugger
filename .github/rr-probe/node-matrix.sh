#!/usr/bin/env bash
# Run serially on one host. Each case gets a new trace and separate stderr.
set -euo pipefail
base=$RUNNER_TEMP/node-matrix
mkdir -p "$base"
rows=$base/rows
rr=rr
version=5.10.0
clean=(env -i "HOME=$HOME" "PATH=$PATH" CI=true NO_COLOR=1)
record_flags=()

remaining() {
  echo $((REPLAY_DEADLINE - $(date +%s)))
}

# Do not report a timeout or a rejected recording as replay divergence.
run_phase() {
  local phase=$1 seconds
  shift
  seconds=$(remaining)
  if (( seconds <= 0 )); then
    code='SKIP deadline'
    return
  fi
  if (( seconds > 20 )); then seconds=20; fi
  code=0
  timeout -k 2 "$seconds" "$@" > "$dir/$phase.out" 2> "$dir/$phase.err" || code=$?
  echo "$phase exit=$code"
  if [[ $code != 0 ]]; then
    tail -15 "$dir/$phase.err"
    if [[ $phase == record && $label == *cpuid* ]]; then
      # An option refusal can precede a long usage message.
      head -5 "$dir/$phase.err"
      head -5 "$dir/$phase.out"
    fi
  fi
}

measure() {
  local kind=$1 label=$2 dir code recorded replayed='-' fatal assertion
  shift 2
  dir=$(mktemp -d "$base/case.XXXXXX")
  echo "== rr $version $label"
  run_phase record "${clean[@]}" "$rr" record "${record_flags[@]}" -o "$dir/trace" "$@"
  recorded=$code
  # race.c deliberately aborts on a lost update. Its trace can still replay.
  if [[ $recorded == 0 || ( $label == race && $recorded == 134 && -d $dir/trace ) ]]; then
    run_phase replay "$rr" replay -a "$dir/trace"
    replayed=$code
  fi

  # Extract the first pair from complete stderr, independent of the tail above.
  fatal=$(awk '/FATAL/ {print; exit}' "$dir"/*.err 2>/dev/null || true)
  assertion=$(awk '/FATAL/ {if (seen++) exit} seen && /^[[:space:]]*-> Assertion/ {print; exit}' \
    "$dir"/*.err 2>/dev/null || true)
  printf '| %s | %s | %s | %s | %s | %s |\n' "$version" "$label" "$recorded" "$replayed" \
    "${fatal//|/\\|}" "${assertion//|/\\|}" >> "$rows"
  if [[ $kind == node && $recorded == 0 && $replayed =~ ^[0-9]+$ ]]; then
    echo "$version $label" >> "$base/attempted"
    if [[ $replayed == 0 ]]; then echo "$version $label" >> "$base/passed"; fi
  fi
}

node_case() {
  local label=${*:-default}
  if (( ${#record_flags[@]} )); then label="rr ${record_flags[*]} / Node $label"; fi
  if [[ ${clean[-1]} == UV_THREADPOOL_SIZE=* ]]; then label=${clean[-1]}; fi
  measure node "$label" node "$@" -e 'console.log(1)'
}

release() {
  measure control /bin/true /bin/true
  measure control 'python3 print(1)' python3 -c 'print(1)'
  if gcc -g -O0 -pthread .github/rr-probe/race.c -o "$base/race"; then
    measure control race "$base/race"
  else
    echo '| 5.10.0 | race | SKIP gcc failed | - | | |' >> "$rows"
  fi

  node_case
  node_case --jitless
  node_case --single-threaded
  node_case --jitless --single-threaded
  node_case --no-opt --no-sparkplug --no-maglev
  node_case --v8-pool-size=0
  clean+=(UV_THREADPOOL_SIZE=1)
  node_case
  unset 'clean[-1]'
  node_case --jitless --single-threaded --v8-pool-size=0

  record_flags=(-n)
  node_case
  node_case --jitless
  # rr requires an ECX mask. Acceptance on arm64 does not imply an effect.
  record_flags=(--disable-cpuid-features 1)
  node_case
}

build() {
  sudo apt-get install -y -qq capnproto libcapnp-dev zlib1g-dev libzstd-dev cmake \
    ninja-build g++ pkg-config python3-pexpect
  git clone --depth 1 https://github.com/rr-debugger/rr "$base/src"
  git -C "$base/src" rev-parse HEAD | tee "$base/commit"
  cmake -S "$base/src" -B "$base/build" -G Ninja -Ddisable32bit=ON -DBUILD_TESTS=OFF \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_FLAGS_RELEASE='-O1 -DNDEBUG'
  cmake --build "$base/build" --parallel "$(nproc)"
}

upstream() {
  local budget rc=0
  # Include package installation and cloning in the six minutes. Keep time for
  # both record/replay pairs even if the build takes the full allowance.
  budget=$(( $(remaining) - 90 ))
  if (( budget < 30 )); then
    echo 'SKIP upstream rr build, insufficient time left' | tee "$base/skip"
    return
  fi
  if (( budget > 360 )); then budget=360; fi
  echo "Upstream rr build budget $budget seconds"
  timeout -k 3 "$budget" bash "$0" build > "$base/build.log" 2>&1 || rc=$?
  if [[ -s $base/commit ]]; then echo "Upstream commit $(cat "$base/commit")"; fi
  if (( rc != 0 )); then
    tail -20 "$base/build.log"
    echo "SKIP upstream rr, build did not finish successfully (exit=$rc, limit=$budget seconds)" | tee "$base/skip"
    return
  fi
  rr=$base/build/bin/rr
  if ! "$rr" --version; then
    echo 'SKIP upstream rr, built binary could not report its version' | tee "$base/skip"
    return
  fi
  version="upstream $(cut -c1-12 "$base/commit")"
  node_case
  node_case --jitless
}

summary() {
  {
    echo '| rr | Case | Record exit | Replay exit | First FATAL | Assertion |'
    echo '| --- | --- | --- | --- | --- | --- |'
    if [[ -s $rows ]]; then cat "$rows"; fi
    echo
    if [[ -s $base/skip ]]; then cat "$base/skip"; echo; fi
    if [[ -s $base/passed ]]; then
      printf 'Node replay succeeded with %s.\n' "$(paste -sd ',' "$base/passed" | sed 's/,/, /g')"
    elif [[ -s $base/attempted ]]; then
      echo 'No tested Node variant replayed successfully.'
    else
      echo 'No Node replay completed, so the result is inconclusive.'
    fi
  } | tee -a "$GITHUB_STEP_SUMMARY"
}

case $1 in
  release) release ;;
  upstream) upstream ;;
  build) build ;;
  summary) summary ;;
  *) exit 2 ;;
esac
