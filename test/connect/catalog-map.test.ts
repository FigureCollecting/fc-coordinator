/**
 * The CatalogService MAPPERS, as pure functions: spine JSON in, coordinator.v1
 * messages out. test/connect/catalog.test.ts drives the same code end to end;
 * this file pins the edges a fake spine has no reason to produce — odd facet
 * kinds, junk identifiers, a malformed image row — and the allowlist ITSELF.
 */
import { describe, expect, it } from 'vitest';
import { fromBinary, isFieldSet, toBinary } from '@bufbuild/protobuf';
import { ProductCardSchema, ProductKind } from '@figurecollecting/fc-api-contract';
import {
  CARD_TEXT_ALLOWLIST,
  CONTENT_LEVELS,
  MAX_CATALOG_REFS,
  readImageRows,
  readProductsPayload,
  readSearchPayload,
  resolveMediaBaseUrl,
  toProductCard,
} from '../../src/connect/catalog.js';
import { CANNED_HEAD_ID, cannedProductRecord } from '../helpers/fakeSpineRead.js';

const MEDIA = 'https://images.figurecollecting.test/d';
const SHA = 'c'.repeat(64);

/** Any key that could name an image, a URL, or a store's original. */
const IMAGE_OR_ORIGINAL = /image|img|url|uri|href|src|photo|picture|thumb|original|media/i;

const facet = (over: Record<string, unknown>): Record<string, unknown> => ({
  kind: 'text',
  value: 'v',
  asOf: '2026-09-01 10:00:00+00',
  ...over,
});

const record = (attrs: Record<string, unknown>, display: Record<string, unknown> = {}): Record<string, unknown> => ({
  productId: CANNED_HEAD_ID,
  requestedAs: [],
  display,
  identifiers: [],
  attrs,
});

describe('the allowlist itself', () => {
  it('names no key that could carry an image URL or an original', () => {
    for (const [field, spec] of Object.entries(CARD_TEXT_ALLOWLIST)) {
      for (const key of [spec.display, spec.claim]) {
        if (key !== null) expect(`${field}:${key}`).not.toMatch(IMAGE_OR_ORIGINAL);
      }
    }
  });

  it('covers exactly the CardText fields a ProductCard has, no more and no fewer', () => {
    const cardTextFields = ProductCardSchema.fields
      .filter((f) => f.message?.typeName === 'coordinator.v1.CardText')
      .map((f) => f.localName)
      .sort();
    expect(Object.keys(CARD_TEXT_ALLOWLIST).sort()).toEqual(cardTextFields);
  });

  // Every ProductCard field is either mapped here or named as not mapped yet, so a field a contract
  // release adds fails this test until someone decides. price_headline (0.10.0) is not mapped yet:
  // a record that carries a price in every spelling still makes a card without one.
  const MAPPED = [
    'headId', 'requestedAs', 'title', 'manufacturer', 'series', 'character', 'scale', 'releaseYm', 'gtin14s',
    'contentLevel', 'heightMm', 'widthMm', 'depthMm', 'category', 'kind', 'derivativeIds',
  ];
  const NOT_MAPPED = ['priceHeadline'];

  it('maps exactly the pinned ProductCard fields and leaves price_headline (0.10.0) unmapped', () => {
    expect(ProductCardSchema.fields.map((f) => f.localName).sort()).toEqual([...MAPPED, ...NOT_MAPPED].sort());
    const price = facet({ kind: 'num', value: '12800' });
    const headline = { low: { amount: '12800', currency: 'JPY' }, high: { amount: '15800', currency: 'JPY' }, freshUntil: '2026-12-31' };
    const priced = record(
      { price, price_headline: price, priceHeadline: price, price_low: price, lowest_price: price, prices: price },
      { price: '12800', priceHeadline: headline, price_headline: headline, prices: [headline] },
    );
    const card = toProductCard(priced)!;
    expect(isFieldSet(card, ProductCardSchema.field.priceHeadline)).toBe(false);
    const set = ProductCardSchema.fields.filter((f) => isFieldSet(card, f)).map((f) => f.localName);
    expect(set.filter((name) => !MAPPED.includes(name))).toEqual([]);
    expect(toBinary(ProductCardSchema, card)).toEqual(toBinary(ProductCardSchema, toProductCard(record({}, {}))!));
  });

  it('pins the batch bound the contract states as a number', () => {
    expect(MAX_CATALOG_REFS).toBe(200);
  });
});

