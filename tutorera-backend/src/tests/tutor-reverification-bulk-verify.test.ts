import AuditLog from "../models/AuditLog.model";
import TutorProfile from "../models/TutorProfile.model";
import { app, request, makeAdmin, makeTutor, DOCS } from "./helpers/reverificationFixtures";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const pendingWithDocs = (extra: Record<string, any> = {}) => ({
  verificationStatus: "pending",
  isVerified: false,
  marketplaceEligible: false,
  adminApprovalExempt: false,
  cnicVerificationStatus: "pending",
  degreeVerificationStatus: "pending",
  demoVideoStatus: "pending",
  cnicFront: DOCS.cnicFront,
  education: DOCS.education,
  videoIntro: DOCS.videoIntro,
  ...extra,
});

describe("audit T1: bulk verification no longer skips gates", () => {
  it("approves a tutor whose documents exist, records the reason, and never sets adminApprovalExempt", async () => {
    const { auth } = await makeAdmin();
    const { profile } = await makeTutor(pendingWithDocs());

    const res = await auth(request(app).patch("/api/v1/admin/verify/bulk")).send({
      tutorIds: [profile._id.toString()],
      status: "approved",
      reason: "Documents checked against originals",
    }).expect(200);

    expect(res.body.results.approved).toBe(1);
    expect(res.body.skipped).toEqual([]);
    const stored = await TutorProfile.findById(profile._id).lean();
    expect(stored?.cnicVerificationStatus).toBe("approved");
    expect(stored?.degreeVerificationStatus).toBe("approved");
    expect(stored?.adminApprovalExempt).toBe(false);

    const audit = await AuditLog.findOne({ action: "tutor_approved", targetId: profile._id.toString() }).lean();
    expect(audit?.metadata).toMatchObject({ bulk: true, reason: "Documents checked against originals" });
    expect(await AuditLog.countDocuments({ action: "tutor_bulk_verify" })).toBe(1);
  });

  it("skips tutors without evidence, writes nothing for them and lists what is missing", async () => {
    const { auth } = await makeAdmin();
    // No identity document, no degree document at all.
    const noDocs = await makeTutor(pendingWithDocs({ cnicFront: "", education: [] }));
    // Degree + identity present, but an in-person tutor with no police certificate.
    const noPolice = await makeTutor(pendingWithDocs({
      teachingMode: "in-person",
      policeVerificationStatus: "pending",
    }));
    const ok = await makeTutor(pendingWithDocs());

    const res = await auth(request(app).patch("/api/v1/admin/verify/bulk")).send({
      tutorIds: [noDocs.profile._id, noPolice.profile._id, ok.profile._id].map(String),
      status: "approved",
      reason: "Quarterly bulk review of applicants",
    }).expect(200);

    expect(res.body.results).toMatchObject({ approved: 1, skipped: 2, failed: 0 });
    const skipped = Object.fromEntries(res.body.skipped.map((s: any) => [s.tutorId, s.missing]));
    expect(skipped[noDocs.profile._id.toString()]).toEqual(expect.arrayContaining(["missing_identity_document", "missing_degree"]));
    expect(skipped[noPolice.profile._id.toString()]).toEqual(["missing_police_certificate"]);

    for (const skippedTutor of [noDocs, noPolice]) {
      const stored = await TutorProfile.findById(skippedTutor.profile._id).lean();
      expect(stored?.cnicVerificationStatus).toBe("pending");
      expect(stored?.policeVerificationStatus).not.toBe("approved");
      expect(stored?.verificationStatus).toBe("pending");
      expect(stored?.adminApprovalExempt).toBe(false);
    }
    // Only the tutor that was actually changed is audited individually.
    expect(await AuditLog.countDocuments({ action: "tutor_approved" })).toBe(1);
  });

  it("does not flip a component an admin already rejected", async () => {
    const { auth } = await makeAdmin();
    const { profile } = await makeTutor(pendingWithDocs({ cnicVerificationStatus: "rejected", cnicRejectionReason: "Blurry" }));
    const res = await auth(request(app).patch("/api/v1/admin/verify/bulk")).send({
      tutorIds: [profile._id.toString()], status: "approved", reason: "Bulk approve after review",
    }).expect(200);
    expect(res.body.skipped[0].missing).toContain("rejected_cnic");
    expect((await TutorProfile.findById(profile._id).lean())?.cnicVerificationStatus).toBe("rejected");
  });

  it.each([undefined, "", "too short"])("requires a written reason of at least 10 characters (%p)", async (reason) => {
    const { auth } = await makeAdmin();
    const { profile } = await makeTutor(pendingWithDocs());
    await auth(request(app).patch("/api/v1/admin/verify/bulk")).send({
      tutorIds: [profile._id.toString()], status: "approved", reason,
    }).expect(400);
    expect((await TutorProfile.findById(profile._id).lean())?.cnicVerificationStatus).toBe("pending");
  });
});

describe("audit T1: single-tutor verification refuses undocumented approvals", () => {
  const noDocProfile = () => makeTutor(pendingWithDocs({ cnicFront: "" }));

  it("returns 422 without an override reason", async () => {
    const { auth } = await makeAdmin();
    const { profile } = await noDocProfile();
    const res = await auth(request(app).patch(`/api/v1/admin/verify/${profile._id}`)).send({ status: "approved" }).expect(422);
    expect(res.body.missing).toContain("missing_identity_document");
    expect((await TutorProfile.findById(profile._id).lean())?.cnicVerificationStatus).toBe("pending");
  });

  it("rejects an override reason shorter than 10 characters", async () => {
    const { auth } = await makeAdmin();
    const { profile } = await noDocProfile();
    await auth(request(app).patch(`/api/v1/admin/verify/${profile._id}`)).send({ status: "approved", overrideReason: "ok ok" }).expect(422);
  });

  it("approves with a valid override reason and logs it", async () => {
    const { auth } = await makeAdmin();
    const { profile } = await noDocProfile();
    await auth(request(app).patch(`/api/v1/admin/verify/${profile._id}`))
      .send({ status: "approved", overrideReason: "Original sighted in person at the office" }).expect(200);
    expect((await TutorProfile.findById(profile._id).lean())?.cnicVerificationStatus).toBe("approved");
    const audit = await AuditLog.findOne({ action: "tutor_approved", targetId: profile._id.toString() }).lean();
    expect(audit?.metadata).toMatchObject({ overrideReason: "Original sighted in person at the office", componentsWithoutDocument: ["cnic"] });
  });

  it("applies the same rule to a per-component approval", async () => {
    const { auth } = await makeAdmin();
    const { profile } = await noDocProfile();
    const url = `/api/v1/tracking/admin/applications/${profile._id}/cnic`;
    const refused = await auth(request(app).patch(url)).send({ status: "approved" }).expect(422);
    expect(refused.body.requiresOverrideReason).toBe(true);
    await auth(request(app).patch(url)).send({ status: "approved", overrideReason: "Verified in person with original CNIC" }).expect(200);
    expect(await AuditLog.countDocuments({ action: "verification_override_without_document" })).toBe(1);
  });
});
