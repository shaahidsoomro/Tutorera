# Tutor re-verification runbook (audit T1)

Owner decision: tutors verified through the old bulk-verify path (components approved, `adminApprovalExempt=true`, no documents checked) are **re-verified, not revoked**.

## Safety properties

- The campaign, reminders and overdue marking only write `reverification.*` state and send notifications. They never touch `isVerified`, `marketplaceEligible`, `homeTuitionEligible` or any booking gate.
- The only visibility-affecting switch is `REVERIFICATION_ENFORCE`. It is **off unless the env var is exactly `true`** (case-insensitive). Nothing enables it automatically. When on, tutors whose status is `overdue` are excluded from **home / in-person** matching (`MatchingService.getEligibleTutors`) and public discovery with `teachingMode=in-person` only. Online is never affected. With the flag on, the tutor-side recommended-requests feed (`getRecommendedRequestsForTutor`) follows the same rule (overdue tutors lose in-person demand only). **Admin hold is not behind the flag:** a tutor an admin has put on re-verification hold (`reVerificationRequired=true`, set only by the admin set-reverification action; the campaign never writes it; see `isOnAdminReverificationHold`) is always excluded from matching and gets no recommended feed.
- `syncTutorActivation` / `synchronizeReviewVisibility` never pause or re-status a tutor who is merely mid re-verification (`required`/`overdue`/`submitted`); an admin rejection, suspension/termination or admin hold still does.
- Config: `REVERIFICATION_DUE_DAYS` (default 30, 1-365). Reminder offsets are fixed at 14 / 7 / 3 / 1 days before `dueAt` (`config/reverification.ts`).

## Operator steps

1. (Optional, read-only) `npm run audit:grandfathered-tutors` in `tutorera-backend`.
2. `POST /api/v1/admin/tutor-reverification/campaign` with `{}` (dry run is the default). Review `detected`, `eligible`, `reasons`, `risk`.
3. When the counts are acceptable, run it for real: `{ "dryRun": false, "limit": 100 }`. Riskiest first (home tuition + no police certificate). Repeat with a higher limit; already-enrolled tutors are skipped, so re-running is safe.
4. Watch `GET /api/v1/admin/tutor-reverification/summary` and `/queue`. Submitted documents appear in the existing verification queue (`/admin/verification`).
5. Decide separately, with the production counts in hand, whether to set `REVERIFICATION_ENFORCE=true`.

## Status model

`none` -> `required` (campaign) -> `submitted` (evidence uploaded via the existing document flow) -> `verified` (admin approved every required component, each backed by a stored document). `required` past `dueAt` -> `overdue` (daily job `tutor-reverification-reminders`, 03:00 UTC). An overdue tutor can still submit and be verified.

## Owner decisions applied
- **Country admins:** `GET /summary` and `GET /queue` are available to `country_admin` scoped to their own country (existing `enforceCountryScope`; other countries return 403 `COUNTRY_SCOPE_DENIED` with no data). `POST /campaign` is forced to their country (`countryCode` filter); platform admins may pass an optional `countryCode`.
- **Uploads do not pause a live tutor** whose status is `required`, `overdue` or `submitted`; they stay visible until an admin **rejects** a core component (a rejection also clears `adminApprovalExempt`, otherwise the exemption would keep them live). Everyone else keeps the normal pause-on-replacement behaviour.
- **`adminApprovalExempt` is cleared** when a tutor becomes `verified` with evidence.
- Due days 30; reminders at 14/7/3/1 days.

