import mongoose from "mongoose";
import crypto from "node:crypto";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import TutorPayout from "../models/TutorPayout.model";
import RefundRequest from "../models/RefundRequest.model";
import GuaranteeClaim from "../models/GuaranteeClaim.model";
import logger from "../config/logger";
import { roundMoney } from "../utils/money";
import { logAudit } from "../utils/logAudit";
import { NotificationService } from "./notification.service";
import { renderTransactionalEmail } from "../utils/emailBrand";
import { RecoveryError, activatePendingRecoveries, applyRecoveryOffsets, cancelPendingRecoveries, reverseRecoveryOffsets } from "./tutorRecovery.service";

// ── Currency-qualified minimum thresholds ─────────────────────────────────────
// Amounts are in the currency's smallest useful unit (not cents; these are
// already the human-readable amounts stored on Booking.tutorPayout).
// A tutor whose accumulated payable does not meet the threshold stays in
// payoutStatus=pending until the next run.
const MINIMUM_BY_CURRENCY: Record<string, number> = {
  USD: 10,
  GBP: 10,
  AED: 40,
  SAR: 40,
  PKR: 2500,
  INR: 800,
};
const DEFAULT_MINIMUM = 10;
const AUTO_PAYOUT_MAX_BATCH = 50;

/** Operational error carrying an HTTP status and a stable machine-readable code. */
export class PayoutError extends Error {
  constructor(public statusCode: number, public code: string, message: string) {
    super(message);
    this.name = "PayoutError";
  }
}

const MIN_REFERENCE_LENGTH = 8;

/** Payout states in which the batch still owns its bookings. */
export const IN_FLIGHT_PAYOUT_STATES = ["pending", "requested", "initiated"] as const;

/**
 * True when a booking belongs to an unsettled TutorPayout batch. Such a booking must only
 * move through that batch, never through the booking-level payout endpoints, or the same
 * money could be settled twice.
 */
export async function isBookingInPayoutBatch(bookingId: mongoose.Types.ObjectId | string): Promise<boolean> {
  return Boolean(await TutorPayout.exists({ bookings: bookingId, state: { $in: [...IN_FLIGHT_PAYOUT_STATES] } }));
}

function minimumForCurrency(currency: string): number {
  return MINIMUM_BY_CURRENCY[currency.toUpperCase()] ?? DEFAULT_MINIMUM;
}

/** Stable, URL-safe unique reference for one manual transfer. */
function generateTransferRef(): string {
  return `PYOUT-${crypto.randomBytes(10).toString("hex").toUpperCase()}`;
}

export interface PayoutCreationResult {
  scanned: number;
  requested: number;
  skippedBelowThreshold: number;
  skippedAlreadyPending: number;
  failed: number;
  errors: string[];
}

/**
 * Scan bookings with confirmed payments whose tutor payout is still pending,
 * group them by tutor+currency, enforce currency-aware minimum thresholds, and
 * create a TutorPayout + PaymentLedger record for each eligible group.
 *
 * This function NEVER marks a payout as paid. Payment is only confirmed by an
 * admin calling `markPayoutComplete` with external evidence.
 *
 * Safe to run repeatedly: bookings already under a pending/requested payout are
 * excluded from a new batch.
 */
