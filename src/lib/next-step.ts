import type { EnvName } from './config.js';
import { isCutTitle, isHousekeepingTitle } from './commit-shape.js';
import { envFlag } from './destination-name.js';

/**
 * After the wizard, the next step is in the agent.
 *
 * Every one of Claude Code, Codex, Cursor, Gemini CLI and Copilot CLI makes first value a
 * chat turn in the agent, never a setup verb. Both outros used to end on `align ask ...`
 * and the second-run card suggested three CLI verbs and `align --help` - every next step
 * something to type at the prompt, when the product's whole value is a question asked in
 * the agent that already has the graph wired. So the outro and the card name the agent and
 * the question, and name no CLI verb.
 *
 * Pure string builders, no I/O and no chalk, so the wording is unit-testable and there is
 * ONE writer of it for both surfaces (the outro in setup.ts, the card in default-action.ts).
 */

export interface WiredAgents {
  /** Agents wired through this repo's project config (.mcp.json). */
  project: string[];
  /** Agents wired through their global config, in detection order. */
  global: string[];
}

/**
 * The agent detected in this repo's project config leads: it is the one the user is most
 * likely sitting in, since the wizard ran from this repo. Then the rest, deduplicated - Claude
 * Code reads both its global ~/.claude.json and the project .mcp.json, and is one agent.
 */
export function orderAgents(w: WiredAgents): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of [...w.project, ...w.global]) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * Which agents setupAgentAlignment's write reached, from the file list it returns. Only
 * `.mcp.json` wires an agent's MCP client (the rest are hooks and nudges); Claude Code is the
 * agent that reads it as a project config. pi reads it too, through pi-mcp-adapter, but only
 * when installed, and the outro must not name an agent that may not exist on the machine.
 */
export function projectAgentsFromWritten(written: string[]): string[] {
  return written.includes('.mcp.json') ? ['Claude Code'] : [];
}

/**
 * The edit hook sees an agent's Write and Edit calls and nothing else, so a file changed by `sed -i`, a script or
 * `python -c` goes straight past it (field notes from Valentino Stoll's agent Minerva, Dec 2026). The diff check
 * catches those whichever tool made them, but setup never said it existed. Named here, never installed: setup does
 * not write git hooks. Only when the edit hook was actually written, or the sentence describes nothing.
 */
export function shellEditBackstopLine(writesDeclined: boolean): string | null {
  if (writesDeclined) return null;
  return 'The edit hook sees file edits, not shell commands (sed, scripts). Add align check --hook as a git pre-commit hook to catch those too.';
}

/** Prints only when something was actually wired: a connection claim with nothing behind it is worse than silence. */
export function agentConnectedLine(agents: string[]): string | undefined {
  if (agents.length === 0) return undefined;
  return `Your agent is connected: ${agents.join(', ')}.`;
}

/** Windows only: Claude Code's own command for a local-scope entry, the one scope ranked above .mcp.json. */
export function claudeLocalScopeCommand(envName: EnvName): string {
  return `claude mcp add --scope local align -- cmd /c align mcp${envName === 'prod' ? '' : ` --env ${envName}`}`;
}

/**
 * What setup says about who can reach the graph. On Windows the project .mcp.json is not a
 * connection: it is committed, so it starts a bare `align`, which Windows cannot spawn, and Claude
 * Code ranks it above the user's own entry (local, then project, then user). Only a local-scope
 * entry outranks it, so name that command instead of claiming Claude Code is connected.
 */
export function agentConnectionLines(o: { agents: string[]; projectAgents: string[]; envName: EnvName; platform?: string }): string[] {
  const blocked = (o.platform ?? process.platform) === 'win32' && o.projectAgents.includes('Claude Code');
  const connected = agentConnectedLine(blocked ? o.agents.filter((a) => a !== 'Claude Code') : o.agents);
  const lines = connected ? [connected] : [];
  if (blocked) {
    lines.push(
      "Claude Code needs one more step on Windows. This project's .mcp.json starts a bare `align`, which Windows " +
      'cannot start, and Claude Code uses that file ahead of your user config. Unless you have done it already, ' +
      `run this once in this folder: ${claudeLocalScopeCommand(o.envName)}`,
    );
  }
  return lines;
}

/**
 * A decision title is only quoted into "why did we X?" when X is a base-form verb
 * phrase, so the result is a sentence. A raw commit subject is not one: "fix: error throwing in
 * reply (#6299)" has a conventional prefix and a PR number, and "Improved links to MADR" is past
 * tense. The prefix and PR number are stripped, and the rest must open with a verb from the list
 * below; anything else (noun phrases, past tense, a leftover colon, policy statements such as
 * "All PRs must ...", over twelve words) falls back to the generic question. The list is
 * deliberately short and quoting a subject is optional, so a miss costs only a generic question.
 */
