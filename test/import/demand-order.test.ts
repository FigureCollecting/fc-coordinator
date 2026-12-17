// IMPORT-FILL U3-1: the member quota from DEMAND_DAILY_QUOTA (default 2,000, 0 to 20,000) and the
// Owned, Ordered, Wished fetch order (migrations/0012_demand_quota_order.sql). Real migrated Postgres,
// a fake SpineRead, the top-up and the dispatch driven directly with an injected day and a recording
// scraper. Never prod; nothing is sent to any scraper.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { productionConnectOptions } from '../../src/connect/register.js';
import { PICK, dispatchDemand, type DispatchConfig } from '../../src/import/demand-dispatch.js';
import { sweepDemand, type TopupDeps } from '../../src/import/demand-topup.js';
import { DEFAULT_DEMAND_DAILY_QUOTA, MAX_DEMAND_DAILY_QUOTA, demandDailyQuota, recordDemand, type DemandAsk } from '../../src/import/demand.js';
import { ph } from '../../src/import/placeholder.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { transaction, type SqlClient } from '../../src/sync/store.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';
import { mfcCsv, type FixtureRow } from './fixture.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const KEY = new Uint8Array(
  Buffer.from(
    (JSON.parse(readFileSync(require.resolve('@figurecollecting/fc-api-contract/golden/key-vectors.json'), 'utf8')) as { mfcImportOccTestKey: { hex: string } })
      .mfcImportOccTestKey.hex,
    'hex',
  ),
);

let db: SyncDatabase;
let spine: FakeSpineRead;
let spineRead: SpineReadClient;
let h: SyncApp;
/** Ids the fake spine does not know. */
const unknown = new Set<string>();
const logLines: string[] = [];

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      if (request.refs.length > 200) throw new ConnectError('at most 200 refs', Code.InvalidArgument);
      const asked = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      const hits = asked.filter((i) => i !== '' && !unknown.has(i));
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: hits.map((id) => ({ productId: `00000000-0000-4000-8000-${id.padStart(12, '0').slice(-12)}`, requestedAs: [{ sourceItem: { site: 'mfc', nativeId: id } }] })),
          unresolved: asked.filter((i) => unknown.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })),
          coverage: {},
        }),
        nextPageToken: '',
      });
    },
  });
  spineRead = new SpineReadClient(spine.baseUrl);
  // No demandQuota: the import takes the default, as productionConnectOptions does with the setting unset.
  h = await startSyncApp(db.app, undefined, undefined, undefined, { import: { db: db.app, spineRead, occIdKey: KEY, lockTimeoutMs: 5_000 } }, (line) => logLines.push(line));
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

let next = 8_100_000;
/** `n` fresh ids the spine does not know. */
function misses(n: number): string[] {
  const out = Array.from({ length: n }, () => String((next += 1)));
  for (const id of out) unknown.add(id);
  return out;
}
const row = (id: string, status: FixtureRow['status'] = 'Owned'): FixtureRow => ({ id, status, count: '1', score: '', wishability: '0', note: '' });
const sorted = (xs: readonly string[]) => [...xs].sort();
async function utcDay(offset = 0): Promise<string> {
  return (await db.admin.query<{ d: string }>(`SELECT to_char((now() AT TIME ZONE 'UTC')::date + $1::integer, 'YYYY-MM-DD') AS d`, [offset])).rows[0]!.d;
}
async function demandOf(list: readonly string[]): Promise<Map<string, { priority: number; state: string; dispatches: number }>> {
  const { rows } = await db.admin.query<{ mfc_id: string; priority: number; state: string; dispatches: number }>(
    'SELECT mfc_id, priority, state, dispatches FROM mfc_demand WHERE mfc_id = ANY($1::text[])',
    [list],
  );
  return new Map(rows.map((r) => [r.mfc_id, { priority: r.priority, state: r.state, dispatches: r.dispatches }]));
}
async function quota(userId: string): Promise<{ day: string; released: number }[]> {
  return (await db.admin.query<{ day: string; released: number }>("SELECT to_char(day, 'YYYY-MM-DD') AS day, released FROM import_demand_quota WHERE user_id = $1 ORDER BY day", [userId])).rows;
}
const log = { info: () => {}, warn: () => {}, error: () => {} };
const topup = (over: Partial<TopupDeps> = {}): TopupDeps => ({ db: db.app, spineRead, log, lockTimeoutMs: 5_000, ...over });
/** A member holding placeholder row bases, written directly (the top-up reads row bases only). */
async function seedMember(list: readonly { id: string; kind: 'owned' | 'ordered' | 'wished' }[]): Promise<string> {
  const userId = randomUUID();
  await db.admin.query('INSERT INTO app_user (id) VALUES ($1)', [userId]);
  await db.admin.query(
    `INSERT INTO import_row_base (user_id, mfc_id, head_id, kind, count, fields, import_number)
     SELECT $1, t.id, t.head, t.kind, 1, '{}'::jsonb, 1 FROM unnest($2::text[], $3::uuid[], $4::text[]) AS t(id, head, kind)`,
    [userId, list.map((x) => x.id), list.map((x) => ph('mfc', x.id)), list.map((x) => x.kind)],
  );
  return userId;
}
async function enrolled(): Promise<string> {
  const userId = randomUUID();
  await db.admin.query('INSERT INTO app_user (id) VALUES ($1)', [userId]);
  return userId;
}

