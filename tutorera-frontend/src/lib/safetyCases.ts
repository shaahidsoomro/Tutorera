// Safety-case helpers shared by the admin Safety Cases page.
//
// SAFETY_STATUS_TRANSITIONS MUST mirror SAFETY_STATUS_TRANSITIONS in
// tutorera-backend/src/services/safetyCaseWorkflow.service.ts (the backend is authoritative and
// enforces it on every request; this only decides which buttons are shown).
// tutorera-backend/src/tests/safetyCasesUiParity.test.ts fails when the two drift apart.

export type SafetyStatus = "open" | "under_investigation" | "action_taken" | "resolved" | "dismissed";

/** Statuses an officer may move a case to via PATCH /status. Closing needs resolve / dismiss. */
export const SAFETY_STATUS_TRANSITIONS: Record<string, readonly string[]> = {
  open: ["under_investigation"],
  under_investigation: ["open", "action_taken"],
  action_taken: ["under_investigation"],
};

export const SAFETY_STATUS_LABELS: Record<string, string> = {
  open: "Open",
  under_investigation: "Under investigation",
  action_taken: "Action taken",
  resolved: "Resolved",
  dismissed: "Dismissed",
};

export const isClosedSafetyStatus = (status?: string): boolean => status === "resolved" || status === "dismissed";

/** Transitions to offer for a case, honouring the backend table and the billing-dispute carve-out. */
export function allowedStatusTransitions(status: string, caseType?: string): string[] {
  const next = [...(SAFETY_STATUS_TRANSITIONS[status] ?? [])];
  // Billing disputes cannot be moved to action_taken here; they use the billing-dispute endpoints.
  return caseType === "billing_dispute" ? next.filter((s) => s !== "action_taken") : next;
}

export interface SlaView {
  tone: "overdue" | "soon" | "ok" | "none";
  label: string;
}

const SOON_MS = 4 * 3_600_000;

export function formatDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 && hours < 6 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/**
 * SLA badge content. The backend sends slaRemainingMs / slaOverdue only for cases still awaiting a
 * decision; closed cases (and any case without a target) show no SLA.
 */
export function slaView(c: { slaOverdue?: boolean; slaRemainingMs?: number | null; slaDueAt?: string }): SlaView {
  if (c.slaRemainingMs === null || c.slaRemainingMs === undefined) return { tone: "none", label: "" };
  if (c.slaOverdue || c.slaRemainingMs < 0) return { tone: "overdue", label: `Overdue by ${formatDuration(c.slaRemainingMs)}` };
  return { tone: c.slaRemainingMs <= SOON_MS ? "soon" : "ok", label: `Due in ${formatDuration(c.slaRemainingMs)}` };
}

/** Best human-readable message from an Axios-style error. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  const e = err as { response?: { status?: number; data?: { message?: string } } };
  if (e?.response?.status === 403) return "You do not have permission to do that.";
  if (e?.response?.status === 404) return "This case was not found, or it is outside your country scope.";
  return e?.response?.data?.message || fallback;
}
