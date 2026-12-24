// Billing-dispute policy: payment states, both-party disputes, window, evidence gate,
// payout hold / recoveryRequired, admin outcomes, appeal, concurrency.
import mongoose from "mongoose";
import { Response } from "express";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import SafetyCase from "../models/SafetyCase.model";
import RefundRequest from "../models/RefundRequest.model";
import PaymentLedger from "../models/PaymentLedger.model";
import AuditLog from "../models/AuditLog.model";
import { sendNotification } from "../utils/socket";
import {
  raiseBookingDispute, getBookingDispute, submitDisputeEvidence, appealBookingDispute,
  adminOpenBillingDispute, resolveBillingDisputeAdmin, reviewBillingDisputeAppeal, reopenBillingDisputeAdmin,
} from "../controllers/billingDispute.controller";
import { resolveSafetyCase } from "../controllers/adminControlTower.controller";
import { addWorkingDays } from "../config/billingDispute";
import { AuthRequest } from "../types";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
jest.mock("../utils/socket", () => ({ sendNotification: jest.fn().mockResolvedValue(undefined), ioInstance: {} }));

const notified = sendNotification as unknown as jest.Mock;

function mockResponse(): Response {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
}
const body = (res: Response) => (res.json as jest.Mock).mock.calls[0][0];
const statusOf = (res: Response) => (res.status as jest.Mock).mock.calls[0]?.[0] ?? 200;
const asUser = (u: any) => ({ _id: u._id, role: u.role, name: u.name }) as any;
const call = async (fn: (req: AuthRequest, res: Response) => Promise<void>, user: any, params: any = {}, b: any = {}) => {
  const res = mockResponse();
  await fn({ params, body: b, query: {}, user: asUser(user) } as unknown as AuthRequest, res);
  return res;
};

let seq = 0;
async function mkUser(role: "student" | "tutor" | "admin" | "parent") {
  seq += 1;
  return User.create({
    name: `${role}${seq}`, email: `${role}${seq}-bdp@test.com`, password: "password123", role,
    phone: role === "tutor" ? `+92311000${String(seq).padStart(4, "0")}` : undefined,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
  });
}
async function mkBooking(studentId: any, tutorId: any, extra: Record<string, unknown> = {}) {
  return Booking.create({
    student: studentId, tutor: tutorId, bid: new mongoose.Types.ObjectId(), request: new mongoose.Types.ObjectId(),
    amount: 1000, finalAgreedRate: 1000, subtotal: 1000, studentTotal: 1000, tutorNet: 800,
    feeConfig: { version: 1 }, schedule: "Mon 5pm", status: "completed", paymentStatus: "confirmed",
    scheduledEndAt: new Date(Date.now() - 86400000), ...extra,
  });
}
async function fixture(extra: Record<string, unknown> = {}) {
  await SafetyCase.init();
  const student = await mkUser("student");
  const tutor = await mkUser("tutor");
  const booking = await mkBooking(student._id, tutor._id, extra);
  return { student, tutor, booking };
}
const open = (user: any, bookingId: any, b: any = {}) =>
  call(raiseBookingDispute, user, { id: String(bookingId) }, { reason: "Session did not happen", ...b });
const evidence = (user: any, bookingId: any, statement = "Here is my side of it") =>
  call(submitDisputeEvidence, user, { id: String(bookingId) }, { statement, attachments: [{ url: "https://files.example.com/a.png", name: "a.png" }] });
async function openedCase(extra: Record<string, unknown> = {}) {
  const f = await fixture(extra);
  const res = await open(f.student, f.booking._id);
  expect(statusOf(res)).toBe(201);
  const c = (await SafetyCase.findOne({ booking: f.booking._id }))!;
  return { ...f, c };
}

beforeEach(() => notified.mockClear());

