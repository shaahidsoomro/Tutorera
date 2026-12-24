import { Response } from "express";
import { AuthRequest } from "../types";
import Request, { IRequest } from "../models/Request.model";
import TutorProfile from "../models/TutorProfile.model";
import Bid from "../models/Bid.model";
import MatchLog from "../models/MatchLog.model";
import MatchingConfig from "../models/MatchingConfig.model";
import MatchingConfigHistory from "../models/MatchingConfigHistory.model";
import { MatchingService } from "../services/matching.service";
import { DEFAULT_MATCHING_CONFIG } from "../config/matchingConfig";
import { logAudit } from "../utils/logAudit";
import logger from "../config/logger";
import { formatMatchingConfigError, matchingConfigUpdateSchema } from "../validators/matchingConfig.validator";
import mongoose from "mongoose";
import AuditLog from "../models/AuditLog.model";
import Booking from "../models/Booking.model";
import User from "../models/User.model";

// @desc    Get top matching tutors for a student's request
// @route   GET /api/v1/matching/requests/:id/matches
// @access  Private (student / admin)
export const getRequestMatches = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const request = await Request.findById(req.params.id);
    if (!request) {
      res.status(404).json({ success: false, message: "Tuition request not found." });
      return;
    }

    const userId = req.user?._id?.toString();
    if (request.student.toString() !== userId && req.user?.role !== "admin") {
      res.status(403).json({ success: false, message: "Not authorized to view matches for this request." });
      return;
    }

    const eligibleTutors = await MatchingService.getEligibleTutors(request, { limit: 60 });
    const rankedMatches = await MatchingService.rankTutors(request, eligibleTutors);

    res.json({
      success: true,
      requestId: request._id,
      algorithmVersion: DEFAULT_MATCHING_CONFIG.algorithmVersion,
      totalEligible: eligibleTutors.length,
      totalRanked: rankedMatches.length,
      matches: rankedMatches.slice(0, 20),
    });
  } catch (err) {
    logger.error({ err }, "Error in getRequestMatches");
    res.status(500).json({ success: false, message: "Failed to calculate matches." });
  }
};

// @desc    Get recommended student requests for the authenticated tutor
// @route   GET /api/v1/matching/tutors/recommended-requests
// @access  Private (tutor)
export const getTutorRecommendedRequests = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const tutorProfile = await TutorProfile.findOne({ user: req.user?._id });
    if (!tutorProfile) {
      res.status(404).json({ success: false, message: "Tutor profile not found." });
      return;
    }

    const recommended = await MatchingService.getRecommendedRequestsForTutor(tutorProfile, { limit: 25, tutorUserId: req.user?._id?.toString() });

    res.json({
      success: true,
      total: recommended.length,
      algorithmVersion: DEFAULT_MATCHING_CONFIG.algorithmVersion,
      requests: recommended,
    });
  } catch (err) {
    logger.error({ err }, "Error in getTutorRecommendedRequests");
    res.status(500).json({ success: false, message: "Failed to fetch recommended requests." });
  }
};

// @desc    Get smart-ranked offers for a student's request
// @route   GET /api/v1/matching/offers/:requestId/ranked
// @access  Private (student / admin)
export const getRankedOffers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const request = await Request.findById(req.params.requestId);
    if (!request) {
      res.status(404).json({ success: false, message: "Request not found." });
      return;
    }

    const userId = req.user?._id?.toString();
    if (request.student.toString() !== userId && req.user?.role !== "admin") {
      res.status(403).json({ success: false, message: "Not authorized." });
      return;
    }

    // Contact details (email/phone) are never part of the pre-payment offer
    // payload: they would let a student take the tutor off-platform. They are
    // only added back for tutors with a paid/confirmed booking on this request.
    const offers = await Bid.find({ request: request._id })
      .populate("tutor", "name avatar city countryCode countryName averageRating")
      .sort({ createdAt: -1 })
      .lean();

    const ranked = await MatchingService.rankOffersForRequest(request, offers as any);

    const paidBookings = await Booking.find({ request: request._id, paymentStatus: "confirmed" })
      .select("tutor")
      .lean();
    const paidTutorIds = paidBookings.map((b) => String(b.tutor));
    const contacts = paidTutorIds.length
      ? await User.find({ _id: { $in: paidTutorIds } }).select("email phone").lean()
      : [];
    const contactByTutor = new Map(contacts.map((u) => [String(u._id), { email: u.email, phone: (u as any).phone }]));
    ranked.offers = ranked.offers.map((offer: any) => {
      const tutor = offer.tutor;
      const tutorId = String(tutor?._id ?? tutor);
      const contact = contactByTutor.get(tutorId);
      if (!tutor || typeof tutor !== "object") return offer;
      const { email: _e, phone: _p, ...safeTutor } = tutor;
      return { ...offer, tutor: contact ? { ...safeTutor, ...contact } : safeTutor };
    });

    res.json({
      success: true,
      totalOffers: ranked.totalCount,
      offers: ranked.offers,
      isCapped: ranked.isCapped,
      capLimit: ranked.capLimit,
      cappedCount: ranked.cappedCount,
    });
  } catch (err) {
    logger.error({ err }, "Error in getRankedOffers");
    res.status(500).json({ success: false, message: "Failed to rank offers." });
  }
};

