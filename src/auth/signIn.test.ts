// The rules one by one, on an injected clock. That they stand before every route is test/sign-in-check.test.ts's.
import { describe, expect, it, vi } from 'vitest';
import { memorySignIns } from '../../test/helpers/auth.js';
import { MAX_AGE_SECONDS, OWN_READING, OWN_READING_MAX_AGE_SECONDS, SLOW_CHECK_MS, STORE_WAIT_MS, createSignInCheck, isWholeSecond, signedInJustNow, tellIfSlow, type SignInCheckMode, type SignInStore, type SignInToken } from './signIn.js';

const SUB = '7f3a1c62-9d44-4e51-8b0a-2c6d5e1f9a33';
const NOW = 1_798_000_000;
const T0 = NOW - 10_000;
const token = (over: Partial<SignInToken> = {}): SignInToken => ({ sub: SUB, authTime: T0, issuedAt: NOW, signInOk: true, signInNotBefore: 0, ...over });

function setup(mode: SignInCheckMode = 'enforce', nowMs = NOW * 1000) {
  const store = memorySignIns();
  const check = createSignInCheck({ mode, store, now: () => nowMs });
  return { store, code: async (t: SignInToken, path?: string) => (await check(t, path))?.code, check };
}

describe('the floor', () => {
  it('refuses an older sign-in and takes one of the very second of the stamp', async () => {
    const { code } = setup();
    expect(await code(token({ signInNotBefore: T0 }))).toBeUndefined();
    expect(await code(token({ authTime: T0 - 1 }))).toBe('before_floor');
    expect(await code(token())).toBeUndefined();
  });

  it('holds against a token whose own stamp is older', async () => {
    const { code } = setup();
    expect(await code(token({ authTime: T0 + 50, signInNotBefore: T0 + 50 }))).toBeUndefined();
    expect(await code(token({ authTime: T0 + 49, signInNotBefore: T0 + 10 }))).toBe('before_floor');
  });

  it('moves forward only, and is written only when it moves', async () => {
    const { store, code } = setup();
    for (const stamp of [T0 - 50, T0 - 50, T0 - 90, 0, T0 - 40]) await code(token({ signInNotBefore: stamp }));
    expect(store.floors.get(SUB)).toBe(T0 - 40);
    expect(store.calls.filter((c) => c === 'raiseFloor')).toHaveLength(2);
  });

  it('learns from an ended sign-in too, and holds a token to its own stamp', async () => {
    const { store, code } = setup();
    expect(await code(token({ signInOk: false, signInNotBefore: T0 + 5 }))).toBe('before_floor');
    expect(store.floors.get(SUB)).toBe(T0 + 5);
    expect(await code(token({ authTime: T0 + 6, signInNotBefore: T0 + 7 }))).toBe('before_floor');
    // Known as ended before the stamp moved: the stamp is still learned.
    expect(await code(token({ signInNotBefore: T0 + 9 }))).toBe('ended_verdict');
    expect(store.floors.get(SUB)).toBe(T0 + 9);
  });

  it('a stamp mistyped into the future ends what was, and does not lock the person out once it is corrected', async () => {
    const { store, code } = setup();
    expect(await code(token({ signInOk: false, signInNotBefore: NOW * 1000 }))).toBe('before_floor');
    expect(store.floors.get(SUB)).toBe(NOW);
    expect(await code(token({ authTime: NOW, signInNotBefore: 0 }))).toBeUndefined();
    expect(await code(token({ authTime: NOW - 1, signInNotBefore: 0 }))).toBe('before_floor');
  });

  it('is not moved by a stamp without a verdict beside it', async () => {
    const { store, code } = setup();
    expect(await code(token({ signInOk: undefined, signInNotBefore: T0 + 5 }))).toBe('claims_missing');
    expect(store.floors.size).toBe(0);
  });
});

