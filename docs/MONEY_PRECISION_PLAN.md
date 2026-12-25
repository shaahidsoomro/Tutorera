# Money precision plan (audit finding M7)

Status: PROPOSAL - needs owner approval. Nothing here migrates stored data.

## Current state (traced 2026-12-25)
All money is stored as JS `Number` decimals (Mongoose `Number`):
Booking (`amount, subtotal, studentFee, tutorFee, platformFee, tax, studentTotal, tutorNet, tutorPayout`), PaymentLedger (`grossAmount, studentPayment, studentFee, tutorFee, tax, gatewayFee, refundAmount, tutorPayable, platformNet`), TutorPayout totals, RefundRequest amounts, TutorRecovery (`amountOwed, amountRecovered, amountWrittenOff`, offsets), Offer/Bid `amount`, `feeQuote` snapshots.

Rounding sites:
| Site | Behaviour | Status |
|---|---|---|
| `services/pricing.service.ts` fee + tax | was whole-unit `Math.round` for every currency (USD lost cents) | FIXED in this PR via `roundToCurrency` (PKR unchanged; new quotes only) |
| `utils/money.ts roundMoney/sumMoney` | 2dp, `Math.round(x*100)/100` (can mis-round x.xx5 binary cases) | unchanged - changing could alter reproduced values of existing records |
| `config/constants.ts calculateMarketplaceFees` | whole-unit, legacy PKR fallback only | unchanged (PKR) |
| `controllers/admin.controller.ts ~1833` export | hard-coded 30% fee, whole units, labelled PKR | unchanged; report-only, should read stored snapshot |
| `controllers/request.controller.ts ~1287` | converted tutor rate `Math.round` to whole units for request budget | unchanged; budget hint, but loses cents for USD - decide |
| `billingDispute.service.ts`, `promoCode.*`, `offer.controller:294`, `refundRequest.controller:273` | local 2dp rounding copies | candidates to move to shared helper; behaviour-identical today |
| `tutorRecovery.service.ts` | integer cents arithmetic (`toCents/fromCents`) | already safe |
| `payout.service.ts` | `roundMoney` accumulation | ok |
| Analytics (`liquidityScore`, control tower `revenueUSD`) | whole-unit display rounding | display only |

## Target: integer minor units
1. Add `*Minor` integer fields alongside existing decimals (additive; no removal). Per-currency exponent table (PKR 0 or 2 - owner decision; USD/AED/GBP/EUR 2).
2. Dual-write: every create/update computes minor ints with `roundToCurrency` rules and writes both; assert `fromMinor(minor) === decimal` in tests and log mismatches.
3. Backfill script (idempotent, dry-run default, batch, resumable, records to migration ledger): for each doc set `*Minor = round(decimal * 10^exp)`; report any doc where the decimal has more precision than the currency allows - do NOT alter those, list them for finance review.
4. Reconcile: per-currency sum of decimals vs sum of minor ints must match to the minor unit before switching reads.
5. Switch reads/aggregations (`$sum` on `*Minor`) behind a flag; run one full payout cycle in shadow.
6. Later release: stop writing decimals / keep as derived. Never delete the old fields without a signed-off backup.

## Risks
- PKR exponent: legacy treats PKR as whole units but ledger values are 2dp; choosing 0 would truncate paisa on historic rows. Recommend exponent 2 for storage, whole-unit only for fee rounding.
- In-flight quotes: after this PR USD/AED fee quotes carry cents; guardian approvals/offers quoted before deploy for such currencies may show `PARENT_APPROVAL_QUOTE_CHANGED` and need re-quoting (PKR unaffected).
- Mixed readers during dual-write; mongoose `min`/`required` validators on new fields; Cloudflare DO cold start cost of backfill (run as an out-of-band script).
- Rollback: reads flag off; decimals remain authoritative until step 6.

## Decisions needed
1. PKR storage exponent (recommend 2). 2. Approve additive `*Minor` fields. 3. Fix admin export/request budget rounding sites. 4. Whether to switch `roundMoney` to the epsilon-safe algorithm (can change recomputed values by 1 minor unit in rare binary cases).
