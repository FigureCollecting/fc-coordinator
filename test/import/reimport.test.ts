// WK-14b: a re-import of a changed export, the answers to its items, and the full discrepancy
// report, through the real Fastify app (OIDC + DPoP edge, Connect) on a real migrated Postgres,
// against a fake SpineRead on h2c. Never prod.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import {
  ImportAnswer,
  ImportReviewKind,
  PushOutcome,
  SyncOp,
  canonicalVersion,
  type ImportMfcExportResponse,
  type SyncEvent,
} from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importOccId } from '../../src/import/occ.js';
import { readDiscrepancyReport } from '../../src/import/report.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { DISPLAY, ok, startSyncApp, SyncCaller, type Rpc, type SyncApp } from '../helpers/syncClient.js';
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
const ajv = new Ajv2020({ strict: false, allErrors: true });
const schema = (name: string) =>
  ajv.compile(JSON.parse(readFileSync(require.resolve(`@figurecollecting/fc-api-contract/schemas/${name}.schema.json`), 'utf8')) as object);
const changeSchema = schema('imp-change');
const figureSchema = schema('imp-figure');

const DATE_A = '2026-09-09';
const DATE_B = '2026-09-20';
const DATE_C = '2026-09-25';

let db: SyncDatabase;
let spine: FakeSpineRead;
let h: SyncApp;
const unknown = new Set<string>();
/** An id the spine now resolves to another head than headFor(id): a merge or a move. */
const remapped = new Map<string, string>();
let spineDown = false;

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      if (spineDown) throw new ConnectError('down', Code.Unavailable);
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      const known = ids.filter((i) => !unknown.has(i));
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: known.map((id) => ({ productId: remapped.get(id) ?? headFor(id), requestedAs: [{ sourceItem: { site: 'mfc', nativeId: id } }] })),
          unresolved: ids.filter((i) => unknown.has(i)).map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })),
          coverage: {},
        }),
        nextPageToken: '',
      });
    },
  });
  h = await startSyncApp(db.app, undefined, undefined, undefined, {
    import: { db: db.app, spineRead: new SpineReadClient(spine.baseUrl), occIdKey: KEY },
  });
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

const nextId = (() => {
  let n = 5_000_000;
  return () => String((n += 1));
})();

const row = (id: string, status: FixtureRow['status'], extra: Partial<FixtureRow> = {}): FixtureRow => ({
  id,
  status,
  count: '1',
  score: '',
  wishability: '0',
  note: '',
  ...extra,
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

const imported = (caller: SyncCaller, rows: FixtureRow[], exportDate = DATE_A) => caller.importMfcExport({ csvText: mfcCsv(rows), exportDate }).then(ok);

/** Each event as [key with the copy's id named, op], so a test reads which copy it touched. */
const shape = (events: readonly SyncEvent[], names: Record<string, string>) =>
  events.map((e) => [Object.entries(names).reduce((k, [id, name]) => k.replace(id, name), e.facetKey), e.op === SyncOp.DELETE ? 'DELETE' : 'UPSERT'] as const);

let counter = 0;
const later = (c: SyncCaller) => canonicalVersion({ instant: new Date(Date.now() + 1000), counter: (counter += 1), deviceId: c.deviceId });
const edit = (c: SyncCaller, facetKey: string, body: object | null, basis: string) => ({
  facetKey,
  version: later(c),
  op: body === null ? SyncOp.DELETE : SyncOp.UPSERT,
  payload: body === null ? '' : JSON.stringify({ ...body, ...DISPLAY }),
  basis,
});
const answer = (c: SyncCaller, head: string, body: object, basis: string) => edit(c, `res/mfc/${head}`, body, basis);
const pushed = async (c: SyncCaller, events: ReturnType<typeof edit>[]) => ok(await c.push({ clientId: randomUUID(), events }));

const failed = <T>(rpc: Rpc<T>): { code: string; message: string } => {
  if (rpc.ok) throw new Error('expected the call to fail');
  return { code: rpc.code, message: rpc.message };
};

async function feedCount(userId: string): Promise<number> {
  const { rows } = await db.admin.query<{ n: string }>('SELECT count(*) AS n FROM feed_event WHERE user_id = $1', [userId]);
  return Number(rows[0]!.n);
}

const payloadOf = (events: readonly SyncEvent[], key: string) => JSON.parse(events.filter((e) => e.facetKey === key).at(-1)!.payload) as Record<string, unknown>;

describe('acceptance (b) to (e): a re-import of a changed export', () => {
  it('(b) one row removed and one moved Owned to Wished: one status DELETE and one status UPSERT, each listed with its undo; (c) the same export again writes only its marker', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y, z] = [nextId(), nextId(), nextId()];
    const [cx, cy] = [importOccId(KEY, a.userId, x, 1), importOccId(KEY, a.userId, y, 1)];
    ok(await a.importMfcExport({ csvText: mfcCsv([row(x, 'Owned'), row(y, 'Owned'), row(z, 'Wished', { wishability: '3' })]), exportDate: DATE_A }));
    const { cursor } = await drain(a);

    const b = await imported(a, [row(x, 'Wished'), row(z, 'Wished', { wishability: '3' })], DATE_B);
    const { events, cursor: after } = await drain(a, cursor);
    const names = { [cx]: 'X', [cy]: 'Y', [headFor(x)]: 'HX', [headFor(y)]: 'HY' };
    const user = events.filter((e) => !e.facetKey.startsWith('imp/'));
    expect(shape(user, names)).toEqual([
      ['occ/X/status', 'UPSERT'],
      ['occ/Y/status', 'DELETE'],
    ]);
    expect(payloadOf(events, `occ/${cx}/status`)).toEqual({ status: 'wished', edited_at: `${DATE_B}T00:00:00Z`, tz: 'UTC' });
    // What the contract adds beside them: a change entry per figure it wrote to (R3), the marker last.
    expect(shape(events.filter((e) => e.facetKey.startsWith('imp/')), names)).toEqual([
      ['imp/mfc/change/HX', 'UPSERT'],
      ['imp/mfc/change/HY', 'UPSERT'],
      ['imp/mfc/import', 'UPSERT'],
    ]);
    expect(b).toMatchObject({
      resolved: 2,
      added: 0,
      moved: 1,
      unchanged: 1,
      removed: 1,
      keptNewer: 0,
      occurrencesAdded: 0,
      occurrencesStatusChanged: 1,
      occurrencesRemoved: 1,
      conflictsRaised: 0,
      conflictsPending: 0,
      facetsWritten: 5,
      importNumber: 2,
      review: [],
    });
    const [changeX, changeY] = [headFor(x), headFor(y)].sort().map((head) => b.applied.find((i) => i.headId === head)!);
    for (const item of b.applied) {
      expect(item.answers).toEqual([ImportAnswer.UNDO, ImportAnswer.DISMISS]);
      const payload = JSON.parse(item.payload) as object;
      expect(changeSchema(payload)).toBe(true);
      expect(payload).toMatchObject({ rev: item.rev, kind: 'applied', import: 2 });
      expect(payloadOf(events, item.facetKey)).toEqual(payload);
    }
    expect(b.applied.map((i) => i.headId)).toEqual([headFor(x), headFor(y)].sort());
    const entry = (item: typeof changeX) => JSON.parse(item!.payload) as { writes: object; undo: object };
    const byHead = new Map([[headFor(x), cx], [headFor(y), cy]]);
    expect(entry(b.applied.find((i) => byHead.get(i.headId) === cx))).toMatchObject({
      writes: { copies: [{ occ: cx, status: 'wished' }], fields: [] },
      undo: { copies: [{ occ: cx, status: 'owned' }], fields: [] },
    });
    expect(entry(b.applied.find((i) => byHead.get(i.headId) === cy))).toMatchObject({
      writes: { copies: [{ occ: cy, status: 'removed' }], fields: [] },
      undo: { copies: [{ occ: cy, status: 'owned' }], fields: [] },
    });
    void changeY;

    // (c) The same export again: its marker and nothing else.
    const before = await feedCount(a.userId);
    const again = await imported(a, [row(x, 'Wished'), row(z, 'Wished', { wishability: '3' })], DATE_B);
    expect(again).toMatchObject({ facetsWritten: 1, moved: 0, removed: 0, unchanged: 2, applied: [], review: [] });
    expect(await feedCount(a.userId)).toBe(before + 1);
    expect(shape((await drain(a, after)).events, names)).toEqual([['imp/mfc/import', 'UPSERT']]);
  });

  it('(d) keeps device edits made after the export date that the export does not contradict, and writes beside them what MFC alone changed', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y] = [nextId(), nextId()];
    const cy = importOccId(KEY, a.userId, y, 1);
    await imported(a, [row(x, 'Owned', { score: '7/10', note: 'first' }), row(y, 'Owned')]);
    const { cursor } = await drain(a);
    // Made after the import was pulled, and stamped after either export's date.
    const edits = await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, cursor), edit(a, `occ/${cy}/status`, { status: 'former' }, cursor)]);
    expect(edits.results.map((r) => r.outcome)).toEqual([PushOutcome.APPLIED, PushOutcome.APPLIED]);
    const { cursor: edited } = await drain(a, cursor);

    // MFC changed only x's note; the app's score and sale stand, and nothing conflicts.
    const b = await imported(a, [row(x, 'Owned', { score: '7/10', note: 'second' }), row(y, 'Owned')], DATE_B);
    expect(b).toMatchObject({ conflictsRaised: 0, conflictsPending: 0, moved: 0, unchanged: 2, facetsWritten: 3 });
    const { events } = await drain(a, edited);
    expect(shape(events, { [headFor(x)]: 'HX' })).toEqual([
      ['uf/HX/note', 'UPSERT'],
      ['imp/mfc/change/HX', 'UPSERT'],
      ['imp/mfc/import', 'UPSERT'],
    ]);
    const state = new Map((await drain(a)).events.map((e) => [e.facetKey, e]));
    expect(JSON.parse(state.get(`uf/${headFor(x)}/score`)!.payload)).toMatchObject({ score: 9 });
    expect(JSON.parse(state.get(`occ/${cy}/status`)!.payload)).toMatchObject({ status: 'former' });
    expect(JSON.parse(state.get(`uf/${headFor(x)}/note`)!.payload)).toMatchObject({ note: 'second' });
  });

  it('(e) lists the unresolved rows with their count and writes nothing for them: a row the spine no longer resolves keeps its copies', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y, w] = [nextId(), nextId(), nextId()];
    await imported(a, [row(x, 'Owned'), row(y, 'Owned', { count: '2' })]);
    unknown.add(y);
    unknown.add(w);
    try {
      const b = await imported(a, [row(x, 'Owned'), row(y, 'Owned'), row(w, 'Wished'), row(`00${x}`, 'Owned'), row(x, 'Owned', { count: 'two' })], DATE_B);
      // w, new and unknown, is imported under its placeholder head (IMPORT-FILL unit 2A), so it is not listed.
      expect(b.unresolved.map((u) => [u.mfcId, u.line, u.reason])).toEqual([
        [y, 3, 'no_product'],
        [`00${x}`, 5, 'duplicate_id'],
        [x, 6, 'duplicate_id'],
      ]);
      // y's base stands for it: its two copies stay, though its Count is now 1; x is unchanged.
      expect(b).toMatchObject({ resolved: 1, unchanged: 1, added: 1, occurrencesAdded: 1, removed: 0, occurrencesRemoved: 0 });
    } finally {
      unknown.delete(y);
      unknown.delete(w);
    }
  });
});

