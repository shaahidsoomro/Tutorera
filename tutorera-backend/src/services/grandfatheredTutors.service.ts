import TutorProfile from "../models/TutorProfile.model";
import { evaluateMarketplaceAccess } from "./eligibility.service";
import { getReverificationGaps, type EvidenceGapReason } from "./tutorEvidence.service";

/**
 * Shared detection of "grandfathered" tutors (audit T1/T2/T4).
 *
 * Extracted from scripts/auditGrandfatheredTutors.ts so that the read-only
 * audit script and the re-verification campaign cannot disagree about who is
 * grandfathered. Read-only: nothing in this module writes.
 */

/** Profiles whose public visibility could rest on the legacy activation flag. */
export const GRANDFATHER_CANDIDATE_FILTER = {
  verificationStatus: "approved",
  marketplaceEligible: true,
} as const;

/**
 * Fields the audit script reports on, plus every field evaluateMarketplaceAccess
 * reads. The script originally selected only the reporting fields, so
 * `verificationStatus` and `marketplaceEligible` were undefined on every lean
 * document and the grandfather predicate could never be true: the audit always
 * reported zero profiles. Keep the policy inputs in this list.
 */
export const AUDIT_SCRIPT_SELECT =
  "user countryCode city tutorStatus cnicVerificationStatus degreeVerificationStatus demoVideoStatus subjectEligibility agreementAcceptedAt legacyAgreementStatus marketplaceEligibleAt " +
  "verificationStatus marketplaceEligible isVerified adminApprovalExempt suspendedAt reVerificationRequired agreementAcceptanceRequired";

/**
 * THE grandfather predicate: the tutor is publicly eligible only because the
 * persisted `marketplaceEligible` flag stands in for unapproved core documents.
 */
export function isGrandfathered(profile: Record<string, any>): boolean {
  return evaluateMarketplaceAccess(profile, { grandfathered: true }).grandfatherBypassActive;
}

export interface GrandfatherAudit<T> {
  candidates: T[];
  grandfathered: T[];
  wouldLoseSubjectApproval: T[];
  wouldLoseAgreement: T[];
}

/** Classify already-loaded candidate profiles exactly as the audit script does. */
export function classifyGrandfathered<T extends Record<string, any>>(candidates: T[]): GrandfatherAudit<T> {
  const grandfathered = candidates.filter((profile) => isGrandfathered(profile));
  return {
    candidates,
    grandfathered,
    wouldLoseSubjectApproval: grandfathered.filter((profile) => !evaluateMarketplaceAccess(profile).subjectApproved),
    wouldLoseAgreement: grandfathered.filter((profile) => !evaluateMarketplaceAccess(profile).agreementSatisfied),
  };
}

/** The audit script's query + classification. */
export async function findGrandfatheredProfiles(select: string = AUDIT_SCRIPT_SELECT) {
  const candidates = await TutorProfile.find({ ...GRANDFATHER_CANDIDATE_FILTER }).select(select).lean();
  return classifyGrandfathered(candidates as Array<Record<string, any>>);
}

// ---------------------------------------------------------------------------
// Re-verification cohort
// ---------------------------------------------------------------------------

export type ReverificationReason = EvidenceGapReason | "legacy_unverified_documents";

export interface ReverificationCandidate {
  profile: Record<string, any>;
  reasons: ReverificationReason[];
  /** Same predicate the audit script uses. */
  grandfathered: boolean;
  /** Approved + exempt/active flag with a missing document. */
  evidenceGap: boolean;
  homeTuition: boolean;
  risk: number;
}

const CAMPAIGN_SELECT =
  "user fullName countryCode city teachingMode tutorStatus verificationStatus isVerified marketplaceEligible homeTuitionEligible adminApprovalExempt " +
  "cnicVerificationStatus degreeVerificationStatus demoVideoStatus policeVerificationStatus " +
  "cnicFront policeCertificate videoIntro education.degreeDoc subjectEligibility agreementAcceptedAt legacyAgreementStatus agreementAcceptanceRequired " +
  "suspendedAt reVerificationRequired reverification createdAt";

export function isHomeTuitionTutor(profile: Record<string, any>): boolean {
  return profile.teachingMode === "in-person" || profile.teachingMode === "both" || Boolean(profile.homeTuitionEligible);
}

/**
 * Risk ordering: 3 = home tuition and no police certificate on file,
 * 2 = home tuition with another gap, 1 = no police certificate (online only),
 * 0 = everything else.
 */
export function reverificationRisk(homeTuition: boolean, reasons: readonly string[]): number {
  const missingPolice = reasons.includes("missing_police_certificate");
  if (homeTuition && missingPolice) return 3;
  if (homeTuition) return 2;
  if (missingPolice) return 1;
  return 0;
}

/**
 * Evaluate one profile for the campaign. A tutor is in the cohort when they are
 * approved and publicly active (or admin-exempt) AND either
 *   - the audit script's grandfather predicate holds (core documents were never
 *     approved; visibility rests on the legacy flag), or
 *   - required identity / degree / police evidence is missing from the record
 *     (the bulk-verify population: approved components, no documents).
 */
export function evaluateReverificationCandidate(profile: Record<string, any>): ReverificationCandidate | null {
  if (profile.verificationStatus !== "approved") return null;
  if (!profile.marketplaceEligible && !profile.adminApprovalExempt) return null;

  const grandfathered = Boolean(profile.marketplaceEligible) && isGrandfathered(profile);
  const gaps = getReverificationGaps(profile);
  const reasons: ReverificationReason[] = [...gaps];
  if (grandfathered && gaps.length === 0) reasons.push("legacy_unverified_documents");
  if (reasons.length === 0) return null;

  const homeTuition = isHomeTuitionTutor(profile);
  return {
    profile,
    reasons,
    grandfathered,
    evidenceGap: gaps.length > 0,
    homeTuition,
    risk: reverificationRisk(homeTuition, reasons),
  };
}

/** Riskiest first; stable by creation date then id so ordering is deterministic. */
export function sortByRisk<T extends { risk: number; profile: Record<string, any> }>(candidates: T[]): T[] {
  return [...candidates].sort((a, b) => {
    if (b.risk !== a.risk) return b.risk - a.risk;
    const at = a.profile.createdAt ? new Date(a.profile.createdAt).getTime() : 0;
    const bt = b.profile.createdAt ? new Date(b.profile.createdAt).getTime() : 0;
    if (at !== bt) return at - bt;
    return String(a.profile._id).localeCompare(String(b.profile._id));
  });
}

export async function detectReverificationCandidates(options: { tutorIds?: string[]; countryCode?: string } = {}): Promise<ReverificationCandidate[]> {
  const filter: Record<string, any> = {
    verificationStatus: "approved",
    $or: [{ marketplaceEligible: true }, { adminApprovalExempt: true }],
  };
  if (options.tutorIds?.length) filter._id = { $in: options.tutorIds };
  if (options.countryCode) filter.countryCode = options.countryCode;
  const profiles = await TutorProfile.find(filter).select(CAMPAIGN_SELECT).lean();
  const out: ReverificationCandidate[] = [];
  for (const profile of profiles as Array<Record<string, any>>) {
    const candidate = evaluateReverificationCandidate(profile);
    if (candidate) out.push(candidate);
  }
  return sortByRisk(out);
}
