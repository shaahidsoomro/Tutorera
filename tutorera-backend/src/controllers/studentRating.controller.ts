import { Response } from "express";
import { AuthRequest } from "../types";
import StudentRating from "../models/StudentRating.model";
import Booking from "../models/Booking.model";
import AuditLog from "../models/AuditLog.model";
import { moderateFeedback } from "../services/feedbackModeration.service";

// @desc    Tutor rates a student
// @route   POST /api/student-ratings
// @access  Private (tutor)
export const rateStudent = async (req: AuthRequest, res: Response): Promise<void> => {
  const { studentId, bookingId, rating, comment } = req.body;

  if (!rating || !comment || !bookingId || !studentId) {
    res.status(400).json({ success: false, message: "All fields are required." });
    return;
  }

  if (comment.trim().length < 10) {
    res.status(400).json({ success: false, message: "Comment must be at least 10 characters." });
    return;
  }

  // Verify booking exists, belongs to this tutor, and is completed
  const booking = await Booking.findOne({
    _id: bookingId,
    tutor: req.user?._id,
    student: studentId,
    status: "completed",
  });

  if (!booking) {
    res.status(400).json({ success: false, message: "No completed booking found for this student." });
    return;
  }

  // Check duplicate
  const existing = await StudentRating.findOne({ booking: bookingId, tutor: req.user?._id });
  if (existing) {
    res.status(400).json({ success: false, message: "You already rated this student for this session." });
    return;
  }

  const studentRating = await StudentRating.create({
    student: studentId,
    tutor: req.user?._id,
    booking: bookingId,
    rating,
    comment,
  });

  res.status(201).json({ success: true, message: "Student rated successfully.", studentRating });
};

// @desc    Admin approves/rejects/reverses moderation of a tutor->student rating
// @route   PATCH /api/admin/student-ratings/:id/moderate
// @access  Private (admin, tutor.quality_manage)
export const moderateStudentRating = async (req: AuthRequest, res: Response): Promise<void> => {
  const { decision, note } = req.body || {};
  const result = await moderateFeedback(StudentRating, req.params.id as string, decision, note, req.user?._id);
  if (!result.ok) {
    res.status(result.code).json({ success: false, message: result.message });
    return;
  }
  const updated = result.doc;
  // Student reputation is computed from approved ratings on read, so it reflects this change immediately.
  await AuditLog.create({
    action: `student_rating_${decision}`,
    actor: req.user?.name || "Admin",
    actorId: req.user?._id?.toString(),
    entity: "StudentRating",
    targetId: updated.id,
    metadata: { student: updated.student.toString(), booking: updated.booking.toString(), previousStatus: result.previous, note },
  });
  res.status(200).json({ success: true, studentRating: updated });
};

// @desc    Get all student ratings (admin only)
// @route   GET /api/admin/student-ratings
// @access  Private (admin)
export const getAllStudentRatings = async (req: AuthRequest, res: Response): Promise<void> => {
  const ratings = await StudentRating.find()
    .populate("student", "name email avatar")
    .populate("tutor", "name email")
    .populate("booking", "amount schedule createdAt")
    .sort("-createdAt");

  res.status(200).json({ success: true, total: ratings.length, ratings });
};

// @desc    Get ratings for a specific student (admin)
// @route   GET /api/admin/student-ratings/:studentId
// @access  Private (admin)
export const getStudentRatings = async (req: AuthRequest, res: Response): Promise<void> => {
  const ratings = await StudentRating.find({ student: req.params.studentId })
    .populate("tutor", "name email avatar")
    .populate("booking", "amount schedule createdAt")
    .sort("-createdAt");

  const avgRating = ratings.length > 0
    ? Math.round((ratings.reduce((sum, r) => sum + r.rating, 0) / ratings.length) * 10) / 10
    : 0;

  res.status(200).json({ success: true, total: ratings.length, avgRating, ratings });
};