describe('a conflict on a figure an earlier import settled', () => {
  it('raises one item when MFC and the app changed the Count differently, writes nothing of the figure, and keeps its rev on the same export', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const [c1, c2] = [importOccId(KEY, a.userId, x, 1), importOccId(KEY, a.userId, x, 2)];
    await imported(a, [row(x, 'Owned', { count: '2' })]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `occ/${c2}/status`, { status: 'former' }, cursor)]);
    const before = await feedCount(a.userId);

    const b = await imported(a, [row(x, 'Owned', { count: '3' })], DATE_B);
    expect(b).toMatchObject({ resolved: 1, added: 0, keptNewer: 1, moved: 0, unchanged: 0, conflictsRaised: 1, conflictsPending: 1, facetsWritten: 2, applied: [] });
    expect(await feedCount(a.userId)).toBe(before + 2);
    const item = b.review[0]!.items[0]!;
    expect(b.review[0]!.kind).toBe(ImportReviewKind.CONFLICT);
    const payload = JSON.parse(item.payload) as Record<string, unknown>;
    expect(figureSchema(payload)).toBe(true);
    expect(payload).toMatchObject({
      kind: 'conflict',
      import: 2,
      counts: { owned: { base: 2, app: 1, mfc: 3 }, ordered: { base: 0, app: 0, mfc: 0 }, wished: { base: 0, app: 0, mfc: 0 } },
      mfc_rows: [{ mfc_id: x, kind: 'owned', count: 3 }],
    });
    expect(payload['copies']).toEqual([c1, c2].sort().map((occ) => ({ occ, status: occ === c2 ? 'former' : 'owned', tracked: true })));

    const again = await imported(a, [row(x, 'Owned', { count: '3' })], DATE_B);
    expect(again).toMatchObject({ facetsWritten: 1, conflictsRaised: 0, conflictsPending: 1, keptNewer: 1 });
    expect(again.review[0]!.items[0]!.rev).toBe(item.rev);
  });
});

