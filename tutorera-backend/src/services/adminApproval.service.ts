// src/services/adminApproval.service.ts
//
// Human-approval workflow for sensitive admin actions.
// An action is submitted as a "pending" request and must be approved (or
// rejected) by a DIFFERENT admin with the required permission before it runs.
// Once approved, the action is executed from the request payload by the
// execution layer below.

import mongoose from "mongoose";
import AdminApprovalRequest, {
  type IAdminApprovalRequest,
} from "../models/AdminApprovalRequest.model";
import AuditLog from "../models/AuditLog.model";
import AccountEnforcement from "../models/AccountEnforcement.model";
import User from "../models/User.model";
import SafetyCase from "../models/SafetyCase.model";
import { hasPermission, Permission } from "../config/rbac";
import { logAudit } from "../utils/logAudit";
import logger from "../config/logger";

const APPROVAL_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours

export interface SubmitApprovalInput {
  requestedByAdminId: string;
  requestedByAdminName: string;
  action: string;
  targetEntity: string;
  targetId: string;
  targetName?: string;
  payload?: Record<string, unknown>;
  rationale: string;
}

export interface ReviewApprovalInput {
  approvalRequestId: string;
  reviewingAdminId: string;
  reviewingAdminName: string;
  decision: "approved" | "rejected";
  reviewNote?: string;
}

type ExecutionHandler = (payload: Record<string, unknown>, adminId: string, adminName: string) => Promise<void>;

const permissionFor: Record<string, Permission> = {
  "user.suspend": "users.suspend",
  "user.ban": "users.ban",
  "user.reinstate": "users.reinstate",
  "user.delete": "users.delete",
};

function canManageTarget(adminRole: string | undefined, adminPermissions: string[] | undefined, target: { _id: { toString(): string }; role?: string; adminRole?: string }, permission: Permission): string | null {
  if (!hasPermission(adminRole, adminPermissions, permission)) return "You do not have permission for this enforcement action.";
  if (target._id.toString() === "self") return "You cannot moderate your own account.";
  if (target.role === "admin" && adminRole !== "super_admin") return "Only a super administrator may moderate an administrator.";
  return null;
}

async function executeUserSuspend(payload: Record<string, unknown>, adminId: string, adminName: string): Promise<void> {
  const targetId = payload.targetId as string;
  const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
  const suspendedUntil = payload.suspendedUntil ? new Date(payload.suspendedUntil as string) : undefined;
  const safetyCaseId = payload.safetyCaseId as string | undefined;

  if (!targetId || !reason) throw new Error("user.suspend requires targetId and reason");

  const target = await User.findById(targetId);
  if (!target) throw new Error("Target user not found");
  if (target.isDeleted || target.moderationStatus === "deleted") throw new Error("A deleted account cannot be changed.");
  if (target.moderationStatus === "banned") throw new Error("This account is already banned.");

  const now = new Date();
  target.isActive = false;
  target.moderationStatus = "suspended";
  target.suspendedAt = now;
  target.suspendedUntil = suspendedUntil;
  target.bannedAt = undefined;
  target.moderationReason = reason;
  target.moderatedBy = new mongoose.Types.ObjectId(adminId);
  target.sessionInvalidBefore = now;
  await target.save({ validateBeforeSave: false });

  const event = await AccountEnforcement.create({
    user: target._id,
    action: "suspended",
    reason,
    actor: new mongoose.Types.ObjectId(adminId),
    safetyCase: safetyCaseId ? new mongoose.Types.ObjectId(safetyCaseId) : undefined,
    suspendedUntil,
    previousStatus: target.moderationStatus || "active",
    resultingStatus: "suspended",
  });

  if (safetyCaseId) {
    await SafetyCase.findByIdAndUpdate(safetyCaseId, {
      status: "resolved",
      actionTaken: "account_suspended",
      resolutionSummary: reason,
      resolvedAt: now,
      assignedOfficer: new mongoose.Types.ObjectId(adminId),
    });
  }

  await logAudit({
    action: "account_suspended",
    actor: adminName,
    actorId: adminId,
    entity: "User",
    targetId: target._id.toString(),
    targetName: target.name,
    metadata: { reason, safetyCaseId, enforcementId: event._id.toString(), previousStatus: target.moderationStatus || "active", resultingStatus: "suspended", suspendedUntil },
  });
}

