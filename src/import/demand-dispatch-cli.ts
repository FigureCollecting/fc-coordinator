// The demand dispatch CronJob's entrypoint (`node dist/import/demand-dispatch-cli.js`): env in, exit
// code out, nothing else. Every decision is in ./demand-dispatch.ts, which is covered; this file is
// run for real by test/import/demand-dispatch.test.ts as a child process.
//
// env: SCRAPER_SERVICE_URL (required), DEMAND_PER_RUN (0 to 100, default 50), DATABASE_URL or PG* and PGSSLMODE
// as the API's (src/db/pool.ts), LOG_LEVEL, SERVICE_VERSION, OTEL_EXPORTER_OTLP_(TRACES_)ENDPOINT.
import { createCoordinatorPool } from '../db/pool.js';
import { createStructuredLogger } from '../platform/logger.js';
import { startTelemetry } from '../platform/telemetry.js';
import { runDispatch } from './demand-dispatch.js';

const SERVICE = 'fc-coordinator-demand';
const telemetry = startTelemetry({ serviceName: SERVICE });
const log = createStructuredLogger({ service: SERVICE, level: process.env['LOG_LEVEL'], version: telemetry.state.version });
// One connection: the run holds it for its advisory lock and stamps on it. The role's connection limit
// is shared with the API's pool.
const pool = createCoordinatorPool({ max: 1 });

const code = await runDispatch({ env: process.env, db: pool, log });
await pool.end();
await telemetry.shutdown();
process.exit(code);
