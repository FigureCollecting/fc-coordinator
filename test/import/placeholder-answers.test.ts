// IMPORT-FILL unit 2, fix round 1: the group of a placeholder's figure is the one the app sees WHEN the
// server decides, not the one an earlier import stored. Items raised while the spine did not know N
// (or by develop, whose frames store no group) and answered after it learned N; a placeholder MFC
// dropped and re-listed after the learn; the spine down at answer time. Each against the resolved TWIN
// (N known from the start). Real app, real migrated Postgres, a fake SpineRead with real misses and
// real hits. Never prod. (Adapted from the challenger's repros, u2-chal chal-answer-after-learn and
// chal-relist.)
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { PushOutcome, SyncOp, canonicalVersion, compareVersion, type ImportMfcExportResponse, type SyncEvent } from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importOccId } from '../../src/import/occ.js';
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
let spineDown = false;
let spineCalls = 0;

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      spineCalls += 1;
      if (spineDown) throw new ConnectError('down', Code.Unavailable);
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      const byHead = new Map<string, string[]>();
      for (const id of ids) {
        const head = known.get(id);
        if (head !== undefined) byHead.set(head, [...(byHead.get(head) ?? []), id]);
      }
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: [...byHead.keys()].map((head) => ({ productId: head, requestedAs: byHead.get(head)!.map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) })),
          unresolved: ids.filter((i) => !known.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })),
          coverage: {},
        }),
        nextPageToken: '',
      });
    },
  });
  const spineRead = new SpineReadClient(spine.baseUrl);
  h = await startSyncApp(db.app, undefined, undefined, undefined, { import: { db: db.app, spineRead, occIdKey: KEY }, catalog: { spineRead, mediaBaseUrl: null } });
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