describe('A7: the DEMAND_DAILY_QUOTA setting', () => {
  it('unset or blank is 2,000; 0 and 20,000 are taken; anything else is refused', () => {
    expect([DEFAULT_DEMAND_DAILY_QUOTA, MAX_DEMAND_DAILY_QUOTA]).toEqual([2_000, 20_000]);
    expect(demandDailyQuota({})).toBe(2_000);
    expect(demandDailyQuota({ DEMAND_DAILY_QUOTA: '  ' })).toBe(2_000);
    expect(demandDailyQuota({ DEMAND_DAILY_QUOTA: '0' })).toBe(0);
    expect(demandDailyQuota({ DEMAND_DAILY_QUOTA: ' 500 ' })).toBe(500);
    expect(demandDailyQuota({ DEMAND_DAILY_QUOTA: '20000' })).toBe(20_000);
    for (const bad of ['20001', '-1', '2k', '1e3', '2000.0', '0x10', '+5', '100000', '２０００']) {
      expect(() => demandDailyQuota({ DEMAND_DAILY_QUOTA: bad }), bad).toThrow(/DEMAND_DAILY_QUOTA/);
    }
  });

  it('a bad value stops the process at boot: productionConnectOptions refuses it; a good one reaches the import', () => {
    const pool = {} as never;
    expect(() => productionConnectOptions(pool, { DEMAND_DAILY_QUOTA: '2k' })).toThrow(/DEMAND_DAILY_QUOTA/);
    expect(productionConnectOptions(pool, {}).import?.demandQuota).toBe(2_000);
    expect(productionConnectOptions(pool, { DEMAND_DAILY_QUOTA: '9000' }).import?.demandQuota).toBe(9_000);
  });
});

