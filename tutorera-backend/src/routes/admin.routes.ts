import { Router } from "express";
import { listPaymentHolds, listUnresolvedPaymentEvents, listUnresolvedCheckoutIntents, getPaymentEventEvidence } from "../controllers/adminPaymentHolds.controller";
import { listPendingAgeReviews, closeAgeReview, claimAgeReview, reassignAgeReview, proposeVerifiedDob, approveVerifiedDob } from "../controllers/ageReview.controller";
import {
  getDashboardStats,
  getPendingVerifications,
  getTutorFullData,
  verifyTutor,
  bulkVerifyTutors,
  getAllUsers,
  toggleUserStatus,
  getAllBookings,
  getBookingPaymentSummary,
  updatePaymentStatus,
  reviewPaymentConfirmation,
  verifyExternalPayout,
  getAllContacts,
  updateContactStatus,
  generateReport,
  updateBookingStatus,
  getPayouts,
  getAnalytics,
  getAuditLogs,
  getEmailLogs,
  getBroadcasts,
  sendBroadcast,
  getTutorDocumentUrl,
  downloadTutorPayoutReport,
  getOnboardingStudents,
  getOnboardingParents,
  getOnboardingTutors,
  retryEmailLog,
} from "../controllers/admin.controller";
import {
  getAllClaims,
  updateClaimStatus,
} from "../controllers/guaranteeClaim.controller";
import {
  getAllRefundRequests,
  updateRefundRequestStatus,
  recordExternalRefundTransfer,
  verifyExternalRefundTransfer,
  voidExternalRefundEvidence,
  refundViaGateway,
} from "../controllers/refundRequest.controller";
import { getAllReferrals, getReferralConfigAdmin, updateReferralConfigAdmin, exportReferralsAdmin, flagReferralFraud } from "../controllers/referral.controller";
import { getAllStudentRatings, getStudentRatings, moderateStudentRating } from "../controllers/studentRating.controller";
import { getAllTutorRatings, getTutorRatingsForAdmin, moderateTutorReview } from "../controllers/review.controller";
import { listApprovals, reviewApproval, submitApproval } from "../controllers/adminApproval.controller";
import TutorProfile from "../models/TutorProfile.model";
import { protect, authorize } from "../middlewares/auth.middleware";
import { requirePermission } from "../middlewares/rbac.middleware";
import { enforceCountryScope } from "../middlewares/countryScope.middleware";
import { validate as validateGuarantee, updateClaimStatusSchema } from "../validators/guarantee.validator";
import { validate as validateBooking } from "../validators/booking.validator";
import { updateAdminPaymentSchema, reviewPaymentConfirmationSchema } from "../validators/adminFinance.validator";
import { getMarketplaceAnalytics, getMarketplaceOfferDetail, listMarketplaceOffers, listMarketplaceRequests } from "../controllers/marketplaceAdmin.controller";
import { getRequestModerationHistory, moderateRequest } from "../controllers/requestModeration.controller";
import { enforceAccountAction, getAccountEnforcementHistory } from "../controllers/accountModeration.controller";
import { listDataIntegrityIssues, updateDataIntegrityIssue } from "../controllers/dataIntegrity.controller";
import {
  getControlTowerPulse,
  listAtRiskRequests,
  handleAtRiskAction,
  getSupplyGapsIntelligence,
  getFinanceReconciliation,
  getFinanceExceptions,
  getSystemHealth,
  listSafetyCases,
  createSafetyCase,
  resolveSafetyCase,
  assignSafetyCase,
  listSafetyOfficers,
  addSafetyCaseNote,
  updateSafetyCaseStatus,
  dismissSafetyCase,
  getDisputedBookings,
  getFeeConfig,
  updateFeeConfig,
  getMarketConfigs,
  updateMarketConfig,
  getAdminRolesOverview,
  updateAdminUserRole,
  promoteUser,
  getStudent360,
  seedZoologyEligibilityRules,
  recalculateMatchesDiscipline,
  getTutor360,
  getGlobalAnalytics,
} from "../controllers/adminControlTower.controller";
import { listBillingDisputes, getBillingDisputeAdmin, adminOpenBillingDispute, resolveBillingDisputeAdmin, reopenBillingDisputeAdmin, reviewBillingDisputeAppeal } from "../controllers/billingDispute.controller";
import taxConfigRoutes from "./admin/taxConfig.routes";
import exchangeRateAdminRoutes from "./admin/exchangeRate.routes";
import geographyAdminRoutes from "./admin/geography.routes";
import promoCodeAdminRoutes from "./admin/promoCode.routes";
import emailTemplateAdminRoutes from "./admin/emailTemplate.routes";
import academicFrameworkAdminRoutes from "./admin/academicFramework.routes";
import verificationAdminRoutes from "./admin/verification.routes";
import tutorReverificationAdminRoutes from "./admin/tutorReverification.routes";
import payoutAdminRoutes from "./admin/payout.routes";
import tutorRecoveryAdminRoutes from "./admin/tutorRecovery.routes";
import subjectAdminRoutes from "./admin/subject.routes";
import disciplineSubjectMapAdminRoutes from "./admin/disciplineSubjectMap.routes";
import {
  listAgents,
  planAgentExecution,
  executeAgentQuery,
  getAgentSummary,
  getSupervisorHistory,
  recordSupervisorFeedback,
} from "../controllers/supervisorAgent.controller";
import {
  proposeActionController,
  approveActionController,
  rejectActionController,
  cancelActionController,
  listPendingActionsController,
  getActionController,
  rollbackActionController,
} from "../controllers/actionProposal.controller";
import { agentRequestMiddleware, adminAgentLimiter } from "../middlewares/agentRequest.middleware";
import { uploadApplicationDocumentOnBehalf } from "../controllers/tracking.controller";

