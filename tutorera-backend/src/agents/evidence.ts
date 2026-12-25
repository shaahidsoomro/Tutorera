import { createHash } from "crypto";
import {
  Confidence,
  DataFreshness,
  EvidenceConflict,
  EvidenceCitation,
  EvidenceRecord,
  EvidenceStatus,
  EvidenceValidationResult,
  ToolContract,
  ToolExecutionResult,
} from "./contracts";
import { getTool } from "./toolRegistry";

const PII_KEYS = new Set([
  "name",
  "fullName",
  "firstName",
  "lastName",
  "email",
  "phone",
  "mobile",
  "cnic",
  "cnicFront",
  "cnicBack",
  "dateOfBirth",
  "address",
  "postalCode",
  "password",
  "token",
  "secret",
]);

const EMAIL_PATTERN = /[^\s@]+@[^\s@]+\.[^\s@]+/;

export function createEvidenceId(correlationId: string, toolName: string, parameters: unknown): string {
  const digest = createHash("sha256")
    .update(`${correlationId}|${toolName}|${JSON.stringify(parameters ?? null)}`)
    .digest("hex");
  return `ev_${digest.slice(0, 24)}`;
}

function walkForPII(value: unknown, path: string, found: string[]): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkForPII(item, `${path}[${index}]`, found));
    return;
  }
  if (typeof value !== "object") {
    if (typeof value === "string" && EMAIL_PATTERN.test(value)) found.push(path);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const childPath = `${path}.${key}`;
    if (PII_KEYS.has(key)) {
      found.push(childPath);
      continue;
    }
    walkForPII(child, childPath, found);
  }
}

export function findDirectIdentifiers(value: unknown, path = "findings"): string[] {
  const found: string[] = [];
  walkForPII(value, path, found);
  return found;
}

export function assertNoDirectIdentifiers(value: unknown): void {
  const found = findDirectIdentifiers(value);
  if (found.length > 0) {
    throw new Error(`PII_LEAK_DETECTED:${found.slice(0, 3).join(",")}`);
  }
}

const MATERIAL_LIMITATION_PATTERN =
  /unavailable|partial|not available|missing|incomplete|stale|could not|no records|does not measure/i;

function hasMaterialLimitation(limitations: string[]): boolean {
  return limitations.some((limitation) => MATERIAL_LIMITATION_PATTERN.test(limitation));
}

function provisionalConfidence(evidence: Omit<EvidenceRecord, "validator">): Confidence {
  if (evidence.status === "error") return "low";
  if (evidence.dataFreshness.status === "stale") return "low";
  if (evidence.recordCount === 0) return "medium";
  if (hasMaterialLimitation(evidence.limitations)) return "medium";
  if (evidence.dataFreshness.status === "cached") return "medium";
  return "high";
}

export function createEvidence(params: {
  correlationId: string;
  tool: ToolContract;
  parameters: unknown;
  result: {
    findings?: unknown;
    metrics?: Record<string, number>;
    recordCount: number;
    dataFreshness: DataFreshness;
    limitations: string[];
    warnings?: string[];
    citations?: EvidenceCitation[];
  };
  status?: EvidenceStatus;
}): EvidenceRecord {
  const now = new Date().toISOString();
  const status: EvidenceStatus = params.status ?? (params.result.recordCount === 0 ? "empty" : "ok");
  const evidence: Omit<EvidenceRecord, "validator"> = {
    evidenceId: createEvidenceId(params.correlationId, params.tool.name, params.parameters),
    correlationId: params.correlationId,
    queryOrTool: params.tool.name,
    parameters: (params.parameters ?? {}) as Record<string, unknown>,
    timestamp: now,
    recordCount: params.result.recordCount,
    dataFreshness: params.result.dataFreshness,
    citations: params.result.citations ?? [],
    candidateConfidence: provisionalConfidence({
      evidenceId: "",
      correlationId: params.correlationId,
      queryOrTool: params.tool.name,
      parameters: (params.parameters ?? {}) as Record<string, unknown>,
      timestamp: now,
      recordCount: params.result.recordCount,
      dataFreshness: params.result.dataFreshness,
      citations: params.result.citations ?? [],
      candidateConfidence: "high",
      limitations: params.result.limitations,
      status: status,
      metrics: params.result.metrics,
    }),
    limitations: params.result.limitations,
    status: status,
    metrics: params.result.metrics,
  };
  return { ...evidence, validator: validateEvidence(evidence, params.tool) };
}

