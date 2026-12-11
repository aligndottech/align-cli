#!/usr/bin/env node
// Decides which macOS and Windows legs a CI run gets. ci.yml's `plan` job runs this and passes
// its output to `cross-platform` and `install-smoke`, so the decision lives in one place and can
// be run by hand against real history (scripts/__tests__/test-ci-platform-plan.sh).
//
// Why the legs are split this way: macOS bills 10x Linux and Windows 2x, and the macOS legs were
// the largest cost line in this repo's CI. So:
//
//   pull_request       no cross-platform; install-smoke without macOS and without Windows/22
//   push to main       Windows cross-platform and Windows install-smoke; no macOS
//   push, bot release  no macOS or Windows at all, when the commit is a release-bot commit whose
//                      diff changes nothing but version strings (see versionOnlyBotCommit)
//   schedule           everything (the nightly macOS run)
//   release gate       everything, on the release commit (e2e-release.yml calls ci.yml)
//   workflow_dispatch  cross-platform on inputs.os (default Windows only); `full` = everything
//   anything else      everything, because an event this script does not know must not skip
//
// Every doubt resolves toward RUNNING the legs: a failed git read, a missing PR author, an
// unknown file in the diff. The worst a wrong "run" costs is minutes; a wrong "skip" ships an
// untested platform.
//
// Usage (env in, `key=value` lines out, the GITHUB_OUTPUT format):
//   EVENT=push SHA=<sha> BEFORE=<sha> PR_AUTHOR=<login> node scripts/ci-platform-plan.mjs [repo]
// Other inputs: INPUT_OS (JSON list), INPUT_FULL ('true'), RELEASE_GATE ('true').
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const BOT_EMAIL = '290068963+align-release-bot[bot]@users.noreply.github.com'
export const BOT_LOGIN = 'align-release-bot[bot]'

const MAC = 'macos-latest'
const WIN = 'windows-latest'
const ALL_OS = [WIN, MAC]
const smokeLeg = (os, node) => ({ os, node })
const NO_MAC_SMOKE = [smokeLeg(MAC, '22'), smokeLeg(MAC, '24')]
const NO_WIN_SMOKE = [smokeLeg(WIN, '22'), smokeLeg(WIN, '24')]

// The files release-please and the plugin-pin job write, and the JSON paths in each that hold
// the release version (release-please-config.json's extra-files, plus package.json and its
// lockfile). CHANGELOG.md is prose that nothing executes or tests read; every other file must
// differ ONLY at these paths, or in the plugin's pinned `@aligndottech/cli@X.Y.Z` command.
const VERSION_PATHS = {
  '.release-please-manifest.json': [['.']],
  'package.json': [['version']],
  'package-lock.json': [['version'], ['packages', '', 'version']],
  'server.json': [['version'], ['packages', 0, 'version']],
  'plugins/align/.claude-plugin/plugin.json': [['version']],
  'plugins/align/.codex-plugin/plugin.json': [['version']],
  'plugins/align-cli/.claude-plugin/plugin.json': [['version']],
  'plugins/align/hooks/hooks.json': [],
}
const VERSION_FILES = new Set(['CHANGELOG.md', ...Object.keys(VERSION_PATHS)])
// Where the plugin-pin job rewrites the npx command (promote-release.yml, plugin-pin).
const PIN_FILES = new Set(['plugins/align/.claude-plugin/plugin.json', 'plugins/align/hooks/hooks.json'])
const SEMVER = /^\d+\.\d+\.\d+$/
const PIN = /@aligndottech\/cli@\d+\.\d+\.\d+/g
const PIN_ONE = /@aligndottech\/cli@\d+\.\d+\.\d+/ // no g: .test() on a g regex keeps state

const ZERO_SHA = /^0+$/

