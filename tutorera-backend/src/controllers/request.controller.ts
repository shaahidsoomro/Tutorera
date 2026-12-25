import mongoose, { Types } from "mongoose";
import { randomUUID } from "crypto";
import { reserveOffer, releaseFailedOfferReservation } from "../services/offerReservation.service";
import { Response } from "express";
import { Request as ExpressRequest } from "express";
import { AuthRequest } from "../types";
import Request from "../models/Request.model";
import RequestStatusHistory from "../models/RequestStatusHistory.model";
import Bid from "../models/Bid.model";
import SchoolOffering from "../models/SchoolOffering.model";
import { checkSubjectEligibility } from "../services/subjectEligibility.service";
import { schoolOfferingIsActive } from "../services/schoolOfferingAvailability.service";
import Booking from "../models/Booking.model";
import User from "../models/User.model";
import { isFeatureEnabled } from "../services/featureFlag.service";
import ParentProfile from "../models/ParentProfile.model";
import { sendNotification } from "../utils/socket";
import { resolveMarketplaceFees, MarketplaceFeeQuote } from "../services/pricing.service";
import OfferNegotiation from "../models/OfferNegotiation.model";
import { containsContactInfo } from "../utils/contentFilter";
import { logAudit } from "../utils/logAudit";
import BookedSlot from "../models/BookedSlot.model";
import { isMarketplaceEligible, isHomeTuitionEligible } from "../services/tracking.service";
import sendEmail from "../utils/sendEmail";
import { bookingConfirmedEmail, bidAcceptedEmail, newBidEmail, directBookingRequestEmail, directBookingAcceptedEmail, directBookingDeclinedEmail, adminNewTuitionRequestEmail } from "../utils/emailTemplates";
import { convertToPKR } from "../config/countries";
import { paymentProvider } from "../services/paymentProvider.service";
import AbandonedJourney from "../models/AbandonedJourney.model";
import { MatchingService } from "../services/matching.service";
import { syncStudentTutorRelationship } from "../services/relationship.service";
import { computeAndStoreTutorResponseTime } from "../services/tutorStats.service";
import { classifyRequestLoss } from "../services/requestLoss.service";
import { getStudentReputation } from "../services/studentReputation.service";
import { assertAcceptanceAvailable, assertMarketFeature, resolveMarket } from "../services/market.service";
import { isValidIanaTimezone, zonedDateTimeToUtc } from "../utils/timezone";
import { convertAmount } from "../services/exchangeRate.service";
import { releaseExpiredPaymentHold } from "../services/requestLifecycle.service";
import { assertParentBookingPolicy } from "../services/parentBookingPolicy.service";
import { LEGAL_CONFIG } from "../config/legal";
import {
  MARKETPLACE_REQUEST_EXPIRY_DAYS,
  MAX_REQUEST_EXTENSIONS,
  REQUEST_EXTENSION_DAYS,
} from "../config/marketplace";

import { IN_PERSON_TEACHING_MODE_VALUES, isInPersonTeachingMode } from "../utils/teachingMode";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Informational quote only; acceptance recalculates and freezes the policy. */
export const previewOfferFees = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(400).json({ success: false, message: "Invalid request." }); return; }
  const amount = req.body?.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) {
    res.status(422).json({ success: false, message: "Enter a valid offer amount." }); return;
  }
  const request = await Request.findById(req.params.id).select("countryCode currency status expiresAt isDirect targetTutor allowCounterOffers budget").lean();
  if (!request || (request.isDirect && String(request.targetTutor) !== String(req.user?._id))) { res.status(404).json({ success: false, message: "Request not found." }); return; }
  if (!["open", "published", "receiving_offers", "negotiating"].includes(request.status) || (request.expiresAt && request.expiresAt <= new Date())) {
    res.status(409).json({ success: false, message: "This request is not accepting offers." }); return;
  }
  if (request.allowCounterOffers === false && amount !== request.budget) { res.status(422).json({ success: false, message: "This request only accepts the proposed rate." }); return; }
  if (!request.currency || !/^[A-Z]{3}$/.test(request.currency) || !request.countryCode) { res.status(409).json({ success: false, code: "QUOTE_CURRENCY_UNAVAILABLE", message: "A fee preview is unavailable until the request market and currency are confirmed." }); return; }
  try {
    const quote = await resolveMarketplaceFees(amount, request.countryCode, request.currency);
    res.json({ success: true, quote: { currency: request.currency, subtotal: quote.subtotal, tutorFee: quote.tutorFee, tax: quote.tax, tutorNet: quote.tutorNet } });
  } catch (error) {
    const err = error as { statusCode?: number; code?: string; message?: string };
    res.status(err.statusCode || 500).json({
      success: false,
      code: err.statusCode ? err.code : undefined,
      message: err.statusCode ? err.message : "Fee preview is unavailable.",
    });
  }
};

// @desc    Create tuition request
// @route   POST /api/requests
// @access  Private (student)
export const createRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await User.findById(req.user?._id);
  if (!user) {
    res.status(404).json({ success: false, message: "User not found." });
    return;
  }

  const market = await resolveMarket(req.body.countryCode || user.countryCode || "PK");
  if (!market || !market.isActive || !market.studentRegistration) {
    res.status(422).json({ success: false, code: "MARKET_UNAVAILABLE", message: "Tuition requests are not available in the selected market." });
    return;
  }
  try { await assertMarketFeature(market.countryCode, "requests"); } catch (error: any) {
    res.status(error.statusCode || 422).json({ success: false, code: error.code, message: error.message }); return;
  }
  if (req.body.teachingMode === "online" && !market.onlineEnabled) {
    res.status(422).json({ success: false, code: "ONLINE_TUITION_UNAVAILABLE", message: "Online tuition is not available in the selected market." });
    return;
  }
  if (["in-person", "both"].includes(req.body.teachingMode) && !market.homeTuitionEnabled) {
    res.status(422).json({ success: false, code: "HOME_TUITION_UNAVAILABLE", message: "Home tuition is not available in the selected market." });
    return;
  }

  // ── Create request ──
  const now = new Date();
  const expiresAt = new Date(now.getTime() + MARKETPLACE_REQUEST_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
  const scheduleTimezone = isValidIanaTimezone(req.body.timezone) ? req.body.timezone : market.timezone;
  let scheduledStartAt: Date | undefined;
  let scheduledEndAt: Date | undefined;
  if (req.body.selectedDate && req.body.selectedStartTime) {
    try {
      scheduledStartAt = zonedDateTimeToUtc(req.body.selectedDate, req.body.selectedStartTime, scheduleTimezone);
      if (req.body.selectedEndTime) scheduledEndAt = zonedDateTimeToUtc(req.body.selectedDate, req.body.selectedEndTime, scheduleTimezone);
    } catch { res.status(422).json({ success: false, message: "Please provide a valid IANA timezone and local lesson time." }); return; }
  }
  const createData = { ...req.body };
  if (createData.schoolOfferingId) {
    const offering = await SchoolOffering.findOne({ _id: createData.schoolOfferingId, status: "active" }).lean();
    if (!offering) { res.status(422).json({ success: false, code: "SCHOOL_OFFERING_UNAVAILABLE", message: "This school subject is unavailable. Select an active offering." }); return; }
    Object.assign(createData, { subject: offering.subject, level: offering.approvalLevel, curriculum: offering.boardName, classGrade: offering.classLevel || "", schoolBoard: offering.boardName, schoolQualification: offering.qualificationName, schoolClass: offering.classLevel || "", schoolSubject: offering.subjectDisplay });
  }
  const request = await Request.create({
    student: req.user?._id,
    ...createData,
    ...(createData.learner && req.user?.role === "parent" ? { parent: req.user._id } : {}),
    countryCode: market.countryCode,
    countryName: market.countryName,
    currency: market.currency,
    timezone: scheduleTimezone,
    scheduleTimezone,
    scheduledStartAt,
    scheduledEndAt,
    status: req.body.status || "open",
    publishedAt: now,
    expiresAt,
    extensionCount: 0,
    maxExtensions: MAX_REQUEST_EXTENSIONS,
  });
  await AbandonedJourney.updateMany(
    { user: req.user?._id, type: "student_request", completedAt: { $exists: false } },
    { $set: { completedAt: new Date() } }
  );

  // Progressive Tiered Notification Dispatch via Smart Matching Engine
  const { notifiedCount, tier1Count } = await MatchingService.dispatchProgressiveNotifications(request, req.app.get("io"));
  await logAudit({
    action: "tuition_request_published",
    actor: req.user?.name,
    actorId: req.user?._id?.toString(),
    entity: "Request",
    targetId: request.id,
    metadata: {
      subject: request.subject,
      level: request.level,
      teachingMode: request.teachingMode,
      currency: request.currency,
      countryCode: request.countryCode,
      notifiedTutors: notifiedCount,
      tier1Matches: tier1Count,
    },
  });

  try {
    const { amountPKR } = convertToPKR(request.budget, request.currency);
    const adminAlert = adminNewTuitionRequestEmail({
      studentName: user.name || req.user?.name || "Student",
      studentEmail: user.email || req.user?.email || "",
      studentPhone: user.phone || req.user?.phone,
      subject: request.subject,
      level: request.level,
      teachingMode: request.teachingMode,
      countryName: request.countryName,
      countryCode: request.countryCode,
      city: request.city,
      area: request.area,
      budget: request.budget,
      currency: request.currency || "PKR",
      budgetPKR: amountPKR,
      pricingUnit: request.pricingUnit || "hour",
      schedule: request.schedule,
      description: request.description || request.learningObjectives,
      curriculum: request.curriculum,
    });
    await sendEmail({ to: LEGAL_CONFIG.PLATFORM_SUPER_ADMIN_EMAIL, subject: adminAlert.subject, html: adminAlert.html });
  } catch (alertErr) {
    console.error("Failed to send admin tuition request alert email:", alertErr);
  }

  res.status(201).json({ success: true, message: "Request created", request });
};

