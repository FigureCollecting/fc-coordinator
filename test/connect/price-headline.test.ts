/**
 * ProductCard.price_headline: the spine's display.priceHeadline through the card mapper. The contract's
 * PriceHeadline comment is the rule: one broken rule and the whole headline is absent, never repaired,
 * and the card is served without it. catalog.test.ts takes both endpoints over the wire.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isFieldSet, toBinary, toJson } from '@bufbuild/protobuf';
import { PriceHeadlineSchema, ProductCardSchema, type PriceHeadline } from '@figurecollecting/fc-api-contract';
import { readProductsPayload, readSearchPayload, toProductCard } from '../../src/connect/catalog.js';
import { CANNED_HEAD_ID } from '../helpers/fakeSpineRead.js';

type Raw = Record<string, unknown>;

const FROM: Raw = {
  fromAmount: '12800',
  fromCurrency: 'JPY',
  fromStore: 'amiami',
  approxUsdFrom: '85.33',
  fxMonth: '2026-11',
  asOf: '2026-12-01T09:00:00.000000Z',
  freshUntil: '2026-12-02T09:00:00.000000Z',
  storeCount: 2,
};
const RANGE: Raw = { ...FROM, toAmount: '129.99', toCurrency: 'USD', toStore: 'solaris', approxUsdTo: '129.99', storeCount: 3 };
const TO_FIELDS = ['toAmount', 'toCurrency', 'toStore', 'approxUsdTo'] as const;

const recordWith = (priceHeadline: unknown): Raw => ({
  productId: CANNED_HEAD_ID,
  requestedAs: [],
  display: { name: 'Miku', priceHeadline },
  identifiers: [],
  attrs: {},
});

/** The headline of the card a record makes; the card itself must be served, title and all. */
const mapped = (raw: unknown): PriceHeadline | undefined => {
  const card = toProductCard(recordWith(raw));
  expect(card?.headId).toBe(CANNED_HEAD_ID);
  expect(card?.title?.value).toBe('Miku');
  expect(isFieldSet(card!, ProductCardSchema.field.priceHeadline)).toBe(card!.priceHeadline !== undefined);
  return card!.priceHeadline;
};
const json = (raw: unknown): unknown => {
  const headline = mapped(raw);
  return headline === undefined ? undefined : toJson(PriceHeadlineSchema, headline);
};
const without = (raw: Raw, ...keys: string[]): Raw => Object.fromEntries(Object.entries(raw).filter(([k]) => !keys.includes(k)));

describe('a whole headline maps field by field', () => {
  it('maps a single price and sets none of the to fields', () => {
    expect(json(FROM)).toEqual(FROM);
    const headline = mapped(FROM)!;
    for (const field of TO_FIELDS) expect(isFieldSet(headline, PriceHeadlineSchema.field[field])).toBe(false);
  });

  it('maps a range, every field of the contract set', () => {
    expect(json(RANGE)).toEqual(RANGE);
    expect(Object.keys(RANGE).sort()).toEqual(PriceHeadlineSchema.fields.map((f) => f.localName).sort());
  });

  it('keeps an absent headline absent', () => {
    expect(mapped(undefined)).toBeUndefined();
  });

  it.each([null, 'x', 12800, true, [], [FROM], {}])('drops a headline that is not a headline object: %j', (raw) => {
    expect(mapped(raw)).toBeUndefined();
  });
});

describe("the contract's golden vectors", () => {
  const vectors = JSON.parse(
    readFileSync(createRequire(import.meta.url).resolve('@figurecollecting/fc-api-contract/golden/price-headline-vectors.json'), 'utf8'),
  ) as { cases: { name: string; headline: Raw | null; wellFormed: boolean }[] };

  it('holds both well-formed and malformed cases', () => {
    expect(new Set(vectors.cases.map((c) => c.wellFormed))).toEqual(new Set([true, false]));
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(json(c.headline)).toEqual(c.wellFormed ? c.headline : undefined);
  });
});

