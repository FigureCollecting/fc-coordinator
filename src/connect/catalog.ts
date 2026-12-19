// ============================================================================
// coordinator.v1.CatalogService — product display cards for the client
// (plan WK-07, contract coordinator/v1/catalog.proto).
//
// UNLIKE CompareService, THIS IS NOT A PASS-THROUGH. Compare hands the spine's
// result back byte for byte; a catalog answer is instead MAPPED onto a small
// typed ProductCard through an explicit allowlist. The reason is where the
// answer goes: a card is cached on the phone and replayed offline, bytes already
// on a phone cannot be revoked, and the spine's display record carries EVERY
// winning claim for the product — including keys that name a store's original
// image (imageUrl, images.url, ...) and keys nobody has registered at all. A
// card therefore carries exactly the fields toProductCard names (its texts from
// CARD_TEXT_ALLOWLIST, its price from priceHeadline.ts), and nothing else can
// reach it: there is no generic attribute bag to leak through.
//
// WHAT IT SHARES WITH COMPARE: the edge authenticates upstream of here; the
// entitlement assertion is minted SERVER-SIDE for the caller on every spine
// call and travels as metadata; a denial is not an error; the spine's error
// MESSAGE is never relayed.
//
// PAGING IS PASSED THROUGH one page to one page (catalog.proto): the spine's
// token is opaque and already bound to the ref list, and its first page alone
// carries `unresolved`. The coordinator neither follows nor rewrites tokens, so
// a client page is a spine page and the two can never disagree about position.
//
// SEARCH IS A PASS-THROUGH OF THE SAME KIND (WK-17). SearchProducts sends the
// query to read.v1 SpineRead.SearchProducts AS TYPED (the spine normalizes it
// and binds its keyset token to its own form), forwards one page for one page,
// and maps each hit through the same allowlist as GetProducts. Only what the
// contract states as a number is checked here first: an empty query, and one
// over 256 code points in the NFKC-normalized, White_Space-trimmed form (a raw
// query too long ever to come within 256 is refused before it is normalized).
// The page size is capped at 50 on the way out, and a spine page over 50 is
// refused rather than truncated. A spine refusal of a STALE token (ErrorInfo
// TOKEN_EXPIRED_OR_REBASED in figurecollecting.com) reaches the client as
// INVALID_ARGUMENT carrying that same (domain, reason) pair, rebuilt here;
// nothing else of the spine's error does.
//
// IMAGES ARE OFF until a public media base is configured (MEDIA_PUBLIC_BASE_URL,
// unset by default — no derivative exists yet). Off means GetProductImages
// answers an empty page without asking the spine. On means a row is returned
// ONLY when its URL is exactly <base>/<derivative sha-256>.
//
// GetProductImages IS THE IMAGE-LIST CHOKEPOINT (ADDR-1, catalog.proto DISPLAY
// RESTRICTIONS) and the one exception to page pass-through. Every row is
// decided for the caller's viewer context (owner: every CatalogService call)
// by src/display/restrictions.ts against the restriction set of the moment
// (src/display/source.ts; unreadable = UNAVAILABLE, never an unevaluated
// image). A withheld row, like a row not under the media base, is dropped
// BEFORE the page is cut: the coordinator reads on into the spine's next pages
// to fill one (at most MAX_SPINE_IMAGE_READS spine reads per call) and, when it
// stops part-way through a spine page or owes a product its primary, hands the
// client its OWN token ("c1." + base64url JSON {s: the spine token of the page
// it stopped in, k: rows of that page already read, p: products owed a
// primary}). With nothing to carry, the spine's token goes back unchanged. The
// spine's image tokens are base64url and never contain a ".", so the two
// cannot be confused. A withheld primary is replaced by the first image of its
// product shown to the caller, on whatever page it falls; a restriction is
// never named, and every denial is logged with its rules.
//
// THE MASK, ITS GROUNDING AND THE APPEARANCE (contract 0.4.0 ProductImage;
// the spine's rows since fc-aggregation 0032) describe the image AS THIS
// CALLER IS SHOWN IT, so the decision applies them: the mask is sent only when
// no restriction withholds it and the spine serves it at exactly
// <base>/<mask id> (the derivative's rule); the grounding is the mask's, else
// the derivative's own alpha's, else unset; the thumbhash and colour are the
// ones with the mask applied only when the mask is sent. A withheld mask
// therefore never reaches the caller through a field derived from it, and a
// store's revocation (MASK-G: a source no_mask row, scripts/mask-store.sh)
// leaves its images' clean copies in the list without their masks, which is
// how a phone's next owned sync drops the masks it kept. top_margin_frac and
// the opaque box stay on the spine until CONTRACT-1 gives them fields.
//
// TIERS (contract 0.8.0 ImageTier; the spine's `tiers` on an image row and on
// its mask) HAVE NO STATUS OF THEIR OWN, and get no branch of their own here:
// an image's tiers are fields of the ProductImage and its mask's tiers fields
// of the ImageMask, so the decision that withholds either withholds its tiers.
// A tier is kept on the derivative's terms (a lowercase sha-256 served at
// exactly <base>/<sha>), as WebP, from 1 to 4,096 px on its long edge and not
// past the image's own long edge when the image's width and height are both
// known. One that fails is dropped ALONE: the image, its mask and its other
// tiers are sent. Each list goes out in ascending order of long edge, one tier
// per long edge (the first the spine listed), at most MAX_IMAGE_TIERS (the
// smallest). The address travels as the 32 raw bytes and no URL is sent.
// Tiers are sent only with MEDIA_IMAGE_TIERS=on; unset, blank or off sends none.
//
// LIST VERSIONS (contract 0.11.0, catalog.proto rules A-G). Every head whose
// WHOLE list for this caller is in one response gets a version: "1." and the
// base64url of the first 16 bytes of SHA-256 over "fc.piv1\0", the head id and,
// for each image as sent, its length (u32 big-endian) and toBinary(image). It
// is taken after every decision, so a withheld image or mask is never in it
// (rule E). A head is whole when this call read its first row (the first call
// of a batch, a row after another head's on the same read, or the row a token
// cut between heads marked, while that row is still there) and its last
// (another head's row, or the spine's end). Without `known` the pages are cut
// exactly as before and a head that spans pages has no version.
// With `known` (VERSIONED MODE, rule B) each head is read to its end before it
// is placed: unchanged (its version equals the known one: named, not sent),
// sent whole, absent (nothing shown, rule C), or left for the next page when
// it does not fit the page_size rows left. Only a head over page_size is sent
// split, with no version. A cut between heads is the coordinator's token with
// `b: true` and `r`, a short hash of the head and its first row's derivative
// id, set only when that row is shown to the caller; the next call honours `b`
// only while the row at the cut still bears that mark. Such a call reads up to
// MAX_VERSIONED_SPINE_READS spine pages within VERSIONED_READ_BUDGET_MS, at
// the client's page_size. When that runs out with the call's first head still
// open, the call reads on at MAX_IMAGE_PAGE rows a read until that head ends,
// for at most MAX_FIRST_HEAD_READS reads (about 12,800 rows; a longer head, or
// a spine that never ends, is split there, with no version). Every token's
// `k` counts rows of a page read at the request's page_size (`n` records it):
// a cut inside a page read at another size is re-aligned first by reading that
// page at exactly k rows and cutting at the spine's next token, so an older
// replica, which knows neither `n` nor the long read, resumes at the same row.
// A versioned call logs one line of counts, never a head id or a version. A
// head's denials are logged when it is placed, so a head read twice is logged
// once.
// ============================================================================
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { decideDisplay, PrimaryPromoter, type DisplayDecision, type ViewerContext } from '../display/restrictions.js';
import { NO_DISPLAY_RESTRICTIONS, type DisplayRestrictionSet, type DisplayRestrictionSource, type HeadResolver } from '../display/source.js';
import { createHash } from 'node:crypto';
import { create, toBinary } from '@bufbuild/protobuf';
import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import {
  CardTextSchema,
  CatalogService,
  ContactBandSchema,
  GetProductImagesResponseSchema,
  GetProductsResponseSchema,
  ImageMaskSchema,
  ImageTierSchema,
  ProductCardSchema,
  ProductImageSchema,
  ProductKind,
  ProductImagesSchema,
  ProductRefSchema,
  SearchProductsResponseSchema,
  canonicalInstant,
  type CardText,
  type GetProductImagesRequest,
  type GetProductImagesResponse,
  type GetProductsRequest,
  type GetProductsResponse,
  type ImageMask,
  type ImageTier,
  type KnownImageList,
  type ProductCard,
  type ProductImage,
  type ProductImages,
  type ProductRef,
  type SearchProductsRequest,
  type SearchProductsResponse,
} from '@figurecollecting/fc-api-contract';
import { entitlementHeaderFor as defaultEntitlementHeaderFor } from '../entitlements/index.js';
import { DEMAND_ID_SHAPE } from '../import/demand.js';
import { recordKnown } from '../import/known.js';
import { unph } from '../import/placeholder.js';
import { errorCause } from '../platform/errorCause.js';
import type { SpinePage, SpineProductRef } from '../spine/spineReadClient.js';
import type { SqlClient } from '../sync/store.js';
import { kCallerSubject } from './identity.js';
import { priceHeadlineOf, type HeadlineFault, type OnHeadlineDropped } from './priceHeadline.js';

/** Refs (or head ids) one call may carry. More is INVALID_ARGUMENT, never truncated. */
export const MAX_CATALOG_REFS = 200;

/** Hits one SearchProducts page may carry: a larger page_size is served at 50 (catalog.proto, read.proto 0.9.0). */
export const MAX_SEARCH_PAGE = 50;

