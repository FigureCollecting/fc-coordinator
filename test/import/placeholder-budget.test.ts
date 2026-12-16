// IMPORT-FILL unit 2A, F14: a hostile export cannot turn 2 MiB of junk ids into unbounded writes. The
// placeholder budget (src/import/placeholder.ts PLACEHOLDER_BUDGET) holds an import to 5,000 new
// placeholders and 10,000 placeholder copies, in export line order; the rest stay unresolved. Run this
// file under a 2 GB memory cap. Real migrated Postgres, a fake SpineRead that knows no id. Never prod.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepDemand } from '../../src/import/demand-topup.js';
import { MAX_CSV_BYTES } from '../../src/import/service.js';
import { PLACEHOLDER_BUDGET, ph, unph } from '../../src/import/placeholder.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';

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
let h: SyncApp;
/** Ids the fake spine resolves (to a head made from the id); none until a test adds them. */
const known = new Set<string>();
let asked = 0;

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      asked += ids.length;
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: ids
            .filter((id) => known.has(id))
            .map((id) => ({ productId: `00000000-0000-4000-8000-${id.padStart(12, '0')}`, requestedAs: [{ sourceItem: { site: 'mfc', nativeId: id } }] })),
          unresolved: ids.filter((id) => !known.has(id)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })),
          coverage: {},
        }),
        nextPageToken: '',
      });
    },
  });
  h = await startSyncApp(db.app, undefined, undefined, undefined, { import: { db: db.app, spineRead: new SpineReadClient(spine.baseUrl), occIdKey: KEY } });
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

/** As many "id,Owned[,count]" rows as fit in 2 MiB, ids counting up from `from`. */
function hostile(from: number, count?: number): { csv: string; rows: number } {
  const lines = [count === undefined ? 'ID,Status' : 'ID,Status,Count'];
  let bytes = lines[0]!.length;
  for (let id = from; ; id += 1) {
    const l = count === undefined ? `${id},Owned` : `${id},Owned,${count}`;
    if (bytes + 2 + l.length > MAX_CSV_BYTES) break;
    lines.push(l);
    bytes += 2 + l.length;
  }
  return { csv: lines.join('\r\n'), rows: lines.length - 1 };
}

async function held(userId: string): Promise<{ placeholders: number; copies: number }> {
  const { rows } = await db.admin.query<{ mfc_id: string; head_id: string }>('SELECT mfc_id, head_id::text FROM import_row_base WHERE user_id = $1', [userId]);
  const copies = await db.admin.query<{ n: string }>(
    "SELECT count(*) AS n FROM facet_state WHERE user_id = $1 AND facet_key LIKE 'occ/%/status' AND op = 'upsert'",
    [userId],
  );
  return { placeholders: rows.filter((r) => unph(r.head_id) === r.mfc_id).length, copies: Number(copies.rows[0]!.n) };
}

