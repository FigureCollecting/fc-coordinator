// (1) Convergence. Two devices of one user, each on its own replica, edit offline (some edits
// invalid or minted with no basis, so REJECTED), push and pull in random interleavings, lose
// responses, restart with a transaction half fetched, and push concurrently. Each device follows
// the contract's 0.3.0 client rules (rule 7: a transaction is applied only once its commit_cursor
// arrives, every edit carries its basis), so the property is: both end on the same facet map,
// equal to a replay from an empty cursor and to the server's facet_state.
// The edits span every 0.3.0 user-owned family (sync.proto rule 6), plus keys a client must never
// push (a retired holding/* key, every server-owned family), which are always REJECTED.
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import {
  COLLECTION_KINDS,
  DISPOSAL_REASONS,
  Hlc,
  IMPORT_ITEMS,
  PushOutcome,
  SERVER_FACET_FAMILIES,
  SyncOp,
  USER_FACET_FAMILIES,
  accountPrefKey,
  answerKey,
  collNameKey,
  collectionRef,
  compareVersion,
  importItemKey,
  importMarkerKey,
  importPrefKey,
  occFacetKey,
  occOriginKey,
  occTagKey,
  parseServerFacetKey,
  parseUserFacetKey,
  photoPickKey,
  tagNameKey,
  ufFacetKey,
  ufKindTagKey,
  ufTagKey,
  type HlcClock,
  type PushResult,
  type SyncEvent,
} from '@figurecollecting/fc-api-contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DISPLAY, ok, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';

/**
 * Each run draws its own seed, and every failure names it: fast-check prints the seed and path when
 * the property fails, and each witness after it carries the seed in its message. CONVERGENCE_SEED=<seed>
 * replays a run's commands; which device wins a race or a tie (a pushBoth, the random device ids)
 * can still differ from one replay to the next.
 */
const SEED = process.env.CONVERGENCE_SEED === undefined ? Math.floor(Math.random() * 2 ** 31) : Number(process.env.CONVERGENCE_SEED);
if (!Number.isSafeInteger(SEED)) throw new Error(`CONVERGENCE_SEED must be an integer, not ${process.env.CONVERGENCE_SEED}`);
const SEEDED = `CONVERGENCE_SEED=${SEED}`;

let db: SyncDatabase;
let h: SyncApp;
let h2: SyncApp;
let rejected = 0;
/** Families seen APPLIED, and edits on a key no client may push, across every run. */
const appliedFamilies = new Set<string>();
let refusedForeign = 0;
let basisMissing = 0;
/** Pulls that ended with events staged, and restarts that dropped some: rule 7 was exercised. */
let stagedAcrossPages = 0;
let restartsWhileStaged = 0;
/** The class of every refused key: a server-owned family, or the retired holding/{h}/{field}. */
const refusedFamilies = new Set<string>();
const RETIRED = ['holding/status', 'holding/count'] as const;
const refusedFamily = (key: string): string =>
  parseServerFacetKey(key)?.family ?? key.replace(/^holding\/[^/]+\/([^/]+)$/, 'holding/$1');

beforeAll(async () => {
  db = await startSyncDatabase();
  h = await startSyncApp(db.app);
  h2 = await startSyncApp(db.app, h.issuer);
}, 240_000);

afterAll(async () => {
  await h2?.close();
  await h?.close();
  await db?.close();
});

interface Facet {
  version: string;
  op: SyncOp;
  payload: string;
}
type Edit = { facetKey: string; basis?: string } & Facet;

/** A device that follows sync.proto's client rules and nothing else. */
class SimDevice {
  readonly local = new Map<string, Facet>();
  private outbox: Edit[] = [];
  private inflight: { clientId: string; events: Edit[] } | undefined;
  /** Where the next Delta starts: past what is staged. */
  private cursor = '';
  /** The commit_cursor of the last transaction applied: every edit's basis, and where a restart resumes. */
  private committed = '';
  /** Fetched, waiting for the event that carries its transaction's commit_cursor. */
  staged: SyncEvent[] = [];
  private readonly hlc: Hlc;

  constructor(
    readonly caller: SyncCaller,
    clock: HlcClock,
  ) {
    this.hlc = new Hlc({ deviceId: caller.deviceId, clock });
  }

