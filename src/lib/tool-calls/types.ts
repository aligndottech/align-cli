import type { ToolCallCheckResponse } from './wire.js';

/** One MCP tool call an app is about to make, in Align's own words. Held in memory only: `input` is never written, logged or put in an error. */
export interface ToolCall {
  sessionId: string | null;
  toolUseId: string;
  /** The MCP server's name, as the person's own config spells it. */
  server: string;
  /** The tool's own name on that server, without the app's prefix. */
  tool: string;
  input: unknown;
  cwd?: string;
  /** The server's address, when the app's payload carries it. Otherwise it is looked up in the app's config. */
  address?: string;
}

export type Decision = ToolCallCheckResponse['decision'];

/** What the person or the agent is told. `silent` is a call that goes ahead with nothing to say. */
export type Say = { kind: 'silent' } | { kind: 'note'; text: string } | { kind: 'stop'; text: string };

/** What one app lets Align do. It says only what is known, and where that is known from. */
export interface AppCapabilities {
  id: string;
  name: string;
  /** null: the vendor does not say. */
  plan: string | null;
  sees: 'tool_calls' | 'edits_only';
  /** The app shows a line without stopping the call. */
  canWarn: boolean;
  canStop: boolean;
  /** How long the app waits for the hook, in ms, as Align registers it. */
  budgetMs: number;
  onNoAnswer: 'goes_ahead' | 'customer_chooses' | 'unknown';
  /** `real_run`: a real payload from the app is saved in this repo and a test replays it. */
  evidence: 'real_run' | 'vendor_docs' | 'partly' | 'preview';
  source: string;
  checkedOn: string;
}

/** Where things live on this machine. A parameter, so a test never touches the real home. */
export interface Machine {
  home: string;
  env: Record<string, string | undefined>;
}

/** Where a hook goes. `json`: an entry in a config file the person also uses. `file`: one file Align owns. */
export type HookPlace =
  | { kind: 'json'; path: (m: Machine) => string; event: string; version?: number; entry: (command: string) => Record<string, unknown> }
  | { kind: 'file'; path: (m: Machine) => string; body: (targetArgs: string[]) => string };

export interface AppAdapter {
  capabilities: AppCapabilities;
  /** The folder that exists when the app is installed for this person. */
  homeDir: (m: Machine) => string;
  /**
   * `other`: a call Align has nothing to do with, such as one of the app's own tools. null: a payload this adapter cannot read,
   * which the person is told about, because an app that changed its format would otherwise look checked.
   */
  read: (payload: unknown, servers: () => string[]) => ToolCall | 'other' | null;
  /** The addresses the app's own config files give for a server name, for an app whose payload does not carry it. */
  configFiles: (m: Machine, cwd: string | undefined) => ConfigFile[];
  /** The app's own output shape. null prints nothing. */
  render: (say: Say) => unknown | null;
  hook: HookPlace;
  /** The app treats a failed hook as a refusal, so the command must never fail. */
  failedHookStops?: true;
  /** The hook this writes has only been shown to run in a Unix shell. */
  notOnWindows?: true;
  /** One line for the person after the hook is written, when the app needs something from them. */
  afterInstall?: string;
}

export interface ConfigFile {
  path: string;
  format: 'json' | 'toml';
  /** Where the servers sit in the file, as key paths. */
  at: string[][];
}
