/**
 * Phase 4 of docs/MONEY_PRECISION_PLAN.md: idempotent, dry-run-default backfill + read-only reconciliation.
 * Runs ONLY against the in-memory test database.
 */
import mongoose from "mongoose";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import RefundRequest from "../models/RefundRequest.model";
import TutorRecovery from "../models/TutorRecovery.model";
import PaymentCheckoutIntent from "../models/PaymentCheckoutIntent.model";
import MigrationLedger from "../models/MigrationLedger.model";
import { BACKFILL_NAME, reconcileMoneyMinor, runMoneyMinorBackfill } from "../services/moneyMinorUnits.service";

const oid = () => new mongoose.Types.ObjectId();
const rawGet = (m: mongoose.Model<any>, id: unknown) => m.collection.findOne({ _id: id } as any) as Promise<any>;
const snapshot = async () => JSON.stringify({
  b: await Booking.collection.find({}).sort({ _id: 1 }).toArray(),
  l: await PaymentLedger.collection.find({}).sort({ _id: 1 }).toArray(),
  r: await TutorRecovery.collection.find({}).sort({ _id: 1 }).toArray(),
});

async function seed() {
  const ids: Record<string, any> = {};
  const bk = (over: any) => ({ _id: oid(), student: oid(), tutor: oid(), feeConfig: {}, status: "upcoming", teachingMode: "online", schedule: "x", finalAgreedRate: 1, pricingUnit: "hour", sessionCount: 1, studentFee: 0, tutorFee: 1, platformFee: 1, tax: 0, subtotal: 10, studentTotal: 10, tutorNet: 9, tutorPayout: 9, amount: 10, ...over });
  const usd = bk({ currency: "USD", amount: 100.1, subtotal: 100.1, studentTotal: 100.1 });
  const pkr = bk({ currency: "PKR", amount: 5000.5, subtotal: 5000.5, studentTotal: 5000.5 });
  const jpy = bk({ currency: "JPY", amount: 1500, subtotal: 1500, studentTotal: 1500 });
  const excess = bk({ currency: "USD", amount: 10.005 });
  const conflict = bk({ currency: "USD", amount: 20, amountMinor: 9999 });
  const done = bk({ currency: "USD", amount: 30, amountMinor: 3000 });
  await Booking.collection.insertMany([usd, pkr, jpy, excess, conflict, done]);
  Object.assign(ids, { usd: usd._id, pkr: pkr._id, jpy: jpy._id, excess: excess._id, conflict: conflict._id, done: done._id });
  const led = { _id: oid(), provider: "p", providerTransactionId: "t", eventType: "payout.completed", status: "succeeded", currency: "USD", grossAmount: 50, platformNet: -2.5, refundAmount: 0, createdAt: new Date(), updatedAt: new Date() };
  await PaymentLedger.collection.insertOne(led);
  const rec = { _id: oid(), tutor: oid(), booking: oid(), source: "manual", sourceId: oid(), currency: "USD", amountOwed: 20.2, amountRecovered: 5.05, amountWrittenOff: 0, status: "open", revision: 0, lastProgressAt: new Date(), history: [{ at: new Date(), action: "created", amount: 20.2 }, { at: new Date(), action: "offset_applied", amount: 5.05 }] };
  await TutorRecovery.collection.insertOne(rec);
  const rr = { _id: oid(), student: oid(), booking: oid(), tutor: oid(), amount: 33.3, reason: "other", status: "pending" };
  await RefundRequest.collection.insertOne(rr);
  const intent = { _id: `basket-${oid()}`, provider: "p", amount: 12.5, currency: "USD", state: "prepared" };
  await PaymentCheckoutIntent.collection.insertOne(intent as any);
  Object.assign(ids, { led: led._id, rec: rec._id, rr: rr._id, intent: intent._id });
  return ids;
}

