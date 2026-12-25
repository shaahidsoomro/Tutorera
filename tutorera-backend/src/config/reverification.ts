/**
 * Tutor re-verification campaign configuration (audit T1).
 *
 * Nothing here changes marketplace visibility by itself. The only
 * visibility-affecting switch is REVERIFICATION_ENFORCE, which is OFF unless
 * the environment variable is explicitly the string "true".
 */

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const value = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(value) && value > 0 && value <= 365 ? value : fallback;
};

/** Days a tutor has to complete re-verification (env REVERIFICATION_DUE_DAYS overrides). */
export const REVERIFICATION_DUE_DAYS = parsePositiveInt(process.env.REVERIFICATION_DUE_DAYS, 30);

/** Reminders go out when this many days (or fewer) remain before dueAt. */
export const REVERIFICATION_REMINDER_OFFSETS_DAYS = [14, 7, 3, 1] as const;

/** Upper bounds for one campaign request / one reminder run. */
export const REVERIFICATION_MAX_CAMPAIGN_LIMIT = 2000;
export const REVERIFICATION_DEFAULT_CAMPAIGN_LIMIT = 500;
export const REVERIFICATION_REMINDER_BATCH = 1000;

/**
 * When true, tutors whose re-verification is `overdue` are excluded from HOME
 * (in-person) tuition matching and discovery only. Online tutoring is never
 * affected. Read at call time; default OFF; nothing enables it automatically.
 */
export function isReverificationEnforced(): boolean {
  return String(process.env.REVERIFICATION_ENFORCE ?? "").trim().toLowerCase() === "true";
}

/**
 * An admin moderation hold: an administrator set `reVerificationRequired` via
 * the tracking "set re-verification" action. This is deliberately separate from
 * the campaign state (`reverification.status`, written only by the campaign /
 * reminder jobs), and it does NOT depend on REVERIFICATION_ENFORCE: an explicit
 * moderation action must not wait on a rollout flag. The campaign never writes
 * `reVerificationRequired`.
 */
export function isOnAdminReverificationHold(profile: { reVerificationRequired?: boolean | null } | null | undefined): boolean {
  return profile?.reVerificationRequired === true;
}
