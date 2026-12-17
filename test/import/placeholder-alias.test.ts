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
import { Code, ConnectError } from '@connectrpc/connect';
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
/** The fake spine fails every call while set; it counts every call. */
let spineDown = false;
let spineCalls = 0;
/** A lookup naming one of these ids fails. */
const downFor = new Set<string>();

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      spineCalls += 1;
      if (spineDown) throw new ConnectError('down', Code.Unavailable);
      if (request.refs.some((r) => r.ref.case === 'sourceItem' && downFor.has(r.ref.value.nativeId))) throw new ConnectError('down', Code.Unavailable);
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      if (request.pageToken === '') asked.push(...ids);
      // The spine's own shape: one record per head, every ref that named it in requestedAs.
      const byHead = new Map<string, string[]>();
      for (const id of ids) {
        const head = known.get(id);
        if (head !== undefined) byHead.set(head, [...(byHead.get(head) ?? []), id]);
      }
      const heads = [...byHead.keys()];
      const size = request.pageSize === 0 ? 50 : Math.min(request.pageSize, 200);
      const start = request.pageToken === '' ? 0 : Number(request.pageToken);
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: heads
            .slice(start, start + size)
            .map((head) => ({ productId: head, requestedAs: byHead.get(head)!.map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) })),
          unresolved: start === 0 ? ids.filter((i) => !known.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) : [],
          coverage: {},
        }),
        nextPageToken: start + size < heads.length ? String(start + size) : '',
      });
    },
  });
  const spineRead = new SpineReadClient(spine.baseUrl);
  // The catalog is mounted too: GetProducts on the same database the import writes (F6, the load line).
  h = await startSyncApp(db.app, undefined, undefined, undefined, { import: { db: db.app, spineRead, occIdKey: KEY }, catalog: { spineRead, mediaBaseUrl: null } });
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

describe("F5a: the import's own write lands above the newest head", () => {
  it('a device 4 minutes ahead re-saves the base score under R; MFC then changes it: MFC\'s 8 shows, as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [b] = ids(1, twin);
      const [hit] = ids(1, true);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(b!, { score: '7/10' }), row(hit!)]), exportDate: '2026-12-01' }));
      known.set(b!, headFor(b!));
      const { cursor } = await drain(u);
      // The member's own value equals the base (no change of theirs), at a version minutes in the future (sync.proto THE CLOCK allows five).
      const ahead = canonicalVersion({ instant: new Date(Date.now() + 240_000), counter: (counter += 1), deviceId: u.deviceId });
      ok(await u.push({ clientId: randomUUID(), events: [{ ...edit(u, `uf/${headFor(b!)}/score`, { score: 7 }, cursor), version: ahead }] }));
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(b!, { score: '8/10' }), row(hit!)]), exportDate: '2026-12-10' }));
      const all = fold((await drain(u)).events);
      return { second: counts(second), b: shownFigure(all, [headFor(b!), ph('mfc', b!)]) };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R.b.score).toBe(8);
    expect(P.b).toEqual(R.b);
    expect(P.second).toEqual(R.second);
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

