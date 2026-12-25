// Follow-ups to audit T3/T5: refund via the existing workflow, re-acceptance status.
import mongoose, { Types } from "mongoose";
import { Response } from "express";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import SafetyCase from "../models/SafetyCase.model";
import RefundRequest from "../models/RefundRequest.model";
import PaymentLedger from "../models/PaymentLedger.model";
import TutorProfile from "../models/TutorProfile.model";
import { resolveSafetyCase, listSafetyCases } from "../controllers/adminControlTower.controller";
import { recordSafetyCaseRefundDecision } from "../services/safetyCaseRefund.service";
import { recordExternalRefundTransfer, verifyExternalRefundTransfer } from "../controllers/refundRequest.controller";
import { safetyCaseActionLabel } from "../config/safetyCaseActions";
import { sendAgreementReminders } from "../services/legalAgreementReminder.service";

const sendEmailMock = jest.fn().mockResolvedValue(undefined);
jest.mock("../utils/sendEmail", () => ({ __esModule: true, default: (...a: unknown[]) => sendEmailMock(...a) }));
jest.mock("../utils/socket", () => ({ sendNotification: jest.fn().mockResolvedValue(undefined) }));

const mockRes = () => { const r: any = {}; r.status = jest.fn().mockReturnValue(r); r.json = jest.fn().mockReturnValue(r); return r as Response; };
const statusOf = (r: Response) => (r.status as jest.Mock).mock.calls[0]?.[0] ?? 200;
const bodyOf = (r: Response) => (r.json as jest.Mock).mock.calls[0]?.[0];

let seq = 0;
async function mkUser(role: "admin" | "tutor" | "student") {
  seq += 1;
  return User.create({
    name: `${role}${seq}`, email: `${role}${seq}-fu@test.com`, password: "password123", role,
    phone: role === "tutor" ? `+92333000${String(seq).padStart(4, "0")}` : undefined,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
  });
}
async function mkBooking(student: any, tutor: any, extra: Record<string, unknown> = {}) {
  return Booking.create({
    student: student._id, tutor: tutor._id, bid: new Types.ObjectId(), request: new Types.ObjectId(),
    amount: 1000, finalAgreedRate: 1000, subtotal: 1000, studentTotal: 1000, tutorNet: 800,
    feeConfig: { version: 1 }, schedule: "Mon 5pm", status: "completed", paymentStatus: "confirmed",
    scheduledEndAt: new Date(Date.now() - 86400000), ...extra,
  });
}
async function setup(bookingExtra: Record<string, unknown> = {}) {
  const admin = await mkUser("admin"); const tutor = await mkUser("tutor"); const student = await mkUser("student");
  const booking = await mkBooking(student, tutor, bookingExtra);
  const c = await SafetyCase.create({ caseId: `SC-FU-${++seq}`, reportedUser: tutor._id, booking: booking._id, category: "harassment", severity: "medium" });
  return { admin, tutor, student, booking, c };
}
const resolve = async (admin: any, c: any, body: any) => {
  const res = mockRes();
  await resolveSafetyCase({ params: { id: c.id }, body, query: {}, user: { _id: admin._id, name: "Admin", role: "admin" } } as any, res);
  return res;
};

