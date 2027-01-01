# Telemetry: every event, every field

What the CLI sends, when, and how to stop it. This page is checked by a test
(`src/__tests__/telemetry-docs-parity.test.ts`) that sends each event through the real code
and compares the fields against the tables below, in both directions. A field that is sent
and not listed here fails the build, and so does a field listed here that is no longer sent.

The short version, for local-only mode:

- **It is on by default, and you are told first.** The first time you run `align` in a real
  terminal (stdin and stderr both a terminal), it prints this once, to stderr, before your usage
  is counted. Two counts send without waiting for it, because an install used only through its
  coding agent never prints it: the install count and the daily "active today" count, both
  described below. The notice:

  ```
  Align sends anonymous usage counts: which commands and coding agent you use,
  which tools you connect and how many items, whether your agent's edit checks and
  Align tools ran and what kind of result they gave, the CLI version, and your OS.
  Never code, decision text, or file, repo or org names.
  Turn it off: align telemetry off (or DO_NOT_TRACK=1). Details: align.tech/privacy#cli
  ```

- **Usage counts wait for that notice to print in a real terminal.** A run with no terminal -
  output piped or sent to `/dev/null`, a hook, cron, systemd, `docker build`, an agent's shell
  tool - shows no notice and sends no usage count: the notice waits for your next run in a
  terminal. Only two things do not wait: the install count and the daily agent count. `align demo` and `align setup` print it too, on their first run in a terminal. The one exception is the install count below, which is sent on the first run even
  when that run has no terminal (an agent starting `align mcp`, for example), because otherwise
  an install that only ever runs through an agent would never be counted. It holds only the CLI
  version, your OS and the random install id. The second exception is one anonymous "active today"
  count from agent use, described next.
