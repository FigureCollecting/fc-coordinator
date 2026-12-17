// IMPORT-FILL unit 2A: the daily demand top-up (src/import/demand-topup.ts). A member whose list has
// more misses than the day's quota gets the rest asked for on later days with no re-import, from their
// placeholder row bases. Real migrated Postgres, a fake SpineRead, the sweep driven directly with an
// injected UTC day. Never prod; nothing is sent to any scraper.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { PushOutcome, SyncOp, canonicalVersion } from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DISPATCH_LOCK_KEY, dispatchDemand } from '../../src/import/demand-dispatch.js';
import {
  DEFAULT_TOPUP_EVERY_MS,
  TOPUP_LOCK_KEY,
  TOPUP_LOOKUP_CAP,
  TOPUP_MEMBERS_PER_BATCH,
  startDemandTopup,
  sweepDemand,
  topupEveryMs,
  type TopupDeps,
} from '../../src/import/demand-topup.js';
import { ph } from '../../src/import/placeholder.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { lockUser } from '../../src/sync/store.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { DISPLAY, ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';

const require = createRequire(import.meta.url);
const KEY = new Uint8Array(
  Buffer.from(
    (JSON.parse(readFileSync(require.resolve('@figurecollecting/fc-api-contract/golden/key-vectors.json'), 'utf8')) as { mfcImportOccTestKey: { hex: string } })
      .mfcImportOccTestKey.hex,
    'hex',
  ),
);

/** The daily quota these suites pin (unit 1's 500), for the import and the sweep; the 2,000 default is test/import/demand-order.test.ts's. */
const DEMAND_DAILY_QUOTA = 500;

let db: SyncDatabase;
let spine: FakeSpineRead;
let h: SyncApp;
let spineRead: SpineReadClient;
/** Ids the fake spine resolves. */
const known = new Set<string>();
let spineDelayMs = 0;
/** Lookups naming one of these ids take spineDelayMs, and call onSlow when they begin. */
let slowIds = new Set<string>();
let onSlow: () => void = () => {};
let spineDown = false;
let spineCalls = 0;
/** Every id the spine was asked about, in order. */
const asked: string[] = [];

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
        await new Promise((r) => setTimeout(r, spineDelayMs));
      }
      const hits = ids.filter((i) => known.has(i));
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: hits.map((id) => ({ productId: `00000000-0000-4000-8000-${id.padStart(12, '0')}`, requestedAs: [{ sourceItem: { site: 'mfc', nativeId: id } }] })),
          unresolved: ids.filter((i) => !known.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })),
          coverage: {},
        }),
        nextPageToken: '',
      });
    },
  });
  spineRead = new SpineReadClient(spine.baseUrl);
  h = await startSyncApp(db.app, undefined, undefined, undefined, { import: { db: db.app, spineRead, occIdKey: KEY, lockTimeoutMs: 5_000, demandQuota: DEMAND_DAILY_QUOTA } });
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

const lines: { level: string; obj: Record<string, unknown> }[] = [];
const log = {
  info: (obj: object) => lines.push({ level: 'info', obj: obj as Record<string, unknown> }),
  warn: (obj: object) => lines.push({ level: 'warn', obj: obj as Record<string, unknown> }),
  error: (obj: object) => lines.push({ level: 'error', obj: obj as Record<string, unknown> }),
};
async function utcDay(offset = 0): Promise<string> {
  return (await db.admin.query<{ d: string }>(`SELECT to_char((now() AT TIME ZONE 'UTC')::date + $1::integer, 'YYYY-MM-DD') AS d`, [offset])).rows[0]!.d;
}
const deps = (over: Partial<TopupDeps> = {}): TopupDeps => ({ db: db.app, spineRead, log, lockTimeoutMs: 2_000, quota: DEMAND_DAILY_QUOTA, ...over });
/** One sweep on `day`: it serves every due member (other tests' members may be due too). */
const sweepAll = (day: string, over: Partial<TopupDeps> = {}) => sweepDemand(deps({ day: () => day, ...over }));

