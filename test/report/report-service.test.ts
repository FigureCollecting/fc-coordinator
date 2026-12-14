// ReportService.Submit through the real app: the OIDC + DPoP edge, the production Connect
// registration (one more service, its own readMaxBytes, jsonOptions and requestGate) and the app's
// logger, over every golden vector of fc-api-contract 0.12.0 (report.proto, ON THE SERVER):
//   S1  a valid report writes exactly one client.report line, from the allow-listed keys only
//   S2  no account or device credential is on any line of the request
//   S3  a report the validator refuses: INVALID_ARGUMENT, one fixed message, one rejected line
//       with the rule id, and its bytes on no line, no span and not in the answer
//   S3b a body that does not decode: INVALID_ARGUMENT before the handler, its bytes on no line and
//       no span; Connect's own message names an unknown key back to the caller, and only to it
//   S4  unknown fields are refused, in JSON and in binary
//   S5  the body limit is ReportService's own: 17 KiB refused unread, plain or compressed
//   S6  a repeat of a report_id from one device is answered OK and logged once
//   S7  the device, account and global limits, and the limited answer a connect-web client reads
//   S8  the route is guarded like every other
//   S9  no input makes the handler throw
//   S10 every OK answer is an empty SubmitResponse
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { create, fromJson, fromJsonString, toBinary, type JsonValue } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { errorFromJson, validateResponse } from '@connectrpc/connect/protocol-connect';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import {
  REPORT_LOG_KEYS,
  SubmitRequestSchema,
  reportLogFields,
} from '@figurecollecting/fc-api-contract';
import fc from 'fast-check';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTelemetry, type Telemetry } from '../../src/platform/telemetry.js';
import { createReportLimiter, REPORT_LIMITS } from '../../src/report/limiter.js';
import { INVALID_REPORT_MESSAGE, LIMITED_LINE, REJECTED_LINE, REPORT_LINE, REPORT_LOG_FIELDS } from '../../src/report/reportLog.js';
import { REPORT_READ_MAX_BYTES } from '../../src/report/service.js';
import { connectError, ReportCaller, startReportApp, SUBMIT_PATH, type ReportApp } from '../helpers/reportApp.js';
import { LOGGER_FIELDS } from '../helpers/syncLog.js';

const require = createRequire(import.meta.url);

interface Vector {
  name: string;
  rule?: string;
  with?: Record<string, JsonValue | null>;
  omit_report?: boolean;
}
interface BinaryVector {
  name: string;
  rule?: string;
  hex: string;
}
const VECTORS = require('@figurecollecting/fc-api-contract/golden/report-vectors.json') as {
  now_ms: number;
  base: Record<string, JsonValue>;
  valid: Vector[];
  invalid: Vector[];
  binary: { valid: BinaryVector[]; invalid: BinaryVector[] };
};
const CANARIES = (
  require('@figurecollecting/fc-api-contract/golden/report-canaries.json') as { canaries: { name: string; value: string; repeat?: number }[] }
).canaries.map((c) => ({ name: c.name, value: c.value.repeat(c.repeat ?? 1) }));