let next = 9_400_000;
const fresh = () => String((next += 1));
const row = (id: string, extra: Partial<FixtureRow> = {}): FixtureRow => ({ id, status: 'Owned', count: '1', score: '', wishability: '0', note: '', ...extra });
let counter = 0;
/** An edit stamped now (a real device clock). */
const edit = (c: SyncCaller, facetKey: string, body: object, basis: string) => ({
  facetKey,
  version: canonicalVersion({ instant: new Date(), counter: (counter += 1), deviceId: c.deviceId }),
  op: SyncOp.UPSERT,
  payload: JSON.stringify({ ...body, ...DISPLAY }),
  basis,
});
async function drain(caller: SyncCaller): Promise<{ events: SyncEvent[]; cursor: string }> {
  const events: SyncEvent[] = [];
  let cursor = '';
  for (;;) {
    const page = ok(await caller.delta({ cursor, limit: 1000 }));
    events.push(...page.events);
    cursor = page.nextCursor;
    if (!page.hasMore) return { events, cursor };
  }
}
const fold = (events: readonly SyncEvent[]) => new Map(events.map((e) => [e.facetKey, e]));
const payloadOf = <T>(e: SyncEvent | undefined): T | null => (e === undefined || e.op !== SyncOp.UPSERT ? null : (JSON.parse(e.payload) as T));
/** The figure as the app shows it over `heads` (ER grouping: copies by status, the newest value). */
function shown(all: ReadonlyMap<string, SyncEvent>, heads: readonly string[]) {
  const on = new Set(heads);
  const kinds: Record<string, number> = {};
  for (const e of all.values()) {
    const m = /^occ\/([^/]+)\/head$/.exec(e.facetKey);
    const head = payloadOf<{ head_id: string }>(e)?.head_id;
    if (m === null || head === undefined || !on.has(head)) continue;
    const s = payloadOf<{ status: string }>(all.get(`occ/${m[1]}/status`))?.status;
    if (s !== undefined) kinds[s] = (kinds[s] ?? 0) + 1;
  }
  const field = (f: string) => {
    let best: SyncEvent | undefined;
    for (const hd of heads) {
      const e = all.get(`uf/${hd}/${f}`);
      if (e !== undefined && (best === undefined || compareVersion(e.version, best.version) > 0)) best = e;
    }
    return payloadOf<Record<string, unknown>>(best)?.[f] ?? null;
  };
  return { ...kinds, score: field('score'), note: field('note') };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ic = (r: ImportMfcExportResponse) => ({
  added: r.added,
  moved: r.moved,
  unchanged: r.unchanged,
  occurrencesAdded: r.occurrencesAdded,
  occurrencesRemoved: r.occurrencesRemoved,
  occurrencesStatusChanged: r.occurrencesStatusChanged,
  conflictsRaised: r.conflictsRaised,
  keptNewer: r.keptNewer,
});
/** What develop's frames hold: no group, no frame row for another head of a figure. */
async function asDevelopFrames(userId: string): Promise<void> {
  await db.admin.query("DELETE FROM import_frame WHERE user_id = $1 AND before ? 'figure'", [userId]);
  await db.admin.query("UPDATE import_frame SET before = before - 'alias' WHERE user_id = $1 AND before ? 'alias'", [userId]);
}

/**
 * `learn`: 'after' = the spine learns a after the import that raised the item (A1-A4); 'develop' = it
 * learned it before, but the item and frames are as develop wrote them, with no group (A5).
 */
type Learn = 'after' | 'develop';

describe('A1: UNDO of a change entry raised before the learn', () => {
  for (const learn of ['after', 'develop'] as const) {
    it(`${learn}: the member's newer score under R makes the undo STALE, as the twin's`, async () => {
      const run = async (twin: boolean) => {
        const u = await SyncCaller.enrol(h);
        const a = fresh();
        const hit = fresh();
        known.set(hit, headFor(hit));
        if (twin) known.set(a, headFor(a));
        ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { score: '7/10', note: 'x' }), row(hit)]), exportDate: '2026-12-01' }));
        // develop: the spine learns a between the imports, so the raising import grouped ph(a) and R.
        if (learn === 'develop') known.set(a, headFor(a));
        await sleep(1_100);
        const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { score: '8/10', note: 'x' }), row(hit)]), exportDate: '2026-12-02' }));
        const change = second.applied.find((i) => i.headId !== headFor(hit));
        if (learn === 'develop') await asDevelopFrames(u.userId);
        known.set(a, headFor(a));
        await sleep(1_100);
        const { cursor } = await drain(u);
        ok(await u.push({ clientId: randomUUID(), events: [edit(u, `uf/${headFor(a)}/score`, { score: 3 }, cursor)] }));
        await sleep(1_100);
        const { cursor: c2 } = await drain(u);
        const undo = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${change?.headId ?? 'none'}`, { item: 'change', rev: change?.rev ?? 'none', choice: 'undo' }, c2)] }));
        await sleep(1_100);
        const same = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { score: '8/10', note: 'x' }), row(hit)]), exportDate: '2026-12-03' }));
        const all = fold((await drain(u)).events);
        return { change: change !== undefined, undo: undo.results.map((r) => PushOutcome[r.outcome]), same: ic(same), fig: shown(all, [headFor(a), ph('mfc', a)]) };
      };
      const T = await run(true);
      const P = await run(false);
      expect(T).toMatchObject({ change: true, undo: ['STALE'], fig: { score: 3 } });
      expect.soft(P.undo, 'undo outcome').toEqual(T.undo);
      expect.soft(P.same, 'the same export again').toEqual(T.same);
      expect.soft(P.fig, 'figure shown').toEqual(T.fig);
    }, 240_000);
  }
});

describe('A2-A4: TAKE, KEEP, per_copy on a counts conflict raised before the learn; the member added a copy under R after it', () => {
  for (const learn of ['after', 'develop'] as const) {
    for (const choice of ['take', 'keep', 'per_copy'] as const) {
      it(`${learn} ${choice}: equal to the twin after the answer, after the same export again, and after MFC Count 3`, async () => {
        const run = async (twin: boolean) => {
          const u = await SyncCaller.enrol(h);
          const a = fresh();
          const hit = fresh();
          known.set(hit, headFor(hit));
          if (twin) known.set(a, headFor(a));
          ok(await u.importMfcExport({ csvText: mfcCsv([row(a), row(hit)]), exportDate: '2026-12-01' }));
          // develop: the spine learns a between the imports, so the raising import grouped ph(a) and R.
          if (learn === 'develop') known.set(a, headFor(a));
          const { cursor } = await drain(u);
          ok(await u.push({ clientId: randomUUID(), events: [edit(u, `occ/${importOccId(KEY, u.userId, a, 1)}/status`, { status: 'ordered' }, cursor)] }));
          await sleep(1_100);
          const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { count: '2' }), row(hit)]), exportDate: '2026-12-02' }));
          const item = second.review.flatMap((g) => g.items)[0];
          if (learn === 'develop') await asDevelopFrames(u.userId);
          known.set(a, headFor(a));
          await sleep(1_100);
          const { cursor: c2 } = await drain(u);
          const appOcc = randomUUID();
          ok(await u.push({ clientId: randomUUID(), events: [edit(u, `occ/${appOcc}/head`, { head_id: headFor(a) }, c2), edit(u, `occ/${appOcc}/status`, { status: 'owned' }, c2)] }));
          await sleep(1_100);
          const { cursor: c3 } = await drain(u);
          const body =
            choice === 'per_copy' ? { item: 'figure', rev: item?.rev ?? 'none', choice, copies: [{ occ: appOcc, status: 'former' }] } : { item: 'figure', rev: item?.rev ?? 'none', choice };
          const ans = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${item?.headId ?? 'none'}`, body, c3)] }));
          const afterAnswer = shown(fold((await drain(u)).events), [headFor(a), ph('mfc', a)]);
          await sleep(1_100);
          const same = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { count: '2' }), row(hit)]), exportDate: '2026-12-03' }));
          await sleep(1_100);
          const three = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { count: '3' }), row(hit)]), exportDate: '2026-12-04' }));
          const all = fold((await drain(u)).events);
          return {
            raised: second.conflictsRaised,
            answer: ans.results.map((r) => PushOutcome[r.outcome]),
            afterAnswer,
            same: ic(same),
            three: ic(three),
            fig: shown(all, [headFor(a), ph('mfc', a)]),
          };
        };
        const T = await run(true);
        const P = await run(false);
        expect(T).toMatchObject({ raised: 1, answer: ['APPLIED'] });
        expect.soft(P.raised).toEqual(T.raised);
        expect.soft(P.answer).toEqual(T.answer);
        expect.soft(P.afterAnswer, 'after the answer').toEqual(T.afterAnswer);
        expect.soft(P.same, 'the same export again').toEqual(T.same);
        expect.soft(P.three, 'MFC Count 3').toEqual(T.three);
        expect.soft(P.fig, 'at the end').toEqual(T.fig);
      }, 240_000);
    }
  }
});

