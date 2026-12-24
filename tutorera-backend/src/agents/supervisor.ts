import { v4 as uuidv4 } from "uuid";
import { randomUUID } from "crypto";
import {
  AnomalyAlert,
  Confidence,
  EvidenceRecord,
  EvidenceValidationResult,
  SupervisorResult,
  ToolContract,
  ToolExecutionResult,
  ToolExecutionContext,
} from "./contracts";
import { planQuery, planSupervisor as planSupervisorPlanner } from "./planner";
import { assertNoDirectIdentifiers, createEvidence, validateExecution } from "./evidence";
import { getTool, TOOL_IMPLEMENTATIONS } from "./toolRegistry";
import { hasPermission, type Permission } from "../config/rbac";
import { realtimeFreshness } from "./toolHelpers";
import { synthesizeAnswer } from "./synthesis";
import { detectAnomalies } from "./anomaly";

export interface SupervisorExecutionContext {
  permissions?: string[];
  adminRole?: string;
  countryScopeCode?: string;
}

interface ToolRunOptions {
  context: ToolExecutionContext;
  correlationId: string;
  params: Record<string, unknown>;
}

const AGENT_IDS = [
  "tutor-operations",
  "student-operations",
  "booking-learning",
  "platform-intelligence",
];

const CONFIDENCE_ORDER: Record<Confidence, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

function minimumConfidence(confidences: Confidence[]): Confidence {
  if (confidences.length === 0) return "low";
  return confidences.reduce((lowest, value) =>
    CONFIDENCE_ORDER[value] < CONFIDENCE_ORDER[lowest] ? value : lowest
  );
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current]);
    }
  });
  await Promise.all(runners);
  return results;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("TOOL_TIMEOUT")), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function buildToolParams(
  tool: ToolContract,
  filters: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const candidate = { ...filters, ...extra };
  const direct = tool.inputSchema.safeParse(candidate);
  if (direct.success) return direct.data as Record<string, unknown>;

  const withoutStatus = Object.fromEntries(
    Object.entries(candidate).filter(([key]) => key !== "status")
  );
  const stripped = tool.inputSchema.safeParse(withoutStatus);
  if (stripped.success) return stripped.data as Record<string, unknown>;

  throw new Error("TOOL_INPUT_INVALID");
}

function errorEvidence(
  correlationId: string,
  tool: ToolContract,
  params: Record<string, unknown>,
  message: string
): EvidenceRecord {
  return createEvidence({
    correlationId,
    tool,
    parameters: params,
    result: {
      recordCount: 0,
      dataFreshness: realtimeFreshness(tool.name),
      limitations: [message],
      warnings: [message],
    },
    status: "error",
  });
}

