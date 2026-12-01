# Contributing to Align CLI

Thanks for your interest in improving the Align CLI. It is MIT-licensed and
contributions are welcome.

## Getting started

```bash
git clone https://github.com/aligndottech/align-cli
cd align-cli
npm install            # uses npm (package-lock.json), NOT pnpm
npm run dev -- --help  # run the CLI from source
```

Node 22.19 or newer is required, because the agent engine (`@earendil-works/pi-*`) needs it. The local graph
uses `node:sqlite`, which is unflagged from 22.13, with `DatabaseSync.isTransaction` from 22.16.

## Before you open a PR

Run the full local gate:

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # eslint
npm test            # vitest
npm run build       # tsc -> dist/
```

All four must pass. Tests are run with coverage in CI against a ratchet floor, so
add tests for new behaviour - the suite drives RED -> GREEN -> REFACTOR (test the
public behaviour, mock only at module/network boundaries).

## Conventions

- **Package manager:** `npm` only. Do not introduce a `pnpm-lock.yaml`.
- **Commits:** conventional-commit style (`fix:`, `feat:`, `test:`, `docs:`, ...).
  Releases are automated from the commit history.
- **No em-dashes** in code comments or docs - use a regular hyphen or " - ".
- **Don't publish manually.** Publishing is gated on a `v*` git tag.

## What lives where

- This repo is the open-source CLI + MCP server.
- The connector SDK (read-only fetchers + transport) lives in
  [`align-connector-sdk`](https://github.com/aligndottech/align-connector-sdk).
- The hosted decision graph + relationship detection is a separate commercial
  gateway and is not in this repo.

## The free and paid line: single-player free, multiplayer paid

The open-source CLI is **single-player**: one person, every repo and source their own tokens
reach, with program rules included. The paid product is **multiplayer**: scopes across people,
owners, tool doors, hosted cross-tool detection and the audit trail.

A CLI pull request that adds multi-person scope or owners is out of bounds. Reject it, or move
the idea to the hosted product. (Decided by Tom, 30 Nov 2026.)

## Reporting bugs / security

- Bugs: open an issue with the version (`align --version`), OS, and Node version.
- Security: see [SECURITY.md](./SECURITY.md) - please report privately, not as a
  public issue.
