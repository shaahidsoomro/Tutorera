/**
 * Phase 3 of docs/MONEY_PRECISION_PLAN.md: dual-write of `*Minor` integers next to the
 * decimal amounts, on document and query-update paths, with a never-throwing guard.
 */
import mongoose from "mongoose";
import { jest } from "@jest/globals";
import logger from "../config/logger";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import TutorPayout from "../models/TutorPayout.model";
import RefundRequest from "../models/RefundRequest.model";
import TutorRecovery from "../models/TutorRecovery.model";
import { decideMinor } from "../models/plugins/minorUnitsDualWrite";

const oid = () => new mongoose.Types.ObjectId();
const raw = (m: mongoose.Model<any>, id: unknown) => m.collection.findOne({ _id: id } as any) as Promise<any>;

const bookingBase = (over: Record<string, unknown> = {}) => ({
  student: oid(), tutor: oid(), teachingMode: "online", schedule: "Mon", feeConfig: { v: 1 },
  currency: "USD", amount: 100.1, finalAgreedRate: 100.1, subtotal: 100.1, studentFee: 0, tutorFee: 12.34, tax: 0.3,
  studentTotal: 100.4, tutorNet: 87.76, platformFee: 12.34, tutorPayout: 87.76, ...over,
});

let warn: ReturnType<typeof jest.spyOn>;
beforeEach(() => { warn = jest.spyOn(logger, "warn").mockImplementation((() => undefined) as any); });
afterEach(() => warn.mockRestore());

describe("decideMinor guard", () => {
  it("writes exact minor units and stays silent for clean decimals", () => {
    expect(decideMinor({ model: "M", field: "f" }, 12.34, "USD")).toEqual({ write: true, minor: 1234 });
    expect(warn).not.toHaveBeenCalled();
  });
  it("logs but still writes for float noise (fromMinor(minor) !== decimal)", () => {
    expect(decideMinor({ model: "M", field: "f" }, 0.1 + 0.2, "USD")).toEqual({ write: true, minor: 30 });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ field: "f" }), expect.stringContaining("money.minor.mismatch"));
  });
  it("logs and refuses to write when the decimal has more precision than the currency", () => {
    expect(decideMinor({ model: "M", field: "f" }, 10.005, "USD")).toEqual({ write: false });
    expect(decideMinor({ model: "M", field: "f" }, NaN, "USD")).toEqual({ write: false });
    expect(decideMinor({ model: "M", field: "f" }, 1e15, "USD")).toEqual({ write: false });
    expect(warn).toHaveBeenCalledTimes(3);
  });
  it("never throws", () => {
    expect(() => decideMinor({ model: "M", field: "f" }, Symbol("x") as any, "USD")).not.toThrow();
    expect(() => decideMinor({ model: "M", field: "f" }, 5, { bad: true } as any)).not.toThrow();
  });
});

