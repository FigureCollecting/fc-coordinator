// The account's preferences through the real app and database (fc-api-contract 0.9.0, sync.proto
// rule 6 PHOTO PICK and ACCOUNT PREFERENCES): photo/{head}/pick, pref/theme, pref/case, pref/recents.
// The server erases a replaced pref/* value in place (RETENTION, migrations/0010); a photo pick keeps
// its history like every other facet. The payload and key checks are src/sync/validate.test.ts's.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  ACCOUNT_PREFS,
  MAX_FUTURE_SKEW_MS,
  PushOutcome,
  SyncOp,
  accountPrefKey,
  canonicalVersion,
  normaliseDeviceId,
  parseVersion,
  photoPickKey,
  ufFacetKey,
} from '@figurecollecting/fc-api-contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DISPLAY, ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';
import { CapturedLog } from '../helpers/syncLog.js';
import { Replica } from '../helpers/syncReplica.js';

let db: SyncDatabase;
let h: SyncApp;
const log = new CapturedLog();

beforeAll(async () => {
  db = await startSyncDatabase();
  h = await startSyncApp(db.app, undefined, undefined, undefined, {}, log.sink);
}, 240_000);

afterAll(async () => {
  await h?.close();
  await db?.close();
});

const require = createRequire(import.meta.url);
const golden = <T>(name: string): T => JSON.parse(readFileSync(require.resolve(`@figurecollecting/fc-api-contract/golden/${name}`), 'utf8')) as T;

const RECENTS = accountPrefKey('recents');
const THEME = accountPrefKey('theme');
const recents = (...searches: string[]) => JSON.stringify({ searches, ...DISPLAY });
const theme = (t: string) => JSON.stringify({ theme: t, ...DISPLAY });
const pickOf = (hex: string) => JSON.stringify({ derivative_id: hex.repeat(64), ...DISPLAY });

const T0 = Date.now() - 3_600_000;
const mint = (c: SyncCaller, ms: number, counter = 0) => canonicalVersion({ instant: new Date(T0 + ms), counter, deviceId: c.deviceId });
const upsert = (facetKey: string, version: string, payload: string) => ({ facetKey, version, op: SyncOp.UPSERT, payload, basis: '' });
const remove = (facetKey: string, version: string) => ({ facetKey, version, op: SyncOp.DELETE, payload: '', basis: '' });
type Event = ReturnType<typeof upsert>;

const pushed = async (c: SyncCaller, ...events: Event[]) => ok(await c.push({ clientId: randomUUID(), events })).results;
const outcomes = async (c: SyncCaller, ...events: Event[]) => (await pushed(c, ...events)).map((r) => PushOutcome[r.outcome]);

/** The user's feed as stored, oldest first. */
async function feed(userId: string): Promise<{ facet_key: string; version: string; op: string; payload: string }[]> {
  const { rows } = await db.admin.query<{ facet_key: string; version: string; op: string; payload: string }>(
    'SELECT facet_key, version, op, payload FROM feed_event WHERE user_id = $1 ORDER BY seq',
    [userId],
  );
  return rows;
}

/** Every table of the app's schema holding `value` in any column, bytea included. */
async function holders(value: string): Promise<string[]> {
  const { rows: tables } = await db.admin.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
  );
  const hex = Buffer.from(value, 'utf8').toString('hex');
  const found: string[] = [];
  for (const { name } of tables) {
    // row_to_json writes a bytea as its hex.
    const { rows } = await db.admin.query<{ n: string }>(
      `SELECT count(*) AS n FROM "${name}" t WHERE strpos(row_to_json(t)::text, $1) > 0 OR strpos(row_to_json(t)::text, $2) > 0`,
      [value, hex],
    );
    if (Number(rows[0]!.n) > 0) found.push(name);
  }
  return found.sort();
}

/** What a new device holds after a replay from an empty cursor. */
async function newDevice(of: SyncCaller, limit = 0): Promise<Replica> {
  const replica = new Replica(await SyncCaller.sibling(h, of));
  await replica.pullAll(limit);
  expect(replica.staged).toEqual([]);
  return replica;
}

