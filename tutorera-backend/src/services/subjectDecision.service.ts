import mongoose from "mongoose";
import TutorProfile, { ITutorProfile } from "../models/TutorProfile.model";
import AuditLog from "../models/AuditLog.model";
import TutorApplicationStatusHistory from "../models/TutorApplicationStatusHistory.model";
import { AUTO_APPROVAL_REASON, approveSubjectEligibility, refreshPendingEligibilityHints, rejectSubjectEligibility, revokeSubjectEligibility } from "./subjectEligibility.service";
import { EDUCATION_LEVELS, normalizeEducationLevel } from "../config/educationLevels";

export class SubjectDecisionError extends Error {
  constructor(message: string, public readonly statusCode: number) { super(message); }
}

export function subjectDecisionToken(profile: ITutorProfile, subject: string): string {
  const entry = profile.subjectEligibility?.find(item => item.subject.trim().toLowerCase() === subject.trim().toLowerCase());
  // Mongoose and BSON may materialize properties in different orders.
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
    return value;
  };
  return JSON.stringify(stable(JSON.parse(JSON.stringify([entry, profile.education, profile.degreeVerificationStatus]))));
}

export async function commitSubjectDecision(input: {
  profileId: string; subject: string; action: "approve" | "reject" | "revoke";
  levels: string[]; reason: string; expectedToken: string; actor: { id: string; name: string };
}) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const profile = await TutorProfile.findById(input.profileId).session(session);
      if (!profile) throw new SubjectDecisionError("Application not found.", 404);
      const entry = profile.subjectEligibility?.find(item => item.subject.trim().toLowerCase() === input.subject.trim().toLowerCase());
      if (!entry) throw new SubjectDecisionError("Subject request not found.", 404);
      if (subjectDecisionToken(profile, input.subject) !== input.expectedToken)
        throw new SubjectDecisionError("Application changed. Reload before reviewing.", 409);
      const previousStatus = entry.status;
      const options = { session, skipAudit: true };
      // Automatic approvals are recorded as the system acting, not as the admin whose degree
      // approval triggered them; that admin stays visible as triggeredBy.
      const automated = input.action === "approve" && input.reason.trim() === AUTO_APPROVAL_REASON;
      const recordedActor = automated ? { id: undefined as string | undefined, name: AUTO_APPROVAL_ACTOR } : input.actor;
      const triggeredBy = automated ? { id: input.actor.id, name: input.actor.name } : undefined;
      const result = input.action === "approve"
        ? await approveSubjectEligibility(profile, input.subject, input.levels, recordedActor, input.reason, options)
        : input.action === "reject"
          ? await rejectSubjectEligibility(profile, input.subject, input.reason, input.actor, options)
          : await revokeSubjectEligibility(profile, input.subject, input.reason, input.actor, options);
      if (!result.success) throw new SubjectDecisionError(result.message, 422);
      await profile.save({ session, validateModifiedOnly: true });
      const flaggedBookings = "flaggedBookings" in result ? result.flaggedBookings : undefined;
      await AuditLog.create([{ action: `subject_eligibility_${entry.status}`, actor: recordedActor.name,
        actorId: recordedActor.id, entity: "TutorProfile", targetId: profile._id.toString(), targetName: profile.fullName,
        metadata: { subject: entry.subject, previousStatus, status: entry.status, levels: entry.levels,
          reason: input.reason.trim(), ...(automated ? { automated: true, actorType: "system", triggeredBy } : {}), flaggedBookings, qualificationIndex: entry.qualificationIndex,
          ruleId: entry.eligibilityRuleRef?.toString() } }], { session });
      await TutorApplicationStatusHistory.create([{ tutor: profile.user, tutorProfile: profile._id,
        actor: recordedActor.name, actorId: recordedActor.id, actorRole: automated ? "system" : "admin", isPublic: false,
        event: input.action === "approve" ? "SUBJECT_ELIGIBILITY_APPROVED" : input.action === "reject" ? "SUBJECT_ELIGIBILITY_REJECTED" : "SUBJECT_ELIGIBILITY_REVOKED",
        statusBefore: previousStatus, statusAfter: entry.status,
        message: `${entry.subject} subject eligibility ${entry.status}${input.reason.trim() ? `: ${input.reason.trim()}` : ""}${triggeredBy ? ` (triggered by ${triggeredBy.name})` : ""}` }], { session });
      return { profile, flaggedBookings };
    });
  } finally { await session.endSession(); }
}

export { AUTO_APPROVAL_REASON };
export const AUTO_APPROVAL_ACTOR = "system:auto-subject-approval";

/**
 * Approving a qualification approves the tutor's pending subjects that the
 * qualification makes eligible, at the levels the tutor declared. Each subject still goes through
 * commitSubjectDecision, so the rule checks (minimum degree level, active
 * rule, evidence for conditional subjects) are unchanged: anything that does
 * not pass stays pending for manual admin review.
 */
export async function autoApproveEligibleSubjects(profileId: string, actor: { id: string; name: string }): Promise<{ approved: string[]; skipped: string[] }> {
  const approved: string[] = [];
  const skipped: string[] = [];
  const profile = await TutorProfile.findById(profileId);
  if (!profile || profile.degreeVerificationStatus !== "approved") return { approved, skipped };
  if (await refreshPendingEligibilityHints(profile)) await profile.save({ validateModifiedOnly: true });
  const levels = Array.from(new Set((profile.levels || [])
    .map((level) => normalizeEducationLevel(level))
    .filter((level) => (EDUCATION_LEVELS as readonly string[]).includes(level))));
  if (levels.length === 0) return { approved, skipped };

  for (const entry of profile.subjectEligibility || []) {
    // Conditional subjects require explicit manual review with an
    // evidence-based rationale — never auto-approve with a canned reason.
    if (entry.status !== "pending" || entry.eligibilityType === "conditional") continue;
    try {
      await commitSubjectDecision({ profileId, subject: entry.subject, action: "approve", levels,
        reason: AUTO_APPROVAL_REASON, expectedToken: subjectDecisionToken(profile, entry.subject), actor });
      approved.push(entry.subject);
    } catch (error) {
      if (!(error instanceof SubjectDecisionError)) throw error;
      skipped.push(entry.subject);
    }
  }
  return { approved, skipped };
}
