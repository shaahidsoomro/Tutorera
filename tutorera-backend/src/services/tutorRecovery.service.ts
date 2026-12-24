import mongoose, { Types } from "mongoose";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import TutorPayout, { IPayoutRecoveryOffset, ITutorPayout, PayoutState } from "../models/TutorPayout.model";
import TutorRecovery, { ITutorRecovery, TutorRecoverySource, TutorRecoveryStatus } from "../models/TutorRecovery.model";
import { logAudit } from "../utils/logAudit";
import { fromCents, toCents } from "../utils/money";
import { NotificationService } from "./notification.service";
import logger from "../config/logger";

/** Receivables with no recovery progress for this many days are flagged `staleRecovery` (read-only visibility). */
export const STALE_RECOVERY_DAYS = 90;
const MIN_REASON_LENGTH = 12;
const MAX_REASON_LENGTH = 1000;
const LIVE_STATUSES: TutorRecoveryStatus[] = ["open", "partially_recovered"];
/** Payout states in which a batch can still fail (mirrors IN_FLIGHT_PAYOUT_STATES in payout.service). */
const IN_FLIGHT_PAYOUT_STATES: PayoutState[] = ["pending", "requested", "initiated"];
const LEDGER_PROVIDER = "internal_recovery";

export class RecoveryError extends Error {
  constructor(public statusCode: number, public code: string, message: string) {
    super(message);
    this.name = "RecoveryError";
  }
}

type Id = Types.ObjectId | string;
const oid = (id: Id) => (typeof id === "string" ? new mongoose.Types.ObjectId(id) : id);

/** Minor units still owed on a receivable. */
function outstandingCents(r: Pick<ITutorRecovery, "amountOwed" | "amountRecovered" | "amountWrittenOff">): number {
  return toCents(r.amountOwed) - toCents(r.amountRecovered) - toCents(r.amountWrittenOff);
}

function statusFor(owedC: number, recoveredC: number, writtenOffC: number): TutorRecoveryStatus {
  if (recoveredC + writtenOffC >= owedC) return writtenOffC > 0 ? "written_off" : "recovered";
  return recoveredC > 0 ? "partially_recovered" : "open";
}

export function outstandingAmount(r: Pick<ITutorRecovery, "amountOwed" | "amountRecovered" | "amountWrittenOff">): number {
  return fromCents(Math.max(0, outstandingCents(r)));
}

function requireReason(reason: unknown, field = "reason"): string {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < MIN_REASON_LENGTH) {
    throw new RecoveryError(400, "REASON_REQUIRED", `${field} is required (at least ${MIN_REASON_LENGTH} characters)`);
  }
  return text.slice(0, MAX_REASON_LENGTH);
}

// ───────────────────────────── Creation ─────────────────────────────

/** Receivables that still represent money owed or already recovered for a refund (cancelled/written-off do not cover it). */
const COVERING_STATUSES: TutorRecoveryStatus[] = ["pending_batch", "open", "partially_recovered", "recovered"];

/**
 * Cross-source guard: returns the receivable that already covers this booking + amount (any source), or null.
 * One refunded amount must produce exactly one receivable, whichever flow (refund path, dispute, claim) raised it.
 * `ignoreSource`: same-source receivables are governed by the unique (source, sourceId) key instead.
 */
export async function hasRecoveryForBookingAmount(bookingId: Id, amount: number, session?: mongoose.ClientSession, ignoreSource?: TutorRecoverySource): Promise<ITutorRecovery | null> {
  const cents = toCents(amount);
  const candidates = await TutorRecovery.find({ booking: oid(bookingId), status: { $in: COVERING_STATUSES } }).session(session ?? null);
  return candidates.find((r) => toCents(r.amountOwed) === cents && r.source !== ignoreSource) ?? null;
}

