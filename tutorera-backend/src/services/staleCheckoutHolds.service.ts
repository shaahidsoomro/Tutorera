import { Types } from "mongoose";
import Bid from "../models/Bid.model";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import PaymentWebhookEvent from "../models/PaymentWebhookEvent.model";
import PaymentCheckoutIntent from "../models/PaymentCheckoutIntent.model";

/**
 * Read-only reconciliation hints for held checkouts (owner decision B5): a
 * started checkout is never auto-released because the gateway is webhook-only
 * and a payment must never be lost or orphaned. These helpers only make stuck
 * holds visible and prioritised; nothing here changes bid/booking/payment state.
 */

/** Hours past `paymentPendingExpiresAt` at which a hold becomes "high". */
export const STALE_HOLD_HIGH_AFTER_HOURS = 24;
/** Hours past `paymentPendingExpiresAt` at which a hold becomes "critical". */
export const STALE_HOLD_CRITICAL_AFTER_HOURS = 72;
/** Upper bound on holds scored/sorted in one request or job run. */
export const STALE_HOLD_SCAN_LIMIT = 1000;

export type StaleHoldSeverity = "normal" | "high" | "critical";
const SEVERITY_RANK: Record<StaleHoldSeverity, number> = { normal: 0, high: 1, critical: 2 };

export function severityForAgeHours(ageHours: number): StaleHoldSeverity {
  if (ageHours > STALE_HOLD_CRITICAL_AFTER_HOURS) return "critical";
  if (ageHours >= STALE_HOLD_HIGH_AFTER_HOURS) return "high";
  return "normal";
}

/** Age past expiry in hours (1 decimal); 0 while the hold has not yet passed its expiry. */
export function holdAgeHours(expiresAt: Date | undefined, now: Date): number {
  if (!expiresAt) return 0;
  const hours = (now.getTime() - new Date(expiresAt).getTime()) / 3_600_000;
  return hours > 0 ? Math.round(hours * 10) / 10 : 0;
}

/** Holds that need review in the admin queue (unchanged from the original list). */
export function reviewQueueFilter(now: Date) {
  return {
    status: "payment_pending" as const,
    $or: [
      { paymentOutcomeUnknown: true },
      { checkoutStartedAt: { $exists: true }, paymentPendingExpiresAt: { $lte: now } },
    ],
  };
}

/** Stale = a started checkout whose hold has passed its expiry. */
export function staleHoldFilter(now: Date) {
  return {
    status: "payment_pending" as const,
    checkoutStartedAt: { $exists: true },
    paymentPendingExpiresAt: { $lte: now },
  };
}

export interface HoldEvidence { found: boolean; ledger: boolean; booking: boolean; webhook: boolean }
type HoldLike = { _id: Types.ObjectId | string; paymentReservationId?: string | null };

/**
 * Read-only lookup: does any booking, non-checkout ledger row, or verified
 * webhook receipt reference this hold's bid, booking, checkout intent or
 * reservation? A bare `checkout.created` ledger row is excluded because every
 * started checkout has one and it proves nothing about payment.
 */
