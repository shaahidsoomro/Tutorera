import AuditLog from "../models/AuditLog.model";
import Notification from "../models/Notification.model";
import TutorDocumentReview from "../models/TutorDocumentReview.model";
import TutorProfile from "../models/TutorProfile.model";
import { JOB_SCHEDULES } from "../config/scheduledJobs";
import { processReverificationReminders, runReverificationCampaign } from "../services/tutorReverification.service";
import sendEmail from "../utils/sendEmail";
import { app, request, makeAdmin, makeTutor, tutorToken, DOCS } from "./helpers/reverificationFixtures";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
jest.mock("../utils/uploadToCloudinary", () => ({
  uploadToCloudinary: jest.fn().mockResolvedValue({ secure_url: "https://cloudinary.test/new-doc.pdf", public_id: "new_doc" }),
  deleteFromCloudinary: jest.fn().mockResolvedValue(undefined),
  getSignedViewUrl: jest.fn().mockReturnValue("https://cloudinary.test/signed"),
}));
jest.mock("../middlewares/upload.middleware", () => ({
  ...jest.requireActual("../middlewares/upload.middleware"),
  verifyFileSignature: jest.fn().mockResolvedValue({ valid: true, detectedType: "application/pdf" }),
}));

const fakeIo = { to: () => ({ emit: () => undefined }) } as any;
const actor = { name: "Test Admin" };
const FILE = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const DAY = 86_400_000;

/** In-person tutor from the bulk-verify population: approved, exempt, nothing on file except a degree row. */
const makeBulkVerifiedHomeTutor = () => makeTutor({
  teachingMode: "in-person",
  policeVerificationStatus: "approved",
  education: [{ degree: "BSCS", institution: "NUST", year: 2020, degreeDoc: "", degreeDocPublicId: "" }],
});

async function enrol(profileId: string) {
  const result = await runReverificationCampaign({ dryRun: false, tutorIds: [profileId] }, actor, fakeIo);
  expect(result.marked).toBe(1);
}

describe("audit T1: tutor-side view", () => {
  it("returns none for a tutor outside the campaign and generic labels for one inside", async () => {
    const outside = await makeTutor({ adminApprovalExempt: false, cnicFront: DOCS.cnicFront, education: DOCS.education });
    const none = await request(app).get("/api/v1/tutors/me/reverification").set("Authorization", `Bearer ${tutorToken(outside.user)}`).expect(200);
    expect(none.body.reverification).toMatchObject({ status: "none", missing: [], dueAt: null });

    const { user, profile } = await makeBulkVerifiedHomeTutor();
    await enrol(profile._id.toString());
    const res = await request(app).get("/api/v1/tutors/me/reverification").set("Authorization", `Bearer ${tutorToken(user)}`).expect(200);
    expect(res.body.reverification.status).toBe("required");
    expect(res.body.reverification.dueAt).toBeTruthy();
    expect(res.body.reverification.documentsSubmitted).toBe(false);
    expect(res.body.reverification.missing.map((m: any) => m.label)).toEqual(expect.arrayContaining([
      "Identity document (CNIC / national ID)", "Educational certificate", "Police / background safety certificate",
    ]));
  });

  it("is tutor-only", async () => {
    await request(app).get("/api/v1/tutors/me/reverification").expect(401);
    const { token } = await makeAdmin();
    await request(app).get("/api/v1/tutors/me/reverification").set("Authorization", `Bearer ${token}`).expect(403);
  });
});

