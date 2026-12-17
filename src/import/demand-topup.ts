// IMPORT-FILL unit 2A: the DAILY TOP-UP. A member imports their MFC list once; the placeholders past
// the day's quota (./demand.ts DEMAND_DAILY_QUOTA) are asked for on later days, with no re-import and
// no stored export: the member's placeholder ROW BASES name them (./placeholder.ts). Runs in the API
// process on an interval (DEMAND_TOPUP_EVERY_MS); server.ts only starts and stops it.
//
// ONE SWEEP:
//   - Takes a session advisory lock (TOPUP_LOCK_KEY); a sweep that finds it held does nothing ('busy').
//   - Serves EVERY member that is DUE, in member id order, TOPUP_MEMBERS_PER_BATCH at a time: they
//     have placeholder row bases and no import_demand_quota row for the UTC day (an import that
//     recorded demand, or an earlier sweep, wrote one). So a member waits at most from UTC midnight to
//     the end of the next sweep; one skipped (below) is tried again by the next sweep.
//   - Per member: the day's candidates are the first C of their placeholder row bases whose id is not
//     in mfc_demand in any state nor in mfc_known (U3-4: the spine knows it; ./known.ts), in THE
//     WINDOW's order (below), exactly as 1df1785 takes them (an id the lookup resolves is recorded in
//     mfc_known, in a statement of its own before the member's transaction, so it is asked once); THEN
//     the starting window's ids among them go first, Owned, Ordered, Wished (U3-1), then the ids past
//     it, by class; window order within a class. The spine is asked about them in that order, OUTSIDE
//     any transaction (an id it knows is never asked of MFC again), 500 at a time, stopping once the
//     day's quota is covered, and what it does not know is cut to the quota in that same order before
//     recordDemand sorts it by class. Reads ROW BASES only, never facets: a head a client pushed never
//     creates demand.
//   - The class order must never pass the window. Sorted before the LIMIT, ids the spine knows (they
//     stay candidates for good) fill the C slots every day and the Ordered and Wished ids behind them
//     are never looked up (CHAL1 B1). Sorted, or cut, across the whole C below a quota of C, a later
//     window's Owned ids pass the starting window's Wished ids day after day and break THE BOUND
//     (test/import/placeholder-budget.test.ts: 9 days, not 8).
//   - C = max(TOPUP_LOOKUP_CAP, Q), Q = the daily quota, so a quota above 2,000 can be filled.
//   - THE WINDOW (an id the spine knows stays a placeholder for good and is never queued, so it must
//     never hold the ids behind it back): number the member's n placeholder row bases 0..n-1, oldest
//     import first, then id, queued ones included. The day's scan starts at position
//     (D mod ceil(n / C)) * C, D = days since 1970-01-01, and runs on through the list cyclically,
//     skipping queued ids, so it holds every not-yet-queued id of the starting window. Each window of
//     C positions is a start once every ceil(n / C) days.
//   - THE BOUND (1df1785's), whatever the spine knows and whatever the classes: every unknown id is
//     queued within ceil(C / Q) * ceil(n / C) days. On each day its window starts it is a candidate,
//     and only its own window's ids (fewer than C) can come before it; a start that does not queue it
//     queues Q of those, so at most ceil(C / Q) starts. At the default Q = C = 2,000 that is the day
//     its window starts: within 4 days for 8,000 rows, 10 for 20,000 (at Q = 500: 16 and 40). It
//     assumes n <= 20,000 (PLACEHOLDER_BUDGET.perMember), the spine answering, nothing else spending
//     the member's quota, and the list unchanged (an import that changes n or renumbers rows restarts
//     it, and queues its own unknown placeholders itself).
//   - THE PRICE of window first: an Owned id in a later window waits for its own window's start, while
//     the starting window's Wished ids go first. It waits at most THE BOUND: at the default quota 4
//     days for 8,000 rows and 10 for 20,000 (ceil(C / Q) times that below a quota of C).
//   - Then ONE short transaction under the member's lock, as an import takes it (lock_timeout bounded):
//     recordDemand re-reads the day's quota, adds what is left, and writes the day's quota row even
//     at 0, so a member is looked at once a day.
//   - Spine unavailable or the member's lock held past the timeout: that member is skipped, nothing
//     written; the next sweep tries again.
//   - Stopping (SIGTERM): no member is started after it; one in its transaction finishes.
//   - Logs ONE line of counts. Never an id, a member or a title.
import type { SpineCatalog } from '../connect/catalog.js';
import { errorCause } from '../platform/errorCause.js';
import { boundLockWaits, lockUser, transaction, type SqlClient, type SyncPool } from '../sync/store.js';
import { DEFAULT_DEMAND_DAILY_QUOTA, recordDemand, type DemandAsk } from './demand.js';
import { DISPATCH_LOCK_KEY } from './demand-dispatch.js';
import { recordKnown } from './known.js';
import { PH_HIGH, PH_LOW, isPlaceholderOf } from './placeholder.js';
import { resolveMfcIds } from './resolve.js';