// @desc    Save private in-progress tuition request for abandoned-request recovery emails
// @route   POST /api/requests/draft
// @access  Private (student)
export const saveRequestDraftProgress = async (req: AuthRequest, res: Response): Promise<void> => {
  const allowed = [
    "subject", "level", "description", "budget", "teachingMode", "city", "schedule",
    "pricingUnit", "classGrade", "curriculum", "examType", "preferredDays", "preferredStartTime",
    "sessionDurationMinutes", "sessionsPerWeek", "expectedStartDate",
    "tutorId", "tutorName", "selectedDate", "selectedStartTime", "selectedEndTime",
  ];
  const type = req.body?.type === "direct_booking" ? "direct_booking" : "student_request";
  const data = Object.fromEntries(
    allowed
      .filter((key) => req.body?.[key] !== undefined && req.body?.[key] !== "")
      .map((key) => [key, req.body[key]])
  );

  if (Object.keys(data).length === 0) {
    res.status(200).json({ success: true, tracked: false });
    return;
  }

  const journey = await AbandonedJourney.findOneAndUpdate(
    { user: req.user?._id, type, completedAt: { $exists: false } },
    { $set: { data }, $setOnInsert: { user: req.user?._id, type, remindersSent: [] } },
    { new: true, upsert: true }
  );

  res.status(200).json({ success: true, tracked: true, journeyId: journey._id });
};

// @desc    Get SEO facet availability for active, public tuition demand
// @route   GET /api/requests/seo-facets
// @access  Public
export const getRequestSeoFacets = async (
  _req: AuthRequest,
  res: Response
): Promise<void> => {
  const match = {
    status: { $in: ["open", "published", "receiving_offers", "negotiating"] },
    isDirect: { $ne: true },
    expiresAt: { $gt: new Date() },
    countryCode: { $nin: [null, ""] },
    city: { $nin: [null, ""] },
  };

  const [result] = await Request.aggregate([
    { $match: match },
    {
      $facet: {
        citySubjects: [
          { $group: { _id: { countryCode: "$countryCode", city: "$city", subject: "$subject" }, count: { $sum: 1 } } },
        ],
        cityLevels: [
          { $group: { _id: { countryCode: "$countryCode", city: "$city", level: "$level" }, count: { $sum: 1 } } },
        ],
        cityCurriculaSubjects: [
          { $match: { curriculum: { $nin: [null, ""] }, subject: { $nin: [null, ""] } } },
          { $group: { _id: { countryCode: "$countryCode", city: "$city", curriculum: "$curriculum", subject: "$subject" }, count: { $sum: 1 } } },
        ],
      },
    },
  ]);

  res.status(200).json({ success: true, ...result });
};

// @desc    Get all open requests (visible to all users; tutors also get their own bid overlay)
// @route   GET /api/requests
// @access  Public (optionalAuth)
export const getAllRequests = async (req: AuthRequest, res: Response): Promise<void> => {
  const { subject, level, city, country, teachingMode, currency, page = "1", limit = "12" } = req.query;
  const filter: Record<string, unknown> = {
    status: { $in: ["open", "published", "receiving_offers", "negotiating"] },
    isDirect: { $ne: true },
    expiresAt: { $gt: new Date() },
  };

  if (subject) filter.subject = new RegExp(subject as string, "i");
  if (level) filter.level = level;
  if (city) filter.city = new RegExp(city as string, "i");
  if (country) filter.countryCode = (country as string).toUpperCase();
  if (teachingMode && teachingMode !== "all") {
    if (teachingMode === "online") {
      filter.teachingMode = { $in: ["online", "both"] };
    } else if (isInPersonTeachingMode(teachingMode)) {
      filter.teachingMode = { $in: [...IN_PERSON_TEACHING_MODE_VALUES, "both"] };
    } else {
      filter.teachingMode = teachingMode;
    }
  }
  if (currency) filter.currency = (currency as string).toUpperCase();

  if (req.user?.role === "tutor") {
    const TutorProfile = (await import("../models/TutorProfile.model")).default;
    const profile = await TutorProfile.findOne({ user: req.user._id }).select("subjectEligibility schoolOfferingIds").lean();
    const offerings = profile ? await SchoolOffering.find({ _id: { $in: profile.schoolOfferingIds || [] }, status: "active" }).select("subject approvalLevel").lean() : [];
    const allowed = offerings.filter(item => profile && checkSubjectEligibility(profile, item.subject, item.approvalLevel).eligible).map(item => item._id);
    filter.$and = [...((filter.$and as Record<string, unknown>[]) || []), { $or: [{ schoolOfferingId: { $exists: false } }, { schoolOfferingId: null }, { schoolOfferingId: "" }, { schoolOfferingId: { $in: allowed } }] }];
  }

  const pageNum = Math.max(1, parseInt(page as string) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit as string) || 12));
  const skip = (pageNum - 1) * limitNum;

  const total = await Request.countDocuments(filter);
  const requests = await Request.find(filter)
    .populate("student", "name city countryName countryCode avatar")
    .sort("-createdAt")
    .skip(skip)
    .limit(limitNum);

  const isTutor = req.user?.role === "tutor";

  const enriched = await Promise.all(
    requests.map(async (request) => {
      const obj = request.toObject();
      const offersCount = await Bid.countDocuments({ request: request._id, status: { $nin: ["withdrawn", "rejected"] } });

      // Redact student identity for non-tutors and unauthenticated users
      const rawName: string = (obj.student as any)?.name || "Student";
      const nameParts = rawName.trim().split(" ");
      const redactedName = nameParts.length > 1
        ? `${nameParts[0]} ${nameParts[1].charAt(0)}.`
        : nameParts[0] || "Verified Student";
      const studentCity: string = (obj.student as any)?.city || obj.city || "";
      const studentCountry: string = (obj.student as any)?.countryName || obj.countryName || "";

      const studentField = isTutor
        ? obj.student
        : { name: redactedName, city: studentCity, countryName: studentCountry, displayTitle: `${redactedName} in ${studentCity || studentCountry || "Online"}` };

      const base = { ...obj, student: studentField, offersCount };

      if (isTutor) {
        const bid = await Bid.findOne({ request: request._id, tutor: req.user?._id })
          .select("amount currency status expiresAt pricingUnit createdAt").lean();
        return { ...base, bid };
      }

      return base;
    })
  );

  res.status(200).json({ success: true, total, page: pageNum, requests: enriched });
};

// @desc    Get my requests (student)
// @route   GET /api/requests/my
// @access  Private (student)
export const getMyRequests = async (req: AuthRequest, res: Response): Promise<void> => {
  const requests = await Request.find({ student: req.user?._id }).sort("-createdAt");
  const now = Date.now();
  const enriched = await Promise.all(
    requests.map(async (r) => {
      const obj = r.toObject();
      const offersCount = await Bid.countDocuments({ request: r._id, status: { $nin: ["withdrawn", "rejected"] } });
      const isExpired = obj.status === "expired" || Boolean(obj.expiresAt && new Date(obj.expiresAt).getTime() <= now);
      const canExtend =
        ["open", "published", "receiving_offers"].includes(obj.status) &&
        Boolean(obj.expiresAt && new Date(obj.expiresAt).getTime() > now) &&
        (obj.extensionCount || 0) < (obj.maxExtensions || MAX_REQUEST_EXTENSIONS);
      const canRepost = obj.status === "expired" || obj.status === "cancelled" || Boolean(obj.expiresAt && new Date(obj.expiresAt).getTime() <= now);
      const secondsRemaining = obj.expiresAt ? Math.max(0, Math.floor((new Date(obj.expiresAt).getTime() - now) / 1000)) : 0;
      return {
        ...obj,
        offersCount,
        isExpired,
        canExtend,
        canRepost,
        secondsRemaining,
      };
    })
  );
  res.status(200).json({ success: true, requests: enriched });
};

// @desc    Cancel request
// @route   PATCH /api/requests/:id/cancel
// @access  Private (student)
const CANCELLABLE_REQUEST_STATES = ["draft", "open", "published", "receiving_offers", "negotiating", "awaiting_payment"] as const;

// A student may withdraw an unpaid request or checkout, but cannot silently
// cancel an already paid lesson by changing a Request row.
async function cancelUnpaidRequest(req: AuthRequest, res: Response, source: string): Promise<void> {
  const request = await Request.findOne({ _id: req.params.id, student: req.user?._id });
  if (!request) { res.status(404).json({ success: false, message: "Request not found." }); return; }
  if (!(CANCELLABLE_REQUEST_STATES as readonly string[]).includes(request.status)) {
    res.status(409).json({ success: false, code: "REQUEST_NOT_CANCELLABLE", message: "This request can no longer be cancelled. Review any confirmed booking separately." });
    return;
  }
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const current = await Request.findOne({ _id: request._id, student: req.user?._id, status: { $in: CANCELLABLE_REQUEST_STATES } }).session(session);
      if (!current) throw Object.assign(new Error("This request changed. Refresh and try again."), { statusCode: 409, code: "REQUEST_CHANGED" });
      const activePayment = await Bid.exists({ request: current._id, status: "payment_pending", $or: [{ paymentOutcomeUnknown: true }, { checkoutStartedAt: { $exists: true } }] }).session(session);
      if (activePayment) throw Object.assign(new Error("A payment is being processed or needs review. Contact support before cancelling."), { statusCode: 409, code: "PAYMENT_RECONCILIATION_REQUIRED" });
      const changed = await Request.updateOne({ _id: current._id, status: current.status }, { $set: { status: "cancelled" } }, { session });
      if (!changed.matchedCount) throw Object.assign(new Error("This request changed. Refresh and try again."), { statusCode: 409, code: "REQUEST_CHANGED" });
      await Bid.updateMany({ request: current._id, status: { $in: ["payment_pending", "pending", "submitted", "viewed", "countered"] } }, { $set: { status: "withdrawn" }, $unset: { paymentPendingExpiresAt: "", paymentReservationId: "", paymentOutcomeUnknown: "" } }, { session });
      await Booking.updateMany({ request: current._id, paymentStatus: "pending", status: "upcoming" }, { $set: { status: "cancelled", cancelReason: "Student cancelled before payment" } }, { session });
    });
  } catch (error: any) {
    res.status(error?.statusCode || 500).json({ success: false, code: error?.code, message: error?.statusCode ? error.message : "Unable to cancel this request. Please try again." }); return;
  } finally { await session.endSession(); }
  await classifyRequestLoss({ requestId: request._id, explicitReason: "student_cancelled",
    detail: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined,
    signals: { source } });
  await logAudit({ action: "unpaid_tuition_request_cancelled", actor: req.user?.name || "Student",
    actorId: req.user?._id?.toString(), entity: "Request", targetId: request._id.toString(),
    metadata: { source, pendingPaymentsRevoked: true } });
  res.status(200).json({ success: true, message: "Unpaid tuition request cancelled." });
}

