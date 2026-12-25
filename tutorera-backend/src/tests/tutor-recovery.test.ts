/**
 * Tutor recovery (refund-after-payout) — service level, against the in-memory replica set so the
 * transactions, conditional updates and unique indexes are real.
 */
import mongoose from "mongoose";
import { NotificationService } from "../services/notification.service";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import TutorPayout from "../models/TutorPayout.model";
import PaymentLedger from "../models/PaymentLedger.model";
import AuditLog from "../models/AuditLog.model";
import TutorRecovery from "../models/TutorRecovery.model";
import { createPayoutRequests, initiatePayoutTransfer, markPayoutComplete, markPayoutFailed } from "../services/payout.service";
import {
  RecoveryError,
  activatePendingRecoveries,
  listMyRecoveries,
  applyRecoveryOffsets,
  cancelTutorRecovery,
  createTutorRecovery,
  listTutorRecoveries,
  reverseRecoveryOffsets,
  writeOffTutorRecovery,
} from "../services/tutorRecovery.service";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

let notify: jest.SpyInstance;
beforeEach(() => { notify = jest.spyOn(NotificationService, "publishEvent").mockResolvedValue(undefined); });
// Setup receivables notify the tutor (payout.recovery_created); the zero-net tests assert on the batch notification only.
afterEach(() => { notify.mockRestore(); });

