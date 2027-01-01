import { describe, expect, it } from 'vitest';
import { ALIGN_MCP_INSTRUCTIONS, instructionsFor, TOOL_SCHEMAS } from '../commands/mcp.js';
import {
  MCP_INSTRUCTIONS_SHARED,
  renderMcpInstructions,
  SHARED_MCP_TOOL_KEYS,
} from '../lib/mcp-instructions.shared.js';

/**
 * The local server's instructions and the hosted server's (align-stack
 * connectors/mcp-align/src/mcpServer.ts) were two texts for one contract, and they had
 * drifted - the local one never told an agent to search the graph BEFORE reading the code. One shared
 * text now, rendered per server through a tool-name table; mcp-instructions-parity.test.ts
 * pins that the shared file is byte-identical across the two repositories.
 */
const LOCAL_NAMES = { check_alignment: 'align_check_alignment', search: 'align_ask' } as const;

describe('renderMcpInstructions', () => {
  it('substitutes every {token} with this server\'s tool name', () => {
    const text = renderMcpInstructions(LOCAL_NAMES, []);
    expect(text).toContain('align_check_alignment');
    expect(text).toContain('align_ask');
    expect(text).not.toMatch(/\{[a-z_]+\}/);
  });

  // The two servers name the same tool differently, so a token is the only way one text can
  // serve both. A token the table cannot name is a line about a tool THIS server lacks -
  // exactly what the per-server section exists for - so it must fail loudly, not render as
  // a literal brace for the agent to puzzle over.
  it('throws on a token the tool table does not name', () => {
    const partial = { check_alignment: 'align_check_alignment' } as unknown as typeof LOCAL_NAMES;
    expect(() => renderMcpInstructions(partial, [])).toThrow(/\{search\}/);
  });

  it('appends the per-server lines after the shared block, one per line', () => {
    const text = renderMcpInstructions(LOCAL_NAMES, ['- only here', '- and here']);
    expect(text.endsWith('- only here\n- and here')).toBe(true);
    // Positive control for the "names no hosted-only tool" assertion below: the mechanism
    // that WOULD put check_proposed_action into a rendered text works.
    expect(renderMcpInstructions(LOCAL_NAMES, ['- call check_proposed_action'])).toContain('check_proposed_action');
  });

  it('every token in the shared text is one of the declared keys', () => {
    const tokens = [...MCP_INSTRUCTIONS_SHARED.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
    // Positive control: the shared text carries tokens at all.
    expect(tokens.length).toBeGreaterThan(0);
    for (const t of tokens) expect(SHARED_MCP_TOOL_KEYS as readonly string[]).toContain(t);
  });
});

describe('ALIGN_MCP_INSTRUCTIONS is the shared text rendered for the local server', () => {
  // The four answers, each on its own line so another line's words cannot satisfy it.
  it.each([
    ['- Stop:', ['do not do it']],
    ['- Ask:', ['never a refusal', 'Ask the person in this session first', 'carry on unless it cannot be undone']],
    ['- Not checked:', ['NOT a pass', 'say why']],
    ['- Clear:', ['carry on']],
  ])('tells the agent what the %s answer means', (start, words) => {
    const line = ALIGN_MCP_INSTRUCTIONS.split('\n').find((l) => l.startsWith(start));
    expect(line).toBeDefined();
    for (const word of words) expect(line).toContain(word);
  });

  it('uses the old words only where it says which answer a status is', () => {
    const rest = ALIGN_MCP_INSTRUCTIONS.split('\n').filter((l) => !l.startsWith('- Follow result and do')).join('\n');
    expect(rest).not.toMatch(/conflict|unknown/i);
  });

  it('says only an ownerVerdict clears a Stop, once, for that exact action', () => {
    const stopLine = ALIGN_MCP_INSTRUCTIONS.split('\n').find((l) => l.startsWith('- Stop:'));
    expect(stopLine).toContain('Only an ownerVerdict in the result clears it, once, for that exact action.');
    expect(stopLine).toContain('review_url');
  });

  it('dropped the two phrases that paid for the ownerVerdict sentence', () => {
    expect(ALIGN_MCP_INSTRUCTIONS).not.toContain('(newer decisions on its topic)');
    expect(ALIGN_MCP_INSTRUCTIONS).not.toContain('with its titles and source links');
    expect(ALIGN_MCP_INSTRUCTIONS).toContain('later_on_topic');
  });

  it('carries the directives the local text used to lack', () => {
    expect(ALIGN_MCP_INSTRUCTIONS.toLowerCase()).toMatch(/search the graph before reading the code/);
    expect(ALIGN_MCP_INSTRUCTIONS.toLowerCase()).toMatch(/never the chore|not the chore/);
  });

  /**
   * This is a WHOLE-WORD check, and that is the correction rather than a
   * loosening.
   *
   * This server now exposes the topic timeline as `align_get_topic_timeline`, and a
   * substring test cannot tell that token from the bare hosted spelling it contains - so
   * `not.toContain('get_topic_timeline')` fired on a correct instruction naming a tool that
   * IS registered here. Every name below stays on the list, because naming the bare hosted
   * spelling would still instruct a customer's agent to call a tool this server does not
   * have; only the matcher changed, so the assertion now means what it says.
   *
   * Same fix align-stack already applied to ALIGN_MCP_INSTRUCTIONS_READ_ONLY's filter
   * (Copilot, align-stack#1842): `includes('connect')` also matches "connected". A `\b`
   * costs nothing and removes the whole class. Note `_` is a word character, which is
   * exactly why `\bget_topic_timeline\b` does not match inside `align_get_topic_timeline`.
   */
  it('names no tool the local server does not expose', () => {
    for (const tool of ['check_proposed_action', 'rate_conflict', 'coach', 'get_topic_timeline', 'search_decisions']) {
      expect(ALIGN_MCP_INSTRUCTIONS, `local instructions name hosted-only tool ${tool}`).not.toMatch(
        new RegExp(`\\b${tool}\\b`),
      );
    }
  });

  /**
   * The other direction, and the one a hand-kept denylist cannot give you.
   *
   * The list above is five names somebody thought of; this derives the invariant from what
   * the server actually registers, so a per-server line naming a MISSPELLED or a future
   * hosted-only tool fails here without anyone remembering to extend a list. That is the
   * "allowlist entry is a lie" shape closed with a computed check instead of vigilance.
   */
  it('names only align_ tools this server registers', () => {
    const registered = new Set(TOOL_SCHEMAS.map((t) => t.name));
    const named = ALIGN_MCP_INSTRUCTIONS.match(/align_[a-z_]+/g) ?? [];
    // Positive control: the instructions really do name tools, so an empty match set
    // cannot satisfy this vacuously.
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((n) => !registered.has(n))).toEqual([]);
  });

  it('leaves no unrendered token', () => {
    expect(ALIGN_MCP_INSTRUCTIONS).not.toMatch(/\{[a-z_]+\}/);
    expect(ALIGN_MCP_INSTRUCTIONS).toContain(MCP_INSTRUCTIONS_SHARED.slice(0, 40));
  });
});

