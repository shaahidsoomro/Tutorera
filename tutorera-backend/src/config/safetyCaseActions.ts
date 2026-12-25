// Display labels for SafetyCase.actionTaken. Stored values are never renamed.
//
// Legacy note: rows written before refund settlement was tracked carry "refund_processed" even though
// the refund was only approved at that point. From now on "refund_pending_settlement" means approved and
// awaiting settlement, and "refund_processed" is set only when the linked RefundRequest is verified.
export const SAFETY_CASE_ACTION_LABELS: Record<string, string> = {
  warning_issued: "Formal warning issued",
  account_suspended: "Account suspended",
  account_banned: "Account banned",
  refund_pending_settlement: "Refund approved - awaiting settlement",
  refund_processed: "Refund settled",
  none: "No action",
};

export const safetyCaseActionLabel = (action?: string | null): string =>
  (action && SAFETY_CASE_ACTION_LABELS[action]) || action || "No action";
