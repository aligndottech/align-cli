import type { Command } from 'commander';
import { registerLoginCommands } from './login.js';
import { registerCaptureCommand } from './capture.js';
import { registerImportCommand, registerRetiredImportCommand } from './import.js';
import { registerSearchCommand } from './search.js';
import { registerCheckCommand } from './check.js';
import { registerAdjudicateCommand } from './adjudicate.js';
import { registerRatifyCommand } from './ratify.js';
import { registerBacklogCommand } from './backlog.js';
import { registerGlossaryCommand } from './glossary.js';
import { registerShareCommand } from './share.js';
import { registerMcpCommand } from './mcp.js';
import { registerLocalCommand } from './local.js';
import { registerDecisionsCommand } from './decisions/index.js';
import { registerConnectorCommands } from './connector/index.js';
import { registerDevCommands } from './dev/index.js';
import { registerSpacesCommand } from './spaces.js';
import { registerLinksCommand } from './links.js';
import { registerDriftCommand } from './drift.js';
import { registerStaleCommand } from './stale.js';
import { registerStatusCommand } from './status.js';
import { registerDoctorCommand } from './doctor.js';
import { registerConfigCommand } from './config.js';
import { registerContextCommand } from './context.js';
import { registerUpCommand } from './up.js';
import { registerAdrCommand } from './adr.js';
import { registerEnvCommand } from './env.js';
import { registerTelemetryCommand } from './telemetry.js';
import { registerAskCommand } from './why.js';
import { registerExportCommand } from './export.js';
import { registerInviteCommand } from './invite.js';
import { registerJoinCommand } from './join.js';
import { registerUseCommand } from './use.js';
import { registerAgentsCommand } from './agents.js';
import { registerAiCommand } from './ai.js';
import { registerSyncCommand } from './sync.js';
import { registerMarkCommand } from './mark.js';
import { registerRuleCommand } from './rule.js';
import { registerDemoCommand } from './demo.js';
import { registerLookBackCommand } from './look-back.js';

/**
 * The one list of top-level commands. `align --help` shows the `visible` ones and
 * nothing else; every other command still parses and runs, and docs/commands.md (generated
 * from this list by `npm run docs:commands`) is where it is documented. A register function
 * that adds a command this list does not name fails help-tiers.test.ts, so a new command
 * cannot land without choosing visible or hidden.
 *
 * Measured before this list existed (origin/main 279672f): 24 visible top-level commands,
 * 29 subcommands, 137 flags, `align --help` 54 lines. Commands kept being added after
 * The "20-command wall" complaint (ratify, push, invite), because nothing said which
 * tier a new one belonged to.
 */
export interface CommandEntry {
  /** The top-level command names this register function adds (login.ts adds three). */
  names: string[];
  /** Shown by `align --help`. Everything else is hidden there and documented instead. */
  visible: boolean;
  /** One line for `align --help` and the doc's everyday section, so those never carry
   *  Commander's paragraph-long descriptions. */
  summary: string;
  /** Registered only under ALIGN_INTERNAL=1 (Align team local dev). */
  internal?: true;
  register: (program: Command) => void;
}

