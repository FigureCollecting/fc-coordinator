// ============================================================================
// ProductCard.price_headline from the spine's display.priceHeadline.
//
// The rules are the contract's (catalog.proto, PriceHeadline): a reader that
// finds any of them broken treats the whole headline as absent and never
// repairs or guesses. So a headline is returned whole or not at all, built from
// the contract's fields by name; no other key of the spine's object is read.
// Amounts stay the strings they came as: nothing here turns one into a number.
//
// An expired headline is returned as it is. Hiding it at fresh_until is the
// client's, which has to do so offline anyway.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { PriceHeadlineSchema, canonicalInstant, type PriceHeadline } from '@figurecollecting/fc-api-contract';

/** Bounds of this service, not of the contract: far past any real price or site key. */
const MAX_AMOUNT_CHARS = 32;
const MAX_STORE_CHARS = 64;
const UINT32_MAX = 4_294_967_295;
/** "The server sends no headline whose fx_month is more than two months before the month of as_of." */
const MAX_FX_AGE_MONTHS = 2;

const AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const CURRENCY = /^[A-Z]{3}$/;
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

const isAmount = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= MAX_AMOUNT_CHARS && AMOUNT.test(v) && /[1-9]/.test(v);

const isCurrency = (v: unknown): v is string => typeof v === 'string' && CURRENCY.test(v);

const isStore = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && v.length <= MAX_STORE_CHARS && v.trim() === v;

const isInstant = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  try {
    return canonicalInstant(v) === v;
  } catch {
    return false;
  }
};

/** a > b, for two amounts as isAmount accepts them: digit by digit, so exact at any length. */
function isAbove(a: string, b: string): boolean {
  const [aWhole = '', aPart = ''] = a.split('.');
  const [bWhole = '', bPart = ''] = b.split('.');
  if (aWhole.length !== bWhole.length) return aWhole.length > bWhole.length;
  const places = Math.max(aPart.length, bPart.length);
  return aWhole + aPart.padEnd(places, '0') > bWhole + bPart.padEnd(places, '0');
}

/** Months since year 0 of a "YYYY-MM..." string. */
const monthIndex = (s: string): number => Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7));

export function priceHeadlineOf(raw: unknown): PriceHeadline | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const {
    fromAmount, fromCurrency, fromStore, toAmount, toCurrency, toStore,
    approxUsdFrom, approxUsdTo, fxMonth, asOf, freshUntil, storeCount,
  } = raw as Record<string, unknown>;

  if (!isAmount(fromAmount) || !isCurrency(fromCurrency) || !isStore(fromStore) || !isAmount(approxUsdFrom)) return undefined;
  if (typeof fxMonth !== 'string' || !MONTH.test(fxMonth)) return undefined;
  // Canonical instants are one fixed-width form, so their text sorts as their time.
  if (!isInstant(asOf) || !isInstant(freshUntil) || freshUntil <= asOf) return undefined;
  if (monthIndex(asOf) - monthIndex(fxMonth) > MAX_FX_AGE_MONTHS) return undefined;
  if (typeof storeCount !== 'number' || !Number.isInteger(storeCount) || storeCount < 1 || storeCount > UINT32_MAX) return undefined;
  const from = { fromAmount, fromCurrency, fromStore, approxUsdFrom, fxMonth, asOf, freshUntil, storeCount };

  if (toAmount === undefined && toCurrency === undefined && toStore === undefined && approxUsdTo === undefined) {
    return create(PriceHeadlineSchema, from);
  }
  if (!isAmount(toAmount) || !isCurrency(toCurrency) || !isStore(toStore) || !isAmount(approxUsdTo)) return undefined;
  if (!isAbove(approxUsdTo, approxUsdFrom)) return undefined;
  // The two ends may be in different currencies (to_currency); in one currency they convert at one
  // rate, so a high that is not above the low contradicts the dollar values.
  if (toCurrency === fromCurrency && !isAbove(toAmount, fromAmount)) return undefined;
  return create(PriceHeadlineSchema, { ...from, toAmount, toCurrency, toStore, approxUsdTo });
}
