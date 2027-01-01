// CurationService through the real app: the OIDC + DPoP edge, the production wiring
// (productionConnectOptions), OpenFGA and the spine as gRPC servers of their own. Nothing of the service
// is mocked, so a call the spine must not see is counted where the spine would count it.
import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { create, toBinary, toJson, type JsonValue } from '@bufbuild/protobuf';
import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { Code, ConnectError } from '@connectrpc/connect';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { SetHeightRequestSchema } from '@figurecollecting/fc-api-contract';
import { HeightOrigin } from '@figurecollecting/ingest-contract/curation';
import { GetProductsResponseSchema, type GetProductsResponse } from '@figurecollecting/ingest-contract/read';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { productionConnectOptions, type ConnectOptions } from '../../src/connect/register.js';
import { resetEntitlementGrantsForTest, resetEntitlementSigningForTest } from '../../src/entitlements/index.js';
import { startTelemetry, type Telemetry } from '../../src/platform/telemetry.js';
import type { SyncPool } from '../../src/sync/store.js';
import { generateTestSigningKey } from '../helpers/entitlementVerifier.js';
import { startFakeOpenFga, type FakeOpenFga, type FgaCall, type FgaReply } from '../helpers/fakeOpenFga.js';
import { heightRecord, STATE, startFakeSpineCuration, type CurationCall, type FakeSpineCuration, type RecordInit } from '../helpers/fakeSpineCuration.js';
import { cannedProductRecord, startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { startRawH2cServer } from '../helpers/rawH2cServer.js';
import { connectError, ReportCaller, startReportApp, type ReportApp } from '../helpers/reportApp.js';

const SERVICE = '/coordinator.v1.CurationService/';
const HEAD = '5f0c2a9e-4b7d-4e21-9c3a-8d1e6f2b7a40';
const OTHER_HEAD = '0b1c2d3e-4f50-4a61-8b72-9c83ad94be05';
const KID = 'ent-test-curation';
const MODEL = '01KXA5NRJYR0GYKX4NWQ2AMODEL';
const DENIED = 'this account may not correct sizes';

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

type Answer = boolean | FgaReply;
const lines: string[] = [];
const consoleText: string[] = [];
const exporter = new CollectingExporter();
const signing = generateTestSigningKey(KID);
let telemetry: Telemetry;
let fga: FakeOpenFga;
let spine: FakeSpineRead;
let curation: FakeSpineCuration;
let h: ReportApp;
let owner: ReportCaller;

// What the stand-ins answer; every test starts from "may correct, and the spine is well".
let member: (call: FgaCall) => Answer;
let admin: (call: FgaCall) => Answer;
let stock: (call: FgaCall) => Answer;
let answer: (call: CurationCall) => ReturnType<Parameters<typeof startFakeSpineCuration>[0]>;
let products: (headId: string) => GetProductsResponse | Promise<GetProductsResponse>;

const productsOf = (record: Record<string, unknown>): GetProductsResponse =>
  create(GetProductsResponseSchema, { productsJson: JSON.stringify({ products: [record], unresolved: [] }) });
const record = (productId: string, display: Record<string, unknown> = {}): Record<string, unknown> => {
  const canned = cannedProductRecord([{ productId }], false);
  return { ...canned, productId, display: { ...(canned['display'] as object), heightCorrected: true, ...display } };
};

const unusedPool = { query: async () => { throw new Error('no database here'); }, connect: async () => { throw new Error('no database here'); } } as unknown as SyncPool;
const startApp = (env: NodeJS.ProcessEnv, over: Partial<ConnectOptions> = {}): Promise<ReportApp> =>
  startReportApp((line) => lines.push(line), { ...productionConnectOptions(unusedPool, { SPINE_READ_URL: spine.baseUrl, SPINE_READ_TIMEOUT_MS: '5000', ...env }), ...over });

beforeAll(async () => {
  telemetry = startTelemetry({ env: {}, serviceName: 'fc-coordinator-test', exporter });
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoleText.push(args.map(String).join(' ')));
  }
  fga = await startFakeOpenFga((call) => {
    if (call.relation === 'member' && call.object === 'app:figurecollecting') return member(call);
    if (call.relation === 'admin' && call.object === 'app:fc-catalog') return admin(call);
    return call.relation === 'inventory_levels' && stock(call);
  });
  spine = await startFakeSpineRead({
    keys: signing.keys,
    respondProducts: ({ request }) => products(request.refs[0]?.ref.case === 'productId' ? request.refs[0].ref.value : ''),
  });
  curation = await startFakeSpineCuration((call) => answer(call));
  h = await startApp({ SPINE_CURATION_URL: curation.baseUrl });
});

afterAll(async () => {
  await h.close();
  resetEntitlementGrantsForTest();
  resetEntitlementSigningForTest();
  await Promise.all([fga.close(), spine.close(), curation.close()]);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await telemetry.shutdown();
});

