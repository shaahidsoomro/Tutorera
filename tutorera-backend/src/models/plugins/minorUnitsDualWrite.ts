import type { Schema } from "mongoose";
import logger from "../../config/logger";
import { fromMinor, isLosslessMinor, toMinor } from "../../utils/money";

/**
 * Dual-write plugin (docs/MONEY_PRECISION_PLAN.md step 2).
 *
 * Wherever a decimal money path `foo` has an optional integer sibling `fooMinor`
 * (see models/minorUnits.ts) this plugin keeps the sibling in step with the
 * decimal, centrally, for EVERY write path that Mongoose middleware sees:
 *   - document create/save/insertMany (pre-validate)
 *   - updateOne / updateMany / findOneAndUpdate / findByIdAndUpdate ($set, $setOnInsert, $push of sub-documents)
 * It is additive and best-effort: it never throws, never blocks or alters a payment,
 * and never touches the decimal. Anything it cannot derive exactly is left absent
 * (or unset if it would otherwise go stale) and logged for the backfill/finance report.
 *
 * NOT covered (no Mongoose middleware): `Model.bulkWrite`, native collection writes and
 * `replaceOne`. None exist for these models today; the backfill + reconciliation catch drift.
 *
 * Guard: when `fromMinor(minor) !== decimal` (float noise) or the decimal has more precision
 * than the currency allows, a `money.minor.*` warning is logged. Imprecise values are NOT written.
 */

const SUFFIX = "Minor";

export interface Tracked {
  decimal: string; // "grossAmount"
  minor: string; // "grossAmountMinor"
}
export interface TrackedArray {
  path: string; // "history"
  fields: Tracked[];
}
export interface Discovered {
  fields: Tracked[];
  arrays: TrackedArray[];
}

export function discoverMinorFields(schema: Schema): Discovered {
  const fields: Tracked[] = [];
  const arrays: TrackedArray[] = [];
  const paths = schema.paths as Record<string, any>;
  for (const [path, type] of Object.entries(paths)) {
    if (path.endsWith(SUFFIX) && path.length > SUFFIX.length && !path.includes(".")) {
      const base = path.slice(0, -SUFFIX.length);
      if (paths[base]?.instance === "Number") fields.push({ decimal: base, minor: path });
    }
    if (type?.instance === "Array" && type.schema) {
      const sub = discoverMinorFields(type.schema as Schema);
      if (sub.fields.length) arrays.push({ path, fields: sub.fields });
    }
  }
  return { fields, arrays };
}

export type MinorDecision = { write: true; minor: number } | { write: false };

/** Pure guard + conversion. Logs (never throws) when the decimal cannot be mirrored exactly. */
export function decideMinor(ctx: { model: string; field: string; id?: unknown }, decimal: unknown, currency?: string | null): MinorDecision {
  if (typeof decimal !== "number") return { write: false };
  const base = { model: ctx.model, field: ctx.field, id: ctx.id === undefined ? undefined : String(ctx.id), decimal, currency };
  try {
    if (!Number.isFinite(decimal)) {
      logger.warn(base, "money.minor.non_finite: decimal is not finite; minor field left unset");
      return { write: false };
    }
    if (!isLosslessMinor(decimal, currency)) {
      logger.warn(base, "money.minor.precision_loss: decimal has more precision than the currency allows; minor field left unset for finance review");
      return { write: false };
    }
    const minor = toMinor(decimal, currency);
    const back = fromMinor(minor, currency);
    if (back !== decimal) {
      logger.warn({ ...base, minor, back }, "money.minor.mismatch: fromMinor(minor) !== decimal (float noise in stored decimal)");
    }
    return { write: true, minor };
  } catch (err) {
    logger.warn({ ...base, err: (err as Error)?.message }, "money.minor.error: could not derive minor units; minor field left unset");
    return { write: false };
  }
}

const isPlainObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

