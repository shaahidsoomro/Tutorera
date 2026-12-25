// Safety-case "refund" payment action.
//
// Resolving a safety case with paymentAction "refund" used to flip the booking straight to
// paymentStatus "refunded" with no refund record, no external transfer, no two-person
// verification and no ledger/recovery. It now records only a DECISION through the existing
// RefundRequest workflow (same pattern as billing-dispute refunds):
//   - an APPROVED RefundRequest is created (no money moves, no gateway call);
//   - finance sends the transfer externally, a different admin records it and a second finance
//     admin verifies it (refund-requests record/verify), and only that verification writes the
//     payment.refunded ledger row, sets the booking refunded and handles TutorRecovery.
// The booking payment status is never touched here.
import mongoose, { Types } from "mongoose";
import Booking from "../models/Booking.model";
import RefundRequest from "../models/RefundRequest.model";
import SafetyCase from "../models/SafetyCase.model";
import { hasRecoveryForBookingAmount } from "./tutorRecovery.service";

export type SafetyRefundTask = { type: "manual_refund" | "refund_settlement" | "payment_verification"; status: "open"; note: string; createdAt: Date };
export interface SafetyRefundDecision {
  execution: "refund_request_created" | "existing_refund_request" | "admin_task";
  refundRequest?: Types.ObjectId;
  tasks: SafetyRefundTask[];
}

/**
 * Called from the verified-settlement step of the refund workflow. When the refund was created by a
 * safety-case decision, moves the case from refund_pending_settlement to refund_processed (legacy value
 * meaning "settled") and closes its refund_settlement task. Idempotent; never touches money fields.
 */
export async function markSafetyCaseRefundSettled(refund: { sourceKey?: string }, session?: mongoose.ClientSession): Promise<boolean> {
  const m = /^safety_case:([0-9a-f]{24}):refund$/i.exec(refund.sourceKey ?? "");
  if (!m) return false;
  const res = await SafetyCase.updateOne(
    { _id: new Types.ObjectId(m[1]), actionTaken: "refund_pending_settlement" },
    { $set: { actionTaken: "refund_processed", "financeTasks.$[t].status": "done", "financeTasks.$[t].completedAt": new Date() } },
    { session, arrayFilters: [{ "t.type": "refund_settlement", "t.status": "open" }] },
  );
  return res.modifiedCount > 0;
}

export const safetyCaseRefundSourceKey = (caseId: unknown): string => `safety_case:${String(caseId)}:refund`;

const task = (type: SafetyRefundTask["type"], note: string): SafetyRefundTask => ({ type, status: "open", note, createdAt: new Date() });

export async function recordSafetyCaseRefundDecision(
  safetyCase: { _id: unknown; caseId: string },
  bookingId: unknown,
  adminId: Types.ObjectId | string | undefined,
  reason: string,
  session?: mongoose.ClientSession,
): Promise<SafetyRefundDecision> {
  const sourceKey = safetyCaseRefundSourceKey(safetyCase._id);
  const prior = await RefundRequest.findOne({ sourceKey }).session(session ?? null);
  if (prior) return { execution: "existing_refund_request", refundRequest: prior._id as Types.ObjectId, tasks: [] };

  const booking = await Booking.findById(bookingId).session(session ?? null);
  if (!booking) {
    return { execution: "admin_task", tasks: [task("manual_refund", `Safety case ${safetyCase.caseId}: a refund was requested but booking ${String(bookingId)} no longer exists. Finance must review manually.`)] };
  }
  const bid = String(booking._id);
  const amount = Math.round(booking.studentTotal * 100) / 100;

  if (booking.paymentStatus === "received") {
    return { execution: "admin_task", tasks: [task("payment_verification", `Safety case ${safetyCase.caseId} decided a refund for booking ${bid}, but the payment is still under verification. Finance must verify the payment first; then create the refund through the refund-request workflow. Nothing was changed.`)] };
  }
  const manual = (why: string): SafetyRefundDecision => ({
    execution: "admin_task",
    tasks: [task("manual_refund", `Safety case ${safetyCase.caseId} decided a full refund of ${amount} for booking ${bid}. It was NOT recorded automatically: ${why} A finance admin must handle it through the refund-request workflow. The booking payment status was not changed.`)],
  });
  if (booking.paymentStatus !== "confirmed") return manual(`the booking payment status is "${booking.paymentStatus}", not confirmed.`);
  if (!(amount > 0)) return manual("the booking has no refundable amount.");
  if (await RefundRequest.exists({ booking: booking._id }).session(session ?? null)) return manual("a refund request already exists for this booking.");
  if (await hasRecoveryForBookingAmount(booking._id as Types.ObjectId, amount, session)) return manual("a tutor recovery already covers this booking and amount.");

  try {
    const [rr] = await RefundRequest.create([{
      student: booking.student, parent: booking.parent, booking: booking._id, tutor: booking.tutor,
      amount, reason: "other", details: `Safety case ${safetyCase.caseId}`, sourceKey,
      status: "approved" as const, adminNote: reason.slice(0, 500), approvedBy: adminId, approvedAt: new Date(),
    }], { session });
    return {
      execution: "refund_request_created", refundRequest: rr._id as Types.ObjectId,
      tasks: [task("refund_settlement", `Safety case ${safetyCase.caseId}: refund of ${amount} approved for booking ${bid} (refund request ${String(rr._id)}). Not automated: finance must send ${amount} to the student externally, a different admin records the settlement and a second finance admin verifies it (refund-requests record/verify). Only that verification sets the booking to refunded and writes the ledger/recovery entries.`)],
    };
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    return manual("a concurrent refund request was created for this case or booking.");
  }
}