// @desc    Submit student match feedback
// @route   POST /api/v1/matching/feedback
// @access  Private (student)
export const submitMatchFeedback = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { requestId, tutorId, feedbackScore, feedbackComment, feedbackTags } = req.body;
    if (!requestId || !tutorId || !feedbackScore) {
      res.status(400).json({ success: false, message: "requestId, tutorId and feedbackScore are required." });
      return;
    }

    const userId = req.user?._id?.toString();
    const score = Number(feedbackScore);
    if (
      !mongoose.isValidObjectId(requestId) ||
      !mongoose.isValidObjectId(tutorId) ||
      !Number.isInteger(score) ||
      score < 1 ||
      score > 5
    ) {
      res.status(400).json({ success: false, message: "Valid requestId, tutorId and a feedbackScore between 1 and 5 are required." });
      return;
    }

    // Only the account that owns the request (the student, or the parent who
    // posted it) may rate the match.
    const ownedRequest = await Request.findById(requestId).select("student").lean();
    if (!ownedRequest) {
      res.status(404).json({ success: false, message: "Request not found." });
      return;
    }
    if (!userId || String(ownedRequest.student) !== userId) {
      res.status(403).json({ success: false, message: "Not authorized to submit feedback for this request." });
      return;
    }

    // Single-write: feedback can only be set while still empty.
    const log = await MatchLog.findOneAndUpdate(
      { request: requestId, tutor: tutorId, student: userId, feedbackScore: { $exists: false } },
      {
        $set: {
          feedbackScore: score,
          feedbackComment: typeof feedbackComment === "string" ? feedbackComment.slice(0, 1000) : "",
          feedbackTags: Array.isArray(feedbackTags)
            ? feedbackTags.filter((t: unknown) => typeof t === "string").slice(0, 10).map((t: string) => t.slice(0, 50))
            : [],
        },
      },
      { returnDocument: "after" }
    );
    if (!log) {
      const existing = await MatchLog.exists({ request: requestId, tutor: tutorId, student: userId });
      if (existing) {
        res.status(409).json({ success: false, message: "Feedback has already been submitted for this match." });
      } else {
        res.status(404).json({ success: false, message: "Match not found." });
      }
      return;
    }

    await logAudit({
      action: "match_feedback_submitted",
      actor: req.user?.name,
      actorId: req.user?._id?.toString(),
      entity: "MatchLog",
      targetId: log._id.toString(),
      metadata: { feedbackScore, feedbackTags },
    });

    res.json({ success: true, message: "Thank you for your match feedback." });
  } catch (err) {
    logger.error({ err }, "Error in submitMatchFeedback");
    res.status(500).json({ success: false, message: "Failed to submit feedback." });
  }
};