let next = 6_200_000;
const ids = (n: number) => Array.from({ length: n }, () => String((next += 1)));
const csv = (list: readonly string[]) => ['ID,Status', ...list.map((id) => `${id},Owned`)].join('\n');
async function demandHas(list: readonly string[]): Promise<string[]> {
  return (await db.admin.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_demand WHERE mfc_id = ANY($1::text[]) ORDER BY mfc_id', [list])).rows.map((r) => r.mfc_id);
}
async function quota(userId: string): Promise<{ day: string; released: number }[]> {
  return (await db.admin.query<{ day: string; released: number }>("SELECT to_char(day, 'YYYY-MM-DD') AS day, released FROM import_demand_quota WHERE user_id = $1 ORDER BY day", [userId])).rows;
}
const sorted = (xs: readonly string[]) => [...xs].sort();
/** `n` days after the UTC day `from` (YYYY-MM-DD). */
const dayAfter = (from: string, n: number) => new Date(Date.parse(`${from}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** A member holding placeholder row bases for `list` (import 1, line order = id order), written directly: the sweep reads row bases only. */
async function seedMember(list: readonly string[]): Promise<string> {
  const userId = randomUUID();
  await db.admin.query('INSERT INTO app_user (id) VALUES ($1)', [userId]);
  await db.admin.query(
    `INSERT INTO import_row_base (user_id, mfc_id, head_id, kind, count, fields, import_number)
     SELECT $1, t.id, t.head, 'owned', 1, '{}'::jsonb, 1 FROM unnest($2::text[], $3::uuid[]) AS t(id, head)`,
    [userId, list, list.map((id) => ph('mfc', id))],
  );
  return userId;
}
/** Drop seeded members' row bases so later sweeps in this file do not look them up again. */
async function unseed(userIds: readonly string[]): Promise<void> {
  await db.admin.query('DELETE FROM import_row_base WHERE user_id = ANY($1::uuid[])', [userIds]);
}
/** How many of `mine` the spine was asked about since `from` (an index into `asked`). */
const askedOf = (mine: ReadonlySet<string>, from: number) => asked.slice(from).filter((id) => mine.has(id)).length;

describe('the knob', () => {
  it('DEMAND_TOPUP_EVERY_MS: default 15 minutes (U3-5: the sweep v2), 0 is off, otherwise one minute to one day', () => {
    expect(DEFAULT_TOPUP_EVERY_MS).toBe(900_000);
    expect(topupEveryMs({})).toBe(900_000);
    expect(topupEveryMs({ DEMAND_TOPUP_EVERY_MS: ' ' })).toBe(900_000);
    expect(topupEveryMs({ DEMAND_TOPUP_EVERY_MS: '0' })).toBe(0);
    expect(topupEveryMs({ DEMAND_TOPUP_EVERY_MS: '60000' })).toBe(60_000);
    expect(topupEveryMs({ DEMAND_TOPUP_EVERY_MS: '86400000' })).toBe(86_400_000);
    for (const bad of ['59999', '86400001', '-1', '1e6', 'x', '1h']) expect(() => topupEveryMs({ DEMAND_TOPUP_EVERY_MS: bad }), bad).toThrow(/DEMAND_TOPUP_EVERY_MS/);
  });

  it('its lock is the dispatch lock plus one', () => {
    expect(BigInt(TOPUP_LOCK_KEY)).toBe(BigInt(DISPATCH_LOCK_KEY) + 1n);
  });
});

describe('F9: misses past the quota are asked for on later days with no re-import', () => {
  it('600 misses: 500 at import; a same-day sweep adds none; the next UTC day 100 more; that day again none; the quota row at 0 survives a dispatch PURGE (P3)', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(600);
    expect(ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }))).toMatchObject({ added: 600, unresolved: [] });
    expect(await demandHas(misses)).toEqual(sorted(misses.slice(0, 500)));
    const today = await utcDay();
    const tomorrow = await utcDay(1);

    await sweepAll(today);
    await sweepAll(today);
    expect(await demandHas(misses)).toHaveLength(500);
    expect(await quota(m.userId)).toEqual([{ day: today, released: 500 }]);

    await sweepAll(tomorrow);
    expect(await demandHas(misses)).toEqual(sorted(misses));
    expect(await quota(m.userId)).toEqual([
      { day: today, released: 500 },
      { day: tomorrow, released: 100 },
    ]);
    await sweepAll(tomorrow);
    expect(await quota(m.userId)).toEqual([
      { day: today, released: 500 },
      { day: tomorrow, released: 100 },
    ]);

    // P3: a day with nothing left is still marked, at 0 (0011's CHECK allows it), and a dispatch run's PURGE keeps it.
    const dayAfter = await utcDay(2);
    await sweepAll(dayAfter);
    expect((await quota(m.userId)).at(-1)).toEqual({ day: dayAfter, released: 0 });
    await db.admin.query('UPDATE import_demand_quota SET day = day - 2 WHERE user_id = $1', [m.userId]);
    const run = await dispatchDemand(db.app as never, { scrapeUrl: 'http://127.0.0.1:9/ingest/scrape', perRun: 0, timeoutMs: 1 }, () => Promise.reject(new Error('never')));
    expect(run.stopped).toBe('none');
    // Shifted back two days: the purge drops the day before yesterday and keeps yesterday's and today's (at 0).
    expect(await quota(m.userId)).toEqual([
      { day: await utcDay(-1), released: 100 },
      { day: today, released: 0 },
    ]);
  }, 120_000);

  it('the oldest import first, then id', async () => {
    const m = await SyncCaller.enrol(h);
    const first = ids(700);
    const second = ids(400);
    ok(await m.importMfcExport({ csvText: csv(first), exportDate: '2026-12-01' }));
    // The same day again with 400 new rows: today's quota is spent, so 200 of import 1 and all 400 of import 2 wait.
    ok(await m.importMfcExport({ csvText: csv([...first, ...second]), exportDate: '2026-12-02' }));
    expect(await demandHas([...first, ...second])).toEqual(sorted(first.slice(0, 500)));
    await sweepAll(await utcDay(1));
    // Tomorrow's 500: import 1's 200 first, then import 2's lowest 300 ids.
    expect(await demandHas([...first, ...second])).toEqual(sorted([...first, ...second.slice(0, 300)]));
  }, 120_000);
});

describe('B1: ids the spine already knows never hold the top-up back', () => {
  // CH1 (u2a challenger): the spine learns the first K waiting ids some other way (a crawl); they stay
  // placeholders for good (base rule) and are never queued. The 100 unknown ids behind them must still be.
  for (const K of [0, 1_999, 2_000, 2_500]) {
    it(`K = ${K} known ids ahead of 100 unknown: all 100 queued within 2 days, at most ${TOPUP_LOOKUP_CAP} lookups a day`, async () => {
      const m = await SyncCaller.enrol(h);
      const misses = ids(500 + K + 100);
      ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }));
      expect(await demandHas(misses)).toEqual(sorted(misses.slice(0, 500)));
      const waiting = misses.slice(500);
      for (const id of waiting.slice(0, K)) known.add(id);
      const tail = waiting.slice(K);
      const mine = new Set(misses);
      for (const d of [1, 2]) {
        const from = asked.length;
        await sweepAll(await utcDay(d));
        expect(askedOf(mine, from)).toBeLessThanOrEqual(TOPUP_LOOKUP_CAP);
      }
      expect(await demandHas(tail)).toEqual(sorted(tail));
    }, 300_000);
  }

  it('the worst case at the 20,000 member limit: 18,000 known ids, then 2,000 unknown; all queued within 40 days, at most 2,000 lookups a day', async () => {
    const list = ids(20_000);
    const userId = await seedMember(list);
    for (const id of list.slice(0, 18_000)) known.add(id);
    const unknown = list.slice(18_000);
    const mine = new Set(list);
    let day = '2040-01-01';
    let done = 0;
    const start = asked.length;
    for (let d = 1; d <= 40 && done === 0; d += 1) {
      day = dayAfter(day, 1);
      const from = asked.length;
      await sweepAll(day);
      expect(askedOf(mine, from), day).toBeLessThanOrEqual(TOPUP_LOOKUP_CAP);
      if ((await demandHas(unknown)).length === unknown.length) done = d;
    }
    await unseed([userId]);
    // Before U3-4 a known id stayed a candidate for good: window 9 (a start every 10 days, 500 a visit)
    // ended it on day 31 to 40. Now each id is looked up once (a known one is kept in mfc_known): 18,000
    // known ids at 2,000 a day take 9 days, and the unknown ids are queued as their windows start.
    const times = new Map<string, number>();
    for (const id of asked.slice(start)) if (mine.has(id)) times.set(id, (times.get(id) ?? 0) + 1);
    expect(Math.max(...times.values()), 'lookups of one id').toBe(1);
    expect(done, 'the day the last unknown id was queued').toBeLessThanOrEqual(13);
  }, 600_000);

  it('19,999 known ids and the one unknown id last: queued within 10 days (it is the 2,000th lookup of its window)', async () => {
    const list = ids(20_000);
    const userId = await seedMember(list);
    for (const id of list.slice(0, 19_999)) known.add(id);
    const last = list.slice(19_999);
    let day = '2041-01-01';
    for (let d = 1; d <= 10; d += 1) {
      day = dayAfter(day, 1);
      await sweepAll(day);
    }
    await unseed([userId]);
    expect(await demandHas(last)).toEqual(last);
  }, 600_000);

  it('stops asking the spine once the day\'s quota is covered: 1,200 unknown ids cost 500 lookups', async () => {
    const list = ids(1_200);
    const userId = await seedMember(list);
    const from = asked.length;
    // The production lock timeout (no lockTimeoutMs).
    await sweepDemand({ db: db.app, spineRead, log, day: () => '2042-01-01', quota: DEMAND_DAILY_QUOTA });
    const lookedUp = askedOf(new Set(list), from);
    await unseed([userId]);
    expect(lookedUp).toBe(DEMAND_DAILY_QUOTA);
    expect(await demandHas(list)).toEqual(sorted(list.slice(0, DEMAND_DAILY_QUOTA)));
  }, 120_000);
});

describe('F17 and F16: what the sweep never asks for', () => {
  it('a kept placeholder whose id the spine now knows is not asked for; the day is still marked', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(10);
    ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses]);
    for (const id of misses.slice(0, 4)) known.add(id);
    const tomorrow = await utcDay(1);
    await sweepAll(tomorrow);
    expect(await demandHas(misses)).toEqual(sorted(misses.slice(4)));
    expect(await quota(m.userId)).toContainEqual({ day: tomorrow, released: 6 });
  }, 120_000);

  it('a head a client pushed, ph(M) with no row base, never creates demand', async () => {
    const m = await SyncCaller.enrol(h);
    const [mine] = ids(1);
    const [pushedOnly] = ids(1);
    ok(await m.importMfcExport({ csvText: csv([mine!]), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = $1', [mine]);
    const occ = randomUUID();
    let n = 0;
    const version = () => canonicalVersion({ instant: new Date(), counter: (n += 1), deviceId: m.deviceId });
    const res = ok(
      await m.push({
        clientId: randomUUID(),
        events: [
          { facetKey: `occ/${occ}/head`, version: version(), op: SyncOp.UPSERT, payload: JSON.stringify({ head_id: ph('mfc', pushedOnly!), ...DISPLAY }), basis: '' },
          { facetKey: `uf/${ph('mfc', pushedOnly!)}/label`, version: version(), op: SyncOp.UPSERT, payload: JSON.stringify({ name: 'x', ...DISPLAY }), basis: '' },
        ],
      }),
    );
    expect(res.results.map((r) => r.outcome)).toEqual([PushOutcome.APPLIED, PushOutcome.APPLIED]);
    await sweepAll(await utcDay(1));
    expect(await demandHas([mine!, pushedOnly!])).toEqual([mine]);
  }, 120_000);
});

describe('F15: the sweep and the member\'s own writes', () => {
  it('waits for the member\'s lock, re-reads the day\'s quota under it, and fills only what is left', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(200);
    ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses]);
    await db.admin.query('DELETE FROM import_demand_quota WHERE user_id = $1', [m.userId]);
    const today = await utcDay();
    // An import holds the member's lock and has released 450 today, not committed yet.
    const holder = await db.app.connect();
    try {
      await holder.query('BEGIN');
      await lockUser(holder, m.userId);
      await holder.query('INSERT INTO import_demand_quota (user_id, day, released) VALUES ($1, $2, 450)', [m.userId, today]);
      const sweeping = sweepAll(today, { lockTimeoutMs: 10_000 });
      await new Promise((r) => setTimeout(r, 700));
      await holder.query('COMMIT');
      const counts = await sweeping;
      expect(counts.skipped).toBe(0);
    } finally {
      holder.release();
    }
    expect(await quota(m.userId)).toEqual([{ day: today, released: DEMAND_DAILY_QUOTA }]);
    expect(await demandHas(misses)).toHaveLength(50);
  }, 120_000);

  it('a member whose lock stays held past the lock timeout is skipped, nothing written', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(5);
    ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses]);
    const holder = await db.app.connect();
    const tomorrow = await utcDay(1);
    try {
      await holder.query('BEGIN');
      await lockUser(holder, m.userId);
      const counts = await sweepAll(tomorrow, { lockTimeoutMs: 300 });
      expect(counts.skipped).toBeGreaterThanOrEqual(1);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await demandHas(misses)).toEqual([]);
    expect((await quota(m.userId)).some((q) => q.day === tomorrow)).toBe(false);
  }, 120_000);

  it('an import and a sweep for one member at once: the import succeeds and the day stays within the quota', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(600);
    ok(await m.importMfcExport({ csvText: csv(misses.slice(0, 450)), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM import_demand_quota WHERE user_id = $1', [m.userId]);
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses.slice(0, 450)]);
    const today = await utcDay();
    const [imp, swept] = await Promise.all([m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-02' }), sweepAll(today, { lockTimeoutMs: 10_000 })]);
    expect(imp.ok ? 'ok' : `${imp.code}: ${imp.message}`).toBe('ok');
    expect(swept.skipped).toBe(0);
    const q = await quota(m.userId);
    expect(q).toHaveLength(1);
    expect(q[0]!.released).toBe(DEMAND_DAILY_QUOTA);
    expect(await demandHas(misses)).toHaveLength(DEMAND_DAILY_QUOTA);
  }, 120_000);

  it('holds the member\'s lock only for its short transaction: a Push during its spine lookup completes first', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(3);
    ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses]);
    // Only this member's lookup is slow, and the Push starts once it has begun.
    spineDelayMs = 4_000;
    slowIds = new Set(misses);
    const lookupBegun = new Promise<void>((r) => (onSlow = r));
    try {
      const sweeping = sweepAll(await utcDay(1));
      await lookupBegun;
      const t0 = Date.now();
      const version = canonicalVersion({ instant: new Date(), counter: 1, deviceId: m.deviceId });
      const res = ok(await m.push({ clientId: randomUUID(), events: [{ facetKey: `uf/${ph('mfc', misses[0]!)}/score`, version, op: SyncOp.UPSERT, payload: JSON.stringify({ score: 5, ...DISPLAY }), basis: '' }] }));
      const pushMs = Date.now() - t0;
      expect(res.results[0]!.outcome).toBe(PushOutcome.APPLIED);
      // Held behind the lookup it would wait about 4 s.
      expect(pushMs).toBeLessThan(2_500);
      await sweeping;
    } finally {
      spineDelayMs = 0;
      slowIds = new Set();
    }
    expect(await demandHas(misses)).toEqual(sorted(misses));
  }, 120_000);
});

describe('the sweep itself', () => {
  it('spine down: the member is skipped and nothing is written', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(4);
    ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses]);
    const tomorrow = await utcDay(1);
    spineDown = true;
    try {
      expect((await sweepAll(tomorrow)).skipped).toBeGreaterThanOrEqual(1);
    } finally {
      spineDown = false;
    }
    expect(await demandHas(misses)).toEqual([]);
    expect((await quota(m.userId)).some((q) => q.day === tomorrow)).toBe(false);
    // No spine configured is the same.
    expect((await sweepAll(tomorrow, { spineRead: null })).skipped).toBeGreaterThanOrEqual(1);
    expect(await demandHas(misses)).toEqual([]);
  }, 120_000);

  it('another sweep holding the lock: this one does nothing (busy)', async () => {
    const client = await db.admin.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [TOPUP_LOCK_KEY]);
      expect(await sweepDemand(deps({ day: () => '2030-01-01' }))).toMatchObject({ stopped: 'busy', members: 0, added: 0 });
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [TOPUP_LOCK_KEY]);
      client.release();
    }
  });

  it('stopping: no member is started, nothing written', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(2);
    ok(await m.importMfcExport({ csvText: csv(misses), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses]);
    const c = await sweepDemand(deps({ day: () => '2030-01-02', stopping: () => true }));
    expect(c).toMatchObject({ stopped: 'shutdown', added: 0 });
    expect(await demandHas(misses)).toEqual([]);
  });

  it('a sweep whose members are all skipped ends: 25 due members, more than one batch, the spine down', async () => {
    const members: string[] = [];
    for (let i = 0; i < TOPUP_MEMBERS_PER_BATCH + 5; i += 1) members.push(await seedMember(ids(1)));
    // A skipped member stays due, so only the keyset moves the sweep on. A sweep that loops is stopped
    // after 20 s, which fails here as 'shutdown' instead of hanging the suite.
    let guard = false;
    const timer = setTimeout(() => {
      guard = true;
    }, 20_000);
    spineDown = true;
    try {
      const c = await sweepDemand(deps({ day: () => '2030-02-01', stopping: () => guard }));
      expect(c.stopped).toBe('none');
      expect(c.members).toBeGreaterThanOrEqual(members.length);
      // Every seeded member is skipped (another file member with nothing to ask may be served).
      expect(c.skipped).toBeGreaterThanOrEqual(members.length);
      expect(c.added).toBe(0);
    } finally {
      spineDown = false;
      clearTimeout(timer);
      await unseed(members);
    }
  }, 60_000);

  it('S2: one sweep serves every due member, 1,000 of them, and logs one line of counts with no id and no member', async () => {
    const each = Array.from({ length: 1_000 }, () => ids(1));
    const members: string[] = [];
    for (const list of each) members.push(await seedMember(list));
    const day = '2031-01-01';
    lines.length = 0;
    const swept = await sweepDemand(deps({ day: () => day }));
    const queued = await demandHas(each.flat());
    const marked = (await db.admin.query<{ n: string }>('SELECT count(*) AS n FROM import_demand_quota WHERE user_id = ANY($1::uuid[]) AND day = $2', [members, day])).rows[0]!.n;
    await unseed(members);
    // Fifty batches of 20 in one sweep.
    expect(TOPUP_MEMBERS_PER_BATCH).toBe(20);
    expect(swept.members).toBeGreaterThanOrEqual(1_000);
    expect(queued).toEqual(sorted(each.flat()));
    expect(Number(marked)).toBe(1_000);
    expect(lines).toHaveLength(1);
    const text = JSON.stringify(lines[0]);
    expect(lines[0]!.obj).toMatchObject({ event: 'demand.topup', stopped: 'none' });
    expect(members.some((u) => text.includes(u)) || each.flat().some((id) => text.includes(id))).toBe(false);
  }, 300_000);

  it('a failing database is logged as an error and never throws out of the timer', async () => {
    lines.length = 0;
    const broken = { connect: () => Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })), query: () => Promise.reject(new Error('x')) };
    const topup = startDemandTopup({ ...deps({ db: broken as never }), everyMs: 20 });
    await new Promise((r) => setTimeout(r, 120));
    await topup.stop();
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.every((l) => l.level === 'error' && l.obj['event'] === 'demand.topup.failed' && l.obj['sqlstate'] === 'ECONNREFUSED')).toBe(true);
  });
});

describe('startDemandTopup', () => {
  it('sweeps on its interval, never two at once, and stop() waits for the one in flight then sweeps no more', async () => {
    lines.length = 0;
    spineCalls = 0;
    const topup = startDemandTopup({ ...deps({ day: () => '2032-01-01' }), everyMs: 25 });
    // However slow a sweep is under load: wait for two, not for a fixed time.
    await vi.waitFor(() => expect(lines.length).toBeGreaterThanOrEqual(2), { timeout: 60_000, interval: 25 });
    await topup.stop();
    const after = lines.length;
    // A second sweep started while one ran would have found the lock held and logged 'busy'.
    expect(lines.filter((l) => l.obj['stopped'] === 'busy')).toEqual([]);
    await new Promise((r) => setTimeout(r, 150));
    expect(lines.length).toBe(after);
  }, 90_000);

  it('0 is off: no timer, stop() is immediate', async () => {
    lines.length = 0;
    const topup = startDemandTopup({ ...deps(), everyMs: 0 });
    await new Promise((r) => setTimeout(r, 50));
    await topup.stop();
    expect(lines).toEqual([]);
  });
});
