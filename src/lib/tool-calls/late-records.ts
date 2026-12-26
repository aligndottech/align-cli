import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { alignConfigDir, ensurePrivateDir, tightenFile } from '../private-files.js';
import { type Destination, post, worthSendingAgain } from './check.js';
import type { LateRecordRequest, LiveCheckRequest } from './wire.js';

/*
 * Calls that went ahead while Align gave no answer, kept so the team can see the gap later. A record says that Align did not stop
 * a call, and to which tool. It does not say that the tool ran: the person can still refuse the call in the agent. It never holds
 * the arguments, the sign-in or a full address, and it is readable by this user only.
 */

/**
 * May notes of this file be on the disk: its sign-in is still saved, and nobody took the notes away since this process started.
 *
 * Several processes write here while a person signs out. So whoever takes notes away first changes what this answers and then
 * deletes, and whoever writes one asks this after writing. Whichever order they run in, one of the two sees the other's work.
 */
export type Wanted = (file: string) => boolean;

const MAX_BYTES = 64 * 1024;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ABANDONED_MS = 60_000;
const SEND_MS = 5_000;

export const lateDir = (): string => path.join(alignConfigDir(), 'tool-calls');

/**
 * One file per destination, company and sign-in, so a record is only ever sent as the person who made the call. The name holds a
 * short hash, never the sign-in. Signing in again starts a new file: the old records are lost rather than sent as somebody else's.
 * null: the company or the sign-in is not known, so nothing is kept.
 */
export function lateFile(where: { gatewayUrl: string; tenantId: string | null; authToken: string | null }): string | null {
  if (!where.tenantId || !where.authToken) return null;
  const key = createHash('sha256').update(JSON.stringify([where.gatewayUrl, where.tenantId, where.authToken])).digest('hex').slice(0, 16);
  return path.join(lateDir(), `${key}.jsonl`);
}

const sizeOf = (file: string): number => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** Every file of one sign-in: its notes, and those a sender has taken. */
function dropSignIn(file: string): void {
  for (const name of noteFiles(path.dirname(file)).filter((n) => n.startsWith(path.basename(file)))) {
    try {
      unlinkSync(path.join(path.dirname(file), name));
    } catch {
      // Gone already.
    }
  }
}

/** The only place a note is written. Asked after the write, never before: see `Wanted`. */
function put(file: string, records: readonly LateRecordRequest[], wanted: Wanted): void {
  appendFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
  if (!wanted(file)) dropSignIn(file);
}

/** Best effort: a record that cannot be kept must not touch the call. The fields are named one by one, so nothing else can slip in. */
export function keepLate(file: string, r: LiveCheckRequest, at: Date, wanted: Wanted): void {
  const record: LateRecordRequest = {
    app: r.app, session_id: r.session_id ?? null, tool_use_id: r.tool_use_id, tool_name: r.tool_name,
    ...(r.server ? { server: r.server } : {}), late: { called_at: at.toISOString() },
  };
  try {
    dropOld(path.dirname(file), at.getTime(), wanted);
    if (!ensurePrivateDir(path.dirname(file)) || sizeOf(file) > MAX_BYTES) return;
    put(file, [record], wanted);
    tightenFile(file);
  } catch {
    // A full or read-only disk loses the record, not the work.
  }
}

/** Notes a sender took and never finished. A sender still at work is not one: it has touched its file within the minute. */
function leftBehind(file: string, now: number): string[] {
  const dir = path.dirname(file);
  try {
    return readdirSync(dir).filter((name) => name.startsWith(`${path.basename(file)}.sending-`)).map((name) => path.join(dir, name))
      .filter((full) => now - (statSync(full, { throwIfNoEntry: false })?.ctimeMs ?? now) > ABANDONED_MS);
  } catch {
    return [];
  }
}

/** Is there anything to send: new notes, or those of a sender that died, which nothing else would ever send. */
export const hasLate = (file: string, now: number = Date.now()): boolean => sizeOf(file) > 0 || leftBehind(file, now).length > 0;

const readRecords = (file: string): LateRecordRequest[] =>
  readFileSync(file, 'utf8').split('\n').flatMap((l) => {
    try {
      return l ? [JSON.parse(l) as LateRecordRequest] : [];
    } catch {
      return [];
    }
  });

