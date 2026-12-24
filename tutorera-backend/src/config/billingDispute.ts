// src/config/billingDispute.ts
// Named policy constants for billing disputes. Env overrides exist for ops tuning,
// but the owner-approved defaults below are what ships.

const intFromEnv = (name: string, fallback: number): number => {
  const parsed = parseInt(process.env[name] || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** Days after the session end during which a party may open a billing dispute (or until payout is paid). */
export const BILLING_DISPUTE_WINDOW_DAYS = intFromEnv("BILLING_DISPUTE_WINDOW_DAYS", 7);
/** Working days each party has to submit a statement/evidence, counted from case open. */
export const BILLING_DISPUTE_RESPONSE_WORKING_DAYS = intFromEnv("BILLING_DISPUTE_RESPONSE_WORKING_DAYS", 5);
/** Working-day target for the platform to resolve a case (slaDueAt). */
export const BILLING_DISPUTE_SLA_WORKING_DAYS = intFromEnv("BILLING_DISPUTE_SLA_WORKING_DAYS", 5);

/** Days after a resolution during which each party may file its one appeal; afterwards only an admin may reopen. */
export const BILLING_DISPUTE_APPEAL_WINDOW_DAYS = intFromEnv("BILLING_DISPUTE_APPEAL_WINDOW_DAYS", 7);

/** Payment states from which a billing dispute may be opened. */
export const DISPUTABLE_PAYMENT_STATES = ["confirmed", "partially_refunded", "chargeback"] as const;

/** Payout states that can safely be moved to "held" with a compare-and-set. */
export const HOLDABLE_PAYOUT_STATES = ["pending", "approved", "failed"] as const;

export const MAX_RESPONSES_PER_PARTY = 10;
export const MAX_ATTACHMENTS_PER_RESPONSE = 5;

/** Adds N working days (Mon-Fri) to a date. Public holidays are not modelled. */
export function addWorkingDays(from: Date, days: number): Date {
  const d = new Date(from.getTime());
  let remaining = days;
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) remaining -= 1;
  }
  return d;
}