export const cancelRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  await cancelUnpaidRequest(req, res, "student_cancel_request");
};

// @desc    Place a bid on a request
// @route   POST /api/requests/:id/bids
// @access  Private (tutor)
export const placeBid = async (req: AuthRequest, res: Response): Promise<void> => {
  const TutorProfile = (await import("../models/TutorProfile.model")).default;
  const tutorProfile = await TutorProfile.findOne({ user: req.user?._id });
  if (!tutorProfile || !isMarketplaceEligible(tutorProfile)) {
    res.status(403).json({
      success: false,
      code: "TUTOR_NOT_APPROVED",
      message: "Your profile must be fully verified before you can send offers.",
    });
    return;
  }

  const requested = await Request.findById(req.params.id).select("student subject level schoolOfferingId teachingMode city countryCode countryName currency status budget pricingUnit allowCounterOffers isDirect targetTutor preferredTutorCountries isWorldwideEligible expiresAt");
  if (!requested) {
    res.status(404).json({ success: false, message: "Request not found." });
    return;
  }
  if (!(await schoolOfferingIsActive(requested.schoolOfferingId))) { res.status(409).json({ success: false, code: "SCHOOL_OFFERING_UNAVAILABLE", message: "This school offering is no longer available." }); return; }
  if (requested.schoolOfferingId && !(tutorProfile.schoolOfferingIds || []).includes(requested.schoolOfferingId)) { res.status(403).json({ success: false, code: "SCHOOL_OFFERING_NOT_SELECTED", message: "Select this board, qualification and subject in your teaching preferences." }); return; }
  const subjectApproval = checkSubjectEligibility(tutorProfile, requested.subject, requested.level);
  if (!subjectApproval.eligible) { res.status(403).json({ success: false, code: "SUBJECT_NOT_APPROVED", message: subjectApproval.message }); return; }
  try { await assertMarketFeature(requested.countryCode, "offers"); } catch (error: any) {
    res.status(error.statusCode || 422).json({ success: false, code: error.code, message: error.message }); return;
  }

  if (!isHomeTuitionEligible(tutorProfile) && requested.teachingMode === "in-person") {
    res.status(403).json({
      success: false,
      code: "HOME_TUITION_POLICE_REQUIRED",
      message: "Home tuition requests require an approved background and safety verification. Please submit the required local safety document to offer in-person tuition.",
    });
    return;
  }
  if (requested.status === "expired" || (requested.expiresAt && requested.expiresAt.getTime() <= Date.now())) {
    res.status(410).json({
      success: false,
      code: "REQUEST_EXPIRED",
      message: "This tuition request has expired and is no longer accepting tutor offers.",
    });
    return;
  }
  if (!["open", "published", "receiving_offers", "negotiating"].includes(requested.status)) {
    res.status(400).json({ success: false, message: "Request is not accepting offers" });
    return;
  }
  
  // Online tutoring uses standard identity, education and demo verification.
  // Home tuition additionally requires the market's approved safety verification.
  if (requested.teachingMode === "in-person") {
    if (tutorProfile.policeVerificationStatus !== "approved") {
      res.status(403).json({
        success: false,
        code: "POLICE_VERIFICATION_REQUIRED",
        message: "Home tuition requests require an approved Police Verification Report. Please submit your police clearance certificate to offer in-person tuition.",
      });
      return;
    }
  }

  const subjectMatches = tutorProfile.subjects.some(subject => subject.toLowerCase() === requested.subject.toLowerCase());
  const levelMatches = tutorProfile.levels.includes(requested.level as any);
  const modeMatches = tutorProfile.teachingMode === "both" || requested.teachingMode === "both" || tutorProfile.teachingMode === requested.teachingMode;
  
  // Dual location matching model:
  // - Online tutoring: Borderless worldwide matching (unless student specified country preferences).
  // - In-Person / Home tuition: Strictly matches tutors in the same country and city/service area.
  let locationMatches = false;
  if (requested.teachingMode === "online" || tutorProfile.teachingMode === "online") {
    if (requested.preferredTutorCountries && requested.preferredTutorCountries.length > 0) {
      locationMatches = requested.preferredTutorCountries.includes(tutorProfile.countryCode || "PK");
    } else {
      locationMatches = true; // Borderless
    }
  } else {
    // In-person / home tuition
    const countryMatch = !requested.countryCode || (tutorProfile.countryCode || "PK") === requested.countryCode;
    const cityMatch = !requested.city || Boolean(tutorProfile.city && tutorProfile.city.toLowerCase() === requested.city.toLowerCase());
    locationMatches = Boolean(countryMatch && cityMatch);
  }

  if (!subjectMatches || !levelMatches || !modeMatches || !locationMatches) {
    res.status(403).json({ success: false, code: "OFFER_NOT_RELEVANT", message: "This request does not match your approved subject, level, mode, or service location." });
    return;
  }

  const currency = requested.currency || "PKR";
  if (!requested.allowCounterOffers && req.body.amount !== requested.budget) {
    res.status(409).json({ success: false, code: "COUNTERS_DISABLED", message: `This request only accepts the proposed rate of ${currency} ${requested.budget.toLocaleString()}.` });
    return;
  }

  const request = requested;
  if (!request || request.status === "expired" || (request.expiresAt && request.expiresAt.getTime() <= Date.now())) {
    res.status(410).json({
      success: false,
      code: "REQUEST_EXPIRED",
      message: "This tuition request has expired and is no longer accepting tutor offers.",
    });
    return;
  }
  if (!["open", "published", "receiving_offers", "negotiating"].includes(request.status)) {
    res.status(400).json({ success: false, message: "Request is not accepting offers" });
    return;
  }

  // Block bidding on direct requests not targeted at this tutor
  if (request.isDirect && request.targetTutor?.toString() !== req.user?._id?.toString()) {
    res.status(403).json({ success: false, message: "This is a private booking request." });
    return;
  }

  // Check if tutor already bid
  const existingBid = await Bid.findOne({ request: req.params.id, tutor: req.user?._id });
  if (existingBid) {
    res.status(400).json({ success: false, message: "You already sent an offer for this request" });
    return;
  }

  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const offersToday = await Bid.countDocuments({ tutor: req.user?._id, createdAt: { $gte: dayStart } });
  if (offersToday >= 25) { res.status(429).json({ success: false, code: "DAILY_OFFER_LIMIT", message: "You have reached today's offer limit. Try again tomorrow." }); return; }
  const normalizedMessage = String(req.body.message || "").trim().toLowerCase();
  if (normalizedMessage) {
    const recent = await Bid.find({ tutor: req.user?._id, createdAt: { $gte: dayStart } }).select("message").lean();
    if (recent.filter(item => item.message.trim().toLowerCase() === normalizedMessage).length >= 5) { res.status(429).json({ success: false, code: "DUPLICATE_OFFER_CONTENT", message: "Please personalize your offer for this student instead of repeating the same message." }); return; }
  }

  const moderationReasons = [containsContactInfo(req.body.message || "") ? "external_contact" : "", req.body.amount < request.budget * 0.35 || req.body.amount > request.budget * 3 ? "unusual_price" : ""].filter(Boolean);
  const bid = await Bid.create({
    request: new Types.ObjectId(req.params.id as string),
    tutor: req.user?._id,
    amount: req.body.amount,
    currency: request.currency || tutorProfile.currency || "PKR",
    originalAmount: req.body.amount,
    originalCurrency: request.currency || tutorProfile.currency || "PKR",
    convertedRequestAmount: req.body.amount,
    exchangeRate: 1,
    message: req.body.message,
    availability: req.body.availability,
    initialStudentRate: request.budget,
    pricingUnit: request.pricingUnit,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    flaggedForModeration: moderationReasons.length > 0,
    moderationReasons,
  });

  await OfferNegotiation.create({
    offer: bid._id,
    senderUser: req.user?._id,
    senderRole: "tutor",
    amount: bid.amount,
    currency: bid.currency,
    message: bid.message,
    sequenceNumber: 1,
    expiresAt: bid.expiresAt,
    flaggedForModeration: containsContactInfo(bid.message),
  });

  await logAudit({
    action: "offer_created",
    actor: req.user?.name,
    actorId: req.user?._id?.toString(),
    entity: "Bid",
    targetId: bid.id,
    metadata: {
      requestId: request.id,
      amount: bid.amount,
      currency: bid.currency,
      pricingUnit: bid.pricingUnit,
      flaggedForModeration: containsContactInfo(bid.message),
    },
  });

  await Request.updateOne({ _id: request._id, status: { $in: ["open", "published"] } }, { status: "receiving_offers" });
  computeAndStoreTutorResponseTime(req.user?._id?.toString() || "").catch(() => {});

  // Notify student
  const io = req.app.get("io");
  await sendNotification(io, request.student.toString(), {
    title: "📬 New Tutor Offer",
    message: `A verified tutor sent an offer of ${currency} ${req.body.amount.toLocaleString()} on your tuition request.`,
    type: "bid",
    link: "/dashboard",
  });

  try {
    const studentUser = await User.findById(request.student).select("name email");
    if (studentUser) {
      const { subject, html } = newBidEmail(studentUser.name, req.body.amount);
      await sendEmail({ to: studentUser.email, subject, html });
    }
  } catch (err) {
    console.error("Failed to send new bid email:", err);
  }

  res.status(201).json({ success: true, message: "Offer sent successfully", bid });
};

// @desc    Get all bids for a request
// @route   GET /api/requests/:id/bids
// @access  Private (student who owns the request)
export const getBidsForRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const request = await Request.findOne({ _id: req.params.id, student: req.user?._id });
  if (!request) {
    res.status(404).json({ success: false, message: "Request not found" });
    return;
  }

  const bids = await Bid.find({ request: req.params.id })
    .populate("tutor", "name avatar city")
    .sort("-createdAt");

  res.status(200).json({ success: true, total: bids.length, bids });
};

