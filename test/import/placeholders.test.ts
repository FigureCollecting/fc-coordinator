// IMPORT-FILL unit 2A: an MFC row the spine does not know yet is imported at once under a placeholder
// head ph(id) (src/import/placeholder.ts). Through the real app on a real migrated Postgres, against a
// fake SpineRead that resolves the ids in `known` and misses every other one. Never prod.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { PushOutcome, SyncOp, canonicalVersion, type ImportMfcExportResponse, type SyncEvent } from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importOccId } from '../../src/import/occ.js';
import { ph, unph } from '../../src/import/placeholder.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { DISPLAY, ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';
import { headFor, mfcCsv, type FixtureRow } from './fixture.js';

const require = createRequire(import.meta.url);
const KEY = new Uint8Array(
  Buffer.from(
    (JSON.parse(readFileSync(require.resolve('@figurecollecting/fc-api-contract/golden/key-vectors.json'), 'utf8')) as { mfcImportOccTestKey: { hex: string } })
      .mfcImportOccTestKey.hex,
    'hex',
  ),
);
const ajv = new Ajv2020({ strict: false });
const labelValid = ajv.compile(JSON.parse(readFileSync(require.resolve('@figurecollecting/fc-api-contract/schemas/uf-label.schema.json'), 'utf8')) as object);

let db: SyncDatabase;
let spine: FakeSpineRead;
let h: SyncApp;
/** The ids the fake spine resolves, to their heads; every other id is a miss. */
const known = new Map<string, string>();
const logLines: string[] = [];

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      const hits = ids.filter((i) => known.has(i));
      const start = request.pageToken === '' ? 0 : Number(request.pageToken);
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: hits.slice(start, start + 50).map((id) => ({ productId: known.get(id), requestedAs: [{ sourceItem: { site: 'mfc', nativeId: id } }] })),
          unresolved: start === 0 ? ids.filter((i) => !known.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) : [],
          coverage: {},
        }),
        nextPageToken: start + 50 < hits.length ? String(start + 50) : '',
      });
    },
  });
  h = await startSyncApp(db.app, undefined, undefined, undefined, { import: { db: db.app, spineRead: new SpineReadClient(spine.baseUrl), occIdKey: KEY } }, (line) =>
    logLines.push(line),
  );
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

let next = 5_100_000;
/** `n` fresh ids; the spine knows them (under headFor) when `hit`. */
function ids(n: number, hit: boolean): string[] {
  const out = Array.from({ length: n }, () => String((next += 1)));
  if (hit) for (const id of out) known.set(id, headFor(id));
  return out;
}
const row = (id: string, extra: Partial<FixtureRow> = {}): FixtureRow => ({ id, status: 'Owned', count: '1', score: '', wishability: '0', note: '', ...extra });
/** The rows as an export WITHOUT a Title column: the twin compares placeholders to resolved figures write for write. */
const noTitleCsv = (rows: readonly FixtureRow[]) =>
  ['ID,Status,Count,Score,Wishability,Note', ...rows.map((r) => [r.id, r.status, r.count, r.score, r.wishability, `"${r.note.replace(/"/g, '""')}"`].join(','))].join('\r\n');

let counter = 0;
const later = (c: SyncCaller) => canonicalVersion({ instant: new Date(Date.now() + 1000), counter: (counter += 1), deviceId: c.deviceId });
const edit = (c: SyncCaller, facetKey: string, body: object | null, basis: string) => ({
  facetKey,
  version: later(c),
  op: body === null ? SyncOp.DELETE : SyncOp.UPSERT,
  payload: body === null ? '' : JSON.stringify({ ...body, ...DISPLAY }),
  basis,
});
async function drain(caller: SyncCaller, cursor = ''): Promise<{ events: SyncEvent[]; cursor: string }> {
  const events: SyncEvent[] = [];
  for (;;) {
    const page = ok(await caller.delta({ cursor, limit: 1000 }));
    events.push(...page.events);
    cursor = page.nextCursor;
    if (!page.hasMore) return { events, cursor };
  }
}
/** Each copy's [MFC id, head], as the member's facets hold it now. */
async function copies(userId: string): Promise<[string, string][]> {
  const { rows } = await db.admin.query<{ native: string; head: string }>(
    `SELECT o.payload::jsonb->>'native_id' AS native, h.payload::jsonb->>'head_id' AS head
       FROM facet_state o JOIN facet_state h ON h.user_id = o.user_id AND h.facet_key = replace(o.facet_key, '/origin', '/head')
      WHERE o.user_id = $1 AND o.facet_key LIKE 'occ/%/origin'`,
    [userId],
  );
  return rows.map((r): [string, string] => [r.native, r.head]).sort();
}
/** The head of each MFC id's copies (one figure per id). */
const copyHeads = async (userId: string): Promise<Map<string, string>> => new Map(await copies(userId));
async function demandHas(list: readonly string[]): Promise<string[]> {
  return (await db.admin.query<{ mfc_id: string }>('SELECT mfc_id FROM mfc_demand WHERE mfc_id = ANY($1::text[]) ORDER BY mfc_id', [list])).rows.map((r) => r.mfc_id);
}
const sorted = (xs: readonly string[]) => [...xs].sort();

