// Owner decisions: claim evidence is private (signed, short-lived URLs for the
// claim owner and authorised admins only) and tutors can see the moderation
// status of reviews about them without it leaking into public ratings.
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import Review from "../models/Review.model";
import GuaranteeClaim from "../models/GuaranteeClaim.model";
import AuditLog from "../models/AuditLog.model";
import Request from "../models/Request.model";
import { uploadToCloudinary, getSignedDeliveryUrl } from "../utils/uploadToCloudinary";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
jest.mock("../utils/uploadToCloudinary", () => ({
  uploadToCloudinary: jest.fn().mockImplementation(async () => ({
    secure_url: "https://res.cloudinary.com/test/image/authenticated/PERMANENT.png",
    public_id: "tutorera/guarantee-evidence/ev1",
    resource_type: "image",
    format: "png",
  })),
  getSignedDeliveryUrl: jest.fn().mockImplementation((id: string) => `https://api.cloudinary.test/download?id=${id}&signature=SECRETSIG`),
}));
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const tokenFor = (id: string) => jwt.sign({ id }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
let n = 0;
async function makeUser(role: "student" | "tutor" | "parent" | "admin", extra: Record<string, unknown> = {}) {
  n += 1;
  const user = await User.create({
    name: `${role} ${n}`, email: `${role}-${n}@priv-ev.test`, password: "password123", role, isActive: true,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}), ...extra,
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
const LONG = "The tutor arrived 30 minutes late and did not cover the agreed topic at all.";
const COMMENT = "Great session, very clear explanations.";

describe("private claim evidence", () => {
  async function claimWithEvidence() {
    const parent = await makeUser("parent"); const learner = await makeUser("student"); const t = await makeUser("tutor");
    const b = await makeBooking(learner.user._id, t.user._id, { parent: parent.user._id });
    const created = await request(app).post("/api/v1/guarantee/claim").set("Authorization", `Bearer ${parent.token}`)
      .send({ bookingId: b.id, reason: "Tutor was late", details: LONG });
    const id = created.body.claim._id as string;
    const added = await request(app).post(`/api/v1/guarantee/claims/${id}/evidence`).set("Authorization", `Bearer ${parent.token}`)
      .attach("evidence", PNG, { filename: "proof.png", contentType: "image/png" });
    expect(added.status).toBe(200);
    return { parent, learner, t, b, id, added };
  }
  const urlFor = (token: string, id: string, key = "tutorera/guarantee-evidence/ev1") =>
    request(app).get(`/api/v1/guarantee/claims/${id}/evidence/${encodeURIComponent(key)}/url`).set("Authorization", `Bearer ${token}`);

  it("uploads new evidence as private and never returns a permanent URL", async () => {
    const { id, added, parent } = await claimWithEvidence();
    expect((uploadToCloudinary as jest.Mock).mock.calls.at(-1)).toEqual([expect.any(Buffer), "tutorera/guarantee-evidence", "auto", true]);
    const att = added.body.claim.evidence.attachments[0];
    expect(att).toMatchObject({ key: "tutorera/guarantee-evidence/ev1", private: true, legacy: false, fileName: "proof.png" });
    expect(att.url).toBeUndefined();
    expect(JSON.stringify(added.body)).not.toContain("PERMANENT");
    const mine = await request(app).get("/api/v1/guarantee/my").set("Authorization", `Bearer ${parent.token}`);
    expect(JSON.stringify(mine.body)).not.toContain("PERMANENT");
    // And nothing permanent is stored.
    const stored = await GuaranteeClaim.findById(id).lean();
    expect(stored?.evidence?.attachments?.[0]?.url).toBeUndefined();
  });

  it("owner gets a fresh signed URL; strangers, other roles and unknown keys get 404", async () => {
    const { parent, id, t } = await claimWithEvidence();
    const ok = await urlFor(parent.token, id);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ legacy: false, fileName: "proof.png" });
    expect(ok.body.url).toContain("signature=SECRETSIG");
    expect(new Date(ok.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const [pid, , , ttl] = (getSignedDeliveryUrl as jest.Mock).mock.calls.at(-1);
    expect(pid).toBe("tutorera/guarantee-evidence/ev1");
    expect(ttl).toBeLessThanOrEqual(600);
    expect(ok.headers["cache-control"]).toContain("no-store");
    const stranger = await makeUser("student");
    expect((await urlFor(stranger.token, id)).status).toBe(404);
    expect((await urlFor(t.token, id)).status).toBe(404); // the accused tutor cannot view it
    expect((await urlFor(parent.token, id, "tutorera/guarantee-evidence/nope")).status).toBe(404);
    const anon = await request(app).get(`/api/v1/guarantee/claims/${id}/evidence/x/url`);
    expect(anon.status).toBe(401);
  });

  it("admin with claims.read/manage can view and the view is audited without the URL; support admin cannot", async () => {
    const { id } = await claimWithEvidence();
    const ok = await makeUser("admin", { adminRole: "trust_and_safety" });
    const res = await urlFor(ok.token, id);
    expect(res.status).toBe(200);
    const logs = await AuditLog.find({ action: "guarantee_claim_evidence_viewed", targetId: id }).lean();
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain("SECRETSIG");
    expect(String(logs[0].actorId)).toBe(ok.user.id);
    const noPerm = await makeUser("admin", { adminRole: "growth" });
    expect((await urlFor(noPerm.token, id)).status).toBe(404);
    expect(await AuditLog.countDocuments({ action: "guarantee_claim_evidence_viewed" })).toBe(1);
  });

  it("legacy public attachments stay readable, flagged legacy:true", async () => {
    const parent = await makeUser("parent"); const learner = await makeUser("student"); const t = await makeUser("tutor");
    const b = await makeBooking(learner.user._id, t.user._id, { parent: parent.user._id });
    const claim = await GuaranteeClaim.collection.insertOne({
      student: parent.user._id, booking: b._id, tutor: t.user._id, reason: "r", details: LONG, status: "pending",
      evidence: { statement: LONG, attachments: [{ url: "https://res.cloudinary.com/test/image/upload/old.png", key: "old/key", fileName: "old.png", mimeType: "image/png", sizeBytes: 5, uploadedAt: new Date() }] },
    } as any);
    const id = String(claim.insertedId);
    const list = await request(app).get("/api/v1/guarantee/my").set("Authorization", `Bearer ${parent.token}`);
    expect(list.body.claims[0].evidence.attachments[0]).toMatchObject({ legacy: true, url: "https://res.cloudinary.com/test/image/upload/old.png" });
    const res = await urlFor(parent.token, id, "old/key");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ legacy: true, url: "https://res.cloudinary.com/test/image/upload/old.png" });
  });

  it("admin claim list carries no permanent URLs for private attachments", async () => {
    await claimWithEvidence();
    const a = await makeUser("admin", { adminRole: "trust_and_safety" });
    const res = await request(app).get("/api/v1/admin/guarantee-claims").set("Authorization", `Bearer ${a.token}`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain("PERMANENT");
    expect(res.body.claims[0].evidence.attachments[0]).toMatchObject({ private: true, legacy: false });
  });
});

describe("tutor view of own reviews (GET /reviews/mine)", () => {
  async function seed() {
    const t = await makeUser("tutor"); const other = await makeUser("tutor"); const s = await makeUser("student");
    const parent = await makeUser("parent"); const learner = await makeUser("student");
    const mk = async (tutor: any, rater: any, status?: string, extra: Record<string, unknown> = {}) => {
      const b = await makeBooking(rater.user._id, tutor.user._id);
      await Review.collection.insertOne({
        tutor: tutor.user._id, student: rater.user._id, booking: b._id, rating: 4, comment: COMMENT, raterType: "student",
        ...(status ? { moderationStatus: status } : {}), createdAt: new Date(), ...extra,
      } as any);
    };
    await mk(t, s, "pending");
    await mk(t, s, "approved");
    await mk(t, s, "rejected", { moderationNote: "INTERNAL abusive language", moderatedBy: other.user._id, moderationHistory: [{ previousStatus: "pending", newStatus: "rejected", note: "INTERNAL abusive language", at: new Date() }] });
    await mk(t, s); // legacy: no status
    await mk(t, learner, "approved", { raterType: "learner" });
    await mk(other, s, "pending"); // someone else's
    return { t, other, s, learner, parent };
  }

  it("shows all statuses for the tutor's own reviews only, without internal moderation data", async () => {
    const { t, learner } = await seed();
    const res = await request(app).get("/api/v1/reviews/mine").set("Authorization", `Bearer ${t.token}`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(5);
    const byStatus = (s: string) => res.body.reviews.filter((r: any) => r.moderationStatus === s);
    expect(byStatus("pending")).toHaveLength(1);
    expect(byStatus("rejected")).toHaveLength(1);
    expect(byStatus("approved")).toHaveLength(3); // approved x2 + legacy
    expect(byStatus("rejected")[0]).toMatchObject({ moderationLabel: "Rejected by moderation", countsTowardPublicRating: false });
    expect(byStatus("pending")[0].countsTowardPublicRating).toBe(false);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain("INTERNAL");
    expect(body).not.toContain("moderationNote");
    expect(body).not.toContain("moderationHistory");
    expect(body).not.toContain("moderatedBy");
    expect(body).not.toContain(learner.user.name);
    expect(body).not.toContain(learner.user.id);
    expect(res.body.reviews.find((r: any) => r.raterType === "learner").reviewer).toEqual({ name: "Learner" });
  });

  it("filters by status and validates it", async () => {
    const { t } = await seed();
    const rej = await request(app).get("/api/v1/reviews/mine?status=rejected").set("Authorization", `Bearer ${t.token}`);
    expect(rej.body.total).toBe(1);
    const appr = await request(app).get("/api/v1/reviews/mine?status=approved").set("Authorization", `Bearer ${t.token}`);
    expect(appr.body.total).toBe(3);
    expect((await request(app).get("/api/v1/reviews/mine?status=bogus").set("Authorization", `Bearer ${t.token}`)).status).toBe(400);
  });

  it("is tutor-only and the public list is unchanged (approved + legacy only)", async () => {
    const { t, s } = await seed();
    expect((await request(app).get("/api/v1/reviews/mine").set("Authorization", `Bearer ${s.token}`)).status).toBe(403);
    expect((await request(app).get("/api/v1/reviews/mine")).status).toBe(401);
    const pub = await request(app).get(`/api/v1/reviews/${t.user.id}`);
    expect(pub.status).toBe(200);
    expect(pub.body.total).toBe(3);
    expect(JSON.stringify(pub.body)).not.toContain("moderationLabel");
  });
});
