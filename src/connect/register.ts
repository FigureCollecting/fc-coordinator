// ============================================================================
// Mounting the Connect surface on Fastify.
//
// CONNECT-WEB OVER PLAIN HTTPS, NO PROXY (plan §A.2). The client hop speaks the
// Connect protocol over ordinary HTTP, so fc-mobile needs no gRPC-Web proxy and
// the coordinator needs no second listener — the same Fastify instance that
// serves /healthz serves coordinator.v1. The MESH hop is the other half and
// lives in src/spine/spineReadClient.ts: gRPC over h2c, mTLS from Linkerd.
//
// ONE FILE SO app.ts STAYS SMALL. Everything the Connect surface needs —
// the plugin, the routes, the server-side traceparent interceptor and the
// identity bridge — is assembled here, and app.ts adds one optional field and
// one call.
// ============================================================================
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify';
import type { FastifyInstance } from 'fastify';
import {
  initEntitlementSigning,
  initOpenFgaAuth,
  initOpenFgaTransport,
  setEntitlementAuditSink,
} from '../entitlements/index.js';
import { createImportHooks } from '../import/answers.js';
import { demandDailyQuota } from '../import/demand.js';
import { resolveImportOccKey } from '../import/occ.js';
import { createImportRoutes, type ImportRoutesDeps } from '../import/service.js';
import { createCurationRoutes, type CurationRoutesDeps } from '../curation/service.js';
import { createReportRoutes, type ReportRoutesDeps } from '../report/service.js';
import { createSpineCurationClientFromEnv } from '../spine/spineCurationClient.js';
import { createSpineReadClientFromEnv } from '../spine/spineReadClient.js';
import { createSyncRoutes, MAX_REQUEST_BYTES, type SyncRoutesDeps } from '../sync/service.js';
import type { SyncPool } from '../sync/store.js';
import { createCatalogRoutes, resolveImageTiers, resolveMediaBaseUrl, spineHeadResolver, type CatalogRoutesDeps } from './catalog.js';
import { createDbDisplayRestrictionSource } from '../display/source.js';
import { createCompareRoutes, type CompareRoutesDeps } from './compare.js';
import {
  decoratorDeviceResolver,
  decoratorIdentityResolver,
  identityContextValues,
  type DeviceResolver,
  type IdentityResolver,
} from './identity.js';
import { traceparentServerInterceptor } from './interceptors.js';

export interface ConnectOptions extends CompareRoutesDeps {
  /**
   * How the caller's Authentik uuid is established. Defaults to reading the
   * decorator the OIDC + DPoP plugin sets; tests inject a fake. See
   * ./identity.ts for why this is a seam and not a lookup.
   */
  resolveIdentity?: IdentityResolver;
  /** How the caller's DPoP-bound device is established. Defaults to the edge's decorator. */
  resolveDevice?: DeviceResolver;
  /** Serve coordinator.v1 SyncService beside Compare, on the same guard and interceptors. */
  sync?: SyncRoutesDeps;
  /** Serve coordinator.v1 CatalogService beside Compare, on the same guard and interceptors. */
  catalog?: CatalogRoutesDeps;
  /** Serve coordinator.v1 ImportService beside Compare, on the same guard and interceptors. */
  import?: ImportRoutesDeps;
  /** Serve coordinator.v1 ReportService beside Compare, on the same guard and interceptors, with its own limits. */
  report?: ReportRoutesDeps;
  /** Serve coordinator.v1 CurationService beside Compare, on the same guard and interceptors, with its own gate. */
  curation?: CurationRoutesDeps;
  /**
   * Load the entitlement signing key at registration and log whether minting is
   * on, and name which OpenFGA credential path is configured. Default true: a
   * missing Secret should be visible at start rather than discovered by a user
   * whose numbers quietly vanished. The key loads lazily on first mint either
   * way, and the token is minted on first Check, so turning this off changes
   * only the boot lines.
   *
   * BOTH LINES, because they answer one question between them — can this
   * process ask the authorization question, and can it sign the answer? A
   * ten-minute OpenFGA token that was never configured fails exactly the way a
   * missing signing key does: a normal 200 with the magnitudes gone.
   */
  initSigning?: boolean;
  /**
   * Mount the Connect surface under this path, so it is served NATIVELY at the
   * public URL and the edge rewrites nothing. See src/auth/config.ts for why
   * that is a requirement and not a preference.
   *
   * VERIFIED AGAINST THE PLUGIN'S SOURCE, because the obvious worry is real for
   * other plugins: `fastifyConnectPlugin` is a plain plugin function, NOT
   * wrapped in `fastify-plugin`, so `app.register` gives it an encapsulated
   * context and Fastify applies the prefix to the `instance.all(requestPath)`
   * calls it makes. Its own `addNoopContentTypeParsers` stays scoped to that
   * context, which its comment already relies on, and the handler still writes
   * through `reply.raw` — so `onSend` hooks still do not run on Connect
   * responses and `onRequest` hooks, which is what the auth guard and the trace
   * hook use, still do. A prefix changes none of that.
   */
  routePrefix?: string;
}

/**
 * The surface the process serves: Compare, Catalog and Import on the env's spine (null =
 * degraded), Sync and Import on the pool, Sync replaying or holding a late edit to an imported figure. ONE
 * spine client for all three, so they ride one HTTP/2 connection through the mesh. Here rather
 * than in server.ts, which is outside coverage, so dropping a service fails a test.
 */
