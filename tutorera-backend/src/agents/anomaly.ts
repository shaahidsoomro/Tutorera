import { randomUUID } from "crypto";
import type { ToolExecutionResult, EvidenceRecord, SupervisorPlan, AnomalyAlert } from "./contracts";
import type { EvidenceValidationResult } from "./contracts";

export function detectAnomalies(
  toolResults: ToolExecutionResult[],
  evidence: EvidenceRecord[],
  validation: EvidenceValidationResult,
  plan: SupervisorPlan
): AnomalyAlert[] {
  const alerts: AnomalyAlert[] = [];
  const now = new Date().toISOString();

  // Permission denial alerts
  for (const result of toolResults) {
    if (result.error && result.error.includes("Missing permission")) {
      alerts.push({
        alertId: `anom-${randomUUID()}`,
        severity: "warning",
        category: "permission_denied",
        message: `Tool '${result.toolName}' denied due to missing permission: ${result.error}`,
        timestamp: now,
        toolName: result.toolName,
        evidenceId: result.evidenceId,
      });
    }
  }

  // Tool timeout alerts
  for (const result of toolResults) {
    if (result.status === "timeout") {
      alerts.push({
        alertId: `anom-${randomUUID()}`,
        severity: "warning",
        category: "tool_timeout",
        message: `Tool '${result.toolName}' timed out after ${result.durationMs}ms.`,
        timestamp: now,
        toolName: result.toolName,
        evidenceId: result.evidenceId,
      });
    }
  }

  // Tool failure alerts
  for (const result of toolResults) {
    if (result.status === "failed" && !result.error?.includes("Missing permission")) {
      alerts.push({
        alertId: `anom-${randomUUID()}`,
        severity: "critical",
        category: "tool_failure",
        message: `Tool '${result.toolName}' failed: ${result.error ?? "unknown error"}.`,
        timestamp: now,
        toolName: result.toolName,
        evidenceId: result.evidenceId,
      });
    }
  }

  // Conflict alerts
  for (const conflict of validation.conflicts) {
    if (conflict.resolution === "unresolved") {
      alerts.push({
        alertId: `anom-${randomUUID()}`,
        severity: "critical",
        category: "conflict",
        message: `Unresolved metric conflict detected for '${conflict.metric}'.`,
        timestamp: now,
        evidenceId: conflict.values[0]?.evidenceId,
      });
    } else {
      alerts.push({
        alertId: `anom-${randomUUID()}`,
        severity: "warning",
        category: "conflict",
        message: `Metric conflict detected for '${conflict.metric}' (resolution: ${conflict.resolution}).`,
        timestamp: now,
        evidenceId: conflict.values[0]?.evidenceId,
      });
    }
  }

  // Empty result alerts
  for (const result of toolResults) {
    if (result.status === "success" && (result.recordCount ?? 0) === 0) {
      alerts.push({
        alertId: `anom-${randomUUID()}`,
        severity: "info",
        category: "empty_result",
        message: `Tool '${result.toolName}' returned zero records.`,
        timestamp: now,
        toolName: result.toolName,
        evidenceId: result.evidenceId,
      });
    }
  }

  // Confidence drop alert
  if (validation.confidence === "low" && toolResults.length > 0) {
    alerts.push({
      alertId: `anom-${randomUUID()}`,
      severity: "warning",
      category: "confidence_drop",
      message: `Overall confidence dropped to '${validation.confidence}' due to: ${validation.issues.slice(0, 3).join("; ")}.`,
      timestamp: now,
    });
  }

  // PII detection alert (from warnings)
  for (const warning of validation.warnings) {
    if (warning.toLowerCase().includes("pii") || warning.toLowerCase().includes("direct identifier")) {
      alerts.push({
        alertId: `anom-${randomUUID()}`,
        severity: "critical",
        category: "pii_detected",
        message: `Potential PII leak detected: ${warning}`,
        timestamp: now,
      });
    }
  }

  // Production gate: missing citations for policy questions
  if (plan.intent === "policy_question" && evidence.every((e) => e.citations.length === 0)) {
    alerts.push({
      alertId: `anom-${randomUUID()}`,
      severity: "warning",
      category: "production_gate",
      message: "Policy question produced no citations; answer cannot be grounded.",
      timestamp: now,
    });
  }

  return alerts;
}
