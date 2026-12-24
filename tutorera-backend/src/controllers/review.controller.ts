import { Response } from "express";
import { AuthRequest } from "../types";
import Review from "../models/Review.model";
import TutorProfile from "../models/TutorProfile.model";
import Booking from "../models/Booking.model";
import AuditLog from "../models/AuditLog.model";
import Request from "../models/Request.model";
import { PUBLIC_FEEDBACK_FILTER, recomputeTutorRating, moderateFeedback } from "../services/feedbackModeration.service";

// @desc    Create review
// @route   POST /api/reviews/:tutorId
// @access  Private (student)
export const createReview = async (req: AuthRequest, res: Response): Promise<void> => {
  const { rating, comment, bookingId } = req.body;
  const tutorId = Array.isArray(req.params.tutorId) ? req.params.tutorId[0] : req.params.tutorId;
  const studentId = req.user?._id;

  // Verify booking exists and is completed. The student-side rater is the
  // parent (request owner) or, on a parent-posted request, the linked learner.
  // Only one student-side rating exists per booking: the first one wins.
  const booking = await Booking.findOne({
    _id: bookingId,
    tutor: tutorId,
    status: "completed",
  });
  let raterType: "student" | "parent" | "learner" | undefined;
  if (booking) {
    const uid = String(studentId);
    if (booking.parent) {
      if (String(booking.parent) === uid) raterType = "parent";
    } else if (String(booking.student) === uid) {
      raterType = "student";
    }
    if (!raterType && booking.request) {
      const linked = await Request.findById(booking.request).select("learner").lean();
      if (linked?.learner && String(linked.learner) === uid) raterType = "learner";
    }
  }

  if (!booking || !raterType) {
    res.status(400).json({ success: false, message: "No completed booking found for this tutor" });
    return;
  }

  // Check duplicate review
  const existing = await Review.findOne({ booking: bookingId, student: studentId });
  if (existing) {
    res.status(400).json({ success: false, message: "You already reviewed this session" });
    return;
  }

  const other = await Review.exists({ booking: bookingId });
  if (other) {
    res.status(409).json({ success: false, message: "A rating has already been submitted for this session." });
    return;
  }

  // Create review
  let review;
  try {
    review = await Review.create({
      tutor: tutorId,
      student: studentId,
      booking: bookingId,
      rating,
      comment,
      raterType,
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ success: false, message: "A rating has already been submitted for this session." });
      return;
    }
    throw err;
  }

  // New feedback starts "pending": it feeds the public rating only after an
  // admin approves it (moderateTutorReview), so nothing to recompute here.
  res.status(201).json({ success: true, message: "Review submitted for admin review", review });
};

// @desc    Get reviews for a tutor
// @route   GET /api/reviews/:tutorId
// @access  Public
export const getTutorReviews = async (req: AuthRequest, res: Response): Promise<void> => {
  const { page = "1", limit = "10" } = req.query;
  const pageNum = Math.max(1, parseInt(page as string) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit as string) || 10));
  const skip = (pageNum - 1) * limitNum;

  const total = await Review.countDocuments({ tutor: req.params.tutorId, ...PUBLIC_FEEDBACK_FILTER });

  const reviews = await Review.find({ tutor: req.params.tutorId, ...PUBLIC_FEEDBACK_FILTER })
    .populate("student", "name avatar")
    .sort("-createdAt")
    .skip(skip)
    .limit(limitNum);

  // A learner may be a minor: never expose their name/avatar/id publicly.
  // Parent and student reviews keep the existing display (name + avatar).
  const publicReviews = reviews.map((r) => {
    if (r.raterType !== "learner") return r;
    const o: any = r.toObject();
    o.student = { name: "Learner" };
    return o;
  });

  res.status(200).json({
    success: true,
    total,
    reviews: publicReviews,
    pagination: {
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      limit: limitNum,
    },
  });
};

const MODERATION_LABELS: Record<string, string> = {
  pending: "Pending moderation",
  approved: "Approved",
  rejected: "Rejected by moderation",
};

