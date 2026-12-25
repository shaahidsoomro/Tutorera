// Money utilities to prevent float drift across the platform.
// All monetary amounts are stored and transmitted as decimal numbers
// (e.g. 1234.56 PKR), but every calculation result is rounded to 2
// decimal places (the cent/sub-unit for most currencies) so that float
// accumulation errors never compound across refunds, payouts and
// reconciliation.
export function roundMoney(amount: number): number {
  return Math.round(amount * 100) / 100;
}

/** Sum an array of monetary amounts with rounding at each step to avoid float drift. */
export function sumMoney(amounts: number[]): number {
  let total = 0;
  for (const a of amounts) {
    total = roundMoney(total + Number(a || 0));
  }
  return total;
}

/** Convert a decimal amount to integer minor units (cents/paisa). */
export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

/** Convert integer minor units back to a decimal amount. */
export function fromCents(cents: number): number {
  return roundMoney(cents / 100);
}

// ---------------------------------------------------------------------------
// Currency-aware rounding (M7).
//
// Fee/tax calculations historically used Math.round() to WHOLE units. That is
// correct for PKR (the platform's legacy currency) but silently drops cents for
// two-decimal currencies such as USD/AED/GBP/EUR. These helpers round to the
// currency's own minor unit. Whole-unit currencies keep the exact legacy
// Math.round() behaviour, so PKR results are unchanged.
// ---------------------------------------------------------------------------

/** ISO-4217 currencies without a minor unit. PKR is treated as whole-unit by the platform. */
const WHOLE_UNIT_CURRENCIES = new Set(["PKR", "JPY", "KRW", "VND", "CLP", "UGX", "XAF", "XOF", "ISK"]);

/** Number of decimal places the platform keeps for a currency (0 or 2). */
export function currencyDecimals(currency?: string | null): 0 | 2 {
  return WHOLE_UNIT_CURRENCIES.has(String(currency || "").trim().toUpperCase()) ? 0 : 2;
}

/**
 * Round half-up (away from zero) to the currency's minor unit. For 2-decimal
 * currencies the scaled value is normalised to 15 significant digits first so
 * binary artefacts (e.g. 1.005 * 100 = 100.49999999999999) cannot lose a cent.
 * Whole-unit currencies use plain Math.round, identical to the legacy code.
 */
export function roundToCurrency(amount: number, currency?: string | null): number {
  if (!Number.isFinite(amount)) return amount;
  if (currencyDecimals(currency) === 0) return Math.round(amount);
  const sign = amount < 0 ? -1 : 1;
  const scaled = Number((Math.abs(amount) * 100).toPrecision(15));
  return (sign * Math.round(scaled)) / 100;
}

// ---------------------------------------------------------------------------
// Integer minor units (M7 plan, phase 1).
//
// Additive `*Minor` fields store money as an exact integer count of the
// currency's smallest unit. This table is the STORAGE exponent and is
// deliberately separate from `currencyDecimals` above, which only drives FEE
// rounding (PKR fees stay whole-unit; PKR *storage* is 2dp because ledger
// values already carry paisa).
// ---------------------------------------------------------------------------

export const ZERO_EXPONENT_CURRENCY_CODES: readonly string[] = ["JPY", "KRW", "VND", "CLP", "UGX", "XAF", "XOF", "ISK"];
export const THREE_EXPONENT_CURRENCY_CODES: readonly string[] = ["KWD", "BHD", "OMR", "JOD", "TND"];
const ZERO_EXPONENT_CURRENCIES = new Set(ZERO_EXPONENT_CURRENCY_CODES);
const THREE_EXPONENT_CURRENCIES = new Set(THREE_EXPONENT_CURRENCY_CODES);

/** Storage exponent (decimal places) for a currency. PKR/USD/AED/GBP/EUR and unknown/absent codes -> 2. */
export function currencyExponent(currency?: string | null): 0 | 2 | 3 {
  const code = String(currency || "").trim().toUpperCase();
  if (ZERO_EXPONENT_CURRENCIES.has(code)) return 0;
  if (THREE_EXPONENT_CURRENCIES.has(code)) return 3;
  return 2;
}

/**
 * Convert a decimal amount to an integer count of minor units, rounding half
 * away from zero. Binary artefacts are normalised (1.005 -> 101, 0.1+0.2 -> 30).
 * Negative amounts (refund/adjustment deltas) are symmetric. Throws RangeError
 * for non-finite input or results beyond Number.MAX_SAFE_INTEGER.
 */
export function toMinor(amount: number, currency?: string | null): number {
  if (typeof amount !== "number" || !Number.isFinite(amount)) throw new RangeError(`Cannot convert non-finite amount to minor units: ${amount}`);
  const scaled = Math.abs(amount) * 10 ** currencyExponent(currency);
  // 15 significant digits is the most a double carries reliably; beyond that the value is already integral.
  const normalised = scaled < 1e15 ? Number(scaled.toPrecision(15)) : scaled;
  const minor = Math.round(normalised);
  if (!Number.isSafeInteger(minor)) throw new RangeError(`Amount ${amount} exceeds the safe integer range in minor units`);
  return amount < 0 && minor !== 0 ? -minor : minor;
}

/** Convert integer minor units back to the decimal amount. Throws RangeError if `minor` is not a safe integer. */
export function fromMinor(minor: number, currency?: string | null): number {
  if (!Number.isSafeInteger(minor)) throw new RangeError(`Minor units must be a safe integer: ${minor}`);
  const value = minor / 10 ** currencyExponent(currency); // integer division by a power of ten is correctly rounded
  return value === 0 ? 0 : value;
}

/**
 * True when `amount` carries no more precision than the currency allows
 * (tolerating float noise such as 0.1+0.2). A value like 10.005 in a
 * 2-exponent currency is NOT lossless: converting it would silently change money.
 */
export function isLosslessMinor(amount: number, currency?: string | null): boolean {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return false;
  const scaled = Math.abs(amount) * 10 ** currencyExponent(currency);
  return Math.abs(scaled - Math.round(scaled)) <= Math.max(1e-9, scaled * 4 * Number.EPSILON);
}
