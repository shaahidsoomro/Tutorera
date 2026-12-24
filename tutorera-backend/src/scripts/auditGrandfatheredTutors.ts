import "dotenv/config";
import mongoose from "mongoose";
import { findGrandfatheredProfiles } from "../services/grandfatheredTutors.service";

/**
 * Enumerates the tutor profiles whose marketplace visibility currently rests on
 * the legacy `marketplaceEligible` flag rather than on re-approved CNIC, degree
 * and demo-video documents.
 *
 * This is the evidence the audit asked for before the grandfather policy can be
 * retired: it answers "who would lose access if the bypass were removed" with a
 * list rather than an assumption. Read-only — this script never writes.
 *
 *   npm run audit:grandfathered-tutors
 */

async function run() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGO_URI is required.");
  await mongoose.connect(uri);

  // Detection lives in services/grandfatheredTutors.service.ts so the tutor
  // re-verification campaign uses exactly the same logic as this audit.
  const { candidates, grandfathered, wouldLoseSubjectApproval, wouldLoseAgreement } = await findGrandfatheredProfiles();

  console.log(JSON.stringify({
    activeProfilesInspected: candidates.length,
    relyingOnGrandfatherBypass: grandfathered.length,
    alsoMissingApprovedSubject: wouldLoseSubjectApproval.length,
    alsoMissingAgreement: wouldLoseAgreement.length,
    profiles: grandfathered.map((profile: any) => ({
      tutorProfileId: String(profile._id),
      userId: String(profile.user),
      countryCode: profile.countryCode || null,
      city: profile.city || null,
      tutorStatus: profile.tutorStatus,
      documents: {
        cnic: profile.cnicVerificationStatus,
        degree: profile.degreeVerificationStatus,
        demoVideo: profile.demoVideoStatus,
      },
      approvedSubjects: (profile.subjectEligibility || [])
        .filter((entry: any) => entry.status === "approved")
        .map((entry: any) => ({ subject: entry.subject, levels: entry.levels })),
      marketplaceEligibleSince: profile.marketplaceEligibleAt || null,
    })),
  }, null, 2));

  await mongoose.disconnect();
}

run().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect();
  process.exitCode = 1;
});