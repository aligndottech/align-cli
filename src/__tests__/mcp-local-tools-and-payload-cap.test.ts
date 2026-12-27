import { describe, expect, it, vi } from 'vitest';
import type { EnvironmentConfig } from '../lib/config.js';

vi.mock('../lib/usage-telemetry.js', () => ({ recordFunnelStage: vi.fn().mockResolvedValue(true) }));

import { createCallToolHandler, dispatchTool, TOOL_SCHEMAS, toolSchemasFor } from '../commands/mcp.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import {
  boundMcpResult,
  boundText,
  MAX_DETAIL_TEXT_CHARS,
  MAX_LIST_SUMMARY_CHARS,
  safeSliceEnd,
} from '../lib/mcp-payload-cap.js';
import {
  DECISION_RATIONALE_TOOL,
  DECISION_TIMELINE_TOOL,
  shapeDecisionRationale,
  shapeTopicTimeline,
  TOPIC_TIMELINE_TOOL,
} from '../lib/mcp-timeline-tools.js';

type Client = Parameters<typeof dispatchTool>[2];

const localEnv = {
  mode: 'local-embedded',
  gatewayUrl: '',
  authToken: null,
  tenantId: null,
  localDbPath: ':memory:',
} as unknown as EnvironmentConfig;

const cloudEnv = {
  mode: 'auth',
  gatewayUrl: 'https://api.align.tech',
  authToken: 't',
  tenantId: 'tenant-1',
} as unknown as EnvironmentConfig;

describe('per-mode tools/list filtering in toolSchemasFor', () => {
  it('omits cloud-only align_get_decision_timeline from local-embedded tools/list', () => {
    const localNames = toolSchemasFor(localEnv).map((t) => t.name);
    expect(localNames).not.toContain(DECISION_TIMELINE_TOOL);
    expect(localNames).toContain(TOPIC_TIMELINE_TOOL);
    expect(localNames).toContain(DECISION_RATIONALE_TOOL);
    // Also omitted locally: archive and restore, which need a team graph.
    expect(localNames).not.toContain('align_archive_decision');
    expect(localNames).not.toContain('align_restore_decision');
    expect(localNames).toHaveLength(TOOL_SCHEMAS.length - 3);
  });

  it('keeps align_get_decision_timeline in cloud tools/list while omitting local-only tools', () => {
    const cloudNames = toolSchemasFor(cloudEnv).map((t) => t.name);
    expect(cloudNames).toContain(DECISION_TIMELINE_TOOL);
    expect(cloudNames).not.toContain('align_mark');
    expect(cloudNames).not.toContain('align_share');
    expect(cloudNames).not.toContain('align_share_status');
  });

  it('leaves no local tool description naming an unregistered align_ tool or warning about local unavailability', () => {
    const localTools = toolSchemasFor(localEnv);
    const localRegistered = new Set(localTools.map((t) => t.name));
    for (const tool of localTools) {
      expect(tool.description, tool.name).not.toMatch(/not available in local mode/i);
      const referenced = tool.description.match(/align_[a-z_]+/g) ?? [];
      expect(
        referenced.filter((name) => !localRegistered.has(name)),
        `${tool.name} referenced unregistered local tool(s)`,
      ).toEqual([]);
    }
  });

  it('keeps the decision-timeline disambiguation sentence in cloud mode', () => {
    const cloudTopic = toolSchemasFor(cloudEnv).find((t) => t.name === TOPIC_TIMELINE_TOOL);
    const localTopic = toolSchemasFor(localEnv).find((t) => t.name === TOPIC_TIMELINE_TOOL);
    expect(cloudTopic?.description).toContain(DECISION_TIMELINE_TOOL);
    expect(localTopic?.description).not.toContain(DECISION_TIMELINE_TOOL);
  });

  it('still surfaces the honest local-mode error on a direct dispatchTool call to align_get_decision_timeline', async () => {
    const localClient = createGatewayClient(localEnv);
    try {
      await expect(
        dispatchTool(DECISION_TIMELINE_TOOL, { decision_id: 'd-1' }, localClient, localEnv),
      ).rejects.toThrow(/is not available in local mode/);
      await expect(
        dispatchTool(DECISION_TIMELINE_TOOL, { decision_id: 'd-1' }, localClient, localEnv),
      ).rejects.not.toThrow(/Unknown tool/);
      await expect(
        dispatchTool(DECISION_TIMELINE_TOOL, {}, localClient, localEnv),
      ).rejects.toThrow(/requires "decision_id"/);
    } finally {
      (localClient as unknown as { close?: () => void }).close?.();
    }
  });
});

