// Billing disputes: partial-refund automation (decision recorded through the existing RefundRequest path,
// settlement + ledger via the existing two-person external flow) and the appeal time limit.
import mongoose from "mongoose";
import { Response } from "express";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import SafetyCase from "../models/SafetyCase.model";
import RefundRequest from "../models/RefundRequest.model";
import PaymentLedger from "../models/PaymentLedger.model";
import AuditLog from "../models/AuditLog.model";
import {
  raiseBookingDispute, getBookingDispute, appealBookingDispute, adminOpenBillingDispute,
  resolveBillingDisputeAdmin, reopenBillingDisputeAdmin, getBillingDisputeAdmin,
} from "../controllers/billingDispute.controller";
import { recordExternalRefundTransfer, verifyExternalRefundTransfer } from "../controllers/refundRequest.controller";
import { BILLING_DISPUTE_APPEAL_WINDOW_DAYS } from "../config/billingDispute";
import { AuthRequest } from "../types";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
jest.mock("../utils/socket", () => ({ sendNotification: jest.fn().mockResolvedValue(undefined), ioInstance: {} }));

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
async function mkUser(role: "student" | "tutor" | "admin") {
  seq += 1;
  return User.create({
    name: `${role}${seq}`, email: `${role}${seq}-pr@test.com`, password: "password123", role,
    phone: role === "tutor" ? `+92322000${String(seq).padStart(4, "0")}` : undefined,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
  });
}
async function fixture(extra: Record<string, unknown> = {}) {
  await SafetyCase.init();
  await RefundRequest.init();
  const student = await mkUser("student");
  const tutor = await mkUser("tutor");
  const booking = await Booking.create({
    student: student._id, tutor: tutor._id, bid: new mongoose.Types.ObjectId(), request: new mongoose.Types.ObjectId(),
    amount: 1000, finalAgreedRate: 1000, subtotal: 1000, studentTotal: 1000, tutorNet: 800,
    feeConfig: { version: 1 }, schedule: "Mon 5pm", status: "completed", paymentStatus: "confirmed",
    scheduledEndAt: new Date(Date.now() - 86400000), ...extra,
  });
  return { student, tutor, booking };
}
const priorRefund = (bookingId: any, amount: number, tx = `prior-${Math.random()}`) =>
  PaymentLedger.create({ booking: bookingId, provider: "external_refund", providerEventId: tx, providerTransactionId: tx, eventType: "payment.refunded", status: "refunded", grossAmount: 1000, refundAmount: amount });
