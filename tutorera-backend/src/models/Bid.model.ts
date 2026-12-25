import mongoose, { Schema, Document, Types } from "mongoose";
import type { MarketplaceFeeQuote } from "../services/pricing.service";
import { minorUnitField } from "./minorUnits";
import minorUnitsDualWrite from "./plugins/minorUnitsDualWrite";

export interface IBid extends Document {
  request: Types.ObjectId;
  tutor: Types.ObjectId;
  amount: number;
  amountMinor?: number;
  currency: string;
  originalAmount?: number;
  originalCurrency?: string;
  convertedRequestAmount?: number;
  exchangeRate?: number;
  message: string;
  initialStudentRate: number;
  pricingUnit: "hour" | "session" | "month" | "course";
  availability?: string;
  expiresAt: Date;
  viewedAt?: Date;
  renewedAt?: Date;
  renewalCount: number;
  flaggedForModeration: boolean;
  moderationReasons: string[];
  expiryReminderSentAt?: Date;
  status: "pending" | "submitted" | "viewed" | "countered" | "payment_pending" | "accepted" | "rejected" | "withdrawn" | "expired" | "not_selected";
  paymentPendingExpiresAt?: Date;
  paymentReservationId?: string;
  paymentOutcomeUnknown?: boolean;
  checkoutStartedAt?: Date;
  /** Alert tracking only (stale-checkout-digest); never read for money decisions. */
  staleAlertedAt?: Date;
  staleCriticalAlertedAt?: Date;
  feeQuote?: MarketplaceFeeQuote;
  isDirect: boolean;
  shortlistedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const bidSchema = new Schema<IBid>(
  {
    request: { type: Schema.Types.ObjectId, ref: "Request", required: true },
    tutor: { type: Schema.Types.ObjectId, ref: "User", required: true },
    amount: { type: Number, required: true, min: 0 },
    amountMinor: minorUnitField(),
    // The request currency is authoritative. Controller paths always set this;
    // it stays optional at schema level so historical records remain readable
    // until the additive migration has completed.
    currency: { type: String, uppercase: true, trim: true },
    originalAmount: { type: Number },
    originalCurrency: { type: String, trim: true },
    convertedRequestAmount: { type: Number },
    exchangeRate: { type: Number, default: 1.0 },
    initialStudentRate: { type: Number, required: true, min: 0 },
    pricingUnit: { type: String, enum: ["hour", "session", "month", "course"], default: "hour" },
    availability: { type: String, trim: true, maxlength: 300 },
    expiresAt: { type: Date, required: true },
    viewedAt: { type: Date },
    renewedAt: { type: Date },
    renewalCount: { type: Number, default: 0, min: 0 },
    flaggedForModeration: { type: Boolean, default: false },
    moderationReasons: [{ type: String }],
    expiryReminderSentAt: { type: Date },
    message: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: ["pending", "submitted", "viewed", "countered", "payment_pending", "accepted", "rejected", "withdrawn", "expired", "not_selected"],
      default: "submitted",
    },
    paymentPendingExpiresAt: { type: Date },
    paymentReservationId: { type: String },
    paymentOutcomeUnknown: { type: Boolean, default: false },
    checkoutStartedAt: { type: Date },
    staleAlertedAt: { type: Date },
    staleCriticalAlertedAt: { type: Date },
    feeQuote: { type: Schema.Types.Mixed },
    isDirect: { type: Boolean, default: false },
    shortlistedAt: { type: Date },
  },
  { timestamps: true }
);

bidSchema.index({ request: 1, tutor: 1 }, { unique: true });
bidSchema.index({ expiresAt: 1, status: 1 });
bidSchema.index({ tutor: 1, createdAt: -1 });
bidSchema.index({ status: 1, paymentOutcomeUnknown: 1, paymentPendingExpiresAt: 1 });
bidSchema.index({ status: 1, checkoutStartedAt: 1, paymentPendingExpiresAt: 1 });

bidSchema.plugin(minorUnitsDualWrite, { modelName: "Bid" });
export default mongoose.model<IBid>("Bid", bidSchema);