describe("document dual-write", () => {
  it("Booking.create writes minor siblings (USD 2dp and PKR 2dp storage) without changing decimals", async () => {
    const b = await Booking.create(bookingBase());
    const r = await raw(Booking, b._id);
    expect(r).toMatchObject({ amount: 100.1, amountMinor: 10010, tutorFeeMinor: 1234, taxMinor: 30, studentTotalMinor: 10040, tutorPayoutMinor: 8776, studentFeeMinor: 0 });
    const p = await Booking.create(bookingBase({ currency: "PKR", amount: 5000.5, subtotal: 5000.5, studentTotal: 5000.5 }));
    expect(await raw(Booking, p._id)).toMatchObject({ amount: 5000.5, amountMinor: 500050 });
  });

  it("Booking.insertMany and array create also dual-write", async () => {
    const [a] = await Booking.insertMany([bookingBase({ amount: 1.005, currency: "USD" })]);
    expect((await raw(Booking, a._id)).amountMinor).toBeUndefined(); // 1.005 has 3dp -> left absent, not rounded
    const [b] = await Booking.create([bookingBase({ amount: 7.77 })]);
    expect((await raw(Booking, b._id)).amountMinor).toBe(777);
  });

  it("re-derives on save when a decimal changes, and leaves untouched fields alone", async () => {
    const b = await Booking.create(bookingBase());
    const doc = await Booking.findById(b._id);
    doc!.tax = 1.25;
    await doc!.save();
    expect(await raw(Booking, b._id)).toMatchObject({ tax: 1.25, taxMinor: 125, amountMinor: 10010 });
  });

  it("does not write a rounded minor for a decimal with excess precision, and logs it", async () => {
    const b = await Booking.create(bookingBase({ tax: 0.335 }));
    const r = await raw(Booking, b._id);
    expect(r.tax).toBe(0.335);
    expect(r.taxMinor).toBeUndefined();
    expect(r.amountMinor).toBe(10010);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ model: "Booking", field: "tax" }), expect.stringContaining("precision_loss"));
  });

  it("PaymentLedger writes negative platformNet and zero values", async () => {
    const l = await PaymentLedger.create({ provider: "p", providerTransactionId: "t1", eventType: "payment.succeeded", status: "succeeded", currency: "USD", grossAmount: 50, studentPayment: 50, platformNet: -2.5 });
    expect(await raw(PaymentLedger, l._id)).toMatchObject({ grossAmountMinor: 5000, studentPaymentMinor: 5000, platformNetMinor: -250, refundAmountMinor: 0, gatewayFeeMinor: 0 });
  });

  it("RefundRequest and TutorRecovery (incl. history) and TutorPayout (incl. offsets)", async () => {
    const rr = await RefundRequest.create({ student: oid(), booking: oid(), tutor: oid(), amount: 33.3, reason: "other" });
    expect((await raw(RefundRequest, rr._id)).amountMinor).toBe(3330);
    // RefundRequest has no currency: exponent defaults to 2.
    const rec = await TutorRecovery.create({ tutor: oid(), booking: oid(), source: "manual", sourceId: oid(), currency: "USD", amountOwed: 20.2, lastProgressAt: new Date(), history: [{ at: new Date(), action: "created", amount: 20.2 }] });
    expect(await raw(TutorRecovery, rec._id)).toMatchObject({ amountOwedMinor: 2020, amountRecoveredMinor: 0, amountWrittenOffMinor: 0, history: [{ amount: 20.2, amountMinor: 2020 }] });
    const po = await TutorPayout.create({ transferRef: `PYOUT-${oid()}`, tutor: oid(), currency: "USD", totalAmount: 30.1, grossAmount: 50.1, recoveryOffsetTotal: 20, requestedAt: new Date(), recoveryOffsets: [{ recovery: rec._id, amount: 20, appliedAt: new Date() }] });
    expect(await raw(TutorPayout, po._id)).toMatchObject({ totalAmountMinor: 3010, grossAmountMinor: 5010, recoveryOffsetTotalMinor: 2000, recoveryOffsets: [{ amount: 20, amountMinor: 2000 }] });
  });
});