function permutations<T>(list: readonly T[]): T[][] {
  if (list.length <= 1) return [[...list]];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
}

describe('the golden last-writer-wins orders, pushed by real devices', () => {
  interface Golden {
    name: string;
    key: string;
    events: { op: 'UPSERT' | 'DELETE'; version: string; payload: string }[];
    expect: string;
  }
  const prefs = golden<{
    families: Record<string, { key: string; lastWriterWins: { name: string; events: { op: 'UPSERT' | 'DELETE'; version: string; body?: object }[]; expect: object | null }[] }>;
  }>('account-pref-vectors.json');
  const picks = golden<{
    key: string;
    lastWriterWins: { name: string; events: { op: 'UPSERT' | 'DELETE'; version: string; derivative_id?: string }[]; expect: string | null }[];
  }>('photo-pick-vectors.json');
  const pickPayload = (id: string) => JSON.stringify({ derivative_id: id, ...DISPLAY });
  const cases: Golden[] = [
    ...Object.values(prefs.families).flatMap((f) =>
      f.lastWriterWins.map((c) => ({
        name: `${f.key}: ${c.name}`,
        key: f.key,
        events: c.events.map((e) => ({ op: e.op, version: e.version, payload: e.body === undefined ? '' : JSON.stringify(e.body) })),
        expect: c.expect === null ? '' : JSON.stringify(c.expect),
      })),
    ),
    ...picks.lastWriterWins.map((c) => ({
      name: `${picks.key}: ${c.name}`,
      key: picks.key,
      events: c.events.map((e) => ({ op: e.op, version: e.version, payload: e.derivative_id === undefined ? '' : pickPayload(e.derivative_id) })),
      expect: c.expect === null ? '' : pickPayload(c.expect),
    })),
  ];

  it('covers all four families', () => {
    expect(new Set(cases.map((c) => c.key))).toEqual(new Set([...ACCOUNT_PREFS.map((p) => accountPrefKey(p)), picks.key]));
  });

  it.each(cases)('$name', async ({ key, events, expect: value }) => {
    const deviceOf = (version: string) => parseVersion(version)!.deviceId!;
    const ids = [...new Set(events.map((e) => deviceOf(e.version)))].sort();
    for (const order of permutations(events)) {
      // Real devices stand in for the vector's, in the same bytewise order, so ties break the same way.
      const first = await SyncCaller.enrol(h);
      const devices = [first];
      while (devices.length < ids.length) devices.push(await SyncCaller.sibling(h, first));
      devices.sort((a, b) => (normaliseDeviceId(a.deviceId) < normaliseDeviceId(b.deviceId) ? -1 : 1));
      // Each event arrives, then every event once more: a repeat under a new client_id changes nothing.
      for (const e of [...order, ...order]) {
        const by = devices[ids.indexOf(deviceOf(e.version))]!;
        const version = e.version.replace(deviceOf(e.version), normaliseDeviceId(by.deviceId));
        const [result] = await pushed(by, e.op === 'DELETE' ? remove(key, version) : upsert(key, version, e.payload));
        expect([PushOutcome.APPLIED, PushOutcome.STALE]).toContain(result!.outcome);
      }
      const replica = await newDevice(first, 1);
      expect(replica.local.get(key)).toMatchObject({ payload: value, op: value === '' ? SyncOp.DELETE : SyncOp.UPSERT });
      const live = (await feed(first.userId)).filter((e) => e.op === 'upsert');
      if (key.startsWith('pref/')) expect(live.map((e) => e.payload)).toEqual(value === '' ? [] : [value]);
    }
  });
});

