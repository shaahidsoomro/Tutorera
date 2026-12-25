import mongoose from "mongoose";
import Booking from "../models/Booking.model";
import PaymentLedger from "../models/PaymentLedger.model";
import TutorPayout from "../models/TutorPayout.model";
import RefundRequest from "../models/RefundRequest.model";
import TutorRecovery from "../models/TutorRecovery.model";
import Bid from "../models/Bid.model";
import OfferNegotiation from "../models/OfferNegotiation.model";
import PaymentCheckoutIntent from "../models/PaymentCheckoutIntent.model";
import MigrationLedger from "../models/MigrationLedger.model";
import { discoverMinorFields } from "../models/plugins/minorUnitsDualWrite";
import { recordMigrationRun } from "./migrationLedger.service";
import { THREE_EXPONENT_CURRENCY_CODES, ZERO_EXPONENT_CURRENCY_CODES, fromMinor, isLosslessMinor, toMinor } from "../utils/money";

/**
 * Backfill + reconciliation for the additive `*Minor` fields (docs/MONEY_PRECISION_PLAN.md steps 3-4).
 * Operated out-of-band by scripts/backfillMoneyMinorUnits.ts and scripts/reconcileMoneyMinorUnits.ts;
 * see docs/runbooks/money-minor-units-backfill.md. Everything here reads/writes through the NATIVE
 * collection so `select:false` and Mongoose middleware cannot interfere.
 *
 * Safety contract ("amount must be protected, never lose"):
 *  - the decimal fields are NEVER modified;
 *  - a minor field is only ever ADDED where it is absent (update filter requires `$exists:false` AND the
 *    decimal to still equal the value we read) - an existing value is never overwritten;
 *  - decimals with more precision than the currency allows are NOT converted: they are listed in the report;
 *  - an existing minor that disagrees with its decimal is NOT repaired: it is listed as a conflict;
 *  - dry-run is the default and performs no writes except the audit row in MigrationLedger.
 */

export const BACKFILL_NAME = "money-minor-units-backfill";

export const MONEY_MINOR_MODELS: Array<mongoose.Model<any>> = [Booking, PaymentLedger, TutorPayout, RefundRequest, TutorRecovery, Bid, OfferNegotiation, PaymentCheckoutIntent];

export interface BackfillIssue { model: string; id: string; field: string; decimal?: number; minor?: number; currency?: string | null; reason: string }
export interface BackfillOptions {
  apply?: boolean;
  batchSize?: number;
  /** Restrict to these model names. */
  only?: string[];
  /** Continue from the cursors of the latest failed run. */
  resume?: boolean;
  /** Explicit cursors (model name -> last processed _id as string). */
  cursors?: Record<string, string>;
  /** Hard cap on documents scanned per model (testing / staged rollout). */
  limitPerModel?: number;
  log?: (msg: string) => void;
}
export interface ModelBackfillStats { scanned: number; docsToUpdate: number; docsUpdated: number; fieldsToSet: number; alreadyCorrect: number; excessPrecision: number; conflicts: number; raced: number; noDecimal: number }
export interface BackfillResult {
  applied: boolean;
  durationMs: number;
  perModel: Record<string, ModelBackfillStats>;
  excessPrecision: BackfillIssue[];
  conflicts: BackfillIssue[];
  cursors: Record<string, string>;
  /** Models fully processed in this (or a resumed earlier) run. */
  done: string[];
  completed: boolean;
}

const emptyStats = (): ModelBackfillStats => ({ scanned: 0, docsToUpdate: 0, docsUpdated: 0, fieldsToSet: 0, alreadyCorrect: 0, excessPrecision: 0, conflicts: 0, raced: 0, noDecimal: 0 });
const isObjectIdModel = (m: mongoose.Model<any>) => (m.schema.path("_id") as any)?.instance === "ObjectId";

function plan(doc: any, tracked: ReturnType<typeof discoverMinorFields>, modelName: string, stats: ModelBackfillStats, issues: { excess: BackfillIssue[]; conflicts: BackfillIssue[] }) {
  const currency: string | null = typeof doc.currency === "string" ? doc.currency : null;
  const set: Record<string, number> = {};
  const guard: Record<string, unknown> = {};
  const consider = (path: string, decimal: unknown, minorPath: string, existing: unknown) => {
    if (typeof decimal !== "number") { stats.noDecimal++; return; }
    const base = { model: modelName, id: String(doc._id), field: path, decimal, currency };
    if (!isLosslessMinor(decimal, currency)) { stats.excessPrecision++; issues.excess.push({ ...base, reason: "decimal has more precision than the currency allows; left unchanged for finance review" }); return; }
    let minor: number;
    try { minor = toMinor(decimal, currency); } catch (e) { stats.excessPrecision++; issues.excess.push({ ...base, reason: `not convertible: ${(e as Error).message}` }); return; }
    if (existing !== undefined && existing !== null) {
      if (existing === minor) stats.alreadyCorrect++;
      else { stats.conflicts++; issues.conflicts.push({ ...base, minor: existing as number, reason: `existing minor ${existing} != expected ${minor} (fromMinor=${Number.isSafeInteger(existing) ? fromMinor(existing as number, currency) : "n/a"}); NOT overwritten` }); }
      return;
    }
    set[minorPath] = minor;
    guard[path] = decimal; // optimistic concurrency: decimal must still be what we read
    guard[minorPath] = { $exists: false };
  };
  for (const f of tracked.fields) consider(f.decimal, doc[f.decimal], f.minor, doc[f.minor]);
  for (const a of tracked.arrays) {
    const items: any[] = Array.isArray(doc[a.path]) ? doc[a.path] : [];
    items.forEach((item, i) => { for (const f of a.fields) if (item) consider(`${a.path}.${i}.${f.decimal}`, item[f.decimal], `${a.path}.${i}.${f.minor}`, item[f.minor]); });
  }
  return { set, guard };
}

