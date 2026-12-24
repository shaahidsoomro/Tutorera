import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import Review from "../models/Review.model";

const sign = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
const rnd = () => Math.random().toString(36).slice(2);

async function makeBooking(student: any, tutor: any) {
  return Booking.create({
    student: student._id, tutor: tutor._id, amount: 1000, finalAgreedRate: 1000, pricingUnit: "hour", sessionCount: 1,
    subtotal: 1000, studentFee: 0, tutorFee: 200, tax: 30, studentTotal: 1000, tutorNet: 770, feeConfig: { version: "test" },
    platformFee: 230, tutorPayout: 770, schedule: "Evening", teachingMode: "online",
    paymentStatus: "confirmed", payoutStatus: "pending", status: "completed", isFirstSession: true,
  });
}

describe("admin tutor ratings routes", () => {
  it("lists all reviews incl. pending, filters by status, scopes per tutor, and refuses non-admins", async () => {
    const admin = await User.create({ name: "Ops", email: `ratings-admin-${rnd()}@test.local`, password: "password123", role: "admin", adminRole: "tutor_operations" });
    const student = await User.create({ name: "Stu", email: `ratings-stu-${rnd()}@test.local`, password: "password123", role: "student", countryCode: "PK", dateOfBirth: new Date("1995-01-01") });
    const tutorA = await User.create({ name: "TutorA", email: `ratings-ta-${rnd()}@test.local`, password: "password123", role: "tutor", countryCode: "PK" });
    const tutorB = await User.create({ name: "TutorB", email: `ratings-tb-${rnd()}@test.local`, password: "password123", role: "tutor", countryCode: "PK" });
    const comment = "A sufficiently long review comment.";

    const mk = async (tutor: any, moderationStatus?: string) => Review.create({
      tutor: tutor._id, student: student._id, booking: (await makeBooking(student, tutor))._id, rating: 4, comment,
      ...(moderationStatus ? { moderationStatus } : {}),
    });
    const pending = await mk(tutorA); // schema default: pending
    const approved = await mk(tutorA, "approved");
    const rejected = await mk(tutorB, "rejected");
    // Legacy review: no moderationStatus stored at all.
    const legacy = await mk(tutorB, "approved");
    await Review.collection.updateOne({ _id: legacy._id }, { $unset: { moderationStatus: "" } });

    const auth = { Authorization: `Bearer ${sign(admin.id)}` };
    const ids = (body: any) => body.ratings.map((r: any) => String(r._id)).sort();

    const all = await request(app).get("/api/v1/admin/tutor-ratings").set(auth).expect(200);
    expect(all.body.success).toBe(true);
    expect(all.body.total).toBe(4);
    expect(ids(all.body)).toEqual([pending.id, approved.id, rejected.id, legacy.id].sort());
    const row = all.body.ratings.find((r: any) => r._id === pending.id);
    expect(row.moderationStatus).toBe("pending");
    expect(row).toHaveProperty("moderationHistory");
    expect(row.tutor.name).toBe("TutorA");

    const p = await request(app).get("/api/v1/admin/tutor-ratings?status=pending").set(auth).expect(200);
    expect(ids(p.body)).toEqual([pending.id]);
    const a = await request(app).get("/api/v1/admin/tutor-ratings?status=approved").set(auth).expect(200);
    expect(ids(a.body)).toEqual([approved.id, legacy.id].sort()); // legacy counts as approved
    const r = await request(app).get("/api/v1/admin/tutor-ratings?status=rejected").set(auth).expect(200);
    expect(ids(r.body)).toEqual([rejected.id]);
    await request(app).get("/api/v1/admin/tutor-ratings?status=bogus").set(auth).expect(400);

    const page = await request(app).get("/api/v1/admin/tutor-ratings?limit=2&page=2").set(auth).expect(200);
    expect(page.body.total).toBe(4);
    expect(page.body.ratings).toHaveLength(2);

    const perTutor = await request(app).get(`/api/v1/admin/tutor-ratings/${tutorA.id}`).set(auth).expect(200);
    expect(ids(perTutor.body)).toEqual([pending.id, approved.id].sort());

    await request(app).get("/api/v1/admin/tutor-ratings").set({ Authorization: `Bearer ${sign(student.id)}` }).expect(403);
    await request(app).get("/api/v1/admin/tutor-ratings").expect(401);
  });
});
