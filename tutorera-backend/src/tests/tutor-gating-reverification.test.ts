import { MatchingService } from "../services/matching.service";
import { syncTutorActivation } from "../services/tutorActivation.service";
import TutorProfile from "../models/TutorProfile.model";
import Request from "../models/Request.model";
import { makeTutor, DOCS } from "./helpers/reverificationFixtures";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const ORIGINAL = process.env.REVERIFICATION_ENFORCE;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.REVERIFICATION_ENFORCE; else process.env.REVERIFICATION_ENFORCE = ORIGINAL;
  jest.restoreAllMocks();
});

const base = {
  teachingMode: "online", adminApprovalExempt: false, cnicFront: DOCS.cnicFront, education: DOCS.education,
  videoIntro: DOCS.videoIntro, approvedSubjects: ["Mathematics"], levels: ["Matric"],
};
const ids = (rows: Array<{ _id: any }>) => rows.map((r) => String(r._id)).sort();
const onlineRequest = { teachingMode: "online", countryCode: "PK" } as any;

describe("getEligibleTutors: reVerificationRequired gate", () => {
  it("matches Mongoose-created tutors (stored default false) with the flag OFF and adds no re-verification clause", async () => {
    delete process.env.REVERIFICATION_ENFORCE;
    const ok = await makeTutor({ ...base });
    const held = await makeTutor({ ...base, reVerificationRequired: true });
    const spy = jest.spyOn(TutorProfile, "find");
    const found = ids(await MatchingService.getEligibleTutors(onlineRequest));
    expect(JSON.stringify(spy.mock.calls.map((c) => c[0]))).not.toContain("reVerificationRequired");
    expect(found).toEqual(ids([ok.profile, held.profile])); // flag off: held tutors are not gated here
  });

  it("flag ON excludes only tutors on re-verification hold", async () => {
    process.env.REVERIFICATION_ENFORCE = "true";
    const ok = await makeTutor({ ...base });
    await makeTutor({ ...base, reVerificationRequired: true });
    expect(ids(await MatchingService.getEligibleTutors(onlineRequest))).toEqual(ids([ok.profile]));
  });
});

describe("getRecommendedRequestsForTutor: same gate behind REVERIFICATION_ENFORCE", () => {
  function stubRequestFind() {
    const chain: any = { populate: () => chain, sort: () => chain, limit: () => chain, lean: async () => [] };
    return jest.spyOn(Request, "find").mockReturnValue(chain);
  }
  const feed = async (profile: any) => MatchingService.getRecommendedRequestsForTutor(await TutorProfile.findById(profile._id) as any, { limit: 5 });

  it("flag OFF: held and overdue tutors still get the unchanged query", async () => {
    delete process.env.REVERIFICATION_ENFORCE;
    const held = await makeTutor({ ...base, teachingMode: "both", reVerificationRequired: true });
    const overdue = await makeTutor({ ...base, teachingMode: "both", reverification: { status: "overdue", reasons: [], remindersSent: 0 } });
    const spy = stubRequestFind();
    await feed(held.profile); await feed(overdue.profile);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const call of spy.mock.calls) expect(JSON.stringify(call[0])).not.toContain("teachingMode");
  });

  it("flag ON: re-verification hold returns nothing and never queries", async () => {
    process.env.REVERIFICATION_ENFORCE = "true";
    const held = await makeTutor({ ...base, teachingMode: "both", reVerificationRequired: true });
    const spy = stubRequestFind();
    expect(await feed(held.profile)).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("flag ON: overdue tutor loses home demand only; in-person-only overdue gets nothing; online untouched", async () => {
    process.env.REVERIFICATION_ENFORCE = "true";
    const rv = { status: "overdue", reasons: [], remindersSent: 0 };
    const both = await makeTutor({ ...base, teachingMode: "both", reverification: rv });
    const home = await makeTutor({ ...base, teachingMode: "in-person", policeVerificationStatus: "approved", reverification: rv });
    const online = await makeTutor({ ...base, teachingMode: "online", reverification: rv });
    const spy = stubRequestFind();
    await feed(both.profile);
    expect((spy.mock.calls[0][0] as any).teachingMode).toEqual({ $in: ["online", "both"] });
    expect(await feed(home.profile)).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    await feed(online.profile);
    expect((spy.mock.calls[1][0] as any).teachingMode).toEqual({ $in: ["online", "both"] });
  });

  it("flag ON: a tutor not in re-verification is unaffected", async () => {
    process.env.REVERIFICATION_ENFORCE = "true";
    const plain = await makeTutor({ ...base, teachingMode: "both" });
    const spy = stubRequestFind();
    await feed(plain.profile);
    expect(JSON.stringify(spy.mock.calls[0][0])).not.toContain("teachingMode");
  });
});

describe("syncTutorActivation: mid re-verification tutors are not paused", () => {
  const stored = (p: { _id: any }) => TutorProfile.findById(p._id).lean();
  // A live tutor whose evaluation is no longer eligible (demo video back to
  // pending), written with updateOne so the save hook cannot grandfather it.
  async function liveButIneligible(overrides: Record<string, any> = {}) {
    const made = await makeTutor({ ...base, tutorStatus: "active", ...overrides });
    await TutorProfile.updateOne({ _id: made.profile._id }, { $set: { demoVideoStatus: "pending", marketplaceEligible: true, isVerified: true, tutorStatus: "active" } });
    return made;
  }
  const rv = { status: "required", reasons: [], remindersSent: 0 };

  it("does not change status or visibility of a live tutor who is in re-verification", async () => {
    const { user, profile } = await liveButIneligible({ reverification: rv });
    const result = await syncTutorActivation(user._id);
    const after = await stored(profile);
    expect(after!.marketplaceEligible).toBe(true);
    expect(after!.isVerified).toBe(true);
    expect(after!.tutorStatus).toBe("active");
    expect(result.activated).toBe(true);
  });

  it("still pauses on an admin rejection or an admin re-verification hold", async () => {
    const rejected = await liveButIneligible({ reverification: rv, cnicVerificationStatus: "rejected" });
    await syncTutorActivation(rejected.user._id);
    expect((await stored(rejected.profile))!.marketplaceEligible).toBe(false);

    const held = await liveButIneligible({ reverification: rv, reVerificationRequired: true });
    await syncTutorActivation(held.user._id);
    expect((await stored(held.profile))!.marketplaceEligible).toBe(false);
  });

  it("a tutor not in re-verification keeps the normal pause behaviour", async () => {
    const { user, profile } = await liveButIneligible();
    await syncTutorActivation(user._id);
    expect((await stored(profile))!.marketplaceEligible).toBe(false);
  });

  it("an eligible tutor in re-verification is still activated normally", async () => {
    const { user, profile } = await makeTutor({ ...base, reverification: rv });
    const result = await syncTutorActivation(user._id);
    expect(result.activated).toBe(true);
    expect((await stored(profile))!.marketplaceEligible).toBe(true);
  });
});