describe('RETENTION: only the latest value of pref/theme, pref/case and pref/recents', () => {
  const look = (wall: string) =>
    JSON.stringify({
      pattern: 'ikea-klingsbo', ceiling_tenths_mm: 24384, clearance_tenths_mm: 254, wall, wall_custom: '#ffffff',
      arrange: 'series-scale-name', show_estimated: false, ...DISPLAY,
    });
  const VALUES: Record<(typeof ACCOUNT_PREFS)[number], [string, string, string]> = {
    theme: [theme('dark'), theme('light'), theme('system')],
    case: [look('cream'), look('white'), look('custom')],
    recents: [recents('saber'), recents('rin', 'saber'), recents('miku', 'rin', 'saber')],
  };

  it.each(ACCOUNT_PREFS)('pref/%s: keeps the one value, and erases it in place when the next replaces it or a DELETE removes it', async (name) => {
    const caller = await SyncCaller.enrol(h);
    const key = accountPrefKey(name);
    const [one, two, three] = VALUES[name];
    const v = [1, 2, 3, 4, 5].map((n) => mint(caller, n)) as [string, string, string, string, string];
    const gone = (version: string) => ({ facet_key: key, version, op: 'delete', payload: '' });
    const live = (version: string, payload: string) => ({ facet_key: key, version, op: 'upsert', payload });

    // The boundary: the value in force is kept, whole.
    expect(await outcomes(caller, upsert(key, v[0], one))).toEqual(['APPLIED']);
    expect(await feed(caller.userId)).toEqual([live(v[0], one)]);
    // One past it: the replaced value is gone, and its event stands at its own version.
    expect(await outcomes(caller, upsert(key, v[1], two))).toEqual(['APPLIED']);
    expect(await feed(caller.userId)).toEqual([gone(v[0]), live(v[1], two)]);
    // Two events of one Push replace each other the same way.
    expect(await outcomes(caller, upsert(key, v[2], three), upsert(key, v[3], one))).toEqual(['APPLIED', 'APPLIED']);
    expect(await feed(caller.userId)).toEqual([gone(v[0]), gone(v[1]), gone(v[2]), live(v[3], one)]);
    expect(await outcomes(caller, remove(key, v[4]))).toEqual(['APPLIED']);
    expect(await feed(caller.userId)).toEqual(v.map(gone));
    const { rows } = await db.admin.query('SELECT version, op, payload FROM facet_state WHERE user_id = $1', [caller.userId]);
    expect(rows).toEqual([{ version: v[4], op: 'delete', payload: '' }]);
  });

  it('erases nothing on an edit that is not applied: older, equal or refused', async () => {
    const caller = await SyncCaller.enrol(h);
    const at = mint(caller, 10);
    await pushed(caller, upsert(RECENTS, at, recents('kept')));
    const future = canonicalVersion({ instant: new Date(Date.now() + MAX_FUTURE_SKEW_MS + 60_000), counter: 0, deviceId: caller.deviceId });
    const results = await pushed(
      caller,
      upsert(RECENTS, mint(caller, 9), recents('older')),
      upsert(RECENTS, at, recents('equal')),
      upsert(RECENTS, future, recents('future')),
      upsert(RECENTS, mint(caller, 11), recents(' untrimmed')),
      remove(RECENTS, mint(caller, 8)),
    );
    expect(results.map((r) => PushOutcome[r.outcome])).toEqual(['STALE', 'STALE', 'REJECTED', 'REJECTED', 'STALE']);
    for (const r of results) expect(r.current).toMatchObject({ version: at, payload: recents('kept') });
    expect(await feed(caller.userId)).toEqual([{ facet_key: RECENTS, version: at, op: 'upsert', payload: recents('kept') }]);
  });

  it('keeps a replaced search in no table, whatever the Push was answered, and a cleared one neither', async () => {
    const caller = await SyncCaller.enrol(h);
    const word = (n: string) => `${n}-${randomUUID()}`;
    const [first, second, stale, refused] = [word('first'), word('second'), word('stale'), word('refused')];
    const batch = { clientId: randomUUID(), events: [upsert(RECENTS, mint(caller, 10), recents(first))] };
    ok(await caller.push(batch));
    expect(await holders(first)).toEqual(['facet_state', 'feed_event']);

    await pushed(
      caller,
      upsert(RECENTS, mint(caller, 11), recents(second)),
      upsert(RECENTS, mint(caller, 5), recents(stale)),
      upsert(RECENTS, mint(caller, 12), recents(refused, refused)),
    );
    for (const value of [first, stale, refused]) expect(await holders(value)).toEqual([]);
    expect(await holders(second)).toEqual(['facet_state', 'feed_event']);

    // The first batch again, its response lost: told from its digest, answered with the value in force.
    const replayed = ok(await caller.push(batch)).results[0]!;
    expect([PushOutcome[replayed.outcome], replayed.current?.payload]).toEqual(['DUPLICATE', recents(second)]);
    expect(await holders(first)).toEqual([]);

    await pushed(caller, remove(RECENTS, mint(caller, 13)));
    expect(await holders(second)).toEqual([]);
  });

  it('erases only its own user and key: no other key, and no other account with the same key', async () => {
    const [a, b] = [await SyncCaller.enrol(h), await SyncCaller.enrol(h)];
    const note = JSON.stringify({ note: 'x', ...DISPLAY });
    const noteKey = ufFacetKey(randomUUID(), 'note');
    for (const c of [a, b]) await pushed(c, upsert(noteKey, mint(c, 1), note), upsert(THEME, mint(c, 2), theme('dark')), upsert(RECENTS, mint(c, 3), recents('kept')));
    const before = await feed(b.userId);
    await pushed(a, upsert(RECENTS, mint(a, 4), recents('next')), upsert(noteKey, mint(a, 5), note));
    expect((await feed(a.userId)).map((e) => [e.facet_key, e.op])).toEqual([
      [noteKey, 'upsert'], [THEME, 'upsert'], [RECENTS, 'delete'], [RECENTS, 'upsert'], [noteKey, 'upsert'],
    ]);
    expect(await feed(b.userId)).toEqual(before);
  });

  it('keeps the history of a photo pick, as of every other facet', async () => {
    const caller = await SyncCaller.enrol(h);
    const key = photoPickKey(randomUUID());
    await pushed(caller, upsert(key, mint(caller, 1), pickOf('a')));
    await pushed(caller, upsert(key, mint(caller, 2), pickOf('b')));
    await pushed(caller, remove(key, mint(caller, 3)));
    expect((await feed(caller.userId)).map((e) => e.payload)).toEqual([pickOf('a'), pickOf('b'), '']);
  });

  it('moves no cursor: a device parked before, on or after an erased event ends on the latest value', async () => {
    const caller = await SyncCaller.enrol(h);
    await pushed(caller, upsert(THEME, mint(caller, 1), theme('dark')), upsert(RECENTS, mint(caller, 2), recents('one')));
    const parked = new Replica(await SyncCaller.sibling(h, caller));
    const holdsFirst = new Replica(await SyncCaller.sibling(h, caller));
    // One event of a two-event transaction: staged, with the transaction's commit still to come.
    expect(await parked.pull(1)).toBe(true);
    await holdsFirst.pullAll();
    const head = ok(await caller.status()).cursor;
    const commits = [...holdsFirst.commits];

    await pushed(caller, upsert(THEME, mint(caller, 3), theme('light')));
    await pushed(caller, upsert(RECENTS, mint(caller, 4), recents('two', 'one')));
    const fresh = await newDevice(caller, 1);
    expect(fresh.commits.slice(0, commits.length)).toEqual(commits);
    expect(fresh.commits[0]).toBe(head);
    await parked.pullAll(1);
    await holdsFirst.pullAll();
    for (const r of [fresh, parked, holdsFirst]) {
      expect([r.local.get(THEME)?.payload, r.local.get(RECENTS)?.payload]).toEqual([theme('light'), recents('two', 'one')]);
      expect(r.basis).toBe(ok(await caller.status()).cursor);
    }
  });
});

