// A2 / A3 platform-audit regression tests.
//
// A2: credential events (password change / reset / logout) must revoke older
//     sessions, WITHOUT revoking the session issued for the current request, and
//     the comparison must be correct within a single wall-clock second (JWT `iat`
//     is whole seconds, `sessionInvalidBefore` is milliseconds).
// A3: there is no implicit super_admin. An admin with no explicit adminRole has
//     no role-derived permissions, and promotion must name a role.

import crypto from "crypto";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";
import { hasPermission } from "../config/rbac";
import { isSessionRevoked } from "../utils/session";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

const SECRET = "test-secret-at-least-16-chars";
beforeAll(() => { process.env.JWT_SECRET = SECRET; });

let seq = 0;
const mkEmail = (p: string) => `${p}-${Date.now()}-${++seq}@test.local`;

async function login(email: string, password: string) {
  const res = await request(app).post("/api/v1/auth/login").send({ email, password }).expect(200);
  return res.body.token as string;
}
const me = (token: string) => request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${token}`);

describe("A2: session revocation on credential events", () => {
  it("change-password revokes older tokens but returns a token that stays valid", async () => {
    const email = mkEmail("chg");
    await User.create({ name: "Chg", email, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
    const oldToken = await login(email, "password123");
    await me(oldToken).expect(200);

    const res = await request(app)
      .patch("/api/v1/auth/change-password")
      .set("Authorization", `Bearer ${oldToken}`)
      .send({ currentPassword: "password123", newPassword: "newpassword456" })
      .expect(200);

    await me(oldToken).expect(401);
    expect(typeof res.body.token).toBe("string");
    await me(res.body.token).expect(200); // same wall-clock second as the change
  });

  it("reset-password revokes tokens issued before the reset, even in the same second", async () => {
    const email = mkEmail("rst");
    const user = await User.create({ name: "Rst", email, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
    const oldToken = await login(email, "password123");

    const otp = "123456";
    await User.updateOne({ _id: user._id }, {
      resetPasswordToken: crypto.createHash("sha256").update(otp).digest("hex"),
      resetPasswordExpire: new Date(Date.now() + 60_000),
    });
    await request(app).post("/api/v1/auth/reset-password").send({ email, otp, newPassword: "brandnew789" }).expect(200);

    await me(oldToken).expect(401);
    const fresh = await login(email, "brandnew789");
    await me(fresh).expect(200);
  });

  it("a token issued right AFTER a logout in the same second is accepted, one issued BEFORE is not", async () => {
    const email = mkEmail("lgo");
    await User.create({ name: "Lgo", email, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
    const before = await login(email, "password123");
    await request(app).post("/api/v1/auth/logout").set("Authorization", `Bearer ${before}`).expect(200);

    const after = await login(email, "password123");
    await me(before).expect(401);
    await me(after).expect(200);
  });
});

describe("A2: isSessionRevoked same-second semantics", () => {
  const sib = new Date("2026-12-20T10:00:00.500Z");
  const sec = Math.floor(sib.getTime() / 1000);

  it("no cut-off means never revoked", () => {
    expect(isSessionRevoked({ iat: sec }, undefined)).toBe(false);
  });
  it("legacy token (whole-second iat only) in the cut-off second fails closed", () => {
    expect(isSessionRevoked({ iat: sec }, sib)).toBe(true);
    expect(isSessionRevoked({ iat: sec }, new Date(sec * 1000))).toBe(true); // exact-second boundary
  });
  it("legacy token from a later second is valid", () => {
    expect(isSessionRevoked({ iat: sec + 1 }, sib)).toBe(false);
  });
  it("millisecond claim separates tokens issued within the same second", () => {
    expect(isSessionRevoked({ iat: sec, iatMs: sib.getTime() - 1 }, sib)).toBe(true);
    expect(isSessionRevoked({ iat: sec, iatMs: sib.getTime() + 1 }, sib)).toBe(false);
  });
});

describe("A3: no implicit super_admin", () => {
  it("User schema has no default adminRole", async () => {
    const u = new User({ name: "A", email: mkEmail("nodef"), password: "password123", role: "admin" });
    expect(u.adminRole).toBeUndefined();
  });

  it("hasPermission denies an admin with no role and no explicit permissions", () => {
    expect(hasPermission(undefined, [], "payment.manage")).toBe(false);
    expect(hasPermission(undefined, undefined, "tutor.verify")).toBe(false);
  });

  it("an admin without adminRole is rejected by permission-gated admin routes", async () => {
    const email = mkEmail("norole");
    await User.create({ name: "NoRole", email, password: "password123", role: "admin" });
    const token = await login(email, "password123");
    await request(app).get("/api/v1/admin/control-tower/pulse").set("Authorization", `Bearer ${token}`).expect(403);
  });

  it("promoting a user to admin without naming an adminRole is rejected", async () => {
    const sa = await User.create({ name: "SA", email: mkEmail("sa"), password: "password123", role: "admin", adminRole: "super_admin" });
    const target = await User.create({ name: "T", email: mkEmail("tgt"), password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
    const token = await login(sa.email, "password123");

    await request(app).post(`/api/v1/admin/users/${target._id}/promote`)
      .set("Authorization", `Bearer ${token}`).send({ role: "admin" }).expect(400);
    const reloaded = await User.findById(target._id);
    expect(reloaded?.role).toBe("student");

    await request(app).post(`/api/v1/admin/users/${target._id}/promote`)
      .set("Authorization", `Bearer ${token}`).send({ role: "admin", adminRole: "support" }).expect(200);
    expect((await User.findById(target._id))?.adminRole).toBe("support");
  });
});

// keep jwt import used for token-shape sanity
it("tokens carry a millisecond issue time claim", async () => {
  const email = mkEmail("claim");
  await User.create({ name: "C", email, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
  const t = await login(email, "password123");
  const decoded = jwt.verify(t, SECRET) as { iatMs?: number };
  expect(typeof decoded.iatMs).toBe("number");
});
