// IMPORT-FILL U3-2: applyEvents, the import's set-based write path (src/sync/store.ts), against the
// per-event applyEvent it replaces for the import. Real migrated Postgres. Each case writes the same
// events through the old loop for one user and through applyEvents for another, and compares the two
// users' feed_event (key, version, op, payload, opens_txn, in relative seq order) and facet_state.
import { randomUUID } from 'node:crypto';
import { accountPrefKey, canonicalVersion } from '@figurecollecting/fc-api-contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FeedTransaction, applyEvent, applyEvents, lockUser, transaction, type Facet } from '../../src/sync/store.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';

let db: SyncDatabase;

beforeAll(async () => {
  db = await startSyncDatabase();
}, 240_000);

afterAll(async () => {
  await db?.close();
});

const DEVICE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const T0 = Date.parse('2026-12-01T00:00:00Z');
const v = (ms: number, counter = 0): string => canonicalVersion({ instant: new Date(T0 + ms), counter, deviceId: DEVICE });
const ev = (facetKey: string, ms: number, payload = `{"n":${ms}}`): Facet => ({ facetKey, version: v(ms), op: 'upsert', payload });
const del = (facetKey: string, ms: number): Facet => ({ facetKey, version: v(ms), op: 'delete', payload: '' });

async function user(): Promise<string> {
  const id = randomUUID();
  await db.admin.query('INSERT INTO app_user (id) VALUES ($1)', [id]);
  return id;
}

/** One server transaction of `events` for `userId`, through the old loop or through applyEvents. */
async function write(userId: string, events: readonly Facet[], how: 'loop' | 'batch', chunk?: number): Promise<number> {
  return transaction(db.app, async (tx) => {
    await lockUser(tx, userId);
    const feed = new FeedTransaction();
    if (how === 'batch') return applyEvents(tx, userId, events, feed, chunk);
    let n = 0;
    for (const e of events) if ((await applyEvent(tx, userId, e, feed)).applied) n += 1;
    return n;
  });
}

interface Dump {
  feed: { facet_key: string; version: string; op: string; payload: string; opens_txn: boolean }[];
  state: { facet_key: string; version: string; op: string; payload: string; at: number }[];
}

/** The user's feed in seq order, and facet_state with each row's seq as its index in that feed. */
async function dump(userId: string): Promise<Dump> {
  const feed = (
    await db.admin.query<{ seq: string; facet_key: string; version: string; op: string; payload: string; opens_txn: boolean }>(
      'SELECT seq, facet_key, version, op, payload, opens_txn FROM feed_event WHERE user_id = $1 ORDER BY seq',
      [userId],
    )
  ).rows;
  const at = new Map(feed.map((r, i) => [r.seq, i]));
  const state = (
    await db.admin.query<{ facet_key: string; version: string; op: string; payload: string; seq: string }>(
      'SELECT facet_key, version, op, payload, seq FROM facet_state WHERE user_id = $1 ORDER BY facet_key',
      [userId],
    )
  ).rows.map((r) => ({ facet_key: r.facet_key, version: r.version, op: r.op, payload: r.payload, at: at.get(r.seq) ?? -1 }));
  return { feed: feed.map(({ seq: _seq, ...rest }) => rest), state };
}

/** The same transactions through both paths: equal dumps and equal applied counts. */
async function differential(transactions: readonly (readonly Facet[])[], chunk?: number): Promise<{ loop: Dump; applied: number[] }> {
  const [a, b] = [await user(), await user()];
  const applied: number[] = [];
  for (const t of transactions) {
    const n = await write(a, t, 'loop');
    expect(await write(b, t, 'batch', chunk), 'applied count').toBe(n);
    applied.push(n);
  }
  const loop = await dump(a);
  expect(await dump(b)).toEqual(loop);
  return { loop, applied };
}