// @desc    Get a single request with its offers (student's own request)
// @route   GET /api/requests/:id
// @access  Private (student/parent — own request; tutor — any open request)
export const getRequestById = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?._id;
  const role = req.user?.role;
  const isTutor = role === "tutor";

  const query = isTutor
    ? { _id: req.params.id, status: { $in: ["open", "published", "receiving_offers", "negotiating"] } }
    : { _id: req.params.id, student: userId };

  const request = await Request.findOne(query as any).populate("student", "name avatar");
  if (!request) {
    res.status(404).json({ success: false, message: "Request not found." });
    return;
  }

  const now = Date.now();
  const obj = request.toObject();
  const offersCount = await Bid.countDocuments({ request: request._id, status: { $nin: ["withdrawn", "rejected"] } });

  let bids: unknown[] = [];
  if (!isTutor) {
    bids = await Bid.find({ request: request._id })
      .populate({
        path: "tutor",
        select: "name avatar city",
        populate: {
          path: "tutorProfile",
          model: "TutorProfile",
          select: "averageRating totalReviews experience degreeVerificationStatus cnicVerificationStatus demoVideoStatus policeVerificationStatus homeTuitionEligible videoIntro badges",
          foreignField: "user",
          localField: "_id",
        } as any,
      })
      .sort("-createdAt");
  } else {
    const tutorBid = await Bid.findOne({ request: request._id, tutor: userId });
    if (tutorBid) bids = [tutorBid];
  }

  // Tutors browsing a request should see the student's reliability tier so they
  // can gauge booking risk before committing to a competitive bid.
  let studentReputation = undefined;
  if (isTutor) {
    try {
      studentReputation = await getStudentReputation(request.student as Types.ObjectId);
    } catch { /* non-critical — reputation unavailable, continue */ }
  }

  const enriched = {
    ...obj,
    offersCount,
    isExpired: obj.status === "expired" || Boolean(obj.expiresAt && new Date(obj.expiresAt).getTime() <= now),
    canExtend: ["open", "published", "receiving_offers"].includes(obj.status) && Boolean(obj.expiresAt) && new Date(obj.expiresAt!).getTime() > now,
    canRepost: obj.status === "expired" || obj.status === "cancelled",
    secondsRemaining: obj.expiresAt ? Math.max(0, Math.floor((new Date(obj.expiresAt).getTime() - now) / 1000)) : 0,
    bids,
    ...(studentReputation ? { studentReputation } : {}),
  };

  res.status(200).json({ success: true, request: enriched });
};

// Centralize expiry and revocation with the scheduled lifecycle worker.
export { releaseExpiredPaymentHold } from "../services/requestLifecycle.service";

const PAYMENT_HOLD_MINUTES = 30;

function bookingTransitionError(code: string, message: string) {
  return Object.assign(new Error(message), { code, statusCode: 409 });
}

// Reserve scheduled teaching time for *every* paid booking, whether the tutor
// was chosen from marketplace bids or through a direct request. A request with
// an unscheduled textual preference cannot reserve a specific interval; the
// eventual scheduling flow must call this same guard when the time is agreed.
// Serialize claims with a tutor-document write conflict inside the surrounding
// MongoDB transaction, so concurrent check-then-insert operations cannot both
// observe a free interval. Adjacent sessions (end === start) remain valid.
async function lockConfirmedTeachingSlot(booking: any, request: any, session: mongoose.ClientSession): Promise<void> {
  const hasScheduleData = !!(
    request?.selectedDate || request?.selectedStartTime || request?.selectedEndTime ||
    request?.scheduledStartAt || request?.scheduledEndAt
  );
  if (!hasScheduleData) return;

  const startAt = request?.scheduledStartAt ? new Date(request.scheduledStartAt) : null;
  const endAt = request?.scheduledEndAt ? new Date(request.scheduledEndAt) : null;
  if (!startAt || !endAt || !Number.isFinite(startAt.getTime()) || !Number.isFinite(endAt.getTime()) || endAt <= startAt) {
    throw bookingTransitionError("INVALID_SCHEDULE", "A valid start and end time with a timezone must be agreed before booking this lesson.");
  }
  // Local fields are only descriptive / backward-compatible. UTC intervals
  // are the sole canonical source for overlap and concurrency checks.
  const hasCompleteLocalTime = !!(request.selectedDate && request.selectedStartTime && request.selectedEndTime);
  const dateKey = hasCompleteLocalTime ? request.selectedDate : startAt.toISOString().slice(0, 10);
  const startTime = hasCompleteLocalTime ? request.selectedStartTime : startAt.toISOString().slice(11, 16);
  const endTime = hasCompleteLocalTime ? request.selectedEndTime : endAt.toISOString().slice(11, 16);
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime())) {
    throw bookingTransitionError("INVALID_SCHEDULE", "The selected lesson date is invalid.");
  }

  const previous = await BookedSlot.findOne({ booking: booking._id }).session(session);
  if (previous) {
    if (previous.startAt?.getTime() !== startAt.getTime() || previous.endAt?.getTime() !== endAt.getTime()) {
      throw bookingTransitionError("BOOKING_SLOT_CHANGED", "An existing lesson reservation does not match the booked interval.");
    }
    return;
  }

  // Intentionally use the raw collection: this is a contention-only write,
  // not user profile data. Every claimant for this tutor writes the same doc.
  const lock = await User.collection.updateOne(
    { _id: booking.tutor },
    { $inc: { bookingSlotLockVersion: 1 } },
    { session }
  );
  if (lock.matchedCount !== 1) throw bookingTransitionError("TUTOR_NOT_FOUND", "Tutor is not available for booking.");

  const overlap = await BookedSlot.findOne({
    tutor: booking.tutor,
    $or: [
      { startAt: { $lt: endAt }, endAt: { $gt: startAt } },
      // Legacy rows may only contain local date and HH:mm times. Block a
      // partial overlap on that same local date instead of treating old data
      // as unconstrained. These rows need a separate timezone-aware backfill.
      { startAt: { $exists: false }, date,
        startTime: { $lt: endTime }, endTime: { $gt: startTime } },
    ],
  }).session(session);
  if (overlap) {
    throw bookingTransitionError("BOOKING_SLOT_TAKEN", "This tutor already has a confirmed lesson overlapping the requested time; payment needs reconciliation.");
  }

  await BookedSlot.create([{
    tutor: booking.tutor, student: booking.student, booking: booking._id,
    date, startTime, endTime,
    timezone: hasCompleteLocalTime ? (request.scheduleTimezone || request.timezone || "UTC") : "UTC",
    startAt, endAt,
  }], { session });
}

// Used only after a signed and amount-matched gateway settlement. Transaction
// guarantees request/bid/booking and teaching slot agree, or none change.
export async function confirmExistingBookingPayment(bookingId: string): Promise<{ confirmed: boolean; alreadyConfirmed: boolean }> {
  const session = await mongoose.startSession();
  let alreadyConfirmed = false;
  try {
    await session.withTransaction(async () => {
      const booking = await Booking.findById(bookingId).session(session);
      if (!booking) throw bookingTransitionError("BOOKING_NOT_FOUND", "Payment relates to an unknown booking.");
      if (booking.paymentStatus === "confirmed") {
        if (booking.status === "cancelled") throw bookingTransitionError("BOOKING_NOT_PAYABLE", "This confirmed payment belongs to a cancelled booking.");
        alreadyConfirmed = true; return;
      }
      if (booking.status !== "upcoming" || !["pending", "received", "failed"].includes(booking.paymentStatus)) {
        throw bookingTransitionError("BOOKING_NOT_PAYABLE", "The booking is no longer payable.");
      }
      const request = booking.request ? await Request.findById(booking.request).session(session) : null;
      if (request && booking.bid) {
        await assertParentBookingPolicy({
          student: booking.student, request: request._id, bid: booking.bid,
          amount: booking.studentTotal, currency: booking.currency || request.currency || "PKR",
          session, bookingId: booking._id,
        });
      }
      if (request?.isDirect) {
        const bid = await Bid.findOne({
          _id: booking.bid, request: request._id, status: "payment_pending",
          paymentPendingExpiresAt: { $gt: new Date() },
        }).session(session);
        if (!bid || request.status !== "awaiting_payment" || request.acceptedOffer?.toString() !== bid._id.toString()) {
          throw bookingTransitionError("BOOKING_HOLD_EXPIRED", "Direct booking reservation expired before payment was confirmed.");
        }
        await lockConfirmedTeachingSlot(booking, request, session);
        bid.status = "accepted"; bid.paymentPendingExpiresAt = undefined;
        request.status = "closed";
        await bid.save({ session });
        await request.save({ session });
      }
      booking.paymentStatus = "confirmed";
      booking.paymentConfirmedAt = new Date();
      booking.paymentNote = "Confirmed by signed and reconciled gateway webhook";
      await booking.save({ session });
      await syncStudentTutorRelationship(booking as any, session);
    });
  } finally { await session.endSession(); }
  return { confirmed: true, alreadyConfirmed };
}


