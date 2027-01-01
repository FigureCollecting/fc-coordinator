// The end of a sign-in, checked at the edge of the whole app: every service mounted as src/server.ts mounts
// it, a real signature, a real proof. A "copy" is a token of the same sign-in, kept from before the event.
// The rules one by one are src/auth/signIn.test.ts's, the tables src/db/signIns.test.ts's.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { JWTVerifyGetKey } from 'jose';
import { buildApp } from '../src/app.js';
import { resolveAuthConfig } from '../src/auth/config.js';
import { createAccessTokenVerifier, createRemoteJwks } from '../src/auth/oidc.js';
import type { DeviceStore } from '../src/auth/plugin.js';
import { productionConnectOptions } from '../src/connect/register.js';
import type { SyncPool } from '../src/sync/store.js';
import { TEST_ORIGIN, makeDeviceKey, makeIssuer, makeProof, memorySignIns, serveJwks, standing, type DeviceKey, type MintOptions, type TestIssuer } from './helpers/auth.js';

const SUB = '7f3a1c62-9d44-4e51-8b0a-2c6d5e1f9a33';
const OTHER = '0c9e2f4b-6c81-4e55-9f66-001122334455';
const ID = '00000000-0000-4000-8000-000000000000';
/** The same sign-in server on its other host: the same keys, another issuer. */
const SECOND_ISSUER = 'https://login.test.invalid/application/o/fc-coordinator/';
const PUSH = '/coordinator.v1.SyncService/Push';
const DELTA = '/coordinator.v1.SyncService/Delta';
const PUBLIC = new Set(['/healthz']);
/** The written list: up to 15 minutes. Everything else gets 5. */
const OWN_READING = [
  '/auth/session',
  '/coordinator.v1.CatalogService/GetProductImages',
  '/coordinator.v1.CatalogService/GetProducts',
  '/coordinator.v1.CatalogService/SearchProducts',
  '/coordinator.v1.CompareService/Compare',
  '/coordinator.v1.SyncService/Delta',
  '/coordinator.v1.SyncService/Status',
];
/** Everything else. A new route goes into one of the two lists on purpose, or the test below fails. */
const FIVE_MINUTES = [
  '/auth/devices',
  `/auth/devices/${ID}/revoke`,
  '/auth/session/end-earlier',
  '/coordinator.v1.CurationService/GetCapabilities',
  '/coordinator.v1.CurationService/GetHeight',
  '/coordinator.v1.CurationService/SetHeight',
  '/coordinator.v1.CurationService/UndoHeight',
  '/coordinator.v1.ImportService/ImportMfcExport',
  '/coordinator.v1.ReportService/Submit',
  '/coordinator.v1.SyncService/Push',
];

const seconds = () => Math.floor(Date.now() / 1000);
/** The time of the sign-in most tests are about. */
let T0: number;
let issuer: TestIssuer;
let signIns: ReturnType<typeof memorySignIns>;
let devices: DeviceStore;
let enrolled: Map<string, string>;
/** How often an account's row was asked for or made. */
let users: number;
let key: DeviceKey;
let lines: string[];
let open: { close(): Promise<unknown> }[];

const pool: SyncPool = {
  query: async () => ({ rows: [] }),
  connect: async () => {
    throw new Error('no database here');
  },
};

beforeEach(async () => {
  T0 = seconds() - 1000;
  issuer = await makeIssuer();
  signIns = memorySignIns();
  enrolled = new Map();
  key = await makeDeviceKey();
  for (const sub of [SUB, OTHER]) enrolled.set(`${sub}|${key.jkt}`, randomUUID());
  lines = [];
  open = [];
  users = 0;
  devices = {
    ensureAppUser: async () => {
      users += 1;
      return 'existing';
    },
    findEnrolled: async (userId, jkt) => {
      const deviceId = enrolled.get(`${userId}|${jkt}`);
      return deviceId === undefined ? undefined : { deviceId, jkt, enrolledAt: new Date(0), created: false };
    },
    findLiveDevice: async (userId, jkt) => {
      const deviceId = enrolled.get(`${userId}|${jkt}`);
      return deviceId === undefined ? undefined : { deviceId, jkt };
    },
    // The same answer every time: the settings are compared answer by answer.
    enroll: async ({ userId, jkt }) => {
      const deviceId = `device-${jkt}`;
      enrolled.set(`${userId}|${jkt}`, deviceId);
      return { deviceId, jkt, enrolledAt: new Date(0), created: true };
    },
    revoke: async () => undefined,
  };
});

afterEach(async () => {
  for (const it of open.reverse()) await it.close();
});

type Mode = 'off' | 'log' | 'enforce';