let n = 0;
async function makeUsers() {
  const i = `${Date.now()}-${++n}`;
  const student = await User.create({ name: "Student", email: `rec-s-${i}@test.com`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
  const tutor = await User.create({ name: "Tutor", email: `rec-t-${i}@test.com`, password: "password123", role: "tutor" });
  const admin = await User.create({ name: "Finance", email: `rec-a-${i}@test.com`, password: "password123", role: "admin", adminRole: "finance" });
  return { student, tutor, admin };
}

async function booking(student: any, tutor: any, overrides: Record<string, unknown> = {}) {
  return Booking.create({
    student: student._id, tutor: tutor._id,
    amount: 60, finalAgreedRate: 60, subtotal: 60, studentFee: 0, tutorFee: 10, tax: 0,
    studentTotal: 60, tutorNet: 50, platformFee: 10, tutorPayout: 50, feeConfig: { version: "test" },
    currency: "USD", schedule: "Monday", teachingMode: "online",
    status: "completed", paymentStatus: "confirmed", payoutStatus: "pending", payoutRequestedAt: new Date(),
    ...overrides,
  });
}

/** A paid booking the tutor has already been paid for, plus a receivable of `owed` against it. */
async function receivable(student: any, tutor: any, owed: number, opts: { currency?: string; createdAt?: Date } = {}) {
  const paid = await booking(student, tutor, { payoutStatus: "paid", currency: opts.currency ?? "USD", studentTotal: Math.max(owed, 60), tutorPayout: 50 });
  const { recovery } = await createTutorRecovery({ bookingId: paid._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: owed });
  if (opts.createdAt) await TutorRecovery.collection.updateOne({ _id: recovery._id }, { $set: { createdAt: opts.createdAt } });
  notify.mockClear(); // setup notification (payout.recovery_created) is not under test in the netting suites
  return recovery;
}

const reload = (id: any) => TutorRecovery.findById(id).lean();

describe("createTutorRecovery", () => {
  it("is idempotent per (source, sourceId) and audited once", async () => {
    const { student, tutor, admin } = await makeUsers();
    const paid = await booking(student, tutor, { payoutStatus: "paid" });
    const sourceId = new mongoose.Types.ObjectId();
    const first = await createTutorRecovery({ bookingId: paid._id, source: "refund_request", sourceId, amountOwed: 50, createdBy: admin._id });
    const again = await createTutorRecovery({ bookingId: paid._id, source: "refund_request", sourceId, amountOwed: 50, createdBy: admin._id });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(String(again.recovery._id)).toBe(String(first.recovery._id));
    expect(await TutorRecovery.countDocuments()).toBe(1);
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_created" })).toBe(1);
    expect(first.recovery).toMatchObject({ amountOwed: 50, amountRecovered: 0, amountWrittenOff: 0, status: "open", currency: "USD" });
    expect(String(first.recovery.tutor)).toBe(String(tutor._id));

    // The same source with a different amount is a conflict, never a second receivable.
    await expect(createTutorRecovery({ bookingId: paid._id, source: "refund_request", sourceId, amountOwed: 10 })).rejects.toMatchObject({ code: "RECOVERY_SOURCE_CONFLICT" });
    // The same id under another source for the same booking+amount is NOT a second receivable (cross-source guard).
    const other = await createTutorRecovery({ bookingId: paid._id, source: "billing_dispute", sourceId, amountOwed: 50 });
    expect(other.created).toBe(false);
    // A different amount under another source is a different receivable.
    await createTutorRecovery({ bookingId: paid._id, source: "billing_dispute", sourceId, amountOwed: 40 });
    expect(await TutorRecovery.countDocuments()).toBe(2);
  });

  it("is race-safe: concurrent creates for one source yield one receivable", async () => {
    const { student, tutor } = await makeUsers();
    const paid = await booking(student, tutor, { payoutStatus: "paid" });
    const sourceId = new mongoose.Types.ObjectId();
    const results = await Promise.allSettled([1, 2, 3].map(() => createTutorRecovery({ bookingId: paid._id, source: "guarantee_claim", sourceId, amountOwed: 50 })));
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(await TutorRecovery.countDocuments()).toBe(1);
  });

  it("only applies to processing/paid payouts; the amount is the full refund (not just the tutor payout) capped at the student total; rounded", async () => {
    const { student, tutor } = await makeUsers();
    const pending = await booking(student, tutor);
    await expect(createTutorRecovery({ bookingId: pending._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 10 })).rejects.toMatchObject({ code: "RECOVERY_NOT_APPLICABLE", statusCode: 409 });
    const paid = await booking(student, tutor, { payoutStatus: "paid" });
    await expect(createTutorRecovery({ bookingId: paid._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 60.01 })).rejects.toMatchObject({ code: "RECOVERY_AMOUNT_EXCEEDS_REFUNDABLE" });
    // The tutor was paid 50 for a booking the student paid 60 for: the full 60 refund is recoverable.
    expect((await createTutorRecovery({ bookingId: paid._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 60 })).recovery.amountOwed).toBe(60);
    await expect(createTutorRecovery({ bookingId: paid._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 0 })).rejects.toMatchObject({ code: "RECOVERY_AMOUNT_INVALID" });
    const { recovery } = await createTutorRecovery({ bookingId: paid._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 10.005 + 0.1 });
    expect(recovery.amountOwed).toBe(10.11);
    const processing = await booking(student, tutor, { payoutStatus: "processing" });
    expect((await createTutorRecovery({ bookingId: processing._id, source: "manual", sourceId: new mongoose.Types.ObjectId(), amountOwed: 20 })).created).toBe(true);
  });
});

describe("recovery netting at the next payout", () => {
  it("offsets a receivable in full, itemises it on the batch and in the ledger", async () => {
    const { student, tutor } = await makeUsers();
    const rec = await receivable(student, tutor, 20);
    const next = await booking(student, tutor);
    const result = await createPayoutRequests();
    expect(result.requested).toBe(1);

    const payout = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect(payout).toMatchObject({ grossAmount: 50, totalAmount: 30, recoveryOffsetTotal: 20 });
    expect(payout.recoveryOffsets).toHaveLength(1);
    expect(String(payout.recoveryOffsets![0].recovery)).toBe(String(rec._id));
    expect(payout.recoveryOffsets![0].amount).toBe(20);

    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 20, status: "recovered", revision: 1 });
    const offsetRows = await PaymentLedger.find({ eventType: "payout.recovery_offset" }).lean();
    expect(offsetRows).toHaveLength(1);
    expect(offsetRows[0]).toMatchObject({ grossAmount: 20, currency: "USD", providerTransactionId: payout.transferRef });
    expect(String(offsetRows[0].tutor)).toBe(String(tutor._id));
    const requested = await PaymentLedger.findById(payout.ledgerEntry).lean();
    expect(requested).toMatchObject({ grossAmount: 50, tutorPayable: 30 });
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_offset_applied" })).toBe(1);
    expect((await Booking.findById(next._id))?.payoutStatus).toBe("processing");
  });

  it("recovers partially and floors the payout at zero, then finishes on the following batch", async () => {
    const { student, tutor } = await makeUsers();
    const rec = await receivable(student, tutor, 80);
    await booking(student, tutor);
    await createPayoutRequests();

    const first = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect(first.totalAmount).toBe(0);
    expect(first.state).toBe("completed"); // zero net: completed by the system, no two-reviewer flow
    expect(first.recoveryOffsetTotal).toBe(50);
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 50, status: "partially_recovered" });

    await TutorPayout.updateOne({ _id: first._id }, { $set: { state: "completed" } });
    await booking(student, tutor);
    await createPayoutRequests();
    const second = (await TutorPayout.findOne({ tutor: tutor._id, _id: { $ne: first._id } }).lean())!;
    expect(second).toMatchObject({ grossAmount: 50, recoveryOffsetTotal: 30, totalAmount: 20 });
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 80, status: "recovered" });
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(2);
  });

  it("nets oldest receivable first across several recoveries", async () => {
    const { student, tutor } = await makeUsers();
    const newer = await receivable(student, tutor, 40, { createdAt: new Date("2026-02-01") });
    const older = await receivable(student, tutor, 30, { createdAt: new Date("2026-01-01") });
    await booking(student, tutor);
    await createPayoutRequests();
    expect(await reload(older._id)).toMatchObject({ amountRecovered: 30, status: "recovered" });
    expect(await reload(newer._id)).toMatchObject({ amountRecovered: 20, status: "partially_recovered" });
    const payout = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect(payout.recoveryOffsets!.map((o) => [String(o.recovery), o.amount])).toEqual([[String(older._id), 30], [String(newer._id), 20]]);
    expect(payout.totalAmount).toBe(0);
  });

  it("never nets a receivable against a payout in another currency or for another tutor", async () => {
    const { student, tutor } = await makeUsers();
    const other = await makeUsers();
    const pkr = await receivable(student, tutor, 20, { currency: "PKR" });
    const theirs = await receivable(other.student, other.tutor, 20);
    await booking(student, tutor); // USD payout for `tutor`
    await createPayoutRequests();
    const payout = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect(payout).toMatchObject({ totalAmount: 50, currency: "USD" });
    expect(payout.recoveryOffsets ?? []).toHaveLength(0);
    expect(await reload(pkr._id)).toMatchObject({ amountRecovered: 0, status: "open" });
    expect(await reload(theirs._id)).toMatchObject({ amountRecovered: 0, status: "open" });
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(0);
  });

  it("ignores cancelled, written-off and fully recovered receivables", async () => {
    const { student, tutor, admin } = await makeUsers();
    const cancelled = await receivable(student, tutor, 10);
    await cancelTutorRecovery({ recoveryId: cancelled._id, actorId: admin._id, reason: "Raised against the wrong booking" });
    const writtenOff = await receivable(student, tutor, 10);
    await writeOffTutorRecovery({ recoveryId: writtenOff._id, actorId: admin._id, reason: "Tutor account closed, absorbing the loss" });
    await booking(student, tutor);
    await createPayoutRequests();
    expect((await TutorPayout.findOne({ tutor: tutor._id }).lean())!.totalAmount).toBe(50);
  });

  it("concurrent payout scans offset a receivable exactly once", async () => {
    const { student, tutor } = await makeUsers();
    const rec = await receivable(student, tutor, 20);
    await Promise.all([booking(student, tutor), booking(student, tutor), booking(student, tutor)]);
    await Promise.all([createPayoutRequests(), createPayoutRequests(), createPayoutRequests()]);

    const payouts = await TutorPayout.find({ tutor: tutor._id }).lean();
    expect(payouts).toHaveLength(1);
    expect(payouts[0]).toMatchObject({ grossAmount: 150, totalAmount: 130, recoveryOffsetTotal: 20 });
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 20, status: "recovered" });
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(1);
  });

  it("two concurrent batches for one tutor can never recover more than is owed", async () => {
    const { student, tutor } = await makeUsers();
    const rec = await receivable(student, tutor, 60);
    const run = async (gross: number) => {
      const session = await mongoose.startSession();
      try {
        let total = 0;
        await session.withTransaction(async () => {
          total = (await applyRecoveryOffsets({ tutorId: tutor._id, currency: "USD", grossAmount: gross, payoutId: new mongoose.Types.ObjectId(), transferRef: `PYOUT-T-${gross}`, session })).total;
        });
        return total;
      } finally { await session.endSession(); }
    };
    const settled = await Promise.allSettled([run(50), run(50)]);
    const recovered = settled.reduce((sum, r) => sum + (r.status === "fulfilled" ? r.value : 0), 0);
    const saved = (await reload(rec._id))!;
    expect(saved.amountRecovered).toBe(recovered);
    expect(saved.amountRecovered).toBeLessThanOrEqual(60);
    expect(saved.amountRecovered + saved.amountWrittenOff).toBeLessThanOrEqual(saved.amountOwed);
    for (const r of settled) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(RecoveryError);
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(settled.filter((r) => r.status === "fulfilled" && r.value > 0).length);
  });

  it("restores the receivable when the batch fails, idempotently, and re-nets on the retry batch", async () => {
    const { student, tutor, admin } = await makeUsers();
    const rec = await receivable(student, tutor, 20);
    const b = await booking(student, tutor);
    await createPayoutRequests();
    const payout = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 20, status: "recovered" });

    await markPayoutFailed({ transferRef: payout.transferRef, adminId: admin.id, adminNote: "Bank rejected the transfer" });
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 0, status: "open" });
    const failed = (await TutorPayout.findById(payout._id).lean())!;
    expect(failed.state).toBe("failed");
    expect(failed.recoveryOffsets![0].reversedAt).toBeTruthy();
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(1); // append-only
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset_reversed" })).toBe(1);

    // Reversing again (retry / duplicate call) changes nothing.
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => { expect(await reverseRecoveryOffsets(failed as any, session)).toBe(0); });
    } finally { await session.endSession(); }
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 0, status: "open" });
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset_reversed" })).toBe(1);

    // The booking is pending again; the next batch nets the receivable once more.
    expect((await Booking.findById(b._id))?.payoutStatus).toBe("pending");
    await createPayoutRequests();
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 20, status: "recovered" });
  });

  it("restores a partially recovered receivable to partially_recovered", async () => {
    const { student, tutor, admin } = await makeUsers();
    const rec = await receivable(student, tutor, 70);
    await booking(student, tutor);
    await createPayoutRequests(); // zero net: auto-completed, 50 recovered
    const first = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect(first.state).toBe("completed");
    await booking(student, tutor);
    await createPayoutRequests(); // offsets the remaining 20, net 30: normal flow
    const second = (await TutorPayout.findOne({ tutor: tutor._id, _id: { $ne: first._id } }).lean())!;
    expect(second).toMatchObject({ state: "requested", totalAmount: 30, recoveryOffsetTotal: 20 });
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 70, status: "recovered" });
    await markPayoutFailed({ transferRef: second.transferRef, adminId: admin.id, adminNote: "Wrong account details" });
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 50, status: "partially_recovered" });
  });
});