const router = Router();

router.use(protect, authorize("admin"));
router.use(enforceCountryScope);

// Control Tower & Liquidity
router.get("/control-tower/pulse", requirePermission("system.monitor"), getControlTowerPulse);
router.get("/at-risk/requests", requirePermission("request.read"), listAtRiskRequests);
router.post("/at-risk/requests/:id/action", handleAtRiskAction);
router.get("/supply-gaps", requirePermission("analytics.read"), getSupplyGapsIntelligence);

// Finance & Reconciliation
router.get("/finance/reconciliation", requirePermission("finance.reconcile"), getFinanceReconciliation);
router.get("/finance/exceptions", requirePermission("finance.reconcile"), getFinanceExceptions);
router.get("/finance/payment-holds", requirePermission("finance.reconcile"), listPaymentHolds);
router.get("/finance/payment-events", requirePermission("finance.reconcile"), listUnresolvedPaymentEvents);
router.get("/finance/payment-events/:id/evidence", requirePermission("finance.reconcile"), getPaymentEventEvidence);
router.get("/finance/checkout-intents", requirePermission("finance.reconcile"), listUnresolvedCheckoutIntents);
router.get("/finance/fee-config", requirePermission("finance.fee_configure"), getFeeConfig);
router.put("/finance/fee-config", requirePermission("finance.fee_configure"), updateFeeConfig);

// Legacy age-review intake: authorized safety staff can triage but cannot alter DOB or consent.
router.get("/safety/age-reviews", requirePermission("safety.read"), listPendingAgeReviews);
router.post("/safety/age-reviews/:id/claim", requirePermission("safety.update"), claimAgeReview);
router.post("/safety/age-reviews/:id/reassign", requirePermission("safety.update"), reassignAgeReview);
router.post("/safety/age-reviews/:id/dob-proposal", requirePermission("safety.update"), proposeVerifiedDob);
router.post("/safety/age-reviews/:id/approve-dob", requirePermission("safety.resolve"), approveVerifiedDob);
router.post("/safety/age-reviews/:id/close", requirePermission("safety.resolve"), closeAgeReview);

