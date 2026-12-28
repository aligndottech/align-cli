# Connect your coding agents to your Align server

`align connect agents` points the coding agents on this machine at an Align server (hosted or
self-hosted) with a token made for an agent. It shows you each file's diff before it writes
anything, asks per agent, and can be undone.

It is for a **terminal and a person**. Writing or undoing needs a terminal, and it refuses inside an
agent that `align` launched, because it writes user-wide config and stores a credential. Only
`--dry-run` and `--print` run without a terminal, since they write nothing. As with `align join`,
this is a limit and not a lock: an agent that opens its own pseudo-terminal can still type the
answers, and so can anything that can edit the CLI's config file.

```bash
align connect agents --dry-run     # see what would change; writes nothing, asks for no token
align connect agents               # the real run
align connect agents --undo        # take it back
align connect agents --print       # the entry for every supported agent, to add by hand
```

## What happens, in order

1. It names the server it will use (the `--env` you chose, default `prod`; for a self-hosted server
   set `ALIGN_GATEWAY_URL` or join with `align join`) and refuses plain `http` except to localhost.
   Before it sends that server your login, to check the token, it asks you to confirm any address
   that is not under `align.tech`.
2. It finds the supported agents on this machine: Claude Desktop, Claude Code, Cursor, Windsurf,
   VS Code, Zed, Codex, Copilot CLI, pi, Oh My Pi, Gemini CLI and OpenCode.
