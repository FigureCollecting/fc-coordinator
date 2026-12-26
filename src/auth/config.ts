// ============================================================================
// Edge authentication configuration, resolved ONCE at boot and FAIL-CLOSED.
//
// Everything here is a deployment setting, never a code change — the same rule
// db/pool.ts follows for TLS. Four variables are REQUIRED and have no default,
// because every plausible default is wrong in a way that is hard to see:
//
//   OIDC_ISSUER / OIDC_AUDIENCE     an unpinned issuer or audience accepts a
//                                   token minted for a different application.
//                                   One or two issuers: see resolveIssuers.
//   OIDC_JWKS_URI                   guessing the path from the issuer works
//                                   until an Authentik release moves it, and
//                                   then fails at runtime rather than at boot.
//   COORDINATOR_PUBLIC_ORIGIN       the `htu` comparison MUST NOT come from the
//                                   Host header, which the caller controls: an
//                                   attacker who can set Host could otherwise
//                                   make any proof match any URL.
//
// TWO SETTINGS ARE DERIVED, NOT CONFIGURED:
//   jtiTtlMs = (proofMaxAge + clockSkew) * 1000 + 1000. The replay window must
//   cover the whole `iat` acceptance window; letting an operator set them
//   independently invites a configuration where an expiring jti still names an
//   acceptable proof. Deriving it removes the failure mode entirely.
//
//   THE + 1000 IS LOAD-BEARING, and it is the granularity mismatch between the
//   two rules. `iat` is a JWT numeric date and the check compares FLOORED
//   SECONDS, so a proof presented at the very start of second N by a client
//   whose clock runs the full accepted skew fast stays iat-valid until the end
//   of second N + maxAge + skew — up to 999 ms past the millisecond timer the
//   replay window prunes on. Without the extra second the jti is evicted while
//   the proof it names is still acceptable, and the SAME proof replays inside
//   that gap. Measured at 999 ms before the fix; zero after.
//
// ALGORITHMS ARE VALIDATED AGAINST AN ALLOWLIST at boot. A symmetric `alg` on
// the DPoP path would be catastrophic — the "public" JWK in the proof header
// would BE the verification key, so anyone could mint a proof for any key. That
// must fail at startup, loudly, not silently at the first request.
//
// THE ROUTE PREFIX LIVES HERE TOO, and it belongs beside the origin rather than
// with the listen settings, because the two are one value: `htu` is compared as
// COORDINATOR_PUBLIC_ORIGIN + the path THIS PROCESS RECEIVED. If the edge
// strips `/api` before forwarding, every client signs a proof for a path the
// server never sees and every request 401s naming nothing. Serving the prefix
// natively is what makes "no rewrite at the edge" a property of the code
// instead of a note in a runbook. See test/connect/prefix.test.ts.
// ============================================================================

import { idpPathsDisagree, resolveIdpPath, type IdpPath } from '../entitlements/index.js';
import { SIGN_IN_CHECK_MODES, type SignInCheckMode } from './signIn.js';

export type Env = Record<string, string | undefined>;

/** Asymmetric signature algorithms only. No HS*, no `none`, ever. */
const SUPPORTED_ALGORITHMS = new Set([
  'ES256', 'ES384', 'ES512',
  'PS256', 'PS384', 'PS512',
  'RS256', 'RS384', 'RS512',
  'EdDSA', 'Ed25519',
]);

/** The hostnames an http issuer may name: a local test issuer. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface AuthConfig {
  /** One or two exact `iss` values. Two only while the sign-in host is moving. */
  issuers: string[];
  audience: string;
  jwksUri: URL;
  /**
   * HOW that URI is reached: public https, the in-cluster mirror, or loopback
   * — and the headers the fetch must carry, which are not empty on the mirror.
   * `jwksUri` stays the dial target; this is everything else about the hop.
   */
  jwksPath: IdpPath;
  /** Scheme + host + port, exactly. The left-hand side of every `htu` check. */
  origin: string;
  oidcAlgorithms: string[];
  dpopAlgorithms: string[];
  proofMaxAgeSeconds: number;
  clockSkewSeconds: number;
  noncePeriodMs: number;
  jtiMaxEntries: number;
  /** DERIVED from proofMaxAgeSeconds + clockSkewSeconds. Never configured. */
  jtiTtlMs: number;
  deviceCacheTtlMs: number;
  requireNonce: boolean;
  /** What the check of the sign-in behind a token does with its result: signIn.ts. */
  signInCheck: SignInCheckMode;
}

function required(env: Env, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim() === '') {
    throw new Error(`${key} is required and has no safe default`);
  }
  return value.trim();
}