/** Keeps every span it is handed. */
class CollectingExporter implements SpanExporter {
  readonly spans: ReadableSpan[] = [];
  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    this.spans.push(...spans);
    done({ code: ExportResultCode.SUCCESS });
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

const lines: string[] = [];
const exporter = new CollectingExporter();
let telemetry: Telemetry;
let h: ReportApp;
// The validator's clock (report.proto minute) and the de-duplication's, and the limiter's own, so a
// test can open fresh limit windows without moving the minute window.
let reportNow = VECTORS.now_ms;
let limiterNow = 0;
const openFreshLimits = () => {
  limiterNow += 2 * 24 * 60 * 60 * 1000;
};

beforeAll(async () => {
  telemetry = startTelemetry({ env: {}, serviceName: 'fc-coordinator-test', exporter });
  h = await startReportApp((line) => lines.push(line), {
    report: { now: () => reportNow, limiter: createReportLimiter({ now: () => limiterNow }) },
  });
});

afterAll(async () => {
  await h?.close();
  await telemetry?.shutdown();
  // The log-gateway fixture: every report line as the logger wrote it, one per row.
  const out = process.env['REPORT_LINES_OUT'];
  if (out !== undefined && out !== '') {
    const written = lines.filter((l) => (JSON.parse(l) as Line)['msg']?.toString().startsWith('client.report'));
    writeFileSync(out, `${written.join('\n')}\n`);
  }
});

type Line = Record<string, unknown>;
interface Seen {
  lines: Line[];
  text: string;
  spans: string;
}
/** Run `call` and return what it wrote: every log line and the exportable surface of every span. */
async function observe<T>(call: () => Promise<T>): Promise<{ result: T } & Seen> {
  const lineMark = lines.length;
  await telemetry.forceFlush();
  const spanMark = exporter.spans.length;
  const result = await call();
  await telemetry.forceFlush();
  const raw = lines.slice(lineMark);
  const spans = JSON.stringify(
    exporter.spans.slice(spanMark).map((s) => ({ name: s.name, attributes: s.attributes, status: s.status, events: s.events, links: s.links })),
  );
  return { result, lines: raw.map((l) => JSON.parse(l) as Line), text: raw.join('\n'), spans };
}

const reportLines = (seen: Seen) => seen.lines.filter((l) => typeof l['msg'] === 'string' && (l['msg'] as string).startsWith('client.report'));
const named = (seen: Seen, msg: string) => seen.lines.filter((l) => l['msg'] === msg);

/** The vector's report as proto JSON: `base` with the keys of `with` replaced, a null unsetting one. */
function reportOf(vector: Pick<Vector, 'with'>): Record<string, JsonValue> {
  const report: Record<string, JsonValue> = { ...VECTORS.base };
  for (const [key, value] of Object.entries(vector.with ?? {})) {
    if (value === null) delete report[key];
    else report[key] = value;
  }
  return report;
}
const bodyOf = (vector: Vector) => JSON.stringify(vector.omit_report === true ? {} : { report: reportOf(vector) });

/** Every string a vector puts in a field, so a test can look for it where it must not be. */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return value.length >= 3 ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringsOf);
  return [];
}

function traceparent(): { traceId: string; header: string } {
  const traceId = randomBytes(16).toString('hex');
  return { traceId, header: `00-${traceId}-${randomBytes(8).toString('hex')}-01` };
}

function expectKeys(line: Line, allowed: Iterable<string>) {
  const ok = new Set([...LOGGER_FIELDS, ...allowed]);
  expect(Object.keys(line).filter((k) => !ok.has(k))).toEqual([]);
}

/** S2: no credential the caller sent, nor its account or device id, on any line or span. */
function expectNoCredentials(seen: Seen, caller: ReportCaller) {
  for (const secret of caller.secrets) {
    expect(seen.text.includes(secret), 'a credential on a line').toBe(false);
    expect(seen.spans.includes(secret), 'a credential on a span').toBe(false);
  }
}

const ACCEPTED_KEYS = REPORT_LOG_KEYS.filter((k) => k !== 'report_rule' && k !== 'report_limit');

async function send(body: string | Buffer, options: { binary?: boolean; headers?: Record<string, string> } = {}) {
  openFreshLimits();
  const caller = await ReportCaller.enrol(h);
  const seen = await observe(() => caller.send(body, options));
  return { caller, res: seen.result, seen };
}

describe('the allow-list', () => {
  it('is the 15 frozen report keys of the contract', () => {
    expect([...REPORT_LOG_FIELDS]).toEqual([...REPORT_LOG_KEYS]);
  });
});

describe('S1 S2 S10: a valid report', () => {
  for (const vector of VECTORS.valid) {
    for (const binary of [false, true]) {
      it(`${vector.name} (${binary ? 'binary' : 'JSON'}): one client.report line, the allow-listed keys, an empty answer`, async () => {
        const json = bodyOf(vector);
        const request = fromJsonString(SubmitRequestSchema, json);
        const trace = traceparent();
        const { caller, res, seen } = await send(binary ? Buffer.from(toBinary(SubmitRequestSchema, request)) : json, {
          binary,
          headers: { traceparent: trace.header },
        });
        expect(res.statusCode).toBe(200);
        // S10
        if (binary) expect(res.rawPayload.length).toBe(0);
        else expect(res.body).toBe('{}');
        // S1
        const written = reportLines(seen);
        expect(written).toHaveLength(1);
        expect(written[0]!['msg']).toBe(REPORT_LINE);
        expect(written[0]!['trace_id']).toBe(trace.traceId);
        expectKeys(written[0]!, ACCEPTED_KEYS);
        const fields = reportLogFields(request.report!);
        for (const key of ACCEPTED_KEYS) expect(written[0]![key], key).toStrictEqual(fields[key as keyof typeof fields]);
        // S2
        expectNoCredentials(seen, caller);
      });
    }
  }

  it('the binary golden body: one line, an empty answer', async () => {
    const { res, seen } = await send(Buffer.from(VECTORS.binary.valid[0]!.hex, 'hex'), { binary: true });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.length).toBe(0);
    expect(named(seen, REPORT_LINE)).toHaveLength(1);
  });
});