function makeGit(repo) {
  return (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

// Returns { skip: true } only when every condition holds; otherwise { skip: false, why }.
export function versionOnlyBotCommit({ git, sha, before, prAuthor }) {
  const no = (why) => ({ skip: false, why })
  if (!sha || !before || ZERO_SHA.test(before)) return no('not a single-commit push (no before sha)')
  const parents = git('rev-list', '--parents', '-n', '1', sha).trim().split(/\s+/).slice(1)
  if (parents.length !== 1) return no(`commit has ${parents.length} parents`)
  const parent = parents[0]
  if (git('rev-parse', before).trim() !== parent) return no('push carries more than one commit')

  const email = git('log', '-1', '--format=%ae', sha).trim()
  if (email !== BOT_EMAIL) return no(`author ${email} is not the release bot`)
  if (prAuthor !== BOT_LOGIN) return no(`pull request author '${prAuthor || ''}' is not the release bot`)

  const rows = git('diff', '--no-renames', '--name-status', parent, sha).trim().split('\n').filter(Boolean)
  if (rows.length === 0) return no('empty diff')
  const files = []
  for (const row of rows) {
    const [status, path] = row.split('\t')
    if (status !== 'M') return no(`${path} is ${status}, not modified`)
    if (!VERSION_FILES.has(path)) return no(`${path} is not a version file`)
    files.push(path)
  }

  const show = (rev, path) => git('show', `${rev}:${path}`)
  const pairs = new Set() // every "old -> new" a version field moved by
  for (const path of files) {
    if (path === 'CHANGELOG.md') continue
    let a
    let b
    try {
      a = JSON.parse(show(parent, path))
      b = JSON.parse(show(sha, path))
    } catch {
      return no(`${path} does not parse as JSON`)
    }
    const allowed = VERSION_PATHS[path].map((p) => JSON.stringify(p))
    const changes = []
    if (!leafDiff(a, b, [], changes)) return no(`${path} changes its structure`)
    for (const c of changes) {
      const where = JSON.stringify(c.path)
      if (allowed.includes(where) && SEMVER.test(String(c.a)) && SEMVER.test(String(c.b))) {
        pairs.add(`${c.a} -> ${c.b}`)
      } else if (PIN_FILES.has(path) && pinOnly(c.a, c.b)) {
        // the plugin's pinned npx command moved; nothing else in the string did
      } else {
        return no(`${path} changes ${where}, which is not a version field`)
      }
    }
    if (changes.length === 0) return no(`${path} is in the diff but no value changed`)
  }
  if (!files.some((f) => f !== 'CHANGELOG.md')) return no('only CHANGELOG.md changed, which is not a release or a pin')
  if (pairs.size > 1) return no(`version fields disagree: ${[...pairs].join(', ')}`)
  const [pair] = pairs
  if (pair && pair.split(' -> ')[0] === pair.split(' -> ')[1]) return no('version did not change')
  return { skip: true, why: `release-bot commit changing only versions (${pair ?? 'plugin pin'}) in ${files.length} file(s)` }
}

// Collects leaf differences between two parsed JSON values. Returns false when the SHAPE
// differs (a key added or removed, an array length or a type changed): only values may move.
function leafDiff(a, b, path, out) {
  if (Array.isArray(a) !== Array.isArray(b) || typeof a !== typeof b || (a === null) !== (b === null)) return false
  if (a !== null && typeof a === 'object') {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (Array.isArray(a) ? a.length !== b.length : ka.length !== kb.length || !ka.every((k) => Object.hasOwn(b, k))) return false
    return ka.every((k) => leafDiff(a[k], b[k], [...path, Array.isArray(a) ? Number(k) : k], out))
  }
  if (a !== b) out.push({ path, a, b })
  return true
}

function pinOnly(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const strip = (s) => s.replace(PIN, '@aligndottech/cli@<pin>')
  return PIN_ONE.test(a) && PIN_ONE.test(b) && strip(a) === strip(b)
}

function parseOsInput(raw) {
  if (!raw) return [WIN]
  const list = JSON.parse(raw)
  if (!Array.isArray(list) || list.length === 0 || !list.every((o) => ALL_OS.includes(o))) {
    throw new Error(`inputs.os must be a non-empty JSON list drawn from ${JSON.stringify(ALL_OS)}, got ${raw}`)
  }
  return list
}

export function plan(env, git) {
  const full = (reason) => ({ xp_os: ALL_OS, smoke: true, smoke_exclude: [], reason })
  if (env.RELEASE_GATE === 'true') return full('release gate: every leg, on the release commit')
  switch (env.EVENT) {
    case 'schedule':
      return full('nightly: every leg')
    case 'workflow_dispatch':
      if (env.INPUT_FULL === 'true') return full('manual dispatch, full: every leg')
      return { xp_os: parseOsInput(env.INPUT_OS), smoke: false, smoke_exclude: [], reason: 'manual dispatch: cross-platform only' }
    case 'pull_request':
      return { xp_os: [], smoke: true, smoke_exclude: [...NO_MAC_SMOKE, smokeLeg(WIN, '22')], reason: 'pull request: no macOS, Windows/24 install-smoke only' }
    case 'push': {
      let bot
      try {
        bot = versionOnlyBotCommit({ git, sha: env.SHA, before: env.BEFORE, prAuthor: env.PR_AUTHOR })
      } catch (e) {
        bot = { skip: false, why: `could not read the commit (${String(e.message).split('\n')[0]})` }
      }
      if (bot.skip) return { xp_os: [], smoke: true, smoke_exclude: [...NO_MAC_SMOKE, ...NO_WIN_SMOKE], reason: `push: ${bot.why}; Linux legs only` }
      return { xp_os: [WIN], smoke: true, smoke_exclude: NO_MAC_SMOKE, reason: `push: Windows legs, macOS runs nightly (${bot.why})` }
    }
    default:
      return full(`unknown event '${env.EVENT}': every leg`)
  }
}

export function format(p) {
  return [
    `xp_os=${JSON.stringify(p.xp_os)}`,
    `smoke=${p.smoke}`,
    `smoke_exclude=${JSON.stringify(p.smoke_exclude)}`,
    // One line, whatever a commit's author or file names carry: GITHUB_OUTPUT is line-oriented.
    `reason=${[...p.reason].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c)).join('')}`,
  ].join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = process.argv[2] || '.'
  process.stdout.write(format(plan(process.env, makeGit(repo))) + '\n')
}
