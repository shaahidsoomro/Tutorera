// Regression tests for audit findings T2-T7 (docs/PLATFORM_AUDIT_2026-12-19.md).
import mongoose, { Types } from "mongoose";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { Response } from "express";
import app from "../app";
import User from "../models/User.model";
import TutorProfile from "../models/TutorProfile.model";
import TutorDocumentReview from "../models/TutorDocumentReview.model";
import SafetyCase from "../models/SafetyCase.model";
import AccountEnforcement from "../models/AccountEnforcement.model";
import ParentLinkRequest from "../models/ParentLinkRequest.model";
import { rejectComponent } from "../services/verification.service";
import { resolveSafetyCase } from "../controllers/adminControlTower.controller";
import { setPoliceNotRequired, setHomeTuitionEligibility } from "../controllers/tracking.controller";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const mockRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
};
const statusOf = (res: Response) => (res.status as jest.Mock).mock.calls[0]?.[0] ?? 200;

let seq = 0;
async function mkUser(role: "admin" | "tutor" | "student" | "parent") {
  seq += 1;
  return User.create({
    name: `${role}${seq}`, email: `${role}${seq}-t27@test.com`, password: "password123", role,
    phone: role === "tutor" ? `+92322000${String(seq).padStart(4, "0")}` : undefined,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
  });
}

describe("T2: rejecting a live tutor's core document removes them from the marketplace", () => {
  it("revokes verification and marketplace eligibility", async () => {
    const tutor = await mkUser("tutor");
    const profile = await TutorProfile.create({
      user: tutor._id, fullName: tutor.name, verificationStatus: "approved", isVerified: true, marketplaceEligible: true,
      cnicVerificationStatus: "approved", degreeVerificationStatus: "approved", demoVideoStatus: "approved",
    });
    const review = await TutorDocumentReview.create({
      tutor: tutor._id, tutorProfile: profile._id, component: "degree", status: "pending", slaHours: 24,
      slaDeadline: new Date(Date.now() + 86400000),
    });
    await rejectComponent(review.id, "Degree is unreadable", { id: new Types.ObjectId().toString(), name: "Admin", role: "admin" } as any);
    const after = (await TutorProfile.findById(profile._id))!;
    expect(after.degreeVerificationStatus).toBe("rejected");
    expect(after.isVerified).toBe(false);
    expect(after.marketplaceEligible).toBe(false);
    expect(after.verificationStatus).toBe("rejected");
  });
});

describe("T3: new agreement versions force re-acceptance", () => {
  it("clears acceptance and marketplace eligibility when a re-acceptance version is published", async () => {
    const { publishAdminAgreement } = await import("../controllers/legalAgreement.controller");
    const LegalAgreement = (await import("../models/LegalAgreement.model")).default;
    const admin = await mkUser("admin");
    const tutor = await mkUser("tutor");
    const profile = await TutorProfile.create({
      user: tutor._id, fullName: tutor.name, countryCode: "PK", verificationStatus: "approved", isVerified: true,
      marketplaceEligible: true, agreementAcceptedAt: new Date(), agreementVersion: "1.0", legacyAgreementStatus: "accepted",
      cnicVerificationStatus: "approved", degreeVerificationStatus: "approved", demoVideoStatus: "approved",
    });
    const agreement = await LegalAgreement.create({
      documentType: "TUTOR_AGREEMENT", country: "PK", locale: "en", version: "2.0", title: "Tutor Agreement",
      content: "New terms", contentHash: "hash-v2", status: "draft", requiresReacceptance: true,
    } as any);
    const res = mockRes();
    await publishAdminAgreement({ params: { id: agreement.id }, body: {}, user: { _id: admin._id, name: "Admin", role: "admin" }, app: { get: () => undefined } } as any, res);
    expect(statusOf(res)).toBe(200);
    const after = (await TutorProfile.findById(profile._id))!;
    expect(after.agreementAcceptanceRequired).toBe(true);
    expect(after.agreementAcceptedAt).toBeFalsy();
    expect(after.marketplaceEligible).toBe(false);
    expect(after.legacyAgreementStatus).toBe("reacceptance_pending");
    const { isAgreementSatisfied } = await import("../services/eligibility.service");
    expect(isAgreementSatisfied(after)).toBe(false);
  });
});