/** Best-effort tutor notification (generic wording, no student identity). Call after the creating transaction commits. */
export async function notifyTutorRecoveryCreated(recovery: Pick<ITutorRecovery, "_id" | "tutor" | "currency" | "amountOwed">): Promise<void> {
  try {
    await NotificationService.publishEvent(String(recovery.tutor), "payout.recovery_created", {
      title: "An amount will be recovered from your next payout",
      message: `A refund was issued after your payout, so ${recovery.currency} ${recovery.amountOwed} will be recovered from your next payout(s). You can see the details under "Amounts owed".`,
      type: "payout",
      relatedEntityType: "TutorRecovery",
      relatedEntityId: String(recovery._id),
    });
  } catch (err) {
    logger.error({ err, recovery: String(recovery._id) }, "Failed to notify tutor of recovery");
  }
}

export interface CreateTutorRecoveryInput {
  bookingId: Id;
  source: TutorRecoverySource;
  /** Id of the refund request / dispute / claim that caused the recovery. Unique together with source. */
  sourceId: Id;
  /**
   * The amount refunded to the student (owner policy: the tutor repays the FULL refund, platform commission
   * included, so this can exceed what the tutor received). Capped only by the booking's student total.
   * Major units, rounded to 2 dp.
   */
  amountOwed: number;
  createdBy?: Id;
  note?: string;
  /** Pass the caller's session so the receivable is created atomically with the refund decision. */
  session?: mongoose.ClientSession;
}

/**
 * Create (idempotently) the receivable for a student refund that is owed AFTER the tutor was paid.
 * Calling it again for the same (source, sourceId) returns the existing receivable and writes nothing.
 * It never touches the money that goes to the student.
 *
 * Only bookings whose tutor payout is `processing` or `paid` can carry a receivable; for any other
 * payout state the existing hold flow applies.
 */
export async function createTutorRecovery(input: CreateTutorRecoveryInput): Promise<{ recovery: ITutorRecovery; created: boolean }> {
  const { session } = input;
  const bookingId = oid(input.bookingId);
  const sourceId = oid(input.sourceId);

  const booking = await Booking.findById(bookingId).select("tutor studentTotal currency countryCode payoutStatus").session(session ?? null);
  if (!booking) throw new RecoveryError(404, "BOOKING_NOT_FOUND", "Booking not found");

  const existing = await TutorRecovery.findOne({ source: input.source, sourceId }).session(session ?? null);
  if (existing) {
    if (String(existing.booking) !== String(bookingId) || toCents(input.amountOwed) !== toCents(existing.amountOwed)) {
      throw new RecoveryError(409, "RECOVERY_SOURCE_CONFLICT", "A different recovery already exists for this source");
    }
    return { recovery: existing, created: false };
  }

  // Serialise concurrent creators for one booking (any source): a real write on the booking row makes a second
  // transaction write-conflict and retry, after which the guard below sees the first receivable.
  if (session) await Booking.updateOne({ _id: bookingId }, { $set: { updatedAt: new Date() } }, { session, timestamps: false });
  const covering = await hasRecoveryForBookingAmount(bookingId, input.amountOwed, session, input.source);
  if (covering) return { recovery: covering, created: false };

  if (!["processing", "paid"].includes(booking.payoutStatus)) {
    throw new RecoveryError(409, "RECOVERY_NOT_APPLICABLE", "A tutor recovery applies only when the payout is already processing or paid");
  }
  const currency = (booking.currency || "").toUpperCase();
  if (!currency) throw new RecoveryError(409, "RECOVERY_CURRENCY_MISSING", "Booking has no currency");

  const refundableC = toCents(booking.studentTotal);
  const owedRaw = input.amountOwed;
  if (!Number.isFinite(owedRaw)) throw new RecoveryError(400, "RECOVERY_AMOUNT_INVALID", "amountOwed must be a number");
  const owedC = toCents(owedRaw);
  if (owedC <= 0) throw new RecoveryError(400, "RECOVERY_AMOUNT_INVALID", "amountOwed must be greater than zero");
  if (owedC > refundableC) {
    throw new RecoveryError(400, "RECOVERY_AMOUNT_EXCEEDS_REFUNDABLE", "amountOwed cannot exceed what the student paid for the booking");
  }

  const now = new Date();
  const createdBy = input.createdBy ? oid(input.createdBy) : undefined;
  const doc = {
    tutor: booking.tutor,
    booking: bookingId,
    source: input.source,
    sourceId,
    currency,
    countryCode: booking.countryCode || undefined,
    amountOwed: fromCents(owedC),
    amountRecovered: 0,
    amountWrittenOff: 0,
    // A payout still `processing` is not final: it may fail and hand the money back. Not recoverable until it completes.
    status: (booking.payoutStatus === "processing" ? "pending_batch" : "open") as "pending_batch" | "open",
    revision: 0,
    lastProgressAt: now,
    createdBy,
    history: [{ at: now, action: "created" as const, amount: fromCents(owedC), actor: createdBy, note: input.note?.trim().slice(0, MAX_REASON_LENGTH) }],
  };

  let recovery: ITutorRecovery;
  try {
    [recovery] = await TutorRecovery.create([doc], session ? { session } : undefined);
  } catch (err) {
    // Lost a race outside a transaction: the other writer's receivable is the idempotent answer.
    if ((err as { code?: number }).code === 11000 && !session) {
      const winner = await TutorRecovery.findOne({ source: input.source, sourceId });
      if (winner) return { recovery: winner, created: false };
    }
    throw err;
  }

  await logAudit({
    action: "tutor_recovery_created",
    actorId: createdBy?.toString(),
    entity: "TutorRecovery",
    targetId: recovery._id.toString(),
    metadata: { source: input.source, sourceId: sourceId.toString(), booking: bookingId.toString(), tutor: String(booking.tutor), currency, amountOwed: fromCents(owedC) },
  }, session);
  // With a caller session the notification must wait for the commit: the caller invokes notifyTutorRecoveryCreated.
  if (!session) await notifyTutorRecoveryCreated(recovery);
  return { recovery, created: true };
}