describe('S3 S2: a report the validator refuses', () => {
  const expectRejected = (res: LightMyRequestResponse, seen: Seen, rule: string, bytes: string[]) => {
    expect(res.statusCode).toBe(400);
    expect(connectError(res)).toEqual({ code: 'invalid_argument', message: INVALID_REPORT_MESSAGE });
    expect(named(seen, REPORT_LINE)).toHaveLength(0);
    const rejected = named(seen, REJECTED_LINE);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!['report_rule']).toBe(rule);
    expect(rejected[0]!['level']).toBe('warn');
    expectKeys(rejected[0]!, ['report_rule']);
    for (const b of bytes) {
      expect(res.body.includes(b), `answer carries ${b}`).toBe(false);
      expect(seen.text.includes(b), `a line carries ${b}`).toBe(false);
      expect(seen.spans.includes(b), `a span carries ${b}`).toBe(false);
    }
  };

  for (const vector of VECTORS.invalid) {
    it(`${vector.name}: INVALID_ARGUMENT, the fixed message, one ${vector.rule} line`, async () => {
      const { caller, res, seen } = await send(bodyOf(vector));
      expectRejected(res, seen, vector.rule!, stringsOf(vector.with).filter((s) => !JSON.stringify(VECTORS.base).includes(s)));
      expectNoCredentials(seen, caller);
    });
  }

  // S4, binary half: an unknown field is kept in $unknown by the binary decoder and refused by the validator.
  for (const vector of VECTORS.binary.invalid) {
    it(`binary ${vector.name}: INVALID_ARGUMENT, the fixed message, the email nowhere`, async () => {
      const { res, seen } = await send(Buffer.from(vector.hex, 'hex'), { binary: true });
      expectRejected(res, seen, vector.rule!, ['collector@example.com', 'collector']);
    });
  }

  for (const canary of CANARIES) {
    for (const [field, place] of [
      ['reportId', (v: string) => ({ reportId: v })],
      ['buildId', (v: string) => ({ buildId: v })],
      ['traces', (v: string) => ({ traces: [v] })],
      ['frames.asset', (v: string) => ({ frames: [{ asset: v, line: 1, col: 1 }] })],
    ] as const) {
      it(`canary ${canary.name} in ${field}: refused, on no line, no span, not in the answer`, async () => {
        const { res, seen } = await send(JSON.stringify({ report: reportOf({ with: place(canary.value) }) }));
        expect(res.statusCode).toBe(400);
        expect(connectError(res).message).toBe(INVALID_REPORT_MESSAGE);
        expect(named(seen, REJECTED_LINE)).toHaveLength(1);
        expect(res.body.includes(canary.value)).toBe(false);
        expect(seen.text.includes(canary.value)).toBe(false);
        expect(seen.spans.includes(canary.value)).toBe(false);
      });
    }
  }
});

/** Bodies Connect refuses while decoding, each with the bytes that must reach no line and no span. */
const DECODE_STAGE: { name: string; body: string; bytes: string }[] = [
  { name: 'an enum by an unknown name', body: JSON.stringify({ report: { ...VECTORS.base, kind: 'REPORT_KIND_collector@example.com' } }), bytes: 'collector@example.com' },
  { name: 'an unknown JSON key', body: JSON.stringify({ report: { ...VECTORS.base, 'rem wedding': 1 } }), bytes: 'rem wedding' },
  { name: 'an unknown key on the request', body: JSON.stringify({ report: VECTORS.base, note: 'Hatsune Miku 1/7 Scale Figure' }), bytes: 'note' },
  { name: 'malformed JSON', body: '{"report": {"reportId": "4549660123456"', bytes: '4549660123456' },
  { name: 'a string for a number', body: JSON.stringify({ report: { ...VECTORS.base, minute: '/figure/123?q=x' } }), bytes: '/figure/123?q=x' },
  { name: 'a string for a bool', body: JSON.stringify({ report: { ...VECTORS.base, online: 'rem wedding' } }), bytes: 'rem wedding' },
  { name: 'a string for a list', body: JSON.stringify({ report: { ...VECTORS.base, frames: '初音ミク 1/7スケール フィギュア' } }), bytes: '初音ミク' },
  { name: 'a canary as an enum number', body: JSON.stringify({ report: { ...VECTORS.base, device: 4549660123456 } }), bytes: '4549660123456' },
];

