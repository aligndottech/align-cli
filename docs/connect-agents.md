# Connect your coding agents to your Align server

`align connect agents` points the coding agents on this machine at an Align server (hosted or
self-hosted) with a token made for an agent. It shows you each file's diff before it writes
anything, asks per agent, and can be undone.

It is for a **terminal and a person**. It refuses inside an agent that `align` launched, because it
writes user-wide config and stores a credential.

```bash
align connect agents --dry-run     # see what would change; writes nothing, asks for no token
align connect agents               # the real run
align connect agents --undo        # take it back
align connect agents --print       # the entry for every supported agent, to add by hand
```

## What happens, in order

1. It names the server it will use (the `--env` you chose, default `prod`; for a self-hosted server
   set `ALIGN_GATEWAY_URL` or join with `align join`) and refuses plain `http` except to localhost.
2. It finds the supported agents on this machine: Claude Desktop, Claude Code, Cursor, Windsurf,
   VS Code, Zed, Codex, Copilot CLI, pi, Gemini CLI and OpenCode.
3. For each one it prints the diff of every file it would change. The diff comes from running the
   same writer that `align mcp --setup` uses, on a scratch copy, so what you see is what lands.
   Every setting that is not Align's is kept. A file it cannot parse, or one that is a symbolic
   link, is not touched: you get the exact entry to add by hand instead.
4. It asks, per agent, naming the files. Nothing is written without a yes. With no terminal it
   writes nothing unless you pass `--yes`, and even then it prints the diffs first.
5. It checks the agent token (below) **before** it writes any agent file.
6. It writes. Each file is re-read first: if another program changed it after you saw the diff, it
   is left alone.
7. It makes one read-only search with the agent token and reports what came back.

Running it again is safe. An agent that already has the entry shows "Already connected", no file
changes, and the saved token is checked again with the same read-only call.

## The agent token

The entry in an agent's config runs `align mcp --env <name>`, where `<name>` is a saved
destination (default `<env>-agent`). The agent token lives in that destination, in this CLI's
config file (mode 0600). No token is written into any agent's config file, and your own login is
never given to an agent.

Align **cannot make the token for you from the command line**. The server lets only a browser
sign-in create a token (`POST /auth/api-tokens`), and a CLI token is not one. So the command tells
you the steps and waits:

1. Open Settings, API tokens in your web app.
2. Name the token exactly as printed (`align-agent-<your machine>`).
3. Tick "This token is for an agent".
4. Leave only "Read decisions and run checks" ticked.
5. Generate it, copy it, and paste it when asked (or set `ALIGN_AGENT_TOKEN` for a script).

Before it saves the token it checks, against your server:

- **It is an agent token.** Your own token is refused, because it acts as you with your role,
  which may be administrator. The check asks the server: a person's token can list its own tokens
  and an agent token is refused. If the server answers in any other way the token is refused.
- **It is yours.** If you are logged in to this environment, the token must belong to the same
  tenant and the same person. Otherwise you are shown the tenant it belongs to and asked.
- **It can read.** One read-only search, the same one an agent's `align_ask` makes.
- **What it may do.** When you are logged in, Align looks the token up by that name and tells you
  if it can do more than read. You can accept that or stop.

**Agent tokens have no expiry.** That is how the server issues them today, so this command cannot
make a short-lived one. Revoke the token when you stop using it (`--undo` offers to).

## What each agent gets

`align connect agents` says this per agent before you answer:

| Agent has | What is added | What that means |
|---|---|---|
| a hook file Align writes (Codex, Cursor, Copilot CLI) | the MCP server and a pre-edit hook | the hook puts a conflicting decision in front of the agent before it edits. It does not stop an edit unless you opt in to blocking |
| no hook file here (every other agent) | the MCP server only | nothing checks edits; Align answers when the agent asks |

Claude Code, pi, Gemini CLI and OpenCode have edit hooks in a **project** file that `align`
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
left alone.

It then offers to revoke the token on the server with your own login. If you say no, it prints
the command to revoke it later (`align connect agents --undo --revoke <token id>`) and where to
do it in the web app. Running `--undo` twice is safe.

## Flags

| Flag | Use |
|---|---|
| `--env <env>` | The server to connect to |
| `--name <name>` | What to call the saved agent token. 2 to 32 lowercase letters, digits or hyphens |
| `--client <name>` | Only this agent, for example `"Claude Code"`. Repeat for more |
| `--yes` | Approve exactly what is printed, without asking |
| `--dry-run` | Show what would change and stop |
| `--print` | Print the entry for every supported agent, to add by hand. Reads and writes nothing |
| `--undo` | Take back what this command did |
| `--revoke <id>` | With `--undo`: revoke this agent token on the server too |
