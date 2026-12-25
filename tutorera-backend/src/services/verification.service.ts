import mongoose from "mongoose";
import TutorProfile from "../models/TutorProfile.model";
import TutorDocumentReview from "../models/TutorDocumentReview.model";
import AdminVerificationReview from "../models/AdminVerificationReview.model";
import User from "../models/User.model";
import { sendNotification } from "../utils/socket";
import { logAudit } from "../utils/logAudit";
import { recordStatusEvent } from "./tracking.service";
import { StatusEvent } from "../models/TutorApplicationStatusHistory.model";
import { gapReasonFor, hasComponentEvidence, isValidOverrideReason, OVERRIDE_REASON_MIN_LENGTH } from "./tutorEvidence.service";
import { safeMarkReverificationVerified } from "./tutorReverification.service";

/** Thrown when an approval has no stored document and no valid override reason (audit T1). */
export class EvidenceRequiredError extends Error {
  readonly statusCode = 422;
  constructor(public readonly component: string, public readonly missing: string[]) {
    super(`Cannot approve ${component}: no document is on file. Pass an overrideReason of at least ${OVERRIDE_REASON_MIN_LENGTH} characters to approve without one.`);
  }
}

const COMPONENTS = ["cnic", "degree", "demoVideo", "police"] as const;
type VerificationComponent = (typeof COMPONENTS)[number];

interface ReviewActor {
  id: string;
  name: string;
  role: "admin" | "system";
}

function isPoliceRequired(profile: { teachingMode: string; countryCode?: string }): boolean {
  const inPerson = profile.teachingMode === "in-person" || profile.teachingMode === "both";
  const homeCountries = ["PK", "SA", "AE", "IN", "GB"];
  const country = (profile.countryCode || "PK") as string;
  return inPerson && homeCountries.includes(country);
}

function getComponentField(component: VerificationComponent): string {
  switch (component) {
    case "cnic": return "cnicVerificationStatus";
    case "degree": return "degreeVerificationStatus";
    case "demoVideo": return "demoVideoStatus";
    case "police": return "policeVerificationStatus";
  }
}

function getComponentRejectionField(component: VerificationComponent): string {
  switch (component) {
    case "cnic": return "cnicRejectionReason";
    case "degree": return "degreeRejectionReason";
    case "demoVideo": return "demoVideoRejectionReason";
    case "police": return "policeRejectionReason";
  }
}

function getComponentSubmittedField(component: VerificationComponent): string {
  switch (component) {
    case "cnic": return "cnicSubmittedAt";
    case "degree": return "degreeSubmittedAt";
    case "demoVideo": return "demoVideoSubmittedAt";
    case "police": return "policeSubmittedAt";
  }
}

function getComponentReviewedField(component: VerificationComponent): string {
  switch (component) {
    case "cnic": return "cnicReviewedAt";
    case "degree": return "degreeReviewedAt";
    case "demoVideo": return "demoVideoReviewedAt";
    case "police": return "policeReviewedAt";
  }
}

export async function syncReviewQueueForProfile(tutorProfileId: string): Promise<void> {
  const profile = await TutorProfile.findById(tutorProfileId).lean();
  if (!profile) return;

  const tutorId = (profile as any).user;
  const now = new Date();

  for (const component of COMPONENTS) {
    const statusField = getComponentField(component);
    const currentStatus = (profile as any)[statusField];

    if (currentStatus !== "pending") continue;

    const existing = await TutorDocumentReview.findOne({
      tutor: tutorId,
      tutorProfile: tutorProfileId,
      component,
    }).lean();

    const slaHours = component === "police" ? 48 : 24;

    if (!existing) {
      await TutorDocumentReview.create({
        tutor: tutorId,
        tutorProfile: tutorProfileId,
        component,
        status: "pending",
        priority: 0,
        slaHours,
        slaDeadline: new Date(now.getTime() + slaHours * 60 * 60 * 1000),
        autoEscalated: false,
      });
    } else if (existing.status !== "pending" && existing.status !== "in_review") {
      await TutorDocumentReview.findByIdAndUpdate(existing._id, {
        status: "pending",
        rejectionReason: "",
        completedAt: null,
        priority: 1, // bump priority for resubmissions
        slaHours,
        slaDeadline: new Date(now.getTime() + slaHours * 60 * 60 * 1000),
        autoEscalated: false,
      });
    }
  }
}

