// ============================================================================
// Does the sign-in behind an access token still stand?
//
// A token is good by its signature until it expires, whatever happened since. So
// the sign-in server writes its verdict into every token it hands out, at each
// renewal too, and this module judges by it:
//
//   signin_ok          false: this sign-in has ended (left the group, say)
//   signin_not_before  every sign-in of the account before this second has ended
//   auth_time          when the person signed in; a renewal keeps it, so it names
//                      the sign-in and all copies of its tokens
//
// Two facts are kept (src/db/signIns.ts), so a later token cannot undo them: the
// newest signin_not_before seen per account (the FLOOR), and the sign-ins seen
// or told to be ended. Both are keyed by account, never by issuer: the server's
// two hosts mint two issuers for one account.
//
// THREE ANSWERS, and the app acts on the difference:
//   renew    the token is too old to rely on; a fresh one may well be good
//   ended    this sign-in is over, only a new one helps
//   paused   there is no answer (claims missing, keys or database unreachable);
//            nobody is signed out for that
//
// THE SETTING (SIGN_IN_CHECK): 'off' judges nothing and reads nothing. 'log'
// judges and keeps, and refuses only a sign-in ended by the app's own call.
// 'enforce' refuses on every ground.
// ============================================================================

export const SIGN_IN_CHECK_MODES = ['off', 'log', 'enforce'] as const;
export type SignInCheckMode = (typeof SIGN_IN_CHECK_MODES)[number];

/** Who said it ended: the app's call at sign-out, or the sign-in server's verdict. */
export type EndedBy = 'call' | 'verdict';

/** The two tables as a PORT, so the edge is testable without a container. */
export interface SignInStore {
  /** The account's floor (0: none) and whether this sign-in is known to have ended. */
  read(accountId: string, authTime: number): Promise<{ floor: number; ended: EndedBy | undefined }>;
  /** Move the floor forward to this second. Never back. */
  raiseFloor(accountId: string, notBefore: number): Promise<void>;
  end(accountId: string, authTime: number, by: EndedBy): Promise<void>;
  /**
   * As `end` by the call, for another sign-in than the caller's, `reportedBy`. False, and nothing kept, when that
   * one has already added MAX_REPORTS.
   */
  endEarlier(accountId: string, authTime: number, reportedBy: number): Promise<boolean>;
}

/**
 * How many sign-ins one sign-in may report as ended. An app reports the few sign-outs it made offline, right after
 * the next sign-in; this keeps a loop from filling the table. Per reporting sign-in and not per person: one that
 * has used up its reports must not keep the person's next sign-in from reporting.
 */
export const MAX_REPORTS = 20;

/** What the check reads of a verified token. The two claims are as they came: absent, or of any type. */
export interface SignInToken {
  sub: string;
  authTime: number;
  issuedAt: number;
  signInOk: unknown;
  signInNotBefore: unknown;
}

export type SignInAnswer = 'renew' | 'ended' | 'paused';

const ANSWERS = {
  ended_call: 'ended',
  ended_verdict: 'ended',
  before_floor: 'ended',
  verdict_false: 'ended',
  too_old: 'renew',
  claims_missing: 'paused',
  clock_ahead: 'paused',
  store_unavailable: 'paused',
} as const satisfies Record<string, SignInAnswer>;

/** The log's code for each outcome. It names a ground, never a value of the token. */
export type SignInCode = keyof typeof ANSWERS;

export interface SignInFault {
  code: SignInCode;
  answer: SignInAnswer;
  /** Whether the setting refuses the request for it, or only logs it. */
  refuse: boolean;
}

/** The oldest token accepted, in seconds since it was signed: everywhere but on the list below. */
export const MAX_AGE_SECONDS = 5 * 60;
/** The same for a person's own reading. The sign-in server's tokens may expire sooner. */
export const OWN_READING_MAX_AGE_SECONDS = 15 * 60;

/**
 * THE WRITTEN LIST for the longer limit, reviewed route by route: what a person reads of their own, and the
 * catalog, which holds nobody's data. No write, no import, no report, nothing about devices. A route that is
 * not here gets MAX_AGE_SECONDS, a new one included. Paths as registered, without the service's prefix.
 */
export const OWN_READING: ReadonlySet<string> = new Set([
  '/auth/session',
  '/coordinator.v1.SyncService/Delta',
  '/coordinator.v1.SyncService/Status',
  '/coordinator.v1.CatalogService/GetProducts',
  '/coordinator.v1.CatalogService/GetProductImages',
  '/coordinator.v1.CatalogService/SearchProducts',
  '/coordinator.v1.CompareService/Compare',
]);

/** How far the sign-in server's clock may run ahead of ours before its tokens' age means nothing. */
const CLOCK_AHEAD_SECONDS = 60;

