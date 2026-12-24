"use client";

import api from "@/lib/axios";
import { apiErrorMessage } from "@/lib/api-errors";
import { EVIDENCE_ACCEPT, MAX_EVIDENCE_ATTACHMENTS, validateEvidenceFiles } from "@/lib/guarantee-claims";
import { useRef, useState } from "react";

export interface UploadedClaim { _id: string; evidence?: { statement?: string; attachments?: { key: string; fileName: string }[] } }

/** Uploads files (and an optional statement addendum) to an open claim: multipart POST /guarantee/claims/:id/evidence. */
export async function uploadClaimEvidence(claimId: string, files: File[], statement?: string): Promise<UploadedClaim> {
  const body = new FormData();
  files.forEach((f) => body.append("evidence", f));
  if (statement?.trim()) body.append("statement", statement.trim().slice(0, 1000));
  const res = await api.post(`/guarantee/claims/${claimId}/evidence`, body);
  return res.data.claim as UploadedClaim;
}

export default function ClaimEvidenceUploader({ claimId, existingCount, onUploaded }: { claimId: string; existingCount: number; onUploaded: (claim: UploadedClaim) => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [statement, setStatement] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const room = Math.max(0, MAX_EVIDENCE_ATTACHMENTS - existingCount);

  const submit = async () => {
    if (!files.length && !statement.trim()) { setError("Choose at least one file or write an addition to your statement."); return; }
    const problem = validateEvidenceFiles(existingCount, files);
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError("");
    try {
      const claim = await uploadClaimEvidence(claimId, files, statement);
      setFiles([]);
      setStatement("");
      if (inputRef.current) inputRef.current.value = "";
      onUploaded(claim);
    } catch (err) {
      // 409 means the claim was decided or changed while uploading; the API message explains which.
      setError(apiErrorMessage(err, "Could not upload your evidence. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ marginTop: 10, padding: 10, border: "1px dashed #cbd5e1", borderRadius: 10 }}>
      <p style={{ margin: "0 0 6px", color: "#334155", fontSize: 13, fontWeight: 700 }}>Add evidence {room === 0 ? "(attachment limit reached)" : `(up to ${room} more file${room === 1 ? "" : "s"})`}</p>
      {room > 0 && (
        <>
          <label htmlFor={`evidence-files-${claimId}`} style={{ display: "block", color: "#64748b", fontSize: 12, marginBottom: 4 }}>PDF, JPEG, PNG or WebP, up to 8 MB each</label>
          <input id={`evidence-files-${claimId}`} ref={inputRef} type="file" multiple accept={EVIDENCE_ACCEPT} onChange={(e) => { setFiles(Array.from(e.target.files ?? [])); setError(""); }} />
        </>
      )}
      <label htmlFor={`evidence-note-${claimId}`} style={{ display: "block", color: "#64748b", fontSize: 12, margin: "8px 0 4px" }}>Add to your statement (optional)</label>
      <textarea id={`evidence-note-${claimId}`} value={statement} onChange={(e) => setStatement(e.target.value)} rows={2} maxLength={1000} style={{ width: "100%", boxSizing: "border-box", padding: 8, border: "1px solid #cbd5e1", borderRadius: 8, fontFamily: "inherit" }} />
      {error && <p role="alert" style={{ margin: "6px 0 0", color: "#b91c1c", fontSize: 12 }}>{error}</p>}
      <button type="button" onClick={submit} disabled={busy} style={{ marginTop: 8, border: 0, borderRadius: 8, padding: "0.55rem 0.9rem", fontWeight: 700, cursor: "pointer", minHeight: 40, background: "#0329b2", color: "white", opacity: busy ? 0.7 : 1 }}>{busy ? "Uploading…" : "Upload evidence"}</button>
    </div>
  );
}