// @desc    Accept an offer — reserves it and starts payment checkout.
//          The booking is NOT created here; it's created by
//          finalizeBidAcceptance once payment is confirmed via webhook.
// @route   PATCH /api/requests/:id/bids/:bidId/accept
// @access  Private (student or direct tutor)
export const initiateAcceptBid = async (req: AuthRequest, res: Response): Promise<void> => {
  const requestId = new Types.ObjectId(req.params.id as string);
  const bidId = new Types.ObjectId(req.params.bidId as string);

  await releaseExpiredPaymentHold(requestId);

  const request = await Request.findById(requestId);
  if (!request || !["open", "published", "receiving_offers", "negotiating"].includes(request.status)) {
    res.status(400).json({ success: false, message: "Request not available" });
    return;
  }
  try {
    await assertAcceptanceAvailable(request.countryCode);
  } catch (marketError: any) {
    res.status(marketError.statusCode || 409).json({ success: false, code: marketError.code, message: marketError.message, market: request.countryCode });
    return;
  }

  const bid = await Bid.findOne({
    _id: bidId,
    request: requestId,
    status: { $in: ["pending", "submitted", "viewed", "countered"] },
  });

  if (!bid) {
    res.status(404).json({ success: false, message: "Offer not found or does not belong to this request" });
    return;
  }

  if (bid.expiresAt && bid.expiresAt.getTime() <= Date.now()) {
    res.status(410).json({ success: false, message: "This offer has expired." });
    return;
  }

  const isOwner = request.student.toString() === req.user?._id?.toString();
  const isDirectTutorAccept = request.isDirect && bid.tutor.toString() === req.user?._id?.toString();
  if (!isOwner && !isDirectTutorAccept) {
    res.status(403).json({ success: false, message: "Not authorized to accept this offer" });
    return;
  }

  if (!(await schoolOfferingIsActive(request.schoolOfferingId))) { res.status(409).json({ success: false, code: "SCHOOL_OFFERING_UNAVAILABLE", message: "This school offering is no longer available." }); return; }
  const TutorProfileForAcceptance = (await import("../models/TutorProfile.model")).default;
  const acceptedTutorProfile = await TutorProfileForAcceptance.findOne({ user: bid.tutor }).select("subjectEligibility schoolOfferingIds").lean();
  const approvedSubject = acceptedTutorProfile ? checkSubjectEligibility(acceptedTutorProfile, request.subject, request.level) : { eligible: false, message: "Tutor profile not found." };
  if (!approvedSubject.eligible) { res.status(403).json({ success: false, code: "SUBJECT_NOT_APPROVED", message: approvedSubject.message }); return; }
  if (request.schoolOfferingId && !(acceptedTutorProfile?.schoolOfferingIds || []).includes(request.schoolOfferingId)) { res.status(403).json({ success: false, code: "SCHOOL_OFFERING_NOT_SELECTED", message: "The tutor no longer teaches this board and qualification." }); return; }

  // Tutor approval reserves the request only. Until the student pays,
  // the booking remains pending and no teaching slot is committed.
  // Keep a pending Booking row so the existing student dashboard can
  // launch /payments/booking/:id/checkout without a UI contract change.
  if (isDirectTutorAccept) {
    let feeQuote: MarketplaceFeeQuote;
    try { feeQuote = await resolveMarketplaceFees(bid.amount, request.countryCode || "PK", bid.currency || request.currency); }
    catch (err: any) { res.status(err?.statusCode || 422).json({ success: false, message: err.message || "Fee quote unavailable" }); return; }

    const session = await mongoose.startSession();
    let booking: any;
    try {
      await session.withTransaction(async () => {
        const locked = await Request.findOneAndUpdate(
          { _id: requestId, isDirect: true, targetTutor: bid.tutor, status: { $in: ["open", "published", "receiving_offers", "negotiating"] } },
          { $set: { status: "awaiting_payment", acceptedOffer: bid._id, finalAgreedRate: bid.amount } },
          { new: true, session }
        );
        if (!locked) throw Object.assign(new Error("Direct booking is no longer available."), { statusCode: 409 });
        const holdExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const paymentReservationId = randomUUID();
        const lockedBid = await Bid.findOneAndUpdate(
          { _id: bid._id, request: requestId, tutor: req.user?._id, status: { $in: ["pending", "submitted", "viewed", "countered"] } },
          { $set: { status: "payment_pending", paymentPendingExpiresAt: holdExpiresAt, paymentReservationId, feeQuote } },
          { new: true, session }
        );
        if (!lockedBid) throw Object.assign(new Error("Tutor offer was already accepted or is no longer available."), { statusCode: 409 });
        const previous = await Booking.countDocuments({ student: request.student, tutor: bid.tutor, paymentStatus: "confirmed" }).session(session);
        [booking] = await Booking.create([{
          student: request.student, tutor: bid.tutor, request: request._id, bid: bid._id,
          amount: bid.amount, finalAgreedRate: bid.amount,
          countryCode: request.countryCode, timezone: request.timezone,
          scheduleTimezone: request.scheduleTimezone || request.timezone,
          scheduledStartAt: request.scheduledStartAt, scheduledEndAt: request.scheduledEndAt,
          pricingUnit: bid.pricingUnit || "hour", sessionCount: 1, ...feeQuote,
          currency: bid.currency || request.currency,
          platformFee: feeQuote.tutorFee + feeQuote.tax, tutorPayout: feeQuote.tutorNet,
          schedule: request.schedule, teachingMode: request.teachingMode,
          isFirstSession: previous === 0,
          paymentStatus: "pending", paymentNote: "Tutor approved; awaiting student payment",
        }], { session });
      });
    } catch (error: any) {
      res.status(error?.statusCode || (error?.code === 11000 ? 409 : 500)).json({ success: false, message: error?.message || "Unable to reserve direct booking." });
      return;
    } finally {
      await session.endSession();
    }

    // Do not send a booked/paid confirmation before the gateway verifies money.
    await sendNotification(req.app.get("io"), request.student.toString(), {
      title: "Tutor approved your request",
      message: `The tutor approved ${request.subject}. Pay before the reservation expires to confirm your lesson.`,
      type: "booking", link: "/dashboard",
    });
    try {
      const student = await User.findById(request.student).select("name email");
      if (student) {
        const mail = directBookingAcceptedEmail(student.name, req.user?.name || "Your tutor", request.subject, request.selectedDate, request.selectedStartTime, request.selectedEndTime, { amount: feeQuote.studentTotal });
        await sendEmail({ to: student.email, subject: mail.subject, html: mail.html });
      }
    } catch (err) { console.error("[DirectBooking] Failed to send approval email:", err); }
    res.status(200).json({ success: true, message: "Tutor approved; payment is required before the booking and teaching slot are confirmed.", bookingId: booking._id, paymentPendingExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) });
    return;
  }

  // Quote and freeze the active admin fee policy before initiating checkout.
  // A later configuration edit must not alter the settled booking fee.
  let feeQuote: MarketplaceFeeQuote;
  try { feeQuote = await resolveMarketplaceFees(bid.amount, request.countryCode || "PK", bid.currency || request.currency); }
  catch (error: any) { res.status(error?.statusCode || 422).json({ success: false, message: error?.message || "Unable to calculate booking fees." }); return; }

  const checkoutStudent = await User.findById(request.student).select("name email phone");
  if (!checkoutStudent?.phone?.trim()) { res.status(422).json({ success: false, code: "PHONE_REQUIRED", message: "Add a contact phone number to your profile before starting payment." }); return; }

  try {
    await assertParentBookingPolicy({ student: request.student, request: request._id, bid: bid._id,
      amount: feeQuote.studentTotal, currency: bid.currency || request.currency || "PKR", queueApprovals: true });
  } catch (err: any) {
    res.status(err.statusCode || 409).json({ success: false, code: err.code || "PARENT_POLICY_BLOCKED", message: err.message });
    return;
  }

  let reservationId: string;
  try {
    const reserved = await reserveOffer(request._id as Types.ObjectId, bid, false, undefined, feeQuote, true);
    if (!reserved) throw new Error("Payment reservation was not created.");
    reservationId = reserved;
  } catch (error: any) { res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message || "Unable to reserve offer." }); return; }

  try {
    const student = checkoutStudent;
    const checkout = await paymentProvider.createCheckout({
      amount: feeQuote.studentTotal,
      currency: bid.currency || request.currency || "",
      marketCountryCode: request.countryCode,
      feeSnapshot: feeQuote,
      customerMobileNo: student.phone!,
      customerEmail: student?.email || "",
      basketId: `BID-${bid._id.toString()}`,
      bidId: bid._id.toString(),
      studentId: request.student.toString(),
      tutorId: bid.tutor.toString(),
      description: `TUTORERA offer acceptance ${bid._id.toString()}`,
      successUrl: `${process.env.CLIENT_URL}/dashboard?payment=success&bid=${bid._id}`,
      failureUrl: `${process.env.CLIENT_URL}/dashboard?payment=failed&bid=${bid._id}`,
      checkoutUrl: `${process.env.CLIENT_URL}/dashboard?payment=processing&bid=${bid._id}`,
    });

    const [held, selected] = await Promise.all([
      Bid.exists({ _id: bid._id, status: "payment_pending", paymentReservationId: reservationId }),
      Request.exists({ _id: request._id, status: "awaiting_payment", acceptedOffer: bid._id }),
    ]);
    if (!held || !selected) { res.status(409).json({ success: false, code: "PAYMENT_RESERVATION_CHANGED", message: "This payment reservation changed. Contact support before retrying." }); return; }

    res.status(200).json({
      success: true,
      message: "Redirecting to payment. Your offer will be confirmed once payment completes.",
      checkoutUrl: checkout.checkoutUrl,
    });
  } catch (err: any) {
    const knownPreDispatch = ["PHONE_REQUIRED", "PAYMENT_CURRENCY_REQUIRED", "RAPIDPAY_MARKET_OR_CURRENCY_UNSUPPORTED", "PAYMENT_GATEWAY_NOT_CONFIGURED", "INVALID_PAYMENT_AMOUNT"].includes(err?.code);
    if (knownPreDispatch) await releaseFailedOfferReservation(request._id as Types.ObjectId, bid._id as Types.ObjectId, reservationId);
    else await Bid.updateOne({ _id: bid._id, status: "payment_pending", paymentReservationId: reservationId }, { $set: { paymentOutcomeUnknown: true } });
    res.status(knownPreDispatch ? (err.statusCode || 422) : 503).json({ success: false, code: knownPreDispatch ? err.code : "PAYMENT_OUTCOME_UNKNOWN", message: knownPreDispatch ? err.message : "Payment status needs review before another attempt. Contact support." });
  }
};