beforeEach(async () => {
  resetEntitlementGrantsForTest();
  vi.stubEnv('OPENFGA_GRPC_URL', fga.baseUrl);
  vi.stubEnv('OPENFGA_STORE_ID', '01KXA5NRJYR0GYKX4NWQ2ANDZS');
  vi.stubEnv('OPENFGA_MODEL_ID', MODEL);
  vi.stubEnv('OPENFGA_TIMEOUT_MS', '300');
  vi.stubEnv('ENTITLEMENT_SIGNING_KEY_PEM', signing.privatePem);
  vi.stubEnv('ENTITLEMENT_SIGNING_KID', KID);
  member = () => true;
  admin = () => true;
  stock = () => false;
  answer = (call) => heightRecord(call.request.headId, call.method === 'GetHeight' ? {} : { changeId: CHANGE, undoChangeId: CHANGE });
  products = (headId) => productsOf(record(headId));
  owner = await ReportCaller.enrol(h);
  curation.calls.length = 0;
  fga.calls.length = 0;
  spine.productCalls.length = 0;
  lines.length = 0;
  consoleText.length = 0;
});

const CHANGE = 'c4a1e000-1111-4222-8333-444455556666';
const wish = (): Record<string, JsonValue> => ({ headId: HEAD, heightMm: 245, expectedState: STATE, requestId: randomUUID() });
const undoWish = (): Record<string, JsonValue> => ({ headId: HEAD, changeId: CHANGE, expectedState: STATE, requestId: randomUUID() });
const call = (method: string, body: unknown, who: ReportCaller = owner): Promise<LightMyRequestResponse> => who.send(JSON.stringify(body), {}, SERVICE + method);
/** The app on a real socket, for a caller who leaves or dawdles. */
const listening = async (): Promise<string> => {
  if (!h.app.server.listening) await h.app.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
};
const WISHES: ReadonlyArray<readonly [string, () => Record<string, JsonValue>]> = [
  ['GetHeight', () => ({ headId: HEAD })],
  ['SetHeight', wish],
  ['UndoHeight', undoWish],
];
/** At least this long (timers may fire a moment early), and not more than 2 s over it on a busy machine. */
const expectAbout = (ms: number, seconds: number): void => {
  expect(ms).toBeGreaterThan(seconds * 1000 - 100);
  expect(ms).toBeLessThan(seconds * 1000 + 2000);
};
interface Line { level: string; msg: string; [key: string]: unknown }
const curationLines = (): Line[] => lines.map((l) => JSON.parse(l) as Line).filter((l) => l['event'] === 'curation.call');

/** The ErrorInfo of a Connect JSON error, or null without a detail. */
function errorInfo(res: LightMyRequestResponse): { reason: string; domain: string } | null {
  const details = (JSON.parse(res.body) as { details?: { type: string; value: string }[] }).details ?? [];
  if (details.length === 0) return null;
  expect(details).toHaveLength(1);
  expect(details[0]!.type).toBe('google.rpc.ErrorInfo');
  const reader = new BinaryReader(Buffer.from(details[0]!.value, 'base64'));
  const out: Record<number, string> = {};
  while (reader.pos < reader.len) {
    const [field] = reader.tag();
    out[field] = reader.string();
  }
  expect(Object.keys(out)).toEqual(['1', '2']);
  return { reason: out[1]!, domain: out[2]! };
}
const infoBytes = (reason: string, domain: string): Uint8Array =>
  new BinaryWriter().tag(1, WireType.LengthDelimited).string(reason).tag(2, WireType.LengthDelimited).string(domain).finish();
const spineError = (code: Code, text = 'from the spine', info?: [string, string]): ConnectError => {
  const e = new ConnectError(text, code);
  if (info !== undefined) e.details.push({ type: 'google.rpc.ErrorInfo', value: infoBytes(...info) });
  return e;
};
const fail = (e: ConnectError) => (): never => {
  throw e;
};

