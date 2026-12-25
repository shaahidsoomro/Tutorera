"use client";

import api from "@/lib/axios";
import { apiErrorMessage } from "@/lib/api-errors";
import { formatBytes, type ClaimAttachment } from "@/lib/guarantee-claims";
import { Paperclip } from "lucide-react";
import { useState } from "react";

/**
 * Opens a claim attachment. Uses the attachment's own `url` when the API still returns one;
 * otherwise asks for a short-lived signed URL (GET /guarantee/claims/:id/evidence/:key/url).
 */
export default function EvidenceLink({ claimId, attachment }: { claimId: string; attachment: ClaimAttachment }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = `${attachment.fileName}${attachment.sizeBytes ? ` (${formatBytes(attachment.sizeBytes)})` : ""}`;

  if (attachment.url && /^https:\/\//.test(attachment.url)) {
    return (
      <a href={attachment.url} target="_blank" rel="noopener noreferrer nofollow" style={{ color: "#0329b2", fontSize: 13, wordBreak: "break-all" }}>
        <Paperclip size={13} style={{ verticalAlign: "middle", marginRight: 4 }} />{label}
      </a>
    );
  }

  const open = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await api.get(`/guarantee/claims/${claimId}/evidence/${encodeURIComponent(attachment.key)}/url`);
      const signed: unknown = res.data?.url ?? res.data?.signedUrl;
      if (typeof signed !== "string" || !/^https:\/\//.test(signed)) throw new Error("No secure link returned");
      window.open(signed, "_blank", "noopener,noreferrer");
    } catch (err) {
      setError(apiErrorMessage(err, "Could not open this file. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={{ fontSize: 13 }}>
      <button type="button" onClick={open} disabled={busy} style={{ background: "none", border: 0, padding: 0, color: "#0329b2", cursor: busy ? "wait" : "pointer", textDecoration: "underline", font: "inherit", textAlign: "left" }}>
        <Paperclip size={13} style={{ verticalAlign: "middle", marginRight: 4 }} />{busy ? "Opening…" : label}
      </button>
      {error && <span role="alert" style={{ display: "block", color: "#b91c1c", fontSize: 12 }}>{error}</span>}
    </span>
  );
}
