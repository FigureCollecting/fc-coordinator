// IMPORT-FILL unit 1: send the MFC ids members asked for (mfc_demand, ./demand.ts) to the scraper's
// POST /ingest/scrape, which puts each on its paced queue at the default priority, WARM. Run by
// ./demand-dispatch-cli.ts as a CronJob of its own, never by the API.
//
// ONE RUN:
//   - Takes a session advisory lock; a run that finds it held sends nothing ('busy').
//   - Purges quota rows older than yesterday (every member's, not only the ones who import again).
//   - Picks at most DEMAND_PER_RUN pending rows by first_requested_on + 2 * priority, then id (U3-1):
//     an Owned id of day D ties a Wished id of day D - 4, so Wished waits behind newer Owned and
//     Ordered ids and never starves; the id, unrelated to members, interleaves them. Unit 1 sends
//     each id ONCE (a sent row is 'dispatched', never 'pending' again).
//   - Builds each URL from the fixed template and the id, and refuses any URL off DEMAND_URL_SHAPE
//     before it is sent (the second wall after 0011's CHECK).
//   - POSTs {url} only: no priority (WARM), no member credential, no member trace; the run is its own
//     root span, and nothing of a member's request reaches this process.
//   - A 2xx is stamped (dispatched_at, dispatches, state) only after it arrives. A 202 is the
//     scraper's acceptance, not proof the queue kept it.
//   - A 4xx (422 when no ruleset matches) or a redirect is counted and left unstamped; the run goes on.
//   - A 429, any 5xx (503 is an ingest the scraper has not configured), a connection failure or a
//     timeout STOPS the run, unstamped: it never hammers a scraper that is refusing work.
//   - Logs ONE line of counts, at warn when the run stopped early or the scraper refused any id. Never
//     an id, a URL or a member.
import { SpanStatusCode, trace } from '@opentelemetry/api';

/**
 * Ids per run when DEMAND_PER_RUN is unset. The mfc host clock sends one request every 7 to 9 s (about
 * 450 an hour) for every caller together, so demand adds queue depth, never rate. WARM goes ahead of the
 * COLD list drain, so each id sent displaces one of its sends: 25 an hour (600 a day) keeps most of that
 * drain. Raise it only after reading the real mfc sends per hour.
 */
export const DEFAULT_DEMAND_PER_RUN = 25;
/** The most DEMAND_PER_RUN may name: a typo cannot take the whole host budget. */
export const MAX_DEMAND_PER_RUN = 100;
/** How long one POST may take before the run stops. */
export const DEFAULT_DISPATCH_TIMEOUT_MS = 10_000;
/** The run's session advisory lock: migrate.sh's key ("fccoordi") plus one. Plus two is the daily top-up's (./demand-topup.ts TOPUP_LOCK_KEY). */
export const DISPATCH_LOCK_KEY = '7377849944825291882';
/** Every URL sent: the mfc item page, its id 1 to 16 digits with no leading zero, nothing after it. */
export const DEMAND_URL_SHAPE = /^https:\/\/myfigurecollection\.net\/item\/[1-9][0-9]{0,15}$/;

/** The one URL template a demand id becomes. */
export const demandUrl = (id: string): string => `https://myfigurecollection.net/item/${id}`;

export interface DispatchConfig {
  /** The scraper's POST /ingest/scrape. */
  scrapeUrl: string;
  perRun: number;
  timeoutMs: number;
}

export class DispatchConfigError extends Error {
  constructor(readonly setting: string) {
    super(`${setting} is not set to a usable value`);
    this.name = 'DispatchConfigError';
  }
}

type Env = Record<string, string | undefined>;

/** SCRAPER_SERVICE_URL (required: http(s), no credentials, query or fragment) and DEMAND_PER_RUN (0 to 100, default 25). */
export function dispatchConfig(env: Env): DispatchConfig {
  let base: URL;
  try {
    base = new URL((env['SCRAPER_SERVICE_URL'] ?? '').trim());
  } catch {
    throw new DispatchConfigError('SCRAPER_SERVICE_URL');
  }
  if (!['http:', 'https:'].includes(base.protocol) || base.username !== '' || base.password !== '' || base.search !== '' || base.hash !== '') {
    throw new DispatchConfigError('SCRAPER_SERVICE_URL');
  }
  const per = (env['DEMAND_PER_RUN'] ?? '').trim();
  if (per !== '' && !(/^[0-9]{1,3}$/.test(per) && Number(per) <= MAX_DEMAND_PER_RUN)) throw new DispatchConfigError('DEMAND_PER_RUN');
  return {
    scrapeUrl: `${base.origin}${base.pathname.replace(/\/+$/, '')}/ingest/scrape`,
    perRun: per === '' ? DEFAULT_DEMAND_PER_RUN : Number(per),
    timeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
  };
}

export interface DispatchCounts {
  selected: number;
  sent: number;
  /** 4xx (422: no ruleset) and redirects: left unstamped, the run went on. */
  refused: number;
  /** Rows whose URL failed DEMAND_URL_SHAPE: never sent. */
  off_shape: number;
  /** Why the run ended early, if it did. */
  stopped: 'none' | 'busy' | 'scraper_refused_run' | 'unreachable';
  /** Never-sent rows first asked for before yesterday, UTC (the FIFO fairness trigger). */
  waiting_before_yesterday: number;
  quota_rows_purged: number;
}

