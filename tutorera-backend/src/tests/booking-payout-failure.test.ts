import request from "supertest";
import mongoose from "mongoose";
import app from "../app";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import TutorPayout from "../models/TutorPayout.model";
import TutorRecovery from "../models/TutorRecovery.model";
import AuditLog from "../models/AuditLog.model";
import { createTutorRecovery } from "../services/tutorRecovery.service";
import { createPayoutRequests } from "../services/payout.service";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
beforeAll(() => { process.env.JWT_SECRET = "test-secret-at-least-16-chars"; });

/**
 * Booking-level payout failure / retry. There is no separate endpoint: it is the
 * existing PATCH /admin/bookings/:id/payment transition table (processing -> failed,
 * failed -> approved | processing | held). These tests pin the guards that make that
 * path safe and its recovery handling; see docs/BOOKING_LEVEL_PAYOUT_FAILURE.md.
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

  it("fails a processing payout carrying a pending_batch receivable like markPayoutFailed: cancelled, audited, payout held, once", async () => {
    const finance = await loginAs("finance");
    const b = await processingBooking();
    const { recovery } = await createTutorRecovery({ bookingId: b._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 30 });
    expect(recovery.status).toBe("pending_batch");
    await patch(finance, b._id, { payoutStatus: "failed", payoutNote: "Bank rejected the transfer" }).expect(200);

    expect(await TutorRecovery.findById(recovery._id).lean()).toMatchObject({ status: "cancelled", amountRecovered: 0, amountWrittenOff: 0 });
    const saved = (await Booking.findById(b._id).lean())!;
    expect(saved.payoutStatus).toBe("held"); // same hold the batch path applies after a refund
    expect(saved.payoutFailedAt).toBeTruthy();
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_cancelled", targetId: String(recovery._id) })).toBe(1);
    const audit = (await AuditLog.findOne({ action: "booking_financial_state_changed", targetId: b._id.toString() }).lean())!;
    expect(audit.metadata).toMatchObject({ previousPayoutStatus: "processing", payoutStatus: "held", cancelledRecoveries: 1 });

    // Idempotent: a repeat is refused and changes nothing further.
    await patch(finance, b._id, { payoutStatus: "failed", payoutNote: "Bank rejected the transfer" }).expect(409);
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_cancelled", targetId: String(recovery._id) })).toBe(1);
    expect((await TutorRecovery.findById(recovery._id).lean())!.revision).toBe(1);
  });

  it("failure, re-approval, then a new batch nets the tutor's other open receivable exactly once", async () => {
    const finance = await loginAs("finance");
    n += 1;
    const [student, tutor] = await User.create([
      { name: "S", email: `bpf-rs-${n}-${Date.now()}@test.com`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") },
      { name: "T", email: `bpf-rt-${n}-${Date.now()}@test.com`, password: "password123", role: "tutor" },
    ]);
    const mk = (o: Record<string, unknown>) => processingBooking({ student: student._id, tutor: tutor._id, ...o });
    // An unrelated, already-open receivable against a booking the tutor was paid for.
    const paid = await mk({ payoutStatus: "paid", payoutPaidAt: new Date() });
    const { recovery: open } = await createTutorRecovery({ bookingId: paid._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 30 });
    expect(open.status).toBe("open");
    // A processing booking-level payout with its own pending_batch receivable fails.
    const failing = await mk({});
    const { recovery: pending } = await createTutorRecovery({ bookingId: failing._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 20 });
    await patch(finance, failing._id, { payoutStatus: "failed", payoutNote: "Bank rejected the transfer" }).expect(200);
    await patch(finance, failing._id, { payoutStatus: "approved", payoutNote: "Re-approved after the hold review" }).expect(200);
    expect((await Booking.findById(failing._id).lean())!.payoutStatus).toBe("approved");
    // Failure touched neither the open receivable nor its offsets.
    expect(await TutorRecovery.findById(open._id).lean()).toMatchObject({ status: "open", amountRecovered: 0, revision: 0 });
    expect((await TutorRecovery.findById(pending._id).lean())!.status).toBe("cancelled");

    // Next batch (a new pending booking for the same tutor) nets the open receivable once, never the cancelled one.
    await mk({ payoutStatus: "pending", payoutRequestedAt: new Date(), payoutSettlementReference: undefined, payoutInitiatedBy: undefined });
    await createPayoutRequests();
    await createPayoutRequests(); // a second scan must not net it again
    const batches = await TutorPayout.find({ tutor: tutor._id }).lean();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ grossAmount: 80, recoveryOffsetTotal: 30, totalAmount: 50 });
    expect(batches[0].recoveryOffsets).toHaveLength(1);
    expect(await TutorRecovery.findById(open._id).lean()).toMatchObject({ status: "recovered", amountRecovered: 30 });
    expect((await TutorRecovery.findById(pending._id).lean())!.amountRecovered).toBe(0);
  });
});
