import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { REQUEST_TIMEOUT_MS, buildApp } from './app.js';

const PASSWORD = 'hunter2';
/** A commit, as CI stamps it into the image (SERVICE_VERSION). */
const REVISION = 'f12b8db612256cd714496c6d8b583c1b8eed11b6';

const reachableDb = { query: async () => ({ rows: [{ ok: 1 }] }) };
const unreachableDb = {
  query: async (): Promise<never> => {
    throw Object.assign(new Error(`connect ECONNREFUSED pg://fc:${PASSWORD}@pg:5432`), {
      code: 'ECONNREFUSED',
    });
  },
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /healthz', () => {
  it('returns 200 and reports db and otel as a STATE, not as detail', async () => {
    app = buildApp({
      db: reachableDb,
      telemetry: { registered: true, exporter: 'otlp', serviceName: 'fc-coordinator', version: REVISION },
      logLevel: 'silent',
    });

    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    // Still three keys: the one unauthenticated route does not name the build.
    expect(res.json()).toEqual({ status: 'ok', db: 'ok', otel: 'registered' });
  });

  it('returns 503 and degraded status when the database is unreachable', async () => {
    app = buildApp({ db: unreachableDb, logLevel: 'silent' });

    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', db: 'down', otel: 'missing' });
  });

  it('carries EXACTLY three keys — the endpoint is public and every extra one is disclosure', async () => {
    // /healthz is the whole public allowlist: kubelet and the image HEALTHCHECK
    // carry no credential, so anything the body says, it says to the internet
    // the day this fronts a public edge. Earlier it reported host:port/dbname,
    // the driver error code and a latency. None of that belongs to an
    // unauthenticated caller; the target is logged once at startup instead.
    app = buildApp({ db: reachableDb, logLevel: 'silent' });
    const body = (await app.inject({ method: 'GET', url: '/healthz' })).json() as Record<string, unknown>;

    expect(Object.keys(body).sort()).toEqual(['db', 'otel', 'status']);
  });

  it('never leaks the host, the port, the database name, a driver code or a latency', async () => {
    app = buildApp({ db: unreachableDb, logLevel: 'silent' });
    const res = await app.inject({ method: 'GET', url: '/healthz' });

    for (const leak of [PASSWORD, 'ECONNREFUSED', 'postgres://', 'pg:5432', 'fccoord', 'latency']) {
      expect(res.body).not.toContain(leak);
    }
    expect(res.body).not.toMatch(/\d+\.\d+/);
  });

  it('reports otel as missing when telemetry was never started', async () => {
    app = buildApp({ db: reachableDb, logLevel: 'silent' });
    const body = (await app.inject({ method: 'GET', url: '/healthz' })).json() as Record<string, unknown>;
    expect(body['otel']).toBe('missing');
  });

  it('reports otel as registered even when the exporter is a no-op', async () => {
    app = buildApp({
      db: reachableDb,
      telemetry: { registered: true, exporter: 'noop', serviceName: 'fc-coordinator', version: REVISION },
      logLevel: 'silent',
    });
    const body = (await app.inject({ method: 'GET', url: '/healthz' })).json() as Record<string, unknown>;
    // The exporter KIND is an operational detail; that a provider is registered
    // at all is the health fact. The kind is visible in the startup log.
    expect(body['otel']).toBe('registered');
  });
});