async function latestFailedCheckpoint(): Promise<{ cursors: Record<string, string>; done: string[] }> {
  const row: any = await MigrationLedger.findOne({ name: BACKFILL_NAME, status: "failed" }).sort({ createdAt: -1 }).lean();
  return { cursors: (row?.report?.cursors as Record<string, string>) || {}, done: (row?.report?.done as string[]) || [] };
}

export async function runMoneyMinorBackfill(opts: BackfillOptions = {}): Promise<BackfillResult> {
  const apply = opts.apply === true;
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 500, 5000));
  const log = opts.log || (() => undefined);
  const started = Date.now();
  const models = MONEY_MINOR_MODELS.filter((m) => !opts.only?.length || opts.only.includes(m.modelName));
  const unknown = (opts.only || []).filter((n) => !MONEY_MINOR_MODELS.some((m) => m.modelName === n));
  if (unknown.length) throw new Error(`Unknown model(s): ${unknown.join(", ")}. Valid: ${MONEY_MINOR_MODELS.map((m) => m.modelName).join(", ")}`);

  const checkpoint = opts.resume ? await latestFailedCheckpoint() : { cursors: {}, done: [] as string[] };
  const cursors: Record<string, string> = { ...checkpoint.cursors, ...(opts.cursors || {}) };
  const done: string[] = [...checkpoint.done];
  const perModel: Record<string, ModelBackfillStats> = {};
  const issues = { excess: [] as BackfillIssue[], conflicts: [] as BackfillIssue[] };
  let completed = false;

  try {
    for (const model of models) {
      const name = model.modelName;
      if (done.includes(name)) continue;
      const stats = (perModel[name] = emptyStats());
      const tracked = discoverMinorFields(model.schema);
      const objectId = isObjectIdModel(model);
      let last: any = cursors[name] ? (objectId ? new mongoose.Types.ObjectId(cursors[name]) : cursors[name]) : undefined;
      for (;;) {
        const remaining = opts.limitPerModel ? opts.limitPerModel - stats.scanned : batchSize;
        if (remaining <= 0) break;
        const docs = await model.collection.find(last === undefined ? {} : { _id: { $gt: last } } as any).sort({ _id: 1 }).limit(Math.min(batchSize, remaining)).toArray();
        if (!docs.length) break;
        const ops: any[] = [];
        for (const doc of docs) {
          stats.scanned++;
          const { set, guard } = plan(doc, tracked, name, stats, issues);
          const n = Object.keys(set).length;
          if (!n) continue;
          stats.docsToUpdate++; stats.fieldsToSet += n;
          if (apply) ops.push({ updateOne: { filter: { _id: doc._id, ...guard }, update: { $set: set } } });
        }
        if (apply && ops.length) {
          const res = await model.collection.bulkWrite(ops, { ordered: false });
          stats.docsUpdated += res.modifiedCount;
          stats.raced += ops.length - res.modifiedCount; // decimal changed or minor appeared meanwhile; next run handles it
        }
        last = docs[docs.length - 1]._id;
        cursors[name] = String(last);
        log(`${name}: scanned ${stats.scanned}, ${apply ? "updated" : "would update"} ${apply ? stats.docsUpdated : stats.docsToUpdate}`);
        if (docs.length < batchSize) break;
      }
      delete cursors[name]; // model finished - nothing to resume
      done.push(name);
    }
    completed = true;
  } catch (error) {
    const partial: BackfillResult = { applied: apply, durationMs: Date.now() - started, perModel, excessPrecision: issues.excess, conflicts: issues.conflicts, cursors, done, completed: false };
    await recordMigrationRun({ name: BACKFILL_NAME, status: "failed", matched: Object.values(perModel).reduce((s, m) => s + m.scanned, 0), modified: Object.values(perModel).reduce((s, m) => s + m.docsUpdated, 0), durationMs: partial.durationMs, report: summarise(partial), error: (error as Error)?.message || String(error) });
    throw error;
  }

  const result: BackfillResult = { applied: apply, durationMs: Date.now() - started, perModel, excessPrecision: issues.excess, conflicts: issues.conflicts, cursors, done, completed };
  await recordMigrationRun({
    name: BACKFILL_NAME,
    status: apply ? "applied" : "planned",
    matched: Object.values(perModel).reduce((s, m) => s + m.scanned, 0),
    modified: Object.values(perModel).reduce((s, m) => s + m.docsUpdated, 0),
    durationMs: result.durationMs,
    report: summarise(result),
  });
  return result;
}

