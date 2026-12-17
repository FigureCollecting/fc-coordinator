// IMPORT-FILL U3-5: CLOSE-FIRST and RETRIES, the first step of the API's demand sweep
// (./demand-topup.ts sweepDemand runs it before the daily top-up). The dispatch CronJob cannot reach
// the spine (fc-infra egress: the scraper, pg-spine and DNS only), so the API closes what the spine
// already knows before the CronJob can send it, and moves sent rows on.
//
// ONE STEP:
//   - LOOK UP, outside any transaction and lock but the sweep's own session lock:
//       the next 2 hours of the dispatch pick (2 x DEMAND_DISPATCH_PER_HOUR rows, the CronJob's own
//       PICK, so exactly what it sends next);
//       the sent rows past 6 hours, newest first, at most CLOSE_RECENT_CAP (a row is looked at on
//       every sweep until newer ones push it out, and again when it falls due);
//       the sent rows whose next send or end is DUE, oldest first, at most CLOSE_DUE_CAP.
//     All of them in one resolveMfcIds call (200 refs a GetProducts).
//   - DUE (dispatched_at is the dispatch run's clock, 0011): send 1 + 7 days, send 2 + 23 days (day 30
//     from send 1), send 3 + 7 days. MAX_SENDS = 3.
//   - WRITE, in ONE short transaction under the dispatch run's own lock (DISPATCH_LOCK_KEY, a bounded
//     wait), so it never lands between a run's pick and its stamps:
//       mfc_known: N -> R for every id the spine knows (../import/known.ts recordKnownDemand);
//       known -> 'resolved' (pending or dispatched); due and unknown -> 'pending' below MAX_SENDS
//       sends, 'exhausted' at it. One UPDATE; a row another transaction holds is skipped (the next
//       sweep takes it), every condition re-checked on the locked row.
//     A retried row keeps its day and class, so the pick takes it at its old place: it waited already.
//   - A retry is looked up IN THE SAME STEP before it goes back to the pick, so a row the spine knows
//     never returns to it (E1). A row the spine learns between the lookup and a send is sent once more:
//     the only window, as long as one sweep.
//   - It writes nothing a member owns, no instant and no date: only mfc_demand.state and mfc_known.
//   - Fails whole: the spine down or unreadable ('spine_unavailable'), the dispatch lock held past the
//     wait ('busy'), any database fault ('failed'): nothing is written, the next sweep tries again.
//
// WHAT THE APP CAN LEARN: an id stays a placeholder whatever its state; 'exhausted' is where "MFC no
// longer lists this entry" would come from (a later fc-mobile unit; no api-contract field today).
import type { SpineCatalog } from '../connect/catalog.js';
import { LOCK_NOT_AVAILABLE, boundLockWaits, transaction, type SqlClient, type SyncPool } from '../sync/store.js';
import { DISPATCH_LOCK_KEY, PICK } from './demand-dispatch.js';
import { recordKnownDemand } from './known.js';
import { resolveMfcIds } from './resolve.js';

/** Ids the dispatch CronJob sends an hour (fc-infra: 4 runs x DEMAND_PER_RUN 100). */
export const DEFAULT_DISPATCH_PER_HOUR = 400;
/** The most DEMAND_DISPATCH_PER_HOUR may name: 12 runs x MAX_DEMAND_PER_RUN 100 (PLAN-3 step 2). */
export const MAX_DISPATCH_PER_HOUR = 1_200;
/** Sends an id gets before it is exhausted: day 0, 7 and 30. */
export const MAX_SENDS = 3;
/** Sent rows past 6 hours looked up a sweep, newest first. */
export const CLOSE_RECENT_CAP = 1_000;
/** Due rows a sweep moves on, oldest first. */
export const CLOSE_DUE_CAP = 1_000;
/** How long the step waits for a dispatch run to let go of its lock (a run of 100 POSTs takes seconds). */
export const DEFAULT_DISPATCH_LOCK_WAIT_MS = 15_000;

export class DispatchRateConfigError extends Error {
  constructor() {
    super(`DEMAND_DISPATCH_PER_HOUR is not a whole number from 0 to ${MAX_DISPATCH_PER_HOUR}`);
    this.name = 'DispatchRateConfigError';
  }
}

/** DEMAND_DISPATCH_PER_HOUR: unset or blank = 400; otherwise plain digits, 0 to 1,200 (0: no lookahead, no extra release). Read at boot. */
export function dispatchPerHour(env: Record<string, string | undefined>): number {
  const raw = (env['DEMAND_DISPATCH_PER_HOUR'] ?? '').trim();
  if (raw === '') return DEFAULT_DISPATCH_PER_HOUR;
  if (!/^[0-9]{1,4}$/.test(raw) || Number(raw) > MAX_DISPATCH_PER_HOUR) throw new DispatchRateConfigError();
  return Number(raw);
}

// The due rule, on a row of mfc_demand `d` at the clock $1. The leading range lets
// mfc_demand_dispatched_idx (0014) bound the scan; a second send waits 23 days, not 7.
const DUE_ON = (d: string) => `${d}.state = 'dispatched' AND ${d}.dispatched_at < $1::timestamptz - interval '7 days'
   AND (${d}.dispatches <> 2 OR ${d}.dispatched_at < $1::timestamptz - interval '23 days')`;