export async function getReviewQueue(filters: {
  status?: string;
  component?: string;
  assignedTo?: string;
  page: number;
  limit: number;
  search?: string;
}): Promise<{ items: unknown[]; total: number; page: number; pages: number }> {
  const page = Math.max(1, filters.page);
  const limit = Math.min(100, Math.max(1, filters.limit));
  const skip = (page - 1) * limit;

  const query: Record<string, unknown> = {};

  if (filters.status && filters.status !== "all") {
    query.status = filters.status;
  }
  if (filters.component && filters.component !== "all") {
    query.component = filters.component;
  }
  if (filters.assignedTo && filters.assignedTo !== "unassigned") {
    query.assignedTo = new mongoose.Types.ObjectId(filters.assignedTo);
  } else if (filters.assignedTo === "unassigned") {
    query.assignedTo = { $exists: false };
  }

  const items = await TutorDocumentReview.find(query)
    .populate("tutor", "name email countryCode city applicationId")
    .populate("tutorProfile", "verificationStatus onboardingComplete")
    .populate("assignedTo", "name email")
    .sort({ priority: -1, createdAt: 1 })
    .skip(skip)
    .limit(limit)
    .lean();

  const total = await TutorDocumentReview.countDocuments(query);

  return {
    items,
    total,
    page,
    pages: Math.ceil(total / limit),
  };
}

export async function getReviewQueueItem(id: string): Promise<any | null> {
  return TutorDocumentReview.findById(id)
    .populate("tutor", "name email phone countryCode city")
    .populate("tutorProfile")
    .populate("assignedTo", "name email")
    .lean();
}

export async function assignReviewItem(
  reviewId: string,
  adminId: string,
  actor: ReviewActor
): Promise<any> {
  const item = await TutorDocumentReview.findById(reviewId);
  if (!item) {
    throw new Error("Review item not found");
  }

  item.assignedTo = new mongoose.Types.ObjectId(adminId);
  item.assignedAt = new Date();
  item.status = "in_review";
  await item.save();

  await logAudit({
    action: "verification_review_assigned",
    actor: actor.name,
    actorId: actor.id,
    entity: "TutorDocumentReview",
    targetId: reviewId,
  });

  return item;
}

export async function approveComponent(
  reviewId: string,
  actor: ReviewActor,
  io?: import("socket.io").Server,
  options: { overrideReason?: string } = {}
): Promise<any> {
  const item = await TutorDocumentReview.findById(reviewId);
  if (!item) {
    throw new Error("Review item not found");
  }

  const profile = await TutorProfile.findById(item.tutorProfile);
  if (!profile) {
    throw new Error("Tutor profile not found");
  }

  const component = item.component as VerificationComponent;
  const previousStatus = item.status;
  const statusField = getComponentField(component);
  const reviewedField = getComponentReviewedField(component);

  const overridden = !hasComponentEvidence(profile, component);
  if (overridden && !isValidOverrideReason(options.overrideReason)) {
    throw new EvidenceRequiredError(component, [gapReasonFor(component)]);
  }

  (profile as any)[statusField] = "approved";
  (profile as any)[reviewedField] = new Date();

  // Reads for notification can happen before the transaction since they are
  // read-only and the tutorUser is also needed inside the session for the audit.
  const tutorUser = await User.findById(item.tutor).select("name email applicationId");

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await profile.save({ validateBeforeSave: false, session });
      item.status = "approved";
      item.completedAt = new Date();
      await item.save({ session });
      await AdminVerificationReview.create([{
        tutor: item.tutor,
        tutorProfile: item.tutorProfile,
        admin: new mongoose.Types.ObjectId(actor.id),
        component,
        decision: "approved",
        previousStatus,
        newStatus: "approved",
      }], { session });
      await recordStatusEvent({
        tutorId: item.tutor.toString(),
        tutorProfileId: item.tutorProfile.toString(),
        actor: { name: actor.name, role: "admin", id: actor.id },
        event: `${component.toUpperCase()}_VERIFIED` as StatusEvent,
        message: `${component.toUpperCase()} approved by admin`,
        statusAfter: "approved",
      }, session);
      await logAudit({
        action: "verification_component_approved",
        actor: actor.name,
        actorId: actor.id,
        entity: "TutorProfile",
        targetId: item.tutorProfile.toString(),
        targetName: tutorUser?.name || "Tutor",
        metadata: overridden ? { component, overrideReason: options.overrideReason!.trim(), withoutDocument: true } : { component },
      }, session);
      await cleanupDuplicateQueueItems(item.tutor, item.tutorProfile, component, session);
    });
  } finally {
    await session.endSession();
  }

  // Re-verification bookkeeping (audit T1): status only, never alters visibility.
  await safeMarkReverificationVerified(item.tutorProfile);

  // Notifications are outside the transaction: they are best-effort and must
  // not roll back committed verification state if the delivery service is down.
  if (tutorUser && io) {
    await sendNotification(io, tutorUser._id.toString(), {
      title: `${component.toUpperCase()} Verified`,
      message: `Your ${component} document has been approved.`,
      type: "verification",
      link: "/tutor/application-status",
    });
  }

  return profile;
}

