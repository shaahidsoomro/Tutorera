/**
 * Single definition of "does the evidence for this verification component
 * actually exist?" (audit T1).
 *
 * A component status of `approved` says an admin clicked approve; it says
 * nothing about whether a document was ever uploaded. Bulk verification used
 * to approve components on status alone, which is how tutors ended up approved
 * (including the police check) with no document on file. Every approval path
 * and the re-verification campaign share these checks so they cannot drift.
 */

export type EvidenceComponent = "cnic" | "degree" | "demoVideo" | "police";

export type EvidenceGapReason =
  | "missing_identity_document"
  | "missing_degree"
  | "missing_demo_video"
  | "missing_police_certificate";

type ProfileLike = Record<string, any>;

const COMPONENT_GAP: Record<EvidenceComponent, EvidenceGapReason> = {
  cnic: "missing_identity_document",
  degree: "missing_degree",
  demoVideo: "missing_demo_video",
  police: "missing_police_certificate",
};

export const OVERRIDE_REASON_MIN_LENGTH = 10;

const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;

/** Does a stored document / media reference exist for this component? */
export function hasComponentEvidence(profile: ProfileLike, component: EvidenceComponent): boolean {
  switch (component) {
    case "cnic":
      return nonEmpty(profile.cnicFront);
    case "degree":
      return Array.isArray(profile.education) && profile.education.some((entry: ProfileLike) => nonEmpty(entry?.degreeDoc));
    case "demoVideo":
      return nonEmpty(profile.videoIntro);
    case "police":
      return nonEmpty(profile.policeCertificate);
  }
}

export function gapReasonFor(component: EvidenceComponent): EvidenceGapReason {
  return COMPONENT_GAP[component];
}

/** Is a police / background certificate expected for this tutor? */
export function isPoliceEvidenceExpected(profile: ProfileLike): boolean {
  const inPerson = profile.teachingMode === "in-person" || profile.teachingMode === "both";
  // A tutor whose police status is anything but "not_required" has either been
  // asked for, or has been approved on, a certificate; the certificate must
  // exist in both cases.
  return inPerson || (profile.policeVerificationStatus !== undefined && profile.policeVerificationStatus !== "not_required");
}

/**
 * Identity, qualification and (when expected) safety evidence. The demo video
 * is public-facing content rather than identity/safety evidence, so it is not
 * part of the approval evidence gate.
 */
export function requiredEvidenceComponents(profile: ProfileLike): EvidenceComponent[] {
  const components: EvidenceComponent[] = ["cnic", "degree"];
  if (isPoliceEvidenceExpected(profile)) components.push("police");
  return components;
}

/** Evidence gaps for the required components, as machine-readable reasons. */
export function getEvidenceGaps(profile: ProfileLike, components: EvidenceComponent[] = requiredEvidenceComponents(profile)): EvidenceGapReason[] {
  return components.filter((component) => !hasComponentEvidence(profile, component)).map(gapReasonFor);
}

/** Gaps that make a tutor part of the re-verification campaign. */
export function getReverificationGaps(profile: ProfileLike): EvidenceGapReason[] {
  return getEvidenceGaps(profile);
}

export function isValidOverrideReason(value: unknown): value is string {
  return typeof value === "string" && value.trim().length >= OVERRIDE_REASON_MIN_LENGTH;
}