describe("audit T1: submission and verification through the existing flow", () => {
  it("a partial upload stays required; completing the evidence moves required -> submitted and queues review", async () => {
    const { user, profile } = await makeBulkVerifiedHomeTutor();
    await enrol(profile._id.toString());
    const bearer = `Bearer ${tutorToken(user)}`;

    await request(app).post("/api/v1/upload/verification").set("Authorization", bearer)
      .attach("cnicFront", FILE, "cnic.pdf").expect(200);
    expect((await TutorProfile.findById(profile._id).lean())?.reverification?.status).toBe("required");

    await request(app).post("/api/v1/upload/verification").set("Authorization", bearer)
      .attach("degree", FILE, "degree.pdf").attach("policeCertificate", FILE, "police.pdf").expect(200);
    const stored = await TutorProfile.findById(profile._id).lean();
    expect(stored?.reverification?.status).toBe("submitted");
    expect(stored?.reverification?.submittedAt).toBeTruthy();

    // They are in the EXISTING admin verification queue, like new applications.
    const queued = await TutorDocumentReview.find({ tutorProfile: profile._id, status: "pending" }).lean();
    expect(queued.map((q) => q.component).sort()).toEqual(["cnic", "degree", "police"]);

    const view = await request(app).get("/api/v1/tutors/me/reverification").set("Authorization", bearer).expect(200);
    expect(view.body.reverification).toMatchObject({ status: "submitted", documentsSubmitted: true, missing: [] });
  });

  it("admin approval of every required component (with evidence) moves submitted -> verified", async () => {
    const { user, profile } = await makeBulkVerifiedHomeTutor();
    await enrol(profile._id.toString());
    await request(app).post("/api/v1/upload/verification").set("Authorization", `Bearer ${tutorToken(user)}`)
      .attach("cnicFront", FILE, "cnic.pdf").attach("degree", FILE, "degree.pdf").attach("policeCertificate", FILE, "police.pdf").expect(200);
    const { auth } = await makeAdmin();
    const items = await TutorDocumentReview.find({ tutorProfile: profile._id, status: "pending" }).lean();
    expect(items).toHaveLength(3);

    for (const [index, item] of items.entries()) {
      await auth(request(app).post(`/api/v1/admin/verification/queue/${item._id}/approve`)).send({}).expect(200);
      const status = (await TutorProfile.findById(profile._id).lean())?.reverification?.status;
      expect(status).toBe(index < items.length - 1 ? "submitted" : "verified");
    }
    const done = await TutorProfile.findById(profile._id).lean();
    expect(done?.reverification?.verifiedAt).toBeTruthy();
    expect(await AuditLog.countDocuments({ action: "tutor_reverification_verified" })).toBe(1);
    // Owner decision: the blanket exemption is cleared once the evidence is verified.
    expect(done?.adminApprovalExempt).toBe(false);
  });

  it("does not clear the exemption before the tutor is verified", async () => {
    const { profile } = await makeBulkVerifiedHomeTutor();
    await enrol(profile._id.toString());
    expect((await TutorProfile.findById(profile._id).lean())?.adminApprovalExempt).toBe(true);
  });

  it("approving a queue item whose document is missing requires an override reason", async () => {
    const { profile, user } = await makeTutor({ cnicVerificationStatus: "pending", adminApprovalExempt: false });
    const review = await TutorDocumentReview.create({
      tutor: user._id, tutorProfile: profile._id, component: "cnic", status: "pending", priority: 0, slaHours: 24, slaDeadline: new Date(Date.now() + DAY),
    });
    const { auth } = await makeAdmin();
    const refused = await auth(request(app).post(`/api/v1/admin/verification/queue/${review._id}/approve`)).send({}).expect(422);
    expect(refused.body.missing).toEqual(["missing_identity_document"]);
    await auth(request(app).post(`/api/v1/admin/verification/queue/${review._id}/approve`))
      .send({ overrideReason: "Original sighted at the office" }).expect(200);
  });
});

describe("audit T1: uploading re-verification documents does not pause a live tutor", () => {
  const live = (p: any) => ({ isVerified: p.isVerified, marketplaceEligible: p.marketplaceEligible, verificationStatus: p.verificationStatus });

  it.each(["required", "overdue", "submitted"])("keeps a %s tutor live after an upload", async (status) => {
    const { user, profile } = await makeBulkVerifiedHomeTutor();
    await enrol(profile._id.toString());
    await TutorProfile.updateOne({ _id: profile._id }, { $set: { "reverification.status": status } });
    const before = live(await TutorProfile.findById(profile._id).lean());
    expect(before.marketplaceEligible).toBe(true);

    await request(app).post("/api/v1/upload/verification").set("Authorization", `Bearer ${tutorToken(user)}`)
      .attach("cnicFront", FILE, "cnic.pdf").expect(200);
    const after = await TutorProfile.findById(profile._id).lean();
    expect(live(after)).toEqual(before);
    expect(after?.cnicVerificationStatus).toBe("pending"); // still queued for review
    expect(await TutorDocumentReview.countDocuments({ tutorProfile: profile._id, component: "cnic", status: "pending" })).toBe(1);
  });

  it("an admin rejection still removes them", async () => {
    const { user, profile } = await makeBulkVerifiedHomeTutor();
    await enrol(profile._id.toString());
    await request(app).post("/api/v1/upload/verification").set("Authorization", `Bearer ${tutorToken(user)}`)
      .attach("cnicFront", FILE, "cnic.pdf").expect(200);
    const { auth } = await makeAdmin();
    const review = await TutorDocumentReview.findOne({ tutorProfile: profile._id, component: "cnic" });
    await auth(request(app).post(`/api/v1/admin/verification/queue/${review!._id}/reject`)).send({ reason: "Document is unreadable" }).expect(200);
    const stored = await TutorProfile.findById(profile._id).lean();
    expect(stored?.marketplaceEligible).toBe(false);
    expect(stored?.isVerified).toBe(false);
  });

  it("everyone else keeps the normal pause-on-replacement behaviour", async () => {
    const { user, profile } = await makeTutor({ adminApprovalExempt: false, cnicFront: DOCS.cnicFront, education: DOCS.education });
    await request(app).post("/api/v1/upload/verification").set("Authorization", `Bearer ${tutorToken(user)}`)
      .attach("cnicFront", FILE, "cnic.pdf").expect(200);
    const after = await TutorProfile.findById(profile._id).lean();
    expect(after).toMatchObject({ marketplaceEligible: false, isVerified: false, verificationStatus: "pending" });
  });
});