describe('1 the right: two questions, both an explicit yes', () => {
  const YES: Answer = true;
  const NO: Answer = false;
  const ERROR: Answer = { code: Code.Unavailable, message: 'down' };
  const REFUSED: Answer = { code: Code.PermissionDenied, message: 'forbidden' };
  const HUNG: Answer = { delayMs: 1 };
  const EMPTY: Answer = {};

  it.each([
    ['yes', 'no', YES, NO], ['no', 'yes', NO, YES], ['no', 'no', NO, NO],
    ['yes', 'error', YES, ERROR], ['error', 'yes', ERROR, YES], ['yes', 'refused', YES, REFUSED], ['refused', 'yes', REFUSED, YES],
    ['yes', 'no answer', YES, HUNG], ['no answer', 'yes', HUNG, YES], ['yes', 'an empty answer', YES, EMPTY], ['an empty answer', 'yes', EMPTY, YES],
    ['error', 'error', ERROR, ERROR],
  ])('member %s, admin %s: PERMISSION_DENIED, and the spine is not called', async (_m, _a, m, a) => {
    member = () => m;
    admin = () => a;
    for (const [method, body] of WISHES) {
      const res = await call(method, body());
      expect(connectError(res)).toEqual({ code: 'permission_denied', message: DENIED });
      expect(errorInfo(res)).toBeNull();
    }
    const caps = await call('GetCapabilities', {});
    expect(caps.statusCode).toBe(200);
    expect(JSON.parse(caps.body)).toEqual({});
    expect(curation.calls).toHaveLength(0);
  });

  it('yes and yes passes; the questions are member of the app and admin of the catalogue, to the pinned model', async () => {
    for (const [method, body] of WISHES) expect((await call(method, body())).statusCode).toBe(200);
    expect(JSON.parse((await call('GetCapabilities', {})).body)).toEqual({ canCorrectHeight: true });
    expect(curation.calls.map((c) => c.method)).toEqual(['GetHeight', 'SetHeight', 'UndoHeight']);
    const asked = fga.calls.filter((c) => c.relation !== 'inventory_levels');
    expect(asked).toHaveLength(8);
    expect(new Set(asked.map((c) => `${c.user} ${c.relation} ${c.object} ${c.modelId}`))).toEqual(
      new Set([`user:${owner.userId} member app:figurecollecting ${MODEL}`, `user:${owner.userId} admin app:fc-catalog ${MODEL}`]),
    );
  });

  it.each([['OPENFGA_MODEL_ID', ''], ['OPENFGA_MODEL_ID', '  '], ['OPENFGA_GRPC_URL', ''], ['OPENFGA_STORE_ID', '']])('%s = %j: refused, nobody asked', async (name, value) => {
    vi.stubEnv(name, value);
    for (const [method, body] of WISHES) expect(connectError(await call(method, body()))).toEqual({ code: 'permission_denied', message: DENIED });
    expect(JSON.parse((await call('GetCapabilities', {})).body)).toEqual({});
    expect(curation.calls).toHaveLength(0);
    expect(fga.calls).toHaveLength(0);
  });

  it('another app object for the stock right does not move these two questions', async () => {
    vi.stubEnv('OPENFGA_APP_OBJECT', 'app:elsewhere');
    expect((await call('GetHeight', { headId: HEAD })).statusCode).toBe(200);
    expect(fga.calls.map((c) => c.object).sort()).toEqual(['app:fc-catalog', 'app:figurecollecting']);
  });

  it('an answer that is no OpenFGA answer: refused', async () => {
    const broken = await startRawH2cServer((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'text/html' });
      stream.end('<html>yes</html>');
    });
    vi.stubEnv('OPENFGA_GRPC_URL', broken.baseUrl);
    try {
      for (const [method, body] of WISHES) expect(connectError(await call(method, body())).code).toBe('permission_denied');
      expect(broken.paths.length).toBe(6);
      expect(curation.calls).toHaveLength(0);
    } finally {
      resetEntitlementGrantsForTest();
      await broken.close();
    }
  });

  // The edge lets neither through; a mis-wired app must not either.
  it.each([
    ['whose id is no account id', { sub: 'not-a-uuid' }, 'permission_denied'],
    ['who is nobody', null, 'unauthenticated'],
  ])('a caller %s: refused, nobody asked', async (_who, identity, code) => {
    const odd = await startApp({ SPINE_CURATION_URL: curation.baseUrl }, { resolveIdentity: () => identity });
    try {
      const caller = await ReportCaller.enrol(odd);
      const at = (method: string, body: unknown): Promise<LightMyRequestResponse> => caller.send(JSON.stringify(body), {}, SERVICE + method);
      for (const [method, body] of WISHES) expect(connectError(await at(method, body())).code).toBe(code);
      const caps = await at('GetCapabilities', {});
      expect(identity === null ? connectError(caps).code : JSON.parse(caps.body)).toEqual(identity === null ? code : {});
      expect(fga.calls).toHaveLength(0);
      expect(curation.calls).toHaveLength(0);
    } finally {
      await odd.close();
    }
  });

  it('an OpenFGA that hangs for longer than it may: refused within 6 s', async () => {
    vi.stubEnv('OPENFGA_TIMEOUT_MS', '60000');
    admin = () => ({ delayMs: 1 });
    const from = performance.now();
    expect(connectError(await call('SetHeight', wish())).code).toBe('permission_denied');
    expect(performance.now() - from).toBeLessThan(6000);
  });
});