export async function createPayoutRequests(): Promise<PayoutCreationResult> {
  const result: PayoutCreationResult = {
    scanned: 0,
    requested: 0,
    skippedBelowThreshold: 0,
    skippedAlreadyPending: 0,
    failed: 0,
    errors: [],
  };

  try {
    // Exclude bookings that have an open refund request or guarantee claim
    // (pending or approved but not yet processed/resolved). Paying a tutor
    // while a refund is open lets money leave before the customer's remedy
    // is settled.
    const openRefunds = await RefundRequest.find({
      status: { $in: ["pending", "approved"] },
    }).select("booking").lean();
    const openClaims = await GuaranteeClaim.find({
      status: { $in: ["pending", "approved"] },
    }).select("booking").lean();
    const blockedBookingIds = new Set([
      ...openRefunds.map((r) => r.booking.toString()),
      ...openClaims.map((c) => c.booking.toString()),
    ]);

    // Fast pre-filter: exclude bookings already under an in-flight payout.
    // This is an optimization only — the real race guard is the
    // compare-and-set inside the transaction below.
    const inFlightPayouts = await TutorPayout.find({
      state: { $in: [...IN_FLIGHT_PAYOUT_STATES] },
    }).select("bookings").lean();
    const inFlightBookingIds = new Set(
      inFlightPayouts.flatMap((p) => p.bookings.map((id) => id.toString()))
    );

    // Same eligibility as the booking payout flow: the lesson is completed, payment is
    // confirmed and the tutor has asked to be paid. Held, disputed or unrequested
    // bookings are never swept into a batch.
    const candidateBookings = await Booking.find({
      status: "completed",
      paymentStatus: "confirmed",
      payoutStatus: "pending",
      payoutRequestedAt: { $exists: true },
      _id: { $nin: [...blockedBookingIds] },
    })
      .select("_id tutor tutorPayout currency")
      .limit(AUTO_PAYOUT_MAX_BATCH)
      .lean();

    result.scanned = candidateBookings.length;

    // Group by tutor + currency, skipping bookings already in flight
    const groups = new Map<string, { tutorId: mongoose.Types.ObjectId; currency: string; bookingIds: mongoose.Types.ObjectId[]; total: number }>();
    for (const booking of candidateBookings) {
      if (inFlightBookingIds.has(booking._id.toString())) {
        result.skippedAlreadyPending++;
        continue;
      }
      const currency = (booking.currency || "USD").toUpperCase();
      const key = `${booking.tutor.toString()}:${currency}`;
      const existing = groups.get(key);
      if (existing) {
        existing.bookingIds.push(booking._id);
        existing.total = roundMoney(existing.total + booking.tutorPayout);
      } else {
        groups.set(key, {
          tutorId: booking.tutor,
          currency,
          bookingIds: [booking._id],
          total: booking.tutorPayout,
        });
      }
    }

    for (const group of groups.values()) {
      const minimum = minimumForCurrency(group.currency);
      // Owner decision: the minimum is checked on the GROSS booking payouts, BEFORE recovery offsets.
      // A tutor who clears the minimum is batched even if offsets then bring the net to zero.
      if (group.total < minimum) {
        result.skippedBelowThreshold++;
        logger.debug(
          { tutorId: group.tutorId, currency: group.currency, total: group.total, minimum },
          "Payout below currency minimum — deferred"
        );
        continue;
      }

      const session = await mongoose.startSession();
      let autoCompleted: { transferRef: string; offset: number; currency: string } | null = null;
      try {
        await session.withTransaction(async () => {
          autoCompleted = null; // the callback can be retried by withTransaction
          // Re-check inside the transaction that none of these bookings have
          // already been claimed by a concurrent payout scan. If any booking
          // has moved out of "pending", abort this group — another scan won.
          const alreadyClaimed = await Booking.countDocuments({
            _id: { $in: group.bookingIds },
            payoutStatus: { $ne: "pending" },
          }).session(session);
          if (alreadyClaimed > 0) {
            result.skippedAlreadyPending++;
            throw new PayoutError(409, "BOOKINGS_ALREADY_CLAIMED", "Some bookings in this group were claimed by a concurrent payout scan");
          }

          const transferRef = generateTransferRef();
          const now = new Date();
          const payoutId = new mongoose.Types.ObjectId();

          // Owner policy: refunds paid out after the tutor was paid are recovered from the tutor's next
          // payout. Net the tutor's open receivables (same currency, oldest first) in this same
          // transaction; the batch total can reach zero but never goes negative.
          const recovery = await applyRecoveryOffsets({
            tutorId: group.tutorId, currency: group.currency, grossAmount: group.total, payoutId, transferRef, session,
          });
          const netTotal = recovery.total > 0 ? roundMoney(group.total - recovery.total) : group.total;
          // Owner decision: a batch whose net payout is exactly 0 involves no money transfer, so it skips the
          // two-reviewer initiate/complete flow and is completed by the system in this same transaction.
          const zeroNet = recovery.total > 0 && netTotal === 0;

          // Create ledger record first so we have its ID for the payout row
          const [ledger] = await PaymentLedger.create([{
            tutor: group.tutorId,
            provider: "manual",
            providerTransactionId: transferRef,
            eventType: zeroNet ? "payout.completed" : "payout.requested",
            status: zeroNet ? "succeeded" : "processing",
            grossAmount: group.total,
            currency: group.currency,
            tutorPayable: netTotal,
            platformNet: 0,
            settlementStatus: zeroNet ? "settled" : "expected",
            metadata: { bookingCount: group.bookingIds.length, ...(recovery.total > 0 ? { recoveryOffsetTotal: recovery.total } : {}), ...(zeroNet ? { autoCompleted: "fully_offset_by_recoveries" } : {}) },
          }], { session });

          const [payout] = await TutorPayout.create([{
            _id: payoutId,
            transferRef,
            tutor: group.tutorId,
            bookings: group.bookingIds,
            currency: group.currency,
            totalAmount: netTotal,
            ...(recovery.total > 0 ? { grossAmount: group.total, recoveryOffsetTotal: recovery.total, recoveryOffsets: recovery.offsets } : {}),
            state: zeroNet ? "completed" : "requested",
            requestedAt: now,
            ...(zeroNet ? { completedAt: now, autoCompleted: true, adminNote: "Auto-completed by the system: the full payout was applied to outstanding tutor recoveries; no transfer required." } : {}),
            ledgerEntry: ledger._id,
          }], { session });

          // Advance each booking to payoutStatus=processing — compare-and-set
          // so only bookings still in "pending" are moved.
          const updated = await Booking.updateMany(
            { _id: { $in: group.bookingIds }, payoutStatus: "pending" },
            {
              $set: zeroNet
                ? {
                  payoutStatus: "paid",
                  payoutProcessingAt: now,
                  payoutPaidAt: now,
                  payoutSettlementReference: transferRef,
                  payoutSettlementMethod: "recovery_offset",
                  payoutNote: `Payout fully applied to outstanding tutor recoveries: ${transferRef}`,
                  payoutRequestedAt: now,
                }
                : {
                  payoutStatus: "processing",
                  payoutProcessingAt: now,
                  payoutNote: `Payout requested: ${transferRef}`,
                  payoutRequestedAt: now,
                },
            },
            { session }
          );

          if (updated.modifiedCount !== group.bookingIds.length) {
            throw new PayoutError(409, "BOOKINGS_STATE_CHANGED", "Some bookings changed state during the payout transaction");
          }

          if (zeroNet) {
            await logAudit({
              action: "payout_auto_completed_by_recovery",
              entity: "TutorPayout",
              targetId: transferRef,
              metadata: { tutor: String(group.tutorId), currency: group.currency, grossAmount: group.total, recoveryOffsetTotal: recovery.total, recoveries: recovery.offsets.map((o) => String(o.recovery)), bookings: group.bookingIds.length },
            }, session);
            autoCompleted = { transferRef, offset: recovery.total, currency: group.currency };
          }

          logger.info(
            { transferRef, tutorId: group.tutorId, currency: group.currency, amount: netTotal, recoveryOffset: recovery.total, bookings: group.bookingIds.length, payoutId: payout._id },
            "Payout requested — manual transfer required"
          );
        });
        result.requested++;
        if (autoCompleted) await notifyPayoutFullyOffset(group.tutorId, autoCompleted);
      } catch (err) {
        if ((err instanceof PayoutError && (err.code === "BOOKINGS_ALREADY_CLAIMED" || err.code === "BOOKINGS_STATE_CHANGED"))
          || (err instanceof RecoveryError && err.code === "RECOVERY_STATE_CHANGED")) {
          result.skippedAlreadyPending++;
          logger.debug({ tutorId: group.tutorId, currency: group.currency }, "Payout group skipped — bookings claimed by concurrent scan");
        } else {
          result.failed++;
          const msg = err instanceof Error ? err.message : "unknown error";
          result.errors.push(`Payout for tutor ${group.tutorId} (${group.currency}): ${msg}`);
          logger.error({ err, tutorId: group.tutorId, currency: group.currency }, "Failed to create payout request");
        }
      } finally {
        await session.endSession();
      }
    }
  } catch (err) {
    result.errors.push(`Scan error: ${err instanceof Error ? err.message : "unknown error"}`);
    logger.error({ err }, "Failed to scan pending payouts");
  }

  return result;
}