function positiveNumber(env: Env, key: string, fallback: number, options: { integer?: boolean; allowZero?: boolean } = {}): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  const floorOk = options.allowZero === true ? value >= 0 : value > 0;
  if (!Number.isFinite(value) || !floorOk || (options.integer === true && !Number.isInteger(value))) {
    throw new Error(`${key} must be a positive ${options.integer === true ? 'integer' : 'number'}, got '${raw}'`);
  }
  return value;
}

function algorithms(env: Env, key: string, fallback: string): string[] {
  const list = (env[key] ?? fallback)
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');

  if (list.length === 0) throw new Error(`${key} must name at least one algorithm`);
  for (const alg of list) {
    if (!SUPPORTED_ALGORITHMS.has(alg)) {
      throw new Error(
        `${key} contains unsupported algorithm '${alg}'; only asymmetric signature algorithms are accepted`,
      );
    }
  }
  return list;
}

function boolean(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw.trim() === 'true') return true;
  if (raw.trim() === 'false') return false;
  throw new Error(`${key} must be 'true' or 'false', got '${raw}'`);
}

/** SIGN_IN_CHECK. A misspelt value stops the start: read as anything else, it would switch the check off unseen. */
function signInCheckMode(env: Env): SignInCheckMode {
  const raw = env['SIGN_IN_CHECK']?.trim() ?? '';
  if (raw === '') return 'log';
  const mode = SIGN_IN_CHECK_MODES.find((known) => known === raw);
  if (mode === undefined) throw new Error(`SIGN_IN_CHECK must be one of ${SIGN_IN_CHECK_MODES.join(', ')}, got '${raw}'`);
  return mode;
}

/**
 * Where the service is mounted behind the public edge. `/api` in production
 * (https://figurecollecting.com/api), because D23(a) chose a same-origin path
 * prefix over a subdomain.
 *
 * The DEFAULT IS THE PRODUCTION VALUE, and unset is not the same as empty:
 *
 *   unset            -> `/api`, the shape the deployed edge forwards
 *   set to ''        -> the root, which is what a local `npm run dev` wants
 *
 * Conflating the two would leave no way to ask for the root at all, and
 * defaulting to the root would make "forgot to set the env" look like a working
 * service that answers 401 to every real client.
 */
export const DEFAULT_ROUTE_PREFIX = '/api';

/**
 * A prefix Fastify can mount and `htu` can compare against, or a thrown error.
 *
 * Every rule here exists because the value is CONCATENATED with a route path:
 * a missing leading slash or a trailing one produces `apicoordinator.v1…` or
 * `/api//coordinator.v1…`, both of which are routes no client will ever hit and
 * neither of which fails loudly at startup. A query or a fragment is worse than
 * useless — `normalizeHtu` strips both from the incoming path before comparing,
 * so a prefix carrying either could never match.
 */
