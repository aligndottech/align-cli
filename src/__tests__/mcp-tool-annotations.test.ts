import { describe, expect, it } from 'vitest';

import { TOOL_SCHEMAS, toolSchemasFor } from '../commands/mcp.js';
import type { EnvironmentConfig } from '../lib/config';

/**
 * Every MCP tool this server publishes must say whether it is read-only, so a
 * client can tell `align_ask` from `align_capture` without a hand-maintained list.
 *
 * Why it matters concretely: AlignBench's align arm runs this server under the Claude Agent
 * SDK with `permissionMode: 'bypassPermissions'`, and the SDK's `allowedTools` does NOT gate
 * MCP tools (measured: 374 MCP calls in a run whose allowedTools held only Read/Grep/Glob).
 * The only safe way to deny the write tools is to DERIVE the deny list from annotations. A
 * consumer that has to hardcode which tools write is the "allowlist entry is a lie" shape in
 * architecture-boundaries.md - it goes stale the first time a tool is added.
 *
 * The classification mirrors connectors/mcp-align/src/mcpServer.ts, which is the canonical
 * vocabulary (READS / WRITES_ADDITIVE). There, exactly four tools write: rate_conflict,
 * check_drift, capture, connect. This server exposes two of them.
 *
 * Test List:
 * - every tool carries a boolean readOnlyHint (no tool unannotated - the fail-closed property)
 * - the write tools are annotated as writes: align_capture, and align_check_drift
 * - the read tools are annotated as reads: align_ask, and align_search
 * - the write set is exactly those two, so a new tool cannot be added unclassified
 * - The timeline trio added three tools. All are READS, so WRITE_TOOLS below is
 *   deliberately UNCHANGED - this suite going green on an unedited write set is the proof
 *   that the new tools were classified, not that the assertion was loosened to fit them.
 * - toolSchemasFor's description rewriting preserves annotations in both modes
 */

// align_backlog creates issues in the user's own tracker, but only on a confirm that carries a plan token from a call that created nothing; it deletes nothing.
// L3 added align_backfill: it records a window and starts an import, so it is a write.
// L5 added align_sync: its "run" action starts a background refresh, so it is a write too.
// L4 added align_scope: its "set" action changes what the next sync reads. LM added align_mark: it records a judgement in the local graph. L9 added align_share: it writes and replaces a pending-share file (it never sends). align_share_status was added: once the user has approved in a browser it completes the share, which writes to the team graph (additively, so not destructive). Archive and restore were added: each changes a decision's status on the team graph.
const WRITE_TOOLS = ['align_archive_decision', 'align_backfill', 'align_backlog', 'align_capture', 'align_check_drift', 'align_mark', 'align_restore_decision', 'align_scope', 'align_share', 'align_share_status', 'align_sync'] as const;

const localEnv = { mode: 'local-embedded', gatewayUrl: '', localDbPath: '/tmp/x.db' } as unknown as EnvironmentConfig;
const cloudEnv = { mode: 'auth', gatewayUrl: 'https://api.align.tech', authToken: 't' } as unknown as EnvironmentConfig;

describe('MCP tool read-only annotations', () => {
  it('publishes a boolean readOnlyHint on every tool', () => {
    // Positive control: there are tools to assert about at all.
    expect(TOOL_SCHEMAS.length).toBeGreaterThan(4);
    const unannotated = TOOL_SCHEMAS.filter(
      (t) => typeof t.annotations?.readOnlyHint !== 'boolean',
    ).map((t) => t.name);
    expect(
      unannotated,
      'every tool must declare readOnlyHint, or a deriving client cannot tell reads from writes',
    ).toEqual([]);
  });

  it('annotates align_capture as a write', () => {
    const t = TOOL_SCHEMAS.find((x) => x.name === 'align_capture');
    expect(t?.annotations?.readOnlyHint).toBe(false);
  });

  it('annotates align_check_drift as a write', () => {
    const t = TOOL_SCHEMAS.find((x) => x.name === 'align_check_drift');
    expect(t?.annotations?.readOnlyHint).toBe(false);
  });

  it('annotates align_ask as read-only', () => {
    const t = TOOL_SCHEMAS.find((x) => x.name === 'align_ask');
    expect(t?.annotations?.readOnlyHint).toBe(true);
  });

  it('annotates align_search as read-only', () => {
    const t = TOOL_SCHEMAS.find((x) => x.name === 'align_search');
    expect(t?.annotations?.readOnlyHint).toBe(true);
  });

  it('classifies exactly the known write tools, so a new tool cannot arrive unclassified', () => {
    const writes = TOOL_SCHEMAS.filter((t) => t.annotations?.readOnlyHint === false)
      .map((t) => t.name)
      .sort();
    expect(writes).toEqual([...WRITE_TOOLS].sort());
  });

  it.each([
    ['local-embedded', localEnv],
    ['cloud', cloudEnv],
  ])('preserves annotations through the %s description rewrite', (_label, env) => {
    for (const tool of toolSchemasFor(env)) {
      expect(
        typeof tool.annotations?.readOnlyHint,
        `${tool.name} lost its annotation in the rewrite`,
      ).toBe('boolean');
    }
  });
});
