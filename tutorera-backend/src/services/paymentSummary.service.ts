// Server-side payment totals for the admin Payments page (audit F-d).
//
// The page used to add up whichever bookings it had loaded (the newest 20, later
// 100), so headline totals silently covered a fraction of the data. These totals
// are aggregated in the database over every booking in scope.
import Booking from "../models/Booking.model";

export interface PaymentSummaryRow {
  _id: { paymentStatus: string; currency: string };
  count: number;
  amount: number;
  platformFee: number;
}

export interface PaymentSummary {
  totalBookings: number;
  byStatus: Record<string, { count: number; totals: Record<string, { amount: number; platformFee: number }> }>;
}

/** Folds grouped aggregate rows into per-status counts and per-currency totals. */
export function foldPaymentSummary(rows: PaymentSummaryRow[]): PaymentSummary {
  const summary: PaymentSummary = { totalBookings: 0, byStatus: {} };
  for (const row of rows) {
    const { paymentStatus, currency } = row._id;
    const bucket = (summary.byStatus[paymentStatus] ??= { count: 0, totals: {} });
    bucket.count += row.count;
    const t = (bucket.totals[currency] ??= { amount: 0, platformFee: 0 });
    t.amount += row.amount || 0;
    t.platformFee += row.platformFee || 0;
    summary.totalBookings += row.count;
  }
  return summary;
}

export async function getPaymentSummary(scope: Record<string, unknown> = {}): Promise<PaymentSummary> {
  const rows = await Booking.aggregate<PaymentSummaryRow>([
    { $match: scope },
    {
      $group: {
        _id: {
          paymentStatus: { $ifNull: ["$paymentStatus", "pending"] },
          currency: { $ifNull: ["$currency", "USD"] },
        },
        count: { $sum: 1 },
        amount: { $sum: { $ifNull: ["$amount", 0] } },
        platformFee: { $sum: { $ifNull: ["$platformFee", 0] } },
      },
    },
  ]);
  return foldPaymentSummary(rows);
}