/** A site process. A second one on the same store is the site after a restart. */
async function site(mode: Mode | undefined, options: { jwks?: JWTVerifyGetKey; prefix?: string } = {}): Promise<FastifyInstance> {
  const config = resolveAuthConfig({
    OIDC_ISSUER: `${issuer.issuer},${SECOND_ISSUER}`,
    OIDC_AUDIENCE: issuer.audience,
    OIDC_JWKS_URI: 'https://auth.test.invalid/jwks',
    COORDINATOR_PUBLIC_ORIGIN: TEST_ORIGIN,
    ...(mode === undefined ? {} : { SIGN_IN_CHECK: mode }),
  });
  const app = buildApp({
    db: pool,
    logLevel: 'info',
    logSink: (line) => lines.push(line),
    routePrefix: options.prefix ?? '',
    auth: {
      config,
      devices,
      signIns,
      verifyAccessToken: createAccessTokenVerifier({
        jwks: options.jwks ?? issuer.jwks,
        issuer: config.issuers,
        audience: config.audience,
        algorithms: config.oidcAlgorithms,
      }),
    },
    compare: { ...productionConnectOptions(pool, { IMPORT_OCC_ID_KEY: '07'.repeat(32) }), initSigning: false },
  });
  await app.ready();
  open.push(app);
  return app;
}

const token = (claims: Record<string, unknown> = {}, options: MintOptions = {}): Promise<string> =>
  issuer.mint({ sub: SUB, auth_time: T0, ...standing(), ...claims }, { expiresIn: '20m', ...options });

async function send(app: FastifyInstance, accessToken: string, url = '/auth/session', method = url === '/auth/session' ? 'GET' : 'POST', body: object = {}, by: DeviceKey = key) {
  const json = method === 'GET' || method === 'HEAD' ? {} : { headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, payload: JSON.stringify(body) };
  return app.inject({
    method: method as 'GET',
    url,
    ...json,
    headers: {
      ...json.headers,
      authorization: `DPoP ${accessToken}`,
      dpop: await makeProof(by, { htm: method, htu: `${TEST_ORIGIN}${url}`, accessToken, nonce: app.auth.nonce.mint() }),
    },
  });
}
type Answer = Awaited<ReturnType<typeof send>>;

const said = (res: Answer) => ({ status: res.statusCode, body: res.body, challenge: res.headers['www-authenticate'], type: res.headers['content-type'], nonce: res.headers['dpop-nonce'] !== undefined });
const read = async (app: FastifyInstance, t: string) => (await send(app, t)).statusCode;
const ENDED = { status: 401, body: '{"error":"signin_ended"}' };
const PAUSED = { status: 503, body: '{"error":"signin_unconfirmed"}' };
const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const refusals = () => parsed().flatMap((l) => (l['auth_outcome'] as string | undefined) ?? []);
const wouldRefuse = () => parsed().flatMap((l) => (l['signin_check'] as string | undefined) ?? []);
const routesOf = (app: FastifyInstance) => app.auth.routes.filter((r) => !PUBLIC.has(r.url)).map((r) => ({ method: r.method, url: r.url.replace(/:[A-Za-z]+/g, ID) }));

