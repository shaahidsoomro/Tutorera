import mongoose, { Schema, Document, Types } from "mongoose";

export interface IRequest extends Document {
  student: Types.ObjectId;
  // The account that will receive tuition. For a parent-posted requirement,
  // `student` remains the accountable requester and `learner` is the linked child.
  learner?: Types.ObjectId;
  parent?: Types.ObjectId;
  subject: string;
  level: string;
  description: string;
  budget: number;
  maximumBudget?: number;
  pricingUnit: "hour" | "session" | "month" | "course";
  currency: string;
  allowCounterOffers: boolean;
  classGrade?: string; curriculum?: string; examType?: string; studentLevel?: string;
  schoolOfferingId?: string; schoolBoard?: string; schoolQualification?: string; schoolClass?: string; schoolSubject?: string;
  learningObjectives?: string;
  learnerType?: "self" | "child" | "other";
  learningNeed?: "regular_tuition" | "concept_improvement" | "exam_preparation" | "past_papers" | "homework_support" | "revision" | "test_preparation" | "language_practice" | "skill_development" | "other";
  urgency?: "immediately" | "within_3_days" | "within_week" | "flexible";
  countryCode?: string; countryName?: string; state?: string; city?: string; zipCode?: string; timezone?: string;
  scheduleTimezone?: string; scheduledStartAt?: Date; scheduledEndAt?: Date;
  country?: Types.ObjectId; region?: Types.ObjectId; cityRef?: Types.ObjectId; locality?: Types.ObjectId;
  lessonLanguage?: string;
  area?: string; travelRadiusKm?: number;
  location?: { type: string; coordinates: number[] };
  isWorldwideEligible?: boolean;
  preferredTutorCountries?: string[];
  tutorGenderPreference?: "male" | "female" | "none";
  minimumQualification?: string; minimumExperience?: number; preferredLanguage?: string; preferredTutorRating?: number;
  preferredDays?: string[]; preferredStartTime?: string; sessionDurationMinutes?: number;
  sessionsPerWeek?: number; expectedStartDate?: Date;
  teachingMode: "online" | "in-person" | "both";
  schedule: string;
  status: "draft" | "open" | "published" | "receiving_offers" | "negotiating" | "awaiting_parent_approval" | "awaiting_payment" | "booked" | "in_progress" | "completed" | "closed" | "cancelled" | "expired" | "disputed" | "archived";
  publishedAt?: Date;
  expiresAt?: Date;
  expiredAt?: Date;
  extensionCount?: number;
  maxExtensions?: number;
  repostedFromRequestId?: Types.ObjectId;
  archivedAt?: Date;
  legalHold?: boolean;
  moderationStatus?: "none" | "held" | "approved" | "rejected" | "cancelled";
  moderationReason?: string;
  moderatedBy?: Types.ObjectId;
  moderatedAt?: Date;
  moderationCase?: Types.ObjectId;
  moderationPreviousStatus?: string;
  expiryWarningSentAt?: Date;
  day5InterventionSentAt?: Date;
  lossReason?: "no_tutor_supply" | "no_tutor_response" | "budget_mismatch" | "offers_too_expensive" | "location_restriction" | "student_abandoned" | "student_cancelled" | "payment_failed" | "tutor_cancelled" | "request_expired" | "other";
  lossReasonDetail?: string;
  lossSignals?: Record<string, unknown>;
  lossClassifiedAt?: Date;
  acceptedOffer?: Types.ObjectId;
  finalAgreedRate?: number;
  // Captured when a student's accept-offer attempt is redirected into
  // parent-approval before a checkout could be created, so the code they
  // intended to use is still applied once the parent later approves.
  pendingPromoCode?: string;
  targetTutor?: Types.ObjectId;       // set only for direct booking requests
  invitedTutors?: Types.ObjectId[];   // student-selected supply, never public contact data
  isDirect: boolean;                  // flags this as a direct booking, not open bidding
  selectedDate?: string;
  selectedStartTime?: string;
  selectedEndTime?: string;
  createdAt: Date;
  updatedAt: Date;
}

