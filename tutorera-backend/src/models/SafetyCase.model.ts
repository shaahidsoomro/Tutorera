// src/models/SafetyCase.model.ts
import mongoose, { Schema, Document, Types } from "mongoose";

export type BillingDisputeOutcome = "refund_full" | "refund_partial" | "release_to_tutor" | "split";

export interface IBillingDisputeResponse {
  party: "student" | "tutor";
  user: Types.ObjectId;
  statement: string;
  attachments: { url: string; name?: string }[];
  submittedAt: Date;
}

export interface IBillingDisputeResolution {
  outcome: BillingDisputeOutcome;
  reason: string;
  refundAmount: number;
  tutorAmount: number;
  resolvedBy: Types.ObjectId;
  resolvedAt: Date;
  refundExecution?: "refund_request_created" | "admin_task" | "none";
  refundRequest?: Types.ObjectId;
}

export interface IBillingDisputeAppeal {
  party: "student" | "tutor";
  by: Types.ObjectId;
  reason: string;
  at: Date;
  status: "pending" | "upheld" | "revised";
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  decisionReason?: string;
}

export interface IBillingDisputeFinanceTask {
  type: "manual_refund" | "refund_settlement" | "adjust_payout" | "payout_recovery" | "reverse_refund_request" | "payment_verification";
  status: "open" | "done";
  note: string;
  createdAt: Date;
  /** Set when the task was closed by linking it to a tutor recovery created through the refund path. */
  completedAt?: Date;
  recoveryId?: Types.ObjectId;
}

export interface ISafetyCase extends Document {
  caseId: string;
  reporter?: Types.ObjectId;
  reportedUser: Types.ObjectId;
  booking?: Types.ObjectId;
  request?: Types.ObjectId;
  conversation?: Types.ObjectId;
  category:
    | "identity_fraud"
    | "document_fraud"
    | "payment_fraud"
    | "harassment"
    | "unsafe_conduct"
    | "home_tuition_incident"
    | "student_protection"
    | "tutor_misconduct"
    | "student_misconduct"
    | "off_platform_payment"
    | "spam"
    | "fake_review";
  // Distinguishes a user-raised billing dispute from a safety report so the two
  // can coexist on one booking. Unset on safety reports and legacy rows.
  caseType?: "billing_dispute";
  severity: "low" | "medium" | "high" | "critical";
  status: "open" | "under_investigation" | "action_taken" | "resolved" | "dismissed";
  evidence: {
    type: string;
    url?: string;
    note?: string;
    submittedAt: Date;
  }[];
  assignedOfficer?: Types.ObjectId;
  actionTaken?: "warning_issued" | "account_suspended" | "account_banned" | "refund_pending_settlement" | "refund_processed" | "none";
  internalNotes: {
    author: Types.ObjectId;
    text: string;
    createdAt: Date;
  }[];
  resolutionSummary?: string;
  resolvedAt?: Date;
  // ── Billing-dispute policy fields (only set when caseType === "billing_dispute") ──
  raisedByRole?: "student" | "tutor";
  adminOverride?: { admin: Types.ObjectId; reason: string; at: Date };
  preDisputePaymentStatus?: string;
  disputedAmount?: number;
  responseDeadlineAt?: Date;
  slaDueAt?: Date;
  responses: IBillingDisputeResponse[];
  payoutHold?: {
    held: boolean;
    previousPayoutStatus?: string;
    heldAt?: Date;
    releasedAt?: Date;
  };
  // Payout was already processing/paid when the dispute opened: an admin must decide on recovery.
  recoveryRequired: boolean;
  recoveryFlaggedAt?: Date;
  // TutorRecovery created by the REFUND path (refund_request source) for this dispute's refund. Linked, never created here.
  recoveryId?: Types.ObjectId;
  resolution?: IBillingDisputeResolution;
  previousResolutions: IBillingDisputeResolution[];
  appeals: IBillingDisputeAppeal[];
  financeTasks: IBillingDisputeFinanceTask[];
  createdAt: Date;
  updatedAt: Date;
}