/** Best-effort, after commit: only the scan that actually created the batch reaches this. */
async function notifyPayoutFullyOffset(tutorId: mongoose.Types.ObjectId, info: { transferRef: string; offset: number; currency: string }): Promise<void> {
  try {
    const message = `Your payout ${info.transferRef} of ${info.currency} ${info.offset} was fully applied to an amount you owe from an earlier refund, so no transfer is due. You can see the details under "Amounts owed".`;
    await NotificationService.publishEvent(String(tutorId), "payout.applied_to_balance", {
      title: "Payout applied to an outstanding amount",
      message,
      type: "payout",
      subject: "TUTORERA® — Payout applied to an outstanding amount",
      html: renderTransactionalEmail({
        subject: "TUTORERA® — Payout applied to an outstanding amount", emailCategory: "Payout", emailHeading: "Payout applied to an outstanding amount",
        emailSubheading: info.transferRef, openingMessage: message,
        mainMessage: "A refund was paid to a student after your earlier payout, so the amount is recovered from your next payout(s). No action is needed.",
        includeSecurityNotice: true,
      }),
      relatedEntityType: "TutorPayout",
      relatedEntityId: info.transferRef,
    });
  } catch (err) {
    logger.error({ err, transferRef: info.transferRef }, "Failed to notify tutor of fully offset payout");
  }
}

