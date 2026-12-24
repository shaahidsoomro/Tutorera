import { Router } from "express";
import { requestAgeReview, getMyAgeReviewRequest } from "../controllers/ageReview.controller";
import { register, login, logout, getMe, updateProfile, changePassword, googleAuth, selectRole, forgotPassword, resetPassword, requestEmailVerification, verifyEmail, exportData, deleteAccount, updateConsent, getAgeReviewStatus } from "../controllers/auth.controller";
import { protect } from "../middlewares/auth.middleware";
import { resendGuardianConsent, listGuardianConsentRequests, approveGuardianConsent } from "../controllers/guardianConsent.controller";
import { validate, registerSchema, loginSchema, googleAuthSchema, selectRoleSchema, forgotPasswordSchema, resetPasswordSchema, emailVerificationRequestSchema, emailVerificationSchema } from "../validators/auth.validator";
import { loginLimiter, registerLimiter, otpRequestLimiter, otpVerifyLimiter, googleAuthLimiter, providerLookupLimiter } from "../middlewares/rateLimiters";
import { validateContacts } from "../controllers/externalValidation.controller";

const router = Router();

router.post("/register", registerLimiter, validate(registerSchema), register);
router.post("/validate-contacts", providerLookupLimiter, validateContacts);
router.post("/login", loginLimiter, validate(loginSchema), login);
router.post("/google", googleAuthLimiter, validate(googleAuthSchema), googleAuth);
router.patch("/select-role", protect, validate(selectRoleSchema), selectRole);
router.post("/logout", protect, logout);
router.post("/guardian-consent/resend", protect, otpRequestLimiter, resendGuardianConsent);
router.get("/guardian-consent/pending", protect, listGuardianConsentRequests);
router.post("/guardian-consent/verify", protect, otpVerifyLimiter, approveGuardianConsent);
router.get("/me", protect, getMe);
router.get("/me/age-review", protect, getAgeReviewStatus);
router.post("/me/age-review/request", protect, otpRequestLimiter, requestAgeReview);
router.get("/me/age-review/request", protect, getMyAgeReviewRequest);
router.get("/me/export", protect, exportData);
router.post("/me/delete-account", protect, deleteAccount);
router.patch("/me/consent", protect, updateConsent);
router.patch("/update-profile", protect, updateProfile);
router.patch("/change-password", protect, changePassword);
router.post("/verify-email/request", otpRequestLimiter, validate(emailVerificationRequestSchema), requestEmailVerification);
router.post("/verify-email", otpVerifyLimiter, validate(emailVerificationSchema), verifyEmail);
router.post("/forgot-password", otpRequestLimiter, validate(forgotPasswordSchema), forgotPassword);
router.post("/reset-password", otpVerifyLimiter, validate(resetPasswordSchema), resetPassword);

export default router;