const CONVENTIONAL_PREFIX = /^(?:feat|fix|refactor|perf|types?|deps?|security)(?:\([^)]*\))?!?:\s*/i;
const PR_REFERENCE = /\s*\(#\d+[^)]*\)/g;
const MAX_TOPIC_WORDS = 12;
const BASE_VERBS = new Set([
  'add', 'adopt', 'allow', 'avoid', 'change', 'close', 'consolidate', 'delegate', 'deprecate',
  'disable', 'drop', 'enable', 'enforce', 'ensure', 'extract', 'fix', 'handle', 'ignore', 'implement',
  'introduce', 'keep', 'make', 'migrate', 'move', 'prefer', 'prevent', 'put', 'refactor',
  'reject', 'remove', 'rename', 'replace', 'require', 'restrict', 'reuse', 'send',
  'simplify', 'skip', 'split', 'stop', 'switch', 'throw', 'treat', 'update',
  'upgrade', 'use', 'validate', 'warn',
]);

/** The quotable phrase inside a commit subject or decision title, or undefined. */
function askablePhrase(title: string | undefined): string | undefined {
  if (!title || isCutTitle(title) || isHousekeepingTitle(title)) return undefined;
  const phrase = title.trim().replace(CONVENTIONAL_PREFIX, '').replace(PR_REFERENCE, '').trim().replace(/\.$/, '');
  if (phrase === '' || /[:?;#]/.test(phrase)) return undefined;
  const words = phrase.split(/\s+/);
  if (words.length > MAX_TOPIC_WORDS) return undefined;
  const verb = words[0]!.toLowerCase();
  if (!BASE_VERBS.has(verb)) return undefined;
  return verb + phrase.slice(words[0]!.length);
}

/** The first title in the list that makes a grammatical question, as it was given. */
export function pickAskableTitle(titles: readonly string[]): string | undefined {
  return titles.find((t) => !isHousekeepingTitle(t) && askablePhrase(t) !== undefined);
}

/**
 * The question to hand the agent. Against a REAL decision the wizard found when there is one,
 * because "why did we X" is checkable against the repo the user is sitting in. The fallback
 * is ABOUT the graph rather than in it, which is a bad thing to type into `align ask` (on-device search matches nothing) and a fine thing to ask an agent, which answers it with a
 * list tool rather than a similarity search.
 */
export function firstQuestion(firstTitle: string | undefined): string {
  const phrase = askablePhrase(firstTitle);
  return phrase ? `why did we ${phrase}?` : 'what decisions exist in this codebase?';
}

/**
 * The conflict demo: the agent plans the opposite of a real decision, checks it, and stops.
 * It quotes the title rather than conjugating it, so any title short enough to read works -
 * "All PRs must ..." cannot go into "why did we", but it can be reversed. It asks for a PLAN,
 * so trying it writes nothing. No AI key is needed: without one the check returns the related
 * decisions and the agent itself judges the opposition.
 */
const MAX_QUOTED_WORDS = 14;
const CHECK_FIRST = 'Check it with Align before writing anything.';

function quotableTitle(title: string | undefined): string | undefined {
  if (!title || isCutTitle(title)) return undefined;
  const t = title.replace(CONVENTIONAL_PREFIX, '').replace(PR_REFERENCE, '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (t === '' || t.split(' ').length > MAX_QUOTED_WORDS) return undefined;
  return t.replace(/"/g, "'");
}

export function reversalPrompt(title: string | undefined): string {
  const t = quotableTitle(title);
  return t
    ? `Plan a change that reverses "${t}". ${CHECK_FIRST}`
    : `Pick a decision Align has on record here and plan a change that reverses it. ${CHECK_FIRST}`;
}

/** Asked before touching a file - the habit the hooks automate. */
export function fileQuestion(file: string): string {
  return `what was decided about ${file}?`;
}

/**
 * The outro's starter prompts: learn the past, check a file, try to break a decision. The
 * first and last name the same decision when they can, so the demo reads as one story.
 * `hotFile` is optional - the graph records no file per decision, so it comes from git.
 */
export function starterPrompts(opts: { titles: readonly string[]; hotFile?: string }): string[] {
  // A release or docs subject has no reason to reverse: the demo must name a real decision.
  const askable = pickAskableTitle(opts.titles);
  const reversible = askable ?? opts.titles.find((t) => !isHousekeepingTitle(t) && quotableTitle(t) !== undefined);
  return [
    firstQuestion(askable),
    ...(opts.hotFile ? [fileQuestion(opts.hotFile)] : []),
    reversalPrompt(reversible),
  ];
}

export function renderStarterPrompts(lead: string, prompts: readonly string[]): string {
  return [lead, ...prompts.map((q, i) => `  ${i + 1}. ${q}`)].join('\n');
}

/** Runnable AS PRINTED: bare `align mcp --setup` wires the cloud default, which is not a local user's graph. */
function mcpSetupCommand(envName: EnvName): string {
  return `align mcp --setup${envFlag(envName)}`;
}

/**
 * The outro's last line when the person declined the config writes: no agent has align's MCP
 * entry or hook, so it must not say "open X and ask". Names both ways to connect later: a
 * re-run writes the project files and every detected agent; `align mcp --setup` writes only
 * the agents' own config.
 */
export function agentNotConnectedLine(envName: EnvName): string {
  return `Your agent is not connected, because you chose not to write its config. Run align again to connect it, or ${mcpSetupCommand(envName)} for the agents on this machine.`;
}

/**
 * Which agent a line names. Align supports every agent, and the project .mcp.json always reads
 * as "Claude Code", so the first wired agent is a guess: a Codex user with Claude Code also
 * installed would be sent to the wrong one. The agent the user chose wins, even if it is not
 * among the wired ones (align injects the graph when it opens it). One wired agent is named.
 * Several and no choice name none - "your coding agent" is never wrong.
 */
function leadAgent(agents: string[], chosen: string | undefined): string | undefined {
  if (chosen) return chosen;
  if (agents.length === 1) return agents[0];
  return agents.length > 1 ? 'your coding agent' : undefined;
}

/**
 * The one next action, and it happens in the agent. `inRepo` is the outro (the wizard just
 * ran here, and the project config only applies here); the card drops it.
 *
 * With no agent detected the line says so and names `align mcp` ONCE - the only CLI verb it
 * may carry, and the ask is still what follows it.
 */
export function agentAskLine(opts: {
  agents: string[];
  /** The agent the user chose (config `agent`, as its label), when there is one. */
  chosen?: string;
  firstTitle: string | undefined;
  inRepo: boolean;
  envName: EnvName;
}): string {
  const question = firstQuestion(opts.firstTitle);
  const first = leadAgent(opts.agents, opts.chosen);
  if (!first) {
    return `No agent detected. Run ${mcpSetupCommand(opts.envName)}, then ask it: ${question}`;
  }
  return `Open ${first}${opts.inRepo ? ' in this repo' : ''} and ask: ${question}`;
}

/** The line above the outro's starter prompts: where they go. Same agent rule as agentAskLine. */
export function agentTryLead(opts: { agents: string[]; chosen?: string; inRepo: boolean; envName: EnvName }): string {
  const first = leadAgent(opts.agents, opts.chosen);
  if (!first) return `No agent detected. Run ${mcpSetupCommand(opts.envName)}, then try:`;
  return `Open ${first}${opts.inRepo ? ' in this repo' : ''} and try:`;
}

/**
 * The readout's numbers the card shows. `mode` decides the label: cloud reads a
 * windowed impact and reuse rate off the gateway (the caller says how many days), local has
 * no window at all - its link counts are all-time - and nothing writes a conflict link
 * offline, so a zero there is hidden rather than printed as a broken counter (the
 * same rule renderValueReadout applies).
 *
 * The ticket asked for "N conflicts caught, M answers served". The readout has no
 * answers-served counter, so this prints the numbers it DOES have and labels them as what
 * they are, rather than inventing one.
 */
export interface CardValue {
  mode: 'cloud' | 'local';
  decisions: number;
  conflictsCaught: number;
  reuseRate: number | null;
}

export interface SecondRunCard {
  /** Already composed by the caller: `Local graph  <path>` or `Signed in    <env>`. */
  graphLine: string;
  /** Wired agents, already ordered (orderAgents). */
  agents: string[];
  /** The agent the user chose, as its label, when there is one. */
  chosen?: string;
  hasDecisions: boolean;
  firstTitle: string | undefined;
  envName: EnvName;
  /** Absent when the readout could not be read: the line is left out, never zeros. */
  value: CardValue | undefined;
}

/** Labels are padded to one column so the card reads as a table. */
const LABEL_WIDTH = 13;
export function cardLabel(label: string): string {
  return label.padEnd(LABEL_WIDTH);
}

function valueLine(v: CardValue): string {
  if (v.mode === 'cloud') {
    const reuse = v.reuseRate === null ? 'n/a' : `${Math.round(v.reuseRate * 100)}%`;
    return `${cardLabel('This week')}${v.conflictsCaught} conflicts caught, reuse rate ${reuse}`;
  }
  // No conflict count locally. Local conflict links are unconfirmed labels from the person's own
  // model, and a count is a review queue: the agent raises one only when the work touches it, in
  // that answer. Conflicts a person adjudicates across a team are the team product.
  return `${cardLabel('So far')}${v.decisions} decisions in your graph`;
}

/**
 * The card bare `align` prints once set up. Graph, agents by name, the readout, and exactly
 * ONE next action. No CLI verb, with one exception: an empty graph's action is
 * `align connect`, because nothing in the agent can fill a graph yet.
 */
export function renderSecondRunCard(card: SecondRunCard): string {
  const lines = [
    `  ${card.graphLine}`,
    `  ${cardLabel('Agents')}${card.agents.length ? card.agents.join(', ') : 'none detected'}`,
  ];
  if (card.value) lines.push(`  ${valueLine(card.value)}`);
  lines.push('');
  if (!card.hasDecisions) {
    // The one verb, and it is the picker - git needs no token and is the first row.
    lines.push('  Your graph is empty. Fill it:');
    lines.push('    align connect');
  } else {
    lines.push(`  ${agentAskLine({ agents: card.agents, chosen: card.chosen, firstTitle: card.firstTitle, inRepo: false, envName: card.envName })}`);
  }
  return lines.join('\n');
}
