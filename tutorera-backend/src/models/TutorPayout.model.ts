import mongoose, { Document, Schema, Types } from "mongoose";
import { minorUnitField } from "./minorUnits";
import minorUnitsDualWrite from "./plugins/minorUnitsDualWrite";

export type PayoutState =
  | "pending"      // Identified as eligible; not yet sent to admin
  | "requested"    // Admin notified; external transfer not yet recorded
  | "initiated"    // First admin recorded the external transfer; awaiting a second reviewer
  | "completed"    // Admin confirmed transfer with evidence reference
  | "failed"       // Transfer failed; booking returns to payoutStatus=pending
  | "cancelled";   // Voided before transfer (e.g. booking disputed)

/** One tutor receivable netted against a payout batch (see TutorRecovery). */
export interface IPayoutRecoveryOffset {
  recovery: Types.ObjectId;
  amount: number;
  amountMinor?: number;
  appliedAt: Date;
  /** Set when the batch failed and the offset was handed back to the receivable. */
  reversedAt?: Date;
}

export interface ITutorPayout extends Document {
  /** Globally unique, stable reference for this transfer (PYOUT-<nanoid>). */
  transferRef: string;
  tutor: Types.ObjectId;
  /** Bookings included in this payout batch. */
  bookings: Types.ObjectId[];
  currency: string;
  /** Net amount to transfer: sum of booking payouts minus recoveryOffsetTotal. May be 0, never negative. */
  totalAmount: number;
  totalAmountMinor?: number;
  /** Sum of the booking payouts before recovery offsets. Absent on batches created before recoveries existed. */
  grossAmount?: number;
  grossAmountMinor?: number;
  /** Total clawed back from this batch to settle TutorRecovery receivables. */
  recoveryOffsetTotal?: number;
  recoveryOffsetTotalMinor?: number;
  recoveryOffsets?: IPayoutRecoveryOffset[];
  /** True when the system completed a zero-net batch (fully offset by tutor recoveries) without a transfer. */
  autoCompleted?: boolean;
  state: PayoutState;
  /** ISO 4217 currency code — must match totalAmount denomination. */
  requestedAt: Date;
  /** Set when the first admin records the external transfer (state -> initiated). */
  dispatchedAt?: Date;
  /** Admin who recorded the external transfer. Must differ from the admin who completes it. */
  initiatedBy?: Types.ObjectId;
  /** External transaction reference recorded at initiation; completion must repeat it exactly. */
  settlementReference?: string;
  /** Set only when admin supplies evidence of receipt. */
  completedAt?: Date;
  /** External reference the admin supplies (bank txn id, provider ref, etc.). */
  evidenceRef?: string;
  /** Admin who actioned the completion or failure. */
  actionedBy?: Types.ObjectId;
  /** Free-text note from admin (required on failure). */
  adminNote?: string;
  /** Ledger row created for this payout request. */
  ledgerEntry?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const tutorPayoutSchema = new Schema<ITutorPayout>(
  {
    transferRef: { type: String, required: true, unique: true, index: true },
    tutor: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    bookings: [{ type: Schema.Types.ObjectId, ref: "Booking" }],
    currency: { type: String, required: true, trim: true },
    totalAmount: { type: Number, required: true, min: 0 },
    totalAmountMinor: minorUnitField(),
    grossAmount: { type: Number, min: 0 },
    grossAmountMinor: minorUnitField(),
    recoveryOffsetTotal: { type: Number, default: 0, min: 0 },
    recoveryOffsetTotalMinor: minorUnitField(),
    autoCompleted: { type: Boolean },
    recoveryOffsets: [{
      _id: false,
      recovery: { type: Schema.Types.ObjectId, ref: "TutorRecovery", required: true },
      amount: { type: Number, required: true, min: 0.01 },
      amountMinor: minorUnitField(),
      appliedAt: { type: Date, required: true },
      reversedAt: { type: Date },
    }],
    state: {
      type: String,
      enum: ["pending", "requested", "initiated", "completed", "failed", "cancelled"],
      required: true,
      default: "pending",
      index: true,
    },
    requestedAt: { type: Date, required: true },
    dispatchedAt: { type: Date },
    initiatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    settlementReference: { type: String, trim: true },
    completedAt: { type: Date },
    evidenceRef: { type: String, trim: true },
    actionedBy: { type: Schema.Types.ObjectId, ref: "User" },
    adminNote: { type: String, trim: true, maxlength: 1000 },
    ledgerEntry: { type: Schema.Types.ObjectId, ref: "PaymentLedger" },
  },
  { timestamps: true }
);

tutorPayoutSchema.index({ tutor: 1, state: 1, requestedAt: -1 });
tutorPayoutSchema.index({ state: 1, requestedAt: 1 });
tutorPayoutSchema.index({ "recoveryOffsets.recovery": 1, state: 1 });

tutorPayoutSchema.plugin(minorUnitsDualWrite, { modelName: "TutorPayout" });
export default mongoose.model<ITutorPayout>("TutorPayout", tutorPayoutSchema);