// @desc    The authenticated tutor's own reviews with their moderation status
// @route   GET /api/reviews/mine
// @access  Private (tutor)
// Pending/rejected reviews are visible HERE ONLY; the public list and the public
// rating still count approved + legacy (status unset) reviews exclusively.
// Admin moderationNote / moderationHistory / moderatedBy are internal and never
// returned: a rejected review only carries the generic label "Rejected by moderation".
// Reviewer identity follows the public rules: learners are anonymised as "Learner".
export const getMyReviews = async (req: AuthRequest, res: Response): Promise<void> => {
  const pageNum = Math.max(1, parseInt(req.query.page as string) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 10));
  const filter: Record<string, unknown> = { tutor: req.user?._id };
  const status = req.query.status;
  if (typeof status === "string" && status) {
    if (!["pending", "approved", "rejected"].includes(status)) {
      res.status(400).json({ success: false, message: "status must be pending, approved or rejected." });
      return;
    }
    // Legacy reviews (no status) count as approved.
    filter.moderationStatus = status === "approved" ? { $in: ["approved", null] } : status;
  }

  const total = await Review.countDocuments(filter);
  const reviews = await Review.find(filter)
    .populate("student", "name avatar")
    .sort("-createdAt")
    .skip((pageNum - 1) * limitNum)
    .limit(limitNum)
    .lean();

  const mine = reviews.map((r: any) => {
    const moderationStatus = r.moderationStatus ?? "approved";
    const reviewer = r.raterType === "learner"
      ? { name: "Learner" }
      : { name: r.student?.name, avatar: r.student?.avatar };
    return {
      _id: r._id,
      booking: r.booking,
      rating: r.rating,
      comment: r.comment,
      raterType: r.raterType,
      reviewer,
      tutorResponse: r.tutorResponse,
      tutorRespondedAt: r.tutorRespondedAt,
      createdAt: r.createdAt,
      moderationStatus,
      moderationLabel: MODERATION_LABELS[moderationStatus],
      countsTowardPublicRating: moderationStatus === "approved",
    };
  });

  res.status(200).json({
    success: true,
    total,
    reviews: mine,
    pagination: { total, page: pageNum, pages: Math.ceil(total / limitNum), limit: limitNum },
  });
};

// @desc    List completed bookings the current student has not yet reviewed
// @route   GET /api/reviews/pending
// @access  Private (student)
export const getPendingReviews = async (req: AuthRequest, res: Response): Promise<void> => {
  const studentId = req.user?._id;
  if (req.user?.role !== "student" && req.user?.role !== "parent") {
    res.status(403).json({ success: false, message: "Students only." });
    return;
  }

  // A learner sees bookings of requests that name them as the learner.
  const learnerRequestIds = req.user.role === "student"
    ? (await Request.find({ learner: studentId }).select("_id").lean()).map((r) => r._id)
    : [];
  const completedBookings = await Booking.find({
    ...(req.user.role === "parent"
      ? { parent: studentId }
      : learnerRequestIds.length
        ? { $or: [{ student: studentId }, { request: { $in: learnerRequestIds } }] }
        : { student: studentId }),
    status: "completed",
  })
    .populate("tutor", "name avatar _id")
    .populate("request", "subject")
    .sort("-completedAt")
    .limit(20)
    .lean();

  if (completedBookings.length === 0) {
    res.status(200).json({ success: true, pending: [] });
    return;
  }

  const bookingIds = completedBookings.map((b) => b._id);
  const existingReviews = await Review.find({
    booking: { $in: bookingIds },
  }).select("booking").lean();

  const reviewedBookingIds = new Set(existingReviews.map((r) => r.booking.toString()));

  const pending = completedBookings
    .filter((b) => !reviewedBookingIds.has(b._id.toString()))
    .map((b) => ({
      bookingId: b._id,
      tutorId: (b.tutor as any)?._id,
      tutorName: (b.tutor as any)?.name || "Your tutor",
      tutorAvatar: (b.tutor as any)?.avatar || null,
      subject: (b.request as any)?.subject || "your session",
      completedAt: b.completedAt,
    }));

  res.status(200).json({ success: true, pending });
};