describe('S3b S4: a body Connect refuses while decoding', () => {
  for (const input of DECODE_STAGE) {
    it(`${input.name}: INVALID_ARGUMENT, no client.report line of any kind, the bytes on no line and no span`, async () => {
      const { caller, res, seen } = await send(input.body);
      expect(res.statusCode).toBe(400);
      expect(connectError(res).code).toBe('invalid_argument');
      // The handler writes a line on every path but a repeat: none at all means it never ran.
      expect(reportLines(seen)).toEqual([]);
      expect(seen.text.includes(input.bytes)).toBe(false);
      expect(seen.spans.includes(input.bytes)).toBe(false);
      expectNoCredentials(seen, caller);
    });
  }

  it('an unknown JSON key: Connect names the key back to the caller, and no line or span carries it', async () => {
    const { res, seen } = await send(JSON.stringify({ report: VECTORS.base, note: 1 }));
    expect(connectError(res).code).toBe('invalid_argument');
    expect(connectError(res).message).toContain('key "note" is unknown');
    expect(seen.text.includes('note')).toBe(false);
    expect(seen.spans.includes('note')).toBe(false);
  });
});

describe('S5: the body limit is ReportService’s own', () => {
  it('refuses a 17 KiB report unread, while a 17 KiB Push on the same registration is read', async () => {
    const big = JSON.stringify({ report: { ...VECTORS.base, buildId: 'x'.repeat(17 * 1024) } });
    expect(Buffer.byteLength(big)).toBeGreaterThan(REPORT_READ_MAX_BYTES);
    const { res, seen } = await send(big);
    expect(connectError(res).code).toBe('resource_exhausted');
    expect(reportLines(seen)).toEqual([]);

    openFreshLimits();
    const caller = await ReportCaller.enrol(h);
    const push = await caller.send(JSON.stringify({ clientId: 'x'.repeat(17 * 1024) }), {}, '/coordinator.v1.SyncService/Push');
    // Read and decoded: Push's own client_id check answers, not the size limit.
    expect(connectError(push).code).toBe('invalid_argument');
  });

  it('refuses a 10 MB report gzipped under 16 KiB, after decompression', async () => {
    const body = JSON.stringify({ report: { ...VECTORS.base, buildId: ' '.repeat(10 * 1024 * 1024) } });
    const zipped = gzipSync(body);
    expect(zipped.length).toBeLessThan(REPORT_READ_MAX_BYTES);
    const { res, seen } = await send(zipped, { headers: { 'content-encoding': 'gzip' } });
    expect(connectError(res).code).toBe('resource_exhausted');
    expect(reportLines(seen)).toEqual([]);
  });
});

