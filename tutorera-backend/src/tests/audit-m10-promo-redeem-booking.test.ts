// Audit M10: /promo-codes/redeem must derive the amount from a booking owned
// by the caller and must not trust client-supplied amounts.
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import PromoCode from "../models/PromoCode.model";
import PromoCodeRedemption from "../models/PromoCodeRedemption.model";

const tokenFor = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string, { expiresIn: "1h" });

async function setup(code: string) {
  const [student, other, tutor] = await User.create([
    { name: "S", email: `s-${code}@m10.test`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") },
    { name: "O", email: `o-${code}@m10.test`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") },
    { name: "T", email: `t-${code}@m10.test`, password: "password123", role: "tutor" },
  ]);
  const booking = await Booking.create({ student: student._id, tutor: tutor._id, amount: 1000, finalAgreedRate: 1000, pricingUnit: "hour", sessionCount: 1, subtotal: 1000, studentFee: 0, tutorFee: 200, tax: 30, studentTotal: 1000, tutorNet: 770, feeConfig: { version: "test" }, platformFee: 230, tutorPayout: 770, schedule: "Evening", teachingMode: "online", status: "upcoming" });
  const promo = await PromoCode.create({ code, discountType: "percentage", discountValue: 10, minBookingAmount: 100, maxRedemptionsPerUser: 1, applicableRoles: ["student", "parent"], isActive: true, validFrom: new Date(Date.now() - 60_000) });
  return { student, other, booking, promo, sToken: tokenFor(student.id), oToken: tokenFor(other.id) };
}
const redeem = (token: string, body: Record<string, unknown>) =>
  request(app).post("/api/v1/promo-codes/redeem").set("Authorization", `Bearer ${token}`).send(body);

describe("M10: promo redeem is booking-derived", () => {
  it("rejects a redemption with no bookingId (client amount alone is not trusted)", async () => {
    const t = await setup("M10A");
    const res = await redeem(t.sToken, { code: "M10A", amount: 1000000 });
    expect(res.status).toBe(400);
    expect(await PromoCodeRedemption.countDocuments({ promoCode: t.promo._id })).toBe(0);
  });

  it("rejects a client amount that differs from the booking amount", async () => {
    const t = await setup("M10B");
    const res = await redeem(t.sToken, { code: "M10B", bookingId: t.booking.id, amount: 5000 });
    expect(res.status).toBe(400);
    expect(await PromoCodeRedemption.countDocuments({ promoCode: t.promo._id })).toBe(0);
  });

  it("rejects a booking owned by someone else", async () => {
    const t = await setup("M10C");
    const res = await redeem(t.oToken, { code: "M10C", bookingId: t.booking.id });
    expect(res.status).toBe(404);
    expect(await PromoCodeRedemption.countDocuments({ promoCode: t.promo._id })).toBe(0);
  });

  it("rejects a malformed bookingId", async () => {
    const t = await setup("M10D");
    await redeem(t.sToken, { code: "M10D", bookingId: "not-an-id" }).expect(400);
  });

  it("redeems using the booking's amount (client amount optional, must match if sent)", async () => {
    const t = await setup("M10E");
    const res = await redeem(t.sToken, { code: "M10E", bookingId: t.booking.id, amount: 1000 });
    expect(res.status).toBe(200);
    const row = await PromoCodeRedemption.findOne({ promoCode: t.promo._id }).lean();
    expect(row).toMatchObject({ originalAmount: 1000, discountAmount: 100, finalAmount: 900 });

    const t2 = await setup("M10F");
    await redeem(t2.sToken, { code: "M10F", bookingId: t2.booking.id }).expect(200);
  });
});
