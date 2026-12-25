import mongoose, { Schema, Types } from "mongoose";
import { minorUnitField } from "./minorUnits";
import minorUnitsDualWrite from "./plugins/minorUnitsDualWrite";

// Explicit document shape so query typing does not rely on schema inference.
export interface IPaymentCheckoutIntent {
  _id: string;
  provider: string;
  amount: number;
  amountMinor?: number;
  currency: string;
  state: "prepared" | "dispatched" | "responded" | "unknown";
  booking?: Types.ObjectId;
  bid?: Types.ObjectId;
  student?: Types.ObjectId;
  payer?: Types.ObjectId;
  tutor?: Types.ObjectId;
  feeSnapshot?: unknown;
  createdAt: Date;
  updatedAt: Date;
}

// The basket is unique per attempt. This records our intended amount, not a
// claim that the provider created a checkout or received any money.
const schema = new Schema<IPaymentCheckoutIntent>({
  _id: { type: String, required: true },
  provider: { type: String, required: true },
  amount: { type: Number, required: true, min: 0 },
  amountMinor: minorUnitField(),
  currency: { type: String, required: true, uppercase: true },
  state: { type: String, enum: ["prepared", "dispatched", "responded", "unknown"], required: true },
  booking: { type: Schema.Types.ObjectId, ref: "Booking" },
  bid: { type: Schema.Types.ObjectId, ref: "Bid" },
  student: { type: Schema.Types.ObjectId, ref: "User" },
  payer: { type: Schema.Types.ObjectId, ref: "User" },
  tutor: { type: Schema.Types.ObjectId, ref: "User" },
  feeSnapshot: { type: Schema.Types.Mixed },
}, { timestamps: true });
schema.index({ state: 1, updatedAt: 1 });
schema.index({ bid: 1, createdAt: -1 });
schema.plugin(minorUnitsDualWrite, { modelName: "PaymentCheckoutIntent" });
export default mongoose.model<IPaymentCheckoutIntent>("PaymentCheckoutIntent", schema);
