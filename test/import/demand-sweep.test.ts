// IMPORT-FILL U3-5: the sweep v2 (src/import/demand-close.ts and the extra release in
// src/import/demand-topup.ts). Close-first, retries at 7 and 30 days then exhausted, and the
// work-conserving release, on a SIMULATED clock: the sweep reads its clock from deps.now and the
// dispatch run's stamp is moved to that clock after each send. Real migrated Postgres, a fake
// SpineRead, the real dispatch run with an injected POST. Never prod; nothing reaches a scraper.
// The 8,000-row and 100,000-row cases are in test/import/placeholder-budget.test.ts.
import { randomUUID } from 'node:crypto';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CLOSE_DUE_CAP,
  CLOSE_RECENT_CAP,
  DEFAULT_DISPATCH_PER_HOUR,
  DispatchRateConfigError,
  MAX_DISPATCH_PER_HOUR,
  MAX_SENDS,
  dispatchPerHour,
} from '../../src/import/demand-close.js';
import { DISPATCH_LOCK_KEY, PICK, dispatchDemand, type DispatchConfig } from '../../src/import/demand-dispatch.js';
import { MAX_DEMAND_DAILY_QUOTA, recordDemand } from '../../src/import/demand.js';
import { FULL, SWEEP_DAY, TOPUP_LOCK_KEY, sweepDemand, type TopupCounts, type TopupDeps } from '../../src/import/demand-topup.js';
import { recordKnownDemand } from '../../src/import/known.js';
import { ph } from '../../src/import/placeholder.js';
import { IMPORT_LOCK_TIMEOUT_MS } from '../../src/import/service.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { boundLockWaits, lockUser, transaction } from '../../src/sync/store.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';

/** The PICK of the live CronJob image, fc-coordinator 09fcf37 src/import/demand-dispatch.ts:119, byte for byte (E7). */
const OLD_PICK_09FCF37 = "SELECT mfc_id FROM mfc_demand WHERE state = 'pending' ORDER BY first_requested_on + 2 * priority, mfc_id LIMIT $1";

const HOUR = 3_600_000;
const DAY_MS = 86_400_000;
const Q = 100;

let db: SyncDatabase;
let spine: FakeSpineRead;
let spineRead: SpineReadClient;
/** Ids the fake spine resolves, and to which head. */
const known = new Map<string, string>();
let spineDown = false;
let spineCalls = 0;
const asked: string[] = [];
/** Lookups naming one of these ids call onSlow, then wait for `release` to resolve. */
let slowIds = new Set<string>();
let onSlow: () => void = () => {};
let release: Promise<void> = Promise.resolve();

const headOf = (id: string) => `00000000-0000-4000-8000-${id.padStart(12, '0')}`;

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: async ({ request }) => {
      spineCalls += 1;
      if (spineDown) throw new ConnectError('down', Code.Unavailable);
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      asked.push(...ids);
      if (ids.some((id) => slowIds.has(id))) {
        onSlow();
        await release;
      }
      const hits = ids.filter((i) => known.has(i));
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: hits.map((id) => ({ productId: known.get(id)!, requestedAs: [{ sourceItem: { site: 'mfc', nativeId: id } }] })),
          unresolved: ids.filter((i) => !known.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })),
          coverage: {},
        }),
        nextPageToken: '',
      });
    },
  });
  spineRead = new SpineReadClient(spine.baseUrl);
}, 240_000);

afterAll(async () => {
  await spine?.close();
  await db?.close();
});

const lines: { level: string; obj: Record<string, unknown> }[] = [];
const log = {
  info: (obj: object) => lines.push({ level: 'info', obj: obj as Record<string, unknown> }),
  warn: (obj: object) => lines.push({ level: 'warn', obj: obj as Record<string, unknown> }),
  error: (obj: object) => lines.push({ level: 'error', obj: obj as Record<string, unknown> }),
};

/** The simulated clock: future dates, so the dispatch run's PURGE (real yesterday) never removes a simulated day's quota row. */
let sim = new Date('2031-03-01T00:00:00Z');
const simDay = () => sim.toISOString().slice(0, 10);
const advance = (ms: number) => {
  sim = new Date(sim.getTime() + ms);
};
const deps = (over: Partial<TopupDeps> = {}): TopupDeps => ({
  db: db.app,
  spineRead,
  log,
  lockTimeoutMs: 2_000,
  quota: Q,
  dispatchPerHour: 100,
  now: () => sim,
  day: () => simDay(),
  ...over,
});
const sweep = (over: Partial<TopupDeps> = {}): Promise<TopupCounts> => sweepDemand(deps(over));

let next = 9_100_000;
const ids = (n: number) => Array.from({ length: n }, () => String((next += 1)));

beforeEach(async () => {
  await db.admin.query('DELETE FROM mfc_demand');
  await db.admin.query('DELETE FROM mfc_known');
  await db.admin.query('DELETE FROM import_demand_quota');
  await db.admin.query('DELETE FROM import_row_base');
  known.clear();
  spineDown = false;
  spineCalls = 0;
  asked.length = 0;
  lines.length = 0;
  slowIds = new Set();
  onSlow = () => {};
  release = Promise.resolve();
  sim = new Date('2031-03-01T00:00:00Z');
});

