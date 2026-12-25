/**
 * Regression tests for platform-audit money findings M3, M4, M5 and M6.
 * Runs against the in-memory replica set (real transactions).
 */
import mongoose from "mongoose";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import Request from "../models/Request.model";
import Bid from "../models/Bid.model";
import FeeConfig from "../models/FeeConfig.model";
import TutorPayout from "../models/TutorPayout.model";
import PaymentLedger from "../models/PaymentLedger.model";
import RefundRequest from "../models/RefundRequest.model";
import { createPayoutRequests } from "../services/payout.service";
import { resolveMarketplaceFees } from "../services/pricing.service";
import { finalizeBidAcceptance } from "../controllers/request.controller";
import { updateFeeConfig } from "../controllers/adminControlTower.controller";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

let n = 0;
async function makeUsers() {
  const i = `${Date.now()}-${++n}`;
  const student = await User.create({ name: "Student", email: `m36-s-${i}@test.com`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
  const tutor = await User.create({ name: "Tutor", email: `m36-t-${i}@test.com`, password: "password123", role: "tutor" });
  return { student, tutor };
}

async function payableBooking(student: any, tutor: any, overrides: Record<string, unknown> = {}) {
  return Booking.create({
    student: student._id, tutor: tutor._id,
    amount: 60, finalAgreedRate: 60, subtotal: 60, studentFee: 0, tutorFee: 10, tax: 0,
    studentTotal: 60, tutorNet: 50, platformFee: 10, tutorPayout: 50, feeConfig: { version: "test" },
    currency: "USD", schedule: "Monday", teachingMode: "online",
    status: "completed", paymentStatus: "confirmed", payoutStatus: "pending", payoutRequestedAt: new Date(),
    ...overrides,
  });
}

describe("M3: concurrent payout scans", () => {
  it("creates exactly one batch when several scans run at the same time", async () => {
    const { student, tutor } = await makeUsers();
    const bookings = await Promise.all([payableBooking(student, tutor), payableBooking(student, tutor), payableBooking(student, tutor)]);

    await Promise.all([createPayoutRequests(), createPayoutRequests(), createPayoutRequests()]);

    const payouts = await TutorPayout.find({ tutor: tutor._id }).lean();
    expect(payouts).toHaveLength(1);
    expect(payouts[0].totalAmount).toBe(150);
    expect(payouts[0].bookings).toHaveLength(3);
    expect(await PaymentLedger.countDocuments({ tutor: tutor._id, eventType: "payout.requested" })).toBe(1);
    const saved = await Booking.find({ _id: { $in: bookings.map((b) => b._id) } }).lean();
    expect(saved.every((b) => b.payoutStatus === "processing")).toBe(true);
  });

  it("never sweeps a held booking into a batch and leaves it held", async () => {
    const { student, tutor } = await makeUsers();
    const ok = await payableBooking(student, tutor);
    const held = await payableBooking(student, tutor, { payoutStatus: "held", payoutNote: "held for review" });

    await Promise.all([createPayoutRequests(), createPayoutRequests()]);

    const payout = await TutorPayout.findOne({ tutor: tutor._id }).lean();
    expect(payout?.bookings.map(String)).toEqual([String(ok._id)]);
    const savedHeld = await Booking.findById(held._id).lean();
    expect(savedHeld?.payoutStatus).toBe("held");
    expect(savedHeld?.payoutNote).toBe("held for review");
  });
});

describe("M4: payouts wait for open refunds", () => {
  it("does not batch a booking with a pending refund request", async () => {
    const { student, tutor } = await makeUsers();
    const booking = await payableBooking(student, tutor);
    await RefundRequest.create({ student: student._id, tutor: tutor._id, booking: booking._id, amount: 60, reason: "quality_issue", details: "Lesson was not as described", status: "pending" });

    const result = await createPayoutRequests();

    expect(result.requested).toBe(0);
    expect(await TutorPayout.countDocuments({ tutor: tutor._id })).toBe(0);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("pending");
  });
});

describe("M5: promo-discounted bookings store the amount actually paid", () => {
  it("uses the paid (discounted) amount as studentTotal, so a refund returns what was charged", async () => {
    const { student, tutor } = await makeUsers();
    const request = await Request.create({
      student: student._id, subject: "Mathematics", level: "O-Level (Cambridge / Edexcel)", description: "Direct booking",
      budget: 2500, currency: "PKR", schedule: "Monday 17:00", teachingMode: "online",
      isDirect: true, targetTutor: tutor._id, status: "awaiting_payment",
    });
    const bid = await Bid.create({
      request: request._id, tutor: tutor._id, amount: 2500, currency: "PKR", originalAmount: 2500, originalCurrency: "PKR",
      convertedRequestAmount: 2500, exchangeRate: 1, initialStudentRate: 2500, pricingUnit: "hour",
      message: "Direct booking request", isDirect: true, status: "payment_pending", expiresAt: new Date(Date.now() + 3600_000),
    });

    await finalizeBidAcceptance(bid._id.toString(), null, 2000);

    const booking = await Booking.findOne({ bid: bid._id }).lean();
    expect(booking?.studentTotal).toBe(2000);
  });
});

describe("M6: saving the fee config", () => {
  function call(body: Record<string, unknown>) {
    const res: any = { statusCode: 200, body: undefined };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    return updateFeeConfig({ body, user: { _id: new mongoose.Types.ObjectId(), name: "Tester" } } as any, res).then(() => res);
  }

  async function seed() {
    await FeeConfig.create({ version: "ae-1", countryCode: "AE", currency: "AED", studentFeePercent: 1, tutorFeePercent: 18, taxPercent: 5, minimumFee: 2, maximumFee: 900, gatewayFeePercent: 3.1, gatewayFixedFee: 0.5, isActive: true });
    await FeeConfig.create({ version: "g-1", countryCode: "GLOBAL", currency: "PKR", studentFeePercent: 0, tutorFeePercent: 20, taxPercent: 7, minimumFee: 10, maximumFee: 4000, gatewayFeePercent: 2.5, gatewayFixedFee: 3, isActive: true });
  }

  it("keeps other markets active and edits the displayed market when the admin page omits country/currency", async () => {
    await seed();
    // The admin fee page sends only these fields (no countryCode/currency/taxPercent).
    const res = await call({ studentFeePercent: 2, tutorFeePercent: 15, minimumFee: 10, maximumFee: 4000, gatewayFeePercent: 2.5, gatewayFixedFee: 3 });
    expect(res.statusCode).toBe(200);

    expect(await FeeConfig.countDocuments({ countryCode: "AE", currency: "AED", isActive: true })).toBe(1);
    const globals = await FeeConfig.find({ countryCode: "GLOBAL", isActive: true }).lean();
    expect(globals).toHaveLength(1);
    expect(globals[0].currency).toBe("PKR");
    expect(globals[0].studentFeePercent).toBe(2);
    expect(globals[0].taxPercent).toBe(7); // not sent -> keeps the existing value, not the schema default (15)

    // PKR market keeps pricing after the save instead of failing with FEE_CURRENCY_MISMATCH.
    const quote = await resolveMarketplaceFees(1000, "PK", "PKR");
    expect(quote.feeConfig.currency).toBe("PKR");
  });

  it("an explicit market update only touches that market and keeps its unspecified fields", async () => {
    await seed();
    const res = await call({ countryCode: "AE", currency: "AED", tutorFeePercent: 12 });
    expect(res.statusCode).toBe(200);

    expect(await FeeConfig.countDocuments({ countryCode: "GLOBAL", isActive: true })).toBe(1);
    const ae = await FeeConfig.find({ countryCode: "AE", isActive: true }).lean();
    expect(ae).toHaveLength(1);
    expect(ae[0]).toMatchObject({ tutorFeePercent: 12, studentFeePercent: 1, taxPercent: 5, minimumFee: 2, maximumFee: 900, gatewayFeePercent: 3.1, gatewayFixedFee: 0.5 });
  });
});
