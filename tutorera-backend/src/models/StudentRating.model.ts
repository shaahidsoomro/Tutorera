import mongoose, { Schema, Document, Types } from "mongoose";

type ModerationState = "pending" | "approved" | "rejected";

export interface IStudentRating extends Document {
  student: Types.ObjectId;
  tutor: Types.ObjectId;
  booking: Types.ObjectId;
  rating: number;
  comment: string;
  moderationStatus: "pending" | "approved" | "rejected";
  moderatedBy?: Types.ObjectId;
  moderatedAt?: Date;
  moderationNote?: string;
  moderationHistory?: { previousStatus: ModerationState; newStatus: ModerationState; by?: Types.ObjectId; at: Date; note?: string }[];
  createdAt: Date;
}

const studentRatingSchema = new Schema<IStudentRating>(
  {
    student: { type: Schema.Types.ObjectId, ref: "User", required: true },
    tutor:   { type: Schema.Types.ObjectId, ref: "User", required: true },
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    rating:  { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true, trim: true, minlength: 10 },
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
  },
  { timestamps: true }
);

// One rating per booking per tutor
studentRatingSchema.index({ booking: 1, tutor: 1 }, { unique: true });

export default mongoose.model<IStudentRating>("StudentRating", studentRatingSchema);