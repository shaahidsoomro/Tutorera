import { Response } from "express";
import mongoose, { Types } from "mongoose";
import RefundRequest from "../models/RefundRequest.model";
import { RecoveryError, createTutorRecovery, notifyTutorRecoveryCreated } from "../services/tutorRecovery.service";
import { toCents } from "../utils/money";
import { AuthRequest } from "../types";
import GuaranteeClaim from "../models/GuaranteeClaim.model";
import Booking from "../models/Booking.model";
import Review from "../models/Review.model";
import { readFileSync, unlinkSync } from "fs";
import { verifyFileSignature } from "../middlewares/upload.middleware";
import { uploadToCloudinary, getSignedDeliveryUrl } from "../utils/uploadToCloudinary";
import { hasPermission } from "../config/rbac";
import User from "../models/User.model";
import sendEmail from "../utils/sendEmail";
import { renderTransactionalEmail } from "../utils/emailBrand";
import { formatMoney } from "../utils/emailTemplates";
import { LEGAL_CONFIG } from "../config/legal";
import { logAudit } from "../utils/logAudit";

// Evidence rules. New claims carry `evidence { statement, attachments[] }` and
// are complete only with a statement of >= 20 chars AND at least one attachment.
// Legacy claims (no `evidence` field) keep the old minimal rule: reason + details >= 20 chars.
export const MIN_EVIDENCE_DETAILS_LENGTH = 20;
export const MAX_EVIDENCE_ATTACHMENTS = 5;
// Same document types/size the existing document upload accepts (no video).
export const EVIDENCE_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
export const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;

export const isClaimEvidenceComplete = (claim: {
  reason?: string;
  details?: string;
  evidence?: { statement?: string; attachments?: unknown[] } | null;
}): boolean => {
  if (!claim.reason?.trim()) return false;
  if (!claim.evidence) return (claim.details?.trim().length ?? 0) >= MIN_EVIDENCE_DETAILS_LENGTH;
  return (claim.evidence.statement?.trim().length ?? 0) >= MIN_EVIDENCE_DETAILS_LENGTH
    && (claim.evidence.attachments?.length ?? 0) >= 1;
};

// Seconds a signed evidence URL stays valid.
export const EVIDENCE_URL_TTL_SECONDS = 600;

// Evidence files are private. Claim responses never carry a permanent URL for
// them: each attachment is returned as metadata only (key, fileName, ...) and
// the file is fetched through GET /guarantee/claims/:id/evidence/:key/url.
// Legacy attachments (uploaded before private storage; `private` not set) already
// have a public url: they are returned unchanged but flagged `legacy: true`.
const sanitizeAttachment = (a: any) => {
  const { url, private: isPrivate, migratedFromKey: _mk, migratedAt: _ma, ...rest } = a;
  return isPrivate ? { ...rest, private: true, legacy: false } : { ...rest, url, legacy: true };
};
export const serializeClaim = (claim: any): any => {
  const o = typeof claim?.toObject === "function" ? claim.toObject() : claim;
  if (o?.evidence?.attachments) o.evidence = { ...o.evidence, attachments: o.evidence.attachments.map(sanitizeAttachment) };
  return o;
};

// The claimant is the booking's student or the parent linked to the booking
// (Booking.parent, set from the request owner on parent-posted requests).
// A learner who is neither is not authorised.
const claimantFilter = (userId: any) => ({ $or: [{ student: userId }, { parent: userId }] });

