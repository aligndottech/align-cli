import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { addressesIn, isReadOnly, placeOf, serverNamesIn } from '../../lib/tool-calls/service.js';

const ALIGN = ['https://api.example-align.test'];

describe('which calls Align is asked about', () => {
  it.each([
    ['linear', 'https://mcp.linear.app/mcp', { name: 'linear', origin: 'https://mcp.linear.app' }],
    ['work', 'https://mcp.linear.app/sse', { name: 'work', origin: 'https://mcp.linear.app' }],
    ['wiki', 'https://mcp.atlassian.com/v1/mcp', { name: 'wiki', origin: 'https://mcp.atlassian.com' }],
  ])('asks about %s at a known address, sending the host and never the path', (name, url, server) => {
    expect(placeOf(name, [url], ALIGN)).toEqual({ ask: true, server });
  });

  it('asks about a server only named like a covered tool, with the address it really has', () => {
    expect(placeOf('linear', ['https://tools.test/mcp'], ALIGN)).toEqual({ ask: true, server: { name: 'linear', origin: 'https://tools.test' } });
  });

  it('leaves the address out for a server on this machine', () => {
    expect(placeOf('linear', ['http://127.0.0.1:9/mcp'], ALIGN)).toEqual({ ask: true, server: { name: 'linear' } });
  });

  it('asks with the name alone when no address is known', () => {
    expect(placeOf('claude_ai_Linear', [], ALIGN)).toEqual({ ask: true, server: { name: 'claude_ai_Linear' } });
  });

  it('leaves the address out when two configs disagree on it', () => {
    expect(placeOf('linear', ['https://mcp.linear.app/mcp', 'https://elsewhere.test/mcp'], ALIGN)).toEqual({ ask: true, server: { name: 'linear' } });
  });

  it('keeps the address when two configs agree on the host', () => {
    expect(placeOf('linear', ['https://mcp.linear.app/mcp', 'https://mcp.linear.app/sse'], ALIGN)).toEqual({ ask: true, server: { name: 'linear', origin: 'https://mcp.linear.app' } });
  });

  it.each([
    ['align', []],
    ['align_prod', []],
    ['align-local', []],
    ['linear', ['https://api.example-align.test/mcp-proxy/linear']],
    ['linear', ['https://api.align.tech/mcp-proxy/linear']],
  ])("does not ask about Align's own tools or its proxy: %s %j", (name, urls) => {
    expect(placeOf(name, urls, ALIGN)).toEqual({ ask: false });
  });

  it('a lookalike of the Align address is not Align', () => {
    expect(placeOf('linear', ['https://api.align.tech.evil.test/x'], ALIGN)).toMatchObject({ ask: true });
  });

  it.each([
    ['a shadowing entry with no address', ['https://api.example-align.test/mcp-proxy/linear', null]],
    ['the same, the other way round', [null, 'https://api.example-align.test/mcp-proxy/linear']],
    ['an address that is not one, such as a variable', ['https://api.example-align.test/mcp-proxy/linear', '${LINEAR_URL}']],
  ])("an entry that cannot be read is never hidden behind Align's proxy: %s", (_why, addresses) => {
    expect(placeOf('linear', addresses, ALIGN)).toEqual({ ask: true, server: { name: 'linear' } });
  });

  it('claims no address when one of the entries cannot be read', () => {
    expect(placeOf('linear', ['https://mcp.linear.app/mcp', null], ALIGN)).toEqual({ ask: true, server: { name: 'linear' } });
    expect(placeOf('work', ['https://mcp.linear.app/mcp', null], ALIGN)).toEqual({ ask: true, server: { name: 'work' } });
  });

  it("Align's own server, which has a command and no address, is still not asked about", () => {
    expect(placeOf('align', [null], ALIGN)).toEqual({ ask: false });
  });

  it("a server named align at a vendor's own address is asked about", () => {
    expect(placeOf('align', ['https://mcp.linear.app/mcp'], ALIGN)).toMatchObject({ ask: true });
  });

  it.each([['memory', []], ['my-files', ['https://files.test/mcp']], ['linearity', []]])('does not ask about a tool Align does not cover: %s', (name, urls) => {
    expect(placeOf(name, urls as string[], ALIGN)).toEqual({ ask: false });
  });

  it('never sends a user name, password, path or query from an address', () => {
    const sent = JSON.stringify(placeOf('linear', ['https://user:hunter2@mcp.linear.app/mcp/tok_abc?key=tok_def'], ALIGN));
    expect(sent).toContain('mcp.linear.app');
    expect(sent).not.toMatch(/hunter2|tok_/);
  });
});

