#!/usr/bin/env bash
# Tests for scripts/check-release-platforms.sh, the gate promote-release.yml runs before it moves
# a release to latest. The first case is the positive control (a real E2E job list passes); the
# rest are the ways a release could otherwise ship without its own macOS and Windows run.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SUT="$ROOT/scripts/check-release-platforms.sh"
[ -f "$SUT" ] || { echo "FATAL: $SUT is missing"; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0
fail=0

# Job names as the jobs API reports them for e2e-release.yml calling ci.yml from `platforms`.
green() {
  printf '%s\t%s\n' \
    "platforms / plan" success \
    "platforms / test" skipped \
    "platforms / cross-platform (windows-latest)" success \
    "platforms / cross-platform (macos-latest)" success \
    "platforms / install-smoke (ubuntu-latest, 22)" success \
    "platforms / install-smoke (ubuntu-latest, 24)" success \
    "platforms / install-smoke (windows-latest, 22)" success \
    "platforms / install-smoke (windows-latest, 24)" success \
    "platforms / install-smoke (macos-latest, 22)" success \
    "platforms / install-smoke (macos-latest, 24)" success \
    "binary-e2e (ubuntu-latest)" success \
    "binary-e2e (macos-latest)" success \
    "npm-e2e" success
}

check() { # <label> <file> <want exit> <want text>
  local out rc
  out="$(bash "$SUT" "$2" 2>&1)"; rc=$?
  if [ "$rc" -eq "$3" ] && grep -qF -- "$4" <<<"$out"; then
    pass=$((pass + 1)); echo "ok: $1"
  else
    fail=$((fail + 1)); echo "FAIL: $1 (exit $rc, want $3; want text: $4)"; printf '%s\n' "$out" | sed 's/^/    /'
  fi
}

green > "$WORK/green.tsv"
check "every leg green passes" "$WORK/green.tsv" 0 "every macOS and Windows leg is green"

green | grep -v "cross-platform (macos-latest)" > "$WORK/t"
check "no macOS cross-platform job fails" "$WORK/t" 1 "MISSING: cross-platform (macos-latest)"

green | sed 's/\(cross-platform (windows-latest)\)\tsuccess/\1\tskipped/' > "$WORK/t"
check "a SKIPPED Windows leg fails (a skipped job leaves the run green)" "$WORK/t" 1 "NOT GREEN: cross-platform (windows-latest) concluded 'skipped'"

green | sed 's/\(install-smoke (macos-latest, 24)\)\tsuccess/\1\tfailure/' > "$WORK/t"
check "a failed macOS install-smoke leg fails" "$WORK/t" 1 "NOT GREEN: install-smoke (macos-latest, 24) concluded 'failure'"

green | grep -v "install-smoke (macos-latest" | grep -v "install-smoke (windows-latest" > "$WORK/t"
check "a run with no macOS or Windows install-smoke fails" "$WORK/t" 1 "MISSING: install-smoke (windows-latest, 22)"

printf '%s\t%s\n' "binary-e2e (macos-latest)" success "npm-e2e" success > "$WORK/t"
check "an E2E run from before the platforms job existed fails" "$WORK/t" 1 "MISSING: cross-platform (macos-latest)"

: > "$WORK/t"
check "an empty job list fails" "$WORK/t" 1 "has no jobs listed"

{ green; printf '%s\t%s\n' "other / cross-platform (macos-latest)" failure; } > "$WORK/t"
check "a duplicate leg fails rather than picking one" "$WORK/t" 1 "AMBIGUOUS: cross-platform (macos-latest)"

green | sed 's/^platforms \/ //' > "$WORK/t"
check "names without a caller prefix match too" "$WORK/t" 0 "every macOS and Windows leg is green"

green | sed 's/cross-platform (macos-latest)/cross-platform (macos-latest-xl)/' > "$WORK/t"
check "a near-miss name does not count as the macOS leg" "$WORK/t" 1 "MISSING: cross-platform (macos-latest)"

echo "check-release-platforms: $pass passed, $fail failed"
[ "$fail" -eq 0 ] && [ "$pass" -gt 0 ]
