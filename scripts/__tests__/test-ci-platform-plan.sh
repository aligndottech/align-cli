#!/usr/bin/env bash
# Tests for scripts/ci-platform-plan.mjs, the planner that decides which macOS and Windows legs
# a CI run gets. Most cases are negative controls: a commit that must NOT skip the legs, because
# a wrong skip ships an untested platform and a wrong run only costs minutes.
#
# The fixture repo is built from the shapes of real release and plugin-pin commits on main.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SUT="$ROOT/scripts/ci-platform-plan.mjs"
[ -f "$SUT" ] || { echo "FATAL: $SUT is missing"; exit 1; }
command -v node >/dev/null || { echo "FATAL: node is not on PATH"; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export HOME="$WORK/home" XDG_CONFIG_HOME="$WORK/home/.config"
mkdir -p "$HOME"
export GIT_CONFIG_NOSYSTEM=1 GIT_COMMITTER_NAME=GitHub GIT_COMMITTER_EMAIL=noreply@github.com

BOT_EMAIL='290068963+align-release-bot[bot]@users.noreply.github.com'
BOT_LOGIN='align-release-bot[bot]'
pass=0
fail=0

ok() { pass=$((pass + 1)); echo "ok: $1"; }
bad() { fail=$((fail + 1)); echo "FAIL: $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/    /'; }

# --- the fixture repo ------------------------------------------------------------------------
R="$WORK/repo"
git init -q -b main "$R"
w() { mkdir -p "$(dirname "$R/$1")"; printf '%s\n' "$2" > "$R/$1"; }
write_version() { # <cli version> <pinned plugin version> [server packages version]
  local v="$1" pin="$2" sv="${3:-$1}"
  w package.json "{\"name\":\"@aligndottech/cli\",\"version\":\"$v\",\"dependencies\":{\"left-pad\":\"^1.0.0\"}}"
  w package-lock.json "{\"name\":\"@aligndottech/cli\",\"version\":\"$v\",\"packages\":{\"\":{\"name\":\"@aligndottech/cli\",\"version\":\"$v\"},\"node_modules/dep\":{\"version\":\"0.1.0\"}}}"
  w .release-please-manifest.json "{\".\":\"$v\"}"
  w server.json "{\"version\":\"$v\",\"packages\":[{\"identifier\":\"@aligndottech/cli\",\"version\":\"$sv\"}]}"
  w plugins/align/.claude-plugin/plugin.json "{\"name\":\"align-cli\",\"version\":\"$v\",\"mcpServers\":{\"align\":{\"command\":\"npx\",\"args\":[\"-y\",\"@aligndottech/cli@$pin\",\"mcp\"]}}}"
  w plugins/align/.codex-plugin/plugin.json "{\"name\":\"align-cli\",\"version\":\"$v\"}"
  w plugins/align-cli/.claude-plugin/plugin.json "{\"name\":\"align-cli\",\"version\":\"$v\"}"
  w plugins/align/hooks/hooks.json "{\"hooks\":{\"PreToolUse\":[{\"hooks\":[{\"type\":\"command\",\"command\":\"npx -y @aligndottech/cli@$pin check --advisory\"}]}]}}"
}
commit() { # <author email> <subject>
  git -C "$R" add -A
  GIT_AUTHOR_NAME=x GIT_AUTHOR_EMAIL="$1" git -C "$R" commit -qm "$2"
  git -C "$R" rev-parse HEAD
}
write_version 0.1.0 0.1.0
w CHANGELOG.md "# Changelog"
w src/index.ts "export const a = 1"
BASE="$(commit dev@example.com 'feat: base')"

# Runs the planner for a push of $2 on top of $1. Prints its output.
plan_push() { # <before> <sha> <pr author>
  EVENT=push BEFORE="$1" SHA="$2" PR_AUTHOR="$3" node "$SUT" "$R"
}
reset_to() { git -C "$R" reset -q --hard "$1"; }

LINUX_ONLY='smoke_exclude=[{"os":"macos-latest","node":"22"},{"os":"macos-latest","node":"24"},{"os":"windows-latest","node":"22"},{"os":"windows-latest","node":"24"}]'
NO_MAC='smoke_exclude=[{"os":"macos-latest","node":"22"},{"os":"macos-latest","node":"24"}]'

expect_skip() { # <label> <output>
  if grep -qxF 'xp_os=[]' <<<"$2" && grep -qxF "$LINUX_ONLY" <<<"$2"; then ok "$1"; else bad "$1" "$2"; fi
}
expect_windows() { # <label> <output> <substring the reason must carry, so the case fails for ITS reason>
  local why
  why="$(sed -n 's/^reason=//p' <<<"$2")"
  if grep -qxF 'xp_os=["windows-latest"]' <<<"$2" && grep -qxF "$NO_MAC" <<<"$2" && grep -qF -- "$3" <<<"$why"; then
    ok "$1 [$why]"
  else
    bad "$1 (want reason containing: $3)" "$2"
  fi
}

# --- positive controls: the real shapes skip -------------------------------------------------
reset_to "$BASE"
write_version 0.2.0 0.1.0; printf '## 0.2.0\n- a fix\n' >> "$R/CHANGELOG.md"
REL="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_skip "a release-please commit (every version file + CHANGELOG, plugin pin untouched) skips macOS and Windows" "$(plan_push "$BASE" "$REL" "$BOT_LOGIN")"

PINC_BASE="$REL"
write_version 0.2.0 0.2.0
PINC="$(commit "$BOT_EMAIL" 'chore(plugin): pin the Claude Code plugin to the promoted 0.2.0')"
expect_skip "a plugin-pin commit (only the pinned npx version moves) skips macOS and Windows" "$(plan_push "$PINC_BASE" "$PINC" "$BOT_LOGIN")"

# --- negative controls: every one of these must run the Windows legs ------------------------
reset_to "$BASE"
write_version 0.2.0 0.1.0; w src/index.ts "export const a = 2"
X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "a release-shaped commit that also changes source runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'src/index.ts is not a version file'

reset_to "$BASE"
write_version 0.2.0 0.1.0
X="$(commit dev@example.com 'chore(main): release cli 0.2.0')"
expect_windows "a version-only commit by a person, titled chore(main), runs the legs" "$(plan_push "$BASE" "$X" "dev")" 'is not the release bot'
expect_windows "a person's commit landed through the bot's pull request (author email checked on its own) runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'author dev@example.com is not the release bot'

expect_windows "the bot's author email with a person's pull request (a rebase merge keeps forged authors) runs the legs" "$(plan_push "$BASE" "$REL" "dev")" "pull request author 'dev'"
expect_windows "no pull request author (the API call failed) runs the legs" "$(plan_push "$BASE" "$REL" "")" "pull request author '' "

reset_to "$BASE"
write_version 0.2.0 0.1.0
sed -i.bak 's/"\^1.0.0"/"^2.0.0"/' "$R/package.json" && rm -f "$R/package.json.bak"
X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "a dependency change in package.json beside the version runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" '["dependencies","left-pad"]'

reset_to "$BASE"
write_version 0.2.0 0.1.0
sed -i.bak 's/"node_modules\/dep":{"version":"0.1.0"}/"node_modules\/dep":{"version":"0.2.0"}/' "$R/package-lock.json" && rm -f "$R/package-lock.json.bak"
grep -q '"node_modules/dep":{"version":"0.2.0"}' "$R/package-lock.json" || { echo "FATAL: the lockfile fixture did not apply"; exit 1; }
X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "a lockfile dependency moved by the same old -> new version string runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'node_modules/dep'

reset_to "$BASE"
write_version 0.2.0 0.1.0 0.3.0
X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "version fields that disagree (0.1.0 -> 0.2.0 and -> 0.3.0) run the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'version fields disagree'

reset_to "$BASE"
write_version 0.2.0 0.1.0
sed -i.bak 's/"name":"align-cli","version":"0.2.0","mcpServers"/"name":"evil","version":"0.2.0","mcpServers"/' "$R/plugins/align/.claude-plugin/plugin.json" && rm -f "$R/plugins/align/.claude-plugin/plugin.json.bak"
X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "a non-version field changed in a plugin manifest runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'changes ["name"]'

reset_to "$BASE"
write_version 0.1.0 0.2.0
sed -i.bak 's/check --advisory/check --advisory --and-more/' "$R/plugins/align/hooks/hooks.json" && rm -f "$R/plugins/align/hooks/hooks.json.bak"
X="$(commit "$BOT_EMAIL" 'chore(plugin): pin the Claude Code plugin to the promoted 0.2.0')"
expect_windows "a pin commit that also edits the hook command runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'hooks.json changes'

reset_to "$BASE"
write_version 0.2.0 0.1.0; w plugins/align/new.json '{}'
X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "an added file runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'is A, not modified'

reset_to "$BASE"
w src/index.ts "export const a = 3"; MID="$(commit dev@example.com 'feat: change')"
write_version 0.2.0 0.1.0; X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "a push carrying two commits (a code change under the release commit) runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'more than one commit'
expect_skip "control: the same release commit pushed on its own skips" "$(plan_push "$MID" "$X" "$BOT_LOGIN")"

reset_to "$BASE"
printf '## notes\n' >> "$R/CHANGELOG.md"
X="$(commit "$BOT_EMAIL" 'chore(main): release cli 0.2.0')"
expect_windows "a bot commit touching only CHANGELOG.md runs the legs" "$(plan_push "$BASE" "$X" "$BOT_LOGIN")" 'only CHANGELOG.md changed'

expect_windows "a zero before-sha (a new branch push) runs the legs" "$(plan_push 0000000000000000000000000000000000000000 "$REL" "$BOT_LOGIN")" 'no before sha'
expect_windows "a commit git cannot read runs the legs" "$(plan_push "$BASE" deadbeefdeadbeefdeadbeefdeadbeefdeadbeef "$BOT_LOGIN")" 'could not read the commit'

# --- the other events ------------------------------------------------------------------------
ev() { env "$@" node "$SUT" "$R"; }
FULL_XP='xp_os=["windows-latest","macos-latest"]'
expect_full() { if grep -qxF "$FULL_XP" <<<"$2" && grep -qxF 'smoke=true' <<<"$2" && grep -qxF 'smoke_exclude=[]' <<<"$2"; then ok "$1"; else bad "$1" "$2"; fi; }

expect_full "the nightly runs every leg" "$(ev EVENT=schedule)"
expect_full "the release gate runs every leg, whatever the caller's event" "$(ev EVENT=release RELEASE_GATE=true)"
expect_full "the release gate runs every leg on a manual E2E dispatch too" "$(ev EVENT=workflow_dispatch RELEASE_GATE=true INPUT_OS='["windows-latest"]')"
expect_full "a manual dispatch with full=true runs every leg" "$(ev EVENT=workflow_dispatch INPUT_FULL=true INPUT_OS='["windows-latest"]')"
expect_full "an event the planner does not know runs every leg" "$(ev EVENT=merge_group)"

out="$(ev EVENT=workflow_dispatch INPUT_OS='["windows-latest"]')"
if grep -qxF 'xp_os=["windows-latest"]' <<<"$out" && grep -qxF 'smoke=false' <<<"$out"; then ok "a default manual dispatch runs Windows cross-platform only"; else bad "default dispatch" "$out"; fi
out="$(ev EVENT=workflow_dispatch INPUT_OS='["windows-latest","macos-latest"]')"
if grep -qxF "$FULL_XP" <<<"$out" && grep -qxF 'smoke=false' <<<"$out"; then ok "a dispatch naming macOS runs cross-platform on both"; else bad "dispatch with macOS" "$out"; fi
if ev EVENT=workflow_dispatch INPUT_OS='["linux-9000"]' >/dev/null 2>&1; then bad "an unknown runner in inputs.os must exit non-zero (the workflow then runs every leg)"; else ok "an unknown runner in inputs.os exits non-zero, so the workflow falls back to every leg"; fi

out="$(ev EVENT=pull_request)"
if grep -qxF 'xp_os=[]' <<<"$out" && grep -qxF 'smoke_exclude=[{"os":"macos-latest","node":"22"},{"os":"macos-latest","node":"24"},{"os":"windows-latest","node":"22"}]' <<<"$out"; then ok "a pull request runs no cross-platform and Windows/24 install-smoke only"; else bad "pull request" "$out"; fi

echo "ci-platform-plan: $pass passed, $fail failed"
[ "$fail" -eq 0 ] && [ "$pass" -gt 0 ]