describe('answers to an item, synced through Push (import.proto ITEMS AND ANSWERS)', () => {
  /** x settled with a score and a note; the app then scores it 9; MFC scores it 8 and changes the note. */
  async function scoreConflict() {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    await imported(a, [row(x, 'Owned', { score: '7/10', note: 'first' })]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, cursor)]);
    const b = await imported(a, [row(x, 'Owned', { score: '8/10', note: 'second' })], DATE_B);
    expect(b).toMatchObject({ conflictsRaised: 1, keptNewer: 1, facetsWritten: 2 });
    const item = b.review[0]!.items[0]!;
    const { cursor: seen } = await drain(a);
    return { a, x, item, seen };
  }

  it('keep: in one transaction the item ends, what MFC alone changed is written and the disputed part stays; the same export raises nothing again', async () => {
    const { a, x, item, seen } = await scoreConflict();
    expect((await a.status().then(ok)).pendingReview).toBe(1n);
    const res = await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'keep' }, seen)]);
    expect(res.results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const { events } = await drain(a, seen);
    expect(shape(events, { [headFor(x)]: 'HX' })).toEqual([
      ['res/mfc/HX', 'UPSERT'],
      ['uf/HX/note', 'UPSERT'],
      ['imp/mfc/figure/HX', 'DELETE'],
    ]);
    // One transaction: only its last event carries the commit cursor.
    expect(events.map((e) => e.commitCursor !== '')).toEqual([false, false, true]);
    expect(payloadOf(events, `uf/${headFor(x)}/note`)).toMatchObject({ note: 'second', tz: DISPLAY.tz });
    expect((await a.status().then(ok)).pendingReview).toBe(0n);

    const again = await imported(a, [row(x, 'Owned', { score: '8/10', note: 'second' })], DATE_B);
    expect(again).toMatchObject({ facetsWritten: 1, conflictsRaised: 0, conflictsPending: 0, review: [], applied: [] });
    const state = new Map((await drain(a)).events.map((e) => [e.facetKey, e]));
    expect(JSON.parse(state.get(`uf/${headFor(x)}/score`)!.payload)).toMatchObject({ score: 9 });
  });

  it("take: MFC's side made true on the copies MFC tracks: the sold copy is owned again, MFC's new copy made, and the disputed field takes MFC's value", async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const [c1, c2, c3] = [importOccId(KEY, a.userId, x, 1), importOccId(KEY, a.userId, x, 2), importOccId(KEY, a.userId, x, 3)];
    await imported(a, [row(x, 'Owned', { count: '2', score: '7/10' })]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `occ/${c2}/status`, { status: 'former' }, cursor), edit(a, `uf/${headFor(x)}/score`, { score: 9 }, cursor)]);
    const b = await imported(a, [row(x, 'Owned', { count: '3', score: '8/10' })], DATE_B);
    const item = b.review[0]!.items[0]!;
    const { cursor: seen } = await drain(a);
    expect((JSON.parse(item.payload) as { preview: { take: unknown } }).preview.take).toEqual({
      copies: [
        { occ: c2, status: 'owned' },
        { occ: c3, status: 'owned', head_id: headFor(x), origin: { site: 'mfc', native_id: x, ordinal: 3 } },
      ].sort((p, q) => Number(p.occ > q.occ) - Number(p.occ < q.occ)),
      fields: [{ head_id: headFor(x), field: 'score', score: 8 }],
    });

    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const state = new Map((await drain(a)).events.map((e) => [e.facetKey, e]));
    const status = (occ: string) => (JSON.parse(state.get(`occ/${occ}/status`)!.payload) as { status: string }).status;
    expect([c1, c2, c3].map(status)).toEqual(['owned', 'owned', 'owned']);
    expect(JSON.parse(state.get(`occ/${c3}/origin`)!.payload)).toEqual({ site: 'mfc', native_id: x, ordinal: 3 });
    expect(JSON.parse(state.get(`uf/${headFor(x)}/score`)!.payload)).toMatchObject({ score: 8 });
    expect(state.get(`imp/mfc/figure/${headFor(x)}`)!.op).toBe(SyncOp.DELETE);
    // The bases realigned to MFC's side: the same export finds nothing to do.
    expect(await imported(a, [row(x, 'Owned', { count: '3', score: '8/10' })], DATE_B)).toMatchObject({ facetsWritten: 1, conflictsPending: 0 });
    expect(c1).not.toBe(c3);
  });

  it('per_copy: what MFC alone changed, then exactly the listed statuses and the side named for each disputed field', async () => {
    const { a, x, item, seen } = await scoreConflict();
    const c1 = importOccId(KEY, a.userId, x, 1);
    const res = await pushed(a, [
      answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'per_copy', copies: [{ occ: c1, status: 'wished' }], fields: { score: 'mfc' } }, seen),
    ]);
    expect(res.results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const { events } = await drain(a, seen);
    expect(shape(events, { [headFor(x)]: 'HX', [c1]: 'C1' })).toEqual([
      ['res/mfc/HX', 'UPSERT'],
      ['occ/C1/status', 'UPSERT'],
      ['uf/HX/score', 'UPSERT'],
      ['uf/HX/note', 'UPSERT'],
      ['imp/mfc/figure/HX', 'DELETE'],
    ]);
    expect(payloadOf(events, `occ/${c1}/status`)).toMatchObject({ status: 'wished' });
    expect(payloadOf(events, `uf/${headFor(x)}/score`)).toMatchObject({ score: 8 });
  });

  it('answers STALE, writing nothing, an answer naming another rev, an item that is not pending, or a choice the item does not allow', async () => {
    const { a, x, item, seen } = await scoreConflict();
    const other = nextId();
    const before = await feedCount(a.userId);
    const res = await pushed(a, [
      answer(a, headFor(x), { item: 'figure', rev: `${item.rev}x`, choice: 'keep' }, seen),
      answer(a, headFor(x), { item: 'change', rev: item.rev, choice: 'undo' }, seen),
      answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'dismiss' }, seen),
      answer(a, headFor(x), { item: 'held', rev: item.rev, choice: 'keep' }, seen),
      answer(a, headFor(other), { item: 'figure', rev: item.rev, choice: 'keep' }, seen),
    ]);
    expect(res.results.map((r) => r.outcome)).toEqual(Array(5).fill(PushOutcome.STALE));
    expect(await feedCount(a.userId)).toBe(before);
    // The item stands, and the first answer that names it is accepted.
    const accepted = await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'keep' }, seen)]);
    expect(accepted.results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const second = await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)]);
    expect(second.results[0]!.outcome).toBe(PushOutcome.STALE);
    expect(second.results[0]!.current).toMatchObject({ facetKey: `res/mfc/${headFor(x)}` });
  });

  it('undo of an applied removal puts the copy back as a knowing keep: no item and no align-MFC entry on the same export, and the full discrepancy report lists the kept copy until MFC counts it again', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y] = [nextId(), nextId()];
    const cy = importOccId(KEY, a.userId, y, 1);
    await imported(a, [row(x, 'Owned'), row(y, 'Owned')]);
    const b = await imported(a, [row(x, 'Owned')], DATE_B);
    const change = b.applied.find((i) => i.headId === headFor(y))!;
    const { cursor: seen } = await drain(a);
    expect(await readDiscrepancyReport(db.app, a.userId)).toEqual([]);

    const res = await pushed(a, [answer(a, headFor(y), { item: 'change', rev: change.rev, choice: 'undo' }, seen)]);
    expect(res.results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const { events, cursor: undone } = await drain(a, seen);
    expect(shape(events, { [headFor(y)]: 'HY', [cy]: 'CY' })).toEqual([
      ['res/mfc/HY', 'UPSERT'],
      ['occ/CY/status', 'UPSERT'],
      ['imp/mfc/change/HY', 'DELETE'],
    ]);
    expect(payloadOf(events, `occ/${cy}/status`)).toMatchObject({ status: 'owned' });
    const kept = await db.admin.query('SELECT occ_id, head_id, kind FROM import_kept_copy WHERE user_id = $1', [a.userId]);
    expect(kept.rows).toEqual([{ occ_id: cy, head_id: headFor(y), kind: 'owned' }]);
    expect(await readDiscrepancyReport(db.app, a.userId)).toEqual([{ head: headFor(y), kind: 'owned', app: 1, mfc: 0, copies: [cy], kept: [cy] }]);

    // The same export: nothing raised about the kept copy, no align-MFC entry, only the marker.
    const again = await imported(a, [row(x, 'Owned')], DATE_B);
    expect(again).toMatchObject({ facetsWritten: 1, review: [], applied: [], conflictsPending: 0 });
    expect(shape((await drain(a, undone)).events, {})).toEqual([['imp/mfc/import', 'UPSERT']]);

    // MFC lists the row again: it counts the copy, the record goes, and the report has nothing.
    const counted = await imported(a, [row(x, 'Owned'), row(y, 'Owned')], DATE_B);
    expect(counted).toMatchObject({ facetsWritten: 1, conflictsPending: 0 });
    expect((await db.admin.query('SELECT 1 FROM import_kept_copy WHERE user_id = $1', [a.userId])).rows).toEqual([]);
    expect(await readDiscrepancyReport(db.app, a.userId)).toEqual([]);
  });

  it('undo is STALE once the app has changed what the import wrote; dismiss ends the entry and leaves the change', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y] = [nextId(), nextId()];
    const [cx, cy] = [importOccId(KEY, a.userId, x, 1), importOccId(KEY, a.userId, y, 1)];
    await imported(a, [row(x, 'Ordered'), row(y, 'Ordered')]);
    const b = await imported(a, [row(x, 'Owned'), row(y, 'Owned')], DATE_B);
    const [chX, chY] = [headFor(x), headFor(y)].map((head) => b.applied.find((i) => i.headId === head)!);
    const { cursor: seen } = await drain(a);
    await pushed(a, [edit(a, `occ/${cx}/status`, { status: 'former' }, seen)]);
    const { cursor: sold } = await drain(a, seen);

    const res = await pushed(a, [
      answer(a, headFor(x), { item: 'change', rev: chX!.rev, choice: 'undo' }, sold),
      answer(a, headFor(y), { item: 'change', rev: `${chY!.rev}x`, choice: 'dismiss' }, sold),
      answer(a, headFor(y), { item: 'change', rev: chY!.rev, choice: 'dismiss' }, sold),
    ]);
    expect(res.results.map((r) => r.outcome)).toEqual([PushOutcome.STALE, PushOutcome.STALE, PushOutcome.APPLIED]);
    const { events } = await drain(a, sold);
    expect(shape(events, { [headFor(y)]: 'HY' })).toEqual([
      ['res/mfc/HY', 'UPSERT'],
      ['imp/mfc/change/HY', 'DELETE'],
    ]);
    const state = new Map((await drain(a)).events.map((e) => [e.facetKey, e]));
    expect(JSON.parse(state.get(`occ/${cy}/status`)!.payload)).toMatchObject({ status: 'owned' });
    expect(state.get(`imp/mfc/change/${headFor(x)}`)!.op).toBe(SyncOp.UPSERT);
  });
});

