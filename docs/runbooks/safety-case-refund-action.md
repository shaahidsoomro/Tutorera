# Safety case refund action values

`SafetyCase.actionTaken` has two refund values. Stored values are never renamed or migrated.

| Value | Meaning | Admin label |
|---|---|---|
| `refund_pending_settlement` | A refund was decided. An approved `RefundRequest` (`sourceKey: safety_case:<caseId>:refund`) and a `refund_settlement` finance task exist, or an open finance task explains why none could be created. No money has moved. | Refund approved - awaiting settlement |
| `refund_processed` | The refund was settled: the linked `RefundRequest` passed the two-admin external-verify step. | Refund settled |

**Legacy rows.** Cases resolved before this change carry `refund_processed` even though, at that time, the booking was only flagged and no refund had been verified. Treat `refund_processed` on a case resolved before the `refund_pending_settlement` release as "refund decision recorded", and check the booking's `paymentStatus` and `PaymentLedger` (`payment.refunded`) for the real settlement state. No migration is planned.

**Transition.** `verifyExternalRefundTransfer` moves a case from `refund_pending_settlement` to `refund_processed` and closes its `refund_settlement` task in the same transaction. The update is conditional and idempotent, and never touches money fields.

Labels: `tutorera-backend/src/config/safetyCaseActions.ts` and `tutorera-frontend/src/app/admin/safety-cases/page.tsx`.
