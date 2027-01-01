// What a failed Check writes to the console. The stock right quotes the far side, so that an operator
// reads the cause there. The right to correct the catalogue does not, for either of its two questions:
// that text can name the person, and no line of a correction may. What the two questions decide is
// test/curation/curation-service.test.ts.
import { Code } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { grantsForSubject, mayCorrectCatalog, resetEntitlementGrantsForTest } from '../../src/entitlements/index.js';
import { startFakeOpenFga, type FakeOpenFga } from '../helpers/fakeOpenFga.js';

const SUB = '7f3a1c62-9d44-4e51-8b0a-2c6d5e1f9a33';
let fga: FakeOpenFga;
let failing: string;
let env: NodeJS.ProcessEnv;
let written: string[];

beforeEach(async () => {
  fga = await startFakeOpenFga(({ relation, user }) => (relation === failing ? { code: Code.Internal, message: `no tuple for ${user}` } : true));
  env = { OPENFGA_GRPC_URL: fga.baseUrl, OPENFGA_STORE_ID: 'store', OPENFGA_MODEL_ID: 'model' };
  written = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' ')));
});
afterEach(async () => {
  resetEntitlementGrantsForTest();
  await fga.close();
  vi.restoreAllMocks();
});

describe('the console line of a failed Check', () => {
  it.each(['member', 'admin'])('the question %s: the code, and the far side’s text withheld', async (relation) => {
    failing = relation;
    expect(await mayCorrectCatalog(SUB, env)).toBe('unknown');
    expect(written).toEqual(['[ENTITLEMENT] OpenFGA Check failed — denying: grpc=internal (text withheld)']);
  });

  it('the stock right: the code and the text, as before', async () => {
    failing = 'inventory_levels';
    vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(await grantsForSubject(SUB, Date.now(), env)).toEqual([]);
    expect(written).toEqual([`[ENTITLEMENT] OpenFGA Check failed — denying: grpc=internal no tuple for user:${SUB}`]);
  });
});
