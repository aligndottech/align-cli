import { spawn } from 'node:child_process';
import path from 'node:path';

/*
 * The hook's one request, made by a short-lived process of its own.
 *
 * A name lookup cannot be cancelled: Node runs it on a thread of its own, and a process waits for that thread before it ends. With
 * a resolver that never answers, the hook printed its answer on time and then held the agent's call for ten seconds or more. So
 * the process the agent waits for looks nothing up. This one does, and is killed as soon as it has said what it heard.
 */

/** Longer than Node or Bun takes to start on a busy machine. The request has its own limit inside the other process. */
const START_MS = 500;

/** Plain script, so it loads nothing of align's. The request arrives on stdin: a sign-in never goes on a command line. */
const ASKER = `
let text = '';
process.stdin.setEncoding('utf8').on('data', (d) => { text += d; }).on('end', async () => {
  const say = (heard) => process.stdout.write(JSON.stringify(heard) + '\\n', () => process.kill(process.pid, 'SIGKILL'));
  try {
    const q = JSON.parse(text);
    const res = await fetch(q.url, { ...q.init, redirect: 'error', signal: AbortSignal.timeout(q.waitMs) });
    say({ status: res.status, text: res.status === 200 ? await res.text() : '' });
  } catch {
    say(null);
  }
});
`;

type Heard = { status: number; text: string } | null;

type Init = NonNullable<Parameters<typeof fetch>[1]>;

function askApart(url: string, init: Init, waitMs: number): Promise<Heard> {
  return new Promise((done) => {
    // The compiled binary is Bun, which runs a script only when told to be Bun. It starts in align's own folder, not the project's.
    const child = spawn(process.execPath, ['-e', ASKER], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, BUN_BE_BUN: '1' },
      ...(process.versions['bun'] ? { cwd: path.dirname(process.execPath) } : {}),
    });
    let text = '';
    const finish = (heard: Heard): void => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.unref();
      done(heard);
    };
    const timer = setTimeout(() => finish(null), waitMs + START_MS);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    // A machine out of file handles gives a child without these, and 'error' follows.
    child.stdin?.on('error', () => {});
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      text += d;
      if (!text.endsWith('\n')) return;
      try {
        finish(JSON.parse(text) as Heard);
      } catch {
        finish(null);
      }
    });
    child.stdin?.end(JSON.stringify({ url, init: { method: init.method, headers: init.headers, body: init.body }, waitMs }));
  });
}

/** `fetch`, as far as `post` uses it: the status, and the body of a 200. */
export const fetchApart = (waitMs: number): typeof fetch =>
  (async (url: string | URL | Request, init: Init = {}) => {
    const heard = await askApart(String(url), init, waitMs);
    if (!heard) throw new Error('no answer');
    return { status: heard.status, json: async () => JSON.parse(heard.text) as unknown } as Response;
  }) as typeof fetch;
