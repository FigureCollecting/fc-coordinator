// The report limiter (report.proto ON THE SERVER, rule 2): a sliding window per device, per account
// and for the whole pod, checked in that order, counting only the calls it lets through.
import { createContextValues, createHandlerContext, Code, ConnectError } from '@connectrpc/connect';
import { ReportService } from '@figurecollecting/fc-api-contract';
import { describe, expect, it } from 'vitest';
import { kCallerDevice, kCallerSubject } from '../../src/connect/identity.js';
import { createReportLimiter, reportRequestGate, REPORT_LIMITS } from '../../src/report/limiter.js';
import { LIMITED_LINE } from '../../src/report/reportLog.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('createReportLimiter', () => {
  it('lets 10 calls an hour through for one device and names the device limit on the 11th', () => {
    let now = 0;
    const limiter = createReportLimiter({ now: () => now });
    for (let i = 0; i < 10; i += 1) expect(limiter.take('d1', 'a1')).toBeNull();
    expect(limiter.take('d1', 'a1')).toBe('device');
    now += HOUR;
    // Exactly an hour after the first call that call still counts; a millisecond later it does not.
    expect(limiter.take('d1', 'a1')).toBe('device');
    now += 1;
    expect(limiter.take('d1', 'a1')).toBeNull();
  });

  it('slides: calls spread over the hour leave room as each one ages out, never a fresh burst at a boundary', () => {
    let now = 0;
    const limiter = createReportLimiter({ now: () => now });
    for (let i = 0; i < 10; i += 1) {
      expect(limiter.take('d1', 'a1')).toBeNull();
      now += 6 * 60 * 1000;
    }
    // now = 60 min: the first call (at 0) is exactly an hour old and still counts.
    expect(limiter.take('d1', 'a1')).toBe('device');
    now += 1;
    expect(limiter.take('d1', 'a1')).toBeNull();
    expect(limiter.take('d1', 'a1')).toBe('device');
  });

  it('names the account limit on the 31st call in a day across devices', () => {
    let now = 0;
    const limiter = createReportLimiter({ now: () => now });
    for (let d = 0; d < 3; d += 1) for (let i = 0; i < 10; i += 1) expect(limiter.take(`d${d}`, 'a1')).toBeNull();
    expect(limiter.take('d3', 'a1')).toBe('account');
    now += DAY + 1;
    expect(limiter.take('d3', 'a1')).toBeNull();
  });

  it('names the global limit on the 601st call in an hour', () => {
    let now = 0;
    const limiter = createReportLimiter({ now: () => now });
    for (let i = 0; i < 600; i += 1) expect(limiter.take(`d${i}`, `a${i}`)).toBeNull();
    expect(limiter.take('dx', 'ax')).toBe('global');
    now += HOUR + 1;
    expect(limiter.take('dx', 'ax')).toBeNull();
  });

  it('checks device before account before global, and a refused call counts against nothing', () => {
    const limiter = createReportLimiter({ now: () => 0, limits: { device: { max: 1, windowMs: HOUR }, account: { max: 2, windowMs: DAY }, global: { max: 3, windowMs: HOUR } } });
    expect(limiter.take('d1', 'a1')).toBeNull();
    // Device full: refused as device, though nothing else is full; the account still has one slot.
    expect(limiter.take('d1', 'a1')).toBe('device');
    expect(limiter.take('d1', 'a1')).toBe('device');
    expect(limiter.take('d2', 'a1')).toBeNull();
    expect(limiter.take('d3', 'a1')).toBe('account');
    expect(limiter.take('d4', 'a2')).toBeNull();
    expect(limiter.take('d5', 'a3')).toBe('global');
  });

  it('names device, then account, before global, while global is full as well', () => {
    const limiter = createReportLimiter({ now: () => 0, limits: { device: { max: 1, windowMs: HOUR }, account: { max: 1, windowMs: DAY }, global: { max: 1, windowMs: HOUR } } });
    expect(limiter.take('d1', 'a1')).toBeNull();
    // All three are full now: the device is named first, then (another device) the account.
    expect(limiter.take('d1', 'a1')).toBe('device');
    expect(limiter.take('d2', 'a1')).toBe('account');
    expect(limiter.take('d3', 'a3')).toBe('global');
  });

  it('forgets a key whose calls have all aged out, so idle devices and accounts hold no memory', () => {
    let now = 0;
    const limiter = createReportLimiter({ now: () => now });
    for (let i = 0; i < 50; i += 1) limiter.take(`d${i}`, `a${i}`);
    expect(limiter.keys).toBe(100);
    now += DAY + 1;
    limiter.take('dz', 'az');
    expect(limiter.keys).toBe(2);
  });

  it('keeps a key with a call still inside its window when it sweeps', () => {
    let now = 0;
    const limiter = createReportLimiter({ now: () => now });
    limiter.take('d1', 'a1');
    now = DAY - 1;
    limiter.take('d2', 'a2');
    now = DAY + 1;
    // The sweep runs: d1 and a1 have aged out; d2 and a2 still hold a call, and d3 and a3 are new.
    limiter.take('d3', 'a3');
    expect(limiter.keys).toBe(4);
  });

  it('runs on the wall clock by default', () => {
    const limiter = createReportLimiter();
    expect(limiter.take('d1', 'a1')).toBeNull();
  });

  it('ships the production numbers', () => {
    expect(REPORT_LIMITS.device).toEqual({ max: 10, windowMs: HOUR });
    expect(REPORT_LIMITS.account).toEqual({ max: 30, windowMs: DAY });
    expect(REPORT_LIMITS.global).toEqual({ max: 600, windowMs: HOUR });
  });
});

describe('reportRequestGate', () => {
  const contextFor = (sub: string | null, device: string | null) =>
    createHandlerContext({
      service: ReportService,
      method: ReportService.method.submit,
      protocolName: 'connect',
      requestMethod: 'POST',
      url: 'https://api.test.invalid/coordinator.v1.ReportService/Submit',
      contextValues: createContextValues().set(kCallerSubject, sub).set(kCallerDevice, device),
    });

  it('refuses a caller with no account or no device as unauthenticated, writing nothing', () => {
    const written: unknown[] = [];
    const gate = reportRequestGate(createReportLimiter(), (...args) => written.push(args));
    for (const [sub, device] of [[null, 'd1'], ['a1', null], [null, null]] as const) {
      const err = (() => {
        try {
          gate(contextFor(sub, device));
          return undefined;
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(ConnectError);
      expect((err as ConnectError).code).toBe(Code.Unauthenticated);
    }
    expect(written).toEqual([]);
  });

  it('writes one limited line naming only the limit, and throws RESOURCE_EXHAUSTED', () => {
    const written: [string, Record<string, unknown>, string][] = [];
    const gate = reportRequestGate(
      createReportLimiter({ now: () => 0, limits: { device: { max: 1, windowMs: HOUR }, account: { max: 9, windowMs: DAY }, global: { max: 9, windowMs: HOUR } } }),
      (level, fields, message) => written.push([level, fields, message]),
    );
    gate(contextFor('a1', 'd1'));
    expect(written).toEqual([]);
    expect(() => gate(contextFor('a1', 'd1'))).toThrow(expect.objectContaining({ code: Code.ResourceExhausted }));
    expect(written).toEqual([['warn', { report_limit: 'device' }, LIMITED_LINE]]);
  });
});
