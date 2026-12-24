// src/controllers/billingDispute.controller.ts
// Thin HTTP layer over services/billingDispute.service.ts.
import { Response } from "express";
import mongoose from "mongoose";
import { AuthRequest } from "../types";
import Booking from "../models/Booking.model";
import SafetyCase from "../models/SafetyCase.model";
import {
  Result, openBillingDispute, partyOf, partyView, submitEvidence, raiseAppeal,
  resolveBillingDispute, reviewAppeal, reopenBillingDispute, appealDeadline,
} from "../services/billingDispute.service";

function send<T>(res: Response, r: Result<T>, okStatus: number, shape: (v: T) => Record<string, unknown>): void {
  if (!r.ok) { res.status(r.status).json(r.body); return; }
  res.status(okStatus).json({ success: true, ...shape(r.value) });
}

/** Admin payloads carry the computed appeal deadline for the frontend. */
const withDeadline = (c: { toObject?: () => Record<string, unknown>; resolution?: { resolvedAt?: Date } }) => ({
  ...(typeof c.toObject === "function" ? c.toObject() : (c as Record<string, unknown>)),
  appealDeadlineAt: appealDeadline(c as Parameters<typeof appealDeadline>[0]),
});

const validId = (v: unknown): v is string => typeof v === "string" && mongoose.isValidObjectId(v);

// @desc    Student/parent/tutor raises a billing dispute on a booking
// @route   POST /api/bookings/:id/dispute
// @access  Private (booking party)
export const raiseBookingDispute = async (req: AuthRequest, res: Response): Promise<void> => {
  const { reason, details, amount } = req.body;
  const userId = req.user?._id;
  if (!reason || typeof reason !== "string" || reason.trim().length < 5) {
    res.status(400).json({ success: false, message: "Please provide a reason for the dispute (min 5 characters)." });
    return;
  }
  if (!validId(req.params.id)) { res.status(404).json({ success: false, message: "Booking not found." }); return; }
  const booking = await Booking.findById(req.params.id);
  if (!booking) { res.status(404).json({ success: false, message: "Booking not found." }); return; }
  const side = partyOf(booking, userId);
  if (!side) { res.status(403).json({ success: false, message: "You are not a party to this booking." }); return; }

  const r = await openBillingDispute({ booking, actorId: userId, side, reason, details: typeof details === "string" ? details : undefined, amount });
  send(res, r, 201, (c) => ({
    message: `Dispute raised. Our team will review it within ${5} working days; the other party has been asked to respond.`,
    caseId: c.caseId, slaDueAt: c.slaDueAt, responseDeadlineAt: c.responseDeadlineAt, disputedAmount: c.disputedAmount,
  }));
};

async function loadPartyCase(req: AuthRequest, res: Response) {
  if (!validId(req.params.id)) { res.status(404).json({ success: false, message: "Booking not found." }); return null; }
  const booking = await Booking.findById(req.params.id);
  if (!booking) { res.status(404).json({ success: false, message: "Booking not found." }); return null; }
  const side = partyOf(booking, req.user?._id);
  if (!side) { res.status(403).json({ success: false, message: "You are not a party to this booking." }); return null; }
  return { booking, side };
}

// @route   GET /api/bookings/:id/dispute
export const getBookingDispute = async (req: AuthRequest, res: Response): Promise<void> => {
  const ctx = await loadPartyCase(req, res);
  if (!ctx) return;
  const c = await SafetyCase.findOne({ booking: ctx.booking._id, caseType: "billing_dispute" });
  if (!c) { res.status(404).json({ success: false, message: "There is no billing dispute on this booking." }); return; }
  res.json({ success: true, dispute: partyView(c, ctx.side) });
};

// @route   POST /api/bookings/:id/dispute/evidence
export const submitDisputeEvidence = async (req: AuthRequest, res: Response): Promise<void> => {
  const ctx = await loadPartyCase(req, res);
  if (!ctx) return;
  const r = await submitEvidence(ctx.booking, req.user?._id, { statement: req.body?.statement, attachments: req.body?.attachments });
  send(res, r, 201, (c) => ({ dispute: partyView(c, ctx.side) }));
};

// @route   POST /api/bookings/:id/dispute/appeal
export const appealBookingDispute = async (req: AuthRequest, res: Response): Promise<void> => {
  const ctx = await loadPartyCase(req, res);
  if (!ctx) return;
  const r = await raiseAppeal(ctx.booking, req.user?._id, req.body?.reason);
  send(res, r, 201, (c) => ({ dispute: partyView(c, ctx.side) }));
};

