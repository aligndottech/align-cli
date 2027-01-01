import { stripBom } from './bom.js';
import Conf from 'conf';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mergeWrittenConfig, type WrittenConfig } from './safe-config-write.js';
import { STORABLE_PROVIDERS, type StoredProviderId } from './llm-providers.js';
import { type ActiveScope, CONFLUENCE_PAGE_ID, type Narrowing, NOTION_ID, type StoredScope } from './scope-values.js';

import { asDestinationName, type TeamDestinationName, validateDestinationName } from './destination-name.js';
import { assertTransport, sameAddress } from './destination-trust.js';
import { agentDestinationChange } from './agent-connect/agent-destination.js';
import { alignConfigDir, ensurePrivateDir, tightenFile } from './private-files.js';
import { defaultTokenVault, type TokenVault } from './token-store.js';
import { envCredentials } from './token-env.js';
import { KNOWN_SOURCES } from './sync/source-ids.js';

export type BuiltinEnv = 'local' | 'preview' | 'prod';
/** A builtin, or the name of a team destination saved by `align join`. */
export type EnvName = BuiltinEnv | TeamDestinationName;

export interface EnvironmentConfig {
  gatewayUrl: string;
  authToken: string | null;
  tenantId: string | null;
  /** The address that said the company is `tenantId`. ALIGN_GATEWAY_URL can name another one later, and the company is not true there. */
  tenantGatewayUrl?: string;
  ngrokUrl?: string;
  mode: 'demo' | 'auth' | 'local-embedded';
  localDbPath?: string;
  /** 'team' for a destination saved by `align join`; absent for the three builtins. */
  kind?: 'builtin' | 'team';
  /** Team destinations: the web app the gateway named at join time (never guessed from the gateway URL). */
  appUrl?: string;
  /** Team destinations: the org name the SERVER claimed. Display only, never an identity. */
  orgNameClaimed?: string;
  joinedAt?: string;
  /** Set in memory by `align mcp`, never saved: `align connect agents` made this destination, so its token is limited to reading. */
  agentDestination?: boolean;
}

/**
 * What `align connect agents` did, kept under the agent destination's name so `--undo` takes back
 * exactly that and nothing else. No secret: the token lives in the destination entry itself.
 */
export interface AgentConnectRecord {
  /** The environment whose gateway the agents were connected to. */
  env: string;
  /** The gateway origin at connect time, shown by undo so a person sees which server they are leaving. */
  gatewayUrl: string;
  /** Names of the agents whose config this command wrote an `align` entry into. */
  clients: string[];
  /** The agent token's id on the server when it could be matched by name, else absent. Never the token. */
  tokenId?: string;
  tokenName?: string;
  /** SHA-256 of the agent token saved as the destination, so a later swap for another token can be seen. Never the token. */
  tokenSha256?: string;
  /** The exact files written, by agent name, so undo works on those paths even if an XDG variable has changed since. */
  paths?: Record<string, { config: string; hooks?: string }>;
  connectedAt: string;
}

const DEFAULTS: Record<BuiltinEnv, EnvironmentConfig> = {
  local:   { gatewayUrl: 'http://localhost:8080',          authToken: null, tenantId: null, mode: 'demo' },
  preview: { gatewayUrl: 'https://api.preview.align.tech', authToken: null, tenantId: null, mode: 'auth' },
  prod:    { gatewayUrl: 'https://api.align.tech',          authToken: null, tenantId: null, mode: 'auth' },
};

/** One writer of "does this env hold a credential": a saved token, or ALIGN_TOKEN (getEnvironment folds it into authToken). Doctor and the gateway client both ask this. */
export function hasCredential(env: Pick<EnvironmentConfig, 'authToken'>): boolean {
  return Boolean(env.authToken);
}

/** The gateway URL an environment uses when nothing overrides it (ALIGN_GATEWAY_URL, a saved value). */
export function defaultGatewayUrlFor(env: string): string {
  return (DEFAULTS as Record<string, EnvironmentConfig | undefined>)[env]?.gatewayUrl ?? '';
}

/**
 * Local-embedded mode never makes an HTTP call for its own operations (it reads a
 * local embedded DB - see gateway-client.ts's `createLocalGatewayClient` branch), so the
 * `local` env's `gatewayUrl` above (`http://localhost:8080`) is a leftover from the unrelated
 * self-hosted `demo` mode and nothing real listens there. The anonymous usage ping
 * (usage-telemetry.ts) has to reach somewhere real regardless of which env resolved to
 * local-embedded, so it targets this - Align's actual hosted API, same single source of truth
 * as `DEFAULTS.prod.gatewayUrl` rather than a second literal of the same URL.
 */
export const ALIGN_HOSTED_GATEWAY_URL = DEFAULTS.prod.gatewayUrl;

/**
 * The one place the `local` env's default (unconfigured) gateway URL is spelled,
 * so the "you never ran a local setup" guard in gateway-client.ts compares against the
 * same literal DEFAULTS.local uses rather than a second copy of it (code-style.md, "two
 * writers of one fact").
 */
export const LOCAL_DEFAULT_GATEWAY_URL = DEFAULTS.local.gatewayUrl;

/**
 * Local-only users have no account, so consent is stored on the machine, not the
 * server. 'granted' / 'declined' are the prompt's two answers and decide USAGE telemetry;
 * 'off' (written by `align telemetry off`) also stops the two default-on beacons -
 * the stored equivalent of `DO_NOT_TRACK=1`. See usage-telemetry.ts's localTierAllows.
 */
export type TelemetryConsent = 'granted' | 'declined' | 'off';

/**
 * One-time, idempotent: if the old suffixed config exists and the new one does not yet,
 * copy it across. `conf`'s default `projectSuffix: 'nodejs'` has been in effect since the
 * CLI's very first `align login`, so this is not a new-feature migration - it is real
 * historical state (cloud auth tokens, tenant ids, and any saved connector tokens) that
 * would otherwise be silently orphaned the moment config.ts starts reading the
 * suffix-free directory. The old file is left in place, never deleted, and an existing
 * file at the new location is never overwritten - this only ever fills a gap.
 *
 * Copilot review on #231: this used to run automatically inside createConfigStore(), so
 * every test that mocks `conf` but not `fs`/`env-paths` was touching the REAL filesystem
 * on whatever machine ran the suite - on a developer's own laptop, silently copying their
 * real ~/.config/align-cli-nodejs/config.json. A migration is a real-process-startup
 * concern, not a store-construction one: the constructor stays pure, and this is called
 * exactly once, from src/index.ts, before any command runs.
 */
export function migrateConfigDirectory(oldDir: string, newDir: string): void {
  const oldFile = path.join(oldDir, 'config.json');
  const newFile = path.join(newDir, 'config.json');
  if (fs.existsSync(newFile) || !fs.existsSync(oldFile)) return;
  // copyFileSync carries the old file's mode across, so the copy is tightened (it holds tokens).
  ensurePrivateDir(newDir);
  fs.copyFileSync(oldFile, newFile);
  tightenFile(newFile);
}

/**
 * The providers a key can be saved for (it started with Groq and Gemini; the first-ask
 * prompt and `align ai` save any of them). The name is kept for the callers that predate the
 * widening.
 */