describe("payment-state policy", () => {
  it("confirmed and chargeback are disputable", async () => {
    for (const paymentStatus of ["confirmed", "chargeback"]) {
      const { student, booking } = await fixture({ paymentStatus });
      const res = await open(student, booking._id);
      expect(statusOf(res)).toBe(201);
      const b = await Booking.findById(booking._id);
      expect(b?.paymentStatus).toBe("disputed");
      const c = await SafetyCase.findOne({ booking: booking._id });
      expect(c?.preDisputePaymentStatus).toBe(paymentStatus);
      expect(c?.disputedAmount).toBe(1000);
      expect(c?.slaDueAt).toBeDefined();
    }
  });

  it("partially_refunded is disputable but capped at the amount not yet refunded", async () => {
    const { student, booking } = await fixture({ paymentStatus: "partially_refunded" });
    await PaymentLedger.create({ booking: booking._id, provider: "external_refund", providerTransactionId: "t1", eventType: "payment.refunded", status: "refunded", grossAmount: 1000, refundAmount: 300 });
    const tooMuch = await open(student, booking._id, { amount: 800 });
    expect(statusOf(tooMuch)).toBe(400);
    const ok = await open(student, booking._id);
    expect(statusOf(ok)).toBe(201);
    expect((await SafetyCase.findOne({ booking: booking._id }))?.disputedAmount).toBe(700);
  });

  it("received: no dispute, finance task flagged + admins notified once, clear message", async () => {
    const admin = await mkUser("admin");
    const { student, booking } = await fixture({ paymentStatus: "received" });
    const res = await open(student, booking._id);
    expect(statusOf(res)).toBe(409);
    expect(body(res).code).toBe("PAYMENT_UNDER_VERIFICATION");
    expect(body(res).message).toMatch(/verified by our finance team/);
    expect(body(res).financeTaskCreated).toBe(true);
    const b = await Booking.findById(booking._id);
    expect(b?.paymentStatus).toBe("received");
    expect(b?.flaggedForReview).toBe(true);
    expect(await SafetyCase.countDocuments({ booking: booking._id })).toBe(0);
    expect(notified.mock.calls.some((c) => c[1] === String(admin._id))).toBe(true);
    expect(await AuditLog.countDocuments({ action: "billing_dispute_payment_verification_requested" })).toBe(1);
    notified.mockClear();
    await open(student, booking._id);
    expect(notified).not.toHaveBeenCalled();
  });

  it("pending, failed and refunded are refused with explanatory messages", async () => {
    for (const paymentStatus of ["pending", "failed", "refunded"]) {
      const { student, booking } = await fixture({ paymentStatus });
      const res = await open(student, booking._id);
      expect(statusOf(res)).toBe(409);
      expect(body(res).code).toBe("INVALID_PAYMENT_STATE_FOR_DISPUTE");
      expect(body(res).message.length).toBeGreaterThan(40);
      expect((await Booking.findById(booking._id))?.paymentStatus).toBe(paymentStatus);
    }
    expect(await SafetyCase.countDocuments({ caseType: "billing_dispute" })).toBe(0);
  });
});

describe("who can dispute", () => {
  it("tutor can raise a dispute; the student is notified", async () => {
    const { student, tutor, booking } = await fixture();
    const res = await open(tutor, booking._id);
    expect(statusOf(res)).toBe(201);
    const c = await SafetyCase.findOne({ booking: booking._id });
    expect(c?.raisedByRole).toBe("tutor");
    expect(String(c?.reportedUser)).toBe(String(student._id));
    expect(notified.mock.calls.some((x) => x[1] === String(student._id))).toBe(true);
  });

  it("parent acts as the student side on a parent-posted booking", async () => {
    const parent = await mkUser("parent");
    const { booking } = await fixture({ parent: undefined });
    await Booking.updateOne({ _id: booking._id }, { $set: { parent: parent._id } });
    const res = await open(parent, booking._id);
    expect(statusOf(res)).toBe(201);
    expect((await SafetyCase.findOne({ booking: booking._id }))?.raisedByRole).toBe("student");
  });

  it("strangers are refused", async () => {
    const { booking } = await fixture();
    const stranger = await mkUser("student");
    expect(statusOf(await open(stranger, booking._id))).toBe(403);
  });

  it("two simultaneous disputes from both sides yield exactly one case", async () => {
    const { student, tutor, booking } = await fixture();
    const [a, b] = await Promise.all([open(student, booking._id), open(tutor, booking._id)]);
    const codes = [statusOf(a), statusOf(b)].sort();
    expect(codes).toEqual([201, 409]);
    expect(await SafetyCase.countDocuments({ booking: booking._id, caseType: "billing_dispute" })).toBe(1);
    expect((await Booking.findById(booking._id))?.paymentStatus).toBe("disputed");
  });
});