describe('2 and 3 no answer is kept or shared', () => {
  const GET_PRODUCTS = '/coordinator.v1.CatalogService/GetProducts';
  const readCards = (): Promise<LightMyRequestResponse> => owner.send(JSON.stringify({ refs: [{ headId: HEAD }] }), {}, GET_PRODUCTS);

  it('a yes for stock numbers a moment ago gives nobody this right', async () => {
    stock = () => true;
    member = () => false;
    admin = () => false;
    await readCards();
    expect(spine.productCalls.at(-1)!.entitled).toBe(true);
    expect(connectError(await call('SetHeight', wish())).code).toBe('permission_denied');
    expect(curation.calls).toHaveLength(0);
  });

  it('and a yes here gives nobody the stock numbers', async () => {
    expect((await call('GetHeight', { headId: HEAD })).statusCode).toBe(200);
    await readCards();
    expect(spine.productCalls.at(-1)!.entitled).toBe(false);
    expect(fga.calls.filter((c) => c.relation === 'inventory_levels')).toHaveLength(1);
  });

  it('taken away: the very next call is refused; given: the very next call passes', async () => {
    expect((await call('SetHeight', wish())).statusCode).toBe(200);
    admin = () => false;
    expect(connectError(await call('SetHeight', wish())).code).toBe('permission_denied');
    admin = () => true;
    member = () => false;
    expect(connectError(await call('UndoHeight', undoWish())).code).toBe('permission_denied');
    member = () => true;
    expect((await call('UndoHeight', undoWish())).statusCode).toBe(200);
    expect(curation.calls).toHaveLength(2);
  });

  it('two people at the same moment: each gets the answer to their own question', async () => {
    const guest = await ReportCaller.enrol(h);
    admin = (c) => c.user === `user:${owner.userId}`;
    const [a, b] = await Promise.all([call('GetHeight', { headId: HEAD }), call('GetHeight', { headId: HEAD }, guest)]);
    expect([a.statusCode, connectError(b).code]).toEqual([200, 'permission_denied']);
    expect(curation.calls).toHaveLength(1);
  });
});

describe('4 and 5 the right first, then the request; the person comes from the session', () => {
  const BAD: ReadonlyArray<readonly [string, () => string, string]> = [
    ['no JSON', () => '{not json', 'invalid_argument'],
    ['a field that names the person', () => JSON.stringify({ ...wish(), actorSub: randomUUID() }), 'invalid_argument'],
    ['the same in snake case', () => JSON.stringify({ ...wish(), actor_sub: randomUUID() }), 'invalid_argument'],
    ['more than 4 KiB', () => JSON.stringify({ ...wish(), expectedState: 'x'.repeat(5000) }), 'resource_exhausted'],
  ];

  it.each(BAD)('%s: PERMISSION_DENIED without the right, and its own error with it', async (_what, body, code) => {
    admin = () => false;
    for (const method of ['SetHeight', 'UndoHeight', 'GetHeight']) expect(connectError(await owner.send(body(), {}, SERVICE + method)).code).toBe('permission_denied');
    admin = () => true;
    lines.length = 0;
    expect(connectError(await owner.send(body(), {}, `${SERVICE}SetHeight`)).code).toBe(code);
    expect(curation.calls).toHaveLength(0);
    expect(curationLines().map((l) => [l['operation'], l['outcome']])).toEqual([['SetHeight', 'refused']]);
  });

  it('a binary request with a field the contract does not have: the same', async () => {
    const good = toBinary(SetHeightRequestSchema, create(SetHeightRequestSchema, { headId: HEAD, heightMm: 245, expectedState: STATE, requestId: randomUUID() }));
    const named = Buffer.concat([good, new BinaryWriter().tag(5, WireType.LengthDelimited).string(randomUUID()).finish()]);
    const send = (body: Uint8Array): Promise<LightMyRequestResponse> => owner.send(Buffer.from(body), { binary: true }, `${SERVICE}SetHeight`);
    admin = () => false;
    expect(connectError(await send(named)).code).toBe('permission_denied');
    admin = () => true;
    expect(connectError(await send(named)).code).toBe('invalid_argument');
    expect(curation.calls).toHaveLength(0);
    expect((await send(good)).statusCode).toBe(200);
  });

  it('actor_sub is the person of the session, and nothing else of them goes along', async () => {
    await call('SetHeight', wish());
    await call('UndoHeight', undoWish());
    const sent = curation.calls.map((c) => (c.method === 'GetHeight' ? '' : c.request.actorSub));
    expect(sent).toEqual([owner.userId, owner.userId]);
    for (const c of curation.calls) expect(JSON.stringify([...c.headers])).not.toContain(owner.userId);
  });
});

describe('6 the times', () => {
  it('a change that takes 6 s is saved, although the reads have 5', async () => {
    answer = async (c) => {
      await new Promise((resolve) => setTimeout(resolve, 6000));
      return heightRecord(c.request.headId, { changeId: CHANGE });
    };
    const res = await call('SetHeight', wish());
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ record: { headId: HEAD, changeId: CHANGE }, card: { headId: HEAD } });
    expect(curation.calls).toHaveLength(1);
  });

  it('a spine that never answers: DEADLINE_EXCEEDED after 10 s for a change and 5 s for the read, one call each', async () => {
    answer = () => new Promise<never>(() => {});
    const timed = async (method: string, body: unknown, seconds: number): Promise<void> => {
      const from = performance.now();
      const res = await call(method, body);
      expectAbout(performance.now() - from, seconds);
      expect(connectError(res).code).toBe('deadline_exceeded');
      expect(errorInfo(res)).toBeNull();
    };
    await Promise.all([timed('SetHeight', wish(), 10), timed('UndoHeight', undoWish(), 10), timed('GetHeight', { headId: HEAD }, 5)]);
    expect(curation.calls).toHaveLength(3);
  });
});

