import mongoose, { Document, Schema } from "mongoose";

export type ActionRiskLevel = "low" | "medium" | "high" | "critical";
export type ActionStatus = "proposed" | "approved" | "rejected" | "executed" | "failed" | "cancelled";

export interface IAuditEntry {
  timestamp: Date;
  actor: string;
  action: string;
  detail?: unknown;
}

export interface IRollbackMetadata {
  revertAction: string;
  data: unknown;
  revertedAt?: Date;
  revertedBy?: string;
}

export interface IActionProposal extends Document {
  proposalId: string;
  actionType: string;
  riskLevel: ActionRiskLevel;
  requiredApprovals: number;
  status: ActionStatus;
  proposedBy: string;
  proposedAt: Date;
  approvedBy: string[];
  rejectedBy?: string;
  rejectionReason?: string;
  executedAt?: Date;
  executedBy?: string;
  executionResult?: unknown;
  rollbackMetadata?: IRollbackMetadata;
  auditTrail: IAuditEntry[];
  targetEntity?: { type: string; id: string };
  parameters?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const auditEntrySchema = new Schema<IAuditEntry>(
  {
    timestamp: { type: Date, default: Date.now },
    actor: { type: String, required: true },
    action: { type: String, required: true },
    detail: { type: Schema.Types.Mixed },
  },
  { _id: false }
);

const rollbackSchema = new Schema<IRollbackMetadata>(
  {
    revertAction: { type: String, required: true },
    data: { type: Schema.Types.Mixed },
    revertedAt: { type: Date },
    revertedBy: { type: String },
  },
  { _id: false }
);

export const REQUIRED_APPROVALS: Record<ActionRiskLevel, number> = {
  low: 1,
  medium: 1,
  high: 2,
  critical: 3,
};

export const ACTION_RISK_MAP: Record<string, ActionRiskLevel> = {
  approve_tutor: "medium",
  reject_tutor: "medium",
  bulk_approve_tutors: "high",
  bulk_reject_tutors: "high",
  initiate_refund: "critical",
  cancel_booking: "medium",
  export_user_data: "high",
  change_user_role: "critical",
  suspend_account: "high",
  override_verification: "critical",
};

const schema = new Schema<IActionProposal>(
  {
    proposalId: { type: String, required: true, unique: true, index: true },
    actionType: { type: String, required: true, index: true },
    riskLevel: { type: String, required: true, enum: ["low", "medium", "high", "critical"], index: true },
    requiredApprovals: { type: Number, required: true, min: 1 },
    status: {
      type: String,
      required: true,
      enum: ["proposed", "approved", "rejected", "executed", "failed", "cancelled"],
      default: "proposed",
      index: true,
    },
    proposedBy: { type: String, required: true, index: true },
    proposedAt: { type: Date, default: Date.now },
    approvedBy: [{ type: String }],
    rejectedBy: { type: String },
    rejectionReason: { type: String },
    executedAt: { type: Date },
    executedBy: { type: String },
    executionResult: { type: Schema.Types.Mixed },
    rollbackMetadata: { type: rollbackSchema },
    auditTrail: { type: [auditEntrySchema], default: [] },
    targetEntity: {
      type: { type: String, id: String },
      _id: false,
    },
    parameters: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: true } }
);

schema.index({ status: 1, proposedAt: -1 });
schema.index({ proposedBy: 1, createdAt: -1 });
schema.index({ riskLevel: 1, status: 1 });

const ActionProposal = mongoose.model<IActionProposal>("ActionProposal", schema);
export default ActionProposal;