describe('a plain sign-out', () => {
  it.each(['log', 'enforce'] as const)('ends the sign-in and every copy of it at once, a renewed one too ("%s")', async (mode) => {
    const app = await site(mode);
    const copy = await token();
    const successor = await token({ jti: 'renewed-from-the-copy' });
    expect([await read(app, copy), await read(app, successor)]).toEqual([200, 200]);

    const res = await send(app, await token(), '/auth/session/end');
    expect(said(res)).toMatchObject({ status: 200, body: '{"ended":true,"current":true}' });

    for (const dead of [copy, successor, await token({ jti: 'renewed-after-the-end' })]) {
      expect(said(await send(app, dead))).toMatchObject(ENDED);
      expect(said(await send(app, dead, PUSH))).toMatchObject(ENDED);
    }
    // Another sign-in of the same person, and another person who signed in at the same second, go on.
    expect(await read(app, await token({ auth_time: T0 + 1 }))).toBe(200);
    expect(await read(app, await token({ sub: OTHER }))).toBe(200);
  });

  it('works while nothing else does: a token past its 5 minutes, one without the two claims, and twice', async () => {
    const app = await site('enforce');
    for (const t of [await token({}, { age: 599 }), await token({ signin_ok: undefined, signin_not_before: undefined }), await token({ signin_ok: false })]) {
      expect((await send(app, t, '/auth/session/end')).statusCode).toBe(200);
    }
    expect([...signIns.ended]).toEqual([[`${SUB}|${T0}`, 'call']]);
  });

  it('still wants the token, the proof and the device of any other call', async () => {
    const app = await site('enforce');
    expect((await app.inject({ method: 'POST', url: '/auth/session/end' })).statusCode).toBe(401);
    expect((await send(app, await issuer.mintIdToken({ sub: SUB, auth_time: T0 }), '/auth/session/end')).statusCode).toBe(401);
    expect((await send(app, await token(), '/auth/session/end', 'POST', {}, await makeDeviceKey())).statusCode).toBe(401);
    expect(signIns.ended.size).toBe(0);
  });

  it('says so when it could not be stored, so that the app sends it again', async () => {
    const app = await site('enforce');
    signIns.down = true;
    expect(said(await send(app, await token(), '/auth/session/end'))).toMatchObject(PAUSED);
    expect(refusals()).toEqual(['store_unavailable']);
  });

  it('is not confirmed for a sign-in time that names no whole second, which the tables cannot hold', async () => {
    const app = await site('log');
    expect(said(await send(app, await token({ auth_time: T0 + 0.5 }), '/auth/session/end'))).toMatchObject(PAUSED);
    expect(signIns.calls).toEqual([]);
  });

  it('made offline: the copy ends at the next sign-in, which reports the earlier one', async () => {
    const app = await site('log');
    const copy = await token();
    expect(await read(app, copy)).toBe(200);

    const next = await token({ auth_time: T0 + 500 });
    expect(said(await send(app, next, '/auth/session/end-earlier', 'POST', { authTime: T0 }))).toMatchObject({ status: 200, body: '{"ended":true,"current":false}' });

    expect(said(await send(app, copy))).toMatchObject(ENDED);
    expect(await read(app, next)).toBe(200);
  });

  it('reports only an earlier sign-in, or its own, of the same person', async () => {
    const app = await site('log');
    const t = await token();
    for (const authTime of [T0 + 1, seconds() + 3600, -1, 1.5, String(T0), null, undefined, 1e300]) {
      const res = await send(app, t, '/auth/session/end-earlier', 'POST', { authTime });
      expect(said(res), String(authTime)).toMatchObject({ status: 400, body: '{"error":"invalid_auth_time"}' });
    }
    expect(signIns.ended.size).toBe(0);
    // Its own time is its own sign-in: the answer says that the caller has just ended itself.
    expect(said(await send(app, t, '/auth/session/end-earlier', 'POST', { authTime: T0 }))).toMatchObject({ status: 200, body: '{"ended":true,"current":true}' });
    expect(said(await send(app, t))).toMatchObject(ENDED);
    expect(await read(app, await token({ sub: OTHER }))).toBe(200);
  });

  it('one sign-in reports at most 20 others, so a loop cannot fill the list; another sign-in, and its own end, are not held up by it', async () => {
    const app = await site('log');
    const report = async (t: string, authTime: number) => send(app, t, '/auth/session/end-earlier', 'POST', { authTime });
    const t = await token();
    for (let n = 1; n <= 20; n += 1) expect((await report(t, T0 - n)).statusCode).toBe(200);
    expect(said(await report(t, T0 - 21))).toMatchObject({ status: 429, body: '{"error":"too_many_reported"}' });
    expect(signIns.ended.size).toBe(20);
    // Told twice is not one more.
    expect((await report(t, T0 - 3)).statusCode).toBe(200);
    // Nor is its own end, by either call.
    for (const [url, body] of [['/auth/session/end-earlier', { authTime: T0 }], ['/auth/session/end', {}]] as const) {
      expect(said(await send(app, t, url, 'POST', body)), url).toMatchObject({ status: 200, body: '{"ended":true,"current":true}' });
      signIns.ended.delete(`${SUB}|${T0}`);
    }
    // A sign-in that used up its reports does not keep the person's next sign-in from ending it.
    expect((await report(await token({ auth_time: T0 + 1 }), T0)).statusCode).toBe(200);
    expect(said(await send(app, t))).toMatchObject(ENDED);
    expect((await send(app, await token({ auth_time: T0 + 2 }), '/auth/session/end')).statusCode).toBe(200);
  });

  it('a report that could not be kept is said too', async () => {
    const app = await site('log');
    signIns.down = true;
    expect(said(await send(app, await token(), '/auth/session/end-earlier', 'POST', { authTime: T0 - 1 }))).toMatchObject(PAUSED);
  });

  it('an ended sign-in cannot report another one', async () => {
    const app = await site('log');
    await send(app, await token(), '/auth/session/end');
    expect(said(await send(app, await token(), '/auth/session/end-earlier', 'POST', { authTime: T0 - 50 }))).toMatchObject(ENDED);
    expect(signIns.ended.size).toBe(1);
  });
});

