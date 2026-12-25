"use client";

import DashboardLayout from "@/components/Dashboard/DashboardLayout";
import { useAppGuard } from "@/hooks/useAppGuard";
import api from "@/lib/axios";
import { apiErrorInfo } from "@/lib/api-errors";
import {
  type AttachmentDraft, type PartyDispute,
  MAX_DISPUTE_ATTACHMENTS, MAX_STATEMENT, MIN_DECISION_REASON, MIN_DISPUTE_REASON, MIN_STATEMENT,
  OUTCOME_LABELS, STATUS_LABELS,
  checkAttachmentDrafts, describeRaiseRefusal, formatDate, formatMoney, isPastDue, isUnderVerification,
} from "@/lib/billing-disputes";
import { AlertTriangle, ArrowLeft, Info, Paperclip, Plus, Scale, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

type BookingSummary = {
  _id: string;
  status?: string;
  paymentStatus?: string;
  studentTotal?: number;
  amount?: number;
  currency?: string;
  request?: { subject?: string };
  tutor?: { name?: string };
  student?: { name?: string };
};

const card = { background: "white", border: "1px solid #dce5f4", borderRadius: 16, padding: "1.25rem", marginBottom: 16 } as const;
const btn = { border: 0, borderRadius: 8, padding: "0.65rem 1rem", fontWeight: 700, cursor: "pointer", minHeight: 44 } as const;
const input = { width: "100%", boxSizing: "border-box", padding: 11, border: "1px solid #cbd5e1", borderRadius: 8, fontFamily: "inherit" } as const;
const label = { display: "block", color: "#334155", fontSize: 13, fontWeight: 700, margin: "0 0 6px" } as const;
const fieldError = { margin: "4px 0 0", color: "#b91c1c", fontSize: 12 } as const;

type Notice = { tone: "info" | "error" | "success"; text: string };
const toneStyle = {
  info: { background: "#eff6ff", color: "#1e3a8a", borderColor: "#bfdbfe" },
  error: { background: "#fef2f2", color: "#991b1b", borderColor: "#fecaca" },
  success: { background: "#f0fdf4", color: "#166534", borderColor: "#bbf7d0" },
} as const;

function NoticeBox({ notice }: { notice: Notice | null }) {
  if (!notice) return null;
  return (
    <div role={notice.tone === "error" ? "alert" : "status"} style={{ ...card, ...toneStyle[notice.tone], display: "flex", gap: 10, alignItems: "flex-start", lineHeight: 1.6, fontSize: 14 }}>
      {notice.tone === "error" ? <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: 2 }} /> : <Info size={18} style={{ flexShrink: 0, marginTop: 2 }} />}
      <span>{notice.text}</span>
    </div>
  );
}

function AttachmentLinks({ items }: { items: { url: string; name?: string }[] }) {
  if (!items?.length) return null;
  return (
    <ul style={{ margin: "8px 0 0", padding: 0, listStyle: "none", display: "grid", gap: 4 }}>
      {items.map((a, i) => (
        <li key={`${a.url}-${i}`} style={{ fontSize: 13 }}>
          <Paperclip size={13} style={{ verticalAlign: "middle", marginRight: 4 }} />
          {/^https:\/\//.test(a.url)
            ? <a href={a.url} target="_blank" rel="noopener noreferrer nofollow" style={{ color: "#0329b2", wordBreak: "break-all" }}>{a.name || a.url}</a>
            : <span>{a.name || "Attachment"}</span>}
        </li>
      ))}
    </ul>
  );
}

