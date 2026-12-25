// Tutor-recovery wiring into billing disputes and guarantee claims.
// Invariant: exactly ONE receivable per refunded amount. The refund path (external-transfer + acknowledgeRecovery)
// owns it for refund requests; disputes only LINK it; claims create one only for a non-refund monetary remedy.
import mongoose from "mongoose";
import { Response } from "express";
import { NotificationService } from "../services/notification.service";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import SafetyCase from "../models/SafetyCase.model";
import RefundRequest from "../models/RefundRequest.model";
import AuditLog from "../models/AuditLog.model";
import TutorRecovery from "../models/TutorRecovery.model";
import GuaranteeClaim from "../models/GuaranteeClaim.model";
import Review from "../models/Review.model";
import { adminOpenBillingDispute, resolveBillingDisputeAdmin } from "../controllers/billingDispute.controller";
import { recordExternalRefundTransfer } from "../controllers/refundRequest.controller";
import { updateClaimStatus } from "../controllers/guaranteeClaim.controller";
import { createTutorRecovery, hasRecoveryForBookingAmount } from "../services/tutorRecovery.service";
import { AuthRequest } from "../types";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
jest.mock("../utils/socket", () => ({ sendNotification: jest.fn().mockResolvedValue(undefined), ioInstance: {} }));

let notify: jest.SpyInstance;
beforeEach(() => { notify = jest.spyOn(NotificationService, "publishEvent").mockResolvedValue(undefined); });
afterEach(() => { notify.mockRestore(); });

function mockResponse(): Response {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
}
const body = (res: Response) => (res.json as jest.Mock).mock.calls[0][0];
const statusOf = (res: Response) => (res.status as jest.Mock).mock.calls[0]?.[0] ?? 200;
const call = async (fn: (req: AuthRequest, res: Response) => Promise<void>, user: any, params: any = {}, b: any = {}) => {
  const res = mockResponse();
  await fn({ params, body: b, query: {}, user: { _id: user._id, role: user.role, name: user.name } } as unknown as AuthRequest, res);
  return res;
};

let seq = 0;
async function mkUser(role: "student" | "tutor" | "admin") {
  seq += 1;
  return User.create({
    name: `${role}${seq}`, email: `${role}${seq}-rh@test.com`, password: "password123", role,
    phone: role === "tutor" ? `+92323000${String(seq).padStart(4, "0")}` : undefined,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
  });
}
async function mkBooking(extra: Record<string, unknown> = {}) {
  const student = await mkUser("student"); const tutor = await mkUser("tutor");
  const booking = await Booking.create({
    student: student._id, tutor: tutor._id, bid: new mongoose.Types.ObjectId(), request: new mongoose.Types.ObjectId(),
    amount: 1000, finalAgreedRate: 1000, subtotal: 1000, studentTotal: 1000, tutorNet: 800, currency: "PKR",
    feeConfig: { version: 1 }, schedule: "Mon 5pm", status: "completed", paymentStatus: "confirmed",
    scheduledEndAt: new Date(Date.now() - 86400000), ...extra,
  });
  return { student, tutor, booking };
}
async function disputeCase(payoutStatus: string) {
  await SafetyCase.init(); await RefundRequest.init(); await TutorRecovery.init();
  const f = await mkBooking({ payoutStatus });
  expect(statusOf(await call(adminOpenBillingDispute, await mkUser("admin"), {}, { bookingId: String(f.booking._id), side: "student", reason: "Session did not happen" }))).toBe(201);
  const c = (await SafetyCase.findOne({ booking: f.booking._id }))!;
  await SafetyCase.updateOne({ _id: c._id }, { $set: { responseDeadlineAt: new Date(Date.now() - 1000) } });
  return { ...f, c };
}
const resolve = (admin: any, c: any, b: any) => call(resolveBillingDisputeAdmin, admin, { id: String(c._id) }, b);
const settle = (rr: any, admin: any, ack = true) =>
  call(recordExternalRefundTransfer, admin, { id: String(rr._id) }, { settlementReference: "BANK-REF-12345", settlementMethod: "bank_transfer", evidenceReference: "EVID-12345", ...(ack ? { acknowledgeRecovery: true } : {}) });

