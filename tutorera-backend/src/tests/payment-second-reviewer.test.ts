import mongoose from "mongoose";
import { updatePaymentStatus, reviewPaymentConfirmation } from "../controllers/admin.controller";
import Booking from "../models/Booking.model";
import User from "../models/User.model";
import AuditLog from "../models/AuditLog.model";
import { recordPaymentLedger } from "../services/paymentProvider.service";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

function response() {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}

const first = { _id: new mongoose.Types.ObjectId(), name: "First Finance", adminRole: "super_admin" };
const second = { _id: new mongoose.Types.ObjectId(), name: "Second Finance", adminRole: "super_admin" };
const REF = "TXN-SECOND-REVIEW-1";

async function receivedBooking(tag: string) {
  const student = await User.create({ name: "Student", email: `student-${tag}@example.test`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
  const tutor = await User.create({ name: "Tutor", email: `tutor-${tag}@example.test`, password: "password123", role: "tutor" });
  const booking = await Booking.create({ student: student._id, tutor: tutor._id, amount: 100, finalAgreedRate: 100, subtotal: 100, studentTotal: 100, tutorNet: 80, feeConfig: { tutorFeePercent: 20 }, schedule: "Monday", teachingMode: "online", paymentStatus: "received" });
  await recordPaymentLedger({ providerTransactionId: REF, eventType: "payment.succeeded", status: "succeeded", amount: 100, currency: "PKR", bookingId: booking.id });
  return booking;
}

async function request(bookingId: string, user = first) {
  const res = response();
  await updatePaymentStatus({ body: { paymentStatus: "confirmed", paymentNote: "Bank receipt verified", paymentEvidenceReference: REF }, params: { id: bookingId }, user } as any, res as any);
  return res;
}

async function review(bookingId: string, decision: "approve" | "reject", user = second) {
  const res = response();
  await reviewPaymentConfirmation({ params: { id: bookingId }, body: { decision, note: "Checked against gateway statement" }, user } as any, res as any);
  return res;
}

describe("M1 second reviewer: a confirmation needs a different finance user to approve it", () => {
  it("records the request without changing the payment status", async () => {
    const booking = await receivedBooking("request");
    const res = await request(booking.id);
    expect(res.status).toHaveBeenCalledWith(202);
    const saved = await Booking.findById(booking.id);
    expect(saved?.paymentStatus).toBe("received");
    expect(String(saved?.paymentConfirmationRequest?.requestedBy)).toBe(String(first._id));
  });

  it("refuses a second request while one is already awaiting review", async () => {
    const booking = await receivedBooking("duplicate");
    await request(booking.id);
    const res = await request(booking.id, second);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "PAYMENT_CONFIRMATION_PENDING" }));
  });

  it("does not let the requester approve their own confirmation", async () => {
    const booking = await receivedBooking("self");
    await request(booking.id);
    const res = await review(booking.id, "approve", first);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "SAME_REVIEWER" }));
    expect((await Booking.findById(booking.id))?.paymentStatus).toBe("received");
  });

  it("confirms only when a different finance user approves, and records both people", async () => {
    const booking = await receivedBooking("approve");
    await request(booking.id);
    const res = await review(booking.id, "approve");
    expect(res.status).toHaveBeenCalledWith(200);
    const saved = await Booking.findById(booking.id);
    expect(saved?.paymentStatus).toBe("confirmed");
    expect(saved?.paymentConfirmationRequest).toBeUndefined();
    expect(saved?.paymentEvidenceReference).toBe(REF);
    const audit = await AuditLog.findOne({ action: "payment_confirmed", targetId: booking.id }).lean();
    expect(audit?.metadata).toEqual(expect.objectContaining({ requestedBy: String(first._id), reviewedBy: String(second._id) }));
  });

  it("clears the request when a different user rejects it, leaving the payment unconfirmed", async () => {
    const booking = await receivedBooking("reject");
    await request(booking.id);
    const res = await review(booking.id, "reject");
    expect(res.status).toHaveBeenCalledWith(200);
    const saved = await Booking.findById(booking.id);
    expect(saved?.paymentStatus).toBe("received");
    expect(saved?.paymentConfirmationRequest).toBeUndefined();
  });

  it("returns 409 when there is nothing awaiting review", async () => {
    const booking = await receivedBooking("none");
    const res = await review(booking.id, "approve");
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "NO_PENDING_PAYMENT_CONFIRMATION" }));
  });
});
