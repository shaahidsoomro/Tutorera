import mongoose from "mongoose";
import type { Server } from "socket.io";
import TutorProfile from "../models/TutorProfile.model";
import User from "../models/User.model";
import logger from "../config/logger";
import sendEmail from "../utils/sendEmail";
import { sendNotification } from "../utils/socket";
import { logAudit } from "../utils/logAudit";
import { reverificationEmail } from "../utils/trackingEmails";
import {
  REVERIFICATION_DEFAULT_CAMPAIGN_LIMIT,
  REVERIFICATION_DUE_DAYS,
  REVERIFICATION_MAX_CAMPAIGN_LIMIT,
  REVERIFICATION_REMINDER_BATCH,
  REVERIFICATION_REMINDER_OFFSETS_DAYS,
} from "../config/reverification";
import { detectReverificationCandidates } from "./grandfatheredTutors.service";
import { getReverificationGaps, hasComponentEvidence, isPoliceEvidenceExpected } from "./tutorEvidence.service";

/**
 * Tutor re-verification workflow (audit T1).
 *
 * Child-safety invariant: NOTHING in this module changes a tutor's marketplace
 * visibility or booking ability. It records state, notifies, and counts. The
 * only visibility-affecting behaviour is the opt-in REVERIFICATION_ENFORCE flag,
 * which is applied at the matching/search query, not here.
 *
 * All profile writes use atomic `updateOne` / compare-and-set filters (never
 * `profile.save()`), so the TutorProfile pre-save eligibility hook cannot run
 * as a side effect and two concurrent runs cannot double-apply a transition.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Statuses that mean "already part of a campaign" and are never re-marked. */
const IN_CAMPAIGN = ["required", "submitted", "overdue", "verified"] as const;
const NOT_IN_CAMPAIGN_FILTER: Record<string, any> = { "reverification.status": { $in: [null, "none"] } };

export const REASON_LABELS: Record<string, string> = {
  missing_identity_document: "Identity document (CNIC / national ID)",
  missing_degree: "Educational certificate",
  missing_demo_video: "Demo video",
  missing_police_certificate: "Police / background safety certificate",
  legacy_unverified_documents: "Review of the documents already on your profile",
};

export function labelsForReasons(reasons: readonly string[]): string[] {
  return reasons.map((reason) => REASON_LABELS[reason] || "Additional verification");
}

const STATUS_LINK = "/tutor/application-status";

async function notifyTutor(
  io: Server | undefined,
  userId: string,
  reasons: readonly string[],
  dueAt: Date | undefined,
  kind: "required" | "reminder" | "overdue"
): Promise<void> {
  const title = kind === "overdue"
    ? "Profile re-verification is overdue"
    : kind === "reminder"
      ? "Reminder: complete your profile re-verification"
      : "Action required: re-verify your tutor profile";
  const message = kind === "overdue"
    ? "Your profile re-verification deadline has passed. Please complete it as soon as possible."
    : "Please confirm the documents on your tutor profile" +
      (dueAt ? ` by ${dueAt.toISOString().slice(0, 10)}.` : ".");
  try {
    await sendNotification(io, userId, { title, message, type: "verification", link: STATUS_LINK });
  } catch (err) {
    logger.error({ err, userId }, "[reverification] in-app notification failed");
  }
  try {
    const user = await User.findById(userId).select("name email applicationId");
    if (user?.email) {
      const { subject, html } = reverificationEmail(user.name, {
        applicationId: user.applicationId || "TUT-PENDING",
        statusUrl: `${process.env.CLIENT_URL || "https://tutorera.ac.pk"}${STATUS_LINK}`,
        missingItems: labelsForReasons(reasons),
        dueAt,
        reminder: kind !== "required",
      });
      await sendEmail({ to: user.email, subject, html });
    }
  } catch (err) {
    logger.error({ err, userId }, "[reverification] email failed");
  }
}

// ---------------------------------------------------------------------------
// Campaign
// ---------------------------------------------------------------------------

export interface CampaignInput {
  dryRun?: boolean;
  limit?: number;
  tutorIds?: string[];
  onlyHomeTuition?: boolean;
  dueInDays?: number;
  /** Restrict to one country (forced to the admin's scope for country_admin). */
  countryCode?: string;
}

export interface CampaignActor {
  id?: string;
  name: string;
}

function tally<T>(items: T[], keys: (item: T) => string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) for (const key of keys(item)) out[key] = (out[key] || 0) + 1;
  return out;
}