describe('A6: a placeholder MFC dropped, re-listed after the spine learned N (B1)', () => {
  it('the member re-added it in the app (a copy and score 9 under ph(N)) while it was dropped; MFC lists it again with score 8: as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const b = fresh();
      const hit = fresh();
      known.set(hit, headFor(hit));
      if (twin) known.set(b, headFor(b));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(b, { score: '7/10' }), row(hit)]), exportDate: '2026-12-01' }));
      await sleep(1_100);
      const dropped = ok(await u.importMfcExport({ csvText: mfcCsv([row(hit)]), exportDate: '2026-12-02' }));
      const { cursor } = await drain(u);
      const head = twin ? headFor(b) : ph('mfc', b);
      const occ = randomUUID();
      const pushed = ok(
        await u.push({
          clientId: randomUUID(),
          events: [edit(u, `occ/${occ}/head`, { head_id: head }, cursor), edit(u, `occ/${occ}/status`, { status: 'owned' }, cursor), edit(u, `uf/${head}/score`, { score: 9 }, cursor)],
        }),
      );
      known.set(b, headFor(b));
      await sleep(1_100);
      const again = ok(await u.importMfcExport({ csvText: mfcCsv([row(b, { score: '8/10' }), row(hit)]), exportDate: '2026-12-10' }));
      const all = fold((await drain(u)).events);
      return { dropped: ic(dropped), outcomes: pushed.results.map((r) => PushOutcome[r.outcome]), again: ic(again), fig: shown(all, [headFor(b), ph('mfc', b)]) };
    };
    const T = await run(true);
    const P = await run(false);
    expect(T).toMatchObject({ again: { conflictsRaised: 1 }, fig: { owned: 1, score: 9 } });
    expect.soft(P.dropped).toEqual(T.dropped);
    expect.soft(P.outcomes).toEqual(T.outcomes);
    expect.soft(P.again, 'import after re-list').toEqual(T.again);
    expect.soft(P.fig, 'copies and score shown').toEqual(T.fig);
  }, 240_000);

  it('re-listed after the learn, then dropped by MFC again: its copies are decided with R, as the twin (no lookup: the base names R)', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const b = fresh();
      const hit = fresh();
      known.set(hit, headFor(hit));
      if (twin) known.set(b, headFor(b));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(b, { count: '2', note: 'x' }), row(hit)]), exportDate: '2026-12-01' }));
      await sleep(1_100);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(hit)]), exportDate: '2026-12-02' }));
      known.set(b, headFor(b));
      await sleep(1_100);
      const relisted = ok(await u.importMfcExport({ csvText: mfcCsv([row(b, { count: '2', note: 'x' }), row(hit)]), exportDate: '2026-12-03' }));
      const { cursor } = await drain(u);
      const occ = randomUUID();
      ok(await u.push({ clientId: randomUUID(), events: [edit(u, `occ/${occ}/head`, { head_id: headFor(b) }, cursor), edit(u, `occ/${occ}/status`, { status: 'wished' }, cursor)] }));
      await sleep(1_100);
      const droppedAgain = ok(await u.importMfcExport({ csvText: mfcCsv([row(hit)]), exportDate: '2026-12-04' }));
      const all = fold((await drain(u)).events);
      const items = [headFor(b), ph('mfc', b)].flatMap((hd) => ['figure', 'change'].filter((k) => all.get(`imp/mfc/${k}/${hd}`)?.op === SyncOp.UPSERT).map((k) => k));
      return { relisted: ic(relisted), droppedAgain: ic(droppedAgain), fig: shown(all, [headFor(b), ph('mfc', b)]), items: items.sort() };
    };
    const T = await run(true);
    const P = await run(false);
    expect(T.droppedAgain.occurrencesRemoved).toBeGreaterThan(0);
    expect(P).toEqual(T);
  }, 240_000);

  it('control, no app edit: the dropped placeholder re-listed after the learn, then the same export again: as the twin', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const b = fresh();
      const hit = fresh();
      known.set(hit, headFor(hit));
      if (twin) known.set(b, headFor(b));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(b, { count: '2', score: '7/10' }), row(hit)]), exportDate: '2026-12-01' }));
      await sleep(1_100);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(hit)]), exportDate: '2026-12-02' }));
      known.set(b, headFor(b));
      await sleep(1_100);
      const again = ok(await u.importMfcExport({ csvText: mfcCsv([row(b, { count: '2', score: '7/10' }), row(hit)]), exportDate: '2026-12-10' }));
      await sleep(1_100);
      const same = ok(await u.importMfcExport({ csvText: mfcCsv([row(b, { count: '2', score: '7/10' }), row(hit)]), exportDate: '2026-12-11' }));
      const all = fold((await drain(u)).events);
      return { again: ic(again), same: ic(same), fig: shown(all, [headFor(b), ph('mfc', b)]) };
    };
    const T = await run(true);
    const P = await run(false);
    expect(P).toEqual(T);
  }, 240_000);
});