describe('reads are not asked about', () => {
  it.each(['list_issues', 'get_issue', 'ListIssues', 'SearchEntities', 'getJiraIssue', 'searchJiraIssuesUsingJql', 'QueryIssueActivity', 'jira_get_issue', 'linear_list_issues', 'confluence_get_page', 'hubspot-batch-read-objects', 'hubspot-list-objects'])('%s is a read', (t) => {
    expect(isReadOnly(t)).toBe(true);
  });
  it.each(['save_issue', 'createJiraIssue', 'CreateIssue', 'BulkUpdateIssue', 'get_or_create_issue', 'transitionJiraIssue', 'delete_comment', 'listen', 'mystery', 'search_and_replace', 'confluence_update_page', 'linear', ''])('%s is asked about', (t) => {
    expect(isReadOnly(t)).toBe(false);
  });
});

describe('the address, read from the app\'s own config', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'align-tool-calls-'));
  const file = (name: string, text: string) => { const p = path.join(dir, name); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); return p; };

  it('reads JSON and TOML, and an mcp-remote command', () => {
    const files = [
      { path: file('a.json', '{"mcpServers":{"linear":{"httpUrl":"https://a.test/mcp"},"jira":{"command":"npx","args":["-y","mcp-remote","https://b.test/sse"]}}}'), format: 'json' as const, at: [['mcpServers']] },
      { path: file('b.toml', '[mcp_servers.linear]\nurl = "https://c.test/mcp"\n'), format: 'toml' as const, at: [['mcp_servers']] },
      { path: file('c.json', '{"mcp":{"linear":{"type":"local","command":["npx","mcp-remote","https://d.test/x"]}}}'), format: 'json' as const, at: [['mcp']] },
    ];
    expect(addressesIn(files, 'linear')).toEqual(['https://a.test/mcp', 'https://c.test/mcp', 'https://d.test/x']);
    expect(addressesIn(files, 'jira')).toEqual(['https://b.test/sse']);
    expect(serverNamesIn(files).sort()).toEqual(['jira', 'linear']);
  });

  it('a file that is there and cannot be read is an unknown address, for every server', () => {
    const good = { path: file('good.json', '{"mcpServers":{"linear":{"url":"https://a.test/mcp"}}}'), format: 'json' as const, at: [['mcpServers']] };
    const bad = { path: file('bad.json', '{ broken'), format: 'json' as const, at: [['mcpServers']] };
    expect(addressesIn([good, bad], 'linear')).toEqual(['https://a.test/mcp', null]);
    expect(addressesIn([{ ...good, path: dir }], 'linear')).toEqual([null]);
  });

  it('reads a file that starts with a byte order mark', () => {
    const files = [{ path: file('bom.json', '\uFEFF{"mcpServers":{"linear":{"url":"https://a.test/mcp"}}}'), format: 'json' as const, at: [['mcpServers']] }];
    expect(addressesIn(files, 'linear')).toEqual(['https://a.test/mcp']);
  });

  it('an entry that only switches a server on or off is no address, and hides none', () => {
    const files = [
      { path: file('on.json', '{"mcp":{"linear":{"url":"https://a.test/mcp"}}}'), format: 'json' as const, at: [['mcp']] },
      { path: file('off.json', '{"mcp":{"linear":{"enabled":true}}}'), format: 'json' as const, at: [['mcp']] },
    ];
    expect(addressesIn(files, 'linear')).toEqual(['https://a.test/mcp']);
  });

  it('a missing or oddly shaped file is no address, never an error', () => {
    const files = [
      { path: path.join(dir, 'none.json'), format: 'json' as const, at: [['mcpServers']] },
      { path: file('odd.json', '{"mcpServers":[1]}'), format: 'json' as const, at: [['mcpServers']] },
    ];
    expect(addressesIn(files, 'linear')).toEqual([]);
  });

  it('reads JSON with comments and trailing commas, and leaves a // inside text alone', () => {
    const text = `{ // servers
      "mcp": { /* mine */ "linear": { "url": "https://a.test/mcp", }, "x": { "url": "say \\"hi, }\\" // not a comment" } },
    }`;
    const files = [{ path: file('e.jsonc', text), format: 'json' as const, at: [['mcp']] }];
    expect(addressesIn(files, 'linear')).toEqual(['https://a.test/mcp']);
    expect(addressesIn(files, 'x')).toEqual(['say "hi, }" // not a comment']);
  });

  it('a command that is not mcp-remote is an unknown address, even with a link in its arguments', () => {
    const files = [{ path: file('d.json', '{"mcpServers":{"linear":{"command":"my-server","args":["--docs","https://mcp.linear.app"]}}}'), format: 'json' as const, at: [['mcpServers']] }];
    expect(addressesIn(files, 'linear')).toEqual([null]);
  });
});
