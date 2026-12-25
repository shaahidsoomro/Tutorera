import mongoose, { Document, Schema } from "mongoose";

export interface ISupervisorToolCall {
  toolName: string;
  agentId: string;
  status: "success" | "partial" | "failed" | "timeout";
  parameters?: Record<string, unknown>;
  recordCount?: number;
  durationMs: number;
  error?: string;
  evidenceId?: string;
}

export interface ISupervisorEvidence {
  evidenceId: string;
  toolName: string;
  parameters?: Record<string, unknown>;
  timestamp: Date | string;
  recordCount: number;
  dataFreshness: {
    source: string;
    asOf: string;
    stalenessSeconds: number;
    status: string;
  };
  citations?: unknown;
  candidateConfidence: string;
  limitations: string[];
  status: string;
  metrics?: Record<string, number>;
  validator?: unknown;
}

export interface ISupervisorFeedback {
  decision: "accepted" | "corrected" | "rejected";
  correction?: string;
  reason?: string;
  rating?: number;
  feedbackBy?: string;
  createdAt: Date;
}

export interface ISupervisorExecution extends Document {
  correlationId: string;
  requestedBy: string;
  query: string;
  intent: string;
  intentId?: string;
  status: "success" | "partial" | "failed";
  selectedAgents: string[];
  agentStatuses: Array<{ agentId: string; status: string; confidence?: string }>;
  durationMs: number;
  warnings: string[];
  result: Record<string, unknown>;
  plan?: unknown;
  toolCalls?: ISupervisorToolCall[];
  evidence?: ISupervisorEvidence[];
  confidence?: string;
  validator?: unknown;
  citations?: unknown;
  answer?: string;
  anomalies?: unknown;
  feedback?: ISupervisorFeedback;
  createdAt: Date;
}

const toolCallSchema = new Schema<ISupervisorToolCall>(
  {
    toolName: { type: String, required: true },
    agentId: { type: String, required: true },
    status: { type: String, required: true, enum: ["success", "partial", "failed", "timeout"] },
    parameters: { type: Schema.Types.Mixed },
    recordCount: { type: Number },
    durationMs: { type: Number, required: true },
    error: { type: String },
    evidenceId: { type: String },
  },
  { _id: false }
);

const evidenceSchema = new Schema<ISupervisorEvidence>(
  {
    evidenceId: { type: String, required: true },
    toolName: { type: String, required: true },
    parameters: { type: Schema.Types.Mixed },
    timestamp: { type: Schema.Types.Mixed, required: true },
    recordCount: { type: Number, required: true },
    dataFreshness: {
      source: { type: String, required: true },
      asOf: { type: String, required: true },
      stalenessSeconds: { type: Number, required: true },
      status: { type: String, required: true, enum: ["realtime", "cached", "stale"] },
    },
    citations: { type: Schema.Types.Mixed, default: [] },
    candidateConfidence: { type: String, required: true, enum: ["high", "medium", "low"] },
    limitations: { type: [String], default: [] },
    status: { type: String, required: true, enum: ["ok", "partial", "empty", "error"] },
    metrics: { type: Schema.Types.Mixed },
    validator: { type: Schema.Types.Mixed },
  },
  { _id: false }
);

const feedbackSchema = new Schema<ISupervisorFeedback>(
  {
    decision: { type: String, required: true, enum: ["accepted", "corrected", "rejected"] },
    correction: { type: String },
    reason: { type: String },
    rating: { type: Number },
    feedbackBy: { type: String },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const schema = new Schema<ISupervisorExecution>(
  {
    correlationId: { type: String, required: true, unique: true, index: true },
    requestedBy: { type: String, required: true, index: true },
    query: { type: String, required: true, maxlength: 2000 },
    intent: { type: String, required: true, maxlength: 1000 },
    intentId: { type: String, index: true },
    status: { type: String, enum: ["success", "partial", "failed"], required: true },
    selectedAgents: [{ type: String }],
    agentStatuses: [{ agentId: String, status: String, confidence: String }],
    durationMs: { type: Number, required: true },
    warnings: [{ type: String }],
    result: { type: Schema.Types.Mixed, required: true },
    plan: { type: Schema.Types.Mixed },
    toolCalls: { type: [toolCallSchema], default: [] },
    evidence: { type: [evidenceSchema], default: [] },
    confidence: { type: String, enum: ["high", "medium", "low"] },
    validator: { type: Schema.Types.Mixed },
    citations: { type: Schema.Types.Mixed, default: [] },
    answer: { type: String },
    anomalies: { type: Schema.Types.Mixed, default: [] },
    feedback: { type: feedbackSchema, default: undefined },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

schema.index({ requestedBy: 1, createdAt: -1 });
schema.index({ intentId: 1, createdAt: -1 });

export default mongoose.model<ISupervisorExecution>("SupervisorExecution", schema);
