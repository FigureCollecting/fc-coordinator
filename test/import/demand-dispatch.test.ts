// IMPORT-FILL unit 1: the dispatch CLI sends pending mfc_demand ids to the scraper's POST /ingest/scrape,
// against a RECORDING fake scraper that answers what each test scripts, on a real migrated Postgres.
// The fake asserts the COUNT and SHAPE of what arrives, not merely that it was called. Never prod.
import { spawn } from 'node:child_process';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DEMAND_PER_RUN,
  DEMAND_URL_SHAPE,
  demandUrl,
  dispatchConfig,
  dispatchDemand,
  runDispatch,
  type DispatchConfig,
} from '../../src/import/demand-dispatch.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { startSyncDatabase, SYNC_DB, type SyncDatabase } from '../helpers/syncDatabase.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Received {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A scraper stand-in: records every request and answers the scripted status (202 when the script runs out). */
class FakeScraper {
  readonly received: Received[] = [];
  script: (number | 'hangup')[] = [];
  private server!: Server;
  url = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        this.received.push({ method: req.method!, path: req.url!, headers: req.headers, body });
        const next = this.script.shift() ?? 202;
        if (next === 'hangup') {
          req.socket.destroy();
          return;
        }
        res.writeHead(next, { 'content-type': 'application/json' }).end(JSON.stringify({ success: next < 300 }));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  reset(): void {
    this.received.length = 0;
    this.script = [];
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Every request was a POST of exactly {url} to /ingest/scrape, its url on the template; returns the urls. */
  posted(): string[] {
    return this.received.map((r) => {
      expect([r.method, r.path, r.headers['content-type']]).toEqual(['POST', '/ingest/scrape', 'application/json']);
      const body = JSON.parse(r.body) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(['url']);
      expect(body['url']).toMatch(/^https:\/\/myfigurecollection\.net\/item\/[1-9][0-9]{0,15}$/);
      // No member credential or identity travels with the dispatch.
      for (const h of ['authorization', 'cookie', 'dpop', 'x-user-id', 'baggage']) expect(r.headers[h]).toBeUndefined();
      return body['url'] as string;
    });
  }
}

let db: SyncDatabase;
const scraper = new FakeScraper();
const logs: Record<string, unknown>[] = [];
const log = {
  info: (obj: Record<string, unknown>) => logs.push({ level: 'info', ...obj }),
  warn: (obj: Record<string, unknown>) => logs.push({ level: 'warn', ...obj }),
  error: (obj: Record<string, unknown>) => logs.push({ level: 'error', ...obj }),
};

beforeAll(async () => {
  db = await startSyncDatabase();
  await scraper.start();
}, 240_000);

afterAll(async () => {
  await scraper.close();
  await db?.close();
});

beforeEach(async () => {
  scraper.reset();
  logs.length = 0;
  await db.admin.query('DELETE FROM mfc_demand');
});

const cfg = (over: Partial<DispatchConfig> = {}): DispatchConfig => ({ scrapeUrl: `${scraper.url}/ingest/scrape`, perRun: 50, timeoutMs: 2_000, ...over });

/** `n` pending rows asked for today, in id order (the pick's order inside one day); returns their ids. */
async function seed(n: number, from = 100): Promise<string[]> {
  const ids = Array.from({ length: n }, (_, i) => String(from + i));
  await db.admin.query('INSERT INTO mfc_demand (mfc_id) SELECT unnest($1::text[])', [ids]);
  return ids;
}

/** `n` pending rows whose age runs AGAINST id order: id from+i was first asked for i days ago. Returns them oldest first. */
async function seedAged(n: number, from = 100): Promise<string[]> {
  const ids = Array.from({ length: n }, (_, i) => String(from + i));
  await db.admin.query(
    "INSERT INTO mfc_demand (mfc_id, first_requested_on, last_requested_on) SELECT id, (now() AT TIME ZONE 'UTC')::date - (ord::integer - 1), (now() AT TIME ZONE 'UTC')::date FROM unnest($1::text[]) WITH ORDINALITY AS t(id, ord)",
    [ids],
  );
  return [...ids].reverse();
}

async function stamped(): Promise<string[]> {
  return (await db.admin.query<{ mfc_id: string }>("SELECT mfc_id FROM mfc_demand WHERE dispatches = 1 AND dispatched_at IS NOT NULL AND state = 'dispatched' ORDER BY mfc_id")).rows.map(
    (r) => r.mfc_id,
  );
}

const url = (id: string) => `https://myfigurecollection.net/item/${id}`;

describe('the dispatch URL', () => {
  it('is the fixed template plus the digits, and the shape check refuses every hostile id', () => {
    expect(demandUrl('123')).toBe('https://myfigurecollection.net/item/123');
    const hostile = ['123?_tb=item', '123#x', '0123', '1e5', '１２３', '-1', '12345678901234567', '123/../x', '%3F', '123\n', '', '123 ', '12/3'];
    for (const id of hostile) expect(DEMAND_URL_SHAPE.test(demandUrl(id)), JSON.stringify(id)).toBe(false);
    expect(DEMAND_URL_SHAPE.test('https://myfigurecollection.net/item/1234567890123456')).toBe(true);
    expect(DEMAND_URL_SHAPE.test('https://myfigurecollectionXnet/item/1')).toBe(false);
    expect(DEMAND_URL_SHAPE.test('http://myfigurecollection.net/item/1')).toBe(false);
  });
});

describe('dispatchConfig', () => {
  it('reads SCRAPER_SERVICE_URL and DEMAND_PER_RUN, the default 25 (premise P6: the mfc host clock)', () => {
    expect(DEFAULT_DEMAND_PER_RUN).toBe(25);
    expect(dispatchConfig({ SCRAPER_SERVICE_URL: 'http://scraper.test:3050' })).toEqual({
      scrapeUrl: 'http://scraper.test:3050/ingest/scrape',
      perRun: 25,
      timeoutMs: 10_000,
    });
    expect(dispatchConfig({ SCRAPER_SERVICE_URL: 'http://s:3050/', DEMAND_PER_RUN: ' 0 ' }).perRun).toBe(0);
    expect(dispatchConfig({ SCRAPER_SERVICE_URL: 'http://s:3050', DEMAND_PER_RUN: '100' }).perRun).toBe(100);
    expect(dispatchConfig({ SCRAPER_SERVICE_URL: 'http://s:3050', DEMAND_PER_RUN: '' }).perRun).toBe(25);
  });

  it('refuses a missing or odd scraper URL and a DEMAND_PER_RUN that is not 0 to 100', () => {
    for (const env of [
      {},
      { SCRAPER_SERVICE_URL: '' },
      { SCRAPER_SERVICE_URL: 'not a url' },
      { SCRAPER_SERVICE_URL: 'ftp://s:3050' },
      { SCRAPER_SERVICE_URL: 'http://s:3050?x=1' },
      { SCRAPER_SERVICE_URL: 'http://s:3050/#x' },
      { SCRAPER_SERVICE_URL: 'http://u:p@s:3050' },
      { SCRAPER_SERVICE_URL: 'http://:secret@s:3050' },
      { SCRAPER_SERVICE_URL: 'http://s:3050', DEMAND_PER_RUN: '101' },
      { SCRAPER_SERVICE_URL: 'http://s:3050', DEMAND_PER_RUN: '-1' },
      { SCRAPER_SERVICE_URL: 'http://s:3050', DEMAND_PER_RUN: '1e2' },
      { SCRAPER_SERVICE_URL: 'http://s:3050', DEMAND_PER_RUN: 'fifty' },
    ]) {
      expect(() => dispatchConfig(env), JSON.stringify(env)).toThrow(/SCRAPER_SERVICE_URL|DEMAND_PER_RUN/);
    }
  });
});

describe('dispatchDemand against a recording scraper', () => {
  it('sends at most DEMAND_PER_RUN, oldest first (not id order), each on the template, and stamps each after its 2xx', async () => {
    const ids = await seedAged(60);
    expect(ids[0]).toBe('159');
    const counts = await dispatchDemand(db.app, cfg());
    expect(scraper.posted()).toEqual(ids.slice(0, 50).map(url));
    expect(await stamped()).toEqual(ids.slice(0, 50).sort());
    expect(counts).toMatchObject({ selected: 50, sent: 50, refused: 0, stopped: 'none' });

    // The next run sends the other 10 and never an id twice.
    scraper.reset();
    const again = await dispatchDemand(db.app, cfg());
    expect(scraper.posted()).toEqual(ids.slice(50).map(url));
    expect(again).toMatchObject({ selected: 10, sent: 10 });
    scraper.reset();
    expect(await dispatchDemand(db.app, cfg())).toMatchObject({ selected: 0, sent: 0 });
    expect(scraper.received).toHaveLength(0);
  });

  it('DEMAND_PER_RUN 0 sends nothing', async () => {
    await seed(5);
    expect(await dispatchDemand(db.app, cfg({ perRun: 0 }))).toMatchObject({ selected: 0, sent: 0 });
    expect(scraper.received).toHaveLength(0);
    expect(await stamped()).toEqual([]);
  });

  it('a 422, another 4xx or a redirect is counted, not stamped (nor followed), and the run goes on', async () => {
    const ids = await seed(5);
    scraper.script = [202, 422, 400, 301, 202];
    const counts = await dispatchDemand(db.app, cfg());
    expect(scraper.posted()).toEqual(ids.map(url));
    expect(await stamped()).toEqual([ids[0], ids[4]]);
    expect(counts).toMatchObject({ selected: 5, sent: 2, refused: 3, stopped: 'none' });
  });

  it.each([500, 502, 503, 429])('stops at the first %i, unstamped, and sends nothing after it', async (status) => {
    const ids = await seed(5);
    scraper.script = [202, status, 202];
    const counts = await dispatchDemand(db.app, cfg());
    expect(scraper.posted()).toEqual(ids.slice(0, 2).map(url));
    expect(await stamped()).toEqual([ids[0]]);
    expect(counts).toMatchObject({ selected: 5, sent: 1, stopped: 'scraper_refused_run' });
  });

  it('stops at a connection failure, unstamped', async () => {
    const ids = await seed(3);
    scraper.script = ['hangup'];
    const counts = await dispatchDemand(db.app, cfg());
    expect(scraper.received).toHaveLength(1);
    expect(await stamped()).toEqual([]);
    expect(counts).toMatchObject({ selected: 3, sent: 0, stopped: 'unreachable' });
    expect(ids).toHaveLength(3);
  });

  it('stops at a scraper that does not answer in time', async () => {
    await seed(2);
    const counts = await dispatchDemand(db.app, cfg({ scrapeUrl: 'http://10.255.255.1:9/ingest/scrape', timeoutMs: 200 }));
    expect(counts).toMatchObject({ sent: 0, stopped: 'unreachable' });
  });

  it('a second run while one holds the dispatch lock sends nothing', async () => {
    await seed(3);
    const holder = await db.app.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', ['7377849944825291882']);
      expect(await dispatchDemand(db.app, cfg())).toMatchObject({ selected: 0, sent: 0, stopped: 'busy' });
      expect(scraper.received).toHaveLength(0);
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', ['7377849944825291882']);
      holder.release();
    }
  });

  it('never sends an id off the template, even one the database CHECK did not stop (the second wall)', async () => {
    const hostile = ['123?_tb=item', '123#x', '0123', '1e5', '１２３', '-1', '12345678901234567', '123/../x', '%3F', '123\n'];
    await db.admin.query('ALTER TABLE mfc_demand DROP CONSTRAINT mfc_demand_id_shape');
    try {
      await db.admin.query('INSERT INTO mfc_demand (mfc_id) SELECT unnest($1::text[])', [[...hostile, '777']]);
      const counts = await dispatchDemand(db.app, cfg());
      expect(scraper.posted()).toEqual([url('777')]);
      expect(counts).toMatchObject({ selected: 11, sent: 1, off_shape: 10 });
    } finally {
      await db.admin.query('DELETE FROM mfc_demand');
      await db.admin.query("ALTER TABLE mfc_demand ADD CONSTRAINT mfc_demand_id_shape CHECK (mfc_id ~ '^[1-9][0-9]{0,15}$')");
    }
  });

  it('purges quota rows older than yesterday and counts rows first asked for before yesterday', async () => {
    const user = '0b0b0b0b-0000-4000-8000-000000000001';
    await db.admin.query('INSERT INTO app_user (id) VALUES ($1) ON CONFLICT DO NOTHING', [user]);
    await db.admin.query(
      "INSERT INTO import_demand_quota (user_id, day, released) VALUES ($1, (now() AT TIME ZONE 'UTC')::date - 2, 5), ($1, (now() AT TIME ZONE 'UTC')::date - 1, 6), ($1, (now() AT TIME ZONE 'UTC')::date, 7)",
      [user],
    );
    await seed(3);
    await db.admin.query("UPDATE mfc_demand SET first_requested_on = (now() AT TIME ZONE 'UTC')::date - 2 WHERE mfc_id = '100'");
    await db.admin.query("UPDATE mfc_demand SET first_requested_on = (now() AT TIME ZONE 'UTC')::date - 1 WHERE mfc_id = '101'");
    const counts = await dispatchDemand(db.app, cfg({ perRun: 0 }));
    expect(counts).toMatchObject({ quota_rows_purged: 1, waiting_before_yesterday: 1 });
    const { rows } = await db.admin.query<{ released: number }>('SELECT released FROM import_demand_quota WHERE user_id = $1 ORDER BY day', [user]);
    expect(rows.map((r) => r.released)).toEqual([6, 7]);
  });
});

describe('runDispatch, the CLI body', () => {
  afterEach(() => {
    logs.length = 0;
  });

  it('logs one line of counts at info when every id was accepted, and exits 0', async () => {
    await seed(2);
    scraper.script = [202, 202];
    const code = await runDispatch({ env: { SCRAPER_SERVICE_URL: scraper.url }, db: db.app, log });
    expect(code).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: 'info', event: 'demand.dispatch', sent: 2, refused: 0, stopped: 'none' });
  });

  // DEMAND-WARN-REFUSED (U1 CHAL1 N4): a wrong SCRAPER_SERVICE_URL path or a mesh 403 refuses every POST
  // while the run goes on; at info, 25 refused POSTs an hour went unseen.
  it('warns with one line of counts, never an id, when the scraper refused any id, and exits 0', async () => {
    const ids = await seed(3, 4_242_000);
    scraper.script = [202, 422, 202];
    const code = await runDispatch({ env: { SCRAPER_SERVICE_URL: scraper.url, DEMAND_PER_RUN: '50' }, db: db.app, log });
    expect(code).toBe(0);
    expect(logs).toEqual([
      {
        level: 'warn',
        event: 'demand.dispatch',
        per_run: 50,
        selected: 3,
        sent: 2,
        refused: 1,
        off_shape: 0,
        stopped: 'none',
        waiting_before_yesterday: 0,
        quota_rows_purged: 0,
      },
    ]);
    expect(JSON.stringify(logs)).not.toMatch(new RegExp(ids.join('|')));
  });

  it('warns once with the counts when the scraper stops the run, and still exits 0', async () => {
    await seed(2);
    scraper.script = [503];
    const code = await runDispatch({ env: { SCRAPER_SERVICE_URL: scraper.url }, db: db.app, log });
    expect(code).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: 'warn', event: 'demand.dispatch', sent: 0, stopped: 'scraper_refused_run' });
  });

  it('a run that refused ids and was then stopped is one warn line with both counts', async () => {
    await seed(3);
    scraper.script = [404, 503];
    const code = await runDispatch({ env: { SCRAPER_SERVICE_URL: scraper.url }, db: db.app, log });
    expect(code).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: 'warn', event: 'demand.dispatch', sent: 0, refused: 1, stopped: 'scraper_refused_run' });
  });

  it('a bad setting exits 2 before any database or scraper call, and names the setting only', async () => {
    const code = await runDispatch({ env: { SCRAPER_SERVICE_URL: scraper.url, DEMAND_PER_RUN: 'lots' }, db: db.app, log });
    expect(code).toBe(2);
    expect(scraper.received).toHaveLength(0);
    expect(logs).toEqual([{ level: 'error', event: 'demand.dispatch.config', setting: 'DEMAND_PER_RUN' }]);
  });

  it('a database failure exits 1 with the error class, not its rows', async () => {
    const broken = { connect: () => Promise.reject(new Error('connect ECONNREFUSED')) } as unknown as Parameters<typeof runDispatch>[0]['db'];
    const code = await runDispatch({ env: { SCRAPER_SERVICE_URL: scraper.url }, db: broken, log });
    expect(code).toBe(1);
    expect(logs).toEqual([{ level: 'error', event: 'demand.dispatch.failed', error: 'Error' }]);
  });

  it("a database failure logs its SQLSTATE through the service's real logger, unredacted", async () => {
    const lines: string[] = [];
    const real = createStructuredLogger({ sink: (line) => lines.push(line) });
    await seed(1);
    await db.admin.query('REVOKE SELECT ON mfc_demand FROM coordinator');
    let code: number;
    try {
      code = await runDispatch({ env: { SCRAPER_SERVICE_URL: scraper.url }, db: db.app, log: real });
    } finally {
      await db.admin.query('GRANT SELECT ON mfc_demand TO coordinator');
    }
    expect(code).toBe(1);
    const failed = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === 'demand.dispatch.failed');
    expect(failed).toEqual([expect.objectContaining({ level: 'error', error: 'error', sqlstate: '42501' })]);
    expect(scraper.received).toHaveLength(0);
  });
});

