// Product rules: post-service feedback is two-way (student/parent <-> tutor),
// tied to a completed booking, reviewed by an admin before it feeds public
// ratings; guarantee claims need student feedback + complete evidence to be approved.
import request from "supertest";
import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import Review from "../models/Review.model";
import StudentRating from "../models/StudentRating.model";
import TutorProfile from "../models/TutorProfile.model";
import GuaranteeClaim from "../models/GuaranteeClaim.model";
import AuditLog from "../models/AuditLog.model";
import { moderateTutorReview, getTutorReviews } from "../controllers/review.controller";
import { moderateStudentRating } from "../controllers/studentRating.controller";
import { updateClaimStatus } from "../controllers/guaranteeClaim.controller";
import { getStudentReputation } from "../services/studentReputation.service";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const tokenFor = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
let n = 0;
async function makeUser(role: "student" | "tutor" | "parent") {
  n += 1;
  const user = await User.create({
    name: `${role} ${n}`, email: `${role}-${n}@fb-rules.test`, password: "password123", role, isActive: true,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
  });
  return { user, token: tokenFor(user.id) };
}
async function makeBooking(student: any, tutor: any, extra: Record<string, unknown> = {}) {
  return Booking.create({
    student, tutor, amount: 1000, finalAgreedRate: 1000, pricingUnit: "hour", sessionCount: 1, subtotal: 1000,
    studentFee: 0, tutorFee: 200, tax: 30, studentTotal: 1000, tutorNet: 770, feeConfig: { version: "test" },
    platformFee: 230, tutorPayout: 770, schedule: "Evening", teachingMode: "online",
    paymentStatus: "confirmed", payoutStatus: "pending", status: "completed", isFirstSession: true, ...extra,
  });
}
const admin = { _id: new mongoose.Types.ObjectId(), name: "Quality Admin", adminRole: "tutor_operations" } as any;
function response() {
  const res: any = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const COMMENT = "Great session, very clear explanations.";

describe("student/parent -> tutor feedback", () => {
  it("is created pending and does not move the public tutor rating", async () => {
    const s = await makeUser("student"); const t = await makeUser("tutor");
    await TutorProfile.create({ user: t.user._id, averageRating: 0, totalReviews: 0 });
    const b = await makeBooking(s.user._id, t.user._id);
    const res = await request(app).post(`/api/v1/reviews/${t.user.id}`).set("Authorization", `Bearer ${s.token}`)
      .send({ rating: 5, comment: COMMENT, bookingId: b.id });
    expect(res.status).toBe(201);
    expect(res.body.review.moderationStatus).toBe("pending");
    const profile = await TutorProfile.findOne({ user: t.user._id });
    expect(profile?.totalReviews).toBe(0);
  });

  it("on a parent-posted booking only the parent (request owner) may rate, not the learner", async () => {
    const parent = await makeUser("parent"); const learner = await makeUser("student"); const t = await makeUser("tutor");
    const b = await makeBooking(learner.user._id, t.user._id, { parent: parent.user._id });
    const asLearner = await request(app).post(`/api/v1/reviews/${t.user.id}`).set("Authorization", `Bearer ${learner.token}`)
      .send({ rating: 5, comment: COMMENT, bookingId: b.id });
    expect(asLearner.status).toBe(400);
    const asParent = await request(app).post(`/api/v1/reviews/${t.user.id}`).set("Authorization", `Bearer ${parent.token}`)
      .send({ rating: 4, comment: COMMENT, bookingId: b.id });
    expect(asParent.status).toBe(201);
    const dup = await request(app).post(`/api/v1/reviews/${t.user.id}`).set("Authorization", `Bearer ${parent.token}`)
      .send({ rating: 4, comment: COMMENT, bookingId: b.id });
    expect(dup.status).toBe(400);
  });

  it("public list hides pending/rejected but keeps legacy (no status) reviews", async () => {
    const s = await makeUser("student"); const t = await makeUser("tutor");
    const mk = async (status?: string) => {
      const b = await makeBooking(s.user._id, t.user._id);
      await Review.collection.insertOne({ tutor: t.user._id, student: s.user._id, booking: b._id, rating: 5, comment: COMMENT, ...(status ? { moderationStatus: status } : {}), createdAt: new Date() } as any);
    };
    await mk(); await mk("approved"); await mk("pending"); await mk("rejected");
    const res = response();
    await getTutorReviews({ params: { tutorId: t.user.id }, query: {} } as any, res);
    expect(res.json.mock.calls[0][0].total).toBe(2);
  });
});

describe("admin moderation of tutor reviews", () => {
  it("approve updates tutor aggregate, records reviewer and audit log; cannot be re-decided", async () => {
    const s = await makeUser("student"); const t = await makeUser("tutor");
    await TutorProfile.create({ user: t.user._id, averageRating: 0, totalReviews: 0 });
    const b = await makeBooking(s.user._id, t.user._id);
    const review = await Review.create({ tutor: t.user._id, student: s.user._id, booking: b._id, rating: 4, comment: COMMENT });
    expect(review.moderationStatus).toBe("pending");
    const res = response();
    await moderateTutorReview({ params: { id: review.id }, body: { decision: "approved" }, user: admin } as any, res);
    expect(res.status).toHaveBeenCalledWith(200);
    const saved = await Review.findById(review.id);
    expect(saved?.moderationStatus).toBe("approved");
    expect(String(saved?.moderatedBy)).toBe(String(admin._id));
    expect(saved?.moderatedAt).toBeInstanceOf(Date);
    const profile = await TutorProfile.findOne({ user: t.user._id });
    expect(profile?.totalReviews).toBe(1);
    expect(profile?.averageRating).toBe(4);
    expect(await AuditLog.countDocuments({ action: "tutor_review_approved", targetId: review.id })).toBe(1);
    const again = response();
    await moderateTutorReview({ params: { id: review.id }, body: { decision: "rejected" }, user: admin } as any, again);
    expect(again.status).toHaveBeenCalledWith(409);
  });

  it("route requires an existing admin permission (support role is refused)", async () => {
    const a = await User.create({ name: "Support", email: "support@fb-rules.test", password: "password123", role: "admin", adminRole: "support", isActive: true });
    const res = await request(app).patch(`/api/v1/admin/tutor-ratings/${new Types.ObjectId()}/moderate`)
      .set("Authorization", `Bearer ${tokenFor(a.id)}`).send({ decision: "approved" });
    expect(res.status).toBe(403);
  });
});

describe("tutor -> student ratings", () => {
  it("are pending, one per booking, only for own completed booking, and moderated before feeding reputation", async () => {
    const s = await makeUser("student"); const t = await makeUser("tutor"); const other = await makeUser("tutor");
    const b = await makeBooking(s.user._id, t.user._id);
    const body = { studentId: s.user.id, bookingId: b.id, rating: 5, comment: COMMENT };
    const stranger = await request(app).post("/api/v1/reviews/student-ratings").set("Authorization", `Bearer ${other.token}`).send(body);
    expect(stranger.status).toBe(400);
    const ok = await request(app).post("/api/v1/reviews/student-ratings").set("Authorization", `Bearer ${t.token}`).send(body);
    expect(ok.status).toBe(201);
    expect(ok.body.studentRating.moderationStatus).toBe("pending");
    const dup = await request(app).post("/api/v1/reviews/student-ratings").set("Authorization", `Bearer ${t.token}`).send(body);
    expect(dup.status).toBe(400);
    expect((await getStudentReputation(s.user._id as Types.ObjectId)).totalRatingsByTutors).toBe(0);
    const res = response();
    await moderateStudentRating({ params: { id: ok.body.studentRating._id }, body: { decision: "approved" }, user: admin } as any, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect((await getStudentReputation(s.user._id as Types.ObjectId)).totalRatingsByTutors).toBe(1);
    expect(await AuditLog.countDocuments({ action: "student_rating_approved" })).toBe(1);
    expect(await StudentRating.countDocuments({ moderationStatus: "approved" })).toBe(1);
  });
});

describe("guarantee claim approval gating", () => {
  const LONG = "The tutor arrived 30 minutes late and did not cover the agreed topic at all.";
  async function setup(details: string) {
    const s = await makeUser("student"); const t = await makeUser("tutor");
    const b = await makeBooking(s.user._id, t.user._id, { payoutStatus: "held" });
    const claim = await GuaranteeClaim.create({ student: s.user._id, booking: b._id, tutor: t.user._id, reason: "Tutor late", details });
    return { s, t, b, claim };
  }
  const decide = async (id: string, status: string) => {
    const res = response();
    await updateClaimStatus({ params: { id }, body: { status, adminNote: "ok" }, user: admin } as any, res);
    return res;
  };

  it("cannot be approved without student feedback", async () => {
    const { claim } = await setup(LONG);
    const res = await decide(claim.id, "approved");
    expect(res.status).toHaveBeenCalledWith(409);
    expect((await GuaranteeClaim.findById(claim.id))?.status).toBe("pending");
  });

  it("cannot be approved with feedback but incomplete evidence", async () => {
    const { s, t, b, claim } = await setup("too short");
    await Review.create({ tutor: t.user._id, student: s.user._id, booking: b._id, rating: 2, comment: COMMENT });
    const res = await decide(claim.id, "approved");
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it("is approved with feedback + evidence, and the payout stays held (no auto release)", async () => {
    const { s, t, b, claim } = await setup(LONG);
    await Review.create({ tutor: t.user._id, student: s.user._id, booking: b._id, rating: 2, comment: COMMENT });
    const res = await decide(claim.id, "approved");
    expect(res.status).toHaveBeenCalledWith(200);
    expect((await Booking.findById(b._id))?.payoutStatus).toBe("held");
  });

  it("rejecting is not gated", async () => {
    const { claim } = await setup("x");
    const res = await decide(claim.id, "rejected");
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