// Called ONLY by the payment webhook (payment.controller.ts) once the
// authorized payment gateway confirms payment for a "BID-<id>" checkout. Runs the same
// transactional booking-creation logic the old acceptBid used to run
// synchronously — atomic accept guard, reject other bids, create the
// booking (now with paymentStatus already "confirmed"), lock the slot.
export async function finalizeBidAcceptance(bidId: string, io: any, amountPaid?: number): Promise<void> {
  const session = await mongoose.startSession();

  try {
    let responseBooking: any = null;
    let responsePayload: {
      bidTutor: string;
      requestStudent: string;
      isDirect: boolean;
      selectedDate?: string;
      selectedStartTime?: string;
      selectedEndTime?: string;
      subject: string;
      amount: number;
    } | null = null;

    await session.withTransaction(async () => {
      // Atomic guard — only proceeds if this bid is still awaiting payment
        // confirmation. Protects against documented at-least-once
      // at-least-once webhook delivery calling this twice for the same
      // event; the second call finds status already "accepted" and no-ops.
      const bid = await Bid.findOneAndUpdate(
        { _id: new Types.ObjectId(bidId), status: "payment_pending" },
        { status: "accepted" },
        { new: true, session }
      );

      if (!bid) {
        // Already finalized by a prior webhook delivery, or the hold expired
        // and was reverted before payment confirmed — nothing to do.
        return;
      }

      const request = await Request.findById(bid.request).session(session);
      if (!request || request.status !== "awaiting_payment" ||
          (request.acceptedOffer && request.acceptedOffer.toString() !== bid._id.toString())) {
        throw bookingTransitionError("BOOKING_REQUEST_UNAVAILABLE", "The request was cancelled or changed before payment settled.");
      }

      if (request.isDirect && bid.paymentPendingExpiresAt && bid.paymentPendingExpiresAt.getTime() <= Date.now()) {
        throw bookingTransitionError("BOOKING_HOLD_EXPIRED", "The direct-booking payment reservation expired before payment settled. This payment needs reconciliation.");
      }

      request.status = "closed";
      await request.save({ session });

      await Bid.updateMany(
        { request: request._id, _id: { $ne: bid._id } },
        { status: "not_selected" },
        { session }
      );

      const existingBookingsCount = await Booking.countDocuments({
        student: request.student,
        tutor: bid.tutor,
      }).session(session);

      const fees = bid.feeQuote || await resolveMarketplaceFees(bid.amount, request.countryCode || "PK", bid.currency || request.currency);
      await assertParentBookingPolicy({
        student: request.student, request: request._id, bid: bid._id,
        amount: fees.studentTotal, currency: bid.currency || request.currency || "PKR", session,
      });

      const bookingParent = request.parent;
      const bookingStudent = bookingParent ? (request.learner || request.student) : request.student;
      const bookingArr = await Booking.create([{
        student: bookingStudent,
        tutor: bid.tutor,
        request: request._id,
        bid: bid._id,
        amount: bid.amount,
        finalAgreedRate: bid.amount,
        countryCode: request.countryCode,
        timezone: request.timezone,
        scheduleTimezone: request.scheduleTimezone || request.timezone,
        scheduledStartAt: request.scheduledStartAt,
        scheduledEndAt: request.scheduledEndAt,
        pricingUnit: bid.pricingUnit || "hour",
        sessionCount: 1,
        ...fees,
        // studentTotal must reflect the amount the student actually paid
        // (checkoutAmount after any promo discount), not the pre-discount
        // fee-quote total. When a promo was applied, amountPaid is the
        // discounted checkout amount; otherwise it equals fees.studentTotal.
        studentTotal: amountPaid ?? fees.studentTotal,
        currency: bid.currency || request.currency,
        platformFee: fees.tutorFee + fees.tax,
        tutorPayout: fees.tutorNet,
        schedule: request.schedule,
        teachingMode: request.teachingMode,
        isFirstSession: existingBookingsCount === 0,
        ...(bookingParent ? { parent: bookingParent } : {}),
        // Payment already succeeded via the authorized payment gateway before this booking
        // was ever created — no manual confirmation step needed.
        paymentStatus: "confirmed",
        paymentConfirmedAt: new Date(),
        paymentNote: "Paid via authorized payment gateway before booking creation",
      }], { session });
      const booking = bookingArr[0];
      await syncStudentTutorRelationship(booking as any, session);

      await OfferNegotiation.updateMany({ offer: bid._id, status: "active" }, { status: "accepted" }, { session });

      await lockConfirmedTeachingSlot(booking, request, session);

      responseBooking = booking;
      responsePayload = {
        bidTutor: bid.tutor.toString(),
        requestStudent: request.student.toString(),
        isDirect: !!request.isDirect,
        selectedDate: request.selectedDate,
        selectedStartTime: request.selectedStartTime,
        selectedEndTime: request.selectedEndTime,
        subject: request.subject,
        amount: bid.amount,
      };
    });

    if (responsePayload && responseBooking) {
      const payload = responsePayload as {
        bidTutor: string;
        requestStudent: string;
        isDirect: boolean;
        selectedDate?: string;
        selectedStartTime?: string;
        selectedEndTime?: string;
        subject: string;
        amount: number;
      };

      // Notifications/emails are best-effort — same as the original flow.
      if (io) {
        await sendNotification(io, payload.bidTutor, {
          title: "✅ Offer Accepted & Paid!",
          message: "The student has completed payment. A booking has been created.",
          type: "booking",
          link: "/dashboard",
        });
        await sendNotification(io, payload.requestStudent, {
          title: "📅 Booking Confirmed",
          message: `Your payment was received and your booking for ${payload.subject} is confirmed.`,
          type: "booking",
          link: "/dashboard",
        });
      }

      try {
        const [tutorUser, studentUser] = await Promise.all([
          User.findById(payload.bidTutor).select("name email"),
          User.findById(payload.requestStudent).select("name email"),
        ]);

        if (tutorUser && studentUser) {
          const bidEmail = bidAcceptedEmail(tutorUser.name, studentUser.name, payload.amount);
          const bookingEmail = bookingConfirmedEmail(studentUser.name, tutorUser.name, payload.amount);
          await Promise.all([
            sendEmail({ to: tutorUser.email, subject: bidEmail.subject, html: bidEmail.html }),
            sendEmail({ to: studentUser.email, subject: bookingEmail.subject, html: bookingEmail.html }),
          ]);
        }
      } catch (err) {
        console.error("Failed to send booking/offer emails after payment:", err);
      }
    }
  } finally {
    await session.endSession();
  }
}

// @desc    Create a direct booking request targeted at a specific tutor
// @route   POST /api/requests/direct
// @access  Private (student)
export const createDirectBookingRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const { tutorId, subject, level, description, teachingMode, city, schedule, selectedDate, selectedStartTime, selectedEndTime } = req.body;

  // Direct booking is governed by the ENABLE_DIRECT_BOOKING feature flag, which an
  // admin turns on (globally or per country) from the feature-flag console. The
  // environment variable is only an operator kill switch: "false" disables it.
  const flagCountry = String(req.body.countryCode || (req.user as { countryCode?: string } | undefined)?.countryCode || "").toUpperCase() || undefined;
  if (process.env.ENABLE_DIRECT_BOOKING === "false" || !(await isFeatureEnabled("ENABLE_DIRECT_BOOKING", flagCountry))) {
    res.status(403).json({ success: false, code: "DIRECT_BOOKING_DISABLED", message: "Direct booking is not currently available." });
    return;
  }

  if (!tutorId || !subject || !level || !description || !schedule) {
    res.status(400).json({ success: false, message: "Missing required fields." });
    return;
  }

  // A parent books for a linked child, never for themselves or for someone else's
  // child. The child's account becomes the request's student so parental approval
  // and spending-cap policies (which look up guardians by student) apply.
  let studentId = req.user?._id;
  let isGuardianBooking = false;
  if (req.user?.role === "parent") {
    const learnerId = req.body.learnerId;
    if (!learnerId) {
      res.status(422).json({ success: false, code: "LEARNER_REQUIRED", message: "Choose which child this booking is for." });
      return;
    }
    const linked = mongoose.isValidObjectId(learnerId)
      && await ParentProfile.exists({ user: req.user._id, "children.studentUser": learnerId });
    const learner = linked ? await User.findOne({ _id: learnerId, role: "student" }).select("_id isActive") : null;
    if (!learner || learner.isActive === false) {
      res.status(403).json({ success: false, code: "LEARNER_NOT_LINKED", message: "You are not linked to this learner." });
      return;
    }
    studentId = learner._id as typeof studentId;
    isGuardianBooking = true;
  }

  const TutorProfile = (await import("../models/TutorProfile.model")).default;
  const tutorProfile = await TutorProfile.findOne({ user: tutorId });
  if (!tutorProfile || !isMarketplaceEligible(tutorProfile)) {
    res.status(404).json({ success: false, message: "Tutor not found or not available for booking." });
    return;
  }

  // ── Police Verification Distinction: Online vs Home Tuition ──
  // Online Tuition: No Police Verification required.
  // In-Person / Home Tuition: Tutor MUST have an approved Police Verification Report.
  const requestedMode = teachingMode || tutorProfile.teachingMode;
  const market = await resolveMarket(req.body.countryCode || (req.user as any)?.countryCode || tutorProfile.countryCode || "PK");
  if (!market || !market.isActive || !market.studentRegistration) {
    res.status(422).json({ success: false, code: "MARKET_UNAVAILABLE", message: "Direct booking is not available in the selected market." });
    return;
  }
  try { await assertMarketFeature(market.countryCode, "requests"); } catch (error: any) {
    res.status(error.statusCode || 422).json({ success: false, code: error.code, message: error.message }); return;
  }
  if (requestedMode === "online" && !market.onlineEnabled) {
    res.status(422).json({ success: false, code: "ONLINE_TUITION_UNAVAILABLE", message: "Online tuition is not available in the selected market." });
    return;
  }
  if (requestedMode === "in-person" && !market.homeTuitionEnabled) {
    res.status(422).json({ success: false, code: "HOME_TUITION_UNAVAILABLE", message: "Home tuition is not available in the selected market." });
    return;
  }
  if (requestedMode === "in-person" && !isHomeTuitionEligible(tutorProfile)) {
    res.status(400).json({
      success: false,
      code: "HOME_TUITION_POLICE_REQUIRED",
      message: "This tutor is currently approved for online tuition only. Home tuition requires approved background and safety verification.",
    });
    return;
  }

  // Prevent duplicate direct requests to the same tutor while one is still pending
  const existingPending = await Request.findOne({
    student: studentId,
    targetTutor: tutorId,
    status: "open",
  });
  if (existingPending) {
    res.status(400).json({
      success: false,
      message: "You already have a pending booking request with this tutor.",
    });
    return;
  }

  const scheduleTimezone = isValidIanaTimezone(req.body.timezone) ? req.body.timezone : market.timezone;
  let scheduledStartAt: Date | undefined;
  let scheduledEndAt: Date | undefined;
  if (selectedDate && selectedStartTime) {
    try {
      scheduledStartAt = zonedDateTimeToUtc(selectedDate, selectedStartTime, scheduleTimezone);
      if (selectedEndTime) scheduledEndAt = zonedDateTimeToUtc(selectedDate, selectedEndTime, scheduleTimezone);
    } catch { res.status(422).json({ success: false, message: "Please provide a valid IANA timezone and local lesson time." }); return; }
  }

  // A tutor can be discovered across borders for online teaching. The request,
  // offer and eventual booking still use the student's selected market currency;
  // keep the tutor's stored rate as an informational source snapshot only.
  const tutorCurrency = tutorProfile.currency || market.currency;
  let requestCurrencyRate = tutorProfile.hourlyRate;
  try {
    requestCurrencyRate = Math.round(await convertAmount(tutorProfile.hourlyRate, tutorCurrency, market.currency));
  } catch {
    if (tutorCurrency !== market.currency) {
      res.status(422).json({ success: false, code: "CURRENCY_CONVERSION_UNAVAILABLE", message: "This tutor's rate cannot be converted to the request currency right now. Please try again shortly." });
      return;
    }
  }
  const request = await Request.create({
    student: studentId,
    ...(isGuardianBooking ? { learner: studentId, learnerType: "child" as const, parent: req.user?._id } : {}),
    subject,
    level,
    description,
    budget: requestCurrencyRate,
    currency: market.currency,
    countryCode: market.countryCode,
    countryName: market.countryName,
    timezone: scheduleTimezone,
    scheduleTimezone,
    scheduledStartAt,
    scheduledEndAt,
    teachingMode: teachingMode || tutorProfile.teachingMode,
    city: city || tutorProfile.city,
    schedule: selectedDate && selectedStartTime
      ? `${selectedDate} ${selectedStartTime}–${selectedEndTime}`
      : schedule,
    targetTutor: tutorId,
    isDirect: true,
    selectedDate: selectedDate || "",
    selectedStartTime: selectedStartTime || "",
    selectedEndTime: selectedEndTime || "",
  });

  const bid = await Bid.create({
    request: request._id,
    tutor: tutorId,
    amount: requestCurrencyRate,
    currency: market.currency,
    // The request's market currency is authoritative for a direct booking.
    // The original rate remains an informational snapshot, never a payment amount.
    originalAmount: tutorProfile.hourlyRate,
    originalCurrency: tutorCurrency,
    convertedRequestAmount: requestCurrencyRate,
    exchangeRate: tutorProfile.hourlyRate ? requestCurrencyRate / tutorProfile.hourlyRate : 1,
    initialStudentRate: requestCurrencyRate,
    pricingUnit: "hour",
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    message: "Direct booking request",
    isDirect: true,
  });

  await AbandonedJourney.updateMany(
    { user: req.user?._id, type: "direct_booking", completedAt: { $exists: false } },
    { $set: { completedAt: new Date() } }
  );
  computeAndStoreTutorResponseTime(tutorId).catch(() => {});

  const io = req.app.get("io");
  await sendNotification(io, tutorId, {
    title: "📩 New Direct Booking Request",
    message: `${req.user?.name} wants to book a session with you for ${subject}.`,
    type: "booking",
    link: "/dashboard?tab=browse",
  });

   try {
    const tutorUser = await User.findById(tutorId).select("name email");
    if (tutorUser) {
      const { subject: emailSubject, html } = directBookingRequestEmail(tutorUser.name, req.user?.name || "A student", subject);
      await sendEmail({ to: tutorUser.email, subject: emailSubject, html });
    }

    const { amountPKR } = convertToPKR(request.budget, request.currency);
    const adminAlert = adminNewTuitionRequestEmail({
      studentName: req.user?.name || "Student",
      studentEmail: req.user?.email || "",
      studentPhone: req.user?.phone,
      subject: request.subject,
      level: request.level || "Standard",
      teachingMode: request.teachingMode || "direct",
      countryName: request.countryName,
      countryCode: request.countryCode,
      city: request.city,
      area: request.area,
      budget: request.budget,
      currency: request.currency || "PKR",
      budgetPKR: amountPKR,
      pricingUnit: request.pricingUnit || "hour",
      schedule: request.schedule,
      description: `Direct booking with tutor ID: ${tutorId}`,
      curriculum: request.curriculum,
    });
    await sendEmail({ to: LEGAL_CONFIG.PLATFORM_SUPER_ADMIN_EMAIL, subject: adminAlert.subject, html: adminAlert.html });
  } catch (err) {
    console.error("Failed to send direct booking request email / admin alert:", err);
  }

  res.status(201).json({
    success: true,
    message: "Booking request sent to the tutor. You'll be notified once they respond.",
    request,
    bid,
  });
};

