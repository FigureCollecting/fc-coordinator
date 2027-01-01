// ProductCard.height_corrected: sent only as true, and only for a true `true` beside a height
// (catalog.proto, field 18). GetProducts and the card after a change read through
// readProductsPayload, SearchProducts through readSearchPayload; the rest of the path is
// test/connect/catalog.test.ts and test/curation/curation-service.test.ts.
import { isFieldSet } from '@bufbuild/protobuf';
import { ProductCardSchema, type ProductCard } from '@figurecollecting/fc-api-contract';
import { describe, expect, it } from 'vitest';
import { readProductsPayload, readSearchPayload } from '../../src/connect/catalog.js';
import { CANNED_HEAD_ID } from '../helpers/fakeSpineRead.js';

const payload = (display: Record<string, unknown>): string => JSON.stringify({ products: [{ productId: CANNED_HEAD_ID, display }], unresolved: [] });
const PATHS: ReadonlyArray<readonly [string, (json: string) => ProductCard]> = [
  ['GetProducts', (json) => readProductsPayload(json)!.products[0]!],
  ['SearchProducts', (json) => readSearchPayload(json)![0]!],
];

describe.each(PATHS)('height_corrected on %s', (_rpc, cardOf) => {
  it('a corrected height: true', () => {
    const card = cardOf(payload({ heightMm: '245', heightCorrected: true }));
    expect([card.heightMm, card.heightCorrected]).toEqual([245, true]);
  });

  it.each([[false], ['true'], [1], [null], [[true]], [{ value: true }]])('%j: not set, never false', (value) => {
    const card = cardOf(payload({ heightMm: '245', heightCorrected: value }));
    expect(card.heightMm).toBe(245);
    expect(isFieldSet(card, ProductCardSchema.field.heightCorrected)).toBe(false);
  });

  it('absent: not set', () => {
    expect(isFieldSet(cardOf(payload({ heightMm: '245' })), ProductCardSchema.field.heightCorrected)).toBe(false);
  });

  it.each([[undefined], ['0'], ['tall']])('true beside the height %j, which is none: not set', (heightMm) => {
    expect(isFieldSet(cardOf(payload({ heightMm, heightCorrected: true })), ProductCardSchema.field.heightCorrected)).toBe(false);
  });
});
