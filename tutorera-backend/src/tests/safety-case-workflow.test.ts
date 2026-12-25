// T9 + T10: safety-case id generation, input hardening, assign / note / status workflow,
// SLA + overdue flag, audit entries, country scoping. Billing-dispute cases must stay intact.
import { Response } from "express";
import User from "../models/User.model";
import SafetyCase from "../models/SafetyCase.model";
import AuditLog from "../models/AuditLog.model";
import Counter from "../models/Counter.model";
import {
  createSafetyCase, listSafetyCases, assignSafetyCase, addSafetyCaseNote,
  updateSafetyCaseStatus, dismissSafetyCase, listSafetyOfficers,
} from "../controllers/adminControlTower.controller";
import { nextSafetyCaseId } from "../services/safetyCaseWorkflow.service";
import { computeSafetyCaseSlaDueAt } from "../config/safetyCaseSla";
import { AuthRequest } from "../types";

function mockResponse(): Response {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
}
const body = (res: Response) => (res.json as jest.Mock).mock.calls[0][0];
const statusOf = (res: Response) => (res.status as jest.Mock).mock.calls[0]?.[0] ?? 200;
const call = async (fn: (req: AuthRequest, res: Response) => Promise<void>, user: any, opts: { params?: any; body?: any; query?: any; scope?: string } = {}) => {
  const res = mockResponse();
  await fn({ params: opts.params ?? {}, body: opts.body ?? {}, query: opts.query ?? {}, user, countryScopeCode: opts.scope } as unknown as AuthRequest, res);
  return res;
};

let seq = 0;
async function mkUser(role: "student" | "tutor" | "admin", extra: Record<string, unknown> = {}) {
  seq += 1;
  return User.create({
    name: `${role}${seq}`, email: `${role}${seq}-scw@test.com`, password: "password123", role,
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
    ...(role === "tutor" ? { phone: `+92322000${String(seq).padStart(4, "0")}` } : {}),
    ...extra,
  });
}
const makeCase = async (reportedUser: any, extra: Record<string, unknown> = {}) =>
  SafetyCase.create({ caseId: `CASE-T-${Math.random().toString(36).slice(2, 8)}`, reportedUser: reportedUser._id, category: "harassment", ...extra });

describe("T9: safety case ids and input hardening", () => {
  it("issues unique sequential ids under concurrency, with the UTC year", async () => {
    await Counter.deleteMany({ _id: /^safety-case-/ });
    const ids = await Promise.all(Array.from({ length: 12 }, () => nextSafetyCaseId(new Date("2031-06-01T00:00:00Z"))));
    expect(new Set(ids).size).toBe(12);
    expect(ids.every((id) => /^CASE-2031-\d{4}$/.test(id))).toBe(true);
    expect(await nextSafetyCaseId(new Date("2032-01-01T00:00:00Z"))).toBe("CASE-2032-0001");
  });

  it("creates cases concurrently without collisions and stamps an SLA", async () => {
    const admin = await mkUser("admin", { adminRole: "trust_and_safety" });
    const tutor = await mkUser("tutor");
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      call(createSafetyCase, admin, { body: { reportedUserId: tutor._id.toString(), category: "student_protection", severity: "high" } })));
    results.forEach((r) => expect(statusOf(r)).toBe(201));
    const caseIds = results.map((r) => body(r).case.caseId);
    expect(new Set(caseIds).size).toBe(6);
    const c = body(results[0]).case;
    // student_protection is held to 24h even though "high" alone would allow 48h
    expect(new Date(c.slaDueAt).getTime() - new Date(c.createdAt).getTime()).toBeLessThanOrEqual(24 * 3600_000 + 5000);
    expect(c.slaOverdue).toBe(false);
  });

  it("rejects operator objects and bad enums in create", async () => {
    const admin = await mkUser("admin", { adminRole: "trust_and_safety" });
    const tutor = await mkUser("tutor");
    for (const bad of [
      { reportedUserId: { $ne: null }, category: "harassment" },
      { reportedUserId: tutor._id.toString(), category: { $ne: "x" } },
      { reportedUserId: tutor._id.toString(), category: "nonsense" },
      { reportedUserId: tutor._id.toString(), category: "harassment", severity: { $gt: "" } },
      { reportedUserId: tutor._id.toString(), category: "harassment", bookingId: { $ne: null } },
    ]) {
      expect(statusOf(await call(createSafetyCase, admin, { body: bad }))).toBe(400);
    }
  });

  it("ignores operator objects in list filters", async () => {
    const admin = await mkUser("admin", { adminRole: "trust_and_safety" });
    const tutor = await mkUser("tutor");
    await makeCase(tutor);
    const res = await call(listSafetyCases, admin, { query: { status: { $ne: "open" }, severity: ["low"], category: { $regex: ".*" } } });
    expect(statusOf(res)).toBe(200);
    expect(body(res).cases.length).toBeGreaterThan(0); // unfiltered, not an operator query
  });
});

