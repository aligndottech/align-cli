/**
 * L7: the CLI's mirror of the gateway's anonymous-telemetry contract. The gateway
 * (align-stack services/gateway/src/routes/telemetryAnonymousRoutes.ts, `POST /telemetry/anonymous`)
 * has a strict schema with closed lists, and a body outside it is a silent 400 that this CLI
 * swallows by design - so a stage or command the CLI sends that the gateway does not know loses
 * its events with nothing red anywhere. These two lists are two writers of one fact.
 *
 * Two halves, the same shape as mcp-instructions-parity.test.ts:
 *  - PINNED: always runs. The lists as they stood in align-stack on origin/main after #3082
 *    (e213dcdca, 2026-10-09), compared to the CLI's own exports. A CLI edit that drifts from the
 *    pin fails here and must be paired with a server change.
 *  - LIVE: reads the sibling checkout's committed file (../align-stack, or ALIGN_STACK_DIR, at
 *    ALIGN_TELEMETRY_PARITY_REF, default origin/main) and compares by parsing it. CI has no
 *    sibling checkout, so there it skips LOUDLY; the pin above is what runs in CI.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProgram } from '../cli.js';
import { TOOL_SCHEMAS, toolSchemasFor } from '../commands/mcp.js';
import { AGENT_USE_STAGE, AGENT_USE_TOOLS, AGENT_USE_VERDICTS, AGENT_USE_VIA } from '../lib/agent-use-telemetry.js';
import { DEMO_RUN_STAGE, FUNNEL_STAGES, SUBCOMMAND_PARENTS, SYNC_OUTCOMES, SYNC_SCOPES, SYNC_SOURCES, SYNC_TRIGGERS } from '../lib/usage-telemetry.js';

const THERE = 'services/gateway/src/routes/telemetryAnonymousRoutes.ts';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sibling = process.env['ALIGN_STACK_DIR'] ?? resolve(root, '..', 'align-stack');
const ref = process.env['ALIGN_TELEMETRY_PARITY_REF'] ?? 'origin/main';

// Pinned from THERE at the merge of align-stack #3762 (adds `glossary`).
const SERVER_COMMANDS = [
  // 'config' is pinned here after align-stack #3141 added it to the gateway list (the gateway lands first).
  'adjudicate', 'agents', 'ai', 'align', 'ask', 'capture', 'check', 'config', 'connect', 'context', 'decisions', 'demo', 'drift',
  'env', 'export', 'glossary', 'import', 'invite', 'join', 'links', 'login', 'logout', 'mark', 'mcp', 'push',
  'ratify', 'rule', 'search', 'setup', 'share', 'spaces', 'stale', 'status', 'sync', 'telemetry', 'use', 'whoami',
];
const SERVER_SUBCOMMAND_PARENTS = ['connect', 'context', 'decisions', 'env', 'import', 'links', 'spaces', 'telemetry'];
const SERVER_STAGES = [
  'install', 'setup_started', 'setup_completed', 'import_completed', 'mcp_wired',
  'first_capture', 'first_useful_decision', 'teammate_requested', 'agent_launched',
  'sessions_scanned', 'candidates_found', 'candidates_confirmed', 'decisions_ratified',
  'source_synced', 'agent_active', 'agent_use', 'demo_run',
];
// Pinned from the gateway branch that adds agent_use (Tom, 12 Nov 2026); update the source line after it merges.
const SERVER_AGENT_USE_VIA = ['hook', 'mcp'];
const SERVER_AGENT_USE_TOOLS = [
  'check_advisory',
  'align_check_alignment', 'align_ask', 'align_search', 'align_capture', 'align_check_drift',
  'align_get_impact', 'align_get_conflicts', 'align_get_related_decisions', 'align_get_topic_timeline',
  'align_get_decision_rationale', 'align_get_decision_timeline', 'align_stale_code',
  'align_backfill', 'align_sync', 'align_scope', 'align_mark', 'align_share', 'align_share_status', 'align_backlog',
];
const SERVER_AGENT_USE_VERDICTS = ['aligned', 'conflicting', 'related', 'unknown', 'no_context', 'not_applicable'];
const SERVER_SOURCES = ['git', 'docs', 'github', 'jira', 'confluence', 'slack', 'teams', 'zoom', 'gitlab', 'linear', 'notion'];
const SERVER_OUTCOMES = ['ok', 'partial', 'needs_reauth', 'error'];
const SERVER_SCOPES = ['yours', 'team'];
const SERVER_TRIGGERS = ['connect', 'background', 'manual', 'mcp'];

/** The commands the CLI registers that the gateway deliberately leaves out: `dev` and `connector` are internal (ALIGN_INTERNAL=1), `local` never pings, `doctor` sends no telemetry of any kind, `backlog` has no count yet (the gateway would 400 on an unknown command, so it needs an align-stack change first), and `up` sends no ping of its own: recordInvocationUsage returns early for it, and its steps report as `connect`, `sync` and `context` (usage-telemetry-invocation-local-only.test.ts pins both halves), and `adr` sends nothing until the gateway accepts it (same test file), and `look-back` sends nothing on purpose (same test file). (`demo` is NOT here: it sends one anonymous run count, `demo_run`, which the gateway accepts under the command `demo`.) */
const NOT_SENT = new Set(['local', 'dev', 'connector', 'doctor', 'backlog', 'up', 'adr', 'look-back']);