describe("dispute window", () => {
  it("is closed 7 days after session end; admin override can still open it with a reason", async () => {
    const { student, booking } = await fixture({ scheduledEndAt: new Date(Date.now() - 8 * 86400000) });
    const res = await open(student, booking._id);
    expect(statusOf(res)).toBe(403);
    expect(body(res).code).toBe("DISPUTE_WINDOW_CLOSED");

    const admin = await mkUser("admin");
    const noReason = await call(adminOpenBillingDispute, admin, {}, { bookingId: String(booking._id), side: "student", reason: "short" });
    expect(statusOf(noReason)).toBe(400);
    const ok = await call(adminOpenBillingDispute, admin, {}, { bookingId: String(booking._id), side: "student", reason: "Late claim accepted: documented outage" });
    expect(statusOf(ok)).toBe(201);
    const c = await SafetyCase.findOne({ booking: booking._id });
    expect(String(c?.adminOverride?.admin)).toBe(String(admin._id));
  });

  it("is open inside 7 days and closed once the payout is paid", async () => {
    const inside = await fixture({ scheduledEndAt: new Date(Date.now() - 6 * 86400000) });
    expect(statusOf(await open(inside.student, inside.booking._id))).toBe(201);
    const paid = await fixture({ payoutStatus: "paid" });
    const res = await open(paid.student, paid.booking._id);
    expect(statusOf(res)).toBe(403);
  });

  it("admin override does not bypass payment-state rules", async () => {
    const { booking } = await fixture({ paymentStatus: "pending" });
    const admin = await mkUser("admin");
    const res = await call(adminOpenBillingDispute, admin, {}, { bookingId: String(booking._id), side: "tutor", reason: "Admin wants to open this" });
    expect(statusOf(res)).toBe(409);
  });

  it("working-day helper skips weekends", () => {
    const fri = new Date("2026-01-02T10:00:00Z"); // Friday
    expect(addWorkingDays(fri, 1).getUTCDay()).toBe(1); // Monday
    expect(addWorkingDays(fri, 5).toISOString().slice(0, 10)).toBe("2026-01-09");
  });
});

describe("payout hold", () => {
  it("holds pending/approved/failed payouts via compare-and-set", async () => {
    for (const payoutStatus of ["pending", "approved", "failed"]) {
      const { student, booking } = await fixture({ payoutStatus });
      await open(student, booking._id);
      expect((await Booking.findById(booking._id))?.payoutStatus).toBe("held");
      const c = await SafetyCase.findOne({ booking: booking._id });
      expect(c?.payoutHold?.held).toBe(true);
      expect(c?.payoutHold?.previousPayoutStatus).toBe(payoutStatus);
      expect(c?.recoveryRequired).toBe(false);
    }
  });

  it("processing payout (inside window) is never touched: recoveryRequired + admin notified", async () => {
    const admin = await mkUser("admin");
    const { student, booking } = await fixture({ payoutStatus: "processing" });
    expect(statusOf(await open(student, booking._id))).toBe(201);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("processing");
    const c = await SafetyCase.findOne({ booking: booking._id });
    expect(c?.recoveryRequired).toBe(true);
    expect(c?.payoutHold?.held).toBeFalsy();
    expect(c?.financeTasks.some((t) => t.type === "payout_recovery")).toBe(true);
    expect(notified.mock.calls.some((x) => x[1] === String(admin._id) && /Recovery/i.test(x[2].title))).toBe(true);
  });

  it("paid payout opened via admin override: payout stays paid, recoveryRequired set", async () => {
    const { booking } = await fixture({ payoutStatus: "paid" });
    const admin = await mkUser("admin");
    const res = await call(adminOpenBillingDispute, admin, {}, { bookingId: String(booking._id), side: "student", reason: "Fraud found after payout" });
    expect(statusOf(res)).toBe(201);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("paid");
    expect((await SafetyCase.findOne({ booking: booking._id }))?.recoveryRequired).toBe(true);
  });
});