describe('an ended sign-in', () => {
  it('is remembered by the verdict, once, and by the call for good', async () => {
    const { store, code } = setup();
    expect(await code(token({ signInOk: false }))).toBe('verdict_false');
    expect(await code(token({ signInOk: false }))).toBe('ended_verdict');
    expect(await code(token())).toBe('ended_verdict');
    expect(store.calls.filter((c) => c === 'end')).toHaveLength(1);
    await store.end(SUB, T0, 'call');
    expect(await code(token())).toBe('ended_call');
  });

  it('is said before anything a renewal could cure, and before a missing answer', async () => {
    const { store, code } = setup();
    await store.end(SUB, T0, 'call');
    expect(await code(token({ issuedAt: NOW - 5000 }))).toBe('ended_call');
    expect(await code(token({ signInOk: undefined }))).toBe('ended_call');
    expect(await code(token({ authTime: T0 + 1, issuedAt: NOW - 5000, signInOk: false }))).toBe('verdict_false');
    // Old AND without the claims: a fresh token may have them.
    expect(await code(token({ authTime: T0 + 2, issuedAt: NOW - 5000, signInOk: undefined }))).toBe('too_old');
  });
});

describe('the age', () => {
  it.each([
    [undefined, MAX_AGE_SECONDS],
    ['/coordinator.v1.SyncService/Push', MAX_AGE_SECONDS],
    ...[...OWN_READING].map((path) => [path, OWN_READING_MAX_AGE_SECONDS] as const),
  ] as const)('%s: %i seconds, to the last millisecond of them', async (path, limit) => {
    const at = async (ageMs: number) => setup('enforce', NOW * 1000 + ageMs).code(token(), path);
    expect(await at(limit * 1000 + 999)).toBeUndefined();
    expect(await at(limit * 1000 + 1000)).toBe('too_old');
  });

  it('is 5 minutes, and 15', () => {
    expect([MAX_AGE_SECONDS, OWN_READING_MAX_AGE_SECONDS]).toEqual([300, 900]);
  });

  it('a clock up to a minute ahead counts as now, further ahead is no answer', async () => {
    const { code } = setup();
    expect(await code(token({ issuedAt: NOW + 60 }))).toBeUndefined();
    expect(await code(token({ issuedAt: NOW + 61 }))).toBe('clock_ahead');
  });
});

describe('a sign-in made just now, for a new device key', () => {
  it('is at most 10 minutes ago, to the last millisecond of them, and at most a minute ahead', () => {
    const at = (age: number) => signedInJustNow(NOW - age, NOW * 1000 + 999);
    expect([0, 600, 601, 660, -60, -61].map(at)).toEqual([true, true, false, false, true, false]);
  });

  it('is not one whose time is missing or of a wrong form', () => {
    expect([undefined, null, String(NOW), NOW + 0.5, Number.NaN, -1, {}].map((t) => signedInJustNow(t, NOW * 1000))).toEqual(Array(7).fill(false));
  });
});

describe('claims of a wrong form are no answer', () => {
  it.each([
    [{ signInOk: 'true' }],
    [{ signInOk: 1 }],
    [{ signInOk: null }],
    [{ signInNotBefore: 'yesterday' }],
    [{ signInNotBefore: String(T0) }],
    [{ signInNotBefore: 1.5 }],
    [{ signInNotBefore: -1 }],
    [{ signInNotBefore: null }],
    [{ signInOk: false, signInNotBefore: 'yesterday' }],
    [{ authTime: T0 + 0.5 }],
  ])('%j', async (over) => {
    const { store, check } = setup();
    expect(await check(token(over), undefined)).toEqual({ code: 'claims_missing', answer: 'paused', refuse: true });
    expect([store.floors.size, store.ended.size]).toEqual([0, 0]);
  });

  it('a whole second is one that can be compared and stored', () => {
    expect([0, T0].map(isWholeSecond)).toEqual([true, true]);
    expect([-1, 0.5, Number.NaN, Infinity, 2 ** 53, '1', null, undefined].map(isWholeSecond)).toEqual(Array(8).fill(false));
  });
});

describe('the store cannot be reached', () => {
  it('is no answer, unless the token itself says ended', async () => {
    const { store, code } = setup();
    store.down = true;
    expect(await code(token())).toBe('store_unavailable');
    expect(await code(token({ issuedAt: NOW - 5000 }))).toBe('store_unavailable');
    expect(await code(token({ signInOk: false }))).toBe('verdict_false');
    expect(await code(token({ signInNotBefore: T0 + 1 }))).toBe('before_floor');
  });
});

