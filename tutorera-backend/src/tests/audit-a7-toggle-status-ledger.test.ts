// Audit A7: PATCH /admin/users/:id/status must go through the account
// enforcement ledger (moderationStatus + AccountEnforcement) and an expired
// timed suspension (suspendedUntil) must be honoured.
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";
import AccountEnforcement from "../models/AccountEnforcement.model";
import SafetyCase from "../models/SafetyCase.model";
import { Types } from "mongoose";

async function makeUser(role: "admin" | "student", extra: Record<string, unknown> = {}) {
  const user = await User.create({
    name: `${role}-${Math.random()}`,
    email: `${role}-${Math.random()}@a7.test`,
    password: "password123",
    role,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
    ...extra,
  });
  return { user, token: jwt.sign({ id: user.id }, process.env.JWT_SECRET as string, { expiresIn: "1h" }) };
}

describe("A7: toggleUserStatus uses the enforcement ledger", () => {
  it("deactivate suspends with moderationStatus + ledger row; activate reinstates", async () => {
    const admin = await makeUser("admin", { adminRole: "super_admin" });
    const target = await makeUser("student");
    const url = `/api/v1/admin/users/${target.user.id}/status`;

    await request(app).patch(url).set("Authorization", `Bearer ${admin.token}`).send({ reason: "Under review by trust team", suspendedUntil: new Date(Date.now() + 86400_000).toISOString() }).expect(200);
    let saved = await User.findById(target.user._id).lean();
    expect(saved).toMatchObject({ isActive: false, moderationStatus: "suspended" });
    expect(saved?.sessionInvalidBefore).toBeTruthy();

    await request(app).patch(url).set("Authorization", `Bearer ${admin.token}`).send({ reason: "Review cleared, access restored" }).expect(200);
    saved = await User.findById(target.user._id).lean();
    expect(saved).toMatchObject({ isActive: true, moderationStatus: "active" });

    const rows = await AccountEnforcement.find({ user: target.user._id }).sort("createdAt").lean();
    expect(rows.map((r) => r.action)).toEqual(["suspended", "reinstated"]);
    expect(rows[0].reason).toBe("Under review by trust team");
  });

  it("refuses to target self", async () => {
    const admin = await makeUser("admin", { adminRole: "super_admin" });
    await request(app).patch(`/api/v1/admin/users/${admin.user.id}/status`).set("Authorization", `Bearer ${admin.token}`).send({ reason: "Trying to suspend myself", suspendedUntil: new Date(Date.now() + 86400_000).toISOString() }).expect(403);
    expect((await User.findById(admin.user._id).lean())?.isActive).toBe(true);
  });

  it("does not let a non-super admin toggle an administrator", async () => {
    const admin = await makeUser("admin", { adminRole: "super_admin" });
    const lowAdmin = await makeUser("admin", { adminRole: "support" });
    await User.updateOne({ _id: lowAdmin.user._id }, { adminPermissions: ["users.manage", "users.suspend", "users.reinstate"] });
    await request(app).patch(`/api/v1/admin/users/${admin.user.id}/status`).set("Authorization", `Bearer ${lowAdmin.token}`).send({ reason: "Not allowed to do this", suspendedUntil: new Date(Date.now() + 86400_000).toISOString() }).expect(403);
  });

  it("will not reactivate a banned account through the toggle", async () => {
    const admin = await makeUser("admin", { adminRole: "super_admin" });
    const target = await makeUser("student", { isActive: false, moderationStatus: "banned" });
    await request(app).patch(`/api/v1/admin/users/${target.user.id}/status`).set("Authorization", `Bearer ${admin.token}`).send({ reason: "Attempt to lift a ban" }).expect(409);
    expect((await User.findById(target.user._id).lean())?.isActive).toBe(false);
  });

  it("requires a written reason (>= 10 chars) for suspend and reinstate", async () => {
    const admin = await makeUser("admin", { adminRole: "super_admin" });
    const target = await makeUser("student");
    const url = `/api/v1/admin/users/${target.user.id}/status`;
    const until = new Date(Date.now() + 86400_000).toISOString();
    await request(app).patch(url).set("Authorization", `Bearer ${admin.token}`).send({ suspendedUntil: until }).expect(422);
    await request(app).patch(url).set("Authorization", `Bearer ${admin.token}`).send({ reason: "too short", suspendedUntil: until }).expect(422);
    expect((await User.findById(target.user._id).lean())?.isActive).toBe(true);

    const suspended = await makeUser("student", { isActive: false, moderationStatus: "suspended", suspendedUntil: new Date(Date.now() + 86400_000) });
    await request(app).patch(`/api/v1/admin/users/${suspended.user.id}/status`).set("Authorization", `Bearer ${admin.token}`).send({}).expect(422);
    expect((await User.findById(suspended.user._id).lean())?.isActive).toBe(false);
  });

  it("an indefinite suspension needs an existing safety case for that user; a timed one does not", async () => {
    const admin = await makeUser("admin", { adminRole: "super_admin" });
    const target = await makeUser("student");
    const url = `/api/v1/admin/users/${target.user.id}/enforcement`;
    const reason = "Repeated conduct complaints";
    await request(app).post(url).set("Authorization", `Bearer ${admin.token}`).send({ action: "suspend", reason }).expect(422);
    await request(app).post(url).set("Authorization", `Bearer ${admin.token}`).send({ action: "suspend", reason, safetyCaseId: new Types.ObjectId().toString() }).expect(422);
    expect((await User.findById(target.user._id).lean())?.isActive).toBe(true);

    const safetyCase = await SafetyCase.create({ caseId: `SC-${Math.random()}`, reportedUser: target.user._id, category: "harassment", description: "x" } as any);
    await request(app).post(url).set("Authorization", `Bearer ${admin.token}`).send({ action: "suspend", reason, safetyCaseId: safetyCase.id }).expect(200);
    expect(await User.findById(target.user._id).lean()).toMatchObject({ isActive: false, moderationStatus: "suspended" });
    const row = await AccountEnforcement.findOne({ user: target.user._id }).lean();
    expect(row?.reason).toBe(reason);
    expect(String(row?.safetyCase)).toBe(safetyCase.id);

    const timed = await makeUser("student");
    await request(app).post(`/api/v1/admin/users/${timed.user.id}/enforcement`).set("Authorization", `Bearer ${admin.token}`)
      .send({ action: "suspend", reason, suspendedUntil: new Date(Date.now() + 3600_000).toISOString() }).expect(200);
  });

  it("honours suspendedUntil: an expired suspension is lifted at login, a live one is not", async () => {
    const expired = await makeUser("student", {
      isActive: false, moderationStatus: "suspended",
      suspendedAt: new Date(Date.now() - 2 * 86400_000), suspendedUntil: new Date(Date.now() - 60_000),
    });
    const live = await makeUser("student", {
      isActive: false, moderationStatus: "suspended",
      suspendedAt: new Date(), suspendedUntil: new Date(Date.now() + 86400_000),
    });

    await request(app).post("/api/v1/auth/login").send({ email: live.user.email, password: "password123" }).expect(403);
    await request(app).post("/api/v1/auth/login").send({ email: expired.user.email, password: "password123" }).expect(200);

    expect(await User.findById(expired.user._id).lean()).toMatchObject({ isActive: true, moderationStatus: "active" });
    const rows = await AccountEnforcement.find({ user: expired.user._id }).lean();
    expect(rows.map((r) => r.action)).toEqual(["reinstated"]);
    expect((await User.findById(live.user._id).lean())?.isActive).toBe(false);
  });
});
