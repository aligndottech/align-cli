import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sameAddress } from '../destination-trust.js';
import { alignConfigDir, ensurePrivateDir } from '../private-files.js';
import { type Destination, post, worthSendingAgain } from './check.js';
import type { LateRecordRequest, LiveCheckRequest } from './wire.js';

/*
 * Calls that went ahead while Align gave no answer, kept so the team can see the gap later. A record says that Align did not stop
 * a call, and to which tool. It does not say that the tool ran: the person can still refuse the call in the agent. It never holds
 * the arguments, the sign-in or a full address, and it is readable by this user only.
 *
 * One file per note, dated by the call. Hooks, senders and a sign-out all work in this folder at once, with no lock:
 * - a sender takes a note by renaming it, and a rename has one winner. Nothing is ever added to a file somebody else can take.
 * - a note goes back by the same rename, which does nothing when the note is gone. Nothing taken away comes back.
 * - every process removes only the note it holds itself.
 */

/**
 * May this sign-in have notes on the disk: it is still saved, and nobody took the notes away since this process started.
 *
 * Whoever takes notes away first changes what this answers and then deletes. Whoever writes or renames one asks this afterwards.
 * Whichever order they run in, one of the two sees the other's work.
 */
export type Wanted = (signIn: string) => boolean;

/** About 64 KB. After that the gap is long enough to be known by other ways. */
const MAX_NOTES = 250;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Far longer than one request, which is all that a sender does with a note it has taken. */
const ABANDONED_MS = 60_000;
const SEND_MS = 5_000;

export const lateDir = (): string => path.join(alignConfigDir(), 'tool-calls');

/**
 * Where the notes of one destination, company and sign-in start, so a record is only ever sent as the person who made the call. The
 * name holds a short hash, never the sign-in. After another sign-in the old records are lost rather than sent as somebody else's.
 * null: the company or the sign-in is not known, so nothing is kept.
 */
export function lateSignIn(where: { gatewayUrl: string; tenantId: string | null; authToken: string | null }): string | null {
  if (!where.tenantId || !where.authToken) return null;
  const key = createHash('sha256').update(JSON.stringify([sameAddress(where.gatewayUrl), where.tenantId, where.authToken])).digest('hex').slice(0, 16);
  return path.join(lateDir(), key);
}

/** `<sign-in>-<time of the call>-<random>.json`, and `.sending-<random>` behind it while a sender has it. */
const NOTE = /^([0-9a-f]{16})-\d+-[0-9a-f]+\.json(\.sending-[0-9a-f]+)?$/;

/** The notes in the folder, oldest call first. */
function notesIn(dir: string): Array<{ full: string; signIn: string; taken: boolean }> {
  try {
    return readdirSync(dir).sort().flatMap((name) => {
      const m = NOTE.exec(name);
      return m ? [{ full: path.join(dir, name), signIn: path.join(dir, m[1]!), taken: m[2] !== undefined }] : [];
    });
  } catch {
    return [];
  }
}

function drop(full: string): void {
  try {
    unlinkSync(full);
  } catch {
    // Gone already.
  }
}

/** Best effort: a record that cannot be kept must not touch the call. The fields are named one by one, so nothing else can slip in. */
export function keepLate(signIn: string, r: LiveCheckRequest, at: Date, wanted: Wanted): void {
  const record: LateRecordRequest = {
    app: r.app, session_id: r.session_id ?? null, tool_use_id: r.tool_use_id, tool_name: r.tool_name,
    ...(r.server ? { server: r.server } : {}), late: { called_at: at.toISOString() },
  };
  const dir = path.dirname(signIn);
  try {
    dropOld(dir, at.getTime());
    if (!ensurePrivateDir(dir) || notesIn(dir).filter((n) => n.signIn === signIn).length >= MAX_NOTES) return;
    const full = `${signIn}-${at.getTime()}-${randomBytes(6).toString('hex')}.json`;
    try {
      writeFileSync(full, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      utimesSync(full, at, at);
    } finally {
      if (!wanted(signIn)) drop(full);
    }
  } catch {
    // A full or read-only disk loses the record, not the work.
  }
}

/** Notes nobody holds: new ones, and those a sender took and never finished, which nothing else would ever send. */
const waiting = (signIn: string, now: number): string[] =>
  notesIn(path.dirname(signIn)).filter((n) => {
    if (n.signIn !== signIn) return false;
    // A rename changes ctime, and leaves the date of the call alone.
    return !n.taken || now - (statSync(n.full, { throwIfNoEntry: false })?.ctimeMs ?? now) > ABANDONED_MS;
  }).map((n) => n.full);

export const hasLate = (signIn: string, now: number = Date.now()): boolean => waiting(signIn, now).length > 0;

/** Take away every note past its age, of this sign-in or any other. */
export function dropOld(dir: string, now: number): void {
  for (const { full } of notesIn(dir)) if (now - (statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? now) > MAX_AGE_MS) drop(full);
}

/** After a sign-out has been saved: a note is only ever sent under its own sign-in, so those of no saved sign-in are taken away. */
export function dropUnsendable(saved: ReadonlyArray<string | null>): void {
  const keep = new Set(saved.flatMap((signIn) => (signIn ? [path.basename(signIn)] : [])));
  for (const n of notesIn(lateDir())) if (!keep.has(path.basename(n.signIn))) drop(n.full);
}

export function dropAll(): void {
  try {
    rmSync(lateDir(), { recursive: true, force: true });
  } catch {
    // Left, and dropped by age.
  }
}

/** Rename a note. False when it is gone or somebody else has it, or when the sign-in is gone, and then the note goes too. */
function move(from: string, to: string, signIn: string, wanted: Wanted): boolean {
  try {
    renameSync(from, to);
  } catch {
    return false;
  }
  if (wanted(signIn)) return true;
  drop(to);
  return false;
}

const read = (full: string): LateRecordRequest | null => {
  try {
    return JSON.parse(readFileSync(full, 'utf8')) as LateRecordRequest;
  } catch {
    return null;
  }
};

/**
 * Send what was kept, one note at a time. A note is put back when Align still does not answer, and dropped when Align says it is not
 * wanted. A sign-out stops this at the next note. One request already on its way still arrives.
 */
export async function sendLate(signIn: string, to: Destination, opts: { wanted: Wanted; fetch?: typeof fetch; now?: number }): Promise<number> {
  const now = opts.now ?? Date.now();
  let sent = 0;
  dropOld(path.dirname(signIn), now);
  for (const from of waiting(signIn, now)) {
    const name = from.replace(/\.sending-[0-9a-f]+$/, '');
    const mine = `${name}.sending-${randomBytes(6).toString('hex')}`;
    if (!move(from, mine, signIn, opts.wanted)) continue;
    const record = read(mine);
    const res = record ? await post(to, record, SEND_MS, opts.fetch) : { status: 400 };
    // A sign-in that fails today can work tomorrow, so that keeps the record too.
    if (res === null || res.status === 401 || res.status === 403 || worthSendingAgain(res.status)) {
      move(mine, name, signIn, opts.wanted);
      break;
    }
    if (res.status === 200) sent += 1;
    drop(mine);
  }
  return sent;
}
