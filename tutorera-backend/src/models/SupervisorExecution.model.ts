import mongoose, { Document, Schema } from "mongoose";

export interface ISupervisorExecution extends Document {
  correlationId: string;
  requestedBy: string;
  intent: string;
  status: "success" | "partial" | "failed";
  selectedAgents: string[];
  agentStatuses: Array<{ agentId: string; status: string; confidence?: string }>;
  durationMs: number;
  warnings: string[];
  result: Record<string, unknown>;
  createdAt: Date;
}

const schema = new Schema<ISupervisorExecution>({
  correlationId: { type: String, required: true, unique: true, index: true },
  requestedBy: { type: String, required: true, index: true },
  intent: { type: String, required: true, maxlength: 1000 },
  status: { type: String, enum: ["success", "partial", "failed"], required: true },
  selectedAgents: [{ type: String }],
  agentStatuses: [{ agentId: String, status: String, confidence: String }],
  durationMs: { type: Number, required: true },
  warnings: [{ type: String }],
  result: { type: Schema.Types.Mixed, required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

schema.index({ requestedBy: 1, createdAt: -1 });
export default mongoose.model<ISupervisorExecution>("SupervisorExecution", schema);
