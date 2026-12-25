import request from "supertest";
import mongoose from "mongoose";
import app from "../app";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import TutorPayout from "../models/TutorPayout.model";
import TutorRecovery from "../models/TutorRecovery.model";
import AuditLog from "../models/AuditLog.model";
import { createTutorRecovery } from "../services/tutorRecovery.service";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
beforeAll(() => { process.env.JWT_SECRET = "test-secret-at-least-16-chars"; });

/**
 * Booking-level payout failure / retry. There is no separate endpoint: it is the
 * existing PATCH /admin/bookings/:id/payment transition table (processing -> failed,
 * failed -> approved | processing | held). These tests pin the guards that make that
 * path safe; see docs/BOOKING_LEVEL_PAYOUT_FAILURE.md for the one known gap.
 */
describe("booking-level payout failure and retry (PATCH /admin/bookings/:id/payment)", () => {
  let n = 0;
  async function loginAs(adminRole: string) {
    n += 1;
    const email = `bpf-${adminRole}-${n}-${Date.now()}@test.com`;
    await User.create({ name: email, email, password: "password123", role: "admin", adminRole });
    const agent = request.agent(app);
    await agent.post("/api/v1/auth/login").send({ email, password: "password123" }).expect(200);
    return agent;
  }
  async function processingBooking(overrides: Record<string, unknown> = {}) {
    n += 1;
    const [student, tutor] = await User.create([
      { name: "S", email: `bpf-s-${n}-${Date.now()}@test.com`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") },
      { name: "T", email: `bpf-t-${n}-${Date.now()}@test.com`, password: "password123", role: "tutor" },
    ]);
    const initiator = new mongoose.Types.ObjectId();
    return Booking.create({ student: student._id, tutor: tutor._id, amount: 100, finalAgreedRate: 100, pricingUnit: "hour", sessionCount: 1, subtotal: 100,
      studentFee: 0, tutorFee: 20, tax: 0, studentTotal: 100, tutorNet: 80, platformFee: 20, tutorPayout: 80, feeConfig: { version: "test" },
      currency: "USD", schedule: "Evening", teachingMode: "online", status: "completed", paymentStatus: "confirmed",
      payoutStatus: "processing", payoutSettlementMethod: "bank", payoutSettlementReference: "BANK-REF-0001", payoutEvidenceReference: "STMT-0001",
      payoutInitiatedBy: initiator, ...overrides });
  }
  const patch = (agent: request.Agent, id: unknown, body: Record<string, unknown>) => agent.patch(`/api/v1/admin/bookings/${id}/payment`).send(body);

  it("fails a processing payout with a reason, audits it, and refuses to repeat it", async () => {
    const finance = await loginAs("finance");
    const b = await processingBooking();
    await patch(finance, b._id, { payoutStatus: "failed" }).expect(400); // reason required
    await patch(finance, b._id, { payoutStatus: "failed", payoutNote: "Bank rejected the transfer" }).expect(200);
    const failed = (await Booking.findById(b._id).lean())!;
    expect(failed.payoutStatus).toBe("failed");
    expect(failed.payoutFailedAt).toBeTruthy();
    expect(failed.payoutNote).toBe("Bank rejected the transfer");
    expect(await AuditLog.countDocuments({ action: "booking_financial_state_changed", targetId: b._id.toString() })).toBe(1);
    // Idempotent: a repeat changes nothing and writes no second audit row.
    await patch(finance, b._id, { payoutStatus: "failed", payoutNote: "Bank rejected the transfer" }).expect(409);
    expect(await AuditLog.countDocuments({ action: "booking_financial_state_changed", targetId: b._id.toString() })).toBe(1);
  });

  it("retry: failed -> approved is allowed, but re-recording a transfer needs fresh references; nothing becomes paid", async () => {
    const finance = await loginAs("finance");
    const b = await processingBooking({ payoutStatus: "failed", payoutFailedAt: new Date() });
    await patch(finance, b._id, { payoutStatus: "processing", payoutNote: "Retrying the transfer" }).expect(400);
    await patch(finance, b._id, { payoutStatus: "paid", payoutNote: "Marking as paid directly" }).expect(409); // only the 2-person verify can pay
    await patch(finance, b._id, { payoutStatus: "approved", payoutNote: "Re-approved after bank rejection" }).expect(200);
    expect((await Booking.findById(b._id).lean())!.payoutStatus).toBe("approved");
  });

  it("cannot fail a paid payout, and a read-only analyst cannot change payout state", async () => {
    const finance = await loginAs("finance");
    const analyst = await loginAs("analyst");
    const paid = await processingBooking({ payoutStatus: "paid", payoutPaidAt: new Date() });
    await patch(finance, paid._id, { payoutStatus: "failed", payoutNote: "Trying to undo a paid payout" }).expect(409);
    const b = await processingBooking();
    await patch(analyst, b._id, { payoutStatus: "failed", payoutNote: "Analyst should not do this" }).expect(403);
    expect((await Booking.findById(b._id).lean())!.payoutStatus).toBe("processing");
  });

  it("refuses to touch a booking owned by an in-flight payout batch", async () => {
    const finance = await loginAs("finance");
    const b = await processingBooking();
    await TutorPayout.create({ transferRef: `PYOUT-BPF${n}`, tutor: b.tutor, bookings: [b._id], currency: "USD", totalAmount: 80, grossAmount: 80, state: "requested", requestedAt: new Date() });
    const res = await patch(finance, b._id, { payoutStatus: "failed", payoutNote: "Should go through the batch" }).expect(409);
    expect(res.body.code).toBe("PAYOUT_MANAGED_BY_BATCH");
    expect((await Booking.findById(b._id).lean())!.payoutStatus).toBe("processing");
  });

  it("KNOWN GAP (documented, not changed): failing a booking-level payout leaves its pending_batch recovery in place", async () => {
    const finance = await loginAs("finance");
    const b = await processingBooking();
    const { recovery } = await createTutorRecovery({ bookingId: b._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 30 });
    expect(recovery.status).toBe("pending_batch");
    await patch(finance, b._id, { payoutStatus: "failed", payoutNote: "Bank rejected the transfer" }).expect(200);
    // The batch path (markPayoutFailed) cancels this receivable; the booking-level path does not. Nothing is lost
    // either way (the receivable is only ever activated if the payout later completes).
    expect((await TutorRecovery.findById(recovery._id).lean())!.status).toBe("pending_batch");
  });
});
