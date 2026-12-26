// The token's client and scope, checked at the edge of the whole app: every service mounted as
// src/server.ts mounts it, both issuers configured, a real signature, a real proof. Which token passes is
// src/auth/oidc.test.ts's; here it is that the check stands before every route, adding a device included.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { resolveAuthConfig } from '../src/auth/config.js';
import { createAccessTokenVerifier } from '../src/auth/oidc.js';
import type { DeviceStore } from '../src/auth/plugin.js';
import { productionConnectOptions } from '../src/connect/register.js';
import type { SyncPool } from '../src/sync/store.js';
import { TEST_ORIGIN, makeDeviceKey, makeIssuer, makeProof, memorySignIns, type DeviceKey, type TestIssuer } from './helpers/auth.js';

const OLD = 'https://auth.mindsignals1.com/application/o/fc-coordinator/';
const NEW = 'https://login.figurecollecting.com/application/o/fc-coordinator/';
const SUB = '7f3a1c62-9d44-4e51-8b0a-2c6d5e1f9a33';
const ID = '00000000-0000-4000-8000-000000000000';

let app: FastifyInstance;
let issuer: TestIssuer;
let lines: string[];
/** Each call that reached the device table, by name. */
let table: string[];
let enrolled: Map<string, string>;

/** Whatever a handler asks for: the calls here are about which requests reach one at all. */
const pool: SyncPool = {
  query: async () => ({ rows: [] }),
  connect: async () => {
    throw new Error('no database here');
  },
};

