#!/usr/bin/env bash
# Every test, from one command. Fast ones always; --slow adds the headless GNOME Shell runs (local and
# with vigild) and the disk-history run, which take a few minutes and need gnome-shell installed.
#   gnome/tests/run-all.sh [--slow]
set -Eeuo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
failed=0
run() {
  local name="$1"; shift
  if out="$("$@" 2>&1)"; then
    echo "ok    $name: $(tail -1 <<<"$out")"
  else
    echo "FAIL  $name"; sed 's/^/      /' <<<"$out" | tail -20; failed=1
  fi
}
for t in groups containers status redact detect store ai actions; do
  run "$t" timeout 120 gjs -m "$HERE/$t.test.js"
done
run signals timeout 30 gjs -m "$HERE/signals.test.js"
run verse env XDG_CACHE_HOME="$(mktemp -d)" timeout 60 gjs -m "$HERE/verse.test.js"
if [[ "${1:-}" == --slow ]]; then
  check_shell() {
    local out; out="$(mktemp -d)"
    "$HERE/headless.sh" "$out" > "$out/stdout" 2>&1 || true
    python3 - "$out" <<'PY'
import json, sys
d = json.load(open(f"{sys.argv[1]}/result.json"))
assert d["state"] == 1 and not d["error"], d
assert d["apps"] and d.get("appsExpanded"), "apps view empty"
assert d["alerts"] >= 1, "alert not shown"
assert d["afterEnable"].startswith("1 err="), d["afterEnable"]
print(f"{d['source']} source, {len(d['apps'])} rows, alerts ok, re-enable ok")
PY
  }
  run "headless shell (local)" check_shell
  run "headless shell (vigild)" env WF_WITH_DAEMON=1 bash -c "$(declare -f check_shell); HERE='$HERE' check_shell"
  run "disk history" "$HERE/history-disk.sh"
fi
exit $failed
