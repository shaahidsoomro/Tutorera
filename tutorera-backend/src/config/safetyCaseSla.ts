// src/config/safetyCaseSla.ts
// Response-time targets for Trust & Safety cases (non-billing). Billing disputes keep their
// own working-day SLA in config/billingDispute.ts and are untouched by this file.

const intFromEnv = (name: string, fallback: number): number => {
  const parsed = parseInt(process.env[name] || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** Hours from case creation until the case must have reached a decision, by severity. */
export const SAFETY_CASE_SLA_HOURS: Record<"critical" | "high" | "medium" | "low", number> = {
  critical: intFromEnv("SAFETY_SLA_CRITICAL_HOURS", 24),
  high: intFromEnv("SAFETY_SLA_HIGH_HOURS", 48),
  medium: intFromEnv("SAFETY_SLA_MEDIUM_HOURS", 120),
  low: intFromEnv("SAFETY_SLA_LOW_HOURS", 240),
};

/** Child-safety (student_protection) cases are always held to this ceiling, whatever the severity. */
export const STUDENT_PROTECTION_SLA_HOURS = intFromEnv("SAFETY_SLA_STUDENT_PROTECTION_HOURS", 24);

/** Statuses in which a case is still awaiting a final decision (so an SLA can be breached). */
export const SAFETY_CASE_ACTIVE_STATUSES = ["open", "under_investigation", "action_taken"] as const;

export function safetyCaseSlaHours(severity: string | undefined, category: string | undefined): number {
  const bySeverity = SAFETY_CASE_SLA_HOURS[(severity as keyof typeof SAFETY_CASE_SLA_HOURS) ?? "medium"] ?? SAFETY_CASE_SLA_HOURS.medium;
  return category === "student_protection" ? Math.min(bySeverity, STUDENT_PROTECTION_SLA_HOURS) : bySeverity;
}

export function computeSafetyCaseSlaDueAt(severity: string | undefined, category: string | undefined, from: Date = new Date()): Date {
  return new Date(from.getTime() + safetyCaseSlaHours(severity, category) * 3_600_000);
}
