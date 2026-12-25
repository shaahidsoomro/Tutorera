// F-h: logout must always drop the httpOnly auth cookie (same attributes as set) and revoke the
// session server-side, even with an empty body, an expired/revoked session, or a restricted account.
import request from "supertest";
import jwt from "jsonwebtoken";
import { Request, Response } from "express";
import app from "../app";
import User from "../models/User.model";
import { logout } from "../controllers/auth.controller";

const SECRET = "test-secret-at-least-16-chars";
beforeAll(() => { process.env.JWT_SECRET = SECRET; });

let seq = 0;
const mkUser = (extra: Record<string, unknown> = {}) => {
  seq += 1;
  return User.create({ name: "Lgo", email: `lgo-clear-${Date.now()}-${seq}@test.local`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01"), ...extra });
};
const tokenFor = (id: string, opts: jwt.SignOptions = { expiresIn: "7d" }) =>
  jwt.sign({ id, role: "student", iatMs: Date.now() }, SECRET, { algorithm: "HS256", ...opts });
const clearedCookie = (res: request.Response): string => {
  const raw = ([] as string[]).concat((res.headers["set-cookie"] as unknown as string[] | string) ?? []);
  const c = raw.find((h) => h.startsWith("token="));
  expect(c).toBeDefined();
  return c as string;
};
const expectCleared = (cookie: string) => {
  expect(cookie).toMatch(/^token=;/);
  expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970/i);
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/SameSite=Strict/i);
  expect(cookie).toMatch(/Path=\//i);
};

describe("F-h: logout always clears the cookie and revokes the session", () => {
  it("empty body + bearer token: 200, cookie cleared with set attributes, sessionInvalidBefore stamped", async () => {
    const u = await mkUser();
    const before = Date.now();
    const res = await request(app).post("/api/v1/auth/logout").set("Authorization", `Bearer ${tokenFor(u.id)}`).expect(200);
    expectCleared(clearedCookie(res));
    const fresh = await User.findById(u._id);
    expect(fresh!.sessionInvalidBefore!.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("works from the cookie alone (no Authorization header)", async () => {
    const u = await mkUser();
    const res = await request(app).post("/api/v1/auth/logout").set("Cookie", `token=${tokenFor(u.id)}`).expect(200);
    expectCleared(clearedCookie(res));
    expect((await User.findById(u._id))!.sessionInvalidBefore).toBeTruthy();
  });

  it("no token at all: still 200 and the cookie is cleared", async () => {
    const res = await request(app).post("/api/v1/auth/logout").expect(200);
    expectCleared(clearedCookie(res));
  });

  it("expired token: cookie cleared, no revocation, no 401", async () => {
    const u = await mkUser();
    const expired = jwt.sign({ id: u.id, role: "student", iatMs: Date.now() - 9e6 }, SECRET, { algorithm: "HS256", expiresIn: -60 });
    const res = await request(app).post("/api/v1/auth/logout").set("Cookie", `token=${expired}`).expect(200);
    expectCleared(clearedCookie(res));
    expect((await User.findById(u._id))!.sessionInvalidBefore).toBeUndefined();
  });

  it("forged/garbage token: cookie cleared and nobody is revoked", async () => {
    const u = await mkUser();
    const forged = jwt.sign({ id: u.id, role: "student" }, "some-other-secret-value-xx", { algorithm: "HS256" });
    const res = await request(app).post("/api/v1/auth/logout").set("Cookie", `token=${forged}`).expect(200);
    expectCleared(clearedCookie(res));
    await request(app).post("/api/v1/auth/logout").set("Authorization", "Bearer not-a-jwt").expect(200);
    expect((await User.findById(u._id))!.sessionInvalidBefore).toBeUndefined();
  });

  it("deactivated account can still log out (protect would have answered 403)", async () => {
    const u = await mkUser({ isActive: false });
    const res = await request(app).post("/api/v1/auth/logout").set("Cookie", `token=${tokenFor(u.id)}`).expect(200);
    expectCleared(clearedCookie(res));
  });

  it("already-revoked session can log out again", async () => {
    const u = await mkUser({ sessionInvalidBefore: new Date(Date.now() + 1000) });
    await request(app).post("/api/v1/auth/logout").set("Cookie", `token=${tokenFor(u.id)}`).expect(200);
  });

  it("the revoked bearer token no longer authenticates afterwards", async () => {
    const u = await mkUser();
    const t = tokenFor(u.id);
    await request(app).post("/api/v1/auth/logout").set("Authorization", `Bearer ${t}`).expect(200);
    await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${t}`).expect(401);
  });

  it("a DB failure while revoking still clears the cookie but answers 500 so the client retries", async () => {
    const u = await mkUser();
    const spy = jest.spyOn(User, "findByIdAndUpdate").mockRejectedValueOnce(new Error("db down") as never);
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await request(app).post("/api/v1/auth/logout").set("Cookie", `token=${tokenFor(u.id)}`).expect(500);
    expectCleared(clearedCookie(res));
    spy.mockRestore(); errSpy.mockRestore();
    await request(app).post("/api/v1/auth/logout").set("Cookie", `token=${tokenFor(u.id)}`).expect(200);
    expect((await User.findById(u._id))!.sessionInvalidBefore).toBeTruthy();
  });

  it("in production the clearing cookie carries Secure, matching how it was set", async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res = { clearCookie: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response;
      await logout({ headers: {}, cookies: {} } as unknown as Request, res);
      expect(res.clearCookie).toHaveBeenCalledWith("token", { httpOnly: true, secure: true, sameSite: "strict" });
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
