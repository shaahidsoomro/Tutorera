/**
 * Tutor recovery — HTTP surface: permissions, the acknowledged refund-after-payout flow
 * (PAYOUT_REVERSAL_REQUIRED stays without acknowledgement), admin list/write-off/cancel, tutor redaction.
 */
import request from "supertest";
import mongoose from "mongoose";
import app from "../app";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import RefundRequest from "../models/RefundRequest.model";
import TutorRecovery from "../models/TutorRecovery.model";
import TutorPayout from "../models/TutorPayout.model";
import PaymentLedger from "../models/PaymentLedger.model";
import AuditLog from "../models/AuditLog.model";
import { createPayoutRequests } from "../services/payout.service";
import { createTutorRecovery } from "../services/tutorRecovery.service";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));
beforeAll(() => { process.env.JWT_SECRET = "test-secret-at-least-16-chars"; });

const ADMIN = "/api/v1/admin/finance/tutor-recoveries";
let n = 0;
async function signIn(role: "student" | "tutor" | "admin", opts: { adminRole?: string; name?: string; perms?: string[] } = {}) {
  const email = `recr-${Date.now()}-${++n}@example.test`;
  const user = await User.create({
    name: opts.name ?? `Recovery ${role}`, email, password: "password123", role,
    ...(opts.adminRole ? { adminRole: opts.adminRole, allowedCountryCodes: ["PK"], ...(opts.perms ? { adminPermissions: opts.perms } : {}) } : {}),
    ...(role === "student" ? { dateOfBirth: new Date("1995-01-01") } : {}),
  });
  const agent = request.agent(app);
  await agent.post("/api/v1/auth/login").send({ email, password: "password123" }).expect(200);
  return { user, agent };
}
async function booking(student: any, tutor: any, overrides: Record<string, unknown> = {}) {
  return Booking.create({
    student: student._id, tutor: tutor._id, amount: 1200, finalAgreedRate: 1200, subtotal: 1200, studentFee: 0,
    tutorFee: 240, tax: 36, studentTotal: 1200, tutorNet: 924, platformFee: 276, tutorPayout: 924, feeConfig: { version: "test" },
    currency: "PKR", countryCode: "PK", schedule: "Monday", teachingMode: "online", status: "completed", paymentStatus: "confirmed",
    payoutStatus: "paid", payoutRequestedAt: new Date(), ...overrides,
  });
}
const evidence = { settlementReference: "REF-20261224-0001", settlementMethod: "bank_transfer", evidenceReference: "bank-receipt-refund-001" };
const verification = { settlementReference: "REF-20261224-0001", verificationEvidence: "bank-statement-refund-001", note: "Confirmed independently from bank statement" };