export type GuidedProviderKey = StoredProviderId;

/** The stored `align ask` provider preference (`align ai`). Both fields optional. */
export interface LlmPreference { provider?: string; model?: string }

/**
 * Saved provider keys and the saved preference, as data for local-llm's setSavedLlmSource.
 * cli.ts installs it; local-llm reads it on every call. Never written to process.env (H1):
 * every child process inherits process.env, including the coding agent bare `align` opens.
 */
export function savedLlmConfig(config: {
  getProviderKey(provider: GuidedProviderKey): string | null;
  getLlmPreference(): LlmPreference;
}): { keys: Partial<Record<GuidedProviderKey, string>>; provider?: string; model?: string } {
  const keys: Partial<Record<GuidedProviderKey, string>> = {};
  for (const p of STORABLE_PROVIDERS) {
    const k = config.getProviderKey(p);
    if (k) keys[p] = k;
  }
  return { keys, ...config.getLlmPreference() };
}

export type LeadPromptOutcome = 'declined' | 'submitted' | 'skipped';
export interface LeadState { shownAt?: string; version?: string; outcome?: LeadPromptOutcome; submittedAt?: string }

/** How the one-time GitHub star ask ended (lib/star-prompt.ts). 'link-shown' is a yes where neither gh nor the browser worked. */
export type StarOutcome = 'starred' | 'opened' | 'link-shown' | 'declined';
export interface StarState { uses?: number; shownAt?: string; outcome?: StarOutcome }

/** The config key a source's scope choice lives under: per machine, or per repo (see getConnectorScope). */
const scopeKey = (env: string, connectorKey: string, repo?: string | null): string =>
  repo ? `${env}:${connectorKey}:scope:repo:${repo}` : `${env}:${connectorKey}:scope`;

export interface ConfigStoreDeps {
  /** Where connector tokens live. Tests inject a fake; the default is the OS credential store with the config file as the stated fallback. */
  vault?: TokenVault;
}