describe('the store does not answer in time', () => {
  /** A store whose read is answered by hand, as when no connection of the pool is free. */
  function held(mode: SignInCheckMode) {
    const inner = memorySignIns();
    let answer!: (fail?: Error) => void;
    const free = new Promise<void>((resolve, reject) => {
      answer = (fail) => (fail === undefined ? resolve() : reject(fail));
    });
    const store: SignInStore = {
      read: async (accountId, authTime) => {
        await free;
        return inner.read(accountId, authTime);
      },
      raiseFloor: inner.raiseFloor,
      end: inner.end,
      endEarlier: inner.endEarlier,
    };
    return { inner, answer: (fail?: Error) => answer(fail), check: createSignInCheck({ mode, store, now: () => NOW * 1000, storeWaitMs: 30 }) };
  }

  it.each([['log', false], ['enforce', true]] as const)('"%s": it is as if it could not be reached, once the limit is over', async (mode, refuse) => {
    const { check, answer } = held(mode);
    expect(await check(token(), undefined)).toEqual({ code: 'store_unavailable', answer: 'paused', refuse });
    expect((await check(token({ signInOk: false }), undefined))?.code).toBe('verdict_false');
    answer();
  });

  it('what a token taught is still stored when the store answers late, and a late failure harms nobody', async () => {
    const late = held('enforce');
    expect((await late.check(token({ signInOk: false, signInNotBefore: T0 - 3 }), undefined))?.code).toBe('verdict_false');
    expect(late.inner.calls).toEqual([]);
    late.answer();
    await vi.waitFor(() => expect(late.inner.ended.get(`${SUB}|${T0}`)).toBe('verdict'));
    expect(late.inner.floors.get(SUB)).toBe(T0 - 3);

    const broken = held('enforce');
    expect((await broken.check(token(), undefined))?.code).toBe('store_unavailable');
    broken.answer(new Error('the connection is gone'));
    // An unhandled rejection would fail this run.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('waits 2 seconds, and a store that answers costs no waiting', async () => {
    expect(STORE_WAIT_MS).toBe(2_000);
    const { check } = setup();
    const started = performance.now();
    expect(await check(token(), undefined)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('a slow check is told, with its time as a whole number', () => {
  /** `work` on a clock that says it took `ms`; what was told, and what the caller got. */
  const timed = async <T>(ms: number, work: () => Promise<T>, tell = vi.fn()) => {
    const clock = vi.fn().mockReturnValueOnce(5_000.25).mockReturnValueOnce(5_000.25 + ms);
    return { got: await tellIfSlow(work, tell, clock).catch((err: unknown) => err), told: tell.mock.calls };
  };

  it.each([[0, []], [249, []], [249.9, []], [250, [[250]]], [2_003.7, [[2_003]]]])('%d ms: %j', async (ms, told) => {
    expect(SLOW_CHECK_MS).toBe(250);
    expect(await timed(ms, async () => 'the answer')).toEqual({ got: 'the answer', told });
  });

  it('the answer comes as it is, whatever telling or the work itself does', async () => {
    const broken = vi.fn(() => {
      throw new Error('the logger is broken');
    });
    expect(await timed(900, async () => 'the answer', broken)).toMatchObject({ got: 'the answer', told: [[900]] });
    const fault = new Error('the work failed');
    expect(await timed(900, () => Promise.reject(fault))).toEqual({ got: fault, told: [[900]] });
    expect(await timed(900, () => Promise.reject(fault), broken)).toMatchObject({ got: fault });
  });
});

describe('the setting', () => {
  it('"log" refuses only what the call ended', async () => {
    const { store, check } = setup('log');
    expect(await check(token({ signInOk: false }), undefined)).toEqual({ code: 'verdict_false', answer: 'ended', refuse: false });
    expect(await check(token(), undefined)).toEqual({ code: 'ended_verdict', answer: 'ended', refuse: false });
    await store.end(SUB, T0, 'call');
    expect(await check(token(), undefined)).toEqual({ code: 'ended_call', answer: 'ended', refuse: true });
  });

  it('"off" judges and reads nothing', async () => {
    const { store, check } = setup('off');
    expect(await check(token({ signInOk: false }), undefined)).toBeUndefined();
    expect(store.calls).toEqual([]);
  });
});