describe('one malformed field drops the whole headline, and the card is still served', () => {
  const NOT_STRINGS = [undefined, null, 12800, true, {}, ['12800']];
  const BAD_AMOUNTS = [
    ...NOT_STRINGS, '', ' ', '0', '0.00', '-1', '+1', '1e3', 'NaN', 'Infinity', '0x10', '1,280', '.5', '5.', '01', ' 1', '1 ', '1\n',
    '１２', '9'.repeat(33), `0.${'0'.repeat(40)}1`, '9'.repeat(100_000),
  ];
  // A list of one good value reads as that value wherever it is coerced to a string.
  const BAD_CURRENCIES = [...NOT_STRINGS, ['JPY'], ['USD'], '','jpy', 'Jpy', 'JP', 'JPYY', '¥', ' JPY', 'JPY ', 'JPY\n', 'JP1', 'J'.repeat(100_000)];
  const BAD_STORES = [...NOT_STRINGS, '', ' ', ' amiami', 'amiami ', 'amiami\n', 'a'.repeat(65), 'a'.repeat(100_000)];
  const BAD_INSTANTS = [
    ...NOT_STRINGS, '', 'soon', '2026-12-01', '2026-12-01T09:00:00Z', '2026-12-01T09:00:00.000000', '2026-12-01 09:00:00.000000Z',
    '2026-12-01T09:00:00.000000+00:00', '2026-02-30T09:00:00.000000Z', '2026-13-01T09:00:00.000000Z', '2026-12-01T25:00:00.000000Z',
    '2026-12-01T09:00:00.000000Z\n', '-2026-12-01T09:00:00.000000Z', `2026-12-01T09:00:00.${'0'.repeat(100_000)}Z`,
  ];
  const BAD: Record<string, unknown[]> = {
    fromAmount: BAD_AMOUNTS,
    toAmount: BAD_AMOUNTS,
    approxUsdFrom: BAD_AMOUNTS,
    approxUsdTo: BAD_AMOUNTS,
    fromCurrency: BAD_CURRENCIES,
    toCurrency: BAD_CURRENCIES,
    fromStore: BAD_STORES,
    toStore: BAD_STORES,
    fxMonth: [...NOT_STRINGS, ['2026-11'], '', 'x2026-11','2026', '2026-00', '2026-13', '2026-1', '2026-11-01', '2026-11\n', '-026-11', '9'.repeat(100_000)],
    asOf: BAD_INSTANTS,
    freshUntil: BAD_INSTANTS,
    storeCount: [undefined, null, 0, -1, 1.5, NaN, Infinity, 4_294_967_296, 1e300, '3', true, [3]],
  };

  it('covers every field of the contract', () => {
    expect(Object.keys(BAD).sort()).toEqual(PriceHeadlineSchema.fields.map((f) => f.localName).sort());
  });

  it.each(Object.entries(BAD))('%s', (field, values) => {
    for (const value of values) {
      const shown = `${field}=${String(JSON.stringify(value)).slice(0, 60)}`;
      expect(mapped({ ...RANGE, [field]: value }), shown).toBeUndefined();
    }
    expect(mapped(without(RANGE, field)), `${field} missing`).toBeUndefined();
    expect(mapped(RANGE)).toBeDefined();
  });

  it.each(TO_FIELDS)('%s alone, without the other to fields', (field) => {
    expect(mapped({ ...FROM, [field]: RANGE[field] })).toBeUndefined();
  });

  // A choice: the spine leaves unset to fields out, so a null is a fault and never read as "no range".
  it('drops to fields sent as null rather than reading them as unset', () => {
    expect(mapped({ ...FROM, toAmount: null, toCurrency: null, toStore: null, approxUsdTo: null })).toBeUndefined();
    for (const field of TO_FIELDS) expect(mapped({ ...FROM, [field]: null }), field).toBeUndefined();
  });

  // Beside a January as_of, month 00 is one month old: only the form of the month refuses it.
  it('drops month 00 where its age alone would pass', () => {
    const january = { ...FROM, asOf: '2026-01-10T00:00:00.000000Z', freshUntil: '2026-01-12T00:00:00.000000Z' };
    expect(mapped({ ...january, fxMonth: '2026-01' })).toBeDefined();
    expect(mapped({ ...january, fxMonth: '2026-00' })).toBeUndefined();
  });

  it('names the first field that failed, and nothing for a whole or an absent headline', () => {
    const reasons = (raw: unknown): string[] => {
      const seen: string[] = [];
      toProductCard(recordWith(raw), (reason) => seen.push(reason));
      return seen;
    };
    for (const field of Object.keys(BAD)) expect(reasons({ ...RANGE, [field]: '' })).toEqual([field]);
    expect(reasons({ ...RANGE, storeCount: 0, fromCurrency: 'jpy', toAmount: 'x' })).toEqual(['fromCurrency']);
    expect(reasons({ ...RANGE, freshUntil: RANGE['asOf'] })).toEqual(['freshUntil']);
    expect(reasons({ ...RANGE, fxMonth: '2026-01' })).toEqual(['fxMonth']);
    expect(reasons({ ...RANGE, approxUsdTo: '1' })).toEqual(['approxUsdTo']);
    expect(reasons({ ...RANGE, toAmount: '1', toCurrency: 'JPY' })).toEqual(['toAmount']);
    expect(reasons('x')).toEqual(['priceHeadline']);
    expect(reasons(null)).toEqual(['priceHeadline']);
    for (const raw of [undefined, FROM, RANGE]) expect(reasons(raw)).toEqual([]);
  });

  it('keeps the values at the bounds', () => {
    const edge = { ...FROM, fromAmount: '9'.repeat(32), fromStore: 'a'.repeat(64), approxUsdFrom: '0.01', storeCount: 4_294_967_295 };
    expect(json(edge)).toEqual(edge);
  });
});