describe('7 what the app sent goes through unchanged, once', () => {
  it('set, undo and get', async () => {
    const set = wish();
    const undo = { ...undoWish(), headId: HEAD.toUpperCase(), expectedState: '!~ odd state' };
    await call('SetHeight', set);
    await call('UndoHeight', undo);
    await call('GetHeight', { headId: 'whatever' });
    expect(curation.calls.map((c) => c.request)).toMatchObject([set, undo, { headId: 'whatever' }]);
    expect(new Set(curation.contentTypes)).toEqual(new Set(['application/grpc+proto']));
  });

  it.each([Code.Unavailable, Code.DeadlineExceeded, Code.Internal, Code.Aborted])('after the error %i exactly one call has reached the spine', async (code) => {
    answer = fail(spineError(code));
    for (const [i, [method, body]] of WISHES.entries()) {
      await call(method, body());
      expect(curation.calls).toHaveLength(i + 1);
    }
  });
});

describe('8 and 10 what the app hears', () => {
  const TOO_MANY = { reason: 'TOO_MANY_CHANGES', domain: 'figurecollecting.com' };
  it.each([
    ['INVALID_ARGUMENT', spineError(Code.InvalidArgument), 'invalid_argument', 'refused'],
    ['NOT_FOUND', spineError(Code.NotFound), 'not_found', 'refused'],
    ['FAILED_PRECONDITION', spineError(Code.FailedPrecondition), 'failed_precondition', 'refused'],
    ['UNAVAILABLE', spineError(Code.Unavailable), 'unavailable', 'unknown'],
    ['UNAVAILABLE with another reason', spineError(Code.Unavailable, 'x', ['OTHER', 'figurecollecting.com']), 'unavailable', 'unknown'],
    ['UNAVAILABLE with the reason of another domain', spineError(Code.Unavailable, 'x', ['TOO_MANY_CHANGES', 'example.com']), 'unavailable', 'unknown'],
    ['INTERNAL with the reason', spineError(Code.Internal, 'x', ['TOO_MANY_CHANGES', 'figurecollecting.com']), 'internal', 'unknown'],
    ['DEADLINE_EXCEEDED', spineError(Code.DeadlineExceeded), 'deadline_exceeded', 'unknown'],
    ['PERMISSION_DENIED', spineError(Code.PermissionDenied), 'internal', 'misconfigured'],
    ['UNAUTHENTICATED', spineError(Code.Unauthenticated), 'internal', 'misconfigured'],
    ['INTERNAL', spineError(Code.Internal), 'internal', 'unknown'],
    ['UNIMPLEMENTED', spineError(Code.Unimplemented), 'internal', 'unknown'],
    ['RESOURCE_EXHAUSTED', spineError(Code.ResourceExhausted), 'internal', 'unknown'],
    ['ABORTED', spineError(Code.Aborted), 'internal', 'unknown'],
  ])('%s', async (_name, error, code, outcome) => {
    const secret = 'pg_hba 10.1.2.3 request_id';
    error.message = `${error.message} ${secret}`;
    (error as { rawMessage: string }).rawMessage = `${error.rawMessage} ${secret}`;
    answer = fail(error);
    const texts = new Set<string>();
    for (const [method, body] of WISHES) {
      const res = await call(method, body());
      expect(connectError(res).code).toBe(code);
      expect(errorInfo(res)).toBeNull();
      expect(res.body).not.toMatch(/pg_hba|10\.1\.2\.3|from the spine/);
      // Only the third change may claim it: on a repeat the first attempt may have been written.
      expect(res.body).not.toMatch(/nothing|not saved|wrote/i);
      texts.add(connectError(res).message!);
    }
    expect(texts.size).toBe(1);
    const written = curationLines();
    expect(written.map((l) => [l['operation'], l['outcome']])).toEqual(WISHES.map(([m]) => [m, outcome]));
    expect(written.every((l) => (l.level === 'error') === (code === 'internal'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/pg_hba|10\.1\.2\.3/);
  });

  it('UNAVAILABLE with TOO_MANY_CHANGES: the same pair, rebuilt, and it says that this call wrote nothing', async () => {
    const error = spineError(Code.Unavailable, 'two changes are under way');
    error.details.push({
      type: 'google.rpc.ErrorInfo',
      value: Buffer.concat([infoBytes(TOO_MANY.reason, TOO_MANY.domain), new BinaryWriter().tag(3, WireType.LengthDelimited).string('pod-7').finish()]),
    });
    answer = fail(error);
    const body = wish();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await call('SetHeight', body);
      expect(connectError(res).code).toBe('unavailable');
      expect(connectError(res).message).toMatch(/this call wrote nothing/);
      expect(errorInfo(res)).toEqual(TOO_MANY);
    }
    expect(curationLines().map((l) => l['outcome'])).toEqual(['too_many', 'too_many']);
  });

  it.each([['no product', { headId: '' }], ['no state', { state: '' }]])('a record with %s: INTERNAL, not a made-up answer', async (_what, over) => {
    answer = (c) => heightRecord(c.request.headId, over);
    for (const [method, body] of WISHES) expect(connectError(await call(method, body())).code).toBe('internal');
  });

  it('no address for the spine: false, and UNAVAILABLE after the right was asked', async () => {
    const without = await startApp({});
    try {
      const caller = await ReportCaller.enrol(without);
      const at = (method: string, body: unknown): Promise<LightMyRequestResponse> => caller.send(JSON.stringify(body), {}, SERVICE + method);
      const caps = await at('GetCapabilities', {});
      expect([caps.statusCode, JSON.parse(caps.body)]).toEqual([200, {}]);
      for (const [method, body] of WISHES) expect(connectError(await at(method, body())).code).toBe('unavailable');
      admin = () => false;
      for (const [method, body] of WISHES) expect(connectError(await at(method, body())).code).toBe('permission_denied');
    } finally {
      await without.close();
    }
  });
});

describe('the record and 9 the card after a change', () => {
  it.each<[string, RecordInit, JsonValue]>([
    ['corrected', { undoChangeId: CHANGE, changeId: CHANGE }, { headId: HEAD, heightMm: 245, origin: 'HEIGHT_ORIGIN_CORRECTED', state: STATE, undoChangeId: CHANGE, changeId: CHANGE }],
    ['listed', { heightMm: 180, origin: HeightOrigin.LISTED }, { headId: HEAD, heightMm: 180, origin: 'HEIGHT_ORIGIN_LISTED', state: STATE }],
    ['none', { heightMm: undefined, origin: HeightOrigin.NONE }, { headId: HEAD, origin: 'HEIGHT_ORIGIN_NONE', state: STATE }],
  ])('a %s height arrives as the spine sent it', async (_what, over, want) => {
    answer = () => heightRecord(HEAD, over);
    expect(JSON.parse((await call('GetHeight', { headId: HEAD })).body)).toEqual({ record: want });
    for (const [method, body] of WISHES.slice(1)) expect((JSON.parse((await call(method, body())).body) as { record: unknown }).record).toEqual(want);
  });

  it('the card is the one of the answered product, asked for by the id of the request', async () => {
    answer = () => heightRecord(OTHER_HEAD, { changeId: CHANGE });
    const res = JSON.parse((await call('SetHeight', wish())).body) as { card: Record<string, unknown> };
    expect(res.card).toMatchObject({ headId: OTHER_HEAD, heightMm: 245, heightCorrected: true, title: { value: 'Hatsune Miku Symphony 2025 Ver.' } });
    expect(res.card['requestedAs']).toEqual([{ headId: HEAD }]);
    expect(spine.productCalls.map((c) => c.request.refs.map((r) => r.ref.value))).toEqual([[OTHER_HEAD]]);
  });

  it('a read of the height asks for no card', async () => {
    expect(JSON.parse((await call('GetHeight', { headId: HEAD })).body)).not.toHaveProperty('card');
    expect(spine.productCalls).toHaveLength(0);
  });

  it.each<[string, () => GetProductsResponse | Promise<GetProductsResponse>]>([
    ['an error', () => { throw new ConnectError('down', Code.Unavailable); }],
    ['no JSON', () => create(GetProductsResponseSchema, { productsJson: '{' })],
    ['no product in it', () => create(GetProductsResponseSchema, { productsJson: '{"products":[]}' })],
    ['a product without an id', () => productsOf({ display: {} })],
    ['another product', () => productsOf(record(OTHER_HEAD))],
  ])('the card read gives %s: saved, without a card, no error', async (_what, respond) => {
    products = respond;
    for (const [method, body] of WISHES.slice(1)) {
      const res = await call(method, body());
      expect(res.statusCode).toBe(200);
      const got = JSON.parse(res.body) as Record<string, unknown>;
      expect(Object.keys(got)).toEqual(['record']);
      expect(got['record']).toMatchObject({ headId: HEAD, changeId: CHANGE });
    }
    expect(curationLines().map((l) => [l['outcome'], l['card']])).toEqual([['ok', false], ['ok', false]]);
  });

  it('a card that does not come: saved without it after 4 s', async () => {
    products = () => new Promise<never>(() => {});
    const from = performance.now();
    const res = await call('SetHeight', wish());
    expectAbout(performance.now() - from, 4);
    expect(JSON.parse(res.body)).toEqual({ record: expect.objectContaining({ changeId: CHANGE }) });
  });

  it('a repeat reads the card again and gives the record of today, not the number asked', async () => {
    const body = wish();
    await call('SetHeight', body);
    answer = (c) => heightRecord(c.request.headId, { heightMm: 300, changeId: CHANGE });
    products = (headId) => productsOf(record(headId, { heightMm: '300' }));
    const again = JSON.parse((await call('SetHeight', body)).body) as { record: unknown; card: unknown };
    expect(again).toMatchObject({ record: { heightMm: 300, changeId: CHANGE }, card: { heightMm: 300 } });
    expect(spine.productCalls).toHaveLength(2);
    expect(curation.calls.map((c) => c.method !== 'GetHeight' && c.request.requestId)).toEqual([body['requestId'], body['requestId']]);
  });
});

describe('11 one line per call, and never the person', () => {
  it('operation, product, change, outcome and time', async () => {
    answer = (c) => heightRecord(OTHER_HEAD, c.method === 'GetHeight' ? {} : { changeId: CHANGE });
    await call('GetCapabilities', {});
    for (const [method, body] of WISHES) await call(method, body());
    admin = () => false;
    await call('SetHeight', wish());
    await call('GetCapabilities', {});
    admin = () => ({ code: Code.Unavailable, message: 'down' });
    await call('UndoHeight', undoWish());
    const got = curationLines();
    expect(got.map((l) => [l['operation'], l['outcome'], l['product'], l['change'], l['card'], l['right'], l.level])).toEqual([
      ['GetCapabilities', 'ok', undefined, undefined, undefined, 'yes', 'info'],
      ['GetHeight', 'ok', OTHER_HEAD, undefined, undefined, undefined, 'info'],
      ['SetHeight', 'ok', OTHER_HEAD, CHANGE, true, undefined, 'info'],
      ['UndoHeight', 'ok', OTHER_HEAD, CHANGE, true, undefined, 'info'],
      ['SetHeight', 'denied', undefined, undefined, undefined, 'no', 'info'],
      ['GetCapabilities', 'ok', undefined, undefined, undefined, 'no', 'info'],
      ['UndoHeight', 'denied', undefined, undefined, undefined, 'unknown', 'warn'],
    ]);
    expect(got.every((l) => Number.isInteger(l['ms']) && (l['ms'] as number) >= 0 && typeof l['trace_id'] === 'string')).toBe(true);
  });

  it('a caller who leaves while the change is made: the line says what became of it', async () => {
    let arrived = (): void => {};
    const there = new Promise<void>((resolve) => { arrived = resolve; });
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    answer = async (c) => {
      arrived();
      await held;
      return heightRecord(c.request.headId, { changeId: CHANGE });
    };
    const gone = new AbortController();
    const headers = await owner.signed(`${SERVICE}SetHeight`);
    const left = fetch(`${await listening()}${SERVICE}SetHeight`, { method: 'POST', headers, body: JSON.stringify(wish()), signal: gone.signal }).catch((e: Error) => e.name);
    await there;
    gone.abort();
    expect(await left).toBe('AbortError');
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await vi.waitFor(() => expect(curationLines()).toHaveLength(1));
    expect(curationLines()[0]).toMatchObject({ outcome: 'ok', change: CHANGE, product: HEAD });
  });

  it('a caller who leaves while the right is asked: no change, and one line', async () => {
    vi.stubEnv('OPENFGA_TIMEOUT_MS', '4000');
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    admin = () => ({ until: held, allowed: true });
    const gone = new AbortController();
    const headers = await owner.signed(`${SERVICE}SetHeight`);
    const left = fetch(`${await listening()}${SERVICE}SetHeight`, { method: 'POST', headers, body: JSON.stringify(wish()), signal: gone.signal }).catch((e: Error) => e.name);
    await vi.waitFor(() => expect(fga.calls).toHaveLength(2));
    gone.abort();
    expect(await left).toBe('AbortError');
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await vi.waitFor(() => expect(curationLines()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(curationLines().map((l) => l['outcome'])).toEqual(['refused']);
    expect(curation.calls).toHaveLength(0);
  });

  it('a time limit of the caller that ends while the body is on its way: DEADLINE_EXCEEDED, no change, one line', async () => {
    const body = JSON.stringify(wish());
    const headers = { ...(await owner.signed(`${SERVICE}SetHeight`)), 'connect-timeout-ms': '300', 'content-length': String(Buffer.byteLength(body)) };
    const url = new URL(`${await listening()}${SERVICE}SetHeight`);
    const answered = new Promise<{ status: number | undefined; code: unknown }>((resolve, reject) => {
      const req = http.request(url, { method: 'POST', headers }, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode, code: (JSON.parse(text) as { code?: unknown }).code }));
      });
      req.on('error', reject);
      req.write(body.slice(0, 20));
      setTimeout(() => req.end(body.slice(20)), 800);
    });
    expect((await answered).code).toBe('deadline_exceeded');
    expect(curationLines().map((l) => l['outcome'])).toEqual(['refused']);
    expect(curation.calls).toHaveLength(0);
  });

  it('a refusal names no product that was not found: somebody else’s account id may stand there', async () => {
    const guest = await ReportCaller.enrol(h);
    lines.length = 0;
    for (const code of [Code.NotFound, Code.InvalidArgument]) {
      answer = fail(spineError(code));
      for (const [method, body] of WISHES) await call(method, { ...body(), headId: guest.userId });
    }
    expect(curationLines().map((l) => [l['outcome'], 'product' in l])).toEqual(Array.from({ length: 6 }, () => ['refused', false]));
    expect(lines.join('\n')).not.toContain(guest.userId);
    lines.length = 0;
    answer = fail(spineError(Code.FailedPrecondition));
    await call('SetHeight', wish());
    expect(curationLines()[0]).toMatchObject({ outcome: 'refused', product: HEAD });
  });

  it('a change and its card ask for no stock right, whose audit line would name the person in this trace', async () => {
    for (const [method, body] of WISHES.slice(1)) expect(JSON.parse((await call(method, body())).body)).toHaveProperty('card');
    expect(fga.calls.map((c) => c.relation).filter((r) => r !== 'member' && r !== 'admin')).toEqual([]);
    expect(lines.filter((l) => l.includes('entitlement.check'))).toEqual([]);
    expect(spine.productCalls.map((c) => c.entitlementOutcome)).toEqual(['absent', 'absent']);
  });

  it('an unknown outcome names the product that was asked for, unless that is the account id', async () => {
    answer = fail(spineError(Code.Unavailable));
    await call('SetHeight', { ...wish(), headId: HEAD.toUpperCase() });
    await call('SetHeight', { ...wish(), headId: owner.userId });
    await call('SetHeight', { ...wish(), headId: 'Jane Sample' });
    expect(curationLines().map((l) => l['product'])).toEqual([HEAD, undefined, undefined]);
  });

  it('no line, no console text, no span and no answer carries the account, also when the far side quotes it', async () => {
    const guest = await ReportCaller.enrol(h);
    lines.length = 0;
    const spanMark = exporter.spans.length;
    const answers: string[] = [];
    const quote = (who: string): string => `no tuple for user:${who} (${who.toUpperCase()})`;
    const all = async (who: ReportCaller): Promise<void> => {
      for (const [method, body] of [['GetCapabilities', () => ({})] as const, ...WISHES]) answers.push((await call(method, body(), who)).body);
      answers.push((await call('SetHeight', { ...wish(), headId: who.userId }, who)).body, (await call('SetHeight', { ...wish(), actorSub: who.userId }, who)).body);
    };
    // No product has an account's id, whatever field it is sent in.
    const found = (c: CurationCall): ReturnType<typeof heightRecord> => {
      if (c.request.headId !== HEAD) throw spineError(Code.NotFound, quote(c.request.headId));
      return heightRecord(HEAD, { changeId: CHANGE });
    };
    answer = found;
    await all(owner);
    for (const code of [Code.NotFound, Code.PermissionDenied, Code.Unavailable, Code.Internal]) {
      answer = fail(spineError(code, quote(owner.userId)));
      await all(owner);
    }
    answer = found;
    admin = (c) => ({ code: Code.Internal, message: quote(c.user) });
    await all(guest);
    member = () => false;
    await all(guest);
    await telemetry.forceFlush();
    const spans = JSON.stringify(exporter.spans.slice(spanMark).map((s) => ({ name: s.name, attributes: s.attributes, status: s.status, events: s.events })));
    expect(spans).toContain('curation.v1.SpineCuration/SetHeight');
    // The stock right's own audit line names its person on purpose (src/entitlements/grants.ts) and is no line of a correction.
    const text = [...lines.filter((l) => !l.includes('"entitlement.check"')), ...consoleText, ...answers, spans].join('\n').toLowerCase();
    expect(curationLines().length).toBe(42);
    const secrets = [owner, guest].flatMap((who) => [who.userId, who.userId.slice(0, 8), who.deviceId]).map((s) => s.toLowerCase());
    expect(text.split('\n').filter((l) => secrets.some((s) => l.includes(s))).join('\n')).toBe('');
  });
});

describe('the surface', () => {
  it('without a session every call is refused at the edge, and nobody is asked', async () => {
    for (const method of ['GetCapabilities', 'GetHeight', 'SetHeight', 'UndoHeight']) {
      const res = await h.app.inject({ method: 'POST', url: SERVICE + method, headers: { 'content-type': 'application/json' }, payload: '{}' });
      expect(res.statusCode).toBe(401);
    }
    expect(fga.calls).toHaveLength(0);
    expect(curation.calls).toHaveLength(0);
  });

  it('the request of the contract has no field for the person', () => {
    expect(SetHeightRequestSchema.fields.map((f) => f.name)).toEqual(['head_id', 'height_mm', 'expected_state', 'request_id']);
    expect(toJson(SetHeightRequestSchema, create(SetHeightRequestSchema, {}))).toEqual({});
  });
});