export function validateEvidence(
  evidence: EvidenceRecord,
  tool: ToolContract | undefined
): EvidenceValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];

  if (!tool) {
    issues.push("Tool is not registered in the server-driven registry.");
  }
  if (tool && (tool.mutability !== "read-only" || tool.sideEffects !== "none")) {
    issues.push("Tool is not read-only and cannot be used in supervisor intelligence.");
  }
  if (evidence.status === "error") {
    issues.push("Evidence collection failed.");
  }
  if (evidence.recordCount < 0) {
    issues.push("Evidence record count is negative.");
  }
  if (evidence.dataFreshness.status === "stale") {
    issues.push("Data freshness is stale beyond the allowed limit.");
  } else if (evidence.dataFreshness.stalenessSeconds > 300 && evidence.dataFreshness.status === "cached") {
    issues.push("Cached data is older than the 5-minute freshness limit.");
  }
  if (evidence.limitations.length > 0) {
    warnings.push(...evidence.limitations.map((limitation) => `Limitation: ${limitation}`));
  }
  if (evidence.citations.length > 0) {
    for (const citation of evidence.citations) {
      if (!citation.id || !citation.title || !citation.type) {
        issues.push("Evidence citation is missing required fields.");
      }
    }
  }

  let confidence: Confidence = evidence.candidateConfidence;
  if (evidence.status === "error") confidence = "low";
  if (evidence.dataFreshness.status === "stale") confidence = "low";
  if (evidence.dataFreshness.status === "cached" && confidence === "high") confidence = "medium";
  if (hasMaterialLimitation(evidence.limitations) && confidence === "high") confidence = "medium";
  if (issues.length > 0) confidence = "low";

  return {
    approved: confidence !== "low" && evidence.status !== "error" && issues.length === 0,
    confidence,
    issues,
    warnings,
    conflicts: [],
  };
}

function scopeKey(evidence: EvidenceRecord): string {
  return JSON.stringify(evidence.parameters ?? {});
}

export function collectConflicts(evidence: EvidenceRecord[]): EvidenceConflict[] {
  const groups = new Map<string, Array<{ evidence: EvidenceRecord; value: number }>>();

  for (const item of evidence) {
    if (!item.metrics) continue;
    for (const [metric, value] of Object.entries(item.metrics)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const key = `${scopeKey(item)}|${metric}`;
      const entries = groups.get(key) ?? [];
      entries.push({ evidence: item, value });
      groups.set(key, entries);
    }
  }

  const conflicts: EvidenceConflict[] = [];
  for (const entries of groups.values()) {
    const distinctValues = new Set(entries.map((entry) => entry.value));
    if (distinctValues.size <= 1) continue;

    const fresh = entries.filter((entry) => entry.evidence.dataFreshness.status === "realtime");
    const stale = entries.filter((entry) => entry.evidence.dataFreshness.status !== "realtime");
    const resolution: EvidenceConflict["resolution"] =
      fresh.length > 0 && stale.length > 0 ? "preferred-fresh" : "unresolved";

    conflicts.push({
      metric: entries[0].evidence.queryOrTool,
      values: entries.map((entry) => ({
        toolName: entry.evidence.queryOrTool,
        value: entry.value,
        evidenceId: entry.evidence.evidenceId,
      })),
      resolution,
    });
  }

  return conflicts;
}

export function validateExecution(
  toolResults: ToolExecutionResult[],
  evidence: EvidenceRecord[]
): EvidenceValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];

  for (const item of evidence) {
    const tool = getTool(item.queryOrTool);
    const result = toolResults.find((candidate) => candidate.toolName === item.queryOrTool);
    if (!result) {
      issues.push(`No execution result found for evidence ${item.evidenceId}.`);
      continue;
    }
    const validation = validateEvidence(item, tool);
    item.validator = validation;
    issues.push(...validation.issues);
    warnings.push(...validation.warnings);
  }

  for (const result of toolResults) {
    if (result.status === "failed" || result.status === "timeout") {
      issues.push(`${result.toolName} ${result.status}${result.error ? `: ${result.error}` : "."}`);
    }
  }

  const conflicts = collectConflicts(evidence);
  for (const conflict of conflicts) {
    issues.push(`Conflicting metric values detected for ${conflict.metric} (${conflict.resolution}).`);
  }

  for (const item of evidence) {
    if (item.validator) {
      item.validator = {
        ...item.validator,
        conflicts: conflicts.filter((conflict) =>
          conflict.values.some((value) => value.evidenceId === item.evidenceId)
        ),
      };
    }
  }

  let confidence: Confidence = "high";
  if (toolResults.length === 0) {
    confidence = "low";
    issues.push("No tools were executed.");
  }
  if (toolResults.some((result) => result.status === "failed" || result.status === "timeout")) {
    confidence = "low";
  } else if (evidence.some((item) => item.validator?.confidence === "low")) {
    confidence = "low";
  } else if (evidence.some((item) => item.validator?.confidence === "medium")) {
    confidence = "medium";
  } else if (evidence.length === 0) {
    confidence = "low";
    issues.push("No evidence was produced.");
  }

  if (conflicts.some((conflict) => conflict.resolution === "unresolved")) {
    confidence = "low";
  } else if (conflicts.some((conflict) => conflict.resolution === "preferred-fresh") && confidence === "high") {
    confidence = "medium";
  }

  return {
    approved: confidence !== "low" && issues.length === 0,
    confidence,
    issues,
    warnings: [...new Set(warnings)],
    conflicts,
  };
}
