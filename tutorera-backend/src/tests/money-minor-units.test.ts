/**
 * Phase 1 of docs/MONEY_PRECISION_PLAN.md: per-currency exponent table,
 * toMinor/fromMinor helpers, and the additive optional integer `*Minor` schema fields.
 */
import mongoose from "mongoose";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import TutorPayout from "../models/TutorPayout.model";
import RefundRequest from "../models/RefundRequest.model";
import TutorRecovery from "../models/TutorRecovery.model";
import Bid from "../models/Bid.model";
import OfferNegotiation from "../models/OfferNegotiation.model";
import PaymentCheckoutIntent from "../models/PaymentCheckoutIntent.model";
import { currencyDecimals, currencyExponent, fromMinor, isLosslessMinor, roundToCurrency, toMinor } from "../utils/money";

describe("currencyExponent", () => {
  it("stores PKR with exponent 2 (owner decision) while PKR FEE rounding stays whole-unit", () => {
    expect(currencyExponent("PKR")).toBe(2);
    expect(currencyExponent("pkr")).toBe(2);
    expect(currencyDecimals("PKR")).toBe(0); // unchanged legacy fee behaviour
  });
  it("covers 0-, 2- and 3-exponent currencies and defaults to 2", () => {
    for (const c of ["USD", "AED", "GBP", "EUR", "CAD", "", undefined, null, "XYZ"]) expect(currencyExponent(c as any)).toBe(2);
    for (const c of ["JPY", "KRW", "vnd"]) expect(currencyExponent(c)).toBe(0);
    for (const c of ["KWD", "BHD", "omr"]) expect(currencyExponent(c)).toBe(3);
  });
});

describe("toMinor / fromMinor", () => {
  it("is exact for float-noise sums", () => {
    expect(toMinor(0.1 + 0.2, "USD")).toBe(30);
    expect(toMinor(0.1 + 0.7, "USD")).toBe(80);
    expect(toMinor(19.99, "USD")).toBe(1999);
    expect(toMinor(1.1 * 3, "PKR")).toBe(330);
    expect(fromMinor(30, "USD")).toBe(0.3);
    expect(fromMinor(1999, "USD")).toBe(19.99);
  });
  it("rounds half away from zero despite binary artefacts (1.005)", () => {
    expect(toMinor(1.005, "USD")).toBe(101);
    expect(toMinor(2.675, "AED")).toBe(268);
    expect(toMinor(-1.005, "USD")).toBe(-101);
    expect(toMinor(1.005, "USD")).toBe(roundToCurrency(1.005, "USD") * 100);
  });
  it("handles negative refund/adjustment deltas symmetrically and never returns -0", () => {
    expect(toMinor(-250.5, "PKR")).toBe(-25050);
    expect(fromMinor(-25050, "PKR")).toBe(-250.5);
    expect(Object.is(toMinor(-0.001, "USD"), 0)).toBe(true);
    expect(Object.is(toMinor(-0, "USD"), 0)).toBe(true);
    expect(Object.is(fromMinor(0, "USD"), 0)).toBe(true);
  });
  it("handles large values and rejects unsafe ones", () => {
    expect(toMinor(12345678901.23, "USD")).toBe(1234567890123);
    expect(fromMinor(1234567890123, "USD")).toBe(12345678901.23);
    expect(toMinor(9007199254740.99, "USD")).toBe(900719925474099);
    expect(() => toMinor(1e14, "USD")).toThrow(RangeError);
    expect(() => toMinor(NaN)).toThrow(RangeError);
    expect(() => toMinor(Infinity)).toThrow(RangeError);
    expect(() => fromMinor(1.5, "USD")).toThrow(RangeError);
    expect(() => fromMinor(Number.MAX_SAFE_INTEGER + 2, "USD")).toThrow(RangeError);
  });
  it("respects each exponent", () => {
    expect(toMinor(1234, "JPY")).toBe(1234);
    expect(fromMinor(1234, "JPY")).toBe(1234);
    expect(toMinor(1.234, "KWD")).toBe(1234);
    expect(fromMinor(1234, "KWD")).toBe(1.234);
  });
  it("round-trips every 2dp value in a sweep", () => {
    for (let cents = -5000; cents <= 100000; cents += 7) {
      const decimal = cents / 100;
      expect(toMinor(decimal, "USD")).toBe(cents);
      expect(fromMinor(cents, "USD")).toBe(decimal);
    }
  });
});

