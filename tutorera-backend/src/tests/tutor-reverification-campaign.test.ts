import fs from "node:fs";
import path from "node:path";
import AuditLog from "../models/AuditLog.model";
import Notification from "../models/Notification.model";
import TutorProfile from "../models/TutorProfile.model";
import { findGrandfatheredProfiles } from "../services/grandfatheredTutors.service";
import { detectReverificationCandidates } from "../services/grandfatheredTutors.service";
import { runReverificationCampaign } from "../services/tutorReverification.service";
import sendEmail from "../utils/sendEmail";
import { app, request, makeAdmin, makeTutor, DOCS, tutorToken } from "./helpers/reverificationFixtures";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const fakeIo = { to: () => ({ emit: () => undefined }) } as any;
const actor = { id: undefined, name: "Test Admin" };

/** Snapshot of every field that controls marketplace visibility or booking. */
async function visibility() {
  const rows = await TutorProfile.find().select("isVerified marketplaceEligible homeTuitionEligible verificationStatus tutorStatus adminApprovalExempt suspendedAt").lean();
  return JSON.stringify(rows.map((r) => ({ ...r })).sort((a, b) => String(a._id).localeCompare(String(b._id))));
}

/** The cohort used across tests; ids are returned by role. */
async function seedCohort() {
  // Legacy grandfathered: approved + marketplaceEligible, core documents never approved.
  const grandfathered = await makeTutor({
    adminApprovalExempt: false, cnicVerificationStatus: "pending", degreeVerificationStatus: "pending", demoVideoStatus: "not_submitted",
    cnicFront: DOCS.cnicFront, education: DOCS.education,
  });
  // Bulk-verify population, in person, no police certificate, no documents: highest risk.
  const homeNoPolice = await makeTutor({ teachingMode: "in-person", policeVerificationStatus: "approved" });
  // In person, police certificate present, degree missing: home tuition with another gap.
  const homeOtherGap = await makeTutor({
    teachingMode: "both", policeVerificationStatus: "approved", policeCertificate: DOCS.policeCertificate, cnicFront: DOCS.cnicFront,
  });
  // Online, "approved" police status with no certificate on file.
  const onlineNoPolice = await makeTutor({ policeVerificationStatus: "approved", cnicFront: DOCS.cnicFront, education: DOCS.education });
  // Online with nothing on file.
  const onlineNoDocs = await makeTutor({});
  // Fully evidenced tutor, and a tutor that is not approved: never in the cohort.
  const clean = await makeTutor({ adminApprovalExempt: false, cnicFront: DOCS.cnicFront, education: DOCS.education, videoIntro: DOCS.videoIntro });
  const pending = await makeTutor({
    verificationStatus: "pending", marketplaceEligible: false, isVerified: false, adminApprovalExempt: false,
    cnicVerificationStatus: "pending", degreeVerificationStatus: "pending", demoVideoStatus: "pending",
  });
  return { grandfathered, homeNoPolice, homeOtherGap, onlineNoPolice, onlineNoDocs, clean, pending };
}

const id = (t: { profile: { _id: any } }) => t.profile._id.toString();

describe("audit T1: detection shares the audit script's logic", () => {
  it("flags exactly the audit script's grandfathered set, plus evidence-gap tutors, and nobody else", async () => {
    const c = await seedCohort();
    const script = await findGrandfatheredProfiles();
    const scriptIds = script.grandfathered.map((p: any) => String(p._id));
    expect(scriptIds).toEqual([id(c.grandfathered)]);

    const candidates = await detectReverificationCandidates();
    const campaignGrandfathered = candidates.filter((x) => x.grandfathered).map((x) => String(x.profile._id));
    expect(campaignGrandfathered.sort()).toEqual(scriptIds.sort());

    const all = candidates.map((x) => String(x.profile._id)).sort();
    expect(all).toEqual([c.grandfathered, c.homeNoPolice, c.homeOtherGap, c.onlineNoPolice, c.onlineNoDocs].map(id).sort());
    expect(all).not.toContain(id(c.clean));
    expect(all).not.toContain(id(c.pending));
  });

  it("the audit script delegates to the shared detection instead of re-implementing it", () => {
    const source = fs.readFileSync(path.join(__dirname, "../scripts/auditGrandfatheredTutors.ts"), "utf8");
    expect(source).toContain("findGrandfatheredProfiles");
    expect(source).not.toContain("evaluateMarketplaceAccess");
  });
});