describe('A2: 0012 on a database holding 0011 data', () => {
  const DB11 = 'fccoord11';
  const exec = async (cmd: string[], env: Record<string, string> = {}) => db.container.exec(cmd, { env });
  const asSuper = (sql: string) => exec(['psql', '-U', 'postgres', '-d', DB11, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
  const migrate = (dir: string) => exec(['sh', '/repo/scripts/migrate.sh', dir], { PGUSER: 'fc_coordinator_migrator', PGPASSWORD: 'migrator-pw', PGDATABASE: DB11 });

  beforeAll(async () => {
    expect((await exec(['psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${DB11} OWNER fc_coordinator_migrator`])).exitCode).toBe(0);
    expect((await exec(['sh', '-c', 'mkdir -p /tmp/m11 && cp /repo/migrations/000*.sql /repo/migrations/0010_*.sql /repo/migrations/0011_*.sql /tmp/m11/'])).exitCode).toBe(0);
    // The 0012 rollout as it ran: the files up to 0012 (later files have their own tests).
    expect((await exec(['sh', '-c', 'mkdir -p /tmp/m12 && cp /tmp/m11/*.sql /repo/migrations/0012_*.sql /tmp/m12/'])).exitCode).toBe(0);
    const at11 = await migrate('/tmp/m11');
    expect(at11.exitCode, at11.output).toBe(0);
    expect(at11.output).toContain('applied=12 skipped=0');
    // 0011 data: a member at 0011's cap, a pending and a dispatched id.
    const seeded = await asSuper(
      `INSERT INTO app_user (id) VALUES ('11111111-1111-4111-8111-111111111111');
       INSERT INTO import_demand_quota (user_id, day, released) VALUES ('11111111-1111-4111-8111-111111111111', current_date, 500);
       INSERT INTO mfc_demand (mfc_id) VALUES ('101');
       INSERT INTO mfc_demand (mfc_id, dispatched_at, dispatches, state) VALUES ('102', now(), 1, 'dispatched');`,
    );
    expect(seeded.exitCode, seeded.output).toBe(0);
  }, 120_000);

  it('the file takes import_demand_quota first, then mfc_demand (the order recordDemand and the dispatch use), under a lock timeout', () => {
    const sql = readFileSync(path.join(REPO, 'migrations', '0012_demand_quota_order.sql'), 'utf8').replace(/--.*$/gm, '');
    const quotaAt = sql.indexOf('ALTER TABLE import_demand_quota');
    const demandAt = sql.indexOf('ALTER TABLE mfc_demand');
    expect(sql.indexOf("SET lock_timeout = '5s'")).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf("SET lock_timeout = '5s'")).toBeLessThan(quotaAt);
    expect(quotaAt).toBeGreaterThan(0);
    expect(quotaAt).toBeLessThan(demandAt);
  });

  it('an import holding import_demand_quota past the lock timeout fails the file whole (no column, no ledger row); the re-run applies it', async () => {
    const holder = new pg.Client({ host: db.container.getHost(), port: db.container.getMappedPort(5432), user: 'postgres', password: 'postgres', database: DB11 });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE import_demand_quota IN ROW EXCLUSIVE MODE');
      const t0 = Date.now();
      const blocked = await migrate('/tmp/m12');
      expect(blocked.exitCode).not.toBe(0);
      expect(blocked.output).toMatch(/lock timeout/);
      expect(Date.now() - t0).toBeLessThan(30_000);
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
    }
    expect((await asSuper("SELECT count(*) FROM information_schema.columns WHERE table_name = 'mfc_demand' AND column_name = 'priority'")).stdout.trim()).toBe('0');
    expect((await asSuper("SELECT count(*) FROM schema_migrations WHERE filename LIKE '0012%'")).stdout.trim()).toBe('0');

    const relfiles = "SELECT relname || ' ' || relfilenode FROM pg_class WHERE relname IN ('mfc_demand', 'import_demand_quota') ORDER BY relname";
    const before = (await asSuper(relfiles)).stdout;
    const run = await migrate('/tmp/m12');
    expect(run.exitCode, run.output).toBe(0);
    // The Job line the rollout expects.
    expect(run.output).toContain('applied=1 skipped=12');
    // No rewrite: both tables keep their files.
    expect((await asSuper(relfiles)).stdout).toBe(before);
  }, 120_000);

  it('keeps the 0011 rows as they were, priority 0 (Owned) on each', async () => {
    expect((await asSuper("SELECT mfc_id || ' ' || state || ' ' || dispatches || ' ' || priority FROM mfc_demand ORDER BY mfc_id")).stdout.trim().split('\n')).toEqual([
      '101 pending 0 0',
      '102 dispatched 1 0',
    ]);
    expect((await asSuper('SELECT released FROM import_demand_quota')).stdout.trim()).toBe('500');
  });

  it('takes released 20,000 and refuses 20,001 and -1; takes priority 0 to 2 and refuses 3 and -1', async () => {
    const u = '11111111-1111-4111-8111-111111111111';
    expect((await asSuper(`UPDATE import_demand_quota SET released = 20000 WHERE user_id = '${u}'`)).exitCode).toBe(0);
    for (const bad of ['20001', '-1']) {
      const r = await asSuper(`UPDATE import_demand_quota SET released = ${bad} WHERE user_id = '${u}'`);
      expect(r.exitCode, bad).not.toBe(0);
      expect(r.output).toMatch(/import_demand_quota_released_check/);
    }
    for (const p of [0, 1, 2]) expect((await asSuper(`UPDATE mfc_demand SET priority = ${p} WHERE mfc_id = '101'`)).exitCode).toBe(0);
    for (const bad of ['3', '-1']) {
      const r = await asSuper(`UPDATE mfc_demand SET priority = ${bad} WHERE mfc_id = '101'`);
      expect(r.exitCode, bad).not.toBe(0);
      expect(r.output).toMatch(/mfc_demand_priority_class/);
    }
  });

  it('builds the pick index, valid, on pending rows by day plus twice the class, then id; the old index stays', async () => {
    const idx = await asSuper(
      "SELECT c.relname || ' ' || i.indisvalid || ' ' || pg_get_indexdef(i.indexrelid) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = 'mfc_demand'::regclass AND c.relname <> 'mfc_demand_pkey' ORDER BY c.relname",
    );
    expect(idx.stdout.trim().split('\n')).toEqual([
      "mfc_demand_pick_idx true CREATE INDEX mfc_demand_pick_idx ON public.mfc_demand USING btree (((first_requested_on + (2 * priority))), mfc_id) WHERE (state = 'pending'::text)",
      'mfc_demand_undispatched_idx true CREATE INDEX mfc_demand_undispatched_idx ON public.mfc_demand USING btree (first_requested_on, mfc_id) WHERE (dispatches = 0)',
    ]);
  });
});

describe('A6: what mfc_demand holds', () => {
  it('no user, no uuid, no sequence, and no timestamp column besides dispatched_at', async () => {
    const { rows } = await db.admin.query<{ column_name: string; data_type: string; column_default: string | null; is_identity: string }>(
      "SELECT column_name, data_type, column_default, is_identity FROM information_schema.columns WHERE table_name = 'mfc_demand' ORDER BY ordinal_position",
    );
    expect(rows.map((r) => `${r.column_name} ${r.data_type}`)).toEqual([
      'mfc_id text',
      'first_requested_on date',
      'last_requested_on date',
      'dispatched_at timestamp with time zone',
      'dispatches integer',
      'state text',
      'priority smallint',
    ]);
    expect(rows.filter((r) => r.is_identity === 'YES' || (r.column_default ?? '').includes('nextval'))).toEqual([]);
  });

  it('two members asking for one id, Owned and Wished, in either order: one row at 0 (Owned)', async () => {
    const [x, y] = misses(2);
    const a = await enrolled();
    const b = await enrolled();
    await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'wished' }, { id: y!, kind: 'owned' }], 2_000));
    await transaction(db.app, (tx) => recordDemand(tx, b, [{ id: x!, kind: 'owned' }, { id: y!, kind: 'wished' }], 2_000));
    const got = await demandOf([x!, y!]);
    expect([got.get(x!)?.priority, got.get(y!)?.priority]).toEqual([0, 0]);
    // The second asker added nothing new: the id was already queued.
    expect(await quota(b)).toEqual([]);
  });

  it('Ordered after Wished lowers the class to 1; a later Wished never raises it', async () => {
    const [x] = misses(1);
    const a = await enrolled();
    await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'wished' }], 2_000));
    expect((await demandOf([x!])).get(x!)?.priority).toBe(2);
    await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'ordered' }], 2_000));
    expect((await demandOf([x!])).get(x!)?.priority).toBe(1);
    await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'wished' }], 2_000));
    expect((await demandOf([x!])).get(x!)?.priority).toBe(1);
  });

  it('CHAL1 S3: a same-day repeat at the same or a higher class writes no row version (xmin unchanged)', async () => {
    const [x] = misses(1);
    const a = await enrolled();
    const b = await enrolled();
    await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'ordered' }], 2_000));
    const xmin = async () => (await db.admin.query<{ x: string }>('SELECT xmin::text AS x FROM mfc_demand WHERE mfc_id = $1', [x])).rows[0]!.x;
    const before = await xmin();
    await transaction(db.app, (tx) => recordDemand(tx, b, [{ id: x!, kind: 'ordered' }], 2_000));
    await transaction(db.app, (tx) => recordDemand(tx, b, [{ id: x!, kind: 'wished' }], 2_000));
    expect(await xmin()).toBe(before);
  });

  it('a repeat never re-arms a sent row: state, dispatches and dispatched_at stay as the dispatch left them', async () => {
    const [x] = misses(1);
    const a = await enrolled();
    await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'wished' }], 2_000));
    await db.admin.query("UPDATE mfc_demand SET dispatches = 1, dispatched_at = now() - interval '1 hour', state = 'dispatched' WHERE mfc_id = $1", [x]);
    const before = (await db.admin.query('SELECT dispatched_at, dispatches, state, first_requested_on FROM mfc_demand WHERE mfc_id = $1', [x])).rows;
    await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'owned' }], 2_000));
    expect((await db.admin.query('SELECT dispatched_at, dispatches, state, first_requested_on FROM mfc_demand WHERE mfc_id = $1', [x])).rows).toEqual(before);
  });

  it('one id asked twice in one call (Wished, then Owned) is one row at the lower class, and one of the quota', async () => {
    const [x] = misses(1);
    const a = await enrolled();
    expect(await transaction(db.app, (tx) => recordDemand(tx, a, [{ id: x!, kind: 'wished' }, { id: x!, kind: 'owned' }], 2_000))).toBe(1);
    expect((await demandOf([x!])).get(x!)?.priority).toBe(0);
    expect((await quota(a)).map((q) => q.released)).toEqual([1]);
  });
});

