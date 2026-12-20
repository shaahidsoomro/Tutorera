import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";

describe("Chat role access", () => {
  beforeAll(() => { process.env.JWT_SECRET = "test-secret-at-least-16-chars"; });

  it("allows parent actors to access chat (B8)", async () => {
    const parent = await User.create({
      name: "Chat Parent", email: "chat-role-parent-" + Date.now() + "@example.test",
      password: "password123", role: "parent", isActive: true,
    });
    const token = jwt.sign({ id: parent._id.toString(), role: "parent" }, process.env.JWT_SECRET!);
    const headers = { Authorization: `Bearer ${token}` };
    const list = await request(app).get("/api/v1/chat/conversations").set(headers).expect(200);
    expect(list.body.success).toBe(true);
    // POST with a nonexistent bookingId → 404 (booking not found), but
    // authorization passed (not 403).
    const create = await request(app).post("/api/v1/chat/conversation")
      .set(headers).send({ bookingId: "507f1f77bcf86cd799439011" });
    expect(create.status).not.toBe(403);
  });

  it("denies unauthorized actors (e.g. admin without chat role) before conversation handlers run", async () => {
    const admin = await User.create({
      name: "Chat Admin", email: "chat-role-admin-" + Date.now() + "@example.test",
      password: "password123", role: "admin", isActive: true,
    });
    const token = jwt.sign({ id: admin._id.toString(), role: "admin" }, process.env.JWT_SECRET!);
    const headers = { Authorization: `Bearer ${token}` };
    const list = await request(app).get("/api/v1/chat/conversations").set(headers).expect(403);
    expect(list.body.success).toBe(false);
    const create = await request(app).post("/api/v1/chat/conversation")
      .set(headers).send({ bookingId: "507f1f77bcf86cd799439011" }).expect(403);
    expect(create.body.success).toBe(false);
  });
});
