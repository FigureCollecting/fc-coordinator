// IMPORT-FILL unit 2A, F14: a hostile export cannot turn 2 MiB of junk ids into unbounded writes. The
// placeholder budget (src/import/placeholder.ts PLACEHOLDER_BUDGET) holds an import to 5,000 new
// placeholders and 10,000 placeholder copies, in export line order; the rest stay unresolved. Run this
// file under a 2 GB memory cap. Real migrated Postgres, a fake SpineRead that knows no id. Never prod.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_CSV_BYTES } from '../../src/import/service.js';
import { PLACEHOLDER_BUDGET, unph } from '../../src/import/placeholder.js';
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

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) =>
      create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({ products: [], unresolved: request.refs.map((r) => ({ sourceItem: r.ref.value })), coverage: {} }),
        nextPageToken: '',
      }),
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