describe("evidence from both parties", () => {
  it("each party sees the other's statement but no personal data", async () => {
    const { student, tutor, booking } = await openedCase();
    await evidence(tutor, booking._id, "I was there and taught the session");
    const res = await call(getBookingDispute, student, { id: String(booking._id) });
    const d = body(res).dispute;
    expect(d.statements).toHaveLength(2);
    expect(d.statements.find((s: any) => s.party === "tutor").statement).toMatch(/taught/);
    const json = JSON.stringify(d);
    expect(json).not.toContain(String(tutor._id));
    expect(json).not.toContain(tutor.email);
    expect(json).not.toMatch(/internalNotes/);
  });

  it("evidence is refused after the response deadline and from non-parties", async () => {
    const { tutor, booking, c } = await openedCase();
    await SafetyCase.updateOne({ _id: c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
    expect(statusOf(await evidence(tutor, booking._id))).toBe(409);
    expect(statusOf(await evidence(await mkUser("student"), booking._id))).toBe(403);
  });

  it("admin cannot resolve until both responded or the deadline passed", async () => {
    const { tutor, booking, c } = await openedCase();
    const admin = await mkUser("admin");
    const resolve = () => call(resolveBillingDisputeAdmin, admin, { id: String(c._id) }, { outcome: "release_to_tutor", reason: "Evidence supports the tutor" });
    const blocked = await resolve();
    expect(statusOf(blocked)).toBe(409);
    expect(body(blocked).code).toBe("EVIDENCE_PENDING");

    await evidence(tutor, booking._id);
    expect(statusOf(await resolve())).toBe(200);
  });

  it("deadline passing also opens the gate", async () => {
    const { c } = await openedCase();
    const admin = await mkUser("admin");
    await SafetyCase.updateOne({ _id: c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
    const res = await call(resolveBillingDisputeAdmin, admin, { id: String(c._id) }, { outcome: "release_to_tutor", reason: "Tutor did not respond in time" });
    expect(statusOf(res)).toBe(200);
  });
});

describe("admin outcomes", () => {
  const gateOpen = async (c: any) => SafetyCase.updateOne({ _id: c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
  const resolve = (admin: any, c: any, b: any) => call(resolveBillingDisputeAdmin, admin, { id: String(c._id) }, b);

  it("requires a valid outcome and a written reason", async () => {
    const { c } = await openedCase(); await gateOpen(c);
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, { outcome: "nope", reason: "long enough reason" }))).toBe(400);
    expect(statusOf(await resolve(admin, c, { outcome: "refund_full", reason: "short" }))).toBe(400);
    expect((await SafetyCase.findById(c._id))?.status).toBe("open");
  });

  it("refund_full uses the existing refund path (approved RefundRequest), keeps payout held, audits and notifies both", async () => {
    const { student, tutor, booking, c } = await openedCase(); await gateOpen(c);
    const admin = await mkUser("admin");
    notified.mockClear();
    const res = await resolve(admin, c, { outcome: "refund_full", reason: "Session was not delivered" });
    expect(statusOf(res)).toBe(200);
    const saved = await SafetyCase.findById(c._id);
    expect(saved?.status).toBe("resolved");
    expect(saved?.resolution?.refundExecution).toBe("refund_request_created");
    const rr = await RefundRequest.findOne({ booking: booking._id });
    expect(rr?.status).toBe("approved");
    expect(rr?.amount).toBe(1000);
    const b = await Booking.findById(booking._id);
    expect(b?.paymentStatus).toBe("confirmed"); // existing external refund flow can now verify it
    expect(b?.payoutStatus).toBe("held");
    expect(await AuditLog.countDocuments({ action: "billing_dispute_resolved", targetId: String(c._id) })).toBe(1);
    const ids = notified.mock.calls.map((x) => x[1]);
    expect(ids).toEqual(expect.arrayContaining([String(student._id), String(tutor._id)]));
  });

  it("refund_partial is capped at the disputed amount and records an approved partial RefundRequest + refund_settlement task (details in billing-dispute-partial-refund.test.ts)", async () => {
    const { booking, c } = await openedCase(); await gateOpen(c);
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, { outcome: "refund_partial", reason: "Partial delivery only", refundAmount: 1500 }))).toBe(400);
    expect(statusOf(await resolve(admin, c, { outcome: "refund_partial", reason: "Partial delivery only" }))).toBe(400);
    const ok = await resolve(admin, c, { outcome: "refund_partial", reason: "Partial delivery only", refundAmount: 400 });
    expect(statusOf(ok)).toBe(200);
    const saved = await SafetyCase.findById(c._id);
    expect(saved?.resolution?.refundAmount).toBe(400);
    expect(saved?.resolution?.tutorAmount).toBe(600);
    expect(saved?.resolution?.refundExecution).toBe("refund_request_created");
    expect(saved?.financeTasks.some((t) => t.type === "refund_settlement")).toBe(true);
    expect(saved?.financeTasks.some((t) => t.type === "manual_refund")).toBe(false);
    expect(saved?.financeTasks.some((t) => t.type === "adjust_payout")).toBe(true);
    expect(await RefundRequest.countDocuments({ booking: booking._id })).toBe(1);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("held");
  });

  it("split needs a remainder; release_to_tutor releases the hold to its previous state", async () => {
    const { booking, c } = await openedCase({ payoutStatus: "approved" }); await gateOpen(c);
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, { outcome: "split", reason: "Split the difference", refundAmount: 1000 }))).toBe(400);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("held");
    const ok = await resolve(admin, c, { outcome: "release_to_tutor", reason: "Tutor delivered the session" });
    expect(statusOf(ok)).toBe(200);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("approved");
    expect((await SafetyCase.findById(c._id))?.payoutHold?.held).toBe(false);
  });

  it("split records refund + remainder", async () => {
    const { c } = await openedCase(); await gateOpen(c);
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, { outcome: "split", reason: "Split the difference", refundAmount: 250 }))).toBe(200);
    const r = (await SafetyCase.findById(c._id))?.resolution;
    expect([r?.refundAmount, r?.tutorAmount]).toEqual([250, 750]);
  });

  it("cannot be resolved twice, and the generic safety-case resolver refuses billing disputes", async () => {
    const { c } = await openedCase(); await gateOpen(c);
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, { outcome: "release_to_tutor", reason: "Tutor delivered the session" }))).toBe(200);
    expect(statusOf(await resolve(admin, c, { outcome: "refund_full", reason: "Changed my mind entirely" }))).toBe(409);
    const generic = await call(resolveSafetyCase, admin, { id: String(c._id) }, { resolutionSummary: "bypass attempt here", paymentAction: "refund" });
    expect(statusOf(generic)).toBe(409);
  });

  it("recoveryRequired stays flagged after resolution; no automatic clawback", async () => {
    const { booking, c } = await openedCase({ payoutStatus: "paid" }).catch(async () => {
      // paid payouts are outside the window for parties: open via admin override instead
      const f = await fixture({ payoutStatus: "paid" });
      const admin = await mkUser("admin");
      await call(adminOpenBillingDispute, admin, {}, { bookingId: String(f.booking._id), side: "student", reason: "Fraud found after payout" });
      return { ...f, c: (await SafetyCase.findOne({ booking: f.booking._id }))! };
    });
    await gateOpen(c);
    const admin = await mkUser("admin");
    await resolve(admin, c, { outcome: "refund_full", reason: "Refund the student in full" });
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("paid");
    expect((await SafetyCase.findById(c._id))?.recoveryRequired).toBe(true);
  });
});

