import { Router } from "express";
import { getQueue, getSummary, runCampaign } from "../../controllers/tutorReverification.controller";
import { protect, authorize } from "../../middlewares/auth.middleware";
import { requirePermission } from "../../middlewares/rbac.middleware";

const router = Router();

router.use(protect, authorize("admin"));

// Country-scoped administrators are admitted by enforceCountryScope (this
// route is on its supported list), which sets req.countryScopeCode; every
// handler below narrows to that country.

// The campaign writes tutor state and sends notifications; reads reuse the
// verification queue's read permission. A country_admin can only act on their
// own country (campaign countryCode is forced to their scope).
router.post("/campaign", requirePermission("tutor.verify"), runCampaign);
router.get("/summary", requirePermission("tutor.read"), getSummary);
router.get("/queue", requirePermission("tutor.read"), getQueue);

export default router;
