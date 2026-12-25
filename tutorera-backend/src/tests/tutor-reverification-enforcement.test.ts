import { MatchingService } from "../services/matching.service";
import TutorProfile from "../models/TutorProfile.model";
import { app, request, makeTutor, DOCS } from "./helpers/reverificationFixtures";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const ORIGINAL = process.env.REVERIFICATION_ENFORCE;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.REVERIFICATION_ENFORCE; else process.env.REVERIFICATION_ENFORCE = ORIGINAL;
  jest.restoreAllMocks();
});

const eligible = {
  teachingMode: "both",
  countryCode: "PK",
  city: "Lahore",
  adminApprovalExempt: false,
  policeVerificationStatus: "approved",
  policeCertificate: DOCS.policeCertificate,
  cnicFront: DOCS.cnicFront,
  education: DOCS.education,
  videoIntro: DOCS.videoIntro,
  approvedSubjects: ["Mathematics"],
  levels: ["Matric"],
};
const reverification = (status: string) => ({ reverification: { status, reasons: [], remindersSent: 0 } });

async function seed() {
  const none = await makeTutor({ ...eligible });
  const overdue = await makeTutor({ ...eligible, ...reverification("overdue") });
  const required = await makeTutor({ ...eligible, ...reverification("required") });
  const onlineOnlyOverdue = await makeTutor({ ...eligible, teachingMode: "online", policeVerificationStatus: "not_required", ...reverification("overdue") });
  // MatchingService.getEligibleTutors filters on `reVerificationRequired: { $exists: false }`, which a
  // Mongoose-created document (schema default false) never satisfies; drop the field to mirror legacy rows.
  await TutorProfile.collection.updateMany({}, { $unset: { reVerificationRequired: 1 } });
  return { none, overdue, required, onlineOnlyOverdue };
}
const ids = (rows: Array<{ _id: any }>) => rows.map((r) => String(r._id)).sort();
const pid = (t: { profile: { _id: any } }) => String(t.profile._id);
const homeRequest = (teachingMode: string) => ({ teachingMode, city: "Lahore", countryCode: "PK" }) as any;

async function matched(teachingMode: string) {
  return ids(await MatchingService.getEligibleTutors(homeRequest(teachingMode)));
}
async function discovered(teachingMode: string) {
  const res = await request(app).get(`/api/v1/tutors?teachingMode=${teachingMode}&limit=50`).expect(200);
  return (res.body.tutors || res.body.data || []).map((t: any) => String(t._id)).sort();
}

describe("audit T1: REVERIFICATION_ENFORCE (default off)", () => {
  it("flag unset or not exactly 'true': query and results are identical to a world with no re-verification state", async () => {
    const t = await seed();
    for (const value of [undefined, "", "false", "1", "yes", "TRUE-ish"]) {
      if (value === undefined) delete process.env.REVERIFICATION_ENFORCE; else process.env.REVERIFICATION_ENFORCE = value;
      const spy = jest.spyOn(TutorProfile, "find");
      const home = await matched("in-person");
      const queries = spy.mock.calls.map((c) => JSON.stringify(c[0]));
      spy.mockRestore();
      // The matching query never mentions re-verification, so it cannot differ from the pre-change query.
      expect(queries.join("")).not.toContain("reverification");
      expect(home).toEqual(ids([t.none.profile, t.overdue.profile, t.required.profile]));
      expect(await matched("online")).toEqual(ids([t.none.profile, t.overdue.profile, t.required.profile, t.onlineOnlyOverdue.profile]));
      expect(await discovered("in-person")).toEqual(ids([t.none.profile, t.overdue.profile, t.required.profile]));
    }
    // Same answer as when nobody has any re-verification state at all.
    await TutorProfile.updateMany({}, { $unset: { reverification: 1 } });
    expect(await matched("in-person")).toEqual(ids([t.none.profile, t.overdue.profile, t.required.profile]));
  });

  it("flag 'true': overdue tutors leave HOME matching and discovery only; online is untouched", async () => {
    const t = await seed();
    process.env.REVERIFICATION_ENFORCE = "true";

    expect(await matched("in-person")).toEqual(ids([t.none.profile, t.required.profile]));
    expect(await discovered("in-person")).toEqual(ids([t.none.profile, t.required.profile]));
    // A request that accepts both modes applies the filter only to the in-person branch.
    const both = await matched("both");
    expect(both).toContain(pid(t.onlineOnlyOverdue));
    expect(both).toContain(pid(t.overdue)); // still reachable through its online branch

    // Online: nothing changes.
    expect(await matched("online")).toEqual(ids([t.none.profile, t.overdue.profile, t.required.profile, t.onlineOnlyOverdue.profile]));
    expect(await discovered("online")).toEqual(
      expect.arrayContaining([pid(t.overdue), pid(t.onlineOnlyOverdue)])
    );
    // 'required' (not yet overdue) is never excluded.
    expect(await matched("in-person")).toContain(pid(t.required));
  });
});