export interface PayoutInitiationInput {
  transferRef: string;
  adminId: string;
  /** External transaction reference of the transfer the admin just made. */
  settlementReference: string;
}

/**
 * Step 1 of 2: the first finance admin records that they made the external transfer and
 * the reference of that transfer. This does NOT mark anything paid.
 */
export async function initiatePayoutTransfer(input: PayoutInitiationInput): Promise<void> {
  const settlementReference = input.settlementReference?.trim() ?? "";
  if (settlementReference.length < MIN_REFERENCE_LENGTH) {
    throw new PayoutError(400, "SETTLEMENT_REFERENCE_REQUIRED", `settlementReference is required (at least ${MIN_REFERENCE_LENGTH} characters)`);
  }
  const updated = await TutorPayout.findOneAndUpdate(
    { transferRef: input.transferRef, state: "requested" },
    { $set: { state: "initiated", initiatedBy: new mongoose.Types.ObjectId(input.adminId), dispatchedAt: new Date(), settlementReference } },
    { new: true }
  );
  if (!updated) {
    const exists = await TutorPayout.exists({ transferRef: input.transferRef });
    if (!exists) throw new PayoutError(404, "PAYOUT_NOT_FOUND", `Payout ${input.transferRef} not found`);
    throw new PayoutError(409, "PAYOUT_NOT_REQUESTED", `Payout ${input.transferRef} is not awaiting an external transfer`);
  }
  logger.info({ transferRef: input.transferRef, adminId: input.adminId, settlementReference }, "Payout transfer recorded; awaiting second reviewer");
}

export interface PayoutCompletionInput {
  transferRef: string;
  /** Independently checked proof (statement line, provider receipt, ...). */
  evidenceRef: string;
  /** Must equal the reference recorded at initiation. */
  settlementReference: string;
  adminId: string;
  adminNote?: string;
}

/**
 * Step 2 of 2: a DIFFERENT finance admin confirms the transfer. Requires that the payout was
 * initiated, that the reviewer is not the initiator, that the settlement reference matches
 * the one recorded at initiation, and that written evidence is supplied.
 *
 * Never marks a payout paid from a report or a single actor alone.
 */
