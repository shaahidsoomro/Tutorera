/**
 * Regression tests for platform-audit findings M7 (currency-aware rounding,
 * no cent loss for USD, no change for PKR) and M8 (reconciliation never
 * combines currencies).
 */
import mongoose from "mongoose";
import User from "../models/User.model";
import Booking from "../models/Booking.model";
import FeeConfig from "../models/FeeConfig.model";
import { roundToCurrency, currencyDecimals, sumMoney } from "../utils/money";
import { resolveMarketplaceFees } from "../services/pricing.service";
import { getFinanceReconciliation } from "../controllers/adminControlTower.controller";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

describe("M7: roundToCurrency", () => {
  it("keeps PKR whole-unit rounding identical to Math.round", () => {
    for (const v of [0, 0.49, 0.5, 1.5, 2.5, 199.5, 1234.4999, 87654.321, 1e7 + 0.5]) {
      expect(roundToCurrency(v, "PKR")).toBe(Math.round(v));
    }
    expect(currencyDecimals("pkr")).toBe(0);
  });

  it("keeps cents for USD and other two-decimal currencies", () => {
    expect(currencyDecimals("USD")).toBe(2);
    expect(currencyDecimals(undefined)).toBe(2);
    expect(roundToCurrency(1.85, "USD")).toBe(1.85);
    expect(roundToCurrency(1.005, "USD")).toBe(1.01); // 1.005*100 = 100.49999999999999 in binary
    expect(roundToCurrency(2.675, "AED")).toBe(2.68);
    expect(roundToCurrency(-1.005, "USD")).toBe(-1.01);
    expect(roundToCurrency(12.344, "USD")).toBe(12.34);
  });

  it("sumMoney of many cent amounts does not drift", () => {
    expect(sumMoney(Array(1000).fill(0.1))).toBe(100);
  });
});

describe("M7: marketplace fee quotes", () => {
  it("does not lose cents on a USD fee config", async () => {
    await FeeConfig.create({ version: "us-1", countryCode: "US", currency: "USD", studentFeePercent: 3, tutorFeePercent: 12.5, taxPercent: 5, minimumFee: 0.5, maximumFee: 500, gatewayFeePercent: 2.9, gatewayFixedFee: 0.3, isActive: true });
    const q = await resolveMarketplaceFees(37.5, "US", "USD");
    expect(q.studentFee).toBe(1.13); // 1.125 -> 1.13 (was 1 before)
    expect(q.tutorFee).toBe(4.69);   // 4.6875 -> 4.69 (was 5 before)
    expect(q.tax).toBe(0.23);        // 4.69 * 5% = 0.2345
    expect(q.studentTotal).toBe(38.63);
    expect(q.tutorNet).toBe(32.58);
    // Money conservation: tutor net + tutor fee + tax == subtotal
    expect(Math.round((q.tutorNet + q.tutorFee + q.tax) * 100)).toBe(Math.round(q.subtotal * 100));
  });

  it("keeps whole-unit fees for a PKR fee config", async () => {
    await FeeConfig.create({ version: "pk-1", countryCode: "PK", currency: "PKR", studentFeePercent: 0, tutorFeePercent: 20, taxPercent: 13, minimumFee: 10, maximumFee: 4000, gatewayFeePercent: 2.5, gatewayFixedFee: 3, isActive: true });
    const q = await resolveMarketplaceFees(1234, "PK", "PKR");
    expect(q.tutorFee).toBe(Math.round(1234 * 20 / 100)); // 247
    expect(q.tax).toBe(Math.round(247 * 13 / 100));        // 32
    expect(Number.isInteger(q.tutorFee) && Number.isInteger(q.tax)).toBe(true);
    expect(q.tutorNet).toBe(1234 - q.tutorFee - q.tax);
  });
});

describe("M8: finance reconciliation is per currency", () => {
  it("never mixes USD and PKR in totals", async () => {
    const i = Date.now();
    const student = await User.create({ name: "S", email: `m8-s-${i}@test.com`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
    const tutor = await User.create({ name: "T", email: `m8-t-${i}@test.com`, password: "password123", role: "tutor" });
    const base = { student: student._id, tutor: tutor._id, teachingMode: "online", schedule: "Monday", status: "completed", paymentStatus: "confirmed", feeConfig: { version: "t" } };
    await Booking.create({ ...base, currency: "USD", amount: 100, finalAgreedRate: 100, subtotal: 100, studentFee: 0, tutorFee: 12.34, tax: 0, studentTotal: 100, tutorNet: 87.66, platformFee: 12.34, tutorPayout: 87.66 });
    await Booking.create({ ...base, currency: "USD", amount: 50.55, finalAgreedRate: 50.55, subtotal: 50.55, studentFee: 0, tutorFee: 10.11, tax: 0, studentTotal: 50.55, tutorNet: 40.44, platformFee: 10.11, tutorPayout: 40.44 });
    await Booking.create({ ...base, currency: "PKR", amount: 5000, finalAgreedRate: 5000, subtotal: 5000, studentFee: 0, tutorFee: 1000, tax: 0, studentTotal: 5000, tutorNet: 4000, platformFee: 1000, tutorPayout: 4000 });

    const res: any = { statusCode: 200 };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    await getFinanceReconciliation({ query: {} } as any, res);

    const t = res.body.summary.totalsByCurrency;
    expect(Object.keys(t).sort()).toEqual(["PKR", "USD"]);
    expect(t.USD).toEqual({ gmv: 150.55, tutorNet: 128.1, platformGross: 22.45 });
    expect(t.PKR).toEqual({ gmv: 5000, tutorNet: 4000, platformGross: 1000 });
    expect(res.body.summary.gmv).toBeUndefined(); // no single mixed total
  });
});