describe("receivable raised while the payout batch is still processing (pending_batch)", () => {
  /** A real batch in `requested` state holding one booking, then a refund receivable for that booking. */
  async function processingWithReceivable() {
    const { student, tutor, admin } = await makeUsers();
    const b = await booking(student, tutor);
    await createPayoutRequests();
    const batch = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect((await Booking.findById(b._id))?.payoutStatus).toBe("processing");
    const { recovery } = await createTutorRecovery({ bookingId: b._id, source: "refund_request", sourceId: new mongoose.Types.ObjectId(), amountOwed: 60 });
    const admin2 = await User.create({ name: "F2", email: `pb2-${Date.now()}-${++n}@test.com`, password: "password123", role: "admin", adminRole: "finance" });
    return { student, tutor, admin, admin2, b, batch, recovery };
  }

  it("is created as pending_batch and is not netted by a concurrent payout scan", async () => {
    const { student, tutor, recovery } = await processingWithReceivable();
    expect(recovery.status).toBe("pending_batch");
    await Promise.all([booking(student, tutor), booking(student, tutor)]);
    await Promise.all([createPayoutRequests(), createPayoutRequests()]);
    const second = (await TutorPayout.findOne({ tutor: tutor._id, state: "requested", grossAmount: { $exists: false } }).sort({ requestedAt: -1 }).lean())!;
    expect(await TutorPayout.countDocuments({ tutor: tutor._id })).toBe(2);
    expect(second.totalAmount).toBe(100); // nothing netted
    expect(await reload(recovery._id)).toMatchObject({ status: "pending_batch", amountRecovered: 0 });
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(0);
  });

  it("becomes open when the batch completes (idempotent) and is netted from the next payout", async () => {
    const { student, tutor, admin, admin2, batch, recovery } = await processingWithReceivable();
    await initiatePayoutTransfer({ transferRef: batch.transferRef, adminId: admin.id, settlementReference: "BANK-TXN-0001" });
    await markPayoutComplete({ transferRef: batch.transferRef, adminId: admin2.id, settlementReference: "BANK-TXN-0001", evidenceRef: "STATEMENT-LINE-1" });
    expect(await reload(recovery._id)).toMatchObject({ status: "open", amountRecovered: 0, revision: 1 });
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_activated" })).toBe(1);

    // Activating again (retry / duplicate) changes nothing.
    const session = await mongoose.startSession();
    try { await session.withTransaction(async () => { expect(await activatePendingRecoveries([recovery.booking], session)).toBe(0); }); } finally { await session.endSession(); }
    expect(await reload(recovery._id)).toMatchObject({ status: "open", revision: 1 });

    await booking(student, tutor);
    await createPayoutRequests();
    expect(await reload(recovery._id)).toMatchObject({ status: "partially_recovered", amountRecovered: 50 }); // gross 50 < owed 60
  });

  it("is cancelled automatically (audited, payout held again) when the batch fails: no double charge", async () => {
    const { student, tutor, admin, b, batch, recovery } = await processingWithReceivable();
    await markPayoutFailed({ transferRef: batch.transferRef, adminId: admin.id, adminNote: "Bank rejected the transfer" });
    expect(await reload(recovery._id)).toMatchObject({ status: "cancelled", amountRecovered: 0 });
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_cancelled", targetId: String(recovery._id) })).toBe(1);
    expect((await Booking.findById(b._id))?.payoutStatus).toBe("held");

    // The tutor's later payouts are not reduced by the cancelled receivable.
    await booking(student, tutor);
    await createPayoutRequests();
    const next = (await TutorPayout.findOne({ tutor: tutor._id, state: "requested" }).lean())!;
    expect(next).toMatchObject({ totalAmount: 50 });
    expect(next.recoveryOffsets ?? []).toHaveLength(0);
    await expect(markPayoutFailed({ transferRef: batch.transferRef, adminId: admin.id, adminNote: "Failing it again" })).rejects.toMatchObject({ code: "PAYOUT_NOT_FAILABLE" });
  });

  it("activates exactly once under concurrency", async () => {
    const { recovery } = await processingWithReceivable();
    const runOne = async () => {
      const session = await mongoose.startSession();
      try { let n = 0; await session.withTransaction(async () => { n = await activatePendingRecoveries([recovery.booking], session); }); return n; } finally { await session.endSession(); }
    };
    const results = await Promise.all([runOne(), runOne(), runOne()]);
    expect(results.reduce((a, c) => a + c, 0)).toBe(1);
    expect(await reload(recovery._id)).toMatchObject({ status: "open", revision: 1 });
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_activated" })).toBe(1);
  });

  it("cannot be written off, is not stale, and shows as 'pending confirmation' (nothing owed yet) to the tutor", async () => {
    const { tutor, admin, recovery } = await processingWithReceivable();
    await expect(writeOffTutorRecovery({ recoveryId: recovery._id, actorId: admin._id, reason: "Trying to absorb it early" })).rejects.toMatchObject({ code: "RECOVERY_NOT_WRITABLE_OFF" });
    await TutorRecovery.collection.updateOne({ _id: recovery._id }, { $set: { lastProgressAt: new Date(Date.now() - 200 * 86400000) } });
    expect((await listTutorRecoveries({ page: 1, limit: 10, stale: true })).items).toHaveLength(0);
    const list = await listTutorRecoveries({ page: 1, limit: 10 });
    expect(list.counts).toMatchObject({ pending_batch: 1 });
    expect((list.items[0] as any).staleRecovery).toBe(false);
    const mine = await listMyRecoveries(tutor._id);
    expect(mine.items[0]).toMatchObject({ status: "pending_confirmation", outstanding: 0, amountPendingConfirmation: 60 });
    expect(mine.outstandingByCurrency).toEqual({});
    expect(mine.pendingConfirmationByCurrency).toEqual({ USD: 60 });
    // Admin may still cancel a receivable raised in error before the batch settles.
    expect(await cancelTutorRecovery({ recoveryId: recovery._id, actorId: admin._id, reason: "Raised against the wrong booking" })).toMatchObject({ status: "cancelled" });
  });
});