async function openedCase(extra: Record<string, unknown> = {}, amount?: number, prior = 0) {
  const f = await fixture(extra);
  if (prior) await priorRefund(f.booking._id, prior);
  const res = await call(raiseBookingDispute, f.student, { id: String(f.booking._id) }, { reason: "Session did not happen", ...(amount ? { amount } : {}) });
  expect(statusOf(res)).toBe(201);
  const c = (await SafetyCase.findOne({ booking: f.booking._id }))!;
  await SafetyCase.updateOne({ _id: c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
  return { ...f, c };
}
const resolve = (admin: any, c: any, b: any) => call(resolveBillingDisputeAdmin, admin, { id: String(c._id) }, b);
const partial = (amount: number) => ({ outcome: "refund_partial", reason: "Partial delivery only", refundAmount: amount });
const settle = async (rr: any, recorder: any, verifier: any) => {
  const rec = await call(recordExternalRefundTransfer, recorder, { id: String(rr._id) }, { settlementReference: "BANK-REF-12345", settlementMethod: "bank_transfer", evidenceReference: "EVID-12345" });
  const ver = rec && statusOf(rec) === 200
    ? await call(verifyExternalRefundTransfer, verifier, { id: String(rr._id) }, { settlementReference: "BANK-REF-12345", verificationEvidence: "STATEMENT-12345", note: "Matched against bank statement" })
    : undefined;
  return { rec, ver };
};

describe("partial refund automation", () => {
  it("executes once under concurrent resolves: one RefundRequest, one settlement task, one audit", async () => {
    const { booking, c } = await openedCase();
    const [a1, a2, a3] = [await mkUser("admin"), await mkUser("admin"), await mkUser("admin")];
    const results = await Promise.all([resolve(a1, c, partial(400)), resolve(a2, c, partial(400)), resolve(a3, c, partial(400))]);
    const codes = results.map(statusOf).sort();
    expect(codes).toEqual([200, 409, 409]);
    expect(await RefundRequest.countDocuments({ booking: booking._id })).toBe(1);
    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    expect(rr.amount).toBe(400);
    expect(rr.status).toBe("approved");
    expect(rr.sourceKey).toBe(`billing_dispute:${c._id}:refund_partial`);
    const saved = (await SafetyCase.findById(c._id))!;
    expect(saved.financeTasks.filter((t) => t.type === "refund_settlement")).toHaveLength(1);
    expect(saved.financeTasks.filter((t) => t.type === "adjust_payout")).toHaveLength(1);
    expect(await AuditLog.countDocuments({ action: "billing_dispute_partial_refund_recorded", targetId: String(rr._id) })).toBe(1);
    expect(await PaymentLedger.countDocuments({ booking: booking._id, eventType: "payment.refunded" })).toBe(0); // no money recorded as moved
  });

  it("a second resolve after completion is refused and never creates another refund", async () => {
    const { booking, c } = await openedCase();
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, partial(300)))).toBe(200);
    expect(statusOf(await resolve(admin, c, partial(300)))).toBe(409);
    expect(await RefundRequest.countDocuments({ booking: booking._id })).toBe(1);
  });

  it("enforces the disputed-amount cap and the ledger-remaining cap", async () => {
    // disputed only 600 of 1000
    const a = await openedCase({}, 600);
    const admin = await mkUser("admin");
    const over = await resolve(admin, a.c, partial(700));
    expect(statusOf(over)).toBe(400);
    expect(body(over).code).toBe("REFUND_EXCEEDS_CAP");
    expect(await RefundRequest.countDocuments({ booking: a.booking._id })).toBe(0);
    expect((await SafetyCase.findById(a.c._id))?.status).toBe("open");

    // prior refunds in the ledger: 300 already refunded => at most 700 left
    const b = await openedCase({ paymentStatus: "partially_refunded" }, undefined, 300);
    expect((await SafetyCase.findById(b.c._id))?.disputedAmount).toBe(700);
    expect(statusOf(await resolve(admin, b.c, partial(800)))).toBe(400);
    // a refund lands in the ledger AFTER the dispute opened: the stale disputedAmount (700) must not be trusted
    await priorRefund(b.booking._id, 400);
    const stale = await resolve(admin, b.c, partial(500));
    expect(statusOf(stale)).toBe(400);
    expect(body(stale).cap).toBe(300);
    expect(await RefundRequest.countDocuments({ booking: b.booking._id })).toBe(0);
    expect(statusOf(await resolve(admin, b.c, partial(300)))).toBe(200);
  });

  it("ledger + booking transitions happen only at the two-person verification: partially_refunded, payout held", async () => {
    const { booking, c } = await openedCase({ payoutStatus: "approved" });
    const [resolver, recorder, verifier] = [await mkUser("admin"), await mkUser("admin"), await mkUser("admin")];
    expect(statusOf(await resolve(resolver, c, partial(400)))).toBe(200);
    let b = (await Booking.findById(booking._id))!;
    expect(b.paymentStatus).toBe("confirmed");
    expect(b.payoutStatus).toBe("held");
    expect(await PaymentLedger.countDocuments({ booking: booking._id, eventType: "payment.refunded" })).toBe(0);

    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    // the resolving admin approved it and cannot also record the settlement
    expect(statusOf((await settle(rr, resolver, verifier)).rec!)).toBe(403);
    const { rec, ver } = await settle(rr, recorder, verifier);
    expect(statusOf(rec!)).toBe(200);
    expect(statusOf(ver!)).toBe(200);

    b = (await Booking.findById(booking._id))!;
    expect(b.paymentStatus).toBe("partially_refunded");
    expect(b.payoutStatus).toBe("held");
    const rows = await PaymentLedger.find({ booking: booking._id, eventType: "payment.refunded" });
    expect(rows).toHaveLength(1);
    expect(rows[0].refundAmount).toBe(400);
    expect(rows[0].providerEventId).toBe(`refund-${rr._id}`);
    expect((await RefundRequest.findById(rr._id))?.status).toBe("processed");

    // replaying the verification cannot write a second ledger row
    const again = await call(verifyExternalRefundTransfer, verifier, { id: String(rr._id) }, { settlementReference: "BANK-REF-12345", verificationEvidence: "STATEMENT-12345", note: "Matched against bank statement" });
    expect(statusOf(again)).toBe(409);
    expect(await PaymentLedger.countDocuments({ booking: booking._id, eventType: "payment.refunded" })).toBe(1);
  });

  it("becomes `refunded` when the verified refund exhausts the booking total", async () => {
    const { booking, c } = await openedCase({ paymentStatus: "partially_refunded" }, undefined, 600);
    const [resolver, recorder, verifier] = [await mkUser("admin"), await mkUser("admin"), await mkUser("admin")];
    expect(statusOf(await resolve(resolver, c, partial(400)))).toBe(200);
    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    const { ver } = await settle(rr, recorder, verifier);
    expect(statusOf(ver!)).toBe(200);
    expect((await Booking.findById(booking._id))?.paymentStatus).toBe("refunded");
    expect((await PaymentLedger.aggregate([{ $match: { booking: booking._id, eventType: "payment.refunded" } }, { $group: { _id: null, t: { $sum: "$refundAmount" } } }]))[0].t).toBe(1000);
  });

  it("settlement cannot exceed what the ledger says is left (a refund recorded in between blocks it)", async () => {
    const { booking, c } = await openedCase();
    const [resolver, recorder, verifier] = [await mkUser("admin"), await mkUser("admin"), await mkUser("admin")];
    expect(statusOf(await resolve(resolver, c, partial(400)))).toBe(200);
    await priorRefund(booking._id, 800); // out-of-band refund
    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    const { rec } = await settle(rr, recorder, verifier);
    expect(statusOf(rec!)).toBe(409);
    expect(await PaymentLedger.countDocuments({ booking: booking._id, eventType: "payment.refunded" })).toBe(1);
  });

  it("keeps the payout held and the adjust_payout task for the remainder (no auto adjustment)", async () => {
    const { booking, c } = await openedCase({ payoutStatus: "pending" });
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, partial(250)))).toBe(200);
    const saved = (await SafetyCase.findById(c._id))!;
    expect(saved.payoutHold?.held).toBe(true);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("held");
    const adj = saved.financeTasks.find((t) => t.type === "adjust_payout");
    expect(adj?.note).toMatch(/750/);
  });

  it("payout already paid: recoveryRequired stays set, no clawback, refund request recorded but settlement is blocked", async () => {
    const f = await fixture({ payoutStatus: "paid" });
    const admin = await mkUser("admin");
    expect(statusOf(await call(adminOpenBillingDispute, admin, {}, { bookingId: String(f.booking._id), side: "student", reason: "Fraud found after payout" }))).toBe(201);
    const c = (await SafetyCase.findOne({ booking: f.booking._id }))!;
    await SafetyCase.updateOne({ _id: c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
    expect(statusOf(await resolve(admin, c, partial(400)))).toBe(200);
    const saved = (await SafetyCase.findById(c._id))!;
    expect(saved.recoveryRequired).toBe(true);
    expect((await Booking.findById(f.booking._id))?.payoutStatus).toBe("paid");
    const rr = (await RefundRequest.findOne({ booking: f.booking._id }))!;
    expect(rr.amount).toBe(400);
    const rec = await call(recordExternalRefundTransfer, await mkUser("admin"), { id: String(rr._id) }, { settlementReference: "BANK-REF-12345", settlementMethod: "bank_transfer", evidenceReference: "EVID-12345" });
    expect(statusOf(rec)).toBe(409);
    expect(body(rec).code).toBe("PAYOUT_REVERSAL_REQUIRED");
    expect(await PaymentLedger.countDocuments({ booking: f.booking._id, eventType: "payment.refunded" })).toBe(0);
  });

  it("falls back to a manual_refund task when a refund request already exists for the booking", async () => {
    const { booking, student, tutor, c } = await openedCase();
    await RefundRequest.create({ student: student._id, booking: booking._id, tutor: tutor._id, amount: 1000, reason: "other", status: "rejected" });
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, partial(400)))).toBe(200);
    const saved = (await SafetyCase.findById(c._id))!;
    expect(saved.resolution?.refundExecution).toBe("admin_task");
    expect(saved.financeTasks.some((t) => t.type === "manual_refund")).toBe(true);
    expect(await RefundRequest.countDocuments({ booking: booking._id })).toBe(1);
  });

  it("split is unchanged: admin tasks only, no RefundRequest", async () => {
    const { booking, c } = await openedCase();
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, { outcome: "split", reason: "Split the difference", refundAmount: 250 }))).toBe(200);
    const saved = (await SafetyCase.findById(c._id))!;
    expect(saved.resolution?.refundExecution).toBe("admin_task");
    expect(saved.financeTasks.some((t) => t.type === "manual_refund")).toBe(true);
    expect(saved.financeTasks.some((t) => t.type === "refund_settlement")).toBe(false);
    expect(await RefundRequest.countDocuments({ booking: booking._id })).toBe(0);
  });
});

