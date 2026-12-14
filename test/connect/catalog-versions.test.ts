// LIST VERSIONS (catalog.proto, contract 0.11.0): GetProductImages issues a version with each whole
// list and, when the request carries `known`, answers "unchanged" for a list the client already holds.
// Rules A-G of catalog.proto are the spec; each test names the rule it holds the coordinator to.
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { create, fromJson, toBinary } from '@bufbuild/protobuf';
import { GetProductImagesResponseSchema as WireImagesResponseSchema } from '@figurecollecting/ingest-contract/read';
import { ProductImageSchema } from '@figurecollecting/fc-api-contract';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { MAX_FIRST_HEAD_READS, MAX_SPINE_IMAGE_READS } from '../../src/connect/catalog.js';
import type { DisplayRestriction } from '../../src/display/restrictions.js';
import type { DisplayRestrictionSource } from '../../src/display/source.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { resetEntitlementGrantsForTest, resetEntitlementSigningForTest } from '../../src/entitlements/index.js';
import { startTelemetry, type Telemetry } from '../../src/platform/telemetry.js';
import { generateTestSigningKey } from '../helpers/entitlementVerifier.js';
import { startFakeSpineRead, type FakeSpineRead, type FakeSpineReadOptions } from '../helpers/fakeSpineRead.js';
import { startFakeOpenFga, type FakeOpenFga } from '../helpers/fakeOpenFga.js';
import { parseLine } from '../helpers/syncLog.js';

const KID = 'ent-test';
const SUB = 'user-1';
const NOW = new Date('2026-10-11T12:00:00.000Z');
const MEDIA = 'https://images.figurecollecting.test/d';
const H1 = '11111111-1111-4111-8111-111111111111';
const sha = (c: string): string => c.repeat(64);
const ENV_KEYS = ['OPENFGA_GRPC_URL', 'OPENFGA_STORE_ID', 'OPENFGA_API_TOKEN', 'ENTITLEMENT_SIGNING_KEY_PEM', 'ENTITLEMENT_SIGNING_KID'] as const;
const stubDb = { query: async () => ({ rows: [{ ok: 1 }] }) } as never;

interface Row {
  role: string;
  primary: boolean;
  derivativeSha256: string;
  url?: string;
  [extra: string]: unknown;
}
const row = (c: string, extra: Partial<Row> = {}): Row => ({ role: 'gallery', primary: false, derivativeSha256: sha(c), url: `${MEDIA}/${sha(c)}`, ...extra });
const page = (products: { productId: string; images: Row[] }[], nextPageToken = '') =>
  create(WireImagesResponseSchema, { imagesJson: JSON.stringify({ products, coverage: {} }), nextPageToken });

interface Harness {
  baseUrl: string;
  spine: FakeSpineRead;
  fga: FakeOpenFga;
  app: FastifyInstance;
  lines: Record<string, unknown>[];
}

let harness: Harness | null = null;
let saved: Record<string, string | undefined> = {};
let telemetry: Telemetry;

beforeAll(() => {
  telemetry = startTelemetry({ env: {}, serviceName: 'fc-coordinator-test' });
});
afterAll(async () => {
  await telemetry.shutdown();
});

async function start(
  options: Omit<FakeSpineReadOptions, 'keys'> & {
    restrictions?: DisplayRestrictionSource;
    imageTiers?: boolean;
    mediaBaseUrl?: string;
    now?: () => Date;
  } = {},
): Promise<Harness> {
  const kp = generateTestSigningKey(KID);
  process.env['ENTITLEMENT_SIGNING_KEY_PEM'] = kp.privatePem;
  process.env['ENTITLEMENT_SIGNING_KID'] = KID;
  const fga = await startFakeOpenFga(() => true);
  process.env['OPENFGA_GRPC_URL'] = fga.baseUrl;
  process.env['OPENFGA_STORE_ID'] = '01KXA5NRJYR0GYKX4NWQ2ANDZS';
  process.env['OPENFGA_API_TOKEN'] = 'test-preshared-key-never-logged';
  const { restrictions, imageTiers, mediaBaseUrl, now, ...spineOptions } = options;
  const spine = await startFakeSpineRead({ keys: kp.keys, ...spineOptions });
  const spineRead = new SpineReadClient(spine.baseUrl);
  const lines: Record<string, unknown>[] = [];
  const app = buildApp({
    db: stubDb,
    logLevel: 'debug',
    logSink: (line) => lines.push(parseLine(line)),
    compare: {
      spineRead,
      resolveIdentity: () => ({ sub: SUB }),
      catalog: {
        spineRead,
        mediaBaseUrl: mediaBaseUrl ?? MEDIA,
        now: now ?? (() => NOW),
        ...(restrictions !== undefined ? { restrictions } : {}),
        ...(imageTiers !== undefined ? { imageTiers } : {}),
      },
    },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return { baseUrl, spine, fga, app, lines };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  resetEntitlementGrantsForTest();
  resetEntitlementSigningForTest();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  resetEntitlementGrantsForTest();
  if (harness) {
    await harness.app.close();
    await harness.spine.close();
    await harness.fga.close();
    harness = null;
  }
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k] as string;
  }
  resetEntitlementSigningForTest();
  vi.restoreAllMocks();
});

