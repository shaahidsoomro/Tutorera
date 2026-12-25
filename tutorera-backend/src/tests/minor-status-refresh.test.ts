// T11: the daily job flips isMinor when a student turns 18 (and re-flags inconsistent adults).
import User from "../models/User.model";
import AuditLog from "../models/AuditLog.model";
import { refreshMinorStatus, adultCutoff } from "../services/minorStatus.service";
import { JOB_SCHEDULES } from "../config/scheduledJobs";

let n = 0;
const mk = (role: string, dob: Date | undefined, isMinor: boolean) => {
  n += 1;
  return User.create({
    name: `u${n}`, email: `minor-job-${n}@test.com`, password: "password123", role, isMinor,
    ...(dob ? { dateOfBirth: dob } : {}),
    ...(role === "tutor" ? { phone: `+92333000${String(n).padStart(4, "0")}` } : {}),
  });
};

describe("T11: minor-status-refresh", () => {
  const now = new Date("2031-03-15T03:00:00Z");

  it("is registered on an existing cron", () => {
    const job = JOB_SCHEDULES.find((j) => j.name === "minor-status-refresh");
    expect(job?.cron).toBe("0 3 * * *");
  });

  it("uses an inclusive UTC 18th-birthday cutoff", () => {
    expect(adultCutoff(now).toISOString()).toBe("2013-03-15T00:00:00.000Z");
  });

  it("ages out students on their 18th birthday, not a day earlier, and audits each change", async () => {
    const turns18Today = await mk("student", new Date("2013-03-15T00:00:00Z"), true);
    const turns18Tomorrow = await mk("student", new Date("2013-03-16T00:00:00Z"), true);
    const adult = await mk("student", new Date("1990-01-01T00:00:00Z"), false);
    const noDob = await mk("student", undefined, true);
    const tutor = await mk("tutor", new Date("2000-01-01T00:00:00Z"), true);

    const first = await refreshMinorStatus(now);
    expect(first.agedOut).toBeGreaterThanOrEqual(1);
    expect((await User.findById(turns18Today._id))!.isMinor).toBe(false);
    expect((await User.findById(turns18Tomorrow._id))!.isMinor).toBe(true);
    expect((await User.findById(adult._id))!.isMinor).toBe(false);
    expect((await User.findById(noDob._id))!.isMinor).toBe(true); // no DOB: never guessed
    expect((await User.findById(tutor._id))!.isMinor).toBe(true); // non-students untouched
    expect(await AuditLog.countDocuments({ action: "student_minor_status_aged_out", targetId: turns18Today._id.toString() })).toBe(1);

    // idempotent: second run changes nothing and writes no further audit rows
    const second = await refreshMinorStatus(now);
    expect(second.updated).toBe(0);
    expect(await AuditLog.countDocuments({ action: "student_minor_status_aged_out", targetId: turns18Today._id.toString() })).toBe(1);

    // the next day the remaining student ages out
    await refreshMinorStatus(new Date("2031-03-16T03:00:00Z"));
    expect((await User.findById(turns18Tomorrow._id))!.isMinor).toBe(false);
  });

  it("re-flags a student whose DOB says under 18 but is marked adult", async () => {
    const wrong = await mk("student", new Date("2020-01-01T00:00:00Z"), false);
    const res = await refreshMinorStatus(now);
    expect(res.relocked).toBeGreaterThanOrEqual(1);
    expect((await User.findById(wrong._id))!.isMinor).toBe(true);
    expect(await AuditLog.countDocuments({ action: "student_minor_status_relocked", targetId: wrong._id.toString() })).toBe(1);
  });
});