describe('S6: a repeated report_id', () => {
  const body = (reportId: string, minute: number) => JSON.stringify({ report: { ...VECTORS.base, reportId, minute } });
  const minuteNow = () => Math.floor(reportNow / 60_000);

  it('from one device: two OKs, one line; from a second account: its own line', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    const first = await observe(() => a.send(body('RREPEAT01', minuteNow())));
    const again = await observe(() => a.send(body('RREPEAT01', minuteNow())));
    expect([first.result.statusCode, again.result.statusCode]).toEqual([200, 200]);
    expect(again.result.body).toBe('{}');
    expect(named(first, REPORT_LINE)).toHaveLength(1);
    expect(reportLines(again)).toEqual([]);

    const b = await ReportCaller.enrol(h);
    const other = await observe(() => b.send(body('RREPEAT01', minuteNow())));
    expect(other.result.statusCode).toBe(200);
    expect(named(other, REPORT_LINE)).toHaveLength(1);
  });

  it('keys on the device: a second device of the same account is a separate entry', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    const sibling = await ReportCaller.enrol(h, a.userId);
    await a.send(body('RREPEAT02', minuteNow()));
    const other = await observe(() => sibling.send(body('RREPEAT02', minuteNow())));
    expect(other.result.statusCode).toBe(200);
    expect(named(other, REPORT_LINE)).toHaveLength(1);
    // And the first device's repeat is still a repeat.
    const again = await observe(() => a.send(body('RREPEAT02', minuteNow())));
    expect(reportLines(again)).toEqual([]);
  });

  it('is still a repeat 16 days later, as long as the report itself is valid (minute 1 day ahead)', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    const start = reportNow;
    try {
      const minute = minuteNow() + 24 * 60;
      await a.send(body('RREPEAT03', minute));
      reportNow = start + 16 * 24 * 60 * 60 * 1000;
      openFreshLimits();
      const again = await observe(() => a.send(body('RREPEAT03', minute)));
      expect(again.result.statusCode).toBe(200);
      expect(reportLines(again)).toEqual([]);
    } finally {
      reportNow = start;
    }
  });

  it('is still a repeat at the last moment the report is valid (minute 1 day ahead, 16 days + 59.999 s later)', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    const start = reportNow;
    try {
      // On a minute boundary, so the report's minute window ends exactly 16 days + 59.999 s after the send.
      reportNow = Math.floor(start / 60_000) * 60_000;
      const minute = minuteNow() + 24 * 60;
      expect((await a.send(body('RREPEAT05', minute))).statusCode).toBe(200);
      reportNow = (minute + 15 * 24 * 60) * 60_000 + 59_999;
      openFreshLimits();
      const again = await observe(() => a.send(body('RREPEAT05', minute)));
      expect(again.result.statusCode).toBe(200);
      expect(reportLines(again)).toEqual([]);
    } finally {
      reportNow = start;
    }
  });

  it('is never deduplicated on a rejected report: each refusal writes its own line', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    const bad = JSON.stringify({ report: { ...VECTORS.base, reportId: 'RREPEAT04', buildId: 'nope' } });
    const one = await observe(() => a.send(bad));
    const two = await observe(() => a.send(bad));
    expect(named(one, REJECTED_LINE)).toHaveLength(1);
    expect(named(two, REJECTED_LINE)).toHaveLength(1);
    // A rejected report is not recorded, so the same id sent valid is a first sighting.
    const good = await observe(() => a.send(body('RREPEAT04', minuteNow())));
    expect(named(good, REPORT_LINE)).toHaveLength(1);
  });
});

