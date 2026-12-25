// src/services/billingDispute.service.ts
// Billing-dispute policy: eligibility, window, evidence exchange, payout hold,
// admin resolution and appeal. Billing disputes are SafetyCase rows with
// caseType "billing_dispute" (one per booking, enforced by a partial unique index).
//
// Money rule: nothing here moves money. Refunds are recorded as an approved
// RefundRequest (the existing externally-settled, two-person refund path) or, when
// that path cannot take the case, as an admin finance task. Payouts that were
// already processing/paid are never clawed back automatically.
import mongoose, { Types } from "mongoose";
import Booking, { IBooking } from "../models/Booking.model";
import SafetyCase, { ISafetyCase, BillingDisputeOutcome } from "../models/SafetyCase.model";
import PaymentLedger from "../models/PaymentLedger.model";
import RefundRequest from "../models/RefundRequest.model";
import User from "../models/User.model";
import { logAudit } from "../utils/logAudit";
import { sendNotification, ioInstance } from "../utils/socket";
import {
  BILLING_DISPUTE_WINDOW_DAYS,
  BILLING_DISPUTE_APPEAL_WINDOW_DAYS,
  BILLING_DISPUTE_RESPONSE_WORKING_DAYS,
  BILLING_DISPUTE_SLA_WORKING_DAYS,
  DISPUTABLE_PAYMENT_STATES,
  HOLDABLE_PAYOUT_STATES,
  MAX_RESPONSES_PER_PARTY,
  MAX_ATTACHMENTS_PER_RESPONSE,
  addWorkingDays,
} from "../config/billingDispute";

export type Side = "student" | "tutor";
export type Fail = { ok: false; status: number; body: Record<string, unknown> };
export type Ok<T> = { ok: true; value: T };
export type Result<T> = Ok<T> | Fail;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type IdLike = any;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): Fail => ({
  ok: false,
  status,
  body: { success: false, code, message, ...extra },
});
const id = (v: unknown): string => String((v as { _id?: unknown })?._id ?? v);
const money = (n: number): number => Math.round(n * 100) / 100;

// ── Notifications (reuses the existing in-app notification helper) ──────────

async function notifyUsers(userIds: unknown[], title: string, message: string, link?: string): Promise<void> {
  const unique = [...new Set(userIds.filter(Boolean).map(id))];
  await Promise.all(unique.map((u) => sendNotification(ioInstance, u, { title, message, type: "payment", link })));
}

async function notifyAdmins(title: string, message: string, link = "/admin/billing-disputes"): Promise<void> {
  const admins = await User.find({ role: "admin", isActive: { $ne: false } }).select("_id").lean();
  await notifyUsers(admins.map((a) => a._id), title, message, link);
}

function sideUserIds(booking: IBooking, side: Side): Types.ObjectId[] {
  return side === "student"
    ? ([booking.student, booking.parent].filter(Boolean) as Types.ObjectId[])
    : [booking.tutor];
}

/** Student side = the student plus the parent on parent-posted bookings. */
export function partyOf(booking: IBooking, userId: IdLike): Side | null {
  const u = id(userId);
  if (id(booking.student) === u || (booking.parent && id(booking.parent) === u)) return "student";
  if (id(booking.tutor) === u) return "tutor";
  return null;
}

// ── Window ─────────────────────────────────────────────────────────────────

/** Latest moment a party may open a dispute, or null when only the payout release bounds it. */
export function disputeWindowEnd(booking: IBooking): Date | null {
  const sessionEnd = booking.scheduledEndAt ?? booking.completedAt;
  if (!sessionEnd) return null;
  return new Date(new Date(sessionEnd).getTime() + BILLING_DISPUTE_WINDOW_DAYS * 86400000);
}

export function isWindowOpen(booking: IBooking, now = new Date()): boolean {
  if (booking.payoutStatus === "paid") return false; // payout released
  const end = disputeWindowEnd(booking);
  return !end || now.getTime() <= end.getTime();
}

// ── Amount cap ─────────────────────────────────────────────────────────────

export async function refundedSoFar(bookingId: IdLike, session?: mongoose.ClientSession): Promise<number> {
  const agg = PaymentLedger.aggregate([
    { $match: { booking: new mongoose.Types.ObjectId(id(bookingId)), eventType: "payment.refunded" } },
    { $group: { _id: null, total: { $sum: "$refundAmount" } } },
  ]);
  const rows = await (session ? agg.session(session) : agg);
  return money(rows[0]?.total ?? 0);
}

export async function disputeCap(booking: IBooking): Promise<number> {
  return Math.max(0, money(booking.studentTotal - (await refundedSoFar(booking._id))));
}

/** Outcome cap: the disputed amount AND what the ledger says is still refundable. */
async function outcomeCap(c: ISafetyCase, booking: IBooking): Promise<number> {
  const remaining = await disputeCap(booking);
  return c.disputedAmount === undefined || c.disputedAmount === null ? remaining : Math.min(c.disputedAmount, remaining);
}

/** Latest moment a party may file its one appeal: appeal window after the current resolution. */
export function appealDeadline(c: Pick<ISafetyCase, "resolution">): Date | null {
  const at = c.resolution?.resolvedAt;
  if (!at) return null;
  return new Date(new Date(at).getTime() + BILLING_DISPUTE_APPEAL_WINDOW_DAYS * 86400000);
}

// ── Payout hold (compare-and-set; never touches paid/processing) ───────────

async function holdPayout(bookingId: IdLike): Promise<{ held: boolean; previous?: string; recovery: boolean }> {
  const before = await Booking.findOneAndUpdate(
    { _id: bookingId, payoutStatus: { $in: [...HOLDABLE_PAYOUT_STATES] } },
    { $set: { payoutStatus: "held" } }
  );
  if (before) return { held: true, previous: before.payoutStatus, recovery: false };
  const current = await Booking.findById(bookingId).select("payoutStatus");
  return { held: false, recovery: !!current && ["processing", "paid"].includes(current.payoutStatus) };
}

