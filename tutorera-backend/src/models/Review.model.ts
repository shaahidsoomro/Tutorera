import mongoose, { Schema, Document, Types } from "mongoose";

export type ModerationState = "pending" | "approved" | "rejected";

export interface IReview extends Document {
  tutor: Types.ObjectId;
  student: Types.ObjectId;
  booking: Types.ObjectId;
  rating: number;
  comment: string;
  tutorResponse?: string;
  tutorRespondedAt?: Date;
  isVerifiedBooking: boolean;
  moderationStatus: "pending" | "approved" | "rejected";
  moderatedBy?: Types.ObjectId;
  moderatedAt?: Date;
  moderationNote?: string;
  moderationHistory?: { previousStatus: ModerationState; newStatus: ModerationState; by?: Types.ObjectId; at: Date; note?: string }[];
  raterType?: "student" | "parent" | "learner";
  createdAt: Date;
}

const reviewSchema = new Schema<IReview>(
  {
    tutor: { type: Schema.Types.ObjectId, ref: "User", required: true },
    student: { type: Schema.Types.ObjectId, ref: "User", required: true },
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true, trim: true, minlength: 10 },
    tutorResponse: { type: String, trim: true, maxlength: 1000 },
    tutorRespondedAt: { type: Date },
    isVerifiedBooking: { type: Boolean, default: true },
    // Admin review of post-service feedback. Records created before this field
    // existed have none and are treated as approved (see PUBLIC_FEEDBACK_FILTER).
    moderationStatus: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
    moderatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    moderatedAt: { type: Date },
    moderationNote: { type: String, trim: true, maxlength: 500 },
    moderationHistory: [{
      _id: false,
      previousStatus: { type: String, enum: ["pending", "approved", "rejected"], required: true },
      newStatus: { type: String, enum: ["pending", "approved", "rejected"], required: true },
      by: { type: Schema.Types.ObjectId, ref: "User" },
      at: { type: Date, default: Date.now },
      note: { type: String, trim: true, maxlength: 500 },
    }],
    // Who the student-side rater was. "learner" reviews are shown anonymised publicly (may be a minor).
    raterType: { type: String, enum: ["student", "parent", "learner"], default: "student" },
  },
  { timestamps: true }
);

// One review per booking
reviewSchema.index({ booking: 1, student: 1 }, { unique: true });
// One student-side rating per booking: the parent OR the learner, first wins.
reviewSchema.index({ booking: 1 }, { unique: true });

export default mongoose.model<IReview>("Review", reviewSchema);