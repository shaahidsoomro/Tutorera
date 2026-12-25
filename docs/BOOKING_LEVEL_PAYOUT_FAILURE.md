# Booking-level payout failure and retry

**Finding:** the gap reported as "no endpoint to mark a booking-level payout failed/retry" does not exist as stated. The capability is the existing `PATCH /api/v1/admin/bookings/:id/payment` (`updatePaymentStatus`, `controllers/admin.controller.ts`) with `payoutStatus`. No new endpoint was added, because a second money-state path would duplicate guards that already hold.

## What already protects the money
- Transition table: `processing -> paid | failed | held`, `failed -> approved | processing | held`, `paid -> (nothing)`. A repeat of the current status is `409` (idempotent, no second audit row).
- `payoutStatus: "paid"` is refused here (`INDEPENDENT_PAYOUT_VERIFICATION_REQUIRED`); only `POST /bookings/:id/payout/verify` (two different finance reviewers, matching reference, evidence) can pay.
- A reason (`payoutNote`, 8+ chars) is required (zod); `payout.process` permission is required (`payout.approve` for `approved`); the update is a compare-and-set on the previous financial state and writes a `booking_financial_state_changed` audit row in the same transaction.
- Retrying a transfer (`failed -> processing`) requires a new settlement method, reference and evidence reference.
- A booking that belongs to an in-flight `TutorPayout` batch is refused (`PAYOUT_MANAGED_BY_BATCH`); batch bookings fail/retry only via `POST /admin/tutor-payouts/:transferRef/fail`.
- Nothing here moves money; recovery **offsets** are only ever netted into batches (`applyRecoveryOffsets`), so a booking-level failure cannot strand an offset.

Pinned by `src/tests/booking-payout-failure.test.ts`.

## Recovery handling on failure (applied)
`updatePaymentStatus` now mirrors `markPayoutFailed` when a booking-level payout goes `processing -> failed`, in the same transaction as the status change:
- the booking's `pending_batch` TutorRecovery receivable is cancelled via `cancelPendingRecoveries` (revision-guarded, audited as `tutor_recovery_cancelled`), because the tutor was not paid and recovering a refund would double-charge them;
- if a receivable was cancelled the booking is put in `held` (note explains why) instead of plain `failed`, exactly like the batch path re-holds refunded bookings; the audit row carries `cancelledRecoveries`;
- with no receivable the booking stays `failed` as before and retry (`failed -> approved | processing | held`) is unchanged.

Why nothing is lost or double counted: a `pending_batch` row has never been netted (`amountRecovered = 0`), and booking-level payouts net no recovery offsets (offsets exist only on batches, restored by `reverseRecoveryOffsets` on batch failure), so the tutor's other `open` receivables are untouched and are netted exactly once by a later batch. A repeat failure request is `409` before any recovery code runs.

Note: a `pending_batch` receivable has no earlier "open" state to return to (it is created as `pending_batch` precisely because the payout was processing), so cancellation is the same outcome the batch path produces.

Pinned by `src/tests/booking-payout-failure.test.ts`.
