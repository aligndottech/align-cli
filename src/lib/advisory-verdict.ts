import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { tightenFile } from './private-files.js';
import type { Judge } from './judge-caveat.js';
import { createHash, randomUUID } from 'node:crypto';

/**
 * The store that carries an adjudication verdict from the background adjudicator
 * back to the NEXT advisory hook invocation.
 *
 * The hook is retrieval-only inside its window - adjudication measured ~11s against a ~10s
 * host budget, and in local mode it is also the pipeline's only provider egress. So when the
 * verdict did not fit, the hook spawns a detached adjudicator and exits (by default, and always
 * under `--block-on-critical`); the adjudicator writes its verdict here; and the next hook call
 * reads it. Two readers, one store: the next PreToolUse proposing the SAME change reads it by
 * CHANGE identity (see `changeIdentityHash` in commands/check.ts - tool, target file, replaced
 * text and new text, not the new text alone) and may deny it under the flag; and the next hook
 * call for the same FILE reads it by file (`unseenVerdictsFor`) and shows it once, as advice
 * about the earlier change, which can never deny.
 *
 * Everything here is best-effort and fail-open, like advisory-dedup one file over: a
 * malformed store, a full disk or a lost race must never block an edit or error a hook.
 * That obligation is THIS module's, not its callers' - every export below returns a safe
 * value rather than relying on the blanket catch in runAdvisory.
 */

/** A verdict older than this cannot block: the working tree has moved on. */
export const VERDICT_TTL_MS = 15 * 60_000;
/**
 * How long a spawn marker suppresses re-spawning for the same change. Short on purpose:
 * a crashed adjudicator must not wedge the pipeline, only debounce it. An adjudicator that
 * RAN but could not judge gets this TTL too, not the verdict TTL - see
 * `adjudicated` below.
 */
export const PENDING_TTL_MS = 2 * 60_000;
/** Cap the store: it is re-parsed on every hook invocation, so it must not grow unbounded. */
export const MAX_STORED_VERDICTS = 64;
/**
 * Ceiling on adjudicators in flight for one project. Each is a detached process making
 * provider calls, and an agent editing quickly proposes DIFFERENT content every time, so
 * the content dedup below does not bound this - only a cap does.
 */
export const MAX_CONCURRENT_ADJUDICATIONS = 3;

/** Longest title/reason/url we will carry back out of the store. */
const MAX_TEXT_FIELD = 400;

/**
 * Bumped whenever StoredVerdict's shape changes. It is part of the FILENAME, so an older
 * CLI on the same machine (a global install beside an `npx` in another project) reads its
 * own store instead of choking on a shape it predates.
 */
const STORE_SCHEMA = 2;

/** The conflict shape buildAdvisoryOutput consumes - mirrored, not imported, to keep this
 *  module free of the command layer (the command imports us, never the reverse). */
export interface VerdictConflict {
  decision_id: string;
  title: string;
  summary?: string;
  url?: string;
  /** The link that opens the decision in Align: a seeded decision has no source url to print. */
  decision_url?: string;
  reason: string;
  severity: 'critical' | 'warning';
  /** 'model' never refuses (conflict-severity.ts mayRefuse). Kept through the store so a stored model verdict cannot deny a retry. */
  basis?: 'model' | 'program';
  /** An owner was asked and did not say yes. Kept through the store so a replay never reads as advice. */
  refused?: boolean;
}

export interface StoredVerdict {
  ts: number;
  filePath: string;
  contentHash: string;
  /**
   * True only when the adjudicator reached a judgement. An `unknown` (no provider
   * key, degraded brain, classifier error) records `false`: it must not masquerade as
   * "adjudicated clean", and it must not suppress a retry for the full verdict TTL, or a
   * user with no provider gets a flag that is silently inert for 15 minutes at a time.
   */
  adjudicated: boolean;
  conflicts: VerdictConflict[];
  /**
   * Set once this verdict has been shown to the agent as context on a later hook call (or was shown inline when it
   * was computed). Advisory only: it never touches `blockableVerdictFor`, because a retry of the judged change must
   * still be answered whatever was shown. Optional so an older writer's rows read as "not shown", and
   * the schema number above stays put - an older CLI ignores the field rather than choking on it.
   */
  pickedUp?: boolean;
  /** Which model judged it (local graph), so a clean verdict can say how much it is worth. Absent for a hosted gateway. */
  judge?: Judge;
}