3. For each one it prints the diff of every file it would change. The diff comes from running the
   same writer that `align mcp --setup` uses, on a scratch copy, so what you see is what lands.
   Every setting that is not Align's is kept. A file it cannot parse, one that is a symbolic
   link, or one the write would leave invalid (a hand-written `[mcp_servers.align]` table in
   Codex's TOML) is not touched: you get the exact entry to add by hand instead, and the run
   ends with a non-zero exit code naming that agent. The diff hides the value of any key named
   like a secret (`token`, `key`, `secret`, `password`) and shows control characters as text;
   the file itself keeps its values.
4. It asks, per agent, naming the files. Nothing is written without a yes. `--yes` skips the
   question per agent; the diffs still print first, and a terminal is still needed.
5. It checks the agent token (below) **before** it writes any agent file.
6. It writes. Each file is checked again first: if another program changed it, or it has become a
   symbolic link, after you saw the diff, it is left alone.
7. It makes one read-only search with the agent token and reports what came back.

Running it again is safe. An agent that already has the entry shows "Already connected", no file
changes, and the saved token is checked again with the same read-only call.

## The agent token

The entry in an agent's config runs `align mcp --env <name>`, where `<name>` is a saved
destination (default `<env>-agent`). The agent token lives in that destination, in this CLI's
config file (mode 0600). No token is written into any agent's config file, and your own login is
never given to an agent.

**The browser makes the token, and it expires.** The server lets only a browser sign-in create a
token (`POST /auth/api-tokens`), and a CLI token is not one. So by default the command opens your
web app, you confirm a read-only agent token there, and the page hands it to this command on your
own computer (a loopback port, never a URL). It lasts 30 days unless you pass
`--expires-in <days>` (1 to 90). A token that comes back with no expiry, or with an expiry later
than you asked for, is refused and never saved: that means an older server ignored the request.
The check refuses only an expiry that is missing, already past, or too late. An earlier expiry
than you asked for is accepted. The server's own record of the token is checked the same way.
Agent tokens cannot be renewed. When one expires, run `align connect agents --undo` (with the same
`--env` and `--name` you connected with), then connect again: a plain rerun checks the saved token
first, and stops when the server refuses it. If the browser step fails, Align says why and falls
back to making the token by hand.

**By hand: `--paste`, `ALIGN_AGENT_TOKEN`, or the fallback.** With `--paste`, or when the browser
step fails, the command prints these steps and waits for you to paste the token:

1. Open Settings, API tokens in your web app.
2. Name the token exactly as printed (`align-agent-<your machine>-<four letters>`). The letters
   change every run, so a token left from an earlier run is never mistaken for this one.
3. Tick "This token is for an agent".
4. Leave only "Read decisions and run checks" ticked.
5. Generate it, copy it, and paste it when asked (or set `ALIGN_AGENT_TOKEN` for a script, which
   skips the browser too).

A token made by hand in Settings has no expiry. Revoke it when you stop using it (`--undo` offers
to). To swap it for one that expires, run `--undo`, then connect again without `--paste`.

Before it saves the token it checks, against your server:

- **It is an agent token.** Your own token is refused, because it acts as you with your role,
  which may be administrator. The check asks the server: a person's token can list its own tokens
  and an agent token is refused. If the server answers in any other way the token is refused.
- **It is yours.** If you are logged in to this environment, the token must belong to the same
  tenant and the same person. Otherwise you are shown the tenant it belongs to and asked.
- **It can read.** One read-only search, the same one an agent's `align_ask` makes.
- **What it may do.** When you are logged in, Align looks the token up by that name and tells you
  if it can do more than read. You can accept that or stop. A name is not an identity, so when the
  lookup finds nothing, finds two, or you are not logged in, Align says it could not check and
  asks you to confirm that you left only read ticked.

## What each agent gets

`align connect agents` says this per agent before you answer:

| Agent has | What is added | What that means |
|---|---|---|
| a hook file Align writes (Codex, Cursor, Copilot CLI) | the MCP server and a pre-edit hook | the hook puts a conflicting decision in front of the agent before it edits. It does not stop an edit unless you opt in to blocking |
| no hook file here (every other agent) | the MCP server only | nothing checks edits; Align answers when the agent asks |

Claude Code, pi, Oh My Pi, Gemini CLI and OpenCode have edit hooks in a **project** file that `align`
writes into a repo, not here. See [Agent hooks](agent-hooks.md) for what each host can do and
[Hook coverage](hook-coverage.md) for what has been tested.

## Undo

```bash
align connect agents --undo
```

It removes the Align entry (and the hook, where one was added) from the agents this command
wrote, keeping every other setting, and deletes the saved token from this machine. If the agent
already had an Align entry that this command replaced, undo removes the entry and does not put
the old one back: the diff you saw has it. An entry you have since pointed somewhere else is
left alone (its hook is still removed if the hook names this token). If an agent's file cannot
be read, undo says so, keeps the saved token and its record, and exits non-zero, so you can fix
the file and run it again.

It then offers to revoke the token on the server with your own login. The row it revokes was
matched by name, so afterwards it checks that the token that was on this machine no longer works,
and tells you if it still does. If you say no, it prints the command to revoke it later
(`align connect agents --undo --revoke <token id>`) and where to do it in the web app. Running
`--undo` twice is safe.

While an agent token is saved under a name, `align login --env <name>`, the login that `align setup`
offers, and `align logout --env <name>` all refuse. Undo first.

Connect also records a fingerprint of the agent token and the gateway it belongs to. If the file
later holds a different token, or a different gateway, no command sends that token: `align mcp`
and a repeat `align connect agents` stop with a reason (undo first), and every other command, the `align check` hooks included, behaves as if the
destination had no token. This guards against accidents. A process that can read your 0600 config
file can still read the token itself.
A record from before fingerprints existed has no token fingerprint, so only a changed gateway is
caught for it, until you run `align connect agents` again.

## Flags

| Flag | Use |
|---|---|
| `--env <env>` | The server to connect to |
| `--name <name>` | What to call the saved agent token. 2 to 32 lowercase letters, digits or hyphens |
| `--client <name>` | Only this agent, for example `"Claude Code"`. Repeat for more |
| `--yes` | Approve the file changes printed, without a question per agent (still needs a terminal) |
| `--dry-run` | Show what would change and stop |
| `--print` | Print the entry for every supported agent, to add by hand. Reads and writes nothing |
| `--undo` | Take back what this command did |
| `--revoke <id>` | With `--undo`: revoke this agent token on the server too |
