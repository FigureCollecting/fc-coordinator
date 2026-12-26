// The two tables of migration 0015 as the application role uses them, on a real Postgres, and the edge on top of
// them: what one process learned holds in the next.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startSyncDatabase, type SyncDatabase } from '../../test/helpers/syncDatabase.js';
import { SyncCaller, startSyncApp, type SyncApp } from '../../test/helpers/syncClient.js';
import { TEST_ORIGIN, makeDeviceKey, makeProof, standing, type DeviceKey } from '../../test/helpers/auth.js';
import { createSignInStore } from './signIns.js';
import { createSignInCheck, type SignInStore } from '../auth/signIn.js';

const T0 = 1_798_000_000;
let db: SyncDatabase;
let store: SignInStore;

beforeAll(async () => {
  db = await startSyncDatabase();
  store = createSignInStore(db.app);
}, 240_000);

afterAll(async () => {
  await db?.close();
});

describe('the floor', () => {
  it('is 0 until there is one, then moves forward and never back, for that account only', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    expect(await store.read(a, T0)).toEqual({ floor: 0, ended: undefined });
    for (const stamp of [T0, T0 - 1, T0 + 5, 0]) await store.raiseFloor(a, stamp);
    expect(await store.read(a, T0)).toEqual({ floor: T0 + 5, ended: undefined });
    expect(await store.read(b, T0)).toEqual({ floor: 0, ended: undefined });
  });

  it('ends at the newest of many answers that arrive at once', async () => {
    const a = randomUUID();
    const stamps = Array.from({ length: 40 }, (_, i) => T0 + ((i * 17) % 40));
    await Promise.all(stamps.map((s) => store.raiseFloor(a, s)));
    expect((await store.read(a, T0)).floor).toBe(T0 + 39);
  });
});

describe('an ended sign-in', () => {
  it('is that second of that account; the call’s word goes over the verdict’s and never the other way', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await store.end(a, T0, 'verdict');
    await store.end(a, T0, 'verdict');
    expect(await store.read(a, T0)).toEqual({ floor: 0, ended: 'verdict' });
    await store.end(a, T0, 'call');
    await store.end(a, T0, 'verdict');
    expect(await store.read(a, T0)).toEqual({ floor: 0, ended: 'call' });
    expect((await store.read(a, T0 + 1)).ended).toBeUndefined();
    expect((await store.read(b, T0)).ended).toBeUndefined();
  });
});

describe('a reported sign-in', () => {
  it('is kept up to 20 per reporting sign-in; a row that is there already is none more, and other reporters have their own', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await store.end(a, T0 - 500, 'verdict');
    const first = Array.from({ length: 20 }, (_, i) => T0 - 1 - i);
    for (const t of first) expect(await store.endEarlier(a, t, T0)).toBe(true);
    expect(await store.endEarlier(a, T0 - 21, T0)).toBe(false);
    expect((await store.read(a, T0 - 21)).ended).toBeUndefined();
    expect(await store.endEarlier(a, T0 - 5, T0)).toBe(true);
    // The verdict's row becomes the call's, past the limit too.
    expect(await store.endEarlier(a, T0 - 500, T0)).toBe(true);
    expect((await store.read(a, T0 - 500)).ended).toBe('call');
    expect(await store.endEarlier(a, T0, T0 + 1)).toBe(true);
    expect(await store.endEarlier(b, T0 - 21, T0)).toBe(true);
    await store.end(a, T0 + 7, 'call');
    expect((await store.read(a, T0 + 7)).ended).toBe('call');
  });

  it('cannot run far past the limit when the calls arrive together', async () => {
    const a = randomUUID();
    await Promise.all(Array.from({ length: 200 }, (_, i) => store.endEarlier(a, T0 - 1 - i, T0)));
    const { rows } = await db.app.query<{ n: number }>('SELECT count(*)::int AS n FROM sign_in_ended WHERE account_id = $1', [a]);
    expect(rows[0]!.n).toBeGreaterThanOrEqual(20);
    // 12 connections in this pool: 11 calls at most read the count before the row of the twelfth.
    expect(rows[0]!.n).toBeLessThanOrEqual(20 + 11);
  });
});