export async function markPayoutComplete(input: PayoutCompletionInput): Promise<void> {
  if ((input.evidenceRef?.trim().length ?? 0) < MIN_REFERENCE_LENGTH) {
    throw new PayoutError(400, "PAYOUT_EVIDENCE_REQUIRED", `evidenceRef is required (at least ${MIN_REFERENCE_LENGTH} characters)`);
  }
  if ((input.settlementReference?.trim().length ?? 0) < MIN_REFERENCE_LENGTH) {
    throw new PayoutError(400, "SETTLEMENT_REFERENCE_REQUIRED", `settlementReference is required (at least ${MIN_REFERENCE_LENGTH} characters)`);
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const payout = await TutorPayout.findOne({ transferRef: input.transferRef }, null, { session });
      if (!payout) throw new PayoutError(404, "PAYOUT_NOT_FOUND", `Payout ${input.transferRef} not found`);
      if (payout.state === "completed") throw new PayoutError(409, "PAYOUT_ALREADY_COMPLETED", `Payout ${input.transferRef} is already completed`);
      if (payout.state !== "initiated" || !payout.initiatedBy) {
        throw new PayoutError(409, "PAYOUT_NOT_INITIATED", `Payout ${input.transferRef} cannot be completed from state ${payout.state}; the transfer must be recorded first`);
      }
      if (payout.initiatedBy.toString() === input.adminId) {
        throw new PayoutError(403, "SECOND_REVIEWER_REQUIRED", "Completion must be performed by a different finance reviewer than the one who recorded the transfer.");
      }
      if (payout.settlementReference !== input.settlementReference.trim()) {
        throw new PayoutError(409, "PAYOUT_REFERENCE_MISMATCH", "The settlement reference must match the transfer that was recorded.");
      }

      const now = new Date();
      const reviewer = new mongoose.Types.ObjectId(input.adminId);
      payout.state = "completed";
      payout.completedAt = now;
      payout.evidenceRef = input.evidenceRef.trim();
      payout.actionedBy = reviewer;
      payout.adminNote = input.adminNote?.trim();
      await payout.save({ session });

      const settled = await Booking.updateMany(
        { _id: { $in: payout.bookings }, payoutStatus: "processing" },
        {
          $set: {
            payoutStatus: "paid",
            payoutPaidAt: now,
            payoutSettlementReference: payout.settlementReference,
            payoutSettlementMethod: "manual",
            payoutEvidenceReference: input.evidenceRef.trim().slice(0, 300),
            payoutInitiatedBy: payout.initiatedBy,
            payoutVerifiedBy: reviewer,
          },
        },
        { session }
      );
      // The batch is now final: receivables raised while it was processing become recoverable (idempotent).
      await activatePendingRecoveries(payout.bookings, session);
      // Every booking must still be waiting on this batch. If one was changed meanwhile, abort the
      // whole transaction rather than pay a booking that may already have been settled.
      if (settled.modifiedCount !== payout.bookings.length) {
        throw new PayoutError(409, "PAYOUT_BOOKINGS_CHANGED", "One or more bookings in this payout changed state; review them before completing.");
      }

      await PaymentLedger.findByIdAndUpdate(
        payout.ledgerEntry,
        { $set: { eventType: "payout.completed", status: "succeeded", settlementStatus: "settled", "metadata.evidenceRef": input.evidenceRef.trim(), "metadata.settlementReference": payout.settlementReference } },
        { session }
      );

      logger.info(
        { transferRef: input.transferRef, initiatedBy: payout.initiatedBy, verifiedBy: input.adminId, tutorId: payout.tutor, amount: payout.totalAmount, currency: payout.currency },
        "Payout completed with two finance reviewers"
      );
    });
  } finally {
    await session.endSession();
  }
}

export interface PayoutFailureInput {
  transferRef: string;
  adminId: string;
  adminNote: string;
}

/**
 * Mark a payout as failed and return bookings to payoutStatus=pending so they
 * will be picked up on the next scan. Allowed before completion, by any authorised admin.
 */
