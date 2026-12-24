// Client-side mirror of the backend rules in accountModeration.controller.ts (A7).
// The API remains the authority (it answers 422 with a message); this only avoids
// avoidable round trips and gives field-level hints.

export const MIN_ENFORCEMENT_REASON = 10;
export const MAX_ENFORCEMENT_REASON = 1000;

export type EnforcementAction = "suspend" | "reinstate";

export interface EnforcementFormValues {
  action: EnforcementAction;
  reason: string;
  /** yyyy-mm-dd from an <input type="date">, or "" for an indefinite suspension. */
  suspendedUntil: string;
  safetyCaseId: string;
}

export interface EnforcementFieldErrors {
  reason?: string;
  suspendedUntil?: string;
  safetyCaseId?: string;
}

const OBJECT_ID = /^[a-f\d]{24}$/i;

/** End of the chosen local day, as an ISO string the API accepts. */
export function endOfDayIso(dateValue: string): string | undefined {
  if (!dateValue) return undefined;
  const [y, m, d] = dateValue.split("-").map(Number);
  if (!y || !m || !d) return undefined;
  const date = new Date(y, m - 1, d, 23, 59, 59, 0);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function validateEnforcement(values: EnforcementFormValues, now: Date = new Date()): EnforcementFieldErrors {
  const errors: EnforcementFieldErrors = {};
  const reason = values.reason.trim();
  if (reason.length < MIN_ENFORCEMENT_REASON) {
    errors.reason = `Write at least ${MIN_ENFORCEMENT_REASON} characters explaining the ${values.action}.`;
  } else if (reason.length > MAX_ENFORCEMENT_REASON) {
    errors.reason = `Keep the reason under ${MAX_ENFORCEMENT_REASON} characters.`;
  }
  if (values.action === "suspend") {
    const until = endOfDayIso(values.suspendedUntil);
    if (values.suspendedUntil && !until) {
      errors.suspendedUntil = "Enter a valid end date.";
    } else if (until && new Date(until) <= now) {
      errors.suspendedUntil = "The end date must be in the future.";
    }
    if (!values.suspendedUntil) {
      const id = values.safetyCaseId.trim();
      if (!id) errors.safetyCaseId = "An indefinite suspension needs a safety case ID. Add an end date or enter one.";
      else if (!OBJECT_ID.test(id)) errors.safetyCaseId = "Safety case ID must be the 24-character case record ID for this user.";
    } else if (values.safetyCaseId.trim() && !OBJECT_ID.test(values.safetyCaseId.trim())) {
      errors.safetyCaseId = "Safety case ID must be the 24-character case record ID for this user.";
    }
  }
  return errors;
}

/** Request body for POST /admin/users/:id/enforcement (also accepted by /moderate and PATCH /status). */
export function buildEnforcementPayload(values: EnforcementFormValues, countryCode?: string) {
  const suspending = values.action === "suspend";
  const safetyCaseId = values.safetyCaseId.trim();
  const suspendedUntil = suspending ? endOfDayIso(values.suspendedUntil) : undefined;
  return {
    action: values.action,
    reason: values.reason.trim(),
    ...(suspendedUntil ? { suspendedUntil } : {}),
    ...(safetyCaseId ? { safetyCaseId } : {}),
    ...(countryCode ? { countryCode } : {}),
  };
}

/** Message from an API error (422 policy violations included), else a fallback. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  const e = err as { response?: { data?: { message?: unknown } }; message?: unknown };
  const msg = e?.response?.data?.message;
  if (typeof msg === "string" && msg.trim()) return msg;
  return fallback;
}
