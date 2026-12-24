import { NextFunction, Response, Router } from "express";
import { AuthRequest } from "../../types";
import { getQueue, getSummary, runCampaign } from "../../controllers/tutorReverification.controller";
import { protect, authorize } from "../../middlewares/auth.middleware";
import { requirePermission } from "../../middlewares/rbac.middleware";

const router = Router();

router.use(protect, authorize("admin"));

// The campaign and its counts span every country, so a country-scoped
// administrator may not run or read them.
router.use((req: AuthRequest, res: Response, next: NextFunction) => {
  if (req.user?.adminRole === "country_admin") {
    res.status(403).json({ success: false, message: "Tutor re-verification is a platform-wide operation and is not available to country-scoped administrators." });
    return;
  }
  next();
});

// The campaign writes tutor state and sends notifications; reads reuse the
// verification queue's read permission.
router.post("/campaign", requirePermission("tutor.verify"), runCampaign);
router.get("/summary", requirePermission("tutor.read"), getSummary);
router.get("/queue", requirePermission("tutor.read"), getQueue);

export default router;
