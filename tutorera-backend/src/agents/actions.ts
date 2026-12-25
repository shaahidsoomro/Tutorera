import { randomUUID } from "crypto";
import ActionProposal, {
  ACTION_RISK_MAP,
  REQUIRED_APPROVALS,
  type IActionProposal,
  type ActionRiskLevel,
} from "../models/ActionProposal.model";

export interface ActionProposalInput {
  actionType: string;
  proposedBy: string;
  targetEntity?: { type: string; id: string };
  parameters?: Record<string, unknown>;
  rollbackMetadata?: { revertAction: string; data: unknown };
}

export interface ActionProposalResult {
  proposal: IActionProposal;
  created: boolean;
}

export async function proposeAction(input: ActionProposalInput): Promise<ActionProposalResult> {
  const riskLevel = ACTION_RISK_MAP[input.actionType] ?? "medium";
  const requiredApprovals = REQUIRED_APPROVALS[riskLevel];

  const proposal = await ActionProposal.create({
    proposalId: `act-${randomUUID()}`,
    actionType: input.actionType,
    riskLevel,
    requiredApprovals,
    status: "proposed",
    proposedBy: input.proposedBy,
    proposedAt: new Date(),
    approvedBy: [],
    auditTrail: [
      {
        timestamp: new Date(),
        actor: input.proposedBy,
        action: "proposed",
        detail: { actionType: input.actionType, riskLevel, targetEntity: input.targetEntity },
      },
    ],
    targetEntity: input.targetEntity,
    parameters: input.parameters,
    rollbackMetadata: input.rollbackMetadata,
  });

  return { proposal, created: true };
}

export async function approveAction(
  proposalId: string,
  actor: string
): Promise<{ proposal: IActionProposal; approved: boolean; reason?: string }> {
  const proposal = await ActionProposal.findOne({ proposalId });
  if (!proposal) {
    return { proposal: null as any, approved: false, reason: "Proposal not found." };
  }

  if (proposal.status !== "proposed" && proposal.status !== "approved") {
    return { proposal, approved: false, reason: `Cannot approve a proposal in status '${proposal.status}'.` };
  }

  if (proposal.proposedBy === actor && proposal.requiredApprovals === 1) {
    // self-approval only for low risk
    if (proposal.riskLevel !== "low") {
      return { proposal, approved: false, reason: "Self-approval is not allowed for this risk level." };
    }
  }

  if (proposal.approvedBy.includes(actor)) {
    return { proposal, approved: false, reason: "Actor has already approved this proposal." };
  }

  proposal.approvedBy.push(actor);
  proposal.auditTrail.push({
    timestamp: new Date(),
    actor,
    action: "approved",
    detail: { approvalCount: proposal.approvedBy.length, required: proposal.requiredApprovals },
  });

  if (proposal.approvedBy.length >= proposal.requiredApprovals) {
    proposal.status = "approved";
  }

  await proposal.save();
  return { proposal, approved: true };
}

export async function rejectAction(
  proposalId: string,
  actor: string,
  reason: string
): Promise<{ proposal: IActionProposal; rejected: boolean; rejectReason?: string }> {
  const proposal = await ActionProposal.findOne({ proposalId });
  if (!proposal) {
    return { proposal: null as any, rejected: false, rejectReason: "Proposal not found." };
  }

  if (proposal.status !== "proposed" && proposal.status !== "approved") {
    return { proposal, rejected: false, rejectReason: `Cannot reject a proposal in status '${proposal.status}'.` };
  }

  proposal.status = "rejected";
  proposal.rejectedBy = actor;
  proposal.rejectionReason = reason;
  proposal.auditTrail.push({
    timestamp: new Date(),
    actor,
    action: "rejected",
    detail: { reason },
  });

  await proposal.save();
  return { proposal, rejected: true };
}