// ───────────────────────────── Payout netting ─────────────────────────────

export interface ApplyOffsetsInput {
  tutorId: Id;
  currency: string;
  /** Booking payouts in this batch, before offsets. */
  grossAmount: number;
  /** Pre-generated _id of the TutorPayout being created. */
  payoutId: Id;
  transferRef: string;
  /** Must be the batch-creation transaction. */
  session: mongoose.ClientSession;
}

export interface ApplyOffsetsResult {
  offsets: IPayoutRecoveryOffset[];
  total: number;
}

/**
 * Net the tutor's live receivables (same currency, oldest first) against a payout batch.
 * Never offsets more than the gross amount, so the net payout is >= 0.
 *
 * Runs inside the batch-creation transaction. Every receivable update is conditional on the
 * revision that was read, so two batches built concurrently for the same tutor cannot both
 * consume the same balance: the loser either write-conflicts (and the transaction retries
 * against fresh data) or fails the guard and the whole batch is rolled back.
 */
export async function applyRecoveryOffsets(input: ApplyOffsetsInput): Promise<ApplyOffsetsResult> {
  const { session } = input;
  const currency = input.currency.toUpperCase();
  const payoutId = oid(input.payoutId);
  const result: ApplyOffsetsResult = { offsets: [], total: 0 };

  let remainingC = toCents(input.grossAmount);
  if (remainingC <= 0) return result;

  const live = await TutorRecovery.find({ tutor: oid(input.tutorId), currency, status: { $in: LIVE_STATUSES } })
    .sort({ createdAt: 1, _id: 1 })
    .session(session);

  const now = new Date();
  for (const recovery of live) {
    if (remainingC <= 0) break;
    const takeC = Math.min(outstandingCents(recovery), remainingC);
    if (takeC <= 0) continue;

    const recoveredC = toCents(recovery.amountRecovered) + takeC;
    const writtenOffC = toCents(recovery.amountWrittenOff);
    const updated = await TutorRecovery.findOneAndUpdate(
      { _id: recovery._id, revision: recovery.revision, status: { $in: LIVE_STATUSES } },
      {
        $set: { amountRecovered: fromCents(recoveredC), status: statusFor(toCents(recovery.amountOwed), recoveredC, writtenOffC), lastProgressAt: now },
        $inc: { revision: 1 },
        $push: { history: { at: now, action: "offset_applied", amount: fromCents(takeC), payout: payoutId, transferRef: input.transferRef } },
      },
      { returnDocument: "after", session }
    );
    if (!updated) throw new RecoveryError(409, "RECOVERY_STATE_CHANGED", "A tutor recovery changed while the payout was being built");

    await PaymentLedger.create([{
      booking: recovery.booking,
      tutor: recovery.tutor,
      provider: LEDGER_PROVIDER,
      providerEventId: `recovery-offset:${recovery._id}:${payoutId}`,
      providerTransactionId: input.transferRef,
      eventType: "payout.recovery_offset",
      status: "succeeded",
      grossAmount: fromCents(takeC),
      currency,
      tutorPayable: 0,
      platformNet: 0,
      settlementStatus: "settled",
      metadata: { recovery: String(recovery._id), payout: String(payoutId), transferRef: input.transferRef, source: recovery.source, sourceId: String(recovery.sourceId) },
    }], { session });

    await logAudit({
      action: "tutor_recovery_offset_applied",
      entity: "TutorRecovery",
      targetId: String(recovery._id),
      metadata: { payout: String(payoutId), transferRef: input.transferRef, amount: fromCents(takeC), amountRecovered: updated.amountRecovered, status: updated.status },
    }, session);

    result.offsets.push({ recovery: recovery._id as Types.ObjectId, amount: fromCents(takeC), appliedAt: now });
    remainingC -= takeC;
  }
  result.total = fromCents(result.offsets.reduce((sum, o) => sum + toCents(o.amount), 0));
  return result;
}

