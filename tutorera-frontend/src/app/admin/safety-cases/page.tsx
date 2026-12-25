"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  ShieldAlert, ArrowLeft, RefreshCw, AlertCircle, CheckCircle,
  Clock, Send,
} from "lucide-react";
import api from "@/lib/axios";
import { useAuth } from "@/context/AuthContext";
import { hasAdminPermission } from "@/lib/adminPermissions";
import {
  SAFETY_STATUS_LABELS, allowedStatusTransitions, apiErrorMessage, isClosedSafetyStatus, slaView,
} from "@/lib/safetyCases";
import { showSuccess, showError } from "@/lib/toast";
import { UI_COLORS, STATUS_COLORS, TEXT_COLORS } from "@/lib/brand";

// Stored values are never renamed; both refund values must display correctly.
// "refund_processed" is also the legacy value on rows written before settlement was tracked.
const SAFETY_ACTION_LABELS: Record<string, string> = {
  warning_issued: "Formal warning issued",
  account_suspended: "Account suspended",
  account_banned: "Account banned",
  refund_pending_settlement: "Refund approved - awaiting settlement",
  refund_processed: "Refund settled",
  none: "No action",
};
const safetyActionLabel = (action?: string): string => (action && SAFETY_ACTION_LABELS[action]) || action || "No action";

interface SafetyCaseItem {
  _id: string;
  caseId: string;
  reporter?: { name: string; email: string; avatar?: string };
  reportedUser: { _id: string; name: string; email: string; role: string };
  category: string;
  severity: "critical" | "high" | "medium" | "low";
  status: "open" | "under_investigation" | "action_taken" | "resolved" | "dismissed";
  caseType?: "billing_dispute";
  evidence: { type: string; url?: string; note?: string; submittedAt: string }[];
  actionTaken?: string;
  resolutionSummary?: string;
  createdAt: string;
  assignedOfficer?: { _id: string; name: string } | null;
  internalNotes?: { _id?: string; author?: { _id?: string; name?: string } | string; text: string; createdAt: string }[];
  slaDueAt?: string;
  slaOverdue?: boolean;
  slaRemainingMs?: number | null;
}

interface Officer { _id: string; name: string; adminRole?: string }

const SLA_TONES = {
  overdue: { bg: STATUS_COLORS.danger.bg, color: STATUS_COLORS.danger.color },
  soon: { bg: STATUS_COLORS.warning.bg, color: STATUS_COLORS.warning.color },
  ok: { bg: STATUS_COLORS.neutral.bg, color: TEXT_COLORS.muted },
} as const;

function SlaBadge({ c }: { c: SafetyCaseItem }) {
  const v = slaView(c);
  if (v.tone === "none") return null;
  const tone = SLA_TONES[v.tone];
  return (
    <span
      data-testid="sla-badge"
      data-sla-tone={v.tone}
      title={c.slaDueAt ? `Response target: ${new Date(c.slaDueAt).toLocaleString()}` : undefined}
      style={{ display: "inline-flex", alignItems: "center", gap: "0.25rem", padding: "0.15rem 0.5rem", borderRadius: "999px", fontSize: "0.72rem", fontWeight: 800, backgroundColor: tone.bg, color: tone.color }}
    >
      <Clock size={11} aria-hidden="true" /> {v.label}
    </span>
  );
}

