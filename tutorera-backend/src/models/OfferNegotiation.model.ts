import mongoose, { Schema, Document, Types } from "mongoose";
import { minorUnitField } from "./minorUnits";
import minorUnitsDualWrite from "./plugins/minorUnitsDualWrite";

export interface IOfferNegotiation extends Document {
  offer: Types.ObjectId; senderUser: Types.ObjectId; senderRole: "student" | "tutor";
  amount: number;
  amountMinor?: number;
  currency?: string;            // ISO 4217 — the currency of this counter-offer amount
  amountUSD?: number;           // normalised USD equivalent at time of submission
  message?: string; sequenceNumber: number; expiresAt: Date;
  status: "active" | "superseded" | "accepted" | "declined" | "expired";
  flaggedForModeration: boolean;
  respondedAt?: Date;           // when the other party replied
  createdAt: Date;
}
const schema = new Schema<IOfferNegotiation>({
  offer: { type: Schema.Types.ObjectId, ref: "Bid", required: true, index: true },
  senderUser: { type: Schema.Types.ObjectId, ref: "User", required: true },
  senderRole: { type: String, enum: ["student", "tutor"], required: true },
  amount: { type: Number, required: true, min: 1 },
  amountMinor: minorUnitField(),
  // Optional only for legacy history rows. New writes inherit the offer currency.
  currency: { type: String, uppercase: true, trim: true },
  amountUSD: { type: Number, min: 0 },
  message: { type: String, trim: true, maxlength: 500 },
  sequenceNumber: { type: Number, required: true, min: 1 }, expiresAt: { type: Date, required: true },
  status: { type: String, enum: ["active", "superseded", "accepted", "declined", "expired"], default: "active" },
  flaggedForModeration: { type: Boolean, default: false },
  respondedAt: { type: Date },
}, { timestamps: true });
schema.index({ offer: 1, sequenceNumber: 1 }, { unique: true });
schema.plugin(minorUnitsDualWrite, { modelName: "OfferNegotiation" });
export default mongoose.model<IOfferNegotiation>("OfferNegotiation", schema);