describe('the counts', () => {
  it('48 rows, 41 misses: resolved 7, added 48, occurrencesAdded 48, unresolved none; the 41 held under their placeholders', async () => {
    const a = await SyncCaller.enrol(h);
    const hits = ids(7, true);
    const misses = ids(41, false);
    const rows = [...hits, ...misses].map((id, i) => ({ id, k: (i * 31) % 48 })).sort((x, y) => x.k - y.k).map(({ id }) => row(id));
    const res = ok(await a.importMfcExport({ csvText: mfcCsv(rows), exportDate: '2026-12-01' }));
    expect(res).toMatchObject({ resolved: 7, added: 48, occurrencesAdded: 48, unresolved: [], importNumber: 1 });
    const heads = await copyHeads(a.userId);
    for (const id of misses) expect(heads.get(id)).toBe(ph('mfc', id));
    for (const id of hits) expect(heads.get(id)).toBe(headFor(id));
    expect(await demandHas([...hits, ...misses])).toEqual(sorted(misses));
  });
});

describe('F1: the spine learns a placeholder id (the real resolver, the BASE RULE)', () => {
  it('import A holds N under ph(N); once the spine resolves N to R, import B is unchanged, keeps ph(N) and asks MFC for none of them (F17)', async () => {
    const a = await SyncCaller.enrol(h);
    const hits = ids(2, true);
    const misses = ids(5, false);
    const rows = [...hits, ...misses].map((id) => row(id, { score: '7/10' }));
    const first = ok(await a.importMfcExport({ csvText: mfcCsv(rows), exportDate: '2026-12-01' }));
    expect(first).toMatchObject({ resolved: 2, added: 7, unresolved: [] });

    // The fetch lands: the spine now resolves every miss to a REAL head. Forget the demand A recorded, so
    // any re-ask by B would show.
    for (const id of misses) known.set(id, headFor(id));
    await db.admin.query('DELETE FROM mfc_demand WHERE mfc_id = ANY($1::text[])', [misses]);
    await db.admin.query('DELETE FROM import_demand_quota WHERE user_id = $1', [a.userId]);

    const second = await a.importMfcExport({ csvText: mfcCsv(rows), exportDate: '2026-12-02' });
    expect(second.ok ? 'ok' : `${second.code}: ${second.message}`).toBe('ok');
    const b = ok(second);
    expect(b).toMatchObject({ resolved: 7, added: 0, moved: 0, unchanged: 7, removed: 0, facetsWritten: 1, occurrencesAdded: 0, conflictsRaised: 0, unresolved: [] });
    const heads = await copyHeads(a.userId);
    for (const id of misses) expect(heads.get(id)).toBe(ph('mfc', id));
    const { rows: bases } = await db.admin.query<{ mfc_id: string; head_id: string }>('SELECT mfc_id, head_id::text FROM import_row_base WHERE user_id = $1', [a.userId]);
    expect(bases.filter((b) => unph(b.head_id) === b.mfc_id).map((b) => b.mfc_id).sort()).toEqual(sorted(misses));
    expect(await demandHas(misses)).toEqual([]);
  });
});