export async function executeAction(
  proposalId: string,
  actor: string,
  executor: (proposal: IActionProposal) => Promise<unknown>
): Promise<{ proposal: IActionProposal; executed: boolean; result?: unknown; error?: string }> {
  const proposal = await ActionProposal.findOne({ proposalId });
  if (!proposal) {
    return { proposal: null as any, executed: false, error: "Proposal not found." };
  }

  if (proposal.status !== "approved") {
    return { proposal, executed: false, error: `Cannot execute a proposal in status '${proposal.status}'. Approval required first.` };
  }

  proposal.auditTrail.push({
    timestamp: new Date(),
    actor,
    action: "execution-started",
    detail: { executedBy: actor },
  });

  try {
    const result = await executor(proposal);
    proposal.status = "executed";
    proposal.executedAt = new Date();
    proposal.executedBy = actor;
    proposal.executionResult = result;
    proposal.auditTrail.push({
      timestamp: new Date(),
      actor,
      action: "executed",
      detail: { result },
    });
    await proposal.save();
    return { proposal, executed: true, result };
  } catch (error) {
    proposal.status = "failed";
    proposal.executionResult = { error: (error as Error).message };
    proposal.auditTrail.push({
      timestamp: new Date(),
      actor,
      action: "execution-failed",
      detail: { error: (error as Error).message },
    });
    await proposal.save();
    return { proposal, executed: false, error: (error as Error).message };
  }
}

export async function cancelAction(
  proposalId: string,
  actor: string,
  reason: string
): Promise<{ proposal: IActionProposal; cancelled: boolean; cancelReason?: string }> {
  const proposal = await ActionProposal.findOne({ proposalId });
  if (!proposal) {
    return { proposal: null as any, cancelled: false, cancelReason: "Proposal not found." };
  }

  if (proposal.status === "executed") {
    return { proposal, cancelled: false, cancelReason: "Cannot cancel an executed action." };
  }

  proposal.status = "cancelled";
  proposal.auditTrail.push({
    timestamp: new Date(),
    actor,
    action: "cancelled",
    detail: { reason },
  });
  await proposal.save();
  return { proposal, cancelled: true };
}

export async function listPendingActions(options?: {
  riskLevel?: ActionRiskLevel;
  actionType?: string;
  limit?: number;
}): Promise<IActionProposal[]> {
  const filter: Record<string, unknown> = { status: "proposed" };
  if (options?.riskLevel) filter.riskLevel = options.riskLevel;
  if (options?.actionType) filter.actionType = options.actionType;

  const riskOrder: Record<ActionRiskLevel, number> = { critical: 0, high: 1, medium: 2, low: 3 };

  const items = await ActionProposal.find(filter)
    .sort({ proposedAt: -1 })
    .limit(options?.limit ?? 50)
    .lean();

  return items.sort(
    (a, b) =>
      (riskOrder[a.riskLevel as ActionRiskLevel] ?? 4) -
        (riskOrder[b.riskLevel as ActionRiskLevel] ?? 4) ||
      new Date(b.proposedAt).getTime() - new Date(a.proposedAt).getTime()
  ) as unknown as IActionProposal[];
}

export async function getActionProposal(proposalId: string): Promise<IActionProposal | null> {
  return ActionProposal.findOne({ proposalId }).lean() as unknown as IActionProposal | null;
}

export async function rollbackAction(
  proposalId: string,
  actor: string
): Promise<{ proposal: IActionProposal; rolledBack: boolean; error?: string }> {
  const proposal = await ActionProposal.findOne({ proposalId });
  if (!proposal) {
    return { proposal: null as any, rolledBack: false, error: "Proposal not found." };
  }

  if (proposal.status !== "executed") {
    return { proposal, rolledBack: false, error: "Only executed actions can be rolled back." };
  }

  if (!proposal.rollbackMetadata) {
    return { proposal, rolledBack: false, error: "No rollback metadata available." };
  }

  proposal.auditTrail.push({
    timestamp: new Date(),
    actor,
    action: "rollback-initiated",
    detail: { revertAction: proposal.rollbackMetadata.revertAction },
  });
  proposal.rollbackMetadata.revertedAt = new Date();
  proposal.rollbackMetadata.revertedBy = actor;
  await proposal.save();

  return { proposal, rolledBack: true };
}
