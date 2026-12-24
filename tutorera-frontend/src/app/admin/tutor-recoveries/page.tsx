"use client";

import { AdminDialog, AdminEmptyState, AdminErrorState } from "@/components/admin/AdminUI";
import { useAuth } from "@/context/AuthContext";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import api from "@/lib/axios";
import { apiErrorInfo } from "@/lib/api-errors";
import { STATUS_COLORS, TEXT_COLORS, UI_COLORS } from "@/lib/brand";
import {
  type AdminRecovery, type AdminRecoveryList, type RecoveryStatus,
  MIN_RECOVERY_REASON, RECOVERY_ACTION_LABELS, RECOVERY_SOURCE_LABELS, RECOVERY_STATUSES, RECOVERY_STATUS_LABELS,
  canCancelRecovery, canWriteOffRecovery, formatRecoveryDate, formatRecoveryDateTime, formatRecoveryMoney,
} from "@/lib/tutor-recoveries";
import { showSuccess } from "@/lib/toast";
import { ArrowLeft, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";

const C = UI_COLORS;
const btn = { minHeight: 44, padding: "0 1rem", borderRadius: 8, fontWeight: 700, cursor: "pointer" } as const;
const field = { display: "block", width: "100%", boxSizing: "border-box", marginTop: 6, padding: 10, border: `1px solid ${C.border}`, borderRadius: 6, fontFamily: "inherit" } as const;

type ActionKind = "cancel" | "writeoff";

function statusTone(status: RecoveryStatus) {
  switch (status) {
    case "recovered": return STATUS_COLORS.success;
    case "written_off": return STATUS_COLORS.purple;
    case "cancelled": return STATUS_COLORS.neutral;
    case "pending_batch": return STATUS_COLORS.info;
    default: return STATUS_COLORS.warning;
  }
}

function Pill({ tone, children }: { tone: { bg: string; color: string; border: string }; children: React.ReactNode }) {
  return <span style={{ display: "inline-block", padding: "2px 10px", borderRadius: 999, fontSize: "0.75rem", fontWeight: 800, background: tone.bg, color: tone.color, border: `1px solid ${tone.border}` }}>{children}</span>;
}

function tutorName(r: AdminRecovery): string {
  if (!r.tutor) return "—";
  if (typeof r.tutor === "string") return r.tutor;
  return r.tutor.name || r.tutor.email || r.tutor._id || "—";
}

/** Friendly copy for the recovery API's refusals. */
function describeError(e: unknown, fallback: string): string {
  const info = apiErrorInfo(e, fallback);
  if (info.code === "SUPER_ADMIN_REQUIRED") return "Only a super admin can write off a tutor recovery. Ask a super admin to complete this step.";
  if (info.status === 404) return "This recovery was not found, or it is outside your country scope.";
  if (info.status === 403) return "You do not have permission to do this.";
  return info.message;
}

function linkedRecord(r: AdminRecovery) {
  if (r.source === "billing_dispute" && r.sourceId) return { href: `/admin/billing-disputes/${r.sourceId}`, label: "Open billing dispute" };
  if (r.source === "refund_request") return { href: "/admin/refunds", label: "Open refund requests" };
  if (r.source === "guarantee_claim") return { href: "/admin/guarantee-claims", label: "Open guarantee claims" };
  return null;
}

function RecoveriesInner() {
  const { user } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const status = params.get("status") || "all";
  const stale = params.get("stale") === "true";

  const adminRole = user?.adminRole || "";
  const grants = user?.adminPermissions || [];
  const isSuperAdmin = adminRole === "super_admin";
  const canCancel = isSuperAdmin || adminRole === "finance" || grants.includes("payment.manage") || grants.includes("*");
  const readOnlyScoped = adminRole === "country_admin";

  const [data, setData] = useState<AdminRecoveryList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);

  const [selectedId, setSelectedId] = useState<string | null>(params.get("id"));
  const [detail, setDetail] = useState<AdminRecovery | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  const [action, setAction] = useState<ActionKind | null>(null);
  const [reason, setReason] = useState("");
  const [confirmStep, setConfirmStep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");

  const setFilter = (next: { status?: string; stale?: boolean }) => {
    const q = new URLSearchParams(params.toString());
    const s = next.status ?? status;
    const st = next.stale ?? stale;
    if (s === "all") q.delete("status"); else q.set("status", s);
    if (st) q.set("stale", "true"); else q.delete("stale");
    setPage(1);
    router.replace(q.toString() ? `${pathname}?${q.toString()}` : pathname);
  };

  const [reloadKey, setReloadKey] = useState(0);
  const load = () => setReloadKey((k) => k + 1);

  useEffect(() => {
    let cancelled = false;
    const query: Record<string, string | number> = { page, limit: 20 };
    if (status !== "all") query.status = status;
    if (stale) query.stale = "true";
    setLoading(true);
    setError("");
    api.get("/admin/finance/tutor-recoveries", { params: query })
      .then((res) => { if (!cancelled) setData(res.data as AdminRecoveryList); })
      .catch((e) => { if (!cancelled) { setData(null); setError(describeError(e, "Failed to load tutor recoveries.")); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [page, status, stale, reloadKey]);

  const loadDetail = useCallback((id: string) => {
    setDetailLoading(true);
    setDetailError("");
    api.get(`/admin/finance/tutor-recoveries/${id}`)
      .then((res) => setDetail(res.data.recovery as AdminRecovery))
      .catch((e) => { setDetail(null); setDetailError(describeError(e, "Failed to load this recovery.")); })
      .finally(() => setDetailLoading(false));
  }, []);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId); else setDetail(null);
  }, [selectedId, loadDetail]);

  const closeDrawer = useCallback(() => setSelectedId(null), [setSelectedId]);
  const drawerRef = useFocusTrap(Boolean(selectedId) && !action, closeDrawer);

  const openAction = (kind: ActionKind) => { setAction(kind); setReason(""); setConfirmStep(false); setActionError(""); };
  const closeAction = () => { if (!busy) setAction(null); };

  const reasonOk = reason.trim().length >= MIN_RECOVERY_REASON;

  const submit = async () => {
    if (!detail || !action || busy || !reasonOk) return;
    setBusy(true);
    setActionError("");
    try {
      await api.post(`/admin/finance/tutor-recoveries/${detail._id}/${action === "cancel" ? "cancel" : "write-off"}`, { reason: reason.trim() });
      showSuccess(action === "cancel" ? "Recovery cancelled." : "Recovery written off. The platform has absorbed the balance.");
      setAction(null);
      load();
      loadDetail(detail._id);
    } catch (e) {
      setActionError(describeError(e, "The action failed."));
    } finally {
      setBusy(false);
    }
  };

  const counts = data?.counts ?? {};
  const items = data?.items ?? [];

  return (
    <div style={{ padding: "1.75rem 2rem", maxWidth: 1280, margin: "0 auto" }}>
      <div style={{ marginBottom: "1.25rem" }}>
        <Link href="/admin" style={{ color: TEXT_COLORS.muted, textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 4, fontSize: "0.82rem", fontWeight: 700 }}>
          <ArrowLeft size={14} aria-hidden="true" /> Control Tower
        </Link>
        <h1 style={{ fontSize: "1.5rem", fontWeight: 800, color: TEXT_COLORS.body, margin: "0.4rem 0 0" }}>Tutor recoveries</h1>
        <p style={{ color: TEXT_COLORS.muted, fontSize: "0.85rem", margin: "0.2rem 0 0", maxWidth: 850 }}>
          Amounts owed by tutors after a refund was paid out following a tutor payout. They are recovered from the tutor&apos;s next payouts; anything unrecoverable can be written off by a super admin.
        </p>
        {readOnlyScoped && <p style={{ margin: "0.6rem 0 0", fontSize: "0.82rem", color: STATUS_COLORS.info.color }}>Read-only view, limited to your country.</p>}
      </div>

      <nav aria-label="Recovery status" style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "0.75rem" }}>
        {(["all", ...RECOVERY_STATUSES] as const).map((s) => {
          const active = status === s && !stale;
          const n = s === "all" ? undefined : counts[s];
          return (
            <button key={s} type="button" aria-pressed={active} onClick={() => setFilter({ status: s, stale: false })}
              style={{ ...btn, border: `1px solid ${C.border}`, color: active ? "#fff" : TEXT_COLORS.body, background: active ? C.accent : C.surface }}>
              {s === "all" ? "All" : RECOVERY_STATUS_LABELS[s]}{n !== undefined ? ` (${n})` : ""}
            </button>
          );
        })}
      </nav>
      <label style={{ display: "inline-flex", alignItems: "center", gap: 8, minHeight: 44, fontSize: "0.85rem", fontWeight: 700, color: TEXT_COLORS.secondary, marginBottom: "1rem" }}>
        <input type="checkbox" checked={stale} onChange={(e) => setFilter({ stale: e.target.checked })} />
        Stale only (no recovery progress for 90+ days)
      </label>

      {loading ? <p role="status" style={{ color: TEXT_COLORS.muted }}>Loading recoveries…</p>
        : error ? <AdminErrorState message={error} onRetry={load} />
        : items.length === 0 ? <AdminEmptyState title="No recoveries" description="No tutor recoveries match this filter." />
        : (
          <>
            <div style={{ overflowX: "auto", border: `1px solid ${C.border}`, borderRadius: 12, background: C.surface }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" }}>
                <caption style={{ position: "absolute", left: -9999 }}>Tutor recoveries</caption>
                <thead>
                  <tr style={{ textAlign: "left", background: C.gray50, color: TEXT_COLORS.secondary }}>
                    {["Tutor", "Booking", "Source", "Owed", "Recovered", "Written off", "Status", "Created", ""].map((h) => <th key={h || "act"} scope="col" style={{ padding: "0.65rem 0.75rem", whiteSpace: "nowrap" }}>{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {items.map((r) => (
                    <tr key={r._id} style={{ borderTop: `1px solid ${C.border}` }}>
                      <td style={{ padding: "0.65rem 0.75rem" }}>{tutorName(r)}</td>
                      <td style={{ padding: "0.65rem 0.75rem", fontFamily: "monospace", fontSize: "0.78rem", overflowWrap: "anywhere" }}>{r.booking || "—"}</td>
                      <td style={{ padding: "0.65rem 0.75rem" }}>{RECOVERY_SOURCE_LABELS[r.source] ?? r.source}</td>
                      <td style={{ padding: "0.65rem 0.75rem", whiteSpace: "nowrap" }}>{formatRecoveryMoney(r.amountOwed, r.currency)}</td>
                      <td style={{ padding: "0.65rem 0.75rem", whiteSpace: "nowrap" }}>{formatRecoveryMoney(r.amountRecovered, r.currency)}</td>
                      <td style={{ padding: "0.65rem 0.75rem", whiteSpace: "nowrap" }}>{formatRecoveryMoney(r.amountWrittenOff, r.currency)}</td>
                      <td style={{ padding: "0.65rem 0.75rem" }}>
                        <Pill tone={statusTone(r.status)}>{RECOVERY_STATUS_LABELS[r.status] ?? r.status}</Pill>
                        {r.staleRecovery && <> <Pill tone={STATUS_COLORS.danger}>Stale</Pill></>}
                      </td>
                      <td style={{ padding: "0.65rem 0.75rem", whiteSpace: "nowrap" }}>{formatRecoveryDate(r.createdAt)}</td>
                      <td style={{ padding: "0.65rem 0.75rem" }}>
                        <button type="button" onClick={() => setSelectedId(r._id)} style={{ ...btn, border: `1px solid ${C.border}`, background: C.surface, color: C.accent }}>View</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data && data.pages > 1 && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: "1rem" }}>
                <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} style={{ ...btn, border: `1px solid ${C.border}`, background: C.surface, opacity: page <= 1 ? 0.5 : 1 }}>Previous</button>
                <span style={{ fontSize: "0.85rem", color: TEXT_COLORS.secondary }}>Page {data.page} of {data.pages} · {data.total} total</span>
                <button type="button" disabled={page >= data.pages} onClick={() => setPage((p) => p + 1)} style={{ ...btn, border: `1px solid ${C.border}`, background: C.surface, opacity: page >= data.pages ? 0.5 : 1 }}>Next</button>
              </div>
            )}
          </>
        )}

      {selectedId && (
        <div style={{ position: "fixed", inset: 0, zIndex: 50, background: "rgba(0,0,0,0.4)", display: "flex", justifyContent: "flex-end" }}
          onMouseDown={(e) => { if (e.target === e.currentTarget && !action) closeDrawer(); }}>
          <aside ref={drawerRef} role="dialog" aria-modal="true" aria-label="Recovery detail"
            style={{ width: "100%", maxWidth: 560, height: "100%", overflowY: "auto", background: C.surface, padding: "1.5rem", boxShadow: "-8px 0 32px rgba(0,0,0,0.18)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
              <h2 style={{ margin: 0, fontSize: "1.1rem", fontWeight: 800, color: C.primary }}>Recovery detail</h2>
              <button type="button" onClick={closeDrawer} aria-label="Close detail" style={{ ...btn, minWidth: 44, padding: 0, border: 0, background: "transparent" }}><X size={20} aria-hidden="true" /></button>
            </div>
            {detailLoading && <p role="status" style={{ color: TEXT_COLORS.muted }}>Loading…</p>}
            {detailError && <AdminErrorState message={detailError} onRetry={() => selectedId && loadDetail(selectedId)} />}
            {detail && !detailLoading && (
              <>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: "0.75rem" }}>
                  <Pill tone={statusTone(detail.status)}>{RECOVERY_STATUS_LABELS[detail.status] ?? detail.status}</Pill>
                  {detail.staleRecovery && <Pill tone={STATUS_COLORS.danger}>Stale: no progress for 90+ days</Pill>}
                </div>
                <dl style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "0.4rem 1rem", fontSize: "0.85rem", margin: 0 }}>
                  <dt style={{ color: TEXT_COLORS.muted }}>Tutor</dt><dd style={{ margin: 0 }}>{tutorName(detail)}{typeof detail.tutor === "object" && detail.tutor?.email ? ` (${detail.tutor.email})` : ""}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Booking</dt><dd style={{ margin: 0, fontFamily: "monospace", overflowWrap: "anywhere" }}>{detail.booking || "—"}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Source</dt><dd style={{ margin: 0 }}>{RECOVERY_SOURCE_LABELS[detail.source] ?? detail.source}{(() => { const l = linkedRecord(detail); return l ? <> · <Link href={l.href} style={{ color: C.accent, fontWeight: 700 }}>{l.label}</Link></> : null; })()}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Owed</dt><dd style={{ margin: 0 }}>{formatRecoveryMoney(detail.amountOwed, detail.currency)}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Recovered</dt><dd style={{ margin: 0 }}>{formatRecoveryMoney(detail.amountRecovered, detail.currency)}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Written off</dt><dd style={{ margin: 0 }}>{formatRecoveryMoney(detail.amountWrittenOff, detail.currency)}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Outstanding</dt><dd style={{ margin: 0, fontWeight: 800 }}>{formatRecoveryMoney(detail.outstanding, detail.currency)}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Created</dt><dd style={{ margin: 0 }}>{formatRecoveryDateTime(detail.createdAt)}</dd>
                  <dt style={{ color: TEXT_COLORS.muted }}>Last progress</dt><dd style={{ margin: 0 }}>{formatRecoveryDateTime(detail.lastProgressAt)}</dd>
                  {detail.cancelReason && <><dt style={{ color: TEXT_COLORS.muted }}>Cancel reason</dt><dd style={{ margin: 0 }}>{detail.cancelReason}</dd></>}
                  {detail.writeOffReason && <><dt style={{ color: TEXT_COLORS.muted }}>Write-off reason</dt><dd style={{ margin: 0 }}>{detail.writeOffReason}</dd></>}
                </dl>

                <h3 style={{ margin: "1.25rem 0 0.5rem", fontSize: "0.95rem", fontWeight: 800, color: C.primary }}>Batch offsets applied</h3>
                {(() => {
                  const offsets = (detail.history ?? []).filter((h) => h.action === "offset_applied" || h.action === "offset_reversed");
                  if (!offsets.length) return <p style={{ fontSize: "0.85rem", color: TEXT_COLORS.muted, margin: 0 }}>No payout offsets yet.</p>;
                  return (
                    <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
                      {offsets.map((h, i) => (
                        <li key={i} style={{ fontSize: "0.83rem", padding: "0.5rem 0.7rem", border: `1px solid ${C.border}`, borderRadius: 8 }}>
                          <strong>{h.action === "offset_applied" ? "Applied" : "Reversed"} {formatRecoveryMoney(h.amount, detail.currency)}</strong> · {formatRecoveryDateTime(h.at)}
                          <div style={{ color: TEXT_COLORS.muted, overflowWrap: "anywhere" }}>Payout {h.transferRef || h.payout || "—"}</div>
                        </li>
                      ))}
                    </ul>
                  );
                })()}

                <h3 style={{ margin: "1.25rem 0 0.5rem", fontSize: "0.95rem", fontWeight: 800, color: C.primary }}>History</h3>
                {(detail.history ?? []).length === 0 ? <p style={{ fontSize: "0.85rem", color: TEXT_COLORS.muted, margin: 0 }}>No history recorded.</p> : (
                  <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
                    {(detail.history ?? []).map((h, i) => (
                      <li key={i} style={{ fontSize: "0.83rem", padding: "0.5rem 0.7rem", background: C.gray50, borderRadius: 8 }}>
                        <strong>{RECOVERY_ACTION_LABELS[h.action] ?? h.action}</strong>{h.amount !== undefined ? ` · ${formatRecoveryMoney(h.amount, detail.currency)}` : ""} · {formatRecoveryDateTime(h.at)}
                        {h.actor && <div style={{ color: TEXT_COLORS.muted, overflowWrap: "anywhere" }}>By admin {h.actor}</div>}
                        {h.note && <div style={{ color: TEXT_COLORS.secondary }}>{h.note}</div>}
                      </li>
                    ))}
                  </ol>
                )}

                <h3 style={{ margin: "1.25rem 0 0.5rem", fontSize: "0.95rem", fontWeight: 800, color: C.primary }}>Actions</h3>
                {readOnlyScoped || !canCancel ? (
                  <p style={{ fontSize: "0.85rem", color: TEXT_COLORS.muted, margin: 0 }}>You have read-only access to recoveries. Cancel and write-off are handled by Finance.</p>
                ) : (
                  <div style={{ display: "grid", gap: 10 }}>
                    <div>
                      <button type="button" disabled={!canCancelRecovery(detail)} onClick={() => openAction("cancel")}
                        style={{ ...btn, border: `1px solid ${C.border}`, background: C.surface, color: TEXT_COLORS.body, opacity: canCancelRecovery(detail) ? 1 : 0.5, cursor: canCancelRecovery(detail) ? "pointer" : "not-allowed" }}>Cancel recovery</button>
                      {!canCancelRecovery(detail) && <p style={{ margin: "4px 0 0", fontSize: "0.78rem", color: TEXT_COLORS.muted }}>Only available while the recovery is open or pending and nothing has been recovered.</p>}
                    </div>
                    <div>
                      {isSuperAdmin ? (
                        <button type="button" disabled={!canWriteOffRecovery(detail)} onClick={() => openAction("writeoff")}
                          style={{ ...btn, border: 0, background: STATUS_COLORS.danger.color, color: "#fff", opacity: canWriteOffRecovery(detail) ? 1 : 0.5, cursor: canWriteOffRecovery(detail) ? "pointer" : "not-allowed" }}>Write off balance</button>
                      ) : (
                        <>
                          <button type="button" disabled aria-describedby="writeoff-help" style={{ ...btn, border: `1px solid ${C.border}`, background: C.gray50, color: TEXT_COLORS.muted, cursor: "not-allowed" }}>Write off balance</button>
                          <p id="writeoff-help" style={{ margin: "4px 0 0", fontSize: "0.78rem", color: TEXT_COLORS.muted }}>Only a super admin can write off a recovery, because the platform absorbs the loss.</p>
                        </>
                      )}
                      {isSuperAdmin && !canWriteOffRecovery(detail) && <p style={{ margin: "4px 0 0", fontSize: "0.78rem", color: TEXT_COLORS.muted }}>Only open or partially recovered balances can be written off.</p>}
                    </div>
                  </div>
                )}
              </>
            )}
          </aside>
        </div>
      )}

      <AdminDialog
        open={action === "cancel" && !!detail}
        onClose={closeAction}
        title="Cancel recovery"
        description="Use this only for a recovery raised in error. Nothing will be recovered from the tutor's payouts."
        footer={<>
          <button type="button" onClick={closeAction} disabled={busy} style={{ ...btn, border: `1px solid ${C.border}`, background: C.surface }}>Keep recovery</button>
          <button type="button" onClick={() => void submit()} disabled={busy || !reasonOk} style={{ ...btn, border: 0, background: C.accent, color: "#fff", opacity: busy || !reasonOk ? 0.6 : 1 }}>{busy ? "Cancelling…" : "Cancel recovery"}</button>
        </>}
      >
        <label style={{ fontWeight: 700, fontSize: "0.85rem" }}>Reason (at least {MIN_RECOVERY_REASON} characters)
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={1000} style={field} />
        </label>
        {actionError && <p role="alert" style={{ color: STATUS_COLORS.danger.color, fontSize: "0.85rem" }}>{actionError}</p>}
      </AdminDialog>

      <AdminDialog
        open={action === "writeoff" && !!detail}
        onClose={closeAction}
        title={confirmStep ? "Confirm write-off" : "Write off balance"}
        description={confirmStep ? undefined : "The platform will absorb the unrecovered balance as a loss. This cannot be undone."}
        footer={confirmStep ? <>
          <button type="button" onClick={() => setConfirmStep(false)} disabled={busy} style={{ ...btn, border: `1px solid ${C.border}`, background: C.surface }}>Back</button>
          <button type="button" onClick={() => void submit()} disabled={busy} style={{ ...btn, border: 0, background: STATUS_COLORS.danger.color, color: "#fff", opacity: busy ? 0.6 : 1 }}>{busy ? "Writing off…" : `Absorb ${detail ? formatRecoveryMoney(detail.outstanding, detail.currency) : ""} as platform loss`}</button>
        </> : <>
          <button type="button" onClick={closeAction} style={{ ...btn, border: `1px solid ${C.border}`, background: C.surface }}>Cancel</button>
          <button type="button" onClick={() => setConfirmStep(true)} disabled={!reasonOk} style={{ ...btn, border: 0, background: STATUS_COLORS.danger.color, color: "#fff", opacity: reasonOk ? 1 : 0.6 }}>Continue</button>
        </>}
      >
        {confirmStep ? (
          <div>
            <p style={{ margin: 0, padding: "0.75rem", borderRadius: 8, background: STATUS_COLORS.danger.bg, border: `1px solid ${STATUS_COLORS.danger.border}`, color: STATUS_COLORS.danger.color, fontWeight: 700 }}>
              The platform will absorb exactly {detail ? formatRecoveryMoney(detail.outstanding, detail.currency) : ""} as a platform loss. The tutor will no longer owe this amount.
            </p>
            <p style={{ fontSize: "0.85rem", color: TEXT_COLORS.secondary }}><strong>Reason:</strong> {reason.trim()}</p>
          </div>
        ) : (
          <label style={{ fontWeight: 700, fontSize: "0.85rem" }}>Reason (at least {MIN_RECOVERY_REASON} characters)
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={1000} style={field} />
          </label>
        )}
        {actionError && <p role="alert" style={{ color: STATUS_COLORS.danger.color, fontSize: "0.85rem" }}>{actionError}</p>}
      </AdminDialog>
    </div>
  );
}

export default function TutorRecoveriesPage() {
  return (
    <Suspense fallback={<p role="status" style={{ padding: "2rem" }}>Loading…</p>}>
      <RecoveriesInner />
    </Suspense>
  );
}