describe('the CLI entrypoint, run as a process', () => {
  it('dispatches through its own pool and logs counts only, with no member trace on the POST', async () => {
    const ids = await seed(2, 5_151_000);
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/import/demand-dispatch-cli.ts'], {
      cwd: REPO,
      env: {
        PATH: process.env['PATH'],
        PGHOST: db.container.getHost(),
        PGPORT: String(db.container.getMappedPort(5432)),
        PGUSER: 'coordinator',
        PGPASSWORD: 'app-pw',
        PGDATABASE: SYNC_DB,
        SCRAPER_SERVICE_URL: scraper.url,
        DEMAND_PER_RUN: '50',
      },
    });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (out += c.toString('utf8')));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(code, out).toBe(0);
    expect(scraper.posted()).toEqual(ids.map(url));
    // Its own trace or none: the run starts it, nothing of a member's request reaches here.
    for (const r of scraper.received) expect(r.headers['tracestate']).toBeUndefined();
    const lines = out.trim().split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>);
    const run = lines.filter((l) => l['event'] === 'demand.dispatch');
    expect(run).toEqual([expect.objectContaining({ service: 'fc-coordinator-demand', selected: 2, sent: 2, stopped: 'none' })]);
    // The run's line carries the run's own root trace.
    expect(run[0]!['trace_id']).toMatch(/^[0-9a-f]{32}$/);
    expect(run[0]!['trace_id']).not.toBe('0'.repeat(32));
    for (const r of scraper.received) {
      const tp = r.headers['traceparent'];
      if (tp !== undefined) expect(tp).toContain(run[0]!['trace_id'] as string);
    }
    expect(out).not.toMatch(new RegExp(ids.join('|')));
    expect(await stamped()).toEqual(ids);
  });
});