/** A Connect JSON POST exactly as a browser client sends it, through the real fastify router. */
const postJson = (h: Harness, body: unknown): Promise<Response> =>
  fetch(`${h.baseUrl}/coordinator.v1.CatalogService/GetProductImages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
    body: JSON.stringify(body),
  });

// ---------------------------------------------------------------------------
// The spine, as fc-aggregation pages it: rows grouped by head in request order (a merged id read as
// its head, each head once), cut by ROW at the request's page size, the token an offset.
// ---------------------------------------------------------------------------
type Lists = Record<string, Row[]>;
const spineOf =
  (lists: () => Lists, aliases: Record<string, string> = {}) =>
  (call: { request: { productIds: string[]; pageSize: number; pageToken: string } }) => {
    const seen = new Set<string>();
    const flat: { head: string; row: Row }[] = [];
    for (const id of call.request.productIds) {
      const head = aliases[id] ?? id;
      if (seen.has(head)) continue;
      seen.add(head);
      for (const r of lists()[head] ?? []) flat.push({ head, row: r });
    }
    const offset = call.request.pageToken === '' ? 0 : Number(call.request.pageToken);
    const size = call.request.pageSize === 0 ? 50 : call.request.pageSize;
    const cut = flat.slice(offset, offset + size);
    const products: { productId: string; images: Row[] }[] = [];
    for (const { head, row: r } of cut) {
      const last = products[products.length - 1];
      if (last !== undefined && last.productId === head) last.images.push(r);
      else products.push({ productId: head, images: [r] });
    }
    return page(products, offset + size < flat.length ? String(offset + size) : '');
  };

const hex = (s: string): string => createHash('sha256').update(s).digest('hex');
const headId = (n: number): string => `${hex(`head-${n}`).slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** n distinct rows for a head, the first its primary. */
const rowsFor = (head: string, n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ role: 'gallery', primary: i === 0, derivativeSha256: hex(`${head}:${i}`), url: `${MEDIA}/${hex(`${head}:${i}`)}` }));

interface WireImage {
  derivativeId: string;
  primary?: boolean;
  [k: string]: unknown;
}
interface WireList {
  headId: string;
  images: WireImage[];
  version?: string;
}
interface WirePage {
  products?: WireList[];
  nextPageToken?: string;
  unchangedHeadIds?: string[];
}
interface Known {
  headId: string;
  version: string;
}
interface Ask {
  headIds: string[];
  pageSize?: number;
  known?: Known[];
}

async function call(h: Harness, body: Ask & { pageToken?: string }): Promise<WirePage> {
  const res = await postJson(h, body);
  const json = (await res.json()) as WirePage & { code?: string; message?: string };
  if (res.status !== 200) throw Object.assign(new Error(`${res.status} ${json.code}: ${json.message}`), { code: json.code, status: res.status });
  return json;
}
/** A whole batch: every page followed until the token is empty, as rule C requires of an answer. */
async function batch(h: Harness, ask: Ask): Promise<WirePage[]> {
  const pages: WirePage[] = [];
  let pageToken = '';
  for (let i = 0; i < 2000; i += 1) {
    const p = await call(h, { ...ask, ...(pageToken === '' ? {} : { pageToken }) });
    pages.push(p);
    pageToken = p.nextPageToken ?? '';
    if (pageToken === '') return pages;
  }
  throw new Error('batch did not end');
}
const listsOf = (pages: WirePage[]): WireList[] => pages.flatMap((p) => p.products ?? []);
const unchangedOf = (pages: WirePage[]): string[] => pages.flatMap((p) => p.unchangedHeadIds ?? []);
const rowsOf = (pages: WirePage[]): string[] => listsOf(pages).flatMap((l) => l.images.map((i) => `${l.headId}:${i.derivativeId}`));
const versionsOf = (pages: WirePage[]): Record<string, string> =>
  Object.fromEntries(listsOf(pages).filter((l) => (l.version ?? '') !== '').map((l) => [l.headId, l.version!]));
const knownOf = (versions: Record<string, string>): Known[] => Object.entries(versions).map(([headId, version]) => ({ headId, version }));

/** The version as item 2 of the acceptance list defines it, computed here independently of src/. */
const expectedVersion = (list: WireList): string => {
  const h = createHash('sha256');
  h.update(Buffer.from('fc.piv1\0', 'utf8'));
  h.update(Buffer.from(list.headId, 'utf8'));
  for (const img of list.images) {
    const bytes = toBinary(ProductImageSchema, fromJson(ProductImageSchema, img as never));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.length);
    h.update(len);
    h.update(bytes);
  }
  return `1.${h.digest().subarray(0, 16).toString('base64url')}`;
};

const sourceOf = (restrictions: DisplayRestriction[]): DisplayRestrictionSource => ({
  current: async () => ({ restrictions, productIdsFor: (h: string) => [h] }),
});
const r = (rule: string, level: string, subject: string, scope: string): DisplayRestriction => ({ rule, level, subject, scope });
/** A mutable restriction set: the "since the client stored its list" of rule E. */
const liveSource = (): DisplayRestrictionSource & { set: DisplayRestriction[] } => {
  const s = { set: [] as DisplayRestriction[], current: async () => ({ restrictions: s.set, productIdsFor: (h: string) => [h] }) };
  return s;
};

const H2 = '22222222-2222-4222-8222-222222222222';
const H3 = '33333333-3333-4333-8333-333333333333';
const MERGED = '99999999-9999-4999-8999-999999999999';
const STALE = '1.stale-version-the-server-never-issued';