function AttachmentFields({ drafts, setDrafts, errors }: { drafts: AttachmentDraft[]; setDrafts: (d: AttachmentDraft[]) => void; errors: Record<number, string> }) {
  const update = (i: number, patch: Partial<AttachmentDraft>) => setDrafts(drafts.map((d, idx) => (idx === i ? { ...d, ...patch } : d)));
  return (
    <fieldset style={{ border: 0, padding: 0, margin: "12px 0 0" }}>
      <legend style={label}>Attachment links (optional, up to {MAX_DISPUTE_ATTACHMENTS})</legend>
      <p style={{ margin: "0 0 8px", color: "#64748b", fontSize: 12 }}>Paste secure https:// links to screenshots, receipts or documents you have uploaded elsewhere. Both parties and our team can open them.</p>
      {drafts.map((d, i) => (
        <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8, marginBottom: 8, alignItems: "start" }}>
          <div>
            <input aria-label={`Attachment ${i + 1} link`} value={d.url} onChange={(e) => update(i, { url: e.target.value })} placeholder="https://..." inputMode="url" autoComplete="off" style={input} />
            {errors[i] && <p role="alert" style={fieldError}>{errors[i]}</p>}
          </div>
          <input aria-label={`Attachment ${i + 1} name`} value={d.name} onChange={(e) => update(i, { name: e.target.value })} placeholder="Name (optional)" maxLength={200} style={input} />
          <button type="button" aria-label={`Remove attachment ${i + 1}`} onClick={() => setDrafts(drafts.filter((_, idx) => idx !== i))} style={{ ...btn, background: "#f8fafc", color: "#475569", padding: "0.65rem" }}><Trash2 size={16} /></button>
        </div>
      ))}
      {errors[MAX_DISPUTE_ATTACHMENTS] && <p role="alert" style={fieldError}>{errors[MAX_DISPUTE_ATTACHMENTS]}</p>}
      {drafts.length < MAX_DISPUTE_ATTACHMENTS && (
        <button type="button" onClick={() => setDrafts([...drafts, { url: "", name: "" }])} style={{ ...btn, background: "#eff6ff", color: "#0329b2" }}><Plus size={14} style={{ verticalAlign: "middle", marginRight: 4 }} />Add a link</button>
      )}
    </fieldset>
  );
}