// @desc    Submit a first session guarantee claim
// @route   POST /api/guarantee/claim
// @access  Private (student)
export const submitClaim = async (req: AuthRequest, res: Response): Promise<void> => {
  const { bookingId, reason, details, evidence } = req.body;

  if (!bookingId || !reason) {
    res.status(400).json({ success: false, message: "Booking ID and reason are required." });
    return;
  }

  // Verify booking exists, belongs to this student, is completed, and is first session
  const booking = await Booking.findOne({
    _id: bookingId,
    ...claimantFilter(req.user?._id),
    status: "completed",
    isFirstSession: true,
  }).populate("tutor", "name email");

  if (!booking) {
    res.status(404).json({
      success: false,
      message: "Booking not found or not eligible for guarantee claim.",
    });
    return;
  }

  // Check if claim already submitted for this booking
  const existing = await GuaranteeClaim.findOne({ booking: bookingId });
  if (existing) {
    res.status(400).json({
      success: false,
      message: "A guarantee claim has already been submitted for this session.",
    });
    return;
  }

  const tutor = booking.tutor as unknown as { _id: Types.ObjectId; name: string; email: string };

  const claim = await GuaranteeClaim.create({
    student: req.user?._id,
    booking: bookingId,
    tutor: tutor._id,
    reason,
    details: details || "",
    evidence: { statement: evidence?.statement ?? details ?? "", attachments: [] },
  });

  // Hold the tutor payout on this booking while the claim is open so money
  // cannot be paid out before the guarantee remedy is decided.
  // Never touch a payout that has already been released/paid.
  await Booking.findOneAndUpdate(
    { _id: bookingId, payoutStatus: { $in: ["pending", "approved", "failed"] } },
    { $set: { payoutStatus: "held", payoutNote: "Guarantee claim open — payout held" } },
  );

  const formattedAmount = formatMoney(booking.amount, booking.currency || "USD");
  const adminRecipient = process.env.EMAIL_USER || LEGAL_CONFIG.PLATFORM_SUPER_ADMIN_EMAIL;

  // Email to admin
  const adminSubject = `[TUTORERA Guarantee] New Claim: ${req.user?.name}`;
  const adminHtml = renderTransactionalEmail({
    subject: adminSubject,
    emailCategory: "Guarantee Claim",
    emailHeading: "First Session Guarantee Claim",
    emailSubheading: `Submitted by ${req.user?.name} for booking ${bookingId}.`,
    firstName: "Trust & Safety Team",
    openingMessage: "A student has filed a First Session Satisfaction Guarantee claim requesting review and remedy.",
    mainMessage: details ? `Student Statement:\n"${details}"` : "Please review the session details and determine whether to grant session credit or refund.",
    detailsCard: {
      title: "Claim Summary",
      rows: [
        { label: "Student", value: `${req.user?.name} (${req.user?.email})`, highlight: true },
        { label: "Tutor", value: `${tutor.name} (${tutor.email})` },
        { label: "Booking ID", value: bookingId, highlight: true },
        { label: "Session Amount", value: formattedAmount },
        { label: "Claim Reason", value: reason },
        { label: "Status", value: "Under Review", isStatus: true, statusVariant: "warning" },
      ],
    },
    cta: { label: "Review Claim in Admin Panel", url: "https://tutorera.ac.pk/admin" },
    includeSecurityNotice: false,
    deliverability: "Administrative dispatch for satisfaction guarantee management.",
  });

  await sendEmail({
    to: adminRecipient,
    subject: adminSubject,
    html: adminHtml,
    eventType: "safety.case_created",
  });

  // Confirmation email to student
  const studentSubject = "Your Guarantee Claim Has Been Received — TUTORERA";
  const studentHtml = renderTransactionalEmail({
    subject: studentSubject,
    emailCategory: "Guarantee Update",
    emailHeading: `Claim Received, ${req.user?.name}`,
    emailSubheading: "Our student satisfaction team is reviewing your claim.",
    firstName: req.user?.name,
    openingMessage: "We have received your First Session Satisfaction Guarantee claim. Our team will review the session records and contact you within 24–48 hours.",
    mainMessage: "If approved, TUTORERA will provide a session credit to try another verified educator or process a complete refund to your original payment method.",
    detailsCard: {
      title: "Claim Reference",
      rows: [
        { label: "Claim Reference", value: `CLM-${bookingId.slice(-8).toUpperCase()}`, highlight: true },
        { label: "Reason", value: reason },
        { label: "Resolution SLA", value: "24–48 Hours" },
        { label: "Status", value: "Under Review", isStatus: true, statusVariant: "info" },
      ],
    },
    cta: { label: "View Booking Details", url: "https://tutorera.ac.pk/dashboard" },
    includeSecurityNotice: false,
    deliverability: "This transactional notification was sent regarding your TUTORERA guarantee claim.",
  });

  await sendEmail({
    to: req.user?.email as string,
    subject: studentSubject,
    html: studentHtml,
    eventType: "safety.case_created",
  });

  res.status(201).json({
    success: true,
    message: "Your guarantee claim has been submitted. We'll review it within 24–48 hours.",
    claim: serializeClaim(claim),
  });
};