describe('rule A: a version on each whole list, with or without known', () => {
  it('sets "1." + base64url of the truncated SHA-256 over the head and each image as sent', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: [row('a', { primary: true }), row('b')] })) });
    const [list] = listsOf(await batch(harness, { headIds: [H1] }));
    expect(list!.version).toMatch(/^1\.[A-Za-z0-9_-]{22}$/);
    expect(list!.version).toBe(expectedVersion(list!));
  });

  it('is the same across calls, replicas and page sizes for an unchanged list', async () => {
    const lists = (): Lists => ({ [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 3) });
    harness = await start({ respondImages: spineOf(lists) });
    const seen = new Set<string>();
    for (const pageSize of [0, 7, 200]) {
      for (const known of [undefined, [{ headId: H2, version: STALE }]]) {
        const v = versionsOf(await batch(harness, { headIds: [H1, H2], pageSize, ...(known ? { known } : {}) }));
        expect(Object.keys(v).sort()).toEqual([H1, H2].sort());
        seen.add(JSON.stringify(v));
      }
    }
    const other = await start({ respondImages: spineOf(lists) });
    try {
      seen.add(JSON.stringify(versionsOf(await batch(other, { headIds: [H1, H2] }))));
    } finally {
      await other.app.close();
      await other.spine.close();
      await other.fga.close();
    }
    expect(seen.size).toBe(1);
  });

  it('without known pages exactly as before (rule B) and leaves a head that spans pages with no version on any page', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 3), [H3]: rowsFor(H3, 3) })) });
    const pages = await batch(harness, { headIds: [H1, H2, H3], pageSize: 4 });
    expect(pages.map((p) => (p.products ?? []).map((l) => [l.headId, l.images.length, (l.version ?? '') !== '']))).toEqual([
      [[H1, 3, true], [H2, 1, false]],
      [[H2, 2, false], [H3, 2, false]],
      [[H3, 1, false]],
    ]);
  });
});

describe('rule E: the version changes with anything this caller is sent', () => {
  const MASKED_TH = Uint8Array.from([0x3c, 0x18, 0x06, 0x06, 0x0a, 0x7f, 0x86, 0x88]);
  const PLAIN_TH = Uint8Array.from([0x2b, 0x08, 0x06, 0x06, 0x0a, 0x7f, 0x86, 0x89]);
  const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');
  const GROUNDING = { bottomMarginFrac: '0.05', contactBand: { centerXFrac: '0.5', widthFrac: '0.4' } };
  const mask = (media: string, over: Record<string, unknown> = {}) => ({
    maskSha256: sha('9'),
    contentType: 'image/png',
    pipelineVersion: 'mask-v2',
    generatedAt: '2026-10-11 00:00:00+00',
    url: `${media}/${sha('9')}`,
    grounding: GROUNDING,
    thumbhash: b64(MASKED_TH),
    dominantColor: '#3a2b4c',
    ...over,
  });
  const tier = (media: string) => ({
    sha256: sha('7'),
    longEdgePx: '256',
    width: '181',
    height: '256',
    contentType: 'image/webp',
    bytes: '5120',
    url: `${media}/${sha('7')}`,
  });
  const full = (c: string, media: string, over: Record<string, unknown> = {}): Row => ({
    role: 'gallery',
    primary: false,
    derivativeSha256: sha(c),
    url: `${media}/${sha(c)}`,
    width: '600',
    height: '850',
    contentType: 'image/webp',
    thumbhash: b64(PLAIN_TH),
    dominantColor: '#fafaf8',
    grounding: GROUNDING,
    tiers: [tier(media)],
    ...over,
  });
  const base = (media = MEDIA): Row[] => [full('a', media, { primary: true, mask: mask(media) }), full('b', media), full('c', media)];

  const versionFor = async (lists: Lists, o: { restrictions?: DisplayRestriction[]; imageTiers?: boolean; mediaBaseUrl?: string } = {}): Promise<string> => {
    const h = await start({
      respondImages: spineOf(() => lists),
      imageTiers: o.imageTiers ?? true,
      ...(o.mediaBaseUrl !== undefined ? { mediaBaseUrl: o.mediaBaseUrl } : {}),
      ...(o.restrictions !== undefined ? { restrictions: sourceOf(o.restrictions) } : {}),
    });
    try {
      const [list] = listsOf(await batch(h, { headIds: [H1] }));
      expect(list!.version).toBe(expectedVersion(list!));
      return list!.version!;
    } finally {
      await h.app.close();
      await h.spine.close();
      await h.fga.close();
    }
  };

  it('differs for each single change: added, removed, reordered, primary, mask withheld, grounding, thumbhash, colour, tiers, media base', async () => {
    const b = base();
    const variants: Record<string, Promise<string>> = {
      base: versionFor({ [H1]: b }),
      added: versionFor({ [H1]: [...b, full('d', MEDIA)] }),
      removed: versionFor({ [H1]: b.slice(0, 2) }),
      reordered: versionFor({ [H1]: [b[0]!, b[2]!, b[1]!] }),
      primary: versionFor({ [H1]: [{ ...b[0]!, primary: false }, b[1]!, b[2]!] }),
      maskWithheld: versionFor({ [H1]: b }, { restrictions: [r('m1', 'image', sha('a'), 'no_mask')] }),
      grounding: versionFor({ [H1]: [b[0]!, full('b', MEDIA, { grounding: { ...GROUNDING, bottomMarginFrac: '0.06' } }), b[2]!] }),
      thumbhash: versionFor({ [H1]: [b[0]!, full('b', MEDIA, { thumbhash: b64(MASKED_TH) }), b[2]!] }),
      colour: versionFor({ [H1]: [b[0]!, full('b', MEDIA, { dominantColor: '#fafaf9' }), b[2]!] }),
      tiersOff: versionFor({ [H1]: b }, { imageTiers: false }),
      mediaBase: versionFor({ [H1]: base('https://images2.figurecollecting.test/d') }, { mediaBaseUrl: 'https://images2.figurecollecting.test/d' }),
    };
    const got: Record<string, string> = {};
    for (const [k, v] of Object.entries(variants)) got[k] = await v;
    expect(new Set(Object.values(got)).size).toBe(Object.keys(got).length);
  });
});