beforeEach(async () => {
  issuer = await makeIssuer({ issuer: OLD });
  lines = [];
  table = [];
  enrolled = new Map();
  const devices: DeviceStore = {
    ensureAppUser: async () => {
      table.push('ensureAppUser');
      return 'existing';
    },
    findLiveDevice: async (userId, jkt) => {
      table.push('findLiveDevice');
      const deviceId = enrolled.get(`${userId}|${jkt}`);
      return deviceId === undefined ? undefined : { deviceId, jkt };
    },
    findEnrolled: async () => undefined,
    enroll: async ({ userId, jkt }) => {
      table.push('enroll');
      const deviceId = randomUUID();
      enrolled.set(`${userId}|${jkt}`, deviceId);
      return { deviceId, jkt, enrolledAt: new Date(), created: true };
    },
    revoke: async () => undefined,
  };
  const config = resolveAuthConfig({
    OIDC_ISSUER: `${OLD},${NEW}`,
    OIDC_AUDIENCE: issuer.audience,
    OIDC_JWKS_URI: `${OLD}jwks/`,
    COORDINATOR_PUBLIC_ORIGIN: TEST_ORIGIN,
  });
  app = buildApp({
    db: pool,
    logLevel: 'info',
    logSink: (line) => lines.push(line),
    auth: {
      config,
      devices,
      signIns: memorySignIns(),
      verifyAccessToken: createAccessTokenVerifier({
        jwks: issuer.jwks,
        issuer: config.issuers,
        audience: config.audience,
        algorithms: config.oidcAlgorithms,
      }),
    },
    compare: { ...productionConnectOptions(pool, { IMPORT_OCC_ID_KEY: '07'.repeat(32) }), initSigning: false },
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

/** One request with everything right but, perhaps, the token. */
async function send(token: string, key: DeviceKey, method = 'POST', url = '/auth/devices') {
  const json = method === 'GET' || method === 'HEAD' ? {} : { headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, payload: '{}' };
  return app.inject({
    method: method as 'GET',
    url,
    ...json,
    headers: {
      ...json.headers,
      authorization: `DPoP ${token}`,
      dpop: await makeProof(key, { htm: method, htu: `${TEST_ORIGIN}${url}`, accessToken: token, nonce: app.auth.nonce.mint() }),
    },
  });
}

/** What the caller is told, without the nonce and the ids that differ on every response. */
const answer = (res: Awaited<ReturnType<typeof send>>) => ({ status: res.statusCode, body: res.body, challenge: res.headers['www-authenticate'], type: res.headers['content-type'] });
const outcomes = () => lines.flatMap((l) => (JSON.parse(l) as { auth_outcome?: string }).auth_outcome ?? []);

describe('adding a device', () => {
  it.each([OLD, NEW])('takes an access token of %s', async (iss) => {
    const res = await send(await issuer.mint({ sub: SUB }, { issuer: iss }), await makeDeviceKey());
    expect(res.statusCode).toBe(201);
    expect(table).toEqual(['ensureAppUser', 'enroll']);
  });

  it.each([OLD, NEW])('refuses the other token of a sign-in at %s, and nothing reaches the device table', async (iss) => {
    const res = await send(await issuer.mintIdToken({ sub: SUB }, { issuer: iss }), await makeDeviceKey());
    expect(res.statusCode).toBe(401);
    expect(table).toEqual([]);
    expect(enrolled.size).toBe(0);
  });
});

describe('every route but /healthz', () => {
  const PUBLIC = new Set(['GET /healthz', 'HEAD /healthz']);

  it('refuses the other token of a sign-in with an enrolled device, before the device is looked up, and takes the access token', async () => {
    const key = await makeDeviceKey();
    enrolled.set(`${SUB}|${key.jkt}`, randomUUID());
    const routes = app.auth.routes.filter((r) => !PUBLIC.has(`${r.method} ${r.url}`));
    // Every service of the contract is mounted: sync, import, catalog, compare, report and the auth routes.
    for (const part of ['SyncService/Push', 'SyncService/Delta', 'ImportService/', 'CatalogService/GetProductImages', 'CompareService/', 'ReportService/', '/auth/session', '/revoke']) {
      expect(routes.some((r) => r.url.includes(part)), part).toBe(true);
    }
    const wrong: string[] = [];
    let signIn = 0;
    for (const route of routes) {
      const url = route.url.replace(/:[A-Za-z]+/g, ID);
      table.length = 0;
      const refused = await send(await issuer.mintIdToken({ sub: SUB }), key, route.method, url);
      if (refused.statusCode !== 401 || table.length > 0) wrong.push(`${route.method} ${url} let it in: ${refused.statusCode} ${table.join()}`);
      // A sign-in of its own for each: one of the routes ends the sign-in it is called with.
      const taken = await send(await issuer.mint({ sub: SUB, auth_time: 1_700_000_000 + (signIn += 1) }), key, route.method, url);
      if (taken.statusCode === 401) wrong.push(`${route.method} ${url} refused the access token`);
    }
    expect(wrong).toEqual([]);
  });
});

describe('what a refusal says', () => {
  it.each([
    ['of another client', { azp: 'another-client' }, 'wrong_client'],
    ['without a scope', { scope: undefined }, 'wrong_scope'],
    ['without the time of the sign-in', { auth_time: undefined }, 'missing_claim'],
  ])('a token %s: the caller is told what a badly signed one is told, the log holds the code and no value', async (_label, claims, reason) => {
    const key = await makeDeviceKey();
    const bad = answer(await send(await (await makeIssuer({ issuer: OLD })).mint({ sub: SUB }), key));
    lines.length = 0;
    const token = await issuer.mint({ sub: SUB, email: 'planted@example.invalid', ...claims });
    const res = await send(token, key);
    expect(answer(res)).toEqual(bad);
    // With a nonce, or the app's next call would be refused for having none.
    expect(res.headers['dpop-nonce']).toMatch(/.+/);
    expect(JSON.stringify(res.headers)).not.toContain(reason);
    expect(outcomes()).toEqual([reason]);
    const log = lines.join('\n');
    for (const value of [token, token.split('.')[1]!, SUB, 'planted@example.invalid', 'another-client', 'offline_access', 'Test Person', 'a-nonce']) {
      expect(log.includes(value), 'a value of the token is in the log').toBe(false);
    }
  });
});
