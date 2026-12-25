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

## Known gap (not changed; owner decision)
`markPayoutFailed` (batch) cancels the batch bookings' `pending_batch` TutorRecovery receivables and re-holds those bookings, because the tutor was never paid and recovering a refund would double-charge them. The booking-level path does **not**: after `processing -> failed` a refund receivable raised while the payout was `processing` stays `pending_batch`.

Impact is bounded: a `pending_batch` receivable is only activated (`activatePendingRecoveries`) when that booking's payout later completes, so no money is taken from the tutor early, and the tutor's own payout is unchanged. The cost is a dangling `pending_batch` row on a never-completed payout (visible in the recoveries list) and, if finance retries and completes the full payout, the refund is recovered from future payouts (correct) rather than withheld up front.

Proposed fix, if wanted: inside the existing transaction for `payoutStatus === "failed"`, call `cancelPendingRecoveries([booking._id], session, reason, actorId)` and, when it returns the booking, set `payoutStatus: "held"` with a note (same as the batch path). Not applied because it changes the status an admin asked for in a money flow.
