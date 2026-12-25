"use client";

import { AdminDialog, AdminEmptyState, AdminErrorState } from "@/components/admin/AdminUI";
import api from "@/lib/axios";
import { apiErrorMessage } from "@/lib/api-errors";
import { STATUS_COLORS, TEXT_COLORS, UI_COLORS } from "@/lib/brand";
import { showSuccess } from "@/lib/toast";
import { useCallback, useEffect, useMemo, useState } from "react";

const C = UI_COLORS;

export type ModerationState = "pending" | "approved" | "rejected";

interface Person { name?: string; email?: string; avatar?: string }
interface HistoryEntry { previousStatus: ModerationState; newStatus: ModerationState; by?: string | { _id?: string; name?: string }; at: string; note?: string }

interface FeedbackItem {
  _id: string;
  tutor?: Person;
  student?: Person;
  booking?: { schedule?: string; amount?: number } | null;
  rating: number;
  comment: string;
  createdAt: string;
  /** Missing on feedback written before moderation existed; the API treats that as approved. */
  moderationStatus?: ModerationState;
  moderationNote?: string;
  moderatedAt?: string;
  moderationHistory?: HistoryEntry[];
  raterType?: "student" | "parent" | "learner";
}

export type FeedbackKind = "tutor" | "student";

const KIND = {
  tutor: {
    list: "/admin/tutor-ratings",
    moderate: (id: string) => `/admin/tutor-ratings/${id}/moderate`,
    responseKey: "review",
    subject: "Tutor",
    author: "Rated by",
    emptyNoun: "tutor reviews",
  },
  student: {
    list: "/admin/student-ratings",
    moderate: (id: string) => `/admin/student-ratings/${id}/moderate`,
    responseKey: "studentRating",
    subject: "Student",
    author: "Rated by tutor",
    emptyNoun: "student ratings",
  },
} as const;

export const statusOf = (item: { moderationStatus?: ModerationState }): ModerationState => item.moderationStatus ?? "approved";

const STATUS_STYLE: Record<ModerationState, { bg: string; color: string; border: string; label: string }> = {
  pending: { ...STATUS_COLORS.warning, label: "Pending review" },
  approved: { ...STATUS_COLORS.success, label: "Approved" },
  rejected: { ...STATUS_COLORS.danger, label: "Rejected" },
};

const DECISION_LABEL: Record<ModerationState, string> = {
  approved: "Approve",
  rejected: "Reject",
  pending: "Return to pending",
};

/** Decisions available from the current state (the API allows any other state). */
export function availableDecisions(current: ModerationState): ModerationState[] {
  return (["approved", "rejected", "pending"] as ModerationState[]).filter((s) => s !== current);
}

/** A note is mandatory when reversing a decision that was already made. */
export const noteRequired = (current: ModerationState) => current !== "pending";

function Stars({ rating }: { rating: number }) {
  return (
    <span role="img" aria-label={`${rating} out of 5 stars`} style={{ display: "inline-flex", gap: 1 }}>
      {[1, 2, 3, 4, 5].map((s) => <span key={s} aria-hidden="true" style={{ color: s <= rating ? C.gold : C.border, fontSize: "0.9rem" }}>★</span>)}
    </span>
  );
}

function StatusBadge({ status }: { status: ModerationState }) {
  const s = STATUS_STYLE[status];
  return <span style={{ padding: "0.15rem 0.65rem", borderRadius: 999, fontSize: "0.72rem", fontWeight: 700, background: s.bg, color: s.color, border: `1px solid ${s.border}` }}>{s.label}</span>;
}