describe('rules C, D and E: unchanged only for the exact list now sent', () => {
  it('names a head unchanged, on one page, with no images, when known holds its version', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 2) })) });
    const v = versionsOf(await batch(harness, { headIds: [H1, H2] }));
    const pages = await batch(harness, { headIds: [H1, H2], known: knownOf(v) });
    expect(unchangedOf(pages)).toEqual([H1, H2]);
    expect(listsOf(pages)).toEqual([]);
  });

  it('answers a head in full, never unchanged, when a restriction now withholds an image its known version covered', async () => {
    const src = liveSource();
    harness = await start({ restrictions: src, respondImages: spineOf(() => ({ [H1]: [row('a', { primary: true }), row('b'), row('c')], [H2]: rowsFor(H2, 2) })) });
    const v = versionsOf(await batch(harness, { headIds: [H1, H2] }));
    src.set = [r('t1', 'image', sha('c'), 'no_display')];
    const pages = await batch(harness, { headIds: [H1, H2], known: knownOf(v) });
    expect(unchangedOf(pages)).toEqual([H2]);
    expect(listsOf(pages).map((l) => [l.headId, l.images.map((i) => i.derivativeId[0])])).toEqual([[H1, ['a', 'b']]]);
    expect(listsOf(pages)[0]!.version).not.toBe(v[H1]);
  });

  it('answers the promoted primary in full when the primary is now withheld', async () => {
    const src = liveSource();
    harness = await start({ restrictions: src, respondImages: spineOf(() => ({ [H1]: [row('a', { primary: true }), row('b'), row('c')] })) });
    const v = versionsOf(await batch(harness, { headIds: [H1] }));
    src.set = [r('t1', 'image', sha('a'), 'no_display')];
    const pages = await batch(harness, { headIds: [H1], known: knownOf(v) });
    expect(unchangedOf(pages)).toEqual([]);
    expect(listsOf(pages).map((l) => l.images.map((i) => `${i.derivativeId[0]}${i.primary === true ? '*' : ''}`))).toEqual([['b*', 'c']]);
  });

  it('leaves a known head whose every image is now withheld absent from both products and unchanged_head_ids', async () => {
    const src = liveSource();
    harness = await start({ restrictions: src, respondImages: spineOf(() => ({ [H1]: [row('a', { primary: true }), row('b')], [H2]: rowsFor(H2, 2) })) });
    const v = versionsOf(await batch(harness, { headIds: [H1, H2] }));
    src.set = [r('t1', 'product', H1, 'no_display')];
    const pages = await batch(harness, { headIds: [H1, H2], known: knownOf(v) });
    expect(unchangedOf(pages)).toEqual([H2]);
    expect(listsOf(pages)).toEqual([]);
  });

  it('never names unchanged a head with nothing shown, even when known holds the empty list\'s version', async () => {
    harness = await start({
      restrictions: sourceOf([r('t1', 'product', H1, 'no_display')]),
      respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 2), [H2]: rowsFor(H2, 1) })),
    });
    // The version of an empty list for H1: anyone can compute it from the scheme.
    const emptyList = `1.${createHash('sha256').update(Buffer.from('fc.piv1\0')).update(H1).digest().subarray(0, 16).toString('base64url')}`;
    for (const pageSize of [1, 2, 200]) {
      const pages = await batch(harness, { headIds: [H1, H2], pageSize, known: [{ headId: H1, version: emptyList }] });
      expect(unchangedOf(pages)).toEqual([]);
      expect(listsOf(pages).map((l) => l.headId)).toEqual([H2]);
    }
  });

  it('answers a known entry whose id resolves to another head (a merged id) in full, under the head', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 2) }), { [MERGED]: H1 }) });
    const v = versionsOf(await batch(harness, { headIds: [H1] }));
    const pages = await batch(harness, { headIds: [MERGED], known: [{ headId: MERGED, version: v[H1]! }] });
    expect(unchangedOf(pages)).toEqual([]);
    expect(listsOf(pages).map((l) => [l.headId, l.images.length, l.version])).toEqual([[H1, 2, v[H1]]]);
  });

  it('names the head the requested ids resolve to in unchanged_head_ids', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 2), [H2]: rowsFor(H2, 1) }), { [MERGED]: H1 }) });
    const v = versionsOf(await batch(harness, { headIds: [H1, H2] }));
    const pages = await batch(harness, { headIds: [MERGED, H2, H1], known: knownOf(v) });
    expect(unchangedOf(pages)).toEqual([H1, H2]);
    expect(listsOf(pages)).toEqual([]);
  });

  it('never names unchanged a head known gave another version', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 2) })) });
    const pages = await batch(harness, { headIds: [H1], known: [{ headId: H1, version: STALE }] });
    expect(unchangedOf(pages)).toEqual([]);
    expect(listsOf(pages).map((l) => l.images.length)).toEqual([2]);
  });
});