describe("appeal time limit", () => {
  async function resolved() {
    const f = await openedCase();
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, f.c, { outcome: "release_to_tutor", reason: "Tutor delivered the session" }))).toBe(200);
    return { ...f, admin };
  }
  const resolvedDaysAgo = (c: any, days: number) =>
    SafetyCase.updateOne({ _id: c._id }, { $set: { "resolution.resolvedAt": new Date(Date.now() - days * 86400000) } });
  const appeal = (user: any, bookingId: any) => call(appealBookingDispute, user, { id: String(bookingId) }, { reason: "The decision ignored my evidence" });

  it("default window is 7 days", () => expect(BILLING_DISPUTE_APPEAL_WINDOW_DAYS).toBe(7));

  it("appeal inside the window is accepted", async () => {
    const { student, booking, c } = await resolved();
    await resolvedDaysAgo(c, BILLING_DISPUTE_APPEAL_WINDOW_DAYS - 1);
    expect(statusOf(await appeal(student, booking._id))).toBe(201);
  });

  it("appeal after the window is refused with the deadline; applies to both parties", async () => {
    const { student, tutor, booking, c } = await resolved();
    await resolvedDaysAgo(c, BILLING_DISPUTE_APPEAL_WINDOW_DAYS + 1);
    for (const u of [student, tutor]) {
      const res = await appeal(u, booking._id);
      expect(statusOf(res)).toBe(409);
      expect(body(res).code).toBe("APPEAL_WINDOW_CLOSED");
      expect(body(res).message).toMatch(/appeal window/);
      expect(new Date(body(res).appealDeadlineAt).getTime()).toBeLessThan(Date.now());
    }
    expect((await SafetyCase.findById(c._id))?.appeals).toHaveLength(0);
  });

  it("an admin can still reopen after the window", async () => {
    const { booking, c, admin } = await resolved();
    await resolvedDaysAgo(c, BILLING_DISPUTE_APPEAL_WINDOW_DAYS + 30);
    expect(statusOf(await call(reopenBillingDisputeAdmin, admin, { id: String(c._id) }, { reason: "New evidence surfaced late" }))).toBe(200);
    expect((await SafetyCase.findById(c._id))?.status).toBe("under_investigation");
    expect((await Booking.findById(booking._id))?.paymentStatus).toBe("disputed");
  });

  it("appealDeadlineAt is exposed on party and admin responses, and canAppeal turns false after it", async () => {
    const { student, booking, c, admin } = await resolved();
    const mine = await call(getBookingDispute, student, { id: String(booking._id) });
    const d1 = body(mine).dispute;
    const expected = new Date((await SafetyCase.findById(c._id))!.resolution!.resolvedAt).getTime() + BILLING_DISPUTE_APPEAL_WINDOW_DAYS * 86400000;
    expect(new Date(d1.appealDeadlineAt).getTime()).toBe(expected);
    expect(d1.canAppeal).toBe(true);
    const adm = await call(getBillingDisputeAdmin, admin, { id: String(c._id) });
    expect(new Date(body(adm).dispute.appealDeadlineAt).getTime()).toBe(expected);

    await resolvedDaysAgo(c, BILLING_DISPUTE_APPEAL_WINDOW_DAYS + 1);
    const late = body(await call(getBookingDispute, student, { id: String(booking._id) })).dispute;
    expect(late.canAppeal).toBe(false);
    expect(late.appealDeadlineAt).toBeTruthy();
  });
});
