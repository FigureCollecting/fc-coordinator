// The real Fastify app with the OIDC + DPoP edge and the production Connect registration, on an
// in-memory device table (ReportService keeps nothing in Postgres), plus a caller that signs every
// call the way fc-mobile does and keeps every credential it sent, so a test can look for each one
// in what the server wrote.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { AppUserState, EnrolledDevice, LiveDevice } from '../../src/db/devices.js';
import { resolveAuthConfig } from '../../src/auth/config.js';
import { createAccessTokenVerifier } from '../../src/auth/oidc.js';
import type { DeviceStore } from '../../src/auth/plugin.js';
import { productionConnectOptions, type ConnectOptions } from '../../src/connect/register.js';
import type { LogSink } from '../../src/platform/logger.js';
import type { SyncPool } from '../../src/sync/store.js';
import { makeDeviceKey, makeIssuer, makeProof, memorySignIns, TEST_ORIGIN,type DeviceKey, type TestIssuer } from './auth.js';

export const SUBMIT_PATH = '/coordinator.v1.ReportService/Submit';

/** The device table as a Map, with uuid device ids (the shape a real row has). */
export function memoryDevices(): DeviceStore {
  const rows: { userId: string; deviceId: string; jkt: string }[] = [];
  return {
    ensureAppUser: async (): Promise<AppUserState> => 'existing',
    findLiveDevice: async (userId, jkt): Promise<LiveDevice | undefined> => {
      const row = rows.find((r) => r.userId === userId && r.jkt === jkt);
      return row ? { deviceId: row.deviceId, jkt: row.jkt } : undefined;
    },
    findEnrolled: async () => undefined,
    enroll: async (input): Promise<EnrolledDevice> => {
      const existing = rows.find((r) => r.userId === input.userId && r.jkt === input.jkt);
      if (existing) return { deviceId: existing.deviceId, jkt: existing.jkt, enrolledAt: new Date(), created: false };
      const row = { userId: input.userId, deviceId: randomUUID(), jkt: input.jkt };
      rows.push(row);
      return { deviceId: row.deviceId, jkt: row.jkt, enrolledAt: new Date(), created: true };
    },
    revoke: async () => undefined,
  };
}

/** A pool that is never reached by ReportService; Sync's own checks run before it would be. */
const unusedPool = {
  query: async () => {
    throw new Error('no database in this harness');
  },
  connect: async () => {
    throw new Error('no database in this harness');
  },
} as unknown as SyncPool;

export interface ReportApp {
  app: FastifyInstance;
  issuer: TestIssuer;
  close(): Promise<void>;
}

/** Production wiring as src/server.ts assembles it, with any Connect option laid over it. */
export async function startReportApp(logSink: LogSink, connect: Partial<ConnectOptions> = {}): Promise<ReportApp> {
  const issuer = await makeIssuer();
  const config = resolveAuthConfig({
    OIDC_ISSUER: issuer.issuer,
    OIDC_AUDIENCE: issuer.audience,
    OIDC_JWKS_URI: 'https://auth.test.invalid/jwks',
    COORDINATOR_PUBLIC_ORIGIN: TEST_ORIGIN,
  });
  const app = buildApp({
    db: unusedPool,
    logLevel: 'info',
    logSink,
    auth: {
      config,
      devices: memoryDevices(),
      signIns: memorySignIns(),
      verifyAccessToken: createAccessTokenVerifier({
        jwks: issuer.jwks,
        issuer: issuer.issuer,
        audience: issuer.audience,
        algorithms: config.oidcAlgorithms,
      }),
    },
    compare: { ...productionConnectOptions(unusedPool, {}), ...connect, initSigning: false },
  });
  await app.ready();
  return { app, issuer, close: () => app.close() };
}

export interface SendOptions {
  binary?: boolean;
  headers?: Record<string, string>;
  /** Sign the proof for this URL instead (a proof that does not match the request). */
  proofUrl?: string;
}

/** One enrolled device of one account. Every token, proof and nonce it sent is kept in `secrets`. */
export class ReportCaller {
  nonce: string | undefined;
  readonly secrets: string[] = [];

  private constructor(
    private readonly harness: ReportApp,
    readonly key: DeviceKey,
    readonly token: string,
    readonly userId: string,
    readonly deviceId: string,
  ) {
    this.secrets.push(token, userId, deviceId, key.jkt);
  }

  static async enrol(harness: ReportApp, userId: string = randomUUID()): Promise<ReportCaller> {
    const key = await makeDeviceKey();
    const token = await harness.issuer.mint({ sub: userId });
    let nonce: string | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/auth/devices',
        headers: {
          authorization: `DPoP ${token}`,
          dpop: await makeProof(key, { htm: 'POST', htu: `${TEST_ORIGIN}/auth/devices`, accessToken: token, ...(nonce !== undefined ? { nonce } : {}) }),
        },
        payload: {},
      });
      nonce = res.headers['dpop-nonce'] as string;
      if (res.statusCode === 201 || res.statusCode === 200) {
        const caller = new ReportCaller(harness, key, token, userId, (res.json() as { deviceId: string }).deviceId);
        caller.nonce = nonce;
        return caller;
      }
    }
    throw new Error('enrolment failed');
  }

  /** The headers of one signed JSON call to `url`, for a test that sends it over a socket itself. */
  async signed(url: string): Promise<Record<string, string>> {
    const proof = await makeProof(this.key, { htm: 'POST', htu: `${TEST_ORIGIN}${url}`, accessToken: this.token, ...(this.nonce !== undefined ? { nonce: this.nonce } : {}) });
    return { 'content-type': 'application/json', 'connect-protocol-version': '1', authorization: `DPoP ${this.token}`, dpop: proof };
  }

  /** A signed call to `url` (Submit by default). Retries once when the server asks for a nonce. */
  async send(body: string | Buffer, options: SendOptions = {}, url: string = SUBMIT_PATH): Promise<LightMyRequestResponse> {
    let res: LightMyRequestResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const proof = await makeProof(this.key, {
        htm: 'POST',
        htu: `${TEST_ORIGIN}${options.proofUrl ?? url}`,
        accessToken: this.token,
        ...(this.nonce !== undefined ? { nonce: this.nonce } : {}),
      });
      this.secrets.push(proof);
      res = await this.harness.app.inject({
        method: 'POST',
        url,
        headers: {
          ...(options.headers ?? {}),
          'content-type': options.binary === true ? 'application/proto' : 'application/json',
          'connect-protocol-version': '1',
          authorization: `DPoP ${this.token}`,
          dpop: proof,
        },
        payload: body,
      });
      this.nonce = (res.headers['dpop-nonce'] as string | undefined) ?? this.nonce;
      if (this.nonce !== undefined) this.secrets.push(this.nonce);
      const challenge = String(res.headers['www-authenticate'] ?? '');
      if (!(res.statusCode === 401 && challenge.includes('use_dpop_nonce'))) break;
    }
    return res!;
  }
}

/** The Connect error code and message of a JSON error body, or nulls. */
export function connectError(res: LightMyRequestResponse): { code: string | null; message: string | null } {
  try {
    const body = JSON.parse(res.body) as { code?: unknown; message?: unknown };
    return { code: typeof body.code === 'string' ? body.code : null, message: typeof body.message === 'string' ? body.message : null };
  } catch {
    return { code: null, message: null };
  }
}
