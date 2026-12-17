// IMPORT-FILL unit 1: the import records the MFC ids the spine does not know yet (mfc_demand), anonymously,
// under a per-member daily quota (import_demand_quota). Through the real app on a real migrated Postgres,
// against a fake SpineRead that resolves every id except the ones in `unknown`. Never prod.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ImportMfcExportResponse } from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_DEMAND_DAILY_QUOTA, recordDemand, type DemandAsk } from '../../src/import/demand.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { transaction } from '../../src/sync/store.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';
import { mfcCsv, type FixtureRow } from './fixture.js';

const require = createRequire(import.meta.url);
const KEY = new Uint8Array(
  Buffer.from(
    (JSON.parse(readFileSync(require.resolve('@figurecollecting/fc-api-contract/golden/key-vectors.json'), 'utf8')) as { mfcImportOccTestKey: { hex: string } })
      .mfcImportOccTestKey.hex,
    'hex',
  ),
);
const EXPORT_DATE = '2026-09-09';
/** The daily quota these suites pin (unit 1's 500); the 2,000 default is test/import/demand-order.test.ts's. */
const Q = 500;
/** Ids asked for as Owned. */
const owned = (list: readonly string[]): DemandAsk[] => list.map((id) => ({ id, kind: 'owned' }));

let db: SyncDatabase;
let spine: FakeSpineRead;
let h: SyncApp;
const unknown = new Set<string>();
const logLines: string[] = [];

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      if (request.refs.length > 200) throw new ConnectError('at most 200 refs', Code.InvalidArgument);
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' && r.ref.value.site === 'mfc' ? r.ref.value.nativeId : ''));
      const known = ids.filter((i) => i !== '' && !unknown.has(i));
      const start = request.pageToken === '' ? 0 : Number(request.pageToken);
      const head = (id: string) => `00000000-0000-4000-8000-${id.padStart(12, '0').slice(-12)}`;
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: known.slice(start, start + 50).map((id) => ({ productId: head(id), requestedAs: [{ sourceItem: { site: 'mfc', nativeId: id } }] })),
          unresolved: start === 0 ? ids.filter((i) => unknown.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) : [],
          coverage: {},
        }),
        nextPageToken: start + 50 < known.length ? String(start + 50) : '',
      });
    },
  });
  h = await startSyncApp(
    db.app,
    undefined,
    undefined,
    undefined,
    { import: { db: db.app, spineRead: new SpineReadClient(spine.baseUrl), occIdKey: KEY, lockTimeoutMs: 2_000, demandQuota: Q } },
    (line) => logLines.push(line),
  );
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

const row = (id: string, status: FixtureRow['status'] = 'Owned'): FixtureRow => ({ id, status, count: '1', score: '', wishability: '0', note: '' });

let next = 7_000_000;
/** `n` fresh ids; the spine does not know them when `miss`. */
function ids(n: number, miss: boolean): string[] {
  const out = Array.from({ length: n }, () => String((next += 1)));
  if (miss) for (const id of out) unknown.add(id);
  return out;
}

