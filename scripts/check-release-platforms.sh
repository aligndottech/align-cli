#!/usr/bin/env bash
# Refuses a release whose E2E run does not carry a green macOS and Windows run of its own.
#
# macOS and Windows no longer run on every push to main (nightly instead, see ci.yml's `plan`
# job), and a release-bot version commit skips them entirely. So the release commit itself gets
# them from e2e-release.yml, which calls ci.yml with release_gate: true, and promote-release.yml
# runs this against that E2E run's jobs before it moves anything.
#
# The run's own conclusion is not enough on its own: a job that was SKIPPED leaves the run green.
# So each required leg must be present exactly once and must have concluded `success`. A missing
# leg, a skipped leg, a duplicate, or an empty job list all fail.
#
# Usage: check-release-platforms.sh <jobs.tsv>    (or stdin)
#   one job per line: <name><TAB><conclusion>, as from
#   gh api repos/<o>/<r>/actions/runs/<id>/jobs --paginate --jq '.jobs[] | [.name, .conclusion] | @tsv'
set -uo pipefail

REQUIRED=(
  "cross-platform (macos-latest)"
  "cross-platform (windows-latest)"
  "install-smoke (macos-latest, 22)"
  "install-smoke (macos-latest, 24)"
  "install-smoke (windows-latest, 22)"
  "install-smoke (windows-latest, 24)"
)

jobs="$(cat "${1:-/dev/stdin}")" || { echo "FATAL: could not read the job list"; exit 1; }
if [ -z "$(printf '%s' "$jobs" | tr -d '[:space:]')" ]; then
  echo "FATAL: the E2E run has no jobs listed; cannot show macOS and Windows ran on this release"
  exit 1
fi

fail=0
for leg in "${REQUIRED[@]}"; do
  # A job from a called workflow is named "<caller job> / <job>", so match the name exactly or
  # as the part after the last " / ".
  matches="$(awk -F'\t' -v leg="$leg" '{ n = $1; sub(/^.* \/ /, "", n); if (n == leg) print $2 }' <<<"$jobs")"
  count="$(printf '%s' "$matches" | grep -c . || true)"
  if [ "$count" -eq 0 ]; then
    echo "MISSING: $leg did not run in the E2E run for this release"
    fail=1
  elif [ "$count" -gt 1 ]; then
    echo "AMBIGUOUS: $leg appears $count times"
    fail=1
  elif [ "$matches" != "success" ]; then
    echo "NOT GREEN: $leg concluded '$matches'"
    fail=1
  else
    echo "ok: $leg"
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "FATAL: this release has no green macOS and Windows run of its own. Re-run e2e-release.yml for"
  echo "       the tag. force=true on promote-release.yml overrides - break-glass only."
  exit 1
fi
echo "every macOS and Windows leg is green on this release"