describe('two devices with skewed clocks', () => {
  it('the greater version wins whatever the arrival order; a fast clock past 5 minutes is refused', async () => {
    const slow = await SyncCaller.enrol(h);
    const fast = await SyncCaller.sibling(h, slow);
    const at = (c: SyncCaller, ms: number) => canonicalVersion({ instant: new Date(Date.now() + ms), counter: 0, deviceId: c.deviceId });
    // 4 minutes ahead is inside the bound: it wins over a later edit of a device 10 minutes behind.
    const ahead = at(fast, 240_000);
    expect(await outcomes(fast, upsert(THEME, ahead, theme('dark')))).toEqual(['APPLIED']);
    const [late] = await pushed(slow, upsert(THEME, at(slow, -600_000), theme('light')));
    expect([PushOutcome[late!.outcome], late!.current?.payload]).toEqual(['STALE', theme('dark')]);
    // Minted on what it was answered (the facet floor), the slow device's next edit wins.
    const floor = parseVersion(ahead)!;
    const above = canonicalVersion({ instant: floor.instant, counter: floor.counter! + 1, deviceId: slow.deviceId });
    expect(await outcomes(slow, upsert(THEME, above, theme('system')))).toEqual(['APPLIED']);
    const [refused] = await pushed(fast, upsert(THEME, at(fast, MAX_FUTURE_SKEW_MS + 60_000), theme('dark')));
    expect([PushOutcome[refused!.outcome], refused!.reason.split(':')[0], refused!.current?.payload]).toEqual(['REJECTED', 'version_future', theme('system')]);
    expect((await newDevice(slow)).local.get(THEME)?.payload).toBe(theme('system'));
  });
});