async function demandRows(): Promise<{ mfc_id: string; dispatches: number; dispatched_at: Date | null; state: string; first_requested_on: string; last_requested_on: string }[]> {
  return (
    await db.admin.query(
      "SELECT mfc_id, dispatches, dispatched_at, state, to_char(first_requested_on, 'YYYY-MM-DD') AS first_requested_on, to_char(last_requested_on, 'YYYY-MM-DD') AS last_requested_on FROM mfc_demand ORDER BY mfc_id",
    )
  ).rows;
}
/** The database's UTC date, YYYY-MM-DD. */
async function utcToday(): Promise<string> {
  return (await db.admin.query<{ d: string }>("SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d")).rows[0]!.d;
}
function shuffle<T>(xs: readonly T[], seed: number): T[] {
  const a = [...xs];
  let s = seed;
  for (let i = a.length - 1; i > 0; i -= 1) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
async function demandHas(list: readonly string[]): Promise<string[]> {
  return (await db.admin.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_demand WHERE mfc_id = ANY($1::text[]) ORDER BY mfc_id', [list])).rows.map((r) => r.mfc_id);
}
async function quota(userId: string): Promise<{ day: string; released: number }[]> {
  return (await db.admin.query<{ day: string; released: number }>("SELECT to_char(day, 'YYYY-MM-DD') AS day, released FROM import_demand_quota WHERE user_id = $1 ORDER BY day", [userId])).rows;
}
const sorted = (list: readonly string[]) => [...list].sort();

describe('the demand tables', () => {
  it('mfc_demand carries no member: no user, sub, email, token or import column, and no uuid', async () => {
    const { rows } = await db.admin.query<{ column_name: string; data_type: string }>(
      "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'mfc_demand' ORDER BY ordinal_position",
    );
    expect(rows.map((r) => r.column_name)).toEqual(['mfc_id', 'first_requested_on', 'last_requested_on', 'dispatched_at', 'dispatches', 'state', 'priority']);
    // The request clock is a UTC date, never an instant an import also stamps.
    expect(rows.map((r) => r.data_type)).toEqual(['text', 'date', 'date', 'timestamp with time zone', 'integer', 'text', 'smallint']);
    expect(rows.some((r) => r.data_type === 'uuid')).toBe(false);
  });

  it('refuses every id off the dispatchable shape at insert, as the application role', async () => {
    const hostile = ['123?_tb=item', '123#x', '0123', '1e5', '１２３', '-1', '12345678901234567', '123/../x', '%3F', '123\n', '', '0'];
    for (const id of hostile) {
      await expect(db.app.query('INSERT INTO mfc_demand (mfc_id) VALUES ($1)', [id]), JSON.stringify(id)).rejects.toThrow(/mfc_demand_id_shape/);
    }
    await expect(db.app.query("INSERT INTO mfc_demand (mfc_id, state) VALUES ('9', 'odd')")).rejects.toThrow(/check constraint/);
  });

  it('keeps a quota row per member and UTC day, its count 0 to the largest quota the setting takes', async () => {
    const a = await SyncCaller.enrol(h);
    await expect(db.app.query('INSERT INTO import_demand_quota (user_id, day, released) VALUES ($1, current_date, $2)', [a.userId, MAX_DEMAND_DAILY_QUOTA + 1])).rejects.toThrow(
      /check constraint/,
    );
    await expect(db.app.query('INSERT INTO import_demand_quota (user_id, day, released) VALUES (gen_random_uuid(), current_date, 1)')).rejects.toThrow(/foreign key/);
  });
});

describe('recordDemand', () => {
  it('drops every id off the dispatchable shape and records the rest', async () => {
    const m = await SyncCaller.enrol(h);
    const [x, y] = ids(2, true);
    const added = await transaction(db.app, (tx) => recordDemand(tx, m.userId, owned([x!, '12345678901234567', '0123', '1e5', '１２３', '', y!]), Q));
    expect(added).toBe(2);
    expect(await demandHas([x!, y!, '12345678901234567', '123', '0123'])).toEqual(sorted([x!, y!]));
    expect(await quota(m.userId)).toEqual([{ day: expect.any(String), released: 2 }]);
  });

  it('nothing to record writes no quota row, unless the day is to be marked', async () => {
    const m = await SyncCaller.enrol(h);
    expect(await transaction(db.app, (tx) => recordDemand(tx, m.userId, owned(['12345678901234567']), Q))).toBe(0);
    expect(await quota(m.userId)).toEqual([]);
    expect(await transaction(db.app, (tx) => recordDemand(tx, m.userId, [], Q, '2026-12-01', true))).toBe(0);
    expect(await quota(m.userId)).toEqual([{ day: '2026-12-01', released: 0 }]);
  });
});

describe('an import with misses', () => {
  let a: SyncCaller;
  let first: ImportMfcExportResponse;
  const known = ids(7, false);
  const misses = ids(41, true);
  // 48 rows, the misses spread through the export.
  const rows = [...known, ...misses].map((id, i) => ({ id, i, k: (i * 31) % 48 })).sort((x, y) => x.k - y.k).map(({ id }) => row(id));

  beforeAll(async () => {
    a = await SyncCaller.enrol(h);
    first = ok(await a.importMfcExport({ csvText: mfcCsv(rows), exportDate: EXPORT_DATE }));
  });

  it('answers 7 resolved and imports all 48, the 41 misses as placeholders: none unresolved', () => {
    expect(first).toMatchObject({ resolved: 7, added: 48, occurrencesAdded: 48, importNumber: 1, conflictsPending: 0, review: [], applied: [], unresolved: [] });
  });

  it('records the 41 misses, pending, once each, and none of the resolved ids', async () => {
    expect(await demandHas([...known, ...misses])).toEqual(sorted(misses));
    const mine = (await demandRows()).filter((d) => misses.includes(d.mfc_id));
    expect(mine.every((d) => d.dispatches === 0 && d.dispatched_at === null && d.state === 'pending')).toBe(true);
    expect(await quota(a.userId)).toEqual([{ day: expect.any(String), released: 41 }]);
  });

  it('stores no trace of the member in mfc_demand, and logs no requested id', async () => {
    const { rows: all } = await db.admin.query<{ t: string }>('SELECT row_to_json(d)::text AS t FROM mfc_demand d');
    expect(all.some((r) => r.t.includes(a.userId))).toBe(false);
    expect(logLines.some((l) => misses.some((id) => l.includes(id)))).toBe(false);
  });

  it('a re-import of the same export adds nothing, re-arms nothing and spends no quota', async () => {
    // Stand in for a dispatch: the re-import must leave it as it is.
    await db.admin.query("UPDATE mfc_demand SET dispatches = 1, dispatched_at = now() - interval '1 hour', state = 'dispatched' WHERE mfc_id = $1", [misses[0]]);
    const before = await demandRows();
    const again = ok(await a.importMfcExport({ csvText: mfcCsv(rows), exportDate: EXPORT_DATE }));
    expect(again).toMatchObject({ unresolved: [], facetsWritten: 1 });
    const after = await demandRows();
    expect(after).toEqual(before);
    expect(await quota(a.userId)).toEqual([{ day: expect.any(String), released: 41 }]);
  });

  it('touches last_requested_on at most once a UTC day, and never first_requested_on, the dispatch state or the quota', async () => {
    await db.admin.query('UPDATE mfc_demand SET last_requested_on = last_requested_on - 2 WHERE mfc_id = ANY($1::text[])', [misses]);
    const before = new Map((await demandRows()).map((d) => [d.mfc_id, d]));
    const quotaBefore = await quota(a.userId);
    ok(await a.importMfcExport({ csvText: mfcCsv(rows), exportDate: EXPORT_DATE }));
    const today = await utcToday();
    for (const d of (await demandRows()).filter((x) => misses.includes(x.mfc_id))) {
      const b = before.get(d.mfc_id)!;
      expect(b.last_requested_on < today).toBe(true);
      expect(d.last_requested_on).toBe(today);
      expect([d.first_requested_on, d.dispatches, d.dispatched_at, d.state]).toEqual([b.first_requested_on, b.dispatches, b.dispatched_at, b.state]);
    }
    // A touched id is not a new one: the quota is not charged for it.
    expect(await quota(a.userId)).toEqual(quotaBefore);
  });

  it("a second member's overlapping miss is still one row, and spends none of their quota", async () => {
    const b = await SyncCaller.enrol(h);
    const own = ids(2, true);
    const res = ok(await b.importMfcExport({ csvText: mfcCsv([row(misses[3]!), row(misses[4]!, 'Wished'), ...own.map((id) => row(id))]), exportDate: EXPORT_DATE }));
    expect(res).toMatchObject({ unresolved: [], added: 4 });
    const { rows: n } = await db.admin.query<{ n: string }>('SELECT count(*) AS n FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [[misses[3], misses[4]]]);
    expect(Number(n[0]!.n)).toBe(2);
    expect(await demandHas(own)).toEqual(sorted(own));
    expect(await quota(b.userId)).toEqual([{ day: expect.any(String), released: 2 }]);
  });

  it('a miss that has a row base (resolved before, unknown now) records nothing', async () => {
    const c = await SyncCaller.enrol(h);
    const [once] = ids(1, false);
    ok(await c.importMfcExport({ csvText: mfcCsv([row(once!)]), exportDate: EXPORT_DATE }));
    unknown.add(once!);
    const res = ok(await c.importMfcExport({ csvText: mfcCsv([row(once!)]), exportDate: EXPORT_DATE }));
    expect(res.unresolved.map((u) => u.reason)).toEqual(['no_product']);
    expect(await demandHas([once!])).toEqual([]);
    expect(await quota(c.userId)).toEqual([]);
  });

  it('an id with no row base but off the dispatchable shape (17 digits) records nothing and fails nothing', async () => {
    const d = await SyncCaller.enrol(h);
    const long = '12345678901234567';
    unknown.add(long);
    // A 0-led cell is its canonical id: a placeholder like any miss, already asked for by member a.
    const res = ok(await d.importMfcExport({ csvText: mfcCsv([row(long), row('0' + misses[5]!)]), exportDate: EXPORT_DATE }));
    expect(res.unresolved.map((u) => [u.mfcId, u.reason])).toEqual([[long, 'no_product']]);
    expect(res.added).toBe(1);
    expect(await demandHas([long])).toEqual([]);
    expect(await quota(d.userId)).toEqual([]);
  });

  it('holds no instant an import also stamps: no mfc_demand value joins to an import_run or feed_event created_at', async () => {
    // Every import above, the later-day touch included, has written its run and feed rows by now.
    const { rows: cols } = await db.admin.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'mfc_demand' AND data_type LIKE 'timestamp%' ORDER BY ordinal_position",
    );
    const joined: [string, number][] = [];
    for (const { column_name: c } of cols) {
      const { rows: n } = await db.admin.query<{ n: string }>(
        `SELECT count(*) AS n FROM mfc_demand d
          WHERE EXISTS (SELECT 1 FROM import_run r WHERE r.created_at = d.${c}) OR EXISTS (SELECT 1 FROM feed_event f WHERE f.created_at = d.${c})`,
      );
      joined.push([c, Number(n[0]!.n)]);
    }
    expect(joined.filter(([, n]) => n > 0)).toEqual([]);
  });
});

describe('two or four members importing at once over shared misses (the sorted insert)', () => {
  for (const n of [2, 4]) {
    it(`${n} members x 5 rounds, shuffled line order: every import succeeds, one row per id, quota equals inserts`, async () => {
      const failures: string[] = [];
      for (let round = 0; round < 5; round += 1) {
        const shared = ids(250, true);
        const members = await Promise.all(Array.from({ length: n }, () => SyncCaller.enrol(h)));
        const own = members.map(() => ids(120, true));
        const results = await Promise.all(
          members.map((m, i) => m.importMfcExport({ csvText: mfcCsv(shuffle([...shared, ...own[i]!], round * 31 + i + 1).map((id) => row(id))), exportDate: EXPORT_DATE })),
        );
        for (const r of results) if (!r.ok) failures.push(`${r.code}: ${r.message}`);
        expect(failures).toEqual([]); // first: a refused import would otherwise read as missing ids
        const all = [...shared, ...own.flat()];
        expect(await demandHas(all)).toHaveLength(all.length);
        const { rows: q } = await db.admin.query<{ s: string }>(
          "SELECT coalesce(sum(released), 0) AS s FROM import_demand_quota WHERE user_id = ANY($1::uuid[]) AND day = (now() AT TIME ZONE 'UTC')::date",
          [members.map((m) => m.userId)],
        );
        expect(Number(q[0]!.s)).toBe(all.length);
      }
    }, 120_000);
  }
});

describe('the daily quota', () => {
  it('a 5,000-row export with 4,500 misses records the first 500 in line order today, 500 more the next day', async () => {
    const m = await SyncCaller.enrol(h);
    const known = ids(500, false);
    const misses = ids(4_500, true);
    const rows = [...misses.slice(0, 2_000), ...known, ...misses.slice(2_000)].map((id) => row(id));
    const res = ok(await m.importMfcExport({ csvText: mfcCsv(rows), exportDate: EXPORT_DATE }));
    expect(res).toMatchObject({ resolved: 500, added: 5_000, unresolved: [] });
    expect(await demandHas(misses)).toEqual(sorted(misses.slice(0, 500)));
    expect(await quota(m.userId)).toEqual([{ day: expect.any(String), released: 500 }]);

    // The same day again: the quota is spent.
    ok(await m.importMfcExport({ csvText: mfcCsv(rows), exportDate: EXPORT_DATE }));
    expect(await demandHas(misses)).toHaveLength(500);

    // The next UTC day: yesterday's 500 stand, 500 more are recorded and today's row counts them.
    await db.admin.query("UPDATE import_demand_quota SET day = day - 1 WHERE user_id = $1", [m.userId]);
    ok(await m.importMfcExport({ csvText: mfcCsv(rows), exportDate: EXPORT_DATE }));
    expect(await demandHas(misses)).toEqual(sorted(misses.slice(0, 1_000)));
    const q = await quota(m.userId);
    expect(q.map((x) => x.released)).toEqual([500, 500]);

    // A row two days old is purged by the member's next import that has misses.
    await db.admin.query("UPDATE import_demand_quota SET day = day - 2 WHERE user_id = $1 AND released = 500 AND day < (now() AT TIME ZONE 'UTC')::date", [m.userId]);
    ok(await m.importMfcExport({ csvText: mfcCsv(rows), exportDate: EXPORT_DATE }));
    expect((await quota(m.userId)).map((x) => x.released)).toEqual([500]);
  });

  it('recordDemand called directly: 4,500 offered ids, the first 500 recorded in one pass', async () => {
    const m = await SyncCaller.enrol(h);
    const misses = ids(4_500, true);
    await transaction(db.app, (tx) => recordDemand(tx, m.userId, owned(misses), Q));
    expect(await demandHas(misses)).toEqual(sorted(misses.slice(0, 500)));
    expect(await quota(m.userId)).toEqual([{ day: expect.any(String), released: Q }]);
  });
});

describe('the UTC day, whatever the session time zone', () => {
  it('dates the quota and the demand rows by the UTC day when the session date differs', async () => {
    // A zone whose date differs from UTC's now: UTC-12 before noon UTC, UTC+14 from noon (POSIX signs are inverted).
    const hour = (await db.admin.query<{ h: number }>("SELECT extract(hour FROM now() AT TIME ZONE 'UTC')::integer AS h")).rows[0]!.h;
    const zone = hour < 12 ? 'Etc/GMT+12' : 'Etc/GMT-14';
    const m = await SyncCaller.enrol(h);
    const misses = ids(3, true);
    const client = await db.app.connect();
    try {
      await client.query(`SET TIME ZONE '${zone}'`);
      const { rows } = await client.query<{ local: string; utc: string }>(
        "SELECT to_char(current_date, 'YYYY-MM-DD') AS local, to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS utc",
      );
      const { local, utc } = rows[0]!;
      expect(local).not.toBe(utc);
      await client.query('BEGIN');
      await recordDemand(client, m.userId, owned(misses), Q);
      await client.query('COMMIT');
      expect(await quota(m.userId)).toEqual([{ day: utc, released: 3 }]);
      const mine = (await demandRows()).filter((d) => misses.includes(d.mfc_id));
      expect(mine.map((d) => [d.first_requested_on, d.last_requested_on])).toEqual(misses.map(() => [utc, utc]));
    } finally {
      await client.query('RESET TIME ZONE');
      client.release();
    }
  });
});

describe('a demand step that fails', () => {
  it('fails the import as one transaction: no run, no feed event, no demand, no quota', async () => {
    const e = await SyncCaller.enrol(h);
    const known = ids(3, false);
    const misses = ids(2, true);
    const count = async (table: string) =>
      Number((await db.admin.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [e.userId])).rows[0]!.n);
    await db.admin.query('REVOKE INSERT ON mfc_demand FROM coordinator');
    try {
      const res = await e.importMfcExport({ csvText: mfcCsv([...known, ...misses].map((id) => row(id))), exportDate: EXPORT_DATE });
      expect(res.ok).toBe(false);
    } finally {
      await db.admin.query('GRANT INSERT ON mfc_demand TO coordinator');
    }
    expect([await count('import_run'), await count('feed_event'), await count('import_row_base'), await count('import_demand_quota')]).toEqual([0, 0, 0, 0]);
    expect(await demandHas(misses)).toEqual([]);
    // And the same export imports once the step works again.
    expect(ok(await e.importMfcExport({ csvText: mfcCsv([...known, ...misses].map((id) => row(id))), exportDate: EXPORT_DATE }))).toMatchObject({ resolved: 3, importNumber: 1 });
    expect(await demandHas(misses)).toEqual(sorted(misses));
  });
});