describe('toProductCard — values', () => {
  it('maps the canned record, dropping the image URLs, the unknown key and the gated key', () => {
    const card = toProductCard(cannedProductRecord([{ gtin14: '04573102591234' }], true));
    const json = JSON.stringify(card);
    expect(card?.headId).toBe(CANNED_HEAD_ID);
    expect(json).not.toContain('images.store.example');
    expect(json).not.toContain('SHOULD-NEVER-SHIP');
    expect(json).not.toContain('stockOnHand');
    expect(card?.title?.value).toBe('Hatsune Miku Symphony 2025 Ver.');
  });

  it.each([
    ['a term, through its label', facet({ kind: 'term', value: 'f3d9c0de-0000-4000-8000-000000000001', label: 'Hatsune Miku' }), 'Hatsune Miku'],
    ['a number', facet({ kind: 'num', value: '7' }), '7'],
    ['a date', facet({ kind: 'date', value: '2026-03-01' }), '2026-03-01'],
  ])('reads a claim-only field from %s', (_label, f, expected) => {
    expect(toProductCard(record({ character: f }))?.character?.value).toBe(expected);
  });

  it.each([
    ['a term with no label (never a bare term uuid)', facet({ kind: 'term', value: 'f3d9c0de-0000-4000-8000-000000000001' })],
    ['a json value', facet({ kind: 'json', value: null, json: { a: 1 } })],
    ['a kind nobody has defined', facet({ kind: 'blob', value: 'x' })],
    ['an empty value', facet({ value: '' })],
    ['a non-string value', facet({ value: 7 })],
    ['a facet that is not an object', 'Hatsune Miku'],
  ])('leaves a claim-only field ABSENT for %s', (_label, f) => {
    expect(toProductCard(record({ character: f }))?.character).toBeUndefined();
  });

  it('never shows a bare term uuid that the projection fell back to for a label-less term', () => {
    // The spine's display projection is `label ?? value`, so a term whose label
    // it could not resolve arrives as its uuid on a display-backed field.
    const uuid = '0d6f6e1a-1111-4222-8333-444455556666';
    const card = toProductCard(
      record(
        {
          manufacturer: facet({ kind: 'term', value: uuid }),
          name: facet({ kind: 'term', value: uuid, label: '' }),
          origin_series: facet({ kind: 'term', value: uuid, label: 'Vocaloid' }),
          scale: facet({ kind: 'text', value: uuid }),
        },
        { manufacturer: uuid, name: uuid, originSeries: uuid, scale: uuid },
      ),
    );
    expect(card?.manufacturer).toBeUndefined();
    expect(card?.title).toBeUndefined();
    // Not a bare uuid: the display value names a label that came from elsewhere,
    // or a text claim that simply is that string.
    expect(card?.series).toMatchObject({ value: uuid, asOf: '' });
    expect(card?.scale).toMatchObject({ value: uuid, asOf: '2026-09-01T10:00:00.000000Z' });
  });

  // Each display-backed field is guarded on its own: origin_series and scale
  // are term axes too, and the projection falls back to the uuid for both.
  it.each([
    ['series', 'origin_series', 'originSeries'],
    ['scale', 'scale', 'scale'],
  ] as const)('drops %s when it is the bare uuid of a label-less term', (field, claim, shown) => {
    const uuid = '0d6f6e1a-1111-4222-8333-444455556666';
    const card = toProductCard(record({ [claim]: facet({ kind: 'term', value: uuid }) }, { [shown]: uuid }));
    expect(card?.[field]).toBeUndefined();
  });

  // Only a TERM falls back to its uuid. A number or a date that the display
  // shows verbatim is the value itself, and is kept and dated by its claim.
  it.each([
    ['a number', facet({ kind: 'num', value: '7' }), '7'],
    ['a date', facet({ kind: 'date', value: '2026-03-01' }), '2026-03-01'],
  ])('keeps a display value supplied verbatim by %s claim', (_label, f, shown) => {
    expect(toProductCard(record({ scale: f }, { scale: shown }))?.scale).toMatchObject({
      value: shown,
      asOf: '2026-09-01T10:00:00.000000Z',
    });
  });

  it('keeps a display value that differs from a label-less term (a materialized column)', () => {
    const card = toProductCard(
      record(
        { manufacturer: facet({ kind: 'term', value: '0d6f6e1a-1111-4222-8333-444455556666' }) },
        { manufacturer: 'Good Smile Company' },
      ),
    );
    expect(card?.manufacturer).toMatchObject({ value: 'Good Smile Company', asOf: '' });
  });

  it('leaves a display field absent when the projection has no usable value', () => {
    const card = toProductCard(record({ name: facet({ value: 'n' }) }, { name: 42, manufacturer: '' }));
    expect(card?.title).toBeUndefined();
    expect(card?.manufacturer).toBeUndefined();
  });

  it('reads a missing display or attrs object as no display fields rather than failing the card', () => {
    const card = toProductCard({ productId: CANNED_HEAD_ID, display: 'x', attrs: null });
    expect(card?.headId).toBe(CANNED_HEAD_ID);
    expect(card?.title).toBeUndefined();
    expect(card?.character).toBeUndefined();
  });
});

describe('toProductCard — as_of', () => {
  it('dates a display value with its claim only when the claim supplied that value', () => {
    const card = toProductCard(
      record(
        { name: facet({ value: 'Same', asOf: '2026-09-01 10:00:00.25-05' }), scale: facet({ value: '1/8' }) },
        { name: 'Same', scale: '1/7' },
      ),
    );
    expect(card?.title).toMatchObject({ value: 'Same', asOf: '2026-09-01T15:00:00.250000Z' });
    expect(card?.scale).toMatchObject({ value: '1/7', asOf: '' });
  });

  it.each([
    ['unparseable', 'yesterday'],
    ['impossible', '2026-13-45 99:00:00+00'],
    ['absent', undefined],
  ])('is empty, never raw, when the claim time is %s', (_label, asOf) => {
    const card = toProductCard(record({ character: facet({ value: 'Miku', asOf }) }));
    expect(card?.character).toMatchObject({ value: 'Miku', asOf: '' });
  });
});

