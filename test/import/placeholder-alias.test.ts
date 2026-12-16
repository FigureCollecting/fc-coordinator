// IMPORT-FILL unit 2(b): once the spine learns a placeholder's MFC id N (real head R), the member's app
// groups ph(N) under R's card and writes new copies and figure values under R, while the import keeps
// ph(N) (the BASE RULE). The import must see the figure whole, {ph(N), R}, exactly as a member whose N
// resolved to R from the start (the resolved TWIN). Through the real app on a real migrated Postgres,
// against a fake SpineRead with real misses and real hits. Never prod.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { PushOutcome, SyncOp, canonicalVersion, compareVersion, type ImportMfcExportResponse, type SyncEvent } from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ph } from '../../src/import/placeholder.js';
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

let db: SyncDatabase;
let spine: FakeSpineRead;
let h: SyncApp;
/** The ids the fake spine resolves, to their heads; every other id is a miss. */
const known = new Map<string, string>();
/** Every id the import asked the spine for, in order. */
const asked: string[] = [];

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      if (request.pageToken === '') asked.push(...ids);
      // The spine's own shape: one record per head, every ref that named it in requestedAs.
      const byHead = new Map<string, string[]>();
      for (const id of ids) {
        const head = known.get(id);
        if (head !== undefined) byHead.set(head, [...(byHead.get(head) ?? []), id]);
      }
      const heads = [...byHead.keys()];
      const start = request.pageToken === '' ? 0 : Number(request.pageToken);
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: heads
            .slice(start, start + 50)
            .map((head) => ({ productId: head, requestedAs: byHead.get(head)!.map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) })),
          unresolved: start === 0 ? ids.filter((i) => !known.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) : [],
          coverage: {},
        }),
        nextPageToken: start + 50 < heads.length ? String(start + 50) : '',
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

let next = 6_200_000;
/** `n` fresh ids; the spine knows them (under headFor) when `hit`. */
function ids(n: number, hit: boolean): string[] {
  const out = Array.from({ length: n }, () => String((next += 1)));
  if (hit) for (const id of out) known.set(id, headFor(id));
  return out;
}
const row = (id: string, extra: Partial<FixtureRow> = {}): FixtureRow => ({ id, status: 'Owned', count: '1', score: '', wishability: '0', note: '', ...extra });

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
/** Latest event per facet key. */
function fold(events: readonly SyncEvent[]): Map<string, SyncEvent> {
  const m = new Map<string, SyncEvent>();
  for (const e of events) m.set(e.facetKey, e);
  return m;
}
const payloadOf = <T>(e: SyncEvent | undefined): T | null => (e === undefined || e.op !== SyncOp.UPSERT ? null : (JSON.parse(e.payload) as T));

/** What the app shows for one figure grouped over `heads` (fc-mobile figures.ts: ER grouping). */
function shownFigure(all: ReadonlyMap<string, SyncEvent>, heads: readonly string[]): { owned: number; ordered: number; wished: number; score: number | null } {
  const on = new Set(heads);
  const kinds = { owned: 0, ordered: 0, wished: 0 };
  for (const e of all.values()) {
    const m = /^occ\/([^/]+)\/head$/.exec(e.facetKey);
    const head = payloadOf<{ head_id: string }>(e)?.head_id;
    if (m === null || head === undefined || !on.has(head)) continue;
    const status = payloadOf<{ status: string }>(all.get(`occ/${m[1]}/status`))?.status;
    if (status === 'owned' || status === 'ordered' || status === 'wished') kinds[status] += 1;
  }
  // The higher version across the figure's heads wins (sync.proto ER MERGES).
  let best: SyncEvent | undefined;
  for (const hd of heads) {
    const e = all.get(`uf/${hd}/score`);
    if (e !== undefined && (best === undefined || compareVersion(e.version, best.version) > 0)) best = e;
  }
  return { ...kinds, score: payloadOf<{ score: number }>(best)?.score ?? null };
}
const counts = (r: ImportMfcExportResponse) => ({
  added: r.added,
  moved: r.moved,
  unchanged: r.unchanged,
  removed: r.removed,
  keptNewer: r.keptNewer,
  occurrencesAdded: r.occurrencesAdded,
  occurrencesStatusChanged: r.occurrencesStatusChanged,
  occurrencesRemoved: r.occurrencesRemoved,
  conflictsRaised: r.conflictsRaised,
  conflictsPending: r.conflictsPending,
  unresolved: r.unresolved.length,
  review: r.review.flatMap((g) => g.items.length).reduce((x, y) => x + y, 0),
  applied: r.applied.length,
});