describe('ruling 1: the lookup of placeholders the export dropped fails', () => {
  it('UNAVAILABLE before anything is written, exactly as a failed lookup of the listed ids; never read as "not resolved"', async () => {
    const u = await SyncCaller.enrol(h);
    const [a] = ids(1, false);
    const [hit] = ids(1, true);
    ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(hit!)]), exportDate: '2026-12-01' }));
    known.set(a!, headFor(a!));
    const { cursor } = await drain(u);
    const occ = randomUUID();
    ok(await u.push({ clientId: randomUUID(), events: [edit(u, `occ/${occ}/head`, { head_id: headFor(a!) }, cursor), edit(u, `occ/${occ}/status`, { status: 'owned' }, cursor)] }));
    const { cursor: c2 } = await drain(u);
    const runs = async () => (await db.admin.query<{ n: string }>('SELECT count(*) AS n FROM import_run WHERE user_id = $1', [u.userId])).rows[0]!.n;
    const before = await runs();
    // The export drops a; the lookup that asks about a fails, the listed id's own lookup does not.
    downFor.add(a!);
    let failed;
    try {
      failed = await u.importMfcExport({ csvText: mfcCsv([row(hit!)]), exportDate: '2026-12-10' });
    } finally {
      downFor.delete(a!);
    }
    expect(failed.ok).toBe(false);
    expect(failed.ok ? '' : failed.code).toBe('unavailable');
    expect(await runs()).toBe(before);
    expect((await drain(u, c2)).events).toEqual([]);
    // The spine back: the import decides a whole (B 2, app 3, MFC 0: both changed, a conflict), as the twin would.
    const again = ok(await u.importMfcExport({ csvText: mfcCsv([row(hit!)]), exportDate: '2026-12-10' }));
    const all = fold((await drain(u)).events);
    expect(again.conflictsRaised).toBe(1);
    expect(shownFigure(all, [headFor(a!), ph('mfc', a!)]).owned).toBe(3);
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
      // Which head the import decided the figure under (S), and which head it framed as S's.
      const { rows: frames } = await db.admin.query<{ head: string; alias: string[] | null; figure: string | null }>(
        "SELECT head_id::text AS head, before->'alias' AS alias, before->>'figure' AS figure FROM import_frame WHERE user_id = $1 AND import_number = 2 ORDER BY head_id",
        [u.userId],
      );
      return {
        same: counts(same),
        folded: counts(folded),
        fig: shownFigure(all, [headFor(m!), ph('mfc', n!)]),
        frames: frames.filter((f) => f.head !== ph('mfc', stay!)),
        m: m!,
        n: n!,
      };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R.fig).toMatchObject({ owned: 2, score: 6 });
    // S is R (the real head is itself an import head), ph(N) is framed as R's: not the least ph.
    expect(P.frames).toEqual(
      [
        { head: headFor(P.m), alias: [ph('mfc', P.n)], figure: null },
        { head: ph('mfc', P.n), alias: [ph('mfc', P.n)], figure: headFor(P.m) },
      ].sort((x, y) => (x.head < y.head ? -1 : 1)),
    );
    expect.soft(P.same).toEqual(R.same);
    expect.soft(P.fig).toEqual(R.fig);
    expect.soft(P.folded).toEqual(R.folded);
  }, 240_000);
});

describe("F5c: the merged figure's field base", () => {
  it("ph(N)'s score changed after R's; after the learn MFC changes it again: the base of the head the shown value comes from, as the twin", async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [m] = ids(1, true);
      const [n] = ids(1, false);
      if (twin) known.set(n!, headFor(m!));
      // Both rows state 5 (the twin's one figure has one score); then MFC changes N's to 8.
      ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { score: '5/10' }), row(n!, { score: '5/10' })]), exportDate: '2026-12-01' }));
      await new Promise((r) => setTimeout(r, 1_100));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { score: '5/10' }), row(n!, { score: '8/10' })]), exportDate: '2026-12-02' }));
      known.set(n!, headFor(m!));
      await new Promise((r) => setTimeout(r, 1_100));
      const third = ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { score: '5/10' }), row(n!, { score: '9/10' })]), exportDate: '2026-12-03' }));
      const all = fold((await drain(u)).events);
      return { third: counts(third), fig: shownFigure(all, [headFor(m!), ph('mfc', n!)]) };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R).toMatchObject({ third: { conflictsRaised: 0 }, fig: { score: 9 } });
    expect(P).toEqual(R);
  }, 240_000);

  it('MFC cleared M\'s score, ph(N) still states 6; after the learn MFC changes N\'s score to 7: as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [m] = ids(1, true);
      const [n] = ids(1, false);
      if (twin) known.set(n!, headFor(m!));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { score: '5/10' }), row(n!, { score: '6/10' })]), exportDate: '2026-12-01' }));
      await new Promise((r) => setTimeout(r, 1_100));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!, { score: '6/10' })]), exportDate: '2026-12-02' }));
      known.set(n!, headFor(m!));
      await new Promise((r) => setTimeout(r, 1_100));
      const third = ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!, { score: '7/10' })]), exportDate: '2026-12-03' }));
      const all = fold((await drain(u)).events);
      return { third: counts(third), fig: shownFigure(all, [headFor(m!), ph('mfc', n!)]) };
    };
    const R = await run(true);
    const P = await run(false);
    console.log('FB twin', JSON.stringify(R));
    console.log('FB ph  ', JSON.stringify(P));
    expect.soft(P).toEqual(R);
  }, 240_000);

  it("R's own base says MFC cleared the score (null), ph(N)'s states 6: the member's 9 under R is their own change, no conflict, as the twin", async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [m] = ids(1, true);
      const [n] = ids(1, false);
      if (twin) known.set(n!, headFor(m!));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { score: '5/10' }), row(n!, { score: '6/10' })]), exportDate: '2026-12-01' }));
      await new Promise((r) => setTimeout(r, 1_100));
      // MFC clears M's score: R's field base becomes null.
      ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!, { score: '6/10' })]), exportDate: '2026-12-02' }));
      known.set(n!, headFor(m!));
      const { cursor } = await drain(u);
      ok(await u.push({ clientId: randomUUID(), events: [edit(u, `uf/${headFor(m!)}/score`, { score: 9 }, cursor)] }));
      await new Promise((r) => setTimeout(r, 1_100));
      const same = ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!, { score: '6/10' })]), exportDate: '2026-12-05' }));
      const all = fold((await drain(u)).events);
      return { same: counts(same), fig: shownFigure(all, [headFor(m!), ph('mfc', n!)]) };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R).toMatchObject({ same: { conflictsRaised: 0 }, fig: { score: 9 } });
    expect(P).toEqual(R);
  }, 240_000);
});