/**
 * Hand a failed batch's offsets back to their receivables. Idempotent: each offset entry is
 * claimed by stamping `reversedAt` first, so a repeat call (or a retried transaction) finds
 * nothing left to reverse. Ledger rows are append-only: the offset row stays and a reversal row is added.
 */
export async function reverseRecoveryOffsets(payout: Pick<ITutorPayout, "_id" | "transferRef" | "currency" | "recoveryOffsets">, session: mongoose.ClientSession, actorId?: Id): Promise<number> {
  let reversed = 0;
  const now = new Date();
  for (const offset of payout.recoveryOffsets ?? []) {
    if (offset.reversedAt) continue;
    const claimed = await TutorPayout.updateOne(
      { _id: payout._id, recoveryOffsets: { $elemMatch: { recovery: offset.recovery, reversedAt: { $exists: false } } } },
      { $set: { "recoveryOffsets.$.reversedAt": now } },
      { session }
    );
    if (claimed.modifiedCount !== 1) continue;

    const recovery = await TutorRecovery.findById(offset.recovery).session(session);
    if (!recovery) continue;
    const amountC = toCents(offset.amount);
    const recoveredC = Math.max(0, toCents(recovery.amountRecovered) - amountC);
    const writtenOffC = toCents(recovery.amountWrittenOff);
    const updated = await TutorRecovery.findOneAndUpdate(
      { _id: recovery._id, revision: recovery.revision },
      {
        $set: { amountRecovered: fromCents(recoveredC), status: statusFor(toCents(recovery.amountOwed), recoveredC, writtenOffC) },
        $inc: { revision: 1 },
        $push: { history: { at: now, action: "offset_reversed", amount: offset.amount, payout: payout._id, transferRef: payout.transferRef, actor: actorId ? oid(actorId) : undefined } },
      },
      { returnDocument: "after", session }
    );
    if (!updated) throw new RecoveryError(409, "RECOVERY_STATE_CHANGED", "A tutor recovery changed while its payout offset was being reversed");

    await PaymentLedger.create([{
      booking: recovery.booking,
      tutor: recovery.tutor,
      provider: LEDGER_PROVIDER,
      providerEventId: `recovery-offset-reversal:${recovery._id}:${payout._id}`,
      providerTransactionId: payout.transferRef,
      eventType: "payout.recovery_offset_reversed",
      status: "succeeded",
      grossAmount: offset.amount,
      currency: payout.currency,
      tutorPayable: 0,
      platformNet: 0,
      settlementStatus: "settled",
      metadata: { recovery: String(recovery._id), payout: String(payout._id), transferRef: payout.transferRef },
    }], { session });

    await logAudit({
      action: "tutor_recovery_offset_reversed",
      actorId: actorId ? String(actorId) : undefined,
      entity: "TutorRecovery",
      targetId: String(recovery._id),
      metadata: { payout: String(payout._id), transferRef: payout.transferRef, amount: offset.amount, amountRecovered: updated.amountRecovered, status: updated.status },
    }, session);
    reversed++;
  }
  return reversed;
}