describe('S7: the limits', () => {
  const body = () => JSON.stringify({ report: { ...VECTORS.base, minute: Math.floor(reportNow / 60_000) } });
  const HOUR = 60 * 60 * 1000;

  const expectLimited = (seen: Seen & { result: LightMyRequestResponse }, limit: string) => {
    expect(seen.result.statusCode).toBe(429);
    expect(connectError(seen.result).code).toBe('resource_exhausted');
    const limited = named(seen, LIMITED_LINE);
    expect(limited).toHaveLength(1);
    expect(limited[0]!['report_limit']).toBe(limit);
    expectKeys(limited[0]!, ['report_limit']);
    // Written in the gate, before Connect's span: the request's HTTP span still tags it.
    expect(limited[0]!['trace_id']).toMatch(/^[0-9a-f]{32}$/);
    expect(reportLines(seen)).toHaveLength(1);
  };

  it('the numbers are 10 an hour a device, 30 a day an account, 600 an hour a pod', () => {
    expect(REPORT_LIMITS).toEqual({
      device: { max: 10, windowMs: HOUR },
      account: { max: 30, windowMs: 24 * HOUR },
      global: { max: 600, windowMs: HOUR },
    });
  });

  it('refuses the 11th call in an hour from one device, with one limited line and no credential on it', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    for (let i = 0; i < 10; i += 1) expect((await a.send(body())).statusCode).toBe(200);
    const eleventh = await observe(() => a.send(body()));
    expectLimited(eleventh, 'device');
    expectNoCredentials(eleventh, a);
    // An hour later the device may report again.
    limiterNow += HOUR + 1;
    expect((await a.send(body())).statusCode).toBe(200);
  });

  it('refuses the 31st call in a day from one account, whichever of its devices sends it', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    for (let hour = 0; hour < 3; hour += 1) {
      for (let i = 0; i < 10; i += 1) expect((await a.send(body())).statusCode).toBe(200);
      limiterNow += HOUR + 1;
    }
    const b = await ReportCaller.enrol(h, a.userId);
    const thirtyFirst = await observe(() => b.send(body()));
    expectLimited(thirtyFirst, 'account');
    expectNoCredentials(thirtyFirst, b);
    // Another account is not held back by it.
    const c = await ReportCaller.enrol(h);
    expect((await c.send(body())).statusCode).toBe(200);
  });

  it('refuses the 601st call in an hour from the whole pod', async () => {
    openFreshLimits();
    for (let n = 0; n < 60; n += 1) {
      const caller = await ReportCaller.enrol(h);
      for (let i = 0; i < 10; i += 1) expect((await caller.send(body())).statusCode).toBe(200);
    }
    const late = await ReportCaller.enrol(h);
    const six01 = await observe(() => late.send(body()));
    expectLimited(six01, 'global');
  });

  it('answers in a form a connect-web client reads as ResourceExhausted, not Unavailable', async () => {
    openFreshLimits();
    const a = await ReportCaller.enrol(h);
    for (let i = 0; i < 10; i += 1) await a.send(body());
    const res = await a.send(body());
    // The client's own steps (connect-web unary): validateResponse on status and headers, then
    // errorFromJson on the body it reads because the content type is JSON.
    const headers = new Headers(Object.entries(res.headers).map(([k, v]) => [k, String(v)]) as [string, string][]);
    const { isUnaryError, unaryError } = validateResponse('unary', false, res.statusCode, headers);
    expect(isUnaryError).toBe(true);
    const err = errorFromJson(JSON.parse(res.body) as JsonValue, headers, unaryError!);
    expect(err).toBeInstanceOf(ConnectError);
    expect(err.code).toBe(Code.ResourceExhausted);
  });
});

describe('the production options', () => {
  it('serve ReportService with no override: a report minted now is logged once', async () => {
    const own: string[] = [];
    const prod = await startReportApp((line) => own.push(line));
    try {
      const a = await ReportCaller.enrol(prod);
      const res = await a.send(JSON.stringify({ report: { ...VECTORS.base, minute: Math.floor(Date.now() / 60_000) } }));
      expect(res.statusCode).toBe(200);
      expect(own.map((l) => (JSON.parse(l) as Line)['msg']).filter((m) => m === REPORT_LINE)).toHaveLength(1);
    } finally {
      await prod.close();
    }
  });
});

describe('S8: the route is guarded', () => {
  it('is in the auth registry as guarded under every method connect-fastify serves', () => {
    const report = h.app.auth.routes.filter((r) => r.url === SUBMIT_PATH);
    expect(report.length).toBeGreaterThan(0);
    expect(report.every((r) => r.auth === 'guarded')).toBe(true);
  });

  it('refuses a call with no credentials, a proof for another URL, and a key that is not enrolled, before the handler', async () => {
    openFreshLimits();
    const json = bodyOf(VECTORS.valid[0]!);
    const none = await observe(() =>
      h.app.inject({ method: 'POST', url: SUBMIT_PATH, headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, payload: json }),
    );
    expect(none.result.statusCode).toBe(401);

    const a = await ReportCaller.enrol(h);
    const wrong = await observe(() => a.send(json, { proofUrl: '/coordinator.v1.SyncService/Push' }));
    expect(wrong.result.statusCode).toBe(401);

    // A real token for an account, with a proof from a key that account never enrolled.
    const stranger = await ReportCaller.enrol(h);
    const unenrolled = await observe(async () => {
      const { makeDeviceKey, makeProof, TEST_ORIGIN } = await import('../helpers/auth.js');
      const key = await makeDeviceKey();
      return h.app.inject({
        method: 'POST',
        url: SUBMIT_PATH,
        headers: {
          'content-type': 'application/json',
          'connect-protocol-version': '1',
          authorization: `DPoP ${stranger.token}`,
          dpop: await makeProof(key, { htm: 'POST', htu: `${TEST_ORIGIN}${SUBMIT_PATH}`, accessToken: stranger.token, ...(stranger.nonce !== undefined ? { nonce: stranger.nonce } : {}) }),
        },
        payload: json,
      });
    });
    expect(unenrolled.result.statusCode).toBe(401);
    for (const seen of [none, wrong, unenrolled]) expect(reportLines(seen)).toEqual([]);
  });
});