describe('answers: the edges', () => {
  const earlier = (c: SyncCaller) => canonicalVersion({ instant: new Date(Date.now() - 60_000), counter: (counter += 1), deviceId: c.deviceId });

  it('per_copy ignores a copy of another figure, a status the copy already holds and a field the rev did not dispute, and writes no field already at MFC\'s value', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, other] = [nextId(), nextId()];
    const [c1, c2] = [importOccId(KEY, a.userId, x, 1), importOccId(KEY, a.userId, x, 2)];
    const elsewhere = importOccId(KEY, a.userId, other, 1);
    await imported(a, [row(x, 'Owned', { count: '2', score: '7/10', note: 'first', wishability: '2' }), row(other, 'Owned')]);
    const { cursor } = await drain(a);
    // The app scores it, rates it, and removes copy 2 (MFC's Count stays: no change to the counts).
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, cursor), edit(a, `uf/${headFor(x)}/wishability`, { wishability: 4 }, cursor), edit(a, `occ/${c2}/status`, null, cursor)]);
    const b = await imported(a, [row(x, 'Owned', { count: '2', score: '8/10', note: 'second', wishability: '3' }), row(other, 'Owned')], DATE_B);
    const item = b.review[0]!.items[0]!;
    expect(JSON.parse(item.payload)).toMatchObject({ fields: { score: { status: 'conflict' }, note: { status: 'apply' }, wishability: { status: 'conflict' } } });
    const { cursor: known } = await drain(a);
    // A knowing edit since brings the wishability to MFC's: taking MFC's side of it writes nothing.
    await pushed(a, [edit(a, `uf/${headFor(x)}/wishability`, { wishability: 3 }, known)]);
    const { cursor: seen } = await drain(a, known);
    const res = await pushed(a, [
      answer(
        a,
        headFor(x),
        {
          item: 'figure',
          rev: item.rev,
          choice: 'per_copy',
          copies: [
            { occ: c1, status: 'removed' },
            { occ: c2, status: 'removed' },
            { occ: elsewhere, status: 'wished' },
          ],
          fields: { score: 'app', note: 'mfc', wishability: 'mfc' },
        },
        seen,
      ),
    ]);
    expect(res.results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const { events } = await drain(a, seen);
    expect(shape(events, { [headFor(x)]: 'HX', [c1]: 'C1' })).toEqual([
      ['res/mfc/HX', 'UPSERT'],
      ['occ/C1/status', 'DELETE'],
      ['uf/HX/note', 'UPSERT'],
      ['imp/mfc/figure/HX', 'DELETE'],
    ]);
  });

  it('per_copy writes nothing for a copy now on another figure, nor for a figure value the rev did not dispute', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, w] = [nextId(), nextId()];
    const c1 = importOccId(KEY, a.userId, x, 1);
    await imported(a, [row(x, 'Owned', { score: '7/10', note: 'first' })]);
    const { cursor } = await drain(a);
    // The app scores it, rewrites its note, and moves its copy to another figure.
    await pushed(a, [
      edit(a, `uf/${headFor(x)}/score`, { score: 9 }, cursor),
      edit(a, `uf/${headFor(x)}/note`, { note: 'mine' }, cursor),
      edit(a, `occ/${c1}/head`, { head_id: headFor(w) }, cursor),
    ]);
    const b = await imported(a, [row(x, 'Owned', { score: '8/10', note: 'first' })], DATE_B);
    const item = b.review[0]!.items[0]!;
    expect(JSON.parse(item.payload)).toMatchObject({ fields: { score: { status: 'conflict' }, note: { status: 'nochange' } } });
    const { cursor: seen } = await drain(a);
    const res = await pushed(a, [
      answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'per_copy', copies: [{ occ: c1, status: 'wished' }], fields: { note: 'mfc' } }, seen),
    ]);
    expect(res.results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(shape((await drain(a, seen)).events, { [headFor(x)]: 'HX' })).toEqual([
      ['res/mfc/HX', 'UPSERT'],
      ['imp/mfc/figure/HX', 'DELETE'],
    ]);
  });

  it('answers STALE where the import is not configured on this replica, writing nothing', async () => {
    const { a, x, item, seen } = await (async () => {
      const a = await SyncCaller.enrol(h);
      const x = nextId();
      await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, '')]);
      const b = await imported(a, [row(x, 'Owned', { score: '7/10' })]);
      return { a, x, item: b.review[0]!.items[0]!, seen: (await drain(a)).cursor };
    })();
    const bare = await startSyncApp(db.app, h.issuer, undefined, undefined, { import: { db: db.app, spineRead: null, occIdKey: null } });
    try {
      const there = await SyncCaller.sibling(bare, a);
      const before = await feedCount(a.userId);
      const res = await pushed(there, [answer(there, headFor(x), { item: 'figure', rev: item.rev, choice: 'keep' }, seen)]);
      expect(res.results[0]!.outcome).toBe(PushOutcome.STALE);
      expect(await feedCount(a.userId)).toBe(before);
    } finally {
      await bare.close();
    }
  });

  it('answers STALE, with the answer that stands, an answer whose version is below the one already stored', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y] = [nextId(), nextId()];
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, '')]);
    const first = await imported(a, [row(x, 'Owned', { score: '7/10' }), row(y, 'Ordered')]);
    const second = await imported(a, [row(x, 'Owned', { score: '7/10' }), row(y, 'Owned')], DATE_B);
    const { cursor } = await drain(a);
    // Accepted answers store res at a version: a keep on x's item, a dismiss of y's change entry.
    const keptX = answer(a, headFor(x), { item: 'figure', rev: first.review[0]!.items[0]!.rev, choice: 'keep' }, cursor);
    const dismissedY = answer(a, headFor(y), { item: 'change', rev: second.applied[0]!.rev, choice: 'dismiss' }, cursor);
    expect((await pushed(a, [keptX, dismissedY])).results.map((r) => r.outcome)).toEqual([PushOutcome.APPLIED, PushOutcome.APPLIED]);
    // MFC changes both again: a new item on x, a new change entry on y.
    const third = await imported(a, [row(x, 'Owned', { score: '6/10' }), row(y, 'Wished')], DATE_B);
    const { cursor: seen } = await drain(a);
    const old = (head: string, body: object) => ({ ...answer(a, head, body, seen), version: earlier(a) });
    const res = await pushed(a, [
      old(headFor(x), { item: 'figure', rev: third.review[0]!.items[0]!.rev, choice: 'take' }),
      old(headFor(y), { item: 'change', rev: third.applied[0]!.rev, choice: 'dismiss' }),
    ]);
    expect(res.results.map((r) => r.outcome)).toEqual([PushOutcome.STALE, PushOutcome.STALE]);
    expect(res.results.map((r) => r.current?.version)).toEqual([keptX.version, dismissedY.version]);
  });

  it('undo puts back a filing, a status and a value the import wrote, removes a value it added and the status of a copy it created', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y, z] = [nextId(), nextId(), nextId()];
    const cx = importOccId(KEY, a.userId, x, 1);
    const cz = importOccId(KEY, a.userId, z, 2);
    const shelf = `ordered/${randomUUID()}`;
    await imported(a, [row(x, 'Ordered', { note: 'n1' }), row(y, 'Wished'), row(z, 'Owned', { note: 'zn' })]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `occ/${cx}/collection`, { collection: shelf }, cursor)]);
    // z: MFC raised its Count (a copy created) and blanked its note (a tombstone).
    const b = await imported(a, [row(x, 'Owned', { note: 'n2' }), row(y, 'Wished', { wishability: '3' }), row(z, 'Owned', { count: '2' })], DATE_B);
    const { cursor: seen } = await drain(a);
    const entry = (head: string) => b.applied.find((i) => i.headId === head)!;
    expect(JSON.parse(entry(headFor(x)).payload)).toMatchObject({
      writes: { copies: [{ occ: cx, status: 'owned', collection: 'owned/default' }], fields: [{ head_id: headFor(x), field: 'note', note: 'n2' }] },
      undo: { copies: [{ occ: cx, status: 'ordered', collection: shelf }], fields: [{ head_id: headFor(x), field: 'note', note: 'n1' }] },
    });
    const res = await pushed(a, [
      answer(a, headFor(x), { item: 'change', rev: entry(headFor(x)).rev, choice: 'undo' }, seen),
      answer(a, headFor(y), { item: 'change', rev: entry(headFor(y)).rev, choice: 'undo' }, seen),
      answer(a, headFor(z), { item: 'change', rev: entry(headFor(z)).rev, choice: 'undo' }, seen),
    ]);
    expect(res.results.map((r) => r.outcome)).toEqual([PushOutcome.APPLIED, PushOutcome.APPLIED, PushOutcome.APPLIED]);
    const { events } = await drain(a, seen);
    expect(shape(events, { [headFor(x)]: 'HX', [headFor(y)]: 'HY', [headFor(z)]: 'HZ', [cx]: 'CX', [cz]: 'CZ' })).toEqual([
      ['res/mfc/HX', 'UPSERT'],
      ['occ/CX/collection', 'UPSERT'],
      ['occ/CX/status', 'UPSERT'],
      ['uf/HX/note', 'UPSERT'],
      ['imp/mfc/change/HX', 'DELETE'],
      ['res/mfc/HY', 'UPSERT'],
      ['uf/HY/wishability', 'DELETE'],
      ['imp/mfc/change/HY', 'DELETE'],
      // A copy the import created keeps its origin and head: only its status goes.
      ['res/mfc/HZ', 'UPSERT'],
      ['occ/CZ/status', 'DELETE'],
      ['uf/HZ/note', 'UPSERT'],
      ['imp/mfc/change/HZ', 'DELETE'],
    ]);
    expect(payloadOf(events, `uf/${headFor(z)}/note`)).toMatchObject({ note: 'zn' });
    expect(payloadOf(events, `occ/${cx}/collection`)).toMatchObject({ collection: shelf });
    // An undo that restores no removed copy keeps none.
    expect((await db.admin.query('SELECT 1 FROM import_kept_copy WHERE user_id = $1', [a.userId])).rows).toEqual([]);
  });

  it('undo is STALE once the app changed a value, a filing or a figure the import wrote', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y, z, w] = [nextId(), nextId(), nextId(), nextId()];
    const [cy, cz] = [importOccId(KEY, a.userId, y, 1), importOccId(KEY, a.userId, z, 2)];
    await imported(a, [row(x, 'Owned', { note: 'n1' }), row(y, 'Ordered'), row(z, 'Owned')]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `occ/${cy}/collection`, { collection: `ordered/${randomUUID()}` }, cursor)]);
    // MFC: x's note, y arrived, z's Count raised (a copy created, its head written with it).
    const b = await imported(a, [row(x, 'Owned', { note: 'n2' }), row(y, 'Owned'), row(z, 'Owned', { count: '2' })], DATE_B);
    const { cursor: seen } = await drain(a);
    await pushed(a, [
      edit(a, `uf/${headFor(x)}/note`, { note: 'mine' }, seen),
      edit(a, `occ/${cy}/collection`, { collection: `owned/${randomUUID()}` }, seen),
      edit(a, `occ/${cz}/head`, { head_id: headFor(w) }, seen),
    ]);
    const { cursor: after } = await drain(a, seen);
    const undo = (id: string) => answer(a, headFor(id), { item: 'change', rev: b.applied.find((i) => i.headId === headFor(id))!.rev, choice: 'undo' }, after);
    const res = await pushed(a, [undo(x), undo(y), undo(z)]);
    expect(res.results.map((r) => r.outcome)).toEqual([PushOutcome.STALE, PushOutcome.STALE, PushOutcome.STALE]);
  });

  it('keep on a conflict over the counts keeps the copies MFC removed; a device edit that removes or moves a kept copy ends its keep', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, w] = [nextId(), nextId()];
    const copies = [1, 2, 3].map((n) => importOccId(KEY, a.userId, x, n));
    await imported(a, [row(x, 'Owned', { count: '3' })]);
    const { cursor } = await drain(a);
    const hand = randomUUID();
    await pushed(a, [edit(a, `occ/${hand}/head`, { head_id: headFor(x) }, cursor), edit(a, `occ/${hand}/status`, { status: 'owned' }, cursor)]);
    // MFC lowered 3 to 1 while the app added a copy: a conflict over the counts.
    const b = await imported(a, [row(x, 'Owned')], DATE_B);
    const item = b.review[0]!.items[0]!;
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'keep' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    // MATERIALIZE would remove the two highest copies with an origin; REALIGN bases the lowest copy.
    const removed = [...copies].sort().slice(1);
    const kept = async () => (await db.admin.query<{ occ_id: string }>('SELECT occ_id FROM import_kept_copy WHERE user_id = $1 ORDER BY occ_id', [a.userId])).rows.map((r) => r.occ_id);
    expect(await kept()).toEqual(removed);
    expect(await readDiscrepancyReport(db.app, a.userId)).toEqual([
      expect.objectContaining({ head: headFor(x), kind: 'owned', app: 4, mfc: 1, kept: removed }),
    ]);

    const { cursor: answered } = await drain(a, seen);
    // An edit LWW answers STALE changes nothing, so it ends no keep.
    const stale = { ...edit(a, `occ/${removed[0]}/status`, null, answered), version: canonicalVersion({ instant: new Date(Date.now() - 3_600_000), counter: 1, deviceId: a.deviceId }) };
    expect((await pushed(a, [stale])).results[0]!.outcome).toBe(PushOutcome.STALE);
    expect(await kept()).toEqual(removed);
    // One removed by hand ends its keep; the other re-stated at its kind keeps it.
    await pushed(a, [edit(a, `occ/${removed[0]}/status`, null, answered), edit(a, `occ/${removed[1]}/status`, { status: 'owned' }, answered)]);
    expect(await kept()).toEqual([removed[1]]);
    await pushed(a, [edit(a, `occ/${removed[1]}/head`, { head_id: headFor(w) }, answered)]);
    expect(await kept()).toEqual([]);
  });

  it('keep applies a removal the rev found MFC\'s alone, and keeps no copy it removed', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const copies = [importOccId(KEY, a.userId, x, 1), importOccId(KEY, a.userId, x, 2)];
    await imported(a, [row(x, 'Owned', { count: '2', score: '7/10' })]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, cursor)]);
    const b = await imported(a, [row(x, 'Owned', { count: '1', score: '8/10' })], DATE_B);
    const { cursor: seen } = await drain(a);
    await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: b.review[0]!.items[0]!.rev, choice: 'keep' }, seen)]);
    const highest = [...copies].sort()[1]!;
    expect(shape((await drain(a, seen)).events, { [headFor(x)]: 'HX', [highest]: 'HIGH' })).toEqual([
      ['res/mfc/HX', 'UPSERT'],
      ['occ/HIGH/status', 'DELETE'],
      ['imp/mfc/figure/HX', 'DELETE'],
    ]);
    expect((await db.admin.query('SELECT 1 FROM import_kept_copy WHERE user_id = $1', [a.userId])).rows).toEqual([]);
    // What keep removed is the import's: MFC raising the Count again restores that copy.
    const again = await imported(a, [row(x, 'Owned', { count: '2', score: '8/10' })], DATE_B);
    expect(again).toMatchObject({ occurrencesAdded: 1, conflictsPending: 0 });
    expect(JSON.parse(again.applied[0]!.payload)).toMatchObject({ writes: { copies: [{ occ: highest, status: 'owned' }] } });
  });

  it('an answer realigns the row bases to its conflict\'s export: a row that export dropped loses its base', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y] = [nextId(), nextId()];
    remapped.set(y, headFor(x));
    try {
      await imported(a, [row(x, 'Owned', { score: '7/10' }), row(y, 'Owned')]);
      const { cursor } = await drain(a);
      await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, cursor)]);
      const b = await imported(a, [row(x, 'Owned', { score: '8/10' })], DATE_B);
      const item = b.review[0]!.items[0]!;
      const { cursor: seen } = await drain(a);
      await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'per_copy', copies: [] }, seen)]);
      const bases = await db.admin.query<{ mfc_id: string }>('SELECT mfc_id FROM import_row_base WHERE user_id = $1 ORDER BY mfc_id', [a.userId]);
      expect(bases.rows.map((r) => r.mfc_id)).toEqual([x]);
      expect(await imported(a, [row(x, 'Owned', { score: '8/10' })], DATE_B)).toMatchObject({ facetsWritten: 1, conflictsPending: 0 });
    } finally {
      remapped.delete(y);
    }
  });

  it('an answer that moves a kept copy to another kind ends its keep', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const copies = [importOccId(KEY, a.userId, x, 1), importOccId(KEY, a.userId, x, 2)];
    await imported(a, [row(x, 'Owned', { count: '2', score: '7/10' })]);
    const b = await imported(a, [row(x, 'Owned', { score: '7/10' })], DATE_B);
    const { cursor } = await drain(a);
    await pushed(a, [answer(a, headFor(x), { item: 'change', rev: b.applied[0]!.rev, choice: 'undo' }, cursor)]);
    const keptCopy = [...copies].sort()[1]!;
    const kept = async () => (await db.admin.query<{ occ_id: string }>('SELECT occ_id FROM import_kept_copy WHERE user_id = $1', [a.userId])).rows.map((r) => r.occ_id);
    expect(await kept()).toEqual([keptCopy]);
    const { cursor: undone } = await drain(a, cursor);
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, undone)]);
    const c = await imported(a, [row(x, 'Owned', { score: '8/10' })], DATE_B);
    const { cursor: seen } = await drain(a);
    await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: c.review[0]!.items[0]!.rev, choice: 'per_copy', copies: [{ occ: keptCopy, status: 'wished' }] }, seen)]);
    expect(await kept()).toEqual([]);
  });

  it('a device re-stating a kept copy\'s head on the same figure keeps its keep; moving it to another figure ends it', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y, w] = [nextId(), nextId(), nextId()];
    const cy = importOccId(KEY, a.userId, y, 1);
    await imported(a, [row(x, 'Owned'), row(y, 'Owned')]);
    const b = await imported(a, [row(x, 'Owned')], DATE_B);
    const { cursor } = await drain(a);
    await pushed(a, [answer(a, headFor(y), { item: 'change', rev: b.applied[0]!.rev, choice: 'undo' }, cursor)]);
    const kept = async () => (await db.admin.query<{ occ_id: string }>('SELECT occ_id FROM import_kept_copy WHERE user_id = $1', [a.userId])).rows.map((r) => r.occ_id);
    expect(await kept()).toEqual([cy]);
    const { cursor: undone } = await drain(a, cursor);
    expect((await pushed(a, [edit(a, `occ/${cy}/head`, { head_id: headFor(y) }, undone)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await kept()).toEqual([cy]);
    await pushed(a, [edit(a, `occ/${cy}/head`, { head_id: headFor(w) }, undone)]);
    expect(await kept()).toEqual([]);
  });

  it('places a tombstone of an answer by LWW: it answers nothing', async () => {
    const a = await SyncCaller.enrol(h);
    const res = await pushed(a, [edit(a, `res/mfc/${headFor(nextId())}`, null, '')]);
    expect(res.results[0]!.outcome).toBe(PushOutcome.APPLIED);
  });
});

