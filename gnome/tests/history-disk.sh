#!/usr/bin/env bash
# Disk history end to end: vigild in disk mode writes minute records, a restarted vigild loads them,
# and `vigil history` reads them back. Isolated settings and history folder; ~3 minutes.
set -Eeuo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$HERE/../.."
T="$(mktemp -d)"; trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$T"' EXIT
export GSETTINGS_BACKEND=keyfile XDG_CONFIG_HOME="$T/config" VIGIL_HISTORY_DIR="$T/history"
export GSETTINGS_SCHEMA_DIR="$ROOT/gnome/vigil@kigathi-chege.github.io/schemas"
glib-compile-schemas "$GSETTINGS_SCHEMA_DIR"
SCHEMA=org.gnome.shell.extensions.vigil
gsettings set $SCHEMA history-mode disk
out="$(dbus-run-session -- bash -c '
  gjs -m "'"$ROOT"'/daemon/vigild.js" > "'"$T"'/vigild1.log" 2>&1 & d=$!
  sleep 130; kill $d; wait $d 2>/dev/null
  echo "files: $(ls "'"$T"'/history" | wc -l), records: $(cat "'"$T"'/history/"*.jsonl | wc -l)"
  gjs -m "'"$ROOT"'/daemon/vigild.js" > "'"$T"'/vigild2.log" 2>&1 & d=$!
  sleep 4
  "'"$ROOT"'/bin/vigil" history --since 10m | head -6
  "'"$ROOT"'/bin/vigil" history --since 10m --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(\"points after restart:\", len(d[\"points\"]), \"mode:\", d[\"mode\"])"
  kill $d; wait $d 2>/dev/null; true
' 2>/dev/null)" || true
echo "$out"
# Pass only if records were written, and a restarted vigild served them from disk.
grep -qE "records: [1-9]" <<<"$out" && grep -qE "points after restart: ([2-9]|[1-9][0-9]+) " <<<"$out" \
  && grep -q "mode: disk" <<<"$out"