describe("audit T1: scheduled reminders", () => {
  const enrolWithDue = async (dueInDays: number) => {
    const { profile, user } = await makeBulkVerifiedHomeTutor();
    await runReverificationCampaign({ dryRun: false, tutorIds: [profile._id.toString()], dueInDays }, actor, fakeIo);
    return { profile, user };
  };

  it("registers on an existing daily cron", () => {
    const job = JOB_SCHEDULES.find((j) => j.name === "tutor-reverification-reminders");
    expect(job).toBeDefined();
    expect(["0 * * * *", "0 3 * * *"]).toContain(job!.cron);
  });

  it("sends one reminder per offset (14, 7, 3, 1 days), idempotently", async () => {
    const { profile } = await enrolWithDue(30);
    const dueAt = (await TutorProfile.findById(profile._id).lean())!.reverification!.dueAt!;
    const at = (daysBeforeDue: number) => new Date(dueAt.getTime() - daysBeforeDue * DAY + 60_000);
    const emailsBefore = (sendEmail as jest.Mock).mock.calls.length;

    expect((await processReverificationReminders(fakeIo, at(20))).remindersSent).toBe(0);
    expect((await processReverificationReminders(fakeIo, at(13.9))).remindersSent).toBe(1);
    expect((await processReverificationReminders(fakeIo, at(13.9))).remindersSent).toBe(0); // idempotent
    expect((await processReverificationReminders(fakeIo, at(10))).remindersSent).toBe(0);
    expect((await processReverificationReminders(fakeIo, at(6.9))).remindersSent).toBe(1);
    expect((await processReverificationReminders(fakeIo, at(2.9))).remindersSent).toBe(1);
    expect((await processReverificationReminders(fakeIo, at(0.9))).remindersSent).toBe(1);
    expect((await processReverificationReminders(fakeIo, at(0.9))).remindersSent).toBe(0);

    const stored = await TutorProfile.findById(profile._id).lean();
    expect(stored?.reverification).toMatchObject({ status: "required", remindersSent: 4 });
    expect(stored?.reverification?.lastReminderAt).toBeTruthy();
    expect((sendEmail as jest.Mock).mock.calls.length - emailsBefore).toBe(4);
  });

  it("a missed run sends a single catch-up reminder, not a burst", async () => {
    const { profile } = await enrolWithDue(30);
    const dueAt = (await TutorProfile.findById(profile._id).lean())!.reverification!.dueAt!;
    const result = await processReverificationReminders(fakeIo, new Date(dueAt.getTime() - 2 * DAY));
    expect(result.remindersSent).toBe(1);
    expect((await TutorProfile.findById(profile._id).lean())?.reverification?.remindersSent).toBe(3);
  });

  it("concurrent runs cannot double-send", async () => {
    await enrolWithDue(30);
    const profile = (await TutorProfile.findOne({ "reverification.status": "required" }).lean())!;
    const now = new Date(profile.reverification!.dueAt!.getTime() - 6 * DAY);
    const results = await Promise.all([1, 2, 3].map(() => processReverificationReminders(fakeIo, now)));
    expect(results.reduce((sum, r) => sum + r.remindersSent, 0)).toBe(1); // offsets 14 and 7 reached -> stage 2, claimed by exactly one run
    expect((await TutorProfile.findById(profile._id).lean())?.reverification?.remindersSent).toBe(2);
    expect(await Notification.countDocuments({ title: /Reminder/ })).toBe(1);
  });

  it("marks required tutors overdue after dueAt, once, changing status only", async () => {
    const overdueTutor = await enrolWithDue(30);
    const submittedTutor = await enrolWithDue(30);
    await TutorProfile.updateOne({ _id: submittedTutor.profile._id }, { $set: { "reverification.status": "submitted" } });
    const visibilityBefore = await TutorProfile.findById(overdueTutor.profile._id).select("isVerified marketplaceEligible homeTuitionEligible verificationStatus").lean();

    const dueAt = (await TutorProfile.findById(overdueTutor.profile._id).lean())!.reverification!.dueAt!;
    const later = new Date(dueAt.getTime() + DAY);
    expect((await processReverificationReminders(fakeIo, later)).markedOverdue).toBe(2 - 1);
    expect((await processReverificationReminders(fakeIo, later)).markedOverdue).toBe(0);

    expect((await TutorProfile.findById(overdueTutor.profile._id).lean())?.reverification?.status).toBe("overdue");
    // A tutor who has submitted is waiting on the admin queue, not overdue.
    expect((await TutorProfile.findById(submittedTutor.profile._id).lean())?.reverification?.status).toBe("submitted");
    const visibilityAfter = await TutorProfile.findById(overdueTutor.profile._id).select("isVerified marketplaceEligible homeTuitionEligible verificationStatus").lean();
    expect(visibilityAfter).toEqual(visibilityBefore);
    expect(await AuditLog.countDocuments({ action: "tutor_reverification_overdue" })).toBe(1);
  });

  it("an overdue tutor who then uploads the evidence moves overdue -> submitted", async () => {
    const { user, profile } = await enrolWithDue(30);
    await TutorProfile.updateOne({ _id: profile._id }, { $set: { "reverification.status": "overdue" } });
    await request(app).post("/api/v1/upload/verification").set("Authorization", `Bearer ${tutorToken(user)}`)
      .attach("cnicFront", FILE, "cnic.pdf").attach("degree", FILE, "degree.pdf").attach("policeCertificate", FILE, "police.pdf").expect(200);
    expect((await TutorProfile.findById(profile._id).lean())?.reverification?.status).toBe("submitted");
  });
});

