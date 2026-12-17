// IMPORT-FILL U3-4: KNOWN IDS (migrations/0013_mfc_known.sql). The MFC ids the coordinator has seen the
// spine resolve to a real head R, kept so that INV-K holds: before any device can hold card R for a
// placeholder ph(N) the member holds, mfc_known holds N -> R (the migration's header says who writes it).
//
// WHAT IS RECORDED: only a pair (N, R) whose placeholder ph(N) the member holds as a ROW BASE
// (import_row_base: user, N, head ph(N)), checked in the same statement. An id a caller merely names
// (a forged ph(M), an exact-match lookup of an id they never imported) is never recorded. R must be a
// real head: never of the placeholder format (PH_FORMAT, the very pattern of 0013's CHECK, so the code
// and the CHECK cannot disagree; CHAL1 N1). The demand sweep (U3-5, recordKnownDemand below) has no
// member: it records a pair whose N is in mfc_demand, which only ever holds ids recorded from some
// member's placeholder row base.
//
// HOW: ONE statement, on the caller's client, never inside a transaction that writes a member's rows
// (0013's header). A pair whose row already names that head never reaches the upsert, so a repeat
// writes no row version and takes no row lock (no xmax: CHAL1 S2); only a new id or a moved head is
// written. Two writers racing on the same new id: one inserts, the other meets it in ON CONFLICT and
// writes nothing (that row lock is the only trace). Rows in mfc_id order, so writers lock in one order.
import type { SqlClient } from '../sync/store.js';
import { DEMAND_ID_SHAPE } from './demand.js';
import { PH_FORMAT, PH_HIGH, PH_LOW, isPlaceholderOf, ph } from './placeholder.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Whether `s` is a lowercase dashed uuid, the shape every member id and head id takes. */
export const isUuid = (s: string): boolean => UUID.test(s);

const RECORD = `INSERT INTO mfc_known AS k (mfc_id, head_id)
  SELECT x.id, x.head::uuid
    FROM unnest($2::text[], $3::text[], $4::text[]) AS x(id, head, ph)
   WHERE EXISTS (SELECT 1 FROM import_row_base b WHERE b.user_id = $1::uuid AND b.mfc_id = x.id AND b.head_id = x.ph::uuid)
     AND NOT EXISTS (SELECT 1 FROM mfc_known s WHERE s.mfc_id = x.id AND s.head_id = x.head::uuid)
   ORDER BY x.id
  ON CONFLICT (mfc_id) DO UPDATE SET head_id = EXCLUDED.head_id WHERE k.head_id IS DISTINCT FROM EXCLUDED.head_id
  RETURNING 1`;

// U3-5: the demand sweep's writer (./demand-close.ts). Its ids come from mfc_demand, never from a
// caller: every row there was recorded from some member's placeholder row base (./demand.ts), so
// "some member held ph(N)" is checked as "N is in mfc_demand" (a primary-key probe). Matching
// import_row_base by id across members would scan that table: it has no index without the member.
const RECORD_DEMAND = `INSERT INTO mfc_known AS k (mfc_id, head_id)
  SELECT x.id, x.head::uuid
    FROM unnest($1::text[], $2::text[]) AS x(id, head)
   WHERE EXISTS (SELECT 1 FROM mfc_demand d WHERE d.mfc_id = x.id)
     AND NOT EXISTS (SELECT 1 FROM mfc_known s WHERE s.mfc_id = x.id AND s.head_id = x.head::uuid)
   ORDER BY x.id
  ON CONFLICT (mfc_id) DO UPDATE SET head_id = EXCLUDED.head_id WHERE k.head_id IS DISTINCT FROM EXCLUDED.head_id
  RETURNING 1`;

/** The pairs worth writing, by id: on shape, a real head, the first head an id is named with. */
function realPairs(pairs: Iterable<readonly [string, string]>): { ids: string[]; heads: string[] } {
  const heads = new Map<string, string>();
  for (const [id, head] of pairs) {
    if (!heads.has(id) && DEMAND_ID_SHAPE.test(id) && isUuid(head) && !PH_FORMAT.test(head)) heads.set(id, head);
  }
  const ids = [...heads.keys()].sort();
  return { ids, heads: ids.map((id) => heads.get(id)!) };
}

/**
 * Record N -> R for each pair (MFC id N, real head R) whose ph(N) the member holds as a row base: see
 * the head of this file. Pairs off shape are dropped; an id named twice keeps its first head. No pair
 * left, or a member id that is no uuid: no query. Returns the rows written.
 */
export async function recordKnown(db: SqlClient, userId: string, pairs: Iterable<readonly [string, string]>): Promise<number> {
  const { ids, heads } = realPairs(pairs);
  if (ids.length === 0 || !isUuid(userId)) return 0;
  const { rows } = await db.query(RECORD, [userId, ids, heads, ids.map((id) => ph('mfc', id))]);
  return rows.length;
}

/**
 * Record N -> R for each pair whose N is in mfc_demand (the demand sweep, no member): the same
 * filtering, the same one statement in id order, the same "a repeat writes nothing". Returns the rows written.
 */
export async function recordKnownDemand(db: SqlClient, pairs: Iterable<readonly [string, string]>): Promise<number> {
  const { ids, heads } = realPairs(pairs);
  if (ids.length === 0) return 0;
  const { rows } = await db.query(RECORD_DEMAND, [ids, heads]);
  return rows.length;
}

/** The head mfc_known names for each of `ids` it holds. */
export async function knownHeads(db: SqlClient, ids: readonly string[]): Promise<Map<string, string>> {
  const { rows } = await db.query<{ mfc_id: string; head_id: string }>('SELECT mfc_id, head_id::text AS head_id FROM mfc_known WHERE mfc_id = ANY($1::text[])', [ids]);
  return new Map(rows.map((r) => [r.mfc_id, r.head_id]));
}

/**
 * For each real head R among `heads`: the member's placeholder row bases ph(N) whose N mfc_known
 * resolves to R. Push reads it to place a late edit made under R on ph(N)'s figure.
 */
export async function placeholdersOfKnown(db: SqlClient, userId: string, heads: readonly string[]): Promise<Map<string, string[]>> {
  const real = [...new Set(heads)].filter((hd) => isUuid(hd) && !PH_FORMAT.test(hd));
  if (real.length === 0) return new Map();
  const { rows } = await db.query<{ real: string; ph: string; mfc_id: string }>(
    `SELECT k.head_id::text AS real, b.head_id::text AS ph, b.mfc_id FROM mfc_known k
       JOIN import_row_base b ON b.user_id = $1 AND b.mfc_id = k.mfc_id
      WHERE k.head_id = ANY($2::uuid[]) AND b.head_id BETWEEN $3::uuid AND $4::uuid
      ORDER BY b.head_id`,
    [userId, real, PH_LOW, PH_HIGH],
  );
  const out = new Map<string, string[]>();
  for (const r of rows) if (isPlaceholderOf(r.ph, r.mfc_id)) out.set(r.real, [...(out.get(r.real) ?? []), r.ph]);
  return out;
}