export function productionConnectOptions(pool: SyncPool, env: NodeJS.ProcessEnv = process.env): ConnectOptions {
  const spineRead = createSpineReadClientFromEnv(env);
  return {
    spineRead,
    // Sync holds or replays a late edit by the import's policy (ImportHooks.late), with the import's key.
    sync: { db: pool },
    // Display restrictions are rows of display_restriction (migration 0007), product subjects
    // resolved to their heads through the same spine client.
    catalog: {
      spineRead,
      mediaBaseUrl: resolveMediaBaseUrl(env),
      imageTiers: resolveImageTiers(env),
      restrictions: createDbDisplayRestrictionSource({ db: pool, resolveHeads: spineHeadResolver(spineRead) }),
    },
    // DEMAND_DAILY_QUOTA is read here, at boot: a bad value stops the process before listen.
    import: { db: pool, spineRead, occIdKey: resolveImportOccKey(env), demandQuota: demandDailyQuota(env) },
    // The app's error reports: limits and the repeat window in this process's memory, nothing in the pool.
    report: {},
    // A corrected height: the spine's own listener for it (SPINE_CURATION_URL), the card from the shared read client.
    curation: { spineCuration: createSpineCurationClientFromEnv(env), spineRead },
  };
}

export function registerConnect(app: FastifyInstance, options: ConnectOptions): void {
  // THE HOST'S HALF OF THE AUDIT SEAM. The portable module cannot import this
  // app's logger and stay portable, so it exposes a sink and falls back to the
  // console; here is where it stops being a fallback. `app.log` is the same
  // logger every other line goes through, so the decision arrives tagged with
  // the trace of the request it belonged to — which is the difference between a
  // record and a pile of lines.
  //
  // INFO, not debug: this is an audit trail, and one that a log level can turn
  // off in production is not one. And the LOG, never a span: the subject is on
  // this line deliberately and must never reach the collector. See the seam's
  // comment in src/entitlements/grants.ts.
  setEntitlementAuditSink((event) => {
    app.log.info(event, 'entitlement decision');
  });

  if (options.initSigning !== false) {
    initEntitlementSigning();
    initOpenFgaAuth();
    // WHICH CREDENTIAL, then WHICH WIRE. The line above says how the Check
    // authenticates; this one says what carries it, and it THROWS if the
    // manifest still names the retired HTTP endpoint. Boot is the right place
    // to fail: a pod that will deny every read is better stopped than started.
    initOpenFgaTransport();
  }

  const resolveIdentity = options.resolveIdentity ?? decoratorIdentityResolver();
  const resolveDevice = options.resolveDevice ?? decoratorDeviceResolver();
  const compareRoutes = createCompareRoutes(options);
  // The import's answers ride Push with the import's own key: one key mints and finds every copy. The
  // import's spine client tells an answer what a placeholder's id resolves to now.
  const imports = options.import === undefined ? undefined : createImportHooks(options.import.occIdKey, options.import.spineRead, options.import.now, (level, fields, message) => app.log[level](fields, message));
  // Each Push's sync.push line goes to the app's logger, with the trace of the request it answered.
  const syncRoutes =
    options.sync === undefined
      ? undefined
      : createSyncRoutes({
          ...(imports !== undefined ? { imports } : {}),
          log: (level, fields, message) => app.log[level](fields, message),
          ...options.sync,
        });
  // A display denial is logged on the app's logger, with the trace of the request it belonged to:
  // info with its rules when something was withheld, debug when nothing was (catalog.proto).
  const catalogRoutes =
    options.catalog === undefined
      ? undefined
      : createCatalogRoutes({
          displayLog: (level, event, message) => app.log[level](event, message),
          // A versioned GetProductImages call's counts (LIST VERSIONS): never a head id or a version.
          listLog: (event, message) => app.log.info(event, message),
          // A failed known-ids write: counts and cause only (../import/known.ts).
          knownLog: (fields, message) => app.log.warn(fields, message),
          // A page's malformed price headlines: counts and a field name only (./priceHeadline.ts).
          headlineLog: (event, message) => app.log.warn(event, message),
          // Where the import serves placeholders, GetProducts records what it maps them to (INV-K).
          ...(options.import !== undefined ? { known: options.import.db } : {}),
          ...options.catalog,
        });
  // An import's unexpected failure is logged by its cause on the app's logger (COORD-500-CAUSE).
  const importRoutes =
    options.import === undefined ? undefined : createImportRoutes({ log: (level, fields, message) => app.log[level](fields, message), ...options.import });
  // Each report's line goes to the app's logger, with the trace of the request that carried it.
  const reportRoutes =
    options.report === undefined
      ? undefined
      : createReportRoutes({ log: (level, fields, message) => app.log[level](fields, message), ...options.report });
  // One line per correction, without the person, on the app's logger with the trace of its request.
  const curationRoutes =
    options.curation === undefined
      ? undefined
      : createCurationRoutes({ log: (level, fields, message) => app.log[level](fields, message), ...options.curation });

  void app.register(fastifyConnectPlugin, {
    // `prefix` is read by Fastify's register, not by the plugin, which ignores
    // the extra key. An empty string means no prefix.
    prefix: options.routePrefix ?? '',
    routes: (router) => {
      compareRoutes(router);
      syncRoutes?.(router);
      catalogRoutes?.(router);
      importRoutes?.(router);
      // Its own readMaxBytes, jsonOptions and requestGate override the ones below for it alone.
      reportRoutes?.(router);
      // Likewise.
      curationRoutes?.(router);
    },
    // §A.5 rule 3, inbound half: continue the caller's trace and be a span in
    // it, so every log line the handler writes carries the trace tag and the
    // outbound hop names this service as its parent.
    interceptors: [traceparentServerInterceptor()],
    contextValues: identityContextValues(resolveIdentity, resolveDevice),
    // The largest Push, sized in ../sync/service.ts; any larger body is RESOURCE_EXHAUSTED unread.
    readMaxBytes: MAX_REQUEST_BYTES,
  });
}
