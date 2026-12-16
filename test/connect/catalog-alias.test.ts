/**
 * IMPORT-FILL unit 2(a): GetProducts answers a placeholder head ph(N) with the real card once the
 * spine knows (mfc, N). End to end in one process, as catalog.test.ts: a real Connect client, the
 * real Fastify app and plugin, the real entitlement module asking a real OpenFGA-shaped endpoint and
 * signing with a real key, the real SpineReadClient over gRPC on h2c. The spine fake here is a MODEL
 * of fc-aggregation's read/products.ts getProducts (origin/develop 651803d, read-only): every ref
 * resolved in order to its head, a head listed once in the order its first ref named it with every
 * ref that named it in requestedAs (deduplicated by ref key), `unresolved` in the shape sent and on
 * the first page only, offset paging over the RESOLVED heads with a token bound to a fingerprint of
 * the ref list, and the gated key present only for an entitled caller.
 *
 * NO PRODUCTION ANYTHING: every server binds 127.0.0.1 on an ephemeral port, every key is per run.
 */
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError, createClient, type Client } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { create } from '@bufbuild/protobuf';
import { GetProductsResponseSchema as WireProductsResponseSchema, type GetProductsRequest as WireGetProductsRequest } from '@figurecollecting/ingest-contract/read';
import { CatalogService, type ProductRef } from '@figurecollecting/fc-api-contract';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { ph } from '../../src/import/placeholder.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { resetEntitlementGrantsForTest, resetEntitlementSigningForTest } from '../../src/entitlements/index.js';
import { startTelemetry, type Telemetry } from '../../src/platform/telemetry.js';
import { generateTestSigningKey } from '../helpers/entitlementVerifier.js';
import { cannedProductRecord, startFakeSpineRead, type FakeSpineRead, type SpineCall } from '../helpers/fakeSpineRead.js';
import { startFakeOpenFga, type FakeOpenFga } from '../helpers/fakeOpenFga.js';

const KID = 'ent-test-2026-12';
const SUB_A = '7f3a1c62-9d44-4e51-8b0a-2c6d5e1f9a33';
const SUB_B = '0b1c2d3e-4f50-4a61-8b72-c3d4e5f60718';
const NOW = new Date('2026-12-16T03:30:00.000Z');
const ENV_KEYS = ['OPENFGA_GRPC_URL', 'OPENFGA_STORE_ID', 'OPENFGA_API_TOKEN', 'ENTITLEMENT_SIGNING_KEY_PEM', 'ENTITLEMENT_SIGNING_KID'] as const;
const stubDb = { query: async () => ({ rows: [{ ok: 1 }] }) } as never;

