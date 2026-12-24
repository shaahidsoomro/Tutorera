import { Response } from "express";
import { AuthRequest } from "../types";
import Review from "../models/Review.model";
import TutorProfile from "../models/TutorProfile.model";
import Booking from "../models/Booking.model";
import AuditLog from "../models/AuditLog.model";
import { PUBLIC_FEEDBACK_FILTER, recomputeTutorRating } from "../services/feedbackModeration.service";

// @desc    Create review
// @route   POST /api/reviews/:tutorId
// @access  Private (student)
export const createReview = async (req: AuthRequest, res: Response): Promise<void> => {
  const { rating, comment, bookingId } = req.body;
  const tutorId = Array.isArray(req.params.tutorId) ? req.params.tutorId[0] : req.params.tutorId;
  const studentId = req.user?._id;

  // Verify booking exists and is completed. The student-side rater is the
  // request owner: the parent on a parent-posted booking (the learner may not
  // rate), otherwise the booking's student.
  const booking = await Booking.findOne({
    _id: bookingId,
    tutor: tutorId,
    status: "completed",
  });
  const raterId = booking ? (booking.parent ?? booking.student) : undefined;

  if (!booking || String(raterId) !== String(studentId)) {
    res.status(400).json({ success: false, message: "No completed booking found for this tutor" });
    return;
  }

  // Check duplicate review
  const existing = await Review.findOne({ booking: bookingId, student: studentId });
  if (existing) {
    res.status(400).json({ success: false, message: "You already reviewed this session" });
    return;
  }

  // Create review
  const review = await Review.create({
    tutor: tutorId,
    student: studentId,
    booking: bookingId,
    rating,
    comment,
  });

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

  res.status(200).json({
    success: true,
    total,
    reviews,
    pagination: {
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      limit: limitNum,
    },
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

  const completedBookings = await Booking.find({
    ...(req.user.role === "parent" ? { parent: studentId } : { student: studentId }),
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
    student: studentId,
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

// @desc    Admin approves/rejects a student->tutor review
// @route   PATCH /api/admin/tutor-ratings/:id/moderate
// @access  Private (admin, tutor.quality_manage)
export const moderateTutorReview = async (req: AuthRequest, res: Response): Promise<void> => {
  const { decision, note } = req.body || {};
  if (!["approved", "rejected"].includes(decision)) {
    res.status(400).json({ success: false, message: "Decision must be 'approved' or 'rejected'." });
    return;
  }
  if (!(await Review.exists({ _id: req.params.id }))) {
    res.status(404).json({ success: false, message: "Review not found." });
    return;
  }
  // Atomic pending->decision transition; legacy (no status) reviews are already public.
  const updated = await Review.findOneAndUpdate(
    { _id: req.params.id, moderationStatus: "pending" },
    { $set: { moderationStatus: decision, moderatedBy: req.user?._id, moderatedAt: new Date(), moderationNote: typeof note === "string" ? note.slice(0, 500) : undefined } },
    { new: true },
  );
  if (!updated) {
    res.status(409).json({ success: false, message: "Review has already been moderated." });
    return;
  }
  await recomputeTutorRating(updated.tutor);
  syncTutorBadges(updated.tutor.toString()).catch(() => {});
  await AuditLog.create({
    action: `tutor_review_${decision}`,
    actor: req.user?.name || "Admin",
    actorId: req.user?._id?.toString(),
    entity: "Review",
    targetId: updated.id,
    metadata: { tutor: updated.tutor.toString(), booking: updated.booking.toString(), note },
  });
  res.status(200).json({ success: true, review: updated });
};

// @desc    Get all tutor ratings (admin only)
// @route   GET /api/admin/tutor-ratings
// @access  Private (admin)
export const getAllTutorRatings = async (req: AuthRequest, res: Response): Promise<void> => {
  const ratings = await Review.find()
    .populate("tutor", "name email avatar")
    .populate("student", "name email")
    .populate("booking", "amount schedule createdAt")
    .sort("-createdAt");

  res.status(200).json({ success: true, total: ratings.length, ratings });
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