describe("refund after payout (PAYOUT_REVERSAL_REQUIRED + acknowledgeRecovery)", () => {
  async function setup(payoutStatus: "paid" | "processing" = "paid") {
    const student = await signIn("student"); const tutor = await signIn("tutor");
    const a = await signIn("admin", { adminRole: "finance" }); const b = await signIn("admin", { adminRole: "finance" });
    const bk = await booking(student.user, tutor.user, { payoutStatus });
    const refund = await RefundRequest.create({ student: student.user._id, tutor: tutor.user._id, booking: bk._id, amount: 1200, reason: "session_not_delivered", details: "Not delivered", status: "approved", approvedBy: new mongoose.Types.ObjectId() });
    return { student, tutor, a, b, bk, refund, url: `/api/v1/admin/refund-requests/${refund._id}` };
  }

  it("keeps blocking without an explicit acknowledgement (absent, false or non-boolean)", async () => {
    const { a, bk, refund, url } = await setup();
    for (const body of [evidence, { ...evidence, acknowledgeRecovery: false }, { ...evidence, acknowledgeRecovery: "true" }, { ...evidence, acknowledgeRecovery: 1 }]) {
      expect((await a.agent.post(`${url}/external-transfer`).send(body).expect(409)).body.code).toBe("PAYOUT_REVERSAL_REQUIRED");
    }
    expect(await TutorRecovery.countDocuments()).toBe(0);
    expect((await RefundRequest.findById(refund._id))?.settlementReference).toBeUndefined();
    expect((await Booking.findById(bk._id))?.payoutStatus).toBe("paid");
  });

  it("with acknowledgement: refunds proceed, a receivable is created atomically and idempotently, the payout state is untouched", async () => {
    const { student, tutor, a, b, bk, refund, url } = await setup();
    const res = await a.agent.post(`${url}/external-transfer`).send({ ...evidence, acknowledgeRecovery: true }).expect(200);
    expect(res.body.tutorRecoveryId).toBeTruthy();
    const rec = (await TutorRecovery.findOne().lean())!;
    expect(rec).toMatchObject({ source: "refund_request", amountOwed: 1200, currency: "PKR", status: "open" }); // the FULL refund, not the 924 tutor payout
    expect(String(rec.sourceId)).toBe(String(refund._id));
    expect(String(rec.tutor)).toBe(String(tutor.user._id));
    expect((await Booking.findById(bk._id))?.payoutStatus).toBe("paid");
    const audit = await AuditLog.findOne({ action: "external_refund_evidence_recorded" }).lean();
    expect(audit?.metadata).toMatchObject({ acknowledgeRecovery: true, tutorRecovery: String(rec._id) });

    // A replay cannot create a second receivable.
    await a.agent.post(`${url}/external-transfer`).send({ ...evidence, acknowledgeRecovery: true }).expect(409);
    expect(await TutorRecovery.countDocuments()).toBe(1);

    // Second reviewer reconciles; the booking stays "paid" (it belongs to a settled batch), the refund is processed.
    await b.agent.post(`${url}/external-verify`).send(verification).expect(200);
    expect(await Booking.findById(bk._id)).toMatchObject({ paymentStatus: "refunded", payoutStatus: "paid" });
    expect((await RefundRequest.findById(refund._id))?.status).toBe("processed");
    expect((await PaymentLedger.findOne({ providerEventId: `refund-${refund._id}` }))?.refundAmount).toBe(1200);

    // ...and the tutor's next payout recovers it.
    const next = await booking(student.user, tutor.user, { payoutStatus: "pending", tutorPayout: 3000 });
    await createPayoutRequests();
    const payout = (await TutorPayout.findOne({ bookings: next._id }).lean())!;
    expect(payout).toMatchObject({ grossAmount: 3000, recoveryOffsetTotal: 1200, totalAmount: 1800 });
  });

  it("also works for a payout still processing, but verification needs the live receivable", async () => {
    const { a, b, bk, refund, url } = await setup("processing");
    await a.agent.post(`${url}/external-transfer`).send({ ...evidence, acknowledgeRecovery: true }).expect(200);
    expect(await Booking.findById(bk._id)).toMatchObject({ payoutStatus: "processing" });
    // Finance cancels the receivable before verification: reconciling the refund over a settled payout is blocked again.
    const rec = (await TutorRecovery.findOne().lean())!;
    const admin = await signIn("admin", { adminRole: "finance" });
    await admin.agent.post(`${ADMIN}/${rec._id}/cancel`).send({ reason: "Raised by mistake, reviewing again" }).expect(200);
    await b.agent.post(`${url}/external-verify`).send(verification).expect(409);
    expect((await RefundRequest.findById(refund._id))?.status).toBe("approved");
  });

  it("cancels the receivable when the payout was never settled (batch failed before verification)", async () => {
    const { a, b, bk, url } = await setup("processing");
    await a.agent.post(`${url}/external-transfer`).send({ ...evidence, acknowledgeRecovery: true }).expect(200);
    await Booking.updateOne({ _id: bk._id }, { $set: { payoutStatus: "pending" } }); // as markPayoutFailed does
    await b.agent.post(`${url}/external-verify`).send(verification).expect(200);
    expect(await Booking.findById(bk._id)).toMatchObject({ paymentStatus: "refunded", payoutStatus: "held" });
    expect(await TutorRecovery.findOne().lean()).toMatchObject({ status: "cancelled" });
  });

  it("recovers the full amount of a partial (billing-dispute) refund", async () => {
    const { student, tutor, a, b, bk } = await setup();
    await RefundRequest.deleteMany({ booking: bk._id });
    const partial = await RefundRequest.create({ student: student.user._id, tutor: tutor.user._id, booking: bk._id, amount: 600, reason: "quality_issue", details: "Partial", status: "approved", sourceKey: `dispute:${bk._id}:partial`, approvedBy: new mongoose.Types.ObjectId() });
    const url = `/api/v1/admin/refund-requests/${partial._id}`;
    expect((await a.agent.post(`${url}/external-transfer`).send(evidence).expect(409)).body.code).toBe("PAYOUT_REVERSAL_REQUIRED");
    await a.agent.post(`${url}/external-transfer`).send({ ...evidence, acknowledgeRecovery: true }).expect(200);
    expect(await TutorRecovery.findOne().lean()).toMatchObject({ amountOwed: 600, status: "open" });
    await b.agent.post(`${url}/external-verify`).send(verification).expect(200);
    expect(await Booking.findById(bk._id)).toMatchObject({ paymentStatus: "partially_refunded", payoutStatus: "paid" });
  });

  it("does not change the existing path when the payout is not settled (hold, no receivable)", async () => {
    const { a, bk, url } = await setup();
    await Booking.updateOne({ _id: bk._id }, { $set: { payoutStatus: "pending" } });
    await a.agent.post(`${url}/external-transfer`).send({ ...evidence, acknowledgeRecovery: true }).expect(200);
    expect((await Booking.findById(bk._id))?.payoutStatus).toBe("held");
    expect(await TutorRecovery.countDocuments()).toBe(0);
  });
});