describe('applyEvents: the same feed and state as the per-event loop', () => {
  it('a first write of distinct keys: one event each, in the given order, opens_txn on the first only', async () => {
    const events = Array.from({ length: 30 }, (_, i) => ev(`uf/k${String(29 - i).padStart(2, '0')}/note`, i));
    const { loop, applied } = await differential([events]);
    expect(applied).toEqual([30]);
    expect(loop.feed.map((r) => r.facet_key)).toEqual(events.map((e) => e.facetKey));
    expect(loop.feed.map((r) => r.opens_txn)).toEqual([true, ...Array<boolean>(29).fill(false)]);
  });

  it('last writer wins against the stored version: older and equal are not written, newer is', async () => {
    const stored = [ev('uf/a/note', 100), ev('uf/b/note', 100), ev('uf/c/note', 100), del('uf/d/note', 100)];
    const next = [ev('uf/a/note', 99), ev('uf/b/note', 100, '{"same":"version"}'), ev('uf/c/note', 101), ev('uf/d/note', 101), ev('uf/e/note', 1)];
    const { loop, applied } = await differential([stored, next]);
    expect(applied).toEqual([4, 3]);
    expect(loop.state.find((s) => s.facet_key === 'uf/b/note')?.payload).toBe('{"n":100}');
    expect(loop.state.find((s) => s.facet_key === 'uf/d/note')).toMatchObject({ op: 'upsert', payload: '{"n":101}' });
    // The second transaction opens at its first APPLIED event, uf/c/note.
    expect(loop.feed.slice(4).map((r) => [r.facet_key, r.opens_txn])).toEqual([
      ['uf/c/note', true],
      ['uf/d/note', false],
      ['uf/e/note', false],
    ]);
  });

  it('a key repeated in one batch is resolved in order: a newer repeat writes again, an older or equal one does not', async () => {
    const events = [ev('uf/x/note', 10), ev('uf/y/note', 10), ev('uf/x/note', 20), ev('uf/x/note', 15), ev('uf/y/note', 10, '{"dup":1}'), ev('uf/x/note', 30)];
    const { loop, applied } = await differential([events]);
    expect(applied).toEqual([4]);
    expect(loop.feed.map((r) => `${r.facet_key}@${r.payload}`)).toEqual(['uf/x/note@{"n":10}', 'uf/y/note@{"n":10}', 'uf/x/note@{"n":20}', 'uf/x/note@{"n":30}']);
    expect(loop.state.find((s) => s.facet_key === 'uf/x/note')).toMatchObject({ payload: '{"n":30}', at: 3 });
  });

  it('nothing newer: no event, and the transaction opens at its next writer (the marker)', async () => {
    const [a, b] = [await user(), await user()];
    for (const [u, how] of [[a, 'loop'], [b, 'batch']] as const) {
      await write(u, [ev('uf/a/note', 5)], how);
      await transaction(db.app, async (tx) => {
        await lockUser(tx, u);
        const feed = new FeedTransaction();
        expect(how === 'batch' ? await applyEvents(tx, u, [ev('uf/a/note', 5), ev('uf/a/note', 1)], feed) : (await applyEvent(tx, u, ev('uf/a/note', 5), feed)).applied ? 1 : 0).toBe(0);
        await applyEvent(tx, u, ev('imp/mfc/import', 9), feed);
      });
    }
    const loop = await dump(a);
    expect(loop.feed.map((r) => r.opens_txn)).toEqual([true, true]);
    expect(await dump(b)).toEqual(loop);
    expect(await applyEvents(db.app, a, [], new FeedTransaction())).toBe(0);
  });

  it('across chunks: seqs follow the given order, opens_txn once, a key repeated across a chunk edge ends at its last write', async () => {
    const events = [
      ...Array.from({ length: 11 }, (_, i) => ev(`occ/${String(i).padStart(4, '0')}/status`, i)),
      ev('occ/0002/status', 50),
      ev('occ/0009/status', 3),
      ev('occ/0003/status', 60),
    ];
    const { loop, applied } = await differential([events], 4);
    expect(applied).toEqual([13]);
    expect(loop.feed.filter((r) => r.opens_txn)).toHaveLength(1);
    expect(loop.state.find((s) => s.facet_key === 'occ/0002/status')).toMatchObject({ payload: '{"n":50}', at: 11 });
  });

  it('seqs are this order even while other users take numbers from the same sequence', async () => {
    const u = await user();
    const other = await user();
    const events = Array.from({ length: 400 }, (_, i) => ev(`uf/${String(399 - i).padStart(3, '0')}/note`, i));
    await Promise.all([
      write(u, events, 'batch', 50),
      ...Array.from({ length: 4 }, (_, k) => write(other, Array.from({ length: 50 }, (_, i) => ev(`uf/o${k}-${i}/note`, i)), 'batch', 7)),
    ]);
    const mine = await dump(u);
    expect(mine.feed.map((r) => r.facet_key)).toEqual(events.map((e) => e.facetKey));
  });

  it('P9: hands the numbers out sorted, whatever order the sequence query returns them in', async () => {
    // Postgres does not promise the row order of nextval over generate_series; a reply in reverse
    // order must still give the given order ascending seqs.
    const u = await user();
    const events = Array.from({ length: 30 }, (_, i) => ev(`uf/${String(i).padStart(2, '0')}/note`, i));
    await transaction(db.app, async (tx) => {
      await lockUser(tx, u);
      const reversing = {
        query: async (text: string, values?: unknown[]) => {
          const res = await tx.query(text, values);
          return text.includes("nextval('feed_event_seq')") ? { ...res, rows: [...res.rows].reverse() } : res;
        },
      } as unknown as typeof tx;
      return applyEvents(reversing, u, events, new FeedTransaction(), 8);
    });
    expect((await dump(u)).feed.map((r) => r.facet_key)).toEqual(events.map((e) => e.facetKey));
  });

  it('refuses an account preference: its replaced value must be erased, which only applyEvent does', async () => {
    const u = await user();
    await expect(write(u, [ev('uf/a/note', 1), ev(accountPrefKey('theme'), 2)], 'batch')).rejects.toThrow(/account preference/);
    expect((await dump(u)).feed).toEqual([]);
  });
});
