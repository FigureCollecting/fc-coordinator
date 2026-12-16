// COORD-500-CAUSE (folded into IMPORT-FILL U3-2): an unexpected error in an import, a Push or the
// demand top-up sweep logs the error's name and its SQLSTATE (or Node code), never a value, an id or
// SQL text; the client still gets only Connect's generic "internal error". The failure is a real one:
// a column the statement names is renamed away for the call (42703), as in u3-1-chal S2. Real app on
// a real migrated Postgres, fake SpineRead. Never prod.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { SyncOp, canonicalVersion } from '@figurecollecting/fc-api-contract';
import { GetProductsResponseSchema } from '@figurecollecting/ingest-contract/read';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepDemand } from '../../src/import/demand-topup.js';
import { ph } from '../../src/import/placeholder.js';
import { SpineReadClient } from '../../src/spine/spineReadClient.js';
import { startFakeSpineRead, type FakeSpineRead } from '../helpers/fakeSpineRead.js';
import { DISPLAY, startSyncApp, SyncCaller, type SyncApp } from '../helpers/syncClient.js';
import { startSyncDatabase, type SyncDatabase } from '../helpers/syncDatabase.js';
import { CapturedLog, parseLine, type LogLine } from '../helpers/syncLog.js';

const require = createRequire(import.meta.url);
const KEY = new Uint8Array(
  Buffer.from(
    (JSON.parse(readFileSync(require.resolve('@figurecollecting/fc-api-contract/golden/key-vectors.json'), 'utf8')) as { mfcImportOccTestKey: { hex: string } })
      .mfcImportOccTestKey.hex,
    'hex',
  ),
);

let db: SyncDatabase;
let spine: FakeSpineRead;
let h: SyncApp;
let spineDown = false;
const log = new CapturedLog();

beforeAll(async () => {
  db = await startSyncDatabase();
  spine = await startFakeSpineRead({
    keys: new Map(),
    respondProducts: ({ request }) => {
      if (spineDown) throw new ConnectError('down', Code.Unavailable);
      const ids = request.refs.map((r) => (r.ref.case === 'sourceItem' ? r.ref.value.nativeId : ''));
      return create(GetProductsResponseSchema, {
        productsJson: JSON.stringify({ products: [], unresolved: ids.map((nativeId) => ({ sourceItem: { site: 'mfc', nativeId } })), coverage: {} }),
        nextPageToken: '',
      });
    },
  });
  h = await startSyncApp(db.app, undefined, undefined, undefined, { import: { db: db.app, spineRead: new SpineReadClient(spine.baseUrl), occIdKey: KEY } }, log.sink);
}, 240_000);

afterAll(async () => {
  await h?.close();
  await spine?.close();
  await db?.close();
});

/** Run `fn` with `table.column` renamed away, so every statement naming it fails with 42703. */
async function withoutColumn<T>(table: string, column: string, fn: () => Promise<T>): Promise<T> {
  await db.admin.query(`ALTER TABLE ${table} RENAME COLUMN ${column} TO ${column}_moved`);
  try {
    return await fn();
  } finally {
    await db.admin.query(`ALTER TABLE ${table} RENAME COLUMN ${column}_moved TO ${column}`);
  }
}

const SECRET_TITLE = 'Secret title 4f1c';
const linesFrom = (mark: number): LogLine[] => log.raw.slice(mark).map(parseLine);
/** Nothing private on any line: no member or device id, no title, no SQL, no message text. */
function expectNothingPrivate(mark: number, ...ids: string[]): void {
  const text = log.raw.slice(mark).join('\n');
  for (const secret of [...ids, SECRET_TITLE, 'import_export_row', 'mutation_receipt', 'mfc_demand', 'does not exist', 'INSERT', 'SELECT']) {
    expect(text, secret).not.toContain(secret);
  }
}