/**
 * There is deliberately NO allowlist of commands the gateway rejects. The old
 * KNOWN_DRIFT list said "remove it when the gateway adds it", and that is how `ai`, `agents`,
 * `rule` and `stale` each shipped with a silently 400'd ping. A CLI command the gateway does not
 * accept now fails this test in CI. The fix is a gateway change first, then the pin below.
 * SERVER_COMMANDS is the same list align-stack's telemetryAnonymousRoutes.test.ts asserts the
 * route accepts, so the two repos cannot drift apart without one CI going red.
 */

const cliCommands = (): string[] => buildProgram({ internal: false }).commands.map((c) => c.name());
const sorted = (xs: readonly string[]): string[] => [...xs].sort();

describe('the CLI mirror of the gateway telemetry contract (pinned)', () => {
  it('every funnel stage the CLI can send, plus the install beacon, is exactly the gateway\'s list', () => {
    expect(sorted([...FUNNEL_STAGES, 'install', DEMO_RUN_STAGE, AGENT_USE_STAGE])).toEqual(sorted(SERVER_STAGES));
  });
  it('the sync enums: sources, outcomes and scopes equal the gateway\'s; triggers are a subset of its list', () => {
    expect(sorted(SYNC_SOURCES)).toEqual(sorted(SERVER_SOURCES));
    expect(sorted(SYNC_OUTCOMES)).toEqual(sorted(SERVER_OUTCOMES));
    expect(sorted(SYNC_SCOPES)).toEqual(sorted(SERVER_SCOPES));
    for (const t of SYNC_TRIGGERS) expect(SERVER_TRIGGERS).toContain(t);
  });
  it('the agent_use enums are exactly the gateway\'s, and every tool the MCP server can offer is on the list', () => {
    expect(sorted(AGENT_USE_VIA)).toEqual(sorted(SERVER_AGENT_USE_VIA));
    expect(sorted(AGENT_USE_TOOLS)).toEqual(sorted(SERVER_AGENT_USE_TOOLS));
    expect(sorted(AGENT_USE_VERDICTS)).toEqual(sorted(SERVER_AGENT_USE_VERDICTS));
    // agent_use is sent only for the local graph, which never serves these two, so the gateway has no name for them.
    const neverSent = ['align_archive_decision', 'align_restore_decision'];
    const local = toolSchemasFor({ mode: 'local-embedded', gatewayUrl: '', authToken: 'algt_x', tenantId: null }).map((t) => t.name);
    expect(local.filter((n) => neverSent.includes(n))).toEqual([]);
    const served = TOOL_SCHEMAS.map((t) => t.name).filter((n) => !neverSent.includes(n));
    expect(served.length).toBeGreaterThan(5); // positive control: the schemas were actually read
    for (const name of served) expect(SERVER_AGENT_USE_TOOLS, `${name} would be dropped from agent_use`).toContain(name);
  });
  it('every command the CLI registers is on the gateway\'s list, bar the ones it leaves out on purpose (no allowlist of rejected commands)', () => {
    const names = cliCommands();
    expect(names.length).toBeGreaterThan(10); // positive control: the tree was actually read
    const missing = names.filter((n) => !NOT_SENT.has(n) && !SERVER_COMMANDS.includes(n));
    expect(missing).toEqual([]);
  });
  it('the command groups that may carry a second word are exactly the gateway\'s (connect included: v0.46.0 accepts it)', () => {
    expect(sorted([...SUBCOMMAND_PARENTS])).toEqual(sorted(SERVER_SUBCOMMAND_PARENTS));
  });
  it('sync and mark are on the list (the pings this slice sends)', () => {
    expect(SERVER_COMMANDS).toContain('sync');
    expect(SERVER_COMMANDS).toContain('mark');
  });
});