describe('A4: the quota cut falls on Wished first', () => {
  it('recordDemand sorts Owned, Ordered, Wished, stable by line, before it cuts', async () => {
    const list = misses(8);
    const asks: DemandAsk[] = [
      { id: list[0]!, kind: 'wished' },
      { id: list[1]!, kind: 'ordered' },
      { id: list[2]!, kind: 'wished' },
      { id: list[3]!, kind: 'owned' },
      { id: list[4]!, kind: 'ordered' },
      { id: list[5]!, kind: 'owned' },
      { id: list[6]!, kind: 'wished' },
      { id: list[7]!, kind: 'owned' },
    ];
    const a = await enrolled();
    // Quota 4: the three Owned, then the first Ordered by line.
    expect(await transaction(db.app, (tx) => recordDemand(tx, a, asks, 4))).toBe(4);
    const got = await demandOf(list);
    expect(sorted([...got.keys()])).toEqual(sorted([list[3]!, list[5]!, list[7]!, list[1]!]));
    expect([list[3], list[5], list[7], list[1]].map((id) => got.get(id!)?.priority)).toEqual([0, 0, 0, 1]);
    // The next call that day finds the quota spent.
    expect(await transaction(db.app, (tx) => recordDemand(tx, a, asks, 4))).toBe(0);
    // A quota of 0 records nothing, and still marks the day when asked to.
    const b = await enrolled();
    expect(await transaction(db.app, (tx) => recordDemand(tx, b, asks, 0, '2026-12-01', true))).toBe(0);
    expect(await quota(b)).toEqual([{ day: '2026-12-01', released: 0 }]);
  });

  it('the top-up reads Owned row bases first, then Ordered, then Wished: 600 Wished lines ahead of them do not take the day', async () => {
    // The sweep stops looking up once a 500-id step covers the quota, so the class order must hold in the read itself.
    const wished = misses(600);
    const [o1, ord, o2] = misses(3);
    const m = await seedMember([...wished.map((id) => ({ id, kind: 'wished' as const })), { id: o1!, kind: 'owned' }, { id: ord!, kind: 'ordered' }, { id: o2!, kind: 'owned' }]);
    const day = await utcDay(1);
    const counts = await sweepDemand(topup({ day: () => day, quota: 3 }));
    expect(counts.skipped).toBe(0);
    expect(sorted([...(await demandOf([...wished, o1!, ord!, o2!])).keys()])).toEqual(sorted([o1!, o2!, ord!]));
    expect(await quota(m)).toEqual([{ day, released: 3 }]);
    await db.admin.query('DELETE FROM import_row_base WHERE user_id = $1', [m]);
  });
});