export function createConfigStore(deps: ConfigStoreDeps = {}) {
  const store = new Conf<{
    environments: Record<string, Partial<EnvironmentConfig>>;
    defaultEnv: EnvName;
    connectorTokens: Record<string, string>;
    /** Accounts (`<env>:<source>`) whose token is in the OS credential store, each with the time it was written there (ms). Never a secret: it lets "forget everything" find them, and says which copy is newer. */
    keychainTokens?: Record<string, number>;
    /** When each plaintext copy in connectorTokens was written (ms). A copy with no entry came from an older version, which never wrote to the keychain, so it is the newer one. */
    connectorTokenTimes?: Record<string, number>;
    installId?: string;
    telemetryConsent?: TelemetryConsent;
    telemetryNoticeShownAt?: string;
    // when the notice that also discloses agent use (hook and MCP counts) printed. An install that
    // only saw the older wording has telemetryNoticeShownAt and not this, so it is shown the new one
    // once and sends no agent_use until then.
    agentUseNoticeShownAt?: string;
    leadPromptShownAt?: string;
    leadPromptVersion?: string;
    leadPromptOutcome?: LeadPromptOutcome;
    leadEmailSubmittedAt?: string;
    // The GitHub star ask (lib/star-use.ts counts, lib/star-prompt.ts asks). NOT telemetry: local only, nothing is sent.
    starUses?: number;
    starPromptShownAt?: string;
    starPromptOutcome?: StarOutcome;
    telemetryOffReason?: 'env';
    telemetryOffVia?: string;
    telemetryOffAt?: string;
    agent?: string;
    /** The engine behind Align's own agent, 'align' or 'claude', as last chosen with --engine. */
    agentEngine?: string;
    /** How Align is used in each repo, by absolute repo path: 'keep' (the user's own agent) or 'own' (Align's agent). */
    runChoices?: Record<string, string>;
    /** Which local relationship detector to run when ALIGN_DETECTOR is unset: 'v0' or 'v1'. */
    detector?: string;
    launchOff?: boolean;
    backgroundSyncOff?: boolean;
    /** Type relationships with the person's own model after each background refresh. Unset: never asked, so off. */
    autoClassify?: boolean;
    /** Print the one-line offer to turn a captured decision into tickets. Unset: on. */
    backlogOffer?: boolean;
    /** Extra glob pathspecs whose doc files `align connect docs` reads as ADRs, in a git repo. Unset: none. */
    adrPatterns?: string[];
    backgroundSyncNoticeShownAt?: string;
    reauthLineShownAt?: string;
    refusedWrites?: string[];
    writtenConfigs?: Record<string, WrittenConfig>;
    funnelStagesRecorded?: string[];
    agentUseSentAt?: Record<string, number>;
    providerKeys?: Partial<Record<GuidedProviderKey, string>>;
    llm?: LlmPreference;
    askKeyOfferDismissed?: boolean;
    teamScopeDisclosedFor?: string[];
    shareDestination?: string;
    toolCallNotesRemoved?: string;
    /** `align connect agents`, by agent destination name. */
    agentConnects?: Record<string, AgentConnectRecord>;
  }>({
    // ~/.align (alignConfigDir): one folder for config and the local graph. cwd overrides the OS config
    // directory conf would otherwise pick from projectName.
    cwd: alignConfigDir(),
    projectName: 'align-cli',
    // conf's own default is 'nodejs' (node_modules/conf/dist/source/index.js), which
    // writes to ~/.config/align-cli-nodejs - a DIFFERENT directory from the one
    // local-mode.ts hand-computes for the local graph DB (~/.config/align-cli). Found
    // live: `rm -rf ~/.config/align-cli` silently left every saved token, telemetry
    // consent and auth config untouched, one directory over. Disabling the suffix
    // makes this match env-paths('align-cli', { suffix: '' }) - the same call
    // local-mode.ts now makes directly, so there is one authority, not two guesses.
    projectSuffix: '',
    defaults: { environments: {}, defaultEnv: 'prod', connectorTokens: {}, keychainTokens: {}, connectorTokenTimes: {} },
    // This file holds the read-only tokens local mode asks for, so it is a credential file
    // rather than ordinary config. 0600 is also what the setup copy promises the user.
    configFileMode: 0o600,
    // conf parses with JSON.parse and throws on a byte-order mark, which stopped every command.
    deserialize: (text) => JSON.parse(stripBom(text)),
  });
  // configFileMode applies when conf WRITES the file, and conf creates the directory 0755. Re-check
  // both on every open, so a file an older version wrote 0644 is tightened before anything reads it.
  // `path` is absent only on a test double of conf.
  if (typeof store.path === 'string') {
    ensurePrivateDir(path.dirname(store.path));
    tightenFile(store.path);
  }

  const getEnvs = () => store.get('environments') as Record<string, Partial<EnvironmentConfig>>;
  const getTokens = () => store.get('connectorTokens') as Record<string, string>;
  // Connector tokens: the OS credential store first, the 0600 file only as the stated fallback (token-store.ts). The primary
  // token of a connector is the two-part `<env>:<source>` entry; its extra fields, scopes, cloudId and siteBase have more parts
  // and stay in the file, because none of them is a secret.
  const vault = deps.vault ?? defaultTokenVault({ blobFile: path.join(alignConfigDir(), 'token-blobs.json') });
  const account = (env: EnvName, connectorKey: string) => `${env}:${connectorKey}`;
  const readIndex = (): Record<string, number> => {
    const v = store.get('keychainTokens') as unknown;
    // An array is the first shape this field had, before it carried times: those entries are older than any timestamp.
    if (Array.isArray(v)) return Object.fromEntries((v as string[]).map((a) => [a, 0]));
    return { ...((v as Record<string, number> | undefined) ?? {}) };
  };
  const writeIndex = (m: Record<string, number>) => { store.set('keychainTokens', m); };
  const fileTimes = (): Record<string, number> => ({ ...(store.get('connectorTokenTimes') ?? {}) });
  const writeFileTimes = (m: Record<string, number>) => { store.set('connectorTokenTimes', m); };
  /** Accounts whose keychain read failed in this process. A failed read is "unknown", never "not connected". */
  const readFailed = new Set<string>();
  const dropFileCopy = (acct: string) => {
    const { [acct]: _gone, ...rest } = getTokens();
    store.set('connectorTokens', rest);
    const { [acct]: _t, ...times } = fileTimes();
    writeFileTimes(times);
  };
  /**
   * The stored token for one account. Two copies can exist (a fallback write left a plaintext one, then the keychain came back); the
   * NEWER write wins, by the timestamps, and a plaintext copy that is newer is moved into the keychain here. A copy with no timestamp
   * is from an older version, which never wrote to the keychain, so it is the newer one. A copy is dropped only when the keychain
   * verifiably holds the newer or same value: a failed or empty keychain never costs the file copy.
   */
  const storedToken = (acct: string): string | undefined => {
    readFailed.delete(acct);
    const index = readIndex();
    const file = getTokens()[acct];
    if (file !== undefined) {
      const fileAt = fileTimes()[acct];
      const keyAt = index[acct];
      if (keyAt === undefined || fileAt === undefined || fileAt > keyAt) {
        if (vault.migrate(acct, file)) {
          dropFileCopy(acct);
          writeIndex({ ...readIndex(), [acct]: Date.now() });
        }
        return file;
      }
      const kept = vault.read(acct, true);
      if (kept.status === 'found') { dropFileCopy(acct); return kept.value; }
      return file;
    }
    const r = vault.read(acct, acct in index);
    if (r.status === 'found') return r.value;
    if (r.status === 'failed') readFailed.add(acct);
    return undefined;
  };
  /** Writes one token: to the keychain when it verifiably holds it (and the plaintext copy goes in the same operation), else to the file (the vault has said so). */
  const putToken = (tokens: Record<string, string>, acct: string, token: string): Record<string, string> => {
    const r = vault.write(acct, token);
    readFailed.delete(acct);
    if (r.store === 'keychain') {
      writeIndex({ ...readIndex(), [acct]: Date.now() });
      const { [acct]: _t, ...times } = fileTimes();
      writeFileTimes(times);
      const { [acct]: _gone, ...rest } = tokens;
      return rest;
    }
    writeFileTimes({ ...fileTimes(), [acct]: Date.now() });
    return { ...tokens, [acct]: token };
  };
  /** Removes an account from the keychain and its record. `failed` means it may still be there: the record is kept so a later forget can retry. */
  const dropFromKeychain = (acct: string): boolean => {
    const index = readIndex();
    const r = vault.remove(acct);
    const failed = r === 'failed' || (r === 'no-store' && acct in index);
    if (!failed && acct in index) { const { [acct]: _gone, ...rest } = index; writeIndex(rest); }
    const { [acct]: _t, ...times } = fileTimes();
    writeFileTimes(times);
    readFailed.delete(acct);
    return failed;
  };
  // A team destination is a saved entry of kind team under a VALID name. The name check is what keeps a hand-edited key
  // such as `a;b` from ever reaching a command line this CLI prints (envFlag) or a `--env` an agent config stores.
  const isTeam = (name: string): boolean => Object.hasOwn(getEnvs(), name) && getEnvs()[name]?.kind === 'team' && validateDestinationName(name) === null;

  // Extra fields (an Atlassian email, a GitLab domain) live beside the token under a `field:`
  // segment. The OAuth path already writes `<env>:<key>:cloudId` and `:siteBase` in this same
  // map, and the segment is what stops a connector field of either name colliding with them.
  const fieldPrefix = (env: EnvName, connectorKey: string) => `${env}:${connectorKey}:field:`;

  const heldEnvironment = (env: EnvName): EnvironmentConfig => {
    // A team destination is exactly what `align join` stored. No builtin defaults, and none of
    // the ALIGN_* overrides below: those exist for CI and self-hosts of the builtins, and on a
    // named destination they would let the shell redirect a saved token to another server (S4, S5).
    if (!Object.hasOwn(DEFAULTS, env)) {
      const saved = isTeam(env) ? getEnvs()[env] : undefined;
      if (saved === undefined) throw new Error(`Unknown environment "${String(env).slice(0, 40)}"`);
      // The file is a person's to edit: the transport rule is re-checked on READ, so a hand-written plain-http gateway is unusable, not trusted.
      if (saved.gatewayUrl) assertTransport(saved.gatewayUrl);
      if (saved.appUrl) assertTransport(saved.appUrl);
      return { authToken: null, tenantId: null, mode: 'auth', ...saved } as EnvironmentConfig;
    }
    const base = { ...DEFAULTS[env as BuiltinEnv], ...(getEnvs()[env] ?? {}) } as EnvironmentConfig;
    // Env var overrides - useful for CI and self-hosted deployments
    if (!base.authToken && process.env['ALIGN_TOKEN']) {
      base.authToken = process.env['ALIGN_TOKEN'];
    }
    if (process.env['ALIGN_GATEWAY_URL']) {
      base.gatewayUrl = process.env['ALIGN_GATEWAY_URL'];
    }
    // Absent in a file an older version wrote: then nothing says it is wrong, and it is kept.
    if (base.tenantGatewayUrl !== undefined && sameAddress(base.tenantGatewayUrl) !== sameAddress(base.gatewayUrl)) base.tenantId = null;
    if (!base.tenantId && process.env['ALIGN_TENANT_ID']) {
      base.tenantId = process.env['ALIGN_TENANT_ID'];
    }
    return base;
  };
  /** Where a company was just read. A team destination has one address of its own, which nothing overrides. */
  const readAt = (env: EnvName): Pick<Partial<EnvironmentConfig>, 'tenantGatewayUrl'> =>
    Object.hasOwn(DEFAULTS, env) ? { tenantGatewayUrl: heldEnvironment(env).gatewayUrl } : {};
  const agentRecord = (name: string): AgentConnectRecord | null => {
    const all = store.get('agentConnects') ?? {};
    return Object.hasOwn(all, name) ? all[name]! : null;
  };

  return {
    /**
     * What every command reads. A destination `align connect agents` made is vouched for by its record (token fingerprint and gateway
     * URL); when what is saved no longer matches, the token is withheld, so no command (an `align check --env <dest>` hook included)
     * sends a person's token, or the agent token to another host. Connect, undo and `align mcp` compare against the real value
     * through getHeldEnvironment.
     */
    getEnvironment(env: EnvName): EnvironmentConfig {
      const held = heldEnvironment(env);
      if (held.authToken && agentDestinationChange({ getAgentConnect: agentRecord }, env, held) !== null) return { ...held, authToken: null };
      return held;
    },
    /** Every sign-in in the file, with the address its company was read at. Nothing from the shell: this says what is saved, not what is used. */
    savedSignIns(): Array<Pick<EnvironmentConfig, 'gatewayUrl' | 'tenantId' | 'authToken'>> {
      return Object.entries(getEnvs()).filter(([, e]) => Boolean(e)).map(([name, e]) => ({
        gatewayUrl: e.tenantGatewayUrl ?? e.gatewayUrl ?? defaultGatewayUrlFor(name), tenantId: e.tenantId ?? null, authToken: e.authToken ?? null,
      }));
    },
    /** Changes each time `align mcp --remove` takes the notes of missed tool calls away, so a process already at work can tell. */
    getToolCallNotesRemoved(): string | null { return store.get('toolCallNotesRemoved') ?? null; },
    markToolCallNotesRemoved() { store.set('toolCallNotesRemoved', randomUUID()); },
    /** The destination exactly as saved, with no agent guard: only code that compares it to the agent record should use it. */
    getHeldEnvironment: heldEnvironment,
    /** One write: a crash cannot leave a token saved without the gateway it belongs to. */
    saveTeamDestination(
      name: string,
      d: { gatewayUrl: string; appUrl: string; authToken: string; tenantId: string | null; orgNameClaimed?: string },
      now: Date = new Date(),
    ) {
      const valid = asDestinationName(name);
      if (!d.authToken) throw new Error('saveTeamDestination: needs a non-empty token');
      const entry: Partial<EnvironmentConfig> = {
        kind: 'team',
        mode: 'auth',
        gatewayUrl: assertTransport(d.gatewayUrl),
        appUrl: assertTransport(d.appUrl),
        authToken: d.authToken,
        tenantId: d.tenantId,
        joinedAt: now.toISOString(),
        ...(d.orgNameClaimed === undefined ? {} : { orgNameClaimed: d.orgNameClaimed }),
      };
      store.set('environments', { ...getEnvs(), [valid]: entry });
    },
    /** Logout for a team destination: the entry stays so `align login --env <name>` can renew it. */
    clearTeamToken(name: string) {
      const envs = getEnvs();
      if (!isTeam(name)) return;
      store.set('environments', { ...envs, [name]: { ...envs[name], authToken: null } });
    },
    getShareDestination(): string | null {
      const n = store.get('shareDestination');
      return typeof n === 'string' && isTeam(n) ? n : null;
    },
    setShareDestination(name: string) {
      if (!isTeam(name)) {
        throw new Error(`"${name.slice(0, 40)}" is not a saved team destination`);
      }
      store.set('shareDestination', name);
    },
    clearShareDestination() { store.delete('shareDestination'); },
    setAuthToken(env: EnvName, token: string) {
      const envs = getEnvs();
      const next: Partial<EnvironmentConfig> = { ...(envs[env] ?? {}), authToken: token };
      // The company belongs to the token it was read with. Another token can be another company's, so whoever saves one sets it again.
      if (heldEnvironment(env).authToken !== token) {
        delete next.tenantId;
        delete next.tenantGatewayUrl;
      }
      store.set('environments', { ...envs, [env]: next });
    },
    setTenantId(env: EnvName, tenantId: string) {
      const envs = getEnvs();
      store.set('environments', { ...envs, [env]: { ...(envs[env] ?? {}), tenantId, ...readAt(env) } });
    },
    /**
     * The company, for the sign-in and the address it was read with, and no other. False, and nothing saved, when either changed while
     * the server was asked: a second sign-in would otherwise be labelled with the first one's company.
     */
    setVerifiedTenantId(env: EnvName, read: Pick<EnvironmentConfig, 'authToken' | 'gatewayUrl'>, tenantId: string): boolean {
      const envs = getEnvs();
      if (!read.authToken || envs[env]?.authToken !== read.authToken || sameAddress(heldEnvironment(env).gatewayUrl) !== sameAddress(read.gatewayUrl)) return false;
      store.set('environments', { ...envs, [env]: { ...envs[env], tenantId, ...readAt(env) } });
      return true;
    },
    setNgrokUrl(url: string) {
      const envs = getEnvs();
      store.set('environments', { ...envs, local: { ...(envs['local'] ?? {}), ngrokUrl: url } });
    },
    /** True only for a destination `align join` saved. A builtin name is never one. */
    hasTeamDestination(name: string): boolean {
      return isTeam(name);
    },
    listTeamDestinationNames(): string[] {
      return Object.keys(getEnvs()).filter(isTeam).sort();
    },
    getAgentConnect: agentRecord,
    setAgentConnect(name: string, record: AgentConnectRecord) {
      store.set('agentConnects', { ...(store.get('agentConnects') ?? {}), [name]: record });
    },
    clearAgentConnect(name: string) {
      const { [name]: _gone, ...rest } = store.get('agentConnects') ?? {};
      if (Object.keys(rest).length === 0) store.delete('agentConnects');
      else store.set('agentConnects', rest);
    },
    setDefaultEnv(env: EnvName) { store.set('defaultEnv', env); },
    getDefaultEnv(): EnvName { return store.get('defaultEnv') as EnvName; },
    getConnectorToken(env: EnvName, connectorKey: string): string | null {
      return storedToken(account(env, connectorKey)) ?? null;
    },
    setConnectorToken(env: EnvName, connectorKey: string, token: string) {
      store.set('connectorTokens', putToken(getTokens(), account(env, connectorKey), token));
    },
    /**
     * Everything local mode collected for one connector: the token plus whatever extra fields
     * that connector asks for. `null` means nothing is stored, which is what setup uses to tell
     * "never connected" from "connected with a token and no extras" - GitHub is the second case,
     * and reading it as the first is how it ended up re-asking on every run.
     */
    getConnectorFields(env: EnvName, connectorKey: string): Record<string, string> | null {
      // A person's environment (a password manager) outranks everything stored, and is only ever read: see saveConnectorFields.
      const fromEnv = env === 'local' ? envCredentials(connectorKey) : null;
      const token = fromEnv?.['token'] ?? storedToken(account(env, connectorKey));
      if (token === undefined) return null;

      const prefix = fieldPrefix(env, connectorKey);
      const fields: Record<string, string> = { token };
      for (const [key, value] of Object.entries(getTokens())) {
        if (key.startsWith(prefix)) fields[key.slice(prefix.length)] = value;
      }
      return { ...fields, ...fromEnv };
    },
    saveConnectorFields(env: EnvName, connectorKey: string, fields: Record<string, string>) {
      const { token, ...extras } = fields;
      // An empty token would be stored as a connector that reads as saved and cannot be used:
      // setup's reuse check is truthy so it would ask again, while getConnectorFields and
      // `local forget` would both report a credential that is not there. Refuse it here, where
      // there is one writer, rather than teaching every reader to distrust the value.
      if (!token) throw new Error(`saveConnectorFields: ${connectorKey} needs a non-empty token`);
      const prefix = fieldPrefix(env, connectorKey);
      // What the environment supplied is read-through. Setup saves back whatever it read, so a value that equals the variable's is
      // skipped here: a password-manager token must never reach the keychain or the disk.
      const fromEnv = env === 'local' ? envCredentials(connectorKey) : null;
      let updated = getTokens();
      if (fromEnv?.['token'] !== token) updated = putToken(updated, account(env, connectorKey), token);
      for (const [name, value] of Object.entries(extras)) {
        if (fromEnv?.[name] !== value) updated = { ...updated, [`${prefix}${name}`]: value };
      }
      store.set('connectorTokens', updated);
    },
    /** Drops every key this connector owns - token, extra fields, and any OAuth cloudId/siteBase. */
    forgetConnector(env: EnvName, connectorKey: string): { keychainFailed: boolean } {
      const owned = `${env}:${connectorKey}`;
      const keychainFailed = dropFromKeychain(owned);
      if (env === 'local') {
        const told = store.get('teamScopeDisclosedFor') ?? [];
        store.set('teamScopeDisclosedFor', told.filter((e) => !e.startsWith(`${connectorKey}|`)));
      }
      const kept = Object.fromEntries(
        Object.entries(getTokens()).filter(([key]) => key !== owned && !key.startsWith(`${owned}:`)),
      );
      store.set('connectorTokens', kept);
      return { keychainFailed };
    },
    /** Every connector in one environment. The other environments' credentials are untouched. */
    forgetAllConnectors(env: EnvName): { keychainFailed: boolean } {
      if (env === 'local') store.set('teamScopeDisclosedFor', []);
      // The index says what was put in the keychain; the known sources cover a config file that lost it. Both, because a token
      // left behind in the keychain after "remove every token" is the one outcome this command must not have.
      const accounts = new Set([
        ...Object.keys(readIndex()).filter((a) => a.startsWith(`${env}:`)),
        ...(env === 'local' ? KNOWN_SOURCES.map((k) => account(env, k)) : []),
      ]);
      let keychainFailed = false;
      for (const a of accounts) if (dropFromKeychain(a)) keychainFailed = true;
      const kept = Object.fromEntries(
        Object.entries(getTokens()).filter(([key]) => !key.startsWith(`${env}:`)),
      );
      store.set('connectorTokens', kept);
      return { keychainFailed };
    },
    /** A token is saved for this source: in the file, or recorded as being in the keychain (even when it cannot be read just now). Not an environment variable. */
    hasStoredToken(env: EnvName, connectorKey: string): boolean {
      const acct = account(env, connectorKey);
      return getTokens()[acct] !== undefined || acct in readIndex();
    },
    /** The keychain could not be read for this source in this process: connected, but unknown. Callers must not conclude "not connected". */
    tokenReadFailed(env: EnvName, connectorKey: string): boolean {
      return readFailed.has(account(env, connectorKey));
    },
    /** Connected, or unknown because the read failed. The question for anything that would otherwise shrink what is shown or synced. */
    isConnected(env: EnvName, connectorKey: string): boolean {
      return this.getConnectorFields(env, connectorKey) !== null || readFailed.has(account(env, connectorKey));
    },
    /** Which store holds connector tokens on this machine, for `align doctor`. */
    tokenStoreStatus() {
      return vault.describe();
    },
    getConnectorCloudId(env: EnvName, connectorKey: string): string | null {
      const tokens = store.get('connectorTokens') as Record<string, string>;
      return tokens[`${env}:${connectorKey}:cloudId`] ?? null;
    },
    setConnectorCloudId(env: EnvName, connectorKey: string, cloudId: string) {
      const tokens = store.get('connectorTokens') as Record<string, string>;
      store.set('connectorTokens', { ...tokens, [`${env}:${connectorKey}:cloudId`]: cloudId });
    },
    getConnectorSiteBase(env: EnvName, connectorKey: string): string | null {
      const tokens = store.get('connectorTokens') as Record<string, string>;
      return tokens[`${env}:${connectorKey}:siteBase`] ?? null;
    },
    setConnectorSiteBase(env: EnvName, connectorKey: string, siteBase: string) {
      const tokens = store.get('connectorTokens') as Record<string, string>;
      store.set('connectorTokens', { ...tokens, [`${env}:${connectorKey}:siteBase`]: siteBase });
    },
    /**
     * L4: what the person chose to read for a source, kept beside its token under `<env>:<source>:scope` so forgetting the
     * connector removes it too. Non-secret, and not a `:field:` key, so no fetch is ever handed it as a credential.
     * An entry that is PRESENT but unreadable (truncated, or written by a newer CLI) reads as yours, never as "no choice": for GitHub
     * and GitLab "no choice" means "widen from the folder", and a damaged record must not do that. Only an absent entry is null.
     */
    // KNOWN LIMIT (lost updates): this store reads the whole file and writes the whole file, and every setter here is a read-modify-write of
    // one key. Two Align processes writing at the same instant can lose one write. Re-reading just before each set (as the setters do) keeps the
    // window to milliseconds; a lock was judged not worth its cost for a settings file. The visible failure for a scope is the old scope staying in force.
    // PER REPO: a choice made in a repo is stored under `<env>:<source>:scope:repo:<identity>`. `repo` set reads that entry
    // first and falls back to the per-machine `<env>:<source>:scope` written before choices were per repo, so an old "yours" still applies
    // in a repo with no choice of its own, but only when that entry is yours (never a team or a skip). Absent or null `repo` is the per-machine entry. `forgetConnector` removes every one of them
    // (they all start with `<env>:<source>:`), and none is a `:field:` key, so no fetch is handed one as a credential.
    /** The scope stored for a source: this repo's own entry, else a per-machine yours. Null when nothing applies, so the caller's default does. */
    getConnectorScope(env: EnvName, connectorKey: string, repo?: string | null): StoredScope | null {
      const tokens = getTokens();
      const own = repo ? tokens[scopeKey(env, connectorKey, repo)] : undefined;
      const raw = own ?? tokens[scopeKey(env, connectorKey)];
      if (raw === undefined) return null;
      // The per-machine entry is a fallback for YOURS only. A team or skip chosen per machine, before choices were per repo, must not
      // apply in a repo that has none of its own: that is how a team picked in one clone was read into every other.
      // Only a readable team, narrowed or skip entry is withheld. A damaged or unknown one falls through to the yours reading below (the
      // narrower scope): null would mean "no choice", which widens GitHub and GitLab from the folder.
      if (repo && own === undefined && ['team', 'narrowed', 'skip'].includes(topLevelKind(raw) as string)) return null;
      try {
        const v = JSON.parse(raw) as { kind?: unknown; values?: unknown; labels?: unknown };
        if (v.kind === 'yours') return { kind: 'yours' };
        // Written by this CLI only; an older one reads the unknown kind as yours, the narrower scope, which is the fail direction wanted.
        if (v.kind === 'skip') return { kind: 'skip' };
        const strings = (x: unknown): x is string[] => Array.isArray(x) && x.length > 0 && x.every((e) => typeof e === 'string');
        // "narrowed" is a team scope with a narrowing: stored under its own kind so an older CLI reads it as yours, never as the
        // whole project. A narrowing that does not parse is yours too.
        const narrow = v.kind === 'narrowed' ? narrowingOf((v as { narrow?: unknown }).narrow) : undefined;
        // Notion's yours is everything shared, WIDER than any narrowing: an unreadable one must not fall back to it.
        if (v.kind === 'narrowed' && narrow === undefined) return connectorKey === 'notion' ? { kind: 'unreadable' } : { kind: 'yours' };
        if ((v.kind === 'team' || narrow !== undefined) && strings(v.values) && strings(v.labels)) {
          const n = narrow !== undefined ? { narrow } : {};
          const p = (v as { pending?: { previous?: unknown } }).pending;
          if (p === undefined) return { kind: 'team', values: v.values, labels: v.labels, ...n };
          // A waiting team scope whose "previous" cannot be read stays waiting on yours: never an active team read.
          const prev = p.previous as { kind?: unknown; values?: unknown; labels?: unknown; narrow?: unknown } | null | undefined;
          const prevNarrow = prev?.kind === 'narrowed' ? narrowingOf(prev.narrow) : undefined;
          const previous: ActiveScope | null = prev === null || prev === undefined ? null
            : (prev.kind === 'team' || prevNarrow !== undefined) && strings(prev.values) && strings(prev.labels)
              ? { kind: 'team', values: prev.values, labels: prev.labels, ...(prevNarrow !== undefined ? { narrow: prevNarrow } : {}) }
              : prev?.kind === 'skip' ? { kind: 'skip' } : prev?.kind === 'narrowed' && connectorKey === 'notion' ? { kind: 'unreadable' } : { kind: 'yours' };
          return { kind: 'team', values: v.values, labels: v.labels, ...n, pending: { previous } };
        }
      } catch { /* damaged: falls through to yours */ }
      return { kind: 'yours' };
    },
    /** Save a source's scope under this repo, or per machine when `repo` is absent. A team narrowed to one part is written as kind "narrowed". */
    setConnectorScope(env: EnvName, connectorKey: string, scope: StoredScope, repo?: string | null) {
      store.set('connectorTokens', { ...getTokens(), [scopeKey(env, connectorKey, repo)]: JSON.stringify(onDisk(scope)) });
    },
    /** Remove the scope stored for this repo (or the per-machine one when `repo` is absent). Other repos keep theirs. */
    clearConnectorScope(env: EnvName, connectorKey: string, repo?: string | null) {
      const { [scopeKey(env, connectorKey, repo)]: _gone, ...kept } = getTokens();
      store.set('connectorTokens', kept);
    },
    /** True when `repo` has at least one non-skip per-repo connector scope saved for `env`. */
    hasRepoConnectorScope(env: EnvName, repo: string): boolean {
      const tokens = getTokens();
      const prefix = `${env}:`;
      const suffix = `:scope:repo:${repo}`;
      for (const [key, raw] of Object.entries(tokens)) {
        if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
        const connector = key.slice(prefix.length, key.length - suffix.length);
        if (!connector || connector.includes(':')) continue;
        if (topLevelKind(raw) !== 'skip') return true;
      }
      return false;
    },
    // L4: the one-time team-scope disclosure, remembered per source and scope so it prints before the FIRST team read of each.
    // Forgetting a connector, or narrowing it to yours, forgets that its scopes were told: a wider one later is announced again.
    clearTeamScopeDisclosed(source: string): void {
      const existing = store.get('teamScopeDisclosedFor') ?? [];
      const kept = existing.filter((e) => !e.startsWith(`${source}|`));
      if (kept.length !== existing.length) store.set('teamScopeDisclosedFor', kept);
    },
    getTeamScopeDisclosedFor(): string[] {
      return store.get('teamScopeDisclosedFor') ?? [];
    },
    // Per (source, scope): told about repo A is not told about a wider scope set later.
    isTeamScopeDisclosed(source: string, scopeKey: string): boolean {
      return (store.get('teamScopeDisclosedFor') ?? []).includes(`${source}|${scopeKey}`);
    },
    markTeamScopeDisclosed(source: string, scopeKey: string): void {
      const existing = store.get('teamScopeDisclosedFor') ?? [];
      const entry = `${source}|${scopeKey}`;
      if (!existing.includes(entry)) store.set('teamScopeDisclosedFor', [...existing, entry]);
    },
    setLocalMode(dbPath: string) {
      const envs = getEnvs();
      store.set('environments', { ...envs, local: { ...(envs['local'] ?? {}), mode: 'local-embedded', localDbPath: dbPath } });
    },
    clearLocalMode() {
      const envs = getEnvs();
      const updated: Partial<EnvironmentConfig> = { ...(envs['local'] ?? {}) };
      delete updated.localDbPath;
      updated.mode = 'demo';
      store.set('environments', { ...envs, local: updated });
    },
    clear(env: EnvName) {
      const envs = getEnvs();
      const { [env]: _, ...rest } = envs;
      store.set('environments', rest);
      if (store.get('shareDestination') === env) store.delete('shareDestination');
    },
    // Global to the machine's install, not per-environment - unlike authToken/tenantId,
    // an anonymous local-mode user has no account for either to belong to. Generated once and
    // persisted, never derived from anything identifying (no hostname, no MAC address).
    getInstallId(): string {
      const existing = store.get('installId');
      if (existing) return existing;
      const id = randomUUID();
      store.set('installId', id);
      return id;
    },
    // C1: the coding agent bare `align` launches. Stored as a plain string; the launcher
    // validates it against its closed list, so a stale value from a newer CLI is ignored.
    getAgent(): string | undefined {
      return store.get('agent');
    },
    setAgent(agent: string) {
      store.set('agent', agent);
      // Choosing an agent is the way back on after `align use --undo`.
      store.delete('launchOff');
    },
    // The engine behind Align's own agent. Validated on read, like `agent`, so a value
    // a newer CLI wrote is ignored rather than trusted.
    getAgentEngine(): 'align' | 'claude' | undefined {
      const v = store.get('agentEngine');
      return v === 'align' || v === 'claude' ? v : undefined;
    },
    setAgentEngine(engine: 'align' | 'claude') {
      store.set('agentEngine', engine);
    },
    // How bare `align` is used in one repo, by absolute path. The whole map is read and set as
    // one value because conf treats a dot in a key as a path separator. Validated on read.
    getRunChoice(repo: string): 'keep' | 'own' | undefined {
      const v = (store.get('runChoices') ?? {})[repo];
      return v === 'keep' || v === 'own' ? v : undefined;
    },
    setRunChoice(repo: string, mode: 'keep' | 'own') {
      store.set('runChoices', { ...(store.get('runChoices') ?? {}), [repo]: mode });
    },
    // C4: set by `align use --undo` so bare `align` stops opening an agent (and re-adding the
    // configs just restored) until the user picks one again.
    isLaunchOff(): boolean {
      return store.get('launchOff') === true;
    },
    setLaunchOff(off: boolean) {
      if (off) store.set('launchOff', true);
      else store.delete('launchOff');
    },
    /** The saved detector choice, or undefined when none is saved (the default then applies). */
    getDetector(): string | undefined {
      return store.get('detector') as string | undefined;
    },
    setDetector(detector: string) {
      store.set('detector', detector);
    },
    clearAgent() {
      store.delete('agent');
    },
    // L6: `align sync --off` / `--on`. Read at launch; the background refresh never starts while it is set.
    isBackgroundSyncOff(): boolean {
      return store.get('backgroundSyncOff') === true;
    },
    setBackgroundSyncOff(off: boolean) {
      if (off) store.set('backgroundSyncOff', true);
      else store.delete('backgroundSyncOff');
    },
    // `align sync --auto-classify on|off`, or the question at the end of setup. undefined: never answered (off).
    getAutoClassify(): boolean | undefined {
      const v = store.get('autoClassify');
      return typeof v === 'boolean' ? v : undefined;
    },
    setAutoClassify(on: boolean) {
      store.set('autoClassify', on);
    },
    // `align config backlog-offer on|off`: the one line `align capture` prints offering tickets. On unless a person said off.
    getBacklogOffer(): boolean {
      return store.get('backlogOffer') !== false;
    },
    setBacklogOffer(on: boolean) {
      store.set('backlogOffer', on);
    },
    // `align config adr-patterns`: extra places `align connect docs` reads ADRs from, as git glob pathspecs.
    getAdrPatterns(): string[] {
      const v = store.get('adrPatterns');
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
    },
    setAdrPatterns(patterns: readonly string[]) {
      if (patterns.length === 0) store.delete('adrPatterns');
      else store.set('adrPatterns', [...patterns]);
    },
    // L6: the one-time disclosure line before the first background refresh. Its presence is the "shown" flag.
    backgroundSyncNoticeShown(): boolean {
      return typeof store.get('backgroundSyncNoticeShownAt') === 'string';
    },
    markBackgroundSyncNoticeShown(at: string) {
      store.set('backgroundSyncNoticeShownAt', at);
    },
    // L6: when the "reconnect this source" line last printed, so it is not repeated on every launch.
    getReauthLineShownAt(): string | undefined {
      return store.get('reauthLineShownAt');
    },
    markReauthLineShown(at: string) {
      store.set('reauthLineShownAt', at);
    },
    // C4: every other-product config file align wrote (safe-config-write.ts), so
    // `align use --undo` can put each one back. Keyed by absolute path; the whole map is
    // read and set as one value because conf treats a dot in a key as a path separator.
    getWrittenConfigs(): Record<string, WrittenConfig> {
      return store.get('writtenConfigs') ?? {};
    },
    // `entry` is what ONE write added; mergeWrittenConfig folds it into what is already here
    // (the first write's `created` and backup stay, owned entries accumulate).
    recordWrittenConfig(file: string, entry: WrittenConfig) {
      const all = store.get('writtenConfigs') ?? {};
      store.set('writtenConfigs', { ...all, [file]: mergeWrittenConfig(all[file], entry) });
    },
    /** Forget only the files whose undo finished; a skipped file keeps its record. */
    dropWrittenConfigs(files: string[]) {
      const all = { ...(store.get('writtenConfigs') ?? {}) };
      for (const f of files) delete all[f];
      if (Object.keys(all).length === 0) store.delete('writtenConfigs');
      else store.set('writtenConfigs', all);
    },
    // Refused writes (a symlinked agent config): remembered so the one-line notice is printed
    // once, not on every launch.
    wasWriteRefused(file: string): boolean {
      return (store.get('refusedWrites') ?? []).includes(file);
    },
    unmarkWriteRefused(file: string) {
      const all = store.get('refusedWrites') ?? [];
      store.set('refusedWrites', all.filter((f) => f !== file));
    },
    clearRefusedWrites() {
      store.delete('refusedWrites');
    },
    markWriteRefused(file: string) {
      const all = store.get('refusedWrites') ?? [];
      if (!all.includes(file)) store.set('refusedWrites', [...all, file]);
    },
    getTelemetryConsent(): TelemetryConsent | undefined {
      return store.get('telemetryConsent');
    },
    // Any explicit choice clears a sticky env opt-out: `align telemetry on` must really turn it back on.
    setTelemetryConsent(value: TelemetryConsent) {
      store.set('telemetryConsent', value);
      store.delete('telemetryOffReason');
      store.delete('telemetryOffVia');
      store.delete('telemetryOffAt');
    },
    // A DO_NOT_TRACK / ALIGN_TELEMETRY opt-out, made sticky: stored as 'off' so processes that do
    // not inherit the variable (an MCP server with a trimmed env, the background sync child) honour it.
    setTelemetryOffByEnv(via: string, now: Date = new Date()) {
      store.set('telemetryConsent', 'off');
      store.set('telemetryOffReason', 'env');
      store.set('telemetryOffVia', via);
      store.set('telemetryOffAt', now.toISOString());
    },
    getTelemetryOffByEnv(): { via: string; at: string } | undefined {
      const via = store.get('telemetryOffVia');
      const at = store.get('telemetryOffAt');
      return store.get('telemetryOffReason') === 'env' && via && at ? { via, at } : undefined;
    },
    // C6: when the one-time telemetry notice printed (telemetry-consent.ts). Its presence is the
    // disclosure local-mode sends wait on; the timestamp says when, for `align telemetry status`.
    getTelemetryNoticeShownAt(): string | undefined {
      return store.get('telemetryNoticeShownAt');
    },
    markTelemetryNoticeShown(): void {
      const now = new Date().toISOString();
      if (!store.get('telemetryNoticeShownAt')) store.set('telemetryNoticeShownAt', now);
      if (!store.get('agentUseNoticeShownAt')) store.set('agentUseNoticeShownAt', now);
    },
    getAgentUseNoticeShownAt(): string | undefined {
      return store.get('agentUseNoticeShownAt');
    },
    // The optional work-email prompt at the share moment (lib/lead-prompt.ts). NOT telemetry, so its
    // state is its own keys. Only timestamps and an outcome word live here, never the address.
    getLeadState(): LeadState {
      return {
        shownAt: store.get('leadPromptShownAt'),
        version: store.get('leadPromptVersion'),
        outcome: store.get('leadPromptOutcome'),
        submittedAt: store.get('leadEmailSubmittedAt'),
      };
    },
    markLeadPromptShown(version: string, now: Date = new Date()): void {
      store.set('leadPromptShownAt', now.toISOString());
      store.set('leadPromptVersion', version);
      store.set('leadPromptOutcome', 'skipped');
    },
    setLeadOutcome(outcome: LeadPromptOutcome, now: Date = new Date()): void {
      store.set('leadPromptOutcome', outcome);
      if (outcome === 'submitted') store.set('leadEmailSubmittedAt', now.toISOString());
    },
    // The GitHub star ask: local only, a count, the first time it was asked and how it ended. See star-use.ts / star-prompt.ts.
    getStarState(): StarState {
      return { uses: store.get('starUses'), shownAt: store.get('starPromptShownAt'), outcome: store.get('starPromptOutcome') };
    },
    setStarUses(uses: number): void {
      store.set('starUses', uses);
    },
    markStarAsked(outcome: StarOutcome, now: Date = new Date()): void {
      if (store.get('starPromptShownAt') === undefined) store.set('starPromptShownAt', now.toISOString());
      store.set('starPromptOutcome', outcome);
    },
    clearLeadPromptShown(): void {
      store.delete('leadPromptShownAt');
      store.delete('leadPromptVersion');
      store.delete('leadPromptOutcome');
    },
    // The key `align setup`'s guided free-tier path collected, persisted the same
    // way a local connector's read-only token already is (saveConnectorFields above) - one
    // paste, reused on every later invocation. savedLlmConfig hands it to local-llm as data;
    // it is never written into process.env.
    getProviderKey(provider: GuidedProviderKey): string | null {
      return store.get('providerKeys')?.[provider] ?? null;
    },
    setProviderKey(provider: GuidedProviderKey, key: string) {
      const existing = store.get('providerKeys') ?? {};
      store.set('providerKeys', { ...existing, [provider]: key });
    },
    // Copilot review, PR #322: `align setup --reset` needs a real way to stop a
    // previously-stored key from coming back - local-llm reads whatever is stored on every
    // call, so clearing is the only way to stop a saved key being used.
    clearProviderKey(provider: GuidedProviderKey) {
      const existing = store.get('providerKeys') ?? {};
      const { [provider]: _removed, ...rest } = existing;
      store.set('providerKeys', rest);
    },
    // `align ai`: which provider (and optionally model) `align ask` tries first. An exported
    // ALIGN_LLM_PROVIDER wins (preferredProvider in local-llm.ts).
    getLlmPreference(): LlmPreference {
      return store.get('llm') ?? {};
    },
    setLlmPreference(pref: LlmPreference) {
      store.set('llm', pref);
    },
    clearLlmPreference() {
      store.delete('llm');
    },
    // The first-ask key offer's "Not now", remembered so `align ask` does not ask every run.
    // `align setup --reset` clears it; `align ai` is the way back in without a reset.
    isAskKeyOfferDismissed(): boolean {
      return store.get('askKeyOfferDismissed') === true;
    },
    setAskKeyOfferDismissed(dismissed: boolean) {
      if (dismissed) store.set('askKeyOfferDismissed', true);
      else store.delete('askKeyOfferDismissed');
    },
    // Which one-shot funnel stages this install has already emitted. Per-install
    // like installId (a funnel counts an install once); the emitter consults it so the
    // guard has exactly one enforcement point rather than one per call site.
    wasFunnelStageRecorded(stage: string): boolean {
      return (store.get('funnelStagesRecorded') ?? []).includes(stage);
    },
    // C6: check and mark in one call, re-reading the store, so the install beacon is marked
    // before it is sent. Narrows the double-send window between two first runs; it is not a
    // lock (see recordInstallBeacon).
    claimFunnelStage(stage: string): boolean {
      const existing = store.get('funnelStagesRecorded') ?? [];
      if (existing.includes(stage)) return false;
      store.set('funnelStagesRecorded', [...existing, stage]);
      return true;
    },
    // The undo of claimFunnelStage, for a claimed send that was not delivered: removes the stage
    // only if it is there, re-reading the store, so the next run can claim it again.
    releaseFunnelStage(stage: string): boolean {
      const existing = store.get('funnelStagesRecorded') ?? [];
      if (!existing.includes(stage)) return false;
      store.set('funnelStagesRecorded', existing.filter((s) => s !== stage));
      return true;
    },
    // The once-a-UTC-day claim behind `agent_active`. A hook is a new process per edit, so the claim is
    // an exclusive-create marker file (`wx`: EEXIST means another process already holds the day), not a
    // read-then-write on the config file, which lets parallel edits all pass the check and whose
    // whole-file rewrite can clobber other keys. A claim also deletes markers of earlier days. Any
    // other filesystem error returns false: nothing is sent, the direction that undercounts.
    claimAgentActiveDay(day: string): boolean {
      try {
        const dir = alignConfigDir();
        ensurePrivateDir(dir);
        const mine = `agent-active-${day}`;
        fs.closeSync(fs.openSync(path.join(dir, mine), 'wx', 0o600));
        for (const f of fs.readdirSync(dir)) {
          if (f.startsWith('agent-active-') && f !== mine) {
            try { fs.unlinkSync(path.join(dir, f)); } catch { /* another process got there first */ }
          }
        }
        return true;
      } catch {
        return false;
      }
    },
    // The undo of a claim whose send was not delivered, so the next call the same day retries.
    releaseAgentActiveDay(day: string): void {
      try { fs.unlinkSync(path.join(alignConfigDir(), `agent-active-${day}`)); } catch { /* already gone */ }
    },
    // epoch ms each `agent_use` key (via:tool) last went out. The once-per-window guard in
    // agent-use-telemetry.ts reads it, so a hook that runs on every edit sends a few events an hour.
    getAgentUseSentAt(key: string): number | undefined {
      return (store.get('agentUseSentAt') ?? {})[key];
    },
    setAgentUseSentAt(key: string, at: number): void {
      store.set('agentUseSentAt', { ...(store.get('agentUseSentAt') ?? {}), [key]: at });
    },
    markFunnelStageRecorded(stage: string): void {
      const existing = store.get('funnelStagesRecorded') ?? [];
      if (!existing.includes(stage)) store.set('funnelStagesRecorded', [...existing, stage]);
    },
  };
}