describe('rule B: with known, pages are cut only between heads', () => {
  const lists = (): Lists => ({ [H1]: rowsFor(H1, 4), [H2]: rowsFor(H2, 3), [H3]: rowsFor(H3, 3) });
  const known = [{ headId: H3, version: STALE }];

  it('keeps every head whole within page_size, and the head ending on the page\'s last row keeps its version', async () => {
    harness = await start({ respondImages: spineOf(lists) });
    const pages = await batch(harness, { headIds: [H1, H2, H3], pageSize: 7, known });
    expect(pages.map((p) => (p.products ?? []).map((l) => [l.headId, l.images.length, l.version === expectedVersion(l)]))).toEqual([
      [[H1, 4, true], [H2, 3, true]],
      [[H3, 3, true]],
    ]);
  });

  it('splits only a head over page_size, with no version on any part, and versions the heads around it', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 2), [H2]: rowsFor(H2, 10), [H3]: rowsFor(H3, 3) })) });
    const pages = await batch(harness, { headIds: [H1, H2, H3], pageSize: 7, known });
    expect(pages.map((p) => (p.products ?? []).map((l) => [l.headId, l.images.length, (l.version ?? '') !== '']))).toEqual([
      [[H1, 2, true]],
      [[H2, 7, false]],
      [[H2, 3, false], [H3, 3, true]],
    ]);
  });

  it('keeps a head of exactly page_size whole, with its version', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 7), [H2]: rowsFor(H2, 1) })) });
    const pages = await batch(harness, { headIds: [H1, H2], pageSize: 7, known: [{ headId: H2, version: STALE }] });
    expect(pages.map((p) => (p.products ?? []).map((l) => [l.headId, l.images.length, (l.version ?? '') !== '']))).toEqual([[[H1, 7, true]], [[H2, 1, true]]]);
  });

  it.each([1, 7, 200])('never skips or repeats a row at page size %i, and no page carries more than page_size rows', async (pageSize) => {
    const many = (): Lists => ({ [H1]: rowsFor(H1, 5), [H2]: rowsFor(H2, 9), [H3]: rowsFor(H3, 1) });
    harness = await start({ respondImages: spineOf(many) });
    const plain = rowsOf(await batch(harness, { headIds: [H1, H2, H3], pageSize }));
    const pages = await batch(harness, { headIds: [H1, H2, H3], pageSize, known });
    expect(rowsOf(pages)).toEqual(plain);
    expect(plain).toHaveLength(15);
    for (const p of pages) expect((p.products ?? []).reduce((n, l) => n + l.images.length, 0)).toBeLessThanOrEqual(pageSize);
  });

  it('resumes from its own token at a head boundary, with withheld rows decided once', async () => {
    harness = await start({
      restrictions: sourceOf([r('t1', 'image', hex(`${H2}:1`), 'no_display')]),
      respondImages: spineOf(lists),
    });
    const plain = rowsOf(await batch(harness, { headIds: [H1, H2, H3], pageSize: 7 }));
    const before = harness.lines.filter((l) => l['msg'] === 'display restriction withheld').length;
    const pages = await batch(harness, { headIds: [H1, H2, H3], pageSize: 5, known });
    expect(rowsOf(pages)).toEqual(plain);
    expect(before).toBe(1);
    expect(harness.lines.filter((l) => l['msg'] === 'display restriction withheld').length - before).toBe(before);
    // H1 (4 rows) leaves no room for H2 (2 shown): H2 is read, put back, and read again on page 2.
    expect(pages.map((p) => (p.products ?? []).map((l) => l.headId))).toEqual([[H1], [H2, H3]]);
  });
});

