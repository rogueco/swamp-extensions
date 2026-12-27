#!/bin/sh
set -eu
umask 077
if python3 -B "$(dirname "$0")/improve.py" due; then
  exec swamp workflow run @rogueco/factory-improve --input mode=scheduled --json --no-telemetry
else
  code=$?
  if [ "$code" != 3 ]; then exit "$code"; fi
fi