describe("isLosslessMinor", () => {
  it("accepts values within the currency precision (incl. float noise) and rejects extra precision", () => {
    expect(isLosslessMinor(10.5, "USD")).toBe(true);
    expect(isLosslessMinor(0.1 + 0.2, "USD")).toBe(true);
    expect(isLosslessMinor(100, "PKR")).toBe(true);
    expect(isLosslessMinor(10.005, "USD")).toBe(false);
    expect(isLosslessMinor(99.999, "PKR")).toBe(false);
    expect(isLosslessMinor(1.234, "KWD")).toBe(true);
    expect(isLosslessMinor(1.5, "JPY")).toBe(false);
    expect(isLosslessMinor(NaN, "USD")).toBe(false);
  });
});

describe("additive *Minor schema fields", () => {
  const cases: Array<[string, mongoose.Model<any>, string[]]> = [
    ["Booking", Booking, ["amount", "subtotal", "studentFee", "tutorFee", "platformFee", "tax", "studentTotal", "tutorNet", "tutorPayout"]],
    ["PaymentLedger", PaymentLedger, ["grossAmount", "studentPayment", "studentFee", "tutorFee", "tax", "gatewayFee", "refundAmount", "tutorPayable", "platformNet"]],
    ["TutorPayout", TutorPayout, ["totalAmount", "grossAmount", "recoveryOffsetTotal"]],
    ["RefundRequest", RefundRequest, ["amount"]],
    ["TutorRecovery", TutorRecovery, ["amountOwed", "amountRecovered", "amountWrittenOff"]],
    ["Bid", Bid, ["amount"]],
    ["OfferNegotiation", OfferNegotiation, ["amount"]],
    ["PaymentCheckoutIntent", PaymentCheckoutIntent, ["amount"]],
  ];

  it.each(cases)("%s has an optional, hidden-by-default integer field next to each decimal", (_n, model, fields) => {
    for (const f of fields) {
      expect(model.schema.path(f)).toBeTruthy(); // decimal still there
      const p: any = model.schema.path(`${f}Minor`);
      expect(p).toBeTruthy();
      expect(p.isRequired).toBeFalsy();
      expect(p.options.default).toBeUndefined();
      expect(p.options.select).toBe(false);
      expect(p.options.min).toBeUndefined();
    }
  });

  it("covers array sub-documents (TutorPayout.recoveryOffsets, TutorRecovery.history)", () => {
    expect(TutorPayout.schema.path("recoveryOffsets")).toBeTruthy();
    expect((TutorPayout.schema.path("recoveryOffsets") as any).schema.path("amountMinor")).toBeTruthy();
    expect((TutorRecovery.schema.path("history") as any).schema.path("amountMinor")).toBeTruthy();
  });

  it("validates integer-ness, allows negatives, and leaves absent values absent", () => {
    const ok = new PaymentLedger({ provider: "x", providerTransactionId: "t", eventType: "manual.adjustment", status: "succeeded", grossAmount: 1, platformNetMinor: -250 });
    expect(ok.validateSync()?.errors?.platformNetMinor).toBeUndefined();
    const bad = new PaymentLedger({ provider: "x", providerTransactionId: "t", eventType: "manual.adjustment", status: "succeeded", grossAmount: 1, grossAmountMinor: 10.5 });
    expect(bad.validateSync()?.errors?.grossAmountMinor).toBeTruthy();
    const absent = new PaymentLedger({ provider: "x", providerTransactionId: "t", eventType: "manual.adjustment", status: "succeeded", grossAmount: 1 });
    expect(absent.get("grossAmountMinor")).toBeUndefined();
    expect(absent.validateSync()).toBeUndefined();
  });
});