async function executeUserBan(payload: Record<string, unknown>, adminId: string, adminName: string): Promise<void> {
  const targetId = payload.targetId as string;
  const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
  const safetyCaseId = payload.safetyCaseId as string | undefined;

  if (!targetId || !reason) throw new Error("user.ban requires targetId and reason");
  if (!safetyCaseId) throw new Error("A safety case is required for a ban.");

  const target = await User.findById(targetId);
  if (!target) throw new Error("Target user not found");
  if (target.isDeleted || target.moderationStatus === "deleted") throw new Error("A deleted account cannot be changed.");
  if (target.moderationStatus === "banned") throw new Error("This account is already banned.");

  const now = new Date();
  target.isActive = false;
  target.moderationStatus = "banned";
  target.bannedAt = now;
  target.suspendedAt = undefined;
  target.suspendedUntil = undefined;
  target.moderationReason = reason;
  target.moderatedBy = new mongoose.Types.ObjectId(adminId);
  target.sessionInvalidBefore = now;
  await target.save({ validateBeforeSave: false });

  const event = await AccountEnforcement.create({
    user: target._id,
    action: "banned",
    reason,
    actor: new mongoose.Types.ObjectId(adminId),
    safetyCase: new mongoose.Types.ObjectId(safetyCaseId),
    previousStatus: target.moderationStatus || "active",
    resultingStatus: "banned",
  });

  await SafetyCase.findByIdAndUpdate(safetyCaseId, {
    status: "resolved",
    actionTaken: "account_banned",
    resolutionSummary: reason,
    resolvedAt: now,
    assignedOfficer: new mongoose.Types.ObjectId(adminId),
  });

  await logAudit({
    action: "account_banned",
    actor: adminName,
    actorId: adminId,
    entity: "User",
    targetId: target._id.toString(),
    targetName: target.name,
    metadata: { reason, safetyCaseId, enforcementId: event._id.toString(), previousStatus: target.moderationStatus || "active", resultingStatus: "banned" },
  });
}

async function executeUserReinstate(payload: Record<string, unknown>, adminId: string, adminName: string): Promise<void> {
  const targetId = payload.targetId as string;
  const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";

  if (!targetId || !reason) throw new Error("user.reinstate requires targetId and reason");

  const target = await User.findById(targetId);
  if (!target) throw new Error("Target user not found");
  if (target.moderationStatus !== "suspended") throw new Error("Only suspended accounts can be reinstated.");

  const now = new Date();
  target.isActive = true;
  target.moderationStatus = "active";
  target.suspendedAt = undefined;
  target.suspendedUntil = undefined;
  target.moderationReason = reason;
  target.moderatedBy = new mongoose.Types.ObjectId(adminId);
  target.sessionInvalidBefore = now;
  await target.save({ validateBeforeSave: false });

  const event = await AccountEnforcement.create({
    user: target._id,
    action: "reinstated",
    reason,
    actor: new mongoose.Types.ObjectId(adminId),
    previousStatus: "suspended",
    resultingStatus: "active",
  });

  await logAudit({
    action: "account_reinstated",
    actor: adminName,
    actorId: adminId,
    entity: "User",
    targetId: target._id.toString(),
    targetName: target.name,
    metadata: { reason, enforcementId: event._id.toString(), previousStatus: "suspended", resultingStatus: "active" },
  });
}

const EXECUTION_HANDLERS: Record<string, ExecutionHandler> = {
  "user.suspend": executeUserSuspend,
  "user.ban": executeUserBan,
  "user.reinstate": executeUserReinstate,
};

/** True when approving this action type runs it automatically. */
export function isExecutableApprovalAction(action: string): boolean {
  return Object.prototype.hasOwnProperty.call(EXECUTION_HANDLERS, action);
}

async function recordExecutionOutcome(
  reviewed: IAdminApprovalRequest,
  executionStatus: "executed" | "failed" | "unsupported",
  executionError?: string
): Promise<void> {
  reviewed.executionStatus = executionStatus;
  reviewed.executionError = executionError;
  try {
    await AdminApprovalRequest.updateOne(
      { _id: reviewed._id },
      { $set: { executionStatus, ...(executionError ? { executionError } : {}) } }
    );
  } catch (err) {
    logger.error({ err }, "[AdminApproval] could not persist execution outcome");
  }
}

/**
 * Submit a new approval request. An admin may not approve their own request.
 * Returns the created request.
 */
export async function submitApprovalRequest(
  input: SubmitApprovalInput
): Promise<IAdminApprovalRequest> {
  const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS);

  const request = await AdminApprovalRequest.create({
    requestedByAdminId: input.requestedByAdminId,
    requestedByAdminName: input.requestedByAdminName,
    action: input.action,
    targetEntity: input.targetEntity,
    targetId: input.targetId,
    targetName: input.targetName,
    payload: input.payload ?? {},
    rationale: input.rationale,
    status: "pending",
    expiresAt,
  });

  await AuditLog.create({
    action: "admin_approval_submitted",
    actor: input.requestedByAdminName,
    actorId: input.requestedByAdminId,
    entity: "AdminApprovalRequest",
    targetId: String(request._id),
    metadata: { action: input.action, targetEntity: input.targetEntity, targetId: input.targetId },
  }).catch((err) =>
    logger.error({ err }, "[AdminApproval] audit log failed on submit")
  );

  return request;
}