  /** Mint an edit on the last transaction applied; `noBasis` mints one a 0.3.0 server refuses. */
  edit(facetKey: string, op: SyncOp, payload: string, noBasis = false): void {
    const version = this.hlc.tick(this.local.get(facetKey)?.version);
    this.local.set(facetKey, { version, op, payload });
    this.outbox.push({ facetKey, version, op, payload, ...(noBasis ? {} : { basis: this.committed }) });
  }

  /** Send the frozen batch, or freeze the outbox into a new one. A dropped response keeps it frozen. */
  async push(drop: boolean): Promise<void> {
    if (this.inflight === undefined) {
      if (this.outbox.length === 0) return;
      this.inflight = { clientId: randomUUID(), events: this.outbox.splice(0, 200) };
    }
    const batch = this.inflight;
    const res = ok(await this.caller.push(batch));
    if (drop) return;
    expect(res.results).toHaveLength(batch.events.length);
    res.results.forEach((result, i) => this.settle(batch.events[i]!, result));
    this.inflight = undefined;
  }

  async delta(limit: number, drop: boolean): Promise<boolean> {
    const page = ok(await this.caller.delta({ cursor: this.cursor, limit }));
    if (drop) return true;
    for (const event of page.events) {
      expect(event.basis).toBeUndefined();
      this.staged.push(event);
      if (event.commitCursor === '') continue;
      for (const staged of this.staged) this.offer(staged);
      this.staged = [];
      this.committed = event.commitCursor;
    }
    if (this.staged.length > 0) stagedAcrossPages += 1;
    this.cursor = page.nextCursor;
    return page.hasMore;
  }

  /** What was staged in memory is gone; the next pull resumes from the last commit applied. */
  restart(): void {
    if (this.staged.length > 0) restartsWhileStaged += 1;
    this.staged = [];
    this.cursor = this.committed;
  }

  async settleAll(): Promise<void> {
    while (this.inflight !== undefined || this.outbox.length > 0) await this.push(false);
    while (await this.delta(0, false));
  }

  private settle(sent: Edit, result: PushResult): void {
    expect(result.facetKey).toBe(sent.facetKey);
    expect([PushOutcome.APPLIED, PushOutcome.DUPLICATE, PushOutcome.STALE, PushOutcome.REJECTED]).toContain(result.outcome);
    if (result.outcome === PushOutcome.REJECTED) rejected += 1;
    if (result.reason.startsWith('basis_missing')) {
      expect(sent.basis).toBeUndefined();
      basisMissing += 1;
    }
    const family = parseUserFacetKey(sent.facetKey)?.family;
    if (family === undefined) {
      expect([result.outcome, result.reason.split(':')[0]]).toEqual([PushOutcome.REJECTED, 'facet_key_not_user_owned']);
      refusedForeign += 1;
      refusedFamilies.add(refusedFamily(sent.facetKey));
    } else if (result.outcome === PushOutcome.APPLIED) {
      appliedFamilies.add(family);
    }
    const local = this.local.get(sent.facetKey);
    if (local?.version === sent.version) {
      if (result.current) this.adopt(result.current);
      else this.local.delete(sent.facetKey);
    } else if (result.current) {
      this.offer(result.current);
    }
  }

  private offer(event: SyncEvent): void {
    const local = this.local.get(event.facetKey);
    if (local === undefined || compareVersion(event.version, local.version) > 0) this.adopt(event);
  }

  private adopt(event: SyncEvent): void {
    this.local.set(event.facetKey, { version: event.version, op: event.op, payload: event.payload });
    this.hlc.observe(event.version);
  }
}

const OCCS = [randomUUID(), randomUUID(), randomUUID()];
const HEADS = [randomUUID(), randomUUID(), randomUUID()];
const TAGS = [randomUUID(), randomUUID()];
const COLLS = [randomUUID(), randomUUID()];
/** Keys a client never pushes: the retired 0.2.x grain and every server-owned family. */
const FOREIGN = [...RETIRED, ...SERVER_FACET_FAMILIES] as const;
const FAMILIES = [...USER_FACET_FAMILIES, ...FOREIGN];
type Family = (typeof FAMILIES)[number];

const pick = <T>(list: readonly T[], n: number): T => list[n % list.length]!;
const collId = (n: number) => (n % 3 === 0 ? 'default' : pick(COLLS, n));