/** A query's bound in code points, counted in the NFKC-normalized, trimmed form (read.proto 0.9.0). */
export const MAX_SEARCH_QUERY_CHARS = 256;

/**
 * The longest raw query, in UTF-16 units after the White_Space trim, that is
 * normalized at all: 256 x 18 x 2 = 9,216. NFKC never drops a code point,
 * never turns one that is not White_Space into only White_Space, and composes
 * at most 4 into one (U+1F82 is the longest canonical decomposition), so a raw
 * query over 9,216 units, at least 4,609 code points, normalizes to at least
 * 1,153: never within 256. Refusing it unread bounds what NFKC is
 * given, which is quadratic in a run of combining marks it must reorder; 18 is
 * NFKC's largest expansion (U+FDFA), so its output is at most 165,888 points.
 */
export const MAX_RAW_SEARCH_QUERY_UNITS = MAX_SEARCH_QUERY_CHARS * 18 * 2;

/** The (domain, reason) pair read.proto 0.9.0 names for a search token issued before a ranking or encoding change. */
export const STALE_SEARCH_TOKEN = { reason: 'TOKEN_EXPIRED_OR_REBASED', domain: 'figurecollecting.com' } as const;

/**
 * THE ALLOWLIST: every CardText field of a ProductCard, and the ONE place each
 * may come from. Nothing outside this table can reach a card.
 *
 *   display  a key of the spine's `display` projection — the spine has already
 *            layered its materialized columns over the winning claim there, so
 *            it is the authority for the value when it names one.
 *   claim    the attr_key of the winning claim that supplies (or dates) the
 *            value. A display value is dated by its claim ONLY when the claim
 *            supplied that exact value; otherwise as_of is empty, because the
 *            value came from a materialized column with no claim time.
 *
 * `contentLevel` is the key the MFC ruleset emits (fields.contentLevel); the
 * claim lifter keeps unmapped scraped keys verbatim, so that is the attr_key.
 * It is not the only adult-content key in the estate: see ADULT_FLAG_CLAIM.
 * test/connect/catalog-map.test.ts pins that this table names no key that could
 * carry an image, a URL or an original, and that it covers exactly the card's
 * CardText fields.
 */
export const CARD_TEXT_ALLOWLIST = {
  title: { display: 'name', claim: 'name' },
  manufacturer: { display: 'manufacturer', claim: 'manufacturer' },
  series: { display: 'originSeries', claim: 'origin_series' },
  character: { display: null, claim: 'character' },
  scale: { display: 'scale', claim: 'scale' },
  releaseYm: { display: 'releaseYm', claim: null },
  contentLevel: { display: null, claim: 'contentLevel' },
  category: { display: 'category', claim: 'category' },
} as const satisfies Record<string, { display: string | null; claim: string | null }>;

/**
 * The content-level vocabulary catalog.proto names. Anything else reads as
 * `unknown`, which the contract tells every client to treat as the most
 * restrictive — an unrecognised level must never render as a permissive one.
 * See levelClaimOf for what counts as "anything else", and contentLevelOf for the r18 flag.
 */
export const CONTENT_LEVELS = [
  'general',
  'intermediate',
  'explicit',
  'controversial',
  'nsfw',
  'nsfw+',
  'unknown',
] as const;

/**
 * The attr_key gkloot and solaris record adult content under: their rulesets
 * emit `fields.r18` as a boolean, which the claim lifter keeps under the same
 * key as the text 'true' or 'false'. It is NOT a card field and never shows;
 * it can only make content_level stricter (see contentLevelOf).
 */
export const ADULT_FLAG_CLAIM = 'r18';

/**
 * The levels an adult flag agrees with: each already says 18+, or is `unknown`.
 * Any other level (general, intermediate) contradicted by the flag reads as
 * `unknown`. Listed by what they DO say, so a level added to CONTENT_LEVELS
 * later is overridden by the flag until someone places it here.
 */
const LEVELS_AN_ADULT_FLAG_KEEPS: readonly string[] = [
  'explicit',
  'controversial',
  'nsfw',
  'nsfw+',
  'unknown',
] satisfies readonly (typeof CONTENT_LEVELS)[number][];

const GTIN14 = /^\d{14}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UINT32_MAX = 4_294_967_295;

/** The most tiers one image, or one mask, is sent with. A parent has at most four today (ImageTier THE LADDER). */
export const MAX_IMAGE_TIERS = 8;
/** The contract's cap on a tier's long edge (ImageTier.long_edge_px). */
export const MAX_TIER_LONG_EDGE_PX = 4096;
/** The one media type a tier is encoded as (ImageTier WHERE A TIER IS FETCHED). */
const TIER_CONTENT_TYPE = 'image/webp';

/** The narrow slice of SpineReadClient this service needs; see compare.ts for why it is declared here. */
export interface SpineCatalog {
  getProducts(
    refs: readonly SpineProductRef[],
    nowIso: string,
    assertion: string | null,
    page: SpinePage,
  ): Promise<{ productsJson: string; nextPageToken: string }>;
  getProductImages(
    productIds: readonly string[],
    nowIso: string,
    assertion: string | null,
    page: SpinePage,
  ): Promise<{ imagesJson: string; nextPageToken: string }>;
  searchProducts(
    query: string,
    nowIso: string,
    assertion: string | null,
    page: SpinePage,
  ): Promise<{ productsJson: string; nextPageToken: string }>;
}

export interface CatalogRoutesDeps {
  /** `null` = SPINE_READ_URL unset: every spine-backed call answers UNAVAILABLE. */
  spineRead: SpineCatalog | null;
  /** From resolveMediaBaseUrl. `null` = images off: GetProductImages answers empty. */
  mediaBaseUrl: string | null;
  /** From resolveImageTiers. `false` = no image tier and no mask tier is sent. Default: not sent. */
  imageTiers?: boolean;
  /** Injectable for tests. Production uses the ported U6 module, as Compare does. */
  entitlementHeaderFor?: (subject: string) => Promise<string | null>;
  /** The read path's clock: the spine's now_iso is stamped here, never by the client. */
  now?: () => Date;
  /** The display restrictions of the moment. Production: the display_restriction table. */
  restrictions?: DisplayRestrictionSource;
  /** Where a display decision is logged; registerConnect points it at the app's logger. */
  displayLog?: DisplayLog;
  /**
   * The viewer context every row is decided for. Default owner: every CatalogService call is the
   * signed-in user in their own views (catalog.proto). A surface that serves these lists to a share
   * link or to anyone sets its own; the golden lists run through here in each of the three.
   */
  viewerContext?: ViewerContext;
  /** Where a versioned call's counts are logged; registerConnect points it at the app's logger. */
  listLog?: ListLog;
  /**
   * Where GetProducts records the MFC ids it maps a placeholder to (INV-K, ../import/known.ts).
   * registerConnect sets the import's pool when it is unset and the import is served; unset with no
   * import, nothing is recorded (no member can hold a placeholder there).
   */
  known?: SqlClient;
  /** A failed known-ids write, as counts and its cause; registerConnect points it at the app's logger. */
  knownLog?: KnownLog;
  /** A page that lost price headlines to a broken rule; registerConnect points it at the app's logger. */
  headlineLog?: HeadlineLog;
}

/** One GetProducts whose known-ids write failed: counts and the error's name and code, never an id. */
export type KnownLog = (fields: Record<string, unknown>, message: string) => void;

/** One page with malformed price headlines: counts and a field name, never a value, a store or an id. */
export interface HeadlineDropEvent {
  event: 'catalog.headline.dropped';
  dropped: number;
  carried: number;
  /** The first field that failed on the first headline dropped; others may have failed on another. */
  reason: HeadlineFault;
}
export type HeadlineLog = (event: HeadlineDropEvent, message: string) => void;

/** One versioned GetProductImages call, as counts only: never a head id or a version. */
export interface ListVersionEvent {
  known: number;
  unchanged: number;
  sent_heads: number;
  sent_rows: number;
  split_heads: number;
  /** Spine reads past the bound to finish the call's first head (rule B). */
  extra_reads: number;
  /** 1 when that head ran to MAX_FIRST_HEAD_READS and was split there. */
  capped_heads: number;
}
export type ListLog = (event: ListVersionEvent, message: string) => void;

/** A denial at info with its rules; an evaluation that withheld nothing at debug. */
export type DisplayLog = (level: 'info' | 'debug', event: DisplayEvent, message: string) => void;

export interface DisplayEvent {
  image_id: string;
  head_id: string;
  context: ViewerContext;
  withheld: 'image' | 'mask' | null;
  sources_known: boolean;
  denials: { rule: string; scope: string }[];
}

/**
 * Read MEDIA_PUBLIC_BASE_URL. Unset or blank -> null (images off, the default).
 * Set, it must be an absolute https URL with no credentials, no `?` or `#` (not
 * even an empty query or fragment), no surrounding whitespace, already in the
 * form a URL parser writes it (so no dot segments), and with no encoded slash
 * or backslash, or the process refuses to start: this string is prefixed onto
 * URLs that every phone caches forever, so a typo is better found at boot than
 * in the field. No refusal repeats the value, which may carry a credential.
 *
 * The spine builds each row's URL from ITS copy of the same value by trimming
 * trailing slashes and nothing else, and this module does exactly the same, so
 * the exact-match filter below compares like with like. Anything the spine
 * would NOT normalise the same way (whitespace) or that a phone would resolve
 * to another path (dot segments) is refused here rather than quietly dropping
 * every image or fetching from somewhere else.
 */