async function releasePayoutHold(caseDoc: ISafetyCase): Promise<boolean> {
  if (!caseDoc.payoutHold?.held || !caseDoc.booking) return false;
  const restored = await Booking.findOneAndUpdate(
    { _id: caseDoc.booking, payoutStatus: "held" },
    { $set: { payoutStatus: caseDoc.payoutHold.previousPayoutStatus || "pending" } }
  );
  await SafetyCase.updateOne(
    { _id: caseDoc._id },
    { $set: { "payoutHold.held": false, "payoutHold.releasedAt": new Date() } }
  );
  return !!restored;
}

async function applyHold(caseId: IdLike, bookingId: IdLike, caseNo: string): Promise<{ held: boolean; recovery: boolean }> {
  const h = await holdPayout(bookingId);
  if (h.held) {
    await SafetyCase.updateOne(
      { _id: caseId },
      { $set: { payoutHold: { held: true, previousPayoutStatus: h.previous, heldAt: new Date() } } }
    );
  } else if (h.recovery) {
    await SafetyCase.updateOne(
      { _id: caseId },
      {
        $set: { recoveryRequired: true, recoveryFlaggedAt: new Date() },
        $push: { financeTasks: { type: "payout_recovery", status: "open", note: `Payout already processing/paid when dispute ${caseNo} opened. No automatic clawback. If the dispute ends in a refund, the tutor recovery is created by the REFUND path, not here: when finance records the external settlement on that refund request (POST /admin/refund-requests/:id/external-transfer) the admin must send acknowledgeRecovery: true; the receivable is then created and linked to this case, and this task is closed automatically. Do not raise a separate recovery. Outcomes without a refund (release to tutor, split) never create a receivable automatically.`, createdAt: new Date() } },
      }
    );
    await notifyAdmins("Recovery required on billing dispute", `Dispute ${caseNo}: the tutor payout was already processing/paid. Manual recovery decision needed.`);
  }
  return { held: h.held, recovery: h.recovery };
}

// ── Payment received but unverified: finance verification task ─────────────

async function flagUnverifiedPayment(booking: IBooking, actorId: IdLike): Promise<void> {
  const flagged = await Booking.findOneAndUpdate(
    { _id: booking._id, paymentStatus: "received", flaggedForReview: { $ne: true } },
    { $set: { flaggedForReview: true, flagReason: "payment_verification_requested_by_party", flaggedAt: new Date() } }
  );
  if (!flagged) return; // already flagged: do not spam admins
  await logAudit({
    action: "billing_dispute_payment_verification_requested",
    actorId: id(actorId),
    entity: "Booking",
    targetId: id(booking._id),
    metadata: { paymentStatus: "received" },
  });
  await notifyAdmins(
    "Payment verification requested",
    `A party tried to dispute booking ${id(booking._id)} but its payment is still "received" (unverified). Please verify the payment.`,
    "/admin/payments"
  );
}

// ── Open ───────────────────────────────────────────────────────────────────

const REFUSAL_MESSAGES: Record<string, string> = {
  pending: "Payment has not been made for this booking yet, so there is nothing to dispute. Complete payment first, or contact support.",
  failed: "The payment for this booking failed, so there is nothing to dispute. No money was taken for it.",
  refunded: "This booking has already been fully refunded, so there is nothing left to dispute.",
  disputed: "A billing dispute is already open for this booking.",
};

export interface OpenInput {
  booking: IBooking;
  actorId: IdLike;
  side: Side;
  reason: string;
  details?: string;
  amount?: number;
  admin?: { _id: IdLike; reason: string };
}