/** Take the file by renaming it, so two senders never send the same records and a new record is never lost. */
function claim(file: string, now: number): string[] {
  const mine: string[] = [];
  const take = (from: string): void => {
    const to = `${file}.sending-${randomBytes(6).toString('hex')}`;
    try {
      renameSync(from, to);
      mine.push(to);
    } catch {
      // Someone else has it, or there is none.
    }
  };
  const abandoned = leftBehind(file, now);
  take(file);
  abandoned.forEach(take);
  return mine;
}

const NOTE_FILE = /^[0-9a-f]{16}\.jsonl/;

const noteFiles = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => NOTE_FILE.test(name));
  } catch {
    return [];
  }
};

const tooOld = (r: LateRecordRequest, now: number): boolean => !(now - Date.parse(r.late?.called_at) < MAX_AGE_MS);

/**
 * Take away every note past its age, of this sign-in or an earlier one. A file that still has newer notes is taken by renaming it,
 * and those are written back, so a note added meanwhile is not lost. Those of a sign-in that is not saved could never be sent.
 */
export function dropOld(dir: string, now: number, wanted: Wanted): void {
  for (const name of noteFiles(dir)) {
    const full = path.join(dir, name);
    try {
      if (now - statSync(full).mtimeMs > MAX_AGE_MS) unlinkSync(full);
      // Any of them, not the first: a sender puts older notes back behind newer ones. A file a sender has taken is its own to finish.
      else if (name.endsWith('.jsonl') && readRecords(full).some((r) => tooOld(r, now))) {
        const taken = `${full}.sending-${randomBytes(6).toString('hex')}`;
        renameSync(full, taken);
        const keep = readRecords(taken).filter((r) => !tooOld(r, now));
        if (keep.length > 0) put(full, keep, wanted);
        unlinkSync(taken);
      }
    } catch {
      // Tried again next time.
    }
  }
}

/** After a sign-out has been saved: a note is only ever sent under its own sign-in, so those of no saved sign-in are taken away. */
export function dropUnsendable(saved: ReadonlyArray<string | null>): void {
  const keep = saved.flatMap((file) => (file ? [path.basename(file)] : []));
  for (const name of noteFiles(lateDir())) {
    if (keep.some((k) => name.startsWith(k))) continue;
    try {
      unlinkSync(path.join(lateDir(), name));
    } catch {
      // Gone already.
    }
  }
}

export function dropAll(): void {
  try {
    rmSync(lateDir(), { recursive: true, force: true });
  } catch {
    // Left, and dropped by age.
  }
}

/** False once the file is gone. Touching it also says that this sender is at work, however long the sending takes. */
function stillThere(part: string): boolean {
  try {
    const at = new Date();
    utimesSync(part, at, at);
    return true;
  } catch {
    return false;
  }
}

/**
 * Send what was kept. Records are put back when Align still does not answer, and dropped when it says they are not wanted.
 *
 * `wanted` is asked before each record, so a sign-out reaches a sender already at work. One request already on its way still arrives.
 */
export async function sendLate(file: string, to: Destination, opts: { wanted: Wanted; fetch?: typeof fetch; now?: number }): Promise<number> {
  const now = opts.now ?? Date.now();
  const { wanted } = opts;
  let sent = 0;
  dropOld(path.dirname(file), now, wanted);
  for (const part of claim(file, now)) {
    const records = readRecords(part).filter((r) => !tooOld(r, now));
    let kept = records.length;
    for (const [i, r] of records.entries()) {
      if (!wanted(file) || !stillThere(part)) break;
      const res = await post(to, r, SEND_MS, opts.fetch);
      // A sign-in that fails today can work tomorrow, so that keeps the record too.
      if (res === null || res.status === 401 || res.status === 403 || worthSendingAgain(res.status)) {
        kept = i;
        break;
      }
      if (res.status === 200) sent += 1;
    }
    // The file can have been taken just as a sign-out swept the folder, and missed by it.
    if (!wanted(file)) {
      dropSignIn(file);
      return sent;
    }
    if (!stillThere(part)) continue;
    try {
      const back = records.slice(kept);
      if (back.length > 0) put(file, back, wanted);
      unlinkSync(part);
    } catch {
      // Left for the next sender.
    }
    if (kept < records.length) break;
  }
  return sent;
}