export function resolveMediaBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env['MEDIA_PUBLIC_BASE_URL'] ?? '';
  if (raw.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('MEDIA_PUBLIC_BASE_URL must be an absolute https URL');
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || /[?#]/.test(raw)) {
    throw new Error('MEDIA_PUBLIC_BASE_URL must be https, with no credentials, query or fragment');
  }
  // One comparison covers whitespace (the parser strips it, the spine does
  // not), dot segments (the parser resolves them away) and every other
  // non-canonical spelling: what is compared is then what a phone fetches.
  const base = raw.replace(/\/+$/, '');
  if (url.href.replace(/\/+$/, '') !== base) {
    throw new Error(
      'MEDIA_PUBLIC_BASE_URL must be in canonical URL form, exactly as a URL parser writes it ' +
        '(e.g. a lower-case host, no default port, no backslash, no whitespace, no dot segments)',
    );
  }
  // Canonical by the URL standard, yet a CDN that decodes them could resolve
  // the path somewhere else.
  if (/%(?:2f|5c)/i.test(raw)) {
    throw new Error('MEDIA_PUBLIC_BASE_URL must not contain an encoded slash or backslash (%2F, %5C)');
  }
  return base;
}

/**
 * Read MEDIA_IMAGE_TIERS: whether GetProductImages sends tiers. Only `on` -> true. Unset, empty,
 * whitespace-only or `off` -> false: tiers stay off until the app reads them, because they make
 * every image list bigger. Any other value refuses to start: a switch that guessed would be off
 * when it was meant on, or on when it was meant off, and nobody would see which.
 */
export function resolveImageTiers(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env['MEDIA_IMAGE_TIERS'] ?? '';
  if (raw === 'on') return true;
  if (raw.trim() === '' || raw === 'off') return false;
  throw new Error('MEDIA_IMAGE_TIERS must be on or off');
}

// ---------------------------------------------------------------------------
// reading the spine's JSON
// ---------------------------------------------------------------------------
type Json = Record<string, unknown>;

const asObject = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;

const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const parseObject = (json: string): Json | null => {
  try {
    return asObject(JSON.parse(json));
  } catch {
    return null;
  }
};

/** A claim time as a canonical instant, or '' — never the raw token, never a guess. */
const canonicalAsOf = (raw: unknown): string => {
  if (typeof raw !== 'string') return '';
  try {
    return canonicalInstant(raw);
  } catch {
    return '';
  }
};

/**
 * The display text a winning claim supplies, and when. A term shows its label
 * and never its uuid; a json value is not display text; a kind this build has
 * never heard of shows nothing.
 */
function claimText(facet: unknown): { value: string; asOf: string } | null {
  const f = asObject(facet);
  if (f === null) return null;
  let value: string | null = null;
  if (f['kind'] === 'term') value = nonEmpty(f['label']);
  else if (f['kind'] === 'text' || f['kind'] === 'num' || f['kind'] === 'date') value = nonEmpty(f['value']);
  return value === null ? null : { value, asOf: canonicalAsOf(f['asOf']) };
}

/**
 * True when a display value is the bare uuid of a term the spine could not
 * label: its projection falls back `label ?? value`, so a label-less term
 * reaches a display-backed field as its uuid.
 */
function isUnlabelledTermId(facet: unknown, shown: string): boolean {
  const f = asObject(facet);
  return f !== null && f['kind'] === 'term' && nonEmpty(f['label']) === null && f['value'] === shown;
}

function cardText(
  display: Json,
  attrs: Json,
  spec: { display: string | null; claim: string | null },
): CardText | undefined {
  const facet = spec.claim === null ? undefined : attrs[spec.claim];
  const claim = claimText(facet);
  if (spec.display !== null) {
    const shown = nonEmpty(display[spec.display]);
    if (shown === null || isUnlabelledTermId(facet, shown)) return undefined;
    return create(CardTextSchema, { value: shown, asOf: claim !== null && claim.value === shown ? claim.asOf : '' });
  }
  return claim === null ? undefined : create(CardTextSchema, claim);
}

/**
 * The `contentLevel` claim as a level: absent when there is no such claim;
 * otherwise the value when it is one of CONTENT_LEVELS exactly (no trimming, no
 * case folding), and `unknown` for anything else this build cannot read (a
 * label-less term, a json value, an empty or non-string value, a kind it has
 * never heard of, not an object at all). Dated by the claim when it has a time.
 */
function levelClaimOf(facet: unknown): CardText | undefined {
  if (facet === undefined) return undefined;
  const read = claimText(facet);
  const known = read !== null && (CONTENT_LEVELS as readonly string[]).includes(read.value);
  return create(CardTextSchema, {
    value: known ? read.value : 'unknown',
    asOf: canonicalAsOf(asObject(facet)?.['asOf']),
  });
}

/**
 * The card's content level. Absent means "the source has no level concept"
 * (catalog.proto), which a client treats permissively, so it is absent ONLY
 * when the claims can be read and hold neither a `contentLevel` claim nor an
 * ADULT_FLAG_CLAIM that could be set. Every other case is `unknown`, the
 * contract's most restrictive value, or a level at least as strict:
 *
 *   attrs not an object      unknown, no time: the claims cannot be seen, so
 *                            nothing says there is no level among them.
 *   r18 absent, or reading   the contentLevel claim as levelClaimOf reads it
 *   exactly 'false'          (absent when there is none).
 *   r18 any other claim      the level when it is in LEVELS_AN_ADULT_FLAG_KEEPS;
 *   ('true', unreadable)     otherwise unknown, dated by the r18 claim.
 *
 * r18 'false' leaves the level as it was: whether it should read as `general`
 * is a product call, not made here.
 */
function contentLevelOf(rawAttrs: unknown): CardText | undefined {
  const attrs = asObject(rawAttrs);
  if (attrs === null) return create(CardTextSchema, { value: 'unknown', asOf: '' });
  const level = levelClaimOf(attrs[CARD_TEXT_ALLOWLIST.contentLevel.claim]);
  const flag = attrs[ADULT_FLAG_CLAIM];
  if (flag === undefined || claimText(flag)?.value === 'false') return level;
  if (level !== undefined && LEVELS_AN_ADULT_FLAG_KEEPS.includes(level.value)) return level;
  return create(CardTextSchema, { value: 'unknown', asOf: canonicalAsOf(asObject(flag)?.['asOf']) });
}

/** A read.v1 ref, as the spine echoes it, in coordinator.v1 spelling; null for anything else. */
function coordinatorRef(value: unknown): ProductRef | null {
  const ref = asObject(value);
  if (ref === null) return null;
  const productId = nonEmpty(ref['productId']);
  if (productId !== null) return create(ProductRefSchema, { ref: { case: 'headId', value: productId } });
  const gtin14 = nonEmpty(ref['gtin14']);
  if (gtin14 !== null) return create(ProductRefSchema, { ref: { case: 'gtin14', value: gtin14 } });
  const item = asObject(ref['sourceItem']);
  const site = nonEmpty(item?.['site']);
  const nativeId = nonEmpty(item?.['nativeId']);
  if (site === null || nativeId === null) return null;
  return create(ProductRefSchema, { ref: { case: 'sourceItem', value: { site, nativeId } } });
}

const refList = (value: unknown): ProductRef[] =>
  (Array.isArray(value) ? value : []).map(coordinatorRef).filter((r): r is ProductRef => r !== null);

/**
 * A spine dimension (display.heightMm, widthMm, depthMm) as the card's uint32
 * millimetres: rounded half up from a decimal the spine sends as a string (or a
 * number). The contract reads unset as unknown, never 0, so anything that is not
 * a positive decimal that fits a uint32 once rounded is left unset.
 */
const millimetres = (raw: unknown): number | undefined => {
  const n = typeof raw === 'string' && DECIMAL.test(raw) ? Number(raw) : raw;
  const mm = typeof n === 'number' ? Math.round(n) : 0;
  return mm > 0 && mm <= UINT32_MAX ? mm : undefined;
};

/**
 * The spine's display.kind (figure | goods | media, from its one category table)
 * as the contract's ProductKind. Exact lower-case names only: anything else, and
 * an absent kind, stays unset, because unset is how the contract says "unknown"
 * and a client then treats the product as a figure; UNSPECIFIED is never sent.
 */
const KIND_BY_SPINE_NAME: Readonly<Record<string, ProductKind>> = {
  figure: ProductKind.FIGURE,
  goods: ProductKind.GOODS,
  media: ProductKind.MEDIA,
};
const kindOf = (raw: unknown): ProductKind | undefined =>
  typeof raw === 'string' && Object.hasOwn(KIND_BY_SPINE_NAME, raw) ? KIND_BY_SPINE_NAME[raw] : undefined;

/**
 * One spine ProductRecord -> one ProductCard, through the allowlist. `null`
 * when the record names no product: a card without a head cannot be keyed,
 * and dropping it silently would make the client's row count lie.
 */
