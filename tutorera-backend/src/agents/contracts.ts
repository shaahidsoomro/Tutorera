import { z } from "zod";

export type Confidence = "high" | "medium" | "low";

export type DataSensitivity = "aggregate" | "operational" | "pii" | "financial" | "regulated";

export type Mutability = "read-only" | "approved-action";

export type ToolSideEffects = "none" | "writes" | "sends-notification" | "changes-state";

export type ToolExecutionStatus = "success" | "partial" | "failed" | "timeout";

export type EvidenceStatus = "ok" | "partial" | "empty" | "error";

export const confidenceSchema = z.enum(["high", "medium", "low"]);

export const dataSensitivitySchema = z.enum(["aggregate", "operational", "pii", "financial", "regulated"]);

export const mutabilitySchema = z.enum(["read-only", "approved-action"]);

export const toolSideEffectsSchema = z.enum(["none", "writes", "sends-notification", "changes-state"]);

export const evidenceStatusSchema = z.enum(["ok", "partial", "empty", "error"]);

export const dataFreshnessSchema = z.object({
  source: z.string(),
  asOf: z.string(),
  stalenessSeconds: z.number().int().min(0),
  status: z.enum(["realtime", "cached", "stale"]),
});

export const evidenceCitationSchema = z.object({
  type: z.enum(["policy", "document", "regulation"]),
  id: z.string(),
  title: z.string(),
  section: z.string().optional(),
  revision: z.string().optional(),
  effectiveFrom: z.string().optional(),
  effectiveTo: z.string().optional(),
  passage: z.string().optional(),
});

export const toolResultSchema = z.object({
  findings: z.unknown(),
  metrics: z.record(z.string(), z.number()).optional(),
  recordCount: z.number().int().min(0),
  dataFreshness: dataFreshnessSchema,
  limitations: z.array(z.string()),
  warnings: z.array(z.string()).optional(),
});

export interface ToolExecutionContext {
  correlationId: string;
  requestedBy: string;
  permissions: string[];
  adminRole?: string;
  countryScopeCode?: string;
}

export interface ToolContract {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  outputSchema: z.ZodTypeAny;
  permissions: string[];
  dataSensitivity: DataSensitivity;
  mutability: Mutability;
  sideEffects: ToolSideEffects;
  idempotencySupported: boolean;
  timeoutMs: number;
  cacheTtlSeconds?: number;
  rateLimit?: string;
  rowLimit: number;
  costClass: "low" | "medium" | "high";
  auditVisible: boolean;
  agentId: string;
}

export interface AgentContract {
  id: string;
  name: string;
  description: string;
  version: string;
  status: "active" | "inactive";
  permissions: string[];
  dataSensitivity: DataSensitivity;
  timeoutMs: number;
  maxParallelTools: number;
  maxToolsPerTask: number;
  tools: ToolContract[];
}

export interface ToolHandlerResult {
  findings: unknown;
  metrics?: Record<string, number>;
  recordCount: number;
  dataFreshness: z.infer<typeof dataFreshnessSchema>;
  limitations: string[];
  warnings?: string[];
  citations?: EvidenceCitation[];
}

export type ToolHandler = (input: unknown, context: ToolExecutionContext) => Promise<ToolHandlerResult>;

export interface ToolExecutionResult {
  toolName: string;
  agentId: string;
  status: ToolExecutionStatus;
  findings?: unknown;
  metrics?: Record<string, number>;
  recordCount?: number;
  dataFreshness?: z.infer<typeof dataFreshnessSchema>;
  limitations?: string[];
  warnings?: string[];
  error?: string;
  durationMs: number;
  parameters?: Record<string, unknown>;
  citations?: EvidenceCitation[];
  evidenceId?: string;
}

export interface EvidenceCitation {
  type: "policy" | "document" | "regulation";
  id: string;
  title: string;
  section?: string;
  revision?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  passage?: string;
}

export interface DataFreshness {
  source: string;
  asOf: string;
  stalenessSeconds: number;
  status: "realtime" | "cached" | "stale";
}

export interface EvidenceRecord {
  evidenceId: string;
  correlationId: string;
  queryOrTool: string;
  parameters: Record<string, unknown>;
  timestamp: string;
  recordCount: number;
  dataFreshness: DataFreshness;
  citations: EvidenceCitation[];
  candidateConfidence: Confidence;
  limitations: string[];
  status: EvidenceStatus;
  metrics?: Record<string, number>;
  validator?: EvidenceValidationResult;
}

export interface EvidenceConflict {
  metric: string;
  values: Array<{
    toolName: string;
    value: number;
    evidenceId: string;
  }>;
  resolution: "unresolved" | "preferred-fresh" | "explained-by-filter";
}

export interface EvidenceValidationResult {
  approved: boolean;
  confidence: Confidence;
  issues: string[];
  warnings: string[];
  conflicts: EvidenceConflict[];
}

export interface SupervisorPlan {
  correlationId: string;
  query: string;
  intent: string;
  intentConfidence: number;
  entities: Record<string, string | number | boolean | null>;
  agents: string[];
  tools: string[];
  filters: Record<string, unknown>;
  risk: "read-only";
  policy: {
    required: boolean;
    topics: string[];
  };
  assumptions: string[];
  clarification?: {
    field: string;
    question: string;
    options?: string[];
  };
  fallback: {
    agents: string[];
    tools: string[];
    filters: Record<string, unknown>;
  };
  planner: {
    mode: "deterministic";
    version: string;
    latencyMs: number;
  };
  selectedAgents: string[];
  reasoning: string;
  readOnly: true;
}

export interface AnomalyAlert {
  alertId: string;
  severity: "info" | "warning" | "critical";
  category:
    | "permission_denied"
    | "tool_timeout"
    | "tool_failure"
    | "pii_detected"
    | "conflict"
    | "empty_result"
    | "confidence_drop"
    | "production_gate";
  message: string;
  timestamp: string;
  toolName?: string;
  evidenceId?: string;
}

export interface SupervisorResult {
  correlationId: string;
  query: string;
  intent: string;
  intentConfidence: number;
  agents: string[];
  tools: string[];
  filters: Record<string, unknown>;
  risk: "read-only";
  plan: SupervisorPlan;
  toolResults: ToolExecutionResult[];
  evidence: EvidenceRecord[];
  agentResults: Array<{
    taskId: string;
    agentId: string;
    status: "success" | "partial" | "failed";
    findings: unknown;
    evidence: EvidenceRecord[];
    confidence: Confidence;
    generatedAt: string;
    warnings: string[];
  }>;
  aggregatedFindings: Record<string, unknown>;
  confidence: Confidence;
  validator: EvidenceValidationResult;
  citations: EvidenceCitation[];
  answer: string | null;
  anomalies: AnomalyAlert[];
  warnings: string[];
  status: "success" | "partial" | "failed";
  executionDurationMs: number;
  generatedAt: string;
  clarification?: {
    field: string;
    question: string;
    options?: string[];
  };
}