/** A team scope with a narrowing is written as kind "narrowed" (its pending previous too): an older CLI reads that kind as yours. */
function onDisk(scope: StoredScope | ActiveScope): Record<string, unknown> {
  if (scope.kind !== 'team') return scope;
  const pending = 'pending' in scope && scope.pending ? { pending: { previous: scope.pending.previous === null ? null : onDisk(scope.pending.previous) } } : {};
  return { ...scope, ...pending, kind: scope.narrow ? 'narrowed' : 'team' };
}

/** The top-level `kind` of a stored scope, or undefined when it is not JSON (a nested `previous.kind` is not it). */
function topLevelKind(raw: string): unknown {
  try { return (JSON.parse(raw) as { kind?: unknown } | null)?.kind; } catch { return undefined; }
}

/** A stored narrowing, or undefined when any part of it does not parse. */
function narrowingOf(raw: unknown): Narrowing | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const n = raw as Record<string, unknown>;
  const text = (x: unknown): x is string => typeof x === 'string' && x.trim() !== '';
  const list = (x: unknown): x is string[] => Array.isArray(x) && x.length > 0 && x.every(text);
  if (n['by'] === 'board' && typeof n['id'] === 'string' && /^\d{1,12}$/.test(n['id']) && text(n['name']) && text(n['jql'])) return { by: 'board', id: n['id'], name: n['name'], jql: n['jql'] };
  if (n['by'] === 'jql' && text(n['jql'])) return { by: 'jql', jql: n['jql'] };
  if (n['by'] === 'projects' && list(n['ids']) && list(n['names']) && n['ids'].length === n['names'].length) return { by: 'projects', ids: n['ids'], names: n['names'] };
  if ((n['by'] === 'pages' || n['by'] === 'ancestors') && list(n['ids']) && list(n['names']) && n['ids'].length === n['names'].length) {
    // Ids are checked with the patterns that admitted them, and a bad one is dropped with its name, never echoed.
    const ok = n['by'] === 'pages' ? NOTION_ID : CONFLUENCE_PAGE_ID;
    const ids = n['ids'] as string[];
    const names = n['names'] as string[];
    const keep = ids.map((_, i) => i).filter((i) => ok.test(ids[i]!));
    if (keep.length === 0) return undefined;
    return { by: n['by'], ids: keep.map((i) => ids[i]!), names: keep.map((i) => names[i]!) };
  }
  return undefined;
}