describe('Push answers on an aliased figure: decided whole, as the twin', () => {
  /**
   * The member's figure a: import 1 Count 1 score 7 (a placeholder in P), the spine learns a, the app adds a copy
   * and writes score 9 under the card head, MFC then says Count 2 and score 8: a conflict (the score). The member
   * answers it; then the same export is imported again, which must be unchanged.
   */
  const scenario = async (twin: boolean, choice: 'keep' | 'take' | 'per_copy') => {
    const u = await SyncCaller.enrol(h);
    const [a] = ids(1, twin);
    const [stay] = ids(1, false);
    const [hit] = ids(1, true);
    ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { score: '7/10' }), row(stay!), row(hit!)]), exportDate: '2026-12-01' }));
    known.set(a!, headFor(a!));
    const { cursor } = await drain(u);
    const appOcc = randomUUID();
    ok(
      await u.push({
        clientId: randomUUID(),
        events: [
          edit(u, `occ/${appOcc}/head`, { head_id: headFor(a!) }, cursor),
          edit(u, `occ/${appOcc}/status`, { status: 'owned' }, cursor),
          edit(u, `uf/${headFor(a!)}/score`, { score: 9 }, cursor),
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 1_100));
    const csv = mfcCsv([row(a!, { count: '2', score: '8/10' }), row(stay!), row(hit!)]);
    const second = ok(await u.importMfcExport({ csvText: csv, exportDate: '2026-12-10' }));
    const item = second.review.flatMap((g) => g.items)[0];
    const { cursor: c2 } = await drain(u);
    const body =
      choice === 'per_copy'
        ? { item: 'figure', rev: item?.rev ?? 'none', choice, copies: [{ occ: appOcc, status: 'former' }], fields: { score: 'app' } }
        : { item: 'figure', rev: item?.rev ?? 'none', choice };
    // The answer asks the spine afresh about the placeholder's id (placeholder-answers.test.ts A7: refused while it is down).
    const answered = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${item?.headId ?? headFor(a!)}`, body, c2)] }));
    await new Promise((r) => setTimeout(r, 1_100));
    const third = ok(await u.importMfcExport({ csvText: csv, exportDate: '2026-12-11' }));
    const all = fold((await drain(u)).events);
    return {
      raised: second.conflictsRaised,
      outcome: answered.results.map((r) => r.outcome),
      after: shownFigure(all, [headFor(a!), ph('mfc', a!)]),
      third: counts(third),
    };
  };
  for (const choice of ['take', 'keep', 'per_copy'] as const) {
    it(`${choice}: the copies and the score as the twin's, and the next import of the same export unchanged`, async () => {
      const R = await scenario(true, choice);
      const P = await scenario(false, choice);
      expect(R.raised).toBe(1);
      expect(R.outcome).toEqual([PushOutcome.APPLIED]);
      // per_copy retires the app's own copy (former); keep and take leave both copies owned.
      expect(R.after.owned).toBe(choice === 'per_copy' ? 1 : 2);
      expect.soft(P.raised).toBe(R.raised);
      expect.soft(P.outcome).toEqual(R.outcome);
      expect.soft(P.after, 'copies and score after the answer').toEqual(R.after);
      expect.soft(P.third, 'the next import').toEqual(R.third);
    }, 240_000);
  }

  it('undo of a change entry on an aliased figure: as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [a] = ids(1, twin);
      const [hit] = ids(1, true);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(hit!)]), exportDate: '2026-12-01' }));
      known.set(a!, headFor(a!));
      const { cursor } = await drain(u);
      const appOcc = randomUUID();
      ok(await u.push({ clientId: randomUUID(), events: [edit(u, `occ/${appOcc}/head`, { head_id: headFor(a!) }, cursor), edit(u, `occ/${appOcc}/status`, { status: 'wished' }, cursor)] }));
      await new Promise((r) => setTimeout(r, 1_100));
      // MFC alone lowers the Count to 1: a change entry, undone by the member.
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!), row(hit!)]), exportDate: '2026-12-10' }));
      const change = second.applied[0];
      const { cursor: c2 } = await drain(u);
      const undo = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${change?.headId ?? headFor(a!)}`, { item: 'change', rev: change?.rev ?? 'none', choice: 'undo' }, c2)] }));
      const all = fold((await drain(u)).events);
      const wished = shownFigure(all, [headFor(a!), ph('mfc', a!)]);
      return { applied: second.applied.length, outcome: undo.results.map((r) => r.outcome), after: wished };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R.applied).toBe(1);
    expect(P).toEqual(R);
  }, 240_000);
});

describe('a LATE edit under the card head (made before an import it had not seen)', () => {
  it('a copy added under R before import 2 and pushed after it: replayed against the figure, as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [a] = ids(1, twin);
      const [hit] = ids(1, true);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(a!), row(hit!)]), exportDate: '2026-12-01' }));
      known.set(a!, headFor(a!));
      // The device saw the feed up to here, then went offline and added a copy under the card head.
      const { cursor: seen } = await drain(u);
      await new Promise((r) => setTimeout(r, 1_100));
      // MFC Count 2: the import, not knowing the device's copy, makes one.
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(hit!)]), exportDate: '2026-12-10' }));
      const occ = randomUUID();
      // The replay uses the group the import STORED in its frame: the spine is down and never asked.
      spineDown = true;
      const calls = spineCalls;
      const late = await u.push({
          clientId: randomUUID(),
          events: [
            { ...edit(u, `occ/${occ}/head`, { head_id: headFor(a!) }, seen), version: canonicalVersion({ instant: new Date(Date.now() - 1_000), counter: (counter += 1), deviceId: u.deviceId }) },
            { ...edit(u, `occ/${occ}/status`, { status: 'owned' }, seen), version: canonicalVersion({ instant: new Date(Date.now() - 1_000), counter: (counter += 1), deviceId: u.deviceId }) },
          ],
        }).finally(() => {
          spineDown = false;
        });
      expect(spineCalls).toBe(calls);
      const all = fold((await drain(u)).events);
      await new Promise((r) => setTimeout(r, 1_100));
      const third = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(hit!)]), exportDate: '2026-12-11' }));
      const after = fold((await drain(u)).events);
      return {
        second: counts(second),
        outcomes: ok(late).results.map((r) => r.outcome),
        shown: shownFigure(all, [headFor(a!), ph('mfc', a!)]),
        third: counts(third),
        afterThird: shownFigure(after, [headFor(a!), ph('mfc', a!)]),
      };
    };
    const R = await run(true);
    const P = await run(false);
    console.log('LATE twin', JSON.stringify(R));
    console.log('LATE ph  ', JSON.stringify(P));
    expect.soft(P.second).toEqual(R.second);
    expect.soft(P.outcomes).toEqual(R.outcomes);
    expect.soft(P.shown, 'copies after the late push').toEqual(R.shown);
    expect.soft(P.third).toEqual(R.third);
    expect.soft(P.afterThird, 'copies after the next import').toEqual(R.afterThird);
  }, 240_000);
});

describe('a LATE edit whose import ran before the spine learned N (the frame holds no group)', () => {
  it('a copy added offline before import 2 and pushed after the learn: on the head the device had, replayed as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [a] = ids(1, twin);
      const [hit] = ids(1, true);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(a!), row(hit!)]), exportDate: '2026-12-01' }));
      // The device saw ph(a) (the twin: R) and went offline; before import 2 the spine knew nothing of a.
      const { cursor: seen } = await drain(u);
      await new Promise((r) => setTimeout(r, 1_100));
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(hit!)]), exportDate: '2026-12-10' }));
      // Then the spine learns a; then the device's offline copy arrives, late for import 2.
      known.set(a!, headFor(a!));
      const head = twin ? headFor(a!) : ph('mfc', a!);
      const occ = randomUUID();
      const stamp = () => canonicalVersion({ instant: new Date(Date.now() - 1_000), counter: (counter += 1), deviceId: u.deviceId });
      const late = ok(
        await u.push({
          clientId: randomUUID(),
          events: [
            { ...edit(u, `occ/${occ}/head`, { head_id: head }, seen), version: stamp() },
            { ...edit(u, `occ/${occ}/status`, { status: 'owned' }, seen), version: stamp() },
          ],
        }),
      );
      const shown = shownFigure(fold((await drain(u)).events), [headFor(a!), ph('mfc', a!)]);
      await new Promise((r) => setTimeout(r, 1_100));
      const third = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(hit!)]), exportDate: '2026-12-11' }));
      const afterThird = shownFigure(fold((await drain(u)).events), [headFor(a!), ph('mfc', a!)]);
      return { second: counts(second), outcomes: late.results.map((r) => r.outcome), shown, third: counts(third), afterThird };
    };
    const R = await run(true);
    const P = await run(false);
    expect(R.shown.owned).toBe(2);
    expect(P).toEqual(R);
  }, 240_000);
});

describe('U3-FLIP (flipped by U3-4): a late edit under the card head, late for an import that ran before the spine learned N', () => {
  // Twin differential seed 424 (FIX1.md). The import's frames hold no group (N unknown then); the device
  // got card R after the learn while its feed basis is older than that import. The twin replays the edit
  // against R's frame. Until U3-4 the placeholder member's edit was placed by LWW (todayDiffers = true: one
  // copy more). Now GetProducts records N -> R before the device gets R (INV-K) and Push replays the edit
  // against ph(N)'s frame through mfc_known: the twin is equal.
  const todayDiffers = false;
  it('U3-FLIP: the copy added under R is replayed against ph(N)\'s frame, as the twin replays it against R\'s', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const [a] = ids(1, twin);
      const [hit] = ids(1, true);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(a!), row(hit!)]), exportDate: '2026-12-01' }));
      const { cursor: seen } = await drain(u);
      await new Promise((r) => setTimeout(r, 1_100));
      // Import 2 (MFC Count 2) runs while the spine still does not know a: it makes the second copy.
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a!, { count: '2' }), row(hit!)]), exportDate: '2026-12-10' }));
      // The spine learns a; the device fetches card R, but its feed is still at `seen`; it adds a copy under R.
      known.set(a!, headFor(a!));
      // (The twin's device held R from the start.) GetProducts is the one way a device gets R for ph(a).
      if (!twin) expect(ok(await u.getProducts({ refs: [phRef(a!)] })).products.map((p) => p.headId)).toEqual([headFor(a!)]);
      const occ = randomUUID();
      const stamp = () => canonicalVersion({ instant: new Date(Date.now() - 1_000), counter: (counter += 1), deviceId: u.deviceId });
      const late = ok(
        await u.push({
          clientId: randomUUID(),
          events: [
            { ...edit(u, `occ/${occ}/head`, { head_id: headFor(a!) }, seen), version: stamp() },
            { ...edit(u, `occ/${occ}/status`, { status: 'owned' }, seen), version: stamp() },
          ],
        }),
      );
      const shown = shownFigure(fold((await drain(u)).events), [headFor(a!), ph('mfc', a!)]);
      return { second: counts(second), outcomes: late.results.map((r) => r.outcome), shown };
    };
    const R = await run(true);
    const P = await run(false);
    // The twin: the import's second copy is withdrawn by the replay (the device's copy counts): 2 owned.
    expect(R.shown.owned).toBe(2);
    expect(P.second).toEqual(R.second);
    if (todayDiffers) {
      // Today: placed by LWW next to the import's copy: 3 owned.
      expect(P.shown.owned).toBe(3);
    } else {
      expect(P).toEqual(R);
    }
  }, 240_000);
});

describe('CHAL1 N3: the known-ids mapping in Push (holds.ts onKnown) and its two skips', () => {
  /** A copy pushed under `head` with a basis before the second import, its version a second back. */
  const lateCopy = async (u: SyncCaller, head: string, seen: string) => {
    const occ = randomUUID();
    const stamp = () => canonicalVersion({ instant: new Date(Date.now() - 1_000), counter: (counter += 1), deviceId: u.deviceId });
    return ok(
      await u.push({
        clientId: randomUUID(),
        events: [
          { ...edit(u, `occ/${occ}/head`, { head_id: head }, seen), version: stamp() },
          { ...edit(u, `occ/${occ}/status`, { status: 'owned' }, seen), version: stamp() },
        ],
      }),
    ).results.map((r) => PushOutcome[r.outcome]);
  };

  it('G: a real head with its own frame is not read as the placeholder mfc_known maps to it: n merged into m\'s head R, a late copy under R is replayed on R\'s frame', async () => {
    const u = await SyncCaller.enrol(h);
    const [m] = ids(1, true);
    const [n] = ids(1, false);
    const R = headFor(m!);
    ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!)]), exportDate: '2026-12-01' }));
    const { cursor: seen } = await drain(u);
    await new Promise((r) => setTimeout(r, 1_100));
    // MFC Count 2 for m: the import adds a second copy under R and settles R.
    ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { count: '2' }), row(n!)]), exportDate: '2026-12-10' }));
    // The spine merges n into m's product R; the device's GetProducts records n -> R.
    known.set(n!, R);
    ok(await u.getProducts({ refs: [phRef(n!)] }));
    const outcomes = await lateCopy(u, R, seen);
    const all = fold((await drain(u)).events);
    // Replayed on R's own frame (the late copy counts toward MFC's Count 2: the import's second copy goes).
    expect({ outcomes, R: shownFigure(all, [R]).owned }).toEqual({ outcomes: ['APPLIED', 'APPLIED'], R: 2 });
  }, 240_000);

  // H pins today's behaviour, the CHAL1 S4 class (one head per id, a spine move after the import): the
  // late copy is placed by time, as before U3-4. Adding R2 to the shared frame instead would count it
  // toward MFC's 2 + 2 (3 shown under R1 and ph(n)); that belongs with the multi-head follow-up (ledger).
  it('H: a placeholder frame shared under another figure gains no head: n merged into m\'s R1 at import 2, then R1 into R2; a late copy under R2 stays its own', async () => {
    const u = await SyncCaller.enrol(h);
    const [m] = ids(1, true);
    const [n] = ids(1, false);
    const R1 = headFor(m!);
    ok(await u.importMfcExport({ csvText: mfcCsv([row(m!), row(n!)]), exportDate: '2026-12-01' }));
    const { cursor: seen } = await drain(u);
    await new Promise((r) => setTimeout(r, 1_100));
    // Import 2 knows n as m's R1: ph(n) is decided under R1's figure (its frame names figure R1).
    known.set(n!, R1);
    ok(await u.importMfcExport({ csvText: mfcCsv([row(m!, { count: '2' }), row(n!, { count: '2' })]), exportDate: '2026-12-10' }));
    // The spine merges R1 into R2; the device's GetProducts for ph(n) records n -> R2.
    const R2 = headFor(`${m!}-merged`);
    known.set(n!, R2);
    known.set(m!, R2);
    ok(await u.getProducts({ refs: [phRef(n!)] }));
    const outcomes = await lateCopy(u, R2, seen);
    const all = fold((await drain(u)).events);
    expect({ outcomes, figure: shownFigure(all, [R1, ph('mfc', n!)]).owned, R2: shownFigure(all, [R2]).owned }).toEqual({ outcomes: ['APPLIED', 'APPLIED'], figure: 4, R2: 1 });
  }, 240_000);
});

const phRef = (id: string) => ({ ref: { case: 'headId' as const, value: ph('mfc', id) } });
const demandRows = async () =>
  (await db.admin.query<{ r: string }>(`SELECT row_to_json(d)::text AS r FROM mfc_demand d ORDER BY mfc_id`)).rows.map((x) => x.r);
const quotaRows = async () =>
  (await db.admin.query<{ r: string }>(`SELECT row_to_json(q)::text AS r FROM import_demand_quota q ORDER BY user_id, day`)).rows.map((x) => x.r);

describe('F6: a read never creates fetch demand', () => {
  it('1,000 GetProducts calls naming ph heads (resolved, unresolved, never imported) leave mfc_demand and the quota rows as they were', async () => {
    const u = await SyncCaller.enrol(h);
    const misses = ids(100, false);
    const hits = ids(100, true);
    const strangers = ids(100, false);
    ok(await u.importMfcExport({ csvText: mfcCsv([...misses, ...hits].map((id) => row(id))), exportDate: '2026-12-01' }));
    const demand = await demandRows();
    const quota = await quotaRows();
    expect(demand.length).toBeGreaterThanOrEqual(100);
    let cards = 0;
    let unresolved = 0;
    for (let i = 0; i < 1_000; i += 1) {
      const res = ok(await u.getProducts({ refs: [phRef(misses[i % 100]!), phRef(hits[i % 100]!), phRef(strangers[i % 100]!)] }));
      cards += res.products.length;
      unresolved += res.unresolved.length;
    }
    // Real hits AND real misses answered (F13): every call 1 card and 2 unresolved, each named ph again.
    expect([cards, unresolved]).toEqual([1_000, 2_000]);
    expect(await demandRows()).toEqual(demand);
    expect(await quotaRows()).toEqual(quota);
  }, 240_000);
});

describe('the load line: GetProducts for 5,000 ph heads', () => {
  it('25 calls of 200 refs (half resolved), as a device re-asks them, four rounds: p95 recorded', async () => {
    const u = await SyncCaller.enrol(h);
    // Hits and misses interleaved (7,919 is prime to 5,000, so this is a permutation).
    const all = [...ids(2_500, true), ...ids(2_500, false)].map((_, i, xs) => xs[(i * 7_919) % xs.length]!);
    const ms: number[] = [];
    let cards = 0;
    let unresolved = 0;
    for (let round = 0; round < 4; round += 1) {
      for (let at = 0; at < all.length; at += 200) {
        const refs = all.slice(at, at + 200).map(phRef);
        let token = '';
        const t0 = performance.now();
        do {
          const res = ok(await u.getProducts({ refs, pageSize: 200, pageToken: token }));
          cards += res.products.length;
          unresolved += res.unresolved.length;
          token = res.nextPageToken;
        } while (token !== '');
        ms.push(performance.now() - t0);
      }
    }
    ms.sort((a, b) => a - b);
    const p = (q: number) => ms[Math.min(ms.length - 1, Math.ceil(q * ms.length) - 1)]!;
    console.log(`LOAD 5000 ph heads: ${ms.length} calls, p50 ${p(0.5).toFixed(1)} ms, p95 ${p(0.95).toFixed(1)} ms, max ${ms[ms.length - 1]!.toFixed(1)} ms`);
    expect([cards, unresolved]).toEqual([10_000, 10_000]);
    expect(p(0.95)).toBeLessThan(2_000);
  }, 240_000);
});