describe("money minor-units backfill", () => {
  it("dry-run (default) changes no money document, records a planned ledger row, and reports excess precision + conflicts", async () => {
    await seed();
    const before = await snapshot();
    const res = await runMoneyMinorBackfill();
    expect(res.applied).toBe(false);
    expect(await snapshot()).toBe(before);
    expect(res.perModel.Booking.docsToUpdate).toBeGreaterThan(0);
    expect(res.perModel.Booking.docsUpdated).toBe(0);
    expect(res.excessPrecision.map((i) => [i.model, i.field, i.decimal])).toEqual([["Booking", "amount", 10.005]]);
    expect(res.conflicts.map((i) => [i.model, i.field, i.minor])).toEqual([["Booking", "amount", 9999]]);
    const rows = await MigrationLedger.find({ name: BACKFILL_NAME }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("planned");
    expect(rows[0].modified).toBe(0);
    expect((rows[0].report as any).excessPrecisionCount).toBe(1);
  });

  it("--apply fills minor fields, never touches decimals, never overwrites or converts imprecise values; second run is a no-op", async () => {
    const ids = await seed();
    const decimalsBefore = await Promise.all([ids.usd, ids.pkr, ids.excess, ids.conflict].map(async (id) => { const d = await rawGet(Booking, id); return [d.amount, d.subtotal, d.tax, d.studentTotal]; }));
    const res = await runMoneyMinorBackfill({ apply: true, batchSize: 2 });
    expect(res.applied).toBe(true);
    expect(res.completed).toBe(true);

    expect(await rawGet(Booking, ids.usd)).toMatchObject({ amount: 100.1, amountMinor: 10010, taxMinor: 0, studentTotalMinor: 10010, tutorPayoutMinor: 900 });
    expect(await rawGet(Booking, ids.pkr)).toMatchObject({ amount: 5000.5, amountMinor: 500050 });
    expect(await rawGet(Booking, ids.jpy)).toMatchObject({ amount: 1500, amountMinor: 1500 }); // exponent 0
    expect((await rawGet(Booking, ids.excess)).amountMinor).toBeUndefined(); // 10.005: not converted
    expect((await rawGet(Booking, ids.excess)).amount).toBe(10.005);
    expect((await rawGet(Booking, ids.excess)).subtotalMinor).toBe(1000); // other clean fields of the same doc still filled
    expect((await rawGet(Booking, ids.conflict)).amountMinor).toBe(9999); // not overwritten
    expect((await rawGet(Booking, ids.done)).amountMinor).toBe(3000);
    expect(await rawGet(PaymentLedger, ids.led)).toMatchObject({ grossAmountMinor: 5000, platformNetMinor: -250, refundAmountMinor: 0 });
    expect(await rawGet(TutorRecovery, ids.rec)).toMatchObject({ amountOwedMinor: 2020, amountRecoveredMinor: 505, history: [{ amount: 20.2, amountMinor: 2020 }, { amount: 5.05, amountMinor: 505 }] });
    expect(await rawGet(RefundRequest, ids.rr)).toMatchObject({ amount: 33.3, amountMinor: 3330 });
    expect(await rawGet(PaymentCheckoutIntent, ids.intent)).toMatchObject({ amountMinor: 1250 });
    const decimalsAfter = await Promise.all([ids.usd, ids.pkr, ids.excess, ids.conflict].map(async (id) => { const d = await rawGet(Booking, id); return [d.amount, d.subtotal, d.tax, d.studentTotal]; }));
    expect(decimalsAfter).toEqual(decimalsBefore);

    const afterFirst = await snapshot();
    const second = await runMoneyMinorBackfill({ apply: true });
    expect(await snapshot()).toBe(afterFirst);
    expect(Object.values(second.perModel).reduce((s, m) => s + m.docsUpdated + m.fieldsToSet, 0)).toBe(0);
    const rows = await MigrationLedger.find({ name: BACKFILL_NAME }).sort({ createdAt: 1 }).lean();
    expect(rows.map((r) => r.status)).toEqual(["applied", "applied"]);
    expect(rows[0].modified).toBeGreaterThan(0);
  });

  it("resumes from an explicit cursor and supports --only", async () => {
    const ids = await seed();
    const only = await runMoneyMinorBackfill({ apply: true, only: ["PaymentLedger"] });
    expect(Object.keys(only.perModel)).toEqual(["PaymentLedger"]);
    expect((await rawGet(Booking, ids.usd)).amountMinor).toBeUndefined();
    const cursor = await runMoneyMinorBackfill({ apply: true, only: ["Booking"], cursors: { Booking: String(ids.usd) } });
    // Only Bookings with _id > cursor are visited; ids are monotonic in seed order so usd itself is skipped.
    expect((await rawGet(Booking, ids.usd)).amountMinor).toBeUndefined();
    expect((await rawGet(Booking, ids.pkr)).amountMinor).toBe(500050);
    expect(cursor.perModel.Booking.scanned).toBe(5);
    await expect(runMoneyMinorBackfill({ only: ["Nope"] })).rejects.toThrow(/Unknown model/);
  });

  it("records a failed ledger row with resumable cursors when the run errors", async () => {
    await seed();
    const spy = jest.spyOn(PaymentLedger.collection, "find").mockImplementation((() => { throw new Error("db down"); }) as any);
    await expect(runMoneyMinorBackfill({ apply: true, batchSize: 1 })).rejects.toThrow("db down");
    spy.mockRestore();
    const row: any = await MigrationLedger.findOne({ name: BACKFILL_NAME, status: "failed" }).lean();
    expect(row.error).toBe("db down");
    expect(row.report.done).toEqual(["Booking"]); // PaymentLedger was the model that failed
    expect(row.report.completed).toBe(false);
    const resumed = await runMoneyMinorBackfill({ apply: true, resume: true });
    expect(resumed.completed).toBe(true);
    expect(resumed.perModel.Booking).toBeUndefined(); // already done in the failed run: skipped
    expect(resumed.perModel.PaymentLedger.docsUpdated).toBe(1);
  });
});

describe("money minor-units reconciliation (read-only)", () => {
  it("is OK per currency after a clean backfill, flags coverage gaps, and detects a disagreeing minor", async () => {
    const ids = await seed();
    await Booking.collection.deleteMany({ _id: { $in: [ids.excess, ids.conflict] } });
    const pre = await reconcileMoneyMinor({ only: ["Booking"] });
    expect(pre.incomplete).toBeGreaterThan(0); // not backfilled yet
    await runMoneyMinorBackfill({ apply: true });

    const before = await snapshot();
    const rec = await reconcileMoneyMinor();
    expect(await snapshot()).toBe(before); // read-only
    expect(rec.allOk).toBe(true);
    const usdAmount = rec.rows.find((r) => r.model === "Booking" && r.field === "amount" && r.currency === "USD")!;
    expect(usdAmount).toMatchObject({ docs: 2, withMinor: 2, missingMinor: 0, sumDecimalAsMinor: 13010, sumMinor: 13010, diffMinor: 0, ok: true });
    expect(rec.rows.find((r) => r.model === "Booking" && r.field === "amount" && r.currency === "PKR")).toMatchObject({ sumMinor: 500050, ok: true });
    expect(rec.rows.find((r) => r.model === "Booking" && r.field === "amount" && r.currency === "JPY")).toMatchObject({ sumMinor: 1500, ok: true });
    expect(rec.rows.find((r) => r.model === "TutorRecovery" && r.field === "history.amount")).toMatchObject({ sumMinor: 2525, ok: true });
    expect(rec.rows.find((r) => r.model === "RefundRequest")).toMatchObject({ currency: "(NONE: EXP 2)", sumMinor: 3330, ok: true });

    await Booking.collection.updateOne({ _id: ids.usd }, { $set: { amountMinor: 1 } });
    const bad = await reconcileMoneyMinor({ only: ["Booking"] });
    expect(bad.allOk).toBe(false);
    expect(bad.rows.find((r) => r.field === "amount" && r.currency === "USD")).toMatchObject({ ok: false, diffMinor: 1 - 10010 });
  });
});
