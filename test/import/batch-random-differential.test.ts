// IMPORT-FILL U3-2 B1, the randomised differential (U3-2 challenger round 1, S3): applyEvents against
// the per-event applyEvent loop it replaces, beside the one broad scenario of batch-differential.test.ts.
// Two users get the same random stored state through the loop (newer, older and equal versions, two
// devices, about a fifth tombstones); then one random batch of 0 to 20 events over 11 keys (so keys
// repeat) goes through the loop for one and through applyEvents for the other, at a random chunk size,
// sometimes after an event that opened the feed transaction, and the marker is written last through
// applyEvent, as the import writes it. Hostile payload text: quotes, backslashes, braces, NULL, a lone
// surrogate, astral characters, 5,000 bytes, tab/CR/LF. The two users must leave byte-equal feed_event
// (key, version, op, payload and its UTF-8 bytes, opens_txn, in seq order), facet_state (its seq as a
// feed index) and the same applied count. Seeded, a bounded number of trials: seconds. Never prod.
import { randomUUID } from 'node:crypto';
import { canonicalVersion } from '@figurecollecting/fc-api-contract';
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

const SEEDS = [1, 2, 3];
const TRIALS = 40;

const DEVICES = ['a1b2c3d4e5f60718293a4b5c6d7e8f90', '0f1e2d3c4b5a69788796a5b4c3d2e1f0'];
const T0 = Date.parse('2026-12-01T00:00:00Z');
const PAYLOADS = [
  '{"n":1}',
  '{"t":"a\\"b"}',
  '\\',
  '"\\\\"',
  'NULL',
  'null',
  '{a,b}',
  '{"x":[1,2],"y":{"z":"}"}}',
  ' ',
  "'",
  'é ü 日本 😀',
  '\ud800',
  'x'.repeat(5000),
  '{"t":"\\u0000"}',
  '\t\n\r',
  '{"t":"\\"},{\\""}',
];
// occ/%/head and occ/%/origin payloads are parsed as jsonb by a generated column (0009).
const JSONS = ['{"head_id":"h1"}', '{"head_id":"h\\"2","t":"}{"}', '{"head_id":"日本😀"}', '{}', '{"t":"\\\\"}', '{"t":"NULL"}'];
const KEYS = ['occ/a/head', 'occ/a/count', 'fig/b/note', 'fig/c', 'lbl/x', 'k"q', 'k,c', 'k{b}', 'k\\s', 'NULL', 'k é'];

/** mulberry32: the same trials on every run of a seed. */
function generator(seed: number) {
  let s = seed >>> 0;
  const rnd = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const ver = (): string => canonicalVersion({ instant: new Date(T0 + Math.floor(rnd() * 6) * 1000), counter: Math.floor(rnd() * 3), deviceId: pick(DEVICES) });
  const facet = (key: string): Facet =>
    rnd() < 0.2
      ? { facetKey: key, version: ver(), op: 'delete', payload: '' }
      : { facetKey: key, version: ver(), op: 'upsert', payload: key.endsWith('/head') ? pick(JSONS) : pick(PAYLOADS) };
  return { rnd, pick, facet };
}

async function user(): Promise<string> {
  const id = randomUUID();
  await db.admin.query('INSERT INTO app_user (id) VALUES ($1)', [id]);
  return id;
}

/** feed_event in seq order and facet_state with its seq as an index into that feed: comparable across users. */
async function dump(userId: string) {
  const feed = (
    await db.admin.query<{ seq: string; facet_key: string; version: string; op: string; payload: string; opens_txn: boolean }>(
      "SELECT seq, facet_key, version, op, payload, opens_txn, convert_to(payload, 'UTF8') AS bytes FROM feed_event WHERE user_id = $1 ORDER BY seq",
      [userId],
    )
  ).rows;
  const at = new Map(feed.map((r, i) => [r.seq, i]));
  const state = (
    await db.admin.query<{ facet_key: string; version: string; op: string; payload: string; seq: string }>(
      "SELECT facet_key, version, op, payload, convert_to(payload, 'UTF8') AS bytes, seq FROM facet_state WHERE user_id = $1 ORDER BY facet_key COLLATE \"C\"",
      [userId],
    )
  ).rows.map(({ seq, ...r }) => ({ ...r, at: at.get(seq) ?? -1 }));
  return { feed: feed.map(({ seq: _seq, ...r }) => r), state };
}

async function run(userId: string, batch: Facet[], how: 'loop' | 'batch', chunk: number, openFirst: boolean, openKey: Facet): Promise<number> {
  return transaction(db.app, async (tx) => {
    await lockUser(tx, userId);
    const feed = new FeedTransaction();
    if (openFirst) await applyEvent(tx, userId, openKey, feed);
    let n = 0;
    if (how === 'batch') n = await applyEvents(tx, userId, batch, feed, chunk);
    else for (const e of batch) if ((await applyEvent(tx, userId, e, feed)).applied) n += 1;
    // The marker, last, through applyEvent as the import writes it.
    await applyEvent(tx, userId, { facetKey: 'imp/marker', version: canonicalVersion({ instant: new Date(T0 + 99_000_000 + n), counter: 0, deviceId: DEVICES[0]! }), op: 'upsert', payload: `{"n":${n}}` }, feed);
    return n;
  });
}

describe('applyEvents against the applyEvent loop, randomised', () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}, ${TRIALS} trials: byte-equal feed and state, the same applied count`, async () => {
      const { rnd, pick, facet } = generator(seed);
      const seen = { written: 0, repeats: 0, multiChunk: 0, allSkipped: 0 };
      for (let t = 0; t < TRIALS; t += 1) {
        const [a, b] = [await user(), await user()];
        // The same stored state for both users, through the loop (1 to 3 earlier transactions).
        const pres: Facet[][] = [];
        for (let k = Math.floor(rnd() * 3); k >= 0; k -= 1) pres.push(Array.from({ length: Math.floor(rnd() * 8) }, () => facet(pick(KEYS))));
        for (const p of pres) {
          for (const u of [a, b]) {
            await transaction(db.app, async (tx) => {
              await lockUser(tx, u);
              const feed = new FeedTransaction();
              for (const e of p) await applyEvent(tx, u, e, feed);
            });
          }
        }
        const len = pick([0, 1, 2, 3, 5, 8, 13, 20]);
        const batch = Array.from({ length: len }, () => facet(pick(KEYS)));
        const chunk = Math.max(1, pick([1, 2, len, len - 1, len + 1, 3, 5000]));
        const openFirst = rnd() < 0.3;
        const openKey = facet(pick(KEYS));
        const na = await run(a, batch, 'loop', chunk, openFirst, openKey);
        const nb = await run(b, batch, 'batch', chunk, openFirst, openKey);
        const ctx = JSON.stringify({ seed, t, len, chunk, openFirst });
        expect(nb, `applied ${ctx}`).toBe(na);
        expect(await dump(b), ctx).toEqual(await dump(a));
        seen.written += na;
        seen.repeats += len - new Set(batch.map((e) => e.facetKey)).size;
        if (na > chunk) seen.multiChunk += 1;
        if (len > 0 && na === 0) seen.allSkipped += 1;
      }
      // The seed reached the cases it is for: repeated keys, a batch over several chunks, a batch with nothing written.
      expect(seen.written).toBeGreaterThan(0);
      expect(seen.repeats).toBeGreaterThan(0);
      expect(seen.multiChunk).toBeGreaterThan(0);
      expect(seen.allSkipped).toBeGreaterThan(0);
    }, 120_000);
  }
});