/** A whole second at or after 1970, the only form a time is compared or stored in. */
export const isWholeSecond = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** How long after the sign-in itself a NEW device key may still be added. */
export const NEW_KEY_SIGN_IN_SECONDS = 10 * 60;

/**
 * Was the person themselves here just now? A device key is added by a person who has just signed in, not by a renewal:
 * auth_time stays the same when a token is renewed, however young that token is. A time that is missing, no whole
 * second or further ahead than a clock may be counts as too long ago.
 */
export function signedInJustNow(authTime: unknown, nowMs: number = Date.now()): boolean {
  if (!isWholeSecond(authTime)) return false;
  const age = Math.floor(nowMs / 1000) - authTime;
  return age <= NEW_KEY_SIGN_IN_SECONDS && age >= -CLOCK_AHEAD_SECONDS;
}

/**
 * How long a request waits for the store, all its statements together. The pool has no limit of its own on waiting
 * for a free connection, and long transactions can hold them all: without this the check would hold up requests that
 * need no connection themselves, in 'log' too.
 */
export const STORE_WAIT_MS = 2_000;

/**
 * What `work` gives, or undefined when it fails or is not done in time. It is not cancelled: it may still finish
 * later, which harms nothing here, since the store's writes only move forward and may come twice.
 */
async function inTime<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([work.catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface SignInCheckOptions {
  mode: SignInCheckMode;
  store: SignInStore;
  /** Default STORE_WAIT_MS. */
  storeWaitMs?: number;
  /** Milliseconds, as Date.now. */
  now?: () => number;
}

/** `path` is the registered route without the prefix; undefined when the request matched none. */
export type SignInCheck = (token: SignInToken, path: string | undefined) => Promise<SignInFault | undefined>;

export function createSignInCheck(options: SignInCheckOptions): SignInCheck {
  const { mode, store } = options;
  const now = options.now ?? Date.now;

  /** The first ground against the token. An end comes before a pause: it is final, and known. */
  const judge = async (token: SignInToken, path: string | undefined): Promise<SignInCode | undefined> => {
    const { sub, authTime, signInOk } = token;
    if (!isWholeSecond(authTime)) return 'claims_missing';
    const claimed = typeof signInOk === 'boolean' && isWholeSecond(token.signInNotBefore);
    // A stamp ahead of the token itself is a mistyped one. It ends every sign-in up to now, as it says, but as the
    // floor, which never moves back, it would refuse the person's new sign-ins even after it is corrected.
    const stamp = claimed ? Math.min(token.signInNotBefore as number, Math.floor(token.issuedAt)) : 0;

    /** What is known of this sign-in, after keeping what the token adds to it. */
    const learn = async (): Promise<{ floor: number; ended: EndedBy | undefined }> => {
      const before = await store.read(sub, authTime);
      if (before.ended === 'call') return before;
      if (stamp > before.floor) await store.raiseFloor(sub, stamp);
      if (before.ended === undefined && claimed && !signInOk) await store.end(sub, authTime, 'verdict');
      return before;
    };
    const known = await inTime(learn(), options.storeWaitMs ?? STORE_WAIT_MS);

    if (known?.ended !== undefined) return known.ended === 'call' ? 'ended_call' : 'ended_verdict';
    if (authTime < Math.max(stamp, known?.floor ?? 0)) return 'before_floor';
    if (claimed && !signInOk) return 'verdict_false';
    if (known === undefined) return 'store_unavailable';

    const age = Math.floor(now() / 1000) - token.issuedAt;
    if (age > (path !== undefined && OWN_READING.has(path) ? OWN_READING_MAX_AGE_SECONDS : MAX_AGE_SECONDS)) return 'too_old';
    if (age < -CLOCK_AHEAD_SECONDS) return 'clock_ahead';
    return claimed ? undefined : 'claims_missing';
  };

  return async (token, path) => {
    if (mode === 'off') return undefined;
    const code = await judge(token, path);
    if (code === undefined) return undefined;
    return { code, answer: ANSWERS[code], refuse: mode === 'enforce' || code === 'ended_call' };
  };
}

/** From here on a check is slow enough to be told, in whole milliseconds. */
export const SLOW_CHECK_MS = 250;

/** `work` as it is, its answer or its failure; and its time to `tell` when it was slow. Telling harms nobody. */
export async function tellIfSlow<T>(work: () => Promise<T>, tell: (ms: number) => void, clock: () => number = () => performance.now()): Promise<T> {
  const started = clock();
  try {
    return await work();
  } finally {
    const ms = Math.floor(clock() - started);
    if (ms >= SLOW_CHECK_MS) {
      try {
        tell(ms);
      } catch {
        // A line that cannot be written is no reason to fail a request.
      }
    }
  }
}