export default function BookingDisputePage() {
  const guard = useAppGuard({ requireTutorEligibility: false });
  const params = useParams<{ id: string }>();
  const bookingId = params?.id;

  const [loading, setLoading] = useState(true);
  const [dispute, setDispute] = useState<PartyDispute | null>(null);
  const [booking, setBooking] = useState<BookingSummary | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);

  // raise form
  const [reason, setReason] = useState("");
  const [details, setDetails] = useState("");
  const [amount, setAmount] = useState("");
  const [raiseErrors, setRaiseErrors] = useState<{ reason?: string; amount?: string }>({});
  const [verifying, setVerifying] = useState(false);

  // evidence form
  const [statement, setStatement] = useState("");
  const [drafts, setDrafts] = useState<AttachmentDraft[]>([]);
  const [evidenceErrors, setEvidenceErrors] = useState<{ statement?: string; attachments: Record<number, string> }>({ attachments: {} });

  // appeal form
  const [appealReason, setAppealReason] = useState("");
  const [appealError, setAppealError] = useState("");

  const load = useCallback(async () => {
    if (!bookingId) return;
    setLoading(true);
    setForbidden(false);
    try {
      const res = await api.get(`/bookings/${bookingId}/dispute`);
      setDispute(res.data.dispute ?? null);
    } catch (err) {
      const info = apiErrorInfo(err, "Could not load this dispute.");
      setDispute(null);
      if (info.status === 403) setForbidden(true);
      else if (info.status !== 404) setNotice({ tone: "error", text: info.message });
      // 404 here means no dispute yet: show the raise form for eligible bookings.
    }
    try {
      const list = await api.get("/bookings", { params: { limit: 50 } });
      const found = (list.data.bookings as BookingSummary[] | undefined)?.find((b) => b._id === bookingId);
      setBooking(found ?? null);
    } catch {
      setBooking(null);
    }
    setLoading(false);
  }, [bookingId]);

  useEffect(() => { if (guard === "ok") void load(); }, [guard, load]);

  if (guard !== "ok") return null;

  const currency = booking?.currency || "PKR";
  const total = booking?.studentTotal ?? booking?.amount;
  const partlyRefunded = booking?.paymentStatus === "partially_refunded";

  const raise = async () => {
    const errors: { reason?: string; amount?: string } = {};
    if (reason.trim().length < MIN_DISPUTE_REASON) errors.reason = `Describe the issue in at least ${MIN_DISPUTE_REASON} characters.`;
    let parsed: number | undefined;
    if (amount.trim()) {
      parsed = Number(amount);
      if (!Number.isFinite(parsed) || parsed <= 0) errors.amount = "Enter an amount greater than 0, or leave it empty to dispute the full remaining amount.";
      else if (typeof total === "number" && parsed > total) errors.amount = `The amount can't be more than the booking total (${formatMoney(total, currency)}).`;
    }
    setRaiseErrors(errors);
    if (Object.keys(errors).length) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.post(`/bookings/${bookingId}/dispute`, {
        reason: reason.trim(),
        ...(details.trim() ? { details: details.trim() } : {}),
        ...(parsed !== undefined ? { amount: parsed } : {}),
      });
      setNotice({ tone: "success", text: "Dispute raised. Our team will review it within 5 working days and the other party has been asked to respond." });
      setReason(""); setDetails(""); setAmount("");
      await load();
    } catch (err) {
      const info = apiErrorInfo(err, "Could not raise this dispute. Please try again.");
      if (isUnderVerification(info.code)) {
        setVerifying(true);
        setNotice({ tone: "info", text: describeRaiseRefusal(info.code, info.message, info.data) });
      } else {
        setNotice({ tone: "error", text: describeRaiseRefusal(info.code, info.message, info.data) });
      }
    } finally { setBusy(false); }
  };

  const sendEvidence = async () => {
    const check = checkAttachmentDrafts(drafts);
    const statementError = statement.trim().length < MIN_STATEMENT ? `Write at least ${MIN_STATEMENT} characters.` : statement.length > MAX_STATEMENT ? `Keep it under ${MAX_STATEMENT} characters.` : undefined;
    setEvidenceErrors({ statement: statementError, attachments: check.errors });
    if (statementError || Object.keys(check.errors).length) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.post(`/bookings/${bookingId}/dispute/evidence`, { statement: statement.trim(), attachments: check.attachments });
      setDispute(res.data.dispute ?? dispute);
      setStatement(""); setDrafts([]);
      setNotice({ tone: "success", text: "Your statement was added. The other party and our team can see it." });
    } catch (err) {
      setNotice({ tone: "error", text: apiErrorInfo(err, "Could not submit your statement.").message });
    } finally { setBusy(false); }
  };

  const appeal = async () => {
    if (appealReason.trim().length < MIN_DECISION_REASON) { setAppealError(`Explain your appeal in at least ${MIN_DECISION_REASON} characters.`); return; }
    setAppealError("");
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.post(`/bookings/${bookingId}/dispute/appeal`, { reason: appealReason.trim() });
      setDispute(res.data.dispute ?? dispute);
      setAppealReason("");
      setNotice({ tone: "success", text: "Your appeal was filed. A different reviewer will look at it." });
    } catch (err) {
      setNotice({ tone: "error", text: apiErrorInfo(err, "Could not file your appeal.").message });
    } finally { setBusy(false); }
  };

  const closed = dispute ? ["resolved", "dismissed"].includes(dispute.status) : false;
  const deadlinePassed = isPastDue(dispute?.responseDeadlineAt);
  const canAddEvidence = !!dispute && !closed && !deadlinePassed;
  const otherParty = dispute?.yourSide === "tutor" ? "student" : "tutor";

  return (
    <DashboardLayout>
      <main style={{ maxWidth: 860, margin: "0 auto", padding: "2rem 1rem 5rem" }}>
        <Link href="/protection" style={{ color: "#0329b2", fontWeight: 700, fontSize: 14, display: "inline-flex", alignItems: "center", gap: 6 }}><ArrowLeft size={15} />Back to Protection Center</Link>
        <h1 style={{ margin: "0.75rem 0 0.25rem", color: "#021550", fontSize: "1.7rem", fontWeight: 850, display: "flex", alignItems: "center", gap: 10 }}><Scale size={26} />Billing dispute</h1>
        {booking && <p style={{ margin: "0 0 1.25rem", color: "#64748b" }}>{booking.request?.subject || "Tutoring booking"} · {formatMoney(total, currency)} · payment: {(booking.paymentStatus || "unknown").replace(/_/g, " ")}</p>}

        <NoticeBox notice={notice} />

        {loading ? <p style={{ color: "#64748b" }}>Loading…</p> : forbidden ? (
          <div role="alert" style={{ ...card, ...toneStyle.error }}>You are not a party to this booking, so you can&apos;t view or raise a dispute on it.</div>
        ) : !dispute ? (
          <section style={card} aria-labelledby="raise-title">
            <h2 id="raise-title" style={{ margin: "0 0 6px", color: "#021550", fontSize: 18 }}>Raise a billing dispute</h2>
            <p style={{ margin: "0 0 14px", color: "#64748b", fontSize: 13, lineHeight: 1.6 }}>
              Use this for a payment or billing problem on this booking. You can raise it within 7 days of the session, until the tutor payout is released. Once raised, the tutor payout is held, both sides can add a statement for 5 working days, then our team decides. For safety or conduct concerns, file a safety report instead.
            </p>
            {verifying && <p role="status" style={{ ...toneStyle.info, padding: 10, borderRadius: 8, border: "1px solid #bfdbfe", fontSize: 13 }}>Payment verification is in progress. Come back once you are notified that it is confirmed.</p>}
            <label htmlFor="dispute-reason" style={label}>What went wrong? *</label>
            <input id="dispute-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} placeholder="e.g. Charged for a session that did not take place" style={input} aria-invalid={!!raiseErrors.reason} />
            {raiseErrors.reason && <p role="alert" style={fieldError}>{raiseErrors.reason}</p>}
            <label htmlFor="dispute-details" style={{ ...label, marginTop: 12 }}>Details (optional)</label>
            <textarea id="dispute-details" value={details} onChange={(e) => setDetails(e.target.value)} rows={4} maxLength={2000} style={{ ...input, resize: "vertical" }} />
            <label htmlFor="dispute-amount" style={{ ...label, marginTop: 12 }}>Amount in dispute{partlyRefunded ? " *" : " (optional)"}</label>
            <input id="dispute-amount" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder={`Leave empty for the full remaining amount (${currency})`} style={{ ...input, maxWidth: 320 }} aria-invalid={!!raiseErrors.amount} />
            <p style={{ margin: "4px 0 0", color: "#64748b", fontSize: 12 }}>{partlyRefunded ? "This booking was already partly refunded. The most you can dispute is the amount not yet refunded; enter a smaller figure if only part of it is in question." : "Enter a smaller figure only if part of the payment is in question."}</p>
            {raiseErrors.amount && <p role="alert" style={fieldError}>{raiseErrors.amount}</p>}
            <div style={{ marginTop: 14 }}><button type="button" onClick={raise} disabled={busy} style={{ ...btn, background: "#b91c1c", color: "white", opacity: busy ? 0.7 : 1 }}>{busy ? "Submitting…" : "Raise dispute"}</button></div>
          </section>
        ) : (
          <>
            <section style={card} aria-label="Dispute status">
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div>
                  <p style={{ margin: 0, color: "#64748b", fontSize: 12 }}>Case {dispute.caseId} · raised by the {dispute.raisedByRole ?? "student"} side · you are the {dispute.yourSide}</p>
                  <p style={{ margin: "4px 0 0", color: "#021550", fontWeight: 800, fontSize: 18 }}>{STATUS_LABELS[dispute.status] ?? dispute.status}</p>
                </div>
                <div style={{ textAlign: "right", color: "#334155", fontSize: 13 }}>
                  <div>Disputed amount: <strong>{formatMoney(dispute.disputedAmount, currency)}</strong></div>
                  <div>Statements due by: <strong style={{ color: deadlinePassed && !closed ? "#b91c1c" : undefined }}>{formatDate(dispute.responseDeadlineAt)}</strong></div>
                  <div>Decision target: <strong>{formatDate(dispute.slaDueAt)}</strong></div>
                </div>
              </div>
              {!closed && <p style={{ margin: "12px 0 0", color: "#64748b", fontSize: 13, lineHeight: 1.6 }}>The tutor payout is held while this dispute is open. Our team decides after both sides have responded or the statement deadline has passed.</p>}
            </section>

            <section style={card} aria-label="Statements">
              <h2 style={{ margin: "0 0 10px", color: "#021550", fontSize: 18 }}>Statements</h2>
              {dispute.statements.length === 0 ? <p style={{ color: "#94a3b8", fontSize: 13 }}>No statements yet.</p> : dispute.statements.map((s, i) => (
                <article key={i} style={{ padding: "10px 12px", marginBottom: 10, borderRadius: 10, border: "1px solid #e2e8f0", background: s.mine ? "#f8fafc" : "#fffbeb" }}>
                  <p style={{ margin: 0, fontSize: 12, fontWeight: 800, color: s.mine ? "#0329b2" : "#92400e" }}>{s.mine ? "Your statement" : `The ${s.party}'s statement`} · {formatDate(s.submittedAt)}</p>
                  <p style={{ margin: "6px 0 0", color: "#334155", fontSize: 14, lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{s.statement}</p>
                  <AttachmentLinks items={s.attachments} />
                </article>
              ))}
              {!dispute.statements.some((s) => !s.mine) && !closed && <p style={{ color: "#64748b", fontSize: 13 }}>The {otherParty} has not responded yet. You will be notified when they do.</p>}
            </section>

            {canAddEvidence && (
              <section style={card} aria-labelledby="evidence-title">
                <h2 id="evidence-title" style={{ margin: "0 0 6px", color: "#021550", fontSize: 18 }}>Add your statement or evidence</h2>
                <label htmlFor="evidence-statement" style={label}>Statement *</label>
                <textarea id="evidence-statement" value={statement} onChange={(e) => setStatement(e.target.value)} rows={5} maxLength={MAX_STATEMENT} style={{ ...input, resize: "vertical" }} aria-invalid={!!evidenceErrors.statement} />
                {evidenceErrors.statement && <p role="alert" style={fieldError}>{evidenceErrors.statement}</p>}
                <AttachmentFields drafts={drafts} setDrafts={setDrafts} errors={evidenceErrors.attachments} />
                <div style={{ marginTop: 14 }}><button type="button" onClick={sendEvidence} disabled={busy} style={{ ...btn, background: "#0329b2", color: "white", opacity: busy ? 0.7 : 1 }}>{busy ? "Sending…" : "Submit statement"}</button></div>
              </section>
            )}
            {!closed && deadlinePassed && <p style={{ color: "#64748b", fontSize: 13 }}>The statement deadline has passed. Our team will decide with the evidence already submitted.</p>}

            {dispute.resolution && (
              <section style={{ ...card, borderColor: "#86efac" }} aria-label="Decision">
                <h2 style={{ margin: "0 0 8px", color: "#021550", fontSize: 18 }}>Decision</h2>
                <p style={{ margin: 0, color: "#166534", fontWeight: 800 }}>{OUTCOME_LABELS[dispute.resolution.outcome] ?? dispute.resolution.outcome}</p>
                {(dispute.resolution.refundAmount ?? 0) > 0 && <p style={{ margin: "4px 0 0", color: "#334155", fontSize: 14 }}>Refund to student: {formatMoney(dispute.resolution.refundAmount, currency)}{typeof dispute.resolution.tutorAmount === "number" ? ` · Tutor share: ${formatMoney(dispute.resolution.tutorAmount, currency)}` : ""}</p>}
                <p style={{ margin: "8px 0 0", color: "#334155", fontSize: 14, lineHeight: 1.6 }}>{dispute.resolution.reason}</p>
                <p style={{ margin: "6px 0 0", color: "#94a3b8", fontSize: 12 }}>Decided {formatDate(dispute.resolution.resolvedAt)}</p>
              </section>
            )}

            {dispute.appeals.length > 0 && (
              <section style={card} aria-label="Appeals">
                <h2 style={{ margin: "0 0 8px", color: "#021550", fontSize: 18 }}>Appeals</h2>
                {dispute.appeals.map((a, i) => (
                  <p key={i} style={{ margin: "0 0 6px", fontSize: 14, color: "#334155" }}>
                    <strong>{a.party === dispute.yourSide ? "Your appeal" : `The ${a.party}'s appeal`}</strong> ({formatDate(a.at)}): {a.status === "pending" ? "waiting for review by a different reviewer" : a.status === "upheld" ? "original decision upheld" : "decision revised"}
                    {a.decisionReason ? ` — ${a.decisionReason}` : ""}
                  </p>
                ))}
              </section>
            )}

            {dispute.status === "resolved" && dispute.resolution && !dispute.appeals.some((a) => a.party === dispute.yourSide) && (
              <section style={card} aria-labelledby="appeal-title">
                <h2 id="appeal-title" style={{ margin: "0 0 6px", color: "#021550", fontSize: 18 }}>Appeal this decision</h2>
                <p style={{ margin: "0 0 10px", color: "#64748b", fontSize: 13, lineHeight: 1.6 }}>Each side can appeal once{dispute.appealDeadlineAt ? `, by ${formatDate(dispute.appealDeadlineAt)}` : ""}. A different reviewer will look at the case again. The tutor payout is held again while an appeal is pending, unless it has already been paid out.</p>
                {!dispute.canAppeal && <p role="status" style={{ margin: "0 0 10px", color: "#b45309", fontSize: 13, lineHeight: 1.6, fontWeight: 600 }}>The appeal window closed on {dispute.appealDeadlineAt ? formatDate(dispute.appealDeadlineAt) : "the deadline"}. Please contact support: only an admin can reopen this dispute now.</p>}
                <label htmlFor="appeal-reason" style={label}>Why do you disagree? *</label>
                <textarea id="appeal-reason" value={appealReason} onChange={(e) => setAppealReason(e.target.value)} rows={4} maxLength={2000} style={{ ...input, resize: "vertical" }} aria-invalid={!!appealError} />
                {appealError && <p role="alert" style={fieldError}>{appealError}</p>}
                <div style={{ marginTop: 12 }}><button type="button" onClick={appeal} disabled={busy || !dispute.canAppeal} style={{ ...btn, background: "#0329b2", color: "white", opacity: busy || !dispute.canAppeal ? 0.5 : 1, cursor: dispute.canAppeal ? "pointer" : "not-allowed" }}>{busy ? "Filing…" : "File appeal"}</button></div>
              </section>
            )}
          </>
        )}
      </main>
    </DashboardLayout>
  );
}
