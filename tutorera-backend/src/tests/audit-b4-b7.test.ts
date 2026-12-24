import mongoose from "mongoose";
import { Response } from "express";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import BookedSlot from "../models/BookedSlot.model";
import RequestModel from "../models/Request.model";
import Bid from "../models/Bid.model";
import Notification from "../models/Notification.model";
import { AuthRequest } from "../types";
import { rejectBid } from "../controllers/request.controller";
import { acceptReschedule } from "../controllers/booking.controller";
import { updateBookingStatus } from "../controllers/admin.controller";
import { creditReferrerOnFirstBooking } from "../controllers/referral.controller";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
jest.mock("../controllers/referral.controller", () => ({
  ...jest.requireActual("../controllers/referral.controller"),
  creditReferrerOnFirstBooking: jest.fn().mockResolvedValue(undefined),
}));

const io = { to: () => ({ emit: jest.fn() }) };
function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response & { status: jest.Mock; json: jest.Mock };
}
function mockReq(o: Partial<AuthRequest>): AuthRequest {
  return { params: {}, body: {}, app: { get: () => io }, ...o } as unknown as AuthRequest;
}
let n = 0;
async function users() {
  n++;
  const student = await User.create({ name: "Stu", email: `b47-s${n}@test.local`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
  const tutor = await User.create({ name: "Tut", email: `b47-t${n}@test.local`, password: "password123", role: "tutor" });
  return { student, tutor };
}
async function makeRequest(studentId: any, extra: Record<string, unknown> = {}) {
  return RequestModel.create({ student: studentId, subject: "Mathematics", level: "Matric", description: "Mathematics tutoring", budget: 1000, currency: "PKR", schedule: "Evenings", ...extra });
}
async function makeBid(requestId: any, tutorId: any, extra: Record<string, unknown> = {}) {
  return Bid.create({ request: requestId, tutor: tutorId, amount: 1000, initialStudentRate: 1000, currency: "PKR", message: "Available", status: "submitted", expiresAt: new Date(Date.now() + 86400000), ...extra });
}
async function makeBooking(studentId: any, tutorId: any, extra: Record<string, unknown> = {}) {
  return Booking.create({
    student: studentId, tutor: tutorId, bid: new mongoose.Types.ObjectId(), request: new mongoose.Types.ObjectId(),
    amount: 1000, finalAgreedRate: 1000, subtotal: 1000, studentTotal: 1000, tutorNet: 800, feeConfig: { version: 1 },
    schedule: "Mon 5pm", status: "upcoming", ...extra,
  });
}

describe("B4: rejecting an offer while the student is paying", () => {
  it("refuses to reject an offer whose checkout has started", async () => {
    const { student, tutor } = await users();
    const reqDoc = await makeRequest(student._id, { status: "awaiting_payment" });
    const bid = await makeBid(reqDoc._id, tutor._id, { status: "payment_pending", paymentReservationId: "r1", checkoutStartedAt: new Date(), paymentPendingExpiresAt: new Date(Date.now() + 60000) });
    await RequestModel.updateOne({ _id: reqDoc._id }, { $set: { acceptedOffer: bid._id } });
    const res = mockRes();
    await rejectBid(mockReq({ params: { id: reqDoc.id, bidId: bid.id }, user: { _id: student._id, role: "student" } as any }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect((await Bid.findById(bid._id))?.status).toBe("payment_pending");
    expect((await RequestModel.findById(reqDoc._id))?.status).toBe("awaiting_payment");
  });

  it("rejecting a different offer does not disturb the offer being paid", async () => {
    const { student, tutor } = await users();
    const other = await User.create({ name: "Tut2", email: `b47-o${n}@test.local`, password: "password123", role: "tutor" });
    const reqDoc = await makeRequest(student._id, { status: "awaiting_payment" });
    const paying = await makeBid(reqDoc._id, tutor._id, { status: "payment_pending", paymentReservationId: "r2", paymentPendingExpiresAt: new Date(Date.now() + 60000) });
    const bystander = await makeBid(reqDoc._id, other._id);
    await RequestModel.updateOne({ _id: reqDoc._id }, { $set: { acceptedOffer: paying._id } });
    const res = mockRes();
    await rejectBid(mockReq({ params: { id: reqDoc.id, bidId: bystander.id }, user: { _id: student._id, role: "student" } as any }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    const after = await RequestModel.findById(reqDoc._id);
    expect(after?.status).toBe("awaiting_payment");
    expect(String(after?.acceptedOffer)).toBe(String(paying._id));
    expect((await Bid.findById(paying._id))?.status).toBe("payment_pending");
  });

  it("rejecting an unstarted payment hold releases the request", async () => {
    const { student, tutor } = await users();
    const reqDoc = await makeRequest(student._id, { status: "awaiting_payment" });
    const hold = await makeBid(reqDoc._id, tutor._id, { status: "payment_pending", paymentReservationId: "r3", paymentPendingExpiresAt: new Date(Date.now() + 60000) });
    await RequestModel.updateOne({ _id: reqDoc._id }, { $set: { acceptedOffer: hold._id } });
    const res = mockRes();
    await rejectBid(mockReq({ params: { id: reqDoc.id, bidId: hold.id }, user: { _id: student._id, role: "student" } as any }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    const after = await RequestModel.findById(reqDoc._id);
    expect(after?.status).toBe("open");
    expect(after?.acceptedOffer).toBeUndefined();
    const bid = await Bid.findById(hold._id);
    expect(bid?.status).toBe("rejected");
    expect(bid?.paymentReservationId).toBeUndefined();
  });
});

describe("B6: admin booking completion uses IDs, not populated users", () => {
  it("fires referral credit and notifications with plain id strings", async () => {
    const { student, tutor } = await users();
    const booking = await makeBooking(student._id, tutor._id, { status: "ongoing", paymentStatus: "confirmed", isFirstSession: true });
    const res = mockRes();
    await updateBookingStatus(mockReq({ params: { id: booking.id }, body: { status: "completed" }, user: { _id: new mongoose.Types.ObjectId(), name: "Admin", role: "admin" } as any }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(creditReferrerOnFirstBooking).toHaveBeenCalledWith(String(student._id));
    expect(await Notification.countDocuments({ user: student._id })).toBe(1);
    expect(await Notification.countDocuments({ user: tutor._id })).toBe(1);
  });
});

describe("B7: accepting a reschedule moves the BookedSlot atomically", () => {
  const at = (h: number, d = 3) => { const x = new Date(Date.now() + d * 86400000); x.setUTCHours(h, 0, 0, 0); return x; };
  async function setup(proposedStart: Date, proposedEnd: Date) {
    const { student, tutor } = await users();
    const oldStart = at(9), oldEnd = at(10);
    const booking = await makeBooking(student._id, tutor._id, {
      scheduledStartAt: oldStart, scheduledEndAt: oldEnd,
      rescheduleProposal: { proposedBy: student._id, proposedByRole: "student", proposedStartAt: proposedStart, proposedEndAt: proposedEnd },
    });
    const date = new Date(oldStart); date.setUTCHours(0, 0, 0, 0);
    await BookedSlot.create({ tutor: tutor._id, student: student._id, booking: booking._id, date, startTime: "09:00", endTime: "10:00", startAt: oldStart, endAt: oldEnd });
    return { student, tutor, booking, oldStart, oldEnd };
  }

  it("frees the old time and blocks the new one", async () => {
    const { tutor, booking, oldStart } = await setup(at(14), at(15));
    const res = mockRes();
    await acceptReschedule(mockReq({ params: { id: booking.id }, user: { _id: tutor._id, role: "tutor" } as any }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    const slots = await BookedSlot.find({ booking: booking._id });
    expect(slots).toHaveLength(1);
    expect(slots[0].startAt?.getTime()).toBe(at(14).getTime());
    expect(await BookedSlot.countDocuments({ tutor: tutor._id, startAt: oldStart })).toBe(0);
    const b = await Booking.findById(booking._id);
    expect(b?.scheduledStartAt?.getTime()).toBe(at(14).getTime());
    expect(b?.rescheduleProposal?.proposedBy).toBeUndefined();
  });

  it("rejects a colliding new time and leaves booking, proposal and old slot untouched", async () => {
    const { student, tutor, booking, oldStart } = await setup(at(14), at(15));
    const date = new Date(at(14)); date.setUTCHours(0, 0, 0, 0);
    await BookedSlot.create({ tutor: tutor._id, student: student._id, booking: new mongoose.Types.ObjectId(), date, startTime: "14:30", endTime: "15:30", startAt: new Date(at(14).getTime() + 1800000), endAt: new Date(at(15).getTime() + 1800000) });
    const res = mockRes();
    await acceptReschedule(mockReq({ params: { id: booking.id }, user: { _id: tutor._id, role: "tutor" } as any }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    const slot = await BookedSlot.findOne({ booking: booking._id });
    expect(slot?.startAt?.getTime()).toBe(oldStart.getTime());
    const b = await Booking.findById(booking._id);
    expect(b?.scheduledStartAt?.getTime()).toBe(oldStart.getTime());
    expect(b?.rescheduleProposal?.proposedBy).toBeDefined();
  });
});
