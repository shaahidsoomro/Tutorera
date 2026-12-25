// Types and helpers for the billing-dispute screens (party pages and admin console).
// API shapes follow tutorera-backend billingDispute.controller/service (PR #88).

export type DisputeSide = "student" | "tutor";
export type DisputeStatus = "open" | "under_investigation" | "action_taken" | "resolved" | "dismissed";
export type DisputeOutcome = "refund_full" | "refund_partial" | "release_to_tutor" | "split";

export const MAX_DISPUTE_ATTACHMENTS = 5;
export const MIN_DISPUTE_REASON = 5;
export const MIN_STATEMENT = 5;
export const MAX_STATEMENT = 4000;
export const MIN_DECISION_REASON = 10;

export interface DisputeAttachment { url: string; name?: string }

export interface DisputeStatement {
  party: DisputeSide;
  mine?: boolean;
  statement: string;
  attachments: DisputeAttachment[];
  submittedAt: string;
}

export interface DisputeResolution {
  outcome: DisputeOutcome;
  reason: string;
  refundAmount?: number;
  tutorAmount?: number;
  resolvedAt?: string;
  resolvedBy?: string;
  refundExecution?: "refund_request_created" | "admin_task" | "none";
}

export interface DisputeAppeal {
  party: DisputeSide;
  status: "pending" | "upheld" | "revised";
  at: string;
  reason?: string;
  decisionReason?: string;
}

/** GET /bookings/:id/dispute -> dispute (what a party may see). */
export interface PartyDispute {
  caseId: string;
  status: DisputeStatus;
  raisedByRole?: DisputeSide;
  yourSide: DisputeSide;
  disputedAmount?: number;
  responseDeadlineAt?: string;
  slaDueAt?: string;
  createdAt: string;
  statements: DisputeStatement[];
  resolution: DisputeResolution | null;
  canAppeal: boolean;
  /** Last moment each party may file its one appeal (null until resolved). After it only an admin can reopen. */
  appealDeadlineAt?: string | null;
  appealWindowDays?: number;
  appeals: DisputeAppeal[];
}

export interface FinanceTask {
  /** Set by the backend once a payout_recovery task is linked to a TutorRecovery (may be absent). */
  recoveryId?: string;
  type: "manual_refund" | "refund_settlement" | "adjust_payout" | "payout_recovery" | "reverse_refund_request" | "payment_verification";
  status: "open" | "done";
  note: string;
  createdAt: string;
}

/** GET /admin/billing-disputes rows. */
export interface AdminDisputeRow {
  _id: string;
  caseId: string;
  booking?: string;
  status: DisputeStatus;
  raisedByRole?: DisputeSide;
  disputedAmount?: number;
  slaDueAt?: string;
  responseDeadlineAt?: string;
  recoveryRequired?: boolean;
  resolution?: { outcome?: DisputeOutcome };
  appealDeadlineAt?: string | null;
  appeals?: { status: DisputeAppeal["status"] }[];
  createdAt: string;
}

/** GET /admin/billing-disputes/:id (full SafetyCase, booking populated). */
export interface AdminDispute {
  _id: string;
  caseId: string;
  status: DisputeStatus;
  raisedByRole?: DisputeSide;
  disputedAmount?: number;
  preDisputePaymentStatus?: string;
  responseDeadlineAt?: string;
  slaDueAt?: string;
  createdAt: string;
  booking?: { _id?: string; paymentStatus?: string; payoutStatus?: string; studentTotal?: number; currency?: string; status?: string; scheduledEndAt?: string } | string;
  responses?: (Omit<DisputeStatement, "mine">)[];
  payoutHold?: { held?: boolean; previousPayoutStatus?: string; heldAt?: string; releasedAt?: string };
  recoveryRequired?: boolean;
  recoveryFlaggedAt?: string;
  /** Linked TutorRecovery id, when the backend sets it (may be absent). */
  recoveryId?: string;
  resolution?: DisputeResolution;
  previousResolutions?: DisputeResolution[];
  appeals?: DisputeAppeal[];
  financeTasks?: FinanceTask[];
  adminOverride?: { reason?: string; at?: string };
  appealDeadlineAt?: string | null;
}

export const OUTCOME_LABELS: Record<DisputeOutcome, string> = {
  refund_full: "Full refund to student",
  refund_partial: "Partial refund",
  release_to_tutor: "Release payment to tutor",
  split: "Split between student and tutor",
};

