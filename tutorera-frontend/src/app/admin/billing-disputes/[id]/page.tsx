"use client";
import { AdminErrorState } from "@/components/admin/AdminUI";
import api from "@/lib/axios";
import { apiErrorInfo } from "@/lib/api-errors";
import {
  type AdminDispute, type DisputeOutcome, type DisputeSide,
  FINANCE_TASK_LABELS, MIN_DECISION_REASON, OUTCOME_LABELS, STATUS_LABELS,
  formatDate, formatMoney, isPastDue, validateResolution,
} from "@/lib/billing-disputes";
import { STATUS_COLORS, TEXT_COLORS, UI_COLORS } from "@/lib/brand";
import { showSuccess } from "@/lib/toast";
import { ArrowLeft, Paperclip } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

const C = UI_COLORS;
const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: "0.875rem", padding: "1.25rem 1.5rem", marginBottom: "1rem" } as const;
const h2 = { margin: "0 0 0.75rem", fontSize: "1rem", fontWeight: 800, color: C.primary } as const;
const field = { display: "block", width: "100%", boxSizing: "border-box", marginTop: 6, padding: 10, border: `1px solid ${C.border}`, borderRadius: 6, fontFamily: "inherit" } as const;
const lab = { display: "block", fontWeight: 700, fontSize: "0.85rem", color: C.primary, marginTop: 12 } as const;
const btn = { minHeight: 44, padding: "0 1.1rem", borderRadius: 8, border: 0, fontWeight: 700, cursor: "pointer" } as const;
const err = { margin: "4px 0 0", color: STATUS_COLORS.danger.color, fontSize: "0.8rem", fontWeight: 600 } as const;

const OUTCOMES: DisputeOutcome[] = ["refund_full", "refund_partial", "release_to_tutor", "split"];

function ApiError({ message }: { message: string }) {
  return message ? <p role="alert" style={{ ...err, fontSize: "0.85rem", marginTop: 10 }}>{message}</p> : null;
}

function OutcomeFields({ outcome, setOutcome, reason, setReason, amount, setAmount, errors, reasonLabel }: {
  outcome: DisputeOutcome | ""; setOutcome: (o: DisputeOutcome | "") => void;
  reason: string; setReason: (v: string) => void;
  amount: string; setAmount: (v: string) => void;
  errors: { outcome?: string; reason?: string; refundAmount?: string };
  reasonLabel: string;
}) {
  return (
    <>
      <label style={lab}>Outcome
        <select value={outcome} onChange={(e) => setOutcome(e.target.value as DisputeOutcome | "")} style={field} aria-invalid={!!errors.outcome}>
          <option value="">Choose…</option>
          {OUTCOMES.map((o) => <option key={o} value={o}>{OUTCOME_LABELS[o]}</option>)}
        </select>
      </label>
      {errors.outcome && <p role="alert" style={err}>{errors.outcome}</p>}
      {(outcome === "refund_partial" || outcome === "split") && (
        <>
          <label style={lab}>Refund amount to student
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" style={{ ...field, maxWidth: 240 }} aria-invalid={!!errors.refundAmount} />
          </label>
          {errors.refundAmount && <p role="alert" style={err}>{errors.refundAmount}</p>}
        </>
      )}
      <label style={lab}>{reasonLabel} (at least {MIN_DECISION_REASON} characters)
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={2000} style={field} aria-invalid={!!errors.reason} />
      </label>
      {errors.reason && <p role="alert" style={err}>{errors.reason}</p>}
    </>
  );
}