describe('boundText and safeSliceEnd', () => {
  it('returns strings at or under the cap byte-for-byte unchanged', () => {
    const short = 'Short decision summary.';
    const exact = 'a'.repeat(MAX_LIST_SUMMARY_CHARS);
    expect(boundText(short, MAX_LIST_SUMMARY_CHARS, { decisionId: 'd-1' })).toBe(short);
    expect(boundText(exact, MAX_LIST_SUMMARY_CHARS, { decisionId: 'd-1' })).toBe(exact);
  });

  it('bounds oversized text on a clean boundary with an explicit drill-down notice when decisionId is given', () => {
    const words = 'connection pooling keeps sockets bounded under load. '.repeat(60);
    const bounded = boundText(words, MAX_LIST_SUMMARY_CHARS, { decisionId: 'dec-42' });
    expect(bounded.length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(bounded).toMatch(/\.\.\. \[truncated \d+ chars; call align_get_decision_rationale with decision_id "dec-42" for full text\]$/);
    // Cut landed cleanly on whitespace, not mid-word inside "connection" or "bounded".
    const prefix = bounded.slice(0, bounded.indexOf('... [truncated '));
    expect(words.startsWith(prefix)).toBe(true);
    expect(/\s/.test(words[prefix.length] ?? '')).toBe(true);
  });

  it('uses a self-contained truncation notice without a tool pointer when decisionId is omitted', () => {
    const huge = 'line of architecture doc\n'.repeat(1200);
    const bounded = boundText(huge, MAX_DETAIL_TEXT_CHARS);
    expect(bounded.length).toBeLessThanOrEqual(MAX_DETAIL_TEXT_CHARS);
    expect(bounded).toMatch(/\.\.\. \[truncated \d+ chars\]$/);
    expect(bounded).not.toContain('align_get_decision_rationale');
  });

  it('never splits a UTF-16 surrogate pair at any alignment offset', () => {
    for (const prefixPad of ['', 'x']) {
      const emojiText = `${prefixPad}${'🚀'.repeat(2000)}`;
      const bounded = boundText(emojiText, MAX_LIST_SUMMARY_CHARS, { decisionId: 'emoji-1' });
      expect(bounded.length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
      expect(bounded.isWellFormed()).toBe(true);
      expect(JSON.parse(JSON.stringify({ summary: bounded })).summary).toBe(bounded);
    }
    // Direct boundary test: high surrogate at index 1, low surrogate at index 2.
    expect(safeSliceEnd('a🚀b', 2)).toBe(1);
    expect(safeSliceEnd('a🚀b', 3)).toBe(3);
  });

  it('escapes quotes in decisionId and falls back cleanly for malformed decisionId values', () => {
    const long = 'x'.repeat(MAX_LIST_SUMMARY_CHARS + 500);
    const quoted = boundText(long, MAX_LIST_SUMMARY_CHARS, { decisionId: 'id-"quoted"' });
    expect(quoted.length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(quoted).toContain('decision_id "id-\\"quoted\\""');

    const multilineId = boundText(long, MAX_LIST_SUMMARY_CHARS, { decisionId: 'bad\nid' });
    expect(multilineId).toMatch(/\.\.\. \[truncated \d+ chars\]$/);
    expect(multilineId).not.toContain('decision_id');

    // Tiny cap smaller than the notice itself falls back to a safe prefix slice.
    expect(boundText('a🚀b🚀c', 2)).toBe('a');
  });

  it('leaves non-object payloads, missing arrays, and unaffected tools untouched by reference', () => {
    expect(boundMcpResult('align_ask', null)).toBeNull();
    expect(boundMcpResult('align_ask', 'raw')).toBe('raw');
    const noResults = { count: 0 };
    expect(boundMcpResult('align_ask', noResults)).toBe(noResults);
    const shortPayload = { results: [null, { id: 'd1', summary: 'short' }] };
    expect(boundMcpResult('align_ask', shortPayload)).toBe(shortPayload);
    const driftPayload = { decisionId: 'd1', score: 0.9, drifted: false };
    expect(boundMcpResult('align_check_drift', driftPayload)).toBe(driftPayload);
  });
});

describe('MCP tool payload bounding through createCallToolHandler', () => {
  async function invoke(
    name: string,
    args: Record<string, unknown>,
    client: Partial<Client>,
    env: EnvironmentConfig = localEnv,
  ): Promise<{ text: string; parsed: Record<string, unknown> }> {
    const handler = createCallToolHandler(client as unknown as Client, env);
    const res = await handler({ params: { name, arguments: args } });
    const text = res.content[0]!.text;
    expect(text.isWellFormed()).toBe(true);
    return { text, parsed: JSON.parse(text) as Record<string, unknown> };
  }

  it.each([
    ['align_ask', { question: 'pooling' }],
    ['align_search', { query: 'pooling' }],
  ])('%s caps oversized summaries with drill-down pointer, preserves late commit reason extraction, and leaves short rows untouched', async (toolName, args) => {
    const shortRow = {
      id: 'short-1',
      title: 'Short decision',
      summary: 'Keep pool size at 20.',
      platform: 'docs',
    };
    const lateReasonSummary = [
      'fix(db): enforce idle timeout\n\n',
      'Migration rollout detail for worker services and telemetry dashboards.\n'.repeat(35),
      '\nWhy: We enforce a 30s idle timeout because stale sockets caused silent connection drops.\n\n',
      'Extra rollout log line for database connection pooling.\n'.repeat(300),
      '\nAuthor: Dev <dev@example.com>\n\nDate: 2026-10-01T12:00:00Z\n\nURL: https://github.com/o/r/commit/1111111111111111111111111111111111111111',
    ].join('');
    const bigRow = {
      id: 'big-1',
      title: 'fix(db): enforce idle timeout',
      summary: lateReasonSummary,
      platform: 'git',
      source_url: 'https://github.com/o/r/commit/1111111111111111111111111111111111111111',
    };
    const originalCopy = { ...bigRow };

    const client = {
      searchDecisions: vi.fn().mockResolvedValue({
        results: [shortRow, bigRow],
        count: 2,
        strategy: 'semantic',
      }),
    };

    const { parsed } = await invoke(toolName, args, client);
    const results = parsed['results'] as Array<Record<string, unknown>>;
    expect(results).toHaveLength(2);
    // Input object was not mutated.
    expect(bigRow.summary).toBe(originalCopy.summary);
    // Short row summary is byte-for-byte unchanged.
    expect(results[0]!['summary']).toBe('Keep pool size at 20.');
    // Oversized row summary is bounded with pointer to align_get_decision_rationale.
    const bigSummary = results[1]!['summary'] as string;
    expect(bigSummary.length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(bigSummary).toContain(DECISION_RATIONALE_TOOL);
    expect(bigSummary).toContain('decision_id "big-1"');
    // Reason extraction ran BEFORE truncation, so the late Why: sentence survived intact.
    expect(results[1]!['reason']).toBe(
      'We enforce a 30s idle timeout because stale sockets caused silent connection drops.',
    );
  });

  it('keeps an 8-hit align_ask with 100 KB summaries comfortably under 16 KB on the wire', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({
      id: `doc-${i}`,
      title: `Oversized doc ${i}`,
      summary: `Section ${i}: `.concat('architecture rule text for backend workers. '.repeat(2500)),
      platform: 'docs',
    }));
    const client = {
      searchDecisions: vi.fn().mockResolvedValue({ results: rows, count: rows.length, strategy: 'semantic' }),
    };

    const { text, parsed } = await invoke('align_ask', { question: 'architecture' }, client);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(16_000);
    const out = parsed['results'] as Array<Record<string, unknown>>;
    expect(out).toHaveLength(8);
    for (const row of out) {
      expect(String(row['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
      expect(String(row['summary'])).toContain(String(row['id']));
    }
  });

  it('bounds oversized summaries in align_get_related_decisions with drill-down pointers', async () => {
    const client = {
      searchDecisions: vi.fn().mockResolvedValue({
        results: [
          { id: 'rel-1', title: 'Pool guide', summary: 'Pool rule detail. '.repeat(500) },
          { id: 'rel-2', title: 'Short rule', summary: 'Keep it brief.' },
        ],
        count: 2,
        strategy: 'semantic',
      }),
    };

    const { parsed } = await invoke('align_get_related_decisions', { file_path: 'src/db/pool.ts' }, client);
    const rows = parsed['results'] as Array<Record<string, unknown>>;
    expect(String(rows[0]!['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(String(rows[0]!['summary'])).toContain('decision_id "rel-1"');
    expect(rows[1]!['summary']).toBe('Keep it brief.');
  });

  it('bounds oversized summaries in align_check_alignment relevant_decisions and conflicts', async () => {
    const huge = 'Detailed ADR rule explaining retry limits. '.repeat(600);
    const client = {
      checkAlignment: vi.fn().mockResolvedValue({
        status: 'conflicting',
        confidence: 0.92,
        relevant_decisions: [
          { id: 'd-big', title: 'ADR-42', summary: huge, similarity: 0.9 },
          { id: 'd-small', title: 'ADR-43', summary: 'Short rule.', similarity: 0.8 },
        ],
        conflicts: [
          {
            decision_id: 'd-big',
            title: 'ADR-42',
            summary: huge,
            reason: 'Retries exceed 3 attempts.',
            severity: 'warning',
          },
        ],
        message: 'Conflicts with 1 existing decision.',
      }),
    };

    const { parsed } = await invoke('align_check_alignment', { diff: '+maxRetries = 99' }, client);
    const relevant = parsed['relevant_decisions'] as Array<Record<string, unknown>>;
    const conflicts = parsed['conflicts'] as Array<Record<string, unknown>>;
    expect(String(relevant[0]!['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(String(relevant[0]!['summary'])).toContain('decision_id "d-big"');
    expect(relevant[1]!['summary']).toBe('Short rule.');
    expect(String(conflicts[0]!['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(String(conflicts[0]!['summary'])).toContain('decision_id "d-big"');
    expect(conflicts[0]!['reason']).toBe('Retries exceed 3 attempts.');
  });

  it('bounds nested summaries in align_get_conflicts and align_get_impact', async () => {
    const huge = 'Long stored text. '.repeat(500);
    const conflictsClient = {
      getConflicts: vi.fn().mockResolvedValue({
        links: [
          {
            id: 'lnk-1',
            relation: 'conflicts_with',
            from_decision: { id: 'd-a', title: 'A', summary: huge },
            to_decision: { id: 'd-b', title: 'B', summary: 'short' },
          },
        ],
        conflict_count: 1,
      }),
    };
    const impactClient = {
      getImpact: vi.fn().mockResolvedValue({
        dependencies: [{ id: 'dep-1', title: 'Dep', summary: huge }],
        impact: [{ id: 'imp-1', title: 'Imp', summary: 'tiny' }],
      }),
    };

    const conflictsRes = await invoke('align_get_conflicts', {}, conflictsClient, cloudEnv);
    const link = (conflictsRes.parsed['links'] as Array<Record<string, Record<string, unknown>>>)[0]!;
    expect(String(link['from_decision']!['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(String(link['from_decision']!['summary'])).toContain('decision_id "d-a"');
    expect(link['to_decision']!['summary']).toBe('short');

    const impactRes = await invoke('align_get_impact', { decision_id: 'd-1' }, impactClient, cloudEnv);
    const deps = impactRes.parsed['dependencies'] as Array<Record<string, unknown>>;
    const imp = impactRes.parsed['impact'] as Array<Record<string, unknown>>;
    expect(String(deps[0]!['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(String(deps[0]!['summary'])).toContain('decision_id "dep-1"');
    expect(imp[0]!['summary']).toBe('tiny');
  });

  it('bounds oversized echoed summary in align_capture and event summaries in align_get_decision_timeline', async () => {
    const huge = 'Long captured decision body line.\n'.repeat(200);
    const captureClient = {
      captureDecision: vi.fn().mockResolvedValue({
        id: 'cap-1',
        title: 'Long capture',
        summary: huge,
        platform: 'cli',
      }),
    };
    const capRes = await invoke('align_capture', { input: huge }, captureClient, localEnv);
    expect(String(capRes.parsed['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(String(capRes.parsed['summary'])).toContain('decision_id "cap-1"');

    const timelineClient = {
      getDecisionTimeline: vi.fn().mockResolvedValue({
        decision_id: 'd-hist',
        events: [{ type: 'updated', summary: huge }],
      }),
    };
    const tlRes = await invoke(DECISION_TIMELINE_TOOL, { decision_id: 'd-hist' }, timelineClient, cloudEnv);
    const ev = (tlRes.parsed['events'] as Array<Record<string, unknown>>)[0]!;
    expect(String(ev['summary']).length).toBeLessThanOrEqual(MAX_LIST_SUMMARY_CHARS);
    expect(String(ev['summary'])).toContain('decision_id "d-hist"');
  });

  it('returns full 12 KB ADR verbatim in align_get_decision_rationale and caps extreme 250 KB blobs', async () => {
    const adr12k = 'ADR-042 rationale detail for pooling.\n'.repeat(320);
    expect(adr12k.length).toBeGreaterThan(10_000);
    expect(adr12k.length).toBeLessThan(MAX_DETAIL_TEXT_CHARS);

    const doc250k = 'Huge architecture handbook section line.\n'.repeat(6500);
    expect(doc250k.length).toBeGreaterThan(250_000);

    const client12k = {
      getDecision: vi.fn().mockResolvedValue({
        id: 'adr-12k',
        title: 'ADR-042',
        summary: adr12k,
        platform: 'docs',
        created_at: '2026-10-01T00:00:00Z',
      }),
    };
    const res12k = await invoke('align_get_decision_rationale', { decision_id: 'adr-12k' }, client12k);
    expect(res12k.parsed['summary']).toBe(adr12k);

    const client250k = {
      getDecision: vi.fn().mockResolvedValue({
        id: 'doc-250k',
        title: 'Handbook',
        summary: doc250k,
        platform: 'docs',
        created_at: '2026-10-01T00:00:00Z',
        decision_json: {
          rationale: 'Because '.repeat(4000),
          context: 'Context detail '.repeat(3000),
        },
      }),
    };
    const res250k = await invoke('align_get_decision_rationale', { decision_id: 'doc-250k' }, client250k, cloudEnv);
    const sum = String(res250k.parsed['summary']);
    const rat = String(res250k.parsed['rationale']);
    const ctx = String(res250k.parsed['context']);
    expect(sum.length).toBeLessThanOrEqual(MAX_DETAIL_TEXT_CHARS);
    expect(sum).toMatch(/\.\.\. \[truncated \d+ chars\]$/);
    expect(sum).not.toContain(DECISION_RATIONALE_TOOL);
    expect(rat.length).toBeLessThanOrEqual(MAX_DETAIL_TEXT_CHARS);
    expect(rat).toMatch(/\.\.\. \[truncated \d+ chars\]$/);
    expect(ctx.length).toBeLessThanOrEqual(MAX_DETAIL_TEXT_CHARS);
    expect(ctx).toMatch(/\.\.\. \[truncated \d+ chars\]$/);
  });

  it('keeps align_get_topic_timeline surrogate-pair safe when emoji straddles the 280-char cut', () => {
    const emojiSummary = `a${'🚀'.repeat(200)}`;
    const shaped = shapeTopicTimeline(
      {
        topic: 'emoji',
        count: 1,
        decisions: [
          {
            id: 'd-e',
            title: 'Emoji doc',
            summary: emojiSummary,
            platform: 'docs',
            created_at: '2026-10-01T00:00:00Z',
          },
        ],
      },
      'emoji',
    );
    const summary = ((shaped['decisions'] as Array<Record<string, unknown>>)[0]!['summary'] as string);
    expect(summary.length).toBeLessThanOrEqual(280);
    expect(summary.isWellFormed()).toBe(true);
    expect(summary.endsWith('...')).toBe(true);
  });

  it('bounds direct shapeDecisionRationale calls on extreme summaries without affecting short ones', () => {
    const short = shapeDecisionRationale(
      { id: 's1', title: 'T', summary: 'Short.', created_at: '2026-10-01T00:00:00Z' },
      's1',
    );
    expect(short['summary']).toBe('Short.');

    const huge = shapeDecisionRationale(
      { id: 'b1', title: 'T', summary: '🚀'.repeat(15_000), created_at: '2026-10-01T00:00:00Z' },
      'b1',
    );
    const text = String(huge['summary']);
    expect(text.length).toBeLessThanOrEqual(MAX_DETAIL_TEXT_CHARS);
    expect(text.isWellFormed()).toBe(true);
    expect(text).toMatch(/\.\.\. \[truncated \d+ chars\]$/);
  });

  it('prefers decision_id over conflict row id and never points align_get_conflicts link rows at a link id', () => {
    const conflictOut = boundMcpResult('align_check_alignment', {
      status: 'conflicting',
      conflicts: [
        {
          id: 'conflict-row-99',
          decision_id: 'dec-real-42',
          summary: 'x'.repeat(3_000),
        },
      ],
    }) as { conflicts: Array<{ summary: string }> };
    expect(conflictOut.conflicts[0]!.summary).toContain('decision_id "dec-real-42"');
    expect(conflictOut.conflicts[0]!.summary).not.toContain('conflict-row-99');

    const linksOut = boundMcpResult('align_get_conflicts', {
      links: [
        {
          id: 'link-row-77',
          summary: 'y'.repeat(3_000),
          from_decision: { id: 'dec-from-1', summary: 'z'.repeat(3_000) },
        },
      ],
    }) as { links: Array<{ summary: string; from_decision: { summary: string } }> };
    expect(linksOut.links[0]!.summary).toMatch(/\.\.\. \[truncated \d+ chars\]$/);
    expect(linksOut.links[0]!.summary).not.toContain('link-row-77');
    expect(linksOut.links[0]!.from_decision.summary).toContain('decision_id "dec-from-1"');

    const timelineOut = boundMcpResult('align_get_decision_timeline', {
      id: 'dec-root-10',
      events: [
        { id: 'evt-row-1', summary: 'a'.repeat(3_000) },
        { id: 'evt-row-2', decision_id: 'dec-pred-9', summary: 'b'.repeat(3_000) },
      ],
    }) as { events: Array<{ summary: string }> };
    expect(timelineOut.events[0]!.summary).toContain('decision_id "dec-root-10"');
    expect(timelineOut.events[0]!.summary).not.toContain('evt-row-1');
    expect(timelineOut.events[1]!.summary).toContain('decision_id "dec-pred-9"');
    expect(timelineOut.events[1]!.summary).not.toContain('evt-row-2');
  });
});
