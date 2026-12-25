"use client";

import { useCallback, useEffect, useState } from "react";
import api from "@/lib/axios";
import { showError, showSuccess } from "@/lib/toast";
import { STATUS_COLORS, TEXT_COLORS, UI_COLORS } from "@/lib/brand";
import { DashButton, DashCard, StatusBadge } from "@/components/Dashboard/ui";
import {
  REVERIFICATION_REASON_LABELS,
  REVERIFICATION_RISK_LABELS,
  type CampaignResult,
  type ReverificationQueueItem,
  type ReverificationStatus,
  type ReverificationSummary,
} from "@/types/reverification";

/** The admin must type this to start a real campaign run. */
const CONFIRM_PHRASE = "START RE-VERIFICATION";
const PAGE_SIZE = 25;

const httpStatus = (err: unknown): number | undefined => (err as { response?: { status?: number } })?.response?.status;
const STATUS_TONE: Record<ReverificationStatus, keyof typeof STATUS_COLORS> = {
  none: "neutral", required: "warning", submitted: "info", verified: "success", overdue: "danger",
};

const th = { padding: "0.7rem", color: UI_COLORS.gray600, fontSize: "0.8rem", textAlign: "left" as const };
const td = { padding: "0.7rem", color: UI_COLORS.gray600, fontSize: "0.85rem", verticalAlign: "top" as const };

function Breakdown({ title, data, labels }: { title: string; data: Record<string, number>; labels: Record<string, string> }) {
  const rows = Object.entries(data).filter(([, count]) => count > 0);
  return (
    <div style={{ flex: "1 1 240px" }}>
      <p style={{ fontWeight: 700, color: TEXT_COLORS.primary, margin: "0 0 0.4rem", fontSize: "0.85rem" }}>{title}</p>
      {rows.length === 0 ? <p style={{ color: UI_COLORS.gray500, fontSize: "0.85rem", margin: 0 }}>None</p> : (
        <ul style={{ margin: 0, paddingLeft: "1.1rem", color: UI_COLORS.gray600, fontSize: "0.85rem" }}>
          {rows.map(([key, count]) => <li key={key}>{labels[key] ?? key}: <strong>{count}</strong></li>)}
        </ul>
      )}
    </div>
  );
}