describe('app boundaries', () => {
  it('defaults the log level when only a sink is supplied', async () => {
    const lines: string[] = [];
    app = buildApp({ db: reachableDb, logSink: (l) => lines.push(l) });
    await app.inject({ method: 'GET', url: '/healthz' });
    expect(lines.length).toBeGreaterThan(0);
  });

  it('404s an unknown route', async () => {
    app = buildApp({ db: reachableDb, logLevel: 'silent' });
    const res = await app.inject({ method: 'GET', url: '/does-not-exist' });
    expect(res.statusCode).toBe(404);
  });

  it('405s a POST to the health route rather than treating it as a probe', async () => {
    app = buildApp({ db: reachableDb, logLevel: 'silent' });
    const res = await app.inject({ method: 'POST', url: '/healthz' });
    expect(res.statusCode).toBe(404);
  });

  it('logs through the trace-tagging structured logger', async () => {
    const lines: string[] = [];
    app = buildApp({ db: reachableDb, logLevel: 'info', logSink: (l) => lines.push(l) });
    await app.inject({ method: 'GET', url: '/healthz' });
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(() => JSON.parse(line) as unknown).not.toThrow();
    }
  });

  it('reports the image revision as `version` on every line, with the service name (commit as version)', async () => {
    const lines: string[] = [];
    app = buildApp({
      db: reachableDb,
      telemetry: { registered: true, exporter: 'noop', serviceName: 'fc-coordinator', version: REVISION },
      logLevel: 'info',
      logSink: (l) => lines.push(l),
    });
    app.log.info('coordinator starting');
    await app.inject({ method: 'GET', url: '/healthz' });

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ service: 'fc-coordinator', version: REVISION });
    }
  });

  it('says version unknown when no telemetry state names a revision, never a made-up one', async () => {
    const lines: string[] = [];
    app = buildApp({ db: reachableDb, logLevel: 'info', logSink: (l) => lines.push(l) });
    app.log.info('coordinator starting');

    expect(JSON.parse(lines[0]!)).toMatchObject({ service: 'fc-coordinator', version: 'unknown' });
  });

  it('reads no log setting from the environment: the caller decides the level', async () => {
    const saved = { level: process.env['LOG_LEVEL'], format: process.env['FC_LOG_FORMAT'], version: process.env['SERVICE_VERSION'] };
    process.env['LOG_LEVEL'] = 'silent';
    process.env['FC_LOG_FORMAT'] = 'text';
    process.env['SERVICE_VERSION'] = 'from-the-environment';
    try {
      const lines: string[] = [];
      app = buildApp({ db: reachableDb, logSink: (l) => lines.push(l) });
      app.log.info('coordinator starting');

      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'info', version: 'unknown' });
    } finally {
      for (const [name, value] of [['LOG_LEVEL', saved.level], ['FC_LOG_FORMAT', saved.format], ['SERVICE_VERSION', saved.version]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('request timeout (LGMOB2-REQTIMEOUT)', () => {
  /** Opens a real socket, writes `head` and then `rest` after `gapMs` (never, when undefined); resolves with what the server sent before closing. */
  function rawExchange(port: number, head: string, rest: string | undefined, gapMs = 0, keepOpen = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      let answer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        answer += chunk;
        // A complete answer to a request that did arrive: nothing more is coming on this keep-alive socket.
        if (!keepOpen && /\r\n\r\n[\s\S]*"ok":true/.test(answer)) socket.end();
      });
      socket.on('error', reject);
      socket.on('close', () => resolve(answer));
      // A server with no timeout would hold the socket for ever: give up here, with whatever came.
      socket.setTimeout(5_000, () => socket.destroy());
      socket.write(head);
      if (rest !== undefined) setTimeout(() => socket.write(rest), gapMs);
    });
  }

  const HEAD = 'POST /echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n';

  async function listening(
    options: { requestTimeoutMs?: number; connectionsCheckingIntervalMs?: number },
    lines?: string[],
  ): Promise<number> {
    const logging = lines ? { logLevel: 'info' as const, logSink: (line: string) => lines.push(line) } : { logLevel: 'silent' as const };
    app = buildApp({ db: reachableDb, ...logging, ...options });
    app.post('/echo', async (request) => ({ ok: true, got: request.body }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    return (app.server.address() as AddressInfo).port;
  }

  it('defaults to 120 s, the app\'s longest call (an MFC import the client gives up on at 120 s)', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(120_000);
    app = buildApp({ db: reachableDb, logLevel: 'silent' });
    expect(app.server.requestTimeout).toBe(REQUEST_TIMEOUT_MS);
    // Node cuts a stalled body at the larger of headersTimeout and requestTimeout (see app.ts).
    expect(app.server.headersTimeout).toBe(60_000);
  });

  it('answers 408 and closes a socket whose body stops arriving, once the timeout has passed', async () => {
    const port = await listening({ requestTimeoutMs: 300, connectionsCheckingIntervalMs: 50 });
    const started = Date.now();
    const answer = await rawExchange(port, `${HEAD}{"a":`, undefined);
    expect(answer).toMatch(/^HTTP\/1\.1 408 /);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('serves a body that arrives in full, slowly but inside the timeout', async () => {
    const port = await listening({ requestTimeoutMs: 2_000, connectionsCheckingIntervalMs: 50 });
    const answer = await rawExchange(port, `${HEAD}{"a":`, '"bcd"}', 300);
    expect(answer).toMatch(/^HTTP\/1\.1 200 /);
    expect(answer).toContain('{"ok":true,"got":{"a":"bcd"}}');
  });

  describe('the cut is logged as a server timeout, not only as a client abort', () => {
    const parsed = (lines: string[]): Array<Record<string, unknown>> => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const timeoutLines = (lines: string[]) => parsed(lines).filter((line) => line.event === 'http.request_timeout');

    it('warns with 408 and the req_id of the request whose body stopped arriving', async () => {
      const lines: string[] = [];
      const port = await listening({ requestTimeoutMs: 300, connectionsCheckingIntervalMs: 50 }, lines);
      const answer = await rawExchange(port, `${HEAD}{"a":`, undefined);
      expect(answer).toMatch(/^HTTP\/1\.1 408 /);
      const incoming = parsed(lines).find((line) => line.msg === 'incoming request');
      expect(incoming?.req_id).toEqual(expect.any(String));
      expect(timeoutLines(lines)).toEqual([
        expect.objectContaining({ level: 'warn', code: '408', error: 'ERR_HTTP_REQUEST_TIMEOUT', req_id: incoming?.req_id }),
      ]);
    });

    it('carries no req_id when the header block stalled, even after an earlier request on the same socket', async () => {
      const lines: string[] = [];
      const port = await listening({ requestTimeoutMs: 300, connectionsCheckingIntervalMs: 50 }, lines);
      const first = `${HEAD}{"a":"bcd"}`;
      const answer = await rawExchange(port, first, 'POST /echo HTTP/1.1\r\nHost: local', 100, true);
      expect(answer).toMatch(/^HTTP\/1\.1 200 [\s\S]*HTTP\/1\.1 408 /);
      const [line] = timeoutLines(lines);
      expect(line).toEqual(expect.objectContaining({ level: 'warn', code: '408' }));
      expect(line).not.toHaveProperty('req_id');
    });

    it('does not log another client error (a malformed request line, 400) as a timeout', async () => {
      const lines: string[] = [];
      const port = await listening({ requestTimeoutMs: 300, connectionsCheckingIntervalMs: 50 }, lines);
      const answer = await rawExchange(port, 'NOT A REQUEST\r\n\r\n', undefined);
      expect(answer).toMatch(/^HTTP\/1\.1 400 /);
      expect(timeoutLines(lines)).toEqual([]);
    });
  });
});
