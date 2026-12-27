#!/usr/bin/env bash
set -euo pipefail

if [[ ! ${FACTORY_FORMAL_REMAINING_MS:-} =~ ^[1-9][0-9]*$ ]]; then
  echo "Use skills/formal-model/budget.py with the delivery ID and allowance to run TLC." >&2
  exit 2
fi

DIR="$(cd "$(dirname "$0")" && pwd)"
TLA_JAR="${TLA2TOOLS_JAR:-}"
if [[ -z "$TLA_JAR" ]]; then
  for candidate in \
    "$HOME/.local/share/tla2tools/tla2tools.jar" \
    "$HOME/Library/Caches/factory-kit/tlc/v1.7.4/tla2tools.jar"; do
    if [[ -f "$candidate" ]]; then
      TLA_JAR="$candidate"
      break
    fi
  done
fi

if [[ -z "$TLA_JAR" || ! -f "$TLA_JAR" ]]; then
  echo "TLA+ check blocked: set TLA2TOOLS_JAR or install tla2tools.jar" >&2
  exit 1
fi

: "${TMPDIR:?budget.py must supply the temporary directory}"
TMP_DIR="$(mktemp -d "$TMPDIR/tlc.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

model="$DIR/DeliveryLifecycle.tla"
config="$DIR/Main.cfg"
if [[ $# -gt 0 ]]; then
  if [[ $# != 2 || $1 != --mutation ]]; then
    echo "Usage: check.sh [--mutation NAME]" >&2
    exit 2
  fi
  invariant="$(awk -v id="$2" '$1 == id { print $2 }' "$DIR/mutations.txt")"
  if [[ ! $2 =~ ^[A-Za-z][A-Za-z0-9_]*$ || ! $invariant =~ ^[A-Za-z][A-Za-z0-9_]*$ ]]; then
    echo "Unknown or ambiguous mutation" >&2
    exit 2
  fi
  # Keep all bounds. Check the named property alone so TypeOK cannot mask it.
  awk -v fault="$2" -v target="$invariant" '
    /Mutation = "none"/ { sub(/"none"/, "\"" fault "\"") }
    /^INVARIANTS$/ { print "INVARIANT " target; exit }
    { print }
  ' "$config" > "$TMP_DIR/Mutation.cfg"
  config="$TMP_DIR/Mutation.cfg"
  cp "$model" "$TMP_DIR/DeliveryLifecycle.tla"
  model="$TMP_DIR/DeliveryLifecycle.tla"
fi

java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC \
  -metadir "$TMP_DIR/states" \
  -config "$config" \
  "$model"