export default function TutorReverificationPage() {
  const [summary, setSummary] = useState<ReverificationSummary | null>(null);
  const [items, setItems] = useState<ReverificationQueueItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [statusFilter, setStatusFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Set when the API refuses the campaign endpoint (e.g. a role without tutor.verify).
  const [launcherDenied, setLauncherDenied] = useState(false);

  // Campaign launcher
  const [onlyHomeTuition, setOnlyHomeTuition] = useState(false);
  const [limit, setLimit] = useState("100");
  const [dueInDays, setDueInDays] = useState("");
  const [preview, setPreview] = useState<CampaignResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<CampaignResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [s, q] = await Promise.all([
        api.get("/admin/tutor-reverification/summary"),
        api.get("/admin/tutor-reverification/queue", { params: { page, limit: PAGE_SIZE, ...(statusFilter ? { status: statusFilter } : {}) } }),
      ]);
      setSummary(s.data.summary);
      setItems(q.data.items ?? []);
      setTotal(q.data.total ?? 0);
      setPages(q.data.pages ?? 1);
    } catch (err) {
      const status = httpStatus(err);
      if (status === 403 || status === 400) {
        setLoadError((err as { response?: { data?: { message?: string } } })?.response?.data?.message
          ?? "You do not have access to this data for the selected country.");
      } else {
        showError(err, "Failed to load re-verification data.");
      }
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter]);

  useEffect(() => { load(); }, [load]);

  const campaignBody = (dryRun: boolean) => ({
    dryRun,
    onlyHomeTuition,
    ...(limit ? { limit: Number(limit) } : {}),
    ...(dueInDays ? { dueInDays: Number(dueInDays) } : {}),
  });

  // Any change to the options invalidates the preview that was reviewed.
  const resetPreview = () => { setPreview(null); setConfirmText(""); };

  const runPreview = async () => {
    setPreviewing(true);
    setLastRun(null);
    try {
      const res = await api.post("/admin/tutor-reverification/campaign", campaignBody(true));
      setPreview(res.data.result);
      setConfirmText("");
    } catch (err) {
      if (httpStatus(err) === 403) setLauncherDenied(true);
      else showError(err, "Dry run failed.");
    } finally {
      setPreviewing(false);
    }
  };

  const runCampaign = async () => {
    if (!preview || confirmText !== CONFIRM_PHRASE) return;
    setRunning(true);
    try {
      const res = await api.post("/admin/tutor-reverification/campaign", campaignBody(false));
      setLastRun(res.data.result);
      showSuccess(`Re-verification started for ${res.data.result.marked ?? 0} tutors.`);
      resetPreview();
      await load();
    } catch (err) {
      if (httpStatus(err) === 403) { setLauncherDenied(true); resetPreview(); }
      else showError(err, "Campaign failed.");
    } finally {
      setRunning(false);
    }
  };

  const invalidOptions =
    (limit !== "" && (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 2000)) ||
    (dueInDays !== "" && (!Number.isInteger(Number(dueInDays)) || Number(dueInDays) < 1 || Number(dueInDays) > 365));

  return (
    <div style={{ padding: "1.5rem", maxWidth: 1200, margin: "0 auto" }}>
      <h1 style={{ color: TEXT_COLORS.primary, margin: "0 0 0.25rem" }}>Tutor re-verification</h1>
      <p style={{ color: UI_COLORS.gray500, margin: "0 0 1.25rem", fontSize: "0.9rem" }}>
        Tutors verified without documents on file are asked to submit them. Starting a campaign only notifies tutors; it does not change anyone&apos;s listing or bookings.
      </p>

      {loadError && (
        <p role="alert" style={{ color: STATUS_COLORS.danger.color, background: STATUS_COLORS.danger.bg, border: `1px solid ${STATUS_COLORS.danger.border}`, borderRadius: 8, padding: "0.7rem 0.9rem", fontSize: "0.9rem" }}>{loadError}</p>
      )}

      {/* Summary */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "0.75rem", marginBottom: "1.25rem" }}>
        {(["required", "submitted", "overdue", "verified"] as const).map((status) => (
          <DashCard key={status} padding="sm" accent={STATUS_COLORS[STATUS_TONE[status]].color}>
            <p style={{ margin: 0, color: UI_COLORS.gray500, fontSize: "0.75rem", textTransform: "uppercase", fontWeight: 700 }}>{status}</p>
            <p style={{ margin: "0.15rem 0 0", fontSize: "1.6rem", fontWeight: 800, color: TEXT_COLORS.primary }}>{summary?.byStatus?.[status] ?? "–"}</p>
          </DashCard>
        ))}
        <DashCard padding="sm">
          <p style={{ margin: 0, color: UI_COLORS.gray500, fontSize: "0.75rem", textTransform: "uppercase", fontWeight: 700 }}>Due within 7 days</p>
          <p style={{ margin: "0.15rem 0 0", fontSize: "1.6rem", fontWeight: 800, color: TEXT_COLORS.primary }}>{summary?.dueWithin7Days ?? "–"}</p>
        </DashCard>
      </div>
      {summary && Object.keys(summary.byReason).length > 0 && (
        <DashCard padding="sm" style={{ marginBottom: "1.25rem" }}>
          <Breakdown title="Open cases by reason" data={summary.byReason} labels={REVERIFICATION_REASON_LABELS} />
        </DashCard>
      )}

      {/* Campaign launcher */}
      <DashCard style={{ marginBottom: "1.25rem" }}>
        <h2 style={{ fontSize: "1.05rem", margin: "0 0 0.25rem", color: TEXT_COLORS.primary }}>Start a campaign</h2>
        <p style={{ color: UI_COLORS.gray500, fontSize: "0.85rem", margin: "0 0 0.9rem" }}>
          Step 1 is always a dry run: nothing is written or sent until you review the counts and confirm.
          Country-scoped administrators only reach tutors in their own country.
        </p>
        {launcherDenied && (
          <p role="alert" style={{ color: STATUS_COLORS.danger.color, background: STATUS_COLORS.danger.bg, border: `1px solid ${STATUS_COLORS.danger.border}`, borderRadius: 8, padding: "0.6rem 0.8rem", fontSize: "0.85rem", margin: "0 0 0.9rem" }}>
            Your role can view this data but is not permitted to start a re-verification campaign. Ask a platform administrator with verification access.
          </p>
        )}
        <div style={{ display: "flex", gap: "1rem", flexWrap: "wrap", alignItems: "flex-end", marginBottom: "0.9rem" }}>
          <label style={{ fontSize: "0.8rem", color: UI_COLORS.gray600 }}>
            Max tutors this run<br />
            <input type="number" min={1} max={2000} value={limit} onChange={(e) => { setLimit(e.target.value); resetPreview(); }}
              style={{ padding: "0.4rem", width: 110, border: `1px solid ${UI_COLORS.border}`, borderRadius: 6 }} />
          </label>
          <label style={{ fontSize: "0.8rem", color: UI_COLORS.gray600 }}>
            Days to complete<br />
            <input type="number" min={1} max={365} placeholder={String(summary?.dueDaysDefault ?? 30)} value={dueInDays}
              onChange={(e) => { setDueInDays(e.target.value); resetPreview(); }}
              style={{ padding: "0.4rem", width: 110, border: `1px solid ${UI_COLORS.border}`, borderRadius: 6 }} />
          </label>
          <label style={{ fontSize: "0.85rem", color: UI_COLORS.gray600, display: "flex", alignItems: "center", gap: "0.4rem" }}>
            <input type="checkbox" checked={onlyHomeTuition} onChange={(e) => { setOnlyHomeTuition(e.target.checked); resetPreview(); }} />
            Home tuition tutors only
          </label>
          <DashButton variant="secondary" onClick={runPreview} disabled={previewing || invalidOptions || launcherDenied}>
            {previewing ? "Checking…" : "Preview (dry run)"}
          </DashButton>
        </div>
        {invalidOptions && <p role="alert" style={{ color: STATUS_COLORS.danger.color, fontSize: "0.8rem", margin: 0 }}>Max tutors must be 1–2000 and days 1–365.</p>}

        {preview && (
          <div style={{ border: `1px solid ${STATUS_COLORS.warning.border}`, background: STATUS_COLORS.warning.bg, borderRadius: 10, padding: "1rem" }} aria-live="polite">
            <p style={{ margin: "0 0 0.6rem", fontWeight: 800, color: TEXT_COLORS.primary }}>
              Dry run: {preview.selected} tutor{preview.selected === 1 ? "" : "s"} would be asked to re-verify
              <span style={{ fontWeight: 400, color: UI_COLORS.gray600 }}> ({preview.detected} detected, {preview.alreadyInCampaign} already in a campaign, {preview.eligible} eligible, {preview.homeTuitionSelected} home tuition)</span>
            </p>
            <div style={{ display: "flex", gap: "1.5rem", flexWrap: "wrap", marginBottom: "0.9rem" }}>
              <Breakdown title="Reasons" data={preview.reasons} labels={REVERIFICATION_REASON_LABELS} />
              <Breakdown title="Risk (processed first)" data={preview.risk} labels={REVERIFICATION_RISK_LABELS} />
            </div>
            <p style={{ margin: "0 0 0.5rem", fontSize: "0.85rem", color: UI_COLORS.gray600 }}>
              Each tutor gets an in-app and email notice and {preview.dueInDays} days to submit. Listings and bookings are not changed.
              To start, type <strong>{CONFIRM_PHRASE}</strong>.
            </p>
            <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap", alignItems: "center" }}>
              <input aria-label="Confirmation phrase" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder={CONFIRM_PHRASE}
                style={{ padding: "0.45rem", minWidth: 240, border: `1px solid ${UI_COLORS.border}`, borderRadius: 6 }} />
              <DashButton variant="primary" onClick={runCampaign} disabled={running || preview.selected === 0 || confirmText !== CONFIRM_PHRASE}>
                {running ? "Starting…" : `Start for ${preview.selected} tutor${preview.selected === 1 ? "" : "s"}`}
              </DashButton>
              <DashButton variant="ghost" onClick={resetPreview} disabled={running}>Cancel</DashButton>
            </div>
          </div>
        )}
        {lastRun && (
          <p role="status" style={{ margin: "0.8rem 0 0", color: STATUS_COLORS.success.color, fontSize: "0.85rem" }}>
            Started: {lastRun.marked ?? 0} marked{lastRun.failed ? `, ${lastRun.failed} failed` : ""}{lastRun.raced ? `, ${lastRun.raced} skipped (changed meanwhile)` : ""}.
          </p>
        )}
      </DashCard>

      {/* Queue */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.5rem", marginBottom: "0.6rem" }}>
        <h2 style={{ fontSize: "1.05rem", margin: 0, color: TEXT_COLORS.primary }}>Queue (highest risk first) <span style={{ fontSize: "0.8rem", color: UI_COLORS.gray500 }}>{total} total</span></h2>
        <select aria-label="Filter by status" value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
          style={{ padding: "0.4rem", border: `1px solid ${UI_COLORS.border}`, borderRadius: 6 }}>
          <option value="">Open (required, submitted, overdue)</option>
          <option value="required">Required</option>
          <option value="submitted">Submitted</option>
          <option value="overdue">Overdue</option>
          <option value="verified">Verified</option>
        </select>
      </div>
      {loading ? (
        <div style={{ color: UI_COLORS.gray500, padding: "2rem" }}>Loading…</div>
      ) : items.length === 0 ? (
        <div style={{ color: UI_COLORS.gray500, padding: "2rem" }}>No tutors in this view.</div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ borderBottom: `2px solid ${UI_COLORS.border}` }}>
                <th style={th}>Tutor</th><th style={th}>Risk</th><th style={th}>Status</th><th style={th}>Reasons</th><th style={th}>Due</th><th style={th}>Reminders</th><th style={th}></th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item._id} style={{ borderBottom: `1px solid ${UI_COLORS.border}` }}>
                  <td style={td}>
                    <strong>{item.tutorName ?? "Tutor"}</strong><br />
                    <span style={{ fontSize: "0.78rem", color: UI_COLORS.gray500 }}>{item.tutorEmail} · {item.city ?? item.countryCode ?? ""} · {item.teachingMode}</span>
                  </td>
                  <td style={td}>{REVERIFICATION_RISK_LABELS[item.riskLabel] ?? item.riskLabel}</td>
                  <td style={td}><StatusBadge tone={STATUS_TONE[item.reverification.status]}>{item.reverification.status}</StatusBadge></td>
                  <td style={td}>{item.reverification.reasons.map((r) => REVERIFICATION_REASON_LABELS[r] ?? r).join(", ")}</td>
                  <td style={td}>{item.reverification.dueAt ? new Date(item.reverification.dueAt).toLocaleDateString("en-PK") : "–"}</td>
                  <td style={td}>{item.reverification.remindersSent}</td>
                  <td style={td}><a href={`/admin/applications/${item._id}`} style={{ color: UI_COLORS.accent, fontSize: "0.8rem" }}>Open application</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", marginTop: "0.9rem" }}>
          <DashButton size="sm" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1}>Previous</DashButton>
          <span style={{ fontSize: "0.85rem", color: UI_COLORS.gray600 }}>Page {page} of {pages}</span>
          <DashButton size="sm" onClick={() => setPage((p) => Math.min(pages, p + 1))} disabled={page >= pages}>Next</DashButton>
        </div>
      )}
    </div>
  );
}