describe('S9: no input makes the handler throw', () => {
  const settled = (res: LightMyRequestResponse) => {
    // Every answer is OK or a client error Connect names; never a 5xx, never internal or unknown.
    expect(res.statusCode).toBeLessThan(500);
    if (res.statusCode !== 200) expect(['invalid_argument', 'resource_exhausted']).toContain(connectError(res).code);
  };

  it('answers every golden vector and every decode-stage input without an internal error', async () => {
    const a = await ReportCaller.enrol(h);
    const bodies = [...VECTORS.valid, ...VECTORS.invalid].map(bodyOf).concat(DECODE_STAGE.map((d) => d.body));
    for (const body of bodies) {
      openFreshLimits();
      settled(await a.send(body));
    }
    for (const vector of [...VECTORS.binary.valid, ...VECTORS.binary.invalid]) {
      openFreshLimits();
      settled(await a.send(Buffer.from(vector.hex, 'hex'), { binary: true }));
    }
  });

  /**
   * A binary body Connect cannot parse is answered `internal` with "parse binary: <the decoder's
   * reason>" by Connect itself (serialization.ts: Code.Internal for binary, InvalidArgument for
   * JSON; the same on Push, and on connect-es main). It is refused before the handler: no report
   * line, and the reason names a field number or wire type, never a byte of the body.
   */
  const settledBinary = async (bytes: Uint8Array) => {
    const a = await ReportCaller.enrol(h);
    openFreshLimits();
    const seen = await observe(() => a.send(Buffer.from(bytes), { binary: true }));
    const res = seen.result;
    if (res.statusCode === 500) {
      const err = connectError(res);
      expect(err.code).toBe('internal');
      expect(err.message).toMatch(/^parse binary: [a-z0-9 :,()_-]*$/i);
      expect(reportLines(seen)).toEqual([]);
    } else settled(res);
  };

  it('answers an unparseable binary body as Connect does (internal, parse binary), before the handler', async () => {
    const a = await ReportCaller.enrol(h);
    openFreshLimits();
    const res = await a.send(Buffer.from([0]), { binary: true });
    expect(res.statusCode).toBe(500);
    expect(connectError(res)).toEqual({ code: 'internal', message: 'parse binary: illegal tag: field no 0 wire type 0' });
    await settledBinary(Uint8Array.from([0x0a]));
  });

  it('answers seeded arbitrary JSON, mutated reports and random bytes without an internal error from the handler', async () => {
    const a = await ReportCaller.enrol(h);
    const fieldNames = Object.keys(VECTORS.base);
    const mutated = fc
      .record({ field: fc.constantFrom(...fieldNames), value: fc.jsonValue() })
      .map(({ field, value }) => JSON.stringify({ report: { ...VECTORS.base, [field]: value } }));
    const arbitraryJson = fc.jsonValue().map((v) => JSON.stringify(v));
    const text = fc.string({ maxLength: 200 });
    await fc.assert(
      fc.asyncProperty(fc.oneof(mutated, arbitraryJson, text), async (body) => {
        openFreshLimits();
        settled(await a.send(body));
      }),
      { seed: 20261214, numRuns: 300 },
    );
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 300 }), settledBinary),
      { seed: 20261214, numRuns: 300 },
    );
    // Mutated binary: the golden body with one byte changed, so most decode and reach the validator.
    const golden = Buffer.from(VECTORS.binary.valid[0]!.hex, 'hex');
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: golden.length - 1 }), fc.integer({ min: 0, max: 255 }), async (at, value) => {
        const bytes = Uint8Array.from(golden);
        bytes[at] = value;
        await settledBinary(bytes);
      }),
      { seed: 20261214, numRuns: 300 },
    );
  });

  it('decodes a valid report with fromJson the same way the server reads it (the harness itself is honest)', () => {
    const request = fromJson(SubmitRequestSchema, { report: VECTORS.base });
    expect(request.report?.reportId).toBe(VECTORS.base['reportId']);
    expect(create(SubmitRequestSchema, {}).report).toBeUndefined();
  });
});
