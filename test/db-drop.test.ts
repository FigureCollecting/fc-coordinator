// A backend that dies under a checked-out client (a CNPG switchover, a Postgres restart, a kill) must fail that
// client's work, never the process: node-postgres emits 'error' on the client, pg-pool takes its own idle listener
// off at checkout, and an 'error' nobody listens to ends Node.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCoordinatorPool } from '../src/db/pool.js';
import { transaction } from '../src/sync/store.js';
import { startSyncDatabase, SYNC_DB, type SyncDatabase } from './helpers/syncDatabase.js';

let db: SyncDatabase;
let pool: pg.Pool;

beforeAll(async () => {
  db = await startSyncDatabase();
  pool = createCoordinatorPool(
    { host: db.container.getHost(), port: db.container.getMappedPort(5432), user: 'coordinator', password: 'app-pw', database: SYNC_DB, max: 1 },
    {},
  );
}, 180_000);

afterAll(async () => {
  await pool?.end();
  await db?.close();
});

const pidOf = async (client: pg.PoolClient): Promise<number> => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

/** Ends `client`'s backend and waits until the client has seen it. */
async function kill(client: pg.PoolClient): Promise<void> {
  const ended = new Promise<void>((resolve) => client.once('end', resolve));
  await db.admin.query('SELECT pg_terminate_backend($1)', [await pidOf(client)]);
  await ended;
}

describe('a database connection dropped while it is checked out', () => {
  it('between two statements of a transaction: the next statement fails, the process lives, and the pool opens a new connection', async () => {
    const client = await pool.connect();
    let old: number;
    try {
      await client.query('BEGIN');
      old = await pidOf(client);
      await kill(client);
      await expect(client.query('SELECT 1')).rejects.toThrow();
    } finally {
      client.release();
    }
    const next = await pool.connect();
    expect(await pidOf(next)).not.toBe(old);
    next.release();
  });

  it("under a running statement of the app's own transaction(): it rejects, and the pool serves the next one", async () => {
    const work = transaction(pool, async (tx) => {
      const pid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const sleeping = tx.query('SELECT pg_sleep(30)');
      await Promise.all([sleeping, db.admin.query('SELECT pg_terminate_backend($1)', [pid])]);
    });
    await expect(work).rejects.toThrow(/terminat/i);
    expect((await pool.query<{ one: number }>('SELECT 1 AS one')).rows[0]!.one).toBe(1);
  });

  it('one listener per connection, however often it is checked out', async () => {
    const seen = new Set<number>();
    for (let i = 0; i < 20; i++) {
      const client = await pool.connect();
      seen.add(client.listenerCount('error'));
      client.release();
    }
    expect([...seen]).toEqual([1]);
  });
});