describe('the verdict of the sign-in server, enforced', () => {
  it('a new password, sign-out everywhere: older sign-ins end, the new one works', async () => {
    const app = await site('enforce');
    const copy = await token();
    expect(await read(app, copy)).toBe(200);
    const fresh = await token({ auth_time: T0 + 100, signin_not_before: T0 + 100 });
    expect(await read(app, fresh)).toBe(200);
    // The copy still says true: the site knows the newer stamp and does not ask it.
    expect(said(await send(app, copy))).toMatchObject(ENDED);
    expect(await read(app, fresh)).toBe(200);
    expect(refusals()).toEqual(['before_floor']);
  });

  it('a false verdict with a later stamp: the sign-in seen before and one never seen both end, a new sign-in works', async () => {
    const app = await site('enforce');
    expect(said(await send(app, await token({ signin_ok: false })))).toMatchObject(ENDED);
    const back = T0 + 300;
    expect(said(await send(app, await token({ signin_ok: false, signin_not_before: back })))).toMatchObject(ENDED);
    // The one that waited is another sign-in, never seen as ended.
    expect(said(await send(app, await token({ auth_time: T0 - 5, signin_ok: false, signin_not_before: back })))).toMatchObject(ENDED);
    expect(await read(app, await token({ auth_time: back, signin_not_before: back }))).toBe(200);
  });

  it('CONTROL: without a stamp and never seen as ended, a renewed token goes on', async () => {
    const app = await site('enforce');
    expect(await read(app, await token())).toBe(200);
    expect(await read(app, await token({ jti: 'renewed after the return' }))).toBe(200);
  });

  it('a token that says true after one that said false stays ended, and an older stamp after a newer one changes nothing', async () => {
    const app = await site('enforce');
    expect(await read(app, await token())).toBe(200);
    expect(said(await send(app, await token({ signin_ok: false })))).toMatchObject(ENDED);
    expect(said(await send(app, await token()))).toMatchObject(ENDED);

    expect(await read(app, await token({ sub: OTHER, auth_time: T0 + 50, signin_not_before: T0 + 50 }))).toBe(200);
    expect(await read(app, await token({ sub: OTHER, auth_time: T0 + 60, signin_not_before: 0 }))).toBe(200);
    expect(said(await send(app, await token({ sub: OTHER, auth_time: T0 + 49, signin_not_before: 0 })))).toMatchObject(ENDED);
  });

  it('a token nothing renews: refused for writes after 5 minutes and wholly when it expires; a new sign-in works', async () => {
    const app = await site('enforce');
    expect((await send(app, await token({}, { age: 299, expiresIn: '301s' }), PUSH)).statusCode).not.toBe(401);
    expect((await send(app, await token({}, { age: 301, expiresIn: '299s' }), PUSH)).statusCode).toBe(401);
    expect(await read(app, await token({}, { age: 610, expiresIn: '-10s' }))).toBe(401);
    expect(await read(app, await token({ auth_time: T0 + 400 }))).toBe(200);
  });

  it('everybody at once: each person’s copies end as their next answer arrives, new sign-ins work', async () => {
    const app = await site('enforce');
    const everybody = T0 + 200;
    for (const sub of [SUB, OTHER]) {
      expect(said(await send(app, await token({ sub, signin_ok: false, signin_not_before: everybody })))).toMatchObject(ENDED);
      expect(said(await send(app, await token({ sub, auth_time: T0 - 7 })))).toMatchObject(ENDED);
      expect(await read(app, await token({ sub, auth_time: everybody, signin_not_before: everybody }))).toBe(200);
    }
  });

  it('is one account’s on either issuer: the floor learned from one holds for the other', async () => {
    const app = await site('enforce');
    expect(await read(app, await token({ auth_time: T0 + 9, signin_not_before: T0 + 9 }))).toBe(200);
    expect(said(await send(app, await token({}, { issuer: SECOND_ISSUER })))).toMatchObject(ENDED);
    await send(app, await token({ auth_time: T0 + 20 }, { issuer: SECOND_ISSUER }), '/auth/session/end');
    expect(said(await send(app, await token({ auth_time: T0 + 20 })))).toMatchObject(ENDED);
    // A token of another client of the same sign-in server never gets to say anything.
    signIns.calls.length = 0;
    expect((await send(app, await token({ azp: 'another-client', signin_not_before: T0 + 400 }))).statusCode).toBe(401);
    expect(signIns.calls).toEqual([]);
  });
});