export async function openBillingDispute(input: OpenInput): Promise<Result<ISafetyCase>> {
  const { booking, actorId, side, reason, details, admin } = input;

  if (booking.status === "cancelled") return fail(400, "BOOKING_CANCELLED", "Disputes cannot be raised on cancelled bookings.");

  // One billing dispute per booking, ever (resolved ones are appealed/reopened by admin, not re-raised).
  // Pre-caseType disputes were stored as student_protection.
  const existing = await SafetyCase.findOne({
    booking: booking._id,
    $or: [{ caseType: "billing_dispute" }, { caseType: { $exists: false }, category: "student_protection" }],
  }).select("caseId status");
  if (existing) {
    const closed = ["resolved", "dismissed"].includes(existing.status);
    return fail(409, "DISPUTE_ALREADY_EXISTS", closed
      ? "A billing dispute was already raised and resolved for this booking. You can appeal the decision once from the dispute page."
      : "A dispute is already open for this booking.", { caseId: existing.caseId });
  }

  const previousPaymentStatus = booking.paymentStatus || "pending";
  if (previousPaymentStatus === "received") {
    await flagUnverifiedPayment(booking, actorId);
    return fail(409, "PAYMENT_UNDER_VERIFICATION",
      "Your payment has been received but is still being verified by our finance team, so a billing dispute can't be opened yet. We've asked finance to prioritise verifying it and you'll be notified once it's confirmed; you can then raise a dispute if you still need to. Safety reports are not affected and can be filed at any time.",
      { financeTaskCreated: true });
  }
  if (!(DISPUTABLE_PAYMENT_STATES as readonly string[]).includes(previousPaymentStatus)) {
    return fail(409, "INVALID_PAYMENT_STATE_FOR_DISPUTE",
      REFUSAL_MESSAGES[previousPaymentStatus] || `A dispute cannot be raised on a booking with payment status "${previousPaymentStatus}".`,
      { paymentStatus: previousPaymentStatus });
  }

  if (!admin && !isWindowOpen(booking)) {
    return fail(403, "DISPUTE_WINDOW_CLOSED",
      `The ${BILLING_DISPUTE_WINDOW_DAYS}-day dispute window for this booking has closed (or the tutor payout has been released). Please contact support; only an admin can open a dispute now.`);
  }

  const cap = await disputeCap(booking);
  if (cap <= 0) return fail(409, "NOTHING_TO_DISPUTE", "The full amount of this booking has already been refunded.");
  let disputedAmount = cap;
  if (input.amount !== undefined) {
    if (typeof input.amount !== "number" || !(input.amount > 0) || input.amount > cap) {
      return fail(400, "INVALID_DISPUTE_AMOUNT", `The disputed amount must be greater than 0 and at most ${cap}.`, { cap });
    }
    disputedAmount = money(input.amount);
  }

  const caseNo = `SC-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const now = new Date();
  const reporter = admin ? sideUserIds(booking, side)[0] : actorId;

  // Atomically claim the payment-state transition so concurrent requests cannot race.
  const flipped = await Booking.findOneAndUpdate(
    { _id: booking._id, paymentStatus: previousPaymentStatus },
    { $set: { paymentStatus: "disputed" } },
    { returnDocument: "after" }
  );
  if (!flipped) return fail(409, "INVALID_PAYMENT_STATE_FOR_DISPUTE", "Booking payment state changed. Please refresh and try again.");

  let safetyCase: ISafetyCase;
  try {
    safetyCase = await SafetyCase.create({
      caseId: caseNo,
      reporter,
      reportedUser: side === "student" ? booking.tutor : booking.student,
      booking: booking._id,
      category: "student_protection",
      caseType: "billing_dispute",
      severity: "medium",
      raisedByRole: side,
      preDisputePaymentStatus: previousPaymentStatus,
      disputedAmount,
      responseDeadlineAt: addWorkingDays(now, BILLING_DISPUTE_RESPONSE_WORKING_DAYS),
      slaDueAt: addWorkingDays(now, BILLING_DISPUTE_SLA_WORKING_DAYS),
      adminOverride: admin ? { admin: admin._id, reason: admin.reason, at: now } : undefined,
      // The raising party's reason counts as their first statement for the evidence gate.
      responses: [{ party: side, user: reporter, statement: [reason.trim(), details ? String(details).slice(0, 2000) : ""].filter(Boolean).join("\n\n"), attachments: [], submittedAt: now }],
      evidence: details ? [{ type: "message", note: String(details).slice(0, 2000), submittedAt: now }] : [],
      internalNotes: [{ author: admin ? admin._id : actorId, text: `Dispute raised by ${side}${admin ? " (admin override)" : ""}: ${reason.trim()}`, createdAt: now }],
    });
  } catch (err) {
    await Booking.findOneAndUpdate({ _id: booking._id, paymentStatus: "disputed" }, { $set: { paymentStatus: previousPaymentStatus } });
    if ((err as { code?: number }).code === 11000) {
      return fail(409, "DISPUTE_ALREADY_EXISTS", "A dispute is already open for this booking.");
    }
    throw err;
  }

  const hold = await applyHold(safetyCase._id, booking._id, safetyCase.caseId);

  await logAudit({
    action: "booking_dispute_raised",
    actor: admin ? "admin" : side,
    actorId: id(admin ? admin._id : actorId),
    entity: "Booking",
    targetId: id(booking._id),
    metadata: { caseId: safetyCase.caseId, reason: reason.trim(), side, disputedAmount, payoutHeld: hold.held, recoveryRequired: hold.recovery, adminOverrideReason: admin?.reason },
  });

  const other: Side = side === "student" ? "tutor" : "student";
  await notifyUsers(sideUserIds(booking, side), "Billing dispute opened", `Dispute ${safetyCase.caseId} is open. You have until ${safetyCase.responseDeadlineAt?.toISOString().slice(0, 10)} to add evidence.`, `/bookings/${id(booking._id)}/dispute`);
  await notifyUsers(sideUserIds(booking, other), "A billing dispute was opened on your booking", `Dispute ${safetyCase.caseId} was opened. Please submit your statement by ${safetyCase.responseDeadlineAt?.toISOString().slice(0, 10)}.`, `/bookings/${id(booking._id)}/dispute`);
  await notifyAdmins("New billing dispute", `Dispute ${safetyCase.caseId} opened (${side}). SLA due ${safetyCase.slaDueAt?.toISOString().slice(0, 10)}.`);

  const fresh = (await SafetyCase.findById(safetyCase._id)) as ISafetyCase;
  return { ok: true, value: fresh };
}

// ── Evidence ───────────────────────────────────────────────────────────────

export interface EvidenceInput { statement: unknown; attachments?: unknown }

function cleanAttachments(raw: unknown): Result<{ url: string; name?: string }[]> {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS_PER_RESPONSE) {
    return fail(400, "INVALID_ATTACHMENTS", `Provide at most ${MAX_ATTACHMENTS_PER_RESPONSE} attachment references.`);
  }
  const out: { url: string; name?: string }[] = [];
  for (const a of raw) {
    const url = typeof a === "string" ? a : (a as { url?: unknown })?.url;
    if (typeof url !== "string" || !/^https:\/\/\S{3,1000}$/.test(url)) {
      return fail(400, "INVALID_ATTACHMENTS", "Each attachment must be an https URL reference.");
    }
    const name = typeof a === "object" && typeof (a as { name?: unknown }).name === "string" ? String((a as { name: string }).name).slice(0, 200) : undefined;
    out.push({ url, name });
  }
  return { ok: true, value: out };
}

export async function submitEvidence(booking: IBooking, userId: IdLike, input: EvidenceInput): Promise<Result<ISafetyCase>> {
  const side = partyOf(booking, userId);
  if (!side) return fail(403, "NOT_A_PARTY", "You are not a party to this booking.");
  if (typeof input.statement !== "string" || input.statement.trim().length < 5 || input.statement.length > 4000) {
    return fail(400, "INVALID_STATEMENT", "Provide a statement between 5 and 4000 characters.");
  }
  const att = cleanAttachments(input.attachments);
  if (!att.ok) return att;

  const c = await SafetyCase.findOne({ booking: booking._id, caseType: "billing_dispute" });
  if (!c) return fail(404, "NO_DISPUTE", "There is no billing dispute on this booking.");
  if (["resolved", "dismissed"].includes(c.status)) return fail(409, "DISPUTE_CLOSED", "This dispute has been resolved; evidence can no longer be added.");
  if (c.responseDeadlineAt && Date.now() > c.responseDeadlineAt.getTime()) {
    return fail(409, "RESPONSE_DEADLINE_PASSED", "The response deadline for this dispute has passed.");
  }
  if (c.responses.filter((r) => r.party === side).length >= MAX_RESPONSES_PER_PARTY) {
    return fail(409, "TOO_MANY_RESPONSES", "You have reached the maximum number of submissions for this dispute.");
  }

  const updated = await SafetyCase.findOneAndUpdate(
    { _id: c._id, status: { $in: ["open", "under_investigation"] } },
    { $push: { responses: { party: side, user: userId, statement: input.statement.trim(), attachments: att.value, submittedAt: new Date() } } },
    { returnDocument: "after" }
  );
  if (!updated) return fail(409, "DISPUTE_CLOSED", "This dispute has been resolved; evidence can no longer be added.");

  await logAudit({ action: "billing_dispute_evidence_submitted", actorId: id(userId), entity: "SafetyCase", targetId: id(c._id), metadata: { side, attachments: att.value.length } });
  const other: Side = side === "student" ? "tutor" : "student";
  await notifyUsers(sideUserIds(booking, other), "New evidence on your billing dispute", `The other party submitted a statement on dispute ${c.caseId}.`, `/bookings/${id(booking._id)}/dispute`);
  await notifyAdmins("Billing dispute evidence", `${side} submitted evidence on ${c.caseId}.`);
  return { ok: true, value: updated };
}

export function appealWindowClosed(c: Pick<ISafetyCase, "resolution">, now = new Date()): boolean {
  const d = appealDeadline(c);
  return !!d && now.getTime() > d.getTime();
}

/** What a party may see: both statements and attachments, never user ids / contact data / internal notes. */
export function partyView(c: ISafetyCase, viewerSide: Side) {
  const last = (c.appeals ?? []).find((a) => a.party === viewerSide);
  return {
    caseId: c.caseId,
    status: c.status,
    raisedByRole: c.raisedByRole,
    yourSide: viewerSide,
    disputedAmount: c.disputedAmount,
    responseDeadlineAt: c.responseDeadlineAt,
    slaDueAt: c.slaDueAt,
    createdAt: c.createdAt,
    statements: (c.responses ?? []).map((r) => ({
      party: r.party,
      mine: r.party === viewerSide,
      statement: r.statement,
      attachments: r.attachments,
      submittedAt: r.submittedAt,
    })),
    resolution: c.resolution
      ? { outcome: c.resolution.outcome, reason: c.resolution.reason, refundAmount: c.resolution.refundAmount, tutorAmount: c.resolution.tutorAmount, resolvedAt: c.resolution.resolvedAt }
      : null,
    canAppeal: c.status === "resolved" && !!c.resolution && !last && !appealWindowClosed(c),
    appealDeadlineAt: appealDeadline(c),
    appealWindowDays: BILLING_DISPUTE_APPEAL_WINDOW_DAYS,
    appeals: (c.appeals ?? []).map((a) => ({ party: a.party, status: a.status, at: a.at, decisionReason: a.decisionReason })),
  };
}

// ── Resolution ─────────────────────────────────────────────────────────────

export function evidenceGateOpen(c: ISafetyCase, now = new Date()): boolean {
  const parties = new Set((c.responses ?? []).map((r) => r.party));
  if (parties.has("student") && parties.has("tutor")) return true;
  return !!c.responseDeadlineAt && now.getTime() >= c.responseDeadlineAt.getTime();
}

export interface OutcomeInput { outcome: unknown; reason: unknown; refundAmount?: unknown }

type Plan = { outcome: BillingDisputeOutcome; reason: string; refundAmount: number; tutorAmount: number };

export function planOutcome(input: OutcomeInput, cap: number): Result<Plan> {
  const outcomes: BillingDisputeOutcome[] = ["refund_full", "refund_partial", "release_to_tutor", "split"];
  if (!outcomes.includes(input.outcome as BillingDisputeOutcome)) {
    return fail(400, "INVALID_OUTCOME", `Outcome must be one of: ${outcomes.join(", ")}.`);
  }
  if (typeof input.reason !== "string" || input.reason.trim().length < 10 || input.reason.length > 2000) {
    return fail(400, "REASON_REQUIRED", "A written reason of 10-2000 characters is required.");
  }
  const outcome = input.outcome as BillingDisputeOutcome;
  let refund = 0;
  if (outcome === "refund_full") refund = cap;
  if (outcome === "refund_partial" || outcome === "split") {
    const a = input.refundAmount;
    if (typeof a !== "number" || !Number.isFinite(a) || a <= 0) return fail(400, "REFUND_AMOUNT_REQUIRED", "refundAmount must be a positive number.");
    if (a > cap + 0.001) return fail(400, "REFUND_EXCEEDS_CAP", `refundAmount cannot exceed the disputed amount cap of ${cap}.`, { cap });
    if (outcome === "split" && a >= cap) return fail(400, "SPLIT_NEEDS_REMAINDER", "A split must leave a remainder for the tutor; use refund_full instead.");
    refund = money(a);
  }
  return { ok: true, value: { outcome, reason: input.reason.trim(), refundAmount: refund, tutorAmount: money(outcome === "refund_full" ? 0 : cap - refund) } };
}

/**
 * Records the refund decision through the existing RefundRequest path when that path can take it
 * (full amount, booking back at "confirmed", no prior RefundRequest). Otherwise returns an admin task.
 */
type RefundDecision = { execution: "refund_request_created" | "admin_task" | "none"; refundRequest?: Types.ObjectId; task?: string; settlementTask?: string; partial?: boolean };

/** Idempotency key: one refund per dispute case and outcome. */
/**
 * Link the receivable that the REFUND path created for a refund request to the billing dispute that caused the refund.
 * This never creates a receivable (the refund path owns it: exactly one per refunded amount); it attaches the id to the
 * case, clears `recoveryRequired` and closes the open `payout_recovery` task, once, with an audit entry.
 * Idempotent and race-safe: the update is conditional on the case not yet carrying a recovery id.
 */
export async function linkRefundRecoveryToDispute(
  refund: { _id: IdLike; sourceKey?: string },
  recoveryId: IdLike,
  actor: { _id?: IdLike; name?: string },
  session?: mongoose.ClientSession,
): Promise<boolean> {
  let match: Record<string, unknown> | null = null;
  const m = /^billing_dispute:([0-9a-f]{24}):/i.exec(refund.sourceKey ?? "");
  if (m) match = { _id: new Types.ObjectId(m[1]) };
  else match = { "resolution.refundRequest": new Types.ObjectId(id(refund._id)) }; // full refunds carry no sourceKey
  const now = new Date();
  const linked = await SafetyCase.findOneAndUpdate(
    { ...match, caseType: "billing_dispute", recoveryId: { $exists: false } },
    {
      $set: { recoveryId: new Types.ObjectId(id(recoveryId)), recoveryRequired: false, "financeTasks.$[t].status": "done", "financeTasks.$[t].completedAt": now, "financeTasks.$[t].recoveryId": new Types.ObjectId(id(recoveryId)) },
    },
    { arrayFilters: [{ "t.type": "payout_recovery", "t.status": "open" }], returnDocument: "after", session },
  );
  if (!linked) return false;
  await logAudit({
    action: "billing_dispute_recovery_linked", actor: actor.name ?? "admin", actorId: actor._id ? id(actor._id) : undefined, entity: "SafetyCase", targetId: id(linked._id),
    metadata: { caseId: linked.caseId, refundRequest: id(refund._id), tutorRecovery: id(recoveryId), createdBy: "refund_path" },
  }, session);
  return true;
}

export const refundSourceKey = (caseId: IdLike, outcome: string): string => `billing_dispute:${id(caseId)}:${outcome}`;

/**
 * refund_partial: records an APPROVED RefundRequest for the partial amount (a decision, exactly like the full
 * path). No money moves and no ledger row is written here: finance executes the transfer externally and a second
 * finance admin verifies it through the existing record/verify steps, which then write payment.refunded and set
 * partially_refunded/refunded. Returns null when the case cannot be taken automatically (caller falls back to a
 * manual_refund task).
 */
async function recordPartialRefundDecision(c: ISafetyCase, booking: IBooking, plan: Plan, adminId: IdLike): Promise<RefundDecision | null> {
  const sourceKey = refundSourceKey(c._id, plan.outcome);
  const prior = await RefundRequest.findOne({ sourceKey });
  if (prior) {
    // Same case+outcome already produced a refund: never create a second one.
    if (Math.abs(prior.amount - plan.refundAmount) < 0.01) return { execution: "refund_request_created", refundRequest: prior._id as Types.ObjectId, partial: true };
    return null;
  }
  const current = await Booking.findById(booking._id).select("paymentStatus studentTotal");
  if (!current || !["confirmed", "partially_refunded"].includes(current.paymentStatus)) return null;
  if (await RefundRequest.exists({ booking: booking._id })) return null;
  const remaining = await disputeCap(booking);
  const cap = Math.min(remaining, c.disputedAmount ?? remaining);
  if (plan.refundAmount > cap + 0.001) return null;
  try {
    const rr = await RefundRequest.create({
      student: booking.student, parent: booking.parent, booking: booking._id, tutor: booking.tutor,
      amount: plan.refundAmount, reason: "other", details: `Billing dispute ${c.caseId} (partial refund)`, sourceKey,
      status: "approved", adminNote: plan.reason.slice(0, 500), approvedBy: adminId, approvedAt: new Date(),
    });
    return {
      execution: "refund_request_created", refundRequest: rr._id as Types.ObjectId, partial: true,
      settlementTask: `Dispute ${c.caseId}: partial refund of ${plan.refundAmount} approved for booking ${id(booking._id)} (refund request ${id(rr._id)}). The gateway side is NOT automated: finance must send ${plan.refundAmount} to the student externally, then a different admin records and a second finance admin verifies the settlement evidence (refund-requests record/verify). Only that verification writes the payment.refunded ledger row and sets the booking to partially_refunded/refunded. Tutor payout stays held; no clawback.`,
    };
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    return null;
  }
}

async function executeRefundDecision(c: ISafetyCase, booking: IBooking, plan: Plan, adminId: IdLike): Promise<RefundDecision> {
  if (plan.refundAmount <= 0) return { execution: "none" };
  if (plan.outcome === "refund_partial") {
    const done = await recordPartialRefundDecision(c, booking, plan, adminId);
    if (done) return done;
    return {
      execution: "admin_task",
      task: `Refund ${plan.refundAmount} (${plan.outcome}) decided on dispute ${c.caseId} for booking ${id(booking._id)}. It could not be recorded automatically (an earlier refund request or refund exists, the booking payment state is not confirmed/partially_refunded, or the amount exceeds what is left to refund). A finance admin must execute it manually.`,
    };
  }
  const fullAmount = Math.abs(plan.refundAmount - booking.studentTotal) < 0.01;
  const current = await Booking.findById(booking._id).select("paymentStatus");
  const alreadyRequested = await RefundRequest.exists({ booking: booking._id });
  if (fullAmount && current?.paymentStatus === "confirmed" && !alreadyRequested) {
    try {
      const rr = await RefundRequest.create({
        student: booking.student, parent: booking.parent, booking: booking._id, tutor: booking.tutor,
        amount: plan.refundAmount, reason: "other", details: `Billing dispute ${c.caseId}`,
        status: "approved", adminNote: plan.reason.slice(0, 500), approvedBy: adminId, approvedAt: new Date(),
      });
      return { execution: "refund_request_created", refundRequest: rr._id as Types.ObjectId };
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  return {
    execution: "admin_task",
    task: `Refund ${plan.refundAmount} (${plan.outcome}) decided on dispute ${c.caseId} for booking ${id(booking._id)}. The existing refund request path cannot take this automatically (it needs a full-amount refund on a confirmed booking with no prior refund request). A finance admin must execute it manually.`,
  };
}

async function applyPlan(c: ISafetyCase, booking: IBooking, plan: Plan, admin: { _id: IdLike; name?: string }, ctx: { appeal?: boolean }): Promise<ISafetyCase> {
  // Return the booking to its pre-dispute payment state so existing refund/payout flows can act on it.
  if (c.preDisputePaymentStatus) {
    await Booking.findOneAndUpdate({ _id: booking._id, paymentStatus: "disputed" }, { $set: { paymentStatus: c.preDisputePaymentStatus } });
  }

  const refundExec = await executeRefundDecision(c, booking, plan, admin._id);
  const tasks: { type: string; status: string; note: string; createdAt: Date }[] = [];
  if (refundExec.task) tasks.push({ type: "manual_refund", status: "open", note: refundExec.task, createdAt: new Date() });
  if (refundExec.settlementTask) tasks.push({ type: "refund_settlement", status: "open", note: refundExec.settlementTask, createdAt: new Date() });
  if (ctx.appeal && c.resolution?.refundRequest && plan.refundAmount < (c.resolution.refundAmount ?? 0)) {
    tasks.push({ type: "reverse_refund_request", status: "open", note: `Appeal changed the outcome on ${c.caseId}; refund request ${id(c.resolution.refundRequest)} was already created. An admin must void/adjust it. Nothing was reversed automatically.`, createdAt: new Date() });
  }

  if (plan.outcome === "release_to_tutor") {
    await releasePayoutHold(c);
  } else if (c.payoutHold?.held && plan.outcome !== "refund_full") {
    tasks.push({ type: "adjust_payout", status: "open", note: `Dispute ${c.caseId}: tutor share is ${plan.tutorAmount} of ${c.disputedAmount}. Payout stays held until an admin settles the adjusted amount.`, createdAt: new Date() });
  }

  const resolution = {
    outcome: plan.outcome, reason: plan.reason, refundAmount: plan.refundAmount, tutorAmount: plan.tutorAmount,
    resolvedBy: admin._id, resolvedAt: new Date(), refundExecution: refundExec.execution, refundRequest: refundExec.refundRequest,
  };
  const update: Record<string, unknown> = {
    $set: { status: "resolved", resolvedAt: resolution.resolvedAt, resolutionSummary: plan.reason, assignedOfficer: admin._id, resolution },
  };
  if (tasks.length) update.$push = { financeTasks: { $each: tasks } };
  const saved = (await SafetyCase.findByIdAndUpdate(c._id, update, { returnDocument: "after" })) as ISafetyCase;

  await logAudit({
    action: ctx.appeal ? "billing_dispute_appeal_revised" : "billing_dispute_resolved",
    actor: admin.name ?? "admin", actorId: id(admin._id), entity: "SafetyCase", targetId: id(c._id),
    metadata: { caseId: c.caseId, outcome: plan.outcome, refundAmount: plan.refundAmount, tutorAmount: plan.tutorAmount, reason: plan.reason, refundExecution: refundExec.execution, refundRequest: refundExec.refundRequest ? id(refundExec.refundRequest) : undefined, recoveryRequired: c.recoveryRequired },
  });
  if (refundExec.partial && refundExec.refundRequest) {
    await logAudit({
      action: "billing_dispute_partial_refund_recorded", actor: admin.name ?? "admin", actorId: id(admin._id), entity: "RefundRequest", targetId: id(refundExec.refundRequest),
      metadata: { caseId: c.caseId, amount: plan.refundAmount, sourceKey: refundSourceKey(c._id, plan.outcome), moneyMoved: false, ledgerWritten: false, settlement: "external_two_person" },
    });
  }
  if (c.recoveryRequired && refundExec.refundRequest) {
    // Payout was already processing/paid: tell finance the exact next step, on the open payout_recovery task.
    await SafetyCase.updateOne({ _id: c._id }, { $set: { "financeTasks.$[t].note": `Refund request ${id(refundExec.refundRequest)} (amount ${plan.refundAmount}) is approved but the tutor was already paid. Next step: finance records the external settlement via POST /admin/refund-requests/${id(refundExec.refundRequest)}/external-transfer with acknowledgeRecovery: true (by a different admin than the approver). That step creates the single tutor recovery receivable and links it here; do not create one manually.` } }, { arrayFilters: [{ "t.type": "payout_recovery", "t.status": "open" }] });
  } else if (c.recoveryRequired && refundExec.task) {
    tasks[0].note += " The tutor payout was already processing/paid when the dispute opened: NO tutor recovery is created automatically for a manual refund; a super admin/finance must raise it explicitly if the refund is paid.";
  }
  if (tasks.length) await notifyAdmins("Finance follow-up on billing dispute", tasks.map((t) => t.note).join(" | "));
  await notifyBothParties(booking, `Billing dispute ${c.caseId} ${ctx.appeal ? "appeal decided" : "resolved"}`,
    `Outcome: ${plan.outcome.replace(/_/g, " ")}${plan.refundAmount ? ` (refund ${plan.refundAmount})` : ""}. Reason: ${plan.reason}.${refundExec.partial ? " The refund is approved but not yet returned; you will be told once finance has completed and verified the transfer." : ""} ${ctx.appeal ? "" : `Each party may appeal once within ${BILLING_DISPUTE_APPEAL_WINDOW_DAYS} days.`}`);
  return saved;
}

async function notifyBothParties(booking: IBooking, title: string, message: string): Promise<void> {
  await notifyUsers([...sideUserIds(booking, "student"), ...sideUserIds(booking, "tutor")], title, message, `/bookings/${id(booking._id)}/dispute`);
}

export async function resolveBillingDispute(caseId: string, input: OutcomeInput, admin: { _id: IdLike; name?: string }): Promise<Result<ISafetyCase>> {
  const c = await SafetyCase.findOne({ _id: caseId, caseType: "billing_dispute" });
  if (!c) return fail(404, "NOT_FOUND", "Billing dispute not found.");
  if (c.status === "resolved" || c.status === "dismissed" || c.resolution) return fail(409, "ALREADY_RESOLVED", "This dispute has already been resolved.");
  if (!evidenceGateOpen(c)) {
    return fail(409, "EVIDENCE_PENDING", "Both parties must respond (or the response deadline must pass) before this dispute can be resolved.", { responseDeadlineAt: c.responseDeadlineAt });
  }
  const booking = await Booking.findById(c.booking);
  if (!booking) return fail(404, "BOOKING_NOT_FOUND", "Booking for this dispute no longer exists.");

  const plan = planOutcome(input, await outcomeCap(c, booking));
  if (!plan.ok) return plan;

  // Claim the resolution: only one admin request can move the case out of its open states.
  const claimed = await SafetyCase.findOneAndUpdate(
    { _id: c._id, status: { $in: ["open", "under_investigation"] }, resolution: { $exists: false } },
    { $set: { status: "action_taken" } },
    { returnDocument: "after" }
  );
  if (!claimed) return fail(409, "ALREADY_RESOLVED", "This dispute has already been resolved.");
  try {
    return { ok: true, value: await applyPlan(claimed, booking, plan.value, admin, {}) };
  } catch (err) {
    await SafetyCase.updateOne({ _id: c._id, status: "action_taken", resolution: { $exists: false } }, { $set: { status: c.status } });
    throw err;
  }
}

// ── Appeal ─────────────────────────────────────────────────────────────────

export async function raiseAppeal(booking: IBooking, userId: IdLike, reason: unknown): Promise<Result<ISafetyCase>> {
  const side = partyOf(booking, userId);
  if (!side) return fail(403, "NOT_A_PARTY", "You are not a party to this booking.");
  if (typeof reason !== "string" || reason.trim().length < 10 || reason.length > 2000) {
    return fail(400, "REASON_REQUIRED", "Please explain your appeal (10-2000 characters).");
  }
  const pre = await SafetyCase.findOne({ booking: booking._id, caseType: "billing_dispute", status: "resolved", resolution: { $exists: true } }).select("resolution");
  if (pre && appealWindowClosed(pre)) {
    const deadline = appealDeadline(pre)!;
    return fail(409, "APPEAL_WINDOW_CLOSED",
      `The ${BILLING_DISPUTE_APPEAL_WINDOW_DAYS}-day appeal window for this decision closed on ${deadline.toISOString().slice(0, 10)}. Please contact support: only an admin can reopen this dispute now.`,
      { appealDeadlineAt: deadline });
  }
  const updated = await SafetyCase.findOneAndUpdate(
    { booking: booking._id, caseType: "billing_dispute", status: "resolved", resolution: { $exists: true }, "resolution.resolvedAt": { $gte: new Date(Date.now() - BILLING_DISPUTE_APPEAL_WINDOW_DAYS * 86400000) }, appeals: { $not: { $elemMatch: { party: side } } } },
    { $push: { appeals: { party: side, by: userId, reason: reason.trim(), at: new Date(), status: "pending" } } },
    { returnDocument: "after" }
  );
  if (!updated) {
    const c = await SafetyCase.findOne({ booking: booking._id, caseType: "billing_dispute" }).select("status appeals resolution");
    if (!c) return fail(404, "NO_DISPUTE", "There is no billing dispute on this booking.");
    if (c.status !== "resolved") return fail(409, "NOT_RESOLVED", "Only a resolved dispute can be appealed.");
    const late = c.resolution ? appealDeadline(c) : null;
    if (late && Date.now() > late.getTime()) return fail(409, "APPEAL_WINDOW_CLOSED", `The ${BILLING_DISPUTE_APPEAL_WINDOW_DAYS}-day appeal window for this decision closed on ${late.toISOString().slice(0, 10)}. Only an admin can reopen this dispute now.`, { appealDeadlineAt: late });
    return fail(409, "APPEAL_ALREADY_USED", "Your side has already used its one appeal.");
  }

  // Re-hold only if the payout is still unpaid; never claw back.
  let reheld = false;
  if (!updated.payoutHold?.held) {
    const h = await holdPayout(booking._id);
    if (h.held) {
      reheld = true;
      await SafetyCase.updateOne({ _id: updated._id }, { $set: { payoutHold: { held: true, previousPayoutStatus: h.previous, heldAt: new Date() } } });
    }
  }
  await logAudit({ action: "billing_dispute_appeal_raised", actorId: id(userId), entity: "SafetyCase", targetId: id(updated._id), metadata: { side, payoutReheld: reheld } });
  await notifyBothParties(booking, `Appeal filed on dispute ${updated.caseId}`, `The ${side} side has appealed the decision. A different admin will review it.`);
  await notifyAdmins("Billing dispute appeal", `${side} appealed ${updated.caseId}. Needs a reviewer other than the original resolver.`);
  return { ok: true, value: (await SafetyCase.findById(updated._id)) as ISafetyCase };
}

export async function reviewAppeal(
  caseId: string,
  input: { party?: unknown; decision?: unknown; decisionReason?: unknown; outcome?: unknown; refundAmount?: unknown },
  admin: { _id: IdLike; name?: string }
): Promise<Result<ISafetyCase>> {
  const c = await SafetyCase.findOne({ _id: caseId, caseType: "billing_dispute" });
  if (!c || !c.resolution) return fail(404, "NOT_FOUND", "Resolved billing dispute not found.");
  if (id(c.resolution.resolvedBy) === id(admin._id)) {
    return fail(403, "SAME_ADMIN", "An appeal must be reviewed by a different admin than the one who resolved the dispute.");
  }
  const pending = (c.appeals ?? []).filter((a) => a.status === "pending");
  const target = pending.find((a) => a.party === input.party) ?? (pending.length === 1 ? pending[0] : undefined);
  if (!target) return fail(409, "NO_PENDING_APPEAL", pending.length ? "Specify which party's appeal (party: student|tutor)." : "There is no pending appeal on this dispute.");
  if (!["uphold", "revise"].includes(input.decision as string)) return fail(400, "INVALID_DECISION", "decision must be uphold or revise.");
  if (typeof input.decisionReason !== "string" || input.decisionReason.trim().length < 10) return fail(400, "REASON_REQUIRED", "A written decision reason of at least 10 characters is required.");

  const booking = await Booking.findById(c.booking);
  if (!booking) return fail(404, "BOOKING_NOT_FOUND", "Booking for this dispute no longer exists.");

  let plan: Plan | undefined;
  if (input.decision === "revise") {
    const p = planOutcome({ outcome: input.outcome, reason: input.decisionReason, refundAmount: input.refundAmount }, await outcomeCap(c, booking));
    if (!p.ok) return p;
    plan = p.value;
  }

  const claimed = await SafetyCase.findOneAndUpdate(
    { _id: c._id, appeals: { $elemMatch: { party: target.party, status: "pending" } }, "resolution.resolvedBy": { $ne: admin._id } },
    { $set: { "appeals.$.status": input.decision === "revise" ? "revised" : "upheld", "appeals.$.reviewedBy": admin._id, "appeals.$.reviewedAt": new Date(), "appeals.$.decisionReason": (input.decisionReason as string).trim() } },
    { returnDocument: "after" }
  );
  if (!claimed) return fail(409, "NO_PENDING_APPEAL", "This appeal was already reviewed.");

  let saved: ISafetyCase = claimed;
  if (plan) {
    saved = await applyPlan(claimed, booking, plan, admin, { appeal: true });
    await SafetyCase.updateOne({ _id: c._id }, { $push: { previousResolutions: c.resolution } });
  } else {
    // Upheld: the original decision stands. If it releases the payout, release again (re-hold by the appeal is lifted).
    if (c.resolution.outcome === "release_to_tutor") await releasePayoutHold(claimed);
    await logAudit({ action: "billing_dispute_appeal_upheld", actor: admin.name ?? "admin", actorId: id(admin._id), entity: "SafetyCase", targetId: id(c._id), metadata: { caseId: c.caseId, party: target.party, reason: (input.decisionReason as string).trim() } });
    await notifyBothParties(booking, `Appeal decided on dispute ${c.caseId}`, `The original decision was upheld. Reason: ${(input.decisionReason as string).trim()}`);
  }
  return { ok: true, value: (await SafetyCase.findById(saved._id)) as ISafetyCase };
}

// ── Admin reopen (after window or after resolution) ────────────────────────

export async function reopenBillingDispute(caseId: string, reason: unknown, admin: { _id: IdLike; name?: string }): Promise<Result<ISafetyCase>> {
  if (typeof reason !== "string" || reason.trim().length < 10) return fail(400, "REASON_REQUIRED", "A written reason of at least 10 characters is required.");
  const c = await SafetyCase.findOne({ _id: caseId, caseType: "billing_dispute" });
  if (!c) return fail(404, "NOT_FOUND", "Billing dispute not found.");
  if (c.status !== "resolved") return fail(409, "NOT_RESOLVED", "Only a resolved dispute can be reopened.");
  const booking = await Booking.findById(c.booking);
  if (!booking) return fail(404, "BOOKING_NOT_FOUND", "Booking for this dispute no longer exists.");
  const pre = c.preDisputePaymentStatus || "confirmed";
  const now = new Date();
  const claimed = await SafetyCase.findOneAndUpdate(
    { _id: c._id, status: "resolved" },
    {
      $set: { status: "under_investigation", responseDeadlineAt: addWorkingDays(now, BILLING_DISPUTE_RESPONSE_WORKING_DAYS), slaDueAt: addWorkingDays(now, BILLING_DISPUTE_SLA_WORKING_DAYS), adminOverride: { admin: admin._id, reason: reason.trim(), at: now } },
      $unset: { resolution: "", resolvedAt: "" },
      $push: { previousResolutions: c.resolution, internalNotes: { author: admin._id, text: `Reopened by admin: ${reason.trim()}`, createdAt: now } },
    },
    { returnDocument: "after" }
  );
  if (!claimed) return fail(409, "NOT_RESOLVED", "Only a resolved dispute can be reopened.");
  await Booking.findOneAndUpdate({ _id: booking._id, paymentStatus: pre as IBooking["paymentStatus"] }, { $set: { paymentStatus: "disputed" } });
  const hold = claimed.payoutHold?.held ? { held: true, recovery: false } : await applyHold(claimed._id, booking._id, claimed.caseId);
  await logAudit({ action: "billing_dispute_reopened", actor: admin.name ?? "admin", actorId: id(admin._id), entity: "SafetyCase", targetId: id(c._id), metadata: { caseId: c.caseId, reason: reason.trim(), payoutHeld: hold.held } });
  await notifyBothParties(booking, `Billing dispute ${c.caseId} reopened`, "An admin reopened this dispute. You may add further evidence before the new deadline.");
  return { ok: true, value: (await SafetyCase.findById(c._id)) as ISafetyCase };
}
