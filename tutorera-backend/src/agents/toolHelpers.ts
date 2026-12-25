import { DataFreshness, ToolHandlerResult } from "./contracts";

export function realtimeFreshness(source: string): DataFreshness {
  const asOf = new Date().toISOString();
  return {
    source,
    asOf,
    stalenessSeconds: 0,
    status: "realtime",
  };
}

export function cachedFreshness(source: string, stalenessSeconds: number): DataFreshness {
  return {
    source,
    asOf: new Date(Date.now() - stalenessSeconds * 1000).toISOString(),
    stalenessSeconds,
    status: "cached",
  };
}

export function staleFreshness(source: string, stalenessSeconds: number): DataFreshness {
  return {
    source,
    asOf: new Date(Date.now() - stalenessSeconds * 1000).toISOString(),
    stalenessSeconds,
    status: "stale",
  };
}

export function countryMatch(countryCode: string | undefined, base: Record<string, unknown> = {}): Record<string, unknown> {
  return countryCode ? { ...base, countryCode } : base;
}

export function periodMatch(periodDays: number | undefined, field = "createdAt"): Record<string, unknown> {
  if (!periodDays) return {};
  return { [field]: { $gte: new Date(Date.now() - periodDays * 24 * 60 * 60 * 1000) } };
}

export function combineFilters(
  ...filters: Array<Record<string, unknown> | null | undefined>
): Record<string, unknown> {
  const active = filters.filter(
    (filter): filter is Record<string, unknown> =>
      filter !== null && filter !== undefined && Object.keys(filter).length > 0
  );
  if (active.length === 0) return {};
  if (active.length === 1) return active[0];
  return { $and: active };
}

export function toolResult(
  findings: unknown,
  recordCount: number,
  dataFreshness: DataFreshness,
  limitations: string[],
  metrics?: Record<string, number>,
  warnings?: string[]
): ToolHandlerResult {
  return {
    findings,
    metrics,
    recordCount,
    dataFreshness,
    limitations,
    warnings,
  };
}

export function emptyResult(
  findings: unknown,
  source: string,
  limitations: string[],
  metrics?: Record<string, number>
): ToolHandlerResult {
  return toolResult(findings, 0, realtimeFreshness(source), limitations, metrics, [
    "No records matched the query.",
  ]);
}

export function averageHours(values: Array<number | null | undefined>): number | null {
  const valid = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  if (valid.length === 0) return null;
  return Math.round((valid.reduce((sum, value) => sum + value, 0) / valid.length) * 100) / 100;
}