export const DEFAULT_TOPUP_EVERY_MS = 3_600_000;
const MIN_EVERY_MS = 60_000;
const MAX_EVERY_MS = 86_400_000;
/** Due members one query of a sweep fetches; a sweep runs batches until none is due. */
export const TOPUP_MEMBERS_PER_BATCH = 20;
/** Candidate ids one member's sweep may ask the spine about, and the window the day's scan starts at (raised to the quota when that is higher). */
export const TOPUP_LOOKUP_CAP = 2_000;
/** Candidate ids one spine lookup step takes before the sweep checks whether the quota is covered. */
export const TOPUP_LOOKUP_CHUNK = 500;
/** The sweep's session advisory lock: the dispatch run's key plus one. */
export const TOPUP_LOCK_KEY = (BigInt(DISPATCH_LOCK_KEY) + 1n).toString();
const LOCK_TIMEOUT_MS = 5_000;

const DAY = "coalesce($1::date, (now() AT TIME ZONE 'UTC')::date)";
/** Below every member id: the first batch's keyset. */
const FIRST_MEMBER = '00000000-0000-0000-0000-000000000000';

export class TopupConfigError extends Error {
  constructor() {
    super('DEMAND_TOPUP_EVERY_MS is not 0 or 60000 to 86400000');
    this.name = 'TopupConfigError';
  }
}

/** DEMAND_TOPUP_EVERY_MS: unset or blank = one hour; 0 = off; otherwise one minute to one day. */
export function topupEveryMs(env: Record<string, string | undefined>): number {
  const raw = (env['DEMAND_TOPUP_EVERY_MS'] ?? '').trim();
  if (raw === '') return DEFAULT_TOPUP_EVERY_MS;
  const ms = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (ms === 0 || (ms >= MIN_EVERY_MS && ms <= MAX_EVERY_MS)) return ms;
  throw new TopupConfigError();
}