describe('the top-up fills a quota above its 2,000 lookups', () => {
  it('quota 3,000 and 2,500 unknown placeholders: all 2,500 queued in one day', async () => {
    const list = misses(2_500);
    const m = await seedMember(list.map((id) => ({ id, kind: 'owned' as const })));
    const day = await utcDay(1);
    const counts = await sweepDemand(topup({ day: () => day, quota: 3_000 }));
    expect(counts.skipped).toBe(0);
    expect((await demandOf(list)).size).toBe(2_500);
    expect(await quota(m)).toEqual([{ day, released: 2_500 }]);
    await db.admin.query('DELETE FROM import_row_base WHERE user_id = $1', [m]);
  });
});

describe('CHAL1 B1: the top-up keeps 1df1785\'s window for any mix of classes', () => {
  /** Days from `from` (inclusive) until every id of `targets` is in mfc_demand, sweeping once a day; 0 = never within `max`. */
  async function daysUntilQueued(targets: readonly string[], from: string, max: number, quota: number): Promise<number> {
    for (let d = 0; d < max; d += 1) {
      const day = new Date(Date.parse(`${from}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
      await sweepDemand(topup({ day: () => day, quota }));
      if ((await demandOf(targets)).size === targets.length) return d + 1;
    }
    return 0;
  }
  /** A deterministic PRNG (LCG), so a failing mix can be replayed. */
  function rng(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x80000000;
    };
  }

  it("the challenger's fixture: 1,500 known Owned and 600 known Wished ahead of 100 unknown Wished, all 100 queued on day 1", async () => {
    // 4,000 row bases of one import, ids of one width, so a base's window position is its id order.
    const id = (p: number) => String(9_000_000 + p);
    const list = Array.from({ length: 4_000 }, (_, p) => ({ id: id(p), kind: (p >= 2_000 && p < 3_500 ? 'owned' : 'wished') as 'owned' | 'wished' }));
    const targets = list.slice(600, 700).map((x) => x.id);
    for (const t of targets) unknown.add(t);
    const m = await seedMember(list);
    expect(await daysUntilQueued(targets, '2027-02-01', 10, 2_000)).toBe(1);
    await db.admin.query('DELETE FROM import_row_base WHERE user_id = $1', [m]);
  }, 120_000);

  // Under 5,000 rows here (the coverage gate's child runs this file); the 8,000-row worst case at a
  // quota of 1,000 is in placeholder-budget.test.ts.
  for (const [quota, seed, share] of [
    [2_000, 11, 0.25],
    [2_000, 12, 0.9],
    [500, 13, 0.25],
    [500, 14, 0.9],
  ] as const) {
    it(`any mix (seed ${seed}, quota ${quota}): 4,500 bases of random class, ${share * 100} % unknown, all queued within the bound in demand-topup.ts`, async () => {
      const next = rng(seed);
      const kinds = ['owned', 'ordered', 'wished'] as const;
      const base = 9_100_000 + seed * 10_000;
      const list = Array.from({ length: 4_500 }, (_, p) => ({ id: String(base + p), kind: kinds[Math.floor(next() * 3)]! }));
      const targets = list.filter(() => next() < share).map((x) => x.id);
      for (const t of targets) unknown.add(t);
      const m = await seedMember(list);
      // C = max(2,000, quota) = 2,000 here: 3 windows, the last a part one. THE BOUND: ceil(C / Q) * ceil(n / C).
      const bound = Math.ceil(2_000 / quota) * Math.ceil(4_500 / 2_000);
      const took = await daysUntilQueued(targets, '2027-03-01', bound, quota);
      await db.admin.query('DELETE FROM import_row_base WHERE user_id = $1', [m]);
      expect(took, `${targets.length} unknown ids, bound ${bound} days`).toBeGreaterThan(0);
    }, 240_000);
  }
});

describe('A1: 2,000 unknown ids at import, the 2,001st by the next day\'s top-up', () => {
  it('one import of 2,001 misses (a Wished line first): the 2,000 Owned queued at import, the Wished one the next UTC day', async () => {
    const m = await SyncCaller.enrol(h);
    const list = misses(2_001);
    const rows = [row(list[0]!, 'Wished'), ...list.slice(1).map((id) => row(id))];
    const t0 = Date.now();
    expect(ok(await m.importMfcExport({ csvText: mfcCsv(rows), exportDate: '2026-12-01' }))).toMatchObject({ added: 2_001, unresolved: [] });
    const importMs = Date.now() - t0;
    const today = await utcDay();
    let got = await demandOf(list);
    expect(got.size).toBe(2_000);
    expect(got.has(list[0]!)).toBe(false);
    expect([...got.values()].every((d) => d.priority === 0 && d.state === 'pending')).toBe(true);
    expect(await quota(m.userId)).toEqual([{ day: today, released: 2_000 }]);

    // The same day's sweep adds nothing; the next day's adds the Wished one, at class 2.
    await sweepDemand(topup({ day: () => today }));
    expect((await demandOf(list)).size).toBe(2_000);
    const tomorrow = await utcDay(1);
    await sweepDemand(topup({ day: () => tomorrow }));
    got = await demandOf(list);
    expect(got.size).toBe(2_001);
    expect(got.get(list[0]!)?.priority).toBe(2);
    expect(await quota(m.userId)).toEqual([
      { day: today, released: 2_000 },
      { day: tomorrow, released: 1 },
    ]);
    // A9: the import's log names no requested id.
    expect(logLines.some((l) => list.some((id) => l.includes(id)))).toBe(false);
    expect(importMs).toBeLessThan(60_000);
  }, 120_000);
});

describe('A3: F15 at 2,000, an import and a sweep for one member at once', () => {
  it('the import succeeds, the sweep skips nobody, and the day stays within the quota with no CHECK error', async () => {
    const m = await SyncCaller.enrol(h);
    const list = misses(2_400);
    // One placeholder makes the member due for the sweep once their day's quota row is gone.
    ok(await m.importMfcExport({ csvText: mfcCsv([row(list[0]!)]), exportDate: '2026-12-01' }));
    await db.admin.query('DELETE FROM import_demand_quota WHERE user_id = $1', [m.userId]);
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [list]);
    const today = await utcDay();
    const [imp, swept] = await Promise.all([
      m.importMfcExport({ csvText: mfcCsv(list.map((id) => row(id))), exportDate: '2026-12-02' }),
      sweepDemand(topup({ day: () => today, lockTimeoutMs: 20_000 })),
    ]);
    expect(imp.ok ? 'ok' : `${imp.code}: ${imp.message}`).toBe('ok');
    expect(swept.skipped).toBe(0);
    const q = await quota(m.userId);
    expect(q).toHaveLength(1);
    expect(q[0]!.released).toBe(2_000);
    expect((await demandOf(list)).size).toBe(2_000);
  }, 120_000);
});

describe('A5: the dispatch pick ages by day and class', () => {
  it("today's Owned before Wished of 3 days ago; Wished of 5 days ago before today's Owned; Ordered between", async () => {
    await db.admin.query('DELETE FROM mfc_demand');
    // [id, days ago, class]: keys (day + 2 * class) relative to today: 101 -> -1, 102 -> 0, 103 -> +1, 104 -> +1, 105 -> +2.
    const fixture: [string, number, number][] = [
      ['105', 0, 1], // Ordered today
      ['104', 3, 2], // Wished 3 days ago
      ['103', 1, 1], // Ordered yesterday
      ['102', 0, 0], // Owned today
      ['101', 5, 2], // Wished 5 days ago
      ['100', 9, 0], // already sent: never picked again
      ['99', 9, 0], // closed as resolved, never sent (U3-5's state): never picked
    ];
    for (const [id, ago, cls] of fixture) {
      await db.admin.query(
        "INSERT INTO mfc_demand (mfc_id, first_requested_on, last_requested_on, priority) VALUES ($1, (now() AT TIME ZONE 'UTC')::date - $2::integer, (now() AT TIME ZONE 'UTC')::date, $3)",
        [id, ago, cls],
      );
    }
    await db.admin.query("UPDATE mfc_demand SET state = 'dispatched', dispatches = 1, dispatched_at = now() WHERE mfc_id = '100'");
    await db.admin.query("UPDATE mfc_demand SET state = 'resolved' WHERE mfc_id = '99'");
    const posted: string[] = [];
    const cfg: DispatchConfig = { scrapeUrl: 'http://127.0.0.1:9/ingest/scrape', perRun: 100, timeoutMs: 1_000 };
    const counts = await dispatchDemand(db.app as never, cfg, (_c, url) => {
      posted.push(url.slice(url.lastIndexOf('/') + 1));
      return Promise.resolve(202);
    });
    expect(counts).toMatchObject({ selected: 5, sent: 5, stopped: 'none' });
    // 103 and 104 tie on the key: id breaks it.
    expect(posted).toEqual(['101', '102', '103', '104', '105']);
  });

  it('CHAL1 S1: a picked row is always stamped, a pending row with dispatches 1 included: it is sent once, never again', async () => {
    await db.admin.query('DELETE FROM mfc_demand');
    await db.admin.query("INSERT INTO mfc_demand (mfc_id, dispatches, state) VALUES ('777', 1, 'pending')");
    const posted: string[] = [];
    const cfg: DispatchConfig = { scrapeUrl: 'http://127.0.0.1:9/ingest/scrape', perRun: 50, timeoutMs: 1_000 };
    const post = (_c: DispatchConfig, url: string) => {
      posted.push(url.slice(url.lastIndexOf('/') + 1));
      return Promise.resolve(202);
    };
    expect(await dispatchDemand(db.app as never, cfg, post)).toMatchObject({ selected: 1, sent: 1 });
    expect(await dispatchDemand(db.app as never, cfg, post)).toMatchObject({ selected: 0, sent: 0 });
    expect(posted).toEqual(['777']);
    expect((await db.admin.query('SELECT state, dispatches FROM mfc_demand WHERE mfc_id = $1', ['777'])).rows).toEqual([{ state: 'dispatched', dispatches: 2 }]);
  });

  it("the dispatch's pick uses the pick index", async () => {
    const client = await db.admin.connect();
    try {
      await client.query('BEGIN');
      // A handful of rows: the planner would sort them. With a scan that cannot sort, the index must give the order itself.
      await client.query('SET LOCAL enable_seqscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');
      await client.query('SET LOCAL enable_sort = off');
      const plan = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${PICK}`, [50]);
      await client.query('ROLLBACK');
      const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(text).toMatch(/Index Scan using mfc_demand_pick_idx/);
      // The order comes from the index: no sort step.
      expect(text).not.toMatch(/Sort/);
    } finally {
      client.release();
    }
  });
});