describe("billing dispute refund after payout: the refund path owns the receivable, the dispute links it", () => {
  it.each([
    ["refund_partial", { outcome: "refund_partial", reason: "Partial delivery only", refundAmount: 400 }, 400],
    ["refund_full", { outcome: "refund_full", reason: "Nothing delivered at all" }, 1000],
  ])("%s: exactly one receivable, case linked, recoveryRequired cleared, task closed", async (_n, outcome, amount) => {
    const { booking, c, tutor } = await disputeCase("paid");
    expect((await SafetyCase.findById(c._id))!.recoveryRequired).toBe(true);
    const [resolver, recorder] = [await mkUser("admin"), await mkUser("admin")];
    expect(statusOf(await resolve(resolver, c, outcome))).toBe(200);

    // resolving never creates a receivable, and the open task names the exact next step
    expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(0);
    const mid = (await SafetyCase.findById(c._id))!;
    const task = mid.financeTasks.find((t) => t.type === "payout_recovery")!;
    expect(task.status).toBe("open");
    expect(task.note).toContain("acknowledgeRecovery: true");
    expect(task.note).toContain("external-transfer");

    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    // without acknowledgement the refund path still blocks (no receivable, no link)
    expect(statusOf(await settle(rr, recorder, false))).toBe(409);
    expect(await TutorRecovery.countDocuments()).toBe(0);

    const res = await settle(rr, recorder);
    expect(statusOf(res)).toBe(200);
    const recs = await TutorRecovery.find({ booking: booking._id });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ source: "refund_request", amountOwed: amount });
    expect(await TutorRecovery.countDocuments({ source: "billing_dispute" })).toBe(0);

    const saved = (await SafetyCase.findById(c._id))!;
    expect(String(saved.recoveryId)).toBe(String(recs[0]._id));
    expect(saved.recoveryRequired).toBe(false);
    const done = saved.financeTasks.find((t) => t.type === "payout_recovery")!;
    expect(done.status).toBe("done");
    expect(String(done.recoveryId)).toBe(String(recs[0]._id));
    expect(await AuditLog.countDocuments({ action: "billing_dispute_recovery_linked", targetId: String(c._id) })).toBe(1);
    // tutor notified once, generic wording (no student identity)
    const calls = notify.mock.calls.filter((x) => x[1] === "payout.recovery_created");
    expect(calls).toHaveLength(1);
    expect(String(calls[0][0])).toBe(String(tutor._id));
    expect(JSON.stringify(calls[0][2])).not.toMatch(/student/i);
  });

  it("concurrent settlement attempts produce one receivable and one link", async () => {
    const { booking, c } = await disputeCase("paid");
    const [resolver, r1, r2] = [await mkUser("admin"), await mkUser("admin"), await mkUser("admin")];
    expect(statusOf(await resolve(resolver, c, { outcome: "refund_partial", reason: "Partial delivery only", refundAmount: 400 }))).toBe(200);
    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    const results = await Promise.all([settle(rr, r1), settle(rr, r2)]);
    expect(results.map(statusOf).filter((s) => s === 200)).toHaveLength(1);
    expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(1);
    expect(await AuditLog.countDocuments({ action: "billing_dispute_recovery_linked", targetId: String(c._id) })).toBe(1);
    expect((await SafetyCase.findById(c._id))!.recoveryRequired).toBe(false);
  });

  it("outcomes without a refund request never create a receivable (release_to_tutor)", async () => {
    const { booking, c } = await disputeCase("paid");
    const admin = await mkUser("admin");
    expect(statusOf(await resolve(admin, c, { outcome: "release_to_tutor", reason: "Session was delivered fully" }))).toBe(200);
    expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(0);
    expect(await RefundRequest.countDocuments({ booking: booking._id })).toBe(0);
  });

  it("unpaid payout: the refund holds the payout and no receivable or link appears", async () => {
    const { booking, c } = await disputeCase("approved");
    const [resolver, recorder] = [await mkUser("admin"), await mkUser("admin")];
    expect(statusOf(await resolve(resolver, c, { outcome: "refund_full", reason: "Nothing delivered at all" }))).toBe(200);
    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    expect(statusOf(await settle(rr, recorder, false))).toBe(200);
    expect(await TutorRecovery.countDocuments()).toBe(0);
    expect((await SafetyCase.findById(c._id))!.recoveryId).toBeUndefined();
  });
});

describe("cross-source guard", () => {
  it("hasRecoveryForBookingAmount / createTutorRecovery return the existing receivable from any other source", async () => {
    await TutorRecovery.init();
    const { booking } = await mkBooking({ payoutStatus: "paid" });
    const first = await createTutorRecovery({ bookingId: booking._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 400 });
    expect(await hasRecoveryForBookingAmount(booking._id, 400)).toMatchObject({ _id: first.recovery._id });
    expect(await hasRecoveryForBookingAmount(booking._id, 300)).toBeNull();
    for (const source of ["billing_dispute", "guarantee_claim", "manual"] as const) {
      const again = await createTutorRecovery({ bookingId: booking._id, source, sourceId: new mongoose.Types.ObjectId(), amountOwed: 400 });
      expect(again.created).toBe(false);
      expect(String(again.recovery._id)).toBe(String(first.recovery._id));
    }
    expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(1);
    // a cancelled receivable no longer covers the amount
    await TutorRecovery.updateOne({ _id: first.recovery._id }, { $set: { status: "cancelled" } });
    expect((await createTutorRecovery({ bookingId: booking._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 400 })).created).toBe(true);
  });

  it("concurrent creators from different sources (in transactions) yield one receivable", async () => {
    await TutorRecovery.init();
    const { booking } = await mkBooking({ payoutStatus: "paid" });
    const run = async (source: "billing_dispute" | "guarantee_claim") => {
      const s = await mongoose.startSession();
      try { await s.withTransaction(async () => { await createTutorRecovery({ bookingId: booking._id, source, sourceId: new mongoose.Types.ObjectId(), amountOwed: 500, session: s }); }); } finally { await s.endSession(); }
    };
    await Promise.allSettled([run("billing_dispute"), run("guarantee_claim")]);
    expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(1);
  });
});