describe("admin API: permissions, list, write-off, cancel", () => {
  async function seed() {
    const student = await signIn("student"); const tutor = await signIn("tutor");
    const bk = await booking(student.user, tutor.user);
    const { recovery } = await createTutorRecovery({ bookingId: bk._id, source: "billing_dispute", sourceId: new mongoose.Types.ObjectId(), amountOwed: 924 });
    return { student, tutor, bk, recovery };
  }

  it("requires authentication and the right permission for each action", async () => {
    const { recovery } = await seed();
    await request(app).get(ADMIN).expect(401);
    await request(app).post(`${ADMIN}/${recovery._id}/write-off`).send({ reason: "Absorbing the loss, tutor gone" }).expect(401);
    const support = await signIn("admin", { adminRole: "support" });
    const readOnly = await signIn("admin", { adminRole: "support", perms: ["payout.read"] }); // payout.read but not payment.manage
    const country = await signIn("admin", { adminRole: "country_admin" }); // country-scoped admins are fail-closed on this route
    const student = await signIn("student"); const tutor = await signIn("tutor");
    for (const a of [support.agent, student.agent, tutor.agent]) {
      await a.get(ADMIN).expect(403);
      await a.get(`${ADMIN}/${recovery._id}`).expect(403);
    }
    await readOnly.agent.get(ADMIN).expect(200);
    await readOnly.agent.get(`${ADMIN}/${recovery._id}`).expect(200);
    expect((await country.agent.get(ADMIN).expect(200)).body.total).toBe(1); // own-country read access
    for (const a of [support.agent, readOnly.agent, country.agent, student.agent, tutor.agent]) {
      await a.post(`${ADMIN}/${recovery._id}/write-off`).send({ reason: "Absorbing the loss, tutor gone" }).expect(403);
      await a.post(`${ADMIN}/${recovery._id}/cancel`).send({ reason: "Raised against the wrong booking" }).expect(403);
    }
    // payment.manage alone is not enough to write off: it needs the super_admin role.
    const finance = await signIn("admin", { adminRole: "finance" });
    const permOnly = await signIn("admin", { adminRole: "support", perms: ["payout.read", "payment.manage"] });
    const wildcard = await signIn("admin", { adminRole: "finance", perms: ["*"] });
    for (const a of [finance.agent, permOnly.agent, wildcard.agent]) {
      expect((await a.post(`${ADMIN}/${recovery._id}/write-off`).send({ reason: "Absorbing the loss, tutor gone" }).expect(403)).body.code).toBe("SUPER_ADMIN_REQUIRED");
    }
    expect(await TutorRecovery.findById(recovery._id)).toMatchObject({ status: "open", amountWrittenOff: 0 });
  });

  it("lists with status/tutor filters and flags stale receivables; detail includes history", async () => {
    const { tutor, recovery } = await seed();
    const other = await seed();
    await TutorRecovery.collection.updateOne({ _id: other.recovery._id }, { $set: { lastProgressAt: new Date(Date.now() - 120 * 86400000) } });
    const fin = await signIn("admin", { adminRole: "finance" });
    const all = (await fin.agent.get(ADMIN).expect(200)).body;
    expect(all.total).toBe(2);
    const byTutor = (await fin.agent.get(`${ADMIN}?tutorId=${tutor.user._id}`).expect(200)).body;
    expect(byTutor.items.map((i: any) => i._id)).toEqual([String(recovery._id)]);
    expect((await fin.agent.get(`${ADMIN}?status=recovered`).expect(200)).body.total).toBe(0);
    const stale = (await fin.agent.get(`${ADMIN}?stale=true`).expect(200)).body;
    expect(stale.items.map((i: any) => i._id)).toEqual([String(other.recovery._id)]);
    expect(stale.items[0]).toMatchObject({ staleRecovery: true, outstanding: 924 });
    await fin.agent.get(`${ADMIN}?tutorId=bad`).expect(400);
    const detail = (await fin.agent.get(`${ADMIN}/${recovery._id}`).expect(200)).body.recovery;
    expect(detail.history[0].action).toBe("created");
    await fin.agent.get(`${ADMIN}/${new mongoose.Types.ObjectId()}`).expect(404);
  });

  it("writes off with a mandatory reason; cancels only untouched receivables", async () => {
    const { recovery } = await seed();
    const fin = await signIn("admin", { adminRole: "super_admin", name: "Fiona Finance" });
    const financeOnly = await signIn("admin", { adminRole: "finance" });
    expect((await financeOnly.agent.post(`${ADMIN}/${recovery._id}/write-off`).send({ reason: "Absorbing the loss, tutor gone" }).expect(403)).body.code).toBe("SUPER_ADMIN_REQUIRED");
    expect(await TutorRecovery.findById(recovery._id)).toMatchObject({ status: "open" });
    expect((await fin.agent.post(`${ADMIN}/${recovery._id}/write-off`).send({}).expect(400)).body.code).toBe("REASON_REQUIRED");
    expect((await fin.agent.post(`${ADMIN}/${recovery._id}/cancel`).send({ reason: "too short" }).expect(400)).body.code).toBe("REASON_REQUIRED");
    const done = await fin.agent.post(`${ADMIN}/${recovery._id}/write-off`).send({ reason: "Tutor account closed; platform absorbs the loss" }).expect(200);
    expect(done.body.recovery).toMatchObject({ status: "written_off", amountWrittenOff: 924, outstanding: 0 });
    expect((await PaymentLedger.findOne({ eventType: "platform.absorbed_loss" }))?.platformNet).toBe(-924);
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_written_off", actor: "Fiona Finance" })).toBe(1);
    expect((await fin.agent.post(`${ADMIN}/${recovery._id}/write-off`).send({ reason: "Writing off a second time" }).expect(409)).body.code).toBe("RECOVERY_NOT_WRITABLE_OFF");
    expect((await fin.agent.post(`${ADMIN}/${recovery._id}/cancel`).send({ reason: "Cancelling a written-off item" }).expect(409)).body.code).toBe("RECOVERY_NOT_CANCELLABLE");

    const fresh = await seed();
    const cancelled = await financeOnly.agent.post(`${ADMIN}/${fresh.recovery._id}/cancel`).send({ reason: "Raised against the wrong booking" }).expect(200);
    expect(cancelled.body.recovery.status).toBe("cancelled");
    expect(await PaymentLedger.countDocuments({ eventType: "platform.absorbed_loss" })).toBe(1); // cancel writes no loss
  });
});