const RISK_LABEL = ["standard", "no_police_certificate_online", "home_tuition_other_gap", "home_tuition_no_police_certificate"];

/** How many reminder offsets have already passed when the clock starts. */
function offsetsAlreadyPassed(dueInDays: number): number {
  return REVERIFICATION_REMINDER_OFFSETS_DAYS.filter((offset) => dueInDays <= offset).length;
}

export async function runReverificationCampaign(input: CampaignInput, actor: CampaignActor, io?: Server) {
  // dryRun is true unless the caller passes exactly `false`.
  const dryRun = input.dryRun !== false;
  const dueInDays = input.dueInDays ?? REVERIFICATION_DUE_DAYS;
  const limit = Math.min(input.limit ?? REVERIFICATION_DEFAULT_CAMPAIGN_LIMIT, REVERIFICATION_MAX_CAMPAIGN_LIMIT);

  let detected = await detectReverificationCandidates({ tutorIds: input.tutorIds, countryCode: input.countryCode });
  if (input.onlyHomeTuition) detected = detected.filter((candidate) => candidate.homeTuition);

  const alreadyInCampaign = detected.filter((candidate) =>
    (IN_CAMPAIGN as readonly string[]).includes(candidate.profile.reverification?.status));
  const eligible = detected.filter((candidate) => !alreadyInCampaign.includes(candidate));
  const selected = eligible.slice(0, limit); // eligible is already risk-sorted

  const report = {
    dryRun,
    dueInDays,
    countryCode: input.countryCode ?? null,
    detected: detected.length,
    alreadyInCampaign: alreadyInCampaign.length,
    eligible: eligible.length,
    selected: selected.length,
    homeTuitionSelected: selected.filter((candidate) => candidate.homeTuition).length,
    reasons: tally(selected, (candidate) => candidate.reasons),
    risk: tally(selected, (candidate) => [RISK_LABEL[candidate.risk]]),
    sampleTutorIds: selected.slice(0, 10).map((candidate) => String(candidate.profile._id)),
  };
  if (dryRun) return report;

  const now = new Date();
  const dueAt = new Date(now.getTime() + dueInDays * DAY_MS);
  const initialReminders = offsetsAlreadyPassed(dueInDays);
  const marked: string[] = [];
  let raced = 0;
  let failed = 0;

  for (const candidate of selected) {
    const profileId = String(candidate.profile._id);
    try {
      const result = await TutorProfile.updateOne(
        { _id: candidate.profile._id, ...NOT_IN_CAMPAIGN_FILTER },
        {
          $set: {
            "reverification.status": "required",
            "reverification.requiredAt": now,
            "reverification.dueAt": dueAt,
            "reverification.reasons": candidate.reasons,
            "reverification.remindersSent": initialReminders,
          },
          $unset: {
            "reverification.submittedAt": 1,
            "reverification.verifiedAt": 1,
            "reverification.lastReminderAt": 1,
          },
        }
      );
      if (result.modifiedCount !== 1) { raced++; continue; }
      marked.push(profileId);
      await logAudit({
        action: "tutor_reverification_required",
        actor: actor.name,
        actorId: actor.id,
        entity: "TutorProfile",
        targetId: profileId,
        metadata: { reasons: candidate.reasons, dueAt, risk: RISK_LABEL[candidate.risk] },
      });
      await notifyTutor(io, String(candidate.profile.user), candidate.reasons, dueAt, "required");
    } catch (err) {
      failed++;
      logger.error({ err, profileId }, "[reverification] failed to mark tutor");
    }
  }

  await logAudit({
    action: "tutor_reverification_campaign",
    actor: actor.name,
    actorId: actor.id,
    entity: "TutorReverification",
    metadata: { ...report, marked: marked.length, raced, failed, requestedTutorIds: input.tutorIds?.length || 0 },
  });

  return { ...report, marked: marked.length, raced, failed };
}

// ---------------------------------------------------------------------------
// Admin reads
// ---------------------------------------------------------------------------