export function validateRoutePrefix(raw: string, key = 'COORDINATOR_ROUTE_PREFIX'): string {
  const value = raw.trim();
  if (value === '') return '';
  if (!value.startsWith('/')) throw new Error(`${key} must start with '/', got '${raw}'`);
  if (value.endsWith('/')) throw new Error(`${key} must not end with '/', got '${raw}'`);
  if (/[?#]/.test(value)) throw new Error(`${key} must not contain a query or fragment, got '${raw}'`);
  if (value.includes('//')) throw new Error(`${key} must not contain an empty path segment, got '${raw}'`);
  if (/\s/.test(value)) throw new Error(`${key} must not contain whitespace, got '${raw}'`);
  return value;
}

/** The prefix this process serves under. See DEFAULT_ROUTE_PREFIX for unset vs empty. */
export function resolveRoutePrefix(env: Env = process.env): string {
  const raw = env.COORDINATOR_ROUTE_PREFIX;
  return raw === undefined ? DEFAULT_ROUTE_PREFIX : validateRoutePrefix(raw);
}

const MAX_ISSUERS = 2;

/**
 * OIDC_ISSUER: one exact issuer, or two separated by a comma. Authentik derives
 * `iss` from the request's host, so one provider reached on two public hosts
 * mints two issuers with the same keys; two is what a host move needs, no more.
 *
 * Each value is compared byte for byte with `iss`, so nothing is normalised and
 * a list is refused rather than repaired. Whitespace around the whole value is
 * trimmed only for a single issuer, as every other required setting does. The
 * errors name the element by position, never by value.
 */
function resolveIssuers(env: Env): string[] {
  const key = 'OIDC_ISSUER';
  const single = required(env, key);
  const issuers = single.includes(',') ? env[key]!.split(',') : [single];

  issuers.forEach((issuer, index) => {
    const name = `${key} element ${index + 1}`;
    if (issuer === '') throw new Error(`${name} is empty`);
    if (/\s/.test(issuer)) throw new Error(`${name} must not contain whitespace`);
    if (!URL.canParse(issuer)) throw new Error(`${name} must be an absolute URL`);
    const url = new URL(issuer);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
      throw new Error(`${name} must use https unless it is loopback`);
    }
    // The boot line prints the issuers.
    if (url.username !== '' || url.password !== '') throw new Error(`${name} must not carry credentials`);
  });
  if (new Set(issuers).size !== issuers.length) throw new Error(`${key} names the same issuer more than once`);
  if (issuers.length > MAX_ISSUERS) {
    throw new Error(`${key} must name at most ${MAX_ISSUERS} issuers, got ${issuers.length}`);
  }
  return issuers;
}

export function resolveAuthConfig(env: Env = process.env): AuthConfig {
  const issuers = resolveIssuers(env);
  const audience = required(env, 'OIDC_AUDIENCE');

  const jwksRaw = required(env, 'OIDC_JWKS_URI');
  let jwksUri: URL;
  try {
    jwksUri = new URL(jwksRaw);
  } catch {
    throw new Error(`OIDC_JWKS_URI must be an absolute URL, got '${jwksRaw}'`);
  }
  // HTTPS, except to loopback — which is how a local test issuer is reached and
  // is not a network hop anyone can sit on — and except to the in-cluster
  // Authentik mirror, where the hop inside the pod is cleartext BY DESIGN and
  // the Linkerd proxy is what puts mTLS on the wire. That third case is the
  // only relaxation, it makes IDP_PUBLIC_HOST mandatory, and the https refusal
  // for every other host is unchanged to the byte. The whole argument, and the
  // same rule applied to the token endpoint, is in entitlements/idpEndpoint.ts.
  const resolved = resolveIdpPath(jwksUri, { key: 'OIDC_JWKS_URI', env: env as NodeJS.ProcessEnv });
  if (!resolved.ok) throw new Error(resolved.reason);
  const jwksPath = resolved.path;

  // BOTH IdP HOPS MOVE TOGETHER, and this is the only boot-time resolver that
  // sees both settings. The token endpoint's own module fails SOFT by contract
  // — a mint it cannot make returns null and every entitlement check denies —
  // so a repoint that moved that half alone left a RUNNING pod redacting every
  // read, while the same mistake on this half crash-looped. Refusing the
  // mismatch here makes the two halves fail the same way. See
  // entitlements/idpEndpoint.ts for the argument and its cost.
  const disagreement = idpPathsDisagree(env as NodeJS.ProcessEnv);
  if (disagreement !== null) throw new Error(disagreement);

  const originRaw = required(env, 'COORDINATOR_PUBLIC_ORIGIN');
  let origin: URL;
  try {
    origin = new URL(originRaw);
  } catch {
    throw new Error(`COORDINATOR_PUBLIC_ORIGIN must be an absolute URL, got '${originRaw}'`);
  }
  if (origin.origin !== originRaw) {
    throw new Error(
      `COORDINATOR_PUBLIC_ORIGIN must be a bare origin with no path, query or trailing slash; got '${originRaw}'`,
    );
  }

  const proofMaxAgeSeconds = positiveNumber(env, 'DPOP_PROOF_MAX_AGE_SECONDS', 30);
  const clockSkewSeconds = positiveNumber(env, 'DPOP_CLOCK_SKEW_SECONDS', 5, { allowZero: true });

  return {
    issuers,
    audience,
    jwksUri,
    jwksPath,
    origin: origin.origin,
    oidcAlgorithms: algorithms(env, 'OIDC_ALGORITHMS', 'RS256,ES256,PS256'),
    dpopAlgorithms: algorithms(env, 'DPOP_ALGORITHMS', 'ES256,ES384,PS256,RS256'),
    proofMaxAgeSeconds,
    clockSkewSeconds,
    noncePeriodMs: positiveNumber(env, 'DPOP_NONCE_PERIOD_SECONDS', 300) * 1000,
    jtiMaxEntries: positiveNumber(env, 'DPOP_JTI_MAX_ENTRIES', 100_000, { integer: true }),
    // + 1000: see the header. Seconds-granularity iat vs ms-granularity eviction.
    jtiTtlMs: (proofMaxAgeSeconds + clockSkewSeconds) * 1000 + 1000,
    deviceCacheTtlMs: positiveNumber(env, 'DEVICE_CACHE_TTL_SECONDS', 5) * 1000,
    requireNonce: boolean(env, 'DPOP_REQUIRE_NONCE', true),
    signInCheck: signInCheckMode(env),
  };
}
