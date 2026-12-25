"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, RefreshCw, UserCheck, ShieldCheck } from "lucide-react";
import api from "@/lib/axios";
import { useAuth } from "@/context/AuthContext";
import { showSuccess, showError } from "@/lib/toast";
import { UI_COLORS } from "@/lib/brand";

type ReviewStatus = "pending" | "in_review";
type Reason = "missing_date_of_birth" | "incorrect_date_of_birth" | "guardian_contact_recovery";

interface AgeReviewItem {
  _id: string;
  student: { _id: string; name: string; email: string; countryCode?: string } | null;
  reason: Reason;
  status: ReviewStatus;
  assignedTo?: { _id: string; name: string } | null;
  assignedAt?: string;
  evidenceCheckedBy?: string;
  evidenceCheckedAt?: string;
  createdAt: string;
}

interface Pagination { page: number; limit: number; total: number; pages: number }

const REASON_LABEL: Record<Reason, string> = {
  missing_date_of_birth: "Missing date of birth",
  incorrect_date_of_birth: "Incorrect date of birth",
  guardian_contact_recovery: "Guardian contact recovery",
};

// Backend error codes -> plain-language messages (the API returns codes, not prose).
const ERROR_MESSAGE: Record<string, string> = {
  REVIEW_NOT_PENDING: "Someone else already claimed this review.",
  REVIEW_ALREADY_CLOSED_OR_MISSING: "This review is closed, or it is claimed by another reviewer.",
  REVIEW_NOT_ASSIGNED: "Only the assigned reviewer can record evidence for this review.",
  VERIFICATION_NOT_READY: "Nothing to approve: evidence must be recorded by a different reviewer first.",
  INDEPENDENT_SUPERVISOR_REQUIRED: "Only a super admin who did not check the evidence can approve.",
  SUPERVISOR_REQUIRED: "Only a super admin can reassign a review.",
  INELIGIBLE_REVIEWER: "That user cannot review age cases.",
  REVIEW_NOT_IN_PROGRESS: "The review must be claimed before it can be reassigned.",
  INVALID_DATE_OF_BIRTH: "Enter a valid date of birth that is not in the future.",
  INVALID_VERIFICATION_PROPOSAL: "Enter a date and an evidence reference (8-120 letters, numbers, _ or -).",
};

const apiError = (err: unknown, fallback: string): string => {
  const data = (err as { response?: { data?: { code?: string; message?: string } } })?.response?.data;
  return (data?.code && ERROR_MESSAGE[data.code]) || data?.message || fallback;
};

const badge = (status: ReviewStatus) => ({
  padding: "0.2rem 0.5rem", borderRadius: "0.3rem", fontSize: "0.75rem", textTransform: "uppercase" as const,
  backgroundColor: status === "pending" ? "#fef3c7" : "#dbeafe",
  color: status === "pending" ? "#92400e" : "#1e40af",
});

const btn = (primary = false, disabled = false) => ({
  padding: "0.4rem 0.8rem", borderRadius: "0.3rem", fontSize: "0.8rem",
  border: `1px solid ${primary ? UI_COLORS.primary : UI_COLORS.border}`,
  backgroundColor: primary ? UI_COLORS.primary : "white",
  color: primary ? "white" : UI_COLORS.gray600,
  cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.6 : 1,
});

const input = { padding: "0.4rem 0.6rem", borderRadius: "0.3rem", border: `1px solid ${UI_COLORS.border}`, fontSize: "0.82rem" };

type Panel = { id: string; kind: "close" | "dob" | "reassign" } | null;