describe("guarantee claim approval", () => {
  async function claimFixture(payoutStatus: string) {
    await TutorRecovery.init(); await RefundRequest.init();
    const f = await mkBooking({ payoutStatus });
    const claim = await GuaranteeClaim.create({ student: f.student._id, booking: f.booking._id, tutor: f.tutor._id, reason: "Tutor late", details: "The tutor arrived 30 minutes late and did not cover the topic." });
    await Review.collection.insertOne({ booking: f.booking._id, moderationStatus: "approved" });
    const admin = await mkUser("admin");
    return { ...f, claim, admin };
  }
  const decide = (admin: any, id: any, b: any) => call(updateClaimStatus, admin, { id: String(id) }, { status: "approved", adminNote: "ok", ...b });
  const credit = { remedyType: "credit", remedyAmount: 300, acknowledgeRecovery: true };

  it("unpaid payout: approval changes nothing on the payout and creates no receivable", async () => {
    for (const p of ["pending", "approved", "held", "failed"]) {
      const { booking, claim, admin } = await claimFixture(p);
      expect(statusOf(await decide(admin, claim._id, credit))).toBe(200);
      expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(0);
      expect((await Booking.findById(booking._id))!.payoutStatus).toBe(p);
    }
  });

  it("paid payout + refund-path remedy (or an existing RefundRequest): the claim creates nothing", async () => {
    const a = await claimFixture("paid");
    expect(statusOf(await decide(a.admin, a.claim._id, { remedyType: "refund", remedyAmount: 300, acknowledgeRecovery: true }))).toBe(200);
    expect(await TutorRecovery.countDocuments({ booking: a.booking._id })).toBe(0);

    const b = await claimFixture("paid");
    await RefundRequest.create({ student: b.student._id, tutor: b.tutor._id, booking: b.booking._id, amount: 300, reason: "other", details: "x", status: "approved", approvedBy: b.admin._id });
    expect(statusOf(await decide(b.admin, b.claim._id, credit))).toBe(200);
    expect(await TutorRecovery.countDocuments({ booking: b.booking._id })).toBe(0);
  });

  it("paid payout + non-refund monetary remedy: exactly one receivable; replay and concurrent approvals add none", async () => {
    const { booking, claim, admin, tutor } = await claimFixture("paid");
    const other = await mkUser("admin");
    const results = await Promise.all([decide(admin, claim._id, credit), decide(other, claim._id, credit)]);
    expect(results.map(statusOf).sort()).toEqual([200, 409]);
    expect(statusOf(await decide(admin, claim._id, credit))).toBe(409); // replay
    const recs = await TutorRecovery.find({ booking: booking._id });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ source: "guarantee_claim", amountOwed: 300 });
    expect(String(recs[0].sourceId)).toBe(String(claim._id));
    expect(String((await GuaranteeClaim.findById(claim._id))!.tutorRecovery)).toBe(String(recs[0]._id));
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_created" })).toBe(1);
    const n = notify.mock.calls.filter((x) => x[1] === "payout.recovery_created");
    expect(n).toHaveLength(1);
    expect(String(n[0][0])).toBe(String(tutor._id));
  });

  it("paid payout + monetary remedy needs the explicit acknowledgement and leaves the claim pending otherwise", async () => {
    const { booking, claim, admin } = await claimFixture("paid");
    const res = await decide(admin, claim._id, { remedyType: "credit", remedyAmount: 300 });
    expect(statusOf(res)).toBe(409);
    expect(body(res).code).toBe("RECOVERY_ACKNOWLEDGEMENT_REQUIRED");
    expect((await GuaranteeClaim.findById(claim._id))!.status).toBe("pending");
    expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(0);
  });

  it("no money returned (no remedy / replacement session): no receivable even on a paid payout", async () => {
    for (const b of [{}, { remedyType: "replacement_session" }]) {
      const { booking, claim, admin } = await claimFixture("paid");
      expect(statusOf(await decide(admin, claim._id, b))).toBe(200);
      expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(0);
    }
  });

  it("a receivable already raised by another source for the same booking+amount is reused", async () => {
    const { booking, claim, admin } = await claimFixture("paid");
    await createTutorRecovery({ bookingId: booking._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 300 });
    expect(statusOf(await decide(admin, claim._id, credit))).toBe(200);
    expect(await TutorRecovery.countDocuments({ booking: booking._id })).toBe(1);
  });
});