// ── Admin ──────────────────────────────────────────────────────────────────

// @route   GET /api/admin/billing-disputes   (claims.read)
export const listBillingDisputes = async (req: AuthRequest, res: Response): Promise<void> => {
  const page = Math.max(1, parseInt(String(req.query.page)) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit)) || 20));
  const filter: Record<string, unknown> = { caseType: "billing_dispute" };
  if (typeof req.query.status === "string") filter.status = req.query.status;
  if (req.query.recoveryRequired === "true") filter.recoveryRequired = true;
  const [cases, total] = await Promise.all([
    SafetyCase.find(filter).sort({ slaDueAt: 1 }).skip((page - 1) * limit).limit(limit)
      .select("caseId booking status raisedByRole disputedAmount slaDueAt responseDeadlineAt recoveryRequired resolution.outcome resolution.resolvedAt appeals.status createdAt").lean(),
    SafetyCase.countDocuments(filter),
  ]);
  res.json({ success: true, total, page, pages: Math.ceil(total / limit), cases: cases.map((c) => ({ ...c, appealDeadlineAt: appealDeadline(c as Parameters<typeof appealDeadline>[0]) })) });
};

// @route   GET /api/admin/billing-disputes/:id   (claims.read)
export const getBillingDisputeAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!validId(req.params.id)) { res.status(404).json({ success: false, message: "Billing dispute not found." }); return; }
  const c = await SafetyCase.findOne({ _id: req.params.id, caseType: "billing_dispute" })
    .populate("booking", "paymentStatus payoutStatus studentTotal currency scheduledEndAt status");
  if (!c) { res.status(404).json({ success: false, message: "Billing dispute not found." }); return; }
  res.json({ success: true, dispute: withDeadline(c) });
};

// @route   POST /api/admin/billing-disputes   (claims.manage)  body: bookingId, side, reason, details?, amount?
export const adminOpenBillingDispute = async (req: AuthRequest, res: Response): Promise<void> => {
  const { bookingId, side, reason, details, amount } = req.body ?? {};
  if (!validId(bookingId) || !["student", "tutor"].includes(side)) {
    res.status(400).json({ success: false, message: "bookingId and side (student|tutor) are required." }); return;
  }
  if (typeof reason !== "string" || reason.trim().length < 10) {
    res.status(400).json({ success: false, code: "REASON_REQUIRED", message: "An override reason of at least 10 characters is required." }); return;
  }
  const booking = await Booking.findById(bookingId);
  if (!booking) { res.status(404).json({ success: false, message: "Booking not found." }); return; }
  const r = await openBillingDispute({ booking, actorId: req.user?._id, side, reason, details, amount, admin: { _id: req.user!._id, reason: reason.trim() } });
  send(res, r, 201, (c) => ({ caseId: c.caseId, dispute: c }));
};

// @route   POST /api/admin/billing-disputes/:id/resolve   (claims.manage)
export const resolveBillingDisputeAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!validId(req.params.id)) { res.status(404).json({ success: false, message: "Billing dispute not found." }); return; }
  const r = await resolveBillingDispute(req.params.id, { outcome: req.body?.outcome, reason: req.body?.reason, refundAmount: req.body?.refundAmount }, { _id: req.user!._id, name: req.user?.name });
  send(res, r, 200, (c) => ({ dispute: withDeadline(c) }));
};

// @route   POST /api/admin/billing-disputes/:id/reopen   (claims.manage)
export const reopenBillingDisputeAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!validId(req.params.id)) { res.status(404).json({ success: false, message: "Billing dispute not found." }); return; }
  const r = await reopenBillingDispute(req.params.id, req.body?.reason, { _id: req.user!._id, name: req.user?.name });
  send(res, r, 200, (c) => ({ dispute: withDeadline(c) }));
};

// @route   POST /api/admin/billing-disputes/:id/appeal-review   (claims.manage)
export const reviewBillingDisputeAppeal = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!validId(req.params.id)) { res.status(404).json({ success: false, message: "Billing dispute not found." }); return; }
  const r = await reviewAppeal(req.params.id, req.body ?? {}, { _id: req.user!._id, name: req.user?.name });
  send(res, r, 200, (c) => ({ dispute: withDeadline(c) }));
};