/** The quoted strings of `const NAME = [ ... ]`, with `...OTHER` spreads resolved from the same file. */
function listOf(src: string, name: string): string[] {
  const m = new RegExp(`const ${name}\\s*=\\s*(?:new Set\\()?\\[([\\s\\S]*?)\\]\\s*(?:as const|\\))`).exec(src);
  if (!m) throw new Error(`${THERE} has no "const ${name} = [...] as const" or new Set([...]) - the parse is stale, not the lists equal`);
  const out: string[] = [];
  for (const part of m[1]!.split(',')) {
    const t = part.replace(/\/\/.*$/gm, '').trim();
    const spread = /^\.\.\.(\w+)$/.exec(t);
    if (spread) out.push(...listOf(src, spread[1]!));
    else for (const q of t.matchAll(/'([^']+)'/g)) out.push(q[1]!);
  }
  return out;
}

function live(): { ok: true; src: string } | { ok: false; why: string } {
  if (!existsSync(join(sibling, '.git'))) return { ok: false, why: `no align-stack checkout at ${sibling} (set ALIGN_STACK_DIR)` };
  try {
    const src = execFileSync('git', ['-C', sibling, 'show', `${ref}:${THERE}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, src };
  } catch (err) {
    return { ok: false, why: `${THERE} is not on ${ref} of ${sibling} (${(err as Error).message.split('\n')[0]})` };
  }
}
const other = live();
if (!other.ok) console.warn(`\n[telemetry-server-parity] LIVE half SKIPPED: ${other.why}\n`);

describe.skipIf(!other.ok)(`the CLI mirror against ${THERE} on ${ref} (live)`, () => {
  const src = (other as { src: string }).src;
  it('the parse reads real lists (positive control), and the pin above is what the file says', () => {
    expect(listOf(src, 'KNOWN_COMMANDS')).toContain('ask');
    expect(sorted(listOf(src, 'KNOWN_COMMANDS'))).toEqual(sorted(SERVER_COMMANDS));
    expect(sorted(listOf(src, 'FUNNEL_STAGES'))).toEqual(sorted(SERVER_STAGES));
    expect(sorted(listOf(src, 'SOURCE_VALUES'))).toEqual(sorted(SERVER_SOURCES));
    expect(sorted(listOf(src, 'SYNC_OUTCOME_VALUES'))).toEqual(sorted(SERVER_OUTCOMES));
    expect(sorted(listOf(src, 'SCOPE_VALUES'))).toEqual(sorted(SERVER_SCOPES));
    expect(sorted(listOf(src, 'SYNC_TRIGGER_VALUES'))).toEqual(sorted(SERVER_TRIGGERS));
    expect(sorted(listOf(src, 'SUBCOMMAND_PARENTS'))).toEqual(sorted(SERVER_SUBCOMMAND_PARENTS));
  });
  it('every stage, enum value and registered command the CLI can send is accepted by the live file', () => {
    expect(sorted(listOf(src, 'FUNNEL_STAGES'))).toEqual(sorted([...FUNNEL_STAGES, 'install', DEMO_RUN_STAGE, AGENT_USE_STAGE]));
    expect(sorted(listOf(src, 'AGENT_USE_VIA_VALUES'))).toEqual(sorted(AGENT_USE_VIA));
    expect(sorted(listOf(src, 'AGENT_USE_TOOLS'))).toEqual(sorted(AGENT_USE_TOOLS));
    expect(sorted(listOf(src, 'AGENT_USE_VERDICTS'))).toEqual(sorted(AGENT_USE_VERDICTS));
    for (const t of SYNC_TRIGGERS) expect(listOf(src, 'SYNC_TRIGGER_VALUES')).toContain(t);
    const known = listOf(src, 'KNOWN_COMMANDS');
    expect(cliCommands().filter((n) => !NOT_SENT.has(n) && !known.includes(n))).toEqual([]);
  });
});