// First in this file, so no other member is due while it sweeps. 8,000 rows: too many for
// demand-order.test.ts (the coverage gate's child run).
describe('U3-1 CHAL1 B1: the top-up keeps 1df1785\'s bound at a quota below 2,000, for any mix of classes', () => {
  it('8,000 row bases in 32 blocks of 250, quota 1,000: all 6,000 unknown ids queued within ceil(C / Q) * ceil(n / C) = 8 days', async () => {
    // A worst case found by a model of the sweep (CHAL1 round 1). Per block: its class (0 Owned,
    // 1 Ordered, 2 Wished) and whether the spine knows it. Sorting a whole day's candidates by class,
    // or cutting the found ids by class past the starting window, lets later windows' Owned and
    // Ordered ids pass this window's Wished ids again and again: 9 days.
    const KIND = '01211101221021101110110120111212';
    const UNKNOWN = '11110110011111111111111101011000';
    const kinds = ['owned', 'ordered', 'wished'];
    const list = Array.from({ length: 8_000 }, (_, p) => ({ id: String(70_000_000 + p), block: Math.floor(p / 250) }));
    for (const x of list) if (UNKNOWN[x.block] === '0') known.add(x.id);
    const targets = list.filter((x) => UNKNOWN[x.block] === '1').map((x) => x.id);
    expect(targets).toHaveLength(6_000);
    const userId = randomUUID();
    await db.admin.query('INSERT INTO app_user (id) VALUES ($1)', [userId]);
    await db.admin.query(
      `INSERT INTO import_row_base (user_id, mfc_id, head_id, kind, count, fields, import_number)
       SELECT $1, t.id, t.head, t.kind, 1, '{}'::jsonb, 1 FROM unnest($2::text[], $3::uuid[], $4::text[]) AS t(id, head, kind)`,
      [userId, list.map((x) => x.id), list.map((x) => ph('mfc', x.id)), list.map((x) => kinds[Number(KIND[x.block])]!)],
    );
    const deps = { db: db.app, spineRead: new SpineReadClient(spine.baseUrl), log: { info: () => {}, warn: () => {}, error: () => {} }, lockTimeoutMs: 5_000, quota: 1_000 };
    // 2027-04-04 is day 20,912 since 1970-01-01, a multiple of the 4 windows: the scan starts at window 0.
    let took = 0;
    for (let d = 0; d < 8 && took === 0; d += 1) {
      const day = new Date(Date.parse('2027-04-04T00:00:00Z') + d * 86_400_000).toISOString().slice(0, 10);
      await sweepDemand({ ...deps, day: () => day });
      const { rows } = await db.admin.query<{ n: number }>('SELECT count(*)::integer AS n FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [targets]);
      if (rows[0]!.n === targets.length) took = d + 1;
    }
    await db.admin.query('DELETE FROM import_row_base WHERE user_id = $1', [userId]);
    expect(took, 'days until all 6,000 were queued (0 = not within 8)').toBe(7);
  }, 300_000);
});

describe('F14: the placeholder budget', () => {
  it('a 2 MiB all-unknown export: 5,000 placeholders in line order, the rest unresolved, well inside the 120 s request timeout', async () => {
    const a = await SyncCaller.enrol(h);
    const file = hostile(10_000_000);
    expect(file.rows).toBeGreaterThan(130_000);
    const t0 = Date.now();
    const res = ok(await a.importMfcExport({ csvText: file.csv, exportDate: '2026-12-01' }));
    const ms = Date.now() - t0;
    expect(res.added).toBe(PLACEHOLDER_BUDGET.newPerImport);
    expect(res.unresolved).toHaveLength(file.rows - 5_000);
    expect(res.unresolved[0]).toMatchObject({ mfcId: String(10_005_000), reason: 'no_product', line: 5_002 });
    expect(await held(a.userId)).toEqual({ placeholders: 5_000, copies: 5_000 });
    expect(ms).toBeLessThan(90_000);
  }, 300_000);

  it('a growing list that keeps its earlier ids stops at exactly 20,000 placeholders a member', async () => {
    // Five exports, each the last one plus 5,000 fresh ids: 5,000 new placeholders an import until the
    // member holds 20,000; the fifth adds none and its 5,000 fresh ids stay unresolved.
    const a = await SyncCaller.enrol(h);
    const all: string[] = [];
    const added: number[] = [];
    for (let i = 1; i <= 5; i += 1) {
      for (let k = 0; k < 5_000; k += 1) all.push(String(60_000_000 + all.length));
      const res = ok(await a.importMfcExport({ csvText: ['ID,Status', ...all.map((id) => `${id},Owned`)].join('\n'), exportDate: `2026-12-0${i}` }));
      added.push(res.added);
      if (i === 5) expect(res.unresolved.map((u) => u.mfcId)).toEqual(all.slice(20_000));
    }
    expect(added).toEqual([5_000, 5_000, 5_000, 5_000, 0]);
    expect(await held(a.userId)).toEqual({ placeholders: PLACEHOLDER_BUDGET.perMember, copies: PLACEHOLDER_BUDGET.perMember });

    // IMPORT-FILL U2, at the member cap: the spine learns half the member's 20,000 placeholders and the
    // next export lists only 100 of them. The import also asks the spine about the 19,900 the export
    // dropped (./alias.ts), 200 a call, and removes their copies, well inside the 120 s request timeout.
    for (let k = 0; k < 20_000; k += 2) known.add(all[k]!);
    const before = asked;
    const t0 = Date.now();
    const sixth = ok(await a.importMfcExport({ csvText: ['ID,Status', ...all.slice(0, 100).map((id) => `${id},Owned`)].join('\n'), exportDate: '2026-12-06' }));
    const ms = Date.now() - t0;
    console.log(`U2 CAP IMPORT: 20,000 placeholders, 100 listed, 19,900 dropped: ${ms} ms, ${asked - before} ids asked`);
    expect(asked - before).toBe(20_000);
    expect(sixth).toMatchObject({ resolved: 50, unchanged: 100, removed: 19_900, occurrencesRemoved: 19_900 });
    // 35 s on a PC, 61 s on a CI runner that shares its cores with the coverage gate's child run.
    expect(ms).toBeLessThan(100_000);
  }, 600_000);

  it('a 2 MiB Count-99 export stops at 10,000 placeholder copies', async () => {
    const b = await SyncCaller.enrol(h);
    const file = hostile(50_000_000, 99);
    const res = ok(await b.importMfcExport({ csvText: file.csv, exportDate: '2026-12-01' }));
    // 101 rows of 99 = 9,999 copies; the 102nd would pass 10,000.
    expect(res).toMatchObject({ added: 101, occurrencesAdded: 9_999 });
    expect(res.unresolved).toHaveLength(file.rows - 101);
    expect(await held(b.userId)).toEqual({ placeholders: 101, copies: 9_999 });
  }, 300_000);
});
