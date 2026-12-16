// IMPORT-FILL unit 1: the import records the MFC ids the spine does not know yet, so the dispatch CLI
// (./demand-dispatch.ts) can ask the scraper to fetch them. migrations/0011_mfc_demand.sql, and
// 0012_demand_quota_order.sql for the quota range and the status class (U3-1).
//
// Inside the import's transaction, under the user's lock, after every other write: a failure here
// rolls the whole import back, and nothing in the import's answer depends on it. The daily top-up
// (./demand-topup.ts) records through the same function, under the same lock.
//
// WHAT IS RECORDED (unit 2A, ./placeholder.ts decideRows): the ids of the placeholders this import
// created and of the kept placeholders the spine still does not resolve, each with its status (kind).
// A no_product row with a REAL row base (an id an earlier import settled and the spine no longer
// resolves is a merge or an outage, not a new item) is never one. Only ids with the dispatchable
// shape (1 to 16 digits) are recorded.
//
// ORDER (U3-1): the asks are sorted Owned, Ordered, Wished, stable by line, BEFORE the quota cut, so
// what waits for a later day is Wished first. Each row carries its class (priority 0 Owned, 1
// Ordered, 2 Wished), the LEAST over every member who asked; the dispatch pick ages it by day.
//
// NO MEMBER: mfc_demand holds the id, the UTC DATES it was asked for and the status class, never an
// instant the import also stamps (that would join it to import_run; 0011 and 0012 state what a day
// and a class still allow). Two members asking for one id make one row; a repeat never re-arms a row
// (it moves last_requested_on to today at most once a UTC day and lowers the class, nothing else).
//
// BOUNDED: a member adds at most the daily quota (DEMAND_DAILY_QUOTA, default 2,000) of NEW ids a UTC
// day (import_demand_quota counts them); ids already in mfc_demand cost nothing. The rest of an export
// is not stored: the member's placeholder row bases are what the daily top-up reads.
//
// LOCK ORDER: one INSERT, its rows in id order, so two members' imports that share ids take the row
// locks in the same order and cannot deadlock. A wait behind another import's uncommitted row is
// bounded by the import's lock_timeout, and that import answers UNAVAILABLE (retry is safe).
import type { SqlClient } from '../sync/store.js';
import type { Kind } from './rows.js';

/** NEW ids one member's imports may add to mfc_demand per UTC day when DEMAND_DAILY_QUOTA is unset. */
export const DEFAULT_DEMAND_DAILY_QUOTA = 2_000;
/** The most DEMAND_DAILY_QUOTA may name: 0012's CHECK on import_demand_quota.released, and the member cap (PLACEHOLDER_BUDGET.perMember). */
export const MAX_DEMAND_DAILY_QUOTA = 20_000;
/** The ids the dispatch URL takes: the CHECK on mfc_demand.mfc_id, and the CLI's URL shape. */
export const DEMAND_ID_SHAPE = /^[1-9][0-9]{0,15}$/;
/** mfc_demand.priority: the status class, lowest first (0012's CHECK: 0 to 2). */
export const DEMAND_PRIORITY: Readonly<Record<Kind, number>> = { owned: 0, ordered: 1, wished: 2 };

/** One id an import or the top-up asks for, with the member's status for it. */
export interface DemandAsk {
  id: string;
  kind: Kind;
}

export class DemandConfigError extends Error {
  constructor() {
    super(`DEMAND_DAILY_QUOTA is not a whole number from 0 to ${MAX_DEMAND_DAILY_QUOTA}`);
    this.name = 'DemandConfigError';
  }
}

/** DEMAND_DAILY_QUOTA: unset or blank = 2,000; otherwise plain digits, 0 to 20,000. Anything else throws (read at boot). */
export function demandDailyQuota(env: Record<string, string | undefined>): number {
  const raw = (env['DEMAND_DAILY_QUOTA'] ?? '').trim();
  if (raw === '') return DEFAULT_DEMAND_DAILY_QUOTA;
  if (!/^[0-9]{1,5}$/.test(raw) || Number(raw) > MAX_DEMAND_DAILY_QUOTA) throw new DemandConfigError();
  return Number(raw);
}

/** The member's UTC day: `$2`, or the database's own day when the caller passes null. */
const DAY = "coalesce($2::date, (now() AT TIME ZONE 'UTC')::date)";

/**
 * Record `asks` for the member: see the head of this file. Ids off DEMAND_ID_SHAPE are dropped; an id
 * asked twice counts once, at its lower class. `quota` is the day's bound (DEMAND_DAILY_QUOTA). `day`
 * (YYYY-MM-DD) stands in for the database's UTC day (the daily top-up's injected clock); `markDay`
 * writes the day's quota row even when nothing was added, so a member is topped up at most once a day.
 * Returns how many ids it added.
 */
export async function recordDemand(
  tx: SqlClient,
  userId: string,
  asks: readonly DemandAsk[],
  quota: number,
  day: string | null = null,
  markDay = false,
): Promise<number> {
  const priority = new Map<string, number>();
  // Array.prototype.sort is stable: line order holds within a class.
  for (const a of [...asks].sort((x, y) => DEMAND_PRIORITY[x.kind] - DEMAND_PRIORITY[y.kind])) {
    if (DEMAND_ID_SHAPE.test(a.id) && !priority.has(a.id)) priority.set(a.id, DEMAND_PRIORITY[a.kind]);
  }
  const want = [...priority.keys()];
  if (want.length === 0 && !markDay) return 0;
  await tx.query(`DELETE FROM import_demand_quota WHERE user_id = $1 AND day < ${DAY} - 1`, [userId, day]);
  const used = (await tx.query<{ released: number }>(`SELECT released FROM import_demand_quota WHERE user_id = $1 AND day = ${DAY}`, [userId, day])).rows[0]?.released ?? 0;
  const known = new Set((await tx.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [want])).rows.map((r) => r.mfc_id));
  const fresh = want.filter((id) => !known.has(id)).slice(0, Math.max(0, quota - used));
  const ids = [...known, ...fresh];
  // xmax = 0 marks a row this statement inserted; a row another import inserted first is touched, not counted.
  const { rows } = await tx.query<{ inserted: boolean }>(
    `INSERT INTO mfc_demand (mfc_id, priority) SELECT t.id, t.p FROM unnest($1::text[], $2::smallint[]) AS t(id, p) ORDER BY t.id
     ON CONFLICT (mfc_id) DO UPDATE SET last_requested_on = greatest(mfc_demand.last_requested_on, EXCLUDED.last_requested_on),
                                        priority = least(mfc_demand.priority, EXCLUDED.priority)
       WHERE mfc_demand.last_requested_on < EXCLUDED.last_requested_on OR mfc_demand.priority > EXCLUDED.priority
     RETURNING (xmax = 0) AS inserted`,
    [ids, ids.map((id) => priority.get(id)!)],
  );
  const added = rows.filter((r) => r.inserted).length;
  if (added === 0 && !markDay) return 0;
  await tx.query(
    `INSERT INTO import_demand_quota (user_id, day, released) VALUES ($1, ${DAY}, $3)
     ON CONFLICT (user_id, day) DO UPDATE SET released = import_demand_quota.released + EXCLUDED.released`,
    [userId, day, added],
  );
  return added;
}