// The text each mode really serves, which is what an agent reads.
describe('how the local server names the four answers', () => {
  const config = { authToken: 't', gatewayUrl: 'https://example.invalid' };
  const served = ['local-embedded', 'cloud'].map((mode) => instructionsFor({ ...config, mode } as Parameters<typeof instructionsFor>[0]));

  // A check on most doors still answers with a status word, not one of the four. Every status it can carry maps to an answer.
  const byStatus = (text: string) =>
    (text.split('\n').find((l) => l.startsWith('- Follow result and do')) ?? '').replace(/^.*?by status: |\.$/g, '').split('; ');
  const answersFor = (text: string, status: string) =>
    byStatus(text).filter((clause) => clause.includes(status)).map((clause) => clause.slice(clause.lastIndexOf(' is ') + 4).replace(/^always /, ''));

  it.each([
    ['conflicting', ['Stop']],
    ['question', ['Ask']],
    ['possible_clash', ['Ask']],
    ['unknown', ['Not checked']],
    ['no-context', ['Not checked']],
    ['retrieved', ['Not checked']],
    ['truncated', ['Not checked']],
    ['adjudicated false', ['Not checked']],
    ['aligned', ['Ask', 'Clear']],
  ])('maps the %s status', (status, answers) => {
    for (const text of served) expect(answersFor(text, status)).toEqual(answers);
  });

  // A newer server names the answer itself, and its instruction beats the Ask line: an owner's no arrives as an Ask.
  it('puts the reply\'s own result and do ahead of its status', () => {
    for (const text of served) {
      expect(text).toContain('\n- Follow result and do when given. Else by status: ');
      expect(text).toContain('- Ask: never a refusal unless do says so.');
    }
  });

  // A reply can carry two of these at once, say conflicting and truncated. Only this clause says which one wins.
  it('makes conflicting Stop whatever else the reply says', () => {
    for (const text of served) {
      expect(byStatus(text)).toContain('conflicting is always Stop');
    }
  });

  it('reads a possible_clash on an aligned result as Ask, never Clear', () => {
    for (const text of served) {
      expect(byStatus(text)).toContain('question, or aligned with a possible_clash, is Ask');
      expect(byStatus(text).at(-1)).toBe('else aligned is Clear');
    }
  });

  it('says it once, and stays inside the budget', () => {
    for (const text of served) {
      expect(text.split('\n').filter((l) => /status/i.test(l) && l.includes('Stop'))).toHaveLength(1);
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(2048);
    }
  });
});