export async function getReverificationSummary(now: Date = new Date(), countryCode?: string) {
  const scope: Record<string, any> = countryCode ? { countryCode } : {};
  const [statusRows, reasonRows, overdue, dueSoon] = await Promise.all([
    TutorProfile.aggregate([
      { $match: scope },
      { $group: { _id: { $ifNull: ["$reverification.status", "none"] }, count: { $sum: 1 } } },
    ]),
    TutorProfile.aggregate([
      { $match: { ...scope, "reverification.status": { $in: ["required", "submitted", "overdue"] } } },
      { $unwind: "$reverification.reasons" },
      { $group: { _id: "$reverification.reasons", count: { $sum: 1 } } },
    ]),
    TutorProfile.countDocuments({ ...scope, "reverification.status": "overdue" }),
    TutorProfile.countDocuments({
      ...scope,
      "reverification.status": "required",
      "reverification.dueAt": { $gt: now, $lte: new Date(now.getTime() + 7 * DAY_MS) },
    }),
  ]);
  const byStatus: Record<string, number> = { none: 0, required: 0, submitted: 0, verified: 0, overdue: 0 };
  for (const row of statusRows) byStatus[row._id] = row.count;
  const byReason: Record<string, number> = {};
  for (const row of reasonRows) byReason[row._id] = row.count;
  return { byStatus, byReason, overdue, dueWithin7Days: dueSoon, dueDaysDefault: REVERIFICATION_DUE_DAYS };
}

