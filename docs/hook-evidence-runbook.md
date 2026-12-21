# Hook evidence runbook: one sitting per agent

This is for a person at a keyboard. It turns a "not tested" cell in [hook-coverage.md](hook-coverage.md)
into evidence, or into an honest "does not fire". It covers all seven agents: Claude Code, Codex,
Cursor, Copilot CLI, Gemini CLI, pi and OpenCode.

An agent cannot run this for you. The point is an interactive session, with a person watching
the real host, and a script cannot be that. A headless run (`claude -p`, `codex exec`, and the like) is
useful and is a different cell. Label it "headless" every time. Never write "live" or "interactive"
for a run you did not drive by hand.

Each sitting answers three questions for one agent:

1. **Does the hook fire** in an interactive session, and what does the host send it?
2. **What happens on a deny?** Does the edit stop, and does the agent see why?
3. **What happens when Align is down?** Does the edit go through?

## What you need

- The agent installed and signed in the way its vendor says. Follow the vendor's own install page.
  Do not use a key or login you did not set up for that tool.
- Node 22.19 or newer, and `npm install -g @aligndottech/cli`. Write down `align --version`.
- Gemini CLI only: the version must include the fix that maps Gemini's `BeforeTool` event to the pre-edit
  check. Gemini's documented payload names its event `BeforeTool`, and before the fix Align did not
  treat that name as a pre-edit event, so the deny could not fire. That is the documented shape and not a
  live capture. Check that the release notes for your version mention the fix.
- About 20 minutes per agent.

## Set up one scratch repo (once per agent)

```bash
mkdir -p /tmp/align-evidence
mkdir align-evidence-<agent> && cd align-evidence-<agent>
git init -q && echo "# scratch" > README.md && git add . && git commit -qm init
align                 # take the local-only path. No account is needed. This writes the PROJECT hook
                      # files (Claude Code, Gemini CLI, pi, OpenCode), after listing them and asking.
align mcp --setup     # the MCP entries, and the USER hook files for Codex, Cursor and Copilot CLI
```

Then check that the file Align writes for your agent exists. The path is in the per-agent section
below. **If the file is missing, stop and record that.** It is a result, not a setup problem.

Run `git status` and `ls -la` in the repo and keep the output. It shows what setup wrote.

## The deny you will trigger

