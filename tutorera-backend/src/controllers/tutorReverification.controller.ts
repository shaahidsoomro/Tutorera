import { Response } from "express";
import mongoose from "mongoose";
import { AuthRequest } from "../types";
import {
  REVERIFICATION_MAX_CAMPAIGN_LIMIT,
} from "../config/reverification";
import {
  getReverificationQueue,
  getReverificationSummary,
  getTutorReverificationView,
  runReverificationCampaign,
} from "../services/tutorReverification.service";

const isPositiveInt = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

// @desc    Run (or dry-run) the tutor re-verification campaign
// @route   POST /api/admin/tutor-reverification/campaign
// @access  Private (admin, tutor.verify)
export const runCampaign = async (req: AuthRequest, res: Response): Promise<void> => {
  const { dryRun, limit, tutorIds, onlyHomeTuition, dueInDays, countryCode: requestedCountry } = req.body ?? {};

  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    res.status(400).json({ success: false, message: "dryRun must be a boolean." });
    return;
  }
  if (limit !== undefined && !isPositiveInt(limit, REVERIFICATION_MAX_CAMPAIGN_LIMIT)) {
    res.status(400).json({ success: false, message: `limit must be an integer between 1 and ${REVERIFICATION_MAX_CAMPAIGN_LIMIT}.` });
    return;
  }
  if (dueInDays !== undefined && !isPositiveInt(dueInDays, 365)) {
    res.status(400).json({ success: false, message: "dueInDays must be an integer between 1 and 365." });
    return;
  }
  if (onlyHomeTuition !== undefined && typeof onlyHomeTuition !== "boolean") {
    res.status(400).json({ success: false, message: "onlyHomeTuition must be a boolean." });
    return;
  }
  if (tutorIds !== undefined) {
    if (!Array.isArray(tutorIds) || tutorIds.length === 0 || tutorIds.length > REVERIFICATION_MAX_CAMPAIGN_LIMIT ||
        !tutorIds.every((id) => typeof id === "string" && mongoose.isValidObjectId(id))) {
      res.status(400).json({ success: false, message: "tutorIds must be a non-empty array of valid tutor profile ids." });
      return;
    }
  }

  if (requestedCountry !== undefined && !(typeof requestedCountry === "string" && /^[A-Za-z]{2}$/.test(requestedCountry))) {
    res.status(400).json({ success: false, message: "countryCode must be a two-letter country code." });
    return;
  }
  // enforceCountryScope has already validated a country_admin's request against
  // their allowed countries and stored the result in countryScopeCode.
  const countryCode = req.countryScopeCode ?? (requestedCountry ? requestedCountry.toUpperCase() : undefined);

  const result = await runReverificationCampaign(
    { dryRun, limit, tutorIds, onlyHomeTuition, dueInDays, countryCode },
    { id: req.user?._id?.toString(), name: req.user?.name || "Admin" },
    req.app.get("io")
  );
  res.status(200).json({ success: true, result });
};

// @route   GET /api/admin/tutor-reverification/summary
export const getSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  res.status(200).json({ success: true, summary: await getReverificationSummary(new Date(), req.countryScopeCode) });
};

// @route   GET /api/admin/tutor-reverification/queue
export const getQueue = async (req: AuthRequest, res: Response): Promise<void> => {
  const page = Number.parseInt(String(req.query.page ?? "1"), 10);
  const limit = Number.parseInt(String(req.query.limit ?? "25"), 10);
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  res.status(200).json({ success: true, ...(await getReverificationQueue({ page, limit, status, countryCode: req.countryScopeCode })) });
};

// @desc    The signed-in tutor's own re-verification status
// @route   GET /api/tutors/me/reverification
// @access  Private (tutor)
export const getMyReverification = async (req: AuthRequest, res: Response): Promise<void> => {
  res.status(200).json({ success: true, reverification: await getTutorReverificationView(String(req.user!._id)) });
};