describe("audit T1: campaign", () => {
  it("defaults to a dry run that writes nothing and reports counts and reasons", async () => {
    await seedCohort();
    const before = await visibility();
    const { auth } = await makeAdmin();
    const auditsBefore = await AuditLog.countDocuments();

    const res = await auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({}).expect(200);
    expect(res.body.result).toMatchObject({ dryRun: true, detected: 5, eligible: 5, selected: 5, alreadyInCampaign: 0 });
    expect(res.body.result.reasons).toMatchObject({ missing_police_certificate: 2, missing_degree: 3 });
    expect(res.body.result.risk).toMatchObject({ home_tuition_no_police_certificate: 1, home_tuition_other_gap: 1 });

    expect(await TutorProfile.countDocuments({ "reverification.status": { $nin: [null, "none"] } })).toBe(0);
    expect(await AuditLog.countDocuments()).toBe(auditsBefore);
    expect(await Notification.countDocuments()).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await visibility()).toBe(before);
  });

  it("a real run marks tutors risk-first, never changes visibility, and is idempotent", async () => {
    const c = await seedCohort();
    const before = await visibility();

    const first = await runReverificationCampaign({ dryRun: false, limit: 2 }, actor, fakeIo);
    expect(first).toMatchObject({ dryRun: false, selected: 2, marked: 2 });
    // limit 2 picks the two riskiest: home tuition without police, then home tuition with another gap.
    const marked = await TutorProfile.find({ "reverification.status": "required" }).select("_id").lean();
    expect(marked.map((p) => String(p._id)).sort()).toEqual([id(c.homeNoPolice), id(c.homeOtherGap)].sort());
    const risky = await TutorProfile.findById(c.homeNoPolice.profile._id).lean();
    expect(risky?.reverification?.reasons).toEqual(expect.arrayContaining(["missing_police_certificate", "missing_identity_document", "missing_degree"]));
    expect(risky?.reverification?.dueAt!.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(risky?.reverification?.remindersSent).toBe(0);

    const second = await runReverificationCampaign({ dryRun: false, limit: 50 }, actor, fakeIo);
    expect(second).toMatchObject({ alreadyInCampaign: 2, eligible: 3, marked: 3 });
    const third = await runReverificationCampaign({ dryRun: false, limit: 50 }, actor, fakeIo);
    expect(third).toMatchObject({ alreadyInCampaign: 5, eligible: 0, marked: 0 });

    // Each tutor was notified exactly once, in-app and by email, and audited.
    expect(await Notification.countDocuments({ type: "verification" })).toBe(5);
    expect(sendEmail).toHaveBeenCalledTimes(5);
    expect(await AuditLog.countDocuments({ action: "tutor_reverification_required" })).toBe(5);
    expect(await AuditLog.countDocuments({ action: "tutor_reverification_campaign" })).toBe(3);

    expect(await visibility()).toBe(before);
  });

  it("orders the dry-run sample risk-first and honours onlyHomeTuition, tutorIds and dueInDays", async () => {
    const c = await seedCohort();
    const ordered = await runReverificationCampaign({ dryRun: true }, actor);
    expect(ordered.sampleTutorIds.slice(0, 4)).toEqual([id(c.homeNoPolice), id(c.homeOtherGap), id(c.onlineNoPolice), expect.any(String)]);

    const home = await runReverificationCampaign({ dryRun: true, onlyHomeTuition: true }, actor);
    expect(home.selected).toBe(2);

    const one = await runReverificationCampaign({ dryRun: false, tutorIds: [id(c.onlineNoDocs)], dueInDays: 10 }, actor, fakeIo);
    expect(one.marked).toBe(1);
    const stored = await TutorProfile.findById(c.onlineNoDocs.profile._id).lean();
    expect(Math.round((stored!.reverification!.dueAt!.getTime() - stored!.reverification!.requiredAt!.getTime()) / 86_400_000)).toBe(10);
    // dueInDays=10 is already inside the 14- and 7-day... only the 14-day offset has passed.
    expect(stored!.reverification!.remindersSent).toBe(1);
  });

  it("validates the request body", async () => {
    const { auth } = await makeAdmin();
    for (const body of [{ dryRun: "no" }, { limit: 0 }, { limit: 99999 }, { dueInDays: 0 }, { tutorIds: ["nope"] }, { onlyHomeTuition: "yes" }]) {
      await auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send(body).expect(400);
    }
  });
});