export const STATUS_LABELS: Record<DisputeStatus, string> = {
  open: "Open",
  under_investigation: "Under review",
  action_taken: "Being finalised",
  resolved: "Resolved",
  dismissed: "Dismissed",
};

export const FINANCE_TASK_LABELS: Record<FinanceTask["type"], string> = {
  manual_refund: "Manual refund",
  refund_settlement: "Settle partial refund (gateway side)",
  adjust_payout: "Adjust payout",
  payout_recovery: "Payout recovery",
  reverse_refund_request: "Reverse refund request",
  payment_verification: "Verify payment",
};

/** API refusals that are explanations rather than failures. */
export function isUnderVerification(code?: string): boolean {
  return code === "PAYMENT_UNDER_VERIFICATION";
}

/** Friendly copy for dispute-open refusals the API reports with a code. The API message is the fallback. */
export function describeRaiseRefusal(code: string | undefined, message: string, data: Record<string, unknown> = {}): string {
  switch (code) {
    case "PAYMENT_UNDER_VERIFICATION":
      return "Your payment is received and is being verified by our finance team, so a billing dispute can't be opened yet. We have asked finance to prioritise it and you will be notified once it is confirmed. You can then raise the dispute if you still need to. Safety reports are not affected and can be filed at any time.";
    case "INVALID_PAYMENT_STATE_FOR_DISPUTE":
      return message;
    case "DISPUTE_WINDOW_CLOSED":
      return `${message} Contact support if you believe this is a mistake.`;
    case "INVALID_DISPUTE_AMOUNT":
      return typeof data.cap === "number" ? `The disputed amount must be more than 0 and at most ${data.cap}.` : message;
    default:
      return message;
  }
}

export function isHttpsUrl(value: string): boolean {
  return /^https:\/\/\S{3,1000}$/.test(value.trim());
}

export interface AttachmentDraft { url: string; name: string }

export interface AttachmentCheck {
  attachments: DisputeAttachment[];
  /** One entry per draft row index with a problem. */
  errors: Record<number, string>;
}

/** Drops fully empty rows, enforces https and the 5-item cap. */
export function checkAttachmentDrafts(drafts: AttachmentDraft[]): AttachmentCheck {
  const errors: Record<number, string> = {};
  const attachments: DisputeAttachment[] = [];
  drafts.forEach((d, i) => {
    const url = d.url.trim();
    const name = d.name.trim();
    if (!url && !name) return;
    if (!isHttpsUrl(url)) { errors[i] = "Enter a link that starts with https://"; return; }
    attachments.push(name ? { url, name: name.slice(0, 200) } : { url });
  });
  if (attachments.length > MAX_DISPUTE_ATTACHMENTS) {
    errors[MAX_DISPUTE_ATTACHMENTS] = `Attach at most ${MAX_DISPUTE_ATTACHMENTS} links.`;
  }
  return { attachments, errors };
}

export function formatMoney(amount: number | undefined, currency = "PKR"): string {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "-";
  return `${currency} ${amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

export function formatDate(value?: string): string {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function isPastDue(value?: string, now: Date = new Date()): boolean {
  if (!value) return false;
  const d = new Date(value);
  return !Number.isNaN(d.getTime()) && d.getTime() < now.getTime();
}

/** Resolve-form validation mirroring planOutcome(): the API stays authoritative. */
export function validateResolution(input: { outcome: DisputeOutcome | ""; reason: string; refundAmount: string }, cap?: number): { reason?: string; outcome?: string; refundAmount?: string } {
  const errors: { reason?: string; outcome?: string; refundAmount?: string } = {};
  if (!input.outcome) errors.outcome = "Choose an outcome.";
  if (input.reason.trim().length < MIN_DECISION_REASON) errors.reason = `Write at least ${MIN_DECISION_REASON} characters explaining the decision.`;
  if (input.outcome === "refund_partial" || input.outcome === "split") {
    const n = Number(input.refundAmount);
    if (!input.refundAmount.trim() || !Number.isFinite(n) || n <= 0) errors.refundAmount = "Enter a refund amount greater than 0.";
    else if (typeof cap === "number" && n > cap) errors.refundAmount = `The refund can't exceed the disputed amount (${cap}).`;
    else if (input.outcome === "split" && typeof cap === "number" && n >= cap) errors.refundAmount = "A split must leave a remainder for the tutor; use a full refund instead.";
  }
  return errors;
}