describe("appeal", () => {
  async function resolved(outcome = "release_to_tutor", extra: Record<string, unknown> = {}) {
    const f = await openedCase(extra);
    await SafetyCase.updateOne({ _id: f.c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
    const admin1 = await mkUser("admin");
    const r = await call(resolveBillingDisputeAdmin, admin1, { id: String(f.c._id) }, { outcome, reason: "Initial decision reasoning" });
    expect(statusOf(r)).toBe(200);
    return { ...f, admin1 };
  }
  const appeal = (user: any, bookingId: any) => call(appealBookingDispute, user, { id: String(bookingId) }, { reason: "The decision ignored my evidence" });

  it("one appeal per party; cannot appeal an unresolved dispute", async () => {
    const open1 = await openedCase();
    expect(statusOf(await appeal(open1.student, open1.booking._id))).toBe(409);
    const { student, tutor, booking } = await resolved();
    expect(statusOf(await appeal(student, booking._id))).toBe(201);
    expect(statusOf(await appeal(student, booking._id))).toBe(409);
    expect(statusOf(await appeal(tutor, booking._id))).toBe(201);
  });

  it("must be reviewed by a different admin than the resolver", async () => {
    const { student, booking, c, admin1 } = await resolved();
    await appeal(student, booking._id);
    const same = await call(reviewBillingDisputeAppeal, admin1, { id: String(c._id) }, { decision: "uphold", decisionReason: "Still correct, in my view" });
    expect(statusOf(same)).toBe(403);
    const admin2 = await mkUser("admin");
    const diff = await call(reviewBillingDisputeAppeal, admin2, { id: String(c._id) }, { decision: "uphold", decisionReason: "Original decision is sound" });
    expect(statusOf(diff)).toBe(200);
    const saved = await SafetyCase.findById(c._id);
    expect(saved?.appeals[0].status).toBe("upheld");
    expect(String(saved?.appeals[0].reviewedBy)).toBe(String(admin2._id));
  });

  it("appeal re-holds the payout only if still unpaid; a paid payout is never touched", async () => {
    const a = await resolved("release_to_tutor");
    expect((await Booking.findById(a.booking._id))?.payoutStatus).toBe("pending");
    await appeal(a.student, a.booking._id);
    expect((await Booking.findById(a.booking._id))?.payoutStatus).toBe("held");

    const b = await resolved("release_to_tutor");
    await Booking.updateOne({ _id: b.booking._id }, { $set: { payoutStatus: "paid" } });
    expect(statusOf(await appeal(b.student, b.booking._id))).toBe(201);
    expect((await Booking.findById(b.booking._id))?.payoutStatus).toBe("paid");
  });

  it("a revised outcome goes through the same outcome rules", async () => {
    const { student, booking, c } = await resolved("release_to_tutor");
    await appeal(student, booking._id);
    const admin2 = await mkUser("admin");
    const bad = await call(reviewBillingDisputeAppeal, admin2, { id: String(c._id) }, { decision: "revise", decisionReason: "Evidence was overlooked", outcome: "refund_partial", refundAmount: 99999 });
    expect(statusOf(bad)).toBe(400);
    const ok = await call(reviewBillingDisputeAppeal, admin2, { id: String(c._id) }, { decision: "revise", decisionReason: "Evidence was overlooked", outcome: "refund_full" });
    expect(statusOf(ok)).toBe(200);
    const saved = await SafetyCase.findById(c._id);
    expect(saved?.resolution?.outcome).toBe("refund_full");
    expect(saved?.previousResolutions).toHaveLength(1);
    expect(await RefundRequest.countDocuments({ booking: booking._id })).toBe(1);
  });
});

describe("admin reopen", () => {
  it("reopens a resolved dispute with a reason and re-holds an unpaid payout", async () => {
    const { booking, c } = await openedCase();
    await SafetyCase.updateOne({ _id: c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
    const admin = await mkUser("admin");
    await call(resolveBillingDisputeAdmin, admin, { id: String(c._id) }, { outcome: "release_to_tutor", reason: "Tutor delivered the session" });
    expect(statusOf(await call(reopenBillingDisputeAdmin, admin, { id: String(c._id) }, { reason: "x" }))).toBe(400);
    expect(statusOf(await call(reopenBillingDisputeAdmin, admin, { id: String(c._id) }, { reason: "New evidence surfaced" }))).toBe(200);
    expect((await SafetyCase.findById(c._id))?.status).toBe("under_investigation");
    expect((await Booking.findById(booking._id))?.paymentStatus).toBe("disputed");
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("held");
  });
});

describe("safety reports stay independent", () => {
  it("a safety case does not block or get blocked by a billing dispute", async () => {
    const { student, tutor, booking } = await fixture();
    await SafetyCase.create({ caseId: "SC-IND-1", reportedUser: tutor._id, booking: booking._id, category: "harassment" });
    expect(statusOf(await open(student, booking._id))).toBe(201);
    expect(await SafetyCase.countDocuments({ booking: booking._id })).toBe(2);
  });
});