describe('toProductCard — category and kind', () => {
  // catalog.proto 0.5.0: `category` is the source's own name, `kind` what the spine's table made of it; unset kind means unknown, never UNSPECIFIED.
  const kindSet = (card: NonNullable<ReturnType<typeof toProductCard>>): boolean => isFieldSet(card, ProductCardSchema.field['kind']);

  it('carries the towel shape: the category Linens as the spine shows it, dated by its claim, and the goods kind', () => {
    const card = toProductCard(
      record({ category: facet({ value: 'Linens', asOf: '2026-09-02 11:00:00+00' }) }, { category: 'Linens', kind: 'goods' }),
    )!;
    expect(card.category).toMatchObject({ value: 'Linens', asOf: '2026-09-02T11:00:00.000000Z' });
    expect(card.kind).toBe(ProductKind.GOODS);
  });

  it('carries a category the display shows with no claim behind it, undated', () => {
    const card = toProductCard(record({}, { category: 'Prepainted', kind: 'figure' }))!;
    expect(card.category).toMatchObject({ value: 'Prepainted', asOf: '' });
    expect(card.kind).toBe(ProductKind.FIGURE);
  });

  it.each([
    ['figure', ProductKind.FIGURE],
    ['goods', ProductKind.GOODS],
    ['media', ProductKind.MEDIA],
  ] as const)('reads the spine kind %s as the contract kind', (spine, expected) => {
    expect(toProductCard(record({}, { kind: spine }))?.kind).toBe(expected);
  });

  it('leaves the category and the kind unset when the display record names neither', () => {
    const card = toProductCard(record({}, { name: 'No category' }))!;
    expect(card.category).toBeUndefined();
    expect(kindSet(card)).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['blank', ' '],
    ['another case (the spine sends lower case)', 'FIGURE'],
    ['padded', ' goods '],
    ['the contract spelling', 'PRODUCT_KIND_GOODS'],
    ['a name nobody has defined', 'toy'],
    ['unspecified', 'unspecified'],
    ['an object property name', 'constructor'],
    ['the prototype key', '__proto__'],
    ['an inherited method name', 'toString'],
    ['a number', 2],
    ['null', null],
    ['a boolean', true],
    ['an object', { kind: 'goods' }],
    ['a list', ['goods']],
  ])('leaves the kind unset for %s, never UNSPECIFIED on the wire', (_label, value) => {
    const card = toProductCard(record({}, { category: 'Mystery Box', kind: value }))!;
    expect(card.kind).toBeUndefined();
    expect(kindSet(card)).toBe(false);
    // the category is the source's own name and travels whether or not the kind is known
    expect(card.category?.value).toBe('Mystery Box');
  });

  it('shows a category whose kind the spine could not place', () => {
    const card = toProductCard(record({ category: facet({ value: 'Mystery Box' }) }, { category: 'Mystery Box' }))!;
    expect(card.category?.value).toBe('Mystery Box');
    expect(kindSet(card)).toBe(false);
  });

  it('never shows a bare term uuid as the category', () => {
    const uuid = '0d6f6e1a-1111-4222-8333-444455556666';
    const card = toProductCard(record({ category: facet({ kind: 'term', value: uuid }) }, { category: uuid }))!;
    expect(card.category).toBeUndefined();
  });

  it('reaches the wire as a stated kind and category, and an unknown kind stays off it', () => {
    const goods = fromBinary(ProductCardSchema, toBinary(ProductCardSchema, toProductCard(record({}, { category: 'Linens', kind: 'goods' }))!));
    expect([goods.kind, goods.category?.value]).toEqual([ProductKind.GOODS, 'Linens']);
    const odd = fromBinary(ProductCardSchema, toBinary(ProductCardSchema, toProductCard(record({}, { category: 'Mystery Box' }))!));
    expect(kindSet(odd)).toBe(false);
    expect(odd.category?.value).toBe('Mystery Box');
  });
});

