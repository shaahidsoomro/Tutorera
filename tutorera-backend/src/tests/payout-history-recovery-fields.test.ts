import mongoose from "mongoose";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import TutorPayout from "../models/TutorPayout.model";
import { getMyPayouts } from "../controllers/earnings.controller";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const response = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const call = async (tutor: any) => {
  const res = response();
  await getMyPayouts({ user: { _id: tutor._id, role: "tutor" }, query: {} } as any, res);
  return res.json.mock.calls[0][0].payouts as any[];
};

const mkBooking = (student: any, tutor: any, tutorPayout: number) => Booking.create({ student: student._id, tutor: tutor._id, amount: 1000, finalAgreedRate: 1000, pricingUnit: "session", sessionCount: 1, subtotal: 1000, studentFee: 0, tutorFee: 200, tax: 30, studentTotal: 1000, tutorNet: tutorPayout, feeConfig: { version: "test" }, platformFee: 230, tutorPayout, schedule: "Evening", teachingMode: "online", status: "completed", paymentStatus: "confirmed", payoutStatus: "pending" } as any);

const offsets = () => [{ recovery: new mongoose.Types.ObjectId(), amount: 1, appliedAt: new Date() }];

const setup = async () => {
  const [student, tutorA, tutorB] = await User.create([
    { name: "Student", email: "rf-student@test.com", password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") },
    { name: "Tutor A", email: "rf-a@test.com", password: "password123", role: "tutor" },
    { name: "Tutor B", email: "rf-b@test.com", password: "password123", role: "tutor" },
  ]);
  return { student, tutorA, tutorB };
};

describe("GET /earnings/payouts recovery fields", () => {
  it("exposes gross and offset totals on a netted batch, and nothing else about recoveries", async () => {
    const { student, tutorA } = await setup();
    const b = await mkBooking(student, tutorA, 3000);
    await TutorPayout.create({ transferRef: "PYOUT-NET1", tutor: tutorA._id, bookings: [b._id], currency: "PKR", totalAmount: 1800, grossAmount: 3000, recoveryOffsetTotal: 1200, recoveryOffsets: offsets(), state: "requested", requestedAt: new Date(), adminNote: "internal secret" });
    const [row] = await call(tutorA);
    expect(row).toMatchObject({ _id: b._id, tutorPayout: 3000, grossAmount: 3000, recoveryOffsetTotal: 1200 });
    expect(row.grossAmount - row.recoveryOffsetTotal).toBe(1800);
    expect(row.autoCompleted).toBeUndefined();
    const json = JSON.stringify(row);
    expect(json).not.toMatch(/recoveryOffsets|adminNote|internal secret|PYOUT-NET1/);
  });

  it("exposes autoCompleted on a zero-net batch", async () => {
    const { student, tutorA } = await setup();
    const b = await mkBooking(student, tutorA, 50);
    await TutorPayout.create({ transferRef: "PYOUT-ZERO1", tutor: tutorA._id, bookings: [b._id], currency: "PKR", totalAmount: 0, grossAmount: 50, recoveryOffsetTotal: 50, recoveryOffsets: offsets(), autoCompleted: true, state: "completed", requestedAt: new Date(), completedAt: new Date() });
    const [row] = await call(tutorA);
    expect(row).toMatchObject({ grossAmount: 50, recoveryOffsetTotal: 50, autoCompleted: true });
  });

  it("does not expose another tutor's batch data", async () => {
    const { student, tutorA, tutorB } = await setup();
    const b = await mkBooking(student, tutorA, 3000);
    // A batch owned by B that (corruptly) references A's booking must not leak into A's or B's view.
    await TutorPayout.create({ transferRef: "PYOUT-OTHER", tutor: tutorB._id, bookings: [b._id], currency: "PKR", totalAmount: 1800, grossAmount: 3000, recoveryOffsetTotal: 1200, recoveryOffsets: offsets(), state: "requested", requestedAt: new Date() });
    const [row] = await call(tutorA);
    expect(row.recoveryOffsetTotal).toBeUndefined();
    expect(row.grossAmount).toBeUndefined();
    expect(await call(tutorB)).toHaveLength(0);
  });

  it("leaves payouts without offsets (or without a batch, or with a failed batch) unchanged", async () => {
    const { student, tutorA } = await setup();
    const plain = await mkBooking(student, tutorA, 770);
    const batched = await mkBooking(student, tutorA, 500);
    const failed = await mkBooking(student, tutorA, 400);
    await TutorPayout.create({ transferRef: "PYOUT-PLAIN", tutor: tutorA._id, bookings: [batched._id], currency: "PKR", totalAmount: 500, requestedAt: new Date(), state: "requested" });
    await TutorPayout.create({ transferRef: "PYOUT-FAILED", tutor: tutorA._id, bookings: [failed._id], currency: "PKR", totalAmount: 300, grossAmount: 400, recoveryOffsetTotal: 100, recoveryOffsets: offsets(), state: "failed", requestedAt: new Date() });
    const rows = await call(tutorA);
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(Object.keys(r)).not.toEqual(expect.arrayContaining(["grossAmount"]));
      expect(Object.keys(r)).not.toEqual(expect.arrayContaining(["recoveryOffsetTotal"]));
      expect(Object.keys(r)).not.toEqual(expect.arrayContaining(["autoCompleted"]));
    }
    expect(rows.find(r => String(r._id) === String(plain._id))).toMatchObject({ tutorPayout: 770, currency: "PKR" });
  });
});
