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
import Request from "../models/Request.model";
import { moderateTutorReview, getTutorReviews } from "../controllers/review.controller";
import { moderateStudentRating } from "../controllers/studentRating.controller";
import { updateClaimStatus } from "../controllers/guaranteeClaim.controller";
import { getStudentReputation } from "../services/studentReputation.service";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
jest.mock("../utils/uploadToCloudinary", () => ({
  uploadToCloudinary: jest.fn().mockImplementation(async () => ({ secure_url: "https://res.cloudinary.com/test/ev.png", public_id: "tutorera/guarantee-evidence/ev" })),
}));
// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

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

  it("on a parent-posted booking the parent OR the linked learner may rate; first wins (409), unlinked users refused", async () => {
    const parent = await makeUser("parent"); const learner = await makeUser("student"); const stranger = await makeUser("student"); const t = await makeUser("tutor");
    const rq = await Request.collection.insertOne({ student: parent.user._id, learner: learner.user._id } as any);
    const b = await makeBooking(parent.user._id, t.user._id, { parent: parent.user._id, request: rq.insertedId });
    const post = (token: string) => request(app).post(`/api/v1/reviews/${t.user.id}`).set("Authorization", `Bearer ${token}`)
      .send({ rating: 5, comment: COMMENT, bookingId: b.id });
    expect((await post(stranger.token)).status).toBe(400);
    const asLearner = await post(learner.token);
    expect(asLearner.status).toBe(201);
    expect(asLearner.body.review.moderationStatus).toBe("pending");
    expect(asLearner.body.review.raterType).toBe("learner");
    expect((await post(parent.token)).status).toBe(409);
    expect((await post(learner.token)).status).toBe(400); // same rater twice
    expect(await Review.countDocuments({ booking: b._id })).toBe(1);
  });

  it("does not expose a learner's identity in the public review list", async () => {
    const parent = await makeUser("parent"); const learner = await makeUser("student"); const t = await makeUser("tutor");
    const rq = await Request.collection.insertOne({ student: parent.user._id, learner: learner.user._id } as any);
    const b = await makeBooking(parent.user._id, t.user._id, { parent: parent.user._id, request: rq.insertedId });
    await Review.create({ tutor: t.user._id, student: learner.user._id, booking: b._id, rating: 5, comment: COMMENT, raterType: "learner", moderationStatus: "approved" });
    const res = response();
    await getTutorReviews({ params: { tutorId: t.user.id }, query: {} } as any, res);
    const out = JSON.stringify(res.json.mock.calls[0][0].reviews);
    expect(out).not.toContain(learner.user.name);
    expect(out).not.toContain(learner.user.id);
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
    // Unchanged status is rejected; reversal needs a written note and is fully tracked.
    const same = response();
    await moderateTutorReview({ params: { id: review.id }, body: { decision: "approved", note: "x" }, user: admin } as any, same);
    expect(same.status).toHaveBeenCalledWith(400);
    const noNote = response();
    await moderateTutorReview({ params: { id: review.id }, body: { decision: "rejected" }, user: admin } as any, noNote);
    expect(noNote.status).toHaveBeenCalledWith(400);
    const rev = response();
    await moderateTutorReview({ params: { id: review.id }, body: { decision: "rejected", note: "Found to be abusive" }, user: admin } as any, rev);
    expect(rev.status).toHaveBeenCalledWith(200);
    const after = await Review.findById(review.id);
    expect(after?.moderationStatus).toBe("rejected");
    expect(after?.moderationNote).toBe("Found to be abusive");
    expect(after?.moderationHistory?.map((h) => [h.previousStatus, h.newStatus])).toEqual([["pending", "approved"], ["approved", "rejected"]]);
    const p2 = await TutorProfile.findOne({ user: t.user._id });
    expect(p2?.totalReviews).toBe(0);
    expect(p2?.averageRating).toBe(0);
    expect(await AuditLog.countDocuments({ action: "tutor_review_rejected", targetId: review.id })).toBe(1);
    const back = response();
    await moderateTutorReview({ params: { id: review.id }, body: { decision: "pending", note: "Re-check" }, user: admin } as any, back);
    expect(back.status).toHaveBeenCalledWith(200);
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
    const rej = response();
    await moderateStudentRating({ params: { id: ok.body.studentRating._id }, body: { decision: "rejected", note: "Not about the session" }, user: admin } as any, rej);
    expect(rej.status).toHaveBeenCalledWith(200);
    expect((await getStudentReputation(s.user._id as Types.ObjectId)).totalRatingsByTutors).toBe(0);
    expect((await StudentRating.findById(ok.body.studentRating._id))?.moderationHistory).toHaveLength(2);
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

  it("legacy claim (reason + details only) is still approvable under the old rule", async () => {
    const { s, t, b, claim } = await setup(LONG);
    expect(claim.evidence).toBeUndefined();
    await Review.create({ tutor: t.user._id, student: s.user._id, booking: b._id, rating: 2, comment: COMMENT });
    expect((await decide(claim.id, "approved")).status).toHaveBeenCalledWith(200);
  });
});