describe("safety case refund goes through the refund workflow", () => {
  it("creates one approved RefundRequest, a settlement task, and leaves the booking and ledger untouched", async () => {
    const { admin, booking, c } = await setup();
    const res = await resolve(admin, c, { actionTaken: "refund_pending_settlement", paymentAction: "refund", resolutionSummary: "Session not delivered as agreed" });
    expect(statusOf(res)).toBe(200);
    expect(bodyOf(res).refund.execution).toBe("refund_request_created");
    const rrs = await RefundRequest.find({ booking: booking._id }).lean();
    expect(rrs).toHaveLength(1);
    expect(rrs[0]).toMatchObject({ status: "approved", amount: 1000, sourceKey: `safety_case:${c.id}:refund` });
    expect((await Booking.findById(booking._id))!.paymentStatus).toBe("confirmed"); // not "refunded" until verified settlement
    expect(await PaymentLedger.countDocuments({ booking: booking._id })).toBe(0);
    const saved = (await SafetyCase.findById(c._id))!;
    expect(saved.status).toBe("resolved");
    expect(saved.financeTasks.map((t) => t.type)).toEqual(["refund_settlement"]);
  });

  it("is idempotent per case", async () => {
    const { admin, c } = await setup();
    await resolve(admin, c, { actionTaken: "refund_pending_settlement", paymentAction: "refund", resolutionSummary: "Session not delivered as agreed" });
    const again = await resolve(admin, c, { actionTaken: "refund_pending_settlement", paymentAction: "refund", resolutionSummary: "Session not delivered as agreed" });
    expect(statusOf(again)).toBe(409);
    const d = await recordSafetyCaseRefundDecision(c as any, (await SafetyCase.findById(c._id))!.booking, admin._id, "again again");
    expect(d.execution).toBe("existing_refund_request");
    expect(await RefundRequest.countDocuments({})).toBe(1);
  });

  it("does not create a refund while the payment is under verification", async () => {
    const { admin, booking, c } = await setup({ paymentStatus: "received" });
    const res = await resolve(admin, c, { actionTaken: "refund_pending_settlement", paymentAction: "refund", resolutionSummary: "Session not delivered as agreed" });
    expect(statusOf(res)).toBe(200);
    expect(await RefundRequest.countDocuments({})).toBe(0);
    expect((await Booking.findById(booking._id))!.paymentStatus).toBe("received");
    expect((await SafetyCase.findById(c._id))!.financeTasks.map((t) => t.type)).toEqual(["payment_verification"]);
  });

  it("falls back to a manual task when a refund request already exists or the booking is not confirmed", async () => {
    const a = await setup();
    await RefundRequest.create({ student: a.student._id, booking: a.booking._id, tutor: a.tutor._id, amount: 1000, reason: "other", status: "pending" });
    await resolve(a.admin, a.c, { actionTaken: "refund_pending_settlement", paymentAction: "refund", resolutionSummary: "Session not delivered as agreed" });
    expect(await RefundRequest.countDocuments({ booking: a.booking._id })).toBe(1);
    expect((await SafetyCase.findById(a.c._id))!.financeTasks.map((t) => t.type)).toEqual(["manual_refund"]);
    const b = await setup({ paymentStatus: "refunded" });
    await resolve(b.admin, b.c, { actionTaken: "refund_pending_settlement", paymentAction: "refund", resolutionSummary: "Session not delivered as agreed" });
    expect((await Booking.findById(b.booking._id))!.paymentStatus).toBe("refunded");
    expect(await RefundRequest.countDocuments({ booking: b.booking._id })).toBe(0);
    expect((await SafetyCase.findById(b.c._id))!.financeTasks.map((t) => t.type)).toEqual(["manual_refund"]);
  });

  it("dismiss never overwrites a refunded booking", async () => {
    const { admin, booking, c } = await setup({ paymentStatus: "refunded" });
    await resolve(admin, c, { actionTaken: "none", paymentAction: "dismiss", resolutionSummary: "No violation found here" });
    expect((await Booking.findById(booking._id))!.paymentStatus).toBe("refunded");
  });
});

describe("safety case refund action value: pending settlement vs settled", () => {
  const body = { actionTaken: "refund_pending_settlement", paymentAction: "refund", resolutionSummary: "Session not delivered as agreed" };
  const callCtl = async (fn: any, user: any, params: any, b: any) => {
    const r = mockRes();
    await fn({ params, body: b, query: {}, user: { _id: user._id, name: user.name, role: "admin" } } as any, r);
    return r;
  };

  it("new resolves store refund_pending_settlement (also when a legacy client sends refund_processed)", async () => {
    const a = await setup();
    await resolve(a.admin, a.c, body);
    expect((await SafetyCase.findById(a.c._id))!.actionTaken).toBe("refund_pending_settlement");
    const b = await setup();
    await resolve(b.admin, b.c, { ...body, actionTaken: "refund_processed" });
    expect((await SafetyCase.findById(b.c._id))!.actionTaken).toBe("refund_pending_settlement");
    expect(await RefundRequest.countDocuments({})).toBe(2);
  });

  it("choosing the refund action alone (as the admin UI sends it) still queues the refund request", async () => {
    const { admin, c } = await setup();
    await resolve(admin, c, { actionTaken: "refund_pending_settlement", resolutionSummary: "Session not delivered as agreed" });
    expect(await RefundRequest.countDocuments({ sourceKey: `safety_case:${c.id}:refund` })).toBe(1);
  });

  it("rejects the pending value on a case with no booking", async () => {
    const admin = await mkUser("admin"); const tutor = await mkUser("tutor");
    const c = await SafetyCase.create({ caseId: "SC-FU-NOBOOK", reportedUser: tutor._id, category: "harassment", severity: "medium" });
    expect(statusOf(await resolve(admin, c, { actionTaken: "refund_pending_settlement", resolutionSummary: "Session not delivered as agreed" }))).toBe(400);
  });

  it("moves to refund_processed (and closes the settlement task) only when the refund is verified, idempotently", async () => {
    const { admin, booking, c } = await setup();
    const verifier = await mkUser("admin"); const recorder = await mkUser("admin");
    await resolve(admin, c, body);
    const rr = (await RefundRequest.findOne({ booking: booking._id }))!;
    await callCtl(recordExternalRefundTransfer, recorder, { id: String(rr._id) }, { settlementReference: "BANK-REF-12345", settlementMethod: "bank_transfer", evidenceReference: "EVID-12345" });
    expect((await SafetyCase.findById(c._id))!.actionTaken).toBe("refund_pending_settlement"); // recorded, not yet verified
    const ver = await callCtl(verifyExternalRefundTransfer, verifier, { id: String(rr._id) }, { settlementReference: "BANK-REF-12345", verificationEvidence: "STATEMENT-12345", note: "Matched against bank statement" });
    expect(statusOf(ver)).toBe(200);
    const done = (await SafetyCase.findById(c._id))!;
    expect(done.actionTaken).toBe("refund_processed");
    expect(done.financeTasks.find((t) => t.type === "refund_settlement")!.status).toBe("done");
    expect((await Booking.findById(booking._id))!.paymentStatus).toBe("refunded");
    const { markSafetyCaseRefundSettled } = await import("../services/safetyCaseRefund.service");
    expect(await markSafetyCaseRefundSettled({ sourceKey: `safety_case:${c.id}:refund` })).toBe(false); // idempotent
  });

  it("legacy refund_processed rows remain valid and are never rewritten", async () => {
    const { tutor } = await setup();
    const legacy = await SafetyCase.create({ caseId: "SC-LEGACY-1", reportedUser: tutor._id, category: "harassment", severity: "low", actionTaken: "refund_processed", status: "resolved" });
    const { markSafetyCaseRefundSettled } = await import("../services/safetyCaseRefund.service");
    expect(await markSafetyCaseRefundSettled({ sourceKey: `safety_case:${legacy.id}:refund` })).toBe(false);
    expect((await SafetyCase.findById(legacy._id))!.actionTaken).toBe("refund_processed");
    expect(safetyCaseActionLabel("refund_processed")).toBe("Refund settled");
    expect(safetyCaseActionLabel("refund_pending_settlement")).toBe("Refund approved - awaiting settlement");
  });
});