describe("query-update dual-write", () => {
  it("findOneAndUpdate $setOnInsert upsert (ledger pattern) writes minor using the inserted currency", async () => {
    const eventId = `ev-${oid()}`;
    const doc = await PaymentLedger.findOneAndUpdate(
      { provider: "external_refund", providerEventId: eventId },
      { $setOnInsert: { provider: "external_refund", providerEventId: eventId, providerTransactionId: "x", eventType: "payment.refunded", status: "refunded", currency: "PKR", grossAmount: 1500.75, refundAmount: 1500.75 } },
      { upsert: true, new: true }
    );
    expect(await raw(PaymentLedger, doc!._id)).toMatchObject({ grossAmount: 1500.75, grossAmountMinor: 150075, refundAmountMinor: 150075 });
  });

  it("$set on TutorRecovery resolves currency from the stored doc and mirrors minor; pushes history minor", async () => {
    const rec = await TutorRecovery.create({ tutor: oid(), booking: oid(), source: "manual", sourceId: oid(), currency: "JPY", amountOwed: 1000, lastProgressAt: new Date() });
    await TutorRecovery.findOneAndUpdate(
      { _id: rec._id, revision: 0 },
      { $set: { amountRecovered: 400 }, $inc: { revision: 1 }, $push: { history: { at: new Date(), action: "offset_applied", amount: 400 } } },
      { returnDocument: "after" }
    );
    const r = await raw(TutorRecovery, rec._id);
    expect(r.amountRecovered).toBe(400);
    expect(r.amountRecoveredMinor).toBe(400); // JPY exponent 0
    expect(r.amountOwedMinor).toBe(1000);
    expect(r.history[0].amountMinor).toBe(400);
    expect(r.revision).toBe(1);
  });

  it("updateOne $set with explicit currency; bare keys; and stale minor is unset when decimal is imprecise", async () => {
    const l = await PaymentLedger.create({ provider: "p", providerTransactionId: "t2", eventType: "payment.succeeded", status: "succeeded", currency: "USD", grossAmount: 10 });
    await PaymentLedger.updateOne({ _id: l._id }, { $set: { grossAmount: 11.11 } });
    expect(await raw(PaymentLedger, l._id)).toMatchObject({ grossAmount: 11.11, grossAmountMinor: 1111 });
    await PaymentLedger.updateOne({ _id: l._id }, { grossAmount: 12.5 } as any);
    expect(await raw(PaymentLedger, l._id)).toMatchObject({ grossAmount: 12.5, grossAmountMinor: 1250 });
    await PaymentLedger.updateOne({ _id: l._id }, { $set: { grossAmount: 12.345 } });
    const r = await raw(PaymentLedger, l._id);
    expect(r.grossAmount).toBe(12.345);
    expect(r.grossAmountMinor).toBeUndefined();
  });

  it("status-only updates are untouched and cause no extra reads or writes of minor fields", async () => {
    const l = await PaymentLedger.create({ provider: "p", providerTransactionId: "t3", eventType: "payment.succeeded", status: "pending", currency: "USD", grossAmount: 9.99 });
    await PaymentLedger.updateOne({ _id: l._id }, { $set: { settlementStatus: "exception" } });
    expect(await raw(PaymentLedger, l._id)).toMatchObject({ settlementStatus: "exception", grossAmountMinor: 999 });
  });

  it("a failing dual-write never blocks the decimal write", async () => {
    const l = await PaymentLedger.create({ provider: "p", providerTransactionId: "t4", eventType: "payment.succeeded", status: "pending", currency: "USD", grossAmount: 1 });
    const spy = jest.spyOn(PaymentLedger, "findOne").mockImplementation((() => { throw new Error("boom"); }) as any);
    await PaymentLedger.findOneAndUpdate({ _id: l._id }, { $set: { grossAmount: 2 } }); // no currency in update -> lookup throws
    spy.mockRestore();
    expect((await raw(PaymentLedger, l._id)).grossAmount).toBe(2);
  });
});

describe("API payload stability", () => {
  it("hides *Minor from default queries, lean reads and toJSON of freshly created docs", async () => {
    const created = await TutorRecovery.create({ tutor: oid(), booking: oid(), source: "manual", sourceId: oid(), currency: "USD", amountOwed: 5, lastProgressAt: new Date(), history: [{ at: new Date(), action: "created", amount: 5 }] });
    const json: any = JSON.parse(JSON.stringify(created));
    expect(Object.keys(json).filter((k) => k.endsWith("Minor"))).toEqual([]);
    expect(Object.keys(json.history[0]).filter((k) => k.endsWith("Minor"))).toEqual([]);
    const lean: any = await TutorRecovery.findById(created._id).lean();
    expect(lean.amountOwedMinor).toBeUndefined();
    expect(lean.history[0].amountMinor).toBeUndefined();
    const explicit: any = await TutorRecovery.findById(created._id).select("+amountOwedMinor").lean();
    expect(explicit.amountOwedMinor).toBe(500);
  });
});