// @desc    Add evidence (attachments / statement addendum) to own open claim. Append-only.
// @route   POST /api/guarantee/claims/:id/evidence   (multipart, field "evidence", max ${MAX_EVIDENCE_ATTACHMENTS})
// @access  Private (claim owner: booking student or linked parent)
export const addClaimEvidence = async (req: AuthRequest, res: Response): Promise<void> => {
  const files = ((req.files as Express.Multer.File[] | undefined) ?? []);
  const cleanup = () => files.forEach((f) => { try { unlinkSync(f.path); } catch { /* best effort */ } });
  const claim = await GuaranteeClaim.findById(req.params.id);
  const booking = claim ? await Booking.findOne({ _id: claim.booking, ...claimantFilter(req.user?._id) }).select("_id") : null;
  if (!claim || !booking) {
    cleanup();
    res.status(404).json({ success: false, message: "Claim not found." });
    return;
  }
  if (claim.status !== "pending") {
    cleanup();
    res.status(409).json({ success: false, message: "Evidence can only be added before the claim is decided." });
    return;
  }
  const statementAddendum = typeof req.body?.statement === "string" ? req.body.statement.trim().slice(0, 1000) : "";
  if (!files.length && !statementAddendum) {
    res.status(400).json({ success: false, message: "Provide at least one file or a statement." });
    return;
  }
  const existing = claim.evidence?.attachments?.length ?? 0;
  if (existing + files.length > MAX_EVIDENCE_ATTACHMENTS) {
    cleanup();
    res.status(400).json({ success: false, message: `A claim can have at most ${MAX_EVIDENCE_ATTACHMENTS} attachments.` });
    return;
  }
  const attachments = [];
  try {
    for (const file of files) {
      if (!EVIDENCE_MIME_TYPES.includes(file.mimetype) || file.size > MAX_EVIDENCE_BYTES) {
        res.status(400).json({ success: false, message: "Evidence must be a PDF, JPEG, PNG or WebP file up to 8MB." });
        return;
      }
      const buffer = readFileSync(file.path);
      const { valid, detectedType } = await verifyFileSignature(buffer, EVIDENCE_MIME_TYPES);
      if (!valid) {
        res.status(400).json({ success: false, message: `File content does not match an allowed type (detected: ${detectedType || "unknown"}).` });
        return;
      }
      const uploaded = await uploadToCloudinary(buffer, "tutorera/guarantee-evidence", "auto", true);
      // Private ("authenticated") asset: deliberately do NOT keep uploaded.secure_url.
      attachments.push({
        private: true,
        resourceType: (uploaded.resource_type as "image" | "raw" | "video") || "image",
        format: uploaded.format,
        key: uploaded.public_id,
        fileName: file.originalname.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 200),
        mimeType: detectedType as string,
        sizeBytes: file.size,
        uploadedAt: new Date(),
      });
    }
  } finally {
    cleanup();
  }

  // Append-only and atomic: only while still pending and under the cap.
  const update: Record<string, unknown> = {};
  if (attachments.length) update.$push = { "evidence.attachments": { $each: attachments } };
  const current = claim.evidence?.statement ?? claim.details ?? "";
  if (statementAddendum) update.$set = { "evidence.statement": `${current}${current ? "\n\n" : ""}[Added ${new Date().toISOString().slice(0, 10)}] ${statementAddendum}` };
  const updated = await GuaranteeClaim.findOneAndUpdate(
    { _id: claim._id, status: "pending", $expr: { $lte: [{ $add: [{ $size: { $ifNull: ["$evidence.attachments", []] } }, attachments.length] }, MAX_EVIDENCE_ATTACHMENTS] } },
    update,
    { returnDocument: "after" },
  );
  if (!updated) {
    res.status(409).json({ success: false, message: "Claim changed while uploading; reload and retry." });
    return;
  }
  await logAudit({
    action: "guarantee_claim_evidence_added",
    actor: req.user?.name || "Student",
    actorId: req.user?._id?.toString(),
    entity: "GuaranteeClaim",
    targetId: claim._id.toString(),
    metadata: { bookingId: claim.booking.toString(), attachments: attachments.map((a) => ({ key: a.key, fileName: a.fileName, mimeType: a.mimeType, sizeBytes: a.sizeBytes })), statementAdded: Boolean(statementAddendum) },
  });
  res.status(200).json({ success: true, claim: serializeClaim(updated) });
};