// ───────────────────────────── Write-off / cancel ─────────────────────────────

async function hasInFlightOffset(recoveryId: Types.ObjectId, session: mongoose.ClientSession): Promise<boolean> {
  return Boolean(await TutorPayout.exists({
    state: { $in: IN_FLIGHT_PAYOUT_STATES },
    recoveryOffsets: { $elemMatch: { recovery: recoveryId, reversedAt: { $exists: false } } },
  }).session(session));
}

export interface RecoveryActionInput {
  /** Set for country-scoped admins: out-of-scope recoveries are reported as not found. */
  countryCode?: string;
  recoveryId: Id;
  actorId: Id;
  actorName?: string;
  reason: string;
}

/**
 * Admin write-off: the platform absorbs the unrecovered balance. Requires a written reason, writes a
 * `platform.absorbed_loss` ledger row and an audit log. Refused while an unsettled batch still holds an
 * offset for this receivable (the batch could fail and hand the money back).
 */
export async function writeOffTutorRecovery(input: RecoveryActionInput): Promise<ITutorRecovery> {
  const reason = requireReason(input.reason);
  const actorId = oid(input.actorId);
  const session = await mongoose.startSession();
  try {
    let out: ITutorRecovery | null = null;
    await session.withTransaction(async () => {
      const recovery = await TutorRecovery.findById(input.recoveryId).session(session);
      if (!recovery || (input.countryCode && recovery.countryCode !== input.countryCode.toUpperCase())) throw new RecoveryError(404, "RECOVERY_NOT_FOUND", "Tutor recovery not found");
      if (!LIVE_STATUSES.includes(recovery.status)) {
        throw new RecoveryError(409, "RECOVERY_NOT_WRITABLE_OFF", `A ${recovery.status} recovery cannot be written off`);
      }
      if (await hasInFlightOffset(recovery._id as Types.ObjectId, session)) {
        throw new RecoveryError(409, "RECOVERY_OFFSET_IN_FLIGHT", "A payout batch holding an offset for this recovery is not settled yet; wait for it to complete or fail");
      }
      const remainingC = outstandingCents(recovery);
      if (remainingC <= 0) throw new RecoveryError(409, "RECOVERY_NOTHING_OUTSTANDING", "Nothing is outstanding on this recovery");

      const now = new Date();
      const writtenOffC = toCents(recovery.amountWrittenOff) + remainingC;
      const updated = await TutorRecovery.findOneAndUpdate(
        { _id: recovery._id, revision: recovery.revision, status: { $in: LIVE_STATUSES } },
        {
          $set: { amountWrittenOff: fromCents(writtenOffC), status: "written_off", writeOffReason: reason },
          $inc: { revision: 1 },
          $push: { history: { at: now, action: "written_off", amount: fromCents(remainingC), actor: actorId, note: reason } },
        },
        { returnDocument: "after", session }
      );
      if (!updated) throw new RecoveryError(409, "RECOVERY_STATE_CHANGED", "The tutor recovery changed; reload and retry");

      await PaymentLedger.create([{
        booking: recovery.booking,
        tutor: recovery.tutor,
        provider: LEDGER_PROVIDER,
        providerEventId: `recovery-writeoff:${recovery._id}`,
        providerTransactionId: `WRITEOFF-${recovery._id}`,
        eventType: "platform.absorbed_loss",
        status: "succeeded",
        grossAmount: fromCents(remainingC),
        currency: recovery.currency,
        tutorPayable: 0,
        platformNet: -fromCents(remainingC),
        settlementStatus: "settled",
        metadata: { recovery: String(recovery._id), reason, actor: String(actorId), source: recovery.source, sourceId: String(recovery.sourceId) },
      }], { session });

      await logAudit({
        action: "tutor_recovery_written_off",
        actor: input.actorName,
        actorId: String(actorId),
        entity: "TutorRecovery",
        targetId: String(recovery._id),
        metadata: { amountAbsorbed: fromCents(remainingC), amountRecovered: updated.amountRecovered, currency: recovery.currency, reason },
      }, session);
      out = updated;
    });
    return out!;
  } finally {
    await session.endSession();
  }
}