const requestSchema = new Schema<IRequest>(
  {
    student: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    learner: { type: Schema.Types.ObjectId, ref: "User" },
    parent: { type: Schema.Types.ObjectId, ref: "User" },
    subject: { type: String, required: true, trim: true },
    level: {
      type: String,
      required: true,
      // Persist the market-specific level snapshot. A fixed Pakistan-only enum
      // would reject valid values such as GCSE, CBSE, and Key Stage 3.
    },
    description: { type: String, required: true, trim: true },
    budget: { type: Number, required: true, min: 0 },
    maximumBudget: { type: Number, min: 0, select: false },
    pricingUnit: { type: String, enum: ["hour", "session", "month", "course"], default: "hour" },
    currency: { type: String, uppercase: true, trim: true },
    allowCounterOffers: { type: Boolean, default: true },
    classGrade: { type: String, trim: true }, curriculum: { type: String, trim: true }, examType: { type: String, trim: true }, studentLevel: { type: String, trim: true },
    schoolOfferingId: { type: String, index: true }, schoolBoard: { type: String }, schoolQualification: { type: String }, schoolClass: { type: String }, schoolSubject: { type: String },
    learningObjectives: { type: String, trim: true }, 
    learnerType: { type: String, enum: ["self", "child", "other"], default: "self" },
    learningNeed: { type: String, enum: ["regular_tuition", "concept_improvement", "exam_preparation", "past_papers", "homework_support", "revision", "test_preparation", "language_practice", "skill_development", "other"] },
    urgency: { type: String, enum: ["immediately", "within_3_days", "within_week", "flexible"], default: "flexible" },
    countryCode: { type: String, uppercase: true, trim: true },
    countryName: { type: String, trim: true },
    country: { type: Schema.Types.ObjectId, ref: "Country", index: true },
    region: { type: Schema.Types.ObjectId, ref: "Region", index: true },
    cityRef: { type: Schema.Types.ObjectId, ref: "City", index: true },
    locality: { type: Schema.Types.ObjectId, ref: "Locality", index: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    zipCode: { type: String, trim: true },
    timezone: { type: String, trim: true },
    scheduleTimezone: { type: String, trim: true },
    scheduledStartAt: { type: Date, index: true },
    scheduledEndAt: { type: Date },
    lessonLanguage: { type: String, trim: true, default: "English" },
    area: { type: String, trim: true }, 
    travelRadiusKm: { type: Number, min: 0, max: 100 },
    location: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: { type: [Number] },
    },
    isWorldwideEligible: { type: Boolean, default: true },
    preferredTutorCountries: [{ type: String, trim: true }],
    tutorGenderPreference: { type: String, enum: ["male", "female", "none"], default: "none" },
    minimumQualification: { type: String, trim: true }, minimumExperience: { type: Number, min: 0, max: 50 }, preferredLanguage: { type: String, trim: true }, preferredTutorRating: { type: Number, min: 0, max: 5 },
    preferredDays: [{ type: String }], preferredStartTime: { type: String }, sessionDurationMinutes: { type: Number, min: 15, max: 480 }, sessionsPerWeek: { type: Number, min: 1, max: 14 }, expectedStartDate: { type: Date },
    teachingMode: {
      type: String,
      enum: ["online", "in-person", "both"],
      default: "both",
    },
    schedule: { type: String, required: true },
    status: {
      type: String,
      enum: ["draft", "open", "published", "receiving_offers", "negotiating", "awaiting_parent_approval", "awaiting_payment", "booked", "in_progress", "completed", "closed", "cancelled", "expired", "disputed", "archived"],
      default: "open",
    },
    publishedAt: { type: Date },
    expiresAt: { type: Date, index: true },
    expiredAt: { type: Date },
    extensionCount: { type: Number, default: 0, min: 0 },
    maxExtensions: { type: Number, default: 2, min: 0 },
    repostedFromRequestId: { type: Schema.Types.ObjectId, ref: "Request" },
    archivedAt: { type: Date },
    legalHold: { type: Boolean, default: false },
    moderationStatus: { type: String, enum: ["none", "held", "approved", "rejected", "cancelled"], default: "none", index: true },
    moderationReason: { type: String, trim: true, maxlength: 1000 },
    moderatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    moderatedAt: { type: Date },
    moderationCase: { type: Schema.Types.ObjectId, ref: "SafetyCase" },
    moderationPreviousStatus: { type: String },
    expiryWarningSentAt: { type: Date },
    day5InterventionSentAt: { type: Date },
    lossReason: {
      type: String,
      enum: ["no_tutor_supply", "no_tutor_response", "budget_mismatch", "offers_too_expensive", "location_restriction", "student_abandoned", "student_cancelled", "payment_failed", "tutor_cancelled", "request_expired", "other"],
      index: true,
    },
    lossReasonDetail: { type: String, trim: true, maxlength: 500 },
    lossSignals: { type: Schema.Types.Mixed },
    lossClassifiedAt: { type: Date },
    acceptedOffer: { type: Schema.Types.ObjectId, ref: "Bid" },
    finalAgreedRate: { type: Number, min: 0 },
    pendingPromoCode: { type: String, trim: true, uppercase: true },
    targetTutor: { type: Schema.Types.ObjectId, ref: "User", default: null },
    invitedTutors: [{ type: Schema.Types.ObjectId, ref: "User" }],
    isDirect: { type: Boolean, default: false }, 
    selectedDate: { type: String, default: "" },
    selectedStartTime: { type: String, default: "" },
    selectedEndTime: { type: String, default: "" },
  },
  { timestamps: true }
);

// High-performance compound indexes for marketplace freshness & candidate matching
requestSchema.index({ status: 1, expiresAt: 1 });
requestSchema.index({ student: 1, status: 1, createdAt: -1 });
requestSchema.index({ learner: 1, status: 1, createdAt: -1 });
requestSchema.index({ teachingMode: 1, countryCode: 1, status: 1, expiresAt: 1 });
requestSchema.index({ countryCode: 1, cityRef: 1, currency: 1, status: 1, createdAt: -1 });
requestSchema.index({ lossReason: 1, lossClassifiedAt: -1 });
requestSchema.index({ moderationStatus: 1, countryCode: 1, updatedAt: -1 });
requestSchema.index({ invitedTutors: 1, status: 1, expiresAt: 1 });
requestSchema.index({ location: "2dsphere" });

// location.type defaults to "Point" whenever the location subdocument exists
// at all, even if coordinates was never populated. MongoDB's 2dsphere index
// then rejects EVERY save of that document with "Can't extract geo keys" -
// not just location updates - because it can't build an index entry from an
// incomplete GeoJSON Point. Strip an invalid location out before validation.
requestSchema.pre("validate", function () {
  const p = this as any;
  if (p.location && (!Array.isArray(p.location.coordinates) || p.location.coordinates.length !== 2)) {
    p.location = undefined;
  }
});

export default mongoose.model<IRequest>("Request", requestSchema);
