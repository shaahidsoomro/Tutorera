// src/services/safetyCaseWorkflow.service.ts
// Shared helpers for the Trust & Safety case workflow: collision-free case IDs,
// SLA view, country scoping and the status transition table.
import mongoose from "mongoose";
import Counter from "../models/Counter.model";
import User from "../models/User.model";
import SafetyCase from "../models/SafetyCase.model";
import { AuthRequest } from "../types";
import { SAFETY_CASE_ACTIVE_STATUSES, computeSafetyCaseSlaDueAt } from "../config/safetyCaseSla";

export const SAFETY_CATEGORIES = [
  "identity_fraud", "document_fraud", "payment_fraud", "harassment", "unsafe_conduct", "home_tuition_incident",
  "student_protection", "tutor_misconduct", "student_misconduct", "off_platform_payment", "spam", "fake_review",
] as const;
export const SAFETY_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export const SAFETY_STATUSES = ["open", "under_investigation", "action_taken", "resolved", "dismissed"] as const;

/**
 * Statuses an officer may move a case to through PATCH /status. "resolved" and "dismissed" are
 * deliberately absent: they need a summary / reason and the safety.resolve permission, so they go
 * through the dedicated resolve and dismiss endpoints.
 */
export const SAFETY_STATUS_TRANSITIONS: Record<string, readonly string[]> = {
  open: ["under_investigation"],
  under_investigation: ["open", "action_taken"],
  action_taken: ["under_investigation"],
};

export const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value);

const isDuplicateKey = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { code?: number }).code === 11000;

/**
 * Atomic, concurrency-safe case number: CASE-<UTC year>-<seq>. The counter upsert itself can race
 * on first use (two concurrent upserts of a missing _id), so a duplicate-key error is retried.
 */
export async function nextSafetyCaseId(now: Date = new Date()): Promise<string> {
  const year = now.getUTCFullYear();
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const counter = await Counter.findOneAndUpdate(
        { _id: `safety-case-${year}` },
        { $inc: { seq: 1 } },
        { upsert: true, new: true },
      );
      if (counter) return `CASE-${year}-${String(counter.seq).padStart(4, "0")}`;
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    }
  }
  throw new Error("Could not allocate a safety case number");
}

/** SLA view shared by list and detail responses. Billing disputes use their stored slaDueAt. */
export function withSlaView<T extends { status?: string; severity?: string; category?: string; caseType?: string; slaDueAt?: Date; createdAt?: Date }>(
  doc: T, now: Date = new Date(),
): T & { slaDueAt?: Date; slaOverdue: boolean; slaRemainingMs: number | null } {
  let due = doc.slaDueAt ? new Date(doc.slaDueAt) : undefined;
  // Legacy rows created before the SLA field existed: derive the target without rewriting them.
  if (!due && doc.caseType !== "billing_dispute" && doc.createdAt) {
    due = computeSafetyCaseSlaDueAt(doc.severity, doc.category, new Date(doc.createdAt));
  }
  const active = (SAFETY_CASE_ACTIVE_STATUSES as readonly string[]).includes(doc.status ?? "");
  const remaining = due && active ? due.getTime() - now.getTime() : null;
  return { ...doc, slaDueAt: due, slaOverdue: remaining !== null && remaining < 0, slaRemainingMs: remaining };
}

/** Case ids whose reported user belongs to the administrator's country scope. */
export async function scopedReportedUserIds(countryCode: string): Promise<mongoose.Types.ObjectId[]> {
  return User.distinct("_id", { countryCode }) as Promise<mongoose.Types.ObjectId[]>;
}

/**
 * Load a case by id, honouring enforceCountryScope. A case outside the administrator's country is
 * reported as missing (404) so its existence is not disclosed. Returns null after sending the response.
 */
export async function loadScopedSafetyCase(req: AuthRequest, res: import("express").Response, populateBooking = false) {
  const id = req.params.id;
  if (!isObjectIdString(id)) {
    res.status(400).json({ success: false, code: "INVALID_CASE_ID", message: "Invalid safety case id." });
    return null;
  }
  const query = SafetyCase.findById(id);
  const safetyCase = await (populateBooking ? query.populate("booking") : query);
  let visible = !!safetyCase;
  if (safetyCase && req.countryScopeCode) {
    const reported = await User.findById(safetyCase.reportedUser).select("countryCode").lean();
    visible = !!reported && String(reported.countryCode || "").toUpperCase() === req.countryScopeCode;
  }
  if (!safetyCase || !visible) {
    res.status(404).json({ success: false, message: "Safety case not found" });
    return null;
  }
  return safetyCase;
}