describe('A7 (U3-4, CHAL2 S-a): the spine unreachable at answer time', () => {
  it('a placeholder item is decided from mfc_known, exactly as with the spine up, with at most one spine call; an item with no placeholder too', async () => {
    const run = async (down: boolean) => {
      const u = await SyncCaller.enrol(h);
      const a = fresh();
      const real = fresh();
      const hit = fresh();
      known.set(hit, headFor(hit));
      known.set(real, headFor(real));
      ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { score: '7/10' }), row(real, { score: '7/10' }), row(hit)]), exportDate: '2026-12-01' }));
      const { cursor } = await drain(u);
      ok(await u.push({ clientId: randomUUID(), events: [edit(u, `uf/${ph('mfc', a)}/score`, { score: 9 }, cursor), edit(u, `uf/${headFor(real)}/score`, { score: 9 }, cursor)] }));
      await sleep(1_100);
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { score: '8/10' }), row(real, { score: '8/10' }), row(hit)]), exportDate: '2026-12-02' }));
      const items = second.review.flatMap((g) => g.items);
      const onPh = items.find((i) => i.headId === ph('mfc', a))!;
      const onReal = items.find((i) => i.headId === headFor(real))!;
      expect([onPh, onReal].every((i) => i !== undefined)).toBe(true);
      // The spine learns a; the device asks for card R (GetProducts records a -> R) and adds a copy under R.
      known.set(a, headFor(a));
      expect(ok(await u.getProducts({ refs: [{ ref: { case: 'headId', value: ph('mfc', a) } }] })).products.map((p) => p.headId)).toEqual([headFor(a)]);
      // The member moves their figure to card R: removes the import's copy of a and adds their own under R.
      const { cursor: c1, events: seen } = await drain(u);
      const mfcCopy = [...fold(seen).values()].find((e) => /^occ\/[^/]+\/head$/.test(e.facetKey) && payloadOf<{ head_id: string }>(e)?.head_id === ph('mfc', a))!;
      const gone = mfcCopy.facetKey.split('/')[1]!;
      const del = (facetKey: string) => ({ ...edit(u, facetKey, {}, c1), op: SyncOp.DELETE, payload: '' });
      const occ = randomUUID();
      ok(
        await u.push({
          clientId: randomUUID(),
          events: [del(`occ/${gone}/head`), del(`occ/${gone}/status`), edit(u, `occ/${occ}/head`, { head_id: headFor(a) }, c1), edit(u, `occ/${occ}/status`, { status: 'owned' }, c1)],
        }),
      );
      const { cursor: c2 } = await drain(u);

      spineDown = down;
      const calls = spineCalls;
      let answers;
      try {
        answers = ok(
          await u.push({
            clientId: randomUUID(),
            events: [edit(u, `res/mfc/${onPh.headId}`, { item: 'figure', rev: onPh.rev, choice: 'take' }, c2), edit(u, `res/mfc/${onReal.headId}`, { item: 'figure', rev: onReal.rev, choice: 'keep' }, c2)],
          }),
        );
      } finally {
        spineDown = false;
      }
      const asked = spineCalls - calls;
      const all = fold((await drain(u)).events);
      return { asked, seen: { outcomes: answers.results.map((r) => PushOutcome[r.outcome]), a: shown(all, [headFor(a), ph('mfc', a)]), real: shown(all, [headFor(real)]) } };
    };
    const up = await run(false);
    const down = await run(true);
    expect(up.seen.outcomes).toEqual(['APPLIED', 'APPLIED']);
    // TAKE counts the member's copy under R toward MFC's Count 1, so it makes no new copy: one owned,
    // the spine up or down (were R left out of the group, TAKE would add an MFC copy: two).
    expect(up.seen.a).toMatchObject({ owned: 1 });
    expect(down.seen).toEqual(up.seen);
    // One lookup for the Push's answers at most, up or down (CHAL1 S1: the spine is asked fresh when up).
    expect(up.asked).toBeLessThanOrEqual(1);
    expect(down.asked).toBeLessThanOrEqual(1);
  }, 240_000);
});

