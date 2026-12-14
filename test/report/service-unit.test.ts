// ReportService's handler and its de-duplication without the HTTP edge: the repeat window and its
// expiry on an injected clock, the identity check, and the line each outcome writes.
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, createClient, createContextValues } from '@connectrpc/connect';
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify';
import { createConnectTransport } from '@connectrpc/connect-node';
import Fastify from 'fastify';
import { ReportService, SubmitRequestSchema, type SubmitRequest } from '@figurecollecting/fc-api-contract';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { kCallerDevice, kCallerSubject } from '../../src/connect/identity.js';
import { createReportLimiter } from '../../src/report/limiter.js';
import { REJECTED_LINE, REPORT_LINE } from '../../src/report/reportLog.js';
import { createReportSeen, REPORT_SEEN_MAX_ENTRIES, REPORT_SEEN_TTL_MS } from '../../src/report/seen.js';
import { createReportRoutes, type ReportLog } from '../../src/report/service.js';
import { fromJson, type JsonValue } from '@bufbuild/protobuf';

const require = createRequire(import.meta.url);
const VECTORS = require('@figurecollecting/fc-api-contract/golden/report-vectors.json') as { now_ms: number; base: Record<string, JsonValue> };
const DAY = 24 * 60 * 60 * 1000;

describe('createReportSeen', () => {
  it('keeps an id for at least 16 days, and longer than a report stays valid (15 days back, 1 ahead)', () => {
    expect(REPORT_SEEN_TTL_MS).toBeGreaterThanOrEqual(16 * DAY);
    let now = 0;
    const seen = createReportSeen({ now: () => now });
    expect(seen.firstSighting('a1', 'R7K2M9QX4')).toBe(true);
    now += 16 * DAY;
    expect(seen.firstSighting('a1', 'R7K2M9QX4')).toBe(false);
    now = REPORT_SEEN_TTL_MS;
    expect(seen.firstSighting('a1', 'R7K2M9QX4')).toBe(false);
  });

  it('forgets an id once its window has passed (injected clock)', () => {
    let now = 0;
    const seen = createReportSeen({ now: () => now });
    seen.firstSighting('a1', 'R7K2M9QX4');
    now = REPORT_SEEN_TTL_MS + 1;
    expect(seen.firstSighting('a1', 'R7K2M9QX4')).toBe(true);
  });

  it('keys on the device and the id together', () => {
    const seen = createReportSeen({ now: () => 0 });
    expect(seen.firstSighting('d1', 'R7K2M9QX4')).toBe(true);
    expect(seen.firstSighting('d2', 'R7K2M9QX4')).toBe(true);
    expect(seen.firstSighting('d1', 'R7K2M9QX5')).toBe(true);
    expect(seen.firstSighting('d1', 'R7K2M9QX4')).toBe(false);
  });

  it('holds at most its cap, the oldest id going first (a second line for it is the only cost)', () => {
    expect(REPORT_SEEN_MAX_ENTRIES).toBeGreaterThanOrEqual(600 * 24 * 17);
    const seen = createReportSeen({ now: () => 0, maxEntries: 2 });
    seen.firstSighting('a1', 'R0000000A');
    seen.firstSighting('a1', 'R0000000B');
    seen.firstSighting('a1', 'R0000000C');
    expect(seen.firstSighting('a1', 'R0000000A')).toBe(true);
    expect(seen.firstSighting('a1', 'R0000000C')).toBe(false);
  });
});

describe('the Submit handler', () => {
  const written: [string, Record<string, unknown>, string][] = [];
  const log: ReportLog = (level, fields, message) => written.push([level, fields, message]);

  const apps: ReturnType<typeof Fastify>[] = [];
  afterAll(async () => {
    for (const app of apps) await app.close();
  });

  /** A client of the routes alone, mounted on a bare Fastify with a fixed identity. */
  async function client(identity: { sub: string | null; device: string | null }) {
    const app = Fastify({ logger: false });
    apps.push(app);
    await app.register(fastifyConnectPlugin, {
      routes: createReportRoutes({ log, now: () => VECTORS.now_ms, limiter: createReportLimiter() }),
      contextValues: () => createContextValues().set(kCallerSubject, identity.sub).set(kCallerDevice, identity.device),
    });
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    return createClient(ReportService, createConnectTransport({ baseUrl, httpVersion: '1.1' }));
  }
  const valid = (): SubmitRequest => fromJson(SubmitRequestSchema, { report: VECTORS.base });

  it('logs a first sighting once, answers a repeat OK without a line', async () => {
    written.length = 0;
    const c = await client({ sub: 'a1', device: 'd1' });
    await c.submit(valid());
    await c.submit(valid());
    expect(written.map(([level, , message]) => [level, message])).toEqual([['info', REPORT_LINE]]);
  });

  it('refuses an invalid report with the fixed message and a rejected line', async () => {
    written.length = 0;
    const c = await client({ sub: 'a1', device: 'd1' });
    const err = await c.submit(create(SubmitRequestSchema, {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.InvalidArgument);
    expect((err as ConnectError).rawMessage).toBe('invalid report');
    expect(written).toEqual([['warn', { report_rule: 'report.missing' }, REJECTED_LINE]]);
  });

  it('refuses a caller with no identity before anything is logged', async () => {
    written.length = 0;
    const c = await client({ sub: null, device: null });
    const err = await c.submit(valid()).catch((e: unknown) => e);
    expect((err as ConnectError).code).toBe(Code.Unauthenticated);
    expect(written).toEqual([]);
  });

  it('runs on its defaults: the wall clock, its own limiter and window, and no log', async () => {
    const app = Fastify({ logger: false });
    apps.push(app);
    await app.register(fastifyConnectPlugin, {
      routes: createReportRoutes(),
      contextValues: () => createContextValues().set(kCallerSubject, 'a1').set(kCallerDevice, 'd1'),
    });
    const c = createClient(ReportService, createConnectTransport({ baseUrl: await app.listen({ port: 0, host: '127.0.0.1' }), httpVersion: '1.1' }));
    const now = fromJson(SubmitRequestSchema, { report: { ...VECTORS.base, minute: Math.floor(Date.now() / 60_000) } });
    await expect(c.submit(now)).resolves.toBeDefined();
    // The report's minute is judged on the wall clock: the golden clock's minute is days off it.
    const stale = fromJson(SubmitRequestSchema, { report: { ...VECTORS.base, minute: Math.floor(Date.now() / 60_000) - 16 * 24 * 60 } });
    await expect(c.submit(stale)).rejects.toMatchObject({ code: Code.InvalidArgument });
  });
});

describe('createReportSeen on its defaults', () => {
  it('runs on the wall clock', () => {
    const seen = createReportSeen();
    expect(seen.firstSighting('a1', 'R7K2M9QX4')).toBe(true);
    expect(seen.firstSighting('a1', 'R7K2M9QX4')).toBe(false);
  });
});
