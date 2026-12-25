// Strict (requireDelivery) email delivery: OTP / reset / link-code flows must
// know when the provider did not accept the message. Provider is stubbed via
// global.fetch; the key is a harmless test-only dummy.
const send = jest.fn();
const ok = (id: string) => ({ ok: true, status: 200, json: async () => ({ result: true, id }) });
const providerDown = () => ({ ok: false, status: 500, json: async () => ({ result: false, message: "SECRET-PROVIDER-DETAIL" }) });
const originalFetch = global.fetch;
const originalKey = process.env.SENDPULSE_API_KEY;
beforeAll(() => {
  process.env.SENDPULSE_API_KEY = "test-only-sendpulse-key";
  process.env.JWT_SECRET = "test-secret-at-least-16-chars";
  global.fetch = send as unknown as typeof fetch;
});
afterAll(() => {
  global.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.SENDPULSE_API_KEY; else process.env.SENDPULSE_API_KEY = originalKey;
});
beforeEach(() => send.mockReset());

import request from "supertest";
import app from "../app";
import User from "../models/User.model";
import ParentLinkRequest from "../models/ParentLinkRequest.model";
import GuardianConsent from "../models/GuardianConsent.model";
import EmailOutbox from "../models/EmailOutbox.model";
import sendEmail from "../utils/sendEmail";
import { EmailDeliveryError } from "../utils/emailDeliveryError";
import { issueGuardianConsent } from "../services/guardianConsent.service";

const base = { to: "someone@test.com", subject: "Your code", html: "<p>123456</p>", eventType: "email_verification_requested" };

describe("sendEmail delivery contract", () => {
  it("default mode stays fire-and-forget: provider failure is swallowed and the job is kept for retry", async () => {
    send.mockResolvedValue(providerDown());
    await expect(sendEmail(base)).resolves.toBeUndefined();
    expect((await EmailOutbox.findOne({ recipientEmail: base.to }))!.status).toBe("queued");
  });

  it("requireDelivery throws a typed generic error and abandons the queued job", async () => {
    send.mockResolvedValue(providerDown());
    const err = await sendEmail({ ...base, requireDelivery: true }).catch((e) => e);
    expect(err).toBeInstanceOf(EmailDeliveryError);
    expect(err.code).toBe("EMAIL_DELIVERY_FAILED");
    expect(err.message).not.toContain("SECRET-PROVIDER-DETAIL");
    const job = (await EmailOutbox.findOne({ recipientEmail: base.to }))!;
    expect(job.status).toBe("failed"); // never retried later, so a rolled-back code is not emailed
  });

  it("requireDelivery resolves when the provider accepts the message", async () => {
    send.mockResolvedValue(ok("p1"));
    await expect(sendEmail({ ...base, requireDelivery: true })).resolves.toBeUndefined();
    expect((await EmailOutbox.findOne({ recipientEmail: base.to }))!.status).toBe("sent");
  });
});

describe("flows roll back when delivery fails", () => {
  it("forgot-password: no live reset code, generic response, no provider leak", async () => {
    const user = await User.create({ name: "Reset User", email: "reset-fail@test.com", password: "password123", role: "student" });
    send.mockResolvedValue(providerDown());
    const res = await request(app).post("/api/v1/auth/forgot-password").send({ email: user.email }).expect(200);
    expect(JSON.stringify(res.body)).not.toContain("SECRET-PROVIDER-DETAIL");
    const after = await User.findById(user._id).select("+resetPasswordToken");
    expect(after!.resetPasswordToken).toBeUndefined();
    // same body as for an unknown account (no enumeration)
    const unknown = await request(app).post("/api/v1/auth/forgot-password").send({ email: "nobody-here@test.com" }).expect(200);
    expect(unknown.body).toEqual(res.body);
  });

  it("forgot-password: code is kept when the provider accepts", async () => {
    const user = await User.create({ name: "Reset Ok", email: "reset-ok@test.com", password: "password123", role: "student" });
    send.mockResolvedValue(ok("p2"));
    await request(app).post("/api/v1/auth/forgot-password").send({ email: user.email }).expect(200);
    const after = await User.findById(user._id).select("+resetPasswordToken");
    expect(after!.resetPasswordToken).toBeTruthy();
  });

  it("verify-email/request: rolls the code back and answers generically", async () => {
    const user = await User.create({ name: "Verify Fail", email: "verify-fail@test.com", password: "password123", role: "student" });
    send.mockResolvedValue(providerDown());
    const res = await request(app).post("/api/v1/auth/verify-email/request").send({ email: user.email }).expect(200);
    expect(res.body.message).toMatch(/^If that email/);
    expect(JSON.stringify(res.body)).not.toContain("SECRET-PROVIDER-DETAIL");
    const after = await User.findById(user._id).select("+emailVerificationToken");
    expect(after!.emailVerificationToken).toBeUndefined();
  });

  it("parent link: 503 generic, request cancelled so the unsent code cannot be confirmed", async () => {
    const parentEmail = "link-parent@test.com";
    const parent = await User.create({ name: "Link Parent", email: parentEmail, password: "password123", role: "parent" });
    const student = await User.create({ name: "Link Student", email: "link-student@test.com", password: "password123", role: "student" });
    const agent = request.agent(app);
    send.mockResolvedValue(ok("login-noop"));
    await agent.post("/api/v1/auth/login").send({ email: parentEmail, password: "password123" }).expect(200);
    send.mockResolvedValue(providerDown());
    const res = await agent.post("/api/v1/parent/children").send({ studentEmail: student.email, name: student.name, level: "O-Level", subjects: ["Mathematics"], relationship: "child" });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("EMAIL_DELIVERY_FAILED");
    expect(JSON.stringify(res.body)).not.toContain("SECRET-PROVIDER-DETAIL");
    const reqs = await ParentLinkRequest.find({ parent: parent._id });
    expect(reqs).toHaveLength(1);
    expect(reqs[0].status).toBe("cancelled");
  });

  it("guardian consent: failed delivery restores previous state (no live unsent code, resend budget unspent)", async () => {
    const minor = await User.create({ name: "Minor", email: "minor-gc@test.com", password: "password123", role: "student", isMinor: true,
      parentConsentVerified: false, parentGuardianEmail: "guardian-gc@test.com", parentGuardianName: "Guardian" });
    send.mockResolvedValue(providerDown());
    await expect(issueGuardianConsent(minor._id)).rejects.toMatchObject({ code: "EMAIL_DELIVERY_FAILED", statusCode: 503 });
    expect(await GuardianConsent.countDocuments({ student: minor._id })).toBe(0);

    send.mockResolvedValue(ok("g1"));
    await issueGuardianConsent(minor._id);
    const first = (await GuardianConsent.findOne({ student: minor._id }))!;
    await GuardianConsent.updateOne({ _id: first._id }, { $set: { lastSentAt: new Date(Date.now() - 120_000) } });
    send.mockResolvedValue(providerDown());
    await expect(issueGuardianConsent(minor._id)).rejects.toMatchObject({ code: "EMAIL_DELIVERY_FAILED" });
    const restored = (await GuardianConsent.findOne({ student: minor._id }))!;
    expect(restored.codeHash).toBe(first.codeHash);
    expect(restored.resendCount).toBe(first.resendCount);
  });
});
