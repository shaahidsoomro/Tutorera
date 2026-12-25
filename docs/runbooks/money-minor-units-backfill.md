# Money minor-units backfill and reconciliation

Implements steps 2-4 of `docs/MONEY_PRECISION_PLAN.md`. Every persisted money decimal (Booking, PaymentLedger, TutorPayout and its `recoveryOffsets`, RefundRequest, TutorRecovery and its `history`, Bid, OfferNegotiation, PaymentCheckoutIntent) has an optional integer sibling `<field>Minor` (the amount in the currency's smallest unit; PKR = exponent 2, JPY-style = 0, KWD-style = 3, unknown = 2; table in `src/utils/money.ts`).

**The decimals stay authoritative.** Nothing reads `*Minor` yet and nothing stops writing decimals. The `*Minor` fields are `select: false` and stripped from `toJSON`, so API responses are unchanged.

## What is automatic (dual-write)
`src/models/plugins/minorUnitsDualWrite.ts` is applied to the eight models. On every Mongoose write path (create/save/insertMany, `updateOne`/`updateMany`/`findOneAndUpdate` with `$set`, `$setOnInsert`, `$push` of history/offset items) it writes `*Minor` next to the decimal.
- It never throws and never alters the decimal or blocks a payment. If it cannot derive an exact value it leaves the minor absent (or `$unset`s it on an update, so a stale minor cannot survive) and logs a warning:
  - `money.minor.mismatch` - `fromMinor(minor) !== decimal` (float noise in the stored decimal; minor is still written).
  - `money.minor.precision_loss` - decimal has more precision than the currency allows (e.g. 10.005 USD); minor NOT written.
  - `money.minor.non_finite` / `money.minor.error` - minor NOT written.
- Not covered by middleware: `Model.bulkWrite`, `replaceOne`, native-collection writes, `$inc` on a decimal (minor is unset). None exist for these models today; reconciliation below catches drift.
- `RefundRequest` has no `currency` field, so its minor assumes exponent 2. Add a currency to it before launching any 0- or 3-exponent market.

## Before you run anything
1. Run against **staging / a restored snapshot first**. Take a snapshot/backup of the 8 collections for production.
2. Script needs `MONGO_URI` (`.env` is loaded). Run from `tutorera-backend/`.
3. The backfill only ever **adds** a missing `*Minor`. It never modifies a decimal, never overwrites an existing minor, and each write is guarded by "decimal still equals what I read AND minor still absent", so it is safe to run while the app is live and dual-writing.

## Steps
1. **Dry run** (default; writes nothing to money documents; records a `planned` row in `MigrationLedger`):
   `npm run backfill:money-minor -- --report=dryrun.json` (options use the `--name=value` form)
   Review per-model counts, then the two lists:
   - **excessPrecision**: decimals that cannot be represented exactly in the currency (e.g. 3 decimal places in USD). **Left unchanged.** Send to finance; decide per record (fix the decimal through the normal audited path, or accept it and leave the minor absent).
   - **conflicts**: a `*Minor` already exists but disagrees with its decimal. **Left unchanged.** Investigate (dual-write bug or manual edit) before any switch of reads.
2. **Canary**: `npx ts-node src/scripts/backfillMoneyMinorUnits.ts --apply --confirm-database=<exact db name> --only=RefundRequest`
3. **Full apply**: same without `--only` (optionally `--batch-size=500`, max 5000). `--confirm-database` must equal the connected database name or the script refuses.
4. **Re-run** step 3 until `docsToUpdate` is 0 (the second run is a no-op; `raced` > 0 just means a document changed during the batch, the next run picks it up).
5. **Reconcile** (below). Do not proceed to any read switch until it reports `RECONCILED`, excessPrecision and conflicts are resolved/accepted by finance, and `missing` is 0 for every group.

### Resume
Each batch advances an `_id` cursor per model. If a run fails it records a `failed` `MigrationLedger` row (`report.cursors`, `report.done`). `--resume` continues from the latest failed row (skips finished models). Re-running from scratch is also always safe (idempotent), just slower.

### Audit
Every run (dry, applied, failed) writes one `MigrationLedger` row named `money-minor-units-backfill` with counts and the first 50 excessPrecision/conflict entries; the full lists are in the `--report` file (contains document ids and amounts - handle as finance data).

## Read-only reconciliation
Per model / field / currency: documents, how many have a minor, float sum of decimals (informational), exact sum of `round(decimal * 10^exp)` over documents that have a minor, sum of minors, difference. Writes nothing (not even a ledger row).

```
npm run reconcile:money-minor
npx ts-node src/scripts/reconcileMoneyMinorUnits.ts --only=PaymentLedger,Booking --json
```
Exit code 0 = every group matches to the minor unit; 1 = at least one MISMATCH. `missing` > 0 is a coverage gap (run the backfill), not an error. RefundRequest shows currency `(NONE: EXP 2)`.

Equivalent manual spot check in mongosh (USD bookings, `amount`):
```
db.bookings.aggregate([{ $match: { currency: "USD", amountMinor: { $exists: true } } },
  { $group: { _id: null, minor: { $sum: "$amountMinor" }, dec: { $sum: { $round: [{ $multiply: ["$amount", 100] }, 0] } } } }])
```
`minor` must equal `dec`.

## Rollback
Additive only: ignoring the fields is the rollback. To remove them (not needed), `$unset` the `*Minor` paths after a snapshot; the decimals were never touched. Do not delete or stop writing decimals before the plan's step 6 sign-off.
