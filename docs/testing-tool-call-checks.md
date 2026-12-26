# Try the tool-call check in five minutes

This checks that Align is asked before your coding agent writes to Linear or Jira, and that the write still goes
ahead when Align is away. What the check does, and what it sends, is in
[agent-hooks.md](agent-hooks.md#before-a-tool-call-linear-jira-and-the-like).

The steps use Claude Code and Linear. The other agents in that table follow the same steps.

## Before you start

- An Align team you can sign in to. These steps use the `preview` environment. For your normal one, leave
  `--env preview` out everywhere.
- Linear already connected to the agent as an MCP server, at its own address: `https://mcp.linear.app`. A pause stops
  calls to that address and no other. Check that your project's `.mcp.json` does not give the same server name another
  address or a command, because then the address is not known and step 3 creates the issue.
- A test team or project in Linear. **The writes are real.**
- If your version has no `--check-tool-calls` yet, run it from a checkout of this repository. The agent has to find
  the same build, so install it: `npm ci && npm run build && npm pack && npm i -g ./aligndottech-cli-*.tgz`. To go back
  to the published version: `npm i -g @aligndottech/cli@latest`.

## 1. Turn it on

```bash
align login --env preview
align mcp --check-tool-calls --env preview
```

Read what it will send, then say yes. Restart the agent. Codex also needs you to approve the hook once, inside Codex.

## 2. A write that is allowed

Ask your agent: "Create a Linear issue titled Test one in the <test team> team."

The issue appears. Align says nothing when it allows a call. If you see "Align: not checked", the call went ahead and
part or all of the check could not be done. With Jira you see that every time: only Linear is checked in full. If it says "no answer", this Align may not have the check yet.

## 3. A write that is stopped

A pause stops a call whatever level was picked, so use one here. An admin pauses Linear for the company in Align's settings. A
pause stops writes here, not reads. Then ask for another issue. The agent should say that Align stopped it, with the
reason, and no issue should appear. Switch the pause off again.

A rule about what a call says is different. It warns or stops only at the level your admin picked for Linear. With no
level picked, a match is recorded and the issue is created.

## 4. A write with Align away

Make your computer unable to find Align for a minute. This example is for `preview` on macOS or Linux. For another
environment, use the host that step 1 showed.

```bash
echo '127.0.0.1 api.preview.align.tech' | sudo tee -a /etc/hosts
```

Ask for "Test two". The issue should appear, with "Align: not checked (no answer)" in most agents. Cursor says nothing.
Then take that line out of `/etc/hosts` again, and ask for "Test three". Align answers, and the missed call is reported
to your team in the background.

## Undo

```bash
align mcp --remove
```

This takes out the tool-call check and Align's other agent entries. To keep those, delete only the hook whose command
holds `align check --tool-call` from the file step 1 named. For OpenCode and pi, delete that file: it holds nothing else. Then delete the test issues.
`align mcp --remove` also removes notes of missed calls that were not sent.