export async function findHoldEvidence(holds: HoldLike[]): Promise<Map<string, HoldEvidence>> {
  const result = new Map<string, HoldEvidence>();
  if (holds.length === 0) return result;
  const ids = holds.map(hold => hold._id);
  const bookings = await Booking.find({ bid: { $in: ids } }).select("_id bid").lean();
  const bookingToBid = new Map(bookings.map(row => [String(row._id), String(row.bid)]));
  const bookingIds = bookings.map(row => row._id);
  const [ledger, intents] = await Promise.all([
    PaymentLedger.find({ $or: [{ bid: { $in: ids } }, { booking: { $in: bookingIds } }] }).select("bid booking eventType providerTransactionId").lean(),
    PaymentCheckoutIntent.find({ $or: [{ bid: { $in: ids } }, { booking: { $in: bookingIds } }] }).select("_id bid booking").lean(),
  ]);
  const owner = (row: { bid?: unknown; booking?: unknown }) => row.bid ? String(row.bid) : row.booking ? bookingToBid.get(String(row.booking)) : undefined;

  const evidence = new Map<string, HoldEvidence>();
  const refsByBid = new Map<string, Set<string>>();
  for (const hold of holds) {
    const key = String(hold._id);
    evidence.set(key, { found: false, ledger: false, booking: false, webhook: false });
    const refs = new Set<string>([`BID-${key}`]);
    if (hold.paymentReservationId) refs.add(hold.paymentReservationId);
    refsByBid.set(key, refs);
  }
  for (const row of bookings) { const e = evidence.get(String(row.bid)); if (e) e.booking = true; }
  for (const row of ledger) {
    const key = owner(row); const e = key ? evidence.get(key) : undefined;
    if (!key || !e) continue;
    if (row.eventType !== "checkout.created") e.ledger = true;
    if (row.providerTransactionId) refsByBid.get(key)!.add(row.providerTransactionId);
  }
  for (const row of intents) { const key = owner(row); if (key && refsByBid.has(key)) refsByBid.get(key)!.add(String(row._id)); }

  const allRefs = Array.from(new Set(Array.from(refsByBid.values()).flatMap(set => Array.from(set))));
  const events = await PaymentWebhookEvent.find({ reference: { $in: allRefs } }).select("reference").lean();
  const seen = new Set(events.map(row => String(row.reference)));
  for (const [key, refs] of refsByBid) {
    const e = evidence.get(key)!;
    e.webhook = Array.from(refs).some(ref => seen.has(ref));
    e.found = e.ledger || e.booking || e.webhook;
    result.set(key, e);
  }
  return result;
}

export interface ScoredHold<T> { hold: T; ageHours: number; severity: StaleHoldSeverity; ledgerEvidence: HoldEvidence }
type ScorableHold = HoldLike & { paymentPendingExpiresAt?: Date; checkoutStartedAt?: Date; updatedAt?: Date };

/** Sort: evidence-found first, then severity, then oldest expiry first. */
export function compareScored(a: ScoredHold<ScorableHold>, b: ScoredHold<ScorableHold>): number {
  if (a.ledgerEvidence.found !== b.ledgerEvidence.found) return a.ledgerEvidence.found ? -1 : 1;
  if (a.severity !== b.severity) return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (a.ageHours !== b.ageHours) return b.ageHours - a.ageHours;
  return String(a.hold._id).localeCompare(String(b.hold._id));
}

export async function scoreHolds<T extends ScorableHold>(holds: T[], now: Date): Promise<Array<ScoredHold<T>>> {
  const evidence = await findHoldEvidence(holds);
  const empty: HoldEvidence = { found: false, ledger: false, booking: false, webhook: false };
  return holds.map(hold => {
    const ageHours = holdAgeHours(hold.paymentPendingExpiresAt, now);
    return { hold, ageHours, severity: severityForAgeHours(ageHours), ledgerEvidence: evidence.get(String(hold._id)) || empty };
  }).sort(compareScored as never);
}

export interface StaleHoldSummary { total: number; bySeverity: Record<StaleHoldSeverity, number>; withEvidence: number }
export function summarizeScored(scored: Array<ScoredHold<unknown>>): StaleHoldSummary {
  const summary: StaleHoldSummary = { total: scored.length, bySeverity: { normal: 0, high: 0, critical: 0 }, withEvidence: 0 };
  for (const row of scored) { summary.bySeverity[row.severity]++; if (row.ledgerEvidence.found) summary.withEvidence++; }
  return summary;
}

/** Cheap count for the admin dashboard badge. */
export function countStaleCheckoutHolds(now: Date = new Date()): Promise<number> {
  return Bid.countDocuments(staleHoldFilter(now));
}