export default function AgeReviewsPage() {
  const { user } = useAuth();
  const isSuperAdmin = user?.adminRole === "super_admin";

  const [reviews, setReviews] = useState<AgeReviewItem[]>([]);
  const [pagination, setPagination] = useState<Pagination>({ page: 1, limit: 25, total: 0, pages: 1 });
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<"all" | ReviewStatus>("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [resolution, setResolution] = useState<"referred_to_support" | "duplicate_request">("referred_to_support");
  const [dob, setDob] = useState("");
  const [evidenceRef, setEvidenceRef] = useState("");
  const [reviewerId, setReviewerId] = useState("");

  const fetchReviews = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get(`/admin/safety/age-reviews?page=${page}&limit=25`);
      setReviews(res.data.reviews || []);
      if (res.data.pagination) setPagination(res.data.pagination);
    } catch (err) {
      showError(apiError(err, "Failed to load age reviews."));
    } finally {
      setLoading(false);
    }
  }, [page]);

  useEffect(() => { fetchReviews(); }, [fetchReviews]);

  const act = async (id: string, request: () => Promise<unknown>, okMessage: string, failMessage: string) => {
    setBusy(id);
    try {
      await request();
      showSuccess(okMessage);
      setPanel(null);
      await fetchReviews();
    } catch (err) {
      showError(apiError(err, failMessage));
    } finally {
      setBusy(null);
    }
  };

  const base = (id: string) => `/admin/safety/age-reviews/${id}`;
  const visible = reviews.filter((r) => statusFilter === "all" || r.status === statusFilter);

  const renderActions = (r: AgeReviewItem) => {
    const mine = !!r.assignedTo && r.assignedTo._id === user?._id;
    const dobCase = r.reason !== "guardian_contact_recovery";
    const awaitingApproval = !!r.evidenceCheckedAt;
    const approverOk = isSuperAdmin && r.evidenceCheckedBy !== user?._id;
    const disabled = busy === r._id;
    return (
      <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
        {r.status === "pending" && (
          <button style={btn(true, disabled)} disabled={disabled}
            onClick={() => act(r._id, () => api.post(`${base(r._id)}/claim`), "Age review claimed.", "Failed to claim age review.")}>
            Claim
          </button>
        )}
        {r.status === "pending" && (
          <button style={btn(false, disabled)} disabled={disabled} onClick={() => setPanel({ id: r._id, kind: "close" })}>Close</button>
        )}
        {r.status === "in_review" && mine && (
          <>
            {dobCase && <button style={btn(false, disabled)} disabled={disabled} onClick={() => setPanel({ id: r._id, kind: "dob" })}>Record evidence</button>}
            <button style={btn(false, disabled)} disabled={disabled} onClick={() => setPanel({ id: r._id, kind: "close" })}>Close</button>
          </>
        )}
        {r.status === "in_review" && awaitingApproval && approverOk && (
          <button style={btn(true, disabled)} disabled={disabled}
            onClick={() => {
              if (!window.confirm("Approve the verified date of birth? This updates the student's age and RESETS guardian consent.")) return;
              void act(r._id, () => api.post(`${base(r._id)}/approve-dob`), "Date of birth approved; guardian consent reset.", "Failed to approve.");
            }}>
            <ShieldCheck size={13} style={{ verticalAlign: "-2px" }} /> Approve DOB
          </button>
        )}
        {r.status === "in_review" && isSuperAdmin && (
          <button style={btn(false, disabled)} disabled={disabled} onClick={() => setPanel({ id: r._id, kind: "reassign" })}>Reassign</button>
        )}
      </div>
    );
  };

  const renderPanel = (r: AgeReviewItem) => {
    if (!panel || panel.id !== r._id) return null;
    const disabled = busy === r._id;
    return (
      <tr key={`${r._id}-panel`} style={{ backgroundColor: UI_COLORS.gray50 }}>
        <td colSpan={6} style={{ padding: "0.75rem 1rem" }}>
          {panel.kind === "close" && (
            <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ fontSize: "0.82rem", color: UI_COLORS.gray600 }}>Outcome</label>
              <select value={resolution} onChange={(e) => setResolution(e.target.value as typeof resolution)} style={input}>
                <option value="referred_to_support">Referred to support for secure verification</option>
                <option value="duplicate_request">Duplicate request</option>
              </select>
              <span style={{ fontSize: "0.75rem", color: UI_COLORS.gray500 }}>Closing does not change the student&apos;s age or consent.</span>
              <button style={btn(true, disabled)} disabled={disabled}
                onClick={() => act(r._id, () => api.post(`${base(r._id)}/close`, { resolution }), "Age review closed.", "Failed to close age review.")}>Confirm close</button>
              <button style={btn()} onClick={() => setPanel(null)}>Cancel</button>
            </div>
          )}
          {panel.kind === "dob" && (
            <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ fontSize: "0.82rem", color: UI_COLORS.gray600 }}>Verified date of birth</label>
              <input type="date" value={dob} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDob(e.target.value)} style={input} />
              <label style={{ fontSize: "0.82rem", color: UI_COLORS.gray600 }}>Evidence reference</label>
              <input type="text" value={evidenceRef} maxLength={120} placeholder="e.g. VER-2031-00123" onChange={(e) => setEvidenceRef(e.target.value)} style={input} />
              <span style={{ fontSize: "0.75rem", color: UI_COLORS.gray500 }}>Reference only; never paste documents or ID numbers. A second super admin must approve.</span>
              <button style={btn(true, disabled || !dob || !evidenceRef)} disabled={disabled || !dob || !evidenceRef}
                onClick={() => act(r._id, () => api.post(`${base(r._id)}/dob-proposal`, { dateOfBirth: dob, evidenceReference: evidenceRef.trim() }),
                  "Evidence recorded. Awaiting independent approval.", "Failed to record evidence.")}>Record</button>
              <button style={btn()} onClick={() => setPanel(null)}>Cancel</button>
            </div>
          )}
          {panel.kind === "reassign" && (
            <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ fontSize: "0.82rem", color: UI_COLORS.gray600 }}>New reviewer user ID</label>
              <input type="text" value={reviewerId} maxLength={24} onChange={(e) => setReviewerId(e.target.value.trim())} style={{ ...input, width: 240 }} />
              <button style={btn(true, disabled || reviewerId.length !== 24)} disabled={disabled || reviewerId.length !== 24}
                onClick={() => act(r._id, () => api.post(`${base(r._id)}/reassign`, { reviewerId }), "Review reassigned.", "Failed to reassign.")}>Reassign</button>
              <button style={btn()} onClick={() => setPanel(null)}>Cancel</button>
            </div>
          )}
        </td>
      </tr>
    );
  };

  return (
    <div style={{ padding: "1.5rem", maxWidth: 1200, margin: "0 auto" }}>
      <Link href="/admin" style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.8rem", color: UI_COLORS.gray500, textDecoration: "none", marginBottom: "0.5rem" }}>
        <ArrowLeft size={14} /> Admin
      </Link>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "0.5rem" }}>
        <h1 style={{ color: UI_COLORS.gray600, margin: 0, display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <UserCheck size={22} /> Age Reviews
          <span style={{ fontSize: "0.85rem", color: UI_COLORS.gray500 }}>{pagination.total} open</span>
        </h1>
        <button style={btn()} onClick={() => fetchReviews()}><RefreshCw size={13} style={{ verticalAlign: "-2px" }} /> Refresh</button>
      </div>
      <p style={{ fontSize: "0.8rem", color: UI_COLORS.gray500, marginTop: 0 }}>
        Student requests to fix a missing or wrong date of birth, or to recover guardian contact. A date of birth change needs
        evidence checked by one reviewer and approval by a different super admin, and always resets guardian consent.
      </p>

      <div style={{ display: "flex", gap: "0.75rem", marginBottom: "1rem", flexWrap: "wrap" }}>
        {(["all", "pending", "in_review"] as const).map((s) => (
          <button key={s} onClick={() => setStatusFilter(s)}
            style={{ ...btn(statusFilter === s), fontSize: "0.82rem", padding: "0.45rem 0.9rem" }}>
            {s.replace("_", " ").toUpperCase()}
          </button>
        ))}
      </div>

      {loading ? (
        <div style={{ color: UI_COLORS.gray500, padding: "2rem" }}>Loading age reviews…</div>
      ) : visible.length === 0 ? (
        <div style={{ color: UI_COLORS.gray500, padding: "2rem" }}>No open age reviews.</div>
      ) : (
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ borderBottom: `2px solid ${UI_COLORS.border}`, textAlign: "left" }}>
              {["Student", "Reason", "Status", "Assigned", "Opened", "Actions"].map((h) => (
                <th key={h} style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.8rem" }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.flatMap((r) => [
              <tr key={r._id} style={{ borderBottom: `1px solid ${UI_COLORS.border}` }}>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray600 }}>
                  {r.student?.name ?? "Unknown student"}
                  <div style={{ color: UI_COLORS.gray500, fontSize: "0.78rem" }}>{r.student?.email}{r.student?.countryCode ? ` · ${r.student.countryCode}` : ""}</div>
                </td>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.85rem" }}>{REASON_LABEL[r.reason] ?? r.reason}</td>
                <td style={{ padding: "0.75rem" }}>
                  <span style={badge(r.status)}>{r.status.replace("_", " ")}</span>
                  {r.evidenceCheckedAt && <div style={{ fontSize: "0.72rem", color: "#065f46", marginTop: 2 }}>Evidence recorded · awaiting approval</div>}
                </td>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.85rem" }}>{r.assignedTo?.name ?? "Unassigned"}</td>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray500, fontSize: "0.8rem" }}>{new Date(r.createdAt).toLocaleDateString()}</td>
                <td style={{ padding: "0.75rem" }}>{renderActions(r)}</td>
              </tr>,
              renderPanel(r),
            ])}
          </tbody>
        </table>
      )}

      {pagination.pages > 1 && (
        <div style={{ display: "flex", gap: "0.75rem", alignItems: "center", marginTop: "1rem" }}>
          <button style={btn(false, page <= 1)} disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
          <span style={{ fontSize: "0.8rem", color: UI_COLORS.gray500 }}>Page {pagination.page} of {pagination.pages}</span>
          <button style={btn(false, page >= pagination.pages)} disabled={page >= pagination.pages} onClick={() => setPage((p) => p + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}
