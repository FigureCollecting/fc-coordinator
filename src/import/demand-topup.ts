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
//   - Per member: the candidates are their placeholder row bases whose id is not in mfc_demand in any
//     state. Reads ROW BASES only, never facets: a head a client pushed never creates demand. The
//     spine is asked about them OUTSIDE any transaction (an id it knows is never asked of MFC again),
//     500 at a time, at most TOPUP_LOOKUP_CAP of them, stopping once the day's quota is covered.
//   - THE WINDOW (an id the spine knows stays a placeholder for good and is never queued, so it must
//     never hold the ids behind it back): number the member's n placeholder row bases 0..n-1, oldest
//     import first, then id, queued ones included. The day's scan starts at position
//     (D mod ceil(n / C)) * C, D = days since 1970-01-01, C = TOPUP_LOOKUP_CAP, and runs on through
//     the list cyclically, skipping queued ids. Each window of C positions is a start once every
//     ceil(n / C) days, and an unknown id in it is reached within C lookups from its start unless
//     500 unknown ids ahead of it in that window took the day. So with n <= 20,000
//     (PLACEHOLDER_BUDGET.perMember) and nothing else spending the member's quota, every unknown id is
//     queued within 4 * ceil(n / 2,000) <= 40 days of the member's last import, whatever the spine
//     knows; a list of at most C placeholders is always scanned oldest import first.
//   - Then ONE short transaction under the member's lock, as an import takes it (lock_timeout bounded):
//     recordDemand re-reads the day's quota, adds what is left, and writes the day's quota row even
//     at 0, so a member is looked at once a day.
//   - Spine unavailable or the member's lock held past the timeout: that member is skipped, nothing
//     written; the next sweep tries again.
//   - Stopping (SIGTERM): no member is started after it; one in its transaction finishes.
//   - Logs ONE line of counts. Never an id, a member or a title.
import type { SpineCatalog } from '../connect/catalog.js';
import { boundLockWaits, lockUser, transaction, type SqlClient, type SyncPool } from '../sync/store.js';
import { DEMAND_DAILY_QUOTA, recordDemand } from './demand.js';
import { DISPATCH_LOCK_KEY } from './demand-dispatch.js';
import { isPlaceholderOf } from './placeholder.js';
import { resolveMfcIds } from './resolve.js';

export const DEFAULT_TOPUP_EVERY_MS = 3_600_000;
const MIN_EVERY_MS = 60_000;
const MAX_EVERY_MS = 86_400_000;
/** Due members one query of a sweep fetches; a sweep runs batches until none is due. */
export const TOPUP_MEMBERS_PER_BATCH = 20;
/** Candidate ids one member's sweep may ask the spine about, and the window the day's scan starts at. */
export const TOPUP_LOOKUP_CAP = 2_000;
/** The sweep's session advisory lock: the dispatch run's key plus one. */
export const TOPUP_LOCK_KEY = (BigInt(DISPATCH_LOCK_KEY) + 1n).toString();
const LOCK_TIMEOUT_MS = 5_000;

/** Every placeholder head lies in this uuid range (uuid order is byte order); unph is the exact test. */
const PH_LOW = 'fc1d0001-0000-8000-8000-000000000000';
const PH_HIGH = 'fc1d0001-ffff-8fff-8fff-00000000ffff';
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
  /** True once the process is stopping. */
  stopping?: () => boolean;
}

export interface TopupCounts {
  members: number;
  looked_up: number;
  added: number;
  skipped: number;
  stopped: 'none' | 'busy' | 'shutdown';
}

const DUE = `SELECT u.id FROM app_user u
  WHERE EXISTS (SELECT 1 FROM import_row_base b WHERE b.user_id = u.id AND b.head_id BETWEEN $2::uuid AND $3::uuid)
    AND NOT EXISTS (SELECT 1 FROM import_demand_quota q WHERE q.user_id = u.id AND q.day = ${DAY})
    AND u.id > $5::uuid
  ORDER BY u.id LIMIT $4`;
/** The day's scan: see THE WINDOW at the head of this file. $4 = C, $5 = the day (null = the database's). */
const CANDIDATES = `WITH b AS (
    SELECT b.mfc_id, b.head_id::text AS head,
           row_number() OVER (ORDER BY b.import_number, b.mfc_id) - 1 AS pos, count(*) OVER () AS n
      FROM import_row_base b WHERE b.user_id = $1 AND b.head_id BETWEEN $2::uuid AND $3::uuid)
  SELECT b.mfc_id, b.head FROM b
  WHERE NOT EXISTS (SELECT 1 FROM mfc_demand d WHERE d.mfc_id = b.mfc_id)
  ORDER BY (b.pos - ((coalesce($5::date, (now() AT TIME ZONE 'UTC')::date) - date '1970-01-01') % ((b.n + $4 - 1) / $4)) * $4 + b.n) % b.n
  LIMIT $4`;
const LEFT = `SELECT released FROM import_demand_quota WHERE user_id = $2 AND day = ${DAY}`;

/** The sweep's one log line: counts only, at warn when a member was skipped. */
function report(log: TopupLog, counts: TopupCounts): TopupCounts {
  const line = { event: 'demand.topup', ...counts };
  if (counts.skipped > 0) log.warn(line, 'demand top-up sweep skipped members');
  else log.info(line, 'demand top-up sweep');
  return counts;
}

/** One member's day: the window's candidates, the spine outside any transaction, then one short transaction. */
async function topUpMember(deps: TopupDeps, client: SqlClient, userId: string, day: string | null, counts: TopupCounts): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const candidates = (await client.query<{ mfc_id: string; head: string }>(CANDIDATES, [userId, PH_LOW, PH_HIGH, TOPUP_LOOKUP_CAP, day])).rows
    .filter((r) => isPlaceholderOf(r.head, r.mfc_id))
    .map((r) => r.mfc_id);
  const used = (await client.query<{ released: number }>(LEFT, [day, userId])).rows[0]?.released ?? 0;
  const left = DEMAND_DAILY_QUOTA - used;
  const ask: string[] = [];
  try {
    // Past the ids the spine knows, 500 at a time, until the day's quota is covered.
    for (let at = 0; at < candidates.length && ask.length < left; at += DEMAND_DAILY_QUOTA) {
      const chunk = candidates.slice(at, at + DEMAND_DAILY_QUOTA);
      const heads = await resolveMfcIds(deps.spineRead, chunk, now().toISOString());
      counts.looked_up += chunk.length;
      ask.push(...chunk.filter((id) => !heads.has(id)));
    }
    counts.added += await transaction(deps.db, async (tx) => {
      await boundLockWaits(tx, deps.lockTimeoutMs ?? LOCK_TIMEOUT_MS);
      await lockUser(tx, userId);
      return recordDemand(tx, userId, ask, day, true);
    });
  } catch {
    // The spine unavailable, or the member's lock held past the timeout: nothing was written.
    counts.skipped += 1;
  }
}

/** One sweep: see the head of this file. */
export async function sweepDemand(deps: TopupDeps): Promise<TopupCounts> {
  const counts: TopupCounts = { members: 0, looked_up: 0, added: 0, skipped: 0, stopped: 'none' };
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
        // `sqlstate`, not `code`: the service logger redacts a key named code (./demand-dispatch.ts).
        deps.log.error({ event: 'demand.topup.failed', error: (err as Error).name, sqlstate: (err as { code?: unknown }).code }, 'demand top-up sweep failed');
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