export const COMMAND_REGISTRY: readonly CommandEntry[] = [
  // Environment targeting
  { names: ['env'], visible: false, summary: 'Set or show the default environment', register: registerEnvCommand },
  { names: ['demo'], visible: false, summary: 'Watch the edit hook catch a decision in a throwaway repo', register: registerDemoCommand },
  { names: ['look-back'], visible: false, summary: 'Which past pull requests may go against decisions of their day', register: registerLookBackCommand },
  { names: ['telemetry'], visible: false, summary: 'Usage telemetry on, off, status', register: registerTelemetryCommand },

  // Auth + onboarding
  { names: ['login', 'logout', 'whoami'], visible: false, summary: 'Cloud account sign-in', register: registerLoginCommands },
  { names: ['use'], visible: false, summary: 'Choose the coding agent bare `align` opens', register: registerUseCommand },
  { names: ['invite'], visible: false, summary: 'Invite a teammate to your graph', register: registerInviteCommand },
  { names: ['join'], visible: false, summary: "Join your team's graph from an invite link", register: registerJoinCommand },

  // Customer: ask, then connect - the order `align --help` shows them in.
  { names: ['ask'], visible: true, summary: 'Ask your decision graph, with sources', register: registerAskCommand },
  // Which AI model `align ask` writes terminal answers with, or add a key. Hidden: the first
  // `align ask` with nothing configured offers it, and names this command.
  { names: ['ai'], visible: false, summary: 'Choose the AI model align ask uses in the terminal', register: registerAiCommand },
  { names: ['capture'], visible: false, summary: 'Capture one decision from a URL', register: registerCaptureCommand },
  // L5: refresh what was connected. Hidden like capture and push: `connect` is the everyday verb.
  { names: ['sync'], visible: false, summary: 'Bring connected sources up to date in your local graph', register: registerSyncCommand },
  // LM: judge what the guardrail shows. Hidden until the help surface is decided (C8), like sync and capture.
  { names: ['mark'], visible: false, summary: 'Mark a conflict real or false, a replacement, or not a decision (local)', register: registerMarkCommand },
  // Co-change rules: written by hand until the importers emit them. Hidden like mark: a power-user verb.
  { names: ['rule'], visible: false, summary: 'Record a co-change rule: a PR touching some files must also touch another (local)', register: registerRuleCommand },
  {
    names: ['connect'],
    visible: true,
    summary: 'Connect a source and import its decisions',
    register: registerImportCommand,
  },
  // Retired in 0.40.0 and still registered, so `align import git` in an old script
  // fails loudly naming `align connect` instead of being swallowed by the default free-text
  // action and exiting 0. Not `internal` - that means Align team only, and the people who need
  // this are customers with the old spelling saved.
  {
    names: ['import'],
    visible: false,
    summary: 'Removed in 0.40.0 - use align connect',
    register: registerRetiredImportCommand,
  },

  // Customer: search + query
  { names: ['search'], visible: false, summary: 'Keyword search, ranked list', register: registerSearchCommand },
  { names: ['decisions'], visible: false, summary: 'List and show decisions', register: registerDecisionsCommand },
  { names: ['export'], visible: false, summary: 'Export decisions as a brief or JSON', register: registerExportCommand },
  { names: ['spaces'], visible: false, summary: 'List spaces (cloud)', register: registerSpacesCommand },
  { names: ['links'], visible: false, summary: 'Cross-tool decision relationships', register: registerLinksCommand },
  { names: ['stale'], visible: false, summary: 'Code still built on a replaced decision', register: registerStaleCommand },
  { names: ['drift'], visible: false, summary: 'Decisions that may be out of date (cloud)', register: registerDriftCommand },
  { names: ['config'], visible: false, summary: 'Change align settings (the detector)', register: registerConfigCommand },
  { names: ['status'], visible: false, summary: 'What your graph has done for you', register: registerStatusCommand },
  { names: ['doctor'], visible: false, summary: 'Check this install end to end, with one real tool call', register: registerDoctorCommand },
  { names: ['context'], visible: false, summary: 'Write decisions to .align/decisions.md', register: registerContextCommand },
  { names: ['up'], visible: false, summary: "Bring this repo's decisions up to date and write .align/decisions.md", register: registerUpCommand },
  { names: ['adr'], visible: false, summary: 'Draft ADRs in the repo for decisions that have none', register: registerAdrCommand },

  // Customer: CI/alignment check
  // `names` is the commands this register function ADDS, each looked up by the docs renderer -
  // an alias is not one, so `review` is NOT listed here. It reaches help and docs through
  // cmd.alias(). Summary widened because the branch case is the one people ask for by name.
  {
    names: ['check'],
    visible: true,
    summary: 'Check your changes - or this whole branch - against the graph (alias: review)',
    register: registerCheckCommand,
  },
  { names: ['adjudicate'], visible: false, summary: 'Answer a check the judge declined to rule on', register: registerAdjudicateCommand },
  // Agent decisions as claims - the human act, and the per-item promotion after it.
  { names: ['ratify'], visible: false, summary: 'Stand behind an agent-made decision', register: registerRatifyCommand },
  // The human-confirmed alias glossary. Hidden like ratify: an occasional review, not an everyday verb.
  { names: ['glossary'], visible: false, summary: 'Review your org alias glossary (cloud)', register: registerGlossaryCommand },
  { names: ['backlog'], visible: true, summary: 'Turn a decision into issues in Linear, GitHub or Jira (your agent can: align_backlog)', register: registerBacklogCommand },
  { names: ['share'], visible: true, summary: 'Bring your local decisions to your team graph (alias: push)', register: registerShareCommand },

  // Customer: MCP server
  { names: ['mcp'], visible: true, summary: 'Serve the graph to your agent (--setup wires it)', register: registerMcpCommand },
  // Phase P: every coding agent Align works with, installed or not, and how to install each.
  { names: ['agents'], visible: true, summary: 'The coding agents Align opens, and how to install them', register: registerAgentsCommand },

  // Customer: local-first mode (no cloud account required)
  { names: ['local'], visible: false, summary: 'The local graph: start, status, reset, forget', register: registerLocalCommand },

  // Internal: only registered when ALIGN_INTERNAL=1 (Align team local dev)
  { names: ['connector'], visible: false, summary: 'Connector admin (Align team)', internal: true, register: registerConnectorCommands },
  { names: ['dev'], visible: false, summary: 'Local dev stack (Align team)', internal: true, register: registerDevCommands },
];

/** The root itself, listed first in `align --help`: bare `align` is the product. */
export const ROOT_SUMMARY = 'Set up, or see your graph and what to do next';

export function visibleEntries(): CommandEntry[] {
  return COMMAND_REGISTRY.filter((e) => e.visible);
}