export async function markPayoutFailed(input: PayoutFailureInput): Promise<void> {
  if (!input.adminNote?.trim()) {
    throw new PayoutError(400, "ADMIN_NOTE_REQUIRED", "adminNote is required when marking a payout failed");
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const payout = await TutorPayout.findOne({ transferRef: input.transferRef }, null, { session });
      if (!payout) throw new PayoutError(404, "PAYOUT_NOT_FOUND", `Payout ${input.transferRef} not found`);
      // "initiated" means an external transfer was already recorded — money may
      // already have been sent. Only pending/requested payouts (no transfer yet)
      // can be failed.
      if (!["pending", "requested"].includes(payout.state)) {
        throw new PayoutError(409, "PAYOUT_NOT_FAILABLE", `Payout ${input.transferRef} cannot be failed from state ${payout.state}`);
      }

      payout.state = "failed";
      payout.actionedBy = new mongoose.Types.ObjectId(input.adminId);
      payout.adminNote = input.adminNote.trim();
      await payout.save({ session });

      // Hand any recovery offsets netted into this batch back to their receivables (idempotent).
      await reverseRecoveryOffsets(payout, session, input.adminId);

      // The tutor was NOT paid, so a refund receivable raised while this batch was processing would double-charge
      // them: cancel it (audited) and put the normal payout hold back on those bookings.
      const refundedWhileProcessing = await cancelPendingRecoveries(payout.bookings, session, `Payout batch ${input.transferRef} failed; the tutor was not paid, nothing to recover`, input.adminId);

      // Return only bookings that are still processing to pending. Paid bookings
      // must stay paid; held bookings must stay held. Never overwrite a terminal
      // state.
      await Booking.updateMany(
        { _id: { $in: payout.bookings }, payoutStatus: "processing" },
        { $set: { payoutStatus: "pending", payoutNote: `Payout failed (${input.transferRef}): ${input.adminNote}` } },
        { session }
      );

      if (refundedWhileProcessing.length) {
        await Booking.updateMany(
          { _id: { $in: refundedWhileProcessing }, payoutStatus: "pending" },
          { $set: { payoutStatus: "held", payoutNote: `Payout failed (${input.transferRef}) after a student refund; payout held` } },
          { session }
        );
      }

      await PaymentLedger.findByIdAndUpdate(
        payout.ledgerEntry,
        { $set: { status: "failed", settlementStatus: "exception", "metadata.failureNote": input.adminNote } },
        { session }
      );

      logger.warn(
        { transferRef: input.transferRef, adminId: input.adminId, tutorId: payout.tutor, note: input.adminNote },
        "Payout marked failed by admin — processing bookings returned to pending"
      );
    });
  } finally {
    await session.endSession();
  }
}

/** List payouts by state for admin review. */
export async function listPayouts(filters: {
  state?: string;
  tutorId?: string;
  page: number;
  limit: number;
}): Promise<{ items: unknown[]; total: number; page: number; pages: number }> {
  const page = Math.max(1, filters.page);
  const limit = Math.min(100, Math.max(1, filters.limit));
  const query: Record<string, unknown> = {};
  if (filters.state && filters.state !== "all") query.state = filters.state;
  if (filters.tutorId) query.tutor = new mongoose.Types.ObjectId(filters.tutorId);

  const [items, total] = await Promise.all([
    TutorPayout.find(query)
      .populate("tutor", "name email")
      .populate("initiatedBy", "name")
      .populate("actionedBy", "name")
      .sort({ requestedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    TutorPayout.countDocuments(query),
  ]);

  return { items, total, page, pages: Math.ceil(total / limit) };
}

export interface PayoutRunResult {
  scanned: number;
  processed: number;
  failed: number;
  errors: string[];
  awaitingApproval: number;
  awaitingIndependentVerification: number;
  approvedRefundsAwaitingSettlement: number;
  paymentExceptionsAwaitingReconciliation: number;
}

// Queue monitoring ONLY. Real bank/wallet transfers are initiated externally,
// then independently attested by finance. In the absence of a provider payout
// API, this worker must never auto-transition a booking to 'paid'.
export async function processPendingPayouts(): Promise<PayoutRunResult> {
  const result: PayoutRunResult = {
    scanned: 0, processed: 0, failed: 0, errors: [],
    awaitingApproval: 0, awaitingIndependentVerification: 0,
    approvedRefundsAwaitingSettlement: 0, paymentExceptionsAwaitingReconciliation: 0,
  };
  try {
    const [pending, processing, refunds, exceptions] = await Promise.all([
      Booking.countDocuments({ status: "completed", paymentStatus: "confirmed", payoutStatus: "pending", payoutRequestedAt: { $exists: true } }),
      Booking.countDocuments({ status: "completed", paymentStatus: "confirmed", payoutStatus: "processing" }),
      RefundRequest.countDocuments({ status: "approved" }),
      PaymentLedger.countDocuments({ settlementStatus: "exception" }),
    ]);
    result.awaitingApproval = pending;
    result.awaitingIndependentVerification = processing;
    result.approvedRefundsAwaitingSettlement = refunds;
    result.paymentExceptionsAwaitingReconciliation = exceptions;
    result.scanned = pending + processing + refunds + exceptions;
    if (result.scanned > 0) logger.warn({ ...result }, "Finance action queue has unresolved transfers or reconciliation exceptions");
  } catch (err: any) {
    result.failed++;
    result.errors.push(`Finance queue scan failed: ${err?.message || "unknown error"}`);
    logger.error({ err }, "Finance queue scan failed");
  }
  return result;
}