export default function FeedbackModeration({ kind, title, description }: { kind: FeedbackKind; title: string; description: string }) {
  const cfg = KIND[kind];
  const [items, setItems] = useState<FeedbackItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [filter, setFilter] = useState<"all" | ModerationState>("pending");
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState<FeedbackItem | null>(null);
  const [decision, setDecision] = useState<ModerationState>("approved");
  const [note, setNote] = useState("");
  const [dialogError, setDialogError] = useState("");
  const [saving, setSaving] = useState(false);
  const [openHistory, setOpenHistory] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError("");
    api.get(cfg.list)
      .then((res) => setItems(res.data.ratings ?? []))
      .catch((err) => { setItems([]); setLoadError(apiErrorMessage(err, `Failed to load ${cfg.emptyNoun}.`)); })
      .finally(() => setLoading(false));
  }, [cfg]);

  useEffect(() => { load(); }, [load]);

  const counts = useMemo(() => {
    const c = { all: items.length, pending: 0, approved: 0, rejected: 0 };
    items.forEach((i) => { c[statusOf(i)] += 1; });
    return c;
  }, [items]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => {
      if (filter !== "all" && statusOf(i) !== filter) return false;
      if (!q) return true;
      return [i.tutor?.name, i.tutor?.email, i.student?.name, i.student?.email, i.comment].some((v) => v?.toLowerCase().includes(q));
    });
  }, [items, filter, search]);

  const openDialog = (item: FeedbackItem, next: ModerationState) => {
    setTarget(item);
    setDecision(next);
    setNote("");
    setDialogError("");
  };

  const current = target ? statusOf(target) : "pending";
  const needsNote = noteRequired(current);

  const submit = async () => {
    if (!target) return;
    if (needsNote && !note.trim()) { setDialogError("A written note is required to reverse a moderation decision."); return; }
    setSaving(true);
    setDialogError("");
    try {
      const res = await api.patch(cfg.moderate(target._id), { decision, ...(note.trim() ? { note: note.trim() } : {}) });
      const updated = res.data?.[cfg.responseKey] as Partial<FeedbackItem> | undefined;
      setItems((prev) => prev.map((i) => (i._id === target._id ? { ...i, ...updated } : i)));
      showSuccess(`Feedback ${decision === "pending" ? "returned to pending" : decision}.`);
      setTarget(null);
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      setDialogError(apiErrorMessage(err, "Could not save this decision.") + (status === 409 ? " Reload the list to see the latest state." : ""));
    } finally {
      setSaving(false);
    }
  };

  const tabs: { key: "all" | ModerationState; label: string }[] = [
    { key: "pending", label: "Pending" },
    { key: "approved", label: "Approved" },
    { key: "rejected", label: "Rejected" },
    { key: "all", label: "All" },
  ];

  return (
    <div style={{ padding: "2rem" }}>
      <div style={{ marginBottom: "1.5rem" }}>
        <h1 style={{ fontSize: "1.5rem", fontWeight: 800, color: C.primary, margin: 0 }}>{title}</h1>
        <p style={{ color: C.gray500, fontSize: "0.875rem", margin: "0.25rem 0 0" }}>{description} New feedback stays hidden from the public and from rating scores until it is approved.</p>
      </div>

      <div role="tablist" aria-label="Moderation status" style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "1rem" }}>
        {tabs.map((t) => (
          <button key={t.key} role="tab" aria-selected={filter === t.key} type="button" onClick={() => setFilter(t.key)}
            style={{ padding: "0.5rem 1rem", borderRadius: 999, cursor: "pointer", fontSize: "0.8rem", fontWeight: 700, border: filter === t.key ? "none" : `1px solid ${C.border}`, background: filter === t.key ? C.primary : C.surface, color: filter === t.key ? C.surface : C.gray500, minHeight: 40 }}>
            {t.label} ({counts[t.key]})
          </button>
        ))}
      </div>

      <input aria-label={`Search ${cfg.emptyNoun}`} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by name, email or comment…"
        style={{ padding: "0.7rem 1rem", border: `1.5px solid ${C.border}`, borderRadius: "0.5rem", fontSize: "0.875rem", width: "100%", maxWidth: 380, boxSizing: "border-box", marginBottom: "1.25rem" }} />

      {loadError && <div style={{ marginBottom: "1rem" }}><AdminErrorState message={loadError} onRetry={load} /></div>}

      {loading ? (
        <div role="status" aria-label={`Loading ${cfg.emptyNoun}`} style={{ textAlign: "center", padding: "4rem" }}>
          <div aria-hidden="true" style={{ width: 36, height: 36, border: `3px solid ${C.accent}`, borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite", margin: "0 auto" }} />
          <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
        </div>
      ) : visible.length === 0 ? (
        !loadError && <AdminEmptyState title={`No ${cfg.emptyNoun} here`} description={filter === "pending" ? "Nothing is waiting for review." : "No items match this filter."} />
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "1rem" }}>
          {visible.map((item) => {
            const st = statusOf(item);
            const subject = kind === "tutor" ? item.tutor : item.student;
            const author = kind === "tutor" ? item.student : item.tutor;
            const history = item.moderationHistory ?? [];
            return (
              <li key={item._id} style={{ background: C.surface, borderRadius: "0.875rem", padding: "1.25rem 1.5rem", border: `1px solid ${st === "pending" ? STATUS_COLORS.warning.border : C.border}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", flexWrap: "wrap", marginBottom: "0.75rem" }}>
                  <div>
                    <p style={{ margin: 0, fontWeight: 700, color: C.primary }}>{cfg.subject}: {subject?.name ?? "Unknown"}</p>
                    <p style={{ margin: "2px 0 0", color: C.gray500, fontSize: "0.78rem" }}>{subject?.email}</p>
                    <p style={{ margin: "6px 0 0", color: TEXT_COLORS.muted, fontSize: "0.78rem" }}>
                      {cfg.author} {author?.name ?? "Unknown"}{item.raterType && item.raterType !== "student" ? ` (${item.raterType})` : ""} · {new Date(item.createdAt).toLocaleDateString()}
                    </p>
                  </div>
                  <div style={{ textAlign: "right", display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
                    <StatusBadge status={st} />
                    <Stars rating={item.rating} />
                  </div>
                </div>

                <p style={{ margin: "0 0 0.75rem", padding: "0.75rem", background: C.gray50, borderRadius: "0.5rem", color: TEXT_COLORS.secondary, fontSize: "0.875rem", lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{item.comment}</p>

                {item.moderationNote && <p style={{ margin: "0 0 0.75rem", fontSize: "0.8rem", color: TEXT_COLORS.muted }}><strong>Latest note:</strong> {item.moderationNote}</p>}

                <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
                  {availableDecisions(st).map((d) => (
                    <button key={d} type="button" onClick={() => openDialog(item, d)}
                      style={{ padding: "0.5rem 1rem", minHeight: 40, borderRadius: "0.5rem", border: `1px solid ${d === "approved" ? STATUS_COLORS.success.border : d === "rejected" ? STATUS_COLORS.danger.border : C.border}`, background: d === "approved" ? STATUS_COLORS.success.bg : d === "rejected" ? STATUS_COLORS.danger.bg : C.surface, color: d === "approved" ? STATUS_COLORS.success.color : d === "rejected" ? STATUS_COLORS.danger.color : C.gray600, fontWeight: 700, fontSize: "0.8rem", cursor: "pointer" }}>
                      {st === "pending" ? DECISION_LABEL[d] : d === "pending" ? "Return to pending" : `Reverse: ${DECISION_LABEL[d].toLowerCase()}`}
                    </button>
                  ))}
                  {history.length > 0 && (
                    <button type="button" aria-expanded={openHistory === item._id} onClick={() => setOpenHistory(openHistory === item._id ? null : item._id)}
                      style={{ marginLeft: "auto", background: "none", border: 0, color: C.accent, fontWeight: 700, fontSize: "0.8rem", cursor: "pointer", minHeight: 40 }}>
                      {openHistory === item._id ? "Hide" : "Show"} history ({history.length})
                    </button>
                  )}
                </div>

                {openHistory === item._id && (
                  <ol style={{ margin: "0.75rem 0 0", padding: "0 0 0 1.1rem", fontSize: "0.8rem", color: TEXT_COLORS.secondary }}>
                    {[...history].reverse().map((h, idx) => (
                      <li key={idx} style={{ marginBottom: 4 }}>
                        <strong>{h.previousStatus}</strong> → <strong>{h.newStatus}</strong> · {new Date(h.at).toLocaleString()}
                        {typeof h.by === "object" && h.by?.name ? ` · ${h.by.name}` : ""}
                        {h.note ? ` · “${h.note}”` : ""}
                      </li>
                    ))}
                  </ol>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <AdminDialog
        open={!!target}
        onClose={() => { if (!saving) setTarget(null); }}
        title={target ? `${DECISION_LABEL[decision]} this feedback` : "Moderate feedback"}
        description={target ? `Currently ${STATUS_STYLE[current].label.toLowerCase()}. ${decision === "approved" ? "It will count towards public ratings." : decision === "rejected" ? "It will stay hidden and not count towards ratings." : "It will be hidden until reviewed again."}` : undefined}
        footer={
          <>
            <button type="button" onClick={() => setTarget(null)} disabled={saving} style={{ minHeight: 44, padding: "0 1rem", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, fontWeight: 700, cursor: "pointer" }}>Cancel</button>
            <button type="button" onClick={submit} disabled={saving} style={{ minHeight: 44, padding: "0 1rem", borderRadius: 8, border: 0, background: C.accent, color: "white", fontWeight: 700, cursor: "pointer" }}>{saving ? "Saving…" : "Confirm"}</button>
          </>
        }
      >
        {target && (
          <>
            {availableDecisions(current).length > 1 && (
              <label style={{ display: "block", fontWeight: 700, fontSize: "0.85rem", color: C.primary, marginBottom: 12 }}>Decision
                <select value={decision} onChange={(e) => setDecision(e.target.value as ModerationState)} style={{ display: "block", width: "100%", marginTop: 6, padding: 10, border: `1px solid ${C.border}`, borderRadius: 6 }}>
                  {availableDecisions(current).map((d) => <option key={d} value={d}>{DECISION_LABEL[d]}</option>)}
                </select>
              </label>
            )}
            <label style={{ display: "block", fontWeight: 700, fontSize: "0.85rem", color: C.primary }}>Note {needsNote ? "(required)" : "(optional)"}
              <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} aria-invalid={!!dialogError} style={{ display: "block", width: "100%", boxSizing: "border-box", marginTop: 6, padding: 10, border: `1px solid ${C.border}`, borderRadius: 6, fontFamily: "inherit" }} />
            </label>
            {dialogError && <p role="alert" style={{ margin: "10px 0 0", color: STATUS_COLORS.danger.color, fontSize: "0.85rem", fontWeight: 600 }}>{dialogError}</p>}
          </>
        )}
      </AdminDialog>
    </div>
  );
}