export function toProductCard(record: unknown, onHeadlineDropped?: OnHeadlineDropped): ProductCard | null {
  const r = asObject(record);
  const headId = nonEmpty(r?.['productId']);
  if (r === null || headId === null) return null;
  const display = asObject(r['display']) ?? {};
  const attrs = asObject(r['attrs']) ?? {};

  const text = (field: keyof typeof CARD_TEXT_ALLOWLIST): CardText | undefined =>
    cardText(display, attrs, CARD_TEXT_ALLOWLIST[field]);

  const gtin14s: string[] = [];
  for (const id of Array.isArray(r['identifiers']) ? r['identifiers'] : []) {
    const gtin = asObject(id)?.['gtin14'];
    if (typeof gtin === 'string' && GTIN14.test(gtin) && !gtin14s.includes(gtin)) gtin14s.push(gtin);
  }

  return create(ProductCardSchema, {
    headId,
    requestedAs: refList(r['requestedAs']),
    title: text('title'),
    manufacturer: text('manufacturer'),
    series: text('series'),
    character: text('character'),
    scale: text('scale'),
    releaseYm: text('releaseYm'),
    gtin14s,
    contentLevel: contentLevelOf(r['attrs']),
    heightMm: millimetres(display['heightMm']),
    widthMm: millimetres(display['widthMm']),
    depthMm: millimetres(display['depthMm']),
    category: text('category'),
    kind: kindOf(display['kind']),
    priceHeadline: priceHeadlineOf(display['priceHeadline'], onHeadlineDropped),
    // The spine's display record carries no derivative; GetProductImages does.
    derivativeIds: [],
  });
}

/** products_json -> cards + unresolved refs, or null when it cannot be read whole. */
export function readProductsPayload(
  json: string,
  onHeadlineDropped?: OnHeadlineDropped,
): { products: ProductCard[]; unresolved: ProductRef[] } | null {
  const payload = parseObject(json);
  const products = payload?.['products'];
  const unresolved = payload?.['unresolved'] ?? [];
  if (!Array.isArray(products) || !Array.isArray(unresolved)) return null;
  const cards: ProductCard[] = [];
  for (const record of products) {
    const card = toProductCard(record, onHeadlineDropped);
    if (card === null) return null;
    cards.push(card);
  }
  return { products: cards, unresolved: refList(unresolved) };
}

/**
 * products_json of a search page -> cards, or null when it cannot be read whole
 * or carries more hits than a page may. Each hit goes through toProductCard, as
 * a GetProducts record does, and names no ref: this request sent none, so a ref
 * the spine echoed would tell the client it asked for something it did not.
 */
export function readSearchPayload(json: string, onHeadlineDropped?: OnHeadlineDropped): ProductCard[] | null {
  const products = parseObject(json)?.['products'];
  if (!Array.isArray(products) || products.length > MAX_SEARCH_PAGE) return null;
  const cards: ProductCard[] = [];
  for (const record of products) {
    const card = toProductCard(record, onHeadlineDropped);
    if (card === null) return null;
    card.requestedAs = [];
    cards.push(card);
  }
  return cards;
}

/** A raw pixel-size token as a uint32; 0 when unknown or not a whole number in range. */
const pixels = (raw: unknown): number => {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return n <= UINT32_MAX ? n : 0;
};

/** One spine image row, in the spine's order: the derivative a client may fetch, or null when it may not. */
export interface ImageRow {
  headId: string;
  /** The spine's derivative id for the row as it came ('' when it sent none): which row this is, never sent. */
  key: string;
  /** null = not a derivative under the media base: never sent, and a primary so lost is replaced. */
  image: ProductImage | null;
  /** The spine marked the row its product's primary. */
  primary: boolean;
  /** The sources the spine says the image was captured from; null = not sent or unreadable. */
  sources: string[] | null;
  /** The spine's mask for the image, kept only when it is served at exactly <base>/<mask id>; null = none. */
  mask: MaskFacts | null;
  /** The derivative as it is: grounding on its own alpha (null = none measured) and its plain appearance. */
  own: SurfaceFacts;
}

/** Grounding as the contract carries it: measured on one alpha channel. */
export interface Grounding {
  bottomMarginFrac: number;
  contactBand: { centerXFrac: number; widthFrac: number };
}

/** The placeholder look: an empty thumbhash or colour is unknown, as the contract sends it. */
export interface Appearance {
  thumbhash: Uint8Array;
  dominantColor: string;
}

export interface SurfaceFacts {
  grounding: Grounding | null;
  appearance: Appearance;
}

export interface MaskFacts extends SurfaceFacts {
  mask: ImageMask;
}

const NO_SURFACE: SurfaceFacts = Object.freeze({ grounding: null, appearance: Object.freeze({ thumbhash: new Uint8Array(0), dominantColor: '' }) });

/**
 * images_json -> every row in the spine's order, or null when it cannot be read.
 *
 * A row's image is kept ONLY when its derivative id is a lowercase sha-256 AND
 * the spine served it at exactly `${mediaBaseUrl}/${id}`. Exact, not a prefix: a
 * prefix test admits `<base>/../originals/x` and `<base>/<id>?raw=1`, and an
 * original's URL is precisely the thing that must never reach a phone. Rows
 * whose image is null still count as rows: a page is cut by its position in
 * the spine's page.
 *
 * The image's tiers are read into the image and its mask's into the mask
 * (tiersOf), unless `sendTiers` is false: then neither carries any.
 */
export function readImageRows(json: string, mediaBaseUrl: string, sendTiers = false): ImageRow[] | null {
  const products = parseObject(json)?.['products'];
  if (!Array.isArray(products)) return null;
  const out: ImageRow[] = [];
  for (const entry of products) {
    const product = asObject(entry);
    const headId = nonEmpty(product?.['productId']);
    const rows = product?.['images'];
    if (headId === null || !Array.isArray(rows)) return null;
    for (const row of rows) {
      const img = asObject(row);
      // A mask is sized from its derivative, so the derivative's long edge bounds both ladders.
      const longEdge = knownLongEdge(pixels(img?.['width']), pixels(img?.['height']));
      const tiers: TierReader = (raw) => (sendTiers ? tiersOf(raw, mediaBaseUrl, longEdge) : []);
      const key = img?.['derivativeSha256'];
      out.push({
        headId,
        key: typeof key === 'string' ? key : '',
        image: img === null ? null : toProductImage(img, mediaBaseUrl, tiers),
        primary: img?.['primary'] === true,
        sources: img === null ? null : sourcesOf(img['sources']),
        mask: img === null ? null : maskOf(img['mask'], mediaBaseUrl, tiers),
        own: img === null ? NO_SURFACE : surfaceOf(img),
      });
    }
  }
  return out;
}

function toProductImage(img: Json, mediaBaseUrl: string, tiers: TierReader): ProductImage | null {
  const id = img['derivativeSha256'];
  if (typeof id !== 'string' || !SHA256_HEX.test(id)) return null;
  const url = `${mediaBaseUrl}/${id}`;
  if (img['url'] !== url) return null;
  return create(ProductImageSchema, {
    derivativeId: id,
    role: typeof img['role'] === 'string' ? img['role'] : '',
    primary: img['primary'] === true,
    contentType: typeof img['contentType'] === 'string' ? img['contentType'] : '',
    width: pixels(img['width']),
    height: pixels(img['height']),
    url,
    tiers: tiers(img['tiers']),
  });
}

/** The spine's `tiers` of one parent (an image row or its mask) -> the tiers a client may fetch. */
type TierReader = (raw: unknown) => ImageTier[];

/** The parent's long edge when its size is known (width and height both above 0, ImageTier WHAT IS ENFORCED), else 0. */
const knownLongEdge = (width: number, height: number): number => (width > 0 && height > 0 ? Math.max(width, height) : 0);

/** A whole number as a uint32, from the spine's digit token or a JSON number; 0 when it is neither or out of range. */
const whole = (raw: unknown): number => {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : -1;
  return Number.isInteger(n) && n >= 0 && n <= UINT32_MAX ? n : 0;
};

/**
 * The tiers the spine sends with an image row or with its mask -> ProductImage.tiers or
 * ImageMask.tiers: ascending by long edge, one per long edge (the first the spine listed), at most
 * MAX_IMAGE_TIERS (the smallest: the full picture is always there for a large need). Anything that
 * is not a list is no tiers; an entry that is not a tier a client may fetch is dropped alone
 * (toImageTier), before the cap, so a bad entry never crowds out a good one.
 */
function tiersOf(raw: unknown, mediaBaseUrl: string, parentLongEdge: number): ImageTier[] {
  if (!Array.isArray(raw)) return [];
  const byEdge = new Map<number, ImageTier>();
  for (const entry of raw) {
    const tier = toImageTier(asObject(entry), mediaBaseUrl, parentLongEdge);
    if (tier !== null && !byEdge.has(tier.longEdgePx)) byEdge.set(tier.longEdgePx, tier);
  }
  return [...byEdge.values()].sort((a, b) => a.longEdgePx - b.longEdgePx).slice(0, MAX_IMAGE_TIERS);
}

/**
 * One tier, or null. Kept on the derivative's terms: its address a lowercase sha-256 and its url
 * exactly `${mediaBaseUrl}/${sha}`, so a tier can never name anything the derivative rule would
 * refuse. Kept only as WebP, with a long edge from 1 to MAX_TIER_LONG_EDGE_PX that is not past the
 * parent's (0 = the parent's size is unknown, and then nothing is promised and nothing is dropped
 * for it), and with a pixel size. The byte size is 0 when unknown or over a uint32. The address
 * goes out as its 32 raw bytes: the client builds the URL from the base it already has.
 */
function toImageTier(t: Json | null, mediaBaseUrl: string, parentLongEdge: number): ImageTier | null {
  const id = t?.['sha256'];
  if (t === null || typeof id !== 'string' || !SHA256_HEX.test(id)) return null;
  if (t['url'] !== `${mediaBaseUrl}/${id}` || t['contentType'] !== TIER_CONTENT_TYPE) return null;
  const longEdgePx = whole(t['longEdgePx']);
  if (longEdgePx === 0 || longEdgePx > MAX_TIER_LONG_EDGE_PX) return null;
  if (parentLongEdge > 0 && longEdgePx > parentLongEdge) return null;
  const width = whole(t['width']);
  const height = whole(t['height']);
  if (width === 0 || height === 0) return null;
  return create(ImageTierSchema, { longEdgePx, sha256: new Uint8Array(Buffer.from(id, 'hex')), width, height, bytes: whole(t['bytes']) });
}