export interface TopupLog {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface TopupDeps {
  db: SyncPool;
  /** null = SPINE_READ_URL unset: every member is skipped. */
  spineRead: SpineCatalog | null;
  log: TopupLog;
  lockTimeoutMs?: number;
  /** The spine's now_iso. */
  now?: () => Date;
  /** The UTC day "YYYY-MM-DD" (tests); unset = the database's own. */
  day?: () => string;
  /** The member's daily quota (DEMAND_DAILY_QUOTA, the import's); unset = the default. */
  quota?: number;
  /** True once the process is stopping. */
  stopping?: () => boolean;
}

export interface TopupCounts {
  members: number;
  looked_up: number;
  added: number;
  skipped: number;
  /** Members whose known ids could not be recorded (./known.ts); they were topped up all the same. */
  known_failed: number;
  stopped: 'none' | 'busy' | 'shutdown';
}

const DUE = `SELECT u.id FROM app_user u
  WHERE EXISTS (SELECT 1 FROM import_row_base b WHERE b.user_id = u.id AND b.head_id BETWEEN $2::uuid AND $3::uuid)
    AND NOT EXISTS (SELECT 1 FROM import_demand_quota q WHERE q.user_id = u.id AND q.day = ${DAY})
    AND u.id > $5::uuid
  ORDER BY u.id LIMIT $4`;
/** The day's scan: the first C in THE WINDOW's order (w), then the starting window's by class, then the rest by class (head of this file). $4 = C, $5 = the day (null = the database's). */
const CANDIDATES = `WITH b AS (
    SELECT b.mfc_id, b.head_id::text AS head, b.kind,
           row_number() OVER (ORDER BY b.import_number, b.mfc_id) - 1 AS pos, count(*) OVER () AS n
      FROM import_row_base b WHERE b.user_id = $1 AND b.head_id BETWEEN $2::uuid AND $3::uuid),
  w AS (
    SELECT b.mfc_id, b.head, b.kind,
           (b.pos - ((coalesce($5::date, (now() AT TIME ZONE 'UTC')::date) - date '1970-01-01') % ((b.n + $4 - 1) / $4)) * $4 + b.n) % b.n AS r
      FROM b WHERE NOT EXISTS (SELECT 1 FROM mfc_demand d WHERE d.mfc_id = b.mfc_id)
               AND NOT EXISTS (SELECT 1 FROM mfc_known k WHERE k.mfc_id = b.mfc_id)
     ORDER BY r LIMIT $4)
  SELECT w.mfc_id, w.head, w.kind FROM w
  ORDER BY w.r >= $4, CASE w.kind WHEN 'owned' THEN 0 WHEN 'ordered' THEN 1 ELSE 2 END, w.r`;
const LEFT = `SELECT released FROM import_demand_quota WHERE user_id = $2 AND day = ${DAY}`;

/** The sweep's one log line: counts only, at warn when a member was skipped. */
function report(log: TopupLog, counts: TopupCounts): TopupCounts {
  const line = { event: 'demand.topup', ...counts };
  if (counts.skipped > 0) log.warn(line, 'demand top-up sweep skipped members');
  else if (counts.known_failed > 0) log.warn(line, 'demand top-up sweep could not record known ids');
  else log.info(line, 'demand top-up sweep');
  return counts;
}

/** One member's day: the window's candidates, the spine outside any transaction, then one short transaction. */
async function topUpMember(deps: TopupDeps, client: SqlClient, userId: string, day: string | null, counts: TopupCounts): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const quota = deps.quota ?? DEFAULT_DEMAND_DAILY_QUOTA;
  const candidates: DemandAsk[] = (
    await client.query<{ mfc_id: string; head: string; kind: DemandAsk['kind'] }>(CANDIDATES, [userId, PH_LOW, PH_HIGH, Math.max(TOPUP_LOOKUP_CAP, quota), day])
  ).rows
    .filter((r) => isPlaceholderOf(r.head, r.mfc_id))
    .map((r) => ({ id: r.mfc_id, kind: r.kind }));
  const used = (await client.query<{ released: number }>(LEFT, [day, userId])).rows[0]?.released ?? 0;
  const left = quota - used;
  const ask: DemandAsk[] = [];
  const learned = new Map<string, string>();
  try {
    let lookup: unknown;
    try {
      // Past the ids the spine knows, 500 at a time, until the day's quota is covered.
      for (let at = 0; at < candidates.length && ask.length < left; at += TOPUP_LOOKUP_CHUNK) {
        const chunk = candidates.slice(at, at + TOPUP_LOOKUP_CHUNK);
        const heads = await resolveMfcIds(deps.spineRead, chunk.map((c) => c.id), now().toISOString());
        counts.looked_up += chunk.length;
        ask.push(...chunk.filter((c) => !heads.has(c.id)));
        for (const [id, head] of heads) learned.set(id, head);
      }
    } catch (err) {
      // A later chunk failing: what the earlier ones learned is still recorded below (CHAL1 N7).
      lookup = err;
    }
    // What the spine knows is kept (./known.ts), so it is never a candidate again: on the sweep's own
    // connection, before the member's transaction. Best effort: the top-up hands no head to any device,
    // so INV-K does not rest on it; a failed write only means those ids are looked up again, and the
    // member's demand is still queued.
    await recordKnown(client, userId, learned).catch((err: unknown) => {
      if (counts.known_failed === 0) deps.log.warn({ event: 'demand.topup.known_failed', ...errorCause(err) }, 'demand top-up could not record known ids');
      counts.known_failed += 1;
    });
    if (lookup !== undefined) throw lookup;
    counts.added += await transaction(deps.db, async (tx) => {
      await boundLockWaits(tx, deps.lockTimeoutMs ?? LOCK_TIMEOUT_MS);
      await lockUser(tx, userId);
      // Cut to what is left in THIS order, before recordDemand's class sort can put a later
      // window's Owned id ahead of the starting window's Wished one (head of this file).
      return recordDemand(tx, userId, ask.slice(0, Math.max(0, left)), quota, day, true);
    });
  } catch (err) {
    // The spine unavailable, the member's lock held past the timeout, or a fault: nothing was written.
    // The first skip of a sweep says why, by name and SQLSTATE only, never the member (COORD-500-CAUSE).
    if (counts.skipped === 0) deps.log.warn({ event: 'demand.topup.skipped', ...errorCause(err) }, 'demand top-up skipped a member');
    counts.skipped += 1;
  }
}