describe('adding a device', () => {
  // A new key needs a sign-in made just now.
  beforeEach(() => {
    T0 = seconds() - 60;
  });
  const add = async (app: FastifyInstance, t: string, by: DeviceKey) => send(app, t, '/auth/devices', 'POST', {}, by);

  it('takes a new key up to 10 minutes after the sign-in; a token renewed later cannot add one, and nothing is stored', async () => {
    const app = await site('enforce');
    const before = enrolled.size;
    expect((await add(app, await token({ auth_time: seconds() - 595 }), await makeDeviceKey())).statusCode).toBe(201);
    expect(enrolled.size).toBe(before + 1);
    // Eleven minutes: the renewed token itself is young and its verdict good.
    const res = said(await add(app, await token({ auth_time: seconds() - 660 }), await makeDeviceKey()));
    expect(res).toMatchObject(ENDED);
    expect(res.challenge).toContain('error="invalid_token"');
    expect(res.nonce).toBe(true);
    expect([enrolled.size, signIns.ended.size, users]).toEqual([before + 1, 0, 1]);
    expect(refusals()).toEqual(['signin_not_fresh']);
    // Only the new key is refused: the sign-in itself goes on.
    expect(await read(app, await token({ auth_time: seconds() - 660 }))).toBe(200);
  });

  it('answers a key that is already there as before, however old the sign-in', async () => {
    const app = await site('enforce');
    const mine = await makeDeviceKey();
    const first = await add(app, await token(), mine);
    expect(first.statusCode).toBe(201);
    const again = await add(app, await token({ auth_time: seconds() - 660 }), mine);
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body)).toEqual({ ...JSON.parse(first.body), created: false });
    // The same key is a new one for another person, and once it was revoked.
    expect(said(await add(app, await token({ sub: OTHER, auth_time: seconds() - 660 }), mine))).toMatchObject(ENDED);
    enrolled.delete(`${SUB}|${mine.jkt}`);
    expect(said(await add(app, await token({ auth_time: seconds() - 660 }), mine))).toMatchObject(ENDED);
  });

  it('two windows that add their keys at once right after the sign-in both pass', async () => {
    const app = await site('enforce');
    const [one, two] = [await makeDeviceKey(), await makeDeviceKey()];
    const t = await token();
    const answers = await Promise.all([add(app, t, one), add(app, t, two), add(app, t, one)]);
    expect(answers.map((r) => r.statusCode).filter((s) => s !== 200 && s !== 201)).toEqual([]);
  });

  it('"log" adds the key and counts it with a line of its own; "off" does neither', async () => {
    const old = async () => token({ auth_time: seconds() - 660 });
    const log = await site('log');
    expect((await add(log, await old(), await makeDeviceKey())).statusCode).toBe(201);
    expect(wouldRefuse()).toEqual(['signin_not_fresh']);
    // A key that is there, and a fresh sign-in, are not counted.
    await add(log, await old(), key);
    await add(log, await token(), await makeDeviceKey());
    expect(wouldRefuse()).toEqual(['signin_not_fresh']);
    const text = parsed().map(({ time: _time, ...rest }) => JSON.stringify(rest)).join('\n');
    for (const value of [SUB, key.jkt]) expect(text.includes(value)).toBe(false);
    lines.length = 0;
    expect((await add(await site('off'), await old(), await makeDeviceKey())).statusCode).toBe(201);
    expect(wouldRefuse()).toEqual([]);
  });

  it.each([
    ['ended by the call', async () => signIns.end(SUB, T0, 'call'), {}],
    ['ended by the verdict', async () => undefined, { signin_ok: false }],
    ['older than the floor', async () => signIns.raiseFloor(SUB, T0 + 1), {}],
  ])('is refused to a sign-in %s, and no row is written', async (_label, event, claims) => {
    const app = await site('enforce');
    const before = enrolled.size;
    expect((await send(app, await token(), '/auth/devices', 'POST', {}, await makeDeviceKey())).statusCode).toBe(201);
    expect(enrolled.size).toBe(before + 1);
    await event();
    expect(said(await send(app, await token(claims), '/auth/devices', 'POST', {}, await makeDeviceKey()))).toMatchObject(ENDED);
    expect(enrolled.size).toBe(before + 1);
  });

  it.each([
    ['without an expiry', { exp: undefined }],
    ['of two audiences', {}],
    ['of another client', { azp: 'another-client' }],
  ])('is refused to a token %s', async (label, claims) => {
    const app = await site('enforce');
    const before = enrolled.size;
    const t = await token(claims, label === 'of two audiences' ? { audience: [issuer.audience, 'another-client'] } : { noExpiry: 'exp' in claims });
    expect((await send(app, t, '/auth/devices', 'POST', {}, await makeDeviceKey())).statusCode).toBe(401);
    expect((await send(app, t)).statusCode).toBe(401);
    expect(enrolled.size).toBe(before);
  });
});

describe('the age of a token', () => {
  it.each([
    ['a write', PUSH, 300],
    ['adding a device', '/auth/devices', 300],
    ['another account’s data would be', '/nothing/registered/here', 300],
    ['own reading', DELTA, 900],
    ['own reading', '/auth/session', 900],
  ])('%s, %s: accepted one second before the limit, refused one after', async (_label, url, limit) => {
    const app = await site('enforce');
    const status = async (age: number) => (await send(app, await token({}, { age }), url)).statusCode;
    expect(await status(limit - 1)).not.toBe(401);
    expect(await status(limit + 1)).toBe(401);
    expect(refusals()).toEqual(['too_old']);
  });

  it('is told as today’s refused token, so an app of any build renews it', async () => {
    const app = await site('enforce');
    const old = said(await send(app, await token({}, { age: 301 }), PUSH));
    expect(old).toEqual(said(await send(app, await token({ azp: 'another-client' }), PUSH)));
    expect(old.challenge).toContain('error="invalid_token"');
  });

  it.each(['', '/api'])('5 minutes on every route that is not on the written list, 15 on those that are (prefix "%s")', async (prefix) => {
    const app = await site('enforce', { prefix });
    const t = await token({}, { age: 600 });
    const allowed = new Set<string>();
    for (const { method, url } of routesOf(app)) {
      // The call that ends the sign-in is one of the routes.
      signIns.ended.clear();
      if ((await send(app, t, url, method)).statusCode !== 401) allowed.add(url.slice(prefix.length));
    }
    expect([...allowed].sort()).toEqual([...OWN_READING, '/auth/session/end'].sort());
    const registered = [...new Set(routesOf(app).map(({ url }) => url.slice(prefix.length)))].sort();
    expect(registered).toEqual([...OWN_READING, ...FIVE_MINUTES, '/auth/session/end'].sort());
  });
});