// @desc    Admin: Get matching analytics and conversion metrics
// @route   GET /api/v1/matching/admin/analytics
// @access  Private (admin)
export const getMatchingAnalytics = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { dateFrom, dateTo, mode, algorithmVersion, countryCode, city, subject } = req.query as Record<string, string | undefined>;
    const matchFilter: Record<string, unknown> = {};
    if (dateFrom || dateTo) {
      const createdAt: Record<string, Date> = {};
      if (dateFrom) {
        const parsed = new Date(dateFrom);
        if (Number.isNaN(parsed.getTime())) { res.status(400).json({ success: false, message: "Invalid dateFrom." }); return; }
        createdAt.$gte = parsed;
      }
      if (dateTo) {
        const parsed = new Date(dateTo);
        if (Number.isNaN(parsed.getTime())) { res.status(400).json({ success: false, message: "Invalid dateTo." }); return; }
        parsed.setHours(23, 59, 59, 999);
        createdAt.$lte = parsed;
      }
      matchFilter.createdAt = createdAt;
      if (createdAt.$gte && createdAt.$lte && createdAt.$gte > createdAt.$lte) {
        res.status(400).json({ success: false, message: "dateFrom must be on or before dateTo." });
        return;
      }
    }
    if (mode) {
      if (!["online", "in-person", "both"].includes(mode)) { res.status(400).json({ success: false, message: "Invalid matching mode." }); return; }
      matchFilter.mode = mode;
    }
    if (algorithmVersion) matchFilter.algorithmVersion = algorithmVersion;
    if (countryCode || city || subject) {
      const requestFilter: Record<string, unknown> = {};
      if (countryCode) requestFilter.countryCode = countryCode.toUpperCase();
      if (city) requestFilter.city = new RegExp(`^${city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
      if (subject) requestFilter.subject = new RegExp(`^${subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
      const requestIds = await Request.find(requestFilter).distinct("_id");
      matchFilter.request = { $in: requestIds };
    }

    const [
      totalMatches,
      notificationTier1,
      offersReceived,
      offersAccepted,
      bookingsCompleted,
      tierCounts,
      avgScoreAgg,
      responseTimeAgg,
      activeRequestsCount,
      verifiedTutorsCount,
    ] = await Promise.all([
      MatchLog.countDocuments(matchFilter),
      MatchLog.countDocuments({ ...matchFilter, notificationTier: 1 }),
      MatchLog.countDocuments({ ...matchFilter, offerReceivedAt: { $exists: true } }),
      MatchLog.countDocuments({ ...matchFilter, offerAcceptedAt: { $exists: true } }),
      MatchLog.countDocuments({ ...matchFilter, bookingCompletedAt: { $exists: true } }),
      MatchLog.aggregate([{ $match: matchFilter }, { $group: { _id: "$tier", count: { $sum: 1 }, avgScore: { $avg: "$score" } } }]),
      MatchLog.aggregate([{ $match: matchFilter }, { $group: { _id: null, avgScore: { $avg: "$score" } } }]),
      MatchLog.aggregate([{ $match: { ...matchFilter, notificationSentAt: { $type: "date" }, offerReceivedAt: { $type: "date" } } }, { $project: { minutes: { $divide: [{ $subtract: ["$offerReceivedAt", "$notificationSentAt"] }, 60000] } } }, { $match: { minutes: { $gte: 0 } } }, { $group: { _id: null, average: { $avg: "$minutes" } } }]),
      Request.countDocuments({ status: { $in: ["open", "published", "receiving_offers"] } }),
      TutorProfile.countDocuments({ isApproved: true }),
    ]);


    const tierDistribution = {
      excellent: 0,
      great: 0,
      good: 0,
      fair: 0,
    };
    tierCounts.forEach((tc: { _id?: string; count: number }) => {
      const key = (tc._id || "").toLowerCase();
      if (key === "excellent") tierDistribution.excellent += tc.count;
      else if (key === "great" || key === "strong") tierDistribution.great += tc.count;
      else if (key === "good") tierDistribution.good += tc.count;
      else tierDistribution.fair += tc.count;
    });

    const averageMatchScore = avgScoreAgg.length > 0 ? Math.round(avgScoreAgg[0].avgScore) : null;
    const avgStudentResponseMinutes = responseTimeAgg.length > 0
      ? Math.round(responseTimeAgg[0].average)
      : null;

    const matchToOfferRate = notificationTier1 > 0 ? Math.round((offersReceived / notificationTier1) * 100) : 0;
    const offerToBookingRate = offersReceived > 0 ? Math.round((offersAccepted / offersReceived) * 100) : 0;

    res.json({
      success: true,
      analytics: {
        // CamelCase contract expected by frontend
        totalMatches,
        avgMatchScore: averageMatchScore,
        totalOffers: offersReceived,
        totalBookings: offersAccepted,
        offerConversionRate: matchToOfferRate,
        bookingConversionRate: offerToBookingRate,
        avgStudentResponseMinutes,
        generatedAt: new Date().toISOString(),
        hasData: totalMatches > 0,
        activeRequestsCount,
        verifiedTutorsCount,
        engineStatus: "ONLINE_CALIBRATED",
        filters: { dateFrom, dateTo, mode, algorithmVersion, countryCode, city, subject },
        tierDistribution,

        // Legacy / snake keys for backwards compatibility
        totalMatchesLogged: totalMatches,
        notificationTier1Sent: notificationTier1,
        offersReceived,
        offersAccepted,
        bookingsCompleted,
        averageMatchScore,
        matchToOfferRatePercent: matchToOfferRate,
        offerToBookingRatePercent: offerToBookingRate,
        tierCounts,
        algorithmVersion: DEFAULT_MATCHING_CONFIG.algorithmVersion,
        activeVersion: DEFAULT_MATCHING_CONFIG.algorithmVersion,
      },
    });
  } catch (err) {
    logger.error({ err }, "Error in getMatchingAnalytics");
    res.status(500).json({ success: false, message: "Failed to generate analytics." });
  }
};