export default function BillingDisputeDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id;
  const [dispute, setDispute] = useState<AdminDispute | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);

  // resolve
  const [outcome, setOutcome] = useState<DisputeOutcome | "">("");
  const [reason, setReason] = useState("");
  const [amount, setAmount] = useState("");
  const [resolveErrors, setResolveErrors] = useState<{ outcome?: string; reason?: string; refundAmount?: string }>({});
  const [resolveApiError, setResolveApiError] = useState("");

  // reopen
  const [reopenReason, setReopenReason] = useState("");
  const [reopenError, setReopenError] = useState("");

  // appeal review
  const [party, setParty] = useState<DisputeSide | "">("");
  const [decision, setDecision] = useState<"uphold" | "revise">("uphold");
  const [decisionReason, setDecisionReason] = useState("");
  const [appealOutcome, setAppealOutcome] = useState<DisputeOutcome | "">("");
  const [appealAmount, setAppealAmount] = useState("");
  const [appealErrors, setAppealErrors] = useState<{ outcome?: string; reason?: string; refundAmount?: string }>({});
  const [appealApiError, setAppealApiError] = useState("");

  const load = useCallback(() => {
    if (!id) return;
    setLoading(true);
    setLoadError("");
    api.get(`/admin/billing-disputes/${id}`)
      .then((res) => setDispute(res.data.dispute))
      .catch((e) => { setDispute(null); setLoadError(apiErrorInfo(e, "Failed to load this dispute.").message); })
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div role="status" style={{ padding: "3rem", textAlign: "center", color: C.gray500 }}>Loading…</div>;
  if (!dispute) return <div style={{ padding: "2rem" }}><AdminErrorState message={loadError || "Dispute not found."} onRetry={load} /></div>;

  const booking = typeof dispute.booking === "object" ? dispute.booking : undefined;
  const currency = booking?.currency || "PKR";
  const cap = dispute.disputedAmount;
  const isOpen = dispute.status === "open" || dispute.status === "under_investigation";
  const isResolved = dispute.status === "resolved" && !!dispute.resolution;
  const responses = dispute.responses ?? [];
  const sides = new Set(responses.map((r) => r.party));
  const deadlinePassed = isPastDue(dispute.responseDeadlineAt);
  const gateOpen = (sides.has("student") && sides.has("tutor")) || deadlinePassed;
  const pendingAppeals = (dispute.appeals ?? []).filter((a) => a.status === "pending");
  const slaOverdue = isOpen && isPastDue(dispute.slaDueAt);
  const openTasks = (dispute.financeTasks ?? []).filter((t) => t.status === "open");
  // The recovery hook may not be live yet: fall back to the task-level link, and render nothing when neither exists.
  const recoveryId = dispute.recoveryId || (dispute.financeTasks ?? []).find((t) => t.type === "payout_recovery" && t.recoveryId)?.recoveryId;
  const hasRecoveryTask = (dispute.financeTasks ?? []).some((t) => t.type === "payout_recovery");

  const run = async (path: string, body: Record<string, unknown>, onError: (m: string) => void, success: string) => {
    setBusy(true);
    onError("");
    try {
      const res = await api.post(`/admin/billing-disputes/${dispute._id}/${path}`, body);
      // The API returns the full updated case; keep the populated booking from the earlier load.
      setDispute((prev) => (prev ? { ...res.data.dispute, booking: prev.booking } : res.data.dispute));
      showSuccess(success);
      return true;
    } catch (e) {
      const info = apiErrorInfo(e, "The action failed.");
      onError(info.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const resolve = async () => {
    const errors = validateResolution({ outcome, reason, refundAmount: amount }, cap);
    setResolveErrors(errors);
    if (Object.keys(errors).length) return;
    const ok = await run("resolve", { outcome, reason: reason.trim(), ...(outcome === "refund_partial" || outcome === "split" ? { refundAmount: Number(amount) } : {}) }, setResolveApiError, "Dispute resolved.");
    if (ok) { setOutcome(""); setReason(""); setAmount(""); }
  };

  const reopen = async () => {
    if (reopenReason.trim().length < MIN_DECISION_REASON) { setReopenError(`Write at least ${MIN_DECISION_REASON} characters explaining why.`); return; }
    const ok = await run("reopen", { reason: reopenReason.trim() }, setReopenError, "Dispute reopened.");
    if (ok) setReopenReason("");
  };

  const reviewAppeal = async () => {
    const errors: typeof appealErrors = {};
    if (decisionReason.trim().length < MIN_DECISION_REASON) errors.reason = `Write at least ${MIN_DECISION_REASON} characters explaining the decision.`;
    if (decision === "revise") Object.assign(errors, validateResolution({ outcome: appealOutcome, reason: decisionReason, refundAmount: appealAmount }, cap));
    setAppealErrors(errors);
    if (Object.keys(errors).length) return;
    const effectiveParty = party || (pendingAppeals.length === 1 ? pendingAppeals[0].party : "");
    if (!effectiveParty) { setAppealApiError("Choose which side's appeal you are reviewing."); return; }
    const body: Record<string, unknown> = { party: effectiveParty, decision, decisionReason: decisionReason.trim() };
    if (decision === "revise") {
      body.outcome = appealOutcome;
      if (appealOutcome === "refund_partial" || appealOutcome === "split") body.refundAmount = Number(appealAmount);
    }
    const ok = await run("appeal-review", body, setAppealApiError, decision === "uphold" ? "Original decision upheld." : "Decision revised.");
    if (ok) { setDecisionReason(""); setAppealOutcome(""); setAppealAmount(""); setParty(""); }
  };

  return (
    <div style={{ padding: "2rem", maxWidth: 980 }}>
      <Link href="/admin/billing-disputes" style={{ color: C.accent, fontWeight: 700, fontSize: "0.85rem", display: "inline-flex", gap: 6, alignItems: "center" }}><ArrowLeft size={14} />All billing disputes</Link>
      <h1 style={{ fontSize: "1.5rem", fontWeight: 800, color: C.primary, margin: "0.5rem 0 0.25rem" }}>Dispute {dispute.caseId}</h1>
      <p style={{ margin: "0 0 1.25rem", color: C.gray500, fontSize: "0.85rem" }}>Raised by the {dispute.raisedByRole ?? "student"} side on {formatDate(dispute.createdAt)}{dispute.adminOverride ? ` · opened by admin override: ${dispute.adminOverride.reason}` : ""}</p>

      {dispute.recoveryRequired && (
        <div role="alert" style={{ ...card, background: STATUS_COLORS.danger.bg, borderColor: STATUS_COLORS.danger.border, color: STATUS_COLORS.danger.color }}>
          <strong>Recovery required.</strong> The tutor payout was already processing or paid when this dispute opened{dispute.recoveryFlaggedAt ? ` (${formatDate(dispute.recoveryFlaggedAt)})` : ""}. Nothing is clawed back automatically; finance must decide on recovery.
        </div>
      )}

      <section style={card} aria-label="Summary">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0.9rem" }}>
          {[
            ["Status", STATUS_LABELS[dispute.status] ?? dispute.status],
            ["Disputed amount", formatMoney(dispute.disputedAmount, currency)],
            ["Booking total", formatMoney(booking?.studentTotal, currency)],
            ["Payment status", (booking?.paymentStatus ?? "-").replace(/_/g, " ")],
            ["Payout status", (booking?.payoutStatus ?? "-").replace(/_/g, " ")],
            ["Payout hold", dispute.payoutHold?.held ? `Held since ${formatDate(dispute.payoutHold.heldAt)}` : dispute.payoutHold?.releasedAt ? `Released ${formatDate(dispute.payoutHold.releasedAt)}` : "Not held"],
            ["Statements due", `${formatDate(dispute.responseDeadlineAt)}${isOpen && deadlinePassed ? " (passed)" : ""}`],
            ["Decision due (SLA)", `${formatDate(dispute.slaDueAt)}${slaOverdue ? " (overdue)" : ""}`],
          ].map(([k, v]) => (
            <div key={k}><p style={{ margin: 0, fontSize: "0.7rem", fontWeight: 700, textTransform: "uppercase", color: TEXT_COLORS.muted }}>{k}</p><p style={{ margin: "2px 0 0", fontWeight: 700, color: k === "Decision due (SLA)" && slaOverdue ? STATUS_COLORS.danger.color : C.primary, textTransform: "capitalize" }}>{v}</p></div>
          ))}
        </div>
      </section>

      {(recoveryId || hasRecoveryTask) && (
        <section style={card} aria-label="Tutor payout recovery">
          <h2 style={h2}>Tutor payout recovery</h2>
          <p style={{ margin: 0, fontSize: "0.85rem", color: TEXT_COLORS.secondary }}>
            {recoveryId
              ? "The refund on this case is being recovered from the tutor's next payouts."
              : "A payout recovery task exists for this case; the recovery record has not been linked yet."}
          </p>
          <p style={{ margin: "0.6rem 0 0" }}>
            {recoveryId
              ? <Link href={`/admin/tutor-recoveries?id=${recoveryId}`} style={{ color: C.accent, fontWeight: 700 }}>View linked recovery</Link>
              : <Link href="/admin/tutor-recoveries" style={{ color: C.accent, fontWeight: 700 }}>Open tutor recoveries</Link>}
          </p>
        </section>
      )}

      {(dispute.financeTasks?.length ?? 0) > 0 && (
        <section style={card} aria-label="Finance tasks">
          <h2 style={h2}>Finance tasks {openTasks.length > 0 && <span style={{ color: STATUS_COLORS.warning.color, fontWeight: 600 }}>({openTasks.length} open)</span>}</h2>
          <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 8 }}>
            {dispute.financeTasks!.map((t, i) => (
              <li key={i} style={{ padding: "0.6rem 0.8rem", borderRadius: 8, border: `1px solid ${t.status === "open" ? STATUS_COLORS.warning.border : C.border}`, background: t.status === "open" ? STATUS_COLORS.warning.bg : C.gray50, fontSize: "0.85rem" }}>
                <strong>{FINANCE_TASK_LABELS[t.type] ?? t.type}</strong> · {t.status} · {formatDate(t.createdAt)}
                <div style={{ color: TEXT_COLORS.secondary, marginTop: 2 }}>{t.note}</div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section style={card} aria-label="Statements">
        <h2 style={h2}>Statements</h2>
        {responses.length === 0 ? <p style={{ color: C.gray500, fontSize: "0.85rem" }}>No statements yet.</p> : responses.map((r, i) => (
          <article key={i} style={{ padding: "0.7rem 0.9rem", marginBottom: 8, border: `1px solid ${C.border}`, borderRadius: 8, background: r.party === "student" ? C.accentLight : C.card }}>
            <p style={{ margin: 0, fontSize: "0.75rem", fontWeight: 800, textTransform: "capitalize", color: C.accent }}>{r.party} side · {formatDate(r.submittedAt)}</p>
            <p style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", fontSize: "0.875rem", lineHeight: 1.6, color: TEXT_COLORS.secondary }}>{r.statement}</p>
            {r.attachments?.length > 0 && (
              <ul style={{ margin: "6px 0 0", padding: 0, listStyle: "none", fontSize: "0.8rem" }}>
                {r.attachments.map((a, j) => <li key={j}><Paperclip size={12} style={{ verticalAlign: "middle" }} /> {/^https:\/\//.test(a.url) ? <a href={a.url} target="_blank" rel="noopener noreferrer nofollow" style={{ color: C.accent, wordBreak: "break-all" }}>{a.name || a.url}</a> : (a.name || "Attachment")}</li>)}
              </ul>
            )}
          </article>
        ))}
        {isOpen && (
          <p style={{ margin: "0.5rem 0 0", fontSize: "0.8rem", color: gateOpen ? STATUS_COLORS.success.color : STATUS_COLORS.warning.color, fontWeight: 600 }}>
            {gateOpen ? "Evidence gate open: both sides responded or the statement deadline has passed." : `Waiting for the ${sides.has("student") ? "tutor" : "student"} side. This case can be resolved once both respond or ${formatDate(dispute.responseDeadlineAt)} passes.`}
          </p>
        )}
      </section>

      {isOpen && !dispute.resolution && (
        <section style={card} aria-labelledby="resolve-title">
          <h2 id="resolve-title" style={h2}>Resolve dispute</h2>
          <OutcomeFields outcome={outcome} setOutcome={setOutcome} reason={reason} setReason={setReason} amount={amount} setAmount={setAmount} errors={resolveErrors} reasonLabel="Reason shown to both parties" />
          <p style={{ margin: "8px 0 0", fontSize: "0.78rem", color: C.gray500 }}>No money moves automatically. Full and partial refunds create an approved refund request (a partial refund also opens a settlement task): finance sends the transfer externally and a second admin verifies it, which is what writes the ledger and sets the booking to partially refunded/refunded. Choosing "Partial refund" executes that refund decision once; split outcomes only create a finance task. The payout stays held either way.{typeof cap === "number" ? ` Refund cap: ${formatMoney(cap, currency)}.` : ""}</p>
          <ApiError message={resolveApiError} />
          <div style={{ marginTop: 14 }}><button type="button" onClick={resolve} disabled={busy || !gateOpen} title={gateOpen ? undefined : "Both parties must respond or the deadline must pass"} style={{ ...btn, background: gateOpen ? C.accent : C.border, color: gateOpen ? "white" : C.gray500, cursor: gateOpen ? "pointer" : "not-allowed" }}>{busy ? "Saving…" : "Resolve dispute"}</button></div>
        </section>
      )}

      {isResolved && dispute.resolution && (
        <section style={{ ...card, borderColor: STATUS_COLORS.success.border }} aria-label="Resolution">
          <h2 style={h2}>Resolution</h2>
          <p style={{ margin: 0, fontWeight: 800, color: STATUS_COLORS.success.color }}>{OUTCOME_LABELS[dispute.resolution.outcome]}</p>
          <p style={{ margin: "4px 0 0", fontSize: "0.85rem" }}>Refund {formatMoney(dispute.resolution.refundAmount, currency)} · Tutor {formatMoney(dispute.resolution.tutorAmount, currency)} · {formatDate(dispute.resolution.resolvedAt)}{dispute.resolution.refundExecution ? ` · refund handling: ${dispute.resolution.refundExecution.replace(/_/g, " ")}` : ""}</p>
          {dispute.appealDeadlineAt && <p style={{ margin: "4px 0 0", fontSize: "0.8rem", color: C.gray500 }}>Parties can appeal until {formatDate(dispute.appealDeadlineAt)}; after that only an admin can reopen.</p>}
          <p style={{ margin: "6px 0 0", fontSize: "0.875rem", color: TEXT_COLORS.secondary }}>{dispute.resolution.reason}</p>
          {(dispute.previousResolutions?.length ?? 0) > 0 && <p style={{ margin: "8px 0 0", fontSize: "0.78rem", color: C.gray500 }}>Earlier decisions: {dispute.previousResolutions!.map((p) => OUTCOME_LABELS[p.outcome] ?? p.outcome).join(", ")}</p>}
        </section>
      )}

      {(dispute.appeals?.length ?? 0) > 0 && (
        <section style={card} aria-label="Appeals">
          <h2 style={h2}>Appeals</h2>
          {dispute.appeals!.map((a, i) => (
            <p key={i} style={{ margin: "0 0 6px", fontSize: "0.85rem" }}>
              <strong style={{ textTransform: "capitalize" }}>{a.party} side</strong> · {formatDate(a.at)} · <em>{a.status}</em>
              {a.reason && <span style={{ display: "block", color: TEXT_COLORS.secondary }}>Reason: {a.reason}</span>}
              {a.decisionReason && <span style={{ display: "block", color: TEXT_COLORS.secondary }}>Decision: {a.decisionReason}</span>}
            </p>
          ))}
        </section>
      )}

      {pendingAppeals.length > 0 && (
        <section style={card} aria-labelledby="appeal-review-title">
          <h2 id="appeal-review-title" style={h2}>Review appeal</h2>
          <p style={{ margin: "0 0 4px", fontSize: "0.8rem", color: C.gray500 }}>A different admin from the one who resolved the case must review an appeal.</p>
          {pendingAppeals.length > 1 && (
            <label style={lab}>Which side&apos;s appeal?
              <select value={party} onChange={(e) => setParty(e.target.value as DisputeSide | "")} style={field}>
                <option value="">Choose…</option>
                {pendingAppeals.map((a) => <option key={a.party} value={a.party}>{a.party} side</option>)}
              </select>
            </label>
          )}
          <label style={lab}>Decision
            <select value={decision} onChange={(e) => setDecision(e.target.value as "uphold" | "revise")} style={field}>
              <option value="uphold">Uphold the original decision</option>
              <option value="revise">Revise the outcome</option>
            </select>
          </label>
          {decision === "revise"
            ? <OutcomeFields outcome={appealOutcome} setOutcome={setAppealOutcome} reason={decisionReason} setReason={setDecisionReason} amount={appealAmount} setAmount={setAppealAmount} errors={appealErrors} reasonLabel="Decision reason" />
            : (
              <>
                <label style={lab}>Decision reason (at least {MIN_DECISION_REASON} characters)
                  <textarea value={decisionReason} onChange={(e) => setDecisionReason(e.target.value)} rows={3} maxLength={2000} style={field} aria-invalid={!!appealErrors.reason} />
                </label>
                {appealErrors.reason && <p role="alert" style={err}>{appealErrors.reason}</p>}
              </>
            )}
          <ApiError message={appealApiError} />
          <div style={{ marginTop: 14 }}><button type="button" onClick={reviewAppeal} disabled={busy} style={{ ...btn, background: C.accent, color: "white" }}>{busy ? "Saving…" : "Submit appeal decision"}</button></div>
        </section>
      )}

      {dispute.status === "resolved" && (
        <section style={card} aria-labelledby="reopen-title">
          <h2 id="reopen-title" style={h2}>Reopen</h2>
          <p style={{ margin: "0 0 4px", fontSize: "0.8rem", color: C.gray500 }}>Moves the case back under review with a fresh deadline and re-holds the payout if it has not been paid.</p>
          <label style={lab}>Reason (at least {MIN_DECISION_REASON} characters)
            <textarea value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} rows={3} maxLength={2000} style={field} aria-invalid={!!reopenError} />
          </label>
          <ApiError message={reopenError} />
          <div style={{ marginTop: 14 }}><button type="button" onClick={reopen} disabled={busy} style={{ ...btn, background: STATUS_COLORS.warning.bg, color: STATUS_COLORS.warning.color, border: `1px solid ${STATUS_COLORS.warning.border}` }}>{busy ? "Saving…" : "Reopen dispute"}</button></div>
        </section>
      )}
    </div>
  );
}