export async function rejectComponent(
  reviewId: string,
  rejectionReason: string,
  actor: ReviewActor,
  io?: import("socket.io").Server
): Promise<any> {
  if (!rejectionReason || !rejectionReason.trim()) {
    throw new Error("Rejection reason is required");
  }

  const item = await TutorDocumentReview.findById(reviewId);
  if (!item) {
    throw new Error("Review item not found");
  }

  const profile = await TutorProfile.findById(item.tutorProfile);
  if (!profile) {
    throw new Error("Tutor profile not found");
  }

  const component = item.component as VerificationComponent;
  const previousStatus = item.status;
  const statusField = getComponentField(component);
  const rejectionField = getComponentRejectionField(component);
  const reviewedField = getComponentReviewedField(component);

  // The decision is computed once, from the pre-rejection state, and applied
  // inside the transaction callback. A transient transaction retry re-applies it:
  // mongoose treats a document as saved after an aborted attempt (and the
  // pre-save hook has already flipped isVerified in memory), so without this the
  // retried attempt would silently drop the profile write.

  // T2: Rejecting a live tutor's core document must remove them from the
  // marketplace. CNIC, Degree and Demo Video are mandatory for marketplace
  // approval — rejecting any one of them revokes verification eligibility.
  const coreComponents = ["cnic", "degree", "demoVideo"];
  const revokeMarketplace = coreComponents.includes(component) &&
    (profile.isVerified === true || profile.marketplaceEligible === true);
  const applyRejection = () => {
    const touched: string[] = [statusField, rejectionField, reviewedField];
    (profile as any)[statusField] = "rejected";
    (profile as any)[rejectionField] = rejectionReason.trim();
    (profile as any)[reviewedField] = new Date();
    if (revokeMarketplace) {
      profile.isVerified = false;
      profile.marketplaceEligible = false;
      profile.verificationStatus = "rejected";
      // An explicit rejection overrides a blanket exemption (the pre-save hook
      // would otherwise keep an exempt tutor verified and visible).
      profile.adminApprovalExempt = false;
      touched.push("isVerified", "marketplaceEligible", "verificationStatus", "adminApprovalExempt");
    }
    for (const path of touched) (profile as any).markModified?.(path);
  };

  const tutorUser = await User.findById(item.tutor).select("name email applicationId");

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      applyRejection();
      await profile.save({ validateBeforeSave: false, session });
      item.status = "rejected";
      item.rejectionReason = rejectionReason.trim();
      item.completedAt = new Date();
      for (const path of ["status", "rejectionReason", "completedAt"]) (item as any).markModified?.(path);
      await item.save({ session });
      await AdminVerificationReview.create([{
        tutor: item.tutor,
        tutorProfile: item.tutorProfile,
        admin: new mongoose.Types.ObjectId(actor.id),
        component,
        decision: "rejected",
        previousStatus,
        newStatus: "rejected",
        rejectionReason: rejectionReason.trim(),
      }], { session });
      await recordStatusEvent({
        tutorId: item.tutor.toString(),
        tutorProfileId: item.tutorProfile.toString(),
        actor: { name: actor.name, role: "admin", id: actor.id },
        event: `${component.toUpperCase()}_REJECTED` as StatusEvent,
        message: `${component.toUpperCase()} rejected: ${rejectionReason}`,
        statusAfter: "rejected",
      }, session);
      await logAudit({
        action: "verification_component_rejected",
        actor: actor.name,
        actorId: actor.id,
        entity: "TutorProfile",
        targetId: item.tutorProfile.toString(),
        targetName: tutorUser?.name || "Tutor",
        metadata: { component, reason: rejectionReason },
      }, session);
      await cleanupDuplicateQueueItems(item.tutor, item.tutorProfile, component, session);
    });
  } finally {
    await session.endSession();
  }

  if (tutorUser && io) {
    await sendNotification(io, tutorUser._id.toString(), {
      title: `${component.toUpperCase()} Rejected`,
      message: `Your ${component} document was rejected: ${rejectionReason}`,
      type: "verification",
      link: "/tutor/application-status",
    });
  }

  return profile;
}

