import mongoose, { Document, Schema, Types } from "mongoose";
import { minorUnitField } from "./minorUnits";
import minorUnitsDualWrite from "./plugins/minorUnitsDualWrite";

/**
 * A receivable the platform holds against a tutor: money refunded to a student AFTER the
 * tutor was already paid (or has a payout in flight). It is recovered from the tutor's next
 * payout batch(es) and whatever cannot be recovered is explicitly written off (absorbed).
 *
 * Money convention (same as Booking / TutorPayout / PaymentLedger): major-unit decimal
 * Numbers rounded to 2 dp with `roundMoney`; all arithmetic is done in integer minor units.
 */
export type TutorRecoverySource = "refund_request" | "billing_dispute" | "guarantee_claim" | "manual";
/**
 * pending_batch: the tutor's payout batch is still `processing` (not final). The receivable is NOT eligible for
 * netting; it becomes `open` when the batch completes, or `cancelled` if the batch fails (the tutor was not paid).
 */
export type TutorRecoveryStatus = "pending_batch" | "open" | "partially_recovered" | "recovered" | "written_off" | "cancelled";
export type TutorRecoveryHistoryAction =
  | "created"
  | "offset_applied"
  | "offset_reversed"
  | "activated"
  | "written_off"
  | "cancelled";

export interface ITutorRecoveryHistory {
  at: Date;
  action: TutorRecoveryHistoryAction;
  amount?: number;
  amountMinor?: number;
  /** TutorPayout batch the offset belongs to. */
  payout?: Types.ObjectId;
  transferRef?: string;
  actor?: Types.ObjectId;
  /** Internal note / mandatory reason (admin-only; never shown to the tutor). */
  note?: string;
}

export interface ITutorRecovery extends Document {
  tutor: Types.ObjectId;
  booking: Types.ObjectId;
  source: TutorRecoverySource;
  sourceId: Types.ObjectId;
  currency: string;
  /** Booking country at creation; scopes country_admin reads. */
  countryCode?: string;
  amountOwed: number;
  amountOwedMinor?: number;
  amountRecovered: number;
  amountRecoveredMinor?: number;
  amountWrittenOff: number;
  amountWrittenOffMinor?: number;
  status: TutorRecoveryStatus;
  /** Optimistic-concurrency counter: every mutation is conditional on, and increments, it. */
  revision: number;
  /** Last time an offset was applied (or creation); drives the stale-receivable flag. */
  lastProgressAt: Date;
  writeOffReason?: string;
  cancelReason?: string;
  history: ITutorRecoveryHistory[];
  createdBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const historySchema = new Schema<ITutorRecoveryHistory>(
  {
    at: { type: Date, required: true },
    action: { type: String, enum: ["created", "offset_applied", "offset_reversed", "activated", "written_off", "cancelled"], required: true },
    amount: { type: Number, min: 0 },
    amountMinor: minorUnitField(),
    payout: { type: Schema.Types.ObjectId, ref: "TutorPayout" },
    transferRef: { type: String },
    actor: { type: Schema.Types.ObjectId, ref: "User" },
    note: { type: String, maxlength: 1000 },
  },
  { _id: false }
);

const tutorRecoverySchema = new Schema<ITutorRecovery>(
  {
    tutor: { type: Schema.Types.ObjectId, ref: "User", required: true },
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true, index: true },
    source: { type: String, enum: ["refund_request", "billing_dispute", "guarantee_claim", "manual"], required: true },
    sourceId: { type: Schema.Types.ObjectId, required: true },
    currency: { type: String, required: true, uppercase: true, trim: true },
    countryCode: { type: String, uppercase: true, trim: true, index: true },
    amountOwed: { type: Number, required: true, min: 0.01 },
    amountOwedMinor: minorUnitField(),
    amountRecovered: { type: Number, default: 0, min: 0 },
    amountRecoveredMinor: minorUnitField(),
    amountWrittenOff: { type: Number, default: 0, min: 0 },
    amountWrittenOffMinor: minorUnitField(),
    status: { type: String, enum: ["pending_batch", "open", "partially_recovered", "recovered", "written_off", "cancelled"], default: "open" },
    revision: { type: Number, default: 0 },
    lastProgressAt: { type: Date, required: true },
    writeOffReason: { type: String, trim: true, maxlength: 1000 },
    cancelReason: { type: String, trim: true, maxlength: 1000 },
    history: { type: [historySchema], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

// Idempotency: one receivable per (source, sourceId).
tutorRecoverySchema.index({ source: 1, sourceId: 1 }, { unique: true });
// Payout netting: a tutor's open receivables in one currency, oldest first.
tutorRecoverySchema.index({ tutor: 1, currency: 1, status: 1, createdAt: 1, _id: 1 });
// Admin list / stale detection.
tutorRecoverySchema.index({ status: 1, lastProgressAt: 1 });

tutorRecoverySchema.plugin(minorUnitsDualWrite, { modelName: "TutorRecovery" });
export default mongoose.model<ITutorRecovery>("TutorRecovery", tutorRecoverySchema);
