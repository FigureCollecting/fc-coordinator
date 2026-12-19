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

/** Why a headline was dropped: the first field that failed, or priceHeadline when it is no object at all. */
export type HeadlineFault = 'priceHeadline' | Exclude<keyof PriceHeadline, '$typeName' | '$unknown'>;
export type OnHeadlineDropped = (fault: HeadlineFault) => void;

const isAmount = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= MAX_AMOUNT_CHARS && AMOUNT.test(v) && /[1-9]/.test(v);

const isCurrency = (v: unknown): v is string => typeof v === 'string' && CURRENCY.test(v);

const isStore = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && v.length <= MAX_STORE_CHARS && v.trim() === v;

const isMonth = (v: unknown): v is string => typeof v === 'string' && MONTH.test(v);

const isInstant = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  try {
    return canonicalInstant(v) === v;
  } catch {
    return false;
  }
};

const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= UINT32_MAX;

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

/** The headline, whole, or undefined: absent when the spine sent none, dropped (and `onDropped` told why) when it broke a rule. */
export function priceHeadlineOf(raw: unknown, onDropped?: OnHeadlineDropped): PriceHeadline | undefined {
  const drop = (fault: HeadlineFault): undefined => {
    onDropped?.(fault);
    return undefined;
  };
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null) return drop('priceHeadline');
  const {
    fromAmount, fromCurrency, fromStore, toAmount, toCurrency, toStore,
    approxUsdFrom, approxUsdTo, fxMonth, asOf, freshUntil, storeCount,
  } = raw as Record<string, unknown>;

  if (!isAmount(fromAmount)) return drop('fromAmount');
  if (!isCurrency(fromCurrency)) return drop('fromCurrency');
  if (!isStore(fromStore)) return drop('fromStore');
  if (!isAmount(approxUsdFrom)) return drop('approxUsdFrom');
  if (!isMonth(fxMonth)) return drop('fxMonth');
  if (!isInstant(asOf)) return drop('asOf');
  // Canonical instants are one fixed-width form, so their text sorts as their time.
  if (!isInstant(freshUntil) || freshUntil <= asOf) return drop('freshUntil');
  if (monthIndex(asOf) - monthIndex(fxMonth) > MAX_FX_AGE_MONTHS) return drop('fxMonth');
  if (!isCount(storeCount)) return drop('storeCount');
  const from = { fromAmount, fromCurrency, fromStore, approxUsdFrom, fxMonth, asOf, freshUntil, storeCount };

  // Unset is left out by the spine; a null is a value that broke its rule.
  if (toAmount === undefined && toCurrency === undefined && toStore === undefined && approxUsdTo === undefined) {
    return create(PriceHeadlineSchema, from);
  }
  if (!isAmount(toAmount)) return drop('toAmount');
  if (!isCurrency(toCurrency)) return drop('toCurrency');
  if (!isStore(toStore)) return drop('toStore');
  if (!isAmount(approxUsdTo) || !isAbove(approxUsdTo, approxUsdFrom)) return drop('approxUsdTo');
  // The two ends may be in different currencies (to_currency); in one currency they convert at one
  // rate, so a high that is not above the low contradicts the dollar values.
  if (toCurrency === fromCurrency && !isAbove(toAmount, fromAmount)) return drop('toAmount');
  return create(PriceHeadlineSchema, { ...from, toAmount, toCurrency, toStore, approxUsdTo });
}