describe('rule A: where a call starts and stops', () => {
  it('versions a head that starts mid spine page, after a cut its own token made between heads (without known)', async () => {
    harness = await start({
      restrictions: sourceOf([r('t1', 'image', sha('x'), 'no_display')]),
      respondImages: spineOf(() => ({ [H1]: [row('x', { primary: true }), row('b'), row('c')], [H2]: [row('d', { primary: true }), row('e')] })),
    });
    const pages = await batch(harness, { headIds: [H1, H2], pageSize: 2 });
    expect(pages.map((p) => (p.products ?? []).map((l) => [l.headId, l.images.length, l.version === expectedVersion(l)]))).toEqual([
      [[H1, 2, true]],
      [[H2, 2, true]],
    ]);
  });

  it('reads on past the read bound until the call\'s first head ends, so a head that fits page_size stays whole', async () => {
    // 18 rows no client may fetch (not under the media base), then one it may: 19 spine rows at page size 1.
    const hidden = Array.from({ length: 18 }, (_, i) => ({ role: 'gallery', primary: false, derivativeSha256: hex(`hidden:${i}`), url: 'https://elsewhere.test/x' }));
    harness = await start({ respondImages: spineOf(() => ({ [H1]: [...hidden, row('b', { primary: true })], [H2]: [row('d', { primary: true })] })) });
    const pages = await batch(harness, { headIds: [H1, H2], pageSize: 1, known: [{ headId: H2, version: STALE }] });
    expect(pages.map((p) => (p.products ?? []).map((l) => [l.headId, l.images.length, l.version === expectedVersion(l)]))).toEqual([
      [[H1, 1, true]],
      [[H2, 1, true]],
    ]);
    const counts = harness.lines.filter((l) => l['msg'] === 'image lists versioned');
    expect(counts.map((l) => [l['split_heads'], l['extra_reads'], l['capped_heads']])).toEqual([[0, 1, 0], [0, 0, 0]]);
    // 16 reads at page size 1, one long read at 200, and one read that re-aligns the cut for any replica.
    expect(harness.spine.imageCalls.slice(0, 18).map((c) => c.request.pageSize)).toEqual([...Array(16).fill(1), 200, 3]);
  });

  it('marks no cut at a withheld row, and refuses to cut where the spine changed under its re-aligning read', async () => {
    const hidden = Array.from({ length: 18 }, (_, i) => ({ role: 'gallery', primary: false, derivativeSha256: hex(`hidden:${i}`), url: 'https://elsewhere.test/x' }));
    const lists = (): Lists => ({ [H1]: [...hidden, row('b', { primary: true })], [H2]: [row('d', { primary: true }), row('e')] });
    let shrink = false;
    const spine = spineOf(lists);
    harness = await start({
      restrictions: sourceOf([r('t1', 'image', sha('d'), 'no_display')]),
      respondImages: (c) => (shrink && c.request.pageSize === 3 ? page([], '') : spine(c)),
    });
    const known = [{ headId: H2, version: STALE }];
    const pages = await batch(harness, { headIds: [H1, H2], pageSize: 1, known });
    // H2's first row is withheld, so the cut before it carries no mark and H2 is not known whole (rule A).
    expect(pages.map((p) => (p.products ?? []).map((l) => [l.headId, l.images.length, (l.version ?? '') !== '']))).toEqual([
      [[H1, 1, true]],
      [[H2, 1, false]],
    ]);
    shrink = true;
    await expect(call(harness, { headIds: [H1, H2], pageSize: 1, known })).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('splits the first head only at MAX_FIRST_HEAD_READS, with no version, and a later call carries on', async () => {
    // A head of 20,000 rows no client may fetch (more than 16 + 64 x 200), then a head with one it may.
    const END = 20_000;
    // Its primary (row 0) is one no client may fetch, and its last row is one it may: that row is owed the primary.
    const hiddenRow = (i: number): Row =>
      i === END - 1
        ? row('f')
        : { role: 'gallery', primary: i === 0, derivativeSha256: hex(`h:${i}`), url: 'https://elsewhere.test/x' };
    const long = (call: { request: { pageSize: number; pageToken: string } }) => {
      const offset = call.request.pageToken === '' ? 0 : Number(call.request.pageToken);
      const size = call.request.pageSize;
      const rows: { productId: string; images: Row[] }[] = [];
      for (let i = offset; i < Math.min(offset + size, END + 1); i += 1) {
        const [head, r] = i < END ? [H1, hiddenRow(i)] : [H2, row('d', { primary: true })];
        const last = rows[rows.length - 1];
        if (last !== undefined && last.productId === head) last.images.push(r);
        else rows.push({ productId: head, images: [r] });
      }
      return page(rows, offset + size <= END ? String(offset + size) : '');
    };
    harness = await start({ respondImages: long });
    const known = [{ headId: H2, version: STALE }];
    const first = await call(harness, { headIds: [H1, H2], pageSize: 1, known });
    expect(first.products ?? []).toEqual([]);
    // Cut at a spine page start (k = 0: any replica resumes it exactly), carrying H1's owed primary.
    expect(JSON.parse(Buffer.from(first.nextPageToken!.slice(3), 'base64url').toString('utf8'))).toEqual({
      s: String(16 + MAX_FIRST_HEAD_READS * 200),
      k: 0,
      n: 1,
      p: [H1],
    });
    expect(harness.spine.imageCalls).toHaveLength(16 + MAX_FIRST_HEAD_READS);
    expect(harness.lines.filter((l) => l['msg'] === 'image lists versioned').map((l) => [l['split_heads'], l['extra_reads'], l['capped_heads']])).toEqual([
      [1, MAX_FIRST_HEAD_READS, 1],
    ]);
    // The rest of H1 is not whole in any later call: it is never versioned, and the batch ends with H2 whole.
    const pages: WirePage[] = [first];
    let token = first.nextPageToken!;
    while (token !== '') {
      const p = await call(harness, { headIds: [H1, H2], pageSize: 1, known, pageToken: token });
      expect(p.nextPageToken).not.toBe(token);
      pages.push(p);
      token = p.nextPageToken ?? '';
    }
    // H1's rest is sent with no version, its one image promoted across the split; H2 is whole.
    expect(listsOf(pages).map((l) => [l.headId, l.images.map((i) => `${i.derivativeId[0]}${i.primary === true ? '*' : ''}`), l.version ?? ''])).toEqual([
      [H1, ['f*'], ''],
      [H2, ['d*'], expectedVersion(listsOf(pages)[1]!)],
    ]);
  });

  it.each([6_000, 2_600])('keeps every head that fits page_size whole when each spine read costs %i ms of the budget', async (step) => {
    const sizes = [1, 3, 4, 9, 2, 5];
    const heads = Array.from({ length: 12 }, (_, i) => headId(9000 + i));
    const lists = Object.fromEntries(heads.map((h, i) => [h, rowsFor(h, sizes[i % 6]!)]));
    let t = NOW.getTime();
    harness = await start({ respondImages: spineOf(() => lists), now: () => new Date((t += step)) });
    for (const pageSize of [1, 2, 4, 8]) {
      const pages = await batch(harness, { headIds: heads, pageSize, known: heads.map((h) => ({ headId: h, version: STALE })) });
      expect(rowsOf(pages)).toEqual(heads.flatMap((h) => lists[h]!.map((x) => `${h}:${x.derivativeSha256}`)));
      for (const h of heads) {
        const parts = listsOf(pages).filter((l) => l.headId === h);
        if (lists[h]!.length > pageSize) continue;
        expect(parts, `ps=${pageSize} ${h}`).toHaveLength(1);
        expect(parts[0]!.version).toBe(expectedVersion(parts[0]!));
      }
    }
  });

  it('a head over page_size is split, and every cut it leaves resumes on any replica (k within page_size)', async () => {
    let t = NOW.getTime();
    const lists = (): Lists => ({ [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 9), [H3]: rowsFor(H3, 2) });
    harness = await start({ respondImages: spineOf(lists), now: () => new Date((t += 6_000)) });
    const plain = rowsOf(await batch(harness, { headIds: [H1, H2, H3], pageSize: 2 }));
    const pages = await batch(harness, { headIds: [H1, H2, H3], pageSize: 4, known: [{ headId: H3, version: STALE }] });
    expect(rowsOf(pages)).toEqual(plain);
    for (const p of pages.slice(0, -1)) {
      const tok = p.nextPageToken!;
      if (!tok.startsWith('c1.')) continue;
      const c = JSON.parse(Buffer.from(tok.slice(3), 'base64url').toString('utf8')) as { k: number; n?: number };
      expect(c.k).toBeLessThan(4);
      expect(c.n ?? 4).toBe(4);
    }
    expect(listsOf(pages).filter((l) => l.headId !== H2).every((l) => l.version === expectedVersion(l))).toBe(true);
    // The budget sent the first heads into long reads, and their cuts were re-aligned to page_size.
    expect(harness.spine.imageCalls.some((c) => c.request.pageSize === 200)).toBe(true);
  });

  it('keeps its place when its time budget is spent before it reads a row', async () => {
    let t = NOW.getTime();
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 2), [H2]: rowsFor(H2, 2) })), now: () => new Date((t += 6_000)) });
    // A token between heads, at row 9 of the first spine page (2 rows at page size 2): nothing on it to read.
    const token = `c1.${Buffer.from(JSON.stringify({ s: '', k: 9, p: [], b: true })).toString('base64url')}`;
    const known = [{ headId: H1, version: STALE }];
    const first = await call(harness, { headIds: [H1, H2], pageSize: 2, known, pageToken: token });
    expect(first.products ?? []).toEqual([]);
    const rest = await batch(harness, { headIds: [H1, H2], pageSize: 2, known });
    const after = await call(harness, { headIds: [H1, H2], pageSize: 2, known, pageToken: first.nextPageToken! });
    // No row was read, so nothing marks the next page's first row as a head's first: no version (rule A).
    expect((after.products ?? []).map((l) => [l.headId, (l.version ?? '') !== ''])).toEqual([[H2, false]]);
    expect(listsOf(rest).map((l) => l.headId)).toEqual([H1, H2]);
  });

  it('never versions part of a head when a row ahead of a cut between heads is gone by the next call', async () => {
    const lists: Lists = { [H1]: rowsFor(H1, 2), [H2]: rowsFor(H2, 2), [H3]: rowsFor(H3, 3) };
    harness = await start({ respondImages: spineOf(() => lists) });
    const known = [H1, H2, H3].map((h) => ({ headId: h, version: STALE }));
    const p1 = await call(harness, { headIds: [H1, H2, H3], pageSize: 4, known });
    expect((p1.products ?? []).map((l) => l.headId)).toEqual([H1, H2]);
    lists[H1] = lists[H1]!.slice(1); // the spine's rows shift left by one under the token
    const p2 = await call(harness, { headIds: [H1, H2, H3], pageSize: 4, known, pageToken: p1.nextPageToken! });
    const h3 = (p2.products ?? []).find((l) => l.headId === H3)!;
    expect(h3.images).toHaveLength(2);
    expect(h3.version ?? '').toBe('');
  });

  it('neither repeats rows nor versions a repeat when page_size changes between pages', async () => {
    const lists: Lists = { [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 3), [H3]: rowsFor(H3, 6) };
    harness = await start({ respondImages: spineOf(() => lists) });
    const known = [{ headId: H3, version: STALE }];
    const pages = [await call(harness, { headIds: [H1, H2, H3], pageSize: 8, known })];
    while ((pages[pages.length - 1]!.nextPageToken ?? '') !== '') {
      pages.push(await call(harness, { headIds: [H1, H2, H3], pageSize: 4, known, pageToken: pages[pages.length - 1]!.nextPageToken! }));
    }
    expect(rowsOf(pages)).toEqual([H1, H2, H3].flatMap((h) => rowsFor(h, h === H3 ? 6 : 3).map((x) => `${h}:${x.derivativeSha256}`)));
    for (const l of listsOf(pages)) if ((l.version ?? '') !== '') expect(listsOf(pages).filter((m) => m.headId === l.headId)).toHaveLength(1);
  });

  it.each([{ b: false }, { b: 'yes' }, { b: 1 }])('refuses a token whose head-boundary mark is %o', async (mark) => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 2) })) });
    const token = `c1.${Buffer.from(JSON.stringify({ s: '', k: 1, p: [], ...mark })).toString('base64url')}`;
    await expect(call(harness, { headIds: [H1], pageToken: token })).rejects.toMatchObject({ code: 'invalid_argument' });
  });
});

