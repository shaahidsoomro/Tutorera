import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import User from "../models/User.model";
import Request from "../models/Request.model";
import Bid from "../models/Bid.model";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import PaymentWebhookEvent from "../models/PaymentWebhookEvent.model";
import {
  STALE_HOLD_CRITICAL_AFTER_HOURS, STALE_HOLD_HIGH_AFTER_HOURS, severityForAgeHours, holdAgeHours, findHoldEvidence, countStaleCheckoutHolds,
} from "../services/staleCheckoutHolds.service";

const HOUR = 3_600_000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR);

async function actor(role: "admin" | "student" | "tutor", adminRole?: string) {
  const user = await User.create({
    name: role, email: `stale-${Math.random()}@test.local`, password: "password123", role,
    dateOfBirth: new Date("1995-01-01"), ...(adminRole ? { adminRole } : {}),
  });
  return { user, token: jwt.sign({ id: user.id }, process.env.JWT_SECRET as string, { expiresIn: "1h" }) };
}

async function makeHold(overdueHours: number, extra: Record<string, unknown> = {}) {
  const student = await actor("student"); const tutor = await actor("tutor");
  const requirement = await Request.create({ student: student.user._id, subject: "Physics", level: "Matric", description: "Physics tutoring", budget: 1000, currency: "PKR", schedule: "Evenings", teachingMode: "online", status: "awaiting_payment" });
  const hold = await Bid.create({
    request: requirement._id, tutor: tutor.user._id, amount: 1000, initialStudentRate: 1000, currency: "PKR", message: "Available",
    status: "payment_pending", expiresAt: new Date(Date.now() + 60000), paymentReservationId: `res-${Math.random()}`,
    checkoutStartedAt: hoursAgo(overdueHours + 1), paymentPendingExpiresAt: hoursAgo(overdueHours), ...extra,
  });
  await Request.updateOne({ _id: requirement._id }, { $set: { acceptedOffer: hold._id } });
  return hold;
}

describe("stale checkout hold severity", () => {
  it("buckets by hours past expiry (normal <24h, high 24-72h, critical >72h)", () => {
    expect(STALE_HOLD_HIGH_AFTER_HOURS).toBe(24); expect(STALE_HOLD_CRITICAL_AFTER_HOURS).toBe(72);
    expect(severityForAgeHours(0)).toBe("normal");
    expect(severityForAgeHours(23.9)).toBe("normal");
    expect(severityForAgeHours(24)).toBe("high");
    expect(severityForAgeHours(72)).toBe("high");
    expect(severityForAgeHours(72.1)).toBe("critical");
  });
  it("age is zero before expiry and counts hours after it", () => {
    const now = new Date();
    expect(holdAgeHours(new Date(now.getTime() + HOUR), now)).toBe(0);
    expect(holdAgeHours(undefined, now)).toBe(0);
    expect(holdAgeHours(new Date(now.getTime() - 30 * HOUR), now)).toBe(30);
  });
});

describe("stale checkout hold reconciliation hints", () => {
  it("detects payment evidence from ledger, booking and webhook receipts but not a bare checkout.created row", async () => {
    const bare = await makeHold(1); const viaLedger = await makeHold(1); const viaBooking = await makeHold(1); const viaWebhook = await makeHold(1);
    await PaymentLedger.create({ provider: "rapidpay", providerTransactionId: "REF-BARE", eventType: "checkout.created", status: "pending", grossAmount: 1000, currency: "PKR", bid: bare._id });
    await PaymentLedger.create({ provider: "rapidpay", providerTransactionId: "REF-PAID", eventType: "payment.succeeded", status: "succeeded", grossAmount: 1000, currency: "PKR", bid: viaLedger._id });
    await Booking.collection.insertOne({ bid: viaBooking._id });
    await PaymentWebhookEvent.create({ _id: "rapidpay:stale-1", provider: "rapidpay", payloadHash: "h", reference: `BID-${viaWebhook._id}`, eventType: "transaction.completed", status: "SUCCESS", state: "unmatched", verifiedAt: new Date() });
    const map = await findHoldEvidence([bare, viaLedger, viaBooking, viaWebhook]);
    expect(map.get(String(bare._id))).toMatchObject({ found: false });
    expect(map.get(String(viaLedger._id))).toMatchObject({ found: true, ledger: true });
    expect(map.get(String(viaBooking._id))).toMatchObject({ found: true, booking: true });
    expect(map.get(String(viaWebhook._id))).toMatchObject({ found: true, webhook: true });
  });

  it("lists evidence-found and critical holds first, with summary counts, and requires finance.reconcile", async () => {
    const finance = await actor("admin", "finance"); const support = await actor("admin", "support");
    const normalPlain = await makeHold(2);
    const criticalPlain = await makeHold(100);
    const highPlain = await makeHold(30);
    const normalEvidence = await makeHold(3);
    await PaymentLedger.create({ provider: "rapidpay", providerTransactionId: "REF-E", eventType: "payment.succeeded", status: "succeeded", grossAmount: 1000, currency: "PKR", bid: normalEvidence._id });
    const before = (await Bid.find().lean()).map(b => JSON.stringify(b));

    expect((await request(app).get("/api/v1/admin/finance/payment-holds").set("Authorization", `Bearer ${support.token}`)).status).toBe(403);
    const res = await request(app).get("/api/v1/admin/finance/payment-holds").set("Authorization", `Bearer ${finance.token}`);
    expect(res.status).toBe(200);
    expect(res.body.holds.map((h: { id: string }) => h.id)).toEqual([normalEvidence, criticalPlain, highPlain, normalPlain].map(h => String(h._id)));
    expect(res.body.holds[0]).toMatchObject({ severity: "normal", ledgerEvidence: { found: true, ledger: true } });
    expect(res.body.holds[1]).toMatchObject({ severity: "critical", ledgerEvidence: { found: false } });
    expect(res.body.holds[1].ageHours).toBeGreaterThanOrEqual(99.9);
    expect(res.body.summary).toEqual({ total: 4, bySeverity: { normal: 2, high: 1, critical: 1 }, withEvidence: 1 });
    expect(JSON.stringify(res.body)).not.toContain("res-");
    // read-only: no bid was modified by listing
    expect((await Bid.find().lean()).map(b => JSON.stringify(b))).toEqual(before);
  });

  it("exposes staleCheckoutHolds on the dashboard stats and counts only started, expired holds", async () => {
    const finance = await actor("admin", "finance");
    await makeHold(5);
    await makeHold(50);
    await makeHold(-5); // not yet expired
    await makeHold(5, { checkoutStartedAt: undefined, status: "payment_pending" }); // never started: not stale
    expect(await countStaleCheckoutHolds()).toBe(2);
    const res = await request(app).get("/api/v1/admin/stats").set("Authorization", `Bearer ${finance.token}`);
    expect(res.status).toBe(200);
    expect(res.body.stats.staleCheckoutHolds).toBe(2);
  });
});