/** A real head for MFC item `id` (spine product ids are v4). */
const headOf = (id: string): string => {
  const h = createHash('sha256').update(`real:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// ---------------------------------------------------------------------------
// The spine model (fc-aggregation read/products.ts getProducts, see the header).
// ---------------------------------------------------------------------------
/** The catalogue: (mfc, N) -> product, product -> its head (a merged product redirects), R18 heads. */
const byNative = new Map<string, string>();
const redirect = new Map<string, string>();
const r18 = new Set<string>();
const UNIT = '\u001f';
type WireRef = WireGetProductsRequest['refs'][number];
const refKey = (r: WireRef): string =>
  r.ref.case === 'productId' ? `p:${r.ref.value}` : r.ref.case === 'gtin14' ? `g:${r.ref.value}` : `s:${r.ref.value!.site}${UNIT}${r.ref.value!.nativeId}`;
const echo = (r: WireRef): Record<string, unknown> =>
  r.ref.case === 'productId' ? { productId: r.ref.value } : r.ref.case === 'gtin14' ? { gtin14: r.ref.value } : { sourceItem: { site: r.ref.value!.site, nativeId: r.ref.value!.nativeId } };
const terminal = (id: string): string => (redirect.has(id) ? terminal(redirect.get(id)!) : id);
const knownProducts = (): Set<string> => new Set([...byNative.values(), ...redirect.keys(), ...redirect.values()]);

function spineModel(call: SpineCall<WireGetProductsRequest>) {
  const { refs, pageToken } = call.request;
  const pageSize = call.request.pageSize === 0 ? 50 : Math.min(call.request.pageSize, 200);
  const fp = createHash('sha256').update(refs.map(refKey).join(UNIT)).digest('hex').slice(0, 24);
  let offset = 0;
  if (pageToken !== '') {
    const t = JSON.parse(Buffer.from(pageToken, 'base64url').toString('utf8')) as { o: number; f: string };
    if (t.f !== fp) throw new ConnectError('page_token was issued for a different batch', Code.InvalidArgument);
    offset = t.o;
  }
  const heads: string[] = [];
  const byHead = new Map<string, WireRef[]>();
  const unresolved: Record<string, unknown>[] = [];
  for (const r of refs) {
    const product =
      r.ref.case === 'sourceItem' ? (r.ref.value.site === 'mfc' ? byNative.get(r.ref.value.nativeId) : undefined) : r.ref.case === 'productId' && knownProducts().has(r.ref.value) ? r.ref.value : undefined;
    if (product === undefined) {
      unresolved.push(echo(r));
      continue;
    }
    const head = terminal(product);
    if (!byHead.has(head)) {
      byHead.set(head, []);
      heads.push(head);
    }
    if (!byHead.get(head)!.some((x) => refKey(x) === refKey(r))) byHead.get(head)!.push(r);
  }
  const page = heads.slice(offset, offset + pageSize).map((head) => {
    const rec = cannedProductRecord(byHead.get(head)!.map(echo), call.entitled);
    const attrs = rec['attrs'] as Record<string, unknown>;
    if (r18.has(head)) attrs['contentLevel'] = { ...(attrs['contentLevel'] as object), value: 'nsfw' };
    return { ...rec, productId: head };
  });
  return create(WireProductsResponseSchema, {
    productsJson: JSON.stringify({ products: page, unresolved: offset === 0 ? unresolved : [], coverage: call.entitled ? {} : { redacted: ['inventory_levels'] } }),
    nextPageToken: offset + pageSize < heads.length ? Buffer.from(JSON.stringify({ o: offset + pageSize, f: fp }), 'utf8').toString('base64url') : '',
  });
}

// ---------------------------------------------------------------------------
// The harness (as catalog.test.ts).
// ---------------------------------------------------------------------------
interface Harness {
  catalog: Client<typeof CatalogService>;
  spine: FakeSpineRead;
  fga: FakeOpenFga;
  app: FastifyInstance;
}
let harness: Harness | null = null;
let saved: Record<string, string | undefined> = {};
let telemetry: Telemetry;
let subject: string | null = SUB_A;

beforeAll(() => {
  telemetry = startTelemetry({ env: {}, serviceName: 'fc-coordinator-test' });
});
afterAll(async () => {
  await telemetry.shutdown();
});

async function start(opts: { allow?: boolean; requireAssertion?: boolean } = {}): Promise<Harness> {
  const kp = generateTestSigningKey(KID);
  process.env['ENTITLEMENT_SIGNING_KEY_PEM'] = kp.privatePem;
  process.env['ENTITLEMENT_SIGNING_KID'] = KID;
  const fga = await startFakeOpenFga(() => opts.allow ?? true);
  process.env['OPENFGA_GRPC_URL'] = fga.baseUrl;
  process.env['OPENFGA_STORE_ID'] = '01KXA5NRJYR0GYKX4NWQ2ANDZS';
  process.env['OPENFGA_API_TOKEN'] = 'test-preshared-key-never-logged';
  const spine = await startFakeSpineRead({ keys: kp.keys, respondProducts: spineModel, requireAssertion: opts.requireAssertion ?? true });
  const spineRead = new SpineReadClient(spine.baseUrl);
  const app = buildApp({
    db: stubDb,
    logLevel: 'silent',
    compare: { spineRead, resolveIdentity: () => (subject === null ? null : { sub: subject }), catalog: { spineRead, mediaBaseUrl: null, now: () => NOW } },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const transport = createConnectTransport({ baseUrl: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, httpVersion: '1.1' });
  return { catalog: createClient(CatalogService, transport), spine, fga, app };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  resetEntitlementGrantsForTest();
  resetEntitlementSigningForTest();
  subject = SUB_A;
  byNative.clear();
  redirect.clear();
  r18.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
/** Close the harness and forget the entitlement module's clients, as afterEach does, before a second start. */
async function stop(): Promise<void> {
  resetEntitlementGrantsForTest();
  if (harness) {
    await harness.app.close();
    await harness.spine.close();
    await harness.fga.close();
    harness = null;
  }
  resetEntitlementGrantsForTest();
  resetEntitlementSigningForTest();
}
afterEach(async () => {
  await stop();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k] as string;
  }
  resetEntitlementGrantsForTest();
  resetEntitlementSigningForTest();
  vi.restoreAllMocks();
});

const headRef = (value: string) => ({ ref: { case: 'headId' as const, value } });
const itemRef = (nativeId: string, site = 'mfc') => ({ ref: { case: 'sourceItem' as const, value: { site, nativeId } } });
const gtinRef = (value: string) => ({ ref: { case: 'gtin14' as const, value } });
/** A ref as `case:value`, for comparing lists. */
const show = (r: { ref: ProductRef['ref'] }): string =>
  r.ref.case === 'sourceItem' ? `sourceItem:${r.ref.value.site}/${r.ref.value.nativeId}` : `${r.ref.case}:${String(r.ref.value)}`;
const wire = (r: WireRef): string => (r.ref.case === 'sourceItem' ? `sourceItem:${r.ref.value.site}/${r.ref.value.nativeId}` : `${r.ref.case}:${String(r.ref.value)}`);

describe('F4: a ph(N) ref goes to the spine as (mfc, N) in the same position; every other ref as before', () => {
  it('positions kept across headId, gtin14, source_item and ph refs; v4, v5, non-canonical and non-ph heads stay product ids', async () => {
    harness = await start();
    const v5 = '6ba7b810-9dad-51d1-80b4-00c04fd430c8';
    // An uppercase placeholder is not canonical, and a placeholder-looking head with a variant nibble off is no placeholder.
    const upper = ph('mfc', '7').toUpperCase();
    const offVariant = ph('mfc', '7').replace(/-8(...)-0000/, '-c$1-0000');
    await harness.catalog.getProducts({
      refs: [headRef(headOf('1')), headRef(ph('mfc', '1144')), gtinRef('04573102591234'), headRef(ph('mfc', '99')), itemRef('1144'), headRef(v5), headRef(upper), headRef(offVariant), headRef(ph('mfc', '1'))],
    });
    expect(harness.spine.productCalls[0]!.request.refs.map(wire)).toEqual([
      `productId:${headOf('1')}`,
      'sourceItem:mfc/1144',
      'gtin14:04573102591234',
      'sourceItem:mfc/99',
      'sourceItem:mfc/1144',
      `productId:${v5}`,
      `productId:${upper}`,
      `productId:${offVariant}`,
      'sourceItem:mfc/1',
    ]);
  });

  it('a resolved ph(N) names the real card and the card says it was asked as ph(N), not as (mfc, N); an unresolved one comes back as ph(N)', async () => {
    harness = await start();
    byNative.set('1144', headOf('1144'));
    const res = await harness.catalog.getProducts({ refs: [headRef(ph('mfc', '1144')), headRef(ph('mfc', '404'))] });
    expect(res.products.map((c) => c.headId)).toEqual([headOf('1144')]);
    expect(res.products[0]!.requestedAs.map(show)).toEqual([`headId:${ph('mfc', '1144')}`]);
    expect(res.products[0]!.title?.value).toBe('Hatsune Miku Symphony 2025 Ver.');
    expect(res.unresolved.map(show)).toEqual([`headId:${ph('mfc', '404')}`]);
  });

  it('asked both ways, a card lists both refs in request order; a duplicated unresolved one comes back once per ref, each in the shape sent', async () => {
    harness = await start();
    byNative.set('5', headOf('5'));
    const res = await harness.catalog.getProducts({
      refs: [itemRef('5'), headRef(ph('mfc', '5')), headRef(ph('mfc', '6')), itemRef('6'), headRef(ph('mfc', '6')), headRef(headOf('5'))],
    });
    expect(res.products).toHaveLength(1);
    expect(res.products[0]!.requestedAs.map(show)).toEqual(['sourceItem:mfc/5', `headId:${ph('mfc', '5')}`, `headId:${headOf('5')}`]);
    expect(res.unresolved.map(show)).toEqual([`headId:${ph('mfc', '6')}`, 'sourceItem:mfc/6', `headId:${ph('mfc', '6')}`]);
  });

  it("two ph refs whose products the spine merged come back as ONE card naming both, in the card's order", async () => {
    harness = await start();
    byNative.set('10', headOf('10'));
    byNative.set('11', headOf('11'));
    redirect.set(headOf('11'), headOf('10'));
    const res = await harness.catalog.getProducts({ refs: [headRef(ph('mfc', '11')), headRef(ph('mfc', '10'))] });
    expect(res.products.map((c) => c.headId)).toEqual([headOf('10')]);
    expect(res.products[0]!.requestedAs.map(show)).toEqual([`headId:${ph('mfc', '11')}`, `headId:${ph('mfc', '10')}`]);
  });

  it('a forged ph(M) yields only the public card of (mfc, M), the same for every member and the same as asking (mfc, M)', async () => {
    harness = await start();
    byNative.set('321', headOf('321'));
    const a = await harness.catalog.getProducts({ refs: [headRef(ph('mfc', '321'))] });
    await stop();
    subject = SUB_B;
    harness = await start();
    const b = await harness.catalog.getProducts({ refs: [headRef(ph('mfc', '321'))] });
    const direct = await harness.catalog.getProducts({ refs: [itemRef('321')] });
    const card = (r: typeof a) => ({ ...r.products[0]!, requestedAs: [] });
    expect(card(b)).toEqual(card(a));
    expect(card(direct)).toEqual(card(a));
    expect(a.products[0]!.headId).toBe(headOf('321'));
  });
});

describe('PA5: placeholder refs page like head refs, under the entitlement assertion', () => {
  it('200 refs (ph resolved, ph unresolved, head ids), pages of 50: every card once, unresolved once, the spine token passed through unchanged', async () => {
    harness = await start({ requireAssertion: true });
    const refs: { ref: ProductRef['ref'] }[] = [];
    const want = new Map<string, string>();
    for (let i = 0; i < 200; i += 1) {
      const id = String(10_000 + i);
      if (i % 4 === 3) {
        refs.push(headRef(ph('mfc', id)));
        continue;
      }
      byNative.set(id, headOf(id));
      refs.push(i % 4 === 0 ? headRef(headOf(id)) : headRef(ph('mfc', id)));
      want.set(headOf(id), i % 4 === 0 ? `headId:${headOf(id)}` : `headId:${ph('mfc', id)}`);
    }
    const cards = new Map<string, string[]>();
    const unresolved: string[] = [];
    const tokens: string[] = [];
    let token = '';
    do {
      const res = await harness.catalog.getProducts({ refs, pageSize: 50, pageToken: token });
      for (const c of res.products) {
        expect(cards.has(c.headId)).toBe(false);
        cards.set(c.headId, c.requestedAs.map(show));
      }
      unresolved.push(...res.unresolved.map(show));
      token = res.nextPageToken;
      tokens.push(token);
    } while (token !== '' && tokens.length < 10);
    expect(tokens).toHaveLength(3);
    expect(cards.size).toBe(150);
    for (const [head, asked] of want) expect(cards.get(head)).toEqual([asked]);
    expect(unresolved).toEqual(refs.filter((_, i) => i % 4 === 3).map(show));
    // The client's token is the spine's, byte for byte; every call carried a verified, entitled assertion.
    expect(harness.spine.productCalls.map((c) => c.request.pageToken)).toEqual(['', ...tokens.slice(0, -1)]);
    expect(harness.spine.productCalls.every((c) => c.entitlementOutcome === 'granted' && c.entitled)).toBe(true);
  });

  it('a token is bound to the batch: one issued for a ph batch is refused for another batch, INVALID_ARGUMENT', async () => {
    harness = await start();
    for (let i = 0; i < 60; i += 1) byNative.set(String(20_000 + i), headOf(String(20_000 + i)));
    const a = Array.from({ length: 60 }, (_, i) => headRef(ph('mfc', String(20_000 + i))));
    const first = await harness.catalog.getProducts({ refs: a, pageSize: 50 });
    expect(first.nextPageToken).not.toBe('');
    const b = [...a.slice(0, 59), headRef(ph('mfc', '29999'))];
    await expect(harness.catalog.getProducts({ refs: b, pageSize: 50, pageToken: first.nextPageToken })).rejects.toMatchObject({ code: Code.InvalidArgument });
    // ... and the same token with its own batch serves the rest.
    const second = await harness.catalog.getProducts({ refs: a, pageSize: 50, pageToken: first.nextPageToken });
    expect(second.products).toHaveLength(10);
    expect(second.nextPageToken).toBe('');
  });
});

describe('the display restriction on the real product applies when it is asked through ph(N)', () => {
  it('the same content level (nsfw) and the same redaction as asked by its head, entitled or not', async () => {
    byNative.set('777', headOf('777'));
    r18.add(headOf('777'));
    const strip = (r: Awaited<ReturnType<Client<typeof CatalogService>['getProducts']>>) => ({ ...r.products[0]!, requestedAs: [] });
    harness = await start({ allow: true, requireAssertion: true });
    const viaPh = await harness.catalog.getProducts({ refs: [headRef(ph('mfc', '777'))] });
    const viaHead = await harness.catalog.getProducts({ refs: [headRef(headOf('777'))] });
    expect(viaPh.products[0]!.contentLevel?.value).toBe('nsfw');
    expect(strip(viaPh)).toEqual(strip(viaHead));
    expect(harness.spine.productCalls.map((c) => c.entitled)).toEqual([true, true]);
    await stop();
    // Unentitled: no assertion is minted, and the spine redacts the ph read exactly as the head read.
    harness = await start({ allow: false, requireAssertion: false });
    const redactedPh = await harness.catalog.getProducts({ refs: [headRef(ph('mfc', '777'))] });
    const redactedHead = await harness.catalog.getProducts({ refs: [headRef(headOf('777'))] });
    expect(harness.spine.productCalls.map((c) => c.entitled)).toEqual([false, false]);
    expect(redactedPh.products[0]!.contentLevel?.value).toBe('nsfw');
    expect(strip(redactedPh)).toEqual(strip(redactedHead));
  });
});
