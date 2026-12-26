// The real Fastify app with the OIDC + DPoP edge and SyncService on a real database, plus a
// caller that signs every request the way fc-mobile will: a fresh proof per call, the latest
// DPoP-Nonce, and one retry when the server asks for a nonce.
import { randomUUID } from 'node:crypto';
import {
  create,
  fromBinary,
  fromJsonString,
  toBinary,
  toJsonString,
  type DescMessage,
  type MessageInitShape,
  type MessageShape,
} from '@bufbuild/protobuf';
import {
  DeltaRequestSchema,
  DeltaResponseSchema,
  GetProductsRequestSchema,
  GetProductsResponseSchema,
  ImportMfcExportRequestSchema,
  ImportMfcExportResponseSchema,
  PushRequestSchema,
  PushResponseSchema,
  StatusRequestSchema,
  StatusResponseSchema,
  type DeltaResponse,
  type GetProductsResponse,
  type ImportMfcExportResponse,
  type PushResponse,
  type StatusResponse,
} from '@figurecollecting/fc-api-contract';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../../src/app.js';
import { resolveAuthConfig } from '../../src/auth/config.js';
import { createAccessTokenVerifier } from '../../src/auth/oidc.js';
import { createDeviceStore } from '../../src/auth/plugin.js';
import { createSignInStore } from '../../src/db/signIns.js';
import { productionConnectOptions, type ConnectOptions } from '../../src/connect/register.js';
import type { LogSink } from '../../src/platform/logger.js';
import type { KeyedSerialiser } from '../../src/sync/serialise.js';
import type { HoldPolicy } from '../../src/sync/service.js';
import { makeDeviceKey, makeIssuer, makeProof, TEST_ORIGIN, type DeviceKey, type TestIssuer } from './auth.js';

export const SYNC_SERVICE_PATH = '/coordinator.v1.SyncService';
export const IMPORT_PATH = '/coordinator.v1.ImportService/ImportMfcExport';
export const GET_PRODUCTS_PATH = '/coordinator.v1.CatalogService/GetProducts';

export interface SyncApp {
  app: FastifyInstance;
  issuer: TestIssuer;
  close(): Promise<void>;
}

/**
 * Production wiring, as src/server.ts assembles it, minus the spine. Pass the issuer of a running
 * app to start a second replica on the same database that accepts the same tokens, a Push queue
 * to watch it, a hold policy to stand in for the import's (import.proto HELD), any Connect
 * option to lay over production's (the import's spine and key), and a sink to read the app's info
 * log (silent without one).
 */
export async function startSyncApp(
  db: pg.Pool,
  sharedIssuer?: TestIssuer,
  writers?: KeyedSerialiser,
  holds?: HoldPolicy,
  connect: Partial<ConnectOptions> = {},
  logSink?: LogSink,
): Promise<SyncApp> {
  const issuer = sharedIssuer ?? (await makeIssuer());
  const config = resolveAuthConfig({
    OIDC_ISSUER: issuer.issuer,
    OIDC_AUDIENCE: issuer.audience,
    OIDC_JWKS_URI: 'https://auth.test.invalid/jwks',
    COORDINATOR_PUBLIC_ORIGIN: TEST_ORIGIN,
  });
  const app = buildApp({
    db,
    ...(logSink !== undefined ? { logLevel: 'info' as const, logSink } : { logLevel: 'silent' as const }),
    auth: {
      config,
      devices: createDeviceStore(db),
      signIns: createSignInStore(db),
      verifyAccessToken: createAccessTokenVerifier({
        jwks: issuer.jwks,
        issuer: issuer.issuer,
        audience: issuer.audience,
        algorithms: config.oidcAlgorithms,
      }),
    },
    compare: {
      ...productionConnectOptions(db, {}),
      ...(writers !== undefined || holds !== undefined ? { sync: { db, ...(writers !== undefined ? { writers } : {}), ...(holds !== undefined ? { holds } : {}) } } : {}),
      ...connect,
      initSigning: false,
    },
  });
  await app.ready();
  return { app, issuer, close: () => app.close() };
}

export type SyncMethod = 'Delta' | 'Push' | 'Status';

export type Rpc<T> =
  | { ok: true; message: T; raw: LightMyRequestResponse }
  | { ok: false; status: number; code: string; message: string; raw: LightMyRequestResponse };

/** One enrolled device of one user. */
export class SyncCaller {
  nonce: string | undefined;
  /** Sent on every call beside the DPoP headers: a traceparent, say. */
  headers: Record<string, string> = {};

  private constructor(
    private readonly app: FastifyInstance,
    readonly key: DeviceKey,
    readonly token: string,
    readonly userId: string,
    readonly deviceId: string,
  ) {}

