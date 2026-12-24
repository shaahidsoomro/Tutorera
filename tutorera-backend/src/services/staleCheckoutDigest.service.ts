import Bid from "../models/Bid.model";
import User from "../models/User.model";
import { hasPermission } from "../config/rbac";
import { NotificationService } from "./notification.service";
import logger from "../config/logger";
import { STALE_HOLD_SCAN_LIMIT, scoreHolds, staleHoldFilter, summarizeScored } from "./staleCheckoutHolds.service";

/** At most one digest per this many hours (tracked on Bid.staleAlertedAt). */
export const STALE_DIGEST_INTERVAL_HOURS = 12;
const REVIEW_LINK = "/admin/reconciliation";

async function financeAdminIds(): Promise<string[]> {
  const admins = await User.find({ role: "admin", isActive: { $ne: false } }).select("_id adminRole adminPermissions").lean();
  return admins.filter(admin => hasPermission(admin.adminRole, admin.adminPermissions, "finance.reconcile")).map(admin => String(admin._id));
}

async function notifyAll(adminIds: string[], event: string, payload: Record<string, unknown>): Promise<void> {
  const results = await Promise.allSettled(adminIds.map(id => NotificationService.publishEvent(id, event, payload)));
  const failed = results.filter(result => result.status === "rejected");
  // Only treat the alert as undelivered if nobody could be notified.
  if (adminIds.length > 0 && failed.length === adminIds.length) throw (failed[0] as PromiseRejectedResult).reason;
}

/**
 * Scheduled job: surfaces stale checkout holds to finance admins.
 *
 * READ-ONLY FOR MONEY STATE (owner decision B5). It never releases, cancels or
 * changes a bid/booking/payment; the only writes are the alert-tracking fields
 * `staleAlertedAt` / `staleCriticalAlertedAt` (conditional updates, so
 * concurrent runs claim each alert at most once) and the notifications.
 */
export async function processStaleCheckoutDigest(now: Date = new Date()): Promise<{ stale: number; digestSent: boolean; criticalAlerts: number }> {
  const holds = await Bid.find(staleHoldFilter(now))
    .select("_id paymentReservationId paymentPendingExpiresAt checkoutStartedAt staleAlertedAt staleCriticalAlertedAt")
    .sort({ _id: 1 }).limit(STALE_HOLD_SCAN_LIMIT).lean();
  if (holds.length === 0) return { stale: 0, digestSent: false, criticalAlerts: 0 };

  const adminIds = await financeAdminIds();
  if (adminIds.length === 0) { logger.warn("Stale checkout holds exist but no admin holds finance.reconcile"); return { stale: holds.length, digestSent: false, criticalAlerts: 0 }; }

  const scored = await scoreHolds(holds, now);
  const summary = summarizeScored(scored);
  const summaryText = `${summary.total} stale (${summary.bySeverity.critical} critical, ${summary.bySeverity.high} high, ${summary.bySeverity.normal} normal); ${summary.withEvidence} with payment evidence found`;

  // 1) Critical: only the first time a hold crosses the critical threshold.
  let criticalAlerts = 0;
  const newlyCritical = scored.filter(row => row.severity === "critical" && !row.hold.staleCriticalAlertedAt);
  const claimedCritical: typeof newlyCritical = [];
  for (const row of newlyCritical) {
    const claim = await Bid.updateOne({ _id: row.hold._id, status: "payment_pending", staleCriticalAlertedAt: { $exists: false } }, { $set: { staleCriticalAlertedAt: now } });
    if (claim.modifiedCount === 1) claimedCritical.push(row);
  }
  if (claimedCritical.length > 0) {
    try {
      const withEvidence = claimedCritical.filter(row => row.ledgerEvidence.found).length;
      await notifyAll(adminIds, "admin.stale_checkout_critical", {
        title: "Critical: checkout hold unresolved over 72h",
        message: `${claimedCritical.length} checkout hold${claimedCritical.length === 1 ? "" : "s"} crossed 72h past expiry${withEvidence ? ` (${withEvidence} with payment evidence found)` : ""}. Nothing was released; review in Reconciliation.`,
        type: "payment", link: REVIEW_LINK, relatedEntityType: "Bid", relatedEntityId: String(claimedCritical[0].hold._id),
      });
      criticalAlerts = claimedCritical.length;
    } catch (err) {
      logger.error({ err }, "Stale checkout critical notification failed; releasing claim for retry");
      await Bid.updateMany({ _id: { $in: claimedCritical.map(row => row.hold._id) }, staleCriticalAlertedAt: now }, { $unset: { staleCriticalAlertedAt: "" } });
    }
  }

  // 2) Digest: one per interval across all stale holds. A single "leader" hold
  // is claimed with a conditional update so concurrent runs send exactly one.
  const cutoff = new Date(now.getTime() - STALE_DIGEST_INTERVAL_HOURS * 3_600_000);
  const recentlyAlerted = holds.some(hold => hold.staleAlertedAt && hold.staleAlertedAt.getTime() > cutoff.getTime());
  if (recentlyAlerted) return { stale: holds.length, digestSent: false, criticalAlerts };
  const leader = holds[0];
  const claim = await Bid.updateOne(
    { _id: leader._id, status: "payment_pending", $or: [{ staleAlertedAt: { $exists: false } }, { staleAlertedAt: { $lte: cutoff } }] },
    { $set: { staleAlertedAt: now } },
  );
  if (claim.modifiedCount !== 1) return { stale: holds.length, digestSent: false, criticalAlerts };
  const ids = holds.map(hold => hold._id);
  await Bid.updateMany({ _id: { $in: ids }, status: "payment_pending" }, { $set: { staleAlertedAt: now } });
  try {
    const top = scored.slice(0, 3).map(row => `${String(row.hold._id).slice(-6)} (${row.ageHours}h${row.ledgerEvidence.found ? ", evidence found" : ""})`).join(", ");
    await notifyAll(adminIds, "admin.stale_checkout_digest", {
      title: "Checkout holds awaiting review",
      message: `${summaryText}. Top: ${top}. Holds are never auto-released; review in Reconciliation.`,
      type: "payment", link: REVIEW_LINK,
    });
  } catch (err) {
    logger.error({ err }, "Stale checkout digest failed; releasing claim for retry");
    await Bid.updateMany({ _id: { $in: ids }, staleAlertedAt: now }, { $unset: { staleAlertedAt: "" } });
    return { stale: holds.length, digestSent: false, criticalAlerts };
  }
  return { stale: holds.length, digestSent: true, criticalAlerts };
}