/** The due rows, oldest first. $1 the clock, $2 the cap. */
export const DUE = `SELECT d.mfc_id FROM mfc_demand d WHERE ${DUE_ON('d')} ORDER BY d.dispatched_at, d.mfc_id LIMIT $2`;
/** The sent rows past 6 hours, newest first. $1 the clock, $2 the cap. */
export const RECENT = `SELECT mfc_id FROM mfc_demand WHERE state = 'dispatched' AND dispatched_at < $1::timestamptz - interval '6 hours'
  ORDER BY dispatched_at DESC, mfc_id DESC LIMIT $2`;
/**
 * The one write: $1 the clock, $2 the ids the spine knows, $3 the due ids it does not. Rows found by
 * primary key (one ANY over both lists, so the plan is an index scan, never a scan of the table).
 * SKIP LOCKED: a row another transaction holds (an import's recordDemand) is left for the next sweep,
 * so the step never waits on a row while it holds the dispatch lock and the rows before it (CHAL1 S1).
 * Never waiting on a row, it cannot be part of a deadlock, so no lock order is needed.
 */
export const CLOSE = `WITH t AS (
    SELECT d.mfc_id,
           CASE WHEN d.mfc_id = ANY($2::text[]) THEN 'resolved' WHEN d.dispatches >= ${MAX_SENDS} THEN 'exhausted' ELSE 'pending' END AS next
      FROM mfc_demand d
     WHERE d.mfc_id = ANY($2::text[] || $3::text[])
       AND ((d.mfc_id = ANY($2::text[]) AND d.state IN ('pending', 'dispatched'))
         OR (d.mfc_id = ANY($3::text[]) AND ${DUE_ON('d')}))
       FOR UPDATE SKIP LOCKED)
  UPDATE mfc_demand d SET state = t.next FROM t WHERE d.mfc_id = t.mfc_id RETURNING t.next`;

export interface CloseCounts {
  /** 'off' = the sweep v2 is not configured (tests of the pre-U3-5 sweep). */
  close: 'off' | 'done' | 'spine_unavailable' | 'busy' | 'failed';
  close_looked_up: number;
  closed: number;
  retried: number;
  exhausted: number;
}

export interface CloseDeps {
  db: SyncPool;
  spineRead: SpineCatalog | null;
  perHour: number;
  now: Date;
  lockWaitMs: number;
}

/** The step's outcome and the error behind a failure (logged by the sweep by name and SQLSTATE only). */
export async function closeDemand(client: SqlClient, deps: CloseDeps): Promise<{ counts: CloseCounts; cause?: unknown }> {
  const counts: CloseCounts = { close: 'done', close_looked_up: 0, closed: 0, retried: 0, exhausted: 0 };
  const at = deps.now.toISOString();
  let due: string[];
  let lookup: string[];
  try {
    const ahead = deps.perHour === 0 ? [] : (await client.query<{ mfc_id: string }>(PICK, [2 * deps.perHour])).rows.map((r) => r.mfc_id);
    due = (await client.query<{ mfc_id: string }>(DUE, [at, CLOSE_DUE_CAP])).rows.map((r) => r.mfc_id);
    const recent = (await client.query<{ mfc_id: string }>(RECENT, [at, CLOSE_RECENT_CAP])).rows.map((r) => r.mfc_id);
    lookup = [...new Set([...ahead, ...due, ...recent])];
  } catch (err) {
    return { counts: { ...counts, close: 'failed' }, cause: err };
  }
  let heads: Map<string, string>;
  try {
    heads = await resolveMfcIds(deps.spineRead, lookup, at);
  } catch (err) {
    return { counts: { ...counts, close: 'spine_unavailable' }, cause: err };
  }
  counts.close_looked_up = lookup.length;
  const knownIds = lookup.filter((id) => heads.has(id));
  const unknownDue = due.filter((id) => !heads.has(id));
  if (knownIds.length === 0 && unknownDue.length === 0) return { counts };
  try {
    const moved = await transaction(deps.db, async (tx) => {
      await boundLockWaits(tx, deps.lockWaitMs);
      await tx.query('SELECT pg_advisory_xact_lock($1)', [DISPATCH_LOCK_KEY]);
      await recordKnownDemand(tx, knownIds.map((id) => [id, heads.get(id)!] as const));
      return (await tx.query<{ next: string }>(CLOSE, [at, knownIds, unknownDue])).rows;
    });
    for (const { next } of moved) {
      if (next === 'resolved') counts.closed += 1;
      else if (next === 'exhausted') counts.exhausted += 1;
      else counts.retried += 1;
    }
    return { counts };
  } catch (err) {
    // A wait past lockWaitMs on the run's lock is 'busy' (CLOSE skips held rows; mfc_known's writers are single statements).
    return { counts: { ...counts, close: (err as { code?: unknown }).code === LOCK_NOT_AVAILABLE ? 'busy' : 'failed' }, cause: err };
  }
}