// @desc    Get direct booking requests for the logged-in tutor
// @route   GET /api/requests/direct/my
// @access  Private (tutor)
export const getMyDirectRequests = async (req: AuthRequest, res: Response): Promise<void> => {
  const requests = await Request.find({
    targetTutor: req.user?._id,
    isDirect: true,
    status: "open",
  })
    .populate("student", "name city avatar")
    .sort("-createdAt");

  const requestsWithBid = await Promise.all(
    requests.map(async (r) => {
      const bid = await Bid.findOne({ request: r._id, tutor: req.user?._id });
      return { ...r.toObject(), bid };
    })
  );

  res.status(200).json({ success: true, total: requestsWithBid.length, requests: requestsWithBid });
};

// @desc    Reject a bid
// @route   PATCH /api/requests/:id/bids/:bidId/reject
// @access  Private (student who owns the request, OR the tutor on a direct request)
export const rejectBid = async (req: AuthRequest, res: Response): Promise<void> => {
  const request = await Request.findById(req.params.id);
  if (!request) {
    res.status(404).json({ success: false, message: "Request not found" });
    return;
  }

  const bid = await Bid.findOne({
    _id: req.params.bidId,
    request: req.params.id,
  });
  if (!bid) {
    res.status(404).json({ success: false, message: "Offer not found or does not belong to this request" });
    return;
  }

  if (["accepted", "rejected", "withdrawn", "expired", "not_selected"].includes(bid.status)) {
    res.status(409).json({ success: false, message: "This offer can no longer be changed." });
    return;
  }

  const isOwner = request.student.toString() === req.user?._id?.toString();
  const isTargetTutorDecline = request.isDirect && bid.tutor.toString() === req.user?._id?.toString();

  if (!isOwner && !isTargetTutorDecline) {
    res.status(403).json({ success: false, message: "Not authorized to reject this offer" });
    return;
  }

  // B4: an offer whose checkout has started (or whose outcome is unknown) may
  // still settle at the gateway. Refuse the rejection so a late payment cannot
  // land on a rejected offer and strand the request in awaiting_payment.
  if (bid.status === "payment_pending" && (bid.checkoutStartedAt || bid.paymentOutcomeUnknown)) {
    res.status(409).json({ success: false, code: "PAYMENT_IN_PROGRESS", message: "A payment is being processed for this offer. It cannot be rejected until it completes or is reviewed by support." });
    return;
  }

  const wasPaymentHold = bid.status === "payment_pending";
  const rejected = await Bid.updateOne(
    { _id: bid._id, status: bid.status, checkoutStartedAt: { $exists: false }, paymentOutcomeUnknown: { $ne: true } },
    { $set: { status: "rejected" }, $unset: { paymentPendingExpiresAt: "", paymentReservationId: "", paymentOutcomeUnknown: "" } }
  );
  if (!rejected.matchedCount) {
    res.status(409).json({ success: false, code: "OFFER_CHANGED", message: "This offer changed. Refresh and try again." });
    return;
  }
  bid.status = "rejected";

  // Only releasing the offer actually being held frees the request. Rejecting
  // some other offer while one is being paid must not disturb that payment.
  if (wasPaymentHold) {
    await Booking.updateMany({ bid: bid._id, paymentStatus: "pending", status: "upcoming" }, { $set: { status: "cancelled", cancelReason: "Offer rejected before payment" } });
    await Request.updateOne(
      { _id: request._id, status: "awaiting_payment", acceptedOffer: bid._id },
      { $set: { status: "open" }, $unset: { acceptedOffer: "", finalAgreedRate: "" } }
    );
    request.status = request.status === "awaiting_payment" && String(request.acceptedOffer || "") === String(bid._id) ? "open" : request.status;
  }

  if (request.isDirect && isTargetTutorDecline) {
    request.status = "cancelled";
    await request.save();

    const io = req.app.get("io");
    await sendNotification(io, request.student.toString(), {
      title: "Booking Request Declined",
      message: `The tutor was unable to accept your booking request for ${request.subject}.`,
      type: "booking",
      link: "/dashboard",
    });

   try {
      const studentUser = await User.findById(request.student).select("name email");
      if (studentUser) {
        const { subject, html } = directBookingDeclinedEmail(studentUser.name, request.subject);
        await sendEmail({ to: studentUser.email, subject, html });
      }
    } catch (err) {
      console.error("Failed to send booking decline email:", err);
    }
  }

  res.status(200).json({ success: true, message: "Offer declined", bid });
};

