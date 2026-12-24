// Audit A4 regression: roles.manage must not allow granting "*", unknown
// permissions, or self-targeting.
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";

async function admin(adminRole: string, adminPermissions: string[] = []) {
  const user = await User.create({ name: `a-${Math.random()}`, email: `a-${Math.random()}@a4.test`, password: "password123", role: "admin", adminRole, adminPermissions });
  return { user, token: jwt.sign({ id: user.id }, process.env.JWT_SECRET as string, { expiresIn: "1h" }) };
}
const patch = (token: string, id: string, body: object) =>
  request(app).patch(`/api/v1/admin/roles/users/${id}`).set("Authorization", `Bearer ${token}`).send(body);

describe("A4: admin permission grants", () => {
  it("non-super admin with roles.manage cannot grant '*'", async () => {
    const actor = await admin("support", ["roles.manage"]);
    const target = await admin("support");
    // "*" is not in ALL_PERMISSIONS, so it is refused outright (400); a 403 would
    // also be acceptable. What matters is that it is never persisted.
    const res = await patch(actor.token, target.user.id, { adminPermissions: ["*"] });
    expect([400, 403]).toContain(res.status);
    expect((await User.findById(target.user._id).lean())?.adminPermissions).toEqual([]);
  });
  it("rejects unknown permissions and self-targeting", async () => {
    const actor = await admin("support", ["roles.manage"]);
    const target = await admin("support");
    await patch(actor.token, target.user.id, { adminPermissions: ["made.up"] }).expect(400);
    await patch(actor.token, actor.user.id, { adminPermissions: ["users.read"] }).expect(400);
  });
  it("accepts a valid permission list", async () => {
    const actor = await admin("support", ["roles.manage"]);
    const target = await admin("support");
    await patch(actor.token, target.user.id, { adminPermissions: ["users.read"] }).expect(200);
  });
});