// @desc    Tutor responds to a review
// @route   PATCH /api/reviews/:tutorId/:reviewId/respond
// @access  Private (tutor — own review only)
export const respondToReview = async (req: AuthRequest, res: Response): Promise<void> => {
  const { response } = req.body;
  if (!response || typeof response !== "string" || response.trim().length < 10) {
    res.status(400).json({ success: false, message: "Response must be at least 10 characters." });
    return;
  }
  const tutorUserId = req.user?._id?.toString();
  const review = await Review.findOne({ _id: req.params.reviewId, tutor: req.params.tutorId });
  if (!review) {
    res.status(404).json({ success: false, message: "Review not found." });
    return;
  }
  if (review.tutor.toString() !== tutorUserId) {
    res.status(403).json({ success: false, message: "You can only respond to reviews of your own profile." });
    return;
  }
  if (review.tutorResponse) {
    res.status(409).json({ success: false, message: "You have already responded to this review." });
    return;
  }
  review.tutorResponse = response.trim().slice(0, 1000);
  review.tutorRespondedAt = new Date();
  await review.save();
  res.status(200).json({ success: true, message: "Response submitted.", review });
};

// @desc    Update badges and topPerformer flag after review aggregation
export async function syncTutorBadges(tutorUserId: string) {
  const profile = await TutorProfile.findOne({ user: tutorUserId }).select(
    "cnicVerificationStatus degreeVerificationStatus demoVideoStatus averageRating totalReviews badges"
  );
  if (!profile) return;
  const topPerformer = (profile.averageRating ?? 0) >= 4.5 && (profile.totalReviews ?? 0) >= 10;
  await TutorProfile.updateOne(
    { user: tutorUserId },
    {
      $set: {
        "badges.identityVerified": profile.cnicVerificationStatus === "approved",
        "badges.credentialsVerified": profile.degreeVerificationStatus === "approved",
        "badges.videoVerified": profile.demoVideoStatus === "approved",
        "badges.topPerformer": topPerformer,
      },
    }
  );
}

// @desc    Admin approves/rejects/reverses moderation of a student->tutor review
// @route   PATCH /api/admin/tutor-ratings/:id/moderate
// @access  Private (admin, tutor.quality_manage)
export const moderateTutorReview = async (req: AuthRequest, res: Response): Promise<void> => {
  const { decision, note } = req.body || {};
  const result = await moderateFeedback(Review, req.params.id as string, decision, note, req.user?._id);
  if (!result.ok) {
    res.status(result.code).json({ success: false, message: result.message });
    return;
  }
  const updated = result.doc;
  // Any status change can add or remove the review from the public aggregate.
  await recomputeTutorRating(updated.tutor);
  syncTutorBadges(updated.tutor.toString()).catch(() => {});
  await AuditLog.create({
    action: `tutor_review_${decision}`,
    actor: req.user?.name || "Admin",
    actorId: req.user?._id?.toString(),
    entity: "Review",
    targetId: updated.id,
    metadata: { tutor: updated.tutor.toString(), booking: updated.booking.toString(), previousStatus: result.previous, note },
  });
  res.status(200).json({ success: true, review: updated });
};

// @desc    Get all tutor ratings (admin only)
// @route   GET /api/admin/tutor-ratings
// @access  Private (admin)
export const getAllTutorRatings = async (req: AuthRequest, res: Response): Promise<void> => {
  // Optional ?status=pending|approved|rejected. Legacy reviews without a
  // moderationStatus count as approved. Full moderation fields are returned.
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  if (status !== undefined && !["pending", "approved", "rejected"].includes(status)) {
    res.status(400).json({ success: false, message: "status must be pending, approved or rejected" });
    return;
  }
  const filter: Record<string, any> = status === "approved" ? { ...PUBLIC_FEEDBACK_FILTER } : status ? { moderationStatus: status } : {};
  const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50));

  const [total, ratings] = await Promise.all([
    Review.countDocuments(filter),
    Review.find(filter)
      .populate("tutor", "name email avatar")
      .populate("student", "name email")
      .populate("booking", "amount schedule createdAt")
      .sort("-createdAt")
      .skip((page - 1) * limit)
      .limit(limit),
  ]);

  res.status(200).json({ success: true, total, page, limit, ratings });
};

// @desc    Get ratings for a specific tutor (admin)
// @route   GET /api/admin/tutor-ratings/:tutorId
// @access  Private (admin)
export const getTutorRatingsForAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  const ratings = await Review.find({ tutor: req.params.tutorId })
    .populate("student", "name email avatar")
    .populate("booking", "amount schedule createdAt")
    .sort("-createdAt");

  const avgRating = ratings.length > 0
    ? Math.round((ratings.reduce((sum, r) => sum + r.rating, 0) / ratings.length) * 10) / 10
    : 0;

  res.status(200).json({ success: true, total: ratings.length, avgRating, ratings });
};