describe('an account sees only its own preferences', () => {
  const KEYS = [THEME, accountPrefKey('case'), RECENTS];

  it('answers another account nothing through Delta, Status, STALE, REJECTED or a replayed client_id', async () => {
    const [a, b] = [await SyncCaller.enrol(h), await SyncCaller.enrol(h)];
    const secret = `secret-${randomUUID()}`;
    const pick = photoPickKey(randomUUID());
    const batch = { clientId: randomUUID(), events: [upsert(RECENTS, mint(a, 10), recents(secret)), upsert(pick, mint(a, 11), pickOf('a'))] };
    ok(await a.push(batch));

    expect(ok(await b.status()).cursor).toBe('');
    for (const cursor of ['', ok(await a.status()).cursor]) expect(ok(await b.delta({ cursor })).events).toEqual([]);
    // A's own batch, A's device in its versions, sent by B.
    const stolen = ok(await b.push(batch));
    expect(stolen.results.map((r) => [PushOutcome[r.outcome], r.reason.split(':')[0], r.current])).toEqual([
      ['REJECTED', 'device_mismatch', undefined],
      ['REJECTED', 'device_mismatch', undefined],
    ]);
    // The same keys, older than A's: B has none, so B's land in B's account and A's stand.
    const own = await pushed(b, upsert(RECENTS, mint(b, 1), recents('mine')), upsert(pick, mint(b, 2), pickOf('b')));
    expect(own.map((r) => PushOutcome[r.outcome])).toEqual(['APPLIED', 'APPLIED']);
    expect(JSON.stringify(own.map((r) => r.current?.payload))).not.toContain(secret);
    expect((await newDevice(a)).local.get(RECENTS)?.payload).toBe(recents(secret));
    expect((await newDevice(b)).local.get(RECENTS)?.payload).toBe(recents('mine'));
  });

  it('keeps two accounts on one phone apart, and refuses the version one signed for the other', async () => {
    // One phone, one key: enrolled for both accounts, it is a different device id in each.
    const a = await SyncCaller.enrol(h);
    const b = await SyncCaller.enrol(h);
    await db.admin.query('UPDATE device SET jkt = (SELECT jkt FROM device WHERE id = $1) WHERE id = $2', [a.deviceId, b.deviceId]);
    const token = await h.issuer.mint({ sub: b.userId });
    const bOnPhoneA = Object.assign(Object.create(Object.getPrototypeOf(a)) as SyncCaller, a, { token, userId: b.userId, deviceId: b.deviceId });
    for (const [i, key] of KEYS.entries()) {
      const payload = [theme('dark'), undefined, recents('of a')][i];
      if (payload !== undefined) expect(await outcomes(a, upsert(key, mint(a, 10 + i), payload))).toEqual(['APPLIED']);
    }
    expect(ok(await bOnPhoneA.delta()).events).toEqual([]);
    const [asA] = await pushed(bOnPhoneA, upsert(THEME, mint(a, 20), theme('light')));
    expect([PushOutcome[asA!.outcome], asA!.reason.split(':')[0], asA!.current]).toEqual(['REJECTED', 'device_mismatch', undefined]);
    expect(await outcomes(bOnPhoneA, upsert(THEME, mint(b, 1), theme('light')))).toEqual(['APPLIED']);
    expect((await newDevice(a)).local.get(THEME)?.payload).toBe(theme('dark'));
    expect(ok(await bOnPhoneA.delta()).events.map((e) => e.payload)).toEqual([theme('light')]);
  });

  it('serves nothing to a device signed out for good, nor to a closed account, and a later device of the account gets its values', async () => {
    const a = await SyncCaller.enrol(h);
    const kept = await SyncCaller.sibling(h, a);
    await pushed(a, upsert(THEME, mint(a, 1), theme('dark')), upsert(RECENTS, mint(a, 2), recents('mine')));
    expect((await a.sendTo(`/auth/devices/${a.deviceId}/revoke`, '{}')).statusCode).toBe(200);
    for (const method of ['Delta', 'Push', 'Status'] as const) expect((await a.send(method, '{}')).statusCode).toBe(401);
    const next = await newDevice(kept);
    expect(next.local.get(RECENTS)?.payload).toBe(recents('mine'));

    await db.admin.query('UPDATE app_user SET deleted_at = now() WHERE id = $1', [a.userId]);
    const replica = await startSyncApp(db.app, h.issuer);
    try {
      for (const method of ['Delta', 'Push', 'Status'] as const) expect((await kept.via(replica).send(method, '{}')).statusCode).toBe(401);
    } finally {
      await replica.close();
    }
  });
});