describe("T4: police verification gates home tuition", () => {
  const callTracking = async (fn: any, admin: any, tutorId: string, body: any) => {
    const res = mockRes();
    await fn({ params: { tutorId, id: tutorId }, body, query: {}, user: { _id: admin._id, name: admin.name, role: "admin" } } as any, res);
    return res;
  };
  it("rejects a police waiver without a reason and a home-tuition grant without approved police check", async () => {
    const admin = await mkUser("admin");
    const tutor = await mkUser("tutor");
    const tp = await TutorProfile.create({ user: tutor._id, fullName: tutor.name, policeVerificationStatus: "pending" });
    const waiver = await callTracking(setPoliceNotRequired, admin, tp.id, { notRequired: true, reason: "  " });
    expect(statusOf(waiver)).toBe(400);
    const grant = await callTracking(setHomeTuitionEligibility, admin, tp.id, { eligible: true });
    expect(statusOf(grant)).toBe(400);
    expect((await TutorProfile.findOne({ user: tutor._id }))!.homeTuitionEligible).toBeFalsy();
  });
});

describe("T5: resolving a safety case with suspend/ban fully enforces", () => {
  it.each([["account_suspended", "suspended"], ["account_banned", "banned"]])("%s sets canonical moderation fields, revokes sessions, records enforcement", async (actionTaken, expected) => {
    const admin = await mkUser("admin");
    const reported = await mkUser("tutor");
    const c = await SafetyCase.create({ caseId: `SC-T5-${actionTaken}`, reportedUser: reported._id, category: "harassment", severity: "high" });
    const res = mockRes();
    await resolveSafetyCase({ params: { id: c.id }, body: { actionTaken, resolutionSummary: "Confirmed misconduct by tutor" }, query: {}, user: { _id: admin._id, name: "Admin", role: "admin" } } as any, res);
    expect(statusOf(res)).toBe(200);
    const u = (await User.findById(reported._id))!;
    expect(u.isActive).toBe(false);
    expect(u.moderationStatus).toBe(expected);
    expect(u.accountStatus).toBe("registered"); // application lifecycle untouched
    expect(u.sessionInvalidBefore).toBeTruthy();
    expect(String(u.moderationCase)).toBe(c.id);
    if (expected === "suspended") expect(u.suspendedAt).toBeTruthy(); else expect(u.bannedAt).toBeTruthy();
    const rows = await AccountEnforcement.find({ user: reported._id }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].resultingStatus).toBe(expected);
  });

  it("a suspended account can be reinstated through the normal enforcement path", async () => {
    const admin = await mkUser("admin");
    await User.updateOne({ _id: admin._id }, { adminRole: "super_admin" });
    const reported = await mkUser("student");
    const c = await SafetyCase.create({ caseId: "SC-T5-REINSTATE", reportedUser: reported._id, category: "harassment", severity: "high" });
    await resolveSafetyCase({ params: { id: c.id }, body: { actionTaken: "account_suspended", resolutionSummary: "Temporary suspension pending review" }, query: {}, user: { _id: admin._id, name: "Admin", role: "admin" } } as any, mockRes());
    const token = jwt.sign({ id: admin.id }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
    await request(app).post(`/api/v1/admin/users/${reported.id}/enforcement`).set("Authorization", `Bearer ${token}`)
      .send({ action: "reinstate", reason: "Review completed, no violation" }).expect(200);
    const u = (await User.findById(reported._id))!;
    expect(u.isActive).toBe(true);
    expect(u.moderationStatus).toBe("active");
  });
});

describe("T6: parent link code attempts are bounded atomically", () => {
  it("never accepts more than 5 attempts under concurrent guessing", async () => {
    const parent = await mkUser("parent");
    const student = await mkUser("student");
    const token = jwt.sign({ id: parent.id }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
    const link = await ParentLinkRequest.create({
      parent: parent._id, student: student._id, codeHash: crypto.createHash("sha256").update("123456").digest("hex"),
      name: "Child", level: "O-Level (Cambridge / Edexcel)", subjects: ["Mathematics"], relationship: "child",
      status: "pending", attempts: 0, expiresAt: new Date(Date.now() + 3600_000),
    });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      request(app).post("/api/v1/parent/children/confirm").set("Authorization", `Bearer ${token}`)
        .send({ requestId: link.id, code: String(100000 + i) })));
    const answered400 = results.filter((r) => r.status === 400).length;
    expect(answered400).toBeLessThanOrEqual(5);
    expect((await ParentLinkRequest.findById(link._id))!.attempts).toBeLessThanOrEqual(5);
  });
});
