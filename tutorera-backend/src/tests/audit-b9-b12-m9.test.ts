// Audit B9, B10, B11, B12, M9 regression tests.
import mongoose from "mongoose";
import { Response } from "express";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import RequestModel from "../models/Request.model";
import Bid from "../models/Bid.model";
import MatchLog from "../models/MatchLog.model";
import SafetyCase from "../models/SafetyCase.model";
import GuaranteeClaim from "../models/GuaranteeClaim.model";
import { getRankedOffers, submitMatchFeedback } from "../controllers/matching.controller";
import { raiseBookingDispute } from "../controllers/booking.controller";
import { submitClaim, updateClaimStatus } from "../controllers/guaranteeClaim.controller";
import { buildTeachingModeFilter } from "../utils/teachingMode";
import { AuthRequest } from "../types";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

function mockResponse(): Response {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
}
const mockReq = (o: Partial<AuthRequest>) =>
  ({ params: {}, body: {}, user: undefined, ...o }) as unknown as AuthRequest;

let seq = 0;
async function mkUser(role: "student" | "tutor" | "admin", extra: Record<string, unknown> = {}) {
  seq += 1;
  return User.create({
    name: `${role}${seq}`,
    email: `${role}${seq}-b9@test.com`,
    password: "password123",
    role,
    phone: role === "tutor" ? `+92300000${String(seq).padStart(4, "0")}` : undefined,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
    ...extra,
  });
}

async function mkRequest(studentId: any) {
  return RequestModel.create({
    student: studentId, subject: "Mathematics", level: "O-Level (Cambridge / Edexcel)",
    description: "Exam preparation", budget: 1000, pricingUnit: "hour", currency: "PKR",
    allowCounterOffers: true, countryCode: "PK", timezone: "UTC", scheduleTimezone: "UTC",
    teachingMode: "in-person", schedule: "Weekdays afternoon", status: "open",
  });
}
async function mkBid(requestId: any, tutorId: any) {
  return Bid.create({
    request: requestId, tutor: tutorId, amount: 1000, currency: "PKR", initialStudentRate: 1000,
    pricingUnit: "hour", expiresAt: new Date(Date.now() + 86400000), message: "Hello", status: "submitted",
  });
}
async function mkBooking(studentId: any, tutorId: any, extra: Record<string, unknown> = {}) {
  return Booking.create({
    student: studentId, tutor: tutorId, bid: new mongoose.Types.ObjectId(), request: new mongoose.Types.ObjectId(),
    amount: 1000, finalAgreedRate: 1000, subtotal: 1000, studentTotal: 1000, tutorNet: 800,
    feeConfig: { version: 1 }, schedule: "Mon 5pm", status: "upcoming", paymentStatus: "confirmed", ...extra,
  });
}

describe("B9 ranked offers hide tutor contact details before payment", () => {
  it("omits email/phone until a confirmed booking exists for that tutor", async () => {
    const student = await mkUser("student");
    const tutorA = await mkUser("tutor");
    const tutorB = await mkUser("tutor");
    const request = await mkRequest(student._id);
    await mkBid(request._id, tutorA._id);
    await mkBid(request._id, tutorB._id);

    const res = mockResponse();
    await getRankedOffers(mockReq({ params: { requestId: String(request._id) }, user: { _id: student._id, role: "student" } as any }), res);
    const before = (res.json as jest.Mock).mock.calls[0][0];
    expect(before.offers).toHaveLength(2);
    for (const o of before.offers) {
      expect(o.tutor.email).toBeUndefined();
      expect(o.tutor.phone).toBeUndefined();
      expect(o.tutor.name).toBeDefined();
    }

    await mkBooking(student._id, tutorA._id, { request: request._id });
    const res2 = mockResponse();
    await getRankedOffers(mockReq({ params: { requestId: String(request._id) }, user: { _id: student._id, role: "student" } as any }), res2);
    const after = (res2.json as jest.Mock).mock.calls[0][0].offers;
    const a = after.find((o: any) => String(o.tutor._id) === String(tutorA._id));
    const b = after.find((o: any) => String(o.tutor._id) === String(tutorB._id));
    expect(a.tutor.email).toBe(tutorA.email);
    expect(b.tutor.email).toBeUndefined();
    expect(b.tutor.phone).toBeUndefined();
  });
});

