// Which report_ids a device has already sent (report.proto ON THE SERVER rule 3: a repeat is
// answered OK and logged once). A report stays valid for 16 days (minute: 15 days back, 1 ahead),
// so an id is kept 17 days, a day past the longest a repeat can still be valid.
//
// PER PROCESS, IN MEMORY, by decision: no table ties an account to its reports. A restart, or a
// second pod, forgets what this one saw, so it may log one repeat of a report a second time; so may
// the oldest id once the cap is reached. A second line for one report is the whole cost, and the
// limits still hold.
//
// Keyed on the DPoP-bound device id and the report_id: the app mints a report_id on the device that
// sends it, so a repeat comes from the same device. The key is never written to a line.
//
// The DPoP jti window (src/auth/replay.ts) is the same structure: insertion-ordered, one ttl, a
// hard cap with oldest-first eviction.
import { createJtiWindow } from '../auth/replay.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const REPORT_SEEN_TTL_MS = 17 * DAY_MS;
/** Above what the pod limit lets in over the ttl (600 an hour for 17 days = 244,800). */
export const REPORT_SEEN_MAX_ENTRIES = 250_000;

export interface ReportSeen {
  /** True the first time `device` sends `reportId` inside the window, false for a repeat. */
  firstSighting(device: string, reportId: string): boolean;
}

export interface ReportSeenOptions {
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

export function createReportSeen(options: ReportSeenOptions = {}): ReportSeen {
  const window = createJtiWindow({
    ttlMs: options.ttlMs ?? REPORT_SEEN_TTL_MS,
    maxEntries: options.maxEntries ?? REPORT_SEEN_MAX_ENTRIES,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  // A report_id has no ':' (report.proto: R and 8 Crockford base32 characters), so the key is unambiguous.
  return { firstSighting: (device, reportId) => window.check(`${device}:${reportId}`) === 'fresh' };
}