describe('toProductCard — dimensions', () => {
  // catalog.proto: whole millimetres, rounded half up from the spine's value; unset means unknown, never 0.
  const MM_FIELDS = ['heightMm', 'widthMm', 'depthMm'] as const;
  type MmField = (typeof MM_FIELDS)[number];

  // Presence, not value: a 0 on the wire would read as a stated size of nothing.
  const isSet = (card: NonNullable<ReturnType<typeof toProductCard>>, field: MmField): boolean =>
    isFieldSet(card, ProductCardSchema.field[field]);

  it('carries the Elsa shape: a height and a depth, and no width', () => {
    const card = toProductCard(record({}, { heightMm: '60', depthMm: '190' }))!;
    expect(card.heightMm).toBe(60);
    expect(card.depthMm).toBe(190);
    expect(card.widthMm).toBeUndefined();
    expect(isSet(card, 'widthMm')).toBe(false);
  });

  it('carries all three, as the spine sends them: numeric strings', () => {
    const card = toProductCard(record({}, { heightMm: '270', widthMm: '335', depthMm: '335' }))!;
    expect([card.heightMm, card.widthMm, card.depthMm]).toEqual([270, 335, 335]);
  });

  it('carries all three when the spine sends numbers', () => {
    const card = toProductCard(record({}, { heightMm: 270, widthMm: 335, depthMm: 190 }))!;
    expect([card.heightMm, card.widthMm, card.depthMm]).toEqual([270, 335, 190]);
  });

  it.each(MM_FIELDS)('reads %s on its own, leaving the other two unset', (field) => {
    const card = toProductCard(record({}, { [field]: '150' }))!;
    for (const f of MM_FIELDS) {
      expect(card[f]).toBe(f === field ? 150 : undefined);
      expect(isSet(card, f)).toBe(f === field);
    }
  });

  it('leaves all three unset when the display record names none', () => {
    const card = toProductCard(record({}, { name: 'No size' }))!;
    for (const f of MM_FIELDS) expect(isSet(card, f)).toBe(false);
  });

  it.each([
    ['zero', '0'],
    ['zero as a number', 0],
    ['a negative', '-5'],
    ['a negative number', -5],
    ['a decimal that rounds to zero', '0.4'],
    ['empty', ''],
    ['blank', ' '],
    ['not numeric', 'abc'],
    ['a number with a unit', '60mm'],
    ['an exponent', '1e3'],
    ['hexadecimal', '0x10'],
    ['padded', ' 60 '],
    ['a leading plus', '+60'],
    ['a leading zero', '060'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['null', null],
    ['a boolean', true],
    ['an object', { mm: 60 }],
    ['a list', ['60']],
    ['past uint32 as a string', '4294967296'],
    ['past uint32 as a number', 4_294_967_296],
    ['rounding up past uint32', '4294967295.5'],
  ])('leaves a dimension unset for %s, never 0', (_label, value) => {
    const card = toProductCard(record({}, { heightMm: value, widthMm: value, depthMm: value }))!;
    for (const f of MM_FIELDS) {
      expect(card[f]).toBeUndefined();
      expect(isSet(card, f)).toBe(false);
    }
  });

  it.each([
    ['190.5', 191],
    ['190.4', 190],
    ['190.49', 190],
    ['0.5', 1],
    ['59.999', 60],
    ['60.0', 60],
    [190.5, 191],
    [190.4, 190],
    ['1', 1],
    ['4294967294.5', 4_294_967_295],
    ['4294967295', 4_294_967_295],
  ])('rounds %j half up to %i', (value, expected) => {
    const card = toProductCard(record({}, { heightMm: value, widthMm: value, depthMm: value }))!;
    expect([card.heightMm, card.widthMm, card.depthMm]).toEqual([expected, expected, expected]);
  });

  it('reaches the wire as a stated size, and an unset one stays off it', () => {
    const card = toProductCard(record({}, { heightMm: '60', depthMm: '190' }))!;
    const back = fromBinary(ProductCardSchema, toBinary(ProductCardSchema, card));
    expect([back.heightMm, back.depthMm]).toEqual([60, 190]);
    expect(isSet(back, 'widthMm')).toBe(false);
  });
});

describe('toProductCard — content_level', () => {
  // Written out, not read from CONTENT_LEVELS: iterating the implementation's
  // own list would delete a level's test case along with the level.
  const CONTRACT_LEVELS = ['general', 'intermediate', 'explicit', 'controversial', 'nsfw', 'nsfw+', 'unknown'];

  it('knows exactly the seven levels catalog.proto names', () => {
    expect([...CONTENT_LEVELS]).toEqual(CONTRACT_LEVELS);
  });

  it.each(CONTRACT_LEVELS.map((l) => [l]))('passes the contract value %s through', (level) => {
    expect(toProductCard(record({ contentLevel: facet({ value: level }) }))?.contentLevel?.value).toBe(level);
  });

  it.each([['R18'], ['General'], ['sfw'], [' general'], ['general '], ['nsfw\n']])(
    'reads an unrecognised level %s as unknown, the most restrictive, keeping its time',
    (level) => {
      const card = toProductCard(record({ contentLevel: facet({ value: level }) }));
      expect(card?.contentLevel).toMatchObject({ value: 'unknown', asOf: '2026-09-01T10:00:00.000000Z' });
    },
  );

  it('is absent when the source has no level concept', () => {
    expect(toProductCard(record({}))?.contentLevel).toBeUndefined();
  });

  // FAIL CLOSED. A level the source HAS but this build cannot read is still a
  // level: absent would tell the client "no level concept", which it treats
  // permissively.
  it.each([
    ['a term with no label', facet({ kind: 'term', value: '0d6f6e1a-1111-4222-8333-444455556666' })],
    ['a json value', facet({ kind: 'json', value: null, json: { level: 'nsfw' } })],
    ['an empty value', facet({ value: '' })],
    ['a kind nobody has defined', facet({ kind: 'blob', value: 'nsfw' })],
    ['a non-string value', facet({ value: 18 })],
  ])('reads a level claim it cannot read (%s) as unknown, keeping its time', (_label, f) => {
    expect(toProductCard(record({ contentLevel: f }))?.contentLevel).toMatchObject({
      value: 'unknown',
      asOf: '2026-09-01T10:00:00.000000Z',
    });
  });

  it.each([
    ['not an object', 'nsfw'],
    ['null', null],
  ])('reads a level claim that is %s as unknown, with no time to give', (_label, f) => {
    expect(toProductCard(record({ contentLevel: f }))?.contentLevel).toMatchObject({ value: 'unknown', asOf: '' });
  });

  // When the claims cannot be read at all, nothing says the record has no
  // level claim, so absent (the permissive reading) is not available.
  it.each([
    ['missing', undefined],
    ['null', null],
    ['a list', [{ key: 'contentLevel', kind: 'text', value: 'nsfw' }]],
    ['a string', 'contentLevel=nsfw'],
  ])('reads the level as unknown when attrs is %s', (_label, attrs) => {
    const raw = { productId: CANNED_HEAD_ID, display: { name: 'X' }, ...(attrs === undefined ? {} : { attrs }) };
    const card = toProductCard(raw);
    expect(card?.title?.value).toBe('X');
    expect(card?.contentLevel).toMatchObject({ value: 'unknown', asOf: '' });
  });
});

// gkloot and solaris record their adult flag as attr_key `r18` (the lifter
// turns the boolean into the text 'true' or 'false'), never as contentLevel.
describe('toProductCard — content_level from the r18 adult flag', () => {
  const R18_AS_OF = '2026-09-02 11:00:00+00';
  const R18_AS_OF_UTC = '2026-09-02T11:00:00.000000Z';
  const r18 = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    facet({ value: 'true', asOf: R18_AS_OF, ...over });

  it('reads an R18 product with no level claim as unknown, dated by the r18 claim', () => {
    expect(toProductCard(record({ r18: r18() }))?.contentLevel).toMatchObject({
      value: 'unknown',
      asOf: R18_AS_OF_UTC,
    });
  });

  it('leaves the level absent when the r18 claim reads false and there is no level claim', () => {
    // r18=false -> absent is the pre-existing reading, held until Ross rules
    // whether it should mean general.
    expect(toProductCard(record({ r18: r18({ value: 'false' }) }))?.contentLevel).toBeUndefined();
  });

  // FAIL CLOSED on the flag too: only a literal 'false' clears it.
  it.each([
    ['upper case', r18({ value: 'TRUE' })],
    ['padded false', r18({ value: ' false' })],
    ['capitalised false', r18({ value: 'False' })],
    ['a number', r18({ kind: 'num', value: '0' })],
    ['an empty value', r18({ value: '' })],
    ['a json value', r18({ kind: 'json', value: null, json: false })],
    ['a term with no label', r18({ kind: 'term', value: '0d6f6e1a-1111-4222-8333-444455556666' })],
    ['a kind nobody has defined', r18({ kind: 'blob', value: 'false' })],
  ])('reads an r18 claim it cannot read as false (%s) as unknown', (_label, f) => {
    expect(toProductCard(record({ r18: f }))?.contentLevel).toMatchObject({ value: 'unknown', asOf: R18_AS_OF_UTC });
  });

  it.each([
    ['not an object', 'true'],
    ['null', null],
  ])('reads an r18 claim that is %s as unknown, with no time to give', (_label, f) => {
    expect(toProductCard(record({ r18: f }))?.contentLevel).toMatchObject({ value: 'unknown', asOf: '' });
  });

  // A level that says less than adult, contradicted by an adult flag: the
  // stricter statement wins, as the contract's most restrictive value.
  it.each([['general'], ['intermediate']])('overrides a %s level claim with unknown when r18 is true', (level) => {
    expect(toProductCard(record({ contentLevel: facet({ value: level }), r18: r18() }))?.contentLevel).toMatchObject({
      value: 'unknown',
      asOf: R18_AS_OF_UTC,
    });
  });

  // A level that already says adult (or unknown) agrees with the flag and keeps its own time.
  it.each([['explicit'], ['controversial'], ['nsfw'], ['nsfw+'], ['unknown']])(
    'keeps a %s level claim when r18 is true',
    (level) => {
      expect(toProductCard(record({ contentLevel: facet({ value: level }), r18: r18() }))?.contentLevel).toMatchObject({
        value: level,
        asOf: '2026-09-01T10:00:00.000000Z',
      });
    },
  );

  it('keeps a general level claim when r18 reads false', () => {
    expect(
      toProductCard(record({ contentLevel: facet({ value: 'general' }), r18: r18({ value: 'false' }) }))?.contentLevel,
    ).toMatchObject({ value: 'general', asOf: '2026-09-01T10:00:00.000000Z' });
  });
});

describe('toProductCard — identifiers and refs', () => {
  it('keeps only well-formed GTIN-14s, once each, in order', () => {
    const card = toProductCard({
      ...record({}),
      identifiers: [
        { idType: 'jan', gtin14: '04573102591234' },
        { idType: 'source_native', value: '1144', gtin14: null },
        { idType: 'jan', gtin14: '4573102591234' },
        { idType: 'jan', gtin14: '045731025912345' },
        { idType: 'jan', gtin14: 'x04573102591234' },
        { idType: 'jan', gtin14: '04573102591234x' },
        'junk',
        { idType: 'upc', gtin14: '00012345678905' },
        { idType: 'jan', gtin14: '04573102591234' },
      ],
    });
    expect(card?.gtin14s).toEqual(['04573102591234', '00012345678905']);
  });

  it('tolerates identifiers and requestedAs that are not lists', () => {
    const card = toProductCard({ ...record({}), identifiers: {}, requestedAs: 'x' });
    expect(card?.gtin14s).toEqual([]);
    expect(card?.requestedAs).toEqual([]);
  });

  it('maps requestedAs back to coordinator spellings and skips what it cannot read', () => {
    const card = toProductCard({
      ...record({}),
      requestedAs: [
        { productId: 'p-1' },
        { gtin14: '04573102591234' },
        { sourceItem: { site: 'mfc', nativeId: '1144' } },
        { sourceItem: { site: 'mfc' } },
        { sourceItem: 'mfc:1144' },
        { productId: '' },
        { somethingElse: 'x' },
        null,
      ],
    });
    expect(card?.requestedAs.map((r) => r.ref)).toEqual([
      { case: 'headId', value: 'p-1' },
      { case: 'gtin14', value: '04573102591234' },
      { case: 'sourceItem', value: expect.objectContaining({ site: 'mfc', nativeId: '1144' }) },
    ]);
  });

  it.each([
    ['no productId', { display: {} }],
    ['an empty productId', { productId: '' }],
    ['a non-string productId', { productId: 7 }],
    ['not an object', 'product'],
  ])('refuses a record with %s', (_label, value) => {
    expect(toProductCard(value)).toBeNull();
  });
});

describe('readProductsPayload', () => {
  it('reads products and unresolved, and treats an absent unresolved as none', () => {
    const read = readProductsPayload(JSON.stringify({ products: [record({})] }));
    expect(read?.products).toHaveLength(1);
    expect(read?.unresolved).toEqual([]);
  });

  it('refuses a payload with a product it cannot identify', () => {
    expect(readProductsPayload(JSON.stringify({ products: [record({}), { productId: null }] }))).toBeNull();
  });
});

// GetProducts and SearchProducts both build their cards with toProductCard; each path is pinned here
// so one cannot be rewired off it without a red test. test/connect/catalog.test.ts takes both over the wire.
describe('the product paths carry the dimensions', () => {
  const sized = record({}, { heightMm: '60', depthMm: '190' });

  it('readProductsPayload (GetProducts)', () => {
    const card = readProductsPayload(JSON.stringify({ products: [sized] }))?.products[0];
    expect([card?.heightMm, card?.widthMm, card?.depthMm]).toEqual([60, undefined, 190]);
  });

  it('readSearchPayload (SearchProducts)', () => {
    const card = readSearchPayload(JSON.stringify({ products: [sized] }))?.[0];
    expect([card?.heightMm, card?.widthMm, card?.depthMm]).toEqual([60, undefined, 190]);
  });
});

// The rows a client may fetch, grouped by product as GetProductImages sends them when nothing is
// withheld: a row that is not a derivative under the base is dropped, a product left empty is absent.
const readImagesPayload = (json: string, base: string) => {
  const rows = readImageRows(json, base);
  if (rows === null) return null;
  const out: { headId: string; images: NonNullable<(typeof rows)[number]['image']>[] }[] = [];
  for (const r of rows) {
    if (r.image === null) continue;
    const last = out[out.length - 1];
    if (last?.headId === r.headId) last.images.push(r.image);
    else out.push({ headId: r.headId, images: [r.image] });
  }
  return out;
};

describe('readImageRows', () => {
  const image = (over: Record<string, unknown>): Record<string, unknown> => ({
    role: 'gallery',
    primary: false,
    derivativeSha256: SHA,
    url: `${MEDIA}/${SHA}`,
    ...over,
  });
  const read = (images: unknown, productId: unknown = CANNED_HEAD_ID) =>
    readImagesPayload(JSON.stringify({ products: [{ productId, images }], coverage: {} }), MEDIA);

  it('keeps a derivative served exactly at <base>/<derivative id>', () => {
    expect(read([image({})])?.[0]?.images.map((i) => i.url)).toEqual([`${MEDIA}/${SHA}`]);
  });

  it.each([
    ['an original under another host', image({ url: 'https://images.store.example/originals/1.jpg' })],
    ['the right host but a different path', image({ url: `https://images.figurecollecting.test/originals/${SHA}` })],
    ['a url that only STARTS with the base', image({ url: `${MEDIA}/${SHA}?raw=1` })],
    ['a traversal under the base', image({ url: `${MEDIA}/../originals/${SHA}` })],
    ['no url at all', image({ url: undefined })],
    ['a derivative id that is not a sha-256', image({ derivativeSha256: 'abc', url: `${MEDIA}/abc` })],
    ['an upper-case derivative id', image({ derivativeSha256: SHA.toUpperCase(), url: `${MEDIA}/${SHA.toUpperCase()}` })],
    // The id check is the ONLY guard on the id half of `<base>/<id>`: in each of
    // these the url and the id agree, so the exact-url test admits them all.
    ['an id with a traversal prefix', image({ derivativeSha256: `../originals/${SHA}`, url: `${MEDIA}/../originals/${SHA}` })],
    ['an id with a query suffix', image({ derivativeSha256: `${SHA}?raw=1`, url: `${MEDIA}/${SHA}?raw=1` })],
    ['an id with a path suffix', image({ derivativeSha256: `${SHA}/../../originals/x.jpg`, url: `${MEDIA}/${SHA}/../../originals/x.jpg` })],
    ['an id of 65 hex digits', image({ derivativeSha256: `${SHA}c`, url: `${MEDIA}/${SHA}c` })],
    ['a row that is not an object', 'https://images.figurecollecting.test/d/x'],
  ])('drops %s, and the product with it when nothing is left', (_label, row) => {
    expect(read([row])).toEqual([]);
  });

  it.each([
    ['1200', 1200],
    ['0', 0],
    [null, 0],
    ['12.5', 0],
    ['-3', 0],
    ['4294967295', 4294967295],
    ['4294967296', 0],
    [800, 0],
  ])('reads a pixel size %s as %s', (raw, expected) => {
    expect(read([image({ width: raw, height: raw })])?.[0]?.images[0]).toMatchObject({
      width: expected,
      height: expected,
    });
  });

  it('defaults role and content type to empty, and primary to false unless it is literally true', () => {
    const [first, second] = read([
      image({ role: 7, contentType: null, primary: 'true' }),
      image({ role: 'primary', contentType: 'image/webp', primary: true }),
    ])![0]!.images;
    expect(first).toMatchObject({ role: '', contentType: '', primary: false });
    expect(second).toMatchObject({ role: 'primary', contentType: 'image/webp', primary: true });
  });

  it.each([
    ['not JSON', '{'],
    ['products not a list', '{"products":{}}'],
    ['a product that is not an object', '{"products":["p"]}'],
    ['a product with no productId', `{"products":[{"images":[]}]}`],
    ['a product whose images are not a list', `{"products":[{"productId":"${CANNED_HEAD_ID}","images":{}}]}`],
  ])('refuses a payload that is %s', (_label, body) => {
    expect(readImagesPayload(body, MEDIA)).toBeNull();
  });
});

// The mask, its grounding and the appearance the spine sends with each row (fc-aggregation 0032, raw
// tokens): read into facts the display decision then applies. A token that is not what the spine writes
// is read as "not measured", so a field is left unset rather than filled with a guess.
describe('readImageRows — the mask, the grounding and the appearance', () => {
  const MASK = 'd'.repeat(64);
  const grounding = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    bottomMarginFrac: '0.0500',
    contactBand: { centerXFrac: '0.5383', widthFrac: '0.4267' },
    topMarginFrac: '0.0618',
    opaqueBox: { top: '0.0618', bottom: '0.95', left: '0.05', right: '0.95' },
    ...over,
  });
  const mask = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    maskSha256: MASK,
    contentType: 'image/png',
    pipelineVersion: 'mask-v2',
    generatedAt: '2026-10-11 00:00:00+00',
    url: `${MEDIA}/${MASK}`,
    grounding: grounding(),
    thumbhash: Buffer.from([1, 2, 3, 4, 5, 6]).toString('base64'),
    dominantColor: '#3a2b4c',
    ...over,
  });
  const one = (over: Record<string, unknown>) => {
    const rows = readImageRows(
      JSON.stringify({ products: [{ productId: CANNED_HEAD_ID, images: [{ role: 'gallery', primary: true, derivativeSha256: SHA, url: `${MEDIA}/${SHA}`, ...over }] }] }),
      MEDIA,
    );
    return rows![0]!;
  };

  it('reads the mask served at exactly <base>/<mask id>, its grounding as numbers and its appearance', () => {
    const r = one({ mask: mask(), thumbhash: Buffer.from([9, 8, 7, 6, 5]).toString('base64'), dominantColor: '#fafaf8', grounding: grounding({ bottomMarginFrac: '0' }) });
    expect(r.mask?.mask).toMatchObject({ maskId: MASK, contentType: 'image/png', url: `${MEDIA}/${MASK}` });
    expect(r.mask?.grounding).toEqual({ bottomMarginFrac: 0.05, contactBand: { centerXFrac: 0.5383, widthFrac: 0.4267 } });
    expect(r.mask?.appearance).toEqual({ thumbhash: Uint8Array.from([1, 2, 3, 4, 5, 6]), dominantColor: '#3a2b4c' });
    expect(r.own).toEqual({ grounding: { bottomMarginFrac: 0, contactBand: { centerXFrac: 0.5383, widthFrac: 0.4267 } }, appearance: { thumbhash: Uint8Array.from([9, 8, 7, 6, 5]), dominantColor: '#fafaf8' } });
  });

  // MASK-G: an image's sources decide a store's revocation. A list the spine could not have meant (it always
  // names the image's own capture) is read as unknown, so a revocation in force applies (fail closed).
  it.each([
    ['an empty list', [], null],
    ['no list', undefined, null],
    ['a list holding a non-string', ['amiami', 7], null],
    ['a string', 'amiami', null],
    ['one site key', ['amiami'], ['amiami']],
    ['two site keys', ['amiami', 'hlj'], ['amiami', 'hlj']],
  ])('reads sources sent as %s', (_label, sources, want) => {
    expect(one(sources === undefined ? {} : { sources }).sources).toEqual(want);
  });

  it('reads no mask, no own grounding and an unknown appearance from a row that has none', () => {
    const r = one({});
    expect(r.mask).toBeNull();
    expect(r.own).toEqual({ grounding: null, appearance: { thumbhash: new Uint8Array(0), dominantColor: '' } });
  });

  it.each([
    ['under another host', { url: `https://images.store.example/d/${MASK}` }],
    ['with a query after <base>/<id>', { url: `${MEDIA}/${MASK}?raw=1` }],
    ['with no url', { url: undefined }],
    ['whose id is not a sha-256', { maskSha256: 'abc', url: `${MEDIA}/abc` }],
    ['whose id is upper case', { maskSha256: MASK.toUpperCase(), url: `${MEDIA}/${MASK.toUpperCase()}` }],
    ['whose id is not a string', { maskSha256: 7 }],
    ['whose id is a list holding a sha-256', { maskSha256: [MASK] }],
  ])('reads no mask from one %s', (_label, over) => {
    expect(one({ mask: mask(over) }).mask).toBeNull();
  });

  it('reads no mask from a mask that is not an object', () => {
    expect(one({ mask: 'mask' }).mask).toBeNull();
    expect(one({ mask: null }).mask).toBeNull();
  });

  it('reads an unknown content type as empty, and a mask with no readable grounding as ungrounded', () => {
    const r = one({ mask: mask({ contentType: 7, grounding: undefined }) });
    expect(r.mask?.mask.contentType).toBe('');
    expect(r.mask?.grounding).toBeNull();
  });

  it.each([
    ['a margin over 1', grounding({ bottomMarginFrac: '1.5' })],
    ['a negative margin', grounding({ bottomMarginFrac: '-0.1' })],
    ['a margin that is not a decimal', grounding({ bottomMarginFrac: 'abc' })],
    ['a margin written in exponent form', grounding({ bottomMarginFrac: '5e-2' })],
    ['a margin sent as a JSON number', grounding({ bottomMarginFrac: 0.05 })],
    ['a margin with a leading zero run', grounding({ bottomMarginFrac: '00.5' })],
    ['a margin with a point and no digit after it', grounding({ bottomMarginFrac: '1.' })],
    ['a zero with a point and no digit after it', grounding({ bottomMarginFrac: '0.' })],
    ['a margin with a point and no digit before it', grounding({ bottomMarginFrac: '.5' })],
    ['an empty margin', grounding({ bottomMarginFrac: '' })],
    ['no margin', grounding({ bottomMarginFrac: undefined })],
    ['no contact band', grounding({ contactBand: undefined })],
    ['a contact band that is not an object', grounding({ contactBand: '0.5' })],
    ['a band centre over 1', grounding({ contactBand: { centerXFrac: '1.01', widthFrac: '0.2' } })],
    ['a band width that is not a decimal', grounding({ contactBand: { centerXFrac: '0.5', widthFrac: 'wide' } })],
    ['no band width', grounding({ contactBand: { centerXFrac: '0.5' } })],
    ['a grounding that is not an object', '0.05'],
  ])('reads %s as no grounding, on the mask and on the derivative', (_label, g) => {
    const r = one({ mask: mask({ grounding: g }), grounding: g });
    expect(r.mask?.grounding).toBeNull();
    expect(r.own.grounding).toBeNull();
  });

  it('reads the bounds 0 and 1 as measurements', () => {
    const g = grounding({ bottomMarginFrac: '1', contactBand: { centerXFrac: '0', widthFrac: '1.0' } });
    expect(one({ grounding: g }).own.grounding).toEqual({ bottomMarginFrac: 1, contactBand: { centerXFrac: 0, widthFrac: 1 } });
  });

  it.each([
    ['not base64', '!!!!'],
    ['base64 of the wrong length', 'AQIDBAU'],
    ['base64 with a character past the padding', 'AQIDBAU=A'],
    ['shorter than a thumbhash header', Buffer.from([1, 2, 3, 4]).toString('base64')],
    ['longer than 64 bytes', Buffer.alloc(65, 1).toString('base64')],
    ['not a string', 12],
    // Standard base64 only, as the spine encodes it (encode(..., 'base64')): Buffer would also decode the
    // url-safe alphabet, so the grammar is what refuses it. '+/+/AQID' (read below) with one character swapped:
    ['url-safe base64 with a hyphen', '-/+/AQID'],
    ['url-safe base64 with an underscore', '+_+/AQID'],
  ])('reads a thumbhash that is %s as unknown', (_label, th) => {
    expect(one({ thumbhash: th, mask: mask({ thumbhash: th }) })).toMatchObject({
      own: { appearance: { thumbhash: new Uint8Array(0) } },
      mask: { appearance: { thumbhash: new Uint8Array(0) } },
    });
  });

  it('reads a thumbhash whose standard base64 uses + and /', () => {
    expect(one({ thumbhash: '+/+/AQID' }).own.appearance.thumbhash).toEqual(Uint8Array.from([0xfb, 0xff, 0xbf, 1, 2, 3]));
  });

  it('reads thumbhashes of 5 and of 64 bytes', () => {
    expect(one({ thumbhash: Buffer.alloc(5, 7).toString('base64') }).own.appearance.thumbhash).toEqual(new Uint8Array(5).fill(7));
    expect(one({ thumbhash: Buffer.alloc(64, 7).toString('base64') }).own.appearance.thumbhash).toEqual(new Uint8Array(64).fill(7));
  });

  it.each([['#3A2B4C'], ['red'], ['#3a2b4c00'], [' #3a2b4c'], ['#3a2b4'], [null]])('reads the colour %s as unknown', (dc) => {
    expect(one({ dominantColor: dc, mask: mask({ dominantColor: dc }) })).toMatchObject({
      own: { appearance: { dominantColor: '' } },
      mask: { appearance: { dominantColor: '' } },
    });
  });
});

