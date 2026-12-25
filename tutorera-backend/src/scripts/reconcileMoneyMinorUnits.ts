// READ-ONLY reconciliation: per model / field / currency, sum of decimals vs sum of *Minor.
// Exits 1 if any group disagrees. Writes nothing (no MigrationLedger row either).
//   npx ts-node src/scripts/reconcileMoneyMinorUnits.ts [--only=Booking,PaymentLedger] [--json]
import mongoose from "mongoose";
import dotenv from "dotenv";
import { reconcileMoneyMinor } from "../services/moneyMinorUnits.service";

dotenv.config();

async function main() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGO_URI is required.");
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    const only = process.argv.find((a) => a.startsWith("--only="))?.split("=")[1]?.split(",").filter(Boolean);
    const { rows, allOk, incomplete } = await reconcileMoneyMinor({ only });
    if (process.argv.includes("--json")) console.log(JSON.stringify({ database: mongoose.connection.name, allOk, incomplete, rows }, null, 2));
    else {
      console.log(`Database: ${mongoose.connection.name} (read-only)`);
      console.table(rows.map((r) => ({ model: r.model, field: r.field, cur: r.currency, docs: r.docs, withMinor: r.withMinor, missing: r.missingMinor, sumDecimalAsMinor: r.sumDecimalAsMinor, sumMinor: r.sumMinor, diff: r.diffMinor, ok: r.ok ? "OK" : "MISMATCH" })));
    }
    console.log(allOk ? "RECONCILED: every group with minor values matches its decimals." : "MISMATCH: do not switch any reads to *Minor.");
    if (incomplete) console.log(`Coverage: ${incomplete} group(s) still have documents without *Minor (run the backfill; not an error).`);
    process.exitCode = allOk ? 0 : 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