describe('F2: a REAL figure is never turned into a placeholder', () => {
  it('N resolved earlier to R and unknown now: unresolved no_product, its copies stay on R, no ph write, no demand', async () => {
    const a = await SyncCaller.enrol(h);
    const [x] = ids(1, true);
    ok(await a.importMfcExport({ csvText: mfcCsv([row(x!, { count: '2' })]), exportDate: '2026-12-01' }));
    const { cursor } = await drain(a);
    known.delete(x!);
    const res = ok(await a.importMfcExport({ csvText: mfcCsv([row(x!, { count: '2' })]), exportDate: '2026-12-02' }));
    expect(res).toMatchObject({ resolved: 0, added: 0, facetsWritten: 1, occurrencesAdded: 0, occurrencesRemoved: 0 });
    expect(res.unresolved.map((u) => [u.mfcId, u.reason])).toEqual([[x, 'no_product']]);
    expect(await copies(a.userId)).toEqual([
      [x, headFor(x!)],
      [x, headFor(x!)],
    ]);
    const { events } = await drain(a, cursor);
    expect(events.map((e) => e.facetKey)).toEqual(['imp/mfc/import']);
    expect(events.some((e) => e.facetKey.includes(ph('mfc', x!)))).toBe(false);
    expect(await demandHas([x!])).toEqual([]);
  });
});

describe('F7: hostile ids', () => {
  it('17+ digits, unicode digits and 1e5 are never a placeholder nor demanded; a 0-led id is its canonical id', async () => {
    const a = await SyncCaller.enrol(h);
    const [plain] = ids(1, false);
    const csv = ['ID,Status', '12345678901234567,Owned', '１２３,Owned', '1e5,Owned', `00${plain},Owned`, '0,Owned'].join('\n');
    const res = ok(await a.importMfcExport({ csvText: csv, exportDate: '2026-12-01' }));
    expect(res.unresolved.map((u) => [u.mfcId, u.reason])).toEqual([
      ['12345678901234567', 'no_product'],
      ['１２３', 'invalid_id'],
      ['1e5', 'invalid_id'],
      ['0', 'invalid_id'],
    ]);
    expect(res.added).toBe(1);
    expect([...(await copyHeads(a.userId)).entries()]).toEqual([[plain, ph('mfc', plain!)]]);
    expect(await demandHas(['12345678901234567', '123', '100000', plain!])).toEqual([plain]);
  });
});

