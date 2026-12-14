// The lines ReportService writes, and the one allow-list every field of them passes through
// (fc-api-contract README, Error reports: the log keys are frozen).
//
//   client.report           info, one per accepted report seen for the first time: the 13 values
//                           reportLogFields() builds from a report validateSubmitRequest()
//                           accepted. Never a print or a spread of the message.
//   client.report.rejected  warn, one per refused report: report_rule, the validator's rule id.
//   client.report.limited   warn, one per refused call: report_limit, which limit.
//
// NEVER on a line: the account (sub), the device id, the DPoP key or proof, the access token, or a
// byte of a refused report. The logger adds the request's trace (trace_id, span_id).
import { REPORT_LOG_KEYS, reportLogFields, type ClientReport, type ReportRule } from '@figurecollecting/fc-api-contract';

export const REPORT_LINE = 'client.report';
export const REJECTED_LINE = 'client.report.rejected';
export const LIMITED_LINE = 'client.report.limited';

/** The message of every refused report: the same for every rule, so it echoes nothing. */
export const INVALID_REPORT_MESSAGE = 'invalid report';

export type ReportLimit = 'device' | 'account' | 'global';

/** Every field a report line may carry: the contract's frozen keys. Any other is dropped. */
export const REPORT_LOG_FIELDS: ReadonlySet<string> = new Set<string>(REPORT_LOG_KEYS);

function allowListed(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => REPORT_LOG_FIELDS.has(key)));
}

/** The client.report fields of a report validateSubmitRequest() accepted. */
export function acceptedLine(report: ClientReport): Record<string, unknown> {
  return allowListed(reportLogFields(report));
}

/** The client.report.rejected fields: the rule id only. */
export function rejectedLine(rule: ReportRule): Record<string, unknown> {
  return allowListed({ report_rule: rule });
}

/** The client.report.limited fields: which limit only. */
export function limitedLine(limit: ReportLimit): Record<string, unknown> {
  return allowListed({ report_limit: limit });
}
