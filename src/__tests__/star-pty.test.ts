import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canPty, childEnv, productPaths, ROOT } from './helpers/share-harness.js';

/**
 * The star ask on a real pseudo-terminal, through the real binary (tsx on src/index.ts) in a scratch HOME. POSIX only, like
 * share-lead-pty.test.ts. A fake `gh` on PATH records what it was asked and answers the account lookup, so no real star is
 * ever sent and the browser path (which would open a real one) is left to the unit suite.
 */
vi.setConfig({ testTimeout: 90_000 });
interface Rig { dir: string; configFile: string; ghLog: string; env: Record<string, string | undefined>; close: () => void }
let rig: Rig;

function makeRig(uses: number | undefined): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-star-pty-'));
  const env = childEnv(dir);
  for (const k of Object.keys(env)) if (/^(CI|GITHUB_.*|RUNNER_.*|BUILD_ID|BUILD_NUMBER|RUN_ID|CONTINUOUS_INTEGRATION|ALIGN_TOKEN|ALIGN_GATEWAY_URL|ALIGN_ENV|ALIGN_TENANT_ID|ALIGN_WRAPPED|ALIGN_NO_STAR_PROMPT|ALIGN_NO_LEAD_PROMPT)$/.test(k)) delete env[k];
  const found = productPaths(env);
  fs.mkdirSync(found.configDir, { recursive: true });
  const configFile = path.join(found.configDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ environments: { local: { mode: 'local-embedded', localDbPath: path.join(found.configDir, 'local.db') } }, defaultEnv: 'prod', ...(uses === undefined ? {} : { starUses: uses }) }));
  const bin = path.join(dir, 'fakebin');
  fs.mkdirSync(bin);
  const ghLog = path.join(dir, 'gh-calls.log');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$* | prompt=$GH_PROMPT_DISABLED" >> "${ghLog}"\ncase "$*" in *"user --jq"*) echo pat-the-tester;; esac\nexit 0\n`, { mode: 0o755 });
  env['PATH'] = `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`;
  return { dir, configFile, ghLog, env, close: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function pty(cmd: string[], steps: Array<[string, string] | [string, string, number]>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn('python3', [path.join(__dirname, 'helpers/pty-run.py'), JSON.stringify(cmd), JSON.stringify(steps)], { env: rig.env });
    let out = ''; p.stdout.on('data', (b) => (out += b));
    p.on('close', () => resolve(JSON.parse(out.trim().split('\n').pop()!)));
  });
}
const tsx = path.join(ROOT, 'node_modules/.bin/tsx');
const status = (steps: Array<[string, string] | [string, string, number]>) => pty([tsx, path.join(ROOT, 'src/index.ts'), 'status'], steps);
const config = (): Record<string, unknown> => JSON.parse(fs.readFileSync(rig.configFile, 'utf8')) as Record<string, unknown>;
const ghCalls = (): string[] => (fs.existsSync(rig.ghLog) ? fs.readFileSync(rig.ghLog, 'utf8').trim().split('\n') : []);
const ASK = 'Star aligndottech/align-cli on GitHub? [y/N]';

afterEach(() => rig.close());

describe.skipIf(!canPty)('a person on a real terminal, five uses in', () => {
  beforeEach(() => { rig = makeRig(5); });

  it('is asked at the end of align status, says yes, and gh stars it as the signed-in account', async () => {
    const r = await status([[ASK, 'y\r', 700]]);
    expect(r.out).toContain('Your agent has used Align at least 5 times.');
    expect(r.out).toContain('Starred as pat-the-tester. Thank you.');
    expect(r.code).toBe(0);
    expect(ghCalls()).toEqual([`api --method PUT user/starred/aligndottech/align-cli | prompt=1`, 'api user --jq .login | prompt=1']);
    expect(config()['starPromptOutcome']).toBe('starred');
    expect(Date.parse(String(config()['starPromptShownAt']))).not.toBeNaN();
  });
  it('says no: nothing is run, the answer is stored, and the next status does not ask', async () => {
    const r = await status([[ASK, 'n\r', 700]]);
    expect(r.out).toContain(ASK);
    expect(ghCalls()).toEqual([]);
    expect(config()['starPromptOutcome']).toBe('declined');
    const again = await status([]);
    expect(again.out).not.toContain(ASK);
    expect(again.code).toBe(0);
  });
  it('STATED LIMIT: a process on its own pseudo-terminal sees the question like a person, and when nobody answers it gives up after 30 seconds, stores nothing and exits 0', async () => {
    const r = await status([]);
    expect(r.out).toContain(ASK);
    expect(r.code).toBe(0);
    expect(config()['starPromptShownAt']).toBeUndefined();
    expect(ghCalls()).toEqual([]);
  });
});

describe.skipIf(!canPty)('a person four uses in', () => {
  beforeEach(() => { rig = makeRig(4); });
  it('is not asked, and nothing is stored about it', async () => {
    const r = await status([]);
    expect(r.out).not.toContain('Star aligndottech');
    expect(config()['starPromptShownAt']).toBeUndefined();
  });
});

describe.skipIf(!canPty)('ttyConfirm with a time limit, on a real terminal', () => {
  beforeEach(() => { rig = makeRig(undefined); });
  const child = (ms: string): string[] => [tsx, path.join(__dirname, 'helpers/tty-confirm-child.ts'), ms];
  it('nobody answers: null, not a no', async () => {
    const r = await pty(child('500'), []);
    expect(r.out).toContain('RESULT:null');
  });
  it('positive control: the same question answered yes in time is true, so the null above is the limit and not a missing terminal', async () => {
    const r = await pty(child('20000'), [['[y/N]', 'y\r']]);
    expect(r.out).toContain('RESULT:true');
  });
  it('no limit given: waits for the answer, and a no is false', async () => {
    const r = await pty(child('0'), [['[y/N]', 'n\r']]);
    expect(r.out).toContain('RESULT:false');
  });
});