/** One sweep: see the head of this file. */
export async function sweepDemand(deps: TopupDeps): Promise<TopupCounts> {
  const counts: TopupCounts = { members: 0, looked_up: 0, added: 0, skipped: 0, known_failed: 0, stopped: 'none' };
  const day = deps.day?.() ?? null;
  const stopping = deps.stopping ?? (() => false);
  const client = await deps.db.connect();
  try {
    const [lock] = (await client.query<{ got: boolean }>('SELECT pg_try_advisory_lock($1) AS got', [TOPUP_LOCK_KEY])).rows;
    if (lock?.got !== true) return report(deps.log, { ...counts, stopped: 'busy' });
    try {
      // Keyset batches in member id order: each member at most once a sweep, a skipped one included.
      let after = FIRST_MEMBER;
      for (let batch = TOPUP_MEMBERS_PER_BATCH; batch === TOPUP_MEMBERS_PER_BATCH && counts.stopped === 'none'; ) {
        const due = (await client.query<{ id: string }>(DUE, [day, PH_LOW, PH_HIGH, TOPUP_MEMBERS_PER_BATCH, after])).rows.map((r) => r.id);
        batch = due.length;
        for (const userId of due) {
          if (stopping()) {
            counts.stopped = 'shutdown';
            break;
          }
          after = userId;
          counts.members += 1;
          await topUpMember(deps, client, userId, day, counts);
        }
      }
      return report(deps.log, counts);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [TOPUP_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

export interface Topup {
  /** No sweep starts after it; resolves once the one in flight is done. */
  stop(): Promise<void>;
}

/** Start the interval sweep (every `everyMs`, 0 = off); one sweep at a time; one log line each. */
export function startDemandTopup(deps: TopupDeps & { everyMs: number }): Topup {
  if (deps.everyMs === 0) return { stop: async () => {} };
  let stopping = false;
  let running: Promise<void> | null = null;
  const tick = (): void => {
    if (stopping || running !== null) return;
    running = sweepDemand({ ...deps, stopping: () => stopping })
      .then(() => undefined)
      .catch((err: unknown) => {
        // By name and SQLSTATE or Node code only (../platform/errorCause.ts).
        deps.log.error({ event: 'demand.topup.failed', ...errorCause(err) }, 'demand top-up sweep failed');
      })
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, deps.everyMs);
  timer.unref();
  return {
    stop: async () => {
      stopping = true;
      clearInterval(timer);
      await running;
    },
  };
}
