// The logger's redaction (fc-shared, with this service's DPoP keys) leaves every value of an
// accepted report's line as reportLogFields() built it: the frames JSON with 7-digit positions,
// a report_id of one letter and seven digits, a sha- build id and a full list of trace ids. A mask
// that rewrote one of them would break the join to the request a report names.
import { create } from '@bufbuild/protobuf';
import { ClientReportSchema, ReportConnectCode, ReportDevice, ReportErrorClass, ReportKind, ReportRoute, reportLogFields } from '@figurecollecting/fc-api-contract';
import { describe, expect, it } from 'vitest';
import { createStructuredLogger } from '../../src/platform/logger.js';

function maximalReport() {
  return create(ClientReportSchema, {
    reportId: 'R1234567A',
    kind: ReportKind.RPC,
    errorClass: ReportErrorClass.CONNECT_ERROR,
    connectCode: ReportConnectCode.INTERNAL,
    httpStatus: 500,
    route: ReportRoute.FIGURE,
    frames: Array.from({ length: 10 }, (_, i) => ({ asset: `assets/useFigureDetailsPanel${i}-Ab_d-F9x.js`, line: 9_999_999 - i, col: 1_234_567 + i })),
    traces: Array.from({ length: 8 }, (_, i) => `4bf92f3577b34da6a3ce929d0e0e47${String(30 + i)}`),
    buildId: 'sha-e774239-next',
    online: true,
    device: ReportDevice.ANDROID_CHROME,
    minute: 29_954_160,
    repeats: 999,
  });
}

describe('report line values through the logger', () => {
  it('leaves every field of reportLogFields() byte-equal on the written line', () => {
    const lines: string[] = [];
    const log = createStructuredLogger({ sink: (line) => lines.push(line) });
    const fields = reportLogFields(maximalReport());
    log.info({ event: 'client.report', ...fields }, 'client.report');
    expect(lines).toHaveLength(1);
    const written = JSON.parse(lines[0]!) as Record<string, unknown>;
    for (const [key, value] of Object.entries(fields)) expect(written[key], key).toStrictEqual(value);
  });

  it('does redact on that same logger: a URL query in a report-shaped key is rewritten (the check above has teeth)', () => {
    const lines: string[] = [];
    const log = createStructuredLogger({ sink: (line) => lines.push(line) });
    const frames = JSON.stringify([{ asset: 'https://fc.example/assets/index-CytBImef.js?q=rem', line: 1, col: 1 }]);
    log.info({ event: 'client.report', report_frames: frames }, 'client.report');
    expect((JSON.parse(lines[0]!) as Record<string, unknown>)['report_frames']).not.toBe(frames);
  });
});