/** Which verdict, not just which change: the same change can be judged again while an earlier verdict is on its way out. */
export type VerdictKey = Pick<StoredVerdict, 'contentHash' | 'ts'>;

interface PendingMark {
  ts: number;
  contentHash: string;
  /** Names the one worker that holds this slot, so only it gives the slot back. */
  id?: string;
}

interface Store {
  pending: PendingMark[];
  verdicts: StoredVerdict[];
}

const EMPTY: Store = { pending: [], verdicts: [] };

export function contentHashOf(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

/**
 * A 0700 directory of our own, rather than tmpdir() itself.
 *
 * macOS gives each user a private tmpdir, but on Linux `os.tmpdir()` falls back to /tmp
 * (mode 1777) whenever TMPDIR is unset, and on a shared build host that means two things:
 * the payload file holds the user's proposed source, and this store feeds the text the
 * agent is shown as the reason its edit was refused. Neither belongs in a directory other
 * uids can read or pre-plant symlinks in.
 *
 * Returns null when the directory cannot be established safely, and every caller then
 * degrades to "no store" rather than erroring - fail-open, as everywhere else here.
 *
 * The mode bits are POSIX-only; Windows honours just the read-only flag and reports 0o666.
 * That costs nothing, because the threat is a SHARED tmp directory and Windows already gives
 * each user a private %LOCALAPPDATA%\Temp - which is also why the uid falls back to a
 * constant there rather than trying to synthesise one.
 */
/** `<tmp>/align-<uid>`: created 0700, refused when it is a link or not ours. Also holds the advisory dedup markers. */
export function privateTmpDir(): string | null {
  try {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'win';
    const dir = path.join(tmpdir(), `align-${uid}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // mkdirSync is happy with an existing SYMLINK to a directory, which is exactly what a
    // pre-planting attacker leaves. lstat (never stat) is what tells the two apart.
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    tightenFile(dir); // ours, but an older version may have left it wider: owner-only now
    return dir;
  } catch {
    return null;
  }
}

/**
 * Who a stored verdict may be shown to: the environment, and the sign-in it was asked under. It holds decision titles
 * and reasons that sign-in was allowed to read, so after a switch of account, or of `--local` for prod, it answers
 * nothing. A hash, because the credential itself must not reach a file name or a payload. A renewed token counts as
 * another sign-in: that costs one verdict, and the other way round would cost a leak.
 */
export function verdictScope(
  envName: string,
  account: { gatewayUrl?: string; tenantId?: string | null; authToken?: string | null; localDbPath?: string },
): string {
  const who = JSON.stringify([account.gatewayUrl, account.tenantId, account.authToken, account.localDbPath].map((v) => v ?? null));
  return `${envName}:${createHash('sha256').update(who).digest('hex').slice(0, 16)}`;
}

/** Scoped by `verdictScope` as well as directory: the key has to be as specific as the thing it identifies. */
function storePath(cwd: string, envName: string): string | null {
  const dir = privateTmpDir();
  if (!dir) return null;
  const hash = createHash('sha1').update(`${cwd}\0${envName}`).digest('hex').slice(0, 16);
  return path.join(dir, `verdict-v${STORE_SCHEMA}-${hash}.json`);
}

/** Where the adjudication payload for one change is handed to the detached child. */
export function adjudicationPayloadPath(contentHash: string): string | null {
  const dir = privateTmpDir();
  if (!dir) return null;
  return path.join(dir, `adjudicate-${contentHash.slice(0, 12)}-${randomUUID()}.json`);
}

function clean(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  // Strip control characters and cap: this text is interpolated verbatim into Claude Code's
  // permissionDecisionReason, which the model reads as an authoritative refusal. Whatever
  // wrote the store does not get to choose how much of the agent's context it occupies.
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, MAX_TEXT_FIELD);
}

function toConflict(raw: unknown): VerdictConflict | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const severity = r['severity'] === 'critical' ? 'critical' : 'warning';
  const conflict: VerdictConflict = {
    decision_id: clean(r['decision_id']),
    title: clean(r['title']),
    reason: clean(r['reason']),
    severity,
  };
  if (typeof r['summary'] === 'string') conflict.summary = clean(r['summary']);
  if (typeof r['url'] === 'string') conflict.url = clean(r['url']);
  if (typeof r['decision_url'] === 'string') conflict.decision_url = clean(r['decision_url']);
  if (r['basis'] === 'model' || r['basis'] === 'program') conflict.basis = r['basis'];
  if (r['refused'] === true) conflict.refused = true;
  return conflict;
}

function toVerdict(raw: unknown): StoredVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r['ts'] !== 'number' || !Number.isFinite(r['ts'])) return null;
  if (typeof r['contentHash'] !== 'string' || !r['contentHash']) return null;
  if (!Array.isArray(r['conflicts'])) return null;
  const conflicts = r['conflicts'].map(toConflict).filter((c): c is VerdictConflict => c !== null);
  return {
    ts: r['ts'],
    filePath: clean(r['filePath']),
    contentHash: r['contentHash'],
    adjudicated: r['adjudicated'] === true,
    conflicts,
    ...(r['pickedUp'] === true ? { pickedUp: true } : {}),
    ...toJudge(r['judge']),
  };
}

// The model name goes into the agent's context, so it is cleaned like every other string read from the store.
function toJudge(raw: unknown): { judge?: Judge } {
  const j = (raw ?? {}) as Record<string, unknown>;
  const model = clean(j['model']);
  return model ? { judge: { provider: clean(j['provider']), model, local: j['local'] === true } } : {};
}

function toPending(raw: unknown): PendingMark | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r['ts'] !== 'number' || !Number.isFinite(r['ts'])) return null;
  if (typeof r['contentHash'] !== 'string' || !r['contentHash']) return null;
  return { ts: r['ts'], contentHash: r['contentHash'], ...(typeof r['id'] === 'string' ? { id: r['id'] } : {}) };
}

/**
 * Every row is validated and normalised on the way out. A store is a file in a shared
 * directory, so "it parsed as JSON" says nothing about its shape: one row of the wrong
 * shape used to throw straight through the callers' blanket catch, which silenced the
 * hook ENTIRELY - no deny, no context, not even the could-not-check notice - and
 * did so permanently, because the write path threw on the same row before it could
 * overwrite it. Filtering here is what makes the store self-repairing.
 */
function readStore(cwd: string, envName: string): Store {
  try {
    const file = storePath(cwd, envName);
    if (!file) return { ...EMPTY };
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return { ...EMPTY };
    const p = parsed as Record<string, unknown>;
    return {
      pending: Array.isArray(p['pending'])
        ? p['pending'].map(toPending).filter((m): m is PendingMark => m !== null)
        : [],
      verdicts: Array.isArray(p['verdicts'])
        ? p['verdicts'].map(toVerdict).filter((v): v is StoredVerdict => v !== null)
        : [],
    };
  } catch {
    // Absent, unreadable or corrupt all mean "no verdicts": fail-open, never fail the hook.
    return { ...EMPTY };
  }
}

/**
 * Atomic AND non-following: a unique temp name plus `wx` (O_EXCL) means a pre-planted
 * symlink at the temp path makes the write FAIL rather than land on its target, and
 * `renameSync` then only ever moves a file we just created ourselves.
 */
function writeStore(cwd: string, envName: string, store: Store): boolean {
  const file = storePath(cwd, envName);
  if (!file) return false;
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(store), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to clean up.
    }
    return false;
  }
}

/**
 * How long a writer waits for another one. A writer holds the lock for one small read and one small write, so a real
 * wait is milliseconds; this bounds only a holder that is stuck. Past it the write goes ahead without the lock, as
 * every write did before there was one: at worst a verdict is lost, never an edit held.
 */
const LOCK_WAIT_MS = 500;
/**
 * A lock older than this was left by a writer that died between taking and releasing it. Holders take milliseconds,
 * so this is generous, and it is what a crashed holder costs the writers after it: each waits LOCK_WAIT_MS until then.
 */
const LOCK_STALE_MS = 2_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * `wx` takes the lock only when no one holds it, and writes this writer's token into it. False when it could not be
 * taken in time.
 *
 * Breaking a stale lock is check-then-act: two writers that both saw it stale can both go on to write. That needs a
 * dead holder and two writers in the same instant, and it ends where every write ended before there was a lock - a
 * possible lost verdict, never a held edit - so it is accepted rather than paid for with a heavier lock.
 */
function takeLock(lock: string, token: string): boolean {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try {
        writeFileSync(fd, token);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST') return false;
    }
    if (Date.now() >= deadline) return false;
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
      else sleepSync(10);
    } catch {
      // Released, or broken by another writer, between the open and here: try again.
    }
  }
}

/**
 * The one way to change the store. Every writer reads the whole store and writes it back, so two at once lose
 * whichever wrote first: the detached adjudicator recording a verdict while the hook marks another one shown is the
 * normal case, not an edge. The rename makes the file swap atomic; this lock makes read-change-write one step.
 * `change` runs once the lock is held, so a clock it reads is never older than a row another writer has just added.
 */
function updateStore(cwd: string, envName: string, change: (store: Store) => void): void {
  const file = storePath(cwd, envName);
  if (!file) return;
  withFileLock(`${file}.lock`, () => {
    const store = readStore(cwd, envName);
    change(store);
    writeStore(cwd, envName, store);
  });
}

/**
 * Run `fn` holding the lock at `lock`, or without it once the wait runs out. Released only while it is still this
 * writer's: a holder slower than LOCK_STALE_MS had its lock broken and taken by another writer, and must not remove
 * that one. Exported for its tests.
 */
export function withFileLock(lock: string, fn: (held: boolean) => void): void {
  const token = randomUUID();
  const held = takeLock(lock, token);
  try {
    fn(held);
  } finally {
    if (held) {
      try {
        if (readFileSync(lock, 'utf8') === token) unlinkSync(lock);
      } catch {
        // Broken as stale by another writer, who released it: nothing left to release.
      }
    }
  }
}

function fresh(ts: number, now: number, ttl: number): boolean {
  return now - ts >= 0 ? now - ts <= ttl : false;
}

/** An unjudged row debounces a respawn; it never earns the full verdict lifetime. */
function ttlFor(verdict: StoredVerdict): number {
  return verdict.adjudicated ? VERDICT_TTL_MS : PENDING_TTL_MS;
}

/**
 * The verdict that may block a retry: fresh, actually adjudicated, and judging EXACTLY this
 * change - both the identity hash and the target file. Change identity rather than file
 * identity, so a deny can only hit the proposal that was adjudicated; an agent that adjusts
 * its approach hashes differently and proceeds.
 */
export function blockableVerdictFor(
  cwd: string,
  envName: string,
  changeHash: string,
  filePath: string,
  now: number = Date.now(),
): StoredVerdict | null {
  const match = readStore(cwd, envName).verdicts.find(
    v =>
      v.contentHash === changeHash &&
      v.filePath === filePath &&
      v.adjudicated &&
      fresh(v.ts, now, VERDICT_TTL_MS),
  );
  return match ?? null;
}

/** Record a verdict, replacing any earlier one for the same change and pruning stale rows. */
export function recordVerdict(
  cwd: string,
  envName: string,
  verdict: StoredVerdict,
  now?: number,
  /** The slot this check held (reserveAdjudication), given back with the verdict. Another worker's is never touched. */
  reservation?: string,
): void {
  updateStore(cwd, envName, store => {
    const at = now ?? Date.now();
    store.verdicts = [
      verdict,
      ...store.verdicts.filter(v => v.contentHash !== verdict.contentHash && fresh(v.ts, at, ttlFor(v))),
    ].slice(0, MAX_STORED_VERDICTS);
    store.pending = store.pending.filter(
      m => (reservation === undefined || m.id !== reservation) && fresh(m.ts, at, PENDING_TTL_MS),
    );
  });
}

const adjudicationExistsIn = (store: Store, contentHash: string, now: number): boolean =>
  store.pending.some(m => m.contentHash === contentHash && fresh(m.ts, now, PENDING_TTL_MS))
  || store.verdicts.some(v => v.contentHash === contentHash && fresh(v.ts, now, ttlFor(v)));

const inFlightIn = (store: Store, now: number): number => store.pending.filter(m => fresh(m.ts, now, PENDING_TTL_MS)).length;

/** True when a fresh adjudication of this exact change is already in flight or decided. */
export function adjudicationExistsFor(
  cwd: string,
  envName: string,
  contentHash: string,
  now: number = Date.now(),
): boolean {
  return adjudicationExistsIn(readStore(cwd, envName), contentHash, now);
}

/** How many adjudicators are currently believed to be running for this project. */
export function inFlightAdjudications(cwd: string, envName: string, now: number = Date.now()): number {
  return inFlightIn(readStore(cwd, envName), now);
}

/**
 * Take one of the MAX_CONCURRENT_ADJUDICATIONS slots for this change, or null when they are all taken or the change is
 * already being judged or decided. Asking and taking are one step under the lock: two hooks that both read "two
 * running" would otherwise both start a third. So, unlike every other write here, it does nothing without the lock -
 * a check that does not start costs a verdict, never an edit.
 *
 * Slots are per change, not a single one: two interleaved edits used to evict each other's marker, so the debounce
 * silently stopped covering the exact case it exists for.
 */
export function reserveAdjudication(cwd: string, envName: string, contentHash: string, now?: number): string | null {
  const file = storePath(cwd, envName);
  if (!file) return null;
  let taken: string | null = null;
  withFileLock(`${file}.lock`, (held) => {
    if (!held) return;
    const at = now ?? Date.now();
    const store = readStore(cwd, envName);
    if (adjudicationExistsIn(store, contentHash, at) || inFlightIn(store, at) >= MAX_CONCURRENT_ADJUDICATIONS) return;
    const id = randomUUID();
    store.pending = [{ ts: at, contentHash, id }, ...store.pending.filter(m => fresh(m.ts, at, PENDING_TTL_MS))];
    if (writeStore(cwd, envName, store)) taken = id;
  });
  return taken;
}

/** Give a slot back, for a check that never started: it must not block a retry or count as running. */
export function releaseAdjudication(cwd: string, envName: string, reservation: string): void {
  updateStore(cwd, envName, store => {
    store.pending = store.pending.filter(m => m.id !== reservation);
  });
}

/**
 * What the NEXT hook call shows the agent for this file: verdicts that finished after the hook window closed, were
 * not shown yet, and are still within their lifetime. Same store and same file as `blockableVerdictFor`, read by a
 * different key on purpose - the next edit is a different change, so the change identity cannot match, and the
 * output it feeds is advisory context, never a deny. Newest first. An unadjudicated row (the check could not
 * judge) is not a verdict and is never returned.
 */
export function unseenVerdictsFor(
  cwd: string,
  envName: string,
  filePath: string,
  now: number = Date.now(),
): StoredVerdict[] {
  return readStore(cwd, envName)
    .verdicts.filter(v => v.filePath === filePath && v.adjudicated && !v.pickedUp && fresh(v.ts, now, VERDICT_TTL_MS))
    .sort((a, b) => b.ts - a.ts);
}

/**
 * Record that these verdicts reached the agent. Only the very ones it was shown: a newer verdict for the same change,
 * recorded while the hook was writing its output, stays unseen. It runs after the output, so a verdict is shown at
 * least once: two hooks at the same moment can both show it, and a hook that dies first leaves it for the next.
 */
export function markVerdictsPickedUp(cwd: string, envName: string, shown: readonly VerdictKey[], now?: number): void {
  if (!shown.length) return;
  updateStore(cwd, envName, store => {
    const at = now ?? Date.now();
    store.verdicts = store.verdicts
      .filter(v => fresh(v.ts, at, ttlFor(v)))
      .map(v => (shown.some(k => k.contentHash === v.contentHash && k.ts === v.ts) ? { ...v, pickedUp: true } : v));
  });
}
