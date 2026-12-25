import { Router } from "express";
import {
  createOrUpdateProfile,
  getMyProfile,
  saveOnboardingStep,
  getOnboardingStatus,
  saveSessionPackages,
  getProfileScore,
} from "../controllers/tutor.controller";
import {
  getPublicTutorById,
  getPublicTutors,
  getPublicTutorSeoFacets,
} from "../controllers/publicTutor.controller";
import { getMySchoolOfferings, updateMySchoolOfferings } from "../controllers/schoolOffering.controller";
import { listActiveDisciplineSubjectMaps } from "../controllers/disciplineSubjectMap.controller";
import {
  saveAvailability,
  getTutorAvailability,
  getMyAvailability,
} from "../controllers/availability.controller";
import { protect, authorize } from "../middlewares/auth.middleware";
import { getMyReverification } from "../controllers/tutorReverification.controller";
import { validate, tutorProfileSchema } from "../validators/tutor.validator";
import { validate as validateAvailability, saveAvailabilitySchema } from "../validators/availability.validator";
import { uploadVerification, enforceFieldSizeLimits } from "../middlewares/upload.middleware";
import { listMyRecoveries } from "../services/tutorRecovery.service";

const router = Router();

// Specific static paths MUST come before /:id to avoid being swallowed by the wildcard
// Availability (tutor)
router.post("/availability", protect, authorize("tutor"), validateAvailability(saveAvailabilitySchema), saveAvailability);
router.get("/availability/me", protect, authorize("tutor"), getMyAvailability);
router.get("/me/reverification", protect, authorize("tutor"), getMyReverification);

// Onboarding
router.get("/eligible-subjects", protect, authorize("tutor"), listActiveDisciplineSubjectMaps);
router.get("/onboarding/status", protect, authorize("tutor"), getOnboardingStatus);
router.post("/onboarding/step", protect, authorize("tutor"), uploadVerification.fields([
  { name: "avatar", maxCount: 1 },
  { name: "degreeDoc", maxCount: 1 },
  { name: "cnicFront", maxCount: 1 },
  { name: "cnicBack", maxCount: 1 },
  { name: "policeCertificate", maxCount: 1 },
]), enforceFieldSizeLimits, saveOnboardingStep);

// Profile
router.post("/profile", protect, authorize("tutor"), validate(tutorProfileSchema), createOrUpdateProfile);
router.get("/profile/me", protect, authorize("tutor"), getMyProfile);
// Read-only "amounts owed" for the signed-in tutor (refunds recovered from payouts). No student identities.
router.get("/me/recoveries", protect, authorize("tutor"), async (req, res) => {
  const tutorId = (req as unknown as { user?: { _id?: { toString(): string } } }).user?._id?.toString();
  if (!tutorId) { res.status(401).json({ success: false, message: "Not authenticated" }); return; }
  res.json({ success: true, ...(await listMyRecoveries(tutorId)) });
});
router.get("/profile/score", protect, authorize("tutor"), getProfileScore);
router.patch("/profile/packages", protect, authorize("tutor"), saveSessionPackages);
router.get("/school-offerings/me", protect, authorize("tutor"), getMySchoolOfferings);
router.put("/school-offerings/me", protect, authorize("tutor"), updateMySchoolOfferings);

// Public — all tutor exposure is gated by the canonical marketplace eligibility rule.
// These wildcard/parameterized routes MUST be last
router.get("/seo-facets", getPublicTutorSeoFacets);
router.get("/", getPublicTutors);
router.get("/:tutorUserId/availability", getTutorAvailability);
router.get("/:id", getPublicTutorById);

export default router;