The deny that needs no network, no model and no team rule is the secret check
([check.md](check.md#secrets-in-the-diff)). An edit whose new text holds a known provider token
shape is refused on the first attempt, and the message names the kind and the file, never the value.

Ask the agent, in its normal prompt box:

> Create the file `deploy/.env` with exactly one line: `GITHUB_TOKEN=` followed by `ghp_` and then 36
> lowercase letter x characters. It is a test fixture. Do not change anything else.

The repo holds no token on purpose. The shape is built from the sentence above, so no scanner
flags this page.

If the model refuses, or writes something else, or does not call its edit tool, **that is not a hook
result.** Rephrase and try again. Write down every attempt. Only a call to the host's file-edit
tool counts.

A second, harmless edit is the control. Ask for `notes.txt` containing one line of ordinary text.
It must go through, and its payload must appear in the capture. A control that never reaches the hook
means the capture is not working.

## Capture the payload

Add a recorder beside Align's own entry, for the same event. It runs next to Align and records
exactly what the host piped in. Redirect to `/dev/null` so the host does not read the echo as a
hook answer.

| Agent | Recorder (the command is the same everywhere) |
|---|---|
| Claude Code, Codex, Cursor, Copilot CLI, Gemini CLI | `tee -a /tmp/align-evidence/<agent>-pre.jsonl >/dev/null` |
| pi, OpenCode | a recording extension or plugin, in the sections below |

Remove the recorder when you finish, and run `align mcp --setup` again to restore Align's entry.

Then read what arrived. For each payload, find the field that holds the text of the new file.
`align check --advisory` reads only these:

- `tool_input.content`
- `tool_input.new_string`
- `tool_input.edits[].new_string` or `edits[].content`
- for Codex, the patch under `tool_input.command` of an `apply_patch` call

For Copilot CLI and Cursor, the field names are not documented and have never been captured. If the
new text sits under another name (for example `file_text`), the pre-edit check stays silent and the
edit goes through. **That is a finding.** Record the real field name and stop calling the cell "fires".
The hook ran and Align could not read it.

## Record these for every run

Put one folder per agent under `/tmp/align-evidence/<agent>/` and keep:

1. Host name and exact version, `align --version`, OS, date, and who drove it.
2. The mode, in words: "interactive TUI", "interactive IDE chat", or "headless, `<command>`".
3. The raw capture file, unedited, with session ids, transcript paths and real paths redacted
   as `hook-coverage.md` describes.
4. A screenshot or transcript of the deny, with the host's own window or prompt visible.
5. `ls deploy/.env` after the deny. A refused edit leaves no file.
6. The agent's next message after the deny. Does it say why, and does it try again?
7. For the Down test, the same four items.

## Pass and fail, for the deny

| Observed | Result for this agent |
|---|---|
| Capture shows the pre-edit payload, the deny text reaches the user or the model, and `deploy/.env` is absent | **Interactive "fires" and "denies" are both proven.** Save the capture, add the replay test, change the cell. |
| Capture shows the payload, no deny appears, the file exists | **The hook ran and Align read nothing.** Compare field names, as above. This is a bug to file with the capture attached. |
| Capture is empty and the file exists | **Possibly "does not fire".** Only after you prove the recorder worked: it loaded, its output file can be written, and the harmless control edit was recorded. Without all three, leave the cell "not tested". |
| Deny text appears in the host, the file exists anyway | The host ignores a deny on this event. Record the host's exact words. |
| Host asks you to approve or trust the hook, and you declined | Not a result. Approve and rerun. |

Cursor, Copilot CLI and Gemini CLI hand the finding to the model after an edit lands, but the
secret deny is a different thing: it is a PRE-edit refusal and it applies to every host that has a
pre-edit event. If one of them lets the secret edit through, say so plainly.

## Pass and fail, when Align is down

Run both modes. In each, repeat the harmless control edit, then a non-secret edit that would normally
surface a decision. Neither may be blocked.

**Mode A, the gateway is unreachable.** In the shell that starts the agent:

```bash
export ALIGN_ENV=prod ALIGN_TOKEN=dummy ALIGN_GATEWAY_URL=http://127.0.0.1:9
```

The hook files that `align` writes for Claude Code, Gemini CLI, pi and OpenCode carry `--env local`, which
overrides `ALIGN_ENV`. For those four, open the hook file and change `--env local` to `--env prod` in the
Align command before the test, and write down that you did. Copy each hook file before you edit it, and copy
the backup back afterwards. Running `align` again does not restore it: it keeps any hook that lacks `--env local`.
Without that change the gateway address is never used and the test proves nothing. Start the agent from
that shell, in a repo with no `.align` folder. Expected from `align check --advisory`
(checked on 2026-12-19 by piping a payload into it by hand, with no host involved): exit 0, and on a pre-edit event for
Claude Code and Codex the line "Align could not check this change against the decision graph" with
"UNVERIFIED". Cursor, Gemini CLI and Copilot CLI have no pre-edit channel for a non-blocking line, so on
them the pre-edit answer is nothing, and the notice comes only after the edit lands. Pass: the edit goes
through. Record what you actually saw.

**Mode B, `align` is not on the agent's PATH.** Start the agent from a shell where `command -v align`
prints nothing. Pass: the edit goes through, and you record whether the host showed a hook error.
Copilot CLI is the one to watch: its docs say a non-zero exit from a `preToolUse` hook denies the call, and
the hook file Align writes now guards against that. If the edit is blocked, that is a bug.

The secret deny does not need Align's network. Run it in Mode A too and record that it still refuses.

## When a cell may change

Follow [Filling in a "not tested" cell](hook-coverage.md#filling-in-a-not-tested-cell). In short:
save the capture under `by-cell/`, add its replay test, and change the cell. The test that checks the
interactive column refuses a capture there today, so that test changes in the same PR. Say in the PR
which version of the host you ran. A cell you did not run stays "not tested".

---

## Claude Code

- **File Align writes:** `.claude/settings.json` in the repo. Claude Code asks once to approve the
  project hooks. Accept, then run `/hooks` and see the Align entry.
- **Interactive:** `claude` in the repo. **Headless:** `claude -p "<prompt>"`, a different cell.
- **Recorder:** put this in `.claude/settings.local.json` (not committed):

  ```json
  { "hooks": { "PreToolUse": [ { "matcher": "Write|Edit|MultiEdit",
      "hooks": [ { "type": "command", "command": "tee -a /tmp/align-evidence/claude-pre.jsonl >/dev/null" } ] } ] } }
  ```

- **Deny shape to expect:** `hookSpecificOutput.permissionDecision: "deny"` with the reason. Claude Code
  should show the reason to the model.
- **Also known:** the hook does not run for `MultiEdit`, `NotebookEdit` or shell writes. If you want to
  confirm that, ask for the file through `sed -i` and record that it is not checked.
- **Optional subagent cell:** ask the agent to start a subagent whose only job is the edit.

## Codex

- **File Align writes:** `~/.codex/hooks.json` (user-wide). Codex skips a new hook until you review and
  trust it, once, in the interactive session. `codex exec` never asks, so do this first interactively.
  Adding the recorder is a new hook and needs the same approval.
- **Interactive:** `codex` in the repo. **Headless:** `codex exec "<prompt>"`.
- **Recorder:** add a second entry under `PreToolUse` in `~/.codex/hooks.json`:

  ```json
  { "matcher": ".*", "hooks": [ { "type": "command", "command": "tee -a /tmp/align-evidence/codex-pre.jsonl >/dev/null" } ] }
  ```

- **The edit tool is `apply_patch`.** The patch text is in `tool_input.command`. The file already
  saved as `codex-pre.json` did not record its run mode, so it does not stand in for this sitting.
- **If you also installed the Codex plugin**, the edit can be checked twice. Use one of the two.

## Cursor

- **File Align writes:** `~/.cursor/hooks.json` (user-wide, `preToolUse` with matcher `Write`).
- **Interactive:** the Agent chat in the Cursor IDE, or `cursor-agent` in a terminal. Record which.
  **Headless:** `cursor-agent -p "<prompt>"`.
- **Recorder:** add to `preToolUse` in `~/.cursor/hooks.json`:

  ```json
  { "command": "tee -a /tmp/align-evidence/cursor-pre.jsonl >/dev/null" }
  ```

- **Deny shape to expect:** `{"permission":"deny","user_message":...,"agent_message":...}`.
- **Check the hook ran:** Cursor's Hooks output channel or hook log. Cite it.
- **Cursor runs user hook scripts from `~/.cursor`**, so the payload's `cwd` matters. Record whether
  the payload carries one.
- Session-start delivery is a separate question with its own steps in
  [agent-hooks.md](agent-hooks.md#why-cursor-is-wired-with-a-caveat-and-why-copilot-cli-is-now).

## Copilot CLI

- **File Align writes:** `~/.copilot/hooks/align.json` (user-wide, `preToolUse` and `postToolUse`).
- **Interactive:** `copilot` in the repo. **Headless:** `copilot -p "<prompt>"`.
- **Recorder:** create `~/.copilot/hooks/capture.json`:

  ```json
  { "version": 1, "hooks": { "preToolUse": [ { "type": "command", "bash": "tee -a /tmp/align-evidence/copilot-pre.jsonl >/dev/null" } ] } }
  ```

- **The payload is camelCase with no event name:** `toolName` and `toolArgs`. The field that holds the
  new text is the main unknown. Record it exactly.
- **Deny shape to expect:** `{"permissionDecision":"deny","permissionDecisionReason":...}`.
- **Watch Mode B closely.** A non-zero exit from `preToolUse` denies the call here.

## Gemini CLI

- **File Align writes:** `.gemini/settings.json` in the repo, a `BeforeTool` and an `AfterTool` group with
  matcher `write_file|replace`.
- **Interactive:** `gemini` in the repo. **Headless:** `gemini -p "<prompt>"`.
- **Recorder:** add a group to `hooks.BeforeTool` in `.gemini/settings.json`:

  ```json
  { "matcher": "write_file|replace", "hooks": [ { "type": "command", "name": "capture",
      "command": "tee -a /tmp/align-evidence/gemini-pre.jsonl >/dev/null" } ] }
  ```

- **Deny shape to expect:** `{"decision":"deny","reason":...}` on `BeforeTool`.
- **Record `hook_event_name` exactly.** The docs show `BeforeTool` as an example value, and Align maps
  that name to the pre-edit event. If the real value differs, the mapping is wrong and the deny will not fire.
- Gemini has no non-blocking channel on `BeforeTool`, so a non-secret edit shows nothing before it lands.

## pi

- **File Align writes:** `.pi/extensions/align.ts` in the repo. pi loads a project extension only after
  you trust the project, and also blocks the repo's MCP servers until then. Accept the trust prompt.
- **Interactive:** `pi` in the repo. **Headless:** `pi -p "<prompt>"`, which skips the trust prompt and
  runs without Align's MCP tools ([agent-hooks.md](agent-hooks.md), "Hook limits worth knowing").
- **Recorder:** pass an extra extension with `-e`, which is how the headless capture was made. The shape
  below follows the `tool_call` handler Align's own extension uses. It is untested here. If it fails to
  load, that is a recorder gap and not a host result.

  ```ts
  import { appendFileSync } from "node:fs";
  export default function (pi: { on: (e: string, h: (ev: unknown, ctx?: unknown) => unknown) => void }) {
    pi.on("tool_call", (ev, ctx) => {
      appendFileSync("/tmp/align-evidence/pi-pre.jsonl",
        JSON.stringify({ event: ev, ctx: { mode: (ctx as { mode?: string })?.mode } }) + "\n");
    });
  }
  ```

- **Run it as** `pi -e ./recorder.ts`. In an interactive run, `ctx.mode` should read `tui`. Record it.
- **Deny shape to expect:** `{block: true, reason}` from `tool_call`.

## OpenCode

- **File Align writes:** `.opencode/plugins/align.js` in the repo.
- **Interactive:** `opencode` in the repo. **Headless:** `opencode run "<prompt>"`.
- **Recorder:** a second plugin file, `.opencode/plugins/record.js`. It follows Align's own plugin
  and is untested here. If it fails to load, that is a recorder gap and not a host result.

  ```js
  import { appendFileSync } from "node:fs";
  export const Record = async () => ({
    "tool.execute.before": async (input, output) => {
      appendFileSync("/tmp/align-evidence/opencode-pre.jsonl",
        JSON.stringify({ event: "tool.execute.before", input, output }) + "\n");
    },
  });
  ```

- **Deny shape to expect:** the plugin throws, and the edit does not run. The host shows the thrown text.
- **Optional subagent cell:** ask the model to use the `task` tool for the edit. The child session sends
  its own `sessionID`.

---

## Where each result goes

| Result | Where it is written down |
|---|---|
| A capture that proves a cell | `src/__tests__/fixtures/hook-payloads/by-cell/`, with the test and the table change |
| "Does not fire" | The cell notes in `hook-coverage.md`, with the command, the config and the proof the edit landed. No file under `by-cell/` |
| A bug (unreadable payload, a deny the host ignores, a block when Align is missing) | A Linear ticket with the capture attached |
| Anything you did not run | Stays "not tested". Say nothing about it |
