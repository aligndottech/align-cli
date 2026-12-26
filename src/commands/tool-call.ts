import { spawn } from 'node:child_process';
import os from 'node:os';
import { createConfigStore, type EnvironmentConfig, type EnvName } from '../lib/config.js';
import { readHookText } from '../lib/hook-payload.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { isAlignSetUp } from '../lib/setup-state.js';
import { fetchApart } from '../lib/tool-calls/ask-apart.js';
import { ASK_MS } from '../lib/tool-calls/check.js';
import { lateSignIn, sendLate, type Wanted } from '../lib/tool-calls/late-records.js';
import { runToolCallCheck } from '../lib/tool-calls/run.js';
import { upChildCommand } from './up.js';

interface Agreed { host?: string; company?: string }

/**
 * Does ALIGN_ENV, the default for one shell or project, name another Align than the hook's? Then nothing is sent. A project can set it
 * too, so it only ever holds a call back. A changed saved default holds back nothing but local mode: the yes was to one company, by name.
 */
export function worksElsewhere(config: ReturnType<typeof createConfigStore>, hookEnv: EnvName, { host, company }: Agreed): boolean {
  const here = process.env['ALIGN_ENV'];
  if (!here || here === hookEnv) return false;
  try {
    const e = config.getEnvironment(here as EnvName);
    return !company || e.tenantId !== company || new URL(e.gatewayUrl).host !== host;
  } catch {
    return true;
  }
}

function destination(env: EnvName | undefined, agreed: Agreed): { wanted: Wanted; name: EnvName; env: EnvironmentConfig; alignOrigins: string[]; elsewhere: boolean } | null {
  const config = createConfigStore();
  // Somebody who works in local mode sends nothing, whatever an older sign-in and the hook would allow.
  if (config.getDefaultEnv() === 'local') return null;
  const name = resolveEnv(env, { preferLocalEmbedded: true, config });
  const alignOrigins = (['prod', 'preview', name, ...config.listTeamDestinationNames()] as EnvName[]).flatMap((n) => {
    try {
      return [new URL(config.getEnvironment(n).gatewayUrl).origin];
    } catch {
      return [];
    }
  });
  return { wanted: notesWanted(config), name, env: config.getEnvironment(name), alignOrigins, elsewhere: worksElsewhere(config, name, agreed) };
}

type ConfigStore = ReturnType<typeof createConfigStore>;

/** Where the notes of each saved sign-in are. */
export const savedLateSignIns = (config: ConfigStore): Array<string | null> => config.savedSignIns().map(lateSignIn);

/** Made before Align is asked, because it compares with what was saved then. A config that cannot be read keeps nothing. */
export function notesWanted(config: ConfigStore): Wanted {
  const removed = config.getToolCallNotesRemoved();
  return (signIn) => {
    try {
      return config.getToolCallNotesRemoved() === removed && savedLateSignIns(config).includes(signIn);
    } catch {
      return false;
    }
  };
}

/** A project's environment can reach a hook. Whose sign-in is used is not up to the project, so only the saved one counts. */
export function onlySavedSignIn(): void {
  delete process.env['ALIGN_TOKEN'];
  delete process.env['ALIGN_TENANT_ID'];
}

/**
 * The hook an agent runs before an MCP tool call. It exits 0 whatever happens: some agents read a failed hook as a refusal, and
 * Align being broken must never stop the work.
 */
export async function runToolCallHook(app: string, env: EnvName | undefined, agreed: Agreed): Promise<void> {
  onlySavedSignIn();
  try {
    let asked: EnvName | undefined;
    let wanted: Wanted = () => false;
    const result = await runToolCallCheck(app, await readHookText(), {
      machine: { home: os.homedir(), env: process.env },
      agreed,
      wanted: (signIn) => wanted(signIn),
      fetch: fetchApart(ASK_MS),
      destination: () => {
        // Never set up on this machine, for example a hook a company pushed. Say so, and create nothing.
        if (!isAlignSetUp(process.cwd())) return { env: { gatewayUrl: '', authToken: null, tenantId: null, mode: 'auth' }, alignOrigins: [] };
        const to = destination(env, agreed);
        asked = to?.name;
        if (to) wanted = to.wanted;
        return to;
      },
    });
    if (result.output !== null) await new Promise<void>((done) => process.stdout.write(`${result.output}\n`, () => done()));
    if (result.sendLate && asked) startSendingMissed(asked);
  } catch {
    // The call goes ahead. Nothing is printed, because an error's text can quote the payload.
  }
  process.exit(0);
}

/** In a process of its own, so the agent never waits for it. */
function startSendingMissed(env: EnvName): void {
  const { command, args } = upChildCommand(['check', '--tool-calls-missed', '--env', env]);
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

export async function sendMissedToolCalls(env: EnvName | undefined): Promise<void> {
  onlySavedSignIn();
  try {
    const found = destination(env, {});
    const to = found?.env;
    const signIn = to && lateSignIn(to);
    if (to && signIn && to.mode === 'auth' && to.authToken) await sendLate(signIn, { gatewayUrl: to.gatewayUrl, token: to.authToken }, { wanted: found.wanted });
  } catch {
    // Kept for the next time.
  }
  process.exit(0);
}