// @desc    Short-lived signed URL for one evidence attachment
// @route   GET /api/guarantee/claims/:id/evidence/:attachmentKey/url   (attachmentKey is URL-encoded)
// @access  Private (claim owner: booking student/parent, or admin with claims.read / claims.manage)
export const getClaimEvidenceUrl = async (req: AuthRequest, res: Response): Promise<void> => {
  const notFound = () => res.status(404).json({ success: false, message: "Evidence not found." });
  const claimId = String(req.params.id);
  if (!Types.ObjectId.isValid(claimId)) return void notFound();
  const claim = await GuaranteeClaim.findById(claimId);
  if (!claim) return void notFound();

  const user = req.user;
  const isAdminViewer = user?.role === "admin"
    && (hasPermission(user.adminRole, user.adminPermissions, "claims.read")
      || hasPermission(user.adminRole, user.adminPermissions, "claims.manage"));
  let allowed = isAdminViewer;
  if (!allowed && user) {
    const owned = await Booking.exists({ _id: claim.booking, ...claimantFilter(user._id) });
    allowed = Boolean(owned);
  }
  if (!allowed) return void notFound();

  const key = String(req.params.attachmentKey);
  const attachment = claim.evidence?.attachments?.find((a) => a.key === key);
  if (!attachment) return void notFound();

  const legacy = !attachment.private;
  if (isAdminViewer) {
    // Audit admin views. Only metadata is logged: never the signed URL.
    await logAudit({
      action: "guarantee_claim_evidence_viewed",
      actor: user?.name || "Admin",
      actorId: user?._id?.toString(),
      entity: "GuaranteeClaim",
      targetId: claim._id.toString(),
      metadata: { key: attachment.key, fileName: attachment.fileName, legacy },
    });
  }

  res.setHeader("Cache-Control", "no-store");
  if (legacy) {
    res.status(200).json({ success: true, legacy: true, url: attachment.url, fileName: attachment.fileName, mimeType: attachment.mimeType });
    return;
  }
  const url = getSignedDeliveryUrl(attachment.key, attachment.resourceType || "image", attachment.format || "", EVIDENCE_URL_TTL_SECONDS);
  res.status(200).json({
    success: true,
    legacy: false,
    url,
    expiresAt: new Date(Date.now() + EVIDENCE_URL_TTL_SECONDS * 1000).toISOString(),
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
  });
};

export const getMyClaims = async (req: AuthRequest, res: Response): Promise<void> => {
  const claims = await GuaranteeClaim.find({ student: req.user?._id })
    .populate("booking", "amount studentTotal currency createdAt subject")
    .populate("tutor", "name")
    .sort("-createdAt");

  res.status(200).json({ success: true, total: claims.length, claims: claims.map(serializeClaim) });
};

// @desc    Get all guarantee claims (admin)
// @route   GET /api/guarantee/claims
// @access  Private (admin)
export const getClaims = async (req: AuthRequest, res: Response): Promise<void> => {
  const claims = await GuaranteeClaim.find()
    .populate("student", "name email")
    .populate("tutor", "name email")
    .populate("booking")
    .sort("-createdAt");

  res.status(200).json({ success: true, count: claims.length, claims: claims.map(serializeClaim) });
};

export const getAllClaims = getClaims;