describe('F5a + F5b (C1, C2): app writes under the card head, then a re-import', () => {
  it('copies 2 and moved 0 (not 3), the member score 9 shown and a conflict raised (not 8), exactly as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      // a, b: the figures under test. stay: a real miss throughout. hit: a real hit throughout (F13).
      const [a, b] = ids(2, twin);
      const [stay] = ids(1, false);
      const [hit] = ids(1, true);
      const first = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!), row(b!, { score: '7/10' }), row(stay!), row(hit!)]), exportDate: '2026-12-01' }));
      // The fetch lands: the spine now knows a and b.
      known.set(a!, headFor(a!));
      known.set(b!, headFor(b!));
      const { cursor } = await drain(u);
      // The app shows ONE figure per id under the card head and writes there (Discover.tsx createCopy(card.headId)).
      const occ = randomUUID();
      const pushed = ok(
        await u.push({
          clientId: randomUUID(),
          events: [
            edit(u, `occ/${occ}/head`, { head_id: headFor(a!) }, cursor),
            edit(u, `occ/${occ}/status`, { status: 'owned' }, cursor),
            edit(u, `uf/${headFor(b!)}/score`, { score: 9 }, cursor),
          ],
        }),
      );
      await new Promise((r) => setTimeout(r, 1_100));
      // MFC's Count rises to 2 (now matching the app) and MFC's score becomes 8.
      const second = ok(
        await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(b!, { score: '8/10' }), row(stay!), row(hit!)]), exportDate: '2026-12-10' }),
      );
      const all = fold((await drain(u)).events);
      return {
        first: counts(first),
        second: counts(second),
        outcomes: pushed.results.map((r) => r.outcome),
        a: shownFigure(all, [headFor(a!), ph('mfc', a!)]),
        b: shownFigure(all, [headFor(b!), ph('mfc', b!)]),
        stay: shownFigure(all, [ph('mfc', stay!)]),
        hit: shownFigure(all, [headFor(hit!)]),
      };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R.outcomes).toEqual([PushOutcome.APPLIED, PushOutcome.APPLIED, PushOutcome.APPLIED]);
    expect(R.a).toMatchObject({ owned: 2 });
    expect(R.b).toMatchObject({ score: 9 });
    expect(R.second).toMatchObject({ moved: 0, occurrencesAdded: 0, conflictsRaised: 1 });
    expect.soft(P.outcomes).toEqual(R.outcomes);
    expect.soft(P.first).toEqual(R.first);
    expect.soft(P.a, 'F5b copies').toEqual(R.a);
    expect.soft(P.b, 'F5a score').toEqual(R.b);
    expect.soft(P.stay).toEqual(R.stay);
    expect.soft(P.hit).toEqual(R.hit);
    expect.soft(P.second).toEqual(R.second);
  }, 240_000);
});

describe('F5b removal: MFC drops a row whose placeholder the app has grouped', () => {
  it('the dropped figure is decided whole, as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [a] = ids(1, twin);
      const [stay] = ids(1, false);
      const [hit] = ids(1, true);
      const first = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(stay!), row(hit!)]), exportDate: '2026-12-01' }));
      known.set(a!, headFor(a!));
      const { cursor } = await drain(u);
      const occ = randomUUID();
      ok(
        await u.push({
          clientId: randomUUID(),
          events: [edit(u, `occ/${occ}/head`, { head_id: headFor(a!) }, cursor), edit(u, `occ/${occ}/status`, { status: 'owned' }, cursor)],
        }),
      );
      await new Promise((r) => setTimeout(r, 1_100));
      // The member removed a from MFC: the export no longer lists it.
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(stay!), row(hit!)]), exportDate: '2026-12-10' }));
      const all = fold((await drain(u)).events);
      return { first: counts(first), second: counts(second), a: shownFigure(all, [headFor(a!), ph('mfc', a!)]) };
    };
    const R = await run(true);
    const P = await run(false);
    expect.soft(P.first).toEqual(R.first);
    expect.soft(P.a).toEqual(R.a);
    expect.soft(P.second).toEqual(R.second);
  }, 240_000);
});

describe('F5c: the alias target is itself an import head (N merged into M)', () => {
  it('rows N and M decide as one figure: MFC folding N into M (M Count 2, N gone) changes nothing, as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [m] = ids(1, true);
      const [n] = ids(1, false);
      const [stay] = ids(1, false);
      // The twin: the spine resolved N into M's head from the start.
      if (twin) known.set(n!, headFor(m!));
      const first = ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!, { score: '6/10' }), row(stay!)]), exportDate: '2026-12-01' }));
      // The spine learns N: it is M's product (merged or redirected).
      known.set(n!, headFor(m!));
      await new Promise((r) => setTimeout(r, 1_100));
      const same = ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!, { score: '6/10' }), row(stay!)]), exportDate: '2026-12-05' }));
      await new Promise((r) => setTimeout(r, 1_100));
      // MFC folds N into M: M Count 2, N gone.
      const folded = ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { count: '2', score: '6/10' }), row(stay!)]), exportDate: '2026-12-10' }));
      const all = fold((await drain(u)).events);
      return {
        same: counts(same),
        folded: counts(folded),
        fig: shownFigure(all, [headFor(m!), ph('mfc', n!)]),
      };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R.fig).toMatchObject({ owned: 2, score: 6 });
    expect.soft(P.same).toEqual(R.same);
    expect.soft(P.fig).toEqual(R.fig);
    expect.soft(P.folded).toEqual(R.folded);
  }, 240_000);
});
