// Audit A7: scheduled job that lifts expired timed suspensions.
import User from "../models/User.model";
import AccountEnforcement from "../models/AccountEnforcement.model";
import { liftExpiredSuspensions } from "../utils/suspensionExpiry";
import { JOB_SCHEDULES } from "../config/scheduledJobs";

async function student(extra: Record<string, unknown>) {
  return User.create({
    name: "S", email: `s-${Math.random()}@a7job.test`, password: "password123", role: "student",
    dateOfBirth: new Date("1995-01-01"), ...extra,
  });
}
const past = () => new Date(Date.now() - 60_000);
const future = () => new Date(Date.now() + 3600_000);

describe("A7: suspension-expiry-lift job", () => {
  it("is registered on an hourly schedule", () => {
    expect(JOB_SCHEDULES.find((j) => j.name === "suspension-expiry-lift")?.cron).toBe("0 * * * *");
  });

  it("lifts expired suspensions only, writes one reinstated row each, and is a no-op on re-run", async () => {
    const mod = await student({ isActive: false, moderationStatus: "suspended", suspendedAt: past(), suspendedUntil: past() });
    const live = await student({ isActive: false, moderationStatus: "suspended", suspendedAt: past(), suspendedUntil: future() });
    const indefinite = await student({ isActive: false, moderationStatus: "suspended", suspendedAt: past() });
    const banned = await student({ isActive: false, moderationStatus: "banned", suspendedUntil: past() });

    const first = await liftExpiredSuspensions();
    expect(first.lifted).toBe(1);
    expect(await User.findById(mod._id).lean()).toMatchObject({ isActive: true, moderationStatus: "active" });
    for (const u of [live, indefinite]) expect(await User.findById(u._id).lean()).toMatchObject({ isActive: false, moderationStatus: "suspended" });
    expect(await User.findById(banned._id).lean()).toMatchObject({ isActive: false, moderationStatus: "banned" });

    const second = await liftExpiredSuspensions();
    expect(second.lifted).toBe(0);
    const rows = await AccountEnforcement.find({ user: mod._id }).lean();
    expect(rows.map((r) => r.action)).toEqual(["reinstated"]);
    expect(await AccountEnforcement.countDocuments({ user: { $in: [live._id, indefinite._id, banned._id] } })).toBe(0);
  });

  it("concurrent runs lift each account exactly once", async () => {
    const u = await student({ isActive: false, moderationStatus: "suspended", suspendedAt: past(), suspendedUntil: past() });
    await Promise.all([liftExpiredSuspensions(), liftExpiredSuspensions()]);
    expect(await AccountEnforcement.countDocuments({ user: u._id, action: "reinstated" })).toBe(1);
  });
});