describe('the WK-14a leftovers', () => {
  it('an answered conflict does not block a FAVOR preference set after it: the same export imports, refusing nothing', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, '')]);
    const first = await imported(a, [row(x, 'Owned', { score: '7/10' })]);
    const item = first.review[0]!.items[0]!;
    const { cursor } = await drain(a);
    await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'keep' }, cursor)]);
    await pushed(a, [edit(a, 'pref/mfc/import', { import_policy: 'FAVOR_APP' }, cursor)]);
    const again = await imported(a, [row(x, 'Owned', { score: '7/10' })]);
    expect(again).toMatchObject({ conflictsRaised: 0, conflictsPending: 0, facetsWritten: 1 });
    // A conflict not answered still waits for WK-14c's settlement by preference.
    const y = nextId();
    await pushed(a, [edit(a, `uf/${headFor(y)}/score`, { score: 9 }, '')]);
    expect(failed(await a.importMfcExport({ csvText: mfcCsv([row(y, 'Owned', { score: '7/10' })]), exportDate: DATE_A })).code).toBe('failed_precondition');
  });

  it('StatusResponse.pending_review counts the pending figure items and the held edits', async () => {
    const a = await SyncCaller.enrol(h);
    const b = await SyncCaller.sibling(h, a);
    const [x, y, z] = [nextId(), nextId(), nextId()];
    expect((await a.status().then(ok)).pendingReview).toBe(0n);
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 9 }, '')]);
    await imported(a, [row(x, 'Owned', { score: '7/10' }), row(y, 'Owned'), row(z, 'Owned')]);
    expect((await a.status().then(ok)).pendingReview).toBe(1n);
    const { cursor: bSaw } = await drain(b);
    // b sells y's copy offline; MFC drops y; a, who saw the removal, adds a copy of y by hand.
    const sale = edit(b, `occ/${importOccId(KEY, a.userId, y, 1)}/status`, { status: 'former' }, bSaw);
    await imported(a, [row(x, 'Owned', { score: '7/10' }), row(z, 'Owned')], DATE_B);
    const { cursor: aSaw } = await drain(a);
    const hand = randomUUID();
    await pushed(a, [edit(a, `occ/${hand}/head`, { head_id: headFor(y) }, aSaw), edit(a, `occ/${hand}/status`, { status: 'owned' }, aSaw)]);
    // The late sale would withdraw the removal a acted on: held (HELD (i)).
    const late = await pushed(b, [sale]);
    expect(late.results[0]!.outcome).toBe(PushOutcome.HELD);
    expect((await b.status().then(ok)).pendingReview).toBe(2n);
  });
});

