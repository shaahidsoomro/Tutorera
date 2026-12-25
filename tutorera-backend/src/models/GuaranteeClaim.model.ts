import mongoose, { Schema, Document, Types } from "mongoose";

export interface IClaimAttachment {
  // Legacy attachments (uploaded before private evidence storage) carry a
  // permanent public url. New attachments are stored as Cloudinary
  // "authenticated" assets, have `private: true` and NO url: they are only
  // viewable through short-lived signed URLs issued by the claim evidence endpoint.
  url?: string;
  private?: boolean;
  resourceType?: "image" | "raw" | "video";
  format?: string;
  key: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: Date;
  // Set by scripts/migrateLegacyClaimEvidence.ts when a legacy public asset was
  // copied to private storage. Internal bookkeeping: never serialised to clients.
  migratedFromKey?: string;
  migratedAt?: Date;
}

export interface IGuaranteeClaim extends Document {
  student: Types.ObjectId;
  booking: Types.ObjectId;
  tutor: Types.ObjectId;
  reason: string;
  details: string;
  // Absent on legacy claims (reason + details only).
  evidence?: { statement: string; attachments: IClaimAttachment[] };
  status: "pending" | "approved" | "rejected";
  adminNote: string;
  resolvedAt?: Date;
  resolvedBy?: Types.ObjectId;
  // Remedy chosen on approval. "refund" = returned through a RefundRequest (that path owns any tutor recovery);
  // "credit" = money value returned outside the refund path (the claim itself raises the tutor recovery when the
  // payout is already processing/paid); "none"/"replacement_session" carry no money.
  remedyType?: "none" | "refund" | "credit" | "replacement_session";
  remedyAmount?: number;
  tutorRecovery?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const attachmentSchema = new Schema<IClaimAttachment>(
  {
    url: { type: String },
    private: { type: Boolean, default: false },
    resourceType: { type: String, enum: ["image", "raw", "video"] },
    format: { type: String },
    key: { type: String, required: true },
    fileName: { type: String, required: true, maxlength: 200 },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 1 },
    uploadedAt: { type: Date, default: Date.now },
    migratedFromKey: { type: String },
    migratedAt: { type: Date },
  },
  { _id: false }
);
const evidenceSchema = new Schema({ statement: { type: String, default: "", trim: true, maxlength: 4000 }, attachments: { type: [attachmentSchema], default: [] } }, { _id: false });

const guaranteeClaimSchema = new Schema<IGuaranteeClaim>(
  {
    student: { type: Schema.Types.ObjectId, ref: "User", required: true },
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true, unique: true },
    tutor:   { type: Schema.Types.ObjectId, ref: "User", required: true },
    reason:  { type: String, required: true, trim: true },
    details: { type: String, default: "", trim: true },
    evidence: { type: evidenceSchema },
    status:  { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
    adminNote: { type: String, default: "" },
    remedyType: { type: String, enum: ["none", "refund", "credit", "replacement_session"] },
    remedyAmount: { type: Number, min: 0 },
    tutorRecovery: { type: Schema.Types.ObjectId, ref: "TutorRecovery" },
  },
  { timestamps: true }
);

export default mongoose.model<IGuaranteeClaim>("GuaranteeClaim", guaranteeClaimSchema);