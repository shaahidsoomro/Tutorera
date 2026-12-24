// Types and helpers for the tutor payout recovery screens (admin console + tutor dashboard).
// API shapes follow tutorera-backend tutorRecovery.service / tutorRecovery.routes (PR #96).

export type RecoveryStatus = "pending_batch" | "open" | "partially_recovered" | "recovered" | "written_off" | "cancelled";
export type RecoverySource = "refund_request" | "billing_dispute" | "guarantee_claim" | "manual";
export type RecoveryHistoryAction = "created" | "offset_applied" | "offset_reversed" | "activated" | "written_off" | "cancelled";

export const RECOVERY_STATUSES: RecoveryStatus[] = ["pending_batch", "open", "partially_recovered", "recovered", "written_off", "cancelled"];

export const RECOVERY_STATUS_LABELS: Record<RecoveryStatus, string> = {
  pending_batch: "Pending batch",
  open: "Open",
  partially_recovered: "Partially recovered",
  recovered: "Recovered",
  written_off: "Written off",
  cancelled: "Cancelled",
};

export const RECOVERY_SOURCE_LABELS: Record<RecoverySource, string> = {
  refund_request: "Refund request",
  billing_dispute: "Billing dispute",
  guarantee_claim: "Guarantee claim",
  manual: "Manual",
};

export const RECOVERY_ACTION_LABELS: Record<RecoveryHistoryAction, string> = {
  created: "Created",
  offset_applied: "Offset applied to payout",
  offset_reversed: "Offset reversed (payout failed)",
  activated: "Activated (payout confirmed)",
  written_off: "Written off",
  cancelled: "Cancelled",
};

export const MIN_RECOVERY_REASON = 12;

export interface RecoveryHistoryEntry {
  at: string;
  action: RecoveryHistoryAction;
  amount?: number;
  payout?: string;
  transferRef?: string;
  actor?: string;
  note?: string;
}

/** GET /admin/finance/tutor-recoveries items and /:id (detail adds `history`). */
export interface AdminRecovery {
  _id: string;
  tutor?: { _id?: string; name?: string; email?: string } | string;
  booking?: string;
  source: RecoverySource;
  sourceId?: string;
  currency: string;
  countryCode?: string;
  amountOwed: number;
  amountRecovered: number;
  amountWrittenOff: number;
  outstanding: number;
  status: RecoveryStatus;
  staleRecovery?: boolean;
  lastProgressAt?: string;
  writeOffReason?: string;
  cancelReason?: string;
  history?: RecoveryHistoryEntry[];
  createdAt: string;
}

export interface AdminRecoveryList {
  items: AdminRecovery[];
  total: number;
  page: number;
  pages: number;
  counts: Partial<Record<RecoveryStatus, number>>;
}

/** GET /tutors/me/recoveries. Redacted: no student identity, notes or admin ids. */
export interface MyRecoveryItem {
  id: string;
  bookingRef: string;
  reasonType: "refund" | "billing_dispute" | "guarantee_claim" | "adjustment";
  currency: string;
  amountOwed: number;
  amountRecovered: number;
  amountWrittenOff: number;
  outstanding: number;
  amountPendingConfirmation?: number;
  status: Exclude<RecoveryStatus, "pending_batch"> | "pending_confirmation";
  createdAt: string;
  offsets: { type: "applied" | "reversed"; amount?: number; transferRef?: string; at: string }[];
}

export interface MyRecoveries {
  items: MyRecoveryItem[];
  outstandingByCurrency: Record<string, number>;
  pendingConfirmationByCurrency: Record<string, number>;
}

export function formatRecoveryMoney(amount: number | undefined, currency = "PKR"): string {
  return `${currency} ${Number(amount || 0).toLocaleString("en-PK", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

export function formatRecoveryDate(value?: string): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "numeric" });
}

export function formatRecoveryDateTime(value?: string): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-PK", { dateStyle: "medium", timeStyle: "short" });
}

/** Cancel is only offered while nothing was recovered or written off (open / pending_batch). */
export function canCancelRecovery(r: Pick<AdminRecovery, "status" | "amountRecovered" | "amountWrittenOff">): boolean {
  return (r.status === "open" || r.status === "pending_batch") && r.amountRecovered === 0 && r.amountWrittenOff === 0;
}

/** Write-off applies to a live receivable that still has a balance (pending_batch is not eligible). */
export function canWriteOffRecovery(r: Pick<AdminRecovery, "status" | "outstanding">): boolean {
  return (r.status === "open" || r.status === "partially_recovered") && r.outstanding > 0;
}