// Trust & Safety Cases
router.get("/safety/cases", requirePermission("safety.read"), listSafetyCases);
router.post("/safety/cases", requirePermission("safety.create"), createSafetyCase);
router.post("/safety/cases/:id/resolve", requirePermission("safety.resolve"), resolveSafetyCase);
router.get("/safety/officers", requirePermission("safety.update"), listSafetyOfficers);
router.patch("/safety/cases/:id/assign", requirePermission("safety.update"), assignSafetyCase);
router.post("/safety/cases/:id/notes", requirePermission("safety.update"), addSafetyCaseNote);
router.patch("/safety/cases/:id/status", requirePermission("safety.update"), updateSafetyCaseStatus);
router.post("/safety/cases/:id/dismiss", requirePermission("safety.resolve"), dismissSafetyCase);

// Disputed Bookings (finance triage)
router.get("/disputes", requirePermission("claims.read"), getDisputedBookings);

// Billing dispute policy (evidence gate, payout hold, outcomes, appeal)
router.get("/billing-disputes", requirePermission("claims.read"), listBillingDisputes);
router.post("/billing-disputes", requirePermission("claims.manage"), adminOpenBillingDispute);
router.get("/billing-disputes/:id", requirePermission("claims.read"), getBillingDisputeAdmin);
router.post("/billing-disputes/:id/resolve", requirePermission("claims.manage"), resolveBillingDisputeAdmin);
router.post("/billing-disputes/:id/reopen", requirePermission("claims.manage"), reopenBillingDisputeAdmin);
router.post("/billing-disputes/:id/appeal-review", requirePermission("claims.manage"), reviewBillingDisputeAppeal);

// Global Analytics
router.get("/global-analytics", requirePermission("analytics.read"), getGlobalAnalytics);

// Global Market Operations
router.get("/markets", requirePermission("market.read"), getMarketConfigs);
router.put("/markets/:id", requirePermission("market.configure"), updateMarketConfig);

// Tax Configuration & Exchange Rates
router.use("/tax-config", taxConfigRoutes);
router.use("/exchange-rates", exchangeRateAdminRoutes);
router.use("/geography", geographyAdminRoutes);
router.use("/promo-codes", promoCodeAdminRoutes);
router.use("/email-templates", emailTemplateAdminRoutes);
router.use("/academic-framework", academicFrameworkAdminRoutes);
router.use("/tutor-payouts", payoutAdminRoutes);
router.use("/finance/tutor-recoveries", tutorRecoveryAdminRoutes);
router.use("/verification", verificationAdminRoutes);
router.use("/tutor-reverification", tutorReverificationAdminRoutes);
router.use("/subjects", subjectAdminRoutes);
router.use("/discipline-subject-maps", disciplineSubjectMapAdminRoutes);

// Supervisor Agent — read-only administrative intelligence
router.get("/agents", adminAgentLimiter, requirePermission("agent.manage"), listAgents);
router.post("/agents/supervisor/plan", adminAgentLimiter, agentRequestMiddleware, requirePermission("agent.manage"), planAgentExecution);
router.post("/agents/supervisor/execute", adminAgentLimiter, agentRequestMiddleware, requirePermission("agent.manage"), executeAgentQuery);
router.get("/agents/:agentId/summary", adminAgentLimiter, requirePermission("agent.manage"), getAgentSummary);
router.get("/agents/supervisor/history", adminAgentLimiter, requirePermission("agent.manage"), getSupervisorHistory);
router.post("/agents/supervisor/history/:correlationId/feedback", adminAgentLimiter, requirePermission("agent.manage"), recordSupervisorFeedback);

// Action Proposals — human-approved workflow actions (Phase 4)
router.post("/actions/propose", adminAgentLimiter, requirePermission("agent.manage"), proposeActionController);
router.get("/actions/pending", adminAgentLimiter, requirePermission("agent.manage"), listPendingActionsController);
router.get("/actions/:proposalId", adminAgentLimiter, requirePermission("agent.manage"), getActionController);
router.post("/actions/:proposalId/approve", adminAgentLimiter, requirePermission("agent.manage"), approveActionController);
router.post("/actions/:proposalId/reject", adminAgentLimiter, requirePermission("agent.manage"), rejectActionController);
router.post("/actions/:proposalId/cancel", adminAgentLimiter, requirePermission("agent.manage"), cancelActionController);
router.post("/actions/:proposalId/rollback", adminAgentLimiter, requirePermission("agent.manage"), rollbackActionController);