describe("T10: assign / note / status workflow", () => {
  it("assigns an eligible officer, rejects ineligible/malformed ones, and audits", async () => {
    const actor = await mkUser("admin", { adminRole: "trust_and_safety" });
    const officer = await mkUser("admin", { adminRole: "trust_and_safety" });
    const finance = await mkUser("admin", { adminRole: "tutor_operations" });
    const student = await mkUser("student");
    const c = await makeCase(student);
    expect(statusOf(await call(assignSafetyCase, actor, { params: { id: "nope" }, body: {} }))).toBe(400);
    expect(statusOf(await call(assignSafetyCase, actor, { params: { id: c._id.toString() }, body: { assignedOfficerId: { $ne: 1 } } }))).toBe(400);
    expect(statusOf(await call(assignSafetyCase, actor, { params: { id: c._id.toString() }, body: { assignedOfficerId: student._id.toString() } }))).toBe(400);
    expect(statusOf(await call(assignSafetyCase, actor, { params: { id: c._id.toString() }, body: { assignedOfficerId: finance._id.toString() } }))).toBe(400);
    const ok = await call(assignSafetyCase, actor, { params: { id: c._id.toString() }, body: { assignedOfficerId: officer._id.toString() } });
    expect(statusOf(ok)).toBe(200);
    expect((await SafetyCase.findById(c._id))!.assignedOfficer!.toString()).toBe(officer._id.toString());
    expect(await AuditLog.countDocuments({ action: "safety_case_assigned", targetId: c._id.toString() })).toBe(1);
  });

  it("adds notes with validation and audit", async () => {
    const actor = await mkUser("admin", { adminRole: "trust_and_safety" });
    const c = await makeCase(await mkUser("student"));
    expect(statusOf(await call(addSafetyCaseNote, actor, { params: { id: c._id.toString() }, body: { text: { $ne: 1 } } }))).toBe(400);
    expect(statusOf(await call(addSafetyCaseNote, actor, { params: { id: c._id.toString() }, body: { text: "   " } }))).toBe(400);
    expect(statusOf(await call(addSafetyCaseNote, actor, { params: { id: c._id.toString() }, body: { text: "Spoke to the family." } }))).toBe(200);
    expect((await SafetyCase.findById(c._id))!.internalNotes).toHaveLength(1);
    expect(await AuditLog.countDocuments({ action: "safety_case_note_added", targetId: c._id.toString() })).toBe(1);
  });

  it("walks open -> under_investigation -> action_taken, audits previous status, auto-assigns", async () => {
    const actor = await mkUser("admin", { adminRole: "trust_and_safety" });
    const c = await makeCase(await mkUser("student"));
    const id = c._id.toString();
    // cannot skip investigation
    expect(statusOf(await call(updateSafetyCaseStatus, actor, { params: { id }, body: { status: "action_taken" } }))).toBe(409);
    expect(statusOf(await call(updateSafetyCaseStatus, actor, { params: { id }, body: { status: "under_investigation" } }))).toBe(200);
    const mid = await SafetyCase.findById(id);
    expect(mid!.status).toBe("under_investigation");
    expect(mid!.assignedOfficer!.toString()).toBe(actor._id.toString());
    expect(statusOf(await call(updateSafetyCaseStatus, actor, { params: { id }, body: { status: "action_taken" } }))).toBe(200);
    const log = await AuditLog.findOne({ action: "safety_case_status_action_taken", targetId: id });
    expect((log!.metadata as any).previousStatus).toBe("under_investigation");
    expect((log!.metadata as any).newStatus).toBe("action_taken");
  });

  it("does not let the status route close a case (needs dismiss/resolve + safety.resolve)", async () => {
    const actor = await mkUser("admin", { adminRole: "trust_and_safety" });
    const c = await makeCase(await mkUser("student"));
    const id = c._id.toString();
    expect(statusOf(await call(updateSafetyCaseStatus, actor, { params: { id }, body: { status: "dismissed" } }))).toBe(400);
    expect(statusOf(await call(updateSafetyCaseStatus, actor, { params: { id }, body: { status: { $ne: 1 } } }))).toBe(400);
    expect((await SafetyCase.findById(id))!.status).toBe("open");
    expect(statusOf(await call(dismissSafetyCase, actor, { params: { id }, body: { reason: "Unfounded" } }))).toBe(200);
    expect(statusOf(await call(updateSafetyCaseStatus, actor, { params: { id }, body: { status: "open" } }))).toBe(409);
  });

  it("keeps billing disputes on their own endpoint", async () => {
    const actor = await mkUser("admin", { adminRole: "trust_and_safety" });
    const c = await makeCase(await mkUser("tutor"), { caseType: "billing_dispute", category: "student_protection", status: "under_investigation", slaDueAt: new Date(Date.now() + 86400000) });
    const id = c._id.toString();
    expect(statusOf(await call(updateSafetyCaseStatus, actor, { params: { id }, body: { status: "action_taken" } }))).toBe(409);
    expect(statusOf(await call(dismissSafetyCase, actor, { params: { id }, body: {} }))).toBe(409);
    expect((await SafetyCase.findById(id))!.status).toBe("under_investigation");
  });

  it("flags overdue cases, supports the overdue filter and derives SLA for legacy rows", async () => {
    const admin = await mkUser("admin", { adminRole: "trust_and_safety" });
    const student = await mkUser("student");
    await SafetyCase.deleteMany({});
    const overdue = await makeCase(student, { category: "student_protection", severity: "medium", slaDueAt: new Date(Date.now() - 3600_000) });
    const fine = await makeCase(student, { slaDueAt: new Date(Date.now() + 3600_000) });
    const legacy = await makeCase(student, { severity: "critical" });
    await SafetyCase.collection.updateOne({ _id: legacy._id }, { $set: { createdAt: new Date(Date.now() - 5 * 86400_000) } });
    const closed = await makeCase(student, { status: "dismissed", slaDueAt: new Date(Date.now() - 3600_000) });

    const all = body(await call(listSafetyCases, admin));
    const byId = Object.fromEntries(all.cases.map((c: any) => [c._id.toString(), c]));
    expect(byId[overdue._id.toString()].slaOverdue).toBe(true);
    expect(byId[fine._id.toString()].slaOverdue).toBe(false);
    expect(byId[legacy._id.toString()].slaOverdue).toBe(true); // critical, 5 days old, no stored SLA
    expect(byId[closed._id.toString()].slaOverdue).toBe(false); // closed cases never breach
    const filtered = body(await call(listSafetyCases, admin, { query: { overdue: "true" } }));
    expect(filtered.cases.map((c: any) => c._id.toString()).sort()).toEqual([overdue._id.toString(), legacy._id.toString()].sort());
    expect(filtered.overdueCount).toBe(2);
  });

  it("applies country scope to list and to every id-based action", async () => {
    const pk = await mkUser("student", { countryCode: "PK" });
    const ae = await mkUser("student", { countryCode: "AE" });
    const admin = await mkUser("admin", { adminRole: "country_admin", allowedCountryCodes: ["PK"] });
    await SafetyCase.deleteMany({});
    const pkCase = await makeCase(pk);
    const aeCase = await makeCase(ae);
    const listed = body(await call(listSafetyCases, admin, { scope: "PK" })).cases.map((c: any) => c._id.toString());
    expect(listed).toEqual([pkCase._id.toString()]);
    const foreign = { params: { id: aeCase._id.toString() }, scope: "PK" };
    expect(statusOf(await call(addSafetyCaseNote, admin, { ...foreign, body: { text: "x" } }))).toBe(404);
    expect(statusOf(await call(updateSafetyCaseStatus, admin, { ...foreign, body: { status: "under_investigation" } }))).toBe(404);
    expect(statusOf(await call(assignSafetyCase, admin, { ...foreign, body: {} }))).toBe(404);
    expect(statusOf(await call(dismissSafetyCase, admin, { ...foreign, body: {} }))).toBe(404);
    expect(statusOf(await call(createSafetyCase, admin, { scope: "PK", body: { reportedUserId: ae._id.toString(), category: "spam" } }))).toBe(404);
    expect(statusOf(await call(addSafetyCaseNote, admin, { params: { id: pkCase._id.toString() }, scope: "PK", body: { text: "ok" } }))).toBe(200);
  });
});