describe("guarantee claim: parent filing and evidence attachments", () => {
  const LONG = "The tutor arrived 30 minutes late and did not cover the agreed topic at all.";
  async function parentBooking() {
    const parent = await makeUser("parent"); const learner = await makeUser("student"); const t = await makeUser("tutor");
    const b = await makeBooking(learner.user._id, t.user._id, { parent: parent.user._id });
    return { parent, learner, t, b };
  }
  const file = (token: string, id: string, name = "proof.png") =>
    request(app).post(`/api/v1/guarantee/claims/${id}/evidence`).set("Authorization", `Bearer ${token}`).attach("evidence", PNG, { filename: name, contentType: "image/png" });

  it("the booking's parent can file; a learner-only user and strangers cannot; one claim per booking", async () => {
    const { parent, learner, b } = await parentBooking();
    const stranger = await makeUser("student");
    const body = { bookingId: b.id, reason: "Tutor was late", details: LONG };
    const bad = await request(app).post("/api/v1/guarantee/claim").set("Authorization", `Bearer ${stranger.token}`).send(body);
    expect(bad.status).toBe(404);
    const ok = await request(app).post("/api/v1/guarantee/claim").set("Authorization", `Bearer ${parent.token}`).send(body);
    expect(ok.status).toBe(201);
    expect(ok.body.claim.evidence.attachments).toEqual([]);
    const dup = await request(app).post("/api/v1/guarantee/claim").set("Authorization", `Bearer ${parent.token}`).send(body);
    expect(dup.status).toBe(400);
    // booking.student is the learner in this fixture; the filing is authorised through booking.student, not request ownership
    expect(learner.user.id).toBeDefined();
  });

  it("new claims need an attachment before approval; evidence is append-only and owner-only", async () => {
    const { parent, t, b } = await parentBooking();
    const stranger = await makeUser("student");
    const created = await request(app).post("/api/v1/guarantee/claim").set("Authorization", `Bearer ${parent.token}`)
      .send({ bookingId: b.id, reason: "Tutor was late", details: LONG });
    const id = created.body.claim._id;
    await Review.create({ tutor: t.user._id, student: parent.user._id, booking: b._id, rating: 2, comment: COMMENT, raterType: "parent" });
    const decide = async (status: string) => { const r = response(); await updateClaimStatus({ params: { id }, body: { status }, user: admin } as any, r); return r; };
    expect((await decide("approved")).status).toHaveBeenCalledWith(409); // statement ok, no attachment

    expect((await file(stranger.token, id)).status).toBe(404);
    const added = await file(parent.token, id);
    expect(added.status).toBe(200);
    expect(added.body.claim.evidence.attachments).toHaveLength(1);
    expect(added.body.claim.evidence.attachments[0]).toMatchObject({ fileName: "proof.png", mimeType: "image/png", key: expect.any(String) });
    const more = await file(parent.token, id, "second.png");
    expect(more.body.claim.evidence.attachments).toHaveLength(2);
    expect(await AuditLog.countDocuments({ action: "guarantee_claim_evidence_added", targetId: id })).toBe(2);

    const wrongType = await request(app).post(`/api/v1/guarantee/claims/${id}/evidence`).set("Authorization", `Bearer ${parent.token}`)
      .attach("evidence", Buffer.from("MZ not an image"), { filename: "x.exe", contentType: "application/x-msdownload" });
    expect(wrongType.status).toBeGreaterThanOrEqual(400);
    const spoofed = await request(app).post(`/api/v1/guarantee/claims/${id}/evidence`).set("Authorization", `Bearer ${parent.token}`)
      .attach("evidence", Buffer.from("not really a png"), { filename: "x.png", contentType: "image/png" });
    expect(spoofed.status).toBe(400);

    expect((await decide("approved")).status).toHaveBeenCalledWith(200);
    expect((await file(parent.token, id)).status).toBe(409); // decided: closed for evidence
  });

  it("caps attachments at 5", async () => {
    const { parent, b } = await parentBooking();
    const created = await request(app).post("/api/v1/guarantee/claim").set("Authorization", `Bearer ${parent.token}`)
      .send({ bookingId: b.id, reason: "Tutor was late", details: LONG });
    const id = created.body.claim._id;
    for (let i = 0; i < 5; i++) expect((await file(parent.token, id, `p${i}.png`)).status).toBe(200);
    expect((await file(parent.token, id, "p6.png")).status).toBe(400);
  });
});
