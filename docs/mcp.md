# MCP server

Run Align as a local [Model Context Protocol](https://modelcontextprotocol.io) server so AI
assistants can query your decision graph inline.

```bash
align mcp --setup   # detect your clients, then wire the ones you pick
align mcp           # start the server directly
```

`--setup` detects the MCP clients on this machine, lists them, and asks which ones to wire. It
writes only the ones you pick, so a client you leave unchecked is left alone. It can find Claude
Desktop, Claude Code, Cursor, VS Code, Windsurf, Zed, Codex, GitHub Copilot CLI, Gemini CLI,
pi, Oh My Pi and OpenCode, and it never offers one it cannot find. With nothing detected at all it prints a config for
you to paste. `align mcp --remove` takes an entry out again. JetBrains IDEs are not detected,
and there is a section for them below.

## Tools your assistant gets

| Tool | Purpose |
|------|---------|
| `align_ask` | Natural-language question about past decisions |
| `align_search` | Search the decision graph |
| `align_capture` | Capture a decision from a URL (raw text too, in local-only mode) |
| `align_backfill` | Local only. Import more history from a source you already connected (`since`: `30d`, `6m`, `1y`, `all`). Never takes a token |
| `align_sync` | Local only. `status` of the background refresh per source, `run` it now, or `classify_estimate` what typing imported items would cost (it cannot start that). Never takes a token |
| `align_scope` | Local only. `view` or `set` whether a connected source reads only your own items or everyone's in a named repo, Jira project, Linear team, GitLab project or Confluence space. Widening re-reads that source's window; nothing is deleted. A team change waits for a person to confirm it with `align sync <source>` at a terminal (a speed bump, not proof: an agent with a shell and a pseudo-terminal could answer it). Never takes a token |
| `align_mark` | Local only. Records the user's own judgement through the agent: a conflict real or false (for a stored pair, or a check hit scoped to the files it covered) or a one-line note. Recorded under the calling agent's name, on this machine only, and every check says while an agent's marks affect it. It cannot hide a decision, mark one replaced or ratify (it returns the `align mark` / `align ratify` command for the user), cannot replace a mark the user made, and never takes a token. `align mark --list` and `--undo` show and take marks back |
| `align_check_alignment` | Check a proposed change for conflicts with prior decisions |
| `align_check_drift` | Check whether code or config has drifted from a decision |
| `align_get_related_decisions` | Decisions related to a file or module |
| `align_get_conflicts` | Active conflicts in the graph |
| `align_get_impact` | Upstream and downstream impact of a decision |
| `align_get_decision_rationale` | Why one decision was made, from its own record |
| `align_get_topic_timeline` | How the decisions on one topic changed over time |
| `align_get_decision_timeline` | Team graph only (omitted in local mode). One decision's history: what it replaced and what replaced it |
| `align_stale_code` | Code in the current repo still built on a decision a later one replaced, with line ranges per file. Confirmed links only, unless `include_ai` is set. Run it inside the repo; needs full git history |
| `align_share` | Local only. Asks to share one ratified decision with your team. It returns an approval link for you to open; the agent cannot approve it |
| `align_share_status` | Local only. Finishes a share once you have approved it |
| `align_backlog` | Turns a decision into issues in your own Linear, GitHub Issues or Jira, in two steps. The first call returns a plan (tracker, destination, task titles) and a token and creates nothing; the agent shows you the plan. After you say yes, the second call passes only that token and creates exactly those tasks, once. It asks the agent to ask you when the destination is unclear, remembers the destination per repo, and takes no token or key: it uses the connection you made with `align connect`. Details in [commands.md](commands.md#turn-a-decision-into-issues-align-backlog) |
| `align_archive_decision` | Team graph with your own API token only. Not offered on a destination `align connect agents` made (its token only reads), or with `--created-before`. Takes a decision nobody has confirmed out of use: one that is live or in conflict, at most 50 an hour. A confirmed rule is refused. `align_restore_decision` undoes it. If the Align server does not confirm it supports this, nothing is changed and the agent is told |
| `align_restore_decision` | Same conditions. Puts back a decision an agent archived for you, if nothing has been done to it since |

New to Align? [Your first session](first-session.md) has three prompts that show what these tools do.

## Manual configuration

`align mcp --setup` offers each of these and writes the ones you select. Here they are if you
would rather do it by hand.

**Every block below is the macOS and Linux form. On Windows, replace**
`"command": "align", "args": ["mcp"]` **with** `"command": "cmd", "args": ["/c", "align", "mcp"]`,
keeping any other fields as they are. An npm global install exposes `align.cmd`, a batch shim,
and a Windows process spawn resolves a `.cmd` only through a shell - so a bare `align` is not
launchable by a client that spawns without one, which most do not. `align mcp --setup` already
writes the wrapped form on Windows; this is only for the files you edit yourself.

One file is deliberately left on the bare form on every platform: the project-local `.mcp.json`
that `align` writes, because it is committed and read by the whole team, and there is no
one string that spawns on both platforms. A Windows machine that wrapped it would commit a
config that fails for every macOS and Linux checkout.

**So on Windows that file is not enough by itself.** Claude Code and pi read it, and neither can
spawn the bare `align` it contains.

For Claude Code, a user-level entry does not help: Claude Code uses the project `.mcp.json` ahead
of it. Add a local-scope entry, which Claude Code ranks first. Run this in the project folder
(add `--env local` at the end for your local graph):

```
claude mcp add --scope local align -- cmd /c align mcp
```

For pi, run `align mcp --setup` as well. The per-machine entry it writes is wrapped. On Windows,
`align` prints the Claude Code command whenever this folder's `.mcp.json` would stop Claude Code.

**Claude Desktop** - `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS),
`~/.config/Claude/claude_desktop_config.json` (Linux) or
`%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "align": {
      "command": "align",
      "args": ["mcp"],
      "env": { "ALIGN_TOKEN": "algt_..." }
    }
  }
}
```

**Claude Code** - `~/.claude.json` or your workspace `.mcp.json`:

```json
{
  "mcpServers": {
    "align": { "command": "align", "args": ["mcp"] }
  }
}
```

**Cursor** - `~/.cursor/mcp.json`, same format as Claude Code above.

**VS Code (Copilot Chat)** - the user-profile `mcp.json`. `align mcp --setup` offers VS Code
when the VS Code user directory exists, and writes this file if you select it:

| Platform | Path |
|---|---|
| macOS | `~/Library/Application Support/Code/User/mcp.json` |
| Linux | `~/.config/Code/User/mcp.json` |
| Windows | `%APPDATA%\Code\User\mcp.json` |

VS Code's top-level key is `servers`, not `mcpServers`, and the entry needs a `type`:

```json
{
  "servers": {
    "align": {
      "type": "stdio",
      "command": "align",
      "args": ["mcp"]
    }
  }
}
```

Run `align mcp --setup --env local` instead and the args are `["mcp", "--env", "local"]`.
Reload the VS Code window afterwards, then open Copilot Chat in agent mode and look for
`align` in its tools picker.

**On Windows the entry is wrapped, and `align mcp --setup` writes it that way for you.** An npm global install puts `align.cmd` on your `PATH`, and a Windows process spawn
resolves a `.cmd` only through a shell, so `"command": "align"` names something VS Code cannot
launch and you get `ENOENT` against a file Align wrote. `cmd` is a real executable, so this
starts whether or not the client uses a shell of its own:

```json
{ "servers": { "align": { "type": "stdio", "command": "cmd", "args": ["/c", "align", "mcp"] } } }
```

That is what `align mcp --setup` now writes on Windows, for every client it wires - see the
Windows note under [Manual configuration](#manual-configuration) if you are pasting by hand.

**What Copilot gets, and what it does not.** Copilot Chat can call every tool in the table
above, and it reads the managed block `align` writes into `CLAUDE.md` and `AGENTS.md`.
It does **not** get the deterministic pre-edit check, because VS Code exposes no hook API for
the CLI to write to. The model decides whether to look, on every edit.
[Agent hooks](agent-hooks.md) is the per-host matrix.

GitHub Copilot CLI is a different client with a different file, `~/.copilot/mcp-config.json`,
and `align mcp --setup` offers that one too. It does get a pre-edit hook.

**pi** - pi 0.99 and later read MCP servers themselves, so nothing else is needed; older pi
needs `pi install npm:pi-mcp-adapter`. `align mcp --setup` writes the user-level entry to
`~/.pi/agent/mcp.json`, or `$PI_CODING_AGENT_DIR/mcp.json`:

```json
{
  "mcpServers": {
    "align": { "command": "align", "args": ["mcp"], "exposure": "direct" }
  }
}
```

The setup run also writes pi's own project file, `.pi/mcp.json`, with an `align` entry that asks
for direct exposure. Built-in pi reads that file for the project rather than `.mcp.json`, and
pi-mcp-adapter ranks it above `.mcp.json`, so with the project trusted both paths declare the
align tools and hand them to the model directly instead of behind `codemode`. The command line
it carries is the one setup wrote for the environment it ran with: a plain `align mcp` for the
default environment, `align mcp --env local` for a local run. For a teammate who cloned the
repository and never ran the per-user setup, that declaration is what the committed file fixes;
an entry naming a team environment answers from that environment's graph once the teammate is
signed in to it, and needs no local graph. Only a local entry does: a clone is not a graph, so a
machine that has never run `align --local` has nothing to answer from and its first call comes
back `Local mode is not set up here. Run 'align --local' ...`. That command is still the
teammate's. When the shared `.mcp.json` already holds a team entry, setup leaves that file alone
and gives pi's entry the same command, so both files name one destination rather than pi quietly
reading its own. The shared `.mcp.json` stays host-neutral and carries no pi key.

pi blocks a repo's MCP servers until you trust the project, and Align's entry counts as one.
Accept pi's trust prompt or Align's tools won't load.

`exposure: "direct"` matters. pi defaults every server to `codemode`, where the tools are
callable only from a codemode script and hidden from the model's tool list, which defeats the
"check alignment *before* the edit" instruction. `directTools: true` is pi-mcp-adapter's own
spelling of the same setting, for a user who writes the adapter's project file by hand.

**Oh My Pi** (`omp`) - `align mcp --setup` writes the user-level entry to `~/.omp/agent/mcp.json`, in the
same format as Claude Code. `align setup`, run inside a repo, also writes omp's own project file, `.omp/mcp.json`. omp reads
the shared `.mcp.json` too, but ranks your user-level entry above it, and only `.omp/mcp.json` ranks above
both. So a repo that names a team environment keeps it, even on a machine whose user-level entry says
local. A repo with no `.omp/mcp.json` answers from your user-level entry, whatever its `.mcp.json` says,
until setup has run there once. A named profile (`--profile` or `OMP_PROFILE`) keeps its own folder and does
not read `~/.omp/agent/mcp.json`, so there Align answers only in a repo that has a project file. omp loads one server per name, so Align's tools are not doubled, and it asks for no trust. It
reads both project files only from the folder you start it in. omp shows a server with more
than 12 tools as one command, so your agent runs `mcp-align ask --question "..."` in its `bash` tool
instead of seeing each Align tool by name.

**Windsurf** - `~/.codeium/windsurf/mcp_config.json`, same format as Claude Code above.

**Gemini CLI** - `~/.gemini/settings.json`, same `mcpServers` format as Claude Code above.

**Zed** - `~/.config/zed/settings.json`. The key is `context_servers`, and the entry needs
`"source": "custom"` or Zed drops it:

```json
{
  "context_servers": {
    "align": { "source": "custom", "command": "align", "args": ["mcp"] }
  }
}
```

**Codex** - `~/.codex/config.toml`:

```toml
[mcp_servers.align]
command = "align"
args = ["mcp"]
```

**OpenCode** - `~/.config/opencode/opencode.json` (under `$XDG_CONFIG_HOME` if you set it). The
key is `mcp`, and the command and its arguments are one array:

```json
{
  "mcp": {
    "align": { "type": "local", "command": ["align", "mcp"] }
  }
}
```

## JetBrains IDEs: Rider, IntelliJ IDEA and the rest

`align mcp --setup` does not detect or write any JetBrains configuration. You wire it by hand,
and the shape is the ordinary one.

**JetBrains AI Assistant** is an MCP client and launches a stdio server as a subprocess.
JetBrains documents the config as `mcpServers` with `command` and `args`, which is the same
shape as the Claude Code block above:

```json
{
  "mcpServers": {
    "align": { "command": "align", "args": ["mcp"] }
  }
}
```

Paste that into `Settings | Tools | AI Assistant | Model Context Protocol (MCP)`. JetBrains
publishes no file path for that setting, so there is nothing for a CLI to write. If you already
run Claude Desktop with Align wired, the same dialog offers an **Import from Claude** button
that reuses the configuration `align mcp --setup` put there.

**Junie CLI** does read a file: `~/.junie/mcp/mcp.json` for every project, or
`.junie/mcp/mcp.json` inside one. Same `mcpServers` shape, and no `type` field.

Separate questions, because the answers differ:

| | |
|---|---|
| Do JetBrains AI Assistant and Junie CLI support stdio MCP servers | Yes, per JetBrains' own documentation |
| Does `align mcp --setup` write either config | No. Nothing in this repo names JetBrains, Rider, IntelliJ or Junie |
| Has Align been run inside a JetBrains IDE | **Not verified.** No JetBrains IDE was available to test against |

The two config blocks above come from JetBrains documentation read on 2026-09-21
([AI Assistant](https://www.jetbrains.com/help/ai-assistant/configure-an-mcp-server.html),
[Junie](https://junie.jetbrains.com/docs/junie-cli-mcp-configuration.html)), and not from a
session anyone watched work. **Not verified** is the honest state here, and it is a different
claim from *not supported*. If you run Align in Rider, please tell us what happened.

On hooks, JetBrains AI Assistant is in the same position as VS Code: MCP tools and the
`AGENTS.md` nudge, and no deterministic pre-edit check. **Junie CLI is not**, and the first
draft of this page said it was. Junie CLI documents a `PreToolUse` hook that can block a tool
call and can hand the model extra context, so the reason Align has no pre-edit check there is
that nothing writes the file, and not that the host cannot do it.
[Agent hooks](agent-hooks.md) carries the detail.

Do not confuse either of the above with the **JetBrains MCP Server** plugin, which points the
other way. That one turns the IDE into a server other clients call, and it has nothing to do
with reading your decision graph.