describe('no answer from the sign-in server', () => {
  it.each([
    ['both claims missing', { signin_ok: undefined, signin_not_before: undefined }],
    ['the verdict missing', { signin_ok: undefined }],
    ['the stamp missing', { signin_not_before: undefined }],
    ['the stamp as text', { signin_not_before: 'yesterday' }],
    ['the verdict as text', { signin_ok: 'true' }],
  ])('%s: paused, for that person only, and nobody is told to sign in', async (_label, claims) => {
    const app = await site('enforce');
    const res = said(await send(app, await token(claims)));
    expect(res).toMatchObject(PAUSED);
    expect(res.challenge).toBeUndefined();
    expect(res.nonce).toBe(true);
    expect(await read(app, await token({ sub: OTHER }))).toBe(200);
    expect(refusals()).toEqual(['claims_missing']);
    // Corrected, the same sign-in goes on.
    expect(await read(app, await token())).toBe(200);
  });

  /** The keys' address: answers, or fails in one of three ways. */
  async function keyServer() {
    const state = { how: 'up' as 'up' | '502' | 'hanging' };
    const server = createServer((_req, res) => {
      if (state.how === 'hanging') return;
      res.writeHead(state.how === 'up' ? 200 : 502, { 'content-type': 'application/json' });
      res.end(state.how === 'up' ? JSON.stringify(issuer.jwksBody) : '{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const close = async (): Promise<void> => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    };
    open.push({ close });
    return { state, close, url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`) };
  }

  it.each(['502', 'hanging', 'cut'] as const)('its keys cannot be read (%s), also right after a restart: paused, public pages work; afterwards it goes on, or ends if an event fell in the gap', async (how) => {
    const keys = await keyServer();
    // Long on a busy machine for an address that answers, short only for the one that hangs.
    const remote = (timeoutMs = 20_000) => createRemoteJwks(keys.url, { cacheMaxAgeMs: 1, cooldownMs: 0, timeoutMs });
    const before = await site('enforce', { jwks: remote(how === 'hanging' ? 3_000 : undefined) });
    expect(await read(before, await token())).toBe(200);

    if (how !== 'cut') keys.state.how = how;
    const dead = createRemoteJwks(new URL('http://127.0.0.1:1/jwks'));
    const during = how === 'cut' ? [await site('enforce', { jwks: dead })] : [before, await site('enforce', { jwks: remote(how === 'hanging' ? 300 : undefined) })];
    for (const app of during) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const res = said(await send(app, await token()));
      expect(res).toMatchObject(PAUSED);
      expect(res.challenge).toBeUndefined();
      expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    }
    expect(new Set(refusals())).toEqual(new Set(['keys_unavailable']));

    keys.state.how = 'up';
    const after = await site('enforce', { jwks: remote() });
    expect(await read(after, await token())).toBe(200);
    expect(said(await send(after, await token({ signin_ok: false })))).toMatchObject(ENDED);
  });

  it.each(['off', 'log', 'enforce'] as const)('unreadable keys are one line when it begins and one when it ends, not one per request ("%s")', async (mode) => {
    let up = false;
    const app = await site(mode, {
      jwks: async (header, jws) => {
        if (!up) throw new TypeError('fetch failed');
        return issuer.jwks(header, jws);
      },
    });
    const events = () => parsed().flatMap((l) => (String(l['event']).startsWith('signin.keys') ? [l['event']] : []));
    const status = mode === 'enforce' ? 503 : 401;
    for (let n = 0; n < 3; n += 1) expect(await read(app, await token())).toBe(status);
    // Refused without needing a key: no sign that the keys are back.
    expect(await read(app, 'not-a-token')).toBe(401);
    expect(await read(app, await token())).toBe(status);
    expect(events()).toEqual(['signin.keys_unavailable']);
    expect(refusals()).toEqual(['keys_unavailable', 'bad_signature']);
    up = true;
    for (let n = 0; n < 2; n += 1) expect(await read(app, await token())).toBe(200);
    up = false;
    expect(await read(app, await token())).toBe(status);
    expect(events()).toEqual(['signin.keys_unavailable', 'signin.keys_readable', 'signin.keys_unavailable']);
  });

  it('a changed signing key: refused until the keys may be read again, then the honest sign-in goes on', async () => {
    const served = { keys: [...issuer.jwksBody.keys] };
    const jwks = await serveJwks(served);
    open.push(jwks);
    const app = await site('enforce', { jwks: createRemoteJwks(jwks.url, { cooldownMs: 1_500 }) });
    expect(await read(app, await token())).toBe(200);
    const next = await makeIssuer({ issuer: issuer.issuer, kid: 'the-next-key' });
    served.keys = [...next.jwksBody.keys];
    const renewed = () => next.mint({ sub: SUB, auth_time: T0, ...standing() });
    expect(await read(app, await renewed())).toBe(401);
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(await read(app, await renewed())).toBe(200);
  });

  it('its own database cannot be read: paused, except where the token itself says ended', async () => {
    const app = await site('enforce');
    signIns.down = true;
    expect(said(await send(app, await token()))).toMatchObject(PAUSED);
    expect(said(await send(app, await token({ signin_ok: false })))).toMatchObject(ENDED);
    expect(refusals()).toEqual(['store_unavailable', 'verdict_false']);
  });
});

describe('no connection to the database is free', () => {
  it.each([['log', 200, 0], ['enforce', 503, 1]] as const)('"%s" answers %i within the check’s own limit, with one line, for a device that is known already', async (mode, status, refused) => {
    const app = await site(mode);
    const t = await token();
    // The device is in the edge's own cache now, so nothing but the check needs the database.
    expect(await read(app, t)).toBe(200);
    let free!: () => void;
    const taken = new Promise<void>((resolve) => {
      free = resolve;
    });
    const { read: inner } = signIns;
    signIns.read = async (accountId, authTime) => {
      await taken;
      return inner(accountId, authTime);
    };
    lines.length = 0;
    const started = performance.now();
    const res = await send(app, t);
    const took = performance.now() - started;
    expect(res.statusCode).toBe(status);
    expect(took).toBeGreaterThan(1_900);
    expect(took).toBeLessThan(4_500);
    expect([refusals().length, wouldRefuse().length]).toEqual([refused, 1 - refused]);
    expect([...refusals(), ...wouldRefuse()]).toEqual(['store_unavailable']);
    free();
    lines.length = 0;
    expect(await read(app, t)).toBe(200);
    expect([...refusals(), ...wouldRefuse()]).toEqual([]);
  }, 30_000);

  /** The lines about a slow check, without what every line of a request has. */
  const slow = () =>
    parsed()
      .filter((l) => l['event'] === 'signin.slow')
      .map(({ time: _time, service: _service, version: _version, trace_id: _trace, span_id: _span, req_id: _req, ...rest }) => rest);
  const told = { level: 'info', event: 'signin.slow', msg: 'the sign-in was read slowly', duration_ms: expect.any(Number) as number };

  it.each(['log', 'enforce'] as const)('"%s": a read that takes long is one line with its time, and the answer is the same', async (mode) => {
    const app = await site(mode);
    const t = await token();
    const quick = await send(app, t);
    expect(slow()).toEqual([]);
    const { read: inner } = signIns;
    signIns.read = async (accountId, authTime) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return inner(accountId, authTime);
    };
    lines.length = 0;
    const res = await send(app, t);
    expect([res.statusCode, res.body]).toEqual([quick.statusCode, quick.body]);
    expect(slow()).toEqual([told]);
    const ms = parsed().find((l) => l['event'] === 'signin.slow')!['duration_ms'] as number;
    expect(Number.isInteger(ms) && ms >= 250 && ms < 2_000, String(ms)).toBe(true);
    expect([...refusals(), ...wouldRefuse()]).toEqual([]);
  }, 30_000);

  it.each(['log', 'enforce'] as const)('"%s": one that is given up, or fails late, is one line of each kind; one that fails at once is none here', async (mode) => {
    const app = await site(mode);
    const t = await token();
    let answer: () => Promise<void> = () => new Promise(() => {});
    signIns.read = async () => {
      await answer();
      throw new Error('the connection is gone');
    };
    for (const [how, lineCount] of [
      [() => new Promise<void>(() => {}), 1],
      [() => new Promise<void>((resolve) => setTimeout(resolve, 300)), 1],
      [async () => {}, 0],
    ] as const) {
      answer = how;
      lines.length = 0;
      await send(app, t);
      expect(slow()).toEqual(Array.from({ length: lineCount }, () => told));
      expect([...refusals(), ...wouldRefuse()]).toEqual(['store_unavailable']);
    }
  }, 30_000);

  it('a line that cannot be written harms no request', async () => {
    const app = await site('enforce');
    const t = await token();
    const { read: inner } = signIns;
    signIns.read = async (accountId, authTime) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return inner(accountId, authTime);
    };
    let thrown = 0;
    const child = app.log.child.bind(app.log);
    app.log.child = ((...args: Parameters<typeof child>) => {
      const log = child(...args);
      const info = log.info.bind(log);
      log.info = ((first: unknown, ...rest: unknown[]) => {
        if ((first as { event?: unknown } | null)?.event !== 'signin.slow') return (info as (...a: unknown[]) => void)(first, ...rest);
        thrown += 1;
        throw new Error('the logger is broken');
      }) as typeof log.info;
      return log;
    }) as typeof app.log.child;
    expect((await send(app, t)).statusCode).toBe(200);
    expect(thrown).toBe(1);
  }, 30_000);
});

/** Tokens that "enforce" refuses, each for its own reason, and one good one. */
const cases: [string, () => Promise<string>][] = [
  ['good', () => token()],
  ['too_old', () => token({}, { age: 1000 })],
  ['claims_missing', () => token({ signin_ok: undefined, signin_not_before: undefined })],
  ['verdict_false', () => token({ signin_ok: false })],
  ['ended_verdict', () => token({ auth_time: T0 - 1 })],
  ['before_floor', () => token({ auth_time: T0 - 5000 })],
  ['clock_ahead', () => token({}, { age: -120 })],
];
/** What the site knows before each of them. */
const known = (): void => {
  signIns.floors.clear();
  signIns.floors.set(SUB, T0 - 4000);
  signIns.ended.clear();
  signIns.ended.set(`${SUB}|${T0 - 1}`, 'verdict');
};

describe('the setting', () => {
  it('"log" refuses nobody the version without the check would not, on every route, and names what "enforce" would refuse', async () => {
    const off = await site('off');
    const log = await site('log');
    const byDefault = await site(undefined);
    const enforce = await site('enforce');
    const unchanged: string[] = [];
    for (const { method, url } of routesOf(off)) {
      if (url === '/auth/session/end') continue;
      for (const [code, make] of cases) {
        const t = await make();
        const what = `${method} ${url} ${code}`;
        const from = async (app: FastifyInstance) => {
          known();
          lines.length = 0;
          return said(await send(app, t, url, method));
        };
        const want = await from(off);
        expect(await from(log), what).toEqual(want);
        // 'too_old' at 1000 seconds is past the limit of every route.
        expect(wouldRefuse(), what).toEqual(code === 'good' ? [] : [code]);
        expect(refusals(), what).toEqual([]);
        expect(await from(byDefault), what).toEqual(want);
        if (JSON.stringify(await from(enforce)) === JSON.stringify(want)) unchanged.push(what);
      }
    }
    // The control: under "enforce" the same calls are answered differently, all but the good ones.
    expect(unchanged.filter((what) => !what.endsWith(' good'))).toEqual([]);
    expect(unchanged.length).toBeGreaterThan(50);
  }, 240_000);

  it('"log" answers as before when the keys or the database cannot be read', async () => {
    const dead = () => createRemoteJwks(new URL('http://127.0.0.1:1/jwks'));
    const t = await token();
    expect(said(await send(await site('log', { jwks: dead() }), t))).toEqual(said(await send(await site('off'), await token({ azp: 'another-client' }))));
    signIns.down = true;
    expect(await read(await site('log'), t)).toBe(200);
    expect(wouldRefuse()).toEqual(['store_unavailable']);
  });

  it('"off" never touches the store on a request; the call still keeps the end, for the day it is on', async () => {
    const off = await site('off');
    for (const { method, url } of routesOf(off)) {
      if (!url.startsWith('/auth/session/end')) await send(off, await token({ signin_ok: false }), url, method);
    }
    expect(signIns.calls).toEqual([]);
    expect((await send(off, await token(), '/auth/session/end')).statusCode).toBe(200);
    expect(await read(off, await token())).toBe(200);
    expect(said(await send(await site('log'), await token()))).toMatchObject(ENDED);
  });

  it('a restart forgets nothing', async () => {
    const first = await site('enforce');
    await send(first, await token({ signin_ok: false }));
    await send(first, await token({ sub: OTHER, auth_time: T0 + 10, signin_not_before: T0 + 10 }));
    const second = await site('enforce');
    expect(said(await send(second, await token()))).toMatchObject(ENDED);
    expect(said(await send(second, await token({ sub: OTHER })))).toMatchObject(ENDED);
  });
});

describe('what must go on', () => {
  it('30 days of daily use, two renewals at once, a second device, and a token with or without the e-mail address', async () => {
    const app = await site('enforce');
    const start = seconds() - 30 * 86_400;
    for (let day = 0; day < 30; day += 1) expect(await read(app, await token({ auth_time: start, signin_not_before: start - 5 }))).toBe(200);
    const both = await Promise.all([token({ auth_time: start, jti: 'a' }), token({ auth_time: start, jti: 'b' })]);
    expect(await Promise.all(both.map((t) => read(app, t)))).toEqual([200, 200]);
    expect(await read(app, await token({ auth_time: T0 + 5 }))).toBe(200);
    expect(await read(app, await token({ auth_time: start, email: 'planted@example.invalid' }))).toBe(200);
    expect(await read(app, await token({ auth_time: start, email: undefined }))).toBe(200);
    expect(refusals()).toEqual([]);
  });
});

describe('the log', () => {
  it('has a code for each outcome and no token, sign-in time or account id', async () => {
    const enforce = await site('enforce');
    const log = await site('log');
    const sent: string[] = [];
    for (const app of [log, enforce]) {
      for (const [, make] of cases) {
        known();
        const t = await make();
        sent.push(t);
        await send(app, t);
      }
    }
    known();
    const t = await token();
    sent.push(t);
    await send(enforce, t, '/auth/session/end-earlier', 'POST', { authTime: T0 - 77 });
    await send(enforce, t, '/auth/session/end');
    await send(enforce, t);
    const codes = cases.map(([code]) => code).filter((code) => code !== 'good');
    expect(wouldRefuse()).toEqual(codes);
    expect(refusals()).toEqual([...codes, 'ended_call']);
    expect(parsed().filter((l) => l['event'] === 'signin.ended')).toHaveLength(2);
    // Without the line's own time, which holds the seconds of now and not of a sign-in.
    const text = parsed().map(({ time: _time, ...rest }) => JSON.stringify(rest)).join('\n');
    const planted = [...sent, ...sent.map((s) => s.split('.')[1]!), SUB, key.jkt, ...[0, -1, -77, -4000, -5000].map((d) => String(T0 + d))];
    for (const value of planted) expect(text.includes(value), 'a value of the token is in the log').toBe(false);
  });
});
