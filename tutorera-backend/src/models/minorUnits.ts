import type { SchemaDefinitionProperty } from "mongoose";

/**
 * Mongoose definition shared by every additive `*Minor` money field: an
 * OPTIONAL integer count of the currency's minor units (see utils/money.ts
 * `toMinor`/`fromMinor`). There is deliberately no default and no `required`:
 * absent means "not backfilled yet" and the decimal sibling stays authoritative.
 * Negative values are allowed (platformNet / adjustment deltas).
 *
 * `select: false` keeps the new fields OUT of every default query projection so
 * existing API responses (which often serialise whole documents) stay byte-for-byte
 * identical. Writers set them regardless; the backfill/reconciliation tooling reads
 * them explicitly (`.select("+fooMinor")` or the native collection).
 */
export function minorUnitField(): SchemaDefinitionProperty<number | undefined> {
  return {
    type: Number,
    select: false,
    validate: {
      validator: (v: unknown) => v === undefined || v === null || Number.isSafeInteger(v),
      message: (props: { path: string; value: unknown }) => `${props.path} must be an integer number of minor units (got ${props.value})`,
    },
  } as SchemaDefinitionProperty<number | undefined>;
}