describe("child safety: degree rejection and re-verification visibility", () => {
  const degreeUrl = (profile: { _id: any }) => `/api/v1/tracking/admin/applications/${profile._id}/degree`;
  const stored = (profile: { _id: any }) => TutorProfile.findById(profile._id).lean();

  it("rejecting an exempt tutor's degree clears the exemption and removes them", async () => {
    const { profile } = await makeTutor({ cnicFront: DOCS.cnicFront, videoIntro: DOCS.videoIntro, education: [{ ...DOCS.education[0], verificationStatus: "approved" }] });
    await TutorProfile.updateOne({ _id: profile._id }, { $set: { "reverification.status": "required" } });
    const { auth } = await makeAdmin();
    await auth(request(app).patch(degreeUrl(profile))).send({ status: "rejected", reason: "Certificate is forged", qualificationIndex: 0 }).expect(200);
    const after = await stored(profile);
    expect(after).toMatchObject({ adminApprovalExempt: false, marketplaceEligible: false, degreeVerificationStatus: "rejected" });
    expect(await AuditLog.countDocuments({ action: "degree_rejected", targetId: profile._id.toString() })).toBe(1);
  });

  it("a tutor in re-verification stays visible through an unrelated admin sync", async () => {
    const { profile } = await makeTutor({ adminApprovalExempt: false, cnicFront: DOCS.cnicFront, videoIntro: DOCS.videoIntro, education: DOCS.education });
    await TutorProfile.updateOne({ _id: profile._id }, { $set: { "reverification.status": "required" } });
    await TutorProfile.updateOne({ _id: profile._id }, { $set: { demoVideoStatus: "pending" } });
    const { auth } = await makeAdmin();
    await auth(request(app).patch(`/api/v1/tracking/admin/applications/${profile._id}/cnic`)).send({ status: "approved" }).expect(200);
    expect(await stored(profile)).toMatchObject({ marketplaceEligible: true, isVerified: true });
  });
});