const safetyCaseSchema = new Schema<ISafetyCase>(
  {
    caseId: { type: String, unique: true, required: true, index: true },
    reporter: { type: Schema.Types.ObjectId, ref: "User" },
    reportedUser: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    booking: { type: Schema.Types.ObjectId, ref: "Booking" },
    request: { type: Schema.Types.ObjectId, ref: "Request" },
    conversation: { type: Schema.Types.ObjectId, ref: "Conversation" },
    category: {
      type: String,
      enum: [
        "identity_fraud",
        "document_fraud",
        "payment_fraud",
        "harassment",
        "unsafe_conduct",
        "home_tuition_incident",
        "student_protection",
        "tutor_misconduct",
        "student_misconduct",
        "off_platform_payment",
        "spam",
        "fake_review",
      ],
      required: true,
      index: true,
    },
    caseType: { type: String, enum: ["billing_dispute"] },
    severity: {
      type: String,
      enum: ["low", "medium", "high", "critical"],
      default: "medium",
      index: true,
    },
    status: {
      type: String,
      enum: ["open", "under_investigation", "action_taken", "resolved", "dismissed"],
      default: "open",
      index: true,
    },
    evidence: [
      {
        type: { type: String, default: "message" },
        url: { type: String },
        note: { type: String },
        submittedAt: { type: Date, default: Date.now },
      },
    ],
    assignedOfficer: { type: Schema.Types.ObjectId, ref: "User" },
    actionTaken: {
      type: String,
      // refund_pending_settlement: refund approved/queued, not yet settled (see config/safetyCaseActions.ts).
      // refund_processed: settled; also the legacy value on rows written before settlement was tracked.
      enum: ["warning_issued", "account_suspended", "account_banned", "refund_pending_settlement", "refund_processed", "none"],
      default: "none",
    },
    internalNotes: [
      {
        author: { type: Schema.Types.ObjectId, ref: "User", required: true },
        text: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    resolutionSummary: { type: String },
    resolvedAt: { type: Date },
    raisedByRole: { type: String, enum: ["student", "tutor"] },
    adminOverride: {
      type: new Schema({
        admin: { type: Schema.Types.ObjectId, ref: "User", required: true },
        reason: { type: String, required: true },
        at: { type: Date, default: Date.now },
      }, { _id: false }),
      default: undefined,
    },
    preDisputePaymentStatus: { type: String },
    disputedAmount: { type: Number, min: 0 },
    responseDeadlineAt: { type: Date },
    slaDueAt: { type: Date, index: true },
    responses: {
      type: [new Schema({
        party: { type: String, enum: ["student", "tutor"], required: true },
        user: { type: Schema.Types.ObjectId, ref: "User", required: true },
        statement: { type: String, required: true, maxlength: 4000 },
        attachments: [new Schema({ url: { type: String, required: true }, name: { type: String } }, { _id: false })],
        submittedAt: { type: Date, default: Date.now },
      }, { _id: false })],
      default: [],
    },
    payoutHold: {
      type: new Schema({
        held: { type: Boolean, default: false },
        previousPayoutStatus: { type: String },
        heldAt: { type: Date },
        releasedAt: { type: Date },
      }, { _id: false }),
      default: undefined,
    },
    recoveryRequired: { type: Boolean, default: false },
    recoveryFlaggedAt: { type: Date },
    recoveryId: { type: Schema.Types.ObjectId, ref: "TutorRecovery" },
    resolution: {
      type: new Schema({
        outcome: { type: String, enum: ["refund_full", "refund_partial", "release_to_tutor", "split"], required: true },
        reason: { type: String, required: true },
        refundAmount: { type: Number, default: 0, min: 0 },
        tutorAmount: { type: Number, default: 0, min: 0 },
        resolvedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
        resolvedAt: { type: Date, default: Date.now },
        refundExecution: { type: String, enum: ["refund_request_created", "admin_task", "none"] },
        refundRequest: { type: Schema.Types.ObjectId, ref: "RefundRequest" },
      }, { _id: false }),
      default: undefined,
    },
    previousResolutions: { type: [Schema.Types.Mixed] as any, default: [] },
    appeals: {
      type: [new Schema({
        party: { type: String, enum: ["student", "tutor"], required: true },
        by: { type: Schema.Types.ObjectId, ref: "User", required: true },
        reason: { type: String, required: true, maxlength: 2000 },
        at: { type: Date, default: Date.now },
        status: { type: String, enum: ["pending", "upheld", "revised"], default: "pending" },
        reviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
        reviewedAt: { type: Date },
        decisionReason: { type: String },
      }, { _id: false })],
      default: [],
    },
    financeTasks: {
      type: [new Schema({
        type: { type: String, enum: ["manual_refund", "refund_settlement", "adjust_payout", "payout_recovery", "reverse_refund_request", "payment_verification"], required: true },
        status: { type: String, enum: ["open", "done"], default: "open" },
        note: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
        completedAt: { type: Date },
        recoveryId: { type: Schema.Types.ObjectId, ref: "TutorRecovery" },
      }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true }
);

// At most one billing dispute per booking. Partial so safety reports (no caseType)
// and legacy rows are unaffected and multiple safety cases per booking stay allowed.
safetyCaseSchema.index(
  { booking: 1, caseType: 1 },
  { unique: true, partialFilterExpression: { caseType: "billing_dispute" } }
);

// Admin queue for billing disputes ordered by SLA.
safetyCaseSchema.index({ caseType: 1, status: 1, slaDueAt: 1 });

export default mongoose.model<ISafetyCase>("SafetyCase", safetyCaseSchema);
