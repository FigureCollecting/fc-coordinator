// coordinator.v1 ReportService: the app's error reports (fc-api-contract report.proto, ON THE
// SERVER). Mounted as one more service in the existing Connect registration, behind the same
// OIDC + DPoP edge, with three options of its own:
//   readMaxBytes 16 KiB    a maximal report encodes under 2 KB; a larger body, plain or after
//                          decompression, is RESOURCE_EXHAUSTED and never decoded.
//   jsonOptions            ignoreUnknownFields false: a JSON key the contract does not have is
//                          refused, not dropped unseen (Connect's default). Binary keeps an unknown
//                          field in $unknown, and validateSubmitRequest() refuses it.
//   requestGate            the limits (./limiter.ts), before the body is read.
// Then validateSubmitRequest() on every request, the repeat check, and one line.
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { ReportService, SubmitResponseSchema, validateSubmitRequest, type SubmitRequest, type SubmitResponse } from '@figurecollecting/fc-api-contract';
import { createReportLimiter, reportCallerOf, reportRequestGate, type ReportLimiter } from './limiter.js';
import { acceptedLine, INVALID_REPORT_MESSAGE, REJECTED_LINE, REPORT_LINE, rejectedLine } from './reportLog.js';
import { createReportSeen, type ReportSeen } from './seen.js';

export const REPORT_READ_MAX_BYTES = 16 * 1024;

/** Where ReportService writes a line: the app's logger in production (src/connect/register.ts). */
export type ReportLog = (level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void;

export interface ReportRoutesDeps {
  /** Where each line goes; without it, nowhere. */
  log?: ReportLog;
  /** The clock a report's minute is judged against and a repeat is timed by. */
  now?: () => number;
  /** The limits; one per process in production. */
  limiter?: ReportLimiter;
  /** The repeat window; one per process in production. */
  seen?: ReportSeen;
}

const noLog: ReportLog = () => {};

export function createReportRoutes(deps: ReportRoutesDeps = {}): (router: ConnectRouter) => void {
  const log = deps.log ?? noLog;
  const now = deps.now ?? Date.now;
  const limiter = deps.limiter ?? createReportLimiter();
  const seen = deps.seen ?? createReportSeen({ now });

  const submit = (req: SubmitRequest, ctx: HandlerContext): SubmitResponse => {
    // The gate has already refused a call with no caller; read through the same check.
    const { device } = reportCallerOf(ctx);
    const rule = validateSubmitRequest(req, now());
    if (rule !== null) {
      log('warn', rejectedLine(rule), REJECTED_LINE);
      throw new ConnectError(INVALID_REPORT_MESSAGE, Code.InvalidArgument);
    }
    // validateSubmitRequest() returned null, so the report is there and valid.
    const report = req.report!;
    // Per process: a restart or a second pod may log one repeat again (./seen.ts).
    if (seen.firstSighting(device, report.reportId)) log('info', acceptedLine(report), REPORT_LINE);
    return create(SubmitResponseSchema, {});
  };

  return (router) => {
    router.service(
      ReportService,
      { submit },
      {
        readMaxBytes: REPORT_READ_MAX_BYTES,
        jsonOptions: { ignoreUnknownFields: false },
        requestGate: reportRequestGate(limiter, log),
      },
    );
  };
}