describe('COORD-500-CAUSE: the cause of an unexpected failure is logged, safely', () => {
  it('an import that fails on the database: one error line with the name and SQLSTATE; the client gets "internal error"', async () => {
    const a = await SyncCaller.enrol(h);
    const mark = log.mark();
    const res = await withoutColumn('import_export_row', 'count', () =>
      a.importMfcExport({ csvText: `ID,Title,Status\r\n9100001,"${SECRET_TITLE}",Owned`, exportDate: '2026-12-01' }),
    );
    expect(res).toMatchObject({ ok: false, code: 'internal', message: 'internal error' });
    const failed = linesFrom(mark).filter((l) => l['event'] === 'import.failed');
    expect(failed).toEqual([expect.objectContaining({ level: 'error', error: 'error', sqlstate: '42703' })]);
    expect(Object.keys(failed[0]!).filter((k) => !['time', 'level', 'service', 'version', 'event', 'msg', 'trace_id', 'span_id', 'error', 'sqlstate'].includes(k))).toEqual([]);
    expectNothingPrivate(mark, a.userId, a.deviceId);
    // Nothing was written: the import is one transaction.
    expect((await db.admin.query('SELECT 1 FROM feed_event WHERE user_id = $1', [a.userId])).rows).toEqual([]);
  });

  it('an import refused for a reason the caller is told is not logged as a failure', async () => {
    const a = await SyncCaller.enrol(h);
    const mark = log.mark();
    spineDown = true;
    try {
      expect(await a.importMfcExport({ csvText: 'ID,Status\r\n9100002,Owned', exportDate: '2026-12-01' })).toMatchObject({ ok: false, code: 'unavailable' });
      expect(await a.importMfcExport({ csvText: 'ID,Status\r\n9100002,Owned', exportDate: 'not a date' })).toMatchObject({ ok: false, code: 'invalid_argument' });
    } finally {
      spineDown = false;
    }
    expect(linesFrom(mark).filter((l) => l['event'] === 'import.failed')).toEqual([]);
  });

  it('a Push that fails on the database: its sync.push line carries the name and SQLSTATE; the client gets "internal error"', async () => {
    const a = await SyncCaller.enrol(h);
    const mark = log.mark();
    const res = await withoutColumn('mutation_receipt', 'outcomes', () =>
      a.push({
        clientId: randomUUID(),
        events: [
          {
            facetKey: `uf/${ph('mfc', '9100003')}/label`,
            version: canonicalVersion({ instant: new Date(), counter: 0, deviceId: a.deviceId }),
            op: SyncOp.UPSERT,
            payload: JSON.stringify({ name: SECRET_TITLE, ...DISPLAY }),
          },
        ],
      }),
    );
    expect(res).toMatchObject({ ok: false, code: 'internal', message: 'internal error' });
    expect(log.sync(mark)).toEqual([expect.objectContaining({ msg: 'sync.push', outcome: 'error', error: 'error', sqlstate: '42703' })]);
    expectNothingPrivate(mark, a.userId, a.deviceId);
  });

  it('a Push refused for a reason the caller is told carries no cause', async () => {
    const a = await SyncCaller.enrol(h);
    const mark = log.mark();
    expect(await a.push({ clientId: '', events: [] })).toMatchObject({ ok: false, code: 'invalid_argument' });
    const [line] = log.sync(mark);
    expect(line).toMatchObject({ msg: 'sync.push', outcome: 'error' });
    expect(line).not.toHaveProperty('error');
    expect(line).not.toHaveProperty('sqlstate');
  });

  it('a top-up sweep that skips a member logs why, once a sweep, with no member id', async () => {
    const userId = randomUUID();
    await db.admin.query('INSERT INTO app_user (id) VALUES ($1)', [userId]);
    const ids = ['9100010', '9100011'];
    await db.admin.query(
      `INSERT INTO import_row_base (user_id, mfc_id, head_id, kind, count, fields, import_number)
       SELECT $1, t.id, t.head, 'owned', 1, '{}'::jsonb, 1 FROM unnest($2::text[], $3::uuid[]) AS t(id, head)`,
      [userId, ids, ids.map((id) => ph('mfc', id))],
    );
    const lines: { level: string; obj: Record<string, unknown> }[] = [];
    const sink = (level: string) => (obj: object) => lines.push({ level, obj: obj as Record<string, unknown> });
    const deps = { db: db.app, spineRead: new SpineReadClient(spine.baseUrl), log: { info: sink('info'), warn: sink('warn'), error: sink('error') }, lockTimeoutMs: 5_000 };

    const counts = await withoutColumn('mfc_demand', 'priority', () => sweepDemand({ ...deps, day: () => '2027-01-01' }));
    expect(counts).toMatchObject({ skipped: 1 });
    spineDown = true;
    try {
      expect(await sweepDemand({ ...deps, day: () => '2027-01-02' })).toMatchObject({ skipped: 1 });
    } finally {
      spineDown = false;
    }
    const skipped = lines.filter((l) => l.obj['event'] === 'demand.topup.skipped');
    expect(skipped).toEqual([
      { level: 'warn', obj: { event: 'demand.topup.skipped', error: 'error', sqlstate: '42703' } },
      { level: 'warn', obj: { event: 'demand.topup.skipped', error: 'ConnectError' } },
    ]);
    expect(JSON.stringify(lines)).not.toContain(userId);
    await db.admin.query('DELETE FROM import_row_base WHERE user_id = $1', [userId]);
  });
});
