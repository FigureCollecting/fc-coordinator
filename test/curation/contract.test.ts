// What src/curation/service.ts takes for granted about its two contracts.
import { HeightOriginSchema as AppOrigin, HeightRecordSchema as AppRecord } from '@figurecollecting/fc-api-contract';
import { HeightOriginSchema as SpineOrigin, HeightRecordSchema as SpineRecord } from '@figurecollecting/ingest-contract/curation';
import { describe, expect, it } from 'vitest';
import { CARD_TIMEOUT_MS } from '../../src/curation/service.js';
import { CATALOG_ADMIN_BUDGET_MS } from '../../src/entitlements/catalogAdmin.js';
import { CHANGE_TIMEOUT_MS, createSpineCurationClientFromEnv } from '../../src/spine/spineCurationClient.js';

describe('the two contracts of a correction', () => {
  it('number the origins of a height alike', () => {
    const numbers = (e: typeof AppOrigin): [string, number][] => e.values.map((v) => [v.name, v.number]);
    expect(numbers(AppOrigin)).toEqual(numbers(SpineOrigin as unknown as typeof AppOrigin));
  });

  it('have the same fields in a record, so a new one fails here until someone decides', () => {
    const fields = ['head_id', 'height_mm', 'origin', 'state', 'undo_change_id', 'change_id'];
    expect(AppRecord.fields.map((f) => f.name)).toEqual(fields);
    expect(SpineRecord.fields.map((f) => f.name)).toEqual(fields);
  });
});

describe('the times', () => {
  it('the right, a change and its card together stay under 20 s: the app waits 25', () => {
    expect(CATALOG_ADMIN_BUDGET_MS + CHANGE_TIMEOUT_MS + CARD_TIMEOUT_MS).toBeLessThan(20_000);
  });
});

describe('SPINE_CURATION_URL', () => {
  it.each([[undefined], [''], ['  ']])('%j: no client', (url) => {
    expect(createSpineCurationClientFromEnv({ SPINE_CURATION_URL: url })).toBeNull();
  });
});