// System Health & RBAC Roles
router.get("/system/health", requirePermission("system.monitor"), getSystemHealth);
router.get("/integrity/issues", requirePermission("audit.read"), listDataIntegrityIssues);
router.patch("/integrity/issues/:id", requirePermission("system.monitor"), updateDataIntegrityIssue);
router.get("/roles/overview", requirePermission("roles.manage"), getAdminRolesOverview);
router.patch("/roles/users/:userId", requirePermission("roles.manage"), updateAdminUserRole);

// User Moderation & Promotion (super_admin)
router.post("/users/:id/promote", requirePermission("roles.manage"), promoteUser);
// Keep the old action name accepted by legacy clients while the controller has
// one canonical vocabulary for persisted enforcement events.
const normalizeEnforcementAction = (req: any, _res: any, next: () => void) => {
  if (req.body?.action === "reactivate") req.body.action = "reinstate";
  next();
};
router.patch("/users/:id/moderate", normalizeEnforcementAction, enforceAccountAction);
// Enforcement alias used by Users page and Safety Cases page
// Normalises "reinstate" → "reactivate" then delegates to moderateUser
router.post("/users/:id/enforcement", normalizeEnforcementAction, enforceAccountAction);
router.get("/users/:id/enforcement-history", requirePermission("users.read"), getAccountEnforcementHistory);

// Upload document on behalf of a tutor (by User ID → resolves to TutorProfile ID)
router.post("/tutors/:id/upload-docs", requirePermission("tutor.verify"), async (req, res, next) => {
  const profile = await TutorProfile.findOne({ user: req.params.id }).select("_id").lean();
  if (!profile) { res.status(404).json({ success: false, message: "Tutor profile not found for this user." }); return; }
  req.params.id = String(profile._id);
  return uploadApplicationDocumentOnBehalf(req as any, res);
});

// Customer 360°
router.get("/customers/students/:id/360", requirePermission("student.read"), getStudent360);
router.get("/customers/tutors/:id/360", requirePermission("tutor.read"), getTutor360);

