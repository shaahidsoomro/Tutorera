// Audit A9: the emailed one-time code needs a per-account, DB-backed attempt
// counter (the per-IP limiter is in-memory only).
import request from "supertest";
import crypto from "crypto";
import app from "../app";
import User from "../models/User.model";

const hash = (otp: string) => crypto.createHash("sha256").update(otp).digest("hex");

async function userWithOtp(otp = "123456") {
  return User.create({
    name: "Otp User", email: `otp-${Math.random()}@a9.test`, password: "password123", role: "student",
    dateOfBirth: new Date("1995-01-01"),
    resetPasswordToken: hash(otp), resetPasswordExpire: new Date(Date.now() + 10 * 60_000),
  });
}
const reset = (email: string, otp: string) =>
  request(app).post("/api/v1/auth/reset-password").send({ email, otp, newPassword: "newPassword123" });

describe("A9: reset OTP attempt counter", () => {
  it("locks the account after 5 wrong codes, even for a later correct code, and burns the code", async () => {
    const user = await userWithOtp();
    for (let i = 0; i < 5; i++) await reset(user.email, "000000").expect(400);

    const locked = await reset(user.email, "123456");
    expect(locked.status).toBe(429);

    const saved = await User.findById(user._id).select("+resetPasswordToken").lean();
    expect(saved?.resetPasswordToken).toBeUndefined();
    expect(saved?.resetPasswordLockedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("a correct code within the limit still works and clears the counter", async () => {
    const user = await userWithOtp();
    await reset(user.email, "000000").expect(400);
    await reset(user.email, "123456").expect(200);
    const saved = await User.findById(user._id).lean();
    expect(saved?.resetPasswordAttempts ?? 0).toBe(0);
  });

  it("forgot-password does not issue a new code while locked, and works after the window", async () => {
    const user = await userWithOtp();
    await User.updateOne({ _id: user._id }, { resetPasswordLockedUntil: new Date(Date.now() + 10 * 60_000), $unset: { resetPasswordToken: 1 } });
    await request(app).post("/api/v1/auth/forgot-password").send({ email: user.email }).expect(200);
    expect((await User.findById(user._id).select("+resetPasswordToken").lean())?.resetPasswordToken).toBeUndefined();

    await User.updateOne({ _id: user._id }, { resetPasswordLockedUntil: new Date(Date.now() - 1000), resetPasswordAttempts: 3 });
    await request(app).post("/api/v1/auth/forgot-password").send({ email: user.email }).expect(200);
    // (mail delivery is not configured under test, so the token itself is rolled back;
    // the counter reset happens when the code is issued.)
    const after = await User.findById(user._id).lean();
    expect(after?.resetPasswordAttempts ?? 0).toBe(0);
    expect(after?.resetPasswordLockedUntil).toBeUndefined();
  });
});
