import { Router, Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { AuthRequest } from "../../types";
import { requirePermission } from "../../middlewares/rbac.middleware";
import {
  RecoveryError,
  cancelTutorRecovery,
  getTutorRecoveryDetail,
  listTutorRecoveries,
  toAdminRecoveryView,
  writeOffTutorRecovery,
} from "../../services/tutorRecovery.service";

const router = Router();
// protect + authorize("admin") is already applied by the parent admin router mounted at /admin/finance/tutor-recoveries.
//
// Write-off (the platform absorbing a loss) is restricted to the super_admin ROLE in addition to payment.manage
// (owner decision); a permission grant alone is not enough. It needs a written reason and is audited + ledgered.
// Cancel stays payment.manage.
function requireSuperAdminRole(req: AuthRequest, res: Response, next: NextFunction): void {
  if (req.user?.adminRole !== "super_admin") {
    res.status(403).json({ success: false, code: "SUPER_ADMIN_REQUIRED", message: "Only a super admin can write off a tutor recovery." });
    return;
  }
  next();
}

function actorOf(req: AuthRequest, res: Response): string | null {
  const id = req.user?._id?.toString();
  if (!id) {
    res.status(403).json({ success: false, code: "REVIEWER_ID_REQUIRED", message: "An identifiable finance admin is required." });
    return null;
  }
  return id;
}

/** Country-scoped admins (country_admin) only see recoveries of their own country; others are unscoped. */
function authScope(req: Request | AuthRequest): string | undefined {
  return (req as AuthRequest).countryScopeCode;
}

function sendRecoveryError(err: unknown, res: Response): boolean {
  if (err instanceof RecoveryError) {
    res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
    return true;
  }
  return false;
}

/** List receivables. Filters: status, tutorId, currency, stale=true (no recovery progress for 90+ days). */
router.get("/", requirePermission("payout.read"), async (req, res) => {
  const { status, tutorId, currency, stale, page = "1", limit = "20" } = req.query as Record<string, string>;
  if (tutorId && !mongoose.isValidObjectId(tutorId)) {
    res.status(400).json({ success: false, message: "tutorId must be a valid id" });
    return;
  }
  const result = await listTutorRecoveries({
    countryCode: authScope(req), status, tutorId, currency, stale: stale === "true", page: parseInt(page, 10) || 1, limit: parseInt(limit, 10) || 20,
  });
  res.json({ success: true, ...result });
});

router.get("/:id", requirePermission("payout.read"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: "Invalid id" });
    return;
  }
  const recovery = await getTutorRecoveryDetail(String(req.params.id), authScope(req));
  if (!recovery) {
    res.status(404).json({ success: false, code: "RECOVERY_NOT_FOUND", message: "Tutor recovery not found" });
    return;
  }
  res.json({ success: true, recovery });
});

/** Platform absorbs the unrecovered balance. Body: { reason } (mandatory). */
router.post("/:id/write-off", requirePermission("payment.manage"), requireSuperAdminRole, async (req, res) => {
  const authReq = req as AuthRequest;
  const actor = actorOf(authReq, res);
  if (!actor) return;
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: "Invalid id" });
    return;
  }
  try {
    const recovery = await writeOffTutorRecovery({ recoveryId: String(req.params.id), actorId: actor, actorName: authReq.user?.name || authReq.user?.email, reason: req.body?.reason });
    res.json({ success: true, recovery: toAdminRecoveryView(recovery.toObject()) });
  } catch (err) {
    if (sendRecoveryError(err, res)) return;
    throw err;
  }
});

/** Cancel a receivable raised in error (only while nothing has been recovered). Body: { reason } (mandatory). */
router.post("/:id/cancel", requirePermission("payment.manage"), async (req, res) => {
  const authReq = req as AuthRequest;
  const actor = actorOf(authReq, res);
  if (!actor) return;
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: "Invalid id" });
    return;
  }
  try {
    const recovery = await cancelTutorRecovery({ countryCode: authScope(authReq), recoveryId: String(req.params.id), actorId: actor, actorName: authReq.user?.name || authReq.user?.email, reason: req.body?.reason });
    res.json({ success: true, recovery: toAdminRecoveryView(recovery.toObject()) });
  } catch (err) {
    if (sendRecoveryError(err, res)) return;
    throw err;
  }
});

export default router;