/**
 * The mask the spine sends with a row (fc-aggregation read/products.ts ImageMaskRef), or null. Kept on
 * the derivative's terms: its id a lowercase sha-256 and its url exactly `${mediaBaseUrl}/${id}`, so a
 * mask can never name anything the derivative rule would refuse. Its tiers are read into the mask
 * itself and nowhere else, so they are sent exactly when the mask is (presentImage).
 */
function maskOf(raw: unknown, mediaBaseUrl: string, tiers: TierReader): MaskFacts | null {
  const m = asObject(raw);
  const id = m?.['maskSha256'];
  if (m === null || typeof id !== 'string' || !SHA256_HEX.test(id)) return null;
  const url = `${mediaBaseUrl}/${id}`;
  if (m['url'] !== url) return null;
  return {
    mask: create(ImageMaskSchema, { maskId: id, contentType: typeof m['contentType'] === 'string' ? m['contentType'] : '', url, tiers: tiers(m['tiers']) }),
    ...surfaceOf(m),
  };
}

/** The grounding and appearance an image row or a mask carries, each field read as unknown unless it is what the spine writes. */
const surfaceOf = (o: Json): SurfaceFacts => ({
  grounding: groundingOf(o['grounding']),
  appearance: {
    thumbhash: thumbhashOf(o['thumbhash']),
    dominantColor: typeof o['dominantColor'] === 'string' && DOMINANT_COLOR.test(o['dominantColor']) ? o['dominantColor'] : '',
  },
});

/** PostgreSQL's numeric text for a fraction or a length: digits, at most one point, no sign or exponent. */
const DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const DOMINANT_COLOR = /^#[0-9a-f]{6}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** A fraction from 0 to 1 (catalog.proto), or null. */
const fraction = (raw: unknown): number | null => {
  if (typeof raw !== 'string' || !DECIMAL.test(raw)) return null;
  const n = Number(raw);
  return n <= 1 ? n : null;
};

/** All three numbers or none: a half-read grounding would stand a figure on a number nobody measured. */
function groundingOf(raw: unknown): Grounding | null {
  const g = asObject(raw);
  const band = asObject(g?.['contactBand']);
  const bottomMarginFrac = fraction(g?.['bottomMarginFrac']);
  const centerXFrac = fraction(band?.['centerXFrac']);
  const widthFrac = fraction(band?.['widthFrac']);
  if (bottomMarginFrac === null || centerXFrac === null || widthFrac === null) return null;
  return { bottomMarginFrac, contactBand: { centerXFrac, widthFrac } };
}

/** A ThumbHash in standard base64, 5 (its header) to 64 bytes as the spine stores it; else unknown. */
function thumbhashOf(raw: unknown): Uint8Array {
  if (typeof raw !== 'string' || !BASE64.test(raw)) return new Uint8Array(0);
  const bytes = Buffer.from(raw, 'base64');
  return bytes.length >= 5 && bytes.length <= 64 ? new Uint8Array(bytes) : new Uint8Array(0);
}

/**
 * The image as this caller is shown it, as decideDisplay decided it: the mask only when it is sent,
 * the grounding of the surface the decision names (the mask, the derivative's own alpha, or none:
 * a sent mask with no readable grounding leaves it unset rather than borrowing the unmasked one),
 * and the appearance with the mask applied only when the mask is sent.
 */
export function presentImage(image: ProductImage, row: ImageRow, decision: DisplayDecision): ProductImage {
  const mask = decision.mask ? row.mask : null;
  if (mask !== null) image.mask = mask.mask;
  const grounding = { mask, own_alpha: row.own, unset: null }[decision.groundingFrom]?.grounding;
  if (grounding !== null && grounding !== undefined) {
    image.bottomMarginFrac = grounding.bottomMarginFrac;
    image.contactBand = create(ContactBandSchema, grounding.contactBand);
  }
  const look = ((decision.appearanceMasked ? mask : null) ?? row.own).appearance;
  image.thumbhash = look.thumbhash;
  image.dominantColor = look.dominantColor;
  return image;
}

/**
 * A non-empty list of strings, or null: anything else is read as "not known", which fails closed. An
 * empty list too: the spine always names the image's own capture, so [] is a fault, never "no store",
 * and reading it as "no store" would let a store's revocation miss the image.
 */
const sourcesOf = (raw: unknown): string[] | null =>
  Array.isArray(raw) && raw.length > 0 && raw.every((x): x is string => typeof x === 'string') ? raw : null;

/** The most GetProducts pages one resolution may read for one batch: a spine that never ends is a fault. */
export const MAX_RESOLVE_PAGES = 10;

/**
 * Product ids -> the head each resolves to today, through the spine's ER (GetProducts with head_id
 * refs, merged ids included). For the display restrictions only: no entitlement assertion is
 * minted, since nothing gated is read. An id the spine does not resolve is absent from the map.
 */
export function spineHeadResolver(spineRead: SpineCatalog | null, now: () => Date = () => new Date()): HeadResolver {
  return async (ids) => {
    if (spineRead === null) throw new Error('spine read is not configured');
    const heads = new Map<string, string>();
    for (let i = 0; i < ids.length; i += MAX_CATALOG_REFS) {
      const refs = ids.slice(i, i + MAX_CATALOG_REFS).map((productId) => ({ productId }));
      let pageToken = '';
      for (let pages = 0; ; pages += 1) {
        if (pages === MAX_RESOLVE_PAGES) throw new Error(`spine GetProducts did not end within ${MAX_RESOLVE_PAGES} pages`);
        const res = await spineRead.getProducts(refs, now().toISOString(), null, { pageSize: MAX_CATALOG_REFS, pageToken });
        const read = readProductsPayload(res.productsJson);
        if (read === null) throw new Error('spine GetProducts payload could not be read');
        for (const card of read.products) {
          for (const ref of card.requestedAs) if (ref.ref.case === 'headId') heads.set(ref.ref.value, card.headId);
        }
        pageToken = res.nextPageToken;
        if (pageToken === '') break;
      }
    }
    return heads;
  };
}

// ---------------------------------------------------------------------------
// the image page token (see the header): the spine's own, or the coordinator's
// ---------------------------------------------------------------------------
export const MAX_SPINE_IMAGE_READS = 4;
/** A versioned call (LIST VERSIONS rule B) sends little, so it may read more, within a time budget. */
export const MAX_VERSIONED_SPINE_READS = 16;
export const VERSIONED_READ_BUDGET_MS = 5_000;
/** Past that bound, the reads (of MAX_IMAGE_PAGE rows) a versioned call's first head may take to end. */
export const MAX_FIRST_HEAD_READS = 64;
const DEFAULT_IMAGE_PAGE = 50;
const MAX_IMAGE_PAGE = 200;
const IMAGE_TOKEN_PREFIX = 'c1.';

interface ImageCursor {
  /** The spine token of the page to read ('' = the first). */
  s: string;
  /** Rows of that page already read. */
  k: number;
  /** Products owed a primary. */
  p: string[];
  /** The cursor is at a head's first row (issued between heads); absent = not known to be. */
  b?: true;
  /** With b: the mark of that row (rowMark). b holds only while the row at k still bears it. */
  r?: string;
  /** The page size page s was read at, when it was not the request's: k counts rows of that page. */
  n?: number;
}

/**
 * Which row a cut between heads stopped at: a short hash of the head and the row's derivative id, so
 * the next call can tell the row at k is still that head's first. Only a row shown to the caller is
 * ever marked, so a token never carries a trace of a withheld image.
 */
const rowMark = (row: ImageRow): string =>
  createHash('sha256').update(`fc.cut1\0${row.headId}\0${row.key}`, 'utf8').digest().subarray(0, 12).toString('base64url');

// ---------------------------------------------------------------------------
// LIST VERSIONS (see the header)
// ---------------------------------------------------------------------------
const LIST_VERSION_SCHEME = Buffer.from('fc.piv1\0', 'utf8');
/** Rule F: 1 to 64 printable ASCII characters. */
const VERSION_TEXT = /^[\x21-\x7e]{1,64}$/;

/** The version of one head's whole list, exactly as sent (rule E). */
export function listVersion(headId: string, images: readonly ProductImage[]): string {
  const hash = createHash('sha256');
  hash.update(LIST_VERSION_SCHEME);
  hash.update(headId, 'utf8');
  const length = Buffer.alloc(4);
  for (const image of images) {
    const bytes = toBinary(ProductImageSchema, image);
    length.writeUInt32BE(bytes.length);
    hash.update(length);
    hash.update(bytes);
  }
  return `1.${hash.digest().subarray(0, 16).toString('base64url')}`;
}

/** known -> head id -> version, or INVALID_ARGUMENT for anything rule F refuses. No value is echoed. */
function knownLists(known: readonly KnownImageList[], ids: readonly string[]): Map<string, string> {
  if (known.length > MAX_CATALOG_REFS) throw invalid(`at most ${MAX_CATALOG_REFS} known entries per call`);
  const asked = new Set(ids);
  const out = new Map<string, string>();
  for (const k of known) {
    if (!asked.has(k.headId)) throw invalid('each known entry must name a head in head_ids, exactly as head_ids names it');
    if (out.has(k.headId)) throw invalid('known must name each head at most once');
    if (!VERSION_TEXT.test(k.version)) throw invalid('each known version must be 1 to 64 printable ASCII characters');
    out.set(k.headId, k.version);
  }
  return out;
}