describe('A8 and ROLLBACK: the 1df1785 SQL still runs on a 0012 database', () => {
  // Frozen from 1df1785 (src/import/demand.ts, demand-topup.ts and demand-dispatch.ts): the image a rollback runs.
  const OLD_QUOTA = 500;
  const DAY = "coalesce($2::date, (now() AT TIME ZONE 'UTC')::date)";
  async function oldRecordDemand(tx: SqlClient, userId: string, ids: readonly string[], day: string | null = null, markDay = false): Promise<number> {
    const want = ids.filter((id) => /^[1-9][0-9]{0,15}$/.test(id));
    if (want.length === 0 && !markDay) return 0;
    await tx.query(`DELETE FROM import_demand_quota WHERE user_id = $1 AND day < ${DAY} - 1`, [userId, day]);
    const used = (await tx.query<{ released: number }>(`SELECT released FROM import_demand_quota WHERE user_id = $1 AND day = ${DAY}`, [userId, day])).rows[0]?.released ?? 0;
    const known = new Set((await tx.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [want])).rows.map((r) => r.mfc_id));
    const fresh = want.filter((id) => !known.has(id)).slice(0, Math.max(0, OLD_QUOTA - used));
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
  const OLD_PICK = 'SELECT mfc_id FROM mfc_demand WHERE dispatches = 0 ORDER BY first_requested_on, mfc_id LIMIT $1';
  const OLD_STAMP = "UPDATE mfc_demand SET dispatched_at = now(), dispatches = dispatches + 1, state = 'dispatched' WHERE mfc_id = $1 AND dispatches = 0";

  it('a member at released 1,500: the old import adds nothing and touches the known ids; the old top-up marks the day; no CHECK error', async () => {
    const m = await enrolled();
    const today = await utcDay();
    const [seen] = misses(1);
    await transaction(db.app, (tx) => recordDemand(tx, m, [{ id: seen!, kind: 'wished' }], 2_000));
    await db.admin.query('UPDATE import_demand_quota SET released = 1500 WHERE user_id = $1', [m]);
    await db.admin.query('UPDATE mfc_demand SET last_requested_on = last_requested_on - 1 WHERE mfc_id = $1', [seen]);
    const fresh = misses(3);
    // The old import: max(0, 500 - 1,500) = 0 new ids; the known one is touched; no quota write.
    expect(await transaction(db.app, (tx) => oldRecordDemand(tx, m, [seen!, ...fresh]))).toBe(0);
    expect((await demandOf([seen!, ...fresh])).size).toBe(1);
    expect((await demandOf([seen!])).get(seen!)?.priority).toBe(2);
    // The old top-up: left = 500 - 1,500 < 0 asks nothing, then marks the day (released + 0).
    const left = OLD_QUOTA - 1500;
    const ask = left > 0 ? fresh : [];
    expect(await transaction(db.app, (tx) => oldRecordDemand(tx, m, ask, today, true))).toBe(0);
    expect(await quota(m)).toEqual([{ day: today, released: 1500 }]);
  });

  it("a member under 500: the old INSERT (no priority) writes class 0; the old PICK and STAMP run", async () => {
    const m = await enrolled();
    const fresh = misses(2);
    expect(await transaction(db.app, (tx) => oldRecordDemand(tx, m, fresh))).toBe(2);
    expect([...(await demandOf(fresh)).values()].map((d) => d.priority)).toEqual([0, 0]);
    const picked = (await db.app.query<{ mfc_id: string }>(OLD_PICK, [100_000])).rows.map((r) => r.mfc_id);
    expect(picked).toEqual(expect.arrayContaining(fresh));
    for (const id of fresh) expect((await db.app.query(OLD_STAMP, [id])).rowCount).toBe(1);
    expect([...(await demandOf(fresh)).values()].map((d) => d.state)).toEqual(['dispatched', 'dispatched']);
  });
});