describe('rule B: a batch of unchanged heads is answered in few calls', () => {
  it('answers 200 unchanged heads of 13 rows in at most 2 calls', async () => {
    const heads = Array.from({ length: 200 }, (_, i) => headId(i));
    const lists = Object.fromEntries(heads.map((h) => [h, rowsFor(h, 13)]));
    harness = await start({ respondImages: spineOf(() => lists) });
    const v = versionsOf(await batch(harness, { headIds: heads, pageSize: 200, known: [{ headId: heads[0]!, version: STALE }] }));
    expect(Object.keys(v)).toHaveLength(200);
    const pages = await batch(harness, { headIds: heads, pageSize: 200, known: knownOf(v) });
    expect(pages.length).toBeLessThanOrEqual(2);
    expect(unchangedOf(pages).sort()).toEqual([...heads].sort());
    expect(listsOf(pages)).toEqual([]);
  });

  it('reads past the old bound while the call\'s time budget lasts, and stops when it is spent', async () => {
    const heads = Array.from({ length: 40 }, (_, i) => headId(i));
    const lists = Object.fromEntries(heads.map((h) => [h, rowsFor(h, 13)]));
    let t = NOW.getTime();
    let step = 0;
    harness = await start({ respondImages: spineOf(() => lists), now: () => new Date((t += step)) });
    const v = versionsOf(await batch(harness, { headIds: heads, pageSize: 50, known: [{ headId: heads[0]!, version: STALE }] }));
    expect(Object.keys(v)).toHaveLength(40);
    // 520 rows at 50 a read: 11 spine reads, past the 4 of an unversioned call, within one versioned call.
    const quick = await batch(harness, { headIds: heads, pageSize: 50, known: knownOf(v) });
    expect(quick).toHaveLength(1);
    expect(unchangedOf(quick)).toHaveLength(40);
    // Each read now costs 2 s of the call's budget: the call stops early and the batch still ends whole.
    step = 2_000;
    const slow = await batch(harness, { headIds: heads, pageSize: 50, known: knownOf(v) });
    expect(slow.length).toBeGreaterThan(11 / MAX_SPINE_IMAGE_READS);
    expect(unchangedOf(slow).sort()).toEqual([...heads].sort());
    expect(listsOf(slow)).toEqual([]);
  });
});