/**
 * Review (approve or reject) a pending request.
 * Throws if: not found, already actioned, expired, or same admin as requester.
 *
 * The status transition from "pending" to the decision is performed with a
 * compare-and-set (findOneAndUpdate with status: "pending") so two admins
 * cannot both review the same request. Whichever update runs first wins; the
 * second finds no matching document and gets "already actioned".
 */
export async function reviewApprovalRequest(
  input: ReviewApprovalInput
): Promise<IAdminApprovalRequest> {
  const request = await AdminApprovalRequest.findById(input.approvalRequestId);

  if (!request) throw new Error("Approval request not found");
  if (request.expiresAt < new Date()) {
    request.status = "expired";
    await request.save({ validateBeforeSave: false });
    throw new Error("Approval request has expired");
  }
  if (request.requestedByAdminId === input.reviewingAdminId) {
    throw new Error("An admin cannot approve their own request");
  }

  const reviewed = await AdminApprovalRequest.findOneAndUpdate(
    { _id: input.approvalRequestId, status: "pending" },
    {
      $set: {
        status: input.decision,
        reviewedByAdminId: input.reviewingAdminId,
        reviewedByAdminName: input.reviewingAdminName,
        reviewNote: input.reviewNote,
        reviewedAt: new Date(),
      },
    },
    { new: true, validateBeforeSave: false }
  );

  if (!reviewed) throw new Error(`Request already ${request.status}`);

  try {
    await AuditLog.create({
      action: `admin_approval_${input.decision}`,
      actor: input.reviewingAdminName,
      actorId: input.reviewingAdminId,
      entity: "AdminApprovalRequest",
      targetId: String(reviewed._id),
      metadata: { originalAction: reviewed.action, decision: input.decision, reviewNote: input.reviewNote },
    });
  } catch (err) {
    // An approval without an immutable audit event is not a valid governance
    // transition. Best-effort compensation keeps the request reviewable while
    // allowing the caller to surface the failure and retry safely.
    logger.error({ err }, "[AdminApproval] audit log failed on review");
    await AdminApprovalRequest.updateOne(
      { _id: reviewed._id, status: input.decision },
      { $set: { status: "pending" }, $unset: { reviewedByAdminId: 1, reviewedByAdminName: 1, reviewNote: 1, reviewedAt: 1 } }
    );
    throw new Error("Approval review could not be audited");
  }

  // Execute the approved action through the execution layer.
  if (input.decision === "approved") {
    const handler = isExecutableApprovalAction(reviewed.action) ? EXECUTION_HANDLERS[reviewed.action] : undefined;
    if (!handler) {
      await recordExecutionOutcome(reviewed, "unsupported");
    } else {
      try {
        await handler(reviewed.payload || {}, input.reviewingAdminId, input.reviewingAdminName);
        await AuditLog.create({
          action: `admin_approval_executed_${reviewed.action.replace(/\./g, "_")}`,
          actor: input.reviewingAdminName,
          actorId: input.reviewingAdminId,
          entity: "AdminApprovalRequest",
          targetId: String(reviewed._id),
          metadata: { action: reviewed.action, targetEntity: reviewed.targetEntity, targetId: reviewed.targetId },
        }).catch((err) => logger.error({ err }, "[AdminApproval] execution audit log failed"));
        await recordExecutionOutcome(reviewed, "executed");
      } catch (execErr) {
        await AuditLog.create({
          action: `admin_approval_execution_failed_${reviewed.action.replace(/\./g, "_")}`,
          actor: input.reviewingAdminName,
          actorId: input.reviewingAdminId,
          entity: "AdminApprovalRequest",
          targetId: String(reviewed._id),
          metadata: { action: reviewed.action, error: execErr instanceof Error ? execErr.message : String(execErr) },
        }).catch((err) => logger.error({ err }, "[AdminApproval] execution failure audit log failed"));
        logger.error({ err: execErr }, `[AdminApproval] execution failed for request ${reviewed._id}`);
        await recordExecutionOutcome(reviewed, "failed", execErr instanceof Error ? execErr.message : String(execErr));
      }
    }
  }

  return reviewed;
}

/**
 * List pending approval requests. Optionally filter to a specific action or
 * entity. Excludes expired requests.
 */
export async function listPendingApprovals(filters?: {
  action?: string;
  targetEntity?: string;
}): Promise<IAdminApprovalRequest[]> {
  // Expire overdue requests before listing
  await AdminApprovalRequest.updateMany(
    { status: "pending", expiresAt: { $lt: new Date() } },
    { $set: { status: "expired" } }
  );

  return AdminApprovalRequest.find({
    status: "pending",
    ...filters,
  }).sort({ createdAt: -1 });
}