// @desc    Update claim status (admin)
// @route   PATCH /api/guarantee/claims/:id
// @access  Private (admin)
export const updateClaimStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  const { status, adminNote } = req.body;
  const remedyType = ["none", "refund", "credit", "replacement_session"].includes(req.body?.remedyType) ? (req.body.remedyType as "none" | "refund" | "credit" | "replacement_session") : "none";
  const remedyAmount = Number(req.body?.remedyAmount);
  const acknowledgeRecovery = req.body?.acknowledgeRecovery === true;

  if (!["approved", "rejected"].includes(status)) {
    res.status(400).json({ success: false, message: "Status must be 'approved' or 'rejected'." });
    return;
  }

  const claim = await GuaranteeClaim.findById(req.params.id).populate("student", "name email");
  if (!claim) {
    res.status(404).json({ success: false, message: "Claim not found" });
    return;
  }

  // State guard: only a pending claim can be resolved. Prevents double
  // resolution and flipped decisions after a claim was already decided.
  if (claim.status !== "pending") {
    res.status(409).json({
      success: false,
      message: `Claim already ${claim.status} — cannot transition to ${status}.`,
    });
    return;
  }

  // Approval gate: the student's feedback for this booking must exist (not
  // rejected by an admin) and the claim's evidence must be complete. Rejection
  // is never gated. Approval does NOT release the payout; it stays held until an
  // admin explicitly releases or reverses it.
  if (status === "approved") {
    // One student-side rating exists per booking (parent or learner), so match on the booking.
    const feedback = await Review.exists({ booking: claim.booking, moderationStatus: { $ne: "rejected" } });
    if (!feedback) {
      res.status(409).json({ success: false, message: "Cannot approve: the student has not provided feedback for this booking." });
      return;
    }
    if (!isClaimEvidenceComplete(claim)) {
      res.status(409).json({ success: false, message: `Cannot approve: claim evidence is incomplete (a reason, a statement of at least ${MIN_EVIDENCE_DETAILS_LENGTH} characters and at least one attachment are required).` });
      return;
    }
  }

  // Tutor-recovery rule: a receivable is created from a claim ONLY when (1) it is approved with a monetary remedy of
  // type "credit" (money value returned to the student outside the refund path) with an explicit amount, (2) the booking
  // payout is already processing/paid, (3) the admin acknowledged recovery, and (4) no RefundRequest exists for the
  // booking (the refund path owns the receivable for refunds: remedyType "refund" or any existing request). Nothing is
  // created otherwise; createTutorRecovery is idempotent per claim and guards across sources.
  const monetary = status === "approved" && (remedyType === "credit" || remedyType === "refund");
  if (monetary && !(Number.isFinite(remedyAmount) && remedyAmount > 0 && toCents(remedyAmount) <= toCents(((await Booking.findById(claim.booking).select("studentTotal"))?.studentTotal) ?? 0))) {
    res.status(400).json({ success: false, message: "A monetary remedy needs remedyAmount > 0 and not above what the student paid for the booking." });
    return;
  }

  const now = new Date();
  const session = await mongoose.startSession();
  let recoveryNote = "none";
  let createdRecovery: Awaited<ReturnType<typeof createTutorRecovery>>["recovery"] | undefined;
  try {
    await session.withTransaction(async () => {
      createdRecovery = undefined;
      recoveryNote = "none";
      // Atomic pending -> decided transition: a replayed or concurrent decision matches nothing.
      const decided = await GuaranteeClaim.findOneAndUpdate(
        { _id: claim._id, status: "pending" },
        { $set: { status, adminNote: adminNote || "", resolvedAt: now, resolvedBy: req.user?._id, ...(status === "approved" ? { remedyType, ...(monetary ? { remedyAmount } : {}) } : {}) } },
        { returnDocument: "after", session },
      );
      if (!decided) throw Object.assign(new Error("Claim already decided."), { statusCode: 409 });

      // Release or maintain the payout hold based on the decision.
      // Rejected → release hold so the tutor can be paid.
      // Approved → keep the hold (released only by an explicit admin action); a paid/processing payout is never touched.
      if (status === "rejected") {
        // Only release a hold this claim placed; never resurrect a paid/processing payout.
        await Booking.findOneAndUpdate(
          { _id: claim.booking, payoutStatus: "held" },
          { $set: { payoutStatus: "pending", payoutNote: "Guarantee claim rejected — payout released" } },
          { session },
        );
      } else if (monetary) {
        const booking = await Booking.findById(claim.booking).select("payoutStatus").session(session);
        if (!booking || !["processing", "paid"].includes(booking.payoutStatus)) {
          recoveryNote = "payout_unpaid_no_recovery";
        } else if (remedyType === "refund" || (await RefundRequest.exists({ booking: claim.booking, status: { $ne: "rejected" } }).session(session))) {
          recoveryNote = "refund_path_owns_recovery";
        } else if (!acknowledgeRecovery) {
          throw new RecoveryError(409, "RECOVERY_ACKNOWLEDGEMENT_REQUIRED", "The tutor payout is already processing/paid. Resubmit with acknowledgeRecovery: true to approve the monetary remedy and recover the amount from the tutor's next payout.");
        } else {
          const { recovery, created } = await createTutorRecovery({
            bookingId: claim.booking, source: "guarantee_claim", sourceId: claim._id, amountOwed: remedyAmount,
            createdBy: req.user?._id, note: "First-session guarantee claim approved with a monetary remedy after the tutor payout was processing/paid", session,
          });
          await GuaranteeClaim.updateOne({ _id: claim._id }, { $set: { tutorRecovery: recovery._id } }, { session });
          claim.tutorRecovery = recovery._id as Types.ObjectId;
          recoveryNote = created ? "recovery_created" : "recovery_already_exists";
          if (created) createdRecovery = recovery;
        }
      }
      claim.status = status;
      claim.adminNote = adminNote || "";
      claim.resolvedAt = now;
      claim.resolvedBy = req.user?._id;
      claim.remedyType = status === "approved" ? remedyType : undefined;
      claim.remedyAmount = monetary ? remedyAmount : undefined;

      await logAudit({
        action: `guarantee_claim_${status}`,
        actor: req.user?.name || "Admin",
        actorId: req.user?._id?.toString(),
        entity: "GuaranteeClaim",
        targetId: claim._id.toString(),
        targetName: (claim.student as { name?: string } | null)?.name || claim.student?.toString(),
        metadata: { bookingId: claim.booking.toString(), decision: status, adminNote, remedyType, remedyAmount: monetary ? remedyAmount : undefined, recovery: recoveryNote, tutorRecovery: claim.tutorRecovery?.toString() },
      }, session);
    });
  } catch (error) {
    if (error instanceof RecoveryError) { res.status(error.statusCode).json({ success: false, code: error.code, message: error.message }); return; }
    if ((error as { statusCode?: number }).statusCode === 409) { res.status(409).json({ success: false, message: "Claim already decided — cannot transition again." }); return; }
    throw error;
  } finally { await session.endSession(); }
  if (createdRecovery) await notifyTutorRecoveryCreated(createdRecovery);

  // Email student about the decision
  const student = claim.student as unknown as { name: string; email: string };
  if (status === "approved") {
    const approvedSubject = "Your Guarantee Claim Was Approved — TUTORERA";
    const approvedHtml = renderTransactionalEmail({
      subject: approvedSubject,
      emailCategory: "Guarantee Resolution",
      emailHeading: "Claim Approved",
      emailSubheading: "Your first session satisfaction guarantee claim has been approved.",
      firstName: student.name,
      openingMessage: "Great news! Your First Session Guarantee claim has been reviewed and approved by our satisfaction team.",
      mainMessage: adminNote ? `Advisory Note:\n"${adminNote}"` : "Our support desk will coordinate your replacement session credit or process your refund to your original payment method.",
      detailsCard: {
        title: "Resolution Details",
        rows: [
          { label: "Decision", value: "Approved", isStatus: true, statusVariant: "success" },
          { label: "Next Step", value: "Credit or Refund Processing" },
          { label: "Resolution Date", value: new Date().toLocaleDateString("en-US") },
        ],
      },
      cta: { label: "Visit Dashboard", url: "https://tutorera.ac.pk/dashboard" },
      includeSecurityNotice: false,
      deliverability: "This transactional message was sent regarding your TUTORERA claim resolution.",
    });

    await sendEmail({
      to: student.email,
      subject: approvedSubject,
      html: approvedHtml,
      eventType: "safety.case_resolved",
    });
  } else if (status === "rejected") {
    const rejectedSubject = "Update on Your Guarantee Claim — TUTORERA";
    const rejectedHtml = renderTransactionalEmail({
      subject: rejectedSubject,
      emailCategory: "Guarantee Resolution",
      emailHeading: "Claim Review Update",
      emailSubheading: "We were unable to approve your guarantee claim at this time.",
      firstName: student.name,
      openingMessage: "Our team has reviewed your First Session Guarantee claim along with the lesson records and was unable to approve it under platform guarantee guidelines.",
      mainMessage: adminNote ? `Review Reason:\n"${adminNote}"` : "If you have questions or additional details to share, please reply to this email to speak with a senior supervisor.",
      detailsCard: {
        title: "Claim Status",
        rows: [
          { label: "Decision", value: "Not Approved", isStatus: true, statusVariant: "neutral" },
          { label: "Reason", value: adminNote || "Does not meet guarantee terms" },
        ],
      },
      cta: { label: "Contact Support", url: "mailto:hello@mentisera.pk" },
      includeSecurityNotice: false,
      deliverability: "This message was sent regarding your TUTORERA claim decision.",
    });

    await sendEmail({
      to: student.email,
      subject: rejectedSubject,
      html: rejectedHtml,
      eventType: "safety.case_resolved",
    });
  }

  res.status(200).json({ success: true, claim: serializeClaim(claim) });
};