/** Slot `i` of a family: a small id space, so edits collide on keys. */
function keyFor(family: Family, i: number): string {
  switch (family) {
    case 'occ/head':
    case 'occ/status':
    case 'occ/collection':
    case 'occ/disposal':
      return occFacetKey(pick(OCCS, i), family.slice(4) as 'head');
    case 'occ/tag':
      return occTagKey(pick(OCCS, i), pick(TAGS, i));
    case 'uf/score':
    case 'uf/note':
    case 'uf/wishability':
    case 'uf/label':
    case 'uf/refs':
      return ufFacetKey(pick(HEADS, i), family.slice(3) as 'score');
    case 'uf/tag':
      return ufTagKey(pick(HEADS, i), pick(TAGS, i));
    case 'uf/ktag':
      return ufKindTagKey(pick(HEADS, i), pick(COLLECTION_KINDS, i), pick(TAGS, i));
    case 'coll/name':
      return collNameKey(pick(COLLECTION_KINDS, i), collId(i));
    case 'tag/name':
      return tagNameKey(pick(TAGS, i));
    case 'res/answer':
      return answerKey('mfc', pick(HEADS, i));
    case 'pref/import':
      return importPrefKey('mfc');
    case 'photo/pick':
      return photoPickKey(pick(HEADS, i));
    case 'pref/theme':
    case 'pref/case':
    case 'pref/recents':
      return accountPrefKey(family.slice(5) as 'theme');
    case 'holding/status':
    case 'holding/count':
      return `holding/${pick(HEADS, i)}/${family.slice(8)}`;
    case 'occ/origin':
      return occOriginKey(pick(OCCS, i));
    case 'imp/figure':
    case 'imp/held':
    case 'imp/change':
    case 'imp/align':
      return importItemKey('mfc', family.slice(4) as 'figure', pick(HEADS, i));
    case 'imp/import':
      return importMarkerKey('mfc');
  }
}

function payloadFor(family: Family, n: number): string {
  const body = ((): object => {
    switch (family) {
      case 'occ/head':
        return { head_id: pick(HEADS, n) };
      case 'occ/status':
        return { status: pick(COLLECTION_KINDS, n) };
      case 'occ/collection':
        return { collection: collectionRef(pick(COLLECTION_KINDS, n), collId(n)) };
      case 'occ/disposal':
        return n % 2 === 0 ? { reason: pick(DISPOSAL_REASONS, n) } : { reason: pick(DISPOSAL_REASONS, n), note: `disposal ${n}` };
      case 'occ/tag':
      case 'uf/tag':
      case 'uf/ktag':
        return {};
      case 'uf/score':
        return { score: 1 + (n % 10) };
      case 'uf/note':
        return { note: `note ${n}` };
      case 'uf/wishability':
        return { wishability: 1 + (n % 5) };
      case 'uf/label':
        return { name: `figure ${n}` };
      case 'uf/refs':
        return { links: [{ url: `https://shop.example/${n}` }] };
      case 'coll/name':
      case 'tag/name':
        return { name: `name ${n}` };
      case 'res/answer':
        return n % 2 === 0
          ? { item: pick(IMPORT_ITEMS, n), rev: `r${n}`, choice: 'per_copy', copies: [{ occ: pick(OCCS, n), status: 'removed' }] }
          : { item: pick(IMPORT_ITEMS, n), rev: `r${n}`, choice: pick(['keep', 'take', 'undo', 'dismiss'], n) };
      case 'pref/import':
        return { import_policy: pick(['ASK', 'FAVOR_APP', 'FAVOR_MFC'], n) };
      case 'photo/pick':
        return { derivative_id: pick(['a', 'b', 'c'], n).repeat(64) };
      case 'pref/theme':
        return { theme: pick(['dark', 'light', 'system'], n) };
      case 'pref/case':
        return {
          pattern: pick(['ikea-klingsbo', 'ikea-detolf'], n), ceiling_tenths_mm: 24384 + n, clearance_tenths_mm: 254, wall: 'cream',
          wall_custom: '#ffffff', arrange: 'series-scale-name', show_estimated: n % 2 === 0,
        };
      case 'pref/recents':
        return { searches: [`search ${n}`, `search ${n + 1}`] };
      case 'holding/status':
        return { status: 'owned' };
      case 'holding/count':
        return { count: 1 + (n % 3) };
      case 'occ/origin':
        return { site: 'mfc', native_id: String(n + 1), ordinal: 1 };
      case 'imp/figure':
      case 'imp/held':
      case 'imp/change':
      case 'imp/align':
      case 'imp/import':
        // Refused on the key before any payload is read, so a bare rev stands in for each schema.
        return { rev: `r${n}` };
    }
  })();
  // A server-owned payload carries no display time; every client-written payload does.
  return JSON.stringify((SERVER_FACET_FAMILIES as readonly string[]).includes(family) ? body : { ...body, ...DISPLAY });
}

