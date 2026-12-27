#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d "${RUNNER_TEMP:?}/replay.XXXXXX")
export CODELLDB_PATH="$PWD/packages/codelldb-common/vendor/codelldb/linux-arm64/adapter/codelldb"
ls -l "$CODELLDB_PATH"
gcc -g -O0 -pthread "$PWD/.github/rr-probe/race.c" -o "$work/race"
ulimit -c 0
for attempt in {1..200}; do
  rc=0
  timeout -k 2 28 rr record --chaos -o "$work/trace" "$work/race" > "$work/record.log" 2>&1 || rc=$?
  if (( rc != 0 )); then
    cat "$work/record.log"
    if (( rc == 134 )) && grep -q 'LOST UPDATE:' "$work/record.log"; then
      echo "PASS record attempt=$attempt trace=$work/trace"
      exec node .github/rr-probe/replay-dap.mjs "$work/race" "$work/trace"
    fi
    echo "FAIL record attempt=$attempt exit=$rc"
    exit 1
  fi
  rm -rf -- "$work/trace"
done
echo "FAIL no lost update in 200 recordings"
exit 1