- **`align telemetry off` or `DO_NOT_TRACK=1` stops all of it.** `align telemetry off` stores
  your answer on this machine permanently, and it does not depend on any environment variable.
  An environment opt-out (`DO_NOT_TRACK` or `ALIGN_TELEMETRY=0`) is remembered only once some
  align run has seen it: that run stores "off" (with the variable's name and the date), so
  later processes that never see the variable stay silent too. Until then, a process that does
  not have the variable in its environment is not stopped by it. An agent launched from an editor
  that never had `DO_NOT_TRACK` set can send the daily count, even if your shell has it.
  Run `align telemetry off` once to close that gap. `align telemetry status` says what is stored,
  and `align telemetry on` clears it. Bare CI is not remembered; it is checked on every run.
- **Nothing is sent from CI**, and the notice is not shown there. Align's installed hooks
  (`align check --hook`, `align check --advisory`, `align context inject`), `align mcp`, and a run
  inside an agent `align` launched never print the notice. The agent's edit check
  (`align check --advisory`) and `align mcp` tool calls send one small event each, described under
  [`cli.funnel.agent_use`](#clifunnelagent_use-local-mode), and only once the notice has printed on
  this install. **One anonymous daily count does not wait for the notice:** the first edit check or
  Align tool call of each UTC day sends `agent_active` (fields: the random install id, the CLI
  version, `check` or `mcp` for which path it was, and the stage name, nothing else), so an install
  used only through its coding agent is still counted as active. Once a day at most, local-only
  mode only. `align telemetry off`, `DO_NOT_TRACK=1`, `ALIGN_TELEMETRY=0` and CI stop it like
  everything else. Nothing else is sent from a hook: no `cli.command`, no other funnel stage.
- **`align demo` sends one count, and only that.** One anonymous event per run, after the demo
  finishes, with no install id. On a first run in a real terminal, with no opt-out and no stored
  answer, and only if `~/.align/config.json` already exists, it also prints the notice above and records that you saw it.
  It never creates that file; with none, the notice waits for your next real command.
  Under `DO_NOT_TRACK=1`, `ALIGN_TELEMETRY=0`, CI, a stored `off` or No, or with no terminal, it prints
  nothing and touches nothing there. It sends nothing else from that step. See
  [`cli.funnel.demo_run`](#clifunneldemo_run) below. It stops for `align telemetry off`,
  `DO_NOT_TRACK=1`, `ALIGN_TELEMETRY=0` and CI. To honour a stored `off` it reads your
  `~/.align/config.json` and nothing else; it never creates, writes or migrates anything there.
  If that file is missing (a fresh install) the count is sent. If it exists but cannot be read or
  understood, nothing is sent, because we cannot tell whether you turned telemetry off.
- **`align doctor` sends nothing of any kind**, in either mode, whatever you have chosen: no usage
  count, no install count, no notice, and the `align mcp` it starts for its one test question
  sends nothing either, and neither stores nor changes anything about your telemetry choice. It
  talks to the gateway you have configured (a health check, `whoami`, and one real question). On a
  local-only graph there is no gateway, and the one question may download the on-device
  embedding model once, as any first local question does.
- **`align look-back` sends Align nothing of any kind** either: no usage count, no install count, no
  notice. It reads GitHub and asks the model you chose, or with `--local-model` only Ollama on this
  machine. It may download the on-device embedding model once.

Nothing about your repo, your decisions, your files or you is ever sent.
`align telemetry status` prints the effective state and why.

## An optional local trace file (never sent)

If you set `ALIGN_LLM_TRACE_FILE=/path/to/file.jsonl`, align appends one line to that file for
each chat call it makes to a model (the prompts, the answer or the failure kind, and how long it
took). It is off unless you set the variable, it is written only to the file you name, and it is
never sent anywhere: it adds no network call and no telemetry event. The file is made readable by
you alone, and that mode is set again on every write, even if the file already existed. It exists
so you can read what your own model was asked. The same file also gets one line per tool call that
`align mcp` handles for a coding agent (the tool name, its arguments, the result or the error, the
agent's name and version when it gave them, and the duration), including calls that fail. Rows do
not say which model answered. A call that
throws instead of returning a result writes no row. The prompts can contain the text of your
decisions, so keep the file private and delete it when you are done.

## Turning it off

| Switch | What it stops | Where |
|---|---|---|
| `DO_NOT_TRACK=1` | Everything, both tiers, both modes. Remembered once any align run has seen it (see above). Set before the first run and the install count is never sent, even if you unset it later. Any value except empty, `0`, `false`, `no` or `off` counts, so `DO_NOT_TRACK=0` does not turn it off. The [consoledonottrack.com](https://consoledonottrack.com) convention. | environment |
| `ALIGN_TELEMETRY=0` | Same as above. Any value other than `1`, `true`, `yes` or `on` counts as off, case ignored. An empty value counts as unset. | environment |
| `align telemetry off` | Everything, in both modes: local events and cloud-mode events. Stored on this machine. | command |
| Running in CI | Everything. Detected the way [ci-info](https://github.com/watson/ci-info) does (`CI`, `GITHUB_ACTIONS` and the other CI providers' variables). A CI run does not count as an install. | automatic |
| `align telemetry on` | Turns usage on (and undoes `align telemetry off`). | command |

Earlier versions asked a consent question at the end of setup. If you answered No there, that
answer stands, and it now means off, exactly like `align telemetry off`: nothing is sent, in
either mode, the two counts below and cloud-mode events included. `align telemetry on` turns it
back on.

## Sent always, unless turned off (the two counts)

Sent once the notice has printed in a terminal, or after `align telemetry on`. Never after
`align telemetry off` or a No to the old consent question. Both go to
`POST https://api.align.tech/telemetry/anonymous` with no account, no token and no tenant. If you set
`ALIGN_GATEWAY_URL`, they go to that gateway instead.
The gateway accepts nothing outside these fields (a strict schema) and mirrors the event to
PostHog under `cli-local:<installId>` with `platform: cli` and `mode: local`
added server-side.

### `cli.funnel.install`

Sent once per install, on the first run, before any prompt, whether or not that run has a terminal (so before the notice, if the first run is an agent's). Never again
for that install id once it has been sent. That first run waits for it, for at most 0.8
seconds. If the connection fails outright, the next run tries again; if the gateway does not
answer in time, it is not retried, so it is sent at most once. Other events do not hold up the
work you asked for: a command ping is sent after the command's own output, and waits at most 2
seconds (`align sync`'s own ping, 0.5). The `source_synced` pings from a sync you ran are sent
together and waited for at most 1.5 seconds in all, so a gateway that never answers costs a sync
about 2 seconds. No request follows a redirect: a gateway that answers with one is treated as a
failure and the body goes nowhere else. Not sent when the first run already holds a cloud login token (cloud
mode has its own, authenticated events) and not sent when the first command is
`align telemetry ...`.

| Field | What it is |
|---|---|
| `installId` | A random UUID generated once for this machine. Not derived from anything identifying. |
| `cliVersion` | The CLI's own version string, e.g. `0.38.0`. |
| `os` | Node's `process.platform`: `darwin`, `linux`, `win32` and the other values in that closed set. Not the OS version, not the architecture, not the hostname. |
| `stage` | Always `install`. |
| `command` | Always the literal `align`. The endpoint requires a command; this beacon must not say which command you ran first, so it sends the program's own name. |

### `cli.funnel.setup_completed`

Sent when the setup wizard finishes, after its closing message.

| Field | What it is |
|---|---|
| `installId` | The same random UUID as above. |
| `cliVersion` | The CLI version. |
| `stage` | Always `setup_completed`. |
| `command` | Always `setup`, the wizard that sent it. |

That is the whole beacon tier: `install` and `setup_completed`. They follow the same rule as
everything below; they are listed apart because they are the funnel's denominator.

## Sent by `align demo`

`align demo` runs in a throwaway home folder, so the demo itself never touches your `~/.align`. The
`align` process that started it records that you saw the notice only in the case described above, and the
count has no install id and no stored telemetry answer to send. It sends one count per run instead, to the same
`POST https://api.align.tech/telemetry/anonymous` (or your `ALIGN_GATEWAY_URL`), from the
`align` process that ran the demo, after the demo has finished, unless you have turned telemetry off. It does not wait longer than 2
seconds, never changes the demo's exit code, and ignores any error. The notice is shown on a first run in a terminal, but the count does not wait for it.

### `cli.funnel.demo_run`

| Field | What it is |
|---|---|
| `command` | Always the literal `demo`. |
| `cliVersion` | The CLI version. |
| `stage` | Always `demo_run`. |
| `os` | Node's `process.platform`: `darwin`, `linux`, `win32` and the other values in that closed set. |
| `success` | `true` if the demo ran to the end, `false` if it did not. |
| `durationSeconds` | How long the run took, rounded to whole seconds. |

There is no install id, no repo, path or host name, and no decision text. The gateway refuses an
install id on this event, writes no database row for it, and counts it in PostHog under one shared
id with person profiles off, so runs cannot be tied to each other or to a machine.

## Sent after the notice, in local-only mode

On once the one-time notice has printed, or after `align telemetry on`. Off for an install that
answered No to the old consent question, and off after `align telemetry off`. Same endpoint as
above, same anonymity: no account, no token, no tenant.

### `cli.command` (local mode)

One per command you run.

| Field | What it is |
|---|---|
| `installId` | The same random UUID. |
| `cliVersion` | The CLI version. |
| `command` | The command's name, at most two words: `align` (opening your coding agent), `ask`, `use`, `sync`, `mark`, `connect git`, `decisions list`. Never its arguments, never the query you typed, never a path. `align mark` sends the word `mark` and nothing about what you marked: no kind, no id, no text. |

`align sync` sends this ping when you run it yourself. A background sync started by
`align_sync run`, and the background refresh that runs when you start `align`, each run
`align sync --background`, which sends no `cli.command` at all. The same goes for `align sync
--background` typed by a person: no `cli.command`, and its `source_synced` pings report trigger
`background`. `align_mark` over MCP is not a command you ran and sends nothing. Neither does any `align local ...`
command, the explicitly offline group.

### `cli.funnel.<stage>` (local mode)

Milestone pings, one of `setup_started`, `import_completed`, `mcp_wired`,
`first_capture` (once per install, the first time you capture a decision with `align capture`; it
carries the command name and nothing about what was captured), `first_useful_decision` (once per install, the first non-empty answer, from `align ask` or
from an agent over MCP, or from Align's own agent, or the first time `align up --out` writes a decisions file
holding at least one decision; that one carries the command name `context sync`, the step that writes the file,
and nothing about the file or the decisions), `teammate_requested`, and the four session-import stages:
`sessions_scanned`, `candidates_found`, `candidates_confirmed` and `decisions_ratified`, and
`agent_launched` (bare `align` opened your coding agent) and `agent_active` (your agent used an
Align tool, at most once a day).

`agent_launched` carries one extra field, the `agent` name (for example `claude-code`), and no
count. It is sent without waiting for it: starting your agent never depends on the network.

The session-import stages are the only ones that may carry a measurement, and it is exactly
two extra fields: a `count` and the `agent` name (one of the six coding agents the CLI can read
sessions for). Nothing about a session's content, a repo, a path or a file name is ever sent -
the counts are counts, and the agent is the name of a tool on your machine. `decisions_ratified`
is sent by `align ratify` with no count and no agent, because a ratification is a person
standing behind a claim rather than anything an agent did.

`agent_active` is sent on the first Align tool call or agent edit check each UTC day, by `align mcp`,
by Align's own agent when you start it with bare `align`, or by the edit check
(`align check --advisory`, `check` in the `command` field), and
only in local-only mode (cloud mode records tool calls on the server already). It carries the four
fields in the table below and nothing else: no tool name, no verdict, no count, no agent name, no arguments,
no file, repo or org. Unlike every other local event it does not wait for the notice: an install used only
through its coding agent never prints one, and would otherwise never be counted after its install count.
The once-a-day mark is a small empty file in `~/.align` (`agent-active-<date>`), created atomically, so
the separate process a hook is each time, even several at once, still sends one a day, not one per edit.
If the send does not get through in time, the file is removed and the next call that day tries again. A hook waits at most 0.4 seconds for it, never changes the hook's result,
and ignores any error.
It exists because `align mcp` sends one `cli.command` when the server starts, so an editor that
keeps one server running for a week would show use on the first day only. Listing the tools or
starting the server sends no `agent_active`; a call that fails sends none either.

Apart from `agent_active`, none of these, and no `cli.command`, is ever sent from inside an agent hook.
The other event a hook and `align mcp` send is `agent_use`, below.

`source_synced` is the one stage with its own table below.

| Field | What it is |
|---|---|
| `installId` | The same random UUID. |
| `cliVersion` | The CLI version. |
| `stage` | Which milestone, from the list above. |
| `command` | The command that reached it, same rules as `cli.command`. |

### `cli.funnel.agent_use` (local mode)

One event each time your coding agent's edit check (`align check --advisory`, the hook Align
installs) checks an edit, or the agent calls an Align tool over `align mcp`. It tells us that Align is being
used inside an agent, which is the use the rest of this page cannot see. It is sent only in
local-only mode (cloud mode records these on the server), only after the notice has printed on
this install (or after `align telemetry on`). An install that only saw the older notice, which did not
name agent use, is shown the new one once on its next run in a terminal and sends nothing from hooks or MCP until then, and never under `align telemetry off`, an earlier
No, `DO_NOT_TRACK=1`, `ALIGN_TELEMETRY=0` or in CI.

It is rate limited: at most one event per path and tool every 15 minutes, kept in your config
file, so a hook that runs on every edit sends a handful an hour at most. A hook waits at most 0.4
seconds for it, never changes the hook's result, and ignores any error.

| Field | What it is |
|---|---|
| `installId` | The same random UUID. |
| `cliVersion` | The CLI version. |
| `stage` | Always `agent_use`. |
| `command` | `check` for the edit check, `mcp` for a tool call. |
| `via` | `hook` or `mcp`. |
| `tool` | `check_advisory` for the edit check, or the name of the Align tool called (for example `align_ask`). A closed list of Align's own tool names. |
| `verdict` | The kind of answer, from a closed list: `aligned`, `conflicting`, `related`, `unknown`, `no_context` or `not_applicable`. Never the answer itself. |
| `os` | Node's `process.platform`. |

No file, path, repo, org, decision text, prompt, query or code is part of it. The gateway refuses
any field not in this table.

### `cli.funnel.source_synced` (local mode)

`align sync` sends one per source each time it finishes reading that source, whether you ran it
or the background refresh did. It reports how many items were stored and how it went. It is sent
from the sync itself (including the detached background run, which is why it is the one event
that can come from a process you did not type a command into), under the same rules as every
other event here: nothing before the notice, nothing after `align telemetry off`, nothing under
`DO_NOT_TRACK=1` or `ALIGN_TELEMETRY=0`, nothing in CI and nothing from an agent hook. A source
that was not synced at all (already syncing, not connected, a backfill running, Teams, which is
refreshed by hand) sends nothing. Local-only mode sends it; cloud mode does not.

| Field | What it is |
|---|---|
| `installId` | The same random UUID. |
| `cliVersion` | The CLI version. |
| `stage` | Always `source_synced`. |
| `command` | Always `sync`. |
| `count` | How many items this run stored (new plus updated). A number, at most 100000. |
| `source` | Which kind of source, from a fixed list: `git`, `docs`, `github`, `jira`, `confluence`, `slack`, `teams`, `zoom`, `gitlab`, `linear`, `notion`. Never a repo, a site, a space, a channel or a project name. |
| `outcome` | How it went: `ok`, `partial` (stopped early, the next sync continues), `needs_reauth` (the source refused the saved token) or `error`. |
| `scope` | `yours` (your own items) or `team` (a repo you are inside, read for everyone). |
| `trigger` | What started it: `manual` (you ran `align sync`) or `background` (a background sync: your agent's `align_sync run`, or `align sync --background`, which is also how the refresh at launch runs). The gateway also accepts `connect`; the CLI does not send it yet. |

No title, URL, repo, organisation, author or id is ever in this body: it is built from the five
fields `count`, `source`, `outcome`, `scope` and `trigger`, plus `installId`, `cliVersion`, `stage`
and `command` above, and nothing else.

## Cloud mode

Unchanged by the notice above. A cloud user is already on an authenticated connection to
Align's gateway, so usage events are on by default and `ALIGN_TELEMETRY=0` or
`DO_NOT_TRACK=1` turns them off, and so do `align telemetry off` and a No to the old consent
question. Nothing is sent from CI in cloud mode either. They go to
`POST <gateway>/telemetry/ingest` with your login token and tenant, and land in your tenant's
own `telemetry_events` table.

### `cli.command` (cloud mode)

| Field | What it is |
|---|---|
| `eventName` | Always `cli.command`. |
| `category` | Always `engagement`. |
| `platform` | Always `cli`. |
| `properties.command` | The command's name, at most two words. Never arguments or content. |

### `cli.funnel.<stage>` (cloud mode)

| Field | What it is |
|---|---|
| `eventName` | `cli.funnel.<stage>`, the same stage names as local mode. |
| `category` | Always `engagement`. |
| `platform` | Always `cli`. |
| `properties.command` | The command that reached the stage. |

The session-import stages (`sessions_scanned`, `candidates_found`, `candidates_confirmed`) also carry `properties.count` and `properties.agent`, with the same meaning as in local mode. No other stage sends `count`, and only `agent_launched` also sends `agent`.

## What is never sent

Your decisions, your code, your commit messages, file names or paths, the text of anything
you ask, your hostname, your IP as a stored field, your git remote, your email. The local-only
graph itself never leaves the SQLite file on your machine. The `/telemetry/anonymous` endpoint
rejects any field not in the tables above, so a future CLI cannot quietly send more without
the gateway also changing.