export async function getReverificationQueue(options: { page?: number; limit?: number; status?: string; countryCode?: string }) {
  const page = Math.max(1, Math.floor(options.page || 1));
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit || 25)));
  const allowed = ["required", "submitted", "overdue", "verified"];
  const statuses = options.status && allowed.includes(options.status) ? [options.status] : ["required", "submitted", "overdue"];
  const match: Record<string, any> = { "reverification.status": { $in: statuses }, ...(options.countryCode ? { countryCode: options.countryCode } : {}) };

  const [items, total] = await Promise.all([
    TutorProfile.aggregate([
      { $match: match },
      {
        $addFields: {
          homeTuition: { $or: [{ $in: ["$teachingMode", ["in-person", "both"]] }, { $eq: ["$homeTuitionEligible", true] }] },
          missingPolice: { $in: ["missing_police_certificate", { $ifNull: ["$reverification.reasons", []] }] },
        },
      },
      {
        $addFields: {
          risk: {
            $switch: {
              branches: [
                { case: { $and: ["$homeTuition", "$missingPolice"] }, then: 3 },
                { case: "$homeTuition", then: 2 },
                { case: "$missingPolice", then: 1 },
              ],
              default: 0,
            },
          },
        },
      },
      { $sort: { risk: -1, "reverification.dueAt": 1, _id: 1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      { $lookup: { from: User.collection.name, localField: "user", foreignField: "_id", as: "userDoc" } },
      {
        $project: {
          _id: 1, user: 1, fullName: 1, countryCode: 1, city: 1, teachingMode: 1, homeTuition: 1, risk: 1,
          reverification: 1, cnicVerificationStatus: 1, degreeVerificationStatus: 1, policeVerificationStatus: 1,
          marketplaceEligible: 1, homeTuitionEligible: 1,
          tutorName: { $arrayElemAt: ["$userDoc.name", 0] },
          tutorEmail: { $arrayElemAt: ["$userDoc.email", 0] },
        },
      },
    ]),
    TutorProfile.countDocuments(match),
  ]);

  return {
    items: items.map((item: any) => ({ ...item, riskLabel: RISK_LABEL[item.risk] })),
    total,
    page,
    pages: Math.ceil(total / limit),
  };
}

// ---------------------------------------------------------------------------
// Tutor view
// ---------------------------------------------------------------------------

/** A tutor the campaign is waiting on (or reviewing) stays live until an admin rejects. */
export function isReverificationInProgress(profile: { reverification?: { status?: string } | null } | null | undefined): boolean {
  const status = profile?.reverification?.status;
  return status === "required" || status === "overdue" || status === "submitted";
}

const REJECTABLE_STATUS_FIELDS = ["cnicVerificationStatus", "degreeVerificationStatus", "demoVideoStatus", "policeVerificationStatus"] as const;

/**
 * Visibility syncs must not pause a tutor who is merely in re-verification
 * ("stay visible until an admin REJECTS"). A real rejection (profile or any
 * document) or a safety block (suspension, ban, re-verification hold) still
 * lets the sync remove visibility.
 */
export function shouldRetainVisibilityDuringReverification(
  profile: Record<string, any> | null | undefined,
  safety: { accountNotSuspended: boolean; accountNotTerminated: boolean },
): boolean {
  if (!profile || !isReverificationInProgress(profile as any)) return false;
  if (!safety.accountNotSuspended || !safety.accountNotTerminated) return false;
  if (profile.suspendedAt || profile.reVerificationRequired) return false;
  if (profile.verificationStatus === "rejected") return false;
  return !REJECTABLE_STATUS_FIELDS.some((field) => profile[field] === "rejected");
}

export function buildTutorView(profile: Record<string, any> | null | undefined, now: Date = new Date()) {
  const state = profile?.reverification;
  const status: string = state?.status || "none";
  if (!profile || status === "none") {
    return { status: "none", dueAt: null, daysRemaining: null, missing: [], documentsSubmitted: false };
  }
  // "Missing" is computed from the live record, so it empties as soon as the
  // tutor uploads; the stored reasons only say why the campaign flagged them.
  const liveGaps = status === "verified" ? [] : getReverificationGaps(profile);
  const reasons: string[] = Array.isArray(state.reasons) ? state.reasons : [];
  const missingCodes = liveGaps.length > 0
    ? liveGaps
    : (status === "required" || status === "overdue") && reasons.includes("legacy_unverified_documents")
      ? ["legacy_unverified_documents"]
      : [];
  const dueAt: Date | null = state.dueAt ? new Date(state.dueAt) : null;
  return {
    status,
    requiredAt: state.requiredAt || null,
    dueAt,
    daysRemaining: dueAt ? Math.ceil((dueAt.getTime() - now.getTime()) / DAY_MS) : null,
    missing: missingCodes.map((code) => ({ code, label: REASON_LABELS[code] || "Additional verification" })),
    documentsSubmitted: status === "submitted" || status === "verified" || liveGaps.length === 0,
    submittedAt: state.submittedAt || null,
    verifiedAt: state.verifiedAt || null,
  };
}

export async function getTutorReverificationView(userId: string) {
  const profile = await TutorProfile.findOne({ user: userId })
    .select("reverification teachingMode policeVerificationStatus cnicFront policeCertificate education.degreeDoc")
    .lean();
  return buildTutorView(profile as Record<string, any> | null);
}

// ---------------------------------------------------------------------------
// State transitions driven by the existing verification flow
// ---------------------------------------------------------------------------

/**
 * Called after documents are uploaded through the existing flow. When the
 * evidence the campaign asked for is now on file, required/overdue -> submitted.
 * The documents themselves are queued by the existing review-queue sync.
 */
export async function markReverificationSubmitted(profileId: string | mongoose.Types.ObjectId): Promise<boolean> {
  const profile = await TutorProfile.findById(profileId)
    .select("reverification teachingMode policeVerificationStatus cnicFront policeCertificate education.degreeDoc")
    .lean();
  const status = (profile as any)?.reverification?.status;
  if (status !== "required" && status !== "overdue") return false;
  if (getReverificationGaps(profile as Record<string, any>).length > 0) return false;
  const result = await TutorProfile.updateOne(
    { _id: profileId, "reverification.status": { $in: ["required", "overdue"] } },
    { $set: { "reverification.status": "submitted", "reverification.submittedAt": new Date() } }
  );
  if (result.modifiedCount === 1) {
    await logAudit({ action: "tutor_reverification_submitted", actor: "Tutor", entity: "TutorProfile", targetId: String(profileId) });
  }
  return result.modifiedCount === 1;
}

/**
 * Called after any admin verification decision. When every component the
 * campaign cares about is approved AND backed by a stored document, the tutor
 * becomes `verified`.
 */
export async function markReverificationVerifiedIfComplete(profileId: string | mongoose.Types.ObjectId): Promise<boolean> {
  const profile: any = await TutorProfile.findById(profileId)
    .select("reverification adminApprovalExempt teachingMode policeVerificationStatus cnicVerificationStatus degreeVerificationStatus cnicFront policeCertificate education.degreeDoc")
    .lean();
  const status = profile?.reverification?.status;
  if (status !== "required" && status !== "submitted" && status !== "overdue") return false;
  if (getReverificationGaps(profile).length > 0) return false;
  if (profile.cnicVerificationStatus !== "approved" || profile.degreeVerificationStatus !== "approved") return false;
  if (isPoliceEvidenceExpected(profile) && profile.policeVerificationStatus !== "approved") return false;
  if (!hasComponentEvidence(profile, "cnic") || !hasComponentEvidence(profile, "degree")) return false;

  const result = await TutorProfile.updateOne(
    { _id: profileId, "reverification.status": { $in: ["required", "submitted", "overdue"] } },
    {
      // Owner decision: once the evidence is verified, the blanket exemption that
      // let the tutor bypass every gate is no longer needed and is cleared.
      $set: { "reverification.status": "verified", "reverification.verifiedAt": new Date(), adminApprovalExempt: false },
      $unset: { adminApprovalExemptAt: 1, adminApprovalExemptBy: 1 },
    }
  );
  if (result.modifiedCount === 1) {
    await logAudit({
      action: "tutor_reverification_verified", actor: "System", entity: "TutorProfile", targetId: String(profileId),
      metadata: { adminApprovalExemptCleared: Boolean(profile.adminApprovalExempt) },
    });
  }
  return result.modifiedCount === 1;
}

/** Hook wrapper: re-verification bookkeeping must never break a verification action. */
export async function safeMarkReverificationVerified(profileId: string | mongoose.Types.ObjectId): Promise<void> {
  try { await markReverificationVerifiedIfComplete(profileId); }
  catch (err) { logger.error({ err, profileId: String(profileId) }, "[reverification] verified-check failed"); }
}

export async function safeMarkReverificationSubmitted(profileId: string | mongoose.Types.ObjectId): Promise<void> {
  try { await markReverificationSubmitted(profileId); }
  catch (err) { logger.error({ err, profileId: String(profileId) }, "[reverification] submitted-check failed"); }
}

// ---------------------------------------------------------------------------
// Scheduled job
// ---------------------------------------------------------------------------

/** Number of reminder offsets whose window has been reached at `now`. */
export function reminderStageFor(dueAt: Date, now: Date): number {
  const msLeft = dueAt.getTime() - now.getTime();
  return REVERIFICATION_REMINDER_OFFSETS_DAYS.filter((offset) => msLeft <= offset * DAY_MS).length;
}

export async function processReverificationReminders(io?: Server, now: Date = new Date()) {
  const result = { markedOverdue: 0, remindersSent: 0, failures: 0 };

  // 1. required + past dueAt -> overdue (status only; compare-and-set per tutor).
  const lapsed = await TutorProfile.find({
    "reverification.status": "required",
    "reverification.dueAt": { $lte: now },
  }).select("user reverification.reasons reverification.dueAt").limit(REVERIFICATION_REMINDER_BATCH).lean();
  for (const profile of lapsed as any[]) {
    try {
      const updated = await TutorProfile.updateOne(
        { _id: profile._id, "reverification.status": "required", "reverification.dueAt": { $lte: now } },
        { $set: { "reverification.status": "overdue" } }
      );
      if (updated.modifiedCount !== 1) continue;
      result.markedOverdue++;
      await logAudit({ action: "tutor_reverification_overdue", actor: "System", entity: "TutorProfile", targetId: String(profile._id) });
      await notifyTutor(io, String(profile.user), profile.reverification?.reasons || [], profile.reverification?.dueAt, "overdue");
    } catch (err) {
      result.failures++;
      logger.error({ err, profileId: String(profile._id) }, "[reverification] overdue marking failed");
    }
  }

  // 2. reminders at fixed offsets before dueAt.
  const due = await TutorProfile.find({
    "reverification.status": "required",
    "reverification.dueAt": { $gt: now, $lte: new Date(now.getTime() + REVERIFICATION_REMINDER_OFFSETS_DAYS[0] * DAY_MS) },
  }).select("user reverification").limit(REVERIFICATION_REMINDER_BATCH).lean();

  for (const profile of due as any[]) {
    const state = profile.reverification || {};
    const stage = reminderStageFor(new Date(state.dueAt), now);
    const sent = state.remindersSent || 0;
    if (stage <= sent) continue;
    try {
      // Compare-and-set on remindersSent: of two concurrent runs only one wins.
      // Jumping straight to `stage` means a missed run sends one reminder, not a burst.
      const claimed = await TutorProfile.updateOne(
        { _id: profile._id, "reverification.status": "required", "reverification.remindersSent": sent },
        { $set: { "reverification.remindersSent": stage, "reverification.lastReminderAt": now } }
      );
      if (claimed.modifiedCount !== 1) continue;
      result.remindersSent++;
      await notifyTutor(io, String(profile.user), state.reasons || [], new Date(state.dueAt), "reminder");
    } catch (err) {
      result.failures++;
      logger.error({ err, profileId: String(profile._id) }, "[reverification] reminder failed");
    }
  }

  logger.info(result, "[tutor-reverification-reminders] completed");
  return result;
}