describe('what the application role may do', () => {
  it('cannot delete from either table, nor rewrite an ended sign-in but for who said it', async () => {
    for (const sql of ['DELETE FROM sign_in_floor', 'DELETE FROM sign_in_ended', 'UPDATE sign_in_ended SET auth_time = 0', 'UPDATE sign_in_ended SET account_id = gen_random_uuid()', 'TRUNCATE sign_in_ended']) {
      await expect(db.app.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('holds times to a second at or after 1970', async () => {
    await expect(store.raiseFloor(randomUUID(), -1)).rejects.toMatchObject({ code: '23514' });
    await expect(store.end(randomUUID(), -1, 'call')).rejects.toMatchObject({ code: '23514' });
  });
});

describe('the edge on the real tables', () => {
  const session = async (h: SyncApp, c: SyncCaller, url = '/auth/session') => {
    const method = url === '/auth/session' ? 'GET' : 'POST';
    return h.app.inject({
      method,
      url,
      headers: {
        authorization: `DPoP ${c.token}`,
        dpop: await makeProof(c.key, { htm: method, htu: `${TEST_ORIGIN}${url}`, accessToken: c.token, nonce: h.app.auth.nonce.mint() }),
      },
    });
  };

  it('a sign-in ended in one process has ended in every other, at once and after a restart; the setting’s default refuses it', async () => {
    const first = await startSyncApp(db.app);
    const second = await startSyncApp(db.app, first.issuer);
    try {
      const a = await SyncCaller.enrol(first);
      const b = await SyncCaller.enrol(first);
      expect((await session(second, a)).statusCode).toBe(200);
      expect((await session(first, a, '/auth/session/end')).statusCode).toBe(200);
      expect((await session(second, a)).body).toBe('{"error":"signin_ended"}');
      await first.close();
      const third = await startSyncApp(db.app, first.issuer);
      expect((await session(third, a)).body).toBe('{"error":"signin_ended"}');
      expect((await session(third, b)).statusCode).toBe(200);
      await third.close();
    } finally {
      await second.close();
    }
  });

  it('with every connection of the pool held by a transaction, "log" goes on after 2 seconds, "enforce" pauses, and what was learned is stored once one is free', async () => {
    const lines: string[] = [];
    const h = await startSyncApp(db.app, undefined, undefined, undefined, {}, (line) => lines.push(line));
    const caller = await SyncCaller.enrol(h);
    const enforce = createSignInCheck({ mode: 'enforce', store });
    const account = randomUUID();
    // The device is known to the edge from here on, so only the check needs a connection.
    expect((await session(h, caller)).statusCode).toBe(200);
    const held = await Promise.all(Array.from({ length: db.app.options.max }, () => db.app.connect()));
    try {
      for (const client of held) await client.query('BEGIN');
      lines.length = 0;
      const started = performance.now();
      const now = Math.floor(Date.now() / 1000);
      const [res, fault, paused] = await Promise.all([
        session(h, caller),
        enforce({ sub: account, authTime: T0, issuedAt: now, signInOk: false, signInNotBefore: 0 }, undefined),
        enforce({ sub: account, authTime: T0 + 1, issuedAt: now, signInOk: true, signInNotBefore: 0 }, undefined),
      ]);
      const took = performance.now() - started;
      expect(res.statusCode).toBe(200);
      expect(lines.filter((l) => l.includes('"signin_check":"store_unavailable"'))).toHaveLength(1);
      expect([fault, paused]).toEqual([
        { code: 'verdict_false', answer: 'ended', refuse: true },
        { code: 'store_unavailable', answer: 'paused', refuse: true },
      ]);
      expect(took).toBeGreaterThan(1_900);
      expect(took).toBeLessThan(5_000);
    } finally {
      for (const client of held) {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    await vi.waitFor(async () => expect((await store.read(account, T0)).ended).toBe('verdict'), { timeout: 10_000 });
    expect((await session(h, caller)).statusCode).toBe(200);
    await h.close();
  });

  it('a key that is there is answered long after the sign-in, a new or a revoked one is not', async () => {
    const lines: string[] = [];
    const h = await startSyncApp(db.app, undefined, undefined, undefined, {}, (line) => lines.push(line));
    const counted = () => lines.filter((l) => l.includes('signin_not_fresh')).length;
    try {
      const caller = await SyncCaller.enrol(h);
      const old = await h.issuer.mint({ sub: caller.userId, auth_time: Math.floor(Date.now() / 1000) - 660, ...standing() });
      const add = async (key: DeviceKey) =>
        h.app.inject({
          method: 'POST',
          url: '/auth/devices',
          headers: {
            authorization: `DPoP ${old}`,
            dpop: await makeProof(key, { htm: 'POST', htu: `${TEST_ORIGIN}/auth/devices`, accessToken: old, nonce: h.app.auth.nonce.mint() }),
          },
        });
      const rows = async () => (await db.app.query('SELECT id FROM device WHERE user_id = $1', [caller.userId])).rows.length;

      // "log", the default: the key that is there is not counted, a new one is added and counted.
      expect((await add(caller.key)).statusCode).toBe(200);
      expect(counted()).toBe(0);
      expect((await add(await makeDeviceKey())).statusCode).toBe(201);
      expect([counted(), await rows()]).toEqual([1, 2]);

      // The rule for new keys reads the setting on each call, so this app can be switched here.
      h.app.auth.config.signInCheck = 'enforce';
      const again = await add(caller.key);
      expect(again.statusCode).toBe(200);
      expect(JSON.parse(again.body)).toMatchObject({ deviceId: caller.deviceId, created: false });
      expect((await add(await makeDeviceKey())).body).toBe('{"error":"signin_ended"}');
      await db.app.query('UPDATE device SET revoked_at = now() WHERE id = $1', [caller.deviceId]);
      expect((await add(caller.key)).body).toBe('{"error":"signin_ended"}');
      expect(await rows()).toBe(2);
    } finally {
      await h.close();
    }
  });

  it('reads both facts by primary key in one statement, with 20,000 ended sign-ins of one account beside it', async () => {
    const a = randomUUID();
    await db.admin.query('INSERT INTO sign_in_ended (account_id, auth_time, by_call) SELECT $1, $2::bigint + n, true FROM generate_series(1, 20000) n', [a, T0]);
    await db.admin.query('INSERT INTO sign_in_floor (account_id, not_before) SELECT gen_random_uuid(), 1 FROM generate_series(1, 20000)');
    await db.admin.query('ANALYZE sign_in_ended, sign_in_floor');
    const sent: { text: string; values: readonly unknown[] }[] = [];
    const spied = createSignInStore({
      query: async (text, values = []) => {
        sent.push({ text, values });
        return (await db.app.query(text, [...values])) as never;
      },
    });
    expect(await spied.read(a, T0 + 777)).toEqual({ floor: 0, ended: 'call' });
    expect(sent).toHaveLength(1);
    const plan = (await db.admin.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${sent[0]!.text}`, [...sent[0]!.values])).rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(plan).not.toContain('Seq Scan');
    expect(plan).toContain('sign_in_ended_pkey');
    expect(plan).toContain('sign_in_floor_pkey');
    const touched = Number(/Buffers: shared hit=(\d+)/.exec(plan)?.[1]);
    expect(touched).toBeLessThanOrEqual(12);
  });
});
