import { Router } from "express";
import { submitClaim, getMyClaims, addClaimEvidence, getClaimEvidenceUrl } from "../controllers/guaranteeClaim.controller";
import { protect } from "../middlewares/auth.middleware";
import { uploadDocument } from "../middlewares/upload.middleware";
import { uploadLimiter } from "../middlewares/rateLimiters";
import { validate, submitClaimSchema } from "../validators/guarantee.validator";

const router = Router();

router.post("/claim", protect, validate(submitClaimSchema), submitClaim);
router.post("/claims/:id/evidence", uploadLimiter, protect, uploadDocument.array("evidence", 5), addClaimEvidence);
router.get("/claims/:id/evidence/:attachmentKey/url", protect, getClaimEvidenceUrl);
router.get("/my", protect, getMyClaims);

export default router;