const device = fc.constantFrom(0 as const, 1 as const);
const command = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('edit' as const),
      d: device,
      slot: fc.nat({ max: 11 }),
      family: fc.constantFrom(...FAMILIES),
      remove: fc.nat({ max: 4 }).map((n) => n === 0),
      bad: fc.nat({ max: 3 }).map((n) => n === 0),
      noBasis: fc.nat({ max: 7 }).map((n) => n === 0),
      n: fc.nat({ max: 1000 }),
      tickMs: fc.nat({ max: 2 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('push' as const), d: device, drop: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('pushBoth' as const), drops: fc.tuple(fc.boolean(), fc.boolean()) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('delta' as const),
      d: device,
      limit: fc.integer({ min: 1, max: 4 }),
      drop: fc.boolean(),
      restart: fc.boolean(),
    }),
  },
  // A copy filed in one go: its head, status and collection, three events of one transaction.
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('copy' as const), d: device, slot: fc.nat({ max: 11 }), n: fc.nat({ max: 1000 }) }) },
);

const sorted = (map: Map<string, Facet>) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

describe('(1) convergence', () => {
  it('two devices with random offline edits, interleavings and dropped responses converge on a fresh replay', async () => {
    let runs = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 30 }), fc.integer({ min: 1, max: 6 }), async (commands, replayPage) => {
        runs += 1;
        // One shared test clock an hour in the past: equal wall readings force HLC ties that only
        // the counter and the device id can break, and nothing is ever version_future.
        let t = 0;
        const base = Date.now() - 3_600_000;
        const clock: HlcClock = { wallMs: () => base + t, monoMs: () => t };

        const a = await SyncCaller.enrol(h);
        const b = (await SyncCaller.sibling(h, a)).via(h2);
        const devices = [new SimDevice(a, clock), new SimDevice(b, clock)] as const;

        for (const cmd of commands) {
          switch (cmd.kind) {
            case 'edit': {
              t += cmd.tickMs;
              const key = keyFor(cmd.family, cmd.slot);
              const payload = cmd.bad ? JSON.stringify({ unknown_field: true, ...DISPLAY }) : payloadFor(cmd.family, cmd.n);
              devices[cmd.d].edit(key, cmd.remove ? SyncOp.DELETE : SyncOp.UPSERT, cmd.remove ? '' : payload, cmd.noBasis);
              break;
            }
            case 'push':
              await devices[cmd.d].push(cmd.drop);
              break;
            case 'pushBoth':
              await Promise.all([devices[0].push(cmd.drops[0]), devices[1].push(cmd.drops[1])]);
              break;
            case 'delta':
              await devices[cmd.d].delta(cmd.limit, cmd.drop);
              if (cmd.restart) devices[cmd.d].restart();
              break;
            case 'copy':
              for (const family of ['occ/head', 'occ/status', 'occ/collection'] as const) {
                t += 1;
                devices[cmd.d].edit(keyFor(family, cmd.slot), SyncOp.UPSERT, payloadFor(family, cmd.n));
              }
              break;
          }
        }

        await devices[0].settleAll();
        await devices[1].settleAll();
        await devices[0].settleAll();

        const replay = new SimDevice(a, clock);
        while (await replay.delta(replayPage, false));
        // The feed ends on a commit: a caught-up client holds nothing staged.
        expect([devices[0].staged, devices[1].staged, replay.staged]).toEqual([[], [], []]);

        const server = await db.admin.query<{ facet_key: string; version: string; op: string; payload: string }>(
          'SELECT facet_key, version, op, payload FROM facet_state WHERE user_id = $1',
          [a.userId],
        );
        const authoritative = new Map<string, Facet>(
          server.rows.map((r) => [r.facet_key, { version: r.version, op: r.op === 'delete' ? SyncOp.DELETE : SyncOp.UPSERT, payload: r.payload }]),
        );

        expect(sorted(devices[0].local)).toEqual(sorted(devices[1].local));
        expect(sorted(devices[0].local)).toEqual(sorted(replay.local));
        expect(sorted(replay.local)).toEqual(sorted(authoritative));
        // RETENTION: of each account preference the feed holds at most the value in force.
        const kept = await db.admin.query<{ facet_key: string; version: string }>(
          "SELECT facet_key, version FROM feed_event WHERE user_id = $1 AND facet_key LIKE 'pref/%' AND facet_key <> 'pref/mfc/import' AND op = 'upsert' ORDER BY facet_key",
          [a.userId],
        );
        const inForce = [...authoritative].filter(([key, f]) => key.startsWith('pref/') && key !== 'pref/mfc/import' && f.op === SyncOp.UPSERT);
        expect(kept.rows.map((r) => [r.facet_key, r.version]), SEEDED).toEqual(inForce.sort(([x], [y]) => (x < y ? -1 : 1)).map(([key, f]) => [key, f.version]));
      }),
      {
        numRuns: 200,
        seed: SEED,
        // Found by review: A's invalid edit is REJECTED with the response lost, A pulls B's older
        // write and keeps its pending edit, then the retry's REJECTED answer must carry B's write.
        examples: [
          [
            [
              { kind: 'edit', d: 1, slot: 0, family: 'uf/score', remove: false, bad: false, noBasis: false, n: 3, tickMs: 1 },
              { kind: 'edit', d: 0, slot: 0, family: 'uf/score', remove: false, bad: true, noBasis: false, n: 0, tickMs: 1 },
              { kind: 'push', d: 0, drop: true },
              { kind: 'push', d: 1, drop: false },
              { kind: 'delta', d: 0, limit: 4, drop: false, restart: false },
              { kind: 'push', d: 0, drop: false },
            ],
            1,
          ],
          // A restart with a copy half fetched: the client drops what it staged and fetches it
          // again from the last commit it applied.
          [
            [
              { kind: 'copy', d: 0, slot: 1, n: 5 },
              { kind: 'push', d: 0, drop: false },
              { kind: 'delta', d: 1, limit: 1, drop: false, restart: true },
              { kind: 'delta', d: 1, limit: 2, drop: false, restart: false },
            ],
            2,
          ],
          // An answer withdrawn. No import runs here, so the import answers every res/answer UPSERT
          // STALE (src/import/answers.ts) and only a DELETE can land. About 1 random sample of 200 in
          // 15 to 20 sees none APPLIED (seeds 2053961770, 114068056, 354546423): 3 % of seeds mint no
          // such DELETE, and a dropped response turns a landed one into DUPLICATE on the resend.
          // Device 1's answer is STALE and writes nothing; device 0's DELETE is APPLIED.
          [
            [
              { kind: 'edit', d: 1, slot: 0, family: 'res/answer', remove: false, bad: false, noBasis: false, n: 0, tickMs: 1 },
              { kind: 'push', d: 1, drop: false },
              { kind: 'edit', d: 0, slot: 0, family: 'res/answer', remove: true, bad: false, noBasis: false, n: 0, tickMs: 1 },
              { kind: 'push', d: 0, drop: false },
            ],
            1,
          ],
        ],
      },
    );
    expect(runs, SEEDED).toBeGreaterThanOrEqual(200);
    expect(rejected, SEEDED).toBeGreaterThan(50);
    expect([...appliedFamilies].sort(), SEEDED).toEqual([...USER_FACET_FAMILIES].sort());
    expect(refusedForeign, SEEDED).toBeGreaterThan(10);
    expect(basisMissing, SEEDED).toBeGreaterThan(10);
    expect(stagedAcrossPages, SEEDED).toBeGreaterThan(50);
    expect(restartsWhileStaged, SEEDED).toBeGreaterThan(0);
    expect([...refusedFamilies].sort(), SEEDED).toEqual([...SERVER_FACET_FAMILIES, ...RETIRED].sort());
  }, 600_000);
});