// @desc    Get a preview of open requests for public homepage (no auth required)
// @route   GET /api/requests/public/preview
// @access  Public
export const getPublicRequestsPreview = async (req: ExpressRequest, res: Response): Promise<void> => {
  const { page = "1", limit = "12", country, city, subject, level, teachingMode, currency } = req.query;
  const filter: Record<string, unknown> = { 
    status: { $in: ["open", "published", "receiving_offers", "negotiating"] }, 
    isDirect: { $ne: true },
    expiresAt: { $gt: new Date() },
  };

  if (country) filter.countryCode = String(country).toUpperCase();
  if (city) {
    const cityTerms = String(city)
      .replace(/-/g, " ")
      .split(/\s*(?:&|and)\s*/i)
      .map((term) => term.trim())
      .filter(Boolean);
    filter.city = cityTerms.length > 1
      ? { $in: cityTerms.map((term) => new RegExp(`^${escapeRegExp(term)}$`, "i")) }
      : new RegExp(`^${escapeRegExp(cityTerms[0] || String(city).replace(/-/g, " "))}$`, "i");
  }

  if (subject) filter.subject = new RegExp(`^${escapeRegExp(String(subject).replace(/-/g, " "))}$`, "i");
  if (level) filter.level = String(level);
  if (currency) filter.currency = String(currency).toUpperCase();
  if (teachingMode && teachingMode !== "all") {
    if (teachingMode === "online") {
      filter.teachingMode = { $in: ["online", "both"] };
    } else if (isInPersonTeachingMode(teachingMode)) {
      filter.teachingMode = { $in: [...IN_PERSON_TEACHING_MODE_VALUES, "both"] };
    } else {
      filter.teachingMode = String(teachingMode);
    }
  }

  const pageNum = Math.max(1, parseInt(page as string) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit as string) || 12));
  const skip = (pageNum - 1) * limitNum;

  const total = await Request.countDocuments(filter);
  const requests = await Request.find(filter)
    .populate("student", "name city countryCode countryName")
    .sort("-createdAt")
    .skip(skip)
    .limit(limitNum)
    .select("subject level budget maximumBudget pricingUnit currency teachingMode city countryCode countryName schedule description status createdAt expiresAt student sessionDurationMinutes sessionsPerWeek");

  const Bid = (await import("../models/Bid.model")).default;
  const sanitizedRequests = await Promise.all(
    requests.map(async (r) => {
      const offersCount = await Bid.countDocuments({ 
        request: r._id, 
        status: { $nin: ["withdrawn", "rejected"] } 
      });
      const rawName = (r.student as any)?.name || "Student";
      const nameParts = rawName.trim().split(" ");
      const sanitizedName = nameParts.length > 1
        ? `${nameParts[0]} ${nameParts[1].charAt(0)}.`
        : nameParts[0] || "Verified Student";

      return {
        _id: r._id,
        subject: r.subject,
        level: r.level,
        budget: r.budget,
        pricingUnit: r.pricingUnit || "hour",
        currency: r.currency || "PKR",
        teachingMode: r.teachingMode,
        city: r.city || (r.student as any)?.city || "",
        countryCode: r.countryCode || (r.student as any)?.countryCode || "PK",
        countryName: r.countryName || (r.student as any)?.countryName || "Pakistan",
        schedule: r.schedule,
        // Free text can contain phone numbers and addresses; never expose it publicly.
        description: "Learning goals will be shared after a tutor is selected.",
        status: r.status,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        offersCount,
        sessionDurationMinutes: r.sessionDurationMinutes,
        sessionsPerWeek: r.sessionsPerWeek,
        student: {
          displayTitle: `${sanitizedName} in ${r.city || r.countryName || "Online"}`,
          name: sanitizedName,
          city: r.city || "",
          countryName: r.countryName || "Pakistan",
        },
      };
    })
  );

  res.status(200).json({
    success: true,
    total,
    page: pageNum,
    totalPages: Math.ceil(total / limitNum),
    requests: sanitizedRequests,
  });
};

// @desc    Extend active tuition request by 7 days
// @route   POST /api/requests/:id/extend
// @access  Private (student)
export const extendRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const request = await Request.findOne({ _id: req.params.id, student: req.user?._id });
  if (!request) {
    res.status(404).json({ success: false, message: "Request not found." });
    return;
  }

  const now = new Date();
  if (!["open", "published", "receiving_offers"].includes(request.status)) {
    res.status(400).json({
      success: false,
      code: "CANNOT_EXTEND_STATUS",
      message: "Only active requests currently seeking tutors can be extended.",
    });
    return;
  }

  if (request.expiresAt && request.expiresAt.getTime() <= now.getTime()) {
    res.status(400).json({
      success: false,
      code: "ALREADY_EXPIRED",
      message: "This request has already expired. Please repost your requirement instead.",
    });
    return;
  }

  const currentExtensions = request.extensionCount || 0;
  const maxAllowed = request.maxExtensions || MAX_REQUEST_EXTENSIONS;
  if (currentExtensions >= maxAllowed) {
    res.status(400).json({
      success: false,
      code: "MAX_EXTENSIONS_REACHED",
      message: `Requests can only be extended up to ${maxAllowed} times (${maxAllowed * REQUEST_EXTENSION_DAYS} extra days). Please repost when expired.`,
    });
    return;
  }

  const baseExpiry = request.expiresAt && request.expiresAt.getTime() > now.getTime() ? request.expiresAt : now;
  const newExpiresAt = new Date(baseExpiry.getTime() + REQUEST_EXTENSION_DAYS * 24 * 60 * 60 * 1000);

  request.expiresAt = newExpiresAt;
  request.extensionCount = currentExtensions + 1;
  request.expiryWarningSentAt = undefined; // reset so next warning triggers appropriately
  await request.save();

  await logAudit({
    action: "tuition_request_extended",
    actor: req.user?.name,
    actorId: req.user?._id?.toString(),
    entity: "Request",
    targetId: request.id,
    metadata: {
      extensionCount: request.extensionCount,
      newExpiresAt,
    },
  });

  res.status(200).json({
    success: true,
    message: `Your request has been extended by ${REQUEST_EXTENSION_DAYS} days.`,
    expiresAt: newExpiresAt,
    extensionCount: request.extensionCount,
    maxExtensions: maxAllowed,
  });
};

// @desc    Repost an expired or closed tuition request (creates a fresh request document)
// @route   POST /api/requests/:id/repost
// @access  Private (student)
export const repostRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const oldRequest = await Request.findOne({ _id: req.params.id, student: req.user?._id });
  if (!oldRequest) {
    res.status(404).json({ success: false, message: "Original request not found." });
    return;
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + MARKETPLACE_REQUEST_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

  // Create fresh request document, preserving old request for analytics
  const newRequest = await Request.create({
    student: oldRequest.student,
    learner: oldRequest.learner,
    learnerType: oldRequest.learnerType,
    parent: oldRequest.parent,
    subject: oldRequest.subject,
    level: oldRequest.level,
    description: req.body?.description || oldRequest.description,
    budget: req.body?.budget !== undefined ? Number(req.body.budget) : oldRequest.budget,
    maximumBudget: oldRequest.maximumBudget,
    pricingUnit: oldRequest.pricingUnit,
    currency: oldRequest.currency,
    allowCounterOffers: req.body?.allowCounterOffers !== undefined ? Boolean(req.body.allowCounterOffers) : oldRequest.allowCounterOffers,
    classGrade: oldRequest.classGrade,
    curriculum: oldRequest.curriculum,
    examType: oldRequest.examType,
    studentLevel: oldRequest.studentLevel,
    learningObjectives: oldRequest.learningObjectives,
    countryCode: oldRequest.countryCode,
    countryName: oldRequest.countryName,
    city: req.body?.city || oldRequest.city,
    timezone: oldRequest.timezone,
    area: req.body?.area || oldRequest.area,
    travelRadiusKm: oldRequest.travelRadiusKm,
    isWorldwideEligible: oldRequest.isWorldwideEligible,
    preferredTutorCountries: oldRequest.preferredTutorCountries,
    tutorGenderPreference: oldRequest.tutorGenderPreference,
    minimumQualification: oldRequest.minimumQualification,
    minimumExperience: oldRequest.minimumExperience,
    preferredLanguage: oldRequest.preferredLanguage,
    preferredTutorRating: oldRequest.preferredTutorRating,
    preferredDays: oldRequest.preferredDays,
    preferredStartTime: oldRequest.preferredStartTime,
    sessionDurationMinutes: oldRequest.sessionDurationMinutes,
    sessionsPerWeek: oldRequest.sessionsPerWeek,
    expectedStartDate: oldRequest.expectedStartDate,
    teachingMode: req.body?.teachingMode || oldRequest.teachingMode,
    schedule: req.body?.schedule || oldRequest.schedule,
    status: "published",
    publishedAt: now,
    expiresAt,
    extensionCount: 0,
    maxExtensions: MAX_REQUEST_EXTENSIONS,
    repostedFromRequestId: oldRequest._id,
  });

  // Dispatch progressive notifications via Smart Matching Engine
  await MatchingService.dispatchProgressiveNotifications(newRequest, req.app.get("io"));

  await logAudit({
    action: "tuition_request_reposted",
    actor: req.user?.name,
    actorId: req.user?._id?.toString(),
    entity: "Request",
    targetId: newRequest.id,
    metadata: {
      repostedFromRequestId: oldRequest.id,
      subject: newRequest.subject,
      budget: newRequest.budget,
    },
  });

  res.status(201).json({
    success: true,
    message: "Your tuition request has been reposted as fresh demand.",
    request: newRequest,
  });
};

// @desc    Close active tuition request before 7 days (stops receiving new offers)
// @route   PATCH /api/requests/:id/close
// @access  Private (student)
export const closeRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  await cancelUnpaidRequest(req, res, "student_close_request");
};

// Backwards-compatible controller export for legacy integrations/tests. The
// transactional implementation is now named initiateAcceptBid because the
// first step may create a payment hold before final booking confirmation.
export const acceptBid = initiateAcceptBid;

export const getRequestTimeline = async (req: AuthRequest, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) { res.status(400).json({ success: false, message: "Invalid request ID" }); return; }
  const request = await Request.findById(id).select("student targetTutor").lean();
  if (!request) { res.status(404).json({ success: false, message: "Request not found" }); return; }
  const uid = req.user?._id?.toString();
  if (request.student?.toString() !== uid && request.targetTutor?.toString() !== uid && req.user?.role !== "admin") {
    res.status(403).json({ success: false, message: "Forbidden" }); return;
  }
  const history = await RequestStatusHistory.find({ request: id }).sort({ createdAt: 1 }).lean();
  res.json({ success: true, timeline: history });
};

export const inviteTutorToRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const { id } = req.params;
  const { tutorId } = req.body as { tutorId?: string };
  if (!mongoose.Types.ObjectId.isValid(id) || !tutorId || !mongoose.Types.ObjectId.isValid(tutorId)) {
    res.status(400).json({ success: false, message: "Invalid request or tutor ID" }); return;
  }
  const request = await Request.findById(id).select("student status invitedTutors").lean();
  if (!request) { res.status(404).json({ success: false, message: "Request not found" }); return; }
  if (request.student?.toString() !== req.user?._id?.toString()) { res.status(403).json({ success: false, message: "Forbidden" }); return; }
  if (!["open", "published", "receiving_offers"].includes(request.status)) { res.status(409).json({ success: false, message: "Request is not open for invitations" }); return; }
  await Request.findByIdAndUpdate(id, { $addToSet: { invitedTutors: new Types.ObjectId(tutorId) } });
  res.json({ success: true, message: "Tutor invited" });
};
