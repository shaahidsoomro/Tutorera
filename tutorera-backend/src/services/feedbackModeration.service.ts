import { Types } from "mongoose";
import Review from "../models/Review.model";
import TutorProfile from "../models/TutorProfile.model";

import { Model } from "mongoose";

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

export type ModerationResult =
  | { ok: true; doc: any; previous: ModerationStatus }
  | { ok: false; code: 400 | 404 | 409; message: string };

/**
 * Change the moderation status of a Review/StudentRating. Any status may move
 * to any other (approved <-> rejected, back to pending). The latest decision is
 * kept in moderatedBy/At/Note and every change is appended to moderationHistory.
 * Reversing a decided item requires a written note. Records without a status
 * (legacy) count as "approved".
 */
export async function moderateFeedback(
  model: Model<any>,
  id: string,
  decision: unknown,
  note: unknown,
  actorId: unknown,
): Promise<ModerationResult> {
  if (!["pending", "approved", "rejected"].includes(decision as string)) {
    return { ok: false, code: 400, message: "Decision must be 'approved', 'rejected' or 'pending'." };
  }
  const existing = await model.findById(id).select("moderationStatus").lean<{ moderationStatus?: ModerationStatus }>();
  if (!existing) return { ok: false, code: 404, message: "Feedback not found." };
  const previous: ModerationStatus = existing.moderationStatus ?? "approved";
  if (previous === decision) {
    return { ok: false, code: 400, message: `Feedback is already ${previous}.` };
  }
  const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) : "";
  if (previous !== "pending" && !cleanNote) {
    return { ok: false, code: 400, message: "A written note is required to reverse a moderation decision." };
  }
  const now = new Date();
  // Compare-and-set on the status we read so concurrent decisions cannot interleave.
  const doc = await model.findOneAndUpdate(
    { _id: id, moderationStatus: previous === "approved" ? { $in: ["approved", null] } : previous },
    {
      $set: { moderationStatus: decision, moderatedBy: actorId, moderatedAt: now, moderationNote: cleanNote || undefined },
      $push: { moderationHistory: { previousStatus: previous, newStatus: decision, by: actorId, at: now, note: cleanNote || undefined } },
    },
    { returnDocument: "after" },
  );
  if (!doc) return { ok: false, code: 409, message: "Feedback was changed by someone else; reload and retry." };
  return { ok: true, doc, previous };
}
