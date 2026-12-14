// The limits on error reports (fc-api-contract report.proto, ON THE SERVER rule 2): at most 10 an
// hour from one device, 30 a day from one account and 600 an hour from the whole pod. Past one, the
// call is answered RESOURCE_EXHAUSTED with one line naming which limit, and nothing else.
//
// IN Connect's requestGate, which runs after the edge has authenticated the caller and before the
// body is read, decompressed or decoded: a refused report costs no parsing. A 429 from a Fastify
// rate-limit plugin would instead reach a connect-web client as Unavailable, which the app reads as
// being offline.
//
// SLIDING windows, one log of call times per key: "10 an hour" holds over ANY hour, with no fresh
// burst at a window edge. Checked device, then account, then global; only a call let through is
// counted, so a device stuck at its limit does not use up its account's or the pod's. The keys are
// the account (sub) and the DPoP-bound device id, held in this process's memory only and never
// written to a line. One replica today, so the pod limits are the real limits.
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect';
import { kCallerDevice, kCallerSubject } from '../connect/identity.js';
import { LIMITED_LINE, limitedLine, type ReportLimit } from './reportLog.js';

const HOUR_MS = 60 * 60 * 1000;

export interface Window {
  max: number;
  windowMs: number;
}

export const REPORT_LIMITS: Readonly<Record<ReportLimit, Window>> = Object.freeze({
  device: { max: 10, windowMs: HOUR_MS },
  account: { max: 30, windowMs: 24 * HOUR_MS },
  global: { max: 600, windowMs: HOUR_MS },
});

export interface ReportLimiter {
  /** Counts one call and returns null, or returns the first limit it is past and counts nothing. */
  take(device: string, account: string): ReportLimit | null;
  /** How many device and account keys are held (idle ones are forgotten). */
  readonly keys: number;
}

export interface ReportLimiterOptions {
  now?: () => number;
  limits?: Readonly<Record<ReportLimit, Window>>;
}

/** The call times inside the window, oldest first; a call exactly windowMs old still counts. */
function live(log: number[], now: number, windowMs: number): number[] {
  let expired = 0;
  while (expired < log.length && now - log[expired]! > windowMs) expired += 1;
  if (expired > 0) log.splice(0, expired);
  return log;
}

export function createReportLimiter(options: ReportLimiterOptions = {}): ReportLimiter {
  const clock = options.now ?? Date.now;
  const limits = options.limits ?? REPORT_LIMITS;
  const devices = new Map<string, number[]>();
  const accounts = new Map<string, number[]>();
  const global: number[] = [];
  let swept = clock();

  /** Drop every key whose calls have all aged out; at most once per account window. */
  const sweep = (now: number) => {
    if (now - swept <= limits.account.windowMs) return;
    swept = now;
    for (const [map, window] of [
      [devices, limits.device],
      [accounts, limits.account],
    ] as const) {
      for (const [key, log] of map) if (live(log, now, window.windowMs).length === 0) map.delete(key);
    }
  };

  const logOf = (map: Map<string, number[]>, key: string, now: number, windowMs: number) => live(map.get(key) ?? [], now, windowMs);

  return {
    take(device, account) {
      const now = clock();
      sweep(now);
      const deviceLog = logOf(devices, device, now, limits.device.windowMs);
      if (deviceLog.length >= limits.device.max) return 'device';
      const accountLog = logOf(accounts, account, now, limits.account.windowMs);
      if (accountLog.length >= limits.account.max) return 'account';
      if (live(global, now, limits.global.windowMs).length >= limits.global.max) return 'global';
      deviceLog.push(now);
      accountLog.push(now);
      global.push(now);
      devices.set(device, deviceLog);
      accounts.set(account, accountLog);
      return null;
    },
    get keys() {
      return devices.size + accounts.size;
    },
  };
}

/** Where the gate writes its line: the app's logger in production. */
export type LimitLog = (level: 'warn', fields: Record<string, unknown>, message: string) => void;

/** The message of every limited answer; it names no limit and no caller. */
export const LIMITED_MESSAGE = 'too many reports';

/**
 * The account and device the edge bound to this call. The edge refuses a caller without them
 * first; this keeps a mis-wired app from counting or logging reports for nobody.
 */
export function reportCallerOf(ctx: HandlerContext): { account: string; device: string } {
  const account = ctx.values.get(kCallerSubject);
  const device = ctx.values.get(kCallerDevice);
  if (account === null || device === null) {
    throw new ConnectError('a report needs an authenticated, device-bound caller', Code.Unauthenticated);
  }
  return { account, device };
}

/** ReportService's requestGate: the caller the edge bound, then the limits. */
export function reportRequestGate(limiter: ReportLimiter, log: LimitLog): (ctx: HandlerContext) => void {
  return (ctx) => {
    const { account, device } = reportCallerOf(ctx);
    const limit = limiter.take(device, account);
    if (limit === null) return;
    log('warn', limitedLine(limit), LIMITED_LINE);
    throw new ConnectError(LIMITED_MESSAGE, Code.ResourceExhausted);
  };
}