describe('F8: labels from the Title column', () => {
  it('labels a created placeholder, keeps an existing label, cuts hostile titles schema-valid, labels no spine figure, and logs no title', async () => {
    const a = await SyncCaller.enrol(h);
    const [hit] = ids(1, true);
    const [plain, own, long, ctl, emoji, blank, untitled] = ids(7, false);
    // The member labelled ph(own) themself before importing (a head the app may write).
    const pushed = ok(await a.push({ clientId: randomUUID(), events: [edit(a, `uf/${ph('mfc', own!)}/label`, { name: 'Mine' }, '')] }));
    expect(pushed.results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const title = (id: string): string =>
      id === plain ? 'Saber Alter 1/7 SECRETTITLE' : id === own ? 'Not mine SECRETTITLE' : id === long ? `SECRETTITLE${'x'.repeat(10_000)}` : id === ctl ? 'a\u0000b\u0007SECRETTITLE' : id === emoji ? '😀'.repeat(250) : id === blank ? ' \t ' : '';
    const csv = ['ID,Title,Status', ...[hit!, plain!, own!, long!, ctl!, emoji!, blank!, untitled!].map((id) => `${id},"${title(id)}",Owned`)].join('\r\n');
    const res = ok(await a.importMfcExport({ csvText: csv, exportDate: '2026-12-01' }));
    expect(res).toMatchObject({ added: 8, unresolved: [] });

    const { events } = await drain(a);
    const labels = new Map(
      events.filter((e) => e.facetKey.endsWith('/label') && e.op === SyncOp.UPSERT).map((e) => [e.facetKey.split('/')[1]!, JSON.parse(e.payload) as { name: string }]),
    );
    for (const p of labels.values()) expect(labelValid(p)).toBe(true);
    expect(labels.get(ph('mfc', plain!))?.name).toBe('Saber Alter 1/7 SECRETTITLE');
    expect(labels.get(ph('mfc', own!))?.name).toBe('Mine');
    expect([...labels.get(ph('mfc', long!))!.name]).toHaveLength(200);
    expect(labels.get(ph('mfc', ctl!))?.name).toBe('a b SECRETTITLE');
    expect(labels.get(ph('mfc', emoji!))?.name).toBe('😀'.repeat(200));
    expect(labels.has(ph('mfc', blank!))).toBe(false);
    expect(labels.has(ph('mfc', untitled!))).toBe(false);
    expect(labels.has(headFor(hit!))).toBe(false);
    expect(logLines.some((l) => l.includes('SECRETTITLE') || l.includes('😀'))).toBe(false);

    // A re-import creates no placeholder, so it writes no label, whatever the titles became.
    const again = ok(await a.importMfcExport({ csvText: csv.replace(/SECRETTITLE/g, 'RENAMED'), exportDate: '2026-12-01' }));
    expect(again.facetsWritten).toBe(1);
  });

  it('an export with no Title column imports placeholders with no label', async () => {
    const a = await SyncCaller.enrol(h);
    const misses = ids(3, false);
    const res = ok(await a.importMfcExport({ csvText: ['ID,Status', ...misses.map((id) => `${id},Wished`)].join('\n'), exportDate: '2026-12-01' }));
    expect(res).toMatchObject({ added: 3, unresolved: [] });
    expect((await drain(a)).events.some((e) => e.facetKey.endsWith('/label'))).toBe(false);
  });
});

/** Event keys with heads and occ ids named by row position, so two members' feeds compare. */
function normal(events: readonly SyncEvent[], userId: string, all: readonly string[], headOf: (id: string) => string): string[] {
  const names = new Map<string, string>();
  all.forEach((id, i) => {
    names.set(headOf(id), `H${i}`);
    names.set(`"native_id":"${id}"`, `"native_id":"I${i}"`);
    names.set(`"mfc_id":"${id}"`, `"mfc_id":"I${i}"`);
    for (let o = 1; o <= 3; o += 1) names.set(importOccId(KEY, userId, id, o), `O${i}.${o}`);
  });
  return events.map((e) => {
    let key = e.facetKey;
    let payload = e.payload;
    for (const [from, to] of names) {
      key = key.replace(from, to);
      payload = payload.split(from).join(to);
    }
    payload = payload.replace(/"rev":"[^"]*"/g, '"rev":"R"').replace(/"(edited_at|at)":"[^"]*"/g, '"$1":"T"');
    // Copy lists inside an entry are ordered by occ id, which is per member: order them by name.
    payload = payload.replace(/\[(\{"occ":"O[^\]]*)\]/g, (_m, list: string) => `[${list.split(/(?<=\}),(?=\{"occ")/).sort().join(',')}]`);
    return `${key} ${e.op === SyncOp.DELETE ? 'DELETE' : 'UPSERT'} ${key.startsWith('imp/mfc/import') ? '' : payload}`;
  });
}
const perFigure = (ev: readonly string[]) => {
  const m = new Map<string, string[]>();
  for (const e of ev) {
    const f = /(?:occ\/O(\d+)\.|uf\/H(\d+)\/|imp\/mfc\/\w+\/H(\d+)|res\/mfc\/H(\d+))/.exec(e);
    const k = f === null ? '-' : (f[1] ?? f[2] ?? f[3] ?? f[4])!;
    m.set(k, [...(m.get(k) ?? []), e].sort());
  }
  return [...m.entries()].sort(([x], [y]) => x.localeCompare(y));
};
const maskOrdinal = (ev: readonly string[]) => ev.map((e) => e.replace(/O(\d+)\.\d/g, 'O$1.x'));
const strip = (r: ImportMfcExportResponse) => {
  const { resolved: _r, importNumber, review, applied, unresolved, $typeName: _t, ...rest } = r;
  return { ...rest, importNumber, reviewN: review.length, reviewItems: review.flatMap((g) => g.items.length), appliedN: applied.length, unresolvedN: unresolved.length };
};

/** 48 rows: 7 known + 41 others, counts, scores, wishability, notes, all three statuses. */
function rowsOf(hits: readonly string[], rest: readonly string[], phase: 'A' | 'B'): FixtureRow[] {
  const out: FixtureRow[] = hits.map((id) => row(id, { score: '6/10' }));
  rest.forEach((id, i) => {
    if (i === 0) out.push(row(id, { score: phase === 'A' ? '7/10' : '8/10', note: phase === 'A' ? 'first' : 'second' }));
    else if (i === 1) out.push(row(id, { count: '2' }));
    else if (i === 2) out.push(row(id));
    else if (i === 3) out.push(row(id, { count: phase === 'A' ? '2' : '1' }));
    else if (i === 5) out.push(row(id, { count: '2' }));
    else if (i % 3 === 0) out.push(row(id, { status: 'Wished', wishability: String((i % 5) + 1) }));
    else if (i % 3 === 1) out.push(row(id, { status: 'Ordered' }));
    else out.push(row(id, { note: `n${i}` }));
  });
  return out;
}

describe('F3: a placeholder figure is a resolved figure (twin differential)', () => {
  it('import A, app edits (a conflict, an app delete), import B, an undo, import C: equal answers and feeds, as multisets and per figure', async () => {
    const run = async (resolvedTwin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const hits = ids(7, true);
      const rest = ids(41, resolvedTwin);
      const all = [...hits, ...rest];
      const headOf = (id: string) => (known.has(id) ? headFor(id) : ph('mfc', id));
      const a = ok(await u.importMfcExport({ csvText: noTitleCsv(rowsOf(hits, rest, 'A')), exportDate: '2026-12-01' }));
      const { events: evA, cursor } = await drain(u);
      const pushed = ok(
        await u.push({
          clientId: randomUUID(),
          events: [
            // The member's own score where MFC's changes in B: a conflict.
            edit(u, `uf/${headOf(rest[0]!)}/score`, { score: 9 }, cursor),
            edit(u, `uf/${headOf(rest[2]!)}/score`, { score: 4 }, cursor),
            edit(u, `occ/${importOccId(KEY, u.userId, rest[1]!, 2)}/status`, { status: 'former' }, cursor),
            edit(u, `occ/${importOccId(KEY, u.userId, rest[4]!, 1)}/status`, { status: 'owned' }, cursor),
            // An app delete of one copy.
            edit(u, `occ/${importOccId(KEY, u.userId, rest[5]!, 1)}/status`, null, cursor),
          ],
        }),
      );
      const { cursor: c2 } = await drain(u, cursor);
      await new Promise((r) => setTimeout(r, 1_100));
      const b = ok(await u.importMfcExport({ csvText: noTitleCsv(rowsOf(hits, rest, 'B')), exportDate: '2026-12-10' }));
      const { events: evB, cursor: c3 } = await drain(u, c2);
      // Undo the change B applied to rest[3] (MFC Count 2 -> 1).
      const change = b.applied.find((e) => e.headId === headOf(rest[3]!));
      const undo = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${headOf(rest[3]!)}`, { item: 'change', rev: change?.rev ?? 'none', choice: 'undo' }, c3)] }));
      const { cursor: c4 } = await drain(u, c3);
      await new Promise((r) => setTimeout(r, 1_100));
      const c = ok(await u.importMfcExport({ csvText: noTitleCsv(rowsOf(hits, rest, 'B')), exportDate: '2026-12-11' }));
      const { events: evC } = await drain(u, c4);
      const n = (ev: SyncEvent[]) => maskOrdinal(normal(ev, u.userId, all, headOf));
      return {
        resolved: [a.resolved, b.resolved, c.resolved],
        a: strip(a),
        b: strip(b),
        c: strip(c),
        outcomes: [...pushed.results, ...undo.results].map((r) => r.outcome),
        evA: n(evA),
        evB: n(evB),
        evC: n(evC),
      };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R.resolved).toEqual([48, 48, 48]);
    expect(P.resolved).toEqual([7, 7, 7]);
    expect(P.outcomes).toEqual(Array.from({ length: 6 }, () => PushOutcome.APPLIED));
    expect(P.outcomes).toEqual(R.outcomes);
    expect(R.b.conflictsRaised).toBeGreaterThan(0);
    expect(R.b.appliedN).toBeGreaterThan(0);
    expect(P.a).toEqual(R.a);
    expect(P.b).toEqual(R.b);
    expect(P.c).toEqual(R.c);
    for (const phase of ['evA', 'evB', 'evC'] as const) {
      expect([...P[phase]].sort(), phase).toEqual([...R[phase]].sort());
      expect(perFigure(P[phase]), phase).toEqual(perFigure(R[phase]));
    }
    expect(P.evA.length).toBeGreaterThan(100);
  }, 240_000);
});
