"use client";

import api from "@/lib/axios";
import { apiErrorMessage } from "@/lib/api-errors";
import { EVIDENCE_ACCEPT, MAX_EVIDENCE_ATTACHMENTS, MIN_EVIDENCE_STATEMENT, validateEvidenceFiles } from "@/lib/guarantee-claims";
import { useState } from "react";
import { uploadClaimEvidence } from "./ClaimEvidenceUploader";

const input = { width: "100%", boxSizing: "border-box", padding: 11, border: "1px solid #cbd5e1", borderRadius: 8, fontFamily: "inherit" } as const;
const label = { display: "block", color: "#334155", fontSize: 13, fontWeight: 700, margin: "0 0 6px" } as const;
const err = { margin: "4px 0 0", color: "#b91c1c", fontSize: 12 } as const;

/**
 * First-session guarantee claim: reason, statement and evidence files.
 * Students and, on parent-posted bookings, parents may file. The claim is created first
 * (POST /guarantee/claim) and files are then uploaded to it (multipart evidence endpoint).
 */
export default function GuaranteeClaimForm({ bookingId, onDone, onCancel }: {
  bookingId: string;
  /** `message` summarises the outcome, including a partial failure of the file upload. */
  onDone: (message: string) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState("");
  const [statement, setStatement] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [errors, setErrors] = useState<{ reason?: string; statement?: string; files?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const next: typeof errors = {};
    if (reason.trim().length < 3) next.reason = "Tell us briefly why the session did not meet expectations (at least 3 characters).";
    if (statement.trim().length < MIN_EVIDENCE_STATEMENT) next.statement = `Describe what happened in at least ${MIN_EVIDENCE_STATEMENT} characters. Claims need this to be approved.`;
    const fileProblem = validateEvidenceFiles(0, files);
    if (fileProblem) next.files = fileProblem;
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    let claimId = "";
    try {
      const res = await api.post("/guarantee/claim", { bookingId, reason: reason.trim(), details: statement.trim(), evidence: { statement: statement.trim() } });
      claimId = res.data?.claim?._id;
    } catch (e) {
      setErrors({ form: apiErrorMessage(e, "Could not submit this claim. Please check the booking is an eligible completed first session.") });
      setBusy(false);
      return;
    }
    if (files.length && claimId) {
      try {
        await uploadClaimEvidence(claimId, files);
      } catch (e) {
        setBusy(false);
        onDone(`Your claim was submitted, but the files could not be uploaded: ${apiErrorMessage(e, "upload failed")}. Open the claim below to add them. A claim needs at least one attachment to be approved.`);
        return;
      }
    }
    setBusy(false);
    onDone(files.length ? "Your claim and evidence were submitted. We will review it within 24-48 hours." : "Your claim was submitted. Add at least one attachment from the claim below so it can be approved.");
  };

  return (
    <div>
      <label htmlFor="claim-reason" style={label}>Reason *</label>
      <input id="claim-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} placeholder="e.g. Tutor was unprepared" style={input} aria-invalid={!!errors.reason} />
      {errors.reason && <p role="alert" style={err}>{errors.reason}</p>}
      <label htmlFor="claim-statement" style={{ ...label, marginTop: 12 }}>Your statement *</label>
      <textarea id="claim-statement" value={statement} onChange={(e) => setStatement(e.target.value)} rows={5} maxLength={1000} placeholder="Describe what happened during the session, with dates and details." style={{ ...input, resize: "vertical" }} aria-invalid={!!errors.statement} />
      <p style={{ margin: "4px 0 0", color: statement.trim().length >= MIN_EVIDENCE_STATEMENT ? "#166534" : "#64748b", fontSize: 12 }}>{statement.trim().length}/1000 characters (minimum {MIN_EVIDENCE_STATEMENT})</p>
      {errors.statement && <p role="alert" style={err}>{errors.statement}</p>}
      <label htmlFor="claim-files" style={{ ...label, marginTop: 12 }}>Evidence files (up to {MAX_EVIDENCE_ATTACHMENTS})</label>
      <input id="claim-files" type="file" multiple accept={EVIDENCE_ACCEPT} onChange={(e) => { setFiles(Array.from(e.target.files ?? [])); setErrors((p) => ({ ...p, files: undefined })); }} />
      <p style={{ margin: "4px 0 0", color: "#64748b", fontSize: 12 }}>Screenshots, messages or documents. PDF, JPEG, PNG or WebP, up to 8 MB each. At least one file is required before a claim can be approved.</p>
      {files.length > 0 && <ul style={{ margin: "6px 0 0", paddingLeft: 18, color: "#334155", fontSize: 12 }}>{files.map((f) => <li key={f.name + f.size}>{f.name}</li>)}</ul>}
      {errors.files && <p role="alert" style={err}>{errors.files}</p>}
      {errors.form && <p role="alert" style={{ ...err, fontSize: 13, marginTop: 10 }}>{errors.form}</p>}
      <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
        <button type="button" onClick={submit} disabled={busy} style={{ border: 0, borderRadius: 8, padding: "0.65rem 0.9rem", fontWeight: 700, cursor: "pointer", minHeight: 44, background: "#0329b2", color: "white", opacity: busy ? 0.7 : 1 }}>{busy ? "Submitting…" : "Submit claim"}</button>
        <button type="button" onClick={onCancel} disabled={busy} style={{ border: 0, borderRadius: 8, padding: "0.65rem 0.9rem", fontWeight: 700, cursor: "pointer", minHeight: 44, background: "#f8fafc", color: "#475569" }}>Cancel</button>
      </div>
    </div>
  );
}