describe('the log', () => {
  it('carries no search, look, pick, key or figure id of a user, applied, refused, replayed or failed', async () => {
    const caller = await SyncCaller.enrol(h);
    const word = `search-${randomUUID()}`;
    const head = randomUUID();
    const mark = log.mark();
    const batch = {
      clientId: randomUUID(),
      events: [
        upsert(RECENTS, mint(caller, 1), recents(word)),
        upsert(RECENTS, mint(caller, 2), recents(word, word)),
        upsert(photoPickKey(head), mint(caller, 3), pickOf('c')),
        upsert(photoPickKey(head), mint(caller, 4), JSON.stringify({ derivative_id: word, ...DISPLAY })),
        upsert(RECENTS, mint(caller, 5), recents('next')),
      ],
    };
    ok(await caller.push(batch));
    ok(await caller.push(batch));
    expect((await caller.push({ ...batch, events: batch.events.slice(1) })).ok).toBe(false);
    ok(await caller.delta());
    expect(log.sync(mark).map((line) => line['applied'])).toEqual([3, 0, undefined]);
    const text = log.raw.slice(mark).join('\n');
    for (const value of [word, head, 'c'.repeat(64), 'pref/', 'photo/', 'searches', 'derivative_id']) expect(text).not.toContain(value);
  });
});