describe("zero-net batches complete automatically", () => {
  it("completes a fully offset batch with the system actor, writes ledger/audit, notifies the tutor once; net > 0 keeps the normal flow", async () => {
    const { student, tutor } = await makeUsers();
    const rec = await receivable(student, tutor, 50);
    const b = await booking(student, tutor);
    await createPayoutRequests();

    const payout = (await TutorPayout.findOne({ tutor: tutor._id }).lean())!;
    expect(payout).toMatchObject({ state: "completed", totalAmount: 0, grossAmount: 50, recoveryOffsetTotal: 50, autoCompleted: true });
    expect(payout.completedAt).toBeTruthy();
    expect(payout.initiatedBy).toBeUndefined();
    expect(payout.actionedBy).toBeUndefined();
    expect(await Booking.findById(b._id)).toMatchObject({ payoutStatus: "paid", payoutSettlementMethod: "recovery_offset", payoutSettlementReference: payout.transferRef });
    expect(await reload(rec._id)).toMatchObject({ status: "recovered", amountRecovered: 50 });
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(1);
    expect(await PaymentLedger.findById(payout.ledgerEntry).lean()).toMatchObject({ eventType: "payout.completed", status: "succeeded", settlementStatus: "settled", tutorPayable: 0 });
    expect(await AuditLog.countDocuments({ action: "payout_auto_completed_by_recovery", targetId: payout.transferRef })).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(String(tutor._id), "payout.applied_to_balance", expect.objectContaining({ relatedEntityId: payout.transferRef }));

    // Nothing left to scan: a rerun creates nothing and notifies nobody.
    await createPayoutRequests();
    expect(await TutorPayout.countDocuments({ tutor: tutor._id })).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);

    // A completed zero batch cannot be failed (offsets are final).
    const admin = await User.create({ name: "F", email: `z-${Date.now()}@test.com`, password: "password123", role: "admin", adminRole: "finance" });
    await expect(markPayoutFailed({ transferRef: payout.transferRef, adminId: admin.id, adminNote: "Trying to fail it" })).rejects.toMatchObject({ code: "PAYOUT_NOT_FAILABLE" });
  });

  it("concurrent scans complete and notify exactly once", async () => {
    const { student, tutor } = await makeUsers();
    await receivable(student, tutor, 50);
    await booking(student, tutor);
    await Promise.all([createPayoutRequests(), createPayoutRequests(), createPayoutRequests()]);
    expect(await TutorPayout.countDocuments({ tutor: tutor._id, state: "completed" })).toBe(1);
    expect(await PaymentLedger.countDocuments({ eventType: "payout.recovery_offset" })).toBe(1);
    expect(await AuditLog.countDocuments({ action: "payout_auto_completed_by_recovery" })).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("net > 0 is unchanged: requested, no notification", async () => {
    const { student, tutor } = await makeUsers();
    await receivable(student, tutor, 20);
    await booking(student, tutor);
    await createPayoutRequests();
    expect(await TutorPayout.findOne({ tutor: tutor._id }).lean()).toMatchObject({ state: "requested", totalAmount: 30 });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("minimum payout threshold is checked on the gross amount, before offsets", () => {
  it("batches a tutor whose gross clears the minimum even if offsets zero it; defers one below the minimum without touching receivables", async () => {
    const { student, tutor } = await makeUsers();
    const rec = await receivable(student, tutor, 3000, { currency: "PKR" });
    await booking(student, tutor, { currency: "PKR", tutorPayout: 2000, studentTotal: 2000 }); // below the PKR 2500 minimum
    expect((await createPayoutRequests()).skippedBelowThreshold).toBe(1);
    expect(await TutorPayout.countDocuments()).toBe(0);
    expect(await reload(rec._id)).toMatchObject({ amountRecovered: 0, status: "open" });

    await booking(student, tutor, { currency: "PKR", tutorPayout: 2600, studentTotal: 2600 }); // gross now 4600 >= 2500
    await createPayoutRequests();
    expect(await TutorPayout.findOne({ tutor: tutor._id }).lean()).toMatchObject({ grossAmount: 4600, recoveryOffsetTotal: 3000, totalAmount: 1600, state: "requested" });

    // Gross 2600 (>= minimum) against a larger receivable: batched, net 0, auto-completed.
    const other = await makeUsers();
    await receivable(other.student, other.tutor, 5000, { currency: "PKR" });
    await booking(other.student, other.tutor, { currency: "PKR", tutorPayout: 2600, studentTotal: 2600 });
    await createPayoutRequests();
    expect(await TutorPayout.findOne({ tutor: other.tutor._id }).lean()).toMatchObject({ grossAmount: 2600, totalAmount: 0, state: "completed" });
  });
});

describe("write-off and cancel", () => {
  it("writes off the unrecovered balance with a reason, a ledger row and an audit log", async () => {
    const { student, tutor, admin } = await makeUsers();
    const rec = await receivable(student, tutor, 80);
    await booking(student, tutor);
    await createPayoutRequests(); // zero net -> completed; 50 recovered, 30 outstanding

    // Defence in depth: an unsettled batch that still holds an offset blocks the write-off.
    const inflight = await TutorPayout.create({ transferRef: "PYOUT-INFLIGHT-TEST", tutor: tutor._id, bookings: [], currency: "USD", totalAmount: 5, state: "requested", requestedAt: new Date(),
      recoveryOffsets: [{ recovery: rec._id, amount: 5, appliedAt: new Date() }] });
    await expect(writeOffTutorRecovery({ recoveryId: rec._id, actorId: admin._id, reason: "Tutor left the platform; absorbing" })).rejects.toMatchObject({ code: "RECOVERY_OFFSET_IN_FLIGHT" });
    await TutorPayout.updateOne({ _id: inflight._id }, { $set: { state: "completed" } });

    await expect(writeOffTutorRecovery({ recoveryId: rec._id, actorId: admin._id, reason: "short" })).rejects.toMatchObject({ code: "REASON_REQUIRED", statusCode: 400 });
    await expect(writeOffTutorRecovery({ recoveryId: rec._id, actorId: admin._id, reason: "" })).rejects.toMatchObject({ code: "REASON_REQUIRED" });

    const done = await writeOffTutorRecovery({ recoveryId: rec._id, actorId: admin._id, actorName: "Finance", reason: "Tutor left the platform; absorbing" });
    expect(done).toMatchObject({ status: "written_off", amountRecovered: 50, amountWrittenOff: 30, writeOffReason: "Tutor left the platform; absorbing" });
    const rows = await PaymentLedger.find({ eventType: "platform.absorbed_loss" }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ grossAmount: 30, platformNet: -30, currency: "USD" });
    const audit = await AuditLog.findOne({ action: "tutor_recovery_written_off" }).lean();
    expect(audit?.metadata).toMatchObject({ amountAbsorbed: 30, reason: "Tutor left the platform; absorbing" });
    expect(audit?.actorId).toBe(String(admin._id));

    // Terminal: cannot be written off twice or cancelled.
    await expect(writeOffTutorRecovery({ recoveryId: rec._id, actorId: admin._id, reason: "Trying to write off again" })).rejects.toMatchObject({ code: "RECOVERY_NOT_WRITABLE_OFF" });
    await expect(cancelTutorRecovery({ recoveryId: rec._id, actorId: admin._id, reason: "Trying to cancel afterwards" })).rejects.toMatchObject({ code: "RECOVERY_NOT_CANCELLABLE" });
    expect(await PaymentLedger.countDocuments({ eventType: "platform.absorbed_loss" })).toBe(1);
  });

  it("cancels only an untouched receivable and only with a reason", async () => {
    const { student, tutor, admin } = await makeUsers();
    const fresh = await receivable(student, tutor, 20);
    await expect(cancelTutorRecovery({ recoveryId: fresh._id, actorId: admin._id, reason: "no" })).rejects.toMatchObject({ code: "REASON_REQUIRED" });
    const cancelled = await cancelTutorRecovery({ recoveryId: fresh._id, actorId: admin._id, reason: "Refund was raised against the wrong booking" });
    expect(cancelled).toMatchObject({ status: "cancelled", cancelReason: "Refund was raised against the wrong booking" });
    expect(await AuditLog.countDocuments({ action: "tutor_recovery_cancelled" })).toBe(1);
    await expect(cancelTutorRecovery({ recoveryId: fresh._id, actorId: admin._id, reason: "Cancelling a second time" })).rejects.toMatchObject({ code: "RECOVERY_NOT_CANCELLABLE" });

    const touched = await receivable(student, tutor, 80);
    await booking(student, tutor);
    await createPayoutRequests();
    await expect(cancelTutorRecovery({ recoveryId: touched._id, actorId: admin._id, reason: "Cancel after recovery began" })).rejects.toMatchObject({ code: "RECOVERY_NOT_CANCELLABLE" });
    expect(await reload(touched._id)).toMatchObject({ status: "partially_recovered" });
  });
});

describe("stale receivable visibility", () => {
  it("flags live receivables with no progress for 90+ days and nothing else", async () => {
    const { student, tutor } = await makeUsers();
    const stale = await receivable(student, tutor, 10);
    const fresh = await receivable(student, tutor, 10);
    await TutorRecovery.collection.updateOne({ _id: stale._id }, { $set: { lastProgressAt: new Date(Date.now() - 100 * 86400000) } });
    const all = await listTutorRecoveries({ page: 1, limit: 50 });
    const byId = new Map(all.items.map((i: any) => [String(i._id), i]));
    expect(byId.get(String(stale._id))).toMatchObject({ staleRecovery: true, outstanding: 10 });
    expect(byId.get(String(fresh._id))).toMatchObject({ staleRecovery: false });
    const onlyStale = await listTutorRecoveries({ page: 1, limit: 50, stale: true });
    expect(onlyStale.items.map((i: any) => String(i._id))).toEqual([String(stale._id)]);
    // The read does not mutate anything (no automatic write-off).
    expect(await reload(stale._id)).toMatchObject({ status: "open", amountWrittenOff: 0 });
  });
});
