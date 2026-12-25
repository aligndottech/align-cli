import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { alignConfigDir, ensurePrivateDir, tightenFile } from '../private-files.js';
import { type Destination, post, worthSendingAgain } from './check.js';
import type { LateRecordRequest, LiveCheckRequest } from './wire.js';

/*
 * Calls that went ahead while Align gave no answer, kept so the team can see the gap later. A record says that a call was made
 * and to which tool. It never holds the arguments, the sign-in or a full address, and it is readable by this user only.
 */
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

/** Best effort: a record that cannot be kept must not touch the call. The fields are named one by one, so nothing else can slip in. */
export function keepLate(file: string, r: LiveCheckRequest, at: Date): void {
  const record: LateRecordRequest = {
    app: r.app, session_id: r.session_id ?? null, tool_use_id: r.tool_use_id, tool_name: r.tool_name,
    ...(r.server ? { server: r.server } : {}), late: { called_at: at.toISOString() },
  };
  try {
    dropOld(path.dirname(file), at.getTime());
    if (!ensurePrivateDir(path.dirname(file)) || sizeOf(file) > MAX_BYTES) return;
    appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    tightenFile(file);
  } catch {
    // A full or read-only disk loses the record, not the work.
  }
}

export const hasLate = (file: string): boolean => sizeOf(file) > 0;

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
  take(file);
  try {
    for (const name of readdirSync(path.dirname(file))) {
      const full = path.join(path.dirname(file), name);
      // A sender that died left these behind.
      if (name.startsWith(`${path.basename(file)}.sending-`) && !mine.includes(full) && now - statSync(full).ctimeMs > ABANDONED_MS) take(full);
    }
  } catch {
    // The folder went away.
  }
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

const tooOld = (r: LateRecordRequest | undefined, now: number): boolean => r !== undefined && !(now - Date.parse(r.late?.called_at) < MAX_AGE_MS);

/**
 * Take away every note past its age, of this sign-in or an earlier one. A file that still has newer notes is taken by renaming it,
 * and those are written back, so a note added meanwhile is not lost.
 */
export function dropOld(dir: string, now: number): void {
  for (const name of noteFiles(dir)) {
    const full = path.join(dir, name);
    try {
      if (now - statSync(full).mtimeMs > MAX_AGE_MS) unlinkSync(full);
      // Notes are added at the end, so the first is the oldest. A file a sender has taken is its own to finish.
      else if (name.endsWith('.jsonl') && tooOld(readRecords(full)[0], now)) {
        const taken = `${full}.sending-${randomBytes(6).toString('hex')}`;
        renameSync(full, taken);
        const keep = readRecords(taken).filter((r) => !tooOld(r, now));
        if (keep.length > 0) appendFileSync(full, keep.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
        unlinkSync(taken);
      }
    } catch {
      // Tried again next time.
    }
  }
}

/** After a sign-out: a note is only ever sent under its own sign-in, so those of no saved sign-in are taken away. */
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

/** Send what was kept. Records are put back when Align still does not answer, and dropped when it says they are not wanted. */
export async function sendLate(file: string, to: Destination, opts: { fetch?: typeof fetch; now?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  let sent = 0;
  dropOld(path.dirname(file), now);
  for (const part of claim(file, now)) {
    const records = readRecords(part).filter((r) => now - Date.parse(r.late?.called_at) < MAX_AGE_MS);
    let kept = records.length;
    for (const [i, r] of records.entries()) {
      const res = await post(to, r, SEND_MS, opts.fetch);
      // A sign-in that fails today can work tomorrow, so that keeps the record too.
      if (res === null || res.status === 401 || res.status === 403 || worthSendingAgain(res.status)) {
        kept = i;
        break;
      }
      if (res.status === 200) sent += 1;
    }
    try {
      const back = records.slice(kept);
      if (back.length > 0) appendFileSync(file, back.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
      unlinkSync(part);
    } catch {
      // Left for the next sender.
    }
    if (kept < records.length) break;
  }
  return sent;
}