/** Ledger-sized summary: full counts plus a bounded sample of the issue lists (full lists go to --report). */
function summarise(r: BackfillResult): Record<string, unknown> {
  return {
    mode: r.applied ? "apply" : "dry-run",
    completed: r.completed,
    perModel: r.perModel,
    excessPrecisionCount: r.excessPrecision.length,
    conflictCount: r.conflicts.length,
    excessPrecisionSample: r.excessPrecision.slice(0, 50),
    conflictSample: r.conflicts.slice(0, 50),
    cursors: r.cursors,
    done: r.done,
  };
}

// ---------------------------------------------------------------------------
// Read-only reconciliation: per model / field / currency, sum of decimals vs sum of minor.
// ---------------------------------------------------------------------------

export interface ReconRow {
  model: string;
  field: string;
  currency: string;
  docs: number;
  withMinor: number;
  missingMinor: number;
  /** Informational: float sum of every decimal (drifts; do not compare). */
  sumDecimal: number;
  /** Exact: sum of round(decimal*10^exp) over docs that HAVE a minor field. */
  sumDecimalAsMinor: number;
  sumMinor: number;
  diffMinor: number;
  ok: boolean;
}

const multiplierExpr = (currencyRef: string) => ({
  $switch: {
    branches: [
      { case: { $in: [{ $toUpper: { $ifNull: [currencyRef, ""] } }, [...ZERO_EXPONENT_CURRENCY_CODES]] }, then: 1 },
      { case: { $in: [{ $toUpper: { $ifNull: [currencyRef, ""] } }, [...THREE_EXPONENT_CURRENCY_CODES]] }, then: 1000 },
    ],
    default: 100,
  },
});

export async function reconcileMoneyMinor(opts: { only?: string[] } = {}): Promise<{ rows: ReconRow[]; allOk: boolean; incomplete: number }> {
  const rows: ReconRow[] = [];
  for (const model of MONEY_MINOR_MODELS.filter((m) => !opts.only?.length || opts.only.includes(m.modelName))) {
    const tracked = discoverMinorFields(model.schema);
    const targets: Array<{ field: string; decimalPath: string; minorPath: string; unwind?: string }> = [
      ...tracked.fields.map((f) => ({ field: f.decimal, decimalPath: f.decimal, minorPath: f.minor })),
      ...tracked.arrays.flatMap((a) => a.fields.map((f) => ({ field: `${a.path}.${f.decimal}`, decimalPath: `${a.path}.${f.decimal}`, minorPath: `${a.path}.${f.minor}`, unwind: a.path }))),
    ];
    for (const t of targets) {
      const d = `$${t.decimalPath}`, m = `$${t.minorPath}`;
      const hasMinor = { $ne: [{ $type: m }, "missing"] };
      const currencyRef = "$currency"; // array items inherit the parent's currency (carried through $unwind)
      const pipeline: any[] = [];
      if (t.unwind) pipeline.push({ $unwind: { path: `$${t.unwind}`, preserveNullAndEmptyArrays: false } });
      pipeline.push(
        { $match: { [t.decimalPath]: { $type: "number" } } },
        { $group: {
          _id: { $toUpper: { $ifNull: [currencyRef, "(none: exp 2)"] } },
          docs: { $sum: 1 },
          withMinor: { $sum: { $cond: [hasMinor, 1, 0] } },
          sumDecimal: { $sum: d },
          sumDecimalAsMinor: { $sum: { $cond: [hasMinor, { $round: [{ $multiply: [d, multiplierExpr(currencyRef)] }, 0] }, 0] } },
          sumMinor: { $sum: m },
        } },
        { $sort: { _id: 1 } },
      );
      const out: any[] = await model.collection.aggregate(pipeline).toArray();
      for (const g of out) {
        const sumDecimalAsMinor = Number(g.sumDecimalAsMinor), sumMinor = Number(g.sumMinor);
        rows.push({ model: model.modelName, field: t.field, currency: String(g._id), docs: g.docs, withMinor: g.withMinor, missingMinor: g.docs - g.withMinor, sumDecimal: g.sumDecimal, sumDecimalAsMinor, sumMinor, diffMinor: sumMinor - sumDecimalAsMinor, ok: sumMinor === sumDecimalAsMinor });
      }
    }
  }
  return { rows, allOk: rows.every((r) => r.ok), incomplete: rows.filter((r) => r.missingMinor > 0).length };
}
