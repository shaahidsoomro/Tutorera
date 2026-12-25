import { Request, Response } from "express";
import * as actionService from "../agents/actions";
import { ACTION_RISK_MAP } from "../models/ActionProposal.model";

export async function proposeActionController(req: Request, res: Response): Promise<void> {
  const { actionType, targetEntity, parameters, rollbackMetadata } = req.body;
  const proposedBy = (req as any).user?.id ?? req.body.proposedBy;

  if (!actionType || !proposedBy) {
    res.status(400).json({ error: "actionType and proposedBy are required." });
    return;
  }

  const result = await actionService.proposeAction({
    actionType,
    proposedBy,
    targetEntity,
    parameters,
    rollbackMetadata,
  });

  res.status(201).json({
    proposalId: result.proposal.proposalId,
    actionType: result.proposal.actionType,
    riskLevel: result.proposal.riskLevel,
    requiredApprovals: result.proposal.requiredApprovals,
    status: result.proposal.status,
    proposedBy: result.proposal.proposedBy,
    proposedAt: result.proposal.proposedAt,
    auditTrail: result.proposal.auditTrail,
  });
}

export async function approveActionController(req: Request, res: Response): Promise<void> {
  const { proposalId } = req.params;
  const actor = (req as any).user?.id ?? req.body.actor;

  if (!actor) {
    res.status(400).json({ error: "actor is required." });
    return;
  }

  const result = await actionService.approveAction(proposalId, actor);

  if (!result.approved) {
    res.status(400).json({ error: result.reason, proposal: result.proposal });
    return;
  }

  res.status(200).json({
    proposalId: result.proposal.proposalId,
    status: result.proposal.status,
    approvedBy: result.proposal.approvedBy,
    requiredApprovals: result.proposal.requiredApprovals,
    auditTrail: result.proposal.auditTrail,
  });
}

export async function rejectActionController(req: Request, res: Response): Promise<void> {
  const { proposalId } = req.params;
  const { reason } = req.body;
  const actor = (req as any).user?.id ?? req.body.actor;

  if (!actor || !reason) {
    res.status(400).json({ error: "actor and reason are required." });
    return;
  }

  const result = await actionService.rejectAction(proposalId, actor, reason);

  if (!result.rejected) {
    res.status(400).json({ error: result.rejectReason, proposal: result.proposal });
    return;
  }

  res.status(200).json({
    proposalId: result.proposal.proposalId,
    status: result.proposal.status,
    rejectedBy: result.proposal.rejectedBy,
    rejectionReason: result.proposal.rejectionReason,
    auditTrail: result.proposal.auditTrail,
  });
}

export async function cancelActionController(req: Request, res: Response): Promise<void> {
  const { proposalId } = req.params;
  const { reason } = req.body;
  const actor = (req as any).user?.id ?? req.body.actor;

  if (!actor || !reason) {
    res.status(400).json({ error: "actor and reason are required." });
    return;
  }

  const result = await actionService.cancelAction(proposalId, actor, reason);

  if (!result.cancelled) {
    res.status(400).json({ error: result.cancelReason, proposal: result.proposal });
    return;
  }

  res.status(200).json({
    proposalId: result.proposal.proposalId,
    status: result.proposal.status,
    auditTrail: result.proposal.auditTrail,
  });
}

export async function listPendingActionsController(req: Request, res: Response): Promise<void> {
  const { riskLevel, actionType, limit } = req.query;

  const items = await actionService.listPendingActions({
    riskLevel: riskLevel as any,
    actionType: actionType as string,
    limit: limit ? Number(limit) : undefined,
  });

  res.status(200).json({
    total: items.length,
    items: items.map((p) => ({
      proposalId: p.proposalId,
      actionType: p.actionType,
      riskLevel: p.riskLevel,
      requiredApprovals: p.requiredApprovals,
      status: p.status,
      proposedBy: p.proposedBy,
      proposedAt: p.proposedAt,
      approvedBy: p.approvedBy,
      targetEntity: p.targetEntity,
      parameters: p.parameters,
    })),
  });
}

export async function getActionController(req: Request, res: Response): Promise<void> {
  const { proposalId } = req.params;

  const proposal = await actionService.getActionProposal(proposalId);

  if (!proposal) {
    res.status(404).json({ error: "Proposal not found." });
    return;
  }

  res.status(200).json({
    proposalId: proposal.proposalId,
    actionType: proposal.actionType,
    riskLevel: proposal.riskLevel,
    requiredApprovals: proposal.requiredApprovals,
    status: proposal.status,
    proposedBy: proposal.proposedBy,
    proposedAt: proposal.proposedAt,
    approvedBy: proposal.approvedBy,
    rejectedBy: proposal.rejectedBy,
    rejectionReason: proposal.rejectionReason,
    executedAt: proposal.executedAt,
    executedBy: proposal.executedBy,
    executionResult: proposal.executionResult,
    rollbackMetadata: proposal.rollbackMetadata,
    auditTrail: proposal.auditTrail,
    targetEntity: proposal.targetEntity,
    parameters: proposal.parameters,
    createdAt: proposal.createdAt,
  });
}

export async function rollbackActionController(req: Request, res: Response): Promise<void> {
  const { proposalId } = req.params;
  const actor = (req as any).user?.id ?? req.body.actor;

  if (!actor) {
    res.status(400).json({ error: "actor is required." });
    return;
  }

  const result = await actionService.rollbackAction(proposalId, actor);

  if (!result.rolledBack) {
    res.status(400).json({ error: result.error, proposal: result.proposal });
    return;
  }

  res.status(200).json({
    proposalId: result.proposal.proposalId,
    status: result.proposal.status,
    rolledBack: true,
    rollbackMetadata: result.proposal.rollbackMetadata,
    auditTrail: result.proposal.auditTrail,
  });
}