interface DbClient {
  query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
  release(): void;
}
export interface DispatchDb {
  connect(): Promise<DbClient>;
}

/** POST {url} to the scraper; the HTTP status, or a throw for a connection failure or timeout. */
export type ScrapePost = (config: DispatchConfig, url: string) => Promise<number>;

export const fetchScrapePost: ScrapePost = async (config, url) => {
  const res = await fetch(config.scrapeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
    redirect: 'manual',
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  await res.arrayBuffer();
  return res.status;
};

const PURGE = "DELETE FROM import_demand_quota WHERE day < (now() AT TIME ZONE 'UTC')::date - 1";
// THE PICK (U3-1, 0012's mfc_demand_pick_idx): pending rows by day plus twice the status class, then id.
export const PICK = "SELECT mfc_id FROM mfc_demand WHERE state = 'pending' ORDER BY first_requested_on + 2 * priority, mfc_id LIMIT $1";
// The stamp matches the pick (state = 'pending'), so a picked row is always stamped and never sent twice.
const STAMP = "UPDATE mfc_demand SET dispatched_at = now(), dispatches = dispatches + 1, state = 'dispatched' WHERE mfc_id = $1 AND state = 'pending'";
const WAITING = "SELECT count(*)::integer AS n FROM mfc_demand WHERE dispatches = 0 AND first_requested_on < (now() AT TIME ZONE 'UTC')::date - 1";

/** One dispatch run: see the head of this file. */
export async function dispatchDemand(db: DispatchDb, config: DispatchConfig, post: ScrapePost = fetchScrapePost): Promise<DispatchCounts> {
  const counts: DispatchCounts = { selected: 0, sent: 0, refused: 0, off_shape: 0, stopped: 'none', waiting_before_yesterday: 0, quota_rows_purged: 0 };
  const client = await db.connect();
  try {
    const [lock] = (await client.query<{ got: boolean }>('SELECT pg_try_advisory_lock($1) AS got', [DISPATCH_LOCK_KEY])).rows;
    if (lock?.got !== true) return { ...counts, stopped: 'busy' };
    try {
      counts.quota_rows_purged = (await client.query(PURGE)).rowCount ?? 0;
      const picked = config.perRun === 0 ? [] : (await client.query<{ mfc_id: string }>(PICK, [config.perRun])).rows.map((r) => r.mfc_id);
      counts.selected = picked.length;
      for (const id of picked) {
        const url = demandUrl(id);
        if (!DEMAND_URL_SHAPE.test(url)) {
          counts.off_shape += 1;
          continue;
        }
        let status: number;
        try {
          status = await post(config, url);
        } catch {
          counts.stopped = 'unreachable';
          break;
        }
        if (status >= 200 && status < 300) {
          await client.query(STAMP, [id]);
          counts.sent += 1;
        } else if (status === 429 || status >= 500) {
          counts.stopped = 'scraper_refused_run';
          break;
        } else {
          counts.refused += 1;
        }
      }
      counts.waiting_before_yesterday =(await client.query<{ n: number }>(WAITING)).rows[0]?.n ?? 0;
      return counts;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [DISPATCH_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

export interface DispatchLog {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/**
 * The CLI's body: read the settings, run once inside a root span of its own, log one line of counts.
 * Exit code: 0 for a run (a scraper that stopped it included: it is logged as a warning, and the next
 * hourly run tries again), 1 when the database failed, 2 for a bad setting (nothing was called).
 */
export async function runDispatch(options: { env: Env; db: DispatchDb; log: DispatchLog; post?: ScrapePost }): Promise<number> {
  const { log } = options;
  let config: DispatchConfig;
  try {
    config = dispatchConfig(options.env);
  } catch (err) {
    log.error({ event: 'demand.dispatch.config', setting: (err as DispatchConfigError).setting }, 'demand dispatch: bad setting');
    return 2;
  }
  return trace.getTracer('fc-coordinator/demand-dispatch').startActiveSpan('demand.dispatch', { root: true }, async (span) => {
    try {
      const counts = await dispatchDemand(options.db, config, options.post);
      span.setAttributes({ 'demand.selected': counts.selected, 'demand.sent': counts.sent, 'demand.stopped': counts.stopped });
      const line = { event: 'demand.dispatch', per_run: config.perRun, ...counts };
      // A refused id is a warning too: a wrong scraper path or a mesh 403 refuses every POST and the run goes on.
      if (counts.stopped === 'scraper_refused_run' || counts.stopped === 'unreachable') log.warn(line, 'demand dispatch stopped early');
      else if (counts.refused > 0) log.warn(line, 'demand dispatch run: the scraper refused some ids');
      else log.info(line, 'demand dispatch run');
      return 0;
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      // `sqlstate`, not `code`: the service logger redacts a key named code. It carries the database's
      // SQLSTATE, or Node's error code (ECONNREFUSED) when the connection itself failed.
      log.error({ event: 'demand.dispatch.failed', error: (err as Error).name, sqlstate: (err as { code?: unknown }).code }, 'demand dispatch failed');
      return 1;
    } finally {
      span.end();
    }
  });
}