describe("country-scoped admin (country_admin)", () => {
  it("reads only own-country recoveries, gets no existence leak for others, and cannot write off", async () => {
    const student = await signIn("student"); const tutor = await signIn("tutor");
    const pk = await createTutorRecovery({ bookingId: (await booking(student.user, tutor.user, { countryCode: "PK" }))._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 100 });
    const ae = await createTutorRecovery({ bookingId: (await booking(student.user, tutor.user, { countryCode: "AE", currency: "AED" }))._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 100 });
    const country = await signIn("admin", { adminRole: "country_admin" });
    const list = (await country.agent.get(ADMIN).expect(200)).body;
    expect(list.items.map((i: any) => i._id)).toEqual([String(pk.recovery._id)]);
    expect(list.total).toBe(1);
    // A country_admin cannot widen scope through filters or by asking for another country.
    expect((await country.agent.get(`${ADMIN}?countryCode=AE`).expect(403)).body.code).toBe("COUNTRY_SCOPE_DENIED");
    expect((await country.agent.get(`${ADMIN}?tutorId=${tutor.user._id}`).expect(200)).body.items).toHaveLength(1);
    await country.agent.get(`${ADMIN}/${pk.recovery._id}`).expect(200);
    const missing = await country.agent.get(`${ADMIN}/${new mongoose.Types.ObjectId()}`).expect(404);
    const foreign = await country.agent.get(`${ADMIN}/${ae.recovery._id}`).expect(404);
    expect(foreign.body).toEqual(missing.body); // identical to a non-existent id
    // Write-off: never (no permission, and super_admin only). Cancel: needs payment.manage.
    await country.agent.post(`${ADMIN}/${pk.recovery._id}/write-off`).send({ reason: "Absorbing the loss, tutor gone" }).expect(403);
    await country.agent.post(`${ADMIN}/${pk.recovery._id}/cancel`).send({ reason: "Raised against the wrong booking" }).expect(403);
    // Even holding payment.manage, a country admin cancels only within their country and still cannot write off.
    const privileged = await signIn("admin", { adminRole: "country_admin", perms: ["payout.read", "payment.manage"] });
    expect((await privileged.agent.post(`${ADMIN}/${pk.recovery._id}/write-off`).send({ reason: "Absorbing the loss, tutor gone" }).expect(403)).body.code).toBe("SUPER_ADMIN_REQUIRED");
    await privileged.agent.post(`${ADMIN}/${ae.recovery._id}/cancel`).send({ reason: "Raised against the wrong booking" }).expect(404);
    expect(await TutorRecovery.findById(ae.recovery._id)).toMatchObject({ status: "open" });
    await privileged.agent.post(`${ADMIN}/${pk.recovery._id}/cancel`).send({ reason: "Raised against the wrong booking" }).expect(200);
    // Unscoped admins still see everything.
    const fin = await signIn("admin", { adminRole: "finance" });
    expect((await fin.agent.get(ADMIN).expect(200)).body.total).toBe(2);
  });
});