describe("B10 match feedback ownership and single-write", () => {
  async function setup() {
    const student = await mkUser("student");
    const tutor = await mkUser("tutor");
    const request = await mkRequest(student._id);
    await MatchLog.create({ request: request._id, student: student._id, tutor: tutor._id, score: 80, tier: "strong", mode: "in-person" });
    return { student, tutor, request };
  }
  const send = async (user: any, body: any) => {
    const res = mockResponse();
    await submitMatchFeedback(mockReq({ body, user: { _id: user._id, role: user.role } as any }), res);
    return res;
  };

  it("rejects a non-owner and leaves feedback untouched", async () => {
    const { tutor, request } = await setup();
    const attacker = await mkUser("student");
    const res = await send(attacker, { requestId: String(request._id), tutorId: String(tutor._id), feedbackScore: 1 });
    expect(res.status).toHaveBeenCalledWith(403);
    expect((await MatchLog.findOne({ request: request._id }))?.feedbackScore).toBeUndefined();
  });

  it("lets the owner submit once, then refuses to overwrite", async () => {
    const { student, tutor, request } = await setup();
    const body = { requestId: String(request._id), tutorId: String(tutor._id), feedbackScore: 5 };
    const ok = await send(student, body);
    expect(ok.status).not.toHaveBeenCalled();
    const again = await send(student, { ...body, feedbackScore: 1 });
    expect(again.status).toHaveBeenCalledWith(409);
    expect((await MatchLog.findOne({ request: request._id }))?.feedbackScore).toBe(5);
  });

  it("validates the score range", async () => {
    const { student, tutor, request } = await setup();
    const res = await send(student, { requestId: String(request._id), tutorId: String(tutor._id), feedbackScore: 9 });
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe("B11 in-person teaching mode filter", () => {
  it("normalises in-person / in_person / home to the stored value", () => {
    for (const v of ["in-person", "in_person", "home", "In Person"]) {
      const f = buildTeachingModeFilter(v) as { $in: string[] };
      expect(f.$in).toEqual(expect.arrayContaining(["in-person", "both"]));
    }
    expect(buildTeachingModeFilter("online")).toEqual({ $in: ["online", "both"] });
    expect(buildTeachingModeFilter("all")).toBeUndefined();
  });

  it("matches a request stored as in-person", async () => {
    const student = await mkUser("student");
    await mkRequest(student._id);
    for (const v of ["in-person", "in_person", "home"]) {
      const found = await RequestModel.countDocuments({ teachingMode: buildTeachingModeFilter(v) });
      expect(found).toBe(1);
    }
  });
});

describe("B12 booking disputes", () => {
  const dispute = async (user: any, bookingId: any) => {
    const res = mockResponse();
    await raiseBookingDispute(mockReq({ params: { id: String(bookingId) }, body: { reason: "Tutor never showed up" }, user: { _id: user._id, role: user.role, name: user.name } as any }), res);
    return res;
  };

  it("refuses disputes from non-disputable payment states", async () => {
    const student = await mkUser("student");
    const tutor = await mkUser("tutor");
    for (const paymentStatus of ["pending", "failed", "refunded"]) {
      const b = await mkBooking(student._id, tutor._id, { paymentStatus });
      const res = await dispute(student, b._id);
      expect(res.status).toHaveBeenCalledWith(409);
      expect((await Booking.findById(b._id))?.paymentStatus).toBe(paymentStatus);
    }
    expect(await SafetyCase.countDocuments()).toBe(0);
  });

  it("allows one billing dispute, rejects a second, and a safety report on the same booking is still possible", async () => {
    await SafetyCase.init();
    const student = await mkUser("student");
    const tutor = await mkUser("tutor");
    const b = await mkBooking(student._id, tutor._id);
    const first = await dispute(student, b._id);
    expect(first.status).toHaveBeenCalledWith(201);
    expect((await Booking.findById(b._id))?.paymentStatus).toBe("disputed");
    const second = await dispute(student, b._id);
    expect(second.status).toHaveBeenCalledWith(409);

    // safety report (no caseType) coexists with the billing dispute
    const safety = await SafetyCase.create({ caseId: "SC-SAFE-1", reportedUser: tutor._id, booking: b._id, category: "unsafe_conduct" });
    expect(safety._id).toBeDefined();
    expect(await SafetyCase.countDocuments({ booking: b._id })).toBe(2);
  });

  it("enforces a unique index: one billing_dispute per booking", async () => {
    await SafetyCase.init();
    const tutor = await mkUser("tutor");
    const booking = new mongoose.Types.ObjectId();
    await SafetyCase.create({ caseId: "SC-U-1", reportedUser: tutor._id, booking, category: "student_protection", caseType: "billing_dispute" });
    await expect(
      SafetyCase.create({ caseId: "SC-U-2", reportedUser: tutor._id, booking, category: "student_protection", caseType: "billing_dispute" })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("a prior safety report does not block a billing dispute", async () => {
    await SafetyCase.init();
    const student = await mkUser("student");
    const tutor = await mkUser("tutor");
    const b = await mkBooking(student._id, tutor._id);
    await SafetyCase.create({ caseId: "SC-SAFE-2", reportedUser: tutor._id, booking: b._id, category: "harassment" });
    const res = await dispute(student, b._id);
    expect(res.status).toHaveBeenCalledWith(201);
  });
});

describe("M9 guarantee claims", () => {
  async function fixture(payoutStatus = "pending") {
    const student = await mkUser("student");
    const tutor = await mkUser("tutor");
    const admin = await mkUser("admin");
    const booking = await mkBooking(student._id, tutor._id, { status: "completed", isFirstSession: true, payoutStatus });
    return { student, tutor, admin, booking };
  }
  const submit = async (student: any, booking: any) => {
    const res = mockResponse();
    await submitClaim(mockReq({ body: { bookingId: String(booking._id), reason: "Not good" }, user: { _id: student._id, role: "student", name: student.name, email: student.email } as any }), res);
    return res;
  };
  const decide = async (admin: any, claimId: any, status: string) => {
    const res = mockResponse();
    await updateClaimStatus(mockReq({ params: { id: String(claimId) }, body: { status }, user: { _id: admin._id, role: "admin", name: admin.name } as any }), res);
    return res;
  };

  it("holds payout while open, guards transitions, and releases on rejection", async () => {
    const { student, admin, booking } = await fixture();
    expect((await submit(student, booking)).status).toHaveBeenCalledWith(201);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("held");
    const claim = await GuaranteeClaim.findOne({ booking: booking._id });

    expect((await decide(admin, claim!._id, "rejected")).status).not.toHaveBeenCalledWith(409);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("pending");
    expect((await decide(admin, claim!._id, "approved")).status).toHaveBeenCalledWith(409);
    expect((await GuaranteeClaim.findById(claim!._id))?.status).toBe("rejected");
  });

  it("does not overwrite an already paid payout", async () => {
    const { student, admin, booking } = await fixture("paid");
    await submit(student, booking);
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("paid");
    const claim = await GuaranteeClaim.findOne({ booking: booking._id });
    await decide(admin, claim!._id, "rejected");
    expect((await Booking.findById(booking._id))?.payoutStatus).toBe("paid");
  });
});
