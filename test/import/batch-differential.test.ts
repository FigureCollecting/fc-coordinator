// IMPORT-FILL U3-2 B1, the differential: one scenario of imports, re-imports, member edits, answers,
// a late edit, placeholders the spine later learns (alias) and their labels, run twice on the same
// database and user, once through the per-event applyEvent loop the import used before U3-2 and once
// through applyEvents (in 7-event chunks, so chunk edges fall inside every transaction). Between the
// runs every sync and import table is emptied and feed_event_seq restarted, and the server clock is
// scripted, so the two runs must leave BYTE-EQUAL rows: feed_event (seq, key, version, op, payload,
// opens_txn), facet_state, every import table, held edits and receipts, and equal RPC responses.
// Real app, real migrated Postgres, fake SpineRead. Never prod.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { canonicalVersion, SyncOp, type SyncEvent } from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ph } from '../../src/import/placeholder.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { DISPLAY, ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';
import { headFor, mfcCsv, type FixtureRow } from './fixture.js';

/** Which write path the import takes, the scripted clock, and the batch's chunk size. */
const ctl = vi.hoisted(() => ({ mode: 'batch' as 'batch' | 'loop', base: 0, ticks: 0, chunk: 7, batchCalls: 0, loopCalls: 0 }));

vi.mock('../../src/sync/store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/sync/store.js')>();
  const { canonicalInstant, parseVersion } = await import('@figurecollecting/fc-api-contract');
  return {
    ...real,
    // A minute a call from a fixed start: both runs see the same instants.
    serverNow: async (db: Parameters<typeof real.serverNow>[0]) => {
      if (ctl.base === 0) return real.serverNow(db);
      ctl.ticks += 1;
      const iso = canonicalInstant(new Date(ctl.base + ctl.ticks * 60_000).toISOString());
      return { iso, micros: parseVersion(iso)!.micros };
    },
    applyEvents: async (...args: Parameters<typeof real.applyEvents>) => {
      const [tx, userId, events, feed] = args;
      if (ctl.mode === 'batch') {
        ctl.batchCalls += 1;
        return real.applyEvents(tx, userId, events, feed, ctl.chunk);
      }
      // The loop src/import/service.ts ran before U3-2, verbatim but for the count.
      ctl.loopCalls += 1;
      let n = 0;
      for (const e of events) if ((await real.applyEvent(tx, userId, e, feed)).applied) n += 1;
      return n;
    },
  };
});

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
/** Ids the fake spine does not know; `sameAs` answers one id with another id's head. */
const unknown = new Set<string>();
const sameAs = new Map<string, string>();

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      const byHead = new Map<string, string[]>();
      for (const id of ids.filter((i) => !unknown.has(i))) {
        const head = headFor(sameAs.get(id) ?? id);
        byHead.set(head, [...(byHead.get(head) ?? []), id]);
      }
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({
          products: [...byHead].map(([productId, as]) => ({ productId, requestedAs: as.map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })) })),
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

const TABLES = [
  'feed_event', 'facet_state', 'feed_cursor', 'mutation_receipt', 'held_edit', 'import_run', 'import_frame', 'import_row_base',
  'import_copy_base', 'import_field_base', 'import_figure_item', 'import_kept_copy', 'import_export_row', 'import_late_edit',
  'import_revision', 'mfc_demand', 'import_demand_quota',
] as const;

/** Every row of every sync and import table, as JSON, the server's own timestamps left out. */
async function dumpAll(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of TABLES) {
    const { rows } = await db.admin.query<{ j: string }>(
      `SELECT (to_jsonb(t) - 'created_at' - 'updated_at' - 'dispatched_at')::text AS j FROM ${t} t ORDER BY 1`,
    );
    out[t] = rows.map((r) => r.j);
  }
  const feed = await db.admin.query<{ j: string }>(
    'SELECT jsonb_build_array(seq, facet_key, version, op, payload, opens_txn)::text AS j FROM feed_event ORDER BY seq',
  );
  out.feed_in_seq_order = feed.rows.map((r) => r.j);
  return out;
}

