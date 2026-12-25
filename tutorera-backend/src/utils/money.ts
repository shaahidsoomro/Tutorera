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