describe('resolveMediaBaseUrl', () => {
  it.each([
    ['unset', {}],
    ['empty', { MEDIA_PUBLIC_BASE_URL: '' }],
    ['blank', { MEDIA_PUBLIC_BASE_URL: '   ' }],
  ])('is null (images off) when %s', (_label, env) => {
    expect(resolveMediaBaseUrl(env)).toBeNull();
  });

  it.each([
    ['https://images.figurecollecting.com/d', 'https://images.figurecollecting.com/d'],
    ['https://images.figurecollecting.com/d/', 'https://images.figurecollecting.com/d'],
    ['https://images.figurecollecting.com//', 'https://images.figurecollecting.com'],
    ['https://images.figurecollecting.com', 'https://images.figurecollecting.com'],
  ])('normalises %s the way the spine does, by trimming trailing slashes and nothing else', (raw, expected) => {
    expect(resolveMediaBaseUrl({ MEDIA_PUBLIC_BASE_URL: raw })).toBe(expected);
  });

  it.each([
    ['plain http', 'http://images.figurecollecting.com/d'],
    ['not a URL', 'images.figurecollecting.com/d'],
    ['a query string', 'https://images.figurecollecting.com/d?sig=1'],
    ['a fragment', 'https://images.figurecollecting.com/d#x'],
    ['credentials', 'https://user:pass@images.figurecollecting.com/d'],
    ['a user name alone', 'https://user@images.figurecollecting.com/d'],
    ['a password alone', 'https://:pass@images.figurecollecting.com/d'],
    // URL.search and URL.hash are '' for an EMPTY query or fragment.
    ['an empty query', 'https://images.figurecollecting.com/d?'],
    ['an empty fragment', 'https://images.figurecollecting.com/d#'],
    ['an empty query and fragment after a slash', 'https://images.figurecollecting.com/d/?#'],
    // A dot segment resolves away: the phone would fetch from somewhere else.
    ['a dot-dot segment', 'https://images.figurecollecting.com/d/..'],
    ['an encoded dot-dot segment', 'https://images.figurecollecting.com/d/%2e%2e'],
    ['a dot segment mid-path', 'https://images.figurecollecting.com/./d'],
    // The spine trims trailing slashes only; with whitespace around it the two
    // sides would build different URLs and every image would be dropped.
    ['surrounding whitespace', ' https://images.figurecollecting.com/d '],
    ['a trailing newline', 'https://images.figurecollecting.com/d/\n'],
    ['a spelling the parser rewrites (an upper-case host)', 'https://IMAGES.figurecollecting.com/d'],
    // Canonical by the URL standard, but a CDN that decodes them could resolve
    // the path somewhere else.
    ['an encoded slash', 'https://images.figurecollecting.com/d%2F..'],
    ['an encoded slash in lower case', 'https://images.figurecollecting.com/d%2f'],
    ['an encoded backslash', 'https://images.figurecollecting.com/d%5C'],
    ['an encoded backslash in lower case', 'https://images.figurecollecting.com/d%5c'],
  ])('refuses %s at boot, rather than shipping it to every phone', (_label, raw) => {
    expect(() => resolveMediaBaseUrl({ MEDIA_PUBLIC_BASE_URL: raw })).toThrow(/MEDIA_PUBLIC_BASE_URL/);
  });

  it.each([
    ['an upper-case host', 'https://IMAGES.figurecollecting.com/d'],
    ['the default port', 'https://images.figurecollecting.com:443/d'],
    ['a backslash', 'https://images.figurecollecting.com/d\\x'],
    ['a dot segment', 'https://images.figurecollecting.com/d/..'],
  ])('names canonical URL form, not only whitespace and dot segments, when refusing %s', (_label, raw) => {
    expect(() => resolveMediaBaseUrl({ MEDIA_PUBLIC_BASE_URL: raw })).toThrow(/canonical URL form/);
  });

  // A boot error lands in the pod log: it must never carry the value it refuses.
  it.each([
    ['credentials', 'https://svc:s3cr3t@images.figurecollecting.com/d'],
    ['an unparseable value', 's3cr3t images.figurecollecting.com/d'],
    ['a non-canonical value', 'https://images.figurecollecting.com/s3cr3t/../d'],
    ['an encoded slash', 'https://images.figurecollecting.com/s3cr3t%2Fd'],
  ])('never echoes the refused value for %s', (_label, raw) => {
    let message = '';
    try {
      resolveMediaBaseUrl({ MEDIA_PUBLIC_BASE_URL: raw });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^MEDIA_PUBLIC_BASE_URL /);
    expect(message).not.toContain('s3cr3t');
  });
});