describe('nothing else passes through', () => {
  it('never puts an unknown key on the wire, beside the headline or inside it', () => {
    const dirty = { ...RANGE, listingUrl: 'https://store.example/SHOULD-NEVER-SHIP', maxAgeDays: 3, sourceProductIds: ['SHOULD-NEVER-SHIP'], $typeName: 'x' };
    expect(json(dirty)).toEqual(RANGE);
    const dirtyCard = toProductCard({ ...recordWith(dirty), price: '1', priceHeadline: RANGE })!;
    expect(toBinary(ProductCardSchema, dirtyCard)).toEqual(toBinary(ProductCardSchema, toProductCard(recordWith(RANGE))!));
  });

  // protobuf-es takes an object that names the message's own type as it is, extra keys and all.
  it('builds the message anew even when the spine object names the contract type', () => {
    const posing = { ...RANGE, $typeName: 'coordinator.v1.PriceHeadline', listingUrl: 'SHOULD-NEVER-SHIP', $unknown: [{ no: 99, wireType: 0, data: [1] }] };
    expect(Object.keys(mapped(posing)!).sort()).toEqual(Object.keys(mapped(RANGE)!).sort());
    expect(mapped(posing)!.$unknown).toBeUndefined();
  });

  it('reads the headline from display.priceHeadline alone', () => {
    const elsewhere: Raw = { ...recordWith(undefined), priceHeadline: FROM, attrs: { priceHeadline: FROM, price_headline: FROM } };
    (elsewhere['display'] as Raw)['price_headline'] = FROM;
    expect(toProductCard(elsewhere)!.priceHeadline).toBeUndefined();
  });
});

describe('amounts keep their exact decimal form', () => {
  it.each(['0.1', '12800.00', '0.30000000000000004', '9007199254740993', '123456789012.01', '99999999999999999.99'])('%s', (amount) => {
    const headline = mapped({ ...FROM, fromAmount: amount, approxUsdFrom: amount })!;
    expect([headline.fromAmount, headline.approxUsdFrom]).toEqual([amount, amount]);
  });
});

