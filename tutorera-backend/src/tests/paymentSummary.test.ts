// Audit F-d: payment totals must be aggregated server-side over every booking in scope.
const mockAggregate = jest.fn();
jest.mock("../models/Booking.model", () => ({ __esModule: true, default: { aggregate: mockAggregate } }));

import { foldPaymentSummary, getPaymentSummary } from "../services/paymentSummary.service";

describe("foldPaymentSummary", () => {
  it("sums counts and per-currency totals per payment status", () => {
    const summary = foldPaymentSummary([
      { _id: { paymentStatus: "confirmed", currency: "PKR" }, count: 150, amount: 300000, platformFee: 60000 },
      { _id: { paymentStatus: "confirmed", currency: "USD" }, count: 2, amount: 100, platformFee: 20 },
      { _id: { paymentStatus: "pending", currency: "PKR" }, count: 7, amount: 14000, platformFee: 0 },
    ]);
    expect(summary.totalBookings).toBe(159);
    expect(summary.byStatus.confirmed.count).toBe(152);
    expect(summary.byStatus.confirmed.totals.PKR).toEqual({ amount: 300000, platformFee: 60000 });
    expect(summary.byStatus.confirmed.totals.USD).toEqual({ amount: 100, platformFee: 20 });
    expect(summary.byStatus.pending.totals.PKR.amount).toBe(14000);
  });

  it("returns an empty summary for no bookings", () => {
    expect(foldPaymentSummary([])).toEqual({ totalBookings: 0, byStatus: {} });
  });
});

describe("getPaymentSummary", () => {
  beforeEach(() => mockAggregate.mockReset());

  it("applies the country scope in $match and does not limit the rows it aggregates", async () => {
    mockAggregate.mockResolvedValue([{ _id: { paymentStatus: "confirmed", currency: "PKR" }, count: 500, amount: 1, platformFee: 0 }]);
    const summary = await getPaymentSummary({ countryCode: "PK" });
    const pipeline = mockAggregate.mock.calls[0][0];
    expect(pipeline[0]).toEqual({ $match: { countryCode: "PK" } });
    expect(pipeline.some((s: Record<string, unknown>) => "$limit" in s || "$sort" in s)).toBe(false);
    expect(summary.byStatus.confirmed.count).toBe(500);
  });
});