async function reset(): Promise<void> {
  await db.admin.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

async function drain(c: SyncCaller, cursor = ''): Promise<{ events: SyncEvent[]; cursor: string }> {
  const events: SyncEvent[] = [];
  for (;;) {
    const page = ok(await c.delta({ cursor, limit: 1000 }));
    events.push(...page.events);
    cursor = page.nextCursor;
    if (!page.hasMore) return { events, cursor };
  }
}

const row = (id: string, status: FixtureRow['status'], extra: Partial<FixtureRow> = {}): FixtureRow => ({
  id,
  status,
  count: '1',
  score: '',
  wishability: '0',
  note: '',
  ...extra,
});

const ids = Array.from({ length: 40 }, (_, i) => String(7_100_000 + i * 13));
const PH = ids.slice(0, 8);
const LEARNED = PH.slice(0, 3);

/**
 * The scenario. Returns every RPC response, as JSON, in order. `at(s)` is an instant `s` seconds
 * after the scripted clock's latest tick: between two server calls a minute apart.
 */
async function scenario(a: SyncCaller, b: SyncCaller): Promise<unknown[]> {
  const out: unknown[] = [];
  let counter = 0;
  const at = (c: SyncCaller, s: number) =>
    canonicalVersion({ instant: new Date(ctl.base + ctl.ticks * 60_000 + s * 1000), counter: (counter += 1), deviceId: c.deviceId });
  const edit = (c: SyncCaller, facetKey: string, body: object | null, basis: string, s = 30) => ({
    facetKey,
    version: at(c, s),
    op: body === null ? SyncOp.DELETE : SyncOp.UPSERT,
    payload: body === null ? '' : JSON.stringify({ ...body, ...DISPLAY }),
    basis,
  });
  const push = async (c: SyncCaller, events: ReturnType<typeof edit>[], clientId: string) => {
    const res = ok(await c.push({ clientId, events }));
    out.push(res.results.map((r) => [r.outcome, r.reason]));
    return res;
  };
  const imp = async (rows: FixtureRow[], exportDate: string) => {
    const res = await a.importMfcExport({ csvText: mfcCsv(rows), exportDate });
    out.push(res.ok ? res.message : { code: res.code, message: res.message });
    return res.ok ? res.message : undefined;
  };

  unknown.clear();
  sameAs.clear();
  for (const id of PH) unknown.add(id);
  // Two MFC ids of one figure, listed on two rows.
  sameAs.set(ids[39]!, ids[38]!);
  // The member named one placeholder before any import: the import's label must not replace it (B3).
  let { cursor } = await drain(a);
  await push(a, [edit(a, `uf/${ph('mfc', PH[1]!)}/label`, { name: 'Mine' }, cursor, -30)], 'c-label');

  const first: FixtureRow[] = ids.map((id, i) =>
    row(id, i % 5 === 0 ? 'Wished' : i % 7 === 0 ? 'Ordered' : 'Owned', {
      count: i % 6 === 0 ? '2' : '1',
      score: i % 4 === 0 ? `${(i % 10) + 1}/10` : '',
      wishability: i % 5 === 0 ? String((i % 5) + 1) : '0',
      note: i % 9 === 0 ? `note ${i}` : '',
    }),
  );
  // The same MFC id on a second line.
  first.push(row(ids[2]!, 'Owned'));
  await imp(first, '2026-12-01');

  // Member edits on the other device after the import: a note, a score and a placeholder's label.
  ({ cursor } = await drain(b));
  await push(
    b,
    [
      edit(b, `uf/${headFor(ids[13]!)}/note`, { note: 'my note' }, cursor),
      edit(b, `uf/${headFor(ids[17]!)}/score`, { score: 9 }, cursor),
      edit(b, `uf/${headFor(ids[10]!)}/note`, { note: 'untouched by MFC' }, cursor),
      edit(b, `uf/${ph('mfc', PH[4]!)}/label`, null, cursor),
    ],
    'c-edits',
  );
  const lateBasis = cursor;

  // Re-import: statuses, counts, scores and notes change, rows go, rows arrive.
  const second = first
    .slice(0, 36)
    .map((r, i) =>
      i % 3 === 0 ? { ...r, status: r.status === 'Owned' ? ('Wished' as const) : ('Owned' as const) } : i % 4 === 1 ? { ...r, count: '3', score: '8/10', note: 'mfc note' } : r,
    );
  second.push(row('7200001', 'Owned', { count: '2' }), row('7200002', 'Wished', { wishability: '4' }));
  const re = await imp(second, '2026-12-05');

  // Answers to what it raised, keep and take alternately.
  ({ cursor } = await drain(a));
  const items = re?.review[0]?.items ?? [];
  await push(
    a,
    items.map((item, i) => edit(a, `res/mfc/${item.headId}`, { item: 'figure', rev: item.rev, choice: i % 2 === 0 ? 'keep' : 'take' }, cursor)),
    'c-answers',
  );

  // A late edit: made before the re-import (its basis), pushed after it.
  await push(b, [edit(b, `uf/${headFor(ids[25]!)}/note`, { note: 'late' }, lateBasis, -600), edit(b, `uf/${headFor(ids[29]!)}/score`, { score: 2 }, lateBasis, -600)], 'c-late');

  // The spine learns three placeholders; the next export lists two of them and drops one.
  for (const id of LEARNED) unknown.delete(id);
  await imp(second.filter((r) => r.id !== LEARNED[2]), '2026-12-08');

  // The same export again: only the marker moves.
  await imp(second.filter((r) => r.id !== LEARNED[2]), '2026-12-09');
  const final = await drain(b);
  out.push(final.events.length);
  return out;
}

describe('B1: applyEvents leaves the feed and state byte-equal to the per-event loop', () => {
  it('imports, re-imports, edits, answers, a late edit, labels and an alias: every table equal, every response equal', async () => {
    const a = await SyncCaller.enrol(h, randomUUID());
    const b = await SyncCaller.sibling(h, a);
    ctl.base = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;

    const run = async (mode: 'batch' | 'loop') => {
      await reset();
      ctl.mode = mode;
      ctl.ticks = 0;
      const responses = await scenario(a, b);
      return { responses, tables: await dumpAll() };
    };
    const loop = await run('loop');
    const batch = await run('batch');
    ctl.base = 0;

    // The scenario did what it is for, on the old path.
    const feed = loop.tables.feed_in_seq_order!.map((j) => JSON.parse(j) as [number, string, string, string, string, boolean]);
    if (process.env.DIFF_DIAG !== undefined) {
      writeFileSync(process.env.DIFF_DIAG, JSON.stringify({ counts: Object.fromEntries(Object.entries(loop.tables).map(([k, v]) => [k, v.length])), responses: loop.responses }, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x), 1));
    }
    expect(feed.length).toBeGreaterThan(250);
    expect(loop.tables.held_edit!.length + loop.tables.import_late_edit!.length + loop.tables.import_revision!.length).toBeGreaterThan(0);
    expect(feed.filter(([, key]) => key.endsWith('/label') && key.includes(ph('mfc', PH[0]!)))).toHaveLength(1);
    expect(feed.filter(([, key]) => key === `uf/${ph('mfc', PH[1]!)}/label`)).toHaveLength(1);
    expect(loop.responses.filter((r) => typeof r === 'object' && r !== null && 'importNumber' in r)).toHaveLength(4);
    expect(ctl.loopCalls).toBeGreaterThanOrEqual(4);
    expect(ctl.batchCalls).toBe(ctl.loopCalls);

    expect(batch.tables).toEqual(loop.tables);
    const text = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
    expect(text(batch.responses)).toBe(text(loop.responses));
  }, 240_000);
});