// @desc    Admin: Get matching configuration
// @route   GET /api/v1/matching/admin/config
// @access  Private (admin)
export const getMatchingConfig = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const config = await MatchingService.getActiveConfig();
    const metadata = await MatchingConfig.findOne().sort({ updatedAt: -1 }).select("updatedAt revision").lean();
    res.json({ success: true, config: { ...config, updatedAt: metadata?.updatedAt, revision: metadata?.revision || 1 } });
  } catch (err) {
    logger.error({ err }, "Error in getMatchingConfig");
    res.status(500).json({ success: false, message: "Failed to fetch config." });
  }
};

// @desc    Admin: Update matching configuration
// @route   PUT /api/v1/matching/admin/config
// @access  Private (admin)
export const updateMatchingConfig = async (req: AuthRequest, res: Response): Promise<void> => {
  const session = await mongoose.startSession();
  try {
    const parsed = matchingConfigUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: formatMatchingConfigError(parsed.error),
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      });
      return;
    }

    const { changeReason, expectedUpdatedAt, ...configData } = parsed.data;
    let updated: InstanceType<typeof MatchingConfig> | null = null;
    await session.withTransaction(async () => {
      const existing = await MatchingConfig.findOne().sort({ updatedAt: -1 }).session(session);
      if (expectedUpdatedAt && existing && existing.updatedAt.toISOString() !== expectedUpdatedAt) {
        const conflict = new Error("Matching configuration changed in another session. Reload before saving.") as Error & { statusCode?: number; code?: string };
        conflict.statusCode = 409;
        conflict.code = "CONFIG_CONFLICT";
        throw conflict;
      }
      const filter = existing ? { _id: existing._id, updatedAt: existing.updatedAt } : {};
      updated = await MatchingConfig.findOneAndUpdate(
        filter,
        { $set: { ...configData, updatedBy: req.user?._id }, $inc: { revision: 1 } },
        { returnDocument: "after", upsert: !existing, runValidators: true, session }
      );
      if (!updated) {
        const conflict = new Error("Matching configuration changed in another session. Reload before saving.") as Error & { statusCode?: number; code?: string };
        conflict.statusCode = 409;
        conflict.code = "CONFIG_CONFLICT";
        throw conflict;
      }
      await MatchingConfigHistory.create([{ snapshot: configData, revision: updated.revision, changeReason, changedBy: req.user?._id }], { session });
      await AuditLog.create([{
        action: "matching_config_updated",
        actor: req.user?.name || "Admin",
        actorId: req.user?._id?.toString(),
        entity: "MatchingConfig",
        targetId: updated._id.toString(),
        metadata: { changeReason, revision: updated.revision, before: existing?.toObject(), after: configData },
      }], { session });
    });

    MatchingService.invalidateConfigCache();

    res.json({ success: true, message: "Matching configuration updated successfully.", config: updated });
  } catch (err) {
    logger.error({ err }, "Error in updateMatchingConfig");
    const operational = err as Error & { statusCode?: number; code?: string };
    res.status(operational.statusCode || 500).json({ success: false, code: operational.code, message: operational.statusCode ? operational.message : "Failed to update config." });
  } finally {
    await session.endSession();
  }
};

export const getMatchingConfigHistory = async (_req: AuthRequest, res: Response): Promise<void> => {
  const history = await MatchingConfigHistory.find()
    .populate("changedBy", "name email")
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  res.json({ success: true, history });
};

