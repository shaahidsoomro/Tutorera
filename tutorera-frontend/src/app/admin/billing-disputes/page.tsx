"use client";
import { AdminEmptyState, AdminErrorState } from "@/components/admin/AdminUI";
import api from "@/lib/axios";
import { apiErrorMessage } from "@/lib/api-errors";
import { STATUS_LABELS, OUTCOME_LABELS, formatDate, formatMoney, isPastDue, type AdminDisputeRow, type DisputeStatus } from "@/lib/billing-disputes";
import { STATUS_COLORS, TEXT_COLORS, UI_COLORS } from "@/lib/brand";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

const C = UI_COLORS;
const STATUSES: ("" | DisputeStatus)[] = ["", "open", "under_investigation", "resolved"];

function Pill({ children, tone }: { children: React.ReactNode; tone: keyof typeof STATUS_COLORS }) {
  const s = STATUS_COLORS[tone];
  return <span style={{ padding: "0.15rem 0.6rem", borderRadius: 999, fontSize: "0.72rem", fontWeight: 700, background: s.bg, color: s.color, border: `1px solid ${s.border}`, whiteSpace: "nowrap" }}>{children}</span>;
}

export default function BillingDisputesPage() {
  const [rows, setRows] = useState<AdminDisputeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"" | DisputeStatus>("open");
  const [recoveryOnly, setRecoveryOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);

  const load = useCallback(() => {
    setLoading(true);
    setError("");
    const params: Record<string, string> = { page: String(page), limit: "20" };
    if (status) params.status = status;
    if (recoveryOnly) params.recoveryRequired = "true";
    api.get("/admin/billing-disputes", { params })
      .then((res) => { setRows(res.data.cases ?? []); setPages(res.data.pages || 1); setTotal(res.data.total || 0); })
      .catch((err) => { setRows([]); setError(apiErrorMessage(err, "Failed to load billing disputes.")); })
      .finally(() => setLoading(false));
  }, [page, status, recoveryOnly]);

  useEffect(() => { load(); }, [load]);

  return (
    <div style={{ padding: "2rem" }}>
      <h1 style={{ fontSize: "1.5rem", fontWeight: 800, color: C.primary, margin: 0 }}>Billing Disputes</h1>
      <p style={{ color: C.gray500, fontSize: "0.875rem", margin: "0.25rem 0 1.25rem" }}>Payment disputes raised by students, parents and tutors, ordered by the decision deadline (SLA).</p>

      <div style={{ display: "flex", gap: "1rem", flexWrap: "wrap", alignItems: "center", marginBottom: "1.25rem" }}>
        <label style={{ fontSize: "0.8rem", fontWeight: 700, color: C.primary }}>Status{" "}
          <select value={status} onChange={(e) => { setStatus(e.target.value as typeof status); setPage(1); }} style={{ marginLeft: 6, padding: "0.5rem", border: `1px solid ${C.border}`, borderRadius: 6 }}>
            {STATUSES.map((s) => <option key={s || "all"} value={s}>{s ? STATUS_LABELS[s] : "All"}</option>)}
          </select>
        </label>
        <label style={{ fontSize: "0.8rem", fontWeight: 700, color: C.primary, display: "flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={recoveryOnly} onChange={(e) => { setRecoveryOnly(e.target.checked); setPage(1); }} /> Recovery required only
        </label>
        <span style={{ marginLeft: "auto", color: C.gray500, fontSize: "0.8rem" }}>{total} dispute{total === 1 ? "" : "s"}</span>
      </div>

      {error && <div style={{ marginBottom: "1rem" }}><AdminErrorState message={error} onRetry={load} /></div>}

      {loading ? (
        <div role="status" aria-label="Loading disputes" style={{ textAlign: "center", padding: "4rem" }}><div aria-hidden="true" style={{ width: 36, height: 36, border: `3px solid ${C.accent}`, borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite", margin: "0 auto" }} /><style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style></div>
      ) : rows.length === 0 ? (
        !error && <AdminEmptyState title="No billing disputes" description="Nothing matches these filters." />
      ) : (
        <div style={{ overflowX: "auto", background: C.surface, border: `1px solid ${C.border}`, borderRadius: "0.875rem" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" }}>
            <caption style={{ display: "none" }}>Billing disputes</caption>
            <thead style={{ background: C.gray50 }}>
              <tr>{["Case", "Raised by", "Amount", "Status", "Decision due (SLA)", "Statements due", "Flags"].map((h) => <th key={h} scope="col" style={{ textAlign: "left", padding: "0.75rem 1rem", fontSize: "0.72rem", textTransform: "uppercase", letterSpacing: "0.05em", color: TEXT_COLORS.muted }}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const open = r.status === "open" || r.status === "under_investigation";
                const overdue = open && isPastDue(r.slaDueAt);
                const pendingAppeal = r.appeals?.some((a) => a.status === "pending");
                return (
                  <tr key={r._id} style={{ borderTop: `1px solid ${C.border}` }}>
                    <td style={{ padding: "0.9rem 1rem" }}><Link href={`/admin/billing-disputes/${r._id}`} style={{ color: C.accent, fontWeight: 700 }}>{r.caseId}</Link><div style={{ color: C.gray500, fontSize: "0.72rem" }}>{formatDate(r.createdAt)}</div></td>
                    <td style={{ padding: "0.9rem 1rem", textTransform: "capitalize" }}>{r.raisedByRole ?? "-"}</td>
                    <td style={{ padding: "0.9rem 1rem" }}>{formatMoney(r.disputedAmount)}</td>
                    <td style={{ padding: "0.9rem 1rem" }}><Pill tone={r.status === "resolved" ? "success" : "warning"}>{STATUS_LABELS[r.status] ?? r.status}</Pill>{r.resolution?.outcome && <div style={{ color: C.gray500, fontSize: "0.72rem", marginTop: 2 }}>{OUTCOME_LABELS[r.resolution.outcome]}</div>}</td>
                    <td style={{ padding: "0.9rem 1rem", color: overdue ? STATUS_COLORS.danger.color : undefined, fontWeight: overdue ? 700 : 400 }}>{formatDate(r.slaDueAt)}{overdue ? " (overdue)" : ""}</td>
                    <td style={{ padding: "0.9rem 1rem" }}>{formatDate(r.responseDeadlineAt)}</td>
                    <td style={{ padding: "0.9rem 1rem" }}><div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>{r.recoveryRequired && <Pill tone="danger">Recovery required</Pill>}{pendingAppeal && <Pill tone="purple">Appeal pending</Pill>}</div></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!loading && pages > 1 && (
        <div style={{ display: "flex", justifyContent: "center", gap: "0.5rem", marginTop: "1.5rem", alignItems: "center" }}>
          <button type="button" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1} style={{ padding: "0.5rem 1rem", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, cursor: page <= 1 ? "not-allowed" : "pointer" }}>Previous</button>
          <span style={{ fontSize: "0.85rem", color: C.gray500 }}>Page {page} of {pages}</span>
          <button type="button" onClick={() => setPage((p) => Math.min(pages, p + 1))} disabled={page >= pages} style={{ padding: "0.5rem 1rem", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, cursor: page >= pages ? "not-allowed" : "pointer" }}>Next</button>
        </div>
      )}
    </div>
  );
}