/** Cancel a receivable that was raised in error. Only allowed while nothing has been recovered or written off. */
export async function cancelTutorRecovery(input: RecoveryActionInput): Promise<ITutorRecovery> {
  const reason = requireReason(input.reason);
  const actorId = oid(input.actorId);
  const session = await mongoose.startSession();
  try {
    let out: ITutorRecovery | null = null;
    await session.withTransaction(async () => {
      const recovery = await TutorRecovery.findById(input.recoveryId).session(session);
      if (!recovery || (input.countryCode && recovery.countryCode !== input.countryCode.toUpperCase())) throw new RecoveryError(404, "RECOVERY_NOT_FOUND", "Tutor recovery not found");
      if (!["open", "pending_batch"].includes(recovery.status) || recovery.amountRecovered !== 0 || recovery.amountWrittenOff !== 0) {
        throw new RecoveryError(409, "RECOVERY_NOT_CANCELLABLE", "Only an open recovery with nothing recovered can be cancelled");
      }
      if (await hasInFlightOffset(recovery._id as Types.ObjectId, session)) {
        throw new RecoveryError(409, "RECOVERY_OFFSET_IN_FLIGHT", "A payout batch holds an offset for this recovery");
      }
      const now = new Date();
      const updated = await TutorRecovery.findOneAndUpdate(
        { _id: recovery._id, revision: recovery.revision, status: { $in: ["open", "pending_batch"] }, amountRecovered: 0, amountWrittenOff: 0 },
        {
          $set: { status: "cancelled", cancelReason: reason },
          $inc: { revision: 1 },
          $push: { history: { at: now, action: "cancelled", actor: actorId, note: reason } },
        },
        { returnDocument: "after", session }
      );
      if (!updated) throw new RecoveryError(409, "RECOVERY_STATE_CHANGED", "The tutor recovery changed; reload and retry");
      await logAudit({
        action: "tutor_recovery_cancelled",
        actor: input.actorName,
        actorId: String(actorId),
        entity: "TutorRecovery",
        targetId: String(recovery._id),
        metadata: { amountOwed: recovery.amountOwed, currency: recovery.currency, reason },
      }, session);
      out = updated;
    });
    return out!;
  } finally {
    await session.endSession();
  }
}

/**
 * Used by the refund verification step: when a booking's payout was never actually settled
 * (its batch failed after the recovery was raised) the receivable no longer applies. Cancels it
 * only when nothing has been recovered; otherwise leaves it for finance and reports false.
 */
export async function cancelUnsettledRecovery(source: TutorRecoverySource, sourceId: Id, session: mongoose.ClientSession, note: string): Promise<boolean> {
  const recovery = await TutorRecovery.findOne({ source, sourceId: oid(sourceId), status: { $in: ["open", "pending_batch"] }, amountRecovered: 0, amountWrittenOff: 0 }).session(session);
  if (!recovery) return false;
  const updated = await TutorRecovery.findOneAndUpdate(
    { _id: recovery._id, revision: recovery.revision, status: { $in: ["open", "pending_batch"] }, amountRecovered: 0 },
    { $set: { status: "cancelled", cancelReason: note }, $inc: { revision: 1 }, $push: { history: { at: new Date(), action: "cancelled", note } } },
    { returnDocument: "after", session }
  );
  if (!updated) return false;
  await logAudit({ action: "tutor_recovery_cancelled", entity: "TutorRecovery", targetId: String(recovery._id), metadata: { reason: note, automatic: true } }, session);
  return true;
}