describe("re-acceptance status is preserved until the new agreement is accepted", () => {
  async function liveTutor() {
    const user = await mkUser("tutor");
    return TutorProfile.create({
      user: user._id, fullName: user.name, countryCode: "PK", verificationStatus: "approved", isVerified: true,
      marketplaceEligible: true, tutorStatus: "active", onboardingComplete: true,
      agreementAcceptedAt: new Date(), agreementVersion: "1.0", legacyAgreementStatus: "accepted",
      cnicVerificationStatus: "approved", degreeVerificationStatus: "approved", demoVideoStatus: "approved",
      subjectEligibility: [{ subject: "Physics", status: "approved", levels: ["O-Level"], matchesDiscipline: true, evidenceRequired: false }],
    } as any);
  }
  async function publish(version: string) {
    const { publishAdminAgreement } = await import("../controllers/legalAgreement.controller");
    const LegalAgreement = (await import("../models/LegalAgreement.model")).default;
    const admin = await mkUser("admin");
    const ag = await LegalAgreement.create({ documentType: "TUTOR_AGREEMENT", country: "PK", locale: "en", version, title: "Tutor Agreement", content: "terms " + version, contentHash: "h" + version, status: "draft", requiresReacceptance: true } as any);
    const res = mockRes();
    await publishAdminAgreement({ params: { id: ag.id }, body: {}, user: { _id: admin._id, name: "Admin", role: "admin" }, app: { get: () => undefined } } as any, res);
    expect(statusOf(res)).toBe(200);
    return ag;
  }

  it("keeps agreement_reacceptance_required, matches the reminder job, and returns to active on acceptance", async () => {
    const p = await liveTutor();
    const ag = await publish("2.0");
    let after = (await TutorProfile.findById(p._id))!;
    expect(after.tutorStatus).toBe("agreement_reacceptance_required");
    expect(after.marketplaceEligible).toBe(false);
    expect(await TutorProfile.countDocuments({ tutorStatus: "agreement_reacceptance_required" })).toBe(1);
    // A later unrelated save must not rewrite the status either.
    after.lastStatusChangeAt = new Date(); await after.save();
    expect((await TutorProfile.findById(p._id))!.tutorStatus).toBe("agreement_reacceptance_required");

    // publish already fired one async reminder run; let it settle, then clear the throttle.
    await new Promise((r) => setTimeout(r, 500));
    await TutorProfile.updateOne({ _id: p._id }, { $unset: { agreementReminderLastSentAt: "" } });
    const run = await sendAgreementReminders();
    expect(run.tutorsDue).toBe(1);
    expect(run.emailsSent).toBe(1);

    // Acceptance (same field writes as the accept handler) releases the tutor.
    after = (await TutorProfile.findById(p._id))!;
    after.agreementAcceptedAt = new Date(); after.agreementVersion = ag.version;
    after.agreementAcceptanceRequired = false; after.legacyAgreementStatus = "accepted";
    await after.save({ validateBeforeSave: false });
    const done = (await TutorProfile.findById(p._id))!;
    expect(done.tutorStatus).toBe("active");
    expect(done.agreementAcceptanceRequired).toBe(false);
  });

  it("does not move tutors who never signed out of approved_pending_agreement", async () => {
    const p = await liveTutor();
    await TutorProfile.updateOne({ _id: p._id }, { $set: { tutorStatus: "approved_pending_agreement", marketplaceEligible: false, agreementAcceptanceRequired: true, legacyAgreementStatus: "none" }, $unset: { agreementAcceptedAt: "" } });
    await publish("3.0");
    expect((await TutorProfile.findById(p._id))!.tutorStatus).toBe("approved_pending_agreement");
  });
});