describe("audit T1: admin reads and permissions", () => {
  it("summary and queue report counts and a risk-sorted, paginated list", async () => {
    const c = await seedCohort();
    await runReverificationCampaign({ dryRun: false }, actor, fakeIo);
    await TutorProfile.updateOne({ _id: c.onlineNoDocs.profile._id }, { $set: { "reverification.status": "overdue" } });
    const { auth } = await makeAdmin();

    const summary = await auth(request(app).get("/api/v1/admin/tutor-reverification/summary")).expect(200);
    expect(summary.body.summary.byStatus).toMatchObject({ required: 4, overdue: 1, submitted: 0, verified: 0 });
    expect(summary.body.summary.overdue).toBe(1);
    expect(summary.body.summary.byReason.missing_police_certificate).toBe(2);

    const queue = await auth(request(app).get("/api/v1/admin/tutor-reverification/queue?limit=2&page=1")).expect(200);
    expect(queue.body.total).toBe(5);
    expect(queue.body.pages).toBe(3);
    expect(queue.body.items.map((i: any) => String(i._id))).toEqual([id(c.homeNoPolice), id(c.homeOtherGap)]);
    expect(queue.body.items[0]).toMatchObject({ riskLabel: "home_tuition_no_police_certificate", tutorName: c.homeNoPolice.user.name });
    const page2 = await auth(request(app).get("/api/v1/admin/tutor-reverification/queue?limit=2&page=2")).expect(200);
    expect(page2.body.items).toHaveLength(2);
  });

  it("requires tutor.verify to run the campaign, tutor.read to read, and rejects non-admins", async () => {
    const analyst = await makeAdmin("analyst"); // tutor.read, no tutor.verify
    const finance = await makeAdmin("finance"); // no tutor access
    const tutor = await makeTutor({});

    await request(app).get("/api/v1/admin/tutor-reverification/summary").expect(401);
    await analyst.auth(request(app).get("/api/v1/admin/tutor-reverification/summary")).expect(200);
    await analyst.auth(request(app).get("/api/v1/admin/tutor-reverification/queue")).expect(200);
    await analyst.auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({}).expect(403);
    await finance.auth(request(app).get("/api/v1/admin/tutor-reverification/summary")).expect(403);
    await finance.auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({}).expect(403);
    await request(app).post("/api/v1/admin/tutor-reverification/campaign")
      .set("Authorization", `Bearer ${tutorToken(tutor.user)}`).send({}).expect(403);
  });
});

describe("audit T1: country-scoped administrators", () => {
  async function seedTwoCountries() {
    const pk = await makeTutor({ countryCode: "PK", teachingMode: "in-person", policeVerificationStatus: "approved" });
    const ae = await makeTutor({ countryCode: "AE", teachingMode: "in-person", policeVerificationStatus: "approved" });
    await runReverificationCampaign({ dryRun: false, countryCode: "AE", tutorIds: [id(ae)] }, actor, fakeIo);
    await runReverificationCampaign({ dryRun: false, countryCode: "PK", tutorIds: [id(pk)] }, actor, fakeIo);
    return { pk, ae };
  }

  it("scopes summary and queue to the admin's own country and denies other countries without data", async () => {
    const { pk, ae } = await seedTwoCountries();
    const country = await makeAdmin("country_admin", ["PK"]);

    const summary = await country.auth(request(app).get("/api/v1/admin/tutor-reverification/summary")).expect(200);
    expect(summary.body.summary.byStatus.required).toBe(1);
    const queue = await country.auth(request(app).get("/api/v1/admin/tutor-reverification/queue")).expect(200);
    expect(queue.body.items.map((i: any) => String(i._id))).toEqual([id(pk)]);
    expect(JSON.stringify(queue.body)).not.toContain(id(ae));

    const denied = await country.auth(request(app).get("/api/v1/admin/tutor-reverification/queue?countryCode=AE")).expect(403);
    expect(denied.body.code).toBe("COUNTRY_SCOPE_DENIED");
    expect(JSON.stringify(denied.body)).not.toContain(id(ae));
  });

  it("a country admin's campaign is forced to their country, even when naming another country's tutor", async () => {
    const pk = await makeTutor({ countryCode: "PK" });
    const ae = await makeTutor({ countryCode: "AE" });
    const country = await makeAdmin("country_admin", ["PK"]);

    const dry = await country.auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({ tutorIds: [id(pk), id(ae)] }).expect(200);
    expect(dry.body.result).toMatchObject({ dryRun: true, countryCode: "PK", detected: 1 });
    await country.auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({ countryCode: "AE" }).expect(403);

    await country.auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({ dryRun: false, tutorIds: [id(pk), id(ae)] }).expect(200);
    expect((await TutorProfile.findById(pk.profile._id).lean())?.reverification?.status).toBe("required");
    expect((await TutorProfile.findById(ae.profile._id).lean())?.reverification?.status).toBe("none");
  });

  it("a multi-country admin must pick a country; a platform admin may optionally filter by one", async () => {
    const pk = await makeTutor({ countryCode: "PK" });
    await makeTutor({ countryCode: "AE" });
    const multi = await makeAdmin("country_admin", ["PK", "AE"]);
    await multi.auth(request(app).get("/api/v1/admin/tutor-reverification/summary")).expect(400);
    await multi.auth(request(app).get("/api/v1/admin/tutor-reverification/summary?countryCode=PK")).expect(200);

    const { auth } = await makeAdmin();
    const all = await auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({}).expect(200);
    expect(all.body.result.detected).toBe(2);
    const only = await auth(request(app).post("/api/v1/admin/tutor-reverification/campaign")).send({ countryCode: "pk" }).expect(200);
    expect(only.body.result).toMatchObject({ countryCode: "PK", detected: 1 });
    expect(only.body.result.sampleTutorIds).toEqual([id(pk)]);
  });
});