  /** Enrol a new device key for `userId` (a fresh uuid by default). */
  static async enrol(harness: SyncApp, userId: string = randomUUID()): Promise<SyncCaller> {
    const key = await makeDeviceKey();
    const token = await harness.issuer.mint({ sub: userId });
    let nonce: string | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/auth/devices',
        headers: {
          authorization: `DPoP ${token}`,
          dpop: await makeProof(key, {
            htm: 'POST',
            htu: `${TEST_ORIGIN}/auth/devices`,
            accessToken: token,
            ...(nonce !== undefined ? { nonce } : {}),
          }),
        },
        payload: {},
      });
      nonce = res.headers['dpop-nonce'] as string;
      if (res.statusCode === 201 || res.statusCode === 200) {
        const caller = new SyncCaller(harness.app, key, token, userId, (res.json() as { deviceId: string }).deviceId);
        caller.nonce = nonce;
        return caller;
      }
    }
    throw new Error('enrolment failed');
  }

  /** A second device for the same user. */
  static async sibling(harness: SyncApp, of: SyncCaller): Promise<SyncCaller> {
    return SyncCaller.enrol(harness, of.userId);
  }

  /** This device and token, calling through another replica. */
  via(harness: SyncApp): SyncCaller {
    return new SyncCaller(harness.app, this.key, this.token, this.userId, this.deviceId);
  }

  /** Raw signed call. Retries once when the server asks for a nonce. */
  send(method: SyncMethod, body: string | Buffer, binary = false): Promise<LightMyRequestResponse> {
    return this.sendTo(`${SYNC_SERVICE_PATH}/${method}`, body, binary);
  }

  /** Raw signed call to any Connect path. */
  async sendTo(url: string, body: string | Buffer, binary = false): Promise<LightMyRequestResponse> {
    let res: LightMyRequestResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      res = await this.app.inject({
        method: 'POST',
        url,
        headers: {
          ...this.headers,
          'content-type': binary ? 'application/proto' : 'application/json',
          'connect-protocol-version': '1',
          authorization: `DPoP ${this.token}`,
          dpop: await makeProof(this.key, {
            htm: 'POST',
            htu: `${TEST_ORIGIN}${url}`,
            accessToken: this.token,
            ...(this.nonce !== undefined ? { nonce: this.nonce } : {}),
          }),
        },
        payload: body,
      });
      this.nonce = (res.headers['dpop-nonce'] as string | undefined) ?? this.nonce;
      const challenge = String(res.headers['www-authenticate'] ?? '');
      if (!(res.statusCode === 401 && challenge.includes('use_dpop_nonce'))) break;
    }
    return res!;
  }

  private async call<I extends DescMessage, O extends DescMessage>(
    method: SyncMethod | { url: string },
    input: I,
    output: O,
    init: MessageInitShape<I>,
  ): Promise<Rpc<MessageShape<O>>> {
    const body = toJsonString(input, create(input, init));
    const raw = typeof method === 'string' ? await this.send(method, body) : await this.sendTo(method.url, body);
    if (raw.statusCode === 200) return { ok: true, message: fromJsonString(output, raw.body), raw };
    const err = (raw.headers['content-type'] ?? '').toString().includes('json')
      ? (raw.json() as { code?: string; message?: string })
      : {};
    return { ok: false, status: raw.statusCode, code: err.code ?? '', message: err.message ?? '', raw };
  }

  delta(init: MessageInitShape<typeof DeltaRequestSchema> = {}): Promise<Rpc<DeltaResponse>> {
    return this.call('Delta', DeltaRequestSchema, DeltaResponseSchema, init);
  }

  push(init: MessageInitShape<typeof PushRequestSchema>): Promise<Rpc<PushResponse>> {
    return this.call('Push', PushRequestSchema, PushResponseSchema, init);
  }

  status(): Promise<Rpc<StatusResponse>> {
    return this.call('Status', StatusRequestSchema, StatusResponseSchema, {});
  }

  importMfcExport(init: MessageInitShape<typeof ImportMfcExportRequestSchema>): Promise<Rpc<ImportMfcExportResponse>> {
    return this.call({ url: IMPORT_PATH }, ImportMfcExportRequestSchema, ImportMfcExportResponseSchema, init);
  }

  getProducts(init: MessageInitShape<typeof GetProductsRequestSchema>): Promise<Rpc<GetProductsResponse>> {
    return this.call({ url: GET_PRODUCTS_PATH }, GetProductsRequestSchema, GetProductsResponseSchema, init);
  }

  /** Push over the binary protocol: the wire bytes are returned untouched. */
  async pushBinary(init: MessageInitShape<typeof PushRequestSchema>): Promise<{ bytes: Buffer; message: PushResponse }> {
    const raw = await this.send('Push', Buffer.from(toBinary(PushRequestSchema, create(PushRequestSchema, init))), true);
    if (raw.statusCode !== 200) throw new Error(`push failed: ${raw.statusCode} ${raw.body}`);
    return { bytes: raw.rawPayload, message: fromBinary(PushResponseSchema, raw.rawPayload) };
  }
}

/** Unwrap an Rpc or fail the test with the server's error. */
export function ok<T>(rpc: Rpc<T>): T {
  if (!rpc.ok) throw new Error(`rpc failed: ${rpc.status} ${rpc.code} ${rpc.message}`);
  return rpc.message;
}

/** A display block every user-facet payload carries. */
export const DISPLAY = { edited_at: '2026-09-26T09:15:00.250-05:00', tz: 'America/Chicago' } as const;
