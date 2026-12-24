import { Types } from "mongoose";
import Review from "../models/Review.model";
import TutorProfile from "../models/TutorProfile.model";

export type ModerationStatus = "pending" | "approved" | "rejected";

/**
 * Only admin-approved feedback is public / feeds ratings and scores. Documents
 * written before moderation existed have no moderationStatus; `$in: [.., null]`
 * also matches a missing field so legacy feedback keeps counting.
 */
export const PUBLIC_FEEDBACK_FILTER = { moderationStatus: { $in: ["approved", null] } } as const;

/** Recompute a tutor's public aggregate from approved (and legacy) reviews only. */
export async function recomputeTutorRating(tutorId: string | Types.ObjectId): Promise<void> {
  const reviews = await Review.find({ tutor: tutorId, ...PUBLIC_FEEDBACK_FILTER }).select("rating").lean();
  const avg = reviews.length ? reviews.reduce((s, r) => s + r.rating, 0) / reviews.length : 0;
  await TutorProfile.findOneAndUpdate(
    { user: tutorId },
    { averageRating: Math.round(avg * 10) / 10, totalReviews: reviews.length },
  );
}