// ───────────────── pending_batch transitions (batch completion / failure) ─────────────────

/**
 * A payout batch (or booking-level payout) completed: its bookings' `pending_batch` receivables become `open`
 * (eligible for netting). Idempotent: only `pending_batch` rows move, each guarded by its revision, so a repeat
 * call or a retried transaction changes nothing. Runs inside the completion transaction.
 */
export async function activatePendingRecoveries(bookingIds: Id[], session: mongoose.ClientSession): Promise<number> {
  const pending = await TutorRecovery.find({ booking: { $in: bookingIds.map(oid) }, status: "pending_batch" }).session(session);
  let n = 0;
  const now = new Date();
  for (const recovery of pending) {
    const updated = await TutorRecovery.findOneAndUpdate(
      { _id: recovery._id, revision: recovery.revision, status: "pending_batch" },
      { $set: { status: "open", lastProgressAt: now }, $inc: { revision: 1 }, $push: { history: { at: now, action: "activated", note: "Payout batch completed; receivable is now recoverable" } } },
      { returnDocument: "after", session }
    );
    if (!updated) continue; // another transaction moved it first
    await logAudit({ action: "tutor_recovery_activated", entity: "TutorRecovery", targetId: String(recovery._id), metadata: { booking: String(recovery.booking), amountOwed: recovery.amountOwed } }, session);
    n++;
  }
  return n;
}

/**
 * A payout batch failed: the tutor was not paid and the platform got the money back, so recovering the refund would
 * double-charge them. Their `pending_batch` receivables are cancelled (audited). Returns the affected booking ids so
 * the caller can re-apply the normal payout hold.
 */
export async function cancelPendingRecoveries(bookingIds: Id[], session: mongoose.ClientSession, reason: string, actorId?: Id): Promise<Types.ObjectId[]> {
  const pending = await TutorRecovery.find({ booking: { $in: bookingIds.map(oid) }, status: "pending_batch" }).session(session);
  const affected: Types.ObjectId[] = [];
  const now = new Date();
  for (const recovery of pending) {
    const updated = await TutorRecovery.findOneAndUpdate(
      { _id: recovery._id, revision: recovery.revision, status: "pending_batch" },
      { $set: { status: "cancelled", cancelReason: reason }, $inc: { revision: 1 }, $push: { history: { at: now, action: "cancelled", actor: actorId ? oid(actorId) : undefined, note: reason } } },
      { returnDocument: "after", session }
    );
    if (!updated) continue;
    await logAudit({ action: "tutor_recovery_cancelled", actorId: actorId ? String(actorId) : undefined, entity: "TutorRecovery", targetId: String(recovery._id), metadata: { reason, automatic: true, booking: String(recovery.booking) } }, session);
    affected.push(recovery.booking as Types.ObjectId);
  }
  return affected;
}

// ───────────────────────────── Reads ─────────────────────────────

export interface ListRecoveriesFilter {
  status?: string;
  tutorId?: string;
  currency?: string;
  /** Set for country-scoped admins: only recoveries of this booking country are visible. */
  countryCode?: string;
  stale?: boolean;
  page: number;
  limit: number;
}

function staleCutoff(now = new Date()): Date {
  return new Date(now.getTime() - STALE_RECOVERY_DAYS * 24 * 60 * 60 * 1000);
}

function isStale(r: Pick<ITutorRecovery, "status" | "lastProgressAt" | "createdAt">, now = new Date()): boolean {
  return LIVE_STATUSES.includes(r.status) && new Date(r.lastProgressAt ?? r.createdAt) < staleCutoff(now);
}

type Lean = Pick<ITutorRecovery, "amountOwed" | "amountRecovered" | "amountWrittenOff" | "status" | "lastProgressAt" | "createdAt">;