// Existing Core Endpoints (Fully Preserved)
router.get("/stats", requirePermission("analytics.read"), getDashboardStats);
router.get("/analytics", requirePermission("analytics.read"), getAnalytics);
router.get("/marketplace-analytics", requirePermission("matching.read"), getMarketplaceAnalytics);
router.get("/marketplace/requests", requirePermission("request.read"), listMarketplaceRequests);
// Request moderation is intentionally separate from ordinary marketplace
// analytics. It changes lifecycle state, closes competing offers where needed,
// and writes a request-status history record inside a transaction.
router.post("/marketplace/requests/:id/moderation", requirePermission("request.moderate"), moderateRequest);
router.get("/marketplace/requests/:id/moderation-history", requirePermission("request.read"), getRequestModerationHistory);
router.get("/marketplace/offers", requirePermission("matching.read"), listMarketplaceOffers);
router.get("/marketplace/offers/:id", requirePermission("matching.read"), getMarketplaceOfferDetail);
router.get("/verifications", requirePermission("tutor.read"), getPendingVerifications);
router.get("/payouts", requirePermission("payout.read"), getPayouts);
router.get("/audit-logs", requirePermission("audit.read"), getAuditLogs);
router.get("/email-logs", requirePermission("growth.read"), getEmailLogs);
router.post("/email-logs/:id/retry", requirePermission("growth.manage"), retryEmailLog);
router.post("/broadcasts", requirePermission("broadcast.send"), sendBroadcast);
router.get("/broadcasts",  requirePermission("broadcast.send"), getBroadcasts);
router.get("/tutors/:id/document/:field", requirePermission("tutor.read"), getTutorDocumentUrl);
router.get("/tutors/:tutorId/payout-report/pdf", requirePermission("payout.read"), downloadTutorPayoutReport);
router.get("/tutors/:id", requirePermission("tutor.read"), getTutorFullData);
router.patch("/verify/bulk", requirePermission("tutor.verify"), bulkVerifyTutors);
router.patch("/verify/:id", requirePermission("tutor.verify"), verifyTutor);
router.get("/users", requirePermission("users.read"), getAllUsers);
router.patch("/users/:id/status", requirePermission("users.manage"), toggleUserStatus);
router.get("/bookings/payment-summary", requirePermission("payment.read"), getBookingPaymentSummary);
router.get("/bookings", requirePermission("bookings.read"), getAllBookings);
router.patch("/bookings/:id/payment", validateBooking(updateAdminPaymentSchema), updatePaymentStatus);
router.post("/bookings/:id/payment/confirmation/review", requirePermission("payment.manage"), validateBooking(reviewPaymentConfirmationSchema), reviewPaymentConfirmation);
router.post("/bookings/:id/payout/verify", requirePermission("payout.process"), verifyExternalPayout);
router.get("/contacts", requirePermission("student.read"), getAllContacts);
router.patch("/contacts/:id", requirePermission("student.read"), updateContactStatus);
router.patch("/bookings/:id/status", requirePermission("bookings.manage"), updateBookingStatus);
router.get("/reports", requirePermission("analytics.read"), generateReport);
router.get("/guarantee-claims", requirePermission("claims.read"), getAllClaims);
router.patch("/guarantee-claims/:id", requirePermission("claims.manage"), validateGuarantee(updateClaimStatusSchema), updateClaimStatus);
router.get("/refund-requests", requirePermission("claims.read"), getAllRefundRequests);
router.patch("/refund-requests/:id", requirePermission("claims.manage"), updateRefundRequestStatus);
router.post("/refund-requests/:id/external-transfer", requirePermission("payment.refund"), recordExternalRefundTransfer);
router.post("/refund-requests/:id/external-verify", requirePermission("payment.refund"), verifyExternalRefundTransfer);
router.post("/refund-requests/:id/external-evidence/void", requirePermission("payment.refund"), voidExternalRefundEvidence);
router.post("/refund-requests/:id/gateway-refund", requirePermission("payment.refund"), refundViaGateway);
router.get("/referrals", requirePermission("growth.read"), getAllReferrals);
router.get("/referrals/export", requirePermission("growth.read"), exportReferralsAdmin);
router.patch("/referrals/:id/fraud", requirePermission("growth.manage"), flagReferralFraud);
router.get("/referral-config", requirePermission("growth.manage"), getReferralConfigAdmin);
router.put("/referral-config", requirePermission("growth.manage"), updateReferralConfigAdmin);
router.get("/tutor-ratings", requirePermission("tutor.read"), getAllTutorRatings);
router.get("/tutor-ratings/:tutorId", requirePermission("tutor.read"), getTutorRatingsForAdmin);
router.get("/approvals", requirePermission("system.monitor"), listApprovals);
router.post("/approvals", requirePermission("system.monitor"), submitApproval);
// Reviewing an approval is a governance mutation. Read-only monitoring roles
// may inspect and submit requests, but cannot authorize the requested action.
router.post("/approvals/:id/review", requirePermission("roles.manage"), reviewApproval);
// Feedback moderation reuses tutor.quality_manage (tutor_operations / super_admin).
router.patch("/tutor-ratings/:id/moderate", requirePermission("tutor.quality_manage"), moderateTutorReview);
router.patch("/student-ratings/:id/moderate", requirePermission("tutor.quality_manage"), moderateStudentRating);
router.get("/student-ratings", requirePermission("student.read"), getAllStudentRatings);
router.get("/student-ratings/:studentId", requirePermission("student.read"), getStudentRatings);

// Onboarding pipelines
router.get("/onboarding/tutors",   requirePermission("tutor.read"),  getOnboardingTutors);
router.get("/onboarding/students", requirePermission("users.read"),  getOnboardingStudents);
router.get("/onboarding/parents",  requirePermission("users.read"),  getOnboardingParents);

// One-shot maintenance endpoints — super_admin only
router.post("/maintenance/seed-zoology-rules", requirePermission("system.monitor"), seedZoologyEligibilityRules);
router.post("/maintenance/recalculate-matches-discipline", requirePermission("system.monitor"), recalculateMatchesDiscipline);

export default router;