async function executeOneTool(
  tool: ToolContract,
  params: Record<string, unknown>,
  context: ToolExecutionContext,
  correlationId: string
): Promise<ToolExecutionResult> {
  const startedAt = Date.now();
  const handler = TOOL_IMPLEMENTATIONS.get(tool.name);

  if (!handler) {
    const evidence = errorEvidence(correlationId, tool, params, "TOOL_HANDLER_NOT_FOUND");
    return {
      toolName: tool.name,
      agentId: tool.agentId,
      status: "failed",
      recordCount: 0,
      limitations: ["Tool handler is not available."],
      error: "TOOL_HANDLER_NOT_FOUND",
      durationMs: Date.now() - startedAt,
      parameters: params,
      evidenceId: evidence.evidenceId,
    };
  }

  try {
    const result = await withTimeout(handler(params, context), tool.timeoutMs);
    assertNoDirectIdentifiers(result.findings);

    const evidence = createEvidence({
      correlationId,
      tool,
      parameters: params,
      result,
    });

    return {
      toolName: tool.name,
      agentId: tool.agentId,
      status: "success",
      findings: result.findings,
      metrics: result.metrics,
      recordCount: result.recordCount,
      dataFreshness: result.dataFreshness,
      limitations: result.limitations,
      warnings: result.warnings,
      citations: result.citations,
      durationMs: Date.now() - startedAt,
      parameters: params,
      evidenceId: evidence.evidenceId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const evidence = errorEvidence(correlationId, tool, params, message);
    return {
      toolName: tool.name,
      agentId: tool.agentId,
      status: message === "TOOL_TIMEOUT" ? "timeout" : "failed",
      recordCount: 0,
      limitations: [message],
      error: message,
      durationMs: Date.now() - startedAt,
      parameters: params,
      evidenceId: evidence.evidenceId,
    };
  }
}

function denialAnomalies(reason: string, permissionIssues: string[]): AnomalyAlert[] {
  if (permissionIssues.length === 0 && reason !== "COUNTRY_SCOPE_DENIED") return [];
  const now = new Date().toISOString();
  const detail = permissionIssues.length > 0 ? permissionIssues.join(" ") : reason;
  return [
    {
      alertId: `anom-${randomUUID()}`,
      severity: reason === "COUNTRY_SCOPE_DENIED" ? "critical" : "warning",
      category: "permission_denied",
      message: `Request denied: ${reason}. ${detail}`,
      timestamp: now,
    },
  ];
}

function emptyResult(
  plan: ReturnType<typeof planQuery>,
  context: ToolExecutionContext,
  correlationId: string,
  startedAt: number,
  reason: string,
  warnings: string[],
  extraAnomalies: AnomalyAlert[] = []
): SupervisorResult {
  const validator: EvidenceValidationResult = {
    approved: false,
    confidence: "low",
    issues: [reason],
    warnings,
    conflicts: [],
  };

  return {
    correlationId,
    query: plan.query,
    intent: plan.intent,
    intentConfidence: plan.intentConfidence,
    agents: plan.agents,
    tools: plan.tools,
    filters: plan.filters,
    risk: "read-only",
    plan,
    toolResults: [],
    evidence: [],
    agentResults: [],
    aggregatedFindings: {},
    confidence: "low",
    validator,
    citations: [],
    answer: null,
    anomalies: extraAnomalies,
    warnings: [...plan.assumptions, ...warnings],
    status: "failed",
    executionDurationMs: Date.now() - startedAt,
    generatedAt: new Date().toISOString(),
    clarification: plan.clarification,
  };
}

function buildAgentResults(
  plan: ReturnType<typeof planQuery>,
  toolResults: ToolExecutionResult[],
  evidence: EvidenceRecord[],
  confidence: Confidence
): SupervisorResult["agentResults"] {
  return AGENT_IDS.filter((agentId) => plan.agents.includes(agentId)).map((agentId) => {
    const results = toolResults.filter((result) => result.agentId === agentId);
    const agentEvidence = evidence.filter((item) =>
      results.some((result) => result.evidenceId === item.evidenceId)
    );
    const successful = results.filter((result) => result.status === "success");
    const failed = results.filter((result) => result.status === "failed" || result.status === "timeout");
    const status = successful.length === 0 ? "failed" : failed.length > 0 ? "partial" : "success";
    const agentConfidence = successful.length === 0
      ? "low"
      : minimumConfidence(agentEvidence.map((item) => item.validator?.confidence ?? "low"));

    const findings =
      successful.length === 1
        ? successful[0]?.findings
        : successful.length > 0
          ? {
              tools: Object.fromEntries(
                successful.map((result) => [result.toolName, result.findings])
              ),
            }
          : null;

    return {
      taskId: `${plan.correlationId}:${agentId}`,
      agentId,
      status,
      findings,
      evidence: agentEvidence,
      confidence: agentConfidence,
      generatedAt: new Date().toISOString(),
      warnings: unique([
        ...successful.flatMap((result) => result.warnings ?? []),
        ...failed.map((result) => result.error ?? `${result.toolName} failed`),
        ...agentEvidence.flatMap((item) => item.limitations),
      ]),
    };
  });
}

function aggregateFindings(toolResults: ToolExecutionResult[]): Record<string, unknown> {
  const grouped = new Map<string, ToolExecutionResult[]>();
  for (const result of toolResults) {
    if (result.status !== "success") continue;
    const current = grouped.get(result.agentId) ?? [];
    current.push(result);
    grouped.set(result.agentId, current);
  }

  const aggregated: Record<string, unknown> = {};
  for (const [agentId, results] of grouped.entries()) {
    aggregated[agentId] =
      results.length === 1
        ? results[0]?.findings
        : {
            tools: Object.fromEntries(
              results.map((result) => [result.toolName, result.findings])
            ),
          };
  }
  return aggregated;
}

export async function executeSupervisor(
  query: string,
  requestedBy: string,
  correlationId?: string,
  contextInput?: SupervisorExecutionContext
): Promise<SupervisorResult> {
  const startedAt = Date.now();
  const id = correlationId ?? uuidv4();
  const context: ToolExecutionContext = {
    correlationId: id,
    requestedBy,
    permissions: contextInput?.permissions ?? [],
    adminRole: contextInput?.adminRole,
    countryScopeCode: contextInput?.countryScopeCode,
  };

  const plan = planQuery(query, requestedBy, id);

  if (plan.clarification || plan.tools.length === 0) {
    return emptyResult(
      plan,
      context,
      id,
      startedAt,
      plan.clarification
        ? "Clarification required before execution."
        : "No executable read-only tools were selected.",
      plan.policy.required
        ? ["Policy retrieval is not enabled in this phase; no policy answer is available."]
        : []
    );
  }

  if (
    context.countryScopeCode &&
    plan.filters.country !== undefined &&
    plan.filters.country !== context.countryScopeCode
  ) {
    return emptyResult(
      plan,
      context,
      id,
      startedAt,
      "COUNTRY_SCOPE_DENIED",
      ["The requested country is outside the actor's allowed country scope."],
      denialAnomalies("COUNTRY_SCOPE_DENIED", [])
    );
  }

  const permissionIssues: string[] = [];
  const executable: Array<{ tool: ToolContract; params: Record<string, unknown> }> = [];

  for (const toolName of plan.tools) {
    const tool = getTool(toolName);
    if (!tool) {
      permissionIssues.push(`Tool is not registered: ${toolName}.`);
      continue;
    }

    const required = tool.permissions[0];
    if (!hasPermission(context.adminRole, context.permissions, required as Permission)) {
      permissionIssues.push(`Missing permission '${required}' for tool '${tool.name}'.`);
      continue;
    }

    try {
      const params = buildToolParams(tool, plan.filters, {
        ...(tool.name === "policy_search" ? { query: plan.query } : {}),
      });
      executable.push({ tool, params });
    } catch (error) {
      permissionIssues.push(
        `Invalid parameters for tool '${tool.name}': ${error instanceof Error ? error.message : String(error)}.`
      );
    }
  }

  if (executable.length === 0) {
    const evidence = permissionIssues.map((issue) =>
      errorEvidence(id, getTool(plan.tools[0]) ?? getTool("platform_kpis")!, {}, issue)
    );
    const validator: EvidenceValidationResult = {
      approved: false,
      confidence: "low",
      issues: permissionIssues,
      warnings: plan.assumptions,
      conflicts: [],
    };
    return {
      correlationId: id,
      query: plan.query,
      intent: plan.intent,
      intentConfidence: plan.intentConfidence,
      agents: plan.agents,
      tools: plan.tools,
      filters: plan.filters,
      risk: "read-only",
      plan,
      toolResults: [],
      evidence,
      agentResults: [],
      aggregatedFindings: {},
      confidence: "low",
      validator,
      citations: [],
      answer: null,
      anomalies: denialAnomalies("No executable read-only tools were selected.", permissionIssues),
      warnings: [...plan.assumptions, ...permissionIssues],
      status: "failed",
      executionDurationMs: Date.now() - startedAt,
      generatedAt: new Date().toISOString(),
      clarification: plan.clarification,
    };
  }

  const toolResults = await mapLimit(executable, 4, async ({ tool, params }) =>
    executeOneTool(tool, params, context, id)
  );

  const evidence = toolResults.flatMap((result) => {
    const tool = getTool(result.toolName);
    if (!tool) return [];
    const parameters = result.parameters ?? buildToolParams(tool, plan.filters);
    if (result.status === "success" || result.status === "partial") {
      return [createEvidence({
        correlationId: id,
        tool,
        parameters,
        result: {
          findings: result.findings,
          metrics: result.metrics,
          recordCount: result.recordCount ?? 0,
          dataFreshness: result.dataFreshness ?? realtimeFreshness(tool.name),
          limitations: result.limitations ?? [],
          warnings: result.warnings,
          citations: result.citations,
        },
      })];
    }
    return [errorEvidence(id, tool, parameters, result.error ?? "Tool execution failed.")];
  });

  const validation = validateExecution(toolResults, evidence);

  const synthesis = synthesizeAnswer(evidence, toolResults, validation, plan);

  const anomalies = detectAnomalies(toolResults, evidence, validation, plan);

  const warnings = unique([
    ...plan.assumptions,
    ...toolResults.flatMap((result) => result.warnings ?? []),
    ...toolResults.flatMap((result) => result.limitations ?? []),
    ...validation.warnings,
    ...validation.issues,
  ]);

  const hasSuccess = toolResults.some((result) => result.status === "success" || result.status === "partial");
  const hasFailure = toolResults.some((result) => result.status === "failed" || result.status === "timeout");
  const status: SupervisorResult["status"] = hasFailure
    ? hasSuccess
      ? "partial"
      : "failed"
    : "success";

  const agentResults = buildAgentResults(plan, toolResults, evidence, validation.confidence);

  return {
    correlationId: id,
    query: plan.query,
    intent: plan.intent,
    intentConfidence: plan.intentConfidence,
    agents: plan.agents,
    tools: plan.tools,
    filters: plan.filters,
    risk: "read-only",
    plan,
    toolResults,
    evidence,
    agentResults,
    aggregatedFindings: aggregateFindings(toolResults),
    confidence: validation.confidence,
    validator: validation,
    citations: synthesis.citations,
    answer: synthesis.answer,
    anomalies,
    warnings,
    status,
    executionDurationMs: Date.now() - startedAt,
    generatedAt: new Date().toISOString(),
    clarification: plan.clarification,
  };
}

export function planSupervisor(
  query: string,
  requestedBy: string,
  correlationId?: string
): ReturnType<typeof planQuery> {
  return planSupervisorPlanner(query, requestedBy, correlationId);
}

export { AGENT_IDS };
