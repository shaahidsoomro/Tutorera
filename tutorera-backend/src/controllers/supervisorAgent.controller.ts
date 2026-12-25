import { Response } from "express";
import { AuthRequest } from "../types";
import { AGENT_REGISTRY } from "../agents/registry";
import {
  executeSupervisor,
  planSupervisor,
  SupervisorExecutionContext,
} from "../agents/supervisor";
import { logAudit } from "../utils/logAudit";
import SupervisorExecution from "../models/SupervisorExecution.model";

function actorContext(req: AuthRequest): SupervisorExecutionContext {
  return {
    permissions: req.user?.adminPermissions ?? [],
    adminRole: req.user?.adminRole,
    countryScopeCode: req.countryScopeCode,
  };
}

// GET /api/admin/agents
// List all registered specialist agents with typed tools and status
export const listAgents = async (_req: AuthRequest, res: Response): Promise<void> => {
  res.status(200).json({
    success: true,
    agents: AGENT_REGISTRY,
  });
};

// POST /api/admin/agents/supervisor/plan
// Classify intent and return a structured plan (no execution, no DB reads)
export const planAgentExecution = async (req: AuthRequest, res: Response): Promise<void> => {
  const query = (req.body as { query?: string }).query as string;
  const requestedBy = req.user?._id?.toString() ?? "unknown";

  const plan = planSupervisor(query, requestedBy);

  await logAudit({
    action: "supervisor.plan",
    actor: req.user?.email ?? "admin",
    actorId: requestedBy,
    entity: "SupervisorAgent",
    metadata: {
      correlationId: plan.correlationId,
      query: plan.query.slice(0, 500),
      intentId: plan.intent,
      selectedAgents: plan.selectedAgents,
      tools: plan.tools,
      filters: plan.filters,
      risk: plan.risk,
    },
  });

  res.status(200).json({ success: true, plan });
};

// POST /api/admin/agents/supervisor/execute
// Full orchestrated execution across the selected read-only tools
export const executeAgentQuery = async (req: AuthRequest, res: Response): Promise<void> => {
  const query = (req.body as { query?: string }).query as string;
  const requestedBy = req.user?._id?.toString() ?? "unknown";
  const context = actorContext(req);

  const result = await executeSupervisor(query, requestedBy, undefined, context);

  const evidenceByTool = new Map(result.evidence.map((item) => [item.queryOrTool, item]));
  const toolCalls = result.toolResults.map((item) => ({
    toolName: item.toolName,
    agentId: item.agentId,
    status: item.status,
    parameters: evidenceByTool.get(item.toolName)?.parameters,
    recordCount: item.recordCount,
    durationMs: item.durationMs,
    error: item.error,
    evidenceId: item.evidenceId,
  }));

  await SupervisorExecution.create({
    correlationId: result.correlationId,
    requestedBy,
    query: result.query,
    intent: result.query,
    intentId: result.intent,
    status: result.status,
    selectedAgents: result.agents,
    agentStatuses: result.agentResults.map((item) => ({
      agentId: item.agentId,
      status: item.status,
      confidence: item.confidence,
    })),
    durationMs: result.executionDurationMs,
    warnings: result.warnings,
    result: result.aggregatedFindings,
    plan: result.plan,
    toolCalls,
    evidence: result.evidence.map((item) => ({ ...item, toolName: item.queryOrTool })),
    confidence: result.confidence,
    validator: result.validator,
    citations: result.citations,
    answer: result.answer,
    anomalies: result.anomalies,
  } as any);

  await logAudit({
    action: "supervisor.execute",
    actor: req.user?.email ?? "admin",
    actorId: requestedBy,
    entity: "SupervisorAgent",
    metadata: {
      correlationId: result.correlationId,
      query: result.query.slice(0, 500),
      intentId: result.intent,
      durationMs: result.executionDurationMs,
      status: result.status,
      confidence: result.confidence,
      toolResults: result.toolResults.map((item) => ({
        toolName: item.toolName,
        status: item.status,
        recordCount: item.recordCount,
        error: item.error,
      })),
      validatorIssues: result.validator.issues,
      warnings: result.warnings,
    },
  });

  res.status(200).json({ success: true, result });
};

// GET /api/admin/agents/:agentId/summary
// Individual agent metrics snapshot
export const getAgentSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  const { agentId } = req.params;
  const agent = AGENT_REGISTRY.find((item) => item.id === agentId);

  if (!agent) {
    res.status(404).json({ success: false, message: `Agent '${agentId}' not found.` });
    return;
  }

  const query = `summary for ${agentId}`;
  const requestedBy = req.user?._id?.toString() ?? "unknown";
  const result = await executeSupervisor(query, requestedBy, undefined, actorContext(req));
  const agentResult = result.agentResults.find((item) => item.agentId === agentId);

  res.status(200).json({
    success: true,
    agent,
    summary: agentResult ?? null,
    correlationId: result.correlationId,
  });
};

// GET /api/admin/agents/supervisor/history
// Persistent supervisor executions, plans, tool calls, evidence, and feedback
export const getSupervisorHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const requestedBy = req.user?._id?.toString();
  const history = await SupervisorExecution.find({ requestedBy })
    .sort({ createdAt: -1 })
    .limit(limit)
    .select(
      "correlationId query intent intentId status selectedAgents agentStatuses durationMs warnings confidence createdAt plan toolCalls evidence validator citations answer anomalies feedback"
    )
    .lean();
  res.status(200).json({ success: true, history });
};

// POST /api/admin/agents/supervisor/history/:correlationId/feedback
// Record admin acceptance or correction of a prior answer
export const recordSupervisorFeedback = async (req: AuthRequest, res: Response): Promise<void> => {
  const { correlationId } = req.params;
  const requestedBy = req.user?._id?.toString() ?? "unknown";
  const body = req.body as {
    decision?: "accepted" | "corrected" | "rejected";
    correction?: string;
    reason?: string;
    rating?: number;
  };

  if (!body.decision || !["accepted", "corrected", "rejected"].includes(body.decision)) {
    res.status(400).json({ success: false, message: "A valid decision is required." });
    return;
  }

  const execution = await SupervisorExecution.findOne({
    correlationId,
    requestedBy,
  }).lean();

  if (!execution) {
    res.status(404).json({ success: false, message: "Supervisor execution not found." });
    return;
  }

  const updated = await SupervisorExecution.findOneAndUpdate(
    { correlationId, requestedBy },
    {
      $set: {
        feedback: {
          decision: body.decision,
          correction: body.correction,
          reason: body.reason,
          rating: body.rating,
          feedbackBy: requestedBy,
          createdAt: new Date(),
        },
      },
    },
    { new: true }
  ).lean();

  await logAudit({
    action: "supervisor.feedback",
    actor: req.user?.email ?? "admin",
    actorId: requestedBy,
    entity: "SupervisorAgent",
    targetId: correlationId,
    metadata: {
      decision: body.decision,
      hasCorrection: Boolean(body.correction),
      reason: body.reason,
      rating: body.rating,
    },
  });

  res.status(200).json({ success: true, execution: updated });
};