describe('a range has its high above its low', () => {
  const usd = (from: string, to: string): Raw => ({ ...RANGE, approxUsdFrom: from, approxUsdTo: to });

  it.each([
    ['85.33', '85.32'],
    ['85.33', '85.33'],
    ['85.33', '85.330'],
    ['100', '99.99'],
    ['99999999999999999.99', '99999999999999999.98'],
  ])('drops approx US dollars %s to %s', (from, to) => {
    expect(mapped(usd(from, to))).toBeUndefined();
  });

  it.each([
    ['85.3', '85.31'],
    ['85', '85.01'],
    ['9.99', '10'],
    ['99999999999999999.98', '99999999999999999.99'],
  ])('keeps approx US dollars %s to %s', (from, to) => {
    expect(json(usd(from, to))).toEqual(usd(from, to));
  });

  // to_currency "may differ from from_currency" (catalog.proto): the native amounts are then not comparable.
  it('keeps ends in different currencies, whichever number is larger', () => {
    expect(RANGE['fromCurrency']).not.toBe(RANGE['toCurrency']);
    expect(json(RANGE)).toEqual(RANGE);
  });

  it.each(['12800', '12799.99', '900'])('drops ends in one currency whose high, %s, is not above 12800', (toAmount) => {
    expect(mapped({ ...RANGE, toAmount, toCurrency: 'JPY' })).toBeUndefined();
  });

  it('keeps ends in one currency when the high is above', () => {
    const yen = { ...RANGE, toAmount: '19500', toCurrency: 'JPY' };
    expect(json(yen)).toEqual(yen);
  });
});

describe('the dates', () => {
  it.each(['2026-12-01T09:00:00.000000Z', '2026-12-01T08:59:59.999999Z'])('drops a fresh_until not after as_of: %s', (freshUntil) => {
    expect(mapped({ ...FROM, freshUntil })).toBeUndefined();
  });

  // catalog.proto: "A client does not show the headline at or after it": hiding is the client's, so the
  // coordinator sends an expired one as it is and changes no digit of it.
  it('passes fresh_until through unchanged, long expired or far ahead', () => {
    const expired = { ...FROM, fxMonth: '2019-12', asOf: '2020-01-01T00:00:00.000000Z', freshUntil: '2020-01-01T00:00:00.000001Z' };
    expect(json(expired)).toEqual(expired);
    expect(mapped({ ...FROM, freshUntil: '2099-12-31T23:59:59.123456Z' })?.freshUntil).toBe('2099-12-31T23:59:59.123456Z');
  });

  // catalog.proto: "The server sends no headline whose fx_month is more than two months before the month of as_of."
  it('drops an fx_month more than two months before as_of, across a year end too', () => {
    const at = (fxMonth: string, month: string): Raw => ({
      ...FROM, fxMonth, asOf: `${month}-01T00:00:00.000000Z`, freshUntil: `${month}-02T00:00:00.000000Z`,
    });
    expect(mapped(at('2026-10', '2026-12'))).toBeDefined();
    expect(mapped(at('2026-09', '2026-12'))).toBeUndefined();
    expect(mapped(at('2026-12', '2027-02'))).toBeDefined();
    expect(mapped(at('2026-11', '2027-02'))).toBeUndefined();
  });

  // Rates are the month's of the write, as_of the oldest read behind the price: later is normal.
  it.each(['2026-12', '2027-03'])('keeps an fx_month later than as_of: %s', (fxMonth) => {
    const later = { ...FROM, fxMonth, asOf: '2026-11-20T09:00:00.000000Z', freshUntil: '2026-12-20T09:00:00.000000Z' };
    expect(json(later)).toEqual(later);
  });
});

// Each path that builds a ProductCard, so one cannot be rewired off the mapper without a red test.
describe('the product paths carry the headline', () => {
  const paths = { 'readProductsPayload (GetProducts)': (s: string) => readProductsPayload(s)?.products, 'readSearchPayload (SearchProducts)': readSearchPayload };

  it.each(Object.entries(paths))('%s', (_name, read) => {
    const cards = read(JSON.stringify({ products: [recordWith(RANGE), recordWith({ ...RANGE, fromAmount: '-1' }), recordWith(undefined)] }))!;
    expect(cards.map((c) => c.title?.value)).toEqual(['Miku', 'Miku', 'Miku']);
    expect(cards.map((c) => c.priceHeadline && toJson(PriceHeadlineSchema, c.priceHeadline))).toEqual([RANGE, undefined, undefined]);
  });
});
