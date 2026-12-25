import ActionProposal, { REQUIRED_APPROVALS, ACTION_RISK_MAP } from "../models/ActionProposal.model";
import * as actionService from "../agents/actions";

describe("Action Proposal — human-approved workflow", () => {
  const proposer = "admin-proposer";
  const approver1 = "admin-approver-1";
  const approver2 = "admin-approver-2";

  test("proposeAction creates a proposal with correct risk level and required approvals", async () => {
    const result = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
      targetEntity: { type: "TutorProfile", id: "tutor-123" },
      parameters: { tutorId: "tutor-123" },
    });

    expect(result.created).toBe(true);
    expect(result.proposal.actionType).toBe("approve_tutor");
    expect(result.proposal.riskLevel).toBe("medium");
    expect(result.proposal.requiredApprovals).toBe(REQUIRED_APPROVALS.medium);
    expect(result.proposal.status).toBe("proposed");
    expect(result.proposal.proposedBy).toBe(proposer);
    expect(result.proposal.auditTrail).toHaveLength(1);
    expect(result.proposal.auditTrail[0].action).toBe("proposed");
    expect(result.proposal.proposalId).toMatch(/^act-/);
  });

  test("proposeAction maps action types to risk levels correctly", async () => {
    const high = await actionService.proposeAction({
      actionType: "bulk_approve_tutors",
      proposedBy: proposer,
    });
    expect(high.proposal.riskLevel).toBe("high");
    expect(high.proposal.requiredApprovals).toBe(2);

    const critical = await actionService.proposeAction({
      actionType: "initiate_refund",
      proposedBy: proposer,
    });
    expect(critical.proposal.riskLevel).toBe("critical");
    expect(critical.proposal.requiredApprovals).toBe(3);
  });

  test("approveAction progresses status to approved when threshold met", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    const result = await actionService.approveAction(proposal.proposalId, approver1);

    expect(result.approved).toBe(true);
    expect(result.proposal.status).toBe("approved");
    expect(result.proposal.approvedBy).toContain(approver1);
    expect(result.proposal.approvedBy).toHaveLength(1);
    expect(result.proposal.auditTrail.length).toBeGreaterThanOrEqual(2);
    expect(result.proposal.auditTrail.some((e) => e.action === "approved")).toBe(true);
  });

  test("approveAction requires multiple approvals for high-risk actions", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "bulk_approve_tutors",
      proposedBy: proposer,
    });

    const first = await actionService.approveAction(proposal.proposalId, approver1);
    expect(first.approved).toBe(true);
    expect(first.proposal.status).toBe("proposed"); // still proposed, needs 2

    const second = await actionService.approveAction(proposal.proposalId, approver2);
    expect(second.approved).toBe(true);
    expect(second.proposal.status).toBe("approved");
    expect(second.proposal.approvedBy).toHaveLength(2);
  });

  test("approveAction prevents duplicate approvals from the same actor", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    await actionService.approveAction(proposal.proposalId, approver1);
    const duplicate = await actionService.approveAction(proposal.proposalId, approver1);

    expect(duplicate.approved).toBe(false);
    expect(duplicate.reason).toContain("already approved");
  });

  test("approveAction prevents self-approval for non-low-risk actions", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    const result = await actionService.approveAction(proposal.proposalId, proposer);

    expect(result.approved).toBe(false);
    expect(result.reason).toContain("Self-approval");
  });

  test("rejectAction transitions status to rejected with reason", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "reject_tutor",
      proposedBy: proposer,
    });

    const result = await actionService.rejectAction(proposal.proposalId, approver1, "Insufficient documentation");

    expect(result.rejected).toBe(true);
    expect(result.proposal.status).toBe("rejected");
    expect(result.proposal.rejectedBy).toBe(approver1);
    expect(result.proposal.rejectionReason).toBe("Insufficient documentation");
    expect(result.proposal.auditTrail.some((e) => e.action === "rejected")).toBe(true);
  });

  test("rejectAction cannot be applied to already-rejected proposals", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "reject_tutor",
      proposedBy: proposer,
    });

    await actionService.rejectAction(proposal.proposalId, approver1, "First rejection");
    const second = await actionService.rejectAction(proposal.proposalId, approver2, "Second rejection");

    expect(second.rejected).toBe(false);
    expect(second.rejectReason).toContain("Cannot reject");
  });

  test("executeAction only executes approved proposals", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    // Not approved yet
    const notApproved = await actionService.executeAction(proposal.proposalId, approver1, async () => "executed");
    expect(notApproved.executed).toBe(false);
    expect(notApproved.error).toContain("Approval required");

    // Approve then execute
    await actionService.approveAction(proposal.proposalId, approver1);
    const executed = await actionService.executeAction(proposal.proposalId, approver1, async () => ({ success: true }));
    expect(executed.executed).toBe(true);
    expect(executed.proposal.status).toBe("executed");
    expect(executed.proposal.executedAt).toBeTruthy();
    expect(executed.proposal.executedBy).toBe(approver1);
    expect(executed.result).toEqual({ success: true });
    expect(executed.proposal.auditTrail.some((e) => e.action === "executed")).toBe(true);
  });

  test("executeAction handles executor errors gracefully", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    await actionService.approveAction(proposal.proposalId, approver1);

    const failed = await actionService.executeAction(proposal.proposalId, approver1, async () => {
      throw new Error("Database connection failed");
    });

    expect(failed.executed).toBe(false);
    expect(failed.error).toBe("Database connection failed");
    expect(failed.proposal.status).toBe("failed");
    expect(failed.proposal.auditTrail.some((e) => e.action === "execution-failed")).toBe(true);
  });

  test("executeAction prevents executing a non-approved proposal", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    const result = await actionService.executeAction(proposal.proposalId, approver1, async () => "ok");

    expect(result.executed).toBe(false);
    expect(result.error).toContain("Approval required");
  });

  test("cancelAction prevents execution of cancelled proposals", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    const cancelled = await actionService.cancelAction(proposal.proposalId, proposer, "No longer needed");
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.proposal.status).toBe("cancelled");

    const approve = await actionService.approveAction(proposal.proposalId, approver1);
    expect(approve.approved).toBe(false);

    const execute = await actionService.executeAction(proposal.proposalId, approver1, async () => "ok");
    expect(execute.executed).toBe(false);
  });

  test("cancelAction cannot cancel an executed action", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    await actionService.approveAction(proposal.proposalId, approver1);
    await actionService.executeAction(proposal.proposalId, approver1, async () => "ok");

    const cancel = await actionService.cancelAction(proposal.proposalId, approver1, "Too late");
    expect(cancel.cancelled).toBe(false);
    expect(cancel.cancelReason).toContain("Cannot cancel an executed action");
  });

  test("listPendingActions returns only proposed actions sorted by risk", async () => {
    await actionService.proposeAction({ actionType: "approve_tutor", proposedBy: proposer });
    await actionService.proposeAction({ actionType: "initiate_refund", proposedBy: proposer });
    await actionService.proposeAction({ actionType: "bulk_approve_tutors", proposedBy: proposer });

    const pending = await actionService.listPendingActions();
    expect(pending.length).toBeGreaterThanOrEqual(3);

    // Critical risk should come first
    const riskLevels = pending.map((p) => p.riskLevel);
    const criticalIndex = riskLevels.indexOf("critical");
    const highIndex = riskLevels.indexOf("high");
    const mediumIndex = riskLevels.indexOf("medium");
    expect(criticalIndex).toBeLessThan(highIndex);
    expect(highIndex).toBeLessThan(mediumIndex);
  });

  test("listPendingActions filters by risk level", async () => {
    await actionService.proposeAction({ actionType: "initiate_refund", proposedBy: proposer });
    await actionService.proposeAction({ actionType: "approve_tutor", proposedBy: proposer });

    const critical = await actionService.listPendingActions({ riskLevel: "critical" });
    expect(critical.every((p) => p.riskLevel === "critical")).toBe(true);
  });

  test("getActionProposal returns the full proposal", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
      parameters: { tutorId: "tutor-456" },
    });

    const found = await actionService.getActionProposal(proposal.proposalId);
    expect(found).not.toBeNull();
    expect(found?.proposalId).toBe(proposal.proposalId);
    expect(found?.parameters).toEqual({ tutorId: "tutor-456" });
  });

  test("getActionProposal returns null for unknown proposal", async () => {
    const found = await actionService.getActionProposal("nonexistent-proposal-id");
    expect(found).toBeNull();
  });

  test("rollbackAction records rollback metadata for executed actions", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
      rollbackMetadata: { revertAction: "revert_tutor_approval", data: { previousStatus: "pending" } },
    });

    await actionService.approveAction(proposal.proposalId, approver1);
    await actionService.executeAction(proposal.proposalId, approver1, async () => ({ success: true }));

    const rollback = await actionService.rollbackAction(proposal.proposalId, approver1);
    expect(rollback.rolledBack).toBe(true);
    expect(rollback.proposal.rollbackMetadata?.revertedAt).toBeTruthy();
    expect(rollback.proposal.rollbackMetadata?.revertedBy).toBe(approver1);
    expect(rollback.proposal.auditTrail.some((e) => e.action === "rollback-initiated")).toBe(true);
  });

  test("rollbackAction fails for non-executed actions", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    const rollback = await actionService.rollbackAction(proposal.proposalId, approver1);
    expect(rollback.rolledBack).toBe(false);
    expect(rollback.error).toContain("Only executed actions can be rolled back");
  });

  test("rollbackAction fails for proposals without rollback metadata", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    await actionService.approveAction(proposal.proposalId, approver1);
    await actionService.executeAction(proposal.proposalId, approver1, async () => ({ success: true }));

    const rollback = await actionService.rollbackAction(proposal.proposalId, approver1);
    expect(rollback.rolledBack).toBe(false);
    expect(rollback.error).toContain("No rollback metadata available");
  });

  test("audit trail records every state transition", async () => {
    const { proposal } = await actionService.proposeAction({
      actionType: "approve_tutor",
      proposedBy: proposer,
    });

    await actionService.approveAction(proposal.proposalId, approver1);
    await actionService.executeAction(proposal.proposalId, approver1, async () => ({ success: true }));

    const final = await actionService.getActionProposal(proposal.proposalId);
    expect(final?.auditTrail.length).toBeGreaterThanOrEqual(3);
    const actions = final?.auditTrail.map((e) => e.action);
    expect(actions).toContain("proposed");
    expect(actions).toContain("approved");
    expect(actions).toContain("execution-started");
    expect(actions).toContain("executed");
  });
});