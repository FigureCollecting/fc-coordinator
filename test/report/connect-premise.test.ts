// What ReportService's registration relies on in Connect itself (connect 2.2.0 through
// connect-fastify): per-service options override the registration's for that service alone, and a
// requestGate reads the registration's contextValues and runs before the body is read or decoded.
import { create, toJsonString } from '@bufbuild/protobuf';
import { Code, ConnectError, createContextKey, createContextValues } from '@connectrpc/connect';
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify';
import { PushResponseSchema, ReportService, SubmitResponseSchema, SyncService } from '@figurecollecting/fc-api-contract';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const kDevice = createContextKey<string | null>(null);
const seen: { gate: (string | null)[]; submit: number; push: number; closed: boolean } = { gate: [], submit: 0, push: 0, closed: false };
let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(fastifyConnectPlugin, {
    routes: (router) => {
      router.service(
        SyncService,
        {
          push: () => {
            seen.push += 1;
            return create(PushResponseSchema, {});
          },
        },
      );
      router.service(
        ReportService,
        {
          submit: () => {
            seen.submit += 1;
            return create(SubmitResponseSchema, {});
          },
        },
        {
          readMaxBytes: 16 * 1024,
          jsonOptions: { ignoreUnknownFields: false },
          requestGate: (ctx) => {
            seen.gate.push(ctx.values.get(kDevice));
            if (seen.closed) throw new ConnectError('limited', Code.ResourceExhausted);
          },
        },
      );
    },
    contextValues: () => createContextValues().set(kDevice, 'device-1'),
    readMaxBytes: 1024 * 1024,
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const post = (path: string, payload: string) =>
  app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, payload });
const SUBMIT = '/coordinator.v1.ReportService/Submit';
const PUSH = '/coordinator.v1.SyncService/Push';
const codeOf = (body: string) => (JSON.parse(body) as { code?: string }).code;

describe('Connect 2.2.0 premise for ReportService', () => {
  it('runs the gate with the registration contextValues', async () => {
    seen.gate.length = 0;
    const res = await post(SUBMIT, toJsonString(SubmitResponseSchema, create(SubmitResponseSchema, {})));
    expect(res.statusCode).toBe(200);
    expect(seen.gate).toEqual(['device-1']);
  });

  it('runs the gate before the body is decoded: a refused call with a malformed body answers the gate code', async () => {
    seen.closed = true;
    const before = seen.submit;
    try {
      const res = await post(SUBMIT, '{not json');
      expect(res.statusCode).toBe(429);
      expect(codeOf(res.body)).toBe('resource_exhausted');
      expect(seen.submit).toBe(before);
    } finally {
      seen.closed = false;
    }
  });

  it('applies the per-service readMaxBytes to ReportService only', async () => {
    const big = JSON.stringify({ report: { reportId: 'x'.repeat(17 * 1024) } });
    const report = await post(SUBMIT, big);
    expect(codeOf(report.body)).toBe('resource_exhausted');
    const push = await post(PUSH, JSON.stringify({ clientId: 'x'.repeat(17 * 1024) }));
    expect(push.statusCode).toBe(200);
  });

  it('applies the per-service ignoreUnknownFields false to ReportService only', async () => {
    const report = await post(SUBMIT, JSON.stringify({ report: {}, extra: 1 }));
    expect(codeOf(report.body)).toBe('invalid_argument');
    const push = await post(PUSH, JSON.stringify({ extra: 1 }));
    expect(push.statusCode).toBe(200);
  });
});
