import { describe, expect, it } from 'vitest';
import type { EnvironmentConfig } from '../lib/config';
import { instructionsFor, toolSchemasFor } from '../commands/mcp';

/**
 * Three Align MCP servers are commonly connected at once - align-prod, align-preview, and this
 * CLI running `align mcp --env local` - and their tool names are near-identical. Nothing in the
 * local server's instructions or descriptions said WHICH graph it reads, so an agent choosing
 * between them had no basis to choose, and reached for align_ask because the instructions named
 * it first.
 *
 * It then answered a question about the hosted product from a laptop's SQLite file holding four
 * seeded demo decisions, reported two unrelated hits, and went to grep. The agent was following
 * instructions correctly; the instructions were on the wrong server and did not say so.
 *
 * These pin the disambiguation the agent needs, on both sides - a fixture that only tested local
 * mode would pass against a hardcoded "local" string.
 */

const localEnv = { mode: 'local-embedded', gatewayUrl: '', localDbPath: '/tmp/x.db' } as unknown as EnvironmentConfig;
const cloudEnv = { mode: 'auth', gatewayUrl: 'https://api.align.tech', authToken: 't' } as unknown as EnvironmentConfig;

function askDescriptionFor(env: EnvironmentConfig): string {
  const ask = toolSchemasFor(env).find(t => t.name === 'align_ask');
  // Positive control: the tool exists at all before anything is asserted about its text.
  expect(ask).toBeDefined();
  return ask!.description;
}

function searchDescriptionFor(env: EnvironmentConfig): string {
  const search = toolSchemasFor(env).find(t => t.name === 'align_search');
  expect(search).toBeDefined();
  return search!.description;
}

describe('the MCP server says which decision graph it reads', () => {
  it('tells the agent the graph is local to this machine in local-embedded mode', () => {
    const text = instructionsFor(localEnv);
    expect(text.toLowerCase()).toMatch(/local|this machine/);
  });

  // The other side of the rule. Without it, hardcoding the word "local" into the base
  // instructions would satisfy the test above and make the cloud server lie.
  it('does not describe a cloud graph as local', () => {
    const text = instructionsFor(cloudEnv);
    expect(text.toLowerCase()).not.toMatch(/on this machine|local decision graph/);
    // Positive control: the same builder DID produce the local wording for the other env,
    // so its absence here is the mode and not a builder that emits nothing.
    expect(instructionsFor(localEnv).toLowerCase()).toMatch(/on this machine|local decision graph/);
  });

  it('names the gateway host in cloud mode, so two cloud servers are distinguishable', () => {
    expect(instructionsFor(cloudEnv)).toContain('api.align.tech');
  });

  // The budget is the reason this is not just "append a paragraph". Claude Code truncates
  // server instructions around 2KB, and a truncated instruction block fails silently: the
  // agent simply never sees the lines that were cut.
  it.each([
    ['local-embedded', localEnv],
    ['cloud', cloudEnv],
  ])('stays inside the 2048-byte instruction budget in %s mode', (_label, env) => {
    expect(instructionsFor(env).length).toBeLessThan(2048);
  });
});

describe('the retrieval tools say which graph they search', () => {
  it('marks align_ask as reading the local graph in local-embedded mode', () => {
    expect(askDescriptionFor(localEnv).toLowerCase()).toMatch(/local|this machine/);
  });

  it('does not mark align_ask as local in cloud mode', () => {
    expect(askDescriptionFor(cloudEnv).toLowerCase()).not.toMatch(/on this machine|local decision graph/);
  });

  it('leaves tools that do not read the graph unchanged across modes', () => {
    const local = toolSchemasFor(localEnv).find(t => t.name === 'align_capture');
    const cloud = toolSchemasFor(cloudEnv).find(t => t.name === 'align_capture');
    expect(local?.description).toBe(cloud?.description);
  });

  it('omits mode-exclusive tools symmetrically: local hides cloud-only tools and cloud hides local-only tools', () => {
    const localNames = toolSchemasFor(localEnv).map(t => t.name);
    const cloudNames = toolSchemasFor(cloudEnv).map(t => t.name);
    // Shared tool list keeps identical order once each mode's exclusive tools are excluded.
    expect(localNames.filter(n => n !== 'align_mark' && n !== 'align_share' && n !== 'align_share_status')).toEqual(
      cloudNames.filter(n => n !== 'align_get_decision_timeline'),
    );
    // Cloud-only: align_get_decision_timeline has no local implementation, so local mode does not offer it.
    expect(localNames).not.toContain('align_get_decision_timeline');
    expect(cloudNames).toContain('align_get_decision_timeline');
    // LM: align_mark records into the local graph, so a hosted server does not offer it.
    expect(localNames).toContain('align_mark');
    expect(cloudNames).not.toContain('align_mark');
    // L9: align_share previews a share from the local graph, so a hosted server does not offer it either.
    expect(localNames).toContain('align_share');
    expect(cloudNames).not.toContain('align_share');
    // So is the tool that finishes it once the user approves in a browser.
    expect(localNames).toContain('align_share_status');
    expect(cloudNames).not.toContain('align_share_status');
  });
});

describe('the retrieval tools warn when status/currency is not tracked (local mode only)', () => {
  // Local-embedded search used to hardcode `status: 'active'` on every
  // result, so an agent reading a superseded decision was told, in the machine-readable field
  // it trusts most, that the decision was current. The field is gone now (absent beats
  // fabricated); this is the replacement signal - since there is no typed relation data to
  // report a real status from, the tool says so and tells the agent what to do instead: prefer
  // the most recent decided_at/created_at among same-topic results.

  it('tells the agent status is not tracked locally, in align_ask', () => {
    const text = askDescriptionFor(localEnv).toLowerCase();
    expect(text).toMatch(/not track|no.*status|does not track/);
    expect(text).toMatch(/decided_at|created_at|most recent|newest/);
  });

  it('tells the agent the same thing in align_search', () => {
    const text = searchDescriptionFor(localEnv).toLowerCase();
    expect(text).toMatch(/not track|no.*status|does not track/);
    expect(text).toMatch(/decided_at|created_at|most recent|newest/);
  });

  it('does not add the caveat in cloud mode, where status is real', () => {
    expect(askDescriptionFor(cloudEnv).toLowerCase()).not.toMatch(/not track|does not track/);
    expect(searchDescriptionFor(cloudEnv).toLowerCase()).not.toMatch(/not track|does not track/);
  });

  it.each([
    ['local-embedded', localEnv],
    ['cloud', cloudEnv],
  ])('keeps every tool description inside the 2048-byte budget in %s mode', (_label, env) => {
    for (const tool of toolSchemasFor(env)) {
      expect(tool.description.length, tool.name).toBeLessThan(2048);
    }
  });
});