export default function minorUnitsDualWrite(schema: Schema, options: { currencyPath?: string; modelName?: string } = {}): void {
  const currencyPath = options.currencyPath || "currency";
  const { fields, arrays } = discoverMinorFields(schema);
  if (!fields.length && !arrays.length) return;
  const label = () => options.modelName || (schema as any).options?.collection || "unknown";

  // ---- document path ------------------------------------------------------
  schema.pre("validate", function () {
    try {
      const doc: any = this;
      const currency = doc.get(currencyPath);
      const all = doc.isNew || doc.isModified(currencyPath);
      for (const f of fields) {
        if (!all && !doc.isModified(f.decimal)) continue;
        const value = doc.get(f.decimal);
        if (value === undefined || value === null) {
          if (!doc.isNew) doc.set(f.minor, undefined);
          continue;
        }
        const d = decideMinor({ model: label(), field: f.decimal, id: doc._id }, value, currency);
        if (d.write) doc.set(f.minor, d.minor);
        else if (!doc.isNew) doc.set(f.minor, undefined);
      }
      for (const a of arrays) {
        const items: any[] | undefined = doc.get(a.path);
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          if (!item || typeof item.get !== "function") continue;
          const itemAll = all || item.isNew;
          for (const f of a.fields) {
            if (!itemAll && !item.isModified(f.decimal)) continue;
            const value = item.get(f.decimal);
            if (value === undefined || value === null) continue;
            const d = decideMinor({ model: label(), field: `${a.path}.${f.decimal}`, id: doc._id }, value, currency);
            if (d.write) item.set(f.minor, d.minor);
          }
        }
      }
    } catch (err) {
      logger.warn({ model: label(), err: (err as Error)?.message }, "money.minor.error: dual-write (document) failed; decimal write unaffected");
    }
  });

  // ---- query-update path --------------------------------------------------
  schema.pre(["updateOne", "updateMany", "findOneAndUpdate"] as any, async function (this: any) {
    try {
      const update = this.getUpdate?.();
      if (!isPlainObject(update)) return; // aggregation-pipeline updates are not mirrored
      const hasOp = (k: string) => isPlainObject(update[k]);
      const topLevelKeys = Object.keys(update).filter((k) => !k.startsWith("$"));
      const setOps: Array<{ name: "$set" | "$setOnInsert"; obj: Record<string, any> }> = [];
      if (topLevelKeys.length) {
        // Mongoose treats bare keys as $set; mirror them through a real $set.
        const bare: Record<string, any> = {};
        for (const k of topLevelKeys) { bare[k] = update[k]; delete update[k]; }
        update.$set = { ...(hasOp("$set") ? update.$set : {}), ...bare };
      }
      if (hasOp("$set")) setOps.push({ name: "$set", obj: update.$set });
      if (hasOp("$setOnInsert")) setOps.push({ name: "$setOnInsert", obj: update.$setOnInsert });

      const touchesTracked = (o: Record<string, any>) => fields.some((f) => f.decimal in o);
      const pushOps = hasOp("$push") ? arrays.filter((a) => a.path in update.$push) : [];
      const incTouched = hasOp("$inc") ? fields.filter((f) => f.decimal in update.$inc) : [];
      if (!setOps.some((s) => touchesTracked(s.obj)) && !pushOps.length && !incTouched.length) return;

      // Currency: explicit in the update, else equality in the filter, else (single-doc ops) the stored document.
      let resolved: { value?: string | null } | undefined;
      const resolveCurrency = async (): Promise<string | null | undefined> => {
        const explicit = update.$set?.[currencyPath] ?? update.$setOnInsert?.[currencyPath];
        if (typeof explicit === "string") return explicit;
        const filterCurrency = this.getFilter?.()?.[currencyPath];
        if (typeof filterCurrency === "string") return filterCurrency;
        if (resolved) return resolved.value;
        let value: string | null | undefined;
        if (this.op !== "updateMany") {
          const opts = this.getOptions?.() || {};
          const q = this.model.findOne(this.getFilter()).select(currencyPath).lean();
          if (opts.session) q.session(opts.session);
          const found: any = await q;
          value = found?.[currencyPath];
        }
        resolved = { value };
        return value;
      };

      const unsets: Record<string, ""> = {};
      for (const { name, obj } of setOps) {
        const present = fields.filter((f) => f.decimal in obj && !(f.minor in obj));
        if (!present.length) continue;
        const currency = name === "$setOnInsert"
          ? (typeof obj[currencyPath] === "string" ? obj[currencyPath] : (schema.path(currencyPath) as any)?.options?.default)
          : await resolveCurrency();
        for (const f of present) {
          const value = obj[f.decimal];
          if (typeof value !== "number") continue; // operators / undefined: leave alone
          const d = decideMinor({ model: label(), field: f.decimal }, value, currency);
          if (d.write) obj[f.minor] = d.minor;
          else if (name === "$set") unsets[f.minor] = ""; // never leave a stale minor behind
        }
      }
      for (const f of incTouched) unsets[f.minor] = ""; // $inc on a decimal cannot be mirrored exactly; backfill re-derives
      if (pushOps.length) {
        const currency = await resolveCurrency();
        for (const a of pushOps) {
          const raw = update.$push[a.path];
          const targets: any[] = isPlainObject(raw) && Array.isArray(raw.$each) ? raw.$each : [raw];
          for (const item of targets) {
            if (!isPlainObject(item)) continue;
            for (const f of a.fields) {
              if (typeof item[f.decimal] !== "number" || f.minor in item) continue;
              const d = decideMinor({ model: label(), field: `${a.path}.${f.decimal}` }, item[f.decimal], currency);
              if (d.write) item[f.minor] = d.minor;
            }
          }
        }
      }
      const unsetKeys = Object.keys(unsets).filter((k) => !(update.$set && k in update.$set));
      if (unsetKeys.length) {
        update.$unset = { ...(hasOp("$unset") ? update.$unset : {}), ...Object.fromEntries(unsetKeys.map((k) => [k, ""])) };
      }
      this.setUpdate(update);
    } catch (err) {
      logger.warn({ model: label(), err: (err as Error)?.message }, "money.minor.error: dual-write (update) failed; decimal write unaffected");
    }
  });

  // ---- keep API payloads identical ---------------------------------------
  // select:false hides the fields from queries; this hides them on freshly created/saved
  // documents that are serialised straight back to the client.
  const prior: any = schema.get("toJSON") || {};
  const priorTransform = typeof prior.transform === "function" ? prior.transform : undefined;
  schema.set("toJSON", {
    ...prior,
    transform(doc: any, ret: any, opts: any) {
      if (!opts?.includeMinorUnits) {
        for (const f of fields) delete ret[f.minor];
        for (const a of arrays) {
          if (!Array.isArray(ret[a.path])) continue;
          for (const item of ret[a.path]) if (item && typeof item === "object") for (const f of a.fields) delete item[f.minor];
        }
      }
      return priorTransform ? priorTransform(doc, ret, opts) : ret;
    },
  });
}
