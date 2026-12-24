import User from "../models/User.model";
import Request from "../models/Request.model";
import Bid from "../models/Bid.model";
import { NotificationService } from "../services/notification.service";
import { processStaleCheckoutDigest, STALE_DIGEST_INTERVAL_HOURS } from "../services/staleCheckoutDigest.service";
import { JOB_SCHEDULES } from "../config/scheduledJobs";

const HOUR = 3_600_000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR);

async function user(role: "admin" | "student" | "tutor", adminRole?: string) {
  return User.create({ name: role, email: `digest-${Math.random()}@test.local`, password: "password123", role, dateOfBirth: new Date("1995-01-01"), ...(adminRole ? { adminRole } : {}) });
}
async function makeHold(overdueHours: number) {
  const student = await user("student"); const tutor = await user("tutor");
  const requirement = await Request.create({ student: student._id, subject: "Chem", level: "Matric", description: "Chem tutoring", budget: 1000, currency: "PKR", schedule: "Evenings", teachingMode: "online", status: "awaiting_payment" });
  return Bid.create({
    request: requirement._id, tutor: tutor._id, amount: 1000, initialStudentRate: 1000, currency: "PKR", message: "Available",
    status: "payment_pending", expiresAt: new Date(Date.now() + 60000), paymentReservationId: `res-${Math.random()}`,
    checkoutStartedAt: hoursAgo(overdueHours + 1), paymentPendingExpiresAt: hoursAgo(overdueHours),
  });
}

describe("stale-checkout-digest job", () => {
  let publish: jest.SpyInstance;
  beforeEach(() => { publish = jest.spyOn(NotificationService, "publishEvent").mockResolvedValue(undefined); });
  afterEach(() => publish.mockRestore());
  const calls = (event: string) => publish.mock.calls.filter(c => c[1] === event);

  it("is registered on an existing hourly cron", () => {
    expect(JOB_SCHEDULES.find(j => j.name === "stale-checkout-digest")?.cron).toBe("0 * * * *");
  });

  it("sends one digest to finance-permitted admins only and de-duplicates within the interval", async () => {
    const finance = await user("admin", "finance"); const superAdmin = await user("admin", "super_admin"); await user("admin", "support");
    await makeHold(5); await makeHold(30);
    const first = await processStaleCheckoutDigest();
    expect(first).toMatchObject({ stale: 2, digestSent: true, criticalAlerts: 0 });
    const recipients = calls("admin.stale_checkout_digest").map(c => c[0]).sort();
    expect(recipients).toEqual([String(finance._id), String(superAdmin._id)].sort());
    expect(calls("admin.stale_checkout_critical")).toHaveLength(0);

    publish.mockClear();
    expect((await processStaleCheckoutDigest()).digestSent).toBe(false);
    expect(publish).not.toHaveBeenCalled();

    // after the interval a new digest is sent
    await Bid.updateMany({}, { $set: { staleAlertedAt: hoursAgo(STALE_DIGEST_INTERVAL_HOURS + 1) } });
    expect((await processStaleCheckoutDigest()).digestSent).toBe(true);
    expect(calls("admin.stale_checkout_digest")).toHaveLength(2);
  });

  it("sends the critical alert only the first time a hold crosses to critical", async () => {
    await user("admin", "finance");
    const hold = await makeHold(80);
    const first = await processStaleCheckoutDigest();
    expect(first.criticalAlerts).toBe(1);
    expect(calls("admin.stale_checkout_critical")).toHaveLength(1);
    expect((await Bid.findById(hold._id).lean())?.staleCriticalAlertedAt).toBeTruthy();

    await Bid.updateMany({}, { $set: { staleAlertedAt: hoursAgo(STALE_DIGEST_INTERVAL_HOURS + 1) } });
    publish.mockClear();
    const second = await processStaleCheckoutDigest();
    expect(second).toMatchObject({ digestSent: true, criticalAlerts: 0 });
    expect(calls("admin.stale_checkout_critical")).toHaveLength(0);
  });

  it("does not modify bid status or payment fields; only alert-tracking fields are written", async () => {
    await user("admin", "finance");
    const hold = await makeHold(100);
    const before = (await Bid.findById(hold._id).lean())!;
    await processStaleCheckoutDigest();
    const after = (await Bid.findById(hold._id).lean())!;
    const { staleAlertedAt, staleCriticalAlertedAt, updatedAt: _u1, ...afterRest } = after as Record<string, unknown>;
    const { updatedAt: _u2, ...beforeRest } = before as unknown as Record<string, unknown>;
    expect(staleAlertedAt).toBeTruthy(); expect(staleCriticalAlertedAt).toBeTruthy();
    expect(afterRest).toEqual(beforeRest);
    expect(after.status).toBe("payment_pending");
    const request = await Request.findById(hold.request).lean();
    expect(request?.status).toBe("awaiting_payment");
  });

  it("concurrent runs notify exactly once", async () => {
    await user("admin", "finance");
    await makeHold(5); await makeHold(100);
    await Promise.all([processStaleCheckoutDigest(), processStaleCheckoutDigest(), processStaleCheckoutDigest()]);
    expect(calls("admin.stale_checkout_digest")).toHaveLength(1);
    expect(calls("admin.stale_checkout_critical")).toHaveLength(1);
  });

  it("releases its claim when notification fails so the next run retries", async () => {
    await user("admin", "finance");
    await makeHold(5);
    publish.mockRejectedValueOnce(new Error("boom"));
    expect((await processStaleCheckoutDigest()).digestSent).toBe(false);
    expect(await Bid.countDocuments({ staleAlertedAt: { $exists: true } })).toBe(0);
    expect((await processStaleCheckoutDigest()).digestSent).toBe(true);
  });

  it("ignores holds that are not started or not yet expired", async () => {
    await user("admin", "finance");
    const notExpired = await makeHold(-5);
    expect(notExpired.status).toBe("payment_pending");
    expect(await processStaleCheckoutDigest()).toEqual({ stale: 0, digestSent: false, criticalAlerts: 0 });
    expect(publish).not.toHaveBeenCalled();
  });
});