describe("officer picker + note authors (admin UI)", () => {
  it("lists only active admins who hold safety.update, honouring country scope", async () => {
    const actor = await mkUser("admin", { adminRole: "super_admin" });
    const tns = await mkUser("admin", { adminRole: "trust_and_safety", name: "Officer Tns" });
    await mkUser("admin", { adminRole: "finance", name: "Finance Person" });
    await mkUser("admin", { adminRole: "trust_and_safety", isActive: false, name: "Inactive Tns" });
    const names = (res: Response) => body(res).officers.map((o: any) => o.name);
    const all = names(await call(listSafetyOfficers, actor));
    expect(all).toContain("Officer Tns");
    expect(all).not.toContain("Finance Person");
    expect(all).not.toContain("Inactive Tns");
    expect(body(await call(listSafetyOfficers, actor)).officers.every((o: any) => o.adminPermissions === undefined)).toBe(true);
    // trust_and_safety is not country-bound, so scope does not hide it.
    expect(names(await call(listSafetyOfficers, actor, { scope: "PK" }))).toContain(tns.name);
  });

  it("returns note authors by name in the case list", async () => {
    const actor = await mkUser("admin", { adminRole: "super_admin", name: "Noter" });
    const pk = await mkUser("student", { countryCode: "PK" });
    await SafetyCase.deleteMany({});
    const c = await makeCase(pk);
    await call(addSafetyCaseNote, actor, { params: { id: c._id.toString() }, body: { text: "first note" } });
    const listed = body(await call(listSafetyCases, actor)).cases[0];
    expect(listed.internalNotes[0].author.name).toBe("Noter");
  });
});

describe("SLA policy", () => {
  it("holds student_protection to 24h and uses severity otherwise", () => {
    const t = new Date("2031-01-01T00:00:00Z");
    expect(computeSafetyCaseSlaDueAt("low", "student_protection", t).getTime() - t.getTime()).toBe(24 * 3600_000);
    expect(computeSafetyCaseSlaDueAt("low", "spam", t).getTime() - t.getTime()).toBe(240 * 3600_000);
    expect(computeSafetyCaseSlaDueAt("critical", "spam", t).getTime() - t.getTime()).toBe(24 * 3600_000);
  });
});