export const rollbackMatchingConfig = async (req: AuthRequest, res: Response): Promise<void> => {
  const rollbackReason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (rollbackReason.length < 8 || rollbackReason.length > 500) {
    res.status(400).json({ success: false, message: "Provide a rollback reason of 8 to 500 characters." });
    return;
  }
  const session = await mongoose.startSession();
  try {
    let updated: InstanceType<typeof MatchingConfig> | null = null;
    let sourceRevision = 0;
    await session.withTransaction(async () => {
      const history = await MatchingConfigHistory.findById(req.params.id).session(session).lean();
      if (!history) {
        const missing = new Error("Configuration history entry not found.") as Error & { statusCode?: number };
        missing.statusCode = 404;
        throw missing;
      }
      sourceRevision = history.revision;
      const current = await MatchingConfig.findOne().sort({ updatedAt: -1 }).session(session);
      updated = await MatchingConfig.findOneAndUpdate(
        current ? { _id: current._id, updatedAt: current.updatedAt } : {},
        { $set: { ...history.snapshot, updatedBy: req.user?._id }, $inc: { revision: 1 } },
        { returnDocument: "after", upsert: !current, runValidators: true, session }
      );
      if (!updated) {
        const conflict = new Error("Configuration changed during rollback. Reload and try again.") as Error & { statusCode?: number };
        conflict.statusCode = 409;
        throw conflict;
      }
      const reason = `Rollback to revision ${history.revision}: ${rollbackReason}`;
      await MatchingConfigHistory.create([{ snapshot: history.snapshot, revision: updated.revision, changeReason: reason, changedBy: req.user?._id }], { session });
      await AuditLog.create([{ action: "matching_config_rolled_back", actor: req.user?.name || "Admin", actorId: req.user?._id?.toString(), entity: "MatchingConfig", targetId: updated._id.toString(), metadata: { sourceRevision, newRevision: updated.revision, rollbackReason } }], { session });
    });
    MatchingService.invalidateConfigCache();
    res.json({ success: true, message: `Rolled back to revision ${sourceRevision}`, config: updated });
  } catch (err) {
    const operational = err as Error & { statusCode?: number };
    logger.error({ err }, "Error rolling back matching configuration");
    res.status(operational.statusCode || 500).json({ success: false, message: operational.statusCode ? operational.message : "Failed to roll back configuration." });
  } finally {
    await session.endSession();
  }
};

// @desc    Admin: Simulate and diagnose matching evaluation for a request or custom parameters
// @route   POST /api/v1/matching/admin/simulate
// @access  Private (admin)
export const simulateMatching = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { requestId, customRequest, limit = 20 } = req.body;

    let targetRequest: unknown = null;
    if (requestId) {
      targetRequest = await Request.findById(requestId).populate("student", "name city countryCode");
      if (!targetRequest) {
        res.status(404).json({ success: false, message: "Specified tuition request not found." });
        return;
      }
    } else if (customRequest) {
      targetRequest = {
        _id: "SIMULATED_REQUEST",
        subject: customRequest.subject || "Mathematics",
        level: customRequest.level || "O-Level",
        curriculum: customRequest.curriculum || "",
        teachingMode: customRequest.teachingMode || "online",
        city: customRequest.city || "Lahore",
        countryCode: customRequest.countryCode || "PK",
        budget: Number(customRequest.budget) || 2500,
        pricingUnit: customRequest.pricingUnit || "hour",
        currency: customRequest.currency || "USD",
        preferredDays: customRequest.preferredDays || [],
        schedule: customRequest.schedule || "Flexible",
        tutorGenderPreference: customRequest.tutorGenderPreference || "none",
        preferredLanguage: customRequest.preferredLanguage || "any",
        student: { name: "Simulated Student" },
      };
    } else {
      // Pick the most recent open/published request as default
      targetRequest = await Request.findOne({ status: { $in: ["open", "published", "receiving_offers"] } })
        .populate("student", "name city countryCode")
        .sort({ createdAt: -1 });
    }

    if (!targetRequest) {
      res.status(400).json({ success: false, message: "No active requests found to simulate. Please provide custom parameters." });
      return;
    }

    const eligibleTutors = await MatchingService.getEligibleTutors(targetRequest as unknown as IRequest, { limit: 100 });
    const rankedMatches = await MatchingService.rankTutors(targetRequest as unknown as IRequest, eligibleTutors);

    const tierSummary = {
      excellent: rankedMatches.filter((m) => m.tier === "excellent").length,
      great: rankedMatches.filter((m) => m.tier === "great" || (m.tier as any) === "strong").length,
      good: rankedMatches.filter((m) => m.tier === "good").length,
      fair: rankedMatches.filter((m) => m.tier === "fair" || (m.tier as any) === "other").length,
    };

    const tr = targetRequest as IRequest & { schedule?: string };
    const requestSummary = {
      _id: tr._id,
      subject: tr.subject,
      level: tr.level,
      curriculum: tr.curriculum,
      teachingMode: tr.teachingMode,
      city: tr.city,
      countryCode: tr.countryCode,
      budget: tr.budget,
      pricingUnit: tr.pricingUnit,
      currency: tr.currency,
      schedule: tr.schedule,
      student: tr.student ? { name: (tr.student as unknown as { name?: string }).name || "Student" } : undefined,
    };

    res.json({
      success: true,
      request: requestSummary,
      totalEligible: eligibleTutors.length,
      totalRanked: rankedMatches.length,
      tierSummary,
      matches: rankedMatches.slice(0, Number(limit) || 20),
    });
  } catch (err) {
    logger.error({ err }, "Error in simulateMatching");
    res.status(500).json({ success: false, message: "Failed to simulate matching." });
  }
};