describe('10,000 recents events of one account', () => {
  it('keeps one value, and what a new device replays is tombstones that carry none', async () => {
    const caller = await SyncCaller.enrol(h);
    const N = 10_000;
    // The app's shape: ten searches, the newest first. About 1 MB of them in every 4,000 events.
    const list = (i: number) => recents(...Array.from({ length: 10 }, (_, k) => `figure search ${i - k}`));
    for (let from = 0; from < N; from += 200) {
      const events = Array.from({ length: 200 }, (_, k) => upsert(RECENTS, mint(caller, from + k), list(from + k)));
      expect(new Set(await outcomes(caller, ...events))).toEqual(new Set(['APPLIED']));
    }
    const { rows } = await db.admin.query<{ events: string; live: string; bytes: string }>(
      "SELECT count(*) AS events, count(*) FILTER (WHERE op = 'upsert') AS live, sum(octet_length(payload)) AS bytes FROM feed_event WHERE user_id = $1",
      [caller.userId],
    );
    expect(rows).toEqual([{ events: String(N), live: '1', bytes: String(list(N - 1).length) }]);

    const fresh = await SyncCaller.sibling(h, caller);
    let [cursor, pages, body, ms] = ['', 0, 0, 0];
    for (let more = true; more; pages += 1) {
      const started = performance.now();
      const rpc = await fresh.delta({ cursor, limit: 1000 });
      ms += performance.now() - started;
      const page = ok(rpc);
      body += rpc.raw.rawPayload.length;
      cursor = page.nextCursor;
      more = page.hasMore;
      if (!more) expect(page.events.at(-1)?.payload).toBe(list(N - 1));
    }
    console.info(`10,000 recents: ${pages} pages, ${body} bytes of JSON, ${Math.round(ms)} ms; the values alone would be ${N * list(N - 1).length} bytes`);
    expect(pages).toBe(10);
    // An erased event is its key, its version and its cursor: under 220 bytes of JSON each.
    expect(body).toBeLessThan(N * 220);

    // The erase, as the function holds it, after 10,000 events of the key and 2,000 of other keys
    // since the last one: primary-key probes only, however much history lies below or between.
    const note = JSON.stringify({ note: 'x', ...DISPLAY });
    for (let from = 0; from < 2_000; from += 200) {
      await pushed(caller, ...Array.from({ length: 200 }, (_, k) => upsert(ufFacetKey(randomUUID(), 'note'), mint(caller, N + from + k), note)));
    }
    const { rows: last } = await db.admin.query<{ seq: string }>('SELECT seq FROM facet_state WHERE user_id = $1 AND facet_key = $2', [caller.userId, RECENTS]);
    await pushed(caller, upsert(RECENTS, mint(caller, N + 2_000), list(N)));
    const { rows: fn } = await db.admin.query<{ src: string }>("SELECT prosrc AS src FROM pg_proc WHERE proname = 'erase_replaced_account_pref'");
    const update = /(UPDATE public\.feed_event[\s\S]*?)\s+RETURNING 1/.exec(fn[0]!.src)![1]!;
    await db.admin.query('ANALYZE feed_event');
    const client = await db.admin.connect();
    let plan: { 'QUERY PLAN': [{ Plan: { 'Shared Hit Blocks': number; 'Shared Read Blocks': number } }] };
    try {
      await client.query('BEGIN');
      // The value erased a moment ago, made live again, so the UPDATE has its row to rewrite.
      await client.query("UPDATE feed_event SET op = 'upsert', payload = '{}' WHERE seq = $1", [last[0]!.seq]);
      const bound = update.replaceAll('p_user', `'${caller.userId}'::uuid`).replaceAll('p_key', `'${RECENTS}'`).replaceAll('p_seq', `${last[0]!.seq}::bigint`);
      plan = (await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${bound}`)).rows[0];
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const top = plan['QUERY PLAN'][0].Plan;
    const text = JSON.stringify(plan);
    const indexes = [...text.matchAll(/"Index Name":"(\w+)"/g)].map((m) => m[1]).sort();
    console.info(`erase: ${indexes.join(', ')}; ${top['Shared Hit Blocks'] + top['Shared Read Blocks']} buffers`);
    // Each index scan is an equality probe: facet_state by its key, the feed event by its seq.
    expect(indexes).toHaveLength(2);
    expect(text).not.toContain('Seq Scan');
    expect(text).toMatch(/"Index Cond":"[^"]*seq = /);
    expect(text).toContain('"Actual Rows":1');
    expect(top['Shared Hit Blocks'] + top['Shared Read Blocks']).toBeLessThan(20);
    expect((await feed(caller.userId)).filter((e) => e.facet_key === RECENTS && e.op === 'upsert').map((e) => e.payload)).toEqual([list(N)]);
  }, 300_000);
});