describe('CHAL1 S1: the spine up, an answer uses its fresh head, not only the known one', () => {
  it('a -> R1 recorded, the spine then merges R1 into R2 and the member\'s copy is under R2: TAKE adds no duplicate copy', async () => {
    const u = await SyncCaller.enrol(h);
    const a = fresh();
    const hit = fresh();
    known.set(hit, headFor(hit));
    ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { score: '7/10' }), row(hit)]), exportDate: '2026-12-01' }));
    const { cursor } = await drain(u);
    ok(await u.push({ clientId: randomUUID(), events: [edit(u, `uf/${ph('mfc', a)}/score`, { score: 9 }, cursor)] }));
    await sleep(1_100);
    const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { score: '8/10' }), row(hit)]), exportDate: '2026-12-02' }));
    const onPh = second.review.flatMap((g) => g.items).find((i) => i.headId === ph('mfc', a))!;
    // a -> R1 recorded by GetProducts; then the spine merges R1 into R2, and the member's copy is under R2.
    known.set(a, headFor(a));
    ok(await u.getProducts({ refs: [{ ref: { case: 'headId', value: ph('mfc', a) } }] }));
    const R2 = headFor(`${a}-merged`);
    known.set(a, R2);
    const { cursor: c1, events: seen } = await drain(u);
    const mfcCopy = [...fold(seen).values()].find((e) => /^occ\/[^/]+\/head$/.test(e.facetKey) && payloadOf<{ head_id: string }>(e)?.head_id === ph('mfc', a))!;
    const gone = mfcCopy.facetKey.split('/')[1]!;
    const del = (facetKey: string) => ({ ...edit(u, facetKey, {}, c1), op: SyncOp.DELETE, payload: '' });
    const occ = randomUUID();
    ok(
      await u.push({
        clientId: randomUUID(),
        events: [del(`occ/${gone}/head`), del(`occ/${gone}/status`), edit(u, `occ/${occ}/head`, { head_id: R2 }, c1), edit(u, `occ/${occ}/status`, { status: 'owned' }, c1)],
      }),
    );
    const { cursor: c2 } = await drain(u);
    const calls = spineCalls;
    const res = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${onPh.headId}`, { item: 'figure', rev: onPh.rev, choice: 'take' }, c2)] }));
    expect(spineCalls - calls).toBe(1);
    expect(res.results.map((r) => PushOutcome[r.outcome])).toEqual(['APPLIED']);
    const all = fold((await drain(u)).events);
    expect(shown(all, [R2, headFor(a), ph('mfc', a)])).toMatchObject({ owned: 1 });
  }, 240_000);
});

describe('U2-TWIN-800 (U3-5): a field TAKE after the learn is MFC\'s last statement for the whole figure', () => {
  it('an app wishability under ph(a), the learn, MFC changes it (item), TAKE, then MFC changes it and the Count again: as the twin, no second item', async () => {
    const run = async (twin: boolean) => {
      const u = await SyncCaller.enrol(h);
      const a = fresh();
      if (twin) known.set(a, headFor(a));
      const { cursor } = await drain(u);
      ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { count: '2', wishability: '5' })]), exportDate: '2026-12-01' }));
      // A LATE edit (its basis is before the import, seed 800's `field(late)`), where the app shows the
      // figure: ph(a) before the learn (the twin: R). It revises import 1: an item on the figure, and its
      // row base is held by the item, so the next import names a under R (no ph base left).
      ok(await u.push({ clientId: randomUUID(), events: [edit(u, `uf/${twin ? headFor(a) : ph('mfc', a)}/wishability`, { wishability: 3 }, cursor)] }));
      known.set(a, headFor(a));
      // INV-K: the device gets card R for ph(a) only through GetProducts, which records a -> R.
      ok(await u.getProducts({ refs: [{ ref: { case: 'headId', value: ph('mfc', a) } }] }));
      await sleep(1_100);
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { count: '2', wishability: '2' })]), exportDate: '2026-12-02' }));
      const item = second.review.flatMap((g) => g.items)[0];
      await sleep(1_100);
      const { cursor: c2 } = await drain(u);
      const ans = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${item?.headId ?? 'none'}`, { item: 'figure', rev: item?.rev ?? 'none', choice: 'take' }, c2)] }));
      await sleep(1_100);
      const third = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { count: '1', wishability: '0' })]), exportDate: '2026-12-03' }));
      const all = fold((await drain(u)).events);
      const heads = [headFor(a), ph('mfc', a)];
      let wish: SyncEvent | undefined;
      for (const hd of heads) {
        const e = all.get(`uf/${hd}/wishability`);
        if (e !== undefined && (wish === undefined || compareVersion(e.version, wish.version) > 0)) wish = e;
      }
      return {
        raised: second.conflictsRaised,
        answer: ans.results.map((r) => PushOutcome[r.outcome]),
        third: { ...ic(third), review: third.review.length },
        fig: { ...shown(all, heads), wishability: payloadOf<{ wishability: number }>(wish)?.wishability ?? null },
      };
    };
    const T = await run(true);
    const P = await run(false);
    expect(T).toMatchObject({ raised: 1, answer: ['APPLIED'], third: { conflictsRaised: 0, keptNewer: 0, review: 0 }, fig: { owned: 1, wishability: null } });
    expect.soft(P.raised).toEqual(T.raised);
    expect.soft(P.answer).toEqual(T.answer);
    expect.soft(P.third, 'the import after the TAKE').toEqual(T.third);
    expect.soft(P.fig, 'the figure at the end').toEqual(T.fig);
  }, 240_000);

  for (const choice of ['take', 'keep', 'per_copy'] as const) {
    it(`${choice}: the answer writes field bases under the heads that held the field only; R, in the group since the learn, gets none (CHAL1 S5 N1)`, async () => {
      const u = await SyncCaller.enrol(h);
      const a = fresh();
      ok(await u.importMfcExport({ csvText: mfcCsv([row(a)]), exportDate: '2026-12-01' }));
      const { cursor } = await drain(u);
      ok(await u.push({ clientId: randomUUID(), events: [edit(u, `occ/${importOccId(KEY, u.userId, a, 1)}/status`, { status: 'ordered' }, cursor)] }));
      await sleep(1_100);
      const second = ok(await u.importMfcExport({ csvText: mfcCsv([row(a, { count: '2' })]), exportDate: '2026-12-02' }));
      const item = second.review.flatMap((g) => g.items)[0];
      expect(item?.headId).toBe(ph('mfc', a));
      // The spine learns a -> R: the answer's group is ph(a) and R, and R holds no field base.
      known.set(a, headFor(a));
      await sleep(1_100);
      const { cursor: c2 } = await drain(u);
      const body = choice === 'per_copy' ? { item: 'figure', rev: item?.rev ?? 'none', choice, copies: [] } : { item: 'figure', rev: item?.rev ?? 'none', choice };
      const ans = ok(await u.push({ clientId: randomUUID(), events: [edit(u, `res/mfc/${item?.headId ?? 'none'}`, body, c2)] }));
      expect(ans.results.map((r) => PushOutcome[r.outcome])).toEqual(['APPLIED']);
      const bases = (
        await db.admin.query<{ head: string; field: string }>('SELECT head_id::text AS head, field FROM import_field_base WHERE user_id = $1 ORDER BY 1, 2', [u.userId])
      ).rows;
      expect(bases).toEqual(['note', 'score', 'wishability'].map((field) => ({ head: ph('mfc', a), field })));
    }, 240_000);
  }
});
