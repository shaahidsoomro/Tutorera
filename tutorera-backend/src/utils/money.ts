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