export async function escalateReviewItem(
  reviewId: string,
  actor: ReviewActor
): Promise<any> {
  const item = await TutorDocumentReview.findById(reviewId);
  if (!item) {
    throw new Error("Review item not found");
  }

  const previousStatus = item.status;
  item.status = "escalated";
  item.autoEscalated = true;
  item.adminNotes = item.adminNotes
    ? `${item.adminNotes}\n[Escalated by ${actor.name}]`
    : `[Escalated by ${actor.name}]`;
  await item.save();

  await AdminVerificationReview.create({
    tutor: item.tutor,
    tutorProfile: item.tutorProfile,
    admin: new mongoose.Types.ObjectId(actor.id),
    component: item.component,
    decision: "escalated",
    previousStatus,
    newStatus: "escalated",
  });

  await logAudit({
    action: "verification_review_escalated",
    actor: actor.name,
    actorId: actor.id,
    entity: "TutorDocumentReview",
    targetId: reviewId,
    metadata: { component: item.component },
  });

  return item;
}

export async function getReviewHistory(tutorProfileId: string): Promise<any[]> {
  const reviews = await AdminVerificationReview.find({ tutorProfile: tutorProfileId })
    .populate("admin", "name email")
    .sort({ createdAt: -1 })
    .lean();

  return reviews.map((r) => ({
    id: r._id.toString(),
    component: r.component,
    decision: r.decision,
    previousStatus: r.previousStatus,
    newStatus: r.newStatus,
    rejectionReason: r.rejectionReason,
    internalNotes: r.internalNotes,
    reviewedAt: r.createdAt,
    reviewedBy: (r.admin as any)?.name || "System",
  }));
}

async function cleanupDuplicateQueueItems(
  tutorId: mongoose.Types.ObjectId,
  tutorProfileId: mongoose.Types.ObjectId,
  component: string,
  session?: mongoose.ClientSession
): Promise<void> {
  const opts = session ? { session } : {};
  const current = await TutorDocumentReview.findOne({
    tutor: tutorId,
    tutorProfile: tutorProfileId,
    component: component as any,
  }, null, opts).sort({ createdAt: -1 });

  if (!current) return;

  await TutorDocumentReview.deleteMany({
    tutor: tutorId,
    tutorProfile: tutorProfileId,
    component: component as any,
    _id: { $ne: current._id },
  }, opts);
}

/** Keep the operational review queue aligned when a reviewer acts from the
 * application case view instead of the dedicated queue. The profile remains
 * the source of truth; this merely prevents the two admin surfaces drifting. */
export async function syncReviewQueueComponent(
  tutorProfileId: string,
  component: VerificationComponent,
  status: "pending" | "in_review" | "approved" | "rejected" | "escalated",
  rejectionReason?: string
): Promise<void> {
  if (status === "pending") {
    await syncReviewQueueForProfile(tutorProfileId);
    return;
  }

  const item = await TutorDocumentReview.findOne({ tutorProfile: tutorProfileId, component });
  if (!item || item.status === status) return;

  item.status = status;
  item.completedAt = status === "approved" || status === "rejected" ? new Date() : undefined;
  item.rejectionReason = status === "rejected" ? (rejectionReason || "").trim() : "";
  await item.save();
}