describe('rule F: known is validated before any spine call', () => {
  const HX = 'abcdef00-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const heads = [H1, H2, HX];
  const cases: [string, Known[], string[]?][] = [
    ['more than 200 entries', Array.from({ length: 201 }, () => ({ headId: H1, version: 'v' }))],
    ['a head_id not in head_ids', [{ headId: H3, version: 'v' }]],
    ['a head_id not exactly as head_ids names it', [{ headId: HX.toUpperCase(), version: 'v' }]],
    ['a duplicate', [{ headId: H1, version: 'v' }, { headId: H1, version: 'w' }]],
    ['a version over 64 characters', [{ headId: H1, version: 'v'.repeat(65) }]],
    ['an empty version', [{ headId: H1, version: '' }]],
    ['a space in the version', [{ headId: H1, version: 'a b' }]],
    ['a DEL in the version', [{ headId: H1, version: 'a\u007f' }]],
    ['a control character in the version', [{ headId: H1, version: 'a\tb' }]],
    ['a non-ASCII version', [{ headId: H1, version: 'café' }]],
  ];
  it.each(cases)('refuses %s with INVALID_ARGUMENT', async (_what, known) => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 1) })) });
    await expect(call(harness, { headIds: heads, known })).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(harness.spine.imageCalls).toHaveLength(0);
  });

  it('accepts a version of 1 and of 64 printable characters, from ! to ~', async () => {
    harness = await start({ respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 1), [H2]: rowsFor(H2, 1) })) });
    const pages = await batch(harness, { headIds: heads, known: [{ headId: H1, version: '!' }, { headId: H2, version: '~'.repeat(64) }] });
    expect(listsOf(pages).map((l) => l.headId)).toEqual([H1, H2]);
  });
});

describe('logs: counts only', () => {
  it('logs the versioned call as counts, never the known heads or versions, and every denial once as before', async () => {
    const restrictions = [r('t1', 'image', hex(`${H2}:0`), 'no_display')];
    const lists = (): Lists => ({ [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 3), [H3]: rowsFor(H3, 2) });
    harness = await start({ restrictions: sourceOf(restrictions), respondImages: spineOf(lists) });
    const v = versionsOf(await batch(harness, { headIds: [H1, H2, H3] }));
    // The same line, but for the request's own trace and time.
    const denialLines = () =>
      harness!.lines
        .filter((l) => l['msg'] === 'display restriction withheld')
        .map(({ span_id: _s, trace_id: _t, time: _time, ...rest }) => rest);
    const plainDenials = denialLines();
    expect(plainDenials).toHaveLength(1);
    harness.lines.length = 0;
    await batch(harness, { headIds: [H1, H2, H3], known: [{ headId: H1, version: v[H1]! }, { headId: H3, version: STALE }] });
    expect(denialLines()).toEqual(plainDenials);
    const counts = harness.lines.filter((l) => l['msg'] === 'image lists versioned');
    expect(counts).toHaveLength(1);
    expect(counts[0]).toMatchObject({ known: 2, unchanged: 1, sent_heads: 2, sent_rows: 4, split_heads: 0 });
    const text = JSON.stringify(harness.lines.filter((l) => l['msg'] !== 'display restriction withheld' && l['msg'] !== 'display evaluated'));
    for (const secret of [v[H1]!, STALE, H1, H3]) expect(text).not.toContain(secret);
  });
});

describe('logs: denials inside an unchanged head', () => {
  it('still logs each denial of an unchanged head, once', async () => {
    harness = await start({
      restrictions: sourceOf([r('t1', 'image', hex(`${H1}:1`), 'no_display')]),
      respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 1) })),
    });
    const v = versionsOf(await batch(harness, { headIds: [H1, H2] }));
    const plainDenials = harness.lines.filter((l) => l['msg'] === 'display restriction withheld').length;
    expect(plainDenials).toBe(1);
    harness.lines.length = 0;
    const pages = await batch(harness, { headIds: [H1, H2], known: knownOf(v) });
    expect(unchangedOf(pages)).toEqual([H1, H2]);
    expect(harness.lines.filter((l) => l['msg'] === 'display restriction withheld')).toHaveLength(1);
  });
});

describe('DISPLAY RESTRICTIONS: a withheld primary across a versioned split', () => {
  it('promotes the head\'s first shown image when the withheld primary was the only row read before the call stopped', async () => {
    let t = NOW.getTime();
    harness = await start({
      restrictions: sourceOf([r('t1', 'image', hex(`${H1}:0`), 'no_display')]),
      respondImages: spineOf(() => ({ [H1]: rowsFor(H1, 3), [H2]: rowsFor(H2, 1) })),
      now: () => new Date((t += 6_000)),
    });
    const pages = await batch(harness, { headIds: [H1, H2], pageSize: 1, known: [{ headId: H2, version: STALE }] });
    const h1 = listsOf(pages).filter((l) => l.headId === H1).flatMap((l) => l.images.map((i) => `${i.derivativeId}${i.primary === true ? '*' : ''}`));
    expect(h1).toEqual([`${hex(`${H1}:1`)}*`, hex(`${H1}:2`)]);
  });
});

describe('rule G: mixed builds', () => {
  it('answers 200 to a JSON request carrying a field this build may not know (the deploy-order premise)', async () => {
    harness = await start({ respondImages: () => page([{ productId: H1, images: [row('a', { primary: true })] }]) });
    const res = await postJson(harness, {
      headIds: [H1],
      known: [{ headId: H1, version: '1.AAAAAAAAAAAAAAAAAAAAAA' }],
      someFieldNoBuildKnows: 7,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { products: { headId: string; images: { derivativeId: string }[] }[] };
    expect(body.products.map((p) => [p.headId, p.images.map((i) => i.derivativeId)])).toEqual([[H1, [sha('a')]]]);
  });
});