describe("tutor API: GET /tutors/me/recoveries", () => {
  it("shows only the tutor's own receivables and offsets, with no student identity or internal notes", async () => {
    const student = await signIn("student", { name: "Zainab Secretstudent" });
    const tutor = await signIn("tutor"); const other = await signIn("tutor"); const fin = await signIn("admin", { adminRole: "finance", name: "Fiona Finance" });
    const bk = await booking(student.user, tutor.user, { tutorPayout: 4000, studentTotal: 5000 });
    const { recovery } = await createTutorRecovery({ bookingId: bk._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 5000, note: "Zainab Secretstudent complained about the lesson", createdBy: fin.user._id });
    const otherBk = await booking(student.user, other.user);
    await createTutorRecovery({ bookingId: otherBk._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 100 });
    await booking(student.user, tutor.user, { payoutStatus: "pending", tutorPayout: 3000 });
    await createPayoutRequests(); // nets 3000 of the 5000 for this tutor (other tutor has no pending booking)

    await request(app).get("/api/v1/tutors/me/recoveries").expect(401);
    await student.agent.get("/api/v1/tutors/me/recoveries").expect(403);
    await fin.agent.get("/api/v1/tutors/me/recoveries").expect(403);

    const res = await tutor.agent.get("/api/v1/tutors/me/recoveries").expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ id: String(recovery._id), amountOwed: 5000, amountRecovered: 3000, outstanding: 2000, status: "partially_recovered", currency: "PKR", reasonType: "refund" });
    expect(res.body.items[0].offsets).toEqual([expect.objectContaining({ type: "applied", amount: 3000 })]);
    expect(res.body.outstandingByCurrency).toEqual({ PKR: 2000 });

    const raw = JSON.stringify(res.body);
    for (const secret of [String(student.user._id), student.user.email, "Zainab", "Secretstudent", "complained", String(fin.user._id), "Fiona", "history", "createdBy", "sourceId"]) {
      expect(raw).not.toContain(secret);
    }
    expect((await other.agent.get("/api/v1/tutors/me/recoveries").expect(200)).body.items).toHaveLength(1);
  });
});
