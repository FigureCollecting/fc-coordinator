import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { ExecResult } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS = path.join(REPO, 'migrations');

const DB = 'fccoord';
const MIGRATOR = 'fc_coordinator_migrator';
const MIGRATOR_PW = 'migrator-pw';
// The APPLICATION role. 0000_grants.sql names it literally, because it is the
// role the deployed DSN connects as — the migration and the Deployment share
// one contract and a mismatch must fail loudly here rather than silently in
// production. The migrator's name, by contrast, is NOT hardcoded anywhere: the
// grants file uses the CURRENT role, which is why this fixture can run under a
// differently-named migrator and still prove the real behaviour.
const APP = 'coordinator';
const APP_PW = 'app-pw';

// ---------------------------------------------------------------------------
// Static suite: doctrine that holds without a database.
// ---------------------------------------------------------------------------
describe('migrations — numbered-SQL doctrine', () => {
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

  it('ships the grants file ahead of the slice-1a pair, numbered NNNN_ and gap-free', () => {
    // 0000 FIRST, and the ordering is the whole point: ALTER DEFAULT PRIVILEGES
    // applies to objects created AFTER it, so a grants file numbered above 0001
    // would grant nothing on the tables 0001 and 0002 create. migrate.sh also
    // refuses a back-dated prefix (exit 6), so this file can never be added
    // later to a database that has already applied 0001 — it is 0000 or it is a
    // hand-run psql nobody can prove.
    expect(files).toEqual(['0000_grants.sql', '0001_identity.sql', '0002_collection.sql', '0003_sync.sql', '0004_sync_transactions.sql', '0005_import.sql', '0006_import_reimport.sql', '0007_display_restriction.sql', '0008_mask_store_revocation.sql', '0009_late_edit_indexes.sql', '0010_account_pref_retention.sql', '0011_mfc_demand.sql', '0012_demand_quota_order.sql', '0013_mfc_known.sql', '0014_demand_dispatched_index.sql', '0015_sign_in_end.sql']);
  });

  it('contains no transaction control — the runner owns the boundaries (psql -1)', () => {
    for (const file of files) {
      const sql = readFileSync(path.join(MIGRATIONS, file), 'utf8');
      const stripped = sql.replace(/--[^\n]*/g, '');
      expect(stripped).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/im);
    }
  });

  // The no-transaction header: migrate.sh applies such a file statement by statement (no -1), the
  // only way CREATE INDEX CONCURRENTLY can run. It must be the file's FIRST line.
  const NO_TX = /^-- migrate: no-transaction\n/;

  it('contains CREATE INDEX CONCURRENTLY only in a file headed no-transaction, which psql -1 could not run', () => {
    for (const file of files) {
      // Comments are stripped first: the ban is on executable SQL, and the
      // files legitimately DOCUMENT the rule in their headers.
      const raw = readFileSync(path.join(MIGRATIONS, file), 'utf8');
      if (NO_TX.test(raw)) continue;
      expect(raw.replace(/--[^\n]*/g, ''), file).not.toMatch(/CONCURRENTLY/i);
    }
  });

  it('keeps a no-transaction file re-runnable: every CREATE INDEX and ADD COLUMN is IF NOT EXISTS', () => {
    // Without the -1 wrapper a failure leaves the statements before it committed, so the re-run
    // must step over them (migrate.sh writes the ledger row only after the whole file).
    const noTx = files.filter((f) => NO_TX.test(readFileSync(path.join(MIGRATIONS, f), 'utf8')));
    expect(noTx).toEqual(['0009_late_edit_indexes.sql', '0014_demand_dispatched_index.sql']);
    for (const file of noTx) {
      const sql = readFileSync(path.join(MIGRATIONS, file), 'utf8').replace(/--[^\n]*/g, '');
      for (const m of sql.matchAll(/CREATE\s+(UNIQUE\s+)?INDEX\b[^;]*/gi)) expect(m[0], file).toMatch(/CONCURRENTLY IF NOT EXISTS/);
      for (const m of sql.matchAll(/ADD\s+COLUMN\b[^,;]*/gi)) expect(m[0], file).toMatch(/ADD COLUMN IF NOT EXISTS/);
      expect(sql, file).not.toMatch(/CREATE\s+TABLE(?!\s+IF NOT EXISTS)/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Live suite: the real runner against a real Postgres.
// ---------------------------------------------------------------------------
describe('migrations — applied by scripts/migrate.sh against a real Postgres', () => {
  let pg: StartedPostgreSqlContainer;

  const asSuper = (sql: string): Promise<ExecResult> =>
    pg.exec(['psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', sql]);

  const asMigratorDb = (sql: string): Promise<ExecResult> =>
    pg.exec(['psql', '-U', MIGRATOR, '-d', DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]);

  const migrate = (
    env: Record<string, string> = {},
    dir = '/repo/migrations',
  ): Promise<ExecResult> =>
    pg.exec(['sh', '/repo/scripts/migrate.sh', dir], {
      env: {
        PGUSER: MIGRATOR,
        PGPASSWORD: MIGRATOR_PW,
        PGDATABASE: DB,
        ...env,
      },
    });

  beforeAll(async () => {
    pg = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('bootstrap')
      .withUsername('postgres')
      .withPassword('postgres')
      .withCopyDirectoriesToContainer([
        { source: MIGRATIONS, target: '/repo/migrations' },
        { source: path.join(REPO, 'scripts'), target: '/repo/scripts' },
      ])
      .start();

    // The migrator is a NON-SUPERUSER schema owner — the estate's three-role
    // model. migrate.sh refuses to run as a superuser.
    await asSuper(`CREATE ROLE ${MIGRATOR} LOGIN PASSWORD '${MIGRATOR_PW}' NOSUPERUSER`);
    await asSuper(`CREATE ROLE ${APP} LOGIN PASSWORD '${APP_PW}' NOSUPERUSER`);
    await asSuper(`CREATE DATABASE ${DB} OWNER ${MIGRATOR}`);
  }, 240_000);

  afterAll(async () => {
    await pg?.stop();
  });

  it('applies all sixteen migrations in one run and records them in the ledger', async () => {
    const run = await migrate();
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain('applied=16 skipped=0');

    const ledger = await asMigratorDb('SELECT filename FROM schema_migrations ORDER BY filename');
    expect(ledger.stdout.trim().split('\n')).toEqual([
      '0000_grants.sql',
      '0001_identity.sql',
      '0002_collection.sql',
      '0003_sync.sql',
      '0004_sync_transactions.sql',
      '0005_import.sql',
      '0006_import_reimport.sql',
      '0007_display_restriction.sql',
      '0008_mask_store_revocation.sql',
      '0009_late_edit_indexes.sql',
      '0010_account_pref_retention.sql',
      '0011_mfc_demand.sql',
      '0012_demand_quota_order.sql',
      '0013_mfc_known.sql',
      '0014_demand_dispatched_index.sql',
      '0015_sign_in_end.sql',
    ]);
  });

  it('is a no-op on re-run', async () => {
    const run = await migrate();
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain('applied=0 skipped=16');
  });

  describe('0009_late_edit_indexes', () => {
    const checked = (run: ExecResult): void => expect(run.exitCode, run.output).toBe(0);
    const denied = (run: ExecResult, why: RegExp): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(why);
    };
    const asApp = (sql: string): Promise<ExecResult> => pg.exec(['psql', '-U', APP, '-d', DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]);

    it('builds every late-edit index, valid, CONCURRENTLY, outside the runner\'s transaction', async () => {
      const idx = await asMigratorDb(
        `SELECT c.relname || ' ' || i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname IN ('feed_event_user_facet_seq_idx', 'feed_event_user_txn_open_idx', 'import_row_base_user_head_idx',
                              'import_kept_copy_user_head_idx', 'facet_state_occ_head_idx', 'facet_state_occ_origin_idx',
                              'import_copy_base_user_head_idx') ORDER BY 1`,
      );
      expect(idx.stdout.trim().split('\n')).toEqual([
        'facet_state_occ_head_idx true',
        'facet_state_occ_origin_idx true',
        'feed_event_user_facet_seq_idx true',
        'feed_event_user_txn_open_idx true',
        'import_copy_base_user_head_idx true',
        'import_kept_copy_user_head_idx true',
        'import_row_base_user_head_idx true',
      ]);
      // The partial indexes keep the predicates the queries prove, and read no wide column (HOT stays).
      const defs = await asMigratorDb(`SELECT indexdef FROM pg_indexes WHERE indexname LIKE 'facet_state_occ_%' OR indexname = 'feed_event_user_txn_open_idx' ORDER BY indexname`);
      expect(defs.stdout).toContain('(user_id, occ_head) WHERE (occ_head IS NOT NULL)');
      expect(defs.stdout).toContain('(user_id, occ_origin) WHERE (occ_origin IS NOT NULL)');
      expect(defs.stdout).toContain('(user_id, seq) WHERE opens_txn');
      expect(defs.stdout).not.toMatch(/payload/);
    });

    it('derives occ_head and occ_origin from an upsert of a copy\'s head or origin only, and lets the app neither write them nor be refused its own writes', async () => {
      const U = '00000000-0000-4000-8000-0000000000a9';
      const O = '00000000-0000-4000-8000-0000000000b9';
      const H = '00000000-0000-4000-8000-0000000000c9';
      const v = '2026-11-03T12:00:00.000000Z';
      checked(await asApp(`INSERT INTO app_user (id) VALUES ('${U}')`));
      const put = (key: string, op: string, payload: string) =>
        asApp(`WITH f AS (INSERT INTO feed_event (user_id, facet_key, version, op, payload) VALUES ('${U}', '${key}', '${v}', '${op}', '${payload}') RETURNING seq)
               INSERT INTO facet_state (user_id, facet_key, version, op, payload, seq) SELECT '${U}', '${key}', '${v}', '${op}', '${payload}', seq FROM f
               ON CONFLICT (user_id, facet_key) DO UPDATE SET op = EXCLUDED.op, payload = EXCLUDED.payload, seq = EXCLUDED.seq`);
      checked(await put(`occ/${O}/head`, 'upsert', `{"head_id":"${H}"}`));
      checked(await put(`occ/${O}/origin`, 'upsert', '{"site":"mfc","native_id":"119","ordinal":1}'));
      checked(await put(`occ/${O}/status`, 'upsert', '{"status":"owned"}'));
      const cols = async () => (await asApp(`SELECT facet_key || ' ' || coalesce(occ_head, '-') || ' ' || coalesce(occ_origin, '-') FROM facet_state WHERE user_id = '${U}' ORDER BY 1`)).stdout.trim().split('\n');
      expect(await cols()).toEqual([`occ/${O}/head ${H} -`, `occ/${O}/origin - 119`, `occ/${O}/status - -`]);
      // A tombstoned head names no figure: its payload is '' and is never cast.
      checked(await put(`occ/${O}/head`, 'delete', ''));
      expect((await cols())[0]).toBe(`occ/${O}/head - -`);
      denied(await asApp(`UPDATE facet_state SET occ_head = 'x' WHERE user_id = '${U}'`), /generated column|cannot be updated|can only be updated to DEFAULT/i);
    });

    it('bounds sessions on the database: idle in a transaction 120 s, a statement 30 s', async () => {
      const set = await asMigratorDb(
        `SELECT unnest(setconfig) FROM pg_db_role_setting WHERE setrole = 0 AND setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY 1`,
      );
      expect(set.stdout.trim().split('\n')).toEqual(['idle_in_transaction_session_timeout=120s', 'statement_timeout=30s']);
      expect((await asApp('SHOW idle_in_transaction_session_timeout')).stdout.trim()).toBe('2min');
      expect((await asApp('SHOW statement_timeout')).stdout.trim()).toBe('30s');
    });
  });

  // ── The two-role split, proven rather than described ──────────────────────
  // This is the same assertion as the cluster acceptance (C21 A4). It belongs
  // here as well as there: a migration that grants nothing is indistinguishable
  // from one that grants correctly until an application tries to read, and the
  // error it then raises is SQLSTATE 42501, which fc-coordinator's error mapper
  // turns into INTERNAL — i.e. it looks like a bug in the service, not like a
  // permissions problem in the schema.
  const asApp = (sql: string, db = DB): Promise<ExecResult> =>
    pg.exec(['psql', '-U', APP, '-d', db, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]);

  it('lets the APP role read and write rows in tables the migrator created', async () => {
    const read = await asApp('SELECT count(*) FROM app_user');
    expect(read.exitCode).toBe(0);

    const write = await asApp(
      "INSERT INTO app_user (id, display_name) VALUES ('99999999-9999-9999-9999-999999999999', 'app-writes')",
    );
    expect(write.exitCode).toBe(0);
    const cleanup = await asApp(
      "DELETE FROM app_user WHERE id = '99999999-9999-9999-9999-999999999999'",
    );
    expect(cleanup.exitCode).toBe(0);
  });

  it('REFUSES DDL from the APP role — the half that makes the split real', async () => {
    const ddl = await asApp('CREATE TABLE zt_probe (i int)');
    expect(ddl.exitCode).not.toBe(0);
    // 42501 = insufficient_privilege. Asserted by CODE, not by message text,
    // because the message is localised and the code is the contract.
    expect(ddl.output).toMatch(/42501|permission denied/i);
  });

  it('REFUSES TRUNCATE from the APP role — a delete it could never audit row by row', async () => {
    const truncate = await asApp('TRUNCATE app_user');
    expect(truncate.exitCode).not.toBe(0);
    expect(truncate.output).toMatch(/42501|permission denied|must be owner/i);
  });

  it('creates app_user keyed by the Authentik uuid with soft delete and no password column', async () => {
    const cols = await asMigratorDb(
      "SELECT column_name || ':' || data_type FROM information_schema.columns WHERE table_name = 'app_user' ORDER BY column_name",
    );
    const listed = cols.stdout.trim().split('\n');
    expect(listed).toContain('id:uuid');
    expect(listed).toContain('deleted_at:timestamp with time zone');
    // Identity is Authentik's: no password, no TOTP, no WebAuthn in this service.
    expect(cols.stdout).not.toMatch(/password|totp|webauthn|mfa/i);
  });

  it('stores only the PUBLIC half of a device key and revokes without deleting', async () => {
    const cols = await asMigratorDb(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'device' ORDER BY column_name",
    );
    const listed = cols.stdout.trim().split('\n');
    expect(listed).toEqual(
      expect.arrayContaining(['id', 'user_id', 'jkt', 'jwk', 'revoked_at', 'last_seen_at']),
    );
    expect(listed).not.toContain('private_key');
  });

  it('allows one LIVE key per (user, jkt) and lets a revoked one be re-enrolled', async () => {
    await asMigratorDb(
      "INSERT INTO app_user (id, display_name) VALUES ('11111111-1111-1111-1111-111111111111', 'ross')",
    );
    const insert = (id: string): Promise<ExecResult> =>
      asMigratorDb(
        `INSERT INTO device (id, user_id, jkt, jwk) VALUES ('${id}', '11111111-1111-1111-1111-111111111111', 'thumb-1', '{}'::jsonb)`,
      );

    expect((await insert('22222222-2222-2222-2222-222222222222')).exitCode).toBe(0);
    const duplicate = await insert('33333333-3333-3333-3333-333333333333');
    expect(duplicate.exitCode).not.toBe(0);
    expect(duplicate.output).toMatch(/duplicate key|unique/i);

    await asMigratorDb(
      "UPDATE device SET revoked_at = now() WHERE id = '22222222-2222-2222-2222-222222222222'",
    );
    expect((await insert('33333333-3333-3333-3333-333333333333')).exitCode).toBe(0);
  });

  it('constrains collection.kind and holding.status to the documented vocabularies', async () => {
    const badKind = await asMigratorDb(
      "INSERT INTO collection (id, user_id, name, kind) VALUES ('44444444-4444-4444-4444-444444444444', '11111111-1111-1111-1111-111111111111', 'x', 'borrowed')",
    );
    expect(badKind.exitCode).not.toBe(0);
    expect(badKind.output).toMatch(/check constraint/i);

    const badStatus = await asMigratorDb(
      "INSERT INTO holding (id, user_id, status) VALUES ('55555555-5555-5555-5555-555555555555', '11111111-1111-1111-1111-111111111111', 'borrowed')",
    );
    expect(badStatus.exitCode).not.toBe(0);
    expect(badStatus.output).toMatch(/check constraint/i);
  });

  it('keeps spine references as TEXT with no foreign key — a different database and lifecycle', async () => {
    const types = await asMigratorDb(
      "SELECT column_name || ':' || data_type FROM information_schema.columns WHERE table_name = 'holding' AND column_name IN ('head_id','gtin14','mfc_id','unit_ref','price_paid_amount') ORDER BY column_name",
    );
    for (const line of types.stdout.trim().split('\n')) {
      expect(line).toMatch(/:text$/);
    }

    const fks = await asMigratorDb(
      "SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name WHERE tc.table_name = 'holding' AND tc.constraint_type = 'FOREIGN KEY' ORDER BY kcu.column_name",
    );
    expect(fks.stdout.trim().split('\n').filter(Boolean)).toEqual(['collection_id', 'user_id']);
  });

  it('accepts a holding row carrying a string price amount and a soft delete', async () => {
    const ok = await asMigratorDb(
      "INSERT INTO holding (id, user_id, status, head_id, price_paid_amount, price_paid_currency) VALUES ('66666666-6666-6666-6666-666666666666', '11111111-1111-1111-1111-111111111111', 'owned', 'head-42', '12800', 'JPY')",
    );
    expect(ok.exitCode).toBe(0);
    const read = await asMigratorDb(
      "SELECT price_paid_amount FROM holding WHERE id = '66666666-6666-6666-6666-666666666666'",
    );
    expect(read.stdout.trim()).toBe('12800');
  });

  // 0003: the app role gets exactly the verbs the sync path uses. The feed and the receipts are
  // append-only, and facet tombstones are rows, so nothing the app holds may be deleted.
  describe('0003_sync grants for the application role', () => {
    const USER = '77777777-7777-7777-7777-777777777777';
    const denied = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/42501|permission denied/i);
    };

    beforeAll(async () => {
      await asMigratorDb(`INSERT INTO app_user (id) VALUES ('${USER}')`);
    });

    it('lets the app append to the feed, and refuses UPDATE and DELETE on it', async () => {
      const append = await asApp(
        `INSERT INTO feed_event (user_id, facet_key, version, op, payload) VALUES ('${USER}', 'holding/x/status', '2026-09-26T00:00:00.000000Z', 'delete', '') RETURNING seq`,
      );
      expect(append.exitCode).toBe(0);
      expect(append.stdout.trim().split('\n')[0]).toMatch(/^\d+$/);
      denied(await asApp("UPDATE feed_event SET payload = '' WHERE false"));
      denied(await asApp('DELETE FROM feed_event WHERE false'));
    });

    it('lets the app write receipts once, and refuses UPDATE and DELETE on them', async () => {
      const write = await asApp(
        `INSERT INTO mutation_receipt (user_id, client_id, request_sha256, outcomes) VALUES ('${USER}', 'c1', sha256('x'), '')`,
      );
      expect(write.exitCode).toBe(0);
      denied(await asApp("UPDATE mutation_receipt SET outcomes = '' WHERE false"));
      denied(await asApp('DELETE FROM mutation_receipt WHERE false'));
    });

    it('lets the app upsert facet_state and feed_cursor, and refuses DELETE on both', async () => {
      expect((await asApp("UPDATE facet_state SET payload = '' WHERE false")).exitCode).toBe(0);
      expect((await asApp('UPDATE feed_cursor SET acked_seq = 0 WHERE false')).exitCode).toBe(0);
      denied(await asApp('DELETE FROM facet_state WHERE false'));
      denied(await asApp('DELETE FROM feed_cursor WHERE false'));
    });

    it('pairs a DELETE with an empty payload and an UPSERT with a non-empty one', async () => {
      const bad = await asApp(
        `INSERT INTO feed_event (user_id, facet_key, version, op, payload) VALUES ('${USER}', 'k', '2026-09-26T00:00:00.000000Z', 'delete', '{}')`,
      );
      expect(bad.exitCode).not.toBe(0);
      expect(bad.output).toMatch(/check constraint/i);
      const empty = await asApp(
        `INSERT INTO feed_event (user_id, facet_key, version, op, payload) VALUES ('${USER}', 'k', '2026-09-26T00:00:00.000000Z', 'upsert', '')`,
      );
      expect(empty.exitCode).not.toBe(0);
    });
  });

  // 0004: the transaction marker and the held edits, on the same append-only terms as the feed.
  describe('0004_sync_transactions for the application role', () => {
    const USER = '88888888-8888-8888-8888-888888888888';
    const denied = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/42501|permission denied/i);
    };

    beforeAll(async () => {
      await asMigratorDb(`INSERT INTO app_user (id) VALUES ('${USER}')`);
    });

    it('opens a server transaction on every feed event the writer does not mark', async () => {
      const append = await asApp(
        `INSERT INTO feed_event (user_id, facet_key, version, op, payload) VALUES ('${USER}', 'k', '2026-09-26T00:00:00.000000Z', 'delete', '') RETURNING opens_txn`,
      );
      expect(append.exitCode).toBe(0);
      expect(append.stdout.trim().split('\n')[0]).toBe('t');
    });

    it('lets the app keep a held edit once, and refuses UPDATE and DELETE on it', async () => {
      const keep = await asApp(
        `INSERT INTO held_edit (user_id, client_id, ordinal, facet_key, version, op, payload, basis_seq) VALUES ('${USER}', 'c1', 0, 'k', '2026-09-26T00:00:00.000000Z', 'delete', '', 0)`,
      );
      expect(keep.exitCode).toBe(0);
      denied(await asApp("UPDATE held_edit SET payload = '' WHERE false"));
      denied(await asApp('DELETE FROM held_edit WHERE false'));
    });

    it('holds a held edit to the feed\'s own rules: canonical version, op and payload paired, a basis of 0 or more', async () => {
      const keep = (version: string, op: string, payload: string, basis: number, ordinal: number) =>
        asApp(
          `INSERT INTO held_edit (user_id, client_id, ordinal, facet_key, version, op, payload, basis_seq) VALUES ('${USER}', 'c2', ${ordinal}, 'k', '${version}', '${op}', '${payload}', ${basis})`,
        );
      for (const [i, run] of [
        await keep('2026-09-26T00:00:00Z', 'delete', '', 0, 1),
        await keep('2026-09-26T00:00:00.000000Z', 'delete', '{}', 0, 2),
        await keep('2026-09-26T00:00:00.000000Z', 'upsert', '', 0, 3),
        await keep('2026-09-26T00:00:00.000000Z', 'remove', '', 0, 4),
        await keep('2026-09-26T00:00:00.000000Z', 'delete', '', -1, 5),
        await keep('2026-09-26T00:00:00.000000Z', 'delete', '', 0, -1),
      ].entries()) {
        expect([i, run.exitCode]).not.toEqual([i, 0]);
        expect(run.output).toMatch(/check constraint/i);
      }
    });
  });

  // 0010: sync.proto rule 6 RETENTION. The app role still cannot rewrite the feed; the one rewrite it
  // may ask for empties a replaced event of pref/theme, pref/case or pref/recents, by its seq.
  describe('0010_account_pref_retention for the application role', () => {
    const [U, V] = ['99999999-9999-4999-8999-999999999999', '99999999-9999-4999-8999-99999999999a'];
    const at = (n: number) => `2026-11-22T00:00:0${n}.000000Z#0000000000#0f3a5c7e9b1d2f4a6c8e0b2d4f6a8c0e`;
    /** Apply an event the way store.ts applyEvent does: append, and point facet_state at it. Its seq. */
    const apply = async (user: string, key: string, n: number, payload: string): Promise<string> => {
      const run = await asMigratorDb(
        `WITH fed AS (INSERT INTO feed_event (user_id, facet_key, version, op, payload) VALUES ('${user}', '${key}', '${at(n)}', '${payload === '' ? 'delete' : 'upsert'}', '${payload}') RETURNING seq)
         INSERT INTO facet_state (user_id, facet_key, version, op, payload, seq) SELECT '${user}', '${key}', '${at(n)}', '${payload === '' ? 'delete' : 'upsert'}', '${payload}', seq FROM fed
         ON CONFLICT (user_id, facet_key) DO UPDATE SET version = EXCLUDED.version, op = EXCLUDED.op, payload = EXCLUDED.payload, seq = EXCLUDED.seq
         RETURNING seq`,
      );
      expect(run.exitCode, run.output).toBe(0);
      return run.stdout.trim().split('\n')[0]!;
    };
    const erase = async (user: string, key: string, seq: string): Promise<string> => {
      const run = await asApp(`SELECT erase_replaced_account_pref('${user}', '${key}', ${seq})`);
      expect(run.exitCode, run.output).toBe(0);
      return run.stdout.trim();
    };
    const history = async (user: string, key: string): Promise<string[]> =>
      (await asMigratorDb(`SELECT op || ':' || payload FROM feed_event WHERE user_id = '${user}' AND facet_key = '${key}' ORDER BY seq`)).stdout.trim().split('\n').filter(Boolean);

    beforeAll(async () => {
      await asMigratorDb(`INSERT INTO app_user (id) VALUES ('${U}'), ('${V}')`);
    });

    it('still refuses the app any UPDATE or DELETE of the feed', async () => {
      for (const sql of ["UPDATE feed_event SET payload = '' WHERE false", 'DELETE FROM feed_event WHERE false']) {
        const run = await asApp(sql);
        expect(run.exitCode).not.toBe(0);
        expect(run.output).toMatch(/42501|permission denied/i);
      }
    });

    it('runs as its owner with a fixed search_path, and only the app may call it', async () => {
      const fn = await asMigratorDb(
        "SELECT prosecdef, array_to_string(proconfig, ','), pg_get_userbyid(proowner) = current_user FROM pg_proc WHERE proname = 'erase_replaced_account_pref'",
      );
      expect(fn.stdout.trim()).toBe('t|search_path=pg_catalog, pg_temp|t');
      const may = await asMigratorDb(
        "SELECT has_function_privilege('coordinator', 'erase_replaced_account_pref(uuid, text, bigint)', 'EXECUTE'), has_function_privilege('public', 'erase_replaced_account_pref(uuid, text, bigint)', 'EXECUTE')",
      );
      expect(may.stdout.trim()).toBe('t|f');
    });

    it.each(['pref/theme', 'pref/case', 'pref/recents'])('empties a replaced %s value, never the one in force', async (key) => {
      const one = await apply(U, key, 1, '{"a":1}');
      // The boundary: the value in force is not a replaced one.
      expect(await erase(U, key, one)).toBe('0');
      expect(await history(U, key)).toEqual(['upsert:{"a":1}']);
      // One past it: replaced, so erased in place, once.
      const two = await apply(U, key, 2, '{"a":2}');
      expect(await erase(U, key, two)).toBe('0');
      expect(await erase(U, key, one)).toBe('1');
      expect(await erase(U, key, one)).toBe('0');
      expect(await history(U, key)).toEqual(['delete:', 'upsert:{"a":2}']);
      await apply(U, key, 3, '');
      expect(await erase(U, key, two)).toBe('1');
      expect(await history(U, key)).toEqual(['delete:', 'delete:', 'delete:']);
    });

    it('touches no other key, no other user, and no seq of another key or user named under this one', async () => {
      for (const key of ['photo/0b0c7c7e-2f1d-4c1e-9a1b-3c4d5e6f7a8b/pick', 'pref/mfc/import', 'uf/0b0c7c7e-2f1d-4c1e-9a1b-3c4d5e6f7a8b/note']) {
        const first = await apply(U, key, 1, '{"a":1}');
        await apply(U, key, 2, '{"a":2}');
        expect(await erase(U, key, first)).toBe('0');
        expect(await erase(U, 'pref/theme', first)).toBe('0');
        expect(await history(U, key)).toEqual(['upsert:{"a":1}', 'upsert:{"a":2}']);
      }
      const theirs = await apply(V, 'pref/case', 1, '{"v":1}');
      await apply(V, 'pref/case', 2, '{"v":2}');
      // V's theme is written after the replaced look, so the look's seq is below the theme in force too.
      await apply(V, 'pref/theme', 1, '{"t":1}');
      await apply(U, 'pref/case', 4, '{"a":4}');
      // V's replaced value, named under U or under another key: refused; under V and its key: erased.
      expect(await erase(U, 'pref/case', theirs)).toBe('0');
      expect(await erase(V, 'pref/theme', theirs)).toBe('0');
      expect(await history(V, 'pref/case')).toEqual(['upsert:{"v":1}', 'upsert:{"v":2}']);
      expect(await erase(V, 'pref/case', theirs)).toBe('1');
    });
  });

  // 0008 (MASK-G): a store's cut-out revocation is ONE row in the 'mask-store:' namespace, of one shape:
  // rule 'mask-store:<site key>', level source, the site key in lower case, scope no_mask. Rows outside
  // the namespace are untouched; scripts/mask-store.sh writes and removes the namespace's rows
  // (test/display/mask-store.test.ts).
  describe('0008_mask_store_revocation for the writer', () => {
    const insert = (rule: string, level: string, subject: string, scope: string): Promise<ExecResult> =>
      asMigratorDb(`INSERT INTO display_restriction (rule_id, level, subject, scope) VALUES ('${rule}', '${level}', '${subject}', '${scope}')`);
    const refused = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/display_restriction_mask_store/);
    };

    it('takes a store\'s revocation in its one shape, and lets the app read it', async () => {
      expect((await insert('mask-store:m8-shop', 'source', 'm8-shop', 'no_mask')).exitCode).toBe(0);
      expect((await insert('mask-store:7net', 'source', '7net', 'no_mask')).exitCode).toBe(0);
      expect((await insert('mask-store:a1-b2-c3', 'source', 'a1-b2-c3', 'no_mask')).exitCode).toBe(0);
      const read = await asApp("SELECT rule_id, level, subject, scope FROM display_restriction WHERE rule_id = 'mask-store:m8-shop'");
      expect(read.stdout.trim()).toBe('mask-store:m8-shop|source|m8-shop|no_mask');
    });

    it.each([
      ['another level', 'mask-store:m8-a', 'product', 'm8-a', 'no_mask'],
      ['another scope', 'mask-store:m8-b', 'source', 'm8-b', 'no_display'],
      ['a rule id naming another store', 'mask-store:m8-c', 'source', 'm8-other', 'no_mask'],
      ['a site key in upper case', 'mask-store:M8-D', 'source', 'M8-D', 'no_mask'],
      ['a site key with one upper-case letter', 'mask-store:m8-E', 'source', 'm8-E', 'no_mask'],
      ['an empty site key', 'mask-store:', 'source', '', 'no_mask'],
      // The spine's site-key grammar, ^[a-z0-9]+(-[a-z0-9]+)*$, as scripts/mask-store.sh holds it: a hand-written
      // row cannot name a key no source.site has, whose revocation would withhold nothing.
      ['a domain for a site key', 'mask-store:amiami.com', 'source', 'amiami.com', 'no_mask'],
      ['a site key with white space inside', 'mask-store:ami ami', 'source', 'ami ami', 'no_mask'],
      ['a site key with an underscore', 'mask-store:m8_h', 'source', 'm8_h', 'no_mask'],
      ['a site key that starts with a hyphen', 'mask-store:-m8', 'source', '-m8', 'no_mask'],
      ['a site key that ends with a hyphen', 'mask-store:m8-', 'source', 'm8-', 'no_mask'],
      ['a site key with two hyphens in a row', 'mask-store:m8--i', 'source', 'm8--i', 'no_mask'],
      ['a site key with a letter outside ASCII', 'mask-store:m8-\u00e9', 'source', 'm8-\u00e9', 'no_mask'],
    ])('refuses a revocation row with %s', async (_label, rule, level, subject, scope) => {
      const run = await insert(rule, level, subject, scope);
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/display_restriction_mask_store|display_restriction_subject_check/);
    });

    it('refuses an update that moves a revocation out of its shape', async () => {
      expect((await insert('mask-store:m8-f', 'source', 'm8-f', 'no_mask')).exitCode).toBe(0);
      refused(await asMigratorDb("UPDATE display_restriction SET scope = 'no_display' WHERE rule_id = 'mask-store:m8-f'"));
      refused(await asMigratorDb("UPDATE display_restriction SET subject = 'm8-g' WHERE rule_id = 'mask-store:m8-f'"));
    });

    it('leaves rules outside the namespace alone, whatever they restrict', async () => {
      for (const [rule, level, subject, scope] of [
        ['m8-takedown', 'source', 'm8-shop', 'no_display'],
        ['Mask-Store:m8-shop', 'image', 'M8', 'no_share'],
        ['mask-store-m8', 'product', 'm8', 'no_mask'],
      ] as const) {
        expect((await insert(rule, level, subject, scope)).exitCode).toBe(0);
      }
    });
  });

  // 0005: the import's server-internal state. Runs and frames are history (append-only); the
  // bases and the pending figure items are the import's current state, rewritten as it decides.
  // 0007 (ADDR-1): display restrictions are data the coordinator READS. The writer's rules are the
  // table's CHECKs (catalog.proto DISPLAY RESTRICTIONS: four scopes, three levels, a subject neither
  // empty nor edged with white space); the app role may only read them.
  describe('0007_display_restriction for the application role', () => {
    const denied = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/42501|permission denied/i);
    };
    const refused = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/check constraint|violates/i);
    };
    const insert = (rule: string, level: string, subject: string, scope: string): Promise<ExecResult> =>
      asMigratorDb(`INSERT INTO display_restriction (rule_id, level, subject, scope) VALUES ('${rule}', '${level}', E'${subject}', '${scope}')`);

    it('takes a restriction at each level and scope from the writer, and lets the app read it', async () => {
      for (const [i, [level, scope]] of ([
        ['image', 'no_display'], ['product', 'owner_views_only'], ['source', 'no_share'], ['source', 'no_mask'],
      ] as const).entries()) {
        expect((await insert(`m7-ok-${i}`, level, 'amiami', scope)).exitCode).toBe(0);
      }
      const read = await asApp("SELECT rule_id, level, subject, scope FROM display_restriction WHERE rule_id LIKE 'm7-ok-%' ORDER BY rule_id");
      expect(read.exitCode).toBe(0);
      expect(read.stdout.trim().split('\n')).toEqual([
        'm7-ok-0|image|amiami|no_display',
        'm7-ok-1|product|amiami|owner_views_only',
        'm7-ok-2|source|amiami|no_share',
        'm7-ok-3|source|amiami|no_mask',
      ]);
    });

    it('refuses the app every write: restrictions are not the service\'s to change', async () => {
      denied(await asApp("INSERT INTO display_restriction (rule_id, level, subject, scope) VALUES ('m7-app', 'source', 'hlj', 'no_mask')"));
      denied(await asApp("UPDATE display_restriction SET scope = 'no_mask' WHERE false"));
      denied(await asApp('DELETE FROM display_restriction WHERE false'));
    });

    it.each([
      ['an unrecognised scope', 'image', 'x', 'no-share'],
      ['a scope in another case', 'image', 'x', 'No_display'],
      ['an unrecognised level', 'Image', 'x', 'no_display'],
      ['an empty subject', 'source', '', 'no_display'],
      ['a subject that begins with a space', 'source', ' hlj', 'no_display'],
      ['a subject that ends with a tab', 'source', 'hlj\\t', 'no_display'],
    ])('refuses %s', async (_label, level, subject, scope) => {
      refused(await insert(`m7-bad-${level}-${scope}-${subject.length}`, level, subject, scope));
    });

    it('keys a restriction by its rule id', async () => {
      expect((await insert('m7-dup', 'source', 'hlj', 'no_mask')).exitCode).toBe(0);
      const again = await insert('m7-dup', 'source', 'amiami', 'no_mask');
      expect(again.exitCode).not.toBe(0);
      expect(again.output).toMatch(/duplicate key/i);
    });
  });

  describe('0005_import for the application role', () => {
    const USER = '99999999-9999-4999-8999-999999999999';
    const HEAD = '5f0c2a9e-4b7d-4e21-9c3a-8d1e6f2b7a40';
    const V = '2026-10-07T00:00:00.000000Z#0000000001#00000000000000000000000000000000';
    const denied = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/42501|permission denied/i);
    };
    const checked = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/check constraint|violates/i);
    };
    let seq = '';

    beforeAll(async () => {
      await asMigratorDb(`INSERT INTO app_user (id) VALUES ('${USER}')`);
      const fed = await asApp(
        `INSERT INTO feed_event (user_id, facet_key, version, op, payload) VALUES ('${USER}', 'imp/mfc/import', '${V}', 'upsert', '{}') RETURNING seq`,
      );
      seq = fed.stdout.trim().split('\n')[0]!;
    });

    it('lets the app record an import and its frames once, and refuses UPDATE and DELETE on them', async () => {
      const run = await asApp(
        `INSERT INTO import_run (user_id, import_number, export_date, version, marker_seq) VALUES ('${USER}', 1, '2026-09-09', '${V}', ${seq})`,
      );
      expect(run.exitCode).toBe(0);
      expect((await asApp(`INSERT INTO import_frame (user_id, import_number, head_id, settled) VALUES ('${USER}', 1, '${HEAD}', true)`)).exitCode).toBe(0);
      denied(await asApp('UPDATE import_run SET export_date = export_date WHERE false'));
      denied(await asApp('DELETE FROM import_run WHERE false'));
      denied(await asApp('UPDATE import_frame SET head_id = head_id WHERE false'));
      denied(await asApp('DELETE FROM import_frame WHERE false'));
    });

    it('lets the app write, rewrite and drop the bases and the figure items', async () => {
      for (const sql of [
        `INSERT INTO import_row_base (user_id, mfc_id, head_id, kind, count, fields, import_number) VALUES ('${USER}', '119', '${HEAD}', 'owned', 2, '{"score":8}', 1)`,
        `UPDATE import_row_base SET count = 1 WHERE user_id = '${USER}'`,
        `DELETE FROM import_row_base WHERE user_id = '${USER}'`,
        `INSERT INTO import_copy_base (user_id, occ_id, head_id, kind) VALUES ('${USER}', '${HEAD}', '${HEAD}', 'out')`,
        `UPDATE import_copy_base SET kind = 'owned' WHERE user_id = '${USER}'`,
        `DELETE FROM import_copy_base WHERE user_id = '${USER}'`,
        `INSERT INTO import_field_base (user_id, head_id, field, value) VALUES ('${USER}', '${HEAD}', 'note', '"x"')`,
        `UPDATE import_field_base SET value = 'null' WHERE user_id = '${USER}'`,
        `DELETE FROM import_field_base WHERE user_id = '${USER}'`,
        `INSERT INTO import_figure_item (user_id, head_id, rev, raised_import, side, comps) VALUES ('${USER}', '${HEAD}', 'i1.ab', 1, '{}', '{}')`,
        `UPDATE import_figure_item SET rev = 'i2.cd' WHERE user_id = '${USER}'`,
        `DELETE FROM import_figure_item WHERE user_id = '${USER}'`,
      ]) {
        const run = await asApp(sql);
        expect([sql, run.exitCode]).toEqual([sql, 0]);
      }
    });

    it('holds the bases to the import vocabulary: canonical MFC ids, kinds, Counts 0 to 99, figure fields', async () => {
      const row = (id: string, kind: string, count: number) =>
        asApp(`INSERT INTO import_row_base (user_id, mfc_id, head_id, kind, count, fields, import_number) VALUES ('${USER}', '${id}', '${HEAD}', '${kind}', ${count}, '{}', 1)`);
      checked(await row('0119', 'owned', 1));
      checked(await row('x', 'owned', 1));
      checked(await row('119', 'former', 1));
      checked(await row('119', 'owned', 100));
      checked(await row('119', 'owned', -1));
      checked(await asApp(`INSERT INTO import_copy_base (user_id, occ_id, head_id, kind) VALUES ('${USER}', '${HEAD}', '${HEAD}', 'former')`));
      checked(await asApp(`INSERT INTO import_field_base (user_id, head_id, field, value) VALUES ('${USER}', '${HEAD}', 'tag', 'null')`));
      checked(
        await asApp(
          `INSERT INTO import_run (user_id, import_number, export_date, version, marker_seq) VALUES ('${USER}', 0, '2026-09-09', '${V}', ${seq})`,
        ),
      );
      checked(
        await asApp(
          `INSERT INTO import_run (user_id, import_number, export_date, version, marker_seq) VALUES ('${USER}', 2, '2026-09-09', '2026-10-07T00:00:00Z', ${seq})`,
        ),
      );
    });
  });

  // 0006: what a re-import and an answer keep beside 0005: which copies an import removed, the
  // copies a knowing keep kept against MFC's removal, and the latest export's rows for the report.
  describe('0006_import_reimport for the application role', () => {
    const USER = '99999999-9999-4999-8999-999999999999';
    const HEAD = '5f0c2a9e-4b7d-4e21-9c3a-8d1e6f2b7a40';
    const checked = (run: ExecResult): void => {
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/check constraint|violates/i);
    };

    it('lets the app mark a copy an import removed, keep a copy, and rewrite the latest export', async () => {
      for (const sql of [
        `INSERT INTO import_copy_base (user_id, occ_id, head_id, kind, import_removed) VALUES ('${USER}', '${HEAD}', '${HEAD}', 'out', true)`,
        `UPDATE import_copy_base SET import_removed = false WHERE user_id = '${USER}'`,
        `DELETE FROM import_copy_base WHERE user_id = '${USER}'`,
        `INSERT INTO import_kept_copy (user_id, occ_id, head_id, kind) VALUES ('${USER}', '${HEAD}', '${HEAD}', 'wished')`,
        `DELETE FROM import_kept_copy WHERE user_id = '${USER}'`,
        `INSERT INTO import_export_row (user_id, mfc_id, head_id, kind, count) VALUES ('${USER}', '119', '${HEAD}', 'owned', 0)`,
        `DELETE FROM import_export_row WHERE user_id = '${USER}'`,
      ]) {
        const run = await asApp(sql);
        expect([sql, run.exitCode]).toEqual([sql, 0]);
      }
      // A copy base written before 0006 is one no import removed.
      expect((await asApp(`INSERT INTO import_copy_base (user_id, occ_id, head_id, kind) VALUES ('${USER}', '${HEAD}', '${HEAD}', 'out') RETURNING import_removed`)).stdout.trim().split('\n')[0]).toBe('f');
    });

    it('lets the app record a frame with its figure as it stood before, a replayed late edit and a revision once, and refuses UPDATE and DELETE on the last two', async () => {
      const V = '2026-10-07T00:00:00.000000Z#0000000001#0123456789abcdef0123456789abcdef';
      const OTHER = '6f0c2a9e-4b7d-4e21-9c3a-8d1e6f2b7a41';
      for (const sql of [
        `INSERT INTO import_frame (user_id, import_number, head_id, settled, before) VALUES ('${USER}', 1, '${OTHER}', true, '{"rows": []}')`,
        `INSERT INTO import_late_edit (user_id, import_number, head_id, facet_key, version, op, payload) VALUES ('${USER}', 1, '${HEAD}', 'occ/${HEAD}/status', '${V}', 'upsert', '{}')`,
        `INSERT INTO import_revision (user_id, import_number, head_id, seq, before, after) SELECT '${USER}', 1, '${HEAD}', max(seq), '{}', '{}' FROM feed_event WHERE user_id = '${USER}'`,
      ]) {
        const run = await asApp(sql);
        expect([sql, run.exitCode]).toEqual([sql, 0]);
      }
      for (const sql of [
        'UPDATE import_late_edit SET payload = payload WHERE false',
        'DELETE FROM import_late_edit WHERE false',
        'UPDATE import_revision SET before = before WHERE false',
        'DELETE FROM import_revision WHERE false',
      ]) {
        const run = await asApp(sql);
        expect([sql, run.exitCode]).not.toEqual([sql, 0]);
        expect(run.output).toMatch(/42501|permission denied/i);
      }
      checked(await asApp(`INSERT INTO import_late_edit (user_id, import_number, head_id, facet_key, version, op, payload) VALUES ('${USER}', 1, '${HEAD}', 'k', 'v', 'upsert', '{}')`));
      checked(await asApp(`INSERT INTO import_late_edit (user_id, import_number, head_id, facet_key, version, op, payload) VALUES ('${USER}', 1, '${HEAD}', 'k', '${V}', 'delete', '{}')`));
      // Only an edit that stood is kept (a STALE answer is final), so no row says what replaced one.
      const replaced = await asApp(`INSERT INTO import_late_edit (user_id, import_number, head_id, facet_key, version, op, payload, overwritten_by) VALUES ('${USER}', 1, '${HEAD}', 'k3', '${V}', 'upsert', '{}', 1)`);
      expect(replaced.exitCode).not.toBe(0);
      expect(replaced.output).toMatch(/column "overwritten_by" .*does not exist/);
    });

    it('holds them to the import vocabulary: a kept copy is of a kind, an export row has a canonical id and a Count 0 to 99', async () => {
      checked(await asApp(`INSERT INTO import_kept_copy (user_id, occ_id, head_id, kind) VALUES ('${USER}', '${HEAD}', '${HEAD}', 'out')`));
      checked(await asApp(`INSERT INTO import_kept_copy (user_id, occ_id, head_id, kind) VALUES ('${USER}', '${HEAD}', '${HEAD}', 'former')`));
      const row = (id: string, kind: string, count: number) =>
        asApp(`INSERT INTO import_export_row (user_id, mfc_id, head_id, kind, count) VALUES ('${USER}', '${id}', '${HEAD}', '${kind}', ${count})`);
      checked(await row('0119', 'owned', 1));
      checked(await row('119', 'former', 1));
      checked(await row('119', 'owned', 100));
    });
  });

  it('refuses to run as a SUPERUSER', async () => {
    const run = await migrate({ PGUSER: 'postgres', PGPASSWORD: 'postgres' });
    expect(run.exitCode).toBe(2);
    expect(run.output).toMatch(/SUPERUSER/i);
  });

  it('refuses a maintenance database', async () => {
    const run = await migrate({ PGDATABASE: 'postgres' });
    expect(run.exitCode).toBe(2);
    expect(run.output).toMatch(/maintenance database/i);
  });

  it('refuses a directory holding a .sql file the NNNN_ glob would silently ignore', async () => {
    // The enumerate glob is [0-9][0-9][0-9][0-9]_*.sql. Without this refusal a
    // misnamed migration is not an error, it is INVISIBLE: the run reports
    // success while the schema is missing whatever that file created.
    await pg.exec([
      'sh',
      '-c',
      'rm -rf /tmp/misnamed && cp -r /repo/migrations /tmp/misnamed' +
        ' && cp /repo/migrations/0001_identity.sql /tmp/misnamed/0003a_suffix.sql' +
        ' && cp /repo/migrations/0001_identity.sql /tmp/misnamed/003_threedigit.sql',
    ]);

    const run = await migrate({}, '/tmp/misnamed');
    expect(run.exitCode).toBe(2);
    expect(run.output).toMatch(/SILENTLY IGNORED/i);
    expect(run.output).toMatch(/0003a_suffix\.sql|003_threedigit\.sql/);
  });

  it('still exits 0 on a correctly named directory', async () => {
    const run = await migrate();
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain('applied=0 skipped=16');
  });

  it('refuses the whole run when an applied migration has been edited on disk', async () => {
    await pg.exec([
      'sh',
      '-c',
      'rm -rf /tmp/tampered && cp -r /repo/migrations /tmp/tampered && echo -- tampered >> /tmp/tampered/0002_collection.sql',
    ]);
    const run = await migrate({}, '/tmp/tampered');
    expect(run.exitCode).toBe(4);
    expect(run.output).toMatch(/provenance/i);
  });
  // ── no-transaction files: CREATE INDEX CONCURRENTLY, statement by statement ──────────────────
  describe('a file headed "-- migrate: no-transaction"', () => {
    const NOTX_DB = 'fccoord_notx';
    const inNotx = (sql: string): Promise<ExecResult> => pg.exec(['psql', '-U', MIGRATOR, '-d', NOTX_DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
    const write = (dir: string, files: Record<string, string>): Promise<ExecResult> =>
      pg.exec(['sh', '-c', [`rm -rf ${dir} && mkdir -p ${dir}`, ...Object.entries(files).map(([f, body]) => `printf '%s' '${body}' > ${dir}/${f}`)].join(' && ')]);
    const T = 'CREATE TABLE t (k int);\n';
    const UNIQ = '-- migrate: no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS t_k_uniq ON t (k);\n';

    beforeAll(async () => {
      await asSuper(`CREATE DATABASE ${NOTX_DB} OWNER ${MIGRATOR}`);
    });

    it('is applied outside a transaction, and its ledger row is written only once the whole file stood', async () => {
      await write('/tmp/notx', { '0000_t.sql': T });
      expect((await migrate({ PGDATABASE: NOTX_DB }, '/tmp/notx')).exitCode).toBe(0);
      expect((await inNotx('INSERT INTO t VALUES (1), (1)')).exitCode).toBe(0);
      await write('/tmp/notx', { '0000_t.sql': T, '0001_uniq.sql': UNIQ });

      // The build fails on the duplicate and leaves an INVALID index behind, as CIC does.
      const failed = await migrate({ PGDATABASE: NOTX_DB }, '/tmp/notx');
      expect(failed.exitCode).not.toBe(0);
      expect(failed.output).toMatch(/could not create unique index/);
      expect((await inNotx("SELECT indisvalid FROM pg_index WHERE indexrelid = 't_k_uniq'::regclass")).stdout.trim()).toBe('f');
      expect((await inNotx("SELECT count(*) FROM schema_migrations WHERE filename = '0001_uniq.sql'")).stdout.trim()).toBe('0');

      // Re-run: IF NOT EXISTS steps over the invalid index, and the runner refuses to record it.
      const refused = await migrate({ PGDATABASE: NOTX_DB }, '/tmp/notx');
      expect(refused.exitCode).toBe(7);
      expect(refused.output).toMatch(/invalid index.*t_k_uniq.*DROP INDEX CONCURRENTLY/is);
      expect((await inNotx("SELECT count(*) FROM schema_migrations WHERE filename = '0001_uniq.sql'")).stdout.trim()).toBe('0');

      // The operator's undo: drop it, fix the data, re-run.
      expect((await inNotx('DROP INDEX CONCURRENTLY t_k_uniq')).exitCode).toBe(0);
      expect((await inNotx('DELETE FROM t')).exitCode).toBe(0);
      const done = await migrate({ PGDATABASE: NOTX_DB }, '/tmp/notx');
      expect(done.exitCode, done.output).toBe(0);
      expect(done.output).toContain('applied=1 skipped=1');
      expect((await inNotx("SELECT indisvalid FROM pg_index WHERE indexrelid = 't_k_uniq'::regclass")).stdout.trim()).toBe('t');
    });

    it('could not be applied without the header: CONCURRENTLY inside the runner\'s transaction fails whole', async () => {
      await write('/tmp/notx2', { '0000_t.sql': T, '0001_uniq.sql': '', '0002_bare.sql': 'CREATE INDEX CONCURRENTLY IF NOT EXISTS t_k_bare ON t (k);\n' });
      await pg.exec(['sh', '-c', 'cp /tmp/notx/0001_uniq.sql /tmp/notx2/0001_uniq.sql']);
      const run = await migrate({ PGDATABASE: NOTX_DB }, '/tmp/notx2');
      expect(run.exitCode).not.toBe(0);
      expect(run.output).toMatch(/cannot run inside a transaction block/);
    });

    it('runs its own sessions free of the database\'s statement_timeout, which 0009 sets to 30 s', async () => {
      expect((await inNotx(`ALTER DATABASE ${NOTX_DB} SET statement_timeout = '1s'`)).exitCode).toBe(0);
      expect((await inNotx('SELECT pg_sleep(1.5)')).output).toMatch(/statement timeout/);
      await write('/tmp/notx3', { '0000_t.sql': T, '0001_uniq.sql': '', '0003_slow.sql': 'SELECT pg_sleep(1.5);\n' });
      await pg.exec(['sh', '-c', 'cp /tmp/notx/0001_uniq.sql /tmp/notx3/0001_uniq.sql']);
      const run = await migrate({ PGDATABASE: NOTX_DB }, '/tmp/notx3');
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toContain('applied=1 skipped=2');
    });
  });
});