type Kind = 'owned' | 'ordered' | 'wished';
/** A member holding placeholder row bases for `list` (import 1), each with its kind (default owned). */
async function seedMember(list: readonly string[], kinds: readonly Kind[] = [], userId = randomUUID()): Promise<string> {
  await db.admin.query('INSERT INTO app_user (id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  await db.admin.query(
    `INSERT INTO import_row_base (user_id, mfc_id, head_id, kind, count, fields, import_number)
     SELECT $1, t.id, t.head, t.kind, 1, '{}'::jsonb, 1 FROM unnest($2::text[], $3::uuid[], $4::text[]) AS t(id, head, kind)`,
    [userId, list, list.map((id) => ph('mfc', id)), list.map((_, i) => kinds[i] ?? 'owned')],
  );
  return userId;
}
interface Row {
  state?: 'pending' | 'dispatched' | 'resolved' | 'exhausted';
  dispatches?: number;
  /** dispatched_at = sim minus this many ms. */
  sentAgo?: number;
}
async function seedDemand(list: readonly string[], row: Row = {}): Promise<void> {
  const state = row.state ?? 'pending';
  const at = row.sentAgo === undefined ? null : new Date(sim.getTime() - row.sentAgo).toISOString();
  await db.admin.query(
    `INSERT INTO mfc_demand (mfc_id, state, dispatches, dispatched_at) SELECT t.id, $2, $3, $4::timestamptz FROM unnest($1::text[]) AS t(id)`,
    [list, state, row.dispatches ?? (state === 'pending' ? 0 : 1), at],
  );
}
async function states(list: readonly string[]): Promise<Record<string, string>> {
  const { rows } = await db.admin.query<{ mfc_id: string; state: string }>('SELECT mfc_id, state FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [list]);
  return Object.fromEntries(rows.map((r) => [r.mfc_id, r.state]));
}
async function rowOf(id: string): Promise<{ state: string; dispatches: number }> {
  return (await db.admin.query<{ state: string; dispatches: number }>('SELECT state, dispatches FROM mfc_demand WHERE mfc_id = $1', [id])).rows[0]!;
}
async function snapshot(): Promise<string> {
  const d = await db.admin.query('SELECT mfc_id, state, dispatches, dispatched_at, first_requested_on, last_requested_on, priority FROM mfc_demand ORDER BY mfc_id');
  const k = await db.admin.query('SELECT mfc_id, head_id FROM mfc_known ORDER BY mfc_id');
  const q = await db.admin.query('SELECT user_id, day, released FROM import_demand_quota ORDER BY user_id, day');
  return JSON.stringify([d.rows, k.rows, q.rows]);
}
async function knownRows(): Promise<Record<string, string>> {
  const { rows } = await db.admin.query<{ mfc_id: string; head_id: string }>('SELECT mfc_id, head_id::text AS head_id FROM mfc_known');
  return Object.fromEntries(rows.map((r) => [r.mfc_id, r.head_id]));
}
async function markFull(userId: string, released: number): Promise<void> {
  await db.admin.query('INSERT INTO import_demand_quota (user_id, day, released) VALUES ($1, $2::date, $3)', [userId, simDay(), released]);
}
async function queuedOf(list: readonly string[]): Promise<string[]> {
  return (await db.admin.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_demand WHERE mfc_id = ANY($1::text[]) ORDER BY mfc_id', [list])).rows.map((r) => r.mfc_id);
}

const CFG: DispatchConfig = { scrapeUrl: 'http://127.0.0.1:9/ingest/scrape', perRun: 100, timeoutMs: 1_000 };
const posted: string[] = [];
/** One dispatch run (the real CronJob body, an injected POST that accepts all), its stamp moved to the simulated clock. `learn` = the spine learns each id sent. */
async function send(perRun = 100, learn: (id: string) => boolean = () => false): Promise<string[]> {
  const sent: string[] = [];
  await dispatchDemand(db.app, { ...CFG, perRun }, async (_c, url) => {
    const id = url.slice(url.lastIndexOf('/') + 1);
    sent.push(id);
    posted.push(id);
    if (learn(id)) known.set(id, headOf(id));
    return 202;
  });
  await db.admin.query('UPDATE mfc_demand SET dispatched_at = $2::timestamptz WHERE mfc_id = ANY($1::text[])', [sent, sim.toISOString()]);
  return sent;
}

describe('the knob', () => {
  it('DEMAND_DISPATCH_PER_HOUR: default 400 (the live 4 runs x 100), 0 to 1,200, anything else throws', () => {
    expect(DEFAULT_DISPATCH_PER_HOUR).toBe(400);
    expect(MAX_DISPATCH_PER_HOUR).toBe(1_200);
    expect(dispatchPerHour({})).toBe(400);
    expect(dispatchPerHour({ DEMAND_DISPATCH_PER_HOUR: ' ' })).toBe(400);
    expect(dispatchPerHour({ DEMAND_DISPATCH_PER_HOUR: '0' })).toBe(0);
    expect(dispatchPerHour({ DEMAND_DISPATCH_PER_HOUR: ' 1200 ' })).toBe(1_200);
    for (const bad of ['1201', '-1', '1e3', '12.5', 'x', '00000001']) expect(() => dispatchPerHour({ DEMAND_DISPATCH_PER_HOUR: bad }), bad).toThrow(DispatchRateConfigError);
  });
  it('three sends at most', () => {
    expect(MAX_SENDS).toBe(3);
  });
});

describe('E1: close-first', () => {
  it('a pending id the spine learned is closed before any send, a sent one past 6 h too, recorded in mfc_known; the next run never sends it', async () => {
    const [a, b, c, d, e] = ids(5) as [string, string, string, string, string];
    await seedMember([a, c, d]);
    await seedDemand([a, b]);
    await seedDemand([c, e], { state: 'dispatched', sentAgo: 7 * HOUR });
    await seedDemand([d], { state: 'dispatched', sentAgo: 2 * HOUR });
    for (const id of [a, c, d]) known.set(id, headOf(id));
    const counts = await sweep();
    expect(counts).toMatchObject({ close: 'done', closed: 2, retried: 0, exhausted: 0 });
    // d was sent 2 h ago: not looked at yet (the scraper may still hold it).
    expect(await states([a, b, c, d, e])).toEqual({ [a]: 'resolved', [b]: 'pending', [c]: 'resolved', [d]: 'dispatched', [e]: 'dispatched' });
    expect(await knownRows()).toEqual({ [a]: headOf(a), [c]: headOf(c) });
    posted.length = 0;
    await send();
    expect(posted).toEqual([b]);
  });

  it('looks ahead 2 hours of dispatch only: at 2 an hour, the 5th pending pick is not looked up this sweep', async () => {
    const list = ids(6);
    await seedDemand(list);
    for (const id of list) known.set(id, headOf(id));
    const counts = await sweep({ dispatchPerHour: 2 });
    expect(counts.close_looked_up).toBe(4);
    expect(Object.values(await states(list))).toEqual(['resolved', 'resolved', 'resolved', 'resolved', 'pending', 'pending']);
  });

  it('a retry is looked up before it goes back to the pick: one the spine learned meanwhile is closed, never re-sent', async () => {
    const [a, b] = ids(2) as [string, string];
    await seedDemand([a, b], { state: 'dispatched', sentAgo: 8 * DAY_MS });
    known.set(a, headOf(a));
    expect(await sweep({ dispatchPerHour: 0 })).toMatchObject({ closed: 1, retried: 1 });
    expect(await states([a, b])).toEqual({ [a]: 'resolved', [b]: 'pending' });
  });

  it('with no injected clock it reads the real one: a row sent 7 h ago (real time) is closed', async () => {
    const [a] = ids(1) as [string];
    await db.admin.query("INSERT INTO mfc_demand (mfc_id, state, dispatches, dispatched_at) VALUES ($1, 'dispatched', 1, now() - interval '7 hours')", [a]);
    known.set(a, headOf(a));
    expect(await sweep({ now: undefined, day: undefined })).toMatchObject({ close: 'done', closed: 1 });
  });

  it('mfc_known is written only for an id in mfc_demand, with a real head; a repeat writes nothing', async () => {
    const [a, b] = ids(2) as [string, string];
    await seedDemand([a]);
    const tx = await db.app.connect();
    try {
      expect(await recordKnownDemand(tx, [[a, headOf(a)], [b, headOf(b)], ['0bad', headOf('1')]])).toBe(1);
      expect(await recordKnownDemand(tx, [[a, headOf(a)]])).toBe(0);
      expect(await recordKnownDemand(tx, [[a, ph('mfc', a)]])).toBe(0);
      expect(await recordKnownDemand(tx, [])).toBe(0);
    } finally {
      tx.release();
    }
    expect(await knownRows()).toEqual({ [a]: headOf(a) });
  });

  it('mfc_known is written in id order whatever join the planner picks, so its writers lock rows in one order (CHAL1 S5 K2)', async () => {
    const list = ids(300);
    // A large mfc_demand, no nested loop or merge join, and a tiny work_mem: the hash join on mfc_demand
    // runs in batches and returns the pairs batch by batch, not in the order they were given.
    await seedDemand(list);
    await db.admin.query("INSERT INTO mfc_demand (mfc_id, state, dispatches) SELECT g::text, 'pending', 0 FROM generate_series(1, 50000) g");
    await db.admin.query('ANALYZE mfc_demand');
    const written = await transaction(db.app, async (tx) => {
      await tx.query('SET LOCAL enable_nestloop = off');
      await tx.query('SET LOCAL enable_mergejoin = off');
      await tx.query("SET LOCAL work_mem = '64kB'");
      expect(await recordKnownDemand(tx, list.map((id) => [id, headOf(id)] as const))).toBe(300);
      // Insert order is heap order within the one transaction.
      return (await tx.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_known WHERE mfc_id = ANY($1::text[]) ORDER BY ctid', [list])).rows.map((r) => r.mfc_id);
    });
    expect(written).toEqual([...list].sort());
  });
});

describe('E2: at most 3 sends, at 0, 7 and 30 days, then exhausted', () => {
  it('one id MFC never serves: sent at day 0, 7 and 30, exhausted 7 days after the 3rd, and never sent again', async () => {
    const [id] = ids(1) as [string];
    await seedMember([id]);
    await seedDemand([id]);
    const sentAt: number[] = [];
    const t0 = sim.getTime();
    // Every 6 simulated hours for 60 days: sweep, then a dispatch run.
    for (let step = 0; step < 4 * 60; step += 1) {
      await sweep();
      if ((await send()).includes(id)) sentAt.push(sim.getTime());
      advance(6 * HOUR);
    }
    expect(sentAt).toHaveLength(MAX_SENDS);
    const days = sentAt.map((t) => (t - t0) / DAY_MS);
    expect(days[0]).toBe(0);
    expect(days[1]).toBeGreaterThanOrEqual(7);
    expect(days[1]).toBeLessThan(7.5);
    // Sweeps every 6 h here, and a due time is strictly past: 7.25 and 7.25 + 23.25 (15-minute sweeps: 7.0x and 30.0x).
    expect(days[2]! - days[1]!).toBeGreaterThanOrEqual(23);
    expect(days[2]).toBeGreaterThanOrEqual(30);
    expect(days[2]).toBeLessThanOrEqual(30.5);
    expect(await rowOf(id)).toEqual({ state: 'exhausted', dispatches: 3 });
  }, 120_000);

  it('the edges: 1 minute before each due time nothing moves; 1 minute after, it moves', async () => {
    const [a, b, c] = ids(3) as [string, string, string];
    await seedDemand([a], { state: 'dispatched', dispatches: 1, sentAgo: 7 * DAY_MS - 60_000 });
    await seedDemand([b], { state: 'dispatched', dispatches: 2, sentAgo: 23 * DAY_MS - 60_000 });
    await seedDemand([c], { state: 'dispatched', dispatches: 3, sentAgo: 7 * DAY_MS - 60_000 });
    expect(await sweep()).toMatchObject({ retried: 0, exhausted: 0 });
    expect(await states([a, b, c])).toEqual({ [a]: 'dispatched', [b]: 'dispatched', [c]: 'dispatched' });
    advance(2 * 60_000);
    expect(await sweep()).toMatchObject({ retried: 2, exhausted: 1 });
    expect(await states([a, b, c])).toEqual({ [a]: 'pending', [b]: 'pending', [c]: 'exhausted' });
  });

  it('a row already at 3 sends never goes back to the pick, whatever its age', async () => {
    const [a] = ids(1) as [string];
    await seedDemand([a], { state: 'dispatched', dispatches: 3, sentAgo: 400 * DAY_MS });
    await sweep();
    expect(await rowOf(a)).toEqual({ state: 'exhausted', dispatches: 3 });
    expect((await db.admin.query(OLD_PICK_09FCF37, [100])).rows).toEqual([]);
  });
});

describe('H4: the signed-out reader (12-06 to 12-16 MFC answered 404 for higher-level entries)', () => {
  it('ids first sent during the 10-day outage recover on a later send; none is marked resolved or exhausted early', async () => {
    // Simulated 2031-03-06 .. 2031-03-16 stands for 12-06 .. 12-16: a send in it teaches the spine nothing.
    sim = new Date('2031-03-06T00:00:00Z');
    const back = Date.parse('2031-03-16T00:00:00Z');
    const [early, late] = ids(2) as [string, string];
    // No member rows: close and retry need none (a member holding `late` would have it queued by the daily top-up on day 0).
    await seedDemand([early]);
    const learn = () => sim.getTime() >= back;
    const seen: Record<string, string[]> = { [early]: [], [late]: [] };
    for (let day = 0; day < 45; day += 1) {
      if (day === 9) await seedDemand([late]);
      await sweep();
      await send(100, learn);
      for (const [id, st] of Object.entries(await states([early, late]))) seen[id]!.push(st);
      advance(DAY_MS);
    }
    // early: sent 03-06 and 03-14 into the outage (daily sweeps, a due time is strictly past), then on day 32; the spine learned it then.
    expect(seen[early]!.includes('exhausted')).toBe(false);
    expect(seen[late]!.includes('exhausted')).toBe(false);
    expect(seen[early]!.indexOf('resolved')).toBeGreaterThanOrEqual(30);
    expect(await rowOf(early)).toEqual({ state: 'resolved', dispatches: 3 });
    // late: sent 03-15 into the outage, again on 03-22 (outage over).
    expect(await rowOf(late)).toEqual({ state: 'resolved', dispatches: 2 });
  }, 120_000);
});

describe('E3: work-conserving release', () => {
  it('two members, the queue short: each gets half the extra, Owned first; a queue at 1 h or more gets none', async () => {
    const one = ids(300);
    const two = ids(300);
    // one: 50 Wished, 50 Ordered, then 200 Owned (lowest ids first).
    const kinds: Kind[] = [...Array<Kind>(50).fill('wished'), ...Array<Kind>(50).fill('ordered'), ...Array<Kind>(200).fill('owned')];
    const m1 = await seedMember(one, kinds);
    const m2 = await seedMember(two);
    await markFull(m1, Q);
    await markFull(m2, Q);
    // perHour 100: pending 0 < 100, extra = 2 h - pending = 200, split 100 / 100.
    const c = await sweep();
    expect(c).toMatchObject({ extra_members: 2, extra_added: 200 });
    expect(await queuedOf(one)).toEqual(one.slice(100, 200));
    expect((await queuedOf(two)).length).toBe(100);
    const c2 = await sweep();
    expect(c2).toMatchObject({ extra_members: 0, extra_added: 0 });
  });

  it('Owned, then Ordered, then Wished', async () => {
    const list = ids(100);
    const kinds: Kind[] = [...Array<Kind>(80).fill('wished'), ...Array<Kind>(10).fill('ordered'), ...Array<Kind>(10).fill('owned')];
    const m = await seedMember(list, kinds);
    await markFull(m, Q);
    await sweep({ dispatchPerHour: 25 });
    // extra = 50: 10 Owned, 10 Ordered, the first 30 Wished.
    expect(await queuedOf(list)).toEqual([...list.slice(0, 30), ...list.slice(80, 100)].sort());
  });

  it('a member who runs out hands the rest on: 10 + 190', async () => {
    const short = ids(10);
    const long = ids(400);
    const first = await seedMember(short, [], '00000000-0000-4000-8000-0000000000a1');
    const second = await seedMember(long, [], '00000000-0000-4000-8000-0000000000a2');
    await markFull(first, Q);
    await markFull(second, Q);
    expect(await sweep()).toMatchObject({ extra_members: 2, extra_added: 200 });
    expect((await queuedOf(short)).length).toBe(10);
    expect((await queuedOf(long)).length).toBe(190);
  });

  it('a member never passes 20,000 released a day', async () => {
    const list = ids(400);
    const m = await seedMember(list);
    await markFull(m, MAX_DEMAND_DAILY_QUOTA - 50);
    expect(await sweep()).toMatchObject({ extra_added: 50 });
    const day = (await db.admin.query<{ released: number }>('SELECT released FROM import_demand_quota WHERE user_id = $1', [m])).rows[0]!.released;
    expect(day).toBe(MAX_DEMAND_DAILY_QUOTA);
    await db.admin.query("UPDATE mfc_demand SET state = 'dispatched', dispatches = 1, dispatched_at = $1::timestamptz", [sim.toISOString()]);
    expect(await sweep()).toMatchObject({ extra_members: 0, extra_added: 0 });
    expect((await queuedOf(list)).length).toBe(50);
  });

  it('an extra id the spine knows is recorded in mfc_known and never queued', async () => {
    const list = ids(5);
    const m = await seedMember(list);
    await markFull(m, Q);
    known.set(list[0]!, headOf(list[0]!));
    await sweep();
    expect(await queuedOf(list)).toEqual(list.slice(1));
    expect(await knownRows()).toEqual({ [list[0]!]: headOf(list[0]!) });
  });

  it('0 an hour: no lookahead and no extra', async () => {
    const list = ids(5);
    const m = await seedMember(list);
    await markFull(m, Q);
    expect(await sweep({ dispatchPerHour: 0 })).toMatchObject({ close_looked_up: 0, extra_members: 0, extra_added: 0 });
  });

  it('a daily quota of 0 releases nothing: the extra step queues no id either (CHAL1 S3)', async () => {
    const list = ids(300);
    await seedMember(list);
    expect(await sweep({ quota: 0 })).toMatchObject({ added: 0, extra_members: 0, extra_added: 0 });
    expect(await queuedOf(list)).toEqual([]);
  });
});

/** The member's quota rows, by day. */
async function releasedOf(userId: string): Promise<{ day: string; released: number }[]> {
  return (
    await db.admin.query<{ day: string; released: number }>(
      "SELECT to_char(day, 'YYYY-MM-DD') AS day, released FROM import_demand_quota WHERE user_id = $1 ORDER BY day",
      [userId],
    )
  ).rows;
}

/**
 * A pool whose database day turns from D to D+1 (UTC midnight) right after a statement `flipAfter`
 * matches. The sweep's day read (SWEEP_DAY) and every day parameter left null read that day.
 */
function midnightPool(flipAfter: (text: string) => boolean): TopupDeps['db'] {
  let dbDay = '2031-03-01';
  const wrap = (c: pg.PoolClient): pg.PoolClient =>
    new Proxy(c, {
      get(t, p) {
        if (p !== 'query') return Reflect.get(t, p, t);
        return async (text: string, values?: unknown[]) => {
          if (text === SWEEP_DAY) return { rows: [{ day: dbDay }], rowCount: 1 };
          let v = values;
          for (const m of text.matchAll(/coalesce\(\$(\d+)::date/g)) {
            const n = Number(m[1]) - 1;
            if (v?.[n] === null) v = v.map((x, i) => (i === n ? dbDay : x));
          }
          const res: unknown = await (t.query as (q: string, b?: unknown[]) => Promise<unknown>)(text, v);
          if (flipAfter(text)) dbDay = '2031-03-02';
          return res;
        };
      },
    });
  return { connect: async () => wrap(await db.app.connect()) } as unknown as TopupDeps['db'];
}

describe('the UTC day: read once a sweep, from the database (CHAL1 S2)', () => {
  it('step 3 across midnight: the extra lands on the day the sweep read; the next day still gets its daily top-up', async () => {
    const list = ids(5_000);
    const m = await seedMember(list);
    await markFull(m, 2_000);
    expect(await sweep({ db: midnightPool((text) => text === FULL), quota: 2_000, day: undefined })).toMatchObject({ extra_added: 200 });
    expect(await releasedOf(m)).toEqual([{ day: '2031-03-01', released: 2_200 }]);
    await db.admin.query("UPDATE mfc_demand SET state = 'dispatched', dispatches = 1, dispatched_at = $1::timestamptz", [sim.toISOString()]);
    advance(DAY_MS + 20 * 60_000);
    expect(await sweep({ quota: 2_000 })).toMatchObject({ members: 1, added: 2_000 });
    expect(await releasedOf(m)).toEqual([
      { day: '2031-03-01', released: 2_200 },
      { day: '2031-03-02', released: 2_000 },
    ]);
  });

  it('step 2 across midnight (before this unit too): the member is written on the day DUE read, and topped up again the next day', async () => {
    const list = ids(5_000);
    const m = await seedMember(list);
    expect(await sweep({ db: midnightPool((text) => text.includes('FROM app_user u')), quota: 2_000, day: undefined })).toMatchObject({
      members: 1,
      added: 2_000,
    });
    expect(await releasedOf(m)).toEqual([{ day: '2031-03-01', released: 2_000 }]);
    advance(DAY_MS);
    expect(await sweep({ quota: 2_000 })).toMatchObject({ members: 1, added: 2_000 });
    expect(await releasedOf(m)).toEqual([
      { day: '2031-03-01', released: 2_000 },
      { day: '2031-03-02', released: 2_000 },
    ]);
  });
});

describe('E4: the lookups of a sweep are bounded, batched and counted in one line', () => {
  it('3,300 rows in flight: 2 h of picks + 1,000 recent + 1,000 due looked up in 200s; one line, counts only', async () => {
    const pending = ids(300);
    const recent = ids(1_500);
    const due = ids(1_500);
    await seedDemand(pending);
    await seedDemand(recent, { state: 'dispatched', sentAgo: 3 * DAY_MS });
    await seedDemand(due, { state: 'dispatched', sentAgo: 9 * DAY_MS });
    const userId = await seedMember(pending.slice(0, 10));
    const c = await sweep({ dispatchPerHour: 50 });
    expect(CLOSE_RECENT_CAP).toBe(1_000);
    expect(CLOSE_DUE_CAP).toBe(1_000);
    expect(c.close_looked_up).toBe(100 + 1_000 + 1_000);
    expect(spineCalls).toBe(Math.ceil(2_100 / 200));
    expect(c).toMatchObject({ retried: 1_000, closed: 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.obj).toMatchObject({ event: 'demand.topup', close: 'done', close_looked_up: 2_100, retried: 1_000 });
    const text = JSON.stringify(lines[0]);
    expect([...pending, ...recent, ...due].some((id) => text.includes(id)) || text.includes(userId)).toBe(false);
    // The rest of the due rows move on the next sweeps.
    await sweep({ dispatchPerHour: 50 });
    expect(Object.values(await states(due)).filter((s) => s === 'pending')).toHaveLength(1_500);
  }, 60_000);
});

describe('E5: the spine down', () => {
  it('the sweep changes nothing, sends nothing extra, logs once; the next sweep recovers', async () => {
    const [a, b, c] = ids(3) as [string, string, string];
    const extra = ids(20);
    await seedDemand([a]);
    await seedDemand([b], { state: 'dispatched', sentAgo: 8 * DAY_MS });
    await seedDemand([c], { state: 'dispatched', dispatches: 3, sentAgo: 8 * DAY_MS });
    const m = await seedMember(extra);
    await markFull(m, Q);
    // A member due for the day's top-up too: with the spine down it is not even started (one line, not two).
    const dueList = ids(3);
    await seedMember(dueList);
    known.set(a, headOf(a));
    const before = await snapshot();
    spineDown = true;
    const down = await sweep();
    expect(down).toMatchObject({ close: 'spine_unavailable', closed: 0, retried: 0, exhausted: 0, extra_added: 0, members: 0 });
    expect(await snapshot()).toBe(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', obj: { event: 'demand.topup', close: 'spine_unavailable', error: 'ConnectError' } });
    spineDown = false;
    expect(await sweep()).toMatchObject({ close: 'done', closed: 1, retried: 1, exhausted: 1, members: 1, added: 3, extra_added: 20 });
    expect(await states([a, b, c])).toEqual({ [a]: 'resolved', [b]: 'pending', [c]: 'exhausted' });
    expect(await queuedOf(dueList)).toEqual(dueList);
  });

  it('no spine configured is the same, unless there is nothing to look up', async () => {
    await seedDemand(ids(1));
    expect(await sweep({ spineRead: null })).toMatchObject({ close: 'spine_unavailable' });
    await db.admin.query('DELETE FROM mfc_demand');
    expect(await sweep({ spineRead: null })).toMatchObject({ close: 'done', close_looked_up: 0 });
  });

  it('a database fault in the write: nothing changes, one warn line with the SQLSTATE, the top-up still runs, no extra', async () => {
    const [a] = ids(1) as [string];
    await seedDemand([a]);
    known.set(a, headOf(a));
    const m = await seedMember(ids(4));
    await markFull(m, Q);
    const dueList = ids(2);
    await seedMember(dueList);
    await db.admin.query(`CREATE FUNCTION u35_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = 'P0001'; END $$`);
    await db.admin.query('CREATE TRIGGER u35_refuse BEFORE UPDATE ON mfc_demand FOR EACH ROW EXECUTE FUNCTION u35_refuse()');
    try {
      const c = await sweep();
      expect(c).toMatchObject({ close: 'failed', closed: 0, members: 1, added: 2, extra_members: 0, extra_added: 0 });
      expect(await states([a])).toEqual({ [a]: 'pending' });
      expect(await knownRows()).toEqual({});
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: 'warn', obj: { close: 'failed', sqlstate: 'P0001' } });
    } finally {
      await db.admin.query('DROP TRIGGER u35_refuse ON mfc_demand');
      await db.admin.query('DROP FUNCTION u35_refuse()');
    }
  });

  it('a database fault in the reads: failed, nothing looked up', async () => {
    await seedDemand(ids(2));
    const broken = new Proxy(db.app, {
      get(target, prop) {
        if (prop !== 'connect') return Reflect.get(target, prop) as unknown;
        return async () => {
          const c = await target.connect();
          return new Proxy(c, {
            get(cc, p) {
              if (p !== 'query') {
                const v = Reflect.get(cc, p) as unknown;
                return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(cc) : v;
              }
              return (text: string, values?: unknown[]) => (text.includes("interval '6 hours'") ? Promise.reject(Object.assign(new Error('x'), { code: '57014' })) : cc.query(text, values));
            },
          });
        };
      },
    });
    expect(await sweep({ db: broken })).toMatchObject({ close: 'failed', close_looked_up: 0 });
    expect(spineCalls).toBe(0);
  });

  it('stopping before the extra release: shutdown, nothing extra', async () => {
    const m = await seedMember(ids(4));
    await markFull(m, Q);
    expect(await sweep({ stopping: () => true })).toMatchObject({ stopped: 'shutdown', extra_members: 0, extra_added: 0 });
  });

  it('a spine answer it cannot read is a failure too: nothing changes', async () => {
    const [a] = ids(1) as [string];
    await seedDemand([a], { state: 'dispatched', sentAgo: 8 * DAY_MS });
    known.set(a, 'not-a-uuid');
    const before = await snapshot();
    expect(await sweep()).toMatchObject({ close: 'spine_unavailable', retried: 0 });
    expect(await snapshot()).toBe(before);
  });
});

describe('E6: never twice, never a deadlock', () => {
  it('two API pods at once: the second is busy; each row moves once and each extra id is counted once', async () => {
    const [a] = ids(1) as [string];
    const due = ids(10);
    const list = ids(50);
    await seedDemand([a]);
    await seedDemand(due, { state: 'dispatched', sentAgo: 8 * DAY_MS });
    const m = await seedMember(list);
    await markFull(m, Q);
    let open!: () => void;
    release = new Promise<void>((r) => {
      open = r;
    });
    slowIds = new Set([a]);
    const started = new Promise<void>((r) => {
      onSlow = r;
    });
    const first = sweep();
    await started;
    const second = await sweep();
    open();
    const one = await first;
    expect(second).toMatchObject({ stopped: 'busy', retried: 0, extra_added: 0 });
    expect(one).toMatchObject({ retried: 10, extra_added: 50 });
    expect((await queuedOf(list)).length).toBe(50);
    const released = (await db.admin.query<{ released: number }>('SELECT released FROM import_demand_quota WHERE user_id = $1', [m])).rows[0]!.released;
    expect(released).toBe(Q + 50);
  });

  it('a dispatch run in flight: the sweep never writes between its pick and its stamps (it waits on the run\'s lock, bounded)', async () => {
    const list = ids(3);
    await seedDemand(list);
    for (const id of list) known.set(id, headOf(id));
    let go!: () => void;
    const gate = new Promise<void>((r) => {
      go = r;
    });
    let inRun!: () => void;
    const running = new Promise<void>((r) => {
      inRun = r;
    });
    const sentInRun: string[] = [];
    const run = dispatchDemand(db.app, CFG, async (_c, url) => {
      sentInRun.push(url);
      inRun();
      await gate;
      return 202;
    });
    await running;
    const c = await sweep({ dispatchLockWaitMs: 300 });
    expect(c).toMatchObject({ close: 'busy', closed: 0, extra_added: 0 });
    expect(await states(list)).toEqual(Object.fromEntries(list.map((id) => [id, 'pending'])));
    go();
    await run;
    expect(sentInRun).toHaveLength(3);
    expect(await sweep()).toMatchObject({ close: 'done', closed: 3 });
    expect(await states(list)).toEqual(Object.fromEntries(list.map((id) => [id, 'resolved'])));
  });

  it('an import holding the member\'s lock and demand rows: the sweep skips the held row (no wait, no deadlock), both commit, the next sweep closes it', async () => {
    const [x, y] = ids(2) as [string, string];
    await seedDemand([x, y]);
    known.set(x, headOf(x));
    known.set(y, headOf(y));
    const m = await seedMember(ids(5));
    await markFull(m, Q);
    const imp = await db.admin.connect();
    try {
      await imp.query('BEGIN');
      await lockUser(imp, m);
      // An import's recordDemand touches rows in id order: x first.
      await imp.query('UPDATE mfc_demand SET priority = 0 WHERE mfc_id = $1', [x]);
      const swept = sweep({ dispatchLockWaitMs: 5_000, lockTimeoutMs: 5_000 });
      await new Promise((r) => setTimeout(r, 300));
      await imp.query('UPDATE mfc_demand SET priority = 0 WHERE mfc_id = $1', [y]);
      await imp.query('COMMIT');
      expect(await swept).toMatchObject({ close: 'done', closed: 1, extra_added: 5, skipped: 0 });
    } finally {
      imp.release();
    }
    expect(await states([x, y])).toEqual({ [x]: 'pending', [y]: 'resolved' });
    expect(await sweep()).toMatchObject({ close: 'done', closed: 1 });
    expect(await states([x, y])).toEqual({ [x]: 'resolved', [y]: 'resolved' });
  });

  it('an import holding a due row: the sweep waits on nothing; another member\'s import and a dispatch run go ahead; the next sweep moves the row (CHAL1 S1, probe A3)', async () => {
    const [x, y] = ids(2) as [string, string];
    await seedDemand([x, y], { state: 'dispatched', sentAgo: 8 * DAY_MS });
    const ma = await seedMember([y]);
    const mb = await seedMember([x]);
    // Import A (member a) holds y: its recordDemand on an existing row, its transaction still open.
    const a = await db.app.connect();
    try {
      await a.query('BEGIN');
      await lockUser(a, ma);
      await recordDemand(a, ma, [{ id: y, kind: 'owned' }], 2_000, simDay());
      const t0 = Date.now();
      // The production wait on the dispatch run's lock (15 s).
      const swept = sweep({ dispatchPerHour: 0 });
      await new Promise((r) => setTimeout(r, 500));
      // Import B (member b) asks for x only, with the import's own lock timeout.
      let bErr: unknown = null;
      try {
        await transaction(db.app, async (tx) => {
          await boundLockWaits(tx, IMPORT_LOCK_TIMEOUT_MS);
          await lockUser(tx, mb);
          await recordDemand(tx, mb, [{ id: x, kind: 'owned' }], 2_000, simDay());
        });
      } catch (err) {
        bErr = (err as { code?: unknown }).code ?? err;
      }
      const run = await dispatchDemand(db.app, CFG, async () => 202);
      const c = await swept;
      const took = Date.now() - t0;
      expect(bErr).toBeNull();
      expect(run.stopped).toBe('none');
      expect(c).toMatchObject({ close: 'done', retried: 1, exhausted: 0 });
      expect(took).toBeLessThan(IMPORT_LOCK_TIMEOUT_MS);
      expect(await rowOf(y)).toEqual({ state: 'dispatched', dispatches: 1 });
      await a.query('COMMIT');
    } finally {
      await a.query('ROLLBACK').catch(() => {});
      a.release();
    }
    await sweep({ dispatchPerHour: 0 });
    expect(await rowOf(y)).toEqual({ state: 'pending', dispatches: 1 });
  }, 60_000);

  it('holds no member lock and no transaction while it asks the spine (close-first and the extra release)', async () => {
    const [a] = ids(1) as [string];
    const list = ids(3);
    await seedDemand([a]);
    const m = await seedMember(list);
    await markFull(m, Q);
    const got: boolean[] = [];
    slowIds = new Set([a, list[0]!]);
    // The fake spine awaits `release` right after onSlow: the call answers only once the check is done,
    // so the sweep cannot move on while it runs (a fixed delay raced under full-suite load).
    onSlow = () => {
      release = (async () => {
        const tx = await db.admin.connect();
        try {
          await tx.query('BEGIN');
          await tx.query("SET LOCAL lock_timeout = '100ms'");
          await lockUser(tx, m);
          const open = await tx.query<{ n: number }>(
            "SELECT count(*)::integer AS n FROM pg_stat_activity WHERE usename = 'coordinator' AND state LIKE 'idle in transaction%'",
          );
          got.push(open.rows[0]!.n === 0);
          await tx.query('ROLLBACK');
        } catch {
          got.push(false);
        } finally {
          tx.release();
        }
      })();
    };
    await sweep();
    await db.admin.query('DELETE FROM mfc_demand');
    await sweep();
    expect(got.length).toBeGreaterThanOrEqual(2);
    expect(got.every(Boolean)).toBe(true);
  });

  it('its own lock is the top-up\'s; the writes take the dispatch run\'s', async () => {
    const holder = await db.admin.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [TOPUP_LOCK_KEY]);
      expect(await sweep()).toMatchObject({ stopped: 'busy' });
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [TOPUP_LOCK_KEY]);
      holder.release();
    }
    const [a] = ids(1) as [string];
    await seedDemand([a]);
    known.set(a, headOf(a));
    const cron = await db.admin.connect();
    try {
      await cron.query('SELECT pg_advisory_lock($1)', [DISPATCH_LOCK_KEY]);
      expect(await sweep({ dispatchLockWaitMs: 200 })).toMatchObject({ close: 'busy', closed: 0 });
    } finally {
      await cron.query('SELECT pg_advisory_unlock($1)', [DISPATCH_LOCK_KEY]);
      cron.release();
    }
    expect(await sweep()).toMatchObject({ close: 'done', closed: 1 });
  });
});

describe('E7: rolling', () => {
  it('the live CronJob image\'s pick (09fcf37) never takes a resolved or exhausted row and takes a retried one', async () => {
    expect(PICK).toBe(OLD_PICK_09FCF37);
    const [r, x, t] = ids(3) as [string, string, string];
    await seedDemand([r]);
    await seedDemand([x], { state: 'dispatched', dispatches: 3, sentAgo: 8 * DAY_MS });
    await seedDemand([t], { state: 'dispatched', dispatches: 1, sentAgo: 8 * DAY_MS });
    known.set(r, headOf(r));
    await sweep();
    expect((await db.admin.query<{ mfc_id: string }>(OLD_PICK_09FCF37, [100])).rows.map((q) => q.mfc_id)).toEqual([t]);
  });

  it('an old API pod (no sweep v2) next to the new states: it moves none and re-queues none', async () => {
    const [r, x] = ids(2) as [string, string];
    const m = await seedMember([r, x]);
    await seedDemand([r], { state: 'resolved', dispatches: 1, sentAgo: 9 * DAY_MS });
    await seedDemand([x], { state: 'exhausted', dispatches: 3, sentAgo: 9 * DAY_MS });
    const before = await snapshot();
    const old = await sweepDemand({ db: db.app, spineRead, log, lockTimeoutMs: 2_000, quota: Q, day: () => simDay() });
    expect(old).toMatchObject({ added: 0 });
    expect(await states([r, x])).toEqual({ [r]: 'resolved', [x]: 'exhausted' });
    expect(JSON.parse(await snapshot())[0]).toEqual(JSON.parse(before)[0]);
    expect(m).toBeTruthy();
  });

  it('the new image before 0014 is applied: the sweep still works (the index only speeds it)', async () => {
    const [a] = ids(1) as [string];
    await seedDemand([a], { state: 'dispatched', sentAgo: 8 * DAY_MS });
    await db.admin.query('DROP INDEX mfc_demand_dispatched_idx');
    try {
      expect(await sweep()).toMatchObject({ close: 'done', retried: 1 });
    } finally {
      await db.admin.query("CREATE INDEX mfc_demand_dispatched_idx ON mfc_demand (dispatched_at, mfc_id) WHERE state = 'dispatched'");
    }
  });
});

describe('E8: privacy', () => {
  it('mfc_demand and mfc_known keep no user and no new instant; 0014 adds no column', async () => {
    const cols = async (t: string) =>
      (await db.admin.query<{ c: string }>("SELECT column_name || ':' || data_type AS c FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position", [t])).rows.map((r) => r.c);
    expect(await cols('mfc_demand')).toEqual([
      'mfc_id:text',
      'first_requested_on:date',
      'last_requested_on:date',
      'dispatched_at:timestamp with time zone',
      'dispatches:integer',
      'state:text',
      'priority:smallint',
    ]);
    expect(await cols('mfc_known')).toEqual(['mfc_id:text', 'head_id:uuid']);
  });

  it('the sweep\'s close writes only state and mfc_known, in a transaction that writes no member row', async () => {
    const [a, b] = ids(2) as [string, string];
    const m = await seedMember([a]);
    await markFull(m, 0);
    await seedDemand([a], { state: 'dispatched', sentAgo: 7 * HOUR });
    await seedDemand([b], { state: 'dispatched', sentAgo: 8 * DAY_MS });
    known.set(a, headOf(a));
    const cols = 'mfc_id, dispatched_at, dispatches, first_requested_on, last_requested_on, priority';
    const before = (await db.admin.query(`SELECT ${cols} FROM mfc_demand ORDER BY mfc_id`)).rows;
    await sweep({ dispatchPerHour: 0 });
    expect((await db.admin.query(`SELECT ${cols} FROM mfc_demand ORDER BY mfc_id`)).rows).toEqual(before);
    const xid = (await db.admin.query<{ x: string }>('SELECT xmin::text AS x FROM mfc_demand WHERE mfc_id = $1', [a])).rows[0]!.x;
    expect((await db.admin.query<{ x: string }>('SELECT xmin::text AS x FROM mfc_demand WHERE mfc_id = $1', [b])).rows[0]!.x).toBe(xid);
    expect((await db.admin.query<{ x: string }>('SELECT xmin::text AS x FROM mfc_known WHERE mfc_id = $1', [a])).rows[0]!.x).toBe(xid);
    const member = await db.admin.query(
      'SELECT 1 FROM import_demand_quota WHERE xmin::text = $1 UNION ALL SELECT 1 FROM import_row_base WHERE xmin::text = $1 UNION ALL SELECT 1 FROM app_user WHERE xmin::text = $1',
      [xid],
    );
    expect(member.rows).toEqual([]);
  });
});