describe('what the import refuses', () => {
  it('refuses, writing nothing, an export whose row the spine now resolves to another figure (a merge or a move: not decided yet)', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    await imported(a, [row(x, 'Owned')]);
    const before = await feedCount(a.userId);
    remapped.set(x, headFor(nextId()));
    try {
      const err = failed(await a.importMfcExport({ csvText: mfcCsv([row(x, 'Owned')]), exportDate: DATE_B }));
      expect(err.code).toBe('failed_precondition');
    } finally {
      remapped.delete(x);
    }
    expect(await feedCount(a.userId)).toBe(before);
  });

  it('answers UNAVAILABLE, writing nothing, while the spine is down', async () => {
    const a = await SyncCaller.enrol(h);
    spineDown = true;
    try {
      expect(failed(await a.importMfcExport({ csvText: mfcCsv([row(nextId(), 'Owned')]), exportDate: DATE_A })).code).toBe('unavailable');
    } finally {
      spineDown = false;
    }
    expect(await feedCount(a.userId)).toBe(0);
  });
});

void ({} as ImportMfcExportResponse);

describe('WK-14d: the import binds an MFC row to the user\'s own copy of the figure, never a duplicate', () => {
  /** The live copies on `head`, as [occ, status], in occ-id order, read back through Delta. */
  async function copiesOn(c: SyncCaller, head: string): Promise<[string, string][]> {
    const state = new Map((await drain(c)).events.map((e) => [e.facetKey, e]));
    const occs = [...state.values()]
      .filter((e) => /^occ\/[^/]+\/head$/.test(e.facetKey) && e.op === SyncOp.UPSERT && (JSON.parse(e.payload) as { head_id: string }).head_id === head)
      .map((e) => e.facetKey.split('/')[1]!);
    return occs
      .map((occ) => [occ, state.get(`occ/${occ}/status`)] as const)
      .filter(([, s]) => s !== undefined && s.op === SyncOp.UPSERT)
      .map(([occ, s]) => [occ, (JSON.parse(s!.payload) as { status: string }).status] as [string, string])
      .sort(([p], [q]) => Number(p > q) - Number(p < q));
  }
  const scoreOf = async (c: SyncCaller, head: string) =>
    (JSON.parse((await drain(c)).events.filter((e) => e.facetKey === `uf/${head}/score`).at(-1)!.payload) as { score: number }).score;
  const handCopy = (c: SyncCaller, occ: string, head: string, basis: string, status = 'owned') => [
    edit(c, `occ/${occ}/head`, { head_id: head }, basis),
    edit(c, `occ/${occ}/status`, { status }, basis),
  ];
  /** A figure value as Delta reads it back, null when it has none. */
  const fieldOf = async (c: SyncCaller, head: string, f: string) => {
    const e = (await drain(c)).events.filter((x) => x.facetKey === `uf/${head}/${f}`).at(-1);
    return e === undefined || e.op === SyncOp.DELETE ? null : (JSON.parse(e.payload) as Record<string, unknown>)[f];
  };

  /** Ross's WK-16 run: a hand-added copy scored 4, then an import of the same figure at Count `count`, score 9. */
  async function handThenImport(count = 1) {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const hand = randomUUID();
    await pushed(a, [...handCopy(a, hand, headFor(x), ''), edit(a, `uf/${headFor(x)}/score`, { score: 4 }, '')]);
    const b = await imported(a, [row(x, 'Owned', { count: String(count), score: '9/10' })]);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const item = b.review[0]!.items[0]!;
    const { cursor: seen } = await drain(a);
    return { a, x, hand, item, seen, payload: JSON.parse(item.payload) as Record<string, unknown> };
  }

  it('hand copy, then the import: the item names that copy, take previews and writes no new copy, and sets the score on the figure', async () => {
    const { a, x, hand, item, seen, payload } = await handThenImport();
    expect(figureSchema(payload)).toBe(true);
    expect(payload).toMatchObject({ counts: { owned: { base: 0, app: 1, mfc: 1 } }, copies: [{ occ: hand, status: 'owned' }] });
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[hand, 'owned']]);
    const { events } = await drain(a, seen);
    expect(events.filter((e) => e.facetKey.startsWith('occ/'))).toEqual([]);
    // What the item previewed is what the answer wrote.
    expect(payload['preview']).toEqual({
      keep: { copies: [], fields: [] },
      take: { copies: [], fields: [{ head_id: headFor(x), field: 'score', score: 9 }] },
    });
    expect(await scoreOf(a, headFor(x))).toBe(9);
    // The answer bound the row to the hand copy: the same export again finds nothing to do.
    const { rows } = await db.admin.query<{ occ_id: string; kind: string }>('SELECT occ_id, kind FROM import_copy_base WHERE user_id = $1', [a.userId]);
    expect(rows).toEqual([{ occ_id: hand, kind: 'owned' }]);
    expect(await imported(a, [row(x, 'Owned', { score: '9/10' })])).toMatchObject({ facetsWritten: 1, occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x))).toEqual([[hand, 'owned']]);
  });

  it('hand copy, then the import: keep leaves the one copy and the app\'s score, and binds the row to it', async () => {
    const { a, x, hand, item, seen } = await handThenImport();
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'keep' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[hand, 'owned']]);
    expect(await scoreOf(a, headFor(x))).toBe(4);
    expect(await imported(a, [row(x, 'Owned', { score: '9/10' })])).toMatchObject({ facetsWritten: 1, occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x))).toEqual([[hand, 'owned']]);
  });

  it.each([
    ['Wished', 'wished', 'wishability', 2, '4', 4],
    ['Ordered', 'ordered', 'note', 'mine', 'mfc', 'mfc'],
  ] as const)('a hand copy, then the import of its figure as %s with a disputed figure value: take writes no copy and sets MFC\'s value', async (cell, status, field, mine, mfcCell, mfc) => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const hand = randomUUID();
    await pushed(a, [...handCopy(a, hand, headFor(x), '', status), edit(a, `uf/${headFor(x)}/${field}`, { [field]: mine }, '')]);
    const b = await imported(a, [row(x, cell, { [field]: mfcCell })]);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const item = b.review[0]!.items[0]!;
    expect((JSON.parse(item.payload) as { preview: { take: { copies: unknown[] } } }).preview.take.copies).toEqual([]);
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[hand, status]]);
    expect(await fieldOf(a, headFor(x), field)).toBe(mfc);
    expect(await imported(a, [row(x, cell, { [field]: mfcCell })])).toMatchObject({ occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x))).toEqual([[hand, status]]);
  });

  it.each([
    ['Ordered', 'ordered'],
    ['Wished', 'wished'],
  ] as const)('an import tracks a copy as %s, the user adds an owned one by hand, MFC then says Owned: take removes the tracked copy, never a second owned one', async (cell, was) => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const c1 = importOccId(KEY, a.userId, x, 1);
    await imported(a, [row(x, cell)]);
    const { cursor } = await drain(a);
    const hand = randomUUID();
    await pushed(a, handCopy(a, hand, headFor(x), cursor));
    const b = await imported(a, [row(x, 'Owned')], DATE_B);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const item = b.review[0]!.items[0]!;
    expect((JSON.parse(item.payload) as { preview: { take: unknown } }).preview.take).toEqual({ copies: [{ occ: c1, status: 'removed' }], fields: [] });
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x)), was).toEqual([[hand, 'owned']]);
    expect(await imported(a, [row(x, 'Owned')], DATE_B)).toMatchObject({ occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x)), was).toEqual([[hand, 'owned']]);
  });

  it('an import tracks a copy as Ordered, the user adds two owned by hand, MFC then says Owned Count 2: take removes the tracked copy, never a third owned one', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const c1 = importOccId(KEY, a.userId, x, 1);
    await imported(a, [row(x, 'Ordered')]);
    const { cursor } = await drain(a);
    const [h1, h2] = [randomUUID(), randomUUID()].sort() as [string, string];
    await pushed(a, [...handCopy(a, h1, headFor(x), cursor), ...handCopy(a, h2, headFor(x), cursor)]);
    const b = await imported(a, [row(x, 'Owned', { count: '2' })], DATE_B);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const item = b.review[0]!.items[0]!;
    expect((JSON.parse(item.payload) as { preview: { take: unknown } }).preview.take).toEqual({ copies: [{ occ: c1, status: 'removed' }], fields: [] });
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[h1, 'owned'], [h2, 'owned']]);
    expect(await imported(a, [row(x, 'Owned', { count: '2' })], DATE_B)).toMatchObject({ occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x))).toEqual([[h1, 'owned'], [h2, 'owned']]);
  });

  it('MFC lowers the Count from 3 to 1 beside a hand copy: take removes exactly the two tracked copies over it, the highest occ ids, and never the user\'s own', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const [lo, mid, hi] = [1, 2, 3].map((n) => importOccId(KEY, a.userId, x, n)).sort() as [string, string, string];
    await imported(a, [row(x, 'Owned', { count: '3' })]);
    const { cursor } = await drain(a);
    const hand = randomUUID();
    await pushed(a, handCopy(a, hand, headFor(x), cursor));
    const b = await imported(a, [row(x, 'Owned')], DATE_B);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const item = b.review[0]!.items[0]!;
    expect((JSON.parse(item.payload) as { preview: { take: unknown } }).preview.take).toEqual({ copies: [{ occ: mid, status: 'removed' }, { occ: hi, status: 'removed' }], fields: [] });
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const left = ([[hand, 'owned'], [lo, 'owned']] as [string, string][]).sort(([p], [q]) => Number(p > q) - Number(p < q));
    expect(await copiesOn(a, headFor(x))).toEqual(left);
    expect(await imported(a, [row(x, 'Owned')], DATE_B)).toMatchObject({ occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x))).toEqual(left);
  });

  it('Count 2 with one hand copy: take and keep each add exactly the one copy the row lacks', async () => {
    for (const choice of ['take', 'keep'] as const) {
      const { a, x, hand, item, seen, payload } = await handThenImport(2);
      const added = { occ: importOccId(KEY, a.userId, x, 1), status: 'owned', head_id: headFor(x), origin: { site: 'mfc', native_id: x, ordinal: 1 } };
      expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
      expect(await copiesOn(a, headFor(x))).toEqual([[hand, 'owned'], [added.occ, 'owned']].sort(([p], [q]) => Number(p! > q!) - Number(p! < q!)));
      expect((payload['preview'] as Record<string, { copies: unknown[] }>)[choice]!.copies).toEqual([added]);
      expect(await imported(a, [row(x, 'Owned', { count: '2', score: '9/10' })])).toMatchObject({ occurrencesAdded: 0, conflictsPending: 0 });
    }
  });

  it('Count 3 with one hand copy: take previews and adds the two copies the row lacks, at its first two ordinals, and the same export adds none', async () => {
    const { a, x, hand, item, seen, payload } = await handThenImport(3);
    const added = [1, 2]
      .map((n) => ({ occ: importOccId(KEY, a.userId, x, n), status: 'owned', head_id: headFor(x), origin: { site: 'mfc', native_id: x, ordinal: n } }))
      .sort((p, q) => Number(p.occ > q.occ) - Number(p.occ < q.occ));
    expect((payload['preview'] as { take: { copies: unknown[] } }).take.copies).toEqual(added);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    const three = ([[hand, 'owned'], ...added.map((c) => [c.occ, 'owned'])] as [string, string][]).sort(([p], [q]) => Number(p > q) - Number(p < q));
    expect(await copiesOn(a, headFor(x))).toEqual(three);
    expect(await imported(a, [row(x, 'Owned', { count: '3', score: '9/10' })])).toMatchObject({ occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x))).toEqual(three);
  });

  it('Count 2 with one hand copy and nothing disputed: the import binds the hand copy and adds one', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const hand = randomUUID();
    await pushed(a, handCopy(a, hand, headFor(x), ''));
    expect(await imported(a, [row(x, 'Owned', { count: '2' })])).toMatchObject({ conflictsRaised: 0, occurrencesAdded: 1 });
    expect((await copiesOn(a, headFor(x))).map(([occ]) => occ).sort()).toEqual([hand, importOccId(KEY, a.userId, x, 1)].sort());
  });

  it('two hand copies, then the import at Count 2 with a disputed score: the import adds none, and take previews and writes no copy and sets the score', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const [h1, h2] = [randomUUID(), randomUUID()].sort() as [string, string];
    await pushed(a, [...handCopy(a, h1, headFor(x), ''), ...handCopy(a, h2, headFor(x), ''), edit(a, `uf/${headFor(x)}/score`, { score: 4 }, '')]);
    const b = await imported(a, [row(x, 'Owned', { count: '2', score: '9/10' })]);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const item = b.review[0]!.items[0]!;
    expect((JSON.parse(item.payload) as { preview: { take: { copies: unknown[] } } }).preview.take.copies).toEqual([]);
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: item.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[h1, 'owned'], [h2, 'owned']]);
    expect(await scoreOf(a, headFor(x))).toBe(9);
    expect(await imported(a, [row(x, 'Owned', { count: '2', score: '9/10' })])).toMatchObject({ occurrencesAdded: 0, conflictsPending: 0 });
    expect(await copiesOn(a, headFor(x))).toEqual([[h1, 'owned'], [h2, 'owned']]);
  });

  it('the import first, then a hand copy: an answer to a later conflict adds no copy and leaves the user\'s own', async () => {
    const a = await SyncCaller.enrol(h);
    const x = nextId();
    const c1 = importOccId(KEY, a.userId, x, 1);
    await imported(a, [row(x, 'Owned', { score: '9/10' })]);
    const { cursor } = await drain(a);
    const hand = randomUUID();
    await pushed(a, [...handCopy(a, hand, headFor(x), cursor), edit(a, `uf/${headFor(x)}/score`, { score: 4 }, cursor)]);
    const b = await imported(a, [row(x, 'Owned', { score: '7/10' })], DATE_B);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: b.review[0]!.items[0]!.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect((await copiesOn(a, headFor(x))).map(([occ]) => occ).sort()).toEqual([c1, hand].sort());
    expect(await scoreOf(a, headFor(x))).toBe(7);
  });

  it('the import removes its copy, the user brings it back by hand, MFC then lists the row again with a disputed score: take binds that copy and adds none', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y] = [nextId(), nextId()];
    const c1 = importOccId(KEY, a.userId, x, 1);
    await imported(a, [row(x, 'Owned', { score: '7/10' }), row(y, 'Owned')]);
    // MFC lacks x and the app changed nothing: the import removes c1.
    await imported(a, [row(y, 'Owned')], DATE_B);
    expect(await copiesOn(a, headFor(x))).toEqual([]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `occ/${c1}/status`, { status: 'owned' }, cursor), edit(a, `uf/${headFor(x)}/score`, { score: 4 }, cursor)]);
    expect(await copiesOn(a, headFor(x))).toEqual([[c1, 'owned']]);
    const b = await imported(a, [row(x, 'Owned', { score: '9/10' }), row(y, 'Owned')], DATE_C);
    expect(b).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: b.review[0]!.items[0]!.rev, choice: 'take' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[c1, 'owned']]);
    expect(await scoreOf(a, headFor(x))).toBe(9);
  });

  it('the user undoes the import\'s removal, MFC then lists the row again with a disputed score: take binds the copy the undo put back and adds none', async () => {
    const a = await SyncCaller.enrol(h);
    const [x, y] = [nextId(), nextId()];
    const c1 = importOccId(KEY, a.userId, x, 1);
    await imported(a, [row(x, 'Owned', { score: '7/10' }), row(y, 'Owned')]);
    const b = await imported(a, [row(y, 'Owned')], DATE_B);
    const change = b.applied.find((i) => i.headId === headFor(x))!;
    const { cursor: seen } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'change', rev: change.rev, choice: 'undo' }, seen)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[c1, 'owned']]);
    const { cursor } = await drain(a);
    await pushed(a, [edit(a, `uf/${headFor(x)}/score`, { score: 4 }, cursor)]);
    const c = await imported(a, [row(x, 'Owned', { score: '9/10' }), row(y, 'Owned')], DATE_C);
    expect(c).toMatchObject({ conflictsRaised: 1, occurrencesAdded: 0 });
    const { cursor: seen2 } = await drain(a);
    expect((await pushed(a, [answer(a, headFor(x), { item: 'figure', rev: c.review[0]!.items[0]!.rev, choice: 'take' }, seen2)])).results[0]!.outcome).toBe(PushOutcome.APPLIED);
    expect(await copiesOn(a, headFor(x))).toEqual([[c1, 'owned']]);
    expect(await scoreOf(a, headFor(x))).toBe(9);
  });
});
