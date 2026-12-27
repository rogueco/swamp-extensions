#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
targets=("$@")
if [[ $# == 0 ]]; then
  while read -r name; do targets+=("$name"); done < <(
    awk '/^INVARIANTS$/ { list=1; next } list && NF && $1 != "TypeOK" { print $1 }' "$DIR/Main.cfg"
  )
fi
[[ ${#targets[@]} -gt 0 ]] || { echo "No critical invariants" >&2; exit 1; }
for target in "${targets[@]}"; do
  found=0
  while read -r mutation expected; do
    [[ $target == "$expected" ]] || continue
    found=1
    code=0
    output="$(bash "$DIR/check.sh" --mutation "$mutation" 2>&1)" || code=$?
    if [[ $code != 12 ]] || ! grep -Fxq "Error: Invariant $expected is violated." <<<"$output"; then
      echo "MISSED $mutation -> $expected (TLC exit $code)" >&2
      tail -n 12 <<<"$output" >&2
      exit 1
    fi
    echo "CAUGHT $mutation -> $expected"
  done < "$DIR/mutations.txt"
  [[ $found == 1 ]] || { echo "No mutation for $target" >&2; exit 1; }
done