/** Admin projection: adds the outstanding balance and the read-only stale flag. */
export function toAdminRecoveryView<T extends Lean>(r: T) {
  return { ...r, outstanding: outstandingAmount(r), staleRecovery: isStale(r) };
}

export async function listTutorRecoveries(filters: ListRecoveriesFilter) {
  const page = Math.max(1, filters.page);
  const limit = Math.min(100, Math.max(1, filters.limit));
  const query: Record<string, unknown> = {};
  if (filters.status && filters.status !== "all") query.status = filters.status;
  if (filters.tutorId) query.tutor = new mongoose.Types.ObjectId(filters.tutorId);
  if (filters.currency) query.currency = filters.currency.toUpperCase();
  if (filters.countryCode) query.countryCode = filters.countryCode.toUpperCase();
  if (filters.stale) {
    query.status = { $in: LIVE_STATUSES };
    query.lastProgressAt = { $lt: staleCutoff() };
  }
  const { status: _status, lastProgressAt: _lp, ...scope } = query;
  const [items, total, countRows] = await Promise.all([
    TutorRecovery.find(query).select("-history").populate("tutor", "name email").sort({ createdAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    TutorRecovery.countDocuments(query),
    TutorRecovery.aggregate([{ $match: scope }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  const counts: Record<string, number> = {};
  for (const row of countRows) counts[row._id] = row.n;
  return { items: items.map((i) => toAdminRecoveryView(i as unknown as Lean & typeof i)), total, page, pages: Math.ceil(total / limit), counts };
}

export async function getTutorRecoveryDetail(id: string, countryCode?: string) {
  const recovery = await TutorRecovery.findById(id).populate("tutor", "name email").lean();
  // Out-of-scope rows look exactly like missing ones (no existence leak).
  if (!recovery || (countryCode && recovery.countryCode !== countryCode.toUpperCase())) return null;
  return toAdminRecoveryView(recovery as unknown as Lean & typeof recovery);
}

/**
 * Tutor-facing view. Deliberately contains no student identity, no internal notes, no admin ids:
 * only what is owed, what has been netted off, and against which payout batch.
 */
export async function listMyRecoveries(tutorId: Id) {
  const rows = await TutorRecovery.find({ tutor: oid(tutorId), status: { $ne: "cancelled" } }).sort({ createdAt: -1 }).lean();
  const items = rows.map((r) => ({
    id: String(r._id),
    bookingRef: String(r.booking),
    reasonType: r.source === "refund_request" ? "refund" : r.source === "billing_dispute" ? "billing_dispute" : r.source === "guarantee_claim" ? "guarantee_claim" : "adjustment",
    currency: r.currency,
    amountOwed: r.amountOwed,
    amountRecovered: r.amountRecovered,
    amountWrittenOff: r.amountWrittenOff,
    // pending_batch: the payout it relates to is not final yet, so nothing is owed for now.
    outstanding: r.status === "pending_batch" ? 0 : outstandingAmount(r),
    ...(r.status === "pending_batch" ? { amountPendingConfirmation: r.amountOwed } : {}),
    status: r.status === "pending_batch" ? "pending_confirmation" : r.status,
    createdAt: r.createdAt,
    offsets: r.history
      .filter((h) => h.action === "offset_applied" || h.action === "offset_reversed")
      .map((h) => ({ type: h.action === "offset_applied" ? "applied" : "reversed", amount: h.amount, transferRef: h.transferRef, at: h.at })),
  }));
  const outstandingByCurrency: Record<string, number> = {};
  const pendingConfirmationByCurrency: Record<string, number> = {};
  for (const item of items) {
    if (item.status === "pending_confirmation") {
      pendingConfirmationByCurrency[item.currency] = fromCents(toCents(pendingConfirmationByCurrency[item.currency] ?? 0) + toCents(item.amountOwed));
    } else if (LIVE_STATUSES.includes(item.status as TutorRecoveryStatus)) {
      outstandingByCurrency[item.currency] = fromCents(toCents(outstandingByCurrency[item.currency] ?? 0) + toCents(item.outstanding));
    }
  }
  return { items, outstandingByCurrency, pendingConfirmationByCurrency };
}