const badToken = (): ConnectError => invalid('page_token was not issued for this batch');

function decodeImageToken(token: string): ImageCursor {
  if (!token.startsWith(IMAGE_TOKEN_PREFIX)) return { s: token, k: 0, p: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token.slice(IMAGE_TOKEN_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw badToken();
  }
  const c = asObject(parsed);
  const { s, k, p, b, r, n } = c ?? {};
  if (
    typeof s !== 'string' ||
    typeof k !== 'number' || !Number.isSafeInteger(k) || k < 0 ||
    !Array.isArray(p) || p.length > MAX_CATALOG_REFS || !p.every((h) => typeof h === 'string') ||
    (b !== undefined && b !== true) ||
    (r !== undefined && typeof r !== 'string') ||
    (n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > MAX_IMAGE_PAGE))
  ) {
    throw badToken();
  }
  return { s, k, p: p as string[], ...(b === true ? { b } : {}), ...(typeof r === 'string' ? { r } : {}), ...(typeof n === 'number' ? { n } : {}) };
}

function encodeImageToken(c: ImageCursor): string {
  if (c.k === 0 && c.p.length === 0 && c.b !== true) return c.s;
  return IMAGE_TOKEN_PREFIX + Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

const imagePageSize = (requested: number): number =>
  requested === 0 ? DEFAULT_IMAGE_PAGE : Math.min(requested, MAX_IMAGE_PAGE);

// ---------------------------------------------------------------------------
// request validation — all of it before anything leaves the process
// ---------------------------------------------------------------------------
const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);

function boundBatch(size: number, what: string): void {
  if (size === 0) throw invalid(`${what} must not be empty`);
  if (size > MAX_CATALOG_REFS) throw invalid(`at most ${MAX_CATALOG_REFS} ${what} per call`);
}

const blank = (value: string): boolean => value.trim() === '';

/**
 * coordinator.v1 refs -> read.v1 refs, or INVALID_ARGUMENT for any ref that names nothing. A
 * placeholder head ph(N) (src/import/placeholder.ts) is the MFC item N: it goes as source_item
 * (mfc, N) in its own position, so the spine's token stays bound to a list the client's determines.
 */
function spineRefs(refs: readonly ProductRef[]): SpineProductRef[] {
  boundBatch(refs.length, 'refs');
  return refs.map((r) => {
    const ref = r.ref;
    if (ref.case === 'headId' && !blank(ref.value)) {
      const nativeId = unph(ref.value);
      return nativeId === null ? { productId: ref.value } : { sourceItem: { site: PLACEHOLDER_SITE, nativeId } };
    }
    if (ref.case === 'gtin14' && !blank(ref.value)) return { gtin14: ref.value };
    if (ref.case === 'sourceItem' && !blank(ref.value.site) && !blank(ref.value.nativeId)) {
      return { sourceItem: { site: ref.value.site, nativeId: ref.value.nativeId } };
    }
    throw invalid('each ref must set exactly one of head_id, gtin14 or source_item (site and native_id), non-blank');
  });
}

/** The site a placeholder head's id belongs to: every placeholder is an MFC item today. */
const PLACEHOLDER_SITE = 'mfc';
const SEP = '\u001f';
const spineKey = (r: SpineProductRef): string =>
  'productId' in r ? `p:${r.productId}` : 'gtin14' in r ? `g:${r.gtin14}` : `s:${r.sourceItem.site}${SEP}${r.sourceItem.nativeId}`;
const clientKey = (r: ProductRef): string =>
  r.ref.case === 'headId' ? `p:${r.ref.value}` : r.ref.case === 'gtin14' ? `g:${r.ref.value}` : `s:${r.ref.value!.site}${SEP}${r.ref.value!.nativeId}`;
const copyRef = (r: ProductRef): ProductRef => create(ProductRefSchema, { ref: r.ref });

/**
 * The spine names each ref as it was sent to it; the client sees each as IT sent it. A placeholder
 * went as (mfc, N), so a card's requested_as names it ph(N) again (with the client's (mfc, N) ref
 * too when it sent both, in request order), and so does each `unresolved` entry, one per ref sent,
 * in order. A batch with no placeholder is left exactly as the spine answered.
 */
function asTheClientAsked(asked: readonly ProductRef[], sent: readonly SpineProductRef[], read: { products: ProductCard[]; unresolved: ProductRef[] }): void {
  const byKey = new Map<string, ProductRef[]>();
  const aliased = new Set<string>();
  sent.forEach((s, i) => {
    const k = spineKey(s);
    byKey.set(k, [...(byKey.get(k) ?? []), asked[i]!]);
    if (asked[i]!.ref.case === 'headId' && 'sourceItem' in s) aliased.add(k);
  });
  if (aliased.size === 0) return;
  for (const card of read.products) {
    card.requestedAs = card.requestedAs.flatMap((r) => {
      const k = clientKey(r);
      if (!aliased.has(k)) return [r];
      const seen = new Set<string>();
      return byKey.get(k)!.filter((a) => !seen.has(clientKey(a)) && seen.add(clientKey(a))).map(copyRef);
    });
  }
  const queues = new Map([...aliased].map((k) => [k, [...byKey.get(k)!]]));
  read.unresolved = read.unresolved.map((r) => {
    const next = queues.get(clientKey(r))?.shift();
    return next === undefined ? r : copyRef(next);
  });
}

/** The MFC id N a client ref names: ph(N) as a head, or (mfc, N) of the dispatch shape; else null. */
function mfcIdOf(r: ProductRef): string | null {
  if (r.ref.case === 'headId') return unph(r.ref.value);
  if (r.ref.case === 'sourceItem' && r.ref.value.site === PLACEHOLDER_SITE && DEMAND_ID_SHAPE.test(r.ref.value.nativeId)) return r.ref.value.nativeId;
  return null;
}

function headIds(ids: readonly string[]): string[] {
  boundBatch(ids.length, 'head_ids');
  if (ids.some(blank)) throw invalid('head_ids must not contain a blank id');
  return [...ids];
}

/**
 * A spine failure, as the client may see it. INVALID_ARGUMENT is relayed —
 * everything sent was validated above except the opaque page token, so it means
 * the token was not issued for this batch, and calling that UNAVAILABLE would
 * tell the client to retry a request that can never succeed. Everything else is
 * UNAVAILABLE. Never the upstream message: it routinely carries connection
 * detail.
 */
function relay(err: unknown): ConnectError {
  if (err instanceof ConnectError && err.code === Code.InvalidArgument) {
    return invalid('the spine refused the request: send a page_token only with the batch it was issued for');
  }
  return new ConnectError('spine read is unavailable', Code.Unavailable, undefined, undefined, err);
}

/** One Unicode White_Space character: String.prototype.trim also strips U+FEFF and keeps U+0085. */
const WHITE_SPACE = /^\p{White_Space}$/u;

/**
 * Leading and trailing White_Space removed by walking in from each end, so the
 * cost is linear in the query. A regex anchored at both ends backtracks
 * quadratically over an interior run, and this runs before the 256 bound on
 * the one event loop every service shares. Every White_Space character is a
 * single UTF-16 unit, so stepping by unit is stepping by character.
 */
function trimWhiteSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && WHITE_SPACE.test(text[start]!)) start += 1;
  while (end > start && WHITE_SPACE.test(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

/**
 * The query, checked in the form read.proto 0.9.0 counts it in (NFKC, then
 * White_Space trimmed) and returned AS TYPED: that form is the spine's to make.
 */
function searchQuery(query: string): string {
  const tooLong = (): ConnectError => invalid(`query must not exceed ${MAX_SEARCH_QUERY_CHARS} characters`);
  if (trimWhiteSpace(query).length > MAX_RAW_SEARCH_QUERY_UNITS) throw tooLong();
  const form = trimWhiteSpace(query.normalize('NFKC'));
  if (form === '') throw invalid('query must not be empty or only whitespace');
  if (longerThan(form, MAX_SEARCH_QUERY_CHARS)) throw tooLong();
  return query;
}

/** Whether the text has more than max code points, counted only until it does: no array of the whole query. */
function longerThan(text: string, max: number): boolean {
  let points = 0;
  for (const _ of text) {
    points += 1;
    if (points > max) return true;
  }
  return false;
}

const ERROR_INFO_TYPE = 'google.rpc.ErrorInfo';

/** google.rpc.ErrorInfo's reason (1) and domain (2), read by hand; null when the bytes do not decode. */
function readErrorInfo(bytes: Uint8Array): { reason: string; domain: string } | null {
  try {
    const reader = new BinaryReader(bytes);
    const info = { reason: '', domain: '' };
    while (reader.pos < reader.len) {
      const [field, wireType] = reader.tag();
      if (field === 1) info.reason = reader.string();
      else if (field === 2) info.domain = reader.string();
      else reader.skip(wireType);
    }
    return info;
  } catch {
    return null;
  }
}

const isStaleSearchToken = (err: ConnectError): boolean =>
  err.details.some((detail) => {
    if (!('type' in detail) || detail.type !== ERROR_INFO_TYPE) return false;
    const info = readErrorInfo(detail.value);
    return info?.reason === STALE_SEARCH_TOKEN.reason && info.domain === STALE_SEARCH_TOKEN.domain;
  });

/**
 * A spine failure on SearchProducts, as the client may see it. The stale-token
 * refusal keeps its (domain, reason) pair, rebuilt from the constant so none of
 * the spine's ErrorInfo metadata rides along; any other INVALID_ARGUMENT stays
 * INVALID_ARGUMENT under a neutral message (it may come on page one, where no
 * token was sent, so it names none); everything else is UNAVAILABLE.
 */
function relaySearch(err: unknown): ConnectError {
  if (err instanceof ConnectError && err.code === Code.InvalidArgument) {
    if (!isStaleSearchToken(err)) {
      return invalid('the spine refused the search request');
    }
    const stale = invalid('the page_token is stale: restart the search from page one');
    stale.details.push({
      type: ERROR_INFO_TYPE,
      value: new BinaryWriter()
        .tag(1, WireType.LengthDelimited)
        .string(STALE_SEARCH_TOKEN.reason)
        .tag(2, WireType.LengthDelimited)
        .string(STALE_SEARCH_TOKEN.domain)
        .finish(),
    });
    return stale;
  }
  return relay(err);
}

const unreadable = (what: string): ConnectError =>
  new ConnectError(`spine returned a ${what} payload that could not be read`, Code.Internal);

// ---------------------------------------------------------------------------
// the service
// ---------------------------------------------------------------------------
export function createCatalogRoutes(deps: CatalogRoutesDeps): (router: ConnectRouter) => void {
  const mint = deps.entitlementHeaderFor ?? ((subject: string) => defaultEntitlementHeaderFor(subject));
  const now = deps.now ?? (() => new Date());
  const knownLog: KnownLog = deps.knownLog ?? (() => {});
  const logDroppedHeadlines = (faults: readonly HeadlineFault[], cards: readonly ProductCard[]): void => {
    const reason = faults[0];
    if (reason === undefined) return;
    const carried = cards.filter((card) => card.priceHeadline !== undefined).length;
    deps.headlineLog?.({ event: 'catalog.headline.dropped', dropped: faults.length, carried, reason }, 'malformed price headlines dropped: their cards are served without a price');
  };

  const spine = (): SpineCatalog => {
    if (deps.spineRead === null) throw new ConnectError('spine read is not configured', Code.Unavailable);
    return deps.spineRead;
  };
  // null subject -> no Check, no mint, no header: the spine redacts, nothing errors.
  const assertionFor = async (ctx: HandlerContext): Promise<string | null> => {
    const subject = ctx.values.get(kCallerSubject);
    return subject === null ? null : mint(subject);
  };

  const getProducts = async (request: GetProductsRequest, ctx: HandlerContext): Promise<GetProductsResponse> => {
    const refs = spineRefs(request.refs);
    const client = spine();
    const assertion = await assertionFor(ctx);

    let upstream: { productsJson: string; nextPageToken: string };
    try {
      upstream = await client.getProducts(refs, now().toISOString(), assertion, {
        pageSize: request.pageSize,
        pageToken: request.pageToken,
      });
    } catch (err) {
      throw relay(err);
    }

    const faults: HeadlineFault[] = [];
    const read = readProductsPayload(upstream.productsJson, (fault) => faults.push(fault));
    if (read === null) throw unreadable('products');
    logDroppedHeadlines(faults, read.products);
    asTheClientAsked(request.refs, refs, read);
    await recordKnownOrWithhold(request.refs, read, ctx.values.get(kCallerSubject));
    return create(GetProductsResponseSchema, { ...read, nextPageToken: upstream.nextPageToken });
  };

  /**
   * INV-K (migrations/0013_mfc_known.sql): before a card R answers a ph(N) ref, N -> R is recorded
   * for the caller's own placeholder row bases (src/import/known.ts), in one statement that commits
   * before the answer; an exact-match (mfc, N) ref is recorded the same way. No such ref on a card:
   * no query. The write failing: each ph(N) ref is answered unresolved, so no device holds R for
   * ph(N) unrecorded; the line says how many, never which.
   */
  const recordKnownOrWithhold = async (asked: readonly ProductRef[], read: { products: ProductCard[]; unresolved: ProductRef[] }, userId: string | null): Promise<void> => {
    if (deps.known === undefined || userId === null) return;
    const pairs: [string, string][] = [];
    const phHeads = new Set<string>();
    for (const card of read.products) {
      for (const r of card.requestedAs) {
        const id = mfcIdOf(r);
        if (id === null) continue;
        pairs.push([id, card.headId]);
        if (r.ref.case === 'headId') phHeads.add(r.ref.value);
      }
    }
    if (pairs.length === 0) return;
    try {
      await recordKnown(deps.known, userId, pairs);
    } catch (err) {
      knownLog({ event: 'catalog.known.failed', refs: pairs.length, withheld: phHeads.size, ...errorCause(err) }, 'known ids not recorded: placeholder refs answered unresolved');
      const withheld = (r: ProductRef): boolean => r.ref.case === 'headId' && phHeads.has(r.ref.value);
      read.products = read.products.filter((card) => (card.requestedAs = card.requestedAs.filter((r) => !withheld(r))).length > 0);
      read.unresolved.push(...asked.filter(withheld).map(copyRef));
    }
  };

  const restrictionSource = deps.restrictions ?? NO_DISPLAY_RESTRICTIONS;
  const displayLog: DisplayLog = deps.displayLog ?? (() => {});
  const listLog: ListLog = deps.listLog ?? (() => {});
  // Every CatalogService call is the signed-in user in their own views (catalog.proto).
  const context: ViewerContext = deps.viewerContext ?? 'owner';

  const logDecision = (row: ImageRow, image: ProductImage, decision: DisplayDecision): void => {
    const withheld = !decision.image ? 'image' : decision.denials.length > 0 ? 'mask' : null;
    const event: DisplayEvent = {
      image_id: image.derivativeId,
      head_id: row.headId,
      context,
      withheld,
      sources_known: row.sources !== null,
      denials: decision.denials.map((d) => ({ rule: d.rule, scope: d.scope })),
    };
    if (withheld === null) displayLog('debug', event, 'display evaluated');
    else displayLog('info', event, 'display restriction withheld');
  };

  /** Whether the row is shown; its decision is applied to its image, and logged by `log`. */
  const decide = (row: ImageRow, set: DisplayRestrictionSet): { shown: boolean; log: () => void } => {
    if (row.image === null) return { shown: false, log: () => {} };
    const image = row.image;
    const decision = decideDisplay(
      {
        imageId: row.image.derivativeId,
        productIds: set.productIdsFor(row.headId),
        sources: row.sources,
        hasMask: row.mask !== null,
        hasOwnAlpha: row.own.grounding !== null,
      },
      set.restrictions,
      context,
    );
    if (decision.image) presentImage(image, row, decision);
    return { shown: decision.image, log: () => logDecision(row, image, decision) };
  };

  const getProductImages = async (
    request: GetProductImagesRequest,
    ctx: HandlerContext,
  ): Promise<GetProductImagesResponse> => {
    const ids = headIds(request.headIds);
    const known = knownLists(request.known, ids);
    // Images off: nothing to show, so nothing to ask — not even OpenFGA.
    if (deps.mediaBaseUrl === null) return create(GetProductImagesResponseSchema, {});
    const mediaBaseUrl = deps.mediaBaseUrl;
    const cursor = decodeImageToken(request.pageToken);
    const client = spine();
    let set: DisplayRestrictionSet;
    try {
      set = await restrictionSource.current();
    } catch {
      // No restriction set, no image: never an unevaluated list.
      throw new ConnectError('display restrictions are unavailable', Code.Unavailable);
    }
    const assertion = await assertionFor(ctx);
    const want = imagePageSize(request.pageSize);
    const read = async (at: string, size: number): Promise<{ rows: ImageRow[]; next: string }> => {
      let upstream: { imagesJson: string; nextPageToken: string };
      try {
        upstream = await client.getProductImages(ids, now().toISOString(), assertion, { pageSize: size, pageToken: at });
      } catch (err) {
        throw relay(err);
      }
      const rows = readImageRows(upstream.imagesJson, mediaBaseUrl, deps.imageTiers ?? false);
      if (rows === null) throw unreadable('images');
      return { rows, next: upstream.nextPageToken };
    };
    // The batch's first call, or a token cut between heads whose row at k is still the one it marked.
    const atHead = (rows: readonly ImageRow[]): boolean => {
      if (request.pageToken === '') return true;
      const row = rows[cursor.k];
      return cursor.b === true && row !== undefined && rowMark(row) === cursor.r;
    };
    const page: ImagePage = { set, want, cursor, atHead, read };
    return known.size === 0 ? plainPage(page) : versionedPage(page, known);
  };

  interface ImagePage {
    set: DisplayRestrictionSet;
    want: number;
    cursor: ImageCursor;
    /** Whether the row at the cursor, on the call's first read, is known to be a head's first row. */
    atHead: (rows: readonly ImageRow[]) => boolean;
    read: (at: string, size: number) => Promise<{ rows: ImageRow[]; next: string }>;
  }
  /**
   * Whether rows[j] is the first row of its head: after another head's row on the same read, or, at the
   * cursor of the call's first read, as `atHead` says. Row 0 of any later read is never known to be.
   */
  const startsHead = (rows: readonly ImageRow[], j: number, atHead: boolean): boolean =>
    j > 0 ? rows[j - 1]!.headId !== rows[j]!.headId : atHead;

  // Without known: rows cut as before 0.11.0 (rule B); a head read whole in this call gets its version (rule A).
  const plainPage = async ({ set, want, cursor: first, atHead: headAt, read }: ImagePage): Promise<GetProductImagesResponse> => {
    let cursor = first;
    // The first read is at the size its page was cut at, so k counts the same rows.
    let size = first.n ?? want;
    const promoter = new PrimaryPromoter(cursor.p);
    const products: ProductImages[] = [];
    let count = 0;
    // The head being read, and whether its first row was read in this call.
    let open: { headId: string; whole: boolean } | null = null;
    const ended = (): void => {
      const last = products[products.length - 1];
      if (open !== null && open.whole && last !== undefined && last.headId === open.headId) last.version = listVersion(last.headId, last.images);
    };

    for (let reads = 1; ; reads += 1) {
      const { rows, next } = await read(cursor.s, size);
      const atHead = reads === 1 && headAt(rows);

      for (let j = cursor.k; j < rows.length; j += 1) {
        const row = rows[j]!;
        if (open === null || open.headId !== row.headId) {
          ended();
          open = { headId: row.headId, whole: open !== null || startsHead(rows, j, atHead) };
        }
        if (count === want) {
          return create(GetProductImagesResponseSchema, {
            products,
            nextPageToken: encodeImageToken({ s: cursor.s, k: j, p: promoter.pending(), ...(size !== want ? { n: size } : {}) }),
          });
        }
        const decided = decide(row, set);
        decided.log();
        const primary = promoter.admit(row.headId, row.primary, decided.shown);
        if (primary === null) continue;
        const image = row.image!;
        image.primary = primary;
        const last = products[products.length - 1];
        if (last !== undefined && last.headId === row.headId) last.images.push(image);
        else products.push(create(ProductImagesSchema, { headId: row.headId, images: [image] }));
        count += 1;
      }

      if (next === '') {
        ended();
        return create(GetProductImagesResponseSchema, { products, nextPageToken: '' });
      }
      cursor = { s: next, k: 0, p: [] };
      size = want;
      if (count === want || reads >= MAX_SPINE_IMAGE_READS) {
        return create(GetProductImagesResponseSchema, {
          products,
          nextPageToken: encodeImageToken({ s: cursor.s, k: 0, p: promoter.pending() }),
        });
      }
    }
  };

  /** A head read in a versioned call, not yet placed on the page. */
  interface OpenHead {
    headId: string;
    images: ProductImage[];
    logs: (() => void)[];
    /** Where its first row read in this call is: the spine page, the size it was read at, the row. */
    at: { s: string; n: number; k: number };
    /** Its first row was read in this call. */
    whole: boolean;
    /** The call read no head before it. */
    first: boolean;
    /** The mark of its first row when that row is shown to the caller (rowMark), else null. */
    mark: string | null;
  }

  // With known (rule B): pages cut only between heads, unchanged heads named, not sent.
  const versionedPage = async ({ set, want, cursor: first, atHead: headAt, read }: ImagePage, known: ReadonlyMap<string, string>): Promise<GetProductImagesResponse> => {
    const started = now().getTime();
    let cursor = first;
    let size = first.n ?? want;
    const promoter = new PrimaryPromoter(cursor.p);
    const products: ProductImages[] = [];
    const unchanged: string[] = [];
    let sentRows = 0;
    let splitHeads = 0;
    let open: OpenHead | null = null;

    // Spine reads past the bound for the call's first head, and whether they reached MAX_FIRST_HEAD_READS.
    let extraReads = 0;
    let cappedHeads = 0;

    const answer = (nextPageToken: string): GetProductImagesResponse => {
      listLog(
        {
          known: known.size,
          unchanged: unchanged.length,
          sent_heads: products.length,
          sent_rows: sentRows,
          split_heads: splitHeads,
          extra_reads: extraReads,
          capped_heads: cappedHeads,
        },
        'image lists versioned',
      );
      return create(GetProductImagesResponseSchema, { products, nextPageToken, unchangedHeadIds: unchanged });
    };
    /**
     * A cut at row k of page s, read at size n, as a token. A page read at the request's page_size is
     * cut as it is: an older replica, which knows no `n`, reads the same rows at the same k. A page read
     * at another size (the first head's long read, or a client that changed page_size) is first
     * re-aligned: page s read at size k ends exactly at the cut, so its next spine token starts there,
     * and the token is that spine token with k = 0, which every replica reads alike.
     */
    const cutAt = async (s: string, n: number, k: number, extra: Pick<ImageCursor, 'p' | 'b' | 'r'>): Promise<string> => {
      if (n === want || k === 0) return encodeImageToken({ s, k, n, ...extra });
      const { next } = await read(s, k);
      // The spine ended inside rows it had just sent: it changed under the read, and only a retry is safe.
      if (next === '') throw new ConnectError('spine read is unavailable', Code.Unavailable);
      return encodeImageToken({ s: next, k: 0, ...extra });
    };
    const send = (h: OpenHead, version: string): void => {
      for (const log of h.logs) log();
      if (h.images.length === 0) return; // nothing shown: absent, never unchanged (rule C)
      products.push(create(ProductImagesSchema, { headId: h.headId, images: h.images, version }));
      sentRows += h.images.length;
    };
    /** A head read to its end: placed, or false when it does not fit the rows left on this page. */
    const place = (h: OpenHead): boolean => {
      const version = h.whole && h.images.length > 0 ? listVersion(h.headId, h.images) : '';
      if (version !== '' && known.get(h.headId) === version) {
        for (const log of h.logs) log();
        unchanged.push(h.headId);
        return true;
      }
      if (sentRows + h.images.length > want) return false;
      send(h, version);
      return true;
    };
    /**
     * Cut before a head this call read but did not place: the next call reads it from its first row,
     * and versions it only while that row is still the one marked here. A head whose first row is not
     * shown carries no mark, so the next call does not version it (rule A, the safe direction).
     */
    const before = async (h: OpenHead): Promise<GetProductImagesResponse> =>
      answer(await cutAt(h.at.s, h.at.n, h.at.k, h.mark === null ? { p: [] } : { p: [], b: true, r: h.mark }));
    /** The call's first head cannot be placed whole: send what is read of it, with no version (rule A). */
    const split = async (h: OpenHead, s: string, n: number, k: number): Promise<GetProductImagesResponse> => {
      const token = await cutAt(s, n, k, { p: promoter.pending() });
      send(h, '');
      splitHeads += 1;
      return answer(token);
    };
    // Past the read bound with the first head still open, the call reads on until that head ends
    // (rule B: a head that fits page_size is never split), at MAX_IMAGE_PAGE rows a read, for at most
    // MAX_FIRST_HEAD_READS reads: a head longer than that, or a spine that never ends, is split there.
    let longRead = false;

    for (let reads = 1; ; reads += 1) {
      const { rows, next } = await read(cursor.s, size);
      if (longRead) extraReads += 1;
      const atHead = reads === 1 && headAt(rows);

      for (let j = cursor.k; j < rows.length; j += 1) {
        const row = rows[j]!;
        const opens = open === null || open.headId !== row.headId;
        if (opens) {
          if (open !== null && !place(open)) return before(open);
          if (longRead) {
            // The first head is placed: stop before this one, marked when its first row is shown.
            const shown = decide(row, set).shown;
            return answer(await cutAt(cursor.s, size, j, shown ? { p: [], b: true, r: rowMark(row) } : { p: [] }));
          }
          open = {
            headId: row.headId,
            images: [],
            logs: [],
            at: { s: cursor.s, n: size, k: j },
            whole: open !== null || startsHead(rows, j, atHead),
            first: open === null,
            mark: null,
          };
        }
        const h = open!;
        const decided = decide(row, set);
        if (opens && decided.shown) h.mark = rowMark(row);
        if (decided.shown && h.images.length === want) {
          // Over page_size: the only head that is ever split, and only as the page's first.
          if (!h.first) return before(h);
          return split(h, cursor.s, size, j);
        }
        h.logs.push(decided.log);
        const primary = promoter.admit(row.headId, row.primary, decided.shown);
        if (primary === null) continue;
        row.image!.primary = primary;
        h.images.push(row.image!);
      }

      if (next === '') {
        if (open !== null && !place(open)) return before(open);
        return answer('');
      }
      cursor = { s: next, k: 0, p: [] };
      size = want;
      if (longRead) {
        if (extraReads >= MAX_FIRST_HEAD_READS) {
          cappedHeads += 1;
          return split(open!, cursor.s, want, 0);
        }
        size = MAX_IMAGE_PAGE;
      } else if (reads >= MAX_VERSIONED_SPINE_READS || now().getTime() - started >= VERSIONED_READ_BUDGET_MS) {
        // The open head's end is not read yet. With no row read, nothing marks the next one: no b.
        if (open === null) return answer(encodeImageToken({ ...cursor, p: first.p }));
        if (!open.first) return before(open);
        longRead = true;
        size = MAX_IMAGE_PAGE;
      }
    }
  };

  const searchProducts = async (
    request: SearchProductsRequest,
    ctx: HandlerContext,
  ): Promise<SearchProductsResponse> => {
    const query = searchQuery(request.query);
    const client = spine();
    const assertion = await assertionFor(ctx);

    let upstream: { productsJson: string; nextPageToken: string };
    try {
      upstream = await client.searchProducts(query, now().toISOString(), assertion, {
        pageSize: Math.min(request.pageSize, MAX_SEARCH_PAGE),
        pageToken: request.pageToken,
      });
    } catch (err) {
      throw relaySearch(err);
    }

    const faults: HeadlineFault[] = [];
    const products = readSearchPayload(upstream.productsJson, (fault) => faults.push(fault));
    if (products === null) throw unreadable('search');
    logDroppedHeadlines(faults, products);
    return create(SearchProductsResponseSchema, { products, nextPageToken: upstream.nextPageToken });
  };

  return (router: ConnectRouter) => {
    router.service(CatalogService, { getProducts, getProductImages, searchProducts });
  };
}