function SafetyCasesContent() {
  const searchParams = useSearchParams();
  const initialStatus = searchParams.get("status") || "all";
  const { user } = useAuth();
  const adminRole = (user as { adminRole?: string } | null)?.adminRole;
  const adminPerms = (user as { adminPermissions?: string[] } | null)?.adminPermissions;
  const canUpdate = hasAdminPermission(adminRole, adminPerms, "safety.update");
  const canResolve = hasAdminPermission(adminRole, adminPerms, "safety.resolve");

  const [cases, setCases] = useState<SafetyCaseItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState(initialStatus);
  const [selectedCase, setSelectedCase] = useState<SafetyCaseItem | null>(null);
  const [resolutionAction, setResolutionAction] = useState("warning_issued");
  const [resolutionSummary, setResolutionSummary] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [overdueCount, setOverdueCount] = useState(0);
  const [officers, setOfficers] = useState<Officer[]>([]);
  const [noteText, setNoteText] = useState("");

  useEffect(() => {
    const s = searchParams.get("status");
    if (s) setFilterStatus(s);
  }, [searchParams]);

  const fetchCases = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const params = new URLSearchParams();
      if (filterStatus !== "all") params.set("status", filterStatus);
      if (overdueOnly) params.set("overdue", "true");
      const qs = params.toString();
      const res = await api.get(`/admin/safety/cases${qs ? `?${qs}` : ""}`);
      const list: SafetyCaseItem[] = res.data.cases || [];
      setCases(list);
      setOverdueCount(res.data.overdueCount ?? 0);
      // Keep an open case panel in sync with the refreshed data.
      setSelectedCase((cur) => (cur ? list.find((x) => x._id === cur._id) ?? null : cur));
    } catch (err) {
      console.error("Failed to load safety cases:", err);
      showError(apiErrorMessage(err, "Failed to load safety cases."));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchCases();
  }, [filterStatus, overdueOnly]);

  useEffect(() => {
    if (!canUpdate) return;
    api.get("/admin/safety/officers")
      .then((res) => setOfficers(res.data.officers || []))
      .catch((err) => showError(apiErrorMessage(err, "Could not load the officer list.")));
  }, [canUpdate]);

  // Runs one mutation on the open case, then refreshes list + panel. Errors keep the panel open.
  const runCaseAction = async (label: string, fn: () => Promise<unknown>): Promise<boolean> => {
    setSubmitting(true);
    try {
      await fn();
      showSuccess(label);
      await fetchCases(true);
      return true;
    } catch (err) {
      showError(apiErrorMessage(err, "Action failed."));
      // A 404/409 means the case moved or left our scope: reload so the panel shows the truth.
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 404 || status === 409) await fetchCases(true);
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const handleAssign = (officerId: string) => {
    if (!selectedCase) return;
    return runCaseAction(officerId ? "Case assigned." : "Case unassigned.", () =>
      api.patch(`/admin/safety/cases/${selectedCase._id}/assign`, { assignedOfficerId: officerId || null }));
  };

  const handleStatus = (status: string) => {
    if (!selectedCase) return;
    return runCaseAction(`Moved to ${SAFETY_STATUS_LABELS[status] ?? status}.`, () =>
      api.patch(`/admin/safety/cases/${selectedCase._id}/status`, { status }));
  };

  const handleAddNote = async () => {
    if (!selectedCase || !noteText.trim()) return;
    if (await runCaseAction("Note added.", () => api.post(`/admin/safety/cases/${selectedCase._id}/notes`, { text: noteText.trim() }))) {
      setNoteText("");
    }
  };

  const handleDismiss = async () => {
    if (!selectedCase) return;
    if (await runCaseAction(`Safety case ${selectedCase.caseId} dismissed.`, () =>
      api.post(`/admin/safety/cases/${selectedCase._id}/dismiss`, { reason: resolutionSummary.trim() }))) {
      setResolutionSummary("");
    }
  };

  const handleResolveCase = async () => {
    if (!selectedCase) return;
    setSubmitting(true);
    try {
      if (resolutionAction === "account_suspended" || resolutionAction === "account_banned") {
        await api.post(`/admin/users/${selectedCase.reportedUser._id}/enforcement`, {
          action: resolutionAction === "account_suspended" ? "suspend" : "ban",
          reason: resolutionSummary.trim(),
          safetyCaseId: selectedCase._id,
        });
        showSuccess(`Safety case ${selectedCase.caseId} resolved and account enforcement applied.`);
        setSelectedCase(null);
        setResolutionSummary("");
        fetchCases();
        return;
      }
      await api.post(`/admin/safety/cases/${selectedCase._id}/resolve`, {
        actionTaken: resolutionAction,
        resolutionSummary,
        // The refund option queues an approved refund request for finance; it does not move money.
        ...(resolutionAction === "refund_pending_settlement" ? { paymentAction: "refund" } : {}),
      });
      showSuccess(`Safety case ${selectedCase.caseId} resolved.`);
      setSelectedCase(null);
      setResolutionSummary("");
      fetchCases();
    } catch (err) {
      showError(apiErrorMessage(err, "Failed to resolve safety case."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ padding: "1.75rem 2rem" }}>
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "1.5rem", flexWrap: "wrap", gap: "1rem" }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.25rem" }}>
            <Link href="/admin" style={{ color: TEXT_COLORS.muted, textDecoration: "none", display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: "0.82rem", fontWeight: 700 }}>
              <ArrowLeft size={14} /> Control Tower
            </Link>
            <span style={{ color: UI_COLORS.border }}>/</span>
            <span style={{ fontSize: "0.82rem", fontWeight: 700, color: STATUS_COLORS.purple.color }}>Trust & Safety</span>
          </div>
          <h1 style={{ fontSize: "1.5rem", fontWeight: 900, color: TEXT_COLORS.body, margin: 0 }}>
            Trust & Safety Case Management
          </h1>
          <p style={{ color: TEXT_COLORS.muted, fontSize: "0.85rem", margin: "0.2rem 0 0" }}>
            Investigate incidents, anti-circumvention flags, conduct complaints, and protect students & tutors.
          </p>
        </div>

        <button
          onClick={() => fetchCases()}
          disabled={loading}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "0.4rem",
            padding: "0.55rem 0.9rem",
            backgroundColor: UI_COLORS.surface,
            border: `1px solid ${UI_COLORS.border}`,
            borderRadius: "0.4rem",
            fontSize: "0.82rem",
            fontWeight: 700,
            cursor: "pointer",
          }}
        >
          <RefreshCw size={14} className={loading ? "spin" : ""} /> Refresh Cases
        </button>
      </div>

      {/* Filter Tabs */}
      <div role="tablist" aria-label="Filter safety cases by status" style={{ display: "flex", gap: "0.4rem", marginBottom: "1.25rem", flexWrap: "wrap", alignItems: "center" }}>
        {[
          { id: "all", label: `All Cases (${cases.length})` },
          { id: "open", label: "Open" },
          { id: "under_investigation", label: "Under Investigation" },
          { id: "action_taken", label: "Action Taken" },
          { id: "resolved", label: "Resolved" },
        ].map((f) => (
          <button
            key={f.id}
            role="tab"
            aria-selected={filterStatus === f.id}
            onClick={() => setFilterStatus(f.id)}
            style={{
              padding: "0.4rem 0.8rem",
              borderRadius: "999px",
              fontSize: "0.78rem",
              fontWeight: 700,
              border: "none",
              cursor: "pointer",
              backgroundColor: filterStatus === f.id ? TEXT_COLORS.body : STATUS_COLORS.neutral.bg,
              color: filterStatus === f.id ? UI_COLORS.surface : TEXT_COLORS.muted,
            }}
          >
            {f.label}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={overdueOnly}
          onClick={() => setOverdueOnly((v) => !v)}
          style={{
            marginLeft: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: "0.35rem",
            padding: "0.4rem 0.8rem",
            borderRadius: "999px",
            fontSize: "0.78rem",
            fontWeight: 700,
            cursor: "pointer",
            border: `1px solid ${STATUS_COLORS.danger.color}`,
            backgroundColor: overdueOnly ? STATUS_COLORS.danger.color : STATUS_COLORS.danger.bg,
            color: overdueOnly ? UI_COLORS.surface : STATUS_COLORS.danger.color,
          }}
        >
          <Clock size={13} aria-hidden="true" /> Overdue only{!overdueOnly && overdueCount > 0 ? ` (${overdueCount})` : ""}
        </button>
      </div>

      {/* Cases List */}
      <div style={{ backgroundColor: UI_COLORS.surface, borderRadius: "0.75rem", border: `1px solid ${UI_COLORS.border}`, overflow: "hidden" }}>
        {loading ? (
          <div style={{ padding: "3rem", textAlign: "center", color: TEXT_COLORS.muted }}>Loading Trust & Safety Cases…</div>
        ) : cases.length === 0 ? (
          <div style={{ padding: "3rem", textAlign: "center", color: STATUS_COLORS.success.color }}>
            <CheckCircle size={36} style={{ margin: "0 auto 0.75rem" }} />
            <strong style={{ display: "block", fontSize: "1rem" }}>No active safety incidents in this view!</strong>
            <span style={{ fontSize: "0.82rem", color: TEXT_COLORS.muted }}>Marketplace conduct is clean and monitored.</span>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column" }}>
            {cases.map((c, idx) => (
              <div
                key={c._id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "1.2rem 1.4rem",
                  borderBottom: idx < cases.length - 1 ? `1px solid ${STATUS_COLORS.neutral.bg}` : "none",
                  flexWrap: "wrap",
                  gap: "1rem",
                }}
              >
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", marginBottom: "0.3rem" }}>
                    <span style={{ fontFamily: "monospace", fontSize: "0.82rem", fontWeight: 800, color: UI_COLORS.accent }}>
                      {c.caseId}
                    </span>
                    <span
                      style={{
                        padding: "0.15rem 0.45rem",
                        borderRadius: "999px",
                        fontSize: "0.68rem",
                        fontWeight: 800,
                        textTransform: "uppercase",
                        backgroundColor:
                          c.severity === "critical"
                            ? STATUS_COLORS.danger.bg
                            : c.severity === "high"
                            ? STATUS_COLORS.warning.bg
                            : STATUS_COLORS.neutral.bg,
                        color:
                          c.severity === "critical"
                            ? STATUS_COLORS.danger.color
                            : c.severity === "high"
                            ? STATUS_COLORS.warning.color
                            : TEXT_COLORS.muted,
                      }}
                    >
                      {c.severity}
                    </span>
                    <span style={{ fontSize: "0.74rem", background: STATUS_COLORS.purple.bg, color: STATUS_COLORS.purple.color, padding: "0.15rem 0.5rem", borderRadius: "999px", fontWeight: 700 }}>
                      {c.category.replace(/_/g, " ")}
                    </span>
                    <SlaBadge c={c} />
                  </div>

                  <div style={{ fontSize: "0.8rem", color: TEXT_COLORS.muted, display: "flex", gap: "1.2rem", flexWrap: "wrap" }}>
                    <span>Reported User: <strong style={{ color: TEXT_COLORS.body }}>{c.reportedUser?.name}</strong> ({c.reportedUser?.role})</span>
                    <span>Reporter: <strong>{c.reporter?.name || "System Automated Flag"}</strong></span>
                    <span>Created: <strong>{new Date(c.createdAt).toLocaleDateString()}</strong></span>
                    <span>Status: <strong style={{ textTransform: "capitalize", color: c.status === "resolved" ? STATUS_COLORS.success.color : STATUS_COLORS.warning.color }}>{c.status.replace(/_/g, " ")}</strong></span>
                    <span>Officer: <strong>{c.assignedOfficer?.name || "Unassigned"}</strong></span>
                    {c.status === "resolved" && c.actionTaken && c.actionTaken !== "none" && (
                      <span>Action: <strong>{safetyActionLabel(c.actionTaken)}</strong></span>
                    )}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "0.5rem" }}>
                  <button
                    onClick={() => { setSelectedCase(c); setNoteText(""); setResolutionSummary(""); }}
                    style={{
                      padding: "0.45rem 0.85rem",
                      backgroundColor: TEXT_COLORS.body,
                      color: UI_COLORS.surface,
                      border: "none",
                      borderRadius: "0.4rem",
                      fontSize: "0.8rem",
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    {isClosedSafetyStatus(c.status) || !canUpdate ? "View Details" : "Investigate & Resolve"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Case Detail / Resolution Modal */}
      {selectedCase && (() => {
        const c = selectedCase;
        const closed = isClosedSafetyStatus(c.status);
        const isBilling = c.caseType === "billing_dispute";
        const transitions = canUpdate && !closed ? allowedStatusTransitions(c.status, c.caseType) : [];
        const showResolve = canResolve && !closed && !isBilling;
        const label = { display: "block", fontSize: "0.8rem", fontWeight: 700, color: TEXT_COLORS.secondary, marginBottom: "0.3rem" } as const;
        const field = { width: "100%", padding: "0.5rem", borderRadius: "0.4rem", border: `1px solid ${UI_COLORS.border}`, fontSize: "0.85rem" } as const;
        const section = { marginBottom: "1.1rem", paddingBottom: "1rem", borderBottom: `1px solid ${STATUS_COLORS.neutral.bg}` } as const;
        const btn = { padding: "0.45rem 0.85rem", backgroundColor: TEXT_COLORS.body, color: UI_COLORS.surface, border: "none", borderRadius: "0.4rem", fontWeight: 700, cursor: "pointer", fontSize: "0.8rem" } as const;
        return (
          <div role="dialog" aria-modal="true" aria-labelledby="safety-modal-title" style={{ position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.5)", zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: "1rem" }}>
            <div style={{ backgroundColor: UI_COLORS.surface, borderRadius: "0.75rem", padding: "1.5rem", width: "100%", maxWidth: "600px", maxHeight: "90vh", overflowY: "auto" }}>
              <h3 id="safety-modal-title" style={{ fontSize: "1.15rem", fontWeight: 800, margin: "0 0 0.5rem" }}>
                Case #{c.caseId} {closed ? "Details" : "Investigation"}
              </h3>
              <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", margin: "0 0 0.5rem" }}>
                <strong style={{ fontSize: "0.82rem" }}>{SAFETY_STATUS_LABELS[c.status] ?? c.status}</strong>
                <SlaBadge c={c} />
              </div>
              <p style={{ color: TEXT_COLORS.muted, fontSize: "0.82rem", margin: "0 0 1rem" }}>
                Reported User: <strong>{c.reportedUser?.name}</strong> ({c.reportedUser?.email})
              </p>
              {isBilling && (
                <p style={{ fontSize: "0.8rem", color: STATUS_COLORS.warning.color, margin: "0 0 1rem" }}>
                  This is a billing dispute. Decisions are made on the <Link href="/admin/disputes" style={{ fontWeight: 700 }}>Disputes</Link> page.
                </p>
              )}
              {closed && c.resolutionSummary && (
                <div style={section}>
                  <span style={label}>Resolution{c.actionTaken && c.actionTaken !== "none" ? ` — ${safetyActionLabel(c.actionTaken)}` : ""}</span>
                  <p style={{ margin: 0, fontSize: "0.85rem" }}>{c.resolutionSummary}</p>
                </div>
              )}

              {/* Assignment */}
              <div style={section}>
                <label htmlFor="safety-officer" style={label}>Assigned officer</label>
                {canUpdate && !closed ? (
                  <select
                    id="safety-officer"
                    value={c.assignedOfficer?._id ?? ""}
                    disabled={submitting}
                    onChange={(e) => handleAssign(e.target.value)}
                    style={field}
                  >
                    <option value="">Unassigned</option>
                    {/* Keep the current officer selectable even if no longer eligible/listed. */}
                    {c.assignedOfficer && !officers.some((o) => o._id === c.assignedOfficer?._id) && (
                      <option value={c.assignedOfficer._id}>{c.assignedOfficer.name}</option>
                    )}
                    {officers.map((o) => <option key={o._id} value={o._id}>{o.name}</option>)}
                  </select>
                ) : (
                  <div style={{ fontSize: "0.85rem", fontWeight: 700 }}>{c.assignedOfficer?.name || "Unassigned"}</div>
                )}
              </div>

              {/* Status transitions */}
              {transitions.length > 0 && (
                <div style={section}>
                  <span style={label}>Move case to</span>
                  <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                    {transitions.map((t) => (
                      <button key={t} type="button" disabled={submitting} onClick={() => handleStatus(t)} style={btn}>
                        {SAFETY_STATUS_LABELS[t] ?? t}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Internal notes */}
              <div style={section}>
                <span style={label}>Internal notes ({c.internalNotes?.length ?? 0})</span>
                {(c.internalNotes ?? []).length === 0 ? (
                  <p style={{ margin: "0 0 0.5rem", fontSize: "0.8rem", color: TEXT_COLORS.muted }}>No notes yet.</p>
                ) : (
                  <ul style={{ listStyle: "none", padding: 0, margin: "0 0 0.6rem", display: "flex", flexDirection: "column", gap: "0.45rem" }}>
                    {(c.internalNotes ?? []).map((n, i) => (
                      <li key={n._id ?? i} style={{ fontSize: "0.82rem", backgroundColor: STATUS_COLORS.neutral.bg, borderRadius: "0.4rem", padding: "0.45rem 0.6rem" }}>
                        <div style={{ color: TEXT_COLORS.muted, fontSize: "0.72rem", marginBottom: "0.15rem" }}>
                          {(typeof n.author === "object" && n.author?.name) || "Officer"} · {new Date(n.createdAt).toLocaleString()}
                        </div>
                        <div style={{ whiteSpace: "pre-wrap" }}>{n.text}</div>
                      </li>
                    ))}
                  </ul>
                )}
                {canUpdate && (
                  <div style={{ display: "flex", gap: "0.5rem", alignItems: "flex-start" }}>
                    <textarea
                      rows={2}
                      aria-label="New internal note"
                      value={noteText}
                      maxLength={4000}
                      onChange={(e) => setNoteText(e.target.value)}
                      placeholder="Add an internal note (not visible to users)…"
                      style={field}
                    />
                    <button type="button" onClick={handleAddNote} disabled={submitting || !noteText.trim()} style={{ ...btn, display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                      <Send size={13} aria-hidden="true" /> Add
                    </button>
                  </div>
                )}
              </div>

              {/* Resolution */}
              {showResolve && (
                <>
                  <div style={{ marginBottom: "1rem" }}>
                    <label htmlFor="safety-action" style={label}>Enforcement Action</label>
                    <select id="safety-action" value={resolutionAction} onChange={(e) => setResolutionAction(e.target.value)} style={field}>
                      <option value="warning_issued">Issue Formal Caution / Warning</option>
                      <option value="account_suspended">Suspend Account</option>
                      <option value="account_banned">Permanent Ban</option>
                      <option value="refund_pending_settlement">Approve Student Refund</option>
                      <option value="none">Dismiss / No Action Required</option>
                    </select>
                  </div>
                  <div style={{ marginBottom: "1.25rem" }}>
                    <label htmlFor="safety-summary" style={label}>Investigation Findings & Resolution Summary</label>
                    <textarea
                      id="safety-summary"
                      rows={4}
                      value={resolutionSummary}
                      onChange={(e) => setResolutionSummary(e.target.value)}
                      placeholder="Document officer findings, user response, and resolution rationale..."
                      style={field}
                    />
                  </div>
                </>
              )}
              {!closed && !isBilling && !canResolve && (
                <p style={{ fontSize: "0.78rem", color: TEXT_COLORS.muted, margin: "0 0 1rem" }}>
                  Resolving or dismissing a case needs the safety.resolve permission.
                </p>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem", flexWrap: "wrap" }}>
                <button
                  onClick={() => setSelectedCase(null)}
                  aria-label="Close investigation modal"
                  style={{ padding: "0.5rem 1rem", backgroundColor: STATUS_COLORS.neutral.bg, border: "none", borderRadius: "0.4rem", fontWeight: 700, cursor: "pointer", fontSize: "0.82rem" }}
                >
                  {closed || !showResolve ? "Close" : "Cancel"}
                </button>
                {showResolve && (
                  <>
                    <button
                      onClick={handleDismiss}
                      disabled={submitting}
                      style={{ padding: "0.5rem 1rem", backgroundColor: STATUS_COLORS.neutral.bg, border: `1px solid ${UI_COLORS.border}`, borderRadius: "0.4rem", fontWeight: 700, cursor: "pointer", fontSize: "0.82rem" }}
                    >
                      Dismiss Case
                    </button>
                    <button
                      onClick={handleResolveCase}
                      disabled={submitting || !resolutionSummary.trim()}
                      style={{ padding: "0.5rem 1.25rem", backgroundColor: UI_COLORS.accent, color: UI_COLORS.surface, border: "none", borderRadius: "0.4rem", fontWeight: 700, cursor: "pointer", fontSize: "0.82rem" }}
                    >
                      {submitting ? "Saving…" : "Confirm Resolution"}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      <style jsx>{`
        .spin {
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          100% {
            transform: rotate(360deg);
          }
        }
      `}</style>
    </div>
  );
}

export default function SafetyCasesPage() {
  return (
    <Suspense fallback={<div style={{ padding: "2rem", textAlign: "center" }}>Loading Safety Cases...</div>}>
      <SafetyCasesContent />
    </Suspense>
  );
}
