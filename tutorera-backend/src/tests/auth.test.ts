// src/tests/auth.test.ts
//
// Covers FE/BE-01 (logout does not terminate the session) from the audit
// report. Uses supertest against the real app (src/app.ts) so the full
// stack — routes, middleware, cookie handling — is exercised exactly as
// production would run it.

import request from "supertest";
import app from "../app";
import User from "../models/User.model";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

// generateToken/sendTokenResponse need JWT_SECRET — tests run without a real
// .env, so set one directly for this suite.
beforeAll(() => {
  process.env.JWT_SECRET = "test-secret-at-least-16-chars";
});

describe("FE/BE-01: logout session invalidation", () => {
  const email = "logout-test@test.com";
  const password = "password123";

  async function registerAndLoginAgent() {
    await User.create({ name: "Logout Test", email, password, role: "student", dateOfBirth: new Date("1995-01-01") });

    const agent = request.agent(app);
    const loginRes = await agent
      .post("/api/v1/auth/login")
      .send({ email, password })
      .expect(200);

    return { agent, token: loginRes.body.token as string };
  }

  it("logged-in user can access /auth/me via the session cookie", async () => {
    const { agent } = await registerAndLoginAgent();

    const res = await agent.get("/api/v1/auth/me").expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.user.email).toBe(email);
  });

  it("after logout, the same cookie-based agent can no longer access /auth/me", async () => {
    const { agent } = await registerAndLoginAgent();

    await agent.get("/api/v1/auth/me").expect(200);

    await agent.post("/api/v1/auth/logout").expect(200);

    // The agent automatically sends whatever cookie the server just set on
    // logout — this proves the cleared cookie no longer authenticates.
    await agent.get("/api/v1/auth/me").expect(401);
  });

  // A bearer token issued before logout must stop working: logout() sets
  // User.sessionInvalidBefore, which protect() compares against the token issue
  // time (millisecond-accurate `iatMs`, so same-second tokens are handled).
  it("a bearer token issued before logout is rejected after logout", async () => {
    const { agent, token } = await registerAndLoginAgent();

    await agent.post("/api/v1/auth/logout").expect(200);

    await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(401);
  });

  it("a suspended user is rejected even with a previously valid cookie", async () => {
    const { agent } = await registerAndLoginAgent();
    await agent.get("/api/v1/auth/me").expect(200);

    await User.findOneAndUpdate({ email }, { isActive: false });

    await agent.get("/api/v1/auth/me").expect(403);
  });
});