// IMPORT-FILL unit 1: the import records the MFC ids the spine does not know yet, so the dispatch CLI
// (./demand-dispatch.ts) can ask the scraper to fetch them. migrations/0011_mfc_demand.sql.
//
// Inside the import's transaction, under the user's lock, after every other write: a failure here
// rolls the whole import back, and nothing in the import's answer depends on it. The daily top-up
// (./demand-topup.ts) records through the same function, under the same lock.
//
// WHAT IS RECORDED (unit 2A, ./placeholder.ts decideRows): the ids of the placeholders this import
// created and of the kept placeholders the spine still does not resolve, in export line order. A
// no_product row with a REAL row base (an id an earlier import settled and the spine no longer
// resolves is a merge or an outage, not a new item) is never one. Only ids with the dispatchable
// shape (1 to 16 digits) are recorded.
//
// NO MEMBER: mfc_demand holds the id and the UTC DATES it was asked for, never an instant the import
// also stamps (that would join it to import_run; 0011 states what a day still allows). Two members
// asking for one id make one row; a repeat never re-arms a row (it moves last_requested_on to today at
// most once a UTC day, nothing else).
//
// BOUNDED: a member adds at most DEMAND_DAILY_QUOTA NEW ids a UTC day (import_demand_quota counts
// them); ids already in mfc_demand cost nothing. The rest of an export is not stored: the member's
// placeholder row bases are what the daily top-up reads.
//
// LOCK ORDER: one INSERT, its rows in id order, so two members' imports that share ids take the row
// locks in the same order and cannot deadlock. A wait behind another import's uncommitted row is
// bounded by the import's lock_timeout, and that import answers UNAVAILABLE (retry is safe).
import type { SqlClient } from '../sync/store.js';

/** NEW ids one member's imports may add to mfc_demand per UTC day (0011's CHECK holds the same bound). */
export const DEMAND_DAILY_QUOTA = 500;
/** The ids the dispatch URL takes: the CHECK on mfc_demand.mfc_id, and the CLI's URL shape. */
export const DEMAND_ID_SHAPE = /^[1-9][0-9]{0,15}$/;

/** The member's UTC day: `$2`, or the database's own day when the caller passes null. */
const DAY = "coalesce($2::date, (now() AT TIME ZONE 'UTC')::date)";

/**
 * Record `ids` (in export line order) for the member: see the head of this file. Ids off
 * DEMAND_ID_SHAPE are dropped. `day` (YYYY-MM-DD) stands in for the database's UTC day (the daily
 * top-up's injected clock); `markDay` writes the day's quota row even when nothing was added, so a
 * member is topped up at most once a day. Returns how many ids it added.
 */
export async function recordDemand(tx: SqlClient, userId: string, ids: readonly string[], day: string | null = null, markDay = false): Promise<number> {
  const want = ids.filter((id) => DEMAND_ID_SHAPE.test(id));
  if (want.length === 0 && !markDay) return 0;
  await tx.query(`DELETE FROM import_demand_quota WHERE user_id = $1 AND day < ${DAY} - 1`, [userId, day]);
  const used = (await tx.query<{ released: number }>(`SELECT released FROM import_demand_quota WHERE user_id = $1 AND day = ${DAY}`, [userId, day])).rows[0]?.released ?? 0;
  const known = new Set((await tx.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [want])).rows.map((r) => r.mfc_id));
  const fresh = want.filter((id) => !known.has(id)).slice(0, Math.max(0, DEMAND_DAILY_QUOTA - used));
  // xmax = 0 marks a row this statement inserted; a row another import inserted first is touched, not counted.
  const { rows } = await tx.query<{ inserted: boolean }>(
    `INSERT INTO mfc_demand (mfc_id) SELECT id FROM unnest($1::text[]) AS id ORDER BY id
     ON CONFLICT (mfc_id) DO UPDATE SET last_requested_on = EXCLUDED.last_requested_on
       WHERE mfc_demand.last_requested_on < EXCLUDED.last_requested_on
     RETURNING (xmax = 0) AS inserted`,
    [[...known, ...fresh]],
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
