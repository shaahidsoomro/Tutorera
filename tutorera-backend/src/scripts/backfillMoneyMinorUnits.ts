// Idempotent backfill of the additive *Minor integer money fields.
// DRY-RUN by default. See docs/runbooks/money-minor-units-backfill.md before using --apply.
//
//   npx ts-node src/scripts/backfillMoneyMinorUnits.ts                       # dry run
//   npx ts-node src/scripts/backfillMoneyMinorUnits.ts --report=out.json      # + full issue lists
//   npx ts-node src/scripts/backfillMoneyMinorUnits.ts --apply --confirm-database=<db name>
//   options: --batch-size=500  --only=Booking,PaymentLedger  --resume
import mongoose from "mongoose";
import dotenv from "dotenv";
import fs from "node:fs";
import { runMoneyMinorBackfill } from "../services/moneyMinorUnits.service";

dotenv.config();

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const flag = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  const apply = flag("apply");
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGO_URI is required.");
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  const dbName = mongoose.connection.name;
  console.log(`Money minor-units backfill | mode: ${apply ? "APPLY" : "DRY-RUN (no money documents are modified)"} | database: ${dbName}`);
  try {
    if (apply && arg("confirm-database") !== dbName) {
      throw new Error(`Refusing to --apply: pass --confirm-database=${dbName} to confirm this is the intended database.`);
    }
    const result = await runMoneyMinorBackfill({
      apply,
      batchSize: arg("batch-size") ? Number(arg("batch-size")) : undefined,
      only: arg("only")?.split(",").map((s) => s.trim()).filter(Boolean),
      resume: flag("resume"),
      log: (m) => console.log(m),
    });
    console.table(result.perModel);
    console.log(`Decimals with excess precision (NOT converted, finance review): ${result.excessPrecision.length}`);
    console.log(`Existing minor disagreeing with decimal (NOT overwritten): ${result.conflicts.length}`);
    const reportPath = arg("report");
    if (reportPath) {
      fs.writeFileSync(reportPath, JSON.stringify({ database: dbName, ...result }, null, 2));
      console.log(`Full report written to ${reportPath}`);
    }
    if (!apply) console.log("Dry run only. Re-run with --apply --confirm-database=<name> after reviewing this report.");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
